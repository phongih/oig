import type { FetchContext, FetchResult, PolicyDecision, Source } from '../types.js';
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
      let current = url;
      for (let hop = 0; hop <= maxRedirects; hop++) {
        const decision = await opts.policy.evaluate({ source: opts.source, url: current, hop });
        await opts.record({ source: opts.source, url: current, decision });
        if (decision.decision === 'deny') throw new PolicyDeniedError(decision, current);
        last = decision;
        const r = await opts.raw(current, { accept: init?.accept });
        const loc = r.headers['location'];
        if (r.status >= 300 && r.status < 400 && loc) {
          current = new URL(loc, current).toString();
          continue;
        }
        return { ...r, url, finalUrl: current };
      }
      throw new Error(`too many redirects fetching ${url}`);
    },
  };
}
