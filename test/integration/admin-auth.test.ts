import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { GoogleAuthConfig, IdClaims } from '../../src/api/admin-auth.js';

const APP_URL = process.env.OIG_TEST_DATABASE_URL;
const ADMIN_URL = process.env.OIG_TEST_DATABASE_ADMIN_URL;
const ADMIN_TOKEN = 'test-admin-token-0123456789-abcdefghijklmnop';
const run = APP_URL && ADMIN_URL ? describe : describe.skip;

run('admin sign-in with Google (integration)', () => {
  let admin: pg.Client;
  let db: typeof import('../../src/lib/db.js');
  let app: import('express').Express;
  // The stub plays Google: it returns claims for whatever the test sets next.
  let next: (nonce: string) => Partial<IdClaims> = () => ({});
  let lastNonce = '';
  const cfg: GoogleAuthConfig = {
    clientId: 'client-123.apps.googleusercontent.com', clientSecret: 'x', publicUrl: 'https://oig.example', allowedEmails: ['peter@eduos.vn'],
    exchange: async () => ({ iss: 'https://accounts.google.com', aud: 'client-123.apps.googleusercontent.com', exp: Math.floor(Date.now() / 1000) + 300, sub: '1', nonce: lastNonce, email_verified: true, ...next(lastNonce) } as IdClaims),
  };
  const PUB = (r: request.Test) => r.set('x-oig-via', 'public');

  /** Start a sign-in, capture state + nonce from the redirect to Google, and come back with a code. */
  async function signIn(claims: (nonce: string) => Partial<IdClaims>, opts: { returnTo?: string } = {}) {
    const start = await PUB(request(app).get('/v1/auth/google/start').query(opts.returnTo ? { returnTo: opts.returnTo } : {}));
    expect(start.status).toBe(302);
    const u = new URL(start.headers.location!);
    expect(u.origin + u.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
    expect(u.searchParams.get('redirect_uri')).toBe('https://oig.example/v1/auth/google/callback');
    lastNonce = u.searchParams.get('nonce')!;
    next = claims;
    const state = u.searchParams.get('state')!;
    const cb = await PUB(request(app).get('/v1/auth/google/callback').query({ code: 'abc', state }));
    return { cb, state, cookie: (cb.headers['set-cookie'] as unknown as string[] | undefined)?.[0] ?? '' };
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = APP_URL;
    const { migrate } = await import('../../src/cli/migrate.js');
    await migrate(ADMIN_URL!);
    admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query('TRUNCATE tenants, sources, evidence, documents, audit_log, admin_sessions, admin_login_states CASCADE');
    db = await import('../../src/lib/db.js');
    const { createApp } = await import('../../src/api/app.js');
    app = createApp({ adminToken: ADMIN_TOKEN, enqueueCollect: async () => 'j', googleAuth: cfg });
  });

  afterAll(async () => {
    await admin?.end();
    await db?.closeDb();
  });

  it('refuses the admin token on the public domain, accepts it privately', async () => {
    const pub = await PUB(request(app).get('/v1/admin/tenants').set('authorization', `Bearer ${ADMIN_TOKEN}`));
    expect(pub.status).toBe(401);
    expect(pub.body.error).toMatch(/public domain/);
    expect((await request(app).get('/v1/admin/tenants').set('authorization', `Bearer ${ADMIN_TOKEN}`)).status).toBe(200);
    expect((await PUB(request(app).get('/v1/admin/tenants'))).status).toBe(401);
    expect((await request(app).get('/v1/auth/config')).body).toEqual({ google: true });
  });

  it('signs in an allowed, verified Google account with a hardened session cookie', async () => {
    const { cb, cookie } = await signIn(() => ({ email: 'Peter@EduOS.vn' }), { returnTo: '#/admin/tenants' });
    expect(cb.status).toBe(302);
    expect(cb.headers.location).toBe('/#/admin/tenants');
    expect(cookie).toMatch(/^oig_admin=[\w-]{40,};/);
    for (const flag of ['HttpOnly', 'SameSite=Strict', 'Secure', 'Path=/']) expect(cookie).toContain(flag);
    const c = cookie.split(';')[0]!;
    expect((await PUB(request(app).get('/v1/auth/me').set('cookie', c))).body.email).toBe('peter@eduos.vn');
    expect((await PUB(request(app).get('/v1/admin/tenants').set('cookie', c))).status).toBe(200);
    // Only the hash is stored.
    const { rows } = await admin.query('SELECT token_hash FROM admin_sessions');
    expect(rows[0].token_hash).not.toBe(c.split('=')[1]);
    // Writes need the CSRF header; with it, the audit names the admin.
    const noHeader = await PUB(request(app).post('/v1/admin/tenants').set('cookie', c).send({ slug: 'csrf', name: 'x' }));
    expect(noHeader.status).toBe(403);
    const ok = await PUB(request(app).post('/v1/admin/tenants').set('cookie', c).set('x-oig-admin', '1').send({ slug: 'acme', name: 'Acme' }));
    expect(ok.status).toBe(201);
    const audit = await admin.query(`SELECT actor FROM audit_log WHERE action = 'tenant.create'`);
    expect(audit.rows[0].actor).toBe('admin:peter@eduos.vn');
  });

  it('rejects accounts not on the list, unverified emails, a wrong nonce and a replayed state', async () => {
    const notAllowed = await signIn(() => ({ email: 'someone@gmail.com' }));
    expect(notAllowed.cb.headers.location).toBe('/#/login?error=not_allowed');
    expect(notAllowed.cookie).toBe('');
    expect((await signIn(() => ({ email: 'peter@eduos.vn', email_verified: false }))).cb.headers.location).toBe('/#/login?error=invalid');
    expect((await signIn(() => ({ email: 'peter@eduos.vn', nonce: 'other' }))).cb.headers.location).toBe('/#/login?error=invalid');
    expect((await signIn(() => ({ email: 'peter@eduos.vn', aud: 'someone-else' }))).cb.headers.location).toBe('/#/login?error=invalid');
    const { state } = await signIn(() => ({ email: 'peter@eduos.vn' }));
    const replay = await PUB(request(app).get('/v1/auth/google/callback').query({ code: 'abc', state }));
    expect(replay.headers.location).toBe('/#/login?error=state');
    const denied = await admin.query(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'admin.login' AND decision = 'deny'`);
    expect(denied.rows[0].n).toBe(4);
  });

  it('never redirects outside the console after sign-in', async () => {
    const { cb } = await signIn(() => ({ email: 'peter@eduos.vn' }), { returnTo: 'https://evil.example/' });
    expect(cb.headers.location).toBe('/#/admin');
  });

  it('logs out (revoking the session) and expires idle or old sessions', async () => {
    const { cookie } = await signIn(() => ({ email: 'peter@eduos.vn' }));
    const c = cookie.split(';')[0]!;
    expect((await PUB(request(app).post('/v1/auth/logout').set('cookie', c))).status).toBe(403);
    const out = await PUB(request(app).post('/v1/auth/logout').set('cookie', c).set('x-oig-admin', '1'));
    expect(out.headers['set-cookie']![0]).toContain('Max-Age=0');
    expect((await PUB(request(app).get('/v1/admin/tenants').set('cookie', c))).status).toBe(401);

    const idle = (await signIn(() => ({ email: 'peter@eduos.vn' }))).cookie.split(';')[0]!;
    await admin.query(`UPDATE admin_sessions SET last_seen_at = now() - interval '3 hours' WHERE revoked_at IS NULL`);
    expect((await PUB(request(app).get('/v1/admin/tenants').set('cookie', idle))).status).toBe(401);
  });

  it('admin home summarises health and what needs doing, counts only', async () => {
    const h = await request(app).get('/v1/admin/home').set('authorization', `Bearer ${ADMIN_TOKEN}`);
    expect(h.status).toBe(200);
    expect(Object.keys(h.body)).toEqual(['activity', 'sources', 'tenants', 'packs', 'suggestions', 'todo']);
    const acme = h.body.tenants.find((t: any) => t.slug === 'acme');
    expect(acme).toMatchObject({ status: 'active', ready: expect.any(Number), checks: expect.any(Number) });
    // A tenant with no sources is flagged as a to-do.
    expect(h.body.todo.some((t: any) => t.text.startsWith('Acme:') && t.href === `#/admin/tenants/${acme.id}`)).toBe(true);
  });
});

