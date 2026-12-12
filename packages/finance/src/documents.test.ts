import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryDocumentStore } from '@project/adapters';
import { createTestDatabase, type TestDatabase } from '@project/db';
import { CustomerDocumentService, MAX_CAPTURE_AGE_MS, MAX_PENDING_DOCUMENTS, sniffType } from './documents.js';

let db: TestDatabase;
let store: MemoryDocumentStore;
let docs: CustomerDocumentService;
let customer: string;
let staff: string;
let n = 0;
let now = new Date('2026-12-12T09:00:00Z');
/** What a licence upload carries. */
const LIC = { number: 'abc 1234 5678', expiresOn: '2030-01-31', nameOnDocument: 'Test Person' };
/** What the other IDs carry. */
const NIN = { number: '12345678901', nameOnDocument: 'Test Person' };
const PASS = { number: 'A12345678', expiresOn: '2030-01-01', nameOnDocument: 'Test Person' };
const VIN = { number: '90F5B1234567890ABCD', nameOnDocument: 'Test Person' };

const jpeg = (tag = String(++n)) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`photo-${tag}`)]);
const png = () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`png-${++n}`)]);
const pdf = () => Buffer.from(`%PDF-1.7 doc ${++n}`);

beforeAll(async () => {
  db = await createTestDatabase();
  const p = await db.pool.query(`INSERT INTO person (phone, full_name) VALUES ('+2348060000001', 'Test Person') RETURNING id`);
  customer = p.rows[0].id;
  staff = (await db.pool.query(`INSERT INTO person (email) VALUES ('uw@x.com') RETURNING id`)).rows[0].id;
  store = new MemoryDocumentStore();
  docs = new CustomerDocumentService(db.pool, store, () => now, 'a-test-field-key-of-good-length-0123');
});
afterAll(async () => db?.drop());

