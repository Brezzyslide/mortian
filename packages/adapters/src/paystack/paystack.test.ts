import { describe, expect, it } from 'vitest';
import { kobo } from '@project/domain';
import { AccountNotFoundError, InvalidWebhookPayloadError, InvalidWebhookSignatureError, RefundRejectedError, TransferOutcomeUnknownError } from '../ports.js';
import { PaystackCheckout } from './checkout.js';
import { PaystackClient, PaystackError, type FetchLike } from './http.js';
import { fromTransferReference, PaystackPayouts, toTransferReference } from './payouts.js';
import { signPaystackWebhook, verifyPaystackSignature } from './webhook.js';

const SK = 'sk_test_abc123';
const NOW = new Date('2026-12-07T10:00:00Z');
const T = Math.floor(NOW.getTime() / 1000);
const legacyKeys = { secretKey: SK, signingSecrets: [], now: () => NOW };

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };
function fakePaystack(reply: (c: Call) => { status: number; json?: unknown; text?: string } | 'network') {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const c = { url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(c);
    const r = reply(c);
    if (r === 'network') throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
    return { status: r.status, text: async () => r.text ?? JSON.stringify(r.json) };
  };
  return { client: new PaystackClient(SK, fetchImpl), calls };
}
const ok = (data: unknown, meta?: unknown) => ({ status: 200, json: { status: true, message: 'ok', data, ...(meta ? { meta } : {}) } });
const event = (e: string, data: Record<string, unknown>) => Buffer.from(JSON.stringify({ event: e, data }));

describe('Paystack webhook signatures', () => {
  const body = event('charge.success', { id: 1 });

  it('accepts X-Paystack-Signature keyed with the secret key, and refuses anything else', () => {
    expect(() => verifyPaystackSignature(body, signPaystackWebhook(body, { secretKey: SK }), legacyKeys)).not.toThrow();
    expect(() => verifyPaystackSignature(body, signPaystackWebhook(body, { secretKey: 'sk_test_other' }), legacyKeys)).toThrow(InvalidWebhookSignatureError);
    expect(() => verifyPaystackSignature(Buffer.from(body.toString() + ' '), signPaystackWebhook(body, { secretKey: SK }), legacyKeys)).toThrow(InvalidWebhookSignatureError);
    expect(() => verifyPaystackSignature(body, {}, legacyKeys)).toThrow(InvalidWebhookSignatureError);
  });

  it('with signing secrets: requires Paystack-Signature, checks the timestamp, and accepts either secret while rotating', () => {
    const keys = { secretKey: SK, signingSecrets: ['whsec_old', 'whsec_new'], now: () => NOW };
    const signed = (secret: string, t = T) => signPaystackWebhook(body, { signingSecret: { id: 'whk_1', secret, t } });
    expect(() => verifyPaystackSignature(body, signed('whsec_new'), keys)).not.toThrow();
    expect(() => verifyPaystackSignature(body, signed('whsec_old'), keys)).not.toThrow();
    expect(() => verifyPaystackSignature(body, signed('whsec_leaked'), keys)).toThrow(InvalidWebhookSignatureError);
    expect(() => verifyPaystackSignature(body, signed('whsec_new', T - 301), keys)).toThrow(InvalidWebhookSignatureError);
    // The legacy header alone is no longer enough once signing secrets are set.
    expect(() => verifyPaystackSignature(body, signPaystackWebhook(body, { secretKey: SK }), keys)).toThrow(InvalidWebhookSignatureError);
    // Two v1 values during rotation: one matching is enough.
    const h = signed('whsec_new');
    h['paystack-signature'] = `${h['paystack-signature']},v1=whk_2:${'0'.repeat(128)}`;
    expect(() => verifyPaystackSignature(body, h, keys)).not.toThrow();
  });
});

describe('Paystack client', () => {
  it('refuses a key that is not a Paystack secret key, and never puts the key in errors', async () => {
    expect(() => new PaystackClient('pk_test_abc')).toThrow(/secret key/);
    const { client } = fakePaystack(() => ({ status: 400, json: { status: false, message: 'Invalid key' } }));
    const err = await client.call('GET', '/bank').catch((e: PaystackError) => e);
    expect(err).toBeInstanceOf(PaystackError);
    expect((err as PaystackError).refused).toBe(true);
    expect(String((err as Error).message)).not.toContain(SK);
  });

  it('treats 5xx, non-JSON and no answer as an unknown outcome', async () => {
    for (const r of [{ status: 502, text: '<html>' }, { status: 500, json: { status: false, message: 'x' } }, 'network' as const]) {
      const { client } = fakePaystack(() => r);
      const err = (await client.call('POST', '/transfer', {}).catch((e) => e)) as PaystackError;
      expect(err.httpStatus).toBeNull();
      expect(err.refused).toBe(false);
    }
  });
});

