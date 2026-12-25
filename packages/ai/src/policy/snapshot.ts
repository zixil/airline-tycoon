import {
  MINUTES_PER_WEEK,
  asSimMinute,
  compareCodepoint,
  divRoundHalfAwayFromZero,
  floorDiv,
  resolveCarrierPositioningMode,
  resolveEffectiveLegSeatCapacity,
  resolveWorldClockMode,
  type AircraftTypeFixture,
  type AirlineId,
  type AirportFixture,
  type AirportId,
  type CabinFaresBigIntCents,
  type CatalogId,
  type EconomyLuggagePolicy,
  type EconomyMealPolicy,
  type PremiumCabinServiceStandard,
  type ServiceId,
  type SimMinute,
  type ThroughServiceId,
  type WorldId,
} from '@airline-tycoon/shared';
import {
  DEFAULT_ECONOMIC_CONFIG,
  activateDueScheduleRevisions,
  activateDueServiceDiscontinuations,
  computeAirlineFleetCommonality,
  computeAirlineWeeklyOverheadCents,
  computeEffectivePartnerCap,
  computeLegOperatingCost,
  countActivePartnershipsForAirline,
  extractPublicCompletedOdTotals,
  getAirlineOperatingBaseIds,
  getEffectiveAirlinePolicy,
  getEffectivePremiumnessReputationBps,
  getEffectiveSatisfactionReputationBps,
  getOrderedAircraftRevisions,
  isPartnershipActiveAt,
  materializeAircraftOccurrences,
  projectWorldStateForActor,
  resolveNextCommandBoundaryMinute,
  type AircraftScheduleState,
  type AircraftState,
  type AirlineStatus,
  type AirlineWeekReport,
  type CatalogIndex,
  type CommercialServiceState,
  type PartnershipOfferState,
  type PartnershipState,
  type SimulationEconomicConfig,
  type ThroughServiceState,
  type WeekReport,
  type WorldSettings,
  type WorldState,
} from '@airline-tycoon/simulation';
import {
  inferPartnershipCooldownMemory,
  inferRouteCooldownMemory,
  type AiPartnershipCooldownMemory,
  type AiRouteCooldownMemory,
} from './cooldowns.js';

export interface PublicCarrierMarketSummary {
  readonly id: AirlineId;
  readonly name: string;
  readonly homeAirportId: AirportId;
  readonly operatingBaseIds: readonly AirportId[];
  readonly status: AirlineStatus;
  readonly activeFleetCount: number;
  readonly activeServiceCount: number;
  readonly economyLuggagePolicy?: EconomyLuggagePolicy;
  readonly economyMealPolicy?: EconomyMealPolicy;
  readonly premiumCabinServiceStandard?: PremiumCabinServiceStandard;
  readonly premiumnessReputationBps?: number;
  readonly satisfactionReputationBps?: number;
}

export interface PublicMarketRouteSummary {
  readonly serviceId: ServiceId;
  readonly airlineId: AirlineId;
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly fareCents: bigint;
  readonly cabinFaresCents?: CabinFaresBigIntCents;
  readonly weeklyFrequency: number;
  readonly weeklySeatsOffered: number;
}

export interface PublicThroughRouteSummary {
  readonly throughServiceId: ThroughServiceId;
  readonly airlineId: AirlineId;
  readonly legServiceIds: readonly ServiceId[];
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly fareCents: bigint;
  readonly cabinFaresCents?: CabinFaresBigIntCents;
}

