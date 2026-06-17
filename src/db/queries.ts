import { supabase, UNIQUE_VIOLATION } from "./client";
import { logger } from "../lib/logger";
import { assignTier } from "../services/fortnox/tier";
import type {
  TenantRow,
  PlatformIntegrationRow,
  VendorRow,
  VendorBankAccountRow,
  VendorPdfFingerprintRow,
  InvoiceAuditRow,
  AuditStatus,
  BankAccountType,
  TrustLevel,
  SubscriptionTier,
  SubscriptionStatus,
  FortnoxSyncJobRow,
  FortnoxInvoiceAnalysisStatus,
  RiskFactor,
} from "../types";

// ─── tenants ──────────────────────────────────────────────────────────────────
export async function findTenantByOrgNumber(
  orgNumber: string,
): Promise<TenantRow | null> {
  const { data, error } = await supabase
    .from("tenants")
    .select("*")
    .eq("org_number", orgNumber)
    .maybeSingle();
  if (error) throw error;
  return (data as TenantRow | null) ?? null;
}

export async function findTenantById(id: string): Promise<TenantRow | null> {
  const { data, error } = await supabase
    .from("tenants")
    .select("*")
    .eq("id", id)
    .maybeSingle();
  if (error) throw error;
  return (data as TenantRow | null) ?? null;
}

// ─── platform_integrations ─────────────────────────────────────────────────────
export async function findIntegration(
  tenantId: string,
  platform: string,
): Promise<PlatformIntegrationRow | null> {
  const { data, error } = await supabase
    .from("platform_integrations")
    .select("*")
    .eq("tenant_id", tenantId)
    .eq("platform", platform)
    .maybeSingle();
  if (error) throw error;
  return (data as PlatformIntegrationRow | null) ?? null;
}

export interface IntegrationTokens {
  accessToken: string;
  refreshToken: string;
  tokenExpiresAt: string;
}

// Creates or updates a tenant's integration row at OAuth connect time. Upsert on
// (tenant_id, platform) so re-connecting refreshes the stored tokens in place.
export async function upsertIntegrationTokens(
  tenantId: string,
  platform: string,
  tokens: IntegrationTokens,
): Promise<void> {
  const { error } = await supabase.from("platform_integrations").upsert(
    {
      tenant_id: tenantId,
      platform,
      access_token: tokens.accessToken,
      refresh_token: tokens.refreshToken,
      token_expires_at: tokens.tokenExpiresAt,
    },
    { onConflict: "tenant_id,platform" },
  );
  if (error) throw error;
}

// Persists rotated OAuth tokens after a refresh. Not append-only — tokens are
// mutable credentials, not audit data (CLAUDE.md §8 covers the immutable tables).
export async function updateIntegrationTokens(
  tenantId: string,
  platform: string,
  tokens: IntegrationTokens,
): Promise<void> {
  const { error } = await supabase
    .from("platform_integrations")
    .update({
      access_token: tokens.accessToken,
      refresh_token: tokens.refreshToken,
      token_expires_at: tokens.tokenExpiresAt,
    })
    .eq("tenant_id", tenantId)
    .eq("platform", platform);
  if (error) throw error;
}

export interface FortnoxTokenLock {
  /** Whether an integration row exists for this (tenant, platform). */
  found: boolean;
  /** Whether THIS caller now holds the refresh lease. */
  acquired: boolean;
  accessToken: string | null;
  refreshToken: string | null;
  tokenExpiresAt: string | null;
}

// Atomically claims the token-refresh lease for one tenant's integration via the
// acquire_fortnox_token_lock RPC (SELECT ... FOR UPDATE inside a single
// transaction). Only one concurrent caller wins `acquired: true`; the holder MUST
// call releaseFortnoxTokenLock afterwards (the lease also auto-expires server-side
// as a deadlock backstop). See migration 20260615003922_fortnox_token_lock.
export async function acquireFortnoxTokenLock(
  tenantId: string,
  platform: string,
  leaseSeconds: number,
): Promise<FortnoxTokenLock> {
  const { data, error } = await supabase.rpc("acquire_fortnox_token_lock", {
    p_tenant_id: tenantId,
    p_platform: platform,
    p_lease_seconds: leaseSeconds,
  });
  if (error) throw error;
  const row = (
    data as
      | {
          found: boolean;
          acquired: boolean;
          access_token: string | null;
          refresh_token: string | null;
          token_expires_at: string | null;
        }[]
      | null
  )?.[0];
  if (!row)
    return {
      found: false,
      acquired: false,
      accessToken: null,
      refreshToken: null,
      tokenExpiresAt: null,
    };
  return {
    found: row.found,
    acquired: row.acquired,
    accessToken: row.access_token,
    refreshToken: row.refresh_token,
    tokenExpiresAt: row.token_expires_at,
  };
}

