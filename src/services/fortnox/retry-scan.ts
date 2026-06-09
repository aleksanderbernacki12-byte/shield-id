import {
  getPendingHistoricalScans,
  incrementScanRetry,
} from "../../db/queries";
import { runHistoricalScan } from "./historical";
import { logger } from "../../lib/logger";

// Background job: re-runs the historical scan for integrations whose scan never
// completed (no tier assigned) and still have retry budget. Unlike the OAuth
// callback this is not latency-sensitive, so we await each scan sequentially.
// Returns the number of pending tenants processed this run.
export async function processPendingScans(): Promise<number> {
  const tenantIds = await getPendingHistoricalScans();
  logger.info(
    { pending: tenantIds.length },
    "Processing pending historical scans",
  );

  for (const tenantId of tenantIds) {
    // runHistoricalScan swallows its own errors and returns undefined on failure.
    const result = await runHistoricalScan(tenantId);
    if (!result) {
      await incrementScanRetry(tenantId);
      logger.warn(
        { tenantId },
        "Historical scan retry failed, incremented retry count",
      );
    }
  }

  return tenantIds.length;
}
