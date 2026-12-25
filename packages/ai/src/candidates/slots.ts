import {
  MINUTES_PER_DAY,
  MINUTES_PER_WEEK,
  asRotationId,
  compareCodepoint,
  floorMod,
  requiresWeeklyBaseMaintenanceWindow,
  type AircraftId,
  type AircraftRef,
  type AircraftTypeFixture,
  type AirportFixture,
  type AirportId,
  type RotationLegTemplate,
  type RotationTemplate,
  type ServiceId,
  type SimMinute,
} from '@airline-tycoon/shared';
import {
  MIN_BASE_MAINTENANCE_MINUTES,
  SLOT_WINDOW_15_MINUTES,
  SLOT_WINDOW_60_MINUTES,
  computeLegBlockMinutes,
  getOrderedAircraftRevisions,
  type CatalogIndex,
  type CommercialServiceState,
  type WorldState,
} from '@airline-tycoon/simulation';

/**GAME_DESIGN.md §8 local departure anchors in minutes from midnight: 07:00, 09:30, 13:30, 17:30, 21:00. */
export const AI_LOCAL_DEPARTURE_ANCHOR_MINUTES = [420, 570, 810, 1_050, 1_260] as const;

export type AiSchedulePattern = 'daily' | 'weekday' | 'three-day';

export const AI_SCHEDULE_PATTERNS: readonly AiSchedulePattern[] = [
  'daily',
  'weekday',
  'three-day',
] as const;

export function getPatternLocalDays(
  pattern: AiSchedulePattern,
  alternateThreeDay = false,
): readonly number[] {
  switch (pattern) {
    case 'daily':
      return [0, 1, 2, 3, 4, 5, 6];
    case 'weekday':
      return [0, 1, 2, 3, 4];
    case 'three-day':
      return alternateThreeDay ? [1, 3, 5] : [0, 2, 4];
  }
}

export function localDayAndMinuteToUtcMinuteOfWeek(
  localDayIndex: number,
  localMinuteOfDay: number,
  utcOffsetMinutes: number,
): number {
  return floorMod(
    localDayIndex * MINUTES_PER_DAY + localMinuteOfDay - utcOffsetMinutes,
    MINUTES_PER_WEEK,
  );
}

export interface ProposedPhysicalLegSpec {
  readonly serviceId: ServiceId;
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly blockMinutes: number;
  readonly dwellAfterArrivalMinutes: number;
}

interface CompiledTailRotationSummary {
  readonly departureMinuteOfWeek: number;
  readonly totalOccupancyMinutes: number;
  readonly firstOriginId: AirportId;
  readonly finalDestinationId: AirportId;
  readonly legs: readonly ProposedPhysicalLegSpec[];
}

function buildShiftSearchOffsets(maxShiftMinutes: number): number[] {
  const offsets: number[] = [0];
  const fineLimit = Math.min(20, maxShiftMinutes);
  for (let delta = 1; delta <= fineLimit; delta += 1) {
    offsets.push(delta, -delta);
  }
  for (let delta = 25; delta <= maxShiftMinutes; delta += 5) {
    offsets.push(delta, -delta);
  }
  return offsets;
}

function compileExistingRotationSummary(params: {
  readonly rotation: RotationTemplate;
  readonly aircraftType: AircraftTypeFixture;
  readonly services: Readonly<Record<string, CommercialServiceState>>;
  readonly catalog: CatalogIndex;
}): CompiledTailRotationSummary | null {
  const { rotation, aircraftType, services, catalog } = params;
  const legs: ProposedPhysicalLegSpec[] = [];
  let totalOccupancy = 0;

  for (const leg of rotation.legs) {
    const svc = services[leg.serviceId];
    if (!svc) return null;
    const dist = catalog.getPairDistanceMeters(svc.originId, svc.destinationId);
    const blockMinutes = computeLegBlockMinutes(dist, aircraftType.cruiseKmh);
    legs.push({
      serviceId: leg.serviceId,
      originId: svc.originId,
      destinationId: svc.destinationId,
      blockMinutes,
      dwellAfterArrivalMinutes: leg.dwellAfterArrivalMinutes,
    });
    totalOccupancy += blockMinutes + leg.dwellAfterArrivalMinutes;
  }

  const first = legs[0];
  const last = legs[legs.length - 1];
  if (!first || !last) return null;

  return {
    departureMinuteOfWeek: rotation.departureMinuteOfWeek,
    totalOccupancyMinutes: totalOccupancy,
    firstOriginId: first.originId,
    finalDestinationId: last.destinationId,
    legs,
  };
}

