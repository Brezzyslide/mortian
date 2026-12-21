# Integration matrix

Status values: **live** (real provider, production credentials), **sandbox-real** (real provider, sandbox keys), **simulated** (our own deterministic adapter, no network), **interface** (port defined, no adapter), **blocked** (needs a contract or approval we don't have).

| Port | Candidates | Adapter in repo | Status |
| --- | --- | --- | --- |
| IdentityVerification | Smile ID, Youverify, Prembly, Dojah, VerifyMe | `SandboxIdentityVerification` | simulated |
| CreditCheck | CRC, FirstCentral, CreditRegistry, CreditChek | — | interface |
| BankDataInsight | Mono, Okra | — | not started (Phase 3) |
| Collections | Paystack (Dedicated Virtual Accounts), Monnify, Flutterwave | `PaystackCollections` (Assign Dedicated Account with BVN validation, assignment/identification webhooks, dedicated_nuban charge.success); `SandboxCollections` (own webhook format, HMAC-SHA512; refused in production config) | **built from Paystack's docs, not yet run against Paystack test mode** |
| Checkout | Paystack (Pay with Transfer / checkout) | `PaystackCheckout` (Initialize Transaction, charge.success, Create Refund with our reference, refund.processed/failed); `SandboxCheckout` for tests and the local run | **built from Paystack's docs, not yet run against Paystack test mode**: waiting for keys (`docs/paystack.md`) |
| Payouts | Paystack, Monnify, Flutterwave | `PaystackPayouts` (List Banks, Resolve Account, nuban recipients, transfers from balance, transfer.success/failed/reversed); `SandboxPayouts` for tests | **built from Paystack's docs, not yet run against Paystack test mode**: waiting for keys |
| ConditionalSettlement | authorised bank/payment partner | — | blocked: no partner |
| Messaging | Termii, Africa's Talking, WhatsApp Business, Firebase | `SandboxMessaging` (in-memory outbox; refused in production config) | simulated |
| Push (Messaging channel `push`) | Web Push (browser push services: FCM, Mozilla, Apple), standard protocol RFC 8030/8291 with VAPID RFC 8292 | `PushMessaging` in the API: records every push through the inner Messaging (the sandbox inbox shows them) and, when `VAPID_PUBLIC_KEY`/`VAPID_PRIVATE_KEY` are set, sends to each subscribed device with the `web-push` library; deletes subscriptions the push service reports gone (404/410) | live when keys are set (local runs generate keys) / recorded only |
| Routes (Maps) | Google Maps, Mapbox | `SandboxRoutes` (straight line × 1.3) | simulated |
| Telematics | Traccar, Wialon | — | not started (Phase 2) |
| ExternalSigning | DocuSign and similar | — | optional |
| DocumentStore | AWS S3 (contracts bucket, Object Lock) | `S3DocumentStore` (write-once, SHA-256 checked); `MemoryDocumentStore` for tests; `FolderDocumentStore` (write-once files under `LOCAL_DOCUMENTS_DIR`, refused outside development) for the local run | live (AWS) / simulated |
| BusinessRegistry | CAC verification | — | not started (Phase 4) |
| AppPush (phone apps) | Firebase Cloud Messaging HTTP v1 (Android); APNs (iOS, not started) | `FcmSender` in the API (`apps/api/src/notifications/fcm.ts`, written from Google's published HTTP v1 and service-account docs): signs in with the service-account key, sends to each registered Android device, forgets tokens Firebase reports `UNREGISTERED`. Devices register through `POST /v1/me/push/devices` | Android: live when `FCM_SERVICE_ACCOUNT` is set (stage `fcmPush`) / recorded and inboxed only. iOS: not started (the plugin gives APNs tokens; needs the Apple developer account) |

Update this file in the same commit as any adapter change.

## Which channel

To save on SMS, **messages to our own customers and riders go in the app**: a push notification when the device allows it, and always a copy in the person's **inbox** (the bell in the app header; table `notification`, migration 0033). Push is best effort (phones block it, web push does not reach the installed apps), so the inbox is what makes in-app messages dependable.

**SMS stays** where the app cannot reach the person or the message must not depend on the app:
- **Third parties without the app:** parcel recipients (`dispatch_delivery_code`), the person handing a parcel over (`dispatch_pickup_code`), guarantors (signing and arrears).
- **Sign-in and signing codes:** `auth_otp_login` (the person is not signed in yet), `contract_sign_link`, `contract_sign_otp`.
- **Compliance notices:** arrears, repossession review and cured notices to borrowers.
- **Security:** `payout_account_changed` (if someone took over the account, they hold the app too).

## Push templates

Wording lives in `apps/api/src/notifications/push.ts`. `to` is the person id; every push opens a page in the customer app.

| Template | To | Variables | Says |
| --- | --- | --- | --- |
| `push_job_nearby` | online riders within the search radius (not the sender; cash jobs not to riders over the cash-debt limit) | `earning`, `pickup`, `reference` | New job near you · Earn {earning} · from {pickup} |
| `push_job_accepted` | sender | `reference`, `rider` | A rider is coming · {rider} accepted {reference}. |
| `push_job_picked_up` | sender | `reference` | Picked up · {reference} is on its way. |
| `push_job_delivered` | sender (replaces an SMS) | `reference`, `recipient`, `time` | Delivered · {reference} was delivered to {recipient} at {time}, confirmed with their code. See the photos. |
| `push_payment_received` | account holder, when a payment posts with no problem | `amount`, `reference` | Payment received · {amount} for {reference}. Thank you. |
| `push_commission_link` | rider, when staff send a payment link (was SMS) | `amount`, `url`, `reference` | Commission to pay · You owe {amount} commission from cash deliveries. Tap to pay. (opens the checkout page) |
| `push_id_expiring` | customer, 30/7/1 days before their ID expires (was SMS) | `document`, `expiresOn`, `days` | Your ID expires soon · Your {document} expires on {expiresOn} (in {days} days). Upload the new one to keep applying. |
| `push_rider_document_expiring` | rider, 30/7/1 days before a riding document expires (was SMS) | `document`, `expiresOn`, `days` | Document expiring · Your {document} expires on {expiresOn} (in {days} days). Upload the renewed one so you can keep riding. |
| `push_rider_suspended` | rider, when auto-suspended for a missing or expired document (was SMS) | `reason` | You can't take jobs right now · {reason} |

## SMS templates

Every message the platform sends, by template id. Register these with the SMS provider once chosen (sender ID and template approval are usually needed). Wording below is suggested; variables in `{braces}` are filled by the platform.

| Template | To | Variables | Suggested wording |
| --- | --- | --- | --- |
| `auth_otp_login` | customer | `code`, `minutes` | Your sign-in code is {code}. It expires in {minutes} minutes. Never share it. |
| `contract_sign_link` | borrower, guarantor | `name`, `reference`, `url` | {name}, please read and sign agreement {reference}: {url} |
| `contract_sign_otp` | borrower, guarantor | `code`, `reference` | Your code to sign {reference} is {code}. Never share it. |
| `arrears_notice` | borrower | `reference`, `amount`, `since` | {reference}: you have missed a payment since {since}. Pay {amount} to catch up and stop penalty interest. |
| `arrears_repossession_review` | borrower | `reference`, `missed`, `amount`, `deadline` | {reference} is under review after {missed} missed payments. Pay {amount} by {deadline} to bring it up to date. |
| `arrears_cured` | borrower | `reference` | {reference} is up to date again. Thank you. |
| `guarantor_arrears_review` | guarantor who signed | `name`, `borrower`, `reference`, `amount`, `deadline`, `support` | {name}, {borrower}, whom you guaranteed, is behind on {reference}. {amount} is needed by {deadline}. Questions: {support}. |
| `guarantor_arrears_cured` | guarantor who signed | `name`, `borrower`, `reference` | {name}, {borrower}'s account {reference} is up to date again. No action is needed. |
| `payout_account_changed` | rider | `bank`, `last4`, `hours` | Your payout account was changed to {bank} ******{last4}. Payouts resume in {hours} hours. If this was not you, call us now. |
| `dispatch_delivery_code` | delivery recipient | `reference`, `code` | A parcel is on its way to you ({reference}). Give the rider code {code} only when you have received it. |
| `dispatch_pickup_code` | the person the sender named to hand the parcel over, when a rider accepts | `name`, `sender`, `rider`, `reference`, `code` | {name}, {rider} is coming to collect a parcel from you for {sender} ({reference}). Give the rider code {code} when you hand it over. |

Staff setup links are shown in the console for the admin to pass on; they are not sent by SMS.

**Collection fees.** The company absorbs the provider's fee on each repayment (business decision): customers pay the instalment amount only. With daily repayments that is one fee per customer per day, so check the rate for transfers into dedicated virtual accounts when the real collections adapter is written.

**Maps (customer app, in the browser).** Google Maps JavaScript API, Places (New) autocomplete and Geocoding, called from the customer's browser, not through a port: a browser key (`VITE_GOOGLE_MAPS_KEY` at build time; locally in `.env`, in CI the repository variable `GOOGLE_MAPS_KEY`) restricted by HTTP referrer to our sites and to those three APIs, with daily quotas inside Google's free monthly allowance. Live wherever a key is set. The customer app sends its origin as referrer and allows Google in its CSP (`infra/lib/edge-stack.ts`, customer app only). Fares still use the sandbox `Routes` estimate (straight line × 1.3); a real routes adapter would be a separate change.

**Checkout refunds.** The `Checkout` port has `refund()` (accepted, outcome later by webhook) and `parseRefundWebhook()`; adapters throw `RefundRejectedError` only for a definite refusal. `PaystackCheckout` sends our refund reference (RF-…), so a repeated request is refused by Paystack with 409 and can never refund twice.

