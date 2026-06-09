/**
 * Structural layout fingerprinting: normalizeLayoutText must collapse the
 * variable parts of an invoice (amounts, dates, invoice/account/org numbers)
 * so that two invoices built from the same template hash identically, while a
 * genuinely different layout does not.
 */

import { createHash } from "node:crypto";
import { describe, it, expect } from "vitest";
import { normalizeLayoutText } from "../src/lib/pdf-extractor";

// A Swedish invoice template with its variable fields filled in two ways.
const TEMPLATE_INVOICE_A = `
Faktura
Fakturanr: 2024-00123
Fakturadatum: 2024-01-15
Förfallodatum: 2024-02-14
Leverantör: Acme AB
Belopp: 12 500,00 kr
Moms (25%): 2 500,00 kr
Bankgiro: 123-4567
Att betala: 15 000,00 SEK
Totalt
`;

// Same template, different invoice number, dates, amounts and bankgiro.
const TEMPLATE_INVOICE_B = `
Faktura
Fakturanr: 2026-99887
Fakturadatum: 2026-06-01
Förfallodatum: 2026-07-01
Leverantör: Acme AB
Belopp: 987 654,00 kr
Moms (25%): 246 913,50 kr
Bankgiro: 998-7766
Att betala: 1 234 567,50 SEK
Totalt
`;

// A different template entirely: different labels / scaffolding.
const OTHER_TEMPLATE = `
Invoice
Number: 555
Date: 2024-01-15
Supplier: Acme AB
Net amount: 12 500,00
VAT: 2 500,00
IBAN: SE35 5000 0000 0549 1000 0003
Amount due: 15 000,00
Grand total
`;

function layoutHash(text: string, pages: number): string {
  return createHash("sha256")
    .update(`${pages}:${normalizeLayoutText(text)}`)
    .digest("hex");
}

describe("normalizeLayoutText", () => {
  it("strips amounts, dates and account numbers, leaving only the label scaffolding", () => {
    const normalized = normalizeLayoutText(TEMPLATE_INVOICE_A);

    // Static labels survive…
    expect(normalized).toContain("fakturanr");
    expect(normalized).toContain("moms");
    expect(normalized).toContain("bankgiro");
    expect(normalized).toContain("totalt");

    // …variable values do not.
    expect(normalized).not.toMatch(/\d/);
    expect(normalized).not.toContain("123-4567");
    expect(normalized).not.toContain("kr");
    expect(normalized).not.toContain("sek");
  });

  it("produces identical output for two invoices from the same template", () => {
    expect(normalizeLayoutText(TEMPLATE_INVOICE_A)).toBe(
      normalizeLayoutText(TEMPLATE_INVOICE_B),
    );
  });
});

describe("layout hash (page count + normalized scaffolding)", () => {
  it("collides for the same template regardless of amounts/dates/numbers", () => {
    expect(layoutHash(TEMPLATE_INVOICE_A, 1)).toBe(
      layoutHash(TEMPLATE_INVOICE_B, 1),
    );
  });

  it("differs when the underlying template (labels) differs", () => {
    expect(layoutHash(TEMPLATE_INVOICE_A, 1)).not.toBe(
      layoutHash(OTHER_TEMPLATE, 1),
    );
  });

  it("differs when the page count differs even for identical text", () => {
    expect(layoutHash(TEMPLATE_INVOICE_A, 1)).not.toBe(
      layoutHash(TEMPLATE_INVOICE_A, 2),
    );
  });
});
