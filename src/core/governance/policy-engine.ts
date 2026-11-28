import type { PolicyDecision, Source } from '../types.js';
import type { NetworkGuard } from './network-guard.js';
import type { RateLimiter } from './rate-limiter.js';
import type { RobotsProvider } from './robots.js';

export interface FetchRequest {
  source: Source;
  url: string;
  /** Hop number in a redirect chain (0 = initial). */
  hop?: number;
}

export interface PolicyDeps {
  robots: RobotsProvider;
  rateLimiter: RateLimiter;
  network: NetworkGuard;
  defaultMinIntervalMs: number;
  now?: () => Date;
}

export interface PolicyResult extends PolicyDecision {
  /** Set when denied by rate limit: caller should retry after this many ms. */
  retryAfterMs?: number;
}

/**
 * ADR-001 §2.4. Rules run in order; the first deny wins. Rate limiting runs
 * last so a denied request never consumes a politeness slot.
 */
export function createPolicyEngine(deps: PolicyDeps) {
  const now = deps.now ?? (() => new Date());

  const result = (decision: 'allow' | 'deny', rule: string, reason: string, extra: Partial<PolicyResult> = {}): PolicyResult => ({
    decision, rule, reason, evaluatedAt: now().toISOString(), ...extra,
  });

  function allowedHosts(source: Source): Set<string> {
    const extra = Array.isArray(source.config.allowedHosts) ? source.config.allowedHosts : [];
    return new Set([source.host, ...extra.filter((h): h is string => typeof h === 'string').map((h) => h.toLowerCase())]);
  }

  return {
    async evaluate(req: FetchRequest): Promise<PolicyResult> {
      const { source } = req;

      if (!source.enabled) return result('deny', 'source_enabled', 'source is disabled');

      let url: URL;
      try {
        url = new URL(req.url);
      } catch {
        return result('deny', 'url_valid', 'invalid URL');
      }
      if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        return result('deny', 'protocol', `protocol ${url.protocol} not permitted`);
      }
      if (url.username || url.password) {
        return result('deny', 'no_credentials_in_url', 'credentials in URL are not permitted');
      }

      const host = url.hostname.toLowerCase();
      if (!allowedHosts(source).has(host)) {
        return result('deny', 'source_allowlist', `host ${host} is not registered for this source`);
      }

      if (source.kind === 'browser' && !source.allowBrowser) {
        return result('deny', 'collection_method', 'browser collection is not enabled for this source');
      }

      const netReason = await deps.network.check(url.hostname);
      if (netReason) return result('deny', 'network_guard', netReason);

      if (source.respectRobots) {
        const verdict = await deps.robots.check(url.toString());
        if (verdict.kind === 'disallowed') {
          return result('deny', 'robots_txt', `robots.txt disallows ${url.pathname}`);
        }
        if (verdict.kind === 'unreachable') {
          return result('deny', 'robots_txt', `${verdict.detail}; failing closed`);
        }
      } else if (source.category !== 'authorized') {
        return result('deny', 'robots_txt', 'robots.txt may only be skipped for authorized sources');
      }

      // Redirect hops belong to the request that already took the slot.
      const interval = source.minIntervalMs ?? deps.defaultMinIntervalMs;
      const waitMs = (req.hop ?? 0) > 0 ? 0 : await deps.rateLimiter.acquire(host, interval);
      if (waitMs > 0) {
        return result('deny', 'rate_limit', `host ${host} rate limited`, { retryAfterMs: waitMs });
      }

      return result('allow', 'all', 'all policy rules passed');
    },
  };
}

export type PolicyEngine = ReturnType<typeof createPolicyEngine>;
