import type { LlmProvider } from './types.js';
import { createFakeProvider } from './providers/fake.js';

/**
 * Provider selection by OIG_LLM_PROVIDER. Real providers (decision pending,
 * ADR-001 §6 Q3) are added as files in ./providers and one case here.
 */
export function providerFromEnv(name: string | undefined, nodeEnv: string): LlmProvider | null {
  switch (name ?? 'none') {
    case 'none':
      return null;
    case 'fake':
      if (nodeEnv === 'production') throw new Error('OIG_LLM_PROVIDER=fake is not allowed in production');
      return createFakeProvider();
    default:
      throw new Error(`unknown OIG_LLM_PROVIDER '${name}'`);
  }
}
