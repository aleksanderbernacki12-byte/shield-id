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
const LOOKALIKE_TRIGGERS = [
  "bolagsverket",
  "skatteverket",
  "skatterevisorer",
  "patent- och registreringsverket",
];
const VAGUE_TRIGGERS = ["enligt överenskommelse"];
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

    if (LOOKALIKE_TRIGGERS.some((trigger) => vendor.includes(trigger))) {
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
