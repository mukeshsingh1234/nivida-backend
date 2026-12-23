import { MAX_HOLD_MS, RECOVER_AFTER, SiteLimiter } from '../../../../src/shared/http/site-limiter';

const A = 'https://a.example.in/list';
const B = 'https://b.example.in/list';

/** A limiter on a fake clock: sleeping moves the clock, random is 0, so the normal gap is 2 s. */
function setup() {
  const state = { clock: 1_000_000 };
  const sleeps: number[] = [];
  const limiter = new SiteLimiter({
    now: () => state.clock,
    sleep: (ms) => {
      sleeps.push(ms);
      state.clock += ms;
      return Promise.resolve();
    },
    random: () => 0,
  });
  const send = (url = A) => limiter.run(url, () => Promise.resolve('page'));
  return { limiter, sleeps, send, state };
}

describe('SiteLimiter', () => {
  it('sends the first request at once and waits the gap before the next one', async () => {
    const { send, sleeps } = setup();
    expect(await send()).toEqual({ sent: true, value: 'page' });
    expect(sleeps).toEqual([]);
    await send();
    expect(sleeps).toEqual([2000]);
  });

  it('the gap is random between 2 and 6 seconds', async () => {
    const sleeps: number[] = [];
    let clock = 0;
    const limiter = new SiteLimiter({
      now: () => clock,
      sleep: (ms) => {
        sleeps.push(ms);
        clock += ms;
        return Promise.resolve();
      },
      random: () => 0.5,
    });
    await limiter.run(A, () => Promise.resolve());
    await limiter.run(A, () => Promise.resolve());
    expect(sleeps).toEqual([4000]);
  });

  it('never has two requests to one site at the same time, and keeps their order', async () => {
    const { limiter } = setup();
    const log: string[] = [];
    const slow = (name: string) => async () => {
      log.push(`${name} start`);
      await new Promise((resolve) => setImmediate(resolve));
      log.push(`${name} end`);
    };
    await Promise.all([limiter.run(A, slow('1')), limiter.run(A, slow('2'))]);
    expect(log).toEqual(['1 start', '1 end', '2 start', '2 end']);
  });

  it('sites do not wait for each other', async () => {
    const { send, sleeps } = setup();
    await send(A);
    await send(B);
    expect(sleeps).toEqual([]);
  });

  it('a request that throws frees the site', async () => {
    const { limiter, send } = setup();
    await expect(limiter.run(A, () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect((await send()).sent).toBe(true);
  });

  it('backs off 30 s, 1, 2, 4 and 4 min without Retry-After', async () => {
    const { limiter, send, sleeps } = setup();
    for (let i = 0; i < 5; i += 1) {
      limiter.rateLimited(A);
      await send();
    }
    expect(sleeps).toEqual([30_000, 60_000, 120_000, 240_000, 240_000]);
  });

  it('waits for a short Retry-After', async () => {
    const { limiter, send, sleeps } = setup();
    limiter.rateLimited(A, 90_000);
    expect((await send()).sent).toBe(true);
    expect(sleeps).toEqual([90_000]);
  });

  it('sends nothing during a long hold, and cuts a Retry-After of days to 24 hours', async () => {
    const { limiter, send, sleeps } = setup();
    limiter.rateLimited(A, 7 * MAX_HOLD_MS);
    expect(await send()).toEqual({ sent: false, reason: 'on_hold', retryAfterMs: MAX_HOLD_MS });
    expect(sleeps).toEqual([]);
  });

  it('a rate limit reported while another request waits for its gap holds that request too', async () => {
    const state = { clock: 0 };
    const sleeps: number[] = [];
    const limiter: SiteLimiter = new SiteLimiter({
      now: () => state.clock,
      sleep: (ms) => {
        sleeps.push(ms);
        state.clock += ms;
        if (sleeps.length === 1) limiter.rateLimited(A, 60_000);
        return Promise.resolve();
      },
      random: () => 0,
    });
    await limiter.run(A, () => Promise.resolve());
    await limiter.run(A, () => Promise.resolve());
    expect(sleeps).toEqual([2000, 60_000]);
  });

  it('sends slower after a rate limit, at most 4 times, and recovers after good responses', async () => {
    const { limiter, send, sleeps, state } = setup();
    for (let i = 0; i < 3; i += 1) limiter.rateLimited(A, 0);
    await send();
    await send();
    expect(sleeps).toEqual([8000]);

    for (let i = 0; i < 3 * RECOVER_AFTER; i += 1) limiter.succeeded(A);
    state.clock += 60_000;
    await send();
    await send();
    expect(sleeps).toEqual([8000, 2000]);
  });

  it('stop ends a real wait at once and sends nothing more', async () => {
    const limiter = new SiteLimiter();
    limiter.rateLimited(A, 60_000);
    const waiting = limiter.run(A, () => Promise.resolve('page'));
    await new Promise((resolve) => setImmediate(resolve));
    limiter.stop();
    expect(await waiting).toEqual({ sent: false, reason: 'stopped' });
    expect(await limiter.run(B, () => Promise.resolve('page'))).toEqual({
      sent: false,
      reason: 'stopped',
    });
  });
});

describe('SiteLimiter maxWaitMs', () => {
  const url = 'https://portal.example.in/a';

  it('gives up when an earlier request takes too long, and keeps the order for the next one', async () => {
    let clock = 0;
    const limiter = new SiteLimiter({
      now: () => clock,
      sleep: (ms) => {
        clock += ms;
        return Promise.resolve();
      },
    });
    let finish!: () => void;
    const events: string[] = [];
    const first = limiter.run(url, () => new Promise<void>((resolve) => (finish = resolve)));
    const second = await limiter.run(url, () => Promise.resolve(), { maxWaitMs: 20 });
    expect(second).toEqual({ sent: false, reason: 'busy' });

    const third = limiter.run(url, () => {
      events.push('third');
      return Promise.resolve();
    });
    events.push('first done');
    finish();
    await Promise.all([first, third]);
    expect(events).toEqual(['first done', 'third']);
  });

  it('does not start a wait that is longer than allowed', async () => {
    const limiter = new SiteLimiter({ now: () => 0 });
    limiter.rateLimited(url, 30_000);
    const result = await limiter.run(url, () => Promise.resolve(), { maxWaitMs: 1_000 });
    expect(result).toEqual({ sent: false, reason: 'busy' });
  });
});
