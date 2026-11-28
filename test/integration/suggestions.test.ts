import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DiscoveryDeps } from '../../src/core/discovery/run.js';

const APP_URL = process.env.OIG_TEST_DATABASE_URL;
const ADMIN_URL = process.env.OIG_TEST_DATABASE_ADMIN_URL;
const ADMIN_TOKEN = 'test-admin-token-0123456789-abcdefghijklmnop';
const run = APP_URL && ADMIN_URL ? describe : describe.skip;

run('source suggestions (integration)', () => {
  let admin: pg.Client;
  let db: typeof import('../../src/lib/db.js');
  let runDiscovery: typeof import('../../src/core/discovery/run.js').runDiscovery;
  let app: import('express').Express;
  let tenantId: string;
  const requested: string[] = [];
  const fetched: string[] = [];
  const A = (r: request.Test) => r.set('authorization', `Bearer ${ADMIN_TOKEN}`);
  const now = new Date().toISOString();

  const deps: DiscoveryDeps = {
    discover: async (url) => {
      fetched.push(url);
      const host = new URL(url).hostname;
      if (host === 'moet.gov.vn' || host === 'ai-site.vn') {
        return { feeds: [
          { url: `https://${host}/rss/old.rss`, title: 'Cũ', type: 'rss', itemCount: 3, latest: '2020-01-01T00:00:00Z' },
          { url: `https://${host}/rss/tin-tuc.rss`, title: host === 'moet.gov.vn' ? 'Bộ GD&ĐT – Tin tức' : 'AI site', type: 'rss', itemCount: 10, latest: now },
        ] };
      }
      return { feeds: [], note: 'Trang không công bố feed RSS/Atom.' };
    },
    probe: async (d) => {
      fetched.push(d.url);
      return d.url.includes('blocked')
        ? { ok: false, stage: 'fetch', message: 'Máy chủ trả về HTTP 404', httpStatus: 404 }
        : { ok: true, stage: 'done', message: 'ok', httpStatus: 200, itemCount: 5, sample: [{ title: 'Tin mẫu', url: d.url, publishedAt: now, text: '' }] };
    },
    llm: {
      id: 'fake', model: 'fake-1',
      complete: async () => ({ text: '```json\n' + JSON.stringify({ sites: [
        { name: 'AI site', url: 'https://ai-site.vn', why: 'chuyên ngành' }, { name: 'FB', url: 'https://facebook.com/x' },
      ] }) + '\n```', inputTokens: 300, outputTokens: 80 }),
    },
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = APP_URL;
    const { migrate } = await import('../../src/cli/migrate.js');
    await migrate(ADMIN_URL!);
    admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query('TRUNCATE tenants, sources, evidence, documents, audit_log, pack_definitions, source_suggestions, source_discovery_runs CASCADE');
    db = await import('../../src/lib/db.js');
    ({ runDiscovery } = await import('../../src/core/discovery/run.js'));
    const { createApp } = await import('../../src/api/app.js');
    app = createApp({ adminToken: ADMIN_TOKEN, enqueueCollect: async () => 'j', requestDiscovery: async (t) => { requested.push(t); } });
    tenantId = (await A(request(app).post('/v1/admin/tenants')).send({ slug: 'acme', name: 'Acme' })).body.id;

    // Three education sources already followed; two of them link to moet.gov.vn, one to hocmai.vn twice.
    const src = {} as Record<'a' | 'b' | 'c', string>;
    for (const [k, url] of [['a', 'https://dantri.com.vn/rss/giao-duc.rss'], ['b', 'https://thanhnien.vn/rss/giao-duc.rss'], ['c', 'https://known.vn/rss']] as const) {
      src[k] = (await admin.query(`INSERT INTO sources (kind, name, url, host, sector) VALUES ('rss',$1,$2,$3,'Giáo dục') RETURNING id`,
        [k, url, new URL(url).hostname])).rows[0].id;
    }
    const ev = (await admin.query(`INSERT INTO evidence (source_id, url, final_url, http_status, adapter, adapter_version, policy_decision)
      VALUES ($1,'https://x','https://x',200,'rss','1','{}') RETURNING id`, [src.a])).rows[0].id;
    const doc = (s: string, key: string, links: string[], body = '') => admin.query(
      `INSERT INTO documents (source_id, first_evidence_id, last_evidence_id, dedup_key, body_text, content_hash, metadata)
       VALUES ($1,$2,$2,$3,$4,$3,$5)`, [s, ev, key, body, { links }]);
    await doc(src.a, 'd1', ['https://moet.gov.vn/a', 'https://www.facebook.com/x']);
    await doc(src.b, 'd2', ['https://www.moet.gov.vn/b']);
    await doc(src.b, 'd3', [], 'Đăng ký tại https://hocmai.vn/khoa-hoc');
    await doc(src.a, 'd4', ['https://hocmai.vn/x']);

    // A pack lists one new feed, one already followed, and one the site blocks.
    await admin.query(`INSERT INTO pack_definitions (id, version, status, manifest) VALUES ('edu-test','1.0.0','active',$1)`, [{
      name: 'Giáo dục thử', sector: 'Giáo dục', sources: [
        { name: 'Tuổi Trẻ Giáo dục', url: 'https://tuoitre.vn/rss/giao-duc.rss' },
        { name: 'Đã có', url: 'https://dantri.com.vn/rss/giao-duc.rss' },
        { name: 'Chặn bot', url: 'https://blocked.vn/rss/giao-duc.rss' },
      ] }]);
  });

  afterAll(async () => {
    await admin?.end();
    await db?.closeDb();
  });

  it('finds candidates from packs, links and AI; only working feeds reach the queue', async () => {
    const { stats } = await runDiscovery(deps, 'test');
    expect(stats.pack).toEqual({ candidates: 2, added: 1, unusable: 1 });
    expect(stats.links).toEqual({ candidates: 2, added: 1, unusable: 1 });
    expect(stats.ai).toMatchObject({ candidates: 1, added: 1, unusable: 0, tokens: 380 });
    expect(fetched.some((u) => u.includes('facebook'))).toBe(false);

    const list = (await A(request(app).get('/v1/admin/suggestions'))).body;
    expect(list.counts).toEqual({ pending: 3, accepted: 0, dismissed: 0, unusable: 2 });
    expect(list.lastRun).toMatchObject({ status: 'done', trigger: 'test' });
    const byHost = Object.fromEntries(list.suggestions.map((s: any) => [s.host, s]));
    expect(byHost['tuoitre.vn']).toMatchObject({ origin: 'pack', sector: 'Giáo dục', kind: 'rss' });
    // Newest feed of the site is picked; the older one is kept as an alternative.
    expect(byHost['moet.gov.vn']).toMatchObject({ origin: 'links', url: 'https://moet.gov.vn/rss/tin-tuc.rss', name: 'Bộ GD&ĐT – Tin tức', sector: 'Giáo dục' });
    expect(byHost['moet.gov.vn'].reason).toContain('2 nguồn');
    expect(byHost['moet.gov.vn'].alternatives.map((a: any) => a.url)).toEqual(['https://moet.gov.vn/rss/old.rss']);
    expect(byHost['ai-site.vn']).toMatchObject({ origin: 'ai', sector: 'Giáo dục' });
    // Pack suggestions rank above link and AI ones.
    expect(list.suggestions[0].host).toBe('tuoitre.vn');

    const unusable = (await A(request(app).get('/v1/admin/suggestions?status=unusable'))).body.suggestions;
    expect(unusable.map((s: any) => s.status_note).sort()).toEqual(['Máy chủ trả về HTTP 404', 'Trang không công bố feed RSS/Atom.']);

    // A second run tries nothing again.
    fetched.length = 0;
    const again = await runDiscovery(deps, 'test');
    expect(again.stats.pack.candidates).toBe(0);
    expect(again.stats.links.candidates).toBe(0);
    expect(fetched).toEqual([]);
  });

  it('accept creates the source (optionally with another feed) and subscribes the tenant', async () => {
    const list = (await A(request(app).get('/v1/admin/suggestions'))).body.suggestions;
    const moet = list.find((s: any) => s.host === 'moet.gov.vn');
    expect((await A(request(app).post(`/v1/admin/suggestions/${moet.id}/accept`)).send({ url: 'https://evil.vn/rss' })).status).toBe(400);
    const r = await A(request(app).post(`/v1/admin/suggestions/${moet.id}/accept`)).send({
      url: 'https://moet.gov.vn/rss/old.rss', name: 'Bộ GD&ĐT', sector: 'giáo dục', attach: { tenantId, packId: 'education' } });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ attached: true, source: { url: 'https://moet.gov.vn/rss/old.rss', name: 'Bộ GD&ĐT', sector: 'Giáo dục', enabled: true } });
    expect((await A(request(app).post(`/v1/admin/suggestions/${moet.id}/accept`)).send({})).status).toBe(409);
    const sub = await admin.query('SELECT pack_id FROM tenant_sources WHERE source_id = $1', [r.body.source.id]);
    expect(sub.rows).toEqual([{ pack_id: 'education' }]);
    const audit = await admin.query(`SELECT actor FROM audit_log WHERE action = 'suggestion.accept'`);
    expect(audit.rows).toEqual([{ actor: 'admin' }]);
  });

  it('dismiss removes it from the queue for good; restore brings it back', async () => {
    const ai = (await A(request(app).get('/v1/admin/suggestions'))).body.suggestions.find((s: any) => s.host === 'ai-site.vn');
    expect((await A(request(app).post(`/v1/admin/suggestions/${ai.id}/dismiss`)).send({ note: 'không phù hợp' })).status).toBe(200);
    expect((await A(request(app).post(`/v1/admin/suggestions/${ai.id}/dismiss`)).send({})).status).toBe(409);
    expect((await A(request(app).get('/v1/admin/suggestions'))).body.counts).toMatchObject({ pending: 1, accepted: 1, dismissed: 1 });
    await runDiscovery(deps, 'test');
    expect((await admin.query(`SELECT status FROM source_suggestions WHERE host = 'ai-site.vn'`)).rows).toEqual([{ status: 'dismissed' }]);
    expect((await A(request(app).post(`/v1/admin/suggestions/${ai.id}/restore`))).body).toEqual({ status: 'pending' });
  });

  it('run now is queued, not run in the request', async () => {
    const r = await A(request(app).post('/v1/admin/suggestions/run'));
    expect(r.status).toBe(202);
    expect(requested).toEqual(['admin']);
  });
});
