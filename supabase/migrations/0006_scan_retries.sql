-- Tracks how many times the historical "aha-moment" scan has been retried for an
-- integration, so a flaky Fortnox connection doesn't loop forever. Additive and
-- idempotent (IF NOT EXISTS) — safe to re-run.

ALTER TABLE platform_integrations
  ADD COLUMN IF NOT EXISTS scan_retry_count INT NOT NULL DEFAULT 0;
