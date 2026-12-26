import {
  MINUTES_PER_WEEK,
  compareCodepoint,
  floorMod,
  type AircraftId,
  type AirportFixture,
  type AirportId,
  type SimMinute,
} from '@airline-tycoon/shared';
import {
  computeLegBlockMinutes,
  type DomainValidationError,
  type ValidationResult,
} from '../fleet/feasibility.js';
import {
  getOccurrencesForAircraft,
  getOrderedAircraftRevisions,
  materializeAircraftOccurrences,
} from '../fleet/schedule.js';
import type { ScheduledLegState, WorldState } from '../world/index.js';
import type { CatalogIndex } from './catalog.js';

export const SLOT_WINDOW_60_MINUTES = 60;
export const SLOT_WINDOW_15_MINUTES = 15;

export interface SlotValidationSummary {
  readonly checkedIntervals: readonly { readonly startMinute: number; readonly endMinute: number }[];
  readonly totalTransitionMovements: number;
  readonly totalSteadyStateRingMovements: number;
}

interface TimeInterval {
  readonly startMinute: number;
  readonly endMinute: number;
}

function mergeIntervals(intervals: readonly TimeInterval[]): TimeInterval[] {
  if (intervals.length === 0) {
    return [];
  }
  const sorted = [...intervals].sort((a, b) =>
    a.startMinute !== b.startMinute ? a.startMinute - b.startMinute : a.endMinute - b.endMinute,
  );
  const first = sorted[0];
  if (!first) {
    return [];
  }
  const merged: TimeInterval[] = [{ ...first }];
  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i];
    const last = merged[merged.length - 1];
    if (!cur || !last) continue;
    if (cur.startMinute <= last.endMinute) {
      merged[merged.length - 1] = {
        startMinute: last.startMinute,
        endMinute: Math.max(last.endMinute, cur.endMinute),
      };
    } else {
      merged.push({ ...cur });
    }
  }
  return merged;
}

function checkRollingWindowsOnSortedMovements(params: {
  readonly airport: AirportFixture;
  readonly sortedTimes: readonly number[];
  readonly maxStartIndex: number;
  readonly scope: 'transition' | 'steady_state_ring';
}): DomainValidationError | null {
  const { airport, sortedTimes, maxStartIndex, scope } = params;
  if (sortedTimes.length === 0 || maxStartIndex <= 0) {
    return null;
  }

  if (
    airport.runwayCount <= 0 ||
    airport.movementsPerHour <= 0 ||
    airport.movementsPer15Minutes <= 0
  ) {
    return {
      code: 'SLOT_LIMIT',
      message: `Airport ${airport.iataCode} (${airport.id}) has zero operational slot capacity`,
      details: {
        reason: 'ZERO_AIRPORT_CAPACITY',
        scope,
        airportId: airport.id,
      },
      params: { airportCode: airport.iataCode },
    };
  }

  let right60 = 0;
  let right15 = 0;

  for (let left = 0; left < maxStartIndex; left += 1) {
    const start = sortedTimes[left];
    if (start === undefined) continue;

    while (right60 < sortedTimes.length && (sortedTimes[right60] ?? 0) < start + SLOT_WINDOW_60_MINUTES) {
      right60 += 1;
    }
    const count60 = right60 - left;
    if (count60 > airport.movementsPerHour) {
      return {
        code: 'SLOT_LIMIT',
        message: `Airport ${airport.iataCode} exceeds 60-minute rolling slot capacity (${String(count60)} > ${String(airport.movementsPerHour)}) at minute ${String(start)} (${scope})`,
        details: {
          reason: 'ROLLING_60_SLOT_EXCEEDED',
          scope,
          airportId: airport.id,
          windowStartMinute: start,
          windowDurationMinutes: SLOT_WINDOW_60_MINUTES,
          movementCount: count60,
          capacityLimit: airport.movementsPerHour,
        },
        params: { airportCode: airport.iataCode },
      };
    }

    while (right15 < sortedTimes.length && (sortedTimes[right15] ?? 0) < start + SLOT_WINDOW_15_MINUTES) {
      right15 += 1;
    }
    const count15 = right15 - left;
    if (count15 > airport.movementsPer15Minutes) {
      return {
        code: 'SLOT_LIMIT',
        message: `Airport ${airport.iataCode} exceeds 15-minute rolling slot capacity (${String(count15)} > ${String(airport.movementsPer15Minutes)}) at minute ${String(start)} (${scope})`,
        details: {
          reason: 'ROLLING_15_SLOT_EXCEEDED',
          scope,
          airportId: airport.id,
          windowStartMinute: start,
          windowDurationMinutes: SLOT_WINDOW_15_MINUTES,
          movementCount: count15,
          capacityLimit: airport.movementsPer15Minutes,
        },
        params: { airportCode: airport.iataCode },
      };
    }
  }

  return null;
}

