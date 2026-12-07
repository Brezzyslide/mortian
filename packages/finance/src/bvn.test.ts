import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AccountCheck, AccountEvent, Collections, OpenAccountResult, RepaymentAccountCustomer } from '@project/adapters';
import { createTestDatabase, type TestDatabase } from '@project/db';
import { BvnError, BvnService } from './bvn.js';
import { CollectionsService } from './collections.js';

let db: TestDatabase;
const fieldKey = randomBytes(32);
let bvns: BvnService;
let now = new Date('2026-12-07T09:00:00Z');
const clock = () => now;

/** A provider like Paystack: validates the BVN, answers later. */
class SlowProvider implements Collections {
  readonly info = { port: 'Collections', provider: 'slow', mode: 'sandbox' } as const;
  readonly needsBvn = true;
  asked: { ref: string; customer: RepaymentAccountCustomer }[] = [];
  answers = new Map<string, AccountCheck>();
  event: AccountEvent | null = null;
  async createVirtualAccount(ref: string, customer: RepaymentAccountCustomer): Promise<OpenAccountResult> {
    this.asked.push({ ref, customer });
    return { status: 'pending', providerReference: `cust-${ref}` };
  }
  async checkVirtualAccount(providerReference: string): Promise<AccountCheck> {
    return this.answers.get(providerReference) ?? { status: 'pending' };
  }
  parseAccountWebhook(): AccountEvent | null {
    return this.event;
  }
  parseWebhook() {
    return null;
  }
}

async function person(phone: string, name: string) {
  return (await db.pool.query<{ id: string }>(`INSERT INTO person (phone, full_name) VALUES ($1, $2) RETURNING id`, [phone, name])).rows[0]!.id;
}
const details = { bvn: '22345678901', bankCode: '058', bankName: 'GTBank', accountNumber: '0123456789', accountName: 'ADA OKAFOR', consent: true };

beforeAll(async () => {
  db = await createTestDatabase();
  bvns = new BvnService(db.pool, fieldKey, clock);
});
afterAll(async () => db?.drop());

describe('BVN', () => {
  it('is stored encrypted, shown as the last four digits, and revealed in full only on request', async () => {
    const p = await person('+2348031110001', 'Ada Okafor');
    expect(await bvns.summary(p)).toBeNull();
    const s = await bvns.save(p, details);
    expect(s).toEqual({ bvnLast4: '8901', bankName: 'GTBank', accountLast4: '6789', accountName: 'ADA OKAFOR', consentedAt: now.toISOString() });
    const row = (await db.pool.query('SELECT * FROM customer_bvn WHERE person_id = $1', [p])).rows[0];
    expect(JSON.stringify(row)).not.toContain('22345678901');
    expect(await bvns.reveal(p)).toEqual({ bvn: '22345678901', bankCode: '058', accountNumber: '0123456789' });
    // Another key cannot read it.
    await expect(new BvnService(db.pool, randomBytes(32)).reveal(p)).rejects.toThrow();
    const audit = (await db.pool.query(`SELECT details FROM audit_event WHERE action = 'kyc.bvn_saved' AND subject_id = $1`, [p])).rows[0];
    expect(JSON.stringify(audit)).not.toContain('22345678901');
  });

  it('needs consent and well-formed numbers; one BVN belongs to one person', async () => {
    const p = await person('+2348031110002', 'Bayo');
    await expect(bvns.save(p, { ...details, consent: false })).rejects.toMatchObject({ code: 'consent_required' });
    for (const bvn of ['1234567890', '123456789012', '1234567890a', '11111111111']) await expect(bvns.save(p, { ...details, bvn })).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(bvns.save(p, { ...details, accountNumber: '12345' })).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(bvns.save(p, details)).rejects.toBeInstanceOf(BvnError);
    await expect(bvns.save(p, details)).rejects.toMatchObject({ code: 'bvn_in_use' });
  });
});

