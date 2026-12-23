import { withTransaction } from '../../database/db';
import type { Db, DbClient } from '../../database/db';
import type { LlmClient } from '../../shared/ai/llm.client';
import { MAX_ATTEMPTS } from '../../shared/queue/backoff';
import { JobError } from '../../shared/queue/queue';
import type { Job, Queue } from '../../shared/queue/queue';
import { NotFoundError } from '../../shared/utils/errors';
import type { AppError } from '../../shared/utils/errors';
import { logger } from '../../shared/utils/logger';
import { err, ok } from '../../shared/utils/result';
import type { Result } from '../../shared/utils/result';
import type { ProcessorMetrics } from './processor.metrics';
import type { ProcessorRepository } from './processor.repository';
import { collectedTenderSchema } from './processor.schemas';
import type {
  MatchFilter,
  MatchTender,
  NormalizedTender,
  StoredTender,
  TenderDetail,
} from './processor.types';
import { aiExtract } from './stages/ai-extract';
import type { DocumentFetcher } from './stages/download-documents';
import type { TextExtractor } from './stages/extract-text';
import { describeChanges } from './stages/describe-changes';
import { normalize } from './stages/normalize';
import { InvalidTransition, nextStatus } from './tender-status';
import type { TenderEvent, TenderStatus } from './tender-status';

export type ProcessorServiceDeps = {
  db: Db;
  repo: ProcessorRepository;
  metrics: ProcessorMetrics;
  queue: Pick<Queue, 'publish'>;
  fetchDocument: DocumentFetcher;
  extractText: TextExtractor;
  /** Without it the AI stage is skipped and a tender is published with its listing only. */
  llm?: LlmClient;
  now?: () => number;
};

const FOREIGN_KEY_VIOLATION = '23503';
/**
 * A job starts no more downloads, text extractions or AI calls after this time and goes on in its next attempt. It must stay well below
 * the 10 minutes after which the queue takes a running job for crashed.
 */
export const DOCUMENTS_BUDGET_MS = 4 * 60_000;
/** Longer than all retries of a job take. */
const WAITING_AFTER_MS = 6 * 60 * 60_000;

/** The pipeline still has work to do on these. */
const IN_PIPELINE: readonly TenderStatus[] = ['received', 'amended'];
/** Users never see these (processor.md, States). */
const HIDDEN: readonly TenderStatus[] = ['received', 'failed'];

/** updated: changed before users saw it; amended: changed after that; stale: an old job. */
type Outcome = 'new' | 'updated' | 'amended' | 'unchanged' | 'stale';
type Saved = { outcome: Outcome; id: number; status: TenderStatus };

/** Whether what the source shows now differs from what is stored. */
function hasChanged(stored: StoredTender, tender: NormalizedTender): boolean {
  return (
    stored.title !== tender.title ||
    stored.organisation !== tender.organisation ||
    // The AI may have filled a closing date that the portal's list does not show.
    (tender.closingAt !== null && stored.closingAt?.getTime() !== tender.closingAt.getTime()) ||
    [...stored.documentUrls].sort().join('\n') !== [...tender.documentUrls].sort().join('\n')
  );
}

export class ProcessorService {
  private readonly now: () => number;

  constructor(private readonly deps: ProcessorServiceDeps) {
    this.now = deps.now ?? Date.now;
  }

  /**
   * Handles tender.collected: the whole pipeline (processor.md). Safe to run twice:
   * the second run finds the tender unchanged and does only the work that is still missing.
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
    if (outcome === 'new' || outcome === 'amended') {
      this.deps.metrics.tenders.inc({ result: outcome });
    }
    logger.info('collected tender handled', { ...log, tender_id: id, outcome });
    if (outcome === 'stale' || !IN_PIPELINE.includes(status)) return ok(undefined);
    return this.runPipeline(id, job.attempt, parsed.data.correlation_id);
  }

  /** Stages 4 to 8. */
  private async runPipeline(
    id: number,
    attempt: number,
    correlationId: string,
  ): Promise<Result<void, JobError>> {
    const startedAt = this.now();
    const downloaded = await this.downloadDocuments(id, attempt, startedAt);
    if (downloaded.isErr()) return downloaded;
    const texts = await this.extractTexts(id, startedAt);
    if (texts.isErr()) return texts;
    const ai = await this.readWithAi(id, startedAt);
    if (ai.isErr()) {
      if (ai.error.kind === 'retryable' && attempt < MAX_ATTEMPTS) return ai;
      // A tender without AI fields is worth more to a user than no tender.
      logger.error('tender is published without AI fields', { tender_id: id, error: ai.error });
    }
    return this.publish(id, correlationId);
  }

