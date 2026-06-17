# CLAUDE.md — Project Shield-ID

> Operational guidelines for Claude Code. Read this fully before generating or modifying code.

## Quick Reference

**Commands**
- Install: `npm install`
- Dev server: `npm run dev` (ts-node-dev, hot reload)
- Build: `npm run build` (tsc)
- Format: `npm run format` (prettier --write)
- Test: `npm test` (Vitest)

**Non-negotiable rules (mistakes here are catastrophic — money/audit trail):**
1. **IMPORTANT:** Verify every webhook signature before doing anything else. Reject invalid → `401`.
2. **IMPORTANT:** Idempotency is mandatory. Never run AI or hit an external API twice for the same invoice.
3. **IMPORTANT:** Data is append-only. Never `DELETE` from `vendors`, `vendor_bank_accounts`, or `invoice_audits`.
4. **IMPORTANT:** Mock all outgoing Fortnox writes and OpenAI calls unless `USE_REAL_APIS=true`.

---

## 1. System Overview
Shield-ID is a B2B fraud prevention **backend service** in the accounting space (initial target: the Swedish Fortnox ecosystem). It stops "Vendor Infiltration" and invoice fraud using a **Zero-UI** approach: it runs implicitly via webhooks, performs contextual risk analysis using AI + database history, and soft-locks suspicious invoices. There is no end-user app — the only human touchpoint is an SMS + magic link when a critical flag fires.

## 2. Technical Stack
- **Backend:** Node.js / TypeScript / Express
- **Database:** Supabase (PostgreSQL) with Row Level Security (RLS)
- **AI Engine:** OpenAI API, Structured Outputs with enforced JSON schema. Model is read from `OPENAI_MODEL` (default `gpt-4o`) — never hardcode the model name.
- **SMS Gateway:** Twilio (primary). Implement behind an `SmsProvider` interface so a second provider (e.g. Inteliquent) can be added without touching call sites.

## 3. Project Structure
```
src/
  adapters/          # External payload -> UniversalInvoice translation (Fortnox, future platforms)
  core/
    detection/       # Risk engine: AI + DB validation. Operates ONLY on UniversalInvoice.
    risk/            # GREEN / YELLOW / RED rule logic
  services/
    openai/          # OpenAI client + local mock (§8)
    sms/             # SmsProvider interface + Twilio impl
    fortnox/         # Outgoing Fortnox API client + sandbox mock (§8)
  routes/            # Webhook handlers, /verify endpoint
  db/                # Supabase client + append-only query helpers
  lib/               # logger (Pino), crypto (magic-link tokens), idempotency
  types/             # UniversalInvoice + all payload/config interfaces
supabase/
  migrations/        # Canonical SQL schema lives here (0001_init.sql) — see §9
tests/
```
> This layout is a proposal. If the real repo differs, follow the real repo and tell the user this section is stale.

## 4. Core Architecture & Adapter Pattern
The backend isolates third-party platform data via translation adapters **before** any processing.
- Every incoming webhook passes immediately through an adapter that translates the external payload (e.g. Fortnox) into the `UniversalInvoice` TypeScript interface.
- The core detection engine (AI + DB validation) interacts **only** with the standardized `UniversalInvoice` format. It must never see raw platform payloads.

## 5. Core Product Logic (3-Tier Risk Architecture)
On each invoice webhook, compare the current invoice against the historical vendor profile in Supabase:
- **GREEN (No Action):** Matches historical vendor patterns (Bankgiro, PDF metadata). Do nothing.
- **YELLOW (Silent Warning):** Minor anomaly (e.g. amount >300% of historical average, or a new-but-safe PDF creator tool). Add a comment/tag to the invoice in the external system. **Do not block.**
- **RED (Soft Lock + Notification):** Critical anomaly (e.g. Bankgiro/IBAN changed and does not match vendor history, or PDF metadata matches known fraud-generation tools).
  - **Action:** Immediately call the Fortnox API to mark the invoice as a soft-lock. **Verified live:** Fortnox supplier invoices have **no settable status field**, so `setInvoiceStatus` writes the marker `"Shield-ID: Ej klar"` into the free-text `Comments` field. The **authoritative lock state lives in `invoice_audits`**, not in Fortnox — the comment is only the operator-visible signal.
  - **Notification:** Send an immediate SMS to the tenant admin with a secure, single-use cryptographic Magic Link to the `/verify?token=XYZ` endpoint.

## 6. Interaction Flow & State Synchronization
Zero-UI philosophy.
- Admin receives an SMS with a tokenized URL when a RED flag occurs.
- On click, the backend queries Fortnox **in real-time** to check the invoice status before rendering options.
- If already resolved manually in Fortnox → display current status. If still locked → display the AI audit summary and two actions: **[Approve & Unlock]** or **[Block Permanently]**.
- **Runtime decision (RESOLVED):** `/verify` is implemented as an **Express route** (`src/routes/verify.ts`), server-rendered HTML with an inlined, purged Tailwind stylesheet (no external CDN/script — CSP-safe). The Supabase Edge Function option was dropped; all logic lives in this Express/Node app.

