-- 004: alert channels with unsubscribe state (architecture.md Section 10, accounts.md, notifier.md Unsubscribe).
CREATE TYPE channel_type AS ENUM ('email', 'whatsapp');

-- How a channel was turned off. Matches the via label of nivida_unsubscribes_total.
CREATE TYPE unsubscribe_via AS ENUM ('link', 'list_header', 'whatsapp_stop', 'spam_complaint', 'settings');

CREATE TABLE alert_channels (
  id               BIGINT          GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id          BIGINT          NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  type             channel_type    NOT NULL,
  address          VARCHAR(254)    NOT NULL, -- email address or E.164 phone number
  verified         BOOLEAN         NOT NULL DEFAULT false,
  enabled          BOOLEAN         NOT NULL DEFAULT false, -- true only after verification
  unsubscribed_at  TIMESTAMPTZ,              -- set when the channel is turned off, cleared when turned on
  unsubscribed_via unsubscribe_via,
  created_at       TIMESTAMPTZ     NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ     NOT NULL DEFAULT now(),
  UNIQUE (user_id, type),
  -- Both unsubscribe columns are set together or not at all.
  CHECK ((unsubscribed_at IS NULL) = (unsubscribed_via IS NULL)),
  -- A channel cannot send alerts before it is verified.
  CHECK (verified OR NOT enabled)
);