function verifyTailRingAndMaintenance(params: {
  readonly rotations: readonly CompiledTailRotationSummary[];
  readonly turnaroundMinutes: number;
  readonly maintenanceBaseId: AirportId;
  readonly requireBaseMaintenanceWindow: boolean;
}): boolean {
  const { rotations, turnaroundMinutes, maintenanceBaseId, requireBaseMaintenanceWindow } = params;
  if (rotations.length === 0) {
    return true;
  }

  const intervals: { readonly start: number; readonly end: number }[] = [];
  for (const rot of rotations) {
    if (rot.totalOccupancyMinutes >= MINUTES_PER_WEEK) {
      return false;
    }
    const start = rot.departureMinuteOfWeek;
    const end = start + rot.totalOccupancyMinutes;
    if (end <= MINUTES_PER_WEEK) {
      intervals.push({ start, end });
    } else {
      intervals.push({ start, end: MINUTES_PER_WEEK });
      intervals.push({ start: 0, end: end - MINUTES_PER_WEEK });
    }
  }

  intervals.sort((a, b) => (a.start !== b.start ? a.start - b.start : a.end - b.end));
  for (let i = 0; i + 1 < intervals.length; i += 1) {
    const cur = intervals[i];
    const next = intervals[i + 1];
    if (cur && next && cur.end > next.start) {
      return false;
    }
  }

  const ordered = [...rotations].sort((a, b) => a.departureMinuteOfWeek - b.departureMinuteOfWeek);
  let maxBaseIdle = 0;

  for (let k = 0; k < ordered.length; k += 1) {
    const cur = ordered[k];
    const next = ordered[(k + 1) % ordered.length];
    if (!cur || !next) continue;

    if (cur.finalDestinationId !== next.firstOriginId) {
      return false;
    }

    if (!requireBaseMaintenanceWindow) {
      continue;
    }

    for (let l = 0; l + 1 < cur.legs.length; l += 1) {
      const leg = cur.legs[l];
      if (leg && leg.destinationId === maintenanceBaseId) {
        const idle = leg.dwellAfterArrivalMinutes - turnaroundMinutes;
        if (idle > maxBaseIdle) maxBaseIdle = idle;
      }
    }

    const finalLeg = cur.legs[cur.legs.length - 1];
    if (finalLeg && finalLeg.destinationId === maintenanceBaseId) {
      const curEnd = cur.departureMinuteOfWeek + cur.totalOccupancyMinutes;
      const nextStart =
        k + 1 < ordered.length
          ? next.departureMinuteOfWeek
          : next.departureMinuteOfWeek + MINUTES_PER_WEEK;
      const freeGap = nextStart - curEnd;
      const idle = finalLeg.dwellAfterArrivalMinutes - turnaroundMinutes + freeGap;
      if (idle > maxBaseIdle) maxBaseIdle = idle;
    }
  }

  return !requireBaseMaintenanceWindow || maxBaseIdle >= MIN_BASE_MAINTENANCE_MINUTES;
}

let ringSlotScratch = new Int32Array(2_048);
let ringAddedScratch = new Int32Array(64);

