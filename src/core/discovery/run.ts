import { db } from '../../lib/db.js';
import { logger } from '../../lib/logger.js';
import { hostOf } from '../../lib/url.js';
import { sourceBody } from '../../api/source-schema.js';
import { toSourceDraft } from '../engine/source-file.js';
import type { DiscoveredFeed, ProbeResult } from '../engine/probe.js';
import type { SourceDraft } from '../engine/templates.js';
import type { LlmProvider } from '../llm/types.js';
import { aiPrompt, parseAiSites, rankLinkCandidates, siteHost, type DocLinks } from './candidates.js';

export interface DiscoveryDeps {
  discover: (siteUrl: string) => Promise<{ feeds: DiscoveredFeed[]; note?: string }>;
  probe: (draft: SourceDraft) => Promise<ProbeResult>;
  llm: LlmProvider | null;
}

export interface DiscoveryLimits {
  /** Fetch attempts (sites + feeds) per run: keeps one run polite and short. */
  maxTries: number;
  /** AI tokens per run; not charged to any tenant. */
  maxAiTokens: number;
  aiSectors: number;
  /** An unusable candidate is not tried again for this long. */
  retryDays: number;
}

export const DISCOVERY_LIMITS: DiscoveryLimits = { maxTries: 30, maxAiTokens: 20_000, aiSectors: 5, retryDays: 30 };

type Origin = 'links' | 'pack' | 'ai';
interface Candidate { origin: Origin; reason: string; sector: string | null; evidence: Record<string, unknown>; score: number; name: string }
export interface DiscoveryStats {
  pack: { candidates: number; added: number; unusable: number };
  links: { candidates: number; added: number; unusable: number };
  ai: { candidates: number; added: number; unusable: number; tokens: number; error?: string };
  tries: number;
  stoppedEarly: boolean;
}

const approx = (s: string) => Math.ceil(s.length / 4);
const DAY = 86_400_000;

function firstJson(text: string): unknown {
  try { return JSON.parse(text); } catch { /* fall through */ }
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return undefined;
  try { return JSON.parse(m[0]); } catch { return undefined; }
}

/**
 * One discovery pass. Three origins, cheapest first: feeds listed in declared
 * packs, sites our sources keep linking to, then AI suggestions per sector.
 * Every candidate is tried through the policy engine (robots.txt, rate limits,
 * network guard) and only those that return real items become "pending".
 */
