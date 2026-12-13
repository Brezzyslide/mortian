import { normalizeNigerianMobile, inTransaction, recordAudit, type PoolLike, type Queryable } from '@project/identity';
import type { FinanceProductCode } from './collections.js';
import type { DocumentKind } from './documents.js';
import { generateSchedule, lagosDate } from './schedule.js';
import { resolveTerms, type TierConfig } from './terms.js';

/**
 * Loan applications (onboarding plan, Plan 2). The applicant gives everything staff need to
 * decide in the app:
 *   - an applicant profile (address, work, income band, commitments, how they will repay), asked
 *     once and reused, with a "still correct?" check each time (they submit the version they saw);
 *   - the product's own details and documents;
 *   - at least one guarantor, who gets their own signing link as before;
 *   - three ticked, timestamped declarations.
 * Staff accept or reject each part with a reason; the applicant fixes only what was rejected.
 * Approval needs every part accepted. Approval freezes the application, so the agreement keeps
 * the answers it was approved on even if the profile changes later.
 *
 * Income and rent are bands (text codes), never figures pretending to be precise. Money the
 * applicant states (prices, fees, other loan payments) is integer kobo.
 */

// ---------- vocabulary ----------

/** Monthly income bands, with the lower edge in kobo used for the affordability ratio. */
export const INCOME_BANDS = {
  under_50k: 0n,
  '50k_150k': 5_000_000n,
  '150k_300k': 15_000_000n,
  '300k_600k': 30_000_000n,
  over_600k: 60_000_000n,
} as const;
export type IncomeBand = keyof typeof INCOME_BANDS;

/** Monthly rent bands, with the upper edge in kobo (the cautious figure for commitments). */
export const RENT_BANDS = {
  none: 0n,
  under_20k: 2_000_000n,
  '20k_50k': 5_000_000n,
  '50k_100k': 10_000_000n,
  over_100k: 10_000_000n,
} as const;
export type RentBand = keyof typeof RENT_BANDS;

export const WORK_TYPES = ['employed', 'self_employed', 'trader', 'rider', 'student', 'other'] as const;
export const REPAYMENT_SOURCES = ['salary', 'business_takings', 'dispatch_earnings', 'family_support', 'other'] as const;
export const MOTORCYCLE_USES = ['dispatch', 'own_business', 'personal'] as const;

/** Wording version of the three declarations; stored with each ticked application. */
export const DECLARATIONS_VERSION = '2026-12-v1';
export const DECLARATIONS = {
  truthful: 'The information I have given is true and complete.',
  creditCheck: 'I agree to a credit check and to my BVN being validated.',
  termsRead: 'I have read how the loan works, including what happens if I miss payments.',
} as const;

/**
 * Repayments plus stated commitments above this share of the income band's lower edge show a
 * warning to staff. It never approves or declines by itself. Open decision in the plan; 40% for now.
 */
export const AFFORDABILITY_WARN_BPS = 4000;

// ---------- shapes ----------

export interface ApplicantAnswers {
  address: { line: string; area: string; landmark: string; lga: string; state: string; yearsAtAddress: number };
  work: { type: (typeof WORK_TYPES)[number]; name: string | null; years: number };
  incomeBand: IncomeBand;
  rentBand: RentBand;
  otherLoans: { lender: string; monthlyPaymentKobo: string }[];
  repaymentSource: (typeof REPAYMENT_SOURCES)[number];
  repaymentSourceOther: string | null;
}

export interface BankDetails {
  bankName: string;
  accountNumber: string;
  accountName: string;
}

export type ProductDetails =
  | { productCode: 'motorcycle_ride_to_own'; yearsRiding: number; use: (typeof MOTORCYCLE_USES)[number] }
  | { productCode: 'phone_financing'; make: string; model: string; storage: string; priceKobo: string; sellerName: string; sellerPhone: string }
  | { productCode: 'purchase_and_deliver'; item: string; priceKobo: string; sellerName: string; sellerPhone: string }
  | {
      productCode: 'school_fee_financing';
      schoolName: string;
      schoolAddress: string;
      studentName: string;
      className: string;
      termLabel: string;
      feeKobo: string;
      /** Entered by the customer: shown to staff marked so, never paid until staff confirm it. */
      schoolBank: BankDetails;
    }
  | {
      productCode: 'business_equipment_finance';
      item: string;
      supplierName: string;
      supplierPhone: string;
      priceKobo: string;
      businessName: string;
      businessActivity: string;
      cacNumber: string | null;
      /** Entered by the customer: shown to staff marked so. */
      supplierBank: BankDetails | null;
    };

