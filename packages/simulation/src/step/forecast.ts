import {
  DEFAULT_AIRLINE_POLICY,
  MINUTES_PER_DAY,
  MINUTES_PER_WEEK,
  allocateLargestRemainder,
  asRevisionId,
  asSimMinute,
  compareCodepoint,
  divRoundHalfAwayFromZero,
  floorMod,
  hasRealAircraftPhysics,
  resolveAircraftCabinConfig,
  resolveCarrierPositioningMode,
  resolveWorldClockMode,
  type AircraftId,
  type AirlineId,
  type AirportId,
  type BatchId,
  type CommandBatch,
  type ForecastBatchAmendmentItem,
  type ForecastResponse,
  type OccurrenceId,
  type ServiceId,
  type SimMinute,
} from '@airline-tycoon/shared';
import { allocateBookingEpoch } from '../allocation/index.js';
import {
  PASSENGER_SEGMENTS,
  WINDOWS_PER_DAY,
  WINDOWS_PER_WEEK,
  getStaticCatalogOdDemandTable,
} from '../demand/index.js';
import {
  REALTIME_MATERIALIZATION_HORIZON_MINUTES,
  applyCommandBatch,
  applyRealtimeCommandBatch,
  computeEarliestUnfrozenTransitionMinute,
  getOrderedAircraftRevisions,
  materializeAircraftOccurrences,
  type BatchExecutionResult,
  type DomainValidationError,
} from '../fleet/index.js';
import type { CatalogIndex } from '../network/catalog.js';
import { SLOT_WINDOW_15_MINUTES, SLOT_WINDOW_60_MINUTES } from '../network/slots.js';
import { getEffectiveAirlinePolicy, type WorldState } from '../world/index.js';
import {
  computeAirlineFleetCommonality,
  computeLegAncillaryRevenueCents,
} from './brandReputation.js';
import { DEFAULT_ECONOMIC_CONFIG, computeLegOperatingCost } from './economics.js';

/**
 * Normalizes DomainValidationError details into canonical locale-independent structured keys
 * so clients translate errors by `code + details` without parsing English diagnostic text.
 */
export function normalizeDomainErrorDetails(
  error: DomainValidationError,
  extra?: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const details: Record<string, unknown> = {
    ...(error.details ?? {}),
    ...(extra ?? {}),
  };

  if (error.params) {
    if (error.params.requiredAmount !== undefined && details.requiredCents === undefined) {
      details.requiredCents = String(error.params.requiredAmount);
    }
    if (error.params.availableAmount !== undefined && details.availableCents === undefined) {
      details.availableCents = String(error.params.availableAmount);
    }
    if (error.params.airportCode !== undefined && details.airportCode === undefined) {
      details.airportCode = error.params.airportCode;
    }
    if (error.params.aircraftId !== undefined && details.aircraftId === undefined) {
      details.aircraftId = error.params.aircraftId;
    }
  }

  if (details.capacityLimit !== undefined && details.limit === undefined) {
    details.limit = details.capacityLimit;
  }

  return details;
}

/**
 * Builds a redacted public-view clone of WorldState for forecasting:
 * - strips rival airlines' unactivated future pending revisions (effectiveFromMinute > clock.simMinute)
 * - strips rival airlines' unactivated future service/through-service discontinuations and aircraft retirements
 * - strips rival airlines' queued unexecuted `command_batch` events sitting between (W*10080, 30) and (W*10080, 40)
 * - strips non-canonical `operationalMeta` (including `lastAiDecisionLogs`)
 * so forecasts never leak hidden rival plans while preserving rival active/public schedules.
 */
