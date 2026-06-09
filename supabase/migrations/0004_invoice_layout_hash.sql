-- Moves the structural layout fingerprint onto invoice_audits, the append-only
-- record of every analyzed invoice. This gives invoice-level precision for
-- Template Abuse detection: "was THIS layout on an invoice that was BLOCKED?"
-- and "is THIS layout already tied to a different vendor?" — answerable directly
-- from the audit trail instead of inferring it via per-vendor fingerprints.
-- Append-only invariant unchanged: written once when the audit row is inserted.

ALTER TABLE invoice_audits
  ADD COLUMN IF NOT EXISTS layout_hash TEXT;

-- Template-abuse lookup: filter by tenant + layout, inspect vendor_id / status.
CREATE INDEX IF NOT EXISTS invoice_audits_tenant_layout_status_idx
  ON invoice_audits (tenant_id, layout_hash, status);
