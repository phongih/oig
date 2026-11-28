import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { estimateMonthlyTokens } from '../../src/api/onboarding.js';

const APP_URL = process.env.OIG_TEST_DATABASE_URL;
const ADMIN_URL = process.env.OIG_TEST_DATABASE_ADMIN_URL;
const ADMIN_TOKEN = 'test-admin-token-0123456789-abcdefghijklmnop';
const run = APP_URL && ADMIN_URL ? describe : describe.skip;

describe('budget estimate', () => {
  it('scales with items per day and rounds up with headroom', () => {
    expect(estimateMonthlyTokens([])).toMatchObject({ itemsPerDay: 0, recommended: 0 });
    const e = estimateMonthlyTokens([5, 5]); // 10/day → 30 days × 10–30% × 2500
    expect(e).toMatchObject({ low: 75_000, high: 225_000, recommended: 300_000 });
  });
});

run('tenant onboarding (integration)', () => {
  let admin: pg.Client;
  let db: typeof import('../../src/lib/db.js');
  let app: import('express').Express;
  let syncs = 0;
  const ids: Record<string, string> = {};
  const A = (r: request.Test) => r.set('authorization', `Bearer ${ADMIN_TOKEN}`);

  beforeAll(async () => {
    process.env.DATABASE_URL = APP_URL;
    const { migrate } = await import('../../src/cli/migrate.js');
    await migrate(ADMIN_URL!);
    admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query('TRUNCATE tenants, sources, evidence, documents, audit_log, eval_sets, pack_definitions CASCADE');
    db = await import('../../src/lib/db.js');
    const { createApp } = await import('../../src/api/app.js');
    app = createApp({ adminToken: ADMIN_TOKEN, enqueueCollect: async () => 'j', syncSchedules: async () => { syncs++; } });
    for (const [k, body] of Object.entries({
      gd1: { kind: 'rss', name: 'Báo GD', url: 'https://gd1.example/rss', sector: 'Giáo dục' },
      gd2: { kind: 'rss', name: 'Báo GD 2', url: 'https://gd2.example/rss', sector: 'giáo dục' },
      bds: { kind: 'rss', name: 'Báo BĐS', url: 'https://bds.example/rss', sector: 'Bất động sản' },
    })) ids[k] = (await A(request(app).post('/v1/admin/sources')).send(body)).body.id;
    await A(request(app).post('/v1/admin/sources/bulk')).send({ sourceIds: [ids.gd2], enabled: false });
  });

  afterAll(async () => {
    await admin?.end();
    await db?.closeDb();
  });

  it('suggests same-sector sources and pre-selects only working ones', async () => {
    const s = (await A(request(app).get('/v1/admin/onboarding/suggest?packs=education,referral'))).body;
    const edu = s.packs.find((p: any) => p.id === 'education');
    expect(edu).toMatchObject({ sector: 'Giáo dục', usesLlm: true, listFields: ['schools'], defaultEntities: 0, evaluated: false });
    expect(edu.sources.map((x: any) => [x.name, x.suggested])).toEqual(expect.arrayContaining([['Báo GD', true], ['Báo GD 2', false]]));
    expect(edu.sources.some((x: any) => x.name === 'Báo BĐS')).toBe(false);
    expect(s.packs.find((p: any) => p.id === 'referral').usesLlm).toBe(false);
    const est = (await A(request(app).post('/v1/admin/onboarding/estimate')).send({ sourceIds: [ids.gd1], newSourceKinds: ['rss'] })).body;
    expect(est.itemsPerDay).toBe(10); // no history yet: 5/day per RSS source
  });

  it('creates tenant, key, pack config, new + existing sources and budget in one go', async () => {
    syncs = 0;
    const r = await A(request(app).post('/v1/admin/onboarding')).send({
      name: 'Trường ABC', slug: 'abc',
      packs: [{ packId: 'education', config: { schools: ['ABC | abc.edu.vn'] }, sourceIds: [ids.gd1] }],
      newSources: { text: 'tên,url\nTrang học phí ABC,https://abc.edu.vn/hoc-phi\nSai,nope', packId: 'education', defaultSector: 'Giáo dục' },
      llmMonthlyTokens: 300000,
    });
    expect(r.status).toBe(201);
    expect(r.body.apiKey).toMatch(/^oig_/);
    expect(r.body.summary).toMatchObject({ subscriptions: 2, sourcesCreated: 1, llmMonthlyTokens: 300000 });
    expect(syncs).toBe(1);
    // The key works and sees exactly the onboarded sources.
    const mine = await request(app).get('/v1/sources').set('authorization', `Bearer ${r.body.apiKey}`);
    expect(mine.body.data.map((s: any) => s.name).sort()).toEqual(['Báo GD', 'Trang học phí ABC']);

    const d = (await A(request(app).get(`/v1/admin/tenants/${r.body.id}`))).body;
    expect(d.packs[0].config.schools).toEqual(['ABC | abc.edu.vn']);
    const byId = Object.fromEntries(d.readiness.map((c: any) => [c.id, c.status]));
    // key: 'ok' because the key was just used above.
    expect(byId).toMatchObject({ status: 'ok', key: 'ok', sources: 'ok', config: 'ok', ai: 'ok', eval: 'warn', signals: 'todo' });
  });

  it('is all-or-nothing: a taken slug leaves no tenant and no new sources behind', async () => {
    const before = (await admin.query('SELECT count(*)::int AS n FROM sources')).rows[0].n;
    const r = await A(request(app).post('/v1/admin/onboarding')).send({
      name: 'Trùng', slug: 'abc', packs: [{ packId: 'education', sourceIds: [] }],
      newSources: { text: 'url\nhttps://another.example/feed', packId: 'education' },
    });
    expect(r.status).toBe(409);
    expect((await admin.query('SELECT count(*)::int AS n FROM sources')).rows[0].n).toBe(before);
    expect((await admin.query("SELECT count(*)::int AS n FROM tenants WHERE name = 'Trùng'")).rows[0].n).toBe(0);
  });

  it('rejects unknown or draft packs and bad config before writing', async () => {
    expect((await A(request(app).post('/v1/admin/onboarding')).send({ name: 'X', slug: 'x1', packs: [{ packId: 'nope' }] })).status).toBe(400);
    const bad = await A(request(app).post('/v1/admin/onboarding')).send({ name: 'X', slug: 'x2', packs: [{ packId: 'education', config: { schools: [' | x'] } }] });
    expect(bad.status).toBe(400);
    expect((await admin.query("SELECT count(*)::int AS n FROM tenants WHERE slug LIKE 'x%'")).rows[0].n).toBe(0);
  });

  it('readiness flags a tenant without sources or watch list', async () => {
    const r = await A(request(app).post('/v1/admin/onboarding')).send({ name: 'Trống', slug: 'empty', packs: [{ packId: 'education' }] });
    const c = (await A(request(app).get(`/v1/admin/tenants/${r.body.id}`))).body.readiness;
    expect(Object.fromEntries(c.map((x: any) => [x.id, x.status]))).toMatchObject({ sources: 'todo', signals: 'todo' });
    expect(c.find((x: any) => x.id === 'config')).toBeUndefined(); // no subscriptions yet: nothing to configure for
  });
});