## 7. Code Style & Conventions
- **Naming:** `camelCase` for TS variables/functions, `PascalCase` for classes/interfaces, `snake_case` for all DB tables/columns.
- **Error Handling:** Every API route and webhook handler wrapped in `try/catch`. Never crash the server. Log via a structured logger (Pino) with explicit execution context.
- **Async:** Always `async/await`. No raw promises or `.then()` chains.
- **Type Safety:** Never use `any`. Define explicit interfaces for all payloads, configs, and API responses.

## 8. Security & Financial Guardrails
- **Webhook Verification:** Every incoming webhook **must** validate its cryptographic signature against the platform secret (e.g. Fortnox `X-Request-Signature`) before processing. Reject unsigned/invalid requests with `401 Unauthorized`.
- **Idempotency:** Enforce via `external_invoice_id` in `invoice_audits`. A duplicate webhook for an already-audited invoice → log it and return the cached result. Never re-run AI or hit external APIs twice. **This must be backed by a DB unique constraint, not just app logic (see §9 note).**
- **Database Mutability:** `vendors`, `vendor_bank_accounts`, and `invoice_audits` are **append-only**. Never delete. Immutable audit trail.
- **Magic Link Security:** SMS tokens must be cryptographically secure, single-use, and expire after 48 hours.
- **Multi-tenancy:** The backend uses the Supabase service-role key (bypasses RLS). Tenant isolation **must** therefore be enforced explicitly in every query (`tenant_id` filter). RLS is a backstop, not the primary guard.

## 9. Database
The **canonical schema lives in `supabase/migrations/0001_init.sql`** — that file is the single source of truth. Do not duplicate the full schema here (it would drift). Read the migration before writing any DB code.

Tables (summary):
- `tenants` — customer companies (org_number + country_code unique)
- `platform_integrations` — per-tenant external platform links (Fortnox etc.)
- `vendors` — suppliers per tenant
- `vendor_bank_accounts` — known bank accounts per vendor, with trust + use_count
- `vendor_pdf_fingerprints` — known PDF creator/producer signatures per vendor
- `invoice_audits` — append-only audit log of every analyzed invoice (risk_level, ai_risk_score, status)

Schema invariants (enforced in 0001_init.sql):
- All FKs on audit-bearing tables use `ON DELETE RESTRICT` — no cascade deletes that could wipe the audit trail.
- `invoice_audits` has a `UNIQUE (tenant_id, external_invoice_id)` constraint — idempotency is race-safe at DB level.

