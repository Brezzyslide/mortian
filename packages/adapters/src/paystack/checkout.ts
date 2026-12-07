import { kobo, type Kobo } from '@project/domain';
import {
  InvalidWebhookPayloadError,
  RefundRejectedError,
  type ChargePaid,
  type Checkout,
  type CheckoutCharge,
  type RefundOutcome,
} from '../ports.js';
import { koboNumber, PaystackError, type PaystackClient } from './http.js';
import { payloadKobo, payloadNgn, readPaystackEvent, type PaystackWebhookKeys } from './webhook.js';

export interface PaystackCheckoutOptions {
  /**
   * Paystack requires an email to start a payment; our customers sign in by phone. Builds the
   * address sent to Paystack (receipts go there), e.g. `2348012345678@customers.example.ng`.
   */
  readonly customerEmail: (phone: string) => string;
  /** Where Paystack sends the customer back after paying. Paystack adds ?reference=… */
  readonly callbackUrl?: (reference: string) => string | undefined;
}

type Headers = Record<string, string | string[] | undefined>;
const OUR_REFERENCE = /^[A-Za-z0-9.=-]{1,100}$/;

/**
 * Checkout on Paystack: Initialize Transaction for one-off payments (delivery fares, commission
 * owed), charge.success to confirm, Create Refund to give money back.
 * Docs: https://paystack.com/docs/api/transaction, /docs/api/refund, /docs/payments/webhooks.
 */
export class PaystackCheckout implements Checkout {
  readonly info;

  constructor(
    private readonly client: PaystackClient,
    private readonly keys: PaystackWebhookKeys,
    private readonly opts: PaystackCheckoutOptions,
  ) {
    this.info = { port: 'Checkout', provider: 'paystack', mode: client.live ? 'live' : 'sandbox' } as const;
  }

  async createCharge(input: { reference: string; amount: Kobo; customerPhone: string; description: string }): Promise<CheckoutCharge> {
    if (!OUR_REFERENCE.test(input.reference)) throw new Error(`reference not accepted by Paystack: ${input.reference}`);
    const callback = this.opts.callbackUrl?.(input.reference);
    const { data } = await this.client.call<{ authorization_url?: unknown; reference?: unknown }>('POST', '/transaction/initialize', {
      email: this.opts.customerEmail(input.customerPhone),
      amount: koboNumber(input.amount),
      currency: 'NGN',
      reference: input.reference,
      channels: ['card', 'bank_transfer', 'ussd', 'bank'],
      metadata: { description: input.description },
      ...(callback ? { callback_url: callback } : {}),
    });
    if (data?.reference !== input.reference) throw new Error('Paystack returned a different reference');
    if (typeof data.authorization_url !== 'string' || !data.authorization_url.startsWith('https://')) throw new Error('Paystack returned no checkout link');
    return { reference: input.reference, payUrl: data.authorization_url };
  }

  /** charge.success for a checkout payment. Transfers into dedicated accounts belong to collections. */
  parseWebhook(rawBody: Buffer, headers: Headers): ChargePaid | null {
    const { event, data } = readPaystackEvent(rawBody, headers, this.keys);
    if (event !== 'charge.success') return null;
    const auth = (data['authorization'] ?? {}) as Record<string, unknown>;
    if (data['channel'] === 'dedicated_nuban' || auth['channel'] === 'dedicated_nuban') return null;
    if (data['status'] !== 'success') return null;
    payloadNgn(data['currency']);
    const reference = data['reference'];
    if (typeof reference !== 'string' || !OUR_REFERENCE.test(reference)) throw new InvalidWebhookPayloadError('reference');
    const id = data['id'];
    if (typeof id !== 'number' || !Number.isSafeInteger(id)) throw new InvalidWebhookPayloadError('id');
    const when = data['paid_at'] ?? data['paidAt'];
    const paidAt = typeof when === 'string' ? new Date(when) : new Date(NaN);
    if (Number.isNaN(paidAt.getTime())) throw new InvalidWebhookPayloadError('paid_at');
    return { reference, amount: kobo(payloadKobo(data['amount'], 'amount')), paidAt, providerEventId: `charge.success:${id}` };
  }

  /**
   * Create Refund with our own refund reference. Paystack refuses a reused reference with 409, so a
   * repeat of the same refund can never pay twice; a 409 means the refund already exists.
   */
  async refund(input: { chargeReference: string; amount: Kobo; refundReference: string }): Promise<{ providerRefundId: string }> {
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(input.refundReference)) throw new RefundRejectedError(`refund reference not accepted by Paystack: ${input.refundReference}`);
    try {
      await this.client.call('POST', '/refund', { transaction: input.chargeReference, amount: koboNumber(input.amount), reference: input.refundReference });
    } catch (e) {
      if (e instanceof PaystackError && e.httpStatus === 409) return { providerRefundId: input.refundReference };
      if (e instanceof PaystackError && e.refused) throw new RefundRejectedError(`Paystack refused the refund: ${e.message}`);
      throw e; // no clear answer: the refund may exist
    }
    return { providerRefundId: input.refundReference };
  }

  /** refund.processed / refund.failed. Pending, processing and needs-attention are not final. */
  parseRefundWebhook(rawBody: Buffer, headers: Headers): RefundOutcome | null {
    const { event, data } = readPaystackEvent(rawBody, headers, this.keys);
    if (event !== 'refund.processed' && event !== 'refund.failed') return null;
    payloadNgn(data['currency']);
    const ref = data['refund_reference'];
    if (typeof ref !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(ref)) throw new InvalidWebhookPayloadError('refund_reference');
    const status = event === 'refund.processed' ? 'processed' : 'failed';
    return {
      providerRefundId: ref,
      status,
      amount: kobo(payloadKobo(data['amount'], 'amount')),
      providerEventId: `${event}:${ref}`,
      failureReason: status === 'failed' ? (typeof data['message'] === 'string' ? data['message'].slice(0, 200) : 'Paystack could not process the refund') : null,
    };
  }
}
