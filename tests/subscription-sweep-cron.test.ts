/**
 * Internal cron endpoint GET /internal/cron/subscription-sweep: x-cron-secret
 * auth gate and the moved-counts response. processSubscriptionLifecycle is
 * mocked; retry-scan is mocked too so the real module chain (→ queries →
 * supabase client) isn't loaded under the stubbed config.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import { internalRouter } from "../src/routes/internal";
import { processSubscriptionLifecycle } from "../src/services/fortnox/subscription-lifecycle";

const { CRON_SECRET } = vi.hoisted(() => ({ CRON_SECRET: "cron-secret-123" }));

vi.mock("../src/services/fortnox/subscription-lifecycle", () => ({
  processSubscriptionLifecycle: vi.fn(),
}));
vi.mock("../src/services/fortnox/retry-scan", () => ({
  processPendingScans: vi.fn(),
}));
vi.mock("../src/lib/config", () => ({
  // supabase stub: internal.ts imports queries → db client, which builds a
  // Supabase client at import time from config.supabase.
  config: {
    cronSecret: CRON_SECRET,
    supabase: { url: "http://localhost", serviceRoleKey: "x", anonKey: "x" },
  },
}));

const sweep = vi.mocked(processSubscriptionLifecycle);

const app = express();
app.use("/internal", internalRouter);

beforeEach(() => {
  vi.clearAllMocks();
});

describe("GET /internal/cron/subscription-sweep", () => {
  it("runs the sweep and returns the moved counts on a valid secret", async () => {
    sweep.mockResolvedValue({ movedToGrace: 2, movedToPaused: 1 });

    const res = await request(app)
      .get("/internal/cron/subscription-sweep")
      .set("x-cron-secret", CRON_SECRET);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok", movedToGrace: 2, movedToPaused: 1 });
    expect(sweep).toHaveBeenCalledTimes(1);
  });

  it("returns 401 and skips the sweep on a wrong secret", async () => {
    const res = await request(app)
      .get("/internal/cron/subscription-sweep")
      .set("x-cron-secret", "nope");

    expect(res.status).toBe(401);
    expect(sweep).not.toHaveBeenCalled();
  });

  it("returns 401 when the secret header is missing", async () => {
    const res = await request(app).get("/internal/cron/subscription-sweep");

    expect(res.status).toBe(401);
    expect(sweep).not.toHaveBeenCalled();
  });

  it("returns 500 when the sweep throws", async () => {
    sweep.mockRejectedValue(new Error("db down"));

    const res = await request(app)
      .get("/internal/cron/subscription-sweep")
      .set("x-cron-secret", CRON_SECRET);

    expect(res.status).toBe(500);
    expect(sweep).toHaveBeenCalledTimes(1);
  });
});
