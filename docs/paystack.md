# Paystack

Checkout (delivery fares, commission owed, refunds) and rider payouts run on Paystack when `PAYMENTS_PROVIDER=paystack`. Loan repayments (collections) stay on the sandbox: see [Not on Paystack yet](#not-on-paystack-yet).

The adapters (`packages/adapters/src/paystack/`) were written from Paystack's published API and webhook docs. **They have not yet run against Paystack's test mode.** Do the checklist below with `sk_test_` keys before any live key goes in.

## What it does

| Step | Paystack call | Notes |
| --- | --- | --- |
| Customer pays a fare or commission | `POST /transaction/initialize` | Our reference (`DJ-…` for fares, `RS-…` for commission owed), amount in kobo, NGN, card / transfer / USSD / bank. Paystack needs an email: we send `<phone digits>@<PAYSTACK_CUSTOMER_EMAIL_DOMAIN>`. After paying a fare, the customer is sent back to `/app/deliveries/<ref>`. |
| Payment confirmed | `charge.success` webhook | Signature checked, then the amount must equal the fare or it is held in suspense. Transfers into dedicated accounts (`dedicated_nuban`) are ignored here. Exactly once per Paystack transaction id. |
| Refund | `POST /refund` with our `RF-…` reference | Paystack refuses a reused reference (409), so a refund can never go twice. Outcome from `refund.processed` / `refund.failed`. |
| Rider adds a bank account | `GET /bank`, `GET /bank/resolve`, `POST /transferrecipient` | Bank list cached for 6 hours. |
| Payout | `POST /transfer` from the balance | Reference `payout-po-000123` for `PO-000123` (Paystack wants 16–50 lowercase characters), so a retry can't send twice. No answer (timeout, 5xx) leaves the payout in transit until the webhook: never handed back on a guess. |
| Payout outcome | `transfer.success` / `transfer.failed` / `transfer.reversed` | Failed or reversed returns the money to the rider's earnings. |

Webhooks: **one URL**, `https://<host>/v1/webhooks/paystack`. Signatures: `Paystack-Signature` (whsec_ signing secrets, 5-minute window, two secrets while rotating) once `PAYSTACK_WEBHOOK_SECRETS` is set; otherwise the older `X-Paystack-Signature` keyed with the secret key. A bad signature gets 401, events we don't use get 200 and are ignored.

## Turning it on

**Staging (test keys):**

1. Paystack dashboard, test mode:
   - Settings → API keys & webhooks: copy the **test secret key** (`sk_test_…`).
   - Webhook URL: `https://<staging host>/v1/webhooks/paystack`.
   - Preferences: turn **off** "Confirm transfers before sending" (transfer OTP). With it on, payouts wait for an OTP nobody enters.
2. AWS Secrets Manager, staging account: set the value of the secret described "Paystack secret key…" to the `sk_test_…` key. Plain text, no quotes.
3. `infra/lib/stage.ts`: staging `paymentsProvider: 'paystack'`. Merge; the deploy picks it up. (Staging needs its public address configured, which sets the email domain and the return URL.)
4. Optional, recommended: generate a webhook signing secret in the dashboard and add it as `PAYSTACK_WEBHOOK_SECRETS` (a change to `app-stack.ts` to pass it as a secret).

**Production:** the same with `sk_live_…`, after the checklist passes on staging and Paystack has approved the business (go-live). Production refuses a test key, and every other stage refuses a live key.

**On your Mac:** add to `.env`, then `pnpm local`:

```
PAYMENTS_PROVIDER=paystack
PAYSTACK_SECRET_KEY=sk_test_…
PAYSTACK_CUSTOMER_EMAIL_DOMAIN=customers.example.ng
```

Payments start fine; webhooks can't reach your Mac without a tunnel, so confirm payments on staging.

## Test-mode checklist (before any live key)

- [ ] Book an in-app delivery; the Paystack page opens with the right amount; pay with Paystack's test card; the job leaves "awaiting payment".
- [ ] Pay with bank transfer in test mode; same result.
- [ ] Cancel a paid job; refund appears in the dashboard; `refund.processed` marks it refunded in the console. **Confirm the webhook's `refund_reference` is our `RF-…`**: Paystack's docs don't state it. If it is not, refunds stay "processing" and the adapter needs one change (match on `transaction_reference`).
- [ ] Rider adds account `1000000001`, bank `057` (Paystack's test account); the name resolves.
- [ ] Instant payout; `transfer.success` marks it paid; the dashboard shows reference `payout-po-…`.
- [ ] Send one webhook with a wrong signature (or edit a byte): 401.
- [ ] Compare the dashboard's transfer fees with `paystackNgTransferFee` (₦10 / ₦25 / ₦50 + ₦50 stamp duty from ₦10,000).

## Not on Paystack yet

- **Loan repayments (dedicated virtual accounts).** Paystack requires businesses in financial services to validate each customer (BVN, bank account number and bank code) before it creates their account, and assigns the account asynchronously. We do not collect BVNs. Choosing that, and storing BVNs safely, is a product decision; until then repayments stay on the sandbox collections provider and production stays blocked (`COLLECTIONS_PROVIDER` must not be sandbox in production).
- **A reversal after a success.** If Paystack reverses a transfer it already reported as successful, the payout stays "succeeded" in our books. Rare; for now finance must reconcile it from the dashboard.
- **The phone apps** open Paystack in the phone's browser; after paying, the customer comes back to the web app, not the app.
