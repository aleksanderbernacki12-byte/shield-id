import { logger } from "../../lib/logger";
import { findCachedAudit } from "../../lib/idempotency";
import { analyzeInvoice } from "../../core/detection/engine";
import { detectDuplicateFactor, escalate } from "../../core/risk/rules";
import { buildMagicLinkUrl, generateMagicLink } from "../../lib/magic-link";
import { extractPdfMetadata } from "../../lib/pdf-extractor";
import { getFortnoxClient } from "./index";
import { getSmsProvider } from "../sms";
import { notifyVerificationLink } from "../notifications";
import {
  bumpDetectedVendorCount,
  findIntegration,
  findRecentInvoicesForVendor,
  insertInvoiceAudit,
  markSideEffectsApplied,
  recordBankAccount,
  recordPdfFingerprint,
  setMagicLink,
  updateInvoiceAuditAnalysis,
  upsertVendor,
} from "../../db/queries";
import type {
  DetectionResult,
  RiskFactor,
  RiskLevel,
  TenantRow,
  UniversalInvoice,
} from "../../types";

const SOFT_LOCK_STATUS = "Ej klar";
const FORTNOX_PLATFORM = "fortnox";
// Duplicate-billing lookback window for the deterministic duplicate check.
const DUPLICATE_WINDOW_DAYS = 30;

