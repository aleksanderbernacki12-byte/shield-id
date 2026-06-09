-- Subscription state for the PLG trial flow, attached to each platform
-- integration (Fortnox is per-company). A 14-day no-card trial starts at connect
-- time; the historical scan then assigns a tier and (re)sets the trial end.
-- Day 15-16 is a grace period; day 17+ pauses webhook processing (paused-state).
-- Columns are additive and idempotent (IF NOT EXISTS) — safe to re-run.

ALTER TABLE platform_integrations
  ADD COLUMN IF NOT EXISTS subscription_status   TEXT        NOT NULL DEFAULT 'trial',
  ADD COLUMN IF NOT EXISTS trial_started_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ADD COLUMN IF NOT EXISTS trial_ends_at         TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '14 days'),
  ADD COLUMN IF NOT EXISTS assigned_tier         TEXT,
  ADD COLUMN IF NOT EXISTS detected_vendor_count INTEGER     NOT NULL DEFAULT 0;

-- Allowed values via CHECK constraints, added guarded so the migration re-runs
-- cleanly. assigned_tier stays NULL until the historical scan completes.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'platform_integrations_subscription_status_chk'
  ) THEN
    ALTER TABLE platform_integrations
      ADD CONSTRAINT platform_integrations_subscription_status_chk
      CHECK (subscription_status IN ('trial', 'grace', 'paused', 'subscribed'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'platform_integrations_assigned_tier_chk'
  ) THEN
    ALTER TABLE platform_integrations
      ADD CONSTRAINT platform_integrations_assigned_tier_chk
      CHECK (assigned_tier IN ('core', 'professional', 'enterprise'));
  END IF;
END $$;

-- Day 17+ sweep reads (subscription_status, trial_ends_at) to pause expired trials.
CREATE INDEX IF NOT EXISTS platform_integrations_subscription_idx
  ON platform_integrations (subscription_status, trial_ends_at);
