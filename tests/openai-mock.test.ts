/**
 * MockAiProvider mirrors the production SYSTEM_PROMPT for offline dev/tests.
 * The lookalike rule must never flag a real Swedish authority named exactly,
 * but must still flag impersonations with deviating additions.
 */

import { describe, it, expect } from "vitest";
import { MockAiProvider } from "../src/services/openai/mock";
import type { AiAssessmentInput, UniversalInvoice } from "../src/types";

const provider = new MockAiProvider();

function input(invoice: Partial<UniversalInvoice>): AiAssessmentInput {
  return {
    invoice: {
      tenantId: "t1",
      externalInvoiceId: "INV-1",
      vendor: { externalVendorId: "V1", name: "Acme AB" },
      bankAccount: { type: "bankgiro", number: "50501055" },
      amount: 5000,
      currency: "SEK",
      rawPayload: {},
      ...invoice,
    },
    knownBankAccounts: [],
    historicalAverageAmount: null,
    knownPdfFingerprints: [],
  };
}

function codes(result: { riskFactors?: { code: string }[] }): string[] {
  return (result.riskFactors ?? []).map((factor) => factor.code);
}

describe("MockAiProvider — LOOKALIKE_BRAND parity with the prompt", () => {
  it.each(["Skatteverket", "Bolagsverket", "PRV", "skatteverket"])(
    "treats the exact authority %s as legitimate (GREEN)",
    async (name) => {
      const result = await provider.assessInvoiceRisk(
        input({ vendor: { externalVendorId: "V1", name } }),
      );
      expect(result.riskLevel).toBe("GREEN");
      expect(codes(result)).not.toContain("LOOKALIKE_BRAND");
    },
  );

  it.each(["Skatteverket AB", "Bolagsverket Sverige AB", "Skatterevisorer i Sverige"])(
    "flags the impersonation %s as LOOKALIKE_BRAND (RED)",
    async (name) => {
      const result = await provider.assessInvoiceRisk(
        input({ vendor: { externalVendorId: "V1", name } }),
      );
      expect(result.riskLevel).toBe("RED");
      expect(codes(result)).toContain("LOOKALIKE_BRAND");
    },
  );

  it("leaves an ordinary vendor GREEN with no factors", async () => {
    const result = await provider.assessInvoiceRisk(
      input({ vendor: { externalVendorId: "V1", name: "Renia Lokalvård AB" } }),
    );
    expect(result.riskLevel).toBe("GREEN");
    expect(result.riskFactors).toEqual([]);
  });
});
