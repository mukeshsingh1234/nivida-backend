-- 002: queue_jobs, the table behind DbQueue (backend-lld.md Section 4.4).
-- One row per job per consumer group. A row with consumer_group NULL was published while no
-- group was subscribed to its topic; DbQueue.start() hands it to the groups that exist then.

CREATE TYPE queue_job_status AS ENUM ('pending', 'running', 'done', 'dead');

CREATE TABLE queue_jobs (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  topic          VARCHAR(100)     NOT NULL,
  consumer_group VARCHAR(100),
  payload        JSONB            NOT NULL,
  status         queue_job_status NOT NULL DEFAULT 'pending',
  attempts       INT              NOT NULL DEFAULT 0,
  next_run_at    TIMESTAMPTZ      NOT NULL DEFAULT now(),
  locked_at      TIMESTAMPTZ,
  -- New value on every claim; a run may only finish the job while the token is still its own.
  lock_token     UUID,
  last_error     TEXT,
  created_at     TIMESTAMPTZ      NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ      NOT NULL DEFAULT now()
);

-- Dispatcher: due pending jobs, oldest first. Also feeds nivida_queue_jobs_pending.
CREATE INDEX queue_jobs_pending_idx ON queue_jobs (next_run_at, id) WHERE status = 'pending';
-- Lease check: running jobs whose process died.
CREATE INDEX queue_jobs_running_idx ON queue_jobs (locked_at) WHERE status = 'running';
-- Admin DLQ page (GET /admin/dlq?topic=...).
CREATE INDEX queue_jobs_dead_idx ON queue_jobs (topic, updated_at DESC) WHERE status = 'dead';
-- start(): jobs published before any group subscribed.
CREATE INDEX queue_jobs_unrouted_idx ON queue_jobs (topic) WHERE consumer_group IS NULL;
