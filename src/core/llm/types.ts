export interface LlmRequest {
  /** Stable task name, e.g. 'education.classify'. Part of the cache key. */
  task: string;
  system?: string;
  prompt: string;
  maxOutputTokens?: number;
  /** Ask the provider for a JSON object; the client parses it. */
  json?: boolean;
}

export interface LlmResponse {
  text: string;
  inputTokens: number;
  outputTokens: number;
}

/** A concrete model backend. Implementations live in src/core/llm/providers/. */
export interface LlmProvider {
  id: string;
  model: string;
  complete(req: LlmRequest): Promise<LlmResponse>;
}

export type LlmResult =
  | { status: 'ok'; text: string; json?: unknown; cached: boolean; inputTokens: number; outputTokens: number }
  | { status: 'skipped'; reason: 'llm_disabled' | 'budget_exhausted' | 'near_duplicate' | 'no_provider' }
  /** Provider failed after retries. Nothing is cached or charged; the pack decides how to proceed. */
  | { status: 'error'; error: string };

/** What a Domain Pack sees. Already bound to one tenant, pack and document. */
export interface PackLlm {
  complete(req: LlmRequest): Promise<LlmResult>;
}
