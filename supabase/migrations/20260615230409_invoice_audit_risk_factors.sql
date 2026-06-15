-- Structured deterministic-rule output on each audit. risk_factors is an array of
-- { code, severity, description } objects (e.g. NEW_BANKGIRO_DETECTED,
-- SUSPECTED_DUPLICATE) recording exactly which rules fired and why. Nullable; rows
-- written before this column simply have no factors recorded.
ALTER TABLE invoice_audits
  ADD COLUMN IF NOT EXISTS risk_factors JSONB;
