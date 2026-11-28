import { describe, expect, it } from 'vitest';
import { hrefsIn, isBlocked, parseAiSites, rankLinkCandidates, siteHost } from '../../src/core/discovery/candidates.js';

describe('source discovery candidates', () => {
  it('normalises hosts and blocks closed platforms, shorteners and IPs', () => {
    expect(siteHost('WWW.Example.vn')).toBe('example.vn');
    expect(siteHost('m.cafef.vn')).toBe('cafef.vn');
    for (const h of ['www.facebook.com', 'vt.tiktok.com', 'bit.ly', 'play.google.com', '10.0.0.1', 'localhost', 'news.ycombinator.com']) {
      expect(isBlocked(h)).toBe(true);
    }
    expect(isBlocked('moet.gov.vn')).toBe(false);
  });

  it('extracts absolute hrefs only', () => {
    expect(hrefsIn('<a href="https://a.vn/x">x</a> <a href="/rel">r</a> <a href=\'http://b.vn\'>b</a>')).toEqual(['https://a.vn/x', 'http://b.vn']);
  });

  it('ranks hosts cited by several sources, ignoring own site, known and blocked hosts', () => {
    const doc = (sourceId: string, sourceHost: string, links: string[], bodyText = '') =>
      ({ sourceId, sourceHost, sector: 'Giáo dục', links, bodyText, canonicalUrl: null });
    const ranked = rankLinkCandidates([
      doc('s1', 'dantri.com.vn', ['https://moet.gov.vn/a', 'https://dantri.com.vn/x', 'https://www.facebook.com/p']),
      doc('s2', 'thanhnien.vn', ['https://www.moet.gov.vn/b', 'https://known.vn/1']),
      doc('s2', 'thanhnien.vn', [], 'Xem tại https://hocmai.vn/khoa-hoc.'),
      doc('s3', 'tuoitre.vn', ['https://hocmai.vn/x']),
      doc('s3', 'tuoitre.vn', ['https://once.vn/x']),
    ], new Set(['known.vn']));
    expect(ranked.map((r) => r.host)).toEqual(['hocmai.vn', 'moet.gov.vn']);
    expect(ranked[1]).toMatchObject({ docs: 2, sources: 2, sector: 'Giáo dục' });
  });

  it('keeps only valid, unknown, unblocked AI sites as homepages', () => {
    const sites = parseAiSites({ sites: [
      { name: 'Bộ GD', url: 'https://moet.gov.vn/tin-tuc', why: 'chính thức' },
      { name: 'dup', url: 'moet.gov.vn' },
      { name: 'FB', url: 'https://facebook.com/x' },
      { name: 'Known', url: 'https://known.vn' },
      { url: 'not a url at all' },
      'junk',
    ] }, new Set(['known.vn']));
    expect(sites).toEqual([{ name: 'Bộ GD', url: 'https://moet.gov.vn/', why: 'chính thức' }]);
    expect(parseAiSites('nonsense', new Set())).toEqual([]);
  });
});
