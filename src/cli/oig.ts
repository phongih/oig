/**
 * Operator CLI.
 *   oig collect-once <sourceId>   Run collect + process synchronously (no queue), print result.
 *   oig packs                     List registered domain packs.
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
      for (const id of outcome.newDocumentIds) console.log(JSON.stringify(await processDocument(id, { llm: providerFromEnv(config().OIG_LLM_PROVIDER, config().NODE_ENV) })));
    }
  } else if (cmd === 'packs') {
    for (const p of listPacks()) console.log(`${p.id}@${p.version}  ${p.description}`);
  } else {
    console.log('usage: oig collect-once <sourceId> | oig packs');
    process.exitCode = 1;
  }
} finally {
  await closeDb();
}
