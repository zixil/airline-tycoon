import {
  MINUTES_PER_WEEK,
  allocateLargestRemainder,
  asCohortId,
  asSimMinute,
  compareCodepoint,
  floorDiv,
  type AirportId,
  type CohortId,
  type SimMinute,
} from '@airline-tycoon/shared';
import { RULES_VERSION } from '../clock/index.js';
import type { CatalogIndex } from '../network/catalog.js';
import type { PassengerSegment } from '../world/index.js';
import {
  PASSENGER_SEGMENTS,
  SEGMENT_42_WINDOW_WEIGHTS,
  SEGMENT_COEFFICIENTS,
  WINDOWS_PER_WEEK,
  WINDOW_ANCHOR_OFFSETS_MINUTES,
  WINDOW_ANCHOR_WEIGHTS,
  WINDOW_DURATION_MINUTES,
} from './profiles.js';
import { getStaticCatalogOdDemandTable } from './staticCache.js';

export interface DemandCohort {
  readonly id: CohortId;
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly segment: PassengerSegment;
  readonly localWeekIndex: number;
  readonly windowIndex: number;
  readonly anchorIndex: 0 | 1;
  readonly utcAnchorMinute: SimMinute;
  readonly bookingEpochMinute: SimMinute;
  readonly minEligibleDepartureMinute: SimMinute;
  readonly maxEligibleDepartureMinute: SimMinute;
  readonly potentialTravelers: bigint;
}

/**
 * Authoritative booking epoch mapping (GAME_DESIGN.md §5 & ARCHITECTURE.md §8):
 * bookingEpoch = max(initialEpoch, floorDiv(utcAnchor - maxDisplacement, 10080) * 10080).
 */
export function computeCohortBookingEpoch(
  utcAnchorMinute: number,
  maxDisplacementMinutes: number,
  initialEpochMinute = 0,
): SimMinute {
  const earliestRaw = utcAnchorMinute - maxDisplacementMinutes;
  const epochRaw = floorDiv(earliestRaw, MINUTES_PER_WEEK) * MINUTES_PER_WEEK;
  return asSimMinute(Math.max(initialEpochMinute, epochRaw));
}

export function deriveCohortId(params: {
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly segment: PassengerSegment;
  readonly localWeekIndex: number;
  readonly windowIndex: number;
  readonly anchorIndex: 0 | 1;
}): CohortId {
  const weekTag =
    params.localWeekIndex < 0
      ? `wm${String(-params.localWeekIndex)}`
      : `w${String(params.localWeekIndex)}`;
  return asCohortId(
    `coh:${params.originId}:${params.destinationId}:${params.segment}:${weekTag}:win${String(params.windowIndex)}:a${String(params.anchorIndex)}`,
  );
}

/**
 * Splits a segment's weekly demand into 84 local-week anchor counts (42 four-hour windows x 2 anchors)
 * via deterministic largest remainder so the sum of all 84 anchor counts equals segmentWeeklyDemand.
 */
export function splitSegmentInto84LocalAnchors(
  segment: PassengerSegment,
  segmentWeeklyDemand: bigint,
): readonly bigint[] {
  if (segmentWeeklyDemand <= 0n) {
    return new Array<bigint>(WINDOWS_PER_WEEK * 2).fill(0n);
  }
  const profile = SEGMENT_42_WINDOW_WEIGHTS[segment];
  const windowItems = profile.map((weight, idx) => ({
    id: `win_${String(idx).padStart(2, '0')}`,
    weight,
  }));
  const byWindow = allocateLargestRemainder(segmentWeeklyDemand, windowItems);

  const anchors: bigint[] = [];
  for (let w = 0; w < WINDOWS_PER_WEEK; w += 1) {
    const winDemand = byWindow[w]?.allocated ?? 0n;
    if (winDemand === 0n) {
      anchors.push(0n, 0n);
      continue;
    }
    const splitAnchors = allocateLargestRemainder(winDemand, [
      { id: 'a0', weight: WINDOW_ANCHOR_WEIGHTS[0] },
      { id: 'a1', weight: WINDOW_ANCHOR_WEIGHTS[1] },
    ]);
    anchors.push(splitAnchors[0]?.allocated ?? 0n, splitAnchors[1]?.allocated ?? 0n);
  }
  return anchors;
}

export interface EpochCohortGenerationResult {
  readonly bookingEpochMinute: SimMinute;
  readonly nextWatermarkMinute: SimMinute;
  readonly cohorts: readonly DemandCohort[];
  readonly totalPotentialDemand: bigint;
  readonly reachablePotentialDemand: bigint;
  readonly unreachableDemand: bigint;
}

