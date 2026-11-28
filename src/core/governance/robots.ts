import robotsParser from 'robots-parser';
import type { RawFetcher } from '../collection/raw-fetch.js';

export type RobotsVerdict =
  | { kind: 'allowed' }
  | { kind: 'disallowed' }
  | { kind: 'unreachable'; detail: string };

export interface RobotsProvider {
  check(url: string): Promise<RobotsVerdict>;
}

interface Entry {
  expires: number;
  /** null = no usable robots.txt (4xx) → full allow per RFC 9309 */
  robots: ReturnType<typeof robotsParser> | null;
  unreachable?: string;
}

/**
 * RFC 9309 semantics: 2xx → parse; 4xx → allow all; 5xx / network error →
 * unreachable (caller fails closed). Cached per origin.
 */
export function createRobotsProvider(opts: {
  fetcher: RawFetcher;
  userAgent: string;
  ttlMs?: number;
  now?: () => number;
}): RobotsProvider {
  const ttl = opts.ttlMs ?? 60 * 60 * 1000;
  const now = opts.now ?? Date.now;
  const cache = new Map<string, Entry>();
  const agentToken = opts.userAgent.split('/')[0] ?? opts.userAgent;

  async function load(origin: string): Promise<Entry> {
    const robotsUrl = `${origin}/robots.txt`;
    try {
      const res = await opts.fetcher(robotsUrl, { maxRedirects: 5, maxBytes: 512 * 1024 });
      if (res.status >= 200 && res.status < 300) {
        const text = new TextDecoder().decode(res.body);
        return { expires: now() + ttl, robots: robotsParser(robotsUrl, text) };
      }
      if (res.status >= 400 && res.status < 500) {
        return { expires: now() + ttl, robots: null };
      }
      return { expires: now() + 5 * 60_000, robots: null, unreachable: `robots.txt HTTP ${res.status}` };
    } catch (err) {
      return {
        expires: now() + 5 * 60_000,
        robots: null,
        unreachable: `robots.txt fetch failed: ${(err as Error).message}`,
      };
    }
  }

  return {
    async check(url) {
      const origin = new URL(url).origin;
      let entry = cache.get(origin);
      if (!entry || entry.expires <= now()) {
        entry = await load(origin);
        cache.set(origin, entry);
      }
      if (entry.unreachable) return { kind: 'unreachable', detail: entry.unreachable };
      if (!entry.robots) return { kind: 'allowed' };
      return entry.robots.isAllowed(url, agentToken) === false
        ? { kind: 'disallowed' }
        : { kind: 'allowed' };
    },
  };
}