export function stripHiddenRivalPendingRevisions(
  state: WorldState,
  actorAirlineId: AirlineId,
): WorldState {
  const simMin = state.clock.simMinute;
  const nextSchedules: Record<string, (typeof state.schedules)[string]> = {};
  let schedulesChanged = false;

  for (const [acId, sched] of Object.entries(state.schedules)) {
    const ac = state.fleet[acId];
    if (ac && ac.ownerAirlineId !== actorAirlineId && sched.pendingRevisions.length > 0) {
      const visiblePending = sched.pendingRevisions.filter(
        (rev) => rev.effectiveFromMinute <= simMin,
      );
      if (visiblePending.length !== sched.pendingRevisions.length) {
        schedulesChanged = true;
      }
      nextSchedules[acId] = {
        ...sched,
        pendingRevisions: visiblePending,
      };
    } else {
      nextSchedules[acId] = sched;
    }
  }

  const nextFleet: Record<string, (typeof state.fleet)[string]> = {};
  let fleetChanged = false;
  for (const [acId, ac] of Object.entries(state.fleet)) {
    if (ac.ownerAirlineId !== actorAirlineId) {
      const stripRetirement =
        ac.lifecycle === 'retiring' &&
        ac.retirementEffectiveMinute !== null &&
        ac.retirementEffectiveMinute > simMin;
      const stripPendingTransition = ac.pendingTransition !== undefined;
      if (stripRetirement || stripPendingTransition) {
        fleetChanged = true;
        const restAc = { ...ac };
        Reflect.deleteProperty(restAc, 'pendingTransition');
        nextFleet[acId] = stripRetirement
          ? {
              ...restAc,
              lifecycle: 'active',
              retirementEffectiveMinute: null,
            }
          : restAc;
        continue;
      }
    }
    nextFleet[acId] = ac;
  }

  const nextServices: Record<string, (typeof state.services)[string]> = {};
  let servicesChanged = false;
  for (const [svcId, svc] of Object.entries(state.services)) {
    if (
      svc.airlineId !== actorAirlineId &&
      svc.lifecycle === 'discontinuing' &&
      svc.discontinueEffectiveMinute !== null &&
      svc.discontinueEffectiveMinute > simMin
    ) {
      servicesChanged = true;
      nextServices[svcId] = {
        ...svc,
        lifecycle: 'active',
        discontinueEffectiveMinute: null,
      };
    } else {
      nextServices[svcId] = svc;
    }
  }

  const nextThroughServices: Record<string, (typeof state.throughServices)[string]> = {};
  let throughChanged = false;
  for (const [tsId, ts] of Object.entries(state.throughServices)) {
    if (
      ts.airlineId !== actorAirlineId &&
      ts.lifecycle === 'discontinuing' &&
      ts.discontinueEffectiveMinute !== null &&
      ts.discontinueEffectiveMinute > simMin
    ) {
      throughChanged = true;
      nextThroughServices[tsId] = {
        ...ts,
        lifecycle: 'active',
        discontinueEffectiveMinute: null,
      };
    } else {
      nextThroughServices[tsId] = ts;
    }
  }

  const nextOffers: Record<string, (typeof state.partnershipOffers)[string]> = {};
  let offersChanged = false;
  for (const [offerId, offer] of Object.entries(state.partnershipOffers)) {
    if (offer.fromAirlineId === actorAirlineId || offer.toAirlineId === actorAirlineId) {
      nextOffers[offerId] = offer;
    } else {
      offersChanged = true;
    }
  }

  const nextPartnerships: Record<string, (typeof state.partnerships)[string]> = {};
  let partnershipsChanged = false;
  for (const [pId, p] of Object.entries(state.partnerships)) {
    if (p.airlineAId === actorAirlineId || p.airlineBId === actorAirlineId) {
      nextPartnerships[pId] = p;
      continue;
    }
    if (p.effectiveFromMinute > simMin) {
      partnershipsChanged = true;
      continue;
    }
    if (p.effectiveUntilMinute !== null && p.effectiveUntilMinute > simMin) {
      partnershipsChanged = true;
      nextPartnerships[pId] = { ...p, effectiveUntilMinute: null };
    } else {
      nextPartnerships[pId] = p;
    }
  }

  const filteredQueue = state.eventQueue.filter((ev) => {
    if (ev.kind === 'tail_transition') {
      const acId = typeof ev.payload.aircraftId === 'string' ? ev.payload.aircraftId : '';
      return state.fleet[acId]?.ownerAirlineId === actorAirlineId;
    }
    if (ev.kind !== 'command_batch') {
      return true;
    }
    const batch = ev.payload.batch as { commands?: readonly { airlineId?: string }[] } | undefined;
    const owner = batch?.commands?.[0]?.airlineId;
    return owner === actorAirlineId;
  });
  const queueChanged = filteredQueue.length !== state.eventQueue.length;
  const metaChanged = state.operationalMeta !== undefined;
  const isV1 = resolveCarrierPositioningMode(state.settings) === 'v1';
  const nextAirlines: Record<string, (typeof state.airlines)[string]> = {};
  let airlinesChanged = false;
  if (isV1) {
    for (const [aid, airline] of Object.entries(state.airlines)) {
      if (aid !== actorAirlineId) {
        const effPol = getEffectiveAirlinePolicy(airline);
        const needsRedact =
          effPol.salaryTier !== DEFAULT_AIRLINE_POLICY.salaryTier ||
          airline.staffProficiencyBps !== undefined ||
          airline.lastPolicyChangeMinute !== undefined ||
          airline.recentDisruptions !== undefined;
        if (needsRedact) {
          airlinesChanged = true;
          const redactedAirline = {
            ...airline,
            policy: {
              salaryTier: DEFAULT_AIRLINE_POLICY.salaryTier,
              economyLuggagePolicy: effPol.economyLuggagePolicy,
              economyMealPolicy: effPol.economyMealPolicy,
              premiumCabinServiceStandard: effPol.premiumCabinServiceStandard,
            },
          };
          Reflect.deleteProperty(redactedAirline, 'staffProficiencyBps');
          Reflect.deleteProperty(redactedAirline, 'lastPolicyChangeMinute');
          Reflect.deleteProperty(redactedAirline, 'recentDisruptions');
          nextAirlines[aid] = redactedAirline;
          continue;
        }
      }
      nextAirlines[aid] = airline;
    }
  }

  const existingRolling = state.rollingSettledLegs;
  const nextRollingSettledLegs =
    existingRolling !== undefined &&
    existingRolling.some(
      (rec) =>
        rec.airlineId !== actorAirlineId &&
        (rec.legRevenueCents !== 0n ||
          rec.ancillaryRevenueCents !== undefined ||
          rec.legOperatingCostCents !== 0n ||
          rec.legRevenueCentsByCabin !== undefined),
    )
      ? existingRolling.map((rec) => {
          if (
            rec.airlineId !== actorAirlineId &&
            (rec.legRevenueCents !== 0n ||
              rec.ancillaryRevenueCents !== undefined ||
              rec.legOperatingCostCents !== 0n ||
              rec.legRevenueCentsByCabin !== undefined)
          ) {
            const redacted = {
              ...rec,
              legRevenueCents: 0n,
              legOperatingCostCents: 0n,
            };
            Reflect.deleteProperty(redacted, 'ancillaryRevenueCents');
            Reflect.deleteProperty(redacted, 'legRevenueCentsByCabin');
            return redacted;
          }
          return rec;
        })
      : existingRolling;
  const rollingChanged = nextRollingSettledLegs !== existingRolling;

  if (
    !airlinesChanged &&
    !schedulesChanged &&
    !fleetChanged &&
    !servicesChanged &&
    !throughChanged &&
    !offersChanged &&
    !partnershipsChanged &&
    !queueChanged &&
    !metaChanged &&
    !rollingChanged
  ) {
    return state;
  }

  const nextState: Record<string, unknown> = {
    ...state,
    ...(airlinesChanged ? { airlines: nextAirlines } : {}),
    ...(schedulesChanged ? { schedules: nextSchedules } : {}),
    ...(fleetChanged ? { fleet: nextFleet } : {}),
    ...(servicesChanged ? { services: nextServices } : {}),
    ...(throughChanged ? { throughServices: nextThroughServices } : {}),
    ...(offersChanged ? { partnershipOffers: nextOffers } : {}),
    ...(partnershipsChanged ? { partnerships: nextPartnerships } : {}),
    ...(queueChanged ? { eventQueue: filteredQueue } : {}),
    ...(rollingChanged ? { rollingSettledLegs: nextRollingSettledLegs } : {}),
  };
  delete nextState.operationalMeta;
  return nextState as unknown as WorldState;
}

export function collectAirportRingMovements(params: {
  readonly state: WorldState;
  readonly catalog: CatalogIndex;
  readonly airportIds: ReadonlySet<AirportId>;
  readonly horizonStartMinute: SimMinute;
}): Map<AirportId, number[]> {
  const { state, catalog, airportIds, horizonStartMinute } = params;
  const result = new Map<AirportId, number[]>();
  for (const id of airportIds) {
    result.set(id, []);
  }

  const fromMin = Number(horizonStartMinute);
  const toMin = fromMin + MINUTES_PER_WEEK;

  for (const aircraft of Object.values(state.fleet)) {
    if (aircraft.lifecycle === 'sold') continue;
    const sched = state.schedules[aircraft.id];
    if (!sched || getOrderedAircraftRevisions(sched).length === 0) continue;

    const legs = materializeAircraftOccurrences({
      state,
      aircraftId: aircraft.id,
      catalog,
      fromMinute: fromMin,
      toMinute: toMin,
      includeCarryIn: false,
      committedBeforeMinute: fromMin,
    });

    for (const leg of legs) {
      if (leg.departureMinute >= fromMin && leg.departureMinute < toMin && airportIds.has(leg.originId)) {
        result.get(leg.originId)?.push(floorMod(leg.departureMinute, MINUTES_PER_WEEK));
      }
      if (airportIds.has(leg.destinationId)) {
        result.get(leg.destinationId)?.push(floorMod(leg.arrivalMinute, MINUTES_PER_WEEK));
      }
    }
  }

  for (const list of result.values()) {
    list.sort((a, b) => a - b);
  }
  return result;
}

