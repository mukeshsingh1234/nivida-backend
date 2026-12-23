-- 011: verification code of a new alert channel (accounts.md, Alert channels).
-- Only the bcrypt hash is stored. All three are cleared once the channel is verified.
ALTER TABLE alert_channels
  ADD COLUMN code_hash            TEXT,
  ADD COLUMN code_expires_at      TIMESTAMPTZ,
  ADD COLUMN code_failed_attempts INT NOT NULL DEFAULT 0;
