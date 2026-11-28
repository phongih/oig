import { describe, expect, it } from 'vitest';
import { parseFeed } from '../../src/adapters/rss.js';
import { parsePage } from '../../src/adapters/http-page.js';

const rss = `<?xml version="1.0"?><rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>T</title>
<item><title>Hello &amp; welcome</title><link>https://example.com/p/1?utm_source=rss</link><guid>p-1</guid>
<pubDate>Tue, 24 Nov 2026 10:00:00 GMT</pubDate><description><![CDATA[<p>First <b>post</b></p><script>x()</script>]]></description></item>
<item><title>Second</title><link>https://example.com/p/2</link><content:encoded><![CDATA[<p>Body two</p>]]></content:encoded></item>
</channel></rss>`;

const atom = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>A</title>
<entry><id>tag:example.com,2026:1</id><title>Atom one</title><link rel="alternate" href="https://example.com/a/1"/>
<updated>2026-11-20T00:00:00Z</updated><summary type="html">&lt;p&gt;Sum&lt;/p&gt;</summary><author><name>Ann</name></author></entry></feed>`;

describe('parseFeed', () => {
  it('parses RSS 2.0 items, strips HTML and scripts', () => {
    const items = parseFeed(rss);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ externalId: 'p-1', title: 'Hello & welcome', bodyText: 'First post' });
    expect(items[0]!.publishedAt?.toISOString()).toBe('2026-11-24T10:00:00.000Z');
    expect(items[1]).toMatchObject({ externalId: 'https://example.com/p/2', bodyText: 'Body two' });
  });
  it('parses Atom entries', () => {
    const [e] = parseFeed(atom);
    expect(e).toMatchObject({ externalId: 'tag:example.com,2026:1', url: 'https://example.com/a/1', title: 'Atom one', bodyText: 'Sum', author: 'Ann' });
  });
  it('rejects non-feeds', () => {
    expect(() => parseFeed('<html></html>')).toThrow(/not an RSS/);
  });
});

describe('parsePage', () => {
  it('extracts title, canonical, body text and absolute links', () => {
    const p = parsePage(
      `<html><head><title>Page</title><link rel="canonical" href="/canon"></head><body><nav>x</nav><main><h1>Hi</h1><p>Text <a href="/r/abc">link</a></p></main></body></html>`,
      'https://example.com/page?x=1',
    );
    expect(p.title).toBe('Page');
    expect(p.url).toBe('https://example.com/canon');
    expect(p.bodyText).toContain('Hi');
    expect(p.metadata!.links).toEqual(['https://example.com/r/abc']);
  });
});
