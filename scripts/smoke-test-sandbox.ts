/**
 * Fortnox SANDBOX smoke test — read-only.
 *
 * Purpose: make a few harmless GET calls against the live Fortnox test
 * environment and dump the RAW JSON so we can verify field structures before
 * trusting the client in production. Specifically it lets us confirm the two
 * "CONFIRM against live API" comments in src/services/fortnox/client.ts:
 *   - the exact supplier-invoice status field used for the soft-lock ("Ej klar")
 *   - the real PDF endpoint path (`/pdf` vs `/externalprint`)
 *
 * It writes NOTHING (no PUT/POST), so it is safe to run against any tenant.
 *
 * Two run modes (pick one via env):
 *   A) Quick:  FORTNOX_ACCESS_TOKEN=<token from the Fortnox OAuth playground>
 *      Uses the raw token directly — no DB, runnable before OAuth is wired up.
 *   B) Client: SMOKE_TENANT_ID=<tenant uuid with a connected sandbox integration>
 *      Pulls the token from platform_integrations and also exercises the real
 *      FortnoxApiClient (token refresh + base-URL switch + class methods).
 *
 * Always set FORTNOX_API_BASE_URL to the sandbox base, and USE_REAL_APIS=true.
 * Run:  node scripts/smoke-test-sandbox.ts
 */

import { config } from "../src/lib/config";
import { FortnoxApiClient } from "../src/services/fortnox/client";
import { findIntegration } from "../src/db/queries";

// This script's whole job is to print field structures for a human to read, so
// pretty JSON via console beats the Pino logger's single-line output here.
function dump(label: string, value: unknown): void {
  console.log(`\n=== ${label} ===`);
  console.log(typeof value === "string" ? value : JSON.stringify(value, null, 2));
}

async function rawGet(
  base: string,
  path: string,
  token: string,
  accept = "application/json",
): Promise<{ status: number; contentType: string; body: unknown }> {
  const response = await fetch(`${base}${path}`, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}`, Accept: accept },
  });
  const contentType = response.headers.get("content-type") ?? "";
  const body = contentType.includes("application/json")
    ? await response.json()
    : await response.text();
  return { status: response.status, contentType, body };
}

async function resolveToken(): Promise<{ token: string; tenantId?: string }> {
  const direct = process.env.FORTNOX_ACCESS_TOKEN?.trim();
  if (direct) return { token: direct };

  const tenantId = process.env.SMOKE_TENANT_ID?.trim();
  if (tenantId) {
    const integration = await findIntegration(tenantId, "fortnox");
    if (!integration?.access_token) {
      throw new Error(
        `Tenant ${tenantId} has no stored Fortnox access_token — connect it via OAuth first.`,
      );
    }
    return { token: integration.access_token, tenantId };
  }

  throw new Error(
    "Set FORTNOX_ACCESS_TOKEN (quick mode) or SMOKE_TENANT_ID (client mode).",
  );
}

async function main(): Promise<void> {
  const base = config.fortnox.apiBaseUrl;
  console.log(`Fortnox API base: ${base}`);
  if (base.includes("api.fortnox.se")) {
    console.warn(
      "⚠️  Base URL still points at PRODUCTION. Set FORTNOX_API_BASE_URL to the sandbox base.",
    );
  }

  const { token, tenantId } = await resolveToken();
  console.log(
    tenantId
      ? `Mode: client (tenant ${tenantId}, token from platform_integrations)`
      : "Mode: quick (raw FORTNOX_ACCESS_TOKEN)",
  );

  // 1) Company information — confirms auth + base URL with a harmless call.
  const company = await rawGet(base, "/companyinformation", token);
  dump(`GET /companyinformation → ${company.status}`, company.body);

  // 2) Recent supplier invoices — reveals the SupplierInvoices list field names.
  //    No sortby: supplier invoices reject it (400 "felaktigt fält för sortering").
  const list = await rawGet(base, "/supplierinvoices?limit=3", token);
  dump(`GET /supplierinvoices (limit 3) → ${list.status}`, list.body);

  // Pick the first invoice number to inspect a single record + the PDF path.
  const invoices =
    (list.body as { SupplierInvoices?: { GivenNumber?: string }[] })
      .SupplierInvoices ?? [];
  const firstId = invoices[0]?.GivenNumber;

  if (firstId) {
    // 3) Single invoice — verifies the real status field name/value (the
    //    soft-lock "Ej klar" CONFIRM at client.ts:~36).
    const single = await rawGet(base, `/supplierinvoices/${firstId}`, token);
    dump(`GET /supplierinvoices/${firstId} → ${single.status}`, single.body);

    // 4) PDF endpoint probe — verifies the path (CONFIRM at client.ts PDF note)
    //    WITHOUT downloading the binary: report status + content-type only.
    //    Per the docs this should 404 (supplier invoices have no /pdf action).
    const pdf = await rawGet(
      base,
      `/supplierinvoices/${firstId}/pdf`,
      token,
      "application/pdf",
    );
    dump(
      `GET /supplierinvoices/${firstId}/pdf (path probe)`,
      `status=${pdf.status} content-type=${pdf.contentType} ` +
        `(404 expected — the real file is reached via file connections, see next)`,
    );

    // 4b) File connections — the documented route to a supplier invoice's source
    //     file. Dump the structure so we can wire up real PDF retrieval (find
    //     the FileId field, then the file/inbox/archive download path).
    const fileConns = await rawGet(base, "/supplierinvoicefileconnections", token);
    dump(
      `GET /supplierinvoicefileconnections → ${fileConns.status}`,
      fileConns.body,
    );
  } else {
    console.log(
      "\nNo supplier invoices in the sandbox — skipping single-invoice and PDF probes.",
    );
  }

  // 5) Client-mode only: prove the real FortnoxApiClient works end-to-end
  //    (DB token refresh + configurable base URL + class methods).
  if (tenantId) {
    const client = new FortnoxApiClient(config.fortnox);
    const recent = await client.listRecentSupplierInvoices({ tenantId, limit: 3 });
    dump("FortnoxApiClient.listRecentSupplierInvoices(limit 3)", recent);
  }

  console.log("\n✅ Smoke test finished.");
}

main().catch((error: unknown) => {
  console.error("\n❌ Smoke test failed:");
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exit(1);
});
