/**
 * POST /fortnox/webhooks/supplier-invoices — the notification-style webhook.
 * Verifies the signature, fetches the invoice by id, records it in the ledger,
 * and runs the shared pipeline. The client, pipeline, sync helpers and DB are
 * mocked; the real route + signature check + adapter run.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import { createHmac } from "node:crypto";
import { fortnoxRouter } from "../src/routes/fortnox";
import { analyzeAndPersist } from "../src/services/fortnox/pipeline";
import {
  findTenantByOrgNumber,
  setInvoiceAnalysisStatus,
  upsertFortnoxInvoice,
} from "../src/db/queries";
import type { TenantRow } from "../src/types";

const { WEBHOOK_SECRET } = vi.hoisted(() => ({
  WEBHOOK_SECRET: "wh-secret",
}));

const fortnox = vi.hoisted(() => ({
  getSupplierInvoiceRaw: vi.fn(),
}));

vi.mock("../src/services/fortnox/index", () => ({
  getFortnoxClient: () => fortnox,
}));
vi.mock("../src/services/fortnox/pipeline", () => ({
  analyzeAndPersist: vi.fn(),
}));
vi.mock("../src/services/fortnox/sync", () => ({
  enqueueHistoricalSync: vi.fn(),
  hashRawSupplierInvoice: vi.fn(() => "hash-abc"),
}));
vi.mock("../src/services/fortnox/historical", () => ({
  runHistoricalScan: vi.fn(),
}));
vi.mock("../src/db/queries", () => ({
  findTenantByOrgNumber: vi.fn(),
  upsertFortnoxInvoice: vi.fn(),
  setInvoiceAnalysisStatus: vi.fn(),
  upsertIntegrationTokens: vi.fn(),
}));
vi.mock("../src/lib/config", () => ({
  config: {
    nodeEnv: "test",
    baseUrl: "http://localhost:3000",
    appOnboardingUrl: "http://localhost:3000/onboarding",
    requireWebhookSignature: true,
    fortnox: {
      clientId: "id",
      clientSecret: "secret",
      webhookSecret: WEBHOOK_SECRET,
      tokenUrl: "https://token.test",
      apiBaseUrl: "https://api.test/3",
      authUrl: "https://auth.test",
      scope: "x",
    },
  },
}));

const TENANT: TenantRow = {
  id: "tenant-1",
  name: "Acme AB",
  org_number: "5566778800",
  country_code: "SE",
  admin_phone: "+46700000000",
  created_at: new Date().toISOString(),
};

const analyze = vi.mocked(analyzeAndPersist);

const app = express();
app.use("/fortnox", fortnoxRouter);

function send(body: unknown, secret = WEBHOOK_SECRET) {
  const raw = Buffer.from(JSON.stringify(body));
  const signature = createHmac("sha256", secret).update(raw).digest("hex");
  return request(app)
    .post("/fortnox/webhooks/supplier-invoices")
    .set("Content-Type", "application/octet-stream")
    .set("X-Fortnox-Signature", signature)
    .send(raw);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(findTenantByOrgNumber).mockResolvedValue(TENANT);
  vi.mocked(upsertFortnoxInvoice).mockResolvedValue({
    created: true,
    changed: false,
  });
  fortnox.getSupplierInvoiceRaw.mockResolvedValue({
    GivenNumber: "INV-1",
    SupplierNumber: "V-1",
    SupplierName: "Acme AB",
    Total: 12500,
    Currency: "SEK",
    BG: "123-4567",
  });
  analyze.mockResolvedValue({
    status: "analyzed",
    riskLevel: "GREEN",
    auditId: "audit-1",
    reanalyzed: false,
  });
});

describe("POST /fortnox/webhooks/supplier-invoices", () => {
  it("rejects an invalid signature with 401 and touches nothing", async () => {
    const res = await send(
      { tenantOrgNumber: TENANT.org_number, givenNumber: "INV-1" },
      "wrong",
    );

    expect(res.status).toBe(401);
    expect(fortnox.getSupplierInvoiceRaw).not.toHaveBeenCalled();
    expect(analyze).not.toHaveBeenCalled();
  });

  it("fetches the invoice by id and analyzes it", async () => {
    const res = await send({
      tenantOrgNumber: TENANT.org_number,
      givenNumber: "INV-1",
    });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok", outcome: "analyzed" });
    expect(fortnox.getSupplierInvoiceRaw).toHaveBeenCalledWith({
      tenantId: TENANT.id,
      givenNumber: "INV-1",
    });
    expect(analyze).toHaveBeenCalledWith(expect.anything(), TENANT, {
      reanalyze: false,
      useAi: true,
      notify: true,
    });
    expect(setInvoiceAnalysisStatus).toHaveBeenCalledWith(
      TENANT.id,
      "INV-1",
      "clean",
    );
  });

  it("re-analyzes when the ledger reports a content change", async () => {
    vi.mocked(upsertFortnoxInvoice).mockResolvedValue({
      created: false,
      changed: true,
    });

    await send({ tenantOrgNumber: TENANT.org_number, givenNumber: "INV-1" });

    expect(analyze).toHaveBeenCalledWith(expect.anything(), TENANT, {
      reanalyze: true,
      useAi: true,
      notify: true,
    });
  });

  it("is a no-op on re-delivery (unchanged → cached, no status overwrite path)", async () => {
    vi.mocked(upsertFortnoxInvoice).mockResolvedValue({
      created: false,
      changed: false,
    });
    analyze.mockResolvedValue({
      status: "cached",
      riskLevel: "GREEN",
      auditId: "audit-1",
    });

    const res = await send({
      tenantOrgNumber: TENANT.org_number,
      givenNumber: "INV-1",
    });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok", outcome: "cached" });
    expect(analyze).toHaveBeenCalledWith(expect.anything(), TENANT, {
      reanalyze: false,
      useAi: true,
      notify: true,
    });
  });

  it("returns 404 for an unknown tenant", async () => {
    vi.mocked(findTenantByOrgNumber).mockResolvedValue(null);

    const res = await send({
      tenantOrgNumber: "0000000000",
      givenNumber: "INV-1",
    });

    expect(res.status).toBe(404);
    expect(analyze).not.toHaveBeenCalled();
  });

  it("returns 400 when givenNumber is missing", async () => {
    const res = await send({ tenantOrgNumber: TENANT.org_number });

    expect(res.status).toBe(400);
    expect(fortnox.getSupplierInvoiceRaw).not.toHaveBeenCalled();
  });
});
