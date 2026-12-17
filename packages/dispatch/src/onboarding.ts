import type { Messaging } from '@project/adapters';
import { inTransaction, normalizeNigerianMobile, recordAudit, type PoolLike, type Queryable } from '@project/identity';
import { lagosDay } from './time.js';

/** Wording versions the rider accepts. Changing the wording means a new version, accepted again. */
export const RIDER_TERMS_VERSION = 'rider-terms-v1';
export const LOCATION_CONSENT_VERSION = 'rider-location-v1';

export const BIKE_PHOTO_KINDS = ['bike_front', 'bike_left', 'bike_right', 'bike_tyres', 'bike_with_rider'] as const;
/** Bike photos are retaken after a year; the rider keeps riding for 30 more days while they do. */
export const PHOTO_REFRESH_DAYS = 365;
export const PHOTO_GRACE_DAYS = 30;
/** Reminders before a required document expires. */
export const REMINDER_DAYS = [30, 7, 1] as const;

export type ChecklistKey =
  | 'profile'
  | 'drivers_licence'
  | 'vehicle'
  | 'motorcycle_insurance'
  | 'vehicle_licence'
  | 'roadworthiness'
  | (typeof BIKE_PHOTO_KINDS)[number];

export type ItemState = 'missing' | 'submitted' | 'rejected' | 'accepted' | 'expired' | 'refresh_due';

export interface ChecklistItem {
  key: ChecklistKey;
  required: boolean;
  state: ItemState;
  /** Satisfies the requirement right now (accepted and in date). */
  ok: boolean;
  expiresOn: string | null;
  note: string | null;
}

export interface ChecklistDoc {
  kind: string;
  status: 'submitted' | 'accepted' | 'rejected' | 'replaced';
  expiresOn: string | null;
  capturedAt: Date | null;
  uploadedAt: Date;
  reviewNote: string | null;
}

export class OnboardingError extends Error {
  constructor(
    readonly code: 'not_a_rider' | 'invalid' | 'not_own_bike' | 'plate_taken',
    message?: string,
  ) {
    super(message ?? code);
    this.name = 'OnboardingError';
  }
}

const DAY = 86_400_000;

/**
 * What a rider must have, and where each item stands on `today` (Lagos date). Pure: the rules
 * live here and nowhere else, so the app, the console, approval and the nightly job agree.
 */
export function evaluateChecklist(
  kind: 'own_bike' | 'financed',
  hasProfile: boolean,
  hasVehicle: boolean,
  docs: ChecklistDoc[],
  now: Date,
): { items: ChecklistItem[]; complete: boolean; missing: ChecklistKey[] } {
  const today = lagosDay(now);
  const live = docs.filter((d) => d.status !== 'replaced');
  const docItem = (key: ChecklistKey, required: boolean): ChecklistItem => {
    const mine = live.filter((d) => d.kind === key).sort((a, b) => b.uploadedAt.getTime() - a.uploadedAt.getTime());
    const isPhoto = (BIKE_PHOTO_KINDS as readonly string[]).includes(key);
    const age = (d: ChecklistDoc) => (d.capturedAt ? now.getTime() - d.capturedAt.getTime() : 0);
    const inDate = (d: ChecklistDoc) => (d.expiresOn ? d.expiresOn >= today : true) && (!isPhoto || age(d) <= (PHOTO_REFRESH_DAYS + PHOTO_GRACE_DAYS) * DAY);
    // An accepted, in-date document satisfies the requirement even while a newer upload waits.
    const good = mine.find((d) => d.status === 'accepted' && inDate(d));
    const latest = mine[0];
    let state: ItemState;
    if (!latest) state = 'missing';
    else if (latest.status === 'submitted') state = 'submitted';
    else if (latest.status === 'rejected') state = good ? 'accepted' : 'rejected';
    else if (!inDate(latest)) state = 'expired';
    else if (isPhoto && age(latest) > PHOTO_REFRESH_DAYS * DAY) state = 'refresh_due';
    else state = 'accepted';
    const shown = good ?? latest;
    return {
      key,
      required,
      state,
      ok: !!good,
      expiresOn: shown?.expiresOn ?? null,
      note: latest?.status === 'rejected' ? latest.reviewNote : null,
    };
  };
  const items: ChecklistItem[] = [
    { key: 'profile', required: true, state: hasProfile ? 'accepted' : 'missing', ok: hasProfile, expiresOn: null, note: null },
    docItem('drivers_licence', true),
  ];
  if (kind === 'own_bike') {
    items.push(
      { key: 'vehicle', required: true, state: hasVehicle ? 'accepted' : 'missing', ok: hasVehicle, expiresOn: null, note: null },
      docItem('motorcycle_insurance', true),
      docItem('vehicle_licence', true),
      ...BIKE_PHOTO_KINDS.map((k) => docItem(k, true)),
      docItem('roadworthiness', false),
    );
  }
  const missing = items.filter((i) => i.required && !i.ok).map((i) => i.key);
  return { items, complete: missing.length === 0, missing };
}

