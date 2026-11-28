import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createDeclarativePack } from '../../src/packs/declarative/engine.js';
import { manifestSchema } from '../../src/packs/declarative/manifest.js';
import type { NormalizedDocument, PackContext } from '../../src/core/types.js';

const pack = createDeclarativePack(manifestSchema.parse(JSON.parse(fs.readFileSync(new URL('../../packs/learning-centers.json', import.meta.url), 'utf8'))));
const doc = (title: string, body: string, url = 'https://news.example/a'): NormalizedDocument => ({
  id: 'd1', sourceId: 's', canonicalUrl: url, title, bodyText: body, author: null, publishedAt: null,
  language: 'vi', nearDuplicateOf: null, firstSeenAt: new Date('2026-11-20'), metadata: {},
});
const ctx: PackContext = {
  tenantId: 't', config: {}, llm: { complete: async () => ({ status: 'skipped', reason: 'llm_disabled' }) },
  source: { id: 's', name: 'Báo', url: 'https://news.example/rss', category: 'web', kind: 'rss' },
};
const run = async (title: string, body: string, url?: string) => (await pack.classify(doc(title, body, url), ctx))[0]?.payload;

describe('learning-centers pack (Pack 03)', () => {
  it('attributes a chain and its move', async () => {
    expect(await run('VUS khai trương cơ sở mới tại Thủ Đức', 'Anh văn Hội Việt Mỹ VUS vừa khai trương cơ sở thứ 80, mở rộng hệ thống tại TP.HCM.'))
      .toMatchObject({ entity: 'vus', topics: expect.arrayContaining(['expansion']) });
    expect(await run('Ưu đãi học phí mùa hè', 'Giảm học phí 30% cho khoá học hè.', 'https://ila.edu.vn/tin-tuc/uu-dai'))
      .toMatchObject({ entity: 'ila', topics: expect.arrayContaining(['pricing']) });
    expect(await run('MindX tuyển giáo viên lập trình', 'MindX tuyển giáo viên dạy lập trình cho trẻ em tại Hà Nội, đào tạo giáo viên trước khi đứng lớp.'))
      .toMatchObject({ entity: 'mindx', topics: expect.arrayContaining(['teachers']) });
  });

  it('regulation and closures across the market go to the market entity', async () => {
    expect(await run('Siết quy định dạy thêm, học thêm', 'Theo Thông tư 29, trung tâm dạy thêm phải đăng ký kinh doanh; Sở Giáo dục tăng thanh tra các trung tâm không phép.'))
      .toMatchObject({ entity: 'market', topics: expect.arrayContaining(['regulation']), sentiment: expect.any(String) });
    expect(await run('Trung tâm tiếng Anh đóng cửa, phụ huynh đòi tiền', 'Một trung tâm tiếng Anh ở Hà Nội đột ngột đóng cửa, nợ lương giáo viên và không hoàn học phí.'))
      .toMatchObject({ entity: 'market', topics: expect.arrayContaining(['closure']) });
  });

  it('ignores unrelated "trung tâm" news', async () => {
    expect(await run('Khai trương trung tâm thương mại mới', 'Trung tâm thương mại mở cửa tại quận 7.')).toBeUndefined();
    expect(await run('Giá vàng hôm nay', 'Giá vàng tăng mạnh.')).toBeUndefined();
  });
});
