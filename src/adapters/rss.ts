import { XMLParser } from 'fast-xml-parser';
import type { FetchResult, ParsedItem, Source, SourceAdapter } from '../core/types.js';
import { decodeBody, htmlToText } from '../lib/text.js';
import { hrefsIn } from '../core/discovery/candidates.js';

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  processEntities: true,
  htmlEntities: true,
  isArray: (name) => ['item', 'entry', 'link', 'category'].includes(name),
});

function text(v: unknown): string | undefined {
  if (v == null) return undefined;
  if (typeof v === 'string' || typeof v === 'number') return String(v);
  if (typeof v === 'object' && '#text' in (v as Record<string, unknown>)) {
    return String((v as Record<string, unknown>)['#text']);
  }
  return undefined;
}

function date(v: unknown): Date | undefined {
  const s = text(v);
  if (!s) return undefined;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

function atomLink(links: unknown): string | undefined {
  if (!Array.isArray(links)) return text(links);
  const pick =
    links.find((l) => typeof l === 'object' && (l['@_rel'] ?? 'alternate') === 'alternate') ?? links[0];
  return typeof pick === 'object' ? pick?.['@_href'] : text(pick);
}

export function parseFeed(xml: string): ParsedItem[] {
  const doc = parser.parse(xml);

  if (doc.rss?.channel) {
    const items: any[] = doc.rss.channel.item ?? [];
    return items.map((it) => {
      const link = Array.isArray(it.link) ? text(it.link[0]) : text(it.link);
      const html = text(it['content:encoded']) ?? text(it.description) ?? '';
      return {
        externalId: text(it.guid) ?? link,
        url: link,
        title: text(it.title) ? htmlToText(text(it.title)!) : undefined,
        bodyText: htmlToText(html),
        author: text(it['dc:creator']) ?? text(it.author),
        publishedAt: date(it.pubDate) ?? date(it['dc:date']),
        metadata: { categories: (it.category ?? []).map(text).filter(Boolean), links: hrefsIn(html) },
      };
    });
  }

  if (doc.feed) {
    const entries: any[] = doc.feed.entry ?? [];
    return entries.map((e) => {
      const link = atomLink(e.link);
      const html = text(e.content) ?? text(e.summary) ?? '';
      return {
        externalId: text(e.id) ?? link,
        url: link,
        title: text(e.title) ? htmlToText(text(e.title)!) : undefined,
        bodyText: htmlToText(html),
        author: text(e.author?.name),
        publishedAt: date(e.published) ?? date(e.updated),
        metadata: {
          categories: (e.category ?? []).map((c: any) => c?.['@_term']).filter(Boolean),
          links: hrefsIn(html),
        },
      };
    });
  }

  throw new Error('not an RSS 2.0 or Atom feed');
}

export const rssAdapter: SourceAdapter = {
  kind: 'rss',
  version: '1.0.0',
  async fetch(source: Source, ctx) {
    return ctx.fetch(source.url, {
      accept: 'application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.8',
    });
  },
  async parse(result: FetchResult) {
    return parseFeed(decodeBody(result.body, result.contentType));
  },
};
