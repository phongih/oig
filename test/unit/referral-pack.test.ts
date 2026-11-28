import { describe, expect, it } from 'vitest';
import { referralPack } from '../../src/packs/referral/index.js';
import type { NormalizedDocument } from '../../src/core/types.js';

const doc = (bodyText: string, metadata: Record<string, unknown> = {}): NormalizedDocument => ({
  id: 'd1', sourceId: 's1', canonicalUrl: 'https://example.com/post', title: 'Post', bodyText, author: null,
  publishedAt: null, language: null, nearDuplicateOf: null, firstSeenAt: new Date(), metadata,
});
const ctx = (config: Record<string, unknown> = {}) => ({ tenantId: 't', llm: { complete: async () => ({ status: 'skipped' as const, reason: 'no_provider' as const }) }, config, source: { id: 's1', name: 'Ex', url: 'https://example.com', category: 'web' as const, kind: 'rss' as const } });

describe('referral pack', () => {
  it('extracts and normalizes default-pattern links, deduplicating within a document', async () => {
    const out = await referralPack.classify(
      doc('Try https://www.claude.ai/referral/AbC123xyz). Again: http://claude.ai/referral/AbC123xyz?utm=1'),
      ctx(),
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ type: 'referral_link', signalKey: 'https://claude.ai/referral/AbC123xyz' });
    expect(out[0]!.context).toContain('Try');
  });

  it('scans links extracted from HTML pages', async () => {
    const out = await referralPack.classify(doc('no inline links', { links: ['https://claude.ai/referral/zzzz9999'] }), ctx());
    expect(out.map((s) => s.signalKey)).toEqual(['https://claude.ai/referral/zzzz9999']);
  });

  it('uses tenant-configured patterns instead of defaults', async () => {
    const out = await referralPack.classify(doc('code: https://example.org/invite/QQ11 and https://claude.ai/referral/AbC123xyz'), ctx({ patterns: [String.raw`https://example\.org/invite/\w+`] }));
    expect(out.map((s) => s.signalKey)).toEqual(['https://example.org/invite/QQ11']);
  });

  it('rejects invalid configuration', () => {
    expect(() => referralPack.validateConfig!({ patterns: ['(unclosed'] })).toThrow();
  });
});