export function buildAirportSlotCurve24h(params: {
  readonly airportId: AirportId;
  readonly catalog: CatalogIndex;
  readonly existingRingMinutes: readonly number[];
  readonly proposedRingMinutes: readonly number[];
}): ForecastResponse['airportSlotCurves'][number] {
  const { airportId, catalog, existingRingMinutes, proposedRingMinutes } = params;
  const airport = catalog.airports.get(airportId);
  if (!airport) {
    throw new RangeError(`Unknown airport "${airportId}"`);
  }

  const offset = airport.utcOffsetMinutes;
  const existingByHour = new Array<number>(24).fill(0);
  const proposedByHour = new Array<number>(24).fill(0);
  const peak60ByHour = new Array<number>(24).fill(0);
  const peak15ByHour = new Array<number>(24).fill(0);

  for (const utcMin of existingRingMinutes) {
    const localMinOfDay = floorMod(utcMin + offset, MINUTES_PER_DAY);
    const h = Math.floor(localMinOfDay / 60);
    existingByHour[h] = (existingByHour[h] ?? 0) + 1;
  }

  for (const utcMin of proposedRingMinutes) {
    const localMinOfDay = floorMod(utcMin + offset, MINUTES_PER_DAY);
    const h = Math.floor(localMinOfDay / 60);
    proposedByHour[h] = (proposedByHour[h] ?? 0) + 1;
  }

  // Rolling 60m and 15m peaks across the duplicated circular week ring on proposed movements.
  const n = proposedRingMinutes.length;
  if (n > 0) {
    const doubled: number[] = [
      ...proposedRingMinutes,
      ...proposedRingMinutes.map((t) => t + MINUTES_PER_WEEK),
    ];
    let r60 = 0;
    let r15 = 0;
    for (let left = 0; left < n; left += 1) {
      const start = doubled[left];
      if (start === undefined) continue;
      while (r60 < doubled.length && (doubled[r60] ?? 0) < start + SLOT_WINDOW_60_MINUTES) {
        r60 += 1;
      }
      while (r15 < doubled.length && (doubled[r15] ?? 0) < start + SLOT_WINDOW_15_MINUTES) {
        r15 += 1;
      }
      const c60 = r60 - left;
      const c15 = r15 - left;
      const localMinOfDay = floorMod(start + offset, MINUTES_PER_DAY);
      const h = Math.floor(localMinOfDay / 60);
      if (c60 > (peak60ByHour[h] ?? 0)) {
        peak60ByHour[h] = c60;
      }
      if (c15 > (peak15ByHour[h] ?? 0)) {
        peak15ByHour[h] = c15;
      }
    }
  }

  return {
    airportId: airport.id,
    iataCode: airport.iataCode,
    utcOffsetMinutes: airport.utcOffsetMinutes,
    movementsPerHour: airport.movementsPerHour,
    movementsPer15Minutes: airport.movementsPer15Minutes,
    hourly: Array.from({ length: 24 }, (_, localHour) => ({
      localHour,
      existingMovements: existingByHour[localHour] ?? 0,
      proposedMovements: proposedByHour[localHour] ?? 0,
      peak60MinMovements: peak60ByHour[localHour] ?? 0,
      peak15MinMovements: peak15ByHour[localHour] ?? 0,
    })),
  };
}

export function buildOdDemandCurve24h(params: {
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly catalog: CatalogIndex;
  readonly rulesVersion: string;
}): ForecastResponse['local24hDemandCurves'][number] | null {
  const { originId, destinationId, catalog, rulesVersion } = params;
  const origin = catalog.airports.get(originId);
  if (!origin || originId === destinationId || !catalog.airports.has(destinationId)) {
    return null;
  }

  const staticTable = getStaticCatalogOdDemandTable(catalog, rulesVersion);
  const entry = staticTable.getPairBaseDemand(originId, destinationId);

  const bySegHour: Record<'leisure' | 'business' | 'premium', bigint[]> = {
    leisure: new Array<bigint>(24).fill(0n),
    business: new Array<bigint>(24).fill(0n),
    premium: new Array<bigint>(24).fill(0n),
  };

  if (entry) {
    for (const seg of PASSENGER_SEGMENTS) {
      const anchors = entry.getSegment84Anchors(seg);
      const targetArr = bySegHour[seg];
      for (let winIdx = 0; winIdx < WINDOWS_PER_WEEK; winIdx += 1) {
        const winCount = (anchors[winIdx * 2] ?? 0n) + (anchors[winIdx * 2 + 1] ?? 0n);
        if (winCount <= 0n) continue;
        const startHour = (winIdx % WINDOWS_PER_DAY) * 4;
        const split4 = allocateLargestRemainder(winCount, [
          { id: '0', weight: 1n },
          { id: '1', weight: 1n },
          { id: '2', weight: 1n },
          { id: '3', weight: 1n },
        ]);
        for (let hOff = 0; hOff < 4; hOff += 1) {
          const hour = (startHour + hOff) % 24;
          targetArr[hour] = (targetArr[hour] ?? 0n) + (split4[hOff]?.allocated ?? 0n);
        }
      }
    }
  }

  return {
    originId,
    destinationId,
    originUtcOffsetMinutes: origin.utcOffsetMinutes,
    weeklyPotentialDemand: (entry?.weeklyPotentialDemand ?? 0n).toString(10),
    hourly: Array.from({ length: 24 }, (_, localHour) => {
      const leisure = bySegHour.leisure[localHour] ?? 0n;
      const business = bySegHour.business[localHour] ?? 0n;
      const premium = bySegHour.premium[localHour] ?? 0n;
      const total = leisure + business + premium;
      return {
        localHour,
        leisureDemand: leisure.toString(10),
        businessDemand: business.toString(10),
        premiumDemand: premium.toString(10),
        totalDemand: total.toString(10),
      };
    }),
  };
}

/**
 * Pure static catalog read helper: aggregates an airport's local 24-hour outbound demand profile
 * across all operational destination airports in the catalog without mutating WorldState.
 */
