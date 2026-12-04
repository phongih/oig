import { Router } from 'express';
import { z } from 'zod';
import { withTenant } from '../lib/db.js';
import { listPacks } from '../packs/index.js';
import { recordAudit } from '../core/store/audit.js';
import { requireScope, requireTenant } from './auth.js';
import { briefing } from './briefing.js';
import { webhookRouter } from './webhook-routes.js';
import { organizationReadRoutes } from './organization-routes.js';
import { quotaMiddleware, type ApiQuota } from './api-quota.js';

const listQuery = z.object({
  pack: z.string().optional(),
  type: z.string().optional(),
  status: z.enum(['unverified', 'verified', 'rejected', 'expired']).optional(),
  since: z.coerce.date().optional(),
  /** v2 MaxAgeHours: only signals whose source post is at most this old. */
  postedWithinHours: z.coerce.number().positive().max(24 * 365).optional(),
  /** Education pack filters (payload fields). */
  school: z.string().max(60).optional(),
  topic: z.string().max(40).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().optional(),
});

const statusBody = z.object({
  status: z.enum(['unverified', 'verified', 'rejected', 'expired']),
  note: z.string().max(1000).optional(),
});

const uuid = z.uuid();

function encodeCursor(firstSeenAt: Date, id: string) {
  return Buffer.from(`${firstSeenAt.toISOString()}|${id}`).toString('base64url');
}
function decodeCursor(c: string): [string, string] | null {
  const [ts, id] = Buffer.from(c, 'base64url').toString().split('|');
  return ts && id && uuid.safeParse(id).success && !Number.isNaN(Date.parse(ts)) ? [ts, id] : null;
}

const signalColumns = `id, pack_id, pack_version, type, signal_key, label, score, payload, status, status_note,
  status_changed_at, first_seen_at, last_seen_at, occurrence_count, event_at`;

