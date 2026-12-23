-- 010: matcher tables (architecture.md, Main Tables; matcher.md).
-- The embedding columns come with the embedding stage: their size depends on the model chosen.
CREATE TABLE business_profiles (
  id              BIGINT             GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id         BIGINT             NOT NULL UNIQUE REFERENCES users (id) ON DELETE CASCADE,
  description     TEXT               NOT NULL,
  states          TEXT[]             NOT NULL,
  min_value       NUMERIC(16, 2),
  max_value       NUMERIC(16, 2),
  types           opportunity_type[] NOT NULL,
  match_threshold REAL               NOT NULL DEFAULT 0.45,
  -- Work terms of the tenders the user marked relevant and not relevant, with their counts.
  feedback_stats  JSONB              NOT NULL DEFAULT '{"answers":0,"liked":{},"disliked":{}}',
  created_at      TIMESTAMPTZ        NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ        NOT NULL DEFAULT now(),
  CHECK (min_value <= max_value)
);

CREATE TABLE matches (
  id         BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id    BIGINT      NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  tender_id  BIGINT      NOT NULL REFERENCES tenders (id) ON DELETE CASCADE,
  score      REAL        NOT NULL CHECK (score >= 0 AND score <= 1),
  reasons    TEXT[]      NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, tender_id)
);

CREATE INDEX matches_user_score_idx ON matches (user_id, score DESC);

CREATE TYPE feedback_signal AS ENUM ('relevant', 'not_relevant', 'saved');
CREATE TYPE feedback_reason AS ENUM ('wrong_area', 'wrong_work', 'too_big', 'too_small', 'other');
CREATE TYPE feedback_channel AS ENUM ('web', 'email', 'whatsapp');

CREATE TABLE feedback (
  id         BIGINT           GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id    BIGINT           NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  tender_id  BIGINT           NOT NULL REFERENCES tenders (id) ON DELETE CASCADE,
  signal     feedback_signal  NOT NULL,
  reason     feedback_reason,
  channel    feedback_channel NOT NULL,
  created_at TIMESTAMPTZ      NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ      NOT NULL DEFAULT now(),
  UNIQUE (user_id, tender_id, signal),
  CHECK (reason IS NULL OR signal = 'not_relevant')
);

-- One answer per user and tender: relevant or not relevant, never both.
CREATE UNIQUE INDEX feedback_answer_idx ON feedback (user_id, tender_id) WHERE signal <> 'saved';
CREATE INDEX feedback_answers_time_idx ON feedback (updated_at) WHERE signal <> 'saved';
