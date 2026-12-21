-- 003: accounts module tables (architecture.md Section 10.1, backend-lld.md Appendix A.3).
CREATE EXTENSION IF NOT EXISTS citext;

CREATE TYPE user_role AS ENUM ('user', 'admin');

CREATE TABLE users (
  id         BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email      CITEXT      NOT NULL UNIQUE CHECK (char_length(email) <= 254),
  name       VARCHAR(100),
  phone      VARCHAR(15) UNIQUE,                 -- E.164, for example +919876543210
  role       user_role   NOT NULL DEFAULT 'user', -- admins are set by hand in SQL for now
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per email: the latest code (bcrypt hash only) and the wrong-code lock.
-- A new code replaces the old one but keeps failed_attempts and locked_until.
-- The row is deleted after a successful login.
CREATE TABLE otp_codes (
  email           CITEXT      PRIMARY KEY,
  code_hash       TEXT        NOT NULL,
  expires_at      TIMESTAMPTZ NOT NULL,
  failed_attempts INT         NOT NULL DEFAULT 0,
  locked_until    TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
