import {
  CABIN_CLASS4_ORDER,
  asCostFixed,
  asUtcOffsetMinutes,
  compareCodepoint,
  computeCabinReferenceFareBigInt,
  mulDivRoundHalfAwayFromZero,
  resolveCabinClass4ComfortBps,
  resolveCarrierPositioningMode,
  resolveEffectiveCabinClass4Capacities,
  resolveWorldClockMode,
  simMinuteToLocalParts,
  type AircraftId,
  type AirlineId,
  type AirportFixture,
  type AirportId,
  type CabinClass4,
  type CostFixed,
  type DistanceMeters,
  type OccurrenceId,
  type ServiceId,
  type SimMinute,
} from '@airline-tycoon/shared';
import {
  LOCAL_ARRIVAL_PENALTY_COST,
  LOCAL_DEPARTURE_PENALTY_COST,
  SEGMENT_COEFFICIENTS,
  computeCabinUtilityCostAdjustment,
  computeItineraryGeneralizedCost,
  computeReferenceDirectMinutes,
  computeReferenceFareCents,
  type DemandCohort,
} from '../demand/index.js';
import { compareOccurrences } from '../fleet/schedule.js';
import { sha256Hex } from '../hash/index.js';
import type { CatalogIndex } from '../network/catalog.js';
import { isPartnershipActiveAt } from '../network/partnerships.js';
import {
  MAX_THROUGH_DETOUR_DENOMINATOR,
  MAX_THROUGH_DETOUR_NUMERATOR,
  MAX_THROUGH_DWELL_MINUTES,
  MAX_THROUGH_ELAPSED_MINUTES,
  isOccurrenceBookableForAircraft,
  isServiceOccurrenceBookable,
  isThroughOccurrenceBookable,
} from '../network/services.js';
import { computeLegBrandEquivalentFareDeltaCents } from '../step/brandReputation.js';
import {
  getEffectiveAirlinePolicy,
  getEffectivePremiumnessReputationBps,
  getEffectiveSatisfactionReputationBps,
  type ConnectionKind,
  type PassengerItineraryState,
  type PassengerSegment,
  type ScheduledLegState,
  type ThroughServiceState,
  type WorldState,
} from '../world/index.js';

const throughServicesByFirstLegCache = new WeakMap<
  WorldState['throughServices'],
  ReadonlyMap<string, readonly ThroughServiceState[]>
>();

function getThroughServicesByFirstLeg(
  throughServices: WorldState['throughServices'],
): ReadonlyMap<string, readonly ThroughServiceState[]> {
  const hit = throughServicesByFirstLegCache.get(throughServices);
  if (hit) {
    return hit;
  }
  const map = new Map<string, ThroughServiceState[]>();
  for (const ts of Object.values(throughServices)) {
    if (ts.legServiceIds.length < 2) continue;
    const firstSvcId = ts.legServiceIds[0];
    if (!firstSvcId) continue;
    let bucket = map.get(firstSvcId);
    if (!bucket) {
      bucket = [];
      map.set(firstSvcId, bucket);
    }
    bucket.push(ts);
  }
  for (const bucket of map.values()) {
    bucket.sort((a, b) => compareCodepoint(a.id, b.id));
  }
  throughServicesByFirstLegCache.set(throughServices, map);
  return map;
}

export const MAX_CANDIDATES_PER_COHORT = 20;

/**
 * `ADR 0017 §2.3.1` real-time (`clockMode === 'realtime'`) 1-stop connecting pruning bounds:
 * - Preserves 100% of Nonstop (`stops === 0`) and marketed `ThroughService` offers unpruned.
 * - Caps per-hub outbound fan-out per `(destAirportIdx, cabinClass, 180m_window)` to `4`.
 * - Caps retained 1-stop connecting offers per `(odCell, cabinClass)` to `8` protected and `4` self-transfer.
 */
export const REALTIME_MAX_HUB_OUTBOUND_PER_BUCKET = 4;
export const REALTIME_MAX_PROTECTED_CONNECTING_PER_OD_CABIN = 8;
export const REALTIME_MAX_SELF_CONNECTING_PER_OD_CABIN = 4;
const QUICK_TIME_COST_CENTS_PER_MINUTE = 120n;
const QUICK_PARTNER_TIER_PENALTY_CENTS = 1_500n;

export const DEFAULT_MIN_PROTECTED_TRANSFER_MINUTES = 45;
export const DEFAULT_MAX_PROTECTED_TRANSFER_MINUTES = 360;
export const DEFAULT_MIN_SELF_TRANSFER_MINUTES = 120;
export const DEFAULT_MAX_SELF_TRANSFER_MINUTES = 360;

const DETOUR_DENOM_NUM = Number(MAX_THROUGH_DETOUR_DENOMINATOR); // 10
const DETOUR_NUMER_NUM = Number(MAX_THROUGH_DETOUR_NUMERATOR); // 25

export interface AirportTransferWindows {
  readonly minProtectedMinutes: number;
  readonly maxProtectedMinutes: number;
  readonly minSelfMinutes: number;
  readonly maxSelfMinutes: number;
}

/**
 * Resolves intermediate-airport minimum/maximum connection time bounds (`GAME_DESIGN.md` §5):
 * - Protected (`same-airline` / active bilateral `partner`): default `45..360` minutes
 * - Independent (`self-transfer`): default `120..360` minutes
 * - Catalog airport overrides take precedence when defined.
 */
export function resolveAirportTransferWindows(
  airport: AirportFixture,
): AirportTransferWindows {
  return {
    minProtectedMinutes:
      airport.minProtectedTransferMinutes ?? DEFAULT_MIN_PROTECTED_TRANSFER_MINUTES,
    maxProtectedMinutes:
      airport.maxProtectedTransferMinutes ?? DEFAULT_MAX_PROTECTED_TRANSFER_MINUTES,
    minSelfMinutes:
      airport.minSelfTransferMinutes ?? DEFAULT_MIN_SELF_TRANSFER_MINUTES,
    maxSelfMinutes:
      airport.maxSelfTransferMinutes ?? DEFAULT_MAX_SELF_TRANSFER_MINUTES,
  };
}

/**
 * Represents one priced ticket component inside an itinerary:
 * - Single-ticket offers (`nonstop`, `through`, `same-airline`, `partner`) have `1` ticket unit
 *   spanning all constituent physical legs (prorated together by standalone leg fares / distances).
 * - Independent `self-transfer` offers have `2` separate ticket units so each independent unit
 *   receives its exact unit fare without cross-subsidizing the other carrier.
 */
export interface OfferTicketUnit {
  readonly legCount: number;
  readonly unitFareCents: bigint;
}

export interface CandidateItineraryOffer {
  readonly id: string;
  readonly nestOwnerAirlineId: AirlineId;
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly legOccurrenceIds: readonly OccurrenceId[];
  readonly legServiceIds: readonly ServiceId[];
  readonly connectionKinds: readonly ConnectionKind[];
  readonly totalFareCents: bigint;
  readonly departureMinute: SimMinute;
  readonly arrivalMinute: SimMinute;
  readonly elapsedMinutes: number;
  readonly stops: number;
  readonly selfTransfers: number;
  readonly ticketUnits: readonly OfferTicketUnit[];
  /** Precomputed physical-leg deduplication key (`legOccurrenceIds.join('>')`). */
  readonly physLegsKey?: string;
  /** Precomputed connection-tier priority rank (`0` best -> `3` lowest). */
  readonly tierRank?: number;
  /**
   * Precomputed anchor-invariant base generalized cost (`fare + time + stops + selfTransfer + Pdep + Parr`)
   * per passenger segment `[leisure, business, premium]`. Adding `dispTerm` yields the exact bit-identical `G_p`.
   */
  readonly baseCostBySegment?: readonly [CostFixed, CostFixed, CostFixed];
  /** Dense integer occurrence/slot indices (`0..slotCount-1`) for O(1) `Int32Array` seat checks. */
  readonly legOccDenseIndices?: readonly number[];
  /** Optional commercial cabin class when service/through-service uses 4-cabin pricing (P1-1.7). */
  readonly cabinClass?: CabinClass4;
  /** Optional effective cabin comfort in bps for multi-cabin utility calibration (P1-1.7). */
  readonly cabinComfortBps?: number;
  /** Optional reference-allocator seat-slot keys (`${occId}#${cabinClass}` or `occId`) when multi-cabin slots are active. */
  readonly legSlotKeys?: readonly OccurrenceId[];
  /** Optional ADR 0016 per-segment (`[leisure, business, premium]`) brand & ancillary fare-equivalent delta in cents. */
  readonly brandEquivalentFareDeltaBySegment?: readonly [bigint, bigint, bigint];
}

export interface EpochSeatSlot {
  readonly slotKey: OccurrenceId;
  readonly occurrenceId: OccurrenceId;
  readonly cabinClass?: CabinClass4;
}

export interface ScoredCandidateItinerary {
  readonly offer: CandidateItineraryOffer;
  readonly generalizedCost: CostFixed;
}

export interface Epoch2HopBitsetReachability {
  readonly airportCount: number;
  readonly wordsPerAirport: number;
  /** Flat row-major `Uint32Array(A * wordsPerAirport)` of 0-transfer (single-unit) reachable destinations. */
  readonly oneUnitBits: Uint32Array;
  /** Flat row-major `Uint32Array(A * wordsPerAirport)` of 0- or 1-transfer reachable destinations (excluding self-loops). */
  readonly twoUnitBits: Uint32Array;
  readonly oneUnitPairCount: number;
  readonly twoUnitPairCount: number;
  isPairGraphReachable(originIndex: number, destinationIndex: number): boolean;
}

/**
 * Computes compact `Uint32Array` bitset 1-unit and 2-hop graph reachability across dense airport
 * indices `0..A-1` (`ceil(A / 32) * 4` bytes/airport = `1.12 MB` total at `A = 3,000`).
 */
export function computeEpoch2HopReachabilityBitsets(params: {
  readonly airportCount: number;
  readonly unitEdges: readonly (readonly [number, number])[];
  readonly allowTransfers: boolean;
}): Epoch2HopBitsetReachability {
  const { airportCount: A, unitEdges, allowTransfers } = params;
  const words = Math.max(1, (A + 31) >>> 5);
  const oneUnitBits = new Uint32Array(A * words);
  const outboundHubsByOrigin: number[][] = Array.from({ length: A }, () => []);

  let oneUnitPairCount = 0;
  for (const [oIdx, dIdx] of unitEdges) {
    if (oIdx === dIdx || oIdx < 0 || oIdx >= A || dIdx < 0 || dIdx >= A) continue;
    const wIdx = oIdx * words + (dIdx >>> 5);
    const mask = 1 << (dIdx & 31);
    if (((oneUnitBits[wIdx] ?? 0) & mask) === 0) {
      oneUnitBits[wIdx] = (oneUnitBits[wIdx] ?? 0) | mask;
      outboundHubsByOrigin[oIdx]?.push(dIdx);
      oneUnitPairCount += 1;
    }
  }

  const twoUnitBits = new Uint32Array(oneUnitBits);
  if (allowTransfers) {
    for (let oIdx = 0; oIdx < A; oIdx += 1) {
      const hubs = outboundHubsByOrigin[oIdx];
      if (!hubs || hubs.length === 0) continue;
      const oBase = oIdx * words;
      for (let h = 0; h < hubs.length; h += 1) {
        const hubIdx = hubs[h] ?? 0;
        const hBase = hubIdx * words;
        for (let w = 0; w < words; w += 1) {
          twoUnitBits[oBase + w] = (twoUnitBits[oBase + w] ?? 0) | (oneUnitBits[hBase + w] ?? 0);
        }
      }
      // Clear self-loop bit (oIdx -> oIdx).
      const selfWord = oBase + (oIdx >>> 5);
      twoUnitBits[selfWord] = (twoUnitBits[selfWord] ?? 0) & ~(1 << (oIdx & 31));
    }
  }

  let twoUnitPairCount = 0;
  for (let idx = 0; idx < twoUnitBits.length; idx += 1) {
    let v = twoUnitBits[idx] ?? 0;
    while (v !== 0) {
      v &= v - 1;
      twoUnitPairCount += 1;
    }
  }

  return {
    airportCount: A,
    wordsPerAirport: words,
    oneUnitBits,
    twoUnitBits,
    oneUnitPairCount,
    twoUnitPairCount,
    isPairGraphReachable(oIdx: number, dIdx: number): boolean {
      if (oIdx === dIdx || oIdx < 0 || oIdx >= A || dIdx < 0 || dIdx >= A) return false;
      const word = twoUnitBits[oIdx * words + (dIdx >>> 5)] ?? 0;
      return (word & (1 << (dIdx & 31))) !== 0;
    },
  };
}

export interface EpochItineraryPool {
  readonly bookingEpochMinute: SimMinute;
  readonly byOdKey: ReadonlyMap<string, readonly CandidateItineraryOffer[]>;
  /** Integer-indexed OD map keyed by `originIndex * airportCount + destinationIndex` (zero string allocation). */
  readonly byOdCell?: ReadonlyMap<number, readonly CandidateItineraryOffer[]>;
  /** Dense occurrence ID table aligned to `CandidateItineraryOffer.legOccDenseIndices` in legacy mode. */
  readonly poolOccurrenceIds?: readonly OccurrenceId[];
  /**
   * Optional virtual seat-slot table aligned to `CandidateItineraryOffer.legOccDenseIndices` when
   * any service/through-service in the epoch defines `cabinFaresCents` (P1-1.7).
   * Strictly `undefined` on legacy epochs so golden replay hashes stay bit-identical.
   */
  readonly poolSeatSlots?: readonly EpochSeatSlot[];
  readonly reachableOdPairKeys: ReadonlySet<string>;
  /** Dense packed `originIndex * airportCount + destinationIndex` reachable pairs sorted ascending. */
  readonly reachableOdIndices?: Uint32Array;
  /** Compact 2-hop bitset graph reachability summary before time/detour pruning. */
  readonly graphReachability?: Epoch2HopBitsetReachability;
  /** Graph-versioned cache key if built via `getOrBuildCachedEpochItineraryPool`. */
  readonly cacheKey?: string;
}

