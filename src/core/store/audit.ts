import type { Tx } from '../../lib/db.js';

export interface AuditEntry {
  tenantId?: string | null;
  actor: string;
  action: string;
  target?: string;
  decision?: 'allow' | 'deny';
  reason?: string;
  detail?: Record<string, unknown>;
}

export async function recordAudit(q: Pick<Tx, 'query'>, e: AuditEntry): Promise<void> {
  await q.query(
    `INSERT INTO audit_log (tenant_id, actor, action, target, decision, reason, detail)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [e.tenantId ?? null, e.actor, e.action, e.target ?? null, e.decision ?? null, e.reason ?? null, e.detail ?? {}],
  );
}
