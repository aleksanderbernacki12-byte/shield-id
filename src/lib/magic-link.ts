import { createHmac, randomBytes } from "node:crypto";
import { config } from "./config";

const TTL_MS = 48 * 60 * 60 * 1000; // 48 hours (CLAUDE.md §8)

export interface GeneratedMagicLink {
  /** Raw token — sent to the admin, never stored. */
  token: string;
  /** HMAC of the token — what we persist and look up by. */
  tokenHash: string;
  expiresAt: Date;
}

/** HMAC the token with MAGIC_LINK_SECRET so a DB leak can't reconstruct live links. */
export function hashToken(token: string): string {
  return createHmac("sha256", config.magicLinkSecret)
    .update(token)
    .digest("hex");
}

export function generateMagicLink(): GeneratedMagicLink {
  const token = randomBytes(32).toString("hex");
  return {
    token,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + TTL_MS),
  };
}

export function isExpired(expiresAt: string | null): boolean {
  if (!expiresAt) return true;
  return new Date(expiresAt).getTime() < Date.now();
}

export function buildMagicLinkUrl(token: string): string {
  return `${config.baseUrl}/verify?token=${encodeURIComponent(token)}`;
}
