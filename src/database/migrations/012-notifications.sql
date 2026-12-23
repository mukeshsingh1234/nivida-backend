-- 012: every alert that was sent or tried (architecture.md, Main Tables; notifier.md).
CREATE TYPE notification_kind AS ENUM ('new', 'amendment');
CREATE TYPE notification_status AS ENUM ('sending', 'sent', 'delivered', 'retrying', 'dead');

CREATE TABLE notifications (
  id              BIGINT              GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id         BIGINT              NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  -- Kept when the user removes the channel: the alert was sent all the same.
  channel_id      BIGINT              REFERENCES alert_channels (id) ON DELETE SET NULL,
  channel_type    channel_type        NOT NULL,
  tender_id       BIGINT              NOT NULL REFERENCES tenders (id) ON DELETE CASCADE,
  kind            notification_kind   NOT NULL,
  status          notification_status NOT NULL DEFAULT 'sending',
  attempts        INT                 NOT NULL DEFAULT 1,
  last_error      TEXT,
  -- SHA-256 of user, tender, channel type and event: one alert is never sent twice.
  idempotency_key CHAR(64)            NOT NULL UNIQUE,
  sent_at         TIMESTAMPTZ,
  created_at      TIMESTAMPTZ         NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ         NOT NULL DEFAULT now()
);

CREATE INDEX notifications_updated_idx ON notifications (updated_at);
