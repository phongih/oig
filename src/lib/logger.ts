import { pino } from 'pino';

export const logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  base: { service: 'oig' },
  redact: ['req.headers.authorization', '*.apiKey', '*.token', '*.OIG_LLM_API_KEY', '*.headers.authorization'],
});
