import { ArgumentsHost, Body, Catch, Controller, ExceptionFilter, ForbiddenException, Get, Headers, HttpCode, HttpStatus, Inject, Param, Post, Put, Query, Res, UnsupportedMediaTypeException } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { DispatchError, DispatchService, ParcelError, PLACEHOLDER_PRICING, REFUSAL_REASONS } from '@project/dispatch';
import type { AccessClaims } from '@project/identity';
import { Auth, StaffRoles } from '../auth/decorators.js';
import { parseBody } from '../http.js';

const STATUS: Partial<Record<DispatchError['code'], number>> = {
  not_found: HttpStatus.NOT_FOUND,
  not_a_rider: HttpStatus.NOT_FOUND,
  not_live: HttpStatus.SERVICE_UNAVAILABLE,
  no_pricing: HttpStatus.SERVICE_UNAVAILABLE,
  invalid_phone: HttpStatus.BAD_REQUEST,
  invalid_contact: HttpStatus.BAD_REQUEST,
  code_invalid: HttpStatus.UNPROCESSABLE_ENTITY,
  code_locked: HttpStatus.LOCKED,
  same_person: HttpStatus.FORBIDDEN,
  own_job: HttpStatus.FORBIDDEN,
  amount_too_high: HttpStatus.BAD_REQUEST,
  restricted_zone: HttpStatus.UNPROCESSABLE_ENTITY,
  photo_required: HttpStatus.UNPROCESSABLE_ENTITY,
  invalid_photo: HttpStatus.UNPROCESSABLE_ENTITY,
};

/** Booking details refused: 422, and for the liability cap the cap itself so the app can show it. */
@Catch(ParcelError)
export class ParcelErrorFilter implements ExceptionFilter {
  catch(err: ParcelError, host: ArgumentsHost): void {
    host
      .switchToHttp()
      .getResponse<Response>()
      .status(HttpStatus.UNPROCESSABLE_ENTITY)
      .json({ error: err.code, message: err.message, ...(err.capKobo ? { liabilityCapKobo: err.capKobo } : {}) });
  }
}

@Catch(DispatchError)
export class DispatchErrorFilter implements ExceptionFilter {
  catch(err: DispatchError, host: ArgumentsHost): void {
    host.switchToHttp().getResponse<Response>().status(STATUS[err.code] ?? HttpStatus.CONFLICT).json({ error: err.code, message: err.message });
  }
}

