import type {
  FortnoxClient,
  FortnoxComment,
  FortnoxInvoiceState,
  FortnoxStatusUpdate,
  FortnoxSupplierInvoiceSummary,
} from "../../types";
import { logger } from "../../lib/logger";

// In-memory sandbox: records would-be writes instead of calling Fortnox.
// Default path unless USE_REAL_APIS=true (CLAUDE.md §8/§10).
export class MockFortnoxClient implements FortnoxClient {
  private readonly statuses = new Map<string, string>();

  async setInvoiceStatus(update: FortnoxStatusUpdate): Promise<void> {
    this.statuses.set(update.externalInvoiceId, update.status);
    logger.info(
      { externalInvoiceId: update.externalInvoiceId, status: update.status },
      "[mock fortnox] setInvoiceStatus",
    );
  }

  async addInvoiceComment(comment: FortnoxComment): Promise<void> {
    logger.info(
      {
        externalInvoiceId: comment.externalInvoiceId,
        comment: comment.comment,
      },
      "[mock fortnox] addInvoiceComment",
    );
  }

  async getInvoice(input: {
    tenantId: string;
    externalInvoiceId: string;
  }): Promise<FortnoxInvoiceState> {
    return {
      externalInvoiceId: input.externalInvoiceId,
      status: this.statuses.get(input.externalInvoiceId) ?? "unknown",
    };
  }

  async getInvoicePdf(_input: {
    tenantId: string;
    externalInvoiceId: string;
  }): Promise<Buffer> {
    // Empty buffer: extractPdfMetadata will throw, the webhook route catches it
    // and falls back to whatever PdfCreator/PdfProducer was in the JSON payload.
    return Buffer.alloc(0);
  }

  async listRecentSupplierInvoices(_input: {
    tenantId: string;
    limit: number;
  }): Promise<FortnoxSupplierInvoiceSummary[]> {
    // Sandbox: no historical invoices. Tests stub this method directly.
    return [];
  }
}
