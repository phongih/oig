import { Router, type Request } from 'express';
import { isIP } from 'node:net';
import { z } from 'zod';
import { withTenant } from '../lib/db.js';
import { recordAudit } from '../core/store/audit.js';
import { isPrivateAddress } from '../core/governance/network-guard.js';
import { generateWebhookSecret } from '../core/webhooks/deliver.js';

export const WEBHOOK_EVENTS = ['signal.created', 'signal.status_changed'] as const;
const MAX_ENDPOINTS = 10;

const httpsUrl = z.url({ protocol: /^https$/, message: 'Cần địa chỉ https://' }).max(500).refine((u) => {
  const h = new URL(u).hostname.replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return false;
  return !(isIP(h) && isPrivateAddress(h));
}, { message: 'Không gửi webhook tới mạng nội bộ' });

const endpointBody = z.object({
  url: httpsUrl,
  label: z.string().trim().max(100).default(''),
  events: z.array(z.enum(WEBHOOK_EVENTS)).min(1).default([...WEBHOOK_EVENTS]),
  packIds: z.array(z.string().min(1).max(60)).max(20).nullable().default(null),
  minScore: z.number().min(0).max(1).nullable().default(null),
}).strict();

const patchBody = z.object({
  url: httpsUrl.optional(),
  label: z.string().trim().max(100).optional(),
  events: z.array(z.enum(WEBHOOK_EVENTS)).min(1).optional(),
  packIds: z.array(z.string().min(1).max(60)).max(20).nullable().optional(),
  minScore: z.number().min(0).max(1).nullable().optional(),
  enabled: z.boolean().optional(),
}).strict();

const endpointColumns = `id, label, url, events, pack_ids, min_score, enabled, disabled_reason, consecutive_failures,
  last_success_at, last_failure_at, created_at, right(secret, 4) AS secret_hint`;

/**
 * Manage one tenant's webhook endpoints. Mounted twice: for the tenant's own
 * API key (scope webhooks:manage) and for admins under /v1/admin/tenants/:tid.
 */
