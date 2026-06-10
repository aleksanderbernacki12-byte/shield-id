# DEPLOY.md — Shield-ID

Hur backenden byggs, konfigureras och driftsätts. Imagen är plattformsneutral
(Render/Railway/Fly/eget Docker-värdskap) — allt plattformsspecifikt är
miljövariabler.

## Bygga & köra

```bash
docker build -t shield-id .
docker run --rm -p 3000:3000 --env-file <prod-env-fil> shield-id
# Hälsokoll: GET /health → {"status":"ok"}  (containern har inbyggd HEALTHCHECK)
```

Multi-stage: steg 1 kompilerar (tsc + Tailwind-pipelinen), steg 2 kör `dist/`
med enbart production-dependencies, som icke-root-användaren `node`. Ingen
`.env` bakas in i imagen — all konfiguration injectas som miljövariabler.

Utan Docker: `npm ci && npm run build && npm start` (Node ≥ 20.12).

## Miljövariabler

`.env.example` är den kanoniska listan. Vid drift injectas dessa i containern:

### Kärna (obligatoriska — appen vägrar starta utan)

| Variabel | Beskrivning |
|---|---|
| `SUPABASE_URL` | Supabase-projektets URL |
| `SUPABASE_SERVICE_ROLE_KEY` | Service-role-nyckel (bypassar RLS — hantera som hemlighet) |
| `MAGIC_LINK_SECRET` | HMAC-nyckel för magic-link-tokens (generera: `openssl rand -hex 32`) |

### Kärna (rekommenderade)

| Variabel | Default | Beskrivning |
|---|---|---|
| `NODE_ENV` | `development` | Sätt `production` i drift (stänger av sandbox-beteenden) |
| `PORT` | `3000` | Lyssningsport |
| `BASE_URL` | `http://localhost:$PORT` | **Publik** URL — används i magic-links i SMS; måste vara rätt i drift |
| `USE_REAL_APIS` | `false` | `true` i drift. En global flagga: Fortnox + OpenAI + Twilio skarpa samtidigt. Saknade OpenAI/Twilio-creds faller tillbaka på loggande mock med varning |
| `REQUIRE_WEBHOOK_SIGNATURE` | `true` | Låt stå `true` i drift |
| `SUPABASE_ANON_KEY` | — | Valfri (används ej av backendens skrivvägar) |
| `CRON_SECRET` | — | Delad hemlighet för `/internal/cron/*` (Bearer eller `x-cron-secret`). Samma värde som Vault-hemligheten `shield_cron_secret` |

### Fortnox

| Variabel | Default | Beskrivning |
|---|---|---|
| `FORTNOX_CLIENT_ID` | — | OAuth client id (Developer Portal) |
| `FORTNOX_CLIENT_SECRET` | — | OAuth client secret (token-utbyte/refresh) |
| `FORTNOX_WEBHOOK_SECRET` | — | HMAC-hemlighet för inkommande webhooks (`X-Fortnox-Signature`) |
| `FORTNOX_TOKEN_URL` | produktions-URL | OAuth token-endpoint |
| `FORTNOX_AUTH_URL` | produktions-URL | OAuth authorize-endpoint |
| `FORTNOX_API_BASE_URL` | `https://api.fortnox.se/3` | REST-bas; pekas om för sandbox-röktester |
| `FORTNOX_OAUTH_SCOPE` | `companyinformation supplierinvoice supplierinvoicefileconnection` | Scopes för `/fortnox/auth`. Alla tre måste vara aktiverade på appen i Developer Portal |
| `FORTNOX_OAUTH_TENANT_ID` | — | **Endast sandbox.** Sätt EJ i produktion (state-fallback kringgår CSRF-skyddet) |

### OpenAI / Twilio / Stripe

| Variabel | Beskrivning |
|---|---|
| `OPENAI_API_KEY` | Krävs för skarp AI-analys (annars deterministisk mock + varning) |
| `OPENAI_MODEL` | Default `gpt-4o` — hårdkoda aldrig i kod |
| `TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN` / `TWILIO_FROM_NUMBER` | Krävs för skarp SMS (annars loggande mock + varning) |
| `STRIPE_SECRET_KEY` | Stripe API-nyckel |
| `STRIPE_WEBHOOK_SECRET` | Signing secret för `/webhooks/stripe`-endpointen |

## Driftsättningssteg (engångs)

1. **Deploya containern** och verifiera `GET /health`. Sätt `BASE_URL` till den publika URL:en.
2. **Supabase Vault + migration 0008** (SQL Editor):
   ```sql
   select vault.create_secret('<publik API-URL>', 'shield_api_url');
   select vault.create_secret('<CRON_SECRET>',    'shield_cron_secret');
   ```
   Kör därefter `supabase/migrations/0008_cron_jobs.sql` — schemalägger de två
   timvisa pg_cron-jobben mot `/internal/cron/retry-scans` och
   `/internal/cron/subscription-sweep`. Verifiera: `select jobname, active from cron.job;`
3. **Stripe:** registrera webhook-endpointen `https://<BASE_URL>/webhooks/stripe`
   med eventen `checkout.session.completed`, `invoice.paid`,
   `customer.subscription.deleted`, `invoice.payment_failed`. Kopiera signing
   secret → `STRIPE_WEBHOOK_SECRET`.
4. **Fortnox:** aktivera scopet `supplierinvoicefileconnection` på appen i
   Developer Portal. **Befintliga tenants måste köra om OAuth** (`/fortnox/auth`)
   för att få en token med det nya scopet (PDF-hämtningen 403:ar annars).
5. **Webhook-registrering i Fortnox** mot `https://<BASE_URL>/webhooks/fortnox`
   med `FORTNOX_WEBHOOK_SECRET` som delad hemlighet.

## Produktionschecklista (riv sandbox-hacks)

Innan skarp trafik — dessa är markerade i koden med `SANDBOX DEBUG`/`CONFIRM`:

- [ ] `src/routes/fortnox.ts`: ta bort rå token-loggning i OAuth-callbacken.
- [ ] `src/routes/fortnox.ts`: `.env`-skrivningen av `FORTNOX_ACCESS_TOKEN` är
      redan gatad till `NODE_ENV=development` — verifiera att `NODE_ENV=production`.
- [ ] `src/routes/fortnox.ts`: ersätt `state`-fallbacken med signerat, opakt
      state (CSRF-skydd); sätt aldrig `FORTNOX_OAUTH_TENANT_ID` i produktion.
- [ ] Sätt riktiga `OPENAI_API_KEY` + Twilio-creds (fallback-mockarna varnar
      högt men blockerar inte — i produktion ska de inte vara aktiva).