export interface AiSelfPrivateSnapshot {
  readonly airlineId: AirlineId;
  readonly name: string;
  readonly homeAirportId: AirportId;
  readonly operatingBaseIds: readonly AirportId[];
  readonly status: AirlineStatus;
  readonly cashCents: bigint;
  /**
   * Own recurring weekly operating-cost history (flight + passenger service + fixed overhead),
   * strictly excluding one-off aircraft disposal gain/loss.
   */
  readonly recurringOperatingCostHistoryCents: readonly bigint[];
  /** Current estimated weekly recurring operating cost in cents (>= fixed overhead). */
  readonly estimatedWeeklyOperatingCostCents: bigint;
  readonly latestOperationalProfitCents: bigint | null;
  readonly fleet: readonly AircraftState[];
  readonly schedules: Readonly<Record<string, AircraftScheduleState>>;
  readonly services: readonly CommercialServiceState[];
  readonly throughServices: readonly ThroughServiceState[];
  readonly cooldownMemory: AiRouteCooldownMemory;
  readonly partnershipCooldownMemory: AiPartnershipCooldownMemory;
  readonly effectivePartnerCap: number;
  readonly activePartnerCount: number;
  readonly ownPartnerships: readonly PartnershipState[];
  readonly ownIncomingPendingOffers: readonly PartnershipOfferState[];
  readonly ownOutgoingPendingOffers: readonly PartnershipOfferState[];
}

export interface AiPublicMarketSnapshot {
  readonly catalogAirports: readonly AirportFixture[];
  readonly catalogAircraftTypes: readonly AircraftTypeFixture[];
  readonly airlines: readonly PublicCarrierMarketSummary[];
  readonly routes: readonly PublicMarketRouteSummary[];
  readonly throughRoutes: readonly PublicThroughRouteSummary[];
  readonly completedOdTripsByMarket: Readonly<Record<string, bigint>>;
  readonly publicActivePartnerships: readonly PartnershipState[];
}

export interface AiPlanningSnapshot {
  readonly worldId: WorldId;
  readonly seed: string;
  readonly rulesVersion: string;
  readonly catalogId: CatalogId;
  readonly catalogVersion: string;
  readonly currentVersion: number;
  readonly simMinute: SimMinute;
  readonly nextBoundaryMinute: SimMinute;
  readonly weekIndex: number;
  readonly settings: WorldSettings;
  readonly self: AiSelfPrivateSnapshot;
  readonly publicMarket: AiPublicMarketSnapshot;
  /**
   * Authoritative public-barrier-projected WorldState containing ONLY `self`'s private finances/plans
   * and public-only timetables of other carriers (all other carriers' private cash, ledgers,
   * reservedSeats, bookings, and unactivated future ScheduleRevisions/RetireAircraft stripped).
   */
  readonly sandboxState: WorldState;
}

export interface BuildAiPlanningSnapshotOptions {
  readonly catalog?: CatalogIndex;
  readonly cooldownMemory?: AiRouteCooldownMemory;
  readonly partnershipCooldownMemory?: AiPartnershipCooldownMemory;
  readonly recentWeekReports?: readonly WeekReport[];
  readonly recentOwnReports?: readonly AirlineWeekReport[];
  readonly recurringOperatingCostHistoryCents?: readonly bigint[];
  readonly economicConfig?: Partial<SimulationEconomicConfig>;
}

/**
 * Estimates recurring weekly operating cost (flight leg costs + passenger service + fixed weekly overhead,
 * strictly excluding one-off aircraft disposal gain/loss and non-cash depreciation) for `airlineId`
 * on `sandboxState` across `[horizonStartMinute, horizonStartMinute + 10080)`.
 */
