import {
  CABIN_CLASS4_ORDER,
  MINUTES_PER_WEEK,
  areCabinConfigsEqual,
  asBookingId,
  asEventId,
  asOccurrenceId,
  asRevisionId,
  asRotationId,
  asServiceId,
  asSimMinute,
  compareCodepoint,
  computeAllowedFlightEnvelope,
  computeCabinRefitCostCents,
  computeConfiguredCabinStats,
  floorDiv,
  hasRealAircraftPhysics,
  isAircraftHighPlateauUncertifiedForAirport,
  resolveAircraftCabinConfig,
  resolveEffectiveCabinClass4Capacities,
  resolveEffectiveLegSeatCapacity,
  type AircraftCabinConfig,
  type AircraftId,
  type AircraftTypeFixture,
  type AirportId,
  type BookingId,
  type CabinClass4,
  type OccurrenceId,
  type PendingTailTransitionFollowup,
  type RevisionId,
  type RotationTemplate,
  type ScheduleRevision,
  type SimMinute,
} from '@airline-tycoon/shared';
import { EVENT_PRIORITY } from '../clock/index.js';
import {
  computeAircraftSaleProceedsCents,
  postAircraftSale,
  postCabinRefitExpense,
  type SimulationLedgerEntry,
} from '../ledger/index.js';
import type { CatalogIndex } from '../network/catalog.js';
import { validateGlobalAirportSlots } from '../network/slots.js';
import { getOrCreateWeekAccumulator, updateAirlineWeekBucket } from '../step/economics.js';
import { recordAirlineDisruptionPassengers } from '../step/brandReputation.js';
import {
  getAirlineOperatingBaseIds,
  type AircraftScheduleState,
  type AircraftState,
  type BookingManifestState,
  type QueuedSimulationEvent,
  type ScheduledLegState,
  type WorldState,
} from '../world/index.js';
import {
  computeLegBlockMinutes,
  validateAirportAircraftCompatibility,
  validatePhysicalLegFeasibility,
  type ValidationResult,
} from './feasibility.js';
import {
  compareOccurrences,
  getOccurrencesForAircraft,
  materializeAircraftOccurrences,
  validateCircularScheduleRevision,
} from './schedule.js';

/** Rolling 72-hour occurrence materialization horizon for real-time worlds (`ADR 0015 §2.2`). */
export const REALTIME_MATERIALIZATION_HORIZON_MINUTES = 4_320;

export interface VoidUnflownOccurrencesResult {
  readonly state: WorldState;
  readonly voidedOccurrenceIds: readonly OccurrenceId[];
  readonly cancelledBookingIds: readonly BookingId[];
  readonly trimmedBookingIds: readonly BookingId[];
  readonly voidedPassengers: number;
}

/**
 * Cleanly voids all unflown future occurrences on `aircraftId` departing at or after `fromMinute`
 * (`ADR 0015 §4.4`):
 * 1. Never voids `aircraft.inFlightOccurrenceId` or any already-settled leg (`leg-settle:${occ.id}`).
 * 2. Decrements `reservedSeats` and `reservedSeatsByCabin` on all non-voided connecting legs of
 *    intersecting `BookingManifestState`s.
 * 3. Deletes manifests whose legs have not yet departed/settled, and trims voided continuation legs
 *    from partially-flown manifests while preserving exact integer `totalFareCents * passengerCount === Σ legRevenueCents`.
 * 4. Removes voided occurrences and queued `dep:${occId}` departure events from `WorldState`.
 */
export function voidUnflownAircraftOccurrencesFrom(params: {
  readonly state: WorldState;
  readonly aircraftId: AircraftId;
  readonly fromMinute: SimMinute | number;
  readonly recordDisruption?: boolean;
}): VoidUnflownOccurrencesResult {
  const { state, aircraftId } = params;
  const shouldRecordDisruption = params.recordDisruption ?? true;
  const fromMinNum = Number(params.fromMinute);
  const aircraft = state.fleet[aircraftId];
  if (!aircraft) {
    return {
      state,
      voidedOccurrenceIds: [],
      cancelledBookingIds: [],
      trimmedBookingIds: [],
      voidedPassengers: 0,
    };
  }

  const settledSet = new Set<string>(state.settledIds);
  const voidedSet = new Set<OccurrenceId>();
  const voidedList: OccurrenceId[] = [];

  for (const occ of getOccurrencesForAircraft(state.occurrences, aircraftId)) {
    if (
      Number(occ.departureMinute) >= fromMinNum &&
      occ.id !== aircraft.inFlightOccurrenceId &&
      !settledSet.has(`leg-settle:${occ.id}`)
    ) {
      voidedSet.add(occ.id);
      voidedList.push(occ.id);
    }
  }

  if (voidedSet.size === 0) {
    return {
      state,
      voidedOccurrenceIds: [],
      cancelledBookingIds: [],
      trimmedBookingIds: [],
      voidedPassengers: 0,
    };
  }

  voidedList.sort(compareCodepoint);

  const nextOccurrences: Record<string, ScheduledLegState> = { ...state.occurrences };
  const nextBookings: Record<string, BookingManifestState> = {};
  const cancelledBookingIds: BookingId[] = [];
  const trimmedBookingIds: BookingId[] = [];
  let voidedPassengers = 0;

  const decrementOccurrenceSeats = (
    occId: OccurrenceId,
    pax: number,
    cabinClass: CabinClass4 | undefined,
  ): void => {
    const targetOcc = nextOccurrences[occId];
    if (!targetOcc || voidedSet.has(occId)) {
      return;
    }
    const nextReserved = Math.max(0, targetOcc.reservedSeats - pax);
    let nextByCabin = targetOcc.reservedSeatsByCabin;
    if (cabinClass !== undefined && targetOcc.reservedSeatsByCabin !== undefined) {
      const updatedCabin: Partial<Record<CabinClass4, number>> = {};
      let hasAny = false;
      for (const cls of CABIN_CLASS4_ORDER) {
        const prev = targetOcc.reservedSeatsByCabin[cls] ?? 0;
        const val = cls === cabinClass ? Math.max(0, prev - pax) : prev;
        if (val > 0) {
          updatedCabin[cls] = val;
          hasAny = true;
        }
      }
      nextByCabin = hasAny ? updatedCabin : undefined;
    }
    const restOcc = { ...targetOcc };
    Reflect.deleteProperty(restOcc, 'reservedSeatsByCabin');
    nextOccurrences[occId] = {
      ...restOcc,
      reservedSeats: nextReserved,
      ...(nextByCabin !== undefined ? { reservedSeatsByCabin: nextByCabin } : {}),
    };
  };

  const isLegCommittedOrFlown = (
    occId: OccurrenceId,
    settledLegsOnManifest: ReadonlySet<OccurrenceId>,
  ): boolean => {
    if (settledLegsOnManifest.has(occId) || settledSet.has(`leg-settle:${occId}`)) {
      return true;
    }
    const occ = state.occurrences[occId];
    if (!occ) return false;
    const opAc = state.fleet[occ.aircraftId];
    return opAc?.inFlightOccurrenceId === occId;
  };

  const sortedBookingKeys = Object.keys(state.bookings).sort(compareCodepoint);
  for (const bKey of sortedBookingKeys) {
    const manifest = state.bookings[bKey];
    if (!manifest) continue;

    const legIds = manifest.itinerary.legOccurrenceIds;
    let intersectsVoided = false;
    for (const id of legIds) {
      if (voidedSet.has(id)) {
        intersectsVoided = true;
        break;
      }
    }

    if (!intersectsVoided) {
      nextBookings[bKey] = manifest;
      continue;
    }

    const settledManifestSet = new Set<OccurrenceId>(manifest.settledLegOccurrenceIds);
    // Count how many leading legs before the first voided leg are already settled or in-flight.
    let retainedPrefixLen = 0;
    let anyPrefixFlownOrAirborne = false;
    for (let i = 0; i < legIds.length; i += 1) {
      const legOccId = legIds[i];
      if (!legOccId || voidedSet.has(legOccId)) {
        break;
      }
      if (isLegCommittedOrFlown(legOccId, settledManifestSet)) {
        anyPrefixFlownOrAirborne = true;
        retainedPrefixLen = i + 1;
      } else if (anyPrefixFlownOrAirborne) {
        // An earlier leg settled/departed while an intermediate non-voided leg has not yet departed,
        // followed by a voided leg: release the unflown intermediate leg as well so itinerary stays contiguous.
        break;
      }
    }

    if (!anyPrefixFlownOrAirborne || retainedPrefixLen === 0) {
      // Entire itinerary is unflown: release reserved seats on all non-voided legs and delete manifest.
      for (const legOccId of legIds) {
        if (!voidedSet.has(legOccId)) {
          decrementOccurrenceSeats(
            legOccId,
            manifest.passengerCount,
            manifest.itinerary.cabinClass,
          );
        }
      }
      cancelledBookingIds.push(manifest.id);
      voidedPassengers += manifest.passengerCount;
      continue;
    }

    // Release seats on any trailing non-voided unflown legs beyond `retainedPrefixLen`.
    for (let i = retainedPrefixLen; i < legIds.length; i += 1) {
      const trailingId = legIds[i];
      if (trailingId && !voidedSet.has(trailingId)) {
        decrementOccurrenceSeats(
          trailingId,
          manifest.passengerCount,
          manifest.itinerary.cabinClass,
        );
      }
    }

    const retainedLegIds = legIds.slice(0, retainedPrefixLen);
    const retainedConnections = manifest.itinerary.connectionKinds.slice(
      0,
      Math.max(0, retainedPrefixLen - 1),
    );
    const retainedLegRevs = manifest.legRevenueCents.slice(0, retainedPrefixLen);
    const retainedSettled = manifest.settledLegOccurrenceIds.filter((id) =>
      retainedLegIds.includes(id),
    );
    const allRetainedSettled = retainedLegIds.every((id) => retainedSettled.includes(id));
    const nextStatus = allRetainedSettled ? 'completed' : 'inTransit';
    const lastRetainedOccId = retainedLegIds[retainedLegIds.length - 1];
    const lastRetainedOcc = lastRetainedOccId ? state.occurrences[lastRetainedOccId] : undefined;
    const nextArrivalMinute = lastRetainedOcc
      ? lastRetainedOcc.arrivalMinute
      : manifest.itinerary.arrivalMinute;

    let revSum = 0n;
    for (const r of retainedLegRevs) {
      revSum += r;
    }
    const paxBig = BigInt(manifest.passengerCount);
    const qFare = revSum / paxBig;
    const remPax = Number(revSum % paxBig);

    trimmedBookingIds.push(manifest.id);
    voidedPassengers += manifest.passengerCount;

    if (remPax === 0) {
      nextBookings[manifest.id] = {
        ...manifest,
        itinerary: {
          ...manifest.itinerary,
          legOccurrenceIds: retainedLegIds,
          connectionKinds: retainedConnections,
          totalFareCents: qFare,
          arrivalMinute: nextArrivalMinute,
        },
        legRevenueCents: retainedLegRevs,
        settledLegOccurrenceIds: retainedSettled,
        status: nextStatus,
      };
    } else {
      // Split into two exact-integer-fare manifests `(paxLow at qFare)` and `(remPax at qFare + 1n)`
      // so `Σ legRevenueCents === totalFareCents * passengerCount` holds identically with zero cent drift.
      const paxLow = manifest.passengerCount - remPax;
      const allocateSplitLegRevs = (subPax: number, targetTotal: bigint): bigint[] => {
        if (retainedLegRevs.length === 1) {
          return [targetTotal];
        }
        const out: bigint[] = [];
        let allocated = 0n;
        for (let idx = 0; idx < retainedLegRevs.length; idx += 1) {
          if (idx === retainedLegRevs.length - 1) {
            out.push(targetTotal - allocated);
          } else {
            const origLegRev = retainedLegRevs[idx] ?? 0n;
            const share = revSum > 0n ? (origLegRev * BigInt(subPax)) / paxBig : 0n;
            out.push(share);
            allocated += share;
          }
        }
        return out;
      };

      const lowTotal = qFare * BigInt(paxLow);
      const lowLegRevs = allocateSplitLegRevs(paxLow, lowTotal);
      const highTotal = revSum - lowTotal;
      const highLegRevs = retainedLegRevs.map((orig, idx) => orig - (lowLegRevs[idx] ?? 0n));

      if (paxLow > 0) {
        nextBookings[manifest.id] = {
          ...manifest,
          passengerCount: paxLow,
          itinerary: {
            ...manifest.itinerary,
            legOccurrenceIds: retainedLegIds,
            connectionKinds: retainedConnections,
            totalFareCents: qFare,
            arrivalMinute: nextArrivalMinute,
          },
          legRevenueCents: lowLegRevs,
          settledLegOccurrenceIds: retainedSettled,
          status: nextStatus,
        };
      }

      let remBookingId = asBookingId(`${manifest.id}:trim`);
      let suffix = 2;
      while (nextBookings[remBookingId] !== undefined || state.bookings[remBookingId] !== undefined) {
        remBookingId = asBookingId(`${manifest.id}:trim${String(suffix)}`);
        suffix += 1;
      }
      const targetId = paxLow > 0 ? remBookingId : manifest.id;
      nextBookings[targetId] = {
        ...manifest,
        id: targetId,
        passengerCount: remPax,
        itinerary: {
          ...manifest.itinerary,
          legOccurrenceIds: retainedLegIds,
          connectionKinds: retainedConnections,
          totalFareCents: highTotal / BigInt(remPax),
          arrivalMinute: nextArrivalMinute,
        },
        legRevenueCents: highLegRevs,
        settledLegOccurrenceIds: retainedSettled,
        status: nextStatus,
      };
    }
  }

  for (const occId of voidedSet) {
    Reflect.deleteProperty(nextOccurrences, occId);
  }

  const voidedDepEventIds = new Set<string>();
  for (const occId of voidedSet) {
    voidedDepEventIds.add(`dep:${occId}`);
  }
  const nextEventQueue = state.eventQueue.filter((ev) => !voidedDepEventIds.has(ev.id));

  // Prune any archivedRevisions on `aircraftId` no longer referenced by remaining occurrences.
  let nextSchedules = state.schedules;
  const sched = state.schedules[aircraftId];
  if (sched?.archivedRevisions && sched.archivedRevisions.length > 0) {
    const referencedRevIds = new Set<string>();
    for (const occ of Object.values(nextOccurrences)) {
      if (occ.aircraftId === aircraftId) {
        referencedRevIds.add(occ.revisionId);
      }
    }
    const keptArchived = sched.archivedRevisions.filter((r) => referencedRevIds.has(r.revisionId));
    if (keptArchived.length !== sched.archivedRevisions.length) {
      nextSchedules = {
        ...state.schedules,
        [aircraftId]: {
          aircraftId: sched.aircraftId,
          activeRevision: sched.activeRevision,
          pendingRevisions: sched.pendingRevisions,
          ...(keptArchived.length > 0 ? { archivedRevisions: keptArchived } : {}),
        },
      };
    }
  }

  let nextState: WorldState = {
    ...state,
    occurrences: nextOccurrences,
    bookings: nextBookings,
    schedules: nextSchedules,
    eventQueue: nextEventQueue,
  };
  if (shouldRecordDisruption && voidedPassengers > 0) {
    nextState = recordAirlineDisruptionPassengers({
      state: nextState,
      airlineId: aircraft.ownerAirlineId,
      atMinute: state.clock.simMinute,
      voidedPassengers,
    });
  }

  return {
    state: nextState,
    voidedOccurrenceIds: voidedList,
    cancelledBookingIds,
    trimmedBookingIds,
    voidedPassengers,
  };
}

