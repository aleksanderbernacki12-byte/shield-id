import { Router } from "express";
import type { Response } from "express";
import { logger } from "../lib/logger";
import { hashToken, isExpired } from "../lib/magic-link";
import { adaptFortnoxInvoice } from "../adapters/fortnox";
import { getFortnoxClient } from "../services/fortnox";
import {
  consumeMagicLink,
  findAuditByMagicLinkHash,
  setBankAccountTrust,
  updateInvoiceAuditStatus,
} from "../db/queries";
import type { FortnoxWebhookPayload, InvoiceAuditRow } from "../types";

export const verifyRouter = Router();

const SOFT_LOCK_STATUS = "Ej klar";
const UNLOCK_STATUS = "Klar";

// ─── view model ────────────────────────────────────────────────────────────────
interface VerifyView {
  riskLevel: InvoiceAuditRow["risk_level"];
  vendorName: string;
  orgNumber: string;
  invoiceNumber: string;
  amount: number | null;
  currency: string;
  bankLabel: string;
  bankNumber: string;
  /** 0–100 integer, derived from the 0.00–1.00 ai_risk_score column. */
  riskScore: number;
  reasoning: string;
}

// Vendor name/org are not columns on invoice_audits — recover them by adapting
// the retained raw payload. Amount/currency prefer the audit columns, falling
// back to the adapted invoice when those were not captured.
function buildView(audit: InvoiceAuditRow): VerifyView {
  let vendorName = "Okänd leverantör";
  let orgNumber = "–";
  let amount = audit.amount !== null ? Number(audit.amount) : null;
  let currency = audit.currency ?? "SEK";
  let bankLabel = "Konto";
  let bankNumber = "–";

  try {
    const universal = adaptFortnoxInvoice(
      audit.raw_payload as FortnoxWebhookPayload,
      audit.tenant_id,
    );
    if (universal.vendor.name) vendorName = universal.vendor.name;
    if (universal.vendor.orgNumber) orgNumber = universal.vendor.orgNumber;
    if (amount === null) amount = universal.amount;
    if (!audit.currency) currency = universal.currency;
    if (universal.bankAccount.number) {
      bankLabel = bankAccountLabel(universal.bankAccount.type);
      bankNumber = universal.bankAccount.number;
    }
  } catch (error) {
    logger.warn(
      { err: error, auditId: audit.id },
      "Could not adapt raw payload for verify view",
    );
  }

  return {
    riskLevel: audit.risk_level,
    vendorName,
    orgNumber,
    invoiceNumber: audit.external_invoice_id,
    amount,
    currency,
    bankLabel,
    bankNumber,
    riskScore: Math.round((audit.ai_risk_score ?? 0) * 100),
    reasoning: audit.ai_reasoning ?? "Ingen motivering tillgänglig.",
  };
}

