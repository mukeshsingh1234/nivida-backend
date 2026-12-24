import type { DigestMessage } from '../../../../src/modules/notifier/channels/alert-channel';
import { renderDigest } from '../../../../src/modules/notifier/channels/email';
import { lastDigestTime, nextDigestTime } from '../../../../src/modules/notifier/digest-time';
import { createDigestTimer } from '../../../../src/modules/notifier/digest-timer';
import { silenceLogger } from '../../../helpers/silence-logger';

silenceLogger();

describe('digest time', () => {
  it.each([
    ['one second before 08:00 IST', '2026-12-24T02:29:59Z', '2026-12-23T02:30:00Z'],
    ['at 08:00 IST', '2026-12-24T02:30:00Z', '2026-12-24T02:30:00Z'],
    ['in the evening', '2026-12-24T18:00:00Z', '2026-12-24T02:30:00Z'],
    ['after midnight IST', '2026-12-31T20:00:00Z', '2026-12-31T02:30:00Z'],
  ])('%s', (_name, now, last) => {
    expect(lastDigestTime(new Date(now))).toEqual(new Date(last));
    expect(nextDigestTime(new Date(now)).getTime() - new Date(last).getTime()).toBe(86_400_000);
  });
});

describe('renderDigest', () => {
  const tender: DigestMessage['tenders'][number] = {
    title: 'RCC road <b>& drain</b>',
    department: 'PWD Uttarakhand',
    value: 24_000_000,
    closingAt: new Date('2027-01-05T09:30:00Z'),
    reasons: ['Road work'],
    change: null,
    tenderUrl: 'https://app.test/tenders/7',
    relevantUrl: 'https://app.test/f/yes',
    notRelevantUrl: 'https://app.test/f/no',
  };
  const digest: DigestMessage = {
    tenders: [tender, { ...tender, title: 'Bridge', reasons: [], change: '1 new document' }],
    more: 0,
    dashboardUrl: 'https://app.test/dashboard',
    unsubscribeUrl: 'https://app.test/u/t',
    oneClickUrl: 'https://api.test/api/v1/u/t',
  };

  it('lists every tender with its facts and links', () => {
    const { subject, text, html, headers } = renderDigest(digest);
    expect(subject).toBe('Your tenders today: 1 new, 1 changed');
    for (const part of [
      '1. RCC road',
      '2. Bridge',
      'Rs 2.40 crore',
      'Why it fits: Road work',
      'What changed: 1 new document',
      tender.tenderUrl,
      tender.relevantUrl,
      tender.notRelevantUrl,
      digest.dashboardUrl,
      digest.unsubscribeUrl,
    ]) {
      expect(text).toContain(part);
    }
    expect(html).not.toContain('<b>');
    expect(headers['List-Unsubscribe']).toBe('<https://api.test/api/v1/u/t>');
  });

  it('says how many tenders did not fit', () => {
    const { subject, text } = renderDigest({ ...digest, tenders: [tender], more: 4 });
    expect(subject).toBe('Your tenders today: 5 new or changed');
    expect(text).toContain('4 more on your dashboard: https://app.test/dashboard');
  });
});

describe('digest timer', () => {
  afterEach(() => jest.useRealTimers());

  it('runs at start-up and every 5 minutes, also after an error', async () => {
    jest.useFakeTimers();
    const startDigests = jest.fn().mockRejectedValueOnce(new Error('database is down'));
    startDigests.mockResolvedValue(0);
    const timer = createDigestTimer({ startDigests });
    timer.start();
    timer.start();
    expect(startDigests).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(5 * 60_000);
    expect(startDigests).toHaveBeenCalledTimes(2);
    await timer.stop();
    await jest.advanceTimersByTimeAsync(10 * 60_000);
    expect(startDigests).toHaveBeenCalledTimes(2);
  });
});
