import { graceExpiredTrials, pauseExpiredIntegrations } from "../../db/queries";
import { logger } from "../../lib/logger";

// Grace window after the 14-day trial ends: days 15-16. Beyond this → paused.
const GRACE_PERIOD_MS = 2 * 24 * 60 * 60 * 1000;

// Background sweep: moves integrations through the trial → grace → paused
// lifecycle based on trial_ends_at. `subscribed` is never touched.
export async function processSubscriptionLifecycle(): Promise<{
  movedToGrace: number;
  movedToPaused: number;
}> {
  // Pause first so a trial that is already past the grace window moves straight
  // to paused and can't be picked up by the grace sweep in the same run.
  const movedToPaused = await pauseExpiredIntegrations(GRACE_PERIOD_MS);
  const movedToGrace = await graceExpiredTrials(GRACE_PERIOD_MS);

  logger.info(
    { movedToGrace, movedToPaused },
    "Processed subscription lifecycle sweep",
  );
  return { movedToGrace, movedToPaused };
}
