import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { db, withTenant } from '../lib/db.js';
import { generateApiKey } from '../lib/hash.js';
import { recordAudit } from '../core/store/audit.js';
import { parseSourceFile } from '../core/engine/source-file.js';
import { getPack } from '../packs/index.js';
import type { DomainPack } from '../core/types.js';
import { commitSourceImport, planSourceImport, publicRow, type ImportRow } from './source-schema.js';
import type { AppOptions } from './app.js';

/**
 * Opening a tenant in one go (Quản trị → Tenant → Mở tenant mới):
 *   GET  /v1/admin/onboarding/suggest?packs=a,b  sources, volumes and an AI budget estimate
 *   POST /v1/admin/onboarding                     tenant + key + pack config + sources + budget, one transaction
 * and the readiness checklist shown on the tenant page afterwards.
 */

/** Assumptions behind the AI budget estimate; shown to the admin next to the number. */
export const ESTIMATE = {
  tokensPerCall: 2500,
  /**
   * Share of collected items that reach the AI: only items that mention a watched
   * organisation or the market get past the keyword gate. General news feeds sit at
   * the low end, an organisation's own pages at the high end.
   */
  shareLow: 0.1,
  shareHigh: 0.3,
  /** Items per day for a source with no history yet. */
  defaultPerDay: { rss: 5, http: 0.2, api: 3, browser: 0 } as Record<string, number>,
};

const roundUp = (n: number, step: number) => Math.ceil(n / step) * step;

export function estimateMonthlyTokens(perDay: number[]) {
  const daily = perDay.reduce((a, b) => a + b, 0);
  const low = Math.round(daily * 30 * ESTIMATE.shareLow * ESTIMATE.tokensPerCall);
  const high = Math.round(daily * 30 * ESTIMATE.shareHigh * ESTIMATE.tokensPerCall);
  // Headroom over the high estimate, rounded so the number is easy to read and adjust.
  const recommended = high === 0 ? 0 : Math.max(100_000, roundUp(high * 1.2, 100_000));
  return { itemsPerDay: Math.round(daily * 10) / 10, low, high, recommended };
}

/** Packs whose config asks for a watch list ("lines" fields such as schools / entities). */
function listFields(p: DomainPack) {
  return (p.configFields ?? []).filter((f) => f.type === 'lines').map((f) => f.name);
}
/** Organisations the pack already knows without any tenant config (beyond the market bucket). */
function defaultEntities(p: DomainPack): number {
  if (!p.evaluation) return 0;
  try { return p.evaluation.entities({}).filter((e) => e.id !== 'market').length; } catch { return 0; }
}

const sameSector = (a: string | null | undefined, b: string | null | undefined) =>
  !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();

async function sourceOverview() {
  const [rows, vol] = await Promise.all([
    db().query('SELECT * FROM oig_admin_source_overview()'),
    db().query(
      `SELECT d.source_id, count(*)::float8 / GREATEST(1, LEAST(14, EXTRACT(EPOCH FROM now() - s.created_at) / 86400)) AS per_day
         FROM documents d JOIN sources s ON s.id = d.source_id
        WHERE d.first_seen_at >= now() - interval '14 days'
        GROUP BY d.source_id, s.created_at`),
  ]);
  const perDay = new Map<string, number>(vol.rows.map((v) => [v.source_id, Number(v.per_day)]));
  return rows.rows.map((s) => {
    const healthy = s.enabled && (s.last_decision === null || s.last_decision === 'allow' || (s.last_reason ?? '').startsWith('rate_limit'))
      && !(s.last_http_status >= 400);
    const observed = perDay.get(s.id);
    return {
      id: s.id as string, name: s.name as string, url: s.url as string, kind: s.kind as string, sector: s.sector as string | null,
      enabled: s.enabled as boolean, healthy, lastDecision: s.last_decision as string | null, lastReason: s.last_reason as string | null,
      perDay: observed ?? ESTIMATE.defaultPerDay[s.kind] ?? 1, measured: observed !== undefined,
    };
  });
}

const onboardBody = z.object({
  name: z.string().trim().min(1).max(200),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/),
  packs: z.array(z.object({
    packId: z.string(),
    config: z.record(z.string(), z.unknown()).default({}),
    sourceIds: z.array(z.uuid()).max(500).default([]),
  }).strict()).min(1).max(20),
  /** Sources to create from a pasted CSV/JSON (same rules as the import page), attached to one pack. */
  newSources: z.object({
    text: z.string().max(250_000),
    defaultSector: z.string().trim().max(60).optional(),
    rows: z.array(z.number().int().min(0)).max(500).optional(),
    packId: z.string(),
  }).strict().optional(),
  llmMonthlyTokens: z.number().int().min(0).max(1_000_000_000).default(0),
  keyLabel: z.string().trim().max(200).default('initial'),
}).strict();

