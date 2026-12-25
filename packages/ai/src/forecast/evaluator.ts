import {
  CABIN_CLASS4_ORDER,
  MINUTES_PER_WEEK,
  asOccurrenceId,
  asRevisionId,
  asSimMinute,
  compareCodepoint,
  divRoundHalfAwayFromZero,
  hasRealAircraftPhysics,
  resolveAircraftCabinConfig,
  resolveCabinClass4SeatCounts,
  resolveCarrierPositioningMode,
  resolveEffectiveLegSeatCapacity,
  resolveWorldClockMode,
  type AircraftId,
  type AirlineId,
  type AirportId,
  type CabinClass4,
  type OccurrenceId,
  type SimMinute,
  type ThroughServiceId,
} from '@airline-tycoon/shared';
import {
  DEFAULT_BASE_ESTABLISHMENT_COST_CENTS,
  DEFAULT_ECONOMIC_CONFIG,
  MAX_THROUGH_ELAPSED_MINUTES,
  SEGMENT_COEFFICIENTS,
  activateDueScheduleRevisions,
  activateDueServiceDiscontinuations,
  allocateBookingEpoch,
  applyCommandBatch,
  computeAircraftSaleProceedsCents,
  computeAirlineFleetCommonality,
  computeAirlineWeeklyOverheadCents,
  computeLegAncillaryRevenueCents,
  computeLegOperatingCost,
  computeWeeklyDepreciationCents,
  getAirlineOperatingBaseIds,
  getEffectiveAirlinePolicy,
  getOccurrencesForAircraft,
  getOrderedAircraftRevisions,
  getStaticCatalogOdDemandTable,
  materializeAircraftOccurrences,
  stepAirlineBrandAndProficiencyForWave,
  type BatchExecutionFailure,
  type CatalogIndex,
  type CommercialServiceState,
  type DomainValidationError,
  type RollingSettledLegRecord,
  type ScheduledLegState,
  type SimulationEconomicConfig,
  type ThroughServiceState,
  type WorldState,
} from '@airline-tycoon/simulation';
import type { AiCandidatePlan } from '../candidates/generator.js';
import {
  evaluateBilateralPartnershipSynergy,
  type BilateralPartnershipSynergyReport,
} from '../candidates/partnerships.js';
import {
  BASE_ESTABLISHMENT_AMORTIZATION_WEEKS,
  classifyAircraftCategory,
  type AircraftSizeCategory,
} from '../policy/personalities.js';

/** Default multi-week planning horizon used to weight future-effective revisions & retirements. */
export const DEFAULT_AI_FORECAST_HORIZON_WEEKS = 4;

const EPOCH_FORECAST_MAX_DISPLACEMENT_MINUTES = Math.max(
  SEGMENT_COEFFICIENTS.leisure.maxDisplacementMinutes,
  SEGMENT_COEFFICIENTS.business.maxDisplacementMinutes,
  SEGMENT_COEFFICIENTS.premium.maxDisplacementMinutes,
);

const EPOCH_FORECAST_HORIZON_DURATION_MINUTES =
  MINUTES_PER_WEEK +
  2 * EPOCH_FORECAST_MAX_DISPLACEMENT_MINUTES +
  MAX_THROUGH_ELAPSED_MINUTES +
  MINUTES_PER_WEEK;

export interface PreparedMaterializedBaselineEpoch {
  readonly state: WorldState;
  readonly toMinute: number;
  readonly getAircraftLegs: (aircraftId: AircraftId) => readonly ScheduledLegState[];
}

export interface AiSingleWeekMetrics {
  readonly epochMinute: SimMinute;
  readonly revenueCents: bigint;
  readonly legOperatingCostCents: bigint;
  readonly weeklyOverheadCents: bigint;
  readonly depreciationCents: bigint;
  readonly operationalProfitCents: bigint;
  readonly boardedPassengers: bigint;
  readonly throughPassengers: bigint;
  readonly offeredSeats: bigint;
}

export interface AiRoundBaselineCache {
  readonly airlineId: AirlineId;
  readonly baselineState: WorldState;
  readonly nextBoundaryMinute: SimMinute;
  readonly catalog: CatalogIndex;
  readonly economicConfig: SimulationEconomicConfig;
  readonly currentWeeklyOperatingCostCents: bigint;
  readonly baselineSpokeCountFromHome: number;
  readonly baselineActiveThroughOdCount: number;
  readonly baselineTotalWeeklyPassengers: bigint;
  readonly publicSeatsBefore: ReadonlyMap<string, bigint>;
  readonly ownAircraftIds: readonly AircraftId[];
  readonly ownThroughServiceIds: readonly ThroughServiceId[];
  readonly baselineOdClosureNeighbors: ReadonlyMap<string, readonly string[]>;
  getMaterializedBaselineEpoch(weekOffset: number): PreparedMaterializedBaselineEpoch;
  getBaselineWeekMetrics(weekOffset: number): AiSingleWeekMetrics;
  getScopedBaselineWeekMetrics(
    weekOffset: number,
    scopeKey: string,
    onlyOdKeys: ReadonlySet<string>,
  ): AiSingleWeekMetrics;
}

function resolveEffectiveEconomicConfig(
  overrides?: Partial<SimulationEconomicConfig>,
): SimulationEconomicConfig {
  return {
    fuelPriceCentsPerKg:
      overrides?.fuelPriceCentsPerKg ?? DEFAULT_ECONOMIC_CONFIG.fuelPriceCentsPerKg,
    passengerServiceCents:
      overrides?.passengerServiceCents ?? DEFAULT_ECONOMIC_CONFIG.passengerServiceCents,
    weeklyOverheadCents:
      overrides?.weeklyOverheadCents ?? DEFAULT_ECONOMIC_CONFIG.weeklyOverheadCents,
    extraBaseWeeklyOverheadCents:
      overrides?.extraBaseWeeklyOverheadCents ??
      DEFAULT_ECONOMIC_CONFIG.extraBaseWeeklyOverheadCents,
    permittedFinancingCents:
      overrides?.permittedFinancingCents ?? DEFAULT_ECONOMIC_CONFIG.permittedFinancingCents,
  };
}

function countBaseSpokesAndActiveThroughOds(
  state: WorldState,
  airlineId: AirlineId,
  operatingBaseIds: readonly AirportId[],
  candidateOwnAircraftIds?: readonly AircraftId[],
  candidateOwnThroughServiceIds?: readonly ThroughServiceId[],
): { readonly homeSpokeCount: number; readonly activeThroughOdCount: number } {
  const activeSvcIds = new Set<string>();
  const baseSet = new Set<AirportId>(operatingBaseIds);
  const baseSpokes = new Set<string>();

  const fleetIter = candidateOwnAircraftIds
    ? candidateOwnAircraftIds.map((id) => state.fleet[id])
    : Object.values(state.fleet);

  for (const ac of fleetIter) {
    if (
      !ac ||
      ac.ownerAirlineId !== airlineId ||
      ac.lifecycle !== 'active' ||
      ac.retirementEffectiveMinute !== null
    ) {
      continue;
    }
    const revs = getOrderedAircraftRevisions(state.schedules[ac.id]);
    const finalRev = revs[revs.length - 1];
    if (!finalRev) continue;
    for (const rot of finalRev.rotations) {
      for (const leg of rot.legs) {
        const svc = state.services[leg.serviceId];
        if (!svc || svc.lifecycle !== 'active' || svc.discontinueEffectiveMinute !== null) {
          continue;
        }
        activeSvcIds.add(svc.id);
        if (baseSet.has(svc.originId)) {
          baseSpokes.add(
            operatingBaseIds.length === 1
              ? svc.destinationId
              : `${svc.originId}:${svc.destinationId}`,
          );
        } else if (baseSet.has(svc.destinationId)) {
          baseSpokes.add(
            operatingBaseIds.length === 1
              ? svc.originId
              : `${svc.destinationId}:${svc.originId}`,
          );
        }
      }
    }
  }

  const throughOds = new Set<string>();
  const tsIter = candidateOwnThroughServiceIds
    ? candidateOwnThroughServiceIds.map((id) => state.throughServices[id])
    : Object.values(state.throughServices);

  for (const ts of tsIter) {
    if (
      !ts ||
      ts.airlineId !== airlineId ||
      ts.lifecycle !== 'active' ||
      ts.discontinueEffectiveMinute !== null
    ) {
      continue;
    }
    if (ts.legServiceIds.every((id) => activeSvcIds.has(id))) {
      const f = state.services[ts.legServiceIds[0] ?? ''];
      const l = state.services[ts.legServiceIds[ts.legServiceIds.length - 1] ?? ''];
      if (f && l) {
        throughOds.add(`${f.originId}:${l.destinationId}`);
      }
    }
  }

  return {
    homeSpokeCount: baseSpokes.size,
    activeThroughOdCount: throughOds.size,
  };
}

function computeFleetDepreciationForWeek(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
  readonly weekStartMinute: number;
  readonly weekEndMinute: number;
  readonly candidateOwnAircraftIds?: readonly AircraftId[];
}): bigint {
  const { state, airlineId, weekStartMinute, weekEndMinute, candidateOwnAircraftIds } = params;

  const retirementSimMinuteByAc = new Map<string, number>();
  for (const ev of state.eventQueue) {
    if (ev.kind === 'aircraft_retirement' && typeof ev.payload.aircraftId === 'string') {
      retirementSimMinuteByAc.set(ev.payload.aircraftId, Number(ev.simMinute));
    }
  }

  let totalDepr = 0n;
  const acIds = candidateOwnAircraftIds ?? (Object.keys(state.fleet).sort(compareCodepoint) as AircraftId[]);
  for (const acId of acIds) {
    const ac = state.fleet[acId];
    if (!ac || ac.ownerAirlineId !== airlineId || ac.lifecycle === 'sold') {
      continue;
    }
    if (Number(ac.purchasedAtMinute) >= weekEndMinute) {
      continue;
    }

    if (ac.lifecycle === 'retiring') {
      const retireAt =
        retirementSimMinuteByAc.get(ac.id) ??
        (ac.retirementEffectiveMinute !== null
          ? Number(ac.retirementEffectiveMinute)
          : weekEndMinute);
      // At weekEndMinute, priority-20 staged retirements settle BEFORE priority-30 accounting close.
      // Same-minute priority-50 retirements at weekStartMinute also settle before weekEndMinute.
      if (retireAt <= weekEndMinute) {
        continue;
      }
    }

    const weeksElapsedSinceBase = Math.max(
      0,
      Math.floor((weekStartMinute - Number(ac.purchasedAtMinute)) / MINUTES_PER_WEEK),
    );
    const singleWeekDepr = computeWeeklyDepreciationCents(
      ac.purchasePriceCents,
      ac.accumulatedDepreciationCents,
    );
    const projectedAccum =
      ac.accumulatedDepreciationCents + BigInt(weeksElapsedSinceBase) * singleWeekDepr;

    totalDepr += computeWeeklyDepreciationCents(ac.purchasePriceCents, projectedAccum);
  }

  return totalDepr;
}

