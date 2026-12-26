import {
  AIRLINE_POLICY_COOLDOWN_MINUTES,
  AirlinePolicyStateSchema,
  CABIN_CLASS4_ORDER,
  MINUTES_PER_WEEK,
  areCabinConfigsEqual,
  asAircraftId,
  asEventId,
  asRevisionId,
  asSimMinute,
  compareCodepoint,
  computeCabinRefitCostCents,
  computeConfiguredCabinStats,
  computeMaxExtraFlightMinutes,
  computeMaxRepeatsPerDay,
  hasRealAircraftPhysics,
  isAircraftHighPlateauUncertifiedForAirport,
  normalizeCabinFaresNumber,
  resolveAircraftCabinConfig,
  resolveCarrierPositioningMode,
  resolveEffectiveLegSeatCapacity,
  resolveWorldClockMode,
  type AircraftCabinConfig,
  type AircraftId,
  type AircraftRef,
  type AirlineId,
  type AirlinePolicyState,
  type AirportId,
  type AircraftTypeId,
  type Command,
  type CommandBatch,
  type CommandEnvelope,
  type CommandId,
  type FlightLineId,
  type FlightLineTemplate,
  type PendingTailTransition,
  type PendingTailTransitionFollowup,
  type RotationTemplate,
  type ScheduleRevision,
  type SimMinute,
  type ThroughServiceId,
} from '@airline-tycoon/shared';
import { EVENT_PRIORITY } from '../clock/index.js';
import {
  DEFAULT_BASE_ESTABLISHMENT_COST_CENTS,
  postAircraftPurchase,
  postAircraftSale,
  postBaseEstablishment,
  postCabinRefitExpense,
  type SimulationLedgerEntry,
} from '../ledger/index.js';
import type { CatalogIndex } from '../network/catalog.js';
import {
  applyAcceptPartnership,
  applyEndPartnership,
  applyOfferPartnership,
  applySetPartnerLimit,
} from '../network/partnerships.js';
import {
  applyCancelService,
  applyCancelThroughService,
  applyUpsertService,
  applyUpsertThroughService,
  validateAllServiceDiscontinuations,
  validateThroughServiceHasMatchingSchedule,
} from '../network/services.js';
import {
  advanceBaselineSlotIndexCache,
  rebindBaselineSlotIndexCache,
  validateGlobalAirportSlots,
} from '../network/slots.js';
import {
  getAirlineOperatingBaseIds,
  getEffectiveAirlinePolicy,
  resolveTailOperationalState,
  type AircraftRetirementEvent,
  type AircraftScheduleState,
  type AircraftState,
  type FlightLineState,
  type QueuedSimulationEvent,
  type ScheduledLegState,
  type WorldState,
} from '../world/index.js';
import { computeDeliveryDilutedProficiencyBps } from '../step/brandReputation.js';
import {
  computeLegBlockMinutes,
  validateAirportAircraftCompatibility,
  type DomainValidationError,
  type ValidationResult,
} from './feasibility.js';
import {
  REALTIME_MATERIALIZATION_HORIZON_MINUTES,
  clampPriorLegReservedDwellForTransition,
  dispatchPositioningFerryToBase,
  evaluateNextTouchdownScheduleMatch,
  reconcileAircraftOccurrencesAfterCabinRefit,
  validateCabinConfigAgainstScheduledLegs,
  executePendingTailTransitionAtGround,
  executeTailFollowupAtBase,
  materializeAndEnqueueRealtimeDepartures,
  resolveFerryHopPathToBase,
  validatePendingTailFollowupUpfront,
  voidUnflownAircraftOccurrencesFrom,
} from './realtimeTransitions.js';
import {
  collectRetainedFrozenOccurrences,
  getOccurrencesForAircraft,
  getOrderedAircraftRevisions,
  materializeAircraftOccurrences,
  validateAircraftTimelineTransitions,
  validateCircularScheduleRevision,
} from './schedule.js';

export function resolveAircraftRef(
  ref: AircraftRef,
  batchRefs: ReadonlyMap<string, AircraftId>,
): ValidationResult<AircraftId> {
  if ('aircraftId' in ref) {
    return { ok: true, value: ref.aircraftId };
  }
  const resolved = batchRefs.get(ref.batchRef);
  if (!resolved) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Unresolved batch aircraft reference "${ref.batchRef}" (must follow a successful BuyAircraft in the same batch)`,
        details: { reason: 'UNRESOLVED_BATCH_REF', batchRef: ref.batchRef },
      },
    };
  }
  return { ok: true, value: resolved };
}

function allocateDeterministicAircraftId(state: WorldState): AircraftId {
  let counter = Object.keys(state.fleet).length + 1;
  while (state.fleet[`AC_${String(counter).padStart(4, '0')}`] !== undefined) {
    counter += 1;
  }
  return asAircraftId(`AC_${String(counter).padStart(4, '0')}`);
}

export function applyBuyAircraft(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
  readonly ref: string;
  readonly typeId: AircraftTypeId;
  readonly baseId: AirportId;
  readonly nextBoundaryMinute: SimMinute;
  readonly catalog: CatalogIndex;
  readonly batchRefs: Map<string, AircraftId>;
}): ValidationResult<{
  readonly state: WorldState;
  readonly aircraftId: AircraftId;
  readonly ledgerEntries: readonly SimulationLedgerEntry[];
}> {
  const { state, airlineId, ref, typeId, baseId, nextBoundaryMinute, catalog, batchRefs } = params;

  if (batchRefs.has(ref)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Duplicate batch aircraft ref "${ref}" within atomic command batch`,
        details: { reason: 'DUPLICATE_BATCH_REF', batchRef: ref },
      },
    };
  }

  const airline = state.airlines[airlineId];
  if (!airline) {
    return {
      ok: false,
      error: {
        code: 'FORBIDDEN',
        message: `Unknown airline "${airlineId}"`,
      },
    };
  }

  const aircraftType = catalog.aircraftTypes.get(typeId);
  if (!aircraftType) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Unknown aircraft type "${typeId}"`,
        details: { reason: 'UNKNOWN_AIRCRAFT_TYPE', typeId },
      },
    };
  }

  const baseAirport = catalog.airports.get(baseId);
  if (!baseAirport) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Unknown base airport "${baseId}"`,
        details: { reason: 'UNKNOWN_AIRPORT', airportId: baseId },
      },
    };
  }

  const operatingBases = getAirlineOperatingBaseIds(airline);
  if (!operatingBases.includes(baseId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Airport "${baseId}" is not an operating base of airline "${airlineId}"`,
        details: { reason: 'BASE_NOT_OWNED', airlineId, airportId: baseId },
        params: { airportCode: baseAirport.iataCode },
      },
    };
  }

  const baseCompatErr = validateAirportAircraftCompatibility(baseAirport, aircraftType);
  if (baseCompatErr) {
    return { ok: false, error: baseCompatErr };
  }

  const aircraftId = allocateDeterministicAircraftId(state);
  const purchasePriceCents = BigInt(aircraftType.purchasePriceCents);
  const settlementId = `buy:${aircraftId}`;
  const settledSet = new Set(state.settledIds);

  const purchase = postAircraftPurchase({
    airlineId,
    balances: airline.ledger,
    purchasePriceCents,
    settlementId,
    settledIds: settledSet,
  });

  if (!purchase.ok) {
    return {
      ok: false,
      error: {
        code: purchase.code,
        message: purchase.message,
        ...(purchase.params ? { params: purchase.params } : {}),
      },
    };
  }

  const aircraft: AircraftState = {
    id: aircraftId,
    ownerAirlineId: airlineId,
    typeId,
    maintenanceBaseId: baseId,
    currentAirportId: baseId,
    lifecycle: 'active',
    purchasePriceCents,
    accumulatedDepreciationCents: 0n,
    purchasedAtMinute: nextBoundaryMinute,
    groundOccupancyUntilMinute: nextBoundaryMinute,
    retirementEffectiveMinute: null,
    saleSettlementId: null,
  };

  const schedule: AircraftScheduleState = {
    aircraftId,
    activeRevision: null,
    pendingRevisions: [],
  };

  const isV1 = resolveCarrierPositioningMode(state.settings) === 'v1';
  const nextStaffProficiencyBps = isV1
    ? computeDeliveryDilutedProficiencyBps({
        state,
        airlineId,
        newAircraftType: aircraftType,
        catalog,
      })
    : undefined;

  batchRefs.set(ref, aircraftId);

  return {
    ok: true,
    value: {
      state: {
        ...state,
        airlines: {
          ...state.airlines,
          [airlineId]: {
            ...airline,
            ledger: purchase.balances,
            ...(nextStaffProficiencyBps !== undefined
              ? { staffProficiencyBps: nextStaffProficiencyBps }
              : {}),
          },
        },
        fleet: {
          ...state.fleet,
          [aircraftId]: aircraft,
        },
        schedules: {
          ...state.schedules,
          [aircraftId]: schedule,
        },
        settledIds: purchase.skippedDuplicate
          ? state.settledIds
          : [...state.settledIds, settlementId],
      },
      aircraftId,
      ledgerEntries: purchase.entries,
    },
  };
}

export function applyEstablishBase(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
  readonly airportId: AirportId;
  readonly commandId: CommandId;
  readonly catalog: CatalogIndex;
}): ValidationResult<{
  readonly state: WorldState;
  readonly ledgerEntries: readonly SimulationLedgerEntry[];
}> {
  const { state, airlineId, airportId, commandId, catalog } = params;

  const airline = state.airlines[airlineId];
  if (!airline) {
    return {
      ok: false,
      error: {
        code: 'FORBIDDEN',
        message: `Unknown airline "${airlineId}"`,
      },
    };
  }

  const airport = catalog.airports.get(airportId);
  if (!airport) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Unknown airport "${airportId}"`,
        details: { reason: 'UNKNOWN_AIRPORT', airportId },
      },
    };
  }

  if (
    airport.runwayCount <= 0 ||
    airport.movementsPerHour <= 0 ||
    airport.movementsPer15Minutes <= 0
  ) {
    return {
      ok: false,
      error: {
        code: 'SLOT_LIMIT',
        message: `Airport ${airport.iataCode} (${airport.id}) has zero operational movement capacity`,
        details: {
          reason: 'ZERO_AIRPORT_CAPACITY',
          airportId: airport.id,
          runwayCount: airport.runwayCount,
          movementsPerHour: airport.movementsPerHour,
          movementsPer15Minutes: airport.movementsPer15Minutes,
        },
        params: { airportCode: airport.iataCode },
      },
    };
  }

  const operatingBases = getAirlineOperatingBaseIds(airline);
  if (operatingBases.includes(airportId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Airline "${airlineId}" already operates a base at "${airportId}"`,
        details: { reason: 'BASE_ALREADY_EXISTS', airlineId, airportId },
        params: { airportCode: airport.iataCode },
      },
    };
  }

  const establishmentCostCents =
    state.settings.baseEstablishmentCostCents ?? DEFAULT_BASE_ESTABLISHMENT_COST_CENTS;
  const settlementId = `base-establish:${airlineId}:${airportId}:${commandId}`;
  const settledSet = new Set(state.settledIds);

  const posted = postBaseEstablishment({
    airlineId,
    balances: airline.ledger,
    establishmentCostCents,
    settlementId,
    settledIds: settledSet,
  });

  if (!posted.ok) {
    return {
      ok: false,
      error: {
        code: posted.code,
        message: posted.message,
        ...(posted.params ? { params: posted.params } : {}),
      },
    };
  }

  const nextOperatingBaseIds = [...operatingBases, airportId].sort(compareCodepoint);

  return {
    ok: true,
    value: {
      state: {
        ...state,
        airlines: {
          ...state.airlines,
          [airlineId]: {
            ...airline,
            operatingBaseIds: nextOperatingBaseIds,
            ledger: posted.balances,
          },
        },
        settledIds: posted.skippedDuplicate ? state.settledIds : [...state.settledIds, settlementId],
      },
      ledgerEntries: posted.entries,
    },
  };
}

export function applyCloseBase(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
  readonly airportId: AirportId;
  readonly catalog?: CatalogIndex;
}): ValidationResult<{
  readonly state: WorldState;
}> {
  const { state, airlineId, airportId, catalog } = params;
  const airportCode = catalog?.airports.get(airportId)?.iataCode;

  const airline = state.airlines[airlineId];
  if (!airline) {
    return {
      ok: false,
      error: {
        code: 'FORBIDDEN',
        message: `Unknown airline "${airlineId}"`,
      },
    };
  }

  const operatingBases = getAirlineOperatingBaseIds(airline);
  if (!operatingBases.includes(airportId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Airline "${airlineId}" does not operate a base at "${airportId}"`,
        details: { reason: 'BASE_NOT_OWNED', airlineId, airportId },
        ...(airportCode ? { params: { airportCode } } : {}),
      },
    };
  }

  if (operatingBases.length <= 1) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Airline "${airlineId}" cannot close its last remaining operating base "${airportId}"`,
        details: { reason: 'CANNOT_CLOSE_LAST_BASE', airlineId, airportId },
        ...(airportCode ? { params: { airportCode } } : {}),
      },
    };
  }

  const sortedAcIds = Object.keys(state.fleet).sort(compareCodepoint);
  for (const acId of sortedAcIds) {
    const ac = state.fleet[acId];
    if (!ac || ac.ownerAirlineId !== airlineId || ac.lifecycle === 'sold') {
      continue;
    }
    const pendingRebaseTarget =
      ac.pendingTransition?.action.kind === 'unassign_and_followup'
        ? ac.pendingTransition.action.rebaseToAirportId
        : ac.pendingTransition?.action.kind === 'ferry_recall_to_base'
          ? ac.pendingTransition.action.followup?.rebaseToAirportId
          : undefined;
    if (ac.maintenanceBaseId === airportId || pendingRebaseTarget === airportId) {
      return {
        ok: false,
        error: {
          code: 'AIRCRAFT_BUSY',
          message: `Cannot close operating base "${airportId}" while aircraft "${ac.id}" is assigned or transitioning to it`,
          details: { reason: 'BASE_HAS_AIRCRAFT', airlineId, airportId, aircraftId: ac.id },
          params: {
            aircraftId: ac.id,
            ...(airportCode ? { airportCode } : {}),
          },
        },
      };
    }
  }

  const nextOperatingBaseIds = operatingBases.filter((b) => b !== airportId);

  return {
    ok: true,
    value: {
      state: {
        ...state,
        airlines: {
          ...state.airlines,
          [airlineId]: {
            ...airline,
            operatingBaseIds: nextOperatingBaseIds,
          },
        },
      },
    },
  };
}

export function applyRebaseAircraft(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
  readonly aircraftId: AircraftId;
  readonly newBaseId: AirportId;
  readonly nextBoundaryMinute: SimMinute;
  readonly catalog: CatalogIndex;
  readonly nextEventSequence?: number;
}): ValidationResult<{
  readonly state: WorldState;
  readonly stagedEvent?: QueuedSimulationEvent;
}> {
  const { state, airlineId, aircraftId, newBaseId, nextBoundaryMinute, catalog } = params;

  const airline = state.airlines[airlineId];
  if (!airline) {
    return {
      ok: false,
      error: {
        code: 'FORBIDDEN',
        message: `Unknown airline "${airlineId}"`,
      },
    };
  }

  const aircraft = state.fleet[aircraftId];
  if (!aircraft) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Unknown aircraft "${aircraftId}"`,
        details: { reason: 'UNKNOWN_AIRCRAFT', aircraftId },
      },
    };
  }

  if (aircraft.ownerAirlineId !== airlineId) {
    return {
      ok: false,
      error: {
        code: 'FORBIDDEN',
        message: `Aircraft "${aircraftId}" is not owned by airline "${airlineId}"`,
      },
    };
  }

  if (aircraft.lifecycle !== 'active' || aircraft.retirementEffectiveMinute !== null) {
    return {
      ok: false,
      error: {
        code: 'AIRCRAFT_BUSY',
        message: `Aircraft "${aircraftId}" cannot be rebased in lifecycle "${aircraft.lifecycle}"`,
        details: { reason: 'AIRCRAFT_NOT_ACTIVE', aircraftId, lifecycle: aircraft.lifecycle },
        params: { aircraftId },
      },
    };
  }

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
        message: `Airport "${newBaseId}" is not an operating base of airline "${airlineId}"`,
        details: { reason: 'BASE_NOT_OWNED', airlineId, airportId: newBaseId },
        params: { airportCode: newBaseAirport.iataCode },
      },
    };
  }

  if (aircraft.maintenanceBaseId === newBaseId) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Aircraft "${aircraftId}" is already stationed at operating base "${newBaseId}"`,
        details: { reason: 'SAME_OPERATING_BASE', aircraftId, airportId: newBaseId },
        params: { aircraftId, airportCode: newBaseAirport.iataCode },
      },
    };
  }

  const aircraftType = catalog.aircraftTypes.get(aircraft.typeId);
  if (!aircraftType) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Unknown aircraft type "${aircraft.typeId}"`,
        details: { reason: 'UNKNOWN_AIRCRAFT_TYPE', typeId: aircraft.typeId },
      },
    };
  }

  const baseCompatErr = validateAirportAircraftCompatibility(
    newBaseAirport,
    aircraftType,
    aircraft.cabinConfig,
  );
  if (baseCompatErr) {
    return { ok: false, error: baseCompatErr };
  }

  if (resolveWorldClockMode(state.settings) === 'realtime') {
    const opState = resolveTailOperationalState(aircraft, nextBoundaryMinute);
    if (opState === 'idle_at_base') {
      const orderedRevs = getOrderedAircraftRevisions(state.schedules[aircraftId]);
      let governingAtBoundary: ScheduleRevision | null = null;
      let hasFutureScheduledRotations = false;
      for (const rev of orderedRevs) {
        if (rev.effectiveFromMinute <= nextBoundaryMinute) {
          governingAtBoundary = rev;
        } else if (rev.rotations.length > 0) {
          hasFutureScheduledRotations = true;
        }
      }
      const hasActiveScheduledRotations =
        Boolean(governingAtBoundary && governingAtBoundary.rotations.length > 0) ||
        hasFutureScheduledRotations;
      if (hasActiveScheduledRotations) {
        return {
          ok: false,
          error: {
            code: 'AIRCRAFT_BUSY',
            message: `Aircraft "${aircraftId}" has active scheduled rotations; unassign its schedule before rebasing`,
            details: { reason: 'AIRCRAFT_HAS_ACTIVE_SCHEDULE', aircraftId },
            params: { aircraftId },
          },
        };
      }

      const imm = executeTailFollowupAtBase({
        state,
        aircraftId,
        atMinute: nextBoundaryMinute,
        catalog,
        followup: { rebaseToAirportId: newBaseId },
        settlementTag: `rebase:${String(nextBoundaryMinute)}`,
      });
      return { ok: true, value: { state: imm.state } };
    }

    const existingFerryAction =
      aircraft.pendingTransition?.trigger === 'ferry_after_touchdown' &&
      aircraft.pendingTransition.action.kind === 'ferry_recall_to_base'
        ? aircraft.pendingTransition.action
        : null;
    const nextPt: PendingTailTransition = existingFerryAction
      ? {
          trigger: 'ferry_after_touchdown',
          queuedAtMinute: Number(nextBoundaryMinute),
          action: {
            ...existingFerryAction,
            followup: { rebaseToAirportId: newBaseId },
          },
        }
      : {
          trigger: 'base_touchdown',
          queuedAtMinute: Number(nextBoundaryMinute),
          action: {
            kind: 'unassign_and_followup',
            rebaseToAirportId: newBaseId,
          },
        };

    let nextQueue = state.eventQueue.filter(
      (ev) => !(ev.kind === 'tail_transition' && ev.payload.aircraftId === aircraftId),
    );
    let stagedEvent: QueuedSimulationEvent | undefined;
    let nextSeq = params.nextEventSequence ?? state.eventSequenceCounter ?? 0;

    if (opState === 'turnaround_at_base') {
      nextSeq += 1;
      stagedEvent = {
        id: asEventId(
          `tail-trans:${aircraftId}:${String(aircraft.groundOccupancyUntilMinute)}`,
        ),
        kind: 'tail_transition',
        simMinute: aircraft.groundOccupancyUntilMinute,
        priority: EVENT_PRIORITY.STAGED_LIFECYCLE_AND_RETIREMENT,
        sequence: nextSeq,
        payload: { aircraftId },
      };
      nextQueue = [...nextQueue, stagedEvent];
    }

    return {
      ok: true,
      value: {
        state: {
          ...state,
          fleet: {
            ...state.fleet,
            [aircraftId]: {
              ...aircraft,
              pendingTransition: nextPt,
            },
          },
          eventQueue: nextQueue,
          ...(stagedEvent ? { eventSequenceCounter: nextSeq } : {}),
        },
        ...(stagedEvent ? { stagedEvent } : {}),
      },
    };
  }

  if (aircraft.inFlightOccurrenceId !== undefined && aircraft.inFlightOccurrenceId !== null) {
    return {
      ok: false,
      error: {
        code: 'AIRCRAFT_BUSY',
        message: `Aircraft "${aircraftId}" is currently airborne and cannot be rebased`,
        details: { reason: 'AIRCRAFT_AIRBORNE', aircraftId },
        params: { aircraftId },
      },
    };
  }

  const orderedRevs = getOrderedAircraftRevisions(state.schedules[aircraftId]);
  let governingAtBoundary: ScheduleRevision | null = null;
  let hasFutureScheduledRotations = false;
  for (const rev of orderedRevs) {
    if (rev.effectiveFromMinute <= nextBoundaryMinute) {
      governingAtBoundary = rev;
    } else if (rev.rotations.length > 0) {
      hasFutureScheduledRotations = true;
    }
  }
  const hasActiveScheduledRotations =
    Boolean(governingAtBoundary && governingAtBoundary.rotations.length > 0) ||
    hasFutureScheduledRotations;

  if (hasActiveScheduledRotations) {
    return {
      ok: false,
      error: {
        code: 'AIRCRAFT_BUSY',
        message: `Aircraft "${aircraftId}" has active scheduled rotations; unassign its schedule before rebasing`,
        details: { reason: 'AIRCRAFT_HAS_ACTIVE_SCHEDULE', aircraftId },
        params: { aircraftId },
      },
    };
  }

  if (aircraft.groundOccupancyUntilMinute > nextBoundaryMinute) {
    return {
      ok: false,
      error: {
        code: 'AIRCRAFT_BUSY',
        message: `Aircraft "${aircraftId}" has outstanding ground occupancy until minute ${String(aircraft.groundOccupancyUntilMinute)}`,
        details: {
          reason: 'OUTSTANDING_GROUND_OCCUPANCY',
          aircraftId,
          groundOccupancyUntilMinute: aircraft.groundOccupancyUntilMinute,
        },
        params: { aircraftId },
      },
    };
  }

  for (const occ of getOccurrencesForAircraft(state.occurrences, aircraftId)) {
    const isCarryInAirborne =
      occ.departureMinute < nextBoundaryMinute && occ.arrivalMinute > nextBoundaryMinute;
    const isCommittedFutureOrFrozen =
      (occ.frozen || occ.reservedSeats > 0) &&
      (occ.departureMinute >= nextBoundaryMinute || occ.arrivalMinute >= nextBoundaryMinute);
    if (isCarryInAirborne || isCommittedFutureOrFrozen) {
      return {
        ok: false,
        error: {
          code: 'AIRCRAFT_BUSY',
          message: `Aircraft "${aircraftId}" has outstanding flight commitments ("${occ.id}")`,
          details: { reason: 'OUTSTANDING_FLIGHT_COMMITMENTS', aircraftId, occurrenceId: occ.id },
          params: { aircraftId },
        },
      };
    }
  }

  if (hasUncompletedBookingsForAircraft(state, aircraftId)) {
    return {
      ok: false,
      error: {
        code: 'AIRCRAFT_BUSY',
        message: `Aircraft "${aircraftId}" has uncompleted passenger bookings`,
        details: { reason: 'UNCOMPLETED_BOOKINGS', aircraftId },
        params: { aircraftId },
      },
    };
  }

  return {
    ok: true,
    value: {
      state: {
        ...state,
        fleet: {
          ...state.fleet,
          [aircraftId]: {
            ...aircraft,
            maintenanceBaseId: newBaseId,
            currentAirportId: newBaseId,
            rebasedAtMinute: nextBoundaryMinute,
          },
        },
      },
    },
  };
}