/**
 * Deterministic connection-tier priority rank (`0` best -> `3` lowest):
 * `nonstop / through (0) > same-airline (1) > partner (2) > self-transfer (3)`.
 */
export function getConnectionTierRank(connectionKinds: readonly ConnectionKind[]): number {
  let worstRank = 0;
  for (const ck of connectionKinds) {
    const rank =
      ck === 'through'
        ? 0
        : ck === 'same-airline'
          ? 1
          : ck === 'partner'
            ? 2
            : 3;
    if (rank > worstRank) {
      worstRank = rank;
    }
  }
  return worstRank;
}

interface FlightUnit {
  readonly unitKey: string;
  readonly offerId: string;
  readonly airlineId: AirlineId;
  readonly airlineIndex: number;
  readonly firstAircraftId: AircraftId;
  readonly lastAircraftId: AircraftId;
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly originIndex: number;
  readonly destinationIndex: number;
  readonly visitedAirportIndices: readonly number[];
  readonly legOccurrenceIds: readonly OccurrenceId[];
  readonly legOccDenseIndices: readonly number[];
  readonly legSlotKeys?: readonly OccurrenceId[];
  readonly legServiceIds: readonly ServiceId[];
  readonly internalConnectionKinds: readonly ConnectionKind[];
  readonly unitFareCents: bigint;
  readonly singleTicketUnit: OfferTicketUnit;
  readonly singleTicketUnitList: readonly OfferTicketUnit[];
  readonly flownDistanceMeters: number;
  readonly departureMinute: SimMinute;
  readonly arrivalMinute: SimMinute;
  readonly cabinClass?: CabinClass4;
  readonly cabinComfortBps?: number;
}

const CONN_KINDS_NONE: readonly ConnectionKind[] = [];
const CONN_KINDS_THROUGH_1: readonly ConnectionKind[] = ['through'];
const CONN_KINDS_SA_1: readonly ConnectionKind[] = ['same-airline'];
const CONN_KINDS_PT_1: readonly ConnectionKind[] = ['partner'];
const CONN_KINDS_ST_1: readonly ConnectionKind[] = ['self-transfer'];

interface MutableCandidateItineraryOffer {
  readonly id: string;
  readonly nestOwnerAirlineId: AirlineId;
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly legOccurrenceIds: readonly OccurrenceId[];
  readonly legServiceIds: readonly ServiceId[];
  readonly connectionKinds: readonly ConnectionKind[];
  readonly totalFareCents: bigint;
  readonly departureMinute: SimMinute;
  readonly arrivalMinute: SimMinute;
  readonly elapsedMinutes: number;
  readonly stops: number;
  readonly selfTransfers: number;
  readonly ticketUnits: readonly OfferTicketUnit[];
  readonly tierRank?: number;
  readonly physLegsKey?: string;
  baseCostBySegment?: readonly [CostFixed, CostFixed, CostFixed];
  readonly legOccDenseIndices: readonly number[];
  readonly cabinClass?: CabinClass4;
  readonly cabinComfortBps?: number;
  readonly legSlotKeys?: readonly OccurrenceId[];
  brandEquivalentFareDeltaBySegment?: readonly [bigint, bigint, bigint];
}

function createEpochItineraryPoolResult(params: {
  readonly bookingEpochMinute: SimMinute;
  readonly catalog: CatalogIndex;
  readonly byOdCell: ReadonlyMap<number, readonly CandidateItineraryOffer[]>;
  readonly poolOccurrenceIds: readonly OccurrenceId[];
  readonly poolSeatSlots?: readonly EpochSeatSlot[];
  readonly reachableOdIndices: Uint32Array;
  readonly graphReachability?: Epoch2HopBitsetReachability;
  readonly cacheKey?: string;
}): EpochItineraryPool {
  const {
    bookingEpochMinute,
    catalog,
    byOdCell,
    poolOccurrenceIds,
    poolSeatSlots,
    reachableOdIndices,
    graphReachability,
    cacheKey,
  } = params;
  const A = catalog.airportCount;
  const sortedAirports = catalog.sortedAirports;
  let lazyByOdKey: Map<string, readonly CandidateItineraryOffer[]> | null = null;
  let lazyReachableKeys: Set<string> | null = null;

  const ensureStringMaps = (): {
    readonly byOdKey: ReadonlyMap<string, readonly CandidateItineraryOffer[]>;
    readonly reachableOdPairKeys: ReadonlySet<string>;
  } => {
    if (!lazyByOdKey || !lazyReachableKeys) {
      const keyMap = new Map<string, readonly CandidateItineraryOffer[]>();
      const keySet = new Set<string>();
      for (let i = 0; i < reachableOdIndices.length; i += 1) {
        const odCell = reachableOdIndices[i] ?? 0;
        const offers = byOdCell.get(odCell);
        if (!offers || offers.length === 0) continue;
        const oIdx = Math.floor(odCell / A);
        const dIdx = odCell - oIdx * A;
        const orig = sortedAirports[oIdx];
        const dest = sortedAirports[dIdx];
        if (!orig || !dest) continue;
        const odKey = `${orig.id}:${dest.id}`;
        keyMap.set(odKey, offers);
        keySet.add(odKey);
      }
      lazyByOdKey = keyMap;
      lazyReachableKeys = keySet;
    }
    return { byOdKey: lazyByOdKey, reachableOdPairKeys: lazyReachableKeys };
  };

  const poolObj = {
    bookingEpochMinute,
    get byOdKey(): ReadonlyMap<string, readonly CandidateItineraryOffer[]> {
      return ensureStringMaps().byOdKey;
    },
    byOdCell,
    poolOccurrenceIds,
    ...(poolSeatSlots ? { poolSeatSlots } : {}),
    get reachableOdPairKeys(): ReadonlySet<string> {
      return ensureStringMaps().reachableOdPairKeys;
    },
    reachableOdIndices,
    ...(graphReachability ? { graphReachability } : {}),
    ...(cacheKey !== undefined ? { cacheKey } : {}),
  };

  return poolObj;
}

