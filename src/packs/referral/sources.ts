/**
 * Default sources for the Referral Pack, ported from claude-referral-scanner v2.
 * Dropped from v2: Bing RSS (robots.txt disallows /search and automated
 * querying is outside Bing's terms) and Reddit public RSS (Reddit requires
 * the Data API for automated access). Reddit and GitHub use their official
 * APIs as 'authorized' sources.
 */
export interface SourceSeed {
  kind: 'rss' | 'http' | 'api';
  category: 'web' | 'developer' | 'community' | 'authorized';
  name: string;
  url: string;
  fetchIntervalMinutes: number;
  config: Record<string, unknown>;
  termsNotes: string;
  optional?: 'github';
}

const REDDIT_TERMS =
  'Reddit Data API via registered OAuth app (application-only). Operator accepted Reddit Data API Terms; free-tier rate limits apply. No usernames stored.';

const reddit = (name: string, path: string, minutes = 10): SourceSeed => ({
  kind: 'api',
  category: 'authorized',
  name: `Reddit ${name}`,
  url: `https://oauth.reddit.com${path}${path.includes('?') ? '&' : '?'}limit=100&raw_json=1`,
  fetchIntervalMinutes: minutes,
  config: { provider: 'reddit', allowedHosts: ['www.reddit.com'] },
  termsNotes: REDDIT_TERMS,
});

export const REFERRAL_SOURCES: SourceSeed[] = [
  reddit('r/ClaudeAI comments', '/r/ClaudeAI/comments'),
  reddit('r/ClaudeAI new', '/r/ClaudeAI/new'),
  reddit('r/ClaudeCode comments', '/r/ClaudeCode/comments'),
  reddit('r/ClaudeCode new', '/r/ClaudeCode/new'),
  reddit('r/Anthropic comments', '/r/Anthropic/comments'),
  reddit('r/Anthropic new', '/r/Anthropic/new'),
  reddit('search "claude.ai/referral"', '/search?q=%22claude.ai%2Freferral%22&sort=new&t=week', 15),
  {
    kind: 'api',
    category: 'community',
    name: 'Hacker News search "claude.ai/referral"',
    url: 'https://hn.algolia.com/api/v1/search_by_date?query=%22claude.ai%2Freferral%22&tags=(story,comment)&hitsPerPage=50',
    fetchIntervalMinutes: 15,
    config: { provider: 'hn-algolia' },
    termsNotes: 'Public HN Search API by Algolia; no auth. robots.txt respected.',
  },
  {
    kind: 'api',
    category: 'authorized',
    name: 'GitHub issues search "claude.ai/referral"',
    url: 'https://api.github.com/search/issues?q=%22claude.ai%2Freferral%22&per_page=50&sort=created&order=desc',
    fetchIntervalMinutes: 30,
    config: { provider: 'github-search' },
    termsNotes: 'GitHub REST API with personal access token under GitHub API terms.',
    optional: 'github',
  },
];
