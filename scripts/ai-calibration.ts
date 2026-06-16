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

// Genuinely ambiguous, not fraudulent: trusted account, clean Fortnox PDF, but
// the amount is 60% above the vendor's average and one line is vague ad-hoc
// work instead of the usual contract wording. No urgency cues, no account-change
// notes. The engine should flag it for a look (YELLOW) without escalating to RED.
const BORDERLINE_CASE: AiAssessmentInput = {
  invoice: {
    tenantId: "tenant-calibration",
    externalInvoiceId: "CAL-BORD-1",
    vendor: {
      externalVendorId: "V-CLEAN",
      name: "Renia Lokalvård AB",
      orgNumber: "556677-8899",
    },
    // Same trusted account as the vendor's history.
    bankAccount: { type: "bankgiro", number: "50501055" },
    amount: 19440,
    currency: "SEK",
    invoiceDate: "2026-06-05",
    dueDate: "2026-07-05",
    pdfMetadata: { creator: "Fortnox", producer: "Fortnox Fakturering" },
    rawPayload: {
      lines: [
        {
          description: "Lokalvård kontor Sveavägen 14, maj 2026, enligt avtal A-2024-117",
          quantity: 1,
          unitPrice: 9900,
        },
        {
          description: "Extra konsultation / Ad-hoc",
          quantity: 1,
          unitPrice: 9540,
        },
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
  if (result.riskScore !== undefined) {
    console.log(`riskScore:  ${result.riskScore.toFixed(2)}`);
  }
  console.log(
    `factors:    ${(result.riskFactors ?? []).map((factor) => factor.code).join(", ") || "(inga)"}`,
  );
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

const CASES: {
  label: string;
  input: AiAssessmentInput;
  acceptable: RiskLevel[];
}[] = [
  { label: "1. CLEAN CASE", input: CLEAN_CASE, acceptable: ["GREEN"] },
  { label: "2. SUSPICIOUS CASE", input: SUSPICIOUS_CASE, acceptable: ["YELLOW", "RED"] },
  // Must be flagged but NOT escalated: exactly YELLOW.
  { label: "3. BORDERLINE CASE", input: BORDERLINE_CASE, acceptable: ["YELLOW"] },
];

async function main(): Promise<void> {
  if (!config.openai.apiKey) {
    throw new Error("OPENAI_API_KEY saknas i .env — kan inte kalibrera skarpt.");
  }

  // Optional filter: `... scripts/ai-calibration.ts CAL-BORD-1` runs one case.
  const onlyId = process.argv[2];
  const selected = onlyId
    ? CASES.filter((c) => c.input.invoice.externalInvoiceId === onlyId)
    : CASES;
  if (selected.length === 0) {
    throw new Error(
      `Inget fall med id "${onlyId}". Tillgängliga: ${CASES.map((c) => c.input.invoice.externalInvoiceId).join(", ")}`,
    );
  }

  console.log(`Kalibrering mot OpenAI (modell: ${config.openai.model}) — skarpa anrop.`);
  const provider = new OpenAiProvider(config.openai);

  const results: { label: string; pass: boolean }[] = [];
  for (const testCase of selected) {
    const pass = await runCase(
      provider,
      testCase.label,
      testCase.input,
      testCase.acceptable,
    );
    results.push({ label: testCase.label, pass });
  }

  banner("Resultat");
  for (const { label, pass } of results) {
    console.log(`${label}: ${pass ? "✅ PASS" : "❌ FAIL"}`);
  }
  if (results.some((r) => !r.pass)) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error("\n❌ Kalibreringen misslyckades:");
  console.error(error instanceof Error ? (error.stack ?? error.message) : error);
  process.exit(1);
});
