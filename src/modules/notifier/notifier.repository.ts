import type { Db } from '../../database/db';
import type { ChannelType } from './channels/alert-channel';

export type NotificationStatus = 'sending' | 'sent' | 'delivered' | 'retrying' | 'dead';
export type NewNotification = {
  userId: number;
  channelId: number;
  channelType: ChannelType;
  tenderId: number;
  kind: 'new' | 'amendment';
  idempotencyKey: string;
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

  async finish(
    id: number,
    status: Exclude<NotificationStatus, 'sending'>,
    error?: string,
  ): Promise<void> {
    await this.db.query(
      `UPDATE notifications
       SET status = $2::notification_status, last_error = $3, updated_at = now(),
           sent_at = CASE WHEN $2::notification_status = 'sent' THEN now() ELSE sent_at END
       WHERE id = $1`,
      [id, status, error ?? null],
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
