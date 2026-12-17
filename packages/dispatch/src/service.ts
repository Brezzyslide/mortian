import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Checkout, DocumentStore, Messaging, Point, RefundOutcome, Routes } from '@project/adapters';
import { haversineMeters, RefundRejectedError } from '@project/adapters';
import { formatNaira, kobo } from '@project/domain';
import { maskPhone, normalizeNigerianMobile, recordAudit, type PoolLike, type Queryable } from '@project/identity';
import { accountBalance, postEntryInTx, type LedgerLine } from '@project/ledger';
import { RiderOnboardingService } from './onboarding.js';
import { lagosDay, lagosTime } from './time.js';
import { DeliveryZoneService } from './zones.js';
import { canCarry, currentProhibitedList, validateParcel, type Parcel, type ParcelInput, type RefusalReason, REFUSAL_REASONS } from './parcels.js';

/** A rider position older than this is not shown to the customer. */
export const RIDER_FIX_MAX_AGE_MS = 10 * 60_000;

/** Dispatch book accounts. Nothing here ever touches the financing book. */
export const dsp = {
  clearing: (provider: string) => `dsp:clearing:${provider}`,
  prepaid: (jobRef: string) => `dsp:prepaid:${jobRef}`,
  /** Credit balance: we owe the rider. Debit balance: the rider owes us (cash commissions). */
  rider: (riderRef: string) => `dsp:rider:${riderRef}`,
  commission: 'dsp:income:commission',
  refund: (jobRef: string) => `dsp:refund_payable:${jobRef}`,
  /** Cash riders hand in at the office, held until finance banks it. */
  officeCash: 'dsp:cash:office',
  /** Fares for deliveries the company booked (buy and deliver), owed by the company to this book. */
  companyDeliveries: 'dsp:receivable:company_deliveries',
  /** Call-out fees the company pays riders who refuse a prohibited cash parcel (no prepaid fare to take it from). */
  calloutExpense: 'dsp:expense:callout',
};

export class DispatchError extends Error {
  constructor(
    readonly code:
      | 'not_found'
      | 'not_live'
      | 'no_pricing'
      | 'invalid_contact'
      | 'quote_expired'
      | 'quote_used'
      | 'invalid_phone'
      | 'invalid_status'
      | 'not_a_rider'
      | 'rider_not_active'
      | 'already_rider'
      | 'onboarding_incomplete'
      | 'restricted_zone'
      | 'finance_account_not_eligible'
      | 'licence_not_accepted'
      | 'job_taken'
      | 'rider_busy'
      | 'cash_debt_limit'
      | 'too_far'
      | 'code_invalid'
      | 'code_locked'
      | 'own_job'
      | 'same_person'
      | 'nothing_owed'
      | 'amount_too_high'
      | 'link_open'
      | 'receipt_used'
      | 'not_buy_and_deliver'
      | 'already_booked'
      | 'needs_box'
      | 'photo_required'
      | 'invalid_photo'
      | 'not_configured',
    message?: string,
  ) {
    super(message ?? code);
  }
}

export interface PricingInput {
  baseFareKobo: bigint;
  perKmKobo: bigint;
  minFareKobo: bigint;
  commissionBps: number;
  cashDebtLimitKobo: bigint;
  searchRadiusM: number;
  /** Most the company pays for a lost or damaged parcel. Placeholder until decided. */
  liabilityCapKobo?: bigint;
  /** Paid to a rider who refuses a prohibited parcel at pickup. Placeholder until decided. */
  calloutFeeKobo?: bigint;
}

/** Placeholder prices for testing. Not market research: set real ones in the console. */
export const PLACEHOLDER_PRICING: PricingInput = {
  baseFareKobo: 50_000n, // ₦500
  perKmKobo: 15_000n, // ₦150 / km
  minFareKobo: 100_000n, // ₦1,000
  commissionBps: 2000, // 20%
  cashDebtLimitKobo: 500_000n, // ₦5,000
  searchRadiusM: 5000,
  liabilityCapKobo: 5_000_000n, // ₦50,000
  calloutFeeKobo: 50_000n, // ₦500
};
/** Camera photos at pickup and drop-off: taken now, at most this old. */
const PHOTO_MAX_AGE_MS = 15 * 60 * 1000;
const PHOTO_MAX_BYTES = 8 * 1024 * 1024;

export const QUOTE_TTL_MS = 10 * 60 * 1000;
const CODE_ATTEMPTS = 5;
/** A delivery confirmed this far from the drop-off is flagged for review (GPS is imprecise, so not refused). */
const DROPOFF_FLAG_METERS = 500;

/** Fare in whole naira: base + distance, never below the minimum. Integer kobo throughout. */
export function fareFor(distanceM: number, p: PricingInput): { fare: bigint; commission: bigint } {
  const raw = p.baseFareKobo + (BigInt(distanceM) * p.perKmKobo + 999n) / 1000n;
  const fare = ((raw > p.minFareKobo ? raw : p.minFareKobo) + 99n) / 100n * 100n;
  const commission = (fare * BigInt(p.commissionBps) + 5_000n) / 10_000n;
  return { fare, commission };
}

interface JobRow {
  id: string;
  reference: string;
  customer_id: string;
  status: string;
  payment_method: 'cash' | 'in_app' | 'company';
  rider_id: string | null;
  fare_kobo: string;
  commission_kobo: string;
  recipient_phone: string;
  recipient_name: string;
  pickup_contact_name: string | null;
  pickup_contact_phone: string | null;
  pickup_attempts: number;
  delivery_attempts: number;
  dropoff_lat: number;
  dropoff_lng: number;
  pickup_lat: number;
  pickup_lng: number;
  parcel_size: string | null;
  paid_entry_id: string | null;
}

/** Parcel columns in the order parcelValues fills them; prohibited_confirmed_at takes the booking time. */
const PARCEL_COLUMNS = 'parcel_size, parcel_category, declared_value_kobo, fragile, liability_cap_kobo, over_cap_accepted, prohibited_confirmed_at, prohibited_list_version';
const parcelValues = (p: Parcel, capKobo: string) => [p.size, p.category, p.declaredValueKobo.toString(), p.fragile, capKobo, p.overCapAccepted, p.prohibitedListVersion];
const parcelDetails = (p: Parcel) => ({ size: p.size, category: p.category, declaredValueKobo: p.declaredValueKobo.toString(), fragile: p.fragile, prohibitedListVersion: p.prohibitedListVersion, overCapAccepted: p.overCapAccepted });

async function inTx<T>(pool: PoolLike, fn: (tx: Queryable) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await fn(client);
    await client.query('COMMIT');
    return r;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}


interface SettlementRow {
  id: string;
  reference: string;
  person_id: string;
  method: 'link' | 'office_cash';
  amount_kobo: string;
  status: 'awaiting_payment' | 'paid' | 'cancelled';
  payment_reference: string | null;
  receipt_number: string | null;
  created_by: string;
  created_at: Date;
  paid_at: Date | null;
  cancelled_at: Date | null;
}

const settlementView = (r: SettlementRow) => ({
  reference: r.reference,
  method: r.method,
  amountKobo: BigInt(r.amount_kobo),
  status: r.status,
  receiptNumber: r.receipt_number,
  createdAt: r.created_at,
  paidAt: r.paid_at,
  cancelledAt: r.cancelled_at,
});


interface RefundRow {
  id: string;
  reference: string;
  job_id: string;
  amount_kobo: string;
  status: 'pending' | 'requesting' | 'processing' | 'processed' | 'failed';
  attempts: number;
  provider_refund_id: string | null;
  last_error: string | null;
  created_at: Date;
  updated_at: Date;
  processed_at: Date | null;
}

const refundView = (r: RefundRow) => ({
  reference: r.reference,
  amountKobo: BigInt(r.amount_kobo),
  status: r.status,
  attempts: r.attempts,
  providerRefundId: r.provider_refund_id,
  lastError: r.last_error,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  processedAt: r.processed_at,
});

export class DispatchService {
  constructor(
    private readonly pool: PoolLike,
    private readonly routes: Routes,
    private readonly checkout: Checkout,
    private readonly messaging: Messaging,
    private readonly opts: { codePepper: Buffer; photos: DocumentStore },
    private readonly clock: () => Date = () => new Date(),
  ) {
    this.onboarding = new RiderOnboardingService(pool, messaging, clock);
    this.zones = new DeliveryZoneService(pool, clock);
  }

  /** The rules a rider must meet; shared with the nightly check and the app. */
  readonly onboarding: RiderOnboardingService;

  /** Areas where commercial motorcycles are banned; no delivery starts or ends inside one. */
  readonly zones: DeliveryZoneService;

  /** Refuses a pickup or drop-off inside a restricted zone, naming it, before anyone pays. */
  private async assertAllowed(pickup: Point, dropoff: Point, db: Queryable = this.pool) {
    for (const [p, what] of [
      [pickup, 'pickup'],
      [dropoff, 'drop-off'],
    ] as const) {
      const z = await this.zones.restrictedAt(p, db);
      if (z) throw new DispatchError('restricted_zone', `Motorcycles are not allowed in ${z.name}, so we cannot deliver there. Choose a ${what} point outside it.`);
    }
  }

  // ---------------- pricing ----------------

  async currentPricing(db: Queryable = this.pool) {
    const { rows } = await db.query<{
      id: string;
      base_fare_kobo: string;
      per_km_kobo: string;
      min_fare_kobo: string;
      commission_bps: number;
      cash_debt_limit_kobo: string;
      search_radius_m: number;
      is_placeholder: boolean;
      created_at: Date;
      liability_cap_kobo: string;
      callout_fee_kobo: string;
    }>('SELECT * FROM dispatch_pricing ORDER BY version DESC LIMIT 1');
    const r = rows[0];
    if (!r) return null;
    return {
      id: r.id,
      isPlaceholder: r.is_placeholder,
      createdAt: r.created_at,
      baseFareKobo: BigInt(r.base_fare_kobo),
      perKmKobo: BigInt(r.per_km_kobo),
      minFareKobo: BigInt(r.min_fare_kobo),
      commissionBps: r.commission_bps,
      cashDebtLimitKobo: BigInt(r.cash_debt_limit_kobo),
      searchRadiusM: r.search_radius_m,
      liabilityCapKobo: BigInt(r.liability_cap_kobo),
      calloutFeeKobo: BigInt(r.callout_fee_kobo),
    };
  }