export function webhookRouter(who: { tenant: (req: Request) => string | null; actor: (req: Request) => string }) {
  const r = Router({ mergeParams: true });
  const uuid = z.uuid();
  const tid = (req: Request) => who.tenant(req);

  r.get('/', async (req, res) => {
    const t = tid(req);
    if (!t) return res.status(404).json({ error: 'not found' });
    const out = await withTenant(t, async (tx) => {
      const e = await tx.query(`SELECT ${endpointColumns} FROM webhook_endpoints ORDER BY created_at`);
      const s = await tx.query(
        `SELECT endpoint_id, count(*) FILTER (WHERE status = 'delivered')::int AS delivered,
                count(*) FILTER (WHERE status = 'failed')::int AS failed, count(*) FILTER (WHERE status = 'pending')::int AS pending
           FROM webhook_deliveries WHERE created_at > now() - interval '7 days' GROUP BY endpoint_id`);
      return { e: e.rows, s: new Map(s.rows.map((x) => [x.endpoint_id, x])) };
    });
    res.json({
      events: WEBHOOK_EVENTS,
      data: out.e.map((x) => ({ ...x, last7d: out.s.get(x.id) ?? { delivered: 0, failed: 0, pending: 0 } })),
    });
  });

  r.post('/', async (req, res) => {
    const t = tid(req);
    if (!t) return res.status(404).json({ error: 'not found' });
    const b = endpointBody.safeParse(req.body ?? {});
    if (!b.success) return res.status(400).json({ error: b.error.issues[0]?.message ?? 'invalid body', issues: b.error.issues });
    const secret = generateWebhookSecret();
    const row = await withTenant(t, async (tx) => {
      const n = (await tx.query('SELECT count(*)::int AS n FROM webhook_endpoints')).rows[0].n;
      if (n >= MAX_ENDPOINTS) return null;
      const { rows } = await tx.query(
        `INSERT INTO webhook_endpoints (tenant_id, label, url, secret, events, pack_ids, min_score)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING ${endpointColumns}`,
        [t, b.data.label, b.data.url, secret, b.data.events, b.data.packIds, b.data.minScore]);
      await recordAudit(tx, { tenantId: t, actor: who.actor(req), action: 'webhook.create', target: rows[0].id, detail: { url: b.data.url, events: b.data.events } });
      return rows[0];
    });
    if (!row) return res.status(409).json({ error: `Tối đa ${MAX_ENDPOINTS} endpoint mỗi tenant` });
    // The secret is shown once; OIG keeps it only to sign deliveries.
    res.status(201).json({ endpoint: row, secret });
  });

  r.patch('/:id', async (req, res) => {
    const t = tid(req);
    const id = uuid.safeParse(req.params.id);
    if (!t || !id.success) return res.status(404).json({ error: 'not found' });
    const b = patchBody.safeParse(req.body ?? {});
    if (!b.success) return res.status(400).json({ error: b.error.issues[0]?.message ?? 'invalid body', issues: b.error.issues });
    const d = b.data;
    const row = await withTenant(t, async (tx) => {
      const { rows } = await tx.query(
        `UPDATE webhook_endpoints SET
           url = COALESCE($2, url), label = COALESCE($3, label), events = COALESCE($4, events),
           pack_ids = CASE WHEN $5::boolean THEN $6 ELSE pack_ids END,
           min_score = CASE WHEN $7::boolean THEN $8 ELSE min_score END,
           enabled = COALESCE($9, enabled),
           disabled_reason = CASE WHEN $9 IS TRUE THEN NULL ELSE disabled_reason END,
           consecutive_failures = CASE WHEN $9 IS TRUE THEN 0 ELSE consecutive_failures END
         WHERE id = $1 RETURNING ${endpointColumns}`,
        [id.data, d.url ?? null, d.label ?? null, d.events ?? null, d.packIds !== undefined, d.packIds ?? null,
         d.minScore !== undefined, d.minScore ?? null, d.enabled ?? null]);
      if (rows[0]) await recordAudit(tx, { tenantId: t, actor: who.actor(req), action: 'webhook.update', target: id.data, detail: d });
      return rows[0];
    });
    if (!row) return res.status(404).json({ error: 'not found' });
    res.json({ endpoint: row });
  });

  r.post('/:id/rotate-secret', async (req, res) => {
    const t = tid(req);
    const id = uuid.safeParse(req.params.id);
    if (!t || !id.success) return res.status(404).json({ error: 'not found' });
    const secret = generateWebhookSecret();
    const ok = await withTenant(t, async (tx) => {
      const u = await tx.query('UPDATE webhook_endpoints SET secret = $2 WHERE id = $1', [id.data, secret]);
      if (u.rowCount) await recordAudit(tx, { tenantId: t, actor: who.actor(req), action: 'webhook.rotate_secret', target: id.data });
      return !!u.rowCount;
    });
    if (!ok) return res.status(404).json({ error: 'not found' });
    res.json({ secret });
  });

  r.delete('/:id', async (req, res) => {
    const t = tid(req);
    const id = uuid.safeParse(req.params.id);
    if (!t || !id.success) return res.status(404).json({ error: 'not found' });
    const ok = await withTenant(t, async (tx) => {
      const u = await tx.query('DELETE FROM webhook_endpoints WHERE id = $1', [id.data]);
      if (u.rowCount) await recordAudit(tx, { tenantId: t, actor: who.actor(req), action: 'webhook.delete', target: id.data });
      return !!u.rowCount;
    });
    if (!ok) return res.status(404).json({ error: 'not found' });
    res.status(204).end();
  });

  /** Queue a "ping" so the receiver can check its signature verification. */
  r.post('/:id/test', async (req, res) => {
    const t = tid(req);
    const id = uuid.safeParse(req.params.id);
    if (!t || !id.success) return res.status(404).json({ error: 'not found' });
    const row = await withTenant(t, async (tx) => (await tx.query(
      `INSERT INTO webhook_deliveries (tenant_id, endpoint_id, event, payload)
       SELECT tenant_id, id, 'ping', jsonb_build_object('event', 'ping', 'message', 'OIG webhook test')
         FROM webhook_endpoints WHERE id = $1 AND enabled RETURNING id`, [id.data])).rows[0]);
    if (!row) return res.status(409).json({ error: 'Endpoint không tồn tại hoặc đang tắt' });
    res.status(202).json({ deliveryId: row.id });
  });

  r.get('/deliveries', async (req, res) => {
    const t = tid(req);
    if (!t) return res.status(404).json({ error: 'not found' });
    const q = z.object({
      endpoint: z.uuid().optional(),
      status: z.enum(['pending', 'delivered', 'failed']).optional(),
      limit: z.coerce.number().int().min(1).max(200).default(50),
    }).safeParse(req.query);
    if (!q.success) return res.status(400).json({ error: 'invalid query' });
    const { rows } = await withTenant(t, (tx) => tx.query(
      `SELECT id, endpoint_id, event, signal_id, status, attempts, http_status, error, next_attempt_at, created_at, delivered_at,
              payload->'signal'->>'label' AS label
         FROM webhook_deliveries
        WHERE ($1::uuid IS NULL OR endpoint_id = $1) AND ($2::text IS NULL OR status = $2)
        ORDER BY created_at DESC LIMIT $3`, [q.data.endpoint ?? null, q.data.status ?? null, q.data.limit]));
    res.json({ data: rows });
  });

  /** Send the same event again as a new delivery (the old one stays in the log). */
  r.post('/deliveries/:id/redeliver', async (req, res) => {
    const t = tid(req);
    const id = uuid.safeParse(req.params.id);
    if (!t || !id.success) return res.status(404).json({ error: 'not found' });
    const row = await withTenant(t, async (tx) => {
      const { rows } = await tx.query(
        `INSERT INTO webhook_deliveries (tenant_id, endpoint_id, event, signal_id, payload)
         SELECT d.tenant_id, d.endpoint_id, d.event, d.signal_id, d.payload
           FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id = d.endpoint_id AND e.enabled
          WHERE d.id = $1 AND d.status <> 'pending' RETURNING id`, [id.data]);
      if (rows[0]) await recordAudit(tx, { tenantId: t, actor: who.actor(req), action: 'webhook.redeliver', target: id.data });
      return rows[0];
    });
    if (!row) return res.status(409).json({ error: 'Không gửi lại được: đang chờ gửi, hoặc endpoint đang tắt' });
    res.status(202).json({ deliveryId: row.id });
  });

  return r;
}
