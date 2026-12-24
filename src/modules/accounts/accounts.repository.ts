import type { Db, DbClient } from '../../database/db';
import type { UserRole } from '../../types/session';
import type { AlertChannel, AlertTiming, OtpRecord, UnsubscribeVia, User } from './accounts.types';

type Executor = Db | DbClient;

type UserRow = {
  id: string;
  email: string;
  name: string | null;
  phone: string | null;
  role: UserRole;
  created_at: Date;
};

type ChannelRow = {
  id: string;
  user_id: string;
  type: AlertChannel['type'];
  address: string;
  verified: boolean;
  enabled: boolean;
  timing: AlertTiming;
  unsubscribed_at: Date | null;
  unsubscribed_via: UnsubscribeVia | null;
};

const USER_COLUMNS = 'id, email, name, phone, role, created_at';
const CHANNEL_COLUMNS =
  'id, user_id, type, address, verified, enabled, timing, unsubscribed_at, unsubscribed_via';
const UNIQUE_VIOLATION = '23505';

function toUser(row: UserRow): User {
  return {
    id: Number(row.id),
    email: row.email,
    name: row.name,
    phone: row.phone,
    role: row.role,
    createdAt: row.created_at,
  };
}

function toChannel(row: ChannelRow): AlertChannel {
  return {
    id: Number(row.id),
    userId: Number(row.user_id),
    type: row.type,
    address: row.address,
    verified: row.verified,
    enabled: row.enabled,
    timing: row.timing,
    unsubscribedAt: row.unsubscribed_at,
    unsubscribedVia: row.unsubscribed_via,
  };
}

function isUniqueViolation(error: unknown, constraint: string): boolean {
  const pgError = error as { code?: string; constraint?: string };
  return pgError.code === UNIQUE_VIOLATION && pgError.constraint === constraint;
}

/** users, otp_codes and alert_channels. Only this file has accounts SQL. */
export class AccountsRepository {
  constructor(private readonly db: Db) {}

  findOtp(email: string): Promise<OtpRecord | undefined> {
    return this.selectOtp(this.db, email, '');
  }

  /** Locks the row until the transaction ends, so two verifications of one email queue up. */
  findOtpForUpdate(tx: DbClient, email: string): Promise<OtpRecord | undefined> {
    return this.selectOtp(tx, email, 'FOR UPDATE');
  }

  private async selectOtp(
    executor: Executor,
    email: string,
    lock: '' | 'FOR UPDATE',
  ): Promise<OtpRecord | undefined> {
    const { rows } = await executor.query<{
      email: string;
      code_hash: string;
      expires_at: Date;
      failed_attempts: number;
      locked_until: Date | null;
    }>(
      `SELECT email, code_hash, expires_at, failed_attempts, locked_until
       FROM otp_codes WHERE email = $1 ${lock}`,
      [email],
    );
    const row = rows[0];
    if (!row) return undefined;
    return {
      email: row.email,
      codeHash: row.code_hash,
      expiresAt: row.expires_at,
      failedAttempts: row.failed_attempts,
      lockedUntil: row.locked_until,
    };
  }

  /** Stores a new code. Keeps the wrong-code count and lock of an earlier code. */
  async saveOtp(email: string, codeHash: string, expiresAt: Date): Promise<void> {
    await this.db.query(
      `INSERT INTO otp_codes (email, code_hash, expires_at) VALUES ($1, $2, $3)
       ON CONFLICT (email) DO UPDATE
       SET code_hash = EXCLUDED.code_hash, expires_at = EXCLUDED.expires_at, created_at = now()`,
      [email, codeHash, expiresAt],
    );
  }

  async setOtpFailures(
    tx: DbClient,
    email: string,
    failedAttempts: number,
    lockedUntil: Date | null,
  ): Promise<void> {
    await tx.query(
      'UPDATE otp_codes SET failed_attempts = $2, locked_until = $3 WHERE email = $1',
      [email, failedAttempts, lockedUntil],
    );
  }

