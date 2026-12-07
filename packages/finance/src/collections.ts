import type { Collections, Messaging, VirtualAccount } from '@project/adapters';
import type { BvnDetails } from './bvn.js';
import { formatNaira, kobo, type Kobo } from '@project/domain';
import { recordAudit, type PoolLike, type Queryable } from '@project/identity';
import { accountBalance, postEntry, type EntryDraft } from '@project/ledger';

export type FinanceProductCode =
  | 'motorcycle_ride_to_own'
  | 'phone_financing'
  | 'school_fee_financing'
  | 'business_equipment_finance'
  | 'purchase_and_deliver';

/** Statuses in which an incoming payment is expected. Anything else is posted but flagged for review. */
const ACCEPTS_PAYMENTS = new Set([
  'approved',
  'contracted',
  'deposit_paid',
  'active',
  'in_arrears',
  'repossession_review',
  'repossessed',
]);

export const UNMATCHED_SUSPENSE = 'fin:suspense:unmatched';
export const suspenseAccount = (financeAccountRef: string) => `fin:suspense:${financeAccountRef}`;
export const clearingAccount = (provider: string) => `fin:clearing:${provider}`;

export type IngestResult =
  | { outcome: 'ignored' }
  | {
      outcome: 'posted';
      eventId: string;
      entryId: string;
      financeAccountId: string;
      financeAccountReference: string;
      problem: string | null;
    }
  | { outcome: 'unmatched'; eventId: string; entryId: string }
  | { outcome: 'duplicate'; eventId: string }
  | { outcome: 'conflict'; eventId: string };

export interface PaymentProblem {
  readonly eventId: string;
  readonly provider: string;
  readonly providerReference: string;
  readonly accountNumber: string;
  readonly amount: Kobo;
  readonly paidAt: Date;
  readonly problem: string;
  readonly financeAccountReference: string | null;
}

/** Where a loan's repayment account stands, as the customer and staff see it. */
export type RepaymentAccountState =
  | { readonly status: 'active'; readonly account: VirtualAccount }
  | { readonly status: 'setting_up' }
  | { readonly status: 'failed'; readonly reason: string }
  | { readonly status: 'none' };

export class CollectionsError extends Error {
  constructor(
    readonly code: 'bvn_required' | 'not_found' | 'not_failed',
    message?: string,
  ) {
    super(message ?? code);
    this.name = 'CollectionsError';
  }
}

/** How long to leave a pending account before asking the provider again on a page view. */
const RECHECK_AFTER_MS = 2 * 60 * 1000;

