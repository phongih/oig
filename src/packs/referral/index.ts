import { runInNewContext } from 'node:vm';
import { z } from 'zod';
import { logger } from '../../lib/logger.js';
import type { DomainPack, NormalizedDocument, PackContext, SignalDraft } from '../../core/types.js';

/**
 * Pack 01 — Referral Intelligence.
 *
 * S1 scope: pattern-based discovery of referral links in collected documents.
 * Each distinct link becomes one signal (signal_key = normalized link); every
 * re-sighting adds an occurrence, so first-seen time, sources and history are
 * kept automatically by Core. Verification status is set via the API.
 *
 * S4 will port the v1/v2 prototype logic (its patterns, sources and
 * verification checks) into this pack.
 */

// Placeholder default. Replace with the exact patterns from prototype v1/v2.
export const DEFAULT_PATTERNS = [String.raw`https?://(?:www\.)?claude\.ai/referral/[A-Za-z0-9_-]{4,64}`];

const MAX_SCAN_CHARS = 200_000;
/** Per-pattern wall-clock budget. A catastrophic-backtracking pattern is abandoned, not allowed to stall the worker. */
export const PATTERN_TIMEOUT_MS = 250;

/** Runs one regex over the text inside a vm with a timeout. Returns null if the budget was exceeded. */
export function safeMatchAll(pattern: string, text: string, timeoutMs = PATTERN_TIMEOUT_MS): { match: string; index: number }[] | null {
  try {
    const json = runInNewContext(
      `(() => { const out = []; const re = new RegExp(pattern, 'gi');
         for (const m of text.matchAll(re)) { out.push({ match: m[0], index: m.index }); if (out.length >= 1000) break; }
         return JSON.stringify(out); })()`,
      { pattern, text },
      { timeout: timeoutMs },
    ) as string;
    return JSON.parse(json);
  } catch (err) {
    if ((err as { code?: string }).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return null;
    throw err;
  }
}

const configSchema = z.object({
  patterns: z
    .array(z.string().min(3).max(300))
    .max(20)
    .optional()
    .refine((ps) => (ps ?? []).every((p) => { try { new RegExp(p); return true; } catch { return false; } }), {
      message: 'every pattern must be a valid regular expression',
    }),
});

function normalizeMatch(raw: string): string {
  const trimmed = raw.replace(/[).,;:!?'"\]>]+$/, '');
  try {
    const u = new URL(trimmed);
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, '');
    u.protocol = 'https:';
    u.hash = '';
    u.search = '';
    return u.toString();
  } catch {
    return trimmed;
  }
}

function snippet(text: string, index: number, length: number): string {
  const start = Math.max(0, index - 80);
  const end = Math.min(text.length, index + length + 80);
  return `${start > 0 ? '…' : ''}${text.slice(start, end).replace(/\s+/g, ' ')}${end < text.length ? '…' : ''}`;
}

export const referralPack: DomainPack = {
  id: 'referral',
  version: '0.1.0',
  description: 'Discovers referral links, tracking first appearance, sources and verification status.',

  validateConfig(config) {
    return configSchema.parse(config ?? {});
  },

  async classify(doc: NormalizedDocument, ctx: PackContext): Promise<SignalDraft[]> {
    const cfg = configSchema.parse(ctx.config ?? {});
    const patterns = cfg.patterns?.length ? cfg.patterns : DEFAULT_PATTERNS;

    const links = Array.isArray(doc.metadata.links) ? (doc.metadata.links as string[]).join('\n') : '';
    const haystack = [doc.title ?? '', doc.bodyText, links].join('\n').slice(0, MAX_SCAN_CHARS);

    const found = new Map<string, SignalDraft>();
    for (const pattern of patterns) {
      const matches = safeMatchAll(pattern, haystack);
      if (matches === null) {
        logger.warn({ tenantId: ctx.tenantId, documentId: doc.id, pattern }, 'referral pattern exceeded time budget; skipped');
        continue;
      }
      for (const m of matches) {
        const key = normalizeMatch(m.match);
        if (found.has(key)) continue;
        found.set(key, {
          type: 'referral_link',
          signalKey: key,
          label: key,
          score: 1,
          payload: {
            matchedPattern: pattern,
            documentUrl: doc.canonicalUrl,
            documentTitle: doc.title,
            sourceName: ctx.source.name,
            publishedAt: doc.publishedAt?.toISOString() ?? null,
          },
          context: snippet(haystack, m.index, m.match.length),
        });
      }
    }
    return [...found.values()];
  },
};
