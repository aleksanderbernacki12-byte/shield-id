/**
 * FortnoxApiClient: automatic OAuth token refresh and PDF-fetch retry.
 *
 * The DB layer (findIntegration / updateIntegrationTokens) and global fetch are
 * mocked; the real client refresh + backoff logic runs. Retry baseDelayMs is 0
 * so the exponential-backoff path resolves instantly under test.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { FortnoxApiClient } from "../src/services/fortnox/client";
import type { FortnoxConfig } from "../src/lib/config";
import type { PlatformIntegrationRow } from "../src/types";

const db = vi.hoisted(() => ({
  findIntegration: vi.fn(),
  updateIntegrationTokens: vi.fn(),
}));

vi.mock("../src/db/queries", () => db);

const CFG: FortnoxConfig = {
  clientId: "client-id",
  clientSecret: "client-secret",
  webhookSecret: "webhook-secret",
  tokenUrl: "https://token.test/oauth/token",
  apiBaseUrl: "https://api.fortnox.test/3",
  authUrl: "https://auth.test/oauth/auth",
  scope: "companyinformation supplierinvoice",
};

const TENANT_ID = "tenant-1";
const INVOICE_ID = "INV-1";

function integration(over: Partial<PlatformIntegrationRow> = {}): PlatformIntegrationRow {
  return {
    id: "int-1",
    tenant_id: TENANT_ID,
    platform: "fortnox",
    access_token: "access-current",
    refresh_token: "refresh-current",
    token_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    webhook_secret: null,
    subscription_status: "trial",
    trial_started_at: new Date().toISOString(),
    trial_ends_at: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString(),
    assigned_tier: null,
    detected_vendor_count: 0,
    stripe_subscription_id: null,
    stripe_customer_id: null,
    current_period_end: null,
    created_at: new Date().toISOString(),
    ...over,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function newClient(): FortnoxApiClient {
  // baseDelayMs 0 keeps backoff instant in tests.
  return new FortnoxApiClient(CFG, { attempts: 3, baseDelayMs: 0 });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("FortnoxApiClient — token refresh", () => {
  it("refreshes an expired token, persists the new tokens, and uses them for the request", async () => {
    db.findIntegration.mockResolvedValue(
      integration({
        access_token: "access-expired",
        refresh_token: "refresh-old",
        token_expires_at: new Date(Date.now() - 1000).toISOString(),
      }),
    );
    db.updateIntegrationTokens.mockResolvedValue(undefined);

    const fetchMock = vi.fn(async (url: string | URL) => {
      if (String(url) === CFG.tokenUrl) {
        return jsonResponse({
          access_token: "access-fresh",
          refresh_token: "refresh-new",
          expires_in: 3600,
        });
      }
      return jsonResponse({ SupplierInvoice: { status: "Ej klar" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await newClient().getInvoice({
      tenantId: TENANT_ID,
      externalInvoiceId: INVOICE_ID,
    });

    expect(result.status).toBe("Ej klar");

    // Token endpoint was hit with Basic auth + refresh grant.
    const tokenCall = fetchMock.mock.calls.find((c) => String(c[0]) === CFG.tokenUrl);
    expect(tokenCall).toBeDefined();
    const tokenInit = tokenCall![1] as RequestInit;
    expect((tokenInit.headers as Record<string, string>).Authorization).toBe(
      `Basic ${Buffer.from("client-id:client-secret").toString("base64")}`,
    );
    expect(String(tokenInit.body)).toContain("grant_type=refresh_token");
    expect(String(tokenInit.body)).toContain("refresh_token=refresh-old");

    // New tokens were persisted.
    expect(db.updateIntegrationTokens).toHaveBeenCalledWith(
      TENANT_ID,
      "fortnox",
      expect.objectContaining({
        accessToken: "access-fresh",
        refreshToken: "refresh-new",
      }),
    );

    // The subsequent API call carried the freshly minted access token.
    const apiCall = fetchMock.mock.calls.find((c) => String(c[0]) !== CFG.tokenUrl);
    const apiInit = apiCall![1] as RequestInit;
    expect((apiInit.headers as Record<string, string>).Authorization).toBe(
      "Bearer access-fresh",
    );
  });

  it("does not refresh when the stored token is still valid", async () => {
    db.findIntegration.mockResolvedValue(integration());
    const fetchMock = vi.fn(async () =>
      jsonResponse({ SupplierInvoice: { status: "Klar" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await newClient().getInvoice({
      tenantId: TENANT_ID,
      externalInvoiceId: INVOICE_ID,
    });

    expect(db.updateIntegrationTokens).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // The request targets the configured (overridable) API base, not a hardcoded host.
    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      `${CFG.apiBaseUrl}/supplierinvoices/${INVOICE_ID}`,
    );
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBe(
      "Bearer access-current",
    );
  });

  it("throws when the token is expired and no refresh token is available", async () => {
    db.findIntegration.mockResolvedValue(
      integration({
        refresh_token: null,
        token_expires_at: new Date(Date.now() - 1000).toISOString(),
      }),
    );
    vi.stubGlobal("fetch", vi.fn());

    await expect(
      newClient().getInvoice({ tenantId: TENANT_ID, externalInvoiceId: INVOICE_ID }),
    ).rejects.toThrow(/no refresh token/i);
  });

  it("throws when the refresh call itself fails", async () => {
    db.findIntegration.mockResolvedValue(
      integration({ token_expires_at: new Date(Date.now() - 1000).toISOString() }),
    );
    const fetchMock = vi.fn(async () => jsonResponse({ error: "invalid_grant" }, 400));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      newClient().getInvoice({ tenantId: TENANT_ID, externalInvoiceId: INVOICE_ID }),
    ).rejects.toThrow(/token refresh failed/i);
    expect(db.updateIntegrationTokens).not.toHaveBeenCalled();
  });
});

describe("FortnoxApiClient — getInvoicePdf via file connections", () => {
  beforeEach(() => {
    db.findIntegration.mockResolvedValue(integration());
  });

  // File-connections list always resolves INVOICE_ID to FILE-1; the inbox
  // download is driven by `download`.
  function mockFetch(download: () => Response) {
    return vi.fn(async (url: string | URL) => {
      if (String(url).includes("/supplierinvoicefileconnections")) {
        return jsonResponse({
          SupplierInvoiceFileConnections: [
            { FileId: "FILE-1", SupplierInvoiceNumber: INVOICE_ID },
          ],
        });
      }
      return download();
    });
  }

  const downloadCalls = (mock: ReturnType<typeof vi.fn>): unknown[] =>
    mock.mock.calls.filter((call) => String(call[0]).includes("/inbox/"));

  it("resolves the FileId from the connection and downloads the file", async () => {
    const pdf = Buffer.from("%PDF-1.7 fake");
    const fetchMock = mockFetch(() => new Response(pdf, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await newClient().getInvoicePdf({
      tenantId: TENANT_ID,
      externalInvoiceId: INVOICE_ID,
    });

    expect(result.equals(pdf)).toBe(true);
    // Downloaded from the inbox file route with the resolved FileId.
    expect(
      fetchMock.mock.calls.some((c) => String(c[0]).includes("/inbox/FILE-1")),
    ).toBe(true);
  });

  it("retries a transient 404 download and succeeds once the file is ready", async () => {
    const pdf = Buffer.from("%PDF-1.7 fake");
    let dl = 0;
    const fetchMock = mockFetch(() => {
      dl += 1;
      return dl < 3
        ? new Response("not ready", { status: 404 })
        : new Response(pdf, { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await newClient().getInvoicePdf({
      tenantId: TENANT_ID,
      externalInvoiceId: INVOICE_ID,
    });

    expect(result.equals(pdf)).toBe(true);
    expect(downloadCalls(fetchMock)).toHaveLength(3);
  });

  it("gives up after the configured number of retryable download failures", async () => {
    const fetchMock = mockFetch(() => new Response("rate limited", { status: 429 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      newClient().getInvoicePdf({ tenantId: TENANT_ID, externalInvoiceId: INVOICE_ID }),
    ).rejects.toThrow(/file download failed/i);
    expect(downloadCalls(fetchMock)).toHaveLength(3);
  });

  it("does not retry a non-retryable download status", async () => {
    const fetchMock = mockFetch(() => new Response("boom", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      newClient().getInvoicePdf({ tenantId: TENANT_ID, externalInvoiceId: INVOICE_ID }),
    ).rejects.toThrow(/500/);
    expect(downloadCalls(fetchMock)).toHaveLength(1);
  });

  it("retries then throws when no file is connected to the invoice yet", async () => {
    const fetchMock = vi.fn(async (url: string | URL) => {
      if (String(url).includes("/supplierinvoicefileconnections")) {
        return jsonResponse({ SupplierInvoiceFileConnections: [] });
      }
      return new Response("unexpected", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      newClient().getInvoicePdf({ tenantId: TENANT_ID, externalInvoiceId: INVOICE_ID }),
    ).rejects.toThrow(/no file connection/i);
    // Only the connections endpoint is hit (one per attempt), never a download.
    expect(downloadCalls(fetchMock)).toHaveLength(0);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
