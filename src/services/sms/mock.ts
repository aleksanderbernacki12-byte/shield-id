import type { SmsMessage, SmsProvider } from "../../types";
import { config } from "../../lib/config";
import { logger } from "../../lib/logger";
import { redactToken } from "../../lib/redact";

export class MockSmsProvider implements SmsProvider {
  async sendSms(message: SmsMessage): Promise<void> {
    // The body carries the live magic link; mask it in the logs except in local
    // development. Kept in the message string so the dev link stays clickable.
    const body =
      config.nodeEnv === "development"
        ? message.body
        : redactToken(message.body);
    logger.info({ to: message.to }, `[mock sms] sendSms: ${body}`);
  }
}
