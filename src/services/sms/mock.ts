import type { SmsMessage, SmsProvider } from "../../types";
import { logger } from "../../lib/logger";

export class MockSmsProvider implements SmsProvider {
  async sendSms(message: SmsMessage): Promise<void> {
    logger.info({ to: message.to, body: message.body }, "[mock sms] sendSms");
  }
}