export function estimateRecurringWeeklyOperatingCostCents(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
  readonly horizonStartMinute: SimMinute;
  readonly catalog?: CatalogIndex;
  readonly economicConfig?: Partial<SimulationEconomicConfig>;
  readonly fallbackHistoryCents?: readonly bigint[];
  /** Assumed load factor in bps for unbooked future occurrences when estimating variable passenger service cost. */
  readonly unbookedLoadAssumedBps?: bigint;
  /** Optional pre-filtered own non-sold fleet list in canonical ID order. */
  readonly ownFleet?: readonly AircraftState[];
}): bigint {
  const { state, airlineId, horizonStartMinute, catalog, economicConfig, fallbackHistoryCents } =
    params;
  const fuelPrice =
    economicConfig?.fuelPriceCentsPerKg ?? DEFAULT_ECONOMIC_CONFIG.fuelPriceCentsPerKg;
  const paxService =
    economicConfig?.passengerServiceCents ?? DEFAULT_ECONOMIC_CONFIG.passengerServiceCents;
  const baseWeeklyOverhead =
    economicConfig?.weeklyOverheadCents ?? DEFAULT_ECONOMIC_CONFIG.weeklyOverheadCents;
  const extraBaseWeeklyOverhead =
    state.settings.extraBaseWeeklyOverheadCents ??
    economicConfig?.extraBaseWeeklyOverheadCents ??
    DEFAULT_ECONOMIC_CONFIG.extraBaseWeeklyOverheadCents;
  const airlineState = state.airlines[airlineId];
  const operatingBaseCount = airlineState ? getAirlineOperatingBaseIds(airlineState).length : 1;
  const weeklyOverhead = computeAirlineWeeklyOverheadCents({
    operatingBaseCount,
    baseWeeklyOverheadCents: baseWeeklyOverhead,
    extraBaseWeeklyOverheadCents: extraBaseWeeklyOverhead,
  });
  const assumedLoadBps = params.unbookedLoadAssumedBps ?? 6_500n;

  const fromMin = Number(horizonStartMinute);
  const toMin = fromMin + MINUTES_PER_WEEK;

  if (!catalog) {
    const latestHistory =
      fallbackHistoryCents && fallbackHistoryCents.length > 0
        ? fallbackHistoryCents[fallbackHistoryCents.length - 1]
        : undefined;
    return latestHistory !== undefined && latestHistory > weeklyOverhead
      ? latestHistory
      : weeklyOverhead;
  }

  let flightAndServiceCostCents = 0n;
  let scheduledLegCount = 0;
  const isV1Positioning = resolveCarrierPositioningMode(state.settings) === 'v1';
  const ownPolicy = isV1Positioning ? getEffectiveAirlinePolicy(airlineState) : undefined;
  const ownCommonality = isV1Positioning
    ? computeAirlineFleetCommonality(state, airlineId, catalog)
    : undefined;

  const fleetList: readonly AircraftState[] =
    params.ownFleet ??
    Object.keys(state.fleet)
      .sort(compareCodepoint)
      .map((acId) => state.fleet[acId])
      .filter(
        (ac): ac is AircraftState =>
          Boolean(ac && ac.ownerAirlineId === airlineId && ac.lifecycle !== 'sold'),
      );

  for (const ac of fleetList) {
    if (ac.ownerAirlineId !== airlineId || ac.lifecycle === 'sold') {
      continue;
    }
    const acType = catalog.aircraftTypes.get(ac.typeId);
    if (!acType) continue;

    const legs = materializeAircraftOccurrences({
      state,
      aircraftId: ac.id,
      catalog,
      fromMinute: fromMin,
      toMinute: toMin,
      includeCarryIn: false,
      committedBeforeMinute: fromMin,
    });

    for (const leg of legs) {
      const origin = catalog.airports.get(leg.originId);
      const destination = catalog.airports.get(leg.destinationId);
      if (!origin || !destination) continue;

      scheduledLegCount += 1;
      const distanceMeters = catalog.getPairDistanceMeters(leg.originId, leg.destinationId);
      const blockMinutes = leg.arrivalMinute - leg.departureMinute;
      const estimatedPax =
        leg.reservedSeats > 0
          ? leg.reservedSeats
          : Number(divRoundHalfAwayFromZero(BigInt(leg.capacity) * assumedLoadBps, 10_000n));

      const cost = computeLegOperatingCost({
        aircraftType: acType,
        origin,
        destination,
        distanceMeters,
        blockMinutes,
        boardedPassengers: estimatedPax,
        cabinConfig: ac.cabinConfig,
        fuelPriceCentsPerKg: fuelPrice,
        passengerServiceCents: paxService,
        ...(isV1Positioning
          ? {
              carrierPositioningMode: 'v1' as const,
              maintCommonalityMultiplierBps: ownCommonality?.maintCommonalityMultiplierBps,
              crewCommonalityMultiplierBps: ownCommonality?.crewCommonalityMultiplierBps,
              policy: ownPolicy,
            }
          : {}),
      });
      flightAndServiceCostCents += cost.totalOperatingCostCents;
    }
  }

  const computedTotal = weeklyOverhead + flightAndServiceCostCents;
  if (scheduledLegCount === 0 && fallbackHistoryCents && fallbackHistoryCents.length > 0) {
    // Only fall back to historical recurring cost if the airline still owns active scheduled rotations
    // that were not materialized; if fleet has 0 scheduled rotations, recurring burn is overhead only.
    const hasAnyActiveRotations = fleetList.some((ac) => {
      if (ac.ownerAirlineId !== airlineId || ac.lifecycle === 'sold') return false;
      const revs = getOrderedAircraftRevisions(state.schedules[ac.id]);
      const lastRev = revs[revs.length - 1];
      return Boolean(lastRev && lastRev.rotations.length > 0);
    });
    if (hasAnyActiveRotations) {
      const latest = fallbackHistoryCents[fallbackHistoryCents.length - 1] ?? weeklyOverhead;
      return latest > computedTotal ? latest : computedTotal;
    }
  }

  // If historical recurring operating cost (excluding disposal gain/loss) is higher while active rotations remain,
  // respect the higher of current scheduled recurring burn and latest actual recurring burn so cash reserves stay prudent.
  if (scheduledLegCount > 0 && fallbackHistoryCents && fallbackHistoryCents.length > 0) {
    const latest = fallbackHistoryCents[fallbackHistoryCents.length - 1] ?? 0n;
    if (latest > computedTotal) {
      return latest;
    }
  }

  return computedTotal;
}

