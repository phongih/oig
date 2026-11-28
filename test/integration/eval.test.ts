import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFakeProvider } from '../../src/core/llm/providers/fake.js';

const APP_URL = process.env.OIG_TEST_DATABASE_URL;
const ADMIN_URL = process.env.OIG_TEST_DATABASE_ADMIN_URL;
const ADMIN_TOKEN = 'test-admin-token-0123456789-abcdefghijklmnop';
const run = APP_URL && ADMIN_URL ? describe : describe.skip;

run('evaluation sets (integration)', () => {
  let admin: pg.Client;
  let db: typeof import('../../src/lib/db.js');
  let app: import('express').Express;
  let appNoAi: import('express').Express;
  let tenantId: string;
  let setId: string;
  const fake = createFakeProvider((req) => JSON.stringify({
    relevant: true, school: req.prompt.includes('SSIS') ? 'ssis' : 'market', topics: ['tuition'], sentiment: 'neutral',
    kind: 'press', title: 'Học phí', summary: 'Tóm tắt.', facts: [], importance: 2,
  }));
  const A = (r: request.Test) => r.set('authorization', `Bearer ${ADMIN_TOKEN}`);

  beforeAll(async () => {
    process.env.DATABASE_URL = APP_URL;
    const { migrate } = await import('../../src/cli/migrate.js');
    await migrate(ADMIN_URL!);
    admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query('TRUNCATE tenants, sources, evidence, documents, audit_log, eval_sets, eval_llm_cache CASCADE');
    db = await import('../../src/lib/db.js');
    const { createApp } = await import('../../src/api/app.js');
    const base = { adminToken: ADMIN_TOKEN, enqueueCollect: async () => 'j', awaitEvalRuns: true };
    app = createApp({ ...base, evalLlm: fake });
    appNoAi = createApp(base);

    tenantId = (await A(request(app).post('/v1/admin/tenants')).send({ slug: 'sna', name: 'SNA' })).body.id;
    await A(request(app).put(`/v1/admin/tenants/${tenantId}/packs/education`))
      .send({ config: { schools: ['SSIS | ssis.edu.vn | Nam Sài Gòn', 'AIS | aisvietnam.com | Trường Úc'] } });
    const src = (await A(request(app).post('/v1/admin/sources')).send({ kind: 'rss', name: 'Báo GD', url: 'https://news.example/rss', sector: 'Giáo dục' })).body.id;
    const other = (await A(request(app).post('/v1/admin/sources')).send({ kind: 'rss', name: 'Báo BĐS', url: 'https://bds.example/rss', sector: 'Bất động sản' })).body.id;
    for (const [sid, title, body] of [
      [src, 'SSIS tăng học phí 2027', 'Trường SSIS thông báo học phí năm học 2027 tăng 5%, hạn giữ chỗ 15/3.'],
      [src, 'Sân bóng mới', 'Một bài về thể thao không liên quan tới trường nào.'],
      [other, 'Giá căn hộ quận 7', 'Giá căn hộ tăng.'],
    ]) {
      const ev = await admin.query(
        `INSERT INTO evidence (source_id, url, final_url, http_status, adapter, adapter_version, policy_decision)
         VALUES ($1,'https://x.example','https://x.example',200,'rss','1','{}') RETURNING id`, [sid]);
      await admin.query(
        `INSERT INTO documents (source_id, first_evidence_id, last_evidence_id, dedup_key, title, body_text, content_hash)
         VALUES ($1,$2,$2,$3,$3,$4,$3)`, [sid, ev.rows[0].id, title, body]);
    }
  });

  afterAll(async () => {
    await admin?.end();
    await db?.closeDb();
  });

  it('creates a set with the tenant pack config frozen in, and samples by sector', async () => {
    const s = await A(request(app).post('/v1/admin/eval/sets')).send({ packId: 'education', name: 'GD tháng 11', fromTenantId: tenantId });
    expect(s.status).toBe(201);
    expect(s.body.config.schools).toHaveLength(2);
    setId = s.body.id;
    expect((await A(request(app).post('/v1/admin/eval/sets')).send({ packId: 'referral', name: 'x' })).status).toBe(400);

    expect((await A(request(app).post(`/v1/admin/eval/sets/${setId}/sample`)).send({ sector: 'giáo dục' })).body.added).toBe(2);
    expect((await A(request(app).post(`/v1/admin/eval/sets/${setId}/sample`)).send({ sector: 'giáo dục' })).body.added).toBe(0);
    const m = await A(request(app).post(`/v1/admin/eval/sets/${setId}/items`)).send({ body: 'Phụ huynh hỏi về học bổng của trường Úc', sourceName: 'Nhóm phụ huynh' });
    expect(m.status).toBe(201);

    const d = await A(request(app).get(`/v1/admin/eval/sets/${setId}`));
    expect(d.body.items).toHaveLength(3);
    expect(d.body.schema.entities.map((e: any) => e.id)).toEqual(['ssis', 'ais', 'market']);
  });

  it('labels items and scores a rules-only run', async () => {
    const items = (await A(request(app).get(`/v1/admin/eval/sets/${setId}`))).body.items as any[];
    const byTitle = (t: string | null) => items.find((i) => i.title === t)!;
    const put = (id: string, label: object) => A(request(app).put(`/v1/admin/eval/items/${id}/label`)).send(label);
    expect((await put(byTitle('SSIS tăng học phí 2027').id, { relevant: true, entity: 'ssis', topics: ['tuition', 'admissions'], sentiment: 'neutral', event: ' hp-2027 ' })).body.label.event).toBe('hp-2027');
    const nr = await put(byTitle('Sân bóng mới').id, { relevant: false, entity: 'ssis', topics: ['tuition'] });
    expect(nr.body.label).toMatchObject({ relevant: false, entity: null, topics: [] });
    await put(byTitle(null).id, { relevant: true, entity: 'ais', topics: ['scholarship'], sentiment: 'neutral' });
    expect((await put(byTitle(null).id, { relevant: true, bogus: 1 })).status).toBe(400);

    const r = await A(request(app).post(`/v1/admin/eval/sets/${setId}/runs`)).send({ mode: 'rules', note: 'baseline' });
    expect(r.status).toBe(202);
    const done = (await A(request(app).get(`/v1/admin/eval/runs/${r.body.id}`))).body;
    expect(done.status).toBe('done');
    expect(done.metrics.labelled).toBe(3);
    expect(done.metrics.relevance.fp).toBe(0);
    expect(done.predictions[byTitle('SSIS tăng học phí 2027').id]).toMatchObject({ relevant: true, entity: 'ssis', method: 'rules' });
    expect(done.tokens).toBe(0);
  });

  it('AI runs are cached by prompt and not charged to the tenant', async () => {
    expect((await A(request(appNoAi).post(`/v1/admin/eval/sets/${setId}/runs`)).send({ mode: 'llm' })).status).toBe(400);
    const first = (await A(request(app).get(`/v1/admin/eval/runs/${(await A(request(app).post(`/v1/admin/eval/sets/${setId}/runs`)).send({ mode: 'llm' })).body.id}`))).body;
    expect(first.status).toBe('done');
    expect(first.tokens).toBeGreaterThan(0);
    expect(first.metrics.llm.calls).toBeGreaterThan(0);
    const calls = fake.calls;
    const second = (await A(request(app).get(`/v1/admin/eval/runs/${(await A(request(app).post(`/v1/admin/eval/sets/${setId}/runs`)).send({ mode: 'llm' })).body.id}`))).body;
    expect(fake.calls).toBe(calls);
    expect(second.tokens).toBe(0);
    expect(second.metrics.relevance).toEqual(first.metrics.relevance);
    const used = await admin.query('SELECT count(*)::int AS n FROM llm_calls');
    expect(used.rows[0].n).toBe(0);
  });

  it('exports the set as JSON Lines', async () => {
    const e = await A(request(app).get(`/v1/admin/eval/sets/${setId}/export`));
    const lines = e.text.trim().split('\n');
    expect(lines).toHaveLength(4);
    expect(JSON.parse(lines[0]!).set.id).toBe(setId);
  });
});
