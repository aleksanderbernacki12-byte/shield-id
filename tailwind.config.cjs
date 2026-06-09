/** @type {import('tailwindcss').Config} */
// Only the verify view is styled with Tailwind. Scanning that single file lets
// the build purge everything else, producing a tiny CSS bundle we inline into
// the page (no external CDN/script — strict-CSP friendly).
module.exports = {
  content: ["./src/routes/verify.ts"],
  theme: { extend: {} },
  plugins: [],
};
