import {
  MINUTES_PER_WEEK,
  asOccurrenceId,
  asSimMinute,
  compareCodepoint,
  computeMaxExtraFlightMinutes,
  floorDiv,
  floorMod,
  requiresWeeklyBaseMaintenanceWindow,
  resolveEffectiveLegSeatCapacity,
  resolveWorldClockMode,
  type AircraftId,
  type AircraftTypeFixture,
  type AirportId,
  type OccurrenceId,
  type RevisionId,
  type RotationId,
  type RotationTemplate,
  type ScheduleRevision,
  type ServiceId,
  type SimMinute,
} from '@airline-tycoon/shared';
import type { CatalogIndex } from '../network/catalog.js';
import type {
  AircraftScheduleState,
  AircraftState,
  CommercialServiceState,
  ScheduledLegState,
  WorldState,
} from '../world/index.js';
import {
  validatePhysicalLegFeasibility,
  type ValidationResult,
} from './feasibility.js';

export const MIN_BASE_MAINTENANCE_MINUTES = 420;

export function deriveOccurrenceId(
  revisionId: RevisionId,
  rotationId: RotationId,
  legId: string,
  absoluteRotationStartWeek: number,
): OccurrenceId {
  return asOccurrenceId(`occ:${revisionId}:${rotationId}:${legId}:w${String(absoluteRotationStartWeek)}`);
}

export interface CompiledRotationLeg {
  readonly legId: string;
  readonly serviceId: ServiceId;
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly departureOffsetMinutes: number;
  readonly arrivalOffsetMinutes: number;
  readonly blockMinutes: number;
  readonly dwellAfterArrivalMinutes: number;
}

export interface CompiledRotation {
  readonly rotationId: RotationId;
  readonly departureMinuteOfWeek: number;
  readonly totalOccupancyMinutes: number;
  readonly firstOriginId: AirportId;
  readonly finalDestinationId: AirportId;
  readonly legs: readonly CompiledRotationLeg[];
}

export interface CompiledScheduleRevision {
  readonly revisionId: RevisionId;
  readonly effectiveFromMinute: number;
  readonly rotations: readonly CompiledRotation[];
  readonly maxBaseIdleMinutes: number;
}

interface RingInterval {
  readonly start: number;
  readonly end: number;
  readonly rotationId: RotationId;
}

/**
 * Validates and compiles a ScheduleRevision on the 10,080-minute weekly ring:
 * - Matching aircraftIds, unique rotationIds and legIds
 * - Service ownership and physical leg feasibility (range, operational runways, runway length)
 * - dwellAfterArrivalMinutes >= turnaroundMinutes on every leg (including final dwell)
 * - Total rotation occupancy < 10,080 minutes
 * - Wrapped ring occupancy interval splitting and zero overlap
 * - When requirePeriodicCycle is true: circular location continuity (including wrap) and
 *   at least one contiguous >= 420-minute idle window at maintenanceBaseId (excluding turnaround).
 */
