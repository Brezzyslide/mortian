import { kobo } from '@project/domain';
import { recordAudit, type PoolLike, type Queryable } from '@project/identity';
import { postEntryInTx } from '@project/ledger';

/** What the school is owed for this account, from handover until finance records the transfer. */
export const schoolPayable = (ref: string) => `fin:payable:school:${ref}`;
/** Money sent from the company's bank, until finance matches it to the bank statement. */
export const DISBURSEMENT_CLEARING = 'fin:clearing:disbursements';

export class SchoolFeeError extends Error {
  constructor(
    readonly code: 'not_found' | 'wrong_product' | 'invalid_status' | 'invalid_details' | 'locked' | 'no_details' | 'not_handed_over' | 'already_paid' | 'same_person' | 'duplicate_reference' | 'not_confirmed',
    message?: string,
  ) {
    super(message ?? code);
  }
}

export interface SchoolDetails {
  schoolName: string;
  studentName: string;
  termLabel: string;
  bankName: string;
  accountNumber: string;
  accountName: string;
}

export interface SchoolPayee extends SchoolDetails {
  recordedBy: string;
  recordedAt: string;
  paid: { at: string; by: string; transferReference: string } | null;
  /** Staff confirmed the bank account with the school, saying how. Needed before paying. */
  confirmed: { at: string; by: string; how: string } | null;
}

interface AccountRow {
  id: string;
  reference: string;
  status: string;
  product_code: string;
  current_snapshot_id: string | null;
}

const clean = (s: string) => s.trim().replace(/\s+/g, ' ');

export function validateSchoolDetails(d: SchoolDetails): SchoolDetails {
  const v = {
    schoolName: clean(d.schoolName),
    studentName: clean(d.studentName),
    termLabel: clean(d.termLabel),
    bankName: clean(d.bankName),
    accountNumber: d.accountNumber.replace(/\s/g, ''),
    accountName: clean(d.accountName),
  };
  const bad: string[] = [];
  if (v.schoolName.length < 3 || v.schoolName.length > 120) bad.push('school name');
  if (v.studentName.length < 3 || v.studentName.length > 120) bad.push('pupil name');
  if (v.termLabel.length < 3 || v.termLabel.length > 60) bad.push('term');
  if (v.bankName.length < 2 || v.bankName.length > 80) bad.push('bank');
  if (!/^\d{10}$/.test(v.accountNumber)) bad.push('account number (10 digits)');
  if (v.accountName.length < 3 || v.accountName.length > 120) bad.push('account name');
  if (bad.length) throw new SchoolFeeError('invalid_details', `Check the ${bad.join(', ')}`);
  return v;
}

/**
 * School fees: the school the money goes to. Details are fixed once an agreement has been issued
 * (the agreement names them). At handover the fee becomes a debt to the school; recording the
 * bank transfer settles it. The person who recorded the bank details cannot record the payment.
 */
