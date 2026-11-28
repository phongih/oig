import type { FetchContext, Source } from '../../core/types.js';
import { ConfigError, decodeEntities, type ApiProvider } from './types.js';

/**
 * Reddit Data API, application-only OAuth (client_credentials).
 * Requires a registered Reddit app and acceptance of Reddit's Data API Terms;
 * the source must be category 'authorized'.
 *   env: REDDIT_CLIENT_ID, REDDIT_CLIENT_SECRET, REDDIT_USER_AGENT
 *   source.url: an oauth.reddit.com listing, e.g.
 *     https://oauth.reddit.com/r/ClaudeAI/comments?limit=100&raw_json=1
 *   source.config.tokenUrl (optional, tests): defaults to Reddit's token endpoint;
 *     its host must be in config.allowedHosts.
 */
const DEFAULT_TOKEN_URL = 'https://www.reddit.com/api/v1/access_token';
const tokens = new Map<string, { token: string; expires: number }>();

export function resetRedditTokenCache() {
  tokens.clear();
}

async function accessToken(source: Source, ctx: FetchContext, env: NodeJS.ProcessEnv, ua: string): Promise<string> {
  const id = env.REDDIT_CLIENT_ID;
  const secret = env.REDDIT_CLIENT_SECRET;
  if (!id || !secret) throw new ConfigError('REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET are required');
  const tokenUrl = typeof source.config.tokenUrl === 'string' ? source.config.tokenUrl : DEFAULT_TOKEN_URL;
  const key = `${tokenUrl}|${id}`;
  const cached = tokens.get(key);
  if (cached && cached.expires > Date.now() + 60_000) return cached.token;

  const res = await ctx.fetch(tokenUrl, {
    method: 'POST',
    accept: 'application/json',
    headers: {
      authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`,
      'content-type': 'application/x-www-form-urlencoded',
      'user-agent': ua,
    },
    body: 'grant_type=client_credentials',
  });
  if (res.status !== 200) throw new Error(`reddit token request failed: HTTP ${res.status}`);
  const data = JSON.parse(new TextDecoder().decode(res.body));
  if (typeof data.access_token !== 'string') throw new Error('reddit token response has no access_token');
  tokens.set(key, { token: data.access_token, expires: Date.now() + Number(data.expires_in ?? 3600) * 1000 });
  return data.access_token;
}

export const redditProvider: ApiProvider = {
  id: 'reddit',
  requiredCategory: 'authorized',
  async fetch(source, ctx, env) {
    const missing = ['REDDIT_CLIENT_ID', 'REDDIT_CLIENT_SECRET', 'REDDIT_USER_AGENT'].filter((v) => !env[v]);
    if (missing.length) throw new ConfigError(`missing ${missing.join(', ')} (REDDIT_USER_AGENT format: "server:oig:0.1 (by /u/yourname)")`);
    const ua = env.REDDIT_USER_AGENT!;
    const token = await accessToken(source, ctx, env, ua);
    return ctx.fetch(source.url, { accept: 'application/json', headers: { authorization: `Bearer ${token}`, 'user-agent': ua } });
  },
  parse(json: any) {
    const children: any[] = json?.data?.children ?? [];
    return children
      .filter((c) => c?.kind === 't1' || c?.kind === 't3')
      .map((c) => {
        const d = c.data ?? {};
        const isComment = c.kind === 't1';
        const text = decodeEntities(String(isComment ? d.body ?? '' : d.selftext ?? ''));
        const external = !isComment && d.url && !String(d.url).includes(String(d.permalink ?? '\0')) ? `\n${d.url}` : '';
        return {
          externalId: String(d.name ?? d.id),
          url: d.permalink ? `https://www.reddit.com${d.permalink}` : undefined,
          title: isComment ? `Comment on: ${decodeEntities(String(d.link_title ?? ''))}` : decodeEntities(String(d.title ?? '')),
          bodyText: text + external,
          publishedAt: typeof d.created_utc === 'number' ? new Date(d.created_utc * 1000) : undefined,
          metadata: { platform: 'reddit', kind: isComment ? 'comment' : 'post', subreddit: d.subreddit },
        };
      });
  },
};
