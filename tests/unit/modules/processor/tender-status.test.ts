import { nextStatus } from '../../../../src/modules/processor/tender-status';
import type { TenderEvent, TenderStatus } from '../../../../src/modules/processor/tender-status';

const STATUSES: TenderStatus[] = [
  'received',
  'open',
  'amended',
  'closed',
  'cancelled',
  'awarded',
  'failed',
];
const EVENTS: TenderEvent[] = [
  'pipeline_finished',
  'pipeline_failed',
  'job_replayed',
  'changed',
  'change_applied',
  'closing_passed',
  'date_extended',
  'cancellation_found',
  'award_found',
];
/** Every row of the Transitions table in processor.md that starts from a status. */
const ALLOWED: [TenderStatus, TenderEvent, TenderStatus][] = [
  ['received', 'pipeline_finished', 'open'],
  ['received', 'pipeline_failed', 'failed'],
  ['failed', 'job_replayed', 'received'],
  ['open', 'changed', 'amended'],
  ['amended', 'changed', 'amended'],
  ['amended', 'change_applied', 'open'],
  ['open', 'closing_passed', 'closed'],
  ['closed', 'date_extended', 'amended'],
  ['open', 'cancellation_found', 'cancelled'],
  ['closed', 'award_found', 'awarded'],
];

describe('nextStatus', () => {
  it.each(ALLOWED)('%s + %s -> %s', (from, event, to) => {
    expect(nextStatus(from, event)._unsafeUnwrap()).toBe(to);
  });

  it('rejects every other move', () => {
    const key = (from: string, event: string) => `${from}/${event}`;
    const allowed = new Set(ALLOWED.map(([from, event]) => key(from, event)));
    const accepted = STATUSES.flatMap((from) =>
      EVENTS.filter((event) => nextStatus(from, event).isOk()).map((event) => key(from, event)),
    );
    expect(new Set(accepted)).toEqual(allowed);
    expect(nextStatus('closed', 'cancellation_found')._unsafeUnwrapErr().message).toBe(
      'a tender that is closed cannot take the event cancellation_found',
    );
  });
});
