import { db, withTenant } from '../../lib/db.js';
import { listPacks } from '../../packs/index.js';
import { expireStaleSignals } from '../store/signals.js';

/** Expire stale unverified signals for every pack that declares an expiry, tenant by tenant (RLS-bound). */
export async function expireSignals(): Promise<{ expired: number }> {
  const packs = listPacks().filter((p) => p.expireUnverifiedAfterHours);
  if (!packs.length) return { expired: 0 };
  const { rows } = await db().query('SELECT id FROM oig_active_tenants()');
  let expired = 0;
  for (const t of rows) {
    await withTenant(t.id, async (tx) => {
      for (const p of packs) expired += await expireStaleSignals(tx, p.id, p.expireUnverifiedAfterHours!);
    });
  }
  return { expired };
}
