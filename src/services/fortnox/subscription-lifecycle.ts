import {
  getAdminPhonesForTenants,
  graceExpiredTrials,
  pauseExpiredIntegrations,
} from "../../db/queries";
import { getSmsProvider } from "../sms";
import { logger } from "../../lib/logger";

// Grace window after the 14-day trial ends: days 15-16. Beyond this → paused.
const GRACE_PERIOD_MS = 2 * 24 * 60 * 60 * 1000;

const GRACE_SMS =
  "Shield-ID: Din kostnadsfria testperiod har gått ut. Du har 2 dagar kvar " +
  "innan fakturaskyddet pausas — uppgradera för att hålla skyddet aktivt.";
const PAUSED_SMS =
  "Shield-ID: Ditt fakturaskydd är nu pausat. Inkommande fakturor granskas " +
  "inte längre. Aktivera ett abonnemang för att återuppta skyddet.";

// Background sweep: moves integrations through the trial → grace → paused
// lifecycle based on trial_ends_at, and notifies each tenant's admin once per
// transition. `subscribed` is never touched.
export async function processSubscriptionLifecycle(): Promise<{
  movedToGrace: number;
  movedToPaused: number;
}> {
  // Pause first so a trial already past the grace window moves straight to
  // paused and can't be picked up by the grace sweep in the same run.
  const pausedTenantIds = await pauseExpiredIntegrations(GRACE_PERIOD_MS);
  const graceTenantIds = await graceExpiredTrials(GRACE_PERIOD_MS);

  // The status filters guarantee each tenant is moved at most once per
  // transition, so these notifications fire exactly once per transition.
  await notifyTransition(pausedTenantIds, PAUSED_SMS);
  await notifyTransition(graceTenantIds, GRACE_SMS);

  logger.info(
    {
      movedToGrace: graceTenantIds.length,
      movedToPaused: pausedTenantIds.length,
    },
    "Processed subscription lifecycle sweep",
  );
  return {
    movedToGrace: graceTenantIds.length,
    movedToPaused: pausedTenantIds.length,
  };
}

// Best-effort SMS — notifications must never abort or roll back the sweep (the
// status transition is already committed). A failed lookup or send is logged.
async function notifyTransition(
  tenantIds: string[],
  body: string,
): Promise<void> {
  if (tenantIds.length === 0) return;
  try {
    const contacts = await getAdminPhonesForTenants(tenantIds);
    const sms = getSmsProvider();
    for (const contact of contacts) {
      try {
        await sms.sendSms({ to: contact.admin_phone, body });
      } catch (error) {
        logger.error(
          { err: error, tenantId: contact.id },
          "Lifecycle SMS send failed",
        );
      }
    }
  } catch (error) {
    logger.error({ err: error }, "Lifecycle notification lookup failed");
  }
}