function computeSingleAircraftMaxRotationDuration(
  state: WorldState,
  aircraftId: AircraftId,
  catalog: CatalogIndex,
): number {
  const aircraft = state.fleet[aircraftId];
  if (!aircraft || aircraft.lifecycle === 'sold') return 0;
  const aircraftType = catalog.aircraftTypes.get(aircraft.typeId);
  if (!aircraftType) return 0;
  let maxDuration = 0;
  const revisions = getOrderedAircraftRevisions(state.schedules[aircraft.id]);
  for (const rev of revisions) {
    for (const rot of rev.rotations) {
      let dur = 0;
      for (const leg of rot.legs) {
        const svc = state.services[leg.serviceId];
        if (!svc) continue;
        const dist = catalog.getPairDistanceMeters(svc.originId, svc.destinationId);
        dur +=
          computeLegBlockMinutes(dist, aircraftType.cruiseKmh) +
          (leg.extraFlightMinutes ?? 0) +
          leg.dwellAfterArrivalMinutes;
      }
      if (dur > maxDuration) {
        maxDuration = dur;
      }
    }
  }
  return maxDuration;
}

function estimateMaxRotationDuration(state: WorldState, catalog: CatalogIndex): number {
  let maxDuration = 0;
  for (const aircraft of Object.values(state.fleet)) {
    const dur = computeSingleAircraftMaxRotationDuration(state, aircraft.id, catalog);
    if (dur > maxDuration) {
      maxDuration = dur;
    }
  }
  return maxDuration;
}

interface RingLegMovementPair {
  readonly originId: AirportId;
  readonly depRing: number;
  readonly destinationId: AirportId;
  readonly arrRing: number;
}

interface BaselineAnchorEntry {
  readonly aircraftId: AircraftId;
  readonly minute: number;
  readonly addToAnchors: boolean;
}

interface CachedBaselineSlotIndex {
  readonly sortedDurationsDesc: readonly { readonly aircraftId: AircraftId; readonly duration: number }[];
  readonly anchorEntries: readonly BaselineAnchorEntry[];
  readonly aircraftIdsByAirport: ReadonlyMap<AirportId, readonly AircraftId[]>;
  readonly intervalOccurrencesByKey: Map<string, Map<AircraftId, readonly ScheduledLegState[]>>;
  readonly ringLegsByAircraft: Map<AircraftId, readonly RingLegMovementPair[]>;
}

const baselineSlotIndexCache = new WeakMap<
  WorldState,
  Map<string, CachedBaselineSlotIndex>
>();