function checkRingMovementsWithinAirportCapacity(
  airport: AirportFixture,
  baseMovements: readonly number[],
  addedMovements: readonly number[],
): boolean {
  if (
    airport.runwayCount <= 0 ||
    airport.movementsPerHour <= 0 ||
    airport.movementsPer15Minutes <= 0
  ) {
    return false;
  }

  const baseLen = baseMovements.length;
  const addLen = addedMovements.length;
  const totalLen = baseLen + addLen;
  if (totalLen === 0) {
    return true;
  }

  if (ringSlotScratch.length < totalLen * 2) {
    ringSlotScratch = new Int32Array(Math.max(totalLen * 4, 4_096));
  }
  if (ringAddedScratch.length < addLen) {
    ringAddedScratch = new Int32Array(Math.max(addLen * 2, 128));
  }

  // Insertion-sort tiny `addedMovements` (1..14 elements) in-place in scratch buffer.
  for (let i = 0; i < addLen; i += 1) {
    const val = addedMovements[i] ?? 0;
    let j = i - 1;
    while (j >= 0 && (ringAddedScratch[j] ?? 0) > val) {
      ringAddedScratch[j + 1] = ringAddedScratch[j] ?? 0;
      j -= 1;
    }
    ringAddedScratch[j + 1] = val;
  }

  // Verify baseMovements is sorted ascending (always true from collectBackgroundAirportRingMovements).
  let baseSorted = true;
  for (let i = 1; i < baseLen; i += 1) {
    if ((baseMovements[i] ?? 0) < (baseMovements[i - 1] ?? 0)) {
      baseSorted = false;
      break;
    }
  }

  const doubled = ringSlotScratch;
  if (baseSorted) {
    let ib = 0;
    let ia = 0;
    let out = 0;
    while (ib < baseLen && ia < addLen) {
      const vb = baseMovements[ib] ?? 0;
      const va = ringAddedScratch[ia] ?? 0;
      if (vb <= va) {
        doubled[out] = vb;
        doubled[totalLen + out] = vb + MINUTES_PER_WEEK;
        ib += 1;
      } else {
        doubled[out] = va;
        doubled[totalLen + out] = va + MINUTES_PER_WEEK;
        ia += 1;
      }
      out += 1;
    }
    while (ib < baseLen) {
      const vb = baseMovements[ib] ?? 0;
      doubled[out] = vb;
      doubled[totalLen + out] = vb + MINUTES_PER_WEEK;
      ib += 1;
      out += 1;
    }
    while (ia < addLen) {
      const va = ringAddedScratch[ia] ?? 0;
      doubled[out] = va;
      doubled[totalLen + out] = va + MINUTES_PER_WEEK;
      ia += 1;
      out += 1;
    }
  } else {
    const merged = [...baseMovements, ...addedMovements].sort((a, b) => a - b);
    for (let i = 0; i < totalLen; i += 1) {
      const v = merged[i] ?? 0;
      doubled[i] = v;
      doubled[totalLen + i] = v + MINUTES_PER_WEEK;
    }
  }

  const doubledLen = totalLen * 2;
  let r60 = 0;
  let r15 = 0;

  for (let left = 0; left < totalLen; left += 1) {
    const start = doubled[left] ?? 0;

    while (r60 < doubledLen && (doubled[r60] ?? 0) < start + SLOT_WINDOW_60_MINUTES) {
      r60 += 1;
    }
    if (r60 - left > airport.movementsPerHour) {
      return false;
    }

    while (r15 < doubledLen && (doubled[r15] ?? 0) < start + SLOT_WINDOW_15_MINUTES) {
      r15 += 1;
    }
    if (r15 - left > airport.movementsPer15Minutes) {
      return false;
    }
  }

  return true;
}

interface IndexedAirportMovement {
  readonly aircraftId: AircraftId;
  readonly minuteOfWeek: number;
}

const ringMovementIndexCache = new WeakMap<
  WorldState,
  Map<string, ReadonlyMap<AirportId, readonly IndexedAirportMovement[]>>
>();

