import {
  MINUTES_PER_WEEK,
  asSimMinute,
  asUtcOffsetMinutes,
  floorDiv,
  type AirportId,
  type DistanceMeters,
  type SimMinute,
  type UtcOffsetMinutes,
} from '@airline-tycoon/shared';
import { RULES_VERSION } from '../clock/index.js';
import { gravityDistanceDenominatorNum, isqrtBigInt } from '../lut/index.js';
import { makeAirportPairKey, type CatalogIndex } from '../network/catalog.js';
import type { PassengerSegment } from '../world/index.js';
import {
  buildCatalogColonRanks,
  computeCohortBookingEpoch,
  get42WindowRemainderTable,
  splitSegmentInto84LocalAnchors,
} from './cohorts.js';
import {
  SEGMENT_REM100_BUSINESS,
  SEGMENT_REM100_LEISURE,
  SEGMENT_REM100_PREMIUM,
  computeWeeklyOdDemand,
  splitDemandBySegment,
} from './gravity.js';
import {
  SEGMENT_COEFFICIENTS,
  WINDOWS_PER_WEEK,
  WINDOW_ANCHOR_OFFSETS_MINUTES,
  WINDOW_DURATION_MINUTES,
} from './profiles.js';

const INT32_MAX = 2_147_483_647;
const INT32_OVERFLOW_SENTINEL = -1;

export interface OverflowDemandCell {
  readonly cellIndex: number;
  readonly weekly: bigint;
  readonly leisure: bigint;
  readonly business: bigint;
  readonly premium: bigint;
}

export interface PrebuiltStaticOdDemandBuffers {
  readonly weeklyDemandMatrix: Int32Array;
  readonly leisureDemandMatrix: Int32Array;
  readonly businessDemandMatrix: Int32Array;
  readonly premiumDemandMatrix: Int32Array;
  readonly totalCatalogWeeklyPotentialDemand: bigint;
  /** Precomputed exact `computeEpochTotalPotentialDemand(0, 0)` for O(1) Week 1 cohort generation. */
  readonly epoch0TotalPotentialDemand?: bigint;
  readonly overflowCells?: readonly OverflowDemandCell[];
  readonly colonRankByAirportIdx?: Uint16Array;
  readonly colonAirportIdxByRank?: Uint16Array;
}

const SLOTS_PER_WEEK = WINDOWS_PER_WEEK * 2; // 84
const EMPTY_INT32 = new Int32Array(0);
const ZERO_SIM_MINUTE = asSimMinute(0);

interface BaseSegmentPeriodAnchors {
  readonly period: number;
  /** Flat `Uint16Array(period * 84)` storing `splitSegmentInto84LocalAnchors(segment, k)` for `k = 0..period-1`. */
  readonly anchorsByRem: Uint16Array;
  readonly windowWeightsNum: readonly number[];
}

let lazyBasePeriodAnchors: Readonly<Record<PassengerSegment, BaseSegmentPeriodAnchors>> | null = null;

function getBaseSegmentPeriodAnchors(segment: PassengerSegment): BaseSegmentPeriodAnchors {
  if (!lazyBasePeriodAnchors) {
    const buildFor = (seg: PassengerSegment): BaseSegmentPeriodAnchors => {
      const remTable = get42WindowRemainderTable(seg);
      const W = remTable.weightSumNum;
      const period = W * 2;
      const windowWeightsNum = remTable.weights.map((w) => Number(w));
      const anchorsByRem = new Uint16Array(period * SLOTS_PER_WEEK);
      for (let k = 1; k < period; k += 1) {
        const p = k >= W ? 1 : 0;
        const r = k - p * W;
        const remBase = r * WINDOWS_PER_WEEK;
        const outBase = k * SLOTS_PER_WEEK;
        for (let w = 0; w < WINDOWS_PER_WEEK; w += 1) {
          const winDemand =
            p * (windowWeightsNum[w] ?? 0) + (remTable.remainderAlloc[remBase + w] ?? 0);
          anchorsByRem[outBase + w * 2] = (winDemand + 1) >>> 1;
          anchorsByRem[outBase + w * 2 + 1] = winDemand >>> 1;
        }
      }
      return { period, anchorsByRem, windowWeightsNum };
    };
    lazyBasePeriodAnchors = {
      leisure: buildFor('leisure'),
      business: buildFor('business'),
      premium: buildFor('premium'),
    };
  }
  return lazyBasePeriodAnchors[segment];
}

interface PeriodicSlotContributionTable {
  readonly period: number;
  readonly periodSlope: number;
  readonly remContrib: Int32Array;
  readonly coversAll84Once: boolean;
  readonly totalHits: number;
}

function buildPeriodicSlotContributionTable(
  segment: PassengerSegment,
  slotHits: Int32Array,
  coversAll84Once: boolean,
  totalHits: number,
): PeriodicSlotContributionTable {
  if (coversAll84Once) {
    return {
      period: 1,
      periodSlope: 1,
      remContrib: EMPTY_INT32,
      coversAll84Once: true,
      totalHits,
    };
  }
  if (totalHits === 0) {
    return {
      period: 1,
      periodSlope: 0,
      remContrib: EMPTY_INT32,
      coversAll84Once: false,
      totalHits: 0,
    };
  }

  const base = getBaseSegmentPeriodAnchors(segment);
  const { period, anchorsByRem, windowWeightsNum } = base;
  let periodSlope = 0;
  for (let w = 0; w < WINDOWS_PER_WEEK; w += 1) {
    const hPair = (slotHits[w * 2] ?? 0) + (slotHits[w * 2 + 1] ?? 0);
    periodSlope += hPair * (windowWeightsNum[w] ?? 0);
  }

  // Only slots where slotHits[s] !== 1 deviate from identity sum(anchors[s]) === k.
  const deltaSlots: number[] = [];
  const deltaWeights: number[] = [];
  for (let s = 0; s < SLOTS_PER_WEEK; s += 1) {
    const d = (slotHits[s] ?? 0) - 1;
    if (d !== 0) {
      deltaSlots.push(s);
      deltaWeights.push(d);
    }
  }

  const remContrib = new Int32Array(period);
  const deltaLen = deltaSlots.length;
  for (let k = 1; k < period; k += 1) {
    let val = k;
    const rowBase = k * SLOTS_PER_WEEK;
    for (let dIdx = 0; dIdx < deltaLen; dIdx += 1) {
      val += (deltaWeights[dIdx] ?? 0) * (anchorsByRem[rowBase + (deltaSlots[dIdx] ?? 0)] ?? 0);
    }
    remContrib[k] = val;
  }

  return {
    period,
    periodSlope,
    remContrib,
    coversAll84Once: false,
    totalHits,
  };
}

