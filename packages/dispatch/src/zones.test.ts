import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { MemoryDocumentStore, SandboxCheckout, SandboxMessaging, SandboxRoutes } from '@project/adapters';
import { createTestDatabase, type TestDatabase } from '@project/db';
import { DispatchService, PLACEHOLDER_PRICING } from './service.js';
import { pointInPolygon, validatePolygon, type LatLng } from './zones.js';

// A square around central Abuja (illustrative only, not a real boundary).
const SQUARE: LatLng[] = [
  [9.05, 7.48],
  [9.05, 7.52],
  [9.09, 7.52],
  [9.09, 7.48],
];
const INSIDE = { lat: 9.07, lng: 7.5 };
const MARARABA = { lat: 9.0333, lng: 7.5833, address: 'Mararaba main market' };
const KARU = { lat: 9.0167, lng: 7.5667, address: 'Karu site, plot 12' };

describe('zone geometry', () => {
  it('finds points inside, outside and on the edge (the edge counts as inside)', () => {
    expect(pointInPolygon(INSIDE, SQUARE)).toBe(true);
    expect(pointInPolygon(MARARABA, SQUARE)).toBe(false);
    expect(pointInPolygon({ lat: 9.05, lng: 7.5 }, SQUARE)).toBe(true);
    expect(pointInPolygon({ lat: 9.07, lng: 7.48 }, SQUARE)).toBe(true);
    // A concave shape: the notch is outside.
    const L: LatLng[] = [
      [9.0, 7.4],
      [9.0, 7.6],
      [9.05, 7.6],
      [9.05, 7.5],
      [9.1, 7.5],
      [9.1, 7.4],
    ];
    expect(pointInPolygon({ lat: 9.08, lng: 7.55 }, L)).toBe(false);
    expect(pointInPolygon({ lat: 9.08, lng: 7.45 }, L)).toBe(true);
  });

  it('accepts a real area in Nigeria and refuses anything else', () => {
    expect(validatePolygon([...SQUARE, SQUARE[0]])).toHaveLength(4); // the closing point is dropped
    expect(() => validatePolygon([[9.05, 7.48], [9.06, 7.49]])).toThrow(/at least 3/);
    // Swapped latitude and longitude is caught where it leaves Nigeria (Lagos: 6.5°N, 3.4°E becomes 3.4°N).
    expect(() => validatePolygon([[3.4, 6.5], [3.45, 6.5], [3.45, 6.55]])).toThrow(/latitude then longitude/);
    expect(() => validatePolygon([[9.0, 7.4], [9.1, 7.5], [9.2, 7.6]])).toThrow(/enclose an area/); // a line
    expect(() => validatePolygon([[9.0, 'x'], [9.1, 7.5], [9.2, 7.6]])).toThrow(/latitude, longitude/);
    expect(() => validatePolygon('9.0,7.4')).toThrow();
  });
});

