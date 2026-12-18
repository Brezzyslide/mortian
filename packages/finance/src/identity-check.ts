import type { Messaging } from '@project/adapters';
import { compareNames, inTransaction, recordAudit, type NameMatch, type PoolLike, type Queryable } from '@project/identity';
import { ID_KINDS, type DocumentKind } from './documents.js';
import { lagosDate } from './schedule.js';

/**
 * Customer ID check (onboarding plan, Plan 3). Before a loan is approved the borrower must have,
 * all accepted by staff:
 *   - an ID (NIN, driver's licence, voter's card or passport) that has not expired,
 *   - the back of that ID, when it has one (licence, voter's card),
 *   - a camera photo of themselves holding the ID,
 *   - proof of address.
 * Staff see the customer's names side by side: profile, as printed on the ID, and as the bank has
 * it. A mismatched ID name is only accepted by a manager with a reason (see CustomerDocumentService.review).
 *
 * An expired ID does not touch running loans: the customer still owes and still pays. It blocks new
 * applications and a change of payout bank account until a current ID is accepted.
 *
 * Out of scope: face match, liveness and NIMC lookup. Staff compare the selfie with the ID photo.
 */

export type IdItem = 'id' | 'id_back' | 'id_selfie' | 'proof_of_address';
export const ID_ITEMS: readonly IdItem[] = ['id', 'id_back', 'id_selfie', 'proof_of_address'];
/** IDs with information on the back. A NIN slip and the passport data page have none. */
export const ID_KINDS_WITH_BACK: readonly DocumentKind[] = ['drivers_licence', 'voters_card'];
const REMINDER_DAYS = [30, 7, 1] as const;
const DAY = 86_400_000;

export type ItemState = 'missing' | 'submitted' | 'rejected' | 'accepted' | 'expired';

export interface IdDocRow {
  id: string;
  kind: DocumentKind;
  status: 'submitted' | 'accepted' | 'rejected';
  expiresOn: string | null;
  nameOnDocument: string | null;
  uploadedAt: Date;
  reviewNote: string | null;
  nameOverrideReason?: string | null;
}

export interface IdentityStatus {
  items: Record<IdItem, { state: ItemState; documentId: string | null; note: string | null }>;
  /** Items still to be accepted, in checklist order. */
  missing: IdItem[];
  /** Everything accepted and current. */
  complete: boolean;
  /** The current accepted ID is past its expiry date. */
  expired: boolean;
  idKind: DocumentKind | null;
  idExpiresOn: string | null;
  names: {
    profile: string | null;
    onId: string | null;
    bank: string | null;
    /** Compared with the profile name. Null when one side is missing. */
    idMatch: NameMatch | null;
    bankMatch: NameMatch | null;
    /** A manager accepted the ID despite a name mismatch, for this reason. */
    overrideReason: string | null;
  };
  /**
   * Outcome of the BVN validation Paystack ran when opening a repayment account: pass or fail only,
   * Paystack returns no name. 'not_run' with the sandbox, which checks nothing.
   */
  bvnCheck: 'passed' | 'failed' | 'pending' | 'not_run';
}

/** The latest document of each kind wins; older ones are history. Rows must be newest first. */
function latestByKind(docs: readonly IdDocRow[]): Map<DocumentKind, IdDocRow> {
  const m = new Map<DocumentKind, IdDocRow>();
  for (const d of docs) if (!m.has(d.kind)) m.set(d.kind, d);
  return m;
}

function stateOf(d: IdDocRow | undefined, today: string): ItemState {
  if (!d) return 'missing';
  if (d.status === 'accepted' && d.expiresOn && d.expiresOn < today) return 'expired';
  return d.status;
}

/**
 * The rules, without the database. `docs` newest first. The ID in force is the most recently
 * uploaded ID of any type, so a customer who replaces a licence with a passport is judged on the passport.
 */
