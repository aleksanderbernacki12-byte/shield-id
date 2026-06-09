import OpenAI from "openai";
import type {
  AiAssessmentInput,
  AiProvider,
  AiRiskAssessment,
  RiskLevel,
} from "../../types";
import type { OpenAiConfig } from "../../lib/config";
import { logger } from "../../lib/logger";

const RISK_SCHEMA = {
  name: "invoice_risk_assessment",
  strict: true,
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["riskLevel", "riskScore", "reasoning"],
    properties: {
      riskLevel: { type: "string", enum: ["GREEN", "YELLOW", "RED"] },
      riskScore: {
        type: "number",
        description: "0.0 (safe) to 1.0 (certain fraud)",
      },
      reasoning: { type: "string" },
    },
  },
} as const;

const SYSTEM_PROMPT =
  "You are a fraud-detection engine for Swedish B2B supplier invoices. " +
  "Your task is to detect vendor-infiltration and invoice fraud. " +
  "Analyse the invoice data and vendor history provided, then respond ONLY " +
  "with the structured JSON schema — no prose outside the schema fields.\n\n" +
  "Key signals to weigh:\n" +
  "1. BANK ACCOUNT: A changed Bankgiro, Plusgiro, or IBAN that does not appear " +
  "   in the vendor's known-account history is the strongest individual RED signal.\n" +
  "2. PDF METADATA (Creator / Producer): Cross-reference the value against the " +
  "   vendor's expected document origin. A legitimate Fortnox or Visma invoice " +
  "   carries that system's name in the metadata. Flag RED if the metadata instead " +
  "   shows a design tool (Canva, Figma, Adobe Illustrator, Affinity Publisher, " +
  "   Inkscape, Scribus) or a bare PDF library (wkhtmltopdf, TCPDF, FPDF, jsPDF, " +
  "   Puppeteer, Playwright, ReportLab, WeasyPrint, dompdf, mPDF). These tools are " +
  "   never used by real accounting platforms.\n" +
  "3. AMOUNT ANOMALY: An invoice materially above the vendor's historical average " +
  "   warrants YELLOW unless another signal makes it RED.\n" +
  "4. NEW VENDOR: Treat first-invoice vendors with elevated suspicion, especially " +
  "   when combined with any other anomaly.\n" +
  "5. TEMPLATE ABUSE (layoutHistory): The invoice's PDF layout is fingerprinted and " +
  "   compared against this tenant's history. If layoutHistory.previouslyBlocked is " +
  "   true, this exact template was on an invoice an admin already BLOCKED for fraud — " +
  "   the fraudster has only changed the company name; flag RED. If " +
  "   layoutHistory.reusedByOtherVendor is true, two distinct vendors are sending the " +
  "   identical unique text structure; flag at least YELLOW and call for manual review, " +
  "   unless it is plausibly a generic standard template.\n\n" +
  "Risk levels: GREEN = matches expected patterns; YELLOW = anomaly worth noting " +
  "but not blocking; RED = strong fraud indicator, soft-lock the invoice. " +
  "Set riskScore to a value between 0.0 (certainly safe) and 1.0 (certainly fraud).";

export class OpenAiProvider implements AiProvider {
  private readonly client: OpenAI;
  private readonly model: string;

  constructor(cfg: OpenAiConfig) {
    this.client = new OpenAI({ apiKey: cfg.apiKey });
    this.model = cfg.model;
  }

  async assessInvoiceRisk(input: AiAssessmentInput): Promise<AiRiskAssessment> {
    const response = await this.client.chat.completions.create({
      model: this.model,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: JSON.stringify(input) },
      ],
      response_format: { type: "json_schema", json_schema: RISK_SCHEMA },
    });

    const content = response.choices[0]?.message?.content;
    if (!content) {
      throw new Error("OpenAI returned an empty risk assessment");
    }

    const parsed = JSON.parse(content) as {
      riskLevel: RiskLevel;
      riskScore: number;
      reasoning: string;
    };

    logger.debug(
      {
        externalInvoiceId: input.invoice.externalInvoiceId,
        riskLevel: parsed.riskLevel,
      },
      "OpenAI risk assessment",
    );

    return {
      riskLevel: parsed.riskLevel,
      riskScore: Math.min(1, Math.max(0, parsed.riskScore)),
      reasoning: parsed.reasoning,
    };
  }
}
