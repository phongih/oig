import type { NextFunction, Request, Response } from 'express';
import type { Redis } from 'ioredis';

/** Fixed-window request quota per API key. */
export interface ApiQuota {
  readonly limit: number;
  readonly windowMs: number;
  hit(key: string): Promise<{ allowed: boolean; remaining: number; resetMs: number }>;
}

export function createRedisQuota(redis: Redis, limit: number, windowMs = 60_000): ApiQuota {
  return {
    limit, windowMs,
    async hit(key) {
      const k = `oig:quota:${key}:${Math.floor(Date.now() / windowMs)}`;
      const [[, n], [, ttl]] = (await redis.multi().incr(k).pexpire(k, windowMs, 'NX').pttl(k).exec()) as [unknown, number][] as any;
      const count = Number(n);
      return { allowed: count <= limit, remaining: Math.max(0, limit - count), resetMs: Number(ttl) > 0 ? Number(ttl) : windowMs };
    },
  };
}

export function createMemoryQuota(limit: number, windowMs = 60_000, now: () => number = Date.now): ApiQuota {
  const counts = new Map<string, { window: number; n: number }>();
  return {
    limit, windowMs,
    async hit(key) {
      const t = now();
      const window = Math.floor(t / windowMs);
      const c = counts.get(key);
      const n = c && c.window === window ? c.n + 1 : 1;
      counts.set(key, { window, n });
      return { allowed: n <= limit, remaining: Math.max(0, limit - n), resetMs: (window + 1) * windowMs - t };
    },
  };
}

/** After requireTenant: one quota per API key; RateLimit-* headers on every answer, 429 with Retry-After when spent. */
export function quotaMiddleware(quota: ApiQuota | undefined) {
  return async (req: Request, res: Response, next: NextFunction) => {
    if (!quota || !req.tenant) return next();
    let r;
    try {
      r = await quota.hit(req.tenant.apiKeyId);
    } catch {
      return next(); // quota store down: serve rather than fail every consumer
    }
    const reset = Math.ceil(r.resetMs / 1000);
    res.setHeader('RateLimit-Limit', String(quota.limit));
    res.setHeader('RateLimit-Remaining', String(r.remaining));
    res.setHeader('RateLimit-Reset', String(reset));
    if (!r.allowed) {
      res.setHeader('Retry-After', String(reset));
      return res.status(429).json({ error: { code: 'rate_limited', message: `Vượt ${quota.limit} request mỗi ${quota.windowMs / 1000} giây cho key này; thử lại sau ${reset} giây` } });
    }
    next();
  };
}