function hasUncompletedBookingsForAircraft(state: WorldState, aircraftId: AircraftId): boolean {
  for (const booking of Object.values(state.bookings)) {
    if (booking.status === 'completed') {
      continue;
    }
    for (const occId of booking.itinerary.legOccurrenceIds) {
      const occ = state.occurrences[occId];
      if (occ?.aircraftId === aircraftId && !booking.settledLegOccurrenceIds.includes(occId)) {
        return true;
      }
    }
  }
  return false;
}

export function applySellAircraft(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
  readonly aircraftId: AircraftId;
  readonly nextBoundaryMinute: SimMinute;
  readonly catalog?: CatalogIndex;
  readonly nextEventSequence?: number;
}): ValidationResult<{
  readonly state: WorldState;
  readonly saleProceedsCents: bigint;
  readonly ledgerEntries: readonly SimulationLedgerEntry[];
  readonly stagedEvent?: QueuedSimulationEvent;
}> {
  const { state, airlineId, aircraftId, nextBoundaryMinute, catalog } = params;

  const airline = state.airlines[airlineId];
  if (!airline) {
    return {
      ok: false,
      error: { code: 'FORBIDDEN', message: `Unknown airline "${airlineId}"` },
    };
  }

  const aircraft = state.fleet[aircraftId];
  if (!aircraft) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Unknown aircraft "${aircraftId}"`,
        details: { reason: 'UNKNOWN_AIRCRAFT', aircraftId },
      },
    };
  }
  if (aircraft.ownerAirlineId !== airlineId) {
    return {
      ok: false,
      error: {
        code: 'FORBIDDEN',
        message: `Aircraft "${aircraftId}" is not owned by airline "${airlineId}"`,
      },
    };
  }
  if (aircraft.lifecycle !== 'active') {
    return {
      ok: false,
      error: {
        code: 'AIRCRAFT_BUSY',
        message: `Aircraft "${aircraftId}" cannot be immediately sold in lifecycle "${aircraft.lifecycle}"`,
        details: { reason: 'AIRCRAFT_NOT_ACTIVE', aircraftId, lifecycle: aircraft.lifecycle },
        params: { aircraftId },
      },
    };
  }

  if (resolveWorldClockMode(state.settings) === 'realtime') {
    const opState = resolveTailOperationalState(aircraft, nextBoundaryMinute);
    if (opState === 'idle_at_base') {
      const voided = voidUnflownAircraftOccurrencesFrom({
        state,
        aircraftId,
        fromMinute: nextBoundaryMinute,
      }).state;
      const acType = catalog?.aircraftTypes.get(aircraft.typeId);
      const dwellClamped = acType
        ? clampPriorLegReservedDwellForTransition({
            state: voided,
            aircraftId,
            turnaroundMinutes: acType.turnaroundMinutes,
          })
        : voided;
      const ageMinutes = Math.max(0, Number(nextBoundaryMinute) - Number(aircraft.purchasedAtMinute));
      const settlementId = `sell:${aircraftId}`;
      const workingAirline = dwellClamped.airlines[airlineId] ?? airline;
      const sale = postAircraftSale({
        airlineId,
        balances: workingAirline.ledger,
        purchasePriceCents: aircraft.purchasePriceCents,
        accumulatedDepreciationCents: aircraft.accumulatedDepreciationCents,
        ageMinutes,
        settlementId,
        settledIds: new Set(dwellClamped.settledIds),
      });
      const prevSched = dwellClamped.schedules[aircraftId];
      const referencedRevIds = new Set<string>();
      for (const occ of getOccurrencesForAircraft(dwellClamped.occurrences, aircraftId)) {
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
      const cleanAc = { ...aircraft };
      Reflect.deleteProperty(cleanAc, 'pendingTransition');
      const cleanedQueue = dwellClamped.eventQueue.filter(
        (ev) =>
          !(
            (ev.kind === 'revision_activation' ||
              ev.kind === 'tail_transition' ||
              ev.kind === 'aircraft_retirement') &&
            ev.payload.aircraftId === aircraftId
          ),
      );
      return {
        ok: true,
        value: {
          state: {
            ...dwellClamped,
            airlines: {
              ...dwellClamped.airlines,
              [airlineId]: {
                ...workingAirline,
                ledger: sale.balances,
              },
            },
            fleet: {
              ...dwellClamped.fleet,
              [aircraftId]: {
                ...cleanAc,
                lifecycle: 'sold',
                saleSettlementId: settlementId,
              },
            },
            schedules: {
              ...dwellClamped.schedules,
              [aircraftId]: {
                aircraftId,
                activeRevision: null,
                pendingRevisions: [],
                ...(keptArchived.length > 0 ? { archivedRevisions: keptArchived } : {}),
              },
            },
            eventQueue: cleanedQueue,
            settledIds: sale.skippedDuplicate
              ? dwellClamped.settledIds
              : [...dwellClamped.settledIds, settlementId],
          },
          saleProceedsCents: sale.saleProceedsCents,
          ledgerEntries: sale.entries,
        },
      };
    }

    const existingFerryAction =
      aircraft.pendingTransition?.trigger === 'ferry_after_touchdown' &&
      aircraft.pendingTransition.action.kind === 'ferry_recall_to_base'
        ? aircraft.pendingTransition.action
        : null;
    const nextPt: PendingTailTransition = existingFerryAction
      ? {
          trigger: 'ferry_after_touchdown',
          queuedAtMinute: Number(nextBoundaryMinute),
          action: {
            ...existingFerryAction,
            followup: { sellAircraft: true },
          },
        }
      : {
          trigger: 'base_touchdown',
          queuedAtMinute: Number(nextBoundaryMinute),
          action: {
            kind: 'unassign_and_followup',
            sellAircraft: true,
          },
        };

    let nextQueue = state.eventQueue.filter(
      (ev) => !(ev.kind === 'tail_transition' && ev.payload.aircraftId === aircraftId),
    );
    let stagedEvent: QueuedSimulationEvent | undefined;
    let nextSeq = params.nextEventSequence ?? state.eventSequenceCounter ?? 0;
    if (opState === 'turnaround_at_base') {
      nextSeq += 1;
      stagedEvent = {
        id: asEventId(
          `tail-trans:${aircraftId}:${String(aircraft.groundOccupancyUntilMinute)}`,
        ),
        kind: 'tail_transition',
        simMinute: aircraft.groundOccupancyUntilMinute,
        priority: EVENT_PRIORITY.STAGED_LIFECYCLE_AND_RETIREMENT,
        sequence: nextSeq,
        payload: { aircraftId },
      };
      nextQueue = [...nextQueue, stagedEvent];
    }

    return {
      ok: true,
      value: {
        state: {
          ...state,
          fleet: {
            ...state.fleet,
            [aircraftId]: {
              ...aircraft,
              pendingTransition: nextPt,
            },
          },
          eventQueue: nextQueue,
          ...(stagedEvent ? { eventSequenceCounter: nextSeq } : {}),
        },
        saleProceedsCents: 0n,
        ledgerEntries: [],
        ...(stagedEvent ? { stagedEvent } : {}),
      },
    };
  }

  const schedule = state.schedules[aircraftId];
  const hasAssignedRotations =
    Boolean(schedule?.activeRevision && schedule.activeRevision.rotations.length > 0) ||
    Boolean(schedule?.pendingRevisions.some((r) => r.rotations.length > 0));
  if (hasAssignedRotations) {
    return {
      ok: false,
      error: {
        code: 'AIRCRAFT_BUSY',
        message: `Aircraft "${aircraftId}" has an assigned schedule; unassign or use RetireAircraft`,
        details: { reason: 'AIRCRAFT_HAS_ASSIGNED_SCHEDULE', aircraftId },
        params: { aircraftId },
      },
    };
  }

  if (aircraft.currentAirportId !== aircraft.maintenanceBaseId) {
    return {
      ok: false,
      error: {
        code: 'AIRCRAFT_BUSY',
        message: `Aircraft "${aircraftId}" is at "${aircraft.currentAirportId}", not maintenance base "${aircraft.maintenanceBaseId}"`,
        details: {
          reason: 'AIRCRAFT_NOT_AT_MAINTENANCE_BASE',
          aircraftId,
          currentAirportId: aircraft.currentAirportId,
          maintenanceBaseId: aircraft.maintenanceBaseId,
        },
        params: { aircraftId },
      },
    };
  }

  if (aircraft.groundOccupancyUntilMinute > nextBoundaryMinute) {
    return {
      ok: false,
      error: {
        code: 'AIRCRAFT_BUSY',
        message: `Aircraft "${aircraftId}" has outstanding ground occupancy until minute ${String(aircraft.groundOccupancyUntilMinute)}`,
        details: {
          reason: 'OUTSTANDING_GROUND_OCCUPANCY',
          aircraftId,
          groundOccupancyUntilMinute: aircraft.groundOccupancyUntilMinute,
        },
        params: { aircraftId },
      },
    };
  }

  for (const occ of getOccurrencesForAircraft(state.occurrences, aircraftId)) {
    const hasFutureOrFrozenCommitment =
      occ.departureMinute >= nextBoundaryMinute ||
      occ.arrivalMinute > nextBoundaryMinute ||
      (occ.frozen && occ.reservedSeats > 0 && occ.arrivalMinute >= nextBoundaryMinute);
    if (hasFutureOrFrozenCommitment) {
      return {
        ok: false,
        error: {
          code: 'AIRCRAFT_BUSY',
          message: `Aircraft "${aircraftId}" has outstanding flight commitments ("${occ.id}")`,
          details: { reason: 'OUTSTANDING_FLIGHT_COMMITMENTS', aircraftId, occurrenceId: occ.id },
          params: { aircraftId },
        },
      };
    }
  }

  if (hasUncompletedBookingsForAircraft(state, aircraftId)) {
    return {
      ok: false,
      error: {
        code: 'AIRCRAFT_BUSY',
        message: `Aircraft "${aircraftId}" has uncompleted passenger bookings`,
        details: { reason: 'UNCOMPLETED_BOOKINGS', aircraftId },
        params: { aircraftId },
      },
    };
  }

  const ageMinutes = Math.max(0, Number(nextBoundaryMinute) - Number(aircraft.purchasedAtMinute));
  const settlementId = `sell:${aircraftId}`;
  const sale = postAircraftSale({
    airlineId,
    balances: airline.ledger,
    purchasePriceCents: aircraft.purchasePriceCents,
    accumulatedDepreciationCents: aircraft.accumulatedDepreciationCents,
    ageMinutes,
    settlementId,
    settledIds: new Set(state.settledIds),
  });

  const nextSchedule: AircraftScheduleState = {
    aircraftId,
    activeRevision: null,
    pendingRevisions: [],
    ...(schedule?.archivedRevisions ? { archivedRevisions: schedule.archivedRevisions } : {}),
  };

  return {
    ok: true,
    value: {
      state: {
        ...state,
        airlines: {
          ...state.airlines,
          [airlineId]: {
            ...airline,
            ledger: sale.balances,
          },
        },
        fleet: {
          ...state.fleet,
          [aircraftId]: {
            ...aircraft,
            lifecycle: 'sold',
            saleSettlementId: settlementId,
          },
        },
        schedules: {
          ...state.schedules,
          [aircraftId]: nextSchedule,
        },
        settledIds: sale.skippedDuplicate ? state.settledIds : [...state.settledIds, settlementId],
      },
      saleProceedsCents: sale.saleProceedsCents,
      ledgerEntries: sale.entries,
    },
  };
}

export function applyReconfigureAircraftCabin(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
  readonly aircraftRef: AircraftRef;
  readonly cabinConfig: AircraftCabinConfig;
  readonly commandId: CommandId;
  readonly nextBoundaryMinute: SimMinute;
  readonly catalog: CatalogIndex;
  readonly batchRefs: ReadonlyMap<string, AircraftId>;
  readonly nextEventSequence?: number;
}): ValidationResult<{
  readonly state: WorldState;
  readonly resolvedAircraftId: AircraftId;
  readonly normalizedCabinConfig: AircraftCabinConfig;
  readonly refitCostCents: bigint;
  readonly ledgerEntries: readonly SimulationLedgerEntry[];
  readonly stagedEvent?: QueuedSimulationEvent;
}> {
  const {
    state,
    airlineId,
    aircraftRef,
    cabinConfig,
    commandId,
    nextBoundaryMinute,
    catalog,
    batchRefs,
  } = params;

  const targetAcRes = resolveAircraftRef(aircraftRef, batchRefs);
  if (!targetAcRes.ok) {
    return targetAcRes;
  }
  const aircraftId = targetAcRes.value;

  const airline = state.airlines[airlineId];
  if (!airline) {
    return {
      ok: false,
      error: { code: 'FORBIDDEN', message: `Unknown airline "${airlineId}"` },
    };
  }

  const aircraft = state.fleet[aircraftId];
  if (!aircraft) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Unknown aircraft "${aircraftId}"`,
        details: { reason: 'UNKNOWN_AIRCRAFT', aircraftId },
      },
    };
  }
  if (aircraft.ownerAirlineId !== airlineId) {
    return {
      ok: false,
      error: {
        code: 'FORBIDDEN',
        message: `Aircraft "${aircraftId}" is not owned by airline "${airlineId}"`,
      },
    };
  }
  if (aircraft.lifecycle !== 'active' || aircraft.retirementEffectiveMinute !== null) {
    return {
      ok: false,
      error: {
        code: 'AIRCRAFT_BUSY',
        message: `Aircraft "${aircraftId}" cannot be reconfigured in lifecycle "${aircraft.lifecycle}"`,
        details: { reason: 'AIRCRAFT_NOT_ACTIVE', aircraftId, lifecycle: aircraft.lifecycle },
        params: { aircraftId },
      },
    };
  }
  if (aircraft.purchasedAtMinute > nextBoundaryMinute) {
    return {
      ok: false,
      error: {
        code: 'AIRCRAFT_BUSY',
        message: `Aircraft "${aircraftId}" is not yet delivered at minute ${String(nextBoundaryMinute)}`,
        details: { reason: 'AIRCRAFT_NOT_DELIVERED', aircraftId },
        params: { aircraftId },
      },
    };
  }

  const aircraftType = catalog.aircraftTypes.get(aircraft.typeId);
  if (!aircraftType) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Unknown aircraft type "${aircraft.typeId}"`,
        details: { reason: 'UNKNOWN_AIRCRAFT_TYPE', typeId: aircraft.typeId },
      },
    };
  }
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

  if (resolveWorldClockMode(state.settings) === 'realtime') {
    const validatedFollowup = validatePendingTailFollowupUpfront({
      state,
      aircraft,
      aircraftType,
      followup: { cabinConfig },
      catalog,
    });
    if (!validatedFollowup.ok) {
      return validatedFollowup;
    }
    const nextConfig = resolveAircraftCabinConfig(aircraftType, cabinConfig);
    const schedLegCheck = validateCabinConfigAgainstScheduledLegs({
      state,
      aircraft,
      aircraftType,
      cabinConfig: nextConfig,
      catalog,
    });
    if (!schedLegCheck.ok) {
      return schedLegCheck;
    }
    const prevConfig = resolveAircraftCabinConfig(aircraftType, aircraft.cabinConfig);
    const refitCostCents = computeCabinRefitCostCents(prevConfig, nextConfig, aircraftType);
    const opState = resolveTailOperationalState(aircraft, nextBoundaryMinute);

    if (opState === 'idle_at_base' || opState === 'turnaround_at_base') {
      const settlementId = `cabin-refit:${aircraftId}:${commandId}`;
      const posted = postCabinRefitExpense({
        airlineId,
        balances: airline.ledger,
        refitCostCents,
        settlementId,
        settledIds: new Set(state.settledIds),
      });
      if (!posted.ok) {
        return {
          ok: false,
          error: {
            code: posted.code,
            message: posted.message,
            ...(posted.params ? { params: posted.params } : {}),
          },
        };
      }

      const cleanAc = { ...aircraft };
      Reflect.deleteProperty(cleanAc, 'pendingTransition');
      const updatedAircraft: AircraftState = {
        ...cleanAc,
        cabinConfig: nextConfig,
      };

      const cleanedQueue = state.eventQueue.filter(
        (ev) => !(ev.kind === 'tail_transition' && ev.payload.aircraftId === aircraftId),
      );

      const stateWithCabin: WorldState = {
        ...state,
        airlines: {
          ...state.airlines,
          [airlineId]: {
            ...airline,
            ledger: posted.balances,
          },
        },
        fleet: {
          ...state.fleet,
          [aircraftId]: updatedAircraft,
        },
        eventQueue: cleanedQueue,
        settledIds:
          posted.skippedDuplicate || refitCostCents === 0n
            ? state.settledIds
            : [...state.settledIds, settlementId],
      };

      const reconciledState = reconcileAircraftOccurrencesAfterCabinRefit({
        state: stateWithCabin,
        aircraftId,
        aircraftType,
        nextConfig,
        fromMinute: nextBoundaryMinute,
      }).state;

      return {
        ok: true,
        value: {
          state: reconciledState,
          resolvedAircraftId: aircraftId,
          normalizedCabinConfig: nextConfig,
          refitCostCents,
          ledgerEntries: posted.entries,
        },
      };
    }

    const existingFerryAction =
      aircraft.pendingTransition?.trigger === 'ferry_after_touchdown' &&
      aircraft.pendingTransition.action.kind === 'ferry_recall_to_base'
        ? aircraft.pendingTransition.action
        : null;
    const nextPt: PendingTailTransition = existingFerryAction
      ? {
          trigger: 'ferry_after_touchdown',
          queuedAtMinute: Number(nextBoundaryMinute),
          action: {
            ...existingFerryAction,
            followup: { cabinConfig: nextConfig },
          },
        }
      : {
          trigger: 'base_touchdown',
          queuedAtMinute: Number(nextBoundaryMinute),
          action: {
            kind: 'reconfigure_cabin',
            cabinConfig: nextConfig,
          },
        };

    const nextQueue = state.eventQueue.filter(
      (ev) => !(ev.kind === 'tail_transition' && ev.payload.aircraftId === aircraftId),
    );

    return {
      ok: true,
      value: {
        state: {
          ...state,
          fleet: {
            ...state.fleet,
            [aircraftId]: {
              ...aircraft,
              pendingTransition: nextPt,
            },
          },
          eventQueue: nextQueue,
        },
        resolvedAircraftId: aircraftId,
        normalizedCabinConfig: nextConfig,
        refitCostCents,
        ledgerEntries: [],
      },
    };
  }

  if (aircraft.inFlightOccurrenceId !== undefined && aircraft.inFlightOccurrenceId !== null) {
    return {
      ok: false,
      error: {
        code: 'AIRCRAFT_BUSY',
        message: `Aircraft "${aircraftId}" is currently airborne and cannot be reconfigured`,
        details: { reason: 'AIRCRAFT_AIRBORNE', aircraftId },
        params: { aircraftId },
      },
    };
  }

  const schedule = state.schedules[aircraftId];
  const hasAssignedRotations =
    Boolean(schedule?.activeRevision && schedule.activeRevision.rotations.length > 0) ||
    Boolean(schedule?.pendingRevisions.some((r) => r.rotations.length > 0));
  if (hasAssignedRotations) {
    return {
      ok: false,
      error: {
        code: 'AIRCRAFT_BUSY',
        message: `Aircraft "${aircraftId}" has an assigned schedule; unassign before cabin reconfiguration`,
        details: { reason: 'AIRCRAFT_HAS_ASSIGNED_SCHEDULE', aircraftId },
        params: { aircraftId },
      },
    };
  }

  if (aircraft.groundOccupancyUntilMinute > nextBoundaryMinute) {
    return {
      ok: false,
      error: {
        code: 'AIRCRAFT_BUSY',
        message: `Aircraft "${aircraftId}" has outstanding ground occupancy until minute ${String(aircraft.groundOccupancyUntilMinute)}`,
        details: {
          reason: 'OUTSTANDING_GROUND_OCCUPANCY',
          aircraftId,
          groundOccupancyUntilMinute: aircraft.groundOccupancyUntilMinute,
        },
        params: { aircraftId },
      },
    };
  }

  for (const occ of getOccurrencesForAircraft(state.occurrences, aircraftId)) {
    const hasFutureOrFrozenCommitment =
      occ.departureMinute >= nextBoundaryMinute ||
      occ.arrivalMinute > nextBoundaryMinute ||
      (occ.frozen && occ.reservedSeats > 0 && occ.arrivalMinute >= nextBoundaryMinute);
    if (hasFutureOrFrozenCommitment) {
      return {
        ok: false,
        error: {
          code: 'AIRCRAFT_BUSY',
          message: `Aircraft "${aircraftId}" has outstanding flight commitments ("${occ.id}")`,
          details: { reason: 'OUTSTANDING_FLIGHT_COMMITMENTS', aircraftId, occurrenceId: occ.id },
          params: { aircraftId },
        },
      };
    }
  }

  if (hasUncompletedBookingsForAircraft(state, aircraftId)) {
    return {
      ok: false,
      error: {
        code: 'AIRCRAFT_BUSY',
        message: `Aircraft "${aircraftId}" has uncompleted passenger bookings`,
        details: { reason: 'UNCOMPLETED_BOOKINGS', aircraftId },
        params: { aircraftId },
      },
    };
  }

  const stats = computeConfiguredCabinStats(aircraftType, cabinConfig.sections);
  if (!stats.validMinSeats) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Cabin configuration for "${aircraftId}" must contain at least 1 passenger seat`,
        details: { reason: 'INVALID_CABIN_SEATS', aircraftId, totalSeats: stats.totalSeats },
      },
    };
  }
  if (!stats.validAbreast) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Cabin configuration for "${aircraftId}" has invalid or exceeding seats-abreast alignment`,
        details: { reason: 'INVALID_CABIN_ABREAST', aircraftId, aircraftTypeId: aircraftType.id },
      },
    };
  }
  if (!stats.validExitLimit) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Cabin configuration (${String(stats.totalSeats)} seats) exceeds ${aircraftType.modelCode} certified exit limit (${String(aircraftType.maxExitSeats)})`,
        details: {
          reason: 'CABIN_EXIT_LIMIT_EXCEEDED',
          aircraftId,
          totalSeats: stats.totalSeats,
          maxExitSeats: aircraftType.maxExitSeats,
        },
      },
    };
  }
  if (!stats.validFloorLength) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Cabin configuration floor length (${String(stats.floorLengthUsedCm)}cm) exceeds ${aircraftType.modelCode} cabin length (${String(aircraftType.cabinLengthCm)}cm)`,
        details: {
          reason: 'CABIN_LENGTH_EXCEEDED',
          aircraftId,
          floorLengthUsedCm: stats.floorLengthUsedCm,
          cabinLengthCm: aircraftType.cabinLengthCm,
        },
      },
    };
  }
  if (!stats.validMzfw) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Cabin configuration full-load ZFW (${String(stats.zeroFuelWeightKg)}kg) exceeds ${aircraftType.modelCode} MZFW (${String(aircraftType.maxZeroFuelWeightKg)}kg)`,
        details: {
          reason: 'MZFW_EXCEEDED',
          aircraftId,
          zeroFuelWeightKg: stats.zeroFuelWeightKg,
          maxZeroFuelWeightKg: aircraftType.maxZeroFuelWeightKg,
        },
      },
    };
  }

  const prevConfig = resolveAircraftCabinConfig(aircraftType, aircraft.cabinConfig);
  const nextConfig = resolveAircraftCabinConfig(aircraftType, cabinConfig);

  if (areCabinConfigsEqual(aircraftType, prevConfig, nextConfig)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Cabin configuration for "${aircraftId}" is identical to its current configuration`,
        details: { reason: 'CABIN_CONFIG_UNCHANGED', aircraftId },
      },
    };
  }

  const baseAirport = catalog.airports.get(aircraft.maintenanceBaseId);
  if (baseAirport) {
    const baseCompatErr = validateAirportAircraftCompatibility(baseAirport, aircraftType, nextConfig);
    if (baseCompatErr) {
      return { ok: false, error: baseCompatErr };
    }
  }
  if (aircraft.currentAirportId !== aircraft.maintenanceBaseId) {
    const curAirport = catalog.airports.get(aircraft.currentAirportId);
    if (curAirport) {
      const curCompatErr = validateAirportAircraftCompatibility(curAirport, aircraftType, nextConfig);
      if (curCompatErr) {
        return { ok: false, error: curCompatErr };
      }
    }
  }

  const refitCostCents = computeCabinRefitCostCents(prevConfig, nextConfig, aircraftType);
  const settlementId = `cabin-refit:${aircraftId}:${commandId}`;
  const posted = postCabinRefitExpense({
    airlineId,
    balances: airline.ledger,
    refitCostCents,
    settlementId,
    settledIds: new Set(state.settledIds),
  });
  if (!posted.ok) {
    return {
      ok: false,
      error: {
        code: posted.code,
        message: posted.message,
        ...(posted.params ? { params: posted.params } : {}),
      },
    };
  }

  return {
    ok: true,
    value: {
      state: {
        ...state,
        airlines: {
          ...state.airlines,
          [airlineId]: {
            ...airline,
            ledger: posted.balances,
          },
        },
        fleet: {
          ...state.fleet,
          [aircraftId]: {
            ...aircraft,
            cabinConfig: nextConfig,
          },
        },
        settledIds:
          posted.skippedDuplicate || refitCostCents === 0n
            ? state.settledIds
            : [...state.settledIds, settlementId],
      },
      resolvedAircraftId: aircraftId,
      normalizedCabinConfig: nextConfig,
      refitCostCents,
      ledgerEntries: posted.entries,
    },
  };
}

function collectArchivedRevisionsForFrozen(
  state: WorldState,
  aircraftId: AircraftId,
  supersededRevisions: readonly ScheduleRevision[],
  existingArchived: readonly ScheduleRevision[] | undefined,
): ScheduleRevision[] {
  const referencedIds = new Set<string>();
  for (const occ of Object.values(state.occurrences)) {
    if (occ.aircraftId === aircraftId && (occ.frozen || occ.reservedSeats > 0)) {
      referencedIds.add(occ.revisionId);
    }
  }
  const byId = new Map<string, ScheduleRevision>();
  for (const rev of existingArchived ?? []) {
    byId.set(rev.revisionId, rev);
  }
  for (const rev of supersededRevisions) {
    if (referencedIds.has(rev.revisionId)) {
      byId.set(rev.revisionId, rev);
    }
  }
  return [...byId.values()];
}

export function applySetAircraftSchedule(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
  readonly aircraftRef: AircraftRef;
  readonly revision: ScheduleRevision;
  readonly nextBoundaryMinute: SimMinute;
  readonly catalog: CatalogIndex;
  readonly batchRefs: ReadonlyMap<string, AircraftId>;
  readonly nextEventSequence: number;
}): ValidationResult<{
  readonly state: WorldState;
  readonly resolvedAircraftId: AircraftId;
  readonly resolvedRevision: ScheduleRevision;
  readonly event?: QueuedSimulationEvent;
}> {
  const {
    state,
    airlineId,
    aircraftRef,
    revision,
    nextBoundaryMinute,
    catalog,
    batchRefs,
    nextEventSequence,
  } = params;
  const isRealtime = resolveWorldClockMode(state.settings) === 'realtime';

  const targetAcRes = resolveAircraftRef(aircraftRef, batchRefs);
  if (!targetAcRes.ok) {
    return targetAcRes;
  }
  const aircraftId = targetAcRes.value;

  const aircraft = state.fleet[aircraftId];
  if (!aircraft) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Unknown aircraft "${aircraftId}"`,
        details: { reason: 'UNKNOWN_AIRCRAFT', aircraftId },
      },
    };
  }
  if (aircraft.ownerAirlineId !== airlineId) {
    return {
      ok: false,
      error: {
        code: 'FORBIDDEN',
        message: `Aircraft "${aircraftId}" is not owned by airline "${airlineId}"`,
      },
    };
  }
  if (aircraft.lifecycle !== 'active' || aircraft.retirementEffectiveMinute !== null) {
    return {
      ok: false,
      error: {
        code: 'SCHEDULE_TRANSITION',
        message: `Cannot stage a schedule revision on aircraft "${aircraftId}" in lifecycle "${aircraft.lifecycle}"`,
        details: { reason: 'AIRCRAFT_RETIRING_OR_SOLD', aircraftId, lifecycle: aircraft.lifecycle },
      },
    };
  }

  const minAllowedEffective = isRealtime
    ? Math.min(Number(state.clock.simMinute), Number(nextBoundaryMinute))
    : Number(nextBoundaryMinute);
  if (
    !Number.isSafeInteger(revision.effectiveFromMinute) ||
    revision.effectiveFromMinute < 0 ||
    (!isRealtime && revision.effectiveFromMinute < minAllowedEffective)
  ) {
    return {
      ok: false,
      error: {
        code: 'SCHEDULE_TRANSITION',
        message: `ScheduleRevision effectiveFromMinute (${String(revision.effectiveFromMinute)}) must be >= nextBoundaryMinute (${String(nextBoundaryMinute)})`,
        details: {
          reason: 'EFFECTIVE_BEFORE_BOUNDARY',
          aircraftId,
          effectiveFromMinute: revision.effectiveFromMinute,
          nextBoundaryMinute,
        },
      },
    };
  }

  const aircraftType = catalog.aircraftTypes.get(aircraft.typeId);
  if (!aircraftType) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Unknown aircraftType "${aircraft.typeId}"`,
      },
    };
  }

  // Resolve all rotation aircraft refs and verify they all match aircraftId.
  const resolvedRotations: RotationTemplate[] = [];
  for (const rot of revision.rotations) {
    const rotAcRes = resolveAircraftRef(rot.aircraft, batchRefs);
    if (!rotAcRes.ok) {
      return rotAcRes;
    }
    if (rotAcRes.value !== aircraftId) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: `Rotation "${rot.rotationId}" aircraft ("${rotAcRes.value}") does not match schedule target aircraft ("${aircraftId}")`,
          details: {
            reason: 'ROTATION_AIRCRAFT_MISMATCH',
            rotationId: rot.rotationId,
            expectedAircraftId: aircraftId,
            actualAircraftId: rotAcRes.value,
          },
        },
      };
    }
    resolvedRotations.push({
      ...rot,
      aircraft: { aircraftId },
      legs: rot.legs.map((leg) => ({
        legId: leg.legId,
        serviceId: leg.serviceId,
        dwellAfterArrivalMinutes: leg.dwellAfterArrivalMinutes,
        ...(leg.extraFlightMinutes !== undefined && leg.extraFlightMinutes > 0
          ? { extraFlightMinutes: leg.extraFlightMinutes }
          : {}),
      })),
    });
  }

  // Verify revision does not cut into frozen rotation commitments or outstanding ground occupancy.
  const { occurrencesById } = collectRetainedFrozenOccurrences({
    state,
    aircraftId,
    catalog,
    committedBeforeMinute: nextBoundaryMinute,
  });

  let minSafeEffective = Math.max(Number(nextBoundaryMinute), Number(aircraft.groundOccupancyUntilMinute));
  for (const occ of occurrencesById.values()) {
    const endWithGround =
      occ.arrivalMinute + Math.max(aircraftType.turnaroundMinutes, occ.reservedDwellAfterArrivalMinutes);
    if (endWithGround > minSafeEffective) {
      minSafeEffective = endWithGround;
    }
  }

  // Real-time immediate execution & post-landing `PendingTailTransition` state machine (`ADR 0015 §4.2–§4.3`):
  // Applies whenever `isRealtime` and the schedule command targets `currentSimMinute` / `nextBoundaryMinute`
  // (or cuts inside `minSafeEffective` instead of explicitly deferring to a future `>= minSafeEffective` minute).
  const useRealtimeImmediateOrTransition =
    isRealtime &&
    (revision.effectiveFromMinute <= Number(nextBoundaryMinute) ||
      revision.effectiveFromMinute < minSafeEffective);

  if (useRealtimeImmediateOrTransition) {
    const effectiveNowNum = Math.max(Number(state.clock.simMinute), Number(nextBoundaryMinute));
    const candidateRev: ScheduleRevision = {
      revisionId: revision.revisionId,
      effectiveFromMinute: effectiveNowNum,
      rotations: resolvedRotations,
    };

    // Validate ring feasibility, service ownership, turnarounds, High-Plateau, and physical leg envelopes upfront.
    const compiledCheck = validateCircularScheduleRevision({
      aircraft,
      aircraftType,
      services: state.services,
      catalog,
      revision: candidateRev,
      requirePeriodicCycle: resolvedRotations.length > 0,
      requireBaseMaintenanceWindow: false,
    });
    if (!compiledCheck.ok) {
      return compiledCheck;
    }

    if (resolvedRotations.length > 0) {
      const firstCompiled = compiledCheck.value.rotations[0];
      if (firstCompiled && firstCompiled.firstOriginId !== aircraft.maintenanceBaseId) {
        return {
          ok: false,
          error: {
            code: 'SCHEDULE_TRANSITION',
            message: `Aircraft "${aircraftId}" is stationed at base "${aircraft.maintenanceBaseId}" but rotation "${firstCompiled.rotationId}" departs "${firstCompiled.firstOriginId}"`,
            details: {
              reason: 'INITIAL_LOCATION_MISMATCH',
              aircraftId,
              currentAirportId: aircraft.maintenanceBaseId,
              departureOriginId: firstCompiled.firstOriginId,
            },
          },
        };
      }
    }

    const opState = resolveTailOperationalState(aircraft, effectiveNowNum);
    if (opState === 'idle_at_base') {
      let workingState = voidUnflownAircraftOccurrencesFrom({
        state,
        aircraftId,
        fromMinute: effectiveNowNum,
      }).state;
      workingState = clampPriorLegReservedDwellForTransition({
        state: workingState,
        aircraftId,
        turnaroundMinutes: aircraftType.turnaroundMinutes,
      });

      const curSched = workingState.schedules[aircraftId];
      const conflictId =
        curSched?.activeRevision?.revisionId === candidateRev.revisionId ||
        (curSched?.archivedRevisions ?? []).some((r) => r.revisionId === candidateRev.revisionId);
      if (conflictId) {
        return {
          ok: false,
          error: {
            code: 'INVALID_INPUT',
            message: `Duplicate revisionId "${candidateRev.revisionId}" on aircraft "${aircraftId}"`,
            details: {
              reason: 'DUPLICATE_REVISION_ID',
              aircraftId,
              revisionId: candidateRev.revisionId,
            },
          },
        };
      }

      const referencedRevIds = new Set<string>();
      for (const occ of getOccurrencesForAircraft(workingState.occurrences, aircraftId)) {
        referencedRevIds.add(occ.revisionId);
      }
      const archivedMap = new Map<string, ScheduleRevision>();
      for (const arch of curSched?.archivedRevisions ?? []) {
        if (referencedRevIds.has(arch.revisionId)) archivedMap.set(arch.revisionId, arch);
      }
      if (curSched?.activeRevision && referencedRevIds.has(curSched.activeRevision.revisionId)) {
        archivedMap.set(curSched.activeRevision.revisionId, curSched.activeRevision);
      }
      const keptArchived = [...archivedMap.values()];

      const cleanAircraft = { ...aircraft };
      Reflect.deleteProperty(cleanAircraft, 'pendingTransition');
      const cleanedQueue = workingState.eventQueue.filter(
        (ev) =>
          !(
            (ev.kind === 'revision_activation' || ev.kind === 'tail_transition') &&
            ev.payload.aircraftId === aircraftId
          ),
      );

      return {
        ok: true,
        value: {
          state: {
            ...workingState,
            fleet: {
              ...workingState.fleet,
              [aircraftId]: cleanAircraft,
            },
            schedules: {
              ...workingState.schedules,
              [aircraftId]: {
                aircraftId,
                activeRevision: resolvedRotations.length > 0 ? candidateRev : null,
                pendingRevisions: [],
                ...(keptArchived.length > 0 ? { archivedRevisions: keptArchived } : {}),
              },
            },
            eventQueue: cleanedQueue,
          },
          resolvedAircraftId: aircraftId,
          resolvedRevision: candidateRev,
        },
      };
    }

    // Tail is `in_flight`, `turnaround_outstation`, or `turnaround_at_base`: validate steady-state ring slots
    // upfront and stage latest-wins `PendingTailTransition` (`next_touchdown` vs `base_touchdown`).
    if (resolvedRotations.length > 0) {
      const candidateRingAirports = new Set<AirportId>([aircraft.maintenanceBaseId]);
      for (const rot of compiledCheck.value.rotations) {
        for (const leg of rot.legs) {
          candidateRingAirports.add(leg.originId);
          candidateRingAirports.add(leg.destinationId);
        }
      }
      const ringPreviewState: WorldState = {
        ...state,
        fleet: {
          ...state.fleet,
          [aircraftId]: {
            ...aircraft,
            currentAirportId: aircraft.maintenanceBaseId,
            groundOccupancyUntilMinute: asSimMinute(effectiveNowNum),
            inFlightOccurrenceId: null,
          },
        },
        schedules: {
          ...state.schedules,
          [aircraftId]: {
            aircraftId,
            activeRevision: candidateRev,
            pendingRevisions: [],
          },
        },
        occurrences: Object.fromEntries(
          Object.entries(state.occurrences).filter(([, o]) => o.aircraftId !== aircraftId),
        ),
      };
      const ringSlotCheck = validateGlobalAirportSlots({
        state: ringPreviewState,
        nextBoundaryMinute: asSimMinute(effectiveNowNum),
        catalog,
        onlyAirportIds: candidateRingAirports,
        baselineState: state,
        touchedAircraftIds: new Set([aircraftId]),
      });
      if (!ringSlotCheck.ok) {
        return ringSlotCheck;
      }
    }

    const airborneOcc =
      aircraft.inFlightOccurrenceId !== undefined && aircraft.inFlightOccurrenceId !== null
        ? state.occurrences[aircraft.inFlightOccurrenceId]
        : undefined;
    const readyAirportId = airborneOcc ? airborneOcc.destinationId : aircraft.currentAirportId;
    const readyMinute = airborneOcc
      ? Number(airborneOcc.arrivalMinute) + aircraftType.turnaroundMinutes
      : Math.max(effectiveNowNum, Number(aircraft.groundOccupancyUntilMinute));

    const match =
      resolvedRotations.length > 0
        ? evaluateNextTouchdownScheduleMatch({
            state,
            aircraft,
            aircraftType,
            rotations: resolvedRotations,
            readyAirportId,
            readyMinute,
            targetRevisionId: candidateRev.revisionId,
            catalog,
          })
        : { eligible: false, bridgeLegs: [], revisionEffectiveMinute: readyMinute };

    const trigger =
      resolvedRotations.length > 0 && match.eligible ? 'next_touchdown' : 'base_touchdown';
    const nextPt: PendingTailTransition =
      resolvedRotations.length > 0
        ? {
            trigger,
            queuedAtMinute: effectiveNowNum,
            action: {
              kind: 'set_schedule',
              rotations: resolvedRotations,
            },
          }
        : {
            trigger: 'base_touchdown',
            queuedAtMinute: effectiveNowNum,
            action: {
              kind: 'unassign_and_followup',
            },
          };

    // Clear any superseded future `pendingRevisions` & `revision_activation`/`tail_transition` events on `aircraftId`.
    const prevSched = state.schedules[aircraftId];
    const nextQueue = state.eventQueue.filter(
      (ev) =>
        !(
          (ev.kind === 'revision_activation' || ev.kind === 'tail_transition') &&
          ev.payload.aircraftId === aircraftId
        ),
    );

    let stagedState: WorldState = {
      ...state,
      fleet: {
        ...state.fleet,
        [aircraftId]: {
          ...aircraft,
          pendingTransition: nextPt,
        },
      },
      ...(prevSched && prevSched.pendingRevisions.length > 0
        ? {
            schedules: {
              ...state.schedules,
              [aircraftId]: {
                ...prevSched,
                pendingRevisions: [],
              },
            },
          }
        : {}),
      eventQueue: nextQueue,
    };

    let stagedEvent: QueuedSimulationEvent | undefined;
    if (opState !== 'in_flight' && (trigger === 'next_touchdown' || opState === 'turnaround_at_base')) {
      if (readyMinute <= Number(state.clock.simMinute)) {
        const execNow = executePendingTailTransitionAtGround({
          state: stagedState,
          aircraftId,
          atMinute: state.clock.simMinute,
          catalog,
          nextEventSequence,
        });
        stagedState = execNow.state;
      } else {
        stagedEvent = {
          id: asEventId(`tail-trans:${aircraftId}:${String(readyMinute)}`),
          kind: 'tail_transition',
          simMinute: asSimMinute(readyMinute),
          priority: EVENT_PRIORITY.STAGED_LIFECYCLE_AND_RETIREMENT,
          sequence: nextEventSequence,
          payload: { aircraftId },
        };
        stagedState = {
          ...stagedState,
          eventQueue: [...stagedState.eventQueue, stagedEvent],
        };
      }
    }

    return {
      ok: true,
      value: {
        state: stagedState,
        resolvedAircraftId: aircraftId,
        resolvedRevision: candidateRev,
        ...(stagedEvent ? { event: stagedEvent } : {}),
      },
    };
  }

  if (revision.effectiveFromMinute < minSafeEffective) {
    return {
      ok: false,
      error: {
        code: 'SCHEDULE_TRANSITION',
        message: `Revision "${revision.revisionId}" effectiveFromMinute (${String(revision.effectiveFromMinute)}) precedes earliest unfrozen minute (${String(minSafeEffective)}) on "${aircraftId}"`,
        details: {
          reason: 'EFFECTIVE_BEFORE_FROZEN_COMMITMENTS_END',
          aircraftId,
          effectiveFromMinute: revision.effectiveFromMinute,
          earliestUnfrozenMinute: minSafeEffective,
        },
      },
    };
  }

  const resolvedRevision: ScheduleRevision = {
    revisionId: revision.revisionId,
    effectiveFromMinute: revision.effectiveFromMinute,
    rotations: resolvedRotations,
  };

  const currentSchedule = state.schedules[aircraftId];
  const retainedPending: ScheduleRevision[] = [];
  const superseded: ScheduleRevision[] = [];

  for (const pending of currentSchedule?.pendingRevisions ?? []) {
    if (pending.effectiveFromMinute < resolvedRevision.effectiveFromMinute) {
      retainedPending.push(pending);
    } else {
      superseded.push(pending);
    }
  }

  // Reject duplicate revisionId against retained active/pending/archived revisions.
  const conflictId =
    currentSchedule?.activeRevision?.revisionId === resolvedRevision.revisionId ||
    retainedPending.some((r) => r.revisionId === resolvedRevision.revisionId) ||
    (currentSchedule?.archivedRevisions ?? []).some((r) => r.revisionId === resolvedRevision.revisionId);
  if (conflictId) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Duplicate revisionId "${resolvedRevision.revisionId}" on aircraft "${aircraftId}"`,
        details: { reason: 'DUPLICATE_REVISION_ID', aircraftId, revisionId: resolvedRevision.revisionId },
      },
    };
  }

  const archived = collectArchivedRevisionsForFrozen(
    state,
    aircraftId,
    superseded,
    currentSchedule?.archivedRevisions,
  );

  const nextSchedule: AircraftScheduleState = {
    aircraftId,
    activeRevision: currentSchedule?.activeRevision ?? null,
    pendingRevisions: [...retainedPending, resolvedRevision],
    ...(archived.length > 0 ? { archivedRevisions: archived } : {}),
  };

  // Prune any queued revision_activation events for superseded revisions on this aircraft.
  const supersededIds = new Set(superseded.map((r) => r.revisionId));
  const retainedEvents = state.eventQueue.filter((ev) => {
    if (ev.kind !== 'revision_activation') return true;
    return !(
      ev.payload.aircraftId === aircraftId &&
      typeof ev.payload.revisionId === 'string' &&
      supersededIds.has(ev.payload.revisionId as never)
    );
  });

  const effectiveSim = asSimMinute(resolvedRevision.effectiveFromMinute);
  const priority =
    effectiveSim === nextBoundaryMinute
      ? EVENT_PRIORITY.NEWLY_STAGED_SAME_MINUTE_LIFECYCLE
      : EVENT_PRIORITY.STAGED_LIFECYCLE_AND_RETIREMENT;

  const activationEvent: QueuedSimulationEvent = {
    id: asEventId(`rev-act:${aircraftId}:${resolvedRevision.revisionId}`),
    kind: 'revision_activation',
    simMinute: effectiveSim,
    priority,
    sequence: nextEventSequence,
    payload: {
      aircraftId,
      revisionId: resolvedRevision.revisionId,
    },
  };

  return {
    ok: true,
    value: {
      state: {
        ...state,
        schedules: {
          ...state.schedules,
          [aircraftId]: nextSchedule,
        },
        eventQueue: [...retainedEvents, activationEvent],
      },
      resolvedAircraftId: aircraftId,
      resolvedRevision,
      event: activationEvent,
    },
  };
}

