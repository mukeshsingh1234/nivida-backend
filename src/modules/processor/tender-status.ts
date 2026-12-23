import { err, ok } from '../../shared/utils/result';
import type { Result } from '../../shared/utils/result';

export type TenderStatus =
  'received' | 'open' | 'amended' | 'closed' | 'cancelled' | 'awarded' | 'failed';

/** What can happen to a tender (processor.md, Transitions). Stored in tender_status_history. */
export type TenderEvent =
  | 'pipeline_finished'
  | 'pipeline_failed'
  | 'job_replayed'
  | 'changed'
  | 'change_applied'
  | 'closing_passed'
  | 'date_extended'
  | 'cancellation_found'
  | 'award_found';

/** The event of the first history row, when a new tender is saved as received. */
export const COLLECTED_EVENT = 'collected';

/** Every allowed move. Anything not here is rejected. */
const TRANSITIONS: Record<TenderStatus, Partial<Record<TenderEvent, TenderStatus>>> = {
  received: { pipeline_finished: 'open', pipeline_failed: 'failed' },
  failed: { job_replayed: 'received' },
  open: { changed: 'amended', closing_passed: 'closed', cancellation_found: 'cancelled' },
  amended: { changed: 'amended', change_applied: 'open' },
  closed: { date_extended: 'amended', award_found: 'awarded' },
  cancelled: {},
  awarded: {},
};

export class InvalidTransition extends Error {
  constructor(
    readonly from: TenderStatus,
    readonly event: TenderEvent,
  ) {
    super(`a tender that is ${from} cannot take the event ${event}`);
    this.name = 'InvalidTransition';
  }
}

export function nextStatus(
  from: TenderStatus,
  event: TenderEvent,
): Result<TenderStatus, InvalidTransition> {
  const to = TRANSITIONS[from][event];
  return to ? ok(to) : err(new InvalidTransition(from, event));
}
