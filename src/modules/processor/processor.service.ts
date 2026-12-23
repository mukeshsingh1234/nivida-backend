import { withTransaction } from '../../database/db';
import type { Db, DbClient } from '../../database/db';
import { JobError } from '../../shared/queue/queue';
import type { Job } from '../../shared/queue/queue';
import { logger } from '../../shared/utils/logger';
import { err, ok } from '../../shared/utils/result';
import type { Result } from '../../shared/utils/result';
import type { ProcessorMetrics } from './processor.metrics';
import type { ProcessorRepository } from './processor.repository';
import { collectedTenderSchema } from './processor.schemas';
import type { NormalizedTender, StoredTender } from './processor.types';
import { normalize } from './stages/normalize';
import { InvalidTransition, nextStatus } from './tender-status';
import type { TenderEvent, TenderStatus } from './tender-status';

export type ProcessorServiceDeps = {
  db: Db;
  repo: ProcessorRepository;
  metrics: ProcessorMetrics;
};

const FOREIGN_KEY_VIOLATION = '23503';

/** new: first seen; updated: changed before the pipeline finished; unchanged; stale: an old job. */
type Outcome = 'new' | 'updated' | 'unchanged' | 'stale';

/** Whether what the source shows now differs from what is stored. */
function hasChanged(stored: StoredTender, tender: NormalizedTender): boolean {
  return (
    stored.title !== tender.title ||
    stored.organisation !== tender.organisation ||
    stored.state !== tender.state ||
    stored.closingAt?.getTime() !== tender.closingAt?.getTime() ||
    [...stored.documentUrls].sort().join('\n') !== [...tender.documentUrls].sort().join('\n')
  );
}

export class ProcessorService {
  constructor(private readonly deps: ProcessorServiceDeps) {}

  /**
   * Handles tender.collected: stages 1 to 3 of the pipeline (processor.md). Safe to run twice:
   * the second run finds the tender unchanged.
   */
  async handleCollected(job: Pick<Job, 'payload'>): Promise<Result<void, JobError>> {
    const parsed = collectedTenderSchema.safeParse(job.payload);
    if (!parsed.success) {
      this.deps.metrics.tenders.inc({ result: 'rejected' });
      const issue = parsed.error.issues[0];
      return err(
        JobError.permanent(
          `tender.collected is not valid: ${issue?.path.join('.') ?? ''} ${issue?.message ?? ''}`,
        ),
      );
    }

    const tender = normalize(parsed.data);
    const log = { source_id: tender.sourceId, external_id: tender.externalId };
    if (parsed.data.closing_at && !tender.closingAt) {
      logger.warn('closing date could not be read', { ...log, closing_at: parsed.data.closing_at });
    }

    try {
      const saved = await withTransaction<Outcome, JobError>(this.deps.db, (tx) =>
        this.save(tx, tender),
      );
      if (saved.isErr()) return err(saved.error);
      if (saved.value === 'new') this.deps.metrics.tenders.inc({ result: 'new' });
      logger.info('collected tender handled', { ...log, outcome: saved.value });
      return ok(undefined);
    } catch (error) {
      if ((error as { code?: string }).code === FOREIGN_KEY_VIOLATION) {
        this.deps.metrics.tenders.inc({ result: 'rejected' });
        return err(JobError.permanent(`source ${tender.sourceId} does not exist`, error));
      }
      throw error; // the queue retries it
    }
  }

  private async save(tx: DbClient, tender: NormalizedTender): Promise<Result<Outcome, JobError>> {
    const { repo } = this.deps;
    if ((await repo.insertTender(tx, tender)) !== undefined) return ok('new');

    const stored = await repo.findForUpdate(tx, tender.sourceId, tender.externalId);
    if (!stored) return err(JobError.retryable('tender vanished while it was being saved'));
    // Retries can deliver an old job after a newer one; it must not bring old data back.
    if (tender.collectedAt < stored.lastSeenAt) return ok('stale');

    const changed = hasChanged(stored, tender);
    if (changed && stored.status !== 'received') {
      // Users may have seen it, so this is an amendment. Until that flow exists the job goes to the
      // dead letter queue, where it can be replayed: the change is never lost silently.
      return err(
        JobError.permanent(`tender ${stored.id} changed, but amendments are not built yet`),
      );
    }
    if (changed) await repo.replaceListing(tx, stored.id, tender);
    await repo.markSeen(tx, tender);
    return ok(changed ? 'updated' : 'unchanged');
  }

  /**
   * The only way to change a tender's status (processor.md, Tender State Machine). Checks the move,
   * saves it and writes tender_status_history, in the caller's transaction.
   */
  async changeStatus(
    tx: DbClient,
    tender: { id: number; status: TenderStatus },
    event: TenderEvent,
  ): Promise<Result<TenderStatus, InvalidTransition>> {
    const to = nextStatus(tender.status, event);
    if (to.isErr()) return err(to.error);
    const saved = await this.deps.repo.updateStatus(tx, tender.id, tender.status, to.value, event);
    // Someone else moved the tender since the caller read it.
    return saved ? ok(to.value) : err(new InvalidTransition(tender.status, event));
  }
}
