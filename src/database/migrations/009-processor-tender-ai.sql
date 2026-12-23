-- 009: what the AI read from a tender (architecture.md, AI Extraction Model).
-- The embedding column comes with the embedding stage: its size depends on the model chosen.
CREATE TABLE tender_ai (
  tender_id      BIGINT       PRIMARY KEY REFERENCES tenders (id) ON DELETE CASCADE,
  summary        TEXT,
  fields_json    JSONB        NOT NULL,
  schema_version INT          NOT NULL,
  model          VARCHAR(100) NOT NULL,
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT now()
);