export class CollectionsService {
  constructor(
    private readonly pool: PoolLike,
    private readonly collections: Collections,
    /** Optional: tells the customer by push that their payment arrived. Best effort. */
    private readonly messaging?: Messaging,
    private readonly bvn: { reveal(personId: string): Promise<BvnDetails | null> } | null = null,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /** True when the provider will not open a repayment account without the customer's BVN. */
  get needsBvn(): boolean {
    return this.collections.needsBvn;
  }

  private get provider(): string {
    return this.collections.info.provider;
  }

  /** Opens a finance account; pass a client to do it inside the caller's transaction. */
  async openAccount(
    personId: string,
    productCode: FinanceProductCode,
    db: Queryable = this.pool,
  ): Promise<{ id: string; reference: string }> {
    const { rows } = await db.query<{ id: string; reference: string }>(
      `INSERT INTO finance_account (person_id, product_code) VALUES ($1, $2) RETURNING id, reference`,
      [personId, productCode],
    );
    return rows[0]!;
  }

  /** For providers that open accounts at once (the sandbox, tests). Throws if the account is not open yet. */
  async provisionVirtualAccount(financeAccountId: string, customerName: string): Promise<VirtualAccount> {
    const st = await this.openRepaymentAccount(financeAccountId, customerName);
    if (st.status !== 'active') throw new Error(`repayment account is ${st.status}`);
    return st.account;
  }

  /** Where the loan's repayment account stands, without asking the provider. */
  async repaymentAccount(financeAccountId: string): Promise<RepaymentAccountState> {
    const va = (await this.pool.query<{ account_number: string; bank_name: string; provider_reference: string }>(
      'SELECT account_number, bank_name, provider_reference FROM virtual_account WHERE finance_account_id = $1',
      [financeAccountId],
    )).rows[0];
    if (va) return { status: 'active', account: { accountNumber: va.account_number, bankName: va.bank_name, providerReference: va.provider_reference } };
    const req = (await this.pool.query<{ status: string; failure_reason: string | null }>('SELECT status, failure_reason FROM repayment_account_request WHERE finance_account_id = $1', [financeAccountId])).rows[0];
    if (!req) return { status: 'none' };
    if (req.status === 'failed') return { status: 'failed', reason: req.failure_reason ?? 'The account could not be opened' };
    return { status: 'setting_up' };
  }

  /**
   * Opens the loan's repayment account, or reports where it stands. Safe to call twice and
   * concurrently: a lock per finance account makes the provider see one request.
   */
  async openRepaymentAccount(financeAccountId: string, fallbackName = 'Customer'): Promise<RepaymentAccountState> {
    const now = await this.repaymentAccount(financeAccountId);
    if (now.status !== 'none') return now;
    return this.withAccountLock(financeAccountId, async (tx) => {
      const again = await this.repaymentAccount(financeAccountId);
      if (again.status !== 'none') return again;
      return this.askProvider(tx, financeAccountId, fallbackName, false);
    });
  }

  /** After a failure (wrong BVN, account not linked to it): try again with the customer's current details. */
  async retryRepaymentAccount(financeAccountId: string): Promise<RepaymentAccountState> {
    return this.withAccountLock(financeAccountId, async (tx) => {
      const st = await this.repaymentAccount(financeAccountId);
      if (st.status !== 'failed') throw new CollectionsError('not_failed', 'Only an account that failed to open can be retried');
      return this.askProvider(tx, financeAccountId, 'Customer', true);
    });
  }

  /** A pending account: asks the provider (at most every two minutes per account). */
  async refreshRepaymentAccount(financeAccountId: string, force = false): Promise<RepaymentAccountState> {
    const req = (await this.pool.query<{ provider_reference: string; status: string; updated_at: Date }>(
      'SELECT provider_reference, status, updated_at FROM repayment_account_request WHERE finance_account_id = $1',
      [financeAccountId],
    )).rows[0];
    if (!req || req.status !== 'pending') return this.repaymentAccount(financeAccountId);
    if (!force && this.clock().getTime() - req.updated_at.getTime() < RECHECK_AFTER_MS) return { status: 'setting_up' };
    const check = await this.collections.checkVirtualAccount(req.provider_reference);
    return this.settleRequest(financeAccountId, check.status === 'pending' ? null : check);
  }

  /** Provider webhook about opening accounts (identity failed, account assigned). */
  async accountWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): Promise<{ outcome: 'ignored' | 'unknown' | 'updated'; status?: RepaymentAccountState['status'] }> {
    const ev = this.collections.parseAccountWebhook(rawBody, headers);
    if (!ev) return { outcome: 'ignored' };
    const req = (await this.pool.query<{ finance_account_id: string }>(
      'SELECT finance_account_id FROM repayment_account_request WHERE provider = $1 AND provider_reference = $2',
      [this.provider, ev.providerReference],
    )).rows[0];
    if (!req) return { outcome: 'unknown' };
    const st =
      ev.outcome.status === 'failed'
        ? await this.settleRequest(req.finance_account_id, ev.outcome)
        : await this.refreshRepaymentAccount(req.finance_account_id, true);
    return { outcome: 'updated', status: st.status };
  }