function lowerBoundMinutes(sortedMinutes: readonly number[], targetMinute: number): number {
  let lo = 0;
  let hi = sortedMinutes.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((sortedMinutes[mid] ?? 0) < targetMinute) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function lowerBoundOffersByDeparture(
  sortedOffers: readonly CandidateItineraryOffer[],
  minDepartureMinute: number,
): number {
  let lo = 0;
  let hi = sortedOffers.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const offer = sortedOffers[mid];
    if (offer && Number(offer.departureMinute) < minDepartureMinute) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function hasDisjointContinuationAirportIndices(
  firstVisited: readonly number[],
  secondVisited: readonly number[],
): boolean {
  for (let j = 1; j < secondVisited.length; j += 1) {
    const apt = secondVisited[j];
    for (let i = 0; i < firstVisited.length; i += 1) {
      if (firstVisited[i] === apt) {
        return false;
      }
    }
  }
  return true;
}

function isWithinDetourBoundFast(
  flownDistanceMeters: number,
  directDistanceMeters: DistanceMeters,
): boolean {
  // Max Earth antipodal directDistance <= 20,015,087m; flown * 10 <= 2 * 10^9 << Number.MAX_SAFE_INTEGER (9 * 10^15).
  return flownDistanceMeters * DETOUR_DENOM_NUM <= Number(directDistanceMeters) * DETOUR_NUMER_NUM;
}

function precomputeOfferSegmentBaseCosts(params: {
  readonly offer: CandidateItineraryOffer;
  readonly referenceFareCents: bigint;
  readonly denomDirectMinutesBig: bigint;
  readonly originOffset: ReturnType<typeof asUtcOffsetMinutes>;
  readonly destOffset: ReturnType<typeof asUtcOffsetMinutes>;
}): readonly [CostFixed, CostFixed, CostFixed] {
  const { offer, referenceFareCents, denomDirectMinutesBig, originOffset, destOffset } = params;
  const depLocalHour = simMinuteToLocalParts(offer.departureMinute, originOffset).localHour;
  const arrLocalHour = simMinuteToLocalParts(offer.arrivalMinute, destOffset).localHour;
  const elapsedBig = BigInt(offer.elapsedMinutes);
  const stopsBig = BigInt(offer.stops);
  const selfBig = BigInt(offer.selfTransfers);

  const computeForSeg = (seg: PassengerSegment, segIdx: 0 | 1 | 2): CostFixed => {
    const coeff = SEGMENT_COEFFICIENTS[seg];
    const fareTerm = mulDivRoundHalfAwayFromZero(
      coeff.alphaCost,
      offer.totalFareCents,
      referenceFareCents,
    );
    const timeTerm = mulDivRoundHalfAwayFromZero(
      coeff.betaCost,
      elapsedBig,
      denomDirectMinutesBig,
    );
    const stopsTerm = coeff.deltaCost * stopsBig;
    const selfTransferTerm = coeff.etaCost * selfBig;
    const depPenalty = LOCAL_DEPARTURE_PENALTY_COST[seg][depLocalHour] ?? asCostFixed(0n);
    const arrPenalty = LOCAL_ARRIVAL_PENALTY_COST[seg][arrLocalHour] ?? asCostFixed(0n);
    const brandDeltaCents = offer.brandEquivalentFareDeltaBySegment?.[segIdx] ?? 0n;
    const brandTerm =
      brandDeltaCents !== 0n
        ? mulDivRoundHalfAwayFromZero(coeff.alphaCost, brandDeltaCents, referenceFareCents)
        : 0n;
    if (offer.cabinClass !== undefined || brandTerm !== 0n) {
      const cabinBenefit =
        offer.cabinClass !== undefined
          ? computeCabinUtilityCostAdjustment(
              seg,
              offer.cabinClass,
              offer.cabinComfortBps ?? 10_000,
            )
          : 0n;
      const raw =
        fareTerm +
        timeTerm +
        stopsTerm +
        selfTransferTerm +
        depPenalty +
        arrPenalty +
        brandTerm -
        cabinBenefit;
      return asCostFixed(raw < 0n ? 0n : raw);
    }
    return asCostFixed(
      fareTerm + timeTerm + stopsTerm + selfTransferTerm + depPenalty + arrPenalty,
    );
  };

  return [
    computeForSeg('leisure', 0),
    computeForSeg('business', 1),
    computeForSeg('premium', 2),
  ];
}

/**
 * Indexes all schedule- and cutoff-eligible nonstop, marketed contiguous same-aircraft
 * ThroughService (`>= 2` legs), and (when `allowTransfers !== false`) bounded 1-transfer
 * connecting itinerary offers (`same-airline`, active bilateral `partner`, and independent
 * `self-transfer`) for a booking epoch using dense integer airport/airline indices, compact
 * 2-hop bitset reachability, and precomputed segment-invariant generalized cost terms.
 */
export function buildEpochItineraryPool(params: {
  readonly state: WorldState;
  readonly catalog: CatalogIndex;
  readonly bookingEpochMinute: SimMinute;
  readonly maxDepartureSearchMinute: number;
  /** Defaults to `true` (M4 1-transfer connections enabled); `false` runs M1 nonstop/through-only mode. */
  readonly allowTransfers?: boolean;
  /** Optional OD scope (`"originId:destinationId"`) for fast isolated candidate forecasting. */
  readonly onlyOdKeys?: ReadonlySet<string>;
  readonly cacheKey?: string;
}): EpochItineraryPool {
  const { state, catalog, bookingEpochMinute, maxDepartureSearchMinute, onlyOdKeys, cacheKey } =
    params;
  const allowTransfers = params.allowTransfers ?? true;
  const isRealtimeClock = resolveWorldClockMode(state.settings) === 'realtime';
  const A = catalog.airportCount;
  const sortedAirports = catalog.sortedAirports;

  // Dense airline index 0..K-1 for O(1) Uint8Array bilateral partnership checks.
  const airlineIds = Object.keys(state.airlines).sort(compareCodepoint);
  const airlineCount = Math.max(1, airlineIds.length);
  const airlineIndexById = new Map<string, number>();
  for (let i = 0; i < airlineIds.length; i += 1) {
    const id = airlineIds[i];
    if (id !== undefined) airlineIndexById.set(id, i);
  }

  let onlyOdCellSet: Set<number> | null = null;
  let onlyOdOriginIndices: Set<number> | null = null;
  let onlyOdDestIndices: Set<number> | null = null;
  if (onlyOdKeys) {
    onlyOdCellSet = new Set<number>();
    onlyOdOriginIndices = new Set<number>();
    onlyOdDestIndices = new Set<number>();
    for (const pairKey of onlyOdKeys) {
      const sep = pairKey.indexOf(':');
      if (sep <= 0) continue;
      const oIdx = catalog.airportIndexById.get(pairKey.slice(0, sep) as AirportId);
      const dIdx = catalog.airportIndexById.get(pairKey.slice(sep + 1) as AirportId);
      if (oIdx !== undefined && dIdx !== undefined && oIdx !== dIdx) {
        onlyOdCellSet.add(oIdx * A + dIdx);
        onlyOdOriginIndices.add(oIdx);
        onlyOdDestIndices.add(dIdx);
      }
    }
  }

  const maxSecondUnitDepartureMinute = allowTransfers
    ? maxDepartureSearchMinute + MAX_THROUGH_ELAPSED_MINUTES
    : maxDepartureSearchMinute;

  const allFutureOccurrences = Object.values(state.occurrences)
    .filter(
      (occ) =>
        occ.departureMinute >= bookingEpochMinute &&
        occ.departureMinute <= maxSecondUnitDepartureMinute,
    )
    .sort(compareOccurrences);

  const occCount = allFutureOccurrences.length;
  const poolOccurrenceIds: OccurrenceId[] = new Array<OccurrenceId>(occCount);
  const futureOccIndexById = new Map<OccurrenceId, number>();
  const occurrencesByAircraft = new Map<string, ScheduledLegState[]>();
  const aircraftIdsByFirstService = new Map<string, Set<string>>();

  // Detect whether ANY service or through-service in this epoch defines 4-cabin pricing (P1-1.7).
  // When false, the pool stays 100% on the untouched legacy 1-slot-per-occurrence path.
  const throughServicesWithCabinFaresLegIds = new Set<string>();
  let hasAnyCabinFares = false;
  for (const ts of Object.values(state.throughServices)) {
    if (ts.cabinFaresCents !== undefined) {
      hasAnyCabinFares = true;
      for (const legSvcId of ts.legServiceIds) {
        throughServicesWithCabinFaresLegIds.add(legSvcId);
      }
    }
  }

  for (let occIdx = 0; occIdx < occCount; occIdx += 1) {
    const occ = allFutureOccurrences[occIdx];
    if (!occ) continue;
    poolOccurrenceIds[occIdx] = occ.id;
    futureOccIndexById.set(occ.id, occIdx);
    if (!hasAnyCabinFares && state.services[occ.serviceId]?.cabinFaresCents !== undefined) {
      hasAnyCabinFares = true;
    }

    let list = occurrencesByAircraft.get(occ.aircraftId);
    if (!list) {
      list = [];
      occurrencesByAircraft.set(occ.aircraftId, list);
    }
    list.push(occ);

    let acSet = aircraftIdsByFirstService.get(occ.serviceId);
    if (!acSet) {
      acSet = new Set<string>();
      aircraftIdsByFirstService.set(occ.serviceId, acSet);
    }
    acSet.add(occ.aircraftId);
  }

  let poolSeatSlots: EpochSeatSlot[] | undefined;
  let slotIndexByOccAndCabin: Map<string, number> | undefined;
  let legacySlotIndexByOcc: Map<OccurrenceId, number> | undefined;

  if (hasAnyCabinFares) {
    poolSeatSlots = [];
    slotIndexByOccAndCabin = new Map<string, number>();
    legacySlotIndexByOcc = new Map<OccurrenceId, number>();
    for (let occIdx = 0; occIdx < occCount; occIdx += 1) {
      const occ = allFutureOccurrences[occIdx];
      if (!occ) continue;
      const svc = state.services[occ.serviceId];
      const usesCabinPricing =
        svc?.cabinFaresCents !== undefined || throughServicesWithCabinFaresLegIds.has(occ.serviceId);
      if (usesCabinPricing) {
        const ac = state.fleet[occ.aircraftId];
        const acType = ac ? catalog.aircraftTypes.get(ac.typeId) : undefined;
        if (ac && acType) {
          const caps = resolveEffectiveCabinClass4Capacities(acType, ac.cabinConfig, occ.capacity);
          let addedCabinSlot = false;
          for (const cabin of CABIN_CLASS4_ORDER) {
            if (caps[cabin] <= 0) continue;
            const slotIdx = poolSeatSlots.length;
            const slotKey = `${occ.id}#${cabin}` as OccurrenceId;
            poolSeatSlots.push({ slotKey, occurrenceId: occ.id, cabinClass: cabin });
            slotIndexByOccAndCabin.set(slotKey, slotIdx);
            addedCabinSlot = true;
          }
          if (addedCabinSlot) {
            continue;
          }
        }
      }
      const slotIdx = poolSeatSlots.length;
      poolSeatSlots.push({ slotKey: occ.id, occurrenceId: occ.id });
      legacySlotIndexByOcc.set(occ.id, slotIdx);
    }
  }

  const slotCount = poolSeatSlots ? poolSeatSlots.length : occCount;
  const occStride = Math.max(1, slotCount);

  interface PhysLegSlot {
    zeroSelf?: MutableCandidateItineraryOffer;
    oneSelf?: MutableCandidateItineraryOffer;
  }
  const oneLegZeroSelf = new Array<MutableCandidateItineraryOffer | undefined>(slotCount);
  const twoLegZeroSelf = new Map<number, MutableCandidateItineraryOffer>();
  const twoLegOneSelf = new Map<number, MutableCandidateItineraryOffer>();
  const multiLegSlots = new Map<string, PhysLegSlot>();

  const canBeatIncumbent = (
    newFare: bigint,
    newTierRank: number,
    newId: string,
    inc: MutableCandidateItineraryOffer,
  ): boolean => {
    if (newFare !== inc.totalFareCents) {
      return newFare < inc.totalFareCents;
    }
    const incRank = inc.tierRank ?? getConnectionTierRank(inc.connectionKinds);
    if (newTierRank !== incRank) {
      return newTierRank < incRank;
    }
    return compareCodepoint(newId, inc.id) < 0;
  };

  const insertMultiLegOffer = (odCell: number, offer: MutableCandidateItineraryOffer): void => {
    if (onlyOdCellSet && !onlyOdCellSet.has(odCell)) {
      return;
    }
    const dense = offer.legOccDenseIndices;
    if (dense.length === 1) {
      const d0 = dense[0] ?? 0;
      const inc = oneLegZeroSelf[d0];
      const rank = offer.tierRank ?? 0;
      if (!inc || canBeatIncumbent(offer.totalFareCents, rank, offer.id, inc)) {
        oneLegZeroSelf[d0] = offer;
      }
      return;
    }
    if (dense.length === 2 && occStride <= 67_108_864) {
      const key2 = (dense[0] ?? 0) * occStride + (dense[1] ?? 0);
      const rank = offer.tierRank ?? getConnectionTierRank(offer.connectionKinds);
      if (offer.selfTransfers === 0) {
        const inc0 = twoLegZeroSelf.get(key2);
        if (!inc0 || canBeatIncumbent(offer.totalFareCents, rank, offer.id, inc0)) {
          twoLegZeroSelf.set(key2, offer);
          const inc1 = twoLegOneSelf.get(key2);
          if (inc1 && inc1.totalFareCents >= offer.totalFareCents) {
            twoLegOneSelf.delete(key2);
          }
        }
      } else {
        const inc0 = twoLegZeroSelf.get(key2);
        if (inc0 && offer.totalFareCents >= inc0.totalFareCents) {
          return;
        }
        const inc1 = twoLegOneSelf.get(key2);
        if (!inc1 || canBeatIncumbent(offer.totalFareCents, rank, offer.id, inc1)) {
          twoLegOneSelf.set(key2, offer);
        }
      }
      return;
    }

    const physKey = dense.join(',');
    let slot = multiLegSlots.get(physKey);
    if (!slot) {
      slot = {};
      multiLegSlots.set(physKey, slot);
    }
    const rank = offer.tierRank ?? getConnectionTierRank(offer.connectionKinds);
    if (offer.selfTransfers === 0) {
      if (!slot.zeroSelf || canBeatIncumbent(offer.totalFareCents, rank, offer.id, slot.zeroSelf)) {
        slot.zeroSelf = offer;
      }
      if (slot.oneSelf && slot.oneSelf.totalFareCents >= slot.zeroSelf.totalFareCents) {
        delete slot.oneSelf;
      }
    } else {
      if (slot.zeroSelf && offer.totalFareCents >= slot.zeroSelf.totalFareCents) {
        return;
      }
      if (!slot.oneSelf || canBeatIncumbent(offer.totalFareCents, rank, offer.id, slot.oneSelf)) {
        slot.oneSelf = offer;
      }
    }
  };

  const allUnits: FlightUnit[] = [];
  const unitEdgeList: [number, number][] = [];

  // 1. Nonstop units (including local submarkets on multi-leg rotations).
  for (let occIdx = 0; occIdx < occCount; occIdx += 1) {
    const occ = allFutureOccurrences[occIdx];
    if (!occ) continue;
    if (occ.capacity - occ.reservedSeats <= 0) {
      continue;
    }
    if (occ.originId === occ.destinationId) {
      continue;
    }
    const oIdx = catalog.airportIndexById.get(occ.originId);
    const dIdx = catalog.airportIndexById.get(occ.destinationId);
    if (oIdx === undefined || dIdx === undefined) {
      continue;
    }
    if (onlyOdCellSet) {
      if (!allowTransfers) {
        if (!onlyOdCellSet.has(oIdx * A + dIdx)) {
          continue;
        }
      } else if (
        onlyOdOriginIndices &&
        onlyOdDestIndices &&
        !onlyOdOriginIndices.has(oIdx) &&
        !onlyOdDestIndices.has(dIdx)
      ) {
        continue;
      }
    }
    const service = state.services[occ.serviceId];
    const aircraft = state.fleet[occ.aircraftId];
    if (!service || !aircraft) {
      continue;
    }
    if (!isServiceOccurrenceBookable(service, occ.departureMinute, bookingEpochMinute)) {
      continue;
    }
    if (!isOccurrenceBookableForAircraft(aircraft, occ.departureMinute)) {
      continue;
    }

    const distMeters = catalog.getPairDistanceByIndex(oIdx, dIdx);
    const airlineIdx = airlineIndexById.get(occ.operatingAirlineId) ?? -1;
    const legOccIds: readonly OccurrenceId[] = [occ.id];
    const legSvcIds: readonly ServiceId[] = [occ.serviceId];
    const usesCabinPricing =
      hasAnyCabinFares &&
      (service.cabinFaresCents !== undefined ||
        throughServicesWithCabinFaresLegIds.has(occ.serviceId));

    if (usesCabinPricing && slotIndexByOccAndCabin) {
      const acType = catalog.aircraftTypes.get(aircraft.typeId);
      if (acType) {
        const comfortByCabin = resolveCabinClass4ComfortBps(acType, aircraft.cabinConfig);
        let emittedAny = false;
        for (const cabin of CABIN_CLASS4_ORDER) {
          const slotKey = `${occ.id}#${cabin}` as OccurrenceId;
          const slotIdx = slotIndexByOccAndCabin.get(slotKey);
          if (slotIdx === undefined) continue;
          emittedAny = true;
          const fareCents =
            service.cabinFaresCents?.[cabin] ??
            (cabin === 'economy'
              ? service.fareCents
              : computeCabinReferenceFareBigInt(service.fareCents, cabin));
          const offerId = `itin:ns:${occ.id}#${cabin}`;
          const legDense: readonly number[] = [slotIdx];
          const legSlotKeys: readonly OccurrenceId[] = [slotKey];
          const singleTicketUnit: OfferTicketUnit = { legCount: 1, unitFareCents: fareCents };
          const singleTicketUnitList: readonly OfferTicketUnit[] = [singleTicketUnit];
          const comfortBps = comfortByCabin[cabin];

          allUnits.push({
            unitKey: `${occ.id}#${cabin}`,
            offerId,
            airlineId: occ.operatingAirlineId,
            airlineIndex: airlineIdx,
            firstAircraftId: occ.aircraftId,
            lastAircraftId: occ.aircraftId,
            originId: occ.originId,
            destinationId: occ.destinationId,
            originIndex: oIdx,
            destinationIndex: dIdx,
            visitedAirportIndices: [oIdx, dIdx],
            legOccurrenceIds: legOccIds,
            legOccDenseIndices: legDense,
            legSlotKeys,
            legServiceIds: legSvcIds,
            internalConnectionKinds: CONN_KINDS_NONE,
            unitFareCents: fareCents,
            singleTicketUnit,
            singleTicketUnitList,
            flownDistanceMeters: distMeters,
            departureMinute: occ.departureMinute,
            arrivalMinute: occ.arrivalMinute,
            cabinClass: cabin,
            cabinComfortBps: comfortBps,
          });
          unitEdgeList.push([oIdx, dIdx]);

          if (occ.departureMinute <= maxDepartureSearchMinute) {
            const odCell = oIdx * A + dIdx;
            if (!onlyOdCellSet || onlyOdCellSet.has(odCell)) {
              oneLegZeroSelf[slotIdx] = {
                id: offerId,
                nestOwnerAirlineId: occ.operatingAirlineId,
                originId: occ.originId,
                destinationId: occ.destinationId,
                legOccurrenceIds: legOccIds,
                legServiceIds: legSvcIds,
                connectionKinds: CONN_KINDS_NONE,
                totalFareCents: fareCents,
                departureMinute: occ.departureMinute,
                arrivalMinute: occ.arrivalMinute,
                elapsedMinutes: occ.arrivalMinute - occ.departureMinute,
                stops: 0,
                selfTransfers: 0,
                ticketUnits: singleTicketUnitList,
                tierRank: 0,
                physLegsKey: slotKey,
                legOccDenseIndices: legDense,
                cabinClass: cabin,
                cabinComfortBps: comfortBps,
                legSlotKeys,
              };
            }
          }
        }
        if (emittedAny) {
          continue;
        }
      }
    }

    const slotIdx = legacySlotIndexByOcc ? (legacySlotIndexByOcc.get(occ.id) ?? occIdx) : occIdx;
    const offerId = `itin:ns:${occ.id}`;
    const legDense: readonly number[] = [slotIdx];
    const singleTicketUnit: OfferTicketUnit = { legCount: 1, unitFareCents: service.fareCents };
    const singleTicketUnitList: readonly OfferTicketUnit[] = [singleTicketUnit];

    const unit: FlightUnit = {
      unitKey: occ.id,
      offerId,
      airlineId: occ.operatingAirlineId,
      airlineIndex: airlineIdx,
      firstAircraftId: occ.aircraftId,
      lastAircraftId: occ.aircraftId,
      originId: occ.originId,
      destinationId: occ.destinationId,
      originIndex: oIdx,
      destinationIndex: dIdx,
      visitedAirportIndices: [oIdx, dIdx],
      legOccurrenceIds: legOccIds,
      legOccDenseIndices: legDense,
      legServiceIds: legSvcIds,
      internalConnectionKinds: CONN_KINDS_NONE,
      unitFareCents: service.fareCents,
      singleTicketUnit,
      singleTicketUnitList,
      flownDistanceMeters: distMeters,
      departureMinute: occ.departureMinute,
      arrivalMinute: occ.arrivalMinute,
    };
    allUnits.push(unit);
    unitEdgeList.push([oIdx, dIdx]);

    if (occ.departureMinute <= maxDepartureSearchMinute) {
      const odCell = oIdx * A + dIdx;
      if (!onlyOdCellSet || onlyOdCellSet.has(odCell)) {
        oneLegZeroSelf[slotIdx] = {
          id: offerId,
          nestOwnerAirlineId: occ.operatingAirlineId,
          originId: occ.originId,
          destinationId: occ.destinationId,
          legOccurrenceIds: legOccIds,
          legServiceIds: legSvcIds,
          connectionKinds: CONN_KINDS_NONE,
          totalFareCents: service.fareCents,
          departureMinute: occ.departureMinute,
          arrivalMinute: occ.arrivalMinute,
          elapsedMinutes: occ.arrivalMinute - occ.departureMinute,
          stops: 0,
          selfTransfers: 0,
          ticketUnits: singleTicketUnitList,
          tierRank: 0,
          legOccDenseIndices: legDense,
        };
      }
    }
  }

  // 2. Marketed contiguous same-aircraft ThroughService units (2 or more legs),
  //    indexed directly by `ts.legServiceIds[0]` via WeakMap to avoid scanning unrelated through-services!
  const tsByFirstLeg = getThroughServicesByFirstLeg(state.throughServices);
  const matchingThroughServices: ThroughServiceState[] = [];
  for (const firstSvcId of aircraftIdsByFirstService.keys()) {
    const bucket = tsByFirstLeg.get(firstSvcId);
    if (bucket) {
      matchingThroughServices.push(...bucket);
    }
  }
  matchingThroughServices.sort((a, b) => compareCodepoint(a.id, b.id));

  for (const ts of matchingThroughServices) {
    const firstSvcId = ts.legServiceIds[0];
    if (!firstSvcId) continue;
    const candidateAircraftIds = aircraftIdsByFirstService.get(firstSvcId);
    if (!candidateAircraftIds || candidateAircraftIds.size === 0) {
      continue;
    }
    const legCount = ts.legServiceIds.length;
    const airlineIdx = airlineIndexById.get(ts.airlineId) ?? -1;

    for (const aircraftIdStr of [...candidateAircraftIds].sort(compareCodepoint)) {
      const acLegs = occurrencesByAircraft.get(aircraftIdStr);
      const aircraft = state.fleet[aircraftIdStr];
      if (!acLegs || !aircraft || aircraft.ownerAirlineId !== ts.airlineId || aircraft.lifecycle === 'sold') {
        continue;
      }
      const aircraftType = catalog.aircraftTypes.get(aircraft.typeId);
      if (!aircraftType) {
        continue;
      }

      for (let i = 0; i + legCount <= acLegs.length; i += 1) {
        const first = acLegs[i];
        if (!first || first.departureMinute > maxSecondUnitDepartureMinute) {
          continue;
        }
        if (first.serviceId !== firstSvcId) {
          continue;
        }
        const firstOriginIdx = catalog.airportIndexById.get(first.originId);
        if (firstOriginIdx === undefined) continue;

        const chain: ScheduledLegState[] = [];
        const visitedIndices: number[] = [firstOriginIdx];
        let flownDistanceMeters = 0;
        let valid = true;

        for (let offset = 0; offset < legCount; offset += 1) {
          const occ = acLegs[i + offset];
          const expectedSvcId = ts.legServiceIds[offset];
          if (!occ || !expectedSvcId || occ.serviceId !== expectedSvcId) {
            valid = false;
            break;
          }
          if (occ.capacity - occ.reservedSeats <= 0) {
            valid = false;
            break;
          }
          if (offset > 0) {
            const prev = chain[offset - 1];
            if (!prev || prev.destinationId !== occ.originId) {
              valid = false;
              break;
            }
            const dwell = occ.departureMinute - prev.arrivalMinute;
            if (dwell < aircraftType.turnaroundMinutes || dwell > MAX_THROUGH_DWELL_MINUTES) {
              valid = false;
              break;
            }
          }
          const destIdx = catalog.airportIndexById.get(occ.destinationId);
          const origIdx = catalog.airportIndexById.get(occ.originId);
          if (destIdx === undefined || origIdx === undefined || visitedIndices.includes(destIdx)) {
            valid = false;
            break;
          }
          visitedIndices.push(destIdx);
          flownDistanceMeters += catalog.getPairDistanceByIndex(origIdx, destIdx);
          chain.push(occ);
        }

        if (!valid) {
          continue;
        }

        const last = chain[chain.length - 1];
        if (!last) continue;
        const lastDestIdx = visitedIndices[visitedIndices.length - 1];
        if (lastDestIdx === undefined || firstOriginIdx === lastDestIdx) continue;

        const elapsedMinutes = last.arrivalMinute - first.departureMinute;
        if (elapsedMinutes <= 0 || elapsedMinutes > MAX_THROUGH_ELAPSED_MINUTES) {
          continue;
        }

        const directDistanceMeters = catalog.getPairDistanceByIndex(firstOriginIdx, lastDestIdx);
        if (!isWithinDetourBoundFast(flownDistanceMeters, directDistanceMeters)) {
          continue;
        }

        if (
          !isThroughOccurrenceBookable({
            throughService: ts,
            services: state.services,
            legOccurrences: chain,
            aircraft,
            bookingEpochMinute,
          })
        ) {
          continue;
        }

        const legOccurrenceIds = chain.map((l) => l.id);
        const legServiceIds = chain.map((l) => l.serviceId);
        const internalConnectionKinds: readonly ConnectionKind[] =
          legCount === 2
            ? CONN_KINDS_THROUGH_1
            : new Array<ConnectionKind>(legCount - 1).fill('through');
        const tsUsesCabinPricing =
          hasAnyCabinFares &&
          (ts.cabinFaresCents !== undefined ||
            ts.legServiceIds.some((id) => state.services[id]?.cabinFaresCents !== undefined));

        if (tsUsesCabinPricing && slotIndexByOccAndCabin) {
          const comfortByCabin = resolveCabinClass4ComfortBps(aircraftType, aircraft.cabinConfig);
          let emittedAny = false;
          for (const cabin of CABIN_CLASS4_ORDER) {
            const cabinSlotIndices: number[] = [];
            const cabinSlotKeys: OccurrenceId[] = [];
            let allLegsHaveCabin = true;
            for (const leg of chain) {
              const sk = `${leg.id}#${cabin}` as OccurrenceId;
              const sIdx = slotIndexByOccAndCabin.get(sk);
              if (sIdx === undefined) {
                allLegsHaveCabin = false;
                break;
              }
              cabinSlotIndices.push(sIdx);
              cabinSlotKeys.push(sk);
            }
            if (!allLegsHaveCabin) continue;
            emittedAny = true;

            const fareCents =
              ts.cabinFaresCents?.[cabin] ??
              (cabin === 'economy'
                ? ts.fareCents
                : computeCabinReferenceFareBigInt(ts.fareCents, cabin));
            const offerId = `itin:ts:${ts.id}:${first.id}#${cabin}`;
            const singleTicketUnit: OfferTicketUnit = { legCount, unitFareCents: fareCents };
            const singleTicketUnitList: readonly OfferTicketUnit[] = [singleTicketUnit];
            const comfortBps = comfortByCabin[cabin];
            const physLegsKey = `${legOccurrenceIds.join('>')}#${cabin}`;

            allUnits.push({
              unitKey: `ts:${ts.id}:${first.id}#${cabin}`,
              offerId,
              airlineId: ts.airlineId,
              airlineIndex: airlineIdx,
              firstAircraftId: aircraft.id,
              lastAircraftId: aircraft.id,
              originId: first.originId,
              destinationId: last.destinationId,
              originIndex: firstOriginIdx,
              destinationIndex: lastDestIdx,
              visitedAirportIndices: visitedIndices,
              legOccurrenceIds,
              legOccDenseIndices: cabinSlotIndices,
              legSlotKeys: cabinSlotKeys,
              legServiceIds,
              internalConnectionKinds,
              unitFareCents: fareCents,
              singleTicketUnit,
              singleTicketUnitList,
              flownDistanceMeters,
              departureMinute: first.departureMinute,
              arrivalMinute: last.arrivalMinute,
              cabinClass: cabin,
              cabinComfortBps: comfortBps,
            });
            unitEdgeList.push([firstOriginIdx, lastDestIdx]);

            if (first.departureMinute <= maxDepartureSearchMinute) {
              insertMultiLegOffer(firstOriginIdx * A + lastDestIdx, {
                id: offerId,
                nestOwnerAirlineId: ts.airlineId,
                originId: first.originId,
                destinationId: last.destinationId,
                legOccurrenceIds,
                legServiceIds,
                connectionKinds: internalConnectionKinds,
                totalFareCents: fareCents,
                departureMinute: first.departureMinute,
                arrivalMinute: last.arrivalMinute,
                elapsedMinutes,
                stops: legCount - 1,
                selfTransfers: 0,
                ticketUnits: singleTicketUnitList,
                tierRank: 0,
                physLegsKey,
                legOccDenseIndices: cabinSlotIndices,
                cabinClass: cabin,
                cabinComfortBps: comfortBps,
                legSlotKeys: cabinSlotKeys,
              });
            }
          }
          if (emittedAny) {
            continue;
          }
        }

        const offerId = `itin:ts:${ts.id}:${first.id}`;
        const legOccDenseIndices = chain.map((l) =>
          legacySlotIndexByOcc
            ? (legacySlotIndexByOcc.get(l.id) ?? 0)
            : (futureOccIndexById.get(l.id) ?? 0),
        );
        const singleTicketUnit: OfferTicketUnit = { legCount, unitFareCents: ts.fareCents };
        const singleTicketUnitList: readonly OfferTicketUnit[] = [singleTicketUnit];

        const unit: FlightUnit = {
          unitKey: `ts:${ts.id}:${first.id}`,
          offerId,
          airlineId: ts.airlineId,
          airlineIndex: airlineIdx,
          firstAircraftId: aircraft.id,
          lastAircraftId: aircraft.id,
          originId: first.originId,
          destinationId: last.destinationId,
          originIndex: firstOriginIdx,
          destinationIndex: lastDestIdx,
          visitedAirportIndices: visitedIndices,
          legOccurrenceIds,
          legOccDenseIndices,
          legServiceIds,
          internalConnectionKinds,
          unitFareCents: ts.fareCents,
          singleTicketUnit,
          singleTicketUnitList,
          flownDistanceMeters,
          departureMinute: first.departureMinute,
          arrivalMinute: last.arrivalMinute,
        };
        allUnits.push(unit);
        unitEdgeList.push([firstOriginIdx, lastDestIdx]);

        if (first.departureMinute <= maxDepartureSearchMinute) {
          insertMultiLegOffer(firstOriginIdx * A + lastDestIdx, {
            id: offerId,
            nestOwnerAirlineId: ts.airlineId,
            originId: first.originId,
            destinationId: last.destinationId,
            legOccurrenceIds,
            legServiceIds,
            connectionKinds: internalConnectionKinds,
            totalFareCents: ts.fareCents,
            departureMinute: first.departureMinute,
            arrivalMinute: last.arrivalMinute,
            elapsedMinutes,
            stops: legCount - 1,
            selfTransfers: 0,
            ticketUnits: singleTicketUnitList,
            tierRank: 0,
            legOccDenseIndices,
          });
        }
      }
    }
  }

  // Compute compact 2-hop bitset reachability across dense airport indices 0..A-1 (full-epoch runs only).
  const graphReachability = onlyOdCellSet
    ? undefined
    : computeEpoch2HopReachabilityBitsets({
        airportCount: A,
        unitEdges: unitEdgeList,
        allowTransfers,
      });

  // 3. Time-indexed bounded 1-transfer connections across carriers at each intermediate airport X.
  if (allowTransfers && allUnits.length > 1) {
    // Dense Uint8Array(K * K) bilateral partner adjacency matrix (O(1), zero string allocation).
    const partnerMatrix = new Uint8Array(airlineCount * airlineCount);
    for (const p of Object.values(state.partnerships)) {
      if (isPartnershipActiveAt(p, bookingEpochMinute)) {
        const idxA = airlineIndexById.get(p.airlineAId);
        const idxB = airlineIndexById.get(p.airlineBId);
        if (idxA !== undefined && idxB !== undefined && idxA !== idxB) {
          partnerMatrix[idxA * airlineCount + idxB] = 1;
          partnerMatrix[idxB * airlineCount + idxA] = 1;
        }
      }
    }

    const inboundByHubIdx = new Map<number, FlightUnit[]>();
    const rawOutboundByHubIdx = new Map<number, FlightUnit[]>();

    for (const unit of allUnits) {
      if (
        unit.departureMinute <= maxDepartureSearchMinute &&
        (!onlyOdOriginIndices || onlyOdOriginIndices.has(unit.originIndex))
      ) {
        let inList = inboundByHubIdx.get(unit.destinationIndex);
        if (!inList) {
          inList = [];
          inboundByHubIdx.set(unit.destinationIndex, inList);
        }
        inList.push(unit);
      }
      if (!onlyOdDestIndices || onlyOdDestIndices.has(unit.destinationIndex)) {
        let outList = rawOutboundByHubIdx.get(unit.originIndex);
        if (!outList) {
          outList = [];
          rawOutboundByHubIdx.set(unit.originIndex, outList);
        }
        outList.push(unit);
      }
    }

    const outboundIndexByHubIdx = new Map<
      number,
      { readonly units: readonly FlightUnit[]; readonly depMinutes: readonly number[] }
    >();
    const cabinCodeOf = (cls: CabinClass4 | undefined): number =>
      cls === 'premiumEconomy' ? 1 : cls === 'business' ? 2 : cls === 'first' ? 3 : 0;
    const unitQuickCost = (u: FlightUnit): bigint =>
      u.unitFareCents +
      QUICK_TIME_COST_CENTS_PER_MINUTE *
        BigInt(Math.max(0, Number(u.arrivalMinute) - Number(u.departureMinute)));

    for (const [hubIdx, outUnits] of rawOutboundByHubIdx.entries()) {
      if (!inboundByHubIdx.has(hubIdx)) {
        continue;
      }
      let effectiveOutUnits: FlightUnit[] = outUnits;
      if (isRealtimeClock && outUnits.length > REALTIME_MAX_HUB_OUTBOUND_PER_BUCKET) {
        const byBucket = new Map<number, FlightUnit[]>();
        let anyBucketOverCap = false;
        for (let i = 0; i < outUnits.length; i += 1) {
          const u = outUnits[i];
          if (!u) continue;
          const win180 = Math.floor(Number(u.departureMinute) / 180);
          const bucketKey = (win180 * 4 + cabinCodeOf(u.cabinClass)) * A + u.destinationIndex;
          let bList = byBucket.get(bucketKey);
          if (!bList) {
            bList = [];
            byBucket.set(bucketKey, bList);
          }
          bList.push(u);
          if (bList.length > REALTIME_MAX_HUB_OUTBOUND_PER_BUCKET) {
            anyBucketOverCap = true;
          }
        }
        if (anyBucketOverCap) {
          const prunedOut: FlightUnit[] = [];
          for (const bList of byBucket.values()) {
            if (bList.length <= REALTIME_MAX_HUB_OUTBOUND_PER_BUCKET) {
              prunedOut.push(...bList);
            } else {
              bList.sort((a, b) => {
                const ca = unitQuickCost(a);
                const cb = unitQuickCost(b);
                if (ca !== cb) return ca < cb ? -1 : 1;
                return compareCodepoint(a.unitKey, b.unitKey);
              });
              for (let k = 0; k < REALTIME_MAX_HUB_OUTBOUND_PER_BUCKET; k += 1) {
                const kept = bList[k];
                if (kept) prunedOut.push(kept);
              }
            }
          }
          effectiveOutUnits = prunedOut;
        }
      }
      effectiveOutUnits.sort((a, b) =>
        a.departureMinute !== b.departureMinute
          ? Number(a.departureMinute) - Number(b.departureMinute)
          : compareCodepoint(a.unitKey, b.unitKey),
      );
      outboundIndexByHubIdx.set(hubIdx, {
        units: effectiveOutUnits,
        depMinutes: effectiveOutUnits.map((u) => Number(u.departureMinute)),
      });
    }

    const sortedHubIndices = [...inboundByHubIdx.keys()].sort((a, b) => a - b);
    for (const hubIdx of sortedHubIndices) {
      const inboundUnits = inboundByHubIdx.get(hubIdx);
      const outboundIndex = outboundIndexByHubIdx.get(hubIdx);
      const hubAirport = sortedAirports[hubIdx];
      if (!inboundUnits || !outboundIndex || !hubAirport) {
        continue;
      }

      const windows = resolveAirportTransferWindows(hubAirport);
      const overallMinLayover = Math.min(windows.minProtectedMinutes, windows.minSelfMinutes);
      const overallMaxLayover = Math.max(windows.maxProtectedMinutes, windows.maxSelfMinutes);
      if (overallMinLayover > overallMaxLayover) {
        continue;
      }

      for (const unit1 of inboundUnits) {
        const arr1 = Number(unit1.arrivalMinute);
        const dep1 = Number(unit1.departureMinute);
        const minDep2 = arr1 + overallMinLayover;
        const maxDep2 = Math.min(
          arr1 + overallMaxLayover,
          dep1 + MAX_THROUGH_ELAPSED_MINUTES,
        );
        if (minDep2 > maxDep2) {
          continue;
        }

        const startIdx = lowerBoundMinutes(outboundIndex.depMinutes, minDep2);
        for (let idx = startIdx; idx < outboundIndex.units.length; idx += 1) {
          const dep2 = outboundIndex.depMinutes[idx] ?? 0;
          if (dep2 > maxDep2) {
            break;
          }
          const unit2 = outboundIndex.units[idx];
          if (!unit2) continue;

          if (unit1.originIndex === unit2.destinationIndex) {
            continue;
          }

          // Multi-cabin transfer consistency (P1-1.7): only pair compatible commercial cabins.
          const hasCabinUnit = unit1.cabinClass !== undefined || unit2.cabinClass !== undefined;
          let combinedCabin: CabinClass4 | undefined;
          let combinedComfortBps: number | undefined;
          if (hasCabinUnit) {
            const eff1: CabinClass4 = unit1.cabinClass ?? 'economy';
            const eff2: CabinClass4 = unit2.cabinClass ?? 'economy';
            if (eff1 !== eff2) {
              continue;
            }
            combinedCabin = eff1;
            combinedComfortBps = Math.min(
              unit1.cabinComfortBps ?? 10_000,
              unit2.cabinComfortBps ?? 10_000,
            );
          }

          const odCell = unit1.originIndex * A + unit2.destinationIndex;
          if (onlyOdCellSet && !onlyOdCellSet.has(odCell)) {
            continue;
          }

          const elapsedMinutes = Number(unit2.arrivalMinute) - dep1;
          if (elapsedMinutes <= 0 || elapsedMinutes > MAX_THROUGH_ELAPSED_MINUTES) {
            continue;
          }

          // No repeated airports across the entire combined physical leg sequence.
          if (
            !hasDisjointContinuationAirportIndices(
              unit1.visitedAirportIndices,
              unit2.visitedAirportIndices,
            )
          ) {
            continue;
          }

          // Total flown distance <= 2.5 * directDistance(origin, finalDest).
          const totalFlownMeters = unit1.flownDistanceMeters + unit2.flownDistanceMeters;
          const directDistanceMeters = catalog.getPairDistanceByIndex(
            unit1.originIndex,
            unit2.destinationIndex,
          );
          if (!isWithinDetourBoundFast(totalFlownMeters, directDistanceMeters)) {
            continue;
          }

          const layover = dep2 - arr1;
          const sameAircraft = unit1.lastAircraftId === unit2.firstAircraftId;

          let protectedKind: 'same-airline' | 'partner' | null = null;
          if (
            layover >= windows.minProtectedMinutes &&
            layover <= windows.maxProtectedMinutes
          ) {
            if (sameAircraft) {
              if (
                layover > MAX_THROUGH_DWELL_MINUTES &&
                unit1.airlineIndex === unit2.airlineIndex
              ) {
                protectedKind = 'same-airline';
              }
            } else if (unit1.airlineIndex === unit2.airlineIndex) {
              protectedKind = 'same-airline';
            } else if (
              unit1.airlineIndex >= 0 &&
              unit2.airlineIndex >= 0 &&
              partnerMatrix[unit1.airlineIndex * airlineCount + unit2.airlineIndex] === 1
            ) {
              protectedKind = 'partner';
            }
          }

          const combinedFareCents = unit1.unitFareCents + unit2.unitFareCents;
          const len1 = unit1.legOccDenseIndices.length;
          const len2 = unit2.legOccDenseIndices.length;
          const totalLegCount = len1 + len2;
          const stops = totalLegCount - 1;
          const isTwoLegFast = len1 === 1 && len2 === 1 && occStride <= 67_108_864;
          const key2 = isTwoLegFast
            ? (unit1.legOccDenseIndices[0] ?? 0) * occStride + (unit2.legOccDenseIndices[0] ?? 0)
            : -1;

          if (protectedKind !== null) {
            const prefix = protectedKind === 'same-airline' ? 'sa' : 'pt';
            const tierRank = protectedKind === 'same-airline' ? 1 : 2;
            if (isTwoLegFast) {
              const inc0 = twoLegZeroSelf.get(key2);
              if (inc0) {
                if (combinedFareCents > inc0.totalFareCents) continue;
                if (combinedFareCents === inc0.totalFareCents) {
                  const incRank = inc0.tierRank ?? 0;
                  if (tierRank > incRank) continue;
                }
              }
            }
            const offerId = `itin:${prefix}:${unit1.unitKey}>${unit2.unitKey}`;
            if (isTwoLegFast) {
              const inc0 = twoLegZeroSelf.get(key2);
              if (inc0 && !canBeatIncumbent(combinedFareCents, tierRank, offerId, inc0)) {
                continue;
              }
            }

            const occ10 = unit1.legOccurrenceIds[0];
            const occ20 = unit2.legOccurrenceIds[0];
            const den10 = unit1.legOccDenseIndices[0];
            const den20 = unit2.legOccDenseIndices[0];
            const svc10 = unit1.legServiceIds[0];
            const svc20 = unit2.legServiceIds[0];
            const singlePairFast =
              len1 === 1 &&
              len2 === 1 &&
              occ10 !== undefined &&
              occ20 !== undefined &&
              den10 !== undefined &&
              den20 !== undefined &&
              svc10 !== undefined &&
              svc20 !== undefined;

            const combinedLegs: readonly OccurrenceId[] = singlePairFast
              ? [occ10, occ20]
              : [...unit1.legOccurrenceIds, ...unit2.legOccurrenceIds];
            const combinedDense: readonly number[] = singlePairFast
              ? [den10, den20]
              : [...unit1.legOccDenseIndices, ...unit2.legOccDenseIndices];
            const combinedServices: readonly ServiceId[] = singlePairFast
              ? [svc10, svc20]
              : [...unit1.legServiceIds, ...unit2.legServiceIds];
            const connectionKinds: readonly ConnectionKind[] =
              len1 === 1 && len2 === 1
                ? protectedKind === 'same-airline'
                  ? CONN_KINDS_SA_1
                  : CONN_KINDS_PT_1
                : [
                    ...unit1.internalConnectionKinds,
                    protectedKind,
                    ...unit2.internalConnectionKinds,
                  ];

            const offer: MutableCandidateItineraryOffer = {
              id: offerId,
              nestOwnerAirlineId: unit1.airlineId,
              originId: unit1.originId,
              destinationId: unit2.destinationId,
              legOccurrenceIds: combinedLegs,
              legServiceIds: combinedServices,
              connectionKinds,
              totalFareCents: combinedFareCents,
              departureMinute: unit1.departureMinute,
              arrivalMinute: unit2.arrivalMinute,
              elapsedMinutes,
              stops,
              selfTransfers: 0,
              ticketUnits: [{ legCount: totalLegCount, unitFareCents: combinedFareCents }],
              tierRank,
              legOccDenseIndices: combinedDense,
              ...(combinedCabin !== undefined
                ? {
                    cabinClass: combinedCabin,
                    ...(combinedComfortBps !== undefined ? { cabinComfortBps: combinedComfortBps } : {}),
                    physLegsKey: `${combinedLegs.join('>')}#${combinedCabin}`,
                    legSlotKeys: [
                      ...(unit1.legSlotKeys ?? unit1.legOccurrenceIds),
                      ...(unit2.legSlotKeys ?? unit2.legOccurrenceIds),
                    ],
                  }
                : {}),
            };

            if (isTwoLegFast) {
              twoLegZeroSelf.set(key2, offer);
              const inc1 = twoLegOneSelf.get(key2);
              if (inc1 && inc1.totalFareCents >= combinedFareCents) {
                twoLegOneSelf.delete(key2);
              }
            } else {
              insertMultiLegOffer(odCell, offer);
            }
          } else if (
            layover >= windows.minSelfMinutes &&
            layover <= windows.maxSelfMinutes
          ) {
            if (isTwoLegFast) {
              const inc0 = twoLegZeroSelf.get(key2);
              if (inc0 && combinedFareCents >= inc0.totalFareCents) continue;
              const inc1 = twoLegOneSelf.get(key2);
              if (inc1 && combinedFareCents > inc1.totalFareCents) continue;
            }
            const offerId = `itin:st:${unit1.unitKey}>${unit2.unitKey}`;
            if (isTwoLegFast) {
              const inc1 = twoLegOneSelf.get(key2);
              if (inc1 && !canBeatIncumbent(combinedFareCents, 3, offerId, inc1)) {
                continue;
              }
            }

            const occ10 = unit1.legOccurrenceIds[0];
            const occ20 = unit2.legOccurrenceIds[0];
            const den10 = unit1.legOccDenseIndices[0];
            const den20 = unit2.legOccDenseIndices[0];
            const svc10 = unit1.legServiceIds[0];
            const svc20 = unit2.legServiceIds[0];
            const singlePairFast =
              len1 === 1 &&
              len2 === 1 &&
              occ10 !== undefined &&
              occ20 !== undefined &&
              den10 !== undefined &&
              den20 !== undefined &&
              svc10 !== undefined &&
              svc20 !== undefined;

            const combinedLegs: readonly OccurrenceId[] = singlePairFast
              ? [occ10, occ20]
              : [...unit1.legOccurrenceIds, ...unit2.legOccurrenceIds];
            const combinedDense: readonly number[] = singlePairFast
              ? [den10, den20]
              : [...unit1.legOccDenseIndices, ...unit2.legOccDenseIndices];
            const combinedServices: readonly ServiceId[] = singlePairFast
              ? [svc10, svc20]
              : [...unit1.legServiceIds, ...unit2.legServiceIds];
            const connectionKinds: readonly ConnectionKind[] =
              len1 === 1 && len2 === 1
                ? CONN_KINDS_ST_1
                : [
                    ...unit1.internalConnectionKinds,
                    'self-transfer',
                    ...unit2.internalConnectionKinds,
                  ];

            const offer: MutableCandidateItineraryOffer = {
              id: offerId,
              nestOwnerAirlineId: unit1.airlineId,
              originId: unit1.originId,
              destinationId: unit2.destinationId,
              legOccurrenceIds: combinedLegs,
              legServiceIds: combinedServices,
              connectionKinds,
              totalFareCents: combinedFareCents,
              departureMinute: unit1.departureMinute,
              arrivalMinute: unit2.arrivalMinute,
              elapsedMinutes,
              stops,
              selfTransfers: 1,
              ticketUnits: [unit1.singleTicketUnit, unit2.singleTicketUnit],
              tierRank: 3,
              legOccDenseIndices: combinedDense,
              ...(combinedCabin !== undefined
                ? {
                    cabinClass: combinedCabin,
                    ...(combinedComfortBps !== undefined ? { cabinComfortBps: combinedComfortBps } : {}),
                    physLegsKey: `${combinedLegs.join('>')}#${combinedCabin}`,
                    legSlotKeys: [
                      ...(unit1.legSlotKeys ?? unit1.legOccurrenceIds),
                      ...(unit2.legSlotKeys ?? unit2.legOccurrenceIds),
                    ],
                  }
                : {}),
            };

            if (isTwoLegFast) {
              twoLegOneSelf.set(key2, offer);
            } else {
              insertMultiLegOffer(odCell, offer);
            }
          }
        }
      }
    }
  }

  const isV1Positioning = resolveCarrierPositioningMode(state.settings) === 'v1';
  const occBrandDeltaBySlotKey = isV1Positioning
    ? new Map<string, readonly [bigint, bigint, bigint]>()
    : null;
  if (occBrandDeltaBySlotKey !== null) {
    for (let occIdx = 0; occIdx < occCount; occIdx += 1) {
      const occ = allFutureOccurrences[occIdx];
      if (!occ) continue;
      const airline = state.airlines[occ.operatingAirlineId];
      if (!airline) continue;
      const policy = getEffectiveAirlinePolicy(airline);
      const premiumnessReputationBps = getEffectivePremiumnessReputationBps(airline);
      const satisfactionReputationBps = getEffectiveSatisfactionReputationBps(airline);
      const blockMinutes = Math.max(0, Number(occ.arrivalMinute) - Number(occ.departureMinute));
      for (const cabin of CABIN_CLASS4_ORDER) {
        occBrandDeltaBySlotKey.set(
          `${occ.id}#${cabin}`,
          computeLegBrandEquivalentFareDeltaCents({
            policy,
            premiumnessReputationBps,
            satisfactionReputationBps,
            blockMinutes,
            cabinClass: cabin,
          }),
        );
      }
    }
  }

  // Release temporary join structures before grouping surviving offers by OD cell.
  allUnits.length = 0;
  unitEdgeList.length = 0;
  occurrencesByAircraft.clear();
  aircraftIdsByFirstService.clear();
  futureOccIndexById.clear();

  const groupedByOdCell = new Map<number, MutableCandidateItineraryOffer[]>();
  const pushGrouped = (offer: MutableCandidateItineraryOffer): void => {
    const oIdx = catalog.airportIndexById.get(offer.originId);
    const dIdx = catalog.airportIndexById.get(offer.destinationId);
    if (oIdx === undefined || dIdx === undefined) return;
    const odCell = oIdx * A + dIdx;
    let list = groupedByOdCell.get(odCell);
    if (!list) {
      list = [];
      groupedByOdCell.set(odCell, list);
    }
    list.push(offer);
  };

  for (let i = 0; i < oneLegZeroSelf.length; i += 1) {
    const offer = oneLegZeroSelf[i];
    if (offer) pushGrouped(offer);
  }
  oneLegZeroSelf.length = 0;

  for (const offer of twoLegZeroSelf.values()) {
    pushGrouped(offer);
  }
  twoLegZeroSelf.clear();

  for (const offer of twoLegOneSelf.values()) {
    pushGrouped(offer);
  }
  twoLegOneSelf.clear();

  for (const slot of multiLegSlots.values()) {
    if (slot.zeroSelf) pushGrouped(slot.zeroSelf);
    if (slot.oneSelf) pushGrouped(slot.oneSelf);
  }
  multiLegSlots.clear();

  // Sort reachable OD cells in ascending integer order (which equals canonical (originId, destinationId) order!)
  // and precompute segment-invariant base generalized cost ONCE in-place on each surviving deduplicated offer.
  const sortedOdCells = [...groupedByOdCell.keys()].sort((a, b) => a - b);
  const byOdCell = new Map<number, readonly CandidateItineraryOffer[]>();
  const reachableCells: number[] = [];

  const isPureThroughOffer = (offer: MutableCandidateItineraryOffer): boolean =>
    offer.connectionKinds.length > 0 && offer.connectionKinds.every((ck) => ck === 'through');

  const offerQuickConnectingCost = (offer: MutableCandidateItineraryOffer): bigint =>
    offer.totalFareCents +
    QUICK_TIME_COST_CENTS_PER_MINUTE * BigInt(Math.max(0, offer.elapsedMinutes)) +
    ((offer.tierRank ?? 1) === 2 ? QUICK_PARTNER_TIER_PENALTY_CENTS : 0n);

  for (const odCell of sortedOdCells) {
    let offers = groupedByOdCell.get(odCell);
    if (!offers || offers.length === 0) continue;

    // `ADR 0017 §2.3.1`: In `clockMode === 'realtime'`, cap 1-stop connecting offers per
    // `(odCell, cabinClass)` to `K_conn_protected = 8` and `K_conn_self = 4`, while preserving
    // 100% of Nonstop (`stops === 0`) and marketed `ThroughService` offers unpruned.
    if (
      isRealtimeClock &&
      offers.length > REALTIME_MAX_SELF_CONNECTING_PER_OD_CABIN
    ) {
      let connectingCount = 0;
      for (let i = 0; i < offers.length; i += 1) {
        const off = offers[i];
        if (off && off.stops >= 1 && !isPureThroughOffer(off)) {
          connectingCount += 1;
        }
      }
      if (connectingCount > REALTIME_MAX_SELF_CONNECTING_PER_OD_CABIN) {
        const retained: MutableCandidateItineraryOffer[] = [];
        const protectedByCabin: [
          MutableCandidateItineraryOffer[],
          MutableCandidateItineraryOffer[],
          MutableCandidateItineraryOffer[],
          MutableCandidateItineraryOffer[],
        ] = [[], [], [], []];
        const selfByCabin: [
          MutableCandidateItineraryOffer[],
          MutableCandidateItineraryOffer[],
          MutableCandidateItineraryOffer[],
          MutableCandidateItineraryOffer[],
        ] = [[], [], [], []];

        for (let i = 0; i < offers.length; i += 1) {
          const off = offers[i];
          if (!off) continue;
          if (off.stops === 0 || isPureThroughOffer(off)) {
            retained.push(off);
            continue;
          }
          const cIdx =
            off.cabinClass === 'premiumEconomy'
              ? 1
              : off.cabinClass === 'business'
                ? 2
                : off.cabinClass === 'first'
                  ? 3
                  : 0;
          if (off.selfTransfers === 0) {
            protectedByCabin[cIdx].push(off);
          } else {
            selfByCabin[cIdx].push(off);
          }
        }

        const compareQuickOffer = (
          a: MutableCandidateItineraryOffer,
          b: MutableCandidateItineraryOffer,
        ): number => {
          const ca = offerQuickConnectingCost(a);
          const cb = offerQuickConnectingCost(b);
          if (ca !== cb) return ca < cb ? -1 : 1;
          return compareCodepoint(a.id, b.id);
        };

        for (let cIdx = 0; cIdx < 4; cIdx += 1) {
          const protList = protectedByCabin[cIdx];
          if (protList && protList.length > 0) {
            if (protList.length <= REALTIME_MAX_PROTECTED_CONNECTING_PER_OD_CABIN) {
              retained.push(...protList);
            } else {
              protList.sort(compareQuickOffer);
              for (let k = 0; k < REALTIME_MAX_PROTECTED_CONNECTING_PER_OD_CABIN; k += 1) {
                const kept = protList[k];
                if (kept) retained.push(kept);
              }
            }
          }
          const selfList = selfByCabin[cIdx];
          if (selfList && selfList.length > 0) {
            if (selfList.length <= REALTIME_MAX_SELF_CONNECTING_PER_OD_CABIN) {
              retained.push(...selfList);
            } else {
              selfList.sort(compareQuickOffer);
              for (let k = 0; k < REALTIME_MAX_SELF_CONNECTING_PER_OD_CABIN; k += 1) {
                const kept = selfList[k];
                if (kept) retained.push(kept);
              }
            }
          }
        }

        offers = retained;
      }
    }

    const oIdx = Math.floor(odCell / A);
    const dIdx = odCell - oIdx * A;
    const origin = sortedAirports[oIdx];
    const dest = sortedAirports[dIdx];
    if (!origin || !dest) continue;

    const directDistanceMeters = catalog.getPairDistanceByIndex(oIdx, dIdx);
    const referenceFareCents = computeReferenceFareCents(directDistanceMeters);
    const denomDirectMinutesBig = BigInt(computeReferenceDirectMinutes(directDistanceMeters));
    const originOffset = asUtcOffsetMinutes(origin.utcOffsetMinutes);
    const destOffset = asUtcOffsetMinutes(dest.utcOffsetMinutes);

    for (let i = 0; i < offers.length; i += 1) {
      const offer = offers[i];
      if (!offer) continue;
      if (occBrandDeltaBySlotKey !== null) {
        const cabin = offer.cabinClass ?? 'economy';
        let sumL = 0n;
        let sumB = 0n;
        let sumP = 0n;
        for (let l = 0; l < offer.legOccurrenceIds.length; l += 1) {
          const legOccId = offer.legOccurrenceIds[l];
          if (!legOccId) continue;
          const delta = occBrandDeltaBySlotKey.get(`${legOccId}#${cabin}`);
          if (delta) {
            sumL += delta[0];
            sumB += delta[1];
            sumP += delta[2];
          }
        }
        offer.brandEquivalentFareDeltaBySegment = [sumL, sumB, sumP];
      }
      offer.baseCostBySegment = precomputeOfferSegmentBaseCosts({
        offer,
        referenceFareCents,
        denomDirectMinutesBig,
        originOffset,
        destOffset,
      });
    }

    offers.sort((a, b) =>
      a.departureMinute !== b.departureMinute
        ? Number(a.departureMinute) - Number(b.departureMinute)
        : compareCodepoint(a.id, b.id),
    );
    byOdCell.set(odCell, offers);
    reachableCells.push(odCell);
  }
  groupedByOdCell.clear();

  return createEpochItineraryPoolResult({
    bookingEpochMinute,
    catalog,
    byOdCell,
    poolOccurrenceIds,
    ...(poolSeatSlots ? { poolSeatSlots } : {}),
    reachableOdIndices: Uint32Array.from(reachableCells),
    ...(graphReachability ? { graphReachability } : {}),
    ...(cacheKey !== undefined ? { cacheKey } : {}),
  });
}

const MAX_CACHED_EPOCH_POOLS = 1;
const epochItineraryPoolCache = new Map<string, EpochItineraryPool>();

interface RealtimeCachedEpochPoolMeta {
  readonly catalogCacheKey: string;
  readonly rulesVersion: string;
  readonly bookingEpochMinute: SimMinute;
  readonly maxDepartureSearchMinute: number;
  readonly allowTransfers: boolean;
  readonly scopePart: string;
  readonly stateRef: WeakRef<WorldState>;
  readonly pool: EpochItineraryPool;
  fullGraphKey: string | null;
}

let lastRealtimeCachedPool: RealtimeCachedEpochPoolMeta | null = null;

function computeEpochPoolGraphCacheKey(params: {
  readonly state: WorldState;
  readonly catalog: CatalogIndex;
  readonly bookingEpochMinute: SimMinute;
  readonly maxDepartureSearchMinute: number;
  readonly allowTransfers: boolean;
  readonly onlyOdKeys?: ReadonlySet<string>;
}): string {
  const { state, catalog, bookingEpochMinute, maxDepartureSearchMinute, allowTransfers, onlyOdKeys } =
    params;
  const maxHorizon = allowTransfers
    ? maxDepartureSearchMinute + MAX_THROUGH_ELAPSED_MINUTES
    : maxDepartureSearchMinute;

  // Hash ONLY schedule geometry, open/sold-out 1-bit status (never exact reservedSeats!),
  // service/through fares + cutoffs, aircraft retirement cutoffs, and active bilateral partnerships.
  const occParts: string[] = [];
  const usedServiceIds = new Set<string>();
  const usedAircraftIds = new Set<string>();
  const usedAirlineIds = new Set<string>();

  for (const occId of Object.keys(state.occurrences).sort(compareCodepoint)) {
    const occ = state.occurrences[occId];
    if (!occ) continue;
    if (occ.departureMinute < bookingEpochMinute || occ.departureMinute > maxHorizon) {
      continue;
    }
    const isOpen = occ.capacity - occ.reservedSeats > 0 ? '1' : '0';
    occParts.push(
      `${occ.id}|${occ.serviceId}|${occ.aircraftId}|${occ.operatingAirlineId}|${occ.originId}|${occ.destinationId}|${String(occ.departureMinute)}|${String(occ.arrivalMinute)}|${isOpen}`,
    );
    usedServiceIds.add(occ.serviceId);
    usedAircraftIds.add(occ.aircraftId);
    usedAirlineIds.add(occ.operatingAirlineId);
  }

  const acParts: string[] = [];
  for (const acId of [...usedAircraftIds].sort(compareCodepoint)) {
    const ac = state.fleet[acId];
    if (!ac) continue;
    const cabinTag = ac.cabinConfig
      ? `|cc:${ac.cabinConfig.sections.map((s) => `${s.seatClassId}:${String(s.seats)}:${String(s.abreast ?? '')}`).join(',')}`
      : '';
    acParts.push(
      `${ac.id}|${ac.ownerAirlineId}|${ac.typeId}|${ac.lifecycle}|${String(ac.retirementEffectiveMinute ?? '')}${cabinTag}`,
    );
  }

  const svcParts: string[] = [];
  for (const svcId of [...usedServiceIds].sort(compareCodepoint)) {
    const svc = state.services[svcId];
    if (!svc) continue;
    const histTag = svc.fareHistory
      .map((h) => `${h.fareCents.toString()}@${String(h.effectiveAtMinute)}`)
      .join(',');
    const cabinFaresTag = svc.cabinFaresCents
      ? `|cf:${CABIN_CLASS4_ORDER.map((c) => svc.cabinFaresCents?.[c]?.toString() ?? '').join(',')}`
      : '';
    svcParts.push(
      `${svc.id}|${svc.airlineId}|${svc.originId}|${svc.destinationId}|${svc.fareCents.toString()}|${svc.lifecycle}|${String(svc.discontinueEffectiveMinute ?? '')}|${histTag}${cabinFaresTag}`,
    );
    usedAirlineIds.add(svc.airlineId);
  }

  const tsParts: string[] = [];
  for (const tsId of Object.keys(state.throughServices).sort(compareCodepoint)) {
    const ts = state.throughServices[tsId];
    if (!ts || !ts.legServiceIds.every((id) => usedServiceIds.has(id))) continue;
    const histTag = ts.fareHistory
      .map((h) => `${h.fareCents.toString()}@${String(h.effectiveAtMinute)}`)
      .join(',');
    const cabinFaresTag = ts.cabinFaresCents
      ? `|cf:${CABIN_CLASS4_ORDER.map((c) => ts.cabinFaresCents?.[c]?.toString() ?? '').join(',')}`
      : '';
    tsParts.push(
      `${ts.id}|${ts.airlineId}|${ts.legServiceIds.join('>')}|${ts.fareCents.toString()}|${ts.lifecycle}|${String(ts.discontinueEffectiveMinute ?? '')}|${histTag}${cabinFaresTag}`,
    );
  }

  const partnerParts: string[] = [];
  if (allowTransfers) {
    for (const pId of Object.keys(state.partnerships).sort(compareCodepoint)) {
      const p = state.partnerships[pId];
      if (p && isPartnershipActiveAt(p, bookingEpochMinute)) {
        partnerParts.push(`${p.airlineAId}:${p.airlineBId}`);
      }
    }
  }

  const scopePart = onlyOdKeys ? [...onlyOdKeys].sort(compareCodepoint).join(',') : '*';
  const isV1Positioning = resolveCarrierPositioningMode(state.settings) === 'v1';
  const airlineBrandParts: string[] = [];
  if (isV1Positioning) {
    for (const airlineId of [...usedAirlineIds].sort(compareCodepoint)) {
      const airline = state.airlines[airlineId];
      if (!airline) continue;
      const pol = getEffectiveAirlinePolicy(airline);
      const premBps = getEffectivePremiumnessReputationBps(airline);
      const satBps = getEffectiveSatisfactionReputationBps(airline);
      airlineBrandParts.push(
        `${airlineId}|${pol.economyLuggagePolicy}|${pol.economyMealPolicy}|${pol.premiumCabinServiceStandard}|${String(premBps)}|${String(satBps)}`,
      );
    }
  }

  const digestInputs = [
    catalog.cacheKey,
    state.rulesVersion,
    String(bookingEpochMinute),
    String(maxDepartureSearchMinute),
    allowTransfers ? 'T1' : 'T0',
    scopePart,
    occParts.join(';'),
    acParts.join(';'),
    svcParts.join(';'),
    tsParts.join(';'),
    partnerParts.join(';'),
    ...(isV1Positioning ? [`V1:${airlineBrandParts.join(';')}`] : []),
  ];
  const digest = sha256Hex(digestInputs.join('\n'));

  return `pool:${catalog.catalogId}:ep${String(bookingEpochMinute)}:${digest.slice(0, 32)}`;
}

/**
 * Returns (or builds and caches by graph/fare/partnership version) an `EpochItineraryPool`
 * per `ARCHITECTURE.md` §7. Never caches `reservedSeats` counts—live `remainingSeatsAtRoundStart`
 * is always evaluated dynamically during allocation rounds.
 */
export function getOrBuildCachedEpochItineraryPool(params: {
  readonly state: WorldState;
  readonly catalog: CatalogIndex;
  readonly bookingEpochMinute: SimMinute;
  readonly maxDepartureSearchMinute: number;
  readonly allowTransfers?: boolean;
  readonly onlyOdKeys?: ReadonlySet<string>;
}): { readonly pool: EpochItineraryPool; readonly cacheHit: boolean } {
  const allowTransfers = params.allowTransfers ?? true;

  // `ADR 0017 §2.3.1 #2`: Fast-check `(rulesVersion, bookingEpochMinute, maxDepartureSearchMinute)`
  // before calling `computeEpochPoolGraphCacheKey`. When `bookingEpochMinute` advances across `360m`
  // real-time waves, a single-slot cache hit is impossible—skip sorting/hashing 30,000+ occurrences!
  if (resolveWorldClockMode(params.state.settings) === 'realtime') {
    const scopePart = params.onlyOdKeys
      ? [...params.onlyOdKeys].sort(compareCodepoint).join(',')
      : '*';
    const prev = lastRealtimeCachedPool;
    if (
      prev !== null &&
      prev.catalogCacheKey === params.catalog.cacheKey &&
      prev.rulesVersion === params.state.rulesVersion &&
      prev.bookingEpochMinute === params.bookingEpochMinute &&
      prev.maxDepartureSearchMinute === params.maxDepartureSearchMinute &&
      prev.allowTransfers === allowTransfers &&
      prev.scopePart === scopePart
    ) {
      const prevState = prev.stateRef.deref();
      if (prevState === params.state) {
        return { pool: prev.pool, cacheHit: true };
      }
      const candidateKey = computeEpochPoolGraphCacheKey({
        state: params.state,
        catalog: params.catalog,
        bookingEpochMinute: params.bookingEpochMinute,
        maxDepartureSearchMinute: params.maxDepartureSearchMinute,
        allowTransfers,
        ...(params.onlyOdKeys ? { onlyOdKeys: params.onlyOdKeys } : {}),
      });
      if (prev.fullGraphKey === null && prevState !== undefined) {
        prev.fullGraphKey = computeEpochPoolGraphCacheKey({
          state: prevState,
          catalog: params.catalog,
          bookingEpochMinute: prev.bookingEpochMinute,
          maxDepartureSearchMinute: prev.maxDepartureSearchMinute,
          allowTransfers: prev.allowTransfers,
          ...(params.onlyOdKeys ? { onlyOdKeys: params.onlyOdKeys } : {}),
        });
      }
      if (prev.fullGraphKey !== null && prev.fullGraphKey === candidateKey) {
        return { pool: prev.pool, cacheHit: true };
      }
      lastRealtimeCachedPool = null;
      epochItineraryPoolCache.clear();
      const built = buildEpochItineraryPool({
        ...params,
        cacheKey: candidateKey,
      });
      lastRealtimeCachedPool = {
        catalogCacheKey: params.catalog.cacheKey,
        rulesVersion: params.state.rulesVersion,
        bookingEpochMinute: params.bookingEpochMinute,
        maxDepartureSearchMinute: params.maxDepartureSearchMinute,
        allowTransfers,
        scopePart,
        stateRef: new WeakRef(params.state),
        pool: built,
        fullGraphKey: candidateKey,
      };
      return { pool: built, cacheHit: false };
    }

    lastRealtimeCachedPool = null;
    epochItineraryPoolCache.clear();
    const fastWaveKey = `pool:${params.catalog.catalogId}:rt:ep${String(params.bookingEpochMinute)}`;
    const built = buildEpochItineraryPool({
      ...params,
      cacheKey: fastWaveKey,
    });
    lastRealtimeCachedPool = {
      catalogCacheKey: params.catalog.cacheKey,
      rulesVersion: params.state.rulesVersion,
      bookingEpochMinute: params.bookingEpochMinute,
      maxDepartureSearchMinute: params.maxDepartureSearchMinute,
      allowTransfers,
      scopePart,
      stateRef: new WeakRef(params.state),
      pool: built,
      fullGraphKey: null,
    };
    return { pool: built, cacheHit: false };
  }

  const cacheKey = computeEpochPoolGraphCacheKey({
    state: params.state,
    catalog: params.catalog,
    bookingEpochMinute: params.bookingEpochMinute,
    maxDepartureSearchMinute: params.maxDepartureSearchMinute,
    allowTransfers,
    ...(params.onlyOdKeys ? { onlyOdKeys: params.onlyOdKeys } : {}),
  });

  const hit = epochItineraryPoolCache.get(cacheKey);
  if (hit) {
    return { pool: hit, cacheHit: true };
  }

  // Evict stale pool BEFORE building the new pool so two full-epoch pools never coexist in RAM.
  if (epochItineraryPoolCache.size >= MAX_CACHED_EPOCH_POOLS) {
    epochItineraryPoolCache.clear();
  }
  lastRealtimeCachedPool = null;

  const built = buildEpochItineraryPool({
    ...params,
    cacheKey,
  });

  epochItineraryPoolCache.set(cacheKey, built);
  return { pool: built, cacheHit: false };
}

export function clearEpochItineraryPoolCacheForTesting(): void {
  epochItineraryPoolCache.clear();
  lastRealtimeCachedPool = null;
}

/**
 * Enumerates open candidate itineraries for one cohort against a round-start remaining-capacity
 * snapshot using binary-searched departure bounds and precomputed segment-invariant base costs,
 * deduplicates identical physical leg sequences per segment (retaining lowest `G_p` with tie-breaking
 * `through > same-airline > partner > self-transfer` + canonical `id`), and returns top `K = 20`
 * candidates ordered by `(G_p, id)`.
 */
export function enumerateCohortCandidates(params: {
  readonly cohort: DemandCohort;
  readonly pool: EpochItineraryPool;
  readonly remainingSeatsAtRoundStart: ReadonlyMap<OccurrenceId, number>;
  readonly catalog: CatalogIndex;
  readonly maxCandidates?: number;
}): ScoredCandidateItinerary[] {
  const { cohort, pool, remainingSeatsAtRoundStart, catalog } = params;
  const maxK = params.maxCandidates ?? MAX_CANDIDATES_PER_COHORT;

  const odKey = `${cohort.originId}:${cohort.destinationId}`;
  const offers = pool.byOdKey.get(odKey);
  if (!offers || offers.length === 0) {
    return [];
  }

  const minDepNum = Number(cohort.minEligibleDepartureMinute);
  const maxDepNum = Number(cohort.maxEligibleDepartureMinute);
  const startIdx = lowerBoundOffersByDeparture(offers, minDepNum);
  if (startIdx >= offers.length) {
    return [];
  }

  const segIndex = cohort.segment === 'leisure' ? 0 : cohort.segment === 'business' ? 1 : 2;
  const gammaCost = SEGMENT_COEFFICIENTS[cohort.segment].gammaCost;
  const anchorMinNum = Number(cohort.utcAnchorMinute);

  // Lazy fallback metadata only if caller constructed synthetic `CandidateItineraryOffer`s without `baseCostBySegment`.
  let fallbackOriginOffset: number | null = null;
  let fallbackDestOffset: number | null = null;
  let fallbackDirectDist: DistanceMeters | null = null;

  const bestByPhysLegs = new Map<string, ScoredCandidateItinerary>();

  for (let i = startIdx; i < offers.length; i += 1) {
    const offer = offers[i];
    if (!offer) continue;
    const depNum = Number(offer.departureMinute);
    if (depNum > maxDepNum) {
      break;
    }

    let hasOpenCapacity = true;
    const legs = offer.legOccurrenceIds;
    const slotKeys = offer.legSlotKeys ?? legs;
    for (let l = 0; l < slotKeys.length; l += 1) {
      const occId = slotKeys[l];
      if (!occId || (remainingSeatsAtRoundStart.get(occId) ?? 0) <= 0) {
        hasOpenCapacity = false;
        break;
      }
    }
    if (!hasOpenCapacity) {
      continue;
    }

    let generalizedCost: CostFixed;
    const preBase = offer.baseCostBySegment?.[segIndex];
    if (preBase !== undefined) {
      const dispMinutes = Math.abs(depNum - anchorMinNum);
      const dispTerm = mulDivRoundHalfAwayFromZero(gammaCost, BigInt(dispMinutes), 240n);
      generalizedCost = asCostFixed(preBase + dispTerm);
    } else {
      if (fallbackOriginOffset === null || fallbackDestOffset === null || fallbackDirectDist === null) {
        const origin = catalog.airports.get(cohort.originId);
        const destination = catalog.airports.get(cohort.destinationId);
        if (!origin || !destination) return [];
        fallbackOriginOffset = origin.utcOffsetMinutes;
        fallbackDestOffset = destination.utcOffsetMinutes;
        fallbackDirectDist = catalog.getPairDistanceMeters(cohort.originId, cohort.destinationId);
      }
      const rawCost = computeItineraryGeneralizedCost({
        segment: cohort.segment,
        fareCents: offer.totalFareCents,
        directDistanceMeters: fallbackDirectDist,
        elapsedMinutes: offer.elapsedMinutes,
        departureMinute: offer.departureMinute,
        arrivalMinute: offer.arrivalMinute,
        utcAnchorMinute: cohort.utcAnchorMinute,
        originUtcOffsetMinutes: fallbackOriginOffset,
        destinationUtcOffsetMinutes: fallbackDestOffset,
        stops: offer.stops,
        selfTransfers: offer.selfTransfers,
      });
      const brandDeltaCents = offer.brandEquivalentFareDeltaBySegment?.[segIndex] ?? 0n;
      const brandTerm =
        brandDeltaCents !== 0n
          ? mulDivRoundHalfAwayFromZero(
              SEGMENT_COEFFICIENTS[cohort.segment].alphaCost,
              brandDeltaCents,
              computeReferenceFareCents(fallbackDirectDist),
            )
          : 0n;
      if (offer.cabinClass !== undefined || brandTerm !== 0n) {
        const benefit =
          offer.cabinClass !== undefined
            ? computeCabinUtilityCostAdjustment(
                cohort.segment,
                offer.cabinClass,
                offer.cabinComfortBps ?? 10_000,
              )
            : 0n;
        const adjusted = rawCost + brandTerm - benefit;
        generalizedCost = asCostFixed(adjusted < 0n ? 0n : adjusted);
      } else {
        generalizedCost = rawCost;
      }
    }

    const candidate: ScoredCandidateItinerary = { offer, generalizedCost };
    const physKey =
      offer.physLegsKey ??
      (legs.length === 1 ? (legs[0] ?? offer.id) : legs.join('>'));
    const existing = bestByPhysLegs.get(physKey);
    if (!existing) {
      bestByPhysLegs.set(physKey, candidate);
      continue;
    }

    let replace: boolean;
    if (generalizedCost !== existing.generalizedCost) {
      replace = generalizedCost < existing.generalizedCost;
    } else {
      const rankNew = offer.tierRank ?? getConnectionTierRank(offer.connectionKinds);
      const rankOld =
        existing.offer.tierRank ?? getConnectionTierRank(existing.offer.connectionKinds);
      if (rankNew !== rankOld) {
        replace = rankNew < rankOld;
      } else {
        replace = compareCodepoint(offer.id, existing.offer.id) < 0;
      }
    }
    if (replace) {
      bestByPhysLegs.set(physKey, candidate);
    }
  }

  if (bestByPhysLegs.size === 0) {
    return [];
  }

  const scored = [...bestByPhysLegs.values()];
  scored.sort((a, b) => {
    if (a.generalizedCost !== b.generalizedCost) {
      return a.generalizedCost < b.generalizedCost ? -1 : 1;
    }
    return compareCodepoint(a.offer.id, b.offer.id);
  });

  return scored.length > maxK ? scored.slice(0, maxK) : scored;
}

/**
 * Exhaustive un-cached reference candidate enumerator (recomputing full `computeItineraryGeneralizedCost`
 * and linear departure scan), preserved for M5-A differential equivalence tests.
 */
export function enumerateCohortCandidatesReference(params: {
  readonly cohort: DemandCohort;
  readonly pool: EpochItineraryPool;
  readonly remainingSeatsAtRoundStart: ReadonlyMap<OccurrenceId, number>;
  readonly catalog: CatalogIndex;
  readonly maxCandidates?: number;
}): ScoredCandidateItinerary[] {
  const { cohort, pool, remainingSeatsAtRoundStart, catalog } = params;
  const maxK = params.maxCandidates ?? MAX_CANDIDATES_PER_COHORT;
  const odKey = `${cohort.originId}:${cohort.destinationId}`;
  const offers = pool.byOdKey.get(odKey);
  if (!offers || offers.length === 0) return [];
  const origin = catalog.airports.get(cohort.originId);
  const destination = catalog.airports.get(cohort.destinationId);
  if (!origin || !destination) return [];
  const directDistanceMeters = catalog.getPairDistanceMeters(cohort.originId, cohort.destinationId);

  const bestByPhysLegs = new Map<string, ScoredCandidateItinerary>();
  for (const offer of offers) {
    if (
      offer.departureMinute < cohort.minEligibleDepartureMinute ||
      offer.departureMinute > cohort.maxEligibleDepartureMinute
    ) {
      continue;
    }
    if (
      (offer.legSlotKeys ?? offer.legOccurrenceIds).some(
        (occId) => (remainingSeatsAtRoundStart.get(occId) ?? 0) <= 0,
      )
    ) {
      continue;
    }
    const rawCost = computeItineraryGeneralizedCost({
      segment: cohort.segment,
      fareCents: offer.totalFareCents,
      directDistanceMeters,
      elapsedMinutes: offer.elapsedMinutes,
      departureMinute: offer.departureMinute,
      arrivalMinute: offer.arrivalMinute,
      utcAnchorMinute: cohort.utcAnchorMinute,
      originUtcOffsetMinutes: origin.utcOffsetMinutes,
      destinationUtcOffsetMinutes: destination.utcOffsetMinutes,
      stops: offer.stops,
      selfTransfers: offer.selfTransfers,
    });
    const segIndex = cohort.segment === 'leisure' ? 0 : cohort.segment === 'business' ? 1 : 2;
    const brandDeltaCents = offer.brandEquivalentFareDeltaBySegment?.[segIndex] ?? 0n;
    const brandTerm =
      brandDeltaCents !== 0n
        ? mulDivRoundHalfAwayFromZero(
            SEGMENT_COEFFICIENTS[cohort.segment].alphaCost,
            brandDeltaCents,
            computeReferenceFareCents(directDistanceMeters),
          )
        : 0n;
    const generalizedCost =
      offer.cabinClass !== undefined || brandTerm !== 0n
        ? (() => {
            const benefit =
              offer.cabinClass !== undefined
                ? computeCabinUtilityCostAdjustment(
                    cohort.segment,
                    offer.cabinClass,
                    offer.cabinComfortBps ?? 10_000,
                  )
                : 0n;
            const adjusted = rawCost + brandTerm - benefit;
            return asCostFixed(adjusted < 0n ? 0n : adjusted);
          })()
        : rawCost;
    const physKey = offer.physLegsKey ?? offer.legOccurrenceIds.join('>');
    const existing = bestByPhysLegs.get(physKey);
    if (!existing) {
      bestByPhysLegs.set(physKey, { offer, generalizedCost });
      continue;
    }
    const rankNew = getConnectionTierRank(offer.connectionKinds);
    const rankOld = getConnectionTierRank(existing.offer.connectionKinds);
    const replace =
      generalizedCost !== existing.generalizedCost
        ? generalizedCost < existing.generalizedCost
        : rankNew !== rankOld
          ? rankNew < rankOld
          : compareCodepoint(offer.id, existing.offer.id) < 0;
    if (replace) {
      bestByPhysLegs.set(physKey, { offer, generalizedCost });
    }
  }
  const scored = [...bestByPhysLegs.values()].sort((a, b) =>
    a.generalizedCost !== b.generalizedCost
      ? a.generalizedCost < b.generalizedCost
        ? -1
        : 1
      : compareCodepoint(a.offer.id, b.offer.id),
  );
  return scored.slice(0, maxK);
}

export interface PackedCohortCandidateAlternative {
  readonly id: string;
  readonly nestOwnerAirlineId: AirlineId;
  readonly generalizedCost: CostFixed;
  readonly legOccurrenceIds: readonly OccurrenceId[];
  readonly legOccDenseIndices: readonly number[];
  readonly offer: CandidateItineraryOffer;
}

const EMPTY_PACKED_ALTERNATIVES: readonly PackedCohortCandidateAlternative[] = [];
const GAMMA_COST_BY_SEG_CODE: readonly [CostFixed, CostFixed, CostFixed] = [
  SEGMENT_COEFFICIENTS.leisure.gammaCost,
  SEGMENT_COEFFICIENTS.business.gammaCost,
  SEGMENT_COEFFICIENTS.premium.gammaCost,
];

/**
 * Zero-string, `Int32Array`-seat-indexed candidate enumerator for `allocateBookingEpoch`.
 * Produces the exact bit-identical candidate sequence as `enumerateCohortCandidates` while
 * avoiding per-cohort string concatenation, `Map` allocation, and wrapper array remapping.
 */
export function enumerateOffersForPackedCohort(params: {
  readonly offers: readonly CandidateItineraryOffer[] | undefined;
  readonly segCode: 0 | 1 | 2;
  readonly utcAnchorMinuteNum: number;
  readonly minDepNum: number;
  readonly maxDepNum: number;
  readonly roundStartSeats: Int32Array;
  readonly scratchByPhysLegs: Map<string, PackedCohortCandidateAlternative>;
  readonly maxCandidates?: number;
}): readonly PackedCohortCandidateAlternative[] {
  const {
    offers,
    segCode,
    utcAnchorMinuteNum,
    minDepNum,
    maxDepNum,
    roundStartSeats,
    scratchByPhysLegs,
  } = params;
  if (!offers || offers.length === 0) {
    return EMPTY_PACKED_ALTERNATIVES;
  }

  const startIdx = lowerBoundOffersByDeparture(offers, minDepNum);
  if (startIdx >= offers.length) {
    return EMPTY_PACKED_ALTERNATIVES;
  }
  const firstDep = offers[startIdx]?.departureMinute ?? maxDepNum + 1;
  if (firstDep > maxDepNum) {
    return EMPTY_PACKED_ALTERNATIVES;
  }

  const maxK = params.maxCandidates ?? MAX_CANDIDATES_PER_COHORT;
  const gammaCost = GAMMA_COST_BY_SEG_CODE[segCode];
  scratchByPhysLegs.clear();

  for (let i = startIdx; i < offers.length; i += 1) {
    const offer = offers[i];
    if (!offer) continue;
    const depNum = Number(offer.departureMinute);
    if (depNum > maxDepNum) {
      break;
    }

    const denseLegs = offer.legOccDenseIndices;
    if (!denseLegs) continue;
    let hasOpenCapacity = true;
    for (let l = 0; l < denseLegs.length; l += 1) {
      const dIdx = denseLegs[l];
      if (dIdx === undefined || (roundStartSeats[dIdx] ?? 0) <= 0) {
        hasOpenCapacity = false;
        break;
      }
    }
    if (!hasOpenCapacity) {
      continue;
    }

    const preBase = offer.baseCostBySegment?.[segCode];
    if (preBase === undefined) {
      continue;
    }
    const dispMinutes = Math.abs(depNum - utcAnchorMinuteNum);
    const dispTerm = mulDivRoundHalfAwayFromZero(gammaCost, BigInt(dispMinutes), 240n);
    const generalizedCost = asCostFixed(preBase + dispTerm);

    const physKey =
      offer.physLegsKey ??
      (offer.legOccurrenceIds.length === 1
        ? (offer.legOccurrenceIds[0] ?? offer.id)
        : offer.legOccurrenceIds.join('>'));
    const existing = scratchByPhysLegs.get(physKey);

    if (!existing) {
      scratchByPhysLegs.set(physKey, {
        id: offer.id,
        nestOwnerAirlineId: offer.nestOwnerAirlineId,
        generalizedCost,
        legOccurrenceIds: offer.legOccurrenceIds,
        legOccDenseIndices: denseLegs,
        offer,
      });
      continue;
    }

    let replace: boolean;
    if (generalizedCost !== existing.generalizedCost) {
      replace = generalizedCost < existing.generalizedCost;
    } else {
      const rankNew = offer.tierRank ?? getConnectionTierRank(offer.connectionKinds);
      const rankOld =
        existing.offer.tierRank ?? getConnectionTierRank(existing.offer.connectionKinds);
      if (rankNew !== rankOld) {
        replace = rankNew < rankOld;
      } else {
        replace = compareCodepoint(offer.id, existing.offer.id) < 0;
      }
    }

    if (replace) {
      scratchByPhysLegs.set(physKey, {
        id: offer.id,
        nestOwnerAirlineId: offer.nestOwnerAirlineId,
        generalizedCost,
        legOccurrenceIds: offer.legOccurrenceIds,
        legOccDenseIndices: denseLegs,
        offer,
      });
    }
  }

  if (scratchByPhysLegs.size === 0) {
    return EMPTY_PACKED_ALTERNATIVES;
  }

  const scored = [...scratchByPhysLegs.values()];
  scratchByPhysLegs.clear();

  if (scored.length > 1) {
    scored.sort((a, b) => {
      if (a.generalizedCost !== b.generalizedCost) {
        return a.generalizedCost < b.generalizedCost ? -1 : 1;
      }
      return compareCodepoint(a.id, b.id);
    });
  }

  return scored.length > maxK ? scored.slice(0, maxK) : scored;
}

export function toPassengerItineraryState(
  offer: CandidateItineraryOffer,
): PassengerItineraryState {
  return {
    id: offer.id,
    nestOwnerAirlineId: offer.nestOwnerAirlineId,
    legOccurrenceIds: [...offer.legOccurrenceIds],
    connectionKinds: [...offer.connectionKinds],
    totalFareCents: offer.totalFareCents,
    departureMinute: offer.departureMinute,
    arrivalMinute: offer.arrivalMinute,
    ...(offer.cabinClass !== undefined ? { cabinClass: offer.cabinClass } : {}),
  };
}
