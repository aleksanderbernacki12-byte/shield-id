/**
 * FortnoxApiClient: automatic OAuth token refresh (serialised by a DB lease) and
 * PDF-fetch retry.
 *
 * The DB layer (acquireFortnoxTokenLock / releaseFortnoxTokenLock /
 * updateIntegrationTokens) and global fetch are mocked; the real client refresh +
 * backoff logic runs. Retry baseDelayMs is 0 so the exponential-backoff path
 * resolves instantly under test. `lock()` builds the shape returned by the
 * acquire_fortnox_token_lock RPC from an integration row.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { FortnoxApiClient } from "../src/services/fortnox/client";
import type { FortnoxConfig } from "../src/lib/config";
import type { PlatformIntegrationRow } from "../src/types";

const db = vi.hoisted(() => ({
  acquireFortnoxTokenLock: vi.fn(),
  releaseFortnoxTokenLock: vi.fn(),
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

function integration(
  over: Partial<PlatformIntegrationRow> = {},
): PlatformIntegrationRow {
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
    trial_ends_at: new Date(
      Date.now() + 14 * 24 * 60 * 60 * 1000,
    ).toISOString(),
    assigned_tier: null,
    detected_vendor_count: 0,
    stripe_subscription_id: null,
    stripe_customer_id: null,
    current_period_end: null,
    created_at: new Date().toISOString(),
    ...over,
  };
}

// Shapes an integration row as the acquire_fortnox_token_lock RPC result. By
// default the caller wins the lease (acquired: true).
function lock(
  over: Partial<PlatformIntegrationRow> = {},
  opts: { found?: boolean; acquired?: boolean } = {},
) {
  const row = integration(over);
  return {
    found: opts.found ?? true,
    acquired: opts.acquired ?? true,
    accessToken: row.access_token,
    refreshToken: row.refresh_token,
    tokenExpiresAt: row.token_expires_at,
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
  db.releaseFortnoxTokenLock.mockResolvedValue(undefined);
  db.updateIntegrationTokens.mockResolvedValue(undefined);
});

describe("FortnoxApiClient — token refresh", () => {
  it("refreshes an expired token, persists the new tokens, and uses them for the request", async () => {
    db.acquireFortnoxTokenLock.mockResolvedValue(
      lock({
        access_token: "access-expired",
        refresh_token: "refresh-old",
        token_expires_at: new Date(Date.now() - 1000).toISOString(),
      }),
    );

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
    const tokenCall = fetchMock.mock.calls.find(
      (c) => String(c[0]) === CFG.tokenUrl,
    );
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
    const apiCall = fetchMock.mock.calls.find(
      (c) => String(c[0]) !== CFG.tokenUrl,
    );
    const apiInit = apiCall![1] as RequestInit;
    expect((apiInit.headers as Record<string, string>).Authorization).toBe(
      "Bearer access-fresh",
    );

    // The refresh lease was acquired and then released.
    expect(db.acquireFortnoxTokenLock).toHaveBeenCalledWith(
      TENANT_ID,
      "fortnox",
      expect.any(Number),
    );
    expect(db.releaseFortnoxTokenLock).toHaveBeenCalledWith(
      TENANT_ID,
      "fortnox",
    );
  });

  it("releases the lease even when the refresh call throws", async () => {
    db.acquireFortnoxTokenLock.mockResolvedValue(
      lock({ token_expires_at: new Date(Date.now() - 1000).toISOString() }),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ error: "x" }, 400)),
    );

    await expect(
      newClient().getInvoice({
        tenantId: TENANT_ID,
        externalInvoiceId: INVOICE_ID,
      }),
    ).rejects.toThrow(/token refresh failed/i);

    // finally block ran despite the throw — no hanging lease.
    expect(db.releaseFortnoxTokenLock).toHaveBeenCalledWith(
      TENANT_ID,
      "fortnox",
    );
  });

  it("waits for a concurrent refresh, then reuses the rotated token without refreshing itself", async () => {
    const stale = new Date(Date.now() - 1000).toISOString();
    const fresh = new Date(Date.now() + 3_600_000).toISOString();
    // First poll: another worker holds the lease and the stored token is still
    // stale → wait. Second poll: the rotation landed (token now fresh) → use it.
    db.acquireFortnoxTokenLock
      .mockResolvedValueOnce(
        lock(
          { access_token: "access-stale", token_expires_at: stale },
          { acquired: false },
        ),
      )
      .mockResolvedValueOnce(
        lock(
          { access_token: "access-rotated", token_expires_at: fresh },
          { acquired: false },
        ),
      );

    const fetchMock = vi.fn(async () =>
      jsonResponse({ SupplierInvoice: { status: "Klar" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await newClient().getInvoice({
      tenantId: TENANT_ID,
      externalInvoiceId: INVOICE_ID,
    });

    // This caller never refreshed nor took/release a lease it didn't own.
    expect(db.updateIntegrationTokens).not.toHaveBeenCalled();
    expect(db.releaseFortnoxTokenLock).not.toHaveBeenCalled();
    // The API call used the token the winning worker rotated in.
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBe(
      "Bearer access-rotated",
    );
  });

  it("throws when no integration row exists for the tenant", async () => {
    db.acquireFortnoxTokenLock.mockResolvedValue({
      found: false,
      acquired: false,
      accessToken: null,
      refreshToken: null,
      tokenExpiresAt: null,
    });
    vi.stubGlobal("fetch", vi.fn());

    await expect(
      newClient().getInvoice({
        tenantId: TENANT_ID,
        externalInvoiceId: INVOICE_ID,
      }),
    ).rejects.toThrow(/no fortnox integration/i);
  });

  it("does not refresh when the stored token is still valid", async () => {
    db.acquireFortnoxTokenLock.mockResolvedValue(lock());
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
    db.acquireFortnoxTokenLock.mockResolvedValue(
      lock({
        refresh_token: null,
        token_expires_at: new Date(Date.now() - 1000).toISOString(),
      }),
    );
    vi.stubGlobal("fetch", vi.fn());

    await expect(
      newClient().getInvoice({
        tenantId: TENANT_ID,
        externalInvoiceId: INVOICE_ID,
      }),
    ).rejects.toThrow(/no refresh token/i);
  });

  it("throws when the refresh call itself fails", async () => {
    db.acquireFortnoxTokenLock.mockResolvedValue(
      lock({ token_expires_at: new Date(Date.now() - 1000).toISOString() }),
    );
    const fetchMock = vi.fn(async () =>
      jsonResponse({ error: "invalid_grant" }, 400),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      newClient().getInvoice({
        tenantId: TENANT_ID,
        externalInvoiceId: INVOICE_ID,
      }),
    ).rejects.toThrow(/token refresh failed/i);
    expect(db.updateIntegrationTokens).not.toHaveBeenCalled();
  });
});

describe("FortnoxApiClient — getInvoicePdf via file connections", () => {
  beforeEach(() => {
    db.acquireFortnoxTokenLock.mockResolvedValue(lock());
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
    const fetchMock = mockFetch(
      () => new Response("rate limited", { status: 429 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      newClient().getInvoicePdf({
        tenantId: TENANT_ID,
        externalInvoiceId: INVOICE_ID,
      }),
    ).rejects.toThrow(/file download failed/i);
    expect(downloadCalls(fetchMock)).toHaveLength(3);
  });

  it("does not retry a non-retryable download status", async () => {
    const fetchMock = mockFetch(() => new Response("boom", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      newClient().getInvoicePdf({
        tenantId: TENANT_ID,
        externalInvoiceId: INVOICE_ID,
      }),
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
      newClient().getInvoicePdf({
        tenantId: TENANT_ID,
        externalInvoiceId: INVOICE_ID,
      }),
    ).rejects.toThrow(/no file connection/i);
    // Only the connections endpoint is hit (one per attempt), never a download.
    expect(downloadCalls(fetchMock)).toHaveLength(0);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

describe("FortnoxApiClient — request() retry on transient failures", () => {
  beforeEach(() => {
    db.acquireFortnoxTokenLock.mockResolvedValue(lock());
  });

  it("retries a 429 and succeeds on the next attempt", async () => {
    let n = 0;
    const fetchMock = vi.fn(async () => {
      n += 1;
      return n === 1
        ? new Response("slow down", { status: 429 })
        : jsonResponse({ SupplierInvoice: {} });
    });
    vi.stubGlobal("fetch", fetchMock);

    await newClient().setInvoiceStatus({
      tenantId: TENANT_ID,
      externalInvoiceId: INVOICE_ID,
      status: "Ej klar",
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retries a network error and succeeds on the next attempt", async () => {
    let n = 0;
    const fetchMock = vi.fn(async () => {
      n += 1;
      if (n === 1) throw new Error("ECONNRESET");
      return jsonResponse({ SupplierInvoice: {} });
    });
    vi.stubGlobal("fetch", fetchMock);

    await newClient().addInvoiceComment({
      tenantId: TENANT_ID,
      externalInvoiceId: INVOICE_ID,
      comment: "x",
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("exhausts retries on a persistent 5xx and throws", async () => {
    const fetchMock = vi.fn(async () => new Response("boom", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      newClient().setInvoiceStatus({
        tenantId: TENANT_ID,
        externalInvoiceId: INVOICE_ID,
        status: "Ej klar",
      }),
    ).rejects.toThrow(/503/);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("fails fast on a non-retryable 4xx (no retries)", async () => {
    const fetchMock = vi.fn(async () => new Response("bad", { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      newClient().setInvoiceStatus({
        tenantId: TENANT_ID,
        externalInvoiceId: INVOICE_ID,
        status: "Ej klar",
      }),
    ).rejects.toThrow(/400/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
