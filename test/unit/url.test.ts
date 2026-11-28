import { describe, expect, it } from 'vitest';
import { canonicalizeUrl } from '../../src/lib/url.js';

describe('canonicalizeUrl', () => {
  it('removes tracking params, fragments, default ports and trailing slash; sorts params', () => {
    expect(canonicalizeUrl('HTTPS://Example.COM:443/a/b/?utm_source=x&z=1&a=2#frag')).toBe('https://example.com/a/b?a=2&z=1');
  });
  it('resolves relative URLs against a base', () => {
    expect(canonicalizeUrl('/post/1', 'https://example.com/feed')).toBe('https://example.com/post/1');
  });
  it('keeps the root slash', () => {
    expect(canonicalizeUrl('https://example.com/')).toBe('https://example.com/');
  });
});
