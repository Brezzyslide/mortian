import { randomUUID } from 'node:crypto';
import { BadRequestException, Body, Controller, Get, HttpCode, Inject, NotFoundException, Param, Post } from '@nestjs/common';
import { z } from 'zod';
import { SandboxCheckout, SandboxCollections, type Checkout, type Collections } from '@project/adapters';
import { DispatchService } from '@project/dispatch';
import { CollectionsService, LendingService } from '@project/finance';
import { applyAfterPayment, syncDeposit } from './apply-after-payment.js';
import type { AccessClaims } from '@project/identity';
import { Auth, StaffRoles } from '../auth/decorators.js';
import { parseBody } from '../http.js';
import { CHECKOUT, COLLECTIONS, TEST_CLOCK } from '../infra.module.js';
import type { TestClock } from '../test-clock.js';

const AssignBody = z.object({
  financeAccountReference: z.string().regex(/^FA-\d{6,}$/),
  note: z.string().min(5).max(500),
});
const ResolveBody = z.object({ note: z.string().min(5).max(500) });
const SimulateBody = z.object({
  accountNumber: z.string().regex(/^\d{10}$/),
  amountKobo: z.string().regex(/^[1-9]\d{0,17}$/),
  reference: z.string().regex(/^[A-Za-z0-9_\-.]{1,100}$/).optional(),
});

@Controller('admin/payments')
export class PaymentsAdminController {
  constructor(
    @Inject(CollectionsService) private readonly service: CollectionsService,
    @Inject(COLLECTIONS) private readonly collections: Collections,
    @Inject(LendingService) private readonly lending: LendingService,
    @Inject(TEST_CLOCK) private readonly clock: TestClock,
    @Inject(CHECKOUT) private readonly checkout: Checkout,
    @Inject(DispatchService) private readonly dispatch: DispatchService,
  ) {}

  @StaffRoles('finance')
  @Get('exceptions')
  async exceptions() {
    const items = await this.service.openProblems();
    return { items: items.map((p) => ({ ...p, amount: p.amount.toString(), paidAt: p.paidAt.toISOString() })) };
  }

  @StaffRoles('finance')
  @Post('exceptions/:eventId/assign')
  @HttpCode(200)
  async assign(@Param('eventId') eventId: string, @Body() body: unknown, @Auth() auth: AccessClaims) {
    const { financeAccountReference, note } = parseBody(AssignBody, body);
    try {
      const entryId = await this.service.assignUnmatched(eventId, financeAccountReference, auth.sub, note);
      const fa = await this.lending.accountByReference(financeAccountReference);
      if (fa) await syncDeposit(this.lending, fa.id);
      return { entryId };
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }
  }

  @StaffRoles('finance')
  @Post('exceptions/:eventId/resolve')
  @HttpCode(204)
  async resolve(@Param('eventId') eventId: string, @Body() body: unknown, @Auth() auth: AccessClaims) {
    const { note } = parseBody(ResolveBody, body);
    try {
      await this.service.resolveProblem(eventId, auth.sub, note);
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }
  }

  /**
   * Sandbox only: simulates a customer paying into a virtual account. Builds a webhook signed
   * exactly as the provider would and runs it through the same ingestion path. 404 with a real provider.
   */
  @StaffRoles('manager', 'finance')
  @Post('sandbox/simulate')
  @HttpCode(200)
  async simulate(@Body() body: unknown) {
    if (!(this.collections instanceof SandboxCollections)) throw new NotFoundException();
    const b = parseBody(SimulateBody, body);
    const { body: raw, headers } = this.collections.buildWebhook({
      reference: b.reference ?? `SIM-${randomUUID()}`,
      accountNumber: b.accountNumber,
      amountKobo: b.amountKobo,
      paidAt: this.clock.now().toISOString(),
    });
    const r = await this.service.ingestWebhook(raw, headers);
    await applyAfterPayment(this.lending, r);
    return r;
  }

  /**
   * Sandbox only: simulates someone completing a checkout link (a delivery paid in the app, or a
   * rider paying commission owed). Signed and processed exactly like the provider's webhook.
   * 404 with a real provider.
   */
  @StaffRoles('manager', 'finance')
  @Post('sandbox/checkout')
  @HttpCode(200)
  async simulateCheckout(@Body() body: unknown) {
    if (!(this.checkout instanceof SandboxCheckout)) throw new NotFoundException();
    const b = parseBody(z.object({ reference: z.string().regex(/^(DJ|RS)-\d{6,}$/), amountKobo: z.string().regex(/^\d{1,18}$/) }), body);
    const { body: raw, headers } = this.checkout.buildWebhook({
      reference: b.reference,
      amountKobo: b.amountKobo,
      paidAt: this.clock.now().toISOString(),
      eventId: `SIM-${randomUUID()}`,
    });
    return this.dispatch.paymentReceived(raw, headers);
  }

  /** Sandbox only: the provider's verdict on a refund that is processing. 404 with a real provider. */
  @StaffRoles('manager', 'finance')
  @Post('sandbox/refund-result')
  @HttpCode(200)
  async simulateRefundResult(@Body() body: unknown) {
    if (!(this.checkout instanceof SandboxCheckout)) throw new NotFoundException();
    const b = parseBody(z.object({ reference: z.string().regex(/^RF-\d{6,}$/), outcome: z.enum(['processed', 'failed']) }), body);
    const r = (await this.dispatch.refunds(false)).find((x) => x.reference === b.reference);
    if (!r || r.status !== 'processing' || !r.providerRefundId) throw new BadRequestException('Only a refund that is processing can get a result');
    const { body: raw, headers } = this.checkout.buildRefundWebhook({
      providerRefundId: r.providerRefundId,
      status: b.outcome,
      amountKobo: r.amountKobo.toString(),
      eventId: `SIM-${randomUUID()}`,
      reason: b.outcome === 'failed' ? 'sandbox: refund failed' : undefined,
    });
    return this.dispatch.paymentReceived(raw, headers);
  }
}