// ─── rendering ─────────────────────────────────────────────────────────────────
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatAmount(amount: number | null): string {
  if (amount === null) return "Okänt belopp";
  try {
    return new Intl.NumberFormat("sv-SE", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    return String(amount);
  }
}

function bankAccountLabel(type: string): string {
  switch (type) {
    case "bankgiro":
      return "Bankgiro";
    case "plusgiro":
      return "Plusgiro";
    case "iban":
      return "IBAN";
    default:
      return "Kontonummer";
  }
}

// Risk-driven palette. RED uses red warning colors, YELLOW amber; GREEN/fallback
// stays neutral slate. Classes are Tailwind utilities (loaded via the CDN below).
interface RiskTheme {
  banner: string;
  label: string;
  labelText: string;
  scoreText: string;
  dot: string;
  ping: string;
  blockBtn: string;
}

function riskTheme(level: InvoiceAuditRow["risk_level"]): RiskTheme {
  if (level === "RED") {
    return {
      banner: "bg-red-50 border-red-200",
      label: "Hög risk identifierad",
      labelText: "text-red-700",
      scoreText: "text-red-900",
      dot: "bg-red-500",
      ping: "bg-red-400",
      blockBtn: "bg-red-600 hover:bg-red-700 active:bg-red-800",
    };
  }
  if (level === "YELLOW") {
    return {
      banner: "bg-amber-50 border-amber-200",
      label: "Avvikelse upptäckt",
      labelText: "text-amber-700",
      scoreText: "text-amber-900",
      dot: "bg-amber-500",
      ping: "bg-amber-400",
      blockBtn: "bg-amber-600 hover:bg-amber-700 active:bg-amber-800",
    };
  }
  return {
    banner: "bg-slate-50 border-slate-200",
    label: "Granskning",
    labelText: "text-slate-500",
    scoreText: "text-slate-900",
    dot: "bg-slate-400",
    ping: "bg-slate-300",
    blockBtn: "bg-slate-700 hover:bg-slate-800 active:bg-slate-900",
  };
}

// Official Tailwind CDN + Inter (Tailwind's default sans is kept as the fallback
// stack). A tiny inline <style> only sets the font so there is no FOUC.
function htmlPage(title: string, body: string): string {
  return `<!doctype html>
<html lang="sv">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} — Shield-ID</title>
<script src="https://cdn.tailwindcss.com"></script>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap" rel="stylesheet">
<style>body{font-family:'Inter',ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif}</style>
</head>
<body class="min-h-screen bg-slate-100 text-slate-900 antialiased">
${body}
</body>
</html>`;
}

const SHIELD_SVG = `<svg viewBox="0 0 24 24" fill="currentColor" class="h-5 w-5" aria-hidden="true"><path d="M12 2 4 5v6c0 5 3.4 8.5 8 11 4.6-2.5 8-6 8-11V5l-8-3Z"/></svg>`;

const HEADER = `<header class="mb-5 flex items-center gap-3">
  <div class="flex h-9 w-9 items-center justify-center rounded-lg bg-slate-900 text-white">${SHIELD_SVG}</div>
  <div class="leading-tight">
    <div class="text-[11px] font-semibold uppercase tracking-[0.2em] text-slate-400">Shield-ID</div>
    <div class="text-sm font-semibold text-slate-700">Fakturaanalys</div>
  </div>
</header>`;

const NOTE_FOOTER = `<p class="mx-auto max-w-md px-6 pb-8 text-center text-[11px] text-slate-400">Shield-ID Audit Log • Engångslänk verifierad</p>`;

function card(inner: string, extra = ""): string {
  return `<main class="max-w-md mx-auto my-8 bg-white rounded-xl shadow-lg border border-slate-200 p-6 ${extra}">${inner}</main>`;
}

// Invoice facts: vendor, amount, currency, invoice no. and bankgiro/plusgiro.
function invoiceDetails(view: VerifyView): string {
  return `
    <div>
      <span class="text-xs uppercase tracking-wide text-slate-400">Leverantör</span>
      <h2 class="truncate text-lg font-bold text-slate-900">${escapeHtml(view.vendorName)}</h2>
      <p class="text-xs text-slate-400">Org.nr: ${escapeHtml(view.orgNumber)}</p>
    </div>
    <dl class="my-4 grid grid-cols-2 gap-x-4 gap-y-3 border-y border-slate-100 py-4">
      <div>
        <dt class="text-xs uppercase tracking-wide text-slate-400">Belopp</dt>
        <dd class="text-base font-bold text-slate-900">${escapeHtml(formatAmount(view.amount))}</dd>
      </div>
      <div class="text-right">
        <dt class="text-xs uppercase tracking-wide text-slate-400">Valuta</dt>
        <dd class="text-base font-semibold text-slate-700">${escapeHtml(view.currency)}</dd>
      </div>
      <div>
        <dt class="text-xs uppercase tracking-wide text-slate-400">Fakturanr</dt>
        <dd class="text-sm font-semibold text-slate-700">${escapeHtml(view.invoiceNumber)}</dd>
      </div>
      <div class="text-right">
        <dt class="text-xs uppercase tracking-wide text-slate-400">${escapeHtml(view.bankLabel)}</dt>
        <dd class="text-sm font-semibold text-slate-700">${escapeHtml(view.bankNumber)}</dd>
      </div>
    </dl>
    <div>
      <span class="text-xs uppercase tracking-wide text-slate-400">AI Granskningsrapport</span>
      <p class="mt-1 rounded-lg border border-slate-100 bg-slate-50 p-3 text-sm leading-relaxed text-slate-600">${escapeHtml(view.reasoning)}</p>
    </div>`;
}

// Pending flag: risk banner, invoice card, and the single-use action form.
// The setTimeout(0) in onsubmit defers the button-freeze until after the browser
// has already built the form-data entry list, so the clicked button's name/value
// is included in the POST while still preventing a double-tap on flaky mobile.
function renderDecisionPage(view: VerifyView, token: string): string {
  const t = riskTheme(view.riskLevel);
  const inner = `${HEADER}
    <div class="mb-5 flex items-center justify-between rounded-lg border ${t.banner} p-4">
      <div>
        <p class="text-xs font-semibold uppercase tracking-wide ${t.labelText}">${t.label}</p>
        <p class="mt-0.5 text-2xl font-extrabold ${t.scoreText}">${view.riskScore}% <span class="text-sm font-medium text-slate-500">riskscore</span></p>
      </div>
      <span class="relative flex h-3 w-3">
        <span class="absolute inline-flex h-full w-full animate-ping rounded-full ${t.ping} opacity-75"></span>
        <span class="relative inline-flex h-3 w-3 rounded-full ${t.dot}"></span>
      </span>
    </div>
    ${invoiceDetails(view)}
    <form method="post" action="/verify/action" class="mt-6 grid grid-cols-1 gap-3" onsubmit="setTimeout(() => { this.querySelectorAll('button').forEach(b => b.disabled = true); }, 0);">
      <input type="hidden" name="token" value="${escapeHtml(token)}">
      <button type="submit" name="action" value="approve" class="w-full rounded-lg bg-emerald-600 px-4 py-3.5 text-base font-semibold text-white shadow-sm transition hover:bg-emerald-700 active:bg-emerald-800 disabled:opacity-50">Godkänn &amp; lås upp</button>
      <button type="submit" name="action" value="block" class="w-full rounded-lg ${t.blockBtn} px-4 py-3.5 text-base font-semibold text-white shadow-sm transition disabled:opacity-50">Spärra faktura</button>
    </form>`;
  return htmlPage("Granska faktura", card(inner) + NOTE_FOOTER);
}

// Terminal state, read from the DB: approved (unlocked) or blocked (still locked).
function renderResultPage(
  view: VerifyView,
  status: "approved" | "blocked",
): string {
  const banner =
    status === "approved"
      ? `<div class="mb-5 rounded-lg border border-emerald-200 bg-emerald-50 p-4 text-center">
      <p class="text-base font-bold text-emerald-800">✓ Fakturan är godkänd</p>
      <p class="mt-1 text-sm text-emerald-700">Status har synkroniserats och låsts upp i Fortnox.</p>
    </div>`
      : `<div class="mb-5 rounded-lg border border-red-200 bg-red-50 p-4 text-center">
      <p class="text-base font-bold text-red-900">✕ Fakturan har blockerats</p>
      <p class="mt-1 text-sm text-red-700">Fakturan förblir låst och kontot är flaggat.</p>
    </div>`;

  const inner = `${HEADER}${banner}${invoiceDetails(view)}`;
  return htmlPage(
    status === "approved" ? "Godkänd" : "Blockerad",
    card(inner) + NOTE_FOOTER,
  );
}

// Styled message for invalid / expired / already-handled / error states.
function renderNotice(title: string, message: string): string {
  const inner = `${HEADER}
    <h1 class="text-lg font-bold text-slate-900">${escapeHtml(title)}</h1>
    <p class="mt-2 text-sm text-slate-600">${escapeHtml(message)}</p>`;
  return htmlPage(title, card(inner, "text-center") + NOTE_FOOTER);
}

// PRG: every action ends by redirecting the browser back to the GET view, so the
// SMS link stays a reloadable history page instead of replaying the mutation.
function redirectToView(res: Response, token: string): void {
  res.redirect(303, `/verify?token=${encodeURIComponent(token)}`);
}

// ─── routes ────────────────────────────────────────────────────────────────────
// GET /verify?token=XYZ — idempotent view. Validates the token and renders by the
// audit's current DB status; only a still-pending flag triggers the real-time
// Fortnox check (CLAUDE.md §6). Viewing never consumes the link.
verifyRouter.get("/", async (req, res) => {
  try {
    const token = typeof req.query.token === "string" ? req.query.token : "";
    const audit = token
      ? await findAuditByMagicLinkHash(hashToken(token))
      : null;

    if (!audit)
      return res
        .status(404)
        .send(renderNotice("Ogiltig länk", "Länken är ogiltig."));
    if (isExpired(audit.magic_link_expires_at)) {
      return res
        .status(410)
        .send(renderNotice("Länk utgången", "Länken har gått ut."));
    }

    if (audit.status === "approved") {
      return res
        .status(200)
        .send(renderResultPage(buildView(audit), "approved"));
    }
    if (audit.status === "blocked") {
      return res
        .status(200)
        .send(renderResultPage(buildView(audit), "blocked"));
    }

    // Still pending — query Fortnox in real time to catch a manual resolution.
    const state = await getFortnoxClient().getInvoice({
      tenantId: audit.tenant_id,
      externalInvoiceId: audit.external_invoice_id,
    });
    if (state.status !== SOFT_LOCK_STATUS && state.status !== "unknown") {
      return res
        .status(200)
        .send(
          renderNotice(
            "Redan hanterad",
            `Fakturan är redan hanterad i Fortnox (status: ${state.status}).`,
          ),
        );
    }

    return res.status(200).send(renderDecisionPage(buildView(audit), token));
  } catch (error) {
    logger.error({ err: error }, "Verify GET failed");
    return res.status(500).send(renderNotice("Fel", "Ett fel uppstod."));
  }
});

// POST /verify/action — apply the admin decision, then 303-redirect to the GET
// view. The atomic single-use claim makes a double-submit a no-op that still
// lands on the resulting state page.
verifyRouter.post("/action", async (req, res) => {
  try {
    const body = req.body as Record<string, string>;
    const token = body.token ?? "";
    const action = body.action ?? "";

    const audit = token
      ? await findAuditByMagicLinkHash(hashToken(token))
      : null;
    if (!audit)
      return res
        .status(404)
        .send(renderNotice("Ogiltig länk", "Länken är ogiltig."));
    if (isExpired(audit.magic_link_expires_at)) {
      return res
        .status(410)
        .send(renderNotice("Länk utgången", "Länken har gått ut."));
    }
    if (action !== "approve" && action !== "block") {
      return res
        .status(400)
        .send(renderNotice("Ogiltig åtgärd", "Okänd åtgärd."));
    }

    // Atomic single-use claim — a second click (or reload) loses here and is
    // sent straight to the now-resolved view, never re-running side effects.
    const claimed = await consumeMagicLink(audit.id);
    if (!claimed) {
      return redirectToView(res, token);
    }

    const fortnox = getFortnoxClient();
    const universal = adaptFortnoxInvoice(
      audit.raw_payload as FortnoxWebhookPayload,
      audit.tenant_id,
    );

    if (action === "approve") {
      await fortnox.setInvoiceStatus({
        tenantId: audit.tenant_id,
        externalInvoiceId: audit.external_invoice_id,
        status: UNLOCK_STATUS,
      });
      await updateInvoiceAuditStatus(audit.id, "approved");
      if (audit.vendor_id) {
        await setBankAccountTrust(
          audit.vendor_id,
          universal.bankAccount.type,
          universal.bankAccount.number,
          "trusted",
        );
      }
      return redirectToView(res, token);
    }

    // Block: leave the soft-lock in place and mark the account suspicious.
    await updateInvoiceAuditStatus(audit.id, "blocked");
    if (audit.vendor_id) {
      await setBankAccountTrust(
        audit.vendor_id,
        universal.bankAccount.type,
        universal.bankAccount.number,
        "suspicious",
      );
    }
    return redirectToView(res, token);
  } catch (error) {
    logger.error({ err: error }, "Verify POST failed");
    return res.status(500).send(renderNotice("Fel", "Ett fel uppstod."));
  }
});
