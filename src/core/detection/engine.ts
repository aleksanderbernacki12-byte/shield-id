import type {
  DetectionResult,
  RiskSignals,
  UniversalInvoice,
} from "../../types";
import {
  findLayoutHashHistory,
  historicalAverageAmount,
  listBankAccounts,
  listPdfFingerprints,
} from "../../db/queries";
import { getAiProvider } from "../../services/openai";
import { logger } from "../../lib/logger";
import { evaluateRisk, pdfMatchesFraudTool } from "../risk/rules";

// The core engine. Operates ONLY on UniversalInvoice + vendor history from the
// DB (CLAUDE.md §4). Loads history BEFORE the webhook records this invoice, so
// a changed bank account is compared against prior state, not itself.
export async function analyzeInvoice(
  invoice: UniversalInvoice,
  vendorId: string,
  opts: { useAi?: boolean } = {},
): Promise<DetectionResult> {
  const [bankAccounts, pdfFingerprints, avgAmount] = await Promise.all([
    listBankAccounts(invoice.tenantId, vendorId),
    listPdfFingerprints(invoice.tenantId, vendorId),
    historicalAverageAmount(invoice.tenantId, vendorId),
  ]);

  const bankAccountKnown = bankAccounts.some(
    (account) =>
      account.account_type === invoice.bankAccount.type &&
      account.account_number === invoice.bankAccount.number,
  );
  const vendorHasAccounts = bankAccounts.length > 0;

  const hasPdf = Boolean(
    invoice.pdfMetadata?.creator || invoice.pdfMetadata?.producer,
  );
  const fraudTool =
    hasPdf &&
    pdfMatchesFraudTool(
      invoice.pdfMetadata?.creator,
      invoice.pdfMetadata?.producer,
    );
  const pdfSeen = pdfFingerprints.some(
    (fingerprint) =>
      (fingerprint.creator ?? "") === (invoice.pdfMetadata?.creator ?? "") &&
      (fingerprint.producer ?? "") === (invoice.pdfMetadata?.producer ?? ""),
  );

  // Template-abuse pre-screen: cross-reference this invoice's layout fingerprint
  // against the tenant's history. Skipped when the PDF yielded no layout hash.
  const layoutHash = invoice.pdfMetadata?.layoutHash;
  const layoutHistory = layoutHash
    ? await findLayoutHashHistory(invoice.tenantId, layoutHash, vendorId)
    : { blockedBefore: false, reusedByOtherVendor: false };

  const signals: RiskSignals = {
    vendorIsNew: !vendorHasAccounts && pdfFingerprints.length === 0,
    bankAccountKnown,
    bankAccountChanged: vendorHasAccounts && !bankAccountKnown,
    amountRatio: avgAmount && avgAmount > 0 ? invoice.amount / avgAmount : null,
    pdfCreatorNew:
      hasPdf && pdfFingerprints.length > 0 && !pdfSeen && !fraudTool,
    pdfMatchesFraudTool: fraudTool,
    layoutPreviouslyBlocked: layoutHistory.blockedBefore,
    layoutReusedByOtherVendor:
      !layoutHistory.blockedBefore && layoutHistory.reusedByOtherVendor,
  };

  // Deterministic path (opts.useAi === false): score from the DB-derived signals
  // alone, no AI call. Used by the background pipeline (CLAUDE.md §5 rules).
  if (opts.useAi === false) {
    return evaluateRisk(signals);
  }

  // AI semantic layer. Fail-safe: any OpenAI error (timeout, parse, outage) must
  // not take down analysis — log it and fall back to the deterministic verdict.
  try {
    const ai = await getAiProvider().assessInvoiceRisk({
      invoice,
      knownBankAccounts: bankAccounts.map((account) => ({
        type: account.account_type,
        number: account.account_number,
        trustLevel: account.trust_level,
      })),
      historicalAverageAmount: avgAmount,
      knownPdfFingerprints: pdfFingerprints.map((fingerprint) => ({
        creator: fingerprint.creator ?? undefined,
        producer: fingerprint.producer ?? undefined,
      })),
      layoutHistory: {
        previouslyBlocked: signals.layoutPreviouslyBlocked,
        reusedByOtherVendor: signals.layoutReusedByOtherVendor,
      },
    });
    return evaluateRisk(signals, ai);
  } catch (error) {
    logger.error(
      { err: error, externalInvoiceId: invoice.externalInvoiceId },
      "AI assessment failed — falling back to the deterministic verdict",
    );
    return evaluateRisk(signals);
  }
}
