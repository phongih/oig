import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { config } from '../lib/config.js';

export const QUEUE_COLLECT = 'oig-collect';
export const QUEUE_PROCESS = 'oig-process';
export const QUEUE_MAINTENANCE = 'oig-maintenance';

export interface CollectJob { sourceId: string }
export interface ProcessJob { documentId: string }

export function redisConnection(): Redis {
  return new Redis(config().REDIS_URL, { maxRetriesPerRequest: null });
}

let queues: { collect: Queue<CollectJob>; process: Queue<ProcessJob>; maintenance: Queue } | undefined;

export function getQueues(connection: Redis = redisConnection()) {
  if (!queues) {
    const defaults = { attempts: 5, backoff: { type: 'exponential' as const, delay: 30_000 }, removeOnComplete: 1000, removeOnFail: 5000 };
    queues = {
      collect: new Queue<CollectJob>(QUEUE_COLLECT, { connection, defaultJobOptions: defaults }),
      process: new Queue<ProcessJob>(QUEUE_PROCESS, { connection, defaultJobOptions: defaults }),
      maintenance: new Queue(QUEUE_MAINTENANCE, { connection, defaultJobOptions: { removeOnComplete: 100 } }),
    };
  }
  return queues;
}

export async function closeQueues(): Promise<void> {
  if (!queues) return;
  await Promise.all(Object.values(queues).map((q) => q.close()));
  queues = undefined;
}

export const scheduleIdFor = (sourceId: string) => `collect:${sourceId}`;

/** Enqueue a one-off collection; jobId dedups concurrent manual triggers. */
export async function enqueueCollect(sourceId: string): Promise<string> {
  const job = await getQueues().collect.add('collect', { sourceId }, { jobId: `manual-${sourceId}-${Math.floor(Date.now() / 60_000)}` });
  return job.id!;
}
