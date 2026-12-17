import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { SandboxCheckout, SandboxCollections, SandboxMessaging } from '@project/adapters';
import { createTestDatabase, type TestDatabase } from '@project/db';
import { base32Decode, hotp, IdentityService, totpStep, type STAFF_ROLES } from '@project/identity';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/main.js';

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
  REQUIRE_SIGNED_CONTRACT: 'false', // these suites cover lending, not signing (see contracts.e2e)
  REQUIRE_BVN: 'false', // BVN at application is covered in bvn.e2e
  COLLECTIONS_WEBHOOK_SECRET: 'e2e-dispatch-secret-1',
});

const bearer = (who: string) => ({ Authorization: `Bearer ${tokens[who]}` });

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

async function customer(name: string, local: string) {
  const r1 = await http.post('/v1/auth/otp/request').send({ phone: local });
  const code = messaging.lastTo(`+234${local.slice(1)}`)!.vars['code'];
  const r2 = await http.post('/v1/auth/otp/verify').send({ challengeId: r1.body.challengeId, code });
  tokens[name] = r2.body.accessToken;
}

beforeAll(async () => {
  db = await createTestDatabase();
  app = await createApp(config, { pool: db.pool, messaging, collections: new SandboxCollections(config.COLLECTIONS_WEBHOOK_SECRET) });
  await app.init();
  http = request(app.getHttpServer());
  await staff('root', ['super_admin']);
  await staff('uw', ['underwriter']);
  await staff('mgr', ['manager']);
  await staff('fin', ['finance']);
  await staff('ops', ['dispatch_ops']);
  await staff('col', ['collections']);
  await customer('rider', '08061234567');
  await customer('other', '08067654321');
  await customer('sender', '08069990001');
});
afterAll(async () => {
  await app?.close();
  await db?.drop().catch(() => undefined);
});


const MARARABA = { lat: 9.0333, lng: 7.5833, address: 'Mararaba main market' };
const PARCEL = { size: 'small', category: 'documents', declaredValueKobo: '2000000', fragile: false, prohibitedListVersion: 1, prohibitedConfirmed: true };
/** The rider's camera photo of the parcel, as the app sends it. */
const photo = (ref: string, stage: 'pickup' | 'dropoff') =>
  http
    .post(`/v1/rider/jobs/${ref}/photos?stage=${stage}`)
    .set(bearer('rider'))
    .set('content-type', 'image/jpeg')
    .set('x-capture-at', new Date().toISOString())
    .set('x-capture-lat', '9.034')
    .set('x-capture-lng', '7.584')
    .send(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`${ref}-${stage}`)]))
    .expect(201);
const KARU = { lat: 9.0167, lng: 7.5667, address: 'Karu site, plot 12' };
const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('licence photo')]);