  async deleteOtp(tx: DbClient, email: string): Promise<void> {
    await tx.query('DELETE FROM otp_codes WHERE email = $1', [email]);
  }

  /** The user with this email, created if it does not exist yet. */
  async findOrCreateUser(tx: DbClient, email: string): Promise<{ user: User; created: boolean }> {
    const inserted = await tx.query<UserRow>(
      `INSERT INTO users (email) VALUES ($1) ON CONFLICT (email) DO NOTHING
       RETURNING ${USER_COLUMNS}`,
      [email],
    );
    const created = inserted.rows[0];
    if (created) return { user: toUser(created), created: true };
    const existing = await tx.query<UserRow>(`SELECT ${USER_COLUMNS} FROM users WHERE email = $1`, [
      email,
    ]);
    const row = existing.rows[0];
    if (!row) throw new Error('user vanished between insert and select');
    return { user: toUser(row), created: false };
  }

  async findUserById(id: number): Promise<User | undefined> {
    const { rows } = await this.db.query<UserRow>(
      `SELECT ${USER_COLUMNS} FROM users WHERE id = $1`,
      [id],
    );
    return rows[0] ? toUser(rows[0]) : undefined;
  }

  /**
   * Sets the given fields (undefined = keep, null = clear).
   * Returns 'phone_taken' when another user already has the phone number.
   */
  async updateUser(
    id: number,
    fields: { name?: string | null; phone?: string | null },
  ): Promise<User | undefined | 'phone_taken'> {
    try {
      const { rows } = await this.db.query<UserRow>(
        `UPDATE users
         SET name  = CASE WHEN $2 THEN $3 ELSE name END,
             phone = CASE WHEN $4 THEN $5 ELSE phone END,
             updated_at = now()
         WHERE id = $1
         RETURNING ${USER_COLUMNS}`,
        [
          id,
          fields.name !== undefined,
          fields.name ?? null,
          fields.phone !== undefined,
          fields.phone ?? null,
        ],
      );
      return rows[0] ? toUser(rows[0]) : undefined;
    } catch (error) {
      if (isUniqueViolation(error, 'users_phone_key')) return 'phone_taken';
      throw error;
    }
  }

  async listChannels(userId: number): Promise<AlertChannel[]> {
    const { rows } = await this.db.query<ChannelRow>(
      `SELECT ${CHANNEL_COLUMNS} FROM alert_channels WHERE user_id = $1 ORDER BY id`,
      [userId],
    );
    return rows.map(toChannel);
  }

  async findChannel(channelId: number): Promise<AlertChannel | undefined> {
    const { rows } = await this.db.query<ChannelRow>(
      `SELECT ${CHANNEL_COLUMNS} FROM alert_channels WHERE id = $1`,
      [channelId],
    );
    return rows[0] ? toChannel(rows[0]) : undefined;
  }

  async countUsers(): Promise<number> {
    const { rows } = await this.db.query<{ n: string }>('SELECT count(*) AS n FROM users');
    return Number(rows[0]!.n);
  }

  /** The channel only if it belongs to the user, so nobody can reach another user's channel. */
  async findUserChannel(userId: number, channelId: number): Promise<AlertChannel | undefined> {
    const { rows } = await this.db.query<ChannelRow>(
      `SELECT ${CHANNEL_COLUMNS} FROM alert_channels WHERE id = $1 AND user_id = $2`,
      [channelId, userId],
    );
    return rows[0] ? toChannel(rows[0]) : undefined;
  }

  /**
   * Adds an unverified channel with its code. An unverified channel of the same type is replaced,
   * which is also how a user gets a new code. Undefined when a verified one exists.
   */
  async addChannel(
    userId: number,
    type: AlertChannel['type'],
    address: string,
    codeHash: string,
    codeExpiresAt: Date,
  ): Promise<AlertChannel | undefined> {
    const { rows } = await this.db.query<ChannelRow>(
      `INSERT INTO alert_channels (user_id, type, address, code_hash, code_expires_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id, type) DO UPDATE
       SET address = excluded.address, code_hash = excluded.code_hash,
           code_expires_at = excluded.code_expires_at, code_failed_attempts = 0, updated_at = now()
       WHERE NOT alert_channels.verified
       RETURNING ${CHANNEL_COLUMNS}`,
      [userId, type, address, codeHash, codeExpiresAt],
    );
    return rows[0] ? toChannel(rows[0]) : undefined;
  }

