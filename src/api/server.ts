import { config } from '../lib/config.js';
import { closeDb } from '../lib/db.js';
import { logger } from '../lib/logger.js';
import { closeQueues, enqueueCollect, getQueues, redisConnection } from '../core/queue.js';
import { createRedisRateLimiter } from '../core/governance/rate-limiter.js';
import { createRuntime } from '../core/runtime.js';
import { createApp } from './app.js';
import { createRedisQuota } from './api-quota.js';
import { googleAuthFromEnv } from './admin-auth.js';
import { failInterruptedRuns } from './eval-routes.js';
import { loadDeclaredPacks } from '../packs/declarative/store.js';
import { providerFromEnv } from '../core/llm/registry.js';

const cfg = config();
const redis = redisConnection();
const app = createApp({
  adminToken: cfg.OIG_ADMIN_TOKEN,
  enqueueCollect,
  apiQuota: createRedisQuota(redis, cfg.OIG_API_RATE_PER_MIN),
  // Same Redis-backed per-host politeness as the worker, so dry runs never out-pace collection.
  runtime: createRuntime(createRedisRateLimiter(redis)),
  syncSchedules: async () => { await getQueues(redis).maintenance.add('sync-schedules', {}); },
  requestDiscovery: async (trigger) => { await getQueues(redis).maintenance.add('discover-sources', { trigger }, { jobId: `discover-${Math.floor(Date.now() / 60_000)}` }); },
  googleAuth: googleAuthFromEnv(process.env),
  evalLlm: (() => {
    try { return providerFromEnv(cfg); } catch (e) { logger.warn({ err: (e as Error).message }, 'evaluation runs without AI'); return null; }
  })(),
});
void loadDeclaredPacks().catch((e) => logger.warn({ err: e }, 'could not load declarative packs'));
void failInterruptedRuns().catch((e) => logger.warn({ err: e }, 'could not reset interrupted evaluation runs'));
const server = app.listen(cfg.PORT, () => logger.info({ port: cfg.PORT }, 'OIG API listening'));

async function shutdown() {
  server.close();
  await closeQueues();
  await redis.quit();
  await closeDb();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
