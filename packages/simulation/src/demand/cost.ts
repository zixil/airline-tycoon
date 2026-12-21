import {
  asCostFixed,
  asUtcOffsetMinutes,
  divRoundHalfAwayFromZero,
  mulDivRoundHalfAwayFromZero,
  simMinuteToLocalParts,
  type CabinClass4,
  type CostFixed,
  type DistanceMeters,
  type SimMinute,
} from '@airline-tycoon/shared';
import { computeLegBlockMinutes } from '../fleet/feasibility.js';
import type { PassengerSegment } from '../world/index.js';
import {
  LOCAL_ARRIVAL_PENALTY_COST,
  LOCAL_DEPARTURE_PENALTY_COST,
  REFERENCE_JET_CRUISE_KMH,
  SEGMENT_COEFFICIENTS,
} from './profiles.js';

export const MIN_REFERENCE_DIRECT_MINUTES = 60;

/**
 * Reference fare in cents: round(5000 + 12 * d_km) where d_km = directDistanceMeters / 1000
 * (GAME_DESIGN.md §4).
 */
export function computeReferenceFareCents(directDistanceMeters: DistanceMeters): bigint {
  if (directDistanceMeters <= 0) {
    throw new RangeError(
      `directDistanceMeters must be positive, received ${String(directDistanceMeters)}`,
    );
  }
  const distancePart = divRoundHalfAwayFromZero(12n * BigInt(directDistanceMeters), 1_000n);
  return 5_000n + distancePart;
}

/**
 * OD-specific reference direct flight minutes denominator: max(60, referenceBlockMinutes(origin, dest)),
 * computed using REFERENCE_JET_CRUISE_KMH so faster/slower aircraft affect elapsedMinutes / max(60, directMinutes).
 */
export function computeReferenceDirectMinutes(directDistanceMeters: DistanceMeters): number {
  const refBlock = computeLegBlockMinutes(directDistanceMeters, REFERENCE_JET_CRUISE_KMH);
  return Math.max(MIN_REFERENCE_DIRECT_MINUTES, refBlock);
}

export interface GeneralizedCostInput {
  readonly segment: PassengerSegment;
  readonly fareCents: bigint;
  readonly directDistanceMeters: DistanceMeters;
  readonly elapsedMinutes: number;
  readonly departureMinute: SimMinute;
  readonly arrivalMinute: SimMinute;
  readonly utcAnchorMinute: SimMinute;
  readonly originUtcOffsetMinutes: number;
  readonly destinationUtcOffsetMinutes: number;
  readonly stops: number;
  readonly selfTransfers?: number;
}

/**
 * Fixed-point generalized cost G_p at COST_SCALE = 10^6 (GAME_DESIGN.md §4):
 * G = alpha_s * fare / referenceFare
 *   + beta_s  * elapsedMinutes / max(60, directMinutes)
 *   + gamma_s * abs(departure - anchor) / 240
 *   + delta_s * stops
 *   + eta_s   * selfTransfers
 *   + Pdep(s, depLocalHour)
 *   + Parr(s, arrLocalHour).
 */
