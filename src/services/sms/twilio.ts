import twilio, { type Twilio } from "twilio";
import type { SmsMessage, SmsProvider } from "../../types";
import type { TwilioConfig } from "../../lib/config";
import { logger } from "../../lib/logger";

export class TwilioSmsProvider implements SmsProvider {
  private readonly client: Twilio;
  private readonly fromNumber: string;

  constructor(cfg: TwilioConfig) {
    this.client = twilio(cfg.accountSid, cfg.authToken);
    this.fromNumber = cfg.fromNumber;
  }

  async sendSms(message: SmsMessage): Promise<void> {
    await this.client.messages.create({
      to: message.to,
      from: this.fromNumber,
      body: message.body,
    });
    logger.info({ to: message.to }, "SMS sent via Twilio");
  }
}