/**
 * Checks whether an empty (`0` passengers, empty configured ZFW) positioning ferry flight
 * between `originId` and `destinationId` is physically feasible on `aircraftType`.
 */
export function isEmptyFerryLegFeasible(params: {
  readonly catalog: CatalogIndex;
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly aircraftType: AircraftTypeFixture;
  readonly cabinConfig?: AircraftCabinConfig | undefined;
}): boolean {
  const { catalog, originId, destinationId, aircraftType, cabinConfig } = params;
  if (originId === destinationId) return false;
  const origin = catalog.airports.get(originId);
  const destination = catalog.airports.get(destinationId);
  if (!origin || !destination) return false;
  if (
    origin.runwayCount <= 0 ||
    origin.movementsPerHour <= 0 ||
    origin.movementsPer15Minutes <= 0 ||
    destination.runwayCount <= 0 ||
    destination.movementsPerHour <= 0 ||
    destination.movementsPer15Minutes <= 0
  ) {
    return false;
  }

  const distanceMeters = catalog.getPairDistanceMeters(originId, destinationId);

  if (hasRealAircraftPhysics(aircraftType)) {
    if (
      isAircraftHighPlateauUncertifiedForAirport(origin, aircraftType) ||
      isAircraftHighPlateauUncertifiedForAirport(destination, aircraftType)
    ) {
      return false;
    }
    const effectiveConfig = resolveAircraftCabinConfig(aircraftType, cabinConfig);
    const emptyStats = computeConfiguredCabinStats(aircraftType, effectiveConfig.sections, 0);
    const envelope = computeAllowedFlightEnvelope(
      aircraftType,
      emptyStats.zeroFuelWeightKg,
      origin,
      destination,
    );
    return envelope.allowed && distanceMeters <= envelope.maxAllowedDistanceMeters;
  }

  return (
    origin.longestRunwayMeters >= aircraftType.minRunwayLengthMeters &&
    destination.longestRunwayMeters >= aircraftType.minRunwayLengthMeters &&
    distanceMeters <= aircraftType.rangeMeters
  );
}

/**
 * Computes the minimal sequence of positioning ferry hop destination airports `[hop_1, ..., baseId]`
 * returning `aircraft` from `fromAirportId` back to `aircraft.maintenanceBaseId` (`ADR 0015 §4.3`).
 * Prefers a direct 1-hop ferry when within empty-ZFW range; otherwise steps backward along
 * `preferredStopChain` (or active rotation stops) `[S_j -> ... -> S_1 = baseId]`.
 */
export function resolveFerryHopPathToBase(params: {
  readonly state: WorldState;
  readonly aircraft: AircraftState;
  readonly fromAirportId: AirportId;
  readonly catalog: CatalogIndex;
  readonly preferredStopChain?: readonly AirportId[] | undefined;
}): readonly AirportId[] {
  const { state, aircraft, fromAirportId, catalog, preferredStopChain } = params;
  const baseId = aircraft.maintenanceBaseId;
  if (fromAirportId === baseId) {
    return [];
  }
  const aircraftType = catalog.aircraftTypes.get(aircraft.typeId);
  if (!aircraftType) {
    return [baseId];
  }

  if (
    isEmptyFerryLegFeasible({
      catalog,
      originId: fromAirportId,
      destinationId: baseId,
      aircraftType,
      cabinConfig: aircraft.cabinConfig,
    })
  ) {
    return [baseId];
  }

  // Reconstruct candidate backward chain `[fromAirportId, ..., baseId]` from `preferredStopChain` or active schedule.
  const candidateChains: AirportId[][] = [];
  if (preferredStopChain && preferredStopChain.length >= 2) {
    const idx = preferredStopChain.indexOf(fromAirportId);
    if (idx > 0 && preferredStopChain[0] === baseId) {
      const backward: AirportId[] = [];
      for (let i = idx - 1; i >= 0; i -= 1) {
        const stop = preferredStopChain[i];
        if (stop) backward.push(stop);
      }
      if (backward.length > 0) {
        candidateChains.push(backward);
      }
    }
  }

  const sched = state.schedules[aircraft.id];
  const revs = [
    ...(sched?.activeRevision ? [sched.activeRevision] : []),
    ...(sched?.archivedRevisions ?? []),
  ];
  for (const rev of revs) {
    for (const rot of rev.rotations) {
      const legAirports: AirportId[] = [];
      for (const leg of rot.legs) {
        const svc = state.services[leg.serviceId];
        if (!svc) continue;
        if (legAirports.length === 0) {
          legAirports.push(svc.originId);
        }
        legAirports.push(svc.destinationId);
      }
      const pos = legAirports.indexOf(fromAirportId);
      if (pos > 0 && legAirports[0] === baseId) {
        const backward: AirportId[] = [];
        for (let i = pos - 1; i >= 0; i -= 1) {
          const stop = legAirports[i];
          if (stop && stop !== backward[backward.length - 1] && stop !== fromAirportId) {
            backward.push(stop);
          }
          if (stop === baseId) break;
        }
        if (backward[backward.length - 1] === baseId) {
          candidateChains.push(backward);
        }
      }
    }
  }

  for (const chain of candidateChains) {
    // Greedily compress hops when intermediate airports can be skipped within empty-ZFW range.
    const hops: AirportId[] = [];
    let cur = fromAirportId;
    let cursorIdx = 0;
    let failed = false;
    while (cur !== baseId && cursorIdx < chain.length) {
      let chosenIdx = -1;
      for (let probe = chain.length - 1; probe >= cursorIdx; probe -= 1) {
        const target = chain[probe];
        if (
          target &&
          isEmptyFerryLegFeasible({
            catalog,
            originId: cur,
            destinationId: target,
            aircraftType,
            cabinConfig: aircraft.cabinConfig,
          })
        ) {
          chosenIdx = probe;
          break;
        }
      }
      if (chosenIdx === -1) {
        failed = true;
        break;
      }
      const chosenAirport = chain[chosenIdx];
      if (!chosenAirport) {
        failed = true;
        break;
      }
      hops.push(chosenAirport);
      cur = chosenAirport;
      cursorIdx = chosenIdx + 1;
    }
    if (!failed && cur === baseId && hops.length > 0) {
      return hops;
    }
  }

  return [baseId];
}