export function evaluateIdentity(
  docs: readonly IdDocRow[],
  names: { profile: string | null; bank: string | null },
  today: string,
): Omit<IdentityStatus, 'bvnCheck'> {
  const latest = latestByKind(docs);
  const idDoc = docs.find((d) => ID_KINDS.includes(d.kind));
  // An accepted, current ID stays in force while a newer upload waits for review.
  const acceptedId = docs.find((d) => ID_KINDS.includes(d.kind) && d.status === 'accepted');
  const inForce = idDoc?.status === 'submitted' && acceptedId && stateOf(acceptedId, today) === 'accepted' ? acceptedId : idDoc;

  const needsBack = inForce ? ID_KINDS_WITH_BACK.includes(inForce.kind) : false;
  const back = latest.get('id_back');
  const selfie = latest.get('id_selfie');
  const poa = latest.get('proof_of_address');
  const item = (d: IdDocRow | undefined) => ({ state: stateOf(d, today), documentId: d?.id ?? null, note: d?.status === 'rejected' ? d.reviewNote : null });

  const items: IdentityStatus['items'] = {
    id: item(inForce),
    // No back needed for this ID type: counts as done.
    id_back: needsBack ? item(back) : { state: 'accepted', documentId: back?.id ?? null, note: null },
    id_selfie: item(selfie),
    proof_of_address: item(poa),
  };
  const missing = ID_ITEMS.filter((k) => items[k].state !== 'accepted');
  const onId = inForce?.nameOnDocument ?? null;
  const cmp = (a: string | null, b: string | null) => (a && b ? compareNames(a, b) : null);
  return {
    items,
    missing,
    complete: missing.length === 0,
    expired: items.id.state === 'expired',
    idKind: inForce?.kind ?? null,
    idExpiresOn: inForce?.expiresOn ?? null,
    names: {
      profile: names.profile,
      onId,
      bank: names.bank,
      idMatch: cmp(names.profile, onId),
      bankMatch: cmp(names.profile, names.bank),
      overrideReason: inForce?.nameOverrideReason ?? null,
    },
  };
}

export class IdentityCheckError extends Error {
  constructor(
    readonly code: 'identity_incomplete' | 'id_expired',
    message: string = code,
  ) {
    super(message);
    this.name = 'IdentityCheckError';
  }
}

const ITEM_TEXT: Record<IdItem, string> = {
  id: 'an accepted, current ID',
  id_back: 'the back of your ID',
  id_selfie: 'a photo of you holding your ID',
  proof_of_address: 'proof of address',
};

export class IdentityCheckService {
  constructor(
    private readonly pool: PoolLike,
    private readonly clock: () => Date = () => new Date(),
    private readonly messaging?: Messaging,
  ) {}

  async status(personId: string, q: Queryable = this.pool): Promise<IdentityStatus> {
    const today = lagosDate(this.clock());
    const docs = await q.query<IdDocRow>(
      `SELECT id, kind, status, to_char(expires_on, 'YYYY-MM-DD') AS "expiresOn", name_on_document AS "nameOnDocument",
              uploaded_at AS "uploadedAt", review_note AS "reviewNote", name_override_reason AS "nameOverrideReason"
         FROM customer_document
        WHERE person_id = $1 AND kind IN ('national_id', 'drivers_licence', 'voters_card', 'passport', 'id_back', 'id_selfie', 'proof_of_address')
        ORDER BY uploaded_at DESC, id DESC`,
      [personId],
    );
    const names = (
      await q.query<{ profile: string | null; bank: string | null }>(
        `SELECT p.full_name AS profile,
                COALESCE(b.account_name, (SELECT a.account_name FROM rider_bank_account a WHERE a.person_id = p.id AND a.replaced_at IS NULL)) AS bank
           FROM person p LEFT JOIN customer_bvn b ON b.person_id = p.id
          WHERE p.id = $1`,
        [personId],
      )
    ).rows[0] ?? { profile: null, bank: null };
    const bvn = (
      await q.query<{ status: string }>(
        // Only Paystack validates the BVN; the sandbox opens accounts without checking anything.
        `SELECT r.status FROM repayment_account_request r JOIN finance_account f ON f.id = r.finance_account_id
          WHERE f.person_id = $1 AND r.provider = 'paystack' ORDER BY r.updated_at DESC LIMIT 1`,
        [personId],
      )
    ).rows[0]?.status;
    const bvnCheck = bvn === 'active' ? 'passed' : bvn === 'failed' ? 'failed' : bvn === 'pending' ? 'pending' : 'not_run';
    return { ...evaluateIdentity(docs.rows, names, today), bvnCheck };
  }