function getOrBuildBaselineSlotIndex(
  baselineState: WorldState,
  catalog: CatalogIndex,
  nextBoundaryMinute: SimMinute,
): CachedBaselineSlotIndex {
  const cacheKey = `${catalog.cacheKey}|${String(nextBoundaryMinute)}`;
  let byKey = baselineSlotIndexCache.get(baselineState);
  const hit = byKey?.get(cacheKey);
  if (hit) {
    return hit;
  }

  const horizonStart = Math.max(0, Number(nextBoundaryMinute) - SLOT_WINDOW_60_MINUTES);
  const durations: { readonly aircraftId: AircraftId; readonly duration: number }[] = [];
  const anchorEntries: BaselineAnchorEntry[] = [];
  const airportAcSets = new Map<AirportId, Set<AircraftId>>();

  const recordAirportTouch = (airportId: AirportId, aircraftId: AircraftId): void => {
    let set = airportAcSets.get(airportId);
    if (!set) {
      set = new Set<AircraftId>();
      airportAcSets.set(airportId, set);
    }
    set.add(aircraftId);
  };

  for (const acIdStr of Object.keys(baselineState.fleet).sort(compareCodepoint)) {
    const ac = baselineState.fleet[acIdStr];
    if (!ac || ac.lifecycle === 'sold') continue;
    const acId = ac.id;

    recordAirportTouch(ac.maintenanceBaseId, acId);
    recordAirportTouch(ac.currentAirportId, acId);

    const dur = computeSingleAircraftMaxRotationDuration(baselineState, acId, catalog);
    if (dur > 0) {
      durations.push({ aircraftId: acId, duration: dur });
    }

    if (ac.retirementEffectiveMinute !== null) {
      anchorEntries.push({
        aircraftId: acId,
        minute: ac.retirementEffectiveMinute,
        addToAnchors: true,
      });
    }

    const revisions = getOrderedAircraftRevisions(baselineState.schedules[acId]);
    for (const rev of revisions) {
      if (rev.effectiveFromMinute >= nextBoundaryMinute || rev.effectiveFromMinute > Number(nextBoundaryMinute)) {
        anchorEntries.push({
          aircraftId: acId,
          minute: rev.effectiveFromMinute,
          addToAnchors: rev.effectiveFromMinute >= nextBoundaryMinute,
        });
      }
      for (const rot of rev.rotations) {
        for (const leg of rot.legs) {
          const svc = baselineState.services[leg.serviceId];
          if (svc) {
            recordAirportTouch(svc.originId, acId);
            recordAirportTouch(svc.destinationId, acId);
          }
        }
      }
    }
  }

  for (const occ of Object.values(baselineState.occurrences)) {
    recordAirportTouch(occ.originId, occ.aircraftId);
    recordAirportTouch(occ.destinationId, occ.aircraftId);
    if ((occ.frozen || occ.reservedSeats > 0) && occ.arrivalMinute >= horizonStart) {
      anchorEntries.push({
        aircraftId: occ.aircraftId,
        minute: occ.arrivalMinute,
        addToAnchors: true,
      });
    }
  }

  durations.sort((a, b) =>
    b.duration !== a.duration ? b.duration - a.duration : compareCodepoint(a.aircraftId, b.aircraftId),
  );

  const aircraftIdsByAirport = new Map<AirportId, readonly AircraftId[]>();
  for (const [aptId, set] of airportAcSets.entries()) {
    aircraftIdsByAirport.set(aptId, [...set].sort(compareCodepoint));
  }

  const built: CachedBaselineSlotIndex = {
    sortedDurationsDesc: durations,
    anchorEntries,
    aircraftIdsByAirport,
    intervalOccurrencesByKey: new Map<string, Map<AircraftId, readonly ScheduledLegState[]>>(),
    ringLegsByAircraft: new Map<AircraftId, readonly RingLegMovementPair[]>(),
  };
  if (!byKey) {
    byKey = new Map<string, CachedBaselineSlotIndex>();
    baselineSlotIndexCache.set(baselineState, byKey);
  }
  byKey.set(cacheKey, built);
  return built;
}

/**
 * Incrementally carries a `WeakMap`-cached `CachedBaselineSlotIndex` forward from `baselineState`
 * to `nextState` across `touchedAircraftIds` (`O(|touchedAircraftIds|)` instead of `O(|fleet|)`),
 * keeping consecutive `applyCommandBatch` / `applyRealtimeCommandBatch` slot validations `O(1)`
 * across 200-airline worlds.
 */