describe('dispatch over HTTP', () => {
  let ref: string;
  let pickupCode: string;
  let deliveryCode: string;

  it('is closed until switched live and priced', async () => {
    expect((await http.get('/v1/me/dispatch').set(bearer('sender')).expect(200)).body).toEqual({ live: false });
    await http.get('/v1/me/dispatch').set(bearer('ops')).expect(403);
    const closed = await http.post('/v1/me/dispatch/quotes').set(bearer('sender')).send({ pickup: MARARABA, dropoff: KARU }).expect(503);
    expect(closed.body.error).toBe('not_live');
    await http.post('/v1/admin/lending/products/dispatch/live').set(bearer('root')).send({ live: true }).expect(200);
    expect((await http.post('/v1/me/dispatch/quotes').set(bearer('sender')).send({ pickup: MARARABA, dropoff: KARU }).expect(503)).body.error).toBe('no_pricing');
    await http.post('/v1/admin/dispatch/pricing/seed-placeholder').set(bearer('mgr')).expect(403);
    await http.post('/v1/admin/dispatch/pricing/seed-placeholder').set(bearer('root')).expect(201);
    expect((await http.get('/v1/admin/dispatch/pricing').set(bearer('ops')).expect(200)).body.pricing).toMatchObject({ commissionBps: 2000, isPlaceholder: true });
  });

  it('a restricted zone refuses quotes inside it; dispatch staff keep the list, finance can only read it', async () => {
    const square = [[9.05, 7.48], [9.05, 7.52], [9.09, 7.52], [9.09, 7.48]];
    const zone = { name: 'Central Area', polygon: square, sourceNote: 'Test boundary, not real' };
    await http.post('/v1/admin/dispatch/zones').set(bearer('fin')).send(zone).expect(403);
    await http.get('/v1/admin/dispatch/zones').set(bearer('fin')).expect(200);
    expect((await http.post('/v1/admin/dispatch/zones').set(bearer('ops')).send({ ...zone, polygon: [[9.0, 7.4], [9.1, 7.5], [9.2, 7.6]] /* a line, not an area */ }).expect(422)).body.error).toBe('invalid');
    const z = (await http.post('/v1/admin/dispatch/zones').set(bearer('ops')).send(zone).expect(201)).body;
    const inside = { lat: 9.07, lng: 7.5, address: 'Central Area, by the bank' };
    const refused = await http.post('/v1/me/dispatch/quotes').set(bearer('sender')).send({ pickup: inside, dropoff: KARU }).expect(422);
    expect(refused.body).toMatchObject({ error: 'restricted_zone', message: expect.stringContaining('Central Area') });
    await http.post('/v1/me/dispatch/quotes').set(bearer('sender')).send({ pickup: MARARABA, dropoff: KARU }).expect(201);
    await http.delete(`/v1/admin/dispatch/zones/${z.zoneKey}`).set(bearer('ops')).send({ version: z.version, reason: 'Test zone removed' }).expect(204);
    expect((await http.get('/v1/admin/dispatch/zones').set(bearer('ops')).expect(200)).body.zones).toEqual([]);
  });

  it('a customer books and pays in the app; the signed payment webhook releases the job', async () => {
    const q = await http.post('/v1/me/dispatch/quotes').set(bearer('sender')).send({ pickup: MARARABA, dropoff: KARU }).expect(201);
    await http.post('/v1/me/dispatch/quotes').set(bearer('uw')).send({ pickup: MARARABA, dropoff: KARU }).expect(403);
    await http
      .post('/v1/me/dispatch/jobs')
      .set(bearer('sender'))
      .send({ quoteId: q.body.quoteId, paymentMethod: 'in_app', recipientName: 'Ada Recipient', recipientPhone: '0803 555 0101', packageNote: 'Documents in an envelope' })
      .expect(422);
    expect(q.body).toMatchObject({ liabilityCapKobo: '5000000', prohibitedItems: { version: 1, items: expect.arrayContaining(['Alcohol']) } });
    expect((await http.post('/v1/me/dispatch/jobs').set(bearer('sender')).send({ quoteId: q.body.quoteId, paymentMethod: 'in_app', recipientName: 'Ada Recipient', recipientPhone: '0803 555 0101', parcel: { ...PARCEL, prohibitedConfirmed: false } }).expect(422)).body.error).toBe('prohibited_not_confirmed');
    const over = await http.post('/v1/me/dispatch/jobs').set(bearer('sender')).send({ quoteId: q.body.quoteId, paymentMethod: 'in_app', recipientName: 'Ada Recipient', recipientPhone: '0803 555 0101', parcel: { ...PARCEL, declaredValueKobo: '6000000' } }).expect(422);
    expect(over.body).toMatchObject({ error: 'over_liability_cap', liabilityCapKobo: '5000000' });
    const b = await http
      .post('/v1/me/dispatch/jobs')
      .set(bearer('sender'))
      .send({ quoteId: q.body.quoteId, paymentMethod: 'in_app', recipientName: 'Ada Recipient', recipientPhone: '0803 555 0101', packageNote: 'Documents in an envelope', parcel: PARCEL })
      .expect(201);
    expect(b.body.parcel).toMatchObject({ size: 'small', category: 'documents', prohibitedListVersion: 1 });
    ref = b.body.reference;
    expect(b.body).toMatchObject({ status: 'awaiting_payment', fareKobo: q.body.fareKobo, payUrl: expect.stringContaining(ref) });
    expect((await http.get('/v1/me/dispatch').set(bearer('sender')).expect(200)).body).toEqual({ live: true });
    // The link is kept, so a customer who left the page can still pay.
    expect((await http.get(`/v1/me/dispatch/jobs/${ref}`).set(bearer('sender')).expect(200)).body.payUrl).toBe(b.body.payUrl);
    pickupCode = b.body.pickupCode;
    deliveryCode = b.body.deliveryCode;
    await http.get(`/v1/me/dispatch/jobs/${ref}`).set(bearer('other')).expect(404);

    const hook = new SandboxCheckout(config.COLLECTIONS_WEBHOOK_SECRET).buildWebhook({ reference: ref, amountKobo: q.body.fareKobo, paidAt: new Date().toISOString(), eventId: 'evt-http-1' });
    const send = () => {
      let r = http.post('/v1/webhooks/checkout/sandbox');
      for (const [k, v] of Object.entries(hook.headers)) r = r.set(k, v);
      return r.send(hook.body.toString());
    };
    expect((await send().expect(200)).body).toEqual({ received: true, outcome: 'paid' });
    expect((await send().expect(200)).body).toEqual({ received: true, outcome: 'duplicate' });
    let forged = http.post('/v1/webhooks/checkout/sandbox');
    for (const [k, v] of Object.entries(hook.headers)) forged = forged.set(k, v);
    await forged.send(hook.body.toString().replace('evt-http-1', 'evt-http-2')).expect(401);
    const paid = (await http.get(`/v1/me/dispatch/jobs/${ref}`).set(bearer('sender')).expect(200)).body;
    expect(paid.status).toBe('searching');
    expect(paid.payUrl).toBeNull(); // paid: the link is no longer offered
  });

  it('a rider completes onboarding in the app, staff approve each item, then they take, pick up and deliver the job', async () => {
    await http.get('/v1/rider/jobs/available').set(bearer('rider')).expect(404);
    await http.post('/v1/me/rider').set(bearer('rider')).send({ kind: 'own_bike' }).expect(201);
    const pending = await http.get('/v1/admin/dispatch/riders?status=pending').set(bearer('ops')).expect(200);
    const me = pending.body.riders[0];
    expect(me).toMatchObject({ status: 'pending', licenceAccepted: false });
    const refused = await http.post(`/v1/admin/dispatch/riders/${me.personId}/decision`).set(bearer('ops')).send({ decision: 'active', note: 'looks fine' }).expect(409);
    expect(refused.body.error).toBe('onboarding_incomplete');

    // The rider's details: agreements must be ticked.
    const profile = {
      addressLine: '4 Ada Close', area: 'Mararaba', landmark: 'Opposite the mosque', lga: 'Karu', state: 'Nasarawa',
      yearsRiding: 4, dispatchBefore: false, androidPhone: true,
      guarantor: { name: 'Musa Bello', phone: '08031112222', relationship: 'Uncle', address: '6 Ada Close' },
      emergency: { name: 'Amina Bello', phone: '08033334444', relationship: 'Sister' },
      acceptTerms: true, acceptLocation: true,
    };
    await http.put('/v1/me/rider/profile').set(bearer('rider')).send({ ...profile, acceptTerms: false }).expect(400);
    await http.put('/v1/me/rider/profile').set(bearer('rider')).send(profile).expect(204);
    await http.put('/v1/me/rider/vehicle').set(bearer('rider')).send({ plate: 'KRU 123 AB', make: 'Bajaj', model: 'Boxer', year: 2022, colour: 'Red', hasBox: true }).expect(204);

    // Documents: numbers and dates in headers (never the URL); photos from the camera step.
    const up = (kind: string, headers: Record<string, string>, tag: string) => {
      let r = http.post(`/v1/me/documents?kind=${kind}`).set(bearer('rider')).set('content-type', 'image/jpeg');
      for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
      return r.send(Buffer.concat([jpeg, Buffer.from(tag)]));
    };
    expect((await up('drivers_licence', {}, 'l0').expect(422)).body.error).toBe('invalid_details');
    expect((await up('bike_front', {}, 'f0').expect(422)).body.error).toBe('camera_required');
    const ids: string[] = [];
    const papers = { 'x-document-expires': '2030-06-30' };
    ids.push((await up('drivers_licence', { ...papers, 'x-document-number': 'ABJ12345678', 'x-document-name': encodeURIComponent('Ìbùkún Adé') }, 'l1').expect(201)).body.id);
    ids.push((await up('motorcycle_insurance', { ...papers, 'x-document-number': 'POL-998877' }, 'i1').expect(201)).body.id);
    ids.push((await up('vehicle_licence', { ...papers, 'x-document-number': 'VL-445566' }, 'v1').expect(201)).body.id);
    const cam = { 'x-capture-at': new Date().toISOString(), 'x-capture-lat': '9.0333', 'x-capture-lng': '7.5833' };
    for (const k of ['bike_front', 'bike_left', 'bike_right', 'bike_tyres', 'bike_with_rider']) ids.push((await up(k, cam, k).expect(201)).body.id);

    const mine = await http.get('/v1/me/rider/onboarding').set(bearer('rider')).expect(200);
    expect(mine.body).toMatchObject({ kind: 'own_bike', complete: false });
    expect(mine.body.items.find((i: { key: string }) => i.key === 'drivers_licence')).toMatchObject({ state: 'submitted' });

    // Dispatch staff review the rider's items; finance cannot.
    await http.get(`/v1/admin/dispatch/riders/${me.personId}/onboarding`).set(bearer('fin')).expect(403);
    const review = await http.get(`/v1/admin/dispatch/riders/${me.personId}/onboarding`).set(bearer('ops')).expect(200);
    expect(review.body.vehicle).toMatchObject({ plate: 'KRU123AB' });
    expect(review.body.documents.find((d: { kind: string }) => d.kind === 'drivers_licence')).toMatchObject({ numberLast4: '5678', expiresOn: '2030-06-30' });
    expect(JSON.stringify(review.body)).not.toContain('ABJ12345678');
    await http.get(`/v1/admin/dispatch/riders/${me.personId}/documents/${ids[0]}/file`).set(bearer('ops')).expect(200);
    await http.post(`/v1/admin/dispatch/riders/${me.personId}/documents/${ids[0]}/review`).set(bearer('ops')).send({ decision: 'rejected', note: 'no' }).expect(400);
    for (const id of ids) await http.post(`/v1/admin/dispatch/riders/${me.personId}/documents/${id}/review`).set(bearer('ops')).send({ decision: 'accepted' }).expect(200);

    await http.post(`/v1/admin/dispatch/riders/${me.personId}/decision`).set(bearer('fin')).send({ decision: 'active', note: 'looks fine' }).expect(403);
    await http.post(`/v1/admin/dispatch/riders/${me.personId}/decision`).set(bearer('ops')).send({ decision: 'active', note: 'All items checked' }).expect(204);

    await http.post('/v1/rider/online').set(bearer('rider')).send({ online: true, lat: 9.035, lng: 7.585 }).expect(204);
    const avail = await http.get('/v1/rider/jobs/available').set(bearer('rider')).expect(200);
    const seen = avail.body.jobs.find((j: { reference: string }) => j.reference === ref);
    expect(seen).toMatchObject({ paymentMethod: 'in_app', pickupAddress: MARARABA.address, parcel: { size: 'small', category: 'documents', fragile: false } });
    expect(seen).not.toHaveProperty('recipientPhone');

    await http.post(`/v1/rider/jobs/${ref}/accept`).set(bearer('rider')).expect(200);
    const current = await http.get('/v1/rider/jobs/current').set(bearer('rider')).expect(200);
    expect(current.body.job).toMatchObject({ reference: ref, status: 'accepted', recipientPhone: null, packageNote: 'Documents in an envelope' });

    expect((await http.post(`/v1/rider/jobs/${ref}/pickup`).set(bearer('rider')).send({ code: pickupCode, lat: MARARABA.lat, lng: MARARABA.lng }).expect(422)).body.error).toBe('photo_required');
    await photo(ref, 'pickup');
    const wrong = await http.post(`/v1/rider/jobs/${ref}/pickup`).set(bearer('rider')).send({ code: '000000', lat: MARARABA.lat, lng: MARARABA.lng }).expect(422);
    expect(wrong.body.error).toBe('code_invalid');
    await http.post(`/v1/rider/jobs/${ref}/pickup`).set(bearer('rider')).send({ code: pickupCode, lat: MARARABA.lat, lng: MARARABA.lng }).expect(200);
    expect(messaging.sent.find((m) => m.templateId === 'dispatch_delivery_code')).toMatchObject({ to: '+2348035550101', vars: { code: deliveryCode } });
    await photo(ref, 'dropoff');
    const done = await http.post(`/v1/rider/jobs/${ref}/deliver`).set(bearer('rider')).send({ code: deliveryCode, lat: KARU.lat, lng: KARU.lng }).expect(200);
    expect(done.body).toMatchObject({ status: 'delivered', collectCashKobo: '0', flaggedFarFromDropoff: false });

    const e = await http.get('/v1/rider/earnings').set(bearer('rider')).expect(200);
    expect(e.body.balanceKobo).toBe(done.body.earningKobo);
    expect(e.body.entries[0]).toMatchObject({ side: 'credit', amountKobo: done.body.earningKobo });
  });

  it('operations see every job and its history; the customer cannot cancel a delivered job', async () => {
    const list = await http.get('/v1/admin/dispatch/jobs?status=delivered').set(bearer('ops')).expect(200);
    expect(list.body.jobs.map((j: { reference: string }) => j.reference)).toContain(ref);
    const ev = await http.get(`/v1/admin/dispatch/jobs/${ref}/events`).set(bearer('fin')).expect(200);
    expect(ev.body.events.map((x: { kind: string }) => x.kind)).toEqual(['booked', 'paid', 'accepted', 'photo_pickup', 'picked_up', 'photo_dropoff', 'delivered']);
    const photos = (await http.get(`/v1/admin/dispatch/jobs/${ref}/photos`).set(bearer('ops')).expect(200)).body.photos;
    expect(photos.map((x: { stage: string }) => x.stage).sort()).toEqual(['dropoff', 'pickup']);
    const file = await http.get(`/v1/admin/dispatch/jobs/${ref}/photos/${photos[0].id}`).set(bearer('ops')).expect(200);
    expect(file.headers['content-type']).toBe('image/jpeg');
    await http.get(`/v1/admin/dispatch/jobs/${ref}/photos`).set(bearer('sender')).expect(403);
    // The sender sees the proof: both photos and the confirmation, and can open the photos of their own delivery only.
    const view = (await http.get(`/v1/me/dispatch/jobs/${ref}`).set(bearer('sender')).expect(200)).body;
    expect(view.proof).toMatchObject({ pickupPhoto: { id: expect.any(String) }, dropoffPhoto: { id: expect.any(String) }, confirmedWithCodeAt: expect.any(String) });
    const mine = await http.get(`/v1/me/dispatch/jobs/${ref}/photos/${view.proof.dropoffPhoto.id}`).set(bearer('sender')).expect(200);
    expect(mine.headers['content-type']).toBe('image/jpeg');
    await http.get(`/v1/me/dispatch/jobs/${ref}/photos/${view.proof.dropoffPhoto.id}`).set(bearer('rider')).expect(404);
    // The sender hears in the app, not by SMS.
    await new Promise((r) => setTimeout(r, 50));
    expect(messaging.sent.find((m) => m.templateId === 'push_job_delivered' && m.vars['reference'] === ref)).toMatchObject({ channel: 'push', vars: { recipient: expect.any(String) } });
    expect(messaging.sent.some((m) => m.channel === 'sms' && m.vars['reference'] === ref && m.templateId !== 'dispatch_delivery_code')).toBe(false);
    await http.get('/v1/admin/dispatch/jobs').set(bearer('rider')).expect(403);
    expect((await http.post(`/v1/me/dispatch/jobs/${ref}/cancel`).set(bearer('sender')).send({ reason: 'too late' }).expect(409)).body.error).toBe('invalid_status');
  });
});

