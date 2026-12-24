import { randomInt } from 'node:crypto';

import bcrypt from 'bcryptjs';

import { withTransaction } from '../../database/db';
import type { Db } from '../../database/db';
import type { Mailer } from '../../shared/email/mailer';
import {
  AppError,
  ConflictError,
  NotFoundError,
  UnauthenticatedError,
  ValidationError,
} from '../../shared/utils/errors';
import { logger } from '../../shared/utils/logger';
import { err, ok } from '../../shared/utils/result';
import type { Result } from '../../shared/utils/result';
import { signSessionToken } from '../../shared/utils/session-token';
import type { AccountsMetrics } from './accounts.metrics';
import type { AccountsRepository } from './accounts.repository';
import type { AddChannelInput, UpdateChannelInput, UpdateMeInput } from './accounts.schemas';
import type { AlertChannel, UnsubscribeVia, User } from './accounts.types';

/** A code is valid for 10 minutes (api-contracts.md, expires_in = 600). */
export const OTP_TTL_SECONDS = 600;
/** 5 wrong codes in a row lock the email for 15 minutes. */
export const OTP_MAX_FAILURES = 5;
export const OTP_LOCK_MS = 15 * 60_000;

export type AccountsServiceDeps = {
  db: Db;
  repo: AccountsRepository;
  mailer: Mailer;
  metrics: AccountsMetrics;
  jwtSecret: string;
  /** bcrypt cost for OTP hashes. Lower only in tests. */
  otpHashRounds?: number;
  now?: () => Date;
  /** Makes the 6-digit code. Replaced in tests to know the code. */
  generateCode?: () => string;
};

export type { AlertChannel, UnsubscribeVia, User } from './accounts.types';

export type LoginResult = { user: User; isNew: boolean; token: string };

/** What happened inside the verify transaction. A wrong code commits its new count. */
type VerifyOutcome =
  { kind: 'wrong'; locked: boolean } | { kind: 'login'; user: User; created: boolean };

/** Shown when a channel that was never verified is turned on (api-contracts.md, Alert channels). */
export const VERIFY_CHANNEL_FIRST_MESSAGE = 'Verify this channel before turning alerts on.';

/** Until a WhatsApp provider is set up, no code can be sent there. */
export const WHATSAPP_NOT_READY_MESSAGE = 'WhatsApp alerts are not available yet. Choose email.';

const sixDigits = (): string => String(randomInt(0, 1_000_000)).padStart(6, '0');

export class AccountsService {
  private readonly now: () => Date;
  private readonly generateCode: () => string;
  private readonly rounds: number;

  constructor(private readonly deps: AccountsServiceDeps) {
    this.now = deps.now ?? (() => new Date());
    this.generateCode = deps.generateCode ?? sixDigits;
    this.rounds = deps.otpHashRounds ?? 10;
  }

  /**
   * Sends a new code to the email. Answers the same way whether the email has an account,
   * so nobody can find out who uses Nivida. A locked email gets no new code until the lock ends.
   */
  async requestOtp(email: string): Promise<Result<{ expiresIn: number }, AppError>> {
    const existing = await this.deps.repo.findOtp(email);
    if (existing?.lockedUntil && existing.lockedUntil > this.now()) {
      return ok({ expiresIn: OTP_TTL_SECONDS });
    }
    const code = this.generateCode();
    const codeHash = await bcrypt.hash(code, this.rounds);
    const expiresAt = new Date(this.now().getTime() + OTP_TTL_SECONDS * 1000);
    await this.deps.repo.saveOtp(email, codeHash, expiresAt);
    await this.deps.mailer.send({
      to: email,
      subject: 'Your Nivida sign-in code',
      text:
        `Your Nivida sign-in code is ${code}.\n\n` +
        'It expires in 10 minutes. If you did not ask for it, you can ignore this email.',
    });
    this.deps.metrics.otpRequests.inc({ outcome: 'sent' });
    logger.info('otp sent');
    return ok({ expiresIn: OTP_TTL_SECONDS });
  }