describe('Paystack checkout', () => {
  const make = (reply: Parameters<typeof fakePaystack>[0]) => {
    const f = fakePaystack(reply);
    return { ...f, checkout: new PaystackCheckout(f.client, legacyKeys, { customerEmail: (p) => `${p.replace(/\D/g, '')}@customers.example.ng`, callbackUrl: (r) => `https://app.example.ng/app/deliveries/${r}` }) };
  };

  it('starts a payment with our reference, the amount in kobo and an address built from the phone', async () => {
    const { checkout, calls } = make(() => ok({ authorization_url: 'https://checkout.paystack.com/abc', access_code: 'abc', reference: 'DJ-000012' }));
    expect(checkout.info).toEqual({ port: 'Checkout', provider: 'paystack', mode: 'sandbox' });
    const c = await checkout.createCharge({ reference: 'DJ-000012', amount: kobo(250_000n), customerPhone: '+2348012345678', description: 'Delivery DJ-000012' });
    expect(c).toEqual({ reference: 'DJ-000012', payUrl: 'https://checkout.paystack.com/abc' });
    expect(calls[0]).toMatchObject({ url: 'https://api.paystack.co/transaction/initialize', method: 'POST', headers: { authorization: `Bearer ${SK}` } });
    expect(calls[0]!.body).toMatchObject({ email: '2348012345678@customers.example.ng', amount: 250000, currency: 'NGN', reference: 'DJ-000012', callback_url: 'https://app.example.ng/app/deliveries/DJ-000012' });
  });

  it('refuses a checkout link for another reference', async () => {
    const { checkout } = make(() => ok({ authorization_url: 'https://checkout.paystack.com/abc', reference: 'DJ-999999' }));
    await expect(checkout.createCharge({ reference: 'DJ-000012', amount: kobo(1n), customerPhone: '+2348012345678', description: '' })).rejects.toThrow(/different reference/);
  });

  it('reads charge.success, ignores transfers into dedicated accounts and other events, and rejects bad payloads', () => {
    const { checkout } = make(() => ok({}));
    const parse = (b: Buffer) => checkout.parseWebhook(b, signPaystackWebhook(b, { secretKey: SK }));
    const good = { id: 4045667488, status: 'success', reference: 'DJ-000012', amount: 250000, currency: 'NGN', paid_at: '2026-12-07T09:59:00.000Z', channel: 'card' };
    expect(parse(event('charge.success', good))).toEqual({ reference: 'DJ-000012', amount: 250000n, paidAt: new Date('2026-12-07T09:59:00.000Z'), providerEventId: 'charge.success:4045667488' });
    expect(parse(event('charge.success', { ...good, authorization: { channel: 'dedicated_nuban' } }))).toBeNull();
    expect(parse(event('transfer.success', good))).toBeNull();
    expect(() => parse(event('charge.success', { ...good, currency: 'USD' }))).toThrow(InvalidWebhookPayloadError);
    expect(() => parse(event('charge.success', { ...good, amount: 12.5 }))).toThrow(InvalidWebhookPayloadError);
    expect(() => parse(event('charge.success', { ...good, reference: 'DJ 1; drop' }))).toThrow(InvalidWebhookPayloadError);
    expect(() => checkout.parseWebhook(event('charge.success', good), {})).toThrow(InvalidWebhookSignatureError);
  });

  it('refunds with our reference: 409 means it already exists, a refusal is safe to retry, no answer is not', async () => {
    let status = 200;
    const { checkout, calls } = make(() => (status === 0 ? 'network' : { status, json: { status: status === 200, message: status === 409 ? 'Duplicate' : 'Transaction not found', data: { id: 1, status: 'pending', reference: 'RF-000003' } } }));
    expect(await checkout.refund({ chargeReference: 'DJ-000012', amount: kobo(250_000n), refundReference: 'RF-000003' })).toEqual({ providerRefundId: 'RF-000003' });
    expect(calls[0]!.body).toEqual({ transaction: 'DJ-000012', amount: 250000, reference: 'RF-000003' });
    status = 409;
    expect(await checkout.refund({ chargeReference: 'DJ-000012', amount: kobo(250_000n), refundReference: 'RF-000003' })).toEqual({ providerRefundId: 'RF-000003' });
    status = 404;
    await expect(checkout.refund({ chargeReference: 'DJ-000012', amount: kobo(250_000n), refundReference: 'RF-000004' })).rejects.toBeInstanceOf(RefundRejectedError);
    status = 0;
    const unknown = await checkout.refund({ chargeReference: 'DJ-000012', amount: kobo(250_000n), refundReference: 'RF-000005' }).catch((e) => e);
    expect(unknown).not.toBeInstanceOf(RefundRejectedError);
  });

  it('reads refund.processed and refund.failed; earlier refund stages are not outcomes', () => {
    const { checkout } = make(() => ok({}));
    const parse = (b: Buffer) => checkout.parseRefundWebhook(b, signPaystackWebhook(b, { secretKey: SK }));
    const data = { status: 'processed', transaction_reference: 'DJ-000012', refund_reference: 'RF-000003', amount: 250000, currency: 'NGN' };
    expect(parse(event('refund.processed', data))).toEqual({ providerRefundId: 'RF-000003', status: 'processed', amount: 250000n, providerEventId: 'refund.processed:RF-000003', failureReason: null });
    expect(parse(event('refund.failed', data))).toMatchObject({ status: 'failed', failureReason: expect.any(String) });
    expect(parse(event('refund.pending', data))).toBeNull();
    expect(parse(event('refund.needs-attention', data))).toBeNull();
  });
});

