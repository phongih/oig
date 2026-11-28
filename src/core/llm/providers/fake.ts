import type { LlmProvider } from '../types.js';

/** Deterministic test provider. Never enable in production. */
import type { LlmRequest } from '../types.js';

export function createFakeProvider(respond?: (req: LlmRequest) => string): LlmProvider & { calls: number; lastRequest: LlmRequest | null } {
  const p = {
    id: 'fake',
    model: 'fake-1',
    calls: 0,
    lastRequest: null as LlmRequest | null,
    async complete(req: LlmRequest) {
      p.calls++;
      p.lastRequest = req;
      const text = respond ? respond(req) : req.json
        ? JSON.stringify({ task: req.task, chars: req.prompt.length, echo: req.prompt.slice(0, 200) })
        : `echo:${req.prompt.slice(0, 200)}`;
      return { text, inputTokens: Math.ceil(req.prompt.length / 4), outputTokens: Math.ceil(text.length / 4) };
    },
  };
  return p;
}
