import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { PaystackCheckout, PaystackClient, PaystackPayouts, SandboxCollections, SandboxMessaging, signPaystackWebhook, type FetchLike } from '@project/adapters';
import { DispatchService } from '@project/dispatch';
import { createTestDatabase, type TestDatabase } from '@project/db';
import { base32Decode, hotp, IdentityService, totpStep } from '@project/identity';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/main.js';

// Paystack itself is stood in for at the HTTP layer: everything above it is the real code path.
const SK = 'sk_test_e2e0paystack';
const calls: { url: string; body: unknown }[] = [];
const fakeFetch: FetchLike = async (url, init) => {
  const body = init.body ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
  calls.push({ url, body });
  const data = url.endsWith('/transaction/initialize') ? { authorization_url: `https://checkout.paystack.com/${body!['reference']}`, access_code: 'x', reference: body!['reference'] } : {};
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
  REQUIRE_BVN: 'false', // BVN at application is covered in bvn.e2e
  COLLECTIONS_WEBHOOK_SECRET: 'e2e-paystack-secret-1',
  PAYMENTS_PROVIDER: 'paystack',
  PAYSTACK_SECRET_KEY: SK,
  PAYSTACK_CUSTOMER_EMAIL_DOMAIN: 'customers.example.ng',
  PAYSTACK_CALLBACK_BASE_URL: 'https://app.example.ng/app/',
});
const keys = { secretKey: SK, signingSecrets: [], now: () => new Date() };
const client = new PaystackClient(SK, fakeFetch);

const bearer = (who: string) => ({ Authorization: `Bearer ${tokens[who]}` });
const hook = (event: string, data: Record<string, unknown>, secret = SK) => {
  const body = Buffer.from(JSON.stringify({ event, data }));
  let r = http.post('/v1/webhooks/paystack');
  for (const [k, v] of Object.entries(signPaystackWebhook(body, { secretKey: secret }))) r = r.set(k, v);
  return r.send(body.toString('utf8'));
};

beforeAll(async () => {
  db = await createTestDatabase();
  app = await createApp(config, {
    pool: db.pool,
    messaging,
    collections: new SandboxCollections(config.COLLECTIONS_WEBHOOK_SECRET),
    checkout: new PaystackCheckout(client, keys, { customerEmail: (p) => `${p.replace(/\D/g, '')}@customers.example.ng`, callbackUrl: (r) => `https://app.example.ng/app/deliveries/${r}` }),
    payouts: new PaystackPayouts(client, keys),
  });
  await app.init();
  http = request(app.getHttpServer());
  const id = app.get(IdentityService);
  await id.createStaffMember({ email: 'root@example.com', fullName: 'root', password: 'root-password-123', roles: ['super_admin'], grantedBy: null });
  const s1 = await http.post('/v1/auth/staff/login').send({ email: 'root@example.com', password: 'root-password-123' });
  const s2 = await http.post('/v1/auth/staff/mfa').send({ challengeId: s1.body.challengeId, code: hotp(base32Decode(s1.body.enrolment.secret), totpStep(new Date())) });
  tokens['root'] = s2.body.accessToken;
  const r1 = await http.post('/v1/auth/otp/request').send({ phone: '08069990001' });
  const r2 = await http.post('/v1/auth/otp/verify').send({ challengeId: r1.body.challengeId, code: messaging.lastTo('+2348069990001')!.vars['code'] });
  tokens['sender'] = r2.body.accessToken;
  await serveTestArea();
});

/** Deliveries are only booked inside a service area: one around Abuja and Mararaba (not a real boundary). */
async function serveTestArea() {
  const staffId = (await db.pool.query(`SELECT id FROM person WHERE email IS NOT NULL ORDER BY created_at LIMIT 1`)).rows[0].id as string;
  await app.get(DispatchService).zones.save(staffId, { kind: 'service', name: 'Test area', polygon: [[8.8, 7.2], [8.8, 8.0], [9.4, 8.0], [9.4, 7.2]], sourceNote: 'Test service area, not real' });
}

afterAll(async () => {
  await app?.close();
  await db?.drop().catch(() => undefined);
});

describe('Paystack over HTTP', () => {
  it('a delivery paid on Paystack checkout is released by the signed charge.success webhook, once', async () => {
    await http.post('/v1/admin/lending/products/dispatch/live').set(bearer('root')).send({ live: true }).expect(200);
    await http.post('/v1/admin/dispatch/pricing/seed-placeholder').set(bearer('root')).expect(201);
    const q = await http.post('/v1/me/dispatch/quotes').set(bearer('sender')).send({ pickup: { lat: 9.0333, lng: 7.5833, address: 'Mararaba' }, dropoff: { lat: 9.0167, lng: 7.5667, address: 'Karu' } }).expect(201);
    const b = await http.post('/v1/me/dispatch/jobs').set(bearer('sender')).send({ quoteId: q.body.quoteId, paymentMethod: 'in_app', recipientName: 'Ada', recipientPhone: '0803 555 0101', parcel: { size: 'small', category: 'documents', declaredValueKobo: '2000000', fragile: false, prohibitedListVersion: 1, prohibitedConfirmed: true } }).expect(201);
    const ref = b.body.reference as string;
    expect(b.body.payUrl).toBe(`https://checkout.paystack.com/${ref}`);
    expect(calls.at(-1)).toMatchObject({
      url: 'https://api.paystack.co/transaction/initialize',
      body: { email: '2348069990001@customers.example.ng', amount: Number(q.body.fareKobo), reference: ref, callback_url: `https://app.example.ng/app/deliveries/${ref}` },
    });

    const data = { id: 900001, status: 'success', reference: ref, amount: Number(q.body.fareKobo), currency: 'NGN', paid_at: new Date().toISOString(), channel: 'card' };
    expect((await hook('charge.success', data, 'sk_test_forged').expect(401)).body).toBeTruthy();
    expect((await hook('charge.success', data).expect(200)).body).toMatchObject({ outcome: 'paid' });
    expect((await hook('charge.success', data).expect(200)).body).toMatchObject({ outcome: 'duplicate' });
    expect((await http.get(`/v1/me/dispatch/jobs/${ref}`).set(bearer('sender')).expect(200)).body.status).not.toBe('awaiting_payment');
  });

  it('acknowledges events nothing here handles, and other transfers, without acting', async () => {
    expect((await hook('customeridentification.success', { customer_code: 'CUS_x' }).expect(200)).body).toMatchObject({ outcome: 'ignored' });
    expect((await hook('transfer.success', { reference: 'someone-elses-transfer', transfer_code: 'TRF_x' }).expect(200)).body).toMatchObject({ outcome: 'ignored' });
    await hook('charge.success', { id: 1, status: 'success', reference: 'DJ-000001', amount: 100, currency: 'USD', paid_at: new Date().toISOString() }).expect(400);
  });

  it('the per-port sandbox routes are not reachable while Paystack is the provider', async () => {
    await http.post('/v1/webhooks/checkout/sandbox').send({}).expect(404);
  });
});
