import { createHmac, timingSafeEqual } from 'node:crypto';
import { InvalidWebhookPayloadError, InvalidWebhookSignatureError } from '../ports.js';

export interface PaystackWebhookKeys {
  /** sk_test_… / sk_live_…: signs the legacy X-Paystack-Signature header. */
  readonly secretKey: string;
  /** whsec_… signing secrets (two while rotating). When set, Paystack-Signature is required. */
  readonly signingSecrets: readonly string[];
  readonly now: () => Date;
}

/** Paystack-Signature timestamps further than this from our clock are refused (Paystack's own rule). */
export const SIGNATURE_TOLERANCE_SECONDS = 300;

type Headers = Record<string, string | string[] | undefined>;

const equalHex = (a: string, b: string) => {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
};

/**
 * Verifies a Paystack webhook over the exact raw bytes, as documented at
 * https://paystack.com/docs/payments/webhooks:
 * - Paystack-Signature: `t=<unix>,v1=<key id>:<hex>[,v1=…]`, HMAC-SHA512 of `<t>.<raw body>` keyed
 *   with the whole whsec_ secret, within 300 s of our clock. Required once signing secrets are set.
 * - X-Paystack-Signature (deprecated): hex HMAC-SHA512 of the raw body keyed with the secret key.
 */
export function verifyPaystackSignature(rawBody: Buffer, headers: Headers, keys: PaystackWebhookKeys): void {
  if (keys.signingSecrets.length > 0) {
    const header = headers['paystack-signature'];
    if (typeof header !== 'string') throw new InvalidWebhookSignatureError();
    let t: number | null = null;
    const sigs: string[] = [];
    for (const part of header.split(',')) {
      const [k, ...rest] = part.trim().split('=');
      const v = rest.join('=');
      if (k === 't' && /^\d{9,11}$/.test(v)) t = Number(v);
      if (k === 'v1') {
        const hex = v.slice(v.indexOf(':') + 1);
        if (/^[0-9a-f]{128}$/.test(hex)) sigs.push(hex);
      }
    }
    if (t === null || sigs.length === 0) throw new InvalidWebhookSignatureError();
    if (Math.abs(keys.now().getTime() / 1000 - t) > SIGNATURE_TOLERANCE_SECONDS) throw new InvalidWebhookSignatureError();
    const signed = Buffer.concat([Buffer.from(`${t}.`), rawBody]);
    const ok = keys.signingSecrets.some((secret) => {
      const expected = createHmac('sha512', secret).update(signed).digest('hex');
      return sigs.some((s) => equalHex(expected, s));
    });
    if (!ok) throw new InvalidWebhookSignatureError();
    return;
  }
  const given = headers['x-paystack-signature'];
  if (typeof given !== 'string' || !/^[0-9a-f]{128}$/.test(given)) throw new InvalidWebhookSignatureError();
  if (!equalHex(createHmac('sha512', keys.secretKey).update(rawBody).digest('hex'), given)) throw new InvalidWebhookSignatureError();
}

export interface PaystackEvent {
  readonly event: string;
  readonly data: Record<string, unknown>;
}

/** Verifies, then parses the `{ event, data }` envelope. */
export function readPaystackEvent(rawBody: Buffer, headers: Headers, keys: PaystackWebhookKeys): PaystackEvent {
  verifyPaystackSignature(rawBody, headers, keys);
  let body: unknown;
  try {
    body = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw new InvalidWebhookPayloadError('not JSON');
  }
  const b = body as { event?: unknown; data?: unknown };
  if (typeof b.event !== 'string' || !b.data || typeof b.data !== 'object') throw new InvalidWebhookPayloadError('event');
  return { event: b.event, data: b.data as Record<string, unknown> };
}

/** A positive integer amount in kobo from a Paystack payload. */
export function payloadKobo(v: unknown, field: string): bigint {
  if (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) return BigInt(v);
  if (typeof v === 'string' && /^[1-9][0-9]{0,15}$/.test(v)) return BigInt(v);
  throw new InvalidWebhookPayloadError(field);
}

export function payloadNgn(v: unknown): void {
  if (v !== 'NGN') throw new InvalidWebhookPayloadError('currency');
}

/** Test helper: signs a body exactly as Paystack does (both schemes). */
export function signPaystackWebhook(
  body: Buffer,
  keys: { secretKey?: string; signingSecret?: { id: string; secret: string; t: number } },
): Record<string, string> {
  const h: Record<string, string> = { 'content-type': 'application/json' };
  if (keys.secretKey) h['x-paystack-signature'] = createHmac('sha512', keys.secretKey).update(body).digest('hex');
  if (keys.signingSecret) {
    const { id, secret, t } = keys.signingSecret;
    const sig = createHmac('sha512', secret).update(Buffer.concat([Buffer.from(`${t}.`), body])).digest('hex');
    h['paystack-signature'] = `t=${t},v1=${id}:${sig}`;
  }
  return h;
}
