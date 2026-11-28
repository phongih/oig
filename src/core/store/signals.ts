import type { Tx } from '../../lib/db.js';
import type { SignalDraft } from '../types.js';

/** Must run inside withTenant(). RLS rejects writes for any other tenant. */
export async function recordSignal(
  tx: Tx,
  input: { tenantId: string; packId: string; packVersion: string; documentId: string; draft: SignalDraft },
): Promise<{ signalId: string; newSignal: boolean; newOccurrence: boolean }> {
  const d = input.draft;
  const s = await tx.query(
    `INSERT INTO signals (tenant_id, pack_id, pack_version, type, signal_key, label, score, payload)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (tenant_id, pack_id, type, signal_key) DO UPDATE SET pack_version = EXCLUDED.pack_version
     RETURNING id, (xmax = 0) AS inserted`,
    [input.tenantId, input.packId, input.packVersion, d.type, d.signalKey, d.label, d.score ?? null, d.payload ?? {}],
  );
  const signalId: string = s.rows[0].id;
  const newSignal: boolean = s.rows[0].inserted;

  const o = await tx.query(
    `INSERT INTO signal_occurrences (tenant_id, signal_id, document_id, context)
     VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING 1`,
    [input.tenantId, signalId, input.documentId, d.context?.slice(0, 1000) ?? null],
  );
  const newOccurrence = (o.rowCount ?? 0) > 0;
  if (newOccurrence && !newSignal) {
    await tx.query(
      `UPDATE signals SET occurrence_count = occurrence_count + 1, last_seen_at = now() WHERE id = $1`,
      [signalId],
    );
  }
  return { signalId, newSignal, newOccurrence };
}
