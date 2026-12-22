import {
  CABIN_CLASS4_ORDER,
  MINUTES_PER_WEEK,
  areCabinFaresBigIntEqual,
  asEventId,
  asRevisionId,
  asSimMinute,
  cabinFaresNumberToBigInt,
  compareCodepoint,
  type AirlineId,
  type AirportId,
  type CabinFaresCents,
  type ServiceId,
  type SimMinute,
  type ThroughServiceId,
} from '@airline-tycoon/shared';
import { EVENT_PRIORITY } from '../clock/index.js';
import type { ValidationResult } from '../fleet/feasibility.js';
import {
  collectRetainedFrozenOccurrences,
  getOrderedAircraftRevisions,
  materializeAircraftOccurrences,
  revisionStartsServiceAtOrAfterCutoff,
} from '../fleet/schedule.js';
import type {
  AircraftState,
  CommercialServiceState,
  QueuedSimulationEvent,
  ScheduledLegState,
  ThroughServiceState,
  WorldState,
} from '../world/index.js';
import type { CatalogIndex } from './catalog.js';

export const MAX_THROUGH_DWELL_MINUTES = 180;
export const MAX_THROUGH_ELAPSED_MINUTES = 72 * 60; // 4,320 minutes (72h)
export const MAX_THROUGH_DETOUR_NUMERATOR = 25n;
export const MAX_THROUGH_DETOUR_DENOMINATOR = 10n; // 2.5x

export function isServiceReferenced(state: WorldState, serviceId: ServiceId): boolean {
  for (const ts of Object.values(state.throughServices)) {
    if (ts.legServiceIds.includes(serviceId)) {
      return true;
    }
  }
  for (const sched of Object.values(state.schedules)) {
    const allRevs = [
      ...(sched.activeRevision ? [sched.activeRevision] : []),
      ...sched.pendingRevisions,
      ...(sched.archivedRevisions ?? []),
    ];
    for (const rev of allRevs) {
      for (const rot of rev.rotations) {
        if (rot.legs.some((leg) => leg.serviceId === serviceId)) {
          return true;
        }
      }
    }
  }
  for (const occ of Object.values(state.occurrences)) {
    if (occ.serviceId === serviceId) {
      return true;
    }
  }
  return false;
}

/**
 * Evaluates booking eligibility for a physical service occurrence using its departure minute
 * and any staged discontinuation cutoff (not merely the lifecycle flag).
 */
export function isServiceOccurrenceBookable(
  service: CommercialServiceState,
  occurrenceDepartureMinute: SimMinute,
  bookingEpochMinute: SimMinute,
): boolean {
  if (occurrenceDepartureMinute < bookingEpochMinute) {
    return false;
  }
  if (
    service.discontinueEffectiveMinute !== null &&
    occurrenceDepartureMinute >= service.discontinueEffectiveMinute
  ) {
    return false;
  }
  if (service.lifecycle === 'discontinued' && service.discontinueEffectiveMinute === null) {
    return false;
  }
  return true;
}

export function isOccurrenceBookableForAircraft(
  aircraft: AircraftState,
  occurrenceDepartureMinute: SimMinute,
): boolean {
  if (aircraft.lifecycle === 'sold') {
    return false;
  }
  if (
    aircraft.retirementEffectiveMinute !== null &&
    occurrenceDepartureMinute >= aircraft.retirementEffectiveMinute
  ) {
    return false;
  }
  return true;
}

export function isThroughOccurrenceBookable(params: {
  readonly throughService: ThroughServiceState;
  readonly services: Readonly<Record<string, CommercialServiceState>>;
  readonly legOccurrences: readonly ScheduledLegState[];
  readonly aircraft: AircraftState;
  readonly bookingEpochMinute: SimMinute;
}): boolean {
  const { throughService, services, legOccurrences, aircraft, bookingEpochMinute } = params;
  const firstLeg = legOccurrences[0];
  if (!firstLeg || legOccurrences.length !== throughService.legServiceIds.length) {
    return false;
  }
  if (firstLeg.departureMinute < bookingEpochMinute) {
    return false;
  }
  if (
    throughService.discontinueEffectiveMinute !== null &&
    firstLeg.departureMinute >= throughService.discontinueEffectiveMinute
  ) {
    return false;
  }
  if (throughService.lifecycle === 'discontinued' && throughService.discontinueEffectiveMinute === null) {
    return false;
  }

  for (const occ of legOccurrences) {
    const svc = services[occ.serviceId];
    if (!svc) {
      return false;
    }
    if (!isServiceOccurrenceBookable(svc, occ.departureMinute, bookingEpochMinute)) {
      return false;
    }
    if (!isOccurrenceBookableForAircraft(aircraft, occ.departureMinute)) {
      return false;
    }
  }
  return true;
}