// Releases the refresh lease. Called from the client's finally block, so it must
// not throw the lease-release error over a real refresh error — the caller wraps
// it. Idempotent server-side.
export async function releaseFortnoxTokenLock(
  tenantId: string,
  platform: string,
): Promise<void> {
  const { error } = await supabase.rpc("release_fortnox_token_lock", {
    p_tenant_id: tenantId,
    p_platform: platform,
  });
  if (error) throw error;
}

export interface SubscriptionScanResult {
  detectedVendorCount: number;
  assignedTier: SubscriptionTier;
  trialEndsAt: string;
}

// Persists the historical-scan outcome: detected unique-vendor count, assigned
// pricing tier, and the (re)anchored 14-day trial end.
export async function updateSubscriptionScan(
  tenantId: string,
  platform: string,
  scan: SubscriptionScanResult,
): Promise<void> {
  const { error } = await supabase
    .from("platform_integrations")
    .update({
      detected_vendor_count: scan.detectedVendorCount,
      assigned_tier: scan.assignedTier,
      trial_ends_at: scan.trialEndsAt,
    })
    .eq("tenant_id", tenantId)
    .eq("platform", platform);
  if (error) throw error;
}

// Integrations whose historical scan hasn't completed (no tier assigned) and
// still have retry budget — a background job re-runs the scan for these.
export async function getPendingHistoricalScans(): Promise<string[]> {
  const { data, error } = await supabase
    .from("platform_integrations")
    .select("tenant_id")
    .is("assigned_tier", null)
    .eq("subscription_status", "trial")
    .lt("scan_retry_count", 3);
  if (error) throw error;
  return ((data as { tenant_id: string }[] | null) ?? []).map(
    (row) => row.tenant_id,
  );
}

// Bumps the retry counter after a failed/incomplete scan so a flaky integration
// eventually stops being retried (the cap is enforced in getPendingHistoricalScans).
export async function incrementScanRetry(tenantId: string): Promise<void> {
  const { data: existing, error: selectError } = await supabase
    .from("platform_integrations")
    .select("id, scan_retry_count")
    .eq("tenant_id", tenantId)
    .maybeSingle();
  if (selectError) throw selectError;
  if (!existing) return;

  const { error } = await supabase
    .from("platform_integrations")
    .update({
      scan_retry_count:
        (existing as { scan_retry_count: number }).scan_retry_count + 1,
    })
    .eq("id", (existing as { id: string }).id);
  if (error) throw error;
}

// Bumps detected_vendor_count by one (a genuinely-new supplier appeared on a
// live invoice) and re-evaluates assigned_tier. Read-then-write, like
// incrementScanRetry — concurrent new-vendor webhooks for the same tenant can
// race and under-count, which is acceptable for a trial-window estimate.
// Deliberately NOT updateSubscriptionScan, which would re-anchor trial_ends_at.
export async function bumpDetectedVendorCount(
  tenantId: string,
  platform: string,
): Promise<void> {
  const { data: existing, error: selectError } = await supabase
    .from("platform_integrations")
    .select("id, detected_vendor_count")
    .eq("tenant_id", tenantId)
    .eq("platform", platform)
    .maybeSingle();
  if (selectError) throw selectError;
  if (!existing) return;

  const nextCount =
    (existing as { detected_vendor_count: number }).detected_vendor_count + 1;

  const { error } = await supabase
    .from("platform_integrations")
    .update({
      detected_vendor_count: nextCount,
      assigned_tier: assignTier(nextCount),
    })
    .eq("id", (existing as { id: string }).id);
  if (error) throw error;
}

