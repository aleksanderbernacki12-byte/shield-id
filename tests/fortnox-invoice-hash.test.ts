/**
 * Change-detection hashes used by the sync ledger. A list-row summary and the
 * full invoice must produce the SAME hash for the same invoice (so a sync then a
 * webhook don't spuriously re-analyze), and any critical-field change must flip it.
 */

import { describe, it, expect } from "vitest";
import {
  hashRawSupplierInvoice,
  hashSupplierInvoiceSummary,
} from "../src/services/fortnox/sync";
import type {
  FortnoxSupplierInvoice,
  FortnoxSupplierInvoiceSummary,
} from "../src/types";

const SUMMARY: FortnoxSupplierInvoiceSummary = {
  givenNumber: "INV-1",
  supplierNumber: "V-1",
  total: 12500,
  currency: "SEK",
  dueDate: "2026-07-01",
  balance: 12500,
  lastModified: "2026-06-15T10:00:00Z",
};

const RAW: FortnoxSupplierInvoice = {
  GivenNumber: "INV-1",
  SupplierNumber: "V-1",
  SupplierName: "Acme AB",
  Total: 12500,
  Currency: "SEK",
  DueDate: "2026-07-01",
  BG: "123-4567",
};

describe("invoice change-detection hash", () => {
  it("is stable across calls", () => {
    expect(hashSupplierInvoiceSummary(SUMMARY)).toBe(
      hashSupplierInvoiceSummary(SUMMARY),
    );
  });

  it("matches between the list summary and the full invoice for the same invoice", () => {
    expect(hashSupplierInvoiceSummary(SUMMARY)).toBe(
      hashRawSupplierInvoice(RAW),
    );
  });

  it("changes when the amount changes", () => {
    expect(hashSupplierInvoiceSummary({ ...SUMMARY, total: 99999 })).not.toBe(
      hashSupplierInvoiceSummary(SUMMARY),
    );
  });

  it("changes when the due date changes", () => {
    expect(
      hashSupplierInvoiceSummary({ ...SUMMARY, dueDate: "2026-08-01" }),
    ).not.toBe(hashSupplierInvoiceSummary(SUMMARY));
  });

  it("ignores fields not in the canonical set (balance, lastModified)", () => {
    expect(
      hashSupplierInvoiceSummary({
        ...SUMMARY,
        balance: 0,
        lastModified: "2026-12-31T00:00:00Z",
      }),
    ).toBe(hashSupplierInvoiceSummary(SUMMARY));
  });
});
