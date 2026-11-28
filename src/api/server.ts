import { config } from '../lib/config.js';
import { closeDb } from '../lib/db.js';
import { logger } from '../lib/logger.js';
import { closeQueues, enqueueCollect, getQueues, redisConnection } from '../core/queue.js';
import { createRedisRateLimiter } from '../core/governance/rate-limiter.js';
import { createRuntime } from '../core/runtime.js';
import { createApp } from './app.js';

const cfg = config();
const redis = redisConnection();
const app = createApp({
  adminToken: cfg.OIG_ADMIN_TOKEN,
  enqueueCollect,
  // Same Redis-backed per-host politeness as the worker, so dry runs never out-pace collection.
  runtime: createRuntime(createRedisRateLimiter(redis)),
  syncSchedules: async () => { await getQueues(redis).maintenance.add('sync-schedules', {}); },
});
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
