import { z } from 'zod';

const bool = z
  .string()
  .optional()
  .transform((v) => v === 'true' || v === '1');

const schema = z.object({
  NODE_ENV: z.string().default('development'),
  PORT: z.coerce.number().int().default(8080),
  DATABASE_URL: z.string().min(1),
  DATABASE_ADMIN_URL: z.string().optional(),
  REDIS_URL: z.string().default('redis://localhost:6379'),
  OIG_USER_AGENT: z.string().default('OIG-Bot/0.1'),
  OIG_FETCH_TIMEOUT_MS: z.coerce.number().int().default(15_000),
  OIG_FETCH_MAX_BYTES: z.coerce.number().int().default(5 * 1024 * 1024),
  OIG_DEFAULT_MIN_INTERVAL_MS: z.coerce.number().int().default(5_000),
  OIG_ADMIN_TOKEN: z.string().optional(),
  /** Requests per minute per tenant API key (console and consumer API). */
  OIG_API_RATE_PER_MIN: z.coerce.number().int().min(10).default(300),
  /** Test-only: permit fetching loopback/private addresses. Never enable in production. */
  OIG_ALLOW_PRIVATE_NETWORKS: bool,
  /** 'none' (default) | 'groq' | 'openai' | 'openai-compatible' | 'fake' (tests). */
  OIG_LLM_PROVIDER: z.string().default('none'),
  OIG_LLM_API_KEY: z.string().optional(),
  OIG_LLM_MODEL: z.string().optional(),
  OIG_LLM_BASE_URL: z.string().optional(),
  OIG_LLM_TIMEOUT_MS: z.coerce.number().int().optional(),
  LOG_LEVEL: z.string().default('info'),
});

export type Config = z.infer<typeof schema>;

let cached: Config | undefined;
export function config(): Config {
  if (!cached) {
    const parsed = schema.safeParse(process.env);
    if (!parsed.success) {
      throw new Error(`Invalid configuration: ${parsed.error.message}`);
    }
    if (parsed.data.NODE_ENV === 'production' && parsed.data.OIG_ALLOW_PRIVATE_NETWORKS) {
      throw new Error('OIG_ALLOW_PRIVATE_NETWORKS must not be enabled in production');
    }
    cached = parsed.data;
  }
  return cached;
}

export function resetConfigForTests(): void {
  cached = undefined;
}