  /** Stage 8: users can see the tender from now on, and the matcher is told. */
  private publish(id: number, correlationId: string): Promise<Result<void, JobError>> {
    return withTransaction<void, JobError>(this.deps.db, async (tx) => {
      const tender = await this.deps.repo.lockTender(tx, id);
      if (!tender || !IN_PIPELINE.includes(tender.status)) return ok(undefined);
      const isNew = tender.status === 'received';
      const event = isNew ? 'pipeline_finished' : 'change_applied';
      const moved = await this.changeStatus(tx, tender, event);
      if (moved.isErr()) return err(JobError.retryable(moved.error.message));
      await this.deps.queue.publish(
        isNew ? 'tender.created' : 'tender.amended',
        { correlation_id: correlationId, tender_id: id, version_no: tender.version },
        tx,
      );
      logger.info('tender published', { tender_id: id, version_no: tender.version });
      return ok(undefined);
    });
  }

  /**
   * Finishes tenders whose job ended before the pipeline could publish them. Runs once at start-up;
   * a tender with a job that is still waiting is only done earlier.
   */
  async finishWaiting(): Promise<void> {
    for (const id of await this.deps.repo.findWaiting(this.now() - WAITING_AFTER_MS)) {
      const result = await this.runPipeline(id, 1, `finish-${id}`);
      if (result.isErr()) {
        logger.warn('waiting tender not finished', { tender_id: id, error: result.error });
      }
    }
  }

  /** The hourly job: closes open tenders whose closing date has passed. */
  async closeExpired(): Promise<number> {
    let closed = 0;
    for (const id of await this.deps.repo.findExpired(new Date(this.now()))) {
      const result = await withTransaction(this.deps.db, (tx) =>
        this.changeStatus(tx, { id, status: 'open' }, 'closing_passed'),
      );
      if (result.isOk()) closed += 1;
    }
    if (closed > 0) logger.info('tenders closed', { tenders: closed });
    return closed;
  }

  /** GET /tenders/{id}. */
  async getTender(id: number): Promise<Result<TenderDetail, AppError>> {
    const tender = await this.deps.repo.findDetail(id);
    return tender && !HIDDEN.includes(tender.status)
      ? ok(tender)
      : err(new NotFoundError('TENDER_NOT_FOUND'));
  }

