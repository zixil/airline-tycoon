import { describe, expect, it } from 'vitest';
import { asAirlineId } from '@airline-tycoon/shared';
import {
  DEFAULT_WEEKLY_OVERHEAD_CENTS,
  DEPRECIATION_LIFE_WEEKS,
  MINUTES_PER_YEAR,
  assertBalancedLedgerEntries,
  computeAircraftSaleProceedsCents,
  computeNetIncomeCents,
  computeWeeklyDepreciationCents,
  createEmptyLedgerBalances,
  evaluateInsolvency,
  postAircraftPurchase,
  postAircraftSale,
  postInitialEquityFunding,
  postLegSettlement,
  postWeeklyDepreciation,
  postWeeklyInterest,
  postWeeklyOverhead,
  verifyAccountingEquation,
} from './index.js';

describe('packages/simulation double-entry ledger', () => {
  const airlineId = asAirlineId('AIRLINE_PLAYER');

  it('funds initial equity, enforces voluntary purchase cash guard, and prevents duplicate settlements', () => {
    const empty = createEmptyLedgerBalances();
    expect(verifyAccountingEquation(empty)).toBe(true);

    const settled = new Set<string>();
    const funded = postInitialEquityFunding({
      airlineId,
      balances: empty,
      amountCents: 10_000_000_000n,
      settlementId: 'init:AIRLINE_PLAYER',
      settledIds: settled,
    });
    settled.add('init:AIRLINE_PLAYER');
    expect(funded.balances.cash).toBe(10_000_000_000n);
    expect(funded.balances.equity).toBe(10_000_000_000n);
    expect(funded.entries).toHaveLength(2);
    expect(verifyAccountingEquation(funded.balances)).toBe(true);

    // Duplicate settlement is safely skipped
    const dup = postInitialEquityFunding({
      airlineId,
      balances: funded.balances,
      amountCents: 10_000_000_000n,
      settlementId: 'init:AIRLINE_PLAYER',
      settledIds: settled,
    });
    expect(dup.skippedDuplicate).toBe(true);
    expect(dup.entries).toHaveLength(0);
    expect(dup.balances.cash).toBe(10_000_000_000n);

    // Voluntary purchase exceeding cash is rejected without mutating balances
    const tooExpensive = postAircraftPurchase({
      airlineId,
      balances: funded.balances,
      purchasePriceCents: 14_500_000_000n,
      settlementId: 'buy:AC_TOO_BIG',
    });
    expect(tooExpensive.ok).toBe(false);
    if (!tooExpensive.ok) {
      expect(tooExpensive.code).toBe('INSUFFICIENT_CASH');
    }

    // Affordable purchase succeeds
    const bought = postAircraftPurchase({
      airlineId,
      balances: funded.balances,
      purchasePriceCents: 5_200_000_000n,
      settlementId: 'buy:AC_1',
    });
    expect(bought.ok).toBe(true);
    if (bought.ok) {
      expect(bought.balances.cash).toBe(4_800_000_000n);
      expect(bought.balances.aircraft_assets).toBe(5_200_000_000n);
      expect(verifyAccountingEquation(bought.balances)).toBe(true);
    }
  });

  it('depreciates straight-line over 20 years to 20% residual and caps strictly at residual', () => {
    const price = 123_456_789n; // Non-divisible by 1040 to test exact rounding cap
    const residual = (price * 20n + 50n) / 100n; // 24_691_358n
    const maxDepreciable = price - residual;

    let balances = postInitialEquityFunding({
      airlineId,
      balances: createEmptyLedgerBalances(),
      amountCents: 500_000_000n,
      settlementId: 'init:dep-test',
    }).balances;

    const buy = postAircraftPurchase({
      airlineId,
      balances,
      purchasePriceCents: price,
      settlementId: 'buy:AC_DEP',
    });
    expect(buy.ok).toBe(true);
    if (!buy.ok) return;
    balances = buy.balances;

    let accum = 0n;
    for (let week = 1; week <= DEPRECIATION_LIFE_WEEKS + 20; week += 1) {
      const dep = postWeeklyDepreciation({
        airlineId,
        balances,
        purchasePriceCents: price,
        currentAccumulatedDepreciationCents: accum,
        settlementId: `dep:AC_DEP:w${String(week)}`,
      });
      balances = dep.balances;
      accum = dep.newAccumulatedDepreciationCents;
      expect(accum <= maxDepreciable).toBe(true);
      expect(verifyAccountingEquation(balances)).toBe(true);
    }

    expect(accum).toBe(maxDepreciable);
    expect(balances.accumulated_depreciation).toBe(maxDepreciable);
    expect(balances.aircraft_assets - balances.accumulated_depreciation).toBe(residual);
    expect(computeWeeklyDepreciationCents(price, accum)).toBe(0n);
  });

  it('computes aircraft sale proceeds and recognizes gain, loss, and book-value removal cleanly', () => {
    const price = 10_000_000_000n; // $100m
    expect(computeAircraftSaleProceedsCents(price, 0)).toBe(8_000_000_000n); // 80%
    expect(computeAircraftSaleProceedsCents(price, MINUTES_PER_YEAR)).toBe(7_700_000_000n); // 77%
    expect(computeAircraftSaleProceedsCents(price, 10 * MINUTES_PER_YEAR)).toBe(5_000_000_000n); // 50%
    expect(computeAircraftSaleProceedsCents(price, 20 * MINUTES_PER_YEAR)).toBe(2_000_000_000n); // 20%
    expect(computeAircraftSaleProceedsCents(price, 35 * MINUTES_PER_YEAR)).toBe(2_000_000_000n); // floored at 20%

    // Case 1: Immediate sale at age 0 -> 20% loss (prevents buy/sell arbitrage)
    const funded = postInitialEquityFunding({
      airlineId,
      balances: createEmptyLedgerBalances(),
      amountCents: price,
      settlementId: 'init:sale-loss',
    }).balances;
    const bought = postAircraftPurchase({
      airlineId,
      balances: funded,
      purchasePriceCents: price,
      settlementId: 'buy:AC_LOSS',
    });
    expect(bought.ok).toBe(true);
    if (!bought.ok) return;

    const saleLoss = postAircraftSale({
      airlineId,
      balances: bought.balances,
      purchasePriceCents: price,
      accumulatedDepreciationCents: 0n,
      ageMinutes: 0,
      settlementId: 'sell:AC_LOSS',
    });
    expect(saleLoss.saleProceedsCents).toBe(8_000_000_000n);
    expect(saleLoss.bookValueCents).toBe(10_000_000_000n);
    expect(saleLoss.gainOrLossCents).toBe(-2_000_000_000n);
    expect(saleLoss.balances.aircraft_assets).toBe(0n);
    expect(saleLoss.balances.accumulated_depreciation).toBe(0n);
    expect(saleLoss.balances.cash).toBe(8_000_000_000n);
    expect(computeNetIncomeCents(saleLoss.balances)).toBe(-2_000_000_000n);
    expect(verifyAccountingEquation(saleLoss.balances)).toBe(true);

    // Case 2: Sale after heavy depreciation -> gain on disposal (proceeds 77% > book value 70%)
    let balGain = bought.balances;
    const depAccum = 3_000_000_000n;
    // Simulate 30% accumulated depreciation via manual balanced depreciation entries
    balGain = {
      ...balGain,
      accumulated_depreciation: depAccum,
      depreciation_expense: depAccum,
    };
    expect(verifyAccountingEquation(balGain)).toBe(true);

    const saleGain = postAircraftSale({
      airlineId,
      balances: balGain,
      purchasePriceCents: price,
      accumulatedDepreciationCents: depAccum,
      ageMinutes: MINUTES_PER_YEAR,
      settlementId: 'sell:AC_GAIN',
    });
    expect(saleGain.saleProceedsCents).toBe(7_700_000_000n);
    expect(saleGain.bookValueCents).toBe(7_000_000_000n);
    expect(saleGain.gainOrLossCents).toBe(700_000_000n);
    expect(saleGain.balances.aircraft_assets).toBe(0n);
    expect(saleGain.balances.accumulated_depreciation).toBe(0n);
    expect(computeNetIncomeCents(saleGain.balances)).toBe(-2_300_000_000n); // -3B dep + 0.7B gain
    expect(verifyAccountingEquation(saleGain.balances)).toBe(true);
  });

  it('settles mandatory leg costs, weekly overhead, and interest into distressed negative cash / insolvency', () => {
    let balances = postInitialEquityFunding({
      airlineId,
      balances: createEmptyLedgerBalances(),
      amountCents: 1_000_000n,
      settlementId: 'init:insolvency',
    }).balances;

    const leg = postLegSettlement({
      airlineId,
      balances,
      revenueCents: 300_000n,
      operatingCostCents: 1_100_000n,
      settlementId: 'leg:OCC_1',
    });
    balances = leg.balances;
    expect(balances.cash).toBe(200_000n);
    expect(verifyAccountingEquation(balances)).toBe(true);

    const overhead = postWeeklyOverhead({
      airlineId,
      balances,
      settlementId: 'overhead:w1',
    });
    balances = overhead.balances;
    expect(balances.cash).toBe(200_000n - DEFAULT_WEEKLY_OVERHEAD_CENTS); // -300,000n
    expect(verifyAccountingEquation(balances)).toBe(true);

    const interest = postWeeklyInterest({
      airlineId,
      balances,
      principalCents: 52_000_000n,
      annualRateBps: 500n, // 5% annual => 50,000 cents / week
      settlementId: 'interest:w1',
    });
    balances = interest.balances;
    expect(balances.interest_expense).toBe(50_000n);
    expect(balances.cash).toBe(-350_000n);
    expect(verifyAccountingEquation(balances)).toBe(true);

    const mvpInsolvency = evaluateInsolvency(balances);
    expect(mvpInsolvency.isDistressed).toBe(true);
    expect(mvpInsolvency.isInsolvent).toBe(true);
    expect(mvpInsolvency.shortfallCents).toBe(350_000n);

    const withCreditLine = evaluateInsolvency(balances, 500_000n);
    expect(withCreditLine.isDistressed).toBe(true);
    expect(withCreditLine.isInsolvent).toBe(false);
    expect(withCreditLine.shortfallCents).toBe(0n);
  });

  it('rejects malformed or unbalanced ledger entries', () => {
    expect(() => {
      assertBalancedLedgerEntries([
        {
          entryId: 'e1',
          airlineId,
          account: 'cash',
          debitCents: 100n,
          creditCents: 0n,
          transactionId: 'tx:bad',
          settlementId: 's1',
        },
      ]);
    }).toThrow(RangeError);

    expect(() => {
      assertBalancedLedgerEntries([
        {
          entryId: 'e2',
          airlineId,
          account: 'cash',
          debitCents: 100n,
          creditCents: 100n,
          transactionId: 'tx:both',
          settlementId: 's2',
        },
      ]);
    }).toThrow(RangeError);
  });
});
