/**
 * analyzeAndPersist deterministic rule engine: the real engine (no AI) + the
 * duplicate check run through the pipeline. DB queries, the AI provider, the
 * Fortnox client and SMS are mocked; scenarios are driven by the mocked history
 * (known accounts, recent invoices) so the rule outcomes are genuinely exercised.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { analyzeAndPersist } from "../src/services/fortnox/pipeline";
import type {
  TenantRow,
  UniversalInvoice,
  VendorBankAccountRow,
  VendorRow,
} from "../src/types";

const db = vi.hoisted(() => ({
  findInvoiceAudit: vi.fn(),
  findIntegration: vi.fn(),
  upsertVendor: vi.fn(),
  listBankAccounts: vi.fn(),
  listPdfFingerprints: vi.fn(),
  historicalAverageAmount: vi.fn(),
  findLayoutHashHistory: vi.fn(),
  findRecentInvoicesForVendor: vi.fn(),
  insertInvoiceAudit: vi.fn(),
  updateInvoiceAuditAnalysis: vi.fn(),
  recordBankAccount: vi.fn(),
  recordPdfFingerprint: vi.fn(),
  bumpDetectedVendorCount: vi.fn(),
  setMagicLink: vi.fn(),
  markSideEffectsApplied: vi.fn(),
}));
const ai = vi.hoisted(() => ({ assessInvoiceRisk: vi.fn() }));
const fortnox = vi.hoisted(() => ({
  getInvoicePdf: vi.fn(),
  setInvoiceStatus: vi.fn(),
  addInvoiceComment: vi.fn(),
}));
const sms = vi.hoisted(() => ({ sendSms: vi.fn() }));
const notifications = vi.hoisted(() => ({ notifyVerificationLink: vi.fn() }));

vi.mock("../src/db/queries", () => db);
vi.mock("../src/services/openai", () => ({ getAiProvider: () => ai }));
vi.mock("../src/services/fortnox", () => ({ getFortnoxClient: () => fortnox }));
vi.mock("../src/services/sms", () => ({ getSmsProvider: () => sms }));
vi.mock("../src/services/notifications", () => notifications);
vi.mock("../src/lib/config", () => ({
  config: {
    useRealApis: false,
    baseUrl: "http://localhost:3000",
    magicLinkSecret: "test-secret",
  },
}));

const TENANT: TenantRow = {
  id: "tenant-1",
  name: "Testbolag AB",
  org_number: "5566778800",
  country_code: "SE",
  admin_phone: "+46701234567",
  created_at: new Date().toISOString(),
};

const VENDOR: VendorRow = {
  id: "vendor-1",
  tenant_id: TENANT.id,
  external_vendor_id: "V-1",
  name: "Renia Lokalvård AB",
  org_number: null,
  created_at: new Date().toISOString(),
};

const KNOWN_ACCOUNT: VendorBankAccountRow = {
  id: "acct-1",
  vendor_id: VENDOR.id,
  tenant_id: TENANT.id,
  account_type: "bankgiro",
  account_number: "50501055",
  trust_level: "trusted",
  use_count: 8,
  first_seen_at: new Date().toISOString(),
  last_seen_at: new Date().toISOString(),
};

// Account numbers arrive already normalized (the adapter strips spaces/dashes).
function invoice(over: Partial<UniversalInvoice> = {}): UniversalInvoice {
  return {
    tenantId: TENANT.id,
    externalInvoiceId: "INV-100",
    vendor: { externalVendorId: VENDOR.external_vendor_id, name: VENDOR.name },
    bankAccount: { type: "bankgiro", number: "50501055" },
    amount: 12400,
    currency: "SEK",
    rawPayload: {},
    ...over,
  };
}

function lastAuditInput() {
  const calls = db.insertInvoiceAudit.mock.calls;
  return calls[calls.length - 1]![0] as {
    riskLevel: string;
    riskFactors: { code: string; severity: string }[];
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  db.findInvoiceAudit.mockResolvedValue(null);
  db.findIntegration.mockResolvedValue(null);
  db.upsertVendor.mockResolvedValue({ vendor: VENDOR, created: false });
  db.listBankAccounts.mockResolvedValue([KNOWN_ACCOUNT]);
  db.listPdfFingerprints.mockResolvedValue([]);
  db.historicalAverageAmount.mockResolvedValue(12000);
  db.findLayoutHashHistory.mockResolvedValue({
    blockedBefore: false,
    reusedByOtherVendor: false,
  });
  db.findRecentInvoicesForVendor.mockResolvedValue([]);
  db.insertInvoiceAudit.mockResolvedValue({
    audit: { id: "audit-1" },
    duplicate: false,
  });
  db.recordBankAccount.mockResolvedValue(undefined);
  db.recordPdfFingerprint.mockResolvedValue(undefined);
  db.bumpDetectedVendorCount.mockResolvedValue(undefined);
  db.setMagicLink.mockResolvedValue(undefined);
  fortnox.getInvoicePdf.mockRejectedValue(new Error("no pdf"));
  fortnox.setInvoiceStatus.mockResolvedValue(undefined);
  fortnox.addInvoiceComment.mockResolvedValue(undefined);
  sms.sendSms.mockResolvedValue(undefined);
});

describe("analyzeAndPersist — deterministic rules", () => {
  it("clean (GREEN) when the account matches and there is no duplicate", async () => {
    const outcome = await analyzeAndPersist(invoice(), TENANT);

    expect(outcome).toMatchObject({ status: "analyzed", riskLevel: "GREEN" });
    const input = lastAuditInput();
    expect(input.riskLevel).toBe("GREEN");
    expect(input.riskFactors).toEqual([]);
    // GREEN: no soft-lock, no comment, no token, no notification.
    expect(fortnox.setInvoiceStatus).not.toHaveBeenCalled();
    expect(fortnox.addInvoiceComment).not.toHaveBeenCalled();
    expect(db.setMagicLink).not.toHaveBeenCalled();
    expect(notifications.notifyVerificationLink).not.toHaveBeenCalled();
  });

  it("never calls the AI provider (fully deterministic)", async () => {
    await analyzeAndPersist(invoice(), TENANT);
    expect(ai.assessInvoiceRisk).not.toHaveBeenCalled();
  });

  it("high risk (RED) with NEW_BANKGIRO_DETECTED when the account changed", async () => {
    const outcome = await analyzeAndPersist(
      invoice({ bankAccount: { type: "bankgiro", number: "99998888" } }),
      TENANT,
      { notify: true },
    );

    expect(outcome.riskLevel).toBe("RED");
    const input = lastAuditInput();
    expect(input.riskFactors.map((f) => f.code)).toContain(
      "NEW_BANKGIRO_DETECTED",
    );
    expect(input.riskFactors[0]!.severity).toBe("RED");
    // RED: soft-locked + admin notified (token minted, SMS + console notifier).
    expect(fortnox.setInvoiceStatus).toHaveBeenCalledWith(
      expect.objectContaining({ status: "Ej klar" }),
    );
    expect(db.setMagicLink).toHaveBeenCalledTimes(1);
    expect(notifications.notifyVerificationLink).toHaveBeenCalledWith(
      expect.objectContaining({ riskLevel: "RED" }),
    );
    expect(sms.sendSms).toHaveBeenCalledTimes(1);
    // The changed account is recorded as suspicious.
    expect(db.recordBankAccount).toHaveBeenCalledWith(
      expect.objectContaining({ trustLevel: "suspicious" }),
    );
  });

  it("medium risk (YELLOW) with SUSPECTED_DUPLICATE on a matching recent amount", async () => {
    db.findRecentInvoicesForVendor.mockResolvedValue([
      { external_invoice_id: "INV-OLD", amount: 12400 },
    ]);

    const outcome = await analyzeAndPersist(invoice(), TENANT);

    expect(outcome.riskLevel).toBe("YELLOW");
    const input = lastAuditInput();
    expect(input.riskFactors.map((f) => f.code)).toContain("SUSPECTED_DUPLICATE");
    // YELLOW: silent comment + token + console notifier, but no soft-lock, no SMS.
    expect(fortnox.addInvoiceComment).toHaveBeenCalledTimes(1);
    expect(fortnox.setInvoiceStatus).not.toHaveBeenCalled();
    expect(db.setMagicLink).toHaveBeenCalledTimes(1);
    expect(notifications.notifyVerificationLink).toHaveBeenCalledWith(
      expect.objectContaining({ riskLevel: "YELLOW" }),
    );
    expect(sms.sendSms).not.toHaveBeenCalled();
  });

  it("flags a duplicate even when the invoice number is only a formatting variant", async () => {
    // Stored "INV100" vs incoming "INV-100" → same after stripping separators.
    db.findRecentInvoicesForVendor.mockResolvedValue([
      { external_invoice_id: "INV100", amount: 999 },
    ]);

    const outcome = await analyzeAndPersist(invoice(), TENANT);

    expect(outcome.riskLevel).toBe("YELLOW");
    expect(lastAuditInput().riskFactors.map((f) => f.code)).toContain(
      "SUSPECTED_DUPLICATE",
    );
  });

  it("excludes this invoice's own id from the duplicate lookup", async () => {
    await analyzeAndPersist(invoice(), TENANT);
    expect(db.findRecentInvoicesForVendor).toHaveBeenCalledWith(
      TENANT.id,
      VENDOR.id,
      expect.any(String),
      "INV-100",
    );
  });
});

describe("analyzeAndPersist — AI semantic layer (useAi: true)", () => {
  it("persists the AI risk factor and soft-locks on semantic fraud", async () => {
    ai.assessInvoiceRisk.mockResolvedValue({
      riskLevel: "RED",
      riskFactors: [
        {
          code: "SEMANTIC_FRAUD_SUSPECTED",
          description:
            "Domänförnyelse från en avsändare som inte är registraren.",
        },
      ],
      reasoning: "Kataloghaj.",
    });

    const outcome = await analyzeAndPersist(
      invoice({
        lineItems: [
          { description: "Domänregistrering .com", quantity: 1, unitPrice: 4900 },
        ],
      }),
      TENANT,
      { useAi: true, notify: true },
    );

    expect(outcome.riskLevel).toBe("RED");
    expect(ai.assessInvoiceRisk).toHaveBeenCalledTimes(1);
    const input = lastAuditInput();
    expect(input.riskLevel).toBe("RED");
    expect(input.riskFactors.map((factor) => factor.code)).toContain(
      "SEMANTIC_FRAUD_SUSPECTED",
    );
    // RED → soft-locked + admin notified.
    expect(fortnox.setInvoiceStatus).toHaveBeenCalledWith(
      expect.objectContaining({ status: "Ej klar" }),
    );
    expect(sms.sendSms).toHaveBeenCalledTimes(1);
  });

  it("falls back to the deterministic verdict when the AI call fails", async () => {
    ai.assessInvoiceRisk.mockRejectedValue(new Error("openai timeout"));

    const outcome = await analyzeAndPersist(invoice(), TENANT, { useAi: true });

    // Deterministic signals are clean here, so the failure degrades to GREEN.
    expect(outcome.riskLevel).toBe("GREEN");
    expect(lastAuditInput().riskFactors).toEqual([]);
    expect(fortnox.setInvoiceStatus).not.toHaveBeenCalled();
  });
});
