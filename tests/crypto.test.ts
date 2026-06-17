import { describe, it, expect } from 'vitest';
import { createHmac } from 'node:crypto';
import { verifyFortnoxSignature, verifyWebhookSignature } from '../src/lib/crypto';

const secret = 'webhook-secret';
const body = Buffer.from('{"event":"invoice.created"}');
const validSignature = createHmac('sha256', secret).update(body).digest('hex');

describe('verifyWebhookSignature', () => {
  it('accepts a correct HMAC-SHA256 signature', () => {
    expect(verifyWebhookSignature(body, validSignature, secret)).toBe(true);
  });

  it('rejects a tampered signature of the same length', () => {
    const tampered = validSignature.slice(0, -1) + (validSignature.endsWith('0') ? '1' : '0');
    expect(verifyWebhookSignature(body, tampered, secret)).toBe(false);
  });

  it('rejects a missing signature', () => {
    expect(verifyWebhookSignature(body, undefined, secret)).toBe(false);
  });

  it('rejects when the signature length differs', () => {
    expect(verifyWebhookSignature(body, 'short', secret)).toBe(false);
  });

  it('rejects when the body has been modified', () => {
    expect(verifyWebhookSignature(Buffer.from('{"event":"x"}'), validSignature, secret)).toBe(false);
  });
});

describe('verifyFortnoxSignature', () => {
  const payload = '{"event":"invoice.created"}';
  const fortnoxSignature = createHmac('sha256', secret).update(payload, 'utf8').digest('hex');

  it('accepts a correct HMAC-SHA256 signature of the raw payload string', () => {
    expect(verifyFortnoxSignature(payload, fortnoxSignature, secret)).toBe(true);
  });

  it('matches the Buffer-based variant for the same payload', () => {
    expect(verifyFortnoxSignature(payload, validSignature, secret)).toBe(true);
  });

  it('rejects a tampered signature of the same length', () => {
    const tampered =
      fortnoxSignature.slice(0, -1) + (fortnoxSignature.endsWith('0') ? '1' : '0');
    expect(verifyFortnoxSignature(payload, tampered, secret)).toBe(false);
  });

  it('rejects a missing signature', () => {
    expect(verifyFortnoxSignature(payload, undefined, secret)).toBe(false);
  });

  it('rejects when the secret is empty', () => {
    expect(verifyFortnoxSignature(payload, fortnoxSignature, '')).toBe(false);
  });

  it('fails closed: an empty secret rejects even a signature forged with an empty key', () => {
    // Without the explicit empty-secret guard, HMAC("") would be forgeable by anyone.
    const forged = createHmac('sha256', '').update(payload, 'utf8').digest('hex');
    expect(verifyFortnoxSignature(payload, forged, '')).toBe(false);
  });

  it('rejects when the payload has been modified', () => {
    expect(verifyFortnoxSignature('{"event":"x"}', fortnoxSignature, secret)).toBe(false);
  });

  it('rejects a signature computed with a different secret', () => {
    const otherSig = createHmac('sha256', 'attacker-secret').update(payload, 'utf8').digest('hex');
    expect(verifyFortnoxSignature(payload, otherSig, secret)).toBe(false);
  });
});
