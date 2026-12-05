/** Organization directory: import, search by place/type, tenant isolation, scopes. Real PostgreSQL. */
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const APP_URL = process.env.OIG_TEST_DATABASE_URL;
const ADMIN_URL = process.env.OIG_TEST_DATABASE_ADMIN_URL;
const ADMIN_TOKEN = 'test-admin-token-0123456789-abcdefghijklmnop';
const run = APP_URL && ADMIN_URL ? describe : describe.skip;

run('organizations (integration)', () => {
  let admin: pg.Client;
  let app: import('express').Express;
  let db: typeof import('../../src/lib/db.js');
  let a: { id: string; apiKey: string };
  let b: { id: string; apiKey: string };
  const A = (r: request.Test) => r.set('authorization', `Bearer ${ADMIN_TOKEN}`);
  const as = (t: { apiKey: string }, r: request.Test) => r.set('authorization', `Bearer ${t.apiKey}`);

  const items = [
    { name: 'Trường Quốc tế Singapore (SSIS)', kind: 'school', subtype: 'international', province: 'TP.HCM', district: 'Quận 7', lat: 10.7296, lng: 106.7210, tags: ['IB', 'Cambridge'], entityKey: 'ssis', source: 'csv', sourceRef: 'ssis' },
    { name: 'Trường Mầm non Hoa Mai', kind: 'kindergarten', province: 'Hồ Chí Minh', district: 'Q7', lat: 10.7400, lng: 106.7100, source: 'csv', sourceRef: 'hoamai' },
    { name: 'Trường Quốc tế Hà Nội', kind: 'school', subtype: 'international', province: 'Hà Nội', district: 'Cầu Giấy', lat: 21.0285, lng: 105.8000, source: 'csv', sourceRef: 'hn1' },
    { name: 'Khu đô thị Sala', kind: 'real_estate', subtype: 'township', province: 'Sài Gòn', district: 'Thủ Đức', source: 'csv', sourceRef: 'sala' },
  ];

  beforeAll(async () => {
    process.env.DATABASE_URL = APP_URL;
    const { migrate } = await import('../../src/cli/migrate.js');
    await migrate(ADMIN_URL!);
    admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query('TRUNCATE tenants, sources, evidence, documents, audit_log CASCADE');
    db = await import('../../src/lib/db.js');
    const { createApp } = await import('../../src/api/app.js');
    app = createApp({ adminToken: ADMIN_TOKEN, enqueueCollect: async () => 'j', syncSchedules: async () => undefined });
    const ta = await A(request(app).post('/v1/admin/tenants')).send({ slug: 'eduos', name: 'EduOS' });
    a = { id: ta.body.id, apiKey: ta.body.apiKey };
    const tb = await A(request(app).post('/v1/admin/tenants')).send({ slug: 'ogc', name: 'OGC' });
    b = { id: tb.body.id, apiKey: tb.body.apiKey };
  });
  afterAll(async () => { await admin?.end(); await db?.closeDb(); });

  it('imports, reports bad rows by index, and is idempotent', async () => {
    const bad = { name: 'Liên hệ', attrs: { mail: 'x@y.vn' } };
    const r1 = await as(a, request(app).post('/v2/organizations/import')).send({ items: [...items, bad] });
    expect(r1.status).toBe(200);
    expect(r1.body).toMatchObject({ inserted: 4, updated: 0, rejected: 1 });
    expect(r1.body.errors[0].index).toBe(4);
    const r2 = await as(a, request(app).post('/v2/organizations/import')).send({ items });
    expect(r2.body).toMatchObject({ inserted: 0, updated: 4, rejected: 0 });
  });

  it('finds by type with accent-insensitive text', async () => {
    const r = await as(a, request(app).get('/v2/organizations')).query({ kind: 'school', q: 'quoc te' });
    expect(r.body.total).toBe(2);
    expect((await as(a, request(app).get('/v2/organizations')).query({ kind: 'school,kindergarten' })).body.total).toBe(3);
    expect((await as(a, request(app).get('/v2/organizations')).query({ tag: 'ib' })).body.total).toBe(1);
  });

  it('treats province / district spellings as one place', async () => {
    const q = (o: object) => as(a, request(app).get('/v2/organizations')).query(o).then((x) => x.body.data.map((d: any) => d.name).sort());
    expect(await q({ province: 'Ho Chi Minh', district: '7' })).toHaveLength(2);
    expect(await q({ province: 'Thành phố Hồ Chí Minh' })).toHaveLength(3);
    expect(await q({ province: 'tphcm', district: 'Quận 7', kind: 'kindergarten' })).toEqual(['Trường Mầm non Hoa Mai']);
    expect(await q({ province: 'Hanoi' })).toHaveLength(0);
  });

  it('searches by radius, nearest first, with distance', async () => {
    const r = await as(a, request(app).get('/v2/organizations')).query({ near: '10.7296,106.7210', radiusKm: 5 });
    expect(r.body.data.map((d: any) => d.name)).toEqual(['Trường Quốc tế Singapore (SSIS)', 'Trường Mầm non Hoa Mai']);
    expect(r.body.data[0].distanceKm).toBe(0);
    expect(r.body.data[1].distanceKm).toBeGreaterThan(1);
    const far = await as(a, request(app).get('/v2/organizations')).query({ near: '10.7296,106.7210', radiusKm: 500 });
    expect(far.body.total).toBe(2); // Hà Nội is ~1,150 km away
    expect((await as(a, request(app).get('/v2/organizations')).query({ near: '10.7296,106.7210', radiusKm: 0.5 })).body.total).toBe(1);
  });

  it('validates filters', async () => {
    expect((await as(a, request(app).get('/v2/organizations')).query({ sort: 'distance' })).status).toBe(400);
    expect((await as(a, request(app).get('/v2/organizations')).query({ bogus: 1 })).status).toBe(400);
  });

  it('detail links signals through entityKey; delete works', async () => {
    const list = await as(a, request(app).get('/v2/organizations')).query({ entity: 'ssis' });
    const id = list.body.data[0].id;
    const d = await as(a, request(app).get(`/v2/organizations/${id}`));
    expect(d.status).toBe(200);
    expect(d.body.signals).toMatchObject({ count: 0 });
    expect((await as(a, request(app).delete(`/v2/organizations/${id}`))).status).toBe(204);
    expect((await as(a, request(app).get(`/v2/organizations/${id}`))).status).toBe(404);
  });

  it('isolates tenants', async () => {
    expect((await as(b, request(app).get('/v2/organizations'))).body.total).toBe(0);
    const id = (await as(a, request(app).get('/v2/organizations')).query({ limit: 1 })).body.data[0].id;
    expect((await as(b, request(app).get(`/v2/organizations/${id}`))).status).toBe(404);
    expect((await as(b, request(app).delete(`/v2/organizations/${id}`))).status).toBe(404);
  });

  it('enforces scopes and the console route', async () => {
    const k = await A(request(app).post(`/v1/admin/tenants/${a.id}/api-keys`)).send({ label: 'ro', scopes: ['signals:read'] });
    expect(k.status).toBe(201);
    const ro = { apiKey: k.body.apiKey };
    expect((await as(ro, request(app).get('/v2/organizations'))).status).toBe(403);
    expect((await as(a, request(app).get('/v1/organizations'))).status).toBe(200);
    expect((await as(ro, request(app).post('/v2/organizations/import')).send({ items })).status).toBe(403);
  });

  it('admin console reads a chosen tenant through /v1/admin, tenant key cannot', async () => {
    await as(a, request(app).post('/v2/organizations/import')).send({ items: [items[1]] });
    const r = await A(request(app).get(`/v1/admin/tenants/${a.id}/organizations`)).query({ province: 'tphcm', kind: 'kindergarten' });
    expect(r.status).toBe(200);
    expect(r.body.total).toBe(1);
    expect((await A(request(app).get(`/v1/admin/tenants/${b.id}/organizations`))).body.total).toBe(0);
    expect((await request(app).get(`/v1/admin/tenants/${a.id}/organizations`)).status).toBe(401);
    expect((await as(a, request(app).get(`/v1/admin/tenants/${a.id}/organizations`))).status).toBe(401);
  });

  it('is described in OpenAPI', async () => {
    const r = await request(app).get('/v2/openapi.json');
    expect(Object.keys(r.body.paths)).toContain('/organizations');
  });
});