export function advanceBaselineSlotIndexCache(params: {
  readonly baselineState: WorldState;
  readonly nextState: WorldState;
  readonly catalog: CatalogIndex;
  readonly nextBoundaryMinute: SimMinute;
  readonly touchedAircraftIds: ReadonlySet<AircraftId>;
  readonly touchedAirportIds: ReadonlySet<AirportId>;
}): void {
  const {
    baselineState,
    nextState,
    catalog,
    nextBoundaryMinute,
    touchedAircraftIds,
    touchedAirportIds,
  } = params;
  if (touchedAircraftIds.size === 0) {
    const existingMap = baselineSlotIndexCache.get(baselineState);
    if (existingMap) {
      baselineSlotIndexCache.set(nextState, existingMap);
    }
    return;
  }

  const cacheKey = `${catalog.cacheKey}|${String(nextBoundaryMinute)}`;
  const prev = baselineSlotIndexCache.get(baselineState)?.get(cacheKey);
  if (!prev) {
    return;
  }

  const horizonStart = Math.max(0, Number(nextBoundaryMinute) - SLOT_WINDOW_60_MINUTES);
  const nextDurations = prev.sortedDurationsDesc.filter(
    (d) => !touchedAircraftIds.has(d.aircraftId),
  );
  const nextAnchors = prev.anchorEntries.filter((a) => !touchedAircraftIds.has(a.aircraftId));
  const nextAircraftByAirport = new Map<AirportId, readonly AircraftId[]>(
    prev.aircraftIdsByAirport,
  );
  const mutableAirportSets = new Map<AirportId, Set<AircraftId>>();

  const ensureMutSet = (aptId: AirportId): Set<AircraftId> => {
    let s = mutableAirportSets.get(aptId);
    if (!s) {
      s = new Set<AircraftId>(nextAircraftByAirport.get(aptId) ?? []);
      for (const tId of touchedAircraftIds) {
        s.delete(tId);
      }
      mutableAirportSets.set(aptId, s);
    }
    return s;
  };

  for (const aptId of touchedAirportIds) {
    ensureMutSet(aptId);
  }

  for (const acId of touchedAircraftIds) {
    const ac = nextState.fleet[acId];
    if (!ac || ac.lifecycle === 'sold') continue;

    ensureMutSet(ac.maintenanceBaseId).add(acId);
    ensureMutSet(ac.currentAirportId).add(acId);

    const dur = computeSingleAircraftMaxRotationDuration(nextState, acId, catalog);
    if (dur > 0) {
      nextDurations.push({ aircraftId: acId, duration: dur });
    }

    if (ac.retirementEffectiveMinute !== null) {
      nextAnchors.push({
        aircraftId: acId,
        minute: ac.retirementEffectiveMinute,
        addToAnchors: true,
      });
    }

    const revisions = getOrderedAircraftRevisions(nextState.schedules[acId]);
    for (const rev of revisions) {
      if (
        rev.effectiveFromMinute >= nextBoundaryMinute ||
        rev.effectiveFromMinute > Number(nextBoundaryMinute)
      ) {
        nextAnchors.push({
          aircraftId: acId,
          minute: rev.effectiveFromMinute,
          addToAnchors: rev.effectiveFromMinute >= nextBoundaryMinute,
        });
      }
      for (const rot of rev.rotations) {
        for (const leg of rot.legs) {
          const svc = nextState.services[leg.serviceId];
          if (svc) {
            ensureMutSet(svc.originId).add(acId);
            ensureMutSet(svc.destinationId).add(acId);
          }
        }
      }
    }

    for (const occ of getOccurrencesForAircraft(nextState.occurrences, acId)) {
      ensureMutSet(occ.originId).add(acId);
      ensureMutSet(occ.destinationId).add(acId);
      if ((occ.frozen || occ.reservedSeats > 0) && occ.arrivalMinute >= horizonStart) {
        nextAnchors.push({
          aircraftId: acId,
          minute: occ.arrivalMinute,
          addToAnchors: true,
        });
      }
    }
  }

  nextDurations.sort((a, b) =>
    b.duration !== a.duration
      ? b.duration - a.duration
      : compareCodepoint(a.aircraftId, b.aircraftId),
  );

  for (const [aptId, set] of mutableAirportSets) {
    if (set.size === 0) {
      nextAircraftByAirport.delete(aptId);
    } else {
      nextAircraftByAirport.set(aptId, [...set].sort(compareCodepoint));
    }
  }

  const nextRingLegs = new Map<AircraftId, readonly RingLegMovementPair[]>(
    prev.ringLegsByAircraft,
  );
  for (const acId of touchedAircraftIds) {
    nextRingLegs.delete(acId);
  }

  const nextIntervalMap = new Map<string, Map<AircraftId, readonly ScheduledLegState[]>>();
  if (nextState.occurrences === baselineState.occurrences) {
    for (const [intKey, byAc] of prev.intervalOccurrencesByKey) {
      const cloned = new Map<AircraftId, readonly ScheduledLegState[]>(byAc);
      for (const acId of touchedAircraftIds) {
        cloned.delete(acId);
      }
      nextIntervalMap.set(intKey, cloned);
    }
  }

  const nextByKey = new Map<string, CachedBaselineSlotIndex>();
  nextByKey.set(cacheKey, {
    sortedDurationsDesc: nextDurations,
    anchorEntries: nextAnchors,
    aircraftIdsByAirport: nextAircraftByAirport,
    intervalOccurrencesByKey: nextIntervalMap,
    ringLegsByAircraft: nextRingLegs,
  });
  baselineSlotIndexCache.set(nextState, nextByKey);
}

