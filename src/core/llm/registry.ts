import type { LlmProvider } from './types.js';
import { createFakeProvider } from './providers/fake.js';
import { createOpenAICompatibleProvider, PRESETS } from './providers/openai-compatible.js';

export interface LlmEnv {
  OIG_LLM_PROVIDER?: string;
  OIG_LLM_API_KEY?: string;
  OIG_LLM_MODEL?: string;
  OIG_LLM_BASE_URL?: string;
  OIG_LLM_TIMEOUT_MS?: number;
  NODE_ENV: string;
}

/**
 * Provider selection by OIG_LLM_PROVIDER.
 *  - OpenAI-compatible vendors: add a preset in providers/openai-compatible.ts.
 *  - Other APIs (e.g. Anthropic, Gemini): add providers/<name>.ts implementing
 *    LlmProvider and one case below. Packs and Core are unaffected.
 */
export function providerFromEnv(env: LlmEnv): LlmProvider | null {
  const name = env.OIG_LLM_PROVIDER ?? 'none';
  if (name === 'none') return null;
  if (name === 'fake') {
    if (env.NODE_ENV === 'production') throw new Error('OIG_LLM_PROVIDER=fake is not allowed in production');
    return createFakeProvider();
  }
  const preset = PRESETS[name];
  if (preset) {
    if (preset.requiresKey && !env.OIG_LLM_API_KEY) throw new Error(`OIG_LLM_API_KEY is required for provider '${name}'`);
    return createOpenAICompatibleProvider({
      id: name,
      baseUrl: env.OIG_LLM_BASE_URL || preset.baseUrl,
      apiKey: env.OIG_LLM_API_KEY,
      model: env.OIG_LLM_MODEL || preset.defaultModel,
      maxTokensParam: preset.maxTokensParam,
      supportsJsonMode: preset.supportsJsonMode,
      timeoutMs: env.OIG_LLM_TIMEOUT_MS,
    });
  }
  throw new Error(`unknown OIG_LLM_PROVIDER '${name}' (known: none, fake, ${Object.keys(PRESETS).join(', ')})`);
}
