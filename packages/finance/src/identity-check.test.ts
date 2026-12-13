import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryDocumentStore, SandboxCollections, SandboxMessaging } from '@project/adapters';
import { createTestDatabase, type TestDatabase } from '@project/db';
import { CollectionsService } from './collections.js';
import { CustomerDocumentService, DocumentError } from './documents.js';
import { evaluateIdentity, IdentityCheckError, IdentityCheckService, type IdDocRow } from './identity-check.js';
import { LendingService } from './lending.js';
import { MOTORCYCLE_PLACEHOLDER_TIERS } from './terms.js';

let db: TestDatabase;
let docs: CustomerDocumentService;
let identity: IdentityCheckService;
let collections: CollectionsService;
const messaging = new SandboxMessaging();
const provider = new SandboxCollections('id-check-test-secret-1');
const FIELD_KEY = 'a-test-field-key-of-good-length-0123';
let now = new Date('2026-12-12T09:00:00Z');
const clock = () => now;
let uw: string;
let mgr: string;
let n = 0;

const jpeg = () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`photo-${++n}`)]);
const lending = () => new LendingService(db.pool, clock, { requireSignedContract: false, requireAsset: false, requireApplication: false });
const camera = () => ({ at: new Date(now.getTime() - 60_000), lat: 9.05, lng: 7.49 });

beforeAll(async () => {
  db = await createTestDatabase();
  docs = new CustomerDocumentService(db.pool, new MemoryDocumentStore(), clock, FIELD_KEY);
  identity = new IdentityCheckService(db.pool, clock, messaging);
  collections = new CollectionsService(db.pool, provider);
  const s = await db.pool.query(`INSERT INTO person (email) VALUES ('uw@x.com'), ('mgr@x.com') RETURNING id`);
  uw = s.rows[0].id;
  mgr = s.rows[1].id;
  for (const [tier, config] of Object.entries(MOTORCYCLE_PLACEHOLDER_TIERS)) {
    await lending().publishTier('motorcycle_ride_to_own', tier, config, { actorId: null, isPlaceholder: true });
  }
});
afterAll(async () => db?.drop());

async function person(name: string): Promise<string> {
  const { rows } = await db.pool.query(`INSERT INTO person (phone, full_name) VALUES ('+234806' || lpad($1::text, 7, '0'), $2) RETURNING id`, [++n, name]);
  return rows[0].id;
}

/** A licence (with back), selfie and proof of address, all accepted. */
async function fullSet(pid: string, name: string, expiresOn = '2030-01-31') {
  const ids = [
    (await docs.upload(pid, 'drivers_licence', jpeg(), { number: `ABC${String(++n).padStart(9, '0')}`, expiresOn, nameOnDocument: name })).id,
    (await docs.upload(pid, 'id_back', jpeg())).id,
    (await docs.upload(pid, 'id_selfie', jpeg(), { capture: camera() })).id,
    (await docs.upload(pid, 'proof_of_address', jpeg())).id,
  ];
  for (const id of ids) await docs.review(id, uw, 'accepted', null, { reviewerRoles: ['underwriter'] });
  return ids;
}

