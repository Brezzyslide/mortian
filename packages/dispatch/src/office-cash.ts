import { formatNaira, kobo } from '@project/domain';
import { recordAudit, type PoolLike, type Queryable } from '@project/identity';
import { accountBalance, postEntryInTx } from '@project/ledger';
import { dsp } from './service.js';
import { lagosDay } from './time.js';

/** Office cash paid into the bank, until the bank statement is reconciled. Dispatch book. */
export const OFFICE_DEPOSITS = 'dsp:bank:office_deposits';
/** Approved count differences. */
export const CASH_SHORTAGE = 'dsp:expense:cash_shortage';
export const CASH_OVERAGE = 'dsp:income:cash_overage';

export class OfficeCashError extends Error {
  constructor(
    readonly code: 'invalid_input' | 'more_than_held' | 'slip_used' | 'not_found' | 'already_confirmed' | 'same_person' | 'count_open' | 'not_pending',
    message?: string,
  ) {
    super(message ?? code);
  }
}

export interface OfficeDeposit {
  reference: string;
  amountKobo: string;
  depositSlip: string;
  bankName: string;
  bankedOn: string;
  recordedBy: string;
  recordedByName: string | null;
  createdAt: string;
  confirmedBy: string | null;
  confirmedByName: string | null;
  confirmedAt: string | null;
}

interface Row {
  reference: string;
  amount_kobo: string;
  deposit_slip: string;
  bank_name: string;
  banked_on: string;
  recorded_by: string;
  recorded_by_name: string | null;
  created_at: Date;
  confirmed_by: string | null;
  confirmed_by_name: string | null;
  confirmed_at: Date | null;
}

const SELECT = `SELECT d.reference, d.amount_kobo::text, d.deposit_slip, d.bank_name, to_char(d.banked_on, 'YYYY-MM-DD') AS banked_on,
                       d.recorded_by, r.full_name AS recorded_by_name, d.created_at, d.confirmed_by, c.full_name AS confirmed_by_name, d.confirmed_at
                  FROM office_cash_deposit d JOIN person r ON r.id = d.recorded_by LEFT JOIN person c ON c.id = d.confirmed_by`;

const view = (r: Row): OfficeDeposit => ({
  reference: r.reference,
  amountKobo: r.amount_kobo,
  depositSlip: r.deposit_slip,
  bankName: r.bank_name,
  bankedOn: r.banked_on,
  recordedBy: r.recorded_by,
  recordedByName: r.recorded_by_name,
  createdAt: r.created_at.toISOString(),
  confirmedBy: r.confirmed_by,
  confirmedByName: r.confirmed_by_name,
  confirmedAt: r.confirmed_at?.toISOString() ?? null,
});

/**
 * Banking the cash riders hand in at the office. Finance records each deposit against its slip
 * (never more than is held); a different manager confirms it against the bank statement.
 */
