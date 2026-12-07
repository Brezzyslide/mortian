import { FEE_CODES } from '@project/domain';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { z } from 'zod';
import pg from 'pg';
import { kobo } from '@project/domain';
import {
  LendingError,
  LendingService,
  PLACEHOLDER_TIERS,
  tierApr,
  validateTierConfig,
  NUMERIC_TERMS,
  type FinanceProductCode,
  type TierConfig,
  BvnService,
  CollectionsService,
} from '@project/finance';
import type { AccessClaims } from '@project/identity';
import { Auth, StaffRoles } from '../auth/decorators.js';
import { parseBody } from '../http.js';
import { PG_POOL } from '../infra.module.js';

const PRODUCTS = [
  'motorcycle_ride_to_own',
  'phone_financing',
  'school_fee_financing',
  'business_equipment_finance',
  'purchase_and_deliver',
] as const;
const Product = z.enum(PRODUCTS);
type FinanceProduct = (typeof PRODUCTS)[number];
const KoboString = z.string().regex(/^[1-9]\d{0,17}$/);
const Adjustments = z
  .object(Object.fromEntries(NUMERIC_TERMS.map((k) => [k, z.number().int().optional()])) as Record<string, z.ZodOptional<z.ZodNumber>>)
  .strict();

const ApproveBody = z.object({
  tier: z.string().regex(/^[A-Z]$/),
  assetPriceKobo: KoboString,
  adjustments: Adjustments.optional(),
  reason: z.string().min(5).max(500).optional(),
});
const ActivateBody = z.object({ startDate: z.iso.date().optional() });
const FeeBody = z.object({ code: z.enum(FEE_CODES, { message: 'Choose a fee type from the list' }), amountKobo: KoboString });
const WaiverBody = z.object({ reason: z.string().min(5).max(500) });
const DecideBody = z.object({ decision: z.enum(['approved', 'rejected']), note: z.string().min(2).max(500) });
const TierBody = z.object({ config: z.unknown(), note: z.string().max(500).optional() });
const LiveBody = z.object({ live: z.boolean() });

/** Maps domain errors to HTTP so the console can show a precise reason. */
function http(err: unknown): never {
  if (err instanceof LendingError) {
    if (err.code === 'not_found' || err.code === 'tier_not_found') throw new NotFoundException(err.code);
    if (['invalid_status', 'deposit_not_paid', 'fee_not_open', 'no_asset', 'no_school_details'].includes(err.code)) {
      throw new ConflictException({ error: err.code, message: err.message });
    }
    throw new BadRequestException({ error: err.code, message: err.message });
  }
  throw err;
}

@Controller('admin/lending')
export class LendingAdminController {
  constructor(
    @Inject(LendingService) private readonly lending: LendingService,
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    @Inject(CollectionsService) private readonly collections: CollectionsService,
    @Inject(BvnService) private readonly bvn: BvnService,
  ) {}

  private async accountId(reference: string): Promise<string> {
    const { rows } = await this.pool.query<{ id: string }>('SELECT id FROM finance_account WHERE reference = $1', [reference]);
    if (!rows[0]) throw new NotFoundException();
    return rows[0].id;
  }

  // ----- products and tiers -----

  @StaffRoles('manager')
  @Get('products')
  async products() {
    const { rows } = await this.pool.query(
      `SELECT product_code AS "productCode", live, updated_at AS "updatedAt" FROM product_setting ORDER BY product_code`,
    );
    return { products: rows };
  }

  @StaffRoles('super_admin')
  @Post('products/:product/live')
  @HttpCode(200)
  async setLive(@Param('product') product: string, @Body() body: unknown, @Auth() auth: AccessClaims) {
    const p = parseBody(z.enum([...PRODUCTS, 'dispatch']), product);
    const { live } = parseBody(LiveBody, body);
    if (live && p !== 'dispatch') {
      // A live product takes applications; without tiers (or, when signing is required, an approved
      // agreement) none of them could ever be approved or signed.
      const tiers = await this.lending.currentTiers(p);
      if (tiers.length === 0) throw new ConflictException({ error: 'no_tiers', message: 'Publish at least one pricing tier for this product before switching it live.' });
      if (this.lending.requireSignedContract) {
        const t = await this.pool.query(`SELECT 1 FROM contract_template WHERE product_code = $1 AND status = 'approved' LIMIT 1`, [p]);
        if (!t.rowCount) throw new ConflictException({ error: 'no_template', message: 'Approve an agreement template for this product before switching it live.' });
      }
    }
    await this.pool.query(
      'UPDATE product_setting SET live = $2, updated_by = $3, updated_at = now() WHERE product_code = $1',
      [p, live, auth.sub],
    );
    await this.pool.query(
      `INSERT INTO audit_event (actor_id, actor_kind, action, subject_type, subject_id, details)
       VALUES ($1, 'person', 'product.live_changed', 'product', $2, $3)`,
      [auth.sub, p, JSON.stringify({ live })],
    );
    return { product: p, live };
  }

