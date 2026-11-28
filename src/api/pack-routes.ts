import { actorOf } from './admin-auth.js';
import { Router } from 'express';
import { z } from 'zod';
import { db, withSystem } from '../lib/db.js';
import { recordAudit } from '../core/store/audit.js';
import { getPack, isBuiltinPack, listPacks } from '../packs/index.js';
import { createDeclarativePack } from '../packs/declarative/engine.js';
import { manifestSchema, manifestWarnings, PACK_FORMAT } from '../packs/declarative/manifest.js';
import { loadDeclaredPacks } from '../packs/declarative/store.js';
import { commitSourceImport, planSourceImport, publicRow } from './source-schema.js';
import type { AppOptions } from './app.js';

/**
 * Domain Packs (admin, /v1/admin/packs). Built-in packs are listed read-only;
 * declarative packs are imported from an oig.pack/v1 file, start as 'draft'
 * (can be evaluated, cannot be subscribed), and are switched on explicitly.
 */

const cmp = (a: string, b: string) => {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return 0;
};

export function packRouter(opts: AppOptions): Router {
  const r = Router();
  const sync = () => (opts.syncSchedules ? opts.syncSchedules().catch(() => undefined) : Promise.resolve());

  r.get('/', async (_req, res) => {
    const [defs, usage] = await Promise.all([
      db().query('SELECT id, version, status, manifest, created_at, updated_at FROM pack_definitions ORDER BY id'),
      db().query('SELECT * FROM oig_admin_pack_usage()'),
    ]);
    const use = new Map(usage.rows.map((u) => [u.pack_id, u]));
    const count = (id: string) => ({ tenants: Number(use.get(id)?.tenants ?? 0), subscriptions: Number(use.get(id)?.subscriptions ?? 0), signals: Number(use.get(id)?.signals ?? 0) });
    const builtin = listPacks().filter((p) => isBuiltinPack(p.id)).map((p) => ({
      id: p.id, name: p.name ?? p.id, version: p.version, description: p.description, kind: 'builtin', status: 'active', ...count(p.id),
    }));
    const declared = defs.rows.map((d) => ({
      id: d.id, name: d.manifest.name, version: d.version, description: d.manifest.description, kind: 'declarative', status: d.status,
      sector: d.manifest.sector ?? null, topics: d.manifest.topics.length, entities: d.manifest.entities.length, updated_at: d.updated_at, ...count(d.id),
    }));
    res.json({ data: [...builtin, ...declared] });
  });

  /**
   * Import (or upgrade) a pack. dryRun (default) validates and reports; commit
   * stores the manifest as draft (new pack) or replaces the current one
   * (upgrade: version must increase; an active pack stays active only when
   * keepActive is set), and optionally imports starter sources and examples.
   */
  r.post('/import', async (req, res) => {
    const b = z.object({
      text: z.string().max(250_000),
      dryRun: z.boolean().default(true),
      importSources: z.boolean().default(true),
      createEvalSet: z.boolean().default(true),
      keepActive: z.boolean().default(false),
    }).strict().safeParse(req.body);
    if (!b.success) return res.status(400).json({ error: z.prettifyError(b.error) });
    let raw: unknown;
    try { raw = JSON.parse(b.data.text); } catch { return res.status(400).json({ error: 'File Pack phải là JSON hợp lệ' }); }
    const fmt = (raw as { format?: unknown })?.format;
    if (fmt !== PACK_FORMAT) return res.status(400).json({ error: `Không phải file Pack (cần "format": "${PACK_FORMAT}")` });
    const parsed = manifestSchema.safeParse(raw);
    if (!parsed.success) {
      return res.status(422).json({
        error: 'File Pack có lỗi',
        issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })).slice(0, 50),
      });
    }
    const m = parsed.data;
    if (isBuiltinPack(m.id)) return res.status(409).json({ error: `“${m.id}” là Pack có sẵn của OIG; hãy dùng id khác` });
    try { createDeclarativePack(m); } catch (e) { return res.status(422).json({ error: `Không dựng được Pack: ${(e as Error).message}` }); }

    const { rows: [current] } = await db().query('SELECT version, status FROM pack_definitions WHERE id = $1', [m.id]);
    if (current && cmp(m.version, current.version) <= 0) {
      return res.status(409).json({ error: `Pack “${m.id}” đang ở phiên bản ${current.version}; file mới cần phiên bản cao hơn (đang là ${m.version})` });
    }
    const sources = b.data.importSources && m.sources.length ? await planSourceImport(m.sources, { sector: m.sector ?? null }) : [];
    const nextStatus = !current ? 'draft' : current.status === 'active' && !b.data.keepActive ? 'draft' : current.status;
    const summary = {
      id: m.id, name: m.name, version: m.version, description: m.description, sector: m.sector ?? null,
      entityLabel: m.entityLabel, entities: m.entities.map((e) => e.name),
      topics: m.topics.map((t) => ({ id: t.id, label: t.label, keywords: t.keywords.length })),
      llm: m.llm.enabled, privacy: m.privacy, evalItems: m.evaluation?.items.length ?? 0,
      current: current ? { version: current.version, status: current.status } : null, nextStatus,
      warnings: manifestWarnings(m),
    };
    if (b.data.dryRun) {
      return res.json({ dryRun: true, pack: summary, sources: sources.map(publicRow) });
    }

    const out = await withSystem(async (tx) => {
      await tx.query(
        `INSERT INTO pack_definitions (id, version, status, manifest) VALUES ($1,$2,$3,$4)
         ON CONFLICT (id) DO UPDATE SET version = EXCLUDED.version, status = $3, manifest = EXCLUDED.manifest, updated_at = now()`,
        [m.id, m.version, nextStatus, m]);
      await tx.query('INSERT INTO pack_definition_history (pack_id, version, manifest) VALUES ($1,$2,$3)', [m.id, m.version, m]);
      const created = sources.length ? await commitSourceImport(tx, sources) : 0;
      let evalSetId: string | null = null;
      if (b.data.createEvalSet && m.evaluation?.items.length) {
        const { rows: [set] } = await tx.query(
          'INSERT INTO eval_sets (pack_id, name, sector, config) VALUES ($1,$2,$3,$4) RETURNING id',
          [m.id, `${m.name} ${m.version}: tin mẫu kèm theo Pack`, m.sector ?? null, {}]);
        evalSetId = set.id;
        for (const it of m.evaluation.items) {
          const l = it.label;
          const label = l.relevant ? l : { relevant: false, unsure: l.unsure, entity: null, topics: [], sentiment: null, event: l.event ?? null, note: l.note };
          await tx.query(
            `INSERT INTO eval_items (set_id, origin, source_name, url, title, body_text, label, labeled_at)
             VALUES ($1, 'manual', $2, $3, $4, $5, $6, now())`,
            [set.id, it.sourceName ?? 'Tin mẫu của Pack', it.url ?? null, it.title ?? null, it.body, label]);
        }
      }
      await recordAudit(tx, { actor: actorOf(req), action: current ? 'pack.upgrade' : 'pack.import', target: m.id,
        detail: { version: m.version, from: current?.version, status: nextStatus, sourcesCreated: created, evalSetId } });
      return { created, evalSetId };
    });
    await loadDeclaredPacks();
    if (out.created) await sync();
    res.status(201).json({ dryRun: false, pack: { ...summary, status: nextStatus }, sourcesCreated: out.created, evalSetId: out.evalSetId, sources: sources.map(publicRow) });
  });

  r.get('/:id', async (req, res) => {
    const id = String(req.params.id);
    if (isBuiltinPack(id)) {
      const p = getPack(id)!;
      return res.json({ kind: 'builtin', id, name: p.name ?? id, version: p.version, description: p.description, status: 'active',
        topics: p.evaluation?.topics ?? [], configFields: p.configFields ?? [] });
    }
    const { rows: [d] } = await db().query('SELECT * FROM pack_definitions WHERE id = $1', [id]);
    if (!d) return res.status(404).json({ error: 'not found' });
    const [history, sets, usage] = await Promise.all([
      db().query('SELECT id, version, imported_at FROM pack_definition_history WHERE pack_id = $1 ORDER BY id DESC LIMIT 20', [id]),
      db().query(
        `SELECT s.id, s.name, (SELECT count(*)::int FROM eval_items i WHERE i.set_id = s.id) AS items,
                (SELECT r.metrics FROM eval_runs r WHERE r.set_id = s.id AND r.status = 'done' ORDER BY r.started_at DESC LIMIT 1) AS last_metrics
           FROM eval_sets s WHERE s.pack_id = $1 ORDER BY s.created_at DESC`, [id]),
      db().query('SELECT * FROM oig_admin_pack_usage() WHERE pack_id = $1', [id]),
    ]);
    res.json({ kind: 'declarative', id, version: d.version, status: d.status, manifest: d.manifest, updated_at: d.updated_at,
      history: history.rows, evalSets: sets.rows, usage: usage.rows[0] ?? null, warnings: manifestWarnings(d.manifest) });
  });

  r.post('/:id/status', async (req, res) => {
    const id = String(req.params.id);
    const b = z.object({ status: z.enum(['active', 'disabled', 'draft']) }).strict().safeParse(req.body);
    if (!b.success) return res.status(400).json({ error: z.prettifyError(b.error) });
    if (isBuiltinPack(id)) return res.status(400).json({ error: 'Pack có sẵn không bật/tắt ở đây' });
    const u = await withSystem(async (tx) => {
      const x = await tx.query('UPDATE pack_definitions SET status = $2, updated_at = now() WHERE id = $1 RETURNING id, status', [id, b.data.status]);
      if (x.rowCount) await recordAudit(tx, { actor: actorOf(req), action: `pack.${b.data.status}`, target: id });
      return x.rows[0];
    });
    if (!u) return res.status(404).json({ error: 'not found' });
    await loadDeclaredPacks();
    await sync();
    res.json(u);
  });

  /** The stored manifest, re-importable elsewhere (bump the version to upgrade). */
  r.get('/:id/export', async (req, res) => {
    const id = String(req.params.id);
    const { rows: [d] } = await db().query('SELECT manifest FROM pack_definitions WHERE id = $1', [id]);
    if (!d) return res.status(404).json({ error: isBuiltinPack(id) ? 'Pack có sẵn là code, không xuất được' : 'not found' });
    res.setHeader('content-disposition', `attachment; filename="oig-pack-${id}-${d.manifest.version}.json"`);
    res.json(d.manifest);
  });

  return r;
}