function evalPeriodicContributionInt(
  tbl: PeriodicSlotContributionTable,
  segTotal: number,
): number {
  if (segTotal <= 0 || tbl.totalHits === 0) return 0;
  if (tbl.coversAll84Once) return segTotal;
  if (segTotal < tbl.period) return tbl.remContrib[segTotal] ?? 0;
  const q2 = Math.floor(segTotal / tbl.period);
  const r2 = segTotal - q2 * tbl.period;
  return q2 * tbl.periodSlope + (tbl.remContrib[r2] ?? 0);
}

function evalPeriodicContributionBigInt(
  tbl: PeriodicSlotContributionTable,
  segTotal: bigint,
): bigint {
  if (segTotal <= 0n || tbl.totalHits === 0) return 0n;
  if (tbl.coversAll84Once) return segTotal;
  const periodBig = BigInt(tbl.period);
  const q2 = segTotal / periodBig;
  const r2 = Number(segTotal % periodBig);
  return q2 * BigInt(tbl.periodSlope) + BigInt(tbl.remContrib[r2] ?? 0);
}

interface OffsetEpochTables {
  readonly leisure: PeriodicSlotContributionTable;
  readonly business: PeriodicSlotContributionTable;
  readonly premium: PeriodicSlotContributionTable;
}

const epoch0OffsetTableCache = new Map<number, OffsetEpochTables>();

function getEpoch0OffsetTables(originOffset: number): OffsetEpochTables {
  const hit = epoch0OffsetTableCache.get(originOffset);
  if (hit) {
    return hit;
  }
  const lPlan = buildSlotHitCountsForOffsetAndSegment(
    originOffset,
    'leisure',
    ZERO_SIM_MINUTE,
    ZERO_SIM_MINUTE,
  );
  const bPlan = buildSlotHitCountsForOffsetAndSegment(
    originOffset,
    'business',
    ZERO_SIM_MINUTE,
    ZERO_SIM_MINUTE,
  );
  const pPlan = buildSlotHitCountsForOffsetAndSegment(
    originOffset,
    'premium',
    ZERO_SIM_MINUTE,
    ZERO_SIM_MINUTE,
  );
  const built: OffsetEpochTables = {
    leisure: buildPeriodicSlotContributionTable(
      'leisure',
      lPlan.slotHits,
      lPlan.coversAll84Once,
      lPlan.totalHits,
    ),
    business: buildPeriodicSlotContributionTable(
      'business',
      bPlan.slotHits,
      bPlan.coversAll84Once,
      bPlan.totalHits,
    ),
    premium: buildPeriodicSlotContributionTable(
      'premium',
      pPlan.slotHits,
      pPlan.coversAll84Once,
      pPlan.totalHits,
    ),
  };
  epoch0OffsetTableCache.set(originOffset, built);
  return built;
}

/**
 * Partitions upper-triangle rows `0..airportCount-1` into `sliceCount` balanced contiguous row ranges
 * `[rowStart, rowEnd)` so each worker evaluates approximately `(A * (A - 1) / 2) / sliceCount` pairs.
 */
export function partitionUpperTriangleRowRanges(
  airportCount: number,
  sliceCount: number,
): readonly { readonly rowStart: number; readonly rowEnd: number }[] {
  const A = Math.max(0, Math.trunc(airportCount));
  if (A <= 1) {
    return A === 1 ? [{ rowStart: 0, rowEnd: 1 }] : [];
  }
  const W = Math.max(1, Math.min(A - 1, Math.trunc(sliceCount)));
  if (W === 1) {
    return [{ rowStart: 0, rowEnd: A }];
  }
  const totalPairs = (A * (A - 1)) / 2;
  const ranges: { readonly rowStart: number; readonly rowEnd: number }[] = [];
  let rowStart = 0;
  let cumulativePairs = 0;
  let nextSlice = 1;

  for (let i = 0; i < A - 1; i += 1) {
    cumulativePairs += A - 1 - i;
    const targetPairs = (totalPairs * nextSlice) / W;
    if (nextSlice < W && cumulativePairs >= targetPairs) {
      ranges.push({ rowStart, rowEnd: i + 1 });
      rowStart = i + 1;
      nextSlice += 1;
    }
  }
  if (rowStart < A) {
    ranges.push({ rowStart, rowEnd: A });
  }
  return ranges;
}

/**
 * Pure row-range kernel populating `weekly/leisure/business/premiumDemandMatrix` for upper-triangle
 * rows `rowStart <= i < rowEnd` (`j > i`) and their symmetric `(j, i)` cells. Disjoint row ranges touch
 * strictly disjoint matrix indices (`{i, j}` unordered pairs are unique), enabling lock-free
 * `SharedArrayBuffer` parallel construction across `worker_threads`.
 */
