/**
 * End-to-end against real PostgreSQL. Requires:
 *   OIG_TEST_DATABASE_URL        app role (no BYPASSRLS)
 *   OIG_TEST_DATABASE_ADMIN_URL  owner role (migrations + truncation)
 * Skipped when not set.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const APP_URL = process.env.OIG_TEST_DATABASE_URL;
const ADMIN_URL = process.env.OIG_TEST_DATABASE_ADMIN_URL;
const ADMIN_TOKEN = 'test-admin-token-0123456789-abcdefghijklmnop';

const run = APP_URL && ADMIN_URL ? describe : describe.skip;

let feedVersion = 1;
const feed = () => `<?xml version="1.0"?><rss version="2.0"><channel><title>Fixture</title>
<item><guid>post-1</guid><title>Free month</title><link>/p/1</link>
<description><![CDATA[<p>Use https://claude.ai/referral/AAAA1111 today</p>]]></description></item>
${feedVersion >= 2 ? `<item><guid>post-2</guid><title>Another</title><link>/p/2</link>
<description>Same link again https://www.claude.ai/referral/AAAA1111 and new https://claude.ai/referral/BBBB2222</description></item>` : ''}
</channel></rss>`;

run('OIG pipeline (integration)', () => {
  let server: Server;
  let base: string;
  let admin: pg.Client;
  let app: import('express').Express;
  let collectSource: typeof import('../../src/core/pipeline/collect.js').collectSource;
  let processDocument: typeof import('../../src/core/pipeline/process.js').processDocument;
  let rt: import('../../src/core/runtime.js').Runtime;
  let db: typeof import('../../src/lib/db.js');
  const enqueued: string[] = [];
  const tenants: Record<string, { id: string; apiKey: string }> = {};

  beforeAll(async () => {
    server = createServer((req, res) => {
      const u = req.url ?? '/';
      if (u === '/robots.txt') return res.writeHead(200, { 'content-type': 'text/plain' }).end('User-agent: *\nDisallow: /private\n');
      if (u === '/feed.xml' || u === '/private/feed.xml') return res.writeHead(200, { 'content-type': 'application/rss+xml' }).end(feed());
      if (u === '/hop') return res.writeHead(302, { location: '/feed.xml' }).end();
      if (u === '/offsite') return res.writeHead(302, { location: 'https://other.example/feed.xml' }).end();
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    process.env.DATABASE_URL = APP_URL;
    process.env.OIG_ALLOW_PRIVATE_NETWORKS = 'true';
    process.env.OIG_ADMIN_TOKEN = ADMIN_TOKEN;
    process.env.LOG_LEVEL = 'silent';

    const { migrate } = await import('../../src/cli/migrate.js');
    await migrate(ADMIN_URL!);
    admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query('TRUNCATE tenants, sources, evidence, documents, audit_log CASCADE');

    db = await import('../../src/lib/db.js');
    ({ collectSource } = await import('../../src/core/pipeline/collect.js'));
    ({ processDocument } = await import('../../src/core/pipeline/process.js'));
    const { createRuntime } = await import('../../src/core/runtime.js');
    const { createApp } = await import('../../src/api/app.js');
    rt = createRuntime({ acquire: async () => 0 });
    app = createApp({ adminToken: ADMIN_TOKEN, enqueueCollect: async (id) => { enqueued.push(id); return 'job-1'; } });
  });

  afterAll(async () => {
    await admin?.end();
    await db?.closeDb();
    server?.close();
  });

  const asAdmin = (r: request.Test) => r.set('authorization', `Bearer ${ADMIN_TOKEN}`);
  const as = (slug: string, r: request.Test) => r.set('authorization', `Bearer ${tenants[slug]!.apiKey}`);

  async function addSource(name: string, path: string) {
    const res = await asAdmin(request(app).post('/v1/admin/sources')).send({ kind: 'rss', name, url: `${base}${path}`, minIntervalMs: 1000 });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.id as string;
  }

  async function collectAndProcess(sourceId: string) {
    const out = await collectSource(rt, sourceId);
    if (out.status === 'collected') for (const id of out.newDocumentIds) await processDocument(id);
    return out;
  }

  it('rejects admin calls without the admin token and tenant calls without a key', async () => {
    expect((await request(app).post('/v1/admin/tenants').send({ slug: 'x', name: 'x' })).status).toBe(401);
    expect((await request(app).get('/v1/signals')).status).toBe(401);
    expect((await request(app).get('/v1/signals').set('authorization', 'Bearer oig_nope_nope')).status).toBe(401);
  });

  it('creates two tenants with one-time API keys', async () => {
    for (const slug of ['sna', 'ogc']) {
      const res = await asAdmin(request(app).post('/v1/admin/tenants')).send({ slug, name: slug.toUpperCase() });
      expect(res.status).toBe(201);
      expect(res.body.apiKey).toMatch(/^oig_[0-9a-f]{8}_/);
      tenants[slug] = { id: res.body.id, apiKey: res.body.apiKey };
    }
    const dup = await asAdmin(request(app).post('/v1/admin/tenants')).send({ slug: 'sna', name: 'again' });
    expect(dup.status).toBe(409);
    const me = await as('sna', request(app).get('/v1/me'));
    expect(me.body.tenant.slug).toBe('sna');
  });

  let feedSource: string;

  it('collects a feed with provenance and turns referral links into signals for the subscribed tenant only', async () => {
    feedSource = await addSource('Fixture feed', '/feed.xml');
    const sub = await asAdmin(request(app).post(`/v1/admin/tenants/${tenants.sna!.id}/subscriptions`)).send({ sourceId: feedSource, packId: 'referral' });
    expect(sub.status, JSON.stringify(sub.body)).toBe(201);

    const out = await collectAndProcess(feedSource);
    expect(out).toMatchObject({ status: 'collected', httpStatus: 200, items: 1, unchanged: false });

    const sna = await as('sna', request(app).get('/v1/signals'));
    expect(sna.body.data.map((s: any) => s.signal_key)).toEqual(['https://claude.ai/referral/AAAA1111']);
    const ogc = await as('ogc', request(app).get('/v1/signals'));
    expect(ogc.body.data).toEqual([]);

    const detail = await as('sna', request(app).get(`/v1/signals/${sna.body.data[0].id}`));
    expect(detail.status).toBe(200);
    const p = detail.body.provenance[0];
    expect(p.evidence_id).toBeTruthy();
    expect(p.content_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(p.policy_decision.decision).toBe('allow');
    expect(p.canonical_url).toBe(`${base}/p/1`);
    expect(p.context).toContain('claude.ai/referral/AAAA1111');
  });

  it('re-fetching unchanged content creates evidence but no new documents or signals', async () => {
    const out = await collectAndProcess(feedSource);
    expect(out).toMatchObject({ status: 'collected', items: 1, newDocumentIds: [], unchanged: true });
    const { rows } = await admin.query('SELECT seen_count FROM documents WHERE source_id = $1', [feedSource]);
    expect(rows).toEqual([{ seen_count: 2 }]);
    const ev = await admin.query('SELECT count(*)::int AS n, count(raw)::int AS with_raw FROM evidence WHERE source_id = $1', [feedSource]);
    expect(ev.rows[0]).toEqual({ n: 2, with_raw: 1 });
  });

  it('new content adds documents; a known link gains an occurrence, a new link becomes a new signal', async () => {
    feedVersion = 2;
    const out = await collectAndProcess(feedSource);
    expect(out).toMatchObject({ status: 'collected', items: 2 });
    if (out.status === 'collected') expect(out.newDocumentIds).toHaveLength(1);

    const res = await as('sna', request(app).get('/v1/signals'));
    const byKey = Object.fromEntries(res.body.data.map((s: any) => [s.signal_key, s]));
    expect(byKey['https://claude.ai/referral/AAAA1111'].occurrence_count).toBe(2);
    expect(byKey['https://claude.ai/referral/BBBB2222'].occurrence_count).toBe(1);
  });

  it('isolates tenants at the database level (RLS), not just in API code', async () => {
    const sna = await as('sna', request(app).get('/v1/signals'));
    const snaSignal = sna.body.data[0].id;
    expect((await as('ogc', request(app).get(`/v1/signals/${snaSignal}`))).status).toBe(404);
    expect((await as('ogc', request(app).patch(`/v1/signals/${snaSignal}`)).send({ status: 'verified' })).status).toBe(404);

    const appClient = new pg.Client({ connectionString: APP_URL });
    await appClient.connect();
    try {
      expect((await appClient.query('SELECT count(*)::int AS n FROM signals')).rows[0].n).toBe(0);
      await appClient.query('BEGIN');
      await appClient.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenants.ogc!.id]);
      expect((await appClient.query('SELECT count(*)::int AS n FROM signals')).rows[0].n).toBe(0);
      await expect(
        appClient.query(`INSERT INTO signals (tenant_id, pack_id, pack_version, type, signal_key, label) VALUES ($1,'referral','x','t','k','l')`, [tenants.sna!.id]),
      ).rejects.toThrow(/row-level security/);
      await appClient.query('ROLLBACK');
      await appClient.query('BEGIN');
      await appClient.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenants.sna!.id]);
      expect((await appClient.query('SELECT count(*)::int AS n FROM signals')).rows[0].n).toBe(2);
      await appClient.query('ROLLBACK');
    } finally {
      await appClient.end();
    }
  });

  it('records verification status changes with an audit trail', async () => {
    const list = await as('sna', request(app).get('/v1/signals?status=unverified'));
    const id = list.body.data[0].id;
    const res = await as('sna', request(app).patch(`/v1/signals/${id}`)).send({ status: 'verified', note: 'checked manually' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'verified', status_note: 'checked manually' });
    expect((await as('sna', request(app).get('/v1/signals?status=verified'))).body.data).toHaveLength(1);
    const audit = await admin.query(`SELECT * FROM audit_log WHERE action = 'signal.status'`);
    expect(audit.rows[0]).toMatchObject({ tenant_id: tenants.sna!.id, target: id });
  });

  it('paginates with a keyset cursor', async () => {
    const p1 = await as('sna', request(app).get('/v1/signals?limit=1'));
    expect(p1.body.data).toHaveLength(1);
    const p2 = await as('sna', request(app).get(`/v1/signals?limit=1&cursor=${p1.body.nextCursor}`));
    expect(p2.body.data).toHaveLength(1);
    expect(p2.body.data[0].id).not.toBe(p1.body.data[0].id);
    expect(p2.body.nextCursor).toBeNull();
  });

  it('denies robots-disallowed paths, records the decision and stores no evidence', async () => {
    const src = await addSource('Private feed', '/private/feed.xml');
    const out = await collectSource(rt, src);
    expect(out).toMatchObject({ status: 'denied', rule: 'robots_txt' });
    const ev = await admin.query('SELECT count(*)::int AS n FROM evidence WHERE source_id = $1', [src]);
    expect(ev.rows[0].n).toBe(0);
    const audit = await admin.query(`SELECT decision, reason FROM audit_log WHERE action = 'fetch' AND target LIKE '%/private/feed.xml'`);
    expect(audit.rows[0]).toMatchObject({ decision: 'deny' });
  });

  it('follows same-host redirects but denies redirects to unregistered hosts', async () => {
    const hop = await addSource('Hop', '/hop');
    expect(await collectSource(rt, hop)).toMatchObject({ status: 'collected', httpStatus: 200 });
    const ev = await admin.query('SELECT url, final_url FROM evidence WHERE source_id = $1', [hop]);
    expect(ev.rows[0]).toEqual({ url: `${base}/hop`, final_url: `${base}/feed.xml` });

    const off = await addSource('Offsite', '/offsite');
    expect(await collectSource(rt, off)).toMatchObject({ status: 'denied', rule: 'source_allowlist' });
  });

  it('keeps evidence append-only', async () => {
    await expect(admin.query(`UPDATE evidence SET http_status = 500`)).rejects.toThrow(/append-only/);
    await expect(admin.query(`DELETE FROM evidence`)).rejects.toThrow(/append-only/);
  });

  it('validates admin input and enqueues manual collection', async () => {
    expect((await asAdmin(request(app).post('/v1/admin/sources')).send({ kind: 'browser', name: 'b', url: 'https://x.example/' })).status).toBe(400);
    expect((await asAdmin(request(app).post('/v1/admin/sources')).send({ kind: 'rss', name: 'f', url: 'ftp://x.example/' })).status).toBe(400);
    expect((await asAdmin(request(app).post(`/v1/admin/tenants/${tenants.sna!.id}/subscriptions`)).send({ sourceId: feedSource, packId: 'referral', packConfig: { patterns: ['('] } })).status).toBe(400);
    const res = await asAdmin(request(app).post(`/v1/admin/sources/${feedSource}/collect`));
    expect(res.status).toBe(202);
    expect(enqueued).toEqual([feedSource]);
  });

  it('S2 acceptance: 100% of documents carry provenance to evidence from the same source', async () => {
    const { rows } = await admin.query(`
      SELECT count(*)::int AS total,
             count(*) FILTER (WHERE fe.id IS NULL OR le.id IS NULL
                              OR fe.source_id <> d.source_id OR le.source_id <> d.source_id)::int AS broken
        FROM documents d
        LEFT JOIN evidence fe ON fe.id = d.first_evidence_id
        LEFT JOIN evidence le ON le.id = d.last_evidence_id`);
    expect(rows[0].total).toBeGreaterThan(0);
    expect(rows[0].broken).toBe(0);
  });

  it('retention purges raw bodies past the window but keeps hash, URL and time', async () => {
    const { withSystem } = db;
    const { purgeExpiredRaw } = await import('../../src/core/store/evidence.js');
    const old = await admin.query(
      `INSERT INTO evidence (source_id, url, final_url, fetched_at, http_status, content_hash, byte_size, raw, adapter, adapter_version, policy_decision)
       VALUES ($1, 'https://x/old', 'https://x/old', now() - interval '200 days', 200, 'abc123', 3, '\\x616263', 'rss', '1.0.0', '{"decision":"allow"}')
       RETURNING id`, [feedSource]);
    const purged = await withSystem(purgeExpiredRaw);
    expect(purged).toBe(1);
    const { rows } = await admin.query('SELECT raw, raw_purged_at, content_hash, url FROM evidence WHERE id = $1', [old.rows[0].id]);
    expect(rows[0]).toMatchObject({ raw: null, content_hash: 'abc123', url: 'https://x/old' });
    expect(rows[0].raw_purged_at).toBeInstanceOf(Date);
    const recent = await admin.query('SELECT count(*)::int AS n FROM evidence WHERE source_id = $1 AND raw IS NOT NULL', [feedSource]);
    expect(recent.rows[0].n).toBeGreaterThan(0);
    expect(await withSystem(purgeExpiredRaw)).toBe(0);
  });

  it('revokes an API key by prefix; the key stops working immediately, other tenants unaffected', async () => {
    const extra = await asAdmin(request(app).post(`/v1/admin/tenants/${tenants.ogc!.id}/api-keys`)).send({ label: 'tmp' });
    const key: string = extra.body.apiKey;
    const prefix = key.split('_')[1]!;
    expect((await request(app).get('/v1/me').set('authorization', `Bearer ${key}`)).status).toBe(200);
    // Wrong tenant cannot revoke it (RLS).
    expect((await asAdmin(request(app).post(`/v1/admin/tenants/${tenants.sna!.id}/api-keys/${prefix}/revoke`))).status).toBe(404);
    const r = await asAdmin(request(app).post(`/v1/admin/tenants/${tenants.ogc!.id}/api-keys/${prefix}/revoke`));
    expect(r.status).toBe(200);
    expect((await request(app).get('/v1/me').set('authorization', `Bearer ${key}`)).status).toBe(401);
    expect((await as('ogc', request(app).get('/v1/me'))).status).toBe(200);
    expect((await asAdmin(request(app).post(`/v1/admin/tenants/${tenants.ogc!.id}/api-keys/${prefix}/revoke`))).status).toBe(404);
  });

  it('console endpoints: tenant stats and admin overviews (counts only across tenants)', async () => {
    const st = await as('sna', request(app).get('/v1/stats'));
    expect(st.status).toBe(200);
    expect(st.body.byStatus.verified + st.body.byStatus.unverified).toBe(2);
    expect(st.body.daily).toHaveLength(14);
    expect(st.body.daily.at(-1).n).toBe(2);
    expect(st.body.sources.n).toBe(1);
    expect((await as('ogc', request(app).get('/v1/stats'))).body.byStatus).toEqual({});

    const t = await asAdmin(request(app).get('/v1/admin/tenants'));
    const sna = t.body.data.find((x: any) => x.slug === 'sna');
    expect(sna).toMatchObject({ signals: '2', subscriptions: '1' });
    expect(Object.keys(sna)).not.toContain('apiKey');

    const s = await asAdmin(request(app).get('/v1/admin/sources'));
    const feed = s.body.data.find((x: any) => x.id === feedSource);
    expect(feed).toMatchObject({ last_http_status: 200, subscribers: '1', last_decision: 'allow' });
    const priv = s.body.data.find((x: any) => x.name === 'Private feed');
    expect(priv).toMatchObject({ last_decision: 'deny' });
    expect(priv.last_reason).toMatch(/robots/);

    const off = await asAdmin(request(app).patch(`/v1/admin/sources/${feedSource}`)).send({ enabled: false });
    expect(off.body.enabled).toBe(false);
    await asAdmin(request(app).patch(`/v1/admin/sources/${feedSource}`)).send({ enabled: true }).expect(200);
    expect((await request(app).get('/v1/admin/tenants')).status).toBe(401);
  });
});
