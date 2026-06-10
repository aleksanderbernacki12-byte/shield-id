import type {
  FortnoxClient,
  FortnoxComment,
  FortnoxInvoiceState,
  FortnoxStatusUpdate,
  FortnoxSupplierInvoiceSummary,
  PlatformIntegrationRow,
} from "../../types";
import type { FortnoxConfig } from "../../lib/config";
import { findIntegration, updateIntegrationTokens } from "../../db/queries";
import { logger } from "../../lib/logger";

const FORTNOX_PLATFORM = "fortnox";
// Refresh slightly ahead of expiry so an in-flight request never races the clock.
const TOKEN_EXPIRY_SKEW_MS = 60_000;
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

  // Returns a usable access token, transparently refreshing it via the stored
  // refresh_token when token_expires_at has passed (or is about to).
  private async accessTokenFor(tenantId: string): Promise<string> {
    const integration = await findIntegration(tenantId, FORTNOX_PLATFORM);
    if (!integration) {
      throw new Error(`No Fortnox integration for tenant ${tenantId}`);
    }

    if (this.isTokenExpired(integration)) {
      if (!integration.refresh_token) {
        throw new Error(
          `Fortnox access token expired and no refresh token for tenant ${tenantId}`,
        );
      }
      return this.refreshAccessToken(tenantId, integration.refresh_token);
    }

    if (!integration.access_token) {
      throw new Error(`No Fortnox access token for tenant ${tenantId}`);
    }
    return integration.access_token;
  }

  private isTokenExpired(integration: PlatformIntegrationRow): boolean {
    if (!integration.access_token) return true;
    // No recorded expiry — treat the token as valid and let the API reject it.
    if (!integration.token_expires_at) return false;
    const expiresAt = new Date(integration.token_expires_at).getTime();
    return Date.now() >= expiresAt - TOKEN_EXPIRY_SKEW_MS;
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

  private async request(
    tenantId: string,
    path: string,
    init: { method: string; body?: unknown },
  ): Promise<Response> {
    const token = await this.accessTokenFor(tenantId);
    const response = await fetch(`${this.cfg.apiBaseUrl}${path}`, {
      method: init.method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: init.body ? JSON.stringify(init.body) : undefined,
    });
    if (!response.ok) {
      const text = await response.text();
      throw new Error(
        `Fortnox ${init.method} ${path} failed: ${response.status} ${text}`,
      );
    }
    return response;
  }

  async setInvoiceStatus(update: FortnoxStatusUpdate): Promise<void> {
    await this.request(
      update.tenantId,
      `/supplierinvoices/${update.externalInvoiceId}`,
      {
        method: "PUT",
        body: {
          SupplierInvoice: {
            FinalPayDate: null,
            Cancelled: false,
            status: update.status,
          },
        },
      },
    );
    logger.info(
      { externalInvoiceId: update.externalInvoiceId, status: update.status },
      "Fortnox invoice status updated",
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

  // CONFIRM (PDF path) — official Fortnox docs: supplier invoices have NO
  // /pdf or /externalprint action (only customer Invoices expose print/preview).
  // The source document is reached via SupplierInvoiceFileConnections: list the
  // connection for the invoice to get a FileId, then download it from the
  // file/inbox/archive API. The `/supplierinvoices/{id}/pdf` call below will
  // therefore 404 against the live API — wire up the file-connection flow once
  // the smoke test confirms the exact field names. The webhook already falls
  // back to JSON metadata on failure, so fraud detection degrades gracefully.
  //
  // The file may lag the webhook, so transient 404/429 responses are retried
  // with exponential backoff before giving up.
  async getInvoicePdf(input: {
    tenantId: string;
    externalInvoiceId: string;
  }): Promise<Buffer> {
    const url = `${this.cfg.apiBaseUrl}/supplierinvoices/${input.externalInvoiceId}/pdf`;

    for (let attempt = 1; attempt <= this.retry.attempts; attempt++) {
      const token = await this.accessTokenFor(input.tenantId);
      const response = await fetch(url, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/pdf",
        },
      });

      if (response.ok) {
        return Buffer.from(await response.arrayBuffer());
      }

      const isLastAttempt = attempt === this.retry.attempts;
      if (!RETRYABLE_PDF_STATUS.has(response.status) || isLastAttempt) {
        throw new Error(
          `Fortnox PDF fetch failed for invoice ${input.externalInvoiceId}: ${response.status}`,
        );
      }

      const delayMs = this.retry.baseDelayMs * 2 ** (attempt - 1);
      logger.warn(
        {
          externalInvoiceId: input.externalInvoiceId,
          status: response.status,
          attempt,
          delayMs,
        },
        "Fortnox PDF not ready, retrying with backoff",
      );
      await sleep(delayMs);
    }

    // Unreachable: the loop either returns or throws on the last attempt.
    throw new Error(
      `Fortnox PDF fetch exhausted retries for invoice ${input.externalInvoiceId}`,
    );
  }
}
