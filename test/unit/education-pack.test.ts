import { describe, expect, it } from 'vitest';
import { educationPack } from '../../src/packs/education/index.js';
import { lineDiff } from '../../src/packs/education/diff.js';
import { matchSchools, parseSchools } from '../../src/packs/education/schools.js';
import { detectSentiment, detectTopics, extractFacts } from '../../src/packs/education/topics.js';
import type { NormalizedDocument, PackContext } from '../../src/core/types.js';
import type { LlmRequest, LlmResult } from '../../src/core/llm/types.js';

const SCHOOLS = [
  'SSIS | ssis.edu.vn | Saigon South International School',
  'WASS | wass.edu.vn | Trường Tây Úc, Western Australian International School',
  'VAS | vas.edu.vn | Việt Úc, Vietnam Australia International School',
];

const doc = (over: Partial<NormalizedDocument> = {}): NormalizedDocument => ({
  id: 'd1', sourceId: 's1', canonicalUrl: 'https://wass.edu.vn/tin/1', title: 'Ngày hội tuyển sinh 2027',
  bodyText: 'WASS tổ chức ngày hội tuyển sinh vào 12/12/2026. Học phí năm học mới từ 160 triệu đồng, ưu đãi đóng sớm giảm 10%.',
  author: null, publishedAt: new Date('2026-11-27T02:00:00Z'), language: 'vi', nearDuplicateOf: null,
  firstSeenAt: new Date('2026-11-28T02:00:00Z'), metadata: {}, previous: null, ...over,
});

const ctx = (over: Partial<PackContext> = {}, llm?: (r: LlmRequest) => LlmResult): PackContext => ({
  tenantId: 't', config: { schools: SCHOOLS },
  source: { id: 's1', name: 'WASS news', url: 'https://wass.edu.vn/feed/', category: 'web', kind: 'rss' },
  llm: { complete: async (r) => (llm ? llm(r) : { status: 'skipped', reason: 'llm_disabled' }) },
  ...over,
});

describe('education heuristics', () => {
  it('detects topics with or without Vietnamese diacritics', () => {
    expect(detectTopics('Chi tiet ben trong', 'Hoc phi nam hoc moi va hoc bong toan phan')).toEqual(expect.arrayContaining(['tuition', 'scholarship']));
    expect(detectTopics('Ngày hội tuyển sinh, open day. Chương trình IB Diploma và chương trình song ngữ.')).toEqual(expect.arrayContaining(['admissions', 'curriculum']));
    expect(detectTopics('Áp dụng cho học sinh tại 12 Nguyễn Văn Linh, Quận 7')).toEqual([]);
  });
  it('ignores a single incidental body mention when stronger topics exist', () => {
    const t = detectTopics('Phụ huynh tham quan khuôn viên và gặp giáo viên trong ngày hội.', 'Ngày hội tuyển sinh năm học 2027');
    expect(t).toEqual(['admissions']);
  });
  it('extracts money, percentages and dates with context', () => {
    const f = extractFacts('Học phí lớp 1: 250.000.000 VNĐ/năm. Ưu đãi giảm 10% trước 15/01/2027.');
    expect(f.map((x) => x.label)).toEqual(['Số tiền', 'Tỷ lệ', 'Ngày']);
    expect(f[0]).toMatchObject({ value: '250.000.000 VNĐ' });
    expect(f[0]!.context).toContain('Học phí lớp 1');
  });
  it('reads sentiment cues', () => {
    expect(detectSentiment('Phụ huynh rất hài lòng')).toBe('positive');
    expect(detectSentiment('nhiều phàn nàn về bất cập')).toBe('negative');
  });
  it('parses school lines and attributes by URL host first, then aliases (accent-insensitive)', () => {
    const s = parseSchools(SCHOOLS);
    expect(s.map((x) => x.id)).toEqual(['ssis', 'wass', 'vas']);
    expect(matchSchools(s, 'nothing', 'https://www.ssis.edu.vn/news/1', 'https://x.vn').primary?.id).toBe('ssis');
    const press = matchSchools(s, 'Truong Tay Uc va Viet Uc', 'https://vnexpress.net/a', 'https://vnexpress.net/rss');
    expect(press.mentioned.map((x) => x.id).sort()).toEqual(['vas', 'wass']);
    expect(press.primary).toBeNull(); // several schools in press → market, not one school
    expect(matchSchools(s, 'x', 'http://127.0.0.1:8080/a', 'x').primary).toBeNull();
    expect(matchSchools(s, 'Cascade', null, 'https://x.vn').primary).toBeNull(); // "vas" inside a word does not count
  });
  it('diffs page versions line by line', () => {
    expect(lineDiff('Lớp 1: 200 triệu\nLớp 2: 210 triệu', 'Lớp 1: 220 triệu\nLớp 2: 210 triệu')).toEqual({ added: ['Lớp 1: 220 triệu'], removed: ['Lớp 1: 200 triệu'] });
  });
});

