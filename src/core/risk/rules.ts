import type {
  AiRiskAssessment,
  DetectionResult,
  RiskLevel,
  RiskSignals,
} from "../../types";

/** YELLOW threshold: current amount exceeds 300% of the historical average. */
export const AMOUNT_SPIKE_RATIO = 3;

// Case-insensitive substrings matched against the PDF Creator/Producer metadata.
// A legitimate accounting platform (Fortnox, Visma, Björn Lundén, etc.) stamps
// its own name here. Presence of any entry below is a strong signal that the
// document was built outside a real ERP — either a design tool or a bare PDF
// library that is common in script-based fake-invoice pipelines.
export const KNOWN_FRAUD_PDF_TOOLS = [
  // ── Design / layout tools — never used by real accounting software ──────────
  "canva",
  "figma",
  "adobe illustrator",
  "adobe indesign",
  "affinity publisher",
  "affinity designer",
  "inkscape",
  "scribus",
  "microsoft publisher",
  "sketch",
  "coreldraw",

  // ── Bare PDF-generation libraries — common in automated fake-invoice kits ──
  "wkhtmltopdf", // headless WebKit → PDF; ubiquitous in fraud toolkits
  "tcpdf", // PHP lib; top result for "php invoice generator" tutorials
  "fpdf", // older PHP lib; same risk profile
  "mpdf", // PHP lib
  "dompdf", // PHP lib
  "reportlab", // Python; default in many scraper/generator scripts
  "weasyprint", // Python HTML→PDF
  "jspdf", // client-side JS PDF; no legitimate ERP uses it
  "pdfkit", // Node/Ruby wrapper around wkhtmltopdf
  "puppeteer", // headless Chrome PDF; no ERP uses it as its stamped name
  "playwright", // same as puppeteer
  "phantomjs", // deprecated headless browser; still found in old kits
  "html2pdf", // generic label used by several JS/PHP converters
  "itext", // Java lib; only suspicious when combined with other signals
];

const ORDER: Record<RiskLevel, number> = { GREEN: 0, YELLOW: 1, RED: 2 };

/** Returns the more severe of two risk levels. */
export function escalate(a: RiskLevel, b: RiskLevel): RiskLevel {
  return ORDER[a] >= ORDER[b] ? a : b;
}

export function pdfMatchesFraudTool(
  creator?: string,
  producer?: string,
): boolean {
  const haystack = `${creator ?? ""} ${producer ?? ""}`.toLowerCase();
  return KNOWN_FRAUD_PDF_TOOLS.some((tool) => haystack.includes(tool));
}

// Pure combination of DB-derived signals and the AI verdict into a final tier.
// The final level is the most severe of the rule-based level and the AI's level.
export function evaluateRisk(
  signals: RiskSignals,
  ai: AiRiskAssessment,
): DetectionResult {
  const reasons: string[] = [];
  let ruleLevel: RiskLevel = "GREEN";

  if (signals.bankAccountChanged) {
    ruleLevel = escalate(ruleLevel, "RED");
    reasons.push("Bank account changed and does not match vendor history.");
  }
  if (signals.pdfMatchesFraudTool) {
    ruleLevel = escalate(ruleLevel, "RED");
    reasons.push("PDF metadata matches a known fraud-generation tool.");
  }
  if (signals.layoutPreviouslyBlocked) {
    // Same template as an invoice an admin already blocked — the fraudster has
    // only changed the company name. Block immediately.
    ruleLevel = escalate(ruleLevel, "RED");
    reasons.push(
      "Invoice layout matches a template previously BLOCKED for fraud.",
    );
  }
  if (signals.layoutReusedByOtherVendor) {
    // Two distinct vendors sending the exact same unique text structure. Could
    // be a shared fraud template — needs manual review (unless it is a known
    // standard template, which the AI is asked to weigh).
    ruleLevel = escalate(ruleLevel, "YELLOW");
    reasons.push(
      "Invoice layout is reused by a different vendor in this tenant.",
    );
  }
  if (
    signals.amountRatio !== null &&
    signals.amountRatio > AMOUNT_SPIKE_RATIO
  ) {
    ruleLevel = escalate(ruleLevel, "YELLOW");
    reasons.push(
      `Amount is ${signals.amountRatio.toFixed(1)}x the vendor's historical average.`,
    );
  }
  if (signals.pdfCreatorNew) {
    ruleLevel = escalate(ruleLevel, "YELLOW");
    reasons.push("New (but not flagged) PDF creator for this vendor.");
  }

  const riskLevel = escalate(ruleLevel, ai.riskLevel);
  reasons.push(
    `AI (${ai.riskLevel}, score ${ai.riskScore.toFixed(2)}): ${ai.reasoning}`,
  );

  return {
    riskLevel,
    aiRiskScore: ai.riskScore,
    reasoning: reasons.join(" "),
    signals,
  };
}