  /** Tenders users can bid on, for the matcher. */
  findForMatching(filter: MatchFilter): Promise<MatchTender[]> {
    return this.deps.repo.findForMatching(filter, new Date(this.now()));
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
    startedAt: number,
  ): Promise<Result<void, JobError>> {
    const pending = await this.deps.repo.findPendingDocuments(tenderId);
    if (pending.length === 0) return ok(undefined);
    const stopTimer = this.deps.metrics.stageDuration.startTimer({ stage: 'download' });
    let missing = 0;
    let lastReason = '';

    for (const { id, url } of pending) {
      if (this.now() - startedAt > DOCUMENTS_BUDGET_MS) {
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

  /**
   * Stage 5: the text of every readable document. A document that gives no text is saved with an
   * empty one, so it is not read again and again.
   */
  private async extractTexts(tenderId: number, startedAt: number): Promise<Result<void, JobError>> {
    const pending = await this.deps.repo.findDocumentsWithoutText(tenderId);
    if (pending.length === 0) return ok(undefined);
    const stopTimer = this.deps.metrics.stageDuration.startTimer({ stage: 'extract' });
    let done = 0;
    for (const { id, storagePath } of pending) {
      if (this.now() - startedAt > DOCUMENTS_BUDGET_MS) break;
      const extracted = await this.deps.extractText(storagePath);
      await this.deps.repo.saveText(id, extracted.text);
      done += 1;
      logger.info('tender document text read', {
        tender_id: tenderId,
        document_id: id,
        pages: extracted.pages,
        pages_without_text: extracted.pagesWithoutText,
        pages_from_ocr: extracted.pagesFromOcr,
        incomplete: extracted.incomplete,
      });
    }
    stopTimer();
    return done === pending.length
      ? ok(undefined)
      : err(JobError.retryable(`${pending.length - done} documents have no text yet: out of time`));
  }

  /** Stage 6: once per tender; see checkAnswer for what is kept of the answer. */
  private async readWithAi(tenderId: number, startedAt: number): Promise<Result<void, JobError>> {
    const { llm, metrics, repo } = this.deps;
    if (!llm) return ok(undefined);
    const input = await repo.findAiInput(tenderId);
    if (!input) return ok(undefined);
    if (this.now() - startedAt > DOCUMENTS_BUDGET_MS) {
      return err(JobError.retryable('the AI has not read the tender yet: out of time'));
    }

    const stopTimer = metrics.stageDuration.startTimer({ stage: 'ai' });
    const extracted = await aiExtract(llm, input);
    stopTimer();
    const used = extracted.isOk() ? extracted.value.usage : extracted.error.usage;
    if (used) {
      metrics.aiTokens.inc({ kind: 'input' }, used.inputTokens);
      metrics.aiTokens.inc({ kind: 'output' }, used.outputTokens);
      metrics.aiCost.inc(used.costInr);
    }
    if (extracted.isErr()) {
      const { reason, message } = extracted.error;
      metrics.aiFailures.inc({ reason });
      const text = `AI extraction failed (${reason}): ${message}`;
      return err(reason === 'refused' ? JobError.permanent(text) : JobError.retryable(text));
    }
    const { ai, usage, pagesLeftOut, pointsDropped } = extracted.value;
    await withTransaction<void, never>(this.deps.db, async (tx) => {
      await repo.saveAi(tx, tenderId, ai);
      return ok(undefined);
    });
    logger.info('tender read by AI', {
      tender_id: tenderId,
      model: ai.model,
      input_tokens: usage.inputTokens,
      output_tokens: usage.outputTokens,
      pages_left_out: pagesLeftOut,
      points_dropped: pointsDropped,
    });
    return ok(undefined);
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
    if (!changed) {
      await repo.markSeen(tx, tender);
      return ok({ outcome: 'unchanged', id, status });
    }
    if (status === 'received' || status === 'failed') {
      await repo.replaceListing(tx, id, tender);
      await repo.markSeen(tx, tender);
      return ok({ outcome: 'updated', id, status });
    }
    const amended = await this.amend(tx, stored, tender);
    if (amended.isErr()) return err(amended.error);
    await repo.markSeen(tx, tender);
    return ok({ outcome: 'amended', id, status: amended.value });
  }

  /** A change users must hear about: a new version, then the pipeline runs on it again. */
  private async amend(
    tx: DbClient,
    stored: StoredTender,
    tender: NormalizedTender,
  ): Promise<Result<TenderStatus, JobError>> {
    const { repo } = this.deps;
    const { id } = stored;
    let status = stored.status;
    // A second change while the first is being applied goes into the same version.
    if (status !== 'amended') await repo.addVersion(tx, id);
    await repo.addChanges(tx, id, describeChanges(stored, tender));
    await repo.replaceListing(tx, id, tender);

    const reopens =
      status === 'closed' && tender.closingAt !== null && tender.closingAt.getTime() > this.now();
    if (status === 'open' || status === 'amended' || reopens) {
      const moved = await this.changeStatus(tx, stored, reopens ? 'date_extended' : 'changed');
      if (moved.isErr()) return err(JobError.retryable(moved.error.message));
      status = moved.value;
    }
    return ok(status);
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
