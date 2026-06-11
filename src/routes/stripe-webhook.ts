import { Router } from "express";
import Stripe from "stripe";
import { config } from "../lib/config";
import { logger } from "../lib/logger";
import {
  linkStripeSubscription,
  updateBillingByStripeRef,
} from "../db/queries";

export const stripeWebhookRouter = Router();

// Stripe subscriptions always link to the tenant's Fortnox integration row.
const FORTNOX_PLATFORM = "fortnox";

let stripe: Stripe.Stripe | undefined;
function getStripe(): Stripe.Stripe {
  // The placeholder key is only to satisfy the constructor — webhook signature
  // verification (constructEvent) uses the webhook secret, not the API key.
  if (!stripe) stripe = new Stripe(config.stripe.secretKey || "sk_placeholder");
  return stripe;
}

// Inferred so we don't depend on the Stripe.* type namespace (not exposed at the
// top level under nodenext/CJS resolution).
type StripeEvent = ReturnType<Stripe.Stripe["webhooks"]["constructEvent"]>;

// Normalizes a Stripe "expandable" field (id string or full object) to its id.
function idOf(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const id = (value as { id?: unknown }).id;
    if (typeof id === "string") return id;
  }
  return null;
}

// The Stripe subscription id carried by the two deactivation events:
// customer.subscription.deleted (the object IS the subscription) and
// invoice.payment_failed (the invoice references its subscription).
function subscriptionIdFromEvent(event: StripeEvent): string | null {
  const object = event.data.object as unknown as Record<string, unknown>;
  if (event.type === "customer.subscription.deleted") return idOf(object);
  return idOf(object.subscription);
}

// Customer id fallback — both subscriptions and invoices carry `customer`.
function customerIdFromEvent(event: StripeEvent): string | null {
  const object = event.data.object as unknown as Record<string, unknown>;
  return idOf(object.customer);
}

// Billing-period end from an invoice payload: the latest line period end (epoch
// seconds), falling back to the invoice-level period_end. Derived offline from
// the webhook body — no extra Stripe API call.
function periodEndFromInvoice(event: StripeEvent): string | null {
  const object = event.data.object as unknown as {
    period_end?: unknown;
    lines?: { data?: { period?: { end?: unknown } }[] };
  };
  let maxEpoch = 0;
  for (const line of object.lines?.data ?? []) {
    const end = line.period?.end;
    if (typeof end === "number" && end > maxEpoch) maxEpoch = end;
  }
  if (maxEpoch === 0 && typeof object.period_end === "number") {
    maxEpoch = object.period_end;
  }
  return maxEpoch > 0 ? new Date(maxEpoch * 1000).toISOString() : null;
}

// The checkout payload carries no period end — it must be retrieved from the
// subscription. Real API call, so it follows the project's mocking rule
// (CLAUDE.md §8): only when USE_REAL_APIS=true. When skipped or failing we
// return null and the first invoice.paid fills current_period_end instead.
// Reads both shapes: top-level current_period_end (older API versions) and
// items.data[0].current_period_end (2025+ versions).
async function retrieveCurrentPeriodEnd(
  subscriptionId: string,
): Promise<string | null> {
  if (!config.useRealApis) return null;
  try {
    const subscription = (await getStripe().subscriptions.retrieve(
      subscriptionId,
    )) as unknown as {
      current_period_end?: unknown;
      items?: { data?: { current_period_end?: unknown }[] };
    };
    const epoch =
      typeof subscription.current_period_end === "number"
        ? subscription.current_period_end
        : subscription.items?.data?.find(
            (item) => typeof item.current_period_end === "number",
          )?.current_period_end;
    return typeof epoch === "number"
      ? new Date(epoch * 1000).toISOString()
      : null;
  } catch (err) {
    logger.warn(
      { err, subscriptionId },
      "Could not retrieve subscription period end — invoice.paid will set it",
    );
    return null;
  }
}

// POST /webhooks/stripe — the public billing bridge. Mounted with express.raw,
// so req.body is the exact bytes Stripe signed (required for constructEvent).
stripeWebhookRouter.post("/", async (req, res) => {
  const rawBody = req.body as Buffer;
  const signature = req.header("stripe-signature");

  let event: StripeEvent;
  try {
    event = getStripe().webhooks.constructEvent(
      rawBody,
      signature ?? "",
      config.stripe.webhookSecret,
    );
  } catch (err) {
    logger.warn({ err }, "Rejected Stripe webhook: invalid signature");
    return res.status(400).json({ error: "invalid signature" });
  }

  try {
    switch (event.type) {
      case "checkout.session.completed": {
        const session = event.data.object as unknown as {
          client_reference_id?: string | null;
          subscription?: unknown;
          customer?: unknown;
        };
        const tenantId = session.client_reference_id;
        if (!tenantId) {
          logger.warn(
            { eventId: event.id },
            "Stripe checkout.session.completed without client_reference_id",
          );
          break;
        }
        const subscriptionId = idOf(session.subscription);
        const updated = await linkStripeSubscription(
          tenantId,
          FORTNOX_PLATFORM,
          {
            subscriptionId,
            customerId: idOf(session.customer),
            currentPeriodEnd: subscriptionId
              ? await retrieveCurrentPeriodEnd(subscriptionId)
              : null,
          },
        );
        if (updated === 0) {
          logger.warn(
            { tenantId },
            "Stripe activation: no integration matched",
          );
        } else {
          logger.info({ tenantId }, "Stripe checkout completed → subscribed");
        }
        break;
      }

      // A successful recurring payment keeps (or restores) the subscription —
      // mark subscribed and advance current_period_end from the invoice's line
      // periods. This un-pauses a tenant whose earlier payment failed once the
      // retry finally succeeds. Matched by subscription id, falling back to
      // customer id when the invoice carries no subscription reference.
      case "invoice.paid": {
        const ref = {
          subscriptionId: subscriptionIdFromEvent(event),
          customerId: customerIdFromEvent(event),
        };
        if (!ref.subscriptionId && !ref.customerId) {
          logger.warn(
            { eventId: event.id, type: event.type },
            "Stripe invoice.paid without subscription or customer id",
          );
          break;
        }
        const updated = await updateBillingByStripeRef(ref, {
          status: "subscribed",
          currentPeriodEnd: periodEndFromInvoice(event),
        });
        if (updated === 0) {
          logger.warn({ ref }, "Stripe invoice.paid: no integration matched");
        } else {
          logger.info({ ref }, "Stripe invoice paid → subscribed");
        }
        break;
      }

      case "customer.subscription.deleted":
      case "invoice.payment_failed": {
        const ref = {
          subscriptionId: subscriptionIdFromEvent(event),
          customerId: customerIdFromEvent(event),
        };
        if (!ref.subscriptionId && !ref.customerId) {
          logger.warn(
            { eventId: event.id, type: event.type },
            "Stripe deactivation event without subscription or customer id",
          );
          break;
        }
        const updated = await updateBillingByStripeRef(ref, {
          status: "paused",
        });
        if (updated === 0) {
          logger.warn(
            { ref, type: event.type },
            "Stripe deactivation: no integration matched",
          );
        } else {
          logger.info(
            { ref, type: event.type },
            "Stripe subscription ended → paused",
          );
        }
        break;
      }

      default:
        logger.info({ type: event.type }, "Ignoring unhandled Stripe event");
    }

    // Always 200 on a verified event so Stripe stops retrying.
    return res.status(200).json({ received: true });
  } catch (error) {
    logger.error({ err: error }, "Stripe webhook processing failed");
    return res.status(500).json({ error: "internal error" });
  }
});
