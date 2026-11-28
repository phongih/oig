import { config } from '../lib/config.js';
import { closeDb } from '../lib/db.js';
import { logger } from '../lib/logger.js';
import { closeQueues, enqueueCollect } from '../core/queue.js';
import { createApp } from './app.js';

const cfg = config();
const app = createApp({ adminToken: cfg.OIG_ADMIN_TOKEN, enqueueCollect });
const server = app.listen(cfg.PORT, () => logger.info({ port: cfg.PORT }, 'OIG API listening'));

async function shutdown() {
  server.close();
  await closeQueues();
  await closeDb();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