export function computeStaticOdDemandRowRange(params: {
  readonly catalog: CatalogIndex;
  readonly rowStart: number;
  readonly rowEnd: number;
  readonly weeklyDemandMatrix: Int32Array;
  readonly leisureDemandMatrix: Int32Array;
  readonly businessDemandMatrix: Int32Array;
  readonly premiumDemandMatrix: Int32Array;
}): {
  readonly partialTotalWeeklyDemand: bigint;
  readonly partialEpoch0TotalDemand: bigint;
  readonly overflowCells: readonly OverflowDemandCell[];
} {
  const {
    catalog,
    rowStart,
    rowEnd,
    weeklyDemandMatrix,
    leisureDemandMatrix,
    businessDemandMatrix,
    premiumDemandMatrix,
  } = params;
  const A = catalog.airportCount;
  const sortedAirports = catalog.sortedAirports;
  const clampedStart = Math.max(0, Math.min(A, Math.trunc(rowStart)));
  const clampedEnd = Math.max(clampedStart, Math.min(A, Math.trunc(rowEnd)));
  const overflowCells: OverflowDemandCell[] = [];
  let partialTotalWeeklyDemand = 0n;
  let partialEpoch0TotalDemand = 0n;

  // O(N) precomputation outside the O(N^2) pair loop: exact BigInt sqrt(pop * inc) -> Float64 and epoch-0 offset tables.
  const sqrtPopInc = new Float64Array(A);
  const epoch0TablesByAirport: OffsetEpochTables[] = new Array<OffsetEpochTables>(A);
  for (let idx = 0; idx < A; idx += 1) {
    const apt = sortedAirports[idx];
    if (apt && apt.populationCatchment > 0 && apt.incomeIndexBps > 0) {
      const popInc = BigInt(apt.populationCatchment) * BigInt(apt.incomeIndexBps);
      // Scale by 10^16 inside isqrtBigInt so Number(...) / 1e8 preserves full 53-bit precision without Math.sqrt.
      const scaledRoot = isqrtBigInt(popInc * 10_000_000_000_000_000n);
      sqrtPopInc[idx] = Number(scaledRoot) * 1e-8;
    }
    epoch0TablesByAirport[idx] = getEpoch0OffsetTables(apt?.utcOffsetMinutes ?? 0);
  }

  const distMatrix = catalog.distanceMatrix;
  const hasOverrides = catalog.hasDistanceOverrides;
  const int32MaxBig = BigInt(INT32_MAX);

  const storeOverflowOrExact = (
    cellIdx: number,
    weekly: bigint,
    offTbl: OffsetEpochTables,
  ): void => {
    const split = splitDemandBySegment(weekly);
    if (weekly <= int32MaxBig) {
      const wNum = Number(weekly);
      const lNum = Number(split.leisure);
      const bNum = Number(split.business);
      const pNum = Number(split.premium);
      weeklyDemandMatrix[cellIdx] = wNum;
      leisureDemandMatrix[cellIdx] = lNum;
      businessDemandMatrix[cellIdx] = bNum;
      premiumDemandMatrix[cellIdx] = pNum;
      partialTotalWeeklyDemand += weekly;
      partialEpoch0TotalDemand += BigInt(
        evalPeriodicContributionInt(offTbl.leisure, lNum) +
          evalPeriodicContributionInt(offTbl.business, bNum) +
          evalPeriodicContributionInt(offTbl.premium, pNum),
      );
    } else {
      weeklyDemandMatrix[cellIdx] = INT32_OVERFLOW_SENTINEL;
      leisureDemandMatrix[cellIdx] = INT32_OVERFLOW_SENTINEL;
      businessDemandMatrix[cellIdx] = INT32_OVERFLOW_SENTINEL;
      premiumDemandMatrix[cellIdx] = INT32_OVERFLOW_SENTINEL;
      overflowCells.push({
        cellIndex: cellIdx,
        weekly,
        leisure: split.leisure,
        business: split.business,
        premium: split.premium,
      });
      partialTotalWeeklyDemand += weekly;
      partialEpoch0TotalDemand +=
        evalPeriodicContributionBigInt(offTbl.leisure, split.leisure) +
        evalPeriodicContributionBigInt(offTbl.business, split.business) +
        evalPeriodicContributionBigInt(offTbl.premium, split.premium);
    }
  };

  for (let i = clampedStart; i < clampedEnd; i += 1) {
    const sI = sqrtPopInc[i] ?? 0;
    if (sI <= 0) {
      continue;
    }
    const origin = sortedAirports[i];
    const offI = epoch0TablesByAirport[i];
    if (!origin || !offI) continue;
    const offILeisure = offI.leisure;
    const offIBusiness = offI.business;
    const offIPremium = offI.premium;
    const rowBaseI = i * A;

    let rowTotalWeekly = 0;
    let rowEpoch0 = 0;

    for (let j = i + 1; j < A; j += 1) {
      const sJ = sqrtPopInc[j] ?? 0;
      if (sJ <= 0) {
        continue;
      }
      const dest = sortedAirports[j];
      if (!dest) continue;

      const cellIJ = rowBaseI + j;
      let distIJ = distMatrix[cellIJ] ?? 0;
      if (distIJ === 0) {
        distIJ = catalog.getPairDistanceByIndex(i, j);
      }
      const distJI = hasOverrides ? catalog.getPairDistanceByIndex(j, i) : distIJ;

      // Zero-allocation gravity fast-path with combined absolute + relative tie-guard around .5.
      const denomCost6IJ = gravityDistanceDenominatorNum(distIJ);
      const dApproxIJ = (sI * sJ) / (10 * denomCost6IJ);
      const flooredIJ = Math.floor(dApproxIJ);
      const fracIJ = dApproxIJ - flooredIJ;
      const tieMarginIJ = Math.max(1e-5, dApproxIJ * 1e-11);

      let weeklyIJNum: number;
      if (dApproxIJ <= 2_147_483_000 && Math.abs(fracIJ - 0.5) >= tieMarginIJ) {
        weeklyIJNum = fracIJ >= 0.5 ? flooredIJ + 1 : flooredIJ;
      } else {
        const weeklyIJBig = computeWeeklyOdDemand({
          origin,
          destination: dest,
          distanceMeters: distIJ as DistanceMeters,
        });
        if (weeklyIJBig > int32MaxBig) {
          storeOverflowOrExact(cellIJ, weeklyIJBig, offI);
          const offJ = epoch0TablesByAirport[j];
          if (!offJ) continue;
          if (distJI === distIJ) {
            storeOverflowOrExact(j * A + i, weeklyIJBig, offJ);
            continue;
          }
          const weeklyJIBig = computeWeeklyOdDemand({
            origin: dest,
            destination: origin,
            distanceMeters: distJI as DistanceMeters,
          });
          if (weeklyJIBig > 0n) {
            storeOverflowOrExact(j * A + i, weeklyJIBig, offJ);
          }
          continue;
        }
        weeklyIJNum = Number(weeklyIJBig);
      }

      if (weeklyIJNum > 0) {
        const q = Math.floor(weeklyIJNum / 100);
        const r = weeklyIJNum - q * 100;
        const l = q * 70 + (SEGMENT_REM100_LEISURE[r] ?? 0);
        const b = q * 25 + (SEGMENT_REM100_BUSINESS[r] ?? 0);
        const p = q * 5 + (SEGMENT_REM100_PREMIUM[r] ?? 0);

        weeklyDemandMatrix[cellIJ] = weeklyIJNum;
        leisureDemandMatrix[cellIJ] = l;
        businessDemandMatrix[cellIJ] = b;
        premiumDemandMatrix[cellIJ] = p;
        rowTotalWeekly += weeklyIJNum;
        rowEpoch0 +=
          evalPeriodicContributionInt(offILeisure, l) +
          evalPeriodicContributionInt(offIBusiness, b) +
          evalPeriodicContributionInt(offIPremium, p);

        if (distJI === distIJ) {
          const cellJI = j * A + i;
          weeklyDemandMatrix[cellJI] = weeklyIJNum;
          leisureDemandMatrix[cellJI] = l;
          businessDemandMatrix[cellJI] = b;
          premiumDemandMatrix[cellJI] = p;
          rowTotalWeekly += weeklyIJNum;
          const offJ = epoch0TablesByAirport[j];
          if (offJ) {
            rowEpoch0 +=
              evalPeriodicContributionInt(offJ.leisure, l) +
              evalPeriodicContributionInt(offJ.business, b) +
              evalPeriodicContributionInt(offJ.premium, p);
          }
          continue;
        }
      } else if (distJI === distIJ) {
        continue;
      }

      // Asymmetric distance override path for (j, i).
      const denomCost6JI = gravityDistanceDenominatorNum(distJI);
      const dApproxJI = (sI * sJ) / (10 * denomCost6JI);
      const flooredJI = Math.floor(dApproxJI);
      const fracJI = dApproxJI - flooredJI;
      const tieMarginJI = Math.max(1e-5, dApproxJI * 1e-11);
      const offJ = epoch0TablesByAirport[j];
      if (!offJ) continue;
      const cellJI = j * A + i;

      let weeklyJINum: number;
      if (dApproxJI <= 2_147_483_000 && Math.abs(fracJI - 0.5) >= tieMarginJI) {
        weeklyJINum = fracJI >= 0.5 ? flooredJI + 1 : flooredJI;
      } else {
        const weeklyJIBig = computeWeeklyOdDemand({
          origin: dest,
          destination: origin,
          distanceMeters: distJI as DistanceMeters,
        });
        if (weeklyJIBig > int32MaxBig) {
          storeOverflowOrExact(cellJI, weeklyJIBig, offJ);
          continue;
        }
        weeklyJINum = Number(weeklyJIBig);
      }

      if (weeklyJINum > 0) {
        const q = Math.floor(weeklyJINum / 100);
        const r = weeklyJINum - q * 100;
        const l = q * 70 + (SEGMENT_REM100_LEISURE[r] ?? 0);
        const b = q * 25 + (SEGMENT_REM100_BUSINESS[r] ?? 0);
        const p = q * 5 + (SEGMENT_REM100_PREMIUM[r] ?? 0);
        weeklyDemandMatrix[cellJI] = weeklyJINum;
        leisureDemandMatrix[cellJI] = l;
        businessDemandMatrix[cellJI] = b;
        premiumDemandMatrix[cellJI] = p;
        rowTotalWeekly += weeklyJINum;
        rowEpoch0 +=
          evalPeriodicContributionInt(offJ.leisure, l) +
          evalPeriodicContributionInt(offJ.business, b) +
          evalPeriodicContributionInt(offJ.premium, p);
      }
    }

    if (rowTotalWeekly > 0) {
      partialTotalWeeklyDemand += BigInt(rowTotalWeekly);
    }
    if (rowEpoch0 > 0) {
      partialEpoch0TotalDemand += BigInt(rowEpoch0);
    }
  }

  return { partialTotalWeeklyDemand, partialEpoch0TotalDemand, overflowCells };
}