const Place = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180), address: z.string().trim().min(3).max(300) });
const At = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) });
const Quote = z.object({ pickup: Place, dropoff: Place });
const Book = z.object({
  quoteId: z.uuid(),
  paymentMethod: z.enum(['cash', 'in_app']),
  recipientName: z.string().trim().min(2).max(120),
  recipientPhone: z.string().min(7).max(20),
  /** Someone other than the sender hands the parcel over; null or absent: the sender does. */
  pickupContact: z.object({ name: z.string().max(120), phone: z.string().max(20) }).nullable().optional(),
  packageNote: z.string().trim().max(300).nullable().optional(),
  /** Size, type, value, fragile, the prohibited-list version confirmed; checked by validateParcel. */
  parcel: z
    .object({
      size: z.unknown(),
      category: z.unknown(),
      declaredValueKobo: z.unknown(),
      fragile: z.unknown(),
      prohibitedListVersion: z.unknown(),
      prohibitedConfirmed: z.unknown(),
      acceptOverCap: z.unknown().optional(),
    })
    .optional(),
});
const CompanyParcel = z.object({ size: z.unknown(), category: z.unknown(), fragile: z.unknown(), prohibitedListVersion: z.unknown(), prohibitedConfirmed: z.unknown() });
const Refuse = z.object({ reason: z.enum(REFUSAL_REASONS), note: z.string().max(300).nullable().optional() });
const Capture = z.object({
  stage: z.enum(['pickup', 'dropoff']),
});
const CaptureHeaders = z.object({
  'x-capture-at': z.string().max(40),
  'x-capture-lat': z.coerce.number(),
  'x-capture-lng': z.coerce.number(),
});
const ProhibitedList = z.object({ items: z.array(z.string().max(100)).min(1).max(40) });
const Reason = z.object({ reason: z.string().trim().min(3).max(300) });
const Apply = z.union([
  z.object({ kind: z.literal('own_bike') }),
  z.object({ kind: z.literal('financed'), financeReference: z.string().regex(/^FA-\d{6,}$/) }),
]);
const Online = z.object({ online: z.boolean(), lat: z.number().min(-90).max(90).optional(), lng: z.number().min(-180).max(180).optional() });
const Code = z.object({ code: z.string().regex(/^\d{6}$/), lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) });
const SettlementLink = z.object({ amountKobo: z.string().regex(/^\d{1,18}$/).transform((x) => BigInt(x)).optional() });
const OfficeCash = z.object({
  amountKobo: z.string().regex(/^\d{1,18}$/).transform((x) => BigInt(x)),
  receiptNumber: z.string().trim().regex(/^[A-Za-z0-9/_-]{3,40}$/, 'Receipt numbers are 3 to 40 letters, digits, / _ or -'),
});
const Decision = z.object({ decision: z.enum(['active', 'suspended']), note: z.string().trim().min(3).max(300) });
const Kobo = z.string().regex(/^\d{1,18}$/).transform((s) => BigInt(s));
const Pricing = z.object({
  baseFareKobo: Kobo,
  perKmKobo: Kobo,
  minFareKobo: Kobo,
  commissionBps: z.number().int().min(0).max(5000),
  cashDebtLimitKobo: Kobo,
  searchRadiusM: z.number().int().min(500).max(50_000),
  /** Optional: unset keeps the cap and call-out fee in force. */
  liabilityCapKobo: Kobo.optional(),
  calloutFeeKobo: Kobo.optional(),
});
const Ref = z.string().regex(/^DJ-\d{6,}$/);
const customer = (a: AccessClaims) => {
  if (a.kind !== 'customer') throw new ForbiddenException();
  return a.sub;
};
const asText = (p: Awaited<ReturnType<DispatchService['currentPricing']>>) =>
  p && {
    ...p,
    baseFareKobo: String(p.baseFareKobo),
    perKmKobo: String(p.perKmKobo),
    minFareKobo: String(p.minFareKobo),
    cashDebtLimitKobo: String(p.cashDebtLimitKobo),
    liabilityCapKobo: String(p.liabilityCapKobo),
    calloutFeeKobo: String(p.calloutFeeKobo),
  };

@Controller()
export class DispatchController {
  constructor(@Inject(DispatchService) private readonly svc: DispatchService) {}

  // ----- customers -----
  @Get('me/dispatch')
  async dispatchStatus(@Auth() auth: AccessClaims) {
    customer(auth);
    return { live: await this.svc.isLive() };
  }

  @Post('me/dispatch/quotes')
  @HttpCode(201)
  quote(@Body() body: unknown, @Auth() auth: AccessClaims) {
    const b = parseBody(Quote, body);
    return this.svc.quote(customer(auth), b.pickup, b.dropoff);
  }

  @Post('me/dispatch/jobs')
  @HttpCode(201)
  book(@Body() body: unknown, @Auth() auth: AccessClaims) {
    const b = parseBody(Book, body);
    return this.svc.book(customer(auth), { ...b, parcel: b.parcel ?? null });
  }

  @Get('me/dispatch/jobs')
  async mine(@Auth() auth: AccessClaims) {
    return { jobs: await this.svc.customerJobs(customer(auth)) };
  }

  @Get('me/dispatch/jobs/:ref')
  one(@Param('ref') ref: string, @Auth() auth: AccessClaims) {
    return this.svc.customerView(customer(auth), parseBody(Ref, ref));
  }

