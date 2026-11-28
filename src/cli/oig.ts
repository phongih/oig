/**
 * Operator CLI.
 *   oig collect-once <sourceId>   Run collect + process synchronously (no queue), print result.
 *   oig packs                     List registered domain packs.
 *   oig llm-ping [prompt]         One direct call to the configured LLM provider (no tenant, no cache).
 */
import { closeDb } from '../lib/db.js';
import { createMemoryRateLimiter } from '../core/governance/rate-limiter.js';
import { collectSource } from '../core/pipeline/collect.js';
import { processDocument } from '../core/pipeline/process.js';
import { createRuntime } from '../core/runtime.js';
import { listPacks } from '../packs/index.js';
import { providerFromEnv } from '../core/llm/registry.js';
import { config } from '../lib/config.js';

const [cmd, arg] = process.argv.slice(2);

try {
  if (cmd === 'collect-once' && arg) {
    const rt = createRuntime(createMemoryRateLimiter());
    const outcome = await collectSource(rt, arg);
    console.log(JSON.stringify(outcome, null, 2));
    if (outcome.status === 'collected') {
      for (const id of outcome.newDocumentIds) console.log(JSON.stringify(await processDocument(id, { llm: providerFromEnv(config()) })));
    }
  } else if (cmd === 'llm-ping') {
    const provider = providerFromEnv(config());
    if (!provider) throw new Error('OIG_LLM_PROVIDER is none; set it (e.g. groq) and OIG_LLM_API_KEY');
    const t0 = Date.now();
    const r = await provider.complete({ task: 'cli.ping', prompt: arg ?? 'Reply with the single word: pong', maxOutputTokens: 512 });
    console.log(JSON.stringify({ provider: provider.id, model: provider.model, ms: Date.now() - t0, ...r }, null, 2));
  } else if (cmd === 'packs') {
    for (const p of listPacks()) console.log(`${p.id}@${p.version}  ${p.description}`);
  } else {
    console.log('usage: oig collect-once <sourceId> | oig packs | oig llm-ping [prompt]');
    process.exitCode = 1;
  }
} finally {
  await closeDb();
}
