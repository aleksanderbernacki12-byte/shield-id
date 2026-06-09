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
  - **Action:** Immediately call the Fortnox API to set invoice status to `"Ej klar"` (Soft Lock), keeping it out of the payment file.
  - **Notification:** Send an immediate SMS to the tenant admin with a secure, single-use cryptographic Magic Link to the `/verify?token=XYZ` endpoint.

## 6. Interaction Flow & State Synchronization
Zero-UI philosophy.
- Admin receives an SMS with a tokenized URL when a RED flag occurs.
- On click, the backend queries Fortnox **in real-time** to check the invoice status before rendering options.
- If already resolved manually in Fortnox → display current status. If still locked → display the AI audit summary and two actions: **[Approve & Unlock]** or **[Block Permanently]**.
- **Runtime decision (CONFIRM):** `/verify` is currently specified as an Express route in this backend. The original spec also mentioned a Supabase Edge Function — note that Edge Functions run on Deno, a different runtime from this Express/Node app. Pick one; do not split logic across both.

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
- **Fortnox Sandbox:** Mock all outgoing PUT/POST to Fortnox (`/invoices/{id}`) during development unless `USE_REAL_APIS=true`.

## 11. Environment Variables
Document every variable in `.env.example`. Never commit real secrets. Proposed set (CONFIRM against actual code):
```
NODE_ENV=development
PORT=3000
USE_REAL_APIS=false

SUPABASE_URL=
SUPABASE_SERVICE_ROLE_KEY=
SUPABASE_ANON_KEY=

OPENAI_API_KEY=
OPENAI_MODEL=gpt-4o

TWILIO_ACCOUNT_SID=
TWILIO_AUTH_TOKEN=
TWILIO_FROM_NUMBER=

FORTNOX_CLIENT_SECRET=
FORTNOX_WEBHOOK_SECRET=

MAGIC_LINK_SECRET=
```
