import { describe, expect, it } from 'vitest';
import { createPolicyEngine } from '../../src/core/governance/policy-engine.js';
import { createMemoryRateLimiter } from '../../src/core/governance/rate-limiter.js';
import type { RobotsProvider, RobotsVerdict } from '../../src/core/governance/robots.js';
import type { NetworkGuard } from '../../src/core/governance/network-guard.js';
import type { Source } from '../../src/core/types.js';

const source = (over: Partial<Source> = {}): Source => ({
  id: 's1', kind: 'rss', category: 'web', name: 'Example', url: 'https://example.com/feed.xml', host: 'example.com',
  enabled: true, fetchIntervalMinutes: 60, minIntervalMs: null, allowBrowser: false, respectRobots: true,
  retentionDays: 90, config: {}, ...over,
});

function engine(opts: { robots?: RobotsVerdict; net?: string | null; clock?: { t: number } } = {}) {
  const clock = opts.clock ?? { t: 0 };
  const robots: RobotsProvider = { check: async () => opts.robots ?? { kind: 'allowed' } };
  const network: NetworkGuard = { check: async () => opts.net ?? null };
  return createPolicyEngine({ robots, network, rateLimiter: createMemoryRateLimiter(() => clock.t), defaultMinIntervalMs: 5000 });
}

describe('PolicyEngine', () => {
  it('allows a registered host that passes every rule', async () => {
    const d = await engine().evaluate({ source: source(), url: 'https://example.com/feed.xml' });
    expect(d.decision).toBe('allow');
  });

  it('denies disabled sources', async () => {
    const d = await engine().evaluate({ source: source({ enabled: false }), url: 'https://example.com/feed.xml' });
    expect(d).toMatchObject({ decision: 'deny', rule: 'source_enabled' });
  });

  it('denies hosts outside the source allowlist (e.g. redirect to another site)', async () => {
    const d = await engine().evaluate({ source: source(), url: 'https://evil.test/x' });
    expect(d).toMatchObject({ decision: 'deny', rule: 'source_allowlist' });
  });

  it('accepts extra hosts listed in config.allowedHosts', async () => {
    const d = await engine().evaluate({ source: source({ config: { allowedHosts: ['cdn.example.com'] } }), url: 'https://cdn.example.com/a' });
    expect(d.decision).toBe('allow');
  });

  it('denies non-http protocols and credentials in URL', async () => {
    expect((await engine().evaluate({ source: source(), url: 'file:///etc/passwd' })).rule).toBe('protocol');
    expect((await engine().evaluate({ source: source(), url: 'https://u:p@example.com/' })).rule).toBe('no_credentials_in_url');
  });

  it('denies browser collection unless explicitly enabled', async () => {
    const d = await engine().evaluate({ source: source({ kind: 'browser' }), url: 'https://example.com/' });
    expect(d).toMatchObject({ decision: 'deny', rule: 'collection_method' });
  });

  it('denies private network targets', async () => {
    const d = await engine({ net: 'resolves to 10.0.0.1' }).evaluate({ source: source(), url: 'https://example.com/' });
    expect(d).toMatchObject({ decision: 'deny', rule: 'network_guard' });
  });

  it('respects robots.txt disallow and fails closed when robots is unreachable', async () => {
    expect((await engine({ robots: { kind: 'disallowed' } }).evaluate({ source: source(), url: 'https://example.com/a' })).rule).toBe('robots_txt');
    const d = await engine({ robots: { kind: 'unreachable', detail: 'HTTP 503' } }).evaluate({ source: source(), url: 'https://example.com/a' });
    expect(d.decision).toBe('deny');
    expect(d.reason).toMatch(/failing closed/);
  });

  it('only lets authorized sources skip robots.txt', async () => {
    const e = engine({ robots: { kind: 'disallowed' } });
    expect((await e.evaluate({ source: source({ respectRobots: false }), url: 'https://example.com/a' })).decision).toBe('deny');
    expect((await e.evaluate({ source: source({ respectRobots: false, category: 'authorized' }), url: 'https://example.com/a' })).decision).toBe('allow');
  });

  it('rate limits per host and reports retry delay; redirect hops do not consume slots', async () => {
    const clock = { t: 1000 };
    const e = engine({ clock });
    expect((await e.evaluate({ source: source(), url: 'https://example.com/1' })).decision).toBe('allow');
    expect((await e.evaluate({ source: source(), url: 'https://example.com/1', hop: 1 })).decision).toBe('allow');
    const d = await e.evaluate({ source: source(), url: 'https://example.com/2' });
    expect(d).toMatchObject({ decision: 'deny', rule: 'rate_limit', retryAfterMs: 5000 });
    clock.t += 5000;
    expect((await e.evaluate({ source: source(), url: 'https://example.com/2' })).decision).toBe('allow');
  });

  it('does not consume a rate slot when an earlier rule denies', async () => {
    const verdict: { v: RobotsVerdict } = { v: { kind: 'disallowed' } };
    const e = createPolicyEngine({
      robots: { check: async () => verdict.v },
      network: { check: async () => null },
      rateLimiter: createMemoryRateLimiter(() => 0),
      defaultMinIntervalMs: 5000,
    });
    expect((await e.evaluate({ source: source(), url: 'https://example.com/private' })).rule).toBe('robots_txt');
    verdict.v = { kind: 'allowed' };
    expect((await e.evaluate({ source: source(), url: 'https://example.com/public' })).decision).toBe('allow');
  });
});
