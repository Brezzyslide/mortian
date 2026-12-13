import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { MemoryDocumentStore, SandboxCheckout, SandboxMessaging, SandboxRoutes } from '@project/adapters';
import { createTestDatabase, type TestDatabase } from '@project/db';
import { evaluateChecklist, type ChecklistDoc, PHOTO_GRACE_DAYS, PHOTO_REFRESH_DAYS, RIDER_TERMS_VERSION } from './onboarding.js';
import { DispatchService } from './service.js';
import { seedOnboardedRiderForTests } from './testing.js';

const DAY = 86_400_000;
const NOW = new Date('2026-12-01T09:00:00Z');
const doc = (kind: string, over: Partial<ChecklistDoc> = {}): ChecklistDoc => ({
  kind,
  status: 'accepted',
  expiresOn: null,
  capturedAt: null,
  uploadedAt: new Date(NOW.getTime() - DAY),
  reviewNote: null,
  ...over,
});
const photos = (capturedAt: Date) => ['bike_front', 'bike_left', 'bike_right', 'bike_tyres', 'bike_with_rider'].map((k) => doc(k, { capturedAt }));
const ownBikeDocs = (capturedAt = NOW) => [
  doc('drivers_licence', { expiresOn: '2027-06-01' }),
  doc('motorcycle_insurance', { expiresOn: '2027-06-01' }),
  doc('vehicle_licence', { expiresOn: '2027-06-01' }),
  ...photos(capturedAt),
];

describe('the checklist', () => {
  it('a financed rider needs their details and a licence; the bike is ours', () => {
    const c = evaluateChecklist('financed', true, false, [doc('drivers_licence', { expiresOn: '2027-01-01' })], NOW);
    expect(c.complete).toBe(true);
    expect(c.items.map((i) => i.key)).toEqual(['profile', 'drivers_licence']);
  });

  it('an own-bike rider needs bike details, insurance, vehicle licence and all five photos; roadworthiness is optional', () => {
    expect(evaluateChecklist('own_bike', true, true, ownBikeDocs(), NOW)).toMatchObject({ complete: true, missing: [] });
    expect(evaluateChecklist('own_bike', true, true, ownBikeDocs(), NOW).items.find((i) => i.key === 'roadworthiness')).toMatchObject({ required: false, state: 'missing' });
    const noInsurance = ownBikeDocs().filter((d) => d.kind !== 'motorcycle_insurance');
    expect(evaluateChecklist('own_bike', true, true, noInsurance, NOW).missing).toEqual(['motorcycle_insurance']);
    expect(evaluateChecklist('own_bike', true, false, ownBikeDocs(), NOW).missing).toEqual(['vehicle']);
    expect(evaluateChecklist('own_bike', false, true, ownBikeDocs(), NOW).missing).toEqual(['profile']);
  });

  it('an expired document does not count; it expires at the end of its date in Lagos', () => {
    const lastDay = evaluateChecklist('financed', true, false, [doc('drivers_licence', { expiresOn: '2026-12-01' })], NOW);
    expect(lastDay.complete).toBe(true);
    const after = evaluateChecklist('financed', true, false, [doc('drivers_licence', { expiresOn: '2026-11-30' })], NOW);
    expect(after).toMatchObject({ complete: false, missing: ['drivers_licence'] });
    expect(after.items[1]).toMatchObject({ state: 'expired', ok: false });
  });

  it('only accepted documents count; a rejection shows its reason', () => {
    expect(evaluateChecklist('financed', true, false, [doc('drivers_licence', { status: 'submitted', expiresOn: '2027-01-01' })], NOW).items[1]).toMatchObject({ state: 'submitted', ok: false });
    const rejected = evaluateChecklist('financed', true, false, [doc('drivers_licence', { status: 'rejected', reviewNote: 'Photo is blurry' })], NOW);
    expect(rejected.items[1]).toMatchObject({ state: 'rejected', ok: false, note: 'Photo is blurry' });
  });

  it('a renewed licence waiting for review does not stop a rider whose current one is still valid', () => {
    const c = evaluateChecklist(
      'financed',
      true,
      false,
      [doc('drivers_licence', { expiresOn: '2026-12-20' }), doc('drivers_licence', { status: 'submitted', expiresOn: '2031-12-20', uploadedAt: NOW })],
      NOW,
    );
    expect(c.complete).toBe(true);
    expect(c.items[1]).toMatchObject({ state: 'submitted', ok: true, expiresOn: '2026-12-20' });
  });

  it('bike photos are due again after a year and lapse 30 days later', () => {
    const due = evaluateChecklist('own_bike', true, true, ownBikeDocs(new Date(NOW.getTime() - (PHOTO_REFRESH_DAYS + 1) * DAY)), NOW);
    expect(due.complete).toBe(true);
    expect(due.items.find((i) => i.key === 'bike_front')!.state).toBe('refresh_due');
    const lapsed = evaluateChecklist('own_bike', true, true, ownBikeDocs(new Date(NOW.getTime() - (PHOTO_REFRESH_DAYS + PHOTO_GRACE_DAYS + 1) * DAY)), NOW);
    expect(lapsed.complete).toBe(false);
    expect(lapsed.missing).toContain('bike_front');
  });

  it('replaced uploads are ignored', () => {
    const c = evaluateChecklist('financed', true, false, [doc('drivers_licence', { status: 'replaced', expiresOn: '2027-01-01' })], NOW);
    expect(c.items[1].state).toBe('missing');
  });
});