export function computeItineraryGeneralizedCost(input: GeneralizedCostInput): CostFixed {
  if (input.fareCents < 0n) {
    throw new RangeError(`fareCents must be nonnegative, received ${input.fareCents.toString()}`);
  }
  if (!Number.isSafeInteger(input.elapsedMinutes) || input.elapsedMinutes <= 0) {
    throw new RangeError(`elapsedMinutes must be a positive integer, received ${String(input.elapsedMinutes)}`);
  }
  if (!Number.isSafeInteger(input.stops) || input.stops < 0) {
    throw new RangeError(`stops must be a nonnegative integer, received ${String(input.stops)}`);
  }
  const selfTransfers = input.selfTransfers ?? 0;
  if (!Number.isSafeInteger(selfTransfers) || selfTransfers < 0) {
    throw new RangeError(`selfTransfers must be a nonnegative integer, received ${String(selfTransfers)}`);
  }

  const coeff = SEGMENT_COEFFICIENTS[input.segment];
  const referenceFareCents = computeReferenceFareCents(input.directDistanceMeters);
  const denomDirectMinutes = computeReferenceDirectMinutes(input.directDistanceMeters);
  const displacementMinutes = Math.abs(
    Number(input.departureMinute) - Number(input.utcAnchorMinute),
  );

  const fareTerm = mulDivRoundHalfAwayFromZero(
    coeff.alphaCost,
    input.fareCents,
    referenceFareCents,
  );
  const timeTerm = mulDivRoundHalfAwayFromZero(
    coeff.betaCost,
    BigInt(input.elapsedMinutes),
    BigInt(denomDirectMinutes),
  );
  const dispTerm = mulDivRoundHalfAwayFromZero(
    coeff.gammaCost,
    BigInt(displacementMinutes),
    240n,
  );
  const stopsTerm = coeff.deltaCost * BigInt(input.stops);
  const selfTransferTerm = coeff.etaCost * BigInt(selfTransfers);

  const depLocalHour = simMinuteToLocalParts(
    input.departureMinute,
    asUtcOffsetMinutes(input.originUtcOffsetMinutes),
  ).localHour;
  const arrLocalHour = simMinuteToLocalParts(
    input.arrivalMinute,
    asUtcOffsetMinutes(input.destinationUtcOffsetMinutes),
  ).localHour;

  const depPenalty = LOCAL_DEPARTURE_PENALTY_COST[input.segment][depLocalHour] ?? asCostFixed(0n);
  const arrPenalty = LOCAL_ARRIVAL_PENALTY_COST[input.segment][arrLocalHour] ?? asCostFixed(0n);

  return asCostFixed(
    fareTerm + timeTerm + dispTerm + stopsTerm + selfTransferTerm + depPenalty + arrPenalty,
  );
}

/**
 * Deterministic fixed-point cabin utility benefit (at COST_SCALE = 10^6) subtracted from
 * generalized cost G_p for multi-cabin fare offers (Increment P1-1.7).
 *
 * Calibrated against SEGMENT_COEFFICIENTS alpha_s (leisure=1.00, business=0.45, premium=0.25)
 * and CABIN_REFERENCE_FARE_MULTIPLIERS_BPS (1.00x / 1.55x / 2.80x / 4.50x), while preserving
 * hardware comfort differences between Slimline (9300 bps) vs Standard (10000 bps) Economy
 * and Regional (13500 bps) vs Lie-Flat (16500 bps) Business via exact integer interpolation.
 */
export function computeCabinUtilityCostAdjustment(
  segment: PassengerSegment,
  cabinClass: CabinClass4,
  comfortBps: number,
): CostFixed {
  const clampedBps = Math.max(8_000, Math.min(22_000, Math.trunc(comfortBps)));
  if (cabinClass === 'economy') {
    // Slimline (9300 bps) vs Standard (10000 bps)
    const slimlinePenalty =
      segment === 'leisure' ? -50_000n : segment === 'business' ? -100_000n : -150_000n;
    if (clampedBps >= 10_000) return asCostFixed(0n);
    if (clampedBps <= 9_300) return asCostFixed(slimlinePenalty);
    // Linear integer interpolation in [9300, 10000] -> [slimlinePenalty, 0]
    const delta = BigInt(10_000 - clampedBps);
    return asCostFixed(divRoundHalfAwayFromZero(slimlinePenalty * delta, 700n));
  }
  if (cabinClass === 'premiumEconomy') {
    const benefit =
      segment === 'leisure' ? 250_000n : segment === 'business' ? 280_000n : 280_000n;
    return asCostFixed(benefit);
  }
  if (cabinClass === 'business') {
    // Regional Business (13500 bps) vs Lie-Flat Business (16500 bps)
    const regionalBenefit =
      segment === 'leisure' ? 550_000n : segment === 'business' ? 780_000n : 680_000n;
    const lieFlatBenefit =
      segment === 'leisure' ? 700_000n : segment === 'business' ? 960_000n : 920_000n;
    if (clampedBps <= 13_500) return asCostFixed(regionalBenefit);
    if (clampedBps >= 16_500) return asCostFixed(lieFlatBenefit);
    const span = lieFlatBenefit - regionalBenefit;
    const offset = BigInt(clampedBps - 13_500);
    return asCostFixed(regionalBenefit + divRoundHalfAwayFromZero(span * offset, 3_000n));
  }
  // First Class (19500 bps)
  const firstBenefit =
    segment === 'leisure' ? 900_000n : segment === 'business' ? 1_250_000n : 1_360_000n;
  return asCostFixed(firstBenefit);
}
