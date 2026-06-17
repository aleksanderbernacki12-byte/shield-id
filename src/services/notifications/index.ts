import { config } from "../../lib/config";
import { logger } from "../../lib/logger";
import { buildMagicLinkUrl } from "../../lib/magic-link";
import { redactToken } from "../../lib/redact";
import type { RiskLevel, TenantRow, UniversalInvoice } from "../../types";

// Placeholder notification channel for the async warning system. Whenever a flag
// (RED or YELLOW) mints a single-use verification token, this logs the finished
// /verify?token=… URL to the terminal so it can be opened during development.
// The real delivery channel for RED remains the SMS provider; this sits beside
// it and is the only out-of-band signal YELLOW gets. Swap the body of this
// function for a real transport (email/push) without touching call sites.
export function notifyVerificationLink(params: {
  tenant: TenantRow;
  invoice: UniversalInvoice;
  riskLevel: RiskLevel;
  token: string;
}): void {
  const url = buildMagicLinkUrl(params.token);
  // The token is a credential — never log the live link in production. In local
  // development the full link is kept (in the message string) so it stays clickable.
  const safeUrl = config.nodeEnv === "development" ? url : redactToken(url);
  logger.info(
    {
      tenantId: params.tenant.id,
      externalInvoiceId: params.invoice.externalInvoiceId,
      riskLevel: params.riskLevel,
    },
    `[NOTIFY] ${params.riskLevel} invoice from ${params.invoice.vendor.name} — review: ${safeUrl}`,
  );
}
