import { findInvoiceAudit } from "../db/queries";
import type { InvoiceAuditRow } from "../types";

// Idempotency key is (tenant_id, external_invoice_id). A previously-audited
// invoice returns its cached audit so the AI and external APIs never run twice
// (CLAUDE.md §8). The DB UNIQUE constraint is the race-safe backstop — see
// insertInvoiceAudit() for the concurrent-duplicate path.
export async function findCachedAudit(
  tenantId: string,
  externalInvoiceId: string,
): Promise<InvoiceAuditRow | null> {
  return findInvoiceAudit(tenantId, externalInvoiceId);
}
