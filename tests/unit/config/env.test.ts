import { EnvError, parseEnv } from '../../../src/config/env';

const valid = {
  DATABASE_URL: 'postgres://nivida:nivida@localhost:5432/nivida',
  FRONTEND_ORIGIN: 'http://localhost:3000',
  JWT_SECRET: 'unit-test-secret-that-is-at-least-32-chars',
  SMTP_HOST: 'localhost',
  MAIL_FROM: 'Nivida <no-reply@nivida.local>',
  S3_ENDPOINT: 'http://localhost:9000',
  S3_BUCKET: 'nivida-documents',
  S3_ACCESS_KEY_ID: 'unit-test',
  S3_SECRET_ACCESS_KEY: 'unit-test-secret',
};

function problemsOf(source: Record<string, string | undefined>): string[] {
  try {
    parseEnv(source);
  } catch (error) {
    if (error instanceof EnvError) return error.problems;
    throw error;
  }
  throw new Error('expected parseEnv to fail');
}

describe('parseEnv', () => {
  it('applies the defaults when only the required variables are set', () => {
    expect(parseEnv(valid)).toEqual({
      ...valid,
      NODE_ENV: 'development',
      PORT: 4000,
      METRICS_PORT: 9100,
      DB_POOL_MAX: 10,
      API_PUBLIC_URL: 'http://localhost:4000',
      LOG_LEVEL: 'info',
      JSON_BODY_LIMIT: '100kb',
      SMTP_PORT: 1025,
      SMTP_SECURE: false,
      S3_REGION: 'us-east-1',
      S3_ENCRYPTION: 'AES256',
      AI_MODEL: 'claude-haiku-5-5',
      AI_USD_TO_INR: 90,
      QUEUE_POLL_INTERVAL_MS: 2000,
      QUEUE_CONCURRENCY: 5,
      APP_VERSION: '0.0.0-dev',
      GIT_COMMIT: 'unknown',
    });
  });

  it('reads SMTP_SECURE=true as true', () => {
    expect(parseEnv({ ...valid, SMTP_SECURE: 'true' }).SMTP_SECURE).toBe(true);
  });

  it('OCR_URL can be empty but not wrong', () => {
    expect(parseEnv({ ...valid, OCR_URL: '' }).OCR_URL).toBeUndefined();
    expect(() => parseEnv({ ...valid, OCR_URL: 'ocr' })).toThrow('OCR_URL');
  });

  it('an empty ANTHROPIC_API_KEY means no key', () => {
    expect(parseEnv({ ...valid, ANTHROPIC_API_KEY: ' ' }).ANTHROPIC_API_KEY).toBeUndefined();
    expect(parseEnv({ ...valid, ANTHROPIC_API_KEY: 'k' }).ANTHROPIC_API_KEY).toBe('k');
  });

  it('turns numeric strings into numbers', () => {
    const env = parseEnv({ ...valid, PORT: '8080', METRICS_PORT: '9200', DB_POOL_MAX: '20' });
    expect(env).toMatchObject({ PORT: 8080, METRICS_PORT: 9200, DB_POOL_MAX: 20 });
  });

  it('names every missing required variable', () => {
    const problems = problemsOf({});
    expect(problems).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^DATABASE_URL: /),
        expect.stringMatching(/^FRONTEND_ORIGIN: /),
        expect.stringMatching(/^JWT_SECRET: /),
        expect.stringMatching(/^SMTP_HOST: /),
        expect.stringMatching(/^MAIL_FROM: /),
        expect.stringMatching(/^S3_ENDPOINT: /),
        expect.stringMatching(/^S3_BUCKET: /),
      ]),
    );
  });

  it('fails with a readable message that lists each problem', () => {
    expect(() => parseEnv({ FRONTEND_ORIGIN: valid.FRONTEND_ORIGIN })).toThrow(
      /Invalid environment variables:\n {2}- DATABASE_URL: /,
    );
  });

  it.each([
    ['DATABASE_URL', 'mysql://localhost/nivida'],
    ['FRONTEND_ORIGIN', 'not-a-url'],
    ['PORT', 'abc'],
    ['PORT', '70000'],
    ['NODE_ENV', 'staging'],
    ['LOG_LEVEL', 'verbose'],
    ['JSON_BODY_LIMIT', 'lots'],
    ['QUEUE_POLL_INTERVAL_MS', '10'],
    ['QUEUE_CONCURRENCY', '0'],
    ['JWT_SECRET', 'too-short'],
    ['SMTP_SECURE', 'yes'],
  ])('rejects a bad %s (%s)', (name, value) => {
    expect(problemsOf({ ...valid, [name]: value })).toEqual([
      expect.stringMatching(new RegExp(`^${name}: `)),
    ]);
  });
});
