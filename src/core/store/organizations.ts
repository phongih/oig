import { z } from 'zod';
import type { Tx } from '../../lib/db.js';
import { adminKey, fold } from '../../lib/fold.js';
import { sha256Hex } from '../../lib/hash.js';
import { redactPII } from '../llm/redact.js';

/**
 * Organization directory: search by place and type, plus idempotent import.
 * Organisation-level facts only; contact details (email, phone) are rejected on input.
 */

type Q = Pick<Tx, 'query'>;

const text = (max: number) => z.string().trim().min(1).max(max);
const textList = (maxItems: number, maxLen: number) => z.array(text(maxLen)).max(maxItems).default([]);
const httpUrl = z.string().trim().max(300).refine((s) => {
  try { const u = new URL(s); return u.protocol === 'http:' || u.protocol === 'https:'; } catch { return false; }
}, 'must be an http(s) URL');

function stringsIn(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) stringsIn(x, out);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) stringsIn(x, out);
  return out;
}
/** True when any string value contains an email or a phone number (numbers alone are fine). */
export function hasContactData(...vals: unknown[]): boolean {
  return stringsIn(vals).some((s) => redactPII(s) !== s);
}

/** One organization as accepted by the import API. Everything except `name` is optional. */
export const organizationInput = z.object({
  name: text(200),
  aliases: textList(20, 200),
  /** Free text: 'school', 'real_estate', 'company', … */
  kind: text(60).default('other'),
  /** Free text: 'international', 'bilingual', 'township', … */
  subtype: text(60).nullish(),
  tags: textList(30, 60),
  country: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, 'ISO 3166-1 alpha-2').default('VN'),
  province: text(100).nullish(),
  district: text(100).nullish(),
  ward: text(100).nullish(),
  address: text(300).nullish(),
  lat: z.number().min(-90).max(90).nullish(),
  lng: z.number().min(-180).max(180).nullish(),
  website: httpUrl.nullish(),
  domain: text(200).nullish(),
  /** Id of the tracked entity in signals (payload.entity / payload.school), e.g. 'ssis'. */
  entityKey: text(60).nullish(),
  attrs: z.record(z.string(), z.unknown()).default({}).refine((a) => JSON.stringify(a).length <= 8000, 'attrs is limited to 8 KB'),
  /** Where the record came from, e.g. 'manual', 'osm', 'csv'. Re-importing the same (source, sourceRef) updates. */
  source: z.string().trim().regex(/^[a-z0-9_.-]{1,40}$/, 'lowercase letters, digits, _ . -').default('manual'),
  sourceRef: text(200).optional(),
  confidence: z.number().min(0).max(1).nullish(),
}).strict()
  .refine((o) => (o.lat == null) === (o.lng == null), { message: 'lat and lng must be given together', path: ['lat'] })
  .refine((o) => !hasContactData(o.attrs, o.address, o.aliases, o.tags), {
    message: 'contact details (email, phone) are not stored; remove them', path: ['attrs'],
  });
export type OrganizationInput = z.infer<typeof organizationInput>;

