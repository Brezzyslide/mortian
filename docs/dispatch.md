# Dispatch

Customers book deliveries; riders take them; the fare is settled in the **dispatch book** of the ledger. Dispatch money never touches the financing book: a rider's loan is repaid by a real transfer into their repayment account, not by a ledger shortcut.

## Riders

- Any customer can apply to ride: **own bike**, or **financed** (naming their ride-to-own account, which must be active or in arrears, i.e. the bike is with them).
- Operations (`dispatch_ops`) or a manager activates a rider. **Activation needs every required onboarding item approved** (below). Staff never activate themselves.
- A financed rider cannot go online once their account is repossessed, closed or otherwise not active.

### Onboarding

The rider completes a checklist in the app (Earnings tab); staff review it item by item in **Console → Riders → Checks**. The rules live in one place, `evaluateChecklist` in `packages/dispatch/src/onboarding.ts`, used by the app, the console, approval and the nightly check.

| Item | Own bike | Financed | Expires |
| --- | --- | --- | --- |
| Details: address, landmark, experience, guarantor, emergency contact, rider terms, location consent | Required | Required | No |
| Driver's licence: number (sealed, last 4 shown), expiry, photo | Required | Required | Yes |
| Bike details: plate, make, model, year, colour, delivery box | Required | Not needed | No |
| Third-party motor insurance: policy number, expiry | Required | Not needed (ours) | Yes |
| Vehicle licence / proof of ownership: number, expiry | Required | Not needed | Yes |
| Bike photos: front (plate readable), left, right, tyres, rider with bike | Required | Not needed | Retake after 12 months, 30 days' grace |
| Roadworthiness certificate | Optional | Not needed | Shown to staff only; never suspends |

- **Photos** are taken in the app's camera step. The API refuses one without a location, or taken more than 15 minutes before upload (a gallery photo has its original time). On a web browser the camera step is a strong hint, not a guarantee; the time check is what enforces it.
- **Document numbers, expiry dates and photo locations** travel in request headers, never the URL, so they stay out of access logs. Numbers are encrypted with a key derived from the field key.
- **Reviews:** staff approve, or reject with a reason from a list plus a note; the rider sees it and redoes only that item. Every view and decision is audited.
- **Nightly check** (`daily-job`, and `POST /admin/dispatch/riders/run-checks` for super admins): texts the rider 30, 7 and 1 days before a licence, insurance or vehicle licence expires (once each), then suspends an active rider whose required item has lapsed, recording which (`auto_suspended_for`). When staff approve the replacement, the rider is restored automatically. A suspension made by staff is never lifted automatically.
- **Riders approved before these checks** (active when the migration ran) keep riding for 14 days (`onboarding_grace_until`), then are suspended until their checklist is complete.
- **One bike, one rider:** a plate can be on one current rider at a time; a new bike retires the old record.
- Online riders send their location; they see open jobs whose pickup is within the job radius, nearest first.

Assumptions taken (not confirmed): both financed and own-bike riders can ride, with no priority between them.

## Restricted delivery zones

Commercial motorcycles (okada) are banned in parts of the FCT, and bikes caught there are impounded and crushed. Deliveries are refused when the pickup or drop-off is inside a restricted zone:

- **At quote time**, with the zone named to the customer (`restricted_zone`, 422), and **again at booking**, so a zone added after a quote still applies. Nothing has been paid by then. Company (buy-and-deliver) deliveries are quoted the same way.
- **Staff keep the list** in **Console → Delivery zones** (`dispatch_ops`, manager; finance can read). Each zone has a name customers see, a boundary as latitude/longitude points, and a note of where the boundary comes from. Editing makes a new version; the old one is kept. A stale edit (someone changed it meanwhile) is refused. Removing needs a reason. All audited.
- **The route between** pickup and drop-off is not checked: riders choose their own roads. Revisit once a real routing adapter is in.
- **No zones are shipped.** The list must be drawn from the FCT Administration's current restricted areas, which change; boundaries were not invented here. Until zones are added, deliveries are allowed everywhere.
- Boundaries are typed or pasted as points (Google Maps shows a spot's coordinates on right-click); a map-drawing tool can replace this once the console has a maps key.

## Pricing

Versioned. Fare = base + per-km × route distance, at least the minimum, rounded **up** to the whole naira. Commission is a share of the fare. A quote records the pricing version and the distance source, lasts 10 minutes, belongs to one customer and books once; later price changes never change it. Placeholder prices (₦500 + ₦150/km, minimum ₦1,000, 20% commission, ₦5,000 cash debt limit, 5 km radius) are marked as such.

Pricing also sets the **liability cap** (most the company pays for a lost or damaged parcel) and the **call-out fee** (paid to a rider who refuses a prohibited parcel). Both are placeholders until decided (₦50,000 and ₦500). A quote keeps the cap of its pricing version. No insurance is sold.

Distance comes from the `Routes` port. The sandbox uses straight-line distance × 1.3; a maps provider (Google Maps or Mapbox) replaces it before customers are charged by distance.

## A job

`awaiting_payment` (in-app only) → `searching` → `accepted` → `picked_up` → `delivered`, or `cancelled` before pickup. The database refuses any move backwards, any change after delivery or cancellation, any change to fare or parties, and a second live job for one rider.

1. **Book.** The sender says what it is (see "What is being sent") and chooses cash or in-app. In-app jobs get a payment link and wait for a verified payment; riders do not see them until paid.
2. **Accept.** First rider to accept wins (row lock). A rider cannot accept their own booking.
3. **Pickup.** The rider takes a camera photo of the parcel, then enters the 6-digit pickup code the sender gives them. The recipient is then texted the 6-digit delivery code (`dispatch_delivery_code`).
4. **Deliver.** The rider takes a camera photo at drop-off, then enters the recipient's code. A delivery confirmed more than 500 m from the drop-off is **flagged** for review, not refused (GPS is imprecise).

Codes are derived from the job id with a secret key, never stored; the customer sees both while the job is live, never after. Five wrong tries lock a code (staff then help). Every step is an append-only event with who, when and where.

## What is being sent

Every booking (`validateParcel`, packages/dispatch/src/parcels.ts) gives:

| Field | Choices |
|---|---|
| Size | small (fits a backpack), medium (fits a delivery box), large (needs to be tied on) |
| Type | documents, food, clothing, electronics, other |
| Declared value | naira, required, whole kobo |
| Fragile | yes or no |
| Prohibited items | ticked confirmation of the list in force; the booking stores the list version and when it was confirmed |

Refused: anything missing (`invalid_parcel`), the box unticked (`prohibited_not_confirmed`), a list version that is no longer current (`prohibited_list_changed`: the sender must read the new list), and a value above the quoted cap unless the sender accepts carrying it at their own risk (`over_liability_cap`, with the cap; they can simply not book). All are `422`.

The prohibited list starts as: cash and cheques, weapons and ammunition, drugs and controlled medicines, alcohol, live animals, hazardous or flammable goods, stolen goods, anything illegal to carry in Nigeria. Dispatch staff publish new versions in the console (Delivery pricing); versions are immutable.

**Riders** see size, type and fragile on the offer. A Large parcel is not offered to, and cannot be accepted by, a rider whose current bike has no delivery box (`needs_box`; no bike on record counts as no box).

**Photos.** Pickup and drop-off each need a camera photo (`POST /v1/rider/jobs/:ref/photos?stage=pickup|dropoff`, raw JPEG/PNG with `x-capture-at`, `x-capture-lat`, `x-capture-lng`), at most 15 minutes old and with a location, before the code is accepted (`photo_required`). Photos are stored in the KYC bucket under `kyc/jobs/`, append-only, and staff open them from the job history.

**Refusing at pickup.** Before pickup the rider can tap "Can't carry this" (`POST /v1/rider/jobs/:ref/refuse`) with a reason: prohibited, too big, not as described. The job is cancelled and, in one ledger entry (`dsp-refuse:<ref>`, posted once):

| Paid how | Prohibited | Too big / not as described |
|---|---|---|
| In-app (prepaid) | call-out fee to the rider from the fare (never more than the fare), the rest refunded | full refund |
| Cash | the company pays the call-out fee (`dsp:expense:callout`): no fare was taken | nothing to post |
| Company (buy and deliver) | owed by the company like the fare (`dsp:receivable:company_deliveries`) | nothing to post |

Refunds follow the usual refund flow.

## Money (dispatch book)

| When | Entry |
|---|---|
| In-app payment verified | Dr `dsp:clearing:<provider>` / Cr `dsp:prepaid:<job>` |
| Payment wrong amount, unknown job, or job already paid/cancelled | Dr `dsp:clearing:<provider>` / Cr `dsp:suspense:unmatched` (held for finance; the job is not released) |
| Delivered, in-app | Dr `dsp:prepaid:<job>` / Cr `dsp:rider:<R-ref>` (fare − commission) / Cr `dsp:income:commission` |
| Delivered, cash | Dr `dsp:rider:<R-ref>` / Cr `dsp:income:commission` (the rider kept the fare and owes the commission) |
| Paid job cancelled before pickup | Dr `dsp:prepaid:<job>` / Cr `dsp:refund_payable:<job>` |
| Refund confirmed by the provider | Dr `dsp:refund_payable:<job>` / Cr `dsp:clearing:<provider>` |
| Rider pays commission owed by link | Dr `dsp:clearing:<provider>` / Cr `dsp:rider:<R-ref>` |
| Rider hands in cash at the office | Dr `dsp:cash:office` / Cr `dsp:rider:<R-ref>` (`dsp:cash:office` is cash held until finance banks it) |
| Company-booked delivery (buy and deliver) delivered | Dr `dsp:receivable:company_deliveries` (fare) / Cr `dsp:rider:<R-ref>` (fare − commission) / Cr `dsp:income:commission` |
| Finance banks office cash | Dr `dsp:bank:office_deposits` / Cr `dsp:cash:office`, against the deposit slip |
| Approved count shortage | Dr `dsp:expense:cash_shortage` / Cr `dsp:cash:office` |
| Approved count overage | Dr `dsp:cash:office` / Cr `dsp:income:cash_overage` |

A rider's account balance is what they are owed (credit) or owe (debit). A rider owing more than the cash debt limit sees no cash jobs and cannot accept one until it is recovered; in-app jobs remain open to them, and their earnings reduce the debt.

Each payment event posts once (idempotency key = provider event id); a repeat is acknowledged as a duplicate.

### Recovering commission owed

A rider who only takes cash jobs never has in-app earnings to net the debt against. Console → Riders → **Commission owed** shows what they owe (`RS-…` settlements) and offers two ways to pay it:

- **Payment link** (dispatch ops, finance, manager): texts the rider a checkout link for all or part of the debt (`rider_commission_link`). The debt is reduced only when the provider confirms payment. One open link per rider; a link can be cancelled. A payment of the wrong amount, or to a cancelled or paid link, is held in `dsp:suspense:unmatched` for finance. A link paid in full after the debt fell (earnings meanwhile) credits the excess to the rider's earnings.
- **Cash at the office** (finance only): recorded against the paper receipt number given to the rider. Never more than is owed; a receipt number is used once; staff cannot record for their own rider account.

Settlements are final once paid or cancelled (database trigger). Locally, *Simulate payment (sandbox)* pays an open link (`POST /v1/admin/payments/sandbox/checkout`, which also pays in-app delivery fares by `DJ-…` reference).

## Payouts

Riders are paid from their dispatch-book balance (earnings minus any cash commission owed) by bank transfer through the `Payouts` port. Riders need no account with the provider.

**Bank account.** The rider picks a bank and enters the 10-digit account number. The provider returns the name the bank holds; it is compared word by word with the rider's verified name (any order, accents ignored, at least two names must appear). A match is ready at once; anything else waits for finance to approve or reject with a reason (console: Rider payouts). Changing the account texts the rider (`payout_account_changed`) and pauses payouts for the cooling-off period, so a stolen phone cannot quietly redirect pay. Only the last four digits are ever shown.

**When.**
- *Weekly:* on the set weekday the daily job pays every active rider their whole balance (at least the minimum). The platform pays the transfer fee. Runs at most once per rider per day; a rider without a usable account is skipped, not a failure for everyone.
- *Instant:* the rider withdraws any amount above the minimum, up to a daily limit. By default the rider pays the transfer fee (taken from the amount).

**Loan share (opt-in).** A financed rider can send a share of every payout (up to the set maximum) to their loan. It is a separate transfer to their own repayment account, so it arrives through the collections webhook into the financing book like any other repayment; the two books never share an entry. No fee is taken from the loan part.

**Money.**

| When | Entry (dispatch book) |
|---|---|
| Payout created | Dr `dsp:rider:<R>` gross / Cr `dsp:payout_in_transit:<PO>` net / Cr `dsp:income:payout_fees` rider fee |
| Transfer succeeded | Dr in-transit / Cr `dsp:clearing:<provider>` net; Dr `dsp:expense:transfer_fees` / Cr clearing provider fee |
| Transfer failed (webhook, or the provider refused at once) | Everything back to the rider, fee included |

The rider row is locked while a payout is created, so two withdrawals at once cannot spend the same balance. Each outcome posts once; a repeated webhook is a duplicate. Finished payouts cannot be changed or deleted.

Placeholder rules: Monday weekly payout, ₦1,000 minimum, instant on with the rider paying the fee, ₦100,000 a day, loan share up to 50%, 24-hour cooling-off.

Fees follow Paystack's published Nigerian transfer pricing (₦10 up to ₦5,000, ₦25 up to ₦50,000, ₦50 above, plus ₦50 stamp duty from ₦10,000); the sandbox charges the same so test books are realistic.

### Refunds

A paid job cancelled before pickup (by the customer or staff) gets an `RF-…` refund, asked of the checkout provider straight after the cancel, back to the customer's original payment method. The books move only when the provider's webhook confirms it was processed. Statuses: `pending` (not sent: just cancelled, or the provider refused), `requesting` (one request in flight), `processing` (accepted, waiting for the webhook), `processed` (final), `failed` (the provider could not refund).

Providers do not dedupe refund requests, so a refund is claimed before it is sent (two clicks send one request), every attempt uses a new reference, and an attempt whose outcome is unknown (timeout, crash) stays `requesting` and is never retried automatically: a manager checks the provider dashboard and records either the provider's refund id or that there is none (console → Delivery refunds). Finance retries `pending` and `failed` refunds there. A refund reported with a different amount is not booked. The customer sees "on its way" then "refunded". The database enforces the status order and that a processed refund never changes.

## Customer booking (customer app)

**Who hands it over.** The sender chooses *Me* or *Someone else* (name and Nigerian mobile, `dispatch_job.pickup_contact_*`, migration 0032). With someone else, the rider sees their name and number instead of the sender's ("Hand-over: …"), and when a rider accepts, they are texted the pickup code (`dispatch_pickup_code`). The sender still sees the code in the app.

**Read back before booking.** After the form, the app shows pickup, hand-over, drop-off, recipient name and number, parcel and payment, and books only from that screen, so a mistyped number is caught before paying.

**Proof for the sender.** The delivery page shows the rider's latest photo at pickup and at drop-off (with times; no locations) and, once delivered, that it was confirmed with the code texted to the recipient. A delivery can only be completed with that code, so delivered means confirmed. Photos are served only to the job's sender (`GET /v1/me/dispatch/jobs/:ref/photos/:id`). The sender is texted when it is delivered (`dispatch_delivered`; not for company deliveries, where the customer is the recipient).

Home → **Send a parcel** (shown only while the dispatch product is live): pickup, then drop-off, each chosen by dropping a pin on a Google map, "Use my location", or searching an address (Places autocomplete, Nigeria only). The pin is what counts; the customer edits the address line the rider reads and adds a landmark. Then the price (holds 10 minutes; an expired one is refreshed rather than booked), recipient name and phone, size, type, value (with the liability limit, and an own-risk tick above it), fragile, the prohibited list to confirm, an optional note, and cash or pay now. The delivery page shows the status (refreshing every 15 seconds while moving), the pickup code to give the rider, the delivery code texted to the recipient, the rider with a call button, the pay link while unpaid (kept on the job so it survives leaving the page), and cancel with a reason before pickup.

**Maps on a live delivery.** While a delivery is moving, the customer's delivery page shows a map with the pickup (A) and drop-off (B), and the rider's last position, but only while that rider is on this job (accepted or picked up) and only a position from the last 10 minutes (`RIDER_FIX_MAX_AGE_MS`); after delivery or cancellation the rider's position is never returned. The rider's current-job card shows the same A and B map. Both screens load the map once and move pins in place on each 15-second refresh, so polling costs no extra map loads. Without `GOOGLE_MAPS_KEY` (or if Google fails) no map is drawn; the addresses carry the same facts.

Billable Google calls per booking: two map loads, one reverse geocode per pin, an autocomplete session only if the customer searches. Distance and fares never call Google (the `Routes` port estimates them). Without a maps key the screens still work without the map.

## Not yet built

- Merchants and bulk bookings, live tracking map, a disputes and claims process (photos are kept for it).

`GET /v1/rider/earnings` also returns `today` and `thisWeek` (`{ earnedKobo, trips }`): fare less commission on jobs delivered that Lagos day, and since Monday (Lagos). Cash and in-app jobs both count; these are figures for the rider, not ledger balances.

## Banking office cash

Console → **Office cash** (finance, manager).

- Shows the cash held (`dsp:cash:office`), cash receipts taken in, and every bank deposit, unconfirmed first.
- **Finance** records each deposit: amount, deposit slip number (used once), bank and date banked (not in the future, at most 31 days ago). Never more than the office holds; deposits are taken one at a time so two together cannot exceed it.
- **A manager who did not record it** confirms the deposit appears on the bank statement. A deposit is fixed once recorded; confirmation is the only change, once.

| Method | Path | Roles |
| --- | --- | --- |
| GET | `/v1/admin/dispatch/office-cash` | finance, manager |
| POST | `/v1/admin/dispatch/office-cash/deposits` | finance |
| POST | `/v1/admin/dispatch/office-cash/deposits/:reference/confirm` | manager |
| POST | `/v1/admin/dispatch/office-cash/counts` | finance |
| POST | `/v1/admin/dispatch/office-cash/counts/:reference/decision` | manager |

### Counting the cash

- **Finance** counts the notes and records the total (`OC-…`). It is compared with `dsp:cash:office` at that moment (taken under the deposit lock, so a deposit cannot land mid-count). A match closes at once and posts nothing.
- **A difference** needs a reason and waits for a manager. Only one count with a difference can be open at a time.
- **A manager who did not count** approves it, which posts the shortage or overage (idempotency key `office-cash-count:<reference>`, so a retry posts once), or rejects it with a note, which posts nothing and asks for a recount.
- A decided count is final (database trigger); counts cannot be deleted. Shortages are expensed, not charged to anyone: deciding who pays is a staff matter outside the ledger.

## Buy and deliver

Staff booking a buy-and-deliver delivery give the same parcel fields; the declared value is what the item cost (its asset record, else the approved price), and a value above the cap is the company's own risk.


When a buy-and-deliver account has started, a manager books the delivery of the item from the account page (Console → account → **Delivery to the customer**). They enter the supplier and customer addresses, with coordinates pasted from Google Maps.

- The job is `payment_method = 'company'`: the company pays the fare, so no cash changes hands and riders with cash debt still see it ("Prepaid"). Online riders near the pickup get a "job nearby" push as soon as staff book it.
- The customer is the recipient. It appears among their parcels with the delivery code; they can't cancel it. Staff hold the pickup code and give it to the rider at the supplier.
- At delivery the fare is owed to the dispatch book by the company (`dsp:receivable:company_deliveries`). Finance settles it between the books; one entry never crosses books.
- One live delivery per account. Staff can cancel and book again.

| Method | Path | Roles |
| --- | --- | --- |
| GET | `/v1/admin/lending/accounts/:ref/delivery` | dispatch_ops, manager, underwriter, finance |
| POST | `/v1/admin/lending/accounts/:ref/delivery` | dispatch_ops, manager |
