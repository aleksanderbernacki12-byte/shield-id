import type { AppConfig } from "./config";

// Fail-closed boot guard. The system must never silently fall back to mocks in
// production, nor accept webhooks while the signature secret is empty. This refuses
// to start when real APIs are demanded but their credentials are absent, listing
// every missing variable so the operator sees exactly what to set.
export function assertRuntimeConfig(config: AppConfig): void {
  const missing: string[] = [];
  const requireVar = (present: unknown, name: string): void => {
    if (!present && !missing.includes(name)) missing.push(name);
  };

  if (config.useRealApis) {
    requireVar(config.openai.apiKey, "OPENAI_API_KEY");
    requireVar(config.twilio.accountSid, "TWILIO_ACCOUNT_SID");
    requireVar(config.twilio.authToken, "TWILIO_AUTH_TOKEN");
    requireVar(config.twilio.fromNumber, "TWILIO_FROM_NUMBER");
    requireVar(config.fortnox.clientId, "FORTNOX_CLIENT_ID");
    requireVar(config.fortnox.clientSecret, "FORTNOX_CLIENT_SECRET");
    requireVar(config.fortnox.webhookSecret, "FORTNOX_WEBHOOK_SECRET");
  }

  // Webhook signature must fail closed: an empty secret would silently 401 all
  // traffic, so refuse to boot whenever signature verification is required.
  if (config.requireWebhookSignature) {
    requireVar(config.fortnox.webhookSecret, "FORTNOX_WEBHOOK_SECRET");
  }

  if (missing.length > 0) {
    throw new Error(
      `Refusing to start — missing required production configuration: ${missing.join(", ")}. ` +
        "Set these variables, or disable USE_REAL_APIS / REQUIRE_WEBHOOK_SIGNATURE for local development.",
    );
  }
}
