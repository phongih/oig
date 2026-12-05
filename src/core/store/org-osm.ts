import { fold } from '../../lib/fold.js';
import type { OrganizationInput } from './organizations.js';

/**
 * Seed the organization directory from OpenStreetMap (Overpass API).
 * Data © OpenStreetMap contributors, ODbL: records carry source 'osm' and the attribution in attrs.
 * Contact tags (phone, email) are never read.
 */

export const OSM_AMENITIES = { school: 'school', kindergarten: 'kindergarten', college: 'college', university: 'university', language_school: 'language_school' } as const;
export const DEFAULT_OVERPASS_URLS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];
export const MAX_RADIUS_KM = 15;
export const OSM_ATTRIBUTION = '© OpenStreetMap contributors (ODbL)';

export interface OsmSearch { lat: number; lng: number; radiusKm: number; kinds?: string[] }

export function buildOverpassQuery(s: OsmSearch): string {
  if (!(s.radiusKm > 0 && s.radiusKm <= MAX_RADIUS_KM)) throw new Error(`radiusKm phải trong (0, ${MAX_RADIUS_KM}]`);
  if (Math.abs(s.lat) > 90 || Math.abs(s.lng) > 180) throw new Error('tọa độ ngoài phạm vi');
  const kinds = (s.kinds?.length ? s.kinds : Object.keys(OSM_AMENITIES)).filter((k) => k in OSM_AMENITIES);
  if (!kinds.length) throw new Error(`kind phải thuộc: ${Object.keys(OSM_AMENITIES).join(', ')}`);
  const around = `around:${Math.round(s.radiusKm * 1000)},${s.lat},${s.lng}`;
  // Exact key=value per kind (indexed) instead of a regex over every amenity in the area.
  return `[out:json][timeout:90];(${kinds.map((k) => `nwr["amenity"="${k}"]["name"](${around});`).join('')});out center tags;`;
}

interface OsmElement { type: 'node' | 'way' | 'relation'; id: number; lat?: number; lon?: number; center?: { lat: number; lon: number }; tags?: Record<string, string> }

const INTERNATIONAL = /(^| )(quoc te|international|intl)( |$)/;
const BILINGUAL = /(^| )(song ngu|bilingual)( |$)/;

/** Elements → import items. `defaults` fills province/district that OSM often lacks; items outside the area are the caller's concern. */
export function osmToOrganizations(json: unknown, defaults: { province?: string; district?: string } = {}): { items: OrganizationInput[]; skipped: number } {
  const els = (json as { elements?: OsmElement[] } | null)?.elements;
  if (!Array.isArray(els)) throw new Error('Phản hồi Overpass không hợp lệ');
  const items: OrganizationInput[] = [];
  let skipped = 0;
  for (const e of els) {
    const t = e.tags ?? {};
    const name = (t['name:vi'] ?? t.name ?? '').trim();
    const lat = e.lat ?? e.center?.lat, lng = e.lon ?? e.center?.lon;
    const kind = OSM_AMENITIES[t.amenity as keyof typeof OSM_AMENITIES];
    if (!name || !kind || lat == null || lng == null) { skipped++; continue; }
    const key = fold(name);
    const subtype = INTERNATIONAL.test(key) ? 'international' : BILINGUAL.test(key) ? 'bilingual' : null;
    const tags = [...new Set([t['operator:type'], t.religion ? 'religious' : null, t['isced:level'] ? `isced-${t['isced:level']}` : null].filter((x): x is string => !!x))];
    const alt = [t.name, t['name:en'], t.alt_name, t.short_name].filter((x): x is string => !!x && x !== name).slice(0, 5);
    const address = [t['addr:housenumber'], t['addr:street']].filter(Boolean).join(' ') || t['addr:full'] || null;
    const website = /^https?:\/\//i.test(t.website ?? '') ? t.website!.trim().slice(0, 300) : null;
    items.push({
      name: name.slice(0, 200), aliases: alt.map((a) => a.slice(0, 200)), kind, subtype, tags: tags.map((x) => x.slice(0, 60)), country: 'VN',
      province: t['addr:city'] ?? t['addr:province'] ?? defaults.province ?? null,
      district: t['addr:district'] ?? t['addr:suburb'] ?? defaults.district ?? null,
      ward: t['addr:subdistrict'] ?? t['addr:ward'] ?? null,
      address: address ? address.slice(0, 300) : null, lat, lng, website, domain: null, entityKey: null,
      attrs: { osm: `${e.type}/${e.id}`, license: 'ODbL', attribution: OSM_ATTRIBUTION, ...(subtype ? { subtypeSource: 'name-heuristic' } : {}) },
      source: 'osm', sourceRef: `${e.type}/${e.id}`, confidence: subtype ? 0.5 : 0.7,
    });
  }
  return { items, skipped };
}