export function applyUpsertService(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
  readonly serviceId: ServiceId;
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly fareCents: number;
  readonly cabinFaresCents?: CabinFaresCents | undefined;
  readonly maxBoardedPassengers?: number | null | undefined;
  readonly nextBoundaryMinute: SimMinute;
  readonly catalog: CatalogIndex;
}): ValidationResult<WorldState> {
  const {
    state,
    airlineId,
    serviceId,
    originId,
    destinationId,
    fareCents,
    cabinFaresCents,
    maxBoardedPassengers,
    nextBoundaryMinute,
    catalog,
  } = params;

  if (!Number.isSafeInteger(fareCents) || fareCents < 0) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Service fareCents must be a nonnegative safe integer, received ${String(fareCents)}`,
      },
    };
  }
  if (cabinFaresCents !== undefined) {
    for (const cabin of CABIN_CLASS4_ORDER) {
      const value = cabinFaresCents[cabin];
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
        return {
          ok: false,
          error: {
            code: 'INVALID_INPUT',
            message: `Service cabinFaresCents.${cabin} must be a nonnegative safe integer, received ${String(value)}`,
          },
        };
      }
    }
  }
  const normalizedCabinFares = cabinFaresNumberToBigInt(cabinFaresCents);
  if (
    maxBoardedPassengers !== undefined &&
    maxBoardedPassengers !== null &&
    (!Number.isSafeInteger(maxBoardedPassengers) || maxBoardedPassengers < 1)
  ) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Service maxBoardedPassengers must be a positive integer >= 1, received ${String(maxBoardedPassengers)}`,
        details: { reason: 'INVALID_BOARDING_CAP', serviceId, maxBoardedPassengers },
      },
    };
  }
  if (originId === destinationId) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Service "${serviceId}" cannot have identical origin and destination "${originId}"`,
        details: { reason: 'IDENTICAL_ENDPOINTS', airportId: originId },
      },
    };
  }
  if (!catalog.airports.has(originId) || !catalog.airports.has(destinationId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Service "${serviceId}" references an unknown catalog airport`,
        details: { originId, destinationId },
      },
    };
  }

  const fareBig = BigInt(fareCents);
  const existing = state.services[serviceId];
  if (existing) {
    if (existing.airlineId !== airlineId) {
      return {
        ok: false,
        error: {
          code: 'FORBIDDEN',
          message: `Service "${serviceId}" is owned by another airline`,
          details: { serviceId },
        },
      };
    }
    if (existing.lifecycle !== 'active') {
      return {
        ok: false,
        error: {
          code: 'SCHEDULE_TRANSITION',
          message: `Cannot modify service "${serviceId}" in lifecycle "${existing.lifecycle}"`,
          details: { reason: 'SERVICE_NOT_ACTIVE', serviceId, lifecycle: existing.lifecycle },
        },
      };
    }
    if (existing.originId !== originId || existing.destinationId !== destinationId) {
      if (isServiceReferenced(state, serviceId)) {
        return {
          ok: false,
          error: {
            code: 'INVALID_INPUT',
            message: `Service "${serviceId}" endpoints are immutable while referenced`,
            details: { reason: 'SERVICE_ENDPOINTS_IMMUTABLE', serviceId },
          },
        };
      }
    }

    const nextHistory =
      existing.fareCents === fareBig &&
      areCabinFaresBigIntEqual(existing.cabinFaresCents, normalizedCabinFares)
        ? existing.fareHistory
        : [...existing.fareHistory, { fareCents: fareBig, effectiveAtMinute: nextBoundaryMinute }];

    const resolvedCap =
      maxBoardedPassengers === undefined
        ? existing.maxBoardedPassengers
        : maxBoardedPassengers === null
          ? undefined
          : maxBoardedPassengers;

    const updated: CommercialServiceState = {
      id: existing.id,
      airlineId: existing.airlineId,
      originId,
      destinationId,
      fareCents: fareBig,
      ...(normalizedCabinFares !== undefined ? { cabinFaresCents: normalizedCabinFares } : {}),
      ...(resolvedCap !== undefined ? { maxBoardedPassengers: resolvedCap } : {}),
      fareHistory: nextHistory,
      lifecycle: existing.lifecycle,
      discontinueEffectiveMinute: existing.discontinueEffectiveMinute,
    };

    return {
      ok: true,
      value: {
        ...state,
        services: {
          ...state.services,
          [serviceId]: updated,
        },
      },
    };
  }

  const created: CommercialServiceState = {
    id: serviceId,
    airlineId,
    originId,
    destinationId,
    fareCents: fareBig,
    ...(normalizedCabinFares !== undefined ? { cabinFaresCents: normalizedCabinFares } : {}),
    ...(typeof maxBoardedPassengers === 'number' ? { maxBoardedPassengers } : {}),
    fareHistory: [{ fareCents: fareBig, effectiveAtMinute: nextBoundaryMinute }],
    lifecycle: 'active',
    discontinueEffectiveMinute: null,
  };

  return {
    ok: true,
    value: {
      ...state,
      services: {
        ...state.services,
        [serviceId]: created,
      },
    },
  };
}