/**
 * Clamps the `reservedDwellAfterArrivalMinutes` on the latest already-settled or currently airborne
 * occurrence of `aircraftId` down to `turnaroundMinutes` (or `maxAllowedDwell`) when a real-time
 * post-landing transition cuts the prior rotation early.
 */
export function clampPriorLegReservedDwellForTransition(params: {
  readonly state: WorldState;
  readonly aircraftId: AircraftId;
  readonly turnaroundMinutes: number;
  readonly targetOccurrenceId?: OccurrenceId;
}): WorldState {
  const { state, aircraftId, turnaroundMinutes, targetOccurrenceId } = params;
  let targetOcc: ScheduledLegState | undefined;
  if (targetOccurrenceId) {
    targetOcc = state.occurrences[targetOccurrenceId];
  } else {
    const settledSet = new Set<string>(state.settledIds);
    for (const occ of getOccurrencesForAircraft(state.occurrences, aircraftId)) {
      if (settledSet.has(`leg-settle:${occ.id}`)) {
        if (!targetOcc || occ.arrivalMinute > targetOcc.arrivalMinute) {
          targetOcc = occ;
        }
      }
    }
  }
  if (!targetOcc || targetOcc.reservedDwellAfterArrivalMinutes <= turnaroundMinutes) {
    return state;
  }
  return {
    ...state,
    occurrences: {
      ...state.occurrences,
      [targetOcc.id]: {
        ...targetOcc,
        reservedDwellAfterArrivalMinutes: turnaroundMinutes,
      },
    },
  };
}

/**
 * Materializes and enqueues `1..H` non-revenue positioning ferry occurrence(s) (`isFerry: true`,
 * `capacity: 0`, `reservedSeats: 0`, `frozen: true`) returning `aircraftId` from its current
 * outstation back to `maintenanceBaseId` at or after `earliestDepartureMinute`.
 */
export function dispatchPositioningFerryToBase(params: {
  readonly state: WorldState;
  readonly aircraftId: AircraftId;
  readonly earliestDepartureMinute: number;
  readonly catalog: CatalogIndex;
  readonly preferredHops?: readonly AirportId[] | undefined;
  readonly nextEventSequence: number;
}): {
  readonly state: WorldState;
  readonly dispatchedOccurrences: readonly ScheduledLegState[];
  readonly departureEvents: readonly QueuedSimulationEvent[];
  readonly nextEventSequence: number;
} {
  const { state, aircraftId, catalog } = params;
  let seq = params.nextEventSequence;
  const aircraft = state.fleet[aircraftId];
  if (!aircraft || aircraft.currentAirportId === aircraft.maintenanceBaseId) {
    return {
      state,
      dispatchedOccurrences: [],
      departureEvents: [],
      nextEventSequence: seq,
    };
  }
  const aircraftType = catalog.aircraftTypes.get(aircraft.typeId);
  if (!aircraftType) {
    return {
      state,
      dispatchedOccurrences: [],
      departureEvents: [],
      nextEventSequence: seq,
    };
  }

  const hops =
    params.preferredHops &&
    params.preferredHops.length > 0 &&
    params.preferredHops[params.preferredHops.length - 1] === aircraft.maintenanceBaseId
      ? params.preferredHops
      : resolveFerryHopPathToBase({
          state,
          aircraft,
          fromAirportId: aircraft.currentAirportId,
          catalog,
        });

  if (hops.length === 0) {
    return {
      state,
      dispatchedOccurrences: [],
      departureEvents: [],
      nextEventSequence: seq,
    };
  }

  const baseAlignedStart = Math.ceil(
    Math.max(Number(state.clock.simMinute), params.earliestDepartureMinute) / 5,
  ) * 5;

  const buildCandidateFerryLegs = (startMin: number): ScheduledLegState[] => {
    const built: ScheduledLegState[] = [];
    let curOrigin = aircraft.currentAirportId;
    let cursorMin = startMin;
    const weekIdx = floorDiv(startMin, MINUTES_PER_WEEK);
    const revId = asRevisionId(`rev:ferry:${aircraftId}:${String(startMin)}`);
    const rotId = asRotationId(`rot:ferry:${aircraftId}:${String(startMin)}`);

    for (let i = 0; i < hops.length; i += 1) {
      const destId = hops[i];
      if (!destId || destId === curOrigin) continue;
      const dist = catalog.getPairDistanceMeters(curOrigin, destId);
      const blockMin = Number(computeLegBlockMinutes(dist, aircraftType.cruiseKmh));
      const depMin = cursorMin;
      const arrMin = depMin + blockMin;
      const dwell = aircraftType.turnaroundMinutes;
      const occId = asOccurrenceId(
        `occ:ferry:${aircraftId}:${String(startMin)}:hop${String(i + 1)}`,
      );
      built.push({
        id: occId,
        rotationId: rotId,
        revisionId: revId,
        legId: `ferry_hop_${String(i + 1)}`,
        absoluteRotationStartWeek: weekIdx,
        serviceId: asServiceId(`FERRY_${curOrigin}_${destId}`),
        aircraftId,
        operatingAirlineId: aircraft.ownerAirlineId,
        originId: curOrigin,
        destinationId: destId,
        departureMinute: asSimMinute(depMin),
        arrivalMinute: asSimMinute(arrMin),
        reservedDwellAfterArrivalMinutes: dwell,
        capacity: 0,
        reservedSeats: 0,
        frozen: true,
        isFerry: true,
      });
      curOrigin = destId;
      cursorMin = arrMin + dwell;
    }
    return built;
  };

  let chosenLegs = buildCandidateFerryLegs(baseAlignedStart);
  const touchedAirports = new Set<AirportId>([aircraft.currentAirportId, ...hops]);
  // Step in 5-minute increments up to 24h if origin or destination airport is temporarily at slot cap.
  for (let offset = 0; offset <= 1_440; offset += 5) {
    const candidateLegs = offset === 0 ? chosenLegs : buildCandidateFerryLegs(baseAlignedStart + offset);
    const candidateOccurrences: Record<string, ScheduledLegState> = { ...state.occurrences };
    for (const leg of candidateLegs) {
      candidateOccurrences[leg.id] = leg;
    }
    const slotCheck = validateGlobalAirportSlots({
      state: {
        ...state,
        occurrences: candidateOccurrences,
      },
      nextBoundaryMinute: state.clock.simMinute,
      catalog,
      onlyAirportIds: touchedAirports,
    });
    if (slotCheck.ok) {
      chosenLegs = candidateLegs;
      break;
    }
  }

  const nextOccurrences: Record<string, ScheduledLegState> = { ...state.occurrences };
  const existingEventIds = new Set<string>(state.eventQueue.map((e) => e.id));
  const departureEvents: QueuedSimulationEvent[] = [];

  for (const leg of chosenLegs) {
    nextOccurrences[leg.id] = leg;
    const depEvId = asEventId(`dep:${leg.id}`);
    if (!existingEventIds.has(depEvId)) {
      seq += 1;
      departureEvents.push({
        id: depEvId,
        kind: 'departure',
        simMinute: leg.departureMinute,
        priority: EVENT_PRIORITY.DEPARTURES,
        sequence: seq,
        payload: { occurrenceId: leg.id },
      });
      existingEventIds.add(depEvId);
    }
  }

  return {
    state: {
      ...state,
      occurrences: nextOccurrences,
      eventQueue: [...state.eventQueue, ...departureEvents],
      eventSequenceCounter: seq,
    },
    dispatchedOccurrences: chosenLegs,
    departureEvents,
    nextEventSequence: seq,
  };
}

export interface NextTouchdownMatchResult {
  readonly eligible: boolean;
  readonly bridgeLegs: readonly ScheduledLegState[];
  readonly revisionEffectiveMinute: number;
}

/**
 * Evaluates whether `rotations` qualify for `next_touchdown` activation at `(readyAirportId, readyMinute)`
 * (`ADR 0015 §4.3`):
 * - Requires `rotations.length > 0` and same-corridor stop-set continuity with the aircraft's current
 *   active rotation / airborne leg.
 * - When `readyAirportId === aircraft.maintenanceBaseId`, activates directly from `readyMinute`.
 * - When `readyAirportId !== aircraft.maintenanceBaseId`, finds the earliest revised rotation instance
 *   whose continuation leg from `readyAirportId` departs at `>= readyMinute` and builds committed
 *   bridge continuation legs back to `maintenanceBaseId`.
 */
