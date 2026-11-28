import { z } from 'zod';
import { db, type Tx } from '../lib/db.js';
import { hostOf } from '../lib/url.js';
import { registeredAdapterKinds } from '../adapters/index.js';
import { toSourceDraft, type RawRow } from '../core/engine/source-file.js';

/** Shared by: create one source, import a source file, import a Domain Pack's starter sources. */

/** Sector label: whitespace collapsed, empty means "none". */
export const sectorField = z
  .string()
  .transform((v) => v.replace(/\s+/g, ' ').trim())
  .pipe(z.string().max(60))
  .transform((v) => (v === '' ? null : v))
  .nullable();

/** Reuse an existing spelling ("giáo dục" → "Giáo dục") so one sector never splits into two groups. */
export async function canonicalSector(tx: { query: (q: string, p?: unknown[]) => Promise<{ rows: any[] }> }, v: string | null | undefined) {
  if (v == null) return v ?? null;
  const { rows } = await tx.query(
    'SELECT sector FROM sources WHERE lower(sector) = lower($1) GROUP BY sector ORDER BY count(*) DESC LIMIT 1', [v]);
  return rows[0]?.sector ?? v;
}

export const sourceBody = z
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

export type SourceInput = z.infer<typeof sourceBody>;

export async function insertSource(tx: Tx, s: SourceInput) {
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


export type ImportRow = {
  index: number; status: 'new' | 'exists' | 'duplicate' | 'invalid'; error?: string;
  draft: Record<string, unknown>; sourceId?: string; created?: boolean; value?: SourceInput;
};

/** Validate rows exactly like a hand-made source; mark ones already registered or repeated. */
export async function planSourceImport(raw: RawRow[], defaults: { sector?: string | null }): Promise<ImportRow[]> {
  const kinds = registeredAdapterKinds();
  const drafts = raw.map((r) => toSourceDraft(r, defaults));
  const urls = drafts.map((d) => (typeof d.url === 'string' ? d.url : '')).filter(Boolean);
  const existing = new Map<string, { id: string; sector: string | null }>(
    (await db().query('SELECT id, url, sector FROM sources WHERE url = ANY($1::text[])', [urls])).rows.map((x) => [x.url, { id: x.id, sector: x.sector }]));
  const seen = new Set<string>();
  return drafts.map((d, index): ImportRow => {
    const brief = { name: d.name, url: d.url, kind: d.kind, category: d.category ?? 'web', sector: d.sector ?? null };
    if (d.__invalid) return { index, status: 'invalid', error: 'Dòng không phải một đối tượng', draft: {} };
    const v = sourceBody.safeParse(d);
    if (!v.success) {
      return { index, status: 'invalid', error: v.error.issues.map((i) => `${i.path.join('.') || 'dòng'}: ${i.message}`).join('; '), draft: brief };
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
}

/** Insert the 'new' rows (in the caller's transaction); rows become 'exists' with their id. */
export async function commitSourceImport(tx: Tx, rows: ImportRow[]): Promise<number> {
  let created = 0;
  for (const x of rows) {
    if (x.status !== 'new') continue;
    const row = await insertSource(tx, x.value!);
    x.sourceId = row.id; x.status = 'exists'; x.created = true; x.draft.sector = row.sector; created++;
  }
  return created;
}

export const publicRow = ({ value: _v, ...x }: ImportRow) => x;
