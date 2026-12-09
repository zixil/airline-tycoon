import {
  MINUTES_PER_WEEK,
  asUtcOffsetMinutes,
  floorDiv,
  type AirportId,
  type DistanceMeters,
  type SimMinute,
  type UtcOffsetMinutes,
} from '@airline-tycoon/shared';
import { RULES_VERSION } from '../clock/index.js';
import { makeAirportPairKey, type CatalogIndex } from '../network/catalog.js';
import type { PassengerSegment } from '../world/index.js';
import { computeCohortBookingEpoch, splitSegmentInto84LocalAnchors } from './cohorts.js';
import { computeWeeklyOdDemand, splitDemandBySegment } from './gravity.js';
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
  readonly overflowCells?: readonly OverflowDemandCell[];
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

  const storeCell = (
    cellIdx: number,
    weekly: bigint,
    leisure: bigint,
    business: bigint,
    premium: bigint,
  ): void => {
    if (weekly <= BigInt(INT32_MAX)) {
      weeklyDemandMatrix[cellIdx] = Number(weekly);
      leisureDemandMatrix[cellIdx] = Number(leisure);
      businessDemandMatrix[cellIdx] = Number(business);
      premiumDemandMatrix[cellIdx] = Number(premium);
    } else {
      weeklyDemandMatrix[cellIdx] = INT32_OVERFLOW_SENTINEL;
      leisureDemandMatrix[cellIdx] = INT32_OVERFLOW_SENTINEL;
      businessDemandMatrix[cellIdx] = INT32_OVERFLOW_SENTINEL;
      premiumDemandMatrix[cellIdx] = INT32_OVERFLOW_SENTINEL;
      overflowCells.push({ cellIndex: cellIdx, weekly, leisure, business, premium });
    }
  };

  for (let i = clampedStart; i < clampedEnd; i += 1) {
    const origin = sortedAirports[i];
    if (!origin || origin.populationCatchment <= 0 || origin.incomeIndexBps <= 0) {
      continue;
    }

    for (let j = i + 1; j < A; j += 1) {
      const dest = sortedAirports[j];
      if (!dest || dest.populationCatchment <= 0 || dest.incomeIndexBps <= 0) {
        continue;
      }

      const distIJ = catalog.getPairDistanceByIndex(i, j);
      const distJI = catalog.getPairDistanceByIndex(j, i);

      const weeklyIJ = computeWeeklyOdDemand({
        origin,
        destination: dest,
        distanceMeters: distIJ,
      });

      if (weeklyIJ > 0n) {
        const splitIJ = splitDemandBySegment(weeklyIJ);
        storeCell(i * A + j, weeklyIJ, splitIJ.leisure, splitIJ.business, splitIJ.premium);
        partialTotalWeeklyDemand += weeklyIJ;

        if (distJI === distIJ) {
          storeCell(j * A + i, weeklyIJ, splitIJ.leisure, splitIJ.business, splitIJ.premium);
          partialTotalWeeklyDemand += weeklyIJ;
          continue;
        }
      } else if (distJI === distIJ) {
        continue;
      }

      const weeklyJI = computeWeeklyOdDemand({
        origin: dest,
        destination: origin,
        distanceMeters: distJI,
      });
      if (weeklyJI > 0n) {
        const splitJI = splitDemandBySegment(weeklyJI);
        storeCell(j * A + i, weeklyJI, splitJI.leisure, splitJI.business, splitJI.premium);
        partialTotalWeeklyDemand += weeklyJI;
      }
    }
  }

  return { partialTotalWeeklyDemand, overflowCells };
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
  ): bigint;
}

const MAX_CACHED_DEMAND_TABLES = 16;
const staticDemandTableCache = new Map<string, StaticCatalogOdDemandTable>();

