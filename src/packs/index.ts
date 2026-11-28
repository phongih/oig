import type { DomainPack } from '../core/types.js';
import { referralPack } from './referral/index.js';

// Adding a pack = add a folder + one line here (ADR-001 P5).
// Planned: 'education' (Pack 02, EduOS) and 'learning-market' (Pack 03, OGC).
const packs = new Map<string, DomainPack>([[referralPack.id, referralPack]]);

export function getPack(id: string): DomainPack | undefined {
  return packs.get(id);
}

export function listPacks(): DomainPack[] {
  return [...packs.values()];
}