describe('a rider paying back commission owed from cash jobs, over HTTP', () => {
  let personId: string;
  let riderRef: string;

  it('staff see what the rider owes', async () => {
    const me = await http.get('/v1/me/rider').set(bearer('rider')).expect(200);
    riderRef = me.body.reference;
    personId = (await http.get('/v1/admin/dispatch/riders?status=active').set(bearer('ops')).expect(200)).body.riders.find((r: { reference: string }) => r.reference === riderRef).personId;
    // Earlier cash jobs: commission owed well beyond what the rider has earned in the app.
    const earned = BigInt((await http.get('/v1/rider/earnings').set(bearer('rider')).expect(200)).body.balanceKobo);
    const { postEntry } = await import('@project/ledger');
    await postEntry(db.pool, {
      idempotencyKey: `e2e-debt:${riderRef}`,
      source: 'system',
      actorId: 'test',
      occurredAt: new Date(),
      description: 'earlier cash commissions',
      lines: [
        { account: `dsp:rider:${riderRef}`, side: 'debit', amount: (earned + 900_000n) as never },
        { account: 'dsp:income:commission', side: 'credit', amount: (earned + 900_000n) as never },
      ],
    });
    const d = await http.get(`/v1/admin/dispatch/riders/${personId}/debt`).set(bearer('ops')).expect(200);
    expect(d.body).toMatchObject({ riderRef, owedKobo: '900000', settlements: [] });
    await http.get(`/v1/admin/dispatch/riders/${personId}/debt`).set(bearer('uw')).expect(403);
    await http.get(`/v1/admin/dispatch/riders/${personId}/debt`).set(bearer('rider')).expect(403);
  });

  it('a payment link, paid through the (sandbox) checkout, reduces the debt', async () => {
    await http.post(`/v1/admin/dispatch/riders/${personId}/settlement-link`).set(bearer('ops')).send({ amountKobo: '900001' }).expect(400);
    const link = await http.post(`/v1/admin/dispatch/riders/${personId}/settlement-link`).set(bearer('ops')).send({ amountKobo: '500000' }).expect(201);
    expect(link.body).toMatchObject({ amountKobo: '500000', reference: expect.stringMatching(/^RS-\d{6}$/) });
    expect(messaging.sent.find((m) => m.templateId === 'push_commission_link')).toMatchObject({ channel: 'push', to: personId, vars: { amount: '₦5,000.00', reference: link.body.reference } });
    expect((await http.post(`/v1/admin/dispatch/riders/${personId}/settlement-link`).set(bearer('fin')).send({}).expect(409)).body.error).toBe('link_open');
    await http.post('/v1/admin/payments/sandbox/checkout').set(bearer('ops')).send({ reference: link.body.reference, amountKobo: '500000' }).expect(403);
    const paid = await http.post('/v1/admin/payments/sandbox/checkout').set(bearer('fin')).send({ reference: link.body.reference, amountKobo: '500000' }).expect(200);
    expect(paid.body).toMatchObject({ outcome: 'settled', reference: link.body.reference });
    expect((await http.get(`/v1/admin/dispatch/riders/${personId}/debt`).set(bearer('fin')).expect(200)).body.owedKobo).toBe('400000');
  });

  it('only finance records cash handed in at the office, once per receipt, never more than owed', async () => {
    await http.post(`/v1/admin/dispatch/riders/${personId}/office-cash`).set(bearer('ops')).send({ amountKobo: '100000', receiptNumber: 'RCPT-77' }).expect(403);
    await http.post(`/v1/admin/dispatch/riders/${personId}/office-cash`).set(bearer('fin')).send({ amountKobo: '400001', receiptNumber: 'RCPT-77' }).expect(400);
    await http.post(`/v1/admin/dispatch/riders/${personId}/office-cash`).set(bearer('fin')).send({ amountKobo: '100000', receiptNumber: 'bad receipt!' }).expect(400);
    const r = await http.post(`/v1/admin/dispatch/riders/${personId}/office-cash`).set(bearer('fin')).send({ amountKobo: '400000', receiptNumber: 'RCPT-77' }).expect(201);
    expect(r.body).toMatchObject({ method: 'office_cash', status: 'paid', receiptNumber: 'RCPT-77' });
    const d = await http.get(`/v1/admin/dispatch/riders/${personId}/debt`).set(bearer('fin')).expect(200);
    expect(d.body.owedKobo).toBe('0');
    expect(d.body.settlements.map((s: { method: string }) => s.method)).toEqual(['office_cash', 'link']);
    await http.post(`/v1/admin/dispatch/riders/${personId}/office-cash`).set(bearer('fin')).send({ amountKobo: '1', receiptNumber: 'RCPT-78' }).expect(409);
  });

  it('finance banks the office cash; a manager confirms it against the bank statement', async () => {
    const before = (await http.get('/v1/admin/dispatch/office-cash').set(bearer('mgr')).expect(200)).body;
    expect(before.heldKobo).toBe('400000');
    expect(before.receipts.map((r: { receiptNumber: string }) => r.receiptNumber)).toContain('RCPT-77');
    await http.get('/v1/admin/dispatch/office-cash').set(bearer('ops')).expect(403);
    const today = new Date(Date.now() + 3_600_000).toISOString().slice(0, 10);
    const body = { amountKobo: '400000', depositSlip: 'SLIP-77', bankName: 'Sandbox Bank', bankedOn: today };
    await http.post('/v1/admin/dispatch/office-cash/deposits').set(bearer('mgr')).send(body).expect(403);
    const over = await http.post('/v1/admin/dispatch/office-cash/deposits').set(bearer('fin')).send({ ...body, amountKobo: '400001' }).expect(409);
    expect(over.body.error).toBe('more_than_held');
    const d = await http.post('/v1/admin/dispatch/office-cash/deposits').set(bearer('fin')).send(body).expect(201);
    expect(d.body).toMatchObject({ reference: expect.stringMatching(/^OD-\d{6}$/), amountKobo: '400000', confirmedAt: null });
    await http.post(`/v1/admin/dispatch/office-cash/deposits/${d.body.reference}/confirm`).set(bearer('fin')).expect(403);
    const ok = await http.post(`/v1/admin/dispatch/office-cash/deposits/${d.body.reference}/confirm`).set(bearer('mgr')).expect(200);
    expect(ok.body.confirmedAt).not.toBeNull();
    const after = (await http.get('/v1/admin/dispatch/office-cash').set(bearer('fin')).expect(200)).body;
    expect(after).toMatchObject({ heldKobo: '0', unconfirmed: { count: 0, totalKobo: '0' } });
  });

  it('finance counts the cash; a difference waits for a manager who did not count', async () => {
    const match = await http.post('/v1/admin/dispatch/office-cash/counts').set(bearer('fin')).send({ countedKobo: '0' }).expect(201);
    expect(match.body.status).toBe('matched');
    await http.post('/v1/admin/dispatch/office-cash/counts').set(bearer('mgr')).send({ countedKobo: '0' }).expect(403);
    const noReason = await http.post('/v1/admin/dispatch/office-cash/counts').set(bearer('fin')).send({ countedKobo: '10000' }).expect(400);
    expect(noReason.body.error).toBe('invalid_input');
    const over = await http.post('/v1/admin/dispatch/office-cash/counts').set(bearer('fin')).send({ countedKobo: '10000', reason: 'Found ₦100 under the till' }).expect(201);
    expect(over.body).toMatchObject({ status: 'pending', differenceKobo: '10000' });
    await http.post(`/v1/admin/dispatch/office-cash/counts/${over.body.reference}/decision`).set(bearer('fin')).send({ decision: 'approved' }).expect(403);
    const ok = await http.post(`/v1/admin/dispatch/office-cash/counts/${over.body.reference}/decision`).set(bearer('mgr')).send({ decision: 'approved' }).expect(200);
    expect(ok.body.status).toBe('approved');
    const s = (await http.get('/v1/admin/dispatch/office-cash').set(bearer('fin')).expect(200)).body;
    expect(s.heldKobo).toBe('10000');
    expect(s.counts[0]).toMatchObject({ reference: over.body.reference, status: 'approved' });
  });
});

