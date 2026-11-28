/**
 * Operator CLI.
 *   oig collect-once <sourceId>   Run collect + process synchronously (no queue), print result.
 *   oig packs                     List registered domain packs.
 *   oig seed-referral <tenantId> [--include-github]
 *                                 Register the Referral Pack sources and subscribe the tenant (idempotent).
 *   oig llm-ping [prompt]         One direct call to the configured LLM provider (no tenant, no cache).
 */
import { closeDb } from '../lib/db.js';
import { createMemoryRateLimiter } from '../core/governance/rate-limiter.js';
import { collectSource } from '../core/pipeline/collect.js';
import { processDocument } from '../core/pipeline/process.js';
import { createRuntime } from '../core/runtime.js';
import { listPacks } from '../packs/index.js';
import { REFERRAL_SOURCES } from '../packs/referral/sources.js';
import { withSystem, withTenant } from '../lib/db.js';
import { hostOf } from '../lib/url.js';
import { recordAudit } from '../core/store/audit.js';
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
  } else if (cmd === 'seed-referral' && arg) {
    const includeGithub = process.argv.includes('--include-github');
    const seeds = REFERRAL_SOURCES.filter((s) => !s.optional || (s.optional === 'github' && includeGithub));
    for (const s of seeds) {
      const id = await withSystem(async (tx) => {
        await tx.query(
          `INSERT INTO sources (kind, category, name, url, host, fetch_interval_minutes, respect_robots, config, terms_notes, terms_reviewed_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, now()) ON CONFLICT (url) DO NOTHING`,
          [s.kind, s.category, s.name, s.url, hostOf(s.url), s.fetchIntervalMinutes, s.category !== 'authorized', s.config, s.termsNotes],
        );
        const { rows } = await tx.query('SELECT id FROM sources WHERE url = $1', [s.url]);
        return rows[0].id as string;
      });
      await withTenant(arg, async (tx) => {
        const t = await tx.query('SELECT 1 FROM tenants');
        if (!t.rowCount) throw new Error(`tenant ${arg} not found`);
        await tx.query(
          `INSERT INTO tenant_sources (tenant_id, source_id, pack_id) VALUES ($1,$2,'referral') ON CONFLICT DO NOTHING`,
          [arg, id],
        );
        await recordAudit(tx, { tenantId: arg, actor: 'cli', action: 'subscription.upsert', target: id, detail: { packId: 'referral', seed: s.name } });
      });
      console.log(`${s.category.padEnd(10)} ${s.name}  ${id}`);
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
    console.log('usage: oig collect-once <sourceId> | oig packs | oig seed-referral <tenantId> [--include-github] | oig llm-ping [prompt]');
    process.exitCode = 1;
  }
} finally {
  await closeDb();
}
