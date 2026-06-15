import { createHash } from "node:crypto";
import { config } from "../../lib/config";
import { logger } from "../../lib/logger";
import { adaptFortnoxSupplierInvoice } from "../../adapters/fortnox";
import { getFortnoxClient } from "./index";
import { analyzeAndPersist, type PipelineOutcome } from "./pipeline";
import {
  enqueueSyncJob,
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
} from "../../db/queries";
import type {
  FortnoxSupplierInvoice,
  FortnoxSupplierInvoiceSummary,
  FortnoxSyncJobRow,
  TenantRow,
} from "../../types";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isoDaysAgo(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
}

// Change-detection hash over the fields available in BOTH the list row and the
// full invoice, so a sync (list) and a webhook (detail) of the same unchanged
// invoice produce the same digest. Bank-account-only edits aren't visible in the
// list row, but Fortnox bumps the invoice's last-modified on any edit, so the
// continuous poll re-fetches and re-analyzes them.
function hashInvoiceFields(fields: {
  givenNumber: string;
  supplierNumber: string;
  total: number | undefined;
  currency: string | undefined;
  dueDate: string | undefined;
}): string {
  const canonical = [
    fields.givenNumber,
    fields.supplierNumber,
    fields.total ?? "",
    fields.currency ?? "",
    fields.dueDate ?? "",
  ].join("|");
  return createHash("sha256").update(canonical).digest("hex");
}

export function hashSupplierInvoiceSummary(
  row: FortnoxSupplierInvoiceSummary,
): string {
  return hashInvoiceFields({
    givenNumber: row.givenNumber,
    supplierNumber: row.supplierNumber,
    total: row.total,
    currency: row.currency,
    dueDate: row.dueDate,
  });
}

export function hashRawSupplierInvoice(inv: FortnoxSupplierInvoice): string {
  return hashInvoiceFields({
    givenNumber: inv.GivenNumber,
    supplierNumber: inv.SupplierNumber,
    total: inv.Total,
    currency: inv.Currency,
    dueDate: inv.DueDate,
  });
}

function applyAnalysisStatus(
  tenantId: string,
  givenNumber: string,
  outcome: PipelineOutcome,
): Promise<void> | undefined {
  if (outcome.status === "paused") return undefined;
  const status = outcome.riskLevel === "GREEN" ? "clean" : "flagged";
  return setInvoiceAnalysisStatus(tenantId, givenNumber, status);
}

// Records one invoice in the ledger; only fetches the detail + analyzes when it's
// new or its hash changed. Returns the outcome, or null when skipped (unchanged).
async function syncOneInvoice(
  tenant: TenantRow,
  row: FortnoxSupplierInvoiceSummary,
): Promise<PipelineOutcome | null> {
  const { created, changed } = await upsertFortnoxInvoice({
    tenantId: tenant.id,
    givenNumber: row.givenNumber,
    invoiceHash: hashSupplierInvoiceSummary(row),
    fortnoxUpdatedAt: row.lastModified ?? null,
  });
  if (!created && !changed) return null;

  const raw = await getFortnoxClient().getSupplierInvoiceRaw({
    tenantId: tenant.id,
    givenNumber: row.givenNumber,
  });
  await sleep(config.sync.throttleMs);

  const invoice = adaptFortnoxSupplierInvoice(raw, tenant.id);
  const outcome = await analyzeAndPersist(invoice, tenant, {
    reanalyze: changed,
  });
  await applyAnalysisStatus(tenant.id, row.givenNumber, outcome);
  return outcome;
}

