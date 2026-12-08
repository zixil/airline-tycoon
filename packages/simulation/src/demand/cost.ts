import {
  asCostFixed,
  asUtcOffsetMinutes,
  divRoundHalfAwayFromZero,
  mulDivRoundHalfAwayFromZero,
  simMinuteToLocalParts,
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
