import { logger } from '../../shared/utils/logger';

const INTERVAL_MS = 5 * 60_000;

export type DigestTimer = { start(): void; stop(): Promise<void> };

/** At start-up and every 5 minutes: starts the digests that are due, also after a time offline. */
export function createDigestTimer(service: { startDigests(): Promise<number> }): DigestTimer {
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> = Promise.resolve();
  const run = () => {
    running = service
      .startDigests()
      .then(() => undefined)
      .catch((error: unknown) => {
        logger.error('daily digests could not be started', { error });
      });
  };
  return {
    start() {
      if (timer) return;
      timer = setInterval(run, INTERVAL_MS);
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
