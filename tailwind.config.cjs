/** @type {import('tailwindcss').Config} */
// The server-rendered end-user pages are the only Tailwind-styled surface: the
// /verify view, the /onboarding result view, and the shared html-shell (card,
// header, footer) they both inline. Scanning exactly these files lets the build
// purge everything else, producing a tiny CSS bundle we inline into the page
// (no external CDN/script — strict-CSP friendly).
module.exports = {
  content: [
    "./src/routes/verify.ts",
    "./src/routes/onboarding.ts",
    "./src/routes/html-shell.ts",
  ],
  theme: { extend: {} },
  plugins: [],
};
