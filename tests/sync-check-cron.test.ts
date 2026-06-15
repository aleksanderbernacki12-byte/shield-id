/**
 * GET /internal/jobs/sync-check: the cron secret gate and the result shape.
 * processSyncCheck is mocked; the real router + requireCronSecret run.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import { internalRouter } from "../src/routes/internal";
import { processSyncCheck } from "../src/services/fortnox/sync";

const { CRON_SECRET } = vi.hoisted(() => ({ CRON_SECRET: "cron-secret-123" }));

vi.mock("../src/services/fortnox/sync", () => ({
  processSyncCheck: vi.fn(),
}));
// internal.ts also imports these — mock so the real chain (→ queries → supabase)
// isn't loaded under the stubbed config.
vi.mock("../src/services/fortnox/retry-scan", () => ({
  processPendingScans: vi.fn(),
}));
vi.mock("../src/services/fortnox/subscription-lifecycle", () => ({
  processSubscriptionLifecycle: vi.fn(),
}));
vi.mock("../src/db/queries", () => ({ setSubscriptionStatus: vi.fn() }));
vi.mock("../src/lib/config", () => ({
  config: {
    cronSecret: CRON_SECRET,
    supabase: { url: "http://localhost", serviceRoleKey: "x", anonKey: "x" },
  },
}));

const check = vi.mocked(processSyncCheck);

const app = express();
app.use("/internal", internalRouter);

beforeEach(() => {
  vi.clearAllMocks();
  check.mockResolvedValue({ resumed: 1, polledTenants: 2, analyzed: 3 });
});

describe("GET /internal/jobs/sync-check", () => {
  it("runs the sync check and returns 200 with counts on a valid secret", async () => {
    const res = await request(app)
      .get("/internal/jobs/sync-check")
      .set("x-cron-secret", CRON_SECRET);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: "ok",
      resumed: 1,
      polledTenants: 2,
      analyzed: 3,
    });
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("accepts the secret via Authorization: Bearer", async () => {
    const res = await request(app)
      .get("/internal/jobs/sync-check")
      .set("authorization", `Bearer ${CRON_SECRET}`);

    expect(res.status).toBe(200);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("returns 401 and skips the job on a wrong secret", async () => {
    const res = await request(app)
      .get("/internal/jobs/sync-check")
      .set("x-cron-secret", "nope");

    expect(res.status).toBe(401);
    expect(check).not.toHaveBeenCalled();
  });

  it("returns 401 when no secret is supplied", async () => {
    const res = await request(app).get("/internal/jobs/sync-check");

    expect(res.status).toBe(401);
    expect(check).not.toHaveBeenCalled();
  });

  it("returns 500 when the job throws", async () => {
    check.mockRejectedValue(new Error("boom"));

    const res = await request(app)
      .get("/internal/jobs/sync-check")
      .set("x-cron-secret", CRON_SECRET);

    expect(res.status).toBe(500);
  });
});