export interface ProfileInput {
  addressLine: string;
  area: string;
  landmark: string;
  lga: string;
  state: string;
  yearsRiding: number;
  dispatchBefore: boolean;
  dispatchWith?: string | null;
  androidPhone: boolean;
  guarantor: { name: string; phone: string; relationship: string; address: string };
  emergency: { name: string; phone: string; relationship: string };
  acceptTerms: true;
  acceptLocation: true;
}

export interface VehicleInput {
  plate: string;
  make: string;
  model: string;
  year: number;
  colour: string;
  hasBox: boolean;
}

/** Plates are stored as typed on the plate, without spaces: "ABJ 123 XY" → "ABJ123XY". */
export const normalizePlate = (p: string) => p.toUpperCase().replace(/[\s.]/g, '');

/**
 * Rider onboarding: what the rider tells us, what they must hold, and keeping it current.
 * Documents themselves are uploaded and reviewed through the customer document service.
 */
export class RiderOnboardingService {
  constructor(
    private readonly pool: PoolLike,
    private readonly messaging: Messaging,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  private async riderKind(db: Queryable, personId: string): Promise<'own_bike' | 'financed'> {
    const r = (await db.query<{ kind: 'own_bike' | 'financed' }>('SELECT kind FROM rider WHERE person_id = $1', [personId])).rows[0];
    if (!r) throw new OnboardingError('not_a_rider');
    return r.kind;
  }

  async saveProfile(personId: string, input: ProfileInput) {
    const gPhone = normalizeNigerianMobile(input.guarantor.phone);
    const ePhone = normalizeNigerianMobile(input.emergency.phone);
    if (!gPhone) throw new OnboardingError('invalid', "Enter your guarantor's Nigerian mobile number");
    if (!ePhone) throw new OnboardingError('invalid', "Enter your emergency contact's Nigerian mobile number");
    const own = (await this.pool.query<{ phone: string | null }>('SELECT phone FROM person WHERE id = $1', [personId])).rows[0]?.phone;
    if (own && (gPhone === own || ePhone === own)) throw new OnboardingError('invalid', 'Your guarantor and emergency contact must be other people, with their own numbers');
    if (gPhone === ePhone && input.guarantor.name.trim() === input.emergency.name.trim()) {
      throw new OnboardingError('invalid', 'Give a different person as your emergency contact');
    }
    if (!input.dispatchBefore && input.dispatchWith) throw new OnboardingError('invalid', 'Leave "who with" empty if you have not done dispatch before');
    const now = this.clock();
    await inTransaction(this.pool, async (tx) => {
      await this.riderKind(tx, personId);
      await tx.query(
        `INSERT INTO rider_profile (person_id, address_line, area, landmark, lga, state, years_riding, dispatch_before, dispatch_with, android_phone,
                                    guarantor_name, guarantor_phone, guarantor_relationship, guarantor_address,
                                    emergency_name, emergency_phone, emergency_relationship,
                                    terms_version, terms_accepted_at, location_consent_version, location_consent_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$19,$19)
         ON CONFLICT (person_id) DO UPDATE SET
           address_line = EXCLUDED.address_line, area = EXCLUDED.area, landmark = EXCLUDED.landmark, lga = EXCLUDED.lga, state = EXCLUDED.state,
           years_riding = EXCLUDED.years_riding, dispatch_before = EXCLUDED.dispatch_before, dispatch_with = EXCLUDED.dispatch_with,
           android_phone = EXCLUDED.android_phone, guarantor_name = EXCLUDED.guarantor_name, guarantor_phone = EXCLUDED.guarantor_phone,
           guarantor_relationship = EXCLUDED.guarantor_relationship, guarantor_address = EXCLUDED.guarantor_address,
           emergency_name = EXCLUDED.emergency_name, emergency_phone = EXCLUDED.emergency_phone, emergency_relationship = EXCLUDED.emergency_relationship,
           -- Agreements keep the first acceptance of a version; a new version is a new acceptance.
           terms_accepted_at = CASE WHEN rider_profile.terms_version = EXCLUDED.terms_version THEN rider_profile.terms_accepted_at ELSE EXCLUDED.terms_accepted_at END,
           terms_version = EXCLUDED.terms_version,
           location_consent_at = CASE WHEN rider_profile.location_consent_version = EXCLUDED.location_consent_version THEN rider_profile.location_consent_at ELSE EXCLUDED.location_consent_at END,
           location_consent_version = EXCLUDED.location_consent_version,
           updated_at = EXCLUDED.updated_at`,
        [
          personId,
          input.addressLine.trim(),
          input.area.trim(),
          input.landmark.trim(),
          input.lga.trim(),
          input.state.trim(),
          input.yearsRiding,
          input.dispatchBefore,
          input.dispatchWith?.trim() || null,
          input.androidPhone,
          input.guarantor.name.trim(),
          gPhone,
          input.guarantor.relationship.trim(),
          input.guarantor.address.trim(),
          input.emergency.name.trim(),
          ePhone,
          input.emergency.relationship.trim(),
          RIDER_TERMS_VERSION,
          now,
          LOCATION_CONSENT_VERSION,
        ],
      );
      // The audit keeps which agreements were accepted, not the personal details themselves.
      await recordAudit(tx, {
        actorId: personId,
        actorKind: 'person',
        action: 'rider.profile_saved',
        subjectType: 'person',
        subjectId: personId,
        details: { termsVersion: RIDER_TERMS_VERSION, locationConsentVersion: LOCATION_CONSENT_VERSION },
      });
    });
  }

  async setVehicle(personId: string, input: VehicleInput) {
    const plate = normalizePlate(input.plate);
    if (!/^[A-Z0-9-]{5,12}$/.test(plate)) throw new OnboardingError('invalid', 'Enter the plate number as it is on the plate');
    const year = input.year;
    const thisYear = this.clock().getUTCFullYear();
    if (year < 1980 || year > thisYear + 1) throw new OnboardingError('invalid', 'Enter the year the bike was made');
    const now = this.clock();
    try {
      await inTransaction(this.pool, async (tx) => {
        if ((await this.riderKind(tx, personId)) !== 'own_bike') throw new OnboardingError('not_own_bike', 'Financed bikes are already on record');
        await tx.query('SELECT 1 FROM rider WHERE person_id = $1 FOR UPDATE', [personId]);
        const cur = (
          await tx.query<{ id: string; plate: string; make: string; model: string; year: number; colour: string; has_box: boolean }>(
            'SELECT id, plate, make, model, year, colour, has_box FROM rider_vehicle WHERE person_id = $1 AND retired_at IS NULL',
            [personId],
          )
        ).rows[0];
        const same =
          cur &&
          cur.plate === plate &&
          cur.make === input.make.trim() &&
          cur.model === input.model.trim() &&
          cur.year === year &&
          cur.colour === input.colour.trim() &&
          cur.has_box === input.hasBox;
        if (same) return;
        if (cur) await tx.query('UPDATE rider_vehicle SET retired_at = $2 WHERE id = $1', [cur.id, now]);
        const { rows } = await tx.query<{ id: string }>(
          `INSERT INTO rider_vehicle (person_id, plate, make, model, year, colour, has_box, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
          [personId, plate, input.make.trim(), input.model.trim(), year, input.colour.trim(), input.hasBox, now],
        );
        await recordAudit(tx, {
          actorId: personId,
          actorKind: 'person',
          action: 'rider.vehicle_set',
          subjectType: 'rider_vehicle',
          subjectId: rows[0]!.id,
          details: { plate, replaces: cur?.id ?? null },
        });
      });
    } catch (e) {
      if ((e as { code?: string; constraint?: string }).code === '23505') throw new OnboardingError('plate_taken', 'This plate is already registered to another rider. Call us if it is your bike.');
      throw e;
    }
  }

  /** Everything the rider and staff see about onboarding. */
  async status(personId: string, db: Queryable = this.pool) {
    const kind = await this.riderKind(db, personId);
    const profile = (
      await db.query(
        `SELECT address_line AS "addressLine", area, landmark, lga, state, years_riding AS "yearsRiding", dispatch_before AS "dispatchBefore",
                dispatch_with AS "dispatchWith", android_phone AS "androidPhone",
                guarantor_name AS "guarantorName", guarantor_phone AS "guarantorPhone", guarantor_relationship AS "guarantorRelationship", guarantor_address AS "guarantorAddress",
                emergency_name AS "emergencyName", emergency_phone AS "emergencyPhone", emergency_relationship AS "emergencyRelationship",
                terms_version AS "termsVersion", terms_accepted_at AS "termsAcceptedAt", location_consent_at AS "locationConsentAt", updated_at AS "updatedAt"
           FROM rider_profile WHERE person_id = $1`,
        [personId],
      )
    ).rows[0] ?? null;
    const vehicle = (
      await db.query(
        `SELECT plate, make, model, year, colour, has_box AS "hasBox", created_at AS "createdAt" FROM rider_vehicle WHERE person_id = $1 AND retired_at IS NULL`,
        [personId],
      )
    ).rows[0] ?? null;
    const docs = await this.docs(db, personId);
    const check = evaluateChecklist(kind, !!profile, !!vehicle, docs, this.clock());
    return { kind, profile, vehicle, ...check };
  }

  private async docs(db: Queryable, personId: string): Promise<ChecklistDoc[]> {
    const { rows } = await db.query<{ kind: string; status: ChecklistDoc['status']; expires_on: string | null; captured_at: Date | null; uploaded_at: Date; review_note: string | null }>(
      `SELECT kind, status, to_char(expires_on, 'YYYY-MM-DD') AS expires_on, captured_at, uploaded_at, review_note FROM customer_document WHERE person_id = $1`,
      [personId],
    );
    return rows.map((r) => ({ kind: r.kind, status: r.status, expiresOn: r.expires_on, capturedAt: r.captured_at, uploadedAt: r.uploaded_at, reviewNote: r.review_note }));
  }

  /** Approval needs every required item. Used inside the decision transaction. */
  async assertComplete(tx: Queryable, personId: string) {
    const s = await this.status(personId, tx);
    return s.missing;
  }

  /**
   * After staff accept a document: a rider the nightly check suspended, whose items are all in
   * order again, rides again. Staff-made suspensions are never lifted automatically.
   */
  async restoreIfComplete(personId: string): Promise<boolean> {
    return inTransaction(this.pool, async (tx) => {
      const r = (await tx.query<{ auto_suspended_for: string | null }>('SELECT auto_suspended_for FROM rider WHERE person_id = $1 FOR UPDATE', [personId])).rows[0];
      if (!r?.auto_suspended_for) return false;
      const s = await this.status(personId, tx);
      if (!s.complete) return false;
      await tx.query(`UPDATE rider SET status = 'active', auto_suspended_for = NULL, status_note = NULL, decided_at = $2, decided_by = NULL WHERE person_id = $1`, [personId, this.clock()]);
      await recordAudit(tx, { actorId: null, actorKind: 'system', action: 'rider.restored', subjectType: 'person', subjectId: personId, details: { was: r.auto_suspended_for } });
      return true;
    });
  }

  /**
   * Nightly: reminders before required documents expire, then suspend active riders whose
   * required items have lapsed (or whose grace period for the new checks has ended).
   */
  async runDaily(): Promise<{ reminders: number; suspended: number }> {
    const now = this.clock();
    const today = lagosDay(now);
    let reminders = 0;
    let suspended = 0;

    for (const days of REMINDER_DAYS) {
      const target = lagosDay(new Date(now.getTime() + days * DAY));
      const { rows } = await this.pool.query<{ id: string; person_id: string; kind: string; phone: string; expires_on: string }>(
        `SELECT d.id, d.person_id, d.kind, p.phone, to_char(d.expires_on, 'YYYY-MM-DD') AS expires_on
           FROM customer_document d JOIN rider r ON r.person_id = d.person_id JOIN person p ON p.id = d.person_id
          WHERE d.status = 'accepted' AND d.expires_on = $1::date AND d.kind IN ('drivers_licence', 'motorcycle_insurance', 'vehicle_licence')
            AND r.status = 'active'
            AND NOT EXISTS (SELECT 1 FROM document_expiry_reminder x WHERE x.document_id = d.id AND x.days_before = $2)`,
        [target, days],
      );
      for (const d of rows) {
        // Record first: a reminder is better missed than sent twice on a retry.
        const ins = await this.pool.query('INSERT INTO document_expiry_reminder (document_id, days_before, sent_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [d.id, days, now]);
        if (!ins.rowCount) continue;
        // In the rider's app (push and inbox), not SMS.
        await this.messaging.send('push', d.person_id, 'push_rider_document_expiring', { document: d.kind, expiresOn: d.expires_on, days: String(days) }).catch(() => undefined);
        reminders++;
      }
    }

    const active = await this.pool.query<{ person_id: string; onboarding_grace_until: Date | null; phone: string | null }>(
      `SELECT r.person_id, r.onboarding_grace_until, p.phone FROM rider r JOIN person p ON p.id = r.person_id WHERE r.status = 'active'`,
    );
    for (const r of active.rows) {
      if (r.onboarding_grace_until && r.onboarding_grace_until > now) continue;
      const done = await inTransaction(this.pool, async (tx) => {
        const cur = (await tx.query<{ status: string }>('SELECT status FROM rider WHERE person_id = $1 FOR UPDATE', [r.person_id])).rows[0];
        if (cur?.status !== 'active') return null;
        const s = await this.status(r.person_id, tx);
        if (s.complete) return null;
        const reason = s.missing[0]!;
        await tx.query(
          `UPDATE rider SET status = 'suspended', online = false, auto_suspended_for = $2, status_note = $3, decided_at = $4, decided_by = NULL, onboarding_grace_until = NULL
            WHERE person_id = $1`,
          [r.person_id, reason, SUSPEND_NOTE[reason], now],
        );
        await recordAudit(tx, { actorId: null, actorKind: 'system', action: 'rider.auto_suspended', subjectType: 'person', subjectId: r.person_id, details: { missing: s.missing, day: today } });
        return reason;
      });
      if (done) {
        suspended++;
        await this.messaging.send('push', r.person_id, 'push_rider_suspended', { reason: SUSPEND_NOTE[done] }).catch(() => undefined);
      }
    }
    return { reminders, suspended };
  }
}

/** What the rider is told, in the app and by SMS, when the nightly check suspends them. */
export const SUSPEND_NOTE: Record<ChecklistKey, string> = {
  profile: 'Complete your rider details in the app to start riding again.',
  drivers_licence: "Your driver's licence has expired or is missing. Upload a valid one in the app.",
  vehicle: 'Add your bike details in the app to start riding again.',
  motorcycle_insurance: 'Your bike insurance has expired or is missing. Upload a valid certificate in the app.',
  vehicle_licence: "Your bike's vehicle licence has expired or is missing. Upload a valid one in the app.",
  roadworthiness: 'Upload your roadworthiness certificate in the app.',
  bike_front: 'Retake your bike photos in the app to start riding again.',
  bike_left: 'Retake your bike photos in the app to start riding again.',
  bike_right: 'Retake your bike photos in the app to start riding again.',
  bike_tyres: 'Retake your bike photos in the app to start riding again.',
  bike_with_rider: 'Retake your bike photos in the app to start riding again.',
};
