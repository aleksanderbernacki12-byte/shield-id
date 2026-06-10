import type { SmsProvider } from "../../types";
import { config } from "../../lib/config";
import { logger } from "../../lib/logger";
import { TwilioSmsProvider } from "./twilio";
import { MockSmsProvider } from "./mock";

let provider: SmsProvider | undefined;

// New providers (e.g. Inteliquent) plug in here behind the SmsProvider interface
// without touching any call site (CLAUDE.md §2).
export function getSmsProvider(): SmsProvider {
  if (!provider) {
    // Real mode needs actual Twilio credentials; with them missing the client
    // constructor throws. Fall back to the logging mock so an unconfigured SMS
    // gateway never blocks the RED flow — the message is still fully logged.
    const twilioConfigured = Boolean(
      config.twilio.accountSid && config.twilio.authToken,
    );
    if (config.useRealApis && !twilioConfigured) {
      logger.warn(
        "USE_REAL_APIS=true but Twilio credentials are missing — SMS falls back to terminal logging",
      );
    }
    const useReal = config.useRealApis && twilioConfigured;
    provider = useReal
      ? new TwilioSmsProvider(config.twilio)
      : new MockSmsProvider();
    logger.info({ real: useReal }, "SMS provider initialized");
  }
  return provider;
}
