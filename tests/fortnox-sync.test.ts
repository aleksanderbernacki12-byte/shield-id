/**
 * Background sync service. The Fortnox client, the shared pipeline, the adapter
 * and the DB layer are mocked; the real pagination / checkpoint / hash-gate /
 * resume orchestration runs. throttleMs is 0 so the inter-call sleeps are instant.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { runSyncJob, processSyncCheck } from "../src/services/fortnox/sync";
import { analyzeAndPersist } from "../src/services/fortnox/pipeline";
import {
  findTenantById,
  getResumableSyncJobs,
  getSyncWatermark,
  listActiveScanTenants,
  markSyncJobCompleted,
  markSyncJobFailed,
  markSyncJobProcessing,
  setInvoiceAnalysisStatus,
  updateSyncJobProgress,
  upsertFortnoxInvoice,
} from "../src/db/queries";
import type {
  FortnoxSupplierInvoiceSummary,
  FortnoxSyncJobRow,
  TenantRow,
} from "../src/types";

const fortnox = vi.hoisted(() => ({
  listSupplierInvoicesPage: vi.fn(),
  getSupplierInvoiceRaw: vi.fn(),
}));

vi.mock("../src/services/fortnox/index", () => ({
  getFortnoxClient: () => fortnox,
}));
vi.mock("../src/services/fortnox/pipeline", () => ({
  analyzeAndPersist: vi.fn(),
}));
vi.mock("../src/adapters/fortnox", () => ({
  adaptFortnoxSupplierInvoice: vi.fn((raw: { GivenNumber: string }) => ({
    externalInvoiceId: raw.GivenNumber,
  })),
}));
vi.mock("../src/db/queries", () => ({
  findTenantById: vi.fn(),
  enqueueSyncJob: vi.fn(),
  getResumableSyncJobs: vi.fn(),
  getSyncWatermark: vi.fn(),
  listActiveScanTenants: vi.fn(),
  markSyncJobCompleted: vi.fn(),
  markSyncJobFailed: vi.fn(),
  markSyncJobProcessing: vi.fn(),
  setInvoiceAnalysisStatus: vi.fn(),
  updateSyncJobProgress: vi.fn(),
  upsertFortnoxInvoice: vi.fn(),
}));
vi.mock("../src/lib/config", () => ({
  config: {
    sync: { historicalDays: 90, pageSize: 100, throttleMs: 0, stuckMinutes: 10 },
  },
}));

const TENANT: TenantRow = {
  id: "tenant-1",
  name: "Acme AB",
  org_number: "5566778800",
  country_code: "SE",
  admin_phone: "+46700000000",
  created_at: new Date().toISOString(),
};

function job(over: Partial<FortnoxSyncJobRow> = {}): FortnoxSyncJobRow {
  return {
    id: "job-1",
    tenant_id: TENANT.id,
    status: "pending",
    current_page: 0,
    total_pages: null,
    error_message: null,
    started_at: null,
    updated_at: new Date().toISOString(),
    created_at: new Date().toISOString(),
    ...over,
  };
}

function row(givenNumber: string): FortnoxSupplierInvoiceSummary {
  return {
    givenNumber,
    supplierNumber: "V-1",
    total: 1000,
    currency: "SEK",
    dueDate: "2026-07-01",
  };
}

const analyze = vi.mocked(analyzeAndPersist);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(findTenantById).mockResolvedValue(TENANT);
  vi.mocked(upsertFortnoxInvoice).mockResolvedValue({
    created: true,
    changed: false,
  });
  vi.mocked(getResumableSyncJobs).mockResolvedValue([]);
  vi.mocked(listActiveScanTenants).mockResolvedValue([]);
  vi.mocked(getSyncWatermark).mockResolvedValue(null);
  fortnox.getSupplierInvoiceRaw.mockResolvedValue({ GivenNumber: "INV-1" });
  analyze.mockResolvedValue({
    status: "analyzed",
    riskLevel: "GREEN",
    auditId: "audit-1",
    reanalyzed: false,
  });
});

describe("runSyncJob", () => {
  it("paginates, checkpoints each page, and completes", async () => {
    fortnox.listSupplierInvoicesPage
      .mockResolvedValueOnce({ rows: [row("INV-1")], totalPages: 2 })
      .mockResolvedValueOnce({ rows: [row("INV-2")], totalPages: 2 });

    await runSyncJob(job());

    expect(markSyncJobProcessing).toHaveBeenCalledWith("job-1");
    expect(fortnox.listSupplierInvoicesPage).toHaveBeenCalledTimes(2);
    expect(fortnox.listSupplierInvoicesPage.mock.calls[0]![0]).toMatchObject({
      page: 1,
    });
    expect(fortnox.listSupplierInvoicesPage.mock.calls[1]![0]).toMatchObject({
      page: 2,
    });
    expect(updateSyncJobProgress).toHaveBeenCalledWith("job-1", {
      currentPage: 1,
      totalPages: 2,
    });
    expect(updateSyncJobProgress).toHaveBeenCalledWith("job-1", {
      currentPage: 2,
      totalPages: 2,
    });
    expect(markSyncJobCompleted).toHaveBeenCalledWith("job-1");
    expect(markSyncJobFailed).not.toHaveBeenCalled();
  });

  it("skips analysis when the invoice hash is unchanged", async () => {
    vi.mocked(upsertFortnoxInvoice).mockResolvedValue({
      created: false,
      changed: false,
    });
    fortnox.listSupplierInvoicesPage.mockResolvedValue({
      rows: [row("INV-1")],
      totalPages: 1,
    });

    await runSyncJob(job());

    expect(fortnox.getSupplierInvoiceRaw).not.toHaveBeenCalled();
    expect(analyze).not.toHaveBeenCalled();
    expect(markSyncJobCompleted).toHaveBeenCalled();
  });

  it("re-analyzes a changed invoice and records its analysis status", async () => {
    vi.mocked(upsertFortnoxInvoice).mockResolvedValue({
      created: false,
      changed: true,
    });
    analyze.mockResolvedValue({
      status: "analyzed",
      riskLevel: "RED",
      auditId: "audit-9",
      reanalyzed: true,
    });
    fortnox.listSupplierInvoicesPage.mockResolvedValue({
      rows: [row("INV-1")],
      totalPages: 1,
    });

    await runSyncJob(job());

    expect(fortnox.getSupplierInvoiceRaw).toHaveBeenCalledWith({
      tenantId: TENANT.id,
      givenNumber: "INV-1",
    });
    expect(analyze).toHaveBeenCalledWith(expect.anything(), TENANT, {
      reanalyze: true,
    });
    expect(setInvoiceAnalysisStatus).toHaveBeenCalledWith(
      TENANT.id,
      "INV-1",
      "flagged",
    );
  });

  it("resumes from the last checkpointed page", async () => {
    fortnox.listSupplierInvoicesPage.mockResolvedValue({
      rows: [],
      totalPages: 5,
    });

    await runSyncJob(job({ current_page: 2, total_pages: 5, status: "processing" }));

    expect(fortnox.listSupplierInvoicesPage.mock.calls[0]![0]).toMatchObject({
      page: 3,
    });
  });

  it("marks the job failed when a page fetch throws", async () => {
    fortnox.listSupplierInvoicesPage.mockRejectedValue(new Error("429 rate limited"));

    await runSyncJob(job());

    expect(markSyncJobFailed).toHaveBeenCalledWith(
      "job-1",
      expect.stringContaining("429"),
    );
    expect(markSyncJobCompleted).not.toHaveBeenCalled();
  });

  it("keeps going when a single invoice fails to process", async () => {
    vi.mocked(upsertFortnoxInvoice).mockResolvedValue({
      created: true,
      changed: false,
    });
    fortnox.getSupplierInvoiceRaw.mockRejectedValueOnce(new Error("boom"));
    fortnox.listSupplierInvoicesPage.mockResolvedValue({
      rows: [row("INV-bad"), row("INV-ok")],
      totalPages: 1,
    });

    await runSyncJob(job());

    // One invoice threw, the other still ran; the job completed regardless.
    expect(analyze).toHaveBeenCalledTimes(1);
    expect(markSyncJobCompleted).toHaveBeenCalled();
    expect(markSyncJobFailed).not.toHaveBeenCalled();
  });

  it("fails the job when the tenant no longer exists", async () => {
    vi.mocked(findTenantById).mockResolvedValue(null);

    await runSyncJob(job());

    expect(markSyncJobFailed).toHaveBeenCalledWith(
      "job-1",
      expect.stringContaining("not found"),
    );
    expect(fortnox.listSupplierInvoicesPage).not.toHaveBeenCalled();
  });
});

describe("processSyncCheck", () => {
  it("resumes stuck jobs and polls active tenants", async () => {
    vi.mocked(getResumableSyncJobs).mockResolvedValue([
      job({ id: "stuck-1", status: "processing", current_page: 0 }),
    ]);
    vi.mocked(listActiveScanTenants).mockResolvedValue([TENANT.id]);
    fortnox.listSupplierInvoicesPage.mockResolvedValue({
      rows: [],
      totalPages: 1,
    });

    const result = await processSyncCheck();

    expect(result).toEqual({ resumed: 1, polledTenants: 1, analyzed: 0 });
    expect(markSyncJobProcessing).toHaveBeenCalledWith("stuck-1");
  });
});
