import { describe, expect, it } from 'vitest';
import {
  COST_SCALE,
  COST_SCALE_BIGINT,
  WEIGHT_SCALE,
  WEIGHT_SCALE_BIGINT,
  asCostFixed,
  asDistanceMeters,
  asWeightFixed,
} from '@airline-tycoon/shared';
import {
  DEFAULT_GRAVITY_ALPHA_COST,
  EXP_NEG_MAX_COST,
  LN_2_WEIGHT_SCALED,
  LUT_HASH,
  SIGMOID_MAX_COST,
  SIGMOID_MIN_COST,
  expNegWeight,
  gravityDistanceDecay,
  gravityDistanceDenominator,
  isqrtBigInt,
  lnCostFixed,
  lnFromWeightSum,
  lnScaled12,
  precomputeDistanceDecayTable,
  sigmoidWeight,
  sqrtCostFixed,
  sqrtWeightFixed,
} from './index.js';
import { RULES_VERSION } from '../clock/index.js';

describe('packages/simulation versioned nonlinear LUTs', () => {
  it('computes a stable deterministic LUT_HASH included in RULES_VERSION', () => {
    expect(LUT_HASH).toMatch(/^[a-f0-9]{64}$/);
    expect(RULES_VERSION).toContain(LUT_HASH.slice(0, 12));
    // Reference ln(2) * 10^12 = 693147180559.9453... -> rounds to 693147180560
    expect(LN_2_WEIGHT_SCALED).toBe(693_147_180_560n);
  });

  it('expNegWeight satisfies bounds, monotonicity, saturation, and tight error against Math.exp', () => {
    expect(expNegWeight(asCostFixed(0n))).toBe(WEIGHT_SCALE_BIGINT);
    expect(expNegWeight(asCostFixed(EXP_NEG_MAX_COST))).toBe(0n);
    expect(expNegWeight(asCostFixed(100_000_000n))).toBe(0n);
    expect(() => expNegWeight(asCostFixed(-1n))).toThrow(RangeError);

    let maxAbsError = 0;
    let prev = WEIGHT_SCALE_BIGINT;
    // Sample grid points and midpoints across 0..32
    for (let xMilli = 0; xMilli <= 32_000; xMilli += 13) {
      for (const frac of [0, 333, 500, 777]) {
        const xCostVal = BigInt(xMilli) * 1_000n + BigInt(frac);
        if (xCostVal > EXP_NEG_MAX_COST) {
          continue;
        }
        const got = expNegWeight(asCostFixed(xCostVal));
        expect(got <= prev).toBe(true);
        prev = got;

        const xFloat = Number(xCostVal) / COST_SCALE;
        const ref = Math.exp(-xFloat);
        const absErr = Math.abs(Number(got) / WEIGHT_SCALE - ref);
        if (absErr > maxAbsError) {
          maxAbsError = absErr;
        }
      }
    }
    // Linear interpolation on step 0.001 has theoretical max error h^2/8 = 1.25e-7
    expect(maxAbsError).toBeLessThan(2e-7);
  });

  it('lnScaled12 and lnCostFixed handle power-of-two reduction, huge bigints, and invalid inputs', () => {
    expect(() => lnScaled12(0n)).toThrow(RangeError);
    expect(() => lnScaled12(-5n)).toThrow(RangeError);
    expect(() => lnScaled12(10n, 0n)).toThrow(RangeError);

    expect(lnCostFixed(COST_SCALE_BIGINT)).toBe(0n);
    expect(lnCostFixed(2n * COST_SCALE_BIGINT)).toBe(693_147n);
    expect(lnCostFixed(500_000n)).toBe(-693_147n);
    expect(lnFromWeightSum(WEIGHT_SCALE_BIGINT)).toBe(0n);

    // Wide range including sub-unit and large numbers
    const samples = [
      1e-6, 1e-4, 0.01, 0.25, 0.5, 0.9999, 1.0, 1.0005, 1.3333, 1.5, 1.9995, 2.0, 2.718281,
      10, 123.456, 1000, 1_000_000,
    ];
    let maxErr12 = 0;
    let maxErrCost = 0;
    for (const s of samples) {
      const scaled = BigInt(Math.round(s * COST_SCALE));
      const got12 = lnScaled12(scaled, COST_SCALE_BIGINT);
      const gotCost = lnCostFixed(scaled, COST_SCALE_BIGINT);
      const ref = Math.log(Number(scaled) / COST_SCALE);

      const err12 = Math.abs(Number(got12) / WEIGHT_SCALE - ref);
      const errCost = Math.abs(Number(gotCost) / COST_SCALE - ref);
      if (err12 > maxErr12) maxErr12 = err12;
      if (errCost > maxErrCost) maxErrCost = errCost;
    }
    expect(maxErr12).toBeLessThan(2e-7);
    expect(maxErrCost).toBeLessThan(1e-6);

    // Overflow safety with very large bigint (10^30 at WEIGHT_SCALE)
    const huge = 10n ** 30n;
    const lnHuge = lnScaled12(huge, WEIGHT_SCALE_BIGINT); // ln(10^18) = 18 * ln(10) ≈ 41.44653167389282
    const refHuge = 18 * Math.log(10);
    expect(Math.abs(Number(lnHuge) / WEIGHT_SCALE - refHuge)).toBeLessThan(1e-6);
  });

  it('sigmoidWeight preserves exact symmetry, endpoint saturation, and tight accuracy', () => {
    expect(sigmoidWeight(asCostFixed(0n))).toBe(500_000_000_000n);
    expect(sigmoidWeight(asCostFixed(SIGMOID_MAX_COST))).toBe(WEIGHT_SCALE_BIGINT);
    expect(sigmoidWeight(asCostFixed(SIGMOID_MIN_COST))).toBe(0n);
    expect(sigmoidWeight(asCostFixed(99_000_000n))).toBe(WEIGHT_SCALE_BIGINT);
    expect(sigmoidWeight(asCostFixed(-99_000_000n))).toBe(0n);

    let maxAbsError = 0;
    for (let xMilli = 0; xMilli <= 32_000; xMilli += 37) {
      const posX = asCostFixed(BigInt(xMilli) * 1_000n + 500n);
      if (posX > SIGMOID_MAX_COST) {
        continue;
      }
      const negX = asCostFixed(0n - posX);
      const sPos = sigmoidWeight(posX);
      const sNeg = sigmoidWeight(negX);
      expect(sPos + sNeg).toBe(WEIGHT_SCALE_BIGINT);

      const xFloat = Number(posX) / COST_SCALE;
      const refPos = 1 / (1 + Math.exp(-xFloat));
      const err = Math.abs(Number(sPos) / WEIGHT_SCALE - refPos);
      if (err > maxAbsError) {
        maxAbsError = err;
      }
    }
    expect(maxAbsError).toBeLessThan(1e-7);
  });

  it('computes exact BigInt sqrt and accurate gravity distance decay across Earth distances', () => {
    expect(() => isqrtBigInt(-1n)).toThrow(RangeError);
    expect(isqrtBigInt(0n)).toBe(0n);
    expect(isqrtBigInt(1n)).toBe(1n);
    expect(isqrtBigInt(99n)).toBe(9n);
    expect(isqrtBigInt(100n)).toBe(10n);
    // Overflow safety for huge bigint
    expect(isqrtBigInt(10n ** 40n)).toBe(10n ** 20n);

    expect(sqrtCostFixed(asCostFixed(2_000_000n))).toBe(1_414_214n); // sqrt(2) * 10^6 = 1414213.56 -> 1414214
    expect(sqrtWeightFixed(asWeightFixed(2n * WEIGHT_SCALE_BIGINT))).toBe(1_414_213_562_373n);

    // Distance decay 1 / (1 + d_km / 1000)^1.2 across 0..20,015 km
    expect(gravityDistanceDecay(asDistanceMeters(0))).toBe(WEIGHT_SCALE_BIGINT);
    let maxRelError = 0;
    for (const meters of [100_000, 500_000, 1_000_000, 2_500_000, 5_432_100, 10_000_000, 20_015_000]) {
      const got = gravityDistanceDecay(asDistanceMeters(meters), DEFAULT_GRAVITY_ALPHA_COST);
      const dKm = meters / 1000;
      const ref = Math.pow(1 + dKm / 1000, -1.2);
      const relErr = Math.abs(Number(got) / WEIGHT_SCALE - ref) / ref;
      if (relErr > maxRelError) {
        maxRelError = relErr;
      }

      const denom = gravityDistanceDenominator(asDistanceMeters(meters));
      const refDenom = Math.pow(1 + dKm / 1000, 1.2);
      expect(Math.abs(Number(denom) / COST_SCALE - refDenom) / refDenom).toBeLessThan(2e-6);
    }
    expect(maxRelError).toBeLessThan(2e-6);

    const table = precomputeDistanceDecayTable([
      { id: 'WST-EST', distanceMeters: asDistanceMeters(4_150_000) },
      { id: 'WST-HND', distanceMeters: asDistanceMeters(8_280_000) },
    ]);
    expect(table.get('WST-EST')).toBe(gravityDistanceDecay(asDistanceMeters(4_150_000)));
    expect(table.get('WST-HND')).toBe(gravityDistanceDecay(asDistanceMeters(8_280_000)));
  });
});
