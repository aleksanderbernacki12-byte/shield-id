/**
 * POST /webhooks/stripe: real Stripe signature verification (constructEvent) +
 * event routing to the subscription status changes. The DB layer is mocked; the
 * real router runs. Signatures are produced with Stripe's own
 * generateTestHeaderString (offline HMAC, no network).
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import Stripe from "stripe";
import { stripeWebhookRouter } from "../src/routes/stripe-webhook";
import {
  linkStripeSubscription,
  updateBillingByStripeRef,
} from "../src/db/queries";

const { WEBHOOK_SECRET } = vi.hoisted(() => ({
  WEBHOOK_SECRET: "whsec_test_123",
}));

vi.mock("../src/db/queries", () => ({
  linkStripeSubscription: vi.fn(),
  updateBillingByStripeRef: vi.fn(),
}));
vi.mock("../src/lib/config", () => ({
  // useRealApis=false keeps the checkout-time subscriptions.retrieve skipped —
  // tests stay offline; current_period_end then comes from invoice.paid.
  config: {
    useRealApis: false,
    stripe: { secretKey: "sk_test_x", webhookSecret: WEBHOOK_SECRET },
  },
}));

const link = vi.mocked(linkStripeSubscription);
const updateBilling = vi.mocked(updateBillingByStripeRef);

const stripe = new Stripe("sk_test_x");

const app = express();
app.use("/webhooks/stripe", express.raw({ type: "*/*" }), stripeWebhookRouter);

function eventBody(type: string, object: unknown): string {
  return JSON.stringify({
    id: "evt_test",
    object: "event",
    type,
    data: { object },
  });
}

function sign(payload: string, secret = WEBHOOK_SECRET): string {
  return stripe.webhooks.generateTestHeaderString({ payload, secret });
}

function post(payload: string, signature: string) {
  return request(app)
    .post("/webhooks/stripe")
    .set("Content-Type", "application/json")
    .set("stripe-signature", signature)
    .send(payload);
}

beforeEach(() => {
  vi.clearAllMocks();
  link.mockResolvedValue(1);
  updateBilling.mockResolvedValue(1);
});

// 2026-07-15T00:00:00Z in epoch seconds — the billing-period end used in payloads.
const PERIOD_END_EPOCH = 1784073600;
const PERIOD_END_ISO = new Date(PERIOD_END_EPOCH * 1000).toISOString();

describe("POST /webhooks/stripe", () => {
  it("checkout.session.completed → marks the tenant subscribed", async () => {
    const payload = eventBody("checkout.session.completed", {
      id: "cs_1",
      client_reference_id: "tenant-1",
      subscription: "sub_123",
      customer: "cus_123",
    });

    const res = await post(payload, sign(payload));

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true });
    expect(link).toHaveBeenCalledWith("tenant-1", "fortnox", {
      subscriptionId: "sub_123",
      customerId: "cus_123",
      // useRealApis=false in the test config skips the subscriptions.retrieve.
      currentPeriodEnd: null,
    });
    expect(updateBilling).not.toHaveBeenCalled();
  });

  it("invoice.paid → re-subscribes and advances current_period_end from the line periods", async () => {
    const payload = eventBody("invoice.paid", {
      id: "in_2",
      subscription: "sub_789",
      customer: "cus_789",
      lines: {
        data: [
          { period: { start: 1, end: PERIOD_END_EPOCH - 1000 } },
          { period: { start: 1, end: PERIOD_END_EPOCH } },
        ],
      },
    });

    const res = await post(payload, sign(payload));

    expect(res.status).toBe(200);
    expect(updateBilling).toHaveBeenCalledWith(
      { subscriptionId: "sub_789", customerId: "cus_789" },
      { status: "subscribed", currentPeriodEnd: PERIOD_END_ISO },
    );
    expect(link).not.toHaveBeenCalled();
  });

  it("invoice.paid without subscription id → matches via the customer id fallback", async () => {
    const payload = eventBody("invoice.paid", {
      id: "in_3",
      customer: "cus_only",
      period_end: PERIOD_END_EPOCH,
    });

    const res = await post(payload, sign(payload));

    expect(res.status).toBe(200);
    expect(updateBilling).toHaveBeenCalledWith(
      { subscriptionId: null, customerId: "cus_only" },
      { status: "subscribed", currentPeriodEnd: PERIOD_END_ISO },
    );
  });

  it("customer.subscription.deleted → pauses the matched integration", async () => {
    const payload = eventBody("customer.subscription.deleted", {
      id: "sub_123",
      object: "subscription",
      customer: "cus_123",
    });

    const res = await post(payload, sign(payload));

    expect(res.status).toBe(200);
    expect(updateBilling).toHaveBeenCalledWith(
      { subscriptionId: "sub_123", customerId: "cus_123" },
      { status: "paused" },
    );
    expect(link).not.toHaveBeenCalled();
  });

  it("invoice.payment_failed → pauses by the invoice's subscription id", async () => {
    const payload = eventBody("invoice.payment_failed", {
      id: "in_1",
      subscription: "sub_456",
      customer: "cus_456",
    });

    const res = await post(payload, sign(payload));

    expect(res.status).toBe(200);
    expect(updateBilling).toHaveBeenCalledWith(
      { subscriptionId: "sub_456", customerId: "cus_456" },
      { status: "paused" },
    );
  });

  it("rejects a forged signature with 400 and touches nothing", async () => {
    const payload = eventBody("checkout.session.completed", {
      client_reference_id: "tenant-1",
    });

    const res = await post(payload, "t=123,v1=deadbeef");

    expect(res.status).toBe(400);
    expect(link).not.toHaveBeenCalled();
    expect(updateBilling).not.toHaveBeenCalled();
  });

  it("rejects a signature made with the wrong secret with 400", async () => {
    const payload = eventBody("customer.subscription.deleted", { id: "sub_x" });

    const res = await post(payload, sign(payload, "whsec_wrong"));

    expect(res.status).toBe(400);
    expect(updateBilling).not.toHaveBeenCalled();
  });

  it("acknowledges checkout without client_reference_id but does nothing", async () => {
    const payload = eventBody("checkout.session.completed", {
      id: "cs_1",
      subscription: "sub_1",
    });

    const res = await post(payload, sign(payload));

    expect(res.status).toBe(200);
    expect(link).not.toHaveBeenCalled();
  });

  it("acknowledges and ignores unhandled event types", async () => {
    const payload = eventBody("customer.created", { id: "cus_1" });

    const res = await post(payload, sign(payload));

    expect(res.status).toBe(200);
    expect(link).not.toHaveBeenCalled();
    expect(updateBilling).not.toHaveBeenCalled();
  });
});
