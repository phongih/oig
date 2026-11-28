import { describe, expect, it } from 'vitest';
import { guessKind, parseCsv, parseSourceFile, scrubConfig, toSourceDraft } from '../../src/core/engine/source-file.js';

describe('source files', () => {
  it('parses CSV with quotes, CRLF, and ; or , delimiters', () => {
    expect(parseCsv('a,b\r\n"x, y","he said ""hi"""\r\n\r\n')).toEqual([['a', 'b'], ['x, y', 'he said "hi"']]);
    expect(parseCsv('tên;url\nA;https://a.vn')).toEqual([['tên', 'url'], ['A', 'https://a.vn']]);
  });

  it('maps Vietnamese headers and shapes drafts', () => {
    const { format, rows } = parseSourceFile('﻿Tên,Địa chỉ,Ngành,Chu kỳ,Selector\nVnExpress GD,https://vnexpress.net/rss/giao-duc.rss,,30,\nSSIS học phí,https://www.ssis.asia/tuition,Giáo dục,,main .fees');
    expect(format).toBe('csv');
    const a = toSourceDraft(rows[0]!, { sector: 'Giáo dục' });
    expect(a).toMatchObject({ name: 'VnExpress GD', kind: 'rss', sector: 'Giáo dục', fetchIntervalMinutes: 30 });
    const b = toSourceDraft(rows[1]!, { sector: 'Khác' });
    expect(b).toMatchObject({ kind: 'http', sector: 'Giáo dục', config: { selector: 'main .fees' } });
    expect(b).not.toHaveProperty('selector');
  });

  it('accepts JSON arrays and the oig.sources/v1 envelope; rejects a CSV without url', () => {
    expect(parseSourceFile('[{"url":"https://a.vn/feed"}]').rows).toHaveLength(1);
    expect(parseSourceFile('{"format":"oig.sources/v1","sources":[{"url":"x"},3]}').rows[1]).toEqual({ __invalid: true });
    expect(() => parseSourceFile('name,link2\na,b')).toThrow(/url/);
    expect(() => parseSourceFile('{"nope":1}')).toThrow(/sources/);
  });

  it('guesses kind and strips credential-like config on export', () => {
    expect(guessKind('https://tuoitre.vn/rss/giao-duc.rss')).toBe('rss');
    expect(guessKind('https://example.com/blog/feed/')).toBe('rss');
    expect(guessKind('https://school.vn/tuition')).toBe('http');
    expect(scrubConfig({ provider: 'reddit', apiKey: 'x', headers: { Authorization: 'b', accept: 'j' } }))
      .toEqual({ provider: 'reddit', headers: { accept: 'j' } });
  });
});