## 10. Testing & Mocking Strategy
- **Test runner:** **Vitest** (fast, native TS/ESM). Run with `npm test`. Config lives in `vitest.config.ts` (or `vite.config.ts`).
- **OpenAI Mock:** Provide a local mock for the OpenAI service. When `NODE_ENV=development`, intercept the request and return a simulated `GREEN`/`YELLOW`/`RED` based on hardcoded trigger words or amounts (e.g. amount `999999` → `RED`).
- **Fortnox Sandbox:** Mock all outgoing PUT/POST to Fortnox (`/supplierinvoices/{id}`) during development unless `USE_REAL_APIS=true`. The API base URL is configurable via `FORTNOX_API_BASE_URL` for sandbox runs, and `scripts/smoke-test-sandbox.ts` (`npm run smoke:sandbox`) does read-only live calls. **Verified Fortnox specifics:** supplier invoices have no `sortby` field (don't sort the list) and no `/pdf` endpoint — the source file is fetched via `SupplierInvoiceFileConnections` → `/inbox/{FileId}`, which requires the `connectfile` OAuth scope.
- **IMPORTANT — local DB runs need a Supabase override:** `npm test` (Vitest) mocks the Supabase client and every external service, so it needs no override. But anything that hits the **real** Supabase client — `npm run dev`, the `scripts/*` helpers, or sending a test webhook through the running app — reads `SUPABASE_URL`/keys from `.env`, and **the default `.env` points at the remote/hosted project**. To exercise the pipeline end-to-end against a local DB you must override those vars to point at the local `supabase` stack. **Override via exported env vars — never edit `.env`** (keeps the remote creds intact and prevents accidental writes to the shared/prod DB). This is safe because `process.loadEnvFile()` does **not** override vars already set in `process.env`, so exports win:
  ```bash
  supabase start                         # boot the local stack (Postgres on 54322)
  eval "$(supabase status -o env)"       # exposes $API_URL, $SERVICE_ROLE_KEY, $ANON_KEY
  SUPABASE_URL="$API_URL" \
  SUPABASE_SERVICE_ROLE_KEY="$SERVICE_ROLE_KEY" \
  SUPABASE_ANON_KEY="$ANON_KEY" \
    npm run dev                          # app now talks to the LOCAL DB; .env untouched
  ```
  The local DB starts empty (migrations only, no seed) — insert a `tenants` row (and a `vendors` + `vendor_bank_accounts` row to exercise the `bankAccountChanged` rule) before sending a webhook, or the handler returns `404 unknown tenant`. A separate `.env.test` pointed at the local stack is a fine alternative if you prefer not to export each time. Tear down with `supabase stop`.

## 11. Environment Variables
Document every variable in `.env.example` (the canonical list). Never commit real secrets. Current set:
```
NODE_ENV=development
PORT=3000
BASE_URL=                         # public URL for magic links; defaults to http://localhost:$PORT
USE_REAL_APIS=false               # single global switch: flips Fortnox + OpenAI + SMS to real
REQUIRE_WEBHOOK_SIGNATURE=true    # reject unsigned webhooks; false only for local dev

SUPABASE_URL=
SUPABASE_SERVICE_ROLE_KEY=
SUPABASE_ANON_KEY=

OPENAI_API_KEY=
OPENAI_MODEL=gpt-4o

TWILIO_ACCOUNT_SID=
TWILIO_AUTH_TOKEN=
TWILIO_FROM_NUMBER=

# Fortnox
FORTNOX_CLIENT_ID=
FORTNOX_CLIENT_SECRET=
FORTNOX_WEBHOOK_SECRET=
FORTNOX_TOKEN_URL=https://apps.fortnox.se/oauth-v1/token
FORTNOX_API_BASE_URL=https://api.fortnox.se/3
FORTNOX_AUTH_URL=https://apps.fortnox.se/oauth-v1/auth
FORTNOX_OAUTH_SCOPE=companyinformation supplierinvoice connectfile
FORTNOX_OAUTH_TENANT_ID=          # sandbox-only fallback tenant when OAuth state is omitted
# FORTNOX_ACCESS_TOKEN is written automatically by the OAuth callback in dev (sandbox aid)

# Stripe (billing → subscription lifecycle)
STRIPE_SECRET_KEY=
STRIPE_WEBHOOK_SECRET=

MAGIC_LINK_SECRET=
CRON_SECRET=                      # shared secret for /internal/cron/* (Bearer or x-cron-secret)
```

## 12. Current Implementation Status (as of 2026-06-10)
Health: **122/122 Vitest tests green**, `tsc --noEmit` clean across `tsconfig.json`, `tsconfig.test.json`, `tsconfig.scripts.json`.

**Built & tested**
- **Detection pipeline:** Fortnox webhook → signature verify → adapter → `UniversalInvoice` → risk engine (AI + DB history) → GREEN/YELLOW/RED. Idempotent via `UNIQUE (tenant_id, external_invoice_id)`; PDF metadata extraction with retry + JSON fallback.
- **Fortnox integration (verified against live sandbox):** per-tenant OAuth (`GET /fortnox/auth` → consent → `GET /fortnox/callback`) with automatic token refresh; configurable API base URL; read-only smoke test (`npm run smoke:sandbox`). Soft-lock via `Comments`, PDF via `SupplierInvoiceFileConnections` → `/inbox/{FileId}` (see §5/§10).
- **Zero-UI verify view:** Express `/verify` (PRG, single-use 48h token, real-time Fortnox status check), self-contained Tailwind.
- **Subscription lifecycle (PLG):** trial (14d) → grace (day 15–16) → paused (day 17+); tier by unique-vendor count; webhook gating for `paused`; time-based sweep + retry-scan via internal cron endpoints.
- **Stripe billing bridge:** `POST /webhooks/stripe` (signature-verified) handling `checkout.session.completed`, `invoice.paid` (→ subscribed), `customer.subscription.deleted` / `invoice.payment_failed` (→ paused).
- **Migrations:** `0001`–`0008` (subscription states, scan retries, Stripe link, pg_cron jobs).

**Deployment steps NOT yet done** (code ready, ask before running — touches prod/DB):
- Run migration `0008_cron_jobs.sql` + store Vault secrets (`shield_api_url`, `shield_cron_secret`) in Supabase.
- Register `/webhooks/stripe` in the Stripe dashboard; set `STRIPE_*` secrets.
- Enable the `connectfile` scope on the Fortnox app; **existing tenants must re-run OAuth** to mint a token carrying the new scope.
- Deploy the backend (no Dockerfile/deploy config yet) — needed for a public URL before crons/webhooks work.

**Open follow-ups (not blocking):** the `/inbox/{FileId}` binary download path is implemented to the documented structure but not yet empirically downloaded in the smoke test; the soft-lock `Comments` write overwrites any existing comment (shared single-field PUT with `addInvoiceComment`).
