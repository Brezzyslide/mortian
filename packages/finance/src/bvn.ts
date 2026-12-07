import { createHmac } from 'node:crypto';
import { decrypt, encrypt, hmacSha256, recordAudit, type PoolLike } from '@project/identity';

/** Bumped when the consent wording shown to customers changes; stored with each BVN. */
export const BVN_CONSENT_VERSION = 'bvn-consent-2026-12';

export class BvnError extends Error {
  constructor(
    readonly code: 'invalid_input' | 'bvn_in_use' | 'consent_required' | 'opening_in_progress',
    message?: string,
  ) {
    super(message ?? code);
    this.name = 'BvnError';
  }
}

export interface BvnSummary {
  readonly bvnLast4: string;
  readonly bankName: string;
  readonly accountLast4: string;
  readonly accountName: string | null;
  readonly consentedAt: string;
}

export interface BvnDetails {
  readonly bvn: string;
  readonly bankCode: string;
  readonly accountNumber: string;
}

/**
 * The customer's BVN and the bank account linked to it (strong KYC; needed to open repayment
 * accounts and for credit checks). Encrypted at rest with a key of its own derived from the field
 * key; a keyed hash enforces one BVN per person. Only `reveal` returns the number, and only to send
 * it to the payment provider: nothing shown to staff or customers has more than the last four digits.
 */
export class BvnService {
  private readonly encKey: Buffer;
  private readonly lookupKey: Buffer;

  constructor(
    private readonly pool: PoolLike,
    fieldKey: Buffer,
    private readonly clock: () => Date = () => new Date(),
  ) {
    if (fieldKey.length !== 32) throw new Error('fieldKey must be 32 bytes');
    this.encKey = createHmac('sha256', fieldKey).update('bvn-encryption-v1').digest();
    this.lookupKey = createHmac('sha256', fieldKey).update('bvn-lookup-v1').digest();
  }

  async save(
    personId: string,
    input: { bvn: string; bankCode: string; bankName: string; accountNumber: string; accountName: string | null; consent: boolean },
  ): Promise<BvnSummary> {
    if (!input.consent) throw new BvnError('consent_required', 'Tick the box to agree before we use your BVN');
    const bvn = input.bvn.replace(/\s/g, '');
    if (!/^[0-9]{11}$/.test(bvn) || /^(\d)\1{10}$/.test(bvn)) throw new BvnError('invalid_input', 'A BVN is 11 digits');
    if (!/^[0-9]{10}$/.test(input.accountNumber)) throw new BvnError('invalid_input', 'An account number is 10 digits');
    if (!/^[0-9A-Za-z]{3,10}$/.test(input.bankCode)) throw new BvnError('invalid_input', 'Choose your bank');
    const pending = await this.pool.query(
      `SELECT 1 FROM repayment_account_request r JOIN finance_account f ON f.id = r.finance_account_id WHERE f.person_id = $1 AND r.status = 'pending'`,
      [personId],
    );
    if (pending.rows[0]) throw new BvnError('opening_in_progress', 'We are checking your BVN with the bank. You can change it if that fails.');
    const now = this.clock();
    try {
      await this.pool.query(
        `INSERT INTO customer_bvn (person_id, bvn_enc, bvn_hmac, bvn_last4, bank_code, bank_name, account_number, account_name, consent_version, consented_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)
         ON CONFLICT (person_id) DO UPDATE SET bvn_enc = EXCLUDED.bvn_enc, bvn_hmac = EXCLUDED.bvn_hmac, bvn_last4 = EXCLUDED.bvn_last4,
           bank_code = EXCLUDED.bank_code, bank_name = EXCLUDED.bank_name, account_number = EXCLUDED.account_number, account_name = EXCLUDED.account_name,
           consent_version = EXCLUDED.consent_version, consented_at = EXCLUDED.consented_at, updated_at = EXCLUDED.updated_at`,
        [personId, encrypt(this.encKey, bvn), hmacSha256(this.lookupKey, bvn), bvn.slice(-4), input.bankCode, input.bankName.slice(0, 100), input.accountNumber, input.accountName?.slice(0, 200) ?? null, BVN_CONSENT_VERSION, now],
      );
    } catch (e) {
      if ((e as { constraint?: string }).constraint === 'customer_bvn_bvn_hmac_key') throw new BvnError('bvn_in_use', 'This BVN is already on another account. Call us if it is yours.');
      throw e;
    }
    await recordAudit(this.pool, {
      actorId: personId,
      actorKind: 'person',
      action: 'kyc.bvn_saved',
      subjectType: 'person',
      subjectId: personId,
      details: { bvnLast4: bvn.slice(-4), bankCode: input.bankCode, accountLast4: input.accountNumber.slice(-4), consentVersion: BVN_CONSENT_VERSION },
    });
    return (await this.summary(personId))!;
  }

  async summary(personId: string): Promise<BvnSummary | null> {
    const r = (
      await this.pool.query<{ bvn_last4: string; bank_name: string; account_number: string; account_name: string | null; consented_at: Date }>(
        'SELECT bvn_last4, bank_name, account_number, account_name, consented_at FROM customer_bvn WHERE person_id = $1',
        [personId],
      )
    ).rows[0];
    return r ? { bvnLast4: r.bvn_last4, bankName: r.bank_name, accountLast4: r.account_number.slice(-4), accountName: r.account_name, consentedAt: r.consented_at.toISOString() } : null;
  }

  /** The full BVN, for the payment provider only. Never return it in an API response. */
  async reveal(personId: string): Promise<BvnDetails | null> {
    const r = (await this.pool.query<{ bvn_enc: string; bank_code: string; account_number: string }>('SELECT bvn_enc, bank_code, account_number FROM customer_bvn WHERE person_id = $1', [personId])).rows[0];
    return r ? { bvn: decrypt(this.encKey, r.bvn_enc), bankCode: r.bank_code, accountNumber: r.account_number } : null;
  }
}
