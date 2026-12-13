import {
  ArgumentsHost,
  Body,
  Catch,
  Controller,
  ExceptionFilter,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  Res,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import pg from 'pg';
import { CustomerDocumentService, DOCUMENT_KINDS, DocumentError, IdentityCheckError, IdentityCheckService } from '@project/finance';
import type { AccessClaims } from '@project/identity';
import { Auth, StaffRoles } from '../auth/decorators.js';
import { parseBody } from '../http.js';
import { PG_POOL } from '../infra.module.js';

const STATUS: Record<DocumentError['code'], number> = {
  not_found: HttpStatus.NOT_FOUND,
  unsupported_type: HttpStatus.UNSUPPORTED_MEDIA_TYPE,
  too_large: HttpStatus.PAYLOAD_TOO_LARGE,
  empty: HttpStatus.BAD_REQUEST,
  duplicate: HttpStatus.CONFLICT,
  too_many_pending: HttpStatus.TOO_MANY_REQUESTS,
  already_reviewed: HttpStatus.CONFLICT,
  own_document: HttpStatus.FORBIDDEN,
  invalid_details: HttpStatus.UNPROCESSABLE_ENTITY,
  camera_required: HttpStatus.UNPROCESSABLE_ENTITY,
  name_mismatch: HttpStatus.FORBIDDEN,
};

@Catch(DocumentError)
export class DocumentErrorFilter implements ExceptionFilter {
  catch(err: DocumentError, host: ArgumentsHost): void {
    host.switchToHttp().getResponse<Response>().status(STATUS[err.code] ?? 400).json({ error: err.code, message: err.message });
  }
}

@Catch(IdentityCheckError)
export class IdentityCheckErrorFilter implements ExceptionFilter {
  catch(err: IdentityCheckError, host: ArgumentsHost): void {
    host.switchToHttp().getResponse<Response>().status(HttpStatus.CONFLICT).json({ error: err.code, message: err.message });
  }
}

const Kind = z.object({
  kind: z.enum(DOCUMENT_KINDS),
  /** For a quote, school bill or CAC certificate: the reference of the customer's own application. */
  application: z.string().regex(/^[A-Z]{2}-\d{6,}$/).optional(),
});
/**
 * Details travel in headers, not the query string: query strings end up in access logs, and a
 * licence number must not. Header values are plain ASCII.
 */
const Meta = z.object({
  'x-document-number': z.string().max(40).optional(),
  'x-document-expires': z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  'x-capture-at': z.iso.datetime({ offset: true }).optional(),
  'x-capture-lat': z.coerce.number().min(-90).max(90).optional(),
  'x-capture-lng': z.coerce.number().min(-180).max(180).optional(),
  /** The name as printed on an ID, percent-encoded (encodeURIComponent) so accented names survive a header. */
  'x-document-name': z
    .string()
    .max(600)
    .transform((v, ctx) => {
      try {
        return decodeURIComponent(v);
      } catch {
        ctx.addIssue({ code: 'custom', message: 'x-document-name must be percent-encoded' });
        return z.NEVER;
      }
    })
    .optional(),
});
export const Review = z.object({
  decision: z.enum(['accepted', 'rejected']),
  note: z.string().trim().max(500).nullable().optional(),
  /** Accepting an ID whose name does not match: managers only, with this reason. */
  nameOverrideReason: z.string().trim().max(500).nullable().optional(),
});

@Controller()
export class DocumentsController {
  constructor(
    @Inject(CustomerDocumentService) private readonly docs: CustomerDocumentService,
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    @Inject(IdentityCheckService) private readonly identity: IdentityCheckService,
  ) {}

  /** The raw file is the body (image/jpeg, image/png or application/pdf, up to 8 MB). */
  @Post('me/documents')
  @HttpCode(201)
  async upload(@Query() query: unknown, @Headers() headers: unknown, @Body() body: unknown, @Auth() auth: AccessClaims) {
    if (auth.kind !== 'customer') throw new ForbiddenException();
    const { kind, application } = parseBody(Kind, query);
    const m = parseBody(Meta, headers);
    let financeAccountId: string | null = null;
    if (application) {
      const fa = await this.pool.query<{ id: string }>('SELECT id FROM finance_account WHERE reference = $1 AND person_id = $2', [application, auth.sub]);
      if (!fa.rows[0]) throw new NotFoundException({ error: 'not_found', message: 'Application not found' });
      financeAccountId = fa.rows[0].id;
    }
    if (!Buffer.isBuffer(body)) throw new UnsupportedMediaTypeException({ error: 'unsupported_type', message: 'Send the file as image/jpeg, image/png or application/pdf' });
    const capture =
      m['x-capture-at'] !== undefined || m['x-capture-lat'] !== undefined || m['x-capture-lng'] !== undefined
        ? { at: new Date(m['x-capture-at'] ?? NaN), lat: m['x-capture-lat'] ?? NaN, lng: m['x-capture-lng'] ?? NaN }
        : null;
    return this.docs.upload(auth.sub, kind, body, {
      number: m['x-document-number'] ?? null,
      expiresOn: m['x-document-expires'] ?? null,
      capture,
      nameOnDocument: m['x-document-name'] ?? null,
      financeAccountId,
    });
  }

  @Get('me/documents')
  async mine(@Auth() auth: AccessClaims) {
    if (auth.kind !== 'customer') throw new ForbiddenException();
    return { documents: await this.docs.forPerson(auth.sub) };
  }

  /** The customer's own ID checklist. */
  @Get('me/identity')
  async myIdentity(@Auth() auth: AccessClaims) {
    if (auth.kind !== 'customer') throw new ForbiddenException();
    return this.identity.status(auth.sub);
  }

  /** The account holder's ID checklist with their names side by side, for underwriting. */
  @StaffRoles('underwriter', 'manager')
  @Get('admin/lending/accounts/:reference/identity')
  async identityForAccount(@Param('reference') reference: string) {
    const { rows } = await this.pool.query<{ person_id: string }>('SELECT person_id FROM finance_account WHERE reference = $1', [reference]);
    if (!rows[0]) throw new NotFoundException();
    return this.identity.status(rows[0].person_id);
  }

  /** The documents of the account holder, for underwriting. */
  @StaffRoles('underwriter', 'manager')
  @Get('admin/lending/accounts/:reference/documents')
  async forAccount(@Param('reference') reference: string) {
    const { rows } = await this.pool.query<{ person_id: string }>('SELECT person_id FROM finance_account WHERE reference = $1', [reference]);
    if (!rows[0]) throw new NotFoundException();
    return { documents: await this.docs.forPerson(rows[0].person_id, { includeReplaced: true }) };
  }

  /** Streams the file. Every view is audited; nothing is cached. */
  @StaffRoles('underwriter', 'manager')
  @Get('admin/documents/:id/file')
  async file(@Param('id') id: string, @Auth() auth: AccessClaims, @Res() res: Response) {
    const f = await this.docs.file(parseBody(z.uuid(), id), auth.sub);
    res.setHeader('content-type', f.contentType);
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('content-disposition', `inline; filename="${f.kind}-${id}.${f.contentType === 'application/pdf' ? 'pdf' : f.contentType === 'image/png' ? 'png' : 'jpg'}"`);
    // A PDF opened directly must not run anything on our origin.
    res.setHeader('content-security-policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox");
    res.send(f.body);
  }

  @StaffRoles('underwriter', 'manager')
  @Post('admin/documents/:id/review')
  @HttpCode(200)
  async review(@Param('id') id: string, @Body() body: unknown, @Auth() auth: AccessClaims) {
    const b = parseBody(Review, body);
    return this.docs.review(parseBody(z.uuid(), id), auth.sub, b.decision, b.note ?? null, {
      reviewerRoles: auth.roles,
      overrideReason: b.nameOverrideReason ?? null,
    });
  }
}
