import { createHash } from 'node:crypto';
import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { MemoryDocumentStore, SandboxCollections, SandboxMessaging } from '@project/adapters';
import { createTestDatabase, type TestDatabase } from '@project/db';
import { base32Decode, hotp, IdentityService, totpStep, type STAFF_ROLES } from '@project/identity';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/main.js';

const messaging = new SandboxMessaging();
const documents = new MemoryDocumentStore();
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
  COLLECTIONS_WEBHOOK_SECRET: 'e2e-products-secret',
  REQUIRE_BVN: 'false', // BVN at application is covered in bvn.e2e
  SIGNING_BASE_URL: 'https://app.test/sign/',
});
const as = (who: string) => ({ Authorization: `Bearer ${tokens[who]}` });

async function staff(name: string, roles: (typeof STAFF_ROLES)[number][]) {
  const email = `${name}@example.com`;
  const password = `${name}-password-123`;
  await app.get(IdentityService).createStaffMember({ email, fullName: name, password, roles, grantedBy: null });
  const s1 = await http.post('/v1/auth/staff/login').send({ email, password });
  const s2 = await http
    .post('/v1/auth/staff/mfa')
    .send({ challengeId: s1.body.challengeId, code: hotp(base32Decode(s1.body.enrolment.secret), totpStep(new Date())) });
  tokens[name] = s2.body.accessToken;
}

const linkFor = (to: string) =>
  [...messaging.sent].reverse().find((m) => m.to === to && m.templateId === 'contract_sign_link')!.vars['url']!.split('#')[1]!;
const otpFor = (to: string) => [...messaging.sent].reverse().find((m) => m.to === to && m.templateId === 'contract_sign_otp')!.vars['code']!;

async function signOverHttp(to: string, deviceId: string) {
  const token = linkFor(to);
  const v = (await http.post('/v1/sign/view').send({ token }).expect(200)).body;
  await http.post('/v1/sign/otp').send({ token }).expect(200);
  await http.post('/v1/sign/verify').send({ token, code: otpFor(to) }).expect(204);
  return http.post('/v1/sign/complete').send({
    token,
    documentSha256: v.documentSha256,
    acknowledged: v.keyTerms.map((t: { key: string }) => t.key),
    typedName: v.signerName,
    intentToSign: true,
    deviceId,
  });
}

beforeAll(async () => {
  db = await createTestDatabase();
  app = await createApp(config, { pool: db.pool, messaging, documents, collections: new SandboxCollections('e2e-products-secret') });
  await app.init();
  http = request(app.getHttpServer());
  for (const [n, r] of [['root', ['super_admin']], ['uw', ['underwriter']], ['mgr', ['manager']], ['fin', ['finance']], ['both', ['underwriter', 'finance']]] as const) await staff(n, [...r]);
  const r1 = await http.post('/v1/auth/otp/request').send({ phone: '08091112222' });
  const code = messaging.lastTo('+2348091112222')!.vars['code'];
  tokens['rider'] = (await http.post('/v1/auth/otp/verify').send({ challengeId: r1.body.challengeId, code })).body.accessToken;
  await http.post('/v1/me/profile').set({ Authorization: `Bearer ${tokens['rider']}` }).send({ fullName: 'Bola Rider' }).expect(200);
});
afterAll(async () => {
  await app?.close();
  await db?.drop().catch(() => undefined);
});


/**
 * Every finance product other than the motorcycle, from application to paid off, over HTTP and
 * with signing required: the same journey a customer and staff take in the apps.
 */
const SCHOOL = {
  schoolName: 'Bright Future Academy',
  studentName: 'Tolu Adeyemi',
  termLabel: '2026/27 second term',
  bankName: 'Sandbox Bank',
  accountNumber: '0123456789',
  accountName: 'Bright Future Academy Ltd',
};

const CASES = [
  { product: 'phone_financing', priceKobo: '45000000', asset: { kind: 'phone', make: 'Tecno', model: 'Spark 20', idKind: 'imei', identifier: '490154203237518', costKobo: '38000000', location: 'Wuse shop' } },
  { product: 'business_equipment_finance', priceKobo: '120000000', asset: { kind: 'equipment', make: 'Elepaq', model: 'EC6500 generator', idKind: 'serial', identifier: 'ELQ-6500-000981', costKobo: '100000000', location: 'Mararaba store' } },
  { product: 'purchase_and_deliver', priceKobo: '30000000', asset: { kind: 'other', make: 'LG', model: '43-inch TV', idKind: 'serial', identifier: 'LG43-778812', costKobo: '26000000', location: 'Supplier' } },
  { product: 'school_fee_financing', priceKobo: '35000000', asset: null },
] as const;

