/**
 * S3 acceptance against real PostgreSQL (same env vars as pipeline.test.ts).
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EN_ARTICLE, VI_ARTICLE } from '../fixtures/articles.js';

const APP_URL = process.env.OIG_TEST_DATABASE_URL;
const ADMIN_URL = process.env.OIG_TEST_DATABASE_ADMIN_URL;
const ADMIN_TOKEN = 'test-admin-token-0123456789-abcdefghijklmnop';
const run = APP_URL && ADMIN_URL ? describe : describe.skip;

const item = (guid: string, title: string, body: string) =>
  `<item><guid>${guid}</guid><title>${title}</title><link>/${guid}</link><description><![CDATA[${body}]]></description></item>`;
const rss = (items: string) => `<?xml version="1.0"?><rss version="2.0"><channel><title>x</title>${items}</channel></rss>`;

// Site B republishes site A's article with light edits and a contact line, plus its own English story.
const REPOST = VI_ARTICLE.replace('hai lớp tiểu học', 'ba lớp tiểu học') + ' Liên hệ tuyensinh@truong.edu.vn hoặc 0912 345 678.';

run('S3 intelligence (integration)', () => {
  let server: Server;
  let base: string;
  let admin: pg.Client;
  let db: typeof import('../../src/lib/db.js');
  let collectSource: typeof import('../../src/core/pipeline/collect.js').collectSource;
  let createPackLlm: typeof import('../../src/core/llm/client.js').createPackLlm;
  let createFakeProvider: typeof import('../../src/core/llm/providers/fake.js').createFakeProvider;
  let rt: import('../../src/core/runtime.js').Runtime;
  let app: import('express').Express;
  const T: Record<string, { id: string; apiKey: string }> = {};
  const docs: Record<string, { id: string; near_duplicate_of: string | null; language: string; near_duplicate_distance: number | null }> = {};

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === '/robots.txt') return res.end('User-agent: *\nAllow: /\n');
      if (req.url === '/a.xml') return res.writeHead(200, { 'content-type': 'application/rss+xml' }).end(rss(item('a1', 'Tuyển sinh năm học mới', VI_ARTICLE)));
      if (req.url === '/b.xml') return res.writeHead(200, { 'content-type': 'application/rss+xml' }).end(
        rss(item('b1', 'Trường quốc tế tuyển sinh', REPOST) + item('b2', 'Business English course', EN_ARTICLE)));
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    process.env.DATABASE_URL = APP_URL;
    process.env.OIG_ALLOW_PRIVATE_NETWORKS = 'true';
    const { migrate } = await import('../../src/cli/migrate.js');
    await migrate(ADMIN_URL!);
    admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query('TRUNCATE tenants, sources, evidence, documents, audit_log CASCADE');

    db = await import('../../src/lib/db.js');
    ({ collectSource } = await import('../../src/core/pipeline/collect.js'));
    ({ createPackLlm } = await import('../../src/core/llm/client.js'));
    ({ createFakeProvider } = await import('../../src/core/llm/providers/fake.js'));
    const { createRuntime } = await import('../../src/core/runtime.js');
    const { createApp } = await import('../../src/api/app.js');
    rt = createRuntime({ acquire: async () => 0 });
    app = createApp({ adminToken: ADMIN_TOKEN, enqueueCollect: async () => 'j' });

    for (const slug of ['sna', 'ogc']) {
      const r = await request(app).post('/v1/admin/tenants').set('authorization', `Bearer ${ADMIN_TOKEN}`).send({ slug, name: slug });
      T[slug] = { id: r.body.id, apiKey: r.body.apiKey };
    }
  });

  afterAll(async () => {
    await admin?.end();
    await db?.closeDb();
    server?.close();
  });

  it('detects language and links a cross-source repost as a near-duplicate', async () => {
    for (const path of ['/a.xml', '/b.xml']) {
      const { rows } = await admin.query(`INSERT INTO sources (kind, name, url, host) VALUES ('rss', $1, $2, '127.0.0.1') RETURNING id`, [path, `${base}${path}`]);
      expect(await collectSource(rt, rows[0].id)).toMatchObject({ status: 'collected' });
    }
    const { rows } = await admin.query(`SELECT id, dedup_key, language, near_duplicate_of, near_duplicate_distance FROM documents`);
    for (const r of rows) docs[r.dedup_key] = r;

    expect(docs.a1!.language).toBe('vi');
    expect(docs.b2!.language).toBe('en');
    expect(docs.a1!.near_duplicate_of).toBeNull();
    expect(docs.b1!.near_duplicate_of).toBe(docs.a1!.id);
    expect(docs.b1!.near_duplicate_distance).toBeLessThanOrEqual(8);
    expect(docs.b2!.near_duplicate_of).toBeNull();
  });

  const req = { task: 'test.summarize', prompt: `Tóm tắt: ${REPOST}`, maxOutputTokens: 200 };

  it('LLM is off by default (budget 0) and skips near-duplicates without calling the provider', async () => {
    const provider = createFakeProvider();
    const llm = (doc: string, nearDuplicate = false) =>
      createPackLlm({ provider, tenantId: T.sna!.id, packId: 'test', documentId: docs[doc]!.id, nearDuplicate });
    expect(await llm('a1').complete(req)).toEqual({ status: 'skipped', reason: 'llm_disabled' });
    expect(await llm('b1', true).complete(req)).toEqual({ status: 'skipped', reason: 'near_duplicate' });
    await expect(createPackLlm({ provider: null, tenantId: T.sna!.id, packId: 'p', documentId: docs.a1!.id, nearDuplicate: false }).complete(req))
      .resolves.toEqual({ status: 'skipped', reason: 'no_provider' });
    expect(provider.calls).toBe(0);
  });

  it('calls once, then serves from a tenant-scoped cache; PII never reaches the provider', async () => {
    await request(app).put(`/v1/admin/tenants/${T.sna!.id}/llm-budget`).set('authorization', `Bearer ${ADMIN_TOKEN}`).send({ monthlyTokens: 100_000 }).expect(200);
    await request(app).put(`/v1/admin/tenants/${T.ogc!.id}/llm-budget`).set('authorization', `Bearer ${ADMIN_TOKEN}`).send({ monthlyTokens: 100_000 }).expect(200);
    const provider = createFakeProvider();
    const forTenant = (t: string) => createPackLlm({ provider, tenantId: T[t]!.id, packId: 'test', documentId: docs.a1!.id, nearDuplicate: false });

    const first = await forTenant('sna').complete(req);
    expect(first).toMatchObject({ status: 'ok', cached: false });
    const sent = provider.lastRequest!.prompt;
    expect(sent).toContain('[email]');
    expect(sent).toContain('[phone]');
    expect(sent).not.toContain('tuyensinh@truong.edu.vn');
    expect(sent).not.toContain('0912 345 678');
    expect(await forTenant('sna').complete(req)).toMatchObject({ status: 'ok', cached: true });
    expect(provider.calls).toBe(1);

    // OGC's identical request is not served from SNA's cache.
    expect(await forTenant('ogc').complete(req)).toMatchObject({ status: 'ok', cached: false });
    expect(provider.calls).toBe(2);

    const usage = await request(app).get('/v1/usage/llm').set('authorization', `Bearer ${T.sna!.apiKey}`);
    expect(usage.body).toMatchObject({ monthlyTokenBudget: 100_000, calls: 1 });
    expect(usage.body.input_tokens).toBeGreaterThan(0);
  });

  it('refuses calls that would exceed the monthly budget', async () => {
    await request(app).put(`/v1/admin/tenants/${T.ogc!.id}/llm-budget`).set('authorization', `Bearer ${ADMIN_TOKEN}`).send({ monthlyTokens: 300 }).expect(200);
    const provider = createFakeProvider();
    const r = await createPackLlm({ provider, tenantId: T.ogc!.id, packId: 'test', documentId: docs.b2!.id, nearDuplicate: false })
      .complete({ task: 'test.other', prompt: EN_ARTICLE, maxOutputTokens: 200 });
    expect(r).toEqual({ status: 'skipped', reason: 'budget_exhausted' });
    expect(provider.calls).toBe(0);
  });

  it('keeps llm_calls isolated by RLS', async () => {
    const c = new pg.Client({ connectionString: APP_URL });
    await c.connect();
    try {
      expect((await c.query('SELECT count(*)::int AS n FROM llm_calls')).rows[0].n).toBe(0);
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [T.ogc!.id]);
      expect((await c.query('SELECT count(*)::int AS n FROM llm_calls')).rows[0].n).toBe(1);
      await c.query('ROLLBACK');
    } finally {
      await c.end();
    }
  });

  it('returns an error result (nothing cached, nothing charged) when the provider fails', async () => {
    const failing = { id: 'groq', model: 'm', complete: async () => { throw new Error('groq: HTTP 503'); } };
    const before = (await admin.query('SELECT count(*)::int AS n FROM llm_calls')).rows[0].n;
    const r = await createPackLlm({ provider: failing, tenantId: T.sna!.id, packId: 'test', documentId: docs.a1!.id, nearDuplicate: false })
      .complete({ task: 'test.fail', prompt: 'x' });
    expect(r).toEqual({ status: 'error', error: 'groq: HTTP 503' });
    expect((await admin.query('SELECT count(*)::int AS n FROM llm_calls')).rows[0].n).toBe(before);
  });
});
