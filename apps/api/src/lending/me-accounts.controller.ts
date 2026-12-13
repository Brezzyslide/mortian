import { Body, ConflictException, Controller, ForbiddenException, Get, HttpCode, Inject, NotFoundException, Param, Post } from '@nestjs/common';
import { z } from 'zod';
import pg from 'pg';
import { PRODUCT_INFO } from '@project/domain';
import { ApplicationService, BvnService, CollectionsError, CollectionsService, IdentityCheckService, LendingService, type RepaymentAccountState } from '@project/finance';
import type { AccessClaims } from '@project/identity';
import { Auth, Public } from '../auth/decorators.js';
import { parseBody } from '../http.js';
import { APP_CONFIG, type AppConfig } from '../config.js';
import { APPLICATIONS, PG_POOL } from '../infra.module.js';

const ApplyBody = z.object({
  productCode: z.enum([
    'motorcycle_ride_to_own',
    'phone_financing',
    'school_fee_financing',
    'business_equipment_finance',
    'purchase_and_deliver',
  ]),
  /** The applicant-details version they checked ("still correct?"), then the form. Validated by ApplicationService. */
  profileVersion: z.number().int().optional(),
  details: z.unknown().optional(),
  guarantors: z.unknown().optional(),
  declarations: z.unknown().optional(),
});

