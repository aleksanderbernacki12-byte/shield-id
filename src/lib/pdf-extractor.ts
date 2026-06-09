import { createHash } from "node:crypto";
import { PDFParse } from "pdf-parse";
import type { PdfMetadata } from "../types";

function pickString(info: unknown, key: string): string | undefined {
  if (info === null || typeof info !== "object") return undefined;
  const value = (info as Record<string, unknown>)[key];
  const str = typeof value === "string" ? value.trim() : undefined;
  return str || undefined;
}

/**
 * Strips the variable parts of an invoice (amounts, dates, invoice/account/org
 * numbers) and keeps only the static label scaffolding — "Fakturanr", "Moms",
 * "Bankgiro", "Totalt", … . Two invoices built from the same template normalize
 * to the same string regardless of the values printed on them.
 */
export function normalizeLayoutText(text: string): string {
  return (
    text
      .toLowerCase()
      // Any whitespace-delimited token containing a digit is variable data:
      // amounts, dates, invoice numbers, bankgiro/org/account numbers. Drop it.
      .replace(/\S*\d\S*/g, " ")
      // Currency markers and symbols that travel alongside stripped amounts.
      .replace(/[€$£%]|\bkr\b|\bsek\b/g, " ")
      // Collapse every whitespace run (newlines included) into a single space.
      .replace(/\s+/g, " ")
      .trim()
  );
}

/**
 * Parses a PDF buffer and returns Creator/Producer metadata plus a structural
 * layout hash: SHA-256 over the page count and the normalized label scaffolding
 * (see {@link normalizeLayoutText}). The same fake template re-submitted under
 * different vendor identities collides on this hash even when the amounts,
 * dates and Creator/Producer metadata differ.
 *
 * Throws on invalid or unparseable input — callers should catch and fall back
 * to whatever metadata was already available from the webhook JSON payload.
 */
export async function extractPdfMetadata(buffer: Buffer): Promise<PdfMetadata> {
  const parser = new PDFParse({ data: buffer });
  try {
    const info = await parser.getInfo();
    const text = await parser.getText();

    const creator = pickString(info.info, "Creator");
    const producer = pickString(info.info, "Producer");

    const layoutHash = createHash("sha256")
      .update(`${text.total}:${normalizeLayoutText(text.text)}`)
      .digest("hex");

    return { creator, producer, layoutHash };
  } finally {
    await parser.destroy().catch(() => undefined);
  }
}
