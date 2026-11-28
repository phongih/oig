import type { SourceAdapter, SourceKind } from '../core/types.js';
import { httpPageAdapter } from './http-page.js';
import { rssAdapter } from './rss.js';

// Adding an adapter = add a file + one line here. Core is not touched (ADR-001 P5).
// 'api' adapters (GitHub, Reddit official API) and 'browser' (Playwright) arrive in S4+.
const adapters = new Map<SourceKind, SourceAdapter>([
  [rssAdapter.kind, rssAdapter],
  [httpPageAdapter.kind, httpPageAdapter],
]);

export function getAdapter(kind: SourceKind): SourceAdapter {
  const a = adapters.get(kind);
  if (!a) throw new Error(`no adapter registered for source kind '${kind}'`);
  return a;
}

export function registeredAdapterKinds(): SourceKind[] {
  return [...adapters.keys()];
}
