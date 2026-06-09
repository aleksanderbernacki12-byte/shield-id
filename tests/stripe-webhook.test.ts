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
  setStatusByStripeSubscription,
} from "../src/db/queries";

const { WEBHOOK_SECRET } = vi.hoisted(() => ({
  WEBHOOK_SECRET: "whsec_test_123",
}));

vi.mock("../src/db/queries", () => ({
  linkStripeSubscription: vi.fn(),
  setStatusByStripeSubscription: vi.fn(),
}));
vi.mock("../src/lib/config", () => ({
  config: { stripe: { secretKey: "sk_test_x", webhookSecret: WEBHOOK_SECRET } },
}));

const link = vi.mocked(linkStripeSubscription);
const setStatus = vi.mocked(setStatusByStripeSubscription);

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
  setStatus.mockResolvedValue(1);
});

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
    });
    expect(setStatus).not.toHaveBeenCalled();
  });

  it("invoice.paid → re-subscribes by the invoice's subscription id", async () => {
    const payload = eventBody("invoice.paid", {
      id: "in_2",
      subscription: "sub_789",
    });

    const res = await post(payload, sign(payload));

    expect(res.status).toBe(200);
    expect(setStatus).toHaveBeenCalledWith("sub_789", "subscribed");
    expect(link).not.toHaveBeenCalled();
  });

  it("customer.subscription.deleted → pauses the matched integration", async () => {
    const payload = eventBody("customer.subscription.deleted", {
      id: "sub_123",
      object: "subscription",
    });

    const res = await post(payload, sign(payload));

    expect(res.status).toBe(200);
    expect(setStatus).toHaveBeenCalledWith("sub_123", "paused");
    expect(link).not.toHaveBeenCalled();
  });

  it("invoice.payment_failed → pauses by the invoice's subscription id", async () => {
    const payload = eventBody("invoice.payment_failed", {
      id: "in_1",
      subscription: "sub_456",
    });

    const res = await post(payload, sign(payload));

    expect(res.status).toBe(200);
    expect(setStatus).toHaveBeenCalledWith("sub_456", "paused");
  });

  it("rejects a forged signature with 400 and touches nothing", async () => {
    const payload = eventBody("checkout.session.completed", {
      client_reference_id: "tenant-1",
    });

    const res = await post(payload, "t=123,v1=deadbeef");

    expect(res.status).toBe(400);
    expect(link).not.toHaveBeenCalled();
    expect(setStatus).not.toHaveBeenCalled();
  });

  it("rejects a signature made with the wrong secret with 400", async () => {
    const payload = eventBody("customer.subscription.deleted", { id: "sub_x" });

    const res = await post(payload, sign(payload, "whsec_wrong"));

    expect(res.status).toBe(400);
    expect(setStatus).not.toHaveBeenCalled();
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
    expect(setStatus).not.toHaveBeenCalled();
  });
});
