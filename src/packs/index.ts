import type { DomainPack } from '../core/types.js';
import { referralPack } from './referral/index.js';
import { educationPack } from './education/index.js';

/**
 * Two kinds of Domain Pack (ADR-001 P5: adding a pack never changes Core):
 *  - built-in: code in a folder here, one line below;
 *  - declarative: an imported oig.pack/v1 manifest, loaded from the database
 *    (see declarative/store.ts) and run by the shared engine.
 * Only 'active' declarative packs are offered for subscriptions and processing;
 * 'draft' ones can be evaluated before they are switched on.
 */
const builtin = new Map<string, DomainPack>([referralPack, educationPack].map((p) => [p.id, p]));

export type PackStatus = 'draft' | 'active' | 'disabled';
let declared = new Map<string, { pack: DomainPack; status: PackStatus }>();

export function isBuiltinPack(id: string): boolean {
  return builtin.has(id);
}

export function getPack(id: string, opts: { includeDraft?: boolean } = {}): DomainPack | undefined {
  const b = builtin.get(id);
  if (b) return b;
  const d = declared.get(id);
  if (!d) return undefined;
  return d.status === 'active' || (opts.includeDraft && d.status === 'draft') ? d.pack : undefined;
}

export function listPacks(opts: { includeDraft?: boolean } = {}): DomainPack[] {
  return [
    ...builtin.values(),
    ...[...declared.values()].filter((d) => d.status === 'active' || (opts.includeDraft && d.status === 'draft')).map((d) => d.pack),
  ];
}

export function setDeclaredPacks(entries: { pack: DomainPack; status: PackStatus }[]): void {
  declared = new Map(entries.filter((e) => !builtin.has(e.pack.id)).map((e) => [e.pack.id, e]));
}