  private async askProvider(tx: Queryable, financeAccountId: string, fallbackName: string, retry: boolean): Promise<RepaymentAccountState> {
    const fa = (await tx.query<{ reference: string; person_id: string; full_name: string | null; phone: string | null }>(
      'SELECT f.reference, f.person_id, p.full_name, p.phone FROM finance_account f JOIN person p ON p.id = f.person_id WHERE f.id = $1',
      [financeAccountId],
    )).rows[0];
    if (!fa) throw new CollectionsError('not_found');
    const bvn = this.collections.needsBvn ? ((await this.bvn?.reveal(fa.person_id)) ?? null) : null;
    if (this.collections.needsBvn && !bvn) throw new CollectionsError('bvn_required', 'Add your BVN before we can open your repayment account');
    const r = await this.collections.createVirtualAccount(fa.reference, { fullName: fa.full_name ?? fallbackName, phone: fa.phone, bvn });
    const now = this.clock();
    const providerReference = r.status === 'active' ? r.account.providerReference : r.providerReference;
    await tx.query(
      `INSERT INTO repayment_account_request (finance_account_id, provider, provider_reference, status, failure_reason, created_at, updated_at)
       VALUES ($1, $2, $3, $4, NULL, $5, $5)
       ON CONFLICT (finance_account_id) DO UPDATE SET provider = EXCLUDED.provider, provider_reference = EXCLUDED.provider_reference,
         status = EXCLUDED.status, failure_reason = NULL, updated_at = EXCLUDED.updated_at`,
      [financeAccountId, this.provider, providerReference, r.status === 'active' ? 'active' : 'pending', now],
    );
    if (r.status === 'active') await this.insertAccount(tx, financeAccountId, r.account);
    await recordAudit(tx, {
      actorId: null,
      actorKind: 'system',
      action: retry ? 'collections.repayment_account_retried' : 'collections.repayment_account_requested',
      subjectType: 'finance_account',
      subjectId: fa.reference,
      details: { provider: this.provider, status: r.status },
    });
    return r.status === 'active' ? { status: 'active', account: r.account } : { status: 'setting_up' };
  }

  /** Records the provider's answer for a pending account. null means still pending (touch only). */
  private async settleRequest(financeAccountId: string, outcome: { status: 'active'; account: VirtualAccount } | { status: 'failed'; reason: string } | null): Promise<RepaymentAccountState> {
    return this.withAccountLock(financeAccountId, async (tx) => {
      const req = (await tx.query<{ status: string }>('SELECT status FROM repayment_account_request WHERE finance_account_id = $1 FOR UPDATE', [financeAccountId])).rows[0];
      if (!req || req.status !== 'pending') return this.repaymentAccount(financeAccountId);
      const now = this.clock();
      if (!outcome) {
        await tx.query('UPDATE repayment_account_request SET updated_at = $2 WHERE finance_account_id = $1', [financeAccountId, now]);
        return { status: 'setting_up' };
      }
      if (outcome.status === 'failed') {
        await tx.query(`UPDATE repayment_account_request SET status = 'failed', failure_reason = $2, updated_at = $3 WHERE finance_account_id = $1`, [financeAccountId, outcome.reason, now]);
        return { status: 'failed', reason: outcome.reason };
      }
      await this.insertAccount(tx, financeAccountId, outcome.account);
      await tx.query(`UPDATE repayment_account_request SET status = 'active', updated_at = $2 WHERE finance_account_id = $1`, [financeAccountId, now]);
      return { status: 'active', account: outcome.account };
    });
  }

  private async insertAccount(tx: Queryable, financeAccountId: string, va: VirtualAccount) {
    await tx.query(
      `INSERT INTO virtual_account (account_number, bank_name, provider, provider_reference, finance_account_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [va.accountNumber, va.bankName, this.provider, va.providerReference, financeAccountId],
    );
  }

  private async withAccountLock<T>(financeAccountId: string, fn: (tx: Queryable) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT pg_advisory_xact_lock(hashtext('repayment-account:' || $1))`, [financeAccountId]);
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }

