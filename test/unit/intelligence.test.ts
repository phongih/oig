import { describe, expect, it } from 'vitest';
import { detectLanguage } from '../../src/core/intelligence/language.js';
import { hamming, NEAR_DUPLICATE_MAX_DISTANCE, simhash, toSigned64 } from '../../src/core/intelligence/simhash.js';
import { redactPII } from '../../src/core/llm/redact.js';
import { EN_ARTICLE, VI_ARTICLE } from '../fixtures/articles.js';

describe('language detection', () => {
  it('detects Vietnamese and English', () => {
    expect(detectLanguage('Tuyển sinh năm học mới', VI_ARTICLE)).toMatchObject({ language: 'vi' });
    expect(detectLanguage('New course', EN_ARTICLE)).toMatchObject({ language: 'en' });
  });
  it('returns und for very short text', () => {
    expect(detectLanguage(null, 'ok')).toEqual({ language: 'und', confidence: 0 });
  });
});

describe('simhash', () => {
  it('is identical for identical text and robust to whitespace/case', () => {
    expect(simhash(VI_ARTICLE)).toBe(simhash(VI_ARTICLE.toUpperCase().replace(/\s+/g, '  ')));
  });
  it('places a lightly edited copy within near-duplicate distance', () => {
    const edited = VI_ARTICLE.replace('hai lớp tiểu học', 'ba lớp tiểu học') + ' Nguồn: báo điện tử.';
    expect(hamming(simhash(VI_ARTICLE)!, simhash(edited)!)).toBeLessThanOrEqual(NEAR_DUPLICATE_MAX_DISTANCE);
  });
  it('keeps unrelated texts far apart', () => {
    expect(hamming(simhash(VI_ARTICLE)!, simhash(EN_ARTICLE)!)).toBeGreaterThan(NEAR_DUPLICATE_MAX_DISTANCE * 2);
  });
  it('skips texts too short to fingerprint', () => {
    expect(simhash('chỉ vài chữ thôi')).toBeNull();
  });
  it('round-trips through signed bigint storage', () => {
    const u = 0xffff_0000_1234_abcdn;
    expect(BigInt.asUintN(64, toSigned64(u))).toBe(u);
  });
});

describe('PII redaction before LLM', () => {
  it('removes emails and phone numbers but keeps dates, prices and short numbers', () => {
    const out = redactPII('Liên hệ admissions@school.edu.vn hoặc 0912 345 678, +84 28 3812 3456, 028.381.234. Hạn 15/01/2027, học phí 250.000.000 đồng, lớp 12.');
    expect(out).toContain('[email]');
    expect(out.match(/\[phone\]/g)).toHaveLength(3);
    expect(out).toContain('15/01/2027');
    expect(out).toContain('lớp 12');
    expect(out).not.toContain('0912');
  });
});
