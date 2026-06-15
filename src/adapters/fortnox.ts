import type {
  FortnoxSupplierInvoice,
  FortnoxWebhookPayload,
  UniversalInvoice,
  UniversalInvoiceBankAccount,
} from "../types";

/** Strip spaces/dashes so account comparisons are stable across formatting. */
function normalizeAccountNumber(value: string): string {
  return value.replace(/[\s-]/g, "");
}

function resolveBankAccount(
  inv: FortnoxSupplierInvoice,
): UniversalInvoiceBankAccount {
  if (inv.BG)
    return { type: "bankgiro", number: normalizeAccountNumber(inv.BG) };
  if (inv.PG)
    return { type: "plusgiro", number: normalizeAccountNumber(inv.PG) };
  if (inv.IBAN)
    return { type: "iban", number: normalizeAccountNumber(inv.IBAN) };
  if (inv.BankAccount)
    return {
      type: "bankaccount",
      number: normalizeAccountNumber(inv.BankAccount),
    };
  // No payment target means we cannot risk-assess the destination — reject upstream.
  throw new Error(`Fortnox invoice ${inv.GivenNumber} has no bank account`);
}

// Translates a single Fortnox SupplierInvoice object (as returned by the REST API
// or carried inside a webhook payload) into the standardized UniversalInvoice the
// core engine operates on. The engine must never see this raw shape (CLAUDE.md §4).
// `rawPayload` is what gets retained on the audit row — the caller passes the full
// envelope it received (the webhook payload, or the invoice object itself).
export function adaptFortnoxSupplierInvoice(
  inv: FortnoxSupplierInvoice,
  tenantId: string,
  rawPayload: unknown = inv,
): UniversalInvoice {
  const hasPdfMetadata = Boolean(inv.PdfCreator || inv.PdfProducer);

  return {
    tenantId,
    externalInvoiceId: inv.GivenNumber,
    vendor: {
      externalVendorId: inv.SupplierNumber,
      name: inv.SupplierName,
      orgNumber: inv.OrganisationNumber,
    },
    bankAccount: resolveBankAccount(inv),
    amount: inv.Total,
    currency: inv.Currency ?? "SEK",
    invoiceDate: inv.InvoiceDate,
    dueDate: inv.DueDate,
    pdfMetadata: hasPdfMetadata
      ? { creator: inv.PdfCreator, producer: inv.PdfProducer }
      : undefined,
    rawPayload,
  };
}

// Webhook entry point: unwraps the payload and retains the whole envelope on the
// audit row. Delegates the field mapping to adaptFortnoxSupplierInvoice.
export function adaptFortnoxInvoice(
  payload: FortnoxWebhookPayload,
  tenantId: string,
): UniversalInvoice {
  return adaptFortnoxSupplierInvoice(
    payload.supplierInvoice,
    tenantId,
    payload,
  );
}
