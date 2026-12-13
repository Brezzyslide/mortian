# Terms, schedules and the payment waterfall

## Lifecycle so far

`applied` → **approve on a tier** → `approved` → **contract signed by everyone** → `contracted` → **deposit covered by credit** → `deposit_paid` → asset assigned → **activate** → `active` → … → `settled` → papers handed over → `title_transferred`

`contracted` ↔ `deposit_paid` is worked out from the money in credit: it is updated after every payment (including an unmatched payment assigned by finance), after the manager's countersignature (the deposit may be paid before the last signature), and swept by the daily job. A reversed payment takes the account back to `contracted`. Handover is allowed from either status but still checks the deposit is in credit.

**Left to pay.** `outstanding` counts interest only once each instalment falls due, so on a flat-rate loan it shows little more than principal. The statement's `leftToPay` is what the customer pays if they follow the plan: every unpaid instalment, due or not, plus fees and penalties, less credit. The customer app shows `leftToPay`; the console shows both. 

**Paying off early.** Allowed at any time; the full interest stays payable (business decision). When the money in credit covers every remaining instalment plus fees and penalty (`leftToPay`), it is applied to every instalment at once, their interest is booked, and the account settles that day. Less than that waits in credit for the due dates; more is left in credit after settling. The placeholder contract says so (clause 8) and the borrower acknowledges it as a key term.

**Repayment frequency.** The placeholder tiers are daily, every day including Sundays and holidays, over 365 days (business decision). Weekly and monthly remain available per tier.

Activation is refused until the contract is fully executed (see [contracts.md](contracts.md)) and, for every product except school fees, until a registered asset is assigned (see [assets.md](assets.md)).

Arrears, penalty, repossession and reactivation: see [arrears.md](arrears.md).

## Tiers

- Each product has tiers (A, B, C…). A tier sets every term's default, floor and ceiling, plus frequency and interest method.
- Publishing a tier creates a new **version**; old versions and any account approved on them never change.
- `PLACEHOLDER_TIERS` (one set per finance product; the motorcycle set is `MOTORCYCLE_PLACEHOLDER_TIERS`) exist only so the system runs end to end. Products differ only in price range and term (days); every other rule is the motorcycle's. Every account approved on them is marked `isPlaceholderTerms: true` in statements. **They are not pricing recommendations.**
- A product cannot be switched live without at least one tier and, where signing is required, an approved agreement template (`409 no_tiers` / `no_template`). Otherwise it would take applications that could never be approved or signed.

| Term | Unit |
| --- | --- |
| `assetPriceKobo` | integer kobo (string) |
| `depositBps`, `annualInterestBps`, `guarantorMaxLiabilityBps` | basis points (100 = 1%) |
| `penaltyBpsPerDay` | basis points per day on overdue amount |
| `tenorPeriods` | number of instalments |
| `graceDays`, `repossessionReviewDaysOverdue`, `reactivationWindowDays` | days |
| `guarantorsRequired` | count |

## APR

Every tier shows its true yearly cost (`packages/finance/src/apr.ts`): the nominal annual rate that makes the instalments worth exactly the amount financed (the US TILA method, which the app stores use), plus the compounded effective rate. Upfront fees, when passed in, raise it. It's a disclosure figure only: amounts come from the real kobo schedule and nothing is posted from it.

- `GET /admin/lending/tiers/:product` returns `apr` per tier: at the defaults, the highest reachable within the bounds, the shortest term, and `storeWarnings`.
- `POST /admin/lending/tiers/apr` previews an unpublished configuration. The console checks it before publishing, and terms the stores refuse (above 36% APR, or repaid in 60 days or less) need a deliberate "publish anyway".
- Borrowers see it in their key terms before signing: "APR, the true yearly cost of borrowing".

Flat interest charged daily is roughly double its stated rate as an APR: 30% flat over a year is about 64%. The placeholder tiers all break the 36% limit.

## School fees

School fees finance no asset. The approved "price" is the fee.

1. An underwriter records the school, pupil, term and the school's bank account (`POST /admin/lending/accounts/:ref/school`). The agreement names them, so they are fixed once an agreement is issued; issuing without them is refused (`school_details_missing`).
2. The agreement is the school fee loan wording: no asset, no repossession. Falling behind leads to the guarantors being asked to pay; the borrower's key terms say so and that no cash is paid to them.
3. Starting the loan (activation) posts the fee as owed to the school (`fin:payable:school:<ref>`) instead of an asset sale, and is refused without school details (`no_school_details`).
4. Finance records the bank transfer that paid the school (`POST /admin/lending/accounts/:ref/school/paid`, transfer reference): debit the payable, credit `fin:clearing:disbursements`. Once only; the person who recorded the bank details cannot record the payment.

The customer sees the school, pupil and term, and when we paid it; never the school's bank details.

## Applications

Customers apply in the app with everything staff need (`ApplicationService`, packages/finance/src/applications.ts). Nothing is created until the whole form passes.

**What every applicant gives**, asked once and reused (`applicant_profile`, a new immutable version on each change). On a later application they are shown their details and confirm "still correct?"; the version they confirmed is sent, and a stale one is refused (`409 profile_changed`).

| Part | Stored |
|---|---|
| Home address | street, area, landmark, LGA, state, years there |
| Work | employed, self-employed, trader, rider, student, other; employer or business (not needed for student or other); years |
| Monthly income | band: under ₦50k, ₦50k–150k, ₦150k–300k, ₦300k–600k, over ₦600k |
| Commitments | rent band (none, under ₦20k, ₦20k–50k, ₦50k–100k, over ₦100k); up to 5 other loans, each lender and monthly payment in kobo |
| How they will repay | salary, business takings, dispatch earnings, family support, other (with a few words) |