export function tenantRouter(quota?: ApiQuota): Router {
  const r = Router();
  r.use(requireTenant);
  r.use(quotaMiddleware(quota));

  r.get('/me', async (req, res) => {
    const me = await withTenant(req.tenant!.tenantId, (tx) =>
      tx.query('SELECT id, slug, name, status, created_at FROM tenants'),
    );
    res.json({ tenant: me.rows[0], scopes: req.tenant!.scopes });
  });

  r.get('/packs', (_req, res) => {
    res.json({ data: listPacks().map((p) => ({ id: p.id, name: p.name ?? p.id, version: p.version, description: p.description })) });
  });

  r.get('/sources', async (req, res) => {
    const { rows } = await withTenant(req.tenant!.tenantId, (tx) =>
      tx.query(
        `SELECT s.id, s.kind, s.category, s.sector, s.name, s.url, s.enabled, s.fetch_interval_minutes,
                s.last_fetched_at, ts.pack_id, ts.enabled AS subscription_enabled
           FROM tenant_sources ts JOIN sources s ON s.id = ts.source_id
          ORDER BY s.name`,
      ),
    );
    res.json({ data: rows });
  });

  r.get('/stats', async (req, res) => {
    const out = await withTenant(req.tenant!.tenantId, async (tx) => {
      const byStatus = await tx.query(`SELECT status, count(*)::int AS n FROM signals GROUP BY status`);
      const byPack = await tx.query(`SELECT pack_id, count(*)::int AS n FROM signals GROUP BY pack_id ORDER BY n DESC`);
      const recent = await tx.query(
        `SELECT count(*) FILTER (WHERE first_seen_at >= now() - interval '24 hours')::int AS last24h,
                count(*) FILTER (WHERE first_seen_at >= now() - interval '7 days')::int AS last7d,
                count(*) FILTER (WHERE status = 'unverified' AND COALESCE(event_at, first_seen_at) >= now() - interval '48 hours')::int AS fresh_unverified
           FROM signals`,
      );
      const daily = await tx.query(
        `SELECT to_char(d, 'YYYY-MM-DD') AS day, COALESCE(c.n, 0)::int AS n
           FROM generate_series(date_trunc('day', now()) - interval '13 days', date_trunc('day', now()), interval '1 day') d
           LEFT JOIN (SELECT date_trunc('day', first_seen_at) AS day, count(*) AS n FROM signals
                       WHERE first_seen_at >= date_trunc('day', now()) - interval '13 days' GROUP BY 1) c ON c.day = d
          ORDER BY d`,
      );
      const sources = await tx.query(
        `SELECT count(*)::int AS n, max(s.last_fetched_at) AS last_fetched_at
           FROM tenant_sources ts JOIN sources s ON s.id = ts.source_id WHERE ts.enabled`,
      );
      return {
        byStatus: Object.fromEntries(byStatus.rows.map((r) => [r.status, r.n])),
        byPack: byPack.rows,
        ...recent.rows[0],
        daily: daily.rows,
        sources: sources.rows[0],
      };
    });
    res.json(out);
  });

  r.get('/usage/llm', async (req, res) => {
    const out = await withTenant(req.tenant!.tenantId, async (tx) => {
      const t = await tx.query('SELECT llm_monthly_token_budget AS budget FROM tenants');
      const u = await tx.query(
        `SELECT count(*)::int AS calls, COALESCE(sum(input_tokens),0)::int AS input_tokens,
                COALESCE(sum(output_tokens),0)::int AS output_tokens
           FROM llm_calls WHERE created_at >= date_trunc('month', now())`,
      );
      return { monthlyTokenBudget: t.rows[0]?.budget ?? 0, ...u.rows[0] };
    });
    res.json(out);
  });

  r.get('/packs/education/matrix', async (req, res) => {
    const days = Math.min(Math.max(Number(req.query.days ?? 90) || 90, 1), 730);
    const rows = await withTenant(req.tenant!.tenantId, async (tx) => {
      const { rows } = await tx.query(
        `SELECT payload->>'school' AS school, max(payload->>'schoolName') AS school_name, t.topic,
                count(*)::int AS n,
                count(*) FILTER (WHERE payload->>'sentiment' IN ('negative', 'mixed'))::int AS negative,
                count(*) FILTER (WHERE status = 'unverified')::int AS unread,
                max(COALESCE(event_at, first_seen_at)) AS latest
           FROM signals, jsonb_array_elements_text(COALESCE(payload->'topics', '[]'::jsonb)) AS t(topic)
          WHERE pack_id = 'education' AND COALESCE(event_at, first_seen_at) >= now() - ($1::int * interval '1 day')
          GROUP BY 1, 3`,
        [days],
      );
      return rows;
    });
    const { TOPICS } = await import('../packs/education/topics.js');
    res.json({ days, topics: TOPICS.map((t) => ({ id: t.id, label: t.label })), cells: rows });
  });

  r.get('/signals', async (req, res) => {
    const q = listQuery.safeParse(req.query);
    if (!q.success) return res.status(400).json({ error: z.prettifyError(q.error) });
    const { pack, type, status, since, postedWithinHours, school, topic, limit, cursor } = q.data;
    const where: string[] = [];
    const args: unknown[] = [];
    const add = (sql: string, v: unknown) => { args.push(v); where.push(sql.replace('?', `$${args.length}`)); };
    if (pack) add('pack_id = ?', pack);
    if (type) add('type = ?', type);
    if (status) add('status = ?', status);
    if (since) add('first_seen_at >= ?', since);
    // Built-in education pack stores the organisation as `school`, declarative packs as `entity`.
    if (school) add("COALESCE(payload->>'school', payload->>'entity') = ?", school);
    if (topic) add("jsonb_exists(COALESCE(payload->'topics', '[]'::jsonb), ?)", topic);
    if (postedWithinHours) add("COALESCE(event_at, first_seen_at) >= now() - (?::float8 * interval '1 hour')", postedWithinHours);
    if (cursor) {
      const c = decodeCursor(cursor);
      if (!c) return res.status(400).json({ error: 'invalid cursor' });
      args.push(c[0], c[1]);
      where.push(`(first_seen_at, id) < ($${args.length - 1}::timestamptz, $${args.length}::uuid)`);
    }
    args.push(limit + 1);
    const sql = `SELECT ${signalColumns} FROM signals ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                 ORDER BY first_seen_at DESC, id DESC LIMIT $${args.length}`;
    const { rows } = await withTenant(req.tenant!.tenantId, (tx) => tx.query(sql, args));
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    res.json({ data: page, nextCursor: rows.length > limit && last ? encodeCursor(last.first_seen_at, last.id) : null });
  });

  /**
   * Change feed for systems that poll instead of (or besides) receiving webhooks:
   * every signal created or changed after `after`, oldest change first. Store `next`
   * and pass it back; a signal can appear again when it changes again.
   */
  r.get('/signals/changes', requireScope('signals:read'), async (req, res) => {
    const q = z.object({
      after: z.coerce.number().int().min(0).default(0),
      limit: z.coerce.number().int().min(1).max(500).default(100),
      pack: z.string().max(60).optional(),
    }).safeParse(req.query);
    if (!q.success) return res.status(400).json({ error: 'invalid query' });
    const { rows } = await withTenant(req.tenant!.tenantId, (tx) => tx.query(
      `SELECT ${signalColumns}, change_seq FROM signals
        WHERE change_seq > $1 AND ($3::text IS NULL OR pack_id = $3)
        ORDER BY change_seq LIMIT $2`, [q.data.after, q.data.limit, q.data.pack ?? null]));
    const next = rows.length ? Number(rows[rows.length - 1].change_seq) : q.data.after;
    res.json({ data: rows.map((r) => ({ ...r, change_seq: Number(r.change_seq) })), next, hasMore: rows.length === q.data.limit });
  });

  r.use('/webhooks', requireScope('webhooks:manage'), webhookRouter({
    tenant: (req) => req.tenant!.tenantId,
    actor: (req) => `key:${req.tenant!.apiKeyId}`,
  }));

  r.get('/signals/:id', async (req, res) => {
    if (!uuid.safeParse(req.params.id).success) return res.status(404).json({ error: 'not found' });
    const out = await withTenant(req.tenant!.tenantId, async (tx) => {
      const s = await tx.query(`SELECT ${signalColumns} FROM signals WHERE id = $1`, [req.params.id]);
      if (!s.rows[0]) return null;
      const occ = await tx.query(
        `SELECT o.seen_at, o.context,
                d.id AS document_id, d.canonical_url, d.title, d.published_at, d.first_seen_at AS document_first_seen_at,
                d.language, d.near_duplicate_of, d.near_duplicate_distance,
                src.id AS source_id, src.name AS source_name, src.url AS source_url,
                e.id AS evidence_id, e.fetched_at, e.final_url, e.http_status, e.content_hash, e.adapter, e.adapter_version,
                e.policy_decision
           FROM signal_occurrences o
           JOIN documents d ON d.id = o.document_id
           JOIN sources src ON src.id = d.source_id
           JOIN evidence e ON e.id = d.first_evidence_id
          WHERE o.signal_id = $1
          ORDER BY o.seen_at ASC`,
        [req.params.id],
      );
      return { ...s.rows[0], provenance: occ.rows };
    });
    if (!out) return res.status(404).json({ error: 'not found' });
    res.json(out);
  });

  organizationReadRoutes(r, requireScope('organizations:read'));

  /** Weekly briefing for the console's home page ("Bản tin"). */
  r.get('/briefing', requireScope('signals:read'), async (req, res) => {
    const days = Math.min(Math.max(Number(req.query.days ?? 7) || 7, 1), 90);
    res.json(await briefing(req.tenant!.tenantId, days));
  });

  /** Verify or reject many signals at once (one audit entry per signal, one transaction). */
  r.post('/signals/bulk', requireScope('signals:write'), async (req, res) => {
    const b = z.object({ ids: z.array(uuid).min(1).max(200) }).and(statusBody).safeParse(req.body);
    if (!b.success) return res.status(400).json({ error: z.prettifyError(b.error) });
    const t = req.tenant!;
    const ids = [...new Set(b.data.ids)];
    const changed = await withTenant(t.tenantId, async (tx) => {
      const u = await tx.query(
        `UPDATE signals SET status = $2, status_note = $3, status_changed_at = now() WHERE id = ANY($1::uuid[]) RETURNING id`,
        [ids, b.data.status, b.data.note ?? null]);
      for (const row of u.rows) {
        await recordAudit(tx, { tenantId: t.tenantId, actor: `api_key:${t.apiKeyId}`, action: 'signal.status', target: row.id,
          detail: { status: b.data.status, note: b.data.note, bulk: true } });
      }
      return u.rowCount ?? 0;
    });
    res.json({ changed });
  });

  r.patch('/signals/:id', requireScope('signals:write'), async (req, res) => {
    if (!uuid.safeParse(req.params.id).success) return res.status(404).json({ error: 'not found' });
    const body = statusBody.safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: z.prettifyError(body.error) });
    const t = req.tenant!;
    const updated = await withTenant(t.tenantId, async (tx) => {
      const u = await tx.query(
        `UPDATE signals SET status = $2, status_note = $3, status_changed_at = now()
          WHERE id = $1 RETURNING ${signalColumns}`,
        [req.params.id, body.data.status, body.data.note ?? null],
      );
      if (u.rows[0]) {
        await recordAudit(tx, {
          tenantId: t.tenantId, actor: `api_key:${t.apiKeyId}`, action: 'signal.status',
          target: String(req.params.id), detail: { status: body.data.status, note: body.data.note },
        });
      }
      return u.rows[0];
    });
    if (!updated) return res.status(404).json({ error: 'not found' });
    res.json(updated);
  });

  return r;
}