export interface CachedOdBaseDemandEntry {
  readonly originIndex: number;
  readonly destinationIndex: number;
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly pairKey: string;
  readonly originOffsetMinutes: UtcOffsetMinutes;
  readonly distanceMeters: DistanceMeters;
  readonly weeklyPotentialDemand: bigint;
  readonly segmentTotals: Readonly<Record<PassengerSegment, bigint>>;
  /** Lazily populated 84-anchor local-week split for a segment (identical to splitSegmentInto84LocalAnchors). */
  getSegment84Anchors(segment: PassengerSegment): readonly bigint[];
}

export interface StaticCatalogOdDemandTable {
  readonly cacheKey: string;
  readonly catalogId: string;
  readonly catalogVersion: string;
  readonly rulesVersion: string;
  readonly airportCount: number;
  /** Flat row-major `Int32Array(A * A)` weekly potential demand (`-1` sentinel falls back to `overflowByCell`). */
  readonly weeklyDemandMatrix: Int32Array;
  readonly leisureDemandMatrix: Int32Array;
  readonly businessDemandMatrix: Int32Array;
  readonly premiumDemandMatrix: Int32Array;
  /** Exact static sum of weekly potential demand across all `A * (A - 1)` off-diagonal pairs. */
  readonly totalCatalogWeeklyPotentialDemand: bigint;
  /** Exact static sum of potential demand assigned to initial boundary epoch `(initialEpoch, initialEpoch)` for any week-aligned `initialEpoch`. */
  readonly epoch0TotalPotentialDemand: bigint;
  readonly overflowCells: readonly OverflowDemandCell[];
  /** Precomputed `compareCodepoint("${id}:")` rank lookup (`Uint16Array(A)`), optionally `SharedArrayBuffer`-backed. */
  readonly colonRankByAirportIdx: Uint16Array;
  readonly colonAirportIdxByRank: Uint16Array;
  /**
   * Positive-demand ordered OD pairs sorted canonically by `(originId, destinationId)`.
   * Lazily materialized on access so `A = 3,000` (`8,997,000` pairs) allocates zero per-OD JS heap objects
   * during normal simulation ticks!
   */
  readonly activePairs: readonly CachedOdBaseDemandEntry[];
  readonly byPairKey: ReadonlyMap<string, CachedOdBaseDemandEntry>;
  getPairDemandByIndex(originIndex: number, destinationIndex: number): bigint;
  getSegmentDemandByIndex(
    originIndex: number,
    destinationIndex: number,
    segment: PassengerSegment,
  ): bigint;
  getSegment84AnchorsForValue(segment: PassengerSegment, segmentWeeklyDemand: bigint): readonly bigint[];
  getPairBaseDemandByIndex(
    originIndex: number,
    destinationIndex: number,
  ): CachedOdBaseDemandEntry | null;
  getPairBaseDemand(originId: AirportId, destinationId: AirportId): CachedOdBaseDemandEntry | null;
  /**
   * Exact sum of potential demand assigned to `bookingEpochMinute` across ALL `A * (A - 1)` catalog pairs:
   * - `O(1)` (`totalCatalogWeeklyPotentialDemand`) on every steady-state week (`bookingEpochMinute >= initialEpoch + 10080`
   *   where every UTC offset in `[-720, +840]` maps all 84 weekly slots bijectively into the epoch).
   * - Exact memoized TypedArray scan on initial boundary epochs (e.g. `bookingEpochMinute === 0`).
   */
  computeEpochTotalPotentialDemand(
    bookingEpochMinute: SimMinute,
    initialEpochMinute: SimMinute,
    epochDurationMinutes?: number,
  ): bigint;
}