export class SchoolFeeService {
  constructor(
    private readonly pool: PoolLike,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async get(financeAccountId: string): Promise<SchoolPayee | null> {
    return payeeOf(this.pool, financeAccountId);
  }

  async record(financeAccountId: string, details: SchoolDetails, actorId: string): Promise<SchoolPayee> {
    const d = validateSchoolDetails(details);
    return inTx(this.pool, async (tx) => {
      const fa = await lockSchoolAccount(tx, financeAccountId);
      if (!['applied', 'approved'].includes(fa.status)) throw new SchoolFeeError('invalid_status', `Account is ${fa.status}`);
      const issued = await tx.query(`SELECT 1 FROM contract WHERE finance_account_id = $1 AND status IN ('issued', 'partially_signed', 'fully_executed')`, [fa.id]);
      if (issued.rowCount) throw new SchoolFeeError('locked', 'An agreement naming this school has been issued. Revoke it before changing the school details.');
      await tx.query(
        `INSERT INTO school_fee_payee (finance_account_id, school_name, student_name, term_label, bank_name, account_number, account_name, recorded_by, recorded_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (finance_account_id) DO UPDATE SET school_name = $2, student_name = $3, term_label = $4, bank_name = $5,
           account_number = $6, account_name = $7, recorded_by = $8, recorded_at = $9,
           confirmed_by = NULL, confirmed_at = NULL, confirmed_how = NULL`,
        [fa.id, d.schoolName, d.studentName, d.termLabel, d.bankName, d.accountNumber, d.accountName, actorId, this.clock()],
      );
      await recordAudit(tx, {
        actorId,
        actorKind: 'person',
        action: 'school_fee.payee_recorded',
        subjectType: 'finance_account',
        subjectId: fa.reference,
        details: { schoolName: d.schoolName, bankName: d.bankName, accountLast4: d.accountNumber.slice(-4) },
      });
      return (await payeeOf(tx, fa.id))!;
    });
  }

  /**
   * A member of staff confirms the bank account with the school itself (not with the customer, who
   * may have typed their own account), saying how. Not the person who recorded the details.
   * Recording the details again clears it.
   */
  async confirm(financeAccountId: string, how: string, actorId: string): Promise<SchoolPayee> {
    const h = how.trim().replace(/\s+/g, ' ');
    if (h.length < 10 || h.length > 300) throw new SchoolFeeError('invalid_details', 'Say how you confirmed it, e.g. "Called the bursar on the number on the school website"');
    return inTx(this.pool, async (tx) => {
      const fa = await lockSchoolAccount(tx, financeAccountId);
      const payee = await payeeOf(tx, fa.id);
      if (!payee) throw new SchoolFeeError('no_details');
      if (payee.paid) throw new SchoolFeeError('already_paid');
      if (payee.recordedBy === actorId) throw new SchoolFeeError('same_person', 'Someone other than the person who recorded the bank details must confirm them');
      await tx.query('UPDATE school_fee_payee SET confirmed_by = $2, confirmed_at = $3, confirmed_how = $4 WHERE finance_account_id = $1', [fa.id, actorId, this.clock(), h]);
      await recordAudit(tx, { actorId, actorKind: 'person', action: 'school_fee.payee_confirmed', subjectType: 'finance_account', subjectId: fa.reference, details: { how: h, accountLast4: payee.accountNumber.slice(-4) } });
      return (await payeeOf(tx, fa.id))!;
    });
  }

  /** Finance records the bank transfer that paid the school. Posts once; a second call is refused. */
  async recordPayment(financeAccountId: string, transferReference: string, actorId: string): Promise<SchoolPayee> {
    const ref = transferReference.trim();
    if (!/^[A-Za-z0-9/_-]{4,60}$/.test(ref)) throw new SchoolFeeError('invalid_details', 'Transfer reference: 4 to 60 letters, digits, / _ or -');
    return inTx(this.pool, async (tx) => {
      const fa = await lockSchoolAccount(tx, financeAccountId);
      const payee = await payeeOf(tx, fa.id);
      if (!payee) throw new SchoolFeeError('no_details');
      if (payee.paid) throw new SchoolFeeError('already_paid', `Paid on ${payee.paid.at.slice(0, 10)}, reference ${payee.paid.transferReference}`);
      if (['applied', 'approved', 'contracted', 'deposit_paid', 'declined', 'withdrawn'].includes(fa.status)) {
        throw new SchoolFeeError('not_handed_over', 'Pay the school only after the account is handed over');
      }
      if (!payee.confirmed) throw new SchoolFeeError('not_confirmed', "Confirm the school's bank account with the school before paying");
      if (payee.recordedBy === actorId) throw new SchoolFeeError('same_person', 'Someone other than the person who recorded the bank details must record the payment');
      const dup = await tx.query('SELECT 1 FROM school_fee_payee WHERE transfer_reference = $1', [ref]);
      if (dup.rowCount) throw new SchoolFeeError('duplicate_reference', 'This transfer reference is already recorded');
      const terms = (await tx.query<{ terms: { assetPriceKobo: string } }>('SELECT terms FROM term_snapshot WHERE id = $1', [fa.current_snapshot_id])).rows[0]!.terms;
      const amount = kobo(BigInt(terms.assetPriceKobo));
      const { entryId } = await postEntryInTx(tx, {
        idempotencyKey: `school-fee-paid:${fa.reference}`,
        source: 'admin',
        actorId,
        occurredAt: this.clock(),
        description: `School fees for ${fa.reference} paid to ${payee.schoolName} (transfer ${ref})`,
        lines: [
          { account: schoolPayable(fa.reference), side: 'debit', amount },
          { account: DISBURSEMENT_CLEARING, side: 'credit', amount },
        ],
      });
      await tx.query(`UPDATE school_fee_payee SET paid_at = $2, paid_by = $3, transfer_reference = $4, paid_entry_id = $5 WHERE finance_account_id = $1`, [
        fa.id,
        this.clock(),
        actorId,
        ref,
        entryId,
      ]);
      await recordAudit(tx, { actorId, actorKind: 'person', action: 'school_fee.paid', subjectType: 'finance_account', subjectId: fa.reference, details: { transferReference: ref, entryId } });
      return (await payeeOf(tx, fa.id))!;
    });
  }
}

/** Used by handover and the contract: the school details for an account, if any. */
export async function payeeOf(q: Queryable | PoolLike, financeAccountId: string): Promise<SchoolPayee | null> {
  const { rows } = await q.query<{
    school_name: string;
    student_name: string;
    term_label: string;
    bank_name: string;
    account_number: string;
    account_name: string;
    recorded_by: string;
    recorded_at: Date;
    paid_at: Date | null;
    paid_by: string | null;
    transfer_reference: string | null;
    confirmed_by: string | null;
    confirmed_at: Date | null;
    confirmed_how: string | null;
  }>('SELECT * FROM school_fee_payee WHERE finance_account_id = $1', [financeAccountId]);
  const r = rows[0];
  if (!r) return null;
  return {
    schoolName: r.school_name,
    studentName: r.student_name,
    termLabel: r.term_label,
    bankName: r.bank_name,
    accountNumber: r.account_number,
    accountName: r.account_name,
    recordedBy: r.recorded_by,
    recordedAt: r.recorded_at.toISOString(),
    paid: r.paid_at ? { at: r.paid_at.toISOString(), by: r.paid_by!, transferReference: r.transfer_reference! } : null,
    confirmed: r.confirmed_at ? { at: r.confirmed_at.toISOString(), by: r.confirmed_by!, how: r.confirmed_how! } : null,
  };
}

async function lockSchoolAccount(tx: Queryable, id: string): Promise<AccountRow> {
  const { rows } = await tx.query<AccountRow>('SELECT id, reference, status, product_code, current_snapshot_id FROM finance_account WHERE id = $1 FOR UPDATE', [id]);
  const fa = rows[0];
  if (!fa) throw new SchoolFeeError('not_found');
  if (fa.product_code !== 'school_fee_financing') throw new SchoolFeeError('wrong_product', 'Only school fee accounts have school details');
  return fa;
}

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
