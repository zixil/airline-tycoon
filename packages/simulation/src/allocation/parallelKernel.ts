import {
  COST_SCALE_BIGINT,
  WEIGHT_SCALE_BIGINT,
  WEIGHT_TO_COST_RATIO,
  compareCodepoint,
  divRoundHalfAwayFromZero,
  mulDivRoundHalfAwayFromZero,
  type CostFixed,
} from '@airline-tycoon/shared';
import {
  PACKED_DEMAND_OVERFLOW_SENTINEL,
  SEGMENT_COEFFICIENTS,
  getOrGrowArenaTypedArray,
} from '../demand/index.js';
import { expNegWeightNum, lnScaled12, sigmoidWeightNum } from '../lut/index.js';
import {
  MAX_CANDIDATES_PER_COHORT,
  getConnectionTierRank,
  type CandidateItineraryOffer,
  type EpochItineraryPool,
} from './candidates.js';
import { assertValidNestedLogitParams, type NestedLogitParams } from './nestedLogit.js';

const COST_SCALE_NUM = 1_000_000;
const WEIGHT_SCALE_NUM = 1_000_000_000_000;
const EXP_NEG_MAX_COST_NUM = 32_000_000;
const SIGMOID_MAX_COST_NUM = 32_000_000;
const SAFE_COST_THRESHOLD_BIG = 2_000_000_000_000_000n; // 2 * 10^15 << MAX_SAFE_INTEGER
const CONDITIONAL_WEIGHT_18_SCALE = WEIGHT_SCALE_BIGINT * COST_SCALE_BIGINT; // 10^18
const UINT32_OVERFLOW_SENTINEL = 0xffff_ffff;

const GAMMA_NUM_BY_SEG: readonly [number, number, number] = [
  Number(SEGMENT_COEFFICIENTS.leisure.gammaCost),
  Number(SEGMENT_COEFFICIENTS.business.gammaCost),
  Number(SEGMENT_COEFFICIENTS.premium.gammaCost),
];

const MAX_DISP_BY_SEG: readonly [number, number, number] = [
  SEGMENT_COEFFICIENTS.leisure.maxDisplacementMinutes,
  SEGMENT_COEFFICIENTS.business.maxDisplacementMinutes,
  SEGMENT_COEFFICIENTS.premium.maxDisplacementMinutes,
];

export const ROUND_OUTCOME_EMPTY = 0;
export const ROUND_OUTCOME_ZERO_FLY = 1;
export const ROUND_OUTCOME_ZERO_RETAINED = 2;
export const ROUND_OUTCOME_SINGLE_OFFER = 3;
export const ROUND_OUTCOME_MULTI_SLAB = 4;
export const ROUND_OUTCOME_INVARIANT_ERROR = 5;

export interface SharedEpochPoolBuffers {
  readonly airportCount: number;
  readonly airlineCount: number;
  readonly totalOffers: number;
  readonly totalPhysGroups: number;
  readonly maxOffersPerOd: number;
  readonly sortedOdCells: Uint32Array;
  readonly odOfferOffsets: Uint32Array;
  readonly offerDepartureMinutes: Int32Array;
  readonly offerAirlineDenseIdx: Uint16Array;
  readonly offerTierRank: Uint8Array;
  readonly offerPhysGroupId: Uint32Array;
  readonly offerIdRank: Uint32Array;
  readonly offerTieGroupRank: Uint32Array;
  readonly offerBaseCost0: Float64Array;
  readonly offerBaseCost1: Float64Array;
  readonly offerBaseCost2: Float64Array;
  /** Non-null only if an extreme synthetic test uses base costs exceeding `2 * 10^15`. */
  readonly offerBaseCostBigFallback: BigInt64Array | null;
  readonly offerLegOffsets: Uint32Array;
  readonly offerLegDenseOccs: Int32Array;
}

export interface PackedEpochPoolForCoordinator {
  readonly shared: SharedEpochPoolBuffers;
  readonly offersByGlobalIdx: readonly CandidateItineraryOffer[];
}

export interface SharedEpochCohortView {
  readonly count: number;
  readonly bookingEpochMinuteNum: number;
  readonly originIndices: Uint16Array;
  readonly destIndices: Uint16Array;
  readonly segAndSlots: Uint8Array;
  readonly utcAnchors: Int32Array;
}

export interface SerializedNestedLogitParams {
  readonly lambdaCost: string;
  readonly outsideCostG0: string;
  readonly muFlyCost: string;
  readonly muAirlineCost: string;
}

export interface SharedRoundOutputBuffers {
  readonly outKind: Uint8Array;
  readonly outFNew: Float64Array;
  readonly outDropLo: Uint32Array;
  readonly outSingleOfferIdx: Int32Array;
  readonly outSingleProposed: Uint32Array;
  readonly outSliceIdx: Uint8Array;
  readonly outVarOffset: Uint32Array;
}

export interface RoundSliceEvaluationResult {
  readonly sliceIndex: number;
  readonly varSlab: Int32Array;
  readonly varSlabLength: number;
  readonly overflowDrops: readonly (readonly [number, string])[];
  readonly overflowVarProposed: readonly (readonly [number, string])[];
  readonly invariantErrorCohortIdx: number;
}

/**
 * Pure dependency-inverted multi-worker round executor hook (`ARCHITECTURE.md` §3 & §7).
 * Implementations (`SharedMemoryComputePool` in `apps/server`) partition `[0, activeCount)`
 * across persistent `worker_threads` backed by `SharedArrayBuffer` while `packages/simulation`
 * stays 100% free of `node:worker_threads` imports.
 */
export interface ParallelEpochExecutor {
  readonly workerCount: number;
  readonly useSharedMemory: boolean;
  evaluateRecaptureRound(params: {
    readonly poolShared: SharedEpochPoolBuffers;
    readonly cohortsShared: SharedEpochCohortView;
    readonly round: number;
    readonly activeCount: number;
    readonly activePerm: Uint32Array;
    readonly spilled: Uint32Array;
    readonly spilledOverflowEntries: readonly (readonly [number, string])[];
    readonly fPrevArr: Float64Array;
    readonly roundStartSeats: Int32Array;
    readonly logitParams: SerializedNestedLogitParams;
    readonly maxCandidates: number;
    readonly outputs: SharedRoundOutputBuffers;
  }): readonly RoundSliceEvaluationResult[];
}

function allocUnderlyingBuffer(byteLength: number, useShared: boolean): ArrayBufferLike {
  if (useShared && typeof SharedArrayBuffer !== 'undefined') {
    return new SharedArrayBuffer(byteLength);
  }
  return new ArrayBuffer(byteLength);
}

export function createTypedArrayWithSharedOption<
  T extends
    | Uint8Array
    | Uint16Array
    | Uint32Array
    | Int32Array
    | Float64Array
    | BigInt64Array,
>(
  ctor: {
    readonly BYTES_PER_ELEMENT: number;
    new (buffer: ArrayBufferLike, byteOffset?: number, length?: number): T;
  },
  length: number,
  useShared: boolean,
): T {
  const buf = allocUnderlyingBuffer(length * ctor.BYTES_PER_ELEMENT, useShared);
  return new ctor(buf, 0, length);
}

let lastPackedPoolKey: EpochItineraryPool | null = null;
let lastPackedUseShared = false;
let lastPackedCoordinatorPool: PackedEpochPoolForCoordinator | null = null;

export function clearPackedEpochPoolCache(): void {
  lastPackedPoolKey = null;
  lastPackedCoordinatorPool = null;
}

