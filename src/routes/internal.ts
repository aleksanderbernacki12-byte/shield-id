import { Router } from "express";
import type { RequestHandler } from "express";
import { config } from "../lib/config";
import { logger } from "../lib/logger";
import { processPendingScans } from "../services/fortnox/retry-scan";
import { processSubscriptionLifecycle } from "../services/fortnox/subscription-lifecycle";

export const internalRouter = Router();

// Gate for internal cron endpoints: the caller must present x-cron-secret
// matching CRON_SECRET. Fails closed — an unset secret rejects everything so a
// misconfigured deploy can't leave the endpoint open.
const requireCronSecret: RequestHandler = (req, res, next) => {
  const provided = req.header("x-cron-secret");
  if (!config.cronSecret || provided !== config.cronSecret) {
    logger.warn("Rejected internal cron call: invalid x-cron-secret");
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
