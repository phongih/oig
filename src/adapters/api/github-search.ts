import { ConfigError, type ApiProvider } from './types.js';

/**
 * GitHub REST search (issues + PRs), authenticated with GITHUB_TOKEN under
 * GitHub's API terms; the source must be category 'authorized'.
 *   source.url e.g. https://api.github.com/search/issues?q=%22claude.ai%2Freferral%22&per_page=50&sort=created&order=desc
 */
export const githubSearchProvider: ApiProvider = {
  id: 'github-search',
  requiredCategory: 'authorized',
  async fetch(source, ctx, env) {
    if (!env.GITHUB_TOKEN) throw new ConfigError('GITHUB_TOKEN is required for github-search sources');
    return ctx.fetch(source.url, {
      accept: 'application/vnd.github+json',
      headers: { authorization: `Bearer ${env.GITHUB_TOKEN}`, 'x-github-api-version': '2022-11-28' },
    });
  },
  parse(json: any) {
    const items: any[] = json?.items ?? [];
    return items.map((i) => ({
      externalId: String(i.node_id ?? i.id),
      url: String(i.html_url),
      title: String(i.title ?? ''),
      bodyText: String(i.body ?? ''),
      publishedAt: i.created_at ? new Date(i.created_at) : undefined,
      metadata: { platform: 'github', kind: i.pull_request ? 'pull_request' : 'issue' },
    }));
  },
};