describe('customer documents', () => {
  it('accepts JPEG, PNG and PDF by their bytes, whatever they are called', async () => {
    expect(sniffType(jpeg())).toBe('image/jpeg');
    expect(sniffType(png())).toBe('image/png');
    expect(sniffType(pdf())).toBe('application/pdf');
    expect(sniffType(Buffer.from('<html><script>alert(1)</script>'))).toBeNull();
    expect(sniffType(Buffer.from('GIF89a'))).toBeNull();

    const d = await docs.upload(customer, 'national_id', jpeg(), NIN);
    expect(d).toMatchObject({ kind: 'national_id', contentType: 'image/jpeg', status: 'submitted' });
    const row = (await db.pool.query('SELECT storage_key, sha256 FROM customer_document WHERE id = $1', [d.id])).rows[0];
    expect(row.storage_key).toMatch(new RegExp(`^kyc/${customer}/[0-9a-f-]{36}\\.jpg$`));
    expect(store.objects.get(row.storage_key)!.contentType).toBe('image/jpeg');
  });

  it('refuses empty, oversized, unknown and repeated files', async () => {
    await expect(docs.upload(customer, 'passport', Buffer.alloc(0), PASS)).rejects.toMatchObject({ code: 'empty' });
    await expect(docs.upload(customer, 'passport', Buffer.concat([pdf(), Buffer.alloc(8 * 1024 * 1024)]), PASS)).rejects.toMatchObject({ code: 'too_large' });
    await expect(docs.upload(customer, 'passport', Buffer.from('MZ executable'), PASS)).rejects.toMatchObject({ code: 'unsupported_type' });
    const same = jpeg('same');
    await docs.upload(customer, 'drivers_licence', same, LIC);
    await expect(docs.upload(customer, 'drivers_licence', same, LIC)).rejects.toMatchObject({ code: 'duplicate' });
  });

  it('a new upload of the same type replaces the pending one; customers stop seeing it, staff still can', async () => {
    const p = (await db.pool.query(`INSERT INTO person (phone, full_name) VALUES ('+2348060000011', 'Test Person') RETURNING id`)).rows[0].id;
    const first = await docs.upload(p, 'national_id', jpeg('first'), NIN);
    const second = await docs.upload(p, 'national_id', jpeg('second'), NIN);
    expect((await docs.forPerson(p)).map((d) => d.id)).toEqual([second.id]);
    const all = await docs.forPerson(p, { includeReplaced: true });
    expect(all.find((d) => d.id === first.id)).toMatchObject({ status: 'replaced' });
    expect((await db.pool.query('SELECT replaced_by FROM customer_document WHERE id = $1', [first.id])).rows[0].replaced_by).toBe(second.id);
    const audit = await db.pool.query(`SELECT details FROM audit_event WHERE action = 'document.uploaded' AND subject_id = $1`, [second.id]);
    expect(audit.rows[0].details.replaces).toEqual([first.id]);
    // the replaced file is kept
    expect((await docs.file(first.id, staff)).contentType).toBe('image/jpeg');
    // a replaced upload can no longer be reviewed
    await expect(docs.review(first.id, staff, 'accepted', null)).rejects.toMatchObject({ code: 'already_reviewed' });
  });

  it('does not replace reviewed uploads or other types; "other" can no longer be uploaded', async () => {
    const p = (await db.pool.query(`INSERT INTO person (phone, full_name) VALUES ('+2348060000012', 'Test Person') RETURNING id`)).rows[0].id;
    const accepted = await docs.upload(p, 'national_id', jpeg('a1'), NIN);
    await docs.review(accepted.id, staff, 'accepted', null);
    const licence = await docs.upload(p, 'drivers_licence', jpeg('l1'), LIC);
    await expect(docs.upload(p, 'other', jpeg('o1'))).rejects.toMatchObject({ code: 'invalid_details' });
    await docs.upload(p, 'national_id', jpeg('a2'), NIN);
    const status = Object.fromEntries((await docs.forPerson(p, { includeReplaced: true })).map((d) => [d.id, d.status]));
    expect(status[accepted.id]).toBe('accepted');
    expect(status[licence.id]).toBe('submitted');
  });

  it('two uploads of the same type at once leave exactly one pending', async () => {
    const p = (await db.pool.query(`INSERT INTO person (phone, full_name) VALUES ('+2348060000013', 'Test Person') RETURNING id`)).rows[0].id;
    await Promise.allSettled([docs.upload(p, 'passport', jpeg('x1'), PASS), docs.upload(p, 'passport', jpeg('x2'), PASS)]);
    const pending = (await docs.forPerson(p, { includeReplaced: true })).filter((d) => d.status === 'submitted');
    expect(pending).toHaveLength(1);
  });

  it('the database refuses a second pending upload of a type, and a replaced row without a pointer', async () => {
    const p = (await db.pool.query(`INSERT INTO person (phone, full_name) VALUES ('+2348060000014', 'Test Person') RETURNING id`)).rows[0].id;
    const d = await docs.upload(p, 'voters_card', jpeg('v1'), VIN);
    const ins = (n: string) =>
      db.pool.query(
        `INSERT INTO customer_document (person_id, kind, content_type, size_bytes, sha256, storage_key) VALUES ($1, 'voters_card', 'image/jpeg', 10, $2, $3)`,
        [p, n.repeat(64).slice(0, 64), `kyc/${p}/${n}.jpg`],
      );
    await expect(ins('a')).rejects.toThrow(/one_pending_per_kind/);
    await expect(db.pool.query(`UPDATE customer_document SET status = 'replaced' WHERE id = $1`, [d.id])).rejects.toThrow(/replaced_check/);
  });

  it('caps how many can wait for review at once', async () => {
    const p = (await db.pool.query(`INSERT INTO person (phone, full_name) VALUES ('+2348060000002', 'Test Person') RETURNING id`)).rows[0].id;
    // Older "other" uploads still count; one pending upload per type means only they can fill the cap.
    for (let i = 0; i < MAX_PENDING_DOCUMENTS; i++) {
      await db.pool.query(
        `INSERT INTO customer_document (person_id, kind, content_type, size_bytes, sha256, storage_key) VALUES ($1, 'other', 'image/jpeg', 10, $2, $3)`,
        [p, String(i).padStart(64, 'c'), `kyc/${p}/o${i}.jpg`],
      );
    }
    await expect(docs.upload(p, 'proof_of_address', jpeg())).rejects.toMatchObject({ code: 'too_many_pending' });
  });

  it('staff review once, with a reason for a rejection; the file is checked against its hash', async () => {
    const d = await docs.upload(customer, 'proof_of_address', pdf());
    await expect(docs.review(d.id, customer, 'accepted', null)).rejects.toMatchObject({ code: 'own_document' });
    await expect(docs.review(d.id, staff, 'rejected', 'bad')).rejects.toMatchObject({ code: 'empty' });
    const r = await docs.review(d.id, staff, 'rejected', 'Utility bill is older than 3 months');
    expect(r).toMatchObject({ status: 'rejected', reviewNote: 'Utility bill is older than 3 months' });
    await expect(docs.review(d.id, staff, 'accepted', null)).rejects.toMatchObject({ code: 'already_reviewed' });
    await expect(db.pool.query(`UPDATE customer_document SET status = 'accepted' WHERE id = $1`, [d.id])).rejects.toThrow(/already reviewed/);

    const f = await docs.file(d.id, staff);
    expect(f.contentType).toBe('application/pdf');
    const viewed = await db.pool.query(`SELECT count(*)::int AS n FROM audit_event WHERE action = 'document.viewed' AND subject_id = $1`, [d.id]);
    expect(viewed.rows[0].n).toBe(1);

    // a file swapped in storage is detected, not served
    const key = (await db.pool.query('SELECT storage_key FROM customer_document WHERE id = $1', [d.id])).rows[0].storage_key;
    store.objects.set(key, { body: Buffer.from('%PDF-tampered'), contentType: 'application/pdf' });
    await expect(docs.file(d.id, staff)).rejects.toThrow(/does not match its hash/);
  });

  it('a customer sees their own documents and the reasons for rejections', async () => {
    const mine = await docs.forPerson(customer);
    expect(mine.length).toBeGreaterThanOrEqual(3);
    expect(mine.find((d) => d.status === 'rejected')!.reviewNote).toMatch(/older than 3 months/);
    expect(mine.every((d) => !('storageKey' in d) && !('sha256' in d))).toBe(true);
  });

  it('licences carry their number, sealed, and an expiry date in the future', async () => {
    const p = (await db.pool.query(`INSERT INTO person (phone, full_name) VALUES ('+2348060000021', 'Test Person') RETURNING id`)).rows[0].id;
    await expect(docs.upload(p, 'drivers_licence', jpeg())).rejects.toMatchObject({ code: 'invalid_details' });
    await expect(docs.upload(p, 'drivers_licence', jpeg(), { expiresOn: '2030-01-01' })).rejects.toMatchObject({ code: 'invalid_details' });
    await expect(docs.upload(p, 'drivers_licence', jpeg(), { ...LIC, expiresOn: '2026-12-11' })).rejects.toMatchObject({ code: 'invalid_details' });
    await expect(docs.upload(p, 'drivers_licence', jpeg(), { ...LIC, number: '<script>' })).rejects.toMatchObject({ code: 'invalid_details' });
    await expect(docs.upload(p, 'national_id', jpeg(), { ...NIN, expiresOn: '2030-01-01' })).rejects.toMatchObject({ code: 'invalid_details' });
    const d = await docs.upload(p, 'drivers_licence', jpeg(), { ...LIC, expiresOn: '2026-12-12' }); // valid through today
    expect(d).toMatchObject({ numberLast4: '5678', expiresOn: '2026-12-12' });
    const row = (await db.pool.query('SELECT number_enc FROM customer_document WHERE id = $1', [d.id])).rows[0];
    expect(row.number_enc).not.toContain('ABC12345678');
    const audit = await db.pool.query(`SELECT details FROM audit_event WHERE action = 'document.uploaded' AND subject_id = $1`, [d.id]);
    expect(JSON.stringify(audit.rows[0].details)).not.toContain('12345678');
    // What was reviewed cannot be changed afterwards.
    await expect(db.pool.query(`UPDATE customer_document SET expires_on = '2040-01-01' WHERE id = $1`, [d.id])).rejects.toThrow(/immutable/);
  });

  it('bike photos come from the camera step: taken just now, with a location, never a PDF', async () => {
    const p = (await db.pool.query(`INSERT INTO person (phone, full_name) VALUES ('+2348060000022', 'Test Person') RETURNING id`)).rows[0].id;
    const here = { lat: 9.03, lng: 7.58 };
    await expect(docs.upload(p, 'bike_front', jpeg())).rejects.toMatchObject({ code: 'camera_required' });
    await expect(docs.upload(p, 'bike_front', jpeg(), { capture: { at: new Date(now.getTime() - MAX_CAPTURE_AGE_MS - 1000), ...here } })).rejects.toMatchObject({ code: 'camera_required' });
    await expect(docs.upload(p, 'bike_front', jpeg(), { capture: { at: new Date(now.getTime() + 10 * 60_000), ...here } })).rejects.toMatchObject({ code: 'camera_required' });
    await expect(docs.upload(p, 'bike_front', jpeg(), { capture: { at: now, lat: Number.NaN, lng: 7.58 } })).rejects.toMatchObject({ code: 'camera_required' });
    await expect(docs.upload(p, 'bike_front', pdf(), { capture: { at: now, ...here } })).rejects.toMatchObject({ code: 'unsupported_type' });
    await expect(docs.upload(p, 'national_id', jpeg(), { ...NIN, capture: { at: now, ...here } })).rejects.toMatchObject({ code: 'invalid_details' });
    const d = await docs.upload(p, 'bike_front', jpeg(), { capture: { at: new Date(now.getTime() - 60_000), ...here } });
    expect(d).toMatchObject({ kind: 'bike_front', captureLat: 9.03, captureLng: 7.58 });
    // The database refuses a bike photo without a capture, whatever the code does.
    await expect(
      db.pool.query(
        `INSERT INTO customer_document (person_id, kind, content_type, size_bytes, sha256, storage_key) VALUES ($1, 'bike_left', 'image/jpeg', 1, $2, 'kyc/x/y.jpg')`,
        [p, 'f'.repeat(64)],
      ),
    ).rejects.toThrow(/customer_document_photo_check/);
  });
});
