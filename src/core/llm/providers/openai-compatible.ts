import { Agent, fetch } from 'undici';
import type { LlmProvider, LlmRequest, LlmResponse } from '../types.js';

/**
 * Any provider that speaks the OpenAI Chat Completions API
 * (POST {baseUrl}/chat/completions). Groq, OpenAI, DeepSeek, Together,
 * OpenRouter, vLLM and Ollama differ only in base URL, auth and a few knobs,
 * which live in PRESETS below.
 */
export interface OpenAICompatibleOptions {
  id: string;
  baseUrl: string;
  apiKey?: string;
  model: string;
  /** Which request field carries the output cap. */
  maxTokensParam?: 'max_tokens' | 'max_completion_tokens';
  supportsJsonMode?: boolean;
  timeoutMs?: number;
  maxRetries?: number;
  temperature?: number;
  extraHeaders?: Record<string, string>;
}

export interface Preset {
  baseUrl: string;
  defaultModel: string;
  maxTokensParam: 'max_tokens' | 'max_completion_tokens';
  supportsJsonMode: boolean;
  requiresKey: boolean;
}

// Adding an OpenAI-compatible vendor = one entry here.
export const PRESETS: Record<string, Preset> = {
  groq: {
    baseUrl: 'https://api.groq.com/openai/v1',
    defaultModel: 'openai/gpt-oss-120b',
    maxTokensParam: 'max_completion_tokens',
    supportsJsonMode: true,
    requiresKey: true,
  },
  openai: {
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    maxTokensParam: 'max_completion_tokens',
    supportsJsonMode: true,
    requiresKey: true,
  },
  // Self-hosted / generic endpoint: set OIG_LLM_BASE_URL and OIG_LLM_MODEL.
  'openai-compatible': {
    baseUrl: '',
    defaultModel: '',
    maxTokensParam: 'max_tokens',
    supportsJsonMode: false,
    requiresKey: false,
  },
};

export class LlmProviderError extends Error {
  constructor(message: string, public readonly status?: number, public readonly retryable = false) {
    super(message);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function createOpenAICompatibleProvider(o: OpenAICompatibleOptions): LlmProvider {
  if (!o.baseUrl) throw new Error(`${o.id}: base URL is required`);
  if (!o.model) throw new Error(`${o.id}: model is required`);
  const url = `${o.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const timeoutMs = o.timeoutMs ?? 60_000;
  const maxRetries = o.maxRetries ?? 3;
  const dispatcher = new Agent({ connect: { timeout: timeoutMs } });

  async function once(req: LlmRequest): Promise<LlmResponse> {
    const messages: { role: string; content: string }[] = [];
    if (req.system) messages.push({ role: 'system', content: req.system });
    messages.push({ role: 'user', content: req.prompt });
    const body: Record<string, unknown> = {
      model: o.model,
      messages,
      temperature: o.temperature ?? 0,
    };
    if (req.maxOutputTokens) body[o.maxTokensParam ?? 'max_tokens'] = req.maxOutputTokens;
    if (req.json && o.supportsJsonMode) body.response_format = { type: 'json_object' };

    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        dispatcher,
        headers: {
          'content-type': 'application/json',
          ...(o.apiKey ? { authorization: `Bearer ${o.apiKey}` } : {}),
          ...(o.extraHeaders ?? {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new LlmProviderError(`${o.id}: request failed: ${(err as Error).message}`, undefined, true);
    }

    const text = await res.text();
    if (!res.ok) {
      // Never include request headers (API key) in errors; response body is trimmed.
      const retryable = res.status === 429 || res.status >= 500;
      const err = new LlmProviderError(`${o.id}: HTTP ${res.status}: ${text.slice(0, 300)}`, res.status, retryable);
      (err as LlmProviderError & { retryAfterMs?: number }).retryAfterMs = retryAfter(res.headers.get('retry-after'));
      throw err;
    }
    let data: any;
    try {
      data = JSON.parse(text);
    } catch {
      throw new LlmProviderError(`${o.id}: invalid JSON response`);
    }
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') throw new LlmProviderError(`${o.id}: response has no message content`);
    return {
      text: content,
      inputTokens: Number(data?.usage?.prompt_tokens ?? 0),
      outputTokens: Number(data?.usage?.completion_tokens ?? 0),
    };
  }

  return {
    id: o.id,
    model: o.model,
    async complete(req) {
      for (let attempt = 0; ; attempt++) {
        try {
          return await once(req);
        } catch (err) {
          const e = err as LlmProviderError & { retryAfterMs?: number };
          if (!(e instanceof LlmProviderError) || !e.retryable || attempt >= maxRetries) throw e;
          const backoff = e.retryAfterMs ?? Math.min(30_000, 500 * 2 ** attempt) + Math.floor(Math.random() * 250);
          await sleep(backoff);
        }
      }
    },
  };
}

function retryAfter(h: string | null): number | undefined {
  if (!h) return undefined;
  const s = Number(h);
  if (Number.isFinite(s)) return Math.min(60_000, Math.max(0, s * 1000));
  const d = Date.parse(h);
  return Number.isNaN(d) ? undefined : Math.min(60_000, Math.max(0, d - Date.now()));
}
