# ── Stage 1: build ───────────────────────────────────────────────────────────
# Dev dependencies (typescript, tailwindcss) are needed to compile; they never
# reach the runtime image.
FROM node:22-alpine AS builder

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

# Everything the build needs: TS sources, the Tailwind pipeline, and configs.
COPY tsconfig.json tailwind.config.cjs ./
COPY scripts/build-verify-styles.mjs scripts/
COPY src/ src/

# build = regenerate the inlined verify stylesheet, then tsc → dist/
RUN npm run build

# ── Stage 2: runtime ─────────────────────────────────────────────────────────
FROM node:22-alpine AS runner

ENV NODE_ENV=production

WORKDIR /app

# Production dependencies only.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=builder /app/dist ./dist

# Never run as root: the official image ships a non-privileged `node` user.
USER node

EXPOSE 3000

# All configuration is injected as environment variables at deploy time
# (see DEPLOY.md). No .env file exists in the image — config.ts only loads
# one if present, so the container relies purely on the injected env.
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:${PORT:-3000}/health || exit 1

# Keep in sync with package.json "start": node dist/index.js
CMD ["node", "dist/index.js"]
