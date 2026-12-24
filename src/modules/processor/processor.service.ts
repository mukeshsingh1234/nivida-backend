import { withTransaction } from '../../database/db';
import type { Db, DbClient } from '../../database/db';
import type { LlmClient } from '../../shared/ai/llm.client';
import { MAX_ATTEMPTS } from '../../shared/queue/backoff';
import { JobError } from '../../shared/queue/queue';
import type { Job, JobPayload, Queue } from '../../shared/queue/queue';
import { logger } from '../../shared/utils/logger';
import { err, ok } from '../../shared/utils/result';
import type { Result } from '../../shared/utils/result';
import type { ProcessorMetrics } from './processor.metrics';
import type { ProcessorRepository } from './processor.repository';
import { collectedTenderSchema } from './processor.schemas';
import type { NormalizedTender, StoredTender } from './processor.types';
import { aiExtract } from './stages/ai-extract';
import { describeChanges } from './stages/describe-changes';
import type { DocumentFetcher } from './stages/download-documents';
import type { TextExtractor } from './stages/extract-text';
import { normalize } from './stages/normalize';
import { InvalidTransition, nextStatus } from './tender-status';
import type { TenderEvent, TenderStatus } from './tender-status';
import type { TenderDetail, TenderVersionChange, TenderView } from './tender-view';

export type { TenderDetail, TenderVersionChange, TenderView } from './tender-view';

export type ProcessorServiceDeps = {
  db: Db;
  repo: ProcessorRepository;
  queue: Queue;
  metrics: ProcessorMetrics;
  fetchDocument: DocumentFetcher;
  extractText: TextExtractor;
  /** Without it the AI stage is skipped and tenders wait as received. */
  llm?: LlmClient;
  now?: () => number;
};

const FOREIGN_KEY_VIOLATION = '23503';
/**
 * A job starts no more downloads, text extractions or AI calls after this time and goes on in its next attempt. It must stay well below
 * the 10 minutes after which the queue takes a running job for crashed.
 */
export const DOCUMENTS_BUDGET_MS = 4 * 60_000;

/** Longer than the queue tries a job again, so no job is still working on the change. */
const STUCK_AFTER_MS = 6 * 60 * 60_000;

/** updated: changed before users saw it; amended: changed after that; stale: an old job. */
type Outcome = 'new' | 'updated' | 'amended' | 'unchanged' | 'stale';
type Saved = { outcome: Outcome; id: number; status: TenderStatus };

/** Whether the source shows another closing date than the one stored. */
function hasNewDate(stored: StoredTender, tender: NormalizedTender): boolean {
  // The AI may have filled a closing date that the portal's list does not show.
  return tender.closingAt !== null && stored.closingAt?.getTime() !== tender.closingAt.getTime();
}

/** Whether the source shows something the AI has not read yet. */
function hasNewContent(stored: StoredTender, tender: NormalizedTender): boolean {
  return (
    stored.title !== tender.title ||
    stored.organisation !== tender.organisation ||
    [...stored.documentUrls].sort().join('\n') !== [...tender.documentUrls].sort().join('\n')
  );
}

export class ProcessorService {
  private readonly now: () => number;

  constructor(private readonly deps: ProcessorServiceDeps) {
    this.now = deps.now ?? Date.now;
  }

  /**
   * Handles tender.collected: stages 1 to 6 of the pipeline (processor.md). Safe to run twice:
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
    if (outcome === 'stale' || (status !== 'received' && status !== 'amended')) {
      return ok(undefined);
    }
    const startedAt = this.now();
    const downloaded = await this.downloadDocuments(id, job.attempt, startedAt);
    if (downloaded.isErr()) return downloaded;
    const read = await this.extractTexts(id, startedAt);
    if (read.isErr()) return read;
    const understood = await this.readWithAi(id, startedAt);
    if (understood.isErr()) {
      const canRetry = understood.error.kind === 'retryable' && job.attempt < MAX_ATTEMPTS;
      if (status === 'received' || canRetry) return understood;
      // Users see this tender already: its change must reach them without the AI too.
      logger.error('change applied without the AI', { tender_id: id, error: understood.error });
    }
    return this.finishPipeline(id, job.payload.correlation_id);
  }

  /**
   * Last stage: opens the tender and tells the matcher, in one transaction. A new tender the AI
   * has not read stays received. Safe to run twice: an open tender is not published again.
   */
  private async finishPipeline(
    id: number,
    correlationId: JobPayload['correlation_id'],
  ): Promise<Result<void, JobError>> {
    return withTransaction<void, JobError>(this.deps.db, async (tx) => {
      const tender = await this.deps.repo.lockTender(tx, id);
      const isNew = tender?.status === 'received' && tender.read;
      if (!tender || (!isNew && tender.status !== 'amended')) return ok(undefined);
      const event = isNew ? 'pipeline_finished' : 'change_applied';
      const opened = await this.changeStatus(tx, { id, status: tender.status }, event);
      if (opened.isErr()) return err(JobError.retryable(opened.error.message));
      await this.deps.queue.publish(
        isNew ? 'tender.created' : 'tender.amended',
        { correlation_id: correlationId, tender_id: id, version_no: tender.version },
        tx,
      );
      return ok(undefined);
    });
  }

