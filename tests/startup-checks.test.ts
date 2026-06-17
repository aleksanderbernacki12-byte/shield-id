import { describe, it, expect } from "vitest";
import { assertRuntimeConfig } from "../src/lib/startup-checks";
import type { AppConfig } from "../src/lib/config";

// A fully-populated, production-valid config. Tests clone + break individual
// fields to assert the fail-closed behaviour.
function baseConfig(over: Partial<AppConfig> = {}): AppConfig {
  return {
    nodeEnv: "production",
    port: 3000,
    baseUrl: "https://shieldid.se",
    appOnboardingUrl: "https://shieldid.se/onboarding",
    useRealApis: true,
    requireWebhookSignature: true,
    supabase: { url: "https://x.supabase.co", serviceRoleKey: "k", anonKey: "a" },
    openai: { apiKey: "sk-real", model: "gpt-4o" },
    twilio: { accountSid: "AC1", authToken: "tok", fromNumber: "+46700000000" },
    fortnox: {
      clientId: "cid",
      clientSecret: "csec",
      webhookSecret: "wsec",
      tokenUrl: "https://t",
      apiBaseUrl: "https://api",
      authUrl: "https://auth",
      scope: "companyinformation supplierinvoice connectfile",
    },
    stripe: { secretKey: "sk", webhookSecret: "wh" },
    sync: { historicalDays: 90, pageSize: 100, throttleMs: 0, stuckMinutes: 10 },
    magicLinkSecret: "magic",
    cronSecret: "cron",
    supportEmail: "",
    ...over,
  };
}

describe("assertRuntimeConfig", () => {
  it("passes when real APIs are demanded and every credential is present", () => {
    expect(() => assertRuntimeConfig(baseConfig())).not.toThrow();
  });

  it("does not require external credentials when useRealApis is false", () => {
    expect(() =>
      assertRuntimeConfig(
        baseConfig({
          useRealApis: false,
          requireWebhookSignature: false,
          openai: { apiKey: "", model: "gpt-4o" },
          twilio: { accountSid: "", authToken: "", fromNumber: "" },
          fortnox: {
            ...baseConfig().fortnox,
            clientId: "",
            clientSecret: "",
            webhookSecret: "",
          },
        }),
      ),
    ).not.toThrow();
  });

  it("crashes and names every missing key when useRealApis is true", () => {
    let message = "";
    try {
      assertRuntimeConfig(
        baseConfig({
          openai: { apiKey: "", model: "gpt-4o" },
          twilio: { accountSid: "", authToken: "", fromNumber: "" },
          fortnox: {
            ...baseConfig().fortnox,
            clientId: "",
            clientSecret: "",
            webhookSecret: "",
          },
        }),
      );
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("OPENAI_API_KEY");
    expect(message).toContain("TWILIO_ACCOUNT_SID");
    expect(message).toContain("TWILIO_AUTH_TOKEN");
    expect(message).toContain("TWILIO_FROM_NUMBER");
    expect(message).toContain("FORTNOX_CLIENT_ID");
    expect(message).toContain("FORTNOX_CLIENT_SECRET");
    expect(message).toContain("FORTNOX_WEBHOOK_SECRET");
  });

  it("fails closed: requireWebhookSignature with an empty secret throws even without real APIs", () => {
    expect(() =>
      assertRuntimeConfig(
        baseConfig({
          useRealApis: false,
          requireWebhookSignature: true,
          fortnox: { ...baseConfig().fortnox, webhookSecret: "" },
        }),
      ),
    ).toThrow(/FORTNOX_WEBHOOK_SECRET/);
  });

  it("does not list a variable twice when both checks fire", () => {
    let message = "";
    try {
      assertRuntimeConfig(
        baseConfig({ fortnox: { ...baseConfig().fortnox, webhookSecret: "" } }),
      );
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message.match(/FORTNOX_WEBHOOK_SECRET/g)).toHaveLength(1);
  });
});