export function evaluateNextTouchdownScheduleMatch(params: {
  readonly state: WorldState;
  readonly aircraft: AircraftState;
  readonly aircraftType: AircraftTypeFixture;
  readonly rotations: readonly RotationTemplate[];
  readonly readyAirportId: AirportId;
  readonly readyMinute: number;
  readonly targetRevisionId: RevisionId;
  readonly catalog: CatalogIndex;
}): NextTouchdownMatchResult {
  const {
    state,
    aircraft,
    aircraftType,
    rotations,
    readyAirportId,
    readyMinute,
    targetRevisionId,
    catalog,
  } = params;

  if (rotations.length === 0) {
    return { eligible: false, bridgeLegs: [], revisionEffectiveMinute: readyMinute };
  }

  const dummyRevision: ScheduleRevision = {
    revisionId: targetRevisionId,
    effectiveFromMinute: readyMinute,
    rotations: [...rotations],
  };
  const compiled = validateCircularScheduleRevision({
    aircraft,
    aircraftType,
    services: state.services,
    catalog,
    revision: dummyRevision,
    requirePeriodicCycle: true,
    requireBaseMaintenanceWindow: false,
  });
  if (!compiled.ok || compiled.value.rotations.length === 0) {
    return { eligible: false, bridgeLegs: [], revisionEffectiveMinute: readyMinute };
  }

  const newCorridorAirports = new Set<AirportId>();
  for (const rot of compiled.value.rotations) {
    for (const leg of rot.legs) {
      newCorridorAirports.add(leg.originId);
      newCorridorAirports.add(leg.destinationId);
    }
  }
  if (!newCorridorAirports.has(readyAirportId)) {
    return { eligible: false, bridgeLegs: [], revisionEffectiveMinute: readyMinute };
  }

  // Collect current active corridor airports on `aircraft`.
  const currentCorridorAirports = new Set<AirportId>();
  const activeRev = state.schedules[aircraft.id]?.activeRevision;
  if (activeRev && activeRev.rotations.length > 0) {
    for (const rot of activeRev.rotations) {
      for (const leg of rot.legs) {
        const svc = state.services[leg.serviceId];
        if (svc) {
          currentCorridorAirports.add(svc.originId);
          currentCorridorAirports.add(svc.destinationId);
        }
      }
    }
  } else if (aircraft.inFlightOccurrenceId) {
    const occ = state.occurrences[aircraft.inFlightOccurrenceId];
    if (occ) {
      currentCorridorAirports.add(occ.originId);
      currentCorridorAirports.add(occ.destinationId);
    }
  }

  if (currentCorridorAirports.size > 0) {
    if (currentCorridorAirports.size !== newCorridorAirports.size) {
      return { eligible: false, bridgeLegs: [], revisionEffectiveMinute: readyMinute };
    }
    for (const apt of currentCorridorAirports) {
      if (!newCorridorAirports.has(apt)) {
        return { eligible: false, bridgeLegs: [], revisionEffectiveMinute: readyMinute };
      }
    }
  }

  if (readyAirportId === aircraft.maintenanceBaseId) {
    return {
      eligible: true,
      bridgeLegs: [],
      revisionEffectiveMinute: readyMinute,
    };
  }

  // Outstation `readyAirportId !== maintenanceBaseId`: locate the earliest continuation leg from `readyAirportId`
  // with `revisedNextDepartureMinute >= readyMinute`.
  const baseWeek = floorDiv(readyMinute, MINUTES_PER_WEEK);
  let bestCandidate:
    | {
        readonly nextDepMinute: number;
        readonly bridgeEndMinute: number;
        readonly bridgeLegs: readonly ScheduledLegState[];
      }
    | undefined;

  for (let week = baseWeek - 1; week <= baseWeek + 1; week += 1) {
    for (const rot of compiled.value.rotations) {
      const rotStart = week * MINUTES_PER_WEEK + rot.departureMinuteOfWeek;
      for (let legIdx = 0; legIdx < rot.legs.length; legIdx += 1) {
        const leg = rot.legs[legIdx];
        if (!leg || leg.originId !== readyAirportId) continue;
        const depMin = rotStart + leg.departureOffsetMinutes;
        if (depMin < readyMinute) continue;

        const bridgeRotId = asRotationId(
          `${rot.rotationId}_bridge_${String(readyMinute)}`,
        );
        const bridgeLegs: ScheduledLegState[] = [];
        let bridgeEnd = depMin;

        for (let k = legIdx; k < rot.legs.length; k += 1) {
          const contLeg = rot.legs[k];
          if (!contLeg) continue;
          const cDep = rotStart + contLeg.departureOffsetMinutes;
          const cArr = rotStart + contLeg.arrivalOffsetMinutes;
          const svc = state.services[contLeg.serviceId];
          const cap = resolveEffectiveLegSeatCapacity(
            aircraftType,
            aircraft.cabinConfig,
            svc?.maxBoardedPassengers,
          );
          const occId = asOccurrenceId(
            `occ:${targetRevisionId}:${bridgeRotId}:${contLeg.legId}:w${String(week)}`,
          );
          bridgeLegs.push({
            id: occId,
            rotationId: bridgeRotId,
            revisionId: targetRevisionId,
            legId: contLeg.legId,
            absoluteRotationStartWeek: week,
            serviceId: contLeg.serviceId,
            aircraftId: aircraft.id,
            operatingAirlineId: aircraft.ownerAirlineId,
            originId: contLeg.originId,
            destinationId: contLeg.destinationId,
            departureMinute: asSimMinute(cDep),
            arrivalMinute: asSimMinute(cArr),
            reservedDwellAfterArrivalMinutes: contLeg.dwellAfterArrivalMinutes,
            capacity: cap,
            reservedSeats: 0,
            frozen: true,
          });
          bridgeEnd = cArr + contLeg.dwellAfterArrivalMinutes;
        }

        const finalBridgeLeg = bridgeLegs[bridgeLegs.length - 1];
        if (!finalBridgeLeg || finalBridgeLeg.destinationId !== aircraft.maintenanceBaseId) {
          continue;
        }

        if (!bestCandidate || depMin < bestCandidate.nextDepMinute) {
          bestCandidate = {
            nextDepMinute: depMin,
            bridgeEndMinute: bridgeEnd,
            bridgeLegs,
          };
        }
      }
    }
  }

  if (!bestCandidate) {
    return { eligible: false, bridgeLegs: [], revisionEffectiveMinute: readyMinute };
  }

  return {
    eligible: true,
    bridgeLegs: bestCandidate.bridgeLegs,
    revisionEffectiveMinute: bestCandidate.bridgeEndMinute,
  };
}

/**
 * Validates optional follow-up actions (`cabinConfig`, `rebaseToAirportId`, `sellAircraft`) upfront
 * before staging a `base_touchdown` or `ferry_after_touchdown` transition.
 */
export function validatePendingTailFollowupUpfront(params: {
  readonly state: WorldState;
  readonly aircraft: AircraftState;
  readonly aircraftType: AircraftTypeFixture;
  readonly followup: PendingTailTransitionFollowup | undefined;
  readonly catalog: CatalogIndex;
}): ValidationResult<PendingTailTransitionFollowup | undefined> {
  const { state, aircraft, aircraftType, followup, catalog } = params;
  if (!followup) {
    return { ok: true, value: undefined };
  }

  const airline = state.airlines[aircraft.ownerAirlineId];
  if (!airline) {
    return {
      ok: false,
      error: { code: 'FORBIDDEN', message: `Unknown airline "${aircraft.ownerAirlineId}"` },
    };
  }

  let normalizedCabin: AircraftCabinConfig | undefined;
  if (followup.cabinConfig !== undefined) {
    if (!hasRealAircraftPhysics(aircraftType)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: `Aircraft type "${aircraftType.modelCode}" does not support cabin reconfiguration`,
          details: { reason: 'CABIN_RECONFIG_UNSUPPORTED', aircraftTypeId: aircraftType.id },
        },
      };
    }
    const stats = computeConfiguredCabinStats(aircraftType, followup.cabinConfig.sections);
    if (!stats.validMinSeats) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: `Cabin configuration for "${aircraft.id}" must contain at least 1 passenger seat`,
          details: { reason: 'INVALID_CABIN_SEATS', aircraftId: aircraft.id },
        },
      };
    }
    if (!stats.validAbreast) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: `Cabin configuration for "${aircraft.id}" has invalid seats-abreast alignment`,
          details: { reason: 'INVALID_CABIN_ABREAST', aircraftId: aircraft.id },
        },
      };
    }
    if (!stats.validExitLimit) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: `Cabin configuration (${String(stats.totalSeats)} seats) exceeds ${aircraftType.modelCode} certified exit limit`,
          details: { reason: 'CABIN_EXIT_LIMIT_EXCEEDED', aircraftId: aircraft.id },
        },
      };
    }
    if (!stats.validFloorLength) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: `Cabin configuration floor length exceeds ${aircraftType.modelCode} cabin length`,
          details: { reason: 'CABIN_LENGTH_EXCEEDED', aircraftId: aircraft.id },
        },
      };
    }
    if (!stats.validMzfw) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: `Cabin configuration full-load ZFW exceeds ${aircraftType.modelCode} MZFW`,
          details: { reason: 'MZFW_EXCEEDED', aircraftId: aircraft.id },
        },
      };
    }

    const prevConfig = resolveAircraftCabinConfig(aircraftType, aircraft.cabinConfig);
    const nextConfig = resolveAircraftCabinConfig(aircraftType, followup.cabinConfig);
    if (areCabinConfigsEqual(aircraftType, prevConfig, nextConfig)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: `Cabin configuration for "${aircraft.id}" is identical to its current configuration`,
          details: { reason: 'CABIN_CONFIG_UNCHANGED', aircraftId: aircraft.id },
        },
      };
    }

    const targetBaseId = followup.rebaseToAirportId ?? aircraft.maintenanceBaseId;
    const targetBase = catalog.airports.get(targetBaseId);
    if (targetBase) {
      const compatErr = validateAirportAircraftCompatibility(targetBase, aircraftType, nextConfig);
      if (compatErr) {
        return { ok: false, error: compatErr };
      }
    }

    const refitCostCents = computeCabinRefitCostCents(prevConfig, nextConfig, aircraftType);
    if (airline.ledger.cash < refitCostCents) {
      return {
        ok: false,
        error: {
          code: 'INSUFFICIENT_CASH',
          message: `Insufficient cash for cabin refit on "${aircraft.id}" (need ${refitCostCents.toString()}, available ${airline.ledger.cash.toString()})`,
        },
      };
    }
    normalizedCabin = nextConfig;
  }

  if (followup.rebaseToAirportId !== undefined) {
    const newBaseId = followup.rebaseToAirportId;
    const newBaseAirport = catalog.airports.get(newBaseId);
    if (!newBaseAirport) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: `Unknown base airport "${newBaseId}"`,
          details: { reason: 'UNKNOWN_AIRPORT', airportId: newBaseId },
        },
      };
    }
    const operatingBases = getAirlineOperatingBaseIds(airline);
    if (!operatingBases.includes(newBaseId)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: `Airport "${newBaseId}" is not an operating base of airline "${airline.id}"`,
          details: { reason: 'BASE_NOT_OWNED', airlineId: airline.id, airportId: newBaseId },
          params: { airportCode: newBaseAirport.iataCode },
        },
      };
    }
    if (aircraft.maintenanceBaseId === newBaseId) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: `Aircraft "${aircraft.id}" is already stationed at operating base "${newBaseId}"`,
          details: { reason: 'SAME_OPERATING_BASE', aircraftId: aircraft.id, airportId: newBaseId },
          params: { aircraftId: aircraft.id, airportCode: newBaseAirport.iataCode },
        },
      };
    }
    const compatErr = validateAirportAircraftCompatibility(
      newBaseAirport,
      aircraftType,
      normalizedCabin ?? aircraft.cabinConfig,
    );
    if (compatErr) {
      return { ok: false, error: compatErr };
    }
  }

  return {
    ok: true,
    value: {
      ...(normalizedCabin !== undefined ? { cabinConfig: normalizedCabin } : {}),
      ...(followup.rebaseToAirportId !== undefined
        ? { rebaseToAirportId: followup.rebaseToAirportId }
        : {}),
      ...(followup.sellAircraft === true ? { sellAircraft: true } : {}),
    },
  };
}

/**
 * Materializes occurrences across `[fromMinute, fromMinute + REALTIME_MATERIALIZATION_HORIZON_MINUTES)`
 * for `aircraftIds` and returns any newly required `dep:${occ.id}` events.
 */