  /** A new pricing version; quotes already given keep theirs. */
  async setPricing(p: PricingInput, actorId: string | null, isPlaceholder = false) {
    if (p.minFareKobo <= 0n || p.baseFareKobo < 0n || p.perKmKobo < 0n || p.cashDebtLimitKobo < 0n) throw new DispatchError('no_pricing', 'Prices must not be negative');
    if (p.commissionBps < 0 || p.commissionBps > 5000) throw new DispatchError('no_pricing', 'Commission must be between 0% and 50%');
    // Unset: keep the cap and call-out fee in force (or the placeholders on first set-up).
    const prev = await this.currentPricing();
    const cap = p.liabilityCapKobo ?? prev?.liabilityCapKobo ?? PLACEHOLDER_PRICING.liabilityCapKobo!;
    const callout = p.calloutFeeKobo ?? prev?.calloutFeeKobo ?? PLACEHOLDER_PRICING.calloutFeeKobo!;
    if (cap < 0n || callout < 0n) throw new DispatchError('no_pricing', 'Prices must not be negative');
    const { rows } = await this.pool.query<{ id: string }>(
      `INSERT INTO dispatch_pricing (base_fare_kobo, per_km_kobo, min_fare_kobo, commission_bps, cash_debt_limit_kobo, search_radius_m, is_placeholder, created_by, created_at,
                                     liability_cap_kobo, callout_fee_kobo)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
      [p.baseFareKobo.toString(), p.perKmKobo.toString(), p.minFareKobo.toString(), p.commissionBps, p.cashDebtLimitKobo.toString(), p.searchRadiusM, isPlaceholder, actorId, this.clock(), cap.toString(), callout.toString()],
    );
    await recordAudit(this.pool, { actorId, actorKind: actorId ? 'person' : 'system', action: 'dispatch.pricing_set', subjectType: 'dispatch_pricing', subjectId: rows[0]!.id, details: { ...p, baseFareKobo: String(p.baseFareKobo), perKmKobo: String(p.perKmKobo), minFareKobo: String(p.minFareKobo), cashDebtLimitKobo: String(p.cashDebtLimitKobo), liabilityCapKobo: String(cap), calloutFeeKobo: String(callout) } });
    return rows[0]!.id;
  }

  /** The prohibited-items list in force; senders confirm it at booking. */
  async prohibitedList() {
    return currentProhibitedList(this.pool);
  }

  /** Staff publish a new version of the list. Bookings keep the version their sender confirmed. */
  async setProhibitedList(items: string[], staffId: string) {
    const clean = [...new Set(items.map((i) => i.trim().replace(/\s+/g, ' ')).filter(Boolean))];
    if (clean.length < 1 || clean.length > 40 || clean.some((i) => i.length < 3 || i.length > 80)) {
      throw new DispatchError('invalid_status', 'One to 40 items, each 3 to 80 characters');
    }
    const { rows } = await this.pool.query<{ version: number }>('INSERT INTO prohibited_item_list (items, created_by, created_at) VALUES ($1, $2, $3) RETURNING version', [
      JSON.stringify(clean),
      staffId,
      this.clock(),
    ]);
    await recordAudit(this.pool, { actorId: staffId, actorKind: 'person', action: 'dispatch.prohibited_list_set', subjectType: 'prohibited_item_list', subjectId: String(rows[0]!.version), details: { items: clean } });
    return { version: rows[0]!.version, items: clean };
  }

  // ---------------- riders ----------------

  /** A customer applies to ride. A financed rider names the ride-to-own account the bike is on. */
  async applyAsRider(personId: string, input: { kind: 'own_bike' } | { kind: 'financed'; financeReference: string }) {
    let financeAccountId: string | null = null;
    if (input.kind === 'financed') {
      const fa = (
        await this.pool.query<{ id: string; status: string }>(
          `SELECT id, status FROM finance_account WHERE reference = $1 AND person_id = $2 AND product_code IN ('motorcycle_ride_to_own', 'purchase_and_deliver')`,
          [input.financeReference, personId],
        )
      ).rows[0];
      if (!fa || !['active', 'in_arrears'].includes(fa.status)) {
        throw new DispatchError('finance_account_not_eligible', 'The bike must be handed over and the account active');
      }
      financeAccountId = fa.id;
    }
    try {
      await this.pool.query(`INSERT INTO rider (person_id, kind, finance_account_id, applied_at) VALUES ($1, $2, $3, $4)`, [personId, input.kind, financeAccountId, this.clock()]);
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw new DispatchError('already_rider');
      throw e;
    }
    return this.rider(personId);
  }

  async rider(personId: string) {
    const { rows } = await this.pool.query<{
      person_id: string;
      reference: string;
      kind: string;
      status: string;
      online: boolean;
      finance_reference: string | null;
      status_note: string | null;
      full_name: string | null;
      phone: string | null;
    }>(
      `SELECT r.person_id, r.reference, r.kind, r.status, r.online, f.reference AS finance_reference, r.status_note, p.full_name, p.phone
         FROM rider r JOIN person p ON p.id = r.person_id LEFT JOIN finance_account f ON f.id = r.finance_account_id
        WHERE r.person_id = $1`,
      [personId],
    );
    const r = rows[0];
    if (!r) throw new DispatchError('not_a_rider');
    const balance = await accountBalance(this.pool, dsp.rider(r.reference));
    return {
      personId: r.person_id,
      reference: r.reference,
      kind: r.kind,
      status: r.status,
      online: r.online,
      financeReference: r.finance_reference,
      statusNote: r.status_note,
      fullName: r.full_name,
      // Positive: earned and not yet paid out. Negative: commission owed from cash jobs.
      earningsBalanceKobo: (-balance).toString(),
    };
  }

  async riders(status?: string) {
    const { rows } = await this.pool.query(
      `SELECT r.person_id AS "personId", r.reference, r.kind, r.status, r.online, r.applied_at AS "appliedAt", r.last_seen_at AS "lastSeenAt",
              p.full_name AS "fullName", p.phone, f.reference AS "financeReference",
              EXISTS (SELECT 1 FROM customer_document d WHERE d.person_id = r.person_id AND d.kind = 'drivers_licence' AND d.status = 'accepted') AS "licenceAccepted",
              (SELECT count(*)::int FROM customer_document d WHERE d.person_id = r.person_id AND d.status = 'submitted'
                  AND d.kind IN ('drivers_licence', 'motorcycle_insurance', 'vehicle_licence', 'roadworthiness',
                                 'bike_front', 'bike_left', 'bike_right', 'bike_tyres', 'bike_with_rider')) AS "itemsWaiting",
              r.auto_suspended_for AS "autoSuspendedFor", r.onboarding_grace_until AS "graceUntil"
         FROM rider r JOIN person p ON p.id = r.person_id LEFT JOIN finance_account f ON f.id = r.finance_account_id
        ${status ? 'WHERE r.status = $1' : ''} ORDER BY r.applied_at DESC LIMIT 500`,
      status ? [status] : [],
    );
    return rows;
  }

  /** Staff activate or suspend a rider. Activation needs an accepted driver's licence. */
  async decideRider(personId: string, staffId: string, decision: 'active' | 'suspended', note: string) {
    if (personId === staffId) throw new DispatchError('same_person');
    await inTx(this.pool, async (tx) => {
      const r = (await tx.query<{ status: string }>('SELECT status FROM rider WHERE person_id = $1 FOR UPDATE', [personId])).rows[0];
      if (!r) throw new DispatchError('not_a_rider');
      if (decision === 'active') {
        const { missing } = await this.onboarding.status(personId, tx);
        if (missing.length) throw new DispatchError('onboarding_incomplete', `Still to approve: ${missing.join(', ')}`);
      }
      // A staff decision replaces any automatic suspension, and ends the grace period for the new checks.
      await tx.query(
        `UPDATE rider SET status = $2, online = CASE WHEN $2 = 'active' THEN online ELSE false END, decided_by = $3, decided_at = $4, status_note = $5,
                          auto_suspended_for = NULL, onboarding_grace_until = NULL WHERE person_id = $1`,
        [personId, decision, staffId, this.clock(), note],
      );
      await recordAudit(tx, { actorId: staffId, actorKind: 'person', action: `dispatch.rider_${decision}`, subjectType: 'person', subjectId: personId, details: { note } });
    });
  }

  /** Going online needs an active rider; a financed rider's bike must still be with them. */
  async setOnline(personId: string, online: boolean, at?: Point) {
    await inTx(this.pool, async (tx) => {
      const r = (
        await tx.query<{ status: string; fa_status: string | null }>(
          `SELECT r.status, f.status AS fa_status FROM rider r LEFT JOIN finance_account f ON f.id = r.finance_account_id WHERE r.person_id = $1 FOR UPDATE OF r`,
          [personId],
        )
      ).rows[0];
      if (!r) throw new DispatchError('not_a_rider');
      if (online && r.status !== 'active') throw new DispatchError('rider_not_active');
      if (online && r.fa_status && !['active', 'in_arrears'].includes(r.fa_status)) {
        throw new DispatchError('finance_account_not_eligible', 'Your financed bike is not available for jobs right now. Check your account.');
      }
      await tx.query(
        `UPDATE rider SET online = $2, last_lat = coalesce($3, last_lat), last_lng = coalesce($4, last_lng), last_seen_at = $5 WHERE person_id = $1`,
        [personId, online, at?.lat ?? null, at?.lng ?? null, this.clock()],
      );
    });
  }

  async updateLocation(personId: string, at: Point) {
    const r = await this.pool.query(`UPDATE rider SET last_lat = $2, last_lng = $3, last_seen_at = $4 WHERE person_id = $1`, [personId, at.lat, at.lng, this.clock()]);
    if (r.rowCount === 0) throw new DispatchError('not_a_rider');
  }

  // ---------------- customers ----------------

  async quote(customerId: string, pickup: Point & { address: string }, dropoff: Point & { address: string }) {
    const live = await this.pool.query<{ live: boolean }>(`SELECT live FROM product_setting WHERE product_code = 'dispatch'`);
    if (!live.rows[0]?.live) throw new DispatchError('not_live', 'Deliveries are not open yet');
    const pricing = await this.currentPricing();
    if (!pricing) throw new DispatchError('no_pricing');
    await this.assertAllowed(pickup, dropoff);
    const route = await this.routes.estimate(pickup, dropoff);
    const { fare, commission } = fareFor(route.distanceMeters, pricing);
    const expiresAt = new Date(this.clock().getTime() + QUOTE_TTL_MS);
    const { rows } = await this.pool.query<{ id: string }>(
      `INSERT INTO dispatch_quote (customer_id, pricing_id, pickup_lat, pickup_lng, pickup_address, dropoff_lat, dropoff_lng, dropoff_address,
                                   distance_m, distance_source, fare_kobo, commission_kobo, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id`,
      [customerId, pricing.id, pickup.lat, pickup.lng, pickup.address.trim(), dropoff.lat, dropoff.lng, dropoff.address.trim(), route.distanceMeters, route.source, fare.toString(), commission.toString(), this.clock(), expiresAt],
    );
    const list = await currentProhibitedList(this.pool);
    return {
      quoteId: rows[0]!.id,
      fareKobo: fare.toString(),
      distanceMeters: route.distanceMeters,
      expiresAt,
      isPlaceholderPricing: pricing.isPlaceholder,
      // What the booking form shows: the most we pay for a lost or damaged parcel, and the list to confirm.
      liabilityCapKobo: pricing.liabilityCapKobo.toString(),
      prohibitedItems: list,
    };
  }

  /** Six digits derived from the job id with a secret: never stored, shown to the people who need it. */
  private code(jobId: string, which: 'pickup' | 'delivery'): string {
    const n = createHmac('sha256', this.opts.codePepper).update(`${jobId}:${which}`).digest().readUInt32BE(0) % 1_000_000;
    return n.toString().padStart(6, '0');
  }
  private codeHash(code: string): string {
    return createHmac('sha256', this.opts.codePepper).update(`code:${code}`).digest('hex');
  }

  async book(
    customerId: string,
    input: {
      quoteId: string;
      paymentMethod: 'cash' | 'in_app';
      recipientName: string;
      recipientPhone: string;
      /** Someone other than the sender hands the parcel over. Absent: the sender does. */
      pickupContact?: { name: string; phone: string } | null;
      packageNote?: string | null;
      parcel: ParcelInput | null | undefined;
    },
  ) {
    const phone = normalizeNigerianMobile(input.recipientPhone);
    if (!phone) throw new DispatchError('invalid_phone', 'Enter the recipient’s Nigerian mobile number');
    let contact: { name: string; phone: string } | null = null;
    if (input.pickupContact) {
      const name = input.pickupContact.name.trim();
      const cPhone = normalizeNigerianMobile(input.pickupContact.phone);
      if (name.length < 2 || name.length > 80) throw new DispatchError('invalid_contact', 'Enter the name of the person handing the parcel over');
      if (!cPhone) throw new DispatchError('invalid_contact', 'Enter the Nigerian mobile number of the person handing the parcel over');
      contact = { name, phone: cPhone };
    }
    const job = await inTx(this.pool, async (tx) => {
      const q = (
        await tx.query<{ id: string; fare_kobo: string; commission_kobo: string; expires_at: Date; pickup_lat: number; pickup_lng: number; dropoff_lat: number; dropoff_lng: number; liability_cap_kobo: string }>(
          `SELECT q.id, q.fare_kobo, q.commission_kobo, q.expires_at, q.pickup_lat, q.pickup_lng, q.dropoff_lat, q.dropoff_lng, p.liability_cap_kobo
             FROM dispatch_quote q JOIN dispatch_pricing p ON p.id = q.pricing_id WHERE q.id = $1 AND q.customer_id = $2 FOR UPDATE OF q`,
          [input.quoteId, customerId],
        )
      ).rows[0];
      if (!q) throw new DispatchError('not_found', 'Quote not found');
      if (q.expires_at < this.clock()) throw new DispatchError('quote_expired', 'This price has expired. Get a new quote.');
      // The cap is the one quoted; the list is the one in force now.
      const parcel = validateParcel(input.parcel, { listVersion: (await currentProhibitedList(tx)).version, capKobo: BigInt(q.liability_cap_kobo) });
      // A zone added after the quote still applies.
      await this.assertAllowed({ lat: q.pickup_lat, lng: q.pickup_lng }, { lat: q.dropoff_lat, lng: q.dropoff_lng }, tx);
      const id = randomUUID();
      try {
        const { rows } = await tx.query<{ id: string; reference: string; status: string }>(
          `INSERT INTO dispatch_job (id, customer_id, quote_id, payment_method, status, fare_kobo, commission_kobo, recipient_name, recipient_phone,
                                     package_note, pickup_code_hash, delivery_code_hash, created_at, ${PARCEL_COLUMNS})
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $13, $20) RETURNING id, reference, status`,
          [
            id, customerId, q.id, input.paymentMethod, input.paymentMethod === 'in_app' ? 'awaiting_payment' : 'searching',
            q.fare_kobo, q.commission_kobo, input.recipientName.trim(), phone, input.packageNote?.trim() || null,
            this.codeHash(this.code(id, 'pickup')), this.codeHash(this.code(id, 'delivery')), this.clock(),
            ...parcelValues(parcel, q.liability_cap_kobo),
          ],
        );
        if (contact) await tx.query('UPDATE dispatch_job SET pickup_contact_name = $2, pickup_contact_phone = $3 WHERE id = $1', [id, contact.name, contact.phone]);
        await this.event(tx, id, 'booked', customerId, null, { paymentMethod: input.paymentMethod, parcel: parcelDetails(parcel), handOverBy: contact ? 'someone_else' : 'sender' });
        return rows[0]!;
      } catch (e) {
        if ((e as { constraint?: string }).constraint === 'dispatch_job_quote_id_key') throw new DispatchError('quote_used', 'This quote has already been booked');
        throw e;
      }
    });
    let payUrl: string | null = null;
    if (input.paymentMethod === 'in_app') {
      const customerPhone = (await this.pool.query<{ phone: string }>('SELECT phone FROM person WHERE id = $1', [customerId])).rows[0]?.phone ?? '';
      const fare = (await this.pool.query<{ fare_kobo: string }>('SELECT fare_kobo FROM dispatch_job WHERE id = $1', [job.id])).rows[0]!.fare_kobo;
      const charge = await this.checkout.createCharge({ reference: job.reference, amount: kobo(BigInt(fare)), customerPhone, description: `Delivery ${job.reference}` });
      await this.pool.query('UPDATE dispatch_job SET payment_reference = $2, pay_url = $3 WHERE id = $1', [job.id, charge.reference, charge.payUrl]);
      payUrl = charge.payUrl;
    }
    if (job.status === 'searching') void this.notifyNearbyRiders(job.reference);
    return { ...(await this.customerView(customerId, job.reference)), payUrl };
  }

  // ---------------- push notifications (best effort, after the change has committed) ----------------

  /** Sends a push to one person. Never throws: a notification must not undo or fail the work. */
  private push(personId: string, templateId: string, vars: Record<string, string>): void {
    void this.messaging.send('push', personId, templateId, vars).catch(() => undefined);
  }

  /** Tells online riders near the pickup that a job is waiting (not the customer, not cash jobs to riders who can't take them). */
  private async notifyNearbyRiders(reference: string): Promise<void> {
    try {
      const pricing = await this.currentPricing();
      if (!pricing) return;
      const j = (
        await this.pool.query<{ customer_id: string; payment_method: string; fare_kobo: string; commission_kobo: string; pickup_lat: number; pickup_lng: number; pickup_address: string; parcel_size: string | null }>(
          `SELECT j.customer_id, j.payment_method, j.fare_kobo, j.commission_kobo, q.pickup_lat, q.pickup_lng, q.pickup_address, j.parcel_size
             FROM dispatch_job j JOIN dispatch_quote q ON q.id = j.quote_id WHERE j.reference = $1 AND j.status = 'searching'`,
          [reference],
        )
      ).rows[0];
      if (!j) return;
      const riders = (
        await this.pool.query<{ person_id: string; reference: string; last_lat: number | null; last_lng: number | null }>(
          `SELECT r.person_id, r.reference, r.last_lat, r.last_lng FROM rider r
            WHERE r.online AND r.status = 'active' AND r.person_id <> $1
              AND NOT EXISTS (SELECT 1 FROM dispatch_job x WHERE x.rider_id = r.person_id AND x.status IN ('accepted', 'picked_up'))`,
          [j.customer_id],
        )
      ).rows;
      const earning = formatNaira(kobo(BigInt(j.fare_kobo) - BigInt(j.commission_kobo)));
      for (const r of riders) {
        if (r.last_lat === null || r.last_lng === null) continue;
        if (haversineMeters({ lat: r.last_lat, lng: r.last_lng }, { lat: j.pickup_lat, lng: j.pickup_lng }) > pricing.searchRadiusM) continue;
        if (j.payment_method === 'cash' && (await this.cashDebt(this.pool, r.reference)) > pricing.cashDebtLimitKobo) continue;
        if (!canCarry(j.parcel_size, await this.hasBox(this.pool, r.person_id))) continue;
        this.push(r.person_id, 'push_job_nearby', { earning, pickup: j.pickup_address, reference });
      }
    } catch {
      // best effort
    }
  }

  /**
   * A verified payment for an in-app job. Exactly once: the ledger entry's idempotency key is the
   * provider's event id, and the job only moves from awaiting_payment. A wrong amount is held, not
   * accepted, for finance to resolve.
   */
  async paymentReceived(rawBody: Buffer, headers: Record<string, string | string[] | undefined>) {
    const paid = this.checkout.parseWebhook(rawBody, headers);
    if (!paid) {
      const refund = this.checkout.parseRefundWebhook(rawBody, headers);
      return refund ? this.refundOutcome(refund) : { outcome: 'ignored' as const };
    }
    const result = await this.recordPayment(paid);
    // A paid job is now looking for a rider.
    if ('reference' in result && result.outcome === 'paid') void this.notifyNearbyRiders(result.reference);
    return result;
  }

  private async recordPayment(paid: NonNullable<ReturnType<Checkout['parseWebhook']>>) {
    const provider = this.checkout.info.provider;
    return inTx(this.pool, async (tx) => {
      const job = (await tx.query<JobRow>('SELECT * FROM dispatch_job WHERE payment_reference = $1 FOR UPDATE', [paid.reference])).rows[0];
      const unmatched = async (why: string) => {
        await postEntryInTx(tx, {
          idempotencyKey: `dsp-charge:${provider}:${paid.providerEventId}`,
          source: 'webhook',
          actorId: `checkout:${provider}`,
          occurredAt: paid.paidAt,
          description: `Delivery payment ${paid.reference} not matched: ${why}`,
          lines: [
            { account: dsp.clearing(provider), side: 'debit', amount: paid.amount },
            { account: 'dsp:suspense:unmatched', side: 'credit', amount: paid.amount },
          ],
        });
        return { outcome: 'unmatched' as const, reason: why };
      };
      // The same event delivered again: already posted, nothing to do.
      const key = `dsp-charge:${provider}:${paid.providerEventId}`;
      if ((await tx.query('SELECT 1 FROM ledger_entry WHERE idempotency_key = $1', [key])).rows[0]) return { outcome: 'duplicate' as const };
      if (!job) {
        const st = (await tx.query<SettlementRow>('SELECT * FROM rider_settlement WHERE payment_reference = $1 FOR UPDATE', [paid.reference])).rows[0];
        if (!st) return unmatched('no such job or settlement');
        if (st.status !== 'awaiting_payment') return unmatched(`settlement is ${st.status}`);
        if (BigInt(st.amount_kobo) !== paid.amount) return unmatched(`amount ${paid.amount} does not match settlement ${st.amount_kobo}`);
        const riderRef = (await tx.query<{ reference: string }>('SELECT reference FROM rider WHERE person_id = $1', [st.person_id])).rows[0]!.reference;
        // Paid in full even if their debt fell meanwhile: any excess becomes earnings and is paid out.
        const { entryId } = await postEntryInTx(tx, {
          idempotencyKey: key,
          source: 'webhook',
          actorId: `checkout:${provider}`,
          occurredAt: paid.paidAt,
          description: `Rider ${riderRef} paid commission owed (${st.reference})`,
          lines: [
            { account: dsp.clearing(provider), side: 'debit', amount: paid.amount },
            { account: dsp.rider(riderRef), side: 'credit', amount: paid.amount },
          ],
        });
        await tx.query(`UPDATE rider_settlement SET status = 'paid', paid_entry_id = $2, paid_at = $3 WHERE id = $1`, [st.id, entryId, paid.paidAt]);
        await recordAudit(tx, { actorId: null, actorKind: 'system', action: 'dispatch.settlement_paid', subjectType: 'rider_settlement', subjectId: st.reference, details: { amountKobo: paid.amount.toString() } });
        return { outcome: 'settled' as const, reference: st.reference };
      }
      // A different payment for a job that is already paid (or cancelled) is held for finance.
      if (job.status !== 'awaiting_payment') return unmatched(`job is ${job.status}`);
      if (BigInt(job.fare_kobo) !== paid.amount) return unmatched(`amount ${paid.amount} does not match fare ${job.fare_kobo}`);
      const { entryId, duplicate } = await postEntryInTx(tx, {
        idempotencyKey: `dsp-charge:${provider}:${paid.providerEventId}`,
        source: 'webhook',
        actorId: `checkout:${provider}`,
        occurredAt: paid.paidAt,
        description: `Delivery ${job.reference} paid`,
        lines: [
          { account: dsp.clearing(provider), side: 'debit', amount: paid.amount },
          { account: dsp.prepaid(job.reference), side: 'credit', amount: paid.amount },
        ],
      });
      if (duplicate) return { outcome: 'duplicate' as const };
      await tx.query(`UPDATE dispatch_job SET status = 'searching', paid_entry_id = $2 WHERE id = $1`, [job.id, entryId]);
      await this.event(tx, job.id, 'paid', null, null, { amountKobo: paid.amount.toString() });
      return { outcome: 'paid' as const, reference: job.reference };
    });
  }


  // ---------------- commission owed from cash jobs ----------------

  /** What a rider owes from cash deliveries (0 when they are owed money), and their open link if any. */
  async riderDebt(personId: string) {
    const r = (await this.pool.query<{ reference: string }>('SELECT reference FROM rider WHERE person_id = $1', [personId])).rows[0];
    if (!r) throw new DispatchError('not_a_rider');
    const owedKobo = await this.cashDebt(this.pool, r.reference);
    const settlements = (
      await this.pool.query<SettlementRow>('SELECT * FROM rider_settlement WHERE person_id = $1 ORDER BY created_at DESC LIMIT 20', [personId])
    ).rows.map(settlementView);
    return { riderRef: r.reference, owedKobo, settlements };
  }

  /**
   * Texts the rider a link to pay what they owe (or part of it). The debt is reduced when the
   * provider confirms payment, never before. One open link at a time.
   */
  async sendSettlementLink(personId: string, staffId: string, amountKobo?: bigint) {
    if (personId === staffId) throw new DispatchError('same_person', 'Staff cannot act on their own rider account');
    const { riderRef, owedKobo } = await this.riderDebt(personId);
    if (owedKobo === 0n) throw new DispatchError('nothing_owed', 'This rider owes nothing');
    const amount = amountKobo ?? owedKobo;
    if (amount <= 0n) throw new DispatchError('amount_too_high', 'Enter an amount above zero');
    if (amount > owedKobo) throw new DispatchError('amount_too_high', `The rider owes ${formatNaira(kobo(owedKobo))}`);
    let st: SettlementRow;
    try {
      st = (
        await this.pool.query<SettlementRow>(
          `INSERT INTO rider_settlement (person_id, method, amount_kobo, status, created_by, created_at)
           VALUES ($1, 'link', $2, 'awaiting_payment', $3, $4) RETURNING *`,
          [personId, amount.toString(), staffId, this.clock()],
        )
      ).rows[0]!;
    } catch (e) {
      if ((e as { constraint?: string }).constraint === 'rider_settlement_one_open_link') {
        throw new DispatchError('link_open', 'This rider already has an unpaid link. Cancel it first to send a new one.');
      }
      throw e;
    }
    const phone = (await this.pool.query<{ phone: string }>('SELECT phone FROM person WHERE id = $1', [personId])).rows[0]!.phone;
    let charge;
    try {
      charge = await this.checkout.createCharge({ reference: st.reference, amount: kobo(amount), customerPhone: phone, description: `Commission owed ${riderRef}` });
    } catch (e) {
      // No link was made: release the slot so staff can try again.
      await this.pool.query(`UPDATE rider_settlement SET status = 'cancelled', cancelled_at = $2 WHERE id = $1`, [st.id, this.clock()]);
      throw e;
    }
    await this.pool.query('UPDATE rider_settlement SET payment_reference = $2 WHERE id = $1', [st.id, charge.reference]);
    await this.messaging.send('sms', phone, 'rider_commission_link', { amount: formatNaira(kobo(amount)), url: charge.payUrl, reference: st.reference });
    await recordAudit(this.pool, { actorId: staffId, actorKind: 'person', action: 'dispatch.settlement_link_sent', subjectType: 'rider_settlement', subjectId: st.reference, details: { amountKobo: amount.toString() } });
    return { reference: st.reference, amountKobo: amount, payUrl: charge.payUrl };
  }

  async cancelSettlementLink(reference: string, staffId: string) {
    const { rows } = await this.pool.query<{ reference: string }>(
      `UPDATE rider_settlement SET status = 'cancelled', cancelled_at = $2 WHERE reference = $1 AND status = 'awaiting_payment' RETURNING reference`,
      [reference, this.clock()],
    );
    if (!rows[0]) throw new DispatchError('invalid_status', 'Only an unpaid link can be cancelled');
    await recordAudit(this.pool, { actorId: staffId, actorKind: 'person', action: 'dispatch.settlement_link_cancelled', subjectType: 'rider_settlement', subjectId: reference });
  }

  /** Finance records cash a rider handed in at the office, against the paper receipt given to them. */
  async recordOfficeCash(personId: string, staffId: string, amountKobo: bigint, receiptNumber: string) {
    if (personId === staffId) throw new DispatchError('same_person', 'Staff cannot record cash for their own rider account');
    if (amountKobo <= 0n) throw new DispatchError('amount_too_high', 'Enter an amount above zero');
    return inTx(this.pool, async (tx) => {
      const r = (await tx.query<{ reference: string }>('SELECT reference FROM rider WHERE person_id = $1 FOR UPDATE', [personId])).rows[0];
      if (!r) throw new DispatchError('not_a_rider');
      const owed = await this.cashDebt(tx, r.reference);
      if (owed === 0n) throw new DispatchError('nothing_owed', 'This rider owes nothing');
      // Never take more cash than is owed: the rest would have to be handed back.
      if (amountKobo > owed) throw new DispatchError('amount_too_high', `The rider owes ${formatNaira(kobo(owed))}`);
      if ((await tx.query('SELECT 1 FROM rider_settlement WHERE receipt_number = $1', [receiptNumber])).rows[0]) {
        throw new DispatchError('receipt_used', `Receipt ${receiptNumber} is already recorded`);
      }
      const id = randomUUID();
      const { entryId } = await postEntryInTx(tx, {
        idempotencyKey: `rider-cash:${receiptNumber}`,
        source: 'admin',
        actorId: staffId,
        occurredAt: this.clock(),
        description: `Rider ${r.reference} paid commission owed in cash, receipt ${receiptNumber}`,
        lines: [
          { account: dsp.officeCash, side: 'debit', amount: kobo(amountKobo) },
          { account: dsp.rider(r.reference), side: 'credit', amount: kobo(amountKobo) },
        ],
      });
      const st = (
        await tx.query<SettlementRow>(
          `INSERT INTO rider_settlement (id, person_id, method, amount_kobo, status, receipt_number, created_by, paid_entry_id, created_at, paid_at)
           VALUES ($1, $2, 'office_cash', $3, 'paid', $4, $5, $6, $7, $7) RETURNING *`,
          [id, personId, amountKobo.toString(), receiptNumber, staffId, entryId, this.clock()],
        )
      ).rows[0]!;
      await recordAudit(tx, { actorId: staffId, actorKind: 'person', action: 'dispatch.settlement_cash_recorded', subjectType: 'rider_settlement', subjectId: st.reference, details: { amountKobo: amountKobo.toString(), receiptNumber } });
      return settlementView(st);
    });
  }

  /** What the customer sees: status, rider, both codes (they pass them on), never the hashes. */
  async customerView(customerId: string, reference: string) {
    const { rows } = await this.pool.query<{
      id: string; reference: string; status: string; payment_method: string; fare_kobo: string; recipient_name: string; recipient_phone: string;
      pickup_address: string; dropoff_address: string; distance_m: number; created_at: Date; delivered_at: Date | null; cancel_reason: string | null;
      rider_name: string | null; rider_phone: string | null; rider_ref: string | null; pay_url: string | null;
      parcel_size: string | null; parcel_category: string | null; declared_value_kobo: string | null; fragile: boolean | null;
      liability_cap_kobo: string | null; over_cap_accepted: boolean | null; prohibited_list_version: number | null; refused_reason: string | null; refused_note: string | null;
      pickup_lat: number; pickup_lng: number; dropoff_lat: number; dropoff_lng: number;
      rider_lat: number | null; rider_lng: number | null; rider_seen_at: Date | null;
      pickup_contact_name: string | null; pickup_contact_phone: string | null; picked_up_at: Date | null;
    }>(
      `SELECT j.id, j.reference, j.status, j.payment_method, j.fare_kobo, j.recipient_name, j.recipient_phone, j.pay_url,
              j.pickup_contact_name, j.pickup_contact_phone, j.picked_up_at,
              q.pickup_lat, q.pickup_lng, q.dropoff_lat, q.dropoff_lng, r.last_lat AS rider_lat, r.last_lng AS rider_lng, r.last_seen_at AS rider_seen_at,
              j.parcel_size, j.parcel_category, j.declared_value_kobo, j.fragile, j.liability_cap_kobo, j.over_cap_accepted, j.prohibited_list_version,
              j.refused_reason, j.refused_note,
              q.pickup_address, q.dropoff_address, q.distance_m, j.created_at, j.delivered_at, j.cancel_reason,
              p.full_name AS rider_name, p.phone AS rider_phone, r.reference AS rider_ref
         FROM dispatch_job j JOIN dispatch_quote q ON q.id = j.quote_id
         LEFT JOIN rider r ON r.person_id = j.rider_id LEFT JOIN person p ON p.id = j.rider_id
        WHERE j.reference = $1 AND j.customer_id = $2`,
      [reference, customerId],
    );
    const j = rows[0];
    if (!j) throw new DispatchError('not_found');
    const live = !['delivered', 'cancelled'].includes(j.status);
    // Where the rider is: only while they are on this job, and only a recent fix (an old one would mislead).
    const riderAt =
      ['accepted', 'picked_up'].includes(j.status) && j.rider_lat !== null && j.rider_lng !== null && j.rider_seen_at && this.clock().getTime() - j.rider_seen_at.getTime() <= RIDER_FIX_MAX_AGE_MS
        ? { lat: j.rider_lat, lng: j.rider_lng, at: j.rider_seen_at }
        : null;
    return {
      reference: j.reference,
      status: j.status,
      paymentMethod: j.payment_method,
      fareKobo: j.fare_kobo,
      pickupAddress: j.pickup_address,
      dropoffAddress: j.dropoff_address,
      distanceMeters: j.distance_m,
      map: { pickup: { lat: j.pickup_lat, lng: j.pickup_lng }, dropoff: { lat: j.dropoff_lat, lng: j.dropoff_lng }, rider: riderAt },
      recipient: { name: j.recipient_name, phone: maskPhone(j.recipient_phone) },
      pickupContact: j.pickup_contact_name && j.pickup_contact_phone ? { name: j.pickup_contact_name, phone: maskPhone(j.pickup_contact_phone) } : null,
      rider: j.rider_ref ? { reference: j.rider_ref, name: j.rider_name, phone: ['accepted', 'picked_up'].includes(j.status) ? j.rider_phone : null } : null,
      // The sender gives the pickup code to the rider; the delivery code goes to the recipient.
      // For a delivery the company booked, the customer is the recipient: staff hold the pickup code.
      pickupCode: live && j.status !== 'picked_up' && j.payment_method !== 'company' ? this.code(j.id, 'pickup') : null,
      deliveryCode: live ? this.code(j.id, 'delivery') : null,
      createdAt: j.created_at,
      deliveredAt: j.delivered_at,
      cancelReason: j.cancel_reason,
      parcel: j.parcel_size
        ? {
            size: j.parcel_size,
            category: j.parcel_category,
            declaredValueKobo: j.declared_value_kobo,
            fragile: j.fragile,
            liabilityCapKobo: j.liability_cap_kobo,
            overCapAccepted: j.over_cap_accepted,
            prohibitedListVersion: j.prohibited_list_version,
          }
        : null,
      refused: j.refused_reason ? { reason: j.refused_reason, note: j.refused_note } : null,
      // Only while it can still be paid.
      payUrl: j.status === 'awaiting_payment' ? j.pay_url : null,
      refund: await this.customerRefund(j.id),
      proof: await this.customerProof(j.id, j.status, j.picked_up_at, j.delivered_at),
    };
  }

  /**
   * What the sender sees of how the delivery was checked: the rider's latest photo at each end (when
   * taken) and that the drop-off was confirmed with the code only the recipient was sent.
   * No locations: the rider's position is not the sender's to keep.
   */
  private async customerProof(jobId: string, status: string, pickedUpAt: Date | null, deliveredAt: Date | null) {
    const { rows } = await this.pool.query<{ id: string; stage: 'pickup' | 'dropoff'; captured_at: Date }>(
      `SELECT DISTINCT ON (stage) id, stage, captured_at FROM dispatch_job_photo WHERE job_id = $1 ORDER BY stage, uploaded_at DESC`,
      [jobId],
    );
    const photo = (stage: 'pickup' | 'dropoff') => {
      const r = rows.find((x) => x.stage === stage);
      return r ? { id: r.id, capturedAt: r.captured_at } : null;
    };
    return {
      pickupPhoto: photo('pickup'),
      dropoffPhoto: photo('dropoff'),
      pickedUpAt,
      // A delivery can only be completed with the recipient's code (deliver), so delivered means confirmed.
      confirmedWithCodeAt: status === 'delivered' ? deliveredAt : null,
    };
  }

  /** A photo of the sender's own delivery (the rider's pickup or drop-off photo). */
  async customerJobPhotoFile(customerId: string, reference: string, photoId: string): Promise<{ body: Buffer; contentType: string }> {
    const r = (
      await this.pool.query<{ storage_key: string; content_type: string }>(
        `SELECT ph.storage_key, ph.content_type FROM dispatch_job_photo ph JOIN dispatch_job j ON j.id = ph.job_id
          WHERE j.reference = $1 AND j.customer_id = $2 AND ph.id = $3`,
        [reference, customerId, photoId],
      )
    ).rows[0];
    if (!r) throw new DispatchError('not_found');
    return { body: await this.opts.photos.get(r.storage_key), contentType: r.content_type };
  }

  /** What the customer sees of a refund: done, or on its way (failures are finance's to chase). */
  private async customerRefund(jobId: string) {
    const r = (await this.pool.query<{ amount_kobo: string; status: string; processed_at: Date | null }>('SELECT amount_kobo, status, processed_at FROM dispatch_refund WHERE job_id = $1', [jobId])).rows[0];
    if (!r) return null;
    return { amountKobo: r.amount_kobo, status: r.status === 'processed' ? ('refunded' as const) : ('in_progress' as const), refundedAt: r.processed_at };
  }

  /** Whether customers can book deliveries now (the product's live flag). */
  async isLive(): Promise<boolean> {
    const { rows } = await this.pool.query<{ live: boolean }>(`SELECT live FROM product_setting WHERE product_code = 'dispatch'`);
    return rows[0]?.live ?? false;
  }

  async customerJobs(customerId: string) {
    const { rows } = await this.pool.query<{ reference: string }>('SELECT reference FROM dispatch_job WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 50', [customerId]);
    return Promise.all(rows.map((r) => this.customerView(customerId, r.reference)));
  }

  // ---------------- buy and deliver: deliveries the company books ----------------

  /**
   * Staff book the delivery of an item bought for a buy-and-deliver account: from the supplier to
   * the customer, who is the recipient. The company pays the fare; staff hold the pickup code.
   */
  async bookCompanyDelivery(
    staffId: string,
    accountReference: string,
    pickup: Point & { address: string },
    dropoff: Point & { address: string },
    parcel: { size: unknown; category: unknown; fragile: unknown; prohibitedListVersion: unknown; prohibitedConfirmed: unknown } | null | undefined,
  ) {
    const fa = (
      await this.pool.query<{ id: string; status: string; product_code: string; person_id: string; full_name: string | null; phone: string | null; item: string | null; price_kobo: string | null }>(
        `SELECT fa.id, fa.status, fa.product_code, fa.person_id, p.full_name, p.phone, a.make || ' ' || a.model AS item,
                COALESCE(NULLIF(a.cost_kobo, 0)::text, t.terms->>'assetPriceKobo') AS price_kobo
           FROM finance_account fa JOIN person p ON p.id = fa.person_id LEFT JOIN asset a ON a.finance_account_id = fa.id
           LEFT JOIN term_snapshot t ON t.id = fa.current_snapshot_id
          WHERE fa.reference = $1`,
        [accountReference],
      )
    ).rows[0];
    if (!fa) throw new DispatchError('not_found');
    if (fa.product_code !== 'purchase_and_deliver') throw new DispatchError('not_buy_and_deliver', 'Only buy-and-deliver accounts are delivered this way');
    if (!['active', 'in_arrears'].includes(fa.status)) throw new DispatchError('invalid_status', 'Book the delivery once the account has started');
    if (!fa.phone || !fa.full_name) throw new DispatchError('invalid_phone', 'The customer has no name or phone on file');
    if (!fa.price_kobo) throw new DispatchError('invalid_status', 'Record the item bought (with what it cost) before booking its delivery');
    const q = await this.quote(fa.person_id, pickup, dropoff);
    // Same fields as a customer booking, filled by staff; the declared value is what the item cost
    // us (the asset record), else the approved price. It is the company's own goods, so a value above the cap is the company's risk.
    const p = validateParcel(
      { ...(parcel ?? {}), declaredValueKobo: fa.price_kobo, acceptOverCap: true } as ParcelInput,
      { listVersion: (await currentProhibitedList(this.pool)).version, capKobo: BigInt(q.liabilityCapKobo) },
    );
    const id = randomUUID();
    const job = await inTx(this.pool, async (tx) => {
      try {
        const { rows } = await tx.query<{ id: string; reference: string; status: string }>(
          `INSERT INTO dispatch_job (id, customer_id, quote_id, payment_method, status, fare_kobo, commission_kobo, recipient_name, recipient_phone,
                                     package_note, pickup_code_hash, delivery_code_hash, created_at, finance_account_id, booked_by, ${PARCEL_COLUMNS})
           SELECT $1, $2, q.id, 'company', 'searching', q.fare_kobo, q.commission_kobo, $3, $4, $5, $6, $7, $8, $9, $10, $12, $13, $14, $15, $16, $17, $8, $18
             FROM dispatch_quote q WHERE q.id = $11
           RETURNING id, reference, status`,
          [
            id, fa.person_id, fa.full_name, fa.phone, `${accountReference}: ${fa.item ?? 'item bought for you'}`.slice(0, 300),
            this.codeHash(this.code(id, 'pickup')), this.codeHash(this.code(id, 'delivery')), this.clock(), fa.id, staffId, q.quoteId,
            ...parcelValues(p, q.liabilityCapKobo),
          ],
        );
        await this.event(tx, id, 'booked', staffId, null, { paymentMethod: 'company', financeAccount: accountReference, parcel: parcelDetails(p) });
        await recordAudit(tx, { actorId: staffId, actorKind: 'person', action: 'dispatch.company_delivery_booked', subjectType: 'finance_account', subjectId: accountReference, details: { job: rows[0]!.reference, fareKobo: q.fareKobo } });
        return rows[0]!;
      } catch (e) {
        if ((e as { constraint?: string }).constraint === 'dispatch_job_one_per_account') throw new DispatchError('already_booked', 'This account already has a delivery booked');
        throw e;
      }
    });
    // Prepaid by us, so it is open to riders at once: tell those nearby, as for a paid customer job.
    void this.notifyNearbyRiders(job.reference);
    return this.companyDeliveryFor(accountReference).then((d) => d ?? { reference: job.reference, status: job.status });
  }

  /** The delivery booked for a buy-and-deliver account, with the pickup code staff hand over. */
  async companyDeliveryFor(accountReference: string) {
    const j = (
      await this.pool.query<{ id: string; reference: string; status: string; fare_kobo: string; pickup_address: string; dropoff_address: string; rider_name: string | null; rider_phone: string | null; created_at: Date; delivered_at: Date | null }>(
        `SELECT j.id, j.reference, j.status, j.fare_kobo, q.pickup_address, q.dropoff_address, p.full_name AS rider_name, p.phone AS rider_phone, j.created_at, j.delivered_at
           FROM dispatch_job j JOIN finance_account fa ON fa.id = j.finance_account_id JOIN dispatch_quote q ON q.id = j.quote_id
           LEFT JOIN person p ON p.id = j.rider_id
          WHERE fa.reference = $1 ORDER BY (j.status = 'cancelled'), j.created_at DESC LIMIT 1`,
        [accountReference],
      )
    ).rows[0];
    if (!j) return null;
    return {
      reference: j.reference,
      status: j.status,
      fareKobo: j.fare_kobo,
      pickupAddress: j.pickup_address,
      dropoffAddress: j.dropoff_address,
      rider: j.rider_name ? { name: j.rider_name, phone: ['accepted', 'picked_up'].includes(j.status) ? j.rider_phone : null } : null,
      pickupCode: ['searching', 'accepted'].includes(j.status) ? this.code(j.id, 'pickup') : null,
      createdAt: j.created_at.toISOString(),
      deliveredAt: j.delivered_at?.toISOString() ?? null,
    };
  }

  /** The customer cancels before pickup. A paid job's fare becomes a refund owed to them. */
  async cancelByCustomer(customerId: string, reference: string, reason: string) {
    const r = await inTx(this.pool, async (tx) => {
      const job = (await tx.query<JobRow>('SELECT * FROM dispatch_job WHERE reference = $1 AND customer_id = $2 FOR UPDATE', [reference, customerId])).rows[0];
      if (!job) throw new DispatchError('not_found');
      // A delivery the company booked is the company's to cancel.
      if (job.payment_method === 'company') throw new DispatchError('invalid_status', 'This delivery was arranged by us. Call us to change it.');
      return this.cancelTx(tx, job, customerId, reason);
    });
    return this.afterCancel(r);
  }

  async cancelByStaff(reference: string, staffId: string, reason: string) {
    const r = await inTx(this.pool, async (tx) => {
      const job = (await tx.query<JobRow>('SELECT * FROM dispatch_job WHERE reference = $1 FOR UPDATE', [reference])).rows[0];
      if (!job) throw new DispatchError('not_found');
      return this.cancelTx(tx, job, staffId, reason);
    });
    return this.afterCancel(r);
  }

  /** A paid job's refund is asked for straight after the cancel commits; failure never undoes the cancel. */
  private async afterCancel<T extends { reference: string; status: string; refundKobo: string; refundReference: string | null }>(r: T) {
    if (!r.refundReference) return r;
    const refund = await this.requestRefund(r.refundReference, null).catch(() => null);
    return { ...r, refundStatus: refund?.status ?? 'pending' };
  }

  private async cancelTx(tx: Queryable, job: JobRow, actorId: string, reason: string) {
    if (!['awaiting_payment', 'searching', 'accepted'].includes(job.status)) {
      throw new DispatchError('invalid_status', job.status === 'picked_up' ? 'The parcel has been picked up and cannot be cancelled' : `Job is ${job.status}`);
    }
    let refundKobo = '0';
    let refundReference: string | null = null;
    const paid = (await tx.query<{ paid_entry_id: string | null }>('SELECT paid_entry_id FROM dispatch_job WHERE id = $1', [job.id])).rows[0]!.paid_entry_id;
    if (paid) {
      await postEntryInTx(tx, {
        idempotencyKey: `dsp-cancel:${job.reference}`,
        source: 'system',
        actorId,
        occurredAt: this.clock(),
        description: `Delivery ${job.reference} cancelled before pickup: fare to be refunded`,
        lines: [
          { account: dsp.prepaid(job.reference), side: 'debit', amount: kobo(BigInt(job.fare_kobo)) },
          { account: dsp.refund(job.reference), side: 'credit', amount: kobo(BigInt(job.fare_kobo)) },
        ],
      });
      refundKobo = job.fare_kobo;
      refundReference = (
        await tx.query<{ reference: string }>(
          `INSERT INTO dispatch_refund (job_id, amount_kobo, status, created_at, updated_at) VALUES ($1, $2, 'pending', $3, $3) RETURNING reference`,
          [job.id, job.fare_kobo, this.clock()],
        )
      ).rows[0]!.reference;
    }
    await tx.query(`UPDATE dispatch_job SET status = 'cancelled', cancelled_at = $2, cancel_reason = $3 WHERE id = $1`, [job.id, this.clock(), reason]);
    await this.event(tx, job.id, 'cancelled', actorId, null, { reason, refundKobo });
    return { reference: job.reference, status: 'cancelled', refundKobo, refundReference };
  }


  // ---------------- refunds of cancelled paid jobs ----------------

  /**
   * Asks the provider to refund. The refund is first claimed ('requesting') so two callers can
   * never both send it. A definite refusal puts it back to 'pending' (safe to retry); an unknown
   * outcome leaves it 'requesting' with the error, for someone to check with the provider before
   * anything is retried. No-op unless the refund is pending or failed.
   */
  async requestRefund(refundReference: string, staffId: string | null) {
    const claimed = (
      await this.pool.query<RefundRow>(
        `UPDATE dispatch_refund SET status = 'requesting', attempts = attempts + 1, updated_at = $2
          WHERE reference = $1 AND status IN ('pending', 'failed') RETURNING *`,
        [refundReference, this.clock()],
      )
    ).rows[0];
    if (!claimed) return this.refundView(refundReference);
    const job = (await this.pool.query<{ reference: string; payment_reference: string }>('SELECT reference, payment_reference FROM dispatch_job WHERE id = $1', [claimed.job_id])).rows[0]!;
    if (staffId) {
      await recordAudit(this.pool, { actorId: staffId, actorKind: 'person', action: 'dispatch.refund_retried', subjectType: 'dispatch_refund', subjectId: claimed.reference, details: { attempt: claimed.attempts } });
    }
    try {
      const { providerRefundId } = await this.checkout.refund({
        chargeReference: job.payment_reference,
        amount: kobo(BigInt(claimed.amount_kobo)),
        // A fresh reference per attempt: the provider must never see one refund twice.
        refundReference: `${claimed.reference}-${claimed.attempts}`,
      });
      await this.pool.query(`UPDATE dispatch_refund SET status = 'processing', provider_refund_id = $2, last_error = NULL, updated_at = $3 WHERE id = $1`, [claimed.id, providerRefundId, this.clock()]);
    } catch (e) {
      const msg = (e as Error).message.slice(0, 300);
      if (e instanceof RefundRejectedError) {
        await this.pool.query(`UPDATE dispatch_refund SET status = 'pending', last_error = $2, updated_at = $3 WHERE id = $1`, [claimed.id, `Refused: ${msg}`, this.clock()]);
      } else {
        await this.pool.query(`UPDATE dispatch_refund SET last_error = $2, updated_at = $3 WHERE id = $1`, [claimed.id, `Outcome unknown: ${msg}. Check the provider dashboard before retrying.`, this.clock()]);
      }
      throw e;
    }
    return this.refundView(refundReference);
  }

  /**
   * After someone checked the provider about a refund whose outcome was unknown: either the
   * provider has it (give its refund id; it becomes 'processing') or it does not (back to
   * 'pending', safe to ask again). Managers only, audited.
   */
  async resolveUnknownRefund(refundReference: string, staffId: string, providerRefundId: string | null, note: string) {
    const { rows } = await this.pool.query<RefundRow>(
      providerRefundId
        ? `UPDATE dispatch_refund SET status = 'processing', provider_refund_id = $2, last_error = NULL, updated_at = $3 WHERE reference = $1 AND status = 'requesting' RETURNING *`
        : `UPDATE dispatch_refund SET status = 'pending', last_error = NULL, updated_at = $3 WHERE reference = $1 AND status = 'requesting' AND $2::text IS NULL RETURNING *`,
      [refundReference, providerRefundId, this.clock()],
    );
    if (!rows[0]) throw new DispatchError('invalid_status', 'Only a refund whose outcome is unknown can be resolved');
    await recordAudit(this.pool, { actorId: staffId, actorKind: 'person', action: 'dispatch.refund_resolved', subjectType: 'dispatch_refund', subjectId: refundReference, details: { providerRefundId, note } });
    return this.refundView(refundReference);
  }

  /** The provider's verdict. Processed moves the money in our books, once; failed waits for finance. */
  private async refundOutcome(ev: RefundOutcome) {
    const provider = this.checkout.info.provider;
    return inTx(this.pool, async (tx) => {
      const r = (await tx.query<RefundRow>('SELECT * FROM dispatch_refund WHERE provider_refund_id = $1 FOR UPDATE', [ev.providerRefundId])).rows[0];
      if (!r) return { outcome: 'ignored' as const };
      if (r.status === 'processed') return { outcome: 'duplicate' as const, reference: r.reference };
      if (r.status !== 'processing') return { outcome: 'ignored' as const, reference: r.reference };
      if (ev.status === 'failed') {
        await tx.query(`UPDATE dispatch_refund SET status = 'failed', last_error = $2, updated_at = $3 WHERE id = $1`, [r.id, `Provider: ${ev.failureReason ?? 'refund failed'}`, this.clock()]);
        return { outcome: 'refund_failed' as const, reference: r.reference };
      }
      if (ev.amount !== BigInt(r.amount_kobo)) {
        await tx.query(`UPDATE dispatch_refund SET last_error = $2, updated_at = $3 WHERE id = $1`, [r.id, `Provider reported ${ev.amount} kobo refunded, expected ${r.amount_kobo}: check before booking`, this.clock()]);
        return { outcome: 'unmatched' as const, reference: r.reference };
      }
      const job = (await tx.query<{ reference: string }>('SELECT reference FROM dispatch_job WHERE id = $1', [r.job_id])).rows[0]!;
      const { entryId } = await postEntryInTx(tx, {
        idempotencyKey: `dsp-refund:${r.reference}`,
        source: 'webhook',
        actorId: `checkout:${provider}`,
        occurredAt: this.clock(),
        description: `Delivery ${job.reference} fare refunded to the customer (${r.reference})`,
        lines: [
          { account: dsp.refund(job.reference), side: 'debit', amount: kobo(BigInt(r.amount_kobo)) },
          { account: dsp.clearing(provider), side: 'credit', amount: kobo(BigInt(r.amount_kobo)) },
        ],
      });
      await tx.query(`UPDATE dispatch_refund SET status = 'processed', processed_entry_id = $2, processed_at = $3, last_error = NULL, updated_at = $3 WHERE id = $1`, [r.id, entryId, this.clock()]);
      return { outcome: 'refunded' as const, reference: r.reference };
    });
  }

  private async refundView(refundReference: string) {
    const r = (await this.pool.query<RefundRow>('SELECT * FROM dispatch_refund WHERE reference = $1', [refundReference])).rows[0];
    if (!r) throw new DispatchError('not_found');
    return refundView(r);
  }

  /** Refunds not yet completed (or all), newest first, for finance. */
  async refunds(open = true) {
    const { rows } = await this.pool.query<RefundRow & { job_reference: string; customer_name: string | null }>(
      `SELECT f.*, j.reference AS job_reference, p.full_name AS customer_name
         FROM dispatch_refund f JOIN dispatch_job j ON j.id = f.job_id LEFT JOIN person p ON p.id = j.customer_id
        ${open ? "WHERE f.status <> 'processed'" : ''} ORDER BY f.created_at DESC LIMIT 200`,
    );
    return rows.map((r) => ({ ...refundView(r), jobReference: r.job_reference, customerName: r.customer_name }));
  }

  // ---------------- rider jobs ----------------

  private async activeRider(tx: Queryable, personId: string) {
    const r = (await tx.query<{ reference: string; status: string; online: boolean; last_lat: number | null; last_lng: number | null }>(
      'SELECT reference, status, online, last_lat, last_lng FROM rider WHERE person_id = $1',
      [personId],
    )).rows[0];
    if (!r) throw new DispatchError('not_a_rider');
    if (r.status !== 'active') throw new DispatchError('rider_not_active');
    return r;
  }

  /** What the rider owes from cash jobs, in kobo (0 when they are owed money). */
  private async cashDebt(db: Queryable, riderRef: string): Promise<bigint> {
    const b = await accountBalance(db, dsp.rider(riderRef));
    return b > 0n ? b : 0n;
  }

  /** Open jobs near the rider, nearest pickup first. Cash jobs are hidden once their debt is over the limit. */
  async availableJobs(riderId: string) {
    const r = await this.activeRider(this.pool, riderId);
    if (!r.online) return { jobs: [], cashBlocked: false };
    if (r.last_lat === null || r.last_lng === null) return { jobs: [], cashBlocked: false };
    const pricing = (await this.currentPricing())!;
    const cashBlocked = (await this.cashDebt(this.pool, r.reference)) > pricing.cashDebtLimitKobo;
    const { rows } = await this.pool.query<{ reference: string; payment_method: string; fare_kobo: string; commission_kobo: string; pickup_lat: number; pickup_lng: number; pickup_address: string; dropoff_address: string; distance_m: number; customer_id: string; parcel_size: string | null; parcel_category: string | null; fragile: boolean | null }>(
      `SELECT j.reference, j.payment_method, j.fare_kobo, j.commission_kobo, q.pickup_lat, q.pickup_lng, q.pickup_address, q.dropoff_address, q.distance_m, j.customer_id,
              j.parcel_size, j.parcel_category, j.fragile
         FROM dispatch_job j JOIN dispatch_quote q ON q.id = j.quote_id
        WHERE j.status = 'searching' AND j.customer_id <> $1 ORDER BY j.created_at LIMIT 200`,
      [riderId],
    );
    const here = { lat: r.last_lat, lng: r.last_lng };
    const box = await this.hasBox(this.pool, riderId);
    const jobs = rows
      .map((j) => ({ ...j, toPickupM: Math.round(haversineMeters(here, { lat: j.pickup_lat, lng: j.pickup_lng })) }))
      // A Large parcel is never offered to a rider without a delivery box.
      .filter((j) => j.toPickupM <= pricing.searchRadiusM && !(cashBlocked && j.payment_method === 'cash') && canCarry(j.parcel_size, box))
      .sort((a, b) => a.toPickupM - b.toPickupM)
      .slice(0, 20)
      .map((j) => ({
        reference: j.reference,
        paymentMethod: j.payment_method,
        fareKobo: j.fare_kobo,
        earningKobo: (BigInt(j.fare_kobo) - BigInt(j.commission_kobo)).toString(),
        pickupAddress: j.pickup_address,
        dropoffAddress: j.dropoff_address,
        tripMeters: j.distance_m,
        toPickupMeters: j.toPickupM,
        parcel: j.parcel_size ? { size: j.parcel_size, category: j.parcel_category, fragile: j.fragile } : null,
      }));
    return { jobs, cashBlocked };
  }

  /** Whether the rider's current bike has a delivery box. No bike on record: no box. */
  private async hasBox(q: Queryable, riderId: string): Promise<boolean> {
    return (await q.query<{ has_box: boolean }>('SELECT has_box FROM rider_vehicle WHERE person_id = $1 AND retired_at IS NULL', [riderId])).rows[0]?.has_box ?? false;
  }

  /** First rider to accept wins. One live job per rider. */
  async accept(riderId: string, reference: string) {
    return inTx(this.pool, async (tx) => {
      const r = await this.activeRider(tx, riderId);
      if (!r.online) throw new DispatchError('rider_not_active', 'Go online to take jobs');
      const job = (await tx.query<JobRow>('SELECT * FROM dispatch_job WHERE reference = $1 FOR UPDATE', [reference])).rows[0];
      if (!job) throw new DispatchError('not_found');
      if (job.customer_id === riderId) throw new DispatchError('own_job');
      if (job.status !== 'searching') throw new DispatchError('job_taken', 'Another rider took this job');
      if (!canCarry(job.parcel_size, await this.hasBox(tx, riderId))) throw new DispatchError('needs_box', 'This parcel is Large and needs a delivery box on your bike');
      if (job.payment_method === 'cash') {
        const pricing = (await this.currentPricing(tx))!;
        if ((await this.cashDebt(tx, r.reference)) > pricing.cashDebtLimitKobo) throw new DispatchError('cash_debt_limit', 'Settle the commission you owe before taking cash jobs');
      }
      try {
        await tx.query(`UPDATE dispatch_job SET status = 'accepted', rider_id = $2, accepted_at = $3 WHERE id = $1`, [job.id, riderId, this.clock()]);
      } catch (e) {
        if ((e as { constraint?: string }).constraint === 'dispatch_job_one_live_per_rider') throw new DispatchError('rider_busy', 'Finish your current job first');
        throw e;
      }
      await this.event(tx, job.id, 'accepted', riderId, r.last_lat !== null ? { lat: r.last_lat, lng: r.last_lng! } : null, {});
      const names = (
        await tx.query<{ rider: string | null; sender: string | null }>('SELECT (SELECT full_name FROM person WHERE id = $1) AS rider, (SELECT full_name FROM person WHERE id = $2) AS sender', [riderId, job.customer_id])
      ).rows[0]!;
      return { reference, status: 'accepted', customerId: job.customer_id, riderName: names.rider ?? 'A rider', senderName: names.sender ?? 'the sender', job };
    }).then(async ({ customerId, riderName, senderName, job, ...r }) => {
      this.push(customerId, 'push_job_accepted', { reference, rider: riderName });
      // Someone else hands it over: they need the pickup code, and to know a rider is coming.
      if (job.pickup_contact_phone && job.pickup_contact_name) {
        await this.messaging
          .send('sms', job.pickup_contact_phone, 'dispatch_pickup_code', { name: job.pickup_contact_name, sender: senderName, rider: riderName, reference, code: this.code(job.id, 'pickup') })
          .catch(() => undefined);
      }
      return r;
    });
  }

  /**
   * Checked before the job row is locked: a wrong guess is counted in its own statement (so it
   * sticks even though the step fails), and it never waits on a lock the caller holds.
   */
  private async checkCode(job: JobRow, which: 'pickup' | 'delivery', given: string) {
    const attempts = which === 'pickup' ? job.pickup_attempts : job.delivery_attempts;
    if (attempts >= CODE_ATTEMPTS) throw new DispatchError('code_locked', 'Too many wrong codes. Call support.');
    const ok = /^\d{6}$/.test(given) && timingSafeEqual(Buffer.from(this.codeHash(given), 'hex'), Buffer.from(this.codeHash(this.code(job.id, which)), 'hex'));
    if (!ok) {
      const col = which === 'pickup' ? 'pickup_attempts' : 'delivery_attempts';
      const r = await this.pool.query<{ n: number }>(`UPDATE dispatch_job SET ${col} = ${col} + 1 WHERE id = $1 RETURNING ${col} AS n`, [job.id]);
      throw new DispatchError(r.rows[0]!.n >= CODE_ATTEMPTS ? 'code_locked' : 'code_invalid');
    }
  }

  /** At pickup the rider enters the sender's code; the recipient is then texted the delivery code. */
  async pickup(riderId: string, reference: string, code: string, at: Point) {
    const job = await this.riderJob(riderId, reference, 'accepted');
    await this.assertPhoto(job.id, 'pickup');
    await this.checkCode(job, 'pickup', code);
    await inTx(this.pool, async (tx) => {
      const locked = (await tx.query<JobRow>('SELECT * FROM dispatch_job WHERE id = $1 FOR UPDATE', [job.id])).rows[0]!;
      if (locked.status !== 'accepted') throw new DispatchError('invalid_status');
      await tx.query(`UPDATE dispatch_job SET status = 'picked_up', picked_up_at = $2 WHERE id = $1`, [job.id, this.clock()]);
      await this.event(tx, job.id, 'picked_up', riderId, at, { fromPickupM: Math.round(haversineMeters(at, { lat: job.pickup_lat, lng: job.pickup_lng })) });
    });
    await this.messaging.send('sms', job.recipient_phone, 'dispatch_delivery_code', { reference, code: this.code(job.id, 'delivery') });
    this.push(job.customer_id, 'push_job_picked_up', { reference });
    return { reference, status: 'picked_up' };
  }

  /**
   * At drop-off the rider enters the recipient's code. The fare is settled in the dispatch book:
   * in-app, the prepaid fare is split into the rider's earnings and our commission; cash, the
   * rider already holds the fare and now owes the commission.
   */
  async deliver(riderId: string, reference: string, code: string, at: Point) {
    const job = await this.riderJob(riderId, reference, 'picked_up');
    await this.assertPhoto(job.id, 'dropoff');
    await this.checkCode(job, 'delivery', code);
    return inTx(this.pool, async (tx) => {
      const locked = (await tx.query<JobRow>('SELECT * FROM dispatch_job WHERE id = $1 FOR UPDATE', [job.id])).rows[0]!;
      if (locked.status !== 'picked_up') throw new DispatchError('invalid_status');
      const riderRef = (await tx.query<{ reference: string }>('SELECT reference FROM rider WHERE person_id = $1', [riderId])).rows[0]!.reference;
      const fare = BigInt(locked.fare_kobo);
      const commission = BigInt(locked.commission_kobo);
      const lines: LedgerLine[] =
        locked.payment_method === 'in_app' || locked.payment_method === 'company'
          ? [
              {
                account: locked.payment_method === 'company' ? dsp.companyDeliveries : dsp.prepaid(reference),
                side: 'debit',
                amount: kobo(fare),
              },
              { account: dsp.rider(riderRef), side: 'credit', amount: kobo(fare - commission) },
              ...(commission > 0n ? [{ account: dsp.commission, side: 'credit' as const, amount: kobo(commission) }] : []),
            ]
          : commission > 0n
            ? [
                { account: dsp.rider(riderRef), side: 'debit', amount: kobo(commission) },
                { account: dsp.commission, side: 'credit', amount: kobo(commission) },
              ]
            : [];
      let entryId: string | null = null;
      if (lines.length) {
        entryId = (
          await postEntryInTx(tx, {
            idempotencyKey: `dsp-deliver:${reference}`,
            source: 'system',
            actorId: riderId,
            occurredAt: this.clock(),
            description: `Delivery ${reference} completed (${locked.payment_method}): fare ${fare}, commission ${commission}`,
            lines,
          })
        ).entryId;
      }
      const offBy = Math.round(haversineMeters(at, { lat: job.dropoff_lat, lng: job.dropoff_lng }));
      // A cash job with no commission has nothing to post.
      await tx.query(`UPDATE dispatch_job SET status = 'delivered', delivered_at = $2, settled_entry_id = $3 WHERE id = $1`, [job.id, this.clock(), entryId]);
      await this.event(tx, job.id, 'delivered', riderId, at, { fromDropoffM: offBy, flagged: offBy > DROPOFF_FLAG_METERS });
      return {
        reference,
        status: 'delivered',
        earningKobo: (fare - commission).toString(),
        collectCashKobo: locked.payment_method === 'cash' ? fare.toString() : '0',
        flaggedFarFromDropoff: offBy > DROPOFF_FLAG_METERS,
      };
    }).then(async (r) => {
      this.push(job.customer_id, 'push_job_delivered', { reference });
      // The sender hears it was delivered and how it was confirmed; the photos are in the app.
      const sender = (await this.pool.query<{ phone: string | null }>('SELECT phone FROM person WHERE id = $1', [job.customer_id])).rows[0]?.phone;
      if (sender && job.payment_method !== 'company') {
        await this.messaging.send('sms', sender, 'dispatch_delivered', { reference, recipient: job.recipient_name, time: lagosTime(this.clock()) }).catch(() => undefined);
      }
      return r;
    });
  }

  // ---------------- photos and refusals at pickup ----------------

  /**
   * A camera photo of the parcel at pickup or drop-off, kept with the job for disputes. Taken in
   * the app's camera step with its time and location; one from the gallery (old, or without a
   * location) is refused. Pickup photos while the job is accepted, drop-off photos once picked up.
   */
  async addPhoto(riderId: string, reference: string, stage: 'pickup' | 'dropoff', body: Buffer, capture: { at: Date; lat: number; lng: number }) {
    const job = await this.riderJob(riderId, reference, stage === 'pickup' ? 'accepted' : 'picked_up');
    const type = body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff ? 'image/jpeg' : body.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ? 'image/png' : null;
    if (!type) throw new DispatchError('invalid_photo', 'Send a JPEG or PNG photo');
    if (body.length > PHOTO_MAX_BYTES) throw new DispatchError('invalid_photo', 'The photo is too large (8 MB at most)');
    const age = this.clock().getTime() - capture.at.getTime();
    if (Number.isNaN(age) || age > PHOTO_MAX_AGE_MS || age < -2 * 60 * 1000) throw new DispatchError('photo_required', 'Take the photo now with the camera');
    if (!Number.isFinite(capture.lat) || !Number.isFinite(capture.lng) || Math.abs(capture.lat) > 90 || Math.abs(capture.lng) > 180) {
      throw new DispatchError('photo_required', 'Turn on location so the photo carries where it was taken');
    }
    const sha256 = createHash('sha256').update(body).digest('hex');
    const key = `kyc/jobs/${job.id}/${randomUUID()}.${type === 'image/png' ? 'png' : 'jpg'}`;
    await this.opts.photos.put(key, body, type);
    await inTx(this.pool, async (tx) => {
      await tx.query(
        `INSERT INTO dispatch_job_photo (job_id, stage, storage_key, sha256, content_type, size_bytes, captured_at, capture_lat, capture_lng, uploaded_by, uploaded_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [job.id, stage, key, sha256, type, body.length, capture.at, capture.lat, capture.lng, riderId, this.clock()],
      );
      await this.event(tx, job.id, `photo_${stage}`, riderId, { lat: capture.lat, lng: capture.lng }, { sha256 });
    });
    return { reference, stage, sha256 };
  }

  private async assertPhoto(jobId: string, stage: 'pickup' | 'dropoff') {
    const has = (await this.pool.query('SELECT 1 FROM dispatch_job_photo WHERE job_id = $1 AND stage = $2', [jobId, stage])).rowCount;
    if (!has) throw new DispatchError('photo_required', stage === 'pickup' ? 'Take a photo of the parcel before pickup' : 'Take a photo of the parcel at drop-off');
  }

  /** Staff: a job's photos, newest first. */
  async jobPhotos(reference: string) {
    const { rows } = await this.pool.query<{ id: string; stage: string; captured_at: Date; capture_lat: number; capture_lng: number; sha256: string; uploaded_at: Date }>(
      `SELECT ph.id, ph.stage, ph.captured_at, ph.capture_lat, ph.capture_lng, ph.sha256, ph.uploaded_at
         FROM dispatch_job_photo ph JOIN dispatch_job j ON j.id = ph.job_id WHERE j.reference = $1 ORDER BY ph.uploaded_at DESC`,
      [reference],
    );
    return rows.map((r) => ({ id: r.id, stage: r.stage, capturedAt: r.captured_at, lat: r.capture_lat, lng: r.capture_lng, sha256: r.sha256, uploadedAt: r.uploaded_at }));
  }

  async jobPhotoFile(reference: string, photoId: string): Promise<{ body: Buffer; contentType: string }> {
    const r = (
      await this.pool.query<{ storage_key: string; content_type: string }>(
        'SELECT ph.storage_key, ph.content_type FROM dispatch_job_photo ph JOIN dispatch_job j ON j.id = ph.job_id WHERE j.reference = $1 AND ph.id = $2',
        [reference, photoId],
      )
    ).rows[0];
    if (!r) throw new DispatchError('not_found');
    return { body: await this.opts.photos.get(r.storage_key), contentType: r.content_type };
  }

  /**
   * The rider cannot carry it ("Can't carry this"), before pickup. The job is cancelled and the
   * customer refunded in full, except for a prohibited item: then the rider is paid the call-out
   * fee from the quote's pricing and the customer gets the rest. Cash and company jobs have no
   * prepaid fare to take the fee from: the company pays it (cash) or owes it like the fare (company).
   * Posted once (idempotency key per job).
   */
  async refuse(riderId: string, reference: string, reason: RefusalReason, note: string | null) {
    if (!REFUSAL_REASONS.includes(reason)) throw new DispatchError('invalid_status', 'Choose why you cannot carry it');
    const n = note?.trim() || null;
    if (n && (n.length < 3 || n.length > 300)) throw new DispatchError('invalid_status', 'Keep the note between 3 and 300 characters');
    const job = await this.riderJob(riderId, reference, 'accepted');
    const r = await inTx(this.pool, async (tx) => {
      const locked = (await tx.query<JobRow>('SELECT * FROM dispatch_job WHERE id = $1 FOR UPDATE', [job.id])).rows[0]!;
      if (locked.status !== 'accepted' || locked.rider_id !== riderId) throw new DispatchError('invalid_status');
      const riderRef = (await tx.query<{ reference: string }>('SELECT reference FROM rider WHERE person_id = $1', [riderId])).rows[0]!.reference;
      const calloutPriced = BigInt(
        (await tx.query<{ callout_fee_kobo: string }>('SELECT p.callout_fee_kobo FROM dispatch_quote q JOIN dispatch_pricing p ON p.id = q.pricing_id WHERE q.id = (SELECT quote_id FROM dispatch_job WHERE id = $1)', [job.id])).rows[0]!.callout_fee_kobo,
      );
      const fare = BigInt(locked.fare_kobo);
      const prohibited = reason === 'prohibited';
      const prepaid = locked.payment_method === 'in_app' && locked.paid_entry_id !== null;
      // Taken from the fare it can never exceed it; with no fare held, the full fee.
      const fee = !prohibited ? 0n : prepaid && calloutPriced > fare ? fare : calloutPriced;
      const refund = prepaid ? fare - fee : 0n;
      const lines: LedgerLine[] = [];
      if (prepaid) {
        lines.push({ account: dsp.prepaid(reference), side: 'debit', amount: kobo(fare) });
        if (fee > 0n) lines.push({ account: dsp.rider(riderRef), side: 'credit', amount: kobo(fee) });
        if (refund > 0n) lines.push({ account: dsp.refund(reference), side: 'credit', amount: kobo(refund) });
      } else if (fee > 0n) {
        lines.push({ account: locked.payment_method === 'company' ? dsp.companyDeliveries : dsp.calloutExpense, side: 'debit', amount: kobo(fee) });
        lines.push({ account: dsp.rider(riderRef), side: 'credit', amount: kobo(fee) });
      }
      if (lines.length) {
        await postEntryInTx(tx, {
          idempotencyKey: `dsp-refuse:${reference}`,
          source: 'system',
          actorId: riderId,
          occurredAt: this.clock(),
          description: `Delivery ${reference} refused at pickup (${reason}): call-out ${fee}, refund ${refund}`,
          lines,
        });
      }
      let refundReference: string | null = null;
      if (refund > 0n) {
        refundReference = (
          await tx.query<{ reference: string }>(`INSERT INTO dispatch_refund (job_id, amount_kobo, status, created_at, updated_at) VALUES ($1, $2, 'pending', $3, $3) RETURNING reference`, [
            job.id,
            refund.toString(),
            this.clock(),
          ])
        ).rows[0]!.reference;
      }
      await tx.query(
        `UPDATE dispatch_job SET status = 'cancelled', cancelled_at = $2, cancel_reason = $3, refused_reason = $4, refused_note = $5, callout_fee_kobo = $6 WHERE id = $1`,
        [job.id, this.clock(), `Rider could not carry it: ${reason.replace(/_/g, ' ')}`, reason, n, prohibited ? fee.toString() : null],
      );
      await this.event(tx, job.id, 'refused', riderId, null, { reason, note: n, calloutFeeKobo: fee.toString(), refundKobo: refund.toString() });
      return { reference, status: 'cancelled', refundKobo: refund.toString(), refundReference, calloutFeeKobo: fee.toString(), customerId: locked.customer_id };
    });
    this.push(r.customerId, 'push_job_refused', { reference, reason });
    const { customerId: _c, ...out } = r;
    return this.afterCancel(out);
  }

  private async riderJob(riderId: string, reference: string, expected: string) {
    const j = (
      await this.pool.query<JobRow>(
        `SELECT j.*, q.dropoff_lat, q.dropoff_lng, q.pickup_lat, q.pickup_lng FROM dispatch_job j JOIN dispatch_quote q ON q.id = j.quote_id WHERE j.reference = $1`,
        [reference],
      )
    ).rows[0];
    if (!j || j.rider_id !== riderId) throw new DispatchError('not_found');
    if (j.status !== expected) throw new DispatchError('invalid_status', `Job is ${j.status}`);
    return j;
  }

  /** The rider's current job, with what they need on the road (addresses, recipient, payment). */
  async currentJob(riderId: string) {
    const { rows } = await this.pool.query(
      `SELECT j.reference, j.status, j.payment_method AS "paymentMethod", j.fare_kobo AS "fareKobo",
              (j.fare_kobo - j.commission_kobo)::text AS "earningKobo", q.pickup_address AS "pickupAddress", q.pickup_lat AS "pickupLat",
              q.pickup_lng AS "pickupLng", q.dropoff_address AS "dropoffAddress", q.dropoff_lat AS "dropoffLat", q.dropoff_lng AS "dropoffLng",
              j.recipient_name AS "recipientName", j.package_note AS "packageNote",
              j.parcel_size AS "parcelSize", j.parcel_category AS "parcelCategory", j.fragile,
              EXISTS (SELECT 1 FROM dispatch_job_photo ph WHERE ph.job_id = j.id AND ph.stage = 'pickup') AS "pickupPhoto",
              EXISTS (SELECT 1 FROM dispatch_job_photo ph WHERE ph.job_id = j.id AND ph.stage = 'dropoff') AS "dropoffPhoto",
              CASE WHEN j.status = 'picked_up' THEN j.recipient_phone END AS "recipientPhone",
              COALESCE(j.pickup_contact_name, c.full_name) AS "senderName", COALESCE(j.pickup_contact_phone, c.phone) AS "senderPhone",
              (j.pickup_contact_name IS NOT NULL) AS "handOverBySomeoneElse"
         FROM dispatch_job j JOIN dispatch_quote q ON q.id = j.quote_id JOIN person c ON c.id = j.customer_id
        WHERE j.rider_id = $1 AND j.status IN ('accepted', 'picked_up')`,
      [riderId],
    );
    return rows[0] ?? null;
  }

  /** Earnings: balance and the latest postings to the rider's account. */
  async earnings(riderId: string) {
    const r = await this.rider(riderId);
    const { rows } = await this.pool.query(
      `SELECT e.occurred_at AS "occurredAt", e.description, l.side, l.amount::text AS "amountKobo"
         FROM ledger_line l JOIN ledger_entry e ON e.id = l.entry_id
        WHERE l.account_code = $1 ORDER BY e.occurred_at DESC, e.id DESC LIMIT 50`,
      [dsp.rider(r.reference)],
    );
    const pricing = await this.currentPricing();
    const debt = BigInt(r.earningsBalanceKobo) < 0n ? -BigInt(r.earningsBalanceKobo) : 0n;
    // What the rider earned (fare less commission, cash or in-app) on jobs delivered today and
    // since Monday, Lagos time.
    const stats = (
      await this.pool.query<{ today_kobo: string; today_trips: number; week_kobo: string; week_trips: number }>(
        `WITH d AS (
           SELECT (j.fare_kobo - j.commission_kobo) AS earned, (j.delivered_at AT TIME ZONE 'Africa/Lagos')::date AS day
             FROM dispatch_job j WHERE j.rider_id = $1 AND j.status = 'delivered'
              AND j.delivered_at >= $2::timestamptz - interval '8 days')
         SELECT coalesce(sum(earned) FILTER (WHERE day = $3::date), 0)::text AS today_kobo,
                count(*) FILTER (WHERE day = $3::date)::int AS today_trips,
                coalesce(sum(earned) FILTER (WHERE day >= date_trunc('week', $3::date)::date), 0)::text AS week_kobo,
                count(*) FILTER (WHERE day >= date_trunc('week', $3::date)::date)::int AS week_trips
           FROM d`,
        [riderId, this.clock(), lagosDay(this.clock())],
      )
    ).rows[0]!;
    return {
      balanceKobo: r.earningsBalanceKobo,
      today: { earnedKobo: stats.today_kobo, trips: stats.today_trips },
      thisWeek: { earnedKobo: stats.week_kobo, trips: stats.week_trips },
      cashBlocked: pricing ? debt > pricing.cashDebtLimitKobo : false,
      cashDebtLimitKobo: pricing?.cashDebtLimitKobo.toString() ?? null,
      entries: rows,
    };
  }

  // ---------------- staff ----------------

  async jobs(status?: string) {
    const { rows } = await this.pool.query(
      `SELECT j.reference, j.status, j.payment_method AS "paymentMethod", j.fare_kobo AS "fareKobo", j.commission_kobo AS "commissionKobo",
              q.pickup_address AS "pickupAddress", q.dropoff_address AS "dropoffAddress", j.created_at AS "createdAt",
              c.full_name AS "customerName", r.reference AS "riderReference", rp.full_name AS "riderName",
              EXISTS (SELECT 1 FROM dispatch_job_event e WHERE e.job_id = j.id AND (e.details->>'flagged')::boolean) AS flagged,
              (j.pickup_attempts >= ${CODE_ATTEMPTS} OR j.delivery_attempts >= ${CODE_ATTEMPTS}) AS "codeLocked"
         FROM dispatch_job j JOIN dispatch_quote q ON q.id = j.quote_id JOIN person c ON c.id = j.customer_id
         LEFT JOIN rider r ON r.person_id = j.rider_id LEFT JOIN person rp ON rp.id = j.rider_id
        ${status ? 'WHERE j.status = $1' : ''} ORDER BY j.created_at DESC LIMIT 200`,
      status ? [status] : [],
    );
    return rows;
  }

  async jobEvents(reference: string) {
    const { rows } = await this.pool.query(
      `SELECT e.occurred_at AS "occurredAt", e.kind, e.lat, e.lng, e.details, p.full_name AS "actorName"
         FROM dispatch_job_event e JOIN dispatch_job j ON j.id = e.job_id LEFT JOIN person p ON p.id = e.actor_id
        WHERE j.reference = $1 ORDER BY e.id`,
      [reference],
    );
    return rows;
  }

  private async event(tx: Queryable, jobId: string, kind: string, actorId: string | null, at: Point | null, details: Record<string, unknown>) {
    await tx.query(
      `INSERT INTO dispatch_job_event (job_id, occurred_at, kind, actor_id, lat, lng, details) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [jobId, this.clock(), kind, actorId, at?.lat ?? null, at?.lng ?? null, JSON.stringify(details)],
    );
  }
}

export const naira = (k: string | bigint) => formatNaira(kobo(BigInt(k)));
