/**
 * GET /onboarding — the Zero-UI landing page the Fortnox OAuth callback bounces
 * the user's browser to. Renders one of four self-contained HTML states from the
 * integration_status (+ error_type) query params; never JSON. Reuses the same
 * inlined Tailwind shell as /verify.
 */

import { describe, it, expect } from "vitest";
import express from "express";
import request from "supertest";
import { onboardingRouter } from "../src/routes/onboarding";

const app = express();
app.use("/onboarding", onboardingRouter);

describe("GET /onboarding", () => {
  it("renders a green success receipt for integration_status=success", async () => {
    const res = await request(app).get(
      "/onboarding?integration_status=success",
    );

    expect(res.status).toBe(200);
    expect(res.text).toContain("Fortnox är anslutet");
    expect(res.text).toContain("bg-emerald-50");
    expect(res.text).toContain("text-emerald-800");
  });

  it("renders an informative (amber) message for declined", async () => {
    const res = await request(app).get(
      "/onboarding?integration_status=declined",
    );

    expect(res.status).toBe(200);
    expect(res.text).toContain("Anslutningen avbröts");
    expect(res.text).toContain("bg-amber-50");
    // Not framed as a hard error.
    expect(res.text).not.toContain("misslyckades");
  });

  it("renders a user-friendly error for integration_status=error", async () => {
    const res = await request(app).get("/onboarding?integration_status=error");

    expect(res.status).toBe(200);
    expect(res.text).toContain("Anslutningen misslyckades");
    expect(res.text).toContain("bg-red-50");
  });

  it("renders the system-error copy for error_type=system_error", async () => {
    const res = await request(app).get(
      "/onboarding?integration_status=error&error_type=system_error",
    );

    expect(res.status).toBe(200);
    expect(res.text).toContain("tekniskt fel uppstod");
    expect(res.text).toContain("kontakta support");
    expect(res.text).toContain("bg-red-50");
  });

  it("falls back to the generic error view for an unknown/missing status", async () => {
    const res = await request(app).get("/onboarding");

    expect(res.status).toBe(200);
    expect(res.text).toContain("Anslutningen misslyckades");
  });

  it("inlines the Tailwind stylesheet with no external CDN/script (CSP-safe)", async () => {
    const res = await request(app).get(
      "/onboarding?integration_status=success",
    );

    expect(res.text).toContain("<style>");
    expect(res.text).not.toContain("cdn.tailwindcss.com");
    expect(res.text).not.toContain("<script");
    expect(res.text).toContain("max-w-md mx-auto");
  });
});
