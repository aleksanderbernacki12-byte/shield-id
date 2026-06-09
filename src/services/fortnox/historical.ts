import { getFortnoxClient } from "./index";
import { assignTier } from "./tier";
import { updateSubscriptionScan } from "../../db/queries";
import { logger } from "../../lib/logger";
import type { SubscriptionTier } from "../../types";

// assignTier lives in the leaf ./tier module (to avoid an import cycle with
// queries.ts); re-exported here so existing importers stay unchanged.
export { assignTier } from "./tier";

// The "aha-moment" scan reads the customer's latest invoices the minute they
// connect, counts unique vendors, and assigns a pricing tier.
const HISTORICAL_SCAN_LIMIT = 30;
const TRIAL_DURATION_MS = 14 * 24 * 60 * 60 * 1000;
const FORTNOX_PLATFORM = "fortnox";

export interface HistoricalScanResult {
  vendorCount: number;
  tier: SubscriptionTier;
}

// Runs as fire-and-forget after the OAuth callback responds, so it MUST never
// throw: an unhandled rejection from a detached promise can crash the Node
// process. Every failure is swallowed (logged, not rethrown) and returns
// undefined; the happy path returns the scan result.
export async function runHistoricalScan(
  tenantId: string,
): Promise<HistoricalScanResult | undefined> {
  try {
    const invoices = await getFortnoxClient().listRecentSupplierInvoices({
      tenantId,
      limit: HISTORICAL_SCAN_LIMIT,
    });

    // Unique vendors = distinct Fortnox SupplierNumbers across the fetched invoices.
    const uniqueVendors = new Set(
      invoices.map((invoice) => invoice.supplierNumber).filter(Boolean),
    );
    const vendorCount = uniqueVendors.size;
    const tier = assignTier(vendorCount);
    const trialEndsAt = new Date(Date.now() + TRIAL_DURATION_MS).toISOString();

    await updateSubscriptionScan(tenantId, FORTNOX_PLATFORM, {
      detectedVendorCount: vendorCount,
      assignedTier: tier,
      trialEndsAt,
    });

    logger.info(
      { tenantId, vendorCount, tier, invoicesScanned: invoices.length },
      "Historical scan complete",
    );
    return { vendorCount, tier };
  } catch (error) {
    // Swallow entirely — never rethrow from a fire-and-forget job.
    logger.error({ err: error, tenantId }, "Historical scan failed");
    return undefined;
  }
}
