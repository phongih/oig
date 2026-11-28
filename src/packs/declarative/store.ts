import { db } from '../../lib/db.js';
import { logger } from '../../lib/logger.js';
import { setDeclaredPacks, type PackStatus } from '../index.js';
import { createDeclarativePack } from './engine.js';
import { manifestSchema } from './manifest.js';

let lastLoad = 0;

/** (Re)load declarative packs from the database into the registry. */
export async function loadDeclaredPacks(): Promise<number> {
  const { rows } = await db().query('SELECT id, status, manifest FROM pack_definitions');
  const entries = [];
  for (const r of rows) {
    const m = manifestSchema.safeParse(r.manifest);
    if (!m.success) { logger.error({ pack: r.id }, 'stored pack manifest no longer valid; skipped'); continue; }
    entries.push({ pack: createDeclarativePack(m.data), status: r.status as PackStatus });
  }
  setDeclaredPacks(entries);
  lastLoad = Date.now();
  return entries.length;
}

/** Reload at most every `minMs` (used when a pack id is unknown, e.g. just activated in the API). */
export async function refreshDeclaredPacks(minMs = 10_000): Promise<void> {
  if (Date.now() - lastLoad < minMs) return;
  await loadDeclaredPacks().catch((e) => logger.warn({ err: (e as Error).message }, 'could not load declarative packs'));
}