export function validateCircularScheduleRevision(params: {
  readonly aircraft: AircraftState;
  readonly aircraftType: AircraftTypeFixture;
  readonly services: Readonly<Record<string, CommercialServiceState>>;
  readonly catalog: CatalogIndex;
  readonly revision: ScheduleRevision;
  readonly requirePeriodicCycle?: boolean;
  readonly requireBaseMaintenanceWindow?: boolean;
}): ValidationResult<CompiledScheduleRevision> {
  const { aircraft, aircraftType, services, catalog, revision } = params;
  const requirePeriodicCycle = params.requirePeriodicCycle ?? true;
  const requireBaseMaintenanceWindow = params.requireBaseMaintenanceWindow ?? true;

  if (!Number.isSafeInteger(revision.effectiveFromMinute) || revision.effectiveFromMinute < 0) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Invalid effectiveFromMinute ${String(revision.effectiveFromMinute)}`,
      },
    };
  }

  if (revision.rotations.length === 0) {
    if (requirePeriodicCycle && aircraft.currentAirportId !== aircraft.maintenanceBaseId) {
      // Note: When part of a multi-revision timeline, validateAircraftTimelineTransitions checks
      // the actual post-flight arrival airport rather than initial currentAirportId.
    }
    return {
      ok: true,
      value: {
        revisionId: revision.revisionId,
        effectiveFromMinute: revision.effectiveFromMinute,
        rotations: [],
        maxBaseIdleMinutes: MINUTES_PER_WEEK,
      },
    };
  }

  const seenRotationIds = new Set<string>();
  const compiledRotations: CompiledRotation[] = [];

  for (const rot of revision.rotations) {
    if (!('aircraftId' in rot.aircraft) || rot.aircraft.aircraftId !== aircraft.id) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: `Rotation "${rot.rotationId}" aircraft reference must match aircraft "${aircraft.id}"`,
          details: { reason: 'ROTATION_AIRCRAFT_MISMATCH', rotationId: rot.rotationId, aircraftId: aircraft.id },
        },
      };
    }

    if (seenRotationIds.has(rot.rotationId)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: `Duplicate rotationId "${rot.rotationId}" in revision "${revision.revisionId}"`,
          details: { reason: 'DUPLICATE_ROTATION_ID', rotationId: rot.rotationId },
        },
      };
    }
    seenRotationIds.add(rot.rotationId);

    if (
      !Number.isSafeInteger(rot.departureMinuteOfWeek) ||
      rot.departureMinuteOfWeek < 0 ||
      rot.departureMinuteOfWeek >= MINUTES_PER_WEEK
    ) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: `Rotation "${rot.rotationId}" departureMinuteOfWeek must be in [0, 10079]`,
        },
      };
    }

    if (rot.legs.length === 0) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: `Rotation "${rot.rotationId}" must contain at least one leg`,
        },
      };
    }

    const seenLegIds = new Set<string>();
    const compiledLegs: CompiledRotationLeg[] = [];
    let offsetMinutes = 0;

    for (let i = 0; i < rot.legs.length; i += 1) {
      const leg = rot.legs[i];
      if (!leg) continue;

      if (seenLegIds.has(leg.legId)) {
        return {
          ok: false,
          error: {
            code: 'INVALID_INPUT',
            message: `Duplicate legId "${leg.legId}" in rotation "${rot.rotationId}"`,
            details: { reason: 'DUPLICATE_LEG_ID', rotationId: rot.rotationId, legId: leg.legId },
          },
        };
      }
      seenLegIds.add(leg.legId);

      const service = services[leg.serviceId];
      if (!service) {
        return {
          ok: false,
          error: {
            code: 'INVALID_INPUT',
            message: `Unknown service "${leg.serviceId}" referenced in rotation "${rot.rotationId}"`,
            details: { reason: 'UNKNOWN_SERVICE', serviceId: leg.serviceId },
          },
        };
      }
      if (service.airlineId !== aircraft.ownerAirlineId) {
        return {
          ok: false,
          error: {
            code: 'FORBIDDEN',
            message: `Service "${leg.serviceId}" does not belong to airline "${aircraft.ownerAirlineId}"`,
            details: { serviceId: leg.serviceId, airlineId: aircraft.ownerAirlineId },
          },
        };
      }

      const feasibility = validatePhysicalLegFeasibility({
        catalog,
        originId: service.originId,
        destinationId: service.destinationId,
        aircraftType,
        cabinConfig: aircraft.cabinConfig,
        maxBoardedPassengers: service.maxBoardedPassengers,
      });
      if (!feasibility.ok) {
        return feasibility;
      }

      if (
        !Number.isSafeInteger(leg.dwellAfterArrivalMinutes) ||
        leg.dwellAfterArrivalMinutes < aircraftType.turnaroundMinutes
      ) {
        return {
          ok: false,
          error: {
            code: 'INVALID_INPUT',
            message: `Leg "${leg.legId}" dwell (${String(leg.dwellAfterArrivalMinutes)}m) is shorter than required turnaround (${String(aircraftType.turnaroundMinutes)}m)`,
            details: {
              reason: 'TURNAROUND_TOO_SHORT',
              rotationId: rot.rotationId,
              legId: leg.legId,
              dwellAfterArrivalMinutes: leg.dwellAfterArrivalMinutes,
              turnaroundMinutes: aircraftType.turnaroundMinutes,
            },
          },
        };
      }

      const prevLeg = compiledLegs[compiledLegs.length - 1];
      if (prevLeg && prevLeg.destinationId !== service.originId) {
        return {
          ok: false,
          error: {
            code: 'SCHEDULE_TRANSITION',
            message: `Intra-rotation location discontinuity in "${rot.rotationId}": ${prevLeg.destinationId} -> ${service.originId}`,
            details: {
              reason: 'INTRA_ROTATION_DISCONTINUITY',
              rotationId: rot.rotationId,
              fromAirportId: prevLeg.destinationId,
              toAirportId: service.originId,
            },
          },
        };
      }

      const minBlockMinutes = feasibility.value.blockMinutes;
      const maxExtraMinutes = computeMaxExtraFlightMinutes(minBlockMinutes);
      const extraFlightMinutes = leg.extraFlightMinutes ?? 0;
      if (
        !Number.isSafeInteger(extraFlightMinutes) ||
        extraFlightMinutes < 0 ||
        extraFlightMinutes > maxExtraMinutes
      ) {
        return {
          ok: false,
          error: {
            code: 'INVALID_INPUT',
            message: `Leg "${leg.legId}" extraFlightMinutes (${String(extraFlightMinutes)}m) must be in [0, ${String(maxExtraMinutes)}m] for min block ${String(minBlockMinutes)}m`,
            details: {
              reason: 'EXTRA_FLIGHT_MINUTES_OUT_OF_RANGE',
              rotationId: rot.rotationId,
              legId: leg.legId,
              extraFlightMinutes,
              maxExtraMinutes,
              minBlockMinutes,
            },
          },
        };
      }

      const blockMinutes = minBlockMinutes + extraFlightMinutes;
      const departureOffsetMinutes = offsetMinutes;
      const arrivalOffsetMinutes = departureOffsetMinutes + blockMinutes;
      offsetMinutes = arrivalOffsetMinutes + leg.dwellAfterArrivalMinutes;

      compiledLegs.push({
        legId: leg.legId,
        serviceId: leg.serviceId,
        originId: service.originId,
        destinationId: service.destinationId,
        departureOffsetMinutes,
        arrivalOffsetMinutes,
        blockMinutes,
        dwellAfterArrivalMinutes: leg.dwellAfterArrivalMinutes,
      });
    }

    if (offsetMinutes >= MINUTES_PER_WEEK) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: `Rotation "${rot.rotationId}" duration (${String(offsetMinutes)}m) must be strictly less than one week (${String(MINUTES_PER_WEEK)}m)`,
          details: {
            reason: 'ROTATION_DURATION_EXCEEDS_WEEK',
            rotationId: rot.rotationId,
            totalOccupancyMinutes: offsetMinutes,
          },
        },
      };
    }

    const firstLeg = compiledLegs[0];
    const lastLeg = compiledLegs[compiledLegs.length - 1];
    if (!firstLeg || !lastLeg) {
      throw new Error('Unexpected empty compiledLegs');
    }

    compiledRotations.push({
      rotationId: rot.rotationId,
      departureMinuteOfWeek: rot.departureMinuteOfWeek,
      totalOccupancyMinutes: offsetMinutes,
      firstOriginId: firstLeg.originId,
      finalDestinationId: lastLeg.destinationId,
      legs: compiledLegs,
    });
  }

  // Split wrapped occupancy intervals across [0, 10080) and reject any overlap.
  const intervals: RingInterval[] = [];
  for (const rot of compiledRotations) {
    const start = rot.departureMinuteOfWeek;
    const end = start + rot.totalOccupancyMinutes;
    if (end <= MINUTES_PER_WEEK) {
      intervals.push({ start, end, rotationId: rot.rotationId });
    } else {
      intervals.push({ start, end: MINUTES_PER_WEEK, rotationId: rot.rotationId });
      intervals.push({ start: 0, end: end - MINUTES_PER_WEEK, rotationId: rot.rotationId });
    }
  }

  intervals.sort((a, b) => (a.start !== b.start ? a.start - b.start : a.end - b.end));
  for (let i = 0; i + 1 < intervals.length; i += 1) {
    const cur = intervals[i];
    const next = intervals[i + 1];
    if (cur && next && cur.end > next.start) {
      return {
        ok: false,
        error: {
          code: 'AIRCRAFT_BUSY',
          message: `Overlapping aircraft rotations on weekly ring: "${cur.rotationId}" and "${next.rotationId}"`,
          details: {
            reason: 'ROTATION_RING_OVERLAP',
            aircraftId: aircraft.id,
            rotationA: cur.rotationId,
            rotationB: next.rotationId,
          },
          params: { aircraftId: aircraft.id },
        },
      };
    }
  }

  // Sort compiled rotations in chronological ring order.
  compiledRotations.sort((a, b) =>
    a.departureMinuteOfWeek !== b.departureMinuteOfWeek
      ? a.departureMinuteOfWeek - b.departureMinuteOfWeek
      : compareCodepoint(a.rotationId, b.rotationId),
  );

  let maxBaseIdleMinutes = 0;

  if (requirePeriodicCycle) {
    for (let k = 0; k < compiledRotations.length; k += 1) {
      const curRot = compiledRotations[k];
      const nextRot = compiledRotations[(k + 1) % compiledRotations.length];
      if (!curRot || !nextRot) continue;

      if (curRot.finalDestinationId !== nextRot.firstOriginId) {
        return {
          ok: false,
          error: {
            code: 'SCHEDULE_TRANSITION',
            message: `Circular weekly location discontinuity between "${curRot.rotationId}" (${curRot.finalDestinationId}) and "${nextRot.rotationId}" (${nextRot.firstOriginId})`,
            details: {
              reason: 'CIRCULAR_LOCATION_DISCONTINUITY',
              aircraftId: aircraft.id,
              fromRotationId: curRot.rotationId,
              toRotationId: nextRot.rotationId,
              fromAirportId: curRot.finalDestinationId,
              toAirportId: nextRot.firstOriginId,
            },
          },
        };
      }

      // Intra-rotation base idle windows (dwell minus mandatory turnaround).
      for (let l = 0; l + 1 < curRot.legs.length; l += 1) {
        const leg = curRot.legs[l];
        if (leg && leg.destinationId === aircraft.maintenanceBaseId) {
          const idle = leg.dwellAfterArrivalMinutes - aircraftType.turnaroundMinutes;
          if (idle > maxBaseIdleMinutes) {
            maxBaseIdleMinutes = idle;
          }
        }
      }

      // Inter-rotation base idle window (final dwell minus turnaround + free inter-rotation gap, including wrap).
      const finalLeg = curRot.legs[curRot.legs.length - 1];
      if (finalLeg && finalLeg.destinationId === aircraft.maintenanceBaseId) {
        const curEnd = curRot.departureMinuteOfWeek + curRot.totalOccupancyMinutes;
        const nextStart =
          k + 1 < compiledRotations.length
            ? nextRot.departureMinuteOfWeek
            : nextRot.departureMinuteOfWeek + MINUTES_PER_WEEK;
        const freeGap = nextStart - curEnd;
        const idle = finalLeg.dwellAfterArrivalMinutes - aircraftType.turnaroundMinutes + freeGap;
        if (idle > maxBaseIdleMinutes) {
          maxBaseIdleMinutes = idle;
        }
      }
    }

    if (requireBaseMaintenanceWindow && maxBaseIdleMinutes < MIN_BASE_MAINTENANCE_MINUTES) {
      return {
        ok: false,
        error: {
          code: 'MAINTENANCE_WINDOW',
          message: `Aircraft "${aircraft.id}" schedule lacks a contiguous ${String(MIN_BASE_MAINTENANCE_MINUTES)}-minute idle window at base "${aircraft.maintenanceBaseId}" (max found: ${String(maxBaseIdleMinutes)}m)`,
          details: {
            reason: 'INSUFFICIENT_BASE_MAINTENANCE_WINDOW',
            aircraftId: aircraft.id,
            maintenanceBaseId: aircraft.maintenanceBaseId,
            maxBaseIdleMinutes,
            requiredMinutes: MIN_BASE_MAINTENANCE_MINUTES,
          },
        },
      };
    }
  }

  return {
    ok: true,
    value: {
      revisionId: revision.revisionId,
      effectiveFromMinute: revision.effectiveFromMinute,
      rotations: compiledRotations,
      maxBaseIdleMinutes,
    },
  };
}

export function getOrderedAircraftRevisions(
  schedule: AircraftScheduleState | undefined,
): ScheduleRevision[] {
  if (!schedule) {
    return [];
  }
  const all: ScheduleRevision[] = [];
  if (schedule.activeRevision) {
    all.push(schedule.activeRevision);
  }
  const sortedPending = [...schedule.pendingRevisions].sort((a, b) =>
    a.effectiveFromMinute !== b.effectiveFromMinute
      ? a.effectiveFromMinute - b.effectiveFromMinute
      : compareCodepoint(a.revisionId, b.revisionId),
  );
  all.push(...sortedPending);
  return all;
}

export function findGoverningRevisionForStart(
  orderedRevisions: readonly ScheduleRevision[],
  rotationStartMinute: number,
): ScheduleRevision | null {
  let governing: ScheduleRevision | null = null;
  for (const rev of orderedRevisions) {
    if (rev.effectiveFromMinute <= rotationStartMinute) {
      governing = rev;
    } else {
      break;
    }
  }
  return governing;
}

function makeRotationInstanceKey(
  revisionId: RevisionId,
  rotationId: RotationId,
  startWeek: number,
): string {
  return `${revisionId}|${rotationId}|${String(startWeek)}`;
}

function findRevisionById(
  schedule: AircraftScheduleState | undefined,
  revisionId: RevisionId,
): ScheduleRevision | null {
  if (!schedule) {
    return null;
  }
  if (schedule.activeRevision?.revisionId === revisionId) {
    return schedule.activeRevision;
  }
  for (const pending of schedule.pendingRevisions) {
    if (pending.revisionId === revisionId) {
      return pending;
    }
  }
  for (const archived of schedule.archivedRevisions ?? []) {
    if (archived.revisionId === revisionId) {
      return archived;
    }
  }
  return null;
}

function materializeSingleRotationInstance(params: {
  readonly aircraft: AircraftState;
  readonly aircraftType: AircraftTypeFixture;
  readonly services: Readonly<Record<string, CommercialServiceState>>;
  readonly catalog: CatalogIndex;
  readonly revisionId: RevisionId;
  readonly rotation: RotationTemplate;
  readonly startWeek: number;
  readonly existingById: Readonly<Record<string, ScheduledLegState>>;
  readonly forceFrozen: boolean;
}): ScheduledLegState[] {
  const {
    aircraft,
    aircraftType,
    services,
    catalog,
    revisionId,
    rotation,
    startWeek,
    existingById,
    forceFrozen,
  } = params;
  const rotStart = startWeek * MINUTES_PER_WEEK + rotation.departureMinuteOfWeek;
  let cursor = rotStart;
  const result: ScheduledLegState[] = [];

  for (const leg of rotation.legs) {
    const occId = deriveOccurrenceId(revisionId, rotation.rotationId, leg.legId, startWeek);
    const service = services[leg.serviceId];
    const effectiveCapacity = resolveEffectiveLegSeatCapacity(
      aircraftType,
      aircraft.cabinConfig,
      service?.maxBoardedPassengers,
    );
    const existing = existingById[occId];
    if (existing) {
      if (forceFrozen) {
        result.push(existing.frozen ? existing : { ...existing, frozen: true });
      } else if (!existing.frozen && existing.reservedSeats === 0 && existing.capacity !== effectiveCapacity) {
        result.push({ ...existing, capacity: effectiveCapacity });
      } else {
        result.push(existing);
      }
      cursor = existing.arrivalMinute + existing.reservedDwellAfterArrivalMinutes;
      continue;
    }

    if (!service) {
      continue;
    }
    const distance = catalog.getPairDistanceMeters(service.originId, service.destinationId);
    const num = BigInt(distance) * 60n;
    const den = BigInt(aircraftType.cruiseKmh) * 1_000n;
    const minBlockMinutes = Number((num + den - 1n) / den + 20n);
    const extraFlightMinutes = leg.extraFlightMinutes ?? 0;
    const blockMinutes = minBlockMinutes + extraFlightMinutes;
    const depMinute = cursor;
    const arrMinute = depMinute + blockMinutes;
    cursor = arrMinute + leg.dwellAfterArrivalMinutes;

    result.push({
      id: occId,
      rotationId: rotation.rotationId,
      revisionId,
      legId: leg.legId,
      absoluteRotationStartWeek: startWeek,
      serviceId: leg.serviceId,
      aircraftId: aircraft.id,
      operatingAirlineId: aircraft.ownerAirlineId,
      originId: service.originId,
      destinationId: service.destinationId,
      departureMinute: asSimMinute(depMinute),
      arrivalMinute: asSimMinute(arrMinute),
      reservedDwellAfterArrivalMinutes: leg.dwellAfterArrivalMinutes,
      capacity: effectiveCapacity,
      reservedSeats: 0,
      frozen: forceFrozen,
    });
  }

  return result;
}

const EMPTY_AIRCRAFT_OCCURRENCES: readonly ScheduledLegState[] = [];
const occurrencesByAircraftCache = new WeakMap<
  WorldState['occurrences'],
  ReadonlyMap<AircraftId, readonly ScheduledLegState[]>
>();

/**
 * Memoizes a per-aircraft occurrence index on the immutable `WorldState.occurrences` record via
 * `WeakMap` so multi-aircraft validation, slot checks, and timeline materialization scale in
 * `O(|fleet| + |occurrences|)` instead of `O(|fleet| * |occurrences|)` at Tier M / Tier L.
 */
export function getOccurrencesForAircraft(
  occurrences: WorldState['occurrences'],
  aircraftId: AircraftId,
): readonly ScheduledLegState[] {
  let byAircraft = occurrencesByAircraftCache.get(occurrences);
  if (!byAircraft) {
    const built = new Map<AircraftId, ScheduledLegState[]>();
    for (const occ of Object.values(occurrences)) {
      let bucket = built.get(occ.aircraftId);
      if (!bucket) {
        bucket = [];
        built.set(occ.aircraftId, bucket);
      }
      bucket.push(occ);
    }
    byAircraft = built;
    occurrencesByAircraftCache.set(occurrences, byAircraft);
  }
  return byAircraft.get(aircraftId) ?? EMPTY_AIRCRAFT_OCCURRENCES;
}

/**
 * Collects all rotation instances on an aircraft that are frozen/committed
 * (any leg frozen, reservedSeats > 0, or already departed before committedBeforeMinute).
 * Preserves all legs of each frozen rotation in full, reconstructing unmaterialized tail legs
 * from retained revisions if necessary.
 */
export function collectRetainedFrozenOccurrences(params: {
  readonly state: WorldState;
  readonly aircraftId: AircraftId;
  readonly catalog: CatalogIndex;
  readonly committedBeforeMinute?: number;
}): {
  readonly frozenRotationKeys: ReadonlySet<string>;
  readonly occurrencesById: ReadonlyMap<OccurrenceId, ScheduledLegState>;
} {
  const { state, aircraftId, catalog } = params;
  const committedBefore = params.committedBeforeMinute ?? state.clock.simMinute;
  const aircraft = state.fleet[aircraftId];
  const frozenRotationKeys = new Set<string>();
  const groupedExisting = new Map<string, ScheduledLegState[]>();

  for (const occ of getOccurrencesForAircraft(state.occurrences, aircraftId)) {
    const key = makeRotationInstanceKey(occ.revisionId, occ.rotationId, occ.absoluteRotationStartWeek);
    const bucket = groupedExisting.get(key) ?? [];
    bucket.push(occ);
    groupedExisting.set(key, bucket);

    if (occ.frozen || occ.reservedSeats > 0 || occ.departureMinute < committedBefore) {
      frozenRotationKeys.add(key);
    }
  }

  const occurrencesById = new Map<OccurrenceId, ScheduledLegState>();
  if (!aircraft) {
    return { frozenRotationKeys, occurrencesById };
  }
  const aircraftType = catalog.aircraftTypes.get(aircraft.typeId);
  if (!aircraftType) {
    return { frozenRotationKeys, occurrencesById };
  }
  const schedule = state.schedules[aircraftId];

  const isRealtime = resolveWorldClockMode(state.settings) === 'realtime';

  for (const key of frozenRotationKeys) {
    const existingGroup = groupedExisting.get(key) ?? [];
    const sample = existingGroup[0];
    if (!sample) continue;

    const isArchivedRevision =
      schedule?.activeRevision?.revisionId !== sample.revisionId &&
      !(schedule?.pendingRevisions.some((r) => r.revisionId === sample.revisionId) ?? false);

    const rev =
      isRealtime && (isArchivedRevision || sample.isFerry === true)
        ? null
        : findRevisionById(schedule, sample.revisionId);
    const rot = rev?.rotations.find((r) => r.rotationId === sample.rotationId);

    if (rot) {
      const fullLegs = materializeSingleRotationInstance({
        aircraft,
        aircraftType,
        services: state.services,
        catalog,
        revisionId: sample.revisionId,
        rotation: rot,
        startWeek: sample.absoluteRotationStartWeek,
        existingById: state.occurrences,
        forceFrozen: true,
      });
      for (const leg of fullLegs) {
        occurrencesById.set(leg.id, leg);
      }
    } else {
      for (const leg of existingGroup) {
        occurrencesById.set(leg.id, leg.frozen ? leg : { ...leg, frozen: true });
      }
    }
  }

  return { frozenRotationKeys, occurrencesById };
}

/**
 * Materializes ScheduledLegState occurrences for one aircraft across [fromMinute, toMinute).
 * - Preserves all frozen/committed rotation instances with their exact OccurrenceIds.
 * - Uses the revision governing each rotation's start minute.
 * - When includeCarryIn is true, includes legs from earlier rotations whose flight or ground
 *   occupancy overlaps [fromMinute, toMinute).
 */
export function materializeAircraftOccurrences(params: {
  readonly state: WorldState;
  readonly aircraftId: AircraftId;
  readonly catalog: CatalogIndex;
  readonly fromMinute: number;
  readonly toMinute: number;
  readonly includeCarryIn?: boolean;
  readonly committedBeforeMinute?: number;
}): ScheduledLegState[] {
  const { state, aircraftId, catalog, fromMinute, toMinute } = params;
  const includeCarryIn = params.includeCarryIn ?? false;

  if (toMinute <= fromMinute) {
    return [];
  }

  const aircraft = state.fleet[aircraftId];
  if (!aircraft) {
    return [];
  }
  const aircraftType = catalog.aircraftTypes.get(aircraft.typeId);
  if (!aircraftType) {
    return [];
  }

  const { frozenRotationKeys, occurrencesById: frozenById } = collectRetainedFrozenOccurrences({
    state,
    aircraftId,
    catalog,
    ...(params.committedBeforeMinute !== undefined
      ? { committedBeforeMinute: params.committedBeforeMinute }
      : {}),
  });

  const collected = new Map<OccurrenceId, ScheduledLegState>();

  for (const frozenOcc of frozenById.values()) {
    const inWindow = includeCarryIn
      ? frozenOcc.departureMinute < toMinute &&
        frozenOcc.arrivalMinute + frozenOcc.reservedDwellAfterArrivalMinutes > fromMinute
      : frozenOcc.departureMinute >= fromMinute && frozenOcc.departureMinute < toMinute;
    if (inWindow) {
      collected.set(frozenOcc.id, frozenOcc);
    }
  }

  if (aircraft.lifecycle === 'sold') {
    return [...collected.values()].sort(compareOccurrences);
  }

  const schedule = state.schedules[aircraftId];
  const orderedRevisions = getOrderedAircraftRevisions(schedule);
  if (orderedRevisions.length === 0) {
    return [...collected.values()].sort(compareOccurrences);
  }

  const scanStartMinute = Math.max(0, fromMinute - MINUTES_PER_WEEK);
  const startWeek = floorDiv(scanStartMinute, MINUTES_PER_WEEK);
  const endWeek = floorDiv(Math.max(0, toMinute - 1), MINUTES_PER_WEEK);

  for (let week = startWeek; week <= endWeek; week += 1) {
    for (const rev of orderedRevisions) {
      for (const rot of rev.rotations) {
        const rotStart = week * MINUTES_PER_WEEK + rot.departureMinuteOfWeek;
        if (rotStart >= toMinute) {
          continue;
        }
        const rotKey = makeRotationInstanceKey(rev.revisionId, rot.rotationId, week);
        if (frozenRotationKeys.has(rotKey)) {
          continue;
        }
        if (aircraft.retirementEffectiveMinute !== null && rotStart >= aircraft.retirementEffectiveMinute) {
          continue;
        }
        const governing = findGoverningRevisionForStart(orderedRevisions, rotStart);
        if (!governing || governing.revisionId !== rev.revisionId) {
          continue;
        }

        const legs = materializeSingleRotationInstance({
          aircraft,
          aircraftType,
          services: state.services,
          catalog,
          revisionId: rev.revisionId,
          rotation: rot,
          startWeek: week,
          existingById: state.occurrences,
          forceFrozen: false,
        });

        for (const leg of legs) {
          const inWindow = includeCarryIn
            ? leg.departureMinute < toMinute &&
              leg.arrivalMinute + leg.reservedDwellAfterArrivalMinutes > fromMinute
            : leg.departureMinute >= fromMinute && leg.departureMinute < toMinute;
          if (inWindow) {
            collected.set(leg.id, leg);
          }
        }
      }
    }
  }

  return [...collected.values()].sort(compareOccurrences);
}

export function compareOccurrences(a: ScheduledLegState, b: ScheduledLegState): number {
  if (a.departureMinute !== b.departureMinute) {
    return a.departureMinute - b.departureMinute;
  }
  if (a.arrivalMinute !== b.arrivalMinute) {
    return a.arrivalMinute - b.arrivalMinute;
  }
  return compareCodepoint(a.id, b.id);
}

interface IdleGroundWindow {
  readonly airportId: AirportId;
  readonly startMinute: number;
  readonly endMinute: number;
}

/**
 * Validates an aircraft's complete staggered revision timeline across transitions:
 * 1. Compiles every revision (requiring periodic ring continuity + 420m maintenance on any
 *    revision whose active regime spans >= 10,080 minutes or is the final recurring revision).
 * 2. Materializes the full bridge timeline from [boundaryMinute - 10,080, maxEffective + 20,160)
 *    including frozen rotations and carry-in legs.
 * 3. Verifies initial airport location, pairwise airport continuity, non-overlapping turnaround
 *    and reserved final dwell across every transition boundary, final base location for empty/retiring
 *    schedules, and contiguous >= 420-minute base maintenance across every transition week.
 */
export function validateAircraftTimelineTransitions(params: {
  readonly state: WorldState;
  readonly aircraftId: AircraftId;
  readonly nextBoundaryMinute: SimMinute;
  readonly catalog: CatalogIndex;
}): ValidationResult<{ readonly maxRotationDurationMinutes: number }> {
  const { state, aircraftId, nextBoundaryMinute, catalog } = params;
  const aircraft = state.fleet[aircraftId];
  if (!aircraft) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Unknown aircraft "${aircraftId}"`,
      },
    };
  }
  if (aircraft.lifecycle === 'sold') {
    return { ok: true, value: { maxRotationDurationMinutes: 0 } };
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

  const schedule = state.schedules[aircraftId];
  const orderedRevisions = getOrderedAircraftRevisions(schedule);
  const enforceBaseMaintenanceWindow = requiresWeeklyBaseMaintenanceWindow(state);
  let maxRotationDurationMinutes = 0;

  for (let i = 0; i < orderedRevisions.length; i += 1) {
    const rev = orderedRevisions[i];
    if (!rev) continue;
    const nextRev = orderedRevisions[i + 1];
    const regimeEnd = nextRev ? nextRev.effectiveFromMinute : Number.POSITIVE_INFINITY;

    // A revision superseded at or before nextBoundaryMinute only contributes historical/frozen carry-in legs.
    const activeAfterBoundary = regimeEnd > nextBoundaryMinute;
    const regimeStart = Math.max(rev.effectiveFromMinute, nextBoundaryMinute);
    const requirePeriodicCycle =
      activeAfterBoundary &&
      rev.rotations.length > 0 &&
      (!Number.isFinite(regimeEnd) || regimeEnd - regimeStart >= MINUTES_PER_WEEK);

    const compiled = validateCircularScheduleRevision({
      aircraft,
      aircraftType,
      services: state.services,
      catalog,
      revision: rev,
      requirePeriodicCycle,
      requireBaseMaintenanceWindow: enforceBaseMaintenanceWindow,
    });
    if (!compiled.ok) {
      return compiled;
    }
    for (const rot of compiled.value.rotations) {
      if (rot.totalOccupancyMinutes > maxRotationDurationMinutes) {
        maxRotationDurationMinutes = rot.totalOccupancyMinutes;
      }
    }
  }

  let maxEffective = Number(nextBoundaryMinute);
  for (const rev of orderedRevisions) {
    if (rev.effectiveFromMinute > maxEffective) {
      maxEffective = rev.effectiveFromMinute;
    }
  }
  if (aircraft.retirementEffectiveMinute !== null && aircraft.retirementEffectiveMinute > maxEffective) {
    maxEffective = aircraft.retirementEffectiveMinute;
  }

  const rebaseFloor = aircraft.rebasedAtMinute !== undefined ? Number(aircraft.rebasedAtMinute) : 0;
  const scanStart = Math.max(0, nextBoundaryMinute - MINUTES_PER_WEEK, rebaseFloor);
  const scanEnd = maxEffective + 2 * MINUTES_PER_WEEK;

  const legs = materializeAircraftOccurrences({
    state,
    aircraftId,
    catalog,
    fromMinute: scanStart,
    toMinute: scanEnd,
    includeCarryIn: true,
    committedBeforeMinute: nextBoundaryMinute,
  }).filter((occ) => occ.departureMinute >= rebaseFloor);

  const firstLeg = legs[0];
  if (firstLeg && firstLeg.departureMinute >= nextBoundaryMinute) {
    let latestPriorOcc: ScheduledLegState | null = null;
    for (const occ of getOccurrencesForAircraft(state.occurrences, aircraftId)) {
      if (occ.departureMinute >= rebaseFloor && occ.departureMinute < firstLeg.departureMinute) {
        if (!latestPriorOcc || occ.arrivalMinute > latestPriorOcc.arrivalMinute) {
          latestPriorOcc = occ;
        }
      }
    }

    if (latestPriorOcc) {
      const priorRequiredGround = Math.max(
        aircraftType.turnaroundMinutes,
        latestPriorOcc.reservedDwellAfterArrivalMinutes,
      );
      if (latestPriorOcc.arrivalMinute + priorRequiredGround > firstLeg.departureMinute) {
        return {
          ok: false,
          error: {
            code: 'SCHEDULE_TRANSITION',
            message: `Aircraft "${aircraftId}" prior flight "${latestPriorOcc.id}" occupies through minute ${String(latestPriorOcc.arrivalMinute + priorRequiredGround)} before "${firstLeg.id}" departs at ${String(firstLeg.departureMinute)}`,
            details: {
              reason: 'TRANSITION_OVERLAP_OR_TURNAROUND',
              aircraftId,
              fromOccurrenceId: latestPriorOcc.id,
              toOccurrenceId: firstLeg.id,
            },
          },
        };
      }
      if (latestPriorOcc.destinationId !== firstLeg.originId) {
        return {
          ok: false,
          error: {
            code: 'SCHEDULE_TRANSITION',
            message: `Aircraft "${aircraftId}" prior flight landed at "${latestPriorOcc.destinationId}" but next flight departs "${firstLeg.originId}"`,
            details: {
              reason: 'TRANSITION_LOCATION_DISCONTINUITY',
              aircraftId,
              fromAirportId: latestPriorOcc.destinationId,
              toAirportId: firstLeg.originId,
            },
          },
        };
      }
    } else {
      if (firstLeg.departureMinute < aircraft.groundOccupancyUntilMinute) {
        return {
          ok: false,
          error: {
            code: 'AIRCRAFT_BUSY',
            message: `Aircraft "${aircraftId}" has outstanding ground occupancy until minute ${String(aircraft.groundOccupancyUntilMinute)}`,
            params: { aircraftId },
          },
        };
      }
      if (firstLeg.originId !== aircraft.currentAirportId) {
        return {
          ok: false,
          error: {
            code: 'SCHEDULE_TRANSITION',
            message: `Aircraft "${aircraftId}" is at "${aircraft.currentAirportId}" but first scheduled flight departs "${firstLeg.originId}"`,
            details: {
              reason: 'INITIAL_LOCATION_MISMATCH',
              aircraftId,
              currentAirportId: aircraft.currentAirportId,
              departureOriginId: firstLeg.originId,
            },
          },
        };
      }
    }
  }

  // Pairwise continuity & non-overlapping ground occupancy across all materialized legs.
  for (let i = 0; i + 1 < legs.length; i += 1) {
    const cur = legs[i];
    const next = legs[i + 1];
    if (!cur || !next) continue;

    const sameRotationInstance =
      cur.revisionId === next.revisionId &&
      cur.rotationId === next.rotationId &&
      cur.absoluteRotationStartWeek === next.absoluteRotationStartWeek;

    const requiredGround = sameRotationInstance
      ? cur.reservedDwellAfterArrivalMinutes
      : Math.max(aircraftType.turnaroundMinutes, cur.reservedDwellAfterArrivalMinutes);

    if (cur.arrivalMinute + requiredGround > next.departureMinute) {
      return {
        ok: false,
        error: {
          code: 'SCHEDULE_TRANSITION',
          message: `Schedule transition conflict on "${aircraftId}": leg "${cur.id}" occupies through minute ${String(cur.arrivalMinute + requiredGround)} but "${next.id}" departs at ${String(next.departureMinute)}`,
          details: {
            reason: 'TRANSITION_OVERLAP_OR_TURNAROUND',
            aircraftId,
            fromOccurrenceId: cur.id,
            toOccurrenceId: next.id,
            occupiedUntilMinute: cur.arrivalMinute + requiredGround,
            nextDepartureMinute: next.departureMinute,
          },
        },
      };
    }

    if (cur.destinationId !== next.originId) {
      return {
        ok: false,
        error: {
          code: 'SCHEDULE_TRANSITION',
          message: `Location discontinuity on "${aircraftId}" between "${cur.id}" (arrives ${cur.destinationId}) and "${next.id}" (departs ${next.originId})`,
          details: {
            reason: 'TRANSITION_LOCATION_DISCONTINUITY',
            aircraftId,
            fromOccurrenceId: cur.id,
            toOccurrenceId: next.id,
            fromAirportId: cur.destinationId,
            toAirportId: next.originId,
          },
        },
      };
    }
  }

  // Check final empty-revision / retirement base location invariant.
  const finalRevision = orderedRevisions[orderedRevisions.length - 1] ?? null;
  if (
    (!finalRevision || finalRevision.rotations.length === 0) &&
    aircraft.pendingTransition?.trigger !== 'ferry_after_touchdown'
  ) {
    const lastLeg = legs[legs.length - 1];
    const finalAirportId = lastLeg ? lastLeg.destinationId : aircraft.currentAirportId;
    if (finalAirportId !== aircraft.maintenanceBaseId) {
      return {
        ok: false,
        error: {
          code: 'SCHEDULE_TRANSITION',
          message: `Aircraft "${aircraftId}" ends on an empty/retirement schedule at "${finalAirportId}" instead of maintenance base "${aircraft.maintenanceBaseId}"`,
          details: {
            reason: 'FINAL_LOCATION_NOT_AT_BASE',
            aircraftId,
            finalAirportId,
            maintenanceBaseId: aircraft.maintenanceBaseId,
          },
        },
      };
    }
  }

  // Build contiguous idle ground windows (excluding turnaround) across [scanStart, scanEnd)
  // and verify >= 420m base maintenance across every transition week when legacy weekly mode applies.
  if (enforceBaseMaintenanceWindow) {
    const idleWindows: IdleGroundWindow[] = [];
    if (legs.length === 0) {
      const idleStart = Math.max(scanStart, aircraft.groundOccupancyUntilMinute);
      if (scanEnd > idleStart) {
        idleWindows.push({
          airportId: aircraft.currentAirportId,
          startMinute: idleStart,
          endMinute: scanEnd,
        });
      }
    } else {
      const first = legs[0];
      if (first) {
        const hasEarlierStoredLeg = getOccurrencesForAircraft(state.occurrences, aircraftId).some(
          (occ) => occ.departureMinute >= rebaseFloor && occ.departureMinute < first.departureMinute,
        );
        if (!hasEarlierStoredLeg) {
          const preStart = Math.max(scanStart, aircraft.groundOccupancyUntilMinute);
          if (first.departureMinute > preStart) {
            idleWindows.push({
              airportId: aircraft.currentAirportId,
              startMinute: preStart,
              endMinute: first.departureMinute,
            });
          }
        }
      }

      for (let i = 0; i + 1 < legs.length; i += 1) {
        const cur = legs[i];
        const next = legs[i + 1];
        if (!cur || !next) continue;
        const idleStart = cur.arrivalMinute + aircraftType.turnaroundMinutes;
        if (next.departureMinute > idleStart) {
          idleWindows.push({
            airportId: cur.destinationId,
            startMinute: idleStart,
            endMinute: next.departureMinute,
          });
        }
      }

      const last = legs[legs.length - 1];
      if (last) {
        const postStart = last.arrivalMinute + aircraftType.turnaroundMinutes;
        if (scanEnd > postStart) {
          idleWindows.push({
            airportId: last.destinationId,
            startMinute: postStart,
            endMinute: scanEnd,
          });
        }
      }
    }

    const qualifiedBaseWindows = idleWindows.filter(
      (w) =>
        w.airportId === aircraft.maintenanceBaseId &&
        w.endMinute - w.startMinute >= MIN_BASE_MAINTENANCE_MINUTES,
    );

    const firstCheckWeek = floorDiv(nextBoundaryMinute, MINUTES_PER_WEEK);
    const lastCheckWeek = floorDiv(maxEffective, MINUTES_PER_WEEK) + 1;

    for (let week = firstCheckWeek; week <= lastCheckWeek; week += 1) {
      const weekStart = week * MINUTES_PER_WEEK;
      const weekEnd = weekStart + MINUTES_PER_WEEK;
      const overlapping = qualifiedBaseWindows.filter(
        (w) => w.startMinute < weekEnd && w.endMinute > weekStart,
      );
      if (overlapping.length === 0) {
        return {
          ok: false,
          error: {
            code: 'MAINTENANCE_WINDOW',
            message: `Aircraft "${aircraftId}" lacks a contiguous ${String(MIN_BASE_MAINTENANCE_MINUTES)}-minute idle window at base "${aircraft.maintenanceBaseId}" during transition week ${String(week)}`,
            details: {
              reason: 'TRANSITION_WEEK_MAINTENANCE_MISSING',
              aircraftId,
              week,
              maintenanceBaseId: aircraft.maintenanceBaseId,
            },
          },
        };
      }

      // Prevent a single <840m boundary-straddling window from serving two consecutive full weeks alone.
      if (week < lastCheckWeek) {
        const twoWeekEnd = weekEnd + MINUTES_PER_WEEK;
        const twoWeekOverlapping = qualifiedBaseWindows.filter(
          (w) => w.startMinute < twoWeekEnd && w.endMinute > weekStart,
        );
        const hasTwoDistinct = twoWeekOverlapping.length >= 2;
        const hasDoubleLength = twoWeekOverlapping.some(
          (w) => w.endMinute - w.startMinute >= 2 * MIN_BASE_MAINTENANCE_MINUTES,
        );
        if (!hasTwoDistinct && !hasDoubleLength) {
          return {
            ok: false,
            error: {
              code: 'MAINTENANCE_WINDOW',
              message: `Aircraft "${aircraftId}" shares a single straddling maintenance window across consecutive weeks ${String(week)} and ${String(week + 1)}`,
              details: {
                reason: 'STRADDLING_SINGLE_MAINTENANCE_WINDOW',
                aircraftId,
                week,
              },
            },
          };
        }
      }
    }
  }

  return { ok: true, value: { maxRotationDurationMinutes } };
}

