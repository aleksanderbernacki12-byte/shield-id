/**
 * Internal endpoint POST /internal/subscriptions/activate: x-cron-secret auth,
 * tenantId validation, and the subscribed transition. setSubscriptionStatus is
 * mocked (so no DB client loads); the service deps are mocked too.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import { internalRouter } from "../src/routes/internal";
import { setSubscriptionStatus } from "../src/db/queries";

const { CRON_SECRET } = vi.hoisted(() => ({ CRON_SECRET: "cron-secret-123" }));

vi.mock("../src/db/queries", () => ({
  setSubscriptionStatus: vi.fn(),
}));
vi.mock("../src/services/fortnox/retry-scan", () => ({
  processPendingScans: vi.fn(),
}));
vi.mock("../src/services/fortnox/subscription-lifecycle", () => ({
  processSubscriptionLifecycle: vi.fn(),
}));
vi.mock("../src/lib/config", () => ({
  config: { cronSecret: CRON_SECRET },
}));

const setStatus = vi.mocked(setSubscriptionStatus);

const app = express();
app.use("/internal", internalRouter);

function post(
  path: string,
  body: unknown,
  secret: string | null = CRON_SECRET,
) {
  const req = request(app).post(path);
  if (secret !== null) req.set("x-cron-secret", secret);
  return req.send(body as object);
}

function activate(body: unknown, secret: string | null = CRON_SECRET) {
  return post("/internal/subscriptions/activate", body, secret);
}

function deactivate(body: unknown, secret: string | null = CRON_SECRET) {
  return post("/internal/subscriptions/deactivate", body, secret);
}

beforeEach(() => {
  vi.clearAllMocks();
  setStatus.mockResolvedValue(1);
});

describe("POST /internal/subscriptions/activate", () => {
  it("activates the tenant and returns 200 on a valid secret + tenantId", async () => {
    const res = await activate({ tenantId: "tenant-1" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: "ok",
      tenantId: "tenant-1",
      subscriptionStatus: "subscribed",
    });
    expect(setStatus).toHaveBeenCalledWith("tenant-1", "fortnox", "subscribed");
  });

  it("returns 400 when tenantId is missing", async () => {
    const res = await activate({});

    expect(res.status).toBe(400);
    expect(setStatus).not.toHaveBeenCalled();
  });

  it("returns 404 when the tenant has no integration", async () => {
    setStatus.mockResolvedValue(0);

    const res = await activate({ tenantId: "ghost" });

    expect(res.status).toBe(404);
  });

  it("returns 401 and does nothing on a wrong secret", async () => {
    const res = await activate({ tenantId: "tenant-1" }, "nope");

    expect(res.status).toBe(401);
    expect(setStatus).not.toHaveBeenCalled();
  });

  it("returns 401 when the secret header is missing", async () => {
    const res = await activate({ tenantId: "tenant-1" }, null);

    expect(res.status).toBe(401);
    expect(setStatus).not.toHaveBeenCalled();
  });

  it("returns 500 when the update throws", async () => {
    setStatus.mockRejectedValue(new Error("db down"));

    const res = await activate({ tenantId: "tenant-1" });

    expect(res.status).toBe(500);
  });
});

describe("POST /internal/subscriptions/deactivate", () => {
  // Shares setStatusHandler with activate; only the target status differs, so
  // the validation/404/500 paths are covered above — assert the distinct bits.
  it("pauses the tenant and returns 200 on a valid secret + tenantId", async () => {
    const res = await deactivate({ tenantId: "tenant-1" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: "ok",
      tenantId: "tenant-1",
      subscriptionStatus: "paused",
    });
    expect(setStatus).toHaveBeenCalledWith("tenant-1", "fortnox", "paused");
  });

  it("returns 404 when the tenant has no integration", async () => {
    setStatus.mockResolvedValue(0);

    const res = await deactivate({ tenantId: "ghost" });

    expect(res.status).toBe(404);
  });

  it("returns 401 on a wrong secret", async () => {
    const res = await deactivate({ tenantId: "tenant-1" }, "nope");

    expect(res.status).toBe(401);
    expect(setStatus).not.toHaveBeenCalled();
  });
});