  /** Checks the code; on success creates the user on first login and returns a session JWT. */
  async verifyOtp(email: string, code: string): Promise<Result<LoginResult, AppError>> {
    const result = await withTransaction<VerifyOutcome, AppError>(this.deps.db, async (tx) => {
      const otp = await this.deps.repo.findOtpForUpdate(tx, email);
      if (!otp) return err(new AppError('OTP_INVALID'));

      const now = this.now();
      if (otp.lockedUntil && otp.lockedUntil > now) return err(new AppError('OTP_LOCKED'));
      // An expired lock starts a fresh count.
      const failures = otp.lockedUntil ? 0 : otp.failedAttempts;

      if (otp.expiresAt <= now) return err(new AppError('OTP_INVALID'));

      if (!(await bcrypt.compare(code, otp.codeHash))) {
        const failed = failures + 1;
        const locked = failed >= OTP_MAX_FAILURES;
        await this.deps.repo.setOtpFailures(
          tx,
          email,
          locked ? 0 : failed,
          locked ? new Date(now.getTime() + OTP_LOCK_MS) : null,
        );
        // Ok so the transaction commits the new count; the error is returned below.
        return ok({ kind: 'wrong' as const, locked });
      }

      await this.deps.repo.deleteOtp(tx, email);
      const { user, created } = await this.deps.repo.findOrCreateUser(tx, email);
      return ok({ kind: 'login' as const, user, created });
    });

    if (result.isErr()) {
      const outcome = result.error.code === 'OTP_LOCKED' ? 'locked' : 'invalid';
      this.deps.metrics.logins.inc({ outcome });
      return err(result.error);
    }
    const value = result.value;
    if (value.kind === 'wrong') {
      this.deps.metrics.logins.inc({ outcome: value.locked ? 'locked' : 'invalid' });
      return err(new AppError(value.locked ? 'OTP_LOCKED' : 'OTP_INVALID'));
    }
    this.deps.metrics.logins.inc({ outcome: 'success' });
    logger.info('user signed in', { user_id: value.user.id, is_new: value.created });
    const token = signSessionToken(
      { id: value.user.id, role: value.user.role },
      this.deps.jwtSecret,
    );
    return ok({ user: value.user, isNew: value.created, token });
  }

  /** A deleted account with a still-valid token counts as signed out. */
  async getMe(userId: number): Promise<Result<User, AppError>> {
    const user = await this.deps.repo.findUserById(userId);
    return user ? ok(user) : err(new UnauthenticatedError());
  }

  async updateMe(userId: number, input: UpdateMeInput): Promise<Result<User, AppError>> {
    const fields: { name?: string | null; phone?: string | null } = {};
    if (input.name !== undefined) fields.name = input.name;
    if (input.phone !== undefined) fields.phone = input.phone;
    const updated = await this.deps.repo.updateUser(userId, fields);
    if (updated === 'phone_taken') return err(new ConflictError('PHONE_TAKEN'));
    return updated ? ok(updated) : err(new UnauthenticatedError());
  }

  /** Public service for the notifier: any channel, because its signed link is the permission. */
  findChannel(channelId: number): Promise<AlertChannel | undefined> {
    return this.deps.repo.findChannel(channelId);
  }

  /** Public service for the admin page. */
  countUsers(): Promise<number> {
    return this.deps.repo.countUsers();
  }

  /** The user's alert channels, with unsubscribed_at / unsubscribed_via (null while on). */
  async listChannels(userId: number): Promise<Result<AlertChannel[], AppError>> {
    return ok(await this.deps.repo.listChannels(userId));
  }

  /**
   * POST /me/channels: saves the channel and sends a 6-digit code to it. Adding an unverified
   * channel again sends a new code, also to a corrected address.
   */
  async addChannel(
    userId: number,
    { type, address }: AddChannelInput,
  ): Promise<Result<AlertChannel, AppError>> {
    if (type === 'whatsapp') {
      return err(new ValidationError([{ field: 'type', message: WHATSAPP_NOT_READY_MESSAGE }]));
    }
    const code = this.generateCode();
    const codeHash = await bcrypt.hash(code, this.rounds);
    const expiresAt = new Date(this.now().getTime() + OTP_TTL_SECONDS * 1000);
    const channel = await this.deps.repo.addChannel(userId, type, address, codeHash, expiresAt);
    if (!channel) return err(new ConflictError('CHANNEL_EXISTS'));
    await this.deps.mailer.send({
      to: address,
      subject: 'Confirm this email for Nivida alerts',
      text:
        `Your code is ${code}.\n\n` +
        'Enter it in Nivida to get tender alerts on this email. It expires in 10 minutes. ' +
        'If you did not ask for it, you can ignore this email.',
    });
    logger.info('channel added', { channel_id: channel.id, channel: type });
    return ok(channel);
  }

