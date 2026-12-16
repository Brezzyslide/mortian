import { ArgumentsHost, Body, Catch, Controller, Delete, ExceptionFilter, Get, HttpCode, HttpStatus, Inject, Param, Post, Put } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { DispatchService, ZoneError } from '@project/dispatch';
import type { AccessClaims } from '@project/identity';
import { Auth, StaffRoles } from '../auth/decorators.js';
import { parseBody } from '../http.js';

const STATUS: Record<ZoneError['code'], number> = {
  invalid: HttpStatus.UNPROCESSABLE_ENTITY,
  not_found: HttpStatus.NOT_FOUND,
  stale: HttpStatus.CONFLICT,
};

@Catch(ZoneError)
export class ZoneErrorFilter implements ExceptionFilter {
  catch(err: ZoneError, host: ArgumentsHost): void {
    host.switchToHttp().getResponse<Response>().status(STATUS[err.code]).json({ error: err.code, message: err.message });
  }
}

const Zone = z.object({
  name: z.string().trim().min(3).max(100),
  // [[lat, lng], ...]; checked in full by the service.
  polygon: z.array(z.array(z.number()).length(2)).min(3).max(501),
  sourceNote: z.string().trim().min(5).max(500),
});
const Add = Zone.extend({ kind: z.enum(['restricted', 'service']).default('restricted') });
const Change = Zone.extend({ replacesVersion: z.number().int().min(1) });
const Remove = z.object({ version: z.number().int().min(1), reason: z.string().trim().min(5).max(300) });

/** Delivery zones: service areas (where we deliver) and restricted zones (motorcycles banned). Staff keep both current. */
@Controller('admin/dispatch/zones')
export class ZonesController {
  constructor(@Inject(DispatchService) private readonly svc: DispatchService) {}

  @StaffRoles('dispatch_ops', 'manager', 'finance')
  @Get()
  async list() {
    return { zones: await this.svc.zones.current() };
  }

  @StaffRoles('dispatch_ops', 'manager')
  @Post()
  @HttpCode(201)
  add(@Body() body: unknown, @Auth() auth: AccessClaims) {
    return this.svc.zones.save(auth.sub, parseBody(Add, body));
  }

  @StaffRoles('dispatch_ops', 'manager')
  @Put(':key')
  change(@Param('key') key: string, @Body() body: unknown, @Auth() auth: AccessClaims) {
    const b = parseBody(Change, body);
    return this.svc.zones.save(auth.sub, { ...b, zoneKey: parseBody(z.uuid(), key) });
  }

  @StaffRoles('dispatch_ops', 'manager')
  @Delete(':key')
  @HttpCode(204)
  async remove(@Param('key') key: string, @Body() body: unknown, @Auth() auth: AccessClaims) {
    const b = parseBody(Remove, body);
    await this.svc.zones.remove(auth.sub, parseBody(z.uuid(), key), b.version, b.reason);
  }
}
