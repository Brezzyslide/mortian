import { ArgumentsHost, Body, Catch, Controller, ExceptionFilter, Get, HttpCode, HttpStatus, Inject, Param, Post } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { OfficeCashCountService, OfficeCashError, OfficeCashService } from '@project/dispatch';
import type { AccessClaims } from '@project/identity';
import { Auth, StaffRoles } from '../auth/decorators.js';
import { parseBody } from '../http.js';

const STATUS: Record<OfficeCashError['code'], number> = {
  invalid_input: HttpStatus.BAD_REQUEST,
  more_than_held: HttpStatus.CONFLICT,
  slip_used: HttpStatus.CONFLICT,
  not_found: HttpStatus.NOT_FOUND,
  already_confirmed: HttpStatus.CONFLICT,
  same_person: HttpStatus.FORBIDDEN,
  count_open: HttpStatus.CONFLICT,
  not_pending: HttpStatus.CONFLICT,
};

@Catch(OfficeCashError)
export class OfficeCashErrorFilter implements ExceptionFilter {
  catch(err: OfficeCashError, host: ArgumentsHost): void {
    host.switchToHttp().getResponse<Response>().status(STATUS[err.code] ?? 400).json({ error: err.code, message: err.message });
  }
}

const Deposit = z.object({
  amountKobo: z.string().regex(/^[1-9]\d{0,17}$/).transform(BigInt),
  depositSlip: z.string().max(60),
  bankName: z.string().max(100),
  bankedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

/** Banking the cash riders hand in at the office. */
@Controller('admin/dispatch/office-cash')
export class OfficeCashController {
  constructor(
    @Inject(OfficeCashService) private readonly office: OfficeCashService,
    @Inject(OfficeCashCountService) private readonly countsSvc: OfficeCashCountService,
  ) {}

  @StaffRoles('finance', 'manager')
  @Get()
  async summary() {
    return { ...(await this.office.summary()), counts: await this.countsSvc.counts() };
  }

  /** Finance records a physical count of the cash. */
  @StaffRoles('finance')
  @Post('counts')
  @HttpCode(201)
  async count(@Body() body: unknown, @Auth() auth: AccessClaims) {
    const b = parseBody(z.object({ countedKobo: z.string().regex(/^\d{1,18}$/).transform(BigInt), reason: z.string().max(500).nullish() }), body);
    return this.countsSvc.record(auth.sub, b.countedKobo, b.reason ?? null);
  }

  /** A manager who did not count approves (posts the difference) or rejects (recount). */
  @StaffRoles('manager')
  @Post('counts/:reference/decision')
  @HttpCode(200)
  async decide(@Param('reference') reference: string, @Body() body: unknown, @Auth() auth: AccessClaims) {
    const b = parseBody(z.object({ decision: z.enum(['approved', 'rejected']), note: z.string().max(500).nullish() }), body);
    return this.countsSvc.decide(auth.sub, parseBody(z.string().regex(/^OC-\d{6,}$/), reference), b.decision, b.note ?? null);
  }

  @StaffRoles('finance')
  @Post('deposits')
  @HttpCode(201)
  async deposit(@Body() body: unknown, @Auth() auth: AccessClaims) {
    return this.office.recordDeposit(auth.sub, parseBody(Deposit, body));
  }

  @StaffRoles('manager')
  @Post('deposits/:reference/confirm')
  @HttpCode(200)
  async confirm(@Param('reference') reference: string, @Auth() auth: AccessClaims) {
    return this.office.confirmDeposit(auth.sub, parseBody(z.string().regex(/^OD-\d{6,}$/), reference));
  }
}