export function applyRetireAircraft(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
  readonly aircraftId: AircraftId;
  readonly effectiveFromMinute: number;
  readonly nextBoundaryMinute: SimMinute;
  readonly catalog: CatalogIndex;
  readonly nextEventSequence: number;
}): ValidationResult<{
  readonly state: WorldState;
  readonly retirementEvent: AircraftRetirementEvent;
  readonly queuedEvent: QueuedSimulationEvent;
}> {
  const {
    state,
    airlineId,
    aircraftId,
    effectiveFromMinute,
    nextBoundaryMinute,
    catalog,
    nextEventSequence,
  } = params;

  const aircraft = state.fleet[aircraftId];
  if (!aircraft) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Unknown aircraft "${aircraftId}"`,
        details: { reason: 'UNKNOWN_AIRCRAFT', aircraftId },
      },
    };
  }
  if (aircraft.ownerAirlineId !== airlineId) {
    return {
      ok: false,
      error: {
        code: 'FORBIDDEN',
        message: `Aircraft "${aircraftId}" is not owned by airline "${airlineId}"`,
      },
    };
  }
  if (aircraft.lifecycle !== 'active') {
    return {
      ok: false,
      error: {
        code: 'AIRCRAFT_BUSY',
        message: `Aircraft "${aircraftId}" cannot be retired from lifecycle "${aircraft.lifecycle}"`,
        details: { reason: 'AIRCRAFT_NOT_ACTIVE', aircraftId, lifecycle: aircraft.lifecycle },
        params: { aircraftId },
      },
    };
  }
  if (!Number.isSafeInteger(effectiveFromMinute) || effectiveFromMinute < nextBoundaryMinute) {
    return {
      ok: false,
      error: {
        code: 'SCHEDULE_TRANSITION',
        message: `RetireAircraft effectiveFromMinute (${String(effectiveFromMinute)}) must be >= nextBoundaryMinute (${String(nextBoundaryMinute)})`,
        details: {
          reason: 'EFFECTIVE_BEFORE_BOUNDARY',
          aircraftId,
          effectiveFromMinute,
          nextBoundaryMinute,
        },
      },
    };
  }

  const aircraftType = catalog.aircraftTypes.get(aircraft.typeId);
  if (!aircraftType) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Unknown aircraftType "${aircraft.typeId}"`,
      },
    };
  }

  const currentSchedule = state.schedules[aircraftId];
  const retainedPending: ScheduleRevision[] = [];
  const superseded: ScheduleRevision[] = [];

  for (const pending of currentSchedule?.pendingRevisions ?? []) {
    if (pending.effectiveFromMinute < effectiveFromMinute) {
      retainedPending.push(pending);
    } else {
      superseded.push(pending);
    }
  }

  const emptyRetireRevision: ScheduleRevision = {
    revisionId: asRevisionId(`rev:retire:${aircraftId}:${String(effectiveFromMinute)}`),
    effectiveFromMinute,
    rotations: [],
  };

  const archived = collectArchivedRevisionsForFrozen(
    state,
    aircraftId,
    superseded,
    currentSchedule?.archivedRevisions,
  );

  const candidateSchedule: AircraftScheduleState = {
    aircraftId,
    activeRevision: currentSchedule?.activeRevision ?? null,
    pendingRevisions: [...retainedPending, emptyRetireRevision],
    ...(archived.length > 0 ? { archivedRevisions: archived } : {}),
  };

  const cutoffMinute = asSimMinute(effectiveFromMinute);
  const candidateAircraft: AircraftState = {
    ...aircraft,
    lifecycle: 'retiring',
    retirementEffectiveMinute: cutoffMinute,
  };

  const candidateState: WorldState = {
    ...state,
    fleet: {
      ...state.fleet,
      [aircraftId]: candidateAircraft,
    },
    schedules: {
      ...state.schedules,
      [aircraftId]: candidateSchedule,
    },
  };

  // Validate full transition timeline, including frozen Monday legs, any staged positioning bridge,
  // and final physical location at maintenanceBaseId!
  const transitionCheck = validateAircraftTimelineTransitions({
    state: candidateState,
    aircraftId,
    nextBoundaryMinute,
    catalog,
  });
  if (!transitionCheck.ok) {
    return transitionCheck;
  }

  // Compute exact retirementSimMinute = max(effectiveFromMinute, finalRetainedArrival + max(turnaround, reservedFinalDwell), outstandingGroundOccupancyEnd).
  let maxFrozenArrival = effectiveFromMinute;
  for (const occ of Object.values(candidateState.occurrences)) {
    if (occ.aircraftId === aircraftId && occ.arrivalMinute > maxFrozenArrival) {
      maxFrozenArrival = occ.arrivalMinute;
    }
  }

  const rebaseFloor = aircraft.rebasedAtMinute !== undefined ? Number(aircraft.rebasedAtMinute) : 0;
  const retainedLegs = materializeAircraftOccurrences({
    state: candidateState,
    aircraftId,
    catalog,
    fromMinute: Math.max(0, Number(nextBoundaryMinute) - MINUTES_PER_WEEK, rebaseFloor),
    toMinute: maxFrozenArrival + 2 * MINUTES_PER_WEEK,
    includeCarryIn: true,
    committedBeforeMinute: nextBoundaryMinute,
  }).filter((occ) => occ.departureMinute >= rebaseFloor);

  let finalFlightSafeMinute = 0;
  const lastLeg = retainedLegs[retainedLegs.length - 1];
  if (lastLeg) {
    if (lastLeg.destinationId !== aircraft.maintenanceBaseId) {
      return {
        ok: false,
        error: {
          code: 'SCHEDULE_TRANSITION',
          message: `Aircraft "${aircraftId}" final retained leg lands at "${lastLeg.destinationId}", not maintenance base "${aircraft.maintenanceBaseId}"`,
          details: {
            reason: 'RETIREMENT_NOT_AT_BASE',
            aircraftId,
            finalAirportId: lastLeg.destinationId,
            maintenanceBaseId: aircraft.maintenanceBaseId,
          },
        },
      };
    }
    finalFlightSafeMinute =
      lastLeg.arrivalMinute +
      Math.max(aircraftType.turnaroundMinutes, lastLeg.reservedDwellAfterArrivalMinutes);
  } else if (aircraft.currentAirportId !== aircraft.maintenanceBaseId) {
    return {
      ok: false,
      error: {
        code: 'SCHEDULE_TRANSITION',
        message: `Idle aircraft "${aircraftId}" is at outstation "${aircraft.currentAirportId}" without a staged return to maintenance base "${aircraft.maintenanceBaseId}"`,
        details: {
          reason: 'RETIREMENT_NOT_AT_BASE',
          aircraftId,
          finalAirportId: aircraft.currentAirportId,
          maintenanceBaseId: aircraft.maintenanceBaseId,
        },
      },
    };
  }

  const retirementMinuteNum = Math.max(
    effectiveFromMinute,
    finalFlightSafeMinute,
    Number(aircraft.groundOccupancyUntilMinute),
  );
  const retirementSimMinute = asSimMinute(retirementMinuteNum);

  const supersededIds = new Set(superseded.map((r) => r.revisionId));
  const retainedEvents = candidateState.eventQueue.filter((ev) => {
    if (ev.kind !== 'revision_activation') return true;
    return !(
      ev.payload.aircraftId === aircraftId &&
      typeof ev.payload.revisionId === 'string' &&
      supersededIds.has(ev.payload.revisionId as never)
    );
  });

  const eventId = asEventId(`retire:${aircraftId}`);
  const baseRetirePriority =
    retirementSimMinute === nextBoundaryMinute
      ? EVENT_PRIORITY.NEWLY_STAGED_SAME_MINUTE_LIFECYCLE
      : EVENT_PRIORITY.STAGED_LIFECYCLE_AND_RETIREMENT;
  const priority =
    retirementSimMinute === state.clock.simMinute && state.clock.phase > baseRetirePriority
      ? state.clock.phase
      : baseRetirePriority;

  const retirementEvent: AircraftRetirementEvent = {
    kind: 'aircraft_retirement',
    id: eventId,
    aircraftId,
    simMinute: retirementSimMinute,
    sequence: nextEventSequence,
  };

  const queuedEvent: QueuedSimulationEvent = {
    id: eventId,
    kind: 'aircraft_retirement',
    simMinute: retirementSimMinute,
    priority,
    sequence: nextEventSequence,
    payload: {
      aircraftId,
      airlineId,
      cutoffMinute,
    },
  };

  return {
    ok: true,
    value: {
      state: {
        ...candidateState,
        eventQueue: [...retainedEvents, queuedEvent],
      },
      retirementEvent,
      queuedEvent,
    },
  };
}

