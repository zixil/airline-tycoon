import {
  MINUTES_PER_WEEK,
  compareCodepoint,
  floorMod,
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
  getOrderedAircraftRevisions,
  materializeAircraftOccurrences,
} from '../fleet/schedule.js';
import type { WorldState } from '../world/index.js';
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

function estimateMaxRotationDuration(state: WorldState, catalog: CatalogIndex): number {
  let maxDuration = 0;
  for (const aircraft of Object.values(state.fleet)) {
    if (aircraft.lifecycle === 'sold') continue;
    const aircraftType = catalog.aircraftTypes.get(aircraft.typeId);
    if (!aircraftType) continue;
    const revisions = getOrderedAircraftRevisions(state.schedules[aircraft.id]);
    for (const rev of revisions) {
      for (const rot of rev.rotations) {
        let dur = 0;
        for (const leg of rot.legs) {
          const svc = state.services[leg.serviceId];
          if (!svc) continue;
          const dist = catalog.getPairDistanceMeters(svc.originId, svc.destinationId);
          dur += computeLegBlockMinutes(dist, aircraftType.cruiseKmh) + leg.dwellAfterArrivalMinutes;
        }
        if (dur > maxDuration) {
          maxDuration = dur;
        }
      }
    }
  }
  return maxDuration;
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
}): ValidationResult<SlotValidationSummary> {
  const { state, nextBoundaryMinute, catalog } = params;
  const forceFullExpansion = params.forceFullExpansion ?? false;

  const horizonStart = Math.max(0, Number(nextBoundaryMinute) - SLOT_WINDOW_60_MINUTES);
  const maxRotationDuration = estimateMaxRotationDuration(state, catalog);

  const anchorMinutes = new Set<number>([Number(nextBoundaryMinute)]);
  let maxPendingEffectiveMinute = Number(nextBoundaryMinute);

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

  const fleetIds = Object.keys(state.fleet).sort(compareCodepoint);
  let totalTransitionMovements = 0;

  // 1. Validate each materialized transition interval across all carriers.
  for (const interval of checkedIntervals) {
    const movementsByAirport = new Map<AirportId, number[]>();

    for (const rawAircraftId of fleetIds) {
      const aircraft = state.fleet[rawAircraftId];
      if (!aircraft) continue;

      const occurrences = materializeAircraftOccurrences({
        state,
        aircraftId: aircraft.id,
        catalog,
        fromMinute: interval.startMinute,
        toMinute: interval.endMinute,
        includeCarryIn: true,
        committedBeforeMinute: nextBoundaryMinute,
      });

      for (const occ of occurrences) {
        if (occ.departureMinute >= interval.startMinute && occ.departureMinute < interval.endMinute) {
          const depList = movementsByAirport.get(occ.originId) ?? [];
          depList.push(occ.departureMinute);
          movementsByAirport.set(occ.originId, depList);
          totalTransitionMovements += 1;
        }
        if (occ.arrivalMinute >= interval.startMinute && occ.arrivalMinute < interval.endMinute) {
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
    if (!aircraft || aircraft.lifecycle !== 'active' || aircraft.retirementEffectiveMinute !== null) {
      continue;
    }
    const aircraftType = catalog.aircraftTypes.get(aircraft.typeId);
    if (!aircraftType) continue;

    const orderedRevisions = getOrderedAircraftRevisions(state.schedules[aircraft.id]);
    const finalRev = orderedRevisions[orderedRevisions.length - 1];
    if (!finalRev || finalRev.rotations.length === 0) {
      continue;
    }

    for (const rot of finalRev.rotations) {
      let cursor = rot.departureMinuteOfWeek;
      for (const leg of rot.legs) {
        const svc = state.services[leg.serviceId];
        if (!svc) continue;
        const dist = catalog.getPairDistanceMeters(svc.originId, svc.destinationId);
        const blockMinutes = computeLegBlockMinutes(dist, aircraftType.cruiseKmh);
        const depRing = floorMod(cursor, MINUTES_PER_WEEK);
        const arrRing = floorMod(cursor + blockMinutes, MINUTES_PER_WEEK);

        const depList = ringMovementsByAirport.get(svc.originId) ?? [];
        depList.push(depRing);
        ringMovementsByAirport.set(svc.originId, depList);

        const arrList = ringMovementsByAirport.get(svc.destinationId) ?? [];
        arrList.push(arrRing);
        ringMovementsByAirport.set(svc.destinationId, arrList);

        totalSteadyStateRingMovements += 2;
        cursor += blockMinutes + leg.dwellAfterArrivalMinutes;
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
