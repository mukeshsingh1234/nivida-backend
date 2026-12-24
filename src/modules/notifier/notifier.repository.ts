import type { Db, DbClient } from '../../database/db';
import type { ChannelType } from './channels/alert-channel';

export type NotificationStatus = 'waiting' | 'sending' | 'sent' | 'delivered' | 'retrying' | 'dead';
export type NewNotification = {
  userId: number;
  channelId: number;
  channelType: ChannelType;
  tenderId: number;
  kind: 'new' | 'amendment';
  idempotencyKey: string;
};

/** What the digest needs to know about an alert that waits. */
export type HeldNotification = NewNotification & { reasons: string[]; version: number | null };
export type DigestItem = {
  id: number;
  tenderId: number;
  kind: NewNotification['kind'];
  reasons: string[];
  version: number | null;
  status: NotificationStatus;
};

/** notifications. Only this file has notifier SQL. */
export class NotifierRepository {
  constructor(private readonly db: Db) {}

  /**
   * Takes the alert for sending. `taken` is false when it was sent already, or when an earlier run
   * stopped in the middle of sending it.
   */
  async take(
    alert: NewNotification,
  ): Promise<{ id: number; taken: boolean; status: NotificationStatus }> {
    const inserted = await this.db.query<{ id: string }>(
      `INSERT INTO notifications (user_id, channel_id, channel_type, tender_id, kind, idempotency_key)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (idempotency_key) DO UPDATE
       SET status = 'sending', attempts = notifications.attempts + 1,
           channel_id = excluded.channel_id, updated_at = now()
       WHERE notifications.status IN ('retrying', 'dead')
       RETURNING id`,
      [
        alert.userId,
        alert.channelId,
        alert.channelType,
        alert.tenderId,
        alert.kind,
        alert.idempotencyKey,
      ],
    );
    if (inserted.rows[0]) {
      return { id: Number(inserted.rows[0].id), taken: true, status: 'sending' };
    }
    const { rows } = await this.db.query<{ id: string; status: NotificationStatus }>(
      'SELECT id, status FROM notifications WHERE idempotency_key = $1',
      [alert.idempotencyKey],
    );
    return { id: Number(rows[0]!.id), taken: false, status: rows[0]!.status };
  }

  /**
   * Keeps the alert for the next digest. One that failed on its own before the user chose the
   * digest goes into it too; one that was sent is left alone.
   */
  async hold(alert: HeldNotification): Promise<void> {
    await this.db.query(
      `INSERT INTO notifications
         (user_id, channel_id, channel_type, tender_id, kind, idempotency_key, reasons, version_no,
          status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'waiting')
       ON CONFLICT (idempotency_key) DO UPDATE
       SET status = 'waiting', channel_id = excluded.channel_id, reasons = excluded.reasons,
           version_no = excluded.version_no, updated_at = now()
       WHERE notifications.status IN ('retrying', 'dead') AND notifications.digest_on IS NULL`,
      [
        alert.userId,
        alert.channelId,
        alert.channelType,
        alert.tenderId,
        alert.kind,
        alert.idempotencyKey,
        alert.reasons,
        alert.version,
      ],
    );
  }

  /** Puts everything that waited until dueAt in the digest of that day. Returns the channels. */
  async assignDigests(tx: DbClient, dueAt: Date, day: string): Promise<number[]> {
    // The user removed the channel: nobody is waiting for these.
    await tx.query(`DELETE FROM notifications WHERE status = 'waiting' AND channel_id IS NULL`);
    const { rows } = await tx.query<{ channel_id: string }>(
      `WITH due AS (
         UPDATE notifications SET digest_on = $2
         WHERE status = 'waiting' AND digest_on IS NULL AND updated_at < $1
         RETURNING channel_id
       )
       SELECT DISTINCT channel_id FROM due ORDER BY channel_id`,
      [dueAt, day],
    );
    return rows.map((row) => Number(row.channel_id));
  }

  /** What is not sent yet of one digest. */
  async listDigest(channelId: number, day: string): Promise<DigestItem[]> {
    const { rows } = await this.db.query<{
      id: string;
      tender_id: string;
      kind: DigestItem['kind'];
      reasons: string[];
      version_no: number | null;
      status: NotificationStatus;
    }>(
      `SELECT id, tender_id, kind, reasons, version_no, status FROM notifications
       WHERE channel_id = $1 AND digest_on = $2 AND status NOT IN ('sent', 'delivered')
       ORDER BY id`,
      [channelId, day],
    );
    return rows.map((row) => ({
      id: Number(row.id),
      tenderId: Number(row.tender_id),
      kind: row.kind,
      reasons: row.reasons,
      version: row.version_no,
      status: row.status,
    }));
  }

  async startDigest(ids: number[]): Promise<void> {
    await this.db.query(
      `UPDATE notifications
       SET attempts = attempts + CASE WHEN status = 'waiting' THEN 0 ELSE 1 END,
           status = 'sending', updated_at = now()
       WHERE id = ANY($1::bigint[])`,
      [ids],
    );
  }

  /** For alerts that were never sent and no longer will be. */
  async drop(ids: number[]): Promise<void> {
    await this.db.query('DELETE FROM notifications WHERE id = ANY($1::bigint[])', [ids]);
  }

  async finish(ids: number[], status: 'sent' | 'retrying' | 'dead', error?: string): Promise<void> {
    await this.db.query(
      `UPDATE notifications
       SET status = $2::notification_status, last_error = $3, updated_at = now(),
           sent_at = CASE WHEN $2::notification_status = 'sent' THEN now() ELSE sent_at END
       WHERE id = ANY($1::bigint[])`,
      [ids, status, error ?? null],
    );
  }

  /** For GET /admin/metrics. */
  async statsSince(since: Date): Promise<{ sent: number; failed: number }> {
    const { rows } = await this.db.query<{ sent: string; failed: string }>(
      `SELECT count(*) FILTER (WHERE status IN ('sent', 'delivered')) AS sent,
              count(*) FILTER (WHERE status IN ('retrying', 'dead')) AS failed
       FROM notifications WHERE updated_at >= $1`,
      [since],
    );
    return { sent: Number(rows[0]!.sent), failed: Number(rows[0]!.failed) };
  }
}