Income and rent are text codes, never numbers. Every amount the applicant types (price, fee, loan payment) is whole kobo, sent as a string.

**Each application** (`loan_application`) adds:

| Product | Details | Documents |
|---|---|---|
| Motorcycle ride-to-own | years riding; dispatch, own business or personal | accepted, current driver's licence (the person's) |
| Phone financing | make, model, storage, price, seller and seller's phone | seller's quote or invoice |
| Buy and deliver | item, price, seller and seller's phone | seller's quote or invoice |
| School fees | school name and address, pupil, class, term, fee, school's bank account | the school's fee bill |
| Business equipment | item, supplier and phone, quoted price, business name and activity, CAC number if registered, supplier's bank account (optional) | supplier's quote; CAC certificate if a CAC number is given |

plus one to three guarantors (name, phone, relationship, address; not the applicant's own phone) and three declarations, ticked and timestamped with their wording version (`DECLARATIONS_VERSION`). Product documents are uploaded with `?application=<reference>` and belong to that application only.

**Review.** Staff accept or reject three parts (applicant details, product details, guarantors) with a reason the applicant sees; documents are reviewed as before. Decisions are append-only (`loan_application_review`) and tied to the version reviewed: when the applicant changes a part, an earlier decision on it stops counting. The applicant can change only parts that are not accepted. Staff cannot review their own application.

**Approval** needs every part and document accepted (`409 application_incomplete`; `application_missing` for accounts with no in-app application, e.g. opened before this change). Approval freezes the application in the same transaction, and the database refuses any later change. The agreement takes the borrower's address from the frozen application (`{{borrower.address}}`), so later edits to their details never reach it.

**Affordability**, beside the approval form: the proposed repayment as a monthly amount (instalment × 30 for daily, × 52/12 for weekly) plus stated rent (top of the band) and loan payments, over the bottom of the income band. Above 40% (`AFFORDABILITY_WARN_BPS`, an open decision) it shows a warning; with the under-₦50k band there is nothing to divide by and it always warns. It never approves or declines.

**Customer-entered bank details** (school, supplier) are shown to staff marked "customer-entered". A school is paid only to the account staff recorded *and* someone other than the recorder confirmed with the school itself, saying how (`POST …/school/confirm`). Recording the details again clears the confirmation, and the database refuses a payment without one. There is no supplier payment path yet; supplier details are shown for reference.

`REQUIRE_APPLICATION` (default `true`) can only be turned off in development and test, where one-tap applications without the form still work.

## Approval

- The customer's ID check must be complete first (`409 identity_incomplete` or `id_expired`); see customer-app.md, "ID check before a loan". Staff see it at `GET /v1/admin/lending/accounts/:reference/identity`.
- Within the tier's bounds: the underwriter approves directly.
- Outside: the underwriter's request becomes a pending **approval request** (reason required). A manager confirms it **from their own session**. The database refuses a snapshot where the second approver is the requester.
- Approved terms are copied into an immutable `term_snapshot`. The schedule (and, in Phase 2, the contract) is generated from it.

## Schedules

- Flat: interest on the original principal for the whole tenor, spread evenly.
- Reducing: equal instalments, interest on the remaining balance.
- All integer kobo. Principal always sums exactly to the financed amount; the last instalment absorbs rounding. Verified by property tests over random terms.
- Dates are Lagos calendar dates; monthly dates keep the anchor day and clamp to month end.

## Waterfall

Default order: **fees → penalty → overdue interest → overdue principal → current interest → current principal**, oldest first within each. Only amounts already due are paid. Anything left stays as credit and is applied when the next instalment falls due (`POST /admin/lending/jobs/daily`).

Payments are applied immediately after the webhook posts. If that fails, the money stays in credit and the daily job applies it.

## Fees

- Finance or a manager charges a fee.
- A waiver is requested by collections or finance and confirmed by a different manager. Only the unpaid remainder is waived, by a ledger entry; the fee row records both people.

## Borrower statement (`GET /v1/me/accounts/:reference`)

Outstanding principal, interest, fees and penalty; credit; **missed instalments, amount missed, oldest missed date and days overdue**; next due; percent paid off; every instalment with its state (`paid`, `part_paid`, `missed`, `due`, `upcoming`); repayment account number.

## Routes

| Method | Path | Who |
| --- | --- | --- |
| POST | `/me/applications` `{ productCode }` | customer; product must be live |
| GET | `/me/accounts`, `/me/accounts/:reference` | owner only (others get 404) |
| POST | `/admin/lending/products/:product/live` `{ live }` | super_admin |
| GET | `/admin/lending/tiers/:product` | underwriter, manager |
| POST | `/admin/lending/tiers/:product/:tier` `{ config, note? }` | manager |
| POST | `/admin/lending/tiers/seed-placeholders` | super_admin |
| GET | `/admin/lending/accounts/:reference` | underwriter, collections, finance, manager |
| POST | `/admin/lending/accounts/:reference/approve` `{ tier, assetPriceKobo, adjustments?, reason? }` | underwriter |
| POST | `/admin/lending/accounts/:reference/activate` `{ startDate? }` | manager |
| POST | `/admin/lending/accounts/:reference/fees` `{ code, amountKobo }` | finance, manager |
| POST | `/admin/lending/fees/:feeChargeId/waiver-requests` `{ reason }` | collections, finance |
| GET | `/admin/lending/approvals` | manager |
| POST | `/admin/lending/approvals/:id/decide` `{ decision, note }` | manager (not the requester) |
| POST | `/admin/lending/jobs/daily` `{ asOf?, maxCatchUpDays? }` | super_admin (scheduler in production) |
