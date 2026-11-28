import { Router } from 'express';
import { z } from 'zod';
import { db, withSystem, withTenant } from '../lib/db.js';
import { getPack } from '../packs/index.js';
import { recordAudit } from '../core/store/audit.js';
import { actorOf } from './admin-auth.js';
import type { AppOptions } from './app.js';
import { insertSource, sectorField, sourceBody } from './source-schema.js';

const acceptBody = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  /** Pick another feed found on the same site. */
  url: z.url({ protocol: /^https?$/ }).optional(),
  sector: sectorField.optional(),
  fetchIntervalMinutes: z.number().int().min(5).max(7 * 24 * 60).optional(),
  attach: z.object({ tenantId: z.uuid(), packId: z.string().min(1) }).optional(),
}).strict();

const dismissBody = z.object({ note: z.string().trim().max(300).optional() }).strict();

/** /v1/admin/suggestions: review queue for automatically found sources. */
export function suggestionRouter(opts: AppOptions) {
  const r = Router();

  r.get('/', async (req, res) => {
    const status = z.enum(['pending', 'accepted', 'dismissed', 'unusable']).catch('pending').parse(req.query.status);
    const [rows, counts, run] = await Promise.all([
      db().query(
        `SELECT g.id, g.url, g.host, g.site_url, g.kind, g.name, g.sector, g.origin, g.reason, g.evidence, g.probe,
                g.alternatives, g.score, g.status, g.status_note, g.source_id, g.decided_by, g.decided_at, g.created_at, g.updated_at
           FROM source_suggestions g WHERE g.status = $1
          ORDER BY ${status === 'pending' ? 'g.score DESC, g.created_at DESC' : 'COALESCE(g.decided_at, g.updated_at) DESC'} LIMIT 200`, [status]),
      db().query(`SELECT status, count(*)::int AS n FROM source_suggestions GROUP BY status`),
      db().query(`SELECT id, trigger, started_at, finished_at, status, stats, error FROM source_discovery_runs ORDER BY started_at DESC LIMIT 1`),
    ]);
    res.json({
      status,
      counts: Object.fromEntries(['pending', 'accepted', 'dismissed', 'unusable'].map((s) => [s, counts.rows.find((c) => c.status === s)?.n ?? 0])),
      lastRun: run.rows[0] ?? null,
      canRun: !!opts.requestDiscovery,
      suggestions: rows.rows,
    });
  });

  r.post('/run', async (req, res) => {
    if (!opts.requestDiscovery) return res.status(503).json({ error: 'Chưa bật tìm nguồn tự động trên máy chủ này' });
    const busy = await db().query(`SELECT 1 FROM source_discovery_runs WHERE status = 'running' AND started_at > now() - interval '1 hour'`);
    if (busy.rowCount) return res.status(409).json({ error: 'Đang có một lần tìm nguồn chạy' });
    await opts.requestDiscovery(actorOf(req));
    await recordAudit(db(), { actor: actorOf(req), action: 'suggestions.run', target: 'sources' });
    res.status(202).json({ queued: true });
  });

  r.post('/:id/accept', async (req, res) => {
    const id = z.uuid().safeParse(req.params.id);
    const b = acceptBody.safeParse(req.body ?? {});
    if (!id.success) return res.status(404).json({ error: 'not found' });
    if (!b.success) return res.status(400).json({ error: 'invalid body', issues: b.error.issues });
    const pack = b.data.attach ? getPack(b.data.attach.packId) : undefined;
    if (b.data.attach && !pack) return res.status(400).json({ error: 'Pack không tồn tại hoặc chưa bật' });

    const out = await withSystem(async (tx) => {
      const g = (await tx.query(`SELECT * FROM source_suggestions WHERE id = $1 FOR UPDATE`, [id.data])).rows[0];
      if (!g) return { code: 404 as const, error: 'not found' };
      if (g.status !== 'pending') return { code: 409 as const, error: 'Gợi ý này đã được xử lý' };
      const alt = b.data.url && b.data.url !== g.url
        ? (g.alternatives as { url: string; title: string | null }[]).find((a) => a.url === b.data.url) : undefined;
      if (b.data.url && b.data.url !== g.url && !alt) return { code: 400 as const, error: 'Feed này không có trong danh sách đã tìm thấy' };
      const draft = sourceBody.safeParse({
        ...g.draft,
        url: alt?.url ?? g.url,
        name: b.data.name ?? (alt?.title || g.draft.name || g.name),
        sector: b.data.sector !== undefined ? b.data.sector : g.sector,
        ...(b.data.fetchIntervalMinutes ? { fetchIntervalMinutes: b.data.fetchIntervalMinutes } : {}),
      });
      if (!draft.success) return { code: 422 as const, error: 'Gợi ý không còn hợp lệ', issues: draft.error.issues };
      // Added by hand since it was suggested: link to it instead of failing.
      const exists = await tx.query('SELECT * FROM sources WHERE url = $1', [draft.data.url]);
      const existed = !!exists.rowCount;
      const source = existed ? exists.rows[0] : await insertSource(tx, draft.data);
      await tx.query(
        `UPDATE source_suggestions SET status = 'accepted', source_id = $2, decided_by = $3, decided_at = now(), updated_at = now() WHERE id = $1`,
        [g.id, source.id, actorOf(req)]);
      await recordAudit(tx, { actor: actorOf(req), action: 'suggestion.accept', target: source.id,
        detail: { suggestionId: g.id, origin: g.origin, url: source.url, existed } });
      return { code: 201 as const, source, existed };
    });
    if (out.code !== 201) return res.status(out.code).json(out);

    let attached = false;
    if (b.data.attach && pack) {
      attached = await withTenant(b.data.attach.tenantId, async (tx) => {
        if (!(await tx.query('SELECT 1 FROM tenants')).rowCount) return false;
        await tx.query(
          `INSERT INTO tenant_sources (tenant_id, source_id, pack_id) VALUES ($1,$2,$3)
           ON CONFLICT (tenant_id, source_id, pack_id) DO UPDATE SET enabled = true`,
          [b.data.attach!.tenantId, out.source.id, pack.id]);
        await recordAudit(tx, { tenantId: b.data.attach!.tenantId, actor: actorOf(req), action: 'subscription.upsert', target: out.source.id, detail: { packId: pack.id, via: 'suggestion' } });
        return true;
      });
      if (attached) {
        await opts.syncSchedules?.().catch(() => undefined);
        await opts.enqueueCollect(out.source.id).catch(() => undefined);
      }
    }
    res.status(201).json({ source: out.source, existed: out.existed, attached });
  });

  r.post('/:id/dismiss', async (req, res) => {
    const id = z.uuid().safeParse(req.params.id);
    const b = dismissBody.safeParse(req.body ?? {});
    if (!id.success) return res.status(404).json({ error: 'not found' });
    if (!b.success) return res.status(400).json({ error: 'invalid body' });
    const r2 = await db().query(
      `UPDATE source_suggestions SET status = 'dismissed', status_note = $2, decided_by = $3, decided_at = now(), updated_at = now()
        WHERE id = $1 AND status IN ('pending', 'unusable') RETURNING host`, [id.data, b.data.note ?? null, actorOf(req)]);
    if (!r2.rowCount) return res.status(409).json({ error: 'Gợi ý này đã được xử lý' });
    await recordAudit(db(), { actor: actorOf(req), action: 'suggestion.dismiss', target: r2.rows[0].host, detail: { suggestionId: id.data, note: b.data.note ?? null } });
    res.json({ dismissed: true });
  });

  /** Undo a dismissal: back to the queue (it was tried before, so it is not re-fetched). */
  r.post('/:id/restore', async (req, res) => {
    const id = z.uuid().safeParse(req.params.id);
    if (!id.success) return res.status(404).json({ error: 'not found' });
    const r2 = await db().query(
      `UPDATE source_suggestions SET status = CASE WHEN probe IS NULL THEN 'unusable' ELSE 'pending' END,
              status_note = NULL, decided_by = NULL, decided_at = NULL, updated_at = now()
        WHERE id = $1 AND status = 'dismissed' RETURNING status`, [id.data]);
    if (!r2.rowCount) return res.status(409).json({ error: 'Chỉ khôi phục được gợi ý đã bỏ qua' });
    await recordAudit(db(), { actor: actorOf(req), action: 'suggestion.restore', target: id.data });
    res.json({ status: r2.rows[0].status });
  });

  return r;
}
