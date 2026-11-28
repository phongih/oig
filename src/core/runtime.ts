import { config } from '../lib/config.js';
import { createRawFetcher, type RawFetcher } from './collection/raw-fetch.js';
import { createGuardedLookup, createNetworkGuard } from './governance/network-guard.js';
import { createPolicyEngine, type PolicyEngine } from './governance/policy-engine.js';
import type { RateLimiter } from './governance/rate-limiter.js';
import { createRobotsProvider } from './governance/robots.js';

export interface Runtime {
  policy: PolicyEngine;
  raw: RawFetcher;
}

export function createRuntime(rateLimiter: RateLimiter): Runtime {
  const cfg = config();
  const raw = createRawFetcher({
    userAgent: cfg.OIG_USER_AGENT,
    timeoutMs: cfg.OIG_FETCH_TIMEOUT_MS,
    maxBytes: cfg.OIG_FETCH_MAX_BYTES,
    lookup: createGuardedLookup({ allowPrivate: cfg.OIG_ALLOW_PRIVATE_NETWORKS }),
  });
  const network = createNetworkGuard({ allowPrivate: cfg.OIG_ALLOW_PRIVATE_NETWORKS });
  // robots.txt fetches must pass the same network guard as normal fetches.
  const guardedRaw: RawFetcher = async (url, opts) => {
    const reason = await network.check(new URL(url).hostname);
    if (reason) throw new Error(reason);
    return raw(url, opts);
  };
  const robots = createRobotsProvider({ fetcher: guardedRaw, userAgent: cfg.OIG_USER_AGENT });
  const policy = createPolicyEngine({
    robots,
    rateLimiter,
    network,
    defaultMinIntervalMs: cfg.OIG_DEFAULT_MIN_INTERVAL_MS,
  });
  return { policy, raw };
}
