import {
  asCostFixed,
  asUtcOffsetMinutes,
  compareCodepoint,
  mulDivRoundHalfAwayFromZero,
  simMinuteToLocalParts,
  type AircraftId,
  type AirlineId,
  type AirportFixture,
  type AirportId,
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
import type {
  ConnectionKind,
  PassengerItineraryState,
  PassengerSegment,
  ScheduledLegState,
  WorldState,
} from '../world/index.js';

export const MAX_CANDIDATES_PER_COHORT = 20;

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
  /** Dense integer occurrence indices (`0..poolOccurrenceIds.length-1`) for O(1) `Int32Array` seat checks. */
  readonly legOccDenseIndices?: readonly number[];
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
  /** Dense occurrence ID table aligned to `CandidateItineraryOffer.legOccDenseIndices`. */
  readonly poolOccurrenceIds?: readonly OccurrenceId[];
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
  readonly legServiceIds: readonly ServiceId[];
  readonly internalConnectionKinds: readonly ConnectionKind[];
  readonly unitFareCents: bigint;
  readonly flownDistanceMeters: number;
  readonly departureMinute: SimMinute;
  readonly arrivalMinute: SimMinute;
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

  const computeForSeg = (seg: PassengerSegment): CostFixed => {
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
    return asCostFixed(
      fareTerm + timeTerm + stopsTerm + selfTransferTerm + depPenalty + arrPenalty,
    );
  };

  return [
    computeForSeg('leisure'),
    computeForSeg('business'),
    computeForSeg('premium'),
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
}): EpochItineraryPool {
  const { state, catalog, bookingEpochMinute, maxDepartureSearchMinute, onlyOdKeys } = params;
  const allowTransfers = params.allowTransfers ?? true;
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
  if (onlyOdKeys) {
    onlyOdCellSet = new Set<number>();
    for (const pairKey of onlyOdKeys) {
      const sep = pairKey.indexOf(':');
      if (sep <= 0) continue;
      const oIdx = catalog.airportIndexById.get(pairKey.slice(0, sep) as AirportId);
      const dIdx = catalog.airportIndexById.get(pairKey.slice(sep + 1) as AirportId);
      if (oIdx !== undefined && dIdx !== undefined && oIdx !== dIdx) {
        onlyOdCellSet.add(oIdx * A + dIdx);
      }
    }
  }

  interface PhysLegSlot {
    zeroSelf?: CandidateItineraryOffer;
    oneSelf?: CandidateItineraryOffer;
  }
  const byOdCellAndPhysLegs = new Map<number, Map<string, PhysLegSlot>>();

  const isBetterSameSelfTransfer = (
    challenger: CandidateItineraryOffer,
    incumbent: CandidateItineraryOffer,
  ): boolean => {
    if (challenger.totalFareCents !== incumbent.totalFareCents) {
      return challenger.totalFareCents < incumbent.totalFareCents;
    }
    const rankC = challenger.tierRank ?? getConnectionTierRank(challenger.connectionKinds);
    const rankI = incumbent.tierRank ?? getConnectionTierRank(incumbent.connectionKinds);
    if (rankC !== rankI) {
      return rankC < rankI;
    }
    return compareCodepoint(challenger.id, incumbent.id) < 0;
  };

  const addOfferForCell = (odCell: number, offer: CandidateItineraryOffer): void => {
    if (onlyOdCellSet && !onlyOdCellSet.has(odCell)) {
      return;
    }
    let odMap = byOdCellAndPhysLegs.get(odCell);
    if (!odMap) {
      odMap = new Map<string, PhysLegSlot>();
      byOdCellAndPhysLegs.set(odCell, odMap);
    }
    const physKey =
      offer.physLegsKey ??
      (offer.legOccurrenceIds.length === 1
        ? (offer.legOccurrenceIds[0] ?? offer.id)
        : offer.legOccurrenceIds.join('>'));
    let slot = odMap.get(physKey);
    if (!slot) {
      slot = {};
      odMap.set(physKey, slot);
    }

    if (offer.selfTransfers === 0) {
      if (!slot.zeroSelf || isBetterSameSelfTransfer(offer, slot.zeroSelf)) {
        slot.zeroSelf = offer;
      }
      if (slot.oneSelf && slot.oneSelf.totalFareCents >= slot.zeroSelf.totalFareCents) {
        delete slot.oneSelf;
      }
    } else {
      if (slot.zeroSelf && offer.totalFareCents >= slot.zeroSelf.totalFareCents) {
        return;
      }
      if (!slot.oneSelf || isBetterSameSelfTransfer(offer, slot.oneSelf)) {
        slot.oneSelf = offer;
      }
    }
  };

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

  const occurrencesByAircraft = new Map<string, ScheduledLegState[]>();
  const aircraftIdsByFirstService = new Map<string, Set<string>>();
  for (const occ of allFutureOccurrences) {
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

  const allUnits: FlightUnit[] = [];
  const unitEdgeList: [number, number][] = [];

  // 1. Nonstop units (including local submarkets on multi-leg rotations).
  for (const occ of allFutureOccurrences) {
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
    const offerId = `itin:ns:${occ.id}`;
    const airlineIdx = airlineIndexById.get(occ.operatingAirlineId) ?? -1;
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
      legOccurrenceIds: [occ.id],
      legServiceIds: [occ.serviceId],
      internalConnectionKinds: [],
      unitFareCents: service.fareCents,
      flownDistanceMeters: distMeters,
      departureMinute: occ.departureMinute,
      arrivalMinute: occ.arrivalMinute,
    };
    allUnits.push(unit);
    unitEdgeList.push([oIdx, dIdx]);

    if (occ.departureMinute <= maxDepartureSearchMinute) {
      addOfferForCell(oIdx * A + dIdx, {
        id: offerId,
        nestOwnerAirlineId: occ.operatingAirlineId,
        originId: occ.originId,
        destinationId: occ.destinationId,
        legOccurrenceIds: [occ.id],
        legServiceIds: [occ.serviceId],
        connectionKinds: [],
        totalFareCents: service.fareCents,
        departureMinute: occ.departureMinute,
        arrivalMinute: occ.arrivalMinute,
        elapsedMinutes: occ.arrivalMinute - occ.departureMinute,
        stops: 0,
        selfTransfers: 0,
        ticketUnits: [{ legCount: 1, unitFareCents: service.fareCents }],
        physLegsKey: occ.id,
        tierRank: 0,
      });
    }
  }

  // 2. Marketed contiguous same-aircraft ThroughService units (2 or more legs),
  //    indexed directly by `ts.legServiceIds[0]` to avoid scanning unrelated aircraft at Tier L!
  const throughServiceIds = Object.keys(state.throughServices).sort(compareCodepoint);
  for (const tsKey of throughServiceIds) {
    const ts = state.throughServices[tsKey];
    if (!ts || ts.legServiceIds.length < 2) {
      continue;
    }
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

        const offerId = `itin:ts:${ts.id}:${first.id}`;
        const legOccurrenceIds = chain.map((l) => l.id);
        const legServiceIds = chain.map((l) => l.serviceId);
        const internalConnectionKinds = new Array<ConnectionKind>(legCount - 1).fill('through');
        const physKey = legOccurrenceIds.join('>');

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
          legServiceIds,
          internalConnectionKinds,
          unitFareCents: ts.fareCents,
          flownDistanceMeters,
          departureMinute: first.departureMinute,
          arrivalMinute: last.arrivalMinute,
        };
        allUnits.push(unit);
        unitEdgeList.push([firstOriginIdx, lastDestIdx]);

        if (first.departureMinute <= maxDepartureSearchMinute) {
          addOfferForCell(firstOriginIdx * A + lastDestIdx, {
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
            ticketUnits: [{ legCount, unitFareCents: ts.fareCents }],
            physLegsKey: physKey,
            tierRank: 0,
          });
        }
      }
    }
  }

  // Compute compact 2-hop bitset reachability across dense airport indices 0..A-1.
  const graphReachability = computeEpoch2HopReachabilityBitsets({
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
      if (unit.departureMinute <= maxDepartureSearchMinute) {
        let inList = inboundByHubIdx.get(unit.destinationIndex);
        if (!inList) {
          inList = [];
          inboundByHubIdx.set(unit.destinationIndex, inList);
        }
        inList.push(unit);
      }
      let outList = rawOutboundByHubIdx.get(unit.originIndex);
      if (!outList) {
        outList = [];
        rawOutboundByHubIdx.set(unit.originIndex, outList);
      }
      outList.push(unit);
    }

    const outboundIndexByHubIdx = new Map<
      number,
      { readonly units: readonly FlightUnit[]; readonly depMinutes: readonly number[] }
    >();
    for (const [hubIdx, outUnits] of rawOutboundByHubIdx.entries()) {
      outUnits.sort((a, b) =>
        a.departureMinute !== b.departureMinute
          ? Number(a.departureMinute) - Number(b.departureMinute)
          : compareCodepoint(a.unitKey, b.unitKey),
      );
      outboundIndexByHubIdx.set(hubIdx, {
        units: outUnits,
        depMinutes: outUnits.map((u) => Number(u.departureMinute)),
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

          const combinedLegs = [...unit1.legOccurrenceIds, ...unit2.legOccurrenceIds];
          const combinedServices = [...unit1.legServiceIds, ...unit2.legServiceIds];
          const combinedFareCents = unit1.unitFareCents + unit2.unitFareCents;
          const stops = combinedLegs.length - 1;
          const physKey = combinedLegs.join('>');

          if (protectedKind !== null) {
            const prefix = protectedKind === 'same-airline' ? 'sa' : 'pt';
            const connectionKinds: ConnectionKind[] = [
              ...unit1.internalConnectionKinds,
              protectedKind,
              ...unit2.internalConnectionKinds,
            ];
            addOfferForCell(odCell, {
              id: `itin:${prefix}:${unit1.unitKey}>${unit2.unitKey}`,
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
              ticketUnits: [
                {
                  legCount: combinedLegs.length,
                  unitFareCents: combinedFareCents,
                },
              ],
              physLegsKey: physKey,
              tierRank: protectedKind === 'same-airline' ? 1 : 2,
            });
          } else if (
            layover >= windows.minSelfMinutes &&
            layover <= windows.maxSelfMinutes
          ) {
            const connectionKinds: ConnectionKind[] = [
              ...unit1.internalConnectionKinds,
              'self-transfer',
              ...unit2.internalConnectionKinds,
            ];
            addOfferForCell(odCell, {
              id: `itin:st:${unit1.unitKey}>${unit2.unitKey}`,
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
              ticketUnits: [
                {
                  legCount: unit1.legOccurrenceIds.length,
                  unitFareCents: unit1.unitFareCents,
                },
                {
                  legCount: unit2.legOccurrenceIds.length,
                  unitFareCents: unit2.unitFareCents,
                },
              ],
              physLegsKey: physKey,
              tierRank: 3,
            });
          }
        }
      }
    }
  }

  // Sort reachable OD cells in ascending integer order (which equals canonical (originId, destinationId) order!)
  // and precompute segment-invariant base generalized cost ONCE on each surviving deduplicated offer.
  const sortedOdCells = [...byOdCellAndPhysLegs.keys()].sort((a, b) => a - b);
  const byOdKey = new Map<string, readonly CandidateItineraryOffer[]>();
  const byOdCell = new Map<number, readonly CandidateItineraryOffer[]>();
  const poolOccurrenceIds: OccurrenceId[] = [];
  const denseIdxByOccId = new Map<OccurrenceId, number>();
  const resolveDenseOccIdx = (occId: OccurrenceId): number => {
    const existing = denseIdxByOccId.get(occId);
    if (existing !== undefined) {
      return existing;
    }
    const next = poolOccurrenceIds.length;
    poolOccurrenceIds.push(occId);
    denseIdxByOccId.set(occId, next);
    return next;
  };
  const reachableOdPairKeys = new Set<string>();
  const reachableCells: number[] = [];

  for (const odCell of sortedOdCells) {
    const physMap = byOdCellAndPhysLegs.get(odCell);
    if (!physMap) continue;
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

    const offers: CandidateItineraryOffer[] = [];
    const pushWithBaseCost = (rawOffer: CandidateItineraryOffer): void => {
      offers.push({
        ...rawOffer,
        baseCostBySegment: precomputeOfferSegmentBaseCosts({
          offer: rawOffer,
          referenceFareCents,
          denomDirectMinutesBig,
          originOffset,
          destOffset,
        }),
        legOccDenseIndices: rawOffer.legOccurrenceIds.map(resolveDenseOccIdx),
      });
    };

    for (const slot of physMap.values()) {
      if (slot.zeroSelf) {
        pushWithBaseCost(slot.zeroSelf);
      }
      if (slot.oneSelf) {
        pushWithBaseCost(slot.oneSelf);
      }
    }

    offers.sort((a, b) =>
      a.departureMinute !== b.departureMinute
        ? Number(a.departureMinute) - Number(b.departureMinute)
        : compareCodepoint(a.id, b.id),
    );
    if (offers.length > 0) {
      const odKey = `${origin.id}:${dest.id}`;
      byOdKey.set(odKey, offers);
      byOdCell.set(odCell, offers);
      reachableOdPairKeys.add(odKey);
      reachableCells.push(odCell);
    }
  }

  return {
    bookingEpochMinute,
    byOdKey,
    byOdCell,
    poolOccurrenceIds,
    reachableOdPairKeys,
    reachableOdIndices: Uint32Array.from(reachableCells),
    graphReachability,
  };
}

