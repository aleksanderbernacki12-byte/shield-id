// ─── Risk model ──────────────────────────────────────────────────────────────
export type RiskLevel = "GREEN" | "YELLOW" | "RED";

export type AuditStatus = "pending" | "approved" | "blocked";

export type BankAccountType = "bankgiro" | "plusgiro" | "iban" | "bankaccount";

export type TrustLevel = "trusted" | "suspicious";

// ─── UniversalInvoice ─────────────────────────────────────────────────────────
// The single standardized shape the core detection engine operates on.
// Platform adapters translate raw payloads into this BEFORE any processing.
export interface UniversalInvoiceVendor {
  externalVendorId: string;
  name: string;
  orgNumber?: string;
}

export interface UniversalInvoiceBankAccount {
  type: BankAccountType;
  number: string;
}

// A single invoice line, normalized from the platform's rows. Supplier-invoice
// rows are accounting rows, so `description` is their free text and quantity/
// unitPrice are frequently absent — both stay optional.
export interface UniversalInvoiceLineItem {
  description: string;
  quantity?: number;
  unitPrice?: number;
}

export interface PdfMetadata {
  creator?: string;
  producer?: string;
  /** SHA-256 of page count + normalized label scaffolding (amounts/dates/numbers stripped) — same-template fingerprint. */
  layoutHash?: string;
}

export interface UniversalInvoice {
  tenantId: string;
  externalInvoiceId: string;
  vendor: UniversalInvoiceVendor;
  bankAccount: UniversalInvoiceBankAccount;
  amount: number;
  currency: string;
  invoiceDate?: string;
  dueDate?: string;
  /** Normalized invoice rows, when the source exposes them. Fuels semantic AI analysis. */
  lineItems?: UniversalInvoiceLineItem[];
  pdfMetadata?: PdfMetadata;
  /** The untranslated platform payload, retained for the audit trail. */
  rawPayload: unknown;
}

// ─── AI assessment ────────────────────────────────────────────────────────────
export interface AiAssessmentInput {
  invoice: UniversalInvoice;
  knownBankAccounts: { type: string; number: string; trustLevel: TrustLevel }[];
  historicalAverageAmount: number | null;
  knownPdfFingerprints: PdfMetadata[];
  /** Template-abuse pre-screen derived from the invoice's layout_hash history. */
  layoutHistory?: {
    /** The same layout was on an invoice an admin BLOCKED — fraudster reusing a flagged template. */
    previouslyBlocked: boolean;
    /** The same layout is registered under a different vendor in this tenant. */
    reusedByOtherVendor: boolean;
  };
}

// The semantic fraud patterns the AI layer reports, as stable machine codes.
export type AiFraudCode =
  | "SEMANTIC_FRAUD_SUSPECTED"
  | "VAGUE_LINE_ITEMS"
  | "LOOKALIKE_BRAND";

export interface AiRiskFactor {
  code: AiFraudCode;
  description: string;
}

export interface AiRiskAssessment {
  riskLevel: RiskLevel;
  /** Structured semantic findings; empty when the invoice looks legitimate. */
  riskFactors?: AiRiskFactor[];
  /**
   * 0.00–1.00 — stored in invoice_audits.ai_risk_score (NUMERIC(4,2)). Optional:
   * the semantic provider omits it and the engine derives a score from riskLevel.
   */
  riskScore?: number;
  reasoning: string;
}

export interface AiProvider {
  assessInvoiceRisk(input: AiAssessmentInput): Promise<AiRiskAssessment>;
}

// ─── Detection ────────────────────────────────────────────────────────────────
export interface RiskSignals {
  vendorIsNew: boolean;
  bankAccountKnown: boolean;
  /** Vendor has known accounts, but this invoice's account is not among them. */
  bankAccountChanged: boolean;
  /** current amount / historical average; null when no history exists. */
  amountRatio: number | null;
  pdfCreatorNew: boolean;
  pdfMatchesFraudTool: boolean;
  /** This invoice's PDF layout_hash was previously tied to a BLOCKED invoice (same tenant). */
  layoutPreviouslyBlocked: boolean;
  /** This layout_hash is registered under a different vendor in the same tenant (and not blocked). */
  layoutReusedByOtherVendor: boolean;
}

