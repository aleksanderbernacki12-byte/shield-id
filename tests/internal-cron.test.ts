/**
 * Internal cron endpoint GET /internal/cron/retry-scans: x-cron-secret auth gate
 * and the processed-count response. processPendingScans is mocked; the real
 * router + middleware run.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import { internalRouter } from "../src/routes/internal";
import { processPendingScans } from "../src/services/fortnox/retry-scan";

// Hoisted so the vi.mock factory (also hoisted) can reference it safely.
const { CRON_SECRET } = vi.hoisted(() => ({ CRON_SECRET: "cron-secret-123" }));

vi.mock("../src/services/fortnox/retry-scan", () => ({
  processPendingScans: vi.fn(),
}));
// internal.ts also imports the lifecycle service — mock it so the real module
// chain (→ queries → supabase client) isn't loaded under the stubbed config.
vi.mock("../src/services/fortnox/subscription-lifecycle", () => ({
  processSubscriptionLifecycle: vi.fn(),
}));
vi.mock("../src/lib/config", () => ({
  // supabase stub: internal.ts imports queries → db client, which builds a
  // Supabase client at import time from config.supabase.
  config: {
    cronSecret: CRON_SECRET,
    supabase: { url: "http://localhost", serviceRoleKey: "x", anonKey: "x" },
  },
}));

const pending = vi.mocked(processPendingScans);

const app = express();
app.use("/internal", internalRouter);

beforeEach(() => {
  vi.clearAllMocks();
});

describe("GET /internal/cron/retry-scans", () => {
  it("runs the job and returns 200 with the processed count on a valid secret", async () => {
    pending.mockResolvedValue(3);

    const res = await request(app)
      .get("/internal/cron/retry-scans")
      .set("x-cron-secret", CRON_SECRET);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok", processed: 3 });
    expect(pending).toHaveBeenCalledTimes(1);
  });

  it("accepts the secret via Authorization: Bearer (what pg_cron sends)", async () => {
    pending.mockResolvedValue(0);

    const res = await request(app)
      .get("/internal/cron/retry-scans")
      .set("authorization", `Bearer ${CRON_SECRET}`);

    expect(res.status).toBe(200);
    expect(pending).toHaveBeenCalledTimes(1);
  });

  it("returns 401 and skips the job on a wrong secret", async () => {
    const res = await request(app)
      .get("/internal/cron/retry-scans")
      .set("x-cron-secret", "nope");

    expect(res.status).toBe(401);
    expect(pending).not.toHaveBeenCalled();
  });

  it("returns 401 when the secret header is missing", async () => {
    const res = await request(app).get("/internal/cron/retry-scans");

    expect(res.status).toBe(401);
    expect(pending).not.toHaveBeenCalled();
  });

  it("returns 500 when the job throws", async () => {
    pending.mockRejectedValue(new Error("db down"));

    const res = await request(app)
      .get("/internal/cron/retry-scans")
      .set("x-cron-secret", CRON_SECRET);

    expect(res.status).toBe(500);
    expect(pending).toHaveBeenCalledTimes(1);
  });
});
