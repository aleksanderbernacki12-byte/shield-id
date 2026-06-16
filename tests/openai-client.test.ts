/**
 * OpenAiProvider semantic assessment: the OpenAI SDK is mocked so we assert the
 * request shape (model from config, strict json_schema, line-item input) and that
 * the structured response is parsed into { riskLevel, riskFactors } with a derived
 * reasoning — and that SDK errors surface so the engine can fall back.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const create = vi.hoisted(() => vi.fn());
vi.mock("openai", () => ({
  default: class {
    chat = { completions: { create } };
    constructor(_config: unknown) {}
  },
}));

import { OpenAiProvider } from "../src/services/openai/client";
import type { AiAssessmentInput, UniversalInvoice } from "../src/types";

function makeInput(over: Partial<UniversalInvoice> = {}): AiAssessmentInput {
  return {
    invoice: {
      tenantId: "t1",
      externalInvoiceId: "INV-1",
      vendor: { externalVendorId: "V1", name: "Domän & Webb Sverige AB" },
      bankAccount: { type: "bankgiro", number: "50501055" },
      amount: 4900,
      currency: "SEK",
      lineItems: [
        { description: "Domänregistrering .com", quantity: 1, unitPrice: 4900 },
      ],
      rawPayload: {},
      ...over,
    },
    knownBankAccounts: [],
    historicalAverageAmount: null,
    knownPdfFingerprints: [],
  };
}

function reply(body: unknown) {
  return { choices: [{ message: { content: JSON.stringify(body) } }] };
}

const provider = new OpenAiProvider({ apiKey: "sk-test", model: "gpt-4o" });

beforeEach(() => {
  vi.clearAllMocks();
});

describe("OpenAiProvider — semantic structured output", () => {
  it("parses the response into riskLevel + riskFactors and derives reasoning", async () => {
    create.mockResolvedValue(
      reply({
        riskLevel: "RED",
        riskFactors: [
          {
            code: "SEMANTIC_FRAUD_SUSPECTED",
            description: "Kataloghaj-mönster.",
          },
        ],
      }),
    );

    const result = await provider.assessInvoiceRisk(makeInput());

    expect(result.riskLevel).toBe("RED");
    expect(result.riskFactors).toEqual([
      { code: "SEMANTIC_FRAUD_SUSPECTED", description: "Kataloghaj-mönster." },
    ]);
    expect(result.reasoning).toContain("Kataloghaj-mönster.");
    // riskScore is intentionally absent from the schema — derived by the engine.
    expect(result.riskScore).toBeUndefined();
  });

  it("uses the configured model + a strict json_schema, and sends the line items", async () => {
    create.mockResolvedValue(reply({ riskLevel: "GREEN", riskFactors: [] }));

    await provider.assessInvoiceRisk(makeInput());

    const call = create.mock.calls[0]![0] as {
      model: string;
      response_format: { type: string; json_schema: { strict: boolean } };
      messages: { role: string; content: string }[];
    };
    expect(call.model).toBe("gpt-4o");
    expect(call.response_format.type).toBe("json_schema");
    expect(call.response_format.json_schema.strict).toBe(true);
    const userMsg = call.messages.find((m) => m.role === "user")!;
    expect(userMsg.content).toContain("Domänregistrering");
    expect(userMsg.content).toContain("Domän & Webb Sverige AB");
  });

  it("returns a default reasoning for a clean GREEN with no factors", async () => {
    create.mockResolvedValue(reply({ riskLevel: "GREEN", riskFactors: [] }));

    const result = await provider.assessInvoiceRisk(makeInput());

    expect(result.riskLevel).toBe("GREEN");
    expect(result.riskFactors).toEqual([]);
    expect(result.reasoning).toBe("Inga semantiska bedrägeriindikatorer.");
  });

  it("surfaces an SDK error so the engine can fall back", async () => {
    create.mockRejectedValue(new Error("rate limited"));

    await expect(provider.assessInvoiceRisk(makeInput())).rejects.toThrow(
      "rate limited",
    );
  });

  it("throws on an empty completion", async () => {
    create.mockResolvedValue({ choices: [{ message: { content: "" } }] });

    await expect(provider.assessInvoiceRisk(makeInput())).rejects.toThrow();
  });
});