const MAX_CACHED_DEMAND_TABLES = 16;
const staticDemandTableCache = new Map<string, StaticCatalogOdDemandTable>();

function buildSlotHitCountsForOffsetAndSegment(
  originOffset: number,
  segment: PassengerSegment,
  bookingEpochMinute: SimMinute,
  initialEpochMinute: SimMinute,
  epochDurationMinutes: number = MINUTES_PER_WEEK,
): { readonly slotHits: Int32Array; readonly coversAll84Once: boolean; readonly totalHits: number } {
  const bookingWeek = floorDiv(bookingEpochMinute, MINUTES_PER_WEEK);
  const minLocalWeek = bookingWeek - 1;
  const maxLocalWeek = epochDurationMinutes < MINUTES_PER_WEEK ? bookingWeek + 2 : bookingWeek + 1;
  const maxDisp = SEGMENT_COEFFICIENTS[segment].maxDisplacementMinutes;
  const slotHits = new Int32Array(WINDOWS_PER_WEEK * 2);
  let totalHits = 0;

  for (let localWeek = minLocalWeek; localWeek <= maxLocalWeek; localWeek += 1) {
    for (let winIdx = 0; winIdx < WINDOWS_PER_WEEK; winIdx += 1) {
      const winStart = winIdx * WINDOW_DURATION_MINUTES;
      for (const anchorIdx of [0, 1] as const) {
        const localTotalMinute =
          localWeek * MINUTES_PER_WEEK + winStart + WINDOW_ANCHOR_OFFSETS_MINUTES[anchorIdx];
        const utcAnchorNum = localTotalMinute - originOffset;
        if (utcAnchorNum < initialEpochMinute) {
          continue;
        }
        const assignedEpoch = computeCohortBookingEpoch(
          utcAnchorNum,
          maxDisp,
          initialEpochMinute,
          epochDurationMinutes,
        );
        if (assignedEpoch !== bookingEpochMinute) {
          continue;
        }
        const slotIdx = winIdx * 2 + anchorIdx;
        slotHits[slotIdx] = (slotHits[slotIdx] ?? 0) + 1;
        totalHits += 1;
      }
    }
  }

  let coversAll84Once = totalHits === WINDOWS_PER_WEEK * 2;
  if (coversAll84Once) {
    for (let i = 0; i < slotHits.length; i += 1) {
      if (slotHits[i] !== 1) {
        coversAll84Once = false;
        break;
      }
    }
  }

  return { slotHits, coversAll84Once, totalHits };
}

export function peekStaticCatalogOdDemandTableByKey(
  catalogCacheKey: string,
  rulesVersion: string = RULES_VERSION,
): StaticCatalogOdDemandTable | undefined {
  return staticDemandTableCache.get(`${catalogCacheKey}::${rulesVersion}`);
}

export function peekStaticCatalogOdDemandTable(
  catalog: CatalogIndex,
  rulesVersion: string = RULES_VERSION,
): StaticCatalogOdDemandTable | undefined {
  return staticDemandTableCache.get(`${catalog.cacheKey}::${rulesVersion}`);
}

