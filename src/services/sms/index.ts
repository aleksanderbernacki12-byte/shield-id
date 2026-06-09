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
    provider = config.useRealApis
      ? new TwilioSmsProvider(config.twilio)
      : new MockSmsProvider();
    logger.info({ real: config.useRealApis }, "SMS provider initialized");
  }
  return provider;
}
