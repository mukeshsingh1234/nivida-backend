-- 008: tenders, their versions, documents, sources and status history (architecture.md, Main Tables).
CREATE TYPE opportunity_type AS ENUM ('tender', 'grant', 'auction', 'rfp');
CREATE TYPE tender_status AS ENUM (
  'received', 'open', 'amended', 'closed', 'cancelled', 'awarded', 'failed'
);
CREATE TYPE protection_status AS ENUM (
  'readable', 'protected', 'password_supplied', 'login_required', 'failed'
);

CREATE TABLE tenders (
  id              BIGINT           GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source_id       BIGINT           NOT NULL REFERENCES sources (id), -- where it was first found
  external_id     VARCHAR(120)     NOT NULL,
  type            opportunity_type NOT NULL DEFAULT 'tender',
  fingerprint     CHAR(64)         NOT NULL,
  title           TEXT             NOT NULL,
  organisation    TEXT             NOT NULL,
  state           VARCHAR(60),     -- state code, for example UK
  district        VARCHAR(60),
  value_inr       NUMERIC(16, 2),
  emd_inr         NUMERIC(16, 2),
  published_at    TIMESTAMPTZ,
  closing_at      TIMESTAMPTZ,
  status          tender_status    NOT NULL DEFAULT 'received',
  current_version INT              NOT NULL DEFAULT 1,
  created_at      TIMESTAMPTZ      NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ      NOT NULL DEFAULT now(),
  UNIQUE (source_id, external_id)
);

CREATE INDEX tenders_status_closing_idx ON tenders (status, closing_at);
CREATE INDEX tenders_state_idx ON tenders (state);
CREATE INDEX tenders_fingerprint_idx ON tenders (fingerprint);

-- Every portal a tender is on. The first row is the one it was found on.
CREATE TABLE tender_sources (
  source_id     BIGINT       NOT NULL REFERENCES sources (id),
  external_id   VARCHAR(120) NOT NULL,
  tender_id     BIGINT       NOT NULL REFERENCES tenders (id) ON DELETE CASCADE,
  url           TEXT,
  first_seen_at TIMESTAMPTZ  NOT NULL,
  last_seen_at  TIMESTAMPTZ  NOT NULL, -- collected_at of the newest job applied
  PRIMARY KEY (source_id, external_id)
);

CREATE INDEX tender_sources_tender_idx ON tender_sources (tender_id);

CREATE TABLE tender_versions (
  id             BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tender_id      BIGINT      NOT NULL REFERENCES tenders (id) ON DELETE CASCADE,
  version_no     INT         NOT NULL,
  changes_json   JSONB,      -- null for version 1
  ai_change_note TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tender_id, version_no)
);

CREATE TABLE tender_documents (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  version_id        BIGINT NOT NULL REFERENCES tender_versions (id) ON DELETE CASCADE,
  url               TEXT   NOT NULL,
  storage_path      TEXT,
  sha256            CHAR(64),
  size_bytes        BIGINT,
  protection_status protection_status, -- null until the file is downloaded
  extracted_text    TEXT,
  UNIQUE (version_id, url)
);

CREATE INDEX tender_documents_sha256_idx ON tender_documents (sha256);

CREATE TABLE tender_status_history (
  id          BIGINT        GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tender_id   BIGINT        NOT NULL REFERENCES tenders (id) ON DELETE CASCADE,
  from_status tender_status,
  to_status   tender_status NOT NULL,
  event       VARCHAR(40)   NOT NULL,
  changed_at  TIMESTAMPTZ   NOT NULL DEFAULT now()
);

CREATE INDEX tender_status_history_tender_idx ON tender_status_history (tender_id, changed_at);
