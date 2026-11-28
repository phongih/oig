import express, { type NextFunction, type Request, type Response } from 'express';
import { db } from '../lib/db.js';
import { logger } from '../lib/logger.js';
import { adminRouter } from './admin-routes.js';
import { tenantRouter } from './tenant-routes.js';

export function createApp(opts: { adminToken: string | undefined; enqueueCollect: (sourceId: string) => Promise<string> }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');
  app.use(express.json({ limit: '256kb' }));

  app.get('/health', async (_req, res) => {
    try {
      await db().query('SELECT 1');
      res.json({ status: 'ok' });
    } catch {
      res.status(503).json({ status: 'degraded', db: 'unreachable' });
    }
  });

  app.use('/v1/admin', adminRouter(opts));
  app.use('/v1', tenantRouter());

  app.use((_req, res) => res.status(404).json({ error: 'not found' }));
  app.use((err: Error & { status?: number; type?: string }, _req: Request, res: Response, _next: NextFunction) => {
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid JSON body' });
    logger.error({ err }, 'unhandled API error');
    res.status(500).json({ error: 'internal error' });
  });
  return app;
}
