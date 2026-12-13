import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryDocumentStore } from '@project/adapters';
import { createTestDatabase, type TestDatabase } from '@project/db';
import { affordability, ApplicationService, monthlyRepayment, validateAnswers, validateDetails, type ApplicantAnswers } from './applications.js';
import { CollectionsService } from './collections.js';
import { CustomerDocumentService } from './documents.js';
import { LendingService } from './lending.js';
import { SchoolFeeService } from './school-fees.js';
import { MOTORCYCLE_PLACEHOLDER_TIERS } from './terms.js';
import { SandboxCollections } from '@project/adapters';

let db: TestDatabase;
let apps: ApplicationService;
let docs: CustomerDocumentService;
let collections: CollectionsService;
let n = 0;
const now = new Date('2026-12-14T09:00:00Z');
const clock = () => now;
let uw: string;
let uw2: string;

// The ID check has its own tests; here only the application gates approval.
const lending = () => new LendingService(db.pool, clock, { requireSignedContract: false, requireAsset: false, requireIdentityCheck: false });

export const ANSWERS = {
  address: { line: '12 Ahmadu Bello Way', area: 'Mararaba', landmark: 'Opposite the motor park', lga: 'Karu', state: 'Nasarawa', yearsAtAddress: 3 },
  work: { type: 'trader', name: 'Ada Provisions', years: 5 },
  incomeBand: '150k_300k',
  rentBand: 'under_20k',
  otherLoans: [{ lender: 'Moniepoint', monthlyPaymentKobo: '1000000' }],
  repaymentSource: 'business_takings',
};
const PHONE = { make: 'Samsung', model: 'Galaxy A15', storage: '128GB', priceKobo: '25000000', sellerName: 'Banex Phones', sellerPhone: '08031234567' };
const SCHOOL = {
  schoolName: 'Bright Future Academy',
  schoolAddress: 'Plot 4, Mararaba',
  studentName: 'Tolu Okafor',
  className: 'JSS 2',
  termLabel: '2026/27 second term',
  feeKobo: '15000000',
  schoolBank: { bankName: 'GTBank', accountNumber: '0123456789', accountName: 'Bright Future Academy' },
};
const GUARANTOR = [{ name: 'Gbenga Okafor', phone: '08093334444', relationship: 'Brother', address: '4 Keffi Road, Masaka' }];
const DECLARE = { truthful: true, creditCheck: true, termsRead: true };
const jpeg = () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`img-${++n}`)]);

beforeAll(async () => {
  db = await createTestDatabase();
  apps = new ApplicationService(db.pool, clock);
  docs = new CustomerDocumentService(db.pool, new MemoryDocumentStore(), clock, 'a-test-field-key-of-good-length-0123');
  collections = new CollectionsService(db.pool, new SandboxCollections('app-test-secret-1'));
  const s = await db.pool.query(`INSERT INTO person (email) VALUES ('uw@x.com'), ('uw2@x.com') RETURNING id`);
  uw = s.rows[0].id;
  uw2 = s.rows[1].id;
  for (const product of ['motorcycle_ride_to_own', 'phone_financing', 'school_fee_financing'] as const) {
    for (const [tier, config] of Object.entries(MOTORCYCLE_PLACEHOLDER_TIERS)) {
      await lending().publishTier(product, tier, config, { actorId: null, isPlaceholder: true });
    }
  }
});
afterAll(async () => db?.drop());

async function applicant(): Promise<string> {
  const { rows } = await db.pool.query(`INSERT INTO person (phone, full_name) VALUES ('+234805' || lpad($1::text, 7, '0'), 'Ada Okafor') RETURNING id`, [++n]);
  return rows[0].id;
}

