import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const APP_URL = process.env.OIG_TEST_DATABASE_URL;
const ADMIN_URL = process.env.OIG_TEST_DATABASE_ADMIN_URL;
const ADMIN_TOKEN = 'test-admin-token-0123456789-abcdefghijklmnop';
const run = APP_URL && ADMIN_URL ? describe : describe.skip;

run('tenant briefing and bulk verification (integration)', () => {
  let admin: pg.Client;
  let db: typeof import('../../src/lib/db.js');
  let app: import('express').Express;
  let tenant: { id: string; apiKey: string };
  let other: { id: string; apiKey: string };
  const ids: string[] = [];
  const K = (r: request.Test, key = tenant.apiKey) => r.set('authorization', `Bearer ${key}`);

  beforeAll(async () => {
    process.env.DATABASE_URL = APP_URL;
    const { migrate } = await import('../../src/cli/migrate.js');
    await migrate(ADMIN_URL!);
    admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query('TRUNCATE tenants, sources, evidence, documents, audit_log CASCADE');
    db = await import('../../src/lib/db.js');
    const { createApp } = await import('../../src/api/app.js');
    app = createApp({ adminToken: ADMIN_TOKEN, enqueueCollect: async () => 'j' });
    const mk = async (slug: string) => (await request(app).post('/v1/admin/tenants').set('authorization', `Bearer ${ADMIN_TOKEN}`).send({ slug, name: slug })).body;
    tenant = await mk('sna'); other = await mk('other');
    const sig = async (tid: string, key: string, payload: object, extra = '', score = 0.33) => {
      const r = await admin.query(
        `INSERT INTO signals (tenant_id, pack_id, pack_version, type, signal_key, label, score, payload, first_seen_at)
         VALUES ($1,'education','1.0.0','school_update',$2,$3,$4,$5, now() ${extra}) RETURNING id`,
        [tid, key, (payload as any).title, score, payload]);
      return r.rows[0].id as string;
    };
    ids.push(await sig(tenant.id, 'a', { school: 'ais', schoolName: 'AIS', topics: ['tuition'], sentiment: 'neutral', title: 'AIS tăng học phí', facts: [{ label: 'Mức mới', value: '630 triệu' }] }, '', 1));
    ids.push(await sig(tenant.id, 'b', { school: 'bis', schoolName: 'BIS HCMC', topics: ['tuition', 'scholarship'], sentiment: 'positive', title: 'BIS học phí và học bổng' }));
    ids.push(await sig(tenant.id, 'c', { school: 'ssis', schoolName: 'SSIS', topics: ['location'], sentiment: 'negative', title: 'Xe đưa đón trễ' }));
    ids.push(await sig(tenant.id, 'd', { school: 'market', schoolName: 'Thị trường chung', topics: ['tuition'], sentiment: 'neutral', title: 'Thị trường' }));
    await sig(tenant.id, 'old', { school: 'ais', schoolName: 'AIS', topics: ['tuition'], title: 'Cũ' }, "- interval '20 days'");
    await sig(other.id, 'x', { school: 'zzz', schoolName: 'Không được thấy', topics: ['tuition'], title: 'Tenant khác' });
  });

  afterAll(async () => {
    await admin?.end();
    await db?.closeDb();
  });

  it('summarises the week in one sentence, with facts marked', async () => {
    const b = (await K(request(app).get('/v1/briefing'))).body;
    const text = b.headline.map((s: any) => s.text).join('');
    expect(text).toBe('Tuần này có 4 signal mới, nhiều nhất về học phí (3 tin), ở AIS và BIS HCMC; 1 tin tiêu cực về SSIS.');
    expect(b.headline.filter((s: any) => s.mark).map((s: any) => s.text)).toEqual(['4 signal mới', 'học phí (3 tin)', '1 tin tiêu cực']);
    expect(b.counts).toMatchObject({ new: 4, pending: 5, negative: 1 });
  });

  it('orders the queue by importance, groups by organisation with the market last, and never shows other tenants', async () => {
    const b = (await K(request(app).get('/v1/briefing'))).body;
    expect(b.queue[0]).toMatchObject({ title: 'AIS tăng học phí', entity: 'AIS', topics: ['Học phí'], facts: [{ label: 'Mức mới', value: '630 triệu' }] });
    expect(b.entities.map((e: any) => e.name)).toEqual(['SSIS', 'AIS', 'BIS HCMC', 'Thị trường chung']);
    expect(b.entities.find((e: any) => e.name === 'SSIS')).toMatchObject({ negative: 1, topics: [{ id: 'location', label: 'Vị trí / Đi lại', n: 1 }] });
    expect(JSON.stringify(b)).not.toContain('Không được thấy');
    expect(b.health).toMatchObject({ sources: 0, aiBudget: 0, aiUsed: 0 });
  });

  it('says plainly when nothing happened', async () => {
    const b = (await K(request(app).get('/v1/briefing'), other.apiKey).query({ days: 1 })).body;
    expect(b.headline.map((s: any) => s.text).join('')).toBe('1 ngày qua có 1 signal mới.');
  });

  it('verifies many signals at once, only within the tenant, with audit', async () => {
    const r = await K(request(app).post('/v1/signals/bulk')).send({ ids: ids.slice(0, 2), status: 'verified', note: 'đã kiểm tra' });
    expect(r.body.changed).toBe(2);
    const foreign = (await admin.query(`SELECT id FROM signals WHERE tenant_id = $1`, [other.id])).rows[0].id;
    expect((await K(request(app).post('/v1/signals/bulk')).send({ ids: [foreign], status: 'rejected' })).body.changed).toBe(0);
    expect((await K(request(app).post('/v1/signals/bulk')).send({ ids: [], status: 'verified' })).status).toBe(400);
    const audit = await admin.query(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'signal.status' AND detail->>'bulk' = 'true'`);
    expect(audit.rows[0].n).toBe(2);
    expect((await K(request(app).get('/v1/briefing'))).body.counts.pending).toBe(3);
  });
});
