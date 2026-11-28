/**
 * S4 acceptance: Referral Pack over official-API sources (mocked Reddit OAuth,
 * HN Algolia, GitHub search) against real PostgreSQL.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const APP_URL = process.env.OIG_TEST_DATABASE_URL;
const ADMIN_URL = process.env.OIG_TEST_DATABASE_ADMIN_URL;
const ADMIN_TOKEN = 'test-admin-token-0123456789-abcdefghijklmnop';
const run = APP_URL && ADMIN_URL ? describe : describe.skip;

const nowS = () => Math.floor(Date.now() / 1000);
const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000);

run('S4 Referral Pack over official APIs (integration)', () => {
  let server: Server;
  let base: string;
  let admin: pg.Client;
  let app: import('express').Express;
  let db: typeof import('../../src/lib/db.js');
  let collectSource: typeof import('../../src/core/pipeline/collect.js').collectSource;
  let processDocument: typeof import('../../src/core/pipeline/process.js').processDocument;
  let expireSignals: typeof import('../../src/core/pipeline/maintenance.js').expireSignals;
  let rt: import('../../src/core/runtime.js').Runtime;
  const hits: { path: string; method: string; auth?: string; ua?: string; body?: string }[] = [];
  let tenant: { id: string; apiKey: string };

  const json = (res: import('node:http').ServerResponse, body: unknown) =>
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));

  beforeAll(async () => {
    server = createServer((req: IncomingMessage, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const path = req.url ?? '/';
        hits.push({ path, method: req.method!, auth: req.headers.authorization, ua: req.headers['user-agent'], body });
        if (path === '/robots.txt') return res.end('User-agent: *\nDisallow: /reddit/\nAllow: /\n');
        if (path === '/reddit/api/v1/access_token') {
          if (req.headers.authorization !== `Basic ${Buffer.from('cid:csecret').toString('base64')}`) return res.writeHead(401).end();
          return json(res, { access_token: 'tok-1', token_type: 'bearer', expires_in: 86400 });
        }
        if (path.startsWith('/reddit/r/ClaudeAI/comments')) {
          if (req.headers.authorization !== 'Bearer tok-1') return res.writeHead(401).end();
          return json(res, { kind: 'Listing', data: { children: [
            { kind: 't1', data: { name: 't1_aaa', body: 'Here you go: claude.ai/referral/SHARED01 &amp; enjoy', permalink: '/r/ClaudeAI/comments/x/y/aaa/', created_utc: nowS() - 3600, link_title: 'Referral thread', subreddit: 'ClaudeAI', author: 'someone' } },
            { kind: 't1', data: { name: 't1_bbb', body: 'old one [link](https://claude.ai/referral/OLDCODE9)', permalink: '/r/ClaudeAI/comments/x/y/bbb/', created_utc: nowS() - 100 * 3600, link_title: 'Old thread' } },
            { kind: 't1', data: { name: 't1_ccc', body: 'no links here, just chatting about Claude', permalink: '/r/ClaudeAI/comments/x/y/ccc/', created_utc: nowS() } },
          ] } });
        }
        if (path.startsWith('/hn/search_by_date')) {
          return json(res, { hits: [
            { objectID: '111', comment_text: '<p>Mine: <a href="https://claude.ai/referral/SHARED01">https://claude.ai/referral/SHARED01</a></p>', story_title: 'Ask HN', created_at: hoursAgo(5).toISOString() },
            { objectID: '222', title: 'Show HN', story_text: 'try claude.ai/referral/HNONLY77', created_at: hoursAgo(2).toISOString() },
          ] });
        }
        if (path.startsWith('/gh/search/issues')) {
          if (req.headers.authorization !== 'Bearer ghp_test') return res.writeHead(401).end();
          return json(res, { items: [{ node_id: 'I_1', html_url: 'https://github.com/o/r/issues/1', title: 'free trial', body: 'claude.ai/referral/GHCODE55', created_at: hoursAgo(1).toISOString() }] });
        }
        res.writeHead(404).end();
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    Object.assign(process.env, {
      DATABASE_URL: APP_URL, OIG_ALLOW_PRIVATE_NETWORKS: 'true',
      REDDIT_CLIENT_ID: 'cid', REDDIT_CLIENT_SECRET: 'csecret', REDDIT_USER_AGENT: 'server:oig-test:0.1 (by /u/test)',
      GITHUB_TOKEN: 'ghp_test',
    });
    const { migrate } = await import('../../src/cli/migrate.js');
    await migrate(ADMIN_URL!);
    admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query('TRUNCATE tenants, sources, evidence, documents, audit_log CASCADE');

    db = await import('../../src/lib/db.js');
    ({ collectSource } = await import('../../src/core/pipeline/collect.js'));
    ({ processDocument } = await import('../../src/core/pipeline/process.js'));
    ({ expireSignals } = await import('../../src/core/pipeline/maintenance.js'));
    (await import('../../src/adapters/api/reddit.js')).resetRedditTokenCache();
    const { createRuntime } = await import('../../src/core/runtime.js');
    const { createApp } = await import('../../src/api/app.js');
    rt = createRuntime({ acquire: async () => 0 });
    app = createApp({ adminToken: ADMIN_TOKEN, enqueueCollect: async () => 'j' });

    const t = await request(app).post('/v1/admin/tenants').set('authorization', `Bearer ${ADMIN_TOKEN}`).send({ slug: 'sna', name: 'SNA' });
    tenant = { id: t.body.id, apiKey: t.body.apiKey };
  });

  afterAll(async () => {
    await admin?.end();
    await db?.closeDb();
    server?.close();
  });

  const asAdmin = (r: request.Test) => r.set('authorization', `Bearer ${ADMIN_TOKEN}`);
  const asTenant = (r: request.Test) => r.set('authorization', `Bearer ${tenant.apiKey}`);
  const sources: Record<string, string> = {};

  async function addSource(key: string, body: Record<string, unknown>) {
    const r = await asAdmin(request(app).post('/v1/admin/sources')).send(body);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    sources[key] = r.body.id;
    await asAdmin(request(app).post(`/v1/admin/tenants/${tenant.id}/subscriptions`)).send({ sourceId: r.body.id, packId: 'referral' }).expect(201);
    return r.body.id as string;
  }

  async function collect(id: string) {
    const out = await collectSource(rt, id);
    if (out.status === 'collected') for (const d of out.newDocumentIds) await processDocument(d);
    return out;
  }

  it('validates authorized sources at registration', async () => {
    const r1 = await asAdmin(request(app).post('/v1/admin/sources')).send({ kind: 'api', category: 'community', name: 'x', url: `${base}/x`, respectRobots: false, config: { provider: 'reddit' } });
    expect(r1.status).toBe(400);
    const r2 = await asAdmin(request(app).post('/v1/admin/sources')).send({ kind: 'api', category: 'authorized', name: 'x', url: `${base}/x`, config: { provider: 'reddit' } });
    expect(r2.body.error).toMatch(/termsNotes/);
    const r3 = await asAdmin(request(app).post('/v1/admin/sources')).send({ kind: 'api', name: 'x', url: `${base}/x2` });
    expect(r3.body.error).toMatch(/config.provider/);
  });

  it('Reddit: OAuth client-credentials, bearer listing, comments parsed with post time', async () => {
    const id = await addSource('reddit', {
      kind: 'api', category: 'authorized', name: 'Reddit r/ClaudeAI comments', url: `${base}/reddit/r/ClaudeAI/comments?limit=100&raw_json=1`,
      respectRobots: false, termsNotes: 'Reddit Data API (test)',
      config: { provider: 'reddit', tokenUrl: `${base}/reddit/api/v1/access_token` },
    });
    expect(await collect(id)).toMatchObject({ status: 'collected', httpStatus: 200, items: 3 });
    const token = hits.filter((h) => h.path === '/reddit/api/v1/access_token');
    expect(token).toHaveLength(1);
    expect(token[0]).toMatchObject({ method: 'POST', body: 'grant_type=client_credentials', ua: 'server:oig-test:0.1 (by /u/test)' });
    expect(hits.find((h) => h.path.startsWith('/reddit/r/'))!.auth).toBe('Bearer tok-1');

    const author = await admin.query(`SELECT count(*)::int AS n FROM documents WHERE author IS NOT NULL`);
    expect(author.rows[0].n).toBe(0); // no usernames stored

    // Second run reuses the cached token.
    await collect(id);
    expect(hits.filter((h) => h.path === '/reddit/api/v1/access_token')).toHaveLength(1);
  });

  it('HN (public API, robots respected) and GitHub (token) feed the same tenant signals', async () => {
    await addSource('hn', { kind: 'api', category: 'community', name: 'HN', url: `${base}/hn/search_by_date?query=x`, termsNotes: 'HN Algolia public API', config: { provider: 'hn-algolia' } });
    await addSource('gh', { kind: 'api', category: 'authorized', name: 'GitHub', url: `${base}/gh/search/issues?q=x`, respectRobots: false, termsNotes: 'GitHub API (test)', config: { provider: 'github-search' } });
    expect(await collect(sources.hn!)).toMatchObject({ status: 'collected', items: 2 });
    expect(await collect(sources.gh!)).toMatchObject({ status: 'collected', items: 1 });
    expect(hits.find((h) => h.path.startsWith('/gh/'))!.auth).toBe('Bearer ghp_test');
    expect(hits.find((h) => h.path.startsWith('/hn/'))!.auth).toBeUndefined();

    const list = await asTenant(request(app).get('/v1/signals?pack=referral&limit=50'));
    const byKey = Object.fromEntries(list.body.data.map((s: any) => [s.signal_key, s]));
    expect(Object.keys(byKey).sort()).toEqual([
      'https://claude.ai/referral/GHCODE55', 'https://claude.ai/referral/HNONLY77',
      'https://claude.ai/referral/OLDCODE9', 'https://claude.ai/referral/SHARED01',
    ]);
    // Same code on Reddit (1h ago) and HN (5h ago): one signal, two occurrences, earliest post time kept.
    const shared = byKey['https://claude.ai/referral/SHARED01'];
    expect(shared.occurrence_count).toBe(2);
    expect(Math.round((Date.now() - new Date(shared.event_at).getTime()) / 3600_000)).toBe(5);

    const detail = await asTenant(request(app).get(`/v1/signals/${shared.id}`));
    expect(detail.body.provenance.map((p: any) => p.source_name).sort()).toEqual(['HN', 'Reddit r/ClaudeAI comments']);
  });

  it('filters by post age (v2 MaxAgeHours) via postedWithinHours', async () => {
    const recent = await asTenant(request(app).get('/v1/signals?pack=referral&postedWithinHours=48'));
    expect(recent.body.data.map((s: any) => s.signal_key)).not.toContain('https://claude.ai/referral/OLDCODE9');
    expect(recent.body.data).toHaveLength(3);
    expect((await asTenant(request(app).get('/v1/signals?postedWithinHours=1.5'))).body.data.map((s: any) => s.signal_key))
      .toEqual(['https://claude.ai/referral/GHCODE55']);
  });

  it('auto-expires unverified links posted more than 48h ago, leaving verified and recent ones', async () => {
    const r = await expireSignals();
    expect(r.expired).toBe(1);
    const { rows } = await admin.query(`SELECT signal_key, status, status_note FROM signals ORDER BY signal_key`);
    const old = rows.find((x) => x.signal_key.endsWith('OLDCODE9'));
    expect(old).toMatchObject({ status: 'expired' });
    expect(old.status_note).toMatch(/48h/);
    expect(rows.filter((x) => x.status === 'unverified')).toHaveLength(3);
    expect((await expireSignals()).expired).toBe(0);
  });

  it('missing credentials are a config skip (audited), not an endless retry', async () => {
    const saved = process.env.GITHUB_TOKEN;
    delete process.env.GITHUB_TOKEN;
    try {
      expect(await collectSource(rt, sources.gh!)).toMatchObject({ status: 'skipped', reason: expect.stringMatching(/GITHUB_TOKEN/) });
      const a = await admin.query(`SELECT reason FROM audit_log WHERE action = 'fetch.config_error' ORDER BY id DESC LIMIT 1`);
      expect(a.rows[0].reason).toMatch(/GITHUB_TOKEN/);
    } finally {
      process.env.GITHUB_TOKEN = saved;
    }
  });

  it('a Reddit source without authorized category cannot run (robots + credential rules)', async () => {
    const { rows } = await admin.query(
      `INSERT INTO sources (kind, category, name, url, host, config) VALUES ('api','community','bad', $1, '127.0.0.1', $2) RETURNING id`,
      [`${base}/reddit/r/ClaudeAI/comments?bad=1`, { provider: 'reddit', tokenUrl: `${base}/reddit/api/v1/access_token` }],
    );
    expect(await collectSource(rt, rows[0].id)).toMatchObject({ status: 'skipped', reason: expect.stringMatching(/requires source category 'authorized'/) });
  });
});
