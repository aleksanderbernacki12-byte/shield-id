import express, { Router } from "express";
import type { RequestHandler } from "express";
import { config } from "../lib/config";
import { logger } from "../lib/logger";
import { setSubscriptionStatus } from "../db/queries";
import { processPendingScans } from "../services/fortnox/retry-scan";
import { processSubscriptionLifecycle } from "../services/fortnox/subscription-lifecycle";
import { processSyncCheck } from "../services/fortnox/sync";
import type { SubscriptionStatus } from "../types";

export const internalRouter = Router();

const FORTNOX_PLATFORM = "fortnox";

// Gate for internal cron endpoints: the caller must present CRON_SECRET, either
// as the x-cron-secret header or as Authorization: Bearer <secret> (the latter is
// what the Supabase pg_cron/pg_net jobs send). Fails closed — an unset secret
// rejects everything so a misconfigured deploy can't leave the endpoint open.
const requireCronSecret: RequestHandler = (req, res, next) => {
  const authHeader = req.header("authorization");
  const bearer = authHeader?.startsWith("Bearer ")
    ? authHeader.slice("Bearer ".length)
    : undefined;
  const provided = req.header("x-cron-secret") ?? bearer;
  if (!config.cronSecret || provided !== config.cronSecret) {
    logger.warn("Rejected internal cron call: invalid cron secret");
    return res.status(401).json({ error: "unauthorized" });
  }
  next();
};

internalRouter.get(
  "/cron/retry-scans",
  requireCronSecret,
  async (_req, res) => {
    try {
      const processed = await processPendingScans();
      return res.status(200).json({ status: "ok", processed });
    } catch (error) {
      logger.error({ err: error }, "Cron retry-scans failed");
      return res.status(500).json({ error: "internal error" });
    }
  },
);

internalRouter.get(
  "/cron/subscription-sweep",
  requireCronSecret,
  async (_req, res) => {
    try {
      const { movedToGrace, movedToPaused } =
        await processSubscriptionLifecycle();
      return res
        .status(200)
        .json({ status: "ok", movedToGrace, movedToPaused });
    } catch (error) {
      logger.error({ err: error }, "Cron subscription-sweep failed");
      return res.status(500).json({ error: "internal error" });
    }
  },
);

// Background scanning safety-net (triggered hourly by Railway Cron): resume hung
// historical syncs from their last checkpoint, then poll active tenants for
// invoices a dropped webhook may have missed.
internalRouter.get("/jobs/sync-check", requireCronSecret, async (_req, res) => {
  try {
    const { resumed, polledTenants, analyzed } = await processSyncCheck();
    return res
      .status(200)
      .json({ status: "ok", resumed, polledTenants, analyzed });
  } catch (error) {
    logger.error({ err: error }, "Cron sync-check failed");
    return res.status(500).json({ error: "internal error" });
  }
});

// Sets a tenant's subscription to a fixed target status from a billing webhook
// or admin action. activate (→ 'subscribed') lifts a paused tenant and resumes
// processing; deactivate (→ 'paused') stops processing on a billing lapse. The
// payment integration that calls these is out of scope here.
function setStatusHandler(target: SubscriptionStatus): RequestHandler {
  return async (req, res) => {
    try {
      const tenantId = (req.body as { tenantId?: unknown }).tenantId;
      if (typeof tenantId !== "string" || tenantId.length === 0) {
        return res.status(400).json({ error: "missing tenantId" });
      }

      const updated = await setSubscriptionStatus(
        tenantId,
        FORTNOX_PLATFORM,
        target,
      );
      if (updated === 0) {
        return res.status(404).json({ error: "integration not found" });
      }

      logger.info({ tenantId, status: target }, "Subscription status changed");
      return res
        .status(200)
        .json({ status: "ok", tenantId, subscriptionStatus: target });
    } catch (error) {
      logger.error({ err: error }, "Subscription status change failed");
      return res.status(500).json({ error: "internal error" });
    }
  };
}

internalRouter.post(
  "/subscriptions/activate",
  requireCronSecret,
  express.json(),
  setStatusHandler("subscribed"),
);

internalRouter.post(
  "/subscriptions/deactivate",
  requireCronSecret,
  express.json(),
  setStatusHandler("paused"),
);
