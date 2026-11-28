import type { DomainPack } from '../core/types.js';
import { referralPack } from './referral/index.js';
import { educationPack } from './education/index.js';

// Adding a pack = add a folder + one line here (ADR-001 P5).
// Planned: 'learning-market' (Pack 03, OGC).
const packs = new Map<string, DomainPack>([referralPack, educationPack].map((p) => [p.id, p]));

export function getPack(id: string): DomainPack | undefined {
  return packs.get(id);
}

export function listPacks(): DomainPack[] {
  return [...packs.values()];
}