/**
 * Executes a persisted idempotent AircraftRetirementEvent:
 * - Revalidates maintenance-base location, idle ground occupancy, and zero outstanding commitments.
 * - Fails without crediting proceeds on any invariant violation.
 * - Credits aircraft sale proceeds exactly once; replay is an idempotent no-op.
 */
export function executeAircraftRetirementEvent(params: {
  readonly state: WorldState;
  readonly event: AircraftRetirementEvent;
}): ValidationResult<{
  readonly state: WorldState;
  readonly saleProceedsCents: bigint;
  readonly ledgerEntries: readonly SimulationLedgerEntry[];
  readonly skippedDuplicate: boolean;
}> {
  const { state, event } = params;
  const aircraft = state.fleet[event.aircraftId];
  if (!aircraft) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Unknown aircraft "${event.aircraftId}" in retirement execution`,
      },
    };
  }

  const settlementId = `retire-sale:${aircraft.id}`;
  const settledSet = new Set(state.settledIds);
  if (aircraft.lifecycle === 'sold' || settledSet.has(settlementId)) {
    const nextQueue = state.eventQueue.filter((e) => e.id !== event.id);
    return {
      ok: true,
      value: {
        state: nextQueue.length === state.eventQueue.length ? state : { ...state, eventQueue: nextQueue },
        saleProceedsCents: 0n,
        ledgerEntries: [],
        skippedDuplicate: true,
      },
    };
  }

  if (aircraft.lifecycle !== 'retiring') {
    return {
      ok: false,
      error: {
        code: 'SCHEDULE_TRANSITION',
        message: `Aircraft "${aircraft.id}" is in lifecycle "${aircraft.lifecycle}", expected "retiring"`,
        details: { reason: 'RETIREMENT_INVARIANT_LIFECYCLE', aircraftId: aircraft.id },
      },
    };
  }

  if (aircraft.currentAirportId !== aircraft.maintenanceBaseId) {
    return {
      ok: false,
      error: {
        code: 'SCHEDULE_TRANSITION',
        message: `Retirement invariant failed: aircraft "${aircraft.id}" is at "${aircraft.currentAirportId}", not maintenance base "${aircraft.maintenanceBaseId}"`,
        details: {
          reason: 'RETIREMENT_INVARIANT_LOCATION',
          aircraftId: aircraft.id,
          currentAirportId: aircraft.currentAirportId,
          maintenanceBaseId: aircraft.maintenanceBaseId,
        },
      },
    };
  }

  if (aircraft.groundOccupancyUntilMinute > event.simMinute) {
    return {
      ok: false,
      error: {
        code: 'AIRCRAFT_BUSY',
        message: `Retirement invariant failed: aircraft "${aircraft.id}" ground occupancy ends at ${String(aircraft.groundOccupancyUntilMinute)} > ${String(event.simMinute)}`,
        details: { reason: 'RETIREMENT_INVARIANT_GROUND_OCCUPANCY', aircraftId: aircraft.id },
        params: { aircraftId: aircraft.id },
      },
    };
  }

  for (const occ of getOccurrencesForAircraft(state.occurrences, aircraft.id)) {
    if (occ.arrivalMinute > event.simMinute || occ.departureMinute >= event.simMinute) {
      return {
        ok: false,
        error: {
          code: 'SCHEDULE_TRANSITION',
          message: `Retirement invariant failed: aircraft "${aircraft.id}" has active/future occurrence "${occ.id}"`,
          details: {
            reason: 'RETIREMENT_INVARIANT_ACTIVE_OCCURRENCE',
            aircraftId: aircraft.id,
            occurrenceId: occ.id,
          },
        },
      };
    }
  }

  if (hasUncompletedBookingsForAircraft(state, aircraft.id)) {
    return {
      ok: false,
      error: {
        code: 'SCHEDULE_TRANSITION',
        message: `Retirement invariant failed: aircraft "${aircraft.id}" still has uncompleted passenger bookings`,
        details: { reason: 'RETIREMENT_INVARIANT_UNCOMPLETED_BOOKINGS', aircraftId: aircraft.id },
      },
    };
  }

  const airline = state.airlines[aircraft.ownerAirlineId];
  if (!airline) {
    return {
      ok: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: `Owner airline "${aircraft.ownerAirlineId}" missing for aircraft "${aircraft.id}"`,
      },
    };
  }

  const ageMinutes = Math.max(0, Number(event.simMinute) - Number(aircraft.purchasedAtMinute));
  const sale = postAircraftSale({
    airlineId: airline.id,
    balances: airline.ledger,
    purchasePriceCents: aircraft.purchasePriceCents,
    accumulatedDepreciationCents: aircraft.accumulatedDepreciationCents,
    ageMinutes,
    settlementId,
    settledIds: settledSet,
  });

  const currentSchedule = state.schedules[aircraft.id];
  const nextSchedule: AircraftScheduleState = {
    aircraftId: aircraft.id,
    activeRevision: null,
    pendingRevisions: [],
    ...(currentSchedule?.archivedRevisions
      ? { archivedRevisions: currentSchedule.archivedRevisions }
      : {}),
  };

  return {
    ok: true,
    value: {
      state: {
        ...state,
        airlines: {
          ...state.airlines,
          [airline.id]: {
            ...airline,
            ledger: sale.balances,
          },
        },
        fleet: {
          ...state.fleet,
          [aircraft.id]: {
            ...aircraft,
            lifecycle: 'sold',
            saleSettlementId: settlementId,
          },
        },
        schedules: {
          ...state.schedules,
          [aircraft.id]: nextSchedule,
        },
        eventQueue: state.eventQueue.filter((e) => e.id !== event.id),
        settledIds: [...state.settledIds, settlementId],
      },
      saleProceedsCents: sale.saleProceedsCents,
      ledgerEntries: sale.entries,
      skippedDuplicate: false,
    },
  };
}

/**
 * Promotes any pending ScheduleRevisions whose effectiveFromMinute <= atMinute into activeRevision,
 * preserving superseded revisions in archivedRevisions when referenced by frozen occurrences.
 */
export function activateDueScheduleRevisions(state: WorldState, atMinute: SimMinute): WorldState {
  let changed = false;
  const nextSchedules: Record<string, AircraftScheduleState> = { ...state.schedules };

  for (const [aircraftIdStr, sched] of Object.entries(state.schedules)) {
    if (sched.pendingRevisions.length === 0) {
      continue;
    }
    const sortedPending = [...sched.pendingRevisions].sort((a, b) =>
      a.effectiveFromMinute !== b.effectiveFromMinute
        ? a.effectiveFromMinute - b.effectiveFromMinute
        : compareCodepoint(a.revisionId, b.revisionId),
    );
    const due = sortedPending.filter((r) => r.effectiveFromMinute <= atMinute);
    if (due.length === 0) {
      continue;
    }
    const remainingPending = sortedPending.filter((r) => r.effectiveFromMinute > atMinute);
    const newActive = due[due.length - 1] ?? null;
    const superseded: ScheduleRevision[] = [
      ...(sched.activeRevision ? [sched.activeRevision] : []),
      ...due.slice(0, -1),
    ];
    const archived = collectArchivedRevisionsForFrozen(
      state,
      sched.aircraftId,
      superseded,
      sched.archivedRevisions,
    );

    nextSchedules[aircraftIdStr] = {
      aircraftId: sched.aircraftId,
      activeRevision: newActive,
      pendingRevisions: remainingPending,
      ...(archived.length > 0 ? { archivedRevisions: archived } : {}),
    };
    changed = true;
  }

  if (!changed) {
    return state;
  }

  return {
    ...state,
    schedules: nextSchedules,
  };
}

/**
 * Refreshes uncommitted occurrences in WorldState across [nextBoundaryMinute, horizonEndMinute),
 * never overwriting or deleting historical (< nextBoundaryMinute) or frozen occurrences.
 */
export function refreshMaterializedOccurrences(params: {
  readonly state: WorldState;
  readonly catalog: CatalogIndex;
  readonly nextBoundaryMinute: SimMinute;
  readonly horizonDurationMinutes?: number;
}): WorldState {
  const { state, catalog, nextBoundaryMinute } = params;
  const horizonDuration = params.horizonDurationMinutes ?? 2 * MINUTES_PER_WEEK;

  let maxEffective = Number(nextBoundaryMinute);
  for (const sched of Object.values(state.schedules)) {
    for (const rev of getOrderedAircraftRevisions(sched)) {
      if (rev.effectiveFromMinute > maxEffective) {
        maxEffective = rev.effectiveFromMinute;
      }
    }
  }
  const toMinute = Math.max(Number(nextBoundaryMinute) + horizonDuration, maxEffective + MINUTES_PER_WEEK);

  const nextOccurrences: Record<string, ScheduledLegState> = {};
  const inFlightOccIds = new Set<string>();
  for (const ac of Object.values(state.fleet)) {
    if (ac.inFlightOccurrenceId !== undefined && ac.inFlightOccurrenceId !== null) {
      inFlightOccIds.add(ac.inFlightOccurrenceId);
    }
  }

  // Retain all historical (< nextBoundaryMinute), actively airborne, and frozen/booked occurrences verbatim.
  for (const [id, occ] of Object.entries(state.occurrences)) {
    if (
      inFlightOccIds.has(id) ||
      occ.frozen ||
      occ.reservedSeats > 0 ||
      occ.departureMinute < nextBoundaryMinute
    ) {
      nextOccurrences[id] = occ;
    }
  }

  for (const aircraft of Object.values(state.fleet)) {
    const materialized = materializeAircraftOccurrences({
      state,
      aircraftId: aircraft.id,
      catalog,
      fromMinute: nextBoundaryMinute,
      toMinute,
      includeCarryIn: false,
      committedBeforeMinute: nextBoundaryMinute,
    });
    for (const occ of materialized) {
      if (nextOccurrences[occ.id] === undefined) {
        nextOccurrences[occ.id] = occ;
      }
    }
  }

  return {
    ...state,
    occurrences: nextOccurrences,
  };
}

export interface BatchExecutionSuccess {
  readonly ok: true;
  readonly state: WorldState;
  readonly ledgerEntries: readonly SimulationLedgerEntry[];
  readonly resolvedCommands: readonly CommandEnvelope[];
  readonly stagedEvents: readonly QueuedSimulationEvent[];
  readonly retirementEvents: readonly AircraftRetirementEvent[];
  readonly resolvedAircraftRefs: Readonly<Record<string, AircraftId>>;
}

export interface FlightLineMutationSuccess {
  readonly state: WorldState;
}

function getExpectedSymmetricLegEndpoints(
  stopAirportIds: readonly AirportId[],
  legIndex: number,
): readonly [AirportId, AirportId] | null {
  const outboundLegs = stopAirportIds.length - 1;
  if (legIndex < outboundLegs) {
    const a = stopAirportIds[legIndex];
    const b = stopAirportIds[legIndex + 1];
    return a && b ? [a, b] : null;
  }
  const mirrorIdx = outboundLegs * 2 - 1 - legIndex;
  const a = stopAirportIds[mirrorIdx + 1];
  const b = stopAirportIds[mirrorIdx];
  return a && b ? [a, b] : null;
}

function isContiguousApexSafeSubchain(
  subServiceIds: readonly string[],
  legServiceIds: readonly string[],
  outboundLegCount: number,
): boolean {
  if (subServiceIds.length < 2) return false;
  const legsPerRun = outboundLegCount * 2;
  if (legsPerRun <= 0 || legServiceIds.length % legsPerRun !== 0) return false;
  const runCount = legServiceIds.length / legsPerRun;
  for (let runIdx = 0; runIdx < runCount; runIdx += 1) {
    const runStart = runIdx * legsPerRun;
    const outboundEnd = runStart + outboundLegCount;
    const inboundEnd = runStart + legsPerRun;
    // Check contiguous match strictly inside this run's outbound [runStart .. outboundEnd - 1]
    for (let start = runStart; start + subServiceIds.length <= outboundEnd; start += 1) {
      let match = true;
      for (let offset = 0; offset < subServiceIds.length; offset += 1) {
        if (legServiceIds[start + offset] !== subServiceIds[offset]) {
          match = false;
          break;
        }
      }
      if (match) return true;
    }
    // Check contiguous match strictly inside this run's inbound [outboundEnd .. inboundEnd - 1]
    for (let start = outboundEnd; start + subServiceIds.length <= inboundEnd; start += 1) {
      let match = true;
      for (let offset = 0; offset < subServiceIds.length; offset += 1) {
        if (legServiceIds[start + offset] !== subServiceIds[offset]) {
          match = false;
          break;
        }
      }
      if (match) return true;
    }
  }
  return false;
}

export function applyUpsertFlightLine(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
  readonly flightLine: FlightLineTemplate;
  readonly catalog: CatalogIndex;
}): ValidationResult<FlightLineMutationSuccess> {
  const { state, airlineId, flightLine, catalog } = params;
  const airline = state.airlines[airlineId];
  if (!airline) {
    return {
      ok: false,
      error: {
        code: 'FORBIDDEN',
        message: `Unknown acting airline "${airlineId}"`,
      },
    };
  }

  const operatingBases = getAirlineOperatingBaseIds(airline);
  if (!operatingBases.includes(flightLine.baseId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Flight Line "${flightLine.id}" base "${flightLine.baseId}" is not an operating base of airline "${airlineId}"`,
        details: {
          reason: 'BASE_NOT_OPERATING',
          flightLineId: flightLine.id,
          baseId: flightLine.baseId,
        },
      },
    };
  }

  const stopCount = flightLine.stopAirportIds.length;
  if (stopCount < 2 || stopCount > 5) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Flight Line "${flightLine.id}" must have between 2 and 5 stops`,
        details: { reason: 'INVALID_STOP_COUNT', flightLineId: flightLine.id },
      },
    };
  }

  if (flightLine.stopAirportIds[0] !== flightLine.baseId) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Flight Line "${flightLine.id}" Stop 1 must equal baseId "${flightLine.baseId}"`,
        details: { reason: 'BASE_MISMATCH', flightLineId: flightLine.id },
      },
    };
  }

  const seenStops = new Set<string>();
  for (const stopId of flightLine.stopAirportIds) {
    if (!catalog.airports.has(stopId)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: `Flight Line "${flightLine.id}" references unknown airport "${stopId}"`,
          details: { reason: 'UNKNOWN_AIRPORT', flightLineId: flightLine.id, airportId: stopId },
        },
      };
    }
    if (seenStops.has(stopId)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: `Flight Line "${flightLine.id}" has duplicate stop airport "${stopId}"`,
          details: { reason: 'DUPLICATE_STOP', flightLineId: flightLine.id, airportId: stopId },
        },
      };
    }
    seenStops.add(stopId);
  }

  const aircraftType = catalog.aircraftTypes.get(flightLine.aircraftTypeId);
  if (!aircraftType) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Flight Line "${flightLine.id}" references unknown aircraft type "${flightLine.aircraftTypeId}"`,
        details: {
          reason: 'UNKNOWN_AIRCRAFT_TYPE',
          flightLineId: flightLine.id,
          aircraftTypeId: flightLine.aircraftTypeId,
        },
      },
    };
  }

  // High-Plateau certification check (>= 2,438 m): enforce even for 0-plane Flight Line templates.
  for (const stopId of flightLine.stopAirportIds) {
    const stopAirport = catalog.airports.get(stopId);
    if (stopAirport && isAircraftHighPlateauUncertifiedForAirport(stopAirport, aircraftType)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: `${aircraftType.name} (${aircraftType.modelCode}) is not High-Plateau certified for ${stopAirport.iataCode} (${String(stopAirport.elevationMeters)}m >= 2,438m)`,
          details: {
            reason: 'HIGH_PLATEAU_UNCERTIFIED',
            flightLineId: flightLine.id,
            airportId: stopAirport.id,
            airportCode: stopAirport.iataCode,
            airportName: stopAirport.name,
            elevationMeters: stopAirport.elevationMeters,
            aircraftTypeId: aircraftType.id,
            aircraftModel: aircraftType.name,
          },
          params: {
            airportCode: stopAirport.iataCode,
            airportName: stopAirport.name,
            elevationMeters: stopAirport.elevationMeters,
            aircraftModel: aircraftType.name,
          },
        },
      };
    }
  }

  const outboundLegCount = stopCount - 1;
  const legsPerRun = outboundLegCount * 2;
  const rawRepeatsPerDay = flightLine.repeatsPerDay ?? 1;
  if (!Number.isInteger(rawRepeatsPerDay) || rawRepeatsPerDay < 1 || rawRepeatsPerDay > 24) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Flight Line "${flightLine.id}" repeatsPerDay (${String(rawRepeatsPerDay)}) must be in [1, 24]`,
        details: {
          reason: 'REPEATS_PER_DAY_EXCEEDS_CYCLE_LIMIT',
          flightLineId: flightLine.id,
          repeatsPerDay: rawRepeatsPerDay,
        },
      },
    };
  }
  const expandedLegCount = legsPerRun * rawRepeatsPerDay;
  const actualLegCount = flightLine.legServiceIds.length;
  const isExpandedRuns = actualLegCount === expandedLegCount;
  const isCompactLegacyRuns = actualLegCount === legsPerRun;
  if (
    (!isExpandedRuns && !isCompactLegacyRuns) ||
    flightLine.legDwellMinutes.length !== actualLegCount ||
    flightLine.legFlightNumbers.length !== actualLegCount ||
    (flightLine.legExtraFlightMinutes !== undefined &&
      flightLine.legExtraFlightMinutes.length !== actualLegCount)
  ) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Flight Line "${flightLine.id}" leg arrays must have length ${String(expandedLegCount)} (or ${String(legsPerRun)})`,
        details: { reason: 'INVALID_LEG_COUNT', flightLineId: flightLine.id },
      },
    };
  }

  if (
    !Number.isInteger(flightLine.departureMinute) ||
    flightLine.departureMinute < 0 ||
    flightLine.departureMinute >= 1440
  ) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Flight Line "${flightLine.id}" departureMinute must be in 0..1439`,
        details: { reason: 'INVALID_DEPARTURE_MINUTE', flightLineId: flightLine.id },
      },
    };
  }

  const seenDays = new Set<number>();
  for (const day of flightLine.activeWeekdays) {
    if (!Number.isInteger(day) || day < 0 || day > 6 || seenDays.has(day)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: `Flight Line "${flightLine.id}" activeWeekdays must contain unique integers in 0..6`,
          details: { reason: 'INVALID_ACTIVE_WEEKDAYS', flightLineId: flightLine.id },
        },
      };
    }
    seenDays.add(day);
  }
  if (seenDays.size === 0) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Flight Line "${flightLine.id}" must have at least one active weekday`,
        details: { reason: 'EMPTY_ACTIVE_WEEKDAYS', flightLineId: flightLine.id },
      },
    };
  }

  let totalScheduledMinutes = 0;
  for (let i = 0; i < actualLegCount; i += 1) {
    const dwell = flightLine.legDwellMinutes[i];
    if (
      dwell === undefined ||
      !Number.isInteger(dwell) ||
      dwell < aircraftType.turnaroundMinutes ||
      dwell > 2880
    ) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: `Flight Line "${flightLine.id}" leg ${String(i)} dwell ${String(dwell)}m must be >= aircraft turnaround ${String(aircraftType.turnaroundMinutes)}m`,
          details: {
            reason: 'DWELL_BELOW_TURNAROUND',
            flightLineId: flightLine.id,
            legIndex: i,
            dwellMinutes: dwell,
            minTurnaroundMinutes: aircraftType.turnaroundMinutes,
          },
        },
      };
    }

    const serviceId = flightLine.legServiceIds[i];
    const service = serviceId ? state.services[serviceId] : undefined;
    if (!serviceId || !service || service.airlineId !== airlineId) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: `Flight Line "${flightLine.id}" references unknown or foreign service "${String(serviceId)}"`,
          details: { reason: 'UNKNOWN_SERVICE', flightLineId: flightLine.id, serviceId },
        },
      };
    }

    const endpoints = getExpectedSymmetricLegEndpoints(flightLine.stopAirportIds, i % legsPerRun);
    if (
      !endpoints ||
      service.originId !== endpoints[0] ||
      service.destinationId !== endpoints[1]
    ) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: `Flight Line "${flightLine.id}" leg ${String(i)} service "${serviceId}" (${service.originId}->${service.destinationId}) does not match symmetric endpoints (${String(endpoints?.[0])}->${String(endpoints?.[1])})`,
          details: {
            reason: 'SERVICE_ENDPOINT_MISMATCH',
            flightLineId: flightLine.id,
            serviceId,
            legIndex: i,
          },
        },
      };
    }

    const dist = catalog.getPairDistanceMeters(endpoints[0], endpoints[1]);
    const minBlock = computeLegBlockMinutes(dist, aircraftType.cruiseKmh);
    let extra = 0;
    if (flightLine.legExtraFlightMinutes !== undefined) {
      const rawExtra = flightLine.legExtraFlightMinutes[i];
      const maxExtra = computeMaxExtraFlightMinutes(minBlock);
      if (rawExtra === undefined || !Number.isInteger(rawExtra) || rawExtra < 0 || rawExtra > maxExtra) {
        return {
          ok: false,
          error: {
            code: 'INVALID_INPUT',
            message: `Flight Line "${flightLine.id}" leg ${String(i)} extraFlightMinutes (${String(rawExtra)}m) must be in [0, ${String(maxExtra)}m]`,
            details: {
              reason: 'EXTRA_FLIGHT_MINUTES_OUT_OF_RANGE',
              flightLineId: flightLine.id,
              legIndex: i,
              extraFlightMinutes: rawExtra,
              maxExtraMinutes: maxExtra,
              minBlockMinutes: minBlock,
            },
          },
        };
      }
      extra = rawExtra;
    }
    totalScheduledMinutes += minBlock + extra + dwell;
  }

  if (rawRepeatsPerDay > 1) {
    if (isExpandedRuns) {
      if (totalScheduledMinutes > 1440) {
        return {
          ok: false,
          error: {
            code: 'INVALID_INPUT',
            message: `Flight Line "${flightLine.id}" ${String(rawRepeatsPerDay)} daily runs total ${String(totalScheduledMinutes)}m (> 1440m 24h limit)`,
            details: {
              reason: 'REPEATS_PER_DAY_EXCEEDS_CYCLE_LIMIT',
              flightLineId: flightLine.id,
              repeatsPerDay: rawRepeatsPerDay,
              totalDailyMinutes: totalScheduledMinutes,
            },
          },
        };
      }
    } else {
      const maxRepeatsPerDay = computeMaxRepeatsPerDay(totalScheduledMinutes);
      if (rawRepeatsPerDay > maxRepeatsPerDay) {
        return {
          ok: false,
          error: {
            code: 'INVALID_INPUT',
            message: `Flight Line "${flightLine.id}" repeatsPerDay (${String(rawRepeatsPerDay)}) exceeds daily limit (${String(maxRepeatsPerDay)}) for a ${String(totalScheduledMinutes)}m cycle`,
            details: {
              reason: 'REPEATS_PER_DAY_EXCEEDS_CYCLE_LIMIT',
              flightLineId: flightLine.id,
              repeatsPerDay: rawRepeatsPerDay,
              maxRepeatsPerDay,
              singleCycleMinutes: totalScheduledMinutes,
            },
          },
        };
      }
    }
  }

  if (flightLine.cabinFaresCents !== undefined) {
    for (const cabin of CABIN_CLASS4_ORDER) {
      const value = flightLine.cabinFaresCents[cabin];
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
        return {
          ok: false,
          error: {
            code: 'INVALID_INPUT',
            message: `Flight Line "${flightLine.id}" cabinFaresCents.${cabin} must be a nonnegative safe integer`,
            details: { reason: 'INVALID_CABIN_FARE', flightLineId: flightLine.id },
          },
        };
      }
    }
  }

  for (const draft of flightLine.throughDraftFares ?? []) {
    if (!Number.isInteger(draft.fareCents) || draft.fareCents <= 0) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: `Flight Line "${flightLine.id}" through-fare must be a positive integer`,
          details: { reason: 'INVALID_THROUGH_FARE', flightLineId: flightLine.id },
        },
      };
    }
    if (draft.cabinFaresCents !== undefined) {
      for (const cabin of CABIN_CLASS4_ORDER) {
        const value = draft.cabinFaresCents[cabin];
        if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
          return {
            ok: false,
            error: {
              code: 'INVALID_INPUT',
              message: `Flight Line "${flightLine.id}" through-fare cabinFaresCents.${cabin} must be a nonnegative safe integer`,
              details: { reason: 'INVALID_THROUGH_FARE', flightLineId: flightLine.id },
            },
          };
        }
      }
    }
    if (
      !isContiguousApexSafeSubchain(
        draft.legServiceIds,
        flightLine.legServiceIds,
        outboundLegCount,
      )
    ) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: `Flight Line "${flightLine.id}" through-fare chain [${draft.legServiceIds.join(', ')}] must be a contiguous outbound or inbound sub-chain without crossing the turnaround apex`,
          details: { reason: 'INVALID_THROUGH_SUBCHAIN', flightLineId: flightLine.id },
        },
      };
    }
  }

  const hasNonZeroExtra =
    flightLine.legExtraFlightMinutes !== undefined &&
    flightLine.legExtraFlightMinutes.some((m) => m > 0);
  const normalizedLineCabinFares = normalizeCabinFaresNumber(flightLine.cabinFaresCents);

  const normalizedFlightLine: FlightLineState = {
    id: flightLine.id,
    flightNumberPrefix: flightLine.flightNumberPrefix.trim(),
    legFlightNumbers: flightLine.legFlightNumbers.map((num) => num.trim()),
    baseId: flightLine.baseId,
    stopAirportIds: [...flightLine.stopAirportIds],
    aircraftTypeId: flightLine.aircraftTypeId,
    timeReference: flightLine.timeReference,
    departureMinute: flightLine.departureMinute,
    legDwellMinutes: [...flightLine.legDwellMinutes],
    ...(hasNonZeroExtra && flightLine.legExtraFlightMinutes
      ? { legExtraFlightMinutes: [...flightLine.legExtraFlightMinutes] }
      : {}),
    ...(rawRepeatsPerDay > 1 ? { repeatsPerDay: rawRepeatsPerDay } : {}),
    activeWeekdays: [...seenDays].sort((a, b) => a - b),
    legServiceIds: [...flightLine.legServiceIds],
    ...(normalizedLineCabinFares !== undefined ? { cabinFaresCents: normalizedLineCabinFares } : {}),
    throughDraftFares: (flightLine.throughDraftFares ?? []).map((draft) => {
      const normalizedDraftCabinFares = normalizeCabinFaresNumber(draft.cabinFaresCents);
      return {
        chainKey: draft.chainKey.trim(),
        throughServiceId: draft.throughServiceId,
        legServiceIds: [...draft.legServiceIds],
        fareCents: draft.fareCents,
        ...(normalizedDraftCabinFares !== undefined
          ? { cabinFaresCents: normalizedDraftCabinFares }
          : {}),
        enabled: draft.enabled,
      };
    }),
  };

  const existingFlightLines = airline.flightLines ?? {};
  const mergedFlightLines: Record<string, FlightLineState> = {};
  const existingKeys = Object.keys(existingFlightLines);
  const allKeys = [...new Set([...existingKeys, normalizedFlightLine.id])].sort(compareCodepoint);
  for (const key of allKeys) {
    if (key === normalizedFlightLine.id) {
      mergedFlightLines[key] = normalizedFlightLine;
    } else {
      const existingEntry = existingFlightLines[key];
      if (existingEntry) {
        mergedFlightLines[key] = existingEntry;
      }
    }
  }

  return {
    ok: true,
    value: {
      state: {
        ...state,
        airlines: {
          ...state.airlines,
          [airlineId]: {
            ...airline,
            flightLines: mergedFlightLines,
          },
        },
      },
    },
  };
}

function triggerAircraftRecallOrUnassignToBase(params: {
  readonly state: WorldState;
  readonly aircraftId: AircraftId;
  readonly atMinute: SimMinute;
  readonly catalog: CatalogIndex;
  readonly preferredStopChain?: readonly AirportId[] | undefined;
  readonly followup?: PendingTailTransitionFollowup | undefined;
  readonly nextEventSequence: number;
}): {
  readonly state: WorldState;
  readonly ledgerEntries: readonly SimulationLedgerEntry[];
  readonly stagedEvents: readonly QueuedSimulationEvent[];
  readonly nextEventSequence: number;
} {
  const { state, aircraftId, atMinute, catalog, preferredStopChain, followup } = params;
  let seq = params.nextEventSequence;
  const aircraft = state.fleet[aircraftId];
  if (!aircraft || aircraft.lifecycle !== 'active') {
    return { state, ledgerEntries: [], stagedEvents: [], nextEventSequence: seq };
  }
  const aircraftType = catalog.aircraftTypes.get(aircraft.typeId);
  if (!aircraftType) {
    return { state, ledgerEntries: [], stagedEvents: [], nextEventSequence: seq };
  }

  const opState = resolveTailOperationalState(aircraft, atMinute);
  if (opState === 'idle_at_base') {
    const imm = executeTailFollowupAtBase({
      state,
      aircraftId,
      atMinute,
      catalog,
      followup,
      settlementTag: `recall:${String(atMinute)}`,
    });
    return {
      state: imm.state,
      ledgerEntries: imm.ledgerEntries,
      stagedEvents: [],
      nextEventSequence: seq,
    };
  }

  if (opState === 'turnaround_at_base') {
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

    const activeFollowup =
      followup !== undefined &&
      (followup.cabinConfig !== undefined ||
        followup.rebaseToAirportId !== undefined ||
        followup.sellAircraft === true)
        ? followup
        : undefined;

    let nextQueue = workingState.eventQueue.filter(
      (ev) =>
        !(
          (ev.kind === 'revision_activation' || ev.kind === 'tail_transition') &&
          ev.payload.aircraftId === aircraftId
        ),
    );
    const stagedEvents: QueuedSimulationEvent[] = [];
    let nextAircraft: AircraftState;

    if (activeFollowup !== undefined) {
      seq += 1;
      const ev: QueuedSimulationEvent = {
        id: asEventId(
          `tail-trans:${aircraftId}:${String(aircraft.groundOccupancyUntilMinute)}`,
        ),
        kind: 'tail_transition',
        simMinute: aircraft.groundOccupancyUntilMinute,
        priority: EVENT_PRIORITY.STAGED_LIFECYCLE_AND_RETIREMENT,
        sequence: seq,
        payload: { aircraftId },
      };
      nextQueue = [...nextQueue, ev];
      stagedEvents.push(ev);
      nextAircraft = {
        ...aircraft,
        pendingTransition: {
          trigger: 'base_touchdown',
          queuedAtMinute: Number(atMinute),
          action: {
            kind: 'unassign_and_followup',
            ...activeFollowup,
          },
        },
      };
    } else {
      const cleanAc = { ...aircraft };
      Reflect.deleteProperty(cleanAc, 'pendingTransition');
      nextAircraft = cleanAc;
    }

    return {
      state: {
        ...workingState,
        fleet: {
          ...workingState.fleet,
          [aircraftId]: nextAircraft,
        },
        schedules: {
          ...workingState.schedules,
          [aircraftId]: {
            aircraftId,
            activeRevision: null,
            pendingRevisions: [],
            ...(keptArchived.length > 0 ? { archivedRevisions: keptArchived } : {}),
          },
        },
        eventQueue: nextQueue,
        eventSequenceCounter: seq,
      },
      ledgerEntries: [],
      stagedEvents,
      nextEventSequence: seq,
    };
  }

  if (opState === 'in_flight' && aircraft.inFlightOccurrenceId) {
    const airborneOcc = state.occurrences[aircraft.inFlightOccurrenceId];
    const cutFrom = airborneOcc ? Number(airborneOcc.arrivalMinute) : Number(atMinute);
    let workingState = voidUnflownAircraftOccurrencesFrom({
      state,
      aircraftId,
      fromMinute: cutFrom,
    }).state;
    if (airborneOcc) {
      workingState = clampPriorLegReservedDwellForTransition({
        state: workingState,
        aircraftId,
        turnaroundMinutes: aircraftType.turnaroundMinutes,
        targetOccurrenceId: airborneOcc.id,
      });
    }

    const landingAirportId = airborneOcc ? airborneOcc.destinationId : aircraft.currentAirportId;
    const ferryHops = resolveFerryHopPathToBase({
      state: workingState,
      aircraft,
      fromAirportId: landingAirportId,
      catalog,
      preferredStopChain,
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

    seq += 1;
    const clearRev: ScheduleRevision = {
      revisionId: asRevisionId(`rev:recall:${aircraftId}:${String(atMinute)}:${String(seq)}`),
      effectiveFromMinute: cutFrom,
      rotations: [],
    };

    const nextPt: PendingTailTransition = {
      trigger: 'ferry_after_touchdown',
      queuedAtMinute: Number(atMinute),
      action: {
        kind: 'ferry_recall_to_base',
        ...(ferryHops.length > 0 ? { ferryHopAirportIds: [...ferryHops] } : {}),
        ...(followup ? { followup } : {}),
      },
    };

    const cleanedQueue = workingState.eventQueue.filter(
      (ev) =>
        !(
          (ev.kind === 'revision_activation' || ev.kind === 'tail_transition') &&
          ev.payload.aircraftId === aircraftId
        ),
    );

    return {
      state: {
        ...workingState,
        fleet: {
          ...workingState.fleet,
          [aircraftId]: {
            ...aircraft,
            pendingTransition: nextPt,
          },
        },
        schedules: {
          ...workingState.schedules,
          [aircraftId]: {
            aircraftId,
            activeRevision: clearRev,
            pendingRevisions: [],
            ...(keptArchived.length > 0 ? { archivedRevisions: keptArchived } : {}),
          },
        },
        eventQueue: cleanedQueue,
        eventSequenceCounter: seq,
      },
      ledgerEntries: [],
      stagedEvents: [],
      nextEventSequence: seq,
    };
  }

  // `opState === 'turnaround_outstation'`
  const ferryHops = resolveFerryHopPathToBase({
    state,
    aircraft,
    fromAirportId: aircraft.currentAirportId,
    catalog,
    preferredStopChain,
  });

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

  seq += 1;
  const clearRev: ScheduleRevision = {
    revisionId: asRevisionId(`rev:recall:${aircraftId}:${String(atMinute)}:${String(seq)}`),
    effectiveFromMinute: Number(atMinute),
    rotations: [],
  };

  const nextPt: PendingTailTransition = {
    trigger: 'ferry_after_touchdown',
    queuedAtMinute: Number(atMinute),
    action: {
      kind: 'ferry_recall_to_base',
      ...(ferryHops.length > 0 ? { ferryHopAirportIds: [...ferryHops] } : {}),
      ...(followup ? { followup } : {}),
    },
  };

  const cleanedQueue = workingState.eventQueue.filter(
    (ev) =>
      !(
        (ev.kind === 'revision_activation' || ev.kind === 'tail_transition') &&
        ev.payload.aircraftId === aircraftId
      ),
  );

  workingState = {
    ...workingState,
    fleet: {
      ...workingState.fleet,
      [aircraftId]: {
        ...aircraft,
        pendingTransition: nextPt,
      },
    },
    schedules: {
      ...workingState.schedules,
      [aircraftId]: {
        aircraftId,
        activeRevision: clearRev,
        pendingRevisions: [],
        ...(keptArchived.length > 0 ? { archivedRevisions: keptArchived } : {}),
      },
    },
    eventQueue: cleanedQueue,
    eventSequenceCounter: seq,
  };

  const earliestFerryDep = Math.max(Number(atMinute), Number(aircraft.groundOccupancyUntilMinute));
  const ferryRes = dispatchPositioningFerryToBase({
    state: workingState,
    aircraftId,
    earliestDepartureMinute: earliestFerryDep,
    catalog,
    preferredHops: ferryHops,
    nextEventSequence: seq,
  });

  return {
    state: ferryRes.state,
    ledgerEntries: [],
    stagedEvents: ferryRes.departureEvents,
    nextEventSequence: ferryRes.nextEventSequence,
  };
}

export function applyRecallAircraftToBase(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
  readonly aircraftId: AircraftId;
  readonly followup?: PendingTailTransitionFollowup | undefined;
  readonly nextBoundaryMinute: SimMinute;
  readonly catalog: CatalogIndex;
  readonly nextEventSequence: number;
}): ValidationResult<{
  readonly state: WorldState;
  readonly ledgerEntries: readonly SimulationLedgerEntry[];
  readonly stagedEvents: readonly QueuedSimulationEvent[];
  readonly nextEventSequence: number;
}> {
  const { state, airlineId, aircraftId, followup, nextBoundaryMinute, catalog, nextEventSequence } =
    params;

  const aircraft = state.fleet[aircraftId];
  if (!aircraft) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Unknown aircraft "${aircraftId}"`,
        details: { reason: 'UNKNOWN_AIRCRAFT', aircraftId },
      },
    };
  }
  if (aircraft.ownerAirlineId !== airlineId) {
    return {
      ok: false,
      error: {
        code: 'FORBIDDEN',
        message: `Aircraft "${aircraftId}" is not owned by airline "${airlineId}"`,
      },
    };
  }
  if (aircraft.lifecycle !== 'active' || aircraft.retirementEffectiveMinute !== null) {
    return {
      ok: false,
      error: {
        code: 'AIRCRAFT_BUSY',
        message: `Aircraft "${aircraftId}" cannot be recalled in lifecycle "${aircraft.lifecycle}"`,
        details: { reason: 'AIRCRAFT_NOT_ACTIVE', aircraftId, lifecycle: aircraft.lifecycle },
        params: { aircraftId },
      },
    };
  }

  const aircraftType = catalog.aircraftTypes.get(aircraft.typeId);
  if (!aircraftType) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Unknown aircraft type "${aircraft.typeId}"`,
      },
    };
  }

  const validatedFollowup = validatePendingTailFollowupUpfront({
    state,
    aircraft,
    aircraftType,
    followup,
    catalog,
  });
  if (!validatedFollowup.ok) {
    return validatedFollowup;
  }

  const res = triggerAircraftRecallOrUnassignToBase({
    state,
    aircraftId,
    atMinute: nextBoundaryMinute,
    catalog,
    followup: validatedFollowup.value,
    nextEventSequence,
  });

  return {
    ok: true,
    value: res,
  };
}

export function applySetAirlinePolicy(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
  readonly policy: AirlinePolicyState;
  readonly nextBoundaryMinute: SimMinute;
}): ValidationResult<{ readonly state: WorldState }> {
  const { state, airlineId, policy, nextBoundaryMinute } = params;
  const airline = state.airlines[airlineId];
  if (!airline) {
    return {
      ok: false,
      error: {
        code: 'FORBIDDEN',
        message: `Unknown acting airline "${airlineId}"`,
      },
    };
  }

  if (resolveCarrierPositioningMode(state.settings) !== 'v1') {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: 'SetAirlinePolicy is only supported when carrierPositioningMode is "v1"',
        details: { reason: 'CARRIER_POSITIONING_LEGACY_MODE' },
      },
    };
  }

  const parsed = AirlinePolicyStateSchema.safeParse(policy);
  if (!parsed.success) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Invalid airline policy payload: ${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
        details: { reason: 'INVALID_AIRLINE_POLICY' },
      },
    };
  }

  const normalized = parsed.data;
  const current = getEffectiveAirlinePolicy(airline);
  const unchanged =
    current.salaryTier === normalized.salaryTier &&
    current.economyLuggagePolicy === normalized.economyLuggagePolicy &&
    current.economyMealPolicy === normalized.economyMealPolicy &&
    current.premiumCabinServiceStandard === normalized.premiumCabinServiceStandard;

  if (unchanged) {
    return { ok: true, value: { state } };
  }

  const nowNum = Number(nextBoundaryMinute);
  if (airline.lastPolicyChangeMinute !== undefined) {
    const elapsed = nowNum - Number(airline.lastPolicyChangeMinute);
    if (elapsed < AIRLINE_POLICY_COOLDOWN_MINUTES) {
      const availableAtMinute =
        Number(airline.lastPolicyChangeMinute) + AIRLINE_POLICY_COOLDOWN_MINUTES;
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: `Airline policy cooldown active for "${airlineId}": ${String(availableAtMinute - nowNum)} minutes remaining before minute ${String(availableAtMinute)}`,
          details: {
            reason: 'AIRLINE_POLICY_COOLDOWN_ACTIVE',
            airlineId,
            lastPolicyChangeMinute: Number(airline.lastPolicyChangeMinute),
            availableAtMinute,
            cooldownRemainingMinutes: availableAtMinute - nowNum,
          },
          params: {
            availableAtMinute,
            cooldownRemainingMinutes: availableAtMinute - nowNum,
          },
        },
      };
    }
  }

  return {
    ok: true,
    value: {
      state: {
        ...state,
        airlines: {
          ...state.airlines,
          [airlineId]: {
            ...airline,
            policy: { ...normalized },
            lastPolicyChangeMinute: nextBoundaryMinute,
          },
        },
      },
    },
  };
}

export function applyCancelPendingTailTransition(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
  readonly aircraftId: AircraftId;
}): ValidationResult<{ readonly state: WorldState }> {
  const { state, airlineId, aircraftId } = params;
  const aircraft = state.fleet[aircraftId];
  if (!aircraft) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Unknown aircraft "${aircraftId}"`,
        details: { reason: 'UNKNOWN_AIRCRAFT', aircraftId },
      },
    };
  }
  if (aircraft.ownerAirlineId !== airlineId) {
    return {
      ok: false,
      error: {
        code: 'FORBIDDEN',
        message: `Aircraft "${aircraftId}" is not owned by airline "${airlineId}"`,
      },
    };
  }
  if (aircraft.lifecycle !== 'active') {
    return {
      ok: false,
      error: {
        code: 'AIRCRAFT_BUSY',
        message: `Aircraft "${aircraftId}" is not active`,
        details: { reason: 'AIRCRAFT_NOT_ACTIVE', aircraftId },
        params: { aircraftId },
      },
    };
  }

  const pt = aircraft.pendingTransition;
  if (!pt) {
    return { ok: true, value: { state } };
  }

  if (pt.trigger === 'ferry_after_touchdown') {
    const activeRev = state.schedules[aircraftId]?.activeRevision;
    const hasCommercialSchedule = Boolean(activeRev && activeRev.rotations.length > 0);
    const airborneOcc =
      aircraft.inFlightOccurrenceId !== undefined && aircraft.inFlightOccurrenceId !== null
        ? state.occurrences[aircraft.inFlightOccurrenceId]
        : undefined;
    const willBeAtOutstation = airborneOcc
      ? airborneOcc.destinationId !== aircraft.maintenanceBaseId
      : aircraft.currentAirportId !== aircraft.maintenanceBaseId;
    if (!hasCommercialSchedule && willBeAtOutstation) {
      return {
        ok: false,
        error: {
          code: 'SCHEDULE_TRANSITION',
          message: `Cannot cancel mandatory positioning ferry recovery on "${aircraftId}" without an active schedule returning to base "${aircraft.maintenanceBaseId}"`,
          details: {
            reason: 'MANDATORY_FERRY_CANNOT_CANCEL',
            aircraftId,
            maintenanceBaseId: aircraft.maintenanceBaseId,
          },
        },
      };
    }
  }

  const cleanAircraft = { ...aircraft };
  Reflect.deleteProperty(cleanAircraft, 'pendingTransition');
  const cleanedQueue = state.eventQueue.filter(
    (ev) => !(ev.kind === 'tail_transition' && ev.payload.aircraftId === aircraftId),
  );

  return {
    ok: true,
    value: {
      state: {
        ...state,
        fleet: {
          ...state.fleet,
          [aircraftId]: cleanAircraft,
        },
        eventQueue: cleanedQueue,
      },
    },
  };
}