describe('Paystack payouts', () => {
  it('maps payout references to Paystack transfer references and back', () => {
    expect(toTransferReference('PO-000123')).toBe('payout-po-000123');
    expect(toTransferReference('PO-000123')).toMatch(/^[a-z0-9_-]{16,50}$/);
    expect(fromTransferReference('payout-po-000123')).toBe('PO-000123');
    expect(fromTransferReference('acv_9ee55786-2323-4760-98e2-6380c9cb3f68')).toBeNull();
    expect(() => toTransferReference('DJ-000001')).toThrow();
  });

  it('lists active Nigerian banks across pages, once per six hours', async () => {
    let now = 0;
    const { client, calls } = fakePaystack((c) =>
      c.url.includes('next=abc')
        ? ok([{ name: 'Zenith Bank', code: '057', active: true }, { name: 'Gone Bank', code: '999', active: false }])
        : ok([{ name: 'Access Bank', code: '044', active: true }, { name: 'Access Bank', code: '044' }], { next: 'abc' }),
    );
    const p = new PaystackPayouts(client, legacyKeys, () => now);
    expect(await p.banks()).toEqual([{ code: '044', name: 'Access Bank' }, { code: '057', name: 'Zenith Bank' }]);
    expect(calls[0]!.url).toContain('country=nigeria');
    await p.banks();
    expect(calls).toHaveLength(2);
    now = 6 * 60 * 60 * 1000 + 1;
    await p.banks();
    expect(calls).toHaveLength(4);
  });

  it('resolves account names; a refusal means no such account', async () => {
    let refuse = false;
    const { client } = fakePaystack(() => (refuse ? { status: 422, json: { status: false, message: 'Could not resolve account name' } } : ok({ account_number: '1000000001', account_name: ' JANE DOE ', bank_id: 9 })));
    const p = new PaystackPayouts(client, legacyKeys);
    expect(await p.resolveAccount('057', '1000000001')).toEqual({ accountName: 'JANE DOE' });
    refuse = true;
    await expect(p.resolveAccount('057', '1000000001')).rejects.toBeInstanceOf(AccountNotFoundError);
    await expect(p.resolveAccount('057', '12345')).rejects.toBeInstanceOf(AccountNotFoundError);
  });

  it('sends a transfer from the balance; a refusal is an Error, no answer or an OTP wait is unknown', async () => {
    let reply: Parameters<typeof fakePaystack>[0] = () => ok({ transfer_code: 'TRF_abc', status: 'pending', reference: 'payout-po-000007' });
    const { client, calls } = fakePaystack((c) => reply(c));
    const p = new PaystackPayouts(client, legacyKeys);
    expect(await p.transfer({ reference: 'PO-000007', amount: kobo(500_000n), recipientCode: 'RCP_x', reason: 'Rider earnings' })).toEqual({ providerTransferId: 'TRF_abc' });
    expect(calls[0]!.body).toEqual({ source: 'balance', amount: 500000, recipient: 'RCP_x', reference: 'payout-po-000007', reason: 'Rider earnings', currency: 'NGN' });
    reply = () => ({ status: 400, json: { status: false, message: 'Your balance is not enough to fulfil this request' } });
    const refused = await p.transfer({ reference: 'PO-000008', amount: kobo(1n), recipientCode: 'RCP_x', reason: '' }).catch((e) => e);
    expect(refused).not.toBeInstanceOf(TransferOutcomeUnknownError);
    reply = () => 'network';
    await expect(p.transfer({ reference: 'PO-000009', amount: kobo(1n), recipientCode: 'RCP_x', reason: '' })).rejects.toBeInstanceOf(TransferOutcomeUnknownError);
    reply = () => ok({ transfer_code: 'TRF_def', status: 'otp' });
    await expect(p.transfer({ reference: 'PO-000010', amount: kobo(1n), recipientCode: 'RCP_x', reason: '' })).rejects.toThrow(/OTP/);
  });

  it('reads transfer outcomes for our payouts only', () => {
    const { client } = fakePaystack(() => ok({}));
    const p = new PaystackPayouts(client, legacyKeys);
    const parse = (b: Buffer) => p.parseWebhook(b, signPaystackWebhook(b, { secretKey: SK }));
    const data = { reference: 'payout-po-000007', transfer_code: 'TRF_abc', status: 'success', amount: 500000, currency: 'NGN' };
    expect(parse(event('transfer.success', data))).toEqual({ reference: 'PO-000007', status: 'succeeded', reason: null, providerEventId: 'transfer.success:TRF_abc' });
    expect(parse(event('transfer.reversed', data))).toMatchObject({ reference: 'PO-000007', status: 'failed', reason: 'Paystack: transfer reversed' });
    expect(parse(event('transfer.failed', { ...data, reference: 'someone-elses-transfer-ref' }))).toBeNull();
    expect(parse(event('charge.success', data))).toBeNull();
  });
});
