import { createHash } from 'node:crypto';

/** Unicode-aware tokens: letters/digits, lowercased, diacritics kept (they carry meaning in Vietnamese). */
export function tokenize(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

function hash64(s: string): bigint {
  return createHash('sha1').update(s).digest().readBigUInt64BE(0);
}

export const SIMHASH_MIN_TOKENS = 20;
/**
 * Calibrated on test/fixtures (≈140-word article, 200 trials each): 1–3 word
 * edits → p90 distance 5–8; unrelated text → min 25. 8 keeps a wide margin.
 */
export const NEAR_DUPLICATE_MAX_DISTANCE = 8;
/** Only documents first seen within this window are compared. */
export const NEAR_DUPLICATE_WINDOW_DAYS = 90;

/**
 * 64-bit simhash over word 3-shingles. Returns null for texts too short to
 * fingerprint reliably.
 */
export function simhash(text: string): bigint | null {
  const tokens = tokenize(text);
  if (tokens.length < SIMHASH_MIN_TOKENS) return null;
  const weights = new Map<string, number>();
  for (let i = 0; i + 2 < tokens.length; i++) {
    const sh = `${tokens[i]} ${tokens[i + 1]} ${tokens[i + 2]}`;
    weights.set(sh, (weights.get(sh) ?? 0) + 1);
  }
  const v = new Array<number>(64).fill(0);
  for (const [sh, w] of weights) {
    const h = hash64(sh);
    for (let b = 0; b < 64; b++) v[b]! += (h >> BigInt(b)) & 1n ? w : -w;
  }
  let out = 0n;
  for (let b = 0; b < 64; b++) if (v[b]! > 0) out |= 1n << BigInt(b);
  return out;
}

export function hamming(a: bigint, b: bigint): number {
  let x = a ^ b;
  let n = 0;
  while (x) {
    n += Number(x & 1n);
    x >>= 1n;
  }
  return n;
}

/** Postgres bigint is signed; store the same 64 bits as a signed value. */
export function toSigned64(u: bigint): bigint {
  return BigInt.asIntN(64, u);
}

