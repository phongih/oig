import type { Tx } from '../../lib/db.js';
import { sha256Hex } from '../../lib/hash.js';
import { canonicalizeUrl } from '../../lib/url.js';
import { collapse } from '../../lib/text.js';
import type { NormalizedDocument, ParsedItem } from '../types.js';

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
): Promise<{ id: string; inserted: boolean }> {
  const n = normalizeItem(input.item, input.baseUrl);
  const { rows } = await tx.query(
    `INSERT INTO documents (source_id, first_evidence_id, last_evidence_id, dedup_key, canonical_url,
        title, body_text, author, published_at, content_hash, metadata)
     VALUES ($1,$2,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (source_id, dedup_key, content_hash) DO UPDATE
       SET last_seen_at = now(), last_evidence_id = EXCLUDED.last_evidence_id,
           seen_count = documents.seen_count + 1
     RETURNING id, (xmax = 0) AS inserted`,
    [
      input.sourceId, input.evidenceId, n.dedupKey, n.canonicalUrl, n.title, n.bodyText,
      input.item.author ?? null, input.item.publishedAt ?? null, n.contentHash, input.item.metadata ?? {},
    ],
  );
  return { id: rows[0].id, inserted: rows[0].inserted };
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
    firstSeenAt: r.first_seen_at,
    metadata: r.metadata ?? {},
  };
}
