/**
 * Per-site request limit (collector.md, Per-site Rate Limit). One limiter is shared by every plugin
 * and run of the process, so two sources on the same portal never add up to more requests than one
 * visitor would send. A site is the host name of the URL.
 */
export const MIN_GAP_MS = 2_000;
export const MAX_GAP_MS = 6_000;
/** Back-off after a rate limit without Retry-After: 30 s, 1, 2, then 4 min. */
export const BACKOFF_MS = [30_000, 60_000, 120_000, 240_000] as const;
/** A run waits for a hold up to this long; for a longer one it ends without a request. */
export const MAX_HOLD_WAIT_MS = 5 * 60_000;
/** A longer Retry-After is cut to this, so one bad header cannot stop a site for good. */
export const MAX_HOLD_MS = 24 * 60 * 60_000;
/** The gap between requests is at most this many times the normal one. */
const MAX_SLOWDOWN = 4;
/** Good responses in a row that take the slowdown back by one level. */
export const RECOVER_AFTER = 10;

export type SlotResult<T> =
  | { sent: true; value: T }
  /** No request was made: the site is on hold for retryAfterMs, or the limiter was stopped. */
  | { sent: false; reason: 'on_hold'; retryAfterMs: number }
  | { sent: false; reason: 'stopped' }
  /** The turn did not come within maxWaitMs. */
  | { sent: false; reason: 'busy' };

export type SiteLimiterOptions = {
  now?: () => number;
  /** Replaced in tests so waiting takes no time. Must return early when the signal aborts. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  random?: () => number;
};

type Site = {
  /** Ends when every request asked for so far has ended. */
  tail: Promise<void>;
  /** The next request may start at this time (gap after the last request). */
  nextAt: number;
  /** No request before this time (rate limit). */
  holdUntil: number;
  /** 0 is normal; one more for each rate limit, up to BACKOFF_MS.length. */
  level: number;
  goodInARow: number;
};

const defaultSleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });

/** False when the promise is still open after ms. */
async function endsWithin(promise: Promise<void>, ms: number): Promise<boolean> {
  if (ms === Infinity) {
    await promise;
    return true;
  }
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([promise.then(() => true), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export class SiteLimiter {
  private readonly sites = new Map<string, Site>();
  private readonly stopController = new AbortController();
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly random: () => number;

  constructor(options: SiteLimiterOptions = {}) {
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? defaultSleep;
    this.random = options.random ?? Math.random;
  }

  /**
   * Runs one request to the site of url when it is this request's turn. With maxWaitMs it gives up
   * when the turn does not come in time; without it, it waits as long as needed.
   */
  async run<T>(
    url: string,
    request: () => Promise<T>,
    { maxWaitMs = Infinity }: { maxWaitMs?: number } = {},
  ): Promise<SlotResult<T>> {
    const deadline = this.now() + maxWaitMs;
    const site = this.site(url);
    const previous = site.tail;
    let release!: () => void;
    site.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    if (!(await endsWithin(previous, maxWaitMs))) {
      void previous.then(release); // the next request still waits for the ones before us
      return { sent: false, reason: 'busy' };
    }
    try {
      // Checked again after every wait: a rate limit may have been reported meanwhile.
      for (;;) {
        if (this.stopController.signal.aborted) return { sent: false, reason: 'stopped' };
        const now = this.now();
        const hold = site.holdUntil - now;
        if (hold > MAX_HOLD_WAIT_MS) return { sent: false, reason: 'on_hold', retryAfterMs: hold };
        const wait = Math.max(hold, site.nextAt - now);
        if (wait <= 0) break;
        if (now + wait > deadline) return { sent: false, reason: 'busy' };
        await this.sleep(wait, this.stopController.signal);
      }
      try {
        return { sent: true, value: await request() };
      } finally {
        site.nextAt = this.now() + this.gap(site);
      }
    } finally {
      release();
    }
  }

  /** The site answered "too many requests": hold it, and send slower afterwards. */
  rateLimited(url: string, retryAfterMs?: number): void {
    const site = this.site(url);
    site.level = Math.min(site.level + 1, BACKOFF_MS.length);
    site.goodInARow = 0;
    const hold = Math.min(retryAfterMs ?? BACKOFF_MS[site.level - 1]!, MAX_HOLD_MS);
    site.holdUntil = Math.max(site.holdUntil, this.now() + hold);
  }

  /** The site answered normally. Enough of these in a row bring the normal rate back. */
  succeeded(url: string): void {
    const site = this.site(url);
    if (site.level === 0) return;
    site.goodInARow += 1;
    if (site.goodInARow >= RECOVER_AFTER) {
      site.level -= 1;
      site.goodInARow = 0;
    }
  }

  /** Ends every wait at once and sends no more requests. Running requests finish. */
  stop(): void {
    this.stopController.abort();
  }

  private gap(site: Site): number {
    const normal = MIN_GAP_MS + this.random() * (MAX_GAP_MS - MIN_GAP_MS);
    return normal * Math.min(2 ** site.level, MAX_SLOWDOWN);
  }

  private site(url: string): Site {
    const host = new URL(url).hostname;
    let site = this.sites.get(host);
    if (!site) {
      site = { tail: Promise.resolve(), nextAt: 0, holdUntil: 0, level: 0, goodInARow: 0 };
      this.sites.set(host, site);
    }
    return site;
  }
}
