import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createOpenAICompatibleProvider } from '../../src/core/llm/providers/openai-compatible.js';
import { providerFromEnv } from '../../src/core/llm/registry.js';

const KEY = 'gsk_test_secret_key_123';
let base: string;
let received: { headers: IncomingMessage['headers']; body: any }[] = [];
let script: ((res: ServerResponse) => void)[] = [];

const ok = (content: string) => (res: ServerResponse) =>
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
    id: 'x', object: 'chat.completion', model: 'openai/gpt-oss-120b',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 42, completion_tokens: 7, total_tokens: 49 },
  }));

const server = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    received.push({ headers: req.headers, body: JSON.parse(raw || '{}') });
    if (req.url !== '/openai/v1/chat/completions') return res.writeHead(404).end();
    (script.shift() ?? ok('default'))(res);
  });
});

beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/openai/v1`;
});
afterAll(() => server.close());
beforeEach(() => { received = []; script = []; });

const groq = (over = {}) => providerFromEnv({ OIG_LLM_PROVIDER: 'groq', OIG_LLM_API_KEY: KEY, OIG_LLM_BASE_URL: base, NODE_ENV: 'test', ...over })!;

describe('OpenAI-compatible provider (Groq preset)', () => {
  it('sends a Groq chat-completions request and parses content + usage', async () => {
    script.push(ok('Fast inference matters.'));
    const r = await groq().complete({ task: 't', system: 'Be brief.', prompt: 'Why fast inference?', maxOutputTokens: 100 });
    expect(r).toEqual({ text: 'Fast inference matters.', inputTokens: 42, outputTokens: 7 });
    const { headers, body } = received[0]!;
    expect(headers.authorization).toBe(`Bearer ${KEY}`);
    expect(body).toEqual({
      model: 'openai/gpt-oss-120b',
      messages: [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'Why fast inference?' }],
      temperature: 0,
      max_completion_tokens: 100,
    });
  });

  it('requests JSON mode when asked', async () => {
    script.push(ok('{"a":1}'));
    await groq().complete({ task: 't', prompt: 'json please', json: true });
    expect(received[0]!.body.response_format).toEqual({ type: 'json_object' });
  });

  it('honours OIG_LLM_MODEL override', async () => {
    await groq({ OIG_LLM_MODEL: 'llama-3.3-70b-versatile' }).complete({ task: 't', prompt: 'x' });
    expect(received[0]!.body.model).toBe('llama-3.3-70b-versatile');
  });

  it('retries 429 (respecting retry-after) and 5xx, then succeeds', async () => {
    script.push((res) => res.writeHead(429, { 'retry-after': '0' }).end('{"error":"rate"}'));
    script.push((res) => res.writeHead(503).end('busy'));
    script.push(ok('third time'));
    const p = createOpenAICompatibleProvider({ id: 'groq', baseUrl: base, apiKey: KEY, model: 'm', maxRetries: 3 });
    expect((await p.complete({ task: 't', prompt: 'x' })).text).toBe('third time');
    expect(received).toHaveLength(3);
  });

  it('does not retry 4xx errors and never leaks the API key in the error', async () => {
    script.push((res) => res.writeHead(401).end('{"error":{"message":"Invalid API Key"}}'));
    const err = await groq().complete({ task: 't', prompt: 'x' }).catch((e) => e);
    expect(err.message).toMatch(/HTTP 401/);
    expect(err.message).not.toContain(KEY);
    expect(received).toHaveLength(1);
  });

  it('gives up after maxRetries', async () => {
    for (let i = 0; i < 5; i++) script.push((res) => res.writeHead(500).end('x'));
    const p = createOpenAICompatibleProvider({ id: 'groq', baseUrl: base, apiKey: KEY, model: 'm', maxRetries: 1 });
    await expect(p.complete({ task: 't', prompt: 'x' })).rejects.toThrow(/HTTP 500/);
    expect(received).toHaveLength(2);
  });

  it('rejects malformed responses', async () => {
    script.push((res) => res.writeHead(200).end('{"choices":[]}'));
    await expect(groq().complete({ task: 't', prompt: 'x' })).rejects.toThrow(/no message content/);
  });
});

describe('provider registry', () => {
  it('defaults to no provider', () => {
    expect(providerFromEnv({ NODE_ENV: 'test' })).toBeNull();
  });
  it('requires an API key for Groq', () => {
    expect(() => providerFromEnv({ OIG_LLM_PROVIDER: 'groq', NODE_ENV: 'test' })).toThrow(/OIG_LLM_API_KEY/);
  });
  it('uses Groq defaults', () => {
    const p = providerFromEnv({ OIG_LLM_PROVIDER: 'groq', OIG_LLM_API_KEY: 'k', NODE_ENV: 'production' })!;
    expect(p).toMatchObject({ id: 'groq', model: 'openai/gpt-oss-120b' });
  });
  it('supports a generic OpenAI-compatible endpoint (e.g. self-hosted) without a key', () => {
    const p = providerFromEnv({ OIG_LLM_PROVIDER: 'openai-compatible', OIG_LLM_BASE_URL: 'http://vllm:8000/v1', OIG_LLM_MODEL: 'qwen', NODE_ENV: 'test' })!;
    expect(p).toMatchObject({ id: 'openai-compatible', model: 'qwen' });
  });
  it('rejects unknown providers and the fake provider in production', () => {
    expect(() => providerFromEnv({ OIG_LLM_PROVIDER: 'nope', NODE_ENV: 'test' })).toThrow(/known: none, fake, groq/);
    expect(() => providerFromEnv({ OIG_LLM_PROVIDER: 'fake', NODE_ENV: 'production' })).toThrow();
  });
});
