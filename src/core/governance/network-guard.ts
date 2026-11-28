import { lookup } from 'node:dns/promises';
import { lookup as dnsLookup } from 'node:dns';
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

type LookupCb = (err: NodeJS.ErrnoException | null, address: string | { address: string; family: number }[], family?: number) => void;

/**
 * `lookup` for the socket layer: the address actually connected to is the one
 * checked here, so a host cannot pass the policy check and then re-resolve to a
 * private address (DNS rebinding). IP literals skip lookup; the policy-time
 * check covers those.
 */
export function createGuardedLookup(opts: { allowPrivate: boolean }) {
  return (hostname: string, options: { all?: boolean; family?: number } | undefined, cb: LookupCb): void => {
    dnsLookup(hostname, { ...(options ?? {}), all: true }, (err, addrs) => {
      if (err) return cb(err, '');
      if (!opts.allowPrivate) {
        const bad = addrs.find((a) => isPrivateAddress(a.address));
        if (bad) {
          const e = new Error(`${hostname} resolved to non-public address ${bad.address} at connect time`) as NodeJS.ErrnoException;
          e.code = 'EOIGPRIVATE';
          return cb(e, '');
        }
      }
      const first = addrs[0];
      if (!first) return cb(Object.assign(new Error(`no addresses for ${hostname}`), { code: 'ENOTFOUND' }), '');
      if (options?.all) cb(null, addrs);
      else cb(null, first.address, first.family);
    });
  };
}
