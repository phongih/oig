import { actorOf } from './admin-auth.js';
import { Router } from 'express';
import { z } from 'zod';
import { db, withTenant } from '../lib/db.js';
import { logger } from '../lib/logger.js';
import { getPack, listPacks } from '../packs/index.js';
import { recordAudit } from '../core/store/audit.js';
import { executeRun, EVAL_RUN_MAX_TOKENS } from '../core/eval/runner.js';
import type { AppOptions } from './app.js';

/**
 * Evaluation sets (admin only, mounted under /v1/admin/eval).
 * A set = frozen copies of real items + human labels; a run = one scoring of
 * the pack against the set (rules only, or with AI).
 */

const labelSchema = z.object({
  relevant: z.boolean(),
  unsure: z.boolean().optional(),
  entity: z.string().max(100).nullable().default(null),
  topics: z.array(z.string().max(60)).max(30).default([]),
  sentiment: z.string().max(30).nullable().default(null),
  event: z.string().transform((v) => v.trim()).pipe(z.string().max(80)).nullable().optional()
    .transform((v) => (v ? v : null)),
  note: z.string().max(1000).optional(),
  method: z.string().optional(),
}).strict();

const uuid = (v: unknown) => z.uuid().safeParse(v);

export function evalRouter(opts: AppOptions): Router {
  const r = Router();
  const evalPacks = () => listPacks({ includeDraft: true }).filter((p) => p.evaluation);

  r.get('/packs', (_req, res) => {
    res.json({ data: evalPacks().map((p) => ({ id: p.id, name: p.name ?? p.id, version: p.version, description: p.description })) });
  });

  r.get('/sets', async (_req, res) => {
    const { rows } = await db().query(
      `SELECT s.id, s.pack_id, s.name, s.sector, s.created_at,
              (SELECT count(*)::int FROM eval_items i WHERE i.set_id = s.id) AS items,
              (SELECT count(*)::int FROM eval_items i WHERE i.set_id = s.id AND i.label IS NOT NULL) AS labelled,
              lr.mode AS last_mode, lr.metrics AS last_metrics, lr.finished_at AS last_run_at
         FROM eval_sets s
         LEFT JOIN LATERAL (SELECT mode, metrics, finished_at FROM eval_runs r WHERE r.set_id = s.id AND r.status = 'done'
                             ORDER BY r.started_at DESC LIMIT 1) lr ON true
        ORDER BY s.created_at DESC`);
    res.json({ data: rows });
  });

  r.post('/sets', async (req, res) => {
    const b = z.object({
      packId: z.string(),
      name: z.string().trim().min(1).max(200),
      sector: z.string().trim().max(60).optional(),
      /** Copy the pack config (e.g. schools list) from this tenant. */
      fromTenantId: z.uuid().optional(),
    }).strict().safeParse(req.body);
    if (!b.success) return res.status(400).json({ error: z.prettifyError(b.error) });
    const pack = getPack(b.data.packId, { includeDraft: true });
    if (!pack?.evaluation) return res.status(400).json({ error: `Pack '${b.data.packId}' chưa hỗ trợ đánh giá` });
    let config: Record<string, unknown> = {};
    if (b.data.fromTenantId) {
      const { rows } = await withTenant(b.data.fromTenantId, (tx) =>
        tx.query('SELECT config FROM tenant_packs WHERE pack_id = $1', [pack.id]));
      config = rows[0]?.config ?? {};
    }
    const { rows } = await db().query(
      'INSERT INTO eval_sets (pack_id, name, sector, config) VALUES ($1,$2,$3,$4) RETURNING *',
      [pack.id, b.data.name, b.data.sector || null, config]);
    await recordAudit(db(), { actor: actorOf(req), action: 'eval.set_create', target: rows[0].id, detail: { packId: pack.id } });
    res.status(201).json(rows[0]);
  });

  r.get('/sets/:id', async (req, res) => {
    const id = uuid(req.params.id);
    if (!id.success) return res.status(404).json({ error: 'not found' });
    const { rows: [set] } = await db().query('SELECT * FROM eval_sets WHERE id = $1', [id.data]);
    if (!set) return res.status(404).json({ error: 'not found' });
    const pack = getPack(set.pack_id, { includeDraft: true });
    const [items, runs] = await Promise.all([
      db().query(
        `SELECT id, origin, source_name, source_kind, url, title, published_at, label, labeled_at, created_at,
                left(regexp_replace(body_text, '\\s+', ' ', 'g'), 160) AS excerpt
           FROM eval_items WHERE set_id = $1 ORDER BY created_at, id`, [id.data]),
      db().query(
        `SELECT id, mode, pack_version, note, status, items, metrics, tokens, error, started_at, finished_at
           FROM eval_runs WHERE set_id = $1 ORDER BY started_at DESC LIMIT 50`, [id.data]),
    ]);
    const ev = pack?.evaluation;
    res.json({
      set, items: items.rows, runs: runs.rows,
      schema: ev ? { entities: ev.entities(set.config), topics: ev.topics, sentiments: ev.sentiments } : null,
      packVersion: pack?.version,
      llmAvailable: !!opts.evalLlm,
      maxTokens: EVAL_RUN_MAX_TOKENS,
    });
  });

  r.patch('/sets/:id', async (req, res) => {
    const id = uuid(req.params.id);
    const b = z.object({
      name: z.string().trim().min(1).max(200).optional(),
      sector: z.string().trim().max(60).nullable().optional(),
      config: z.record(z.string(), z.unknown()).optional(),
    }).strict().safeParse(req.body);
    if (!id.success || !b.success) return res.status(400).json({ error: b.error ? z.prettifyError(b.error) : 'invalid id' });
    const { rows: [cur] } = await db().query('SELECT pack_id FROM eval_sets WHERE id = $1', [id.data]);
    if (!cur) return res.status(404).json({ error: 'not found' });
    let config = b.data.config;
    if (config) {
      const pack = getPack(cur.pack_id, { includeDraft: true });
      try { config = pack?.validateConfig ? pack.validateConfig(config) : config; }
      catch (e) { return res.status(400).json({ error: (e as Error).message }); }
    }
    const { rows } = await db().query(
      `UPDATE eval_sets SET name = COALESCE($2, name),
              sector = CASE WHEN $3::boolean THEN NULLIF($4::text, '') ELSE sector END,
              config = COALESCE($5, config)
        WHERE id = $1 RETURNING *`,
      [id.data, b.data.name ?? null, b.data.sector !== undefined, b.data.sector ?? null, config ?? null]);
    res.json(rows[0]);
  });

  r.delete('/sets/:id', async (req, res) => {
    const id = uuid(req.params.id);
    if (!id.success) return res.status(404).json({ error: 'not found' });
    const d = await db().query('DELETE FROM eval_sets WHERE id = $1', [id.data]);
    if (!d.rowCount) return res.status(404).json({ error: 'not found' });
    await recordAudit(db(), { actor: actorOf(req), action: 'eval.set_delete', target: id.data });
    res.status(204).end();
  });

  /** Copy a random sample of collected documents into the set (stratified: at most N per source). */
  r.post('/sets/:id/sample', async (req, res) => {
    const id = uuid(req.params.id);
    const b = z.object({
      sector: z.string().max(60).optional(),
      sourceIds: z.array(z.uuid()).max(500).optional(),
      days: z.number().int().min(1).max(3650).default(90),
      limit: z.number().int().min(1).max(200).default(50),
      perSource: z.number().int().min(1).max(200).default(10),
    }).strict().safeParse(req.body ?? {});
    if (!id.success || !b.success) return res.status(400).json({ error: b.error ? z.prettifyError(b.error) : 'invalid id' });
    const { rows: [set] } = await db().query('SELECT id FROM eval_sets WHERE id = $1', [id.data]);
    if (!set) return res.status(404).json({ error: 'not found' });
    const p = b.data;
    const { rows } = await db().query(
      `WITH cand AS (
         SELECT d.id, d.source_id, s.name AS source_name, s.kind AS source_kind, d.canonical_url, d.title, d.body_text,
                d.published_at, d.dedup_key, d.first_seen_at,
                row_number() OVER (PARTITION BY d.source_id ORDER BY random()) AS rn
           FROM documents d JOIN sources s ON s.id = d.source_id
          WHERE d.first_seen_at >= now() - $2::int * interval '1 day'
            AND length(d.body_text) > 0
            AND ($3::text IS NULL OR lower(s.sector) = lower($3))
            AND ($4::uuid[] IS NULL OR s.id = ANY($4))
            AND NOT EXISTS (SELECT 1 FROM eval_items i WHERE i.set_id = $1 AND i.document_id = d.id)
       ), picked AS (
         SELECT c.*, (SELECT p.body_text FROM documents p
                       WHERE p.source_id = c.source_id AND p.dedup_key = c.dedup_key AND p.id <> c.id AND p.first_seen_at < c.first_seen_at
                       ORDER BY p.first_seen_at DESC LIMIT 1) AS previous_body
           FROM cand c WHERE c.rn <= $5
       )
       INSERT INTO eval_items (set_id, document_id, origin, source_name, source_kind, url, title, body_text, previous_body, published_at)
       SELECT $1, id, 'sampled', source_name, source_kind, canonical_url, title, body_text, previous_body, published_at
         FROM picked
        -- A watched page's first version is only a baseline (no signal by design): skip it.
        WHERE source_kind <> 'http' OR previous_body IS NOT NULL
        ORDER BY random() LIMIT $6
       RETURNING id`,
      [id.data, p.days, p.sector?.trim() || null, p.sourceIds ?? null, p.perSource, p.limit]);
    res.json({ added: rows.length });
  });

  /** Add an item by hand, e.g. a parent comment copied from a group the admin is a member of. */
  r.post('/sets/:id/items', async (req, res) => {
    const id = uuid(req.params.id);
    const b = z.object({
      title: z.string().trim().max(500).optional(),
      body: z.string().trim().min(1).max(50_000),
      url: z.url({ protocol: /^https?$/ }).optional(),
      sourceName: z.string().trim().max(200).optional(),
    }).strict().safeParse(req.body);
    if (!id.success || !b.success) return res.status(400).json({ error: b.error ? z.prettifyError(b.error) : 'invalid id' });
    const { rows: [set] } = await db().query('SELECT id FROM eval_sets WHERE id = $1', [id.data]);
    if (!set) return res.status(404).json({ error: 'not found' });
    const { rows } = await db().query(
      `INSERT INTO eval_items (set_id, origin, source_name, url, title, body_text)
       VALUES ($1, 'manual', $2, $3, $4, $5) RETURNING id`,
      [id.data, b.data.sourceName || 'Nhập tay', b.data.url ?? null, b.data.title || null, b.data.body]);
    res.status(201).json(rows[0]);
  });

  r.get('/items/:id', async (req, res) => {
    const id = uuid(req.params.id);
    if (!id.success) return res.status(404).json({ error: 'not found' });
    const { rows: [item] } = await db().query('SELECT * FROM eval_items WHERE id = $1', [id.data]);
    if (!item) return res.status(404).json({ error: 'not found' });
    const { rows: nav } = await db().query(
      `SELECT id, label IS NOT NULL AS labelled FROM eval_items WHERE set_id = $1 ORDER BY created_at, id`, [item.set_id]);
    const { rows: events } = await db().query(
      `SELECT label->>'event' AS event, count(*)::int AS n FROM eval_items
        WHERE set_id = $1 AND label->>'event' IS NOT NULL GROUP BY 1 ORDER BY 1`, [item.set_id]);
    res.json({ item, order: nav, events });
  });

  r.put('/items/:id/label', async (req, res) => {
    const id = uuid(req.params.id);
    const b = labelSchema.safeParse(req.body);
    if (!id.success || !b.success) return res.status(400).json({ error: b.error ? z.prettifyError(b.error) : 'invalid id' });
    const l = b.data;
    // Not relevant: the other fields carry no meaning; drop them so they cannot skew scores.
    const label = l.relevant ? l : { relevant: false, unsure: l.unsure, entity: null, topics: [], sentiment: null, event: l.event, note: l.note };
    const u = await db().query('UPDATE eval_items SET label = $2, labeled_at = now() WHERE id = $1 RETURNING id', [id.data, label]);
    if (!u.rowCount) return res.status(404).json({ error: 'not found' });
    res.json({ ok: true, label });
  });

  r.delete('/items/:id/label', async (req, res) => {
    const id = uuid(req.params.id);
    if (!id.success) return res.status(404).json({ error: 'not found' });
    await db().query('UPDATE eval_items SET label = NULL, labeled_at = NULL WHERE id = $1', [id.data]);
    res.status(204).end();
  });

  r.delete('/items/:id', async (req, res) => {
    const id = uuid(req.params.id);
    if (!id.success) return res.status(404).json({ error: 'not found' });
    const d = await db().query('DELETE FROM eval_items WHERE id = $1', [id.data]);
    if (!d.rowCount) return res.status(404).json({ error: 'not found' });
    res.status(204).end();
  });

  r.post('/sets/:id/runs', async (req, res) => {
    const id = uuid(req.params.id);
    const b = z.object({ mode: z.enum(['rules', 'llm']).default('rules'), note: z.string().trim().max(500).optional() })
      .strict().safeParse(req.body ?? {});
    if (!id.success || !b.success) return res.status(400).json({ error: b.error ? z.prettifyError(b.error) : 'invalid id' });
    const { rows: [set] } = await db().query('SELECT pack_id FROM eval_sets WHERE id = $1', [id.data]);
    if (!set) return res.status(404).json({ error: 'not found' });
    if (b.data.mode === 'llm' && !opts.evalLlm) return res.status(400).json({ error: 'Chưa cấu hình nhà cung cấp AI (OIG_LLM_PROVIDER)' });
    const busy = await db().query(`SELECT 1 FROM eval_runs WHERE set_id = $1 AND status = 'running'`, [id.data]);
    if (busy.rowCount) return res.status(409).json({ error: 'Bộ này đang có một lần chạy chưa xong' });
    const pack = getPack(set.pack_id, { includeDraft: true })!;
    const { rows: [run] } = await db().query(
      `INSERT INTO eval_runs (set_id, mode, pack_version, note) VALUES ($1,$2,$3,$4) RETURNING id, status`,
      [id.data, b.data.mode, pack.version, b.data.note || null]);
    await recordAudit(db(), { actor: actorOf(req), action: 'eval.run', target: run.id, detail: { setId: id.data, mode: b.data.mode } });
    // Runs in the background; the console polls GET /runs/:id.
    const job = executeRun(run.id, b.data.mode === 'llm' ? opts.evalLlm ?? null : null)
      .catch((e) => logger.error({ err: e }, 'eval run crashed'));
    if (opts.awaitEvalRuns) await job;
    res.status(202).json(run);
  });

  r.get('/runs/:id', async (req, res) => {
    const id = uuid(req.params.id);
    if (!id.success) return res.status(404).json({ error: 'not found' });
    const { rows: [run] } = await db().query('SELECT * FROM eval_runs WHERE id = $1', [id.data]);
    if (!run) return res.status(404).json({ error: 'not found' });
    res.json(run);
  });

  /** Backup / offline analysis: the labelled set as JSON Lines. */
  r.get('/sets/:id/export', async (req, res) => {
    const id = uuid(req.params.id);
    if (!id.success) return res.status(404).json({ error: 'not found' });
    const { rows: [set] } = await db().query('SELECT * FROM eval_sets WHERE id = $1', [id.data]);
    if (!set) return res.status(404).json({ error: 'not found' });
    const { rows } = await db().query(
      `SELECT id, origin, source_name, source_kind, url, title, body_text, previous_body, published_at, label
         FROM eval_items WHERE set_id = $1 ORDER BY created_at, id`, [id.data]);
    res.setHeader('content-type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('content-disposition', `attachment; filename="eval-${set.pack_id}-${id.data.slice(0, 8)}.jsonl"`);
    res.send([JSON.stringify({ set }), ...rows.map((x) => JSON.stringify(x))].join('\n') + '\n');
  });

  return r;
}

/** Runs left "running" by a restarted API process can never finish. */
export async function failInterruptedRuns() {
  await db().query(`UPDATE eval_runs SET status = 'error', error = 'interrupted (API restarted)', finished_at = now() WHERE status = 'running'`);
}
