# Arrears, repossession and reactivation

Repossession is always a staff decision confirmed by a second person. The system never repossesses, immobilises or locks anything automatically.

## Daily job (`POST /v1/admin/lending/jobs/daily`, scheduler in production)

For each date since the last completed run, in order (capped at 60 days unless `maxCatchUpDays` is raised), for every serviced account:

1. Book interest due and apply credit through the waterfall.
2. **Penalty interest**: `penaltyBpsPerDay` × overdue principal + interest on instalments past `graceDays`. Fees and earlier penalty are excluded, so penalty never compounds on itself. One posting per account per day.
3. **Status**, from the account's frozen terms:

| From | Condition | To | Notice |
| --- | --- | --- | --- |
| active | anything missed | in_arrears | `arrears_notice` |
| in_arrears | nothing missed | active | none |
| active / in_arrears | oldest missed ≥ `repossessionReviewDaysOverdue` days | repossession_review; cure deadline = today + `reactivationWindowDays` | `arrears_repossession_review` (amount, missed count, deadline); each guarantor: `guarantor_arrears_review` |
| repossession_review | reactivation amount fully paid | active | `arrears_cured`; each guarantor: `guarantor_arrears_cured` |
| repossessed | (never automatic) | | |

Notices go by SMS once per event (`notification_log` deduplicates; a failed send is retried on the next run). Staff see every message sent on the account page.

**Guarantors** are told only at review (the serious stage) and when it is cured, not for every missed payment. Only guarantors who signed the account's executed agreement are contacted, at the phone number they confirmed by SMS code when signing; a guarantor who declined or was replaced never is. The agreement's guarantor clause and the item guarantors tick before signing both state that they will receive these messages. Templates and suggested wording: [integrations.md](integrations.md#sms-templates).

Not yet: telling guarantors about repossession or closure, or a formal demand to a guarantor after a shortfall. A demand is a legal step and needs lawyer-approved wording.

One runner at a time across all API instances (advisory lock). Re-running a date changes nothing.

## Reactivation amount

Missed instalments + penalty outstanding + fees outstanding (recovery costs are charged as a fee, e.g. `recovery_cost`, and so are included).

## What the borrower sees (`arrears` in the statement)

`reactivationAmount`, `penaltyOutstanding`, `feesOutstanding`, `arrearsSince`, `reviewStartsOn` (when review will start if nothing is paid), `reviewStartedOn`, `cureDeadline`, `cureDeadlinePassed`, `repossessedOn`, plus `steps`: plain instructions with the exact naira amount, the repayment account and the date. Alongside `missed`: instalments missed, amount missed, oldest missed date, days overdue.

## Staff actions (two people each)

| Action | Requested by | Allowed when | Confirmed by | Effect |
| --- | --- | --- | --- | --- |
| Repossession | collections | repossession_review | manager (not the requester) | repossessed; location, condition, photo refs recorded |
| Release | collections | repossessed and reactivation amount is 0 | manager | active; review fields cleared |
| Close as recovered | collections or manager | review or repossessed, cure deadline passed | manager | closed_recovered |

Closing does not post the asset resale yet. Shortfall or surplus postings come with asset disposal.

## Collections and finance views

- `GET /v1/admin/lending/arrears?status=` (collections, manager): worklist, most overdue first.
- `GET /v1/admin/lending/portfolio` (finance, manager): accounts and principal by days-overdue bucket (current, 1–7, 8–30, 31–60, 61–90, 90+) and PAR30.

## Confirmed rules (founder, 23 Nov 2026)

- Penalty continues to accrue during review and while repossessed, and stops at closure.
- The cure deadline starts when review starts, not when the asset is repossessed.
- The `in_arrears` state starts on the first day anything is missed; penalty starts only after the grace days.

## Grace days

`graceDays` delays both penalty interest and arrears status: an account goes `in_arrears` (and the borrower is texted) only once its oldest unpaid instalment is more than `graceDays` overdue, and returns to `active` as soon as nothing is past grace. Without this, a daily plan would send an arrears notice for a payment one day late. The statement still lists every unpaid instalment.

## Amount to quote

A payment is applied to penalty and fees before instalments. The statement's `missed.amount` is the missed instalments only; `missed.toClear` (equal to the reactivation amount while in arrears) adds penalty and fees. Quote `toClear`: paying only `missed.amount` leaves an instalment part-paid and the account in arrears. The customer app home screen and the console show `toClear`.

## Nightly job and messaging

The scheduled job builds its SMS adapter with the same factory as the API (`createMessaging`), so a real provider applies to arrears notices too. Locally, see `docs/local.md` → test clock.
