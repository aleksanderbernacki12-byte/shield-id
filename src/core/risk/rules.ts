import type {
  AiRiskAssessment,
  DetectionResult,
  RiskFactor,
  RiskLevel,
  RiskSignals,
} from "../../types";

/** YELLOW threshold: current amount exceeds 300% of the historical average. */
export const AMOUNT_SPIKE_RATIO = 3;

/** Deterministic score per level, used when scoring without an AI verdict. */
const DETERMINISTIC_SCORE: Record<RiskLevel, number> = {
  GREEN: 0,
  YELLOW: 0.5,
  RED: 0.9,
};

/** Strips spaces and dashes so numbers compare stably across formatting. */
export function stripSeparators(value: string): string {
  return value.replace(/[\s-]/g, "");
}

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

// Maps the DB-derived signals to structured risk factors (stable machine codes +
// human descriptions). The descriptions double as the reasoning text, so the codes
// and the prose stay in sync.
function signalsToRiskFactors(signals: RiskSignals): RiskFactor[] {
  const factors: RiskFactor[] = [];

  if (signals.bankAccountChanged) {
    factors.push({
      code: "NEW_BANKGIRO_DETECTED",
      severity: "RED",
      description: "Bank account changed and does not match vendor history.",
    });
  }
  if (signals.pdfMatchesFraudTool) {
    factors.push({
      code: "FRAUD_PDF_TOOL",
      severity: "RED",
      description: "PDF metadata matches a known fraud-generation tool.",
    });
  }
  if (signals.layoutPreviouslyBlocked) {
    // Same template as an invoice an admin already blocked — the fraudster has
    // only changed the company name. Block immediately.
    factors.push({
      code: "LAYOUT_PREVIOUSLY_BLOCKED",
      severity: "RED",
      description:
        "Invoice layout matches a template previously BLOCKED for fraud.",
    });
  }
  if (signals.layoutReusedByOtherVendor) {
    // Two distinct vendors sending the exact same unique text structure — could
    // be a shared fraud template; needs manual review.
    factors.push({
      code: "LAYOUT_REUSED_OTHER_VENDOR",
      severity: "YELLOW",
      description:
        "Invoice layout is reused by a different vendor in this tenant.",
    });
  }
  if (
    signals.amountRatio !== null &&
    signals.amountRatio > AMOUNT_SPIKE_RATIO
  ) {
    factors.push({
      code: "AMOUNT_SPIKE",
      severity: "YELLOW",
      description: `Amount is ${signals.amountRatio.toFixed(1)}x the vendor's historical average.`,
    });
  }
  if (signals.pdfCreatorNew) {
    factors.push({
      code: "NEW_PDF_CREATOR",
      severity: "YELLOW",
      description: "New (but not flagged) PDF creator for this vendor.",
    });
  }

  return factors;
}

// Pure combination of DB-derived signals (and an optional AI verdict) into a final
// tier. The rule level is the most severe of the fired factors; when an AI verdict
// is supplied the final level escalates to include it (legacy behavior). When `ai`
// is omitted the scoring is fully deterministic (the no-AI pipeline path).
export function evaluateRisk(
  signals: RiskSignals,
  ai?: AiRiskAssessment | null,
): DetectionResult {
  const riskFactors = signalsToRiskFactors(signals);
  const ruleLevel = riskFactors.reduce<RiskLevel>(
    (level, factor) => escalate(level, factor.severity),
    "GREEN",
  );
  const reasons = riskFactors.map((factor) => factor.description);

  if (!ai) {
    const riskLevel = ruleLevel;
    return {
      riskLevel,
      aiRiskScore: DETERMINISTIC_SCORE[riskLevel],
      reasoning: reasons.join(" ") || "No deterministic risk factors detected.",
      signals,
      riskFactors,
    };
  }

  const riskLevel = escalate(ruleLevel, ai.riskLevel);
  // Score: trust the model's number when given, else derive from the final level.
  const aiRiskScore = ai.riskScore ?? DETERMINISTIC_SCORE[riskLevel];

  // The AI's semantic findings join the deterministic factors and persist into
  // invoice_audits.risk_factors. Each takes the AI's overall level as its severity.
  const aiFactors: RiskFactor[] = (ai.riskFactors ?? []).map((factor) => ({
    code: factor.code,
    severity: ai.riskLevel,
    description: factor.description,
  }));

  reasons.push(
    `AI (${ai.riskLevel}, score ${aiRiskScore.toFixed(2)}): ${ai.reasoning}`,
  );

  return {
    riskLevel,
    aiRiskScore,
    reasoning: reasons.join(" "),
    signals,
    riskFactors: [...riskFactors, ...aiFactors],
  };
}

// Deterministic double-billing check: a SUSPECTED_DUPLICATE factor when a recent
// invoice from the same vendor shares this invoice's normalized number, or its
// exact amount. `recentRows` is pre-fetched (same vendor, within the time window,
// already excluding this invoice's own audit row). Numbers are stripped of
// spaces/dashes before comparison so formatting variants (INV-1 vs INV1) collide.
export function detectDuplicateFactor(
  current: { externalInvoiceId: string; amount: number },
  recentRows: { external_invoice_id: string; amount: number | null }[],
): RiskFactor | null {
  const currentNumber = stripSeparators(current.externalInvoiceId);

  for (const row of recentRows) {
    if (stripSeparators(row.external_invoice_id) === currentNumber) {
      return {
        code: "SUSPECTED_DUPLICATE",
        severity: "YELLOW",
        description: `Invoice number matches a recent invoice (${row.external_invoice_id}) from this vendor.`,
      };
    }
    if (row.amount !== null && row.amount === current.amount) {
      return {
        code: "SUSPECTED_DUPLICATE",
        severity: "YELLOW",
        description: `Amount matches a recent invoice (${row.external_invoice_id}) from this vendor.`,
      };
    }
  }

  return null;
}
