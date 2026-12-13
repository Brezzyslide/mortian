import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { SandboxCollections, SandboxMessaging } from '@project/adapters';
import { createTestDatabase, type TestDatabase } from '@project/db';
import { base32Decode, hotp, IdentityService, totpStep, type STAFF_ROLES } from '@project/identity';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/main.js';

/** The in-app loan application over HTTP, switched on as in staging and production (the ID check has its own suite). */
const messaging = new SandboxMessaging();
let db: TestDatabase;
let app: INestApplication;
let http: ReturnType<typeof request>;
const tokens: Record<string, string> = {};

const config = loadConfig({
  APP_ENV: 'test',
  DATABASE_URL: process.env.DATABASE_URL,
  AUTH_JWT_SECRET: randomBytes(32).toString('base64'),
  AUTH_OTP_PEPPER: randomBytes(32).toString('base64'),
  AUTH_FIELD_KEY: randomBytes(32).toString('base64'),
  REQUIRE_SIGNED_CONTRACT: 'false',
  REQUIRE_ID_CHECK: 'false', // covered in customer-id.e2e
  REQUIRE_BVN: 'false',
  COLLECTIONS_WEBHOOK_SECRET: 'e2e-application-secret-1',
  SIGNING_BASE_URL: 'https://app.test/sign/',
});
const bearer = (who: string) => ({ Authorization: `Bearer ${tokens[who]}` });
const jpeg = (tag: string) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`photo ${tag}`)]);

async function staff(name: string, roles: (typeof STAFF_ROLES)[number][]) {
  const email = `${name}@example.com`;
  const password = `${name}-password-123`;
  await app.get(IdentityService).createStaffMember({ email, fullName: name, password, roles, grantedBy: null });
  const s1 = await http.post('/v1/auth/staff/login').send({ email, password });
  const s2 = await http.post('/v1/auth/staff/mfa').send({ challengeId: s1.body.challengeId, code: hotp(base32Decode(s1.body.enrolment.secret), totpStep(new Date())) });
  tokens[name] = s2.body.accessToken;
}

async function customer(name: string, local: string) {
  const r1 = await http.post('/v1/auth/otp/request').send({ phone: local });
  const code = messaging.lastTo(`+234${local.slice(1)}`)!.vars['code'];
  const r2 = await http.post('/v1/auth/otp/verify').send({ challengeId: r1.body.challengeId, code });
  tokens[name] = r2.body.accessToken;
}

const upload = (who: string, kind: string, tag: string, headers: Record<string, string> = {}) => {
  let r = http.post(`/v1/me/documents?kind=${kind}`).set(bearer(who)).set('content-type', 'image/jpeg');
  for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
  return r.send(jpeg(tag));
};
const review = (who: string, id: string, body: Record<string, unknown>) => http.post(`/v1/admin/documents/${id}/review`).set(bearer(who)).send(body);

beforeAll(async () => {
  db = await createTestDatabase();
  app = await createApp(config, { pool: db.pool, messaging, collections: new SandboxCollections(config.COLLECTIONS_WEBHOOK_SECRET) });
  await app.init();
  http = request(app.getHttpServer());
  await staff('root', ['super_admin']);
  await staff('uw', ['underwriter']);
  await staff('mgr', ['manager']);
  await customer('ada', '08051112222');
  await customer('eve', '08051113333');
  await http.post('/v1/admin/lending/tiers/seed-placeholders').set(bearer('root')).expect(200);
  await http.post('/v1/admin/contracts/seed-placeholder-template').set(bearer('root')).expect(200);
  await http.post('/v1/admin/lending/products/phone_financing/live').set(bearer('root')).send({ live: true }).expect(200);
  await http.post('/v1/me/profile').set(bearer('ada')).send({ fullName: 'Adaeze Okafor' }).expect(200);
});
afterAll(async () => {
  await app?.close();
  await db?.drop().catch(() => undefined);
});