export class OfficeCashService {
  constructor(
    private readonly pool: PoolLike,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /** Cash held now, the cash receipts taken in, and every deposit (unconfirmed first). */
  async summary(limit = 50) {
    const held = await accountBalance(this.pool, dsp.officeCash);
    const receipts = (
      await this.pool.query<{ reference: string; receipt_number: string; amount_kobo: string; paid_at: Date; rider_ref: string; recorded_by_name: string | null }>(
        `SELECT s.reference, s.receipt_number, s.amount_kobo::text, s.paid_at, r.reference AS rider_ref, p.full_name AS recorded_by_name
           FROM rider_settlement s JOIN rider r ON r.person_id = s.person_id JOIN person p ON p.id = s.created_by
          WHERE s.method = 'office_cash' ORDER BY s.paid_at DESC LIMIT $1`,
        [limit],
      )
    ).rows.map((r) => ({ reference: r.reference, receiptNumber: r.receipt_number, amountKobo: r.amount_kobo, paidAt: r.paid_at.toISOString(), riderReference: r.rider_ref, recordedByName: r.recorded_by_name }));
    const deposits = (await this.pool.query<Row>(`${SELECT} ORDER BY d.confirmed_at IS NOT NULL, d.created_at DESC LIMIT $1`, [limit])).rows.map(view);
    const unconfirmed = (
      await this.pool.query<{ n: number; total: string }>(`SELECT count(*)::int AS n, coalesce(sum(amount_kobo), 0)::text AS total FROM office_cash_deposit WHERE confirmed_at IS NULL`)
    ).rows[0]!;
    return { heldKobo: held.toString(), unconfirmed: { count: unconfirmed.n, totalKobo: unconfirmed.total }, receipts, deposits };
  }

  /** Finance records cash paid into the bank. Never more than the office holds. */
  async recordDeposit(staffId: string, input: { amountKobo: bigint; depositSlip: string; bankName: string; bankedOn: string }): Promise<OfficeDeposit> {
    const slip = input.depositSlip.trim();
    const bank = input.bankName.trim().replace(/\s+/g, ' ');
    if (input.amountKobo <= 0n) throw new OfficeCashError('invalid_input', 'Enter an amount above zero');
    if (!/^[A-Za-z0-9/_-]{3,40}$/.test(slip)) throw new OfficeCashError('invalid_input', 'Deposit slip: 3 to 40 letters, digits, / _ or -');
    if (bank.length < 2 || bank.length > 80) throw new OfficeCashError('invalid_input', 'Enter the bank name');
    const today = lagosDay(this.clock());
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.bankedOn) || input.bankedOn > today) throw new OfficeCashError('invalid_input', 'The banking date cannot be in the future');
    if (input.bankedOn < lagosDay(new Date(this.clock().getTime() - 31 * 86_400_000))) {
      throw new OfficeCashError('invalid_input', 'The banking date is more than 31 days ago; ask a manager to investigate instead');
    }
    return inTx(this.pool, async (tx) => {
      // One deposit at a time, so two cannot together take more than is held.
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext('office-cash-deposit'))`);
      const held = await accountBalance(tx, dsp.officeCash);
      if (input.amountKobo > held) throw new OfficeCashError('more_than_held', `The office holds ${formatNaira(kobo(held > 0n ? held : 0n))}`);
      if ((await tx.query('SELECT 1 FROM office_cash_deposit WHERE deposit_slip = $1', [slip])).rowCount) {
        throw new OfficeCashError('slip_used', `Deposit slip ${slip} is already recorded`);
      }
      const { entryId } = await postEntryInTx(tx, {
        idempotencyKey: `office-cash-deposit:${slip}`,
        source: 'admin',
        actorId: staffId,
        occurredAt: this.clock(),
        description: `Office cash banked at ${bank} on ${input.bankedOn}, slip ${slip}`,
        lines: [
          { account: OFFICE_DEPOSITS, side: 'debit', amount: kobo(input.amountKobo) },
          { account: dsp.officeCash, side: 'credit', amount: kobo(input.amountKobo) },
        ],
      });
      const { rows } = await tx.query<{ reference: string }>(
        `INSERT INTO office_cash_deposit (amount_kobo, deposit_slip, bank_name, banked_on, recorded_by, entry_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING reference`,
        [input.amountKobo.toString(), slip, bank, input.bankedOn, staffId, entryId, this.clock()],
      );
      await recordAudit(tx, {
        actorId: staffId,
        actorKind: 'person',
        action: 'dispatch.office_cash_banked',
        subjectType: 'office_cash_deposit',
        subjectId: rows[0]!.reference,
        details: { amountKobo: input.amountKobo.toString(), depositSlip: slip, bankName: bank, bankedOn: input.bankedOn, entryId },
      });
      return view((await tx.query<Row>(`${SELECT} WHERE d.reference = $1`, [rows[0]!.reference])).rows[0]!);
    });
  }

  /** A manager who did not record the deposit confirms it appears on the bank statement. */
  async confirmDeposit(staffId: string, reference: string): Promise<OfficeDeposit> {
    return inTx(this.pool, async (tx) => {
      const d = (await tx.query<{ recorded_by: string; confirmed_at: Date | null }>('SELECT recorded_by, confirmed_at FROM office_cash_deposit WHERE reference = $1 FOR UPDATE', [reference])).rows[0];
      if (!d) throw new OfficeCashError('not_found');
      if (d.confirmed_at) throw new OfficeCashError('already_confirmed');
      if (d.recorded_by === staffId) throw new OfficeCashError('same_person', 'Someone other than the person who recorded the deposit must confirm it');
      await tx.query('UPDATE office_cash_deposit SET confirmed_by = $2, confirmed_at = $3 WHERE reference = $1', [reference, staffId, this.clock()]);
      await recordAudit(tx, { actorId: staffId, actorKind: 'person', action: 'dispatch.office_cash_confirmed', subjectType: 'office_cash_deposit', subjectId: reference });
      return view((await tx.query<Row>(`${SELECT} WHERE d.reference = $1`, [reference])).rows[0]!);
    });
  }
}

export interface CashCount {
  reference: string;
  countedKobo: string;
  bookKobo: string;
  /** counted − book: negative is a shortage, positive an overage. */
  differenceKobo: string;
  reason: string | null;
  status: 'matched' | 'pending' | 'approved' | 'rejected';
  countedBy: string;
  countedByName: string | null;
  createdAt: string;
  decidedBy: string | null;
  decidedByName: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
}

const COUNT_SELECT = `SELECT c.reference, c.counted_kobo::text, c.book_kobo::text, c.reason, c.status, c.counted_by, a.full_name AS counted_by_name, c.created_at,
                             c.decided_by, b.full_name AS decided_by_name, c.decided_at, c.decision_note
                        FROM office_cash_count c JOIN person a ON a.id = c.counted_by LEFT JOIN person b ON b.id = c.decided_by`;

type CountRow = {
  reference: string; counted_kobo: string; book_kobo: string; reason: string | null; status: CashCount['status']; counted_by: string; counted_by_name: string | null;
  created_at: Date; decided_by: string | null; decided_by_name: string | null; decided_at: Date | null; decision_note: string | null;
};

const countView = (r: CountRow): CashCount => ({
  reference: r.reference,
  countedKobo: r.counted_kobo,
  bookKobo: r.book_kobo,
  differenceKobo: (BigInt(r.counted_kobo) - BigInt(r.book_kobo)).toString(),
  reason: r.reason,
  status: r.status,
  countedBy: r.counted_by,
  countedByName: r.counted_by_name,
  createdAt: r.created_at.toISOString(),
  decidedBy: r.decided_by,
  decidedByName: r.decided_by_name,
  decidedAt: r.decided_at?.toISOString() ?? null,
  decisionNote: r.decision_note,
});

/**
 * Counting the office cash against the books. A match closes at once; a difference needs a reason
 * and a manager other than the counter, who approves (posts it) or rejects (asks for a recount).
 */
export class OfficeCashCountService {
  constructor(
    private readonly pool: PoolLike,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async counts(limit = 20): Promise<CashCount[]> {
    return (await this.pool.query<CountRow>(`${COUNT_SELECT} ORDER BY (c.status = 'pending') DESC, c.created_at DESC, c.reference DESC LIMIT $1`, [limit])).rows.map(countView);
  }

  async record(staffId: string, countedKobo: bigint, reason: string | null): Promise<CashCount> {
    if (countedKobo < 0n) throw new OfficeCashError('invalid_input', 'The count cannot be below zero');
    return inTx(this.pool, async (tx) => {
      // Deposits change the balance: count against it with no deposit in flight.
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext('office-cash-deposit'))`);
      const book = await accountBalance(tx, dsp.officeCash);
      const why = reason?.trim() || null;
      if (countedKobo !== book && (!why || why.length < 5)) {
        throw new OfficeCashError('invalid_input', `The books say ${formatNaira(kobo(book > 0n ? book : 0n))}. Say why the count differs.`);
      }
      try {
        const { rows } = await tx.query<{ reference: string }>(
          `INSERT INTO office_cash_count (counted_kobo, book_kobo, reason, status, counted_by, created_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING reference`,
          [countedKobo.toString(), book.toString(), why && why.length >= 5 ? why.slice(0, 500) : null, countedKobo === book ? 'matched' : 'pending', staffId, this.clock()],
        );
        await recordAudit(tx, {
          actorId: staffId,
          actorKind: 'person',
          action: 'dispatch.office_cash_counted',
          subjectType: 'office_cash_count',
          subjectId: rows[0]!.reference,
          details: { countedKobo: countedKobo.toString(), bookKobo: book.toString() },
        });
        return countView((await tx.query<CountRow>(`${COUNT_SELECT} WHERE c.reference = $1`, [rows[0]!.reference])).rows[0]!);
      } catch (e) {
        if ((e as { constraint?: string }).constraint === 'office_cash_count_one_open') throw new OfficeCashError('count_open', 'A count with a difference is waiting for a manager');
        throw e;
      }
    });
  }

  /** A manager who did not count approves (the difference is posted) or rejects (recount). */
  async decide(staffId: string, reference: string, decision: 'approved' | 'rejected', note: string | null): Promise<CashCount> {
    return inTx(this.pool, async (tx) => {
      const c = (await tx.query<{ status: string; counted_by: string; counted_kobo: string; book_kobo: string }>(
        'SELECT status, counted_by, counted_kobo::text, book_kobo::text FROM office_cash_count WHERE reference = $1 FOR UPDATE',
        [reference],
      )).rows[0];
      if (!c) throw new OfficeCashError('not_found');
      if (c.status !== 'pending') throw new OfficeCashError('not_pending', `The count is ${c.status}`);
      if (c.counted_by === staffId) throw new OfficeCashError('same_person', 'Someone other than the person who counted must decide');
      if (decision === 'rejected' && !(note?.trim().length)) throw new OfficeCashError('invalid_input', 'Say why, so the recount can fix it');
      let entryId: string | null = null;
      if (decision === 'approved') {
        const diff = BigInt(c.counted_kobo) - BigInt(c.book_kobo);
        const amount = kobo(diff < 0n ? -diff : diff);
        entryId = (
          await postEntryInTx(tx, {
            idempotencyKey: `office-cash-count:${reference}`,
            source: 'admin',
            actorId: staffId,
            occurredAt: this.clock(),
            description: `Office cash count ${reference}: ${diff < 0n ? 'shortage' : 'overage'} of ${formatNaira(amount)} approved`,
            lines:
              diff < 0n
                ? [
                    { account: CASH_SHORTAGE, side: 'debit', amount },
                    { account: dsp.officeCash, side: 'credit', amount },
                  ]
                : [
                    { account: dsp.officeCash, side: 'debit', amount },
                    { account: CASH_OVERAGE, side: 'credit', amount },
                  ],
          })
        ).entryId;
      }
      await tx.query(`UPDATE office_cash_count SET status = $2, decided_by = $3, decided_at = $4, decision_note = $5, entry_id = $6 WHERE reference = $1`, [
        reference,
        decision,
        staffId,
        this.clock(),
        note?.trim() || null,
        entryId,
      ]);
      await recordAudit(tx, { actorId: staffId, actorKind: 'person', action: `dispatch.office_cash_count_${decision}`, subjectType: 'office_cash_count', subjectId: reference, details: { entryId, note } });
      return countView((await tx.query<CountRow>(`${COUNT_SELECT} WHERE c.reference = $1`, [reference])).rows[0]!);
    });
  }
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