describe('the ID checklist rules', () => {
  const doc = (kind: IdDocRow['kind'], status: IdDocRow['status'], extra: Partial<IdDocRow> = {}): IdDocRow => ({
    id: `${kind}-${++n}`,
    kind,
    status,
    expiresOn: null,
    nameOnDocument: null,
    uploadedAt: new Date(),
    reviewNote: null,
    ...extra,
  });

  it('a passport or NIN slip has no back; a licence and a voter card do', () => {
    const base = [doc('id_selfie', 'accepted'), doc('proof_of_address', 'accepted')];
    expect(evaluateIdentity([doc('passport', 'accepted', { expiresOn: '2030-01-01' }), ...base], { profile: null, bank: null }, '2026-12-12').missing).toEqual([]);
    expect(evaluateIdentity([doc('national_id', 'accepted'), ...base], { profile: null, bank: null }, '2026-12-12').missing).toEqual([]);
    expect(evaluateIdentity([doc('voters_card', 'accepted'), ...base], { profile: null, bank: null }, '2026-12-12').missing).toEqual(['id_back']);
  });

  it('an accepted ID past its date is expired, and the most recent upload is the one judged', () => {
    const base = [doc('id_back', 'accepted'), doc('id_selfie', 'accepted'), doc('proof_of_address', 'accepted')];
    const s = evaluateIdentity([doc('drivers_licence', 'accepted', { expiresOn: '2026-12-11' }), ...base], { profile: null, bank: null }, '2026-12-12');
    expect(s.expired).toBe(true);
    expect(s.missing).toEqual(['id']);
    // A renewal waiting for review does not unlock anything until accepted.
    const renewing = evaluateIdentity(
      [doc('drivers_licence', 'submitted', { expiresOn: '2031-01-01' }), doc('drivers_licence', 'accepted', { expiresOn: '2026-12-11' }), ...base],
      { profile: null, bank: null },
      '2026-12-12',
    );
    expect(renewing.items.id.state).toBe('submitted');
    expect(renewing.complete).toBe(false);
  });

  it('shows the three names side by side with how close they are', () => {
    const s = evaluateIdentity([doc('passport', 'submitted', { nameOnDocument: 'OKAFOR ADA CHIOMA' })], { profile: 'Ada Okafor', bank: 'ADA C OKAFOR' }, '2026-12-12');
    expect(s.names).toEqual({ profile: 'Ada Okafor', onId: 'OKAFOR ADA CHIOMA', bank: 'ADA C OKAFOR', idMatch: 'partial', bankMatch: 'match', overrideReason: null });
  });
});

describe('uploading ID documents', () => {
  it('a photo chosen from the gallery is refused for the selfie with the ID', async () => {
    const pid = await person('Musa Bello');
    await expect(docs.upload(pid, 'id_selfie', jpeg())).rejects.toMatchObject({ code: 'camera_required' });
    const old = { at: new Date(now.getTime() - 3 * 86_400_000), lat: 9.05, lng: 7.49 };
    await expect(docs.upload(pid, 'id_selfie', jpeg(), { capture: old })).rejects.toBeInstanceOf(DocumentError);
    expect((await docs.upload(pid, 'id_selfie', jpeg(), { capture: camera() })).kind).toBe('id_selfie');
  });

  it('an ID needs its number in the right shape and the name as printed; "other" is no longer accepted', async () => {
    const pid = await person('Musa Bello');
    await expect(docs.upload(pid, 'national_id', jpeg(), { number: '1234567890', nameOnDocument: 'Musa Bello' })).rejects.toMatchObject({ code: 'invalid_details' });
    await expect(docs.upload(pid, 'national_id', jpeg(), { number: '12345678901' })).rejects.toMatchObject({ code: 'invalid_details' });
    await expect(docs.upload(pid, 'passport', jpeg(), { number: '12345678', expiresOn: '2030-01-01', nameOnDocument: 'Musa Bello' })).rejects.toMatchObject({ code: 'invalid_details' });
    await expect(docs.upload(pid, 'other', jpeg())).rejects.toMatchObject({ code: 'invalid_details' });
    await expect(docs.upload(pid, 'proof_of_address', jpeg(), { nameOnDocument: 'Musa Bello' })).rejects.toMatchObject({ code: 'invalid_details' });
    const d = await docs.upload(pid, 'national_id', jpeg(), { number: '123 4567 8901', nameOnDocument: '  Musa   Bello ' });
    expect(d).toMatchObject({ numberLast4: '8901', nameOnDocument: 'Musa Bello' });
  });

  it('the full ID number is never returned, only the last four digits', async () => {
    const pid = await person('Musa Bello');
    await docs.upload(pid, 'national_id', jpeg(), { number: '98765432101', nameOnDocument: 'Musa Bello' });
    const listed = JSON.stringify(await docs.forPerson(pid));
    const status = JSON.stringify(await identity.status(pid));
    for (const out of [listed, status]) expect(out).not.toContain('98765432101');
    expect(listed).toContain('2101');
    // At rest it is sealed, not plain text.
    const raw = (await db.pool.query(`SELECT number_enc FROM customer_document WHERE person_id = $1 AND kind = 'national_id'`, [pid])).rows[0].number_enc;
    expect(raw).not.toContain('98765432101');
    const audit = JSON.stringify((await db.pool.query(`SELECT details FROM audit_event WHERE subject_id IN (SELECT id::text FROM customer_document WHERE person_id = $1)`, [pid])).rows);
    expect(audit).not.toContain('98765432101');
  });
});

