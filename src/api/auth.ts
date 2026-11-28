import { timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { db, withTenant } from '../lib/db.js';
import { logger } from '../lib/logger.js';
import { sha256Hex } from '../lib/hash.js';

export interface TenantAuth {
  tenantId: string;
  apiKeyId: string;
  scopes: string[];
}

declare module 'express-serve-static-core' {
  interface Request {
    tenant?: TenantAuth;
  }
}

function bearer(req: Request): string | null {
  const h = req.header('authorization') ?? '';
  const m = /^Bearer\s+(\S+)$/i.exec(h);
  return m?.[1] ?? null;
}

export async function requireTenant(req: Request, res: Response, next: NextFunction) {
  const key = bearer(req);
  if (!key || !key.startsWith('oig_')) return res.status(401).json({ error: 'missing or malformed API key' });
  const { rows } = await db().query('SELECT tenant_id, api_key_id, scopes FROM oig_resolve_api_key($1)', [sha256Hex(key)]);
  const row = rows[0];
  if (!row) return res.status(401).json({ error: 'invalid API key' });
  req.tenant = { tenantId: row.tenant_id, apiKeyId: row.api_key_id, scopes: row.scopes };
  // Record usage at most every 5 minutes per key; never blocks the request.
  void withTenant(row.tenant_id, (tx) =>
    tx.query(
      `UPDATE api_keys SET last_used_at = now()
        WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '5 minutes')`,
      [row.api_key_id],
    ),
  ).catch((err) => logger.warn({ err }, 'could not record API key usage'));
  next();
}

export function requireScope(scope: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.tenant?.scopes.includes(scope)) return res.status(403).json({ error: `scope '${scope}' required` });
    next();
  };
}

export function requireAdmin(adminToken: string | undefined) {
  const expected = adminToken ? Buffer.from(adminToken) : null;
  return (req: Request, res: Response, next: NextFunction) => {
    if (!expected || expected.length < 32) return res.status(503).json({ error: 'admin API disabled (OIG_ADMIN_TOKEN unset or < 32 chars)' });
    const got = Buffer.from(bearer(req) ?? '');
    if (got.length !== expected.length || !timingSafeEqual(got, expected)) {
      return res.status(401).json({ error: 'invalid admin token' });
    }
    next();
  };
}
