import { describe, expect, it } from 'vitest';
import { createGuardedContext, PolicyDeniedError } from '../../src/core/collection/guarded-client.js';
import type { PolicyEngine } from '../../src/core/governance/policy-engine.js';
import type { FetchResult, Source } from '../../src/core/types.js';
import { referralPack } from '../../src/packs/referral/index.js';

const src = (over: Partial<Source> = {}): Source => ({
  id: 's', kind: 'api', category: 'community', name: 'n', url: 'https://a.example/x', host: 'a.example', enabled: true,
  fetchIntervalMinutes: 60, minIntervalMs: null, allowBrowser: false, respectRobots: true, retentionDays: 90,
  config: { allowedHosts: ['b.example'] }, ...over,
});
const allowAll = { evaluate: async () => ({ decision: 'allow', rule: 'all', reason: 'ok', evaluatedAt: '' }) } as unknown as PolicyEngine;
const res = (over: Partial<FetchResult> = {}): FetchResult => ({ url: '', finalUrl: '', status: 200, contentType: null, headers: {}, body: new Uint8Array(), fetchedAt: new Date(), ...over });

describe('credential guard', () => {
  it('refuses to send credentials for non-authorized sources and records the denial', async () => {
    const recorded: string[] = [];
    const ctx = createGuardedContext({ source: src(), policy: allowAll, raw: async () => res(), record: async (e) => { recorded.push(e.decision.rule); } });
    const err = await ctx.fetch('https://a.example/x', { headers: { Authorization: 'Bearer t' } }).catch((e) => e);
    expect(err).toBeInstanceOf(PolicyDeniedError);
    expect(err.decision.rule).toBe('no_credentials');
    expect(recorded).toEqual(['no_credentials']);
  });

  it('strips credentials when a redirect leaves the original host', async () => {
    const seen: { url: string; auth?: string }[] = [];
    const raw = async (url: string, o?: { headers?: Record<string, string> }) => {
      seen.push({ url, auth: o?.headers?.authorization });
      return url.includes('a.example') ? res({ status: 302, headers: { location: 'https://b.example/y' } }) : res();
    };
    const ctx = createGuardedContext({ source: src({ category: 'authorized' }), policy: allowAll, raw, record: async () => {} });
    await ctx.fetch('https://a.example/x', { headers: { authorization: 'Bearer t' } });
    expect(seen).toEqual([{ url: 'https://a.example/x', auth: 'Bearer t' }, { url: 'https://b.example/y', auth: undefined }]);
  });

  it('does not follow redirects for POST', async () => {
    let calls = 0;
    const ctx = createGuardedContext({
      source: src({ category: 'authorized' }), policy: allowAll, record: async () => {},
      raw: async () => { calls++; return res({ status: 302, headers: { location: 'https://a.example/z' } }); },
    });
    expect((await ctx.fetch('https://a.example/x', { method: 'POST', body: 'x' })).status).toBe(302);
    expect(calls).toBe(1);
  });
});

describe('referral pack v2 pattern', () => {
  const ctx = { tenantId: 't', llm: { complete: async () => ({ status: 'skipped' as const, reason: 'no_provider' as const }) }, config: {}, source: { id: 's', name: 'n', url: 'u', category: 'web' as const, kind: 'rss' as const } };
  const doc = (bodyText: string, publishedAt: Date | null = null) => ({ id: 'd', sourceId: 's', canonicalUrl: null, title: null, bodyText, author: null, publishedAt, language: null, nearDuplicateOf: null, firstSeenAt: new Date(), metadata: {} });

  it('matches bare links (no scheme) and markdown links, normalizing to https', async () => {
    const out = await referralPack.classify(doc('mine: claude.ai/referral/Bare_123 and [here](https://www.claude.ai/referral/Md-4567)'), ctx);
    expect(out.map((s) => s.signalKey)).toEqual(['https://claude.ai/referral/Bare_123', 'https://claude.ai/referral/Md-4567']);
  });

  it('does not match look-alike domains', async () => {
    expect(await referralPack.classify(doc('notclaude.ai/referral/XXXX9999 fakeclaude.ai/referral/YYYY8888'), ctx)).toEqual([]);
  });

  it('carries the post time as eventAt', async () => {
    const t = new Date('2026-11-27T10:00:00Z');
    const [s] = await referralPack.classify(doc('claude.ai/referral/TIME1234', t), ctx);
    expect(s!.eventAt).toEqual(t);
  });
});