export function materializeAndEnqueueRealtimeDepartures(params: {
  readonly state: WorldState;
  readonly aircraftIds: Iterable<AircraftId>;
  readonly fromMinute: number;
  readonly horizonMinutes?: number;
  readonly catalog: CatalogIndex;
  readonly nextEventSequence: number;
}): {
  readonly state: WorldState;
  readonly newDepartureEvents: readonly QueuedSimulationEvent[];
  readonly nextEventSequence: number;
} {
  const { state, aircraftIds, fromMinute, catalog } = params;
  const horizon = params.horizonMinutes ?? REALTIME_MATERIALIZATION_HORIZON_MINUTES;
  const toMinute = fromMinute + horizon;
  let seq = params.nextEventSequence;

  const nextOccurrences: Record<string, ScheduledLegState> = { ...state.occurrences };
  const settledSet = new Set<string>(state.settledIds);
  const existingEventIds = new Set<string>(state.eventQueue.map((e) => e.id));
  const newlyMaterialized: ScheduledLegState[] = [];

  for (const acId of aircraftIds) {
    const ac = state.fleet[acId];
    if (!ac || ac.lifecycle === 'sold') continue;
    const legs = materializeAircraftOccurrences({
      state: {
        ...state,
        occurrences: nextOccurrences,
      },
      aircraftId: acId,
      catalog,
      fromMinute,
      toMinute,
      includeCarryIn: false,
      committedBeforeMinute: fromMinute,
    });
    for (const leg of legs) {
      if (nextOccurrences[leg.id] === undefined) {
        nextOccurrences[leg.id] = leg;
      }
      if (
        Number(leg.departureMinute) >= fromMinute &&
        Number(leg.departureMinute) < toMinute &&
        !settledSet.has(`leg-settle:${leg.id}`) &&
        ac.inFlightOccurrenceId !== leg.id &&
        !existingEventIds.has(`dep:${leg.id}`)
      ) {
        newlyMaterialized.push(leg);
      }
    }
  }

  newlyMaterialized.sort(compareOccurrences);
  const newDepartureEvents: QueuedSimulationEvent[] = [];
  for (const leg of newlyMaterialized) {
    const evId = asEventId(`dep:${leg.id}`);
    if (existingEventIds.has(evId)) continue;
    seq += 1;
    const ev: QueuedSimulationEvent = {
      id: evId,
      kind: 'departure',
      simMinute: leg.departureMinute,
      priority: EVENT_PRIORITY.DEPARTURES,
      sequence: seq,
      payload: { occurrenceId: leg.id },
    };
    newDepartureEvents.push(ev);
    existingEventIds.add(evId);
  }

  return {
    state: {
      ...state,
      occurrences: nextOccurrences,
      eventQueue:
        newDepartureEvents.length > 0
          ? [...state.eventQueue, ...newDepartureEvents]
          : state.eventQueue,
      eventSequenceCounter: seq,
    },
    newDepartureEvents,
    nextEventSequence: seq,
  };
}

/**
 * Executes unassignment + optional `cabinConfig` refit, `rebaseToAirportId`, or `sellAircraft`
 * on an aircraft currently on the ground at `maintenanceBaseId` after turnaround (`ADR 0015 §4.3`).
 */
export function executeTailFollowupAtBase(params: {
  readonly state: WorldState;
  readonly aircraftId: AircraftId;
  readonly atMinute: SimMinute;
  readonly catalog: CatalogIndex;
  readonly followup?: PendingTailTransitionFollowup | undefined;
  readonly settlementTag: string;
  readonly recordDisruption?: boolean;
}): {
  readonly state: WorldState;
  readonly ledgerEntries: readonly SimulationLedgerEntry[];
} {
  const { aircraftId, atMinute, catalog, followup, settlementTag } = params;
  let workingState = voidUnflownAircraftOccurrencesFrom({
    state: params.state,
    aircraftId,
    fromMinute: atMinute,
    ...(params.recordDisruption !== undefined
      ? { recordDisruption: params.recordDisruption }
      : {}),
  }).state;

  const aircraft = workingState.fleet[aircraftId];
  if (!aircraft || aircraft.lifecycle === 'sold') {
    return { state: workingState, ledgerEntries: [] };
  }
  const airline = workingState.airlines[aircraft.ownerAirlineId];
  const aircraftType = catalog.aircraftTypes.get(aircraft.typeId);
  if (!airline || !aircraftType) {
    return { state: workingState, ledgerEntries: [] };
  }

  workingState = clampPriorLegReservedDwellForTransition({
    state: workingState,
    aircraftId,
    turnaroundMinutes: aircraftType.turnaroundMinutes,
  });

  // Archive activeRevision only if still referenced by retained historical occurrences on `aircraftId`.
  const prevSched = workingState.schedules[aircraftId];
  const referencedRevIds = new Set<string>();
  for (const occ of getOccurrencesForAircraft(workingState.occurrences, aircraftId)) {
    referencedRevIds.add(occ.revisionId);
  }
  const archivedMap = new Map<string, ScheduleRevision>();
  for (const arch of prevSched?.archivedRevisions ?? []) {
    if (referencedRevIds.has(arch.revisionId)) {
      archivedMap.set(arch.revisionId, arch);
    }
  }
  if (prevSched?.activeRevision && referencedRevIds.has(prevSched.activeRevision.revisionId)) {
    archivedMap.set(prevSched.activeRevision.revisionId, prevSched.activeRevision);
  }
  const keptArchived = [...archivedMap.values()];

  const nextSchedule: AircraftScheduleState = {
    aircraftId,
    activeRevision: null,
    pendingRevisions: [],
    ...(keptArchived.length > 0 ? { archivedRevisions: keptArchived } : {}),
  };

  // Clear pendingTransition and any queued revision_activation / tail_transition events for `aircraftId`.
  const cleanAircraftBase = { ...aircraft };
  Reflect.deleteProperty(cleanAircraftBase, 'pendingTransition');
  let updatedAircraft: AircraftState = cleanAircraftBase;
  let updatedAirline = airline;
  let updatedSettledIds = workingState.settledIds;
  const ledgerEntries: SimulationLedgerEntry[] = [];
  let updatedAccumulator = workingState.weekAccumulator;

  // 1. Optional cabin refit (gracefully skips deduction if cash fell below refitCostCents after queueing).
  if (followup?.cabinConfig !== undefined && hasRealAircraftPhysics(aircraftType)) {
    const prevConfig = resolveAircraftCabinConfig(aircraftType, updatedAircraft.cabinConfig);
    const nextConfig = resolveAircraftCabinConfig(aircraftType, followup.cabinConfig);
    if (!areCabinConfigsEqual(aircraftType, prevConfig, nextConfig)) {
      const refitCostCents = computeCabinRefitCostCents(prevConfig, nextConfig, aircraftType);
      const settlementId = `cabin-refit:${aircraftId}:${settlementTag}`;
      const posted = postCabinRefitExpense({
        airlineId: updatedAirline.id,
        balances: updatedAirline.ledger,
        refitCostCents,
        settlementId,
        settledIds: new Set(updatedSettledIds),
      });
      if (posted.ok) {
        updatedAirline = {
          ...updatedAirline,
          ledger: posted.balances,
        };
        updatedAircraft = {
          ...updatedAircraft,
          cabinConfig: nextConfig,
        };
        ledgerEntries.push(...posted.entries);
        if (!posted.skippedDuplicate && refitCostCents > 0n) {
          updatedSettledIds = [...updatedSettledIds, settlementId];
        }
      }
    }
  }

  // 2. Optional rebase to another owned compatible operating base.
  if (followup?.rebaseToAirportId !== undefined) {
    const newBaseId = followup.rebaseToAirportId;
    const newBaseAirport = catalog.airports.get(newBaseId);
    if (
      newBaseAirport &&
      getAirlineOperatingBaseIds(updatedAirline).includes(newBaseId) &&
      validateAirportAircraftCompatibility(
        newBaseAirport,
        aircraftType,
        updatedAircraft.cabinConfig,
      ) === null
    ) {
      updatedAircraft = {
        ...updatedAircraft,
        maintenanceBaseId: newBaseId,
        currentAirportId: newBaseId,
        rebasedAtMinute: atMinute,
      };
    }
  }

  // 3. Optional immediate aircraft sale at base.
  if (followup?.sellAircraft === true) {
    const ageMinutes = Math.max(0, Number(atMinute) - Number(updatedAircraft.purchasedAtMinute));
    const settlementId = `sell:${aircraftId}`;
    const sale = postAircraftSale({
      airlineId: updatedAirline.id,
      balances: updatedAirline.ledger,
      purchasePriceCents: updatedAircraft.purchasePriceCents,
      accumulatedDepreciationCents: updatedAircraft.accumulatedDepreciationCents,
      ageMinutes,
      settlementId,
      settledIds: new Set(updatedSettledIds),
    });
    updatedAirline = {
      ...updatedAirline,
      ledger: sale.balances,
    };
    updatedAircraft = {
      ...updatedAircraft,
      lifecycle: 'sold',
      saleSettlementId: settlementId,
    };
    ledgerEntries.push(...sale.entries);
    if (!sale.skippedDuplicate) {
      updatedSettledIds = [...updatedSettledIds, settlementId];
      const proceeds = computeAircraftSaleProceedsCents(
        updatedAircraft.purchasePriceCents,
        ageMinutes,
      );
      const bookValue =
        updatedAircraft.purchasePriceCents - updatedAircraft.accumulatedDepreciationCents;
      const gainOrLoss = proceeds - bookValue;
      const weekIdx = Math.floor(Number(atMinute) / MINUTES_PER_WEEK);
      updatedAccumulator = updateAirlineWeekBucket(
        getOrCreateWeekAccumulator(workingState, weekIdx),
        updatedAirline.id,
        (prev) => ({
          ...prev,
          disposalGainOrLossCents: prev.disposalGainOrLossCents + gainOrLoss,
        }),
      );
    }
  }

  const cleanedQueue = workingState.eventQueue.filter((ev) => {
    if (
      (ev.kind === 'revision_activation' ||
        ev.kind === 'tail_transition' ||
        ev.kind === 'aircraft_retirement') &&
      ev.payload.aircraftId === aircraftId
    ) {
      return false;
    }
    return true;
  });

  return {
    state: {
      ...workingState,
      airlines: {
        ...workingState.airlines,
        [updatedAirline.id]: updatedAirline,
      },
      fleet: {
        ...workingState.fleet,
        [aircraftId]: updatedAircraft,
      },
      schedules: {
        ...workingState.schedules,
        [aircraftId]: nextSchedule,
      },
      settledIds: updatedSettledIds,
      eventQueue: cleanedQueue,
      ...(updatedAccumulator !== undefined ? { weekAccumulator: updatedAccumulator } : {}),
    },
    ledgerEntries,
  };
}

/**
 * Validates that a proposed `cabinConfig` does not render any unique `(originId, destinationId)`
 * leg in `aircraft`'s active schedule physically impossible to dispatch under `computeAllowedFlightEnvelope`
 * (`ADR 0014` / `ADR 0015` schedule-preserving cabin refits).
 */
