// Contracts from ADR-001 §2.5 and §2.6.

export type SourceKind = 'rss' | 'http' | 'api' | 'browser';
export type SourceCategory = 'web' | 'developer' | 'community' | 'authorized';

export interface Source {
  id: string;
  kind: SourceKind;
  category: SourceCategory;
  name: string;
  url: string;
  host: string;
  enabled: boolean;
  fetchIntervalMinutes: number;
  minIntervalMs: number | null;
  allowBrowser: boolean;
  respectRobots: boolean;
  retentionDays: number;
  config: Record<string, unknown>;
}

// ── Collection ──────────────────────────────────────────────

export interface FetchResult {
  url: string;
  finalUrl: string;
  status: number;
  contentType: string | null;
  headers: Record<string, string>;
  body: Uint8Array;
  fetchedAt: Date;
}

/** The only way an adapter may reach the network. Already policy-checked. */
export interface FetchInit {
  accept?: string;
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
}

export interface FetchContext {
  fetch(url: string, init?: FetchInit): Promise<FetchResult>;
}

export interface ParsedItem {
  externalId?: string;
  url?: string;
  title?: string;
  bodyText: string;
  author?: string;
  publishedAt?: Date;
  metadata?: Record<string, unknown>;
}

export interface SourceAdapter {
  kind: SourceKind;
  version: string;
  fetch(source: Source, ctx: FetchContext): Promise<FetchResult>;
  parse(result: FetchResult, source: Source): Promise<ParsedItem[]>;
}

// ── Processing / Intelligence ──────────────────────────────

export interface NormalizedDocument {
  id: string;
  sourceId: string;
  canonicalUrl: string | null;
  title: string | null;
  bodyText: string;
  author: string | null;
  publishedAt: Date | null;
  language: string | null;
  /** Set when this document is a near-duplicate (simhash) of an earlier one. */
  nearDuplicateOf: string | null;
  /** Earlier version of the same item (same source + dedup key), when the content changed. */
  previous?: { title: string | null; bodyText: string; firstSeenAt: Date } | null;
  firstSeenAt: Date;
  metadata: Record<string, unknown>;
}

import type { PackLlm } from './llm/types.js';

export interface PackContext {
  tenantId: string;
  /** Tenant-bound LLM access. Returns 'skipped' when disabled, over budget, or for near-duplicates. */
  llm: PackLlm;
  config: Record<string, unknown>;
  source: Pick<Source, 'id' | 'name' | 'url' | 'category' | 'kind'>;
}

export interface SignalDraft {
  type: string;
  /** Stable identity within (tenant, pack, type). Re-sightings update the same signal. */
  signalKey: string;
  label: string;
  score?: number;
  payload?: Record<string, unknown>;
  /** Short snippet stored on the occurrence for human review. */
  context?: string;
  /** When the event happened per the source (e.g. post time). Signal keeps the earliest. */
  eventAt?: Date | null;
}

export interface DomainPack {
  id: string;
  version: string;
  description: string;
  /** Describes pack_config for the console form. 'lines' = one value per line (string[]). */
  configFields?: { name: string; label: string; type: 'lines' | 'text' | 'number'; help?: string }[];
  /** Validate tenant-supplied pack_config; throw on invalid. */
  validateConfig?(config: unknown): Record<string, unknown>;
  classify(doc: NormalizedDocument, ctx: PackContext): Promise<SignalDraft[]>;
  /** If set, Core marks 'unverified' signals as 'expired' this long after event_at (or first_seen_at). */
  expireUnverifiedAfterHours?: number;
}

// ── Governance ──────────────────────────────────────────────

export interface PolicyDecision {
  decision: 'allow' | 'deny';
  rule: string;
  reason: string;
  evaluatedAt: string;
}
