/**
 * Fortnox SANDBOX pagination + lastmodified probe — read-only, TEMPORARY.
 *
 * Purpose: confirm two things our background sync depends on, against the LIVE
 * Fortnox test environment, before trusting src/services/fortnox/client.ts:
 *   1. The exact shape of MetaInformation — specifically that @TotalPages exists
 *      and is a JSON number (our client reads json.MetaInformation["@TotalPages"]).
 *   2. That the `lastmodified` filter is accepted (HTTP 2xx, no 400) with the
 *      encoding URLSearchParams produces — i.e. the exact call our client makes.
 *
 * It writes NOTHING (GET only). Same two auth modes as smoke-test-sandbox.ts:
 *   A) FORTNOX_ACCESS_TOKEN=<token>        (quick, no DB)
 *   B) SMOKE_TENANT_ID=<tenant uuid>       (token from platform_integrations +
 *                                           exercises the real client method)
 *
 * Run:  USE_REAL_APIS=true FORTNOX_API_BASE_URL=<sandbox base> \
 *       FORTNOX_ACCESS_TOKEN=<token> npx ts-node --transpile-only scripts/verify-pagination.ts
 */

import { config } from "../src/lib/config";
import { FortnoxApiClient } from "../src/services/fortnox/client";
import { findIntegration } from "../src/db/queries";

function dump(label: string, value: unknown): void {
  console.log(`\n=== ${label} ===`);
  console.log(typeof value === "string" ? value : JSON.stringify(value, null, 2));
}

async function rawGet(
  base: string,
  path: string,
  token: string,
): Promise<{ status: number; url: string; body: unknown }> {
  const url = `${base}${path}`;
  const response = await fetch(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });
  const contentType = response.headers.get("content-type") ?? "";
  const body = contentType.includes("application/json")
    ? await response.json()
    : await response.text();
  return { status: response.status, url, body };
}

async function resolveToken(): Promise<{ token: string; tenantId?: string }> {
  // SMOKE_TENANT_ID wins when explicitly set — it selects client mode (token from
  // the DB + automatic refresh), which we want even if a (possibly stale)
  // FORTNOX_ACCESS_TOKEN is present in .env.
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

  const direct = process.env.FORTNOX_ACCESS_TOKEN?.trim();
  if (direct) return { token: direct };

  throw new Error(
    "Set SMOKE_TENANT_ID (client mode) or FORTNOX_ACCESS_TOKEN (quick mode).",
  );
}

// Fortnox `lastmodified` wants "YYYY-MM-DD HH:MM". We hand it the plain string and
// let URLSearchParams encode it — exactly what client.listSupplierInvoicesPage does.
function lastModifiedSince(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 16)
    .replace("T", " ");
}

// Pulls @TotalPages/@CurrentPage/@TotalResources out of a raw response and reports
// each value WITH its JS type, so we can confirm @TotalPages is a number not a string.
function reportMetaInformation(body: unknown): void {
  const meta = (body as { MetaInformation?: Record<string, unknown> })
    .MetaInformation;
  if (!meta) {
    console.log("  ⚠️  No MetaInformation object on the response.");
    return;
  }
  dump("MetaInformation (raw)", meta);
  for (const key of ["@TotalResources", "@TotalPages", "@CurrentPage"]) {
    const value = meta[key];
    console.log(`  ${key}: ${JSON.stringify(value)}  (typeof = ${typeof value})`);
  }
}

// In client mode the stored access token may be expired; force the real client to
// refresh (and persist) by making one cheap call, then re-read the fresh token from
// the DB so the raw probes below also use a valid token.
async function ensureFreshToken(
  client: FortnoxApiClient,
  tenantId: string,
  stored: string,
): Promise<string> {
  try {
    await client.listSupplierInvoicesPage({ tenantId, page: 1, limit: 1 });
  } catch (err) {
    console.warn(
      "  ⚠️  Warm-up call failed (token refresh may have failed):",
      err instanceof Error ? err.message : err,
    );
  }
  const integration = await findIntegration(tenantId, "fortnox");
  return integration?.access_token ?? stored;
}

