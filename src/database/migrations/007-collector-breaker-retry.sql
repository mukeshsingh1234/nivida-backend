-- 007: the circuit breaker's test run (collector.md, Circuit Breaker). Set only while the breaker
-- has paused the source: the time of the next test run. Null for a source an admin paused.
ALTER TABLE sources ADD COLUMN breaker_retry_at TIMESTAMPTZ;
