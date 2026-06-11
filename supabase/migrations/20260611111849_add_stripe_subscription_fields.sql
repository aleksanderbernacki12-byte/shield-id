-- Stripe subscription fields — completes the billing link on platform_integrations.
--
-- Analysis (migrations 0005 + 0007): the subscription model already lives on
-- platform_integrations, NOT tenants — a subscription is per platform
-- connection (Fortnox is per-company), and tenants stays a pure identity table.
-- Already present there:
--   subscription_status  (0005; CHECK trial/grace/paused/subscribed — the app's
--                         internal state machine. Stripe's vocabulary maps onto
--                         it in the webhook: invoice.paid → 'subscribed',
--                         subscription.deleted / payment_failed → 'paused'.)
--   assigned_tier        (0005; core/professional/enterprise — the "plan_tier"
--                         that governs how many vendors a tenant may have)
--   stripe_subscription_id, stripe_customer_id (0007; plain index only)
--
-- This migration adds what is missing:
--   1. current_period_end — paid-through timestamp from Stripe, set on
--      checkout.session.completed / invoice.paid for billing-aware sweeps.
--   2. Uniqueness for the Stripe ids: one Stripe customer/subscription must
--      never resolve to two integrations (the reverse lookup in the Stripe
--      webhook assumes a single match). Partial unique indexes — NULLs (rows
--      not yet linked to Stripe) are exempt.
--
-- No new table is created, so no new RLS policies are needed:
-- platform_integrations has RLS enabled since 0001 (service-role-only access;
-- the backend enforces tenant isolation explicitly in every query).
-- Additive and idempotent — safe to re-run.

ALTER TABLE platform_integrations
  ADD COLUMN IF NOT EXISTS current_period_end TIMESTAMPTZ;

-- Unique reverse lookups (replaces the plain 0007 index on subscription id).
CREATE UNIQUE INDEX IF NOT EXISTS platform_integrations_stripe_subscription_uq
  ON platform_integrations (stripe_subscription_id)
  WHERE stripe_subscription_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS platform_integrations_stripe_customer_uq
  ON platform_integrations (stripe_customer_id)
  WHERE stripe_customer_id IS NOT NULL;

-- The unique index covers the same lookups as the old non-unique one.
DROP INDEX IF EXISTS platform_integrations_stripe_subscription_idx;