async function main(): Promise<void> {
  const base = config.fortnox.apiBaseUrl;
  console.log(`Fortnox API base: ${base}`);
  if (base.includes("api.fortnox.se")) {
    console.warn(
      "ℹ️  Base URL is api.fortnox.se (Fortnox serves test companies from the same host).",
    );
  }

  const resolved = await resolveToken();
  const tenantId = resolved.tenantId;
  console.log(
    tenantId
      ? `Mode: client (tenant ${tenantId})`
      : "Mode: quick (raw FORTNOX_ACCESS_TOKEN)",
  );

  // The client is what runSyncJob / pollRecentChanges actually call; in client
  // mode it refreshes the token transparently. Use it to mint a fresh token for
  // the raw probes too.
  const client = new FortnoxApiClient(config.fortnox);
  let token = resolved.token;
  if (tenantId) {
    token = await ensureFreshToken(client, tenantId, resolved.token);
  } else {
    // Quick mode: no DB token to refresh; inject the raw token into the client.
    type WithToken = { accessTokenFor(t: string): Promise<string> };
    (client as unknown as WithToken).accessTokenFor = async () => token;
  }

  // 1) Plain paginated list — confirm MetaInformation.@TotalPages structure/type.
  const page1 = await rawGet(base, "/supplierinvoices?page=1&limit=5", token);
  dump(`GET ${page1.url} → ${page1.status}`, page1.body);
  reportMetaInformation(page1.body);

  // 2) lastmodified filter — confirm the call is ACCEPTED (no 400) with the exact
  //    encoding our client uses (URLSearchParams turns the space into '+').
  const since = lastModifiedSince(90);
  const params = new URLSearchParams({ page: "1", limit: "5", lastmodified: since });
  const filtered = await rawGet(base, `/supplierinvoices?${params.toString()}`, token);
  console.log(`\nlastmodified value sent: "${since}"`);
  dump(`GET ${filtered.url} → ${filtered.status}`, filtered.body);
  if (filtered.status === 400) {
    console.warn(
      "  ❌ lastmodified filter REJECTED (400) — the param name/format needs adjusting in client.ts.",
    );
  } else if (filtered.status === 401) {
    console.warn(
      "  ⚠️  401 unauthorized — token problem, NOT a filter problem (inconclusive).",
    );
  } else if (filtered.status >= 200 && filtered.status < 300) {
    console.log("  ✅ lastmodified filter accepted (2xx, no 400).");
    reportMetaInformation(filtered.body);
  } else {
    console.warn(`  ⚠️  Unexpected status ${filtered.status}.`);
  }

  // 3) The REAL client method — verify our parsing of { rows, totalPages } matches
  //    the live response.
  const probeTenant = tenantId ?? "probe";
  const paged = await client.listSupplierInvoicesPage({
    tenantId: probeTenant,
    page: 1,
    limit: 5,
  });
  dump("client.listSupplierInvoicesPage(page 1, limit 5) → parsed", {
    totalPages: paged.totalPages,
    totalPagesType: typeof paged.totalPages,
    rowCount: paged.rows.length,
    firstRow: paged.rows[0],
  });
  const pagedFiltered = await client.listSupplierInvoicesPage({
    tenantId: probeTenant,
    page: 1,
    limit: 5,
    lastModified: since,
  });
  dump("client.listSupplierInvoicesPage(lastModified) → parsed", {
    totalPages: pagedFiltered.totalPages,
    rowCount: pagedFiltered.rows.length,
  });

  console.log("\n✅ Pagination/lastmodified probe finished.");
}

main().catch((error: unknown) => {
  console.error("\n❌ Probe failed:");
  console.error(error instanceof Error ? (error.stack ?? error.message) : error);
  process.exit(1);
});