function getOrBuildWorldRingMovementIndex(
  state: WorldState,
  catalog: CatalogIndex,
  nextBoundaryMinute: SimMinute,
): ReadonlyMap<AirportId, readonly IndexedAirportMovement[]> {
  const key = `${catalog.cacheKey}|${String(nextBoundaryMinute)}`;
  let byKey = ringMovementIndexCache.get(state);
  const hit = byKey?.get(key);
  if (hit) {
    return hit;
  }

  const map = new Map<AirportId, IndexedAirportMovement[]>();
  const pushMov = (aptId: AirportId, aircraftId: AircraftId, minuteOfWeek: number): void => {
    let list = map.get(aptId);
    if (!list) {
      list = [];
      map.set(aptId, list);
    }
    list.push({ aircraftId, minuteOfWeek });
  };

  for (const acId of Object.keys(state.fleet).sort(compareCodepoint)) {
    const ac = state.fleet[acId];
    if (!ac || ac.lifecycle !== 'active' || ac.retirementEffectiveMinute !== null) {
      continue;
    }
    const acType = catalog.aircraftTypes.get(ac.typeId);
    if (!acType) continue;

    const orderedRevs = getOrderedAircraftRevisions(state.schedules[ac.id]);
    const finalRev = orderedRevs[orderedRevs.length - 1];
    if (!finalRev || finalRev.rotations.length === 0) continue;

    for (const rot of finalRev.rotations) {
      let cursor = rot.departureMinuteOfWeek;
      for (const leg of rot.legs) {
        const svc = state.services[leg.serviceId];
        if (!svc) continue;
        const dist = catalog.getPairDistanceMeters(svc.originId, svc.destinationId);
        const blockMinutes = computeLegBlockMinutes(dist, acType.cruiseKmh);
        pushMov(svc.originId, ac.id, floorMod(cursor, MINUTES_PER_WEEK));
        pushMov(svc.destinationId, ac.id, floorMod(cursor + blockMinutes, MINUTES_PER_WEEK));
        cursor += blockMinutes + leg.dwellAfterArrivalMinutes;
      }
    }
  }

  const weekStart = Number(nextBoundaryMinute);
  const weekEnd = weekStart + MINUTES_PER_WEEK;
  for (const occ of Object.values(state.occurrences)) {
    const ac = state.fleet[occ.aircraftId];
    if (!ac || (ac.lifecycle === 'active' && ac.retirementEffectiveMinute === null)) {
      continue;
    }
    if (Number(occ.departureMinute) >= weekStart && Number(occ.departureMinute) < weekEnd) {
      pushMov(occ.originId, occ.aircraftId, floorMod(Number(occ.departureMinute), MINUTES_PER_WEEK));
    }
    if (Number(occ.arrivalMinute) >= weekStart && Number(occ.arrivalMinute) < weekEnd) {
      pushMov(occ.destinationId, occ.aircraftId, floorMod(Number(occ.arrivalMinute), MINUTES_PER_WEEK));
    }
  }

  for (const list of map.values()) {
    list.sort((a, b) => a.minuteOfWeek - b.minuteOfWeek);
  }

  if (!byKey) {
    byKey = new Map();
    ringMovementIndexCache.set(state, byKey);
  }
  byKey.set(key, map);
  return map;
}

/**
 * Collects existing steady-state weekly ring movements (`[0, 10080)`) and transition-week frozen
 * movements at `touchedAirports` across all active non-sold aircraft in `state`, optionally excluding
 * `excludedAircraftId` (when rebuilding or augmenting that aircraft's own schedule).
 */
export function collectBackgroundAirportRingMovements(params: {
  readonly state: WorldState;
  readonly catalog: CatalogIndex;
  readonly touchedAirports: ReadonlySet<AirportId>;
  readonly nextBoundaryMinute: SimMinute;
  readonly excludedAircraftId?: AircraftId;
}): Map<AirportId, number[]> {
  const { state, catalog, touchedAirports, nextBoundaryMinute, excludedAircraftId } = params;
  const worldIndex = getOrBuildWorldRingMovementIndex(state, catalog, nextBoundaryMinute);
  const map = new Map<AirportId, number[]>();

  for (const aptId of touchedAirports) {
    const entries = worldIndex.get(aptId);
    if (!entries || entries.length === 0) {
      map.set(aptId, []);
      continue;
    }
    const times: number[] = [];
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (entry && entry.aircraftId !== excludedAircraftId) {
        times.push(entry.minuteOfWeek);
      }
    }
    map.set(aptId, times);
  }
  return map;
}

export interface NearestSlotProposalResult {
  readonly rotations: readonly RotationTemplate[];
  readonly totalAbsShiftMinutes: number;
  readonly maxSingleShiftMinutes: number;
}

/**
 * Non-destructive nearest-slot rotation proposer (GAME_DESIGN.md §8 & M3-A §4.1.4):
 * - Leaves all existing flights across all carriers and `existingKeptRotations` untouched.
 * - Shifts each proposed departure to the nearest feasible minute within `+-maxShiftMinutes`
 *   that satisfies rolling 60m (`C60`) and 15m (`C15`) airport slot capacities at every leg endpoint,
 *   circular non-overlapping aircraft occupancy, location continuity, and `>= 420`-minute contiguous
 *   maintenance base idle time.
 */
