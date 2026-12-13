import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { PaystackClient, PaystackCollections, SandboxMessaging, SandboxPayouts, signPaystackWebhook, type FetchLike } from '@project/adapters';
import { createTestDatabase, type TestDatabase } from '@project/db';
import { base32Decode, hotp, IdentityService, totpStep } from '@project/identity';
import { loadConfig } from '../src/config.js';
import { PAYOUTS } from '../src/infra.module.js';
import { createApp } from '../src/main.js';

// Paystack stood in for at the HTTP layer; everything above it is the real code path.
const SK = 'sk_test_e2e0bvn';
let dvaList: unknown[] = [];
const paystackCalls: { url: string; body?: Record<string, unknown> }[] = [];
const fakeFetch: FetchLike = async (url, init) => {
  paystackCalls.push({ url, ...(init.body ? { body: JSON.parse(init.body) } : {}) });
  const data = url.includes('/customer/') ? { id: 77, customer_code: 'CUS_e2e' } : url.includes('/dedicated_account?') ? dvaList : {};
  return { status: 200, text: async () => JSON.stringify({ status: true, message: 'ok', data }) };
};

const messaging = new SandboxMessaging();
let db: TestDatabase;
let app: INestApplication;
let http: ReturnType<typeof request>;
const tokens: Record<string, string> = {};
const config = loadConfig({
  APP_ENV: 'test',
  REQUIRE_ID_CHECK: 'false', // ID check covered in customer-id.e2e
  REQUIRE_APPLICATION: 'false', // in-app application covered in applications.e2e
  DATABASE_URL: process.env.DATABASE_URL,
  AUTH_JWT_SECRET: randomBytes(32).toString('base64'),
  AUTH_OTP_PEPPER: randomBytes(32).toString('base64'),
  AUTH_FIELD_KEY: randomBytes(32).toString('base64'),
  REQUIRE_SIGNED_CONTRACT: 'false',
  COLLECTIONS_WEBHOOK_SECRET: 'e2e-bvn-secret-1',
  COLLECTIONS_PROVIDER: 'paystack',
  PAYSTACK_SECRET_KEY: SK,
  PAYSTACK_CUSTOMER_EMAIL_DOMAIN: 'customers.example.ng',
});
const keys = { secretKey: SK, signingSecrets: [], now: () => new Date() };
const bearer = (who: string) => ({ Authorization: `Bearer ${tokens[who]}` });
const BVN = '22345678901';

const hook = (event: string, data: Record<string, unknown>) => {
  const body = Buffer.from(JSON.stringify({ event, data }));
  let r = http.post('/v1/webhooks/paystack');
  for (const [k, v] of Object.entries(signPaystackWebhook(body, { secretKey: SK }))) r = r.set(k, v);
  return r.send(body.toString('utf8'));
};

beforeAll(async () => {
  db = await createTestDatabase();
  app = await createApp(config, {
    pool: db.pool,
    messaging,
    collections: new PaystackCollections(new PaystackClient(SK, fakeFetch), keys, { emailDomain: 'customers.example.ng', preferredBank: 'titan-paystack' }),
  });
  await app.init();
  http = request(app.getHttpServer());
  (app.get(PAYOUTS) as SandboxPayouts).openAccount('999', '0123456789', 'ADA OKAFOR');
  for (const [name, roles] of [['root', ['super_admin']], ['uw', ['underwriter']]] as const) {
    await app.get(IdentityService).createStaffMember({ email: `${name}@example.com`, fullName: name, password: `${name}-password-123`, roles: [...roles], grantedBy: null });
    const s1 = await http.post('/v1/auth/staff/login').send({ email: `${name}@example.com`, password: `${name}-password-123` });
    const s2 = await http.post('/v1/auth/staff/mfa').send({ challengeId: s1.body.challengeId, code: hotp(base32Decode(s1.body.enrolment.secret), totpStep(new Date())) });
    tokens[name] = s2.body.accessToken;
  }
  const r1 = await http.post('/v1/auth/otp/request').send({ phone: '08031230001' });
  const r2 = await http.post('/v1/auth/otp/verify').send({ challengeId: r1.body.challengeId, code: messaging.lastTo('+2348031230001')!.vars['code'] });
  tokens['ada'] = r2.body.accessToken;
  await http.post('/v1/me/profile').set(bearer('ada')).send({ fullName: 'Ada Okafor' });
  // Going live needs tiers and an approved agreement (products.e2e); this suite only needs it open.
  await db.pool.query(`UPDATE product_setting SET live = true WHERE product_code = 'phone_financing'`);
});
afterAll(async () => {
  await app?.close();
  await db?.drop().catch(() => undefined);
});

