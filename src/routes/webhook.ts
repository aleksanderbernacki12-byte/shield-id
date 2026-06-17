import { Router } from "express";
import { config } from "../lib/config";
import { logger } from "../lib/logger";
import { verifyFortnoxSignature } from "../lib/crypto";
import { adaptFortnoxInvoice } from "../adapters/fortnox";
import { analyzeAndPersist } from "../services/fortnox/pipeline";
import { findTenantByOrgNumber } from "../db/queries";
import type { FortnoxWebhookPayload } from "../types";

export const webhookRouter = Router();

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

    // The full analysis pipeline (idempotency → paused gate → analyze → audit →
    // side effects) lives in analyzeAndPersist, shared with the notification
    // webhook and the background sync.
    const outcome = await analyzeAndPersist(invoice, tenant, {
      useAi: true,
      notify: true,
    });

    if (outcome.status === "cached") {
      logger.info(
        { externalInvoiceId: invoice.externalInvoiceId },
        "Duplicate webhook, returning cached audit",
      );
      return res.status(200).json({
        riskLevel: outcome.riskLevel,
        auditId: outcome.auditId,
        cached: true,
      });
    }
    if (outcome.status === "paused") {
      return res.status(200).json({ status: "paused", processed: false });
    }
    if (outcome.status === "duplicate") {
      return res
        .status(200)
        .json({ riskLevel: outcome.riskLevel, cached: true });
    }
    return res
      .status(200)
      .json({ riskLevel: outcome.riskLevel, auditId: outcome.auditId });
  } catch (error) {
    logger.error({ err: error }, "Webhook processing failed");
    return res.status(500).json({ error: "internal error" });
  }
});
