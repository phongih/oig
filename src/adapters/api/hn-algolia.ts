import { htmlToText } from '../../lib/text.js';
import type { ApiProvider } from './types.js';

/**
 * Hacker News search via the public Algolia API (no auth).
 *   source.url e.g. https://hn.algolia.com/api/v1/search_by_date?query=%22claude.ai%2Freferral%22&tags=(story,comment)&hitsPerPage=50
 */
export const hnAlgoliaProvider: ApiProvider = {
  id: 'hn-algolia',
  async fetch(source, ctx) {
    return ctx.fetch(source.url, { accept: 'application/json' });
  },
  parse(json: any) {
    const hits: any[] = json?.hits ?? [];
    return hits.map((h) => ({
      externalId: String(h.objectID),
      url: `https://news.ycombinator.com/item?id=${h.objectID}`,
      title: h.title ? String(h.title) : `Comment on: ${String(h.story_title ?? '')}`,
      bodyText: [htmlToText(String(h.story_text ?? h.comment_text ?? '')), h.url ? String(h.url) : ''].filter(Boolean).join('\n'),
      publishedAt: h.created_at ? new Date(h.created_at) : undefined,
      metadata: { platform: 'hackernews', kind: h.comment_text ? 'comment' : 'story' },
    }));
  },
};