// ─── subscription lifecycle sweeps (cross-tenant maintenance) ───────────────────
// Both are single bulk UPDATEs whose WHERE clause is the guard, so they are
// race-free (no read-then-write). They return the tenant_ids of the rows moved
// (so the caller can notify each tenant's admin); the count is the array length.

// trial → grace: trials whose 14-day window has ended but are still inside the
// 2-day grace period (days 15-16).
export async function graceExpiredTrials(
  gracePeriodMs: number,
): Promise<string[]> {
  const now = Date.now();
  const graceFloor = new Date(now - gracePeriodMs).toISOString();
  const nowIso = new Date(now).toISOString();

  const { data, error } = await supabase
    .from("platform_integrations")
    .update({ subscription_status: "grace" })
    .eq("subscription_status", "trial")
    .lte("trial_ends_at", nowIso)
    .gt("trial_ends_at", graceFloor)
    .select("tenant_id");
  if (error) throw error;
  return (
    (data as { tenant_id: string }[] | null)?.map((r) => r.tenant_id) ?? []
  );
}

// trial/grace → paused: integrations past the grace window (day 17+).
// `subscribed` is excluded by the status filter and never auto-paused.
export async function pauseExpiredIntegrations(
  gracePeriodMs: number,
): Promise<string[]> {
  const graceFloor = new Date(Date.now() - gracePeriodMs).toISOString();

  const { data, error } = await supabase
    .from("platform_integrations")
    .update({ subscription_status: "paused" })
    .in("subscription_status", ["trial", "grace"])
    .lte("trial_ends_at", graceFloor)
    .select("tenant_id");
  if (error) throw error;
  return (
    (data as { tenant_id: string }[] | null)?.map((r) => r.tenant_id) ?? []
  );
}

// Admin phone numbers for a set of tenants, for lifecycle notifications.
export async function getAdminPhonesForTenants(
  tenantIds: string[],
): Promise<{ id: string; admin_phone: string }[]> {
  if (tenantIds.length === 0) return [];
  const { data, error } = await supabase
    .from("tenants")
    .select("id, admin_phone")
    .in("id", tenantIds);
  if (error) throw error;
  return (data as { id: string; admin_phone: string }[] | null) ?? [];
}

// Sets a tenant's subscription status (e.g. → 'subscribed' on activation, which
// resumes processing since the webhook only blocks 'paused'). Returns the number
// of rows updated so the caller can distinguish a missing integration (0).
export async function setSubscriptionStatus(
  tenantId: string,
  platform: string,
  status: SubscriptionStatus,
): Promise<number> {
  const { data, error } = await supabase
    .from("platform_integrations")
    .update({ subscription_status: status })
    .eq("tenant_id", tenantId)
    .eq("platform", platform)
    .select("id");
  if (error) throw error;
  return (data as { id: string }[] | null)?.length ?? 0;
}

// Stripe checkout completed: mark the tenant 'subscribed' and store the Stripe
// subscription/customer ids so later Stripe events can be resolved back to this
// integration. current_period_end is only written when known (the checkout
// payload doesn't carry it; the first invoice.paid fills it otherwise).
// Returns rows updated (0 = no matching integration).
export async function linkStripeSubscription(
  tenantId: string,
  platform: string,
  stripe: {
    subscriptionId: string | null;
    customerId: string | null;
    currentPeriodEnd?: string | null;
  },
): Promise<number> {
  const patch: Record<string, unknown> = {
    subscription_status: "subscribed",
    stripe_subscription_id: stripe.subscriptionId,
    stripe_customer_id: stripe.customerId,
  };
  if (stripe.currentPeriodEnd)
    patch.current_period_end = stripe.currentPeriodEnd;
  const { data, error } = await supabase
    .from("platform_integrations")
    .update(patch)
    .eq("tenant_id", tenantId)
    .eq("platform", platform)
    .select("id");
  if (error) throw error;
  return (data as { id: string }[] | null)?.length ?? 0;
}

