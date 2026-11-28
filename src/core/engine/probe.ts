import * as cheerio from 'cheerio';
import { getAdapter } from '../../adapters/index.js';
import { ConfigError } from '../../adapters/api/types.js';
import { parseFeed } from '../../adapters/rss.js';
import { db } from '../../lib/db.js';
import { decodeBody } from '../../lib/text.js';
import { hostOf } from '../../lib/url.js';
import { createGuardedContext, PolicyDeniedError } from '../collection/guarded-client.js';
import type { Runtime } from '../runtime.js';
import { recordAudit } from '../store/audit.js';
import type { PolicyDecision, Source } from '../types.js';
import type { SourceDraft } from './templates.js';

/** An unsaved source, for discovery and dry runs. Same policy path as real collection. */
function ephemeral(d: Pick<SourceDraft, 'kind' | 'category' | 'url' | 'respectRobots' | 'config'> & { name?: string }): Source {
  return {
    id: 'unsaved', kind: d.kind, category: d.category, name: d.name ?? 'unsaved', url: d.url, host: hostOf(d.url),
    enabled: true, fetchIntervalMinutes: 60, minIntervalMs: null, allowBrowser: false,
    respectRobots: d.category === 'authorized' ? d.respectRobots : true, retentionDays: 1, config: d.config ?? {},
  };
}

function context(rt: Runtime, source: Source, actor: string) {
  return createGuardedContext({
    source, policy: rt.policy, raw: rt.raw,
    record: ({ url, decision }) => recordAudit(db(), {
      actor, action: 'fetch', target: url, decision: decision.decision,
      reason: `${decision.rule}: ${decision.reason}`, detail: { sourceId: null, dryRun: true },
    }),
  });
}

type Ctx = ReturnType<typeof context>;

/** Respect the per-host interval instead of failing: wait for the slot (bounded), then fetch. */
async function politeFetch(ctx: Ctx, url: string, init?: Parameters<Ctx['fetch']>[1], maxWaitMs = 12_000) {
  const started = Date.now();
  for (;;) {
    try {
      return await ctx.fetch(url, init);
    } catch (err) {
      const wait = err instanceof PolicyDeniedError && err.decision.rule === 'rate_limit' ? (err.decision.retryAfterMs ?? 1000) : -1;
      if (wait < 0 || Date.now() - started + wait > maxWaitMs) throw err;
      await new Promise((r) => setTimeout(r, wait + 50));
    }
  }
}

export interface ProbeResult {
  ok: boolean;
  stage: 'policy' | 'config' | 'fetch' | 'parse' | 'done';
  message: string;
  decision?: PolicyDecision;
  httpStatus?: number;
  contentType?: string | null;
  bytes?: number;
  itemCount?: number;
  sample?: { title?: string; url?: string; publishedAt?: string; text: string }[];
}

/** Dry run: policy → fetch → parse, nothing stored except the audit trail. */
export async function probeSource(rt: Runtime, draft: SourceDraft): Promise<ProbeResult> {
  const source = ephemeral(draft);
  const adapter = getAdapter(source.kind);
  const base0 = context(rt, source, 'admin.test');
  const ctx = { ...base0, fetch: (url: string, init?: Parameters<Ctx['fetch']>[1]) => politeFetch(base0, url, init) };
  let result;
  try {
    result = await adapter.fetch(source, ctx);
  } catch (err) {
    if (err instanceof PolicyDeniedError) return { ok: false, stage: 'policy', message: err.message, decision: err.decision };
    if (err instanceof ConfigError) return { ok: false, stage: 'config', message: err.message };
    return { ok: false, stage: 'fetch', message: (err as Error).message };
  }
  const base = { decision: base0.lastDecision(), httpStatus: result.status, contentType: result.contentType, bytes: result.body.byteLength };
  if (result.status < 200 || result.status >= 300) {
    return { ok: false, stage: 'fetch', message: `Máy chủ trả về HTTP ${result.status}`, ...base };
  }
  try {
    const items = await adapter.parse(result, source);
    return {
      ok: true, stage: 'done', message: `Đọc được ${items.length} mục`, ...base, itemCount: items.length,
      sample: items.slice(0, 5).map((it) => ({
        title: it.title, url: it.url, publishedAt: it.publishedAt?.toISOString(), text: it.bodyText.slice(0, 280),
      })),
    };
  } catch (err) {
    return { ok: false, stage: 'parse', message: `Không đọc được nội dung: ${(err as Error).message}`, ...base };
  }
}