describe('education pack', () => {
  it('falls back to rules when AI is off, attributing to the school that owns the domain', async () => {
    const [s] = await educationPack.classify(doc(), ctx());
    expect(s).toMatchObject({ type: 'school_update', signalKey: 'doc:d1', label: 'WASS: Ngày hội tuyển sinh 2027' });
    expect(s!.payload).toMatchObject({ school: 'wass', method: 'rules', topics: expect.arrayContaining(['admissions', 'tuition']) });
    expect((s!.payload!.facts as any[]).length).toBeGreaterThan(0);
    expect(s!.eventAt).toEqual(new Date('2026-11-27T02:00:00Z'));
  });

  it('uses the AI analysis when available, constrained to known schools and topics', async () => {
    let seen: LlmRequest | undefined;
    const [s] = await educationPack.classify(doc(), ctx({}, (r) => {
      seen = r;
      return { status: 'ok', cached: false, inputTokens: 1, outputTokens: 1, text: '', json: {
        relevant: true, school: 'wass', topics: ['admissions', 'tuition', 'made_up'], sentiment: 'neutral', kind: 'official',
        title: 'Ngày hội tuyển sinh 12/12, học phí từ 160 triệu', summary: 'WASS mở ngày hội tuyển sinh.', facts: [{ label: 'Học phí', value: 'từ 160 triệu/năm' }], importance: 3,
      } };
    }));
    expect(seen).toMatchObject({ task: 'education.analyze.v1', json: true });
    expect(seen!.prompt).toContain('wass: WASS');
    expect(s!.payload).toMatchObject({ method: 'llm', topics: ['admissions', 'tuition'], importance: 3, contentKind: 'official' });
    expect(s!.score).toBe(1);
  });

  it('drops documents the AI marks irrelevant, and falls back on malformed AI output', async () => {
    expect(await educationPack.classify(doc(), ctx({}, () => ({ status: 'ok', cached: false, inputTokens: 1, outputTokens: 1, text: '', json: { relevant: false, topics: [], title: '', summary: '' } })))).toEqual([]);
    const [s] = await educationPack.classify(doc(), ctx({}, () => ({ status: 'ok', cached: false, inputTokens: 1, outputTokens: 1, text: 'oops', json: undefined })));
    expect(s!.payload!.method).toBe('rules');
  });

  it('ignores documents about no watched school and no market topic, without calling the AI', async () => {
    let calls = 0;
    const d = doc({ canonicalUrl: 'https://news.example/a', title: 'Giá xăng tăng', bodyText: 'Giá xăng tăng 2% từ hôm nay.' });
    const out = await educationPack.classify(d, ctx({ source: { id: 's', name: 'news', url: 'https://news.example/rss', category: 'web', kind: 'rss' } }, () => { calls++; return { status: 'skipped', reason: 'llm_disabled' }; }));
    expect(out).toEqual([]);
    expect(calls).toBe(0);
  });

  it('keeps market-wide press about international-school fees', async () => {
    const d = doc({ canonicalUrl: 'https://news.example/b', title: 'Học phí trường quốc tế năm 2027', bodyText: 'Học phí các trường quốc tế tại TP.HCM dao động từ 300 triệu đến 900 triệu đồng mỗi năm.' });
    const [s] = await educationPack.classify(d, ctx({ source: { id: 's', name: 'Báo', url: 'https://news.example/rss', category: 'web', kind: 'rss' } }));
    expect(s!.payload).toMatchObject({ school: 'market', schoolName: 'Thị trường chung' });
  });

  it('treats the first version of a watched page as baseline and reports only what changed later', async () => {
    const page = { id: 's', name: 'SSIS học phí', url: 'https://www.ssis.edu.vn/admissions/tuition', category: 'web' as const, kind: 'http' as const };
    const v1 = doc({ canonicalUrl: page.url, title: 'Tuition', bodyText: 'Grade 1 tuition: 600.000.000 VND\nGrade 6: 700.000.000 VND' });
    expect(await educationPack.classify(v1, ctx({ source: page }))).toEqual([]);
    const v2 = doc({ ...v1, id: 'd2', bodyText: 'Grade 1 tuition: 630.000.000 VND\nGrade 6: 700.000.000 VND', previous: { title: 'Tuition', bodyText: v1.bodyText, firstSeenAt: new Date('2026-10-01') } });
    const [s] = await educationPack.classify(v2, ctx({ source: page }));
    expect(s!.payload).toMatchObject({ school: 'ssis', topics: ['tuition'], changes: { added: ['Grade 1 tuition: 630.000.000 VND'], removed: ['Grade 1 tuition: 600.000.000 VND'] } });
    expect(s!.label).toBe('SSIS: Thay đổi trên trang “Tuition”');
    expect((s!.payload!.facts as any[])[0]).toMatchObject({ label: 'Số tiền', value: '630.000.000 VND' });
    const same = doc({ ...v2, previous: { title: 'Tuition', bodyText: v2.bodyText + '\n', firstSeenAt: new Date() } });
    expect(await educationPack.classify(same, ctx({ source: page }))).toEqual([]);
  });

  it('skips near-duplicates and validates config', async () => {
    await expect(educationPack.classify(doc({ nearDuplicateOf: 'x' }), ctx())).resolves.toEqual([]);
    expect(() => educationPack.validateConfig!({ schools: [' | x.vn'] })).toThrow();
    expect(educationPack.validateConfig!({ schools: SCHOOLS })).toEqual({ schools: SCHOOLS });
  });
});
