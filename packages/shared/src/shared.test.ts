import { describe, expect, it } from 'vitest';
import {
  COST_SCALE_BIGINT,
  WEIGHT_SCALE_BIGINT,
  allocateLargestRemainder,
  asAirportId,
  asBps,
  asCostFixed,
  asDistanceMeters,
  asMinuteOfWeek,
  asMoneyCents,
  asSimMinute,
  asUtcOffsetMinutes,
  asWeightFixed,
  asWorldId,
  checkedAdd,
  checkedMul,
  checkedSub,
  costFixedFromRatio,
  createSeededRng,
  divRoundHalfAwayFromZero,
  floorDiv,
  floorMod,
  mulCostFixed,
  mulDivRoundHalfAwayFromZero,
  mulDivRoundSafeInt,
  mulWeightFixed,
  parseBigIntDecimal,
  restoreSeededRng,
  scaleCostToWeight,
  scaleWeightToCost,
  serializeBigIntDecimal,
  simMinuteToLocalParts,
  weightFixedFromRatio,
} from './index.js';

describe('packages/shared branded IDs and units', () => {
  it('validates stable branded IDs and unit bounds', () => {
    expect(asWorldId('world-001')).toBe('world-001');
    expect(asAirportId('APT_SFO')).toBe('APT_SFO');
    expect(() => asWorldId('')).toThrow(RangeError);
    expect(() => asWorldId('bad id with spaces')).toThrow(RangeError);

    expect(asMoneyCents(125_000)).toBe(125_000);
    expect(asDistanceMeters(1_500_000)).toBe(1_500_000);
    expect(() => asDistanceMeters(-1)).toThrow(RangeError);
    expect(asMinuteOfWeek(10_079)).toBe(10_079);
    expect(() => asMinuteOfWeek(10_080)).toThrow(RangeError);
    expect(asUtcOffsetMinutes(-720)).toBe(-720);
    expect(asUtcOffsetMinutes(840)).toBe(840);
    expect(() => asUtcOffsetMinutes(841)).toThrow(RangeError);
    expect(asBps(8500)).toBe(8500);
    expect(() => asBps(10_001)).toThrow(RangeError);
  });

  it('rejects safe-integer overflow in checked arithmetic', () => {
    expect(checkedAdd(10, 20)).toBe(30);
    expect(checkedSub(10, 25)).toBe(-15);
    expect(checkedMul(1234, 5678)).toBe(7_006_652);
    expect(() => checkedAdd(Number.MAX_SAFE_INTEGER, 1)).toThrow(RangeError);
    expect(() => checkedSub(Number.MIN_SAFE_INTEGER, 1)).toThrow(RangeError);
    expect(() => checkedMul(1_000_000_000, 10_000_000)).toThrow(RangeError);
  });

  it('rounds nearest with ties away from zero using bigint intermediates', () => {
    expect(divRoundHalfAwayFromZero(1n, 2n)).toBe(1n);
    expect(divRoundHalfAwayFromZero(-1n, 2n)).toBe(-1n);
    expect(divRoundHalfAwayFromZero(3n, 2n)).toBe(2n);
    expect(divRoundHalfAwayFromZero(-3n, 2n)).toBe(-2n);
    expect(divRoundHalfAwayFromZero(5n, 2n)).toBe(3n);
    expect(divRoundHalfAwayFromZero(-5n, 2n)).toBe(-3n);
    expect(divRoundHalfAwayFromZero(1n, 3n)).toBe(0n);
    expect(divRoundHalfAwayFromZero(2n, 3n)).toBe(1n);
    expect(divRoundHalfAwayFromZero(0n, 5n)).toBe(0n);
    expect(() => divRoundHalfAwayFromZero(1n, 0n)).toThrow(RangeError);

    expect(mulDivRoundHalfAwayFromZero(10n ** 15n, 3n, 2n)).toBe(15n * 10n ** 14n);
    expect(mulDivRoundSafeInt(1_000_000, 1_000_000, 2_000_000)).toBe(500_000);
  });

  it('handles 10^6 cost scale and 10^12 weight scale arithmetic cleanly', () => {
    const c1 = costFixedFromRatio(3n, 2n); // 1.5 * 10^6
    const c2 = costFixedFromRatio(1n, 4n); // 0.25 * 10^6
    expect(c1).toBe(asCostFixed(1_500_000n));
    expect(c2).toBe(asCostFixed(250_000n));
    expect(mulCostFixed(c1, c2)).toBe(asCostFixed(375_000n));

    const w1 = weightFixedFromRatio(1n, 3n);
    expect(w1).toBe(asWeightFixed(333_333_333_333n));
    const wHalf = weightFixedFromRatio(1n, 2n);
    expect(mulWeightFixed(wHalf, wHalf)).toBe(asWeightFixed(250_000_000_000n));

    expect(scaleCostToWeight(asCostFixed(COST_SCALE_BIGINT))).toBe(asWeightFixed(WEIGHT_SCALE_BIGINT));
    expect(scaleWeightToCost(asWeightFixed(1_500_000n))).toBe(asCostFixed(2n));
  });

  it('allocates integer totals via largest remainder with deterministic codepoint tie-breaking', () => {
    const equalTie = allocateLargestRemainder(5n, [
      { id: 'b-item', weight: 1n },
      { id: 'a-item', weight: 1n },
      { id: 'c-item', weight: 1n },
    ]);
    expect(equalTie).toEqual([
      { id: 'b-item', allocated: 2n },
      { id: 'a-item', allocated: 2n },
      { id: 'c-item', allocated: 1n },
    ]);
    const totalAllocated = equalTie.reduce((acc, row) => acc + row.allocated, 0n);
    expect(totalAllocated).toBe(5n);

    expect(() =>
      allocateLargestRemainder(10n, [
        { id: 'x', weight: 0n },
        { id: 'y', weight: 0n },
      ]),
    ).toThrow(RangeError);
  });

  it('converts UTC simulation minutes to fixed-offset airport local time with day rollover', () => {
    expect(floorDiv(-1, 1440)).toBe(-1);
    expect(floorMod(-1, 1440)).toBe(1439);

    // Sim minute 60 (UTC 01:00, day 0) at UTC-8 (-480 min) => previous day 17:00
    const sfo = simMinuteToLocalParts(asSimMinute(60), asUtcOffsetMinutes(-480));
    expect(sfo.dayRollover).toBe(-1);
    expect(sfo.localHour).toBe(17);
    expect(sfo.localMinuteOfHour).toBe(0);
    expect(sfo.localDayOfWeek).toBe(6);
    expect(sfo.localMinuteOfWeek).toBe(asMinuteOfWeek(6 * 1440 + 17 * 60));

    // Sim minute 1380 (UTC 23:00, day 0) at UTC+9 (+540 min) => next day 08:00
    const hnd = simMinuteToLocalParts(asSimMinute(1380), asUtcOffsetMinutes(540));
    expect(hnd.dayRollover).toBe(1);
    expect(hnd.localHour).toBe(8);
    expect(hnd.localMinuteOfHour).toBe(0);
    expect(hnd.localDayOfWeek).toBe(1);
  });

  it('serializes and parses bigint decimal strings safely', () => {
    const big = 9_007_199_254_740_993n;
    const text = serializeBigIntDecimal(big);
    expect(text).toBe('9007199254740993');
    expect(parseBigIntDecimal(text)).toBe(big);
    expect(() => parseBigIntDecimal('12.34')).toThrow(RangeError);
  });
});

describe('packages/shared deterministic seeded RNG', () => {
  it('produces identical pinned golden sequences across platforms and snapshot restores', () => {
    const rngA = createSeededRng('airline-tycoon-m0-golden-seed');
    const rngB = createSeededRng('airline-tycoon-m0-golden-seed');

    const seqA = [rngA.nextUint32(), rngA.nextUint32(), rngA.nextUint32(), rngA.nextUint32()];
    const seqB = [rngB.nextUint32(), rngB.nextUint32(), rngB.nextUint32(), rngB.nextUint32()];
    expect(seqA).toEqual(seqB);
    // Golden pinned sequence for cross-architecture ARM64/x64 parity verification:
    expect(seqA).toEqual([2561400551, 862394204, 978981434, 880513836]);

    const snap = rngA.snapshot();
    const restored = restoreSeededRng(snap);
    expect(restored.nextUint32()).toBe(rngA.nextUint32());
    expect(restored.nextInt(10, 25)).toBe(rngA.nextInt(10, 25));
    expect(restored.nextWeightFixed()).toBe(rngA.nextWeightFixed());
    expect(restored.shuffle([1, 2, 3, 4, 5, 6])).toEqual(rngA.shuffle([1, 2, 3, 4, 5, 6]));
  });
});
