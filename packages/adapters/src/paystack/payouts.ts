import type { Kobo } from '@project/domain';
import {
  AccountNotFoundError,
  InvalidWebhookPayloadError,
  TransferOutcomeUnknownError,
  type Bank,
  type Payouts,
  type TransferOutcome,
  type TransferResult,
} from '../ports.js';
import { paystackNgTransferFee } from '../sandbox/payouts.js';
import { koboNumber, PaystackError, type PaystackClient } from './http.js';
import { readPaystackEvent, type PaystackWebhookKeys } from './webhook.js';

type Headers = Record<string, string | string[] | undefined>;

/**
 * Paystack transfer references must be 16–50 characters of lowercase letters, digits, - and _.
 * Ours (PO-000123) are mapped one to one, so a retry reuses the same reference and Paystack
 * refuses to send it twice.
 */
export const toTransferReference = (payout: string) => {
  const m = /^PO-(\d{6,})$/.exec(payout);
  if (!m) throw new Error(`not a payout reference: ${payout}`);
  return `payout-po-${m[1]}`;
};
export const fromTransferReference = (ref: string): string | null => {
  const m = /^payout-po-(\d{6,})$/.exec(ref);
  return m ? `PO-${m[1]}` : null;
};

const BANKS_TTL_MS = 6 * 60 * 60 * 1000;

/**
 * Rider payouts on Paystack Transfers: List Banks, Resolve Account Number, Create Transfer
 * Recipient (nuban), Initiate Transfer, and transfer.success / failed / reversed webhooks.
 * Docs: https://paystack.com/docs/api/transfer, /docs/api/transfer-recipient, /docs/api/miscellaneous.
 * Transfers OTP must be off ("Confirm transfers before sending"), or transfers wait for an OTP.
 */
export class PaystackPayouts implements Payouts {
  readonly info;
  private bankCache: { at: number; banks: readonly Bank[] } | null = null;

  constructor(
    private readonly client: PaystackClient,
    private readonly keys: PaystackWebhookKeys,
    private readonly clock: () => number = () => Date.now(),
  ) {
    this.info = { port: 'Payouts', provider: 'paystack', mode: client.live ? 'live' : 'sandbox' } as const;
  }

  async banks(): Promise<readonly Bank[]> {
    if (this.bankCache && this.clock() - this.bankCache.at < BANKS_TTL_MS) return this.bankCache.banks;
    const byCode = new Map<string, Bank>();
    let next: string | null | undefined = undefined;
    for (let page = 0; page < 20; page++) {
      const q = new URLSearchParams({ country: 'nigeria', currency: 'NGN', use_cursor: 'true', perPage: '100' });
      if (next) q.set('next', next);
      const r = await this.client.call<{ name?: unknown; code?: unknown; active?: unknown; is_deleted?: unknown }[]>('GET', `/bank?${q}`);
      for (const b of r.data ?? []) {
        if (typeof b.name !== 'string' || typeof b.code !== 'string' || !/^[0-9A-Za-z]{3,10}$/.test(b.code)) continue;
        if (b.active === false || b.is_deleted === true || byCode.has(b.code)) continue;
        byCode.set(b.code, { code: b.code, name: b.name });
      }
      next = r.meta?.next ?? null;
      if (!next) break;
    }
    if (byCode.size === 0) throw new Error('Paystack returned no banks');
    const banks = [...byCode.values()].sort((a, b) => a.name.localeCompare(b.name));
    this.bankCache = { at: this.clock(), banks };
    return banks;
  }

  async resolveAccount(bankCode: string, accountNumber: string): Promise<{ accountName: string }> {
    if (!/^[0-9]{10}$/.test(accountNumber) || !/^[0-9A-Za-z]{3,10}$/.test(bankCode)) throw new AccountNotFoundError();
    try {
      const { data } = await this.client.call<{ account_name?: unknown }>('GET', `/bank/resolve?${new URLSearchParams({ account_number: accountNumber, bank_code: bankCode })}`);
      if (typeof data?.account_name !== 'string' || !data.account_name.trim()) throw new AccountNotFoundError();
      return { accountName: data.account_name.trim() };
    } catch (e) {
      if (e instanceof PaystackError && e.refused) throw new AccountNotFoundError();
      throw e;
    }
  }

  async createRecipient(input: { name: string; bankCode: string; accountNumber: string }): Promise<{ recipientCode: string }> {
    const { data } = await this.client.call<{ recipient_code?: unknown }>('POST', '/transferrecipient', {
      type: 'nuban',
      name: input.name,
      account_number: input.accountNumber,
      bank_code: input.bankCode,
      currency: 'NGN',
    });
    if (typeof data?.recipient_code !== 'string' || !/^RCP_[A-Za-z0-9]+$/.test(data.recipient_code)) throw new Error('Paystack returned no recipient code');
    return { recipientCode: data.recipient_code };
  }

  /**
   * Throws a plain Error when Paystack refused (nothing sent), TransferOutcomeUnknownError when the
   * answer never came (it may have been sent: wait for the webhook).
   */
  async transfer(input: { reference: string; amount: Kobo; recipientCode: string; reason: string }): Promise<TransferResult> {
    let data: { transfer_code?: unknown; status?: unknown; reference?: unknown };
    try {
      ({ data } = await this.client.call<typeof data>('POST', '/transfer', {
        source: 'balance',
        amount: koboNumber(input.amount),
        recipient: input.recipientCode,
        reference: toTransferReference(input.reference),
        reason: input.reason.slice(0, 100),
        currency: 'NGN',
      }));
    } catch (e) {
      if (e instanceof PaystackError && !e.refused) throw new TransferOutcomeUnknownError(e.message);
      throw e;
    }
    if (typeof data?.transfer_code !== 'string') throw new TransferOutcomeUnknownError('Paystack returned no transfer code');
    if (data.status === 'otp') {
      // Created but waiting for an OTP nobody will enter: it expires unsent. Turn transfer OTP off.
      throw new TransferOutcomeUnknownError('Paystack is waiting for a transfer OTP. Turn off "Confirm transfers before sending" in the Paystack dashboard.');
    }
    return { providerTransferId: data.transfer_code };
  }

  transferFee(amount: Kobo): Kobo {
    return paystackNgTransferFee(amount);
  }

  /** transfer.success → succeeded; transfer.failed and transfer.reversed → failed. Other references are not ours. */
  parseWebhook(rawBody: Buffer, headers: Headers): TransferOutcome | null {
    const { event, data } = readPaystackEvent(rawBody, headers, this.keys);
    const status = event === 'transfer.success' ? 'succeeded' : event === 'transfer.failed' || event === 'transfer.reversed' ? 'failed' : null;
    if (!status) return null;
    const ref = data['reference'];
    if (typeof ref !== 'string') throw new InvalidWebhookPayloadError('reference');
    const reference = fromTransferReference(ref);
    if (!reference) return null;
    const code = data['transfer_code'];
    if (typeof code !== 'string' || !/^TRF_[A-Za-z0-9]+$/.test(code)) throw new InvalidWebhookPayloadError('transfer_code');
    return { reference, status, reason: status === 'failed' ? `Paystack: ${event === 'transfer.reversed' ? 'transfer reversed' : 'transfer failed'}` : null, providerEventId: `${event}:${code}` };
  }
}