export function proposeNonDestructiveNearestSlotRotations(params: {
  readonly state: WorldState;
  readonly catalog: CatalogIndex;
  readonly aircraftRef: AircraftRef;
  readonly existingAircraftId?: AircraftId;
  readonly aircraftType: AircraftTypeFixture;
  readonly maintenanceBaseId: AirportId;
  readonly servicesWithDrafts: Readonly<Record<string, CommercialServiceState>>;
  readonly existingKeptRotations: readonly RotationTemplate[];
  readonly proposedLegSpecs: readonly ProposedPhysicalLegSpec[];
  readonly desiredUtcDepartures: readonly number[];
  readonly maxShiftMinutes: number;
  readonly rotationIdPrefix: string;
  readonly nextBoundaryMinute: SimMinute;
}): NearestSlotProposalResult | null {
  const {
    state,
    catalog,
    aircraftRef,
    existingAircraftId,
    aircraftType,
    maintenanceBaseId,
    servicesWithDrafts,
    existingKeptRotations,
    proposedLegSpecs,
    desiredUtcDepartures,
    maxShiftMinutes,
    rotationIdPrefix,
    nextBoundaryMinute,
  } = params;

  const firstSpec = proposedLegSpecs[0];
  const lastSpec = proposedLegSpecs[proposedLegSpecs.length - 1];
  if (!firstSpec || !lastSpec || desiredUtcDepartures.length === 0) {
    return null;
  }

  let singleRotationOccupancy = 0;
  for (const leg of proposedLegSpecs) {
    singleRotationOccupancy += leg.blockMinutes + leg.dwellAfterArrivalMinutes;
  }
  if (singleRotationOccupancy >= MINUTES_PER_WEEK) {
    return null;
  }

  const touchedAirports = new Set<AirportId>([maintenanceBaseId]);
  for (const leg of proposedLegSpecs) {
    touchedAirports.add(leg.originId);
    touchedAirports.add(leg.destinationId);
  }
  for (const kept of existingKeptRotations) {
    for (const leg of kept.legs) {
      const svc = servicesWithDrafts[leg.serviceId];
      if (svc) {
        touchedAirports.add(svc.originId);
        touchedAirports.add(svc.destinationId);
      }
    }
  }

  const workingAirportMovements = collectBackgroundAirportRingMovements({
    state,
    catalog,
    touchedAirports,
    nextBoundaryMinute,
    ...(existingAircraftId ? { excludedAircraftId: existingAircraftId } : {}),
  });

  const workingTailSummaries: CompiledTailRotationSummary[] = [];
  for (const kept of existingKeptRotations) {
    const compiled = compileExistingRotationSummary({
      rotation: kept,
      aircraftType,
      services: servicesWithDrafts,
      catalog,
    });
    if (!compiled) {
      return null;
    }
    workingTailSummaries.push(compiled);

    let cursor = kept.departureMinuteOfWeek;
    for (const leg of compiled.legs) {
      workingAirportMovements.get(leg.originId)?.push(floorMod(cursor, MINUTES_PER_WEEK));
      workingAirportMovements
        .get(leg.destinationId)
        ?.push(floorMod(cursor + leg.blockMinutes, MINUTES_PER_WEEK));
      cursor += leg.blockMinutes + leg.dwellAfterArrivalMinutes;
    }
  }
  for (const list of workingAirportMovements.values()) {
    list.sort((a, b) => a - b);
  }

  const shiftOffsets = buildShiftSearchOffsets(maxShiftMinutes);
  const addedTemplates: RotationTemplate[] = [];
  let totalAbsShiftMinutes = 0;
  let maxSingleShiftMinutes = 0;
  const requireBaseMaintenanceWindow = requiresWeeklyBaseMaintenanceWindow(state);

  const sortedDesired = [...desiredUtcDepartures].sort((a, b) => a - b);

  for (let idx = 0; idx < sortedDesired.length; idx += 1) {
    const desiredDep = sortedDesired[idx];
    if (desiredDep === undefined) continue;

    let acceptedDep: number | null = null;
    let acceptedShift = 0;
    let acceptedMovementsByAirport: Map<AirportId, number[]> | null = null;
    let acceptedSummary: CompiledTailRotationSummary | null = null;

    for (const shift of shiftOffsets) {
      const candidateDep = floorMod(desiredDep + shift, MINUTES_PER_WEEK);
      const candidateSummary: CompiledTailRotationSummary = {
        departureMinuteOfWeek: candidateDep,
        totalOccupancyMinutes: singleRotationOccupancy,
        firstOriginId: firstSpec.originId,
        finalDestinationId: lastSpec.destinationId,
        legs: proposedLegSpecs,
      };

      // 1. Check tail ring non-overlap, circular continuity, and (>= 420m base maintenance in legacy weekly mode).
      if (
        !verifyTailRingAndMaintenance({
          rotations: [...workingTailSummaries, candidateSummary],
          turnaroundMinutes: aircraftType.turnaroundMinutes,
          maintenanceBaseId,
          requireBaseMaintenanceWindow,
        })
      ) {
        continue;
      }

      // 2. Check rolling 60m and 15m airport slot capacities at all leg endpoints.
      const addedByAirport = new Map<AirportId, number[]>();
      let cursor = candidateDep;
      for (const leg of proposedLegSpecs) {
        const depMin = floorMod(cursor, MINUTES_PER_WEEK);
        const arrMin = floorMod(cursor + leg.blockMinutes, MINUTES_PER_WEEK);

        const depArr = addedByAirport.get(leg.originId) ?? [];
        depArr.push(depMin);
        addedByAirport.set(leg.originId, depArr);

        const arrArr = addedByAirport.get(leg.destinationId) ?? [];
        arrArr.push(arrMin);
        addedByAirport.set(leg.destinationId, arrArr);

        cursor += leg.blockMinutes + leg.dwellAfterArrivalMinutes;
      }

      let slotsValid = true;
      for (const [aptId, newMovements] of addedByAirport.entries()) {
        const airport = catalog.airports.get(aptId);
        if (!airport) {
          slotsValid = false;
          break;
        }
        const existingMovs = workingAirportMovements.get(aptId) ?? [];
        if (!checkRingMovementsWithinAirportCapacity(airport, existingMovs, newMovements)) {
          slotsValid = false;
          break;
        }
      }

      if (!slotsValid) {
        continue;
      }

      acceptedDep = candidateDep;
      acceptedShift = Math.abs(shift);
      acceptedMovementsByAirport = addedByAirport;
      acceptedSummary = candidateSummary;
      break;
    }

    if (
      acceptedDep === null ||
      acceptedMovementsByAirport === null ||
      acceptedSummary === null
    ) {
      return null;
    }

    workingTailSummaries.push(acceptedSummary);
    for (const [aptId, movs] of acceptedMovementsByAirport.entries()) {
      const list = workingAirportMovements.get(aptId) ?? [];
      list.push(...movs);
      list.sort((a, b) => a - b);
      workingAirportMovements.set(aptId, list);
    }

    totalAbsShiftMinutes += acceptedShift;
    if (acceptedShift > maxSingleShiftMinutes) {
      maxSingleShiftMinutes = acceptedShift;
    }

    const legTemplates: RotationLegTemplate[] = proposedLegSpecs.map((spec, legIdx) => ({
      legId: `l${String(legIdx + 1)}`,
      serviceId: spec.serviceId,
      dwellAfterArrivalMinutes: spec.dwellAfterArrivalMinutes,
    }));

    addedTemplates.push({
      rotationId: asRotationId(`${rotationIdPrefix}_d${String(idx + 1)}`),
      aircraft: aircraftRef,
      departureMinuteOfWeek: acceptedDep,
      legs: legTemplates,
    });
  }

  const allRotations = [...existingKeptRotations, ...addedTemplates].sort((a, b) =>
    a.departureMinuteOfWeek !== b.departureMinuteOfWeek
      ? a.departureMinuteOfWeek - b.departureMinuteOfWeek
      : compareCodepoint(a.rotationId, b.rotationId),
  );

  return {
    rotations: allRotations,
    totalAbsShiftMinutes,
    maxSingleShiftMinutes,
  };
}

