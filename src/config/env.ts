import { config as loadDotenv } from 'dotenv';
import { z } from 'zod';

/**
 * Every setting of the app comes from here. Add a new variable to this schema and to .env.example
 * in the same change. Values are validated once at start-up; a missing or bad value stops the app.
 */
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  METRICS_PORT: z.coerce.number().int().min(1).max(65535).default(9100),
  DATABASE_URL: z
    .string({ error: 'is required' })
    .regex(/^postgres(ql)?:\/\//, 'must be a postgres:// connection URL'),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  FRONTEND_ORIGIN: z.url({ error: 'must be the URL of the frontend, e.g. http://localhost:3000' }),
  API_PUBLIC_URL: z
    .url({ error: 'must be the URL of this API, e.g. http://localhost:4000' })
    .default('http://localhost:4000'),
  LOG_LEVEL: z.enum(['error', 'warn', 'info', 'debug']).default('info'),
  JSON_BODY_LIMIT: z
    .string()
    .regex(/^\d+(b|kb|mb)$/, 'must look like 100kb')
    .default('100kb'),
  JWT_SECRET: z
    .string({ error: 'is required' })
    .min(32, 'must be at least 32 characters; generate one with: openssl rand -base64 48'),
  SMTP_HOST: z.string({ error: 'is required' }).min(1, 'is required'),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(1025),
  SMTP_SECURE: z
    .enum(['true', 'false'], { error: 'must be true or false' })
    .default('false')
    .transform((value) => value === 'true'),
  SMTP_USER: z.string().min(1).optional(),
  SMTP_PASS: z.string().min(1).optional(),
  MAIL_FROM: z.string({ error: 'is required' }).min(3, 'is required'),
  S3_ENDPOINT: z.url({
    error: 'must be the URL of the object storage, e.g. http://localhost:8333',
  }),
  S3_REGION: z.string().min(1).default('us-east-1'),
  S3_BUCKET: z.string({ error: 'is required' }).min(3, 'must be a bucket name'),
  S3_ACCESS_KEY_ID: z.string({ error: 'is required' }).min(1, 'is required'),
  S3_SECRET_ACCESS_KEY: z.string({ error: 'is required' }).min(1, 'is required'),
  S3_ENCRYPTION: z.enum(['AES256', 'none'], { error: 'must be AES256 or none' }).default('AES256'),
  // Empty or missing: scanned pages are not read.
  OCR_URL: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.url({ error: 'must be the URL of the OCR service, e.g. http://localhost:8868' }).optional(),
  ),
  // Empty or missing: the AI stage is switched off.
  ANTHROPIC_API_KEY: z
    .string()
    .optional()
    .transform((value) => value?.trim() || undefined),
  AI_MODEL: z
    .enum(['claude-haiku-5-5', 'claude-sonnet-5-6', 'claude-opus-5-6'], {
      error: 'must be claude-haiku-5-5, claude-sonnet-5-6 or claude-opus-5-6',
    })
    .default('claude-haiku-5-5'),
  AI_USD_TO_INR: z.coerce.number().positive().default(90),
  QUEUE_POLL_INTERVAL_MS: z.coerce.number().int().min(100).max(60_000).default(2000),
  QUEUE_CONCURRENCY: z.coerce.number().int().min(1).max(100).default(5),
  APP_VERSION: z.string().min(1).default('0.0.0-dev'),
  GIT_COMMIT: z.string().min(1).default('unknown'),
});

export type Env = z.infer<typeof envSchema>;

export class EnvError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid environment variables:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'EnvError';
  }
}

/** Validates a set of variables. Pure, so tests can pass any object. Throws EnvError. */
export function parseEnv(source: Record<string, string | undefined>): Env {
  const result = envSchema.safeParse(source);
  if (result.success) return result.data;
  const problems = result.error.issues.map((issue) => {
    const name = issue.path.join('.') || '(root)';
    return `${name}: ${issue.message}`;
  });
  throw new EnvError(problems);
}

let cached: Env | undefined;

/** Loads .env outside production, validates process.env once and caches the result. */
export function loadEnv(): Env {
  if (cached) return cached;
  if (process.env.NODE_ENV !== 'production') loadDotenv({ quiet: true });
  cached = parseEnv(process.env);
  return cached;
}
