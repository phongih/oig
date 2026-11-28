/**
 * Tenant administration: tenant-level pack config, bulk subscriptions,
 * bulk pause, suspend/reactivate. Real PostgreSQL.
 */
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const APP_URL = process.env.OIG_TEST_DATABASE_URL;
const ADMIN_URL = process.env.OIG_TEST_DATABASE_ADMIN_URL;
const ADMIN_TOKEN = 'test-admin-token-0123456789-abcdefghijklmnop';
const run = APP_URL && ADMIN_URL ? describe : describe.skip;

run('tenant administration (integration)', () => {
  let admin: pg.Client;
  let app: import('express').Express;
  let db: typeof import('../../src/lib/db.js');
  let tenant: { id: string; apiKey: string };
  const sources: string[] = [];
  let syncs = 0;
  const A = (r: request.Test) => r.set('authorization', `Bearer ${ADMIN_TOKEN}`);

  beforeAll(async () => {
    process.env.DATABASE_URL = APP_URL;
    const { migrate } = await import('../../src/cli/migrate.js');
    await migrate(ADMIN_URL!);
    admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query('TRUNCATE tenants, sources, evidence, documents, audit_log CASCADE');
    db = await import('../../src/lib/db.js');
    const { createApp } = await import('../../src/api/app.js');
    app = createApp({ adminToken: ADMIN_TOKEN, enqueueCollect: async () => 'j', syncSchedules: async () => { syncs++; } });
    const t = await A(request(app).post('/v1/admin/tenants')).send({ slug: 'sna', name: 'SNA' });
    tenant = { id: t.body.id, apiKey: t.body.apiKey };
    for (let i = 0; i < 3; i++) {
      const s = await A(request(app).post('/v1/admin/sources')).send({ kind: 'rss', name: `Feed ${i}`, url: `https://feed${i}.example/rss` });
      sources.push(s.body.id);
    }
  });

  afterAll(async () => {
    await admin?.end();
    await db?.closeDb();
  });

  it('bulk-adds sources to a tenant + pack in one call, idempotently', async () => {
    const before = syncs;
    const r = await A(request(app).post(`/v1/admin/tenants/${tenant.id}/subscriptions/bulk`)).send({ action: 'add', sourceIds: sources, packId: 'education' });
    expect(r.body.changed).toBe(3);
    expect(syncs).toBe(before + 1);
    expect((await A(request(app).post(`/v1/admin/tenants/${tenant.id}/subscriptions/bulk`)).send({ action: 'add', sourceIds: sources, packId: 'education' })).body.changed).toBe(3);
    const d = await A(request(app).get(`/v1/admin/tenants/${tenant.id}`));
    expect(d.body.subscriptions).toHaveLength(3);
    expect(d.body.keys).toHaveLength(1);
    expect(d.body.keys[0]).not.toHaveProperty('key_hash');
    expect((await A(request(app).post(`/v1/admin/tenants/${tenant.id}/subscriptions/bulk`)).send({ action: 'add', sourceIds: [...sources, '00000000-0000-4000-8000-000000000000'], packId: 'education' })).status).toBe(404);
  });

  it('tenant-level pack config applies to every subscription; a subscription override wins', async () => {
    const bad = await A(request(app).put(`/v1/admin/tenants/${tenant.id}/packs/education`)).send({ config: { schools: [' | x'] } });
    expect(bad.status).toBe(400);
    const ok = await A(request(app).put(`/v1/admin/tenants/${tenant.id}/packs/education`)).send({ config: { schools: ['SSIS | ssis.edu.vn'] } });
    expect(ok.status).toBe(200);
    await A(request(app).post(`/v1/admin/tenants/${tenant.id}/subscriptions`)).send({ sourceId: sources[2], packId: 'education', packConfig: { schools: ['VAS | vas.edu.vn'] } });

    const eff = async (sid: string) => (await db.db().query('SELECT pack_config FROM oig_source_subscribers($1)', [sid])).rows[0].pack_config;
    expect(await eff(sources[0]!)).toEqual({ schools: ['SSIS | ssis.edu.vn'] });
    expect(await eff(sources[2]!)).toEqual({ schools: ['VAS | vas.edu.vn'] });

    const c = await A(request(app).post(`/v1/admin/tenants/${tenant.id}/subscriptions/bulk`)).send({ action: 'clear_override', sourceIds: [sources[2]], packId: 'education' });
    expect(c.body.changed).toBe(1);
    expect(await eff(sources[2]!)).toEqual({ schools: ['SSIS | ssis.edu.vn'] });

    const d = await A(request(app).get(`/v1/admin/tenants/${tenant.id}`));
    expect(d.body.packs).toEqual([expect.objectContaining({ pack_id: 'education', config: { schools: ['SSIS | ssis.edu.vn'] } })]);
  });

  it('suspending a tenant disables its keys and its collection, keeps its data; reactivating restores both', async () => {
    await admin.query(`INSERT INTO signals (tenant_id, pack_id, pack_version, type, signal_key, label) VALUES ($1,'education','1','school_update','k','kept')`, [tenant.id]);
    expect((await request(app).get('/v1/me').set('authorization', `Bearer ${tenant.apiKey}`)).status).toBe(200);
    const active = async () => (await db.db().query('SELECT count(*)::int AS n FROM oig_active_sources()')).rows[0].n;
    expect(await active()).toBe(3);

    const s = await A(request(app).patch(`/v1/admin/tenants/${tenant.id}`)).send({ status: 'suspended' });
    expect(s.body.status).toBe('suspended');
    expect((await request(app).get('/v1/me').set('authorization', `Bearer ${tenant.apiKey}`)).status).toBe(401);
    expect(await active()).toBe(0);
    expect((await db.db().query('SELECT count(*)::int AS n FROM oig_source_subscribers($1)', [sources[0]])).rows[0].n).toBe(0);
    expect((await admin.query('SELECT count(*)::int AS n FROM signals WHERE tenant_id = $1', [tenant.id])).rows[0].n).toBe(1);
    const list = await A(request(app).get('/v1/admin/tenants'));
    expect(list.body.data[0].status).toBe('suspended');

    await A(request(app).patch(`/v1/admin/tenants/${tenant.id}`)).send({ status: 'active' }).expect(200);
    expect((await request(app).get('/v1/me').set('authorization', `Bearer ${tenant.apiKey}`)).status).toBe(200);
    expect(await active()).toBe(3);
    const audit = await admin.query(`SELECT action FROM audit_log WHERE tenant_id = $1 AND action LIKE 'tenant.%' ORDER BY id`, [tenant.id]);
    expect(audit.rows.map((r) => r.action)).toEqual(expect.arrayContaining(['tenant.suspend', 'tenant.reactivate']));
  });

  it('bulk-pauses sources and bulk-removes subscriptions', async () => {
    const p = await A(request(app).post('/v1/admin/sources/bulk')).send({ sourceIds: sources.slice(0, 2), enabled: false });
    expect(p.body.changed).toBe(2);
    expect((await db.db().query('SELECT count(*)::int AS n FROM oig_active_sources()')).rows[0].n).toBe(1);
    const r = await A(request(app).post(`/v1/admin/tenants/${tenant.id}/subscriptions/bulk`)).send({ action: 'remove', sourceIds: sources, packId: 'education' });
    expect(r.body.changed).toBe(3);
    expect((await A(request(app).get(`/v1/admin/tenants/${tenant.id}`))).body.subscriptions).toEqual([]);
  });

  it('assigns sectors in bulk, reusing the existing spelling and grouping the overview', async () => {
    const a = await A(request(app).post('/v1/admin/sources/bulk')).send({ sourceIds: sources.slice(0, 2), sector: '  Bất   động sản ' });
    expect(a.status).toBe(200);
    expect(a.body).toMatchObject({ changed: 2, sector: 'Bất động sản' });
    const b = await A(request(app).post('/v1/admin/sources/bulk')).send({ sourceIds: [sources[2]], sector: 'bất động sản' });
    expect(b.body.sector).toBe('Bất động sản');
    const list = (await A(request(app).get('/v1/admin/sources'))).body.data.filter((s: any) => sources.includes(s.id));
    expect(new Set(list.map((s: any) => s.sector))).toEqual(new Set(['Bất động sản']));

    const p = await A(request(app).patch(`/v1/admin/sources/${sources[0]}`)).send({ sector: 'Ngoại ngữ' });
    expect(p.body.sector).toBe('Ngoại ngữ');
    const c = await A(request(app).patch(`/v1/admin/sources/${sources[0]}`)).send({ sector: '' });
    expect(c.body.sector).toBeNull();
    expect((await A(request(app).post('/v1/admin/sources/bulk')).send({ sourceIds: [sources[0]] })).status).toBe(400);
    expect((await A(request(app).post('/v1/admin/sources/bulk')).send({ sourceIds: [sources[0]], sector: 'x'.repeat(61) })).status).toBe(400);
  });

  it('imports sources from CSV: dry run first, then create + attach; exports them back', async () => {
    const csv = 'name,url,sector\nFeed 0 again,https://feed0.example/rss,\nNew A,https://new-a.example/rss,Bất động sản\nBad,ftp://x.example,\nNew A dup,https://new-a.example/rss,\nPage B,https://b.example/tuition,';
    const dry = await A(request(app).post('/v1/admin/sources/import')).send({ text: csv, defaultSector: 'Giáo dục' });
    expect(dry.status).toBe(200);
    expect(dry.body.rows.map((r: any) => r.status)).toEqual(['exists', 'new', 'invalid', 'duplicate', 'new']);
    expect(dry.body.rows[4].draft).toMatchObject({ kind: 'http', sector: 'Giáo dục' });
    expect((await db.db().query("SELECT count(*)::int AS n FROM sources WHERE url LIKE 'https://new-a%'")).rows[0].n).toBe(0);

    const go = await A(request(app).post('/v1/admin/sources/import')).send({
      text: csv, defaultSector: 'Giáo dục', dryRun: false, rows: [0, 1, 4], attach: { tenantId: tenant.id, packId: 'education' } });
    expect(go.body).toMatchObject({ created: 2, attached: 3 });
    const again = await A(request(app).post('/v1/admin/sources/import')).send({ text: csv });
    expect(again.body.counts).toMatchObject({ new: 0, exists: 3 });

    const ex = await A(request(app).get('/v1/admin/sources/export'));
    expect(ex.body.format).toBe('oig.sources/v1');
    const round = await A(request(app).post('/v1/admin/sources/import')).send({ text: JSON.stringify(ex.body) });
    expect(round.body.counts.new).toBe(0);
    expect(round.body.counts.invalid).toBe(0);
  });
});

