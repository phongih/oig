import { getAdapter } from '../../adapters/index.js';
import { db, withSystem } from '../../lib/db.js';
import { logger } from '../../lib/logger.js';
import { createGuardedContext, PolicyDeniedError } from '../collection/guarded-client.js';
import type { Runtime } from '../runtime.js';
import { recordAudit } from '../store/audit.js';
import { upsertDocument } from '../store/documents.js';
import { insertEvidence } from '../store/evidence.js';
import { getSource } from '../store/sources.js';
import { ConfigError } from '../../adapters/api/types.js';

export type CollectOutcome =
  | { status: 'collected'; evidenceId: string; httpStatus: number; items: number; newDocumentIds: string[]; unchanged: boolean }
  | { status: 'denied'; rule: string; reason: string; retryAfterMs?: number }
  | { status: 'skipped'; reason: string };

export async function collectSource(rt: Runtime, sourceId: string): Promise<CollectOutcome> {
  const source = await getSource(db(), sourceId);
  if (!source) return { status: 'skipped', reason: 'source not found' };

  const adapter = getAdapter(source.kind);
  const ctx = createGuardedContext({
    source,
    policy: rt.policy,
    raw: rt.raw,
    record: ({ url, decision }) =>
      recordAudit(db(), {
        actor: 'collector',
        action: 'fetch',
        target: url,
        decision: decision.decision,
        reason: `${decision.rule}: ${decision.reason}`,
        detail: { sourceId: source.id },
      }),
  });

  let result;
  try {
    result = await adapter.fetch(source, ctx);
  } catch (err) {
    if (err instanceof PolicyDeniedError) {
      return { status: 'denied', rule: err.decision.rule, reason: err.decision.reason, retryAfterMs: err.decision.retryAfterMs };
    }
    if (err instanceof ConfigError) {
      // Missing credentials / bad source config: retrying will not help.
      await recordAudit(db(), { actor: 'collector', action: 'fetch.config_error', target: source.url, reason: err.message, detail: { sourceId: source.id } });
      return { status: 'skipped', reason: `config: ${err.message}` };
    }
    throw err;
  }

  const decision = ctx.lastDecision()!;
  return withSystem(async (tx) => {
    const ev = await insertEvidence(tx, {
      sourceId: source.id,
      result,
      adapter: adapter.kind,
      adapterVersion: adapter.version,
      decision,
    });
    await tx.query('UPDATE sources SET last_fetched_at = now() WHERE id = $1', [source.id]);

    if (result.status < 200 || result.status >= 300) {
      logger.warn({ sourceId: source.id, status: result.status }, 'non-2xx response stored as evidence');
      return { status: 'collected', evidenceId: ev.id, httpStatus: result.status, items: 0, newDocumentIds: [], unchanged: ev.unchanged } as const;
    }

    const items = await adapter.parse(result, source);
    const newDocumentIds: string[] = [];
    for (const item of items) {
      const doc = await upsertDocument(tx, { sourceId: source.id, evidenceId: ev.id, baseUrl: result.finalUrl, item });
      if (doc.inserted) newDocumentIds.push(doc.id);
    }
    return { status: 'collected', evidenceId: ev.id, httpStatus: result.status, items: items.length, newDocumentIds, unchanged: ev.unchanged } as const;
  });
}