export function validateCabinConfigAgainstScheduledLegs(params: {
  readonly state: WorldState;
  readonly aircraft: AircraftState;
  readonly aircraftType: AircraftTypeFixture;
  readonly cabinConfig: AircraftCabinConfig;
  readonly catalog: CatalogIndex;
}): ValidationResult<undefined> {
  const { state, aircraft, aircraftType, cabinConfig, catalog } = params;
  if (!hasRealAircraftPhysics(aircraftType)) {
    return { ok: true, value: undefined };
  }
  const activeRev = state.schedules[aircraft.id]?.activeRevision;
  if (!activeRev || activeRev.rotations.length === 0) {
    return { ok: true, value: undefined };
  }

  const nextConfig = resolveAircraftCabinConfig(aircraftType, cabinConfig);
  const uniqueLegs = new Map<
    string,
    {
      readonly originId: AirportId;
      readonly destinationId: AirportId;
      readonly maxBoardedPassengers: number | null;
    }
  >();

  for (const rot of activeRev.rotations) {
    for (const leg of rot.legs) {
      const svc = state.services[leg.serviceId];
      if (!svc) continue;
      const cap = svc.maxBoardedPassengers ?? null;
      const key = `${svc.originId}|${svc.destinationId}|${cap === null ? 'none' : String(cap)}`;
      if (!uniqueLegs.has(key)) {
        uniqueLegs.set(key, {
          originId: svc.originId,
          destinationId: svc.destinationId,
          maxBoardedPassengers: cap,
        });
      }
    }
  }

  for (const key of [...uniqueLegs.keys()].sort(compareCodepoint)) {
    const legSpec = uniqueLegs.get(key);
    if (!legSpec) continue;
    const feas = validatePhysicalLegFeasibility({
      catalog,
      originId: legSpec.originId,
      destinationId: legSpec.destinationId,
      aircraftType,
      cabinConfig: nextConfig,
      maxBoardedPassengers: legSpec.maxBoardedPassengers,
    });
    if (!feas.ok) {
      const origAp = catalog.airports.get(legSpec.originId);
      const destAp = catalog.airports.get(legSpec.destinationId);
      const originCode = origAp?.iataCode ?? String(legSpec.originId);
      const destinationCode = destAp?.iataCode ?? String(legSpec.destinationId);
      return {
        ok: false,
        error: {
          code: feas.error.code,
          message: `Cabin configuration makes scheduled leg ${originCode}->${destinationCode} impossible to dispatch on "${aircraft.id}": ${feas.error.message}`,
          details: {
            ...(feas.error.details ?? {}),
            reason: 'CABIN_REFIT_BREAKS_SCHEDULED_LEG',
            aircraftId: aircraft.id,
            originId: legSpec.originId,
            destinationId: legSpec.destinationId,
            originCode,
            destinationCode,
          },
          params: {
            aircraftId: aircraft.id,
            originCode,
            destinationCode,
          },
        },
      };
    }
  }

  return { ok: true, value: undefined };
}

