import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import express, { Router } from "express";
import { config } from "../lib/config";
import { logger } from "../lib/logger";
import { verifyFortnoxSignature } from "../lib/crypto";
import { adaptFortnoxSupplierInvoice } from "../adapters/fortnox";
import {
  findTenantByOrgNumber,
  setInvoiceAnalysisStatus,
  upsertFortnoxInvoice,
  upsertIntegrationTokens,
} from "../db/queries";
import { getFortnoxClient } from "../services/fortnox";
import { analyzeAndPersist } from "../services/fortnox/pipeline";
import {
  enqueueHistoricalSync,
  hashRawSupplierInvoice,
} from "../services/fortnox/sync";
import { runHistoricalScan } from "../services/fortnox/historical";

export const fortnoxRouter = Router();

const FORTNOX_PLATFORM = "fortnox";

// SANDBOX DEBUG ONLY: write the freshly minted access token to .env as
// FORTNOX_ACCESS_TOKEN so the smoke-test script can read it without DB wiring.
// Never run this in production — access tokens belong in the DB, not a file.
function persistAccessTokenToEnv(accessToken: string): void {
  const envPath = resolve(process.cwd(), ".env");
  const line = `FORTNOX_ACCESS_TOKEN=${accessToken}`;
  const existing = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
  const next = /^FORTNOX_ACCESS_TOKEN=.*$/m.test(existing)
    ? existing.replace(/^FORTNOX_ACCESS_TOKEN=.*$/m, line)
    : existing.replace(/\n*$/, "\n") + `${line}\n`;
  writeFileSync(envPath, next);
}

interface FortnoxTokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}

// Builds the URL we bounce the user back to when OAuth ends without a usable
// result. The frontend reads `integration_status` to show a clear message
// (e.g. "declined" → "You cancelled the connection", "error" → "Something went
// wrong, try again"). Works for both web URLs and mobile deep links.
function onboardingRedirectUrl(
  integrationStatus: string,
  extraParams: Record<string, string> = {},
): string {
  const url = new URL(config.appOnboardingUrl);
  url.searchParams.set("integration_status", integrationStatus);
  for (const [key, value] of Object.entries(extraParams)) {
    url.searchParams.set(key, value);
  }
  return url.toString();
}

// Exchanges the one-time authorization code for tokens (authorization_code grant).
async function exchangeAuthCode(code: string): Promise<FortnoxTokenResponse> {
  const basic = Buffer.from(
    `${config.fortnox.clientId}:${config.fortnox.clientSecret}`,
  ).toString("base64");

  const response = await fetch(config.fortnox.tokenUrl, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: `${config.baseUrl}/fortnox/callback`,
    }),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(
      `Fortnox auth code exchange failed: ${response.status} ${text}`,
    );
  }
  return (await response.json()) as FortnoxTokenResponse;
}

// Starts the OAuth handshake: redirects to Fortnox consent with `state` set to
// the tenant id, so the callback can attribute the tokens. Use this instead of
// hand-building the authorize URL (which is how `state` goes missing).
//   GET /fortnox/auth?tenant=<tenantId>   (or set FORTNOX_OAUTH_TENANT_ID)
fortnoxRouter.get("/auth", (req, res) => {
  const tenantId =
    (typeof req.query.tenant === "string" && req.query.tenant) ||
    process.env.FORTNOX_OAUTH_TENANT_ID;
  if (!tenantId) {
    return res.status(400).json({
      error:
        "missing tenant — pass ?tenant=<id> or set FORTNOX_OAUTH_TENANT_ID",
    });
  }

  const authorizeUrl = new URL(config.fortnox.authUrl);
  authorizeUrl.searchParams.set("client_id", config.fortnox.clientId);
  authorizeUrl.searchParams.set(
    "redirect_uri",
    `${config.baseUrl}/fortnox/callback`,
  );
  authorizeUrl.searchParams.set("scope", config.fortnox.scope);
  authorizeUrl.searchParams.set("state", tenantId);
  authorizeUrl.searchParams.set("response_type", "code");
  // access_type=offline is required for Fortnox to return a refresh_token.
  authorizeUrl.searchParams.set("access_type", "offline");

  return res.redirect(authorizeUrl.toString());
});

