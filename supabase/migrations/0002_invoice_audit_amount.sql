-- Adds amount + currency to invoice_audits so the YELLOW "amount > 300% of
-- historical average" rule can be computed across a vendor's prior invoices
-- without parsing the raw_payload JSONB (which is platform-specific).
-- Append-only invariant is unchanged: these columns are written once at insert.

ALTER TABLE invoice_audits
  ADD COLUMN IF NOT EXISTS amount   NUMERIC(14,2),
  ADD COLUMN IF NOT EXISTS currency CHAR(3);

-- Speeds up the per-vendor historical average lookup.
CREATE INDEX IF NOT EXISTS invoice_audits_tenant_vendor_idx
  ON invoice_audits (tenant_id, vendor_id);
