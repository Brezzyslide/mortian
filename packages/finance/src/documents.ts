import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { DocumentStore } from '@project/adapters';
import { compareNames, encrypt, inTransaction, recordAudit, type PoolLike } from '@project/identity';

export const DOCUMENT_KINDS = [
  'national_id',
  'drivers_licence',
  'voters_card',
  'passport',
  'proof_of_address',
  'other',
  'id_back',
  'id_selfie',
  'purchase_quote',
  'school_invoice',
  'cac_certificate',
  'motorcycle_insurance',
  'vehicle_licence',
  'roadworthiness',
  'bike_front',
  'bike_left',
  'bike_right',
  'bike_tyres',
  'bike_with_rider',
] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

/** Belong to one loan application (a quote, a school's bill), not to the person. */
export const APPLICATION_KINDS: readonly DocumentKind[] = ['purchase_quote', 'school_invoice', 'cac_certificate'];
/** Proof of identity. Carries the name as printed, compared with the customer's other names. */
export const ID_KINDS: readonly DocumentKind[] = ['national_id', 'drivers_licence', 'voters_card', 'passport'];
/** Photos taken in the app's guided camera step, never chosen from the gallery. */
export const CAMERA_KINDS: readonly DocumentKind[] = ['bike_front', 'bike_left', 'bike_right', 'bike_tyres', 'bike_with_rider', 'id_selfie'];
/** Documents that carry an expiry date; it is required at upload. */
export const EXPIRING_KINDS: readonly DocumentKind[] = ['drivers_licence', 'motorcycle_insurance', 'vehicle_licence', 'roadworthiness', 'passport'];
/** Documents whose own number is recorded (sealed; staff see the last 4). */
export const NUMBERED_KINDS: readonly DocumentKind[] = ['national_id', 'drivers_licence', 'voters_card', 'passport', 'motorcycle_insurance', 'vehicle_licence'];
/** Number formats where the document has a fixed one: NIN 11 digits, passport a letter and 8 digits, voter's card VIN 19 characters. */
const NUMBER_FORMAT: Partial<Record<DocumentKind, { re: RegExp; hint: string }>> = {
  national_id: { re: /^\d{11}$/, hint: 'Your NIN has 11 digits' },
  passport: { re: /^[A-Z]\d{8}$/, hint: 'A passport number is a letter and 8 digits, e.g. A12345678' },
  voters_card: { re: /^[A-Z0-9]{19}$/, hint: "The VIN on a voter's card has 19 letters and numbers" },
};
/** A camera photo must reach us within this long of being taken, so an old photo cannot be passed off as new. */
export const MAX_CAPTURE_AGE_MS = 15 * 60_000;

export interface UploadMeta {
  /** The document's own number (licence number, policy number). */
  number?: string | null;
  /** YYYY-MM-DD. */
  expiresOn?: string | null;
  /** Camera photos: when and where the phone took it. */
  capture?: { at: Date; lat: number; lng: number } | null;
  /** IDs: the name exactly as printed. */
  nameOnDocument?: string | null;
  /** Application documents: the customer's own open application it belongs to. */
  financeAccountId?: string | null;
}
export const MAX_DOCUMENT_BYTES = 8 * 1024 * 1024;
/** Uploads a customer can have waiting for review at once; stops one account filling the bucket. */
export const MAX_PENDING_DOCUMENTS = 16;

export class DocumentError extends Error {
  constructor(
    readonly code:
      | 'not_found'
      | 'unsupported_type'
      | 'too_large'
      | 'empty'
      | 'duplicate'
      | 'too_many_pending'
      | 'already_reviewed'
      | 'own_document'
      | 'invalid_details'
      | 'camera_required'
      | 'name_mismatch',
    message?: string,
  ) {
    super(message ?? code);
  }
}

/**
 * The file type comes from the bytes, never from what the client says. Only JPEG, PNG and PDF
 * are accepted.
 */
