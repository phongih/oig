import { escapeRe, fold } from './text.js';

export interface School { id: string; name: string; domains: string[]; aliases: string[] }

export const MARKET: School = { id: 'market', name: 'Thị trường chung', domains: [], aliases: [] };

export const slug = (s: string) => fold(s).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'school';

/** Config lines: "Tên | domain1, domain2 | tên gọi khác 1, tên gọi khác 2". */
export function parseSchools(lines: unknown): School[] {
  if (!Array.isArray(lines)) return [];
  const out: School[] = [];
  for (const raw of lines) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const [name = '', domains = '', aliases = ''] = raw.split('|').map((x) => x.trim());
    if (!name) continue;
    const list = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean);
    out.push({
      id: slug(name), name,
      domains: list(domains).map((d) => d.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '')),
      aliases: [...new Set([name, ...list(aliases)])],
    });
  }
  return out;
}

function hostOf(url: string | null | undefined): string {
  try { return url ? new URL(url).host.toLowerCase().replace(/^www\./, '') : ''; } catch { return ''; }
}

/** Host match; a configured domain without a port matches any port. */
function hostMatches(host: string, domain: string): boolean {
  const h = domain.includes(':') ? host : host.replace(/:\d+$/, '');
  return h === domain || h.endsWith(`.${domain}`);
}

/**
 * Attribution: the item's own URL host wins, then the source host (a school's
 * own site), then the most-mentioned alias in the text.
 */
/** The school whose own site published the item (item URL first, then the source URL). */
export function ownerByHost(schools: School[], itemUrl: string | null, sourceUrl: string): School | null {
  const owns = (h: string) => (h ? schools.find((s) => s.domains.some((d) => hostMatches(h, d))) : undefined);
  return owns(hostOf(itemUrl)) ?? owns(hostOf(sourceUrl)) ?? null;
}

export function matchSchools(schools: School[], text: string, itemUrl: string | null, sourceUrl: string): { primary: School | null; mentioned: School[] } {
  const byHost = ownerByHost(schools, itemUrl, sourceUrl);
  const f = fold(text);
  const counts = schools.map((s) => ({
    // Max over aliases (not sum): "Tây Úc" inside "Trường Tây Úc" must not count twice.
    s, n: s.aliases.reduce((acc, a) => {
      const fa = fold(a);
      if (fa.length < 2) return acc;
      const re = new RegExp(`(^|[^a-z0-9])${escapeRe(fa)}(?=$|[^a-z0-9])`, 'g');
      return Math.max(acc, f.match(re)?.length ?? 0);
    }, 0),
  })).filter((x) => x.n > 0).sort((a, b) => b.n - a.n);
  const mentioned = counts.map((x) => x.s);
  // Not on a school's own site and about several schools: it is market news, not one school's.
  if (!byHost && mentioned.length > 1) return { primary: null, mentioned };
  return { primary: byHost ?? mentioned[0] ?? null, mentioned };
}

const MARKET_RE = /\b(truong quoc te|truong song ngu|international schools?|truong lien cap)\b/;
export function looksLikeMarketNews(text: string): boolean {
  return MARKET_RE.test(fold(text));
}