export interface UnfrozenTransitionInfo {
  readonly earliestEffectiveMinute: SimMinute;
  readonly committedOccupancyEndMinute: SimMinute;
  readonly airportAtEarliestMinute: AirportId;
}

/**
 * Computes the earliest safe unfrozen transition minute for an aircraft at or after nextBoundaryMinute,
 * accounting for all frozen/committed rotations, turnaround / reserved final dwell, and ground occupancy.
 * When proposedRotations are provided, advances further if needed until physical location continuity
 * and transition maintenance are satisfied.
 */
export function computeEarliestUnfrozenTransitionMinute(params: {
  readonly state: WorldState;
  readonly aircraftId: AircraftId;
  readonly nextBoundaryMinute: SimMinute;
  readonly catalog: CatalogIndex;
  readonly proposedRotations?: readonly RotationTemplate[];
}): UnfrozenTransitionInfo {
  const { state, aircraftId, nextBoundaryMinute, catalog } = params;
  const aircraft = state.fleet[aircraftId];
  if (!aircraft) {
    throw new RangeError(`Unknown aircraft "${aircraftId}"`);
  }
  const aircraftType = catalog.aircraftTypes.get(aircraft.typeId);
  if (!aircraftType) {
    throw new RangeError(`Unknown aircraftType "${aircraft.typeId}"`);
  }

  const { occurrencesById } = collectRetainedFrozenOccurrences({
    state,
    aircraftId,
    catalog,
    committedBeforeMinute: nextBoundaryMinute,
  });

  let committedEnd = Math.max(Number(nextBoundaryMinute), Number(aircraft.groundOccupancyUntilMinute));
  let latestFrozenLeg: ScheduledLegState | null = null;

  for (const occ of occurrencesById.values()) {
    const safeEnd = occ.arrivalMinute + Math.max(aircraftType.turnaroundMinutes, occ.reservedDwellAfterArrivalMinutes);
    if (safeEnd > committedEnd) {
      committedEnd = safeEnd;
    }
    if (!latestFrozenLeg || occ.arrivalMinute > latestFrozenLeg.arrivalMinute) {
      latestFrozenLeg = occ;
    }
  }

  const rebaseFloor = aircraft.rebasedAtMinute !== undefined ? Number(aircraft.rebasedAtMinute) : 0;

  // Determine where the aircraft is located at committedEnd under current schedule if no new rotations intervened.
  const priorLegs = materializeAircraftOccurrences({
    state,
    aircraftId,
    catalog,
    fromMinute: Math.max(0, committedEnd - 2 * MINUTES_PER_WEEK, rebaseFloor),
    toMinute: committedEnd,
    includeCarryIn: true,
    committedBeforeMinute: nextBoundaryMinute,
  }).filter((occ) => occ.departureMinute >= rebaseFloor && occ.departureMinute < committedEnd);

  let effectiveBase = committedEnd;
  let airportAtBase = aircraft.currentAirportId;
  const lastPrior =
    priorLegs[priorLegs.length - 1] ??
    (latestFrozenLeg && latestFrozenLeg.departureMinute >= rebaseFloor ? latestFrozenLeg : null);
  if (lastPrior) {
    const endWithGround =
      lastPrior.arrivalMinute +
      Math.max(aircraftType.turnaroundMinutes, lastPrior.reservedDwellAfterArrivalMinutes);
    if (endWithGround > effectiveBase) {
      effectiveBase = endWithGround;
    }
    airportAtBase = lastPrior.destinationId;
  }

  if (!params.proposedRotations) {
    return {
      earliestEffectiveMinute: asSimMinute(effectiveBase),
      committedOccupancyEndMinute: asSimMinute(committedEnd),
      airportAtEarliestMinute: airportAtBase,
    };
  }

  // When a specific proposed rotation set is supplied, probe candidate cutoffs starting at effectiveBase
  // (checking effectiveBase plus post-arrival safe boundaries over the next week) for full transition validity.
  const candidates = new Set<number>([effectiveBase]);
  const probeWindowLegs = materializeAircraftOccurrences({
    state,
    aircraftId,
    catalog,
    fromMinute: effectiveBase,
    toMinute: effectiveBase + MINUTES_PER_WEEK,
    includeCarryIn: true,
    committedBeforeMinute: nextBoundaryMinute,
  });
  for (const leg of probeWindowLegs) {
    const afterLeg =
      leg.arrivalMinute + Math.max(aircraftType.turnaroundMinutes, leg.reservedDwellAfterArrivalMinutes);
    if (afterLeg >= effectiveBase) {
      candidates.add(afterLeg);
    }
  }
  const nextWeekBoundary = (floorDiv(effectiveBase, MINUTES_PER_WEEK) + 1) * MINUTES_PER_WEEK;
  candidates.add(nextWeekBoundary);

  const sortedCandidates = [...candidates].sort((a, b) => a - b);
  const currentSchedule = state.schedules[aircraftId];

  for (const candidateMinute of sortedCandidates) {
    const probeRevision: ScheduleRevision = {
      revisionId: '__probe_rev__' as RevisionId,
      effectiveFromMinute: candidateMinute,
      rotations: [...params.proposedRotations],
    };
    const retainedPending = (currentSchedule?.pendingRevisions ?? []).filter(
      (r) => r.effectiveFromMinute < candidateMinute,
    );
    const probeState: WorldState = {
      ...state,
      schedules: {
        ...state.schedules,
        [aircraftId]: {
          aircraftId,
          activeRevision: currentSchedule?.activeRevision ?? null,
          pendingRevisions: [...retainedPending, probeRevision],
          ...(currentSchedule?.archivedRevisions
            ? { archivedRevisions: currentSchedule.archivedRevisions }
            : {}),
        },
      },
    };
    const check = validateAircraftTimelineTransitions({
      state: probeState,
      aircraftId,
      nextBoundaryMinute,
      catalog,
    });
    if (check.ok) {
      const legsBefore = materializeAircraftOccurrences({
        state: probeState,
        aircraftId,
        catalog,
        fromMinute: Math.max(0, candidateMinute - 2 * MINUTES_PER_WEEK, rebaseFloor),
        toMinute: candidateMinute,
        includeCarryIn: true,
        committedBeforeMinute: nextBoundaryMinute,
      }).filter((l) => l.departureMinute >= rebaseFloor && l.departureMinute < candidateMinute);
      const lastBefore = legsBefore[legsBefore.length - 1];
      return {
        earliestEffectiveMinute: asSimMinute(candidateMinute),
        committedOccupancyEndMinute: asSimMinute(committedEnd),
        airportAtEarliestMinute: lastBefore ? lastBefore.destinationId : airportAtBase,
      };
    }
  }

  return {
    earliestEffectiveMinute: asSimMinute(effectiveBase),
    committedOccupancyEndMinute: asSimMinute(committedEnd),
    airportAtEarliestMinute: airportAtBase,
  };
}