describe('the onboarding service', () => {
  let db: TestDatabase;
  let now = NOW;
  let messaging: SandboxMessaging;
  let svc: DispatchService;
  let staff: string;
  let n = 0;

  beforeAll(async () => {
    db = await createTestDatabase();
    staff = (await db.pool.query(`INSERT INTO person (email, full_name) VALUES ('ops@x.com', 'Ops') RETURNING id`)).rows[0].id;
  });
  afterAll(async () => db?.drop());
  beforeEach(() => {
    now = NOW;
    messaging = new SandboxMessaging();
    svc = new DispatchService(db.pool, new SandboxRoutes(), new SandboxCheckout('onboarding-test-secret'), messaging, { codePepper: randomBytes(32), photos: new MemoryDocumentStore() }, () => now);
  });

  const person = async () => {
    const phone = `+234807${String(++n).padStart(7, '0')}`;
    return (await db.pool.query(`INSERT INTO person (phone, full_name) VALUES ($1, 'Rider ${n}') RETURNING id`, [phone])).rows[0].id as string;
  };
  const profile = (over: Record<string, unknown> = {}) => ({
    addressLine: '4 Ada Close',
    area: 'Mararaba',
    landmark: 'Opposite the mosque',
    lga: 'Karu',
    state: 'Nasarawa',
    yearsRiding: 3,
    dispatchBefore: true,
    dispatchWith: 'Gokada',
    androidPhone: true,
    guarantor: { name: 'Musa Bello', phone: '08031112222', relationship: 'Uncle', address: '6 Ada Close' },
    emergency: { name: 'Amina Bello', phone: '08033334444', relationship: 'Sister' },
    acceptTerms: true as const,
    acceptLocation: true as const,
    ...over,
  });

  it('keeps the guarantor and emergency contact as other people, and records which terms were accepted', async () => {
    const id = await person();
    await expect(svc.onboarding.saveProfile(id, profile())).rejects.toMatchObject({ code: 'not_a_rider' });
    await svc.applyAsRider(id, { kind: 'own_bike' });
    const own = (await db.pool.query('SELECT phone FROM person WHERE id = $1', [id])).rows[0].phone as string;
    await expect(svc.onboarding.saveProfile(id, profile({ guarantor: { name: 'Me', phone: own, relationship: 'Self', address: 'x x x' } }))).rejects.toMatchObject({ code: 'invalid' });
    await expect(svc.onboarding.saveProfile(id, profile({ emergency: { name: 'X Y', phone: '+447700900000', relationship: 'Friend' } }))).rejects.toMatchObject({ code: 'invalid' });
    await expect(svc.onboarding.saveProfile(id, profile({ dispatchBefore: false }))).rejects.toMatchObject({ code: 'invalid' });
    await svc.onboarding.saveProfile(id, profile());
    const s = await svc.onboarding.status(id);
    expect(s.profile).toMatchObject({ guarantorPhone: '+2348031112222', termsVersion: RIDER_TERMS_VERSION });
    // Saving again later keeps the first acceptance of the same wording.
    const first = (s.profile as { termsAcceptedAt: Date }).termsAcceptedAt;
    now = new Date(NOW.getTime() + DAY);
    await svc.onboarding.saveProfile(id, profile({ landmark: 'Beside the bank' }));
    expect(((await svc.onboarding.status(id)).profile as { termsAcceptedAt: Date }).termsAcceptedAt).toEqual(first);
  });

  it('a bike belongs to one rider at a time; a new bike retires the old one', async () => {
    const a = await person();
    const b = await person();
    const f = await person();
    await svc.applyAsRider(a, { kind: 'own_bike' });
    await svc.applyAsRider(b, { kind: 'own_bike' });
    const bike = { plate: 'abj 123 xy', make: 'Bajaj', model: 'Boxer', year: 2021, colour: 'Red', hasBox: true };
    await svc.onboarding.setVehicle(a, bike);
    expect((await svc.onboarding.status(a)).vehicle).toMatchObject({ plate: 'ABJ123XY' });
    await expect(svc.onboarding.setVehicle(b, { ...bike, plate: 'ABJ123XY' })).rejects.toMatchObject({ code: 'plate_taken' });
    await expect(svc.onboarding.setVehicle(a, { ...bike, year: 1970 })).rejects.toMatchObject({ code: 'invalid' });
    await svc.onboarding.setVehicle(a, { ...bike, plate: 'KRU555AA' });
    const rows = (await db.pool.query('SELECT plate, retired_at FROM rider_vehicle WHERE person_id = $1 ORDER BY created_at', [a])).rows;
    expect(rows).toHaveLength(2);
    expect(rows[0].retired_at).not.toBeNull();
    // Once retired, the old plate is free for its next owner.
    await svc.onboarding.setVehicle(b, bike);
    // A financed rider's bike is already on record.
    const fa = (await db.pool.query(`INSERT INTO finance_account (person_id, product_code, status) VALUES ($1, 'motorcycle_ride_to_own', 'active') RETURNING reference`, [f])).rows[0];
    await svc.applyAsRider(f, { kind: 'financed', financeReference: fa.reference });
    await expect(svc.onboarding.setVehicle(f, { ...bike, plate: 'FIN111AA' })).rejects.toMatchObject({ code: 'not_own_bike' });
  });

  it('staff cannot approve a rider until every required item is approved', async () => {
    const id = await person();
    await svc.applyAsRider(id, { kind: 'own_bike' });
    await expect(svc.decideRider(id, staff, 'active', 'looks fine')).rejects.toMatchObject({ code: 'onboarding_incomplete' });
    await seedOnboardedRiderForTests(db.pool, id, staff, { capturedAt: now });
    await svc.decideRider(id, staff, 'active', 'all checked');
    expect((await svc.rider(id)).status).toBe('active');
  });

  describe('the nightly check', () => {
    async function activeRider(kind: 'own_bike' | 'financed' = 'own_bike', expiresOn = '2027-12-01') {
      const id = await person();
      if (kind === 'financed') {
        const fa = (await db.pool.query(`INSERT INTO finance_account (person_id, product_code, status) VALUES ($1, 'motorcycle_ride_to_own', 'active') RETURNING reference`, [id])).rows[0];
        await svc.applyAsRider(id, { kind, financeReference: fa.reference });
      } else await svc.applyAsRider(id, { kind });
      await seedOnboardedRiderForTests(db.pool, id, staff, { expiresOn, capturedAt: now });
      await svc.decideRider(id, staff, 'active', 'checked');
      return id;
    }
    const sms = (to: string, t: string) => messaging.sent.filter((m) => m.to === to && m.templateId === t);
    const phoneOf = async (id: string) => (await db.pool.query('SELECT phone FROM person WHERE id = $1', [id])).rows[0].phone as string;

    it('reminds 30, 7 and 1 days before a licence expires, once each, then suspends the day after', async () => {
      const id = await activeRider('financed', '2027-01-15');
      const phone = await phoneOf(id);
      now = new Date('2026-12-16T09:00:00Z'); // 30 days before
      await svc.onboarding.runDaily();
      await svc.onboarding.runDaily(); // a retried run sends nothing new
      expect(sms(phone, 'rider_document_expiring')).toHaveLength(1);
      expect(sms(phone, 'rider_document_expiring')[0].vars).toMatchObject({ days: '30', expiresOn: '2027-01-15' });
      now = new Date('2027-01-08T09:00:00Z');
      await svc.onboarding.runDaily();
      now = new Date('2027-01-14T09:00:00Z');
      await svc.onboarding.runDaily();
      expect(sms(phone, 'rider_document_expiring').map((m) => m.vars.days)).toEqual(['30', '7', '1']);
      now = new Date('2027-01-15T22:00:00Z'); // still the 15th... in UTC; in Lagos it is already the 15th 23:00
      expect((await svc.onboarding.runDaily()).suspended).toBe(0);
      now = new Date('2027-01-16T09:00:00Z');
      const r = await svc.onboarding.runDaily();
      expect(r.suspended).toBeGreaterThanOrEqual(1);
      const rider = await svc.rider(id);
      expect(rider).toMatchObject({ status: 'suspended', online: false });
      expect(rider.statusNote).toMatch(/licence/);
      expect(sms(phone, 'rider_suspended_documents')).toHaveLength(1);
    });

    it('an expired roadworthiness certificate never suspends anyone', async () => {
      const id = await activeRider('own_bike');
      await db.pool.query(
        `INSERT INTO customer_document (person_id, kind, content_type, size_bytes, sha256, storage_key, status, reviewed_by, reviewed_at, expires_on)
         VALUES ($1, 'roadworthiness', 'image/jpeg', 10, $2, $3, 'accepted', $4, now(), '2026-12-02')`,
        [id, randomBytes(32).toString('hex'), `kyc/${id}/rw.jpg`, staff],
      );
      now = new Date('2026-12-10T09:00:00Z');
      await svc.onboarding.runDaily();
      expect((await svc.rider(id)).status).toBe('active');
      expect(sms(await phoneOf(id), 'rider_document_expiring')).toHaveLength(0);
    });

    it('a renewed licence restores an automatic suspension once accepted; a staff suspension stays', async () => {
      const id = await activeRider('financed', '2026-12-05');
      now = new Date('2026-12-06T09:00:00Z');
      await svc.onboarding.runDaily();
      expect((await svc.rider(id)).status).toBe('suspended');
      expect(await svc.onboarding.restoreIfComplete(id)).toBe(false); // nothing new yet
      await db.pool.query(
        `INSERT INTO customer_document (person_id, kind, content_type, size_bytes, sha256, storage_key, status, reviewed_by, reviewed_at, expires_on, number_enc, number_last4)
         VALUES ($1, 'drivers_licence', 'image/jpeg', 10, $2, $3, 'accepted', $4, now(), '2031-12-05', 'x', '9999')`,
        [id, randomBytes(32).toString('hex'), `kyc/${id}/new.jpg`, staff],
      );
      expect(await svc.onboarding.restoreIfComplete(id)).toBe(true);
      expect(await svc.rider(id)).toMatchObject({ status: 'active', online: false, statusNote: null });

      await svc.decideRider(id, staff, 'suspended', 'Complaint from a customer');
      expect(await svc.onboarding.restoreIfComplete(id)).toBe(false);
      expect((await svc.rider(id)).status).toBe('suspended');
    });

    it('riders approved before these checks keep riding until their grace period ends', async () => {
      const id = await person();
      await svc.applyAsRider(id, { kind: 'own_bike' });
      // Approved under the old rules: active with only a licence, and a grace period.
      await db.pool.query(`UPDATE rider SET status = 'active', decided_by = $2, decided_at = now(), onboarding_grace_until = $3 WHERE person_id = $1`, [
        id,
        staff,
        new Date(NOW.getTime() + 14 * DAY),
      ]);
      now = new Date(NOW.getTime() + 13 * DAY);
      await svc.onboarding.runDaily();
      expect((await svc.rider(id)).status).toBe('active');
      now = new Date(NOW.getTime() + 15 * DAY);
      await svc.onboarding.runDaily();
      expect((await svc.rider(id)).status).toBe('suspended');
      expect((await db.pool.query('SELECT auto_suspended_for, onboarding_grace_until FROM rider WHERE person_id = $1', [id])).rows[0]).toEqual({
        auto_suspended_for: 'profile',
        onboarding_grace_until: null,
      });
    });

    it('a rider whose bike photos are over a year old is suspended after the 30-day grace', async () => {
      const id = await activeRider('own_bike', '2099-01-01');
      now = new Date(NOW.getTime() + (PHOTO_REFRESH_DAYS + 5) * DAY);
      await svc.onboarding.runDaily();
      expect((await svc.rider(id)).status).toBe('active');
      now = new Date(NOW.getTime() + (PHOTO_REFRESH_DAYS + PHOTO_GRACE_DAYS + 1) * DAY);
      await svc.onboarding.runDaily();
      expect((await svc.rider(id)).status).toBe('suspended');
      expect((await db.pool.query('SELECT auto_suspended_for FROM rider WHERE person_id = $1', [id])).rows[0].auto_suspended_for).toBe('bike_front');
    });
  });
});
