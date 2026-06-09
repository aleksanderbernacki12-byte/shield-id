import { Router } from "express";
import { config } from "../lib/config";
import { logger } from "../lib/logger";
import { upsertIntegrationTokens } from "../db/queries";
import { runHistoricalScan } from "../services/fortnox/historical";

export const fortnoxRouter = Router();

const FORTNOX_PLATFORM = "fortnox";

interface FortnoxTokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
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

// OAuth redirect target. The token exchange + integration save happen
// synchronously (so we only return 200 once the tenant is genuinely connected);
// the historical scan is then kicked off fire-and-forget so the client isn't
// blocked on it.
fortnoxRouter.get("/callback", async (req, res) => {
  try {
    const { code, state } = req.query;
    if (typeof code !== "string" || typeof state !== "string") {
      return res.status(400).json({ error: "missing code or state" });
    }
    // `state` carries the tenant id we set when building the authorize URL.
    // CONFIRM at deploy: state should be an opaque, signed value bound to the
    // tenant + a CSRF nonce, not the raw tenant id.
    const tenantId = state;

    const tokens = await exchangeAuthCode(code);
    const tokenExpiresAt = new Date(
      Date.now() + tokens.expires_in * 1000,
    ).toISOString();

    await upsertIntegrationTokens(tenantId, FORTNOX_PLATFORM, {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      tokenExpiresAt,
    });

    // Let the client in immediately — the connection is established.
    res.status(200).json({ status: "connected" });

    // Fire-and-forget the "aha-moment" scan. runHistoricalScan swallows its own
    // errors, so this detached promise can never produce an unhandled rejection.
    void runHistoricalScan(tenantId);
  } catch (error) {
    logger.error({ err: error }, "Fortnox OAuth callback failed");
    if (!res.headersSent) {
      return res.status(500).json({ error: "oauth callback failed" });
    }
  }
});
