-- 013: answers of the AI, so the same question is not paid for twice (processor.md, How the AI is used).
CREATE TABLE ai_answers (
  -- SHA-256 of everything the answer depends on: model, instructions, prompt and answer schema.
  request_hash CHAR(64)     PRIMARY KEY,
  model        VARCHAR(100) NOT NULL, -- the model that answered
  answer       TEXT         NOT NULL, -- JSON as text: JSONB refuses \u0000, which an answer can hold
  created_at   TIMESTAMPTZ  NOT NULL DEFAULT now()
);
