import { describe, expect, it } from 'vitest';
import { aprOf, tierApr } from './apr.js';
import { PLACEHOLDER_TIERS, type TermSet } from './terms.js';

const T = (over: Partial<TermSet>): TermSet => ({
  assetPriceKobo: '120000000',
  depositBps: 2000,
  tenorPeriods: 12,
  frequency: 'monthly',
  interestMethod: 'reducing',
  annualInterestBps: 2400,
  penaltyBpsPerDay: 10,
  graceDays: 3,
  repossessionReviewDaysOverdue: 30,
  reactivationWindowDays: 14,
  guarantorsRequired: 1,
  guarantorMaxLiabilityBps: 10_000,
  ...over,
});

describe('APR', () => {
  it('equals the stated rate on a reducing-balance loan with no fees', () => {
    expect(aprOf(T({})).aprBps).toBeGreaterThanOrEqual(2399);
    expect(aprOf(T({})).aprBps).toBeLessThanOrEqual(2401);
  });

  it('is zero with no interest', () => {
    expect(aprOf(T({ annualInterestBps: 0 })).aprBps).toBe(0);
  });

  it('is far above a flat rate, because flat interest is charged on money already repaid', () => {
    const flat = aprOf(T({ interestMethod: 'flat', annualInterestBps: 3000 }));
    // 30% flat over a year, repaid monthly, is roughly 52% APR
    expect(flat.aprBps).toBeGreaterThan(5000);
    expect(flat.aprBps).toBeLessThan(5500);
    expect(flat.effectiveBps).toBeGreaterThan(flat.aprBps);
  });

  it('daily repayments: 30% flat for 365 days is still well above 36%', () => {
    const daily = aprOf(T({ frequency: 'daily', tenorPeriods: 365, interestMethod: 'flat', annualInterestBps: 3000 }));
    expect(daily.aprBps).toBeGreaterThan(5000);
    expect(daily.termDays).toBe(365);
  });

  it('upfront fees raise it', () => {
    expect(aprOf(T({}), 2_000_000n).aprBps).toBeGreaterThan(aprOf(T({})).aprBps);
  });

  it('flags tiers the app stores would refuse: today every placeholder tier breaks the 36% limit', () => {
    for (const [product, tiers] of Object.entries(PLACEHOLDER_TIERS)) {
      for (const [tier, cfg] of Object.entries(tiers)) {
        const a = tierApr(cfg);
        expect([product, tier, a.storeWarnings.some((w) => w.includes('36%'))]).toEqual([product, tier, true]);
        expect(a.highest.aprBps).toBeGreaterThanOrEqual(a.atDefault.aprBps);
      }
    }
    // school fees tiers go down to 60 days: refused by the stores
    expect(tierApr(PLACEHOLDER_TIERS.school_fee_financing.C).storeWarnings.join(' ')).toContain('60 days');
  });

  it('a tier priced within the limits has no warnings', () => {
    const base = PLACEHOLDER_TIERS.motorcycle_ride_to_own.A;
    const ok = {
      ...base,
      interestMethod: 'reducing' as const,
      bounds: { ...base.bounds, annualInterestBps: { min: 2000, default: 2400, max: 3000 }, tenorPeriods: { min: 180, default: 365, max: 545 } },
    };
    expect(tierApr(ok).storeWarnings).toEqual([]);
  });
});