export function applyUpsertThroughService(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
  readonly throughServiceId: ThroughServiceId;
  readonly legServiceIds: readonly ServiceId[];
  readonly fareCents: number;
  readonly cabinFaresCents?: CabinFaresCents | undefined;
  readonly nextBoundaryMinute: SimMinute;
  readonly catalog: CatalogIndex;
}): ValidationResult<WorldState> {
  const {
    state,
    airlineId,
    throughServiceId,
    legServiceIds,
    fareCents,
    cabinFaresCents,
    nextBoundaryMinute,
    catalog,
  } = params;

  if (!Number.isSafeInteger(fareCents) || fareCents < 0) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Through-service fareCents must be a nonnegative safe integer`,
      },
    };
  }
  if (cabinFaresCents !== undefined) {
    for (const cabin of CABIN_CLASS4_ORDER) {
      const value = cabinFaresCents[cabin];
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
        return {
          ok: false,
          error: {
            code: 'INVALID_INPUT',
            message: `Through-service cabinFaresCents.${cabin} must be a nonnegative safe integer, received ${String(value)}`,
          },
        };
      }
    }
  }
  const normalizedCabinFares = cabinFaresNumberToBigInt(cabinFaresCents);

  if (legServiceIds.length < 2) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Through-service "${throughServiceId}" requires at least 2 physical legs`,
        details: { reason: 'THROUGH_TOO_FEW_LEGS', throughServiceId },
      },
    };
  }

  const existing = state.throughServices[throughServiceId];
  if (existing) {
    if (existing.airlineId !== airlineId) {
      return {
        ok: false,
        error: {
          code: 'FORBIDDEN',
          message: `Through-service "${throughServiceId}" is owned by another airline`,
        },
      };
    }
    if (existing.lifecycle !== 'active') {
      return {
        ok: false,
        error: {
          code: 'SCHEDULE_TRANSITION',
          message: `Cannot modify through-service "${throughServiceId}" in lifecycle "${existing.lifecycle}"`,
          details: { reason: 'THROUGH_SERVICE_NOT_ACTIVE', throughServiceId },
        },
      };
    }
  }

  const legServices: CommercialServiceState[] = [];
  for (const svcId of legServiceIds) {
    const svc = state.services[svcId];
    if (!svc) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: `Through-service "${throughServiceId}" references unknown service "${svcId}"`,
          details: { reason: 'UNKNOWN_SERVICE', serviceId: svcId },
        },
      };
    }
    if (svc.airlineId !== airlineId) {
      return {
        ok: false,
        error: {
          code: 'FORBIDDEN',
          message: `Through-service "${throughServiceId}" cannot reference another airline's service "${svcId}"`,
        },
      };
    }
    if (svc.lifecycle === 'discontinued') {
      return {
        ok: false,
        error: {
          code: 'SCHEDULE_TRANSITION',
          message: `Through-service "${throughServiceId}" cannot reference discontinued service "${svcId}"`,
        },
      };
    }
    legServices.push(svc);
  }

  const firstLeg = legServices[0];
  const lastLeg = legServices[legServices.length - 1];
  if (!firstLeg || !lastLeg) {
    throw new Error('Unexpected empty legServices');
  }

  // Contiguous airport sequence and zero repeated airports.
  const visitedAirports = new Set<AirportId>([firstLeg.originId]);
  let totalPathMeters = 0;

  for (let i = 0; i < legServices.length; i += 1) {
    const cur = legServices[i];
    if (!cur) continue;
    if (i > 0) {
      const prev = legServices[i - 1];
      if (prev && prev.destinationId !== cur.originId) {
        return {
          ok: false,
          error: {
            code: 'INVALID_INPUT',
            message: `Through-service "${throughServiceId}" legs are not airport-contiguous (${prev.destinationId} -> ${cur.originId})`,
            details: {
              reason: 'NON_CONTIGUOUS_THROUGH_LEGS',
              throughServiceId,
              fromAirportId: prev.destinationId,
              toAirportId: cur.originId,
            },
          },
        };
      }
    }
    if (visitedAirports.has(cur.destinationId)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: `Through-service "${throughServiceId}" visits airport "${cur.destinationId}" more than once`,
          details: {
            reason: 'REPEATED_AIRPORT_IN_THROUGH_SERVICE',
            throughServiceId,
            airportId: cur.destinationId,
          },
        },
      };
    }
    visitedAirports.add(cur.destinationId);
    totalPathMeters += catalog.getPairDistanceMeters(cur.originId, cur.destinationId);
  }

  // Detour ratio <= 2.5 (exact integer check: totalPathMeters * 10 <= directMeters * 25).
  const directMeters = catalog.getPairDistanceMeters(firstLeg.originId, lastLeg.destinationId);
  if (
    BigInt(totalPathMeters) * MAX_THROUGH_DETOUR_DENOMINATOR >
    BigInt(directMeters) * MAX_THROUGH_DETOUR_NUMERATOR
  ) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Through-service "${throughServiceId}" detour ratio exceeds 2.5x (${String(totalPathMeters)}m vs direct ${String(directMeters)}m)`,
        details: {
          reason: 'THROUGH_DETOUR_RATIO_EXCEEDED',
          throughServiceId,
          totalPathMeters,
          directMeters,
        },
      },
    };
  }

  const fareBig = BigInt(fareCents);
  const nextHistory =
    existing &&
    existing.fareCents === fareBig &&
    areCabinFaresBigIntEqual(existing.cabinFaresCents, normalizedCabinFares)
      ? existing.fareHistory
      : [...(existing?.fareHistory ?? []), { fareCents: fareBig, effectiveAtMinute: nextBoundaryMinute }];

  const nextTs: ThroughServiceState = {
    id: throughServiceId,
    airlineId,
    legServiceIds: [...legServiceIds],
    fareCents: fareBig,
    ...(normalizedCabinFares !== undefined ? { cabinFaresCents: normalizedCabinFares } : {}),
    fareHistory: nextHistory,
    lifecycle: existing?.lifecycle ?? 'active',
    discontinueEffectiveMinute: existing?.discontinueEffectiveMinute ?? null,
  };

  return {
    ok: true,
    value: {
      ...state,
      throughServices: {
        ...state.throughServices,
        [throughServiceId]: nextTs,
      },
    },
  };
}

export interface MatchedThroughOccurrenceSequence {
  readonly throughServiceId: ThroughServiceId;
  readonly aircraftId: AircraftState['id'];
  readonly legOccurrences: readonly ScheduledLegState[];
  readonly departureMinute: SimMinute;
  readonly arrivalMinute: SimMinute;
  readonly elapsedMinutes: number;
}

/**
 * Enumerates valid contiguous same-aircraft occurrence sequences for a ThroughService
 * across [fromMinute, toMinute), enforcing:
 * - Contiguous consecutive operations on the same physical aircraft (no intervening flight legs)
 * - Every intermediate dwell in [turnaroundMinutes, 180]
 * - Total elapsed time <= 4,320 minutes (72h)
 * - Booking eligibility against service and aircraft cutoffs when requireBookable is true.
 */
export function materializeThroughServiceOccurrences(params: {
  readonly state: WorldState;
  readonly throughServiceId: ThroughServiceId;
  readonly catalog: CatalogIndex;
  readonly fromMinute: number;
  readonly toMinute: number;
  readonly bookingEpochMinute: SimMinute;
  readonly requireBookable?: boolean;
}): MatchedThroughOccurrenceSequence[] {
  const { state, throughServiceId, catalog, fromMinute, toMinute, bookingEpochMinute } = params;
  const requireBookable = params.requireBookable ?? true;
  const ts = state.throughServices[throughServiceId];
  if (!ts) {
    return [];
  }
  const legCount = ts.legServiceIds.length;
  if (legCount < 2) {
    return [];
  }

  const matches: MatchedThroughOccurrenceSequence[] = [];
  const fleetIds = Object.keys(state.fleet).sort(compareCodepoint);

  for (const rawId of fleetIds) {
    const aircraft = state.fleet[rawId];
    if (!aircraft || aircraft.ownerAirlineId !== ts.airlineId || aircraft.lifecycle === 'sold') {
      continue;
    }
    const aircraftType = catalog.aircraftTypes.get(aircraft.typeId);
    if (!aircraftType) {
      continue;
    }

    // Materialize extra tail padding (+MAX_THROUGH_ELAPSED_MINUTES) so sequences starting near toMinute complete.
    const acLegs = materializeAircraftOccurrences({
      state,
      aircraftId: aircraft.id,
      catalog,
      fromMinute,
      toMinute: toMinute + MAX_THROUGH_ELAPSED_MINUTES,
      includeCarryIn: false,
      committedBeforeMinute: bookingEpochMinute,
    });

    for (let i = 0; i + legCount <= acLegs.length; i += 1) {
      const first = acLegs[i];
      if (!first || first.departureMinute < fromMinute || first.departureMinute >= toMinute) {
        continue;
      }

      let validChain = true;
      const chain: ScheduledLegState[] = [];

      for (let offset = 0; offset < legCount; offset += 1) {
        const occ = acLegs[i + offset];
        const expectedSvcId = ts.legServiceIds[offset];
        if (!occ || !expectedSvcId || occ.serviceId !== expectedSvcId) {
          validChain = false;
          break;
        }
        if (offset > 0) {
          const prevOcc = chain[offset - 1];
          if (!prevOcc) {
            validChain = false;
            break;
          }
          const dwell = occ.departureMinute - prevOcc.arrivalMinute;
          if (dwell < aircraftType.turnaroundMinutes || dwell > MAX_THROUGH_DWELL_MINUTES) {
            validChain = false;
            break;
          }
        }
        chain.push(occ);
      }

      if (!validChain) {
        continue;
      }

      const last = chain[chain.length - 1];
      if (!last) continue;

      const elapsedMinutes = last.arrivalMinute - first.departureMinute;
      if (elapsedMinutes > MAX_THROUGH_ELAPSED_MINUTES) {
        continue;
      }

      if (
        requireBookable &&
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

      matches.push({
        throughServiceId: ts.id,
        aircraftId: aircraft.id,
        legOccurrences: chain,
        departureMinute: first.departureMinute,
        arrivalMinute: last.arrivalMinute,
        elapsedMinutes,
      });
    }
  }

  return matches;
}

/**
 * Verifies that a newly upserted/updated ThroughService matches at least one contiguous
 * same-aircraft leg sequence (with intermediate dwell in [turnaroundMinutes, 180] and
 * elapsed <= 72h) across the airline's active or pending schedules.
 */
export function validateThroughServiceHasMatchingSchedule(params: {
  readonly state: WorldState;
  readonly throughServiceId: ThroughServiceId;
  readonly nextBoundaryMinute: SimMinute;
  readonly catalog: CatalogIndex;
}): ValidationResult<true> {
  const { state, throughServiceId, nextBoundaryMinute, catalog } = params;
  const ts = state.throughServices[throughServiceId];
  if (!ts) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Unknown through-service "${throughServiceId}"`,
      },
    };
  }

  let maxEffective = Number(nextBoundaryMinute);
  for (const sched of Object.values(state.schedules)) {
    const ac = state.fleet[sched.aircraftId];
    if (!ac || ac.ownerAirlineId !== ts.airlineId) continue;
    for (const rev of sched.pendingRevisions) {
      if (rev.effectiveFromMinute > maxEffective) {
        maxEffective = rev.effectiveFromMinute;
      }
    }
  }

  let matches = materializeThroughServiceOccurrences({
    state,
    throughServiceId,
    catalog,
    fromMinute: nextBoundaryMinute,
    toMinute: maxEffective + 2 * MINUTES_PER_WEEK,
    bookingEpochMinute: nextBoundaryMinute,
    requireBookable: true,
  });

  if (matches.length === 0) {
    // Also check pending real-time post-landing `set_schedule` transitions on owned aircraft (`ADR 0015 §4.3`).
    let hasPendingScheduleTransition = false;
    const syntheticSchedules: Record<string, WorldState['schedules'][string]> = {
      ...state.schedules,
    };
    for (const ac of Object.values(state.fleet)) {
      if (
        ac.ownerAirlineId === ts.airlineId &&
        ac.lifecycle === 'active' &&
        ac.pendingTransition?.action.kind === 'set_schedule' &&
        ac.pendingTransition.action.rotations.length > 0
      ) {
        hasPendingScheduleTransition = true;
        syntheticSchedules[ac.id] = {
          aircraftId: ac.id,
          activeRevision: {
            revisionId: asRevisionId(`rev:pt-ts-check:${ac.id}`),
            effectiveFromMinute: Number(nextBoundaryMinute),
            rotations: [...ac.pendingTransition.action.rotations],
          },
          pendingRevisions: [],
        };
      }
    }
    if (hasPendingScheduleTransition) {
      matches = materializeThroughServiceOccurrences({
        state: {
          ...state,
          schedules: syntheticSchedules,
        },
        throughServiceId,
        catalog,
        fromMinute: nextBoundaryMinute,
        toMinute: Number(nextBoundaryMinute) + 2 * MINUTES_PER_WEEK,
        bookingEpochMinute: nextBoundaryMinute,
        requireBookable: true,
      });
    }
  }

  if (matches.length === 0) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Through-service "${throughServiceId}" does not match any contiguous same-aircraft flight sequence with intermediate dwell in [turnaround, ${String(MAX_THROUGH_DWELL_MINUTES)}] minutes and elapsed <= ${String(MAX_THROUGH_ELAPSED_MINUTES)} minutes`,
        details: {
          reason: 'NO_MATCHING_SAME_AIRCRAFT_THROUGH_SEQUENCE',
          throughServiceId,
          maxThroughDwellMinutes: MAX_THROUGH_DWELL_MINUTES,
          maxElapsedMinutes: MAX_THROUGH_ELAPSED_MINUTES,
        },
      },
    };
  }

  return { ok: true, value: true };
}

export function applyCancelService(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
  readonly serviceId: ServiceId;
  readonly effectiveFromMinute: number;
  readonly nextBoundaryMinute: SimMinute;
  readonly nextEventSequence: number;
}): ValidationResult<{ readonly state: WorldState; readonly event: QueuedSimulationEvent | null }> {
  const { state, airlineId, serviceId, effectiveFromMinute, nextBoundaryMinute, nextEventSequence } =
    params;

  if (!Number.isSafeInteger(effectiveFromMinute) || effectiveFromMinute < nextBoundaryMinute) {
    return {
      ok: false,
      error: {
        code: 'SCHEDULE_TRANSITION',
        message: `CancelService effectiveFromMinute (${String(effectiveFromMinute)}) must be >= nextBoundaryMinute (${String(nextBoundaryMinute)})`,
        details: { reason: 'CUTOFF_BEFORE_BOUNDARY', serviceId, effectiveFromMinute, nextBoundaryMinute },
      },
    };
  }

  const existing = state.services[serviceId];
  if (!existing) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Unknown service "${serviceId}"`,
        details: { reason: 'UNKNOWN_SERVICE', serviceId },
      },
    };
  }
  if (existing.airlineId !== airlineId) {
    return {
      ok: false,
      error: {
        code: 'FORBIDDEN',
        message: `Service "${serviceId}" is owned by another airline`,
      },
    };
  }
  if (existing.lifecycle === 'discontinued') {
    return {
      ok: false,
      error: {
        code: 'SCHEDULE_TRANSITION',
        message: `Service "${serviceId}" is already discontinued`,
        details: { reason: 'ALREADY_DISCONTINUED', serviceId },
      },
    };
  }

  if (existing.lifecycle === 'discontinuing') {
    if (existing.discontinueEffectiveMinute === effectiveFromMinute) {
      return { ok: true, value: { state, event: null } };
    }
    return {
      ok: false,
      error: {
        code: 'SCHEDULE_TRANSITION',
        message: `Service "${serviceId}" already has a conflicting discontinuation cutoff at minute ${String(existing.discontinueEffectiveMinute)}`,
        details: {
          reason: 'CONFLICTING_DISCONTINUATION_CUTOFF',
          serviceId,
          existingCutoff: existing.discontinueEffectiveMinute,
          requestedCutoff: effectiveFromMinute,
        },
      },
    };
  }

  const cutoff = asSimMinute(effectiveFromMinute);
  if (
    cutoff === state.clock.simMinute &&
    state.clock.phase > EVENT_PRIORITY.NEWLY_STAGED_SAME_MINUTE_LIFECYCLE
  ) {
    const updatedImmediate: CommercialServiceState = {
      ...existing,
      lifecycle: 'discontinued',
      discontinueEffectiveMinute: cutoff,
    };
    return {
      ok: true,
      value: {
        state: {
          ...state,
          services: {
            ...state.services,
            [serviceId]: updatedImmediate,
          },
        },
        event: null,
      },
    };
  }

  const priority =
    cutoff === nextBoundaryMinute
      ? EVENT_PRIORITY.NEWLY_STAGED_SAME_MINUTE_LIFECYCLE
      : EVENT_PRIORITY.STAGED_LIFECYCLE_AND_RETIREMENT;

  const event: QueuedSimulationEvent = {
    id: asEventId(`svc-disc:${serviceId}:${String(cutoff)}`),
    kind: 'service_discontinuation',
    simMinute: cutoff,
    priority,
    sequence: nextEventSequence,
    payload: {
      targetKind: 'service',
      serviceId,
      airlineId,
    },
  };

  const updated: CommercialServiceState = {
    ...existing,
    lifecycle: 'discontinuing',
    discontinueEffectiveMinute: cutoff,
  };

  return {
    ok: true,
    value: {
      state: {
        ...state,
        services: {
          ...state.services,
          [serviceId]: updated,
        },
        eventQueue: [...state.eventQueue, event],
      },
      event,
    },
  };
}

