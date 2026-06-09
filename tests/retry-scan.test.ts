/**
 * Background retry job (processPendingScans): re-runs the historical scan for
 * pending tenants and only bumps scan_retry_count for the ones that fail.
 *
 * runHistoricalScan and the DB layer are mocked; the real loop logic runs.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { processPendingScans } from "../src/services/fortnox/retry-scan";
import { runHistoricalScan } from "../src/services/fortnox/historical";
import { getPendingHistoricalScans, incrementScanRetry } from "../src/db/queries";

vi.mock("../src/services/fortnox/historical", () => ({
  runHistoricalScan: vi.fn(),
}));
vi.mock("../src/db/queries", () => ({
  getPendingHistoricalScans: vi.fn(),
  incrementScanRetry: vi.fn(),
}));

const scan = vi.mocked(runHistoricalScan);
const getPending = vi.mocked(getPendingHistoricalScans);
const increment = vi.mocked(incrementScanRetry);

beforeEach(() => {
  vi.clearAllMocks();
  increment.mockResolvedValue(undefined);
});

describe("processPendingScans", () => {
  it("does not increment retry count when the scan succeeds", async () => {
    getPending.mockResolvedValue(["tenant-1"]);
    scan.mockResolvedValue({ vendorCount: 5, tier: "core" });

    await processPendingScans();

    expect(scan).toHaveBeenCalledWith("tenant-1");
    expect(increment).not.toHaveBeenCalled();
  });

  it("increments retry count when the scan fails silently (returns undefined)", async () => {
    getPending.mockResolvedValue(["tenant-2"]);
    scan.mockResolvedValue(undefined);

    await processPendingScans();

    expect(scan).toHaveBeenCalledWith("tenant-2");
    expect(increment).toHaveBeenCalledWith("tenant-2");
  });

  it("processes a batch, incrementing only the tenants whose scan failed", async () => {
    getPending.mockResolvedValue(["ok-tenant", "bad-tenant"]);
    scan.mockImplementation(async (tenantId: string) =>
      tenantId === "ok-tenant" ? { vendorCount: 3, tier: "core" } : undefined,
    );

    await processPendingScans();

    expect(scan).toHaveBeenCalledTimes(2);
    expect(increment).toHaveBeenCalledTimes(1);
    expect(increment).toHaveBeenCalledWith("bad-tenant");
  });

  it("does nothing when there are no pending scans", async () => {
    getPending.mockResolvedValue([]);

    await processPendingScans();

    expect(scan).not.toHaveBeenCalled();
    expect(increment).not.toHaveBeenCalled();
  });
});
