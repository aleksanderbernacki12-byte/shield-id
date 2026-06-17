import { existsSync } from "node:fs";
import { resolve } from "node:path";

// Node 20.12+ loads .env natively — no dotenv dependency needed.
const envPath = resolve(process.cwd(), ".env");
if (existsSync(envPath)) {
  process.loadEnvFile(envPath);
}

export interface SupabaseConfig {
  url: string;
  serviceRoleKey: string;
  anonKey: string;
}

export interface OpenAiConfig {
  apiKey: string;
  model: string;
}

export interface TwilioConfig {
  accountSid: string;
  authToken: string;
  fromNumber: string;
}

export interface FortnoxConfig {
  clientId: string;
  clientSecret: string;
  webhookSecret: string;
  tokenUrl: string;
  // API base (no trailing slash). Override via FORTNOX_API_BASE_URL to point a
  // smoke test at the Fortnox sandbox/test environment without code changes.
  apiBaseUrl: string;
  // OAuth authorize endpoint + requested scopes, used by GET /fortnox/auth to
  // build the consent redirect.
  authUrl: string;
  scope: string;
}

export interface StripeConfig {
  secretKey: string;
  webhookSecret: string;
}

export interface SyncConfig {
  // How far back the historical backfill reaches.
  historicalDays: number;
  // Supplier invoices fetched per page.
  pageSize: number;
  // Proactive delay between Fortnox calls to stay under rate limits.
  throttleMs: number;
  // A processing job idle longer than this is treated as crashed and resumed.
  stuckMinutes: number;
}

export interface AppConfig {
  nodeEnv: string;
  port: number;
  baseUrl: string;
  // Where to send the user's browser after an OAuth flow ends (success or
  // cancelled/declined/error). Points at the app's onboarding/settings page or a
  // mobile deep link; defaults to this backend's own /onboarding result view.
  appOnboardingUrl: string;
  useRealApis: boolean;
  requireWebhookSignature: boolean;
  supabase: SupabaseConfig;
  openai: OpenAiConfig;
  twilio: TwilioConfig;
  fortnox: FortnoxConfig;
  stripe: StripeConfig;
  sync: SyncConfig;
  magicLinkSecret: string;
  cronSecret: string;
  // Optional support address shown on /verify error/expired pages. Empty ⇒ a
  // generic "kontakta Shield-ID support" line is shown instead.
  supportEmail: string;
}

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === "") {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function optional(name: string, fallback = ""): string {
  const value = process.env[name];
  return value === undefined || value.trim() === "" ? fallback : value;
}

const port = Number.parseInt(optional("PORT", "3000"), 10);
const baseUrl = optional("BASE_URL", `http://localhost:${port}`);

export const config: AppConfig = {
  nodeEnv: optional("NODE_ENV", "development"),
  port,
  baseUrl,
  appOnboardingUrl: optional("APP_ONBOARDING_URL", `${baseUrl}/onboarding`),
  useRealApis: optional("USE_REAL_APIS", "false") === "true",
  // Default ON: unsigned webhooks are rejected unless explicitly disabled for local dev.
  requireWebhookSignature:
    optional("REQUIRE_WEBHOOK_SIGNATURE", "true") === "true",
  supabase: {
    url: required("SUPABASE_URL"),
    serviceRoleKey: required("SUPABASE_SERVICE_ROLE_KEY"),
    anonKey: optional("SUPABASE_ANON_KEY"),
  },
  openai: {
    apiKey: optional("OPENAI_API_KEY"),
    model: optional("OPENAI_MODEL", "gpt-4o"),
  },
  twilio: {
    accountSid: optional("TWILIO_ACCOUNT_SID"),
    authToken: optional("TWILIO_AUTH_TOKEN"),
    fromNumber: optional("TWILIO_FROM_NUMBER"),
  },
  fortnox: {
    clientId: optional("FORTNOX_CLIENT_ID"),
    clientSecret: optional("FORTNOX_CLIENT_SECRET"),
    webhookSecret: optional("FORTNOX_WEBHOOK_SECRET"),
    tokenUrl: optional(
      "FORTNOX_TOKEN_URL",
      "https://apps.fortnox.se/oauth-v1/token",
    ),
    apiBaseUrl: optional(
      "FORTNOX_API_BASE_URL",
      "https://api.fortnox.se/3",
    ).replace(/\/+$/, ""),
    authUrl: optional(
      "FORTNOX_AUTH_URL",
      "https://apps.fortnox.se/oauth-v1/auth",
    ),
    scope: optional(
      "FORTNOX_OAUTH_SCOPE",
      "companyinformation supplierinvoice connectfile",
    ),
  },
  stripe: {
    secretKey: optional("STRIPE_SECRET_KEY"),
    webhookSecret: optional("STRIPE_WEBHOOK_SECRET"),
  },
  sync: {
    historicalDays: Number.parseInt(optional("HISTORICAL_SYNC_DAYS", "90"), 10),
    pageSize: Number.parseInt(optional("SYNC_PAGE_SIZE", "100"), 10),
    throttleMs: Number.parseInt(optional("SYNC_THROTTLE_MS", "200"), 10),
    stuckMinutes: Number.parseInt(optional("SYNC_STUCK_MINUTES", "10"), 10),
  },
  magicLinkSecret: required("MAGIC_LINK_SECRET"),
  cronSecret: optional("CRON_SECRET"),
  supportEmail: optional("SUPPORT_EMAIL"),
};
