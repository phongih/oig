import { describe, expect, it } from 'vitest';
import { buildOverpassQuery, fetchOverpass, fetchOsmByKind, osmToOrganizations } from '../../src/core/store/org-osm.js';
import { organizationInput } from '../../src/core/store/organizations.js';

const sample = { elements: [
  { type: 'node', id: 1, lat: 10.7296, lon: 106.721, tags: { amenity: 'school', name: 'Trường Quốc tế Mẫu', 'name:en': 'Sample International School', 'addr:housenumber': '1', 'addr:street': 'Đường A', website: 'https://mau.example', phone: '0909123456', email: 'a@b.vn', 'operator:type': 'private' } },
  { type: 'way', id: 2, center: { lat: 10.74, lon: 106.71 }, tags: { amenity: 'kindergarten', 'name:vi': 'Mầm non Mẫu 2', 'addr:district': 'Quận 7' } },
  { type: 'node', id: 3, lat: 10.7, lon: 106.7, tags: { amenity: 'school' } },
  { type: 'node', id: 4, tags: { amenity: 'school', name: 'Không tọa độ' } },
  { type: 'node', id: 5, lat: 10.7, lon: 106.7, tags: { amenity: 'cafe', name: 'Quán' } },
] };

describe('OSM seed', () => {
  it('builds a bounded Overpass query', () => {
    const q = buildOverpassQuery({ lat: 10.7594, lng: 106.7063, radiusKm: 5, kinds: ['school', 'kindergarten'] });
    expect(q).toContain('around:5000,10.7594,106.7063');
    expect(q).toContain('nwr["amenity"="school"]["name"](around:5000,10.7594,106.7063);');
    expect(q).toContain('nwr["amenity"="kindergarten"]');
    expect(q).not.toContain('~');
    expect(() => buildOverpassQuery({ lat: 10, lng: 106, radiusKm: 50 })).toThrow(/radiusKm/);
    expect(() => buildOverpassQuery({ lat: 10, lng: 106, radiusKm: 2, kinds: ['bar'] })).toThrow(/kind/);
  });
  it('maps elements, skips unusable ones, never reads contact tags', () => {
    const { items, skipped } = osmToOrganizations(sample, { province: 'TP.HCM' });
    expect(skipped).toBe(3);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ name: 'Trường Quốc tế Mẫu', kind: 'school', subtype: 'international', source: 'osm', sourceRef: 'node/1', province: 'TP.HCM', address: '1 Đường A', website: 'https://mau.example', tags: ['private'] });
    expect(items[0]!.aliases).toEqual(['Sample International School']);
    expect(items[1]).toMatchObject({ kind: 'kindergarten', name: 'Mầm non Mẫu 2', lat: 10.74, lng: 106.71, district: 'Quận 7', subtype: null, sourceRef: 'way/2' });
    expect(JSON.stringify(items)).not.toMatch(/0909|a@b\.vn/);
    for (const it of items) expect(organizationInput.safeParse(it).success).toBe(true);
  });
  it('rejects a malformed response', () => expect(() => osmToOrganizations({ foo: 1 })).toThrow(/không hợp lệ/));
  it('moves to the next endpoint on overload and posts the query', async () => {
    const seen: string[] = [];
    const f = (async (u: string, init: { body: URLSearchParams }) => {
      seen.push(`${u}|${init.body.get('data')}`);
      return u.includes('a.test') ? { status: 502, ok: false, text: async () => '' } : { status: 200, ok: true, text: async () => '{"elements":[]}' };
    }) as unknown as typeof fetch;
    expect(await fetchOverpass('Q', { urls: ['https://a.test/x', 'https://b.test/x'], fetchImpl: f, rounds: 1 })).toEqual({ elements: [] });
    expect(seen).toEqual(['https://a.test/x|Q', 'https://b.test/x|Q']);
  });
  it('treats network errors like overload, and reports every failure when all fail', async () => {
    const f = (async (u: string) => { if (u.includes('a.test')) throw new Error('fetch failed'); return { status: 504, ok: false, text: async () => '' }; }) as unknown as typeof fetch;
    await expect(fetchOverpass('Q', { urls: ['https://a.test/x', 'https://b.test/x'], fetchImpl: f, rounds: 1 })).rejects.toThrow(/a\.test: fetch failed; b\.test: HTTP 504/);
  });
  it('reads Overpass XML error pages and JSON remarks as failures, and moves on', async () => {
    const xml = '<?xml version="1.0"?><html><body><p><strong>Error</strong>: runtime error: Query timed out in "query" at line 1 after 41 seconds.</p></body></html>';
    const f = (async (u: string) => {
      if (u.includes('a.test')) return { status: 200, ok: true, text: async () => xml };
      if (u.includes('b.test')) return { status: 200, ok: true, text: async () => '{"elements":[],"remark":"runtime error: Query ran out of memory"}' };
      return { status: 200, ok: true, text: async () => '{"elements":[{"type":"node","id":1}]}' };
    }) as unknown as typeof fetch;
    expect(await fetchOverpass('Q', { urls: ['https://a.test/x', 'https://b.test/x', 'https://c.test/x'], fetchImpl: f, rounds: 1 })).toEqual({ elements: [{ type: 'node', id: 1 }] });
    await expect(fetchOverpass('Q', { urls: ['https://a.test/x', 'https://b.test/x'], fetchImpl: f, rounds: 1 })).rejects.toThrow(/a\.test: Error : runtime error: Query timed out.*b\.test: runtime error: Query ran out of memory/);
  });
  it('retries all endpoints in a later round when everything is busy at first', async () => {
    let calls = 0;
    const f = (async () => (++calls <= 2 ? { status: 502, ok: false, text: async () => '' } : { status: 200, ok: true, text: async () => '{"elements":[]}' })) as unknown as typeof fetch;
    expect(await fetchOverpass('Q', { urls: ['https://a.test/x', 'https://b.test/x'], fetchImpl: f, rounds: 3, backoffMs: 1 })).toEqual({ elements: [] });
    expect(calls).toBe(3);
  });
  it('does not retry a real client error (bad query)', async () => {
    let n = 0;
    const f = (async () => { n++; return { status: 400, ok: false, text: async () => '' }; }) as unknown as typeof fetch;
    await expect(fetchOverpass('Q', { urls: ['https://a.test/x', 'https://b.test/x'], fetchImpl: f, rounds: 1 })).rejects.toThrow(/HTTP 400/);
    expect(n).toBe(1);
  });
  it('queries one kind at a time, merges and dedupes, and reports kinds that failed', async () => {
    const bodies: string[] = [];
    const f = (async (_u: string, init: { body: URLSearchParams }) => {
      const q = init.body.get('data')!;
      bodies.push(q);
      if (q.includes('"kindergarten"')) return { status: 502, ok: false, text: async () => '' };
      return { status: 200, ok: true, text: async () => '{"elements":[{"type":"node","id":1},{"type":"node","id":2}]}' };
    }) as unknown as typeof fetch;
    const r = await fetchOsmByKind({ lat: 10.75, lng: 106.7, radiusKm: 3, kinds: ['school', 'kindergarten', 'college'] }, { urls: ['https://a.test/x'], fetchImpl: f, rounds: 1 });
    expect(bodies).toHaveLength(3);
    expect(bodies.every((b) => (b.match(/nwr\[/g) ?? []).length === 1)).toBe(true);
    expect(r.elements).toHaveLength(2);
    expect(r.failedKinds).toEqual(['kindergarten']);
    const allFail = (async () => ({ status: 502, ok: false, text: async () => '' })) as unknown as typeof fetch;
    await expect(fetchOsmByKind({ lat: 10.75, lng: 106.7, radiusKm: 3, kinds: ['school'] }, { urls: ['https://a.test/x'], fetchImpl: allFail, rounds: 1 })).rejects.toThrow(/quá tải/);
  });
});