// Resumable historical backfill for one tenant. Pages from the last checkpoint
// (current_page is the last fully-processed page) over the configured window,
// throttling between Fortnox calls and checkpointing after every page.
export async function runSyncJob(job: FortnoxSyncJobRow): Promise<void> {
  const tenant = await findTenantById(job.tenant_id);
  if (!tenant) {
    await markSyncJobFailed(job.id, `tenant ${job.tenant_id} not found`);
    return;
  }

  try {
    await markSyncJobProcessing(job.id);
    const fromDate = isoDaysAgo(config.sync.historicalDays);
    let page = job.current_page + 1;

    for (;;) {
      const result = await getFortnoxClient().listSupplierInvoicesPage({
        tenantId: tenant.id,
        page,
        limit: config.sync.pageSize,
        fromDate,
      });

      for (const row of result.rows) {
        try {
          await syncOneInvoice(tenant, row);
        } catch (err) {
          logger.warn(
            { err, tenantId: tenant.id, givenNumber: row.givenNumber },
            "Sync skipped an invoice that failed to process",
          );
        }
      }

      await updateSyncJobProgress(job.id, {
        currentPage: page,
        totalPages: result.totalPages,
      });

      if (result.rows.length === 0 || page >= result.totalPages) break;
      page++;
      await sleep(config.sync.throttleMs);
    }

    await markSyncJobCompleted(job.id);
    logger.info(
      { tenantId: tenant.id, jobId: job.id },
      "Historical sync completed",
    );
  } catch (err) {
    await markSyncJobFailed(
      job.id,
      err instanceof Error ? err.message : String(err),
    );
    logger.error(
      { err, tenantId: job.tenant_id },
      "Historical sync job failed",
    );
  }
}

// Called fire-and-forget from the OAuth callback. Enqueues a job (idempotent) and
// kicks off processing immediately; the sync-check cron is the safety-net that
// resumes it. Swallows its own errors so the detached promise can never produce
// an unhandled rejection.
export async function enqueueHistoricalSync(tenantId: string): Promise<void> {
  try {
    const job = await enqueueSyncJob(tenantId);
    if (!job) {
      logger.info(
        { tenantId },
        "Historical sync already active — not re-enqueued",
      );
      return;
    }
    void runSyncJob(job).catch((err) => {
      logger.error({ err, tenantId }, "Historical sync crashed");
    });
  } catch (err) {
    logger.error({ err, tenantId }, "Failed to enqueue historical sync");
  }
}

// Picks up pending jobs and processing jobs that went stale (the worker died).
async function resumeStuckJobs(): Promise<number> {
  const stuckBefore = new Date(
    Date.now() - config.sync.stuckMinutes * 60 * 1000,
  ).toISOString();
  const jobs = await getResumableSyncJobs(stuckBefore);
  for (const job of jobs) {
    await runSyncJob(job);
  }
  return jobs.length;
}

// Webhook-drop safety net: re-fetches each active tenant's invoices modified since
// our watermark and analyzes the new/changed ones (the hash gate skips the rest).
async function pollRecentChanges(): Promise<{
  tenants: number;
  analyzed: number;
}> {
  const tenantIds = await listActiveScanTenants();
  let analyzed = 0;

  for (const tenantId of tenantIds) {
    const tenant = await findTenantById(tenantId);
    if (!tenant) continue;
    const watermark = await getSyncWatermark(tenantId);
    let page = 1;

    for (;;) {
      const result = await getFortnoxClient().listSupplierInvoicesPage({
        tenantId,
        page,
        limit: config.sync.pageSize,
        lastModified: watermark ?? undefined,
      });

      for (const row of result.rows) {
        try {
          const outcome = await syncOneInvoice(tenant, row);
          if (outcome && outcome.status === "analyzed") analyzed++;
        } catch (err) {
          logger.warn(
            { err, tenantId, givenNumber: row.givenNumber },
            "Poll skipped an invoice that failed to process",
          );
        }
      }

      if (result.rows.length === 0 || page >= result.totalPages) break;
      page++;
      await sleep(config.sync.throttleMs);
    }
  }

  return { tenants: tenantIds.length, analyzed };
}

// The sync-check cron entry point: resume hung historical jobs, then poll active
// tenants for invoices a dropped webhook may have missed.
export async function processSyncCheck(): Promise<{
  resumed: number;
  polledTenants: number;
  analyzed: number;
}> {
  const resumed = await resumeStuckJobs();
  const poll = await pollRecentChanges();
  logger.info(
    { resumed, polledTenants: poll.tenants, analyzed: poll.analyzed },
    "Sync-check completed",
  );
  return { resumed, polledTenants: poll.tenants, analyzed: poll.analyzed };
}
