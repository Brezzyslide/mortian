import { financedPrincipalOf, generateSchedule, PERIODS_PER_YEAR } from './schedule.js';
import type { Frequency, TermSet, TierConfig } from './terms.js';

/**
 * Annual percentage rate: a disclosure figure, not a money path. Amounts are integer kobo from
 * the real schedule; only the rate solved from them is a float, and nothing is ever posted from it.
 *
 * APR here is the nominal annual rate (periodic rate × periods per year) that makes the
 * instalments worth exactly the amount the borrower actually receives, the method used for US
 * TILA APRs and by app-store loan rules. Upfront fees reduce what is received, so they raise it.
 * The effective annual rate (compounded) is returned alongside.
 */
export interface Apr {
  /** Nominal APR in basis points (3600 = 36%). */
  readonly aprBps: number;
  /** Effective annual rate in basis points, compounding every period. */
  readonly effectiveBps: number;
  /** Days from the start to the last instalment. */
  readonly termDays: number;
}

/** App store loan rules (Apple 3.2.2(ix); Google Play in the US): above this APR, or this short, is refused. */
export const STORE_MAX_APR_BPS = 3600;
export const STORE_MIN_TERM_DAYS = 61;

const DAYS_PER_PERIOD: Record<Frequency, number> = { daily: 1, weekly: 7, monthly: 30 };

export function aprOf(terms: TermSet, upfrontFeesKobo = 0n): Apr {
  const schedule = generateSchedule(terms, '2026-01-01');
  const payments = schedule.map((s) => Number(s.principal + s.interest));
  const received = Number(financedPrincipalOf(terms) - upfrontFeesKobo);
  const ppy = Number(PERIODS_PER_YEAR[terms.frequency]);
  const termDays = terms.tenorPeriods * DAYS_PER_PERIOD[terms.frequency];
  if (received <= 0) return { aprBps: 0, effectiveBps: 0, termDays };
  const r = periodicRate(payments, received);
  return {
    aprBps: Math.round(r * ppy * 10_000),
    effectiveBps: Math.round((Math.pow(1 + r, ppy) - 1) * 10_000),
    termDays,
  };
}

/** The periodic rate at which the payments are worth `received` today (bisection; r ≥ 0). */
function periodicRate(payments: number[], received: number): number {
  const pv = (r: number) => payments.reduce((sum, p, i) => sum + p / Math.pow(1 + r, i + 1), 0);
  if (pv(0) <= received) return 0; // nothing above principal is paid
  let lo = 0;
  let hi = 1; // 100% a period: far above any real loan
  for (let i = 0; i < 200 && hi - lo > 1e-15; i++) {
    const mid = (lo + hi) / 2;
    if (pv(mid) > received) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

export interface TierApr {
  /** APR on the tier's default terms. */
  readonly atDefault: Apr;
  /** The highest APR an underwriter can approve within the tier's bounds without a second approver. */
  readonly highest: Apr;
  /** Shortest term the tier allows, in days. */
  readonly shortestTermDays: number;
  /** Plain-language reasons the app stores would refuse loans on this tier; empty when none. */
  readonly storeWarnings: string[];
}

/**
 * APR for a tier, at its defaults and at its worst case within bounds (highest rate and deposit,
 * with the term that gives the highest APR). Uses the tier's lowest price; flat and reducing APRs
 * do not depend on the price beyond kobo rounding.
 */
export function tierApr(config: TierConfig): TierApr {
  const b = config.bounds;
  const base = (over: Partial<TermSet>): TermSet => ({
    assetPriceKobo: config.assetPriceKobo.min,
    frequency: config.frequency,
    interestMethod: config.interestMethod,
    depositBps: b.depositBps.default,
    tenorPeriods: b.tenorPeriods.default,
    annualInterestBps: b.annualInterestBps.default,
    penaltyBpsPerDay: b.penaltyBpsPerDay.default,
    graceDays: b.graceDays.default,
    repossessionReviewDaysOverdue: b.repossessionReviewDaysOverdue.default,
    reactivationWindowDays: b.reactivationWindowDays.default,
    guarantorsRequired: b.guarantorsRequired.default,
    guarantorMaxLiabilityBps: b.guarantorMaxLiabilityBps.default,
    ...over,
  });
  const atDefault = aprOf(base({}));
  const candidates = [b.tenorPeriods.min, b.tenorPeriods.default, b.tenorPeriods.max].map((tenorPeriods) =>
    aprOf(base({ tenorPeriods, annualInterestBps: b.annualInterestBps.max, depositBps: b.depositBps.min })),
  );
  const highest = candidates.reduce((a, c) => (c.aprBps > a.aprBps ? c : a));
  const shortestTermDays = b.tenorPeriods.min * DAYS_PER_PERIOD[config.frequency];
  const storeWarnings: string[] = [];
  if (atDefault.aprBps > STORE_MAX_APR_BPS) storeWarnings.push(`APR at the defaults is ${pct(atDefault.aprBps)}, above the app stores' 36% limit.`);
  else if (highest.aprBps > STORE_MAX_APR_BPS) storeWarnings.push(`APR can reach ${pct(highest.aprBps)} within these bounds, above the app stores' 36% limit.`);
  if (shortestTermDays < STORE_MIN_TERM_DAYS) storeWarnings.push(`The shortest term is ${shortestTermDays} days; the app stores refuse loans repaid in 60 days or less.`);
  return { atDefault, highest, shortestTermDays, storeWarnings };
}

export const pct = (bps: number) => `${(bps / 100).toFixed(1)}%`;
