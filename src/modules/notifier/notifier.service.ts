import { createHash } from 'node:crypto';

import { MAX_ATTEMPTS } from '../../shared/queue/backoff';
import { JobError } from '../../shared/queue/queue';
import type { Job } from '../../shared/queue/queue';
import { AppError } from '../../shared/utils/errors';
import { logger } from '../../shared/utils/logger';
import { err, ok } from '../../shared/utils/result';
import type { Result } from '../../shared/utils/result';
import type { AccountsService, AlertChannel as UserChannel } from '../accounts';
import type { MatcherService } from '../matcher';
import type { ProcessorService, TenderVersionChange, TenderView } from '../processor';
import type { AlertChannel, AlertMessage } from './channels/alert-channel';
import type { NotifierMetrics } from './notifier.metrics';
import type { NotifierRepository } from './notifier.repository';
import { matchFoundSchema } from './notifier.schemas';
import { signUnsubscribeToken, verifyUnsubscribeToken } from './unsubscribe-token';

export type NotifierServiceDeps = {
  repo: NotifierRepository;
  metrics: NotifierMetrics;
  accounts: Pick<AccountsService, 'listChannels' | 'findChannel' | 'unsubscribeChannel'>;
  tenders: Pick<ProcessorService, 'findTenders' | 'findChange'>;
  matcher: Pick<MatcherService, 'feedbackToken'>;
  channels: AlertChannel[];
  /** The web app and this API as users and mail clients reach them. */
  webUrl: string;
  apiUrl: string;
  linkSecret: string;
  now?: () => Date;
};

const DAY_MS = 86_400_000;

/** What an alert is about: a new tender, or one version of a tender the user knows. */
type AlertEvent =
  | { kind: 'new'; reasons: string[] }
  | { kind: 'amendment'; version: number; change: TenderVersionChange };

/** o***@sharmabuilders.in and +91******3210: enough to recognise, not to reveal. */
export function maskAddress(address: string): string {
  const at = address.lastIndexOf('@');
  return at > 0
    ? `${address[0]}***${address.slice(at)}`
    : `${address.slice(0, 3)}******${address.slice(-4)}`;
}

export class NotifierService {
  private readonly now: () => Date;