/**
 * Materializes and memoizes a `StaticCatalogOdDemandTable` from precomputed buffers
 * (used both by single-threaded `getStaticCatalogOdDemandTable` and `SharedArrayBuffer` parallel worker pools).
 */
export function registerPrebuiltStaticCatalogOdDemandTable(
  catalog: CatalogIndex,
  prebuilt: PrebuiltStaticOdDemandBuffers,
  rulesVersion: string = RULES_VERSION,
): StaticCatalogOdDemandTable {
  const compositeKey = `${catalog.cacheKey}::${rulesVersion}`;
  const existing = staticDemandTableCache.get(compositeKey);
  if (existing) {
    return existing;
  }

  const A = catalog.airportCount;
  const totalCells = A * A;
  if (
    prebuilt.weeklyDemandMatrix.length !== totalCells ||
    prebuilt.leisureDemandMatrix.length !== totalCells ||
    prebuilt.businessDemandMatrix.length !== totalCells ||
    prebuilt.premiumDemandMatrix.length !== totalCells
  ) {
    throw new RangeError(`Prebuilt OD demand matrix length mismatch for A=${String(A)}`);
  }

  const {
    weeklyDemandMatrix,
    leisureDemandMatrix,
    businessDemandMatrix,
    premiumDemandMatrix,
    totalCatalogWeeklyPotentialDemand,
  } = prebuilt;
  const overflowCells: readonly OverflowDemandCell[] = prebuilt.overflowCells
    ? [...prebuilt.overflowCells]
    : [];
  const overflowByCell = new Map<number, OverflowDemandCell>();
  for (const cell of overflowCells) {
    overflowByCell.set(cell.cellIndex, cell);
  }

  const useSharedForRanks =
    typeof SharedArrayBuffer !== 'undefined' &&
    weeklyDemandMatrix.buffer instanceof SharedArrayBuffer;
  const colonRanks =
    prebuilt.colonRankByAirportIdx !== undefined &&
    prebuilt.colonAirportIdxByRank !== undefined &&
    prebuilt.colonRankByAirportIdx.length === A &&
    prebuilt.colonAirportIdxByRank.length === A
      ? {
          rankByAirportIdx: prebuilt.colonRankByAirportIdx,
          airportIdxByRank: prebuilt.colonAirportIdxByRank,
        }
      : buildCatalogColonRanks(catalog, useSharedForRanks);

  const sortedAirports = catalog.sortedAirports;
  const originOffsets = new Int32Array(A);
  const distinctOffsets = new Set<number>();
  for (let i = 0; i < A; i += 1) {
    const off = sortedAirports[i]?.utcOffsetMinutes ?? 0;
    originOffsets[i] = off;
    distinctOffsets.add(off);
  }

  // Bounded LRU/memo cache of 84-anchor splits keyed by `(segment, segmentWeeklyDemand)`.
  const anchorCacheBySegment: Record<PassengerSegment, Map<bigint, readonly bigint[]>> = {
    leisure: new Map(),
    business: new Map(),
    premium: new Map(),
  };
  const MAX_ANCHOR_CACHE_PER_SEG = 8_192;

  const getSegment84AnchorsForValue = (
    segment: PassengerSegment,
    segWeeklyDemand: bigint,
  ): readonly bigint[] => {
    const segMap = anchorCacheBySegment[segment];
    const hit = segMap.get(segWeeklyDemand);
    if (hit) {
      return hit;
    }
    const computed = splitSegmentInto84LocalAnchors(segment, segWeeklyDemand);
    if (segMap.size < MAX_ANCHOR_CACHE_PER_SEG) {
      segMap.set(segWeeklyDemand, computed);
    }
    return computed;
  };

  const getPairDemandByIndex = (oIdx: number, dIdx: number): bigint => {
    if (oIdx === dIdx) return 0n;
    const cellIdx = oIdx * A + dIdx;
    const raw = weeklyDemandMatrix[cellIdx] ?? 0;
    if (raw === INT32_OVERFLOW_SENTINEL) {
      return overflowByCell.get(cellIdx)?.weekly ?? 0n;
    }
    return BigInt(raw);
  };

  const getSegmentDemandByIndex = (
    oIdx: number,
    dIdx: number,
    segment: PassengerSegment,
  ): bigint => {
    if (oIdx === dIdx) return 0n;
    const cellIdx = oIdx * A + dIdx;
    const mat =
      segment === 'leisure'
        ? leisureDemandMatrix
        : segment === 'business'
          ? businessDemandMatrix
          : premiumDemandMatrix;
    const raw = mat[cellIdx] ?? 0;
    if (raw === INT32_OVERFLOW_SENTINEL) {
      const ov = overflowByCell.get(cellIdx);
      return ov ? ov[segment] : 0n;
    }
    return BigInt(raw);
  };

  const buildEntryFlyweight = (oIdx: number, dIdx: number): CachedOdBaseDemandEntry | null => {
    const weekly = getPairDemandByIndex(oIdx, dIdx);
    if (weekly <= 0n) {
      return null;
    }
    const origin = sortedAirports[oIdx];
    const dest = sortedAirports[dIdx];
    if (!origin || !dest) return null;
    const leisure = getSegmentDemandByIndex(oIdx, dIdx, 'leisure');
    const business = getSegmentDemandByIndex(oIdx, dIdx, 'business');
    const premium = getSegmentDemandByIndex(oIdx, dIdx, 'premium');
    const segmentTotals: Readonly<Record<PassengerSegment, bigint>> = {
      leisure,
      business,
      premium,
    };
    return {
      originIndex: oIdx,
      destinationIndex: dIdx,
      originId: origin.id,
      destinationId: dest.id,
      pairKey: makeAirportPairKey(origin.id, dest.id),
      originOffsetMinutes: asUtcOffsetMinutes(origin.utcOffsetMinutes),
      distanceMeters: catalog.getPairDistanceByIndex(oIdx, dIdx),
      weeklyPotentialDemand: weekly,
      segmentTotals,
      getSegment84Anchors(segment: PassengerSegment): readonly bigint[] {
        return getSegment84AnchorsForValue(segment, segmentTotals[segment]);
      },
    };
  };

  let lazyActivePairs: CachedOdBaseDemandEntry[] | null = null;
  let lazyByPairKey: Map<string, CachedOdBaseDemandEntry> | null = null;

  const ensureMaterializedActivePairs = (): {
    readonly activePairs: readonly CachedOdBaseDemandEntry[];
    readonly byPairKey: ReadonlyMap<string, CachedOdBaseDemandEntry>;
  } => {
    if (lazyActivePairs && lazyByPairKey) {
      return { activePairs: lazyActivePairs, byPairKey: lazyByPairKey };
    }
    const list: CachedOdBaseDemandEntry[] = [];
    const map = new Map<string, CachedOdBaseDemandEntry>();
    for (let i = 0; i < A; i += 1) {
      const rowBase = i * A;
      for (let j = 0; j < A; j += 1) {
        if (i === j) continue;
        if ((weeklyDemandMatrix[rowBase + j] ?? 0) === 0) continue;
        const entry = buildEntryFlyweight(i, j);
        if (entry) {
          list.push(entry);
          map.set(entry.pairKey, entry);
        }
      }
    }
    lazyActivePairs = list;
    lazyByPairKey = map;
    return { activePairs: list, byPairKey: map };
  };

  const epochTotalCache = new Map<string, bigint>();

  const scanEpochTotalWithPeriodicTables = (
    tablesByOffset: ReadonlyMap<number, OffsetEpochTables>,
  ): bigint => {
    let total = 0n;
    for (let i = 0; i < A; i += 1) {
      const offTbl = tablesByOffset.get(originOffsets[i] ?? 0);
      if (!offTbl) continue;
      const lTbl = offTbl.leisure;
      const bTbl = offTbl.business;
      const pTbl = offTbl.premium;
      const rowBase = i * A;
      let rowSum = 0;
      for (let j = 0; j < A; j += 1) {
        if (i === j) continue;
        const cellIdx = rowBase + j;
        const wRaw = weeklyDemandMatrix[cellIdx] ?? 0;
        if (wRaw === 0) continue;
        if (wRaw !== INT32_OVERFLOW_SENTINEL) {
          rowSum +=
            evalPeriodicContributionInt(lTbl, leisureDemandMatrix[cellIdx] ?? 0) +
            evalPeriodicContributionInt(bTbl, businessDemandMatrix[cellIdx] ?? 0) +
            evalPeriodicContributionInt(pTbl, premiumDemandMatrix[cellIdx] ?? 0);
        } else {
          const ov = overflowByCell.get(cellIdx);
          if (ov) {
            total +=
              evalPeriodicContributionBigInt(lTbl, ov.leisure) +
              evalPeriodicContributionBigInt(bTbl, ov.business) +
              evalPeriodicContributionBigInt(pTbl, ov.premium);
          }
        }
      }
      if (rowSum > 0) {
        total += BigInt(rowSum);
      }
    }
    return total;
  };

  let resolvedEpoch0Total = prebuilt.epoch0TotalPotentialDemand;
  if (resolvedEpoch0Total === undefined) {
    const epoch0ByOffset = new Map<number, OffsetEpochTables>();
    for (const off of distinctOffsets) {
      epoch0ByOffset.set(off, getEpoch0OffsetTables(off));
    }
    resolvedEpoch0Total = scanEpochTotalWithPeriodicTables(epoch0ByOffset);
  }
  const epoch0TotalPotentialDemand = resolvedEpoch0Total;

  const computeEpochTotalPotentialDemand = (
    bookingEpochMinute: SimMinute,
    initialEpochMinute: SimMinute,
    epochDurationMinutes: number = MINUTES_PER_WEEK,
  ): bigint => {
    // O(1) fast-path for Week 1 (initial boundary epoch): shift-invariant for any week-aligned initialEpochMinute.
    if (
      epochDurationMinutes === MINUTES_PER_WEEK &&
      bookingEpochMinute === initialEpochMinute &&
      Number(initialEpochMinute) % MINUTES_PER_WEEK === 0
    ) {
      return epoch0TotalPotentialDemand;
    }

    const isSteadySubWeekWave =
      epochDurationMinutes > 0 &&
      epochDurationMinutes < MINUTES_PER_WEEK &&
      MINUTES_PER_WEEK % epochDurationMinutes === 0 &&
      Number(bookingEpochMinute) >= Number(initialEpochMinute) + MINUTES_PER_WEEK &&
      Number(initialEpochMinute) % epochDurationMinutes === 0;
    const waveMod =
      ((Number(bookingEpochMinute) % MINUTES_PER_WEEK) + MINUTES_PER_WEEK) % MINUTES_PER_WEEK;
    const epochKey = isSteadySubWeekWave
      ? `steady:${String(epochDurationMinutes)}:${String(waveMod)}`
      : `${String(bookingEpochMinute)}:${String(initialEpochMinute)}:${String(epochDurationMinutes)}`;
    const cachedEpochTotal = epochTotalCache.get(epochKey);
    if (cachedEpochTotal !== undefined) {
      return cachedEpochTotal;
    }

    const tablesByOffset = new Map<number, OffsetEpochTables>();
    let allBijective = true;

    for (const off of distinctOffsets) {
      const leisurePlan = buildSlotHitCountsForOffsetAndSegment(
        off,
        'leisure',
        bookingEpochMinute,
        initialEpochMinute,
        epochDurationMinutes,
      );
      const businessPlan = buildSlotHitCountsForOffsetAndSegment(
        off,
        'business',
        bookingEpochMinute,
        initialEpochMinute,
        epochDurationMinutes,
      );
      const premiumPlan = buildSlotHitCountsForOffsetAndSegment(
        off,
        'premium',
        bookingEpochMinute,
        initialEpochMinute,
        epochDurationMinutes,
      );
      if (
        !leisurePlan.coversAll84Once ||
        !businessPlan.coversAll84Once ||
        !premiumPlan.coversAll84Once
      ) {
        allBijective = false;
      }
      tablesByOffset.set(off, {
        leisure: buildPeriodicSlotContributionTable(
          'leisure',
          leisurePlan.slotHits,
          leisurePlan.coversAll84Once,
          leisurePlan.totalHits,
        ),
        business: buildPeriodicSlotContributionTable(
          'business',
          businessPlan.slotHits,
          businessPlan.coversAll84Once,
          businessPlan.totalHits,
        ),
        premium: buildPeriodicSlotContributionTable(
          'premium',
          premiumPlan.slotHits,
          premiumPlan.coversAll84Once,
          premiumPlan.totalHits,
        ),
      });
    }

    if (allBijective) {
      return totalCatalogWeeklyPotentialDemand;
    }

    const total = scanEpochTotalWithPeriodicTables(tablesByOffset);
    if (epochTotalCache.size < 64) {
      epochTotalCache.set(epochKey, total);
    }
    return total;
  };

  const table: StaticCatalogOdDemandTable = {
    cacheKey: compositeKey,
    catalogId: catalog.catalogId,
    catalogVersion: catalog.version,
    rulesVersion,
    airportCount: A,
    weeklyDemandMatrix,
    leisureDemandMatrix,
    businessDemandMatrix,
    premiumDemandMatrix,
    totalCatalogWeeklyPotentialDemand,
    epoch0TotalPotentialDemand,
    overflowCells,
    colonRankByAirportIdx: colonRanks.rankByAirportIdx,
    colonAirportIdxByRank: colonRanks.airportIdxByRank,
    get activePairs(): readonly CachedOdBaseDemandEntry[] {
      return ensureMaterializedActivePairs().activePairs;
    },
    get byPairKey(): ReadonlyMap<string, CachedOdBaseDemandEntry> {
      return ensureMaterializedActivePairs().byPairKey;
    },
    getPairDemandByIndex,
    getSegmentDemandByIndex,
    getSegment84AnchorsForValue,
    getPairBaseDemandByIndex(oIdx: number, dIdx: number): CachedOdBaseDemandEntry | null {
      if (oIdx < 0 || oIdx >= A || dIdx < 0 || dIdx >= A || oIdx === dIdx) {
        return null;
      }
      return buildEntryFlyweight(oIdx, dIdx);
    },
    getPairBaseDemand(originId: AirportId, destinationId: AirportId): CachedOdBaseDemandEntry | null {
      if (originId === destinationId) {
        return null;
      }
      const oIdx = catalog.airportIndexById.get(originId);
      const dIdx = catalog.airportIndexById.get(destinationId);
      if (oIdx === undefined || dIdx === undefined) {
        return null;
      }
      return buildEntryFlyweight(oIdx, dIdx);
    },
    computeEpochTotalPotentialDemand,
  };

  if (staticDemandTableCache.size >= MAX_CACHED_DEMAND_TABLES) {
    const oldest = staticDemandTableCache.keys().next().value;
    if (oldest !== undefined) {
      staticDemandTableCache.delete(oldest);
    }
  }
  staticDemandTableCache.set(compositeKey, table);
  return table;
}

