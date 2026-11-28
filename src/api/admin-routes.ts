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
import { listPacks } from '../packs/index.js';
import { getTemplate, providerCredentialStatus, TEMPLATES } from '../core/engine/templates.js';
import { discoverFeeds, probeSource } from '../core/engine/probe.js';
import type { AppOptions } from './app.js';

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

const draftSchema = z.object({
  kind: z.enum(['rss', 'http', 'api']),
  category: z.enum(['web', 'developer', 'community', 'authorized']),
  name: z.string().min(1).max(200),
  url: z.url({ protocol: /^https?$/ }),
  respectRobots: z.boolean().default(true),
  fetchIntervalMinutes: z.number().int().min(5).default(60),
  termsNotes: z.string().max(2000).optional(),
  config: z.record(z.string(), z.unknown()).default({}),
});

const sourcePatch = z.object({
  name: z.string().min(1).max(200).optional(),
  enabled: z.boolean().optional(),
  fetchIntervalMinutes: z.number().int().min(5).optional(),
  minIntervalMs: z.number().int().min(1000).nullable().optional(),
  retentionDays: z.number().int().min(1).optional(),
  termsNotes: z.string().max(2000).nullable().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
}).strict();

export function adminRouter(opts: AppOptions): Router {
  const sync = () => (opts.syncSchedules ? opts.syncSchedules().catch(() => undefined) : Promise.resolve());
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
      await sync();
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
    await sync();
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
    const b = sourcePatch.safeParse(req.body);
    if (!id.success) return res.status(400).json({ error: 'invalid source id' });
    if (!b.success) return res.status(400).json({ error: `${z.prettifyError(b.error)} (URL, loại và nhóm nguồn không sửa được; hãy tạo nguồn mới)` });
    const p = b.data;
    const row = await withSystem(async (tx) => {
      const cur = await tx.query('SELECT kind, config FROM sources WHERE id = $1 FOR UPDATE', [id.data]);
      if (!cur.rows[0]) return null;
      if (p.config && cur.rows[0].kind === 'api' && p.config.provider !== cur.rows[0].config?.provider) {
        throw Object.assign(new Error('config.provider of an api source cannot change'), { status: 400 });
      }
      const u = await tx.query(
        `UPDATE sources SET
           name = COALESCE($2, name), enabled = COALESCE($3, enabled),
           fetch_interval_minutes = COALESCE($4, fetch_interval_minutes),
           min_interval_ms = CASE WHEN $5::boolean THEN $6::int ELSE min_interval_ms END,
           retention_days = COALESCE($7, retention_days),
           terms_notes = CASE WHEN $8::boolean THEN $9::text ELSE terms_notes END,
           terms_reviewed_at = CASE WHEN $8::boolean AND $9::text IS NOT NULL THEN now() ELSE terms_reviewed_at END,
           config = COALESCE($10, config)
         WHERE id = $1 RETURNING *`,
        [id.data, p.name ?? null, p.enabled ?? null, p.fetchIntervalMinutes ?? null,
         p.minIntervalMs !== undefined, p.minIntervalMs ?? null, p.retentionDays ?? null,
         p.termsNotes !== undefined, p.termsNotes ?? null, p.config ?? null],
      );
      await recordAudit(tx, { actor: 'admin', action: 'source.update', target: id.data, detail: p });
      return u.rows[0];
    }).catch((e) => { if (e.status === 400) return { __error: e.message }; throw e; });
    if (!row) return res.status(404).json({ error: 'source not found' });
    if ('__error' in row) return res.status(400).json({ error: row.__error });
    await sync();
    res.json(row);
  });

  r.get('/sources/:id', async (req, res) => {
    const id = z.uuid().safeParse(req.params.id);
    if (!id.success) return res.status(404).json({ error: 'not found' });
    const src = await db().query('SELECT * FROM sources WHERE id = $1', [id.data]);
    if (!src.rows[0]) return res.status(404).json({ error: 'not found' });
    const [subs, evidence, decisions, docs, counts] = await Promise.all([
      db().query('SELECT * FROM oig_admin_source_subscriptions($1)', [id.data]),
      db().query(
        `SELECT id, fetched_at, http_status, byte_size, content_hash, raw_ref_evidence_id IS NOT NULL AS unchanged,
                raw IS NULL AND raw_ref_evidence_id IS NULL AS purged, adapter, adapter_version, final_url
           FROM evidence WHERE source_id = $1 ORDER BY fetched_at DESC LIMIT 20`, [id.data]),
      db().query('SELECT id, action, decision, reason, target, at FROM oig_admin_audit(20, $1)', [id.data]),
      db().query(
        `SELECT id, title, canonical_url, published_at, first_seen_at, language, near_duplicate_of IS NOT NULL AS near_duplicate
           FROM documents WHERE source_id = $1 ORDER BY first_seen_at DESC LIMIT 10`, [id.data]),
      db().query(`SELECT count(*)::int AS document_count FROM documents WHERE source_id = $1`, [id.data]),
    ]);
    res.json({ source: src.rows[0], subscriptions: subs.rows, evidence: evidence.rows, decisions: decisions.rows, documents: docs.rows, ...counts.rows[0] });
  });

  // ── Engine: catalog, templates, discovery, dry run ──

  r.get('/catalog', (_req, res) => {
    res.json({
      templates: TEMPLATES.map(({ build: _b, ...t }) => t),
      providers: providerCredentialStatus(),
      packs: listPacks().map((p) => ({ id: p.id, version: p.version, description: p.description, configFields: p.configFields ?? [] })),
    });
  });

  r.post('/templates/:id/draft', (req, res) => {
    const t = getTemplate(String(req.params.id));
    if (!t) return res.status(404).json({ error: 'unknown template' });
    const fields = z.record(z.string(), z.string().max(2000)).safeParse(req.body?.fields ?? {});
    if (!fields.success) return res.status(400).json({ error: 'fields must be strings' });
    try {
      res.json({ draft: t.build(fields.data) });
    } catch (e) {
      res.status(400).json({ error: e instanceof z.ZodError ? 'Địa chỉ không hợp lệ (cần bắt đầu bằng http:// hoặc https://)' : (e as Error).message });
    }
  });

  r.post('/discover', async (req, res) => {
    if (!opts.runtime) return res.status(503).json({ error: 'discovery unavailable' });
    const url = z.url({ protocol: /^https?$/ }).safeParse(req.body?.url);
    if (!url.success) return res.status(400).json({ error: 'Địa chỉ không hợp lệ (cần bắt đầu bằng http:// hoặc https://)' });
    res.json(await discoverFeeds(opts.runtime, url.data));
  });

  r.post('/probe', async (req, res) => {
    if (!opts.runtime) return res.status(503).json({ error: 'probe unavailable' });
    const d = draftSchema.safeParse(req.body?.draft);
    if (!d.success) return res.status(400).json({ error: z.prettifyError(d.error) });
    res.json(await probeSource(opts.runtime, d.data));
  });

  r.delete('/tenants/:tenantId/subscriptions/:sourceId/:packId', async (req, res) => {
    const tid = z.uuid().safeParse(req.params.tenantId);
    const sid = z.uuid().safeParse(req.params.sourceId);
    if (!tid.success || !sid.success) return res.status(400).json({ error: 'invalid request' });
    const n = await withTenant(tid.data, async (tx) => {
      const d = await tx.query('DELETE FROM tenant_sources WHERE source_id = $1 AND pack_id = $2', [sid.data, String(req.params.packId)]);
      if (d.rowCount) await recordAudit(tx, { tenantId: tid.data, actor: 'admin', action: 'subscription.delete', target: sid.data, detail: { packId: req.params.packId } });
      return d.rowCount ?? 0;
    });
    if (!n) return res.status(404).json({ error: 'subscription not found' });
    await sync();
    res.status(204).end();
  });

  r.get('/audit', async (req, res) => {
    const limit = Math.min(Number(req.query.limit ?? 100) || 100, 500);
    const { rows } = await db().query('SELECT id, actor, action, target, decision, reason, detail, at FROM oig_admin_audit($1)', [limit]);
    res.json({ data: rows });
  });

  return r;
}
