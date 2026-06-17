/**
 * End-to-end simulation of the full business flow.
 *
 * All DB queries are mocked with in-memory state.
 * All external API calls (Fortnox, SMS, OpenAI) are mocked via USE_REAL_APIS=false.
 * The real Express app + adapter + risk engine + routes run without modification.
 *
 * Scenarios:
 *   1. GREEN  — known vendor, known bank account, normal amount
 *   2. YELLOW — amount spike (4× historical average)
 *   3. RED    — bank account changed (vendor has prior accounts, but this one is new)
 *   4. RED    — PDF metadata matches known fraud tool
 *   5. Idempotency — duplicate webhook returns cached audit, no re-processing
 *   6. Invalid signature — 401 Unauthorized
 *   7. Unknown tenant — 404
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import { createHmac } from "node:crypto";
import app from "../../src/app";
import type {
  FortnoxWebhookPayload,
  InvoiceAuditRow,
  PlatformIntegrationRow,
  SubscriptionStatus,
  TenantRow,
  VendorBankAccountRow,
  VendorRow,
} from "../../src/types";

// vi.hoisted runs before vi.mock factories, making these constants available there.
const { WEBHOOK_SECRET, MAGIC_SECRET } = vi.hoisted(() => ({
  WEBHOOK_SECRET: "integration-test-secret",
  MAGIC_SECRET: "integration-test-magic-secret",
}));

// ─── Stable test fixtures ─────────────────────────────────────────────────────
const TENANT: TenantRow = {
  id: "tenant-001",
  name: "Testvärld AB",
  org_number: "5566778800",
  country_code: "SE",
  admin_phone: "+46701234567",
  created_at: new Date().toISOString(),
};

const VENDOR: VendorRow = {
  id: "vendor-001",
  tenant_id: TENANT.id,
  external_vendor_id: "V-001",
  name: "Legit Leverantör AB",
  org_number: null,
  created_at: new Date().toISOString(),
};

const KNOWN_ACCOUNT: VendorBankAccountRow = {
  id: "acct-001",
  vendor_id: VENDOR.id,
  tenant_id: TENANT.id,
  account_type: "bankgiro",
  account_number: "1234567",
  trust_level: "trusted",
  use_count: 10,
  first_seen_at: new Date().toISOString(),
  last_seen_at: new Date().toISOString(),
};

// ─── Mock all DB queries ──────────────────────────────────────────────────────
vi.mock("../../src/db/queries", async () => {
  const { vi } = await import("vitest");

  const auditStore = new Map<string, InvoiceAuditRow>();
  let auditIdCounter = 1;

  return {
    findTenantByOrgNumber: vi.fn(async (orgNumber: string) =>
      orgNumber === TENANT.org_number ? TENANT : null,
    ),
    findIntegration: vi.fn(async () => null),
    findVendor: vi.fn(async () => VENDOR),
    upsertVendor: vi.fn(async () => ({ vendor: VENDOR, created: false })),
    bumpDetectedVendorCount: vi.fn(async () => {}),
    listBankAccounts: vi.fn(async () => [KNOWN_ACCOUNT]),
    listPdfFingerprints: vi.fn(async () => []),
    findLayoutHashHistory: vi.fn(async () => ({
      blockedBefore: false,
      reusedByOtherVendor: false,
    })),
    historicalAverageAmount: vi.fn(async () => 5000),
    findInvoiceAudit: vi.fn(async (tenantId: string, externalInvoiceId: string) => {
      const key = `${tenantId}:${externalInvoiceId}`;
      return auditStore.get(key) ?? null;
    }),
    // No prior invoices from the vendor → the deterministic duplicate check is a
    // no-op in these scenarios.
    findRecentInvoicesForVendor: vi.fn(async () => []),
    insertInvoiceAudit: vi.fn(async (input: {
      tenantId: string;
      externalInvoiceId: string;
      riskLevel: InvoiceAuditRow["risk_level"];
      aiRiskScore: number | null;
      aiReasoning: string | null;
      vendorId: string | null;
      amount: number | null;
      currency: string | null;
      layoutHash: string | null;
      rawPayload: unknown;
      riskFactors: InvoiceAuditRow["risk_factors"];
    }) => {
      const key = `${input.tenantId}:${input.externalInvoiceId}`;
      if (auditStore.has(key)) return { audit: null, duplicate: true };
      const audit: InvoiceAuditRow = {
        id: `audit-${auditIdCounter++}`,
        tenant_id: input.tenantId,
        vendor_id: input.vendorId,
        external_invoice_id: input.externalInvoiceId,
        risk_level: input.riskLevel,
        ai_risk_score: input.aiRiskScore,
        ai_reasoning: input.aiReasoning,
        status: "pending",
        magic_link_token: null,
        magic_link_expires_at: null,
        magic_link_used_at: null,
        amount: input.amount,
        currency: input.currency,
        layout_hash: input.layoutHash,
        raw_payload: input.rawPayload,
        risk_factors: input.riskFactors,
        created_at: new Date().toISOString(),
      };
      auditStore.set(key, audit);
      return { audit, duplicate: false };
    }),
    recordBankAccount: vi.fn(async () => {}),
    recordPdfFingerprint: vi.fn(async () => {}),
    setBankAccountTrust: vi.fn(async () => {}),
    updateInvoiceAuditStatus: vi.fn(async () => {}),
    setMagicLink: vi.fn(async () => {}),
    markSideEffectsApplied: vi.fn(async () => {}),
    findAuditByMagicLinkHash: vi.fn(async () => null),
    consumeMagicLink: vi.fn(async () => true),
  };
});

// ─── Mock config so webhook secret is predictable ────────────────────────────
vi.mock("../../src/lib/config", async () => {
  const { existsSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const envPath = resolve(process.cwd(), ".env");
  if (existsSync(envPath)) process.loadEnvFile(envPath);

  return {
    config: {
      nodeEnv: "test",
      port: 3000,
      baseUrl: "http://localhost:3000",
      useRealApis: false,
      requireWebhookSignature: true,
      supabase: { url: "http://localhost:54321", serviceRoleKey: "test", anonKey: "test" },
      openai: { apiKey: "", model: "gpt-4o" },
      twilio: { accountSid: "", authToken: "", fromNumber: "" },
      fortnox: {
        clientId: "",
        clientSecret: "",
        webhookSecret: WEBHOOK_SECRET,
        tokenUrl: "https://apps.fortnox.se/oauth-v1/token",
      },
      magicLinkSecret: MAGIC_SECRET,
    },
  };
});

// ─── Helpers ──────────────────────────────────────────────────────────────────
function signedWebhook(
  payload: FortnoxWebhookPayload,
  secret = WEBHOOK_SECRET,
): { body: Buffer; signature: string } {
  const body = Buffer.from(JSON.stringify(payload));
  const signature = createHmac("sha256", secret).update(body).digest("hex");
  return { body, signature };
}

function basePayload(overrides: Partial<FortnoxWebhookPayload["supplierInvoice"]> = {}): FortnoxWebhookPayload {
  return {
    tenantOrgNumber: TENANT.org_number,
    supplierInvoice: {
      GivenNumber: `INV-${Math.random().toString(36).slice(2, 8)}`,
      SupplierNumber: VENDOR.external_vendor_id,
      SupplierName: VENDOR.name,
      Total: 5000,
      Currency: "SEK",
      BG: "123-4567",
      ...overrides,
    },
  };
}

async function post(payload: FortnoxWebhookPayload, secret = WEBHOOK_SECRET) {
  const { body, signature } = signedWebhook(payload, secret);
  return request(app)
    .post("/webhooks/fortnox")
    .set("Content-Type", "application/octet-stream")
    .set("X-Request-Signature", signature)
    .send(body);
}

// ─── Tests ────────────────────────────────────────────────────────────────────
describe("Webhook business flow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("Scenario 1 — GREEN: known vendor + known bank account + normal amount", async () => {
    const { findInvoiceAudit, insertInvoiceAudit, recordBankAccount } = await import(
      "../../src/db/queries"
    );
    vi.mocked(findInvoiceAudit).mockResolvedValueOnce(null);

    const res = await post(basePayload({ Total: 5000, BG: "123-4567" }));

    expect(res.status).toBe(200);
    expect(res.body.riskLevel).toBe("GREEN");
    expect(res.body.cached).toBeFalsy();
    expect(insertInvoiceAudit).toHaveBeenCalledOnce();
    // GREEN: no soft-lock, no comment — bank account recorded as trusted
    expect(recordBankAccount).toHaveBeenCalledWith(
      expect.objectContaining({ trustLevel: "trusted" }),
    );
  });

  it("Scenario 2 — YELLOW: amount spike (4× historical average of 5 000 SEK)", async () => {
    const { findInvoiceAudit, insertInvoiceAudit } = await import("../../src/db/queries");
    vi.mocked(findInvoiceAudit).mockResolvedValueOnce(null);

    const res = await post(basePayload({ Total: 20001, BG: "123-4567" }));

    expect(res.status).toBe(200);
    expect(res.body.riskLevel).toBe("YELLOW");
    // YELLOW should not be a cached result
    expect(res.body.cached).toBeFalsy();
    expect(insertInvoiceAudit).toHaveBeenCalledWith(
      expect.objectContaining({ riskLevel: "YELLOW" }),
    );
  });

  it("Scenario 3 — RED: bank account changed (known vendor, unknown account)", async () => {
    const { findInvoiceAudit, insertInvoiceAudit, recordBankAccount } = await import(
      "../../src/db/queries"
    );
    vi.mocked(findInvoiceAudit).mockResolvedValueOnce(null);

    // Vendor has BG 123-4567 on record but invoice uses a different one
    const res = await post(basePayload({ Total: 5000, BG: "999-8888" }));

    expect(res.status).toBe(200);
    expect(res.body.riskLevel).toBe("RED");
    expect(insertInvoiceAudit).toHaveBeenCalledWith(
      expect.objectContaining({ riskLevel: "RED" }),
    );
    // Changed account flagged as suspicious in history
    expect(recordBankAccount).toHaveBeenCalledWith(
      expect.objectContaining({ trustLevel: "suspicious" }),
    );
  });

  it("Scenario 4 — RED: PDF metadata matches known fraud tool", async () => {
    const { findInvoiceAudit, insertInvoiceAudit } = await import("../../src/db/queries");
    vi.mocked(findInvoiceAudit).mockResolvedValueOnce(null);

    const res = await post(
      basePayload({ Total: 5000, BG: "123-4567", PdfCreator: "Canva 2.4.109" }),
    );

    expect(res.status).toBe(200);
    expect(res.body.riskLevel).toBe("RED");
    expect(insertInvoiceAudit).toHaveBeenCalledWith(
      expect.objectContaining({ riskLevel: "RED" }),
    );
  });

  it("Scenario 5 — Idempotency: duplicate webhook returns cached result, no re-processing", async () => {
    const { findInvoiceAudit, insertInvoiceAudit } = await import("../../src/db/queries");

    const existingAudit: InvoiceAuditRow = {
      id: "audit-existing",
      tenant_id: TENANT.id,
      vendor_id: VENDOR.id,
      external_invoice_id: "INV-DUP",
      risk_level: "GREEN",
      ai_risk_score: 0.1,
      ai_reasoning: "already processed",
      status: "pending",
      magic_link_token: null,
      magic_link_expires_at: null,
      magic_link_used_at: null,
      amount: 5000,
      currency: "SEK",
      layout_hash: null,
      raw_payload: {},
      created_at: new Date().toISOString(),
    };
    vi.mocked(findInvoiceAudit).mockResolvedValueOnce(existingAudit);

    const res = await post(basePayload({ GivenNumber: "INV-DUP", Total: 5000, BG: "123-4567" }));

    expect(res.status).toBe(200);
    expect(res.body.riskLevel).toBe("GREEN");
    expect(res.body.cached).toBe(true);
    // The AI must NOT have been called — insertInvoiceAudit should not be reached
    expect(insertInvoiceAudit).not.toHaveBeenCalled();
  });

  it("Scenario 6 — Invalid signature → 401", async () => {
    const res = await post(basePayload(), "wrong-secret");
    expect(res.status).toBe(401);
    expect(res.body.error).toBe("invalid signature");
  });

  it("Scenario 7 — Unknown tenant → 404", async () => {
    const { body, signature } = signedWebhook({
      tenantOrgNumber: "0000000000",
      supplierInvoice: {
        GivenNumber: "INV-X",
        SupplierNumber: "V-1",
        SupplierName: "Ghost AB",
        Total: 1000,
        BG: "111-2222",
      },
    });
    const res = await request(app)
      .post("/webhooks/fortnox")
      .set("Content-Type", "application/octet-stream")
      .set("X-Request-Signature", signature)
      .send(body);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("unknown tenant");
  });

  function integrationWith(status: SubscriptionStatus): PlatformIntegrationRow {
    return {
      id: "int-1",
      tenant_id: TENANT.id,
      platform: "fortnox",
      access_token: "token",
      refresh_token: "refresh",
      token_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      webhook_secret: null,
      subscription_status: status,
      trial_started_at: new Date().toISOString(),
      trial_ends_at: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString(),
      assigned_tier: "core",
      detected_vendor_count: 5,
      stripe_subscription_id: null,
      stripe_customer_id: null,
      current_period_end: null,
      created_at: new Date().toISOString(),
    };
  }

  it("Scenario 8 — Paused tenant: skipped, no audit, no side effects", async () => {
    const { findInvoiceAudit, findIntegration, insertInvoiceAudit } = await import(
      "../../src/db/queries"
    );
    vi.mocked(findInvoiceAudit).mockResolvedValueOnce(null);
    vi.mocked(findIntegration).mockResolvedValueOnce(integrationWith("paused"));

    const res = await post(basePayload({ Total: 5000, BG: "123-4567" }));

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "paused", processed: false });
    expect(insertInvoiceAudit).not.toHaveBeenCalled();
  });

  it("Scenario 9 — Grace tenant: processes normally", async () => {
    const { findInvoiceAudit, findIntegration, insertInvoiceAudit } = await import(
      "../../src/db/queries"
    );
    vi.mocked(findInvoiceAudit).mockResolvedValueOnce(null);
    vi.mocked(findIntegration).mockResolvedValueOnce(integrationWith("grace"));

    const res = await post(basePayload({ Total: 5000, BG: "123-4567" }));

    expect(res.status).toBe(200);
    expect(res.body.riskLevel).toBe("GREEN");
    expect(insertInvoiceAudit).toHaveBeenCalledOnce();
  });

  it("Scenario 10 — New vendor bumps the detected vendor count once", async () => {
    const { findInvoiceAudit, upsertVendor, bumpDetectedVendorCount } = await import(
      "../../src/db/queries"
    );
    vi.mocked(findInvoiceAudit).mockResolvedValueOnce(null);
    vi.mocked(upsertVendor).mockResolvedValueOnce({ vendor: VENDOR, created: true });

    const res = await post(basePayload({ Total: 5000, BG: "123-4567" }));

    expect(res.status).toBe(200);
    expect(bumpDetectedVendorCount).toHaveBeenCalledOnce();
    expect(bumpDetectedVendorCount).toHaveBeenCalledWith(TENANT.id, "fortnox");
  });

  it("Scenario 11 — Existing vendor does NOT bump the count", async () => {
    const { findInvoiceAudit, upsertVendor, bumpDetectedVendorCount } = await import(
      "../../src/db/queries"
    );
    vi.mocked(findInvoiceAudit).mockResolvedValueOnce(null);
    vi.mocked(upsertVendor).mockResolvedValueOnce({ vendor: VENDOR, created: false });

    const res = await post(basePayload({ Total: 5000, BG: "123-4567" }));

    expect(res.status).toBe(200);
    expect(bumpDetectedVendorCount).not.toHaveBeenCalled();
  });

  it("Scenario 12 — Idempotency wins over paused: duplicate returns cached audit", async () => {
    const { findInvoiceAudit, findIntegration, bumpDetectedVendorCount } = await import(
      "../../src/db/queries"
    );
    const existingAudit: InvoiceAuditRow = {
      id: "audit-cached",
      tenant_id: TENANT.id,
      vendor_id: VENDOR.id,
      external_invoice_id: "INV-CACHED",
      risk_level: "GREEN",
      ai_risk_score: 0.1,
      ai_reasoning: "already processed",
      status: "pending",
      magic_link_token: null,
      magic_link_expires_at: null,
      magic_link_used_at: null,
      amount: 5000,
      currency: "SEK",
      layout_hash: null,
      raw_payload: {},
      created_at: new Date().toISOString(),
    };
    vi.mocked(findInvoiceAudit).mockResolvedValueOnce(existingAudit);

    const res = await post(basePayload({ GivenNumber: "INV-CACHED", BG: "123-4567" }));

    expect(res.status).toBe(200);
    expect(res.body.cached).toBe(true);
    // Cache check precedes the paused gate, so the integration is never consulted.
    expect(findIntegration).not.toHaveBeenCalled();
    expect(bumpDetectedVendorCount).not.toHaveBeenCalled();
  });
});
