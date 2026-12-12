import { ArgumentsHost, Body, Catch, Controller, ExceptionFilter, ForbiddenException, Get, HttpCode, HttpStatus, Inject, NotFoundException, Param, Post, Put, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import pg from 'pg';
import { DispatchService, OnboardingError } from '@project/dispatch';
import { CustomerDocumentService } from '@project/finance';
import type { AccessClaims } from '@project/identity';
import { Auth, StaffRoles } from '../auth/decorators.js';
import { parseBody } from '../http.js';
import { PG_POOL } from '../infra.module.js';

const STATUS: Record<OnboardingError['code'], number> = {
  not_a_rider: HttpStatus.NOT_FOUND,
  invalid: HttpStatus.UNPROCESSABLE_ENTITY,
  not_own_bike: HttpStatus.CONFLICT,
  plate_taken: HttpStatus.CONFLICT,
};

@Catch(OnboardingError)
export class OnboardingErrorFilter implements ExceptionFilter {
  catch(err: OnboardingError, host: ArgumentsHost): void {
    host.switchToHttp().getResponse<Response>().status(STATUS[err.code]).json({ error: err.code, message: err.message });
  }
}

const text = (min: number, max: number) => z.string().trim().min(min).max(max);
const Contact = z.object({ name: text(3, 120), phone: z.string().min(7).max(20), relationship: text(2, 60) });
const Profile = z.object({
  addressLine: text(3, 200),
  area: text(2, 100),
  landmark: text(2, 200),
  lga: text(2, 100),
  state: text(2, 60),
  yearsRiding: z.number().int().min(0).max(60),
  dispatchBefore: z.boolean(),
  dispatchWith: text(2, 120).nullable().optional(),
  androidPhone: z.boolean(),
  guarantor: Contact.extend({ address: text(3, 200) }),
  emergency: Contact,
  // Agreements must be ticked; anything but true is refused.
  acceptTerms: z.literal(true),
  acceptLocation: z.literal(true),
});
const Vehicle = z.object({
  plate: z.string().min(5).max(15),
  make: text(2, 40),
  model: text(1, 40),
  year: z.number().int(),
  colour: text(3, 30),
  hasBox: z.boolean(),
});
const Review = z.object({ decision: z.enum(['accepted', 'rejected']), note: z.string().trim().max(500).nullable().optional(), nameOverrideReason: z.string().trim().max(500).nullable().optional() });
/** What dispatch staff may open: a rider's licence and bike documents, nothing else of theirs. */
const RIDER_KINDS = new Set([
  'drivers_licence',
  'motorcycle_insurance',
  'vehicle_licence',
  'roadworthiness',
  'bike_front',
  'bike_left',
  'bike_right',
  'bike_tyres',
  'bike_with_rider',
]);

const customer = (a: AccessClaims) => {
  if (a.kind !== 'customer') throw new ForbiddenException();
  return a.sub;
};

@Controller()
export class RiderOnboardingController {
  constructor(
    @Inject(DispatchService) private readonly dispatch: DispatchService,
    @Inject(CustomerDocumentService) private readonly docs: CustomerDocumentService,
    @Inject(PG_POOL) private readonly pool: pg.Pool,
  ) {}

  @Get('me/rider/onboarding')
  async mine(@Auth() auth: AccessClaims) {
    return this.dispatch.onboarding.status(customer(auth));
  }

  @Put('me/rider/profile')
  @HttpCode(204)
  async profile(@Body() body: unknown, @Auth() auth: AccessClaims) {
    await this.dispatch.onboarding.saveProfile(customer(auth), parseBody(Profile, body));
  }

  @Put('me/rider/vehicle')
  @HttpCode(204)
  async vehicle(@Body() body: unknown, @Auth() auth: AccessClaims) {
    await this.dispatch.onboarding.setVehicle(customer(auth), parseBody(Vehicle, body));
  }

  private async riderDoc(personId: string, documentId: string) {
    const { rows } = await this.pool.query<{ kind: string }>(
      'SELECT d.kind FROM customer_document d JOIN rider r ON r.person_id = d.person_id WHERE d.id = $1 AND d.person_id = $2',
      [documentId, personId],
    );
    if (!rows[0] || !RIDER_KINDS.has(rows[0].kind)) throw new NotFoundException();
  }

  /** Staff: the rider's checklist with every upload, including ones they replaced. */
  @StaffRoles('dispatch_ops', 'manager')
  @Get('admin/dispatch/riders/:personId/onboarding')
  async forRider(@Param('personId') personId: string) {
    const id = parseBody(z.uuid(), personId);
    const status = await this.dispatch.onboarding.status(id);
    const documents = (await this.docs.forPerson(id, { includeReplaced: true })).filter((d) => RIDER_KINDS.has(d.kind));
    return { ...status, documents };
  }

  /** Streams a rider document. Every view is audited by the document service; nothing is cached. */
  @StaffRoles('dispatch_ops', 'manager')
  @Get('admin/dispatch/riders/:personId/documents/:id/file')
  async file(@Param('personId') personId: string, @Param('id') id: string, @Auth() auth: AccessClaims, @Res() res: Response) {
    const pid = parseBody(z.uuid(), personId);
    const did = parseBody(z.uuid(), id);
    await this.riderDoc(pid, did);
    const f = await this.docs.file(did, auth.sub);
    res.setHeader('content-type', f.contentType);
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('content-security-policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox");
    res.send(f.body);
  }

  /** Approve or reject one item. A rider the nightly check suspended rides again once everything is in order. */
  @StaffRoles('dispatch_ops', 'manager')
  @Post('admin/dispatch/riders/:personId/documents/:id/review')
  @HttpCode(200)
  async review(@Param('personId') personId: string, @Param('id') id: string, @Body() body: unknown, @Auth() auth: AccessClaims) {
    const pid = parseBody(z.uuid(), personId);
    const did = parseBody(z.uuid(), id);
    await this.riderDoc(pid, did);
    const b = parseBody(Review, body);
    const document = await this.docs.review(did, auth.sub, b.decision, b.note ?? null, { reviewerRoles: auth.roles, overrideReason: b.nameOverrideReason ?? null });
    const restored = b.decision === 'accepted' ? await this.dispatch.onboarding.restoreIfComplete(pid) : false;
    return { document, restored };
  }

  /** The nightly rider check, on demand (reminders, then suspensions). Safe to repeat. */
  @StaffRoles('super_admin')
  @Post('admin/dispatch/riders/run-checks')
  @HttpCode(200)
  runChecks() {
    return this.dispatch.onboarding.runDaily();
  }
}