// One deterministic rule that fired, with a stable machine code, its severity
// (mapped onto the GREEN/YELLOW/RED vocabulary), and a human description. Persisted
// as the invoice_audits.risk_factors JSONB array.
export interface RiskFactor {
  code: string;
  severity: RiskLevel;
  description: string;
}

export interface DetectionResult {
  riskLevel: RiskLevel;
  aiRiskScore: number;
  reasoning: string;
  signals: RiskSignals;
  riskFactors: RiskFactor[];
}

// ─── External service interfaces ──────────────────────────────────────────────
export interface SmsMessage {
  to: string;
  body: string;
}

export interface SmsProvider {
  sendSms(message: SmsMessage): Promise<void>;
}

export interface FortnoxStatusUpdate {
  tenantId: string;
  externalInvoiceId: string;
  status: string;
}

export interface FortnoxComment {
  tenantId: string;
  externalInvoiceId: string;
  comment: string;
}

export interface FortnoxInvoiceState {
  externalInvoiceId: string;
  status: string;
}

export interface FortnoxClient {
  setInvoiceStatus(update: FortnoxStatusUpdate): Promise<void>;
  addInvoiceComment(comment: FortnoxComment): Promise<void>;
  getInvoice(input: {
    tenantId: string;
    externalInvoiceId: string;
  }): Promise<FortnoxInvoiceState>;
  /** Downloads the binary PDF for a supplier invoice. */
  getInvoicePdf(input: {
    tenantId: string;
    externalInvoiceId: string;
  }): Promise<Buffer>;
  /** Lists the most recent supplier invoices for the historical trial scan. */
  listRecentSupplierInvoices(input: {
    tenantId: string;
    limit: number;
  }): Promise<FortnoxSupplierInvoiceSummary[]>;
  /**
   * One page of supplier invoices for the background sync. `fromDate` bounds the
   * historical backfill; `lastModified` polls only invoices changed since a
   * watermark. Returns the rows plus the total page count from MetaInformation.
   */
  listSupplierInvoicesPage(input: {
    tenantId: string;
    page: number;
    limit: number;
    fromDate?: string;
    lastModified?: string;
  }): Promise<FortnoxSupplierInvoicePage>;
  /** Full single supplier invoice (vs getInvoice which returns only status). */
  getSupplierInvoiceRaw(input: {
    tenantId: string;
    givenNumber: string;
  }): Promise<FortnoxSupplierInvoice>;
}

/** Minimal supplier-invoice shape returned by the Fortnox list endpoint. */
export interface FortnoxSupplierInvoiceSummary {
  givenNumber: string;
  /** External vendor identifier (Fortnox SupplierNumber); unique-vendor key. */
  supplierNumber: string;
  /** Change-detection fields available in the list row (no detail fetch needed). */
  total?: number;
  balance?: number;
  currency?: string;
  dueDate?: string;
  /** Fortnox last-modified timestamp, when the list row exposes one. */
  lastModified?: string;
}

export interface FortnoxSupplierInvoicePage {
  rows: FortnoxSupplierInvoiceSummary[];
  totalPages: number;
}

// ─── Fortnox inbound payloads ─────────────────────────────────────────────────
// A single supplier-invoice row. These are accounting rows: free text lives in
// TransactionInformation. Fields are defensive optionals — Fortnox omits most.
export interface FortnoxSupplierInvoiceRow {
  TransactionInformation?: string;
  Description?: string;
  ItemDescription?: string;
  Quantity?: number;
  Price?: number;
  Total?: number;
}

// Subset of the Fortnox supplier-invoice shape used by the adapter.
export interface FortnoxSupplierInvoice {
  GivenNumber: string;
  SupplierNumber: string;
  SupplierName: string;
  OrganisationNumber?: string;
  Total: number;
  Currency?: string;
  InvoiceDate?: string;
  DueDate?: string;
  BG?: string;
  PG?: string;
  IBAN?: string;
  BankAccount?: string;
  PdfCreator?: string;
  PdfProducer?: string;
  SupplierInvoiceRows?: FortnoxSupplierInvoiceRow[];
}