  constructor(private readonly deps: NotifierServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  /**
   * Handles match.found: one alert on every enabled channel of the user. The queue repeats the job
   * after a temporary error; channels that were done are not repeated (idempotency key).
   */
  async handleMatch(job: Pick<Job, 'payload' | 'attempt'>): Promise<Result<void, JobError>> {
    const parsed = matchFoundSchema.safeParse(job.payload);
    if (!parsed.success) return err(JobError.permanent('match.found is not valid'));
    const { user_id: userId, tender_id: tenderId } = parsed.data;

    const [tender] = await this.deps.tenders.findTenders([tenderId]);
    if (!tender || !this.canStillBid(tender)) return ok(undefined);

    let event: AlertEvent = { kind: 'new', reasons: parsed.data.reasons };
    if (parsed.data.kind === 'amendment') {
      const version = parsed.data.version_no;
      const change = await this.deps.tenders.findChange(tenderId, version);
      if (!change) return ok(undefined);
      event = { kind: 'amendment', version, change };
    }

    // Read now, not when the match was found: an unsubscribe also stops alerts that wait.
    const listed = await this.deps.accounts.listChannels(userId);
    if (listed.isErr()) return err(JobError.retryable(listed.error.message));

    const errors: JobError[] = [];
    for (const channel of listed.value.filter(({ enabled }) => enabled)) {
      const plugin = this.deps.channels.find(({ type }) => type === channel.type);
      if (!plugin) continue;
      const result = await this.sendOne(plugin, channel, tender, event, job.attempt);
      if (result.isErr()) errors.push(result.error);
    }
    // While one channel can still be tried again, the job must be repeated.
    const error = errors.find(({ kind: errorKind }) => errorKind === 'retryable') ?? errors[0];
    return error ? err(error) : ok(undefined);
  }

  private canStillBid({ status, closingAt }: TenderView): boolean {
    return (status === 'open' || status === 'amended') && (!closingAt || closingAt > this.now());
  }

  private async sendOne(
    plugin: AlertChannel,
    channel: UserChannel,
    tender: TenderView,
    event: AlertEvent,
    attempt: number,
  ): Promise<Result<void, JobError>> {
    const { repo, metrics } = this.deps;
    const label = { channel: channel.type };
    const name = event.kind === 'new' ? 'new' : `amendment:${event.version}`;
    const key = [channel.userId, tender.id, channel.type, name].join(':');
    const alert = await repo.take({
      userId: channel.userId,
      channelId: channel.id,
      channelType: channel.type,
      tenderId: tender.id,
      kind: event.kind,
      idempotencyKey: createHash('sha256').update(key).digest('hex'),
    });
    const log = { notification_id: alert.id, channel: channel.type, tender_id: tender.id };
    if (!alert.taken) {
      if (alert.status !== 'sending') return ok(undefined);
      // The process stopped while sending: nobody knows whether it went out, so an admin decides.
      const error = 'stopped while sending; the alert may have arrived';
      await repo.finish(alert.id, 'dead', error);
      metrics.dead.inc(label);
      return err(JobError.permanent(`${channel.type}: ${error}`));
    }

    if (attempt > 1) metrics.retries.inc(label);
    const sent = await plugin.send(channel.address, this.message(channel, tender, event));
    if (sent.outcome === 'sent') {
      await repo.finish(alert.id, 'sent');
      metrics.sent.inc({ ...label, outcome: 'sent' });
      const since = event.kind === 'new' ? tender.openedAt : event.change.at;
      metrics.delay.observe(label, (this.now().getTime() - since.getTime()) / 1000);
      logger.info('alert sent', log);
      return ok(undefined);
    }
    metrics.sent.inc({ ...label, outcome: 'failed' });
    const dead = sent.outcome === 'permanent_error' || attempt >= MAX_ATTEMPTS;
    await repo.finish(alert.id, dead ? 'dead' : 'retrying', sent.error);
    if (dead) metrics.dead.inc(label);
    logger.warn('alert failed', { ...log, outcome: sent.outcome, error: sent.error });
    const text = `${channel.type}: ${sent.error}`;
    return err(
      sent.outcome === 'permanent_error' ? JobError.permanent(text) : JobError.retryable(text),
    );
  }

  private message(channel: UserChannel, tender: TenderView, event: AlertEvent): AlertMessage {
    const { webUrl, apiUrl, linkSecret, matcher } = this.deps;
    const feedbackUrl = (relevant: boolean) =>
      `${webUrl}/f/${matcher.feedbackToken({
        userId: channel.userId,
        tenderId: tender.id,
        relevant,
        channel: channel.type,
      })}`;
    const unsubscribe = signUnsubscribeToken(channel.id, linkSecret);
    return {
      title: tender.title,
      department: tender.department,
      value: tender.value,
      closingAt: tender.closingAt,
      reasons: event.kind === 'new' ? event.reasons : [],
      change: event.kind === 'new' ? null : event.change.change,
      tenderUrl: `${webUrl}/tenders/${tender.id}`,
      relevantUrl: feedbackUrl(true),
      notRelevantUrl: feedbackUrl(false),
      unsubscribeUrl: `${webUrl}/u/${unsubscribe}`,
      oneClickUrl: `${apiUrl}/api/v1/u/${unsubscribe}`,
    };
  }

  async readUnsubscribeLink(
    token: string,
  ): Promise<Result<{ channel: UserChannel; maskedAddress: string }, AppError>> {
    const id = verifyUnsubscribeToken(token, this.deps.linkSecret);
    const channel = id === undefined ? undefined : await this.deps.accounts.findChannel(id);
    if (!channel) return err(new AppError('UNSUBSCRIBE_LINK_INVALID'));
    return ok({ channel, maskedAddress: maskAddress(channel.address) });
  }

  async unsubscribe(
    token: string,
    scope: 'channel' | 'all',
    via: 'link' | 'list_header',
  ): Promise<Result<UserChannel, AppError>> {
    const link = await this.readUnsubscribeLink(token);
    if (link.isErr()) return err(link.error);
    const { channel } = link.value;
    const stopped = await this.deps.accounts.unsubscribeChannel(channel.id, via);
    if (stopped.isErr()) return stopped;
    if (scope === 'all') {
      const others = await this.deps.accounts.listChannels(channel.userId);
      if (others.isErr()) return err(others.error);
      for (const other of others.value.filter(({ enabled }) => enabled)) {
        await this.deps.accounts.unsubscribeChannel(other.id, via);
      }
    }
    return stopped;
  }

  /** Public service for the admin page. */
  async alertStats(): Promise<{ sent24h: number; failureRate24h: number }> {
    const { sent, failed } = await this.deps.repo.statsSince(
      new Date(this.now().getTime() - DAY_MS),
    );
    const all = sent + failed;
    return { sent24h: sent, failureRate24h: all === 0 ? 0 : failed / all };
  }
}
