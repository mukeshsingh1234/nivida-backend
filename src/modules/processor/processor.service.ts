import { withTransaction } from '../../database/db';
import type { Db, DbClient } from '../../database/db';
import { MAX_ATTEMPTS } from '../../shared/queue/backoff';
import { JobError } from '../../shared/queue/queue';
import type { Job } from '../../shared/queue/queue';
import { logger } from '../../shared/utils/logger';
import { err, ok } from '../../shared/utils/result';
import type { Result } from '../../shared/utils/result';
import type { ProcessorMetrics } from './processor.metrics';
import type { ProcessorRepository } from './processor.repository';
import { collectedTenderSchema } from './processor.schemas';
import type { NormalizedTender, StoredTender } from './processor.types';
import type { DocumentFetcher } from './stages/download-documents';
import { normalize } from './stages/normalize';
import { InvalidTransition, nextStatus } from './tender-status';
import type { TenderEvent, TenderStatus } from './tender-status';

export type ProcessorServiceDeps = {
  db: Db;
  repo: ProcessorRepository;
  metrics: ProcessorMetrics;
  fetchDocument: DocumentFetcher;
  now?: () => number;
};

const FOREIGN_KEY_VIOLATION = '23503';
/**
 * A job stops downloading after this time and goes on in its next attempt. It must stay well below
 * the 10 minutes after which the queue takes a running job for crashed.
 */
export const DOWNLOAD_BUDGET_MS = 4 * 60_000;

/** new: first seen; updated: changed before the pipeline finished; unchanged; stale: an old job. */
type Outcome = 'new' | 'updated' | 'unchanged' | 'stale';
type Saved = { outcome: Outcome; id: number; status: TenderStatus };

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
  private readonly now: () => number;

  constructor(private readonly deps: ProcessorServiceDeps) {
    this.now = deps.now ?? Date.now;
  }

  /**
   * Handles tender.collected: stages 1 to 4 of the pipeline (processor.md). Safe to run twice:
   * the second run finds the tender unchanged and downloads only what is still missing.
   */
  async handleCollected(job: Pick<Job, 'payload' | 'attempt'>): Promise<Result<void, JobError>> {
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

    let saved: Result<Saved, JobError>;
    try {
      saved = await withTransaction<Saved, JobError>(this.deps.db, (tx) => this.save(tx, tender));
    } catch (error) {
      if ((error as { code?: string }).code === FOREIGN_KEY_VIOLATION) {
        this.deps.metrics.tenders.inc({ result: 'rejected' });
        return err(JobError.permanent(`source ${tender.sourceId} does not exist`, error));
      }
      throw error; // the queue retries it
    }
    if (saved.isErr()) return err(saved.error);

    const { id, outcome, status } = saved.value;
    if (outcome === 'new') this.deps.metrics.tenders.inc({ result: 'new' });
    logger.info('collected tender handled', { ...log, tender_id: id, outcome });
    if (outcome === 'stale' || status !== 'received') return ok(undefined);
    return this.downloadDocuments(id, job.attempt);
  }

  /**
   * Stage 4: every document that has no result yet, one after the other. Each result is saved at
   * once, so a retry goes on where this run stopped. In the last attempt a document that still
   * cannot be downloaded is marked failed: a missing file must not lose the tender. A document the
   * portal was never asked for is not marked: that job goes to the dead letter queue.
   */
  private async downloadDocuments(
    tenderId: number,
    attempt: number,
  ): Promise<Result<void, JobError>> {
    const pending = await this.deps.repo.findPendingDocuments(tenderId);
    if (pending.length === 0) return ok(undefined);
    const startedAt = this.now();
    const stopTimer = this.deps.metrics.stageDuration.startTimer({ stage: 'download' });
    let missing = 0;
    let lastReason = '';

    for (const { id, url } of pending) {
      if (this.now() - startedAt > DOWNLOAD_BUDGET_MS) {
        missing += 1;
        lastReason ||= 'out of time for this attempt';
        continue;
      }
      const fetched = await this.deps.fetchDocument(url);
      const log = { tender_id: tenderId, document_id: id };
      if (fetched.done) {
        await this.deps.repo.saveDocument(id, fetched.result);
        logger.info('tender document handled', {
          ...log,
          protection_status: fetched.result.protectionStatus,
          reason: fetched.reason,
        });
      } else if (fetched.asked && attempt >= MAX_ATTEMPTS) {
        await this.deps.repo.saveDocument(id, {
          protectionStatus: 'failed',
          storagePath: null,
          sha256: null,
          sizeBytes: null,
        });
        logger.warn('tender document failed after all attempts', {
          ...log,
          reason: fetched.reason,
        });
      } else {
        missing += 1;
        lastReason = fetched.reason;
      }
    }
    stopTimer();
    return missing === 0
      ? ok(undefined)
      : err(JobError.retryable(`${missing} documents are missing: ${lastReason}`));
  }

  private async save(tx: DbClient, tender: NormalizedTender): Promise<Result<Saved, JobError>> {
    const { repo } = this.deps;
    const newId = await repo.insertTender(tx, tender);
    if (newId !== undefined) return ok({ outcome: 'new', id: newId, status: 'received' });

    const stored = await repo.findForUpdate(tx, tender.sourceId, tender.externalId);
    if (!stored) return err(JobError.retryable('tender vanished while it was being saved'));
    const { id, status } = stored;
    // Retries can deliver an old job after a newer one; it must not bring old data back.
    if (tender.collectedAt < stored.lastSeenAt) return ok({ outcome: 'stale', id, status });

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
    return ok({ outcome: changed ? 'updated' : 'unchanged', id, status });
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