export interface GuarantorInput {
  name: string;
  phone: string;
  relationship: string;
  address: string;
}

export type ApplicationItem = 'profile' | 'details' | 'guarantors';
export const APPLICATION_ITEMS: readonly ApplicationItem[] = ['profile', 'details', 'guarantors'];

export class ApplicationError extends Error {
  constructor(
    readonly code:
      | 'invalid_details'
      | 'profile_missing'
      | 'profile_changed'
      | 'not_found'
      | 'invalid_status'
      | 'item_accepted'
      | 'own_application'
      | 'application_missing'
      | 'application_incomplete',
    message: string = code,
  ) {
    super(message);
    this.name = 'ApplicationError';
  }
}

// ---------- validation ----------

class Check {
  readonly bad: string[] = [];
  text(v: unknown, label: string, min: number, max: number): string {
    const s = typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : '';
    if (s.length < min || s.length > max) this.bad.push(label);
    return s;
  }
  optText(v: unknown, label: string, min: number, max: number): string | null {
    if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) return null;
    return this.text(v, label, min, max);
  }
  int(v: unknown, label: string, min: number, max: number): number {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) this.bad.push(label);
    return typeof v === 'number' ? v : 0;
  }
  oneOf<T extends string>(v: unknown, label: string, allowed: readonly T[]): T {
    if (typeof v !== 'string' || !allowed.includes(v as T)) this.bad.push(label);
    return v as T;
  }
  kobo(v: unknown, label: string, max = 100_000_000_000n): string {
    // Whole kobo as a string of digits: never a JS number.
    if (typeof v !== 'string' || !/^\d{1,15}$/.test(v) || BigInt(v) <= 0n || BigInt(v) > max) {
      this.bad.push(label);
      return '0';
    }
    return BigInt(v).toString();
  }
  phone(v: unknown, label: string): string {
    const p = typeof v === 'string' ? normalizeNigerianMobile(v) : null;
    if (!p) this.bad.push(label);
    return p ?? '';
  }
  bank(v: unknown, label: string): BankDetails {
    const b = (v ?? {}) as Record<string, unknown>;
    const accountNumber = typeof b['accountNumber'] === 'string' ? b['accountNumber'].replace(/\s/g, '') : '';
    if (!/^\d{10}$/.test(accountNumber)) this.bad.push(`${label} account number (10 digits)`);
    return { bankName: this.text(b['bankName'], `${label} bank`, 2, 80), accountNumber, accountName: this.text(b['accountName'], `${label} account name`, 3, 120) };
  }
  done(): void {
    if (this.bad.length) throw new ApplicationError('invalid_details', `Check: ${this.bad.join(', ')}`);
  }
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

export function validateAnswers(raw: unknown): ApplicantAnswers {
  const r = obj(raw);
  const c = new Check();
  const a = obj(r['address']);
  const w = obj(r['work']);
  const workType = c.oneOf(w['type'], 'type of work', WORK_TYPES);
  // A student or "other" may have no employer or business.
  const workName = workType === 'student' || workType === 'other' ? c.optText(w['name'], 'employer or business name', 2, 120) : c.text(w['name'], 'employer or business name', 2, 120);
  const loansRaw = Array.isArray(r['otherLoans']) ? r['otherLoans'] : r['otherLoans'] === undefined ? [] : null;
  if (loansRaw === null || loansRaw.length > 5) c.bad.push('other loans (up to 5)');
  const otherLoans = (loansRaw ?? []).slice(0, 5).map((l, i) => {
    const o = obj(l);
    return { lender: c.text(o['lender'], `lender ${i + 1}`, 2, 80), monthlyPaymentKobo: c.kobo(o['monthlyPaymentKobo'], `monthly payment to lender ${i + 1}`) };
  });
  const repaymentSource = c.oneOf(r['repaymentSource'], 'how you will repay', REPAYMENT_SOURCES);
  const answers: ApplicantAnswers = {
    address: {
      line: c.text(a['line'], 'street address', 3, 200),
      area: c.text(a['area'], 'area', 2, 100),
      landmark: c.text(a['landmark'], 'landmark', 2, 200),
      lga: c.text(a['lga'], 'LGA', 2, 100),
      state: c.text(a['state'], 'state', 2, 60),
      yearsAtAddress: c.int(a['yearsAtAddress'], 'years at this address', 0, 80),
    },
    work: { type: workType, name: workName, years: c.int(w['years'], 'years doing this work', 0, 60) },
    incomeBand: c.oneOf(r['incomeBand'], 'monthly income', Object.keys(INCOME_BANDS) as IncomeBand[]),
    rentBand: c.oneOf(r['rentBand'], 'monthly rent', Object.keys(RENT_BANDS) as RentBand[]),
    otherLoans,
    repaymentSource,
    repaymentSourceOther: repaymentSource === 'other' ? c.text(r['repaymentSourceOther'], 'how you will repay (other)', 3, 120) : null,
  };
  c.done();
  return answers;
}

