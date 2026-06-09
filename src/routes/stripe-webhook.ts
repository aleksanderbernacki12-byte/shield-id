import { Router } from "express";
import Stripe from "stripe";
import { config } from "../lib/config";
import { logger } from "../lib/logger";
import {
  linkStripeSubscription,
  setStatusByStripeSubscription,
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
        const updated = await linkStripeSubscription(
          tenantId,
          FORTNOX_PLATFORM,
          {
            subscriptionId: idOf(session.subscription),
            customerId: idOf(session.customer),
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
      // resolve by the stored subscription id and mark subscribed, mirroring
      // checkout.session.completed. This un-pauses a tenant whose earlier payment
      // failed once the retry finally succeeds.
      case "invoice.paid": {
        const subscriptionId = subscriptionIdFromEvent(event);
        if (!subscriptionId) {
          logger.warn(
            { eventId: event.id, type: event.type },
            "Stripe invoice.paid without a subscription id",
          );
          break;
        }
        const updated = await setStatusByStripeSubscription(
          subscriptionId,
          "subscribed",
        );
        if (updated === 0) {
          logger.warn(
            { subscriptionId },
            "Stripe invoice.paid: no integration matched subscription",
          );
        } else {
          logger.info({ subscriptionId }, "Stripe invoice paid → subscribed");
        }
        break;
      }

      case "customer.subscription.deleted":
      case "invoice.payment_failed": {
        const subscriptionId = subscriptionIdFromEvent(event);
        if (!subscriptionId) {
          logger.warn(
            { eventId: event.id, type: event.type },
            "Stripe deactivation event without a subscription id",
          );
          break;
        }
        const updated = await setStatusByStripeSubscription(
          subscriptionId,
          "paused",
        );
        if (updated === 0) {
          logger.warn(
            { subscriptionId, type: event.type },
            "Stripe deactivation: no integration matched subscription",
          );
        } else {
          logger.info(
            { subscriptionId, type: event.type },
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