export function getOrPackEpochPoolBuffers(
  pool: EpochItineraryPool,
  airportCount: number,
  useShared: boolean,
): PackedEpochPoolForCoordinator {
  if (
    lastPackedPoolKey === pool &&
    lastPackedUseShared === useShared &&
    lastPackedCoordinatorPool !== null
  ) {
    return lastPackedCoordinatorPool;
  }

  const byOdCell = pool.byOdCell;
  if (!byOdCell) {
    throw new Error('getOrPackEpochPoolBuffers requires pool.byOdCell');
  }

  const odCellsSorted =
    pool.reachableOdIndices ?? Uint32Array.from([...byOdCell.keys()].sort((a, b) => a - b));
  const odCount = odCellsSorted.length;
  const occStride = Math.max(
    1,
    (pool.poolSeatSlots?.length ?? pool.poolOccurrenceIds?.length ?? 0) + 1,
  );

  let totalOffers = 0;
  let totalLegs = 0;
  let maxOffersPerOd = 0;
  const airlineIdSet = new Set<string>();

  for (let i = 0; i < odCount; i += 1) {
    const cell = odCellsSorted[i] ?? 0;
    const list = byOdCell.get(cell);
    if (!list || list.length === 0) continue;
    if (list.length > maxOffersPerOd) {
      maxOffersPerOd = list.length;
    }
    totalOffers += list.length;
    for (let j = 0; j < list.length; j += 1) {
      const offer = list[j];
      if (!offer) continue;
      airlineIdSet.add(offer.nestOwnerAirlineId);
      totalLegs += offer.legOccDenseIndices?.length ?? offer.legOccurrenceIds.length;
    }
  }

  const sortedAirlines = [...airlineIdSet].sort(compareCodepoint);
  const airlineCount = Math.max(1, sortedAirlines.length);
  const airlineIdxById = new Map<string, number>();
  for (let i = 0; i < sortedAirlines.length; i += 1) {
    const id = sortedAirlines[i];
    if (id !== undefined) airlineIdxById.set(id, i);
  }

  const airlineColonRankByDense = new Uint16Array(airlineCount);
  const airlineDenseOrder = Array.from({ length: sortedAirlines.length }, (_, i) => i);
  airlineDenseOrder.sort((a, b) =>
    compareCodepoint(`${sortedAirlines[a] ?? ''}:`, `${sortedAirlines[b] ?? ''}:`),
  );
  for (let r = 0; r < airlineDenseOrder.length; r += 1) {
    const denseIdx = airlineDenseOrder[r];
    if (denseIdx !== undefined) {
      airlineColonRankByDense[denseIdx] = r;
    }
  }
  const anyAirlineHasColon = sortedAirlines.some((id) => id.includes(':'));

  const sortedOdCells = getOrGrowArenaTypedArray('pool.sortedOdCells', Uint32Array, odCount, useShared);
  const odOfferOffsets = getOrGrowArenaTypedArray('pool.odOfferOffsets', Uint32Array, odCount + 1, useShared);
  const offerDepartureMinutes = getOrGrowArenaTypedArray(
    'pool.offerDepartureMinutes',
    Int32Array,
    totalOffers,
    useShared,
  );
  const offerAirlineDenseIdx = getOrGrowArenaTypedArray(
    'pool.offerAirlineDenseIdx',
    Uint16Array,
    totalOffers,
    useShared,
  );
  const offerTierRank = getOrGrowArenaTypedArray('pool.offerTierRank', Uint8Array, totalOffers, useShared);
  const offerPhysGroupId = getOrGrowArenaTypedArray(
    'pool.offerPhysGroupId',
    Uint32Array,
    totalOffers,
    useShared,
  );
  const offerIdRank = getOrGrowArenaTypedArray('pool.offerIdRank', Uint32Array, totalOffers, useShared);
  const offerTieGroupRank = getOrGrowArenaTypedArray(
    'pool.offerTieGroupRank',
    Uint32Array,
    totalOffers,
    useShared,
  );
  const offerBaseCost0 = getOrGrowArenaTypedArray(
    'pool.offerBaseCost0',
    Float64Array,
    totalOffers,
    useShared,
  );
  const offerBaseCost1 = getOrGrowArenaTypedArray(
    'pool.offerBaseCost1',
    Float64Array,
    totalOffers,
    useShared,
  );
  const offerBaseCost2 = getOrGrowArenaTypedArray(
    'pool.offerBaseCost2',
    Float64Array,
    totalOffers,
    useShared,
  );
  const offerLegOffsets = getOrGrowArenaTypedArray(
    'pool.offerLegOffsets',
    Uint32Array,
    totalOffers + 1,
    useShared,
  );
  const offerLegDenseOccs = getOrGrowArenaTypedArray(
    'pool.offerLegDenseOccs',
    Int32Array,
    totalLegs,
    useShared,
  );

  const offersByGlobalIdx = new Array<CandidateItineraryOffer>(totalOffers);
  let needsBigCostFallback = false;

  let offerCursor = 0;
  let legCursor = 0;
  let maxPhysGroupsInAnyOd = 1;

  const localPhysNumMap = new Map<number, number>();
  const localPhysStrMap = new Map<string, number>();
  const localOrderScratch = new Array<number>(Math.max(1, maxOffersPerOd));

  for (let i = 0; i < odCount; i += 1) {
    const cell = odCellsSorted[i] ?? 0;
    sortedOdCells[i] = cell;
    const cellOfferStart = offerCursor;
    odOfferOffsets[i] = cellOfferStart;

    const list = byOdCell.get(cell);
    if (!list || list.length === 0) continue;

    localPhysNumMap.clear();
    localPhysStrMap.clear();
    let localPhysNext = 0;

    for (let j = 0; j < list.length; j += 1) {
      const offer = list[j];
      if (!offer) continue;

      const idx = offerCursor;
      offerCursor += 1;
      offersByGlobalIdx[idx] = offer;
      offerDepartureMinutes[idx] = Number(offer.departureMinute);
      offerAirlineDenseIdx[idx] = airlineIdxById.get(offer.nestOwnerAirlineId) ?? 0;
      offerTierRank[idx] = offer.tierRank ?? getConnectionTierRank(offer.connectionKinds);

      const denseLegs = offer.legOccDenseIndices;
      let pGroup: number | undefined;
      if (denseLegs && denseLegs.length === 1) {
        const k1 = denseLegs[0] ?? 0;
        pGroup = localPhysNumMap.get(k1);
        if (pGroup === undefined) {
          pGroup = localPhysNext;
          localPhysNext += 1;
          localPhysNumMap.set(k1, pGroup);
        }
      } else if (denseLegs && denseLegs.length === 2 && occStride <= 67_108_864) {
        const k2 = ((denseLegs[0] ?? 0) + 1) * occStride + (denseLegs[1] ?? 0);
        pGroup = localPhysNumMap.get(k2);
        if (pGroup === undefined) {
          pGroup = localPhysNext;
          localPhysNext += 1;
          localPhysNumMap.set(k2, pGroup);
        }
      } else {
        const physKey =
          offer.physLegsKey ??
          (denseLegs ? denseLegs.join(',') : offer.legOccurrenceIds.join('>'));
        pGroup = localPhysStrMap.get(physKey);
        if (pGroup === undefined) {
          pGroup = localPhysNext;
          localPhysNext += 1;
          localPhysStrMap.set(physKey, pGroup);
        }
      }
      offerPhysGroupId[idx] = pGroup;

      const bc0: CostFixed = offer.baseCostBySegment?.[0] ?? (0n as CostFixed);
      const bc1: CostFixed = offer.baseCostBySegment?.[1] ?? (0n as CostFixed);
      const bc2: CostFixed = offer.baseCostBySegment?.[2] ?? (0n as CostFixed);
      if (
        bc0 > SAFE_COST_THRESHOLD_BIG ||
        bc0 < -SAFE_COST_THRESHOLD_BIG ||
        bc1 > SAFE_COST_THRESHOLD_BIG ||
        bc1 < -SAFE_COST_THRESHOLD_BIG ||
        bc2 > SAFE_COST_THRESHOLD_BIG ||
        bc2 < -SAFE_COST_THRESHOLD_BIG
      ) {
        needsBigCostFallback = true;
      }
      offerBaseCost0[idx] = Number(bc0);
      offerBaseCost1[idx] = Number(bc1);
      offerBaseCost2[idx] = Number(bc2);

      offerLegOffsets[idx] = legCursor;
      const dLegs = denseLegs ?? [];
      for (let l = 0; l < dLegs.length; l += 1) {
        offerLegDenseOccs[legCursor] = dLegs[l] ?? 0;
        legCursor += 1;
      }
    }

    if (localPhysNext > maxPhysGroupsInAnyOd) {
      maxPhysGroupsInAnyOd = localPhysNext;
    }

    const cellLen = offerCursor - cellOfferStart;
    if (cellLen === 1) {
      offerIdRank[cellOfferStart] = 0;
      offerTieGroupRank[cellOfferStart] = 0;
    } else if (cellLen > 1) {
      const localSlice = localOrderScratch.slice(0, cellLen);
      for (let k = 0; k < cellLen; k += 1) {
        localSlice[k] = cellOfferStart + k;
      }
      localSlice.sort((a, b) =>
        compareCodepoint(offersByGlobalIdx[a]?.id ?? '', offersByGlobalIdx[b]?.id ?? ''),
      );
      for (let rank = 0; rank < cellLen; rank += 1) {
        const gIdx = localSlice[rank];
        if (gIdx !== undefined) {
          offerIdRank[gIdx] = rank;
        }
      }

      if (!anyAirlineHasColon) {
        localSlice.sort((a, b) => {
          const colA = airlineColonRankByDense[offerAirlineDenseIdx[a] ?? 0] ?? 0;
          const colB = airlineColonRankByDense[offerAirlineDenseIdx[b] ?? 0] ?? 0;
          if (colA !== colB) return colA - colB;
          return (offerIdRank[a] ?? 0) - (offerIdRank[b] ?? 0);
        });
      } else {
        localSlice.sort((a, b) => {
          const oa = offersByGlobalIdx[a];
          const ob = offersByGlobalIdx[b];
          return compareCodepoint(
            `tg:${oa?.nestOwnerAirlineId ?? ''}:${oa?.id ?? ''}`,
            `tg:${ob?.nestOwnerAirlineId ?? ''}:${ob?.id ?? ''}`,
          );
        });
      }
      for (let rank = 0; rank < cellLen; rank += 1) {
        const gIdx = localSlice[rank];
        if (gIdx !== undefined) {
          offerTieGroupRank[gIdx] = rank;
        }
      }
    }
  }
  odOfferOffsets[odCount] = offerCursor;
  offerLegOffsets[offerCursor] = legCursor;

  let offerBaseCostBigFallback: BigInt64Array | null = null;
  if (needsBigCostFallback) {
    offerBaseCostBigFallback = getOrGrowArenaTypedArray(
      'pool.offerBaseCostBigFallback',
      BigInt64Array,
      totalOffers * 3,
      useShared,
    );
    for (let idx = 0; idx < totalOffers; idx += 1) {
      const offer = offersByGlobalIdx[idx];
      if (!offer) continue;
      offerBaseCostBigFallback[idx * 3] = offer.baseCostBySegment?.[0] ?? 0n;
      offerBaseCostBigFallback[idx * 3 + 1] = offer.baseCostBySegment?.[1] ?? 0n;
      offerBaseCostBigFallback[idx * 3 + 2] = offer.baseCostBySegment?.[2] ?? 0n;
    }
  }

  const packed: PackedEpochPoolForCoordinator = {
    shared: {
      airportCount,
      airlineCount,
      totalOffers,
      totalPhysGroups: Math.max(1, maxPhysGroupsInAnyOd),
      maxOffersPerOd: Math.max(1, maxOffersPerOd),
      sortedOdCells,
      odOfferOffsets,
      offerDepartureMinutes,
      offerAirlineDenseIdx,
      offerTierRank,
      offerPhysGroupId,
      offerIdRank,
      offerTieGroupRank,
      offerBaseCost0,
      offerBaseCost1,
      offerBaseCost2,
      offerBaseCostBigFallback,
      offerLegOffsets,
      offerLegDenseOccs,
    },
    offersByGlobalIdx,
  };

  lastPackedPoolKey = pool;
  lastPackedUseShared = useShared;
  lastPackedCoordinatorPool = packed;
  return packed;
}

