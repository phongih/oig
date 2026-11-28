import { getPack } from '../../packs/index.js';
import { refreshDeclaredPacks } from '../../packs/declarative/store.js';
import { db, withTenant } from '../../lib/db.js';
import { logger } from '../../lib/logger.js';
import { getDocument, getPreviousVersion } from '../store/documents.js';
import { getSource } from '../store/sources.js';
import { recordSignal } from '../store/signals.js';
import { createPackLlm } from '../llm/client.js';
import type { LlmProvider } from '../llm/types.js';

export interface ProcessOutcome {
  documentId: string;
  runs: { tenantId: string; packId: string; signals: number; newSignals: number; error?: string }[];
}

/** Run every subscribed (tenant, pack) over one document. Each tenant writes in its own RLS-bound transaction. */
export async function processDocument(documentId: string, opts: { llm?: LlmProvider | null } = {}): Promise<ProcessOutcome> {
  const doc = await getDocument(db(), documentId);
  if (!doc) return { documentId, runs: [] };
  const source = await getSource(db(), doc.sourceId);
  if (!source) return { documentId, runs: [] };
  doc.previous = await getPreviousVersion(db(), doc.id);

  const subs = await db().query(
    'SELECT tenant_id, pack_id, pack_config FROM oig_source_subscribers($1)',
    [doc.sourceId],
  );

  const runs: ProcessOutcome['runs'] = [];
  for (const sub of subs.rows) {
    let pack = getPack(sub.pack_id);
    if (!pack) { await refreshDeclaredPacks(); pack = getPack(sub.pack_id); } // e.g. activated since the last reload
    if (!pack) {
      runs.push({ tenantId: sub.tenant_id, packId: sub.pack_id, signals: 0, newSignals: 0, error: 'unknown pack' });
      continue;
    }
    try {
      const drafts = await pack.classify(doc, {
        tenantId: sub.tenant_id,
        llm: createPackLlm({
          provider: opts.llm ?? null, tenantId: sub.tenant_id, packId: pack.id, documentId: doc.id,
          nearDuplicate: doc.nearDuplicateOf !== null,
        }),
        config: sub.pack_config ?? {},
        source: { id: source.id, name: source.name, url: source.url, category: source.category, kind: source.kind },
      });
      let newSignals = 0;
      await withTenant(sub.tenant_id, async (tx) => {
        for (const draft of drafts) {
          const r = await recordSignal(tx, {
            tenantId: sub.tenant_id, packId: pack.id, packVersion: pack.version, documentId: doc.id, draft,
          });
          if (r.newSignal) newSignals++;
        }
      });
      runs.push({ tenantId: sub.tenant_id, packId: pack.id, signals: drafts.length, newSignals });
    } catch (err) {
      logger.error({ err, documentId, tenantId: sub.tenant_id, packId: sub.pack_id }, 'pack run failed');
      runs.push({ tenantId: sub.tenant_id, packId: sub.pack_id, signals: 0, newSignals: 0, error: (err as Error).message });
    }
  }
  return { documentId, runs };
}
