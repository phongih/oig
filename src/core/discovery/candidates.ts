/**
 * Pure helpers for source discovery: which hosts are worth trying, and how
 * to read the AI's answer. Nothing here fetches or writes.
 */

/**
 * Never suggested: closed or login-walled platforms (OIG does not scrape
 * them), link shorteners, ad/analytics, file and code hosting, search engines.
 * Matching is on the host and every parent domain.
 */
export const BLOCKED_DOMAINS = new Set([
  'facebook.com', 'fb.com', 'fb.watch', 'instagram.com', 'threads.net', 'tiktok.com', 'x.com', 'twitter.com',
  'linkedin.com', 'zalo.me', 'zaloapp.com', 'messenger.com', 'whatsapp.com', 't.me', 'telegram.org', 'pinterest.com',
  'snapchat.com', 'discord.com', 'discord.gg', 'youtube.com', 'youtu.be', 'vimeo.com', 'spotify.com',
  'google.com', 'goo.gl', 'g.co', 'bing.com', 'yahoo.com', 'duckduckgo.com', 'baidu.com', 'coccoc.com',
  'bit.ly', 'tinyurl.com', 'ow.ly', 'shorturl.at', 'cutt.ly', 'rebrand.ly', 'lnkd.in',
  'doubleclick.net', 'googlesyndication.com', 'googletagmanager.com', 'google-analytics.com', 'adnxs.com',
  'apple.com', 'play.google.com', 'microsoft.com', 'amazonaws.com', 'cloudfront.net', 'akamaihd.net',
  'gstatic.com', 'googleapis.com', 'gravatar.com', 'wp.com', 'wordpress.org',
  'drive.google.com', 'docs.google.com', 'dropbox.com', 'mediafire.com', 'scribd.com', 'slideshare.net',
  'github.com', 'gitlab.com', 'medium.com', 'substack.com', 'shopee.vn', 'lazada.vn', 'tiki.vn', 'amazon.com',
  'news.ycombinator.com', 'reddit.com', 'redd.it', 'web.archive.org', 'archive.org', 'wikipedia.org', 'wikimedia.org',
]);

/** Hosts are compared without "www." / "m." / "amp." prefixes. */
export function siteHost(host: string): string {
  return host.toLowerCase().replace(/\.$/, '').replace(/^(www\d?|m|amp|mobile)\./, '');
}

export function isBlocked(host: string): boolean {
  const h = siteHost(host);
  if (!h.includes('.') || /^\d+\.\d+\.\d+\.\d+$/.test(h) || h === 'localhost' || h.endsWith('.local')) return true;
  const parts = h.split('.');
  for (let i = 0; i < parts.length - 1; i++) if (BLOCKED_DOMAINS.has(parts.slice(i).join('.'))) return true;
  return false;
}

