import { describe, expect, it } from 'vitest';
import { adminKey, fold } from '../../src/lib/fold.js';
import { hasContactData, organizationInput, organizationQuery, toRow } from '../../src/core/store/organizations.js';

describe('fold / adminKey', () => {
  it('strips diacritics and đ', () => expect(fold('  Trường  Quốc tế Đức ')).toBe('truong quoc te duc'));
  it.each([['Quận 7', '7'], ['Q.7', '7'], ['7', '7'], ['TP.HCM', 'ho chi minh'], ['Thành phố Hồ Chí Minh', 'ho chi minh'], ['Sài Gòn', 'ho chi minh'], ['Huyện Bình Chánh', 'binh chanh']])(
    '%s', (i, o) => expect(adminKey(i)).toBe(o));
  it('empty is null', () => { expect(adminKey('')).toBeNull(); expect(adminKey(null)).toBeNull(); });
});

describe('organizationInput', () => {
  it('needs only a name and applies defaults', () => {
    const o = organizationInput.parse({ name: 'SSIS' });
    expect(o).toMatchObject({ kind: 'other', country: 'VN', source: 'manual', aliases: [], tags: [] });
  });
  it('rejects half a coordinate pair, bad urls, unknown keys', () => {
    expect(organizationInput.safeParse({ name: 'x', lat: 10 }).success).toBe(false);
    expect(organizationInput.safeParse({ name: 'x', website: 'javascript:alert(1)' }).success).toBe(false);
    expect(organizationInput.safeParse({ name: 'x', foo: 1 }).success).toBe(false);
  });
  it('rejects contact details but allows plain numbers', () => {
    expect(organizationInput.safeParse({ name: 'x', attrs: { contact: 'a@b.vn' } }).success).toBe(false);
    expect(organizationInput.safeParse({ name: 'x', attrs: { students: 1200, grade: '1-12' } }).success).toBe(true);
    expect(hasContactData({ p: '0909 123 456' })).toBe(true);
  });
  it('builds folded keys and a stable source_ref', () => {
    const a = toRow(organizationInput.parse({ name: 'Trường Quốc tế', kind: 'School', province: 'TP.HCM', district: 'Quận 7', website: 'https://www.Ssis.edu.vn/en' }));
    const b = toRow(organizationInput.parse({ name: 'Trường Quốc tế', kind: 'School' }));
    expect(a).toMatchObject({ kind_key: 'school', province_key: 'ho chi minh', district_key: '7', domain: 'ssis.edu.vn' });
    expect(a.source_ref).toHaveLength(32);
    expect(b.source_ref).toBe(toRow(organizationInput.parse({ name: 'trường quốc tế' })).source_ref);
  });
});

describe('organizationQuery', () => {
  it('parses lists, near and defaults', () => {
    const q = organizationQuery.parse({ kind: 'school, kindergarten', near: '10.73,106.72' });
    expect(q).toMatchObject({ kind: ['school', 'kindergarten'], near: { lat: 10.73, lng: 106.72 }, radiusKm: 5, limit: 50 });
  });
  it('sort=distance needs near; bad near rejected', () => {
    expect(organizationQuery.safeParse({ sort: 'distance' }).success).toBe(false);
    expect(organizationQuery.safeParse({ near: '999,10' }).success).toBe(false);
    expect(organizationQuery.safeParse({ near: 'abc' }).success).toBe(false);
  });
});
