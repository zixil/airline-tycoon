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

/** Real-time 6-hour booking wave cadence (`360m`, `28` waves per `10,080m` week, `ADR 0015 §2.3`). */
export const BOOKING_WAVE_MINUTES = 360;
export const WAVES_PER_WEEK = 28;

/**
 * Authoritative booking epoch mapping (GAME_DESIGN.md §5, ARCHITECTURE.md §8, ADR 0015 §2.3):
 * bookingEpoch = max(initialEpoch, floorDiv(utcAnchor - maxDisplacement, epochDurationMinutes) * epochDurationMinutes).
 */
export function computeCohortBookingEpoch(
  utcAnchorMinute: number,
  maxDisplacementMinutes: number,
  initialEpochMinute = 0,
  epochDurationMinutes: number = MINUTES_PER_WEEK,
): SimMinute {
  if (!Number.isSafeInteger(epochDurationMinutes) || epochDurationMinutes <= 0) {
    throw new RangeError(
      `epochDurationMinutes must be a positive safe integer, received ${String(epochDurationMinutes)}`,
    );
  }
  const earliestRaw = utcAnchorMinute - maxDisplacementMinutes;
  const epochRaw = floorDiv(earliestRaw, epochDurationMinutes) * epochDurationMinutes;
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
 * Exhaustive M1-C reference implementation of 84-anchor local-week split via `allocateLargestRemainder`.
 * Preserved for differential equivalence verification in M5-A.
 */
export function splitSegmentInto84LocalAnchorsReference(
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

export interface Precomputed42WindowRemainderTable {
  readonly weightSum: bigint;
  readonly weightSumNum: number;
  readonly weights: readonly bigint[];
  /** Flat `Uint16Array((weightSumNum) * 42)` storing `allocateLargestRemainder(r, windowItems)` for `r = 0..weightSumNum-1`. */
  readonly remainderAlloc: Uint16Array;
}

function build42WindowRemainderTable(segment: PassengerSegment): Precomputed42WindowRemainderTable {
  const profile = SEGMENT_42_WINDOW_WEIGHTS[segment];
  let weightSum = 0n;
  for (const w of profile) {
    weightSum += w;
  }
  const weightSumNum = Number(weightSum);
  const windowItems = profile.map((weight, idx) => ({
    id: `win_${String(idx).padStart(2, '0')}`,
    weight,
  }));
  const remainderAlloc = new Uint16Array(weightSumNum * WINDOWS_PER_WEEK);
  for (let r = 1; r < weightSumNum; r += 1) {
    const allocated = allocateLargestRemainder(BigInt(r), windowItems);
    const baseOffset = r * WINDOWS_PER_WEEK;
    for (let w = 0; w < WINDOWS_PER_WEEK; w += 1) {
      remainderAlloc[baseOffset + w] = Number(allocated[w]?.allocated ?? 0n);
    }
  }
  return {
    weightSum,
    weightSumNum,
    weights: profile,
    remainderAlloc,
  };
}

const PRECOMPUTED_42_WINDOW_TABLES: Readonly<
  Record<PassengerSegment, Precomputed42WindowRemainderTable>
> = {
  leisure: build42WindowRemainderTable('leisure'),
  business: build42WindowRemainderTable('business'),
  premium: build42WindowRemainderTable('premium'),
};

export function get42WindowRemainderTable(
  segment: PassengerSegment,
): Precomputed42WindowRemainderTable {
  return PRECOMPUTED_42_WINDOW_TABLES[segment];
}

const ZERO_84_ANCHORS: readonly bigint[] = Object.freeze(
  new Array<bigint>(WINDOWS_PER_WEEK * 2).fill(0n),
);

/**
 * Splits a segment's weekly demand into 84 local-week anchor counts (42 four-hour windows x 2 anchors)
 * via exact precomputed largest-remainder periodicity (`D = Q * W_sum + R`, `WINDOW_ANCHOR_WEIGHTS = [1, 1]`),
 * producing 100% algebraically bit-identical results to `splitSegmentInto84LocalAnchorsReference` with zero
 * intermediate object or sort allocations.
 */
export function splitSegmentInto84LocalAnchors(
  segment: PassengerSegment,
  segmentWeeklyDemand: bigint,
): readonly bigint[] {
  if (segmentWeeklyDemand <= 0n) {
    return ZERO_84_ANCHORS;
  }
  const table = PRECOMPUTED_42_WINDOW_TABLES[segment];
  const q = segmentWeeklyDemand / table.weightSum;
  const r = Number(segmentWeeklyDemand % table.weightSum);
  const remBase = r * WINDOWS_PER_WEEK;
  const anchors = new Array<bigint>(WINDOWS_PER_WEEK * 2);

  for (let w = 0; w < WINDOWS_PER_WEEK; w += 1) {
    const winWeight = table.weights[w] ?? 0n;
    const winDemand = q * winWeight + BigInt(table.remainderAlloc[remBase + w] ?? 0);
    // WINDOW_ANCHOR_WEIGHTS = [1n, 1n] with tie-break 'a0' < 'a1': a0 = ceil(win/2), a1 = floor(win/2).
    anchors[w * 2] = (winDemand + 1n) >> 1n;
    anchors[w * 2 + 1] = winDemand >> 1n;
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
  /** Slots pre-sorted by `compareCodepoint("${weekTag}:win${winIdx}:a${anchorIdx}")` for zero-string canonical streaming. */
  readonly canonicalOrderedSlots: readonly MatchedEpochSlot[];
  readonly coversAll84SlotsOnce: boolean;
}

function formatSlotCanonicalSuffix(slot: MatchedEpochSlot): string {
  const weekTag = slot.localWeek < 0 ? `wm${String(-slot.localWeek)}` : `w${String(slot.localWeek)}`;
  return `${weekTag}:win${String(slot.winIdx)}:a${String(slot.anchorIdx)}`;
}

function createEpochPlanLookup(
  bookingEpochMinute: SimMinute,
  initialEpoch: SimMinute,
  epochDurationMinutes: number = MINUTES_PER_WEEK,
): (originOffset: number, segment: PassengerSegment) => OffsetSegmentEpochPlan {
  const bookingWeek = floorDiv(bookingEpochMinute, MINUTES_PER_WEEK);
  const minLocalWeek = bookingWeek - 1;
  const maxLocalWeek = epochDurationMinutes < MINUTES_PER_WEEK ? bookingWeek + 2 : bookingWeek + 1;
  const planByOffsetAndSegment = new Map<string, OffsetSegmentEpochPlan>();

  return (originOffset: number, segment: PassengerSegment): OffsetSegmentEpochPlan => {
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

          const assignedEpoch = computeCohortBookingEpoch(
            utcAnchorNum,
            maxDisp,
            initialEpoch,
            epochDurationMinutes,
          );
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

    const canonicalOrderedSlots = [...slots].sort((a, b) =>
      compareCodepoint(formatSlotCanonicalSuffix(a), formatSlotCanonicalSuffix(b)),
    );

    const plan: OffsetSegmentEpochPlan = {
      slots,
      canonicalOrderedSlots,
      coversAll84SlotsOnce,
    };
    planByOffsetAndSegment.set(key, plan);
    return plan;
  };
}

const ALPHABETICAL_SEGMENTS: readonly PassengerSegment[] = [
  'business',
  'leisure',
  'premium',
] as const;

export function encodeSegmentCode(segment: PassengerSegment): 0 | 1 | 2 {
  return segment === 'leisure' ? 0 : segment === 'business' ? 1 : 2;
}

export function decodeSegmentCode(code: number): PassengerSegment {
  return code === 0 ? 'leisure' : code === 1 ? 'business' : 'premium';
}

export interface PackedEpochCohorts {
  readonly bookingEpochMinute: SimMinute;
  readonly nextWatermarkMinute: SimMinute;
  readonly count: number;
  /** Emitted in exact `compareCodepoint(cohortId)` canonical order (`0..count-1`). */
  readonly originIndices: Uint16Array;
  readonly destIndices: Uint16Array;
  /** Packed `encodeSegmentCode(segment) * 84 + (winIdx * 2 + anchorIdx)` in `0..251`. */
  readonly segAndSlots: Uint8Array;
  readonly utcAnchors: Int32Array;
  /** Potential demand (`0xffff_ffff` sentinel indicates value stored in `overflowDemands`). */
  readonly demands: Uint32Array;
  readonly overflowDemands: ReadonlyMap<number, bigint>;
  readonly totalPotentialDemand: bigint;
  readonly reachablePotentialDemand: bigint;
  readonly unreachableDemand: bigint;
}

export const PACKED_DEMAND_OVERFLOW_SENTINEL = 0xffff_ffff;

/**
 * Derives `(localWeekIndex, minEligibleDepartureMinute, maxEligibleDepartureMinute)` in `O(1)`
 * from `PackedEpochCohorts` without allocating `12 * N` bytes of redundant `Int32Array` columns.
 */
export function derivePackedCohortTimingBounds(
  packed: PackedEpochCohorts,
  index: number,
  originUtcOffsetMinutes: number,
): {
  readonly localWeekIndex: number;
  readonly minEligibleDepartureMinute: number;
  readonly maxEligibleDepartureMinute: number;
} {
  const segSlot = packed.segAndSlots[index] ?? 0;
  const segCode: 0 | 1 | 2 = segSlot < 84 ? 0 : segSlot < 168 ? 1 : 2;
  const segment = decodeSegmentCode(segCode);
  const maxDisp = SEGMENT_COEFFICIENTS[segment].maxDisplacementMinutes;
  const utcAnchorNum = packed.utcAnchors[index] ?? 0;
  const localWeekIndex = floorDiv(utcAnchorNum + originUtcOffsetMinutes, MINUTES_PER_WEEK);
  const minEligibleDepartureMinute = Math.max(
    Number(packed.bookingEpochMinute),
    utcAnchorNum - maxDisp,
  );
  const maxEligibleDepartureMinute = utcAnchorNum + maxDisp;
  return {
    localWeekIndex,
    minEligibleDepartureMinute,
    maxEligibleDepartureMinute,
  };
}

interface ArenaBufferSlot {
  readonly buffer: ArrayBufferLike;
  readonly isShared: boolean;
}

const arenaBufferSlots = new Map<string, ArenaBufferSlot>();

/**
 * Reuses named `SharedArrayBuffer` / `ArrayBuffer` backing stores across epochs so steady-state
 * multi-step runs allocate zero fresh `SharedArrayBuffer`s (preventing V8 worker `BackingStore` retention).
 */
export function getOrGrowArenaTypedArray<
  T extends
    | Uint8Array
    | Uint16Array
    | Uint32Array
    | Int32Array
    | Float64Array
    | BigInt64Array,
>(
  slotName: string,
  ctor: {
    readonly BYTES_PER_ELEMENT: number;
    new (buffer: ArrayBufferLike, byteOffset?: number, length?: number): T;
  },
  length: number,
  useShared: boolean,
  headroomFactor = 1.08,
): T {
  const canShare = useShared && typeof SharedArrayBuffer !== 'undefined';
  const requiredBytes = Math.max(8, length * ctor.BYTES_PER_ELEMENT);
  const existing = arenaBufferSlots.get(slotName);
  if (existing && existing.isShared === canShare && existing.buffer.byteLength >= requiredBytes) {
    return new ctor(existing.buffer, 0, length);
  }
  const allocElements = Math.max(length, Math.ceil(length * Math.max(1, headroomFactor)));
  const allocBytes = Math.max(8, allocElements * ctor.BYTES_PER_ELEMENT);
  const buffer = canShare ? new SharedArrayBuffer(allocBytes) : new ArrayBuffer(allocBytes);
  arenaBufferSlots.set(slotName, { buffer, isShared: canShare });
  return new ctor(buffer, 0, length);
}

export function releaseSharedArenaBuffers(): void {
  arenaBufferSlots.clear();
}

export function buildCatalogColonRanks(
  catalog: CatalogIndex,
  useSharedMemory = false,
): {
  readonly rankByAirportIdx: Uint16Array;
  readonly airportIdxByRank: Uint16Array;
} {
  const A = catalog.airportCount;
  const order = Array.from({ length: A }, (_, i) => i);
  order.sort((i, j) => {
    const idI = catalog.sortedAirports[i]?.id ?? '';
    const idJ = catalog.sortedAirports[j]?.id ?? '';
    return compareCodepoint(`${idI}:`, `${idJ}:`);
  });
  const canShare = useSharedMemory && typeof SharedArrayBuffer !== 'undefined';
  const byteLen = Math.max(2, A * Uint16Array.BYTES_PER_ELEMENT);
  const airportIdxByRank = canShare
    ? new Uint16Array(new SharedArrayBuffer(byteLen), 0, A)
    : new Uint16Array(A);
  const rankByAirportIdx = canShare
    ? new Uint16Array(new SharedArrayBuffer(byteLen), 0, A)
    : new Uint16Array(A);
  for (let rank = 0; rank < A; rank += 1) {
    const idx = order[rank] ?? 0;
    airportIdxByRank[rank] = idx;
    rankByAirportIdx[idx] = rank;
  }
  return { rankByAirportIdx, airportIdxByRank };
}

/**
 * Zero-object flat `TypedArray` cohort generator for `allocateBookingEpoch` (`ARCHITECTURE.md` §7):
 * emits all positive-demand reachable cohorts in **exact `compareCodepoint(cohortId)` canonical order**
 * using `13` bytes per cohort (`~28 MB` for 2.2M cohorts on Tier M, `~260 MB` for 20M cohorts on Tier L)
 * instead of allocating millions of JS heap objects, closures, and string IDs.
 */
export function generatePackedCohortsForBookingEpoch(params: {
  readonly catalog: CatalogIndex;
  readonly bookingEpochMinute: SimMinute;
  readonly cohortGenerationWatermarkMinute: SimMinute;
  readonly reachableOdPairKeys?: ReadonlySet<string>;
  readonly reachableOdIndices?: Uint32Array | readonly number[];
  readonly initialEpochMinute?: SimMinute;
  readonly rulesVersion?: string;
  readonly onlyOdKeys?: ReadonlySet<string>;
  readonly minOdWeeklyDemandThreshold?: number;
  readonly epochDurationMinutes?: number;
  readonly useSharedMemory?: boolean;
  readonly reuseArena?: boolean;
}): PackedEpochCohorts {
  const {
    catalog,
    bookingEpochMinute,
    cohortGenerationWatermarkMinute,
    reachableOdPairKeys,
    reachableOdIndices,
    onlyOdKeys,
  } = params;
  const initialEpoch = params.initialEpochMinute ?? asSimMinute(0);
  const rulesVersion = params.rulesVersion ?? RULES_VERSION;
  const minThresholdBig = BigInt(Math.max(0, Math.trunc(params.minOdWeeklyDemandThreshold ?? 0)));
  const epochDurationMinutes = params.epochDurationMinutes ?? MINUTES_PER_WEEK;

  if (
    !Number.isSafeInteger(epochDurationMinutes) ||
    epochDurationMinutes <= 0 ||
    MINUTES_PER_WEEK % epochDurationMinutes !== 0
  ) {
    throw new RangeError(
      `epochDurationMinutes (${String(epochDurationMinutes)}) must be a positive divisor of ${String(MINUTES_PER_WEEK)}`,
    );
  }
  if (bookingEpochMinute % epochDurationMinutes !== 0) {
    throw new RangeError(
      `bookingEpochMinute (${String(bookingEpochMinute)}) must be aligned to epochDurationMinutes (${String(epochDurationMinutes)})`,
    );
  }
  if (bookingEpochMinute < cohortGenerationWatermarkMinute) {
    throw new RangeError(
      `Booking epoch ${String(bookingEpochMinute)} has already been generated (watermark=${String(cohortGenerationWatermarkMinute)})`,
    );
  }

  const staticDemand = getStaticCatalogOdDemandTable(catalog, rulesVersion);
  const A = catalog.airportCount;
  const sortedAirports = catalog.sortedAirports;
  const getEpochPlan = createEpochPlanLookup(
    bookingEpochMinute,
    initialEpoch,
    epochDurationMinutes,
  );
  const rankByAirportIdx = staticDemand.colonRankByAirportIdx;
  const airportIdxByRank = staticDemand.colonAirportIdxByRank;

  let sortedRankedCells: Uint32Array;
  let scopedTotalPotential = 0n;
  let scopedUnreachable = 0n;

  if (onlyOdKeys) {
    const rankedReachable: number[] = [];
    for (const pairKey of onlyOdKeys) {
      const sep = pairKey.indexOf(':');
      if (sep <= 0) continue;
      const origId = pairKey.slice(0, sep) as AirportId;
      const destId = pairKey.slice(sep + 1) as AirportId;
      if (origId === destId) continue;
      const oIdx = catalog.airportIndexById.get(origId);
      const dIdx = catalog.airportIndexById.get(destId);
      if (oIdx === undefined || dIdx === undefined) continue;

      const weeklyDemand = staticDemand.getPairDemandByIndex(oIdx, dIdx);
      if (weeklyDemand <= 0n) continue;
      const origin = sortedAirports[oIdx];
      if (!origin) continue;

      const isReachable =
        Boolean(reachableOdPairKeys?.has(pairKey)) && weeklyDemand >= minThresholdBig;
      if (isReachable) {
        const oRank = rankByAirportIdx[oIdx] ?? 0;
        const dRank = rankByAirportIdx[dIdx] ?? 0;
        rankedReachable.push(oRank * A + dRank);
      } else {
        for (const segment of PASSENGER_SEGMENTS) {
          const segTotal = staticDemand.getSegmentDemandByIndex(oIdx, dIdx, segment);
          if (segTotal <= 0n) continue;
          const plan = getEpochPlan(origin.utcOffsetMinutes, segment);
          if (plan.slots.length === 0) continue;
          if (plan.coversAll84SlotsOnce) {
            scopedTotalPotential += segTotal;
            scopedUnreachable += segTotal;
          } else {
            const anchorCounts = staticDemand.getSegment84AnchorsForValue(segment, segTotal);
            for (const slot of plan.slots) {
              const c = anchorCounts[slot.slotIdx] ?? 0n;
              if (c > 0n) {
                scopedTotalPotential += c;
                scopedUnreachable += c;
              }
            }
          }
        }
      }
    }
    sortedRankedCells = Uint32Array.from(rankedReachable);
    sortedRankedCells.sort();
  } else if (reachableOdIndices) {
    const len = reachableOdIndices.length;
    sortedRankedCells = new Uint32Array(len);
    for (let i = 0; i < len; i += 1) {
      const cell = reachableOdIndices[i] ?? 0;
      const oIdx = Math.floor(cell / A);
      const dIdx = cell - oIdx * A;
      const oRank = rankByAirportIdx[oIdx] ?? 0;
      const dRank = rankByAirportIdx[dIdx] ?? 0;
      sortedRankedCells[i] = oRank * A + dRank;
    }
    sortedRankedCells.sort();
  } else {
    const ranked: number[] = [];
    if (reachableOdPairKeys) {
      for (const pairKey of reachableOdPairKeys) {
        const sep = pairKey.indexOf(':');
        if (sep <= 0) continue;
        const origId = pairKey.slice(0, sep) as AirportId;
        const destId = pairKey.slice(sep + 1) as AirportId;
        if (origId === destId) continue;
        const oIdx = catalog.airportIndexById.get(origId);
        const dIdx = catalog.airportIndexById.get(destId);
        if (oIdx !== undefined && dIdx !== undefined) {
          const oRank = rankByAirportIdx[oIdx] ?? 0;
          const dRank = rankByAirportIdx[dIdx] ?? 0;
          ranked.push(oRank * A + dRank);
        }
      }
    }
    sortedRankedCells = Uint32Array.from(ranked);
    sortedRankedCells.sort();
  }

  // Pass 1: exact positive-demand cohort count so buffers allocate tightly (zero 128x over-alloc or reallocation).
  let exactCount = 0;
  {
    let prevCell = -1;
    for (let k = 0; k < sortedRankedCells.length; k += 1) {
      const rankedCell = sortedRankedCells[k] ?? 0;
      if (rankedCell === prevCell) continue;
      prevCell = rankedCell;

      const oRank = Math.floor(rankedCell / A);
      const dRank = rankedCell - oRank * A;
      const oIdx = airportIdxByRank[oRank] ?? 0;
      const dIdx = airportIdxByRank[dRank] ?? 0;
      if (oIdx === dIdx) continue;

      const weeklyDemand = staticDemand.getPairDemandByIndex(oIdx, dIdx);
      if (weeklyDemand <= 0n || weeklyDemand < minThresholdBig) {
        continue;
      }

      const origin = sortedAirports[oIdx];
      if (!origin) continue;

      for (let s = 0; s < ALPHABETICAL_SEGMENTS.length; s += 1) {
        const segment = ALPHABETICAL_SEGMENTS[s];
        if (!segment) continue;
        const segTotal = staticDemand.getSegmentDemandByIndex(oIdx, dIdx, segment);
        if (segTotal <= 0n) continue;

        const plan = getEpochPlan(origin.utcOffsetMinutes, segment);
        const slots = plan.canonicalOrderedSlots;
        if (slots.length === 0) continue;

        const anchorCounts = staticDemand.getSegment84AnchorsForValue(segment, segTotal);
        for (let slotPos = 0; slotPos < slots.length; slotPos += 1) {
          const slot = slots[slotPos];
          if (slot && (anchorCounts[slot.slotIdx] ?? 0n) > 0n) {
            exactCount += 1;
          }
        }
      }
    }
  }

  const useShared = Boolean(params.useSharedMemory) && typeof SharedArrayBuffer !== 'undefined';
  const reuseArena = Boolean(params.reuseArena);
  const allocTyped = <
    T extends Uint8Array | Uint16Array | Uint32Array | Int32Array,
  >(
    slotName: string,
    ctor: {
      readonly BYTES_PER_ELEMENT: number;
      new (buffer: ArrayBufferLike, byteOffset?: number, length?: number): T;
    },
    len: number,
  ): T => {
    if (reuseArena) {
      return getOrGrowArenaTypedArray(slotName, ctor, len, useShared, 1.06);
    }
    const allocLen = Math.max(1, len);
    const buf = useShared
      ? new SharedArrayBuffer(allocLen * ctor.BYTES_PER_ELEMENT)
      : new ArrayBuffer(allocLen * ctor.BYTES_PER_ELEMENT);
    return new ctor(buf, 0, len);
  };

  const originIndices = allocTyped('cohorts.originIndices', Uint16Array, exactCount);
  const destIndices = allocTyped('cohorts.destIndices', Uint16Array, exactCount);
  const segAndSlots = allocTyped('cohorts.segAndSlots', Uint8Array, exactCount);
  const utcAnchors = allocTyped('cohorts.utcAnchors', Int32Array, exactCount);
  const demands = allocTyped('cohorts.demands', Uint32Array, exactCount);
  const overflowDemands = new Map<number, bigint>();

  let count = 0;
  let reachablePotentialDemand = 0n;
  let prevRankedCell = -1;

  for (let k = 0; k < sortedRankedCells.length; k += 1) {
    const rankedCell = sortedRankedCells[k] ?? 0;
    if (rankedCell === prevRankedCell) continue;
    prevRankedCell = rankedCell;

    const oRank = Math.floor(rankedCell / A);
    const dRank = rankedCell - oRank * A;
    const oIdx = airportIdxByRank[oRank] ?? 0;
    const dIdx = airportIdxByRank[dRank] ?? 0;
    if (oIdx === dIdx) continue;

    const weeklyDemand = staticDemand.getPairDemandByIndex(oIdx, dIdx);
    if (weeklyDemand <= 0n || weeklyDemand < minThresholdBig) {
      continue;
    }

    const origin = sortedAirports[oIdx];
    if (!origin) continue;

    for (let s = 0; s < ALPHABETICAL_SEGMENTS.length; s += 1) {
      const segment = ALPHABETICAL_SEGMENTS[s];
      if (!segment) continue;
      const segTotal = staticDemand.getSegmentDemandByIndex(oIdx, dIdx, segment);
      if (segTotal <= 0n) continue;

      const plan = getEpochPlan(origin.utcOffsetMinutes, segment);
      if (plan.canonicalOrderedSlots.length === 0) continue;

      const segCode = encodeSegmentCode(segment);
      const segBase = segCode * 84;
      const anchorCounts = staticDemand.getSegment84AnchorsForValue(segment, segTotal);

      for (let slotPos = 0; slotPos < plan.canonicalOrderedSlots.length; slotPos += 1) {
        const slot = plan.canonicalOrderedSlots[slotPos];
        if (!slot) continue;
        const c = anchorCounts[slot.slotIdx] ?? 0n;
        if (c <= 0n) continue;

        reachablePotentialDemand += c;
        if (onlyOdKeys) {
          scopedTotalPotential += c;
        }

        originIndices[count] = oIdx;
        destIndices[count] = dIdx;
        segAndSlots[count] = segBase + slot.slotIdx;
        utcAnchors[count] = Number(slot.utcAnchorMinute);
        if (c >= BigInt(PACKED_DEMAND_OVERFLOW_SENTINEL)) {
          demands[count] = PACKED_DEMAND_OVERFLOW_SENTINEL;
          overflowDemands.set(count, c);
        } else {
          demands[count] = Number(c);
        }
        count += 1;
      }
    }
  }

  const totalPotentialDemand = onlyOdKeys
    ? scopedTotalPotential
    : staticDemand.computeEpochTotalPotentialDemand(
        bookingEpochMinute,
        initialEpoch,
        epochDurationMinutes,
      );
  const unreachableDemand = onlyOdKeys
    ? scopedUnreachable
    : totalPotentialDemand - reachablePotentialDemand;

  if (unreachableDemand < 0n) {
    throw new Error(
      `Packed cohort demand conservation invariant failed: reachablePotentialDemand (${reachablePotentialDemand.toString()}) > totalPotentialDemand (${totalPotentialDemand.toString()})`,
    );
  }

  return {
    bookingEpochMinute,
    nextWatermarkMinute: asSimMinute(Number(bookingEpochMinute) + epochDurationMinutes),
    count,
    originIndices: originIndices.subarray(0, count),
    destIndices: destIndices.subarray(0, count),
    segAndSlots: segAndSlots.subarray(0, count),
    utcAnchors: utcAnchors.subarray(0, count),
    demands: demands.subarray(0, count),
    overflowDemands,
    totalPotentialDemand,
    reachablePotentialDemand,
    unreachableDemand,
  };
}

/**
 * Generates all positive-demand cohorts assigned to `bookingEpochMinute`:
 * - Sparse-only materialization (`ARCHITECTURE.md` §7): scans ONLY reachable OD pairs
 *   (`reachableOdIndices` or `reachableOdPairKeys`, or `onlyOdKeys` for isolated forecasts)
 *   in canonical `(originId, destinationId)` order, never scanning `O(A^2)` unreachable pairs per week!
 * - Exact `totalPotentialDemand` & `unreachableDemand` conservation via `staticDemand.computeEpochTotalPotentialDemand`
 *   (`O(1)` on every steady-state week `W >= 1`, exact cached TypedArray sum on Week 0).
 * - Optional `minOdWeeklyDemandThreshold` (default `0` = 100% lossless): when `> 0`, reachable OD pairs
 *   with `weeklyPotentialDemand < threshold` route directly into `unreachableDemand` while conserving
 *   `reachablePotentialDemand + unreachableDemand === totalPotentialDemand`.
 */
export function generateCohortsForBookingEpoch(params: {
  readonly catalog: CatalogIndex;
  readonly bookingEpochMinute: SimMinute;
  readonly cohortGenerationWatermarkMinute: SimMinute;
  readonly reachableOdPairKeys: ReadonlySet<string>;
  /** Optional packed integer `origIdx * A + destIdx` array sorted ascending (avoids string parsing at Tier L). */
  readonly reachableOdIndices?: Uint32Array | readonly number[];
  readonly initialEpochMinute?: SimMinute;
  readonly rulesVersion?: string;
  readonly onlyOdKeys?: ReadonlySet<string>;
  /** Optional sparse weekly OD demand threshold (default `0` = 100% lossless). */
  readonly minOdWeeklyDemandThreshold?: number;
  /** Booking epoch duration in UTC minutes (`10_080` weekly default, `360` for real-time 6h waves). */
  readonly epochDurationMinutes?: number;
}): EpochCohortGenerationResult {
  const {
    catalog,
    bookingEpochMinute,
    cohortGenerationWatermarkMinute,
    reachableOdPairKeys,
    reachableOdIndices,
    onlyOdKeys,
  } = params;
  const initialEpoch = params.initialEpochMinute ?? asSimMinute(0);
  const rulesVersion = params.rulesVersion ?? RULES_VERSION;
  const minThresholdBig = BigInt(Math.max(0, Math.trunc(params.minOdWeeklyDemandThreshold ?? 0)));
  const epochDurationMinutes = params.epochDurationMinutes ?? MINUTES_PER_WEEK;

  if (
    !Number.isSafeInteger(epochDurationMinutes) ||
    epochDurationMinutes <= 0 ||
    MINUTES_PER_WEEK % epochDurationMinutes !== 0
  ) {
    throw new RangeError(
      `epochDurationMinutes (${String(epochDurationMinutes)}) must be a positive divisor of ${String(MINUTES_PER_WEEK)}`,
    );
  }
  if (bookingEpochMinute % epochDurationMinutes !== 0) {
    throw new RangeError(
      `bookingEpochMinute (${String(bookingEpochMinute)}) must be aligned to epochDurationMinutes (${String(epochDurationMinutes)})`,
    );
  }
  if (bookingEpochMinute < cohortGenerationWatermarkMinute) {
    throw new RangeError(
      `Booking epoch ${String(bookingEpochMinute)} has already been generated (watermark=${String(cohortGenerationWatermarkMinute)})`,
    );
  }

  const staticDemand = getStaticCatalogOdDemandTable(catalog, rulesVersion);
  const A = catalog.airportCount;
  const sortedAirports = catalog.sortedAirports;
  const getEpochPlan = createEpochPlanLookup(
    bookingEpochMinute,
    initialEpoch,
    epochDurationMinutes,
  );

  const cohorts: DemandCohort[] = [];
  let reachablePotentialDemand = 0n;

  if (onlyOdKeys) {
    // Scoped forecast / AI candidate mode: evaluate strictly the requested OD pairs.
    let scopedTotalPotential = 0n;
    let scopedUnreachable = 0n;

    const sortedOnlyKeys = [...onlyOdKeys].sort(compareCodepoint);
    for (const pairKey of sortedOnlyKeys) {
      const sep = pairKey.indexOf(':');
      if (sep <= 0) continue;
      const origId = pairKey.slice(0, sep) as AirportId;
      const destId = pairKey.slice(sep + 1) as AirportId;
      if (origId === destId) continue;
      const oIdx = catalog.airportIndexById.get(origId);
      const dIdx = catalog.airportIndexById.get(destId);
      if (oIdx === undefined || dIdx === undefined) continue;

      const weeklyDemand = staticDemand.getPairDemandByIndex(oIdx, dIdx);
      if (weeklyDemand <= 0n) continue;

      const origin = sortedAirports[oIdx];
      if (!origin) continue;
      const isReachable =
        reachableOdPairKeys.has(pairKey) && weeklyDemand >= minThresholdBig;

      for (const segment of PASSENGER_SEGMENTS) {
        const segTotal = staticDemand.getSegmentDemandByIndex(oIdx, dIdx, segment);
        if (segTotal <= 0n) continue;
        const plan = getEpochPlan(origin.utcOffsetMinutes, segment);
        if (plan.slots.length === 0) continue;

        if (!isReachable && plan.coversAll84SlotsOnce) {
          scopedTotalPotential += segTotal;
          scopedUnreachable += segTotal;
          continue;
        }

        const anchorCounts = staticDemand.getSegment84AnchorsForValue(segment, segTotal);
        for (const slot of plan.slots) {
          const count = anchorCounts[slot.slotIdx] ?? 0n;
          if (count <= 0n) continue;
          scopedTotalPotential += count;
          if (!isReachable) {
            scopedUnreachable += count;
            continue;
          }
          reachablePotentialDemand += count;
          cohorts.push({
            id: deriveCohortId({
              originId: origId,
              destinationId: destId,
              segment,
              localWeekIndex: slot.localWeek,
              windowIndex: slot.winIdx,
              anchorIndex: slot.anchorIdx,
            }),
            originId: origId,
            destinationId: destId,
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

    return {
      bookingEpochMinute,
      nextWatermarkMinute: asSimMinute(Number(bookingEpochMinute) + epochDurationMinutes),
      cohorts,
      totalPotentialDemand: scopedTotalPotential,
      reachablePotentialDemand,
      unreachableDemand: scopedUnreachable,
    };
  }

  // Authoritative full-world epoch: resolve sparse sorted packed `(oIdx * A + dIdx)` reachable cells.
  let sortedPackedReachable: Uint32Array;
  if (reachableOdIndices) {
    if (reachableOdIndices instanceof Uint32Array) {
      // Ensure ascending canonical `(oIdx, dIdx)` order.
      let alreadySorted = true;
      for (let k = 1; k < reachableOdIndices.length; k += 1) {
        if ((reachableOdIndices[k] ?? 0) < (reachableOdIndices[k - 1] ?? 0)) {
          alreadySorted = false;
          break;
        }
      }
      if (alreadySorted) {
        sortedPackedReachable = reachableOdIndices;
      } else {
        sortedPackedReachable = new Uint32Array(reachableOdIndices);
        sortedPackedReachable.sort();
      }
    } else {
      sortedPackedReachable = Uint32Array.from(reachableOdIndices);
      sortedPackedReachable.sort();
    }
  } else {
    const packed: number[] = [];
    for (const pairKey of reachableOdPairKeys) {
      const sep = pairKey.indexOf(':');
      if (sep <= 0) continue;
      const origId = pairKey.slice(0, sep) as AirportId;
      const destId = pairKey.slice(sep + 1) as AirportId;
      if (origId === destId) continue;
      const oIdx = catalog.airportIndexById.get(origId);
      const dIdx = catalog.airportIndexById.get(destId);
      if (oIdx !== undefined && dIdx !== undefined) {
        packed.push(oIdx * A + dIdx);
      }
    }
    sortedPackedReachable = Uint32Array.from(packed);
    sortedPackedReachable.sort();
  }

  let prevCell = -1;
  for (let idx = 0; idx < sortedPackedReachable.length; idx += 1) {
    const cell = sortedPackedReachable[idx] ?? 0;
    if (cell === prevCell) continue; // Deduplicate if caller supplied duplicates
    prevCell = cell;

    const oIdx = Math.floor(cell / A);
    const dIdx = cell - oIdx * A;
    if (oIdx === dIdx || oIdx < 0 || oIdx >= A || dIdx < 0 || dIdx >= A) continue;

    const weeklyDemand = staticDemand.getPairDemandByIndex(oIdx, dIdx);
    if (weeklyDemand <= 0n || weeklyDemand < minThresholdBig) {
      continue;
    }

    const origin = sortedAirports[oIdx];
    const dest = sortedAirports[dIdx];
    if (!origin || !dest) continue;

    for (const segment of PASSENGER_SEGMENTS) {
      const segTotal = staticDemand.getSegmentDemandByIndex(oIdx, dIdx, segment);
      if (segTotal <= 0n) continue;
      const plan = getEpochPlan(origin.utcOffsetMinutes, segment);
      if (plan.slots.length === 0) continue;

      const anchorCounts = staticDemand.getSegment84AnchorsForValue(segment, segTotal);
      for (const slot of plan.slots) {
        const count = anchorCounts[slot.slotIdx] ?? 0n;
        if (count <= 0n) continue;
        reachablePotentialDemand += count;
        cohorts.push({
          id: deriveCohortId({
            originId: origin.id,
            destinationId: dest.id,
            segment,
            localWeekIndex: slot.localWeek,
            windowIndex: slot.winIdx,
            anchorIndex: slot.anchorIdx,
          }),
          originId: origin.id,
          destinationId: dest.id,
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

  const totalPotentialDemand = staticDemand.computeEpochTotalPotentialDemand(
    bookingEpochMinute,
    initialEpoch,
    epochDurationMinutes,
  );
  const unreachableDemand = totalPotentialDemand - reachablePotentialDemand;
  if (unreachableDemand < 0n) {
    throw new Error(
      `Cohort demand conservation invariant failed: reachablePotentialDemand (${reachablePotentialDemand.toString()}) > totalPotentialDemand (${totalPotentialDemand.toString()})`,
    );
  }

  return {
    bookingEpochMinute,
    nextWatermarkMinute: asSimMinute(Number(bookingEpochMinute) + epochDurationMinutes),
    cohorts,
    totalPotentialDemand,
    reachablePotentialDemand,
    unreachableDemand,
  };
}

/**
 * Exhaustive `O(A^2)` reference cohort generator (preserved for M5-A differential equivalence tests).
 */
export function generateCohortsForBookingEpochReference(params: {
  readonly catalog: CatalogIndex;
  readonly bookingEpochMinute: SimMinute;
  readonly cohortGenerationWatermarkMinute: SimMinute;
  readonly reachableOdPairKeys: ReadonlySet<string>;
  readonly initialEpochMinute?: SimMinute;
  readonly epochDurationMinutes?: number;
}): EpochCohortGenerationResult {
  const { catalog, bookingEpochMinute, cohortGenerationWatermarkMinute, reachableOdPairKeys } =
    params;
  const initialEpoch = params.initialEpochMinute ?? asSimMinute(0);
  const epochDurationMinutes = params.epochDurationMinutes ?? MINUTES_PER_WEEK;
  if (
    epochDurationMinutes <= 0 ||
    MINUTES_PER_WEEK % epochDurationMinutes !== 0 ||
    bookingEpochMinute % epochDurationMinutes !== 0 ||
    bookingEpochMinute < cohortGenerationWatermarkMinute
  ) {
    throw new RangeError('Invalid bookingEpochMinute');
  }

  const staticDemand = getStaticCatalogOdDemandTable(catalog);
  const A = catalog.airportCount;
  const sortedAirports = catalog.sortedAirports;
  const getEpochPlan = createEpochPlanLookup(
    bookingEpochMinute,
    initialEpoch,
    epochDurationMinutes,
  );

  const cohorts: DemandCohort[] = [];
  let totalPotentialDemand = 0n;
  let reachablePotentialDemand = 0n;
  let unreachableDemand = 0n;

  for (let oIdx = 0; oIdx < A; oIdx += 1) {
    const origin = sortedAirports[oIdx];
    if (!origin) continue;
    for (let dIdx = 0; dIdx < A; dIdx += 1) {
      if (oIdx === dIdx) continue;
      const dest = sortedAirports[dIdx];
      if (!dest) continue;
      const weekly = staticDemand.getPairDemandByIndex(oIdx, dIdx);
      if (weekly <= 0n) continue;

      const pairKey = `${origin.id}:${dest.id}`;
      const isReachable = reachableOdPairKeys.has(pairKey);

      for (const segment of PASSENGER_SEGMENTS) {
        const segTotal = staticDemand.getSegmentDemandByIndex(oIdx, dIdx, segment);
        if (segTotal <= 0n) continue;
        const plan = getEpochPlan(origin.utcOffsetMinutes, segment);
        if (plan.slots.length === 0) continue;

        const anchors = splitSegmentInto84LocalAnchorsReference(segment, segTotal);
        for (const slot of plan.slots) {
          const count = anchors[slot.slotIdx] ?? 0n;
          if (count <= 0n) continue;
          totalPotentialDemand += count;
          if (!isReachable) {
            unreachableDemand += count;
            continue;
          }
          reachablePotentialDemand += count;
          cohorts.push({
            id: deriveCohortId({
              originId: origin.id,
              destinationId: dest.id,
              segment,
              localWeekIndex: slot.localWeek,
              windowIndex: slot.winIdx,
              anchorIndex: slot.anchorIdx,
            }),
            originId: origin.id,
            destinationId: dest.id,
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
  }

  return {
    bookingEpochMinute,
    nextWatermarkMinute: asSimMinute(Number(bookingEpochMinute) + epochDurationMinutes),
    cohorts,
    totalPotentialDemand,
    reachablePotentialDemand,
    unreachableDemand,
  };
}