function resolveSteadyForecastEpochMinute(
  state: WorldState,
  commandBoundaryMinute: SimMinute,
): SimMinute {
  const isV1Realtime =
    resolveCarrierPositioningMode(state.settings) === 'v1' &&
    resolveWorldClockMode(state.settings) === 'realtime';
  if (!isV1Realtime) {
    return commandBoundaryMinute;
  }
  const wm = Math.max(
    Number(state.clock.simMinute),
    Number(state.cohortGenerationWatermarkMinute),
  );
  if (wm === 0) {
    return asSimMinute(0);
  }
  return asSimMinute(Math.ceil((wm + 1) / MINUTES_PER_WEEK) * MINUTES_PER_WEEK);
}

/**
 * Projects staged `PendingTailTransition`s and due service discontinuations onto an isolated
 * week-aligned steady-state shadow copy at `steadyEpochMinute` (`ADR 0015` + `ADR 0016`) so
 * mid-flight `SetAircraftSchedule`, `ReconfigureAircraftCabin`, and `DeleteFlightLine` recalls
 * evaluate their true post-landing steady-state weekly demand, revenue, and cost deltas.
 */
function projectRealtimeSteadyShadowState(
  state: WorldState,
  catalog: CatalogIndex,
  steadyEpochMinute: SimMinute,
): WorldState {
  if (
    resolveCarrierPositioningMode(state.settings) !== 'v1' ||
    resolveWorldClockMode(state.settings) !== 'realtime'
  ) {
    return state;
  }

  const epochNum = Number(steadyEpochMinute);
  let fleetChanged = false;
  let schedChanged = false;
  const nextFleet: Record<string, (typeof state.fleet)[string]> = { ...state.fleet };
  const nextSchedules: Record<string, (typeof state.schedules)[string]> = { ...state.schedules };
  const resetAircraftIds = new Set<AircraftId>();

  for (const acId of Object.keys(state.fleet).sort(compareCodepoint) as AircraftId[]) {
    const ac = state.fleet[acId];
    const pt = ac?.pendingTransition;
    if (!ac || !pt || ac.lifecycle === 'sold') {
      continue;
    }
    const acType = catalog.aircraftTypes.get(ac.typeId);
    const cleanAc = { ...ac };
    Reflect.deleteProperty(cleanAc, 'pendingTransition');
    fleetChanged = true;

    if (pt.action.kind === 'set_schedule') {
      schedChanged = true;
      resetAircraftIds.add(acId);
      nextFleet[acId] = {
        ...cleanAc,
        currentAirportId: ac.maintenanceBaseId,
        groundOccupancyUntilMinute: steadyEpochMinute,
        inFlightOccurrenceId: null,
      };
      nextSchedules[acId] = {
        aircraftId: acId,
        activeRevision:
          pt.action.rotations.length > 0
            ? {
                revisionId: asRevisionId(`rev:ai-shadow:${acId}:${String(epochNum)}`),
                effectiveFromMinute: epochNum,
                rotations: [...pt.action.rotations],
              }
            : null,
        pendingRevisions: [],
      };
    } else if (pt.action.kind === 'reconfigure_cabin') {
      resetAircraftIds.add(acId);
      nextFleet[acId] = {
        ...cleanAc,
        ...(acType && hasRealAircraftPhysics(acType)
          ? { cabinConfig: resolveAircraftCabinConfig(acType, pt.action.cabinConfig) }
          : {}),
      };
    } else {
      schedChanged = true;
      resetAircraftIds.add(acId);
      const followup =
        pt.action.kind === 'unassign_and_followup' ? pt.action : pt.action.followup;
      const targetBase = followup?.rebaseToAirportId ?? ac.maintenanceBaseId;
      nextFleet[acId] = {
        ...cleanAc,
        maintenanceBaseId: targetBase,
        currentAirportId: targetBase,
        groundOccupancyUntilMinute: steadyEpochMinute,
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

  let servicesChanged = false;
  const nextServices: Record<string, CommercialServiceState> = { ...state.services };
  for (const [svcId, svc] of Object.entries(state.services)) {
    if (
      svc.lifecycle === 'discontinuing' &&
      svc.discontinueEffectiveMinute !== null &&
      Number(svc.discontinueEffectiveMinute) <= epochNum
    ) {
      nextServices[svcId] = { ...svc, lifecycle: 'discontinued' };
      servicesChanged = true;
    }
  }

  let throughChanged = false;
  const nextThrough: Record<string, ThroughServiceState> = { ...state.throughServices };
  for (const [tsId, ts] of Object.entries(state.throughServices)) {
    if (
      ts.lifecycle === 'discontinuing' &&
      ts.discontinueEffectiveMinute !== null &&
      Number(ts.discontinueEffectiveMinute) <= epochNum
    ) {
      nextThrough[tsId] = { ...ts, lifecycle: 'discontinued' };
      throughChanged = true;
    }
  }

  if (!fleetChanged && !schedChanged && !servicesChanged && !throughChanged) {
    return state;
  }

  let nextOccurrences = state.occurrences;
  let nextBookings = state.bookings;
  if (resetAircraftIds.size > 0) {
    const filteredOccs: Record<string, ScheduledLegState> = {};
    for (const [occId, occ] of Object.entries(state.occurrences)) {
      if (resetAircraftIds.has(occ.aircraftId) && Number(occ.departureMinute) >= epochNum) {
        continue;
      }
      filteredOccs[occId] = occ;
    }
    const filteredBookings: Record<string, (typeof state.bookings)[string]> = {};
    for (const [bId, b] of Object.entries(state.bookings)) {
      if (b.itinerary.legOccurrenceIds.every((id) => filteredOccs[id] !== undefined)) {
        filteredBookings[bId] = b;
      }
    }
    nextOccurrences = filteredOccs;
    nextBookings = filteredBookings;
  }

  return {
    ...state,
    ...(fleetChanged ? { fleet: nextFleet } : {}),
    ...(schedChanged ? { schedules: nextSchedules } : {}),
    ...(servicesChanged ? { services: nextServices } : {}),
    ...(throughChanged ? { throughServices: nextThrough } : {}),
    occurrences: nextOccurrences,
    bookings: nextBookings,
  };
}

/**
 * Projects 56 waves (2 weeks) of `stepAirlineBrandAndProficiencyForWave` over the acting airline's
 * steady-state scheduled commercial legs so `SetAirlinePolicy`, `ReconfigureAircraftCabin`,
 * `BuyAircraft` proficiency dilution, and fare value-alignment impacts on `Premiumness` and
 * `Satisfaction` are valued accurately by `allocateBookingEpoch`.
 */
function projectConvergedV1AirlineBrand(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
  readonly catalog: CatalogIndex;
  readonly asOfMinute: number;
}): WorldState {
  const { state, airlineId, catalog, asOfMinute } = params;
  if (resolveCarrierPositioningMode(state.settings) !== 'v1') {
    return state;
  }
  const airline = state.airlines[airlineId];
  if (!airline || airline.status === 'bankrupt') {
    return state;
  }

  const synthLegs: RollingSettledLegRecord[] = [];
  const arrMin = asSimMinute(Math.max(0, asOfMinute - 60));
  const depBase = Math.max(0, asOfMinute - 180);
  let synthIdx = 0;

  for (const acId of Object.keys(state.fleet).sort(compareCodepoint)) {
    const ac = state.fleet[acId];
    if (
      !ac ||
      ac.ownerAirlineId !== airlineId ||
      ac.lifecycle !== 'active' ||
      ac.retirementEffectiveMinute !== null
    ) {
      continue;
    }
    const acType = catalog.aircraftTypes.get(ac.typeId);
    if (!acType) continue;
    const revs = getOrderedAircraftRevisions(state.schedules[ac.id]);
    const finalRev = revs[revs.length - 1];
    if (!finalRev || finalRev.rotations.length === 0) continue;

    const seatsByCabin = resolveCabinClass4SeatCounts(acType, ac.cabinConfig);
    const freqBySvc = new Map<string, number>();
    for (const rot of finalRev.rotations) {
      for (const leg of rot.legs) {
        freqBySvc.set(leg.serviceId, (freqBySvc.get(leg.serviceId) ?? 0) + 1);
      }
    }

    for (const [svcId, freq] of freqBySvc.entries()) {
      const svc = state.services[svcId];
      if (!svc || svc.lifecycle === 'discontinued') continue;
      const dist = catalog.getPairDistanceMeters(svc.originId, svc.destinationId);
      const blockMin = Math.max(20, computeLegBlockMinutesForBrand(dist, acType.cruiseKmh));
      const mult = Math.max(1, freq);
      const offeredByCabin: Record<CabinClass4, number> = {
        economy: seatsByCabin.economy * mult,
        premiumEconomy: seatsByCabin.premiumEconomy * mult,
        business: seatsByCabin.business * mult,
        first: seatsByCabin.first * mult,
      };
      const boardedByCabin: Record<CabinClass4, number> = {
        economy: Math.round(offeredByCabin.economy * 0.68),
        premiumEconomy: Math.round(offeredByCabin.premiumEconomy * 0.68),
        business: Math.round(offeredByCabin.business * 0.68),
        first: Math.round(offeredByCabin.first * 0.68),
      };
      const totOffered =
        offeredByCabin.economy +
        offeredByCabin.premiumEconomy +
        offeredByCabin.business +
        offeredByCabin.first;
      const totBoarded =
        boardedByCabin.economy +
        boardedByCabin.premiumEconomy +
        boardedByCabin.business +
        boardedByCabin.first;
      if (totOffered <= 0) continue;

      let ticketRev = 0n;
      const ticketRevByCabin: Partial<Record<CabinClass4, bigint>> = {};
      for (const cls of CABIN_CLASS4_ORDER) {
        const pax = boardedByCabin[cls];
        if (pax <= 0) continue;
        const fare = svc.cabinFaresCents?.[cls] ?? svc.fareCents;
        const rev = BigInt(pax) * fare;
        ticketRev += rev;
        ticketRevByCabin[cls] = rev;
      }

      synthIdx += 1;
      synthLegs.push({
        occurrenceId: asOccurrenceId(`occ:synth:${ac.id}:${String(synthIdx)}`),
        serviceId: svc.id,
        airlineId,
        aircraftTypeId: ac.typeId,
        originId: svc.originId,
        destinationId: svc.destinationId,
        departureMinute: asSimMinute(Math.max(0, depBase - blockMin)),
        arrivalMinute: arrMin,
        offeredSeats: totOffered,
        boardedPassengers: totBoarded,
        legRevenueCents: ticketRev,
        ancillaryRevenueCents: 0n,
        legOperatingCostCents: 0n,
        offeredSeatsByCabin: offeredByCabin,
        boardedPassengersByCabin: boardedByCabin,
        legRevenueCentsByCabin: ticketRevByCabin,
      });
    }
  }

  if (synthLegs.length === 0 && (state.rollingSettledLegs?.length ?? 0) === 0) {
    return state;
  }

  const convergedAirline = stepAirlineBrandAndProficiencyForWave({
    state,
    airline,
    catalog,
    asOfMinute,
    settledCommercialLegs: synthLegs,
    waveCount: 56,
  });

  return {
    ...state,
    airlines: {
      ...state.airlines,
      [airlineId]: convergedAirline,
    },
  };
}

function computeLegBlockMinutesForBrand(distanceMeters: number, cruiseKmh: number): number {
  const safeCruise = Math.max(180, cruiseKmh);
  return Math.max(25, Math.round((distanceMeters / 1_000 / safeCruise) * 60) + 25);
}

function prepareEpochStateBeforeMaterialization(
  state: WorldState,
  epochMinute: SimMinute,
  baseNextBoundaryMinute: SimMinute,
): WorldState {
  const epochNum = Number(epochMinute);
  let prepared = state;
  if (epochNum > Number(baseNextBoundaryMinute)) {
    prepared = activateDueServiceDiscontinuations(
      activateDueScheduleRevisions(prepared, epochMinute),
      epochMinute,
    );
    const carryOccurrences: Record<string, (typeof prepared.occurrences)[string]> = {};
    for (const [id, occ] of Object.entries(prepared.occurrences)) {
      if (Number(occ.departureMinute) >= epochNum) {
        if (occ.frozen || occ.reservedSeats > 0) {
          carryOccurrences[id] = occ;
        }
      } else if (Number(occ.arrivalMinute) + occ.reservedDwellAfterArrivalMinutes > epochNum) {
        carryOccurrences[id] = occ;
      }
    }
    const carryBookings: Record<string, (typeof prepared.bookings)[string]> = {};
    for (const [bId, b] of Object.entries(prepared.bookings)) {
      if (b.itinerary.legOccurrenceIds.every((occId) => carryOccurrences[occId] !== undefined)) {
        carryBookings[bId] = b;
      }
    }
    prepared = {
      ...prepared,
      occurrences: carryOccurrences,
      bookings: carryBookings,
      cohortGenerationWatermarkMinute: epochMinute,
    };
  } else if (Number(prepared.cohortGenerationWatermarkMinute) > epochNum) {
    prepared = {
      ...prepared,
      cohortGenerationWatermarkMinute: epochMinute,
    };
  }
  return prepared;
}

function evaluateSingleEpochForAirline(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
  readonly catalog: CatalogIndex;
  readonly epochMinute: SimMinute;
  readonly baseNextBoundaryMinute: SimMinute;
  readonly economicConfig: SimulationEconomicConfig;
  readonly onlyOdKeys?: ReadonlySet<string>;
  readonly preMaterialized?: boolean;
  readonly lazyAircraftOccurrences?: (aircraftId: AircraftId) => readonly ScheduledLegState[];
  readonly preMaterializedDelta?: Parameters<typeof allocateBookingEpoch>[0]['preMaterializedDelta'];
  readonly candidateOwnAircraftIds?: readonly AircraftId[];
}): AiSingleWeekMetrics {
  const {
    state,
    airlineId,
    catalog,
    epochMinute,
    baseNextBoundaryMinute,
    economicConfig,
    onlyOdKeys,
    preMaterialized,
    lazyAircraftOccurrences,
    preMaterializedDelta,
    candidateOwnAircraftIds,
  } = params;

  const epochNum = Number(epochMinute);
  const weekEndNum = epochNum + MINUTES_PER_WEEK;

  const prepared = preMaterialized
    ? state
    : prepareEpochStateBeforeMaterialization(state, epochMinute, baseNextBoundaryMinute);

  const allocated = allocateBookingEpoch({
    state: prepared,
    catalog,
    bookingEpochMinute: epochMinute,
    coalesceEpochManifests: true,
    ...(onlyOdKeys ? { onlyOdKeys } : {}),
    ...(preMaterialized !== undefined ? { preMaterialized } : {}),
    ...(lazyAircraftOccurrences ? { lazyAircraftOccurrences } : {}),
    ...(preMaterializedDelta !== undefined ? { preMaterializedDelta } : {}),
  });

  const revenueByOcc = new Map<OccurrenceId, bigint>();
  const manifestPaxByOcc = new Map<OccurrenceId, number>();
  const throughPaxByOcc = new Map<OccurrenceId, bigint>();

  for (const manifest of Object.values(allocated.state.bookings)) {
    const isThrough = manifest.itinerary.legOccurrenceIds.length > 1;
    for (let i = 0; i < manifest.itinerary.legOccurrenceIds.length; i += 1) {
      const occId = manifest.itinerary.legOccurrenceIds[i];
      const legRev = manifest.legRevenueCents[i];
      if (!occId || legRev === undefined) continue;
      revenueByOcc.set(occId, (revenueByOcc.get(occId) ?? 0n) + legRev);
      manifestPaxByOcc.set(occId, (manifestPaxByOcc.get(occId) ?? 0) + manifest.passengerCount);
      if (isThrough && i === 0) {
        throughPaxByOcc.set(
          occId,
          (throughPaxByOcc.get(occId) ?? 0n) + BigInt(manifest.passengerCount),
        );
      }
    }
  }

  let revenueCents = 0n;
  let legOperatingCostCents = 0n;
  let boardedPassengers = 0n;
  let throughPassengers = 0n;
  let offeredSeats = 0n;
  const isV1Positioning = resolveCarrierPositioningMode(prepared.settings) === 'v1';
  // CRITICAL (`ADR 0016 §2.2.3`): Compute `(M, F, C)` commonality on the FULL unpruned `prepared`
  // fleet — NEVER on `allocated.state`, because `onlyOdKeys` prunes `allocated.state.fleet` down
  // to `relevantFleet` touching `onlyOdKeys`!
  const actorPolicy = isV1Positioning
    ? getEffectiveAirlinePolicy(prepared.airlines[airlineId])
    : undefined;
  const actorCommonality = isV1Positioning
    ? computeAirlineFleetCommonality(prepared, airlineId, catalog)
    : undefined;

  for (const occId of Object.keys(allocated.state.occurrences).sort(compareCodepoint)) {
    const occ = allocated.state.occurrences[occId];
    if (!occ || occ.operatingAirlineId !== airlineId) continue;
    if (Number(occ.departureMinute) < epochNum || Number(occ.departureMinute) >= weekEndNum) {
      continue;
    }
    const ac = prepared.fleet[occ.aircraftId] ?? allocated.state.fleet[occ.aircraftId];
    const acType = ac ? catalog.aircraftTypes.get(ac.typeId) : undefined;
    const origin = catalog.airports.get(occ.originId);
    const destination = catalog.airports.get(occ.destinationId);
    if (!ac || !acType || !origin || !destination) continue;

    const distanceMeters = catalog.getPairDistanceMeters(occ.originId, occ.destinationId);
    const blockMinutes = occ.arrivalMinute - occ.departureMinute;

    const cost = computeLegOperatingCost({
      aircraftType: acType,
      origin,
      destination,
      distanceMeters,
      blockMinutes,
      boardedPassengers: occ.reservedSeats,
      cabinConfig: ac.cabinConfig,
      fuelPriceCentsPerKg: economicConfig.fuelPriceCentsPerKg,
      passengerServiceCents: economicConfig.passengerServiceCents,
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

    let occRev = revenueByOcc.get(occ.id) ?? 0n;
    const manifestedSeats = manifestPaxByOcc.get(occ.id) ?? 0;
    if (occ.reservedSeats > manifestedSeats) {
      // Defensive support for synthetic test fixtures with pre-frozen reservedSeats lacking full manifests.
      const svcFare = allocated.state.services[occ.serviceId]?.fareCents ?? 0n;
      occRev += BigInt(occ.reservedSeats - manifestedSeats) * svcFare;
    }
    if (isV1Positioning && actorPolicy && occ.isFerry !== true && occ.reservedSeats > 0) {
      occRev += computeLegAncillaryRevenueCents({
        policy: actorPolicy,
        blockMinutes,
        boardedPassengers: occ.reservedSeats,
        ...(occ.reservedSeatsByCabin !== undefined
          ? { boardedPassengersByCabin: occ.reservedSeatsByCabin }
          : {}),
        aircraftType: acType,
        cabinConfig: ac.cabinConfig,
      });
    }

    revenueCents += occRev;
    legOperatingCostCents += cost.totalOperatingCostCents;
    boardedPassengers += BigInt(occ.reservedSeats);
    throughPassengers += throughPaxByOcc.get(occ.id) ?? 0n;
    offeredSeats += BigInt(occ.capacity);
  }

  // Capture fleet-wide commonality `(F, M, C)` and `SetAirlinePolicy` operating-cost / ancillary
  // spillover across the airline's untouched scheduled legs outside `onlyOdKeys` in `O(|ownFleet|)`.
  if (isV1Positioning && onlyOdKeys !== undefined && candidateOwnAircraftIds) {
    for (const acId of candidateOwnAircraftIds) {
      const ac = prepared.fleet[acId];
      if (!ac || ac.ownerAirlineId !== airlineId || ac.lifecycle === 'sold') continue;
      const acType = catalog.aircraftTypes.get(ac.typeId);
      if (!acType) continue;
      const seatsByCabin = resolveCabinClass4SeatCounts(acType, ac.cabinConfig);
      const acLegs =
        preMaterializedDelta?.occurrenceOverridesByAircraft.get(acId) ??
        (lazyAircraftOccurrences
          ? lazyAircraftOccurrences(acId)
          : getOccurrencesForAircraft(prepared.occurrences, acId));

      for (const occ of acLegs) {
        if (occ.operatingAirlineId !== airlineId || occ.isFerry === true) continue;
        if (Number(occ.departureMinute) < epochNum || Number(occ.departureMinute) >= weekEndNum) {
          continue;
        }
        if (allocated.state.occurrences[occ.id] !== undefined) {
          continue; // Already evaluated inside allocated scope
        }
        const origin = catalog.airports.get(occ.originId);
        const destination = catalog.airports.get(occ.destinationId);
        if (!origin || !destination) continue;

        const distanceMeters = catalog.getPairDistanceMeters(occ.originId, occ.destinationId);
        const blockMinutes = occ.arrivalMinute - occ.departureMinute;
        const estBoardedByCabin: Record<CabinClass4, number> = {
          economy: Math.round(seatsByCabin.economy * 0.68),
          premiumEconomy: Math.round(seatsByCabin.premiumEconomy * 0.68),
          business: Math.round(seatsByCabin.business * 0.68),
          first: Math.round(seatsByCabin.first * 0.68),
        };
        const estBoarded =
          occ.reservedSeats > 0
            ? occ.reservedSeats
            : Math.min(
                occ.capacity,
                estBoardedByCabin.economy +
                  estBoardedByCabin.premiumEconomy +
                  estBoardedByCabin.business +
                  estBoardedByCabin.first,
              );

        const cost = computeLegOperatingCost({
          aircraftType: acType,
          origin,
          destination,
          distanceMeters,
          blockMinutes,
          boardedPassengers: estBoarded,
          cabinConfig: ac.cabinConfig,
          fuelPriceCentsPerKg: economicConfig.fuelPriceCentsPerKg,
          passengerServiceCents: economicConfig.passengerServiceCents,
          carrierPositioningMode: 'v1',
          maintCommonalityMultiplierBps: actorCommonality?.maintCommonalityMultiplierBps,
          crewCommonalityMultiplierBps: actorCommonality?.crewCommonalityMultiplierBps,
          policy: actorPolicy,
          boardedPassengersByCabin: estBoardedByCabin,
        });
        legOperatingCostCents += cost.totalOperatingCostCents;

        const svc = prepared.services[occ.serviceId];
        if (svc && estBoarded > 0) {
          let ticketRev = 0n;
          for (const cls of CABIN_CLASS4_ORDER) {
            const p = estBoardedByCabin[cls];
            if (p <= 0) continue;
            ticketRev += BigInt(p) * (svc.cabinFaresCents?.[cls] ?? svc.fareCents);
          }
          const ancRev = actorPolicy
            ? computeLegAncillaryRevenueCents({
                policy: actorPolicy,
                blockMinutes,
                boardedPassengers: estBoarded,
                boardedPassengersByCabin: estBoardedByCabin,
                aircraftType: acType,
                cabinConfig: ac.cabinConfig,
              })
            : 0n;
          revenueCents += ticketRev + ancRev;
        }
      }
    }
  }

  const depreciationCents = computeFleetDepreciationForWeek({
    state: prepared,
    airlineId,
    weekStartMinute: epochNum,
    weekEndMinute: weekEndNum,
    ...(candidateOwnAircraftIds ? { candidateOwnAircraftIds } : {}),
  });

  const airlineForOverhead = prepared.airlines[airlineId];
  const weeklyOverheadCents = computeAirlineWeeklyOverheadCents({
    operatingBaseCount: airlineForOverhead
      ? getAirlineOperatingBaseIds(airlineForOverhead).length
      : 1,
    baseWeeklyOverheadCents: economicConfig.weeklyOverheadCents,
    extraBaseWeeklyOverheadCents:
      prepared.settings.extraBaseWeeklyOverheadCents ?? economicConfig.extraBaseWeeklyOverheadCents,
  });

  const operationalProfitCents =
    revenueCents -
    legOperatingCostCents -
    weeklyOverheadCents -
    depreciationCents;

  return {
    epochMinute,
    revenueCents,
    legOperatingCostCents,
    weeklyOverheadCents,
    depreciationCents,
    operationalProfitCents,
    boardedPassengers,
    throughPassengers,
    offeredSeats,
  };
}

/**
 * Creates a memoized per-round baseline forecast cache so baseline booking allocations
 * are evaluated at most once per distinct horizon week offset across all candidates in the round.
 */
export function createAiRoundBaselineCache(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
  readonly nextBoundaryMinute: SimMinute;
  readonly catalog: CatalogIndex;
  readonly currentWeeklyOperatingCostCents: bigint;
  readonly economicConfig?: Partial<SimulationEconomicConfig>;
}): AiRoundBaselineCache {
  const { state, airlineId, nextBoundaryMinute, catalog } = params;
  const economicConfig = resolveEffectiveEconomicConfig(params.economicConfig);
  const airline = state.airlines[airlineId];
  if (!airline) {
    throw new RangeError(`Unknown airline "${airlineId}" in createAiRoundBaselineCache`);
  }

  // Precompute public seats by OD, own fleet/through IDs, and through-OD closure adjacency once per round.
  const publicSeatsBefore = new Map<string, bigint>();
  const ownActiveOdKeys = new Set<string>();
  const ownActiveSvcIds = new Set<string>();
  const ownAircraftIds: AircraftId[] = [];
  const ownThroughServiceIds: ThroughServiceId[] = [];
  let ownWeeklySeatsOffered = 0n;

  for (const acIdStr of Object.keys(state.fleet).sort(compareCodepoint)) {
    const ac = state.fleet[acIdStr];
    if (!ac) continue;
    if (ac.ownerAirlineId === airlineId) {
      ownAircraftIds.push(ac.id);
    }
    if (ac.lifecycle !== 'active' || ac.retirementEffectiveMinute !== null) continue;
    const acType = catalog.aircraftTypes.get(ac.typeId);
    if (!acType) continue;
    const revs = getOrderedAircraftRevisions(state.schedules[ac.id]);
    const finalRev = revs[revs.length - 1];
    if (!finalRev) continue;
    for (const rot of finalRev.rotations) {
      for (const leg of rot.legs) {
        const svc = state.services[leg.serviceId];
        if (!svc || svc.lifecycle === 'discontinued') continue;
        const odKey = `${svc.originId}:${svc.destinationId}`;
        const capBig = BigInt(
          resolveEffectiveLegSeatCapacity(acType, ac.cabinConfig, svc.maxBoardedPassengers),
        );
        publicSeatsBefore.set(odKey, (publicSeatsBefore.get(odKey) ?? 0n) + capBig);
        if (ac.ownerAirlineId === airlineId) {
          ownActiveOdKeys.add(odKey);
          ownActiveSvcIds.add(svc.id);
          ownWeeklySeatsOffered += capBig;
        }
      }
    }
  }

  const closureEdges = new Map<string, Set<string>>();
  const addClosureClique = (ods: readonly string[]): void => {
    for (let i = 0; i < ods.length; i += 1) {
      const a = ods[i];
      if (!a) continue;
      let set = closureEdges.get(a);
      if (!set) {
        set = new Set<string>();
        closureEdges.set(a, set);
      }
      for (let j = 0; j < ods.length; j += 1) {
        const b = ods[j];
        if (b && b !== a) {
          set.add(b);
        }
      }
    }
  };

  for (const ts of Object.values(state.throughServices)) {
    if (ts.airlineId === airlineId) {
      ownThroughServiceIds.push(ts.id);
    }
    const f = state.services[ts.legServiceIds[0] ?? ''];
    const l = state.services[ts.legServiceIds[ts.legServiceIds.length - 1] ?? ''];
    if (f && l) {
      const clique: string[] = [`${f.originId}:${l.destinationId}`];
      for (const legId of ts.legServiceIds) {
        const legSvc = state.services[legId];
        if (legSvc) {
          clique.push(`${legSvc.originId}:${legSvc.destinationId}`);
        }
      }
      addClosureClique(clique);
      if (
        ts.airlineId === airlineId &&
        ts.lifecycle !== 'discontinued' &&
        ts.legServiceIds.some((id) => ownActiveSvcIds.has(id))
      ) {
        ownActiveOdKeys.add(`${f.originId}:${l.destinationId}`);
      }
    }
  }

  const baselineOdClosureNeighbors = new Map<string, readonly string[]>();
  for (const [k, set] of closureEdges.entries()) {
    baselineOdClosureNeighbors.set(k, [...set]);
  }

  const netCounts = countBaseSpokesAndActiveThroughOds(
    state,
    airlineId,
    getAirlineOperatingBaseIds(airline),
    ownAircraftIds,
    ownThroughServiceIds,
  );

  const isV1Positioning = resolveCarrierPositioningMode(state.settings) === 'v1';
  const steadyEpochMinute = resolveSteadyForecastEpochMinute(state, nextBoundaryMinute);
  const steadyEpochNum = Number(steadyEpochMinute);
  const nextBoundaryNum = Number(nextBoundaryMinute);
  // Prune already-completed historical bookings & finished prior-week occurrences from the isolated
  // planning baseline ONCE per round so multi-candidate evaluation stays O(1) across 52+ week campaigns.
  const activeOccurrences: Record<string, (typeof state.occurrences)[string]> = {};
  for (const [occId, occ] of Object.entries(state.occurrences)) {
    if (Number(occ.arrivalMinute) + occ.reservedDwellAfterArrivalMinutes > nextBoundaryNum) {
      activeOccurrences[occId] = occ;
    }
  }
  const activeBookings: Record<string, (typeof state.bookings)[string]> = {};
  for (const [bId, b] of Object.entries(state.bookings)) {
    if (b.status !== 'completed') {
      activeBookings[bId] = b;
    }
  }
  const prunedState: WorldState = {
    ...state,
    occurrences: activeOccurrences,
    bookings: activeBookings,
  };
  const forecastBaseState = isV1Positioning
    ? projectConvergedV1AirlineBrand({
        state: projectRealtimeSteadyShadowState(prunedState, catalog, steadyEpochMinute),
        airlineId,
        catalog,
        asOfMinute: steadyEpochNum,
      })
    : prunedState;

  const weekCache = new Map<number, AiSingleWeekMetrics>();
  const scopedWeekCache = new Map<string, AiSingleWeekMetrics>();
  const materializedEpochCache = new Map<number, PreparedMaterializedBaselineEpoch>();

  let baselineMaxEffective = steadyEpochNum;
  for (const sched of Object.values(forecastBaseState.schedules)) {
    for (const rev of getOrderedAircraftRevisions(sched)) {
      if (rev.effectiveFromMinute > baselineMaxEffective) {
        baselineMaxEffective = rev.effectiveFromMinute;
      }
    }
  }

  const getMaterializedBaselineEpoch = (weekOffset: number): PreparedMaterializedBaselineEpoch => {
    const hit = materializedEpochCache.get(weekOffset);
    if (hit) return hit;
    const epochNum = steadyEpochNum + weekOffset * MINUTES_PER_WEEK;
    const epochMin = asSimMinute(epochNum);
    const prepared = prepareEpochStateBeforeMaterialization(
      forecastBaseState,
      epochMin,
      nextBoundaryMinute,
    );
    const toMinute = Math.max(
      epochNum + EPOCH_FORECAST_HORIZON_DURATION_MINUTES,
      baselineMaxEffective + MINUTES_PER_WEEK,
    );
    const legsByAc = new Map<AircraftId, readonly ScheduledLegState[]>();
    const getAircraftLegs = (acId: AircraftId): readonly ScheduledLegState[] => {
      const cached = legsByAc.get(acId);
      if (cached) return cached;
      const retained = new Map<string, ScheduledLegState>();
      for (const occ of getOccurrencesForAircraft(prepared.occurrences, acId)) {
        if (occ.frozen || occ.reservedSeats > 0 || Number(occ.departureMinute) < epochNum) {
          retained.set(occ.id, occ);
        }
      }
      const materialized = materializeAircraftOccurrences({
        state: prepared,
        aircraftId: acId,
        catalog,
        fromMinute: epochNum,
        toMinute,
        includeCarryIn: false,
        committedBeforeMinute: epochNum,
      });
      for (const occ of materialized) {
        if (!retained.has(occ.id)) {
          retained.set(occ.id, occ);
        }
      }
      const list = [...retained.values()];
      legsByAc.set(acId, list);
      return list;
    };
    const entry: PreparedMaterializedBaselineEpoch = { state: prepared, toMinute, getAircraftLegs };
    materializedEpochCache.set(weekOffset, entry);
    return entry;
  };

  const getBaselineWeekMetrics = (weekOffset: number): AiSingleWeekMetrics => {
    const existing = weekCache.get(weekOffset);
    if (existing) return existing;
    const epochMin = asSimMinute(steadyEpochNum + weekOffset * MINUTES_PER_WEEK);
    const mat = getMaterializedBaselineEpoch(weekOffset);
    const computed = evaluateSingleEpochForAirline({
      state: mat.state,
      airlineId,
      catalog,
      epochMinute: epochMin,
      baseNextBoundaryMinute: nextBoundaryMinute,
      economicConfig,
      onlyOdKeys: ownActiveOdKeys,
      preMaterialized: true,
      lazyAircraftOccurrences: mat.getAircraftLegs,
      candidateOwnAircraftIds: ownAircraftIds,
    });
    weekCache.set(weekOffset, computed);
    return computed;
  };

  const getScopedBaselineWeekMetrics = (
    weekOffset: number,
    scopeKey: string,
    onlyOdKeys: ReadonlySet<string>,
  ): AiSingleWeekMetrics => {
    const cacheKey = `${String(weekOffset)}|${scopeKey}`;
    const existing = scopedWeekCache.get(cacheKey);
    if (existing) return existing;
    const epochMin = asSimMinute(steadyEpochNum + weekOffset * MINUTES_PER_WEEK);
    const mat = getMaterializedBaselineEpoch(weekOffset);
    const computed = evaluateSingleEpochForAirline({
      state: mat.state,
      airlineId,
      catalog,
      epochMinute: epochMin,
      baseNextBoundaryMinute: nextBoundaryMinute,
      economicConfig,
      onlyOdKeys,
      preMaterialized: true,
      lazyAircraftOccurrences: mat.getAircraftLegs,
      candidateOwnAircraftIds: ownAircraftIds,
    });
    scopedWeekCache.set(cacheKey, computed);
    return computed;
  };

  // Prime offset 0 on own active markets when network is compact (`<= 32` ODs, preserving M1-M4 & M3 52-week hashes bit-for-bit);
  // for large scale Tier-M / Tier-L carriers (`> 32` ODs), avoid running a mega-scope 2-hop world allocation 3x per carrier!
  let currentWeeklyOperatingCostCents = params.currentWeeklyOperatingCostCents;
  let baselineTotalWeeklyPassengers: bigint;
  if (ownActiveOdKeys.size <= 32) {
    const week0 = getBaselineWeekMetrics(0);
    const allocatedRecurringCost = week0.legOperatingCostCents + week0.weeklyOverheadCents;
    if (allocatedRecurringCost > currentWeeklyOperatingCostCents) {
      currentWeeklyOperatingCostCents = allocatedRecurringCost;
    }
    baselineTotalWeeklyPassengers = week0.boardedPassengers;
  } else {
    baselineTotalWeeklyPassengers = divRoundHalfAwayFromZero(ownWeeklySeatsOffered * 6_500n, 10_000n);
  }

  return {
    airlineId,
    baselineState: prunedState,
    nextBoundaryMinute,
    catalog,
    economicConfig,
    currentWeeklyOperatingCostCents,
    baselineSpokeCountFromHome: netCounts.homeSpokeCount,
    baselineActiveThroughOdCount: netCounts.activeThroughOdCount,
    baselineTotalWeeklyPassengers,
    publicSeatsBefore,
    ownAircraftIds,
    ownThroughServiceIds,
    baselineOdClosureNeighbors,
    getMaterializedBaselineEpoch,
    getBaselineWeekMetrics,
    getScopedBaselineWeekMetrics,
  };
}

/**
 * Computes the exact connected component of OD markets sharing physical legs with
 * `candidate.touchedOdMarkets` across both `baselineState` and `postBatchState` in O(|touchedOds|).
 */
function computeAffectedOdClosure(
  baseline: AiRoundBaselineCache,
  postBatchState: WorldState,
  candidate: AiCandidatePlan,
  changedThroughServiceIds: ReadonlySet<string>,
): { readonly affectedOdKeys: ReadonlySet<string>; readonly scopeKey: string } {
  const odSet = new Set<string>(candidate.touchedOdMarkets);
  const queue = [...odSet];

  // Build local clique adjacency only for the 0..4 candidate-modified through-services.
  let extraNeighbors: Map<string, string[]> | null = null;
  if (changedThroughServiceIds.size > 0) {
    extraNeighbors = new Map<string, string[]>();
    for (const tsId of changedThroughServiceIds) {
      const ts = postBatchState.throughServices[tsId];
      if (!ts) continue;
      const f = postBatchState.services[ts.legServiceIds[0] ?? ''];
      const l = postBatchState.services[ts.legServiceIds[ts.legServiceIds.length - 1] ?? ''];
      if (!f || !l) continue;
      const clique: string[] = [`${f.originId}:${l.destinationId}`];
      for (const legId of ts.legServiceIds) {
        const legSvc = postBatchState.services[legId];
        if (legSvc) clique.push(`${legSvc.originId}:${legSvc.destinationId}`);
      }
      for (const a of clique) {
        let list = extraNeighbors.get(a);
        if (!list) {
          list = [];
          extraNeighbors.set(a, list);
        }
        for (const b of clique) {
          if (b !== a) list.push(b);
        }
      }
    }
  }

  while (queue.length > 0) {
    const cur = queue.pop();
    if (!cur) continue;
    const baseNeighbors = baseline.baselineOdClosureNeighbors.get(cur);
    if (baseNeighbors) {
      for (const nxt of baseNeighbors) {
        if (!odSet.has(nxt)) {
          odSet.add(nxt);
          queue.push(nxt);
        }
      }
    }
    const ext = extraNeighbors?.get(cur);
    if (ext) {
      for (const nxt of ext) {
        if (!odSet.has(nxt)) {
          odSet.add(nxt);
          queue.push(nxt);
        }
      }
    }
  }

  const sorted = [...odSet].sort(compareCodepoint);
  return {
    affectedOdKeys: odSet,
    scopeKey: sorted.join(','),
  };
}

export interface AiCandidateForecastSuccess {
  readonly valid: true;
  readonly postBatchState: WorldState;
  readonly horizonWeeks: number;
  readonly distinctWeeksEvaluated: number;
  readonly actualEffectiveMinute: number;
  readonly expectedWeeklyRevenueDeltaCents: bigint;
  readonly expectedWeeklyOperatingCostDeltaCents: bigint;
  readonly expectedWeeklyDepreciationDeltaCents: bigint;
  readonly expectedWeeklyProfitDeltaCents: bigint;
  /** Post-plan steady-state recurring weekly operating cost (flight + passenger service + fixed overhead, excluding disposal). */
  readonly postPlanRecurringWeeklyOperatingCostCents: bigint;
  readonly expectedWeeklyPassengersDelta: bigint;
  readonly baselineWeeklyPassengers: bigint;
  readonly expectedWeeklyThroughPassengersDelta: bigint;
  readonly touchedMarketPotentialDemand: bigint;
  readonly touchedMarketUnservedDemandBefore: bigint;
  readonly homeSpokeDelta: number;
  readonly activeThroughOdDelta: number;
  readonly purchasedAircraftCategories: readonly AircraftSizeCategory[];
  readonly totalPurchasePriceCents: bigint;
  /** Weekly amortized upfront base-establishment fee (`0n` when batch has no `EstablishBase`). */
  readonly amortizedBaseEstablishmentWeeklyCostCents?: bigint;
  readonly horizonWeightedSaleProceedsCents: bigint;
  /** Populated for bilateral partnership diplomacy candidates (`OfferPartnership` / `AcceptPartnership` / `EndPartnership`). */
  readonly partnershipSynergy?: BilateralPartnershipSynergyReport;
}

export interface AiCandidateForecastFailure {
  readonly valid: false;
  readonly validatorError: DomainValidationError;
  readonly failedCommandId?: BatchExecutionFailure['failedCommandId'];
}

export type AiCandidateForecastResult =
  | AiCandidateForecastSuccess
  | AiCandidateForecastFailure;

/**
 * Validates a candidate `CommandBatch` via the authoritative shared `applyCommandBatch` validator
 * on the redacted sandbox state, and computes horizon-averaged weekly economic, demand, network,
 * and capital deltas using **actual effective dates** (`effectiveFromMinute` / `retirementSimMinute`).
 */
export function evaluateAiCandidateForecast(params: {
  readonly candidate: AiCandidatePlan;
  readonly baseline: AiRoundBaselineCache;
  readonly minHorizonWeeks?: number;
}): AiCandidateForecastResult {
  const { candidate, baseline } = params;
  const minHorizonWeeks = params.minHorizonWeeks ?? DEFAULT_AI_FORECAST_HORIZON_WEEKS;
  const { baselineState, airlineId, nextBoundaryMinute, catalog, economicConfig } = baseline;
  const nextBoundaryNum = Number(nextBoundaryMinute);

  const normalizedBatch = {
    id: candidate.batch.id,
    commands: candidate.batch.commands.map((env) => ({
      ...env,
      expectedVersion: baselineState.currentVersion,
    })),
  };

  const batchRes = applyCommandBatch({
    state: baselineState,
    batch: normalizedBatch,
    catalog,
    nextBoundaryMinute,
    materializeOccurrences: false,
  });

  if (!batchRes.ok) {
    return {
      valid: false,
      validatorError: batchRes.error,
      ...(batchRes.failedCommandId !== undefined
        ? { failedCommandId: batchRes.failedCommandId }
        : {}),
    };
  }

  const postBatchState = batchRes.state;

  // Fast, exact bilateral partnership diplomacy evaluation (zero expensive full-world reallocation).
  const firstCmd = normalizedBatch.commands[0]?.command;
  if (
    normalizedBatch.commands.length === 1 &&
    firstCmd &&
    (firstCmd.kind === 'OfferPartnership' ||
      firstCmd.kind === 'AcceptPartnership' ||
      firstCmd.kind === 'EndPartnership')
  ) {
    let partnerAirlineId: AirlineId | null = null;
    if (firstCmd.kind === 'OfferPartnership' || firstCmd.kind === 'EndPartnership') {
      partnerAirlineId = firstCmd.partnerAirlineId;
    } else {
      const offer = baselineState.partnershipOffers[firstCmd.offerId];
      if (offer) {
        partnerAirlineId = offer.fromAirlineId;
      }
    }

    const synergy =
      candidate.partnershipSynergy ??
      (partnerAirlineId
        ? evaluateBilateralPartnershipSynergy({
            state: baselineState,
            catalog,
            actorAirlineId: airlineId,
            partnerAirlineId,
            atMinute: nextBoundaryMinute,
            passengerServiceCents: economicConfig.passengerServiceCents,
          })
        : undefined);

    let expectedRevDelta = 0n;
    let expectedOpCostDelta = 0n;
    let expectedProfitDelta = 0n;
    let expectedPaxDelta = 0n;
    let expectedThroughPaxDelta = 0n;
    let activeThroughOdDelta = 0;

    if (synergy) {
      if (firstCmd.kind === 'EndPartnership') {
        expectedRevDelta = -synergy.actorIncrementalWeeklyRevenueCents;
        expectedOpCostDelta =
          -synergy.actorIncrementalWeeklyPax * economicConfig.passengerServiceCents;
        expectedProfitDelta = -synergy.actorNetWeeklyProfitDeltaCents;
        expectedPaxDelta = -synergy.actorIncrementalWeeklyPax;
        expectedThroughPaxDelta = -synergy.actorIncrementalWeeklyPax;
        activeThroughOdDelta = -Math.min(4, synergy.complementaryOdPairCount);
      } else if (synergy.mutuallyBeneficial) {
        expectedRevDelta = synergy.actorIncrementalWeeklyRevenueCents;
        expectedOpCostDelta =
          synergy.actorIncrementalWeeklyPax * economicConfig.passengerServiceCents;
        expectedProfitDelta = synergy.actorNetWeeklyProfitDeltaCents;
        expectedPaxDelta = synergy.actorIncrementalWeeklyPax;
        expectedThroughPaxDelta = synergy.actorIncrementalWeeklyPax;
        activeThroughOdDelta = Math.min(6, synergy.complementaryOdPairCount);
      }
    }

    return {
      valid: true,
      postBatchState,
      horizonWeeks: minHorizonWeeks,
      distinctWeeksEvaluated: 1,
      actualEffectiveMinute: nextBoundaryNum,
      expectedWeeklyRevenueDeltaCents: expectedRevDelta,
      expectedWeeklyOperatingCostDeltaCents: expectedOpCostDelta,
      expectedWeeklyDepreciationDeltaCents: 0n,
      expectedWeeklyProfitDeltaCents: expectedProfitDelta,
      postPlanRecurringWeeklyOperatingCostCents: baseline.currentWeeklyOperatingCostCents,
      expectedWeeklyPassengersDelta: expectedPaxDelta,
      baselineWeeklyPassengers: baseline.baselineTotalWeeklyPassengers,
      expectedWeeklyThroughPassengersDelta: expectedThroughPaxDelta,
      touchedMarketPotentialDemand: 0n,
      touchedMarketUnservedDemandBefore: 0n,
      homeSpokeDelta: 0,
      activeThroughOdDelta,
      purchasedAircraftCategories: [],
      totalPurchasePriceCents: 0n,
      amortizedBaseEstablishmentWeeklyCostCents: 0n,
      horizonWeightedSaleProceedsCents: 0n,
      ...(synergy ? { partnershipSynergy: synergy } : {}),
    };
  }

  // Determine actual transition span from effectiveFromMinute, retirementEvents, and frozen occurrences on touched tails.
  let maxTransitionMinute = nextBoundaryNum;
  let actualEffectiveMinute = nextBoundaryNum;
  const touchedExistingAircraft = new Set<AircraftId>();
  let totalPurchasePriceCents = 0n;
  let totalBaseEstablishmentCostCents = 0n;
  const purchasedAircraftCategories: AircraftSizeCategory[] = [];
  let immediateSaleProceedsCents = 0n;
  const delayedRetirementProceeds: { readonly simMinute: number; readonly proceedsCents: bigint }[] =
    [];

  for (const env of normalizedBatch.commands) {
    const cmd = env.command;
    switch (cmd.kind) {
      case 'BuyAircraft': {
        const acType = catalog.aircraftTypes.get(cmd.typeId);
        if (acType) {
          totalPurchasePriceCents += BigInt(acType.purchasePriceCents);
          purchasedAircraftCategories.push(classifyAircraftCategory(acType));
        }
        break;
      }
      case 'SellAircraft': {
        touchedExistingAircraft.add(cmd.aircraftId);
        const oldAc = baselineState.fleet[cmd.aircraftId];
        if (oldAc) {
          const ageMinutes = Math.max(0, nextBoundaryNum - Number(oldAc.purchasedAtMinute));
          immediateSaleProceedsCents += computeAircraftSaleProceedsCents(
            oldAc.purchasePriceCents,
            ageMinutes,
          );
        }
        break;
      }
      case 'RetireAircraft': {
        touchedExistingAircraft.add(cmd.aircraftId);
        if (cmd.effectiveFromMinute > maxTransitionMinute) {
          maxTransitionMinute = cmd.effectiveFromMinute;
        }
        if (cmd.effectiveFromMinute > actualEffectiveMinute) {
          actualEffectiveMinute = cmd.effectiveFromMinute;
        }
        break;
      }
      case 'SetAircraftSchedule': {
        if ('aircraftId' in cmd.aircraft) {
          touchedExistingAircraft.add(cmd.aircraft.aircraftId);
        }
        if (cmd.revision.effectiveFromMinute > maxTransitionMinute) {
          maxTransitionMinute = cmd.revision.effectiveFromMinute;
        }
        if (cmd.revision.effectiveFromMinute > actualEffectiveMinute) {
          actualEffectiveMinute = cmd.revision.effectiveFromMinute;
        }
        break;
      }
      case 'CancelService':
      case 'CancelThroughService': {
        if (cmd.effectiveFromMinute > maxTransitionMinute) {
          maxTransitionMinute = cmd.effectiveFromMinute;
        }
        if (cmd.effectiveFromMinute > actualEffectiveMinute) {
          actualEffectiveMinute = cmd.effectiveFromMinute;
        }
        break;
      }
      case 'UpsertService':
      case 'UpsertThroughService':
      case 'UpsertFlightLine':
      case 'DeleteFlightLine':
      case 'OfferPartnership':
      case 'AcceptPartnership':
      case 'EndPartnership':
      case 'SetPartnerLimit':
      case 'CloseBase':
      case 'SetAirlinePolicy':
        break;
      case 'RecallAircraftToBase':
      case 'CancelPendingTailTransition':
        touchedExistingAircraft.add(cmd.aircraftId);
        break;
      case 'ReconfigureAircraftCabin': {
        if ('aircraftId' in cmd.aircraft) {
          touchedExistingAircraft.add(cmd.aircraft.aircraftId);
        }
        break;
      }
      case 'RebaseAircraft': {
        touchedExistingAircraft.add(cmd.aircraftId);
        break;
      }
      case 'EstablishBase': {
        const estCost =
          baselineState.settings.baseEstablishmentCostCents ??
          DEFAULT_BASE_ESTABLISHMENT_COST_CENTS;
        totalPurchasePriceCents += estCost;
        totalBaseEstablishmentCostCents += estCost;
        break;
      }
    }
  }

  for (const retEv of batchRes.retirementEvents) {
    const retMin = Number(retEv.simMinute);
    if (retMin > maxTransitionMinute) {
      maxTransitionMinute = retMin;
    }
    if (retMin > actualEffectiveMinute) {
      actualEffectiveMinute = retMin;
    }
    const oldAc = baselineState.fleet[retEv.aircraftId];
    if (oldAc) {
      const ageMinutes = Math.max(0, retMin - Number(oldAc.purchasedAtMinute));
      const proceedsCents = computeAircraftSaleProceedsCents(
        oldAc.purchasePriceCents,
        ageMinutes,
      );
      delayedRetirementProceeds.push({ simMinute: retMin, proceedsCents });
    }
  }

  for (const acId of touchedExistingAircraft) {
    for (const occ of getOccurrencesForAircraft(baselineState.occurrences, acId)) {
      if (
        (occ.frozen || occ.reservedSeats > 0) &&
        Number(occ.departureMinute) >= nextBoundaryNum
      ) {
        const occEnd = Number(occ.arrivalMinute) + occ.reservedDwellAfterArrivalMinutes;
        if (occEnd > maxTransitionMinute) {
          maxTransitionMinute = occEnd;
        }
      }
    }
  }

  const isV1Positioning = resolveCarrierPositioningMode(baselineState.settings) === 'v1';
  const isRealtime = resolveWorldClockMode(baselineState.settings) === 'realtime';
  const steadyEpochMinute = resolveSteadyForecastEpochMinute(baselineState, nextBoundaryMinute);
  const steadyEpochNum = Number(steadyEpochMinute);
  const evalPostBatchState =
    isV1Positioning && isRealtime
      ? projectRealtimeSteadyShadowState(postBatchState, catalog, steadyEpochMinute)
      : postBatchState;

  // Track exact localized batch entity deltas (0..4 items) relative to baselineState.
  const changedAircraftIds = new Set<AircraftId>(touchedExistingAircraft);
  const candidateOwnAircraftIds: AircraftId[] = [...baseline.ownAircraftIds];
  for (const resolvedEnv of batchRes.resolvedCommands) {
    const rCmd = resolvedEnv.command;
    if (rCmd.kind === 'SetAircraftSchedule' && 'aircraftId' in rCmd.aircraft) {
      const newAcId = rCmd.aircraft.aircraftId;
      changedAircraftIds.add(newAcId);
      if (!baselineState.fleet[newAcId] && !candidateOwnAircraftIds.includes(newAcId)) {
        candidateOwnAircraftIds.push(newAcId);
      }
    }
  }
  for (const acId of baseline.ownAircraftIds) {
    if (
      evalPostBatchState.fleet[acId] !== baselineState.fleet[acId] ||
      evalPostBatchState.schedules[acId] !== baselineState.schedules[acId] ||
      postBatchState.fleet[acId] !== baselineState.fleet[acId] ||
      postBatchState.schedules[acId] !== baselineState.schedules[acId]
    ) {
      changedAircraftIds.add(acId);
    }
  }
  // If batch bought an aircraft without SetAircraftSchedule, detect it on postBatchState.fleet keys only when BuyAircraft occurred.
  if (purchasedAircraftCategories.length > 0) {
    for (const acIdStr of Object.keys(evalPostBatchState.fleet)) {
      const acId = acIdStr as AircraftId;
      if (baselineState.fleet[acId] === undefined) {
        changedAircraftIds.add(acId);
        if (!candidateOwnAircraftIds.includes(acId)) {
          candidateOwnAircraftIds.push(acId);
        }
      }
    }
  }
  candidateOwnAircraftIds.sort(compareCodepoint);

  const changedServiceIds = new Set<string>();
  const changedThroughServiceIds = new Set<string>();
  const candidateOwnThroughServiceIds: ThroughServiceId[] = [...baseline.ownThroughServiceIds];
  for (const env of normalizedBatch.commands) {
    const cmd = env.command;
    if (cmd.kind === 'UpsertService' || cmd.kind === 'CancelService') {
      changedServiceIds.add(cmd.serviceId);
    } else if (cmd.kind === 'UpsertThroughService' || cmd.kind === 'CancelThroughService') {
      changedThroughServiceIds.add(cmd.throughServiceId);
      if (
        cmd.kind === 'UpsertThroughService' &&
        !candidateOwnThroughServiceIds.includes(cmd.throughServiceId)
      ) {
        candidateOwnThroughServiceIds.push(cmd.throughServiceId);
      }
    }
  }

  const diffFromBoundary =
    isV1Positioning && isRealtime ? 0 : Math.max(0, maxTransitionMinute - nextBoundaryNum);
  const steadyOffset =
    diffFromBoundary === 0
      ? 0
      : Math.floor((diffFromBoundary + MINUTES_PER_WEEK - 1) / MINUTES_PER_WEEK);
  const horizonWeeks = Math.max(minHorizonWeeks, steadyOffset + 1);

  const { affectedOdKeys, scopeKey } = computeAffectedOdClosure(
    baseline,
    evalPostBatchState,
    candidate,
    changedThroughServiceIds,
  );

  // If the batch has no immediate commands (no BuyAircraft/SellAircraft/UpsertService/UpsertThroughService),
  // any epoch strictly before the earliest effective minute of any command in the batch is mathematically
  // identical to baseline (zero delta) and can be skipped without calling allocateBookingEpoch.
  let hasImmediateCommand = false;
  let earliestCommandEffectiveMinute = Number.POSITIVE_INFINITY;
  for (const env of normalizedBatch.commands) {
    const cmd = env.command;
    switch (cmd.kind) {
      case 'BuyAircraft':
      case 'SellAircraft':
      case 'ReconfigureAircraftCabin':
      case 'UpsertService':
      case 'UpsertThroughService':
        hasImmediateCommand = true;
        earliestCommandEffectiveMinute = nextBoundaryNum;
        break;
      case 'SetAircraftSchedule':
        if (cmd.revision.effectiveFromMinute < earliestCommandEffectiveMinute) {
          earliestCommandEffectiveMinute = cmd.revision.effectiveFromMinute;
        }
        break;
      case 'RetireAircraft':
      case 'CancelService':
      case 'CancelThroughService':
        if (cmd.effectiveFromMinute < earliestCommandEffectiveMinute) {
          earliestCommandEffectiveMinute = cmd.effectiveFromMinute;
        }
        break;
      case 'OfferPartnership':
      case 'AcceptPartnership':
      case 'EndPartnership':
      case 'SetPartnerLimit':
      case 'EstablishBase':
      case 'CloseBase':
      case 'RebaseAircraft':
      case 'SetAirlinePolicy':
      case 'UpsertFlightLine':
      case 'DeleteFlightLine':
      case 'RecallAircraftToBase':
      case 'CancelPendingTailTransition':
        hasImmediateCommand = true;
        earliestCommandEffectiveMinute = nextBoundaryNum;
        break;
    }
  }
  for (const retEv of batchRes.retirementEvents) {
    const retMin = Number(retEv.simMinute);
    if (retMin < earliestCommandEffectiveMinute) {
      earliestCommandEffectiveMinute = retMin;
    }
  }

  let sumRevDelta = 0n;
  let sumOpCostDelta = 0n;
  let sumDeprDelta = 0n;
  let sumProfitDelta = 0n;
  let sumPaxDelta = 0n;
  let sumThroughPaxDelta = 0n;
  let steadyOpCostDelta = 0n;

  for (let offset = 0; offset <= steadyOffset; offset += 1) {
    const weightWeeks = offset < steadyOffset ? 1n : BigInt(horizonWeeks - steadyOffset);
    const epochNum = steadyEpochNum + offset * MINUTES_PER_WEEK;
    if (
      offset < steadyOffset &&
      !hasImmediateCommand &&
      epochNum + MINUTES_PER_WEEK <= earliestCommandEffectiveMinute
    ) {
      continue;
    }
    const epochMin = asSimMinute(epochNum);

    const baseWeek = baseline.getScopedBaselineWeekMetrics(offset, scopeKey, affectedOdKeys);
    const baseMat = baseline.getMaterializedBaselineEpoch(offset);

    // Layer only the 0..4 changed services/throughServices/schedules onto baseMat without O(|World|) scans.
    let candServices: Readonly<Record<string, CommercialServiceState>> = baseMat.state.services;
    if (changedServiceIds.size > 0) {
      const copy: Record<string, CommercialServiceState> = { ...baseMat.state.services };
      for (const svcId of changedServiceIds) {
        const rawSvc = evalPostBatchState.services[svcId];
        if (!rawSvc) continue;
        if (
          (offset > 0 || (isV1Positioning && isRealtime)) &&
          rawSvc.lifecycle === 'discontinuing' &&
          rawSvc.discontinueEffectiveMinute !== null &&
          Number(rawSvc.discontinueEffectiveMinute) <= epochNum
        ) {
          copy[svcId] = { ...rawSvc, lifecycle: 'discontinued' };
        } else {
          copy[svcId] = rawSvc;
        }
      }
      candServices = copy;
    }

    let candThroughServices: Readonly<Record<string, ThroughServiceState>> =
      baseMat.state.throughServices;
    if (changedThroughServiceIds.size > 0) {
      const copy: Record<string, ThroughServiceState> = { ...baseMat.state.throughServices };
      for (const tsId of changedThroughServiceIds) {
        const rawTs = evalPostBatchState.throughServices[tsId];
        if (!rawTs) continue;
        if (
          (offset > 0 || (isV1Positioning && isRealtime)) &&
          rawTs.lifecycle === 'discontinuing' &&
          rawTs.discontinueEffectiveMinute !== null &&
          Number(rawTs.discontinueEffectiveMinute) <= epochNum
        ) {
          copy[tsId] = { ...rawTs, lifecycle: 'discontinued' };
        } else {
          copy[tsId] = rawTs;
        }
      }
      candThroughServices = copy;
    }

    let candFleet = baseMat.state.fleet;
    let candSchedules = baseMat.state.schedules;
    const occurrenceOverridesByAircraft = new Map<AircraftId, readonly ScheduledLegState[]>();

    if (changedAircraftIds.size > 0) {
      const fleetCopy = { ...baseMat.state.fleet };
      const schedCopy = { ...baseMat.state.schedules };
      let candToMinute = baseMat.toMinute;

      for (const acId of changedAircraftIds) {
        const rawAc = evalPostBatchState.fleet[acId];
        const rawSched = evalPostBatchState.schedules[acId];
        if (rawAc) {
          fleetCopy[acId] = rawAc;
        }
        if (rawSched) {
          for (const rev of getOrderedAircraftRevisions(rawSched)) {
            if (rev.effectiveFromMinute + MINUTES_PER_WEEK > candToMinute) {
              candToMinute = rev.effectiveFromMinute + MINUTES_PER_WEEK;
            }
          }
          if (offset > 0 && rawSched.pendingRevisions.length > 0) {
            // Promote due pending revisions at epochMin for this single aircraft.
            const miniPromoted = activateDueScheduleRevisions(
              {
                ...evalPostBatchState,
                fleet: rawAc ? { [acId]: rawAc } : {},
                schedules: { [acId]: rawSched },
                occurrences: Object.fromEntries(
                  getOccurrencesForAircraft(evalPostBatchState.occurrences, acId).map((o) => [
                    o.id,
                    o,
                  ]),
                ),
              },
              epochMin,
            );
            const promotedSched = miniPromoted.schedules[acId];
            if (promotedSched) {
              schedCopy[acId] = promotedSched;
            } else {
              schedCopy[acId] = rawSched;
            }
          } else {
            schedCopy[acId] = rawSched;
          }
        }
      }
      candFleet = fleetCopy;
      candSchedules = schedCopy;

      for (const acId of changedAircraftIds) {
        const carryMap: Record<string, ScheduledLegState> = {};
        for (const occ of getOccurrencesForAircraft(evalPostBatchState.occurrences, acId)) {
          if (offset > 0 || (isV1Positioning && isRealtime)) {
            if (Number(occ.departureMinute) >= epochNum) {
              if (occ.frozen || occ.reservedSeats > 0) {
                carryMap[occ.id] = occ;
              }
            } else if (
              Number(occ.arrivalMinute) + occ.reservedDwellAfterArrivalMinutes >
              epochNum
            ) {
              carryMap[occ.id] = occ;
            }
          } else if (
            occ.frozen ||
            occ.reservedSeats > 0 ||
            Number(occ.departureMinute) < epochNum
          ) {
            carryMap[occ.id] = occ;
          }
        }

        const singleAcState: WorldState = {
          ...evalPostBatchState,
          services: candServices,
          throughServices: candThroughServices,
          fleet: candFleet,
          schedules: candSchedules,
          occurrences: carryMap,
        };
        const materializedLegs = materializeAircraftOccurrences({
          state: singleAcState,
          aircraftId: acId,
          catalog,
          fromMinute: epochNum,
          toMinute: candToMinute,
          includeCarryIn: false,
          committedBeforeMinute: epochNum,
        });
        for (const occ of materializedLegs) {
          if (carryMap[occ.id] === undefined) {
            carryMap[occ.id] = occ;
          }
        }
        occurrenceOverridesByAircraft.set(acId, Object.values(carryMap));
      }
    }

    const rawCandPreparedState: WorldState = {
      ...baseMat.state,
      airlines: evalPostBatchState.airlines,
      fleet: candFleet,
      schedules: candSchedules,
      services: candServices,
      throughServices: candThroughServices,
      partnerships: evalPostBatchState.partnerships,
      partnershipOffers: evalPostBatchState.partnershipOffers,
      eventQueue: evalPostBatchState.eventQueue,
      cohortGenerationWatermarkMinute: epochMin,
    };

    const candPreparedState = isV1Positioning
      ? projectConvergedV1AirlineBrand({
          state: rawCandPreparedState,
          airlineId,
          catalog,
          asOfMinute: epochNum,
        })
      : rawCandPreparedState;

    const candWeek = evaluateSingleEpochForAirline({
      state: candPreparedState,
      airlineId,
      catalog,
      epochMinute: epochMin,
      baseNextBoundaryMinute: nextBoundaryMinute,
      economicConfig,
      onlyOdKeys: affectedOdKeys,
      preMaterialized: true,
      lazyAircraftOccurrences: baseMat.getAircraftLegs,
      preMaterializedDelta: {
        baseServices: baseMat.state.services,
        baseThroughServices: baseMat.state.throughServices,
        baseSchedules: baseMat.state.schedules,
        changedServiceIds,
        changedThroughServiceIds,
        changedAircraftIds,
        occurrenceOverridesByAircraft,
      },
      candidateOwnAircraftIds,
    });

    const weekOpCostDelta =
      candWeek.legOperatingCostCents -
      baseWeek.legOperatingCostCents +
      (candWeek.weeklyOverheadCents - baseWeek.weeklyOverheadCents);

    if (offset === steadyOffset) {
      steadyOpCostDelta = weekOpCostDelta;
    }

    sumRevDelta += (candWeek.revenueCents - baseWeek.revenueCents) * weightWeeks;
    sumOpCostDelta += weekOpCostDelta * weightWeeks;
    sumDeprDelta += (candWeek.depreciationCents - baseWeek.depreciationCents) * weightWeeks;
    sumProfitDelta +=
      (candWeek.operationalProfitCents - baseWeek.operationalProfitCents) * weightWeeks;
    sumPaxDelta += (candWeek.boardedPassengers - baseWeek.boardedPassengers) * weightWeeks;
    sumThroughPaxDelta +=
      (candWeek.throughPassengers - baseWeek.throughPassengers) * weightWeeks;
  }

  const horizonBig = BigInt(horizonWeeks);
  const expectedWeeklyRevenueDeltaCents = divRoundHalfAwayFromZero(sumRevDelta, horizonBig);
  const expectedWeeklyOperatingCostDeltaCents = divRoundHalfAwayFromZero(
    sumOpCostDelta,
    horizonBig,
  );
  const expectedWeeklyDepreciationDeltaCents = divRoundHalfAwayFromZero(
    sumDeprDelta,
    horizonBig,
  );
  const expectedWeeklyProfitDeltaCents = divRoundHalfAwayFromZero(sumProfitDelta, horizonBig);
  const expectedWeeklyPassengersDelta = divRoundHalfAwayFromZero(sumPaxDelta, horizonBig);
  const expectedWeeklyThroughPassengersDelta = divRoundHalfAwayFromZero(
    sumThroughPaxDelta,
    horizonBig,
  );
  const baselineWeeklyPassengers = baseline.baselineTotalWeeklyPassengers;

  const airline = postBatchState.airlines[airlineId];
  const postWeeklyOverheadCents = computeAirlineWeeklyOverheadCents({
    operatingBaseCount: airline ? getAirlineOperatingBaseIds(airline).length : 1,
    baseWeeklyOverheadCents: economicConfig.weeklyOverheadCents,
    extraBaseWeeklyOverheadCents:
      postBatchState.settings.extraBaseWeeklyOverheadCents ??
      economicConfig.extraBaseWeeklyOverheadCents,
  });

  const rawPostRecurringCost = baseline.currentWeeklyOperatingCostCents + steadyOpCostDelta;
  const postPlanRecurringWeeklyOperatingCostCents =
    rawPostRecurringCost > postWeeklyOverheadCents
      ? rawPostRecurringCost
      : postWeeklyOverheadCents;

  // Compute touched OD potential demand & unserved demand prior to candidate using public static cache & public seats.
  const staticDemand = getStaticCatalogOdDemandTable(catalog, baselineState.rulesVersion);
  let touchedMarketPotentialDemand = 0n;
  let touchedMarketUnservedDemandBefore = 0n;

  for (const odKey of candidate.touchedOdMarkets) {
    const [orig, dest] = odKey.split(':');
    if (!orig || !dest) continue;
    const entry = staticDemand.getPairBaseDemand(orig as AirportId, dest as AirportId);
    const pot = entry?.weeklyPotentialDemand ?? 0n;
    const seats = baseline.publicSeatsBefore.get(odKey) ?? 0n;
    touchedMarketPotentialDemand += pot;
    if (pot > seats) {
      touchedMarketUnservedDemandBefore += pot - seats;
    }
  }

  const postNet = airline
    ? countBaseSpokesAndActiveThroughOds(
        evalPostBatchState,
        airlineId,
        getAirlineOperatingBaseIds(airline),
        candidateOwnAircraftIds,
        candidateOwnThroughServiceIds,
      )
    : {
        homeSpokeCount: baseline.baselineSpokeCountFromHome,
        activeThroughOdCount: baseline.baselineActiveThroughOdCount,
      };

  // Weight delayed retirement sale proceeds by active freed weeks within the evaluation horizon.
  let horizonWeightedSaleProceedsCents = immediateSaleProceedsCents;
  for (const item of delayedRetirementProceeds) {
    const delayMinutes = Math.max(0, item.simMinute - nextBoundaryNum);
    const totalHorizonMinutes = horizonWeeks * MINUTES_PER_WEEK;
    const activeMinutes =
      delayMinutes >= totalHorizonMinutes ? 0 : totalHorizonMinutes - delayMinutes;
    horizonWeightedSaleProceedsCents += divRoundHalfAwayFromZero(
      item.proceedsCents * BigInt(activeMinutes),
      BigInt(totalHorizonMinutes),
    );
  }

  const amortizedBaseEstablishmentWeeklyCostCents =
    totalBaseEstablishmentCostCents > 0n
      ? divRoundHalfAwayFromZero(
          totalBaseEstablishmentCostCents,
          BASE_ESTABLISHMENT_AMORTIZATION_WEEKS,
        )
      : 0n;

  return {
    valid: true,
    postBatchState,
    horizonWeeks,
    distinctWeeksEvaluated: steadyOffset + 1,
    actualEffectiveMinute,
    expectedWeeklyRevenueDeltaCents,
    expectedWeeklyOperatingCostDeltaCents,
    expectedWeeklyDepreciationDeltaCents,
    expectedWeeklyProfitDeltaCents,
    postPlanRecurringWeeklyOperatingCostCents,
    expectedWeeklyPassengersDelta,
    baselineWeeklyPassengers,
    expectedWeeklyThroughPassengersDelta,
    touchedMarketPotentialDemand,
    touchedMarketUnservedDemandBefore,
    homeSpokeDelta: postNet.homeSpokeCount - baseline.baselineSpokeCountFromHome,
    activeThroughOdDelta: postNet.activeThroughOdCount - baseline.baselineActiveThroughOdCount,
    purchasedAircraftCategories,
    totalPurchasePriceCents,
    amortizedBaseEstablishmentWeeklyCostCents,
    horizonWeightedSaleProceedsCents,
  };
}