const ProfileBody = z.object({
  fullName: z
    .string()
    .trim()
    .min(3)
    .max(120)
    .regex(/^[\p{L}\p{M}][\p{L}\p{M}' .-]*$/u, 'letters, spaces, apostrophes, dots and hyphens only')
    .refine((n) => n.includes(' '), 'first and last name'),
});

/** Statuses after which the name on record is on a contract and can only be changed by staff. */
const NAME_LOCKED = `status NOT IN ('applied', 'declined', 'withdrawn')`;

/**
 * Public: what is open right now, for the signed-out landing page. Names and one-line summaries
 * only; nothing about any person. Rate-limited by the WAF like every route.
 */
@Controller()
export class PublicProductsController {
  constructor(@Inject(PG_POOL) private readonly pool: pg.Pool) {}

  @Public()
  @Get('products')
  async products() {
    const { rows } = await this.pool.query<{ product_code: string }>(`SELECT product_code FROM product_setting WHERE live ORDER BY product_code`);
    const live = rows.map((r) => r.product_code);
    const codes = Object.keys(PRODUCT_INFO) as (keyof typeof PRODUCT_INFO)[];
    return {
      products: codes.filter((c) => live.includes(c)).map((c) => ({ productCode: c, ...PRODUCT_INFO[c] })),
      deliveries: live.includes('dispatch'),
      // Everything built but not open yet, so the landing page can say what is coming.
      comingSoon: codes.filter((c) => !live.includes(c)).map((c) => ({ productCode: c, ...PRODUCT_INFO[c] })),
    };
  }
}

/** The borrower's own view. A person only ever sees accounts they hold. */
@Controller('me')
export class MeAccountsController {
  constructor(
    @Inject(LendingService) private readonly lending: LendingService,
    @Inject(CollectionsService) private readonly collections: CollectionsService,
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    @Inject(BvnService) private readonly bvn: BvnService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(IdentityCheckService) private readonly identity: IdentityCheckService,
    @Inject(APPLICATIONS) private readonly apps: ApplicationService,
  ) {}

  /** Products a customer can apply for right now. */
  @Get('products')
  async products(@Auth() auth: AccessClaims) {
    if (auth.kind !== 'customer') throw new ForbiddenException();
    const { rows } = await this.pool.query<{ product_code: keyof typeof PRODUCT_INFO }>(
      `SELECT product_code FROM product_setting WHERE live AND product_code <> 'dispatch' ORDER BY product_code`,
    );
    return { products: rows.filter((r) => r.product_code in PRODUCT_INFO).map((r) => ({ productCode: r.product_code, ...PRODUCT_INFO[r.product_code] })) };
  }

  /**
   * Sets the customer's full name. Allowed until an application is approved: from then on the
   * name is on terms and contracts, so a change goes through staff.
   */
  @Post('profile')
  @HttpCode(200)
  async profile(@Body() body: unknown, @Auth() auth: AccessClaims) {
    if (auth.kind !== 'customer') throw new ForbiddenException();
    const { fullName } = parseBody(ProfileBody, body);
    const name = fullName.replace(/\s+/g, ' ');
    // Name change and its audit record in one statement: both happen or neither does.
    const r = await this.pool.query(
      `WITH u AS (
         UPDATE person SET full_name = $2
          WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM finance_account WHERE person_id = $1 AND ${NAME_LOCKED})
         RETURNING id)
       INSERT INTO audit_event (actor_id, actor_kind, action, subject_type, subject_id)
       SELECT id, 'person', 'customer.name_set', 'person', id::text FROM u`,
      [auth.sub, name],
    );
    if (r.rowCount === 0) throw new ConflictException({ error: 'name_locked', message: 'Your name is on an approved agreement. Contact us to change it.' });
    return { fullName: name };
  }

  @Post('applications')
  @HttpCode(201)
  async apply(@Body() body: unknown, @Auth() auth: AccessClaims) {
    if (auth.kind !== 'customer') throw new ForbiddenException();
    const b = parseBody(ApplyBody, body);
    const { productCode } = b;
    const live = await this.pool.query<{ live: boolean }>('SELECT live FROM product_setting WHERE product_code = $1', [
      productCode,
    ]);
    if (!live.rows[0]?.live) throw new ForbiddenException({ error: 'product_not_live' });

    const person = await this.pool.query<{ full_name: string | null }>('SELECT full_name FROM person WHERE id = $1', [auth.sub]);
    const fullName = person.rows[0]?.full_name;
    if (!fullName) throw new ConflictException({ error: 'profile_incomplete', message: 'Add your full name before applying.' });
    if ((this.config.REQUIRE_BVN || this.collections.needsBvn) && !(await this.bvn.summary(auth.sub))) {
      throw new ConflictException({ error: 'bvn_required', message: 'Add your BVN and bank account before applying.' });
    }
    await this.identity.assertCanApply(auth.sub);
    // The whole form is checked before anything is created. Development and test may still apply
    // with one tap when REQUIRE_APPLICATION is off and no form is sent.
    const prepared =
      this.config.REQUIRE_APPLICATION || b.details !== undefined
        ? await this.apps.prepare(auth.sub, productCode, { profileVersion: b.profileVersion, details: b.details, guarantors: b.guarantors, declarations: b.declarations })
        : null;
    // One open application per product; a person-level advisory lock closes the double-tap race.
    const client = await this.pool.connect();
    let fa: { id: string; reference: string };
    try {
      await client.query('BEGIN');
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('apply:' || $1))`, [auth.sub]);
      const open = await client.query(`SELECT reference FROM finance_account WHERE person_id = $1 AND product_code = $2 AND status = 'applied'`, [
        auth.sub,
        productCode,
      ]);
      if (open.rows[0]) {
        await client.query('ROLLBACK');
        throw new ConflictException({ error: 'application_open', reference: open.rows[0].reference });
      }
      fa = await this.collections.openAccount(auth.sub, productCode, client);
      if (prepared) await this.apps.submit(client, auth.sub, fa.id, fa.reference, prepared);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
    // The application stands even if the provider is slow or down: the account view asks again.
    const st = await this.collections.openRepaymentAccount(fa.id, fullName).catch((): RepaymentAccountState => ({ status: 'none' }));
    return { reference: fa.reference, status: 'applied', ...repaymentView(st) };
  }

  /** Withdraws an application that has not been approved yet. */
  @Post('applications/:reference/withdraw')
  @HttpCode(200)
  async withdraw(@Param('reference') reference: string, @Auth() auth: AccessClaims) {
    if (auth.kind !== 'customer') throw new ForbiddenException();
    const r = await this.pool.query(
      `WITH u AS (
         UPDATE finance_account SET status = 'withdrawn'
          WHERE reference = $1 AND person_id = $2 AND status = 'applied'
         RETURNING reference, person_id)
       INSERT INTO audit_event (actor_id, actor_kind, action, subject_type, subject_id)
       SELECT person_id, 'person', 'application.withdrawn', 'finance_account', reference FROM u`,
      [reference, auth.sub],
    );
    if (r.rowCount === 0) {
      const exists = await this.pool.query('SELECT 1 FROM finance_account WHERE reference = $1 AND person_id = $2', [reference, auth.sub]);
      if (!exists.rows[0]) throw new NotFoundException();
      throw new ConflictException({ error: 'not_withdrawable', message: 'This application has already been approved. Contact us to cancel it.' });
    }
    return { reference, status: 'withdrawn' };
  }

  @Get('accounts')
  async accounts(@Auth() auth: AccessClaims) {
    const { rows } = await this.pool.query<{ id: string; reference: string; product_code: string; status: string }>(
      'SELECT id, reference, product_code, status FROM finance_account WHERE person_id = $1 ORDER BY created_at DESC',
      [auth.sub],
    );
    const items = [];
    for (const r of rows) {
      const s = await this.lending.statement(r.id);
      items.push({
        reference: r.reference,
        productCode: r.product_code,
        productName: PRODUCT_INFO[r.product_code as keyof typeof PRODUCT_INFO]?.name ?? r.product_code,
        status: r.status,
        outstanding: s.leftToPay,
        missed: s.missed,
        next: s.next,
        paidOffPercent: s.paidOffPercent,
      });
    }
    return { accounts: items };
  }

  /** Full statement: what is owed, what was missed and by how much, every instalment. */
  @Get('accounts/:reference')
  async account(@Param('reference') reference: string, @Auth() auth: AccessClaims) {
    const { rows } = await this.pool.query<{ id: string; product_code: string }>(
      'SELECT id, product_code FROM finance_account WHERE reference = $1 AND person_id = $2',
      [reference, auth.sub],
    );
    // Same 404 whether the account does not exist or belongs to someone else.
    if (!rows[0]) throw new NotFoundException();
    const statement = await this.lending.statement(rows[0].id);
    const repayment = await this.repaymentState(rows[0].id, statement.status);
    // The unit they hold (or held): enough to recognise it, nothing internal like cost or location.
    const asset = await this.pool.query<{ kind: string; make: string; model: string; year: number | null; identifier: string; id_kind: string; plate_number: string | null }>(
      `SELECT kind, make, model, year, identifier, id_kind, plate_number FROM asset WHERE finance_account_id = $1`,
      [rows[0].id],
    );
    const a = asset.rows[0];
    // School fees: which school, pupil and term, and when we paid it. Not the school's bank details.
    const school = await this.pool.query<{ school_name: string; student_name: string; term_label: string; paid_at: Date | null }>(
      'SELECT school_name, student_name, term_label, paid_at FROM school_fee_payee WHERE finance_account_id = $1',
      [rows[0].id],
    );
    const sc = school.rows[0];
    return {
      ...statement,
      productCode: rows[0].product_code,
      school: sc ? { schoolName: sc.school_name, studentName: sc.student_name, termLabel: sc.term_label, paidOn: sc.paid_at ? sc.paid_at.toISOString().slice(0, 10) : null } : null,
      ...repaymentView(repayment),
      asset: a ? { kind: a.kind, description: [a.make, a.model, a.year].filter(Boolean).join(' '), idKind: a.id_kind, identifier: a.identifier, plateNumber: a.plate_number } : null,
    };
  }

  /** Where the repayment account stands; opens or re-checks it on the way when it is not ready. */
  private async repaymentState(financeAccountId: string, status: string): Promise<RepaymentAccountState> {
    const st = await this.collections.repaymentAccount(financeAccountId);
    if (FINISHED.has(status)) return st;
    try {
      if (st.status === 'none') return await this.collections.openRepaymentAccount(financeAccountId);
      if (st.status === 'setting_up') return await this.collections.refreshRepaymentAccount(financeAccountId);
    } catch (e) {
      if (e instanceof CollectionsError && e.code === 'bvn_required') return { status: 'failed', reason: 'Add your BVN and bank account in Profile, then try again.' };
      // Provider down: show it as still being set up; the next view asks again.
    }
    return st.status === 'none' ? { status: 'setting_up' } : st;
  }

  /** After the provider refused (wrong BVN, account not linked to it), once the details are fixed. */
  @Post('accounts/:reference/repayment-account/retry')
  @HttpCode(200)
  async retryRepaymentAccount(@Param('reference') reference: string, @Auth() auth: AccessClaims) {
    if (auth.kind !== 'customer') throw new ForbiddenException();
    const { rows } = await this.pool.query<{ id: string }>('SELECT id FROM finance_account WHERE reference = $1 AND person_id = $2', [reference, auth.sub]);
    if (!rows[0]) throw new NotFoundException();
    try {
      return repaymentView(await this.collections.retryRepaymentAccount(rows[0].id));
    } catch (e) {
      if (e instanceof CollectionsError) throw new ConflictException({ error: e.code, message: e.message });
      throw e;
    }
  }
}

const FINISHED = new Set(['declined', 'withdrawn', 'settled', 'title_transferred', 'closed_recovered', 'written_off']);

/** What the customer sees: the number once open, otherwise where it stands (and why, if it failed). */
function repaymentView(st: RepaymentAccountState) {
  return {
    repaymentAccount: st.status === 'active' ? { accountNumber: st.account.accountNumber, bankName: st.account.bankName } : null,
    repaymentAccountStatus: st.status === 'none' ? 'setting_up' : st.status,
    repaymentAccountProblem: st.status === 'failed' ? st.reason : null,
  };
}