describe('the phone apps', () => {
  it('may call the API cross-origin, without credentials; other sites may not', async () => {
    for (const origin of ['https://localhost', 'capacitor://localhost']) {
      const pre = await http.options('/v1/products').set('Origin', origin).set('Access-Control-Request-Method', 'POST').set('Access-Control-Request-Headers', 'authorization,content-type');
      expect(pre.status).toBe(204);
      expect(pre.headers['access-control-allow-origin']).toBe(origin);
      expect(pre.headers['access-control-allow-credentials']).toBeUndefined();
      expect(pre.headers['access-control-allow-headers']).toBe('authorization,content-type,x-document-number,x-document-expires,x-capture-at,x-capture-lat,x-capture-lng,x-document-name');
    }
    const got = await http.get('/v1/products').set('Origin', 'https://localhost').expect(200);
    expect(got.headers['access-control-allow-origin']).toBe('https://localhost');
    const evil = await http.get('/v1/products').set('Origin', 'https://evil.example').expect(200);
    expect(evil.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('switching a product live', () => {
  it('is refused without pricing tiers, then without an approved agreement', async () => {
    const noTiers = await http.post('/v1/admin/lending/products/phone_financing/live').set(as('root')).send({ live: true }).expect(409);
    expect(noTiers.body.error).toBe('no_tiers');
    await http.post('/v1/admin/lending/tiers/seed-placeholders').set(as('root')).expect(200);
    const noTemplate = await http.post('/v1/admin/lending/products/phone_financing/live').set(as('root')).send({ live: true }).expect(409);
    expect(noTemplate.body.error).toBe('no_template');
    // switching off is always allowed
    await http.post('/v1/admin/lending/products/phone_financing/live').set(as('root')).send({ live: false }).expect(200);
  });
});

describe.each(CASES)('$product from application to paid off', ({ product, priceKobo, asset }) => {
  let ref: string;
  let acct: string;
  let contractId: string;
  let deposit: bigint;

  it('is offered once live, and the customer applies', async () => {
    await http.post('/v1/admin/lending/tiers/seed-placeholders').set(as('root')).expect(200);
    await http.post('/v1/admin/contracts/seed-placeholder-template').set(as('root')).expect(200);
    await http.post(`/v1/admin/lending/products/${product}/live`).set(as('root')).send({ live: true }).expect(200);
    const offered = await http.get('/v1/products').expect(200);
    expect(offered.body.products.map((p: { productCode: string }) => p.productCode)).toContain(product);
    const a = await http.post('/v1/me/applications').set(as('rider')).send({ productCode: product }).expect(201);
    ref = a.body.reference;
    acct = a.body.repaymentAccount.accountNumber;
  });

  it('the underwriter approves on a tier and adds a guarantor', async () => {
    const tiers = await http.get(`/v1/admin/lending/tiers/${product}`).set(as('uw')).expect(200);
    expect(tiers.body.tiers.length).toBeGreaterThan(0);
    const r = await http.post(`/v1/admin/lending/accounts/${ref}/approve`).set(as('uw')).send({ tier: 'B', assetPriceKobo: priceKobo });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    deposit = (BigInt(priceKobo) * BigInt(r.body.terms.depositBps)) / 10000n;
    await http.post(`/v1/admin/contracts/accounts/${ref}/guarantors`).set(as('uw')).send({ fullName: 'Gbenga G', phone: '08093334444', relationship: 'uncle' }).expect(201);
  });

  it('the agreement fits the product, and everyone signs', async () => {
    if (!asset) {
      const none = await http.post(`/v1/admin/contracts/accounts/${ref}/issue`).set(as('uw')).expect(400);
      expect(none.body.error).toBe('school_details_missing');
      const bad = await http.post(`/v1/admin/lending/accounts/${ref}/school`).set(as('uw')).send({ ...SCHOOL, accountNumber: '12345' }).expect(400);
      expect(bad.body.message).toContain('account number');
      await http.post(`/v1/admin/lending/accounts/${ref}/school`).set(as('fin')).send(SCHOOL).expect(403);
      await http.post(`/v1/admin/lending/accounts/${ref}/school`).set(as('uw')).send(SCHOOL).expect(200);
    }
    const issued = await http.post(`/v1/admin/contracts/accounts/${ref}/issue`).set(as('uw'));
    expect(issued.status, JSON.stringify(issued.body)).toBe(201);
    contractId = issued.body.contractId;
    const view = (await http.post('/v1/sign/view').send({ token: linkFor('+2348091112222') }).expect(200)).body;
    const text: string = view.documentText;
    if (asset) {
      expect(text).toContain('HIRE PURCHASE AGREEMENT');
      expect(text).not.toContain('motorcycle');
      expect(view.keyTerms.map((t: { key: string }) => t.key)).toContain('repossession');
    } else {
      expect(text).toContain('SCHOOL FEE LOAN AGREEMENT');
      expect(text).toContain('Bright Future Academy');
      expect(text).toContain('Tolu Adeyemi');
      expect(text).not.toMatch(/repossess|recover the asset|the asset/i);
      const keys = view.keyTerms.map((t: { key: string }) => t.key);
      expect(keys).toEqual(expect.arrayContaining(['school_paid', 'recovery']));
      expect(keys).not.toContain('repossession');
      // fixed once an agreement names them
      const locked = await http.post(`/v1/admin/lending/accounts/${ref}/school`).set(as('uw')).send({ ...SCHOOL, accountNumber: '9999999999' }).expect(409);
      expect(locked.body.error).toBe('locked');
    }
    expect((await signOverHttp('+2348091112222', `dev-b-${product}`)).status).toBe(200);
    expect((await signOverHttp('+2348093334444', `dev-g-${product}`)).status).toBe(200);
    await http.post(`/v1/admin/contracts/${contractId}/countersign`).set(as('mgr')).expect(200);
  });

  it('deposit paid, then handover (or payment to the school)', async () => {
    if (deposit > 0n) await http.post('/v1/admin/payments/sandbox/simulate').set(as('fin')).send({ accountNumber: acct, amountKobo: deposit.toString() }).expect(200);
    if (asset) {
      const a = await http.post('/v1/admin/assets').set(as('mgr')).send(asset);
      expect(a.status, JSON.stringify(a.body)).toBe(201);
      await http.post(`/v1/admin/assets/${a.body.id}/assign`).set(as('mgr')).send({ reference: ref }).expect(204);
    }
    const r = await http.post(`/v1/admin/lending/accounts/${ref}/activate`).set(as('mgr')).send({});
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    if (!asset) {
      // the fee is now owed to the school; finance records the transfer, once
      await http.post(`/v1/admin/lending/accounts/${ref}/school/paid`).set(as('uw')).send({ transferReference: 'TRF-0001' }).expect(403);
      await http.post(`/v1/admin/lending/accounts/${ref}/school/paid`).set(as('fin')).send({ transferReference: 'x' }).expect(400);
      // Not until someone other than the recorder has confirmed the account with the school.
      const unconfirmed = await http.post(`/v1/admin/lending/accounts/${ref}/school/paid`).set(as('fin')).send({ transferReference: 'TRF-0001' }).expect(409);
      expect(unconfirmed.body.error).toBe('not_confirmed');
      expect((await http.post(`/v1/admin/lending/accounts/${ref}/school/confirm`).set(as('uw')).send({ how: 'Called the bursar myself' }).expect(403)).body.error).toBe('same_person');
      await http.post(`/v1/admin/lending/accounts/${ref}/school/confirm`).set(as('fin')).send({ how: 'short' }).expect(400);
      const ok = await http.post(`/v1/admin/lending/accounts/${ref}/school/confirm`).set(as('fin')).send({ how: 'Called the bursar on the number on the school letterhead' }).expect(200);
      expect(ok.body.school.confirmed.how).toMatch(/bursar/);
      const paid = await http.post(`/v1/admin/lending/accounts/${ref}/school/paid`).set(as('fin')).send({ transferReference: 'TRF-0001' }).expect(200);
      expect(paid.body.school.paid.transferReference).toBe('TRF-0001');
      const again = await http.post(`/v1/admin/lending/accounts/${ref}/school/paid`).set(as('fin')).send({ transferReference: 'TRF-0002' }).expect(409);
      expect(again.body.error).toBe('already_paid');
      const owed = await db.pool.query(
        `SELECT coalesce(sum(CASE WHEN side = 'debit' THEN amount ELSE -amount END), 0)::text AS bal FROM ledger_line WHERE account_code = $1`,
        [`fin:payable:school:${ref}`],
      );
      expect(owed.rows[0].bal).toBe('0');
      const sales = await db.pool.query(
        `SELECT count(*)::int AS n FROM ledger_line l JOIN ledger_entry e ON e.id = l.entry_id
          WHERE l.account_code = 'fin:sales:asset' AND e.description LIKE $1`,
        [`%${ref}%`],
      );
      expect(sales.rows[0].n).toBe(0);
    }
  });

  it('the customer pays it all off early and the account is settled', async () => {
    const mine = (await http.get(`/v1/me/accounts/${ref}`).set(as('rider')).expect(200)).body;
    expect(mine.status).toBe('active');
    const left = BigInt(mine.leftToPay ?? mine.outstanding ?? '0');
    expect(left).toBeGreaterThan(0n);
    await http.post('/v1/admin/payments/sandbox/simulate').set(as('fin')).send({ accountNumber: acct, amountKobo: left.toString() }).expect(200);
    const after = (await http.get(`/v1/me/accounts/${ref}`).set(as('rider')).expect(200)).body;
    expect(after.status).toBe('settled');
  });
});


describe('school fees: one person cannot both set the bank details and record the payment', () => {
  it('refuses the payment from whoever recorded the details; someone else can', async () => {
    // the earlier school fee account is paid off, so the same customer may apply again
    const a = await http.post('/v1/me/applications').set(as('rider')).send({ productCode: 'school_fee_financing' }).expect(201);
    const ref = a.body.reference;
    const r = await http.post(`/v1/admin/lending/accounts/${ref}/approve`).set(as('uw')).send({ tier: 'B', assetPriceKobo: '20000000' }).expect(200);
    await http.post(`/v1/admin/contracts/accounts/${ref}/guarantors`).set(as('uw')).send({ fullName: 'Gbenga G', phone: '08093334444', relationship: 'uncle' }).expect(201);
    await http.post(`/v1/admin/lending/accounts/${ref}/school`).set(as('both')).send({ ...SCHOOL, termLabel: '2026/27 third term' }).expect(200);
    const c = (await http.post(`/v1/admin/contracts/accounts/${ref}/issue`).set(as('uw')).expect(201)).body.contractId;
    const b = await signOverHttp('+2348091112222', 'device-borrower-school-2');
    expect(b.status, JSON.stringify(b.body)).toBe(200);
    expect((await signOverHttp('+2348093334444', 'device-guarantor-school-2')).status).toBe(200);
    await http.post(`/v1/admin/contracts/${c}/countersign`).set(as('mgr')).expect(200);
    const deposit = (20000000n * BigInt(r.body.terms.depositBps)) / 10000n;
    await http.post('/v1/admin/payments/sandbox/simulate').set(as('fin')).send({ accountNumber: a.body.repaymentAccount.accountNumber, amountKobo: deposit.toString() }).expect(200);
    await http.post(`/v1/admin/lending/accounts/${ref}/activate`).set(as('mgr')).send({}).expect(200);
    await http.post(`/v1/admin/lending/accounts/${ref}/school/confirm`).set(as('mgr')).send({ how: 'Visited the school office and saw the account on their letterhead' }).expect(200);
    const same = await http.post(`/v1/admin/lending/accounts/${ref}/school/paid`).set(as('both')).send({ transferReference: 'TRF-0100' }).expect(403);
    expect(same.body.error).toBe('same_person');
    // a transfer reference cannot be used twice
    const dup = await http.post(`/v1/admin/lending/accounts/${ref}/school/paid`).set(as('fin')).send({ transferReference: 'TRF-0001' }).expect(409);
    expect(dup.body.error).toBe('duplicate_reference');
    await http.post(`/v1/admin/lending/accounts/${ref}/school/paid`).set(as('fin')).send({ transferReference: 'TRF-0100' }).expect(200);
  });
});