interface CachedSnapshotWorldIndex {
  readonly fleetIdsByAirline: ReadonlyMap<string, readonly string[]>;
  readonly serviceIdsByAirline: ReadonlyMap<string, readonly string[]>;
  readonly throughServiceIdsByAirline: ReadonlyMap<string, readonly string[]>;
  readonly publicAirlines: readonly PublicCarrierMarketSummary[];
  readonly publicRoutes: readonly PublicMarketRouteSummary[];
  readonly publicThroughRoutes: readonly PublicThroughRouteSummary[];
  readonly publicActivePartnerships: readonly PartnershipState[];
  readonly catalogAirports: readonly AirportFixture[];
  readonly catalogAircraftTypes: readonly AircraftTypeFixture[];
}

const snapshotWorldIndexCache = new WeakMap<
  WorldState,
  Map<string, CachedSnapshotWorldIndex>
>();

function getOrBuildSnapshotWorldIndex(
  worldState: WorldState,
  catalog?: CatalogIndex,
): CachedSnapshotWorldIndex {
  const simMinute = worldState.clock.simMinute;
  const nextBoundaryNum = resolveNextCommandBoundaryMinute(Number(simMinute));
  const key = `${String(simMinute)}|${catalog ? catalog.cacheKey : 'nocat'}`;

  let byKey = snapshotWorldIndexCache.get(worldState);
  const hit = byKey?.get(key);
  if (hit) {
    return hit;
  }

  const duePromoted = activateDueServiceDiscontinuations(
    activateDueScheduleRevisions(worldState, simMinute),
    simMinute,
  );

  const fleetIdsByAirline = new Map<string, string[]>();
  const activeFleetCountByCarrier = new Map<string, number>();
  const freqByService = new Map<string, number>();
  const seatsByService = new Map<string, number>();

  for (const acId of Object.keys(duePromoted.fleet).sort(compareCodepoint)) {
    const ac = duePromoted.fleet[acId];
    if (!ac || ac.lifecycle === 'sold') continue;
    let fList = fleetIdsByAirline.get(ac.ownerAirlineId);
    if (!fList) {
      fList = [];
      fleetIdsByAirline.set(ac.ownerAirlineId, fList);
    }
    fList.push(acId);

    activeFleetCountByCarrier.set(
      ac.ownerAirlineId,
      (activeFleetCountByCarrier.get(ac.ownerAirlineId) ?? 0) + 1,
    );

    const publicRev = duePromoted.schedules[acId]?.activeRevision ?? null;
    if (!publicRev) continue;
    const acType = catalog?.aircraftTypes.get(ac.typeId);
    for (const rot of publicRev.rotations) {
      for (const leg of rot.legs) {
        freqByService.set(leg.serviceId, (freqByService.get(leg.serviceId) ?? 0) + 1);
        if (acType) {
          const svc = duePromoted.services[leg.serviceId];
          const seatCap = resolveEffectiveLegSeatCapacity(
            acType,
            ac.cabinConfig,
            svc?.maxBoardedPassengers,
          );
          if (seatCap > 0) {
            seatsByService.set(leg.serviceId, (seatsByService.get(leg.serviceId) ?? 0) + seatCap);
          }
        }
      }
    }
  }

  if (!catalog) {
    for (const occ of Object.values(duePromoted.occurrences)) {
      if (
        Number(occ.departureMinute) >= nextBoundaryNum &&
        Number(occ.departureMinute) < nextBoundaryNum + MINUTES_PER_WEEK
      ) {
        if ((seatsByService.get(occ.serviceId) ?? 0) === 0) {
          seatsByService.set(
            occ.serviceId,
            (seatsByService.get(occ.serviceId) ?? 0) + occ.capacity,
          );
        }
      }
    }
  }

  const serviceIdsByAirline = new Map<string, string[]>();
  const activeServiceCountByCarrier = new Map<string, number>();
  const publicRoutes: PublicMarketRouteSummary[] = [];

  for (const svcId of Object.keys(duePromoted.services).sort(compareCodepoint)) {
    const svc = duePromoted.services[svcId];
    if (!svc) continue;
    let sList = serviceIdsByAirline.get(svc.airlineId);
    if (!sList) {
      sList = [];
      serviceIdsByAirline.set(svc.airlineId, sList);
    }
    sList.push(svcId);

    if (svc.lifecycle === 'discontinued') continue;
    activeServiceCountByCarrier.set(
      svc.airlineId,
      (activeServiceCountByCarrier.get(svc.airlineId) ?? 0) + 1,
    );
    publicRoutes.push({
      serviceId: svc.id,
      airlineId: svc.airlineId,
      originId: svc.originId,
      destinationId: svc.destinationId,
      fareCents: svc.fareCents,
      ...(svc.cabinFaresCents ? { cabinFaresCents: svc.cabinFaresCents } : {}),
      weeklyFrequency: freqByService.get(svc.id) ?? 0,
      weeklySeatsOffered: seatsByService.get(svc.id) ?? 0,
    });
  }

  const throughServiceIdsByAirline = new Map<string, string[]>();
  const publicThroughRoutes: PublicThroughRouteSummary[] = [];
  for (const tsId of Object.keys(duePromoted.throughServices).sort(compareCodepoint)) {
    const ts = duePromoted.throughServices[tsId];
    if (!ts) continue;
    let tsList = throughServiceIdsByAirline.get(ts.airlineId);
    if (!tsList) {
      tsList = [];
      throughServiceIdsByAirline.set(ts.airlineId, tsList);
    }
    tsList.push(tsId);

    if (ts.lifecycle === 'discontinued') continue;
    if (!ts.legServiceIds.every((id) => duePromoted.services[id]?.lifecycle !== 'discontinued')) {
      continue;
    }
    const firstSvc = duePromoted.services[ts.legServiceIds[0] ?? ''];
    const lastSvc = duePromoted.services[ts.legServiceIds[ts.legServiceIds.length - 1] ?? ''];
    if (!firstSvc || !lastSvc) continue;
    publicThroughRoutes.push({
      throughServiceId: ts.id,
      airlineId: ts.airlineId,
      legServiceIds: ts.legServiceIds,
      originId: firstSvc.originId,
      destinationId: lastSvc.destinationId,
      fareCents: ts.fareCents,
      ...(ts.cabinFaresCents ? { cabinFaresCents: ts.cabinFaresCents } : {}),
    });
  }

  const isV1Positioning = resolveCarrierPositioningMode(duePromoted.settings) === 'v1';
  const publicAirlines: PublicCarrierMarketSummary[] = Object.keys(duePromoted.airlines)
    .sort(compareCodepoint)
    .map((id) => {
      const a = duePromoted.airlines[id];
      if (!a) {
        throw new Error(`Missing airline "${id}"`);
      }
      const pubPol = isV1Positioning ? getEffectiveAirlinePolicy(a) : undefined;
      return {
        id: a.id,
        name: a.name,
        homeAirportId: a.homeAirportId,
        operatingBaseIds: [...getAirlineOperatingBaseIds(a)],
        status: a.status,
        activeFleetCount: activeFleetCountByCarrier.get(a.id) ?? 0,
        activeServiceCount: activeServiceCountByCarrier.get(a.id) ?? 0,
        ...(isV1Positioning && pubPol
          ? {
              economyLuggagePolicy: pubPol.economyLuggagePolicy,
              economyMealPolicy: pubPol.economyMealPolicy,
              premiumCabinServiceStandard: pubPol.premiumCabinServiceStandard,
              premiumnessReputationBps: getEffectivePremiumnessReputationBps(a),
              satisfactionReputationBps: getEffectiveSatisfactionReputationBps(a),
            }
          : {}),
      };
    });

  const publicActivePartnerships: PartnershipState[] = [];
  for (const pId of Object.keys(duePromoted.partnerships).sort(compareCodepoint)) {
    const p = duePromoted.partnerships[pId];
    if (p && isPartnershipActiveAt(p, simMinute)) {
      publicActivePartnerships.push(
        p.effectiveUntilMinute !== null && Number(p.effectiveUntilMinute) > Number(simMinute)
          ? { ...p, effectiveUntilMinute: null }
          : p,
      );
    }
  }

  const catalogAirports = catalog ? [...catalog.sortedAirports] : [];
  const catalogAircraftTypes = catalog
    ? [...catalog.aircraftTypes.values()].sort((a, b) => compareCodepoint(a.id, b.id))
    : [];

  const built: CachedSnapshotWorldIndex = {
    fleetIdsByAirline,
    serviceIdsByAirline,
    throughServiceIdsByAirline,
    publicAirlines,
    publicRoutes,
    publicThroughRoutes,
    publicActivePartnerships,
    catalogAirports,
    catalogAircraftTypes,
  };
  if (!byKey) {
    byKey = new Map<string, CachedSnapshotWorldIndex>();
    snapshotWorldIndexCache.set(worldState, byKey);
  }
  byKey.set(key, built);
  return built;
}