export function buildAirportOutboundDemandCurve24h(params: {
  readonly airportId: AirportId;
  readonly catalog: CatalogIndex;
  readonly rulesVersion: string;
}): {
  readonly utcOffsetMinutes: number;
  readonly weeklyPotentialDemand: string;
  readonly hourly: ForecastResponse['local24hDemandCurves'][number]['hourly'];
} | null {
  const { airportId, catalog, rulesVersion } = params;
  const origin = catalog.airports.get(airportId);
  if (!origin) {
    return null;
  }

  const staticTable = getStaticCatalogOdDemandTable(catalog, rulesVersion);
  const bySegHour: Record<'leisure' | 'business' | 'premium', bigint[]> = {
    leisure: new Array<bigint>(24).fill(0n),
    business: new Array<bigint>(24).fill(0n),
    premium: new Array<bigint>(24).fill(0n),
  };
  let weeklyPotentialDemand = 0n;

  for (const dest of catalog.sortedAirports) {
    if (dest.id === airportId) continue;
    const entry = staticTable.getPairBaseDemand(airportId, dest.id);
    if (!entry || entry.weeklyPotentialDemand <= 0n) continue;
    weeklyPotentialDemand += entry.weeklyPotentialDemand;
    for (const seg of PASSENGER_SEGMENTS) {
      const anchors = entry.getSegment84Anchors(seg);
      const targetArr = bySegHour[seg];
      for (let winIdx = 0; winIdx < WINDOWS_PER_WEEK; winIdx += 1) {
        const winCount = (anchors[winIdx * 2] ?? 0n) + (anchors[winIdx * 2 + 1] ?? 0n);
        if (winCount <= 0n) continue;
        const startHour = (winIdx % WINDOWS_PER_DAY) * 4;
        const split4 = allocateLargestRemainder(winCount, [
          { id: '0', weight: 1n },
          { id: '1', weight: 1n },
          { id: '2', weight: 1n },
          { id: '3', weight: 1n },
        ]);
        for (let hOff = 0; hOff < 4; hOff += 1) {
          const hour = (startHour + hOff) % 24;
          targetArr[hour] = (targetArr[hour] ?? 0n) + (split4[hOff]?.allocated ?? 0n);
        }
      }
    }
  }

  return {
    utcOffsetMinutes: origin.utcOffsetMinutes,
    weeklyPotentialDemand: weeklyPotentialDemand.toString(10),
    hourly: Array.from({ length: 24 }, (_, localHour) => {
      const leisure = bySegHour.leisure[localHour] ?? 0n;
      const business = bySegHour.business[localHour] ?? 0n;
      const premium = bySegHour.premium[localHour] ?? 0n;
      const total = leisure + business + premium;
      return {
        localHour,
        leisureDemand: leisure.toString(10),
        businessDemand: business.toString(10),
        premiumDemand: premium.toString(10),
        totalDemand: total.toString(10),
      };
    }),
  };
}

/**
 * Pure, non-mutating forecast engine for `POST /api/v1/worlds/:id/forecast` (ARCHITECTURE.md §5):
 * - Never mutates caller `state`, `state.rng`, or database
 * - Redacts rival unactivated future pending revisions
 * - Returns structured validation conflicts and `earliestUnfrozenTransitionMinute` per affected aircraft
 * - Estimates per-occurrence load, revenue, operating cost, and net contribution using static OD cache
 * - Computes local 24h OD demand curves and global rolling 60m/15m airport slot curves.
 */
