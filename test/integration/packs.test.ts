import fs from 'node:fs';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const APP_URL = process.env.OIG_TEST_DATABASE_URL;
const ADMIN_URL = process.env.OIG_TEST_DATABASE_ADMIN_URL;
const ADMIN_TOKEN = 'test-admin-token-0123456789-abcdefghijklmnop';
const run = APP_URL && ADMIN_URL ? describe : describe.skip;

run('declarative packs (integration)', () => {
  let admin: pg.Client;
  let db: typeof import('../../src/lib/db.js');
  let app: import('express').Express;
  let tenantId: string;
  const A = (r: request.Test) => r.set('authorization', `Bearer ${ADMIN_TOKEN}`);
  // Pinned to version 1.0.0 with one starter source, whatever the shipped file says.
  const shipped = JSON.parse(fs.readFileSync(new URL('../../packs/real-estate.json', import.meta.url), 'utf8'));
  const base = { ...shipped, version: '1.0.0', sources: shipped.sources.slice(0, 1) };
  const manifest = {
    ...base,
    sources: [...base.sources, { name: 'Bad', url: 'nope' }],
    evaluation: { items: [
      { title: 'Vinhomes mở bán', body: 'Vinhomes mở bán căn hộ, giá bán 60 triệu/m2.', label: { relevant: true, entity: 'vinhomes', topics: ['price', 'supply'], sentiment: 'neutral' } },
      { title: 'Bóng đá', body: 'Không liên quan.', label: { relevant: false, entity: 'vinhomes', topics: ['price'] } },
    ] },
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = APP_URL;
    const { migrate } = await import('../../src/cli/migrate.js');
    await migrate(ADMIN_URL!);
    admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query('TRUNCATE tenants, sources, evidence, documents, audit_log, eval_sets, pack_definitions CASCADE');
    db = await import('../../src/lib/db.js');
    const { createApp } = await import('../../src/api/app.js');
    app = createApp({ adminToken: ADMIN_TOKEN, enqueueCollect: async () => 'j', awaitEvalRuns: true });
    tenantId = (await A(request(app).post('/v1/admin/tenants')).send({ slug: 'acme', name: 'Acme' })).body.id;
  });

  afterAll(async () => {
    await admin?.end();
    await db?.closeDb();
  });

  it('previews, rejects bad files, and refuses built-in ids', async () => {
    expect((await A(request(app).post('/v1/admin/packs/import')).send({ text: '{"format":"x"}' })).status).toBe(400);
    const bad = await A(request(app).post('/v1/admin/packs/import')).send({ text: JSON.stringify({ ...manifest, topics: [] }) });
    expect(bad.status).toBe(422);
    expect(bad.body.issues[0].path).toBe('topics');
    expect((await A(request(app).post('/v1/admin/packs/import')).send({ text: JSON.stringify({ ...manifest, id: 'education' }) })).status).toBe(409);

    const dry = await A(request(app).post('/v1/admin/packs/import')).send({ text: JSON.stringify(manifest) });
    expect(dry.status).toBe(200);
    expect(dry.body.pack).toMatchObject({ id: 'real-estate', nextStatus: 'draft', evalItems: 2, current: null });
    expect(dry.body.sources.map((s: any) => s.status)).toEqual(['new', 'invalid']);
    expect((await admin.query('SELECT count(*)::int AS n FROM pack_definitions')).rows[0].n).toBe(0);
  });

  it('imports as draft: evaluable, not subscribable; activation makes it usable', async () => {
    const r = await A(request(app).post('/v1/admin/packs/import')).send({ text: JSON.stringify(manifest), dryRun: false });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ sourcesCreated: 1, pack: { status: 'draft' } });
    const src = (await A(request(app).get('/v1/admin/sources'))).body.data[0];
    expect(src.sector).toBe('Bất động sản');

    // Draft: not in the catalog, cannot be subscribed, but the bundled examples can be scored.
    expect((await A(request(app).get('/v1/admin/catalog'))).body.packs.map((p: any) => p.id)).not.toContain('real-estate');
    expect((await A(request(app).post(`/v1/admin/tenants/${tenantId}/subscriptions`)).send({ sourceId: src.id, packId: 'real-estate' })).status).toBe(400);
    const runR = await A(request(app).post(`/v1/admin/eval/sets/${r.body.evalSetId}/runs`)).send({ mode: 'rules' });
    const done = (await A(request(app).get(`/v1/admin/eval/runs/${runR.body.id}`))).body;
    expect(done.status).toBe('done');
    expect(done.metrics.relevance).toMatchObject({ tp: 1, fp: 0, fn: 0 });

    expect((await A(request(app).post('/v1/admin/packs/real-estate/status')).send({ status: 'active' })).status).toBe(200);
    const cat = (await A(request(app).get('/v1/admin/catalog'))).body.packs.find((p: any) => p.id === 'real-estate');
    expect(cat).toMatchObject({ name: 'Thị trường bất động sản' });
    expect(cat.configFields[0].name).toBe('entities');
    expect((await A(request(app).post(`/v1/admin/tenants/${tenantId}/subscriptions`)).send({ sourceId: src.id, packId: 'real-estate' })).status).toBe(201);
    const list = (await A(request(app).get('/v1/admin/packs'))).body.data;
    expect(list.find((p: any) => p.id === 'real-estate')).toMatchObject({ kind: 'declarative', status: 'active', tenants: 1 });
    expect(list.find((p: any) => p.id === 'education')).toMatchObject({ kind: 'builtin' });
  });

  it('upgrades need a higher version; an active pack goes back to draft unless keepActive', async () => {
    const same = await A(request(app).post('/v1/admin/packs/import')).send({ text: JSON.stringify(manifest), dryRun: false });
    expect(same.status).toBe(409);
    const v2 = { ...manifest, version: '1.1.0', evaluation: undefined };
    const keep = await A(request(app).post('/v1/admin/packs/import')).send({ text: JSON.stringify(v2), dryRun: false, keepActive: true });
    expect(keep.body.pack.status).toBe('active');
    const v3 = await A(request(app).post('/v1/admin/packs/import')).send({ text: JSON.stringify({ ...v2, version: '1.2.0' }), dryRun: false });
    expect(v3.body.pack.status).toBe('draft');
    const d = (await A(request(app).get('/v1/admin/packs/real-estate'))).body;
    expect(d.history.map((h: any) => h.version)).toEqual(['1.2.0', '1.1.0', '1.0.0']);
    const ex = await A(request(app).get('/v1/admin/packs/real-estate/export'));
    expect(ex.body).toMatchObject({ format: 'oig.pack/v1', version: '1.2.0' });
    expect((await A(request(app).get('/v1/admin/packs/education/export'))).status).toBe(404);
  });
});