export function validateDetails(productCode: FinanceProductCode, raw: unknown): ProductDetails {
  const r = obj(raw);
  const c = new Check();
  let d: ProductDetails;
  switch (productCode) {
    case 'motorcycle_ride_to_own':
      d = { productCode, yearsRiding: c.int(r['yearsRiding'], 'years riding', 0, 50), use: c.oneOf(r['use'], 'what the motorcycle is for', MOTORCYCLE_USES) };
      break;
    case 'phone_financing':
      d = {
        productCode,
        make: c.text(r['make'], 'phone make', 2, 40),
        model: c.text(r['model'], 'phone model', 1, 60),
        storage: c.text(r['storage'], 'storage', 2, 20),
        priceKobo: c.kobo(r['priceKobo'], 'price'),
        sellerName: c.text(r['sellerName'], 'seller', 2, 120),
        sellerPhone: c.phone(r['sellerPhone'], "seller's phone"),
      };
      break;
    case 'purchase_and_deliver':
      d = {
        productCode,
        item: c.text(r['item'], 'item', 3, 200),
        priceKobo: c.kobo(r['priceKobo'], 'price'),
        sellerName: c.text(r['sellerName'], 'seller', 2, 120),
        sellerPhone: c.phone(r['sellerPhone'], "seller's phone"),
      };
      break;
    case 'school_fee_financing':
      d = {
        productCode,
        schoolName: c.text(r['schoolName'], 'school name', 3, 120),
        schoolAddress: c.text(r['schoolAddress'], 'school address', 3, 200),
        studentName: c.text(r['studentName'], 'pupil name', 3, 120),
        className: c.text(r['className'], 'class', 1, 40),
        termLabel: c.text(r['termLabel'], 'term', 3, 60),
        feeKobo: c.kobo(r['feeKobo'], 'fee amount'),
        schoolBank: c.bank(r['schoolBank'], "school's"),
      };
      break;
    case 'business_equipment_finance': {
      const cac = c.optText(r['cacNumber'], 'CAC number', 3, 20);
      if (cac && !/^(RC|BN|IT)?\s?\d{3,10}$/i.test(cac)) c.bad.push('CAC number (e.g. RC123456 or BN1234567)');
      d = {
        productCode,
        item: c.text(r['item'], 'item', 3, 200),
        supplierName: c.text(r['supplierName'], 'supplier', 2, 120),
        supplierPhone: c.phone(r['supplierPhone'], "supplier's phone"),
        priceKobo: c.kobo(r['priceKobo'], 'quoted price'),
        businessName: c.text(r['businessName'], 'business name', 2, 120),
        businessActivity: c.text(r['businessActivity'], 'what the business does', 3, 200),
        cacNumber: cac ? cac.toUpperCase().replace(/\s/g, '') : null,
        supplierBank: r['supplierBank'] ? c.bank(r['supplierBank'], "supplier's") : null,
      };
      break;
    }
  }
  c.done();
  return d;
}

