import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { db, withSystem, withTenant, type Tx } from '../lib/db.js';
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
import { evalRouter } from './eval-routes.js';
import { exportSourceRow, MAX_IMPORT_ROWS, parseSourceFile, SOURCE_FILE_FORMAT, toSourceDraft } from '../core/engine/source-file.js';

/** Sector label: whitespace collapsed, empty means "none". */
const sectorField = z
  .string()
  .transform((v) => v.replace(/\s+/g, ' ').trim())
  .pipe(z.string().max(60))
  .transform((v) => (v === '' ? null : v))
  .nullable();

/** Reuse an existing spelling ("giáo dục" → "Giáo dục") so one sector never splits into two groups. */
async function canonicalSector(tx: { query: (q: string, p?: unknown[]) => Promise<{ rows: any[] }> }, v: string | null | undefined) {
  if (v == null) return v ?? null;
  const { rows } = await tx.query(
    'SELECT sector FROM sources WHERE lower(sector) = lower($1) GROUP BY sector ORDER BY count(*) DESC LIMIT 1', [v]);
  return rows[0]?.sector ?? v;
}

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
    sector: sectorField.optional(),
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
  sector: sectorField.optional(),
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

  // ── Tenant administration ──

  r.get('/tenants/:tenantId', async (req, res) => {
    const tid = z.uuid().safeParse(req.params.tenantId);
    if (!tid.success) return res.status(404).json({ error: 'not found' });
    const out = await withTenant(tid.data, async (tx) => {
      const t = await tx.query('SELECT id, slug, name, status, created_at, llm_monthly_token_budget FROM tenants');
      if (!t.rows[0]) return null;
      const [keys, subs, packs, counts] = await Promise.all([
        tx.query('SELECT key_prefix, label, scopes, created_at, last_used_at, revoked_at FROM api_keys ORDER BY created_at DESC'),
        tx.query(
          `SELECT ts.source_id, ts.pack_id, ts.pack_config, ts.enabled, ts.created_at,
                  s.name AS source_name, s.url AS source_url, s.kind, s.enabled AS source_enabled, s.last_fetched_at
             FROM tenant_sources ts JOIN sources s ON s.id = ts.source_id ORDER BY s.name, ts.pack_id`),
        tx.query('SELECT pack_id, config, updated_at FROM tenant_packs ORDER BY pack_id'),
        tx.query(`SELECT pack_id, count(*)::int AS n FROM signals GROUP BY pack_id`),
      ]);
      return { tenant: t.rows[0], keys: keys.rows, subscriptions: subs.rows, packs: packs.rows, signalsByPack: counts.rows };
    });
    if (!out) return res.status(404).json({ error: 'not found' });
    res.json(out);
  });

  r.patch('/tenants/:tenantId', async (req, res) => {
    const tid = z.uuid().safeParse(req.params.tenantId);
    const b = z.object({ status: z.enum(['active', 'suspended']).optional(), name: z.string().min(1).max(200).optional() }).strict().safeParse(req.body);
    if (!tid.success || !b.success) return res.status(400).json({ error: 'invalid request' });
    const row = await withTenant(tid.data, async (tx) => {
      const u = await tx.query(
        'UPDATE tenants SET status = COALESCE($1, status), name = COALESCE($2, name) RETURNING id, slug, name, status',
        [b.data.status ?? null, b.data.name ?? null],
      );
      if (u.rows[0]) await recordAudit(tx, { tenantId: tid.data, actor: 'admin', action: b.data.status ? `tenant.${b.data.status === 'active' ? 'reactivate' : 'suspend'}` : 'tenant.update', target: tid.data, detail: b.data });
      return u.rows[0];
    });
    if (!row) return res.status(404).json({ error: 'tenant not found' });
    await sync();
    res.json(row);
  });

  r.put('/tenants/:tenantId/packs/:packId', async (req, res) => {
    const tid = z.uuid().safeParse(req.params.tenantId);
    const pack = getPack(String(req.params.packId));
    if (!tid.success) return res.status(400).json({ error: 'invalid tenant id' });
    if (!pack) return res.status(404).json({ error: 'unknown pack' });
    const cfg = z.record(z.string(), z.unknown()).safeParse(req.body?.config ?? {});
    if (!cfg.success) return res.status(400).json({ error: 'config must be an object' });
    let config: Record<string, unknown>;
    try { config = pack.validateConfig ? pack.validateConfig(cfg.data) : cfg.data; }
    catch (e) { return res.status(400).json({ error: `Cấu hình không hợp lệ: ${(e as Error).message}` }); }
    const row = await withTenant(tid.data, async (tx) => {
      if (!(await tx.query('SELECT 1 FROM tenants')).rowCount) return null;
      const u = await tx.query(
        `INSERT INTO tenant_packs (tenant_id, pack_id, config) VALUES ($1,$2,$3)
         ON CONFLICT (tenant_id, pack_id) DO UPDATE SET config = EXCLUDED.config, updated_at = now() RETURNING *`,
        [tid.data, pack.id, config],
      );
      await recordAudit(tx, { tenantId: tid.data, actor: 'admin', action: 'tenant_pack.update', target: pack.id });
      return u.rows[0];
    });
    if (!row) return res.status(404).json({ error: 'tenant not found' });
    res.json(row);
  });

  /** Bulk: subscribe or unsubscribe many sources to one tenant + pack, atomically. */
  r.post('/tenants/:tenantId/subscriptions/bulk', async (req, res) => {
    const tid = z.uuid().safeParse(req.params.tenantId);
    const b = z.object({
      /** clear_override: drop per-source pack_config so the tenant-level config applies. */
      action: z.enum(['add', 'remove', 'clear_override']),
      sourceIds: z.array(z.uuid()).min(1).max(500),
      packId: z.string(),
      packConfig: z.record(z.string(), z.unknown()).default({}),
    }).safeParse(req.body);
    if (!tid.success || !b.success) return res.status(400).json({ error: b.error ? z.prettifyError(b.error) : 'invalid tenant id' });
    const pack = getPack(b.data.packId);
    if (!pack) return res.status(400).json({ error: `unknown pack '${b.data.packId}'` });
    let packConfig = b.data.packConfig;
    if (b.data.action === 'add' && Object.keys(packConfig).length && pack.validateConfig) {
      try { packConfig = pack.validateConfig(packConfig); } catch (e) { return res.status(400).json({ error: `invalid packConfig: ${(e as Error).message}` }); }
    }
    const ids = [...new Set(b.data.sourceIds)];
    const known = await db().query('SELECT id FROM sources WHERE id = ANY($1::uuid[])', [ids]);
    if (known.rowCount !== ids.length) return res.status(404).json({ error: 'one or more sources not found' });
    const changed = await withTenant(tid.data, async (tx) => {
      if (!(await tx.query('SELECT 1 FROM tenants')).rowCount) return null;
      const r2 = b.data.action === 'clear_override'
        ? await tx.query(`UPDATE tenant_sources SET pack_config = '{}'::jsonb WHERE source_id = ANY($1::uuid[]) AND pack_id = $2`, [ids, pack.id])
        : b.data.action === 'add'
        ? await tx.query(
            `INSERT INTO tenant_sources (tenant_id, source_id, pack_id, pack_config)
             SELECT $1, unnest($2::uuid[]), $3, $4
             ON CONFLICT (tenant_id, source_id, pack_id) DO UPDATE SET enabled = true`,
            [tid.data, ids, pack.id, packConfig])
        : await tx.query('DELETE FROM tenant_sources WHERE source_id = ANY($1::uuid[]) AND pack_id = $2', [ids, pack.id]);
      await recordAudit(tx, { tenantId: tid.data, actor: 'admin', action: `subscription.bulk_${b.data.action}`, target: pack.id, detail: { count: ids.length } });
      return r2.rowCount ?? 0;
    });
    if (changed === null) return res.status(404).json({ error: 'tenant not found' });
    await sync();
    res.json({ changed });
  });

  /** Bulk: pause/resume and/or set the sector of many sources. */
  r.post('/sources/bulk', async (req, res) => {
    const b = z
      .object({ sourceIds: z.array(z.uuid()).min(1).max(500), enabled: z.boolean().optional(), sector: sectorField.optional() })
      .strict()
      .refine((v) => v.enabled !== undefined || v.sector !== undefined, { message: 'enabled or sector is required' })
      .safeParse(req.body);
    if (!b.success) return res.status(400).json({ error: z.prettifyError(b.error) });
    const { sourceIds, enabled } = b.data;
    const out = await withSystem(async (tx) => {
      const sector = b.data.sector === undefined ? undefined : await canonicalSector(tx, b.data.sector);
      const u = await tx.query(
        `UPDATE sources SET enabled = COALESCE($2, enabled),
                sector = CASE WHEN $3::boolean THEN $4::text ELSE sector END
          WHERE id = ANY($1::uuid[])`,
        [sourceIds, enabled ?? null, sector !== undefined, sector ?? null],
      );
      const action = sector !== undefined ? 'source.bulk_sector' : enabled ? 'source.bulk_resume' : 'source.bulk_pause';
      await recordAudit(tx, { actor: 'admin', action, detail: { count: sourceIds.length, enabled, sector } });
      return { changed: u.rowCount ?? 0, sector };
    });
    if (enabled !== undefined) await sync();
    res.json(out);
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

  async function insertSource(tx: Tx, s: z.infer<typeof sourceBody>) {
    const { rows } = await tx.query(
      `INSERT INTO sources (kind, category, name, url, host, fetch_interval_minutes, min_interval_ms,
          retention_days, terms_notes, terms_reviewed_at, config, respect_robots, sector)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, CASE WHEN $9::text IS NULL THEN NULL ELSE now() END, $10, $11, $12)
       RETURNING *`,
      [s.kind, s.category, s.name, s.url, hostOf(s.url), s.fetchIntervalMinutes, s.minIntervalMs ?? null,
       s.retentionDays, s.termsNotes ?? null, s.config, s.respectRobots, await canonicalSector(tx, s.sector)],
    );
    return rows[0];
  }

  r.post('/sources', async (req, res) => {
    const b = sourceBody.safeParse(req.body);
    if (!b.success) return res.status(400).json({ error: z.prettifyError(b.error) });
    const s = b.data;
    if (!registeredAdapterKinds().includes(s.kind)) {
      return res.status(400).json({ error: `no adapter available yet for kind '${s.kind}'` });
    }
    try {
      const row = await withSystem(async (tx) => {
        const created = await insertSource(tx, s);
        await recordAudit(tx, { actor: 'admin', action: 'source.create', target: created.id, detail: { url: s.url, kind: s.kind } });
        return created;
      });
      await sync();
      res.status(201).json(row);
    } catch (e: any) {
      if (e.code === '23505') return res.status(409).json({ error: 'source URL already registered' });
      throw e;
    }
  });

  /**
   * Import many sources from CSV or JSON (oig.sources/v1). dryRun (default)
   * only reports what would happen; each row passes the same validation as a
   * hand-made source. Optionally attaches new and already-registered rows to a
   * tenant + pack (the tenant-level pack config applies).
   */
  r.post('/sources/import', async (req, res) => {
    const b = z.object({
      text: z.string().max(250_000),
      defaultSector: sectorField.optional(),
      dryRun: z.boolean().default(true),
      rows: z.array(z.number().int().min(0)).max(MAX_IMPORT_ROWS).optional(),
      attach: z.object({ tenantId: z.uuid(), packId: z.string() }).optional(),
    }).strict().safeParse(req.body);
    if (!b.success) return res.status(400).json({ error: z.prettifyError(b.error) });
    let parsed;
    try { parsed = parseSourceFile(b.data.text); } catch (e) { return res.status(400).json({ error: (e as Error).message }); }

    const kinds = registeredAdapterKinds();
    const drafts = parsed.rows.map((raw) => toSourceDraft(raw, { sector: b.data.defaultSector ?? null }));
    const urls = drafts.map((d) => (typeof d.url === 'string' ? d.url : '')).filter(Boolean);
    const existing = new Map<string, { id: string; sector: string | null }>(
      (await db().query('SELECT id, url, sector FROM sources WHERE url = ANY($1::text[])', [urls])).rows.map((x) => [x.url, { id: x.id, sector: x.sector }]));
    const seen = new Set<string>();
    type Row = { index: number; status: 'new' | 'exists' | 'duplicate' | 'invalid'; error?: string; draft: Record<string, unknown>; sourceId?: string; value?: z.infer<typeof sourceBody> };
    const rows: Row[] = drafts.map((d, index) => {
      const brief = { name: d.name, url: d.url, kind: d.kind, category: d.category ?? 'web', sector: d.sector ?? null };
      if (d.__invalid) return { index, status: 'invalid', error: 'Dòng không phải một đối tượng', draft: {} };
      const v = sourceBody.safeParse(d);
      if (!v.success) {
        const error = v.error.issues.map((i) => `${i.path.join('.') || 'dòng'}: ${i.message}`).join('; ');
        return { index, status: 'invalid', error, draft: brief };
      }
      if (!kinds.includes(v.data.kind)) return { index, status: 'invalid', error: `Chưa có adapter cho loại '${v.data.kind}'`, draft: brief };
      const full = { ...brief, kind: v.data.kind, category: v.data.category, name: v.data.name, sector: v.data.sector ?? null };
      if (seen.has(v.data.url)) return { index, status: 'duplicate', error: 'Trùng địa chỉ với một dòng phía trên', draft: full };
      seen.add(v.data.url);
      const ex = existing.get(v.data.url);
      // Import never edits a registered source: show what it actually has.
      if (ex) return { index, status: 'exists', draft: { ...full, sector: ex.sector }, sourceId: ex.id };
      return { index, status: 'new', draft: full, value: v.data };
    });

    let pack: ReturnType<typeof getPack>;
    if (b.data.attach) {
      pack = getPack(b.data.attach.packId);
      if (!pack) return res.status(400).json({ error: `unknown pack '${b.data.attach.packId}'` });
      const t = await withTenant(b.data.attach.tenantId, (tx) => tx.query('SELECT status FROM tenants'));
      if (!t.rows[0]) return res.status(404).json({ error: 'tenant not found' });
      if (t.rows[0].status !== 'active') return res.status(400).json({ error: 'Tenant đang ngừng hoạt động' });
    }

    const selected = b.data.rows ? new Set(b.data.rows) : null;
    const chosen = rows.filter((x) => !selected || selected.has(x.index));
    let created = 0, attached = 0;
    if (!b.data.dryRun) {
      try {
        await withSystem(async (tx) => {
          for (const x of chosen) {
            if (x.status !== 'new') continue;
            const row = await insertSource(tx, x.value!);
            x.sourceId = row.id; x.status = 'exists'; x.draft.sector = row.sector; created++;
            (x as Row & { created?: boolean }).created = true;
          }
          await recordAudit(tx, { actor: 'admin', action: 'source.import', detail: { format: parsed.format, rows: rows.length, created } });
        });
      } catch (e: any) {
        if (e.code === '23505') return res.status(409).json({ error: 'Một địa chỉ vừa được đăng ký ở nơi khác; xem trước lại rồi nhập.' });
        throw e;
      }
      if (b.data.attach && pack) {
        const ids = chosen.filter((x) => x.sourceId).map((x) => x.sourceId!);
        if (ids.length) {
          attached = await withTenant(b.data.attach.tenantId, async (tx) => {
            const r2 = await tx.query(
              `INSERT INTO tenant_sources (tenant_id, source_id, pack_id) SELECT $1, unnest($2::uuid[]), $3
               ON CONFLICT (tenant_id, source_id, pack_id) DO UPDATE SET enabled = true`,
              [b.data.attach!.tenantId, ids, pack!.id]);
            await recordAudit(tx, { tenantId: b.data.attach!.tenantId, actor: 'admin', action: 'subscription.bulk_add', target: pack!.id, detail: { count: ids.length, via: 'import' } });
            return r2.rowCount ?? 0;
          });
        }
      }
      await sync();
    }
    res.json({
      format: parsed.format, dryRun: b.data.dryRun, created, attached,
      rows: rows.map(({ value: _v, ...x }) => x),
      counts: { new: rows.filter((x) => x.status === 'new').length, exists: rows.filter((x) => x.status === 'exists').length,
                invalid: rows.filter((x) => x.status === 'invalid' || x.status === 'duplicate').length },
    });
  });

  /** Export sources (all, or ?ids=a,b) as oig.sources/v1. Credential-like config keys are removed. */
  r.get('/sources/export', async (req, res) => {
    const ids = typeof req.query.ids === 'string' && req.query.ids ? req.query.ids.split(',') : null;
    if (ids && ids.some((i) => !z.uuid().safeParse(i).success)) return res.status(400).json({ error: 'invalid ids' });
    const { rows } = await db().query(
      `SELECT * FROM sources WHERE ($1::uuid[] IS NULL OR id = ANY($1)) ORDER BY sector NULLS LAST, name`, [ids]);
    res.setHeader('content-disposition', `attachment; filename="oig-sources-${new Date().toISOString().slice(0, 10)}.json"`);
    res.json({ format: SOURCE_FILE_FORMAT, exportedAt: new Date().toISOString(), sources: rows.map(exportSourceRow) });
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
           config = COALESCE($10, config),
           sector = CASE WHEN $11::boolean THEN $12::text ELSE sector END
         WHERE id = $1 RETURNING *`,
        [id.data, p.name ?? null, p.enabled ?? null, p.fetchIntervalMinutes ?? null,
         p.minIntervalMs !== undefined, p.minIntervalMs ?? null, p.retentionDays ?? null,
         p.termsNotes !== undefined, p.termsNotes ?? null, p.config ?? null,
         p.sector !== undefined, p.sector === undefined ? null : await canonicalSector(tx, p.sector)],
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

  r.get('/catalog', async (_req, res) => {
    const sectors = await db().query(
      `SELECT sector AS name, count(*)::int AS sources FROM sources WHERE sector IS NOT NULL GROUP BY sector ORDER BY sector`);
    res.json({
      sectors: sectors.rows,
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

  r.use('/eval', evalRouter(opts));

  return r;
}
