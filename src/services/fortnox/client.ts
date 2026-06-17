import type {
  FortnoxClient,
  FortnoxComment,
  FortnoxInvoiceState,
  FortnoxStatusUpdate,
  FortnoxSupplierInvoice,
  FortnoxSupplierInvoicePage,
  FortnoxSupplierInvoiceSummary,
} from "../../types";
import type { FortnoxConfig } from "../../lib/config";
import {
  acquireFortnoxTokenLock,
  releaseFortnoxTokenLock,
  updateIntegrationTokens,
} from "../../db/queries";
import { logger } from "../../lib/logger";

const FORTNOX_PLATFORM = "fortnox";
// Rotate the token when less than 5 minutes of lifetime remain, so an in-flight
// request never races the clock against expiry.
const TOKEN_REFRESH_BUFFER_MS = 5 * 60_000;
// How long the refresh lease is held server-side. Long enough for one Fortnox
// token call; short enough that a crashed holder's lease self-clears quickly.
const TOKEN_LOCK_LEASE_SECONDS = 30;
// A loser (another worker is refreshing) re-checks this often, up to the timeout,
// then gives up rather than hang the request forever.
const TOKEN_LOCK_POLL_MS = 250;
const TOKEN_LOCK_WAIT_TIMEOUT_MS = 15_000;
// PDF generation can lag behind the webhook; retry transient 404/429 before giving up.
const RETRYABLE_PDF_STATUS = new Set([404, 429]);

export interface RetryOptions {
  attempts: number;
  baseDelayMs: number;
}

const DEFAULT_RETRY: RetryOptions = { attempts: 3, baseDelayMs: 500 };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface FortnoxTokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}

// CONFIRM (soft-lock mechanism) — official Fortnox docs: a SupplierInvoice has
// NO settable free-text `status` field. State is expressed via booleans
// (`Booked`, `Cancelled`) and approval sub-actions
// (PUT /supplierinvoices/{id}/approvalpayment, /approvalbookkeep). So the
// `status: "Ej klar"` PUT in setInvoiceStatus below is NOT a real Fortnox field
// and will not soft-lock anything — the correct mechanism (most likely
// withholding payment approval) must be picked from the live single-invoice
// dump before USE_REAL_APIS=true. Until then this is mocked. Money-critical:
// do not trust the live write until verified.
export class FortnoxApiClient implements FortnoxClient {
  constructor(
    private readonly cfg: FortnoxConfig,
    private readonly retry: RetryOptions = DEFAULT_RETRY,
  ) {}

  // Returns a usable access token, transparently rotating it via the stored
  // refresh_token when fewer than TOKEN_REFRESH_BUFFER_MS remain.
  //
  // Fortnox refresh tokens are single-use, so the rotation is serialised per
  // tenant with a DB lease (acquire_fortnox_token_lock = SELECT ... FOR UPDATE in
  // an RPC). Exactly one caller refreshes while holding the lease across the whole
  // Fortnox HTTP call and the token save; the lease is always released in a
  // finally block. Concurrent callers either reuse a still-valid token or wait for
  // the in-flight refresh to land and then read the rotated token.
  private async accessTokenFor(tenantId: string): Promise<string> {
    const deadline = Date.now() + TOKEN_LOCK_WAIT_TIMEOUT_MS;

    for (;;) {
      const lock = await acquireFortnoxTokenLock(
        tenantId,
        FORTNOX_PLATFORM,
        TOKEN_LOCK_LEASE_SECONDS,
      );
      if (!lock.found) {
        throw new Error(`No Fortnox integration for tenant ${tenantId}`);
      }

      if (lock.acquired) {
        // We own the lease — decide and (if needed) refresh, then always release.
        try {
          if (lock.accessToken && !this.needsRefresh(lock.tokenExpiresAt)) {
            return lock.accessToken;
          }
          if (!lock.refreshToken) {
            throw new Error(
              `Fortnox access token expired and no refresh token for tenant ${tenantId}`,
            );
          }
          return await this.refreshAccessToken(tenantId, lock.refreshToken);
        } finally {
          await this.releaseTokenLock(tenantId);
        }
      }

      // Another worker holds the lease. If the stored token is still good, use
      // it; otherwise wait for that refresh to land and retry.
      if (lock.accessToken && !this.needsRefresh(lock.tokenExpiresAt)) {
        return lock.accessToken;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out waiting for a concurrent Fortnox token refresh for tenant ${tenantId}`,
        );
      }
      await sleep(TOKEN_LOCK_POLL_MS);
    }
  }

  private needsRefresh(tokenExpiresAt: string | null): boolean {
    // No recorded expiry — treat the token as valid and let the API reject it.
    if (!tokenExpiresAt) return false;
    const expiresAt = new Date(tokenExpiresAt).getTime();
    return Date.now() >= expiresAt - TOKEN_REFRESH_BUFFER_MS;
  }

  // Best-effort lease release: never let a release failure mask the real error
  // from the refresh path. The lease self-expires server-side as a backstop.
  private async releaseTokenLock(tenantId: string): Promise<void> {
    try {
      await releaseFortnoxTokenLock(tenantId, FORTNOX_PLATFORM);
    } catch (err) {
      logger.warn(
        { err, tenantId },
        "Failed to release Fortnox token lock — lease will auto-expire",
      );
    }
  }

  private async refreshAccessToken(
    tenantId: string,
    refreshToken: string,
  ): Promise<string> {
    const basic = Buffer.from(
      `${this.cfg.clientId}:${this.cfg.clientSecret}`,
    ).toString("base64");

    const response = await fetch(this.cfg.tokenUrl, {
      method: "POST",
      headers: {
        Authorization: `Basic ${basic}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }),
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(
        `Fortnox token refresh failed for tenant ${tenantId}: ${response.status} ${text}`,
      );
    }