export function validateGuarantors(raw: unknown, applicantPhone: string | null): GuarantorInput[] {
  const c = new Check();
  const list = Array.isArray(raw) ? raw : [];
  if (list.length < 1 || list.length > 3) throw new ApplicationError('invalid_details', 'Add one to three guarantors');
  const out = list.map((g, i) => {
    const o = obj(g);
    const n = list.length > 1 ? ` ${i + 1}` : '';
    return {
      name: c.text(o['name'], `guarantor${n} name`, 2, 120),
      phone: c.phone(o['phone'], `guarantor${n} phone`),
      relationship: c.text(o['relationship'], `guarantor${n} relationship`, 2, 60),
      address: c.text(o['address'], `guarantor${n} address`, 3, 200),
    };
  });
  c.done();
  if (applicantPhone && out.some((g) => g.phone === applicantPhone)) throw new ApplicationError('invalid_details', 'You cannot be your own guarantor');
  if (new Set(out.map((g) => g.phone)).size !== out.length) throw new ApplicationError('invalid_details', 'Each guarantor needs a different phone number');
  return out;
}

export function validateDeclarations(raw: unknown, at: Date): Record<string, string> {
  const r = obj(raw);
  const missing = (Object.keys(DECLARATIONS) as (keyof typeof DECLARATIONS)[]).filter((k) => r[k] !== true);
  if (missing.length) throw new ApplicationError('invalid_details', 'Tick each declaration to submit');
  const ts = at.toISOString();
  return { version: DECLARATIONS_VERSION, truthful: ts, creditCheck: ts, termsRead: ts };
}

/** Documents each product needs, besides the ID check. A CAC certificate only for a registered business. */
export function requiredDocuments(d: ProductDetails): DocumentKind[] {
  switch (d.productCode) {
    case 'motorcycle_ride_to_own':
      return ['drivers_licence'];
    case 'phone_financing':
    case 'purchase_and_deliver':
      return ['purchase_quote'];
    case 'school_fee_financing':
      return ['school_invoice'];
    case 'business_equipment_finance':
      return d.cacNumber ? ['purchase_quote', 'cac_certificate'] : ['purchase_quote'];
  }
}

// ---------- affordability ----------

export interface Affordability {
  monthlyRepaymentKobo: string;
  monthlyCommitmentsKobo: string;
  incomeLowerEdgeKobo: string;
  /** (repayment + commitments) / income lower edge, in basis points. Null when the band starts at zero. */
  ratioBps: number | null;
  warn: boolean;
  thresholdBps: number;
}

/** Shown to staff beside the approval form. Informs; never approves or declines. */
export function affordability(answers: Pick<ApplicantAnswers, 'incomeBand' | 'rentBand' | 'otherLoans'>, monthlyRepaymentKobo: bigint): Affordability {
  const income = INCOME_BANDS[answers.incomeBand];
  const commitments = RENT_BANDS[answers.rentBand] + answers.otherLoans.reduce((a, l) => a + BigInt(l.monthlyPaymentKobo), 0n);
  const outgoing = monthlyRepaymentKobo + commitments;
  const ratioBps = income > 0n ? Number((outgoing * 10_000n) / income) : null;
  return {
    monthlyRepaymentKobo: monthlyRepaymentKobo.toString(),
    monthlyCommitmentsKobo: commitments.toString(),
    incomeLowerEdgeKobo: income.toString(),
    ratioBps,
    // With an income band starting at zero there is nothing to divide by: always flag it.
    warn: ratioBps === null || ratioBps > AFFORDABILITY_WARN_BPS,
    thresholdBps: AFFORDABILITY_WARN_BPS,
  };
}

/** The proposed repayment as a monthly amount: one instalment × instalments per month (daily 30, weekly 52/12). */
export function monthlyRepayment(config: TierConfig, assetPriceKobo: string, today: string): bigint {
  const { terms } = resolveTerms(config, { assetPriceKobo });
  const first = generateSchedule(terms, today)[0]!;
  const per = first.principal + first.interest;
  return terms.frequency === 'daily' ? per * 30n : terms.frequency === 'weekly' ? (per * 52n) / 12n : per;
}

// ---------- service ----------

export type ApplicationItemState = 'pending' | 'accepted' | 'rejected';

