import { logger } from "../../lib/logger";
import { buildMagicLinkUrl } from "../../lib/magic-link";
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
  logger.info(
    {
      tenantId: params.tenant.id,
      externalInvoiceId: params.invoice.externalInvoiceId,
      riskLevel: params.riskLevel,
      verifyUrl: url,
    },
    `[NOTIFY] ${params.riskLevel} invoice from ${params.invoice.vendor.name} — review: ${url}`,
  );
}
