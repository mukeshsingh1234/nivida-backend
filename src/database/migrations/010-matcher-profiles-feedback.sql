-- 010: business profiles and feedback of the matcher, and codes for new alert channels.
-- The vector columns of business_profiles come with the embedding stage (matcher.md, Phase 1).
CREATE TABLE business_profiles (
  id          BIGINT             GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id     BIGINT             NOT NULL UNIQUE REFERENCES users (id) ON DELETE CASCADE,
  description TEXT               NOT NULL,
  states      TEXT[]             NOT NULL,
  min_value   NUMERIC(16, 2),
  max_value   NUMERIC(16, 2),
  types       opportunity_type[] NOT NULL,
  created_at  TIMESTAMPTZ        NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ        NOT NULL DEFAULT now(),
  CHECK (min_value <= max_value)
);

CREATE TYPE feedback_signal AS ENUM ('relevant', 'not_relevant', 'saved');
CREATE TYPE feedback_reason AS ENUM ('wrong_area', 'wrong_work', 'too_big', 'too_small', 'other');

CREATE TABLE feedback (
  id         BIGINT          GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id    BIGINT          NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  tender_id  BIGINT          NOT NULL REFERENCES tenders (id) ON DELETE CASCADE,
  signal     feedback_signal NOT NULL,
  reason     feedback_reason,
  created_at TIMESTAMPTZ     NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ     NOT NULL DEFAULT now(),
  UNIQUE (user_id, tender_id, signal)
);

-- relevant and not_relevant are one answer: the latest wins.
CREATE UNIQUE INDEX feedback_answer_idx ON feedback (user_id, tender_id) WHERE signal <> 'saved';

-- The code sent to a new channel (bcrypt hash only); cleared once it is verified.
ALTER TABLE alert_channels
  ADD COLUMN code_hash TEXT,
  ADD COLUMN code_expires_at TIMESTAMPTZ,
  ADD COLUMN code_failures INT NOT NULL DEFAULT 0;
