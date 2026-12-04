import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { withTenant } from '../lib/db.js';
import { listPacks } from '../packs/index.js';
import { recordAudit } from '../core/store/audit.js';
import { attachTenant, resolveTenantKey } from './auth.js';
import { quotaMiddleware, type ApiQuota } from './api-quota.js';
import { apiError, SIGNAL_COLUMNS, SIGNAL_STATUSES, toProvenanceDto, toSignalDto } from './consumer-contract.js';
import { openApiDocument } from './openapi.js';
import { organizationReadRoutes, organizationWriteRoutes } from './organization-routes.js';

/**
 * Consumer API (/v2) for the tenant's own systems (EduOS, OGC): a stable,
 * documented contract (see consumer-contract.ts and /v2/openapi.json),
 * independent of OIG's tables. Every request: API key → tenant (RLS) → quota.
 */

const csv = <T extends string>(values: readonly [T, ...T[]]) =>
  z.string().transform((s) => s.split(',').map((x) => x.trim()).filter(Boolean)).pipe(z.array(z.enum(values)).min(1).max(values.length));

const listQuery = z.object({
  pack: z.string().max(60).optional(),
  type: z.string().max(60).optional(),
  status: csv(SIGNAL_STATUSES).optional(),
  /** Event time window (publication time, else first seen), inclusive from, exclusive to. */
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  entity: z.string().max(60).optional(),
  topic: z.string().max(40).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(200).optional(),
}).strict();

const uuid = z.uuid();
const enc = (t: Date, id: string) => Buffer.from(JSON.stringify([new Date(t).toISOString(), id])).toString('base64url');
function dec(c: string): [string, string] | null {
  try {
    const v = JSON.parse(Buffer.from(c, 'base64url').toString());
    return Array.isArray(v) && typeof v[0] === 'string' && !Number.isNaN(Date.parse(v[0])) && uuid.safeParse(v[1]).success ? [v[0], v[1]] : null;
  } catch { return null; }
}

const bad = (res: Response, issues: z.ZodError) =>
  res.status(400).json(apiError('invalid_request', issues.issues.map((i) => `${i.path.join('.') || 'query'}: ${i.message}`).join('; ')));

