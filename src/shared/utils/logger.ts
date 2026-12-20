import { AsyncLocalStorage } from 'node:async_hooks';
import winston from 'winston';

/** Values that follow one request (or, later, one queue job) through all log lines. */
export type LogContext = { request_id?: string; correlation_id?: string };

const contextStorage = new AsyncLocalStorage<LogContext>();

/** Runs fn with ctx attached; every log line written inside it carries ctx. */
export function runWithLogContext<T>(ctx: LogContext, fn: () => T): T {
  return contextStorage.run(ctx, fn);
}

export function getLogContext(): LogContext {
  return contextStorage.getStore() ?? {};
}

/** Adds request_id / correlation_id from the context; a value passed in the log call wins. */
const addContext = winston.format((info) => {
  for (const [key, value] of Object.entries(getLogContext())) {
    if (info[key] === undefined) info[key] = value;
  }
  return info;
});

/**
 * The one logger of the app. JSON lines with an ISO UTC timestamp and the request_id of the
 * current request. Never log OTPs, tokens, cookies, phone numbers, full emails or documents.
 * The level is set from LOG_LEVEL at start-up (server.ts).
 */
export const logger = winston.createLogger({
  level: 'info',
  format: winston.format.combine(
    addContext(),
    winston.format.timestamp(),
    winston.format.errors({ stack: true }),
    winston.format.json(),
  ),
  transports: [new winston.transports.Console()],
});