const ANSWERS = {
  address: { line: '12 Ahmadu Bello Way', area: 'Mararaba', landmark: 'Opposite the motor park', lga: 'Karu', state: 'Nasarawa', yearsAtAddress: 3 },
  work: { type: 'trader', name: 'Ada Provisions', years: 5 },
  incomeBand: '150k_300k',
  rentBand: 'under_20k',
  otherLoans: [],
  repaymentSource: 'business_takings',
};
const PHONE = { make: 'Tecno', model: 'Spark 20', storage: '128GB', priceKobo: '45000000', sellerName: 'Banex Phones', sellerPhone: '08031234567' };
const FORM = {
  productCode: 'phone_financing',
  details: PHONE,
  guarantors: [{ name: 'Gbenga Okafor', phone: '08093334444', relationship: 'Brother', address: '4 Keffi Road, Masaka' }],
  declarations: { truthful: true, creditCheck: true, termsRead: true },
};

describe('loan application over HTTP', () => {
  let ref: string;

  it('the applicant gives their details once; the form is checked before anything is created', async () => {
    expect((await http.get('/v1/me/profile/applicant').set(bearer('ada')).expect(200)).body.profile).toBeNull();
    expect((await http.post('/v1/me/applications').set(bearer('ada')).send({ productCode: 'phone_financing' }).expect(409)).body.error).toBe('profile_missing');
    expect((await http.put('/v1/me/profile/applicant').set(bearer('ada')).send({ ...ANSWERS, incomeBand: 200000 }).expect(422)).body.message).toMatch(/monthly income/);
    const p = await http.put('/v1/me/profile/applicant').set(bearer('ada')).send(ANSWERS).expect(200);
    expect(p.body.profile.version).toBe(1);

    expect((await http.post('/v1/me/applications').set(bearer('ada')).send({ productCode: 'phone_financing' }).expect(409)).body.error).toBe('profile_changed');
    expect((await http.post('/v1/me/applications').set(bearer('ada')).send({ ...FORM, profileVersion: 1, guarantors: [] }).expect(422)).body.message).toMatch(/guarantor/);
    expect((await http.post('/v1/me/applications').set(bearer('ada')).send({ ...FORM, profileVersion: 1, declarations: {} }).expect(422)).body.message).toMatch(/declaration/);
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM finance_account`)).rows[0].n).toBe(0);

    const a = await http.post('/v1/me/applications').set(bearer('ada')).send({ ...FORM, profileVersion: 1 }).expect(201);
    ref = a.body.reference;
    const mine = await http.get(`/v1/me/applications/${ref}`).set(bearer('ada')).expect(200);
    expect(mine.body).toMatchObject({ complete: false, items: { profile: { state: 'pending' } }, documents: [{ kind: 'purchase_quote', state: 'missing' }] });
    await http.get(`/v1/me/applications/${ref}`).set(bearer('eve')).expect(404);
    await http.put(`/v1/me/applications/${ref}`).set(bearer('eve')).send({ details: PHONE }).expect(404);
  });

  it("the seller's quote belongs to the application", async () => {
    expect((await upload('ada', 'purchase_quote', 'q0').expect(422)).body.error).toBe('invalid_details');
    await http.post(`/v1/me/documents?kind=purchase_quote&application=FA-999999`).set(bearer('ada')).set('content-type', 'image/jpeg').send(jpeg('q1')).expect(404);
    const q = await http.post(`/v1/me/documents?kind=purchase_quote&application=${ref}`).set(bearer('ada')).set('content-type', 'image/jpeg').send(jpeg('q2')).expect(201);
    expect(q.body.financeAccountId).toEqual(expect.any(String));
  });

  it('staff review each part with affordability alongside; the applicant fixes only what was rejected', async () => {
    const refused = await http.post(`/v1/admin/lending/accounts/${ref}/approve`).set(bearer('uw')).send({ tier: 'B', assetPriceKobo: '45000000' }).expect(409);
    expect(refused.body).toMatchObject({ error: 'application_incomplete' });

    const view = await http.get(`/v1/admin/lending/accounts/${ref}/application`).set(bearer('uw')).expect(200);
    expect(view.body.profile.answers.incomeBand).toBe('150k_300k');
    expect(view.body.guarantors[0]).toMatchObject({ name: 'Gbenga Okafor', enteredBy: 'applicant' });
    await http.get(`/v1/admin/lending/accounts/${ref}/application`).set(bearer('ada')).expect(403);
    const afford = await http.get(`/v1/admin/lending/accounts/${ref}/affordability?tier=B&price=45000000`).set(bearer('uw')).expect(200);
    expect(afford.body).toMatchObject({ incomeLowerEdgeKobo: '15000000', thresholdBps: 4000, warn: expect.any(Boolean) });

    await http.post(`/v1/admin/lending/accounts/${ref}/application/review`).set(bearer('uw')).send({ item: 'details', decision: 'rejected' }).expect(422);
    await http.post(`/v1/admin/lending/accounts/${ref}/application/review`).set(bearer('uw')).send({ item: 'profile', decision: 'accepted' }).expect(200);
    await http.post(`/v1/admin/lending/accounts/${ref}/application/review`).set(bearer('uw')).send({ item: 'details', decision: 'rejected', note: 'The quote says 64GB' }).expect(200);
    expect((await http.get(`/v1/me/applications/${ref}`).set(bearer('ada')).expect(200)).body.items.details).toMatchObject({ state: 'rejected', note: 'The quote says 64GB' });

    await http.put('/v1/me/profile/applicant').set(bearer('ada')).send({ ...ANSWERS, rentBand: 'none' }).expect(200);
    expect((await http.put(`/v1/me/applications/${ref}`).set(bearer('ada')).send({ profileVersion: 2 }).expect(409)).body.error).toBe('item_accepted');
    const fixed = await http.put(`/v1/me/applications/${ref}`).set(bearer('ada')).send({ details: { ...PHONE, storage: '64GB' } }).expect(200);
    expect(fixed.body.items.details.state).toBe('pending');

    for (const item of ['details', 'guarantors']) {
      await http.post(`/v1/admin/lending/accounts/${ref}/application/review`).set(bearer('uw')).send({ item, decision: 'accepted' }).expect(200);
    }
    const docs = (await http.get(`/v1/admin/lending/accounts/${ref}/documents`).set(bearer('uw')).expect(200)).body.documents as { id: string; kind: string }[];
    await review('uw', docs.find((d) => d.kind === 'purchase_quote')!.id, { decision: 'accepted' }).expect(200);

    const approved = await http.post(`/v1/admin/lending/accounts/${ref}/approve`).set(bearer('uw')).send({ tier: 'B', assetPriceKobo: '45000000' });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect((await http.put(`/v1/me/applications/${ref}`).set(bearer('ada')).send({ guarantors: FORM.guarantors }).expect(409)).body.error).toBe('invalid_status');
  });

  it('the agreement carries the address as approved', async () => {
    await http.put('/v1/me/profile/applicant').set(bearer('ada')).send({ ...ANSWERS, address: { ...ANSWERS.address, line: '99 Somewhere Else' } }).expect(200);
    const issued = await http.post(`/v1/admin/contracts/accounts/${ref}/issue`).set(bearer('uw'));
    expect(issued.status, JSON.stringify(issued.body)).toBe(201);
    const text = (await db.pool.query('SELECT rendered_text FROM contract WHERE id = $1', [issued.body.contractId])).rows[0].rendered_text as string;
    expect(text).toContain('of 12 Ahmadu Bello Way, Mararaba (near Opposite the motor park), Karu, Nasarawa');
    expect(text).not.toContain('99 Somewhere Else');
  });
});