export function applyCancelThroughService(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
  readonly throughServiceId: ThroughServiceId;
  readonly effectiveFromMinute: number;
  readonly nextBoundaryMinute: SimMinute;
  readonly nextEventSequence: number;
}): ValidationResult<{ readonly state: WorldState; readonly event: QueuedSimulationEvent | null }> {
  const {
    state,
    airlineId,
    throughServiceId,
    effectiveFromMinute,
    nextBoundaryMinute,
    nextEventSequence,
  } = params;

  if (!Number.isSafeInteger(effectiveFromMinute) || effectiveFromMinute < nextBoundaryMinute) {
    return {
      ok: false,
      error: {
        code: 'SCHEDULE_TRANSITION',
        message: `CancelThroughService effectiveFromMinute (${String(effectiveFromMinute)}) must be >= nextBoundaryMinute (${String(nextBoundaryMinute)})`,
        details: {
          reason: 'CUTOFF_BEFORE_BOUNDARY',
          throughServiceId,
          effectiveFromMinute,
          nextBoundaryMinute,
        },
      },
    };
  }

  const existing = state.throughServices[throughServiceId];
  if (!existing) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Unknown through-service "${throughServiceId}"`,
      },
    };
  }
  if (existing.airlineId !== airlineId) {
    return {
      ok: false,
      error: {
        code: 'FORBIDDEN',
        message: `Through-service "${throughServiceId}" is owned by another airline`,
      },
    };
  }
  if (existing.lifecycle === 'discontinued') {
    return {
      ok: false,
      error: {
        code: 'SCHEDULE_TRANSITION',
        message: `Through-service "${throughServiceId}" is already discontinued`,
      },
    };
  }

  if (existing.lifecycle === 'discontinuing') {
    if (existing.discontinueEffectiveMinute === effectiveFromMinute) {
      return { ok: true, value: { state, event: null } };
    }
    return {
      ok: false,
      error: {
        code: 'SCHEDULE_TRANSITION',
        message: `Through-service "${throughServiceId}" already has a conflicting discontinuation cutoff at minute ${String(existing.discontinueEffectiveMinute)}`,
        details: {
          reason: 'CONFLICTING_DISCONTINUATION_CUTOFF',
          throughServiceId,
          existingCutoff: existing.discontinueEffectiveMinute,
          requestedCutoff: effectiveFromMinute,
        },
      },
    };
  }

  const cutoff = asSimMinute(effectiveFromMinute);
  if (
    cutoff === state.clock.simMinute &&
    state.clock.phase > EVENT_PRIORITY.NEWLY_STAGED_SAME_MINUTE_LIFECYCLE
  ) {
    const updatedImmediate: ThroughServiceState = {
      ...existing,
      lifecycle: 'discontinued',
      discontinueEffectiveMinute: cutoff,
    };
    return {
      ok: true,
      value: {
        state: {
          ...state,
          throughServices: {
            ...state.throughServices,
            [throughServiceId]: updatedImmediate,
          },
        },
        event: null,
      },
    };
  }

  const priority =
    cutoff === nextBoundaryMinute
      ? EVENT_PRIORITY.NEWLY_STAGED_SAME_MINUTE_LIFECYCLE
      : EVENT_PRIORITY.STAGED_LIFECYCLE_AND_RETIREMENT;

  const event: QueuedSimulationEvent = {
    id: asEventId(`tsvc-disc:${throughServiceId}:${String(cutoff)}`),
    kind: 'service_discontinuation',
    simMinute: cutoff,
    priority,
    sequence: nextEventSequence,
    payload: {
      targetKind: 'through_service',
      throughServiceId,
      airlineId,
    },
  };

  const updated: ThroughServiceState = {
    ...existing,
    lifecycle: 'discontinuing',
    discontinueEffectiveMinute: cutoff,
  };

  return {
    ok: true,
    value: {
      state: {
        ...state,
        throughServices: {
          ...state.throughServices,
          [throughServiceId]: updated,
        },
        eventQueue: [...state.eventQueue, event],
      },
      event,
    },
  };
}

/**
 * Validates all staged/completed service discontinuations across the entire post-batch WorldState:
 * 1. Dependent through-services must be discontinued at or before any constituent physical service's cutoff
 *    (or revised so they no longer reference the discontinuing constituent service).
 * 2. Every applicable active, intermediate, and final ScheduleRevision across every aircraft must not
 *    start any unfrozen rotation at or after the service's cutoff referencing that service.
 */
export function validateAllServiceDiscontinuations(params: {
  readonly state: WorldState;
  readonly nextBoundaryMinute: SimMinute;
  readonly catalog: CatalogIndex;
}): ValidationResult<true> {
  const { state, nextBoundaryMinute, catalog } = params;

  // 1. Dependent through-services check.
  for (const ts of Object.values(state.throughServices)) {
    for (const legSvcId of ts.legServiceIds) {
      const svc = state.services[legSvcId];
      if (!svc) {
        return {
          ok: false,
          error: {
            code: 'INVALID_INPUT',
            message: `Through-service "${ts.id}" references missing service "${legSvcId}"`,
          },
        };
      }
      if (svc.discontinueEffectiveMinute !== null || svc.lifecycle === 'discontinued') {
        const svcCutoff = svc.discontinueEffectiveMinute ?? nextBoundaryMinute;
        const tsSatisfied =
          ts.lifecycle === 'discontinued' ||
          (ts.discontinueEffectiveMinute !== null && ts.discontinueEffectiveMinute <= svcCutoff);
        if (!tsSatisfied) {
          return {
            ok: false,
            error: {
              code: 'SCHEDULE_TRANSITION',
              message: `Dependent through-service "${ts.id}" must be cancelled or revised at or before constituent service "${svc.id}" cutoff (${String(svcCutoff)})`,
              details: {
                reason: 'DEPENDENT_THROUGH_SERVICE_ACTIVE_AFTER_CUTOFF',
                throughServiceId: ts.id,
                serviceId: svc.id,
                serviceCutoffMinute: svcCutoff,
                throughCutoffMinute: ts.discontinueEffectiveMinute,
              },
            },
          };
        }
      }
    }
  }

  // 2. Every active, intermediate, and final revision across all aircraft.
  for (const svc of Object.values(state.services)) {
    if (svc.discontinueEffectiveMinute === null && svc.lifecycle !== 'discontinued') {
      continue;
    }
    const cutoff = svc.discontinueEffectiveMinute ?? nextBoundaryMinute;

    for (const aircraft of Object.values(state.fleet)) {
      if (aircraft.ownerAirlineId !== svc.airlineId || aircraft.lifecycle === 'sold') {
        continue;
      }
      const { frozenRotationKeys } = collectRetainedFrozenOccurrences({
        state,
        aircraftId: aircraft.id,
        catalog,
        committedBeforeMinute: nextBoundaryMinute,
      });

      const orderedRevisions = getOrderedAircraftRevisions(state.schedules[aircraft.id]);
      for (let i = 0; i < orderedRevisions.length; i += 1) {
        const rev = orderedRevisions[i];
        if (!rev) continue;
        const nextRev = orderedRevisions[i + 1];
        const rawEnd = nextRev ? nextRev.effectiveFromMinute : Number.POSITIVE_INFINITY;
        const regimeEnd =
          aircraft.retirementEffectiveMinute !== null
            ? Math.min(rawEnd, aircraft.retirementEffectiveMinute)
            : rawEnd;
        const regimeStart = Math.max(Number(nextBoundaryMinute), rev.effectiveFromMinute);

        const check = revisionStartsServiceAtOrAfterCutoff({
          revision: rev,
          regimeStartMinute: regimeStart,
          regimeEndMinute: regimeEnd,
          cutoffMinute: cutoff,
          serviceId: svc.id,
          frozenRotationKeys,
        });

        if (check.conflicts) {
          return {
            ok: false,
            error: {
              code: 'SCHEDULE_TRANSITION',
              message: `Schedule revision "${rev.revisionId}" on aircraft "${aircraft.id}" starts rotation referencing discontinued service "${svc.id}" at minute ${String(check.firstConflictMinute)} (>= cutoff ${String(cutoff)})`,
              details: {
                reason: 'REVISION_REFERENCES_DISCONTINUED_SERVICE',
                aircraftId: aircraft.id,
                revisionId: rev.revisionId,
                serviceId: svc.id,
                cutoffMinute: cutoff,
                firstConflictMinute: check.firstConflictMinute,
              },
            },
          };
        }
      }
    }
  }

  return { ok: true, value: true };
}

/**
 * Transitions any 'discontinuing' service or through-service whose effectiveFromMinute <= atMinute
 * into 'discontinued', retaining historical records and fare snapshots.
 */
export function activateDueServiceDiscontinuations(state: WorldState, atMinute: SimMinute): WorldState {
  let servicesChanged = false;
  const nextServices: Record<string, CommercialServiceState> = { ...state.services };
  for (const [id, svc] of Object.entries(state.services)) {
    if (
      svc.lifecycle === 'discontinuing' &&
      svc.discontinueEffectiveMinute !== null &&
      svc.discontinueEffectiveMinute <= atMinute
    ) {
      nextServices[id] = { ...svc, lifecycle: 'discontinued' };
      servicesChanged = true;
    }
  }

  let throughChanged = false;
  const nextThrough: Record<string, ThroughServiceState> = { ...state.throughServices };
  for (const [id, ts] of Object.entries(state.throughServices)) {
    if (
      ts.lifecycle === 'discontinuing' &&
      ts.discontinueEffectiveMinute !== null &&
      ts.discontinueEffectiveMinute <= atMinute
    ) {
      nextThrough[id] = { ...ts, lifecycle: 'discontinued' };
      throughChanged = true;
    }
  }

  if (!servicesChanged && !throughChanged) {
    return state;
  }

  return {
    ...state,
    ...(servicesChanged ? { services: nextServices } : {}),
    ...(throughChanged ? { throughServices: nextThrough } : {}),
  };
}
