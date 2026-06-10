/**
 * E2E RED-flow test against the live Fortnox sandbox — TEMPORARY test harness.
 *
 * Proves the full chain on supplier invoice GivenNumber "1":
 *   webhook (signed) → adapter → risk engine forces RED (seeded trusted bank
 *   account ≠ invoice bank account) → REAL Fortnox PUT writes the soft-lock
 *   marker to Comments → single-use magic-link token persisted in Supabase →
 *   /verify link + simulated SMS logged to the terminal.
 *
 * Run with real APIs:  USE_REAL_APIS=true node scripts/e2e-red-sandbox.ts
 *
 * Notes:
 * - The vendor is seeded with trusted bankgiro 123-4567; the webhook invoice
 *   carries 999-9999, so the deterministic DB rule (bankAccountChanged) yields
 *   RED regardless of the AI verdict. Amount stays below the mock's YELLOW
 *   threshold so RED provably comes from the bank-account rule.
 * - Seeding is append-only (vendors / vendor_bank_accounts inserts) — no deletes.
 * - Re-running with the same invoice id hits idempotency and returns the cached
 *   audit (no side effects) — expected per CLAUDE.md §8.
 */

import { createHmac } from "node:crypto";
import { config } from "../src/lib/config";
import app from "../src/app";
import {
  findIntegration,
  findTenantByOrgNumber,
  recordBankAccount,
  upsertVendor,
} from "../src/db/queries";
import { findCachedAudit } from "../src/lib/idempotency";

const INVOICE_ID = "1";
const TENANT_ORG = "5560000000";
const VENDOR_EXTERNAL_ID = "V-E2E-RED";
const TRUSTED_BG = "1234567"; // stored normalized (adapter strips dashes/spaces)
const SUSPICIOUS_BG = "999-9999";
const PORT = 3100;

function banner(step: string): void {
  console.log(`\n${"━".repeat(70)}\n▶ ${step}\n${"━".repeat(70)}`);
}

async function main(): Promise<void> {
  banner("0. Förutsättningar");
  console.log(`USE_REAL_APIS=${config.useRealApis}`);
  if (!config.useRealApis) {
    throw new Error(
      "Kör med USE_REAL_APIS=true (shell-env vinner över .env): " +
        "USE_REAL_APIS=true node scripts/e2e-red-sandbox.ts",
    );
  }
  console.log(`Fortnox API base: ${config.fortnox.apiBaseUrl}`);
  const tenant = await findTenantByOrgNumber(TENANT_ORG);
  if (!tenant) throw new Error(`Tenant med org ${TENANT_ORG} saknas i Supabase`);
  console.log(`Tenant: ${tenant.name} (${tenant.id}), admin ${tenant.admin_phone}`);

  banner("1. Seedar leverantörshistorik (append-only)");
  const { vendor } = await upsertVendor({
    tenantId: tenant.id,
    externalVendorId: VENDOR_EXTERNAL_ID,
    name: "Sandbox Leverantör AB",
    orgNumber: "556999-0001",
  });
  await recordBankAccount({
    tenantId: tenant.id,
    vendorId: vendor.id,
    accountType: "bankgiro",
    accountNumber: TRUSTED_BG,
    trustLevel: "trusted",
  });
  console.log(
    `Vendor ${vendor.id} har trusted bankgiro ${TRUSTED_BG}. ` +
      `Fakturan skickar ${SUSPICIOUS_BG} → bankAccountChanged → RED.`,
  );

  banner("2. Startar appen och skickar signerad webhook för faktura " + INVOICE_ID);
  const server = app.listen(PORT);
  try {
    const payload = JSON.stringify({
      tenantOrgNumber: TENANT_ORG,
      supplierInvoice: {
        GivenNumber: INVOICE_ID,
        SupplierNumber: VENDOR_EXTERNAL_ID,
        SupplierName: "Sandbox Leverantör AB",
        OrganisationNumber: "556999-0001",
        Total: 48500,
        Currency: "SEK",
        BG: SUSPICIOUS_BG,
      },
    });
    const signature = createHmac("sha256", config.fortnox.webhookSecret)
      .update(payload, "utf8")
      .digest("hex");

    const response = await fetch(`http://localhost:${PORT}/webhooks/fortnox`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Fortnox-Signature": signature,
      },
      body: payload,
    });
    const body = (await response.json()) as Record<string, unknown>;
    console.log(`\nWebhook-svar: HTTP ${response.status}`);
    console.log(JSON.stringify(body, null, 2));
    if (body.riskLevel !== "RED") {
      throw new Error(`Förväntade RED, fick ${String(body.riskLevel)}`);
    }

    banner("3. Verifierar audit + single-use-token i Supabase");
    const audit = await findCachedAudit(tenant.id, INVOICE_ID);
    if (!audit) throw new Error("Ingen audit-rad hittades");
    console.log(
      JSON.stringify(
        {
          auditId: audit.id,
          risk_level: audit.risk_level,
          ai_risk_score: audit.ai_risk_score,
          status: audit.status,
          magic_link_token_hash: audit.magic_link_token,
          magic_link_expires_at: audit.magic_link_expires_at,
          reasoning: audit.ai_reasoning,
        },
        null,
        2,
      ),
    );
    if (!audit.magic_link_token) throw new Error("Magic-link-token saknas i DB");
    console.log(
      "\n(Klartext-token visas endast i SMS-loggen ovan — DB lagrar HMAC-hashen.)",
    );

    banner("4. Läser tillbaka fakturan SKARPT från Fortnox (Comments-bevis)");
    const integration = await findIntegration(tenant.id, "fortnox");
    if (!integration?.access_token) throw new Error("Ingen access-token i DB");
    const fortnoxResponse = await fetch(
      `${config.fortnox.apiBaseUrl}/supplierinvoices/${INVOICE_ID}`,
      {
        headers: {
          Authorization: `Bearer ${integration.access_token}`,
          Accept: "application/json",
        },
      },
    );
    const fortnoxJson = (await fortnoxResponse.json()) as {
      SupplierInvoice?: Record<string, unknown>;
    };
    const inv = fortnoxJson.SupplierInvoice ?? {};
    console.log(`GET /supplierinvoices/${INVOICE_ID} → HTTP ${fortnoxResponse.status}`);
    console.log(
      JSON.stringify(
        {
          GivenNumber: inv.GivenNumber,
          SupplierName: inv.SupplierName,
          Total: inv.Total,
          Comments: inv.Comments,
        },
        null,
        2,
      ),
    );
    if (inv.Comments !== "Shield-ID: Ej klar") {
      throw new Error(
        `Comments är inte soft-lock-markören: ${JSON.stringify(inv.Comments)}`,
      );
    }

    console.log("\n✅ E2E RED-flöde verifierat i alla fyra steg.");
  } finally {
    server.close();
  }
}

main()
  .then(() => process.exit(0))
  .catch((error: unknown) => {
    console.error("\n❌ E2E-testet misslyckades:");
    console.error(error instanceof Error ? (error.stack ?? error.message) : error);
    process.exit(1);
  });
