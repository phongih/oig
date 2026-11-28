import type { Redis } from 'ioredis';

export interface RateLimiter {
  /** Reserve a slot for `host`. Returns 0 if granted, else ms to wait. */
  acquire(host: string, minIntervalMs: number): Promise<number>;
}

export function createRedisRateLimiter(redis: Redis): RateLimiter {
  return {
    async acquire(host, minIntervalMs) {
      const key = `oig:rl:${host}`;
      const ok = await redis.set(key, '1', 'PX', minIntervalMs, 'NX');
      if (ok === 'OK') return 0;
      const ttl = await redis.pttl(key);
      return ttl > 0 ? ttl : minIntervalMs;
    },
  };
}

export function createMemoryRateLimiter(now: () => number = Date.now): RateLimiter {
  const until = new Map<string, number>();
  return {
    async acquire(host, minIntervalMs) {
      const t = now();
      const next = until.get(host) ?? 0;
      if (t >= next) {
        until.set(host, t + minIntervalMs);
        return 0;
      }
      return next - t;
    },
  };
}
