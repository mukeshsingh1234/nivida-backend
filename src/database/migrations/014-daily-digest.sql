-- 014: alerts at once or in one email a day (notifier.md, Daily digest).
CREATE TYPE alert_timing AS ENUM ('instant', 'daily');
ALTER TABLE alert_channels ADD COLUMN timing alert_timing NOT NULL DEFAULT 'instant';

-- waiting: kept for the next digest.
ALTER TYPE notification_status ADD VALUE 'waiting' BEFORE 'sending';
ALTER TABLE notifications
  ADD COLUMN reasons    TEXT[] NOT NULL DEFAULT '{}', -- why the tender fits, for the digest
  ADD COLUMN version_no INT,                          -- the version of an amendment, for the digest
  ADD COLUMN digest_on  DATE;                         -- the digest it is in; null while none was made

CREATE INDEX notifications_status_idx ON notifications (status, updated_at);
CREATE INDEX notifications_digest_idx ON notifications (channel_id, digest_on)
  WHERE digest_on IS NOT NULL;
