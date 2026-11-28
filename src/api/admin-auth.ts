import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { db } from '../lib/db.js';
import { logger } from '../lib/logger.js';
import { sha256Hex } from '../lib/hash.js';
import { recordAudit } from '../core/store/audit.js';

/**
 * Admin authentication.
 *
 *  - Console on the public domain: Google sign-in (OIDC authorization code +
 *    PKCE, state and nonce), restricted to an email allowlist. The session is a
 *    random token in an httpOnly, Secure, SameSite=Strict cookie; the database
 *    keeps only its hash. State-changing requests must also carry the
 *    `X-OIG-Admin: 1` header (a cross-site page cannot set it).
 *  - The static admin token is accepted only off the public domain (IAP tunnel,
 *    CLI). Requests through the public proxy carry X-OIG-Via and are refused a
 *    token, whatever its value.
 */

export interface GoogleAuthConfig {
  clientId: string;
  clientSecret: string;
  /** e.g. https://oig.eduos.vn — the redirect URI is {publicUrl}/v1/auth/google/callback */
  publicUrl: string;
  /** Lower-case emails allowed to administer OIG. */
  allowedEmails: string[];
  /** Exchange an authorization code for the ID token's claims. Injected in tests. */
  exchange?: (code: string, verifier: string, redirectUri: string) => Promise<IdClaims>;
}

export interface IdClaims { iss: string; aud: string | string[]; exp: number; nonce?: string; email?: string; email_verified?: boolean | string; sub: string }

export interface AdminIdentity { via: 'token' | 'google'; email: string | null }

declare module 'express-serve-static-core' {
  interface Request { admin?: AdminIdentity }
}

export const SESSION_COOKIE = 'oig_admin';
const SESSION_HOURS = 12;
const IDLE_MINUTES = 120;
const STATE_MINUTES = 10;
const GOOGLE_AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token';

const b64url = (b: Buffer) => b.toString('base64url');
const isPublic = (req: Request) => !!req.header('x-oig-via');
const isHttps = (req: Request) => req.header('x-forwarded-proto') === 'https' || req.secure;

