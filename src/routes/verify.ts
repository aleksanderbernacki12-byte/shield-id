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
  vendorName: string;
  orgNumber: string;
  invoiceNumber: string;
  amount: number | null;
  currency: string;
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

  try {
    const universal = adaptFortnoxInvoice(
      audit.raw_payload as FortnoxWebhookPayload,
      audit.tenant_id,
    );
    if (universal.vendor.name) vendorName = universal.vendor.name;
    if (universal.vendor.orgNumber) orgNumber = universal.vendor.orgNumber;
    if (amount === null) amount = universal.amount;
    if (!audit.currency) currency = universal.currency;
  } catch (error) {
    logger.warn(
      { err: error, auditId: audit.id },
      "Could not adapt raw payload for verify view",
    );
  }

  return {
    vendorName,
    orgNumber,
    invoiceNumber: audit.external_invoice_id,
    amount,
    currency,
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

function formatAmount(amount: number | null, currency: string): string {
  if (amount === null) return "Okänt belopp";
  try {
    return new Intl.NumberFormat("sv-SE", {
      style: "currency",
      currency: currency || "SEK",
    }).format(amount);
  } catch {
    return `${amount} ${currency}`.trim();
  }
}

// Inlined CSS — no external stylesheet/script in this security flow, so there is
// no Flash of Unstyled Content and no third-party dependency on the magic-link page.
const STYLES = `
:root { color-scheme: dark; }
* { box-sizing: border-box; }
body {
  margin: 0; min-height: 100vh; display: flex; flex-direction: column;
  justify-content: space-between; background: #0f172a; color: #e2e8f0;
  font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  -webkit-font-smoothing: antialiased;
}
.wrap { width: 100%; max-width: 28rem; margin: 0 auto; padding: 1rem; }
.stack > * + * { margin-top: 1rem; }
.head { text-align: center; padding: 0.5rem 0; }
.head .eyebrow {
  font-size: 0.7rem; letter-spacing: 0.15em; text-transform: uppercase;
  color: #94a3b8; font-family: ui-monospace, monospace;
}
.head h1 { margin: 0.25rem 0 0; font-size: 1.25rem; font-weight: 700; color: #fff; }
.banner { padding: 1rem; border-radius: 0.75rem; }
.banner-risk {
  background: rgba(244,63,94,0.10); border: 1px solid rgba(244,63,94,0.30);
  display: flex; align-items: center; justify-content: space-between;
}
.banner-risk .label {
  margin: 0; font-size: 0.7rem; color: #fb7185; font-family: ui-monospace, monospace;
  text-transform: uppercase; letter-spacing: 0.08em;
}
.banner-risk .score { margin: 0.15rem 0 0; font-size: 1.5rem; font-weight: 800; color: #f43f5e; }
.banner-risk .score span { font-size: 0.85rem; font-weight: 400; color: #94a3b8; }
.pulse {
  height: 0.6rem; width: 0.6rem; border-radius: 9999px; background: #f43f5e;
  animation: pulse 1.4s ease-in-out infinite;
}
@keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.3; } }
.banner-ok { background: rgba(6,78,59,0.40); border: 1px solid rgba(16,185,129,0.50); color: #34d399; text-align: center; }
.banner-blocked { background: rgba(76,5,25,0.40); border: 1px solid rgba(244,63,94,0.50); color: #fb7185; text-align: center; }
.banner h2 { margin: 0; font-size: 1.1rem; font-weight: 700; }
.banner > p { margin: 0.25rem 0 0; font-size: 0.75rem; opacity: 0.85; }
.card {
  background: #1e293b; border: 1px solid rgba(51,65,85,0.6); border-radius: 1rem;
  padding: 1.25rem; box-shadow: 0 10px 25px rgba(0,0,0,0.3);
}
.muted {
  display: block; margin-bottom: 0.15rem; font-size: 0.7rem; color: #94a3b8;
  text-transform: uppercase; letter-spacing: 0.06em; font-family: ui-monospace, monospace;
}
.vendor { margin: 0; font-size: 1.1rem; font-weight: 700; color: #fff; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.org { margin: 0.15rem 0 0; font-size: 0.7rem; color: #94a3b8; font-family: ui-monospace, monospace; }
.row {
  display: grid; grid-template-columns: 1fr 1fr; gap: 1rem; margin: 1rem 0;
  border-top: 1px solid rgba(51,65,85,0.5); border-bottom: 1px solid rgba(51,65,85,0.5); padding: 0.75rem 0;
}
.row .val { font-size: 0.9rem; font-weight: 600; color: #e2e8f0; }
.row .right { text-align: right; }
.row .amount { font-weight: 800; color: #fff; }
.report {
  background: rgba(15,23,42,0.6); border: 1px solid rgba(51,65,85,0.4);
  border-radius: 0.75rem; padding: 0.75rem; font-size: 0.875rem; color: #cbd5e1; line-height: 1.5;
}
.bar {
  padding: 1rem; background: rgba(2,6,23,0.85); border-top: 1px solid #1e293b;
  position: sticky; bottom: 0; width: 100%;
}
.bar-inner { max-width: 28rem; margin: 0 auto; }
.actions { display: grid; grid-template-columns: 1fr 1fr; gap: 0.75rem; margin: 0; }
.btn {
  border: 0; font-weight: 700; padding: 1rem; border-radius: 0.75rem; font-size: 0.9rem;
  cursor: pointer; box-shadow: 0 8px 20px rgba(0,0,0,0.25); -webkit-tap-highlight-color: transparent;
}
.btn:disabled { opacity: 0.5; cursor: default; }
.btn-block { background: #e11d48; color: #fff; }
.btn-block:active { background: #be123c; }
.btn-approve { background: #e2e8f0; color: #020617; }
.btn-approve:active { background: #fff; }
.bar-note { text-align: center; font-size: 0.7rem; color: #64748b; font-family: ui-monospace, monospace; padding: 0.5rem 0; }
.notice { text-align: center; color: #e2e8f0; }
`;

function htmlPage(title: string, body: string): string {
  return `<!doctype html>
<html lang="sv">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
<title>${escapeHtml(title)} — Shield-ID</title>
<style>${STYLES}</style>
</head>
<body>
${body}
</body>
</html>`;
}

const HEADER = `<header class="head">
  <div class="eyebrow">Shield-ID Security</div>
  <h1>Fakturaanalys</h1>
</header>`;

const NOTE_FOOTER = `<footer class="bar"><div class="bar-inner bar-note">Shield-ID Audit Log • Engångslänk verifierad</div></footer>`;

function invoiceCard(view: VerifyView): string {
  return `<main class="card">
    <div>
      <span class="muted">Leverantör</span>
      <h2 class="vendor">${escapeHtml(view.vendorName)}</h2>
      <p class="org">Org.nr: ${escapeHtml(view.orgNumber)}</p>
    </div>
    <div class="row">
      <div>
        <span class="muted">Fakturanr</span>
        <div class="val">${escapeHtml(view.invoiceNumber)}</div>
      </div>
      <div class="right">
        <span class="muted">Belopp</span>
        <div class="val amount">${escapeHtml(formatAmount(view.amount, view.currency))}</div>
      </div>
    </div>
    <div>
      <span class="muted">AI Granskningsrapport</span>
      <div class="report">${escapeHtml(view.reasoning)}</div>
    </div>
  </main>`;
}

// Pending RED flag: risk banner, invoice card, and the single-use action form.
// The setTimeout(0) in onsubmit defers the button-freeze until after the browser
// has already built the form-data entry list, so the clicked button's name/value
// is included in the POST while still preventing a double-tap on flaky mobile.
function renderDecisionPage(view: VerifyView, token: string): string {
  const content = `<div class="wrap stack">
    ${HEADER}
    <div class="banner banner-risk">
      <div>
        <p class="label">Hög risk identifierad</p>
        <p class="score">${view.riskScore}% <span>Riskscore</span></p>
      </div>
      <div class="pulse"></div>
    </div>
    ${invoiceCard(view)}
  </div>`;

  const footer = `<footer class="bar">
    <div class="bar-inner">
      <form method="post" action="/verify/action" class="actions" onsubmit="setTimeout(() => { this.querySelectorAll('button').forEach(b => b.disabled = true); }, 0);">
        <input type="hidden" name="token" value="${escapeHtml(token)}">
        <button type="submit" name="action" value="block" class="btn btn-block">Spärra faktura</button>
        <button type="submit" name="action" value="approve" class="btn btn-approve">Godkänn &amp; lås upp</button>
      </form>
    </div>
  </footer>`;

  return htmlPage("Granska faktura", content + footer);
}

// Terminal state, read from the DB: approved (unlocked) or blocked (still locked).
function renderResultPage(
  view: VerifyView,
  status: "approved" | "blocked",
): string {
  const banner =
    status === "approved"
      ? `<div class="banner banner-ok"><h2>✓ Fakturan är godkänd</h2><p>Status har synkroniserats och låsts upp i Fortnox.</p></div>`
      : `<div class="banner banner-blocked"><h2>✕ Fakturan har blockerats</h2><p>Fakturan förblir låst och kontot är flaggat.</p></div>`;

  const content = `<div class="wrap stack">
    ${HEADER}
    ${banner}
    ${invoiceCard(view)}
  </div>`;

  return htmlPage(
    status === "approved" ? "Godkänd" : "Blockerad",
    content + NOTE_FOOTER,
  );
}

// Styled message for invalid / expired / already-handled / error states.
function renderNotice(title: string, message: string): string {
  const content = `<div class="wrap stack">
    ${HEADER}
    <main class="card notice"><p>${escapeHtml(message)}</p></main>
  </div>`;
  return htmlPage(title, content + NOTE_FOOTER);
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
