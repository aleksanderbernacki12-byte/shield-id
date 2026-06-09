-- Adds a structural layout fingerprint to vendor_pdf_fingerprints. layout_hash
-- is a SHA-256 over the invoice's static label scaffolding (variable amounts,
-- dates and numbers stripped) plus page count — so the same fake template
-- re-submitted under different vendor identities collides on this column even
-- when the Creator/Producer metadata is scrubbed or spoofed.
-- Append-only invariant unchanged: written when a fingerprint is first seen.

ALTER TABLE vendor_pdf_fingerprints
  ADD COLUMN IF NOT EXISTS layout_hash TEXT;

-- Cross-vendor template lookup: "which other vendors submitted this layout?"
CREATE INDEX IF NOT EXISTS vendor_pdf_fingerprints_layout_hash_idx
  ON vendor_pdf_fingerprints (layout_hash);
