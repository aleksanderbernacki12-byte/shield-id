import OpenAI from "openai";
import type {
  AiAssessmentInput,
  AiFraudCode,
  AiProvider,
  AiRiskAssessment,
  AiRiskFactor,
  RiskLevel,
  UniversalInvoice,
} from "../../types";
import type { OpenAiConfig } from "../../lib/config";
import { logger } from "../../lib/logger";

// Exact structure the model must return (CLAUDE.md §2 — Structured Outputs).
const RISK_SCHEMA = {
  name: "semantic_fraud_assessment",
  strict: true,
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["riskLevel", "riskFactors"],
    properties: {
      riskLevel: { type: "string", enum: ["GREEN", "YELLOW", "RED"] },
      riskFactors: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["code", "description"],
          properties: {
            code: {
              type: "string",
              enum: [
                "SEMANTIC_FRAUD_SUSPECTED",
                "VAGUE_LINE_ITEMS",
                "LOOKALIKE_BRAND",
              ],
            },
            description: { type: "string" },
          },
        },
      },
    },
  },
} as const;

const SYSTEM_PROMPT =
  "Du är en cynisk, forensisk revisor specialiserad på svenska fakturabedrägerier, " +
  "tränad på mönstren i Svensk Handels varningslista. Din enda uppgift är att läsa " +
  "fakturatexten (leverantörsnamn, belopp, betalningstid och fakturarader) och avgöra " +
  "om den är en bluffaktura. Svara ENDAST enligt det strukturerade JSON-schemat — ingen " +
  "prosa utanför fälten. Beskrivningarna ska vara på svenska, tydliga och pedagogiska.\n\n" +
  "Leta efter exakt dessa tre semantiska varningsflaggor:\n" +
  "1. SEMANTIC_FRAUD_SUSPECTED (kataloghajar): Diffusa, lågvärdiga tjänster som gömmer sig " +
  "bakom officiella eller tvingande termer — t.ex. 'Årlig indexuppdatering', 'Registrering " +
  "i företagsdatabas', 'Domänförnyelse .com' (där avsändaren inte är den verkliga " +
  "registraren). Klassisk katalog-/registerbluff.\n" +
  "2. VAGUE_LINE_ITEMS (vaghet + press): Fakturarader utan specifikation ('Konsulttjänster " +
  "enligt överenskommelse') i kombination med ovanligt kort betalningstid (ca 2–5 dagar) " +
  "eller hot om omedelbart inkasso i texten.\n" +
  "3. LOOKALIKE_BRAND (namnhjälp): Leverantörsnamn som medvetet stavats fel eller efterliknar " +
  "kända myndigheter eller storföretag — t.ex. 'Bolagsverket AB', 'Skatterevisorer i Sverige'. " +
  "VIKTIGT: Rödflagga eller varna ALDRIG för en riktig, legitim svensk myndighet när avsändaren " +
  "heter EXAKT myndighetens namn (t.ex. 'Skatteverket', 'Bolagsverket', 'PRV', 'Patent- och " +
  "registreringsverket', 'Kronofogden'). En äkta myndighet är aldrig LOOKALIKE_BRAND. Fäll endast " +
  "utslag när namnet är ett FÖRSÖK ATT IMITERA en myndighet med avvikande tillägg eller förändring " +
  "(t.ex. 'Bolagsverket AB', 'Skatte- och bolagsregistret', 'Skatteverket Sverige AB').\n\n" +
  "Var KONSERVATIV: om fakturan ser ut som en helt vanlig, legitim affärstransaktion ska du " +
  "svara GREEN med en tom riskFactors-array. Flagga bara det du faktiskt kan motivera. " +
  "RED = stark bluffindikator (lås fakturan); YELLOW = avvikelse värd en tyst varning; " +
  "GREEN = ser legitim ut.";

/** Whole days between invoice date and due date, or null when either is absent. */
function paymentTermDays(invoice: UniversalInvoice): number | null {
  if (!invoice.invoiceDate || !invoice.dueDate) return null;
  const from = new Date(invoice.invoiceDate).getTime();
  const to = new Date(invoice.dueDate).getTime();
  if (Number.isNaN(from) || Number.isNaN(to)) return null;
  return Math.round((to - from) / (24 * 60 * 60 * 1000));
}

/** Flattens the invoice rows into one human-readable block for the prompt. */
function lineItemsText(invoice: UniversalInvoice): string {
  if (!invoice.lineItems || invoice.lineItems.length === 0) {
    return "(inga fakturarader tillgängliga)";
  }
  return invoice.lineItems
    .map((item) => {
      const qty = item.quantity !== undefined ? ` × ${item.quantity}` : "";
      const price = item.unitPrice !== undefined ? ` @ ${item.unitPrice}` : "";
      return `- ${item.description}${qty}${price}`;
    })
    .join("\n");
}

// The focused payload the semantic prompt reasons over — supplier name, amount,
// payment term and line items (CLAUDE.md: deterministic engine owns bank/PDF).
function buildUserContent(invoice: UniversalInvoice): string {
  const term = paymentTermDays(invoice);
  return JSON.stringify({
    supplier_name: invoice.vendor.name,
    total_amount: invoice.amount,
    currency: invoice.currency,
    payment_term_days: term,
    line_items: lineItemsText(invoice),
  });
}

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
        { role: "user", content: buildUserContent(input.invoice) },
      ],
      response_format: { type: "json_schema", json_schema: RISK_SCHEMA },
    });

    const content = response.choices[0]?.message?.content;
    if (!content) {
      throw new Error("OpenAI returned an empty risk assessment");
    }

    const parsed = JSON.parse(content) as {
      riskLevel: RiskLevel;
      riskFactors: { code: AiFraudCode; description: string }[];
    };

    const riskFactors: AiRiskFactor[] = parsed.riskFactors ?? [];

    logger.debug(
      {
        externalInvoiceId: input.invoice.externalInvoiceId,
        riskLevel: parsed.riskLevel,
        factorCount: riskFactors.length,
      },
      "OpenAI semantic risk assessment",
    );

    return {
      riskLevel: parsed.riskLevel,
      riskFactors,
      reasoning:
        riskFactors.map((factor) => factor.description).join(" ") ||
        "Inga semantiska bedrägeriindikatorer.",
    };
  }
}