describe('reviewing an ID whose name does not match', () => {
  it('an underwriter cannot accept a different name; a manager can, with a recorded reason', async () => {
    const pid = await person('Amina Yusuf');
    const d = await docs.upload(pid, 'national_id', jpeg(), { number: '11122233344', nameOnDocument: 'Ngozi Eze' });
    await expect(docs.review(d.id, uw, 'accepted', null, { reviewerRoles: ['underwriter'], overrideReason: 'looks fine to me really' })).rejects.toMatchObject({ code: 'name_mismatch' });
    await expect(docs.review(d.id, mgr, 'accepted', null, { reviewerRoles: ['manager'] })).rejects.toMatchObject({ code: 'name_mismatch' });
    await expect(docs.review(d.id, mgr, 'accepted', null, { reviewerRoles: ['manager'], overrideReason: 'short' })).rejects.toMatchObject({ code: 'name_mismatch' });
    const ok = await docs.review(d.id, mgr, 'accepted', null, { reviewerRoles: ['manager'], overrideReason: 'Married name; marriage certificate seen at the office' });
    expect(ok.nameOverrideReason).toBe('Married name; marriage certificate seen at the office');
    const a = (await db.pool.query(`SELECT details FROM audit_event WHERE action = 'document.accepted' AND subject_id = $1`, [d.id])).rows[0];
    expect(a.details.nameOverride).toMatch(/Married name/);
  });

  it('a near match (missing middle name) is the reviewer’s call; rejecting never needs a manager', async () => {
    const pid = await person('Musa Ibrahim Bello');
    const d = await docs.upload(pid, 'national_id', jpeg(), { number: '11122233355', nameOnDocument: 'BELLO MUSA' });
    expect((await docs.review(d.id, uw, 'accepted', null, { reviewerRoles: ['underwriter'] })).status).toBe('accepted');
    const pid2 = await person('Amina Yusuf');
    const d2 = await docs.upload(pid2, 'national_id', jpeg(), { number: '11122233366', nameOnDocument: 'Ngozi Eze' });
    expect((await docs.review(d2.id, uw, 'rejected', 'Name is someone else', { reviewerRoles: ['underwriter'] })).status).toBe('rejected');
  });
});

