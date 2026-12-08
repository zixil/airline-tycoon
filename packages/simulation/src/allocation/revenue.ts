import {
  allocateLargestRemainder,
  type DistanceMeters,
  type OccurrenceId,
} from '@airline-tycoon/shared';

export interface ProrateLegInput {
  readonly occurrenceId: OccurrenceId;
  readonly standaloneFareCents: bigint;
  readonly distanceMeters: DistanceMeters;
}

/**
 * Prorates locked aggregate booking revenue (totalFareCents * passengerCount) across constituent
 * physical legs (GAME_DESIGN.md §5 & ARCHITECTURE.md §10):
 * - Weighted by standalone leg fares (UpsertService.fareCents)
 * - Falls back to integer leg distanceMeters when all constituent standalone fares are 0
 * - Uses largest remainder with deterministic codepoint tie-breaking on legOccurrenceId
 * - Guarantees sum(legRevenueCents) === totalFareCents * passengerCount.
 */
export function prorateItineraryRevenueCents(params: {
  readonly totalFareCents: bigint;
  readonly passengerCount: number;
  readonly legs: readonly ProrateLegInput[];
}): readonly bigint[] {
  const { totalFareCents, passengerCount, legs } = params;

  if (totalFareCents < 0n) {
    throw new RangeError(`totalFareCents must be nonnegative, received ${totalFareCents.toString()}`);
  }
  if (!Number.isSafeInteger(passengerCount) || passengerCount < 0) {
    throw new RangeError(`passengerCount must be a nonnegative integer, received ${String(passengerCount)}`);
  }
  if (legs.length === 0) {
    throw new RangeError('prorateItineraryRevenueCents requires at least one leg');
  }

  const totalBookingRevenueCents = totalFareCents * BigInt(passengerCount);
  if (totalBookingRevenueCents === 0n) {
    return new Array<bigint>(legs.length).fill(0n);
  }
  if (legs.length === 1) {
    return [totalBookingRevenueCents];
  }

  let sumStandaloneFares = 0n;
  for (const leg of legs) {
    if (leg.standaloneFareCents < 0n) {
      throw new RangeError(
        `standaloneFareCents must be nonnegative for "${leg.occurrenceId}"`,
      );
    }
    if (leg.distanceMeters <= 0) {
      throw new RangeError(
        `distanceMeters must be positive for "${leg.occurrenceId}"`,
      );
    }
    sumStandaloneFares += leg.standaloneFareCents;
  }

  const useDistanceFallback = sumStandaloneFares === 0n;
  const weightItems = legs.map((leg) => ({
    id: leg.occurrenceId,
    weight: useDistanceFallback ? BigInt(leg.distanceMeters) : leg.standaloneFareCents,
  }));

  const allocated = allocateLargestRemainder(totalBookingRevenueCents, weightItems);
  const splits = allocated.map((item) => item.allocated);

  const checkSum = splits.reduce((acc, v) => acc + v, 0n);
  if (checkSum !== totalBookingRevenueCents) {
    throw new Error(
      `Revenue proration conservation failed: sum=${checkSum.toString()} !== expected=${totalBookingRevenueCents.toString()}`,
    );
  }

  return splits;
}
