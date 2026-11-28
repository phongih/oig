import { Agent, fetch as undiciFetch } from 'undici';
import type { FetchResult } from '../types.js';

export interface RawFetchOptions {
  accept?: string;
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  maxBytes?: number;
  /** Only used by the robots.txt loader; normal fetches follow redirects via the guarded client. */
  maxRedirects?: number;
}

export type RawFetcher = (url: string, opts?: RawFetchOptions) => Promise<FetchResult>;

export class FetchTooLargeError extends Error {}

/** Single low-level HTTP primitive: fixed UA, timeout, byte cap, no cookies, manual redirects. */
export function createRawFetcher(cfg: {
  userAgent: string;
  timeoutMs: number;
  maxBytes: number;
  /** Socket-level DNS lookup (see createGuardedLookup). */
  lookup?: (hostname: string, options: any, cb: any) => void;
}): RawFetcher {
  const dispatcher = new Agent({ connect: { timeout: cfg.timeoutMs, ...(cfg.lookup ? { lookup: cfg.lookup } : {}) } });
  async function once(url: string, opts: RawFetchOptions): Promise<FetchResult> {
    const res = await undiciFetch(url, {
      dispatcher,
      method: opts.method ?? 'GET',
      redirect: 'manual',
      headers: {
        'user-agent': cfg.userAgent,
        accept: opts.accept ?? '*/*',
        'accept-encoding': 'gzip, deflate, br',
        ...(opts.headers ?? {}),
      },
      body: opts.body,
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
    const limit = opts.maxBytes ?? cfg.maxBytes;
    const declared = Number(res.headers.get('content-length') ?? '0');
    if (declared > limit) {
      await res.body?.cancel();
      throw new FetchTooLargeError(`response declares ${declared} bytes > limit ${limit}`);
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    if (res.body) {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > limit) {
          await reader.cancel();
          throw new FetchTooLargeError(`response exceeded ${limit} bytes`);
        }
        chunks.push(value);
      }
    }
    const body = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      body.set(c, off);
      off += c.byteLength;
    }
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      if (k !== 'set-cookie') headers[k] = v;
    });
    return {
      url,
      finalUrl: url,
      status: res.status,
      contentType: res.headers.get('content-type'),
      headers,
      body,
      fetchedAt: new Date(),
    };
  }

  return async (url, opts = {}) => {
    let current = url;
    const max = opts.maxRedirects ?? 0;
    for (let hop = 0; ; hop++) {
      const r = await once(current, opts);
      const loc = r.headers['location'];
      if (r.status >= 300 && r.status < 400 && loc && hop < max) {
        current = new URL(loc, current).toString();
        continue;
      }
      return { ...r, url };
    }
  };
}