export function onboardingRouter(opts: AppOptions): Router {
  const r = Router();
  const sync = () => (opts.syncSchedules ? opts.syncSchedules().catch(() => undefined) : Promise.resolve());

  r.get('/suggest', async (req, res) => {
    const ids = typeof req.query.packs === 'string' && req.query.packs ? req.query.packs.split(',') : [];
    const packs = ids.map((id) => getPack(id)).filter((p): p is DomainPack => !!p);
    const [sources, evals, tenants] = await Promise.all([
      sourceOverview(),
      db().query(`SELECT s.pack_id, count(DISTINCT s.id)::int AS sets, bool_or(r.status = 'done') AS scored
                    FROM eval_sets s LEFT JOIN eval_runs r ON r.set_id = s.id GROUP BY s.pack_id`),
      db().query('SELECT id, slug, name FROM oig_admin_tenants() ORDER BY name'),
    ]);
    const evalBy = new Map(evals.rows.map((e) => [e.pack_id, e]));
    const out = packs.map((p) => {
      const matching = sources.filter((s) => sameSector(s.sector, p.sector));
      return {
        id: p.id, name: p.name ?? p.id, sector: p.sector ?? null, usesLlm: p.usesLlm !== false,
        configFields: p.configFields ?? [], listFields: listFields(p), defaultEntities: defaultEntities(p),
        evaluated: !!evalBy.get(p.id)?.scored,
        // Suggested = same sector and working; a broken source is listed but not pre-selected.
        sources: matching.map((s) => ({ ...s, suggested: s.healthy && s.enabled })),
      };
    });
    res.json({
      packs: out,
      allSources: sources,
      tenants: tenants.rows,
      assumptions: ESTIMATE,
    });
  });

  /** Budget estimate for a concrete selection (the wizard calls this as the admin ticks sources). */
  r.post('/estimate', async (req, res) => {
    const b = z.object({ sourceIds: z.array(z.uuid()).max(1000), newSourceKinds: z.array(z.string()).max(500).default([]), aiPacks: z.boolean().default(true) })
      .strict().safeParse(req.body);
    if (!b.success) return res.status(400).json({ error: z.prettifyError(b.error) });
    if (!b.data.aiPacks) return res.json({ ...estimateMonthlyTokens([]), assumptions: ESTIMATE });
    const all = new Map((await sourceOverview()).map((s) => [s.id, s]));
    const perDay = [...new Set(b.data.sourceIds)].map((id) => all.get(id)?.perDay ?? 0)
      .concat(b.data.newSourceKinds.map((k) => ESTIMATE.defaultPerDay[k] ?? 1));
    res.json({ ...estimateMonthlyTokens(perDay), assumptions: ESTIMATE });
  });

  r.post('/', async (req, res) => {
    const b = onboardBody.safeParse(req.body);
    if (!b.success) return res.status(400).json({ error: z.prettifyError(b.error) });
    const d = b.data;

    // Validate everything before writing anything.
    const packs: { pack: DomainPack; config: Record<string, unknown>; sourceIds: string[] }[] = [];
    for (const p of d.packs) {
      const pack = getPack(p.packId);
      if (!pack) return res.status(400).json({ error: `Pack '${p.packId}' không tồn tại hoặc chưa bật` });
      let config = p.config;
      const hasValues = Object.values(config).some((v) => (Array.isArray(v) ? v.some((x) => String(x).trim()) : v !== '' && v != null));
      if (hasValues && pack.validateConfig) {
        try { config = pack.validateConfig(config); } catch (e) { return res.status(400).json({ error: `Cấu hình ${pack.name ?? pack.id}: ${(e as Error).message}` }); }
      } else if (!hasValues) config = {};
      packs.push({ pack, config, sourceIds: [...new Set(p.sourceIds)] });
    }
    if (new Set(packs.map((p) => p.pack.id)).size !== packs.length) return res.status(400).json({ error: 'Mỗi Pack chỉ chọn một lần' });
    const allIds = [...new Set(packs.flatMap((p) => p.sourceIds))];
    if (allIds.length) {
      const known = await db().query('SELECT id FROM sources WHERE id = ANY($1::uuid[])', [allIds]);
      if (known.rowCount !== allIds.length) return res.status(400).json({ error: 'Có nguồn không còn tồn tại; tải lại wizard' });
    }
    let plan: ImportRow[] = [];
    if (d.newSources?.text.trim()) {
      if (!packs.some((p) => p.pack.id === d.newSources!.packId)) return res.status(400).json({ error: 'Nguồn mới phải gắn với một Pack đã chọn' });
      try { plan = await planSourceImport(parseSourceFile(d.newSources.text).rows, { sector: d.newSources.defaultSector ?? null }); }
      catch (e) { return res.status(400).json({ error: (e as Error).message }); }
      if (d.newSources.rows) { const keep = new Set(d.newSources.rows); plan = plan.filter((x) => keep.has(x.index)); }
    }

    const id = randomUUID();
    const key = generateApiKey();
    let created = 0, subscriptions = 0;
    try {
      await withTenant(id, async (tx) => {
        await tx.query('INSERT INTO tenants (id, slug, name, llm_monthly_token_budget) VALUES ($1,$2,$3,$4)', [id, d.slug, d.name, d.llmMonthlyTokens]);
        await tx.query('INSERT INTO api_keys (tenant_id, key_prefix, key_hash, label, scopes) VALUES ($1,$2,$3,$4,$5)',
          [id, key.prefix, key.hash, d.keyLabel, ['signals:read', 'signals:write']]);
        for (const p of packs) {
          if (Object.keys(p.config).length) {
            await tx.query('INSERT INTO tenant_packs (tenant_id, pack_id, config) VALUES ($1,$2,$3)', [id, p.pack.id, p.config]);
          }
        }
        if (plan.length) {
          created = await commitSourceImport(tx, plan);
          const target = packs.find((p) => p.pack.id === d.newSources!.packId)!;
          target.sourceIds.push(...plan.filter((x) => x.sourceId).map((x) => x.sourceId!));
        }
        for (const p of packs) {
          if (!p.sourceIds.length) continue;
          const u = await tx.query(
            `INSERT INTO tenant_sources (tenant_id, source_id, pack_id) SELECT $1, unnest($2::uuid[]), $3 ON CONFLICT DO NOTHING`,
            [id, [...new Set(p.sourceIds)], p.pack.id]);
          subscriptions += u.rowCount ?? 0;
        }
        await recordAudit(tx, { tenantId: id, actor: 'admin', action: 'tenant.onboard', target: id, detail: {
          slug: d.slug, packs: packs.map((p) => p.pack.id), subscriptions, sourcesCreated: created, llmMonthlyTokens: d.llmMonthlyTokens } });
      });
    } catch (e: any) {
      if (e.code === '23505' && String(e.constraint ?? e.detail ?? '').includes('slug')) return res.status(409).json({ error: `Mã “${d.slug}” đã được dùng` });
      if (e.code === '23505') return res.status(409).json({ error: 'Một nguồn trong danh sách vừa được tạo ở nơi khác; thử lại' });
      throw e;
    }
    await sync();
    res.status(201).json({
      id, slug: d.slug, name: d.name, apiKey: key.key,
      summary: { packs: packs.map((p) => p.pack.id), subscriptions, sourcesCreated: created, llmMonthlyTokens: d.llmMonthlyTokens },
      newSources: plan.map(publicRow),
      note: 'apiKey is shown once; store it securely',
    });
  });

  return r;
}