export interface ApplicationView {
  financeAccountId: string;
  reference: string;
  productCode: FinanceProductCode;
  status: string;
  profile: { id: string; version: number; answers: ApplicantAnswers };
  /** A newer profile exists than the one this application uses. */
  newerProfileVersion: number | null;
  details: ProductDetails;
  guarantors: { id: string; name: string; phone: string; relationship: string; address: string | null; enteredBy: 'applicant' | 'staff' }[];
  declarations: Record<string, string>;
  items: Record<ApplicationItem, { state: ApplicationItemState; note: string | null; reviewedAt: string | null }>;
  documents: { kind: DocumentKind; state: 'missing' | 'submitted' | 'accepted' | 'rejected' | 'expired'; documentId: string | null; note: string | null }[];
  /** Parts and documents not yet accepted. */
  missing: string[];
  complete: boolean;
  submittedAt: string;
  frozenAt: string | null;
}

interface AppRow {
  finance_account_id: string;
  person_id: string;
  profile_id: string;
  details: ProductDetails;
  details_revision: number;
  guarantors_revision: number;
  declarations: Record<string, string>;
  submitted_at: Date;
  frozen_at: Date | null;
  reference: string;
  product_code: FinanceProductCode;
  status: string;
}

export class ApplicationService {
  constructor(
    private readonly pool: PoolLike,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async profile(personId: string, q: Queryable = this.pool): Promise<{ id: string; version: number; answers: ApplicantAnswers; createdAt: Date } | null> {
    const { rows } = await q.query<{ id: string; version: number; answers: ApplicantAnswers; created_at: Date }>(
      'SELECT id, version, answers, created_at FROM applicant_profile WHERE person_id = $1 ORDER BY version DESC LIMIT 1',
      [personId],
    );
    const r = rows[0];
    return r ? { id: r.id, version: r.version, answers: r.answers, createdAt: r.created_at } : null;
  }

  /** Saves the applicant's answers as a new version, unless nothing changed. */
  async saveProfile(personId: string, raw: unknown): Promise<{ id: string; version: number; answers: ApplicantAnswers }> {
    const answers = validateAnswers(raw);
    return inTransaction(this.pool, async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext('applicant-profile:' || $1))`, [personId]);
      const current = await this.profile(personId, tx);
      if (current && stable(current.answers) === stable(answers)) return current;
      const version = (current?.version ?? 0) + 1;
      const { rows } = await tx.query<{ id: string }>('INSERT INTO applicant_profile (person_id, version, answers, created_at) VALUES ($1, $2, $3, $4) RETURNING id', [
        personId,
        version,
        JSON.stringify(answers),
        this.clock(),
      ]);
      await recordAudit(tx, { actorId: personId, actorKind: 'person', action: 'applicant.profile_saved', subjectType: 'person', subjectId: personId, details: { version } });
      return { id: rows[0]!.id, version, answers };
    });
  }

  /**
   * Validates a new application before its account exists, so nothing is created for a form that
   * is not complete. Returns what `submit` stores.
   */
  async prepare(
    personId: string,
    productCode: FinanceProductCode,
    input: { profileVersion: unknown; details: unknown; guarantors: unknown; declarations: unknown },
    q: Queryable = this.pool,
  ) {
    const profile = await this.profile(personId, q);
    if (!profile) throw new ApplicationError('profile_missing', 'Fill in your details before applying');
    // "Still correct?": the applicant confirms the version they were shown.
    if (input.profileVersion !== profile.version) throw new ApplicationError('profile_changed', 'Your details have changed since you checked them. Check them again.');
    const phone = (await q.query<{ phone: string | null }>('SELECT phone FROM person WHERE id = $1', [personId])).rows[0]?.phone ?? null;
    return {
      profileId: profile.id,
      details: validateDetails(productCode, input.details),
      guarantors: validateGuarantors(input.guarantors, phone),
      declarations: validateDeclarations(input.declarations, this.clock()),
    };
  }

  /** Stores a prepared application against its new account, in the caller's transaction. */
  async submit(tx: Queryable, personId: string, financeAccountId: string, reference: string, p: Awaited<ReturnType<ApplicationService['prepare']>>): Promise<void> {
    const now = this.clock();
    await tx.query(
      `INSERT INTO loan_application (finance_account_id, person_id, profile_id, details, declarations, submitted_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $6)`,
      [financeAccountId, personId, p.profileId, JSON.stringify(p.details), JSON.stringify(p.declarations), now],
    );
    await this.writeGuarantors(tx, financeAccountId, personId, p.guarantors);
    await recordAudit(tx, {
      actorId: personId,
      actorKind: 'person',
      action: 'application.submitted',
      subjectType: 'finance_account',
      subjectId: reference,
      details: { declarations: p.declarations, guarantors: p.guarantors.length },
    });
  }

  /**
   * The applicant fixes their application: a newer profile version, the product details, or the
   * guarantors. A part staff have accepted cannot be changed; a change to any other part sends it
   * back for review.
   */
  async update(personId: string, reference: string, input: { profileVersion?: unknown; details?: unknown; guarantors?: unknown }): Promise<ApplicationView> {
    await inTransaction(this.pool, async (tx) => {
      const app = await this.lock(tx, reference);
      if (app.person_id !== personId) throw new ApplicationError('not_found');
      if (app.status !== 'applied' || app.frozen_at) throw new ApplicationError('invalid_status', 'This application has been decided');
      const items = await this.itemStates(tx, app);
      const changed: ApplicationItem[] = [];
      const guard = (item: ApplicationItem) => {
        if (items[item].state === 'accepted') throw new ApplicationError('item_accepted', `Your ${item === 'details' ? 'product details have' : item === 'profile' ? 'details have' : 'guarantors have'} been accepted and cannot be changed`);
        changed.push(item);
      };
      if (input.profileVersion !== undefined) {
        const profile = await this.profile(personId, tx);
        if (!profile || input.profileVersion !== profile.version) throw new ApplicationError('profile_changed', 'Your details have changed since you checked them. Check them again.');
        if (profile.id !== app.profile_id) {
          guard('profile');
          await tx.query('UPDATE loan_application SET profile_id = $2, updated_at = $3 WHERE finance_account_id = $1', [app.finance_account_id, profile.id, this.clock()]);
        }
      }
      if (input.details !== undefined) {
        guard('details');
        const d = validateDetails(app.product_code, input.details);
        await tx.query('UPDATE loan_application SET details = $2, details_revision = details_revision + 1, updated_at = $3 WHERE finance_account_id = $1', [
          app.finance_account_id,
          JSON.stringify(d),
          this.clock(),
        ]);
      }
      if (input.guarantors !== undefined) {
        guard('guarantors');
        const phone = (await tx.query<{ phone: string | null }>('SELECT phone FROM person WHERE id = $1', [personId])).rows[0]?.phone ?? null;
        const g = validateGuarantors(input.guarantors, phone);
        await this.writeGuarantors(tx, app.finance_account_id, personId, g);
        await tx.query('UPDATE loan_application SET guarantors_revision = guarantors_revision + 1, updated_at = $2 WHERE finance_account_id = $1', [app.finance_account_id, this.clock()]);
      }
      if (changed.length) {
        await recordAudit(tx, { actorId: personId, actorKind: 'person', action: 'application.updated', subjectType: 'finance_account', subjectId: reference, details: { changed } });
      }
    });
    return (await this.view(reference))!;
  }

  /** Staff accept or reject one part. A rejection needs a reason the applicant sees. */
  async review(reference: string, item: ApplicationItem, decision: 'accepted' | 'rejected', note: string | null, staffId: string): Promise<ApplicationView> {
    if (!APPLICATION_ITEMS.includes(item)) throw new ApplicationError('invalid_details', 'Unknown part');
    const reason = note?.trim() || null;
    if (decision === 'rejected' && (!reason || reason.length < 5)) throw new ApplicationError('invalid_details', 'Say why, so the applicant can fix it');
    await inTransaction(this.pool, async (tx) => {
      const app = await this.lock(tx, reference);
      if (app.person_id === staffId) throw new ApplicationError('own_application', 'Staff cannot review their own application');
      if (app.status !== 'applied' || app.frozen_at) throw new ApplicationError('invalid_status', 'This application has been decided');
      await tx.query(
        `INSERT INTO loan_application_review (finance_account_id, item, subject, decision, note, reviewed_by, reviewed_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [app.finance_account_id, item, subjectOf(app, item), decision, reason, staffId, this.clock()],
      );
      await recordAudit(tx, { actorId: staffId, actorKind: 'person', action: `application.${item}_${decision}`, subjectType: 'finance_account', subjectId: reference, details: { note: reason } });
    });
    return (await this.view(reference))!;
  }

  async view(reference: string, q: Queryable = this.pool): Promise<ApplicationView | null> {
    const app = (await q.query<AppRow>(`${APP_SELECT} WHERE f.reference = $1`, [reference])).rows[0];
    if (!app) return null;
    const profile = (await q.query<{ id: string; version: number; answers: ApplicantAnswers }>('SELECT id, version, answers FROM applicant_profile WHERE id = $1', [app.profile_id])).rows[0]!;
    const latest = await this.profile(app.person_id, q);
    const guarantors = (
      await q.query<{ id: string; full_name: string; phone: string; relationship: string; address: string | null; added_by: string }>(
        'SELECT id, full_name, phone, relationship, address, added_by FROM guarantor WHERE finance_account_id = $1 AND removed_at IS NULL ORDER BY added_at, id',
        [app.finance_account_id],
      )
    ).rows.map((g) => ({ id: g.id, name: g.full_name, phone: g.phone, relationship: g.relationship, address: g.address, enteredBy: (g.added_by === app.person_id ? 'applicant' : 'staff') as 'applicant' | 'staff' }));
    const items = await this.itemStates(q, app);
    const documents = await this.documentStates(q, app);
    const missing = [
      ...APPLICATION_ITEMS.filter((i) => items[i].state !== 'accepted'),
      ...documents.filter((d) => d.state !== 'accepted').map((d) => d.kind),
    ];
    return {
      financeAccountId: app.finance_account_id,
      reference: app.reference,
      productCode: app.product_code,
      status: app.status,
      profile,
      newerProfileVersion: latest && latest.id !== profile.id ? latest.version : null,
      details: app.details,
      guarantors,
      declarations: app.declarations,
      items,
      documents,
      missing,
      complete: missing.length === 0,
      submittedAt: app.submitted_at.toISOString(),
      frozenAt: app.frozen_at?.toISOString() ?? null,
    };
  }

  async forPerson(personId: string): Promise<ApplicationView[]> {
    const { rows } = await this.pool.query<{ reference: string }>(
      `SELECT f.reference FROM loan_application a JOIN finance_account f ON f.id = a.finance_account_id WHERE a.person_id = $1 ORDER BY a.submitted_at DESC`,
      [personId],
    );
    return Promise.all(rows.map(async (r) => (await this.view(r.reference))!));
  }

  /** Approval: every part and document accepted. */
  async assertReadyForApproval(financeAccountId: string, q: Queryable): Promise<void> {
    const ref = (await q.query<{ reference: string }>('SELECT reference FROM finance_account WHERE id = $1', [financeAccountId])).rows[0]?.reference;
    const v = ref ? await this.view(ref, q) : null;
    if (!v) throw new ApplicationError('application_missing', 'This account has no application. The customer applies in the app.');
    if (!v.complete) throw new ApplicationError('application_incomplete', `Not yet accepted: ${v.missing.map(label).join(', ')}`);
  }

  /** At approval, in the approval's transaction: nothing in the application changes after this. */
  async freeze(financeAccountId: string, q: Queryable): Promise<void> {
    await q.query('UPDATE loan_application SET frozen_at = $2 WHERE finance_account_id = $1 AND frozen_at IS NULL', [financeAccountId, this.clock()]);
  }

  /** The applicant's address as approved, for the agreement. */
  async approvedAddress(financeAccountId: string, q: Queryable = this.pool): Promise<string | null> {
    const r = (
      await q.query<{ answers: ApplicantAnswers }>(
        `SELECT p.answers FROM loan_application a JOIN applicant_profile p ON p.id = a.profile_id WHERE a.finance_account_id = $1`,
        [financeAccountId],
      )
    ).rows[0];
    return r ? formatAddress(r.answers.address) : null;
  }

  private async lock(tx: Queryable, reference: string): Promise<AppRow> {
    const app = (await tx.query<AppRow>(`${APP_SELECT} WHERE f.reference = $1 FOR UPDATE OF a, f`, [reference])).rows[0];
    if (!app) throw new ApplicationError('not_found');
    return app;
  }

  private async writeGuarantors(tx: Queryable, financeAccountId: string, personId: string, list: GuarantorInput[]) {
    // Replace the set. The same phone keeps its row (one per phone per account, removed or not).
    for (const g of list) {
      await tx.query(
        `INSERT INTO guarantor (finance_account_id, full_name, phone, relationship, address, added_by, added_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (finance_account_id, phone) DO UPDATE SET full_name = EXCLUDED.full_name, relationship = EXCLUDED.relationship,
           address = EXCLUDED.address, added_by = EXCLUDED.added_by, removed_at = NULL`,
        [financeAccountId, g.name, g.phone, g.relationship, g.address, personId, this.clock()],
      );
    }
    // Guarantors staff added stay; staff remove them in the console.
    await tx.query('UPDATE guarantor SET removed_at = $3 WHERE finance_account_id = $1 AND added_by = $4 AND removed_at IS NULL AND NOT (phone = ANY($2))', [
      financeAccountId,
      list.map((g) => g.phone),
      this.clock(),
      personId,
    ]);
  }

  private async itemStates(q: Queryable, app: AppRow): Promise<ApplicationView['items']> {
    const { rows } = await q.query<{ item: ApplicationItem; subject: string; decision: 'accepted' | 'rejected'; note: string | null; reviewed_at: Date }>(
      `SELECT DISTINCT ON (item) item, subject, decision, note, reviewed_at FROM loan_application_review
        WHERE finance_account_id = $1 ORDER BY item, seq DESC`,
      [app.finance_account_id],
    );
    const out = {} as ApplicationView['items'];
    for (const item of APPLICATION_ITEMS) {
      const r = rows.find((x) => x.item === item);
      // A decision on an earlier version no longer counts: the applicant has changed it since.
      out[item] = r && r.subject === subjectOf(app, item) ? { state: r.decision, note: r.note, reviewedAt: r.reviewed_at.toISOString() } : { state: 'pending', note: null, reviewedAt: null };
    }
    return out;
  }

  private async documentStates(q: Queryable, app: AppRow): Promise<ApplicationView['documents']> {
    const today = lagosDate(this.clock());
    return Promise.all(
      requiredDocuments(app.details).map(async (kind) => {
        // A licence belongs to the person; the others to this application.
        const { rows } = await q.query<{ id: string; status: 'submitted' | 'accepted' | 'rejected'; expires_on: string | null; review_note: string | null }>(
          `SELECT id, status, to_char(expires_on, 'YYYY-MM-DD') AS expires_on, review_note FROM customer_document
            WHERE person_id = $1 AND kind = $2 AND status <> 'replaced' AND ($3::uuid IS NULL OR finance_account_id = $3)
            ORDER BY uploaded_at DESC, id DESC LIMIT 1`,
          [app.person_id, kind, kind === 'drivers_licence' ? null : app.finance_account_id],
        );
        const d = rows[0];
        if (!d) return { kind, state: 'missing' as const, documentId: null, note: null };
        const state = d.status === 'accepted' && d.expires_on && d.expires_on < today ? ('expired' as const) : d.status;
        return { kind, state, documentId: d.id, note: d.status === 'rejected' ? d.review_note : null };
      }),
    );
  }
}

const APP_SELECT = `SELECT a.finance_account_id, a.person_id, a.profile_id, a.details, a.details_revision, a.guarantors_revision, a.declarations,
                           a.submitted_at, a.frozen_at, f.reference, f.product_code, f.status
                      FROM loan_application a JOIN finance_account f ON f.id = a.finance_account_id`;

function subjectOf(app: AppRow, item: ApplicationItem): string {
  return item === 'profile' ? app.profile_id : item === 'details' ? `r${app.details_revision}` : `r${app.guarantors_revision}`;
}

const LABEL: Record<string, string> = {
  profile: 'applicant details',
  details: 'product details',
  guarantors: 'guarantors',
  drivers_licence: "driver's licence",
  purchase_quote: "seller's quote or invoice",
  school_invoice: "school's fee bill",
  cac_certificate: 'CAC certificate',
};
const label = (k: string) => LABEL[k] ?? k;

/** JSON with keys sorted: the database's jsonb does not keep key order. */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(v);
}

export function formatAddress(a: ApplicantAnswers['address']): string {
  return `${a.line}, ${a.area} (near ${a.landmark}), ${a.lga}, ${a.state}`;
}