export function applyDeleteFlightLine(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
  readonly flightLineId: FlightLineId;
  readonly catalog?: CatalogIndex;
  readonly nextBoundaryMinute?: SimMinute;
  readonly nextEventSequence?: number;
}): ValidationResult<{
  readonly state: WorldState;
  readonly ledgerEntries?: readonly SimulationLedgerEntry[];
  readonly touchedAircraftIds?: readonly AircraftId[];
  readonly stagedEvents?: readonly QueuedSimulationEvent[];
  readonly nextEventSequence?: number;
}> {
  const { state, airlineId, flightLineId, catalog } = params;
  const airline = state.airlines[airlineId];
  if (!airline) {
    return {
      ok: false,
      error: {
        code: 'FORBIDDEN',
        message: `Unknown acting airline "${airlineId}"`,
      },
    };
  }

  const existing = airline.flightLines;
  const deletedLine = existing ? existing[flightLineId] : undefined;
  if (!existing || !deletedLine) {
    return {
      ok: false,
      error: {
        code: 'NOT_FOUND',
        message: `Flight Line "${flightLineId}" not found for airline "${airlineId}"`,
        details: { reason: 'FLIGHT_LINE_NOT_FOUND', flightLineId },
      },
    };
  }

  const remainingKeys = Object.keys(existing)
    .filter((key) => key !== flightLineId)
    .sort(compareCodepoint);

  const nextAirline = (() => {
    if (remainingKeys.length === 0) {
      const rest = { ...airline };
      delete (rest as { flightLines?: unknown }).flightLines;
      return rest;
    }
    const nextFlightLines: Record<string, FlightLineState> = {};
    for (const key of remainingKeys) {
      const entry = existing[key];
      if (entry) {
        nextFlightLines[key] = entry;
      }
    }
    return {
      ...airline,
      flightLines: nextFlightLines,
    };
  })();

  let workingState: WorldState = {
    ...state,
    airlines: {
      ...state.airlines,
      [airlineId]: nextAirline,
    },
  };

  const touchedAircraftIds: AircraftId[] = [];
  const stagedEvents: QueuedSimulationEvent[] = [];
  const ledgerEntries: SimulationLedgerEntry[] = [];
  let seq = params.nextEventSequence ?? workingState.eventSequenceCounter ?? 0;

  if (catalog && resolveWorldClockMode(workingState.settings) === 'realtime') {
    const atMinute = params.nextBoundaryMinute ?? workingState.clock.simMinute;
    const parseRotFlightLineId = (rotationId: string): string | null => {
      const match = /^ROT_(.+)_D[1-7](?:_R[1-9]\d*)?$/.exec(rotationId);
      return match?.[1] ?? null;
    };
    const rotationMatchesLineServices = (
      rot: { readonly legs: readonly { readonly serviceId: string }[] },
      line: FlightLineState,
    ): boolean => {
      if (rot.legs.length === 0 || line.legServiceIds.length === 0) return false;
      const expected = line.legServiceIds;
      if (rot.legs.length === expected.length) {
        return rot.legs.every((leg, idx) => leg.serviceId === expected[idx]);
      }
      if (expected.length % rot.legs.length === 0) {
        for (let start = 0; start < expected.length; start += rot.legs.length) {
          let runMatch = true;
          for (let i = 0; i < rot.legs.length; i += 1) {
            if (rot.legs[i]?.serviceId !== expected[start + i]) {
              runMatch = false;
              break;
            }
          }
          if (runMatch) return true;
        }
      }
      return false;
    };

    const remainingSameSpecLines = remainingKeys
      .map((k) => existing[k])
      .filter(
        (rem): rem is FlightLineState =>
          rem !== undefined &&
          rem.aircraftTypeId === deletedLine.aircraftTypeId &&
          rem.baseId === deletedLine.baseId,
      );

    const uniqueDeletedServices = new Set<string>(deletedLine.legServiceIds);
    for (const remKey of remainingKeys) {
      const remFl = existing[remKey];
      if (!remFl) continue;
      for (const sId of remFl.legServiceIds) {
        uniqueDeletedServices.delete(sId);
      }
    }

    const rotationBelongsToDeletedLine = (rot: RotationTemplate): boolean => {
      const parsedFlId = parseRotFlightLineId(String(rot.rotationId));
      if (parsedFlId !== null) {
        return parsedFlId === String(flightLineId);
      }
      if (rot.legs.some((leg) => uniqueDeletedServices.has(leg.serviceId))) {
        return true;
      }
      return (
        rotationMatchesLineServices(rot, deletedLine) &&
        !remainingSameSpecLines.some((rem) => rotationMatchesLineServices(rot, rem))
      );
    };

    const extractExistingFollowup = (
      pt: PendingTailTransition | undefined,
    ): PendingTailTransitionFollowup | undefined => {
      if (!pt) return undefined;
      if (pt.action.kind === 'reconfigure_cabin') {
        return { cabinConfig: pt.action.cabinConfig };
      }
      if (pt.action.kind === 'unassign_and_followup') {
        const hasAny =
          pt.action.cabinConfig !== undefined ||
          pt.action.rebaseToAirportId !== undefined ||
          pt.action.sellAircraft === true;
        return hasAny
          ? {
              ...(pt.action.cabinConfig !== undefined ? { cabinConfig: pt.action.cabinConfig } : {}),
              ...(pt.action.rebaseToAirportId !== undefined
                ? { rebaseToAirportId: pt.action.rebaseToAirportId }
                : {}),
              ...(pt.action.sellAircraft === true ? { sellAircraft: true } : {}),
            }
          : undefined;
      }
      if (pt.action.kind === 'ferry_recall_to_base') {
        return pt.action.followup;
      }
      return undefined;
    };

    const sortedAcIds = Object.keys(workingState.fleet).sort(compareCodepoint);
    for (const rawAcId of sortedAcIds) {
      const ac = workingState.fleet[rawAcId];
      if (!ac || ac.ownerAirlineId !== airlineId || ac.lifecycle !== 'active') {
        continue;
      }

      const pendingAction = ac.pendingTransition?.action;
      if (
        pendingAction?.kind === 'set_schedule' &&
        pendingAction.flightLineId !== flightLineId &&
        pendingAction.rotations.length > 0 &&
        !pendingAction.rotations.some(rotationBelongsToDeletedLine)
      ) {
        // An earlier SetAircraftSchedule in this batch (or user action) already staged a clean replacement schedule.
        continue;
      }

      const pendingKeptRotations =
        pendingAction?.kind === 'set_schedule' && pendingAction.flightLineId !== flightLineId
          ? pendingAction.rotations.filter((rot) => !rotationBelongsToDeletedLine(rot))
          : [];
      const pendingTargetsDeletedLine =
        pendingAction?.kind === 'set_schedule' &&
        (pendingAction.flightLineId === flightLineId ||
          pendingKeptRotations.length < pendingAction.rotations.length);

      const sched = workingState.schedules[ac.id];
      const activeRotations = sched?.activeRevision?.rotations ?? [];
      const specCompatible =
        ac.typeId === deletedLine.aircraftTypeId && ac.maintenanceBaseId === deletedLine.baseId;
      const keptActiveRotations = activeRotations.filter(
        (rot) =>
          !(
            parseRotFlightLineId(String(rot.rotationId)) === String(flightLineId) ||
            (specCompatible && rotationBelongsToDeletedLine(rot))
          ),
      );
      const removedAnyActive = keptActiveRotations.length < activeRotations.length;
      const allActiveRemoved = activeRotations.length > 0 && keptActiveRotations.length === 0;

      const inFlightOcc =
        ac.inFlightOccurrenceId !== undefined && ac.inFlightOccurrenceId !== null
          ? workingState.occurrences[ac.inFlightOccurrenceId]
          : undefined;
      const orphanAirborneMatchesDeleted =
        activeRotations.length === 0 &&
        specCompatible &&
        Boolean(inFlightOcc && !inFlightOcc.isFerry && uniqueDeletedServices.has(inFlightOcc.serviceId));

      if (allActiveRemoved || orphanAirborneMatchesDeleted) {
        if (pendingTargetsDeletedLine && pendingKeptRotations.length > 0) {
          seq += 1;
          const stripPendingRes = applySetAircraftSchedule({
            state: workingState,
            airlineId,
            aircraftRef: { aircraftId: ac.id },
            revision: {
              revisionId: asRevisionId(`rev:delfl:${ac.id}:${String(atMinute)}:${String(seq)}`),
              effectiveFromMinute: Number(atMinute),
              rotations: pendingKeptRotations,
            },
            nextBoundaryMinute: atMinute,
            catalog,
            batchRefs: new Map(),
            nextEventSequence: seq,
          });
          if (!stripPendingRes.ok) {
            return stripPendingRes;
          }
          workingState = stripPendingRes.value.state;
          if (stripPendingRes.value.event) {
            stagedEvents.push(stripPendingRes.value.event);
          }
          touchedAircraftIds.push(ac.id);
        } else {
          const preservedFollowup = extractExistingFollowup(ac.pendingTransition);
          const recallRes = triggerAircraftRecallOrUnassignToBase({
            state: workingState,
            aircraftId: ac.id,
            atMinute,
            catalog,
            preferredStopChain: deletedLine.stopAirportIds,
            followup: preservedFollowup,
            nextEventSequence: seq,
          });
          workingState = recallRes.state;
          seq = recallRes.nextEventSequence;
          ledgerEntries.push(...recallRes.ledgerEntries);
          stagedEvents.push(...recallRes.stagedEvents);
          touchedAircraftIds.push(ac.id);
        }
      } else if (removedAnyActive) {
        seq += 1;
        const stripRes = applySetAircraftSchedule({
          state: workingState,
          airlineId,
          aircraftRef: { aircraftId: ac.id },
          revision: {
            revisionId: asRevisionId(`rev:delfl:${ac.id}:${String(atMinute)}:${String(seq)}`),
            effectiveFromMinute: Number(atMinute),
            rotations: keptActiveRotations,
          },
          nextBoundaryMinute: atMinute,
          catalog,
          batchRefs: new Map(),
          nextEventSequence: seq,
        });
        if (!stripRes.ok) {
          return stripRes;
        }
        workingState = stripRes.value.state;
        if (stripRes.value.event) {
          stagedEvents.push(stripRes.value.event);
        }
        touchedAircraftIds.push(ac.id);
      } else if (pendingTargetsDeletedLine) {
        if (pendingKeptRotations.length > 0) {
          seq += 1;
          const stripPendingRes = applySetAircraftSchedule({
            state: workingState,
            airlineId,
            aircraftRef: { aircraftId: ac.id },
            revision: {
              revisionId: asRevisionId(`rev:delfl:${ac.id}:${String(atMinute)}:${String(seq)}`),
              effectiveFromMinute: Number(atMinute),
              rotations: pendingKeptRotations,
            },
            nextBoundaryMinute: atMinute,
            catalog,
            batchRefs: new Map(),
            nextEventSequence: seq,
          });
          if (!stripPendingRes.ok) {
            return stripPendingRes;
          }
          workingState = stripPendingRes.value.state;
          if (stripPendingRes.value.event) {
            stagedEvents.push(stripPendingRes.value.event);
          }
          touchedAircraftIds.push(ac.id);
        } else {
          const cancelRes = applyCancelPendingTailTransition({
            state: workingState,
            airlineId,
            aircraftId: ac.id,
          });
          if (cancelRes.ok) {
            workingState = cancelRes.value.state;
            touchedAircraftIds.push(ac.id);
          }
        }
      }
    }
  }

  return {
    ok: true,
    value: {
      state: workingState,
      ...(ledgerEntries.length > 0 ? { ledgerEntries } : {}),
      ...(touchedAircraftIds.length > 0 ? { touchedAircraftIds } : {}),
      ...(stagedEvents.length > 0 ? { stagedEvents } : {}),
      nextEventSequence: seq,
    },
  };
}

