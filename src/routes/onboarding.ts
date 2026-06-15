import { Router } from "express";
import { logger } from "../lib/logger";
import { HEADER, NOTE_FOOTER, card, escapeHtml, htmlPage } from "./html-shell";

export const onboardingRouter = Router();

// The four end-user outcomes the Fortnox OAuth callback bounces here with
// (?integration_status=…[&error_type=…]). Each is a self-contained, styled HTML
// page — Zero-UI: the user never sees raw JSON. See src/routes/fortnox.ts.
type OnboardingState = "success" | "declined" | "error" | "system_error";

interface OnboardingView {
  title: string;
  heading: string;
  message: string;
  // Tailwind classes (from the inlined verify-styles build) for the banner.
  border: string;
  bg: string;
  headingText: string;
  bodyText: string;
}

const VIEWS: Record<OnboardingState, OnboardingView> = {
  success: {
    title: "Ansluten",
    heading: "✓ Fortnox är anslutet",
    message:
      "Shield-ID övervakar nu dina leverantörsfakturor automatiskt. Du kan stänga det här fönstret.",
    border: "border-emerald-200",
    bg: "bg-emerald-50",
    headingText: "text-emerald-800",
    bodyText: "text-emerald-700",
  },
  declined: {
    title: "Avbruten",
    heading: "Anslutningen avbröts",
    message:
      "Ingen åtkomst till Fortnox gavs. Inga uppgifter har sparats — du kan starta om anslutningen när du vill från Shield-ID.",
    border: "border-amber-200",
    bg: "bg-amber-50",
    headingText: "text-amber-900",
    bodyText: "text-amber-700",
  },
  error: {
    title: "Något gick fel",
    heading: "✕ Anslutningen misslyckades",
    message:
      "Vi kunde inte slutföra anslutningen till Fortnox. Försök igen om en liten stund.",
    border: "border-red-200",
    bg: "bg-red-50",
    headingText: "text-red-900",
    bodyText: "text-red-700",
  },
  system_error: {
    title: "Tekniskt fel",
    heading: "✕ Ett tekniskt fel uppstod",
    message:
      "Något gick fel på vår sida under anslutningen. Försök igen senare, eller kontakta support om problemet kvarstår.",
    border: "border-red-200",
    bg: "bg-red-50",
    headingText: "text-red-900",
    bodyText: "text-red-700",
  },
};

// Maps the raw query params to a concrete state. An unknown/missing status falls
// back to the generic error view (a safe, user-friendly default), and an `error`
// with error_type=system_error escalates to the system-error copy.
function resolveState(
  integrationStatus: unknown,
  errorType: unknown,
): OnboardingState {
  if (integrationStatus === "success") return "success";
  if (integrationStatus === "declined") return "declined";
  if (integrationStatus === "error") {
    return errorType === "system_error" ? "system_error" : "error";
  }
  return "error";
}

function renderOnboardingResult(view: OnboardingView): string {
  const banner = `<div class="mb-5 rounded-lg border ${view.border} ${view.bg} p-4 text-center">
      <p class="text-base font-bold ${view.headingText}">${escapeHtml(view.heading)}</p>
      <p class="mt-1 text-sm ${view.bodyText}">${escapeHtml(view.message)}</p>
    </div>`;
  return htmlPage(view.title, card(`${HEADER}${banner}`) + NOTE_FOOTER);
}

// GET /onboarding?integration_status=…[&error_type=…] — the landing page the
// Fortnox OAuth callback redirects the user's browser to. Always renders a clean
// HTML page (never JSON); the status drives which of the four states is shown.
onboardingRouter.get("/", (req, res) => {
  const state = resolveState(
    req.query.integration_status,
    req.query.error_type,
  );
  if (state !== "success") {
    logger.info(
      {
        state,
        integrationStatus: req.query.integration_status,
        errorType: req.query.error_type,
      },
      "Onboarding result page rendered for a non-success state",
    );
  }
  return res.status(200).send(renderOnboardingResult(VIEWS[state]));
});
