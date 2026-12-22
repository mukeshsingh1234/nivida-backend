/** The scheduler ticks every minute (collector.md, Collection Runs and Retries). */
export const TICK_INTERVAL_MS = 60_000;

export type Scheduler = { start(): void; stop(): Promise<void> };

/**
 * Calls tick() every interval, never two ticks at once. A tick only claims due sources and
 * starts their runs; the runs go on in the background, so a slow portal never delays the next tick.
 * stop() stops ticking and then calls onStop, which waits for running runs to end.
 */
export function createScheduler(
  tick: () => Promise<void>,
  onStop: () => Promise<void>,
  onError: (error: unknown) => void,
  intervalMs = TICK_INTERVAL_MS,
): Scheduler {
  let timer: NodeJS.Timeout | undefined;
  let current: Promise<void> | undefined;

  const run = () => {
    if (current) return;
    current = tick()
      .catch(onError)
      .finally(() => {
        current = undefined;
      });
  };

  return {
    start() {
      if (timer) return;
      timer = setInterval(run, intervalMs);
      timer.unref();
      run();
    },
    async stop() {
      clearInterval(timer);
      timer = undefined;
      await current;
      await onStop();
    },
  };
}
