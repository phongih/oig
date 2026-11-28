import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { db, withSystem, withTenant } from '../lib/db.js';
import { generateApiKey } from '../lib/hash.js';
import { hostOf } from '../lib/url.js';
import { getPack } from '../packs/index.js';
import { registeredAdapterKinds } from '../adapters/index.js';
import { recordAudit } from '../core/store/audit.js';
import { requireAdmin } from './auth.js';

const tenantBody = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/),
  name: z.string().min(1).max(200),
});

const sourceBody = z
  .object({
    kind: z.enum(['rss', 'http', 'api', 'browser']),
    category: z.enum(['web', 'developer', 'community', 'authorized']).default('web'),
    name: z.string().min(1).max(200),
    url: z.url({ protocol: /^https?$/ }),
    fetchIntervalMinutes: z.number().int().min(5).default(60),
    minIntervalMs: z.number().int().min(1000).optional(),
    retentionDays: z.number().int().min(1).default(90),
    termsNotes: z.string().max(2000).optional(),
    /** Only 'authorized' sources (official APIs used under their terms) may skip robots.txt. */
    respectRobots: z.boolean().default(true),
    config: z.record(z.string(), z.unknown()).default({}),
  })
  .strict()
  .refine((s) => s.respectRobots || s.category === 'authorized', { message: 'respectRobots=false requires category authorized' })
  .refine((s) => s.category !== 'authorized' || !!s.termsNotes, { message: 'authorized sources require termsNotes (which terms/licence permits this access)' })
  .refine((s) => s.kind !== 'api' || typeof s.config.provider === 'string', { message: 'api sources require config.provider' });

const subscriptionBody = z.object({
  sourceId: z.uuid(),
  packId: z.string(),
  packConfig: z.record(z.string(), z.unknown()).default({}),
});

const keyBody = z.object({
  label: z.string().max(200).default(''),
  scopes: z.array(z.enum(['signals:read', 'signals:write'])).min(1).default(['signals:read']),
});