  @StaffRoles('underwriter', 'manager')
  @Get('tiers/:product')
  async tiers(@Param('product') product: string) {
    const tiers = await this.lending.currentTiers(parseBody(Product, product));
    return { tiers: tiers.map((t) => ({ ...t, apr: tierApr(t.config) })) };
  }

  /** APR and app-store warnings for a tier configuration before it is published. */
  @StaffRoles('manager', 'underwriter')
  @Post('tiers/apr')
  @HttpCode(200)
  async aprPreview(@Body() body: unknown) {
    const { config } = parseBody(z.object({ config: z.unknown() }), body);
    const problems = validateTierConfig(config as TierConfig);
    if (problems.length) throw new BadRequestException({ error: 'invalid_config', message: `Check: ${problems.join(', ')}` });
    return { apr: tierApr(config as TierConfig) };
  }

  @StaffRoles('manager')
  @Post('tiers/:product/:tier')
  @HttpCode(201)
  async publish(@Param('product') product: string, @Param('tier') tier: string, @Body() body: unknown, @Auth() auth: AccessClaims) {
    const b = parseBody(TierBody, body);
    if (!/^[A-Z]$/.test(tier)) throw new BadRequestException('tier must be a single capital letter');
    return this.lending
      .publishTier(parseBody(Product, product), tier, b.config as TierConfig, {
        actorId: auth.sub,
        isPlaceholder: false,
        ...(b.note ? { note: b.note } : {}),
      })
      .catch(http);
  }

  /** Loads the clearly-labelled placeholder tiers for every finance product where none exists yet. */
  @StaffRoles('super_admin')
  @Post('tiers/seed-placeholders')
  @HttpCode(200)
  async seed(@Auth() auth: AccessClaims) {
    const created: string[] = [];
    for (const [product, tiers] of Object.entries(PLACEHOLDER_TIERS) as [FinanceProduct, (typeof PLACEHOLDER_TIERS)[FinanceProduct]][]) {
      const existing = new Set((await this.lending.currentTiers(product)).map((t) => t.tier));
      for (const [tier, config] of Object.entries(tiers)) {
        if (existing.has(tier)) continue;
        await this.lending.publishTier(product, tier, config, { actorId: auth.sub, isPlaceholder: true });
        created.push(`${product}:${tier}`);
      }
    }
    return { created };
  }

  // ----- accounts -----

  /** Account lists for the console, e.g. the underwriting queue (?status=applied). Newest first. */
  @StaffRoles('underwriter', 'collections', 'finance', 'manager')
  @Get('accounts')
  async accounts(@Query('status') status?: string, @Query('limit') limitRaw?: string) {
    const statuses = [
      'applied', 'approved', 'contracted', 'deposit_paid', 'active', 'in_arrears', 'repossession_review',
      'repossessed', 'closed_recovered', 'settled', 'title_transferred', 'declined', 'withdrawn', 'written_off',
    ];
    if (status && !statuses.includes(status)) throw new BadRequestException('unknown status');
    const limit = Math.min(Math.max(Number(limitRaw) || 50, 1), 200);
    const { rows } = await this.pool.query(
      `SELECT f.reference, f.product_code AS "productCode", f.status, f.created_at AS "createdAt",
              p.phone, p.full_name AS "fullName"
         FROM finance_account f JOIN person p ON p.id = f.person_id
        WHERE ($1::text IS NULL OR f.status = $1)
        ORDER BY f.created_at DESC LIMIT $2`,
      [status ?? null, limit],
    );
    return { accounts: rows };
  }

  @StaffRoles('underwriter', 'collections', 'finance', 'manager')
  @Get('accounts/:reference')
  async account(@Param('reference') reference: string) {
    const id = await this.accountId(reference);
    const { rows } = await this.pool.query<{ product_code: string; phone: string | null; full_name: string | null; person_id: string }>(
      `SELECT f.product_code, p.phone, p.full_name, f.person_id FROM finance_account f JOIN person p ON p.id = f.person_id WHERE f.id = $1`,
      [id],
    );
    const statement = await this.lending.statement(id).catch(http);
    const repayment = await this.collections.repaymentAccount(id);
    return {
      ...statement,
      productCode: rows[0]!.product_code,
      customer: { phone: rows[0]!.phone, fullName: rows[0]!.full_name, bvn: await this.bvn.summary(rows[0]!.person_id) },
      repaymentAccount: repayment.status === 'active' ? { accountNumber: repayment.account.accountNumber, bankName: repayment.account.bankName } : null,
      repaymentAccountStatus: repayment.status,
      repaymentAccountProblem: repayment.status === 'failed' ? repayment.reason : null,
    };
  }

