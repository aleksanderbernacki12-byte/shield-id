/**
 * Template-abuse detection in analyzeInvoice: the layout_hash history lookup
 * must escalate the invoice to RED (previously blocked) or YELLOW (reused by a
 * different vendor), and must be skipped entirely when the PDF yielded no hash.
 *
 * The DB layer is mocked; the real engine, rules and (mock) AI provider run.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { analyzeInvoice } from "../src/core/detection/engine";
import type { UniversalInvoice, VendorBankAccountRow } from "../src/types";

const db = vi.hoisted(() => ({
  listBankAccounts: vi.fn(),
  listPdfFingerprints: vi.fn(),
  historicalAverageAmount: vi.fn(),
  findLayoutHashHistory: vi.fn(),
}));

vi.mock("../src/db/queries", () => db);
vi.mock("../src/lib/config", () => ({
  config: {
    nodeEnv: "test",
    port: 3000,
    baseUrl: "http://localhost:3000",
    useRealApis: false,
    supabase: { url: "x", serviceRoleKey: "x", anonKey: "x" },
    openai: { apiKey: "", model: "gpt-4o" },
    twilio: { accountSid: "", authToken: "", fromNumber: "" },
    fortnox: { clientSecret: "", webhookSecret: "secret" },
    magicLinkSecret: "test-magic-secret",
  },
}));

const VENDOR_ID = "vendor-1";

const KNOWN_ACCOUNT: VendorBankAccountRow = {
  id: "acct-1",
  vendor_id: VENDOR_ID,
  tenant_id: "tenant-1",
  account_type: "bankgiro",
  account_number: "123-4567",
  trust_level: "trusted",
  use_count: 5,
  first_seen_at: new Date().toISOString(),
  last_seen_at: new Date().toISOString(),
};

function makeInvoice(over: Partial<UniversalInvoice> = {}): UniversalInvoice {
  return {
    tenantId: "tenant-1",
    externalInvoiceId: "INV-1",
    vendor: { externalVendorId: "V-1", name: "Acme AB" },
    bankAccount: { type: "bankgiro", number: "123-4567" },
    amount: 5000,
    currency: "SEK",
    pdfMetadata: { creator: "Fortnox", producer: "Fortnox", layoutHash: "abc123" },
    rawPayload: {},
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  // Baseline: known vendor, matching bank account, normal amount, no fraud history.
  db.listBankAccounts.mockResolvedValue([KNOWN_ACCOUNT]);
  db.listPdfFingerprints.mockResolvedValue([]);
  db.historicalAverageAmount.mockResolvedValue(5000);
  db.findLayoutHashHistory.mockResolvedValue({
    blockedBefore: false,
    reusedByOtherVendor: false,
  });
});

describe("analyzeInvoice — template abuse via layout_hash", () => {
  it("stays GREEN when the layout has no suspicious history", async () => {
    const result = await analyzeInvoice(makeInvoice(), VENDOR_ID);

    expect(result.riskLevel).toBe("GREEN");
    expect(result.signals.layoutPreviouslyBlocked).toBe(false);
    expect(result.signals.layoutReusedByOtherVendor).toBe(false);
    expect(db.findLayoutHashHistory).toHaveBeenCalledWith(
      "tenant-1",
      "abc123",
      VENDOR_ID,
    );
  });

  it("flags RED when the same layout was previously BLOCKED for fraud", async () => {
    db.findLayoutHashHistory.mockResolvedValue({
      blockedBefore: true,
      reusedByOtherVendor: true,
    });

    const result = await analyzeInvoice(makeInvoice(), VENDOR_ID);

    expect(result.riskLevel).toBe("RED");
    expect(result.signals.layoutPreviouslyBlocked).toBe(true);
    expect(result.signals.layoutReusedByOtherVendor).toBe(false);
    expect(result.reasoning).toContain("previously BLOCKED");
  });

  it("flags YELLOW when the same layout is reused by a different (unblocked) vendor", async () => {
    db.findLayoutHashHistory.mockResolvedValue({
      blockedBefore: false,
      reusedByOtherVendor: true,
    });

    const result = await analyzeInvoice(makeInvoice(), VENDOR_ID);

    expect(result.riskLevel).toBe("YELLOW");
    expect(result.signals.layoutReusedByOtherVendor).toBe(true);
    expect(result.signals.layoutPreviouslyBlocked).toBe(false);
    expect(result.reasoning).toContain("reused by a different vendor");
  });

  it("skips the history lookup when the PDF produced no layout hash", async () => {
    const result = await analyzeInvoice(
      makeInvoice({ pdfMetadata: { creator: "Fortnox", producer: "Fortnox" } }),
      VENDOR_ID,
    );

    expect(db.findLayoutHashHistory).not.toHaveBeenCalled();
    expect(result.signals.layoutPreviouslyBlocked).toBe(false);
    expect(result.signals.layoutReusedByOtherVendor).toBe(false);
  });
});
