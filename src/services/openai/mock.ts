import type {
  AiAssessmentInput,
  AiProvider,
  AiRiskAssessment,
  AiRiskFactor,
  RiskLevel,
  UniversalInvoice,
} from "../../types";
import { logger } from "../../lib/logger";

// Deterministic local stand-in for the semantic OpenAI engine (CLAUDE.md §10).
// Fires the same three fraud codes purely from hardcoded Swedish trigger phrases
// so tests and local dev never touch the network or spend tokens.
const CATALOG_SHARK_TRIGGERS = [
  "domän",
  "domain",
  "registrering i företagsdatabas",
  "företagsregister",
  "indexuppdatering",
  "katalog",
];
// Real Swedish authorities: an exact name is legitimate (GREEN); the same name
// with any deviating addition ("Skatteverket AB") is an impersonation attempt
// that must trigger LOOKALIKE_BRAND — mirrors the production SYSTEM_PROMPT.
const AUTHORITY_NAMES = [
  "skatteverket",
  "bolagsverket",
  "prv",
  "patent- och registreringsverket",
  "kronofogden",
];
// Names that are never a legitimate authority — always an impersonation pattern.
const LOOKALIKE_TERMS = ["skatterevisorer"];
const VAGUE_TRIGGERS = ["enligt överenskommelse"];

// True only for impersonations: a name that contains a real authority but is not
// exactly that authority, or an inherently imitative term. An exact authority
// name returns false (legitimate, GREEN).
function isLookalikeBrand(vendorName: string): boolean {
  const name = vendorName.trim().toLowerCase();
  if (AUTHORITY_NAMES.includes(name)) return false;
  if (AUTHORITY_NAMES.some((authority) => name.includes(authority)))
    return true;
  return LOOKALIKE_TERMS.some((term) => name.includes(term));
}
const SHORT_PAYMENT_TERM_DAYS = 5;

function paymentTermDays(invoice: UniversalInvoice): number | null {
  if (!invoice.invoiceDate || !invoice.dueDate) return null;
  const from = new Date(invoice.invoiceDate).getTime();
  const to = new Date(invoice.dueDate).getTime();
  if (Number.isNaN(from) || Number.isNaN(to)) return null;
  return Math.round((to - from) / (24 * 60 * 60 * 1000));
}

export class MockAiProvider implements AiProvider {
  async assessInvoiceRisk(input: AiAssessmentInput): Promise<AiRiskAssessment> {
    const { invoice } = input;
    const vendor = invoice.vendor.name.toLowerCase();
    const items = (invoice.lineItems ?? [])
      .map((item) => item.description.toLowerCase())
      .join(" ");
    const haystack = `${vendor} ${items}`;

    const riskFactors: AiRiskFactor[] = [];
    let riskLevel: RiskLevel = "GREEN";

    if (isLookalikeBrand(invoice.vendor.name)) {
      riskFactors.push({
        code: "LOOKALIKE_BRAND",
        description:
          "Leverantörsnamnet efterliknar en känd myndighet eller storföretag.",
      });
      riskLevel = "RED";
    }

    if (CATALOG_SHARK_TRIGGERS.some((trigger) => haystack.includes(trigger))) {
      riskFactors.push({
        code: "SEMANTIC_FRAUD_SUSPECTED",
        description:
          "Diffus lågvärdig tjänst som döljs bakom officiell/tvingande term (kataloghaj).",
      });
      riskLevel = "RED";
    }

    const term = paymentTermDays(invoice);
    const vague =
      VAGUE_TRIGGERS.some((trigger) => haystack.includes(trigger)) ||
      (term !== null && term <= SHORT_PAYMENT_TERM_DAYS);
    if (vague) {
      riskFactors.push({
        code: "VAGUE_LINE_ITEMS",
        description:
          "Ospecificerade fakturarader i kombination med ovanligt kort betalningstid.",
      });
      if (riskLevel === "GREEN") riskLevel = "YELLOW";
    }

    logger.debug(
      {
        externalInvoiceId: invoice.externalInvoiceId,
        riskLevel,
        factorCount: riskFactors.length,
      },
      "Mock semantic AI assessment",
    );

    return {
      riskLevel,
      riskFactors,
      reasoning:
        riskFactors.map((factor) => factor.description).join(" ") ||
        "Mock engine: fakturatexten ser legitim ut.",
    };
  }
}
