import { Router } from "express";
import { config } from "../lib/config";
import { logger } from "../lib/logger";
import { verifyFortnoxSignature } from "../lib/crypto";
import { adaptFortnoxInvoice } from "../adapters/fortnox";
import { findCachedAudit } from "../lib/idempotency";
import { analyzeInvoice } from "../core/detection/engine";
import { buildMagicLinkUrl, generateMagicLink } from "../lib/magic-link";
import { extractPdfMetadata } from "../lib/pdf-extractor";
import { getFortnoxClient } from "../services/fortnox";
import { getSmsProvider } from "../services/sms";
import {
  bumpDetectedVendorCount,
  findIntegration,
  findTenantByOrgNumber,
  insertInvoiceAudit,
  recordBankAccount,
  recordPdfFingerprint,
  setMagicLink,
  upsertVendor,
} from "../db/queries";
import type {
  DetectionResult,
  FortnoxWebhookPayload,
  TenantRow,
  UniversalInvoice,
} from "../types";

export const webhookRouter = Router();

const SOFT_LOCK_STATUS = "Ej klar";
const FORTNOX_PLATFORM = "fortnox";

async function applySideEffects(
  result: DetectionResult,
  invoice: UniversalInvoice,
  tenant: TenantRow,
  auditId: string,
): Promise<void> {
  const fortnox = getFortnoxClient();

  if (result.riskLevel === "RED") {
    // Soft-lock keeps the invoice out of the payment file.
    await fortnox.setInvoiceStatus({
      tenantId: tenant.id,
      externalInvoiceId: invoice.externalInvoiceId,
      status: SOFT_LOCK_STATUS,
    });

    const link = generateMagicLink();
    await setMagicLink(auditId, link.tokenHash, link.expiresAt);

    await getSmsProvider().sendSms({
      to: tenant.admin_phone,
      body:
        `Shield-ID: Misstänkt faktura från ${invoice.vendor.name} ` +
        `(${invoice.amount} ${invoice.currency}) har låsts. Granska: ${buildMagicLinkUrl(link.token)}`,
    });
    return;
  }

  if (result.riskLevel === "YELLOW") {
    // Silent warning — tag the invoice but do not block.
    await fortnox.addInvoiceComment({
      tenantId: tenant.id,
      externalInvoiceId: invoice.externalInvoiceId,
      comment: `Shield-ID: ${result.reasoning}`,
    });
  }
}

webhookRouter.post("/fortnox", async (req, res) => {
  try {
    // req.body is the raw Buffer (express.raw) — required for signature verification.
    const rawBody = req.body as Buffer;
    // Fortnox sends X-Fortnox-Signature in production; X-Request-Signature is the
    // legacy header still used by existing integrations/tests.
    const signature =
      req.header("X-Fortnox-Signature") ?? req.header("X-Request-Signature");
    if (
      config.requireWebhookSignature &&
      !verifyFortnoxSignature(
        rawBody.toString("utf8"),
        signature,
        config.fortnox.webhookSecret,
      )
    ) {
      logger.warn("Rejected Fortnox webhook: invalid signature");
      return res.status(401).json({ error: "invalid signature" });
    }

    const payload = JSON.parse(
      rawBody.toString("utf8"),
    ) as FortnoxWebhookPayload;

    const tenant = await findTenantByOrgNumber(payload.tenantOrgNumber);
    if (!tenant) {
      logger.warn(
        { orgNumber: payload.tenantOrgNumber },
        "Unknown tenant for webhook",
      );
      return res.status(404).json({ error: "unknown tenant" });
    }

    const invoice = adaptFortnoxInvoice(payload, tenant.id);

    // Idempotency: an already-audited invoice returns its cached result; no AI,
    // no external calls (CLAUDE.md §8).
    const cached = await findCachedAudit(tenant.id, invoice.externalInvoiceId);
    if (cached) {
      logger.info(
        { externalInvoiceId: invoice.externalInvoiceId },
        "Duplicate webhook, returning cached audit",
      );
      return res.status(200).json({
        riskLevel: cached.risk_level,
        auditId: cached.id,
        cached: true,
      });
    }

    // Subscription gate: a paused tenant (expired trial, day 17+) is kept out of
    // processing entirely — no AI, no Fortnox writes. Checked after idempotency
    // so duplicates still get their cached audit. Missing integration fails open
    // (onboarding tenants must not be dropped). grace/trial/subscribed proceed.
    const integration = await findIntegration(tenant.id, FORTNOX_PLATFORM);
    if (integration?.subscription_status === "paused") {
      logger.info(
        { tenantId: tenant.id, externalInvoiceId: invoice.externalInvoiceId },
        "Skipping webhook for paused tenant",
      );
      return res.status(200).json({ status: "paused", processed: false });
    }

    const { vendor, created } = await upsertVendor({
      tenantId: tenant.id,
      externalVendorId: invoice.vendor.externalVendorId,
      name: invoice.vendor.name,
      orgNumber: invoice.vendor.orgNumber,
    });

    // Best-effort PDF metadata enrichment. The PDF is the authoritative source
    // for Creator/Producer; the JSON webhook fields (PdfCreator/PdfProducer) are
    // a fallback for when the download or parse fails.
    let enrichedInvoice = invoice;
    try {
      const pdfBuffer = await getFortnoxClient().getInvoicePdf({
        tenantId: tenant.id,
        externalInvoiceId: invoice.externalInvoiceId,
      });
      const extracted = await extractPdfMetadata(pdfBuffer);
      if (extracted.creator ?? extracted.producer) {
        enrichedInvoice = { ...invoice, pdfMetadata: extracted };
      }
    } catch (err) {
      logger.warn(
        { err, externalInvoiceId: invoice.externalInvoiceId },
        "PDF metadata extraction failed, proceeding with JSON fallback",
      );
    }

    const result = await analyzeInvoice(enrichedInvoice, vendor.id);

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
    });

    // Lost the concurrent-duplicate race — the winning worker owns the side effects.
    if (duplicate || !audit) {
      return res
        .status(200)
        .json({ riskLevel: result.riskLevel, cached: true });
    }

    // A genuinely-new supplier grows the tenant's unique-vendor count and may
    // bump the pricing tier. Only on a real new vendor + non-duplicate audit.
    if (created) {
      await bumpDetectedVendorCount(tenant.id, FORTNOX_PLATFORM);
    }

    // Append-only history for future comparisons. A changed account is recorded
    // as suspicious until an admin approves it via the magic link.
    await recordBankAccount({
      tenantId: tenant.id,
      vendorId: vendor.id,
      accountType: enrichedInvoice.bankAccount.type,
      accountNumber: enrichedInvoice.bankAccount.number,
      trustLevel: result.signals.bankAccountChanged ? "suspicious" : "trusted",
    });
    if (enrichedInvoice.pdfMetadata) {
      await recordPdfFingerprint({
        tenantId: tenant.id,
        vendorId: vendor.id,
        creator: enrichedInvoice.pdfMetadata.creator,
        producer: enrichedInvoice.pdfMetadata.producer,
        layoutHash: enrichedInvoice.pdfMetadata.layoutHash,
      });
    }

    await applySideEffects(result, enrichedInvoice, tenant, audit.id);

    return res
      .status(200)
      .json({ riskLevel: result.riskLevel, auditId: audit.id });
  } catch (error) {
    logger.error({ err: error }, "Webhook processing failed");
    return res.status(500).json({ error: "internal error" });
  }
});
