# Paystack

Checkout (delivery fares, commission owed, refunds) and rider payouts run on Paystack when `PAYMENTS_PROVIDER=paystack`. Loan repayment accounts run on Paystack Dedicated Virtual Accounts when `COLLECTIONS_PROVIDER=paystack`: see [Repayment accounts](#repayment-accounts).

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

## Repayment accounts

Every loan gets its own account number to pay into, so customers can pay from any banking app.

1. **BVN first (strong KYC).** Before any application the customer gives their BVN, a bank account linked to it, and ticks consent. The bank account must resolve (Resolve Account Number) and its name is shown back. The BVN is stored encrypted (AES-256-GCM, a key derived from `AUTH_FIELD_KEY`), one BVN per person; customers and staff only ever see the last four digits. `REQUIRE_BVN` can be turned off in development and test only.
2. **Opening the account.** On application we call **Assign Dedicated Account** with one Paystack customer per loan (`fa-000123@<PAYSTACK_CUSTOMER_EMAIL_DOMAIN>`), the BVN, the linked account and `PAYSTACK_DVA_BANK` (default `titan-paystack`). Paystack validates the BVN and answers later. The customer sees "being opened".
3. **Answers.** `customeridentification.failed` / `dedicatedaccount.assign.failed` → the account page shows Paystack's reason ("Account name or BVN is incorrect") and a **Try again** after they fix their BVN in Profile. `dedicatedaccount.assign.success` → we look the account up (Fetch Customer, List Dedicated Accounts) and show the number. A page view also re-checks a pending account at most every two minutes, so a missed webhook doesn't strand anyone.
4. **Money in.** `charge.success` on channel `dedicated_nuban` is matched by the receiving account number to the loan and posted exactly once, like the sandbox.

Test mode: Paystack can only validate customers with live keys, so with a test key every request uses Paystack's documented test identity and `test-bank`; a customer's real BVN is never sent to test mode.

## Turning it on

**Staging (test keys): switched on.** Staging runs checkout and payouts on Paystack (`paymentsProvider: 'paystack'` in `infra/lib/stage.ts`); repayment accounts stay on the sandbox until Paystack enables dedicated accounts.

1. Paystack dashboard, test mode:
   - Settings → API keys & webhooks: the **test secret key** (`sk_test_…`).
   - Webhooks: destination `https://<staging host>/v1/webhooks/paystack`, events `charge.success`, `refund.processed`, `refund.failed`, `transfer.success`, `transfer.failed`, `transfer.reversed` (and the dedicated-account events for later).
   - Preferences: turn **off** "Confirm transfers before sending" (transfer OTP). With it on, payouts wait for an OTP nobody enters.
2. Save the key in the secret described "Paystack secret key…" (af-south-1). From CloudShell, without the key appearing on screen or in history: `read -rsp 'Key: ' KEY; aws secretsmanager put-secret-value --region af-south-1 --secret-id <arn> --secret-string "$KEY"; unset KEY` (find the ARN with `aws secretsmanager list-secrets --filters Key=description,Values="Paystack secret key"`).
3. The GitHub variable `STAGING_PUBLIC_BASE_URL` must be set (the CloudFront address until the domain is delegated). Paystack needs it for the receipt email domain and the page customers return to; a deploy refuses to switch to Paystack without it (`-c deploying=true`), and a plain `pnpm synth` warns.
4. **Webhook signing secret (optional).** If the dashboard shows a `whsec_…` signing secret, save it the same way in the secret described "Paystack webhook signing secret…", then set `paystackWebhookSigning: true` for the stage and deploy. Only after the value is saved: the API refuses to start with anything but `whsec_…` in it. Until then webhooks are checked with the secret key (`X-Paystack-Signature`).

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
- [ ] Repayment accounts (`COLLECTIONS_PROVIDER=paystack`): add a BVN, apply; the account shows "being opened", then the number once Paystack assigns it. **Confirm `dedicatedaccount.assign.success` carries the customer's email** (our match key; the page re-check covers it if not).
- [ ] Transfer into that account in test mode: the payment posts to the loan.
- [ ] Confirm Paystack lets one BVN validate several customers (one per loan). If not, repayment accounts must become one per person.
- [ ] Compare the dashboard's transfer fees with `paystackNgTransferFee` (₦10 / ₦25 / ₦50 + ₦50 stamp duty from ₦10,000).

## Not on Paystack yet

- **Paystack's dedicated-account limits.** 1,000 accounts per business by default (one per loan); ask Paystack support for more before you reach it. Paystack's go-live review must enable dedicated accounts for the business.
- **A reversal after a success.** If Paystack reverses a transfer it already reported as successful, the payout stays "succeeded" in our books. Rare; for now finance must reconcile it from the dashboard.
- **The phone apps** open Paystack in the phone's browser; after paying, the customer comes back to the web app, not the app.