/**
 * Generates all positive-demand cohorts assigned to bookingEpochMinute across the catalog:
 * - Only cohorts with utcAnchorMinute >= initialEpochMinute (0) belong to the simulation world.
 * - bookingEpoch = max(initialEpochMinute, floorDiv(utcAnchor - maxDisplacement, 10080) * 10080)
 *   partitions [initialEpochMinute, +Infinity) into pairwise disjoint epochs (exact-once generation).
 * - Eligibility window [minEligibleDepartureMinute, maxEligibleDepartureMinute] is explicitly truncated
 *   at bookingEpochMinute (so at initialEpoch = 0, even UTC+1..+14 anchors never book < 0).
 * - Sparse filtering: cohorts are instantiated only for OD pairs in reachableOdPairKeys; unreachable
 *   OD demand belonging to bookingEpochMinute is accumulated directly into unreachableDemand.
 */
export function generateCohortsForBookingEpoch(params: {
  readonly catalog: CatalogIndex;
  readonly bookingEpochMinute: SimMinute;
  readonly cohortGenerationWatermarkMinute: SimMinute;
  readonly reachableOdPairKeys: ReadonlySet<string>;
  readonly initialEpochMinute?: SimMinute;
  readonly rulesVersion?: string;
  /**
   * Optional OD pair filter (`"originId:destinationId"`). When provided (e.g. by read-only
   * AI candidate forecasts), only those OD pairs are scanned instead of all `O(A^2)` pairs.
   * Authoritative simulation ticks MUST omit this field.
   */
  readonly onlyOdKeys?: ReadonlySet<string>;
}): EpochCohortGenerationResult {
  const {
    catalog,
    bookingEpochMinute,
    cohortGenerationWatermarkMinute,
    reachableOdPairKeys,
    onlyOdKeys,
  } = params;
  const initialEpoch = params.initialEpochMinute ?? asSimMinute(0);
  const rulesVersion = params.rulesVersion ?? RULES_VERSION;

  if (bookingEpochMinute % MINUTES_PER_WEEK !== 0) {
    throw new RangeError(
      `bookingEpochMinute (${String(bookingEpochMinute)}) must be aligned to a UTC week boundary (${String(MINUTES_PER_WEEK)})`,
    );
  }
  if (bookingEpochMinute < cohortGenerationWatermarkMinute) {
    throw new RangeError(
      `Booking epoch ${String(bookingEpochMinute)} has already been generated (watermark=${String(cohortGenerationWatermarkMinute)})`,
    );
  }

  const staticDemand = getStaticCatalogOdDemandTable(catalog, rulesVersion);

  // Determine the range of localWeekIndex values whose UTC anchors could possibly map to bookingEpochMinute.
  // Since utcOffset in [-720, +840] and maxDisplacement <= 1440:
  // utcAnchor = localWeek * 10080 + localMinute - utcOffset.
  // Scanning [bookingWeek - 1, bookingWeek + 1] covers all possible timezone & displacement overhangs.
  const bookingWeek = floorDiv(bookingEpochMinute, MINUTES_PER_WEEK);
  const minLocalWeek = bookingWeek - 1;
  const maxLocalWeek = bookingWeek + 1;

  interface MatchedEpochSlot {
    readonly localWeek: number;
    readonly winIdx: number;
    readonly anchorIdx: 0 | 1;
    readonly slotIdx: number;
    readonly utcAnchorMinute: SimMinute;
    readonly minEligibleDepartureMinute: SimMinute;
    readonly maxEligibleDepartureMinute: SimMinute;
  }

  interface OffsetSegmentEpochPlan {
    readonly slots: readonly MatchedEpochSlot[];
    /** True iff each of the 84 weekly local anchor slots appears exactly once in `slots`. */
    readonly coversAll84SlotsOnce: boolean;
  }

  // Precompute matching epoch anchor slots per (originOffsetMinutes, segment) once per call.
  // Because utcAnchor and bookingEpoch depend only on (originOffset, segment, localWeek, slot),
  // this avoids repeating 252 date-window checks for every destination airport while staying
  // 100% bit-identical to exhaustive per-pair evaluation.
  const planByOffsetAndSegment = new Map<string, OffsetSegmentEpochPlan>();

  function getEpochPlan(originOffset: number, segment: PassengerSegment): OffsetSegmentEpochPlan {
    const key = `${String(originOffset)}:${segment}`;
    const cached = planByOffsetAndSegment.get(key);
    if (cached) {
      return cached;
    }

    const maxDisp = SEGMENT_COEFFICIENTS[segment].maxDisplacementMinutes;
    const slots: MatchedEpochSlot[] = [];
    const slotHitCounts = new Int32Array(WINDOWS_PER_WEEK * 2);

    for (let localWeek = minLocalWeek; localWeek <= maxLocalWeek; localWeek += 1) {
      for (let winIdx = 0; winIdx < WINDOWS_PER_WEEK; winIdx += 1) {
        const winStartMinuteOfWeek = winIdx * WINDOW_DURATION_MINUTES;

        for (const anchorIdx of [0, 1] as const) {
          const localMinuteOfWeek =
            winStartMinuteOfWeek + WINDOW_ANCHOR_OFFSETS_MINUTES[anchorIdx];
          const localTotalMinute = localWeek * MINUTES_PER_WEEK + localMinuteOfWeek;
          const utcAnchorNum = localTotalMinute - originOffset;

          if (utcAnchorNum < initialEpoch) {
            continue;
          }

          const assignedEpoch = computeCohortBookingEpoch(utcAnchorNum, maxDisp, initialEpoch);
          if (assignedEpoch !== bookingEpochMinute) {
            continue;
          }

          const slotIdx = winIdx * 2 + anchorIdx;
          slotHitCounts[slotIdx] = (slotHitCounts[slotIdx] ?? 0) + 1;
          const minDep = Math.max(Number(bookingEpochMinute), utcAnchorNum - maxDisp);
          const maxDep = utcAnchorNum + maxDisp;

          slots.push({
            localWeek,
            winIdx,
            anchorIdx,
            slotIdx,
            utcAnchorMinute: asSimMinute(utcAnchorNum),
            minEligibleDepartureMinute: asSimMinute(minDep),
            maxEligibleDepartureMinute: asSimMinute(maxDep),
          });
        }
      }
    }

    let coversAll84SlotsOnce = slots.length === WINDOWS_PER_WEEK * 2;
    if (coversAll84SlotsOnce) {
      for (let i = 0; i < slotHitCounts.length; i += 1) {
        if (slotHitCounts[i] !== 1) {
          coversAll84SlotsOnce = false;
          break;
        }
      }
    }

    const plan: OffsetSegmentEpochPlan = { slots, coversAll84SlotsOnce };
    planByOffsetAndSegment.set(key, plan);
    return plan;
  }

  const cohorts: DemandCohort[] = [];
  let totalPotentialDemand = 0n;
  let reachablePotentialDemand = 0n;
  let unreachableDemand = 0n;

  const pairsToScan = onlyOdKeys
    ? [...onlyOdKeys]
        .sort(compareCodepoint)
        .map((pairKey) => {
          const sep = pairKey.indexOf(':');
          if (sep <= 0) return undefined;
          const orig = pairKey.slice(0, sep) as AirportId;
          const dest = pairKey.slice(sep + 1) as AirportId;
          return staticDemand.getPairBaseDemand(orig, dest);
        })
        .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined)
    : staticDemand.activePairs;

  for (const pairEntry of pairsToScan) {
    const isReachable = reachableOdPairKeys.has(pairEntry.pairKey);

    for (const segment of PASSENGER_SEGMENTS) {
      const segTotal = pairEntry.segmentTotals[segment];
      if (segTotal <= 0n) {
        continue;
      }

      const plan = getEpochPlan(pairEntry.originOffsetMinutes, segment);
      if (plan.slots.length === 0) {
        continue;
      }

      // Fast exact O(1) shortcut for unreachable pairs when all 84 local weekly anchor slots
      // map bijectively into this booking epoch (every steady-state week W >= 1):
      // sum_{slotIdx=0..83} anchorCounts[slotIdx] === segTotal by largest-remainder conservation!
      if (!isReachable && plan.coversAll84SlotsOnce) {
        totalPotentialDemand += segTotal;
        unreachableDemand += segTotal;
        continue;
      }

      const anchorCounts = pairEntry.getSegment84Anchors(segment);

      for (const slot of plan.slots) {
        const count = anchorCounts[slot.slotIdx] ?? 0n;
        if (count <= 0n) {
          continue;
        }

        totalPotentialDemand += count;

        if (!isReachable) {
          unreachableDemand += count;
          continue;
        }

        reachablePotentialDemand += count;

        cohorts.push({
          id: deriveCohortId({
            originId: pairEntry.originId,
            destinationId: pairEntry.destinationId,
            segment,
            localWeekIndex: slot.localWeek,
            windowIndex: slot.winIdx,
            anchorIndex: slot.anchorIdx,
          }),
          originId: pairEntry.originId,
          destinationId: pairEntry.destinationId,
          segment,
          localWeekIndex: slot.localWeek,
          windowIndex: slot.winIdx,
          anchorIndex: slot.anchorIdx,
          utcAnchorMinute: slot.utcAnchorMinute,
          bookingEpochMinute,
          minEligibleDepartureMinute: slot.minEligibleDepartureMinute,
          maxEligibleDepartureMinute: slot.maxEligibleDepartureMinute,
          potentialTravelers: count,
        });
      }
    }
  }

  cohorts.sort((a, b) => compareCodepoint(a.id, b.id));

  return {
    bookingEpochMinute,
    nextWatermarkMinute: asSimMinute(Number(bookingEpochMinute) + MINUTES_PER_WEEK),
    cohorts,
    totalPotentialDemand,
    reachablePotentialDemand,
    unreachableDemand,
  };
}