    const json = (await response.json()) as FortnoxTokenResponse;
    const tokenExpiresAt = new Date(
      Date.now() + json.expires_in * 1000,
    ).toISOString();

    await updateIntegrationTokens(tenantId, FORTNOX_PLATFORM, {
      accessToken: json.access_token,
      refreshToken: json.refresh_token,
      tokenExpiresAt,
    });

    logger.info({ tenantId }, "Fortnox access token refreshed");
    return json.access_token;
  }

  private backoffDelayMs(attempt: number): number {
    return this.retry.baseDelayMs * 2 ** (attempt - 1);
  }

  // Honour Retry-After (seconds or HTTP-date) when Fortnox throttles us.
  private retryAfterMs(response: Response): number | null {
    const header = response.headers.get("Retry-After");
    if (!header) return null;
    const seconds = Number(header);
    if (!Number.isNaN(seconds)) return Math.max(0, seconds * 1000);
    const dateMs = Date.parse(header);
    return Number.isNaN(dateMs) ? null : Math.max(0, dateMs - Date.now());
  }

  // Every Fortnox call funnels through here. Transient failures — network errors,
  // 429 (throttle), and 5xx — are retried with exponential backoff so a soft-lock
  // or comment write survives a blip; other 4xx fail fast. The redelivery re-drive
  // (pipeline) is the durability backstop when even the retries are exhausted.
  private async request(
    tenantId: string,
    path: string,
    init: { method: string; body?: unknown },
  ): Promise<Response> {
    const token = await this.accessTokenFor(tenantId);

    for (let attempt = 1; attempt <= this.retry.attempts; attempt++) {
      const isLastAttempt = attempt === this.retry.attempts;
      let response: Response;
      try {
        response = await fetch(`${this.cfg.apiBaseUrl}${path}`, {
          method: init.method,
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: init.body ? JSON.stringify(init.body) : undefined,
        });
      } catch (err) {
        if (isLastAttempt) throw err;
        logger.warn(
          { method: init.method, path, attempt, err },
          "Fortnox request network error, retrying with backoff",
        );
        await sleep(this.backoffDelayMs(attempt));
        continue;
      }

      if (response.ok) return response;

      const retryable = response.status === 429 || response.status >= 500;
      if (!retryable || isLastAttempt) {
        const text = await response.text();
        throw new Error(
          `Fortnox ${init.method} ${path} failed: ${response.status} ${text}`,
        );
      }

      logger.warn(
        { method: init.method, path, status: response.status, attempt },
        "Fortnox request transient failure, retrying with backoff",
      );
      await sleep(this.retryAfterMs(response) ?? this.backoffDelayMs(attempt));
    }

    // The loop always returns or throws; this satisfies the type checker.
    throw new Error(`Fortnox ${init.method} ${path} failed after retries`);
  }

  // Verified live: a Fortnox SupplierInvoice has no settable status field, so we
  // record the soft-lock state in the free-text `Comments` field instead, e.g.
  // "Shield-ID: Ej klar". This is the operator-visible marker inside Fortnox;
  // the authoritative lock state lives in our own invoice_audits. Note this
  // overwrites any existing Comments (same single-field PUT as addInvoiceComment).
  async setInvoiceStatus(update: FortnoxStatusUpdate): Promise<void> {
    const comment = `Shield-ID: ${update.status}`;
    await this.request(
      update.tenantId,
      `/supplierinvoices/${update.externalInvoiceId}`,
      {
        method: "PUT",
        body: { SupplierInvoice: { Comments: comment } },
      },
    );
    logger.info(
      { externalInvoiceId: update.externalInvoiceId, status: update.status },
      "Fortnox supplier-invoice soft-lock marker written to Comments",
    );
  }

  async addInvoiceComment(comment: FortnoxComment): Promise<void> {
    await this.request(
      comment.tenantId,
      `/supplierinvoices/${comment.externalInvoiceId}`,
      {
        method: "PUT",
        body: { SupplierInvoice: { Comments: comment.comment } },
      },
    );
  }

  // First `limit` supplier invoices in Fortnox's default order. Supplier
  // invoices do NOT support sortby=documentnumber (it 400s: "Ett felaktigt fält
  // för sortering har använts"), and the resource exposes no documented sort
  // field — so we sample the default page. Order isn't critical here: this only
  // feeds the trial vendor-count tier estimate.
  async listRecentSupplierInvoices(input: {
    tenantId: string;
    limit: number;
  }): Promise<FortnoxSupplierInvoiceSummary[]> {
    const response = await this.request(
      input.tenantId,
      `/supplierinvoices?limit=${input.limit}`,
      { method: "GET" },
    );
    const json = (await response.json()) as {
      SupplierInvoices?: { GivenNumber?: string; SupplierNumber?: string }[];
    };
    return (json.SupplierInvoices ?? [])
      .filter((row) => Boolean(row.SupplierNumber))
      .map((row) => ({
        givenNumber: row.GivenNumber ?? "",
        supplierNumber: row.SupplierNumber as string,
      }));
  }

  // One page of the supplier-invoice list for the background sync. `fromdate`
  // bounds the historical backfill; `lastmodified` polls only invoices changed
  // since a watermark. The list row carries enough fields (Total/Balance/Currency/
  // DueDate) to compute the change-detection hash without a per-invoice detail
  // fetch. Exact filter param names are tunable against the live sandbox.
  async listSupplierInvoicesPage(input: {
    tenantId: string;
    page: number;
    limit: number;
    fromDate?: string;
    lastModified?: string;
  }): Promise<FortnoxSupplierInvoicePage> {
    const params = new URLSearchParams({
      page: String(input.page),
      limit: String(input.limit),
    });
    if (input.fromDate) params.set("fromdate", input.fromDate);
    if (input.lastModified) params.set("lastmodified", input.lastModified);

    const response = await this.request(
      input.tenantId,
      `/supplierinvoices?${params.toString()}`,
      { method: "GET" },
    );
    const json = (await response.json()) as {
      SupplierInvoices?: {
        GivenNumber?: string;
        SupplierNumber?: string;
        Total?: number;
        Balance?: number;
        Currency?: string;
        DueDate?: string;
      }[];
      MetaInformation?: { "@TotalPages"?: number };
    };
    const rows: FortnoxSupplierInvoiceSummary[] = (json.SupplierInvoices ?? [])
      .filter((row) => Boolean(row.SupplierNumber))
      .map((row) => ({
        givenNumber: row.GivenNumber ?? "",
        supplierNumber: row.SupplierNumber as string,
        total: row.Total,
        balance: row.Balance,
        currency: row.Currency,
        dueDate: row.DueDate,
      }));
    return { rows, totalPages: json.MetaInformation?.["@TotalPages"] ?? 1 };
  }

  // Full single supplier invoice (the analyzable detail), unlike getInvoice which
  // returns only the status marker.
  async getSupplierInvoiceRaw(input: {
    tenantId: string;
    givenNumber: string;
  }): Promise<FortnoxSupplierInvoice> {
    const response = await this.request(
      input.tenantId,
      `/supplierinvoices/${input.givenNumber}`,
      { method: "GET" },
    );
    const json = (await response.json()) as {
      SupplierInvoice?: FortnoxSupplierInvoice;
    };
    if (!json.SupplierInvoice) {
      throw new Error(
        `Fortnox supplier invoice ${input.givenNumber} not found for tenant ${input.tenantId}`,
      );
    }
    return json.SupplierInvoice;
  }

  async getInvoice(input: {
    tenantId: string;
    externalInvoiceId: string;
  }): Promise<FortnoxInvoiceState> {
    const response = await this.request(
      input.tenantId,
      `/supplierinvoices/${input.externalInvoiceId}`,
      { method: "GET" },
    );
    const json = (await response.json()) as {
      SupplierInvoice?: { status?: string };
    };
    return {
      externalInvoiceId: input.externalInvoiceId,
      status: json.SupplierInvoice?.status ?? "unknown",
    };
  }

  // Finds the file linked to a supplier invoice via SupplierInvoiceFileConnections
  // and returns its FileId, or null if no file is connected yet. Verified live:
  // the connection list carries `SupplierInvoiceNumber` + `FileId`.
  //
  // IMPORTANT: the OAuth integration MUST include the `connectfile`
  // scope (enable it in the Fortnox Developer Portal) — without it this GET
  // returns 403 in production.
  private async resolveSupplierInvoiceFileId(
    tenantId: string,
    externalInvoiceId: string,
  ): Promise<string | null> {
    const response = await this.request(
      tenantId,
      "/supplierinvoicefileconnections",
      { method: "GET" },
    );
    const json = (await response.json()) as {
      SupplierInvoiceFileConnections?: {
        FileId?: string;
        SupplierInvoiceNumber?: string;
      }[];
    };
    const match = (json.SupplierInvoiceFileConnections ?? []).find(
      (connection) => connection.SupplierInvoiceNumber === externalInvoiceId,
    );
    return match?.FileId ?? null;
  }

  // Verified live: supplier invoices have NO /pdf endpoint. The source document
  // is reached in two steps — resolve the FileId from SupplierInvoiceFileConnections,
  // then download the file binary from the inbox file API. The file (and its
  // connection) can lag the webhook, so a missing connection or a transient
  // 404/429 download is retried with exponential backoff. On final failure we
  // throw; the webhook route then falls back to JSON metadata.
  //
  // IMPORTANT: requires the `connectfile` scope on the Fortnox
  // integration (Developer Portal) — see resolveSupplierInvoiceFileId.
  async getInvoicePdf(input: {
    tenantId: string;
    externalInvoiceId: string;
  }): Promise<Buffer> {
    for (let attempt = 1; attempt <= this.retry.attempts; attempt++) {
      const fileId = await this.resolveSupplierInvoiceFileId(
        input.tenantId,
        input.externalInvoiceId,
      );

      if (fileId) {
        const token = await this.accessTokenFor(input.tenantId);
        const response = await fetch(`${this.cfg.apiBaseUrl}/inbox/${fileId}`, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/octet-stream",
          },
        });

        if (response.ok) {
          return Buffer.from(await response.arrayBuffer());
        }

        const isLastAttempt = attempt === this.retry.attempts;
        if (!RETRYABLE_PDF_STATUS.has(response.status) || isLastAttempt) {
          throw new Error(
            `Fortnox file download failed for invoice ${input.externalInvoiceId}: ${response.status}`,
          );
        }
      } else if (attempt === this.retry.attempts) {
        throw new Error(
          `No file connection for supplier invoice ${input.externalInvoiceId} after ${this.retry.attempts} attempts`,
        );
      }

      const delayMs = this.retry.baseDelayMs * 2 ** (attempt - 1);
      logger.warn(
        {
          externalInvoiceId: input.externalInvoiceId,
          fileId,
          attempt,
          delayMs,
        },
        "Fortnox supplier-invoice file not ready, retrying with backoff",
      );
      await sleep(delayMs);
    }

    // Unreachable: the loop either returns or throws on the last attempt.
    throw new Error(
      `Fortnox PDF fetch exhausted retries for invoice ${input.externalInvoiceId}`,
    );
  }
}