function isoDaysAgo(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

// Runs the detection engine (deterministic signals, plus the AI semantic layer
// when useAi is set) and the duplicate check, composing the final risk level +
// structured risk factors. This is the single analysis step the pipeline persists.
async function runAnalysis(
  invoice: UniversalInvoice,
  vendorId: string,
  useAi: boolean,
): Promise<DetectionResult> {
  const detection = await analyzeInvoice(invoice, vendorId, { useAi });

  const recent = await findRecentInvoicesForVendor(
    invoice.tenantId,
    vendorId,
    isoDaysAgo(DUPLICATE_WINDOW_DAYS),
    invoice.externalInvoiceId,
  );
  const duplicate = detectDuplicateFactor(
    { externalInvoiceId: invoice.externalInvoiceId, amount: invoice.amount },
    recent,
  );

  if (!duplicate) return detection;

  const riskFactors: RiskFactor[] = [...detection.riskFactors, duplicate];
  const riskLevel = escalate(detection.riskLevel, duplicate.severity);
  return {
    ...detection,
    riskLevel,
    reasoning: [detection.reasoning, duplicate.description]
      .filter(Boolean)
      .join(" "),
    riskFactors,
  };
}

// What the shared pipeline did with an invoice, so each caller (webhook routes,
// background sync) can shape its own response/logging.
export type PipelineOutcome =
  | { status: "paused" }
  | { status: "cached"; riskLevel: RiskLevel; auditId: string }
  | { status: "duplicate"; riskLevel: RiskLevel }
  | {
      status: "analyzed";
      riskLevel: RiskLevel;
      auditId: string;
      reanalyzed: boolean;
    };

// Hybrid SMS alert filter — avoids beta-tester alert fatigue. RED always notifies;
// YELLOW only on a large amount or a brand-new vendor; GREEN never.
const YELLOW_SMS_AMOUNT_THRESHOLD = 50000;

function shouldSendSms(
  riskLevel: RiskLevel,
  amount: number,
  vendorCreated: boolean,
): boolean {
  if (riskLevel === "RED") return true;
  if (riskLevel === "YELLOW") {
    return amount >= YELLOW_SMS_AMOUNT_THRESHOLD || vendorCreated;
  }
  return false;
}

function buildSmsBody(
  invoice: UniversalInvoice,
  riskLevel: RiskLevel,
  url: string,
): string {
  const head = `Shield-ID: Fakturan från ${invoice.vendor.name} på ${invoice.amount} ${invoice.currency}`;
  return riskLevel === "RED"
    ? `${head} har flaggats som hög risk och låsts. Granska och åtgärda direkt: ${url}`
    : `${head} har flaggats för granskning. Öppna för att godkänna eller spärra: ${url}`;
}

// Fail-safe: a Twilio outage/timeout/credit error must never block the webhook
// response back to Fortnox — log it and move on (CLAUDE.md §7/§8).
async function sendSmsNotification(
  invoice: UniversalInvoice,
  tenant: TenantRow,
  riskLevel: RiskLevel,
  token: string,
): Promise<void> {
  try {
    await getSmsProvider().sendSms({
      to: tenant.admin_phone,
      body: buildSmsBody(invoice, riskLevel, buildMagicLinkUrl(token)),
    });
  } catch (err) {
    logger.error(
      { err, externalInvoiceId: invoice.externalInvoiceId },
      "SMS notification failed (non-blocking)",
    );
  }
}

// GREEN: nothing. For RED/YELLOW the order is deliberate and re-drive-safe:
//   1. Fortnox state (RED soft-lock / YELLOW comment) — idempotent + retried in the
//      client, so a redelivery can re-assert it. Done first so an early failure here
//      never leaves an orphan token.
//   2. Token + notifications, minted EXACTLY ONCE: when `existingToken` is set (a
//      re-drive), we never re-mint (old SMS links stay valid) and never re-send (the
//      SMS already went out on the pass that minted the token).
//   3. markSideEffectsApplied — the final step; until it lands, a redelivery re-drives.
// SMS is fail-safe (never throws), so an SMS failure does not block step 3.
async function applySideEffects(
  riskLevel: RiskLevel,
  reasoning: string,
  invoice: UniversalInvoice,
  tenant: TenantRow,
  auditId: string,
  opts: {
    notify: boolean;
    vendorCreated: boolean;
    existingToken: string | null;
  },
): Promise<void> {
  if (riskLevel === "GREEN") return;

  const fortnox = getFortnoxClient();

  if (riskLevel === "RED") {
    await fortnox.setInvoiceStatus({
      tenantId: tenant.id,
      externalInvoiceId: invoice.externalInvoiceId,
      status: SOFT_LOCK_STATUS,
    });
  } else {
    // YELLOW: silent Fortnox comment, no soft-lock.
    await fortnox.addInvoiceComment({
      tenantId: tenant.id,
      externalInvoiceId: invoice.externalInvoiceId,
      comment: `Shield-ID: ${reasoning}`,
    });
  }

  if (!opts.existingToken) {
    const link = generateMagicLink();
    await setMagicLink(auditId, link.tokenHash, link.expiresAt);
    notifyVerificationLink({ tenant, invoice, riskLevel, token: link.token });

    // Customer SMS — live webhooks only, gated by the hybrid alert filter.
    if (
      opts.notify &&
      shouldSendSms(riskLevel, invoice.amount, opts.vendorCreated)
    ) {
      await sendSmsNotification(invoice, tenant, riskLevel, link.token);
    }
  }

  await markSideEffectsApplied(auditId);
}

// Best-effort PDF metadata enrichment. The PDF is the authoritative Creator/
// Producer source; the JSON fields are the fallback when download/parse fails.
async function enrichWithPdf(
  invoice: UniversalInvoice,
  tenantId: string,
): Promise<UniversalInvoice> {
  try {
    const pdfBuffer = await getFortnoxClient().getInvoicePdf({
      tenantId,
      externalInvoiceId: invoice.externalInvoiceId,
    });
    const extracted = await extractPdfMetadata(pdfBuffer);
    if (extracted.creator ?? extracted.producer) {
      return { ...invoice, pdfMetadata: extracted };
    }
  } catch (err) {
    logger.warn(
      { err, externalInvoiceId: invoice.externalInvoiceId },
      "PDF metadata extraction failed, proceeding with JSON fallback",
    );
  }
  return invoice;
}

// Append-only history for future comparisons: a changed account is recorded as
// suspicious until an admin approves it via the magic link.
async function recordHistory(
  invoice: UniversalInvoice,
  tenantId: string,
  vendorId: string,
  result: DetectionResult,
): Promise<void> {
  await recordBankAccount({
    tenantId,
    vendorId,
    accountType: invoice.bankAccount.type,
    accountNumber: invoice.bankAccount.number,
    trustLevel: result.signals.bankAccountChanged ? "suspicious" : "trusted",
  });
  if (invoice.pdfMetadata) {
    await recordPdfFingerprint({
      tenantId,
      vendorId,
      creator: invoice.pdfMetadata.creator,
      producer: invoice.pdfMetadata.producer,
      layoutHash: invoice.pdfMetadata.layoutHash,
    });
  }
}

/**
 * The single analysis pipeline shared by the legacy webhook, the notification
 * webhook, and the background sync. Order matches the original webhook exactly so
 * existing behavior (and tests) are preserved:
 *   1. Idempotency first (CLAUDE.md §8) — a cached invoice short-circuits, never
 *      consulting the integration. `reanalyze` bypasses this so a content change
 *      detected by the sync ledger can re-score the invoice.
 *   2. Paused gate — a paused tenant is processed no further.
 *   3. Vendor upsert → PDF enrich → analyze → audit (insert, or UPDATE on a
 *      re-analysis) → vendor-count bump → append history → side effects.
 */
export async function analyzeAndPersist(
  invoice: UniversalInvoice,
  tenant: TenantRow,
  opts: { reanalyze?: boolean; useAi?: boolean; notify?: boolean } = {},
): Promise<PipelineOutcome> {
  const cached = await findCachedAudit(tenant.id, invoice.externalInvoiceId);
  if (cached && !opts.reanalyze) {
    // Redelivery re-drive: a non-GREEN audit whose side effects never completed
    // (e.g. a transient Fortnox failure on the first delivery) gets them re-applied
    // idempotently here — reusing the stored token hash, never re-minting — instead
    // of being permanently stranded by idempotency.
    if (
      cached.risk_level !== "GREEN" &&
      cached.side_effects_applied_at === null
    ) {
      await applySideEffects(
        cached.risk_level,
        cached.ai_reasoning ?? "",
        invoice,
        tenant,
        cached.id,
        {
          notify: opts.notify ?? false,
          vendorCreated: false,
          existingToken: cached.magic_link_token,
        },
      );
    }
    return {
      status: "cached",
      riskLevel: cached.risk_level,
      auditId: cached.id,
    };
  }

  const integration = await findIntegration(tenant.id, FORTNOX_PLATFORM);
  if (integration?.subscription_status === "paused") {
    logger.info(
      { tenantId: tenant.id, externalInvoiceId: invoice.externalInvoiceId },
      "Skipping invoice for paused tenant",
    );
    return { status: "paused" };
  }

  const { vendor, created } = await upsertVendor({
    tenantId: tenant.id,
    externalVendorId: invoice.vendor.externalVendorId,
    name: invoice.vendor.name,
    orgNumber: invoice.vendor.orgNumber,
  });

  const enrichedInvoice = await enrichWithPdf(invoice, tenant.id);
  const result = await runAnalysis(
    enrichedInvoice,
    vendor.id,
    opts.useAi ?? false,
  );

  // Re-analysis of a changed invoice: UPDATE the existing audit in place (never
  // DELETE — stays within the append-only invariant), re-record history, and
  // re-apply side effects so a newly-RED invoice is soft-locked + notified.
  if (cached && opts.reanalyze) {
    await updateInvoiceAuditAnalysis(
      tenant.id,
      enrichedInvoice.externalInvoiceId,
      {
        riskLevel: result.riskLevel,
        aiRiskScore: result.aiRiskScore,
        aiReasoning: result.reasoning,
        amount: enrichedInvoice.amount,
        currency: enrichedInvoice.currency,
        layoutHash: enrichedInvoice.pdfMetadata?.layoutHash ?? null,
        rawPayload: enrichedInvoice.rawPayload,
        riskFactors: result.riskFactors,
      },
    );
    await recordHistory(enrichedInvoice, tenant.id, vendor.id, result);
    await applySideEffects(
      result.riskLevel,
      result.reasoning,
      enrichedInvoice,
      tenant,
      cached.id,
      {
        notify: opts.notify ?? false,
        vendorCreated: created,
        existingToken: null,
      },
    );
    return {
      status: "analyzed",
      riskLevel: result.riskLevel,
      auditId: cached.id,
      reanalyzed: true,
    };
  }

  const { audit, duplicate } = await insertInvoiceAudit({
    tenantId: tenant.id,
    vendorId: vendor.id,
    externalInvoiceId: enrichedInvoice.externalInvoiceId,
    riskLevel: result.riskLevel,
    aiRiskScore: result.aiRiskScore,
    aiReasoning: result.reasoning,
    amount: enrichedInvoice.amount,
    currency: enrichedInvoice.currency,
    layoutHash: enrichedInvoice.pdfMetadata?.layoutHash ?? null,
    rawPayload: enrichedInvoice.rawPayload,
    riskFactors: result.riskFactors,
  });

  // Lost the concurrent-duplicate race — the winner owns the side effects.
  if (duplicate || !audit) {
    return { status: "duplicate", riskLevel: result.riskLevel };
  }

  if (created) {
    await bumpDetectedVendorCount(tenant.id, FORTNOX_PLATFORM);
  }
  await recordHistory(enrichedInvoice, tenant.id, vendor.id, result);
  await applySideEffects(
    result.riskLevel,
    result.reasoning,
    enrichedInvoice,
    tenant,
    audit.id,
    {
      notify: opts.notify ?? false,
      vendorCreated: created,
      existingToken: null,
    },
  );

  return {
    status: "analyzed",
    riskLevel: result.riskLevel,
    auditId: audit.id,
    reanalyzed: false,
  };
}
