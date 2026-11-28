import { z } from 'zod';

/**
 * Source templates: the admin fills a few plain fields; the template produces
 * a full source definition. Adding a template = one entry here (no UI change).
 */
export interface TemplateField {
  name: string;
  label: string;
  placeholder?: string;
  help?: string;
  required?: boolean;
  options?: { value: string; label: string }[];
}

export interface SourceDraft {
  kind: 'rss' | 'http' | 'api';
  category: 'web' | 'developer' | 'community' | 'authorized';
  name: string;
  url: string;
  respectRobots: boolean;
  fetchIntervalMinutes: number;
  termsNotes?: string;
  config: Record<string, unknown>;
}

export interface SourceTemplate {
  id: string;
  label: string;
  description: string;
  fields: TemplateField[];
  /** Provider whose credentials this template needs (shown as configured / missing). */
  needsProvider?: string;
  /** When true, the UI runs discovery first and lets the admin pick a feed. */
  discover?: boolean;
  build(input: Record<string, string>): SourceDraft;
}

const httpUrl = z.url({ protocol: /^https?$/ });
const slug = (s: string) => s.trim().replace(/^\/?r\//i, '').replace(/[^A-Za-z0-9_]/g, '');
const q = (s: string) => encodeURIComponent(s.trim());

function requireField(input: Record<string, string>, name: string, label: string): string {
  const v = (input[name] ?? '').trim();
  if (!v) throw new Error(`Thiếu "${label}"`);
  return v;
}

const REDDIT_TERMS = 'Reddit Data API via registered OAuth app (application-only). Operator accepted Reddit Data API Terms. No usernames stored.';

export const TEMPLATES: SourceTemplate[] = [
  {
    id: 'rss',
    label: 'Feed RSS hoặc Atom',
    description: 'Bạn đã có địa chỉ feed, ví dụ https://trang.vn/feed/.',
    fields: [{ name: 'url', label: 'Địa chỉ feed', placeholder: 'https://…/feed/', required: true }],
    build: (i) => {
      const url = httpUrl.parse(requireField(i, 'url', 'Địa chỉ feed'));
      return { kind: 'rss', category: 'web', name: i.name?.trim() || new URL(url).hostname, url, respectRobots: true, fetchIntervalMinutes: 60, config: {} };
    },
  },
  {
    id: 'website',
    label: 'Website (tự tìm feed)',
    description: 'Nhập địa chỉ website. OIG tìm feed RSS/Atom mà trang công bố, rồi bạn chọn feed cần theo dõi.',
    discover: true,
    fields: [{ name: 'url', label: 'Địa chỉ website', placeholder: 'https://truong.edu.vn', required: true }],
    build: (i) => {
      const url = httpUrl.parse(requireField(i, 'url', 'Địa chỉ feed'));
      return { kind: 'rss', category: 'web', name: i.name?.trim() || new URL(url).hostname, url, respectRobots: true, fetchIntervalMinutes: 60, config: {} };
    },
  },
  {
    id: 'page',
    label: 'Trang web (theo dõi thay đổi)',
    description: 'Cho trang không có feed, như trang học phí hoặc trang tin tức. Mỗi khi nội dung thay đổi, OIG ghi một phiên bản mới.',
    fields: [
      { name: 'url', label: 'Địa chỉ trang', placeholder: 'https://truong.edu.vn/hoc-phi', required: true },
      { name: 'selector', label: 'Vùng nội dung (CSS selector, không bắt buộc)', placeholder: 'main, .content', help: 'Để trống thì OIG lấy phần <main> hoặc toàn trang.' },
    ],
    build: (i) => {
      const url = httpUrl.parse(requireField(i, 'url', 'Địa chỉ trang'));
      const selector = i.selector?.trim();
      return { kind: 'http', category: 'web', name: i.name?.trim() || new URL(url).hostname, url, respectRobots: true, fetchIntervalMinutes: 720, config: selector ? { selector } : {} };
    },
  },
  {
    id: 'reddit-subreddit',
    label: 'Subreddit',
    description: 'Bài mới hoặc bình luận mới của một subreddit, qua Reddit Data API.',
    needsProvider: 'reddit',
    fields: [
      { name: 'subreddit', label: 'Subreddit', placeholder: 'ClaudeAI', required: true },
      { name: 'listing', label: 'Theo dõi', options: [{ value: 'comments', label: 'Bình luận mới' }, { value: 'new', label: 'Bài mới' }] },
    ],
    build: (i) => {
      const sub = slug(requireField(i, 'subreddit', 'Subreddit'));
      if (!sub) throw new Error('Tên subreddit không hợp lệ');
      const listing = i.listing === 'new' ? 'new' : 'comments';
      return {
        kind: 'api', category: 'authorized', name: i.name?.trim() || `Reddit r/${sub} ${listing === 'new' ? 'new' : 'comments'}`,
        url: `https://oauth.reddit.com/r/${sub}/${listing}?limit=100&raw_json=1`, respectRobots: false, fetchIntervalMinutes: 15,
        termsNotes: REDDIT_TERMS, config: { provider: 'reddit', allowedHosts: ['www.reddit.com'] },
      };
    },
  },
  {
    id: 'reddit-search',
    label: 'Tìm kiếm Reddit',
    description: 'Bài mới chứa một cụm từ, trong 7 ngày gần nhất.',
    needsProvider: 'reddit',
    fields: [{ name: 'query', label: 'Cụm từ', placeholder: '"trường quốc tế"', required: true }],
    build: (i) => {
      const query = requireField(i, 'query', 'Cụm từ');
      return {
        kind: 'api', category: 'authorized', name: i.name?.trim() || `Reddit search ${query}`,
        url: `https://oauth.reddit.com/search?q=${q(query)}&sort=new&t=week&limit=100&raw_json=1`, respectRobots: false, fetchIntervalMinutes: 30,
        termsNotes: REDDIT_TERMS, config: { provider: 'reddit', allowedHosts: ['www.reddit.com'] },
      };
    },
  },
  {
    id: 'hn-search',
    label: 'Tìm kiếm Hacker News',
    description: 'Bài và bình luận mới chứa một cụm từ, qua HN Search API công khai.',
    fields: [{ name: 'query', label: 'Cụm từ', placeholder: '"claude.ai/referral"', required: true }],
    build: (i) => {
      const query = requireField(i, 'query', 'Cụm từ');
      return {
        kind: 'api', category: 'community', name: i.name?.trim() || `Hacker News search ${query}`,
        url: `https://hn.algolia.com/api/v1/search_by_date?query=${q(query)}&tags=(story,comment)&hitsPerPage=50`, respectRobots: true, fetchIntervalMinutes: 30,
        termsNotes: 'Public HN Search API by Algolia; no auth. robots.txt respected.', config: { provider: 'hn-algolia' },
      };
    },
  },
  {
    id: 'github-search',
    label: 'Tìm kiếm GitHub',
    description: 'Issue và pull request mới chứa một cụm từ, qua GitHub API có token.',
    needsProvider: 'github-search',
    fields: [{ name: 'query', label: 'Cụm từ', placeholder: '"claude.ai/referral"', required: true }],
    build: (i) => {
      const query = requireField(i, 'query', 'Cụm từ');
      return {
        kind: 'api', category: 'authorized', name: i.name?.trim() || `GitHub search ${query}`,
        url: `https://api.github.com/search/issues?q=${q(query)}&per_page=50&sort=created&order=desc`, respectRobots: false, fetchIntervalMinutes: 60,
        termsNotes: 'GitHub REST API with personal access token under GitHub API terms.', config: { provider: 'github-search' },
      };
    },
  },
];

export function getTemplate(id: string): SourceTemplate | undefined {
  return TEMPLATES.find((t) => t.id === id);
}

/** Which providers have their credentials present in the environment (names only, never values). */
export function providerCredentialStatus(env: NodeJS.ProcessEnv = process.env): Record<string, { configured: boolean; missing: string[] }> {
  const need: Record<string, string[]> = {
    reddit: ['REDDIT_CLIENT_ID', 'REDDIT_CLIENT_SECRET', 'REDDIT_USER_AGENT'],
    'github-search': ['GITHUB_TOKEN'],
    'hn-algolia': [],
  };
  return Object.fromEntries(
    Object.entries(need).map(([p, vars]) => {
      const missing = vars.filter((v) => !env[v]);
      return [p, { configured: missing.length === 0, missing }];
    }),
  );
}