export interface UniformFlightLineSlotResult {
  readonly localDepartureMinute: number;
  readonly rotations: readonly RotationTemplate[];
  readonly shiftMinutes: number;
}

/**
 * `5m`-quantized uniform Flight-Line slot solver (`ADR 0016 §2.6` / `AI-3`):
 * - Searches `desiredLocalDepartureMinute + shift5m` in `±5m` steps (`0, +5, -5, ..., ±maxShiftMinutes`).
 * - Compiles canonical `ROT_<FL_ID>_D<1..7>` / `ROT_<FL_ID>_D<1..7>_R<2..R>` rotations across all
 *   `activeWeekdays` and `repeatsPerDay` runs at `r * singleRunCycleMinutes`.
 * - Verifies tail weekly ring non-overlap, circular continuity, base maintenance (when `clockMode === 'weekly'`),
 *   and rolling `60m` (`C60`) / `15m` (`C15`) airport slot limits across all touched airports simultaneously.
 */
export function proposeUniformFlightLineSlotSchedule(params: {
  readonly state: WorldState;
  readonly catalog: CatalogIndex;
  readonly aircraftRef: AircraftRef;
  readonly existingAircraftId?: AircraftId;
  readonly aircraftType: AircraftTypeFixture;
  readonly baseAirport: AirportFixture;
  readonly flightLineId: string;
  readonly activeWeekdays: readonly number[];
  readonly repeatsPerDay: number;
  readonly perRunLegSpecs: readonly (readonly ProposedPhysicalLegSpec[])[];
  readonly desiredLocalDepartureMinute: number;
  readonly maxShiftMinutes: number;
  readonly nextBoundaryMinute: SimMinute;
}): UniformFlightLineSlotResult | null {
  const {
    state,
    catalog,
    aircraftRef,
    existingAircraftId,
    aircraftType,
    baseAirport,
    flightLineId,
    activeWeekdays,
    repeatsPerDay,
    perRunLegSpecs,
    desiredLocalDepartureMinute,
    maxShiftMinutes,
    nextBoundaryMinute,
  } = params;

  if (
    activeWeekdays.length === 0 ||
    repeatsPerDay < 1 ||
    perRunLegSpecs.length !== repeatsPerDay
  ) {
    return null;
  }

  const firstRunSpecs = perRunLegSpecs[0];
  if (!firstRunSpecs || firstRunSpecs.length < 2) {
    return null;
  }

  let singleRunCycleMinutes = 0;
  for (const leg of firstRunSpecs) {
    singleRunCycleMinutes += leg.blockMinutes + leg.dwellAfterArrivalMinutes;
  }
  if (singleRunCycleMinutes <= 0 || singleRunCycleMinutes >= MINUTES_PER_WEEK) {
    return null;
  }
  if (repeatsPerDay > 1 && singleRunCycleMinutes * repeatsPerDay > MINUTES_PER_DAY) {
    return null;
  }

  const touchedAirports = new Set<AirportId>([baseAirport.id]);
  for (const runSpecs of perRunLegSpecs) {
    for (const leg of runSpecs) {
      touchedAirports.add(leg.originId);
      touchedAirports.add(leg.destinationId);
    }
  }

  const backgroundAirportMovements = collectBackgroundAirportRingMovements({
    state,
    catalog,
    touchedAirports,
    nextBoundaryMinute,
    ...(existingAircraftId ? { excludedAircraftId: existingAircraftId } : {}),
  });

  const snappedDesired = Math.round(desiredLocalDepartureMinute / 5) * 5;
  const maxStep5 = Math.max(0, Math.floor(maxShiftMinutes / 5) * 5);
  const shiftOffsets5m: number[] = [0];
  for (let delta = 5; delta <= maxStep5; delta += 5) {
    shiftOffsets5m.push(delta, -delta);
  }

  const sortedWeekdays = [...activeWeekdays].sort((a, b) => a - b);
  const requireBaseMaintenanceWindow = requiresWeeklyBaseMaintenanceWindow(state);

  for (const shift of shiftOffsets5m) {
    const candidateLocalDep = floorMod(snappedDesired + shift, MINUTES_PER_DAY);
    // Avoid dead-of-night first-run starts (00:00..04:55 local) unless shift budget leaves no daytime choice
    if (candidateLocalDep < 300 && Math.abs(shift) < maxStep5) {
      continue;
    }

    const summaries: CompiledTailRotationSummary[] = [];
    const addedByAirport = new Map<AirportId, number[]>();
    let validRunLayout = true;

    for (const weekday of sortedWeekdays) {
      const firstUtcDep = localDayAndMinuteToUtcMinuteOfWeek(
        weekday,
        candidateLocalDep,
        baseAirport.utcOffsetMinutes,
      );
      for (let r = 0; r < repeatsPerDay; r += 1) {
        const runSpecs = perRunLegSpecs[r];
        const firstSpec = runSpecs?.[0];
        const lastSpec = runSpecs?.[runSpecs.length - 1];
        if (!runSpecs || !firstSpec || !lastSpec) {
          validRunLayout = false;
          break;
        }
        const runUtcDep = floorMod(firstUtcDep + r * singleRunCycleMinutes, MINUTES_PER_WEEK);
        summaries.push({
          departureMinuteOfWeek: runUtcDep,
          totalOccupancyMinutes: singleRunCycleMinutes,
          firstOriginId: firstSpec.originId,
          finalDestinationId: lastSpec.destinationId,
          legs: runSpecs,
        });

        let cursor = runUtcDep;
        for (const leg of runSpecs) {
          const depMin = floorMod(cursor, MINUTES_PER_WEEK);
          const arrMin = floorMod(cursor + leg.blockMinutes, MINUTES_PER_WEEK);

          const depList = addedByAirport.get(leg.originId) ?? [];
          depList.push(depMin);
          addedByAirport.set(leg.originId, depList);

          const arrList = addedByAirport.get(leg.destinationId) ?? [];
          arrList.push(arrMin);
          addedByAirport.set(leg.destinationId, arrList);

          cursor += leg.blockMinutes + leg.dwellAfterArrivalMinutes;
        }
      }
      if (!validRunLayout) break;
    }

    if (!validRunLayout) {
      continue;
    }

    if (
      !verifyTailRingAndMaintenance({
        rotations: summaries,
        turnaroundMinutes: aircraftType.turnaroundMinutes,
        maintenanceBaseId: baseAirport.id,
        requireBaseMaintenanceWindow,
      })
    ) {
      continue;
    }

    let slotsValid = true;
    for (const [aptId, newMovements] of addedByAirport.entries()) {
      const airport = catalog.airports.get(aptId);
      if (!airport) {
        slotsValid = false;
        break;
      }
      const existingMovs = backgroundAirportMovements.get(aptId) ?? [];
      if (!checkRingMovementsWithinAirportCapacity(airport, existingMovs, newMovements)) {
        slotsValid = false;
        break;
      }
    }
    if (!slotsValid) {
      continue;
    }

    const rotations: RotationTemplate[] = [];
    for (const weekday of sortedWeekdays) {
      const firstUtcDep = localDayAndMinuteToUtcMinuteOfWeek(
        weekday,
        candidateLocalDep,
        baseAirport.utcOffsetMinutes,
      );
      for (let r = 0; r < repeatsPerDay; r += 1) {
        const runSpecs = perRunLegSpecs[r];
        if (!runSpecs) continue;
        const runUtcDep = floorMod(firstUtcDep + r * singleRunCycleMinutes, MINUTES_PER_WEEK);
        const rotId =
          r === 0
            ? asRotationId(`ROT_${flightLineId}_D${String(weekday + 1)}`)
            : asRotationId(`ROT_${flightLineId}_D${String(weekday + 1)}_R${String(r + 1)}`);
        rotations.push({
          rotationId: rotId,
          aircraft: aircraftRef,
          departureMinuteOfWeek: runUtcDep,
          legs: runSpecs.map((spec, legIdx) => ({
            legId: `L${String(legIdx + 1)}`,
            serviceId: spec.serviceId,
            dwellAfterArrivalMinutes: spec.dwellAfterArrivalMinutes,
          })),
        });
      }
    }

    rotations.sort((a, b) =>
      a.departureMinuteOfWeek !== b.departureMinuteOfWeek
        ? a.departureMinuteOfWeek - b.departureMinuteOfWeek
        : compareCodepoint(a.rotationId, b.rotationId),
    );

    return {
      localDepartureMinute: candidateLocalDep,
      rotations,
      shiftMinutes: Math.abs(shift),
    };
  }

  return null;
}
