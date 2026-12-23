import { logger } from '../../shared/utils/logger';

const HOUR_MS = 60 * 60_000;

export type Housekeeping = { start(): void; stop(): Promise<void> };

/** Closes expired tenders every hour and, once at start-up, finishes tenders that still wait. */
export function createHousekeeping(service: {
  closeExpired(): Promise<number>;
  finishWaiting(): Promise<void>;
}): Housekeeping {
  let timer: NodeJS.Timeout | undefined;
  let closing: Promise<unknown> = Promise.resolve();
  const close = () => {
    closing = service
      .closeExpired()
      .catch((error: unknown) => logger.error('expired tenders not closed', { error }));
  };
  return {
    start() {
      if (timer) return;
      timer = setInterval(close, HOUR_MS);
      timer.unref();
      close();
      // Not waited for in stop(): every step is saved, and the next start goes on.
      void service
        .finishWaiting()
        .catch((error: unknown) => logger.error('waiting tenders not finished', { error }));
    },
    async stop() {
      clearInterval(timer);
      timer = undefined;
      await closing;
    },
  };
}
