import { ArgumentsHost, Body, Catch, Controller, ExceptionFilter, Get, HttpCode, HttpStatus, Inject, NotFoundException, Param, Post } from '@nestjs/common';
import type { Response } from 'express';
import type pg from 'pg';
import { z } from 'zod';
import { SchoolFeeError, SchoolFeeService } from '@project/finance';
import type { AccessClaims } from '@project/identity';
import { Auth, StaffRoles } from '../auth/decorators.js';
import { parseBody } from '../http.js';
import { PG_POOL } from '../infra.module.js';

const STATUS: Record<SchoolFeeError['code'], number> = {
  not_found: HttpStatus.NOT_FOUND,
  wrong_product: HttpStatus.CONFLICT,
  invalid_status: HttpStatus.CONFLICT,
  invalid_details: HttpStatus.BAD_REQUEST,
  locked: HttpStatus.CONFLICT,
  no_details: HttpStatus.CONFLICT,
  not_handed_over: HttpStatus.CONFLICT,
  not_confirmed: HttpStatus.CONFLICT,
  already_paid: HttpStatus.CONFLICT,
  same_person: HttpStatus.FORBIDDEN,
  duplicate_reference: HttpStatus.CONFLICT,
};

@Catch(SchoolFeeError)
export class SchoolFeeErrorFilter implements ExceptionFilter {
  catch(err: SchoolFeeError, host: ArgumentsHost): void {
    host.switchToHttp().getResponse<Response>().status(STATUS[err.code] ?? 400).json({ error: err.code, message: err.message });
  }
}

const Details = z.object({
  schoolName: z.string().max(200),
  studentName: z.string().max(200),
  termLabel: z.string().max(100),
  bankName: z.string().max(100),
  accountNumber: z.string().max(20),
  accountName: z.string().max(200),
});
const Paid = z.object({ transferReference: z.string().max(80) });

/** School fee accounts: the school and its bank account, and the transfer that paid it. */
const Confirm = z.object({ how: z.string().max(400) });

@Controller('admin/lending/accounts/:reference/school')
export class SchoolFeesController {
  constructor(
    @Inject(SchoolFeeService) private readonly schools: SchoolFeeService,
    @Inject(PG_POOL) private readonly pool: pg.Pool,
  ) {}

  private async accountId(reference: string): Promise<string> {
    const { rows } = await this.pool.query<{ id: string }>('SELECT id FROM finance_account WHERE reference = $1', [reference]);
    if (!rows[0]) throw new NotFoundException('not_found');
    return rows[0].id;
  }

  @StaffRoles('underwriter', 'finance', 'manager', 'collections')
  @Get()
  async get(@Param('reference') reference: string) {
    return { school: await this.schools.get(await this.accountId(reference)) };
  }

  @StaffRoles('underwriter')
  @Post()
  @HttpCode(200)
  async record(@Param('reference') reference: string, @Body() body: unknown, @Auth() auth: AccessClaims) {
    return { school: await this.schools.record(await this.accountId(reference), parseBody(Details, body), auth.sub) };
  }

  /** Someone other than the recorder confirms the account with the school itself. */
  @StaffRoles('underwriter', 'finance', 'manager')
  @Post('confirm')
  @HttpCode(200)
  async confirm(@Param('reference') reference: string, @Body() body: unknown, @Auth() auth: AccessClaims) {
    const { how } = parseBody(Confirm, body);
    return { school: await this.schools.confirm(await this.accountId(reference), how, auth.sub) };
  }

  @StaffRoles('finance')
  @Post('paid')
  @HttpCode(200)
  async paid(@Param('reference') reference: string, @Body() body: unknown, @Auth() auth: AccessClaims) {
    const { transferReference } = parseBody(Paid, body);
    return { school: await this.schools.recordPayment(await this.accountId(reference), transferReference, auth.sub) };
  }
}
