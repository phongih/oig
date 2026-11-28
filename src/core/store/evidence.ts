import type { Tx } from '../../lib/db.js';
import { sha256Hex } from '../../lib/hash.js';
import type { FetchResult, PolicyDecision } from '../types.js';

const KEEP_HEADERS = ['content-type', 'content-length', 'etag', 'last-modified', 'date', 'server', 'cache-control'];

/**
 * Append one evidence row. If the body is byte-identical to the latest stored
 * body for this source, raw is not duplicated; the row points at the earlier one.
 */
export async function insertEvidence(
  tx: Tx,
  input: { sourceId: string; result: FetchResult; adapter: string; adapterVersion: string; decision: PolicyDecision },
): Promise<{ id: string; contentHash: string; unchanged: boolean }> {
  const { result } = input;
  const contentHash = sha256Hex(result.body);
  const prev = await tx.query(
    `SELECT id FROM evidence
      WHERE source_id = $1 AND content_hash = $2 AND raw IS NOT NULL
      ORDER BY fetched_at DESC LIMIT 1`,
    [input.sourceId, contentHash],
  );
  const refId: string | null = prev.rows[0]?.id ?? null;
  const headers = Object.fromEntries(
    Object.entries(result.headers).filter(([k]) => KEEP_HEADERS.includes(k)),
  );
  const { rows } = await tx.query(
    `INSERT INTO evidence (source_id, url, final_url, fetched_at, http_status, content_type,
        content_hash, byte_size, raw, raw_ref_evidence_id, adapter, adapter_version,
        response_headers, policy_decision)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
    [
      input.sourceId, result.url, result.finalUrl, result.fetchedAt, result.status, result.contentType,
      contentHash, result.body.byteLength, refId ? null : Buffer.from(result.body), refId,
      input.adapter, input.adapterVersion, headers, input.decision,
    ],
  );
  return { id: rows[0].id, contentHash, unchanged: refId !== null };
}

/** Retention: drop raw bodies past each source's retention window. Provenance metadata stays. */
export async function purgeExpiredRaw(tx: Tx): Promise<number> {
  const res = await tx.query(
    `UPDATE evidence e SET raw = NULL, raw_purged_at = now()
       FROM sources s
      WHERE s.id = e.source_id AND e.raw IS NOT NULL
        AND e.fetched_at < now() - make_interval(days => s.retention_days)`,
  );
  return res.rowCount ?? 0;
}