  /** After 5 wrong tries the code stops working and the user needs a new one. */
  async verifyChannel(
    userId: number,
    channelId: number,
    code: string,
  ): Promise<Result<AlertChannel, AppError>> {
    const { repo } = this.deps;
    const channel = await repo.findUserChannel(userId, channelId);
    if (!channel) return err(new NotFoundError());
    if (channel.verified) return ok(channel);
    const result = await withTransaction<AlertChannel | undefined, AppError>(
      this.deps.db,
      async (tx) => {
        const stored = await repo.findChannelCode(tx, channelId);
        if (
          !stored ||
          stored.expiresAt <= this.now() ||
          stored.failedAttempts >= OTP_MAX_FAILURES
        ) {
          return ok(undefined);
        }
        if (await bcrypt.compare(code, stored.codeHash)) {
          return ok(await repo.verifyChannel(tx, channelId));
        }
        // Ok so the transaction commits the new count.
        await repo.countWrongCode(tx, channelId);
        return ok(undefined);
      },
    );
    if (result.isErr()) return err(result.error);
    if (!result.value) return err(new AppError('CHANNEL_CODE_INVALID'));
    logger.info('channel verified', { channel_id: channelId, channel: channel.type });
    return ok(result.value);
  }

  async removeChannel(userId: number, channelId: number): Promise<Result<void, AppError>> {
    const removed = await this.deps.repo.deleteChannel(userId, channelId);
    return removed ? ok(undefined) : err(new NotFoundError());
  }

  /** PATCH /me/channels/{id}. Another user's channel is NOT_FOUND. */
  async updateChannel(
    userId: number,
    channelId: number,
    { enabled, timing }: UpdateChannelInput,
  ): Promise<Result<AlertChannel, AppError>> {
    if (enabled !== undefined) {
      const switched = await this.setChannelEnabled(userId, channelId, enabled);
      if (switched.isErr() || timing === undefined) return switched;
    }
    const channel = await this.deps.repo.findUserChannel(userId, channelId);
    if (!channel) return err(new NotFoundError());
    if (timing === undefined || timing === channel.timing) return ok(channel);
    const updated = await this.deps.repo.setTiming(channelId, timing);
    if (!updated) return err(new NotFoundError());
    logger.info('alert timing changed', { channel_id: channelId, timing });
    return ok(updated);
  }

  /**
   * Off = unsubscribe with via 'settings'; on = clear the unsubscribe
   * state. Only a verified channel can be turned on. Another user's channel is NOT_FOUND.
   */
  async setChannelEnabled(
    userId: number,
    channelId: number,
    enabled: boolean,
  ): Promise<Result<AlertChannel, AppError>> {
    const channel = await this.deps.repo.findUserChannel(userId, channelId);
    if (!channel) return err(new NotFoundError());

    if (!enabled) {
      const result = await this.unsubscribeChannel(channel.id, 'settings');
      // The channel can only be gone here if it was deleted in between.
      return result.mapErr(() => new NotFoundError());
    }

    if (channel.enabled) return ok(channel);
    const updated = channel.verified ? await this.deps.repo.enableChannel(channel.id) : undefined;
    if (!updated) {
      return err(
        new ValidationError([{ field: 'enabled', message: VERIFY_CHANNEL_FIRST_MESSAGE }]),
      );
    }
    logger.info('channel enabled', { channel_id: channel.id, channel: channel.type });
    return ok(updated);
  }

  /**
   * Stops alerts on one channel: enabled = false, unsubscribed_at and unsubscribed_via recorded.
   * Every way of unsubscribing (link, List-Unsubscribe header, WhatsApp STOP, spam complaint,
   * Settings) goes through here. Idempotent: a second call keeps the first time and via.
   * An unknown channel returns UNSUBSCRIBE_LINK_INVALID.
   */
  async unsubscribeChannel(
    channelId: number,
    via: UnsubscribeVia,
  ): Promise<Result<AlertChannel, AppError>> {
    const at = this.now();
    const channel = await this.deps.repo.unsubscribeChannel(channelId, via, at);
    if (!channel) return err(new AppError('UNSUBSCRIBE_LINK_INVALID'));
    // A second call keeps the first time, and is not counted again.
    if (channel.unsubscribedAt?.getTime() === at.getTime()) {
      this.deps.metrics.unsubscribes.inc({ channel: channel.type, via });
    }
    logger.info('channel unsubscribed', { channel_id: channel.id, channel: channel.type, via });
    return ok(channel);
  }
}