function normalizeDomain(domain: string | null | undefined, website: string | null | undefined): string | null {
  const raw = domain ?? (website ? (() => { try { return new URL(website).host; } catch { return null; } })() : null);
  if (!raw) return null;
  const d = raw.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[/?#].*$/, '');
  return d || null;
}

/** Column values for one organization, including the folded search keys. */
export function toRow(o: OrganizationInput) {
  const subtype = o.subtype ?? null;
  const domain = normalizeDomain(o.domain, o.website);
  const lat = o.lat ?? null, lng = o.lng ?? null;
  return {
    name: o.name, aliases: o.aliases, kind: o.kind, subtype, tags: o.tags, country: o.country,
    province: o.province ?? null, district: o.district ?? null, ward: o.ward ?? null, address: o.address ?? null,
    lat, lng, website: o.website ?? null, domain, entity_key: o.entityKey ?? null, attrs: o.attrs,
    source: o.source,
    source_ref: o.sourceRef ?? sha256Hex([fold(o.name), fold(o.address ?? ''), lat?.toFixed(5) ?? '', lng?.toFixed(5) ?? ''].join('|')).slice(0, 32),
    confidence: o.confidence ?? null,
    kind_key: fold(o.kind), subtype_key: subtype ? fold(subtype) : null,
    province_key: adminKey(o.province), district_key: adminKey(o.district),
    tags_key: [...new Set(o.tags.map(fold))],
    search_fold: fold([o.name, ...o.aliases, o.kind, subtype, ...o.tags, o.province, o.district, o.ward, o.address, domain].filter(Boolean).join(' ')),
  };
}

/** Insert or update by (tenant, source, source_ref); re-importing the same file never duplicates. */
export async function upsertOrganization(q: Q, tenantId: string, input: OrganizationInput): Promise<{ id: string; inserted: boolean }> {
  const r = toRow(input);
  const { rows } = await q.query(
    `INSERT INTO organizations (tenant_id, name, aliases, kind, subtype, tags, country, province, district, ward, address,
        lat, lng, website, domain, entity_key, attrs, source, source_ref, confidence,
        kind_key, subtype_key, province_key, district_key, tags_key, search_fold)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26)
     ON CONFLICT (tenant_id, source, source_ref) DO UPDATE SET
        name = EXCLUDED.name, aliases = EXCLUDED.aliases, kind = EXCLUDED.kind, subtype = EXCLUDED.subtype,
        tags = EXCLUDED.tags, country = EXCLUDED.country, province = EXCLUDED.province, district = EXCLUDED.district,
        ward = EXCLUDED.ward, address = EXCLUDED.address, lat = EXCLUDED.lat, lng = EXCLUDED.lng,
        website = EXCLUDED.website, domain = EXCLUDED.domain, entity_key = EXCLUDED.entity_key, attrs = EXCLUDED.attrs,
        confidence = EXCLUDED.confidence, kind_key = EXCLUDED.kind_key, subtype_key = EXCLUDED.subtype_key,
        province_key = EXCLUDED.province_key, district_key = EXCLUDED.district_key, tags_key = EXCLUDED.tags_key,
        search_fold = EXCLUDED.search_fold, updated_at = now()
     RETURNING id, (xmax = 0) AS inserted`,
    [tenantId, r.name, r.aliases, r.kind, r.subtype, r.tags, r.country, r.province, r.district, r.ward, r.address,
      r.lat, r.lng, r.website, r.domain, r.entity_key, JSON.stringify(r.attrs), r.source, r.source_ref, r.confidence,
      r.kind_key, r.subtype_key, r.province_key, r.district_key, r.tags_key, r.search_fold],
  );
  return { id: rows[0].id, inserted: rows[0].inserted };
}

const csvList = z.string().max(500)
  .transform((s) => s.split(',').map((x) => x.trim()).filter(Boolean))
  .pipe(z.array(z.string().max(80)).min(1).max(20));

const near = z.string().regex(/^\s*-?\d+(\.\d+)?\s*,\s*-?\d+(\.\d+)?\s*$/, 'near = "lat,lng"')
  .transform((s) => { const [lat, lng] = s.split(',').map(Number); return { lat: lat!, lng: lng! }; })
  .refine((p) => Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180, 'lat/lng out of range');

/** Search filters. Every one is optional; comma-separated values match any of them. */
export const organizationQuery = z.object({
  q: z.string().trim().max(100).optional(),
  kind: csvList.optional(),
  subtype: csvList.optional(),
  tag: csvList.optional(),
  province: csvList.optional(),
  district: csvList.optional(),
  country: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/).optional(),
  entity: z.string().trim().max(60).optional(),
  near: near.optional(),
  radiusKm: z.coerce.number().min(0.1).max(500).default(5),
  sort: z.enum(['name', 'distance', 'updated']).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(10000).default(0),
}).strict().refine((f) => f.sort !== 'distance' || f.near, { message: 'sort=distance needs near', path: ['sort'] });
export type OrganizationFilter = z.infer<typeof organizationQuery>;

const escapeLike = (s: string) => s.replace(/[\\%_]/g, '\\$&');

export const ORGANIZATION_COLUMNS = `id, name, aliases, kind, subtype, tags, country, province, district, ward, address,
  lat, lng, website, domain, entity_key, attrs, source, source_ref, confidence, created_at, updated_at`;