// Updates billing state on the integration matched by a Stripe reference —
// preferring the subscription id, falling back to the customer id (some events
// arrive without a subscription reference). Both columns are unique, so at most
// one row matches. Used by invoice.paid (→ subscribed + current_period_end) and
// subscription.deleted / invoice.payment_failed (→ paused). Returns rows updated.
export async function updateBillingByStripeRef(
  ref: { subscriptionId: string | null; customerId: string | null },
  update: { status?: SubscriptionStatus; currentPeriodEnd?: string | null },
): Promise<number> {
  const patch: Record<string, unknown> = {};
  if (update.status) patch.subscription_status = update.status;
  if (update.currentPeriodEnd)
    patch.current_period_end = update.currentPeriodEnd;
  if (Object.keys(patch).length === 0) return 0;

  let query = supabase.from("platform_integrations").update(patch);
  if (ref.subscriptionId) {
    query = query.eq("stripe_subscription_id", ref.subscriptionId);
  } else if (ref.customerId) {
    query = query.eq("stripe_customer_id", ref.customerId);
  } else {
    return 0;
  }
  const { data, error } = await query.select("id");
  if (error) throw error;
  return (data as { id: string }[] | null)?.length ?? 0;
}

// ─── background sync engine ─────────────────────────────────────────────────────
// Integrations eligible for the continuous poll: not paused. Returns tenant ids.
export async function listActiveScanTenants(): Promise<string[]> {
  const { data, error } = await supabase
    .from("platform_integrations")
    .select("tenant_id")
    .eq("platform", "fortnox")
    .in("subscription_status", ["trial", "grace", "subscribed"]);
  if (error) throw error;
  return ((data as { tenant_id: string }[] | null) ?? []).map(
    (row) => row.tenant_id,
  );
}

// Enqueues a historical-sync job. The partial unique index
// (tenant_id WHERE status IN pending/processing) makes this idempotent: a second
// enqueue while one is active loses the insert and returns null.
export async function enqueueSyncJob(
  tenantId: string,
): Promise<FortnoxSyncJobRow | null> {
  const { data, error } = await supabase
    .from("fortnox_sync_jobs")
    .insert({ tenant_id: tenantId, status: "pending" })
    .select()
    .single();
  if (error) {
    if (error.code === UNIQUE_VIOLATION) return null;
    throw error;
  }
  return data as FortnoxSyncJobRow;
}

export async function markSyncJobProcessing(jobId: string): Promise<void> {
  const now = new Date().toISOString();
  const { error } = await supabase
    .from("fortnox_sync_jobs")
    .update({ status: "processing", started_at: now, updated_at: now })
    .eq("id", jobId);
  if (error) throw error;
}

// Checkpoints progress after each page so a restart resumes instead of restarting.
export async function updateSyncJobProgress(
  jobId: string,
  progress: { currentPage: number; totalPages?: number | null },
): Promise<void> {
  const patch: Record<string, unknown> = {
    current_page: progress.currentPage,
    updated_at: new Date().toISOString(),
  };
  if (progress.totalPages !== undefined)
    patch.total_pages = progress.totalPages;
  const { error } = await supabase
    .from("fortnox_sync_jobs")
    .update(patch)
    .eq("id", jobId);
  if (error) throw error;
}

export async function markSyncJobCompleted(jobId: string): Promise<void> {
  const { error } = await supabase
    .from("fortnox_sync_jobs")
    .update({ status: "completed", updated_at: new Date().toISOString() })
    .eq("id", jobId);
  if (error) throw error;
}

export async function markSyncJobFailed(
  jobId: string,
  message: string,
): Promise<void> {
  const { error } = await supabase
    .from("fortnox_sync_jobs")
    .update({
      status: "failed",
      error_message: message.slice(0, 2000),
      updated_at: new Date().toISOString(),
    })
    .eq("id", jobId);
  if (error) throw error;
}

// Resumable work for the cron safety-net: pending jobs, plus processing jobs whose
// last checkpoint is older than the stale cutoff (the worker likely died).
export async function getResumableSyncJobs(
  stuckBeforeIso: string,
): Promise<FortnoxSyncJobRow[]> {
  const { data, error } = await supabase
    .from("fortnox_sync_jobs")
    .select("*")
    .or(
      `status.eq.pending,and(status.eq.processing,updated_at.lt.${stuckBeforeIso})`,
    );
  if (error) throw error;
  return (data as FortnoxSyncJobRow[] | null) ?? [];
}