export interface BatchExecutionFailure {
  readonly ok: false;
  readonly error: DomainValidationError;
  readonly failedCommandId?: CommandId;
}

export type BatchExecutionResult = BatchExecutionSuccess | BatchExecutionFailure;

/**
 * Validates and applies an atomic CommandBatch at nextBoundaryMinute:
 * - Resolves batch-local { batchRef } only after BuyAircraft succeeds
 * - Validates full circular schedules, staggered transitions, base maintenance, retirement base return,
 *   effective-dated service discontinuations (including intermediate revisions & dependent through-services),
 *   through-service same-aircraft contiguous matching, and global rolling 60/15-minute slots
 * - Leaves input WorldState, cash, fleet, schedule, and RNG completely unchanged on any failure.
 */
export function applyCommandBatch(params: {
  readonly state: WorldState;
  readonly batch: CommandBatch;
  readonly catalog: CatalogIndex;
  readonly nextBoundaryMinute: SimMinute;
  readonly materializeOccurrences?: boolean;
}): BatchExecutionResult {
  const { state, batch, catalog, nextBoundaryMinute } = params;
  const shouldMaterialize = params.materializeOccurrences ?? true;

  if (batch.commands.length === 0) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `CommandBatch "${batch.id}" must contain at least one command`,
      },
    };
  }

  if (state.status !== 'READY' && state.status !== 'RUNNING') {
    return {
      ok: false,
      error: {
        code: 'WORLD_BUSY',
        message: `World "${state.worldId}" cannot accept command batches in status "${state.status}"`,
        params: { worldId: state.worldId },
      },
    };
  }

  let workingState = state;
  const batchRefs = new Map<string, AircraftId>();
  const seenCommandIds = new Set<string>();
  const ledgerEntries: SimulationLedgerEntry[] = [];
  const resolvedCommands: CommandEnvelope[] = [];
  const stagedEvents: QueuedSimulationEvent[] = [];
  const retirementEvents: AircraftRetirementEvent[] = [];
  const touchedAircraftIds = new Set<AircraftId>();
  const upsertedThroughServiceIds = new Set<ThroughServiceId>();
  let hasServiceCancellation = false;

  let nextEventSeq = workingState.eventQueue.reduce(
    (max, ev) => (ev.sequence > max ? ev.sequence : max),
    Math.max(workingState.clock.sequence, workingState.eventSequenceCounter ?? 0),
  );

  for (const envelope of batch.commands) {
    if (seenCommandIds.has(envelope.id)) {
      return {
        ok: false,
        failedCommandId: envelope.id,
        error: {
          code: 'INVALID_INPUT',
          message: `Duplicate command id "${envelope.id}" inside batch "${batch.id}"`,
        },
      };
    }
    seenCommandIds.add(envelope.id);

    if (envelope.worldId !== workingState.worldId) {
      return {
        ok: false,
        failedCommandId: envelope.id,
        error: {
          code: 'INVALID_INPUT',
          message: `Command "${envelope.id}" targets world "${envelope.worldId}", expected "${workingState.worldId}"`,
        },
      };
    }

    if (envelope.expectedVersion !== workingState.currentVersion) {
      return {
        ok: false,
        failedCommandId: envelope.id,
        error: {
          code: 'STALE_VERSION',
          message: `Command "${envelope.id}" expected version ${String(envelope.expectedVersion)}, current is ${String(workingState.currentVersion)}`,
          params: {
            expectedVersion: envelope.expectedVersion,
            currentVersion: workingState.currentVersion,
          },
        },
      };
    }

    const actingAirline = workingState.airlines[envelope.airlineId];
    if (!actingAirline) {
      return {
        ok: false,
        failedCommandId: envelope.id,
        error: {
          code: 'FORBIDDEN',
          message: `Unknown acting airline "${envelope.airlineId}"`,
        },
      };
    }

    const cmd = envelope.command;
    let resolvedCmd: Command = cmd;

    switch (cmd.kind) {
      case 'BuyAircraft': {
        const res = applyBuyAircraft({
          state: workingState,
          airlineId: envelope.airlineId,
          ref: cmd.ref,
          typeId: cmd.typeId,
          baseId: cmd.baseId,
          nextBoundaryMinute,
          catalog,
          batchRefs,
        });
        if (!res.ok) {
          return { ok: false, error: res.error, failedCommandId: envelope.id };
        }
        workingState = res.value.state;
        ledgerEntries.push(...res.value.ledgerEntries);
        touchedAircraftIds.add(res.value.aircraftId);
        break;
      }

      case 'SellAircraft': {
        const res = applySellAircraft({
          state: workingState,
          airlineId: envelope.airlineId,
          aircraftId: cmd.aircraftId,
          nextBoundaryMinute,
          catalog,
          nextEventSequence: nextEventSeq,
        });
        if (!res.ok) {
          return { ok: false, error: res.error, failedCommandId: envelope.id };
        }
        workingState = res.value.state;
        ledgerEntries.push(...res.value.ledgerEntries);
        if (res.value.stagedEvent) {
          nextEventSeq = Math.max(nextEventSeq, res.value.stagedEvent.sequence);
          stagedEvents.push(res.value.stagedEvent);
        }
        touchedAircraftIds.add(cmd.aircraftId);
        break;
      }

      case 'RetireAircraft': {
        nextEventSeq += 1;
        const res = applyRetireAircraft({
          state: workingState,
          airlineId: envelope.airlineId,
          aircraftId: cmd.aircraftId,
          effectiveFromMinute: cmd.effectiveFromMinute,
          nextBoundaryMinute,
          catalog,
          nextEventSequence: nextEventSeq,
        });
        if (!res.ok) {
          return { ok: false, error: res.error, failedCommandId: envelope.id };
        }
        workingState = res.value.state;
        stagedEvents.push(res.value.queuedEvent);
        retirementEvents.push(res.value.retirementEvent);
        touchedAircraftIds.add(cmd.aircraftId);
        break;
      }

      case 'ReconfigureAircraftCabin': {
        const res = applyReconfigureAircraftCabin({
          state: workingState,
          airlineId: envelope.airlineId,
          aircraftRef: cmd.aircraft,
          cabinConfig: cmd.cabinConfig,
          commandId: envelope.id,
          nextBoundaryMinute,
          catalog,
          batchRefs,
          nextEventSequence: nextEventSeq,
        });
        if (!res.ok) {
          return { ok: false, error: res.error, failedCommandId: envelope.id };
        }
        workingState = res.value.state;
        ledgerEntries.push(...res.value.ledgerEntries);
        if (res.value.stagedEvent) {
          nextEventSeq = Math.max(nextEventSeq, res.value.stagedEvent.sequence);
          stagedEvents.push(res.value.stagedEvent);
        }
        touchedAircraftIds.add(res.value.resolvedAircraftId);
        resolvedCmd = {
          kind: 'ReconfigureAircraftCabin',
          aircraft: { aircraftId: res.value.resolvedAircraftId },
          cabinConfig: res.value.normalizedCabinConfig,
        };
        break;
      }

      case 'UpsertService': {
        const prevCap = workingState.services[cmd.serviceId]?.maxBoardedPassengers;
        const res = applyUpsertService({
          state: workingState,
          airlineId: envelope.airlineId,
          serviceId: cmd.serviceId,
          originId: cmd.originId,
          destinationId: cmd.destinationId,
          fareCents: cmd.fareCents,
          cabinFaresCents: cmd.cabinFaresCents,
          maxBoardedPassengers: cmd.maxBoardedPassengers,
          nextBoundaryMinute,
          catalog,
        });
        if (!res.ok) {
          return { ok: false, error: res.error, failedCommandId: envelope.id };
        }
        workingState = res.value;
        const nextCap = workingState.services[cmd.serviceId]?.maxBoardedPassengers;
        if (prevCap !== nextCap) {
          for (const sched of Object.values(workingState.schedules)) {
            const ac = workingState.fleet[sched.aircraftId];
            if (!ac || ac.lifecycle === 'sold') continue;
            const revs = getOrderedAircraftRevisions(sched);
            if (
              revs.some((rev) =>
                rev.rotations.some((rot) => rot.legs.some((leg) => leg.serviceId === cmd.serviceId)),
              )
            ) {
              touchedAircraftIds.add(sched.aircraftId);
            }
          }
          // In real-time mode, clamp already-materialized open future occurrences (`Math.max(reservedSeats, targetCap)`).
          if (resolveWorldClockMode(workingState.settings) === 'realtime') {
            const settledSet = new Set<string>(workingState.settledIds);
            let occsChanged = false;
            const updatedOccs: Record<string, ScheduledLegState> = { ...workingState.occurrences };
            for (const [occId, occ] of Object.entries(workingState.occurrences)) {
              if (
                occ.serviceId !== cmd.serviceId ||
                Number(occ.departureMinute) < Number(nextBoundaryMinute) ||
                settledSet.has(`leg-settle:${occId}`)
              ) {
                continue;
              }
              const ac = workingState.fleet[occ.aircraftId];
              if (!ac || ac.inFlightOccurrenceId === occId) continue;
              const acType = catalog.aircraftTypes.get(ac.typeId);
              if (!acType) continue;
              const targetCap = resolveEffectiveLegSeatCapacity(acType, ac.cabinConfig, nextCap);
              const clampedCap = Math.max(occ.reservedSeats, targetCap);
              if (clampedCap !== occ.capacity) {
                updatedOccs[occId] = { ...occ, capacity: clampedCap };
                occsChanged = true;
              }
            }
            if (occsChanged) {
              workingState = {
                ...workingState,
                occurrences: updatedOccs,
              };
            }
          }
        }
        break;
      }

      case 'UpsertThroughService': {
        const res = applyUpsertThroughService({
          state: workingState,
          airlineId: envelope.airlineId,
          throughServiceId: cmd.throughServiceId,
          legServiceIds: cmd.legServiceIds,
          fareCents: cmd.fareCents,
          cabinFaresCents: cmd.cabinFaresCents,
          nextBoundaryMinute,
          catalog,
        });
        if (!res.ok) {
          return { ok: false, error: res.error, failedCommandId: envelope.id };
        }
        workingState = res.value;
        upsertedThroughServiceIds.add(cmd.throughServiceId);
        break;
      }

      case 'SetAircraftSchedule': {
        nextEventSeq += 1;
        const res = applySetAircraftSchedule({
          state: workingState,
          airlineId: envelope.airlineId,
          aircraftRef: cmd.aircraft,
          revision: cmd.revision,
          nextBoundaryMinute,
          catalog,
          batchRefs,
          nextEventSequence: nextEventSeq,
        });
        if (!res.ok) {
          return { ok: false, error: res.error, failedCommandId: envelope.id };
        }
        workingState = res.value.state;
        if (res.value.event) {
          stagedEvents.push(res.value.event);
        }
        touchedAircraftIds.add(res.value.resolvedAircraftId);
        resolvedCmd = {
          kind: 'SetAircraftSchedule',
          aircraft: { aircraftId: res.value.resolvedAircraftId },
          revision: res.value.resolvedRevision,
        };
        break;
      }

      case 'CancelService': {
        hasServiceCancellation = true;
        nextEventSeq += 1;
        const res = applyCancelService({
          state: workingState,
          airlineId: envelope.airlineId,
          serviceId: cmd.serviceId,
          effectiveFromMinute: cmd.effectiveFromMinute,
          nextBoundaryMinute,
          nextEventSequence: nextEventSeq,
        });
        if (!res.ok) {
          return { ok: false, error: res.error, failedCommandId: envelope.id };
        }
        workingState = res.value.state;
        if (res.value.event) {
          stagedEvents.push(res.value.event);
        }
        break;
      }

      case 'CancelThroughService': {
        hasServiceCancellation = true;
        nextEventSeq += 1;
        const res = applyCancelThroughService({
          state: workingState,
          airlineId: envelope.airlineId,
          throughServiceId: cmd.throughServiceId,
          effectiveFromMinute: cmd.effectiveFromMinute,
          nextBoundaryMinute,
          nextEventSequence: nextEventSeq,
        });
        if (!res.ok) {
          return { ok: false, error: res.error, failedCommandId: envelope.id };
        }
        workingState = res.value.state;
        if (res.value.event) {
          stagedEvents.push(res.value.event);
        }
        break;
      }

      case 'SetPartnerLimit': {
        const res = applySetPartnerLimit({
          state: workingState,
          actingAirlineIsHuman: actingAirline.isHuman,
          maxPartnersPerAirline: cmd.maxPartnersPerAirline,
          nextBoundaryMinute,
        });
        if (!res.ok) {
          return {
            ok: false,
            failedCommandId: envelope.id,
            error: res.error,
          };
        }
        workingState = res.value;
        break;
      }

      case 'OfferPartnership': {
        const res = applyOfferPartnership({
          state: workingState,
          airlineId: envelope.airlineId,
          partnerAirlineId: cmd.partnerAirlineId,
          nextBoundaryMinute,
        });
        if (!res.ok) {
          return {
            ok: false,
            failedCommandId: envelope.id,
            error: res.error,
          };
        }
        workingState = res.value.state;
        break;
      }

      case 'AcceptPartnership': {
        const res = applyAcceptPartnership({
          state: workingState,
          airlineId: envelope.airlineId,
          offerId: cmd.offerId,
          nextBoundaryMinute,
        });
        if (!res.ok) {
          return {
            ok: false,
            failedCommandId: envelope.id,
            error: res.error,
          };
        }
        workingState = res.value.state;
        break;
      }

      case 'EndPartnership': {
        const res = applyEndPartnership({
          state: workingState,
          airlineId: envelope.airlineId,
          partnerAirlineId: cmd.partnerAirlineId,
          nextBoundaryMinute,
        });
        if (!res.ok) {
          return {
            ok: false,
            failedCommandId: envelope.id,
            error: res.error,
          };
        }
        workingState = res.value.state;
        break;
      }

      case 'EstablishBase': {
        const res = applyEstablishBase({
          state: workingState,
          airlineId: envelope.airlineId,
          airportId: cmd.airportId,
          commandId: envelope.id,
          catalog,
        });
        if (!res.ok) {
          return {
            ok: false,
            failedCommandId: envelope.id,
            error: res.error,
          };
        }
        workingState = res.value.state;
        ledgerEntries.push(...res.value.ledgerEntries);
        break;
      }

      case 'CloseBase': {
        const res = applyCloseBase({
          state: workingState,
          airlineId: envelope.airlineId,
          airportId: cmd.airportId,
          catalog,
        });
        if (!res.ok) {
          return {
            ok: false,
            failedCommandId: envelope.id,
            error: res.error,
          };
        }
        workingState = res.value.state;
        break;
      }

      case 'RebaseAircraft': {
        const res = applyRebaseAircraft({
          state: workingState,
          airlineId: envelope.airlineId,
          aircraftId: cmd.aircraftId,
          newBaseId: cmd.newBaseId,
          nextBoundaryMinute,
          catalog,
          nextEventSequence: nextEventSeq,
        });
        if (!res.ok) {
          return {
            ok: false,
            failedCommandId: envelope.id,
            error: res.error,
          };
        }
        workingState = res.value.state;
        if (res.value.stagedEvent) {
          nextEventSeq = Math.max(nextEventSeq, res.value.stagedEvent.sequence);
          stagedEvents.push(res.value.stagedEvent);
        }
        touchedAircraftIds.add(cmd.aircraftId);
        break;
      }

      case 'UpsertFlightLine': {
        const res = applyUpsertFlightLine({
          state: workingState,
          airlineId: envelope.airlineId,
          flightLine: cmd.flightLine,
          catalog,
        });
        if (!res.ok) {
          return {
            ok: false,
            failedCommandId: envelope.id,
            error: res.error,
          };
        }
        workingState = res.value.state;
        break;
      }

      case 'DeleteFlightLine': {
        const res = applyDeleteFlightLine({
          state: workingState,
          airlineId: envelope.airlineId,
          flightLineId: cmd.flightLineId,
          catalog,
          nextBoundaryMinute,
          nextEventSequence: nextEventSeq,
        });
        if (!res.ok) {
          return {
            ok: false,
            failedCommandId: envelope.id,
            error: res.error,
          };
        }
        workingState = res.value.state;
        if (res.value.ledgerEntries) {
          ledgerEntries.push(...res.value.ledgerEntries);
        }
        if (res.value.nextEventSequence !== undefined && res.value.nextEventSequence > nextEventSeq) {
          nextEventSeq = res.value.nextEventSequence;
        }
        if (res.value.stagedEvents) {
          stagedEvents.push(...res.value.stagedEvents);
        }
        if (res.value.touchedAircraftIds) {
          for (const acId of res.value.touchedAircraftIds) {
            touchedAircraftIds.add(acId);
          }
        }
        break;
      }

      case 'CancelPendingTailTransition': {
        const res = applyCancelPendingTailTransition({
          state: workingState,
          airlineId: envelope.airlineId,
          aircraftId: cmd.aircraftId,
        });
        if (!res.ok) {
          return {
            ok: false,
            failedCommandId: envelope.id,
            error: res.error,
          };
        }
        workingState = res.value.state;
        touchedAircraftIds.add(cmd.aircraftId);
        break;
      }

      case 'RecallAircraftToBase': {
        const res = applyRecallAircraftToBase({
          state: workingState,
          airlineId: envelope.airlineId,
          aircraftId: cmd.aircraftId,
          followup: cmd.followup,
          nextBoundaryMinute,
          catalog,
          nextEventSequence: nextEventSeq,
        });
        if (!res.ok) {
          return {
            ok: false,
            failedCommandId: envelope.id,
            error: res.error,
          };
        }
        workingState = res.value.state;
        nextEventSeq = Math.max(nextEventSeq, res.value.nextEventSequence);
        ledgerEntries.push(...res.value.ledgerEntries);
        stagedEvents.push(...res.value.stagedEvents);
        touchedAircraftIds.add(cmd.aircraftId);
        break;
      }

      case 'SetAirlinePolicy': {
        const res = applySetAirlinePolicy({
          state: workingState,
          airlineId: envelope.airlineId,
          policy: cmd.policy,
          nextBoundaryMinute,
        });
        if (!res.ok) {
          return {
            ok: false,
            failedCommandId: envelope.id,
            error: res.error,
          };
        }
        workingState = res.value.state;
        break;
      }
    }

    resolvedCommands.push({
      ...envelope,
      command: resolvedCmd,
    });
  }

  // Holistic post-batch validations across the resulting atomic world state:

  // 1. Validate timeline transitions, circular rings, and 420m base maintenance on all touched aircraft.
  for (const aircraftId of touchedAircraftIds) {
    const check = validateAircraftTimelineTransitions({
      state: workingState,
      aircraftId,
      nextBoundaryMinute,
      catalog,
    });
    if (!check.ok) {
      return { ok: false, error: check.error };
    }
  }

  // 2. Validate effective-dated service & through-service discontinuations across ALL revisions (including intermediate).
  if (
    hasServiceCancellation ||
    (touchedAircraftIds.size > 0 &&
      (Object.values(workingState.services).some((s) => s.lifecycle !== 'active') ||
        Object.values(workingState.throughServices).some((ts) => ts.lifecycle !== 'active')))
  ) {
    const discCheck = validateAllServiceDiscontinuations({
      state: workingState,
      nextBoundaryMinute,
      catalog,
    });
    if (!discCheck.ok) {
      return { ok: false, error: discCheck.error };
    }
  }

  // 3. Validate that any upserted active through-services match at least one contiguous same-aircraft sequence.
  for (const tsId of upsertedThroughServiceIds) {
    const ts = workingState.throughServices[tsId];
    if (ts && ts.lifecycle === 'active') {
      const matchCheck = validateThroughServiceHasMatchingSchedule({
        state: workingState,
        throughServiceId: tsId,
        nextBoundaryMinute,
        catalog,
      });
      if (!matchCheck.ok) {
        return { ok: false, error: matchCheck.error };
      }
    }
  }

  // 4. Global rolling 60/15-minute airport slot validation across all airlines, transitions, and steady-state rings.
  //    Only airports visited by `touchedAircraftIds` (before or after the batch) can have modified movement counts.
  let touchedAirportsForSlotCache: Set<AirportId> | null = null;
  if (touchedAircraftIds.size > 0) {
    const touchedAirports = new Set<AirportId>();
    touchedAirportsForSlotCache = touchedAirports;
    const collectAirportsForTouchedTails = (st: WorldState): void => {
      for (const acId of touchedAircraftIds) {
        const ac = st.fleet[acId];
        if (ac) {
          touchedAirports.add(ac.maintenanceBaseId);
          touchedAirports.add(ac.currentAirportId);
        }
        const revs = getOrderedAircraftRevisions(st.schedules[acId]);
        for (const rev of revs) {
          for (const rot of rev.rotations) {
            for (const leg of rot.legs) {
              const svc = st.services[leg.serviceId] ?? workingState.services[leg.serviceId];
              if (svc) {
                touchedAirports.add(svc.originId);
                touchedAirports.add(svc.destinationId);
              }
            }
          }
        }
      }
      for (const acId of touchedAircraftIds) {
        for (const occ of getOccurrencesForAircraft(st.occurrences, acId)) {
          touchedAirports.add(occ.originId);
          touchedAirports.add(occ.destinationId);
        }
      }
    };
    collectAirportsForTouchedTails(state);
    collectAirportsForTouchedTails(workingState);

    const slotCheck = validateGlobalAirportSlots({
      state: workingState,
      nextBoundaryMinute,
      catalog,
      onlyAirportIds: touchedAirports,
      baselineState: state,
      touchedAircraftIds,
    });
    if (!slotCheck.ok) {
      return { ok: false, error: slotCheck.error };
    }
  }

  // 5. Refresh materialized uncommitted occurrences while preserving all frozen occurrences verbatim.
  if (shouldMaterialize && (touchedAircraftIds.size > 0 || hasServiceCancellation)) {
    workingState = refreshMaterializedOccurrences({
      state: workingState,
      catalog,
      nextBoundaryMinute,
    });
  } else if (!hasServiceCancellation && touchedAirportsForSlotCache !== null) {
    advanceBaselineSlotIndexCache({
      baselineState: state,
      nextState: workingState,
      catalog,
      nextBoundaryMinute,
      touchedAircraftIds,
      touchedAirportIds: touchedAirportsForSlotCache,
    });
  }

  const resolvedAircraftRefs: Record<string, AircraftId> = {};
  for (const ref of [...batchRefs.keys()].sort(compareCodepoint)) {
    const resolvedId = batchRefs.get(ref);
    if (resolvedId !== undefined) {
      resolvedAircraftRefs[ref] = resolvedId;
    }
  }

  return {
    ok: true,
    state: workingState,
    ledgerEntries,
    resolvedCommands,
    stagedEvents,
    retirementEvents,
    resolvedAircraftRefs,
  };
}

