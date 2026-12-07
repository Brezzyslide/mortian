import { kobo } from '@project/domain';
import {
  InvalidWebhookPayloadError,
  type AccountCheck,
  type AccountEvent,
  type Collections,
  type IncomingPayment,
  type OpenAccountResult,
  type RepaymentAccountCustomer,
} from '../ports.js';
import type { PaystackClient } from './http.js';
import { payloadKobo, payloadNgn, readPaystackEvent, type PaystackWebhookKeys } from './webhook.js';

export interface PaystackCollectionsOptions {
  /** Paystack customers are keyed by email: each loan gets its own, `<fa-000123>@<this domain>`. */
  readonly emailDomain: string;
  /** Dedicated account bank slug (Fetch Providers). Test mode always uses `test-bank`. */
  readonly preferredBank: string;
}

type Headers = Record<string, string | string[] | undefined>;

/**
 * Paystack's documented test identity. Customers can only be validated with live keys, so in test
 * mode every request uses these values instead of the customer's own.
 * https://paystack.com/docs/payments/dedicated-virtual-accounts (validate customer, test mode)
 */
export const PAYSTACK_TEST_IDENTITY = { bvn: '222222222221', bankCode: '007', accountNumber: '0111111111', firstName: 'Uchenna', lastName: 'Okoro' } as const;

const splitName = (full: string) => {
  const parts = full.trim().split(/\s+/);
  return { first: parts[0] ?? full, last: parts.length > 1 ? parts.slice(1).join(' ') : parts[0] ?? full };
};

/**
 * Loan repayment accounts on Paystack Dedicated Virtual Accounts. One Paystack customer per loan,
 * opened with Assign Dedicated Account (customer, BVN validation and account in one request).
 * Paystack answers later: customeridentification.* and dedicatedaccount.assign.* webhooks, and the
 * account itself is read with Fetch Customer + List Dedicated Accounts. Money in is charge.success
 * on channel dedicated_nuban, matched by the receiving account number.
 * Docs: https://paystack.com/docs/payments/dedicated-virtual-accounts, /docs/api/dedicated-virtual-account.
 */
export class PaystackCollections implements Collections {
  readonly info;
  readonly needsBvn = true;

  constructor(
    private readonly client: PaystackClient,
    private readonly keys: PaystackWebhookKeys,
    private readonly opts: PaystackCollectionsOptions,
  ) {
    this.info = { port: 'Collections', provider: 'paystack', mode: client.live ? 'live' : 'sandbox' } as const;
  }

  emailFor(financeRef: string): string {
    if (!/^FA-\d{6,}$/.test(financeRef)) throw new Error(`not a finance account reference: ${financeRef}`);
    return `${financeRef.toLowerCase()}@${this.opts.emailDomain}`;
  }

  async createVirtualAccount(financeRef: string, customer: RepaymentAccountCustomer): Promise<OpenAccountResult> {
    if (!customer.bvn) throw new Error('Paystack needs the customer’s BVN and linked bank account to open a repayment account');
    if (!customer.phone) throw new Error('Paystack needs the customer’s phone number');
    const email = this.emailFor(financeRef);
    const name = splitName(customer.fullName);
    const id = this.client.live
      ? { bvn: customer.bvn.bvn, bank_code: customer.bvn.bankCode, account_number: customer.bvn.accountNumber, first_name: name.first, last_name: name.last }
      : { bvn: PAYSTACK_TEST_IDENTITY.bvn, bank_code: PAYSTACK_TEST_IDENTITY.bankCode, account_number: PAYSTACK_TEST_IDENTITY.accountNumber, first_name: PAYSTACK_TEST_IDENTITY.firstName, last_name: PAYSTACK_TEST_IDENTITY.lastName };
    await this.client.call('POST', '/dedicated_account/assign', {
      email,
      phone: customer.phone,
      country: 'NG',
      preferred_bank: this.client.live ? this.opts.preferredBank : 'test-bank',
      ...id,
    });
    return { status: 'pending', providerReference: email };
  }

  /** Fetch Customer for the id, then its active dedicated account, if it has one yet. */
  async checkVirtualAccount(providerReference: string): Promise<AccountCheck> {
    const { data: c } = await this.client.call<{ id?: unknown }>('GET', `/customer/${encodeURIComponent(providerReference)}`);
    if (typeof c?.id !== 'number') return { status: 'pending' };
    const { data } = await this.client.call<{ account_number?: unknown; active?: unknown; bank?: { name?: unknown } }[]>(
      'GET',
      `/dedicated_account?${new URLSearchParams({ customer: String(c.id), active: 'true' })}`,
    );
    const a = (data ?? []).find((x) => typeof x.account_number === 'string' && /^[0-9]{10}$/.test(x.account_number) && x.active !== false);
    if (!a) return { status: 'pending' };
    return {
      status: 'active',
      account: { accountNumber: a.account_number as string, bankName: typeof a.bank?.name === 'string' ? a.bank.name : 'Paystack', providerReference },
    };
  }

  /**
   * dedicatedaccount.assign.success → look the account up; dedicatedaccount.assign.failed and
   * customeridentification.failed → failed with Paystack's reason. Events for other customers are not ours.
   */
  parseAccountWebhook(rawBody: Buffer, headers: Headers): AccountEvent | null {
    const { event, data } = readPaystackEvent(rawBody, headers, this.keys);
    if (!['dedicatedaccount.assign.success', 'dedicatedaccount.assign.failed', 'customeridentification.failed'].includes(event)) return null;
    const customer = (data['customer'] ?? {}) as Record<string, unknown>;
    const email = typeof data['email'] === 'string' ? data['email'] : customer['email'];
    if (typeof email !== 'string') return null;
    const providerReference = email.toLowerCase();
    if (!providerReference.endsWith(`@${this.opts.emailDomain}`) || !/^fa-\d{6,}@/.test(providerReference)) return null;
    if (event === 'dedicatedaccount.assign.success') return { providerReference, outcome: { status: 'check' } };
    const reason = typeof data['reason'] === 'string' && data['reason'].trim() ? data['reason'].slice(0, 200) : 'Paystack could not open the account';
    return { providerReference, outcome: { status: 'failed', reason } };
  }

  /** A transfer into a repayment account: charge.success on channel dedicated_nuban. */
  parseWebhook(rawBody: Buffer, headers: Headers): IncomingPayment | null {
    const { event, data } = readPaystackEvent(rawBody, headers, this.keys);
    if (event !== 'charge.success') return null;
    const auth = (data['authorization'] ?? {}) as Record<string, unknown>;
    if (data['channel'] !== 'dedicated_nuban' && auth['channel'] !== 'dedicated_nuban') return null;
    if (data['status'] !== 'success') return null;
    payloadNgn(data['currency']);
    const reference = data['reference'];
    if (typeof reference !== 'string' || !/^[A-Za-z0-9_\-.=]{1,100}$/.test(reference)) throw new InvalidWebhookPayloadError('reference');
    const account = auth['receiver_bank_account_number'];
    if (typeof account !== 'string' || !/^[0-9]{10}$/.test(account)) throw new InvalidWebhookPayloadError('receiver_bank_account_number');
    const when = data['paid_at'] ?? data['paidAt'];
    const paidAt = typeof when === 'string' ? new Date(when) : new Date(NaN);
    if (Number.isNaN(paidAt.getTime())) throw new InvalidWebhookPayloadError('paid_at');
    return { providerReference: reference, virtualAccountNumber: account, amount: kobo(payloadKobo(data['amount'], 'amount')), paidAt, raw: JSON.parse(rawBody.toString('utf8')) as unknown };
  }
}