/** What the API does: validate first, then open the account and store the application together. */
async function apply(pid: string, productCode: 'phone_financing' | 'school_fee_financing' | 'motorcycle_ride_to_own', details: unknown, extra: Record<string, unknown> = {}) {
  const profile = await apps.profile(pid);
  const p = await apps.prepare(pid, productCode, { profileVersion: profile?.version, details, guarantors: GUARANTOR, declarations: DECLARE, ...extra });
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    const fa = await collections.openAccount(pid, productCode, client);
    await apps.submit(client, pid, fa.id, fa.reference, p);
    await client.query('COMMIT');
    return fa;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

async function acceptAll(ref: string, pid: string, faId: string, kinds: ('purchase_quote' | 'school_invoice')[]) {
  for (const item of ['profile', 'details', 'guarantors'] as const) await apps.review(ref, item, 'accepted', null, uw);
  for (const kind of kinds) {
    const d = await docs.upload(pid, kind, jpeg(), { financeAccountId: faId });
    await docs.review(d.id, uw, 'accepted', null, { reviewerRoles: ['underwriter'] });
  }
}

describe('what every applicant gives', () => {
  it('income and rent are bands; money is whole kobo as text; a student needs no employer', () => {
    expect(() => validateAnswers({ ...ANSWERS, incomeBand: 200000 })).toThrow(/monthly income/);
    expect(() => validateAnswers({ ...ANSWERS, otherLoans: [{ lender: 'X Loans', monthlyPaymentKobo: 10000.5 }] })).toThrow(/monthly payment/);
    expect(() => validateAnswers({ ...ANSWERS, work: { type: 'employed', name: '', years: 2 } })).toThrow(/employer/);
    expect(validateAnswers({ ...ANSWERS, work: { type: 'student', years: 1 } }).work.name).toBeNull();
    expect(() => validateAnswers({ ...ANSWERS, repaymentSource: 'other' })).toThrow(/other/);
  });

  it('each change is a new version; saving the same answers again is not', async () => {
    const pid = await applicant();
    const v1 = await apps.saveProfile(pid, ANSWERS);
    expect((await apps.saveProfile(pid, { ...ANSWERS })).version).toBe(v1.version);
    const v2 = await apps.saveProfile(pid, { ...ANSWERS, rentBand: '20k_50k' });
    expect(v2.version).toBe(v1.version + 1);
    await expect(db.pool.query('UPDATE applicant_profile SET answers = $2 WHERE id = $1', [v1.id, '{}'])).rejects.toThrow(/immutable/);
  });

  it('submitting without a required item is refused, and nothing is created', async () => {
    const pid = await applicant();
    await expect(apply(pid, 'phone_financing', PHONE)).rejects.toMatchObject({ code: 'profile_missing' });
    await apps.saveProfile(pid, ANSWERS);
    await expect(apply(pid, 'phone_financing', { ...PHONE, sellerPhone: '123' })).rejects.toMatchObject({ code: 'invalid_details', message: /seller's phone/ });
    await expect(apply(pid, 'phone_financing', PHONE, { guarantors: [] })).rejects.toMatchObject({ code: 'invalid_details', message: /guarantor/ });
    await expect(apply(pid, 'phone_financing', PHONE, { declarations: { truthful: true, creditCheck: true } })).rejects.toMatchObject({ code: 'invalid_details', message: /declaration/ });
    const own = (await db.pool.query('SELECT phone FROM person WHERE id = $1', [pid])).rows[0].phone;
    await expect(apply(pid, 'phone_financing', PHONE, { guarantors: [{ ...GUARANTOR[0], phone: own }] })).rejects.toMatchObject({ message: /own guarantor/ });
    // "Still correct?": submitting against an older version of their details is refused.
    await expect(apply(pid, 'phone_financing', PHONE, { profileVersion: 0 })).rejects.toMatchObject({ code: 'profile_changed' });
    expect((await db.pool.query('SELECT count(*)::int AS n FROM finance_account WHERE person_id = $1', [pid])).rows[0].n).toBe(0);
  });
});

describe('review and approval', () => {
  it('approval waits for every part and document; the applicant fixes only what was rejected', async () => {
    const pid = await applicant();
    await apps.saveProfile(pid, ANSWERS);
    const fa = await apply(pid, 'phone_financing', PHONE);
    const approve = () => lending().approve({ financeAccountId: fa.id, tier: 'B', assetPriceKobo: '150000000', underwriterId: uw });
    await expect(approve()).rejects.toMatchObject({ code: 'application_incomplete', message: /applicant details.*seller's quote/ });

    await apps.review(fa.reference, 'profile', 'accepted', null, uw);
    await expect(apps.review(fa.reference, 'details', 'rejected', null, uw)).rejects.toMatchObject({ code: 'invalid_details' });
    await apps.review(fa.reference, 'details', 'rejected', 'The model on the quote is a Galaxy A05', uw);
    let v = (await apps.view(fa.reference))!;
    expect(v.items.details).toMatchObject({ state: 'rejected', note: 'The model on the quote is a Galaxy A05' });

    // Accepted parts are locked; a fixed part goes back to pending.
    await apps.saveProfile(pid, { ...ANSWERS, rentBand: 'none' });
    await expect(apps.update(pid, fa.reference, { profileVersion: 2 })).rejects.toMatchObject({ code: 'item_accepted' });
    v = await apps.update(pid, fa.reference, { details: { ...PHONE, model: 'Galaxy A05' } });
    expect(v.items.details.state).toBe('pending');
    expect(v.newerProfileVersion).toBe(2);
    // Someone else cannot touch it.
    const other = await applicant();
    await expect(apps.update(other, fa.reference, { details: PHONE })).rejects.toMatchObject({ code: 'not_found' });
    // Staff cannot review their own application.
    await expect(apps.review(fa.reference, 'details', 'accepted', null, pid)).rejects.toMatchObject({ code: 'own_application' });

    await acceptAll(fa.reference, pid, fa.id, ['purchase_quote']);
    await approve();
    v = (await apps.view(fa.reference))!;
    expect(v.frozenAt).not.toBeNull();
    // Approved: nothing changes, by the service or directly in the database.
    await expect(apps.update(pid, fa.reference, { guarantors: GUARANTOR })).rejects.toMatchObject({ code: 'invalid_status' });
    await expect(db.pool.query(`UPDATE loan_application SET details = '{}' WHERE finance_account_id = $1`, [fa.id])).rejects.toThrow(/cannot change/);
  });

  it('a decision on an earlier version stops counting when the applicant changes that part', async () => {
    const pid = await applicant();
    await apps.saveProfile(pid, ANSWERS);
    const fa = await apply(pid, 'phone_financing', PHONE);
    await apps.review(fa.reference, 'guarantors', 'rejected', 'Guarantor phone is switched off', uw);
    await apps.update(pid, fa.reference, { guarantors: [{ ...GUARANTOR[0], phone: '08095556666' }] });
    const v = (await apps.view(fa.reference))!;
    expect(v.items.guarantors.state).toBe('pending');
    expect(v.guarantors.map((g) => g.phone)).toEqual(['+2348095556666']);
    expect(v.guarantors[0]).toMatchObject({ address: '4 Keffi Road, Masaka', enteredBy: 'applicant' });
  });

  it('the agreement keeps the answers it was approved on, not later edits', async () => {
    const pid = await applicant();
    await apps.saveProfile(pid, ANSWERS);
    const fa = await apply(pid, 'phone_financing', PHONE);
    await acceptAll(fa.reference, pid, fa.id, ['purchase_quote']);
    await lending().approve({ financeAccountId: fa.id, tier: 'B', assetPriceKobo: '150000000', underwriterId: uw });
    await apps.saveProfile(pid, { ...ANSWERS, address: { ...ANSWERS.address, line: '99 New Street' } });
    expect(await apps.approvedAddress(fa.id)).toBe('12 Ahmadu Bello Way, Mararaba (near Opposite the motor park), Karu, Nasarawa');
    expect((await apps.view(fa.reference))!.profile.answers.address.line).toBe('12 Ahmadu Bello Way');
  });

  it('a motorcycle needs an accepted, current driver’s licence; product documents belong to the application', async () => {
    const pid = await applicant();
    await apps.saveProfile(pid, ANSWERS);
    const fa = await apply(pid, 'motorcycle_ride_to_own', { yearsRiding: 4, use: 'dispatch' });
    let v = (await apps.view(fa.reference))!;
    expect(v.documents).toEqual([{ kind: 'drivers_licence', state: 'missing', documentId: null, note: null }]);
    await expect(docs.upload(pid, 'purchase_quote', jpeg())).rejects.toMatchObject({ code: 'invalid_details' });
    const lic = await docs.upload(pid, 'drivers_licence', jpeg(), { number: 'ABC123456789', expiresOn: '2030-01-01', nameOnDocument: 'Ada Okafor' });
    await docs.review(lic.id, uw, 'accepted', null, { reviewerRoles: ['underwriter'] });
    v = (await apps.view(fa.reference))!;
    expect(v.documents[0]!.state).toBe('accepted');
  });
});

describe('customer-entered bank details', () => {
  it('a payment to the school is blocked until staff confirm the account with the school', async () => {
    const pid = await applicant();
    await apps.saveProfile(pid, ANSWERS);
    const fa = await apply(pid, 'school_fee_financing', SCHOOL);
    const schools = new SchoolFeeService(db.pool, clock);
    const v = (await apps.view(fa.reference))!;
    expect(v.details).toMatchObject({ schoolBank: { accountNumber: '0123456789' } });
    await schools.record(fa.id, { ...SCHOOL, ...SCHOOL.schoolBank }, uw);
    await expect(schools.confirm(fa.id, 'Called the bursar on the school number', uw)).rejects.toMatchObject({ code: 'same_person' });
    await expect(schools.confirm(fa.id, 'ok', uw2)).rejects.toMatchObject({ code: 'invalid_details' });
    // The database refuses a payment without a confirmation even if the service were bypassed.
    await expect(
      db.pool.query(`UPDATE school_fee_payee SET paid_at = now(), paid_by = $2, transfer_reference = 'TRF-X1', paid_entry_id = gen_random_uuid() WHERE finance_account_id = $1`, [fa.id, uw2]),
    ).rejects.toThrow(/school_fee_payee_paid_confirmed/);
    const c = await schools.confirm(fa.id, 'Called the bursar on the number on the school website', uw2);
    expect(c.confirmed).toMatchObject({ by: uw2 });
    // Changing the account clears the confirmation.
    const changed = await schools.record(fa.id, { ...SCHOOL, ...SCHOOL.schoolBank, accountNumber: '9876543210' }, uw);
    expect(changed.confirmed).toBeNull();
  });
});

describe('affordability shown to staff', () => {
  const a = validateAnswers(ANSWERS) as ApplicantAnswers;

  it('is the repayment plus commitments over the income band’s lower edge, warning above 40%, never blocking', () => {
    // ₦150k lower edge; rent up to ₦20k + ₦10k other loan = ₦30k of commitments.
    expect(affordability(a, 3_000_000n)).toMatchObject({ ratioBps: 4000, warn: false, monthlyCommitmentsKobo: '3000000' });
    expect(affordability(a, 3_000_100n)).toMatchObject({ ratioBps: 4000, warn: false });
    expect(affordability(a, 3_001_500n)).toMatchObject({ ratioBps: 4001, warn: true });
    // Under ₦50k starts at zero: no ratio, always flagged.
    expect(affordability({ ...a, incomeBand: 'under_50k' }, 1n)).toMatchObject({ ratioBps: null, warn: true });
  });

  it('turns the proposed instalments into a monthly figure', () => {
    const tier = MOTORCYCLE_PLACEHOLDER_TIERS['B']!;
    const m = monthlyRepayment(tier, '150000000', '2026-12-14');
    expect(m).toBeGreaterThan(0n);
    expect(typeof m).toBe('bigint');
  });

  it('a warning never stops approval', async () => {
    const pid = await applicant();
    await apps.saveProfile(pid, { ...ANSWERS, incomeBand: 'under_50k' });
    const fa = await apply(pid, 'phone_financing', PHONE);
    await acceptAll(fa.reference, pid, fa.id, ['purchase_quote']);
    await expect(lending().approve({ financeAccountId: fa.id, tier: 'B', assetPriceKobo: '150000000', underwriterId: uw })).resolves.toBeTruthy();
  });

  it('school and equipment details validate bank accounts and CAC numbers', () => {
    expect(() => validateDetails('school_fee_financing', { ...SCHOOL, schoolBank: { ...SCHOOL.schoolBank, accountNumber: '123' } })).toThrow(/account number/);
    expect(() =>
      validateDetails('business_equipment_finance', {
        item: 'Grinding machine',
        supplierName: 'Kano Tools',
        supplierPhone: '08031112222',
        priceKobo: '40000000',
        businessName: 'Ada Mills',
        businessActivity: 'Grinding pepper and grains',
        cacNumber: 'hello',
      }),
    ).toThrow(/CAC/);
  });
});