function normalizePositiveCabinMap(
  raw: Partial<Readonly<Record<CabinClass4, number>>> | undefined,
): Partial<Record<CabinClass4, number>> | undefined {
  if (!raw) return undefined;
  const out: Partial<Record<CabinClass4, number>> = {};
  let hasAny = false;
  for (const cls of CABIN_CLASS4_ORDER) {
    const v = raw[cls];
    if (v !== undefined && v > 0) {
      out[cls] = v;
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

/**
 * Reconciles already-materialized unflown future occurrences of `aircraftId` in place after a
 * schedule-preserving cabin refit (`ADR 0015 RT-4b`): updates effective total and per-cabin seat
 * capacities while retaining existing bookings up to each cabin's new seat count (trimming/releasing
 * only excess seats cleanly across connecting itineraries when a cabin shrinks).
 */
export function reconcileAircraftOccurrencesAfterCabinRefit(params: {
  readonly state: WorldState;
  readonly aircraftId: AircraftId;
  readonly aircraftType: AircraftTypeFixture;
  readonly nextConfig: AircraftCabinConfig;
  readonly fromMinute: SimMinute;
  readonly recordDisruption?: boolean;
}): {
  readonly state: WorldState;
  readonly updatedOccurrenceIds: readonly OccurrenceId[];
  readonly trimmedBookingIds: readonly BookingId[];
  readonly cancelledBookingIds: readonly BookingId[];
} {
  const { state, aircraftId, aircraftType, nextConfig, fromMinute } = params;
  const shouldRecordDisruption = params.recordDisruption ?? true;
  const aircraft = state.fleet[aircraftId];
  if (!aircraft) {
    return {
      state,
      updatedOccurrenceIds: [],
      trimmedBookingIds: [],
      cancelledBookingIds: [],
    };
  }

  const settledSet = new Set<string>(state.settledIds);
  const fromMinNum = Number(fromMinute);

  const airborneOccIds = new Set<string>();
  for (const ac of Object.values(state.fleet)) {
    if (ac.inFlightOccurrenceId) {
      airborneOccIds.add(ac.inFlightOccurrenceId);
    }
  }

  const targetOccurrences = Object.values(state.occurrences)
    .filter(
      (occ) =>
        occ.aircraftId === aircraftId &&
        occ.isFerry !== true &&
        occ.id !== aircraft.inFlightOccurrenceId &&
        !settledSet.has(`leg-settle:${occ.id}`) &&
        Number(occ.departureMinute) >= fromMinNum,
    )
    .sort(compareOccurrences);

  if (targetOccurrences.length === 0) {
    return {
      state,
      updatedOccurrenceIds: [],
      trimmedBookingIds: [],
      cancelledBookingIds: [],
    };
  }

  const nextOccurrences: Record<string, ScheduledLegState> = { ...state.occurrences };
  const nextBookings: Record<string, BookingManifestState> = { ...state.bookings };
  const updatedOccurrenceIds: OccurrenceId[] = [];
  const trimmedBookingIds: BookingId[] = [];
  const cancelledBookingIds: BookingId[] = [];
  let spilledPassengers = 0;

  const decrementOccurrenceSeats = (occId: OccurrenceId, cabin: CabinClass4, seats: number): void => {
    const cur = nextOccurrences[occId];
    if (!cur || seats <= 0) return;
    const nextReserved = Math.max(0, cur.reservedSeats - seats);
    if (cur.reservedSeatsByCabin) {
      const nextByCabin: Partial<Record<CabinClass4, number>> = { ...cur.reservedSeatsByCabin };
      const prevCabin = nextByCabin[cabin] ?? 0;
      const updatedCabin = Math.max(0, prevCabin - seats);
      if (updatedCabin > 0) {
        nextByCabin[cabin] = updatedCabin;
      } else {
        Reflect.deleteProperty(nextByCabin, cabin);
      }
      const norm = normalizePositiveCabinMap(nextByCabin);
      const updatedOcc: ScheduledLegState = {
        ...cur,
        reservedSeats: nextReserved,
      };
      if (norm !== undefined) {
        nextOccurrences[occId] = { ...updatedOcc, reservedSeatsByCabin: norm };
      } else {
        const clean = { ...updatedOcc };
        Reflect.deleteProperty(clean, 'reservedSeatsByCabin');
        nextOccurrences[occId] = clean;
      }
    } else {
      nextOccurrences[occId] = {
        ...cur,
        reservedSeats: nextReserved,
      };
    }
  };

  for (const origOcc of targetOccurrences) {
    const curOcc = nextOccurrences[origOcc.id];
    if (!curOcc) continue;
    const svc = state.services[curOcc.serviceId];
    const newCapacity = resolveEffectiveLegSeatCapacity(
      aircraftType,
      nextConfig,
      svc?.maxBoardedPassengers,
    );
    const newCabinCaps = resolveEffectiveCabinClass4Capacities(
      aircraftType,
      nextConfig,
      newCapacity,
    );

    if (curOcc.capacity !== newCapacity) {
      nextOccurrences[curOcc.id] = {
        ...curOcc,
        capacity: newCapacity,
      };
      updatedOccurrenceIds.push(curOcc.id);
    }

    const sortedTouchingIds = Object.keys(nextBookings)
      .filter((bid) => nextBookings[bid]?.itinerary.legOccurrenceIds.includes(curOcc.id))
      .sort(compareCodepoint);

    for (const cabin of CABIN_CLASS4_ORDER) {
      const capForCabin = newCabinCaps[cabin];
      let bookedInCabin = 0;
      const cabinManifestIds: string[] = [];
      for (const bid of sortedTouchingIds) {
        const m = nextBookings[bid];
        if (!m) continue;
        const mCabin: CabinClass4 = m.itinerary.cabinClass ?? 'economy';
        if (mCabin === cabin) {
          bookedInCabin += m.passengerCount;
          cabinManifestIds.push(bid);
        }
      }

      let excess = bookedInCabin - capForCabin;
      if (excess <= 0) continue;

      // Pass 1: trim unstarted bookings (`settledLegOccurrenceIds.length === 0` and no airborne leg).
      for (const bid of cabinManifestIds) {
        if (excess <= 0) break;
        const manifest = nextBookings[bid];
        if (!manifest) continue;
        const hasLockedEarlierLeg =
          manifest.settledLegOccurrenceIds.length > 0 ||
          manifest.itinerary.legOccurrenceIds.some((id) => airborneOccIds.has(id));
        if (hasLockedEarlierLeg) continue;

        const drop = Math.min(excess, manifest.passengerCount);
        for (const legOccId of manifest.itinerary.legOccurrenceIds) {
          decrementOccurrenceSeats(legOccId, cabin, drop);
        }

        if (drop >= manifest.passengerCount) {
          Reflect.deleteProperty(nextBookings, bid);
          cancelledBookingIds.push(manifest.id);
        } else {
          const origPax = BigInt(manifest.passengerCount);
          const nextPaxNum = manifest.passengerCount - drop;
          const nextPax = BigInt(nextPaxNum);
          const nextTotalRev = manifest.itinerary.totalFareCents * nextPax;
          const nextLegRevs: bigint[] = [];
          let allocated = 0n;
          for (let i = 0; i < manifest.legRevenueCents.length; i += 1) {
            if (i === manifest.legRevenueCents.length - 1) {
              nextLegRevs.push(nextTotalRev - allocated);
            } else {
              const origLegRev = manifest.legRevenueCents[i] ?? 0n;
              const share = (origLegRev * nextPax) / origPax;
              nextLegRevs.push(share);
              allocated += share;
            }
          }
          nextBookings[bid] = {
            ...manifest,
            passengerCount: nextPaxNum,
            legRevenueCents: nextLegRevs,
          };
          trimmedBookingIds.push(manifest.id);
        }
        excess -= drop;
        spilledPassengers += drop;
      }

      // Pass 2: if excess remains from in-transit connecting bookings, truncate before `curOcc.id`.
      for (const bid of cabinManifestIds) {
        if (excess <= 0) break;
        const manifest = nextBookings[bid];
        if (!manifest) continue;
        const legIdx = manifest.itinerary.legOccurrenceIds.indexOf(curOcc.id);
        if (legIdx <= 0) continue;

        for (let i = legIdx; i < manifest.itinerary.legOccurrenceIds.length; i += 1) {
          const dropOccId = manifest.itinerary.legOccurrenceIds[i];
          if (dropOccId) {
            decrementOccurrenceSeats(dropOccId, cabin, manifest.passengerCount);
          }
        }

        const retainedLegIds = manifest.itinerary.legOccurrenceIds.slice(0, legIdx);
        const retainedConnections = manifest.itinerary.connectionKinds.slice(0, legIdx - 1);
        const retainedLegRevs = manifest.legRevenueCents.slice(0, legIdx);
        const retainedSettled = manifest.settledLegOccurrenceIds.filter((id) =>
          retainedLegIds.includes(id),
        );
        const allRetainedSettled = retainedLegIds.every((id) => retainedSettled.includes(id));
        const nextStatus = allRetainedSettled ? 'completed' : 'inTransit';
        const lastRetainedOccId = retainedLegIds[retainedLegIds.length - 1];
        const lastRetainedOcc = lastRetainedOccId ? nextOccurrences[lastRetainedOccId] : undefined;
        const nextArrivalMinute = lastRetainedOcc
          ? lastRetainedOcc.arrivalMinute
          : manifest.itinerary.arrivalMinute;

        let revSum = 0n;
        for (const r of retainedLegRevs) revSum += r;
        const paxBig = BigInt(manifest.passengerCount);
        const qFare = revSum / paxBig;
        const remPax = Number(revSum % paxBig);

        trimmedBookingIds.push(manifest.id);

        if (remPax === 0) {
          nextBookings[bid] = {
            ...manifest,
            itinerary: {
              ...manifest.itinerary,
              legOccurrenceIds: retainedLegIds,
              connectionKinds: retainedConnections,
              totalFareCents: qFare,
              arrivalMinute: nextArrivalMinute,
            },
            legRevenueCents: retainedLegRevs,
            settledLegOccurrenceIds: retainedSettled,
            status: nextStatus,
          };
        } else {
          const paxLow = manifest.passengerCount - remPax;
          const allocateSplitLegRevs = (subPax: number, targetTotal: bigint): bigint[] => {
            if (retainedLegRevs.length === 1) return [targetTotal];
            const out: bigint[] = [];
            let alloc = 0n;
            for (let idx = 0; idx < retainedLegRevs.length; idx += 1) {
              if (idx === retainedLegRevs.length - 1) {
                out.push(targetTotal - alloc);
              } else {
                const origLegRev = retainedLegRevs[idx] ?? 0n;
                const share = revSum > 0n ? (origLegRev * BigInt(subPax)) / paxBig : 0n;
                out.push(share);
                alloc += share;
              }
            }
            return out;
          };

          const lowTotal = qFare * BigInt(paxLow);
          const lowLegRevs = allocateSplitLegRevs(paxLow, lowTotal);
          const highTotal = revSum - lowTotal;
          const highLegRevs = retainedLegRevs.map((orig, idx) => orig - (lowLegRevs[idx] ?? 0n));

          if (paxLow > 0) {
            nextBookings[bid] = {
              ...manifest,
              passengerCount: paxLow,
              itinerary: {
                ...manifest.itinerary,
                legOccurrenceIds: retainedLegIds,
                connectionKinds: retainedConnections,
                totalFareCents: qFare,
                arrivalMinute: nextArrivalMinute,
              },
              legRevenueCents: lowLegRevs,
              settledLegOccurrenceIds: retainedSettled,
              status: nextStatus,
            };
          }

          let remBookingId = asBookingId(`${manifest.id}:refit`);
          let suffix = 2;
          while (nextBookings[remBookingId] !== undefined || state.bookings[remBookingId] !== undefined) {
            remBookingId = asBookingId(`${manifest.id}:refit${String(suffix)}`);
            suffix += 1;
          }
          const targetId = paxLow > 0 ? remBookingId : manifest.id;
          nextBookings[targetId] = {
            ...manifest,
            id: targetId,
            passengerCount: remPax,
            itinerary: {
              ...manifest.itinerary,
              legOccurrenceIds: retainedLegIds,
              connectionKinds: retainedConnections,
              totalFareCents: highTotal / BigInt(remPax),
              arrivalMinute: nextArrivalMinute,
            },
            legRevenueCents: highLegRevs,
            settledLegOccurrenceIds: retainedSettled,
            status: nextStatus,
          };
        }

        excess -= manifest.passengerCount;
        spilledPassengers += manifest.passengerCount;
      }
    }
  }

  let nextState: WorldState = {
    ...state,
    occurrences: nextOccurrences,
    bookings: nextBookings,
  };
  if (shouldRecordDisruption && spilledPassengers > 0) {
    nextState = recordAirlineDisruptionPassengers({
      state: nextState,
      airlineId: aircraft.ownerAirlineId,
      atMinute: state.clock.simMinute,
      voidedPassengers: spilledPassengers,
    });
  }

  return {
    state: nextState,
    updatedOccurrenceIds,
    trimmedBookingIds,
    cancelledBookingIds,
  };
}

/**
 * Applies a staged schedule-preserving `reconfigure_cabin` transition once `aircraftId` has
 * returned to `maintenanceBaseId` and completed ground turnaround (`ADR 0015 RT-4b`).
 * Keeps `aircraft.schedule` intact and reconciles unflown future occurrences in place.
 */
export function executeSchedulePreservingCabinRefitAtBase(params: {
  readonly state: WorldState;
  readonly aircraftId: AircraftId;
  readonly atMinute: SimMinute;
  readonly catalog: CatalogIndex;
  readonly cabinConfig: AircraftCabinConfig;
  readonly settlementTag: string;
}): {
  readonly state: WorldState;
  readonly ledgerEntries: readonly SimulationLedgerEntry[];
} {
  const { state, aircraftId, atMinute, catalog, cabinConfig, settlementTag } = params;
  const aircraft = state.fleet[aircraftId];
  if (!aircraft || aircraft.lifecycle !== 'active') {
    return { state, ledgerEntries: [] };
  }
  const airline = state.airlines[aircraft.ownerAirlineId];
  const aircraftType = catalog.aircraftTypes.get(aircraft.typeId);
  if (!airline || !aircraftType || !hasRealAircraftPhysics(aircraftType)) {
    return { state, ledgerEntries: [] };
  }

  const cleanAircraftBase = { ...aircraft };
  Reflect.deleteProperty(cleanAircraftBase, 'pendingTransition');

  let updatedAircraft: AircraftState = cleanAircraftBase;
  let updatedAirline = airline;
  let updatedSettledIds = state.settledIds;
  const ledgerEntries: SimulationLedgerEntry[] = [];
  let appliedNextConfig: AircraftCabinConfig | null = null;

  const prevConfig = resolveAircraftCabinConfig(aircraftType, aircraft.cabinConfig);
  const nextConfig = resolveAircraftCabinConfig(aircraftType, cabinConfig);
  const baseAirport = catalog.airports.get(aircraft.maintenanceBaseId);
  const baseCompatErr = baseAirport
    ? validateAirportAircraftCompatibility(baseAirport, aircraftType, nextConfig)
    : null;
  const schedCheck = validateCabinConfigAgainstScheduledLegs({
    state,
    aircraft,
    aircraftType,
    cabinConfig: nextConfig,
    catalog,
  });

  if (
    baseCompatErr === null &&
    schedCheck.ok &&
    !areCabinConfigsEqual(aircraftType, prevConfig, nextConfig)
  ) {
    const refitCostCents = computeCabinRefitCostCents(prevConfig, nextConfig, aircraftType);
    const settlementId = `cabin-refit:${aircraftId}:${settlementTag}`;
    const posted = postCabinRefitExpense({
      airlineId: updatedAirline.id,
      balances: updatedAirline.ledger,
      refitCostCents,
      settlementId,
      settledIds: new Set(updatedSettledIds),
    });
    if (posted.ok) {
      updatedAirline = {
        ...updatedAirline,
        ledger: posted.balances,
      };
      updatedAircraft = {
        ...updatedAircraft,
        cabinConfig: nextConfig,
      };
      ledgerEntries.push(...posted.entries);
      if (!posted.skippedDuplicate && refitCostCents > 0n) {
        updatedSettledIds = [...updatedSettledIds, settlementId];
      }
      appliedNextConfig = nextConfig;
    }
  }

  const cleanedQueue = state.eventQueue.filter(
    (ev) => !(ev.kind === 'tail_transition' && ev.payload.aircraftId === aircraftId),
  );

  let nextState: WorldState = {
    ...state,
    airlines: {
      ...state.airlines,
      [updatedAirline.id]: updatedAirline,
    },
    fleet: {
      ...state.fleet,
      [aircraftId]: updatedAircraft,
    },
    settledIds: updatedSettledIds,
    eventQueue: cleanedQueue,
  };

  if (appliedNextConfig !== null) {
    nextState = reconcileAircraftOccurrencesAfterCabinRefit({
      state: nextState,
      aircraftId,
      aircraftType,
      nextConfig: appliedNextConfig,
      fromMinute: atMinute,
      recordDisruption: false,
    }).state;
  }

  return {
    state: nextState,
    ledgerEntries,
  };
}

/**
 * Executes an armed `aircraft.pendingTransition` at `atMinute` (`priority 20`, immediately after
 * post-landing `turnaroundMinutes` completes).
 */
export function executePendingTailTransitionAtGround(params: {
  readonly state: WorldState;
  readonly aircraftId: AircraftId;
  readonly atMinute: SimMinute;
  readonly catalog: CatalogIndex;
  readonly nextEventSequence: number;
}): {
  readonly state: WorldState;
  readonly ledgerEntries: readonly SimulationLedgerEntry[];
  readonly newDepartureEvents: readonly QueuedSimulationEvent[];
  readonly nextEventSequence: number;
} {
  const { state, aircraftId, atMinute, catalog } = params;
  let seq = params.nextEventSequence;
  const aircraft = state.fleet[aircraftId];
  const pt = aircraft?.pendingTransition;

  if (!aircraft || aircraft.lifecycle !== 'active' || !pt) {
    return {
      state,
      ledgerEntries: [],
      newDepartureEvents: [],
      nextEventSequence: seq,
    };
  }

  // If aircraft is still airborne, arrival handler will schedule a fresh tail_transition upon landing.
  if (aircraft.inFlightOccurrenceId !== undefined && aircraft.inFlightOccurrenceId !== null) {
    return {
      state,
      ledgerEntries: [],
      newDepartureEvents: [],
      nextEventSequence: seq,
    };
  }

  // If ground turnaround is not yet complete, reschedule at `groundOccupancyUntilMinute`.
  if (Number(aircraft.groundOccupancyUntilMinute) > Number(atMinute)) {
    const evId = asEventId(
      `tail-trans:${aircraftId}:${String(aircraft.groundOccupancyUntilMinute)}`,
    );
    if (!state.eventQueue.some((e) => e.id === evId)) {
      seq += 1;
      const deferredEv: QueuedSimulationEvent = {
        id: evId,
        kind: 'tail_transition',
        simMinute: aircraft.groundOccupancyUntilMinute,
        priority: EVENT_PRIORITY.STAGED_LIFECYCLE_AND_RETIREMENT,
        sequence: seq,
        payload: { aircraftId },
      };
      return {
        state: {
          ...state,
          eventQueue: [...state.eventQueue, deferredEv],
          eventSequenceCounter: seq,
        },
        ledgerEntries: [],
        newDepartureEvents: [],
        nextEventSequence: seq,
      };
    }
    return {
      state,
      ledgerEntries: [],
      newDepartureEvents: [],
      nextEventSequence: seq,
    };
  }

  const aircraftType = catalog.aircraftTypes.get(aircraft.typeId);
  if (!aircraftType) {
    return {
      state,
      ledgerEntries: [],
      newDepartureEvents: [],
      nextEventSequence: seq,
    };
  }

  if (pt.action.kind === 'reconfigure_cabin') {
    if (aircraft.currentAirportId !== aircraft.maintenanceBaseId) {
      // Wait until the active rotation returns the aircraft to `maintenanceBaseId`.
      return {
        state,
        ledgerEntries: [],
        newDepartureEvents: [],
        nextEventSequence: seq,
      };
    }
    const res = executeSchedulePreservingCabinRefitAtBase({
      state,
      aircraftId,
      atMinute,
      catalog,
      cabinConfig: pt.action.cabinConfig,
      settlementTag: `pt:${String(pt.queuedAtMinute)}:${String(atMinute)}`,
    });
    return {
      state: res.state,
      ledgerEntries: res.ledgerEntries,
      newDepartureEvents: [],
      nextEventSequence: seq,
    };
  }

  if (pt.action.kind === 'unassign_and_followup') {
    if (aircraft.currentAirportId !== aircraft.maintenanceBaseId) {
      // Wait until the active rotation returns the aircraft to `maintenanceBaseId`.
      return {
        state,
        ledgerEntries: [],
        newDepartureEvents: [],
        nextEventSequence: seq,
      };
    }
    const res = executeTailFollowupAtBase({
      state,
      aircraftId,
      atMinute,
      catalog,
      followup: pt.action,
      settlementTag: `pt:${String(pt.queuedAtMinute)}:${String(atMinute)}`,
      recordDisruption: false,
    });
    return {
      state: res.state,
      ledgerEntries: res.ledgerEntries,
      newDepartureEvents: [],
      nextEventSequence: seq,
    };
  }

  if (pt.action.kind === 'ferry_recall_to_base') {
    if (aircraft.currentAirportId === aircraft.maintenanceBaseId) {
      const res = executeTailFollowupAtBase({
        state,
        aircraftId,
        atMinute,
        catalog,
        followup: pt.action.followup,
        settlementTag: `ferry:${String(pt.queuedAtMinute)}:${String(atMinute)}`,
      });
      return {
        state: res.state,
        ledgerEntries: res.ledgerEntries,
        newDepartureEvents: [],
        nextEventSequence: seq,
      };
    }

    // At outstation: ensure commercial legs are voided and positioning ferry is dispatched if not yet scheduled.
    const settledSet = new Set<string>(state.settledIds);
    const hasPendingFerry = getOccurrencesForAircraft(state.occurrences, aircraftId).some(
      (occ) => occ.isFerry === true && !settledSet.has(`leg-settle:${occ.id}`),
    );
    if (hasPendingFerry) {
      return {
        state,
        ledgerEntries: [],
        newDepartureEvents: [],
        nextEventSequence: seq,
      };
    }

    let workingState = voidUnflownAircraftOccurrencesFrom({
      state,
      aircraftId,
      fromMinute: atMinute,
    }).state;
    workingState = clampPriorLegReservedDwellForTransition({
      state: workingState,
      aircraftId,
      turnaroundMinutes: aircraftType.turnaroundMinutes,
    });

    // Clear activeRevision to empty while keeping referenced archived revisions.
    const prevSched = workingState.schedules[aircraftId];
    const referencedRevIds = new Set<string>();
    for (const occ of getOccurrencesForAircraft(workingState.occurrences, aircraftId)) {
      referencedRevIds.add(occ.revisionId);
    }
    const archived: ScheduleRevision[] = [];
    for (const arch of prevSched?.archivedRevisions ?? []) {
      if (referencedRevIds.has(arch.revisionId)) archived.push(arch);
    }
    if (prevSched?.activeRevision && referencedRevIds.has(prevSched.activeRevision.revisionId)) {
      archived.push(prevSched.activeRevision);
    }
    workingState = {
      ...workingState,
      schedules: {
        ...workingState.schedules,
        [aircraftId]: {
          aircraftId,
          activeRevision: {
            revisionId: asRevisionId(`rev:ferry-clear:${aircraftId}:${String(atMinute)}`),
            effectiveFromMinute: Number(atMinute),
            rotations: [],
          },
          pendingRevisions: [],
          ...(archived.length > 0 ? { archivedRevisions: archived } : {}),
        },
      },
    };

    const ferryRes = dispatchPositioningFerryToBase({
      state: workingState,
      aircraftId,
      earliestDepartureMinute: Number(atMinute),
      catalog,
      preferredHops: pt.action.ferryHopAirportIds,
      nextEventSequence: seq,
    });
    return {
      state: ferryRes.state,
      ledgerEntries: [],
      newDepartureEvents: ferryRes.departureEvents,
      nextEventSequence: ferryRes.nextEventSequence,
    };
  }

  // `pt.action.kind === 'set_schedule'`
  if (
    pt.trigger === 'base_touchdown' &&
    aircraft.currentAirportId !== aircraft.maintenanceBaseId
  ) {
    return {
      state,
      ledgerEntries: [],
      newDepartureEvents: [],
      nextEventSequence: seq,
    };
  }

  seq += 1;
  const newRevId = asRevisionId(`rev:rt:${aircraftId}:${String(atMinute)}:${String(seq)}`);

  if (aircraft.currentAirportId !== aircraft.maintenanceBaseId) {
    // Outstation `next_touchdown` activation
    const match = evaluateNextTouchdownScheduleMatch({
      state,
      aircraft,
      aircraftType,
      rotations: pt.action.rotations,
      readyAirportId: aircraft.currentAirportId,
      readyMinute: Number(atMinute),
      targetRevisionId: newRevId,
      catalog,
    });
    if (!match.eligible) {
      // Downgrade safely to `base_touchdown` if timing slipped past `revisedNextDepartureMinute`.
      return {
        state: {
          ...state,
          fleet: {
            ...state.fleet,
            [aircraftId]: {
              ...aircraft,
              pendingTransition: {
                ...pt,
                trigger: 'base_touchdown',
              },
            },
          },
        },
        ledgerEntries: [],
        newDepartureEvents: [],
        nextEventSequence: seq,
      };
    }

    let workingState = voidUnflownAircraftOccurrencesFrom({
      state,
      aircraftId,
      fromMinute: atMinute,
      recordDisruption: false,
    }).state;
    workingState = clampPriorLegReservedDwellForTransition({
      state: workingState,
      aircraftId,
      turnaroundMinutes: aircraftType.turnaroundMinutes,
    });

    const nextOccurrences: Record<string, ScheduledLegState> = { ...workingState.occurrences };
    for (const bLeg of match.bridgeLegs) {
      nextOccurrences[bLeg.id] = bLeg;
    }

    const prevSched = workingState.schedules[aircraftId];
    const referencedRevIds = new Set<string>();
    for (const occ of Object.values(nextOccurrences)) {
      if (occ.aircraftId === aircraftId && occ.revisionId !== newRevId) {
        referencedRevIds.add(occ.revisionId);
      }
    }
    const archivedMap = new Map<string, ScheduleRevision>();
    for (const arch of prevSched?.archivedRevisions ?? []) {
      if (referencedRevIds.has(arch.revisionId)) archivedMap.set(arch.revisionId, arch);
    }
    if (prevSched?.activeRevision && referencedRevIds.has(prevSched.activeRevision.revisionId)) {
      archivedMap.set(prevSched.activeRevision.revisionId, prevSched.activeRevision);
    }
    const keptArchived = [...archivedMap.values()];

    const cleanAircraft = { ...aircraft };
    Reflect.deleteProperty(cleanAircraft, 'pendingTransition');
    const activatedState: WorldState = {
      ...workingState,
      fleet: {
        ...workingState.fleet,
        [aircraftId]: cleanAircraft,
      },
      schedules: {
        ...workingState.schedules,
        [aircraftId]: {
          aircraftId,
          activeRevision: {
            revisionId: newRevId,
            effectiveFromMinute: match.revisionEffectiveMinute,
            rotations: [...pt.action.rotations],
          },
          pendingRevisions: [],
          ...(keptArchived.length > 0 ? { archivedRevisions: keptArchived } : {}),
        },
      },
      occurrences: nextOccurrences,
    };

    const matRes = materializeAndEnqueueRealtimeDepartures({
      state: activatedState,
      aircraftIds: [aircraftId],
      fromMinute: Number(atMinute),
      catalog,
      nextEventSequence: seq,
    });
    return {
      state: matRes.state,
      ledgerEntries: [],
      newDepartureEvents: matRes.newDepartureEvents,
      nextEventSequence: matRes.nextEventSequence,
    };
  }

  // At `maintenanceBaseId`: void unflown occurrences and activate `pt.action.rotations` immediately from `atMinute`.
  let workingState = voidUnflownAircraftOccurrencesFrom({
    state,
    aircraftId,
    fromMinute: atMinute,
    recordDisruption: false,
  }).state;
  workingState = clampPriorLegReservedDwellForTransition({
    state: workingState,
    aircraftId,
    turnaroundMinutes: aircraftType.turnaroundMinutes,
  });

  const prevSched = workingState.schedules[aircraftId];
  const referencedRevIds = new Set<string>();
  for (const occ of getOccurrencesForAircraft(workingState.occurrences, aircraftId)) {
    referencedRevIds.add(occ.revisionId);
  }
  const archivedMap = new Map<string, ScheduleRevision>();
  for (const arch of prevSched?.archivedRevisions ?? []) {
    if (referencedRevIds.has(arch.revisionId)) archivedMap.set(arch.revisionId, arch);
  }
  if (prevSched?.activeRevision && referencedRevIds.has(prevSched.activeRevision.revisionId)) {
    archivedMap.set(prevSched.activeRevision.revisionId, prevSched.activeRevision);
  }
  const keptArchived = [...archivedMap.values()];

  const cleanAircraft = { ...aircraft };
  Reflect.deleteProperty(cleanAircraft, 'pendingTransition');
  const activatedState: WorldState = {
    ...workingState,
    fleet: {
      ...workingState.fleet,
      [aircraftId]: cleanAircraft,
    },
    schedules: {
      ...workingState.schedules,
      [aircraftId]: {
        aircraftId,
        activeRevision:
          pt.action.rotations.length > 0
            ? {
                revisionId: newRevId,
                effectiveFromMinute: Number(atMinute),
                rotations: [...pt.action.rotations],
              }
            : null,
        pendingRevisions: [],
        ...(keptArchived.length > 0 ? { archivedRevisions: keptArchived } : {}),
      },
    },
  };

  const matRes = materializeAndEnqueueRealtimeDepartures({
    state: activatedState,
    aircraftIds: [aircraftId],
    fromMinute: Number(atMinute),
    catalog,
    nextEventSequence: seq,
  });
  return {
    state: matRes.state,
    ledgerEntries: [],
    newDepartureEvents: matRes.newDepartureEvents,
    nextEventSequence: matRes.nextEventSequence,
  };
}