  /**
   * Handles one provider webhook end to end. Safe under redelivery and concurrent delivery:
   * the payment_event row and the ledger idempotency key both make it exactly-once,
   * and a crash between posting and marking the event is recovered on the next delivery.
   * Throws the adapter's signature/payload errors unchanged.
   */
  async ingestWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): Promise<IngestResult> {
    const p = this.collections.parseWebhook(rawBody, headers);
    if (!p) return { outcome: 'ignored' };

    const inserted = await this.pool.query<{ id: string }>(
      `INSERT INTO payment_event (provider, provider_reference, account_number, amount, paid_at, payload)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (provider, provider_reference) DO NOTHING
       RETURNING id`,
      [this.provider, p.providerReference, p.virtualAccountNumber, p.amount.toString(), p.paidAt, JSON.stringify(p.raw)],
    );

    let eventId: string;
    if (inserted.rows[0]) {
      eventId = inserted.rows[0].id;
    } else {
      const { rows } = await this.pool.query<{
        id: string;
        status: string;
        account_number: string;
        amount: string;
        problem: string | null;
      }>(
        `SELECT id, status, account_number, amount::text, problem
           FROM payment_event WHERE provider = $1 AND provider_reference = $2`,
        [this.provider, p.providerReference],
      );
      const prev = rows[0]!;
      eventId = prev.id;
      if (prev.account_number !== p.virtualAccountNumber || BigInt(prev.amount) !== p.amount) {
        // Same provider reference, different money: never overwrite. A person must look at it.
        if (prev.problem !== 'conflicting_redelivery') {
          await this.pool.query(`UPDATE payment_event SET problem = 'conflicting_redelivery' WHERE id = $1`, [eventId]);
          await recordAudit(this.pool, {
            actorKind: 'system',
            action: 'payments.webhook.conflicting_redelivery',
            subjectType: 'payment_event',
            subjectId: eventId,
            details: { provider: this.provider, reference: p.providerReference },
          });
        }
        return { outcome: 'conflict', eventId };
      }
      if (prev.status !== 'received') return { outcome: 'duplicate', eventId };
      // status 'received': a previous delivery stopped part-way. Continue; posting below is idempotent.
    }

    const match = await this.pool.query<{ id: string; reference: string; status: string }>(
      `SELECT f.id, f.reference, f.status
         FROM virtual_account v JOIN finance_account f ON f.id = v.finance_account_id
        WHERE v.account_number = $1 AND v.provider = $2`,
      [p.virtualAccountNumber, this.provider],
    );
    const fa = match.rows[0];

    const entry: EntryDraft = {
      idempotencyKey: `collections:${this.provider}:${p.providerReference}`,
      source: 'webhook',
      actorId: `provider:${this.provider}`,
      occurredAt: p.paidAt,
      description: fa
        ? `Payment received for ${fa.reference} (ref ${p.providerReference})`
        : `Unmatched payment to ${p.virtualAccountNumber} (ref ${p.providerReference})`,
      lines: [
        { account: clearingAccount(this.provider), side: 'debit', amount: p.amount },
        { account: fa ? suspenseAccount(fa.reference) : UNMATCHED_SUSPENSE, side: 'credit', amount: p.amount },
      ],
    };
    const { entryId } = await postEntry(this.pool, entry);

    if (!fa) {
      await this.pool.query(
        `UPDATE payment_event SET status = 'unmatched', ledger_entry_id = $2, problem = 'unknown_account_number'
          WHERE id = $1`,
        [eventId, entryId],
      );
      return { outcome: 'unmatched', eventId, entryId };
    }

    const problem = ACCEPTS_PAYMENTS.has(fa.status) ? null : `account_status_${fa.status}`;
    await this.pool.query(
      `UPDATE payment_event SET status = 'posted', ledger_entry_id = $2, finance_account_id = $3, problem = $4
        WHERE id = $1`,
      [eventId, entryId, fa.id, problem],
    );
    if (!problem && this.messaging) {
      const owner = (await this.pool.query<{ person_id: string }>('SELECT person_id FROM finance_account WHERE id = $1', [fa.id])).rows[0];
      if (owner) {
        void this.messaging
          .send('push', owner.person_id, 'push_payment_received', { amount: formatNaira(p.amount), reference: fa.reference })
          .catch(() => undefined);
      }
    }
    return { outcome: 'posted', eventId, entryId, financeAccountId: fa.id, financeAccountReference: fa.reference, problem };
  }

  /** The exceptions queue: payments a person must review. Oldest first. */
  async openProblems(limit = 100): Promise<PaymentProblem[]> {
    const { rows } = await this.pool.query<{
      id: string;
      provider: string;
      provider_reference: string;
      account_number: string;
      amount: string;
      paid_at: Date;
      problem: string;
      reference: string | null;
    }>(
      `SELECT e.id, e.provider, e.provider_reference, e.account_number, e.amount::text, e.paid_at, e.problem, f.reference
         FROM payment_event e LEFT JOIN finance_account f ON f.id = e.finance_account_id
        WHERE e.problem IS NOT NULL AND e.resolved_at IS NULL
        ORDER BY e.received_at LIMIT $1`,
      [limit],
    );
    return rows.map((r) => ({
      eventId: r.id,
      provider: r.provider,
      providerReference: r.provider_reference,
      accountNumber: r.account_number,
      amount: kobo(BigInt(r.amount)),
      paidAt: r.paid_at,
      problem: r.problem,
      financeAccountReference: r.reference,
    }));
  }

  /**
   * Moves an unmatched payment to the right finance account and closes the exception.
   * Posts a ledger transfer between suspense accounts; never edits the original entry.
   */
  async assignUnmatched(eventId: string, financeAccountReference: string, staffId: string, note: string): Promise<string> {
    const { rows } = await this.pool.query<{ status: string; amount: string; resolved_at: Date | null; provider_reference: string }>(
      'SELECT status, amount::text, resolved_at, provider_reference FROM payment_event WHERE id = $1',
      [eventId],
    );
    const e = rows[0];
    if (!e || e.status !== 'unmatched' || e.resolved_at) throw new Error('Not an open unmatched payment');
    const fa = await this.pool.query<{ id: string }>('SELECT id FROM finance_account WHERE reference = $1', [
      financeAccountReference,
    ]);
    if (!fa.rows[0]) throw new Error(`Unknown finance account ${financeAccountReference}`);
    const amount = kobo(BigInt(e.amount));

    const { entryId } = await postEntry(this.pool, {
      idempotencyKey: `collections:assign:${eventId}`,
      source: 'admin',
      actorId: staffId,
      occurredAt: new Date(),
      description: `Assign unmatched payment ${e.provider_reference} to ${financeAccountReference}: ${note}`,
      lines: [
        { account: UNMATCHED_SUSPENSE, side: 'debit', amount },
        { account: suspenseAccount(financeAccountReference), side: 'credit', amount },
      ],
    });
    await this.pool.query(
      `UPDATE payment_event SET resolved_at = now(), resolved_by = $2 WHERE id = $1 AND resolved_at IS NULL`,
      [eventId, staffId],
    );
    await recordAudit(this.pool, {
      actorId: staffId,
      actorKind: 'person',
      action: 'payments.unmatched.assigned',
      subjectType: 'payment_event',
      subjectId: eventId,
      details: { financeAccountReference, entryId, note },
    });
    return entryId;
  }

  /** Closes a reviewed exception that needs no money movement (e.g. accepted late payment). */
  async resolveProblem(eventId: string, staffId: string, note: string): Promise<void> {
    const r = await this.pool.query(
      `UPDATE payment_event SET resolved_at = now(), resolved_by = $2
        WHERE id = $1 AND problem IS NOT NULL AND resolved_at IS NULL AND status <> 'unmatched'`,
      [eventId, staffId],
    );
    if (r.rowCount === 0) throw new Error('Not an open, non-unmatched exception');
    await recordAudit(this.pool, {
      actorId: staffId,
      actorKind: 'person',
      action: 'payments.problem.resolved',
      subjectType: 'payment_event',
      subjectId: eventId,
      details: { note },
    });
  }

  async suspenseBalance(financeAccountReference: string): Promise<Kobo> {
    // Suspense is a liability: credits increase it, so flip the sign of the net debit balance.
    return kobo(-(await accountBalance(this.pool, suspenseAccount(financeAccountReference))));
  }
}