export function consumerRouter(opts: { quota?: ApiQuota }): Router {
  const r = Router();

  // Public: the contract itself.
  r.get('/openapi.json', (_req, res) => res.json(openApiDocument()));

  r.use(async (req: Request, res: Response, next: NextFunction) => {
    const row = await resolveTenantKey(req);
    if (row === 'missing') return res.status(401).json(apiError('unauthorized', 'Thiếu API key (Authorization: Bearer oig_…)'));
    if (!row) return res.status(401).json(apiError('unauthorized', 'API key không hợp lệ, đã thu hồi, hoặc tenant đang ngừng hoạt động'));
    attachTenant(req, row);
    next();
  });
  r.use(quotaMiddleware(opts.quota));
  const scope = (s: string) => (req: Request, res: Response, next: NextFunction) =>
    req.tenant!.scopes.includes(s) ? next() : res.status(403).json(apiError('forbidden', `Key cần quyền ${s}`));

  r.get('/me', async (req, res) => {
    const t = req.tenant!;
    const row = await withTenant(t.tenantId, async (tx) => ({
      tenant: (await tx.query('SELECT id, slug, name FROM tenants')).rows[0],
      key: (await tx.query('SELECT key_prefix, label FROM api_keys WHERE id = $1', [t.apiKeyId])).rows[0],
    }));
    res.json({
      tenant: row.tenant,
      apiKey: { prefix: `oig_${row.key?.key_prefix}`, label: row.key?.label ?? '', scopes: t.scopes },
      rateLimit: opts.quota ? { limit: opts.quota.limit, windowSeconds: opts.quota.windowMs / 1000 } : null,
    });
  });

  r.get('/packs', async (req, res) => {
    const used = await withTenant(req.tenant!.tenantId, (tx) => tx.query('SELECT DISTINCT pack_id FROM tenant_sources WHERE enabled'));
    const mine = new Set(used.rows.map((x) => x.pack_id));
    res.json({ data: listPacks().filter((p) => mine.has(p.id)).map((p) => ({ id: p.id, name: p.name ?? p.id, version: p.version, description: p.description })) });
  });

  r.get('/signals', scope('signals:read'), async (req, res) => {
    const q = listQuery.safeParse(req.query);
    if (!q.success) return bad(res, q.error);
    const { pack, type, status, from, to, entity, topic, limit, cursor } = q.data;
    const where: string[] = [];
    const args: unknown[] = [];
    const add = (sql: string, ...v: unknown[]) => {
      let s = sql;
      for (const x of v) { args.push(x); s = s.replace('?', `$${args.length}`); }
      where.push(s);
    };
    const at = 'COALESCE(event_at, first_seen_at)';
    if (pack) add('pack_id = ?', pack);
    if (type) add('type = ?', type);
    if (status) add('status = ANY(?::text[])', status);
    if (from) add(`${at} >= ?::timestamptz`, from);
    if (to) add(`${at} < ?::timestamptz`, to);
    if (entity) add("COALESCE(payload->>'entity', payload->>'school') = ?", entity);
    if (topic) add("jsonb_exists(COALESCE(payload->'topics', '[]'::jsonb), ?)", topic);
    if (cursor) {
      const c = dec(cursor);
      if (!c) return res.status(400).json(apiError('invalid_cursor', 'Con trỏ không hợp lệ'));
      add(`(${at}, id) < (?::timestamptz, ?::uuid)`, c[0], c[1]);
    }
    args.push(limit + 1);
    const { rows } = await withTenant(req.tenant!.tenantId, (tx) => tx.query(
      `SELECT ${SIGNAL_COLUMNS}, ${at} AS sort_at FROM signals ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY ${at} DESC, id DESC LIMIT $${args.length}`, args));
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    res.json({ data: page.map(toSignalDto), nextCursor: rows.length > limit && last ? enc(last.sort_at, last.id) : null });
  });

  r.get('/signals/changes', scope('signals:read'), async (req, res) => {
    const q = z.object({
      after: z.coerce.number().int().min(0).default(0),
      limit: z.coerce.number().int().min(1).max(500).default(100),
      pack: z.string().max(60).optional(),
    }).strict().safeParse(req.query);
    if (!q.success) return bad(res, q.error);
    const { rows } = await withTenant(req.tenant!.tenantId, (tx) => tx.query(
      `SELECT ${SIGNAL_COLUMNS} FROM signals WHERE change_seq > $1 AND ($3::text IS NULL OR pack_id = $3)
        ORDER BY change_seq LIMIT $2`, [q.data.after, q.data.limit, q.data.pack ?? null]));
    res.json({ data: rows.map(toSignalDto), next: rows.length ? Number(rows.at(-1)!.change_seq) : q.data.after, hasMore: rows.length === q.data.limit });
  });

  r.get('/signals/:id', scope('signals:read'), async (req, res) => {
    if (!uuid.safeParse(req.params.id).success) return res.status(404).json(apiError('not_found', 'Không có signal này'));
    const out = await withTenant(req.tenant!.tenantId, async (tx) => {
      const s = await tx.query(`SELECT ${SIGNAL_COLUMNS} FROM signals WHERE id = $1`, [req.params.id]);
      if (!s.rows[0]) return null;
      const p = await tx.query(
        `SELECT o.seen_at, o.context, d.id AS document_id, d.canonical_url, d.title, d.published_at, d.language,
                src.id AS source_id, src.name AS source_name, src.url AS source_url,
                e.id AS evidence_id, e.fetched_at, e.final_url, e.http_status, e.content_hash, e.policy_decision
           FROM signal_occurrences o
           JOIN documents d ON d.id = o.document_id
           JOIN sources src ON src.id = d.source_id
           JOIN evidence e ON e.id = d.first_evidence_id
          WHERE o.signal_id = $1 ORDER BY o.seen_at`, [req.params.id]);
      return { signal: toSignalDto(s.rows[0]), provenance: p.rows.map(toProvenanceDto) };
    });
    // Another tenant's id looks exactly like a missing one.
    if (!out) return res.status(404).json(apiError('not_found', 'Không có signal này'));
    res.json(out);
  });

  r.patch('/signals/:id', scope('signals:write'), async (req, res) => {
    if (!uuid.safeParse(req.params.id).success) return res.status(404).json(apiError('not_found', 'Không có signal này'));
    const b = z.object({ status: z.enum(['unverified', 'verified', 'rejected']), note: z.string().max(1000).optional() }).strict().safeParse(req.body ?? {});
    if (!b.success) return bad(res, b.error);
    const t = req.tenant!;
    const row = await withTenant(t.tenantId, async (tx) => {
      const u = await tx.query(
        `UPDATE signals SET status = $2, status_note = $3, status_changed_at = now() WHERE id = $1 RETURNING ${SIGNAL_COLUMNS}`,
        [req.params.id, b.data.status, b.data.note ?? null]);
      if (u.rows[0]) await recordAudit(tx, { tenantId: t.tenantId, actor: `api_key:${t.apiKeyId}`, action: 'signal.status', target: String(req.params.id), detail: { ...b.data, api: 'v2' } });
      return u.rows[0];
    });
    if (!row) return res.status(404).json(apiError('not_found', 'Không có signal này'));
    res.json({ signal: toSignalDto(row) });
  });

  organizationReadRoutes(r, scope('organizations:read'));
  organizationWriteRoutes(r, scope('organizations:write'));

  r.use((_req, res) => res.status(404).json(apiError('not_found', 'Không có endpoint này')));
  return r;
}