/**
 * Returns (and memoizes by `(catalog.cacheKey, rulesVersion)`) the static baseline weekly OD
 * gravity demand and segment splits for `catalog` using dense integer airport indices `0..A-1`
 * and flat `Int32Array(A * A)` storage (`144 MB` total at `A = 3,000`, zero per-OD heap objects)
 * per ARCHITECTURE.md §7.
 */
export function getStaticCatalogOdDemandTable(
  catalog: CatalogIndex,
  rulesVersion: string = RULES_VERSION,
  options?: { readonly useSharedMemory?: boolean },
): StaticCatalogOdDemandTable {
  const compositeKey = `${catalog.cacheKey}::${rulesVersion}`;
  const existing = staticDemandTableCache.get(compositeKey);
  if (existing) {
    return existing;
  }

  const A = catalog.airportCount;
  const totalCells = A * A;
  const useShared =
    typeof SharedArrayBuffer !== 'undefined' &&
    (options?.useSharedMemory ?? catalog.distanceMatrix.buffer instanceof SharedArrayBuffer);
  const allocMat = (): Int32Array =>
    useShared
      ? new Int32Array(new SharedArrayBuffer(totalCells * Int32Array.BYTES_PER_ELEMENT))
      : new Int32Array(totalCells);
  const weeklyDemandMatrix = allocMat();
  const leisureDemandMatrix = allocMat();
  const businessDemandMatrix = allocMat();
  const premiumDemandMatrix = allocMat();

  const computed = computeStaticOdDemandRowRange({
    catalog,
    rowStart: 0,
    rowEnd: A,
    weeklyDemandMatrix,
    leisureDemandMatrix,
    businessDemandMatrix,
    premiumDemandMatrix,
  });

  return registerPrebuiltStaticCatalogOdDemandTable(
    catalog,
    {
      weeklyDemandMatrix,
      leisureDemandMatrix,
      businessDemandMatrix,
      premiumDemandMatrix,
      totalCatalogWeeklyPotentialDemand: computed.partialTotalWeeklyDemand,
      epoch0TotalPotentialDemand: computed.partialEpoch0TotalDemand,
      overflowCells: computed.overflowCells,
    },
    rulesVersion,
  );
}

export function clearStaticCatalogDemandCacheForTesting(): void {
  staticDemandTableCache.clear();
}
