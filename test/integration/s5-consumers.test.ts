/**
 * OIG S5 – Consumer Integration & Intelligence Delivery: acceptance tests.
 * Two consumers (EduOS for SNA, OGC) use only HTTP and the published contract.
 */
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

const APP_URL = process.env.OIG_TEST_DATABASE_URL;
const ADMIN_URL = process.env.OIG_TEST_DATABASE_ADMIN_URL;
const ADMIN_TOKEN = 'test-admin-token-0123456789-abcdefghijklmnop';
const run = APP_URL && ADMIN_URL ? describe : describe.skip;
const RATE = 40;

run('S5 consumer integration (EduOS + OGC)', () => {
  let admin: pg.Client;
  let db: typeof import('../../src/lib/db.js');
  let C: typeof import('../../src/api/consumer-contract.js');
  let app: import('express').Express;
  const T: Record<'sna' | 'ogc', { id: string; key: string; signals: string[] }> = {} as any;
  const A = (r: request.Test) => r.set('authorization', `Bearer ${ADMIN_TOKEN}`);

  /** A consumer as EduOS / OGC would write it: bearer key + JSON, nothing else. */
  const consumer = (key: string) => ({
    get: (path: string) => request(app).get(`/v2${path}`).set('authorization', `Bearer ${key}`),
    patch: (path: string, body: object) => request(app).patch(`/v2${path}`).set('authorization', `Bearer ${key}`).send(body),
  });
  /** Strict parse: any field beyond the contract (e.g. a leaked column) fails. */
  const conforms = <S extends z.ZodType>(s: S, body: unknown) => {
    const r = s.safeParse(body);
    if (!r.success) throw new Error(z.prettifyError(r.error));
    return r.data as z.infer<S>;
  };
  /** No snake_case keys outside pack payloads: consumers never see table columns. */
  const snakeKeys = (v: unknown, path = ''): string[] => {
    if (Array.isArray(v)) return v.flatMap((x, i) => snakeKeys(x, `${path}[${i}]`));
    if (!v || typeof v !== 'object') return [];
    return Object.entries(v).flatMap(([k, x]) => [
      ...(/_/.test(k) ? [`${path}.${k}`] : []),
      ...(k === 'payload' ? [] : snakeKeys(x, `${path}.${k}`)),
    ]);
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = APP_URL;
    const { migrate } = await import('../../src/cli/migrate.js');
    await migrate(ADMIN_URL!);
    admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query('TRUNCATE tenants, sources, evidence, documents, audit_log CASCADE');
    db = await import('../../src/lib/db.js');
    C = await import('../../src/api/consumer-contract.js');
    const { createApp } = await import('../../src/api/app.js');
    const { createMemoryQuota } = await import('../../src/api/api-quota.js');
    app = createApp({ adminToken: ADMIN_TOKEN, enqueueCollect: async () => 'j', apiQuota: createMemoryQuota(RATE) });

    const src = (await admin.query(`INSERT INTO sources (kind, name, url, host, sector) VALUES ('rss','Dân trí Giáo dục','https://dantri.example/rss','dantri.example','Giáo dục') RETURNING id`)).rows[0].id;
    for (const [slug, name, label] of [['sna', 'SNA', 'eduos'], ['ogc', 'OGC', 'ogc']] as const) {
      const id = (await A(request(app).post('/v1/admin/tenants')).send({ slug, name })).body.id;
      const key = (await A(request(app).post(`/v1/admin/tenants/${id}/api-keys`)).send({ label, scopes: ['signals:read', 'signals:write'] })).body.apiKey;
      T[slug] = { id, key, signals: [] };
    }
    // Five signals each, a day apart; SNA's are education, OGC's learning-centers (two are referral).
    for (const slug of ['sna', 'ogc'] as const) {
      for (let i = 0; i < 5; i++) {
        const ev = (await admin.query(
          `INSERT INTO evidence (source_id, url, final_url, http_status, content_hash, adapter, adapter_version, policy_decision)
           VALUES ($1,'https://dantri.example/rss','https://dantri.example/rss',200,$2,'rss','1.0.0',
                   '{"decision":"allow","rule":"robots","reason":"robots.txt allows /rss"}') RETURNING id`, [src, `hash-${slug}-${i}`])).rows[0].id;
        const doc = (await admin.query(
          `INSERT INTO documents (source_id, first_evidence_id, last_evidence_id, dedup_key, canonical_url, title, body_text, content_hash, published_at, language)
           VALUES ($1,$2,$2,$3,$4,$5,'…',$3, now() - ($6 || ' days')::interval, 'vi') RETURNING id`,
          [src, ev, `${slug}-${i}`, `https://dantri.example/${slug}-${i}`, `Bài ${slug} ${i}`, String(i)])).rows[0].id;
        const pack = slug === 'sna' ? 'education' : i < 2 ? 'referral' : 'learning-centers';
        const sid = (await admin.query(
          `INSERT INTO signals (tenant_id, pack_id, pack_version, type, signal_key, label, score, payload, event_at, status)
           VALUES ($1,$2,'1.0.0','entity_update',$3,$4,0.66,'{"entity":"vus","topics":["pricing"]}', now() - ($5 || ' days')::interval, $6) RETURNING id`,
          [T[slug].id, pack, `k-${i}`, `Signal ${slug} ${i}`, String(i), i === 4 ? 'verified' : 'unverified'])).rows[0].id;
        await admin.query(`INSERT INTO signal_occurrences (tenant_id, signal_id, document_id, context) VALUES ($1,$2,$3,'… học phí …')`, [T[slug].id, sid, doc]);
        T[slug].signals.push(sid);
      }
    }
  });

  afterAll(async () => {
    await admin?.end();
    await db?.closeDb();
  });

  it('AC1: EduOS and OGC each have their own key; revoking one does not touch the other', async () => {
    const me = (await consumer(T.sna.key).get('/me')).body;
    expect(me).toMatchObject({ tenant: { slug: 'sna' }, apiKey: { label: 'eduos', scopes: ['signals:read', 'signals:write'] }, rateLimit: { limit: RATE, windowSeconds: 60 } });
    expect((await consumer(T.ogc.key).get('/me')).body.tenant.slug).toBe('ogc');
    const spare = (await A(request(app).post(`/v1/admin/tenants/${T.ogc.id}/api-keys`)).send({ label: 'ogc-old' })).body.apiKey as string;
    const prefix = spare.split('_')[1];
    expect((await A(request(app).post(`/v1/admin/tenants/${T.ogc.id}/api-keys/${prefix}/revoke`))).status).toBe(200);
    expect((await consumer(spare).get('/me')).status).toBe(401);
    expect((await consumer(T.ogc.key).get('/me')).status).toBe(200);
    expect((await consumer(T.sna.key).get('/me')).status).toBe(200);
    expect((await consumer('oig_nope_123').get('/signals')).body).toEqual({ error: { code: 'unauthorized', message: expect.any(String) } });
  });

  it('AC2: filters by pack, event time window and status', async () => {
    const ogc = consumer(T.ogc.key);
    const byPack = conforms(C.signalListDto, (await ogc.get('/signals?pack=learning-centers')).body);
    expect(byPack.data.map((s) => s.label)).toEqual(['Signal ogc 2', 'Signal ogc 3', 'Signal ogc 4']);
    const from = new Date(Date.now() - 3.5 * 86_400_000).toISOString();
    const to = new Date(Date.now() - 0.5 * 86_400_000).toISOString();
    const win = conforms(C.signalListDto, (await ogc.get(`/signals?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`)).body);
    expect(win.data.map((s) => s.label)).toEqual(['Signal ogc 1', 'Signal ogc 2', 'Signal ogc 3']);
    const st = conforms(C.signalListDto, (await ogc.get('/signals?status=verified')).body);
    expect(st.data.map((s) => s.label)).toEqual(['Signal ogc 4']);
    const both = conforms(C.signalListDto, (await ogc.get('/signals?status=verified,unverified&pack=referral')).body);
    expect(both.data).toHaveLength(2);
    expect((await ogc.get('/signals?status=nonsense')).body.error.code).toBe('invalid_request');
    expect((await ogc.get('/signals?from=yesterday')).status).toBe(400);
    expect((await ogc.get('/signals?unknown=1')).status).toBe(400);
  });

  it('AC3: full provenance: article, source, fetch and policy decision', async () => {
    const d = conforms(C.signalDetailDto, (await consumer(T.sna.key).get(`/signals/${T.sna.signals[2]}`)).body);
    expect(d.signal).toMatchObject({ id: T.sna.signals[2], packId: 'education', score: 0.66, occurrences: 1 });
    expect(d.provenance).toEqual([expect.objectContaining({
      context: '… học phí …',
      document: expect.objectContaining({ title: 'Bài sna 2', url: 'https://dantri.example/sna-2', language: 'vi' }),
      source: expect.objectContaining({ name: 'Dân trí Giáo dục', url: 'https://dantri.example/rss' }),
      evidence: expect.objectContaining({ httpStatus: 200, contentHash: 'hash-sna-2', policy: { decision: 'allow', rule: 'robots', reason: 'robots.txt allows /rss' } }),
    })]);
  });

  it('AC4: a consumer can never read or change another tenant\'s data', async () => {
    const ogc = consumer(T.ogc.key);
    for (const id of T.sna.signals) {
      expect((await ogc.get(`/signals/${id}`)).status).toBe(404);
      expect((await ogc.patch(`/signals/${id}`, { status: 'rejected' })).status).toBe(404);
    }
    expect((await admin.query(`SELECT count(*)::int AS n FROM signals WHERE tenant_id = $1 AND status = 'rejected'`, [T.sna.id])).rows[0].n).toBe(0);
    const all = conforms(C.signalListDto, (await ogc.get('/signals?limit=200')).body).data.map((s) => s.id);
    expect(all.sort()).toEqual([...T.ogc.signals].sort());
    const feed = conforms(C.changesDto, (await ogc.get('/signals/changes?limit=500')).body).data.map((s) => s.id);
    expect(feed.sort()).toEqual([...T.ogc.signals].sort());
  });

  it('AC5: cursor pagination walks every signal exactly once, newest first', async () => {
    const sna = consumer(T.sna.key);
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: { data: { id: string }[]; nextCursor: string | null } = conforms(C.signalListDto, (await sna.get(`/signals?limit=2${cursor ? `&cursor=${cursor}` : ''}`)).body);
      seen.push(...page.data.map((s) => s.id));
      cursor = page.nextCursor;
      pages++;
    } while (cursor && pages < 10);
    expect(pages).toBe(3);
    expect(seen).toEqual([...T.sna.signals]); // seeded newest (0 days ago) first
    expect((await sna.get('/signals?cursor=garbage')).body.error.code).toBe('invalid_cursor');
  });

  it('AC5: each key has its own request quota with standard headers', async () => {
    const r = await consumer(T.sna.key).get('/me');
    expect(r.headers['ratelimit-limit']).toBe(String(RATE));
    let last = r;
    for (let i = 0; i < RATE + 2 && last.status !== 429; i++) last = await consumer(T.sna.key).get('/me');
    expect(last.status).toBe(429);
    expect(Number(last.headers['retry-after'])).toBeGreaterThan(0);
    expect(last.body.error.code).toBe('rate_limited');
    // OGC is unaffected by EduOS using up its quota.
    expect((await consumer(T.ogc.key).get('/me')).status).toBe(200);
  });

  it('AC7: responses follow the published contract only, never table columns; webhooks share the shape', async () => {
    const ogc = consumer(T.ogc.key);
    const bodies = [
      (await ogc.get('/signals')).body, (await ogc.get(`/signals/${T.ogc.signals[0]}`)).body,
      (await ogc.get('/signals/changes')).body, (await ogc.patch(`/signals/${T.ogc.signals[1]}`, { status: 'verified', note: 'ok' })).body,
    ];
    for (const b of bodies) expect(snakeKeys(b)).toEqual([]);
    conforms(z.object({ signal: C.signalDto }).strict(), bodies[3]);

    // The webhook event built in the database has exactly the consumer-API shape.
    const ev = (await admin.query('SELECT oig_signal_event(s) AS e FROM signals s WHERE id = $1', [T.ogc.signals[1]])).rows[0].e;
    expect(conforms(C.signalDto, ev)).toMatchObject({ status: 'verified', statusNote: 'ok' });

    const spec = (await request(app).get('/v2/openapi.json')).body;
    expect(spec.openapi).toBe('3.1.0');
    expect(Object.keys(spec.components.schemas)).toEqual(expect.arrayContaining(['Signal', 'Provenance', 'SignalList', 'Changes']));
    expect(Object.keys(spec.paths)).toEqual(['/me', '/packs', '/signals', '/signals/changes', '/organizations', '/organizations/import', '/organizations/{id}', '/signals/{id}']);
  });
});