function buildSlotHitCountsForOffsetAndSegment(
  originOffset: number,
  segment: PassengerSegment,
  bookingEpochMinute: SimMinute,
  initialEpochMinute: SimMinute,
): { readonly slotHits: Int32Array; readonly coversAll84Once: boolean; readonly totalHits: number } {
  const bookingWeek = floorDiv(bookingEpochMinute, MINUTES_PER_WEEK);
  const minLocalWeek = bookingWeek - 1;
  const maxLocalWeek = bookingWeek + 1;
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
        const assignedEpoch = computeCohortBookingEpoch(utcAnchorNum, maxDisp, initialEpochMinute);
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
  const overflowByCell = new Map<number, OverflowDemandCell>();
  if (prebuilt.overflowCells) {
    for (const cell of prebuilt.overflowCells) {
      overflowByCell.set(cell.cellIndex, cell);
    }
  }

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

  const computeEpochTotalPotentialDemand = (
    bookingEpochMinute: SimMinute,
    initialEpochMinute: SimMinute,
  ): bigint => {
    const epochKey = `${String(bookingEpochMinute)}:${String(initialEpochMinute)}`;
    const cachedEpochTotal = epochTotalCache.get(epochKey);
    if (cachedEpochTotal !== undefined) {
      return cachedEpochTotal;
    }

    const plansByOffset = new Map<
      number,
      Record<
        PassengerSegment,
        {
          readonly slotHits: Int32Array;
          readonly coversAll84Once: boolean;
          readonly totalHits: number;
          readonly sumMemo: Map<bigint, bigint>;
        }
      >
    >();
    let allBijective = true;

    for (const off of distinctOffsets) {
      const leisurePlan = buildSlotHitCountsForOffsetAndSegment(
        off,
        'leisure',
        bookingEpochMinute,
        initialEpochMinute,
      );
      const businessPlan = buildSlotHitCountsForOffsetAndSegment(
        off,
        'business',
        bookingEpochMinute,
        initialEpochMinute,
      );
      const premiumPlan = buildSlotHitCountsForOffsetAndSegment(
        off,
        'premium',
        bookingEpochMinute,
        initialEpochMinute,
      );
      if (
        !leisurePlan.coversAll84Once ||
        !businessPlan.coversAll84Once ||
        !premiumPlan.coversAll84Once
      ) {
        allBijective = false;
      }
      plansByOffset.set(off, {
        leisure: { ...leisurePlan, sumMemo: new Map() },
        business: { ...businessPlan, sumMemo: new Map() },
        premium: { ...premiumPlan, sumMemo: new Map() },
      });
    }

    if (allBijective) {
      return totalCatalogWeeklyPotentialDemand;
    }

    let total = 0n;
    const evalSegContribution = (
      segPlan: {
        readonly slotHits: Int32Array;
        readonly coversAll84Once: boolean;
        readonly totalHits: number;
        readonly sumMemo: Map<bigint, bigint>;
      },
      segment: PassengerSegment,
      segTotal: bigint,
    ): bigint => {
      if (segTotal <= 0n || segPlan.totalHits === 0) return 0n;
      if (segPlan.coversAll84Once) return segTotal;
      const memoHit = segPlan.sumMemo.get(segTotal);
      if (memoHit !== undefined) return memoHit;

      const anchors = getSegment84AnchorsForValue(segment, segTotal);
      let sum = 0n;
      const hits = segPlan.slotHits;
      for (let s = 0; s < 84; s += 1) {
        const h = hits[s] ?? 0;
        if (h > 0) {
          sum += (anchors[s] ?? 0n) * BigInt(h);
        }
      }
      if (segPlan.sumMemo.size < 16_384) {
        segPlan.sumMemo.set(segTotal, sum);
      }
      return sum;
    };

    for (let i = 0; i < A; i += 1) {
      const offPlan = plansByOffset.get(originOffsets[i] ?? 0);
      if (!offPlan) continue;
      const rowBase = i * A;
      for (let j = 0; j < A; j += 1) {
        if (i === j) continue;
        const wRaw = weeklyDemandMatrix[rowBase + j] ?? 0;
        if (wRaw === 0) continue;

        const lVal = getSegmentDemandByIndex(i, j, 'leisure');
        const bVal = getSegmentDemandByIndex(i, j, 'business');
        const pVal = getSegmentDemandByIndex(i, j, 'premium');

        total +=
          evalSegContribution(offPlan.leisure, 'leisure', lVal) +
          evalSegContribution(offPlan.business, 'business', bVal) +
          evalSegContribution(offPlan.premium, 'premium', pVal);
      }
    }

    if (epochTotalCache.size < 8) {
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
): StaticCatalogOdDemandTable {
  const compositeKey = `${catalog.cacheKey}::${rulesVersion}`;
  const existing = staticDemandTableCache.get(compositeKey);
  if (existing) {
    return existing;
  }

  const A = catalog.airportCount;
  const totalCells = A * A;
  const weeklyDemandMatrix = new Int32Array(totalCells);
  const leisureDemandMatrix = new Int32Array(totalCells);
  const businessDemandMatrix = new Int32Array(totalCells);
  const premiumDemandMatrix = new Int32Array(totalCells);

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
      overflowCells: computed.overflowCells,
    },
    rulesVersion,
  );
}

export function clearStaticCatalogDemandCacheForTesting(): void {
  staticDemandTableCache.clear();
}
