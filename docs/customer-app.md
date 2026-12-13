# Customer app

`apps/web`, served at `/app/`. Mobile-first for low-cost Android phones. No router or UI library.

## What a customer can do

| Screen | What it shows / does |
|---|---|
| Landing | Signed out at `/app/`: what is open now, then what is built but not open yet under **Coming soon** (not clickable) (live products from the public `GET /v1/products`, deliveries and riding when dispatch is live), how ride-to-own works (only while it is live), "pay nothing before you sign", support and the company's legal name and registered address from `brand.ts`. Every button goes to sign-in with a return path; after sign-in the customer lands where they were headed (only paths inside `/app/` are followed). |
| Sign in | `/app/signin`. Phone number, then the 6-digit SMS code. Stays signed in on the phone (see Sessions). |
| Your name | Required once before applying: full name as on their ID. It goes on agreements. |
| Menu | Once signed in and named, a bottom bar: **Home · Trips · Earnings · Profile**. The Trips tab is labelled **Parcels** for anyone who is not an approved rider. Sub-screens keep their parent tab marked (Apply and Account under Home; Send and Delivery under Trips). |
| Home | Each account: product, status in plain words, missed payments and days overdue, next payment, amount left. Then what we offer: live products (opening Apply with that product chosen), Send a parcel and Earn as a rider when deliveries are live (not shown to people who already ride). |
| Trips | Active riders: an Online switch (sends the phone's position; refused without location), the current job (directions, call the sender before pickup and the recipient after, cash to collect, pickup and delivery codes checked against the phone's position), and jobs nearby with Accept (polled every 15 s, position sent every 30 s, only while the app is visible). Everyone: their parcels and Send a parcel, once deliveries are live. |
| Earnings | Riders: available to withdraw, weekly payout day, Withdraw now with the fee (only with a ready bank account), commission owed from cash jobs and the limit that pauses cash jobs, earned today and this week (Lagos days, delivered jobs), loan share for riders with a ride-to-own account, recent activity. Pending riders: what is being checked and a link to upload a licence. Others: apply to ride (own bike or a financed bike by `FA-` reference), only once deliveries are live. |
| Profile | Notifications on/off for this phone (iPhone: only after Add to Home Screen); name and phone; rider number, status and bike; payout bank account (add or change, name-check status); ID check (each item's status, reason if not accepted, what is still needed); help contacts; sign out. |
| Apply | Live products only. One tap sends the application; staff set price and terms after review. |
| Account | Status and what it means; once approved, the terms in plain amounts (price, deposit, financed, repayments, interest, total cost) and, before handover, deposit paid and left to pay; the unit they hold (description, chassis/IMEI, plate); at-risk panel (amount to catch up or reactivate, penalty included, deadline, steps); repayment account with copy button; amount left, next payment, % paid; payment schedule; withdraw while under review. |

Before an agreement is signed, the app tells the customer not to pay anything.

## API (customer sessions only)

| Method | Path | Notes |
|---|---|---|
| GET | `/v1/products` | **Public.** `{ products: [{ productCode, name, summary }], deliveries }`: what is live now. No personal data. |
| GET | `/v1/me/products` | Live products with names and one-line descriptions (`PRODUCT_INFO` in `@project/domain`). |
| POST | `/v1/me/profile` | `{ fullName }`: letters, spaces, `' . -`, first and last name. Refused with `name_locked` once any application is past review: the name is on terms and contracts, so staff change it. |
| POST | `/v1/me/applications` | `{ productCode, profileVersion, details, guarantors, declarations }`, checked in full before anything is created; see lending.md, "Applications". Needs a name (`profile_incomplete`). One open application per product (`application_open`, with its reference), enforced under a per-person lock so double taps cannot create two. |
| POST | `/v1/me/applications/:ref/withdraw` | Only while `applied`; otherwise `not_withdrawable`. |
| GET | `/v1/me/accounts`, `/v1/me/accounts/:ref` | Summary list and full statement with the repayment account, terms, deposit and unit. Another person's reference returns 404. |
| POST | `/v1/me/documents?kind=` | Raw file body (`image/jpeg`, `image/png`, `application/pdf`), up to 8 MB. |
| GET | `/v1/me/documents` | Their documents, status and rejection reasons. |
| GET/PUT | `/v1/me/profile/applicant` | The applicant's details (address, work, income band, commitments, how they repay). Each change is a new version. |
| GET | `/v1/me/applications`, `/v1/me/applications/:reference` | Each part's review state and reason, the documents still needed. |
| PUT | `/v1/me/applications/:reference` | Fix what was rejected: `{ profileVersion?, details?, guarantors? }`. |
| GET | `/v1/me/identity` | Their ID checklist: each item's state, what is missing, whether the ID has expired. |

Name changes and withdrawals are written with their audit record in a single statement.

## Sessions

The access token is held in memory. The refresh token is kept on the phone (localStorage) so customers are not asked for a code every 15 minutes. It rotates on every use; a replayed old token revokes the whole session on the server, and the app signs out instead of retrying. Tabs share the token under a Web Lock so two open tabs do not trip reuse detection.

Trade-off: anything able to run script in the app could read the refresh token. The CSP allows only the app's own scripts, and no third-party code is loaded.

## ID documents

Customers upload a national ID/NIN slip, driver's licence, voter's card, passport or proof of address as a photo or PDF. Photos are shrunk on the phone first (longest side 1600 px, JPEG): a 4 MB camera photo becomes about 300 KB, and re-encoding drops EXIF data such as GPS location.

- The file is the raw request body, up to 8 MB. Its type is decided from its bytes (JPEG, PNG or PDF only), not from its name or the header.
- At most 16 can wait for review per customer; the same file cannot be uploaded twice.
- Underwriters and managers view documents on the account page (every view is in the audit log) and accept or reject them. A rejection needs a reason, which the customer sees. A decision is final: a rejected document is replaced by a new upload.
- A new upload of the same type replaces one that is still waiting for review. The earlier file is kept and marked replaced, staff can still open it, and it can no longer be accepted. The database allows only one pending upload per type per customer.
- Staff also see documents on the customer page (console → Customers), so someone who uploads but has not applied is not missed.
- Files are served with `no-store`, `nosniff` and a sandboxing CSP, so a PDF opened directly cannot run anything.
- Storage: a dedicated encrypted bucket (`KYC_BUCKET`), not the contracts archive. It is deliberately not object-locked, because data-protection law can require deleting ID documents. The API can only put and get under `kyc/`; it cannot delete.

## ID check before a loan

Approval needs all of these accepted (`IdentityCheckService`, packages/finance/src/identity-check.ts):

| Item | What the customer sends |
|---|---|
| ID | NIN slip or National ID card, driver's licence, voter's card or international passport. The number (NIN 11 digits, passport a letter and 8 digits, voter's card VIN 19 characters), the name exactly as printed, and the expiry date for a licence or passport. "Other" can no longer be uploaded; old "other" files stay readable. |
| Back of the ID | Licence and voter's card only. A NIN slip and the passport data page have nothing on the back. |
| Holding the ID | A photo of the customer holding the ID beside their face, from the camera step. Like the bike photos it carries the time it was taken and the location, and is refused if older than 15 minutes, from the gallery, or without a location. |
| Proof of address | A utility bill or tenancy letter dated in the last 3 months. Staff check the date when reviewing. |

Details travel in headers, never the URL: `x-document-number`, `x-document-expires`, `x-document-name` (percent-encoded, so accented names such as Ìbùkún survive), and `x-capture-*` for the camera photo.

**Names side by side.** Staff see the name on the profile, the name as printed on the ID and the name the bank holds for the account (BVN account, or the rider payout account), each compared with the profile:

- same words in any order, accents ignored: *same name* (green);
- a missing middle name or a short form (Abdul / Abdulrahman): *close: check* (amber), the reviewer decides;
- otherwise *different name* (red). Only a **manager** can accept that ID, and must give a reason of 10 characters or more. The reason is stored on the document and in the audit log. If the profile name is set or changed after the ID was accepted, approval checks again and refuses a red match without that reason.

The BVN result shown is Paystack's pass or fail from opening the repayment account; Paystack returns no name. With the sandbox it shows "not checked", because the sandbox checks nothing.

**ID numbers** are sealed at rest (AES-GCM, key derived from `AUTH_FIELD_KEY`) and only the last four digits are ever returned. They are not written to the audit log or the console.

**Expiry.** The customer gets an SMS 30, 7 and 1 days before an accepted ID expires (nightly job; a rider's licence is reminded by the rider checks instead, never both). An expired ID:

- does **not** touch running loans: the customer still owes and still pays, and repayments are applied as normal;
- blocks new applications (`409 id_expired`) and linking a new payout bank account, until a renewed ID is accepted. Both use the database function `person_id_expired`.

Not done here: face match, liveness checks and NIMC lookup. Staff compare the photo of the customer holding the ID with the ID photo. These arrive with an identity-verification provider (see integrations.md).

`REQUIRE_ID_CHECK` (default `true`) can only be turned off in development and test.

## Not yet built
- Offline support and install-to-home-screen (PWA manifest and service worker).

## Install and notifications

- `public/manifest.webmanifest` is generated from `brand.ts` at build time (vite plugin), with icons in `public/`. Phones can add the app to the Home Screen as an app.
- `public/sw.js` only shows notifications and opens the right page when tapped. It caches nothing, so nobody is stuck on an old version.
- Turning notifications on asks the browser's permission only after the tap, subscribes with the server's VAPID public key (`GET /v1/push/key`) and registers the device (`POST /v1/me/push/subscriptions`). Turning off deletes it. A device signing in as someone else moves to them.
- The CSP allows `worker-src 'self'` for the worker.
- On AWS, push stays recorded-only until `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY` are provided (the private key as a secret).