describe('repayment accounts that open later', () => {
  let provider: SlowProvider;
  let svc: CollectionsService;
  beforeAll(() => {
    provider = new SlowProvider();
    svc = new CollectionsService(db.pool, provider, undefined, bvns, clock);
  });

  async function loan(phone: string, withBvn: string | null) {
    const p = await person(phone, 'Chidi Eze');
    if (withBvn) await bvns.save(p, { ...details, bvn: withBvn });
    return { p, fa: await svc.openAccount(p, 'phone_financing') };
  }

  it('refuses without a BVN; with one, asks once and stays "setting up" until the provider has an account', async () => {
    const { fa: noBvn } = await loan('+2348031110003', null);
    await expect(svc.openRepaymentAccount(noBvn.id)).rejects.toMatchObject({ code: 'bvn_required' });

    const { fa } = await loan('+2348031110004', '32345678901');
    const [a, b] = await Promise.all([svc.openRepaymentAccount(fa.id), svc.openRepaymentAccount(fa.id)]);
    expect(a).toEqual({ status: 'setting_up' });
    expect(b).toEqual({ status: 'setting_up' });
    const asked = provider.asked.filter((x) => x.ref === fa.reference);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.customer).toEqual({ fullName: 'Chidi Eze', phone: '+2348031110004', bvn: { bvn: '32345678901', bankCode: '058', accountNumber: '0123456789' } });

    // The BVN cannot change while the provider is checking it.
    const owner = (await db.pool.query('SELECT person_id FROM finance_account WHERE id = $1', [fa.id])).rows[0].person_id;
    await expect(bvns.save(owner, { ...details, bvn: '32345678901' })).rejects.toMatchObject({ code: 'opening_in_progress' });

    // Asked again too soon: no call. Two minutes later: still pending, then ready.
    expect(await svc.refreshRepaymentAccount(fa.id)).toEqual({ status: 'setting_up' });
    now = new Date(now.getTime() + 3 * 60_000);
    provider.answers.set(`cust-${fa.reference}`, { status: 'active', account: { accountNumber: '9930000737', bankName: 'Paystack-Titan', providerReference: `cust-${fa.reference}` } });
    expect(await svc.refreshRepaymentAccount(fa.id)).toMatchObject({ status: 'active', account: { accountNumber: '9930000737' } });
    expect(await svc.repaymentAccount(fa.id)).toMatchObject({ status: 'active' });
    expect((await db.pool.query('SELECT finance_account_id FROM virtual_account WHERE account_number = $1', [`9930000737`])).rows[0].finance_account_id).toBe(fa.id);
  });

  it('a failure from the provider is shown with its reason; after fixing the BVN the customer can retry', async () => {
    const { p, fa } = await loan('+2348031110005', '42345678901');
    await svc.openRepaymentAccount(fa.id);
    await expect(svc.retryRepaymentAccount(fa.id)).rejects.toMatchObject({ code: 'not_failed' });
    provider.event = { providerReference: `cust-${fa.reference}`, outcome: { status: 'failed', reason: 'Account number or BVN is incorrect' } };
    expect(await svc.accountWebhook(Buffer.from('{}'), {})).toEqual({ outcome: 'updated', status: 'failed' });
    expect(await svc.repaymentAccount(fa.id)).toEqual({ status: 'failed', reason: 'Account number or BVN is incorrect' });
    // An event for nobody we know is acknowledged, not acted on.
    provider.event = { providerReference: 'cust-FA-999999', outcome: { status: 'failed', reason: 'x' } };
    expect(await svc.accountWebhook(Buffer.from('{}'), {})).toEqual({ outcome: 'unknown' });

    await bvns.save(p, { ...details, bvn: '52345678901', accountNumber: '0987654321' });
    expect(await svc.retryRepaymentAccount(fa.id)).toEqual({ status: 'setting_up' });
    expect(provider.asked.filter((x) => x.ref === fa.reference).at(-1)!.customer.bvn).toEqual({ bvn: '52345678901', bankCode: '058', accountNumber: '0987654321' });
    // A late failure for the earlier attempt can't undo an account that opened since.
    provider.answers.set(`cust-${fa.reference}`, { status: 'active', account: { accountNumber: '9930000738', bankName: 'Paystack-Titan', providerReference: `cust-${fa.reference}` } });
    provider.event = { providerReference: `cust-${fa.reference}`, outcome: { status: 'check' } };
    expect(await svc.accountWebhook(Buffer.from('{}'), {})).toEqual({ outcome: 'updated', status: 'active' });
    provider.event = { providerReference: `cust-${fa.reference}`, outcome: { status: 'failed', reason: 'late' } };
    expect(await svc.accountWebhook(Buffer.from('{}'), {})).toEqual({ outcome: 'updated', status: 'active' });
  });
});
