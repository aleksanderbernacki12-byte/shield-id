import { VERIFY_CSS } from "./verify-styles";

// Shared, self-contained HTML shell for Shield-ID's server-rendered end-user
// pages (the /verify magic-link view and the /onboarding result view). The
// purged + minified Tailwind build is inlined (no external CDN/script) so there
// is no FOUC and a strict Content-Security-Policy can drop external sources.

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function htmlPage(title: string, body: string): string {
  return `<!doctype html>
<html lang="sv">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} — Shield-ID</title>
<style>${VERIFY_CSS}</style>
</head>
<body class="min-h-screen bg-slate-100 text-slate-900 antialiased font-sans">
${body}
</body>
</html>`;
}

const SHIELD_SVG = `<svg viewBox="0 0 24 24" fill="currentColor" class="h-5 w-5" aria-hidden="true"><path d="M12 2 4 5v6c0 5 3.4 8.5 8 11 4.6-2.5 8-6 8-11V5l-8-3Z"/></svg>`;

export const HEADER = `<header class="mb-5 flex items-center gap-3">
  <div class="flex h-9 w-9 items-center justify-center rounded-lg bg-slate-900 text-white">${SHIELD_SVG}</div>
  <div class="leading-tight">
    <div class="text-[11px] font-semibold uppercase tracking-[0.2em] text-slate-400">Shield-ID</div>
    <div class="text-sm font-semibold text-slate-700">Fakturaanalys</div>
  </div>
</header>`;

export const NOTE_FOOTER = `<p class="mx-auto max-w-md px-6 pb-8 text-center text-[11px] text-slate-400">Shield-ID Audit Log • Engångslänk verifierad</p>`;

export function card(inner: string, extra = ""): string {
  return `<main class="max-w-md mx-auto my-8 bg-white rounded-xl shadow-lg border border-slate-200 p-6 ${extra}">${inner}</main>`;
}
