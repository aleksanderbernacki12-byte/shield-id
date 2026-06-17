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
  InvoiceAuditRow,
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

function cachedAudit(over: Partial<InvoiceAuditRow> = {}): InvoiceAuditRow {
  return {
    id: "audit-cached",
    tenant_id: TENANT.id,
    vendor_id: VENDOR.id,
    external_invoice_id: "INV-100",
    risk_level: "RED",
    ai_risk_score: 0.9,
    ai_reasoning: "Tidigare RED-bedömning.",
    status: "pending",
    magic_link_token: null,
    magic_link_expires_at: null,
    magic_link_used_at: null,
    amount: 10000,
    currency: "SEK",
    layout_hash: null,
    raw_payload: {},
    risk_factors: null,
    side_effects_applied_at: null,
    created_at: new Date().toISOString(),
    ...over,
  };
}

describe("redelivery re-drive of incomplete side effects", () => {
  it("re-drives a non-GREEN audit whose side effects never completed: re-asserts the lock, mints once, sends SMS", async () => {
    // First delivery left side_effects_applied_at NULL and no token (e.g. Fortnox
    // 5xx before minting). The redelivery completes the work.
    db.findInvoiceAudit.mockResolvedValue(
      cachedAudit({ magic_link_token: null, side_effects_applied_at: null }),
    );

    const outcome = await analyzeAndPersist(invoice(), TENANT, { notify: true });

    expect(outcome.status).toBe("cached");
    // Re-driven, not re-analyzed: no AI, no new audit row.
    expect(ai.assessInvoiceRisk).not.toHaveBeenCalled();
    expect(db.insertInvoiceAudit).not.toHaveBeenCalled();
    expect(fortnox.setInvoiceStatus).toHaveBeenCalledWith(
      expect.objectContaining({ status: "Ej klar" }),
    );
    expect(db.setMagicLink).toHaveBeenCalledTimes(1);
    expect(sms.sendSms).toHaveBeenCalledTimes(1);
    expect(db.markSideEffectsApplied).toHaveBeenCalledWith("audit-cached");
  });

  it("reuses an existing token on re-drive: never re-mints, never re-sends SMS", async () => {
    // Token already minted (and its SMS already sent) on the prior pass; only the
    // final flag write failed. Re-drive must not invalidate the live link.
    db.findInvoiceAudit.mockResolvedValue(
      cachedAudit({
        magic_link_token: "already-minted-hash",
        side_effects_applied_at: null,
      }),
    );

    const outcome = await analyzeAndPersist(invoice(), TENANT, { notify: true });

    expect(outcome.status).toBe("cached");
    expect(fortnox.setInvoiceStatus).toHaveBeenCalledTimes(1);
    expect(db.setMagicLink).not.toHaveBeenCalled();
    expect(sms.sendSms).not.toHaveBeenCalled();
    expect(db.markSideEffectsApplied).toHaveBeenCalledWith("audit-cached");
  });

  it("does not re-drive once side effects are marked applied", async () => {
    db.findInvoiceAudit.mockResolvedValue(
      cachedAudit({ side_effects_applied_at: new Date().toISOString() }),
    );

    const outcome = await analyzeAndPersist(invoice(), TENANT, { notify: true });

    expect(outcome.status).toBe("cached");
    expect(fortnox.setInvoiceStatus).not.toHaveBeenCalled();
    expect(db.setMagicLink).not.toHaveBeenCalled();
    expect(sms.sendSms).not.toHaveBeenCalled();
    expect(db.markSideEffectsApplied).not.toHaveBeenCalled();
  });
});
