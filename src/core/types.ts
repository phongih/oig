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

// ── Evaluation (labelled test sets) ─────────────────────────

/** What a human labels, and what a pack's output is reduced to, for one item. */
export interface EvalPrediction {
  relevant: boolean;
  /** Organisation the item is about (school, company, project id), or 'market'. */
  entity: string | null;
  topics: string[];
  sentiment: string | null;
  method?: string;
}

export interface EvalLabel extends EvalPrediction {
  /** Excluded from scoring when the labeller is unsure. */
  unsure?: boolean;
  /** Items sharing an event tag report the same story (for duplicate scoring). */
  event?: string | null;
  note?: string;
}

/** Packs that can be scored against a labelled set implement this. */
export interface PackEvaluation {
  entities(config: Record<string, unknown>): { id: string; name: string }[];
  topics: { id: string; label: string }[];
  sentiments: { id: string; label: string }[];
  /** Reduce classify() output for one document to a prediction. */
  predict(drafts: SignalDraft[]): EvalPrediction;
}

export interface DomainPack {
  id: string;
  version: string;
  /** Display name; falls back to id. */
  name?: string;
  description: string;
  /** Built from an imported oig.pack/v1 manifest rather than code. */
  declarative?: boolean;
  /** Sector whose sources suit this pack (matched against sources.sector when onboarding a tenant). */
  sector?: string;
  /** Whether classify() may call the LLM (so the tenant needs an AI budget to get the full analysis). */
  usesLlm?: boolean;
  /** Describes pack_config for the console form. 'lines' = one value per line (string[]). */
  configFields?: { name: string; label: string; type: 'lines' | 'text' | 'number'; help?: string }[];
  /** Validate tenant-supplied pack_config; throw on invalid. */
  validateConfig?(config: unknown): Record<string, unknown>;
  classify(doc: NormalizedDocument, ctx: PackContext): Promise<SignalDraft[]>;
  /** Present when the pack supports labelled evaluation sets. */
  evaluation?: PackEvaluation;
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
