import type { FetchContext, FetchResult, PolicyDecision, Source } from '../types.js';

const CREDENTIAL_HEADERS = ['authorization', 'cookie', 'proxy-authorization', 'x-api-key'];
import type { PolicyEngine, PolicyResult } from '../governance/policy-engine.js';
import type { RawFetcher } from './raw-fetch.js';

export class PolicyDeniedError extends Error {
  constructor(public readonly decision: PolicyResult, public readonly url: string) {
    super(`policy denied (${decision.rule}): ${decision.reason}`);
  }
}

export interface DecisionSink {
  (entry: { source: Source; url: string; decision: PolicyResult }): Promise<void>;
}

/**
 * FetchContext handed to adapters. Every hop of a redirect chain is
 * re-evaluated by the Policy Engine, and every decision is recorded.
 */
export function createGuardedContext(opts: {
  source: Source;
  policy: PolicyEngine;
  raw: RawFetcher;
  record: DecisionSink;
  maxRedirects?: number;
}): FetchContext & { lastDecision(): PolicyDecision | undefined } {
  let last: PolicyDecision | undefined;
  const maxRedirects = opts.maxRedirects ?? 5;

  return {
    lastDecision: () => last,
    async fetch(url, init): Promise<FetchResult> {
      const headerNames = Object.keys(init?.headers ?? {}).map((h) => h.toLowerCase());
      const carriesCredentials = headerNames.some((h) => CREDENTIAL_HEADERS.includes(h));
      // ADR-001 §2.4 rule 5: credentials only for authorized sources.
      if (carriesCredentials && opts.source.category !== 'authorized') {
        const decision = {
          decision: 'deny' as const, rule: 'no_credentials',
          reason: 'credentials may only be sent for authorized sources', evaluatedAt: new Date().toISOString(),
        };
        await opts.record({ source: opts.source, url, decision });
        throw new PolicyDeniedError(decision, url);
      }
      let current = url;
      const originHost = new URL(url).host;
      for (let hop = 0; hop <= maxRedirects; hop++) {
        const decision = await opts.policy.evaluate({ source: opts.source, url: current, hop });
        await opts.record({ source: opts.source, url: current, decision });
        if (decision.decision === 'deny') throw new PolicyDeniedError(decision, current);
        last = decision;
        // Credentials never travel to a different host on redirect.
        const sameHost = new URL(current).host === originHost;
        const headers = sameHost ? init?.headers : Object.fromEntries(
          Object.entries(init?.headers ?? {}).filter(([k]) => !CREDENTIAL_HEADERS.includes(k.toLowerCase())),
        );
        const r = await opts.raw(current, { accept: init?.accept, method: init?.method, headers, body: init?.body });
        const loc = r.headers['location'];
        if (r.status >= 300 && r.status < 400 && loc && (init?.method ?? 'GET') === 'GET') {
          current = new URL(loc, current).toString();
          continue;
        }
        return { ...r, url, finalUrl: current };
      }
      throw new Error(`too many redirects fetching ${url}`);
    },
  };
}
