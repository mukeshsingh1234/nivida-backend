import { createHash } from 'node:crypto';

import { withTransaction } from '../../database/db';
import type { Db } from '../../database/db';
import { MAX_ATTEMPTS } from '../../shared/queue/backoff';
import { JobError } from '../../shared/queue/queue';
import type { Job, Queue } from '../../shared/queue/queue';
import { AppError } from '../../shared/utils/errors';
import { logger } from '../../shared/utils/logger';
import { err, ok } from '../../shared/utils/result';
import type { Result } from '../../shared/utils/result';
import type { AccountsService, AlertChannel as UserChannel } from '../accounts';
import type { MatcherService } from '../matcher';
import type { ProcessorService, TenderVersionChange, TenderView } from '../processor';
import type {
  AlertChannel,
  SendResult,
  TenderMessage,
  UnsubscribeLinks,
} from './channels/alert-channel';
import { lastDigestTime, nextDigestTime } from './digest-time';
import type { NotifierMetrics } from './notifier.metrics';
import type { DigestItem, NotifierRepository } from './notifier.repository';
import { digestScheduledSchema, matchFoundSchema } from './notifier.schemas';
import { signUnsubscribeToken, verifyUnsubscribeToken } from './unsubscribe-token';

export type NotifierServiceDeps = {
  db: Db;
  queue: Pick<Queue, 'publish'>;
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
/** Gmail cuts long emails; the rest is on the dashboard. */
export const MAX_DIGEST_TENDERS = 25;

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
   * Handles match.found: one alert on every enabled channel of the user, or a place in the next
   * digest of a channel that is on daily. The queue repeats the job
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
    const name = event.kind === 'new' ? 'new' : `amendment:${event.version}`;
    const key = [channel.userId, tender.id, channel.type, name].join(':');
    const notification = {
      userId: channel.userId,
      channelId: channel.id,
      channelType: channel.type,
      tenderId: tender.id,
      kind: event.kind,
      idempotencyKey: createHash('sha256').update(key).digest('hex'),
    };
    if (channel.timing === 'daily' && this.isOpenAtNextDigest(tender)) {
      await repo.hold({
        ...notification,
        reasons: event.kind === 'new' ? event.reasons : [],
        version: event.kind === 'new' ? null : event.version,
      });
      return ok(undefined);
    }

    const alert = await repo.take(notification);
    if (!alert.taken) {
      return alert.status === 'sending' ? this.giveUp([alert.id], channel) : ok(undefined);
    }
    const message = {
      ...this.tenderMessage(channel, tender, event),
      ...this.unsubscribeLinks(channel),
    };
    const sent = await this.deliver([alert.id], channel, attempt, () =>
      plugin.send(channel.address, message),
    );
    if (sent.isOk()) {
      const since = event.kind === 'new' ? tender.openedAt : event.change.at;
      metrics.delay.observe(
        { channel: channel.type },
        (this.now().getTime() - since.getTime()) / 1000,
      );
    }
    return sent;
  }

  /** A tender that closes before the next digest cannot wait for it. */
  private isOpenAtNextDigest({ closingAt }: TenderView): boolean {
    return !closingAt || closingAt > nextDigestTime(this.now());
  }

  /** The process stopped while sending: nobody knows whether it went out, so an admin decides. */
  private async giveUp(ids: number[], { type }: UserChannel): Promise<Result<void, JobError>> {
    const error = 'stopped while sending; the alert may have arrived';
    await this.deps.repo.finish(ids, 'dead', error);
    this.deps.metrics.dead.inc({ channel: type });
    return err(JobError.permanent(`${type}: ${error}`));
  }

  /** Sends one message and saves the outcome for every alert in it. */
  private async deliver(
    ids: number[],
    channel: UserChannel,
    attempt: number,
    send: () => Promise<SendResult>,
  ): Promise<Result<void, JobError>> {
    const { repo, metrics } = this.deps;
    const label = { channel: channel.type };
    const log = { notification_ids: ids, channel: channel.type };
    if (attempt > 1) metrics.retries.inc(label);
    const sent = await send();
    if (sent.outcome === 'sent') {
      await repo.finish(ids, 'sent');
      metrics.sent.inc({ ...label, outcome: 'sent' });
      logger.info('alert sent', log);
      return ok(undefined);
    }
    metrics.sent.inc({ ...label, outcome: 'failed' });
    const dead = sent.outcome === 'permanent_error' || attempt >= MAX_ATTEMPTS;
    await repo.finish(ids, dead ? 'dead' : 'retrying', sent.error);
    if (dead) metrics.dead.inc(label);
    logger.warn('alert failed', { ...log, outcome: sent.outcome, error: sent.error });
    const text = `${channel.type}: ${sent.error}`;
    return err(
      sent.outcome === 'permanent_error' ? JobError.permanent(text) : JobError.retryable(text),
    );
  }

  /**
   * Makes the digests that are due: one job for each channel, in the transaction that puts the
   * waiting alerts in it. So a digest is made once, and also when the server was off at 8:00.
   */
  async startDigests(): Promise<number> {
    const { db, repo, queue } = this.deps;
    const dueAt = lastDigestTime(this.now());
    const day = dueAt.toISOString().slice(0, 10);
    const started = await withTransaction<number, never>(db, async (tx) => {
      const channels = await repo.assignDigests(tx, dueAt, day);
      for (const id of channels) {
        const payload = { correlation_id: `digest-${id}-${day}`, channel_id: id, day };
        await queue.publish('digest.scheduled', payload, tx);
      }
      return ok(channels.length);
    });
    const count = started.isOk() ? started.value : 0;
    if (count > 0) logger.info('daily digests started', { digests: count, day });
    return count;
  }

  /** Handles digest.scheduled: one message with every tender that waited on this channel. */
  async handleDigest(job: Pick<Job, 'payload' | 'attempt'>): Promise<Result<void, JobError>> {
    const parsed = digestScheduledSchema.safeParse(job.payload);
    if (!parsed.success) return err(JobError.permanent('digest.scheduled is not valid'));
    const { repo, accounts, channels, webUrl } = this.deps;
    const items = await repo.listDigest(parsed.data.channel_id, parsed.data.day);
    const channel = await accounts.findChannel(parsed.data.channel_id);
    if (items.length === 0 || !channel) return ok(undefined);
    const unfinished = items.filter(({ status }) => status === 'sending');
    if (unfinished.length > 0) {
      return this.giveUp(
        unfinished.map(({ id }) => id),
        channel,
      );
    }

    const plugin = channels.find(({ type }) => type === channel.type);
    const entries = channel.enabled && plugin ? await this.digestEntries(items) : [];
    const kept = new Set(entries.flatMap(({ ids }) => ids));
    await repo.drop(items.map(({ id }) => id).filter((id) => !kept.has(id)));
    if (!plugin || entries.length === 0) return ok(undefined);

    const digest = {
      tenders: entries
        .slice(0, MAX_DIGEST_TENDERS)
        .map(({ tender, event }) => this.tenderMessage(channel, tender, event)),
      more: Math.max(0, entries.length - MAX_DIGEST_TENDERS),
      dashboardUrl: `${webUrl}/dashboard`,
      ...this.unsubscribeLinks(channel),
    };
    await repo.startDigest([...kept]);
    return this.deliver([...kept], channel, job.attempt, () =>
      plugin.sendDigest(channel.address, digest),
    );
  }

  /** One entry a tender, the one that closes first on top. Tenders nobody can bid on are left out. */
  private async digestEntries(
    items: DigestItem[],
  ): Promise<{ ids: number[]; tender: TenderView; event: AlertEvent }[]> {
    const tenders = await this.deps.tenders.findTenders([
      ...new Set(items.map(({ tenderId }) => tenderId)),
    ]);
    const entries = [];
    for (const tender of tenders.filter((one) => this.canStillBid(one))) {
      const own = items.filter(({ tenderId }) => tenderId === tender.id);
      const event = await this.digestEvent(tender.id, own);
      if (event) entries.push({ ids: own.map(({ id }) => id), tender, event });
    }
    const closing = ({ tender }: { tender: TenderView }) => tender.closingAt?.getTime() ?? Infinity;
    return entries.sort((a, b) => (closing(a) < closing(b) ? -1 : 1));
  }

  /** A tender that is new to the user is shown as it is now; otherwise all its changes are named. */
  private async digestEvent(
    tenderId: number,
    items: DigestItem[],
  ): Promise<AlertEvent | undefined> {
    const added = items.find(({ kind }) => kind === 'new');
    if (added) return { kind: 'new', reasons: added.reasons };
    const changes: { version: number; change: TenderVersionChange }[] = [];
    for (const { version } of items) {
      const change = version && (await this.deps.tenders.findChange(tenderId, version));
      if (version && change) changes.push({ version, change });
    }
    const last = changes.at(-1);
    return (
      last && {
        kind: 'amendment',
        version: last.version,
        change: { ...last.change, change: changes.map(({ change }) => change.change).join('; ') },
      }
    );
  }

  private tenderMessage(
    channel: UserChannel,
    tender: TenderView,
    event: AlertEvent,
  ): TenderMessage {
    const { webUrl, matcher } = this.deps;
    const feedbackUrl = (relevant: boolean) =>
      `${webUrl}/f/${matcher.feedbackToken({
        userId: channel.userId,
        tenderId: tender.id,
        relevant,
        channel: channel.type,
      })}`;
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
    };
  }

  private unsubscribeLinks({ id }: UserChannel): UnsubscribeLinks {
    const { webUrl, apiUrl, linkSecret } = this.deps;
    const token = signUnsubscribeToken(id, linkSecret);
    return { unsubscribeUrl: `${webUrl}/u/${token}`, oneClickUrl: `${apiUrl}/api/v1/u/${token}` };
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
