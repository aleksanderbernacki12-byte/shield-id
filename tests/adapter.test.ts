import { describe, it, expect } from 'vitest';
import { adaptFortnoxInvoice } from '../src/adapters/fortnox';
import type { FortnoxWebhookPayload } from '../src/types';

function payload(
  overrides: Partial<FortnoxWebhookPayload['supplierInvoice']> = {},
): FortnoxWebhookPayload {
  return {
    tenantOrgNumber: '5566778899',
    supplierInvoice: {
      GivenNumber: 'INV-1',
      SupplierNumber: 'V-1',
      SupplierName: 'Acme AB',
      Total: 1000,
      BG: '123-4567',
      ...overrides,
    },
  };
}

describe('adaptFortnoxInvoice', () => {
  it('maps core fields and the tenant id onto a UniversalInvoice', () => {
    const invoice = adaptFortnoxInvoice(payload(), 'tenant-123');
    expect(invoice.tenantId).toBe('tenant-123');
    expect(invoice.externalInvoiceId).toBe('INV-1');
    expect(invoice.vendor.externalVendorId).toBe('V-1');
    expect(invoice.amount).toBe(1000);
    expect(invoice.currency).toBe('SEK');
  });

  it('normalizes the bank account number (strips spaces/dashes)', () => {
    const invoice = adaptFortnoxInvoice(payload({ BG: '123-4567' }), 't');
    expect(invoice.bankAccount).toEqual({ type: 'bankgiro', number: '1234567' });
  });

  it('prefers Bankgiro over Plusgiro/IBAN when several are present', () => {
    const invoice = adaptFortnoxInvoice(
      payload({ BG: '111', PG: '222', IBAN: 'SE333' }),
      't',
    );
    expect(invoice.bankAccount.type).toBe('bankgiro');
  });

  it('throws when the invoice has no bank account', () => {
    expect(() => adaptFortnoxInvoice(payload({ BG: undefined }), 't')).toThrow();
  });

  it('omits pdfMetadata when neither creator nor producer is present', () => {
    const invoice = adaptFortnoxInvoice(payload(), 't');
    expect(invoice.pdfMetadata).toBeUndefined();
  });

  it('includes pdfMetadata when present', () => {
    const invoice = adaptFortnoxInvoice(payload({ PdfCreator: 'Word' }), 't');
    expect(invoice.pdfMetadata).toEqual({ creator: 'Word', producer: undefined });
  });
});
