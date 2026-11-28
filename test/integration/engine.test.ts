/**
 * Source-administration engine: catalog, templates, discovery, dry run,
 * source detail/edit, subscriptions. Real PostgreSQL.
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

const FEED = `<?xml version="1.0"?><rss version="2.0"><channel><title>Tin tức trường</title>
<item><guid>n1</guid><title>Ngày hội tuyển sinh</title><link>/n1</link><pubDate>Fri, 27 Nov 2026 02:00:00 GMT</pubDate><description>Mời phụ huynh tham dự open day</description></item>
<item><guid>n2</guid><title>Học bổng 2027</title><link>/n2</link><pubDate>Thu, 26 Nov 2026 02:00:00 GMT</pubDate><description>Học bổng toàn phần</description></item>
</channel></rss>`;

run('source administration engine (integration)', () => {
  let server: Server;
  let base: string;
  let admin: pg.Client;
  let app: import('express').Express;
  let db: typeof import('../../src/lib/db.js');
  let syncCalls = 0;
  let tenantId: string;
  const hits: string[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      hits.push(req.url ?? '');
      const u = req.url ?? '/';
      if (u === '/robots.txt') return res.end('User-agent: *\nDisallow: /private\n');
      if (u === '/') return res.writeHead(200, { 'content-type': 'text/html' }).end(
        `<html><head><title>Trường</title><link rel="alternate" type="application/rss+xml" title="Tin" href="/feed.xml">
         <link rel="alternate" type="application/rss+xml" href="https://other.example/feed"></head><body>x</body></html>`);
      if (u === '/nofeed') return res.writeHead(200, { 'content-type': 'text/html' }).end('<html><body><main><h1>Học phí</h1><p>Lớp 1: 200.000.000</p></main></body></html>');
      if (u === '/feed.xml') return res.writeHead(200, { 'content-type': 'application/rss+xml' }).end(FEED);
      if (u === '/private/feed.xml') return res.writeHead(200, { 'content-type': 'application/rss+xml' }).end(FEED);
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    Object.assign(process.env, { DATABASE_URL: APP_URL, OIG_ALLOW_PRIVATE_NETWORKS: 'true', REDDIT_CLIENT_ID: '', GITHUB_TOKEN: 'ghp_secret_value' });
    const { migrate } = await import('../../src/cli/migrate.js');
    await migrate(ADMIN_URL!);
    admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query('TRUNCATE tenants, sources, evidence, documents, audit_log CASCADE');
    db = await import('../../src/lib/db.js');
    const { createRuntime } = await import('../../src/core/runtime.js');
    const { createMemoryRateLimiter } = await import('../../src/core/governance/rate-limiter.js');
    const { createApp } = await import('../../src/api/app.js');
    app = createApp({
      adminToken: ADMIN_TOKEN, enqueueCollect: async () => 'j',
      runtime: createRuntime(createMemoryRateLimiter()), // real per-host spacing: exercises polite waiting
      syncSchedules: async () => { syncCalls++; },
    });
    const t = await request(app).post('/v1/admin/tenants').set('authorization', `Bearer ${ADMIN_TOKEN}`).send({ slug: 'sna', name: 'SNA' });
    tenantId = t.body.id;
  });

  afterAll(async () => {
    await admin?.end();
    await db?.closeDb();
    server?.close();
  });

  const A = (r: request.Test) => r.set('authorization', `Bearer ${ADMIN_TOKEN}`);

  it('catalog lists templates, packs with config fields, and credential status without secret values', async () => {
    const r = await A(request(app).get('/v1/admin/catalog'));
    expect(r.body.templates.map((t: any) => t.id)).toEqual(['rss', 'website', 'page', 'reddit-subreddit', 'reddit-search', 'hn-search', 'github-search']);
    expect(r.body.providers.reddit.configured).toBe(false);
    expect(r.body.providers.reddit.missing).toContain('REDDIT_CLIENT_ID');
    expect(r.body.providers['github-search']).toEqual({ configured: true, missing: [] });
    expect(JSON.stringify(r.body)).not.toContain('ghp_secret_value');
    expect(r.body.packs.find((p: any) => p.id === 'referral').configFields[0].type).toBe('lines');
  });

  it('templates turn plain fields into full source drafts and validate input', async () => {
    const sub = await A(request(app).post('/v1/admin/templates/reddit-subreddit/draft')).send({ fields: { subreddit: 'r/VietNam', listing: 'new' } });
    expect(sub.body.draft).toMatchObject({
      kind: 'api', category: 'authorized', respectRobots: false,
      url: 'https://oauth.reddit.com/r/VietNam/new?limit=100&raw_json=1', config: { provider: 'reddit' },
    });
    expect(sub.body.draft.termsNotes).toMatch(/Reddit Data API/);
    const hn = await A(request(app).post('/v1/admin/templates/hn-search/draft')).send({ fields: { query: '"trường quốc tế"' } });
    expect(hn.body.draft.url).toContain('query=%22tr%C6%B0%E1%BB%9Dng%20qu%E1%BB%91c%20t%E1%BA%BF%22');
    expect((await A(request(app).post('/v1/admin/templates/rss/draft')).send({ fields: { url: 'ftp://x' } })).status).toBe(400);
    expect((await A(request(app).post('/v1/admin/templates/rss/draft')).send({ fields: {} })).body.error).toMatch(/Thiếu/);
    expect((await A(request(app).post('/v1/admin/templates/nope/draft')).send({})).status).toBe(404);
  });

  it('discovery finds declared same-host feeds, ignores other hosts, and waits politely between requests', async () => {
    const t0 = Date.now();
    const r = await A(request(app).post('/v1/admin/discover')).send({ url: `${base}/` });
    expect(r.body.feeds).toEqual([expect.objectContaining({ url: `${base}/feed.xml`, title: 'Tin tức trường', type: 'rss', itemCount: 2 })]);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(4500); // default 5s per-host interval honoured
    expect(hits.filter((h) => h === '/feed.xml')).toHaveLength(1);
  }, 30_000);

  it('discovery explains when a site publishes no feed', async () => {
    const r = await A(request(app).post('/v1/admin/discover')).send({ url: `${base}/nofeed` });
    expect(r.body.feeds).toEqual([]);
    expect(r.body.note).toMatch(/Trang web \(theo dõi thay đổi\)/);
  }, 30_000);

  it('dry run shows policy decision and sample items, and stores no evidence or documents', async () => {
    const draft = (await A(request(app).post('/v1/admin/templates/rss/draft')).send({ fields: { url: `${base}/feed.xml`, name: 'Tin trường' } })).body.draft;
    const r = await A(request(app).post('/v1/admin/probe')).send({ draft });
    expect(r.body).toMatchObject({ ok: true, stage: 'done', httpStatus: 200, itemCount: 2 });
    expect(r.body.decision.decision).toBe('allow');
    expect(r.body.sample[0]).toMatchObject({ title: 'Ngày hội tuyển sinh', text: 'Mời phụ huynh tham dự open day' });
    const counts = await admin.query('SELECT (SELECT count(*) FROM evidence)::int AS e, (SELECT count(*) FROM documents)::int AS d');
    expect(counts.rows[0]).toEqual({ e: 0, d: 0 });
    const audit = await A(request(app).get('/v1/admin/audit?limit=50'));
    expect(audit.body.data.some((a: any) => a.actor === 'admin.test' && a.decision === 'allow')).toBe(true);
  }, 30_000);

  it('dry run reports a policy denial (robots.txt) and a missing-credential config error', async () => {
    const draft = (await A(request(app).post('/v1/admin/templates/rss/draft')).send({ fields: { url: `${base}/private/feed.xml` } })).body.draft;
    const r = await A(request(app).post('/v1/admin/probe')).send({ draft });
    expect(r.body).toMatchObject({ ok: false, stage: 'policy' });
    expect(r.body.decision.rule).toBe('robots_txt');

    const red = (await A(request(app).post('/v1/admin/templates/reddit-subreddit/draft')).send({ fields: { subreddit: 'ClaudeAI' } })).body.draft;
    const r2 = await A(request(app).post('/v1/admin/probe')).send({ draft: red });
    expect(r2.body).toMatchObject({ ok: false, stage: 'config' });
    expect(r2.body.message).toMatch(/REDDIT_CLIENT_ID/);
  }, 30_000);

  let sourceId: string;

  it('creates a source from a draft, subscribes a tenant, and triggers a schedule sync each time', async () => {
    const draft = (await A(request(app).post('/v1/admin/templates/rss/draft')).send({ fields: { url: `${base}/feed.xml`, name: 'Tin trường' } })).body.draft;
    const before = syncCalls;
    const c = await A(request(app).post('/v1/admin/sources')).send(draft);
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    sourceId = c.body.id;
    const s = await A(request(app).post(`/v1/admin/tenants/${tenantId}/subscriptions`)).send({ sourceId, packId: 'referral', packConfig: { patterns: ['hoc-bong'] } });
    expect(s.status).toBe(201);
    expect(syncCalls).toBe(before + 2);
  });

  it('source detail shows subscriptions, history and documents', async () => {
    const { collectSource } = await import('../../src/core/pipeline/collect.js');
    const { createRuntime } = await import('../../src/core/runtime.js');
    await collectSource(createRuntime({ acquire: async () => 0 }), sourceId);
    const r = await A(request(app).get(`/v1/admin/sources/${sourceId}`));
    expect(r.body.source).toMatchObject({ id: sourceId, name: 'Tin trường', kind: 'rss' });
    expect(r.body.subscriptions).toEqual([expect.objectContaining({ tenant_slug: 'sna', pack_id: 'referral', pack_config: { patterns: ['hoc-bong'] } })]);
    expect(r.body.evidence[0]).toMatchObject({ http_status: 200, unchanged: false });
    expect(r.body.documents).toHaveLength(2);
    expect(r.body.document_count).toBe(2);
    expect(r.body.decisions[0]).toMatchObject({ action: 'fetch', decision: 'allow' });
  });

  it('edits allowed fields, refuses to change URL/kind/category or an api provider', async () => {
    const ok = await A(request(app).patch(`/v1/admin/sources/${sourceId}`)).send({ name: 'Tin tức trường X', fetchIntervalMinutes: 120, termsNotes: 'RSS công khai', retentionDays: 30 });
    expect(ok.body).toMatchObject({ name: 'Tin tức trường X', fetch_interval_minutes: 120, retention_days: 30, terms_notes: 'RSS công khai' });
    expect(ok.body.terms_reviewed_at).toBeTruthy();
    const bad = await A(request(app).patch(`/v1/admin/sources/${sourceId}`)).send({ url: 'https://evil.example/' });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/không sửa được/);
    expect((await A(request(app).patch(`/v1/admin/sources/${sourceId}`)).send({ fetchIntervalMinutes: 1 })).status).toBe(400);

    const api = await A(request(app).post('/v1/admin/sources')).send(
      (await A(request(app).post('/v1/admin/templates/hn-search/draft')).send({ fields: { query: 'x' } })).body.draft);
    const p = await A(request(app).patch(`/v1/admin/sources/${api.body.id}`)).send({ config: { provider: 'reddit' } });
    expect(p.status).toBe(400);
  });

  it('removes a subscription', async () => {
    const d = await A(request(app).delete(`/v1/admin/tenants/${tenantId}/subscriptions/${sourceId}/referral`));
    expect(d.status).toBe(204);
    const r = await A(request(app).get(`/v1/admin/sources/${sourceId}`));
    expect(r.body.subscriptions).toEqual([]);
    expect((await A(request(app).delete(`/v1/admin/tenants/${tenantId}/subscriptions/${sourceId}/referral`))).status).toBe(404);
  });

  it('Pack 02 end to end: subscribe with watched schools, collect, then matrix and filters', async () => {
    const { collectSource } = await import('../../src/core/pipeline/collect.js');
    const { processDocument } = await import('../../src/core/pipeline/process.js');
    const { createRuntime } = await import('../../src/core/runtime.js');
    const key = (await A(request(app).post(`/v1/admin/tenants/${tenantId}/api-keys`)).send({ scopes: ['signals:read'] })).body.apiKey;
    const host = new URL(base).host.split(':')[0];
    const bad = await A(request(app).post(`/v1/admin/tenants/${tenantId}/subscriptions`)).send({ sourceId, packId: 'education', packConfig: { schools: [' | x'] } });
    expect(bad.status).toBe(400);
    const sub = await A(request(app).post(`/v1/admin/tenants/${tenantId}/subscriptions`)).send({ sourceId, packId: 'education', packConfig: { schools: [`Trường Mẫu | ${host} | Truong Mau`] } });
    expect(sub.status, JSON.stringify(sub.body)).toBe(201);
    // Documents already exist (collected earlier); re-run the packs on them as the worker would.
    const docs = await admin.query('SELECT id FROM documents WHERE source_id = $1', [sourceId]);
    for (const d of docs.rows) await processDocument(d.id);
    void collectSource; void createRuntime;

    const T = (r: request.Test) => r.set('authorization', `Bearer ${key}`);
    const m = await T(request(app).get('/v1/packs/education/matrix?days=365'));
    expect(m.body.topics).toHaveLength(11);
    const cells = m.body.cells.filter((c: any) => c.school === 'truong-mau');
    expect(cells.map((c: any) => c.topic).sort()).toEqual(expect.arrayContaining(['admissions', 'scholarship']));
    const f = await T(request(app).get('/v1/signals?pack=education&school=truong-mau&topic=scholarship'));
    expect(f.body.data).toHaveLength(1);
    expect(f.body.data[0].payload).toMatchObject({ schoolName: 'Trường Mẫu', method: 'rules' });
  });
});
