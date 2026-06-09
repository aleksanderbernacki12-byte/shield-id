-- Links a Stripe subscription/customer to a tenant's integration. Stored at
-- checkout.session.completed so later Stripe events (subscription.deleted,
-- invoice.payment_failed) — which carry only the Stripe subscription id, not our
-- tenant_id — can be resolved back to the right integration to pause it.
-- Additive and idempotent (IF NOT EXISTS) — safe to re-run.

ALTER TABLE platform_integrations
  ADD COLUMN IF NOT EXISTS stripe_subscription_id TEXT,
  ADD COLUMN IF NOT EXISTS stripe_customer_id     TEXT;

-- Reverse lookup: find the integration to pause by Stripe subscription id.
CREATE INDEX IF NOT EXISTS platform_integrations_stripe_subscription_idx
  ON platform_integrations (stripe_subscription_id);