  /** The code of an unverified channel, locked until the transaction ends. */
  async findChannelCode(
    tx: DbClient,
    channelId: number,
  ): Promise<{ codeHash: string; expiresAt: Date; failedAttempts: number } | undefined> {
    const { rows } = await tx.query<{
      code_hash: string;
      code_expires_at: Date;
      code_failed_attempts: number;
    }>(
      `SELECT code_hash, code_expires_at, code_failed_attempts FROM alert_channels
       WHERE id = $1 AND code_hash IS NOT NULL FOR UPDATE`,
      [channelId],
    );
    const row = rows[0];
    return row
      ? {
          codeHash: row.code_hash,
          expiresAt: row.code_expires_at,
          failedAttempts: row.code_failed_attempts,
        }
      : undefined;
  }

  async countWrongCode(tx: DbClient, channelId: number): Promise<void> {
    await tx.query(
      'UPDATE alert_channels SET code_failed_attempts = code_failed_attempts + 1 WHERE id = $1',
      [channelId],
    );
  }

  /** Verified channels start turned on. */
  async verifyChannel(tx: DbClient, channelId: number): Promise<AlertChannel | undefined> {
    const { rows } = await tx.query<ChannelRow>(
      `UPDATE alert_channels
       SET verified = true, enabled = true, unsubscribed_at = NULL, unsubscribed_via = NULL,
           code_hash = NULL, code_expires_at = NULL, code_failed_attempts = 0, updated_at = now()
       WHERE id = $1
       RETURNING ${CHANNEL_COLUMNS}`,
      [channelId],
    );
    return rows[0] ? toChannel(rows[0]) : undefined;
  }

  async deleteChannel(userId: number, channelId: number): Promise<boolean> {
    const { rowCount } = await this.db.query(
      'DELETE FROM alert_channels WHERE id = $1 AND user_id = $2',
      [channelId, userId],
    );
    return (rowCount ?? 0) > 0;
  }

  /**
   * Turns the channel off. Idempotent: a channel that is already unsubscribed keeps its first
   * unsubscribed_at and unsubscribed_via. Returns undefined for an unknown channel.
   */
  async unsubscribeChannel(
    channelId: number,
    via: UnsubscribeVia,
    at: Date,
  ): Promise<AlertChannel | undefined> {
    const { rows } = await this.db.query<ChannelRow>(
      `UPDATE alert_channels
       SET enabled = false,
           unsubscribed_at  = COALESCE(unsubscribed_at, $3),
           unsubscribed_via = COALESCE(unsubscribed_via, $2),
           updated_at = now()
       WHERE id = $1
       RETURNING ${CHANNEL_COLUMNS}`,
      [channelId, via, at],
    );
    return rows[0] ? toChannel(rows[0]) : undefined;
  }

  async setTiming(channelId: number, timing: AlertTiming): Promise<AlertChannel | undefined> {
    const { rows } = await this.db.query<ChannelRow>(
      `UPDATE alert_channels SET timing = $2, updated_at = now() WHERE id = $1
       RETURNING ${CHANNEL_COLUMNS}`,
      [channelId, timing],
    );
    return rows[0] ? toChannel(rows[0]) : undefined;
  }

  /** Turns a verified channel on again and clears the unsubscribe state. */
  async enableChannel(channelId: number): Promise<AlertChannel | undefined> {
    const { rows } = await this.db.query<ChannelRow>(
      `UPDATE alert_channels
       SET enabled = true, unsubscribed_at = NULL, unsubscribed_via = NULL, updated_at = now()
       WHERE id = $1 AND verified
       RETURNING ${CHANNEL_COLUMNS}`,
      [channelId],
    );
    return rows[0] ? toChannel(rows[0]) : undefined;
  }
}
