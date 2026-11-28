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

/** Resolve the bearer key; null when missing, malformed, revoked, or the tenant is suspended. */
export async function resolveTenantKey(req: Request): Promise<{ tenant_id: string; api_key_id: string; scopes: string[] } | 'missing' | null> {
  const key = bearer(req);
  if (!key || !key.startsWith('oig_')) return 'missing';
  const { rows } = await db().query('SELECT tenant_id, api_key_id, scopes FROM oig_resolve_api_key($1)', [sha256Hex(key)]);
  return rows[0] ?? null;
}

export async function requireTenant(req: Request, res: Response, next: NextFunction) {
  const row = await resolveTenantKey(req);
  if (row === 'missing') return res.status(401).json({ error: 'missing or malformed API key' });
  if (!row) return res.status(401).json({ error: 'invalid API key' });
  attachTenant(req, row);
  next();
}

export function attachTenant(req: Request, row: { tenant_id: string; api_key_id: string; scopes: string[] }) {
  req.tenant = { tenantId: row.tenant_id, apiKeyId: row.api_key_id, scopes: row.scopes };
  // Record usage at most every 5 minutes per key; never blocks the request.
  void withTenant(row.tenant_id, (tx) =>
    tx.query(
      `UPDATE api_keys SET last_used_at = now()
        WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '5 minutes')`,
      [row.api_key_id],
    ),
  ).catch((err) => logger.warn({ err }, 'could not record API key usage'));
}

export function requireScope(scope: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.tenant?.scopes.includes(scope)) return res.status(403).json({ error: `scope '${scope}' required` });
    next();
  };
}
