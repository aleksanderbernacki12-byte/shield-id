-- Fortnox background scanning engine: historical-sync job control + a per-invoice
-- sync ledger for strict idempotency and change-detection.
--
-- Both tables are MUTABLE operational state (not append-only audit data), so they
-- carry an `updated_at` the app maintains. FKs to tenants are ON DELETE RESTRICT
-- (consistent with the audit-bearing tables — never cascade-wipe a tenant). RLS is
-- enabled (also auto-enabled by the rls_auto_enable event trigger); there are no
-- policies — the service-role backend filters tenant_id explicitly in every query.

-- ── fortnox_sync_jobs ──────────────────────────────────────────────────────────
-- One row drives a tenant's historical sync. Progress (current_page) is checkpointed
-- after every page so a crashed/restarted run resumes instead of restarting.
CREATE TABLE IF NOT EXISTS fortnox_sync_jobs (
  id            UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  status        TEXT        NOT NULL DEFAULT 'pending'
                            CHECK (status IN ('pending', 'processing', 'completed', 'failed')),
  current_page  INT         NOT NULL DEFAULT 0,
  total_pages   INT,
  error_message TEXT,
  started_at    TIMESTAMPTZ,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE fortnox_sync_jobs ENABLE ROW LEVEL SECURITY;

-- At most one active (pending/processing) sync per tenant: makes enqueue idempotent
-- and resume unambiguous. Completed/failed rows are exempt (NULL-partial), leaving a
-- per-tenant history of past runs.
CREATE UNIQUE INDEX IF NOT EXISTS fortnox_sync_jobs_active_uq
  ON fortnox_sync_jobs (tenant_id)
  WHERE status IN ('pending', 'processing');

-- Cron pickup of resumable work (pending, or processing rows that went stale).
CREATE INDEX IF NOT EXISTS fortnox_sync_jobs_status_updated_idx
  ON fortnox_sync_jobs (status, updated_at);

-- ── fortnox_invoices ───────────────────────────────────────────────────────────
-- Sync ledger: one row per Fortnox supplier invoice we've seen. invoice_hash is a
-- digest of the invoice's critical fields; an unchanged hash means "skip, already
-- analyzed", a changed hash means "re-analyze". analysis_status mirrors the GREEN/
-- not-GREEN outcome (clean vs flagged); 'pending' until first analyzed.
CREATE TABLE IF NOT EXISTS fortnox_invoices (
  id                   UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            UUID        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  fortnox_given_number TEXT        NOT NULL,
  fortnox_updated_at   TIMESTAMPTZ,
  invoice_hash         TEXT        NOT NULL,
  analysis_status      TEXT        NOT NULL DEFAULT 'pending'
                                   CHECK (analysis_status IN ('pending', 'clean', 'flagged')),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, fortnox_given_number)
);

ALTER TABLE fortnox_invoices ENABLE ROW LEVEL SECURITY;

-- Per-tenant poll watermark: MAX(fortnox_updated_at) drives the LastModified poll in
-- the sync-check cron, so it only re-fetches genuinely newer invoices.
CREATE INDEX IF NOT EXISTS fortnox_invoices_tenant_updated_idx
  ON fortnox_invoices (tenant_id, fortnox_updated_at);
