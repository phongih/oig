import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGuardedLookup } from '../../src/core/governance/network-guard.js';
import { createRawFetcher } from '../../src/core/collection/raw-fetch.js';
import { referralPack, safeMatchAll } from '../../src/packs/referral/index.js';

describe('connect-time DNS guard (anti DNS-rebinding)', () => {
  let port: number;
  const server = createServer((_q, r) => r.end('secret internal data'));
  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => server.close());

  it('refuses to connect when a hostname resolves to a private address, even if policy already passed', async () => {
    // Simulates rebinding: the policy step is bypassed entirely; only the socket guard stands.
    const raw = createRawFetcher({ userAgent: 't', timeoutMs: 3000, maxBytes: 1e6, lookup: createGuardedLookup({ allowPrivate: false }) });
    const err = await raw(`http://localhost:${port}/`).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String(err.cause?.message ?? err.message)).toMatch(/non-public address/);
  });

  it('connects normally when private networks are explicitly allowed (tests only)', async () => {
    const raw = createRawFetcher({ userAgent: 't', timeoutMs: 3000, maxBytes: 1e6, lookup: createGuardedLookup({ allowPrivate: true }) });
    const r = await raw(`http://localhost:${port}/`);
    expect(r.status).toBe(200);
  });

  it('enforces the byte cap while streaming', async () => {
    const raw = createRawFetcher({ userAgent: 't', timeoutMs: 3000, maxBytes: 5, lookup: createGuardedLookup({ allowPrivate: true }) });
    await expect(raw(`http://localhost:${port}/`)).rejects.toThrow(/bytes|limit/);
  });
});

describe('tenant regex sandbox (anti ReDoS)', () => {
  it('abandons a catastrophic-backtracking pattern within the time budget', () => {
    const evil = '(a+)+$';
    const text = 'a'.repeat(40) + '!';
    const t0 = Date.now();
    expect(safeMatchAll(evil, text, 100)).toBeNull();
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('still returns matches with positions for normal patterns', () => {
    expect(safeMatchAll(String.raw`x\d`, 'ax1 bx2')).toEqual([{ match: 'x1', index: 1 }, { match: 'x2', index: 5 }]);
  });

  it('skips only the bad pattern; other patterns in the same config still produce signals', async () => {
    const out = await referralPack.classify(
      { id: 'd', sourceId: 's', canonicalUrl: null, title: null, bodyText: 'a'.repeat(40) + '! https://example.org/invite/OK1', author: null, publishedAt: null, language: null, nearDuplicateOf: null, firstSeenAt: new Date(), metadata: {} },
      { tenantId: 't', llm: { complete: async () => ({ status: 'skipped', reason: 'no_provider' }) }, config: { patterns: ['(a+)+$', String.raw`https://example\.org/invite/\w+`] }, source: { id: 's', name: 'n', url: 'u', category: 'web', kind: 'rss' } },
    );
    expect(out.map((s) => s.signalKey)).toEqual(['https://example.org/invite/OK1']);
  });
});