describe('refunds over HTTP', () => {
  it('a customer cancelling a paid delivery is refunded; finance sees it until the provider confirms', async () => {
    const q = await http.post('/v1/me/dispatch/quotes').set(bearer('sender')).send({ pickup: MARARABA, dropoff: KARU }).expect(201);
    const b = await http
      .post('/v1/me/dispatch/jobs')
      .set(bearer('sender'))
      .send({ quoteId: q.body.quoteId, paymentMethod: 'in_app', recipientName: 'Ada Recipient', recipientPhone: '0803 555 0101', parcel: PARCEL })
      .expect(201);
    await http.post('/v1/admin/payments/sandbox/checkout').set(bearer('fin')).send({ reference: b.body.reference, amountKobo: q.body.fareKobo }).expect(200);
    const c = await http.post(`/v1/me/dispatch/jobs/${b.body.reference}/cancel`).set(bearer('sender')).send({ reason: 'changed my mind' }).expect(200);
    expect(c.body).toMatchObject({ status: 'cancelled', refundKobo: q.body.fareKobo, refundStatus: 'processing' });
    expect((await http.get(`/v1/me/dispatch/jobs/${b.body.reference}`).set(bearer('sender')).expect(200)).body.refund).toMatchObject({ status: 'in_progress' });

    await http.get('/v1/admin/dispatch/refunds').set(bearer('rider')).expect(403);
    const open = await http.get('/v1/admin/dispatch/refunds').set(bearer('ops')).expect(200);
    const r = open.body.refunds.find((x: { jobReference: string }) => x.jobReference === b.body.reference);
    expect(r).toMatchObject({ status: 'processing', amountKobo: q.body.fareKobo });

    await http.post(`/v1/admin/dispatch/refunds/${r.reference}/retry`).set(bearer('ops')).expect(403);
    expect((await http.post(`/v1/admin/dispatch/refunds/${r.reference}/retry`).set(bearer('fin')).expect(200)).body.status).toBe('processing'); // no-op
    await http.post(`/v1/admin/dispatch/refunds/${r.reference}/resolve`).set(bearer('fin')).send({ providerRefundId: null, note: 'checked' }).expect(403);

    expect((await http.post('/v1/admin/payments/sandbox/refund-result').set(bearer('fin')).send({ reference: r.reference, outcome: 'processed' }).expect(200)).body).toMatchObject({ outcome: 'refunded' });
    expect((await http.get(`/v1/me/dispatch/jobs/${b.body.reference}`).set(bearer('sender')).expect(200)).body.refund).toMatchObject({ status: 'refunded' });
    expect((await http.get('/v1/admin/dispatch/refunds').set(bearer('fin')).expect(200)).body.refunds.some((x: { reference: string }) => x.reference === r.reference)).toBe(false);
    expect((await http.get('/v1/admin/dispatch/refunds?all=1').set(bearer('fin')).expect(200)).body.refunds.find((x: { reference: string }) => x.reference === r.reference)).toMatchObject({ status: 'processed' });
    await http.post('/v1/admin/payments/sandbox/refund-result').set(bearer('fin')).send({ reference: r.reference, outcome: 'failed' }).expect(400);
  });
});


