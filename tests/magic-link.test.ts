import { describe, it, expect } from 'vitest';
import { generateMagicLink, hashToken, isExpired } from '../src/lib/magic-link';

describe('magic link', () => {
  it('generates a 64-char hex token with a non-matching hash and ~48h expiry', () => {
    const link = generateMagicLink();
    expect(link.token).toMatch(/^[0-9a-f]{64}$/);
    expect(link.tokenHash).not.toBe(link.token);

    const hoursOut = (link.expiresAt.getTime() - Date.now()) / (60 * 60 * 1000);
    expect(hoursOut).toBeGreaterThan(47);
    expect(hoursOut).toBeLessThanOrEqual(48);
  });

  it('hashes deterministically', () => {
    expect(hashToken('abc')).toBe(hashToken('abc'));
    expect(hashToken('abc')).not.toBe(hashToken('abd'));
  });

  it('treats past/expired/null as expired and future as valid', () => {
    expect(isExpired(new Date(Date.now() - 1000).toISOString())).toBe(true);
    expect(isExpired(null)).toBe(true);
    expect(isExpired(new Date(Date.now() + 60_000).toISOString())).toBe(false);
  });
});
