-- 006: change detection (collector.md, Change Detection). One hash per tender row per source.
CREATE TABLE source_row_hashes (
  source_id     BIGINT       NOT NULL REFERENCES sources (id) ON DELETE CASCADE,
  external_id   VARCHAR(120) NOT NULL,
  row_hash      CHAR(64)     NOT NULL, -- SHA-256 hex of the cleaned row
  first_seen_at TIMESTAMPTZ  NOT NULL,
  last_seen_at  TIMESTAMPTZ  NOT NULL,
  PRIMARY KEY (source_id, external_id)
);

-- For purging rows of tenders the portal no longer lists.
CREATE INDEX source_row_hashes_last_seen_idx ON source_row_hashes (last_seen_at);