describe('refusing a parcel at pickup, over HTTP', () => {
  it("the rider taps Can't carry this: prohibited pays the call-out fee and refunds the rest; staff edit the list", async () => {
    const list = (await http.get('/v1/dispatch/prohibited-items').set(bearer('sender')).expect(200)).body;
    expect(list.version).toBe(1);
    await http.put('/v1/admin/dispatch/prohibited-items').set(bearer('sender')).send({ items: ['Fireworks'] }).expect(403);
    const v2 = await http.put('/v1/admin/dispatch/prohibited-items').set(bearer('ops')).send({ items: [...list.items, 'Fireworks'] }).expect(200);
    expect(v2.body.version).toBe(2);

    const q = await http.post('/v1/me/dispatch/quotes').set(bearer('sender')).send({ pickup: MARARABA, dropoff: KARU }).expect(201);
    expect(q.body.prohibitedItems.items).toContain('Fireworks');
    expect((await http.post('/v1/me/dispatch/jobs').set(bearer('sender')).send({ quoteId: q.body.quoteId, paymentMethod: 'in_app', recipientName: 'Ada', recipientPhone: '08035550101', parcel: PARCEL }).expect(422)).body.error).toBe('prohibited_list_changed');
    const b = await http.post('/v1/me/dispatch/jobs').set(bearer('sender')).send({ quoteId: q.body.quoteId, paymentMethod: 'in_app', recipientName: 'Ada', recipientPhone: '08035550101', parcel: { ...PARCEL, prohibitedListVersion: 2 } }).expect(201);
    await http.post('/v1/admin/payments/sandbox/checkout').set(bearer('fin')).send({ reference: b.body.reference, amountKobo: q.body.fareKobo }).expect(200);
    await http.post(`/v1/rider/jobs/${b.body.reference}/accept`).set(bearer('rider')).expect(200);
    await http.post(`/v1/rider/jobs/${b.body.reference}/refuse`).set(bearer('rider')).send({ reason: 'because' }).expect(400);
    const r = await http.post(`/v1/rider/jobs/${b.body.reference}/refuse`).set(bearer('rider')).send({ reason: 'prohibited', note: 'It is a crate of beer' }).expect(200);
    expect(r.body).toMatchObject({ status: 'cancelled', calloutFeeKobo: '50000', refundKobo: (BigInt(q.body.fareKobo) - 50000n).toString() });
    const seen = (await http.get(`/v1/me/dispatch/jobs/${b.body.reference}`).set(bearer('sender')).expect(200)).body;
    expect(seen).toMatchObject({ status: 'cancelled', refused: { reason: 'prohibited', note: 'It is a crate of beer' }, refund: { status: 'in_progress' } });
  });
});
