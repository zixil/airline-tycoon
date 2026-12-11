import {
  COST_SCALE_BIGINT,
  WEIGHT_SCALE_BIGINT,
  allocateLargestRemainder,
  divRoundHalfAwayFromZero,
  type AirportFixture,
  type CostFixed,
  type DistanceMeters,
} from '@airline-tycoon/shared';
import {
  DEFAULT_GRAVITY_ALPHA_COST,
  gravityDistanceDenominator,
  isqrtBigInt,
} from '../lut/index.js';
import type { PassengerSegment } from '../world/index.js';
import { SEGMENT_SHARE_WEIGHTS } from './profiles.js';

export const DEFAULT_GRAVITY_K = 100n;
export const DEFAULT_AFFINITY_BPS = 10_000n; // 1.0
export const DEFAULT_SEASONAL_BPS = 10_000n; // 1.0
const POPULATION_UNIT = 100_000n;
const BPS_SCALE = 10_000n;

export interface ComputeOdDemandParams {
  readonly origin: AirportFixture;
  readonly destination: AirportFixture;
  readonly distanceMeters: DistanceMeters;
  readonly kFactor?: bigint;
  readonly alphaCostFixed?: CostFixed;
  readonly affinityBps?: bigint;
  readonly seasonalBps?: bigint;
}

/**
 * Computes weekly directional potential OD demand D (GAME_DESIGN.md §4):
 * D = round(K * sqrt(P_i/100000 * P_j/100000) * sqrt(I_i * I_j) * T_ij * S / (1 + d_km / 1000)^alpha)
 * - Uses M1-A's exact BigInt isqrtBigInt and gravityDistanceDenominator
 * - Rejects/returns 0 for self-pairs or zero population
 * - Clamps to nonnegative integer trips.
 */
export function computeWeeklyOdDemand(params: ComputeOdDemandParams): bigint {
  const { origin, destination, distanceMeters } = params;
  if (origin.id === destination.id) {
    return 0n;
  }
  if (origin.populationCatchment <= 0 || destination.populationCatchment <= 0) {
    return 0n;
  }
  if (origin.incomeIndexBps <= 0 || destination.incomeIndexBps <= 0) {
    return 0n;
  }

  const kFactor = params.kFactor ?? DEFAULT_GRAVITY_K;
  const alphaCost = params.alphaCostFixed ?? DEFAULT_GRAVITY_ALPHA_COST;
  const affinityBps = params.affinityBps ?? DEFAULT_AFFINITY_BPS;
  const seasonalBps = params.seasonalBps ?? DEFAULT_SEASONAL_BPS;

  if (kFactor <= 0n || affinityBps <= 0n || seasonalBps <= 0n) {
    return 0n;
  }

  // Compute sqrt(P_i * P_j * incBps_i * incBps_j) scaled by WEIGHT_SCALE (10^12) via exact isqrtBigInt
  // with half-away-from-zero rounding: round(sqrt(radicand)) = (isqrt(4 * radicand) + 1) >> 1.
  const radicand =
    BigInt(origin.populationCatchment) *
    BigInt(destination.populationCatchment) *
    BigInt(origin.incomeIndexBps) *
    BigInt(destination.incomeIndexBps) *
    WEIGHT_SCALE_BIGINT *
    WEIGHT_SCALE_BIGINT;

  const rootScaled12 = (isqrtBigInt(radicand << 2n) + 1n) >> 1n;

  // (1 + d_km / 1000)^alpha at COST_SCALE (10^6).
  const denomCost6 = gravityDistanceDenominator(distanceMeters, alphaCost);

  const numerator = kFactor * rootScaled12 * affinityBps * seasonalBps * COST_SCALE_BIGINT;
  const denominator =
    POPULATION_UNIT * BPS_SCALE * WEIGHT_SCALE_BIGINT * BPS_SCALE * BPS_SCALE * denomCost6;

  const rounded = divRoundHalfAwayFromZero(numerator, denominator);
  return rounded > 0n ? rounded : 0n;
}

export type SegmentDemandSplit = Readonly<Record<PassengerSegment, bigint>>;

// Precompute exact largest-remainder splits for r = 0..99 (total weight = 70 + 25 + 5 = 100).
// For any D = 100*q + r (0 <= r < 100), D * w_s = 100*(q*w_s) + r*w_s, so both integer quotients
// and remainders/tie-breakers are 100% algebraically identical to allocateLargestRemainder(D).
export const SEGMENT_REM100_LEISURE = new Uint8Array(100);
export const SEGMENT_REM100_BUSINESS = new Uint8Array(100);
export const SEGMENT_REM100_PREMIUM = new Uint8Array(100);
{
  for (let r = 1; r < 100; r += 1) {
    const split = allocateLargestRemainder(BigInt(r), [
      { id: 'leisure', weight: SEGMENT_SHARE_WEIGHTS.leisure },
      { id: 'business', weight: SEGMENT_SHARE_WEIGHTS.business },
      { id: 'premium', weight: SEGMENT_SHARE_WEIGHTS.premium },
    ]);
    for (const entry of split) {
      if (entry.id === 'leisure') SEGMENT_REM100_LEISURE[r] = Number(entry.allocated);
      else if (entry.id === 'business') SEGMENT_REM100_BUSINESS[r] = Number(entry.allocated);
      else if (entry.id === 'premium') SEGMENT_REM100_PREMIUM[r] = Number(entry.allocated);
    }
  }
}

/**
 * Splits weekly OD demand D into leisure (70%), business (25%), and premium (5%)
 * via deterministic largest remainder so leisure + business + premium === totalDemand.
 */
export function splitDemandBySegment(totalDemand: bigint): SegmentDemandSplit {
  if (totalDemand < 0n) {
    throw new RangeError(`totalDemand must be nonnegative, received ${totalDemand.toString()}`);
  }
  if (totalDemand === 0n) {
    return { leisure: 0n, business: 0n, premium: 0n };
  }
  const q = totalDemand / 100n;
  const r = Number(totalDemand % 100n);
  return {
    leisure: q * 70n + BigInt(SEGMENT_REM100_LEISURE[r] ?? 0),
    business: q * 25n + BigInt(SEGMENT_REM100_BUSINESS[r] ?? 0),
    premium: q * 5n + BigInt(SEGMENT_REM100_PREMIUM[r] ?? 0),
  };
}