export function rebindBaselineSlotIndexCache(fromState: WorldState, toState: WorldState): void {
  const existing = baselineSlotIndexCache.get(fromState);
  if (existing) {
    baselineSlotIndexCache.set(toState, existing);
  }
}

function computeSingleAircraftRingLegs(
  state: WorldState,
  aircraftId: AircraftId,
  catalog: CatalogIndex,
): readonly RingLegMovementPair[] {
  const aircraft = state.fleet[aircraftId];
  if (!aircraft || aircraft.lifecycle !== 'active' || aircraft.retirementEffectiveMinute !== null) {
    return [];
  }
  const aircraftType = catalog.aircraftTypes.get(aircraft.typeId);
  if (!aircraftType) return [];
  const orderedRevisions = getOrderedAircraftRevisions(state.schedules[aircraft.id]);
  const finalRev = orderedRevisions[orderedRevisions.length - 1];
  if (!finalRev || finalRev.rotations.length === 0) {
    return [];
  }
  const out: RingLegMovementPair[] = [];
  for (const rot of finalRev.rotations) {
    let cursor = rot.departureMinuteOfWeek;
    for (const leg of rot.legs) {
      const svc = state.services[leg.serviceId];
      if (!svc) continue;
      const dist = catalog.getPairDistanceMeters(svc.originId, svc.destinationId);
      const blockMinutes =
        computeLegBlockMinutes(dist, aircraftType.cruiseKmh) + (leg.extraFlightMinutes ?? 0);
      out.push({
        originId: svc.originId,
        depRing: floorMod(cursor, MINUTES_PER_WEEK),
        destinationId: svc.destinationId,
        arrRing: floorMod(cursor + blockMinutes, MINUTES_PER_WEEK),
      });
      cursor += blockMinutes + leg.dwellAfterArrivalMinutes;
    }
  }
  return out;
}

/**
 * Validates global rolling half-open 60-minute [t, t+60) <= C60 and 15-minute [t, t+15) <= C15
 * airport slot capacities across ALL airlines:
 * 1. Materialized transition horizon [boundaryMinute - 60, maxPendingEffectiveMinute + 10080 + maxRotationDuration + 60)
 *    including frozen occurrences, carry-in rotations that started earlier, carry-out arrivals,
 *    and all staggered revision cutoffs across carriers.
 *    (When distant-future cutoffs exceed 8 weeks and forceFullExpansion is false, merges full
 *    padded regime+bridge windows around every anchor so identical repeated periodic weeks are not
 *    redundantly expanded while remaining provably equivalent to full expansion.)
 * 2. Post-transition steady-state 10,080-minute weekly ring (+10080 duplicated for wrap windows).
 */