export function readCookie(req: Request, name: string): string | null {
  for (const part of (req.header('cookie') ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

function cookie(req: Request, value: string, maxAgeSec: number) {
  return [`${SESSION_COOKIE}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${maxAgeSec}`, ...(isHttps(req) || isPublic(req) ? ['Secure'] : [])].join('; ');
}

export const actorOf = (req: Request) => (req.admin?.email ? `admin:${req.admin.email}` : 'admin');

/** Only console routes may be returned to after sign-in (no open redirect). */
const safeReturn = (v: unknown) => (typeof v === 'string' && /^#\/admin(\/[\w\-/?=&%.]*)?$/.test(v) ? v : '#/admin');

/** Small per-IP limiter for the sign-in endpoints (Nginx limits as well). */
function limiter(max: number, windowMs: number) {
  const hits = new Map<string, { n: number; until: number }>();
  return (req: Request, res: Response, next: NextFunction) => {
    const k = req.ip ?? 'unknown';
    const now = Date.now();
    const h = hits.get(k);
    if (!h || h.until < now) { hits.set(k, { n: 1, until: now + windowMs }); return next(); }
    if (++h.n > max) return res.status(429).json({ error: 'Quá nhiều lần đăng nhập; thử lại sau ít phút' });
    next();
  };
}

/** Production code exchange. The ID token comes straight from Google's token endpoint over TLS (OIDC Core 3.1.3.7). */
async function googleExchange(cfg: GoogleAuthConfig, code: string, verifier: string, redirectUri: string): Promise<IdClaims> {
  const res = await fetch(GOOGLE_TOKEN, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: cfg.clientId, client_secret: cfg.clientSecret, redirect_uri: redirectUri, grant_type: 'authorization_code', code_verifier: verifier }),
    signal: AbortSignal.timeout(10_000),
  });
  const body = (await res.json().catch(() => ({}))) as { id_token?: string; error?: string };
  if (!res.ok || !body.id_token) throw new Error(`token exchange failed (${res.status} ${body.error ?? ''})`.trim());
  const payload = body.id_token.split('.')[1];
  if (!payload) throw new Error('malformed id_token');
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as IdClaims;
}

export function validateClaims(c: IdClaims, cfg: GoogleAuthConfig, nonce: string): { ok: true; email: string } | { ok: false; reason: string } {
  if (c.iss !== 'https://accounts.google.com' && c.iss !== 'accounts.google.com') return { ok: false, reason: 'issuer' };
  const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
  if (!aud.includes(cfg.clientId)) return { ok: false, reason: 'audience' };
  if (!c.exp || c.exp * 1000 < Date.now()) return { ok: false, reason: 'expired' };
  if (!c.nonce || c.nonce !== nonce) return { ok: false, reason: 'nonce' };
  const verified = c.email_verified === true || c.email_verified === 'true';
  const email = (c.email ?? '').toLowerCase();
  if (!email || !verified) return { ok: false, reason: 'email not verified' };
  if (!cfg.allowedEmails.includes(email)) return { ok: false, reason: 'not allowed' };
  return { ok: true, email };
}

export function authRouter(cfg: GoogleAuthConfig | undefined): Router {
  const r = Router();
  const limit = limiter(20, 10 * 60_000);
  const fail = (res: Response, code: string) => res.redirect(302, `/#/login?error=${code}`);

  r.get('/config', (_req, res) => res.json({ google: !!cfg }));

  r.get('/google/start', limit, async (req, res) => {
    if (!cfg) return res.status(404).json({ error: 'Google sign-in is not configured' });
    const state = b64url(randomBytes(24)), nonce = b64url(randomBytes(24)), verifier = b64url(randomBytes(48));
    const challenge = b64url(createHash('sha256').update(verifier).digest());
    await db().query(`DELETE FROM admin_login_states WHERE created_at < now() - interval '${STATE_MINUTES} minutes'`);
    await db().query('INSERT INTO admin_login_states (state, nonce, verifier, return_to) VALUES ($1,$2,$3,$4)', [state, nonce, verifier, safeReturn(req.query.returnTo)]);
    const u = new URL(GOOGLE_AUTH);
    u.search = new URLSearchParams({
      client_id: cfg.clientId, redirect_uri: `${cfg.publicUrl}/v1/auth/google/callback`, response_type: 'code', scope: 'openid email',
      state, nonce, code_challenge: challenge, code_challenge_method: 'S256', prompt: 'select_account',
    }).toString();
    res.redirect(302, u.toString());
  });

  r.get('/google/callback', limit, async (req, res) => {
    if (!cfg) return res.status(404).json({ error: 'Google sign-in is not configured' });
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    if (!code || !state) return fail(res, 'cancelled');
    // One-time state: delete on read, and only if fresh.
    const { rows: [st] } = await db().query(
      `DELETE FROM admin_login_states WHERE state = $1 AND created_at >= now() - interval '${STATE_MINUTES} minutes' RETURNING nonce, verifier, return_to`, [state]);
    if (!st) return fail(res, 'state');
    let claims: IdClaims;
    try {
      const redirectUri = `${cfg.publicUrl}/v1/auth/google/callback`;
      claims = await (cfg.exchange ?? ((c, v, u) => googleExchange(cfg, c, v, u)))(code, st.verifier, redirectUri);
    } catch (e) {
      logger.warn({ err: (e as Error).message }, 'google sign-in: code exchange failed');
      return fail(res, 'exchange');
    }
    const v = validateClaims(claims, cfg, st.nonce);
    if (!v.ok) {
      await recordAudit(db(), { actor: 'admin', action: 'admin.login', decision: 'deny', reason: v.reason, detail: { email: claims.email ?? null, ip: req.ip } });
      return fail(res, v.reason === 'not allowed' ? 'not_allowed' : 'invalid');
    }
    const token = b64url(randomBytes(32));
    await db().query(
      `INSERT INTO admin_sessions (token_hash, email, expires_at, ip, user_agent) VALUES ($1,$2, now() + interval '${SESSION_HOURS} hours', $3, $4)`,
      [sha256Hex(token), v.email, req.ip ?? null, (req.header('user-agent') ?? '').slice(0, 300)]);
    await recordAudit(db(), { actor: `admin:${v.email}`, action: 'admin.login', decision: 'allow', detail: { ip: req.ip } });
    res.setHeader('Set-Cookie', cookie(req, token, SESSION_HOURS * 3600));
    res.redirect(302, `/${st.return_to ?? '#/admin'}`);
  });

  r.get('/me', async (req, res) => {
    const s = await sessionFor(req);
    if (!s) return res.status(401).json({ error: 'not signed in' });
    res.json({ email: s.email, expiresAt: s.expires_at });
  });

  r.post('/logout', async (req, res) => {
    if (req.header('x-oig-admin') !== '1') return res.status(403).json({ error: 'missing X-OIG-Admin header' });
    const t = readCookie(req, SESSION_COOKIE);
    if (t) {
      const { rows: [s] } = await db().query('UPDATE admin_sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL RETURNING email', [sha256Hex(t)]);
      if (s) await recordAudit(db(), { actor: `admin:${s.email}`, action: 'admin.logout' });
    }
    res.setHeader('Set-Cookie', cookie(req, '', 0));
    res.json({ ok: true });
  });

  return r;
}

async function sessionFor(req: Request): Promise<{ email: string; expires_at: Date } | null> {
  const t = readCookie(req, SESSION_COOKIE);
  if (!t || t.length > 100) return null;
  const { rows: [s] } = await db().query(
    `UPDATE admin_sessions SET last_seen_at = now()
      WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()
        AND last_seen_at > now() - interval '${IDLE_MINUTES} minutes'
      RETURNING email, expires_at`, [sha256Hex(t)]);
  return s ?? null;
}

/** Guards /v1/admin: the admin token (never via the public proxy) or a Google session. */
export function requireAdmin(adminToken: string | undefined, cfg: GoogleAuthConfig | undefined) {
  const expected = adminToken && adminToken.length >= 32 ? Buffer.from(adminToken) : null;
  return async (req: Request, res: Response, next: NextFunction) => {
    const m = /^Bearer\s+(\S+)$/i.exec(req.header('authorization') ?? '');
    if (m) {
      if (isPublic(req)) return res.status(401).json({ error: 'Admin token is not accepted on the public domain; sign in with Google' });
      if (!expected) return res.status(503).json({ error: 'admin token disabled (OIG_ADMIN_TOKEN unset or < 32 chars)' });
      const got = Buffer.from(m[1]!);
      if (got.length !== expected.length || !timingSafeEqual(got, expected)) return res.status(401).json({ error: 'invalid admin token' });
      req.admin = { via: 'token', email: null };
      return next();
    }
    if (cfg && readCookie(req, SESSION_COOKIE)) {
      const s = await sessionFor(req);
      if (!s) return res.status(401).json({ error: 'Phiên đăng nhập đã hết hạn; đăng nhập lại' });
      if (!['GET', 'HEAD'].includes(req.method) && req.header('x-oig-admin') !== '1') return res.status(403).json({ error: 'missing X-OIG-Admin header' });
      req.admin = { via: 'google', email: s.email };
      return next();
    }
    return res.status(401).json({ error: expected || cfg ? 'admin sign-in required' : 'admin API disabled' });
  };
}

/** From env: all three Google settings or none. */
export function googleAuthFromEnv(env: Record<string, string | undefined>): GoogleAuthConfig | undefined {
  const { OIG_GOOGLE_CLIENT_ID: id, OIG_GOOGLE_CLIENT_SECRET: secret, OIG_PUBLIC_URL: url, OIG_ADMIN_EMAILS: emails } = env;
  if (!id && !secret) return undefined;
  if (!id || !secret || !url || !emails) throw new Error('Google sign-in needs OIG_GOOGLE_CLIENT_ID, OIG_GOOGLE_CLIENT_SECRET, OIG_PUBLIC_URL and OIG_ADMIN_EMAILS');
  if (!/^https:\/\//.test(url)) throw new Error('OIG_PUBLIC_URL must be https://');
  const allowedEmails = emails.split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
  if (!allowedEmails.length) throw new Error('OIG_ADMIN_EMAILS is empty');
  return { clientId: id, clientSecret: secret, publicUrl: url.replace(/\/+$/, ''), allowedEmails };
}
