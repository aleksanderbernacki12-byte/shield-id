import type { SubscriptionTier } from "../../types";

// Pricing tiers are by unique-vendor count, not invoice volume:
// core ≤30, professional ≤150, enterprise beyond.
// Leaf module (no imports from queries.ts) so DB helpers can use it without an
// import cycle (historical.ts → queries.ts → tier.ts).
export function assignTier(vendorCount: number): SubscriptionTier {
  if (vendorCount <= 30) return "core";
  if (vendorCount <= 150) return "professional";
  return "enterprise";
}
