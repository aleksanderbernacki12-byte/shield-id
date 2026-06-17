import { Router } from "express";
import type { Response } from "express";
import { config } from "../lib/config";
import { logger } from "../lib/logger";
import { hashToken, isExpired } from "../lib/magic-link";
import { adaptFortnoxInvoice } from "../adapters/fortnox";
import { getFortnoxClient } from "../services/fortnox";
import { HEADER, NOTE_FOOTER, card, escapeHtml, htmlPage } from "./html-shell";
import {
  consumeMagicLink,
  findAuditByMagicLinkHash,
  setBankAccountTrust,
  updateInvoiceAuditStatus,
} from "../db/queries";
import type {
  FortnoxWebhookPayload,
  InvoiceAuditRow,
  RiskFactor,
} from "../types";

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
  /** ISO date (YYYY-MM-DD) from the adapted invoice, or null when absent. */
  dueDate: string | null;
  bankLabel: string;
  bankNumber: string;
  /** 0–100 integer, derived from the 0.00–1.00 ai_risk_score column. */
  riskScore: number;
  reasoning: string;
  /** Structured deterministic rule hits, straight from the risk_factors JSONB. */
  riskFactors: RiskFactor[];
}

// Vendor name/org are not columns on invoice_audits — recover them by adapting
// the retained raw payload. Amount/currency prefer the audit columns, falling
// back to the adapted invoice when those were not captured.
function buildView(audit: InvoiceAuditRow): VerifyView {
  let vendorName = "Okänd leverantör";
  let orgNumber = "–";
  let amount = audit.amount !== null ? Number(audit.amount) : null;
  let currency = audit.currency ?? "SEK";
  let dueDate: string | null = null;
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
    if (universal.dueDate) dueDate = universal.dueDate;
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
    dueDate,
    bankLabel,
    bankNumber,
    riskScore: Math.round((audit.ai_risk_score ?? 0) * 100),
    reasoning: audit.ai_reasoning ?? "Ingen motivering tillgänglig.",
    riskFactors: audit.risk_factors ?? [],
  };
}

// ─── rendering ─────────────────────────────────────────────────────────────────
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

