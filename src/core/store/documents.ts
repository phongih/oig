import type { Tx } from '../../lib/db.js';
import { sha256Hex } from '../../lib/hash.js';
import { canonicalizeUrl } from '../../lib/url.js';
import { collapse } from '../../lib/text.js';
import type { NormalizedDocument, ParsedItem } from '../types.js';
import { detectLanguage } from '../intelligence/language.js';
import { NEAR_DUPLICATE_MAX_DISTANCE, NEAR_DUPLICATE_WINDOW_DAYS, simhash, toSigned64 } from '../intelligence/simhash.js';

export function normalizeItem(item: ParsedItem, baseUrl: string) {
  let canonicalUrl: string | null = null;
  if (item.url) {
    try {
      canonicalUrl = canonicalizeUrl(item.url, baseUrl);
    } catch {
      canonicalUrl = null;
    }
  }
  const title = item.title ? collapse(item.title) : null;
  const bodyText = collapse(item.bodyText ?? '');
  const contentHash = sha256Hex(`${title ?? ''}\n${bodyText}`);
  const dedupKey = item.externalId?.trim() || canonicalUrl || `hash:${contentHash}`;
  return { canonicalUrl, title, bodyText, contentHash, dedupKey };
}

/**
 * Exact dedup (S2): same (source, dedup_key, content_hash) → re-sighting.
 * Changed content under the same key → a new document version.
 */
export async function upsertDocument(
  tx: Tx,
  input: { sourceId: string; evidenceId: string; baseUrl: string; item: ParsedItem },
): Promise<{ id: string; inserted: boolean; nearDuplicateOf: string | null }> {
  const n = normalizeItem(input.item, input.baseUrl);
  const lang = detectLanguage(n.title, n.bodyText);
  const sh = simhash(`${n.title ?? ''} ${n.bodyText}`);
  const { rows } = await tx.query(
    `INSERT INTO documents (source_id, first_evidence_id, last_evidence_id, dedup_key, canonical_url,
        title, body_text, author, published_at, content_hash, metadata,
        language, language_confidence, simhash)
     VALUES ($1,$2,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     ON CONFLICT (source_id, dedup_key, content_hash) DO UPDATE
       SET last_seen_at = now(), last_evidence_id = EXCLUDED.last_evidence_id,
           seen_count = documents.seen_count + 1
     RETURNING id, (xmax = 0) AS inserted, near_duplicate_of`,
    [
      input.sourceId, input.evidenceId, n.dedupKey, n.canonicalUrl, n.title, n.bodyText,
      input.item.author ?? null, input.item.publishedAt ?? null, n.contentHash, input.item.metadata ?? {},
      lang.language, lang.confidence, sh === null ? null : toSigned64(sh).toString(),
    ],
  );
  const row = rows[0];
  let nearDuplicateOf: string | null = row.near_duplicate_of;
  if (row.inserted && sh !== null) {
    nearDuplicateOf = await linkNearDuplicate(tx, row.id, sh, input.sourceId, n.dedupKey);
  }
  return { id: row.id, inserted: row.inserted, nearDuplicateOf };
}

/**
 * Near-duplicate (S3): link to the closest earlier canonical document (any
 * source) within Hamming distance NEAR_DUPLICATE_MAX_DISTANCE, among documents
 * first seen in the last NEAR_DUPLICATE_WINDOW_DAYS. Exact scan with bit_count;
 * fine to ~10^6 fingerprinted rows. Beyond that, switch to multi-index hashing.
 */
async function linkNearDuplicate(tx: Tx, documentId: string, sh: bigint, sourceId: string, dedupKey: string): Promise<string | null> {
  // Earlier versions of the same item (same source + key) are not duplicates: a small
  // edit to a watched page is exactly the change we want to analyse.
  const { rows } = await tx.query(
    `SELECT id, bit_count((simhash # $1::bigint)::bit(64))::int AS dist
       FROM documents
      WHERE id <> $2 AND simhash IS NOT NULL AND near_duplicate_of IS NULL
        AND first_seen_at >= now() - make_interval(days => $3)
        AND NOT (source_id = $4 AND dedup_key = $5)
      ORDER BY dist ASC, first_seen_at ASC
      LIMIT 1`,
    [toSigned64(sh).toString(), documentId, NEAR_DUPLICATE_WINDOW_DAYS, sourceId, dedupKey],
  );
  const best = rows[0];
  if (!best || best.dist > NEAR_DUPLICATE_MAX_DISTANCE) return null;
  await tx.query('UPDATE documents SET near_duplicate_of = $2, near_duplicate_distance = $3 WHERE id = $1', [
    documentId, best.id, best.dist,
  ]);
  return best.id;
}

export async function getDocument(q: Pick<Tx, 'query'>, id: string): Promise<NormalizedDocument | null> {
  const { rows } = await q.query('SELECT * FROM documents WHERE id = $1', [id]);
  const r = rows[0];
  if (!r) return null;
  return {
    id: r.id,
    sourceId: r.source_id,
    canonicalUrl: r.canonical_url,
    title: r.title,
    bodyText: r.body_text,
    author: r.author,
    publishedAt: r.published_at,
    language: r.language,
    nearDuplicateOf: r.near_duplicate_of,
    previous: null,
    firstSeenAt: r.first_seen_at,
    metadata: r.metadata ?? {},
  };
}

/** The most recent earlier version of the same item (content changed under the same key). */
export async function getPreviousVersion(q: Pick<Tx, 'query'>, documentId: string): Promise<NormalizedDocument['previous']> {
  const { rows } = await q.query(
    `SELECT p.title, p.body_text, p.first_seen_at
       FROM documents d
       JOIN documents p ON p.source_id = d.source_id AND p.dedup_key = d.dedup_key AND p.id <> d.id
                       AND p.first_seen_at < d.first_seen_at
      WHERE d.id = $1
      ORDER BY p.first_seen_at DESC LIMIT 1`,
    [documentId],
  );
  const r = rows[0];
  return r ? { title: r.title, bodyText: r.body_text, firstSeenAt: r.first_seen_at } : null;
}