const MAX_CACHED_EPOCH_POOLS = 12;
const epochItineraryPoolCache = new Map<string, EpochItineraryPool>();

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
  }

  const acParts: string[] = [];
  for (const acId of [...usedAircraftIds].sort(compareCodepoint)) {
    const ac = state.fleet[acId];
    if (!ac) continue;
    acParts.push(
      `${ac.id}|${ac.ownerAirlineId}|${ac.typeId}|${ac.lifecycle}|${String(ac.retirementEffectiveMinute ?? '')}`,
    );
  }

  const svcParts: string[] = [];
  for (const svcId of [...usedServiceIds].sort(compareCodepoint)) {
    const svc = state.services[svcId];
    if (!svc) continue;
    const histTag = svc.fareHistory
      .map((h) => `${h.fareCents.toString()}@${String(h.effectiveAtMinute)}`)
      .join(',');
    svcParts.push(
      `${svc.id}|${svc.airlineId}|${svc.originId}|${svc.destinationId}|${svc.fareCents.toString()}|${svc.lifecycle}|${String(svc.discontinueEffectiveMinute ?? '')}|${histTag}`,
    );
  }

  const tsParts: string[] = [];
  for (const tsId of Object.keys(state.throughServices).sort(compareCodepoint)) {
    const ts = state.throughServices[tsId];
    if (!ts || !ts.legServiceIds.every((id) => usedServiceIds.has(id))) continue;
    const histTag = ts.fareHistory
      .map((h) => `${h.fareCents.toString()}@${String(h.effectiveAtMinute)}`)
      .join(',');
    tsParts.push(
      `${ts.id}|${ts.airlineId}|${ts.legServiceIds.join('>')}|${ts.fareCents.toString()}|${ts.lifecycle}|${String(ts.discontinueEffectiveMinute ?? '')}|${histTag}`,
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

  const digest = sha256Hex(
    [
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
    ].join('\n'),
  );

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

  const built = buildEpochItineraryPool(params);
  const withKey: EpochItineraryPool = {
    ...built,
    cacheKey,
  };

  if (epochItineraryPoolCache.size >= MAX_CACHED_EPOCH_POOLS) {
    const oldest = epochItineraryPoolCache.keys().next().value;
    if (oldest !== undefined) {
      epochItineraryPoolCache.delete(oldest);
    }
  }
  epochItineraryPoolCache.set(cacheKey, withKey);
  return { pool: withKey, cacheHit: false };
}

export function clearEpochItineraryPoolCacheForTesting(): void {
  epochItineraryPoolCache.clear();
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
    for (let l = 0; l < legs.length; l += 1) {
      const occId = legs[l];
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
      generalizedCost = computeItineraryGeneralizedCost({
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
    if (offer.legOccurrenceIds.some((occId) => (remainingSeatsAtRoundStart.get(occId) ?? 0) <= 0)) {
      continue;
    }
    const generalizedCost = computeItineraryGeneralizedCost({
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
    const physKey = offer.legOccurrenceIds.join('>');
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
  };
}