export function sniffType(body: Buffer): 'image/jpeg' | 'image/png' | 'application/pdf' | null {
  if (body.length >= 3 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff) return 'image/jpeg';
  if (body.length >= 8 && body.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (body.length >= 5 && body.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  return null;
}

export interface CustomerDocument {
  id: string;
  kind: DocumentKind;
  contentType: string;
  sizeBytes: number;
  status: 'submitted' | 'accepted' | 'rejected' | 'replaced';
  replacedAt: Date | null;
  uploadedAt: Date;
  reviewedAt: Date | null;
  reviewNote: string | null;
  numberLast4: string | null;
  expiresOn: string | null;
  capturedAt: Date | null;
  captureLat: number | null;
  captureLng: number | null;
  nameOnDocument: string | null;
  nameOverrideReason: string | null;
  financeAccountId: string | null;
}

const COLUMNS = `id, kind, content_type AS "contentType", size_bytes AS "sizeBytes", status, uploaded_at AS "uploadedAt",
                 reviewed_at AS "reviewedAt", review_note AS "reviewNote", replaced_at AS "replacedAt",
                 number_last4 AS "numberLast4", to_char(expires_on, 'YYYY-MM-DD') AS "expiresOn",
                 captured_at AS "capturedAt", capture_lat AS "captureLat", capture_lng AS "captureLng",
                 name_on_document AS "nameOnDocument", name_override_reason AS "nameOverrideReason",
                 finance_account_id AS "financeAccountId"`;

const lagosDay = (d: Date) => new Date(d.getTime() + 3_600_000).toISOString().slice(0, 10);

/**
 * ID and supporting documents. Files go to a dedicated, encrypted store (not the contracts
 * archive, which locks files for years). The database keeps the hash, so a file can be checked
 * against what was reviewed.
 */
export class CustomerDocumentService {
  private readonly numberKey: Buffer | null;

  constructor(
    private readonly pool: PoolLike,
    private readonly store: DocumentStore,
    private readonly clock: () => Date = () => new Date(),
    /** The field key; document numbers are sealed with a key derived from it. */
    fieldKey: string | Buffer | null = null,
  ) {
    this.numberKey = fieldKey ? createHmac('sha256', fieldKey).update('document-number-encryption-v1').digest() : null;
  }

  /** Checks what came with the file, before anything is stored. */
  private checkMeta(kind: DocumentKind, meta: UploadMeta, contentType: string) {
    const now = this.clock();
    if (kind === 'other') throw new DocumentError('invalid_details', 'Choose which document this is');
    const number = meta.number?.replace(/\s+/g, '').toUpperCase() || null;
    if (NUMBERED_KINDS.includes(kind) && !number) throw new DocumentError('invalid_details', 'Enter the number printed on the document');
    if (number && !/^[A-Z0-9/-]{4,30}$/.test(number)) throw new DocumentError('invalid_details', 'Enter the number exactly as printed (letters, numbers, - and /)');
    const format = NUMBER_FORMAT[kind];
    if (number && format && !format.re.test(number)) throw new DocumentError('invalid_details', format.hint);
    const nameOnDocument = meta.nameOnDocument?.replace(/\s+/g, ' ').trim() || null;
    if (ID_KINDS.includes(kind) && (!nameOnDocument || nameOnDocument.length < 3)) throw new DocumentError('invalid_details', 'Enter your name exactly as it is printed on the document');
    if (nameOnDocument && !ID_KINDS.includes(kind)) throw new DocumentError('invalid_details', 'Only an ID carries a name');
    if (nameOnDocument && nameOnDocument.length > 120) throw new DocumentError('invalid_details', 'That name is too long');
    if (number && !this.numberKey) throw new Error('Document numbers need the field key configured');

    let expiresOn: string | null = null;
    if (EXPIRING_KINDS.includes(kind)) {
      if (!meta.expiresOn || !/^\d{4}-\d{2}-\d{2}$/.test(meta.expiresOn) || Number.isNaN(Date.parse(meta.expiresOn))) {
        throw new DocumentError('invalid_details', 'Enter the expiry date printed on the document');
      }
      if (meta.expiresOn < lagosDay(now)) throw new DocumentError('invalid_details', 'This document has expired. Upload one that is still valid');
      expiresOn = meta.expiresOn;
    } else if (meta.expiresOn) {
      throw new DocumentError('invalid_details', 'This document has no expiry date');
    }

    let capture: UploadMeta['capture'] = null;
    if (CAMERA_KINDS.includes(kind)) {
      const c = meta.capture;
      if (!c || Number.isNaN(c.at.getTime()) || !Number.isFinite(c.lat) || !Number.isFinite(c.lng)) {
        throw new DocumentError('camera_required', 'Take this photo with the camera in the app, with location on');
      }
      if (contentType === 'application/pdf') throw new DocumentError('unsupported_type', 'Take a photo');
      const age = now.getTime() - c.at.getTime();
      // A phone clock can run a little fast; a photo from the future or more than 15 minutes old is refused.
      if (age < -2 * 60_000 || age > MAX_CAPTURE_AGE_MS) throw new DocumentError('camera_required', 'Take the photo again now, in the app');
      if (Math.abs(c.lat) > 90 || Math.abs(c.lng) > 180) throw new DocumentError('camera_required', 'Turn location on and take the photo again');
      capture = c;
    } else if (meta.capture) {
      throw new DocumentError('invalid_details', 'Only camera photos carry a location');
    }
    return { number, expiresOn, capture, nameOnDocument };
  }

  async upload(personId: string, kind: DocumentKind, body: Buffer, meta: UploadMeta = {}): Promise<CustomerDocument> {
    if (body.length === 0) throw new DocumentError('empty');
    if (body.length > MAX_DOCUMENT_BYTES) throw new DocumentError('too_large', 'Files can be at most 8 MB');
    const contentType = sniffType(body);
    if (!contentType) throw new DocumentError('unsupported_type', 'Upload a photo (JPEG or PNG) or a PDF');
    const { number, expiresOn, capture, nameOnDocument } = this.checkMeta(kind, meta, contentType);
    const sha256 = createHash('sha256').update(body).digest('hex');

    const pending = await this.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM customer_document WHERE person_id = $1 AND status = 'submitted'`, [personId]);
    if (pending.rows[0]!.n >= MAX_PENDING_DOCUMENTS) throw new DocumentError('too_many_pending', 'Wait for your documents to be reviewed before adding more');
    const faId = meta.financeAccountId ?? null;
    if (APPLICATION_KINDS.includes(kind) !== (faId !== null)) {
      throw new DocumentError('invalid_details', faId ? 'Only a quote, school bill or CAC certificate belongs to an application' : 'Say which application this is for');
    }
    if (faId) {
      const fa = await this.pool.query<{ status: string }>('SELECT status FROM finance_account WHERE id = $1 AND person_id = $2', [faId, personId]);
      if (!fa.rows[0]) throw new DocumentError('not_found', 'Application not found');
      if (fa.rows[0].status !== 'applied') throw new DocumentError('invalid_details', 'This application has been decided; documents can no longer be added');
    }
    const dup = await this.pool.query('SELECT 1 FROM customer_document WHERE person_id = $1 AND sha256 = $2', [personId, sha256]);
    if (dup.rows[0]) throw new DocumentError('duplicate', 'You have already uploaded this file');

    // Key carries no personal data: person id and a random id only.
    const ext = contentType === 'application/pdf' ? 'pdf' : contentType === 'image/png' ? 'png' : 'jpg';
    const key = `kyc/${personId}/${randomUUID()}.${ext}`;
    await this.store.put(key, body, contentType);
    const now = this.clock();
    try {
      return await inTransaction(this.pool, async (tx) => {
        // Serialise uploads per customer, so two at once cannot both stay pending.
        await tx.query('SELECT 1 FROM person WHERE id = $1 FOR UPDATE', [personId]);
        const id = randomUUID();
        const replaced =
          kind === 'other'
            ? []
            : (
                await tx.query<{ id: string }>(
                  `UPDATE customer_document SET status = 'replaced', replaced_by = $3, replaced_at = $4
                    WHERE person_id = $1 AND kind = $2 AND status = 'submitted' AND finance_account_id IS NOT DISTINCT FROM $5 RETURNING id`,
                  [personId, kind, id, now, faId],
                )
              ).rows;
        // The old row leaves 'submitted' first (one pending per type); its pointer to the new
        // row is checked at commit.
        const { rows } = await tx.query<CustomerDocument>(
          `INSERT INTO customer_document (id, person_id, kind, content_type, size_bytes, sha256, storage_key, uploaded_at,
                                          number_enc, number_last4, expires_on, captured_at, capture_lat, capture_lng, name_on_document, finance_account_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16) RETURNING ${COLUMNS}`,
          [
            id,
            personId,
            kind,
            contentType,
            body.length,
            sha256,
            key,
            now,
            number ? encrypt(this.numberKey!, number) : null,
            number ? number.slice(-4) : null,
            expiresOn,
            capture?.at ?? null,
            capture?.lat ?? null,
            capture?.lng ?? null,
            nameOnDocument,
            faId,
          ],
        );
        await recordAudit(tx, {
          actorId: personId,
          actorKind: 'person',
          action: 'document.uploaded',
          subjectType: 'customer_document',
          subjectId: id,
          // The number itself never goes in the audit log.
          details: { kind, sha256, expiresOn, ...(capture ? { capturedAt: capture.at.toISOString() } : {}), ...(replaced.length ? { replaces: replaced.map((r) => r.id) } : {}) },
        });
        return rows[0]!;
      });
    } catch (e) {
      // A double tap can race past the duplicate check; the unique index decides.
      if ((e as { code?: string }).code === '23505') throw new DocumentError('duplicate', 'You have already uploaded this file');
      throw e;
    }
  }

  /** Customers do not see uploads they have replaced; staff do. */
  async forPerson(personId: string, opts: { includeReplaced?: boolean } = {}): Promise<CustomerDocument[]> {
    const { rows } = await this.pool.query<CustomerDocument>(
      `SELECT ${COLUMNS} FROM customer_document WHERE person_id = $1 ${opts.includeReplaced ? '' : "AND status <> 'replaced'"} ORDER BY uploaded_at DESC`,
      [personId],
    );
    return rows;
  }

  /** Staff: the file itself, checked against the hash recorded at upload. */
  async file(documentId: string, staffId: string): Promise<{ body: Buffer; contentType: string; kind: string }> {
    const { rows } = await this.pool.query<{ storage_key: string; sha256: string; content_type: string; kind: string }>(
      'SELECT storage_key, sha256, content_type, kind FROM customer_document WHERE id = $1',
      [documentId],
    );
    const d = rows[0];
    if (!d) throw new DocumentError('not_found');
    const body = await this.store.get(d.storage_key);
    if (createHash('sha256').update(body).digest('hex') !== d.sha256) throw new Error(`Stored file for document ${documentId} does not match its hash`);
    // Who looked at whose ID is recorded.
    await recordAudit(this.pool, { actorId: staffId, actorKind: 'person', action: 'document.viewed', subjectType: 'customer_document', subjectId: documentId });
    return { body, contentType: d.content_type, kind: d.kind };
  }

  /**
   * Accept or reject a document. Accepting an ID whose printed name does not match the customer's
   * name needs a manager and a reason of at least 10 characters: otherwise it may be someone else's.
   */
  async review(
    documentId: string,
    staffId: string,
    decision: 'accepted' | 'rejected',
    note: string | null,
    opts: { reviewerRoles?: readonly string[]; overrideReason?: string | null } = {},
  ): Promise<CustomerDocument> {
    const d = (
      await this.pool.query<{ person_id: string; status: string; kind: DocumentKind; name_on_document: string | null; full_name: string | null }>(
        'SELECT d.person_id, d.status, d.kind, d.name_on_document, p.full_name FROM customer_document d JOIN person p ON p.id = d.person_id WHERE d.id = $1',
        [documentId],
      )
    ).rows[0];
    if (!d) throw new DocumentError('not_found');
    if (d.person_id === staffId) throw new DocumentError('own_document', 'Staff cannot review their own documents');
    if (d.status !== 'submitted') throw new DocumentError('already_reviewed');
    if (decision === 'rejected' && (!note || note.trim().length < 5)) throw new DocumentError('empty', 'Say why it was rejected, so the customer can fix it');
    let override: string | null = null;
    // With no profile name yet there is nothing to compare; loan approval checks again once there is.
    if (decision === 'accepted' && ID_KINDS.includes(d.kind) && d.name_on_document && d.full_name && compareNames(d.full_name, d.name_on_document) === 'mismatch') {
      const reason = opts.overrideReason?.trim() ?? '';
      if (!opts.reviewerRoles?.includes('manager') || reason.length < 10) {
        throw new DocumentError('name_mismatch', `The name on this ID (${d.name_on_document}) does not match ${d.full_name}. Only a manager can accept it, with a reason.`);
      }
      override = reason;
    }
    const { rows } = await this.pool.query<CustomerDocument>(
      `UPDATE customer_document SET status = $2, reviewed_by = $3, reviewed_at = $4, review_note = $5, name_override_reason = $6
        WHERE id = $1 AND status = 'submitted' RETURNING ${COLUMNS}`,
      [documentId, decision, staffId, this.clock(), note, override],
    );
    if (!rows[0]) throw new DocumentError('already_reviewed');
    await recordAudit(this.pool, {
      actorId: staffId,
      actorKind: 'person',
      action: `document.${decision}`,
      subjectType: 'customer_document',
      subjectId: documentId,
      details: { note, ...(override ? { nameOverride: override } : {}) },
    });
    return rows[0];
  }
}