describe('the ID check in lending', () => {
  async function application(name: string) {
    const pid = await person(name);
    const fa = await collections.openAccount(pid, 'motorcycle_ride_to_own');
    const va = await collections.provisionVirtualAccount(fa.id, name);
    return { pid, ...fa, accountNumber: va.accountNumber };
  }
  const approve = (id: string) => lending().approve({ financeAccountId: id, tier: 'B', assetPriceKobo: '150000000', underwriterId: uw });

  it('approval waits for every item, and says which are missing', async () => {
    const a = await application('Chidi Obi');
    await expect(approve(a.id)).rejects.toMatchObject({ code: 'identity_incomplete', message: expect.stringMatching(/current ID.*proof of address/) });
    await fullSet(a.pid, 'OBI CHIDI');
    await expect(approve(a.id)).resolves.toMatchObject({ snapshotId: expect.any(String) });
  });

  it('an expired ID blocks a new application and approval, but repayments on a running loan still go through', async () => {
    const a = await application('Femi Adeyemi');
    await fullSet(a.pid, 'Femi Adeyemi', '2027-01-15');
    await approve(a.id);
    const deposit = provider.buildWebhook({ reference: `D-${++n}`, accountNumber: a.accountNumber, amountKobo: '30000000', paidAt: now.toISOString() });
    await collections.ingestWebhook(deposit.body, deposit.headers);
    await lending().activate(a.id, mgr, '2026-12-12');
    await identity.assertCanApply(a.pid);

    now = new Date('2027-01-20T09:00:00Z');
    try {
      await expect(identity.assertCanApply(a.pid)).rejects.toBeInstanceOf(IdentityCheckError);
      await expect(identity.assertCanApply(a.pid)).rejects.toMatchObject({ code: 'id_expired' });
      const second = await collections.openAccount(a.pid, 'motorcycle_ride_to_own');
      await expect(approve(second.id)).rejects.toMatchObject({ code: 'id_expired' });

      const before = (await lending().statement(a.id)).leftToPay;
      const pay = provider.buildWebhook({ reference: `R-${++n}`, accountNumber: a.accountNumber, amountKobo: '3138461', paidAt: now.toISOString() });
      await collections.ingestWebhook(pay.body, pay.headers);
      const s = await lending().statement(a.id);
      expect(s.status).toBe('active');
      expect(s.leftToPay).toBe(before - 3_138_461n);

      // A renewed licence, once accepted, lifts the block.
      const renewed = await docs.upload(a.pid, 'drivers_licence', jpeg(), { number: 'NEW000000001', expiresOn: '2031-01-31', nameOnDocument: 'Femi Adeyemi' });
      await expect(identity.assertCanApply(a.pid)).rejects.toMatchObject({ code: 'id_expired' });
      await docs.review(renewed.id, uw, 'accepted', null, { reviewerRoles: ['underwriter'] });
      await identity.assertCanApply(a.pid);
    } finally {
      now = new Date('2026-12-12T09:00:00Z');
    }
  });

  it('reminds customers 30, 7 and 1 days before their ID expires, once each', async () => {
    const a = await application('Bola Ade');
    await fullSet(a.pid, 'Bola Ade', '2027-02-10');
    const phone = (await db.pool.query('SELECT phone FROM person WHERE id = $1', [a.pid])).rows[0].phone;
    const sent = () => messaging.sent.filter((m) => m.to === phone && m.templateId === 'id_expiring').map((m) => m.vars['days']);
    try {
      for (const day of ['2027-01-11', '2027-01-11', '2027-02-03', '2027-02-09']) {
        now = new Date(`${day}T08:00:00Z`);
        await identity.runDaily();
      }
      expect(sent()).toEqual(['30', '7', '1']);
    } finally {
      now = new Date('2026-12-12T09:00:00Z');
    }
  });
});

describe('a profile name set after the ID was accepted', () => {
  it('approval refuses an ID whose name no longer matches, unless a manager accepted it', async () => {
    const pid = (await db.pool.query(`INSERT INTO person (phone) VALUES ('+2348069999001') RETURNING id`)).rows[0].id;
    await fullSet(pid, 'Ngozi Eze'); // no profile name yet: nothing to compare at review
    await db.pool.query(`UPDATE person SET full_name = 'Amina Yusuf' WHERE id = $1`, [pid]);
    await expect(identity.assertReadyForApproval(pid)).rejects.toMatchObject({ code: 'identity_incomplete', message: expect.stringMatching(/does not match/) });
    await db.pool.query(`UPDATE person SET full_name = 'Ngozi Eze' WHERE id = $1`, [pid]);
    await identity.assertReadyForApproval(pid);
  });
});
