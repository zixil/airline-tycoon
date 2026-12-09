import {
  compareCodepoint,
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
  computeItineraryGeneralizedCost,
  type DemandCohort,
} from '../demand/index.js';
import { compareOccurrences } from '../fleet/schedule.js';
import type { CatalogIndex } from '../network/catalog.js';
import {
  canonicalizeAirlinePair,
  isPartnershipActiveAt,
} from '../network/partnerships.js';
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
  ScheduledLegState,
  WorldState,
} from '../world/index.js';

export const MAX_CANDIDATES_PER_COHORT = 20;

export const DEFAULT_MIN_PROTECTED_TRANSFER_MINUTES = 45;
export const DEFAULT_MAX_PROTECTED_TRANSFER_MINUTES = 360;
export const DEFAULT_MIN_SELF_TRANSFER_MINUTES = 120;
export const DEFAULT_MAX_SELF_TRANSFER_MINUTES = 360;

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
}

export interface ScoredCandidateItinerary {
  readonly offer: CandidateItineraryOffer;
  readonly generalizedCost: CostFixed;
}

export interface EpochItineraryPool {
  readonly bookingEpochMinute: SimMinute;
  readonly byOdKey: ReadonlyMap<string, readonly CandidateItineraryOffer[]>;
  readonly reachableOdPairKeys: ReadonlySet<string>;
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
  readonly firstAircraftId: AircraftId;
  readonly lastAircraftId: AircraftId;
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly visitedAirports: readonly AirportId[];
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

function hasDisjointContinuationAirports(
  firstVisited: readonly AirportId[],
  secondVisited: readonly AirportId[],
): boolean {
  // firstVisited = [A_0, ..., X], secondVisited = [X, B_1, ..., B_k].
  // Disjoint iff no B_j (j >= 1) appears anywhere in firstVisited.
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

function isWithinDetourBound(
  flownDistanceMeters: number,
  directDistanceMeters: DistanceMeters,
): boolean {
  return (
    BigInt(flownDistanceMeters) * MAX_THROUGH_DETOUR_DENOMINATOR <=
    BigInt(directDistanceMeters) * MAX_THROUGH_DETOUR_NUMERATOR
  );
}

/**
 * Indexes all schedule- and cutoff-eligible nonstop, marketed contiguous same-aircraft
 * ThroughService (`>= 2` legs), and (when `allowTransfers !== false`) bounded 1-transfer
 * connecting itinerary offers (`same-airline`, active bilateral `partner`, and independent
 * `self-transfer`) for a booking epoch using time-indexed arrival/departure lists at each
 * intermediate airport `X`.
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

  // Within a single `(physicalLegKey, selfTransfers)` bucket, `departureMinute`, `arrivalMinute`,
  // `elapsedMinutes`, `stops`, and `selfTransfers` are identical for all segments, so lowest
  // `totalFareCents` -> best `connectionTierRank` -> canonical `id` strictly dominates across all segments.
  // Between `selfTransfers = 0` and `selfTransfers = 1` on the same `physicalLegKey`, we retain the
  // `selfTransfers = 1` offer only if its `totalFareCents` is strictly cheaper than the `selfTransfers = 0`
  // offer (resolved per segment in `enumerateCohortCandidates`).
  interface PhysLegSlot {
    zeroSelf?: CandidateItineraryOffer;
    oneSelf?: CandidateItineraryOffer;
  }
  const byOdAndPhysLegs = new Map<string, Map<string, PhysLegSlot>>();

  const isBetterSameSelfTransfer = (
    challenger: CandidateItineraryOffer,
    incumbent: CandidateItineraryOffer,
  ): boolean => {
    if (challenger.totalFareCents !== incumbent.totalFareCents) {
      return challenger.totalFareCents < incumbent.totalFareCents;
    }
    const rankC = getConnectionTierRank(challenger.connectionKinds);
    const rankI = getConnectionTierRank(incumbent.connectionKinds);
    if (rankC !== rankI) {
      return rankC < rankI;
    }
    return compareCodepoint(challenger.id, incumbent.id) < 0;
  };

  const addOffer = (offer: CandidateItineraryOffer): void => {
    const odKey = `${offer.originId}:${offer.destinationId}`;
    if (onlyOdKeys && !onlyOdKeys.has(odKey)) {
      return;
    }
    let odMap = byOdAndPhysLegs.get(odKey);
    if (!odMap) {
      odMap = new Map<string, PhysLegSlot>();
      byOdAndPhysLegs.set(odKey, odMap);
    }
    const physKey = offer.legOccurrenceIds.join('>');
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
  for (const occ of allFutureOccurrences) {
    const list = occurrencesByAircraft.get(occ.aircraftId) ?? [];
    list.push(occ);
    occurrencesByAircraft.set(occ.aircraftId, list);
  }

  const allUnits: FlightUnit[] = [];

  // 1. Nonstop units (including local submarkets on multi-leg rotations).
  for (const occ of allFutureOccurrences) {
    if (occ.capacity - occ.reservedSeats <= 0) {
      continue;
    }
    if (occ.originId === occ.destinationId) {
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

    const distMeters = catalog.getPairDistanceMeters(occ.originId, occ.destinationId);
    const offerId = `itin:ns:${occ.id}`;
    const unit: FlightUnit = {
      unitKey: occ.id,
      offerId,
      airlineId: occ.operatingAirlineId,
      firstAircraftId: occ.aircraftId,
      lastAircraftId: occ.aircraftId,
      originId: occ.originId,
      destinationId: occ.destinationId,
      visitedAirports: [occ.originId, occ.destinationId],
      legOccurrenceIds: [occ.id],
      legServiceIds: [occ.serviceId],
      internalConnectionKinds: [],
      unitFareCents: service.fareCents,
      flownDistanceMeters: distMeters,
      departureMinute: occ.departureMinute,
      arrivalMinute: occ.arrivalMinute,
    };
    allUnits.push(unit);

    if (occ.departureMinute <= maxDepartureSearchMinute) {
      addOffer({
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
      });
    }
  }

  // 2. Marketed contiguous same-aircraft ThroughService units (2 or more legs).
  const throughServiceIds = Object.keys(state.throughServices).sort(compareCodepoint);
  for (const tsKey of throughServiceIds) {
    const ts = state.throughServices[tsKey];
    if (!ts || ts.legServiceIds.length < 2) {
      continue;
    }
    const legCount = ts.legServiceIds.length;

    for (const [aircraftIdStr, acLegs] of occurrencesByAircraft.entries()) {
      const aircraft = state.fleet[aircraftIdStr];
      if (!aircraft || aircraft.ownerAirlineId !== ts.airlineId || aircraft.lifecycle === 'sold') {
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

        const chain: ScheduledLegState[] = [];
        const visitedAirports: AirportId[] = [first.originId];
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
          if (visitedAirports.includes(occ.destinationId)) {
            valid = false;
            break;
          }
          visitedAirports.push(occ.destinationId);
          flownDistanceMeters += catalog.getPairDistanceMeters(occ.originId, occ.destinationId);
          chain.push(occ);
        }

        if (!valid) {
          continue;
        }

        const last = chain[chain.length - 1];
        if (!last) continue;

        const elapsedMinutes = last.arrivalMinute - first.departureMinute;
        if (elapsedMinutes <= 0 || elapsedMinutes > MAX_THROUGH_ELAPSED_MINUTES) {
          continue;
        }

        const directDistanceMeters = catalog.getPairDistanceMeters(
          first.originId,
          last.destinationId,
        );
        if (!isWithinDetourBound(flownDistanceMeters, directDistanceMeters)) {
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

        const unit: FlightUnit = {
          unitKey: `ts:${ts.id}:${first.id}`,
          offerId,
          airlineId: ts.airlineId,
          firstAircraftId: aircraft.id,
          lastAircraftId: aircraft.id,
          originId: first.originId,
          destinationId: last.destinationId,
          visitedAirports,
          legOccurrenceIds,
          legServiceIds,
          internalConnectionKinds,
          unitFareCents: ts.fareCents,
          flownDistanceMeters,
          departureMinute: first.departureMinute,
          arrivalMinute: last.arrivalMinute,
        };
        allUnits.push(unit);

        if (first.departureMinute <= maxDepartureSearchMinute) {
          addOffer({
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
          });
        }
      }
    }
  }

  // 3. Time-indexed bounded 1-transfer connections across carriers at each intermediate airport X.
  if (allowTransfers && allUnits.length > 1) {
    // Precompute active bilateral partner pairs for O(1) nontransitive lookup during epoch indexing.
    const activePartnerPairs = new Set<string>();
    for (const p of Object.values(state.partnerships)) {
      if (isPartnershipActiveAt(p, bookingEpochMinute)) {
        activePartnerPairs.add(`${p.airlineAId}:${p.airlineBId}`);
      }
    }
    const areActivePartners = (a1: AirlineId, a2: AirlineId): boolean => {
      if (a1 === a2) return false;
      const [lo, hi] = canonicalizeAirlinePair(a1, a2);
      return activePartnerPairs.has(`${lo}:${hi}`);
    };

    const inboundByAirport = new Map<AirportId, FlightUnit[]>();
    const rawOutboundByAirport = new Map<AirportId, FlightUnit[]>();

    for (const unit of allUnits) {
      if (unit.departureMinute <= maxDepartureSearchMinute) {
        const inList = inboundByAirport.get(unit.destinationId) ?? [];
        inList.push(unit);
        inboundByAirport.set(unit.destinationId, inList);
      }
      const outList = rawOutboundByAirport.get(unit.originId) ?? [];
      outList.push(unit);
      rawOutboundByAirport.set(unit.originId, outList);
    }

    const outboundIndexByAirport = new Map<
      AirportId,
      { readonly units: readonly FlightUnit[]; readonly depMinutes: readonly number[] }
    >();
    for (const [hubId, outUnits] of rawOutboundByAirport.entries()) {
      outUnits.sort((a, b) =>
        a.departureMinute !== b.departureMinute
          ? Number(a.departureMinute) - Number(b.departureMinute)
          : compareCodepoint(a.unitKey, b.unitKey),
      );
      outboundIndexByAirport.set(hubId, {
        units: outUnits,
        depMinutes: outUnits.map((u) => Number(u.departureMinute)),
      });
    }

    const sortedHubs = [...inboundByAirport.keys()].sort(compareCodepoint);
    for (const hubId of sortedHubs) {
      const inboundUnits = inboundByAirport.get(hubId);
      const outboundIndex = outboundIndexByAirport.get(hubId);
      const hubAirport = catalog.airports.get(hubId);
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

          if (unit1.originId === unit2.destinationId) {
            continue;
          }

          if (onlyOdKeys && !onlyOdKeys.has(`${unit1.originId}:${unit2.destinationId}`)) {
            continue;
          }

          const elapsedMinutes = Number(unit2.arrivalMinute) - dep1;
          if (elapsedMinutes <= 0 || elapsedMinutes > MAX_THROUGH_ELAPSED_MINUTES) {
            continue;
          }

          // No repeated airports across the entire combined physical leg sequence.
          if (!hasDisjointContinuationAirports(unit1.visitedAirports, unit2.visitedAirports)) {
            continue;
          }

          // Total flown distance <= 2.5 * directDistance(origin, finalDest).
          const totalFlownMeters = unit1.flownDistanceMeters + unit2.flownDistanceMeters;
          const directDistanceMeters = catalog.getPairDistanceMeters(
            unit1.originId,
            unit2.destinationId,
          );
          if (!isWithinDetourBound(totalFlownMeters, directDistanceMeters)) {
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
              // Stops on the same aircraft with dwell > maxThroughDwellMinutes (180) up to protected max (360)
              // qualify as ordinary `same-airline` protected connections (GAME_DESIGN.md §5).
              if (
                layover > MAX_THROUGH_DWELL_MINUTES &&
                unit1.airlineId === unit2.airlineId
              ) {
                protectedKind = 'same-airline';
              }
            } else if (unit1.airlineId === unit2.airlineId) {
              protectedKind = 'same-airline';
            } else if (areActivePartners(unit1.airlineId, unit2.airlineId)) {
              protectedKind = 'partner';
            }
          }

          const combinedLegs = [...unit1.legOccurrenceIds, ...unit2.legOccurrenceIds];
          const combinedServices = [...unit1.legServiceIds, ...unit2.legServiceIds];
          const combinedFareCents = unit1.unitFareCents + unit2.unitFareCents;
          const stops = combinedLegs.length - 1;

          if (protectedKind !== null) {
            const prefix = protectedKind === 'same-airline' ? 'sa' : 'pt';
            addOffer({
              id: `itin:${prefix}:${unit1.unitKey}>${unit2.unitKey}`,
              nestOwnerAirlineId: unit1.airlineId,
              originId: unit1.originId,
              destinationId: unit2.destinationId,
              legOccurrenceIds: combinedLegs,
              legServiceIds: combinedServices,
              connectionKinds: [
                ...unit1.internalConnectionKinds,
                protectedKind,
                ...unit2.internalConnectionKinds,
              ],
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
            });
          } else if (
            layover >= windows.minSelfMinutes &&
            layover <= windows.maxSelfMinutes
          ) {
            addOffer({
              id: `itin:st:${unit1.unitKey}>${unit2.unitKey}`,
              nestOwnerAirlineId: unit1.airlineId,
              originId: unit1.originId,
              destinationId: unit2.destinationId,
              legOccurrenceIds: combinedLegs,
              legServiceIds: combinedServices,
              connectionKinds: [
                ...unit1.internalConnectionKinds,
                'self-transfer',
                ...unit2.internalConnectionKinds,
              ],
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
            });
          }
        }
      }
    }
  }

  const byOdKey = new Map<string, readonly CandidateItineraryOffer[]>();
  const reachableOdPairKeys = new Set<string>();

  for (const [odKey, physMap] of byOdAndPhysLegs.entries()) {
    const offers: CandidateItineraryOffer[] = [];
    for (const slot of physMap.values()) {
      if (slot.zeroSelf) {
        offers.push(slot.zeroSelf);
      }
      if (slot.oneSelf) {
        offers.push(slot.oneSelf);
      }
    }
    offers.sort((a, b) =>
      a.departureMinute !== b.departureMinute
        ? Number(a.departureMinute) - Number(b.departureMinute)
        : compareCodepoint(a.id, b.id),
    );
    if (offers.length > 0) {
      byOdKey.set(odKey, offers);
      reachableOdPairKeys.add(odKey);
    }
  }

  return {
    bookingEpochMinute,
    byOdKey,
    reachableOdPairKeys,
  };
}

/**
 * Enumerates open candidate itineraries for one cohort against a round-start remaining-capacity
 * snapshot, scores generalized cost `G_p` (including `stops` and `selfTransfers`), deduplicates
 * identical physical leg sequences per segment (retaining lowest `G_p` with tie-breaking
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

  const origin = catalog.airports.get(cohort.originId);
  const destination = catalog.airports.get(cohort.destinationId);
  if (!origin || !destination) {
    return [];
  }

  const directDistanceMeters: DistanceMeters = catalog.getPairDistanceMeters(
    cohort.originId,
    cohort.destinationId,
  );

  // Deduplicate by physical leg sequence (`legOccurrenceIds.join('>')`) so the exact same physical
  // seats never enter a cohort's Nested Logit choice set twice.
  const bestByPhysLegs = new Map<string, ScoredCandidateItinerary>();

  for (const offer of offers) {
    if (
      offer.departureMinute < cohort.minEligibleDepartureMinute ||
      offer.departureMinute > cohort.maxEligibleDepartureMinute
    ) {
      continue;
    }

    let hasOpenCapacity = true;
    for (const occId of offer.legOccurrenceIds) {
      if ((remainingSeatsAtRoundStart.get(occId) ?? 0) <= 0) {
        hasOpenCapacity = false;
        break;
      }
    }
    if (!hasOpenCapacity) {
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

    const candidate: ScoredCandidateItinerary = { offer, generalizedCost };
    const physKey =
      offer.legOccurrenceIds.length === 1
        ? (offer.legOccurrenceIds[0] ?? offer.id)
        : offer.legOccurrenceIds.join('>');
    const existing = bestByPhysLegs.get(physKey);
    if (!existing) {
      bestByPhysLegs.set(physKey, candidate);
      continue;
    }

    let replace: boolean;
    if (generalizedCost !== existing.generalizedCost) {
      replace = generalizedCost < existing.generalizedCost;
    } else {
      const rankNew = getConnectionTierRank(offer.connectionKinds);
      const rankOld = getConnectionTierRank(existing.offer.connectionKinds);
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

  const scored = [...bestByPhysLegs.values()];
  scored.sort((a, b) => {
    if (a.generalizedCost !== b.generalizedCost) {
      return a.generalizedCost < b.generalizedCost ? -1 : 1;
    }
    return compareCodepoint(a.offer.id, b.offer.id);
  });

  return scored.slice(0, maxK);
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
