import { describe, expect, it } from 'vitest';
import { InvalidWebhookPayloadError } from '../ports.js';
import { PaystackCollections, PAYSTACK_TEST_IDENTITY } from './collections.js';
import { PaystackClient, type FetchLike } from './http.js';
import { signPaystackWebhook } from './webhook.js';

const keys = (sk: string) => ({ secretKey: sk, signingSecrets: [], now: () => new Date() });
function make(sk: string, reply: (url: string) => unknown) {
  const calls: { url: string; body: Record<string, unknown> | undefined }[] = [];
  const f: FetchLike = async (url, init) => {
    calls.push({ url, body: init.body ? JSON.parse(init.body) : undefined });
    return { status: 200, text: async () => JSON.stringify({ status: true, message: 'ok', data: reply(url) }) };
  };
  return { calls, c: new PaystackCollections(new PaystackClient(sk, f), keys(sk), { emailDomain: 'customers.example.ng', preferredBank: 'titan-paystack' }) };
}
const customer = { fullName: 'Ada Lovelace Okafor', phone: '+2348012345678', bvn: { bvn: '12345678901', bankCode: '058', accountNumber: '0123456789' } };
const hook = (sk: string, event: string, data: Record<string, unknown>) => {
  const b = Buffer.from(JSON.stringify({ event, data }));
  return [b, signPaystackWebhook(b, { secretKey: sk })] as const;
};

describe('Paystack repayment accounts', () => {
  it('live: asks for one account per loan with the customer’s own BVN and bank account; the answer comes later', async () => {
    const { c, calls } = make('sk_live_x1', () => ({}));
    expect(c.needsBvn).toBe(true);
    expect(await c.createVirtualAccount('FA-000123', customer)).toEqual({ status: 'pending', providerReference: 'fa-000123@customers.example.ng' });
    expect(calls[0]).toEqual({
      url: 'https://api.paystack.co/dedicated_account/assign',
      body: { email: 'fa-000123@customers.example.ng', phone: '+2348012345678', country: 'NG', preferred_bank: 'titan-paystack', bvn: '12345678901', bank_code: '058', account_number: '0123456789', first_name: 'Ada', last_name: 'Lovelace Okafor' },
    });
  });

  it('test mode: never sends a real BVN, uses Paystack’s documented test identity and bank', async () => {
    const { c, calls } = make('sk_test_x1', () => ({}));
    await c.createVirtualAccount('FA-000123', customer);
    expect(calls[0]!.body).toMatchObject({ preferred_bank: 'test-bank', bvn: PAYSTACK_TEST_IDENTITY.bvn, account_number: PAYSTACK_TEST_IDENTITY.accountNumber });
    expect(JSON.stringify(calls[0]!.body)).not.toContain('12345678901');
  });

  it('refuses to ask without a BVN or phone', async () => {
    const { c } = make('sk_live_x1', () => ({}));
    await expect(c.createVirtualAccount('FA-000123', { ...customer, bvn: null })).rejects.toThrow(/BVN/);
    await expect(c.createVirtualAccount('FA-000123', { ...customer, phone: null })).rejects.toThrow(/phone/);
  });

  it('looks the account up: pending until Paystack lists an active one', async () => {
    let list: unknown[] = [];
    const { c, calls } = make('sk_live_x1', (url) => (url.includes('/customer/') ? { id: 42, customer_code: 'CUS_x' } : list));
    expect(await c.checkVirtualAccount('fa-000123@customers.example.ng')).toEqual({ status: 'pending' });
    expect(calls[0]!.url).toBe('https://api.paystack.co/customer/fa-000123%40customers.example.ng');
    expect(calls[1]!.url).toContain('customer=42');
    list = [{ account_number: '9930000737', active: true, bank: { name: 'Paystack-Titan', slug: 'titan-paystack' } }];
    expect(await c.checkVirtualAccount('fa-000123@customers.example.ng')).toEqual({
      status: 'active',
      account: { accountNumber: '9930000737', bankName: 'Paystack-Titan', providerReference: 'fa-000123@customers.example.ng' },
    });
  });

  it('reads assignment and identification outcomes for our loans only', () => {
    const { c } = make('sk_live_x1', () => ({}));
    const parse = (event: string, data: Record<string, unknown>) => c.parseAccountWebhook(...hook('sk_live_x1', event, data));
    expect(parse('dedicatedaccount.assign.success', { customer: { id: 1, email: 'FA-000123@customers.example.ng' } })).toEqual({ providerReference: 'fa-000123@customers.example.ng', outcome: { status: 'check' } });
    expect(parse('customeridentification.failed', { customer_code: 'CUS_x', email: 'fa-000123@customers.example.ng', reason: 'Account number or BVN is incorrect' })).toEqual({
      providerReference: 'fa-000123@customers.example.ng',
      outcome: { status: 'failed', reason: 'Account number or BVN is incorrect' },
    });
    expect(parse('dedicatedaccount.assign.failed', { customer: { email: 'someone@elsewhere.com' } })).toBeNull();
    expect(parse('customeridentification.success', { email: 'fa-000123@customers.example.ng' })).toBeNull();
    expect(parse('charge.success', { email: 'fa-000123@customers.example.ng' })).toBeNull();
  });

  it('reads money paid into a repayment account by the receiving account number; checkout charges are not collections', () => {
    const { c } = make('sk_live_x1', () => ({}));
    const parse = (data: Record<string, unknown>) => c.parseWebhook(...hook('sk_live_x1', 'charge.success', data));
    const data = {
      id: 7, status: 'success', reference: 'T123_abc', amount: 1500000, currency: 'NGN', paid_at: '2026-12-07T09:00:00.000Z', channel: 'dedicated_nuban',
      authorization: { channel: 'dedicated_nuban', receiver_bank_account_number: '9930000737', receiver_bank: 'Paystack-Titan' },
    };
    expect(parse(data)).toMatchObject({ providerReference: 'T123_abc', virtualAccountNumber: '9930000737', amount: 1500000n });
    expect(parse({ ...data, channel: 'card', authorization: { channel: 'card' } })).toBeNull();
    expect(() => parse({ ...data, authorization: { channel: 'dedicated_nuban' } })).toThrow(InvalidWebhookPayloadError);
    expect(() => parse({ ...data, currency: 'GHS' })).toThrow(InvalidWebhookPayloadError);
  });
});
