import {
  MINUTES_PER_WEEK,
  asSimMinute,
  compareCodepoint,
  divRoundHalfAwayFromZero,
  type AircraftId,
  type AirlineId,
  type AirportId,
  type OccurrenceId,
  type SimMinute,
} from '@airline-tycoon/shared';
import {
  DEFAULT_ECONOMIC_CONFIG,
  activateDueScheduleRevisions,
  activateDueServiceDiscontinuations,
  allocateBookingEpoch,
  applyCommandBatch,
  computeAircraftSaleProceedsCents,
  computeLegOperatingCost,
  computeWeeklyDepreciationCents,
  getOrderedAircraftRevisions,
  getStaticCatalogOdDemandTable,
  type BatchExecutionFailure,
  type CatalogIndex,
  type DomainValidationError,
  type SimulationEconomicConfig,
  type WorldState,
} from '@airline-tycoon/simulation';
import type { AiCandidatePlan } from '../candidates/generator.js';
import {
  evaluateBilateralPartnershipSynergy,
  type BilateralPartnershipSynergyReport,
} from '../candidates/partnerships.js';
import {
  classifyAircraftCategory,
  type AircraftSizeCategory,
} from '../policy/personalities.js';

/** Default multi-week planning horizon used to weight future-effective revisions & retirements. */
export const DEFAULT_AI_FORECAST_HORIZON_WEEKS = 4;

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
    permittedFinancingCents:
      overrides?.permittedFinancingCents ?? DEFAULT_ECONOMIC_CONFIG.permittedFinancingCents,
  };
}

function countHomeSpokesAndActiveThroughOds(
  state: WorldState,
  airlineId: AirlineId,
  homeAirportId: AirportId,
): { readonly homeSpokeCount: number; readonly activeThroughOdCount: number } {
  const activeSvcIds = new Set<string>();
  const homeSpokes = new Set<string>();

  for (const ac of Object.values(state.fleet)) {
    if (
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
        if (svc.originId === homeAirportId) {
          homeSpokes.add(svc.destinationId);
        } else if (svc.destinationId === homeAirportId) {
          homeSpokes.add(svc.originId);
        }
      }
    }
  }

  const throughOds = new Set<string>();
  for (const ts of Object.values(state.throughServices)) {
    if (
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
    homeSpokeCount: homeSpokes.size,
    activeThroughOdCount: throughOds.size,
  };
}

