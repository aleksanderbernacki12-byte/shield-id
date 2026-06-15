/**
 * Integration test for the Fortnox OAuth callback route.
 *
 * The router is mounted on an isolated express instance via Supertest. The auth
 * "services" are mocked so no network call happens:
 *   - exchangeAuthCode  → mocked via global `fetch` (the helper is internal to
 *                         the route and talks to Fortnox over fetch)
 *   - saveIntegrationData → `upsertIntegrationTokens` (our DB persistence)
 *   - runHistoricalScan → mocked to resolve undefined immediately (the spy we
 *                         assert is fired exactly once as a background job)
 *
 * Proves: the client gets 200 OK right away and the fire-and-forget scan is
 * triggered exactly once.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import { fortnoxRouter } from "../../src/routes/fortnox";
import { runHistoricalScan } from "../../src/services/fortnox/historical";
import { upsertIntegrationTokens } from "../../src/db/queries";

vi.mock("../../src/services/fortnox/historical", () => ({
  runHistoricalScan: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../src/db/queries", () => ({
  upsertIntegrationTokens: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../src/lib/config", () => ({
  config: {
    nodeEnv: "test",
    port: 3000,
    baseUrl: "http://localhost:3000",
    appOnboardingUrl: "https://app.shield-id.test/onboarding",
    useRealApis: false,
    requireWebhookSignature: true,
    supabase: { url: "x", serviceRoleKey: "x", anonKey: "x" },
    openai: { apiKey: "", model: "gpt-4o" },
    twilio: { accountSid: "", authToken: "", fromNumber: "" },
    fortnox: {
      clientId: "client-id",
      clientSecret: "client-secret",
      webhookSecret: "",
      tokenUrl: "https://token.test/oauth/token",
    },
    magicLinkSecret: "test-magic-secret",
  },
}));

const scan = vi.mocked(runHistoricalScan);
const save = vi.mocked(upsertIntegrationTokens);

const app = express();
app.use("/fortnox", fortnoxRouter);

function tokenResponse(): Response {
  return new Response(
    JSON.stringify({
      access_token: "access-new",
      refresh_token: "refresh-new",
      expires_in: 3600,
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  scan.mockResolvedValue(undefined);
  save.mockResolvedValue(undefined);
});

describe("GET /fortnox/callback (integration)", () => {
  it("redirects to onboarding (success) and fires the background scan exactly once", async () => {
    const fetchMock = vi.fn(async () => tokenResponse());
    vi.stubGlobal("fetch", fetchMock);

    const res = await request(app).get(
      "/fortnox/callback?code=auth-123&state=tenant-xyz",
    );

    // Zero-UI: the user is bounced back into onboarding, never shown JSON.
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(
      "https://app.shield-id.test/onboarding?integration_status=success",
    );

    // Integration persisted for the tenant carried in `state`.
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(
      "tenant-xyz",
      "fortnox",
      expect.objectContaining({
        accessToken: "access-new",
        refreshToken: "refresh-new",
      }),
    );

    // Fire-and-forget background job triggered exactly once.
    expect(scan).toHaveBeenCalledTimes(1);
    expect(scan).toHaveBeenCalledWith("tenant-xyz");
  });

  it("redirects to onboarding (system_error) when the tenant can't be resolved", async () => {
    const fetchMock = vi.fn(async () => tokenResponse());
    vi.stubGlobal("fetch", fetchMock);

    // Valid code but no state and no FORTNOX_OAUTH_TENANT_ID fallback.
    const res = await request(app).get("/fortnox/callback?code=auth-123");

    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(
      "https://app.shield-id.test/onboarding?integration_status=error&error_type=system_error",
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(scan).not.toHaveBeenCalled();
  });

  it("redirects to onboarding (declined) when the user cancels consent", async () => {
    const fetchMock = vi.fn(async () => tokenResponse());
    vi.stubGlobal("fetch", fetchMock);

    const res = await request(app).get(
      "/fortnox/callback?error=access_denied&error_description=User+cancelled&state=tenant-xyz",
    );

    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(
      "https://app.shield-id.test/onboarding?integration_status=declined",
    );
    // No token exchange, no persistence, no scan on a cancelled flow.
    expect(fetchMock).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(scan).not.toHaveBeenCalled();
  });

  it("redirects to onboarding (error) on a non-decline OAuth error", async () => {
    vi.stubGlobal("fetch", vi.fn());

    const res = await request(app).get(
      "/fortnox/callback?error=server_error&error_description=boom",
    );

    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(
      "https://app.shield-id.test/onboarding?integration_status=error",
    );
  });

  it("redirects to onboarding (error) when code is missing and no error param is present", async () => {
    const fetchMock = vi.fn(async () => tokenResponse());
    vi.stubGlobal("fetch", fetchMock);

    const res = await request(app).get("/fortnox/callback");

    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(
      "https://app.shield-id.test/onboarding?integration_status=error",
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it("redirects to onboarding (system_error) when the code exchange fails", async () => {
    const fetchMock = vi.fn(
      async () => new Response("invalid_grant", { status: 400 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const res = await request(app).get(
      "/fortnox/callback?code=bad&state=tenant-xyz",
    );

    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(
      "https://app.shield-id.test/onboarding?integration_status=error&error_type=system_error",
    );
    expect(save).not.toHaveBeenCalled();
    expect(scan).not.toHaveBeenCalled();
  });
});