export function adminRouter(opts: { adminToken: string | undefined; enqueueCollect: (sourceId: string) => Promise<string> }): Router {
  const r = Router();
  r.use(requireAdmin(opts.adminToken));

  async function issueKey(tenantId: string, label: string, scopes: string[]) {
    const k = generateApiKey();
    await withTenant(tenantId, (tx) =>
      tx.query('INSERT INTO api_keys (tenant_id, key_prefix, key_hash, label, scopes) VALUES ($1,$2,$3,$4,$5)', [
        tenantId, k.prefix, k.hash, label, scopes,
      ]),
    );
    return k.key;
  }

  r.post('/tenants', async (req, res) => {
    const b = tenantBody.safeParse(req.body);
    if (!b.success) return res.status(400).json({ error: z.prettifyError(b.error) });
    const id = randomUUID();
    try {
      await withTenant(id, async (tx) => {
        await tx.query('INSERT INTO tenants (id, slug, name) VALUES ($1,$2,$3)', [id, b.data.slug, b.data.name]);
        await recordAudit(tx, { tenantId: id, actor: 'admin', action: 'tenant.create', target: id, detail: b.data });
      });
    } catch (e: any) {
      if (e.code === '23505') return res.status(409).json({ error: 'slug already exists' });
      throw e;
    }
    const apiKey = await issueKey(id, 'initial', ['signals:read', 'signals:write']);
    res.status(201).json({ id, ...b.data, apiKey, note: 'apiKey is shown once; store it securely' });
  });

  r.post('/tenants/:tenantId/api-keys', async (req, res) => {
    const tid = z.uuid().safeParse(req.params.tenantId);
    const b = keyBody.safeParse(req.body ?? {});
    if (!tid.success || !b.success) return res.status(400).json({ error: 'invalid request' });
    const exists = await withTenant(tid.data, (tx) => tx.query('SELECT 1 FROM tenants'));
    if (!exists.rowCount) return res.status(404).json({ error: 'tenant not found' });
    const apiKey = await issueKey(tid.data, b.data.label, b.data.scopes);
    res.status(201).json({ apiKey, scopes: b.data.scopes });
  });

  r.put('/tenants/:tenantId/llm-budget', async (req, res) => {
    const tid = z.uuid().safeParse(req.params.tenantId);
    const b = z.object({ monthlyTokens: z.number().int().min(0).max(1_000_000_000) }).safeParse(req.body);
    if (!tid.success || !b.success) return res.status(400).json({ error: 'invalid request' });
    const row = await withTenant(tid.data, async (tx) => {
      const u = await tx.query('UPDATE tenants SET llm_monthly_token_budget = $1 RETURNING id, llm_monthly_token_budget', [b.data.monthlyTokens]);
      if (u.rows[0]) await recordAudit(tx, { tenantId: tid.data, actor: 'admin', action: 'tenant.llm_budget', target: tid.data, detail: b.data });
      return u.rows[0];
    });
    if (!row) return res.status(404).json({ error: 'tenant not found' });
    res.json(row);
  });

  r.post('/tenants/:tenantId/api-keys/:prefix/revoke', async (req, res) => {
    const tid = z.uuid().safeParse(req.params.tenantId);
    const prefix = z.string().regex(/^[0-9a-f]{8}$/).safeParse(req.params.prefix);
    if (!tid.success || !prefix.success) return res.status(400).json({ error: 'invalid request' });
    const rows = await withTenant(tid.data, async (tx) => {
      const u = await tx.query(
        `UPDATE api_keys SET revoked_at = now() WHERE key_prefix = $1 AND revoked_at IS NULL RETURNING id, key_prefix, revoked_at`,
        [prefix.data],
      );
      if (u.rowCount) await recordAudit(tx, { tenantId: tid.data, actor: 'admin', action: 'api_key.revoke', target: prefix.data });
      return u.rows;
    });
    if (!rows.length) return res.status(404).json({ error: 'no active key with that prefix for this tenant' });
    res.json({ revoked: rows });
  });

  r.post('/sources', async (req, res) => {
    const b = sourceBody.safeParse(req.body);
    if (!b.success) return res.status(400).json({ error: z.prettifyError(b.error) });
    const s = b.data;
    if (!registeredAdapterKinds().includes(s.kind)) {
      return res.status(400).json({ error: `no adapter available yet for kind '${s.kind}'` });
    }
    try {
      const row = await withSystem(async (tx) => {
        const { rows } = await tx.query(
          `INSERT INTO sources (kind, category, name, url, host, fetch_interval_minutes, min_interval_ms,
              retention_days, terms_notes, terms_reviewed_at, config, respect_robots)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, CASE WHEN $9::text IS NULL THEN NULL ELSE now() END, $10, $11)
           RETURNING *`,
          [s.kind, s.category, s.name, s.url, hostOf(s.url), s.fetchIntervalMinutes, s.minIntervalMs ?? null,
           s.retentionDays, s.termsNotes ?? null, s.config, s.respectRobots],
        );
        await recordAudit(tx, { actor: 'admin', action: 'source.create', target: rows[0].id, detail: { url: s.url, kind: s.kind } });
        return rows[0];
      });
      res.status(201).json(row);
    } catch (e: any) {
      if (e.code === '23505') return res.status(409).json({ error: 'source URL already registered' });
      throw e;
    }
  });

  r.post('/tenants/:tenantId/subscriptions', async (req, res) => {
    const tid = z.uuid().safeParse(req.params.tenantId);
    const b = subscriptionBody.safeParse(req.body);
    if (!tid.success || !b.success) return res.status(400).json({ error: b.error ? z.prettifyError(b.error) : 'invalid tenant id' });
    const pack = getPack(b.data.packId);
    if (!pack) return res.status(400).json({ error: `unknown pack '${b.data.packId}'` });
    let packConfig: Record<string, unknown>;
    try {
      packConfig = pack.validateConfig ? pack.validateConfig(b.data.packConfig) : b.data.packConfig;
    } catch (e) {
      return res.status(400).json({ error: `invalid packConfig: ${(e as Error).message}` });
    }
    const src = await db().query('SELECT id FROM sources WHERE id = $1', [b.data.sourceId]);
    if (!src.rowCount) return res.status(404).json({ error: 'source not found' });
    const row = await withTenant(tid.data, async (tx) => {
      const t = await tx.query('SELECT 1 FROM tenants');
      if (!t.rowCount) return null;
      const { rows } = await tx.query(
        `INSERT INTO tenant_sources (tenant_id, source_id, pack_id, pack_config) VALUES ($1,$2,$3,$4)
         ON CONFLICT (tenant_id, source_id, pack_id) DO UPDATE SET pack_config = EXCLUDED.pack_config, enabled = true
         RETURNING *`,
        [tid.data, b.data.sourceId, pack.id, packConfig],
      );
      await recordAudit(tx, { tenantId: tid.data, actor: 'admin', action: 'subscription.upsert', target: b.data.sourceId, detail: { packId: pack.id } });
      return rows[0];
    });
    if (!row) return res.status(404).json({ error: 'tenant not found' });
    res.status(201).json(row);
  });

  r.post('/sources/:id/collect', async (req, res) => {
    const id = z.uuid().safeParse(req.params.id);
    if (!id.success) return res.status(400).json({ error: 'invalid source id' });
    const src = await db().query('SELECT id FROM sources WHERE id = $1', [id.data]);
    if (!src.rowCount) return res.status(404).json({ error: 'source not found' });
    const jobId = await opts.enqueueCollect(id.data);
    res.status(202).json({ jobId });
  });

  r.get('/tenants', async (_req, res) => {
    const { rows } = await db().query('SELECT * FROM oig_admin_tenants()');
    res.json({ data: rows });
  });

  r.get('/sources', async (_req, res) => {
    const { rows } = await db().query('SELECT * FROM oig_admin_source_overview()');
    res.json({ data: rows });
  });

  r.patch('/sources/:id', async (req, res) => {
    const id = z.uuid().safeParse(req.params.id);
    const b = z.object({ enabled: z.boolean().optional(), fetchIntervalMinutes: z.number().int().min(5).optional() }).strict().safeParse(req.body);
    if (!id.success || !b.success) return res.status(400).json({ error: 'invalid request' });
    const row = await withSystem(async (tx) => {
      const u = await tx.query(
        `UPDATE sources SET enabled = COALESCE($2, enabled), fetch_interval_minutes = COALESCE($3, fetch_interval_minutes)
          WHERE id = $1 RETURNING id, name, enabled, fetch_interval_minutes`,
        [id.data, b.data.enabled ?? null, b.data.fetchIntervalMinutes ?? null],
      );
      if (u.rows[0]) await recordAudit(tx, { actor: 'admin', action: 'source.update', target: id.data, detail: b.data });
      return u.rows[0];
    });
    if (!row) return res.status(404).json({ error: 'source not found' });
    res.json(row);
  });

  r.get('/audit', async (req, res) => {
    const limit = Math.min(Number(req.query.limit ?? 100) || 100, 500);
    const { rows } = await db().query(
      'SELECT id, actor, action, target, decision, reason, detail, at FROM audit_log WHERE tenant_id IS NULL ORDER BY id DESC LIMIT $1',
      [limit],
    );
    res.json({ data: rows });
  });

  return r;
}
