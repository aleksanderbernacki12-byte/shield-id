-- Hardening phase: side-effect durability + magic-link lookup performance.

-- §1 Resilient side effects: records when GREEN-excluded side effects (soft-lock,
-- comment, token, SMS) fully completed. NULL on a non-GREEN audit means a webhook
-- redelivery must re-drive them instead of short-circuiting on idempotency.
ALTER TABLE invoice_audits
  ADD COLUMN IF NOT EXISTS side_effects_applied_at TIMESTAMPTZ;

-- §3 Partial index: /verify looks invoices up by the HMAC token hash. Only RED/
-- YELLOW rows carry a token, so a partial index keeps it tiny and turns the lookup
-- from a sequential scan into an index probe as the audit log grows.
CREATE INDEX IF NOT EXISTS invoice_audits_magic_link_token_idx
  ON invoice_audits (magic_link_token)
  WHERE magic_link_token IS NOT NULL;
