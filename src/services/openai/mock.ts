import type {
  AiAssessmentInput,
  AiProvider,
  AiRiskAssessment,
  RiskLevel,
} from "../../types";
import { logger } from "../../lib/logger";

// Deterministic local stand-in for the OpenAI engine (CLAUDE.md §10).
// Triggers risk purely from hardcoded amounts / words so tests and local dev
// never touch the network or spend tokens.
const RED_AMOUNT = 999999;
const YELLOW_AMOUNT = 100000;
const RED_WORDS = ["fraud", "bedrägeri", "urgent change"];

export class MockAiProvider implements AiProvider {
  async assessInvoiceRisk(input: AiAssessmentInput): Promise<AiRiskAssessment> {
    const { invoice, layoutHistory } = input;
    const haystack = invoice.vendor.name.toLowerCase();

    let riskLevel: RiskLevel = "GREEN";
    let riskScore = 0.1;
    let reasoning = "Mock engine: invoice matches expected vendor patterns.";

    if (
      invoice.amount >= RED_AMOUNT ||
      RED_WORDS.some((word) => haystack.includes(word)) ||
      layoutHistory?.previouslyBlocked
    ) {
      riskLevel = "RED";
      riskScore = 0.95;
      reasoning = layoutHistory?.previouslyBlocked
        ? "Mock engine: invoice layout matches a previously blocked fraud template."
        : "Mock engine: amount or vendor name matched a hardcoded RED trigger.";
    } else if (layoutHistory?.reusedByOtherVendor) {
      riskLevel = "YELLOW";
      riskScore = 0.5;
      reasoning =
        "Mock engine: invoice layout is reused by a different vendor.";
    } else if (invoice.amount >= YELLOW_AMOUNT) {
      riskLevel = "YELLOW";
      riskScore = 0.5;
      reasoning = "Mock engine: amount above the YELLOW threshold.";
    }

    logger.debug(
      { externalInvoiceId: invoice.externalInvoiceId, riskLevel },
      "Mock AI assessment",
    );
    return { riskLevel, riskScore, reasoning };
  }
}
