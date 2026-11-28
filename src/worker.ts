import { DelayedError, Worker, type Job } from 'bullmq';
import { closeDb, db, withSystem } from './lib/db.js';
import { logger } from './lib/logger.js';
import { createRedisRateLimiter } from './core/governance/rate-limiter.js';
import { collectSource } from './core/pipeline/collect.js';
import { processDocument } from './core/pipeline/process.js';
import { createRuntime } from './core/runtime.js';
import { purgeExpiredRaw } from './core/store/evidence.js';
import { expireSignals } from './core/pipeline/maintenance.js';
import { providerFromEnv } from './core/llm/registry.js';
import { config } from './lib/config.js';
import { loadDeclaredPacks, refreshDeclaredPacks } from './packs/declarative/store.js';
import { runDiscovery } from './core/discovery/run.js';
import { dispatchDue, senderFrom } from './core/webhooks/deliver.js';
import { discoverFeeds, probeSource } from './core/engine/probe.js';
import {
  closeQueues, getQueues, QUEUE_COLLECT, QUEUE_MAINTENANCE, QUEUE_PROCESS, redisConnection, scheduleIdFor,
  type CollectJob, type ProcessJob,
} from './core/queue.js';

const connection = redisConnection();
const rt = createRuntime(createRedisRateLimiter(connection));
const queues = getQueues(connection);
const llm = providerFromEnv(config());
// Declarative packs live in the database: load now, then pick up imports/activations every minute.
logger.info({ packs: await loadDeclaredPacks() }, 'declarative packs loaded');
const packReload = setInterval(() => void refreshDeclaredPacks(0), 60_000);

// Webhooks: send due deliveries every few seconds (outbox rows are written by a trigger on signals).
const sendWebhook = senderFrom(rt.raw);
let dispatching = false;
const webhookLoop = setInterval(() => {
  if (dispatching) return;
  dispatching = true;
  dispatchDue(sendWebhook)
    .then((c) => { if (c.delivered || c.retry || c.failed) logger.info(c, 'webhooks dispatched'); })
    .catch((err) => logger.error({ err }, 'webhook dispatch failed'))
    .finally(() => { dispatching = false; });
}, 5_000);

/** Make the BullMQ schedulers match the set of enabled, subscribed sources. */
export async function syncSchedules(): Promise<{ active: number; removed: number }> {
  const { rows } = await db().query('SELECT id, fetch_interval_minutes FROM oig_active_sources()');
  const wanted = new Set<string>();
  for (const r of rows) {
    const id = scheduleIdFor(r.id);
    wanted.add(id);
    await queues.collect.upsertJobScheduler(id, { every: r.fetch_interval_minutes * 60_000 }, {
      name: 'collect', data: { sourceId: r.id },
    });
  }
  let removed = 0;
  for (const s of await queues.collect.getJobSchedulers(0, -1)) {
    const key = (s as { key?: string; id?: string }).key ?? (s as { id?: string }).id;
    if (key && key.startsWith('collect:') && !wanted.has(key)) {
      await queues.collect.removeJobScheduler(key);
      removed++;
    }
  }
  return { active: wanted.size, removed };
}

const collectWorker = new Worker<CollectJob>(
  QUEUE_COLLECT,
  async (job: Job<CollectJob>, token?: string) => {
    const outcome = await collectSource(rt, job.data.sourceId);
    if (outcome.status === 'denied' && outcome.rule === 'rate_limit') {
      await job.moveToDelayed(Date.now() + (outcome.retryAfterMs ?? 5_000) + Math.floor(Math.random() * 1000), token);
      throw new DelayedError();
    }
    if (outcome.status === 'collected') {
      for (const documentId of outcome.newDocumentIds) {
        await queues.process.add('process', { documentId }, { jobId: `doc-${documentId}` });
      }
    }
    const summary = outcome.status === 'collected'
      ? { status: outcome.status, http: outcome.httpStatus, items: outcome.items, newDocuments: outcome.newDocumentIds.length, unchanged: outcome.unchanged }
      : outcome;
    logger.info({ sourceId: job.data.sourceId, ...summary }, 'collect done');
    return outcome;
  },
  { connection, concurrency: 4 },
);

const processWorker = new Worker<ProcessJob>(
  QUEUE_PROCESS,
  async (job) => processDocument(job.data.documentId, { llm }),
  { connection, concurrency: 4 },
);

const maintenanceWorker = new Worker(
  QUEUE_MAINTENANCE,
  async (job) => {
    if (job.name === 'sync-schedules') return syncSchedules();
    if (job.name === 'retention') return { purged: await withSystem(purgeExpiredRaw) };
    if (job.name === 'expire-signals') return expireSignals();
    if (job.name === 'discover-sources') {
      const { stats } = await runDiscovery({
        discover: (url) => discoverFeeds(rt, url),
        probe: (draft) => probeSource(rt, draft),
        llm,
      }, (job.data as { trigger?: string })?.trigger ?? 'schedule');
      return stats;
    }
    return null;
  },
  { connection, concurrency: 1 },
);

for (const w of [collectWorker, processWorker, maintenanceWorker]) {
  w.on('failed', (job, err) => logger.error({ queue: w.name, jobId: job?.id, err }, 'job failed'));
}

await queues.maintenance.upsertJobScheduler('sync-schedules', { every: 5 * 60_000 }, { name: 'sync-schedules' });
await queues.maintenance.upsertJobScheduler('retention', { pattern: '17 3 * * *' }, { name: 'retention' });
// Weekly: new sources are suggested, never added; an admin accepts them in the console.
await queues.maintenance.upsertJobScheduler('discover-sources', { pattern: '41 2 * * 1' }, { name: 'discover-sources', data: { trigger: 'schedule' } });
await queues.maintenance.upsertJobScheduler('expire-signals', { every: 60 * 60_000 }, { name: 'expire-signals' });
logger.info(await syncSchedules(), 'OIG worker started');

async function shutdown(signal: string) {
  logger.info({ signal }, 'worker shutting down');
  clearInterval(packReload);
  clearInterval(webhookLoop);
  await Promise.all([collectWorker.close(), processWorker.close(), maintenanceWorker.close()]);
  await closeQueues();
  await connection.quit();
  await closeDb();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
