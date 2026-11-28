import { createHash, randomBytes } from 'node:crypto';

export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

/** API keys look like `oig_<prefix>_<secret>`; only the sha256 is stored. */
export function generateApiKey(): { key: string; prefix: string; hash: string } {
  const prefix = randomBytes(4).toString('hex');
  const secret = randomBytes(24).toString('base64url');
  const key = `oig_${prefix}_${secret}`;
  return { key, prefix, hash: sha256Hex(key) };
}
