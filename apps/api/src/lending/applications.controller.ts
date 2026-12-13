import {
  ArgumentsHost,
  Body,
  Catch,
  Controller,
  ExceptionFilter,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import type pg from 'pg';
import { affordability, ApplicationError, ApplicationService, lagosDate, monthlyRepayment, type TierConfig } from '@project/finance';
import type { AccessClaims } from '@project/identity';
import { Auth, StaffRoles } from '../auth/decorators.js';
import { parseBody } from '../http.js';
import { APPLICATIONS, PG_POOL, TEST_CLOCK } from '../infra.module.js';

const STATUS: Record<ApplicationError['code'], number> = {
  invalid_details: HttpStatus.UNPROCESSABLE_ENTITY,
  profile_missing: HttpStatus.CONFLICT,
  profile_changed: HttpStatus.CONFLICT,
  not_found: HttpStatus.NOT_FOUND,
  invalid_status: HttpStatus.CONFLICT,
  item_accepted: HttpStatus.CONFLICT,
  own_application: HttpStatus.FORBIDDEN,
  application_missing: HttpStatus.CONFLICT,
  application_incomplete: HttpStatus.CONFLICT,
};

@Catch(ApplicationError)
export class ApplicationErrorFilter implements ExceptionFilter {
  catch(err: ApplicationError, host: ArgumentsHost): void {
    host.switchToHttp().getResponse<Response>().status(STATUS[err.code] ?? 400).json({ error: err.code, message: err.message });
  }
}

const Update = z.object({ profileVersion: z.number().int().optional(), details: z.unknown().optional(), guarantors: z.unknown().optional() });
const Review = z.object({ item: z.enum(['profile', 'details', 'guarantors']), decision: z.enum(['accepted', 'rejected']), note: z.string().max(500).nullable().optional() });
const Afford = z.object({ tier: z.string().min(1).max(20), price: z.string().regex(/^\d{1,15}$/) });

/** The in-app loan application: the applicant's details and the per-product form, and staff review. */
@Controller()
export class ApplicationsController {
  constructor(
    @Inject(APPLICATIONS) private readonly apps: ApplicationService,
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    @Inject(TEST_CLOCK) private readonly clock: { now(): Date },
  ) {}

  /** The applicant's details, asked once and reused. Null until first saved. */
  @Get('me/profile/applicant')
  async myProfile(@Auth() auth: AccessClaims) {
    if (auth.kind !== 'customer') throw new ForbiddenException();
    const p = await this.apps.profile(auth.sub);
    return { profile: p ? { version: p.version, answers: p.answers, savedAt: p.createdAt.toISOString() } : null };
  }

  @Put('me/profile/applicant')
  async saveProfile(@Body() body: unknown, @Auth() auth: AccessClaims) {
    if (auth.kind !== 'customer') throw new ForbiddenException();
    const p = await this.apps.saveProfile(auth.sub, body);
    return { profile: { version: p.version, answers: p.answers } };
  }

  @Get('me/applications')
  async mine(@Auth() auth: AccessClaims) {
    if (auth.kind !== 'customer') throw new ForbiddenException();
    return { applications: await this.apps.forPerson(auth.sub) };
  }

  @Get('me/applications/:reference')
  async one(@Param('reference') reference: string, @Auth() auth: AccessClaims) {
    if (auth.kind !== 'customer') throw new ForbiddenException();
    const v = await this.apps.view(reference);
    if (!v || !(await this.owns(reference, auth.sub))) throw new NotFoundException();
    return v;
  }

  /** Fix what staff rejected: a newer profile version, the product details or the guarantors. */
  @Put('me/applications/:reference')
  async update(@Param('reference') reference: string, @Body() body: unknown, @Auth() auth: AccessClaims) {
    if (auth.kind !== 'customer') throw new ForbiddenException();
    return this.apps.update(auth.sub, reference, parseBody(Update, body));
  }

  @StaffRoles('underwriter', 'manager')
  @Get('admin/lending/accounts/:reference/application')
  async forStaff(@Param('reference') reference: string) {
    const v = await this.apps.view(reference);
    if (!v) throw new NotFoundException({ error: 'application_missing', message: 'This account has no in-app application' });
    return v;
  }

  @StaffRoles('underwriter', 'manager')
  @Post('admin/lending/accounts/:reference/application/review')
  @HttpCode(200)
  async review(@Param('reference') reference: string, @Body() body: unknown, @Auth() auth: AccessClaims) {
    const b = parseBody(Review, body);
    return this.apps.review(reference, b.item, b.decision, b.note ?? null, auth.sub);
  }

  /** The proposed repayment against the applicant's income band and commitments. Informs only. */
  @StaffRoles('underwriter', 'manager')
  @Get('admin/lending/accounts/:reference/affordability')
  async affordability(@Param('reference') reference: string, @Query() query: unknown) {
    const { tier, price } = parseBody(Afford, query);
    const v = await this.apps.view(reference);
    if (!v) throw new NotFoundException({ error: 'application_missing', message: 'This account has no in-app application' });
    const t = await this.pool.query<{ config: TierConfig }>('SELECT config FROM product_tier_current WHERE product_code = $1 AND tier = $2', [v.productCode, tier]);
    if (!t.rows[0]) throw new NotFoundException({ error: 'tier_not_found' });
    return affordability(v.profile.answers, monthlyRepayment(t.rows[0].config, price, lagosDate(this.clock.now())));
  }

  private async owns(reference: string, personId: string): Promise<boolean> {
    return (await this.pool.query('SELECT 1 FROM finance_account WHERE reference = $1 AND person_id = $2', [reference, personId])).rowCount === 1;
  }
}
