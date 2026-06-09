-- Shield-ID initial schema
-- Append-only tables (vendors, vendor_bank_accounts, invoice_audits) must never be deleted from.
-- All FKs on audit-bearing tables use ON DELETE RESTRICT to prevent silent data loss.
-- Idempotency for invoice_audits is enforced at DB level via UNIQUE (tenant_id, external_invoice_id).

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ─── tenants ────────────────────────────────────────────────────────────────
CREATE TABLE tenants (
  id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  name            TEXT        NOT NULL,
  org_number      TEXT        NOT NULL,
  country_code    CHAR(2)     NOT NULL DEFAULT 'SE',
  admin_phone     TEXT        NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (org_number, country_code)
);

ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;

-- ─── platform_integrations ──────────────────────────────────────────────────
CREATE TABLE platform_integrations (
  id                UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  platform          TEXT        NOT NULL,
  access_token      TEXT,
  refresh_token     TEXT,
  token_expires_at  TIMESTAMPTZ,
  webhook_secret    TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, platform)
);

ALTER TABLE platform_integrations ENABLE ROW LEVEL SECURITY;

-- ─── vendors (append-only) ──────────────────────────────────────────────────
CREATE TABLE vendors (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  external_vendor_id  TEXT        NOT NULL,
  name                TEXT        NOT NULL,
  org_number          TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, external_vendor_id)
);

ALTER TABLE vendors ENABLE ROW LEVEL SECURITY;

-- ─── vendor_bank_accounts (append-only) ─────────────────────────────────────
CREATE TABLE vendor_bank_accounts (
  id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  vendor_id       UUID        NOT NULL REFERENCES vendors(id) ON DELETE RESTRICT,
  tenant_id       UUID        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  account_type    TEXT        NOT NULL,
  account_number  TEXT        NOT NULL,
  trust_level     TEXT        NOT NULL DEFAULT 'trusted'
                              CHECK (trust_level IN ('trusted', 'suspicious')),
  use_count       INT         NOT NULL DEFAULT 1,
  first_seen_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (vendor_id, account_type, account_number)
);

ALTER TABLE vendor_bank_accounts ENABLE ROW LEVEL SECURITY;

-- ─── vendor_pdf_fingerprints ─────────────────────────────────────────────────
CREATE TABLE vendor_pdf_fingerprints (
  id            UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  vendor_id     UUID        NOT NULL REFERENCES vendors(id) ON DELETE RESTRICT,
  tenant_id     UUID        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  creator       TEXT,
  producer      TEXT,
  use_count     INT         NOT NULL DEFAULT 1,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (vendor_id, creator, producer)
);

ALTER TABLE vendor_pdf_fingerprints ENABLE ROW LEVEL SECURITY;

-- ─── invoice_audits (append-only) ───────────────────────────────────────────
-- UNIQUE (tenant_id, external_invoice_id) enforces race-safe idempotency at DB level.
CREATE TABLE invoice_audits (
  id                    UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  vendor_id             UUID        REFERENCES vendors(id) ON DELETE RESTRICT,
  external_invoice_id   TEXT        NOT NULL,
  risk_level            TEXT        NOT NULL CHECK (risk_level IN ('GREEN', 'YELLOW', 'RED')),
  ai_risk_score         NUMERIC(4,2),
  ai_reasoning          TEXT,
  status                TEXT        NOT NULL DEFAULT 'pending'
                                    CHECK (status IN ('pending', 'approved', 'blocked')),
  magic_link_token      TEXT,
  magic_link_expires_at TIMESTAMPTZ,
  magic_link_used_at    TIMESTAMPTZ,
  raw_payload           JSONB,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, external_invoice_id)
);

ALTER TABLE invoice_audits ENABLE ROW LEVEL SECURITY;