// Upserts the per-invoice sync ledger row, comparing invoice_hash to report
// whether this is a new invoice (`created`) or a content change (`changed`) — the
// signal that gates (re)analysis. An insert race resolves to "already known".
export async function upsertFortnoxInvoice(input: {
  tenantId: string;
  givenNumber: string;
  invoiceHash: string;
  fortnoxUpdatedAt?: string | null;
}): Promise<{ created: boolean; changed: boolean }> {
  const { data: existing, error: selectError } = await supabase
    .from("fortnox_invoices")
    .select("id, invoice_hash")
    .eq("tenant_id", input.tenantId)
    .eq("fortnox_given_number", input.givenNumber)
    .maybeSingle();
  if (selectError) throw selectError;

  if (!existing) {
    const { error } = await supabase.from("fortnox_invoices").insert({
      tenant_id: input.tenantId,
      fortnox_given_number: input.givenNumber,
      invoice_hash: input.invoiceHash,
      fortnox_updated_at: input.fortnoxUpdatedAt ?? null,
    });
    if (error) {
      if (error.code === UNIQUE_VIOLATION)
        return { created: false, changed: false };
      throw error;
    }
    return { created: true, changed: false };
  }

  const changed =
    (existing as { invoice_hash: string }).invoice_hash !== input.invoiceHash;
  if (changed) {
    const { error } = await supabase
      .from("fortnox_invoices")
      .update({
        invoice_hash: input.invoiceHash,
        fortnox_updated_at: input.fortnoxUpdatedAt ?? null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", (existing as { id: string }).id);
    if (error) throw error;
  }
  return { created: false, changed };
}

export async function setInvoiceAnalysisStatus(
  tenantId: string,
  givenNumber: string,
  status: FortnoxInvoiceAnalysisStatus,
): Promise<void> {
  const { error } = await supabase
    .from("fortnox_invoices")
    .update({ analysis_status: status, updated_at: new Date().toISOString() })
    .eq("tenant_id", tenantId)
    .eq("fortnox_given_number", givenNumber);
  if (error) throw error;
}

// Poll watermark: the newest Fortnox last-modified we've recorded for a tenant,
// so the continuous poll only re-fetches genuinely newer invoices.
export async function getSyncWatermark(
  tenantId: string,
): Promise<string | null> {
  const { data, error } = await supabase
    .from("fortnox_invoices")
    .select("fortnox_updated_at")
    .eq("tenant_id", tenantId)
    .not("fortnox_updated_at", "is", null)
    .order("fortnox_updated_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return (
    (data as { fortnox_updated_at: string | null } | null)
      ?.fortnox_updated_at ?? null
  );
}

// ─── vendors (append-only) ─────────────────────────────────────────────────────
export async function findVendor(
  tenantId: string,
  externalVendorId: string,
): Promise<VendorRow | null> {
  const { data, error } = await supabase
    .from("vendors")
    .select("*")
    .eq("tenant_id", tenantId)
    .eq("external_vendor_id", externalVendorId)
    .maybeSingle();
  if (error) throw error;
  return (data as VendorRow | null) ?? null;
}

export interface UpsertVendorInput {
  tenantId: string;
  externalVendorId: string;
  name: string;
  orgNumber?: string;
}

/**
 * Returns the existing vendor or inserts a new one (never deletes). `created`
 * signals whether a brand-new vendor row was inserted (used to bump the tenant's
 * detected vendor count exactly once per genuinely-new supplier).
 */
export async function upsertVendor(
  input: UpsertVendorInput,
): Promise<{ vendor: VendorRow; created: boolean }> {
  const existing = await findVendor(input.tenantId, input.externalVendorId);
  if (existing) return { vendor: existing, created: false };

  const { data, error } = await supabase
    .from("vendors")
    .insert({
      tenant_id: input.tenantId,
      external_vendor_id: input.externalVendorId,
      name: input.name,
      org_number: input.orgNumber ?? null,
    })
    .select()
    .single();

  if (error) {
    // Lost an insert race — the row now exists, re-read it (not newly created).
    if (error.code === UNIQUE_VIOLATION) {
      const raced = await findVendor(input.tenantId, input.externalVendorId);
      if (raced) return { vendor: raced, created: false };
    }
    throw error;
  }
  return { vendor: data as VendorRow, created: true };
}

// ─── vendor_bank_accounts (append-only) ────────────────────────────────────────
export async function listBankAccounts(
  tenantId: string,
  vendorId: string,
): Promise<VendorBankAccountRow[]> {
  const { data, error } = await supabase
    .from("vendor_bank_accounts")
    .select("*")
    .eq("tenant_id", tenantId)
    .eq("vendor_id", vendorId);
  if (error) throw error;
  return (data as VendorBankAccountRow[] | null) ?? [];
}

export interface RecordBankAccountInput {
  tenantId: string;
  vendorId: string;
  accountType: BankAccountType;
  accountNumber: string;
  trustLevel?: TrustLevel;
}

/** Inserts a newly-seen account, or bumps use_count/last_seen on a known one. */
export async function recordBankAccount(
  input: RecordBankAccountInput,
): Promise<void> {
  const { data: existing, error: selectError } = await supabase
    .from("vendor_bank_accounts")
    .select("id, use_count")
    .eq("vendor_id", input.vendorId)
    .eq("account_type", input.accountType)
    .eq("account_number", input.accountNumber)
    .maybeSingle();
  if (selectError) throw selectError;

  if (existing) {
    const { error } = await supabase
      .from("vendor_bank_accounts")
      .update({
        use_count: (existing as { use_count: number }).use_count + 1,
        last_seen_at: new Date().toISOString(),
      })
      .eq("id", (existing as { id: string }).id);
    if (error) throw error;
    return;
  }

  const { error } = await supabase.from("vendor_bank_accounts").insert({
    tenant_id: input.tenantId,
    vendor_id: input.vendorId,
    account_type: input.accountType,
    account_number: input.accountNumber,
    trust_level: input.trustLevel ?? "trusted",
  });
  if (error && error.code !== UNIQUE_VIOLATION) throw error;
}

export async function setBankAccountTrust(
  vendorId: string,
  accountType: string,
  accountNumber: string,
  trustLevel: TrustLevel,
): Promise<void> {
  const { error } = await supabase
    .from("vendor_bank_accounts")
    .update({ trust_level: trustLevel })
    .eq("vendor_id", vendorId)
    .eq("account_type", accountType)
    .eq("account_number", accountNumber);
  if (error) throw error;
}

// ─── vendor_pdf_fingerprints ───────────────────────────────────────────────────
export async function listPdfFingerprints(
  tenantId: string,
  vendorId: string,
): Promise<VendorPdfFingerprintRow[]> {
  const { data, error } = await supabase
    .from("vendor_pdf_fingerprints")
    .select("*")
    .eq("tenant_id", tenantId)
    .eq("vendor_id", vendorId);
  if (error) throw error;
  return (data as VendorPdfFingerprintRow[] | null) ?? [];
}

export interface RecordPdfFingerprintInput {
  tenantId: string;
  vendorId: string;
  creator?: string;
  producer?: string;
  layoutHash?: string;
}

export async function recordPdfFingerprint(
  input: RecordPdfFingerprintInput,
): Promise<void> {
  const creator = input.creator ?? null;
  const producer = input.producer ?? null;
  const layoutHash = input.layoutHash ?? null;
  if (creator === null && producer === null && layoutHash === null) return;

  const { data: existing, error: selectError } = await supabase
    .from("vendor_pdf_fingerprints")
    .select("id, use_count")
    .eq("vendor_id", input.vendorId)
    .eq("creator", creator)
    .eq("producer", producer)
    .maybeSingle();
  if (selectError) throw selectError;

  if (existing) {
    const { error } = await supabase
      .from("vendor_pdf_fingerprints")
      .update({
        // Backfill the hash on rows first seen before layout fingerprinting,
        // but never clobber a known hash when this run had no PDF text.
        ...(layoutHash !== null ? { layout_hash: layoutHash } : {}),
        use_count: (existing as { use_count: number }).use_count + 1,
        last_seen_at: new Date().toISOString(),
      })
      .eq("id", (existing as { id: string }).id);
    if (error) throw error;
    return;
  }

  const { error } = await supabase.from("vendor_pdf_fingerprints").insert({
    tenant_id: input.tenantId,
    vendor_id: input.vendorId,
    creator,
    producer,
    layout_hash: layoutHash,
  });
  if (error && error.code !== UNIQUE_VIOLATION) throw error;
}

export interface LayoutHashMatch {
  /** A prior invoice with this layout was BLOCKED — template re-use after a block. */
  blockedBefore: boolean;
  /** This layout already appears on an invoice from a different vendor (same tenant). */
  reusedByOtherVendor: boolean;
}

/**
 * Template-abuse lookup against the invoice-level audit trail. Organised fraud
 * reuses the same invoice template under fresh company names — the `layout_hash`
 * collides even when vendor name, amounts and metadata change.
 *
 * Reads `invoice_audits` directly (the layout hash now lives on each audit row),
 * which gives invoice-level precision: a BLOCKED status is attached to the exact
 * invoice that carried the layout, not inferred via the vendor.
 *
 * The current invoice's audit is inserted AFTER analysis, so it never matches
 * itself here.
 */
export async function findLayoutHashHistory(
  tenantId: string,
  layoutHash: string,
  currentVendorId: string,
): Promise<LayoutHashMatch> {
  const { data, error } = await supabase
    .from("invoice_audits")
    .select("vendor_id, status")
    .eq("tenant_id", tenantId)
    .eq("layout_hash", layoutHash);
  if (error) throw error;

  const rows =
    (data as { vendor_id: string | null; status: string }[] | null) ?? [];

  return {
    // Status is stored lowercase per the invoice_audits CHECK constraint.
    blockedBefore: rows.some((row) => row.status === "blocked"),
    reusedByOtherVendor: rows.some((row) => row.vendor_id !== currentVendorId),
  };
}

// ─── invoice_audits (append-only) ──────────────────────────────────────────────
export async function historicalAverageAmount(
  tenantId: string,
  vendorId: string,
): Promise<number | null> {
  const { data, error } = await supabase
    .from("invoice_audits")
    .select("amount")
    .eq("tenant_id", tenantId)
    .eq("vendor_id", vendorId)
    .not("amount", "is", null);
  if (error) throw error;

  const amounts = ((data as { amount: number | string }[] | null) ?? [])
    .map((row) => Number(row.amount))
    .filter((value) => Number.isFinite(value));
  if (amounts.length === 0) return null;
  return amounts.reduce((sum, value) => sum + value, 0) / amounts.length;
}

export async function findInvoiceAudit(
  tenantId: string,
  externalInvoiceId: string,
): Promise<InvoiceAuditRow | null> {
  const { data, error } = await supabase
    .from("invoice_audits")
    .select("*")
    .eq("tenant_id", tenantId)
    .eq("external_invoice_id", externalInvoiceId)
    .maybeSingle();
  if (error) throw error;
  return (data as InvoiceAuditRow | null) ?? null;
}

export interface InsertInvoiceAuditInput {
  tenantId: string;
  vendorId: string | null;
  externalInvoiceId: string;
  riskLevel: InvoiceAuditRow["risk_level"];
  aiRiskScore: number | null;
  aiReasoning: string | null;
  amount: number | null;
  currency: string | null;
  layoutHash: string | null;
  rawPayload: unknown;
  riskFactors: RiskFactor[];
}

// Recent invoices from the same vendor (within a time window), excluding this
// invoice's own audit row — feeds the deterministic duplicate check. Amount is
// coerced to a number (PostgREST may surface NUMERIC as a string).
export async function findRecentInvoicesForVendor(
  tenantId: string,
  vendorId: string,
  sinceIso: string,
  excludeExternalId: string,
): Promise<{ external_invoice_id: string; amount: number | null }[]> {
  const { data, error } = await supabase
    .from("invoice_audits")
    .select("external_invoice_id, amount")
    .eq("tenant_id", tenantId)
    .eq("vendor_id", vendorId)
    .gte("created_at", sinceIso)
    .neq("external_invoice_id", excludeExternalId);
  if (error) throw error;
  return (
    (data as
      | { external_invoice_id: string; amount: number | string | null }[]
      | null) ?? []
  ).map((row) => ({
    external_invoice_id: row.external_invoice_id,
    amount: row.amount === null ? null : Number(row.amount),
  }));
}

/**
 * Inserts the audit. The UNIQUE (tenant_id, external_invoice_id) constraint is
 * the race-safe idempotency backstop: a concurrent duplicate loses here and is
 * reported via `duplicate: true` so the caller can skip all side effects.
 */
export async function insertInvoiceAudit(
  input: InsertInvoiceAuditInput,
): Promise<{ audit: InvoiceAuditRow | null; duplicate: boolean }> {
  const { data, error } = await supabase
    .from("invoice_audits")
    .insert({
      tenant_id: input.tenantId,
      vendor_id: input.vendorId,
      external_invoice_id: input.externalInvoiceId,
      risk_level: input.riskLevel,
      ai_risk_score: input.aiRiskScore,
      ai_reasoning: input.aiReasoning,
      amount: input.amount,
      currency: input.currency,
      layout_hash: input.layoutHash,
      raw_payload: input.rawPayload,
      risk_factors: input.riskFactors,
    })
    .select()
    .single();

  if (error) {
    if (error.code === UNIQUE_VIOLATION) {
      logger.info(
        {
          tenantId: input.tenantId,
          externalInvoiceId: input.externalInvoiceId,
        },
        "Duplicate invoice audit blocked by unique constraint",
      );
      return { audit: null, duplicate: true };
    }
    throw error;
  }
  return { audit: data as InvoiceAuditRow, duplicate: false };
}

export async function updateInvoiceAuditStatus(
  id: string,
  status: AuditStatus,
): Promise<void> {
  const { error } = await supabase
    .from("invoice_audits")
    .update({ status })
    .eq("id", id);
  if (error) throw error;
}

// Re-analysis of a changed invoice: overwrite the existing audit's risk fields in
// place (UPDATE, never DELETE — preserves the append-only invariant). Keyed by the
// idempotency pair so it targets the one audit row per invoice. The pending/
// approved/blocked workflow `status` is intentionally left untouched.
export async function updateInvoiceAuditAnalysis(
  tenantId: string,
  externalInvoiceId: string,
  fields: {
    riskLevel: InvoiceAuditRow["risk_level"];
    aiRiskScore: number | null;
    aiReasoning: string | null;
    amount: number | null;
    currency: string | null;
    layoutHash: string | null;
    rawPayload: unknown;
    riskFactors: RiskFactor[];
  },
): Promise<void> {
  const { error } = await supabase
    .from("invoice_audits")
    .update({
      risk_level: fields.riskLevel,
      ai_risk_score: fields.aiRiskScore,
      ai_reasoning: fields.aiReasoning,
      amount: fields.amount,
      currency: fields.currency,
      layout_hash: fields.layoutHash,
      raw_payload: fields.rawPayload,
      risk_factors: fields.riskFactors,
    })
    .eq("tenant_id", tenantId)
    .eq("external_invoice_id", externalInvoiceId);
  if (error) throw error;
}

// ─── magic links (stored on invoice_audits) ────────────────────────────────────
export async function setMagicLink(
  auditId: string,
  tokenHash: string,
  expiresAt: Date,
): Promise<void> {
  const { error } = await supabase
    .from("invoice_audits")
    .update({
      magic_link_token: tokenHash,
      magic_link_expires_at: expiresAt.toISOString(),
      magic_link_used_at: null,
    })
    .eq("id", auditId);
  if (error) throw error;
}

export async function findAuditByMagicLinkHash(
  tokenHash: string,
): Promise<InvoiceAuditRow | null> {
  const { data, error } = await supabase
    .from("invoice_audits")
    .select("*")
    .eq("magic_link_token", tokenHash)
    .maybeSingle();
  if (error) throw error;
  return (data as InvoiceAuditRow | null) ?? null;
}

/** Atomically claims the single-use token; returns false if already consumed. */
export async function consumeMagicLink(auditId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from("invoice_audits")
    .update({ magic_link_used_at: new Date().toISOString() })
    .eq("id", auditId)
    .is("magic_link_used_at", null)
    .select("id");
  if (error) throw error;
  return ((data as unknown[] | null) ?? []).length > 0;
}

/** Marks an audit's side effects (lock/comment/token/SMS) as fully applied. */
export async function markSideEffectsApplied(auditId: string): Promise<void> {
  const { error } = await supabase
    .from("invoice_audits")
    .update({ side_effects_applied_at: new Date().toISOString() })
    .eq("id", auditId);
  if (error) throw error;
}
