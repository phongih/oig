import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/** Returns true for loopback, private, link-local, CGNAT, multicast and reserved ranges. */
export function isPrivateAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const [a = 0, b = 0] = ip.split('.').map(Number);
    return (
      a === 0 || a === 10 || a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (v === 6) {
    const x = ip.toLowerCase();
    if (x === '::1' || x === '::') return true;
    if (x.startsWith('::ffff:')) return isPrivateAddress(x.slice(7));
    return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(x);
  }
  return true; // not an IP → treat as unsafe
}

export interface NetworkGuard {
  /** Resolves `host`; returns a deny reason, or null if every address is public. */
  check(host: string): Promise<string | null>;
}

export function createNetworkGuard(opts: { allowPrivate: boolean }): NetworkGuard {
  return {
    async check(host) {
      if (opts.allowPrivate) return null;
      const bare = host.replace(/^\[|\]$/g, '');
      let addrs: string[];
      if (isIP(bare)) {
        addrs = [bare];
      } else {
        try {
          addrs = (await lookup(bare, { all: true })).map((a) => a.address);
        } catch {
          return `DNS resolution failed for ${host}`;
        }
      }
      const bad = addrs.find(isPrivateAddress);
      return bad ? `${host} resolves to non-public address ${bad}` : null;
    },
  };
}
