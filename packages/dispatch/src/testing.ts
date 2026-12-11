import { randomBytes } from 'node:crypto';
import type { Queryable } from '@project/identity';
import { BIKE_PHOTO_KINDS, LOCATION_CONSENT_VERSION, RIDER_TERMS_VERSION } from './onboarding.js';

/**
 * Tests only: gives a rider everything onboarding requires, already accepted by `reviewerId`, so a
 * test about deliveries or payouts can activate them in one step. Never called by the app.
 */
export async function seedOnboardedRiderForTests(db: Queryable, personId: string, reviewerId: string, opts: { expiresOn?: string; capturedAt?: Date } = {}) {
  const kind = (await db.query<{ kind: string }>('SELECT kind FROM rider WHERE person_id = $1', [personId])).rows[0]?.kind;
  if (!kind) throw new Error('not a rider');
  const phone = (n: number) => `+23480${String(n).padStart(8, '0')}`;
  const seed = Math.floor(Math.random() * 90_000_000);
  await db.query(
    `INSERT INTO rider_profile (person_id, address_line, area, landmark, lga, state, years_riding, dispatch_before, android_phone,
                                guarantor_name, guarantor_phone, guarantor_relationship, guarantor_address,
                                emergency_name, emergency_phone, emergency_relationship,
                                terms_version, terms_accepted_at, location_consent_version, location_consent_at, updated_at)
     VALUES ($1, '4 Test Close', 'Mararaba', 'By the market', 'Karu', 'Nasarawa', 3, false, true,
             'Guarantor Person', $2, 'Uncle', '6 Test Close', 'Emergency Person', $3, 'Sister', $4, now(), $5, now(), now())
     ON CONFLICT (person_id) DO NOTHING`,
    [personId, phone(seed), phone(seed + 1), RIDER_TERMS_VERSION, LOCATION_CONSENT_VERSION],
  );
  const expires = opts.expiresOn ?? '2099-01-01';
  const doc = (k: string, extra: { expires?: string | null; captured?: Date | null } = {}) =>
    db.query(
      `INSERT INTO customer_document (person_id, kind, content_type, size_bytes, sha256, storage_key, status, reviewed_by, reviewed_at,
                                      expires_on, captured_at, capture_lat, capture_lng, number_enc, number_last4)
       VALUES ($1, $2, 'image/jpeg', 10, $3, $4, 'accepted', $5, now(), $6, $7, $8, $9, $10, $11)`,
      [
        personId,
        k,
        randomBytes(32).toString('hex'),
        `kyc/${personId}/${randomBytes(6).toString('hex')}.jpg`,
        reviewerId,
        extra.expires ?? null,
        extra.captured ?? null,
        extra.captured ? 9.03 : null,
        extra.captured ? 7.58 : null,
        k === 'drivers_licence' || k === 'motorcycle_insurance' || k === 'vehicle_licence' ? 'sealed-for-tests' : null,
        k === 'drivers_licence' || k === 'motorcycle_insurance' || k === 'vehicle_licence' ? '1234' : null,
      ],
    );
  await doc('drivers_licence', { expires });
  if (kind === 'own_bike') {
    await db.query(
      `INSERT INTO rider_vehicle (person_id, plate, make, model, year, colour, has_box, created_at) VALUES ($1, $2, 'Bajaj', 'Boxer', 2022, 'Red', true, now())`,
      [personId, `T${randomBytes(4).toString('hex').toUpperCase().slice(0, 7)}`],
    );
    await doc('motorcycle_insurance', { expires });
    await doc('vehicle_licence', { expires });
    for (const k of BIKE_PHOTO_KINDS) await doc(k, { captured: opts.capturedAt ?? new Date() });
  }
}
