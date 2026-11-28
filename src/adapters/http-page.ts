import * as cheerio from 'cheerio';
import type { FetchResult, ParsedItem, Source, SourceAdapter } from '../core/types.js';
import { decodeBody, htmlToText } from '../lib/text.js';

/**
 * Fetches one public HTML page and emits a single item. Optional
 * `config.selector` narrows the body to a CSS selector.
 */
export function parsePage(html: string, finalUrl: string, selector?: string): ParsedItem {
  const $ = cheerio.load(html);
  const title =
    $('meta[property="og:title"]').attr('content') ?? ($('title').first().text().trim() || undefined);
  const canonical = $('link[rel="canonical"]').attr('href');
  const published =
    $('meta[property="article:published_time"]').attr('content') ?? $('time[datetime]').first().attr('datetime');
  const scope = selector ? $(selector) : $('main').length ? $('main') : $('body');
  const links = scope
    .find('a[href]')
    .map((_, a) => {
      try {
        return new URL($(a).attr('href')!, finalUrl).toString();
      } catch {
        return null;
      }
    })
    .get()
    .filter(Boolean);
  const pub = published ? new Date(published) : undefined;
  return {
    url: canonical ? new URL(canonical, finalUrl).toString() : finalUrl,
    title,
    bodyText: htmlToText(scope.html() ?? ''),
    publishedAt: pub && !Number.isNaN(pub.getTime()) ? pub : undefined,
    metadata: { links: [...new Set(links)].slice(0, 500) },
  };
}

export const httpPageAdapter: SourceAdapter = {
  kind: 'http',
  version: '1.0.0',
  async fetch(source: Source, ctx) {
    return ctx.fetch(source.url, { accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5' });
  },
  async parse(result: FetchResult, source: Source) {
    if (result.contentType && !/html/i.test(result.contentType)) {
      throw new Error(`expected HTML, got ${result.contentType}`);
    }
    const selector = typeof source.config.selector === 'string' ? source.config.selector : undefined;
    return [parsePage(decodeBody(result.body, result.contentType), result.finalUrl, selector)];
  },
};
