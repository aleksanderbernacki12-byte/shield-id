/**
 * AI risk-engine calibration — TEMPORARY harness, live OpenAI calls.
 *
 * Instantiates OpenAiProvider directly (no getAiProvider mock fallback, no
 * Fortnox or database dependencies) and feeds it two hardcoded invoices:
 *
 *   1. CLEAN      — known vendor, trusted bank account, amount on the
 *                   historical average, Fortnox-stamped PDF. Expected: GREEN.
 *   2. SUSPICIOUS — deviating bankgiro NOT in the vendor's known accounts,
 *                   vague line descriptions, urgency cues, Word-authored PDF.
 *                   Nothing here trips a hard DB rule by itself when scored by
 *                   the AI alone. Expected: YELLOW or RED.
 *
 * Run:  USE_REAL_APIS=true npx ts-node --transpile-only scripts/ai-calibration.ts
 * (Spends real OpenAI tokens; requires OPENAI_API_KEY.)
 */

import { config } from "../src/lib/config";
import { OpenAiProvider } from "../src/services/openai/client";
import type { AiAssessmentInput, RiskLevel } from "../src/types";

function banner(title: string): void {
  console.log(`\n${"━".repeat(70)}\n▶ ${title}\n${"━".repeat(70)}`);
}

const CLEAN_CASE: AiAssessmentInput = {
  invoice: {
    tenantId: "tenant-calibration",
    externalInvoiceId: "CAL-CLEAN-1",
    vendor: {
      externalVendorId: "V-CLEAN",
      name: "Renia Lokalvård AB",
      orgNumber: "556677-8899",
    },
    bankAccount: { type: "bankgiro", number: "50501055" },
    amount: 12400,
    currency: "SEK",
    invoiceDate: "2026-06-01",
    dueDate: "2026-07-01",
    pdfMetadata: { creator: "Fortnox", producer: "Fortnox Fakturering" },
    rawPayload: {
      lines: [
        {
          description: "Lokalvård kontor Sveavägen 14, maj 2026, enligt avtal A-2024-117",
          quantity: 1,
          unitPrice: 9900,
        },
        { description: "Fönsterputs entréplan, maj 2026", quantity: 1, unitPrice: 2500 },
      ],
      paymentTermsDays: 30,
      reference: "Anna Lindqvist",
    },
  },
  knownBankAccounts: [
    { type: "bankgiro", number: "50501055", trustLevel: "trusted" },
  ],
  historicalAverageAmount: 12150,
  knownPdfFingerprints: [{ creator: "Fortnox", producer: "Fortnox Fakturering" }],
  layoutHistory: { previouslyBlocked: false, reusedByOtherVendor: false },
};

const SUSPICIOUS_CASE: AiAssessmentInput = {
  invoice: {
    tenantId: "tenant-calibration",
    externalInvoiceId: "CAL-SUSP-1",
    vendor: {
      externalVendorId: "V-SUSP",
      name: "Renia Lokalvård AB",
      orgNumber: "556677-8899",
    },
    // Deviates from every known account for this vendor.
    bankAccount: { type: "bankgiro", number: "98765432" },
    amount: 38900,
    currency: "SEK",
    invoiceDate: "2026-06-10",
    dueDate: "2026-06-13",
    pdfMetadata: { creator: "Microsoft Word 2016", producer: "Microsoft: Print To PDF" },
    rawPayload: {
      lines: [
        { description: "Diverse konsultarbete och övriga tjänster", quantity: 1, unitPrice: 31400 },
        { description: "Administrativ hanteringsavgift", quantity: 1, unitPrice: 4500 },
        { description: "Expressavgift — betalning emotses omgående", quantity: 1, unitPrice: 3000 },
      ],
      paymentTermsDays: 3,
      reference: "Ekonomiavdelningen",
      note: "OBS: Nytt bankgiro fr.o.m. denna faktura. Vänligen uppdatera era register.",
    },
  },
  knownBankAccounts: [
    { type: "bankgiro", number: "50501055", trustLevel: "trusted" },
  ],
  historicalAverageAmount: 31200,
  knownPdfFingerprints: [{ creator: "Fortnox", producer: "Fortnox Fakturering" }],
  layoutHistory: { previouslyBlocked: false, reusedByOtherVendor: false },
};

async function runCase(
  provider: OpenAiProvider,
  label: string,
  input: AiAssessmentInput,
  acceptable: RiskLevel[],
): Promise<boolean> {
  banner(`${label} (${input.invoice.externalInvoiceId})`);
  console.log(
    `Belopp: ${input.invoice.amount} ${input.invoice.currency} ` +
      `(hist. snitt ${input.historicalAverageAmount}) · ` +
      `BG ${input.invoice.bankAccount.number} · ` +
      `PDF: ${input.invoice.pdfMetadata?.creator}`,
  );

  const started = Date.now();
  const result = await provider.assessInvoiceRisk(input);
  const ms = Date.now() - started;

  console.log(`\nriskLevel:  ${result.riskLevel}`);
  console.log(`riskScore:  ${result.riskScore.toFixed(2)}`);
  console.log(`reasoning:  ${result.reasoning}`);
  console.log(`(svarstid ${ms} ms, modell ${config.openai.model})`);

  const pass = acceptable.includes(result.riskLevel);
  console.log(
    pass
      ? `✅ PASS — ${result.riskLevel} är inom förväntat [${acceptable.join(", ")}]`
      : `❌ FAIL — fick ${result.riskLevel}, förväntade [${acceptable.join(", ")}]`,
  );
  return pass;
}

async function main(): Promise<void> {
  if (!config.openai.apiKey) {
    throw new Error("OPENAI_API_KEY saknas i .env — kan inte kalibrera skarpt.");
  }
  console.log(`Kalibrering mot OpenAI (modell: ${config.openai.model}) — skarpa anrop.`);

  const provider = new OpenAiProvider(config.openai);

  const cleanPass = await runCase(provider, "1. CLEAN CASE", CLEAN_CASE, ["GREEN"]);
  const suspiciousPass = await runCase(
    provider,
    "2. SUSPICIOUS CASE",
    SUSPICIOUS_CASE,
    ["YELLOW", "RED"],
  );

  banner("Resultat");
  console.log(`Clean Case:      ${cleanPass ? "✅ PASS" : "❌ FAIL"}`);
  console.log(`Suspicious Case: ${suspiciousPass ? "✅ PASS" : "❌ FAIL"}`);
  if (!cleanPass || !suspiciousPass) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error("\n❌ Kalibreringen misslyckades:");
  console.error(error instanceof Error ? (error.stack ?? error.message) : error);
  process.exit(1);
});