export function serializeNestedLogitParams(params: NestedLogitParams): SerializedNestedLogitParams {
  assertValidNestedLogitParams(params);
  return {
    lambdaCost: params.lambdaCost.toString(10),
    outsideCostG0: params.outsideCostG0.toString(10),
    muFlyCost: params.muFlyCost.toString(10),
    muAirlineCost: params.muAirlineCost.toString(10),
  };
}

/**
 * Reusable zero-GC scratch workspace per worker thread for `evaluateRecaptureRoundSlice`.
 */
export class RecaptureSliceScratchWorkspace {
  private physStamp: Int32Array;
  private physSlot: Int32Array;
  private currentPhysStamp = 1;

  private candOfferIdx: Int32Array;
  private candCostNum: Float64Array;
  private candOrder: Int32Array;

  private airlineStamp: Int32Array;
  private airlineNestIdx: Int32Array;
  private currentAirlineStamp = 1;

  // Up to MAX_K (<= 64) candidates / nests / tie-groups
  private readonly nestAirlines = new Int32Array(64);
  private readonly nestHeadSlot = new Int32Array(64);
  private readonly nestTailSlot = new Int32Array(64);
  private readonly memberNextSlot = new Int32Array(64);
  private readonly nestOrder = new Int32Array(64);

  private readonly nestMinCostNum = new Float64Array(64);
  private readonly nestInclusiveCaNum = new Float64Array(64);
  private readonly nestSumUNum = new Float64Array(64);
  private readonly nestGroupStart = new Int32Array(64);
  private readonly nestGroupEnd = new Int32Array(64);
  private readonly nestVaNum = new Float64Array(64);

  private readonly groupHeadCandSlot = new Int32Array(64);
  private readonly groupMemberCount = new Int32Array(64);
  private readonly groupMemberStart = new Int32Array(64);
  private readonly groupFlatOfferIdx = new Int32Array(64);
  private readonly groupWeightUNum = new Float64Array(64);
  private readonly groupTieRank = new Uint32Array(64);
  private readonly groupCondWeight18 = new BigInt64Array(64);
  private readonly groupBase = new BigInt64Array(64);
  private readonly groupRem = new BigInt64Array(64);
  private readonly groupSortOrder = new Int32Array(64);

  public varSlab: Int32Array;

