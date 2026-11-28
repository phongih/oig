import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createDeclarativePack, keywordMatcher } from '../../src/packs/declarative/engine.js';
import { manifestSchema } from '../../src/packs/declarative/manifest.js';
import type { NormalizedDocument, PackContext } from '../../src/core/types.js';
import type { LlmResult } from '../../src/core/llm/types.js';

const manifest = manifestSchema.parse(JSON.parse(fs.readFileSync(new URL('../../packs/real-estate.json', import.meta.url), 'utf8')));
const pack = createDeclarativePack(manifest);

const doc = (title: string, body: string, extra: Partial<NormalizedDocument> = {}): NormalizedDocument => ({
  id: 'd1', sourceId: 's', canonicalUrl: 'https://news.example/a', title, bodyText: body, author: null, publishedAt: null,
  language: 'vi', nearDuplicateOf: null, firstSeenAt: new Date('2026-11-20'), metadata: {}, ...extra,
});
const ctx = (llm?: (p: string) => LlmResult, config: Record<string, unknown> = {}): PackContext => ({
  tenantId: 't', config,
  llm: { complete: async (r) => (llm ? llm(r.prompt) : { status: 'skipped', reason: 'llm_disabled' }) },
  source: { id: 's', name: 'Báo', url: 'https://news.example/rss', category: 'web', kind: 'rss' },
});

describe('declarative packs', () => {
  it('keyword matcher is literal, accent/case-insensitive and word-bounded', () => {
    const m = keywordMatcher(['giá bán', 'BĐS', 'a.b*'])!;
    expect(m('gia ban can ho tang; gia ban')).toBe(2);
    expect(m('bds')).toBe(1);
    expect(m('giabanh')).toBe(0);
    expect(m('a.b*')).toBe(1); // regex characters are escaped
    expect(m('axb')).toBe(0);
  });

  it('rules: attributes an entity, detects topics, and redacts contact details', async () => {
    const [s] = await pack.classify(doc('Vinhomes mở bán phân khu mới, giá bán 60 triệu/m2',
      'Chủ đầu tư Vinhomes công bố đợt mở bán căn hộ tại Vinhomes Grand Park với giá bán từ 60 triệu/m2.'), ctx());
    expect(s!.type).toBe('entity_update');
    expect(s!.payload).toMatchObject({ entity: 'vinhomes', method: 'rules', packName: 'Thị trường bất động sản' });
    expect(s!.payload!.topics).toEqual(expect.arrayContaining(['price', 'supply']));
    expect((s!.payload!.topicLabels as Record<string, string>).price).toBe('Giá bán / Giá thuê');
  });

  it('gates: irrelevant, excluded and contact-info items produce nothing', async () => {
    expect(await pack.classify(doc('Giải bóng đá', 'Đội tuyển thắng 2-0.'), ctx())).toEqual([]);
    expect(await pack.classify(doc('Chính chủ cần bán căn hộ', 'Căn hộ Vinhomes giá bán tốt.'), ctx())).toEqual([]);
    expect(await pack.classify(doc('Căn hộ Masteri giá bán tốt', 'Liên hệ 0903 123 456 để xem căn hộ dự án.'), ctx())).toEqual([]);
  });

  it('market news (several developers, or market keywords) goes to the market entity', async () => {
    const [s] = await pack.classify(doc('Thị trường căn hộ quý 3', 'Nguồn cung căn hộ tăng; giá bán bình quân 65 triệu/m2. Novaland và Nam Long đẩy mạnh mở bán.'), ctx());
    expect(s!.payload!.entity).toBe('market');
  });

  it('tenant entities extend the defaults', async () => {
    const [s] = await pack.classify(doc('Dự án Sky Garden bàn giao', 'Chủ đầu tư dự án Sky Garden bắt đầu bàn giao căn hộ, tiến độ đúng hạn.'),
      ctx(undefined, { entities: ['Sky Garden | skygarden.example | SG Tower'] }));
    expect(s!.payload).toMatchObject({ entity: 'sky-garden' });
    expect(pack.evaluation!.entities({ entities: ['Sky Garden'] }).map((e) => e.id)).toContain('sky-garden');
  });

  it('uses the AI answer when available and falls back to rules on bad output', async () => {
    let prompt = '';
    const ok = ctx((p) => { prompt = p; return { status: 'ok', cached: false, inputTokens: 1, outputTokens: 1, text: '',
      json: { relevant: true, entity: 'novaland', topics: ['legal', 'bogus'], sentiment: 'negative', kind: 'press', title: 'Novaland gỡ vướng pháp lý', summary: 'Tóm tắt. Gọi 0903123456.', facts: [], importance: 3 } }; });
    const [s] = await pack.classify(doc('Novaland và pháp lý Aqua City', 'Dự án bất động sản Aqua City của Novaland được tháo gỡ vướng mắc pháp lý.'), ok);
    expect(prompt).toContain('Dự án / Chủ đầu tư đang theo dõi');
    expect(s!.payload).toMatchObject({ entity: 'novaland', topics: ['legal'], method: 'llm', importance: 3 });
    expect(s!.payload!.summary).not.toMatch(/0903/);
    const bad = ctx(() => ({ status: 'ok', cached: false, inputTokens: 1, outputTokens: 1, text: '', json: { nope: 1 } }));
    const [r] = await pack.classify(doc('Novaland và pháp lý Aqua City', 'Dự án bất động sản Aqua City của Novaland được tháo gỡ vướng mắc pháp lý.'), bad);
    expect(r!.payload!.method).toBe('rules');
  });

  it('rejects manifests that reference unknown topics or contain unknown fields', () => {
    const base = JSON.parse(fs.readFileSync(new URL('../../packs/real-estate.json', import.meta.url), 'utf8'));
    expect(manifestSchema.safeParse({ ...base, market: { ...base.market, topics: ['nope'] } }).success).toBe(false);
    expect(manifestSchema.safeParse({ ...base, code: 'process.exit()' }).success).toBe(false);
    expect(manifestSchema.safeParse({ ...base, topics: [...base.topics, base.topics[0]] }).success).toBe(false);
  });
});
