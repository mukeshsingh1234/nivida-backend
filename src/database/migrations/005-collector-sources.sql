-- 005: collector source registry and run history (architecture.md Main Tables, collector.md).
CREATE TYPE source_type AS ENUM ('website', 'api_json', 'rss', 'browser');

-- Run status shown to admins and in nivida_collector_runs_total.
CREATE TYPE run_status AS ENUM ('ok', 'failed', 'blocked', 'layout_changed');

-- What the response classifier saw (collector.md, Handling Bot Detection).
CREATE TYPE response_status AS ENUM (
  'ok', 'rate_limited', 'js_required', 'blocked', 'captcha', 'layout_changed', 'error'
);

CREATE TABLE sources (
  id                   BIGINT       GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name                 VARCHAR(120) NOT NULL UNIQUE,
  type                 source_type  NOT NULL,
  base_url             VARCHAR(500) NOT NULL,
  config_json          JSONB        NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(config_json) = 'object'),
  schedule             VARCHAR(50)  NOT NULL, -- 5-field cron, UTC
  active               BOOLEAN      NOT NULL DEFAULT true,
  next_run_at          TIMESTAMPTZ,           -- null while paused
  running_since        TIMESTAMPTZ,           -- set while a run is going
  consecutive_failures INT          NOT NULL DEFAULT 0,
  created_at           TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ  NOT NULL DEFAULT now()
);

-- The scheduler looks for active sources that are due.
CREATE INDEX sources_due_idx ON sources (next_run_at) WHERE active;

-- One row per finished run; the one retry is counted in the same row.
CREATE TABLE collection_runs (
  id          BIGINT          GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source_id   BIGINT          NOT NULL REFERENCES sources (id) ON DELETE CASCADE,
  started_at  TIMESTAMPTZ     NOT NULL,
  finished_at TIMESTAMPTZ     NOT NULL,
  status      run_status      NOT NULL,
  detail      response_status,
  retried     BOOLEAN         NOT NULL DEFAULT false,
  found_count INT             NOT NULL DEFAULT 0,
  new_count   INT             NOT NULL DEFAULT 0,
  http_status INT,
  error       TEXT
);

CREATE INDEX collection_runs_source_started_idx ON collection_runs (source_id, started_at);