  /** The rider's pickup or drop-off photo of the sender's own delivery (proof it was handled). */
  @Get('me/dispatch/jobs/:ref/photos/:id')
  async myPhoto(@Param('ref') ref: string, @Param('id') id: string, @Auth() auth: AccessClaims, @Res() res: Response) {
    const f = await this.svc.customerJobPhotoFile(customer(auth), parseBody(Ref, ref), parseBody(z.uuid(), id));
    res.set({ 'content-type': f.contentType, 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' }).send(f.body);
  }

  @Post('me/dispatch/jobs/:ref/cancel')
  @HttpCode(200)
  cancel(@Param('ref') ref: string, @Body() body: unknown, @Auth() auth: AccessClaims) {
    return this.svc.cancelByCustomer(customer(auth), parseBody(Ref, ref), parseBody(Reason, body).reason);
  }

  // ----- riders (customer sessions with a rider record) -----
  @Post('me/rider')
  @HttpCode(201)
  apply(@Body() body: unknown, @Auth() auth: AccessClaims) {
    return this.svc.applyAsRider(customer(auth), parseBody(Apply, body));
  }

  @Get('me/rider')
  me(@Auth() auth: AccessClaims) {
    return this.svc.rider(customer(auth));
  }

  @Post('rider/online')
  @HttpCode(204)
  async online(@Body() body: unknown, @Auth() auth: AccessClaims) {
    const b = parseBody(Online, body);
    await this.svc.setOnline(customer(auth), b.online, b.lat !== undefined && b.lng !== undefined ? { lat: b.lat, lng: b.lng } : undefined);
  }

  @Post('rider/location')
  @HttpCode(204)
  async location(@Body() body: unknown, @Auth() auth: AccessClaims) {
    await this.svc.updateLocation(customer(auth), parseBody(At, body));
  }

  @Get('rider/jobs/available')
  available(@Auth() auth: AccessClaims) {
    return this.svc.availableJobs(customer(auth));
  }

  @Get('rider/jobs/current')
  async current(@Auth() auth: AccessClaims) {
    return { job: await this.svc.currentJob(customer(auth)) };
  }

  @Post('rider/jobs/:ref/accept')
  @HttpCode(200)
  accept(@Param('ref') ref: string, @Auth() auth: AccessClaims) {
    return this.svc.accept(customer(auth), parseBody(Ref, ref));
  }

  @Post('rider/jobs/:ref/pickup')
  @HttpCode(200)
  pickup(@Param('ref') ref: string, @Body() body: unknown, @Auth() auth: AccessClaims) {
    const b = parseBody(Code, body);
    return this.svc.pickup(customer(auth), parseBody(Ref, ref), b.code, b);
  }

  /** "Can't carry this", before pickup: prohibited, too big, or not as described. */
  @Post('rider/jobs/:ref/refuse')
  @HttpCode(200)
  refuse(@Param('ref') ref: string, @Body() body: unknown, @Auth() auth: AccessClaims) {
    const b = parseBody(Refuse, body);
    return this.svc.refuse(customer(auth), parseBody(Ref, ref), b.reason, b.note ?? null);
  }

  /** Camera photo of the parcel (raw JPEG/PNG body); time and location in headers, like documents. */
  @Post('rider/jobs/:ref/photos')
  @HttpCode(201)
  photo(@Param('ref') ref: string, @Query() query: unknown, @Headers() headers: unknown, @Body() body: unknown, @Auth() auth: AccessClaims) {
    const { stage } = parseBody(Capture, query);
    const h = parseBody(CaptureHeaders, headers);
    if (!Buffer.isBuffer(body)) throw new UnsupportedMediaTypeException({ error: 'unsupported_type', message: 'Send the photo as image/jpeg or image/png' });
    return this.svc.addPhoto(customer(auth), parseBody(Ref, ref), stage, body, { at: new Date(h['x-capture-at']), lat: h['x-capture-lat'], lng: h['x-capture-lng'] });
  }

  @Post('rider/jobs/:ref/deliver')
  @HttpCode(200)
  deliver(@Param('ref') ref: string, @Body() body: unknown, @Auth() auth: AccessClaims) {
    const b = parseBody(Code, body);
    return this.svc.deliver(customer(auth), parseBody(Ref, ref), b.code, b);
  }

  @Get('rider/earnings')
  earnings(@Auth() auth: AccessClaims) {
    return this.svc.earnings(customer(auth));
  }

  // ----- staff -----
  @StaffRoles('dispatch_ops', 'finance', 'manager')
  @Get('admin/dispatch/riders')
  async riders(@Query('status') status?: string) {
    return { riders: await this.svc.riders(status ? parseBody(z.enum(['pending', 'active', 'suspended']), status) : undefined) };
  }

  @StaffRoles('dispatch_ops', 'manager')
  @Post('admin/dispatch/riders/:personId/decision')
  @HttpCode(204)
  async decide(@Param('personId') personId: string, @Body() body: unknown, @Auth() auth: AccessClaims) {
    const b = parseBody(Decision, body);
    await this.svc.decideRider(parseBody(z.uuid(), personId), auth.sub, b.decision, b.note);
  }

  /** Commission a rider owes from cash deliveries, and how it has been paid back. */
  @StaffRoles('dispatch_ops', 'finance', 'manager')
  @Get('admin/dispatch/riders/:personId/debt')
  async debt(@Param('personId') personId: string) {
    return this.svc.riderDebt(parseBody(z.uuid(), personId));
  }

  @StaffRoles('dispatch_ops', 'finance', 'manager')
  @Post('admin/dispatch/riders/:personId/settlement-link')
  @HttpCode(201)
  async settlementLink(@Param('personId') personId: string, @Body() body: unknown, @Auth() auth: AccessClaims) {
    const b = parseBody(SettlementLink, body);
    return this.svc.sendSettlementLink(parseBody(z.uuid(), personId), auth.sub, b.amountKobo);
  }

  @StaffRoles('dispatch_ops', 'finance', 'manager')
  @Post('admin/dispatch/settlements/:ref/cancel')
  @HttpCode(204)
  async cancelSettlement(@Param('ref') ref: string, @Auth() auth: AccessClaims) {
    await this.svc.cancelSettlementLink(parseBody(z.string().regex(/^RS-\d{6,}$/), ref), auth.sub);
  }

  /** Refunds of cancelled paid deliveries: open ones by default, everything with ?all=1. */
  @StaffRoles('finance', 'dispatch_ops', 'manager')
  @Get('admin/dispatch/refunds')
  async refunds(@Query('all') all?: string) {
    return { refunds: await this.svc.refunds(all !== '1') };
  }

  /**
   * Ask the provider again (pending or failed only). Returns the refund as it now stands; when
   * the provider refuses or does not answer, lastError says what happened.
   */
  @StaffRoles('finance', 'manager')
  @Post('admin/dispatch/refunds/:ref/retry')
  @HttpCode(200)
  async retryRefund(@Param('ref') ref: string, @Auth() auth: AccessClaims) {
    const reference = parseBody(z.string().regex(/^RF-\d{6,}$/), ref);
    try {
      return await this.svc.requestRefund(reference, auth.sub);
    } catch {
      return (await this.svc.refunds(false)).find((r) => r.reference === reference);
    }
  }

  /** After checking the provider about a refund whose outcome was unknown. Managers only. */
  @StaffRoles('manager')
  @Post('admin/dispatch/refunds/:ref/resolve')
  @HttpCode(200)
  async resolveRefund(@Param('ref') ref: string, @Body() body: unknown, @Auth() auth: AccessClaims) {
    const b = parseBody(
      z.object({ providerRefundId: z.string().trim().regex(/^[A-Za-z0-9_\-.]{1,100}$/).nullable(), note: z.string().trim().min(3).max(300) }),
      body,
    );
    return this.svc.resolveUnknownRefund(parseBody(z.string().regex(/^RF-\d{6,}$/), ref), auth.sub, b.providerRefundId, b.note);
  }

  /** Finance only: cash handed in at the office, against the receipt given to the rider. */
  @StaffRoles('finance')
  @Post('admin/dispatch/riders/:personId/office-cash')
  @HttpCode(201)
  async officeCash(@Param('personId') personId: string, @Body() body: unknown, @Auth() auth: AccessClaims) {
    const b = parseBody(OfficeCash, body);
    return this.svc.recordOfficeCash(parseBody(z.uuid(), personId), auth.sub, b.amountKobo, b.receiptNumber);
  }

  /** Buy and deliver: the delivery booked for an account (pickup code included for staff). */
  @StaffRoles('dispatch_ops', 'manager', 'underwriter', 'finance')
  @Get('admin/lending/accounts/:accountRef/delivery')
  async companyDelivery(@Param('accountRef') accountRef: string) {
    return { delivery: await this.svc.companyDeliveryFor(parseBody(z.string().regex(/^FA-\d{6,}$/), accountRef)) };
  }

  @StaffRoles('dispatch_ops', 'manager')
  @Post('admin/lending/accounts/:accountRef/delivery')
  @HttpCode(201)
  async bookCompanyDelivery(@Param('accountRef') accountRef: string, @Body() body: unknown, @Auth() auth: AccessClaims) {
    const b = parseBody(z.object({ pickup: Place, dropoff: Place, parcel: CompanyParcel.optional() }), body);
    return { delivery: await this.svc.bookCompanyDelivery(auth.sub, parseBody(z.string().regex(/^FA-\d{6,}$/), accountRef), b.pickup, b.dropoff, b.parcel) };
  }

  @StaffRoles('dispatch_ops', 'manager', 'finance')
  @Get('admin/dispatch/jobs')
  async jobs(@Query('status') status?: string) {
    return { jobs: await this.svc.jobs(status ? parseBody(z.enum(['awaiting_payment', 'searching', 'accepted', 'picked_up', 'delivered', 'cancelled']), status) : undefined) };
  }

  @StaffRoles('dispatch_ops', 'manager', 'finance')
  @Get('admin/dispatch/jobs/:ref/events')
  async events(@Param('ref') ref: string) {
    return { events: await this.svc.jobEvents(parseBody(Ref, ref)) };
  }

  @StaffRoles('dispatch_ops', 'manager', 'finance')
  @Get('admin/dispatch/jobs/:ref/photos')
  async photos(@Param('ref') ref: string) {
    return { photos: await this.svc.jobPhotos(parseBody(Ref, ref)) };
  }

  @StaffRoles('dispatch_ops', 'manager', 'finance')
  @Get('admin/dispatch/jobs/:ref/photos/:id')
  async photoFile(@Param('ref') ref: string, @Param('id') id: string, @Res() res: Response) {
    const f = await this.svc.jobPhotoFile(parseBody(Ref, ref), parseBody(z.uuid(), id));
    res.set({ 'content-type': f.contentType, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }).send(f.body);
  }

  /** The prohibited-items list senders confirm. Any signed-in user may read it. */
  @Get('dispatch/prohibited-items')
  prohibited() {
    return this.svc.prohibitedList();
  }

  @StaffRoles('dispatch_ops', 'manager')
  @Put('admin/dispatch/prohibited-items')
  setProhibited(@Body() body: unknown, @Auth() auth: AccessClaims) {
    return this.svc.setProhibitedList(parseBody(ProhibitedList, body).items, auth.sub);
  }

  @StaffRoles('dispatch_ops', 'manager')
  @Post('admin/dispatch/jobs/:ref/cancel')
  @HttpCode(200)
  staffCancel(@Param('ref') ref: string, @Body() body: unknown, @Auth() auth: AccessClaims) {
    return this.svc.cancelByStaff(parseBody(Ref, ref), auth.sub, parseBody(Reason, body).reason);
  }

  @StaffRoles('dispatch_ops', 'manager', 'finance')
  @Get('admin/dispatch/pricing')
  async pricing() {
    return { pricing: asText(await this.svc.currentPricing()) };
  }

  @StaffRoles('manager')
  @Post('admin/dispatch/pricing')
  @HttpCode(201)
  async setPricing(@Body() body: unknown, @Auth() auth: AccessClaims) {
    const id = await this.svc.setPricing(parseBody(Pricing, body), auth.sub);
    return { id };
  }

  @StaffRoles('super_admin')
  @Post('admin/dispatch/pricing/seed-placeholder')
  @HttpCode(201)
  async seed(@Auth() auth: AccessClaims) {
    if (await this.svc.currentPricing()) return { created: false };
    await this.svc.setPricing(PLACEHOLDER_PRICING, auth.sub, true);
    return { created: true };
  }
}