export async function searchOrganizations(q: Q, f: OrganizationFilter): Promise<{ rows: Record<string, any>[]; total: number }> {
  const args: unknown[] = [];
  const arg = (v: unknown) => { args.push(v); return `$${args.length}`; };
  const where: string[] = [];

  if (f.q) for (const term of fold(f.q).split(' ').filter(Boolean).slice(0, 8)) where.push(`search_fold LIKE '%' || ${arg(escapeLike(term))} || '%'`);
  if (f.kind) where.push(`kind_key = ANY(${arg(f.kind.map(fold))}::text[])`);
  if (f.subtype) where.push(`subtype_key = ANY(${arg(f.subtype.map(fold))}::text[])`);
  if (f.tag) where.push(`tags_key && ${arg(f.tag.map(fold))}::text[]`);
  if (f.province) {
    const keys = f.province.map(adminKey).filter((k): k is string => !!k);
    where.push(keys.length ? `province_key = ANY(${arg(keys)}::text[])` : 'false');
  }
  if (f.district) {
    const keys = f.district.map(adminKey).filter((k): k is string => !!k);
    where.push(keys.length ? `district_key = ANY(${arg(keys)}::text[])` : 'false');
  }
  if (f.country) where.push(`country = ${arg(f.country)}`);
  if (f.entity) where.push(`entity_key = ${arg(f.entity)}`);

  let distance = 'NULL::float8';
  if (f.near) {
    const lat = `${arg(f.near.lat)}::float8`, lng = `${arg(f.near.lng)}::float8`;
    const dLat = `${arg(f.radiusKm / 111.32)}::float8`;
    const dLng = `${arg(f.radiusKm / (111.32 * Math.max(Math.cos((f.near.lat * Math.PI) / 180), 0.01)))}::float8`;
    const radius = `${arg(f.radiusKm)}::float8`;
    distance = `(6371 * 2 * asin(least(1, sqrt(power(sin(radians(lat - ${lat}) / 2), 2)
      + cos(radians(${lat})) * cos(radians(lat)) * power(sin(radians(lng - ${lng}) / 2), 2)))))`;
    where.push('lat IS NOT NULL', `lat BETWEEN ${lat} - ${dLat} AND ${lat} + ${dLat}`, `lng BETWEEN ${lng} - ${dLng} AND ${lng} + ${dLng}`, `${distance} <= ${radius}`);
  }

  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const sort = f.sort ?? (f.near ? 'distance' : 'name');
  const order = sort === 'distance' ? 'distance_km ASC, name ASC, id' : sort === 'updated' ? 'updated_at DESC, id' : 'name ASC, id';

  const count = await q.query(`SELECT count(*)::int AS n FROM organizations ${clause}`, args);
  const { rows } = await q.query(
    `SELECT ${ORGANIZATION_COLUMNS}, ${distance} AS distance_km FROM organizations ${clause}
      ORDER BY ${order} LIMIT ${arg(f.limit)} OFFSET ${arg(f.offset)}`, args);
  return { rows, total: count.rows[0].n };
}

/** One organization plus a summary of the signals about its entity (when linked). */
export async function getOrganization(q: Q, id: string): Promise<{ row: Record<string, any>; signals: { count: number; lastAt: Date | null } | null } | null> {
  const { rows } = await q.query(`SELECT ${ORGANIZATION_COLUMNS}, NULL::float8 AS distance_km FROM organizations WHERE id = $1`, [id]);
  const row = rows[0];
  if (!row) return null;
  if (!row.entity_key) return { row, signals: null };
  const s = await q.query(
    `SELECT count(*)::int AS n, max(COALESCE(event_at, first_seen_at)) AS last_at FROM signals
      WHERE COALESCE(payload->>'entity', payload->>'school') = $1`, [row.entity_key]);
  return { row, signals: { count: s.rows[0].n, lastAt: s.rows[0].last_at } };
}

export async function deleteOrganization(q: Q, id: string): Promise<boolean> {
  const { rowCount } = await q.query('DELETE FROM organizations WHERE id = $1', [id]);
  return (rowCount ?? 0) > 0;
}
