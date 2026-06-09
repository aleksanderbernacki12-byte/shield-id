/**
 * Historical "aha-moment" scan: fetch the latest supplier invoices, count
 * UNIQUE vendors (not invoice volume), assign a pricing tier, and persist the
 * scan result + a fresh 14-day trial window.
 *
 * The Fortnox client and DB layer are mocked; the real scan logic runs.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { runHistoricalScan, assignTier } from "../src/services/fortnox/historical";
import { logger } from "../src/lib/logger";
import type { FortnoxSupplierInvoiceSummary } from "../src/types";

const fortnox = vi.hoisted(() => ({
  listRecentSupplierInvoices: vi.fn(),
}));
const db = vi.hoisted(() => ({
  updateSubscriptionScan: vi.fn(),
}));

vi.mock("../src/services/fortnox", () => ({ getFortnoxClient: () => fortnox }));
vi.mock("../src/db/queries", () => db);

const TENANT_ID = "tenant-1";

// Builds `total` invoices spread across `uniqueCount` distinct suppliers.
function makeInvoices(
  uniqueCount: number,
  total = uniqueCount,
): FortnoxSupplierInvoiceSummary[] {
  return Array.from({ length: total }, (_, i) => ({
    givenNumber: `INV-${i}`,
    supplierNumber: `S-${i % uniqueCount}`,
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  db.updateSubscriptionScan.mockResolvedValue(undefined);
});

describe("assignTier", () => {
  it("maps unique-vendor counts to the right tier across boundaries", () => {
    expect(assignTier(0)).toBe("core");
    expect(assignTier(30)).toBe("core");
    expect(assignTier(31)).toBe("professional");
    expect(assignTier(150)).toBe("professional");
    expect(assignTier(151)).toBe("enterprise");
  });
});

describe("runHistoricalScan", () => {
  it("requests the 30 latest invoices for the tenant", async () => {
    fortnox.listRecentSupplierInvoices.mockResolvedValue(makeInvoices(5, 30));

    await runHistoricalScan(TENANT_ID);

    expect(fortnox.listRecentSupplierInvoices).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      limit: 30,
    });
  });

  it("deduplicates vendors: 30 invoices from 5 suppliers → count 5, tier core", async () => {
    fortnox.listRecentSupplierInvoices.mockResolvedValue(makeInvoices(5, 30));

    const result = await runHistoricalScan(TENANT_ID);

    expect(result).toEqual({ vendorCount: 5, tier: "core" });
    expect(db.updateSubscriptionScan).toHaveBeenCalledWith(
      TENANT_ID,
      "fortnox",
      expect.objectContaining({ detectedVendorCount: 5, assignedTier: "core" }),
    );
  });

  it("assigns professional when unique vendors exceed 30", async () => {
    fortnox.listRecentSupplierInvoices.mockResolvedValue(makeInvoices(35));

    const result = await runHistoricalScan(TENANT_ID);

    expect(result).toEqual({ vendorCount: 35, tier: "professional" });
    expect(db.updateSubscriptionScan).toHaveBeenCalledWith(
      TENANT_ID,
      "fortnox",
      expect.objectContaining({ detectedVendorCount: 35, assignedTier: "professional" }),
    );
  });

  it("assigns enterprise when unique vendors exceed 150", async () => {
    fortnox.listRecentSupplierInvoices.mockResolvedValue(makeInvoices(151));

    const result = await runHistoricalScan(TENANT_ID);

    expect(result?.vendorCount).toBe(151);
    expect(result?.tier).toBe("enterprise");
  });

  it("ignores invoices with no supplier number when counting", async () => {
    fortnox.listRecentSupplierInvoices.mockResolvedValue([
      { givenNumber: "INV-1", supplierNumber: "S-1" },
      { givenNumber: "INV-2", supplierNumber: "S-1" },
      { givenNumber: "INV-3", supplierNumber: "" },
    ]);

    const result = await runHistoricalScan(TENANT_ID);

    expect(result?.vendorCount).toBe(1);
  });

  it("swallows errors instead of throwing (fire-and-forget safety)", async () => {
    const logSpy = vi.spyOn(logger, "error").mockImplementation(() => logger);
    fortnox.listRecentSupplierInvoices.mockRejectedValue(new Error("Fortnox down"));

    const result = await runHistoricalScan(TENANT_ID);

    expect(result).toBeUndefined();
    expect(db.updateSubscriptionScan).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalled();
    logSpy.mockRestore();
  });

  it("anchors trial_ends_at to ~14 days from now", async () => {
    fortnox.listRecentSupplierInvoices.mockResolvedValue(makeInvoices(3));

    const before = Date.now();
    await runHistoricalScan(TENANT_ID);
    const after = Date.now();

    const scan = db.updateSubscriptionScan.mock.calls[0]![2] as {
      trialEndsAt: string;
    };
    const trialEnd = new Date(scan.trialEndsAt).getTime();
    const fourteenDays = 14 * 24 * 60 * 60 * 1000;
    expect(trialEnd).toBeGreaterThanOrEqual(before + fourteenDays - 5000);
    expect(trialEnd).toBeLessThanOrEqual(after + fourteenDays + 5000);
  });
});