  /** New applications: refused while the ID in force has expired. */
  async assertCanApply(personId: string, q: Queryable = this.pool): Promise<void> {
    const { rows } = await q.query<{ expired: boolean }>('SELECT person_id_expired($1, $2::date) AS expired', [personId, lagosDate(this.clock())]);
    if (rows[0]?.expired) throw new IdentityCheckError('id_expired', 'Your ID has expired. Upload your renewed ID before applying.');
  }

  /** Loan approval: every item accepted and current. */
  async assertReadyForApproval(personId: string, q: Queryable = this.pool): Promise<void> {
    const s = await this.status(personId, q);
    if (s.expired) throw new IdentityCheckError('id_expired', "The customer's ID has expired");
    if (!s.complete) throw new IdentityCheckError('identity_incomplete', `Still needed: ${s.missing.map((m) => ITEM_TEXT[m]).join(', ')}`);
    // The profile name may have been set (or changed) after the ID was accepted.
    if ((s.names.idMatch ?? 'mismatch') === 'mismatch' && !s.names.overrideReason) {
      throw new IdentityCheckError('identity_incomplete', 'The name on the ID does not match the profile name. A manager must accept the ID with a reason.');
    }
  }

  /** Nightly: remind customers 30, 7 and 1 days before their accepted ID expires. Running loans are not touched. */
  async runDaily(): Promise<{ reminders: number }> {
    if (!this.messaging) return { reminders: 0 };
    const now = this.clock();
    let reminders = 0;
    for (const days of REMINDER_DAYS) {
      const target = lagosDate(new Date(now.getTime() + days * DAY));
      const { rows } = await this.pool.query<{ id: string; person_id: string; kind: string; phone: string; expires_on: string }>(
        `SELECT d.id, d.person_id, d.kind, p.phone, to_char(d.expires_on, 'YYYY-MM-DD') AS expires_on
           FROM customer_document d JOIN person p ON p.id = d.person_id
          WHERE d.status = 'accepted' AND d.expires_on = $1::date AND d.kind IN ('national_id', 'drivers_licence', 'voters_card', 'passport')
            AND p.phone IS NOT NULL
            AND EXISTS (SELECT 1 FROM finance_account f WHERE f.person_id = d.person_id)
            AND NOT EXISTS (SELECT 1 FROM rider r WHERE r.person_id = d.person_id AND r.status = 'active' AND d.kind = 'drivers_licence')
            AND NOT EXISTS (SELECT 1 FROM document_expiry_reminder x WHERE x.document_id = d.id AND x.days_before = $2)`,
        [target, days],
      );
      for (const d of rows) {
        // Record first: a reminder is better missed than sent twice on a retry.
        const sent = await inTransaction(this.pool, async (tx) => {
          const ins = await tx.query('INSERT INTO document_expiry_reminder (document_id, days_before, sent_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [d.id, days, now]);
          if (!ins.rowCount) return false;
          await recordAudit(tx, { actorId: null, actorKind: 'system', action: 'identity.expiry_reminder', subjectType: 'customer_document', subjectId: d.id, details: { days } });
          return true;
        });
        if (!sent) continue;
        // In the app (push and inbox), not SMS: a reminder to the customer, not a notice.
        await this.messaging.send('push', d.person_id, 'push_id_expiring', { document: d.kind, expiresOn: d.expires_on, days: String(days) }).catch(() => undefined);
        reminders++;
      }
    }
    return { reminders };
  }
}
