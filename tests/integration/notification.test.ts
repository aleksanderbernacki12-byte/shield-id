/**
 * SMS notification layer: the hybrid alert filter + live-only gate + fail-safe,
 * driven through analyzeAndPersist. DB queries, the AI provider, Fortnox, the SMS
 * provider and the console notifier are mocked; the risk level is forced via the
 * AI mock so the amount/new-vendor branches can be tested independently.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { analyzeAndPersist } from "../../src/services/fortnox/pipeline";
import type {
  AiRiskAssessment,
  RiskLevel,
  TenantRow,
  UniversalInvoice,
  VendorBankAccountRow,
  VendorRow,
} from "../../src/types";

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
}));
const ai = vi.hoisted(() => ({ assessInvoiceRisk: vi.fn() }));
const fortnox = vi.hoisted(() => ({
  getInvoicePdf: vi.fn(),
  setInvoiceStatus: vi.fn(),
  addInvoiceComment: vi.fn(),
}));
const sms = vi.hoisted(() => ({ sendSms: vi.fn() }));
const notifications = vi.hoisted(() => ({ notifyVerificationLink: vi.fn() }));

vi.mock("../../src/db/queries", () => db);
vi.mock("../../src/services/openai", () => ({ getAiProvider: () => ai }));
vi.mock("../../src/services/fortnox", () => ({
  getFortnoxClient: () => fortnox,
}));
vi.mock("../../src/services/sms", () => ({ getSmsProvider: () => sms }));
vi.mock("../../src/services/notifications", () => notifications);
vi.mock("../../src/lib/config", () => ({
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

function invoice(over: Partial<UniversalInvoice> = {}): UniversalInvoice {
  return {
    tenantId: TENANT.id,
    externalInvoiceId: "INV-100",
    vendor: { externalVendorId: VENDOR.external_vendor_id, name: VENDOR.name },
    bankAccount: { type: "bankgiro", number: "50501055" },
    amount: 10000,
    currency: "SEK",
    rawPayload: {},
    ...over,
  };
}

// Forces the engine's verdict via the AI layer (deterministic signals stay GREEN:
// the bank account matches and there is no amount history), so the SMS filter can
// be tested against amount/new-vendor independently of any deterministic rule.
function aiVerdict(riskLevel: RiskLevel): AiRiskAssessment {
  if (riskLevel === "RED") {
    return {
      riskLevel: "RED",
      riskFactors: [
        { code: "LOOKALIKE_BRAND", description: "Imiterar en myndighet." },
      ],
      reasoning: "Lookalike.",
    };
  }
  return {
    riskLevel: "YELLOW",
    riskFactors: [
      { code: "VAGUE_LINE_ITEMS", description: "Vaga rader, kort betalningstid." },
    ],
    reasoning: "Vagt.",
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  db.findInvoiceAudit.mockResolvedValue(null);
  db.findIntegration.mockResolvedValue(null);
  db.upsertVendor.mockResolvedValue({ vendor: VENDOR, created: false });
  db.listBankAccounts.mockResolvedValue([KNOWN_ACCOUNT]);
  db.listPdfFingerprints.mockResolvedValue([]);
  // null → no amount-spike signal, so YELLOW comes purely from the AI mock.
  db.historicalAverageAmount.mockResolvedValue(null);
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

describe("SMS notification — hybrid alert filter", () => {
  it("RED on a live webhook always sends one SMS with the magic link", async () => {
    ai.assessInvoiceRisk.mockResolvedValue(aiVerdict("RED"));

    const outcome = await analyzeAndPersist(invoice(), TENANT, {
      useAi: true,
      notify: true,
    });

    expect(outcome.riskLevel).toBe("RED");
    expect(sms.sendSms).toHaveBeenCalledTimes(1);
    const msg = sms.sendSms.mock.calls[0]![0] as { to: string; body: string };
    expect(msg.to).toBe(TENANT.admin_phone);
    expect(msg.body).toContain(VENDOR.name);
    expect(msg.body).toContain("/verify?token=");
  });

  it("YELLOW, 10 000 kr, known vendor → audit saved but no SMS", async () => {
    ai.assessInvoiceRisk.mockResolvedValue(aiVerdict("YELLOW"));

    const outcome = await analyzeAndPersist(
      invoice({ amount: 10000 }),
      TENANT,
      { useAi: true, notify: true },
    );

    expect(outcome.riskLevel).toBe("YELLOW");
    expect(db.insertInvoiceAudit).toHaveBeenCalledTimes(1);
    expect(sms.sendSms).not.toHaveBeenCalled();
  });

  it("YELLOW, 60 000 kr, known vendor → SMS (amount branch)", async () => {
    ai.assessInvoiceRisk.mockResolvedValue(aiVerdict("YELLOW"));

    const outcome = await analyzeAndPersist(
      invoice({ amount: 60000 }),
      TENANT,
      { useAi: true, notify: true },
    );

    expect(outcome.riskLevel).toBe("YELLOW");
    expect(sms.sendSms).toHaveBeenCalledTimes(1);
  });

  it("YELLOW, 10 000 kr, brand-new vendor → SMS (new-vendor branch)", async () => {
    db.upsertVendor.mockResolvedValue({ vendor: VENDOR, created: true });
    ai.assessInvoiceRisk.mockResolvedValue(aiVerdict("YELLOW"));

    const outcome = await analyzeAndPersist(
      invoice({ amount: 10000 }),
      TENANT,
      { useAi: true, notify: true },
    );

    expect(outcome.riskLevel).toBe("YELLOW");
    expect(sms.sendSms).toHaveBeenCalledTimes(1);
  });

  it("RED during historical sync (notify omitted) sends no SMS", async () => {
    ai.assessInvoiceRisk.mockResolvedValue(aiVerdict("RED"));

    const outcome = await analyzeAndPersist(invoice(), TENANT, { useAi: true });

    expect(outcome.riskLevel).toBe("RED");
    expect(sms.sendSms).not.toHaveBeenCalled();
  });

  it("is fail-safe: a Twilio error never breaks the pipeline response", async () => {
    ai.assessInvoiceRisk.mockResolvedValue(aiVerdict("RED"));
    sms.sendSms.mockRejectedValue(new Error("twilio down"));

    await expect(
      analyzeAndPersist(invoice(), TENANT, { useAi: true, notify: true }),
    ).resolves.toMatchObject({ status: "analyzed", riskLevel: "RED" });
    expect(sms.sendSms).toHaveBeenCalledTimes(1);
  });
});