export interface FortnoxWebhookPayload {
  /** Routes the webhook to a tenant (Fortnox is configured per company). */
  tenantOrgNumber: string;
  supplierInvoice: FortnoxSupplierInvoice;
}

// ─── Database row shapes ──────────────────────────────────────────────────────
export interface TenantRow {
  id: string;
  name: string;
  org_number: string;
  country_code: string;
  admin_phone: string;
  created_at: string;
}

// PLG trial lifecycle: trial → grace (day 15-16) → paused (day 17+); subscribed
// once the customer converts.
export type SubscriptionStatus = "trial" | "grace" | "paused" | "subscribed";
// Pricing tier by unique-vendor count: core ≤30, professional ≤150, else enterprise.
export type SubscriptionTier = "core" | "professional" | "enterprise";

export interface PlatformIntegrationRow {
  id: string;
  tenant_id: string;
  platform: string;
  access_token: string | null;
  refresh_token: string | null;
  token_expires_at: string | null;
  webhook_secret: string | null;
  subscription_status: SubscriptionStatus;
  trial_started_at: string;
  trial_ends_at: string;
  assigned_tier: SubscriptionTier | null;
  detected_vendor_count: number;
  stripe_subscription_id: string | null;
  stripe_customer_id: string | null;
  /** Paid-through timestamp from Stripe (checkout/invoice.paid); null until linked. */
  current_period_end: string | null;
  /** Refresh-lease expiry; while in the future a token rotation is in flight. */
  token_locked_until: string | null;
  created_at: string;
}

export interface VendorRow {
  id: string;
  tenant_id: string;
  external_vendor_id: string;
  name: string;
  org_number: string | null;
  created_at: string;
}

// ─── background sync engine ─────────────────────────────────────────────────────
export type FortnoxSyncJobStatus =
  | "pending"
  | "processing"
  | "completed"
  | "failed";

export interface FortnoxSyncJobRow {
  id: string;
  tenant_id: string;
  status: FortnoxSyncJobStatus;
  current_page: number;
  total_pages: number | null;
  error_message: string | null;
  started_at: string | null;
  updated_at: string;
  created_at: string;
}

export type FortnoxInvoiceAnalysisStatus = "pending" | "clean" | "flagged";

export interface FortnoxInvoiceRow {
  id: string;
  tenant_id: string;
  fortnox_given_number: string;
  fortnox_updated_at: string | null;
  invoice_hash: string;
  analysis_status: FortnoxInvoiceAnalysisStatus;
  created_at: string;
  updated_at: string;
}

export interface VendorBankAccountRow {
  id: string;
  vendor_id: string;
  tenant_id: string;
  account_type: string;
  account_number: string;
  trust_level: TrustLevel;
  use_count: number;
  first_seen_at: string;
  last_seen_at: string;
}

export interface VendorPdfFingerprintRow {
  id: string;
  vendor_id: string;
  tenant_id: string;
  creator: string | null;
  producer: string | null;
  layout_hash: string | null;
  use_count: number;
  first_seen_at: string;
  last_seen_at: string;
}

export interface InvoiceAuditRow {
  id: string;
  tenant_id: string;
  vendor_id: string | null;
  external_invoice_id: string;
  risk_level: RiskLevel;
  ai_risk_score: number | null;
  ai_reasoning: string | null;
  status: AuditStatus;
  magic_link_token: string | null;
  magic_link_expires_at: string | null;
  magic_link_used_at: string | null;
  amount: number | null;
  currency: string | null;
  layout_hash: string | null;
  raw_payload: unknown;
  /** Structured deterministic-rule output; null on rows written before the column. */
  risk_factors: RiskFactor[] | null;
  /** Set once side effects (lock/comment/token/SMS) completed; NULL ⇒ redelivery re-drives them. */
  side_effects_applied_at: string | null;
  created_at: string;
}