export async function runDiscovery(deps: DiscoveryDeps, trigger: string, limits: DiscoveryLimits = DISCOVERY_LIMITS): Promise<{ runId: string; stats: DiscoveryStats }> {
  const pool = db();
  const running = await pool.query(`SELECT id FROM source_discovery_runs WHERE status = 'running' AND started_at > now() - interval '1 hour'`);
  if (running.rowCount) throw new Error('Đang có một lần tìm nguồn chạy');
  const runId: string = (await pool.query(`INSERT INTO source_discovery_runs (trigger) VALUES ($1) RETURNING id`, [trigger])).rows[0].id;
  const stats: DiscoveryStats = {
    pack: { candidates: 0, added: 0, unusable: 0 }, links: { candidates: 0, added: 0, unusable: 0 },
    ai: { candidates: 0, added: 0, unusable: 0, tokens: 0 }, tries: 0, stoppedEarly: false,
  };

  try {
    const src = (await pool.query('SELECT url, host, sector, name FROM sources')).rows as { url: string; host: string; sector: string | null; name: string }[];
    const sug = (await pool.query(
      `SELECT url, host, status, retry_after FROM source_suggestions`)).rows as { url: string; host: string; status: string; retry_after: Date | null }[];
    const blocking = (s: (typeof sug)[number]) => s.status !== 'unusable' || !s.retry_after || s.retry_after > new Date();
    const knownUrls = new Set([...src.map((s) => s.url), ...sug.filter(blocking).map((s) => s.url)]);
    const knownHosts = new Set([...src.map((s) => siteHost(s.host)), ...sug.filter(blocking).map((s) => siteHost(s.host))]);
    const dismissedHosts = new Set(sug.filter((s) => s.status === 'dismissed').map((s) => siteHost(s.host)));
    const budget = () => {
      if (stats.tries >= limits.maxTries) { stats.stoppedEarly = true; return false; }
      return true;
    };

    async function save(url: string, kind: 'rss' | 'http' | 'api', c: Candidate, draft: Record<string, unknown>, result:
      | { ok: true; probe: ProbeResult; siteUrl?: string; alternatives?: DiscoveredFeed[] }
      | { ok: false; note: string; siteUrl?: string }) {
      const bucket = stats[c.origin];
      const ok = result.ok;
      if (ok) bucket.added++; else bucket.unusable++;
      knownUrls.add(url);
      knownHosts.add(siteHost(hostOf(url)));
      const probe = ok ? {
        itemCount: result.probe.itemCount ?? 0, httpStatus: result.probe.httpStatus ?? null,
        latest: (result.probe.sample ?? []).map((s) => s.publishedAt).filter(Boolean).sort().at(-1) ?? null,
        sample: (result.probe.sample ?? []).slice(0, 3).map((s) => ({ title: s.title ?? null, url: s.url ?? null, publishedAt: s.publishedAt ?? null })),
      } : null;
      const recent = probe?.latest && Date.now() - Date.parse(probe.latest) < 7 * DAY ? 2 : 0;
      await pool.query(
        `INSERT INTO source_suggestions (url, host, site_url, kind, name, sector, origin, reason, draft, evidence, probe, alternatives,
                                         score, status, status_note, retry_after)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
         ON CONFLICT (url) DO UPDATE SET
           name = EXCLUDED.name, sector = EXCLUDED.sector, origin = EXCLUDED.origin, reason = EXCLUDED.reason,
           draft = EXCLUDED.draft, evidence = EXCLUDED.evidence, probe = EXCLUDED.probe, alternatives = EXCLUDED.alternatives,
           score = EXCLUDED.score, status = EXCLUDED.status, status_note = EXCLUDED.status_note,
           retry_after = EXCLUDED.retry_after, updated_at = now()
         WHERE source_suggestions.status = 'unusable'`,
        [url, hostOf(url), result.siteUrl ?? null, kind, c.name, c.sector, c.origin, c.reason, draft, c.evidence, probe,
         JSON.stringify(ok ? (result.alternatives ?? []).filter((f) => f.url !== url).slice(0, 5) : []),
         c.score + recent, ok ? 'pending' : 'unusable', ok ? null : result.note,
         ok ? null : new Date(Date.now() + limits.retryDays * DAY)],
      );
    }

    /** Homepage → declared feed → dry run. */
    async function trySite(siteUrl: string, c: Candidate) {
      if (!budget()) return;
      stats.tries++;
      let found;
      try { found = await deps.discover(siteUrl); } catch (e) { found = { feeds: [], note: (e as Error).message }; }
      const feeds = found.feeds.filter((f) => f.itemCount > 0 && !knownUrls.has(f.url))
        .sort((a, b) => (b.latest ?? '').localeCompare(a.latest ?? '') || b.itemCount - a.itemCount);
      if (!feeds.length) {
        return save(siteUrl, 'http', c, {}, { ok: false, note: found.note ?? 'Không tìm thấy feed RSS/Atom có tin', siteUrl });
      }
      const best = feeds[0]!;
      const name = best.title?.trim() ? best.title.trim().slice(0, 200) : c.name;
      const draft = { kind: 'rss', category: 'web', name, url: best.url, sector: c.sector, fetchIntervalMinutes: 60, respectRobots: true, config: {} };
      if (!budget()) return;
      stats.tries++;
      const probe = await deps.probe(draft as SourceDraft);
      if (!probe.ok || !probe.itemCount) return save(best.url, 'rss', { ...c, name }, draft, { ok: false, note: probe.message, siteUrl });
      return save(best.url, 'rss', { ...c, name }, draft, { ok: true, probe, siteUrl, alternatives: feeds });
    }

    // 1. Feeds that declared packs list but nobody has added yet.
    const packs = (await pool.query(`SELECT id, status, manifest FROM pack_definitions WHERE status <> 'disabled' ORDER BY id`)).rows;
    for (const p of packs) {
      const sector: string | null = p.manifest.sector ?? null;
      for (const row of (p.manifest.sources ?? []) as Record<string, unknown>[]) {
        const parsed = sourceBody.safeParse(toSourceDraft(row, { sector }));
        if (!parsed.success || knownUrls.has(parsed.data.url) || dismissedHosts.has(siteHost(hostOf(parsed.data.url)))) continue;
        stats.pack.candidates++;
        if (!budget()) break;
        stats.tries++;
        const d = parsed.data;
        const c: Candidate = { origin: 'pack', name: d.name, sector: d.sector ?? sector, score: 10, evidence: { packId: p.id, packName: p.manifest.name },
          reason: `Có trong danh sách nguồn của Pack “${p.manifest.name}”` };
        const draft = { ...d, sector: c.sector };
        const probe = await deps.probe(draft as unknown as SourceDraft);
        await save(d.url, d.kind as 'rss' | 'http' | 'api', c, draft, probe.ok && probe.itemCount
          ? { ok: true, probe } : { ok: false, note: probe.ok ? 'Không có tin nào' : probe.message });
      }
    }

    // 2. Sites that several of our sources link to.
    const docs = (await pool.query(
      `SELECT d.source_id, s.host, s.sector, COALESCE(d.metadata->'links', '[]'::jsonb) AS links,
              left(d.body_text, 4000) AS body, d.canonical_url
         FROM documents d JOIN sources s ON s.id = d.source_id
        WHERE d.first_seen_at > now() - interval '30 days'
        ORDER BY d.first_seen_at DESC LIMIT 5000`)).rows;
    const linkDocs: DocLinks[] = docs.map((r) => ({
      sourceId: r.source_id, sourceHost: r.host, sector: r.sector, canonicalUrl: r.canonical_url, bodyText: r.body ?? '',
      links: Array.isArray(r.links) ? r.links.filter((x: unknown): x is string => typeof x === 'string') : [],
    }));
    const ranked = rankLinkCandidates(linkDocs, knownHosts, { max: 12 });
    stats.links.candidates = ranked.length;
    for (const r of ranked) {
      if (!budget()) break;
      await trySite(`https://${r.host}/`, {
        origin: 'links', name: r.host, sector: r.sector, score: r.score,
        evidence: { docs: r.docs, sources: r.sources, examples: r.examples },
        reason: `Được ${r.docs} tin từ ${r.sources} nguồn đang theo dõi dẫn link tới`,
      });
    }

    // 3. AI suggestions for the busiest sectors (one call each, capped per run).
    if (deps.llm && budget()) {
      const bySector = new Map<string, string[]>();
      for (const s of src) if (s.sector) bySector.set(s.sector, [...(bySector.get(s.sector) ?? []), `${s.name} (${siteHost(s.host)})`]);
      const sectors = [...bySector.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, limits.aiSectors);
      for (const [sector, examples] of sectors) {
        if (!budget()) break;
        const { system, prompt } = aiPrompt(sector, examples, [...knownHosts]);
        if (stats.ai.tokens + approx(system + prompt) + 800 > limits.maxAiTokens) break;
        let json: unknown;
        try {
          const res = await deps.llm.complete({ task: 'discovery.sites', system, prompt, json: true, maxOutputTokens: 800 });
          stats.ai.tokens += res.inputTokens + res.outputTokens;
          json = firstJson(res.text);
        } catch (e) {
          stats.ai.error = (e as Error).message.slice(0, 200);
          break;
        }
        const sites = parseAiSites(json, knownHosts, 6);
        stats.ai.candidates += sites.length;
        for (const site of sites) {
          if (!budget()) break;
          await trySite(site.url, {
            origin: 'ai', name: site.name, sector, score: 2, evidence: { why: site.why, model: deps.llm.model },
            reason: `AI gợi ý cho ngành ${sector}${site.why ? `: ${site.why}` : ''}`,
          });
        }
      }
    }

    await pool.query(`UPDATE source_discovery_runs SET status = 'done', finished_at = now(), stats = $2 WHERE id = $1`, [runId, stats]);
    logger.info({ runId, stats }, 'source discovery done');
    return { runId, stats };
  } catch (e) {
    await pool.query(`UPDATE source_discovery_runs SET status = 'failed', finished_at = now(), stats = $2, error = $3 WHERE id = $1`,
      [runId, stats, (e as Error).message.slice(0, 500)]);
    throw e;
  }
}