  public constructor(initialPhysGroups = 4096, initialMaxOffers = 64, initialAirlineCount = 16) {
    this.physStamp = new Int32Array(Math.max(64, initialPhysGroups));
    this.physSlot = new Int32Array(Math.max(64, initialPhysGroups));
    const cap = Math.max(64, initialMaxOffers);
    this.candOfferIdx = new Int32Array(cap);
    this.candCostNum = new Float64Array(cap);
    this.candOrder = new Int32Array(cap);
    this.airlineStamp = new Int32Array(Math.max(16, initialAirlineCount));
    this.airlineNestIdx = new Int32Array(Math.max(16, initialAirlineCount));
    this.varSlab = new Int32Array(131_072);
  }

  public ensureCapacity(totalPhysGroups: number, maxOffersPerOd: number, airlineCount: number): void {
    if (this.physStamp.length < totalPhysGroups) {
      const nextLen = Math.max(totalPhysGroups, this.physStamp.length * 2);
      this.physStamp = new Int32Array(nextLen);
      this.physSlot = new Int32Array(nextLen);
      this.currentPhysStamp = 1;
    }
    if (this.candOfferIdx.length < maxOffersPerOd) {
      const nextCap = Math.max(maxOffersPerOd, this.candOfferIdx.length * 2);
      this.candOfferIdx = new Int32Array(nextCap);
      this.candCostNum = new Float64Array(nextCap);
      this.candOrder = new Int32Array(nextCap);
    }
    if (this.airlineStamp.length < airlineCount) {
      const nextAir = Math.max(airlineCount, this.airlineStamp.length * 2);
      this.airlineStamp = new Int32Array(nextAir);
      this.airlineNestIdx = new Int32Array(nextAir);
      this.currentAirlineStamp = 1;
    }
  }

  public nextPhysStampToken(): number {
    this.currentPhysStamp += 1;
    if (this.currentPhysStamp >= 0x7fff_fffe) {
      this.physStamp.fill(0);
      this.currentPhysStamp = 1;
    }
    return this.currentPhysStamp;
  }

  public nextAirlineStampToken(): number {
    this.currentAirlineStamp += 1;
    if (this.currentAirlineStamp >= 0x7fff_fffe) {
      this.airlineStamp.fill(0);
      this.currentAirlineStamp = 1;
    }
    return this.currentAirlineStamp;
  }

  public ensureVarSlabSpace(requiredEnd: number): void {
    if (requiredEnd <= this.varSlab.length) {
      return;
    }
    let nextLen = this.varSlab.length * 2;
    while (nextLen < requiredEnd) {
      nextLen *= 2;
    }
    const grown = new Int32Array(nextLen);
    grown.set(this.varSlab);
    this.varSlab = grown;
  }

  public getBuffers() {
    return {
      physStamp: this.physStamp,
      physSlot: this.physSlot,
      candOfferIdx: this.candOfferIdx,
      candCostNum: this.candCostNum,
      candOrder: this.candOrder,
      airlineStamp: this.airlineStamp,
      airlineNestIdx: this.airlineNestIdx,
      nestAirlines: this.nestAirlines,
      nestHeadSlot: this.nestHeadSlot,
      nestTailSlot: this.nestTailSlot,
      memberNextSlot: this.memberNextSlot,
      nestOrder: this.nestOrder,
      nestMinCostNum: this.nestMinCostNum,
      nestInclusiveCaNum: this.nestInclusiveCaNum,
      nestSumUNum: this.nestSumUNum,
      nestGroupStart: this.nestGroupStart,
      nestGroupEnd: this.nestGroupEnd,
      nestVaNum: this.nestVaNum,
      groupHeadCandSlot: this.groupHeadCandSlot,
      groupMemberCount: this.groupMemberCount,
      groupMemberStart: this.groupMemberStart,
      groupFlatOfferIdx: this.groupFlatOfferIdx,
      groupWeightUNum: this.groupWeightUNum,
      groupTieRank: this.groupTieRank,
      groupCondWeight18: this.groupCondWeight18,
      groupBase: this.groupBase,
      groupRem: this.groupRem,
      groupSortOrder: this.groupSortOrder,
    };
  }
}

function binarySearchUint32(arr: Uint32Array, target: number): number {
  let lo = 0;
  let hi = arr.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const val = arr[mid] ?? 0;
    if (val === target) {
      return mid;
    }
    if (val < target) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return -1;
}