describe('BVN at application, and a repayment account Paystack opens later', () => {
  let ref: string;

  it('no application without a BVN', async () => {
    expect((await http.post('/v1/me/applications').set(bearer('ada')).send({ productCode: 'phone_financing' }).expect(409)).body.error).toBe('bvn_required');
  });

  it('the customer adds a BVN with consent; the bank account must resolve; only the last four digits come back', async () => {
    expect((await http.get('/v1/me/kyc/bvn').set(bearer('ada')).expect(200)).body).toEqual({ bvn: null });
    expect((await http.get('/v1/me/banks').set(bearer('ada')).expect(200)).body.banks.length).toBeGreaterThan(0);
    await http.put('/v1/me/kyc/bvn').set(bearer('ada')).send({ bvn: BVN, bankCode: '999', accountNumber: '0123456789' }).expect(400); // no consent
    expect((await http.put('/v1/me/kyc/bvn').set(bearer('ada')).send({ bvn: BVN, bankCode: '999', accountNumber: '0000000001', consent: true }).expect(422)).body.error).toBe('account_not_found');
    const saved = await http.put('/v1/me/kyc/bvn').set(bearer('ada')).send({ bvn: BVN, bankCode: '999', accountNumber: '0123456789', consent: true }).expect(200);
    expect(saved.body.bvn).toMatchObject({ bvnLast4: '8901', bankName: 'Sandbox Bank', accountLast4: '6789', accountName: 'ADA OKAFOR' });
    expect(JSON.stringify(saved.body)).not.toContain(BVN);
    await http.put('/v1/me/kyc/bvn').set(bearer('uw')).send({ bvn: BVN, bankCode: '999', accountNumber: '0123456789', consent: true }).expect(403);
  });

  it('applying asks Paystack for the loan’s own account; it shows as being set up', async () => {
    const a = await http.post('/v1/me/applications').set(bearer('ada')).send({ productCode: 'phone_financing' }).expect(201);
    ref = a.body.reference;
    expect(a.body).toMatchObject({ repaymentAccount: null, repaymentAccountStatus: 'setting_up', repaymentAccountProblem: null });
    const assign = paystackCalls.find((c) => c.url.endsWith('/dedicated_account/assign'))!;
    expect(assign.body).toMatchObject({ email: `${ref.toLowerCase()}@customers.example.ng`, phone: '+2348031230001', preferred_bank: 'test-bank' });
    // Test keys never carry the customer's real BVN.
    expect(JSON.stringify(assign.body)).not.toContain(BVN);
  });

  it('a failed BVN check shows the reason to the customer and the last four digits to staff; fixing it and retrying asks again', async () => {
    await hook('customeridentification.failed', { customer_code: 'CUS_e2e', email: `${ref.toLowerCase()}@customers.example.ng`, reason: 'Account name or BVN is incorrect' }).expect(200);
    expect((await http.get(`/v1/me/accounts/${ref}`).set(bearer('ada')).expect(200)).body).toMatchObject({ repaymentAccountStatus: 'failed', repaymentAccountProblem: 'Account name or BVN is incorrect' });
    const staff = await http.get(`/v1/admin/lending/accounts/${ref}`).set(bearer('uw')).expect(200);
    expect(staff.body).toMatchObject({ repaymentAccountStatus: 'failed', customer: { bvn: { bvnLast4: '8901', accountLast4: '6789' } } });
    expect(JSON.stringify(staff.body)).not.toContain(BVN);

    const before = paystackCalls.filter((c) => c.url.endsWith('/dedicated_account/assign')).length;
    expect((await http.post(`/v1/me/accounts/${ref}/repayment-account/retry`).set(bearer('ada')).expect(200)).body).toMatchObject({ repaymentAccountStatus: 'setting_up' });
    expect(paystackCalls.filter((c) => c.url.endsWith('/dedicated_account/assign')).length).toBe(before + 1);
    expect((await http.post(`/v1/me/accounts/${ref}/repayment-account/retry`).set(bearer('ada')).expect(409)).body.error).toBe('not_failed');
    // The BVN can't change while Paystack is checking it.
    expect((await http.put('/v1/me/kyc/bvn').set(bearer('ada')).send({ bvn: '32345678901', bankCode: '999', accountNumber: '0123456789', consent: true }).expect(409)).body.error).toBe('opening_in_progress');
  });

  it('once Paystack assigns the account, the customer sees the number; money paid in is applied to the loan', async () => {
    dvaList = [{ account_number: '9930000737', active: true, bank: { name: 'Paystack-Titan' } }];
    expect((await hook('dedicatedaccount.assign.success', { customer: { id: 77, email: `${ref.toLowerCase()}@customers.example.ng` } }).expect(200)).body).toMatchObject({ outcome: 'updated' });
    expect((await http.get(`/v1/me/accounts/${ref}`).set(bearer('ada')).expect(200)).body).toMatchObject({
      repaymentAccountStatus: 'active',
      repaymentAccount: { accountNumber: '9930000737', bankName: 'Paystack-Titan' },
    });
    const paid = await hook('charge.success', {
      id: 5001, status: 'success', reference: 'T5001_dva', amount: 500000, currency: 'NGN', paid_at: new Date().toISOString(), channel: 'dedicated_nuban',
      authorization: { channel: 'dedicated_nuban', receiver_bank_account_number: '9930000737' },
    }).expect(200);
    expect(paid.body.outcome).toBe('posted');
    const again = await hook('charge.success', {
      id: 5001, status: 'success', reference: 'T5001_dva', amount: 500000, currency: 'NGN', paid_at: new Date().toISOString(), channel: 'dedicated_nuban',
      authorization: { channel: 'dedicated_nuban', receiver_bank_account_number: '9930000737' },
    }).expect(200);
    expect(again.body.outcome).toBe('duplicate');
  });
});
