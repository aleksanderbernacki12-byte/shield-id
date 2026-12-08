# Shield-ID

Invoice-fraud protection for Swedish accounting systems, with no user interface. Shield-ID listens to Fortnox
webhooks, compares every supplier invoice against the supplier's history and soft-locks the suspicious ones. The only
human touchpoint is an SMS with a single-use link when something critical turns up.

## How it works

1. **Webhook in.** The Fortnox signature is verified first; anything unsigned or invalid gets `401`.
2. **Adapter.** The platform payload is translated into one `UniversalInvoice` type, so the detection engine never sees
   Fortnox-specific data and a second accounting platform is a new adapter, not a rewrite.
3. **Risk engine.** Plain rules against the supplier's history plus an OpenAI call with an enforced JSON schema:
   - **Green**: matches history (bank account, PDF fingerprint). Nothing happens.
   - **Yellow**: minor anomaly, such as an amount far above the average. A comment is added; nothing is blocked.
   - **Red**: critical anomaly, such as a changed Bankgiro/IBAN or a PDF made by a known fraud tool. The invoice is
     soft-locked and the admin gets an SMS magic link to approve or block it.
4. **Verify page.** The link checks Fortnox in real time before showing options, so a case already handled there is
   not acted on twice.

## Guardrails

- **Idempotent.** One audit per invoice, enforced by a database unique constraint, so a repeated webhook never runs the
  model or calls Fortnox twice.
- **Append-only audit trail.** Suppliers, bank accounts and audits are never deleted; foreign keys use
  `ON DELETE RESTRICT`.
- **Tenant isolation in every query**, with Supabase row-level security as a backstop.
- **Single-use magic links** that expire after 48 hours.
- **External calls mocked by default.** Fortnox writes and OpenAI calls only go out with `USE_REAL_APIS=true`.

## Stack

TypeScript, Node.js and Express; Supabase (PostgreSQL, RLS); OpenAI structured outputs; Twilio behind an `SmsProvider`
interface; Pino logging; Vitest (27 test files, about 200 tests); a multi-stage Docker image.

## Run

```sh
npm install
npm test            # all external services mocked
npm run dev         # needs the variables in .env.example
```

See [DEPLOY.md](DEPLOY.md) for configuration and deployment.