/**
 * Builds an isolated `AiPlanningSnapshot` enforcing the M3-A Strict Public Information Barrier:
 * - Exposes ONLY `actorAirlineId`'s private cash, recurring operating-cost history (excluding disposal gain/loss),
 *   own fleet, own pending revisions, and route-reversal cooldown memory.
 * - Exposes public-only market data (catalog airports/aircraft, active public routes/fares/frequencies across
 *   all carriers, and public completed OD market totals).
 * - Strips player and other-rival private cash, ledgers, bookings, per-occurrence `reservedSeats`, and
 *   unactivated future `ScheduleRevision`s / `RetireAircraft` / `CancelService` cutoffs.
 */
export function buildAiPlanningSnapshot(
  worldState: WorldState,
  actorAirlineId: AirlineId,
  options?: BuildAiPlanningSnapshotOptions,
): AiPlanningSnapshot {
  const catalog = options?.catalog;
  const sandboxState = projectWorldStateForActor({
    state: worldState,
    actorAirlineId,
    ...(catalog ? { catalog } : {}),
  });

  const actorAirline = sandboxState.airlines[actorAirlineId];
  if (!actorAirline) {
    throw new RangeError(`Unknown actorAirlineId "${actorAirlineId}" in buildAiPlanningSnapshot`);
  }

  const worldIdx = getOrBuildSnapshotWorldIndex(sandboxState, catalog);
  const simMinute = sandboxState.clock.simMinute;
  const isV1Realtime =
    resolveCarrierPositioningMode(sandboxState.settings) === 'v1' &&
    resolveWorldClockMode(sandboxState.settings) === 'realtime';
  const nextBoundaryNum = isV1Realtime
    ? Number(simMinute)
    : resolveNextCommandBoundaryMinute(Number(simMinute));
  const nextBoundaryMinute = asSimMinute(nextBoundaryNum);
  const weekIndex = floorDiv(
    isV1Realtime ? Number(simMinute) : nextBoundaryNum,
    MINUTES_PER_WEEK,
  );

  // Extract own fleet, schedules, services, and through-services in canonical order in O(|own|).
  const ownFleet: AircraftState[] = [];
  const ownSchedules: Record<string, AircraftScheduleState> = {};
  for (const acId of worldIdx.fleetIdsByAirline.get(actorAirlineId) ?? []) {
    const ac = sandboxState.fleet[acId];
    if (!ac || ac.ownerAirlineId !== actorAirlineId || ac.lifecycle === 'sold') {
      continue;
    }
    ownFleet.push(ac);
    const sched = sandboxState.schedules[acId];
    if (sched) {
      ownSchedules[acId] = sched;
    }
  }

  const ownServices: CommercialServiceState[] = [];
  for (const svcId of worldIdx.serviceIdsByAirline.get(actorAirlineId) ?? []) {
    const svc = sandboxState.services[svcId];
    if (svc && svc.airlineId === actorAirlineId) {
      ownServices.push(svc);
    }
  }

  const ownThroughServices: ThroughServiceState[] = [];
  for (const tsId of worldIdx.throughServiceIdsByAirline.get(actorAirlineId) ?? []) {
    const ts = sandboxState.throughServices[tsId];
    if (ts && ts.airlineId === actorAirlineId) {
      ownThroughServices.push(ts);
    }
  }

  // Build own recurring operating-cost history (strictly excluding one-off disposal gain/loss).
  const recurringCostHistory: bigint[] = [];
  let latestOperationalProfitCents: bigint | null = null;

  if (options?.recurringOperatingCostHistoryCents) {
    for (const c of options.recurringOperatingCostHistoryCents) {
      if (c >= 0n) recurringCostHistory.push(c);
    }
  }
  if (options?.recentOwnReports) {
    for (const rep of options.recentOwnReports) {
      if (rep.airlineId !== actorAirlineId) continue;
      // Recurring cost = flight/passenger leg operating costs + fixed weekly overhead (excludes disposalGainOrLossCents).
      recurringCostHistory.push(rep.legOperatingCostCents + rep.weeklyOverheadCents);
      latestOperationalProfitCents = rep.operationalProfitCents;
    }
  }
  if (options?.recentWeekReports) {
    for (const wkRep of options.recentWeekReports) {
      const ownRep = wkRep.airlines[actorAirlineId];
      if (!ownRep) continue;
      recurringCostHistory.push(ownRep.legOperatingCostCents + ownRep.weeklyOverheadCents);
      latestOperationalProfitCents = ownRep.operationalProfitCents;
    }
  }

  const estimatedWeeklyOperatingCostCents = estimateRecurringWeeklyOperatingCostCents({
    state: sandboxState,
    airlineId: actorAirlineId,
    horizonStartMinute: nextBoundaryMinute,
    ...(catalog ? { catalog } : {}),
    ...(options?.economicConfig ? { economicConfig: options.economicConfig } : {}),
    fallbackHistoryCents: recurringCostHistory,
    ownFleet,
  });

  const cooldownMemory = inferRouteCooldownMemory({
    ownServices,
    ownThroughServices,
    ...(options?.cooldownMemory ? { explicitMemory: options.cooldownMemory } : {}),
  });

  const completedOdTripsByMarket = extractPublicCompletedOdTotals(
    worldState,
    options?.recentWeekReports,
  );

  const ownPartnerships: PartnershipState[] = [];
  for (const pId of Object.keys(sandboxState.partnerships).sort(compareCodepoint)) {
    const p = sandboxState.partnerships[pId];
    if (!p) continue;
    if (p.airlineAId === actorAirlineId || p.airlineBId === actorAirlineId) {
      ownPartnerships.push(p);
    }
  }

  const ownIncomingPendingOffers: PartnershipOfferState[] = [];
  const ownOutgoingPendingOffers: PartnershipOfferState[] = [];
  for (const oId of Object.keys(sandboxState.partnershipOffers).sort(compareCodepoint)) {
    const offer = sandboxState.partnershipOffers[oId];
    if (!offer || offer.status !== 'pending') continue;
    if (offer.toAirlineId === actorAirlineId) {
      ownIncomingPendingOffers.push(offer);
    } else if (offer.fromAirlineId === actorAirlineId) {
      ownOutgoingPendingOffers.push(offer);
    }
  }

  const partnershipCooldownMemory = inferPartnershipCooldownMemory({
    ownPartnerships,
    ...(options?.partnershipCooldownMemory
      ? { explicitMemory: options.partnershipCooldownMemory }
      : {}),
  });
  const effectivePartnerCap = computeEffectivePartnerCap(sandboxState);
  const activePartnerCount = countActivePartnershipsForAirline(
    sandboxState,
    actorAirlineId,
    nextBoundaryMinute,
  );

  return {
    worldId: sandboxState.worldId,
    seed: sandboxState.seed,
    rulesVersion: sandboxState.rulesVersion,
    catalogId: sandboxState.catalogId,
    catalogVersion: sandboxState.catalogVersion,
    currentVersion: sandboxState.currentVersion,
    simMinute,
    nextBoundaryMinute,
    weekIndex,
    settings: sandboxState.settings,
    self: {
      airlineId: actorAirline.id,
      name: actorAirline.name,
      homeAirportId: actorAirline.homeAirportId,
      operatingBaseIds: [...getAirlineOperatingBaseIds(actorAirline)],
      status: actorAirline.status,
      cashCents: actorAirline.ledger.cash,
      recurringOperatingCostHistoryCents: recurringCostHistory,
      estimatedWeeklyOperatingCostCents,
      latestOperationalProfitCents,
      fleet: ownFleet,
      schedules: ownSchedules,
      services: ownServices,
      throughServices: ownThroughServices,
      cooldownMemory,
      partnershipCooldownMemory,
      effectivePartnerCap,
      activePartnerCount,
      ownPartnerships,
      ownIncomingPendingOffers,
      ownOutgoingPendingOffers,
    },
    publicMarket: {
      catalogAirports: worldIdx.catalogAirports,
      catalogAircraftTypes: worldIdx.catalogAircraftTypes,
      airlines: worldIdx.publicAirlines,
      routes: worldIdx.publicRoutes,
      throughRoutes: worldIdx.publicThroughRoutes,
      completedOdTripsByMarket,
      publicActivePartnerships: worldIdx.publicActivePartnerships,
    },
    sandboxState,
  };
}