  /**
   * Approves on a tier. Inside the tier bounds: approved immediately (200).
   * Outside: creates a pending request for a manager to confirm from their own session (202).
   */
  @StaffRoles('underwriter')
  @Post('accounts/:reference/approve')
  @HttpCode(200)
  async approve(@Param('reference') reference: string, @Body() body: unknown, @Auth() auth: AccessClaims) {
    const b = parseBody(ApproveBody, body);
    const financeAccountId = await this.accountId(reference);
    try {
      const r = await this.lending.approve({
        financeAccountId,
        tier: b.tier,
        assetPriceKobo: b.assetPriceKobo,
        ...(b.adjustments ? { adjustments: b.adjustments } : {}),
        underwriterId: auth.sub,
      });
      return { status: 'approved', ...r };
    } catch (err) {
      if (err instanceof LendingError && err.code === 'needs_second_approver') {
        if (!b.reason) throw new BadRequestException({ error: 'reason_required', message: err.message });
        const requestId = await this.lending.requestApproval({
          kind: 'terms_out_of_bounds',
          financeAccountId,
          payload: { tier: b.tier, assetPriceKobo: b.assetPriceKobo, adjustments: b.adjustments ?? {} },
          reason: b.reason,
          requestedBy: auth.sub,
        });
        return { status: 'pending_second_approval', requestId, message: err.message };
      }
      http(err);
    }
  }

  @StaffRoles('manager')
  @Post('accounts/:reference/activate')
  @HttpCode(200)
  async activate(@Param('reference') reference: string, @Body() body: unknown, @Auth() auth: AccessClaims) {
    const { startDate } = parseBody(ActivateBody, body);
    return this.lending.activate(await this.accountId(reference), auth.sub, startDate).catch(http);
  }

  @StaffRoles('underwriter', 'collections', 'finance', 'manager')
  @Get('accounts/:reference/fees')
  async fees(@Param('reference') reference: string) {
    const { rows } = await this.pool.query(
      `SELECT f.id, f.code, f.amount::text AS amount, f.status, f.charged_at AS "chargedAt", f.waiver_reason AS "waiverReason",
              coalesce((SELECT sum(amount) FROM allocation a WHERE a.fee_charge_id = f.id), 0)::text AS paid
         FROM fee_charge f WHERE f.finance_account_id = $1 ORDER BY f.charged_at DESC`,
      [await this.accountId(reference)],
    );
    return { fees: rows };
  }

  @StaffRoles('finance', 'manager')
  @Post('accounts/:reference/fees')
  @HttpCode(201)
  async fee(@Param('reference') reference: string, @Body() body: unknown, @Auth() auth: AccessClaims) {
    const b = parseBody(FeeBody, body);
    const id = await this.lending.chargeFee(await this.accountId(reference), b.code, kobo(BigInt(b.amountKobo)), auth.sub);
    return { feeChargeId: id };
  }

  @StaffRoles('collections', 'finance')
  @Post('fees/:feeChargeId/waiver-requests')
  @HttpCode(201)
  async waiverRequest(@Param('feeChargeId') feeChargeId: string, @Body() body: unknown, @Auth() auth: AccessClaims) {
    const { reason } = parseBody(WaiverBody, body);
    const { rows } = await this.pool.query<{ finance_account_id: string }>(
      `SELECT finance_account_id FROM fee_charge WHERE id = $1 AND status = 'open'`,
      [feeChargeId],
    );
    if (!rows[0]) throw new NotFoundException();
    const requestId = await this.lending.requestApproval({
      kind: 'fee_waiver',
      financeAccountId: rows[0].finance_account_id,
      payload: { feeChargeId },
      reason,
      requestedBy: auth.sub,
    });
    return { requestId };
  }

  // ----- approvals -----

  @StaffRoles('manager')
  @Get('approvals')
  async approvals() {
    return { pending: await this.lending.pendingApprovals() };
  }

  @StaffRoles('manager')
  @Post('approvals/:id/decide')
  @HttpCode(200)
  async decide(@Param('id') id: string, @Body() body: unknown, @Auth() auth: AccessClaims) {
    const b = parseBody(DecideBody, body);
    return this.lending.decideApproval(id, auth.sub, b.decision, b.note).catch(http);
  }
}