export function forecastCommandBatch(params: {
  readonly state: WorldState;
  readonly catalog: CatalogIndex;
  readonly airlineId: AirlineId;
  readonly batch?: CommandBatch | undefined;
  readonly nextBoundaryMinute: SimMinute;
  readonly ownPendingBatches?: readonly CommandBatch[] | undefined;
  readonly replaceBatchId?: BatchId | undefined;
  readonly amendBatches?: readonly ForecastBatchAmendmentItem[] | undefined;
}): ForecastResponse {
  const {
    state,
    catalog,
    airlineId,
    batch,
    nextBoundaryMinute,
    ownPendingBatches,
    replaceBatchId,
    amendBatches,
  } = params;

  const isRealtime = resolveWorldClockMode(state.settings) === 'realtime';
  const pendingList = ownPendingBatches ?? [];
  const pendingIdSet = new Set<string>(pendingList.map((b) => b.id));

  const amendMap = new Map<BatchId, CommandBatch>();
  const trailingBatches: CommandBatch[] = [];

  if (amendBatches !== undefined) {
    for (const item of amendBatches) {
      if (pendingIdSet.has(item.batchId)) {
        amendMap.set(item.batchId, item.batch);
      } else {
        trailingBatches.push(item.batch);
      }
    }
  }

  if (batch !== undefined) {
    if (replaceBatchId !== undefined && pendingIdSet.has(replaceBatchId)) {
      amendMap.set(replaceBatchId, batch);
    } else {
      trailingBatches.push(batch);
    }
  }

  const previewBatches: CommandBatch[] = [...amendMap.values(), ...trailingBatches];
  if (previewBatches.length === 0) {
    return {
      stateVersion: state.currentVersion,
      nextBoundaryMinute: Number(nextBoundaryMinute),
      isEstimate: true,
      valid: false,
      conflicts: [
        {
          code: 'INVALID_INPUT',
          message: 'ForecastRequest requires batch and/or non-empty amendBatches',
          details: { reason: 'EMPTY_FORECAST_REQUEST' },
        },
      ],
      earliestSafeTransitions: [],
      occurrences: [],
      totals: {
        estimatedPassengers: 0,
        estimatedRevenueCents: '0',
        estimatedOperatingCostCents: '0',
        estimatedContributionCents: '0',
      },
      local24hDemandCurves: [],
      airportSlotCurves: [],
    };
  }

  let firstAmendIdx = -1;
  for (let i = 0; i < pendingList.length; i += 1) {
    const p = pendingList[i];
    if (p && amendMap.has(p.id)) {
      firstAmendIdx = i;
      break;
    }
  }
  const prefixEndIdx = firstAmendIdx >= 0 ? firstAmendIdx : pendingList.length;

  // 1. Build isolated baseline state with rival hidden future revisions stripped and unamended prefix queued batches applied.
  let baseState = stripHiddenRivalPendingRevisions(state, airlineId);
  for (let i = 0; i < prefixEndIdx; i += 1) {
    const pending = pendingList[i];
    if (!pending) continue;
    const normalizedPending: CommandBatch = {
      id: pending.id,
      commands: pending.commands.map((env) => ({
        ...env,
        expectedVersion: baseState.currentVersion,
      })),
    };
    const applied = applyCommandBatch({
      state: baseState,
      batch: normalizedPending,
      catalog,
      nextBoundaryMinute,
      materializeOccurrences: true,
    });
    if (applied.ok) {
      baseState = applied.state;
    }
  }

  // 2. Collect referenced existing aircraft, OD pairs, and airports across all previewed batches for transition info & 24h curves.
  const referencedAircraftIds = new Set<AircraftId>();
  const referencedAircraftByBatchId = new Map<BatchId, Set<AircraftId>>();
  const touchedServiceIds = new Set<ServiceId>();
  const touchedOdKeys = new Set<string>();
  const touchedAirportIds = new Set<AirportId>();
  let earliestProposedRevisionMinute: number | null = null;

  for (const pBatch of previewBatches) {
    const batchAcSet = new Set<AircraftId>();
    referencedAircraftByBatchId.set(pBatch.id, batchAcSet);
    for (const env of pBatch.commands) {
      const cmd = env.command;
      switch (cmd.kind) {
        case 'BuyAircraft':
          if (catalog.airports.has(cmd.baseId)) {
            touchedAirportIds.add(cmd.baseId);
          }
          break;
        case 'SellAircraft':
          referencedAircraftIds.add(cmd.aircraftId);
          batchAcSet.add(cmd.aircraftId);
          break;
        case 'RetireAircraft':
          referencedAircraftIds.add(cmd.aircraftId);
          batchAcSet.add(cmd.aircraftId);
          break;
        case 'ReconfigureAircraftCabin':
          if ('aircraftId' in cmd.aircraft) {
            referencedAircraftIds.add(cmd.aircraft.aircraftId);
            batchAcSet.add(cmd.aircraft.aircraftId);
          }
          break;
        case 'UpsertService':
          touchedServiceIds.add(cmd.serviceId);
          if (catalog.airports.has(cmd.originId)) touchedAirportIds.add(cmd.originId);
          if (catalog.airports.has(cmd.destinationId)) touchedAirportIds.add(cmd.destinationId);
          if (cmd.originId !== cmd.destinationId) {
            touchedOdKeys.add(`${cmd.originId}:${cmd.destinationId}`);
          }
          break;
        case 'UpsertThroughService':
          for (const legSvcId of cmd.legServiceIds) {
            touchedServiceIds.add(legSvcId);
          }
          break;
        case 'SetAircraftSchedule':
          if ('aircraftId' in cmd.aircraft) {
            referencedAircraftIds.add(cmd.aircraft.aircraftId);
            batchAcSet.add(cmd.aircraft.aircraftId);
          }
          if (
            earliestProposedRevisionMinute === null ||
            cmd.revision.effectiveFromMinute < earliestProposedRevisionMinute
          ) {
            earliestProposedRevisionMinute = cmd.revision.effectiveFromMinute;
          }
          for (const rot of cmd.revision.rotations) {
            for (const leg of rot.legs) {
              touchedServiceIds.add(leg.serviceId);
            }
          }
          break;
        case 'CancelService':
          touchedServiceIds.add(cmd.serviceId);
          break;
        case 'CancelThroughService':
        case 'OfferPartnership':
        case 'AcceptPartnership':
        case 'EndPartnership':
        case 'SetPartnerLimit':
          break;
        case 'EstablishBase':
        case 'CloseBase':
          if (catalog.airports.has(cmd.airportId)) {
            touchedAirportIds.add(cmd.airportId);
          }
          break;
        case 'RebaseAircraft':
          referencedAircraftIds.add(cmd.aircraftId);
          batchAcSet.add(cmd.aircraftId);
          if (catalog.airports.has(cmd.newBaseId)) {
            touchedAirportIds.add(cmd.newBaseId);
          }
          break;
        case 'UpsertFlightLine':
          for (const stopId of cmd.flightLine.stopAirportIds) {
            if (catalog.airports.has(stopId)) {
              touchedAirportIds.add(stopId);
            }
          }
          for (const svcId of cmd.flightLine.legServiceIds) {
            touchedServiceIds.add(svcId);
          }
          break;
        case 'DeleteFlightLine':
        case 'SetAirlinePolicy':
          break;
        case 'CancelPendingTailTransition':
        case 'RecallAircraftToBase':
          referencedAircraftIds.add(cmd.aircraftId);
          batchAcSet.add(cmd.aircraftId);
          break;
      }
    }
  }

  const safeTransitionByAircraft = new Map<
    AircraftId,
    ForecastResponse['earliestSafeTransitions'][number]
  >();
  const safeMinuteByAircraft = new Map<AircraftId, number>();

  const recordSafeTransitionForAircraft = (st: WorldState, acId: AircraftId): void => {
    if (safeTransitionByAircraft.has(acId)) return;
    const ac = st.fleet[acId];
    if (!ac || ac.ownerAirlineId !== airlineId || ac.lifecycle === 'sold') {
      return;
    }
    const info = computeEarliestUnfrozenTransitionMinute({
      state: st,
      aircraftId: acId,
      nextBoundaryMinute,
      catalog,
    });
    const safeMin = Number(info.earliestEffectiveMinute);
    safeMinuteByAircraft.set(acId, safeMin);
    safeTransitionByAircraft.set(acId, {
      aircraftId: acId,
      earliestUnfrozenTransitionMinute: safeMin,
      effectiveBaseAirportId: info.airportAtEarliestMinute,
    });
    if (catalog.airports.has(ac.maintenanceBaseId)) {
      touchedAirportIds.add(ac.maintenanceBaseId);
    }
  };

  // 3. Replay remaining queue entries (substituting `amendMap` entries in-place at their exact `queue_order`)
  //    followed by any trailing append batches, validating downstream dependencies and collecting newly bought tails.
  interface QueueReplayStep {
    readonly batch: CommandBatch;
    readonly isPreviewTarget: boolean;
  }
  const replaySteps: QueueReplayStep[] = [];
  for (let i = prefixEndIdx; i < pendingList.length; i += 1) {
    const existing = pendingList[i];
    if (!existing) continue;
    const amended = amendMap.get(existing.id);
    if (amended !== undefined) {
      replaySteps.push({ batch: amended, isPreviewTarget: true });
    } else {
      replaySteps.push({ batch: existing, isPreviewTarget: false });
    }
  }
  for (const trailing of trailingBatches) {
    replaySteps.push({ batch: trailing, isPreviewTarget: true });
  }

  let workingState: WorldState | null = baseState;
  let lastValidState: WorldState = baseState;
  const newlyBoughtAircraftIds = new Set<AircraftId>();
  let previewFailure: {
    readonly failedBatchId: BatchId;
    readonly error: DomainValidationError;
    readonly failedCommandId?: CommandBatch['commands'][number]['id'];
  } | null = null;
  let downstreamFailure: {
    readonly failedBatchId: BatchId;
    readonly error: DomainValidationError;
    readonly failedCommandId?: CommandBatch['commands'][number]['id'];
  } | null = null;

  for (const step of replaySteps) {
    const currentWorkingState: WorldState = workingState;
    if (step.isPreviewTarget) {
      const batchAcIds = referencedAircraftByBatchId.get(step.batch.id);
      if (batchAcIds) {
        for (const acId of [...batchAcIds].sort(compareCodepoint)) {
          recordSafeTransitionForAircraft(currentWorkingState, acId);
        }
      }
    }

    const normalizedStepBatch: CommandBatch = {
      id: step.batch.id,
      commands: step.batch.commands.map((env) => ({
        ...env,
        expectedVersion: currentWorkingState.currentVersion,
      })),
    };
    const stepRes: BatchExecutionResult = isRealtime
      ? applyRealtimeCommandBatch({
          state: currentWorkingState,
          batch: normalizedStepBatch,
          catalog,
        })
      : applyCommandBatch({
          state: currentWorkingState,
          batch: normalizedStepBatch,
          catalog,
          nextBoundaryMinute,
          materializeOccurrences: true,
        });

    if (!stepRes.ok) {
      if (step.isPreviewTarget) {
        previewFailure = {
          failedBatchId: step.batch.id,
          error: stepRes.error,
          ...(stepRes.failedCommandId !== undefined
            ? { failedCommandId: stepRes.failedCommandId }
            : {}),
        };
      } else {
        downstreamFailure = {
          failedBatchId: step.batch.id,
          error: stepRes.error,
          ...(stepRes.failedCommandId !== undefined
            ? { failedCommandId: stepRes.failedCommandId }
            : {}),
        };
      }
      workingState = null;
      break;
    }

    if (step.isPreviewTarget) {
      for (const acId of Object.keys(stepRes.state.fleet)) {
        if (!currentWorkingState.fleet[acId]) {
          newlyBoughtAircraftIds.add(acId as AircraftId);
        }
      }
    }
    workingState = stepRes.state;
    lastValidState = stepRes.state;
  }

  // Ensure all referenced existing owned aircraft have earliestUnfrozenTransitionMinute computed even if an earlier batch failed.
  for (const acId of [...referencedAircraftIds].sort(compareCodepoint)) {
    recordSafeTransitionForAircraft(baseState, acId);
  }
  const earliestSafeTransitions: ForecastResponse['earliestSafeTransitions'] = [
    ...safeTransitionByAircraft.keys(),
  ]
    .sort(compareCodepoint)
    .map((acId) => safeTransitionByAircraft.get(acId))
    .filter(
      (item): item is ForecastResponse['earliestSafeTransitions'][number] => item !== undefined,
    );

  const postQueueState: WorldState | null = workingState;

  // Resolve OD pairs & airports from services present in candidate (or last valid state if failed).
  const lookupState = postQueueState ?? lastValidState;
  for (const svcId of touchedServiceIds) {
    const svc = lookupState.services[svcId];
    if (svc) {
      touchedAirportIds.add(svc.originId);
      touchedAirportIds.add(svc.destinationId);
      touchedOdKeys.add(`${svc.originId}:${svc.destinationId}`);
    }
  }
  for (const pBatch of previewBatches) {
    for (const env of pBatch.commands) {
      if (env.command.kind === 'UpsertThroughService') {
        const firstSvc = lookupState.services[env.command.legServiceIds[0] ?? ''];
        const lastSvc =
          lookupState.services[
            env.command.legServiceIds[env.command.legServiceIds.length - 1] ?? ''
          ];
        if (firstSvc && lastSvc && firstSvc.originId !== lastSvc.destinationId) {
          touchedOdKeys.add(`${firstSvc.originId}:${lastSvc.destinationId}`);
        }
      }
    }
  }

  // Compute local 24h OD demand curves from static OD cache.
  const local24hDemandCurves: ForecastResponse['local24hDemandCurves'] = [];
  for (const odKey of [...touchedOdKeys].sort(compareCodepoint)) {
    const [orig, dest] = odKey.split(':');
    if (!orig || !dest) continue;
    const curve = buildOdDemandCurve24h({
      originId: orig as AirportId,
      destinationId: dest as AirportId,
      catalog,
      rulesVersion: state.rulesVersion,
    });
    if (curve) {
      local24hDemandCurves.push(curve);
    }
  }

  const forecastEpochMinute = (() => {
    if (isRealtime) {
      const realtimeWatermark = Math.max(
        Number(state.clock.simMinute),
        Number(state.cohortGenerationWatermarkMinute),
      );
      if (realtimeWatermark === 0) {
        return asSimMinute(0);
      }
      return asSimMinute(
        Math.ceil(
          (realtimeWatermark + REALTIME_MATERIALIZATION_HORIZON_MINUTES) / MINUTES_PER_WEEK,
        ) * MINUTES_PER_WEEK,
      );
    }
    return asSimMinute(
      earliestProposedRevisionMinute !== null &&
        earliestProposedRevisionMinute > Number(nextBoundaryMinute)
        ? Math.floor(earliestProposedRevisionMinute / MINUTES_PER_WEEK) * MINUTES_PER_WEEK
        : Number(nextBoundaryMinute),
    );
  })();

  // In real-time mode, project any staged `PendingTailTransition` on touched tails into an isolated
  // shadow evaluation state at `forecastEpochMinute` so slot curves & weekly demand/revenue estimates
  // evaluate the proposed schedule/cabin even while the aircraft is currently airborne or at an outstation.
  const shadowPostQueueState: WorldState | null = (() => {
    if (!isRealtime || postQueueState === null) {
      return postQueueState;
    }
    const candidateTails = new Set<AircraftId>([
      ...referencedAircraftIds,
      ...newlyBoughtAircraftIds,
    ]);
    let changed = false;
    const nextFleet: Record<string, (typeof postQueueState.fleet)[string]> = {
      ...postQueueState.fleet,
    };
    const nextSchedules: Record<string, (typeof postQueueState.schedules)[string]> = {
      ...postQueueState.schedules,
    };
    const resetOccAircraftIds = new Set<AircraftId>();

    for (const acId of [...candidateTails].sort(compareCodepoint)) {
      const ac = postQueueState.fleet[acId];
      const pt = ac?.pendingTransition;
      if (!ac || !pt || ac.lifecycle === 'sold') {
        continue;
      }
      const acType = catalog.aircraftTypes.get(ac.typeId);
      const cleanAc = { ...ac };
      Reflect.deleteProperty(cleanAc, 'pendingTransition');

      if (pt.action.kind === 'set_schedule') {
        changed = true;
        resetOccAircraftIds.add(acId);
        nextFleet[acId] = {
          ...cleanAc,
          currentAirportId: ac.maintenanceBaseId,
          groundOccupancyUntilMinute: forecastEpochMinute,
          inFlightOccurrenceId: null,
        };
        nextSchedules[acId] = {
          aircraftId: acId,
          activeRevision: {
            revisionId: asRevisionId(`rev:forecast:${acId}:${String(forecastEpochMinute)}`),
            effectiveFromMinute: Number(forecastEpochMinute),
            rotations: [...pt.action.rotations],
          },
          pendingRevisions: [],
        };
      } else if (pt.action.kind === 'reconfigure_cabin') {
        changed = true;
        nextFleet[acId] = {
          ...cleanAc,
          ...(acType && hasRealAircraftPhysics(acType)
            ? { cabinConfig: resolveAircraftCabinConfig(acType, pt.action.cabinConfig) }
            : {}),
        };
      } else {
        changed = true;
        resetOccAircraftIds.add(acId);
        const followup =
          pt.action.kind === 'unassign_and_followup' ? pt.action : pt.action.followup;
        const targetBase = followup?.rebaseToAirportId ?? ac.maintenanceBaseId;
        nextFleet[acId] = {
          ...cleanAc,
          maintenanceBaseId: targetBase,
          currentAirportId: targetBase,
          groundOccupancyUntilMinute: forecastEpochMinute,
          inFlightOccurrenceId: null,
          ...(followup?.cabinConfig && acType && hasRealAircraftPhysics(acType)
            ? { cabinConfig: resolveAircraftCabinConfig(acType, followup.cabinConfig) }
            : {}),
          ...(followup?.sellAircraft ? { lifecycle: 'sold' as const } : {}),
        };
        nextSchedules[acId] = {
          aircraftId: acId,
          activeRevision: null,
          pendingRevisions: [],
        };
      }
    }

    if (!changed) {
      return postQueueState;
    }

    const nextOccurrences =
      resetOccAircraftIds.size > 0
        ? Object.fromEntries(
            Object.entries(postQueueState.occurrences).filter(
              ([, occ]) => !resetOccAircraftIds.has(occ.aircraftId),
            ),
          )
        : postQueueState.occurrences;

    return {
      ...postQueueState,
      fleet: nextFleet,
      schedules: nextSchedules,
      occurrences: nextOccurrences,
    };
  })();

  // Compute global 24h airport slot occupancy/capacity curves.
  // When replacing existing batch(es), baseline ring movements include unamended queued plans without the old replaced batch(es).
  let baselineForSlots = baseState;
  for (let i = prefixEndIdx; i < pendingList.length; i += 1) {
    const existing = pendingList[i];
    if (!existing || amendMap.has(existing.id)) continue;
    const normalizedUnamended: CommandBatch = {
      id: existing.id,
      commands: existing.commands.map((env) => ({
        ...env,
        expectedVersion: baselineForSlots.currentVersion,
      })),
    };
    const appliedUnamended = applyCommandBatch({
      state: baselineForSlots,
      batch: normalizedUnamended,
      catalog,
      nextBoundaryMinute,
      materializeOccurrences: true,
    });
    if (appliedUnamended.ok) {
      baselineForSlots = appliedUnamended.state;
    }
  }

  const existingMovementsByAirport = collectAirportRingMovements({
    state: baselineForSlots,
    catalog,
    airportIds: touchedAirportIds,
    horizonStartMinute: forecastEpochMinute,
  });
  const proposedMovementsByAirport =
    shadowPostQueueState !== null
      ? collectAirportRingMovements({
          state: shadowPostQueueState,
          catalog,
          airportIds: touchedAirportIds,
          horizonStartMinute: forecastEpochMinute,
        })
      : existingMovementsByAirport;

  const airportSlotCurves: ForecastResponse['airportSlotCurves'] = [...touchedAirportIds]
    .sort(compareCodepoint)
    .map((airportId) =>
      buildAirportSlotCurve24h({
        airportId,
        catalog,
        existingRingMinutes: existingMovementsByAirport.get(airportId) ?? [],
        proposedRingMinutes: proposedMovementsByAirport.get(airportId) ?? [],
      }),
    );

  if (previewFailure !== null || downstreamFailure !== null || postQueueState === null) {
    const activeError =
      previewFailure !== null
        ? previewFailure.error
        : (downstreamFailure?.error ?? {
            code: 'INVALID_INPUT',
            message: 'Forecast queue validation failed',
          });
    const activeFailedCommandId =
      previewFailure !== null
        ? previewFailure.failedCommandId
        : downstreamFailure?.failedCommandId;
    const errAcId =
      typeof activeError.details?.aircraftId === 'string'
        ? (activeError.details.aircraftId as AircraftId)
        : undefined;
    const extraDetails: Record<string, unknown> = {};
    if (errAcId !== undefined) {
      const safeMin = safeMinuteByAircraft.get(errAcId);
      if (safeMin !== undefined) {
        extraDetails.earliestSafeMinute = safeMin;
      }
    }
    if (previewFailure !== null && previewBatches.length > 1) {
      extraDetails.failedBatchId = previewFailure.failedBatchId;
    }
    if (downstreamFailure !== null) {
      extraDetails.downstreamFailedBatchId = downstreamFailure.failedBatchId;
      extraDetails.failedBatchId = downstreamFailure.failedBatchId;
    }

    return {
      stateVersion: state.currentVersion,
      nextBoundaryMinute: Number(nextBoundaryMinute),
      isEstimate: true,
      valid: false,
      conflicts: [
        {
          code: activeError.code,
          message: activeError.message,
          ...(activeFailedCommandId !== undefined
            ? { failedCommandId: activeFailedCommandId }
            : {}),
          details: normalizeDomainErrorDetails(activeError, extraDetails),
          ...(activeError.params !== undefined ? { params: activeError.params } : {}),
        },
      ],
      earliestSafeTransitions,
      occurrences: [],
      totals: {
        estimatedPassengers: 0,
        estimatedRevenueCents: '0',
        estimatedOperatingCostCents: '0',
        estimatedContributionCents: '0',
      },
      local24hDemandCurves,
      airportSlotCurves,
    };
  }

  // 4. Valid batch(es): run isolated booking allocation at forecastEpochMinute to estimate per-occurrence load & contribution.
  const evalState = shadowPostQueueState ?? postQueueState;
  const candidateForAlloc: WorldState = {
    ...evalState,
    cohortGenerationWatermarkMinute:
      evalState.cohortGenerationWatermarkMinute > forecastEpochMinute
        ? forecastEpochMinute
        : evalState.cohortGenerationWatermarkMinute,
  };

  const alloc = allocateBookingEpoch({
    state: candidateForAlloc,
    catalog,
    bookingEpochMinute: forecastEpochMinute,
  });

  // Sum locked per-leg revenue across all bookings in allocated state for each occurrence.
  const revenueByOcc = new Map<OccurrenceId, bigint>();
  for (const manifest of Object.values(alloc.state.bookings)) {
    for (let i = 0; i < manifest.itinerary.legOccurrenceIds.length; i += 1) {
      const occId = manifest.itinerary.legOccurrenceIds[i];
      const legRev = manifest.legRevenueCents[i];
      if (occId && legRev !== undefined) {
        revenueByOcc.set(occId, (revenueByOcc.get(occId) ?? 0n) + legRev);
      }
    }
  }

  const affectedAircraftIds = new Set<AircraftId>([
    ...referencedAircraftIds,
    ...newlyBoughtAircraftIds,
  ]);

  const weekStart = Number(forecastEpochMinute);
  const weekEnd = weekStart + MINUTES_PER_WEEK;

  const targetOccurrences = Object.values(alloc.state.occurrences)
    .filter((occ) => {
      if (occ.operatingAirlineId !== airlineId) return false;
      if (occ.departureMinute < weekStart || occ.departureMinute >= weekEnd) return false;
      if (affectedAircraftIds.size === 0 && touchedServiceIds.size === 0) return true;
      return affectedAircraftIds.has(occ.aircraftId) || touchedServiceIds.has(occ.serviceId);
    })
    .sort((a, b) =>
      a.departureMinute !== b.departureMinute
        ? a.departureMinute - b.departureMinute
        : compareCodepoint(a.id, b.id),
    );

  const isV1Positioning = resolveCarrierPositioningMode(alloc.state.settings) === 'v1';
  const actorPolicy = isV1Positioning
    ? getEffectiveAirlinePolicy(alloc.state.airlines[airlineId])
    : undefined;
  const actorCommonality = isV1Positioning
    ? computeAirlineFleetCommonality(alloc.state, airlineId, catalog)
    : undefined;

  const occurrences: ForecastResponse['occurrences'] = [];
  let totalPassengers = 0;
  let totalTicketRevenueCents = 0n;
  let totalAncillaryRevenueCents = 0n;
  let totalRevenueCents = 0n;
  let totalCostCents = 0n;

  for (const occ of targetOccurrences) {
    const aircraft = alloc.state.fleet[occ.aircraftId];
    const aircraftType = aircraft ? catalog.aircraftTypes.get(aircraft.typeId) : undefined;
    const origin = catalog.airports.get(occ.originId);
    const destination = catalog.airports.get(occ.destinationId);
    if (!aircraft || !aircraftType || !origin || !destination) {
      continue;
    }

    const distanceMeters = catalog.getPairDistanceMeters(occ.originId, occ.destinationId);
    const blockMinutes = occ.arrivalMinute - occ.departureMinute;
    const cost = computeLegOperatingCost({
      aircraftType,
      origin,
      destination,
      distanceMeters,
      blockMinutes,
      boardedPassengers: occ.reservedSeats,
      cabinConfig: aircraft.cabinConfig,
      fuelPriceCentsPerKg: DEFAULT_ECONOMIC_CONFIG.fuelPriceCentsPerKg,
      passengerServiceCents: DEFAULT_ECONOMIC_CONFIG.passengerServiceCents,
      ...(isV1Positioning
        ? {
            carrierPositioningMode: 'v1' as const,
            maintCommonalityMultiplierBps: actorCommonality?.maintCommonalityMultiplierBps,
            crewCommonalityMultiplierBps: actorCommonality?.crewCommonalityMultiplierBps,
            policy: actorPolicy,
            ...(occ.reservedSeatsByCabin !== undefined
              ? { boardedPassengersByCabin: occ.reservedSeatsByCabin }
              : {}),
          }
        : {}),
    });

    const ticketRevCents = revenueByOcc.get(occ.id) ?? 0n;
    const ancillaryRevCents =
      isV1Positioning && actorPolicy && occ.isFerry !== true && occ.reservedSeats > 0
        ? computeLegAncillaryRevenueCents({
            policy: actorPolicy,
            blockMinutes,
            boardedPassengers: occ.reservedSeats,
            ...(occ.reservedSeatsByCabin !== undefined
              ? { boardedPassengersByCabin: occ.reservedSeatsByCabin }
              : {}),
            aircraftType,
            cabinConfig: aircraft.cabinConfig,
          })
        : 0n;
    const revCents = ticketRevCents + ancillaryRevCents;
    const contribCents = revCents - cost.totalOperatingCostCents;
    const loadFactorBps = Number(
      divRoundHalfAwayFromZero(BigInt(occ.reservedSeats) * 10_000n, BigInt(occ.capacity)),
    );

    totalPassengers += occ.reservedSeats;
    totalTicketRevenueCents += ticketRevCents;
    totalAncillaryRevenueCents += ancillaryRevCents;
    totalRevenueCents += revCents;
    totalCostCents += cost.totalOperatingCostCents;

    occurrences.push({
      occurrenceId: occ.id,
      aircraftId: occ.aircraftId,
      revisionId: occ.revisionId,
      rotationId: occ.rotationId,
      serviceId: occ.serviceId,
      originId: occ.originId,
      destinationId: occ.destinationId,
      departureMinute: Number(occ.departureMinute),
      arrivalMinute: Number(occ.arrivalMinute),
      capacity: occ.capacity,
      estimatedBookedSeats: occ.reservedSeats,
      estimatedLoadFactorBps: loadFactorBps,
      estimatedRevenueCents: revCents.toString(10),
      estimatedTicketRevenueCents: ticketRevCents.toString(10),
      estimatedAncillaryRevenueCents: ancillaryRevCents.toString(10),
      estimatedOperatingCostCents: cost.totalOperatingCostCents.toString(10),
      estimatedContributionCents: contribCents.toString(10),
    });
  }

  return {
    stateVersion: state.currentVersion,
    nextBoundaryMinute: Number(nextBoundaryMinute),
    isEstimate: true,
    valid: true,
    conflicts: [],
    earliestSafeTransitions,
    occurrences,
    totals: {
      estimatedPassengers: totalPassengers,
      estimatedRevenueCents: totalRevenueCents.toString(10),
      estimatedTicketRevenueCents: totalTicketRevenueCents.toString(10),
      estimatedAncillaryRevenueCents: totalAncillaryRevenueCents.toString(10),
      estimatedOperatingCostCents: totalCostCents.toString(10),
      estimatedContributionCents: (totalRevenueCents - totalCostCents).toString(10),
    },
    local24hDemandCurves,
    airportSlotCurves,
  };
}
