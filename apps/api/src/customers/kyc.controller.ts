import { ArgumentsHost, Body, Catch, Controller, ExceptionFilter, ForbiddenException, Get, HttpStatus, Inject, Put, UnprocessableEntityException } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { AccountNotFoundError, type Payouts } from '@project/adapters';
import { BvnError, BvnService } from '@project/finance';
import type { AccessClaims } from '@project/identity';
import { Auth } from '../auth/decorators.js';
import { parseBody } from '../http.js';
import { PAYOUTS } from '../infra.module.js';

const STATUS: Record<BvnError['code'], number> = {
  invalid_input: HttpStatus.BAD_REQUEST,
  consent_required: HttpStatus.BAD_REQUEST,
  bvn_in_use: HttpStatus.CONFLICT,
  opening_in_progress: HttpStatus.CONFLICT,
};

@Catch(BvnError)
export class BvnErrorFilter implements ExceptionFilter {
  catch(e: BvnError, host: ArgumentsHost) {
    host.switchToHttp().getResponse<Response>().status(STATUS[e.code] ?? HttpStatus.BAD_REQUEST).json({ error: e.code, message: e.message });
  }
}

const BvnBody = z.object({
  bvn: z.string().trim().regex(/^[0-9 ]{11,14}$/, '11 digits'),
  bankCode: z.string().regex(/^[0-9A-Za-z]{3,10}$/),
  accountNumber: z.string().trim().regex(/^[0-9]{10}$/, '10 digits'),
  consent: z.literal(true, { message: 'consent is required' }),
});

/**
 * The customer's BVN and the bank account linked to it (strong KYC). The full BVN goes in, and
 * only its last four digits ever come out.
 */
@Controller('me')
export class KycController {
  constructor(
    @Inject(BvnService) private readonly bvn: BvnService,
    @Inject(PAYOUTS) private readonly banksProvider: Payouts,
  ) {}

  @Get('banks')
  async banks(@Auth() auth: AccessClaims) {
    if (auth.kind !== 'customer') throw new ForbiddenException();
    return { banks: await this.banksProvider.banks() };
  }

  @Get('kyc/bvn')
  async summary(@Auth() auth: AccessClaims) {
    if (auth.kind !== 'customer') throw new ForbiddenException();
    return { bvn: await this.bvn.summary(auth.sub) };
  }

  /** Checks the bank account resolves (and shows whose it is) before keeping anything. */
  @Put('kyc/bvn')
  async save(@Body() body: unknown, @Auth() auth: AccessClaims) {
    if (auth.kind !== 'customer') throw new ForbiddenException();
    const b = parseBody(BvnBody, body);
    const bank = (await this.banksProvider.banks()).find((x) => x.code === b.bankCode);
    if (!bank) throw new UnprocessableEntityException({ error: 'unknown_bank', message: 'Choose your bank from the list' });
    let accountName: string;
    try {
      accountName = (await this.banksProvider.resolveAccount(b.bankCode, b.accountNumber)).accountName;
    } catch (e) {
      if (e instanceof AccountNotFoundError) throw new UnprocessableEntityException({ error: 'account_not_found', message: 'That bank account was not found. Check the number and the bank.' });
      throw e;
    }
    const saved = await this.bvn.save(auth.sub, { bvn: b.bvn.replace(/\s/g, ''), bankCode: b.bankCode, bankName: bank.name, accountNumber: b.accountNumber, accountName, consent: b.consent });
    return { bvn: saved };
  }
}
