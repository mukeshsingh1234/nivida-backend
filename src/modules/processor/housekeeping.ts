import { logger } from '../../shared/utils/logger';

const HOUR_MS = 60 * 60_000;

export type Housekeeping = { start(): void; stop(): Promise<void> };

/** At start-up and every hour: closes expired tenders and ends amendments that got stuck. */
export function createHousekeeping(service: {
  closeExpired(): Promise<number>;
  finishStuckAmendments(): Promise<void>;
}): Housekeeping {
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> = Promise.resolve();
  const run = () => {
    running = service
      .finishStuckAmendments()
      .then(async () => void (await service.closeExpired()))
      .catch((error: unknown) => {
        logger.error('tender housekeeping failed', { error });
      });
  };
  return {
    start() {
      if (timer) return;
      timer = setInterval(run, HOUR_MS);
      timer.unref();
      run();
    },
    async stop() {
      clearInterval(timer);
      timer = undefined;
      await running;
    },
  };
}