function lowerBoundInt32Range(
  arr: Int32Array,
  rangeStart: number,
  rangeEnd: number,
  target: number,
): number {
  let lo = rangeStart;
  let hi = rangeEnd;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((arr[mid] ?? 0) < target) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/**
 * Exact `mulDivRoundHalfAwayFromZero(a, b, den)` for `a >= 0, b >= 0, den > 0`,
 * clamped to `clampMax` when saturated (avoiding BigInt on 99.9999% of inputs).
 */
function mulDivNonNegClampedNum(
  aNum: number,
  aBig: bigint,
  bNum: number,
  denNum: number,
  denBig: bigint,
  clampMax: number,
): number {
  if (aNum === 0 || bNum === 0) {
    return 0;
  }
  const prod = aNum * bNum;
  if (prod <= Number.MAX_SAFE_INTEGER) {
    if (prod >= clampMax * denNum) {
      return clampMax;
    }
    const q = Math.floor(prod / denNum);
    const rem = prod - q * denNum;
    const rounded = rem >= denNum - rem ? q + 1 : q;
    return rounded > clampMax ? clampMax : rounded;
  }
  const resBig = mulDivRoundHalfAwayFromZero(aBig, BigInt(Math.trunc(bNum)), denBig);
  return resBig >= BigInt(clampMax) ? clampMax : Number(resBig);
}

/**
 * Exact signed `mulDivRoundHalfAwayFromZero(a, b, den)` for `a > 0, den > 0`,
 * clamped to `[-clampAbs, +clampAbs]`.
 */
function mulDivSignedClampedNum(
  aNum: number,
  aBig: bigint,
  bSignedNum: number,
  denNum: number,
  denBig: bigint,
  clampAbs: number,
): number {
  if (bSignedNum === 0) {
    return 0;
  }
  const neg = bSignedNum < 0;
  const absB = neg ? -bSignedNum : bSignedNum;
  const mag = mulDivNonNegClampedNum(aNum, aBig, absB, denNum, denBig, clampAbs);
  return neg ? -mag : mag;
}

/**
 * Exact 2-bucket `allocateLargestRemainder(total, [{ id: '0_*', weight: w0 }, { id: '1_*', weight: 10^12 - w0 }])`
 * returning `[allocated0, total - allocated0]` with zero heap allocations when `total <= 9,007`.
 */
function splitTwoWayWeight12Num(totalNum: number, w0Num: number): number {
  if (w0Num <= 0 || totalNum <= 0) return 0;
  if (w0Num >= WEIGHT_SCALE_NUM) return totalNum;
  if (totalNum <= 9_007) {
    // totalNum * 10^12 <= 9_007 * 10^12 < Number.MAX_SAFE_INTEGER
    const prod = totalNum * w0Num;
    const base = Math.floor(prod / WEIGHT_SCALE_NUM);
    const rem = prod - base * WEIGHT_SCALE_NUM;
    return rem >= 500_000_000_000 ? base + 1 : base;
  }
  const prodBig = BigInt(totalNum) * BigInt(w0Num);
  const baseBig = prodBig / WEIGHT_SCALE_BIGINT;
  const remBig = prodBig % WEIGHT_SCALE_BIGINT;
  return Number(remBig >= 500_000_000_000n ? baseBig + 1n : baseBig);
}

function splitTwoWayWeight12Big(totalBig: bigint, w0Num: number): bigint {
  if (w0Num <= 0 || totalBig <= 0n) return 0n;
  if (w0Num >= WEIGHT_SCALE_NUM) return totalBig;
  const prodBig = totalBig * BigInt(w0Num);
  const baseBig = prodBig / WEIGHT_SCALE_BIGINT;
  const remBig = prodBig % WEIGHT_SCALE_BIGINT;
  return remBig >= 500_000_000_000n ? baseBig + 1n : baseBig;
}

/**
 * Evaluates Nested Logit + conditional retention + tie-group seat proposals for active cohorts
 * `pos in [pStart, pEnd)` against immutable `roundStartSeats` (`0` heap churn, `SharedArrayBuffer` safe).
 */
export function evaluateRecaptureRoundSlice(params: {
  readonly sliceIndex: number;
  readonly pStart: number;
  readonly pEnd: number;
  readonly poolShared: SharedEpochPoolBuffers;
  readonly cohortsShared: SharedEpochCohortView;
  readonly round: number;
  readonly activePerm: Uint32Array;
  readonly spilled: Uint32Array;
  readonly spilledOverflowMap: ReadonlyMap<number, bigint>;
  readonly fPrevArr: Float64Array;
  readonly roundStartSeats: Int32Array;
  readonly logitParams: SerializedNestedLogitParams;
  readonly maxCandidates: number;
  readonly outputs: SharedRoundOutputBuffers;
  readonly scratch: RecaptureSliceScratchWorkspace;
}): RoundSliceEvaluationResult {
  const {
    sliceIndex,
    pStart,
    pEnd,
    poolShared,
    cohortsShared,
    round,
    activePerm,
    spilled,
    spilledOverflowMap,
    fPrevArr,
    roundStartSeats,
    logitParams,
    outputs,
    scratch,
  } = params;

  const maxK = Math.min(64, Math.max(1, params.maxCandidates || MAX_CANDIDATES_PER_COHORT));
  const lambdaBig = BigInt(logitParams.lambdaCost);
  const g0Big = BigInt(logitParams.outsideCostG0);
  const muFlyBig = BigInt(logitParams.muFlyCost);
  const muAirlineBig = BigInt(logitParams.muAirlineCost);
  const lambdaNum = Number(lambdaBig);
  const g0Num = Number(g0Big);
  const muFlyNum = Number(muFlyBig);
  const muAirlineNum = Number(muAirlineBig);
  const lambdaTimesRatioBig = lambdaBig * WEIGHT_TO_COST_RATIO;

  const A = poolShared.airportCount;
  const sortedOdCells = poolShared.sortedOdCells;
  const odOfferOffsets = poolShared.odOfferOffsets;
  const offerDepMins = poolShared.offerDepartureMinutes;
  const offerAirlineIdx = poolShared.offerAirlineDenseIdx;
  const offerTierRank = poolShared.offerTierRank;
  const offerPhysGroupId = poolShared.offerPhysGroupId;
  const offerIdRank = poolShared.offerIdRank;
  const offerTieGroupRank = poolShared.offerTieGroupRank;
  const offerBase0 = poolShared.offerBaseCost0;
  const offerBase1 = poolShared.offerBaseCost1;
  const offerBase2 = poolShared.offerBaseCost2;
  const offerBaseBig = poolShared.offerBaseCostBigFallback;
  const offerLegOffsets = poolShared.offerLegOffsets;
  const offerLegDenseOccs = poolShared.offerLegDenseOccs;

  const bookingEpochMinuteNum = cohortsShared.bookingEpochMinuteNum;
  const originIndices = cohortsShared.originIndices;
  const destIndices = cohortsShared.destIndices;
  const segAndSlots = cohortsShared.segAndSlots;
  const utcAnchors = cohortsShared.utcAnchors;

  const {
    outKind,
    outFNew,
    outDropLo,
    outSingleOfferIdx,
    outSingleProposed,
    outSliceIdx,
    outVarOffset,
  } = outputs;

  scratch.ensureCapacity(
    poolShared.totalPhysGroups,
    poolShared.maxOffersPerOd,
    poolShared.airlineCount,
  );
  const ws = scratch.getBuffers();

  let varCursor = 0;
  const overflowDrops: [number, string][] = [];
  const overflowVarProposed: [number, string][] = [];
  let invariantErrorCohortIdx = -1;

  let cachedOdCell = -1;
  let cachedOdRank = -1;

  for (let pos = pStart; pos < pEnd; pos += 1) {
    const cIdx = activePerm[pos] ?? 0;
    const prevFNum = round === 1 ? WEIGHT_SCALE_NUM : (fPrevArr[pos] ?? 0);
    const rawSpill = spilled[cIdx] ?? 0;
    if (rawSpill === 0) {
      outKind[pos] = ROUND_OUTCOME_ZERO_RETAINED;
      outFNew[pos] = prevFNum;
      outDropLo[pos] = 0;
      continue;
    }

    const isOverflowDemand = rawSpill === PACKED_DEMAND_OVERFLOW_SENTINEL;
    const activeDemandBig = isOverflowDemand ? (spilledOverflowMap.get(cIdx) ?? 0n) : 0n;
    if (isOverflowDemand && activeDemandBig <= 0n) {
      outKind[pos] = ROUND_OUTCOME_ZERO_RETAINED;
      outFNew[pos] = prevFNum;
      outDropLo[pos] = 0;
      continue;
    }

    if (round > 1 && prevFNum === 0) {
      outKind[pos] = ROUND_OUTCOME_INVARIANT_ERROR;
      invariantErrorCohortIdx = cIdx;
      break;
    }

    const oIdx = originIndices[cIdx] ?? 0;
    const dIdx = destIndices[cIdx] ?? 0;
    const odCell = oIdx * A + dIdx;
    let odRank: number;
    if (odCell === cachedOdCell) {
      odRank = cachedOdRank;
    } else {
      odRank = binarySearchUint32(sortedOdCells, odCell);
      cachedOdCell = odCell;
      cachedOdRank = odRank;
    }

    if (odRank < 0) {
      outKind[pos] = ROUND_OUTCOME_EMPTY;
      outFNew[pos] = 0;
      if (isOverflowDemand) {
        outDropLo[pos] = UINT32_OVERFLOW_SENTINEL;
        overflowDrops.push([pos, activeDemandBig.toString(10)]);
      } else {
        outDropLo[pos] = rawSpill;
      }
      continue;
    }

    const offerRangeStart = odOfferOffsets[odRank] ?? 0;
    const offerRangeEnd = odOfferOffsets[odRank + 1] ?? 0;
    const segSlot = segAndSlots[cIdx] ?? 0;
    const segCode: 0 | 1 | 2 = segSlot < 84 ? 0 : segSlot < 168 ? 1 : 2;
    const anchorMinNum = utcAnchors[cIdx] ?? 0;
    const maxDisp = MAX_DISP_BY_SEG[segCode];
    const rawMinDep = anchorMinNum - maxDisp;
    const minDepNum = rawMinDep > bookingEpochMinuteNum ? rawMinDep : bookingEpochMinuteNum;
    const maxDepNum = anchorMinNum + maxDisp;

    const startOfferIdx = lowerBoundInt32Range(
      offerDepMins,
      offerRangeStart,
      offerRangeEnd,
      minDepNum,
    );
    if (
      startOfferIdx >= offerRangeEnd ||
      (offerDepMins[startOfferIdx] ?? maxDepNum + 1) > maxDepNum
    ) {
      outKind[pos] = ROUND_OUTCOME_EMPTY;
      outFNew[pos] = 0;
      if (isOverflowDemand) {
        outDropLo[pos] = UINT32_OVERFLOW_SENTINEL;
        overflowDrops.push([pos, activeDemandBig.toString(10)]);
      } else {
        outDropLo[pos] = rawSpill;
      }
      continue;
    }

    const gammaNum = GAMMA_NUM_BY_SEG[segCode];
    const baseArr = segCode === 0 ? offerBase0 : segCode === 1 ? offerBase1 : offerBase2;

    const physToken = scratch.nextPhysStampToken();
    let candCount = 0;

    for (let oGlobal = startOfferIdx; oGlobal < offerRangeEnd; oGlobal += 1) {
      const depNum = offerDepMins[oGlobal] ?? 0;
      if (depNum > maxDepNum) {
        break;
      }

      const legStart = offerLegOffsets[oGlobal] ?? 0;
      const legEnd = offerLegOffsets[oGlobal + 1] ?? 0;
      let hasCap = legEnd > legStart;
      for (let l = legStart; l < legEnd; l += 1) {
        if ((roundStartSeats[offerLegDenseOccs[l] ?? 0] ?? 0) <= 0) {
          hasCap = false;
          break;
        }
      }
      if (!hasCap) {
        continue;
      }

      const dispMinutes = depNum >= anchorMinNum ? depNum - anchorMinNum : anchorMinNum - depNum;
      const dispProd = gammaNum * dispMinutes;
      const dispQ = Math.floor(dispProd / 240);
      const dispTermNum = dispProd - dispQ * 240 >= 120 ? dispQ + 1 : dispQ;

      const costNum =
        offerBaseBig === null
          ? (baseArr[oGlobal] ?? 0) + dispTermNum
          : Number((offerBaseBig[oGlobal * 3 + segCode] ?? 0n) + BigInt(dispTermNum));

      const pGroup = offerPhysGroupId[oGlobal] ?? 0;
      if (ws.physStamp[pGroup] !== physToken) {
        ws.physStamp[pGroup] = physToken;
        ws.physSlot[pGroup] = candCount;
        ws.candOfferIdx[candCount] = oGlobal;
        ws.candCostNum[candCount] = costNum;
        candCount += 1;
      } else {
        const slot = ws.physSlot[pGroup] ?? 0;
        const prevCost = ws.candCostNum[slot] ?? 0;
        let replace: boolean;
        if (costNum !== prevCost) {
          replace = costNum < prevCost;
        } else {
          const prevOffer = ws.candOfferIdx[slot] ?? 0;
          const rankNew = offerTierRank[oGlobal] ?? 0;
          const rankOld = offerTierRank[prevOffer] ?? 0;
          if (rankNew !== rankOld) {
            replace = rankNew < rankOld;
          } else {
            replace = (offerIdRank[oGlobal] ?? 0) < (offerIdRank[prevOffer] ?? 0);
          }
        }
        if (replace) {
          ws.candOfferIdx[slot] = oGlobal;
          ws.candCostNum[slot] = costNum;
        }
      }
    }

    if (candCount === 0) {
      outKind[pos] = ROUND_OUTCOME_EMPTY;
      outFNew[pos] = 0;
      if (isOverflowDemand) {
        outDropLo[pos] = UINT32_OVERFLOW_SENTINEL;
        overflowDrops.push([pos, activeDemandBig.toString(10)]);
      } else {
        outDropLo[pos] = rawSpill;
      }
      continue;
    }

    // Fast path for single open candidate (`candCount === 1`, the majority of regional/spoke OD cohorts!):
    // C_a = cost, C = cost, F = sigmoid(lambda * (G0 - cost)), 1 tie-group with 1 member!
    if (candCount === 1) {
      const singleOffer = ws.candOfferIdx[0] ?? 0;
      const singleCost = ws.candCostNum[0] ?? 0;
      const logitArg = mulDivSignedClampedNum(
        lambdaNum,
        lambdaBig,
        g0Num - singleCost,
        COST_SCALE_NUM,
        COST_SCALE_BIGINT,
        SIGMOID_MAX_COST_NUM,
      );
      const fNewNum = sigmoidWeightNum(logitArg);
      if (fNewNum === 0) {
        outKind[pos] = ROUND_OUTCOME_ZERO_FLY;
        outFNew[pos] = 0;
        if (isOverflowDemand) {
          outDropLo[pos] = UINT32_OVERFLOW_SENTINEL;
          overflowDrops.push([pos, activeDemandBig.toString(10)]);
        } else {
          outDropLo[pos] = rawSpill;
        }
        continue;
      }

      let weight12Num = fNewNum;
      if (round > 1) {
        const retBig = divRoundHalfAwayFromZero(
          BigInt(fNewNum) * WEIGHT_SCALE_BIGINT,
          BigInt(Math.trunc(prevFNum)),
        );
        weight12Num = retBig < WEIGHT_SCALE_BIGINT ? Number(retBig) : WEIGHT_SCALE_NUM;
      }

      if (!isOverflowDemand) {
        const retainedNum = splitTwoWayWeight12Num(rawSpill, weight12Num);
        const dropNum = rawSpill - retainedNum;
        outFNew[pos] = fNewNum;
        outDropLo[pos] = dropNum;
        if (retainedNum <= 0) {
          outKind[pos] = ROUND_OUTCOME_ZERO_RETAINED;
        } else {
          outKind[pos] = ROUND_OUTCOME_SINGLE_OFFER;
          outSingleOfferIdx[pos] = singleOffer;
          outSingleProposed[pos] = retainedNum;
        }
        continue;
      }
    }

    // Sort `0..candCount-1` by `(candCostNum, offerIdRank)` to extract top `maxK` candidates.
    for (let i = 0; i < candCount; i += 1) {
      ws.candOrder[i] = i;
    }
    if (candCount <= 32) {
      for (let i = 1; i < candCount; i += 1) {
        const keySlot = ws.candOrder[i] ?? 0;
        const keyCost = ws.candCostNum[keySlot] ?? 0;
        const keyRank = offerIdRank[ws.candOfferIdx[keySlot] ?? 0] ?? 0;
        let j = i - 1;
        while (j >= 0) {
          const curSlot = ws.candOrder[j] ?? 0;
          const curCost = ws.candCostNum[curSlot] ?? 0;
          if (curCost < keyCost) break;
          if (curCost === keyCost && (offerIdRank[ws.candOfferIdx[curSlot] ?? 0] ?? 0) < keyRank) {
            break;
          }
          ws.candOrder[j + 1] = curSlot;
          j -= 1;
        }
        ws.candOrder[j + 1] = keySlot;
      }
    } else {
      const sub = ws.candOrder.subarray(0, candCount);
      sub.sort((a, b) => {
        const ca = ws.candCostNum[a] ?? 0;
        const cb = ws.candCostNum[b] ?? 0;
        if (ca !== cb) return ca - cb;
        return (offerIdRank[ws.candOfferIdx[a] ?? 0] ?? 0) - (offerIdRank[ws.candOfferIdx[b] ?? 0] ?? 0);
      });
    }

    const topCount = candCount > maxK ? maxK : candCount;

    // Group `0..topCount-1` into airline nests while preserving sorted `(cost, offerIdRank)` order.
    const airToken = scratch.nextAirlineStampToken();
    let numNests = 0;
    for (let t = 0; t < topCount; t += 1) {
      const cSlot = ws.candOrder[t] ?? 0;
      const oGlobal = ws.candOfferIdx[cSlot] ?? 0;
      const airDense = offerAirlineIdx[oGlobal] ?? 0;
      ws.memberNextSlot[t] = -1;

      if (ws.airlineStamp[airDense] !== airToken) {
        const nIdx = numNests;
        numNests += 1;
        ws.airlineStamp[airDense] = airToken;
        ws.airlineNestIdx[airDense] = nIdx;
        ws.nestAirlines[nIdx] = airDense;
        ws.nestHeadSlot[nIdx] = t;
        ws.nestTailSlot[nIdx] = t;
      } else {
        const nIdx = ws.airlineNestIdx[airDense] ?? 0;
        const prevTail = ws.nestTailSlot[nIdx] ?? 0;
        ws.memberNextSlot[prevTail] = t;
        ws.nestTailSlot[nIdx] = t;
      }
    }

    // Order airline nests in ascending `airlineDenseIdx` (`compareCodepoint(airlineId)`).
    for (let n = 0; n < numNests; n += 1) {
      ws.nestOrder[n] = n;
    }
    for (let i = 1; i < numNests; i += 1) {
      const keyN = ws.nestOrder[i] ?? 0;
      const keyAir = ws.nestAirlines[keyN] ?? 0;
      let j = i - 1;
      while (j >= 0 && (ws.nestAirlines[ws.nestOrder[j] ?? 0] ?? 0) > keyAir) {
        ws.nestOrder[j + 1] = ws.nestOrder[j] ?? 0;
        j -= 1;
      }
      ws.nestOrder[j + 1] = keyN;
    }

    let totalGroups = 0;
    let flatMemberCursor = 0;
    let minCaNum = Number.POSITIVE_INFINITY;

    for (let ord = 0; ord < numNests; ord += 1) {
      const rawN = ws.nestOrder[ord] ?? 0;
      let curT = ws.nestHeadSlot[rawN] ?? -1;
      const firstCandSlot = ws.candOrder[curT] ?? 0;
      const minCost = ws.candCostNum[firstCandSlot] ?? 0;
      ws.nestMinCostNum[ord] = minCost;
      ws.nestGroupStart[ord] = totalGroups;

      let sumUNum = 0;
      while (curT !== -1) {
        const headCandSlot = ws.candOrder[curT] ?? 0;
        const headOffer = ws.candOfferIdx[headCandSlot] ?? 0;
        const cost = ws.candCostNum[headCandSlot] ?? 0;

        const gIdx = totalGroups;
        totalGroups += 1;
        ws.groupHeadCandSlot[gIdx] = headCandSlot;
        ws.groupTieRank[gIdx] = offerTieGroupRank[headOffer] ?? 0;
        ws.groupMemberStart[gIdx] = flatMemberCursor;
        ws.groupFlatOfferIdx[flatMemberCursor] = headOffer;
        flatMemberCursor += 1;
        let tiedCount = 1;

        let nextT = ws.memberNextSlot[curT] ?? -1;
        while (nextT !== -1) {
          const nextCandSlot = ws.candOrder[nextT] ?? 0;
          if ((ws.candCostNum[nextCandSlot] ?? 0) !== cost) {
            break;
          }
          ws.groupFlatOfferIdx[flatMemberCursor] = ws.candOfferIdx[nextCandSlot] ?? 0;
          flatMemberCursor += 1;
          tiedCount += 1;
          nextT = ws.memberNextSlot[nextT] ?? -1;
        }
        ws.groupMemberCount[gIdx] = tiedCount;

        const deltaCost = cost - minCost;
        const argCost = mulDivNonNegClampedNum(
          lambdaNum,
          lambdaBig,
          deltaCost,
          muAirlineNum,
          muAirlineBig,
          EXP_NEG_MAX_COST_NUM,
        );
        const singleU = expNegWeightNum(argCost);
        const groupU = singleU * tiedCount;
        ws.groupWeightUNum[gIdx] = groupU;
        sumUNum += groupU;

        curT = nextT;
      }

      ws.nestGroupEnd[ord] = totalGroups;
      ws.nestSumUNum[ord] = sumUNum;

      let caNum = minCost;
      if (sumUNum !== WEIGHT_SCALE_NUM) {
        const lnSumU12 = lnScaled12(BigInt(sumUNum), WEIGHT_SCALE_BIGINT);
        const caAdjust = Number(
          mulDivRoundHalfAwayFromZero(muAirlineBig * lnSumU12, 1n, lambdaTimesRatioBig),
        );
        caNum = minCost - caAdjust;
      }
      ws.nestInclusiveCaNum[ord] = caNum;
      if (caNum < minCaNum) {
        minCaNum = caNum;
      }
    }

    let sumVNum = 0;
    for (let ord = 0; ord < numNests; ord += 1) {
      const deltaNest = (ws.nestInclusiveCaNum[ord] ?? 0) - minCaNum;
      const argNest = mulDivNonNegClampedNum(
        lambdaNum,
        lambdaBig,
        deltaNest,
        muFlyNum,
        muFlyBig,
        EXP_NEG_MAX_COST_NUM,
      );
      const va = expNegWeightNum(argNest);
      ws.nestVaNum[ord] = va;
      sumVNum += va;
    }

    let inclusiveFlyCostC = minCaNum;
    if (sumVNum !== WEIGHT_SCALE_NUM) {
      const lnSumV12 = lnScaled12(BigInt(sumVNum), WEIGHT_SCALE_BIGINT);
      const flyAdjust = Number(
        mulDivRoundHalfAwayFromZero(muFlyBig * lnSumV12, 1n, lambdaTimesRatioBig),
      );
      inclusiveFlyCostC = minCaNum - flyAdjust;
    }

    const logitArgCost = mulDivSignedClampedNum(
      lambdaNum,
      lambdaBig,
      g0Num - inclusiveFlyCostC,
      COST_SCALE_NUM,
      COST_SCALE_BIGINT,
      SIGMOID_MAX_COST_NUM,
    );
    const fNewNum = sigmoidWeightNum(logitArgCost);
    if (fNewNum === 0) {
      outKind[pos] = ROUND_OUTCOME_ZERO_FLY;
      outFNew[pos] = 0;
      if (isOverflowDemand) {
        outDropLo[pos] = UINT32_OVERFLOW_SENTINEL;
        overflowDrops.push([pos, activeDemandBig.toString(10)]);
      } else {
        outDropLo[pos] = rawSpill;
      }
      continue;
    }

    let weight12Num = fNewNum;
    if (round > 1) {
      const retBig = divRoundHalfAwayFromZero(
        BigInt(fNewNum) * WEIGHT_SCALE_BIGINT,
        BigInt(Math.trunc(prevFNum)),
      );
      weight12Num = retBig < WEIGHT_SCALE_BIGINT ? Number(retBig) : WEIGHT_SCALE_NUM;
    }

    let retainedBig: bigint;
    if (!isOverflowDemand) {
      const retainedNum = splitTwoWayWeight12Num(rawSpill, weight12Num);
      outFNew[pos] = fNewNum;
      outDropLo[pos] = rawSpill - retainedNum;
      if (retainedNum <= 0) {
        outKind[pos] = ROUND_OUTCOME_ZERO_RETAINED;
        continue;
      }
      retainedBig = BigInt(retainedNum);
    } else {
      retainedBig = splitTwoWayWeight12Big(activeDemandBig, weight12Num);
      const dropBig = activeDemandBig - retainedBig;
      outFNew[pos] = fNewNum;
      if (dropBig >= BigInt(UINT32_OVERFLOW_SENTINEL)) {
        outDropLo[pos] = UINT32_OVERFLOW_SENTINEL;
        overflowDrops.push([pos, dropBig.toString(10)]);
      } else {
        outDropLo[pos] = Number(dropBig);
      }
      if (retainedBig <= 0n) {
        outKind[pos] = ROUND_OUTCOME_ZERO_RETAINED;
        continue;
      }
    }

    // Split `retainedBig` across `totalGroups` equal-cost tie-groups.
    if (totalGroups === 1) {
      ws.groupBase[0] = retainedBig;
    } else {
      const sumVBig = BigInt(sumVNum);
      let totalWeight18 = 0n;
      for (let ord = 0; ord < numNests; ord += 1) {
        const vaBig = BigInt(ws.nestVaNum[ord] ?? 0);
        const denBig = sumVBig * BigInt(ws.nestSumUNum[ord] ?? 1);
        const gStart = ws.nestGroupStart[ord] ?? 0;
        const gEnd = ws.nestGroupEnd[ord] ?? 0;
        for (let g = gStart; g < gEnd; g += 1) {
          const uBig = BigInt(ws.groupWeightUNum[g] ?? 0);
          const w18 = divRoundHalfAwayFromZero(
            vaBig * uBig * CONDITIONAL_WEIGHT_18_SCALE,
            denBig,
          );
          ws.groupCondWeight18[g] = w18;
          totalWeight18 += w18;
        }
      }

      let allocatedSum = 0n;
      for (let g = 0; g < totalGroups; g += 1) {
        const prod = retainedBig * (ws.groupCondWeight18[g] ?? 0n);
        const base = prod / totalWeight18;
        const rem = prod % totalWeight18;
        ws.groupBase[g] = base;
        ws.groupRem[g] = rem;
        ws.groupSortOrder[g] = g;
        allocatedSum += base;
      }

      const leftover = Number(retainedBig - allocatedSum);
      if (leftover > 0) {
        for (let i = 1; i < totalGroups; i += 1) {
          const keyG = ws.groupSortOrder[i] ?? 0;
          const keyRem = ws.groupRem[keyG] ?? 0n;
          const keyRank = ws.groupTieRank[keyG] ?? 0;
          let j = i - 1;
          while (j >= 0) {
            const curG = ws.groupSortOrder[j] ?? 0;
            const curRem = ws.groupRem[curG] ?? 0n;
            if (curRem > keyRem) break;
            if (curRem === keyRem) {
              const curRank = ws.groupTieRank[curG] ?? 0;
              if (curRank < keyRank || (curRank === keyRank && curG < keyG)) {
                break;
              }
            }
            ws.groupSortOrder[j + 1] = curG;
            j -= 1;
          }
          ws.groupSortOrder[j + 1] = keyG;
        }
        for (let i = 0; i < leftover; i += 1) {
          const winG = ws.groupSortOrder[i] ?? 0;
          ws.groupBase[winG] = (ws.groupBase[winG] ?? 0n) + 1n;
        }
      }
    }

    // Count positive-proposed groups & check if this cohort collapses to a single-offer proposal (`ROUND_OUTCOME_SINGLE_OFFER`)!
    let posGroups = 0;
    let onlyGroupIdx = -1;
    let slabIntsNeeded = 1;
    for (let g = 0; g < totalGroups; g += 1) {
      const prop = ws.groupBase[g] ?? 0n;
      if (prop > 0n) {
        posGroups += 1;
        onlyGroupIdx = g;
        slabIntsNeeded += 2 + (ws.groupMemberCount[g] ?? 1);
      }
    }

    if (
      posGroups === 1 &&
      (ws.groupMemberCount[onlyGroupIdx] ?? 1) === 1 &&
      (ws.groupBase[onlyGroupIdx] ?? 0n) < BigInt(UINT32_OVERFLOW_SENTINEL)
    ) {
      const mStart = ws.groupMemberStart[onlyGroupIdx] ?? 0;
      outKind[pos] = ROUND_OUTCOME_SINGLE_OFFER;
      outSingleOfferIdx[pos] = ws.groupFlatOfferIdx[mStart] ?? 0;
      outSingleProposed[pos] = Number(ws.groupBase[onlyGroupIdx] ?? 0n);
      continue;
    }

    // Encode multi-group or multi-member tie-group proposals into `scratch.varSlab`.
    scratch.ensureVarSlabSpace(varCursor + slabIntsNeeded);
    const slab = scratch.varSlab;
    outKind[pos] = ROUND_OUTCOME_MULTI_SLAB;
    outSliceIdx[pos] = sliceIndex;
    outVarOffset[pos] = varCursor;

    slab[varCursor] = posGroups;
    varCursor += 1;

    for (let g = 0; g < totalGroups; g += 1) {
      const prop = ws.groupBase[g] ?? 0n;
      if (prop <= 0n) continue;
      const mCount = ws.groupMemberCount[g] ?? 1;
      const mStart = ws.groupMemberStart[g] ?? 0;
      slab[varCursor] = mCount;
      if (prop >= 0x7fff_ffffn) {
        slab[varCursor + 1] = -1;
        overflowVarProposed.push([varCursor + 1, prop.toString(10)]);
      } else {
        slab[varCursor + 1] = Number(prop);
      }
      varCursor += 2;
      for (let m = 0; m < mCount; m += 1) {
        slab[varCursor + m] = ws.groupFlatOfferIdx[mStart + m] ?? 0;
      }
      varCursor += mCount;
    }
  }

  return {
    sliceIndex,
    varSlab: scratch.varSlab,
    varSlabLength: varCursor,
    overflowDrops,
    overflowVarProposed,
    invariantErrorCohortIdx,
  };
}

/**
 * Pure deterministic multi-slice `ParallelEpochExecutor` for unit testing slice-boundary invariance
 * (`sliceCount = 1, 2, 4, 8`) inside `packages/simulation` without importing `node:worker_threads`.
 */
export function createInProcessMultiSliceExecutor(
  sliceCount: number,
  useSharedMemory = true,
): ParallelEpochExecutor {
  const W = Math.max(1, Math.min(64, Math.trunc(sliceCount)));
  const scratches = Array.from({ length: W }, () => new RecaptureSliceScratchWorkspace());

  return {
    workerCount: W,
    useSharedMemory,
    evaluateRecaptureRound(params) {
      const { activeCount } = params;
      const actualSlices = Math.max(1, Math.min(W, activeCount));
      const overflowMap = new Map<number, bigint>();
      for (const [cIdx, dec] of params.spilledOverflowEntries) {
        overflowMap.set(cIdx, BigInt(dec));
      }

      const results: RoundSliceEvaluationResult[] = [];
      for (let s = 0; s < actualSlices; s += 1) {
        const pStart = Math.floor((activeCount * s) / actualSlices);
        const pEnd = Math.floor((activeCount * (s + 1)) / actualSlices);
        const scratch = scratches[s] ?? new RecaptureSliceScratchWorkspace();
        results.push(
          evaluateRecaptureRoundSlice({
            sliceIndex: s,
            pStart,
            pEnd,
            poolShared: params.poolShared,
            cohortsShared: params.cohortsShared,
            round: params.round,
            activePerm: params.activePerm,
            spilled: params.spilled,
            spilledOverflowMap: overflowMap,
            fPrevArr: params.fPrevArr,
            roundStartSeats: params.roundStartSeats,
            logitParams: params.logitParams,
            maxCandidates: params.maxCandidates,
            outputs: params.outputs,
            scratch,
          }),
        );
      }
      return results;
    },
  };
}