// sv-SE calendar date (YYYY-MM-DD → 2026-06-17). Returns a dash when missing or
// unparseable rather than rendering "Invalid Date".
function formatDate(iso: string | null): string {
  if (!iso) return "–";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "–";
  try {
    return new Intl.DateTimeFormat("sv-SE", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(date);
  } catch {
    return iso;
  }
}

// sv-SE date + time (2026-06-17 14:32) for the "handled at" stamp on the result
// pages. Same null/NaN guarding as formatDate.
function formatDateTime(iso: string | null): string {
  if (!iso) return "–";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "–";
  try {
    return new Intl.DateTimeFormat("sv-SE", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).format(date);
  } catch {
    return iso;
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

// The page's lifecycle state, used to drive the header status badge. `pending`
// carries the risk level so the badge tints red for RED and amber for YELLOW.
type PageState =
  | { kind: "pending"; level: InvoiceAuditRow["risk_level"] }
  | { kind: "blocked" }
  | { kind: "approved" };

// A pill rendered directly under the brand header that states, at a glance, what
// the admin is looking at: still needs review, already blocked, or already
// approved. Mirrors the operator-visible signal in the SMS.
function statusBadge(state: PageState): string {
  let classes: string;
  let text: string;
  if (state.kind === "blocked") {
    classes = "border-red-200 bg-red-50 text-red-700";
    text = "🛑 Blockerad / Låst";
  } else if (state.kind === "approved") {
    classes = "border-emerald-200 bg-emerald-50 text-emerald-700";
    text = "✓ Godkänd & upplåst";
  } else {
    classes =
      state.level === "RED"
        ? "border-red-200 bg-red-50 text-red-700"
        : "border-amber-200 bg-amber-50 text-amber-700";
    text = "⚠️ Granskning krävs";
  }
  return `<div class="-mt-1 mb-5"><span class="inline-flex items-center gap-1.5 rounded-full border ${classes} px-2.5 py-1 text-xs font-semibold">${text}</span></div>`;
}

// Per-factor chip palette, by the factor's own severity (independent of the
// invoice's overall risk level).
function factorChipClasses(severity: RiskFactor["severity"]): string {
  if (severity === "RED") return "border-red-200 bg-red-50 text-red-700";
  if (severity === "YELLOW")
    return "border-amber-200 bg-amber-50 text-amber-700";
  return "border-slate-200 bg-slate-50 text-slate-600";
}

// The structured deterministic rule hits (risk_factors JSONB). Omitted entirely
// when no factors fired.
function riskFactorsBlock(factors: VerifyView["riskFactors"]): string {
  if (factors.length === 0) return "";
  const items = factors
    .map(
      (factor) => `
      <li class="flex items-start gap-2 rounded-lg border ${factorChipClasses(factor.severity)} p-2.5">
        <span class="mt-0.5 rounded px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide">${escapeHtml(factor.severity)}</span>
        <span class="text-sm leading-relaxed">${escapeHtml(factor.description)}</span>
      </li>`,
    )
    .join("");
  return `
    <div class="mt-4">
      <span class="text-xs uppercase tracking-wide text-slate-400">Riskfaktorer</span>
      <ul class="mt-1 grid gap-2">${items}</ul>
    </div>`;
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
        <dd class="text-base font-bold text-slate-900">${escapeHtml(formatAmount(view.amount))}${view.amount !== null ? ` <span class="text-sm font-semibold text-slate-500">${escapeHtml(view.currency)}</span>` : ""}</dd>
      </div>
      <div class="text-right">
        <dt class="text-xs uppercase tracking-wide text-slate-400">Förfallodatum</dt>
        <dd class="text-base font-semibold text-slate-700">${escapeHtml(formatDate(view.dueDate))}</dd>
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
      <span class="text-xs uppercase tracking-wide text-slate-400">AI Forensisk granskning</span>
      <blockquote class="mt-1 rounded-r-lg border-l-4 border-slate-300 bg-slate-50 p-3 text-sm italic leading-relaxed text-slate-600">${escapeHtml(view.reasoning)}</blockquote>
    </div>
    ${riskFactorsBlock(view.riskFactors)}`;
}

// Pending flag: risk banner, invoice card, and the single-use action form.
// The setTimeout(0) in onsubmit defers the button-freeze until after the browser
// has already built the form-data entry list, so the clicked button's name/value
// is included in the POST while still preventing a double-tap on flaky mobile.
function renderDecisionPage(view: VerifyView, token: string): string {
  const t = riskTheme(view.riskLevel);
  const inner = `${HEADER}${statusBadge({ kind: "pending", level: view.riskLevel })}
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
      <button type="submit" name="action" value="approve" class="w-full rounded-lg bg-emerald-600 px-4 py-3.5 text-base font-semibold text-white shadow-sm transition hover:bg-emerald-700 active:bg-emerald-800 disabled:opacity-50">Godkänn &amp; Lås upp</button>
      <button type="submit" name="action" value="block" class="w-full rounded-lg ${t.blockBtn} px-4 py-3.5 text-base font-semibold text-white shadow-sm transition disabled:opacity-50">Blockera faktura</button>
    </form>`;
  return htmlPage("Granska faktura", card(inner) + NOTE_FOOTER);
}

// Terminal state, read from the DB: approved (unlocked) or blocked (still locked).
// `handledAt` is the magic_link_used_at stamp — when the decision was taken. The
// data model has no user identity (bearer magic link, no login), so we show the
// timestamp only, never a "by <user>".
function renderResultPage(
  view: VerifyView,
  status: "approved" | "blocked",
  handledAt: string | null,
): string {
  const when = handledAt ? ` ${formatDateTime(handledAt)}` : "";
  const banner =
    status === "approved"
      ? `<div class="mb-5 rounded-lg border border-emerald-200 bg-emerald-50 p-4 text-center">
      <p class="text-base font-bold text-emerald-800">✓ Fakturan är redan hanterad</p>
      <p class="mt-1 text-sm text-emerald-700">Godkänd${escapeHtml(when)} — upplåst och synkroniserad i Fortnox.</p>
    </div>`
      : `<div class="mb-5 rounded-lg border border-red-200 bg-red-50 p-4 text-center">
      <p class="text-base font-bold text-red-900">✕ Fakturan är redan hanterad</p>
      <p class="mt-1 text-sm text-red-700">Blockerad${escapeHtml(when)} — förblir låst och kontot är flaggat.</p>
    </div>`;

  const inner = `${HEADER}${statusBadge({ kind: status === "approved" ? "approved" : "blocked" })}${banner}${invoiceDetails(view)}`;
  return htmlPage(
    status === "approved" ? "Godkänd" : "Blockerad",
    card(inner) + NOTE_FOOTER,
  );
}

// Support contact line for the error/expired pages. Uses config.supportEmail
// when set (a real mailto), otherwise a generic prompt — never invents an address.
function supportLine(): string {
  const contact = config.supportEmail
    ? `Behöver du hjälp? Kontakta <a class="font-semibold text-slate-700" href="mailto:${escapeHtml(config.supportEmail)}">${escapeHtml(config.supportEmail)}</a>`
    : "Behöver du hjälp? Kontakta Shield-ID support";
  return `<p class="mt-3 text-xs text-slate-400">${contact}.</p>`;
}

// Styled message for invalid / expired / already-handled / error states. A soft,
// reassuring tone with a support prompt instead of a raw 4xx/5xx page.
function renderNotice(title: string, message: string): string {
  const inner = `${HEADER}
    <h1 class="text-lg font-bold text-slate-900">${escapeHtml(title)}</h1>
    <p class="mt-2 text-sm text-slate-600">${escapeHtml(message)}</p>
    ${supportLine()}`;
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
        .send(
          renderNotice(
            "Ogiltig länk",
            "Den här verifieringslänken känns inte igen. Den kan ha skrivits av felaktigt eller redan ersatts av en nyare.",
          ),
        );
    if (isExpired(audit.magic_link_expires_at)) {
      return res
        .status(410)
        .send(
          renderNotice(
            "Länken har gått ut",
            "Av säkerhetsskäl är varje länk giltig i 48 timmar. Fakturan ligger kvar låst i Fortnox tills den hanteras.",
          ),
        );
    }

    if (audit.status === "approved") {
      return res
        .status(200)
        .send(
          renderResultPage(
            buildView(audit),
            "approved",
            audit.magic_link_used_at,
          ),
        );
    }
    if (audit.status === "blocked") {
      return res
        .status(200)
        .send(
          renderResultPage(
            buildView(audit),
            "blocked",
            audit.magic_link_used_at,
          ),
        );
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
    return res
      .status(500)
      .send(
        renderNotice(
          "Något gick fel",
          "Vi kunde tyvärr inte ladda fakturan just nu. Försök igen om en stund.",
        ),
      );
  }
});

// POST /verify/action — apply the admin decision, then 303-redirect to the GET
// view. The atomic single-use claim makes a double-submit a no-op that still
// lands on the resulting state page.
//
// CSRF: this is the anti-CSRF control. The 256-bit single-use token travels in
// the POST body (not a cookie), and there is no session/ambient credential to
// ride — so a cross-site POST can't be forged without already knowing the token.
// The token is the synchronizer token; validating it here IS the CSRF defense.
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
        .send(
          renderNotice(
            "Ogiltig länk",
            "Den här verifieringslänken känns inte igen. Den kan ha skrivits av felaktigt eller redan ersatts av en nyare.",
          ),
        );
    if (isExpired(audit.magic_link_expires_at)) {
      return res
        .status(410)
        .send(
          renderNotice(
            "Länken har gått ut",
            "Av säkerhetsskäl är varje länk giltig i 48 timmar. Fakturan ligger kvar låst i Fortnox tills den hanteras.",
          ),
        );
    }
    if (action !== "approve" && action !== "block") {
      return res
        .status(400)
        .send(
          renderNotice(
            "Ogiltig åtgärd",
            "Åtgärden kunde inte tolkas. Gå tillbaka och välj Godkänn eller Blockera.",
          ),
        );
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

    // Block: ensure the invoice is soft-locked — a YELLOW flag was never locked
    // up front, and re-asserting "Ej klar" on an already-locked RED is a no-op.
    // Then mark the account suspicious.
    await fortnox.setInvoiceStatus({
      tenantId: audit.tenant_id,
      externalInvoiceId: audit.external_invoice_id,
      status: SOFT_LOCK_STATUS,
    });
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
    return res
      .status(500)
      .send(
        renderNotice(
          "Något gick fel",
          "Åtgärden kunde tyvärr inte slutföras just nu. Försök igen om en stund.",
        ),
      );
  }
});