/**
 * Helper used in service-discontinuation validation to test whether a revision active on
 * [regimeStart, regimeEnd) starts any rotation at or after cutoffMinute that references serviceId.
 */
export function revisionStartsServiceAtOrAfterCutoff(params: {
  readonly revision: ScheduleRevision;
  readonly regimeStartMinute: number;
  readonly regimeEndMinute: number; // may be Number.POSITIVE_INFINITY
  readonly cutoffMinute: number;
  readonly serviceId: ServiceId;
  readonly frozenRotationKeys: ReadonlySet<string>;
}): { readonly conflicts: boolean; readonly firstConflictMinute?: number } {
  const { revision, regimeStartMinute, regimeEndMinute, cutoffMinute, serviceId, frozenRotationKeys } =
    params;

  const windowStart = Math.max(regimeStartMinute, cutoffMinute);
  if (windowStart >= regimeEndMinute) {
    return { conflicts: false };
  }

  for (const rot of revision.rotations) {
    const usesService = rot.legs.some((leg) => leg.serviceId === serviceId);
    if (!usesService) {
      continue;
    }

    if (!Number.isFinite(regimeEndMinute)) {
      const offset = floorMod(rot.departureMinuteOfWeek - floorMod(windowStart, MINUTES_PER_WEEK), MINUTES_PER_WEEK);
      return { conflicts: true, firstConflictMinute: windowStart + offset };
    }

    const offset = floorMod(rot.departureMinuteOfWeek - floorMod(windowStart, MINUTES_PER_WEEK), MINUTES_PER_WEEK);
    let candidateStart = windowStart + offset;
    while (candidateStart < regimeEndMinute) {
      const week = floorDiv(candidateStart, MINUTES_PER_WEEK);
      const key = makeRotationInstanceKey(revision.revisionId, rot.rotationId, week);
      if (!frozenRotationKeys.has(key)) {
        return { conflicts: true, firstConflictMinute: candidateStart };
      }
      candidateStart += MINUTES_PER_WEEK;
    }
  }

  return { conflicts: false };
}
