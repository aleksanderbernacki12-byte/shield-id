import { createHmac, timingSafeEqual } from "node:crypto";

// Constant-time compare of a provided hex signature against an expected one.
function timingSafeHexEqual(expected: string, provided: string): boolean {
  const expectedBuffer = Buffer.from(expected);
  const providedBuffer = Buffer.from(provided.trim());
  // timingSafeEqual throws on length mismatch — guard first.
  if (expectedBuffer.length !== providedBuffer.length) return false;
  return timingSafeEqual(expectedBuffer, providedBuffer);
}

// Validates a Fortnox webhook by recomputing the HMAC-SHA256 of the raw payload
// with the shared secret and comparing it (constant-time) to the header value.
// The route reads this from X-Fortnox-Signature (production) or the legacy
// X-Request-Signature header (CLAUDE.md §8).
export function verifyFortnoxSignature(
  payload: string,
  signature: string | undefined,
  clientSecret: string,
): boolean {
  if (!signature || !clientSecret) return false;
  const expected = createHmac("sha256", clientSecret)
    .update(payload, "utf8")
    .digest("hex");
  return timingSafeHexEqual(expected, signature);
}

// Buffer-based variant kept for callers that hold the raw request body.
export function verifyWebhookSignature(
  rawBody: Buffer,
  signature: string | undefined,
  secret: string,
): boolean {
  if (!signature || !secret) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  return timingSafeHexEqual(expected, signature);
}