const URL_IN_TEXT = /\bhttps?:\/\/[^\s<>"'()\[\]{}]+/gi;

/** Absolute http(s) URLs found in an HTML fragment's href attributes. */
export function hrefsIn(html: string, max = 50): string[] {
  const out = new Set<string>();
  for (const m of html.matchAll(/href\s*=\s*["']?(https?:\/\/[^"'\s>]+)/gi)) {
    if (m[1]) out.add(m[1]);
    if (out.size >= max) break;
  }
  return [...out];
}

export interface DocLinks { sourceId: string; sourceHost: string; sector: string | null; links: string[]; bodyText: string; canonicalUrl: string | null }

export interface LinkCandidate {
  host: string;
  /** Distinct documents and sources that point at the host. */
  docs: number;
  sources: number;
  /** The sector most of the citing sources belong to. */
  sector: string | null;
  examples: string[];
  score: number;
}

/**
 * Hosts that our own sources keep linking to, ranked by how many different
 * sources and documents cite them. Same-site links and blocked hosts are ignored.
 */
export function rankLinkCandidates(docs: DocLinks[], known: Set<string>, opts: { minDocs?: number; max?: number } = {}): LinkCandidate[] {
  const minDocs = opts.minDocs ?? 2;
  const acc = new Map<string, { docs: number; sources: Set<string>; sectors: Map<string, number>; examples: Set<string> }>();
  for (const d of docs) {
    const own = siteHost(d.sourceHost);
    const urls = new Set<string>(d.links);
    for (const m of d.bodyText.matchAll(URL_IN_TEXT)) urls.add(m[0].replace(/[.,;:!?]+$/, ''));
    if (d.canonicalUrl) urls.add(d.canonicalUrl);
    const seen = new Set<string>();
    for (const u of urls) {
      let host: string;
      try { host = siteHost(new URL(u).hostname); } catch { continue; }
      if (host === own || host.endsWith(`.${own}`) || own.endsWith(`.${host}`)) continue;
      if (known.has(host) || isBlocked(host) || seen.has(host)) continue;
      seen.add(host);
      const a = acc.get(host) ?? { docs: 0, sources: new Set(), sectors: new Map(), examples: new Set() };
      a.docs++;
      a.sources.add(d.sourceId);
      if (d.sector) a.sectors.set(d.sector, (a.sectors.get(d.sector) ?? 0) + 1);
      if (a.examples.size < 3) a.examples.add(u);
      acc.set(host, a);
    }
  }
  return [...acc.entries()]
    .filter(([, a]) => a.docs >= minDocs)
    .map(([host, a]) => ({
      host,
      docs: a.docs,
      sources: a.sources.size,
      sector: [...a.sectors.entries()].sort((x, y) => y[1] - x[1])[0]?.[0] ?? null,
      examples: [...a.examples],
      // Several independent sources citing a site matters more than one source citing it often.
      score: a.sources.size * 3 + Math.log2(1 + a.docs),
    }))
    .sort((a, b) => b.score - a.score || a.host.localeCompare(b.host))
    .slice(0, opts.max ?? 20);
}

export interface AiSite { name: string; url: string; why: string }

/** Read the AI's JSON answer; anything malformed, blocked or already known is dropped. */
export function parseAiSites(json: unknown, known: Set<string>, max = 8): AiSite[] {
  const list = (json && typeof json === 'object' && Array.isArray((json as { sites?: unknown }).sites))
    ? (json as { sites: unknown[] }).sites : [];
  const out: AiSite[] = [];
  const seen = new Set<string>();
  for (const s of list) {
    if (!s || typeof s !== 'object') continue;
    const r = s as Record<string, unknown>;
    if (typeof r.url !== 'string') continue;
    let u: URL;
    try { u = new URL(/^https?:\/\//i.test(r.url) ? r.url : `https://${r.url}`); } catch { continue; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') continue;
    const host = siteHost(u.hostname);
    if (known.has(host) || isBlocked(host) || seen.has(host)) continue;
    seen.add(host);
    out.push({
      name: typeof r.name === 'string' && r.name.trim() ? r.name.trim().slice(0, 120) : host,
      url: `${u.protocol}//${u.hostname}/`,
      why: typeof r.why === 'string' ? r.why.trim().slice(0, 200) : '',
    });
    if (out.length >= max) break;
  }
  return out;
}

export function aiPrompt(sector: string, examples: string[], known: string[]): { system: string; prompt: string } {
  return {
    system: 'Bạn giúp một hệ thống theo dõi tin tức công khai tìm thêm nguồn tin. Chỉ trả lời JSON.',
    prompt: [
      `Ngành: ${sector}`,
      `Các nguồn đang theo dõi trong ngành này: ${examples.slice(0, 12).join(', ') || '(chưa có)'}`,
      `Không đề xuất các tên miền đã có: ${known.slice(0, 80).join(', ')}`,
      'Đề xuất tối đa 8 trang web công khai, uy tín, cập nhật thường xuyên, viết về ngành này tại Việt Nam',
      '(báo, tạp chí chuyên ngành, cơ quan nhà nước, hiệp hội, trang tin của tổ chức lớn).',
      'Không đề xuất mạng xã hội, diễn đàn cần đăng nhập, trang rao vặt có thông tin cá nhân, hay trang bạn không chắc có thật.',
      'Trả về: {"sites":[{"name":"...","url":"https://trang-chu/","why":"một câu ngắn"}]}',
    ].join('\n'),
  };
}
