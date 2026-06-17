/**
 * Verify-route state machine: PRG redirect, status-driven GET rendering, the
 * single-use action guard, and the self-contained (no external CDN) page.
 *
 * DB queries and the Fortnox client are mocked; the real Express router,
 * adapter, and HTML templates run unmodified.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import { verifyRouter } from "../src/routes/verify";
import type { FortnoxWebhookPayload, InvoiceAuditRow } from "../src/types";

const db = vi.hoisted(() => ({
  findAuditByMagicLinkHash: vi.fn(),
  consumeMagicLink: vi.fn(),
  updateInvoiceAuditStatus: vi.fn(),
  setBankAccountTrust: vi.fn(),
}));

const fortnox = vi.hoisted(() => ({
  getInvoice: vi.fn(),
  setInvoiceStatus: vi.fn(),
  addInvoiceComment: vi.fn(),
  getInvoicePdf: vi.fn(),
}));

vi.mock("../src/db/queries", () => db);
vi.mock("../src/services/fortnox", () => ({ getFortnoxClient: () => fortnox }));
vi.mock("../src/lib/config", () => ({
  config: {
    nodeEnv: "test",
    port: 3000,
    baseUrl: "http://localhost:3000",
    useRealApis: false,
    supabase: { url: "x", serviceRoleKey: "x", anonKey: "x" },
    openai: { apiKey: "", model: "gpt-4o" },
    twilio: { accountSid: "", authToken: "", fromNumber: "" },
    fortnox: { clientSecret: "", webhookSecret: "secret" },
    magicLinkSecret: "test-magic-secret",
    supportEmail: "support@shield-id.se",
  },
}));

const RAW_PAYLOAD: FortnoxWebhookPayload = {
  tenantOrgNumber: "5566778800",
  supplierInvoice: {
    GivenNumber: "INV-555",
    SupplierNumber: "V-001",
    SupplierName: "Legit Leverantör AB",
    OrganisationNumber: "556000-0000",
    Total: 12500,
    Currency: "SEK",
    DueDate: "2026-07-15",
    BG: "123-4567",
  },
};

function makeAudit(over: Partial<InvoiceAuditRow> = {}): InvoiceAuditRow {
  return {
    id: "audit-1",
    tenant_id: "tenant-1",
    vendor_id: "vendor-1",
    external_invoice_id: "INV-555",
    risk_level: "RED",
    ai_risk_score: 0.92,
    ai_reasoning: "Bankgiro changed and does not match vendor history.",
    status: "pending",
    magic_link_token: "hash",
    magic_link_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    magic_link_used_at: null,
    amount: 12500,
    currency: "SEK",
    layout_hash: null,
    raw_payload: RAW_PAYLOAD,
    created_at: new Date().toISOString(),
    ...over,
  };
}

const app = express();
app.use("/verify", express.urlencoded({ extended: false }), verifyRouter);

beforeEach(() => {
  vi.clearAllMocks();
  fortnox.getInvoice.mockResolvedValue({
    externalInvoiceId: "INV-555",
    status: "Ej klar",
  });
  db.consumeMagicLink.mockResolvedValue(true);
});

describe("GET /verify (idempotent view)", () => {
  it("renders the decision form for a pending, still-soft-locked invoice", async () => {
    db.findAuditByMagicLinkHash.mockResolvedValue(makeAudit());

    const res = await request(app).get("/verify?token=abc");

    expect(res.status).toBe(200);
    expect(res.text).toContain('action="/verify/action"');
    expect(res.text).toContain("Legit Leverantör AB");
    expect(res.text).toContain("92%");
    expect(res.text).toContain('onsubmit="setTimeout');
    // Header status badge + new button labels.
    expect(res.text).toContain("Granskning krävs");
    expect(res.text).toContain("Godkänn &amp; Lås upp");
    expect(res.text).toContain("Blockera faktura");
  });

  it("renders the due date and the merged amount/currency", async () => {
    db.findAuditByMagicLinkHash.mockResolvedValue(makeAudit());

    const res = await request(app).get("/verify?token=abc");

    expect(res.text).toContain("Förfallodatum");
    expect(res.text).toContain("2026-07-15");
    expect(res.text).toContain("SEK");
  });

  it("frames the AI reasoning as a forensic-audit quote", async () => {
    db.findAuditByMagicLinkHash.mockResolvedValue(makeAudit());

    const res = await request(app).get("/verify?token=abc");

    expect(res.text).toContain("AI Forensisk granskning");
    expect(res.text).toContain("<blockquote");
    expect(res.text).toContain("Bankgiro changed and does not match vendor history.");
  });

  it("inlines a built Tailwind stylesheet — no external CDN/script — with the card layout", async () => {
    db.findAuditByMagicLinkHash.mockResolvedValue(makeAudit());

    const res = await request(app).get("/verify?token=abc");

    expect(res.text).toContain("<style>");
    expect(res.text).not.toContain("cdn.tailwindcss.com");
    expect(res.text).not.toContain("<script");
    // The built CSS is inlined and the centered card class is in the markup.
    expect(res.text).toContain(".max-w-md");
    expect(res.text).toContain("max-w-md mx-auto");
  });

  it("applies RED risk styling for a RED audit", async () => {
    db.findAuditByMagicLinkHash.mockResolvedValue(makeAudit({ risk_level: "RED" }));

    const res = await request(app).get("/verify?token=abc");

    expect(res.text).toContain("bg-red-50");
    expect(res.text).toContain("Hög risk identifierad");
  });

  it("applies YELLOW (amber) risk styling for a YELLOW audit", async () => {
    db.findAuditByMagicLinkHash.mockResolvedValue(
      makeAudit({ risk_level: "YELLOW" }),
    );

    const res = await request(app).get("/verify?token=abc");

    expect(res.text).toContain("bg-amber-50");
    expect(res.text).toContain("text-amber-900");
  });

  it("renders the structured risk_factors from the JSONB column", async () => {
    db.findAuditByMagicLinkHash.mockResolvedValue(
      makeAudit({
        risk_factors: [
          {
            code: "NEW_BANKGIRO_DETECTED",
            severity: "RED",
            description: "Bank account changed and does not match vendor history.",
          },
          {
            code: "SUSPECTED_DUPLICATE",
            severity: "YELLOW",
            description: "Amount matches a recent invoice (INV-OLD) from this vendor.",
          },
        ],
      }),
    );

    const res = await request(app).get("/verify?token=abc");

    expect(res.status).toBe(200);
    expect(res.text).toContain("Riskfaktorer");
    expect(res.text).toContain("does not match vendor history");
    expect(res.text).toContain("Amount matches a recent invoice (INV-OLD)");
    // Per-factor severity chips.
    expect(res.text).toContain("border-amber-200 bg-amber-50");
  });

  it("omits the risk-factor section when there are none", async () => {
    db.findAuditByMagicLinkHash.mockResolvedValue(makeAudit({ risk_factors: [] }));

    const res = await request(app).get("/verify?token=abc");

    expect(res.text).not.toContain("Riskfaktorer");
  });

  it("renders the approved result (with handled timestamp) from DB status without calling Fortnox", async () => {
    db.findAuditByMagicLinkHash.mockResolvedValue(
      makeAudit({
        status: "approved",
        magic_link_used_at: "2026-06-17T10:32:00Z",
      }),
    );

    const res = await request(app).get("/verify?token=abc");

    expect(res.status).toBe(200);
    expect(res.text).toContain("redan hanterad");
    expect(res.text).toContain("Godkänd");
    expect(res.text).toContain("2026-06-17");
    expect(res.text).not.toContain('action="/verify/action"');
    expect(fortnox.getInvoice).not.toHaveBeenCalled();
  });

  it("renders the blocked result (with handled timestamp) from DB status", async () => {
    db.findAuditByMagicLinkHash.mockResolvedValue(
      makeAudit({
        status: "blocked",
        magic_link_used_at: "2026-06-17T10:32:00Z",
      }),
    );

    const res = await request(app).get("/verify?token=abc");

    expect(res.status).toBe(200);
    expect(res.text).toContain("redan hanterad");
    expect(res.text).toContain("Blockerad");
    expect(res.text).toContain("2026-06-17");
    expect(res.text).not.toContain('action="/verify/action"');
  });

  it("shows 'already handled' when a pending flag was resolved in Fortnox", async () => {
    db.findAuditByMagicLinkHash.mockResolvedValue(makeAudit());
    fortnox.getInvoice.mockResolvedValue({
      externalInvoiceId: "INV-555",
      status: "Betald",
    });

    const res = await request(app).get("/verify?token=abc");

    expect(res.status).toBe(200);
    expect(res.text).toContain("Redan hanterad");
  });

  it("returns 410 for an expired link, with friendly copy and the support contact", async () => {
    db.findAuditByMagicLinkHash.mockResolvedValue(
      makeAudit({ magic_link_expires_at: new Date(Date.now() - 1000).toISOString() }),
    );

    const res = await request(app).get("/verify?token=abc");

    expect(res.status).toBe(410);
    expect(res.text).toContain("Länken har gått ut");
    expect(res.text).toContain('mailto:support@shield-id.se');
    expect(res.text).not.toContain("<script");
  });

  it("returns 404 when no token is supplied", async () => {
    const res = await request(app).get("/verify");

    expect(res.status).toBe(404);
    expect(db.findAuditByMagicLinkHash).not.toHaveBeenCalled();
  });
});

describe("POST /verify/action (mutate + PRG redirect)", () => {
  it("approve: unlocks in Fortnox, marks approved, trusts the account, 303 back to view", async () => {
    db.findAuditByMagicLinkHash.mockResolvedValue(makeAudit());

    const res = await request(app)
      .post("/verify/action")
      .type("form")
      .send({ token: "abc", action: "approve" });

    expect(res.status).toBe(303);
    expect(res.headers.location).toBe("/verify?token=abc");
    expect(fortnox.setInvoiceStatus).toHaveBeenCalledWith(
      expect.objectContaining({ status: "Klar" }),
    );
    expect(db.updateInvoiceAuditStatus).toHaveBeenCalledWith("audit-1", "approved");
    expect(db.setBankAccountTrust).toHaveBeenCalledWith(
      "vendor-1",
      expect.anything(),
      expect.anything(),
      "trusted",
    );
  });

  it("block: asserts the soft-lock (Ej klar), marks blocked + suspicious, 303 back", async () => {
    db.findAuditByMagicLinkHash.mockResolvedValue(makeAudit());

    const res = await request(app)
      .post("/verify/action")
      .type("form")
      .send({ token: "abc", action: "block" });

    expect(res.status).toBe(303);
    expect(res.headers.location).toBe("/verify?token=abc");
    // Block soft-locks the invoice — re-asserting on a RED is a no-op, but a
    // YELLOW (never locked up front) gets locked here.
    expect(fortnox.setInvoiceStatus).toHaveBeenCalledWith(
      expect.objectContaining({ status: "Ej klar" }),
    );
    expect(db.updateInvoiceAuditStatus).toHaveBeenCalledWith("audit-1", "blocked");
    expect(db.setBankAccountTrust).toHaveBeenCalledWith(
      "vendor-1",
      expect.anything(),
      expect.anything(),
      "suspicious",
    );
  });

  it("double-submit: a lost single-use claim redirects without re-running side effects", async () => {
    db.findAuditByMagicLinkHash.mockResolvedValue(makeAudit());
    db.consumeMagicLink.mockResolvedValue(false);

    const res = await request(app)
      .post("/verify/action")
      .type("form")
      .send({ token: "abc", action: "approve" });

    expect(res.status).toBe(303);
    expect(res.headers.location).toBe("/verify?token=abc");
    expect(fortnox.setInvoiceStatus).not.toHaveBeenCalled();
    expect(db.updateInvoiceAuditStatus).not.toHaveBeenCalled();
  });

  it("rejects an unknown action with 400 before claiming the link", async () => {
    db.findAuditByMagicLinkHash.mockResolvedValue(makeAudit());

    const res = await request(app)
      .post("/verify/action")
      .type("form")
      .send({ token: "abc", action: "frobnicate" });

    expect(res.status).toBe(400);
    expect(db.consumeMagicLink).not.toHaveBeenCalled();
  });
});
