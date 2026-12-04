import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { withTenant } from '../lib/db.js';
import { recordAudit } from '../core/store/audit.js';
import {
  deleteOrganization, getOrganization, organizationInput, organizationQuery, searchOrganizations, upsertOrganization,
} from '../core/store/organizations.js';
import { apiError, toOrganizationDto } from './consumer-contract.js';

const uuid = z.uuid();
const MAX_IMPORT = 300;

const bad = (res: Response, e: z.ZodError) =>
  res.status(400).json(apiError('invalid_request', e.issues.map((i) => `${i.path.join('.') || 'query'}: ${i.message}`).join('; ')));
const notFound = (res: Response) => res.status(404).json(apiError('not_found', 'Không có tổ chức này'));

/** Read-only handlers, shared by /v2 (scoped API key) and /v1 (console). */
export function organizationReadRoutes(r: Router, guard: (req: Request, res: Response, next: () => void) => unknown): void {
  r.get('/organizations', guard, async (req, res) => {
    const q = organizationQuery.safeParse(req.query);
    if (!q.success) return bad(res, q.error);
    const { rows, total } = await withTenant(req.tenant!.tenantId, (tx) => searchOrganizations(tx, q.data));
    res.json({ data: rows.map(toOrganizationDto), total, limit: q.data.limit, offset: q.data.offset });
  });

  r.get('/organizations/:id', guard, async (req, res) => {
    if (!uuid.safeParse(req.params.id).success) return notFound(res);
    const out = await withTenant(req.tenant!.tenantId, (tx) => getOrganization(tx, String(req.params.id)));
    if (!out) return notFound(res);
    res.json({
      organization: toOrganizationDto(out.row),
      signals: out.signals && { count: out.signals.count, lastAt: out.signals.lastAt ? new Date(out.signals.lastAt).toISOString() : null },
    });
  });
}

/** Write handlers (/v2 only). */
export function organizationWriteRoutes(r: Router, guard: (req: Request, res: Response, next: () => void) => unknown): void {
  // Per-item validation: valid rows are saved, invalid ones are reported with their index.
  r.post('/organizations/import', guard, async (req, res) => {
    const items = (req.body as { items?: unknown } | undefined)?.items;
    if (!Array.isArray(items) || items.length === 0 || items.length > MAX_IMPORT)
      return res.status(400).json(apiError('invalid_request', `items: cần mảng 1–${MAX_IMPORT} phần tử`));
    const t = req.tenant!;
    const errors: { index: number; message: string }[] = [];
    const valid: z.infer<typeof organizationInput>[] = [];
    items.forEach((it, index) => {
      const p = organizationInput.safeParse(it);
      if (p.success) valid.push(p.data);
      else errors.push({ index, message: p.error.issues.map((i) => `${i.path.join('.') || 'item'}: ${i.message}`).join('; ') });
    });
    let inserted = 0, updated = 0;
    if (valid.length) {
      await withTenant(t.tenantId, async (tx) => {
        for (const o of valid) (await upsertOrganization(tx, t.tenantId, o)).inserted ? inserted++ : updated++;
        await recordAudit(tx, { tenantId: t.tenantId, actor: `api_key:${t.apiKeyId}`, action: 'organization.import', detail: { inserted, updated, rejected: errors.length } });
      });
    }
    res.status(errors.length && !valid.length ? 400 : 200).json({ inserted, updated, rejected: errors.length, errors: errors.slice(0, 50) });
  });

  r.delete('/organizations/:id', guard, async (req, res) => {
    if (!uuid.safeParse(req.params.id).success) return notFound(res);
    const t = req.tenant!;
    const ok = await withTenant(t.tenantId, async (tx) => {
      const done = await deleteOrganization(tx, String(req.params.id));
      if (done) await recordAudit(tx, { tenantId: t.tenantId, actor: `api_key:${t.apiKeyId}`, action: 'organization.delete', target: String(req.params.id) });
      return done;
    });
    if (!ok) return notFound(res);
    res.status(204).end();
  });
}
