import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WebhookSender } from '../../src/core/webhooks/deliver.js';

const APP_URL = process.env.OIG_TEST_DATABASE_URL;
const ADMIN_URL = process.env.OIG_TEST_DATABASE_ADMIN_URL;
const ADMIN_TOKEN = 'test-admin-token-0123456789-abcdefghijklmnop';
const run = APP_URL && ADMIN_URL ? describe : describe.skip;

run('webhooks and change feed (integration)', () => {
  let admin: pg.Client;
  let db: typeof import('../../src/lib/db.js');
  let wh: typeof import('../../src/core/webhooks/deliver.js');
  let app: import('express').Express;
  let tenantId: string;
  let otherTenant: string;
  let key: string;          // signals:read + signals:write + webhooks:manage
  let readOnlyKey: string;
  const A = (r: request.Test) => r.set('authorization', `Bearer ${ADMIN_TOKEN}`);
  const T = (r: request.Test, k = key) => r.set('authorization', `Bearer ${k}`);
  const sent: { url: string; headers: Record<string, string>; body: string }[] = [];
  let reply: (url: string) => number | Error = () => 200;
  const send: WebhookSender = async (url, init) => {
    sent.push({ url, ...init });
    const r = reply(url);
    if (r instanceof Error) throw r;
    return { status: r };
  };
  const addSignal = (tid: string, keyName: string, opts: { pack?: string; score?: number } = {}) => admin.query(
    `INSERT INTO signals (tenant_id, pack_id, pack_version, type, signal_key, label, score, payload)
     VALUES ($1,$2,'1','entity_update',$3,$4,$5,'{"entity":"ssis"}') RETURNING id`,
    [tid, opts.pack ?? 'education', keyName, `Tin ${keyName}`, opts.score ?? 0.5]).then((r) => r.rows[0].id as string);
  /** Make every pending delivery due now, then run one dispatcher tick. */
  const tick = async () => { await admin.query(`UPDATE webhook_deliveries SET next_attempt_at = now() WHERE status = 'pending'`); return wh.dispatchDue(send); };

  beforeAll(async () => {
    process.env.DATABASE_URL = APP_URL;
    const { migrate } = await import('../../src/cli/migrate.js');
    await migrate(ADMIN_URL!);
    admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query('TRUNCATE tenants, sources, evidence, documents, audit_log CASCADE');
    db = await import('../../src/lib/db.js');
    wh = await import('../../src/core/webhooks/deliver.js');
    const { createApp } = await import('../../src/api/app.js');
    app = createApp({ adminToken: ADMIN_TOKEN, enqueueCollect: async () => 'j' });
    const t = await A(request(app).post('/v1/admin/tenants')).send({ slug: 'ogc', name: 'OGC' });
    tenantId = t.body.id;
    readOnlyKey = t.body.apiKey;
    key = (await A(request(app).post(`/v1/admin/tenants/${tenantId}/api-keys`)).send({ label: 'ogc', scopes: ['signals:read', 'signals:write', 'webhooks:manage'] })).body.apiKey;
    otherTenant = (await A(request(app).post('/v1/admin/tenants')).send({ slug: 'other', name: 'Other' })).body.id;
  });

  afterAll(async () => {
    await admin?.end();
    await db?.closeDb();
  });

  it('manages endpoints: scope required, https public only, secret shown once', async () => {
    expect((await T(request(app).get('/v1/webhooks'), readOnlyKey)).status).toBe(403);
    for (const url of ['http://ogc.example/hook', 'https://localhost/x', 'https://10.0.0.5/x', 'https://[::1]/x']) {
      expect((await T(request(app).post('/v1/webhooks')).send({ url })).status).toBe(400);
    }
    const c = await T(request(app).post('/v1/webhooks')).send({ url: 'https://app.ogc.example/hooks/oig', label: 'OGC' });
    expect(c.status).toBe(201);
    expect(c.body.secret).toMatch(/^whsec_/);
    expect(c.body.endpoint).toMatchObject({ events: ['signal.created', 'signal.status_changed'], enabled: true, secret_hint: c.body.secret.slice(-4) });
    const list = await T(request(app).get('/v1/webhooks'));
    expect(JSON.stringify(list.body)).not.toContain(c.body.secret);
    // Admins see and manage the same endpoints.
    expect((await A(request(app).get(`/v1/admin/tenants/${tenantId}/webhooks`))).body.data).toHaveLength(1);
    expect((await A(request(app).get(`/v1/admin/tenants/${otherTenant}/webhooks`))).body.data).toHaveLength(0);
  });

  it('a new signal is delivered once, signed, and verifiable by the receiver', async () => {
    const ep = (await T(request(app).get('/v1/webhooks'))).body.data[0];
    const secret = (await T(request(app).post(`/v1/webhooks/${ep.id}/rotate-secret`))).body.secret as string;
    const sid = await addSignal(tenantId, 's1');
    await addSignal(otherTenant, 'x1'); // another tenant's signal never reaches this endpoint
    expect(await tick()).toMatchObject({ delivered: 1 });
    expect(sent).toHaveLength(1);
    const msg = sent[0]!;
    expect(msg.url).toBe('https://app.ogc.example/hooks/oig');
    expect(msg.headers['oig-event']).toBe('signal.created');
    expect(wh.verifySignature(secret, msg.headers['oig-signature']!, msg.body)).toBe(true);
    expect(wh.verifySignature(secret, msg.headers['oig-signature']!, msg.body.replace('s1', 's2'))).toBe(false);
    expect(wh.verifySignature('whsec_wrong', msg.headers['oig-signature']!, msg.body)).toBe(false);
    const body = JSON.parse(msg.body);
    expect(body).toMatchObject({ event: 'signal.created', id: msg.headers['oig-delivery'], data: { signal: { id: sid, label: 'Tin s1', status: 'unverified', packId: 'education' } } });
    expect(await tick()).toMatchObject({ delivered: 0 });
  });

  it('status changes are pushed; filters by pack and score apply', async () => {
    const ep = (await T(request(app).get('/v1/webhooks'))).body.data[0];
    await T(request(app).patch(`/v1/webhooks/${ep.id}`)).send({ packIds: ['education'], minScore: 0.7 });
    sent.length = 0;
    await addSignal(tenantId, 'low', { score: 0.2 });
    await addSignal(tenantId, 'other-pack', { pack: 'referral', score: 0.9 });
    const hi = await addSignal(tenantId, 'high', { score: 0.9 });
    await tick();
    expect(sent.map((s) => JSON.parse(s.body).data.signal.label)).toEqual(['Tin high']);

    sent.length = 0;
    expect((await T(request(app).patch(`/v1/signals/${hi}`)).send({ status: 'verified', note: 'ok' })).status).toBe(200);
    await tick();
    expect(JSON.parse(sent[0]!.body)).toMatchObject({ event: 'signal.status_changed', data: { previousStatus: 'unverified', signal: { status: 'verified', statusNote: 'ok' } } });
  });

  it('retries with back-off, then fails; 410 switches the endpoint off', async () => {
    const ep = (await T(request(app).get('/v1/webhooks'))).body.data[0];
    await T(request(app).patch(`/v1/webhooks/${ep.id}`)).send({ packIds: null, minScore: null });
    reply = () => 500;
    await addSignal(tenantId, 'retry');
    expect(await tick()).toMatchObject({ retry: 1 });
    const d = (await admin.query(`SELECT attempts, status, http_status, next_attempt_at > now() + interval '50 seconds' AS later FROM webhook_deliveries WHERE payload->'signal'->>'label' = 'Tin retry'`)).rows[0];
    expect(d).toEqual({ attempts: 1, status: 'pending', http_status: 500, later: true });
    reply = () => new Error('connect ECONNREFUSED');
    for (let i = 0; i < wh.MAX_ATTEMPTS - 1; i++) await tick();
    expect((await admin.query(`SELECT attempts, status, error FROM webhook_deliveries WHERE payload->'signal'->>'label' = 'Tin retry'`)).rows[0])
      .toEqual({ attempts: wh.MAX_ATTEMPTS, status: 'failed', error: 'connect ECONNREFUSED' });

    // Redeliver after the receiver is fixed.
    reply = () => 200;
    const failed = (await T(request(app).get('/v1/webhooks/deliveries?status=failed'))).body.data[0];
    expect((await T(request(app).post(`/v1/webhooks/deliveries/${failed.id}/redeliver`))).status).toBe(202);
    expect(await tick()).toMatchObject({ delivered: 1 });

    reply = () => 410;
    await addSignal(tenantId, 'gone-1');
    await addSignal(tenantId, 'gone-2');
    await tick();
    const e = (await T(request(app).get('/v1/webhooks'))).body.data[0];
    expect(e).toMatchObject({ enabled: false, disabled_reason: expect.stringContaining('410') });
    expect((await admin.query(`SELECT count(*)::int AS n FROM webhook_deliveries WHERE status = 'pending'`)).rows[0].n).toBe(0);
    // Re-enabling clears the failure state; new signals flow again.
    reply = () => 200;
    expect((await T(request(app).patch(`/v1/webhooks/${e.id}`)).send({ enabled: true })).body.endpoint).toMatchObject({ enabled: true, consecutive_failures: 0, disabled_reason: null });
    expect((await T(request(app).post(`/v1/webhooks/${e.id}/test`))).status).toBe(202);
    sent.length = 0;
    await tick();
    expect(sent[0]!.headers['oig-event']).toBe('ping');
  });

  it('change feed returns every change once, in order, and resumes from a cursor', async () => {
    const all = await T(request(app).get('/v1/signals/changes?limit=500'));
    expect(all.status).toBe(200);
    const labels = all.body.data.map((s: any) => s.label);
    expect(labels).not.toContain('Tin x1');
    expect(new Set(labels).size).toBe(labels.length);
    const seqs = all.body.data.map((s: any) => s.change_seq);
    expect(seqs).toEqual([...seqs].sort((a: number, b: number) => a - b));
    const cursor = all.body.next;
    expect((await T(request(app).get(`/v1/signals/changes?after=${cursor}`))).body).toMatchObject({ data: [], next: cursor });
    const s = (await admin.query(`SELECT id FROM signals WHERE label = 'Tin s1'`)).rows[0].id;
    await T(request(app).patch(`/v1/signals/${s}`)).send({ status: 'rejected' });
    const after = (await T(request(app).get(`/v1/signals/changes?after=${cursor}`))).body;
    expect(after.data.map((x: any) => [x.label, x.status])).toEqual([['Tin s1', 'rejected']]);
    expect(after.next).toBeGreaterThan(cursor);
  });
});