// ── Readiness ────────────────────────────────────────────────

export interface ReadinessCheck { id: string; status: 'ok' | 'warn' | 'todo'; title: string; detail: string }

/** What still stands between this tenant and useful signals. Read-only; counts and names only. */
export async function tenantReadiness(tenantId: string): Promise<ReadinessCheck[]> {
  const t = await withTenant(tenantId, async (tx) => {
    const [tenant, keys, subs, packs, signals, usage] = await Promise.all([
      tx.query('SELECT status, llm_monthly_token_budget FROM tenants'),
      tx.query('SELECT count(*) FILTER (WHERE revoked_at IS NULL)::int AS active, count(*) FILTER (WHERE revoked_at IS NULL AND last_used_at IS NOT NULL)::int AS used FROM api_keys'),
      tx.query('SELECT source_id, pack_id FROM tenant_sources WHERE enabled'),
      tx.query('SELECT pack_id, config FROM tenant_packs'),
      tx.query('SELECT count(*)::int AS n FROM signals'),
      tx.query(`SELECT COALESCE(sum(input_tokens + output_tokens), 0)::int AS used FROM llm_calls WHERE created_at >= date_trunc('month', now())`),
    ]);
    return { tenant: tenant.rows[0], keys: keys.rows[0], subs: subs.rows, packs: packs.rows, signals: signals.rows[0].n, used: usage.rows[0].used };
  });
  if (!t.tenant) return [];
  const checks: ReadinessCheck[] = [];
  const add = (id: string, status: ReadinessCheck['status'], title: string, detail: string) => checks.push({ id, status, title, detail });

  add('status', t.tenant.status === 'active' ? 'ok' : 'warn', 'Tenant đang hoạt động',
    t.tenant.status === 'active' ? 'Đang hoạt động.' : 'Tenant đang ngừng hoạt động: không thu thập, key không dùng được.');
  add('key', t.keys.active ? (t.keys.used ? 'ok' : 'warn') : 'todo', 'Hệ thống của tenant đã kết nối',
    !t.keys.active ? 'Chưa có API key nào đang hoạt động.' : t.keys.used ? 'Key đã được dùng để gọi API.' : 'Đã có key nhưng chưa được dùng lần nào. Kết nối EduOS/OGC hoặc đăng nhập console bằng key.');

  const packIds = [...new Set(t.subs.map((s) => s.pack_id as string))];
  add('sources', t.subs.length ? 'ok' : 'todo', 'Đã gắn nguồn', t.subs.length ? `${t.subs.length} nguồn qua ${packIds.length} Pack.` : 'Chưa gắn nguồn nào.');

  if (t.subs.length) {
    const ov = new Map((await sourceOverview()).map((s) => [s.id, s]));
    const broken = [...new Set(t.subs.map((s) => s.source_id as string))].map((id) => ov.get(id)).filter((s) => s && !s.healthy);
    add('health', broken.length ? 'warn' : 'ok', 'Nguồn thu thập bình thường',
      broken.length ? `${broken.length} nguồn đang lỗi hoặc tạm dừng: ${broken.slice(0, 4).map((s) => s!.name).join(', ')}${broken.length > 4 ? '…' : ''}.` : 'Mọi nguồn đều đang hoạt động.');
  }

  const cfg = new Map(t.packs.map((p) => [p.pack_id as string, p.config as Record<string, unknown>]));
  const missing: string[] = [];
  for (const id of packIds) {
    const p = getPack(id);
    if (!p) continue;
    const fields = listFields(p);
    if (!fields.length) continue;
    const has = fields.some((f) => Array.isArray(cfg.get(id)?.[f]) && (cfg.get(id)![f] as unknown[]).length > 0);
    if (!has && defaultEntities(p) === 0) missing.push(p.name ?? id);
  }
  if (packIds.length) {
    add('config', missing.length ? 'todo' : 'ok', 'Đã khai báo đối tượng theo dõi',
      missing.length ? `Chưa có danh sách đối tượng cho: ${missing.join(', ')}. Tin chỉ được xếp vào thị trường chung.` : 'Mỗi Pack đều có danh sách đối tượng.');
  }

  const aiPacks = packIds.map((id) => getPack(id)).filter((p) => p && p.usesLlm !== false);
  if (aiPacks.length) {
    const budget = t.tenant.llm_monthly_token_budget as number;
    add('ai', budget <= 0 ? 'warn' : t.used >= budget ? 'warn' : 'ok', 'Ngân sách AI',
      budget <= 0 ? 'AI đang tắt: chỉ dùng quy tắc từ khoá (tóm tắt và phân loại kém hơn).'
        : t.used >= budget ? `Đã dùng hết ${budget.toLocaleString('vi-VN')} token tháng này; đang dùng quy tắc.`
        : `Đã dùng ${t.used.toLocaleString('vi-VN')} / ${budget.toLocaleString('vi-VN')} token tháng này.`);
  }

  if (packIds.length) {
    const ev = await db().query(
      `SELECT s.pack_id FROM eval_sets s JOIN eval_runs r ON r.set_id = s.id AND r.status = 'done' WHERE s.pack_id = ANY($1) GROUP BY s.pack_id`, [packIds]);
    const scored = new Set(ev.rows.map((x) => x.pack_id));
    const unscored = packIds.filter((id) => !scored.has(id)).map((id) => getPack(id)?.name ?? id);
    add('eval', unscored.length ? 'warn' : 'ok', 'Chất lượng Pack đã được đo',
      unscored.length ? `Chưa có lần chạy bộ đánh giá cho: ${unscored.join(', ')}.` : 'Mọi Pack đang dùng đều đã có điểm đánh giá.');
  }

  add('signals', t.signals ? 'ok' : 'todo', 'Đã có signal', t.signals ? `${t.signals} signal.` : 'Chưa có signal. Thường xuất hiện sau lần thu thập đầu tiên (vài phút đến vài giờ).');
  return checks;
}