function computeFleetDepreciationForWeek(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
  readonly weekStartMinute: number;
  readonly weekEndMinute: number;
}): bigint {
  const { state, airlineId, weekStartMinute, weekEndMinute } = params;

  const retirementSimMinuteByAc = new Map<string, number>();
  for (const ev of state.eventQueue) {
    if (ev.kind === 'aircraft_retirement' && typeof ev.payload.aircraftId === 'string') {
      retirementSimMinuteByAc.set(ev.payload.aircraftId, Number(ev.simMinute));
    }
  }

  let totalDepr = 0n;
  for (const acId of Object.keys(state.fleet).sort(compareCodepoint)) {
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

function evaluateSingleEpochForAirline(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
  readonly catalog: CatalogIndex;
  readonly epochMinute: SimMinute;
  readonly baseNextBoundaryMinute: SimMinute;
  readonly economicConfig: SimulationEconomicConfig;
  readonly onlyOdKeys?: ReadonlySet<string>;
}): AiSingleWeekMetrics {
  const {
    state,
    airlineId,
    catalog,
    epochMinute,
    baseNextBoundaryMinute,
    economicConfig,
    onlyOdKeys,
  } = params;

  const epochNum = Number(epochMinute);
  const weekEndNum = epochNum + MINUTES_PER_WEEK;

  // Prepare an isolated state aligned at `epochMinute` without mutating caller state.
  let prepared = state;
  if (epochNum > Number(baseNextBoundaryMinute)) {
    prepared = activateDueServiceDiscontinuations(
      activateDueScheduleRevisions(prepared, epochMinute),
      epochMinute,
    );
    // Drop prior-week non-carry-in occurrences/bookings so `epochMinute` allocates cleanly on fresh week seats.
    const carryOccurrences: Record<string, (typeof prepared.occurrences)[string]> = {};
    for (const [id, occ] of Object.entries(prepared.occurrences)) {
      if (Number(occ.departureMinute) >= epochNum) {
        // Keep only genuinely frozen occurrences at/after epochNum (if any); otherwise let refresh rematerialize.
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

  const allocated = allocateBookingEpoch({
    state: prepared,
    catalog,
    bookingEpochMinute: epochMinute,
    ...(onlyOdKeys ? { onlyOdKeys } : {}),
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

  for (const occId of Object.keys(allocated.state.occurrences).sort(compareCodepoint)) {
    const occ = allocated.state.occurrences[occId];
    if (!occ || occ.operatingAirlineId !== airlineId) continue;
    if (Number(occ.departureMinute) < epochNum || Number(occ.departureMinute) >= weekEndNum) {
      continue;
    }
    const ac = allocated.state.fleet[occ.aircraftId];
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
      fuelPriceCentsPerKg: economicConfig.fuelPriceCentsPerKg,
      passengerServiceCents: economicConfig.passengerServiceCents,
    });

    let occRev = revenueByOcc.get(occ.id) ?? 0n;
    const manifestedSeats = manifestPaxByOcc.get(occ.id) ?? 0;
    if (occ.reservedSeats > manifestedSeats) {
      // Defensive support for synthetic test fixtures with pre-frozen reservedSeats lacking full manifests.
      const svcFare = allocated.state.services[occ.serviceId]?.fareCents ?? 0n;
      occRev += BigInt(occ.reservedSeats - manifestedSeats) * svcFare;
    }

    revenueCents += occRev;
    legOperatingCostCents += cost.totalOperatingCostCents;
    boardedPassengers += BigInt(occ.reservedSeats);
    throughPassengers += throughPaxByOcc.get(occ.id) ?? 0n;
    offeredSeats += BigInt(occ.capacity);
  }

  const depreciationCents = computeFleetDepreciationForWeek({
    state: prepared,
    airlineId,
    weekStartMinute: epochNum,
    weekEndMinute: weekEndNum,
  });

  const operationalProfitCents =
    revenueCents -
    legOperatingCostCents -
    economicConfig.weeklyOverheadCents -
    depreciationCents;

  return {
    epochMinute,
    revenueCents,
    legOperatingCostCents,
    weeklyOverheadCents: economicConfig.weeklyOverheadCents,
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

  const netCounts = countHomeSpokesAndActiveThroughOds(
    state,
    airlineId,
    airline.homeAirportId,
  );
  const weekCache = new Map<number, AiSingleWeekMetrics>();
  const scopedWeekCache = new Map<string, AiSingleWeekMetrics>();

  // Precompute public seats by OD once per round (shared across all candidates in the round).
  const publicSeatsBefore = new Map<string, bigint>();
  const ownActiveOdKeys = new Set<string>();
  const ownActiveSvcIds = new Set<string>();
  for (const ac of Object.values(state.fleet)) {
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
        publicSeatsBefore.set(
          odKey,
          (publicSeatsBefore.get(odKey) ?? 0n) + BigInt(acType.economySeats),
        );
        if (ac.ownerAirlineId === airlineId) {
          ownActiveOdKeys.add(odKey);
          ownActiveSvcIds.add(svc.id);
        }
      }
    }
  }
  for (const ts of Object.values(state.throughServices)) {
    if (ts.airlineId === airlineId && ts.lifecycle !== 'discontinued') {
      const f = state.services[ts.legServiceIds[0] ?? ''];
      const l = state.services[ts.legServiceIds[ts.legServiceIds.length - 1] ?? ''];
      if (f && l && ts.legServiceIds.some((id) => ownActiveSvcIds.has(id))) {
        ownActiveOdKeys.add(`${f.originId}:${l.destinationId}`);
      }
    }
  }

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

  const getBaselineWeekMetrics = (weekOffset: number): AiSingleWeekMetrics => {
    const existing = weekCache.get(weekOffset);
    if (existing) return existing;
    const epochMin = asSimMinute(nextBoundaryNum + weekOffset * MINUTES_PER_WEEK);
    const computed = evaluateSingleEpochForAirline({
      state: prunedState,
      airlineId,
      catalog,
      epochMinute: epochMin,
      baseNextBoundaryMinute: nextBoundaryMinute,
      economicConfig,
      onlyOdKeys: ownActiveOdKeys,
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
    const epochMin = asSimMinute(nextBoundaryNum + weekOffset * MINUTES_PER_WEEK);
    const computed = evaluateSingleEpochForAirline({
      state: prunedState,
      airlineId,
      catalog,
      epochMinute: epochMin,
      baseNextBoundaryMinute: nextBoundaryMinute,
      economicConfig,
      onlyOdKeys,
    });
    scopedWeekCache.set(cacheKey, computed);
    return computed;
  };

  // Prime offset 0 on own active markets to refine currentWeeklyOperatingCostCents & baselineTotalWeeklyPassengers.
  const week0 = getBaselineWeekMetrics(0);
  const allocatedRecurringCost = week0.legOperatingCostCents + week0.weeklyOverheadCents;
  const currentWeeklyOperatingCostCents =
    params.currentWeeklyOperatingCostCents > allocatedRecurringCost
      ? params.currentWeeklyOperatingCostCents
      : allocatedRecurringCost;

  return {
    airlineId,
    baselineState: prunedState,
    nextBoundaryMinute,
    catalog,
    economicConfig,
    currentWeeklyOperatingCostCents,
    baselineSpokeCountFromHome: netCounts.homeSpokeCount,
    baselineActiveThroughOdCount: netCounts.activeThroughOdCount,
    baselineTotalWeeklyPassengers: week0.boardedPassengers,
    publicSeatsBefore,
    getBaselineWeekMetrics,
    getScopedBaselineWeekMetrics,
  };
}

/**
 * Computes the exact connected component of OD markets sharing physical legs with
 * `candidate.touchedOdMarkets` across both `baselineState` and `postBatchState`.
 * Because unrelated OD markets have disjoint physical legs and zero fare/schedule changes,
 * evaluating `(candidate - baseline)` strictly on this closure is exact and 50-100x faster.
 */
function computeAffectedOdClosure(
  baselineState: WorldState,
  postBatchState: WorldState,
  candidate: AiCandidatePlan,
): { readonly affectedOdKeys: ReadonlySet<string>; readonly scopeKey: string } {
  const odSet = new Set<string>(candidate.touchedOdMarkets);

  const states = [baselineState, postBatchState];
  let grew = true;
  while (grew) {
    grew = false;
    const svcIds = new Set<string>();
    for (const st of states) {
      for (const svc of Object.values(st.services)) {
        if (odSet.has(`${svc.originId}:${svc.destinationId}`)) {
          svcIds.add(svc.id);
        }
      }
      for (const ts of Object.values(st.throughServices)) {
        const firstSvc = st.services[ts.legServiceIds[0] ?? ''];
        const lastSvc = st.services[ts.legServiceIds[ts.legServiceIds.length - 1] ?? ''];
        if (!firstSvc || !lastSvc) continue;
        const tsOd = `${firstSvc.originId}:${lastSvc.destinationId}`;
        const touches = odSet.has(tsOd) || ts.legServiceIds.some((id) => svcIds.has(id));
        if (!touches) continue;
        if (!odSet.has(tsOd)) {
          odSet.add(tsOd);
          grew = true;
        }
        for (const legSvcId of ts.legServiceIds) {
          const legSvc = st.services[legSvcId];
          if (legSvc) {
            const legOd = `${legSvc.originId}:${legSvc.destinationId}`;
            if (!odSet.has(legOd)) {
              odSet.add(legOd);
              grew = true;
            }
          }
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

  const hasScheduleOrFleetMutation = normalizedBatch.commands.some(
    (env) =>
      env.command.kind === 'SetAircraftSchedule' ||
      env.command.kind === 'BuyAircraft' ||
      env.command.kind === 'SellAircraft' ||
      env.command.kind === 'RetireAircraft' ||
      env.command.kind === 'CancelService' ||
      env.command.kind === 'CancelThroughService',
  );

  const batchRes = applyCommandBatch({
    state: baselineState,
    batch: normalizedBatch,
    catalog,
    nextBoundaryMinute,
    materializeOccurrences: hasScheduleOrFleetMutation,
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
      horizonWeightedSaleProceedsCents: 0n,
      ...(synergy ? { partnershipSynergy: synergy } : {}),
    };
  }

  // Determine actual transition span from effectiveFromMinute, retirementEvents, and frozen occurrences on touched tails.
  let maxTransitionMinute = nextBoundaryNum;
  let actualEffectiveMinute = nextBoundaryNum;
  const touchedExistingAircraft = new Set<AircraftId>();
  let totalPurchasePriceCents = 0n;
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
      case 'OfferPartnership':
      case 'AcceptPartnership':
      case 'EndPartnership':
      case 'SetPartnerLimit':
        break;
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

  for (const occ of Object.values(baselineState.occurrences)) {
    if (!touchedExistingAircraft.has(occ.aircraftId)) continue;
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

  const diffFromBoundary = Math.max(0, maxTransitionMinute - nextBoundaryNum);
  const steadyOffset =
    diffFromBoundary === 0
      ? 0
      : Math.floor((diffFromBoundary + MINUTES_PER_WEEK - 1) / MINUTES_PER_WEEK);
  const horizonWeeks = Math.max(minHorizonWeeks, steadyOffset + 1);

  const { affectedOdKeys, scopeKey } = computeAffectedOdClosure(
    baselineState,
    postBatchState,
    candidate,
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
    const epochNum = nextBoundaryNum + offset * MINUTES_PER_WEEK;
    if (
      offset < steadyOffset &&
      !hasImmediateCommand &&
      epochNum + MINUTES_PER_WEEK <= earliestCommandEffectiveMinute
    ) {
      continue;
    }
    const epochMin = asSimMinute(epochNum);

    const baseWeek = baseline.getScopedBaselineWeekMetrics(offset, scopeKey, affectedOdKeys);
    const candWeek = evaluateSingleEpochForAirline({
      state: postBatchState,
      airlineId,
      catalog,
      epochMinute: epochMin,
      baseNextBoundaryMinute: nextBoundaryMinute,
      economicConfig,
      onlyOdKeys: affectedOdKeys,
    });

    if (offset === steadyOffset) {
      steadyOpCostDelta = candWeek.legOperatingCostCents - baseWeek.legOperatingCostCents;
    }

    sumRevDelta += (candWeek.revenueCents - baseWeek.revenueCents) * weightWeeks;
    sumOpCostDelta +=
      (candWeek.legOperatingCostCents - baseWeek.legOperatingCostCents) * weightWeeks;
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

  const rawPostRecurringCost = baseline.currentWeeklyOperatingCostCents + steadyOpCostDelta;
  const postPlanRecurringWeeklyOperatingCostCents =
    rawPostRecurringCost > economicConfig.weeklyOverheadCents
      ? rawPostRecurringCost
      : economicConfig.weeklyOverheadCents;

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

  const airline = postBatchState.airlines[airlineId];
  const postNet = airline
    ? countHomeSpokesAndActiveThroughOds(postBatchState, airlineId, airline.homeAirportId)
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
    horizonWeightedSaleProceedsCents,
  };
}