const RETRYABLE = new Set([429, 502, 503, 504]);

/**
 * One request per endpoint, moving on to the next on overload or network errors.
 * OIG_OVERPASS_URL (comma-separated) overrides the public endpoints.
 */
export async function fetchOverpass(query: string, opts: { urls?: string[]; fetchImpl?: typeof fetch; timeoutMs?: number; maxBytes?: number; rounds?: number; backoffMs?: number } = {}): Promise<unknown> {
  const f = opts.fetchImpl ?? fetch;
  const env = process.env.OIG_OVERPASS_URL?.split(',').map((x) => x.trim()).filter(Boolean);
  const urls = opts.urls ?? (env?.length ? env : DEFAULT_OVERPASS_URLS);
  const failures: string[] = [];
  const rounds = opts.rounds ?? 3;
  for (let round = 0; round < rounds; round++) {
  if (round > 0) await new Promise((r) => setTimeout(r, (opts.backoffMs ?? 8000) * 2 ** (round - 1)));
  failures.length = 0;
  for (const url of urls) {
    let host = url;
    try { host = new URL(url).host; } catch { /* keep raw */ }
    try {
      const res = await f(url, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'OIG-org-seeder/1.0 (+https://oig.eduos.vn)', accept: 'application/json' },
        body: new URLSearchParams({ data: query }),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000),
      });
      if (RETRYABLE.has(res.status)) { failures.push(`${host}: HTTP ${res.status}`); continue; }
      if (!res.ok) throw new Error(`${host} trả về HTTP ${res.status}`);
      const text = await res.text();
      if (text.length > (opts.maxBytes ?? 8_000_000)) throw new Error('Phản hồi Overpass quá lớn; giảm bán kính');
      // Overpass reports timeouts and overload as an XML page (often with HTTP 200), or as a JSON "remark".
      let json: { remark?: string } | null = null;
      if (!text.trimStart().startsWith('<')) { try { json = JSON.parse(text); } catch { /* handled below */ } }
      if (json && !/runtime error|too busy|timed out|out of memory/i.test(json.remark ?? '')) return json;
      const why = (json?.remark ?? text.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim().slice(0, 160);
      failures.push(`${host}: ${why || 'phản hồi không phải JSON'}`);
      continue;
    } catch (e) {
      const err = e as Error;
      if (/HTTP \d+$|quá lớn/.test(err.message) && !/fetch failed|timeout|aborted/i.test(err.message)) throw err;
      failures.push(`${host}: ${err.message}`);
    }
  }
  }
  throw new Error(`Overpass đang quá tải hoặc không truy cập được (${failures.join('; ')}); thử lại sau ít phút`);
}

/**
 * One light query per kind, run in sequence and merged. The public Overpass servers queue heavy
 * queries for a long time, while a single-kind query usually finishes. A kind that keeps failing is
 * reported and skipped; if every kind fails the last error is thrown.
 */
export async function fetchOsmByKind(
  s: OsmSearch,
  opts: Parameters<typeof fetchOverpass>[1] & { onProgress?: (msg: string) => void } = {},
): Promise<{ elements: unknown[]; failedKinds: string[] }> {
  const kinds = (s.kinds?.length ? s.kinds : Object.keys(OSM_AMENITIES)).filter((k) => k in OSM_AMENITIES);
  const seen = new Set<string>();
  const elements: unknown[] = [];
  const failedKinds: string[] = [];
  let lastErr: Error | null = null;
  for (const kind of kinds) {
    try {
      const json = (await fetchOverpass(buildOverpassQuery({ ...s, kinds: [kind] }), opts)) as { elements?: { type?: string; id?: number }[] };
      let n = 0;
      for (const el of json.elements ?? []) {
        const key = `${el.type}/${el.id}`;
        if (!seen.has(key)) { seen.add(key); elements.push(el); n++; }
      }
      opts.onProgress?.(`${kind}: ${n}`);
    } catch (e) {
      lastErr = e as Error;
      failedKinds.push(kind);
      opts.onProgress?.(`${kind}: lỗi (${lastErr.message.slice(0, 120)})`);
    }
  }
  if (failedKinds.length === kinds.length && lastErr) throw lastErr;
  return { elements, failedKinds };
}