// OAuth redirect target. The token exchange + integration save happen
// synchronously (so we only return 200 once the tenant is genuinely connected);
// the historical scan is then kicked off fire-and-forget so the client isn't
// blocked on it.
fortnoxRouter.get("/callback", async (req, res) => {
  try {
    const { code, state, error, error_description } = req.query;

    // The user cancelled consent (error=access_denied) or Fortnox returned an
    // OAuth error. Don't dump raw JSON at the browser — log for traceability
    // (Railway captures stderr) and bounce back to onboarding with a status the
    // frontend can explain.
    if (typeof error === "string" && error) {
      console.error(
        `Fortnox OAuth declined/error: error=${error} description=${
          typeof error_description === "string" ? error_description : "(none)"
        }`,
      );
      const status = error === "access_denied" ? "declined" : "error";
      return res.redirect(onboardingRedirectUrl(status));
    }

    // No error param but also no code — a broken/incomplete callback. Same
    // graceful redirect rather than a bare "missing code" JSON response.
    if (typeof code !== "string" || !code) {
      console.error(
        "Fortnox OAuth callback missing authorization code (no error param)",
      );
      return res.redirect(onboardingRedirectUrl("error"));
    }
    // `state` normally carries the tenant id we set in GET /fortnox/auth. For a
    // hand-built sandbox URL that omits it, fall back to FORTNOX_OAUTH_TENANT_ID.
    // CONFIRM at deploy: state should be an opaque, signed value bound to the
    // tenant + a CSRF nonce, not the raw tenant id.
    const tenantId =
      typeof state === "string" && state
        ? state
        : process.env.FORTNOX_OAUTH_TENANT_ID;
    if (!tenantId) {
      // We have a valid code but nothing to attribute it to — a system/config
      // problem, not a user decline. Log it and redirect with a distinct
      // error_type so the frontend can tell this apart from a normal failure.
      console.error(
        "Fortnox OAuth callback could not resolve a tenant (no state, no FORTNOX_OAUTH_TENANT_ID)",
      );
      return res.redirect(
        onboardingRedirectUrl("error", { error_type: "system_error" }),
      );
    }

    const tokens = await exchangeAuthCode(code);
    const tokenExpiresAt = new Date(
      Date.now() + tokens.expires_in * 1000,
    ).toISOString();

    await upsertIntegrationTokens(tenantId, FORTNOX_PLATFORM, {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      tokenExpiresAt,
    });

    // SANDBOX DEBUG ONLY — dumps the raw tokens to the terminal so they can be
    // copied for manual API testing. REMOVE before production: secrets must
    // never hit the logs in a real deployment.
    logger.info(
      {
        tenantId,
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token,
        expires_in: tokens.expires_in,
      },
      "Fortnox tokens obtained (SANDBOX DEBUG — remove before prod)",
    );

    // SANDBOX DEBUG ONLY — also persist to .env so `npm run smoke:sandbox` can
    // pick up FORTNOX_ACCESS_TOKEN. Dev-only so tests never mutate .env; never
    // blocks OAuth.
    if (config.nodeEnv === "development") {
      try {
        persistAccessTokenToEnv(tokens.access_token);
        logger.info(
          { tenantId },
          "Wrote FORTNOX_ACCESS_TOKEN to .env (SANDBOX DEBUG)",
        );
      } catch (err) {
        logger.warn({ err }, "Could not persist FORTNOX_ACCESS_TOKEN to .env");
      }
    }

    // Connection established — bounce the user back into the app's onboarding
    // flow with a success status (Zero-UI: never render raw JSON at the user).
    res.redirect(onboardingRedirectUrl("success"));

    // Fire-and-forget the "aha-moment" scan (quick vendor-count tier estimate)
    // and the deep historical sync (paginated 90-day backfill + analysis). Both
    // swallow their own errors, so these detached promises can never produce an
    // unhandled rejection.
    void runHistoricalScan(tenantId);
    void enqueueHistoricalSync(tenantId);
  } catch (error) {
    logger.error({ err: error }, "Fortnox OAuth callback failed");
    console.error("Fortnox OAuth callback failed:", error);
    if (!res.headersSent) {
      return res.redirect(
        onboardingRedirectUrl("error", { error_type: "system_error" }),
      );
    }
  }
});

// Notification-style webhook matching how Fortnox actually pushes: a small
// reference (org number + the changed invoice's GivenNumber), not the full
// invoice. We fetch the invoice by id and run the shared pipeline immediately for
// the fastest UX. The exact notification field names are tunable against live
// Fortnox; org-number routing mirrors the legacy webhook. express.raw is applied
// per-route so the signature is verified over the exact bytes Fortnox signed.
interface SupplierInvoiceNotification {
  tenantOrgNumber: string;
  givenNumber: string;
}

fortnoxRouter.post(
  "/webhooks/supplier-invoices",
  express.raw({ type: "*/*" }),
  async (req, res) => {
    try {
      const rawBody = req.body as Buffer;
      const signature =
        req.header("X-Fortnox-Signature") ?? req.header("X-Request-Signature");
      if (
        config.requireWebhookSignature &&
        !verifyFortnoxSignature(
          rawBody.toString("utf8"),
          signature,
          config.fortnox.webhookSecret,
        )
      ) {
        logger.warn(
          "Rejected Fortnox supplier-invoice webhook: invalid signature",
        );
        return res.status(401).json({ error: "invalid signature" });
      }

      const notification = JSON.parse(
        rawBody.toString("utf8"),
      ) as SupplierInvoiceNotification;

      if (!notification.givenNumber) {
        return res.status(400).json({ error: "missing givenNumber" });
      }
      const tenant = await findTenantByOrgNumber(notification.tenantOrgNumber);
      if (!tenant) {
        logger.warn(
          { orgNumber: notification.tenantOrgNumber },
          "Unknown tenant for supplier-invoice webhook",
        );
        return res.status(404).json({ error: "unknown tenant" });
      }

      // Fetch the full invoice, record it in the ledger, then analyze. The hash
      // gate makes a re-delivered notification a no-op (cached audit), and a real
      // change re-scores the existing audit.
      const raw = await getFortnoxClient().getSupplierInvoiceRaw({
        tenantId: tenant.id,
        givenNumber: notification.givenNumber,
      });
      const { changed } = await upsertFortnoxInvoice({
        tenantId: tenant.id,
        givenNumber: notification.givenNumber,
        invoiceHash: hashRawSupplierInvoice(raw),
      });
      const invoice = adaptFortnoxSupplierInvoice(raw, tenant.id);
      const outcome = await analyzeAndPersist(invoice, tenant, {
        reanalyze: changed,
        useAi: true,
        notify: true,
      });

      if (outcome.status !== "paused") {
        await setInvoiceAnalysisStatus(
          tenant.id,
          notification.givenNumber,
          outcome.riskLevel === "GREEN" ? "clean" : "flagged",
        );
      }

      return res.status(200).json({ status: "ok", outcome: outcome.status });
    } catch (error) {
      logger.error({ err: error }, "Supplier-invoice webhook failed");
      return res.status(500).json({ error: "internal error" });
    }
  },
);