export function validateGlobalAirportSlots(params: {
  readonly state: WorldState;
  readonly nextBoundaryMinute: SimMinute;
  readonly catalog: CatalogIndex;
  readonly forceFullExpansion?: boolean;
  /**
   * Optional subset of airports whose movement timelines could have changed (e.g., all airports
   * touched by `touchedAircraftIds` before and after an atomic `CommandBatch`).
   * When omitted (`validateWorldStateInvariants`), validates every airport in the world.
   */
  readonly onlyAirportIds?: ReadonlySet<AirportId>;
  /**
   * Optional pre-batch `WorldState` + `touchedAircraftIds` delta hint from `applyCommandBatch`.
   * Allows memoizing background movement timelines of untouched aircraft across candidate evaluations.
   */
  readonly baselineState?: WorldState;
  readonly touchedAircraftIds?: ReadonlySet<AircraftId>;
}): ValidationResult<SlotValidationSummary> {
  const { state, nextBoundaryMinute, catalog, onlyAirportIds, baselineState, touchedAircraftIds } =
    params;
  if (onlyAirportIds && onlyAirportIds.size === 0) {
    return {
      ok: true,
      value: {
        checkedIntervals: [],
        totalTransitionMovements: 0,
        totalSteadyStateRingMovements: 0,
      },
    };
  }
  const forceFullExpansion = params.forceFullExpansion ?? false;
  const horizonStart = Math.max(0, Number(nextBoundaryMinute) - SLOT_WINDOW_60_MINUTES);

  const baseIdx =
    baselineState && touchedAircraftIds && onlyAirportIds
      ? getOrBuildBaselineSlotIndex(baselineState, catalog, nextBoundaryMinute)
      : null;

  let maxRotationDuration = 0;
  const anchorMinutes = new Set<number>([Number(nextBoundaryMinute)]);
  let maxPendingEffectiveMinute = Number(nextBoundaryMinute);

  if (baseIdx && touchedAircraftIds) {
    for (const item of baseIdx.sortedDurationsDesc) {
      if (!touchedAircraftIds.has(item.aircraftId)) {
        maxRotationDuration = item.duration;
        break;
      }
    }
    for (const acId of touchedAircraftIds) {
      const dur = computeSingleAircraftMaxRotationDuration(state, acId, catalog);
      if (dur > maxRotationDuration) {
        maxRotationDuration = dur;
      }
    }

    for (const entry of baseIdx.anchorEntries) {
      if (touchedAircraftIds.has(entry.aircraftId)) continue;
      if (entry.addToAnchors) {
        anchorMinutes.add(entry.minute);
      }
      if (entry.minute > maxPendingEffectiveMinute) {
        maxPendingEffectiveMinute = entry.minute;
      }
    }

    for (const acId of touchedAircraftIds) {
      const aircraft = state.fleet[acId];
      if (aircraft && aircraft.lifecycle !== 'sold') {
        if (aircraft.retirementEffectiveMinute !== null) {
          anchorMinutes.add(aircraft.retirementEffectiveMinute);
          if (aircraft.retirementEffectiveMinute > maxPendingEffectiveMinute) {
            maxPendingEffectiveMinute = aircraft.retirementEffectiveMinute;
          }
        }
        const revisions = getOrderedAircraftRevisions(state.schedules[aircraft.id]);
        for (const rev of revisions) {
          if (rev.effectiveFromMinute >= nextBoundaryMinute) {
            anchorMinutes.add(rev.effectiveFromMinute);
          }
          if (rev.effectiveFromMinute > maxPendingEffectiveMinute) {
            maxPendingEffectiveMinute = rev.effectiveFromMinute;
          }
        }
      }
      for (const occ of getOccurrencesForAircraft(state.occurrences, acId)) {
        if ((occ.frozen || occ.reservedSeats > 0) && occ.arrivalMinute >= horizonStart) {
          anchorMinutes.add(occ.arrivalMinute);
          if (occ.arrivalMinute > maxPendingEffectiveMinute) {
            maxPendingEffectiveMinute = occ.arrivalMinute;
          }
        }
      }
    }
  } else {
    maxRotationDuration = estimateMaxRotationDuration(state, catalog);

    for (const aircraft of Object.values(state.fleet)) {
      if (aircraft.lifecycle === 'sold') continue;
      if (aircraft.retirementEffectiveMinute !== null) {
        anchorMinutes.add(aircraft.retirementEffectiveMinute);
        if (aircraft.retirementEffectiveMinute > maxPendingEffectiveMinute) {
          maxPendingEffectiveMinute = aircraft.retirementEffectiveMinute;
        }
      }
      const revisions = getOrderedAircraftRevisions(state.schedules[aircraft.id]);
      for (const rev of revisions) {
        if (rev.effectiveFromMinute >= nextBoundaryMinute) {
          anchorMinutes.add(rev.effectiveFromMinute);
        }
        if (rev.effectiveFromMinute > maxPendingEffectiveMinute) {
          maxPendingEffectiveMinute = rev.effectiveFromMinute;
        }
      }
    }

    for (const occ of Object.values(state.occurrences)) {
      if ((occ.frozen || occ.reservedSeats > 0) && occ.arrivalMinute >= horizonStart) {
        anchorMinutes.add(occ.arrivalMinute);
        if (occ.arrivalMinute > maxPendingEffectiveMinute) {
          maxPendingEffectiveMinute = occ.arrivalMinute;
        }
      }
    }
  }

  const fullEnd =
    maxPendingEffectiveMinute + MINUTES_PER_WEEK + maxRotationDuration + SLOT_WINDOW_60_MINUTES;

  let checkedIntervals: TimeInterval[];
  if (forceFullExpansion || fullEnd - horizonStart <= 8 * MINUTES_PER_WEEK) {
    checkedIntervals = [{ startMinute: horizonStart, endMinute: fullEnd }];
  } else {
    const rawWindows: TimeInterval[] = [];
    for (const anchor of anchorMinutes) {
      const startMinute = Math.max(
        horizonStart,
        anchor - maxRotationDuration - SLOT_WINDOW_60_MINUTES,
      );
      const endMinute = anchor + MINUTES_PER_WEEK + maxRotationDuration + SLOT_WINDOW_60_MINUTES;
      rawWindows.push({ startMinute, endMinute });
    }
    checkedIntervals = mergeIntervals(rawWindows);
  }

  let fleetIds: string[];
  if (baseIdx && touchedAircraftIds && onlyAirportIds) {
    const relevantAcSet = new Set<string>();
    for (const aptId of onlyAirportIds) {
      const list = baseIdx.aircraftIdsByAirport.get(aptId);
      if (list) {
        for (const acId of list) {
          if (!touchedAircraftIds.has(acId)) {
            relevantAcSet.add(acId);
          }
        }
      }
    }
    for (const acId of touchedAircraftIds) {
      if (state.fleet[acId] !== undefined) {
        relevantAcSet.add(acId);
      }
    }
    fleetIds = [...relevantAcSet].sort(compareCodepoint);
  } else {
    fleetIds = Object.keys(state.fleet).sort(compareCodepoint);
    if (onlyAirportIds) {
      const relevantAcSet = new Set<string>();
      for (const occ of Object.values(state.occurrences)) {
        if (onlyAirportIds.has(occ.originId) || onlyAirportIds.has(occ.destinationId)) {
          relevantAcSet.add(occ.aircraftId);
        }
      }
      for (const rawAircraftId of fleetIds) {
        if (relevantAcSet.has(rawAircraftId)) continue;
        const ac = state.fleet[rawAircraftId];
        if (!ac || ac.lifecycle === 'sold') continue;
        if (onlyAirportIds.has(ac.maintenanceBaseId) || onlyAirportIds.has(ac.currentAirportId)) {
          relevantAcSet.add(rawAircraftId);
          continue;
        }
        const revs = getOrderedAircraftRevisions(state.schedules[rawAircraftId]);
        let touches = false;
        for (const rev of revs) {
          for (const rot of rev.rotations) {
            for (const leg of rot.legs) {
              const svc = state.services[leg.serviceId];
              if (svc && (onlyAirportIds.has(svc.originId) || onlyAirportIds.has(svc.destinationId))) {
                touches = true;
                break;
              }
            }
            if (touches) break;
          }
          if (touches) break;
        }
        if (touches) {
          relevantAcSet.add(rawAircraftId);
        }
      }
      fleetIds = fleetIds.filter((id) => relevantAcSet.has(id));
    }
  }

  let totalTransitionMovements = 0;

  // 1. Validate each materialized transition interval across all carriers.
  for (const interval of checkedIntervals) {
    const movementsByAirport = new Map<AirportId, number[]>();
    const intervalKey = `${String(interval.startMinute)}:${String(interval.endMinute)}`;
    let cachedIntervalByAc = baseIdx?.intervalOccurrencesByKey.get(intervalKey);
    if (baseIdx && !cachedIntervalByAc) {
      cachedIntervalByAc = new Map<AircraftId, readonly ScheduledLegState[]>();
      baseIdx.intervalOccurrencesByKey.set(intervalKey, cachedIntervalByAc);
    }

    for (const rawAircraftId of fleetIds) {
      const aircraft = state.fleet[rawAircraftId];
      if (!aircraft) continue;
      const acId = aircraft.id;
      const isUntouched = Boolean(
        baseIdx && baselineState && touchedAircraftIds && !touchedAircraftIds.has(acId),
      );

      let occurrences: readonly ScheduledLegState[];
      if (isUntouched && baselineState && cachedIntervalByAc) {
        const hit = cachedIntervalByAc.get(acId);
        if (hit) {
          occurrences = hit;
        } else {
          const computed = materializeAircraftOccurrences({
            state: baselineState,
            aircraftId: acId,
            catalog,
            fromMinute: interval.startMinute,
            toMinute: interval.endMinute,
            includeCarryIn: true,
            committedBeforeMinute: nextBoundaryMinute,
          });
          cachedIntervalByAc.set(acId, computed);
          occurrences = computed;
        }
      } else {
        occurrences = materializeAircraftOccurrences({
          state,
          aircraftId: acId,
          catalog,
          fromMinute: interval.startMinute,
          toMinute: interval.endMinute,
          includeCarryIn: true,
          committedBeforeMinute: nextBoundaryMinute,
        });
      }

      for (const occ of occurrences) {
        if (
          occ.departureMinute >= interval.startMinute &&
          occ.departureMinute < interval.endMinute &&
          (!onlyAirportIds || onlyAirportIds.has(occ.originId))
        ) {
          const depList = movementsByAirport.get(occ.originId) ?? [];
          depList.push(occ.departureMinute);
          movementsByAirport.set(occ.originId, depList);
          totalTransitionMovements += 1;
        }
        if (
          occ.arrivalMinute >= interval.startMinute &&
          occ.arrivalMinute < interval.endMinute &&
          (!onlyAirportIds || onlyAirportIds.has(occ.destinationId))
        ) {
          const arrList = movementsByAirport.get(occ.destinationId) ?? [];
          arrList.push(occ.arrivalMinute);
          movementsByAirport.set(occ.destinationId, arrList);
          totalTransitionMovements += 1;
        }
      }
    }

    const touchedAirportIds = [...movementsByAirport.keys()].sort(compareCodepoint);
    for (const airportId of touchedAirportIds) {
      const airport = catalog.airports.get(airportId);
      if (!airport) {
        return {
          ok: false,
          error: {
            code: 'INVALID_INPUT',
            message: `Unknown airport "${airportId}" in slot validation`,
          },
        };
      }
      const times = movementsByAirport.get(airportId);
      if (!times || times.length === 0) continue;
      times.sort((a, b) => a - b);

      const err = checkRollingWindowsOnSortedMovements({
        airport,
        sortedTimes: times,
        maxStartIndex: times.length,
        scope: 'transition',
      });
      if (err) {
        return { ok: false, error: err };
      }
    }
  }

  // 2. Validate post-transition steady-state 10,080-minute ring (+10080 duplicated).
  const ringMovementsByAirport = new Map<AirportId, number[]>();
  let totalSteadyStateRingMovements = 0;

  for (const rawAircraftId of fleetIds) {
    const aircraft = state.fleet[rawAircraftId];
    if (!aircraft) continue;
    const acId = aircraft.id;
    const isUntouched = Boolean(
      baseIdx && baselineState && touchedAircraftIds && !touchedAircraftIds.has(acId),
    );

    let ringLegs: readonly RingLegMovementPair[];
    if (isUntouched && baseIdx && baselineState) {
      const hit = baseIdx.ringLegsByAircraft.get(acId);
      if (hit) {
        ringLegs = hit;
      } else {
        const computed = computeSingleAircraftRingLegs(baselineState, acId, catalog);
        baseIdx.ringLegsByAircraft.set(acId, computed);
        ringLegs = computed;
      }
    } else {
      ringLegs = computeSingleAircraftRingLegs(state, acId, catalog);
    }

    for (const pair of ringLegs) {
      if (!onlyAirportIds || onlyAirportIds.has(pair.originId)) {
        const depList = ringMovementsByAirport.get(pair.originId) ?? [];
        depList.push(pair.depRing);
        ringMovementsByAirport.set(pair.originId, depList);
        totalSteadyStateRingMovements += 1;
      }
      if (!onlyAirportIds || onlyAirportIds.has(pair.destinationId)) {
        const arrList = ringMovementsByAirport.get(pair.destinationId) ?? [];
        arrList.push(pair.arrRing);
        ringMovementsByAirport.set(pair.destinationId, arrList);
        totalSteadyStateRingMovements += 1;
      }
    }
  }

  const ringAirportIds = [...ringMovementsByAirport.keys()].sort(compareCodepoint);
  for (const airportId of ringAirportIds) {
    const airport = catalog.airports.get(airportId);
    if (!airport) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: `Unknown airport "${airportId}" in steady-state ring slot validation`,
        },
      };
    }
    const baseTimes = ringMovementsByAirport.get(airportId);
    if (!baseTimes || baseTimes.length === 0) continue;
    baseTimes.sort((a, b) => a - b);

    const doubled = [...baseTimes, ...baseTimes.map((t) => t + MINUTES_PER_WEEK)];
    const err = checkRollingWindowsOnSortedMovements({
      airport,
      sortedTimes: doubled,
      maxStartIndex: baseTimes.length,
      scope: 'steady_state_ring',
    });
    if (err) {
      return { ok: false, error: err };
    }
  }

  return {
    ok: true,
    value: {
      checkedIntervals,
      totalTransitionMovements,
      totalSteadyStateRingMovements,
    },
  };
}
