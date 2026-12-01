// Webhook authentication (design v2 §2: "HMAC-signed").
// Header: X-Signature: sha256=<hex HMAC-SHA256 of the raw request body, keyed with the shared secret>
// The fake Salesforce uses sign() to send webhooks; the endpoint uses verifySignature().

import { createHmac, timingSafeEqual } from 'node:crypto';

export const SIGNATURE_HEADER = 'x-signature';

/**
 * @param {string | Buffer} rawBody
 * @param {string} secret
 */
export function sign(rawBody, secret) {
  return `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
}

/**
 * Constant-time check, so the response time does not leak how much of a guess was right.
 * @param {string | Buffer} rawBody
 * @param {unknown} header
 * @param {string} secret
 */
export function verifySignature(rawBody, header, secret) {
  if (typeof header !== 'string' || header === '') return false;
  const expected = Buffer.from(sign(rawBody, secret));
  const received = Buffer.from(header);
  return received.length === expected.length && timingSafeEqual(received, expected);
}
