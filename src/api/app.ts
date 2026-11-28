import { authRouter, type GoogleAuthConfig } from './admin-auth.js';
import type { LlmProvider } from '../core/llm/types.js';
import express, { type NextFunction, type Request, type Response } from 'express';
import { db } from '../lib/db.js';
import { logger } from '../lib/logger.js';
import { adminRouter } from './admin-routes.js';
import { tenantRouter } from './tenant-routes.js';
import { consumerRouter } from './consumer-routes.js';
import type { ApiQuota } from './api-quota.js';

import type { Runtime } from '../core/runtime.js';

export interface AppOptions {
  adminToken: string | undefined;
  enqueueCollect: (sourceId: string) => Promise<string>;
  /** Policy-governed fetch runtime for discovery and dry runs. */
  runtime?: Runtime;
  /** Ask the worker to resync collection schedules now (after source/subscription changes). */
  syncSchedules?: () => Promise<void>;
  /** LLM for evaluation runs (not charged to tenants). Null/absent: AI runs unavailable. */
  evalLlm?: LlmProvider | null;
  /** Google sign-in for the admin console on the public domain. */
  googleAuth?: GoogleAuthConfig;
  /** Ask the worker to look for new sources now (trigger = who asked). */
  requestDiscovery?: (trigger: string) => Promise<void>;
  /** Per-API-key request quota for tenant APIs (/v1 tenant routes and /v2). */
  apiQuota?: ApiQuota;
  /** Tests: finish evaluation runs before responding. */
  awaitEvalRuns?: boolean;
}

export function createApp(opts: AppOptions) {
  const app = express();
  app.disable('x-powered-by');
  // Behind OIG's Nginx (Docker network) and, for the public domain, the host Nginx.
  app.set('trust proxy', 'loopback, uniquelocal');
  app.use(express.json({ limit: '256kb' }));

  app.get('/health', async (_req, res) => {
    try {
      await db().query('SELECT 1');
      res.json({ status: 'ok' });
    } catch {
      res.status(503).json({ status: 'degraded', db: 'unreachable' });
    }
  });

  app.use('/v1/auth', authRouter(opts.googleAuth));
  app.use('/v1/admin', adminRouter(opts));
  app.use('/v2', consumerRouter({ quota: opts.apiQuota }));
  app.use('/v1', tenantRouter(opts.apiQuota));

  app.use((_req, res) => res.status(404).json({ error: 'not found' }));
  app.use((err: Error & { status?: number; type?: string }, _req: Request, res: Response, _next: NextFunction) => {
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid JSON body' });
    logger.error({ err }, 'unhandled API error');
    res.status(500).json({ error: 'internal error' });
  });
  return app;
}
