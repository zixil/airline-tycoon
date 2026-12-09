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

export interface TicketUnitRevenueSpec {
  readonly legCount: number;
  readonly unitFareCents: bigint;
}

/**
 * Computes locked per-leg aggregate revenues (`legRevenueCents`) across an entire itinerary (`GAME_DESIGN.md` §5):
 * - Single-ticket itineraries (`nonstop`, `through`, `same-airline`, `partner`): prorated across all
 *   constituent physical legs by standalone `UpsertService.fareCents` weights (falling back to integer
 *   `distanceMeters` if all zero, largest remainder by `legOccurrenceId`).
 * - Independent `self-transfer` itineraries (`2` ticket units): each independent ticket unit receives
 *   its exact `unitFareCents * passengerCount` (prorated internally only if that unit is a multi-leg
 *   `ThroughService`), never cross-subsidizing across the independent transfer.
 * - Guarantees `sum(legRevenueCents) === totalFareCents * passengerCount`.
 */
export function computeLockedItineraryLegRevenuesCents(params: {
  readonly totalFareCents: bigint;
  readonly passengerCount: number;
  readonly legs: readonly ProrateLegInput[];
  readonly ticketUnits?: readonly TicketUnitRevenueSpec[];
}): readonly bigint[] {
  const { totalFareCents, passengerCount, legs, ticketUnits } = params;

  if (!ticketUnits || ticketUnits.length <= 1) {
    return prorateItineraryRevenueCents({
      totalFareCents,
      passengerCount,
      legs,
    });
  }

  let consumedLegs = 0;
  let sumUnitFares = 0n;
  const allSplits: bigint[] = [];

  for (const unit of ticketUnits) {
    if (!Number.isSafeInteger(unit.legCount) || unit.legCount <= 0) {
      throw new RangeError(`Invalid ticketUnit legCount ${String(unit.legCount)}`);
    }
    const unitLegs = legs.slice(consumedLegs, consumedLegs + unit.legCount);
    if (unitLegs.length !== unit.legCount) {
      throw new RangeError('ticketUnits legCount sum disagrees with legs.length');
    }
    consumedLegs += unit.legCount;
    sumUnitFares += unit.unitFareCents;

    const unitSplits = prorateItineraryRevenueCents({
      totalFareCents: unit.unitFareCents,
      passengerCount,
      legs: unitLegs,
    });
    allSplits.push(...unitSplits);
  }

  if (consumedLegs !== legs.length || sumUnitFares !== totalFareCents) {
    throw new Error(
      `Ticket unit total mismatch: consumedLegs=${String(consumedLegs)}/${String(legs.length)}, sumUnitFares=${sumUnitFares.toString()}/${totalFareCents.toString()}`,
    );
  }

  const expectedTotal = totalFareCents * BigInt(passengerCount);
  const actualTotal = allSplits.reduce((acc, v) => acc + v, 0n);
  if (actualTotal !== expectedTotal) {
    throw new Error(
      `Locked itinerary revenue conservation failed: sum=${actualTotal.toString()} !== expected=${expectedTotal.toString()}`,
    );
  }

  return allSplits;
}