export interface DiscoveredFeed { url: string; title: string | null; type: 'rss' | 'atom'; itemCount: number; latest: string | null }

/**
 * Discovery: read the page's own <link rel="alternate"> feed declarations;
 * if none, try the two conventional paths (/feed/, /rss.xml). Every request
 * goes through the policy engine; candidate feeds on other hosts are ignored.
 */
export async function discoverFeeds(rt: Runtime, siteUrl: string): Promise<{ feeds: DiscoveredFeed[]; note?: string; decision?: PolicyDecision }> {
  const source = ephemeral({ kind: 'http', category: 'web', url: siteUrl, respectRobots: true, config: {} });
  const ctx = context(rt, source, 'admin.discover');
  const host = hostOf(siteUrl);
  let candidates: string[] = [];

  try {
    const page = await politeFetch(ctx, siteUrl, { accept: 'text/html,application/xhtml+xml' });
    if (page.status >= 200 && page.status < 300) {
      const body = decodeBody(page.body, page.contentType);
      try {
        // The URL itself may already be a feed.
        const items = parseFeed(body);
        return { feeds: [{ url: page.finalUrl, title: null, type: /<feed[\s>]/.test(body) ? 'atom' : 'rss', itemCount: items.length, latest: null }] };
      } catch { /* not a feed: look for declared feeds */ }
      const $ = cheerio.load(body);
      candidates = $('link[rel~="alternate"][type="application/rss+xml"], link[rel~="alternate"][type="application/atom+xml"]')
        .map((_, el) => { try { return new URL($(el).attr('href') ?? '', page.finalUrl).toString(); } catch { return null; } })
        .get().filter((u): u is string => !!u);
    }
  } catch (err) {
    if (err instanceof PolicyDeniedError) return { feeds: [], note: err.message, decision: err.decision };
    return { feeds: [], note: `Không mở được trang: ${(err as Error).message}` };
  }

  if (!candidates.length) {
    const origin = new URL(siteUrl).origin;
    candidates = [`${origin}/feed/`, `${origin}/rss.xml`];
  }

  const feeds: DiscoveredFeed[] = [];
  for (const url of [...new Set(candidates)].slice(0, 6)) {
    if (hostOf(url) !== host) continue; // other hosts would need their own source registration
    try {
      const r = await politeFetch(ctx, url, { accept: 'application/rss+xml, application/atom+xml, application/xml;q=0.9' });
      if (r.status < 200 || r.status >= 300) continue;
      const body = decodeBody(r.body, r.contentType);
      const items = parseFeed(body);
      const $ = cheerio.load(body, { xml: true });
      const latest = items.map((i) => i.publishedAt?.getTime() ?? 0).reduce((a, b) => Math.max(a, b), 0);
      feeds.push({
        url: r.finalUrl, title: $('channel > title, feed > title').first().text().trim() || null,
        type: /<feed[\s>]/.test(body) ? 'atom' : 'rss', itemCount: items.length,
        latest: latest ? new Date(latest).toISOString() : null,
      });
    } catch (err) {
      if (err instanceof PolicyDeniedError && err.decision.rule === 'rate_limit') {
        return { feeds, note: 'Đang chờ lượt theo giới hạn tốc độ của trang. Thử lại sau vài giây.' };
      }
      /* not a feed or denied: skip */
    }
  }
  return { feeds, note: feeds.length ? undefined : 'Trang không công bố feed RSS/Atom. Dùng mẫu "Trang web (theo dõi thay đổi)" thay thế.' };
}