describe('restricted zones refuse deliveries', () => {
  let db: TestDatabase;
  let now = new Date('2026-12-12T09:00:00Z');
  let svc: DispatchService;
  let staff: string;
  let other: string;
  let customer: string;

  beforeAll(async () => {
    db = await createTestDatabase();
    staff = (await db.pool.query(`INSERT INTO person (email, full_name) VALUES ('ops@x.com', 'Ops') RETURNING id`)).rows[0].id;
    other = (await db.pool.query(`INSERT INTO person (email, full_name) VALUES ('ops2@x.com', 'Ops Two') RETURNING id`)).rows[0].id;
    customer = (await db.pool.query(`INSERT INTO person (phone, full_name) VALUES ('+2348091110000', 'Sender') RETURNING id`)).rows[0].id;
    await db.pool.query(`UPDATE product_setting SET live = true WHERE product_code = 'dispatch'`);
  });
  afterAll(async () => db?.drop());
  beforeEach(async () => {
    now = new Date('2026-12-12T09:00:00Z');
    svc = new DispatchService(db.pool, new SandboxRoutes(), new SandboxCheckout('zones-test-secret-1'), new SandboxMessaging(), { codePepper: randomBytes(32), photos: new MemoryDocumentStore() }, () => now);
    await svc.setPricing(PLACEHOLDER_PRICING, null, true);
    await db.pool.query('DELETE FROM delivery_zone');
  });

  it('a quote with a pickup or drop-off inside a zone is refused, naming the zone', async () => {
    await svc.zones.save(staff, { name: 'Central Area', polygon: SQUARE, sourceNote: 'Test boundary, not real' });
    await expect(svc.quote(customer, { ...INSIDE, address: 'Inside' }, KARU)).rejects.toMatchObject({ code: 'restricted_zone', message: expect.stringMatching(/Central Area.*pickup/) });
    await expect(svc.quote(customer, MARARABA, { ...INSIDE, address: 'Inside' })).rejects.toMatchObject({ code: 'restricted_zone', message: expect.stringMatching(/drop-off/) });
    expect((await svc.quote(customer, MARARABA, KARU)).fareKobo).toBeTruthy();
  });

  it('a zone added after the quote still stops the booking, before payment', async () => {
    const q = await svc.quote(customer, MARARABA, KARU);
    await svc.zones.save(staff, { name: 'Karu test zone', polygon: [[9.0, 7.55], [9.0, 7.58], [9.03, 7.58], [9.03, 7.55]], sourceNote: 'Test boundary, not real' });
    await expect(svc.book(customer, { quoteId: q.quoteId, paymentMethod: 'in_app', recipientName: 'Ada', recipientPhone: '08035550101', parcel: { size: 'small', category: 'documents', declaredValueKobo: '2000000', fragile: false, prohibitedListVersion: 1, prohibitedConfirmed: true } })).rejects.toMatchObject({ code: 'restricted_zone' });
    expect((await db.pool.query('SELECT count(*)::int AS n FROM dispatch_job')).rows[0].n).toBe(0);
  });

  it('edits make a new version; a stale edit or removal is refused; removing a zone needs a reason', async () => {
    const v1 = await svc.zones.save(staff, { name: 'Garki', polygon: SQUARE, sourceNote: 'Test boundary, not real' });
    const v2 = await svc.zones.save(other, { zoneKey: v1.zoneKey, replacesVersion: 1, name: 'Garki II', polygon: SQUARE, sourceNote: 'Test boundary, revised' });
    expect(v2.version).toBe(2);
    await expect(svc.zones.save(staff, { zoneKey: v1.zoneKey, replacesVersion: 1, name: 'Garki', polygon: SQUARE, sourceNote: 'Late edit' })).rejects.toMatchObject({ code: 'stale' });
    expect((await svc.zones.current()).map((z) => z.name)).toEqual(['Garki II']);
    const history = (await db.pool.query('SELECT version, retired_at IS NOT NULL AS retired FROM delivery_zone WHERE zone_key = $1 ORDER BY version', [v1.zoneKey])).rows;
    expect(history).toEqual([
      { version: 1, retired: true },
      { version: 2, retired: false },
    ]);
    await expect(svc.zones.remove(staff, v1.zoneKey, 2, 'no')).rejects.toMatchObject({ code: 'invalid' });
    await expect(svc.zones.remove(staff, v1.zoneKey, 1, 'Ban lifted')).rejects.toMatchObject({ code: 'stale' });
    await svc.zones.remove(staff, v1.zoneKey, 2, 'Ban lifted for this district');
    expect(await svc.zones.current()).toEqual([]);
    expect((await svc.quote(customer, { ...INSIDE, address: 'Inside' }, KARU)).fareKobo).toBeTruthy();
    const audit = (
      await db.pool.query(`SELECT action FROM audit_event WHERE action LIKE 'dispatch.zone_%' AND details->>'zoneKey' = $1 ORDER BY occurred_at`, [v1.zoneKey])
    ).rows.map((r) => r.action);
    expect(audit).toEqual(['dispatch.zone_added', 'dispatch.zone_changed', 'dispatch.zone_removed']);
  });
});