/**
 * Executes an atomic `CommandBatch` immediately at `state.clock.simMinute` under the `ADR 0015`
 * real-time operational model, materializing the 72-hour rolling occurrence lookahead and
 * enqueueing `departure` events for any newly scheduled flights on touched aircraft.
 */
export function applyRealtimeCommandBatch(params: {
  readonly state: WorldState;
  readonly batch: CommandBatch;
  readonly catalog: CatalogIndex;
  /**
   * When `true` (used during batch Day-0 seeding across up to `200` rivals in `ADR 0017 §2.1.4`),
   * validates 100% of schedule/envelope/slot invariants while deferring `72h` occurrence
   * materialization to a single combined pass at the end of seeding.
   */
  readonly deferOccurrenceMaterialization?: boolean;
}): BatchExecutionResult {
  const { state, batch, catalog } = params;
  const deferMaterialization = params.deferOccurrenceMaterialization === true;
  const nowMinute = state.clock.simMinute;
  const res = applyCommandBatch({
    state,
    batch,
    catalog,
    nextBoundaryMinute: nowMinute,
    materializeOccurrences: !deferMaterialization,
  });
  if (!res.ok) {
    return res;
  }

  if (deferMaterialization) {
    const bumpedState: WorldState = {
      ...res.state,
      currentVersion: res.state.currentVersion + 1,
    };
    rebindBaselineSlotIndexCache(res.state, bumpedState);
    return {
      ...res,
      state: bumpedState,
    };
  }

  let postState = res.state;
  const maxSeq = postState.eventQueue.reduce(
    (max, ev) => (ev.sequence > max ? ev.sequence : max),
    Math.max(postState.clock.sequence, postState.eventSequenceCounter ?? 0),
  );
  const activeAcIds = Object.keys(postState.fleet)
    .sort(compareCodepoint)
    .map((id) => postState.fleet[id]?.id)
    .filter((id): id is AircraftId => id !== undefined && postState.fleet[id]?.lifecycle !== 'sold');

  const matDep = materializeAndEnqueueRealtimeDepartures({
    state: postState,
    aircraftIds: activeAcIds,
    fromMinute: Number(nowMinute),
    horizonMinutes: REALTIME_MATERIALIZATION_HORIZON_MINUTES,
    catalog,
    nextEventSequence: maxSeq,
  });
  postState = {
    ...matDep.state,
    currentVersion: postState.currentVersion + 1,
  };

  return {
    ...res,
    state: postState,
    stagedEvents: [...res.stagedEvents, ...matDep.newDepartureEvents],
  };
}