  /** At start-up: opens tenders whose pipeline stopped after the AI stage. */
  async openReadTenders(): Promise<void> {
    for (const id of await this.deps.repo.listReadButReceived()) {
      const opened = await this.finishPipeline(id, `reopen-${id}`);
      if (opened.isErr()) logger.warn('tender could not be opened', { tender_id: id });
    }
  }

  /** Opens amended tenders whose job ended before it could; users keep seeing them meanwhile. */
  async finishStuckAmendments(): Promise<void> {
    const before = new Date(this.now() - STUCK_AFTER_MS);
    for (const id of await this.deps.repo.listStuckAmendments(before)) {
      const opened = await this.finishPipeline(id, `amended-${id}`);
      if (opened.isErr()) logger.warn('amendment could not be finished', { tender_id: id });
    }
  }

  /** Closes open tenders whose closing date has passed. Returns how many. */
  async closeExpired(): Promise<number> {
    let closed = 0;
    for (const id of await this.deps.repo.listExpired(new Date(this.now()))) {
      const result = await withTransaction(this.deps.db, (tx) =>
        this.changeStatus(tx, { id, status: 'open' }, 'closing_passed'),
      );
      // An error means that a change arrived at the same moment; the next run looks again.
      if (result.isOk()) closed += 1;
    }
    if (closed > 0) logger.info('tenders closed', { tenders: closed });
    return closed;
  }

  /** Public service: tenders for lists and matching. Unknown and unfinished ones are left out. */
  findTenders(ids: number[]): Promise<TenderView[]> {
    return ids.length === 0 ? Promise.resolve([]) : this.deps.repo.findViews(ids);
  }

  /** Public service: tenders one can still bid on, by id, after this id. */
  listOpenTenders(afterId: number, limit: number): Promise<TenderView[]> {
    return this.deps.repo.listOpenViews(afterId, limit);
  }

  /** Public service: what one version of a tender changed, for alerts. */
  findChange(id: number, version: number): Promise<TenderVersionChange | undefined> {
    return this.deps.repo.findChange(id, version);
  }

  /** Public service: everything the tender page shows. */
  findTender(id: number): Promise<TenderDetail | undefined> {
    return this.deps.repo.findDetail(id);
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

    await repo.markSeen(tx, tender);
    if (!hasNewDate(stored, tender) && !hasNewContent(stored, tender)) {
      return ok({ outcome: 'unchanged', id, status });
    }
    if (status === 'received' || status === 'failed') {
      await repo.replaceListing(tx, id, tender);
      return ok({ outcome: 'updated', id, status });
    }
    const amended = await this.amend(tx, stored, tender);
    return amended.map((newStatus) => ({ outcome: 'amended', id, status: newStatus }));
  }

  /** A change of a tender users can see: a new version, then the pipeline runs on what is new. */
  private async amend(
    tx: DbClient,
    stored: StoredTender,
    tender: NormalizedTender,
  ): Promise<Result<TenderStatus, JobError>> {
    const { repo, llm } = this.deps;
    const { id, status } = stored;
    // A second change while the first is being applied goes into the same version.
    if (status !== 'amended') await repo.addVersion(tx, id);
    await repo.addChanges(tx, id, describeChanges(stored, tender));

    const reopens =
      status === 'closed' && tender.closingAt !== null && tender.closingAt.getTime() > this.now();
    const applies = status === 'open' || status === 'amended' || reopens;
    // The AI reads it again only for new content: a new date alone costs nothing.
    if (applies && llm && hasNewContent(stored, tender)) {
      await repo.replaceListing(tx, id, tender);
    } else {
      await repo.updateListing(tx, id, tender);
    }
    if (!applies) return ok(status); // closed, cancelled and awarded tenders stay what they are

    const moved = await this.changeStatus(tx, stored, reopens ? 'date_extended' : 'changed');
    return moved.mapErr((error) => JobError.retryable(error.message));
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
