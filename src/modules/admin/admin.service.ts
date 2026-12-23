import type { DeadJob, QueueRepository } from '../../shared/queue/queue.repository';
import { ConflictError, NotFoundError } from '../../shared/utils/errors';
import type { AppError } from '../../shared/utils/errors';
import { logger } from '../../shared/utils/logger';
import { err, ok } from '../../shared/utils/result';
import type { Result } from '../../shared/utils/result';
import type { AccountsService } from '../accounts';
import type { CollectorService } from '../collector';
import type { NotifierService } from '../notifier';

export type { DeadJob } from '../../shared/queue/queue.repository';

export type AdminServiceDeps = {
  jobs: Pick<QueueRepository, 'listDead' | 'replayDead' | 'exists' | 'counts'>;
  accounts: Pick<AccountsService, 'countUsers'>;
  collector: Pick<CollectorService, 'listSources'>;
  notifier: Pick<NotifierService, 'alertStats'>;
};

export type AdminMetrics = {
  users: number;
  alertsSent24h: number;
  alertFailureRate24h: number;
  queuePending: number;
  deadJobs: number;
  sourcesFailing: string[];
};

/** The page shows this many failed jobs, newest first. */
export const MAX_DEAD_JOBS = 200;

/** The admin pages that look across modules. It has no tables: it asks the owners. */
export class AdminService {
  constructor(private readonly deps: AdminServiceDeps) {}

  async listDeadJobs(topic?: string): Promise<Result<DeadJob[], AppError>> {
    return ok(await this.deps.jobs.listDead(MAX_DEAD_JOBS, topic));
  }

  async replay(id: number): Promise<Result<void, AppError>> {
    if (await this.deps.jobs.replayDead(id)) {
      logger.info('dead job replayed', { job_id: id });
      return ok(undefined);
    }
    const known = await this.deps.jobs.exists(id);
    return err(known ? new ConflictError('JOB_NOT_DEAD') : new NotFoundError());
  }

  async metrics(): Promise<Result<AdminMetrics, AppError>> {
    const { jobs, accounts, collector, notifier } = this.deps;
    const [users, alerts, counts, sources] = await Promise.all([
      accounts.countUsers(),
      notifier.alertStats(),
      jobs.counts(),
      collector.listSources(),
    ]);
    return sources.map((list) => ({
      users,
      alertsSent24h: alerts.sent24h,
      alertFailureRate24h: alerts.failureRate24h,
      queuePending: counts.pending,
      deadJobs: counts.dead,
      sourcesFailing: list
        .filter(({ lastRun }) => lastRun !== null && lastRun.status !== 'ok')
        .map(({ name }) => name),
    }));
  }
}
