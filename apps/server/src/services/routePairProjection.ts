import {
  CABIN_CLASS4_ORDER,
  MINUTES_PER_DAY,
  MINUTES_PER_WEEK,
  asAircraftId,
  asAirlineId,
  asAirportId,
  asServiceId,
  asSimMinute,
  asUtcOffsetMinutes,
  buildGeographicPairKey,
  cabinFaresBigIntToStringRecord,
  compareCodepoint,
  divRoundHalfAwayFromZero,
  floorDiv,
  hasRealAircraftPhysics,
  normalizeGeographicPair,
  resolveAircraftCabinConfig,
  resolveEffectiveCabinClass4Capacities,
  resolveWorldClockMode,
  simMinuteToLocalParts,
  type AircraftId,
  type AircraftTypeId,
  type AirlineId,
  type AirportId,
  type AirportSummaryResponse,
  type CabinClass4,
  type CabinClass4BigIntString,
  type CabinClass4Counts,
  type CabinClass4LoadFactorBps,
  type CabinFaresCentsString,
  type ListRoutePairsResponse,
  type OccurrenceId,
  type OwnServiceWeeklyTraffic,
  type PlanProjectionResponse,
  type PublicServiceWeeklyTraffic,
  type RoutePairAirlineCorridorSummary,
  type RoutePairDetailResponse,
  type RoutePairDirection,
  type RoutePairDirectionCorridorSummary,
  type RoutePairDirectionShare,
  type RoutePairFlightPattern,
  type RoutePairIndexItem,
  type RoutePairOccurrenceItem,
  type RoutePairOwnCorridorSummary,
  type RoutePairOwnFinancials,
  type RoutePairPendingRevisionRef,
  type RoutePairPlannedAircraftRef,
  type RoutePairQueuedServiceChange,
  type RoutePairRelationship,
  type RoutePairServiceSummary,
  type ServiceId,
  type ThroughServiceId,
} from '@airline-tycoon/shared';
import type { PersistedPendingPlanRecord, PersistedWeeklyReportRecord } from '@airline-tycoon/database';
import {
  buildAirportOutboundDemandCurve24h,
  buildAirportSlotCurve24h,
  buildOdDemandCurve24h,
  collectAirportRingMovements,
  computeRolling7dCorridorMetrics,
  computeRolling7dServiceTraffic,
  isPartnershipActiveAt,
  materializeAircraftOccurrences,
  projectWorldStateForActor,
  type CatalogIndex,
  type ScheduledLegState,
  type WorldState,
} from '@airline-tycoon/simulation';
import { PlanQueueValidator } from './planQueueValidator.js';

export interface MarketIntelAccess {
  readonly rivalHistoricalRouteTraffic: boolean;
}

function getActivePartnerAirlineIds(
  projectedState: WorldState,
  actorAirlineId: AirlineId,
): ReadonlySet<AirlineId> {
  const simMin = projectedState.clock.simMinute;
  const partners = new Set<AirlineId>();
  for (const p of Object.values(projectedState.partnerships)) {
    if (!isPartnershipActiveAt(p, simMin)) continue;
    if (p.airlineAId === actorAirlineId) {
      partners.add(p.airlineBId);
    } else if (p.airlineBId === actorAirlineId) {
      partners.add(p.airlineAId);
    }
  }
  return partners;
}

function resolveRelationship(
  airlineId: AirlineId,
  actorAirlineId: AirlineId,
  activePartnerIds: ReadonlySet<AirlineId>,
): RoutePairRelationship {
  if (airlineId === actorAirlineId) return 'own';
  if (activePartnerIds.has(airlineId)) return 'partner';
  return 'rival';
}

function relationshipSortOrder(rel: RoutePairRelationship): number {
  if (rel === 'own') return 0;
  if (rel === 'partner') return 1;
  return 2;
}

/**
 * Builds the lightweight unpaginated global unordered geographic pair index (`GET /route-pairs`)
 * over `projectWorldStateForActor` + cached own `PlanProjection`.
 */
export function buildRoutePairsIndex(params: {
  readonly state: WorldState;
  readonly catalog: CatalogIndex;
  readonly actorAirlineId: AirlineId;
  readonly stateVersion: number;
  readonly planQueueRevision: number;
  readonly planProjection: PlanProjectionResponse;
}): ListRoutePairsResponse {
  const { state, catalog, actorAirlineId, stateVersion, planQueueRevision, planProjection } = params;
  const projected = projectWorldStateForActor({
    state,
    actorAirlineId,
    catalog,
  });
  const activePartnerIds = getActivePartnerAirlineIds(projected, actorAirlineId);

  const pairMap = new Map<
    string,
    {
      readonly pairKey: string;
      readonly airportAId: AirportId;
      readonly airportBId: AirportId;
      hasOwnCommitted: boolean;
      hasOwnQueued: boolean;
      hasOwnCommittedFlightLine: boolean;
      hasOwnPlannedFlightLine: boolean;
      readonly partnerAirlineIds: Set<AirlineId>;
      readonly rivalAirlineIds: Set<AirlineId>;
    }
  >();

  const ensurePair = (originId: AirportId, destinationId: AirportId) => {
    if (originId === destinationId) return null;
    const [airportAId, airportBId] = normalizeGeographicPair(originId, destinationId);
    const pairKey = buildGeographicPairKey(airportAId, airportBId);
    let entry = pairMap.get(pairKey);
    if (!entry) {
      entry = {
        pairKey,
        airportAId,
        airportBId,
        hasOwnCommitted: false,
        hasOwnQueued: false,
        hasOwnCommittedFlightLine: false,
        hasOwnPlannedFlightLine: false,
        partnerAirlineIds: new Set<AirlineId>(),
        rivalAirlineIds: new Set<AirlineId>(),
      };
      pairMap.set(pairKey, entry);
    }
    return entry;
  };

  const recordCommittedPairFlight = (
    airlineId: AirlineId,
    originId: AirportId,
    destinationId: AirportId,
  ) => {
    const entry = ensurePair(originId, destinationId);
    if (!entry) return;
    if (airlineId === actorAirlineId) {
      entry.hasOwnCommitted = true;
    } else if (activePartnerIds.has(airlineId)) {
      entry.partnerAirlineIds.add(airlineId);
    } else {
      entry.rivalAirlineIds.add(airlineId);
    }
  };

  // 1. Committed active schedules across all non-sold aircraft in the actor-projected state.
  for (const ac of Object.values(projected.fleet)) {
    if (ac.lifecycle === 'sold') continue;
    const sched = projected.schedules[ac.id];
    const activeRev = sched?.activeRevision;
    if (activeRev) {
      for (const rot of activeRev.rotations) {
        for (const leg of rot.legs) {
          const svc = projected.services[leg.serviceId];
          if (!svc || svc.lifecycle === 'discontinued') continue;
          recordCommittedPairFlight(ac.ownerAirlineId, svc.originId, svc.destinationId);
        }
      }
    }
  }

  // 2. Also include any already-materialized upcoming/carry-in occurrences within the current week
  // (e.g. transitional/frozen legs while an aircraft revision is switching).
  const simMin = Number(projected.clock.simMinute);
  const weekEndMin = simMin + MINUTES_PER_WEEK;
  for (const occ of Object.values(projected.occurrences)) {
    if (occ.isFerry === true) continue;
    if (occ.arrivalMinute < simMin || occ.departureMinute >= weekEndMin) continue;
    recordCommittedPairFlight(occ.operatingAirlineId, occ.originId, occ.destinationId);
  }

  // 2a. In `clockMode: 'realtime'` (`ADR 0015 §5.1`), reserve `hasOwnQueued` (dashed accent)
  //     for routes whose assigned own tail has a staged `PendingTailTransition` (`set_schedule`)
  //     awaiting touchdown activation.
  if (resolveWorldClockMode(state.settings) === 'realtime') {
    for (const ac of Object.values(state.fleet)) {
      if (ac.ownerAirlineId !== actorAirlineId || ac.lifecycle === 'sold') continue;
      if (ac.pendingTransition?.action.kind !== 'set_schedule') continue;
      for (const rot of ac.pendingTransition.action.rotations) {
        for (const leg of rot.legs) {
          const svc = projected.services[leg.serviceId];
          if (!svc || svc.lifecycle === 'discontinued') continue;
          const entry = ensurePair(svc.originId, svc.destinationId);
          if (entry) {
            entry.hasOwnQueued = true;
          }
        }
      }
    }
  }

  // 2b. Include unordered leg pairs from committed actor Flight Lines (enables 0/wk unassigned map arcs).
  const committedActorFlightLines = projected.airlines[actorAirlineId]?.flightLines ?? {};
  const committedFlLegPairsByFlId = new Map<string, Set<string>>();
  for (const fl of Object.values(committedActorFlightLines)) {
    const legKeys = new Set<string>();
    for (let i = 0; i + 1 < fl.stopAirportIds.length; i += 1) {
      const sA = fl.stopAirportIds[i];
      const sB = fl.stopAirportIds[i + 1];
      if (!sA || !sB || sA === sB) continue;
      const entry = ensurePair(sA, sB);
      if (entry) {
        entry.hasOwnCommittedFlightLine = true;
        legKeys.add(entry.pairKey);
      }
    }
    committedFlLegPairsByFlId.set(fl.id, legKeys);
  }

  // 3. Overlay accepted own queued flight assignments (Priority 2b: dashed accent when !hasOwnCommitted)
  //    and newly queued 0-plane Flight Line leg pairs (dashed muted grey when unassigned).
  for (const qPair of planProjection.queuedOwnRoutePairs) {
    if (qPair.weeklyFlights <= 0) continue;
    const entry = ensurePair(qPair.airportAId, qPair.airportBId);
    if (entry) {
      entry.hasOwnQueued = true;
    }
  }

  for (const plannedFl of planProjection.plannedFlightLines ?? []) {
    const committedLegKeys = committedFlLegPairsByFlId.get(plannedFl.id);
    for (let i = 0; i + 1 < plannedFl.stopAirportIds.length; i += 1) {
      const sA = plannedFl.stopAirportIds[i];
      const sB = plannedFl.stopAirportIds[i + 1];
      if (!sA || !sB || sA === sB) continue;
      const entry = ensurePair(sA, sB);
      if (entry && (!committedLegKeys || !committedLegKeys.has(entry.pairKey))) {
        entry.hasOwnPlannedFlightLine = true;
      }
    }
  }

  const pairs: RoutePairIndexItem[] = [...pairMap.values()]
    .sort((a, b) => compareCodepoint(a.pairKey, b.pairKey))
    .map((entry) => ({
      pairKey: entry.pairKey,
      airportAId: entry.airportAId,
      airportBId: entry.airportBId,
      hasOwnCommitted: entry.hasOwnCommitted,
      hasOwnQueued: entry.hasOwnQueued,
      hasOwnUnassigned:
        entry.hasOwnCommittedFlightLine && !entry.hasOwnCommitted && !entry.hasOwnQueued,
      hasOwnQueuedUnassigned:
        !entry.hasOwnCommitted &&
        !entry.hasOwnQueued &&
        !entry.hasOwnCommittedFlightLine &&
        entry.hasOwnPlannedFlightLine,
      partnerAirlineIds: [...entry.partnerAirlineIds].sort(compareCodepoint),
      rivalAirlineIds: [...entry.rivalAirlineIds].sort(compareCodepoint),
    }));

  return {
    stateVersion,
    planQueueRevision,
    pairs,
  };
}

function parseOptionalCabinBigIntStrings(raw: unknown): CabinClass4BigIntString | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: Partial<Record<CabinClass4, string>> = {};
  let hasAny = false;
  for (const cls of CABIN_CLASS4_ORDER) {
    const val = obj[cls];
    if (typeof val === 'string' && /^-?[0-9]+$/.test(val)) {
      out[cls] = val;
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

function parseOptionalCabinLoadFactorBps(raw: unknown): CabinClass4LoadFactorBps | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: Partial<Record<CabinClass4, number | null>> = {};
  let hasAny = false;
  for (const cls of CABIN_CLASS4_ORDER) {
    const val = obj[cls];
    if (val === null) {
      out[cls] = null;
      hasAny = true;
    } else if (typeof val === 'number' && Number.isFinite(val)) {
      out[cls] = Math.max(0, Math.min(10_000, Math.round(val)));
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

function serializeCabinBigIntStrings(
  rec: Partial<Readonly<Record<CabinClass4, bigint>>> | undefined,
): CabinClass4BigIntString | undefined {
  if (!rec) return undefined;
  const out: Partial<Record<CabinClass4, string>> = {};
  let hasAny = false;
  for (const cls of CABIN_CLASS4_ORDER) {
    const val = rec[cls];
    if (val !== undefined) {
      out[cls] = val.toString(10);
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

function serializeCabinLoadFactorBps(
  rec: Partial<Readonly<Record<CabinClass4, number | null>>> | undefined,
): CabinClass4LoadFactorBps | undefined {
  if (!rec) return undefined;
  const out: Partial<Record<CabinClass4, number | null>> = {};
  let hasAny = false;
  for (const cls of CABIN_CLASS4_ORDER) {
    if (cls in rec) {
      out[cls] = rec[cls] ?? null;
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

export function parseLatestTrafficByService(params: {
  readonly weeklyReports: readonly PersistedWeeklyReportRecord[];
  readonly actorAirlineId: AirlineId;
  readonly allowRivalTraffic: boolean;
}): {
  readonly latestWeekIndex: number | null;
  readonly publicTrafficByServiceId: ReadonlyMap<ServiceId, PublicServiceWeeklyTraffic>;
  readonly ownFinancialsByServiceId: ReadonlyMap<ServiceId, RoutePairOwnFinancials>;
  readonly marketShareByOdAndAirline: ReadonlyMap<string, ReadonlyMap<AirlineId, number>>;
} {
  const { weeklyReports, actorAirlineId, allowRivalTraffic } = params;
  let latestWeekIndex: number | null = null;
  for (const row of weeklyReports) {
    if (latestWeekIndex === null || row.week > latestWeekIndex) {
      latestWeekIndex = row.week;
    }
  }

  const publicTrafficByServiceId = new Map<ServiceId, PublicServiceWeeklyTraffic>();
  const ownFinancialsByServiceId = new Map<ServiceId, RoutePairOwnFinancials>();
  const marketShareByOdAndAirline = new Map<string, Map<AirlineId, number>>();

  if (latestWeekIndex === null) {
    return {
      latestWeekIndex: null,
      publicTrafficByServiceId,
      ownFinancialsByServiceId,
      marketShareByOdAndAirline,
    };
  }

  for (const row of weeklyReports) {
    if (row.week !== latestWeekIndex) continue;
    const isOwn = row.airlineId === actorAirlineId;
    const metrics =
      typeof row.metricsJson === 'object' &&
      row.metricsJson !== null &&
      !Array.isArray(row.metricsJson)
        ? (row.metricsJson as Record<string, unknown>)
        : {};

    const shareObj = metrics.marketShareByOdBps;
    if (typeof shareObj === 'object' && shareObj !== null && !Array.isArray(shareObj)) {
      const aid = asAirlineId(row.airlineId);
      for (const [odKey, rawBps] of Object.entries(shareObj as Record<string, unknown>)) {
        if (typeof rawBps !== 'number' || !Number.isFinite(rawBps)) continue;
        let map = marketShareByOdAndAirline.get(odKey);
        if (!map) {
          map = new Map<AirlineId, number>();
          marketShareByOdAndAirline.set(odKey, map);
        }
        map.set(aid, Math.max(0, Math.min(10_000, Math.round(rawBps))));
      }
    }

    if (!isOwn && !allowRivalTraffic) continue;

    const rawTraffic = metrics.serviceTraffic;
    if (!Array.isArray(rawTraffic)) continue;

    for (const item of rawTraffic) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      if (
        typeof rec.serviceId !== 'string' ||
        typeof rec.airlineId !== 'string' ||
        typeof rec.originId !== 'string' ||
        typeof rec.destinationId !== 'string' ||
        typeof rec.departures !== 'number' ||
        typeof rec.offeredSeats !== 'string' ||
        typeof rec.boardedPassengers !== 'string'
      ) {
        continue;
      }
      const svcId = asServiceId(rec.serviceId);
      const offeredSeatsByCabin = parseOptionalCabinBigIntStrings(rec.offeredSeatsByCabin);
      const boardedPassengersByCabin = parseOptionalCabinBigIntStrings(
        rec.boardedPassengersByCabin,
      );
      const loadFactorBpsByCabin = parseOptionalCabinLoadFactorBps(rec.loadFactorBpsByCabin);
      const entry: PublicServiceWeeklyTraffic = {
        serviceId: svcId,
        airlineId: asAirlineId(rec.airlineId),
        originId: asAirportId(rec.originId),
        destinationId: asAirportId(rec.destinationId),
        departures: rec.departures,
        offeredSeats: rec.offeredSeats,
        boardedPassengers: rec.boardedPassengers,
        loadFactorBps: typeof rec.loadFactorBps === 'number' ? rec.loadFactorBps : null,
        ...(offeredSeatsByCabin !== undefined ? { offeredSeatsByCabin } : {}),
        ...(boardedPassengersByCabin !== undefined ? { boardedPassengersByCabin } : {}),
        ...(loadFactorBpsByCabin !== undefined ? { loadFactorBpsByCabin } : {}),
      };
      publicTrafficByServiceId.set(svcId, entry);

      if (isOwn && rec.airlineId === actorAirlineId) {
        const revStr = typeof rec.legRevenueCents === 'string' ? rec.legRevenueCents : '0';
        const ticketRevStr =
          typeof rec.ticketRevenueCents === 'string' ? rec.ticketRevenueCents : undefined;
        const ancillaryRevStr =
          typeof rec.ancillaryRevenueCents === 'string' ? rec.ancillaryRevenueCents : undefined;
        const costStr =
          typeof rec.legOperatingCostCents === 'string' ? rec.legOperatingCostCents : '0';
        const ownRevenueCentsByCabin = parseOptionalCabinBigIntStrings(
          rec.ownRevenueCentsByCabin ?? rec.legRevenueCentsByCabin,
        );
        const ownFin: OwnServiceWeeklyTraffic = {
          ...entry,
          legRevenueCents: revStr,
          ...(ticketRevStr !== undefined ? { ticketRevenueCents: ticketRevStr } : {}),
          ...(ancillaryRevStr !== undefined ? { ancillaryRevenueCents: ancillaryRevStr } : {}),
          legOperatingCostCents: costStr,
          legContributionCents: (BigInt(revStr) - BigInt(costStr)).toString(10),
          ...(ownRevenueCentsByCabin !== undefined ? { ownRevenueCentsByCabin } : {}),
        };
        ownFinancialsByServiceId.set(svcId, {
          legRevenueCents: ownFin.legRevenueCents,
          ...(ticketRevStr !== undefined ? { ticketRevenueCents: ticketRevStr } : {}),
          ...(ancillaryRevStr !== undefined ? { ancillaryRevenueCents: ancillaryRevStr } : {}),
          legOperatingCostCents: ownFin.legOperatingCostCents,
          legContributionCents: ownFin.legContributionCents,
          ...(ownRevenueCentsByCabin !== undefined ? { ownRevenueCentsByCabin } : {}),
        });
      }
    }
  }

  return {
    latestWeekIndex,
    publicTrafficByServiceId,
    ownFinancialsByServiceId,
    marketShareByOdAndAirline,
  };
}

/**
 * Rolling 7-day (`[simMinute - 10_080, simMinute)`) traffic, corridor OD market share, and
 * actor-isolated own financials for `clockMode: 'realtime'` worlds (`ADR 0015 §2.3 Cadence C`).
 * Strictly redacts non-own `legRevenueCents`, `legOperatingCostCents`, and `legContributionCents`,
 * and gates non-own per-service historical traffic via `allowRivalTraffic` (`resolveMarketIntelAccess`).
 */
export function buildRolling7dTrafficByService(params: {
  readonly state: WorldState;
  readonly actorAirlineId: AirlineId;
  readonly allowRivalTraffic: boolean;
}): {
  readonly latestWeekIndex: number | null;
  readonly publicTrafficByServiceId: ReadonlyMap<ServiceId, PublicServiceWeeklyTraffic>;
  readonly ownFinancialsByServiceId: ReadonlyMap<ServiceId, RoutePairOwnFinancials>;
  readonly marketShareByOdAndAirline: ReadonlyMap<string, ReadonlyMap<AirlineId, number>>;
} {
  const { state, actorAirlineId, allowRivalTraffic } = params;
  const simMinNum = Number(state.clock.simMinute);
  const hasSettledWindow =
    (state.rollingSettledLegs?.length ?? 0) > 0 || simMinNum >= MINUTES_PER_WEEK;

  const publicTrafficByServiceId = new Map<ServiceId, PublicServiceWeeklyTraffic>();
  const ownFinancialsByServiceId = new Map<ServiceId, RoutePairOwnFinancials>();
  const marketShareByOdAndAirline = new Map<string, Map<AirlineId, number>>();

  if (!hasSettledWindow) {
    return {
      latestWeekIndex: null,
      publicTrafficByServiceId,
      ownFinancialsByServiceId,
      marketShareByOdAndAirline,
    };
  }

  const latestWeekIndex = Math.floor(simMinNum / MINUTES_PER_WEEK);
  const rollingReport = computeRolling7dServiceTraffic({
    state,
    actorAirlineId,
  });

  const activeOds = new Map<string, { readonly originId: AirportId; readonly destinationId: AirportId }>();

  for (const [airlineId, items] of Object.entries(rollingReport.byAirline)) {
    const isOwn = airlineId === actorAirlineId;
    for (const item of items) {
      if (item.departures <= 0) continue;
      const odKey = `${item.originId}:${item.destinationId}`;
      if (!activeOds.has(odKey)) {
        activeOds.set(odKey, {
          originId: item.originId,
          destinationId: item.destinationId,
        });
      }

      if (!isOwn && !allowRivalTraffic) {
        continue;
      }

      const offeredSeatsByCabin = serializeCabinBigIntStrings(item.offeredSeatsByCabin);
      const boardedPassengersByCabin = serializeCabinBigIntStrings(item.boardedPassengersByCabin);
      const loadFactorBpsByCabin = serializeCabinLoadFactorBps(item.loadFactorBpsByCabin);
      const publicEntry: PublicServiceWeeklyTraffic = {
        serviceId: item.serviceId,
        airlineId: item.airlineId,
        originId: item.originId,
        destinationId: item.destinationId,
        departures: item.departures,
        offeredSeats: item.offeredSeats.toString(10),
        boardedPassengers: item.boardedPassengers.toString(10),
        loadFactorBps: item.loadFactorBps,
        ...(offeredSeatsByCabin !== undefined ? { offeredSeatsByCabin } : {}),
        ...(boardedPassengersByCabin !== undefined ? { boardedPassengersByCabin } : {}),
        ...(loadFactorBpsByCabin !== undefined ? { loadFactorBpsByCabin } : {}),
      };
      publicTrafficByServiceId.set(item.serviceId, publicEntry);

      if (isOwn) {
        const ownRevenueCentsByCabin = serializeCabinBigIntStrings(item.legRevenueCentsByCabin);
        ownFinancialsByServiceId.set(item.serviceId, {
          legRevenueCents: item.legRevenueCents.toString(10),
          ticketRevenueCents: item.ticketRevenueCents.toString(10),
          ancillaryRevenueCents: item.ancillaryRevenueCents.toString(10),
          legOperatingCostCents: item.legOperatingCostCents.toString(10),
          legContributionCents: item.legContributionCents.toString(10),
          ...(ownRevenueCentsByCabin !== undefined ? { ownRevenueCentsByCabin } : {}),
        });
      }
    }
  }

  for (const [odKey, pair] of activeOds.entries()) {
    const corridorCarriers = computeRolling7dCorridorMetrics({
      state,
      originId: pair.originId,
      destinationId: pair.destinationId,
      bidirectional: false,
      actorAirlineId,
    });
    let totalBoarded = 0n;
    for (const carrier of corridorCarriers) {
      totalBoarded += carrier.boardedPassengers;
    }
    if (totalBoarded <= 0n) {
      continue;
    }
    const shareMap = new Map<AirlineId, number>();
    for (const carrier of corridorCarriers) {
      const isOwn = carrier.airlineId === actorAirlineId;
      if (!isOwn && !allowRivalTraffic) {
        continue;
      }
      const bps = Math.max(
        0,
        Math.min(
          10_000,
          Number(divRoundHalfAwayFromZero(carrier.boardedPassengers * 10_000n, totalBoarded)),
        ),
      );
      if (bps > 0) {
        shareMap.set(carrier.airlineId, bps);
      }
    }
    if (shareMap.size > 0) {
      marketShareByOdAndAirline.set(odKey, shareMap);
    }
  }

  return {
    latestWeekIndex,
    publicTrafficByServiceId,
    ownFinancialsByServiceId,
    marketShareByOdAndAirline,
  };
}

interface PatternAccumulator {
  readonly patternKey: string;
  readonly airlineId: AirlineId;
  readonly airlineName: string;
  readonly relationship: RoutePairRelationship;
  readonly direction: RoutePairDirection;
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly serviceId: ServiceId;
  readonly throughServiceIds: readonly ThroughServiceId[];
  readonly aircraftTypeId: AircraftTypeId;
  readonly operatingDaysSet: Set<number>;
  readonly localDepartureMinuteOfDay: number;
  readonly localArrivalMinuteOfDay: number;
  readonly localArrivalDayOffset: number;
  readonly capacity: number;
  readonly fareCents: string;
  readonly cabinFaresCents?: CabinFaresCentsString;
  readonly maxBoardedPassengers: number | null;
  readonly effectiveFromMinute: number | null;
  readonly lastWeekTraffic: PublicServiceWeeklyTraffic | null;
  readonly source: 'committed' | 'queued';
  readonly aircraftId: AircraftId | null;
  readonly plannedAircraft: RoutePairPlannedAircraftRef | null;
  readonly pendingRevisions: readonly RoutePairPendingRevisionRef[];
  readonly discontinueEffectiveMinute: number | null;
  readonly ownLastWeekFinancials: RoutePairOwnFinancials | null;
  readonly occurrences: RoutePairOccurrenceItem[];
}

/**
 * Builds the on-demand actor-isolated single geographic pair timetable & market projection
 * (`GET /api/v1/worlds/:id/route-pairs/:airportAId/:airportBId`).
 */
export function buildRoutePairDetail(params: {
  readonly state: WorldState;
  readonly catalog: CatalogIndex;
  readonly actorAirlineId: AirlineId;
  readonly rawAirportAId: AirportId;
  readonly rawAirportBId: AirportId;
  readonly stateVersion: number;
  readonly planQueueRevision: number;
  readonly planProjection: PlanProjectionResponse;
  readonly ownPendingPlans: readonly PersistedPendingPlanRecord[];
  readonly weeklyReports: readonly PersistedWeeklyReportRecord[];
  readonly marketIntel: MarketIntelAccess;
}): RoutePairDetailResponse {
  const {
    state,
    catalog,
    actorAirlineId,
    rawAirportAId,
    rawAirportBId,
    stateVersion,
    planQueueRevision,
    planProjection,
    ownPendingPlans,
    weeklyReports,
    marketIntel,
  } = params;

  const [airportAId, airportBId] = normalizeGeographicPair(rawAirportAId, rawAirportBId);
  const airportA = catalog.airports.get(airportAId);
  const airportB = catalog.airports.get(airportBId);
  if (!airportA || !airportB) {
    throw new RangeError(`Unknown airport in pair (${airportAId}, ${airportBId})`);
  }

  const pairKey = buildGeographicPairKey(airportAId, airportBId);
  const distanceMeters = Number(catalog.getPairDistanceMeters(airportAId, airportBId));
  const simMinute = Number(state.clock.simMinute);
  const nextBoundaryMinute = planProjection.nextBoundaryMinute;

  const demandAtoB = buildOdDemandCurve24h({
    originId: airportAId,
    destinationId: airportBId,
    catalog,
    rulesVersion: state.rulesVersion,
  });
  const demandBtoA = buildOdDemandCurve24h({
    originId: airportBId,
    destinationId: airportAId,
    catalog,
    rulesVersion: state.rulesVersion,
  });
  if (!demandAtoB || !demandBtoA) {
    throw new RangeError(`Unable to compute OD demand curves for pair ${pairKey}`);
  }

  const projected = projectWorldStateForActor({
    state,
    actorAirlineId,
    catalog,
  });
  const activePartnerIds = getActivePartnerAirlineIds(projected, actorAirlineId);

  const isPairEndpoints = (orig: AirportId, dest: AirportId): RoutePairDirection | null => {
    if (orig === airportAId && dest === airportBId) return 'A_TO_B';
    if (orig === airportBId && dest === airportAId) return 'B_TO_A';
    return null;
  };

  // Index through-service memberships from projected (already actor-isolated) state.
  const throughServiceIdsByServiceId = new Map<ServiceId, ThroughServiceId[]>();
  for (const ts of Object.values(projected.throughServices)) {
    if (ts.lifecycle === 'discontinued') continue;
    for (const legSvcId of ts.legServiceIds) {
      let list = throughServiceIdsByServiceId.get(legSvcId);
      if (!list) {
        list = [];
        throughServiceIdsByServiceId.set(legSvcId, list);
      }
      list.push(ts.id);
    }
  }
  for (const list of throughServiceIdsByServiceId.values()) {
    list.sort(compareCodepoint);
  }

  // Parse rolling 7-day (`clockMode: 'realtime'`) or latest completed week (`clockMode: 'weekly'`)
  // public traffic + own financials + OD market share.
  const isRealtimeWorld = resolveWorldClockMode(state.settings) === 'realtime';
  const {
    latestWeekIndex,
    publicTrafficByServiceId,
    ownFinancialsByServiceId,
    marketShareByOdAndAirline,
  } = isRealtimeWorld
    ? buildRolling7dTrafficByService({
        state,
        actorAirlineId,
        allowRivalTraffic: marketIntel.rivalHistoricalRouteTraffic,
      })
    : parseLatestTrafficByService({
        weeklyReports,
        actorAirlineId,
        allowRivalTraffic: marketIntel.rivalHistoricalRouteTraffic,
      });

  const buildDirectionShare = (originId: AirportId, destId: AirportId): RoutePairDirectionShare[] => {
    const odKey = `${originId}:${destId}`;
    const map = marketShareByOdAndAirline.get(odKey);
    if (!map) return [];
    const items: RoutePairDirectionShare[] = [];
    for (const [airlineId, bps] of map.entries()) {
      if (bps <= 0) continue;
      const airline = projected.airlines[airlineId];
      if (!airline) continue;
      items.push({
        airlineId,
        airlineName: airline.name,
        relationship: resolveRelationship(airlineId, actorAirlineId, activePartnerIds),
        marketShareBps: bps,
      });
    }
    items.sort((a, b) =>
      b.marketShareBps !== a.marketShareBps
        ? b.marketShareBps - a.marketShareBps
        : compareCodepoint(a.airlineId, b.airlineId),
    );
    return items;
  };

  // Collect committed services on this pair from `projected.services` (strictly actor-isolated).
  const pairServiceIds = new Set<ServiceId>();
  for (const svc of Object.values(projected.services)) {
    if (svc.lifecycle === 'discontinued') continue;
    if (isPairEndpoints(svc.originId, svc.destinationId) !== null) {
      pairServiceIds.add(svc.id);
    }
  }

  // Materialize committed occurrences for the upcoming week `[simMinute, simMinute + MINUTES_PER_WEEK)`
  // across all non-sold aircraft in `projected.fleet` that touch this pair.
  const horizonEndMin = simMinute + MINUTES_PER_WEEK;
  const committedAircraftTouchingPair = new Set<string>();
  for (const occ of Object.values(projected.occurrences)) {
    if (occ.isFerry === true) continue;
    if (occ.departureMinute >= simMinute && occ.departureMinute < horizonEndMin) {
      if (isPairEndpoints(occ.originId, occ.destinationId) !== null) {
        committedAircraftTouchingPair.add(occ.aircraftId);
      }
    }
  }

  for (const ac of Object.values(projected.fleet)) {
    if (ac.lifecycle === 'sold') continue;
    const sched = projected.schedules[ac.id];
    if (!sched) continue;
    const isOwn = ac.ownerAirlineId === actorAirlineId;
    const revsToScan = isOwn
      ? [...(sched.activeRevision ? [sched.activeRevision] : []), ...sched.pendingRevisions]
      : sched.activeRevision
        ? [sched.activeRevision]
        : [];
    for (const rev of revsToScan) {
      let touches = false;
      for (const rot of rev.rotations) {
        for (const leg of rot.legs) {
          if (pairServiceIds.has(leg.serviceId)) {
            touches = true;
            break;
          }
        }
        if (touches) break;
      }
      if (touches) {
        committedAircraftTouchingPair.add(ac.id);
        break;
      }
    }
  }

  const patternMap = new Map<string, PatternAccumulator>();
  const serviceFreqCount = new Map<ServiceId, number>();
  const serviceSeatCapacity = new Map<ServiceId, number>();
  const serviceCabinSeats = new Map<ServiceId, Record<CabinClass4, number>>();
  const serviceAircraftTypes = new Map<ServiceId, Set<AircraftTypeId>>();
  const serviceEffectiveFrom = new Map<ServiceId, number>();

  const recordPatternOccurrence = (input: {
    readonly leg: Pick<
      ScheduledLegState,
      | 'id'
      | 'serviceId'
      | 'operatingAirlineId'
      | 'originId'
      | 'destinationId'
      | 'departureMinute'
      | 'arrivalMinute'
      | 'capacity'
      | 'reservedSeats'
      | 'frozen'
    >;
    readonly aircraftTypeId: AircraftTypeId;
    readonly legCabinSeats?: Readonly<Record<CabinClass4, number>> | undefined;
    readonly source: 'committed' | 'queued';
    readonly ownAircraftId: AircraftId | null;
    readonly ownPlannedAircraft: RoutePairPlannedAircraftRef | null;
    readonly ownPendingRevisions: readonly RoutePairPendingRevisionRef[];
    readonly fareCents: string;
    readonly cabinFaresCents?: CabinFaresCentsString | undefined;
    readonly maxBoardedPassengers: number | null;
    readonly effectiveFromMinute: number | null;
    readonly discontinueEffectiveMinute: number | null;
  }) => {
    const dir = isPairEndpoints(input.leg.originId, input.leg.destinationId);
    if (!dir) return;
    const originAirport = input.leg.originId === airportAId ? airportA : airportB;
    const destAirport = input.leg.destinationId === airportAId ? airportA : airportB;

    const depParts = simMinuteToLocalParts(
      asSimMinute(Number(input.leg.departureMinute)),
      asUtcOffsetMinutes(originAirport.utcOffsetMinutes),
    );
    const arrParts = simMinuteToLocalParts(
      asSimMinute(Number(input.leg.arrivalMinute)),
      asUtcOffsetMinutes(destAirport.utcOffsetMinutes),
    );
    const localDepMin = depParts.localHour * 60 + depParts.localMinuteOfHour;
    const localArrMin = arrParts.localHour * 60 + arrParts.localMinuteOfHour;
    const originLocalDay = floorDiv(
      Number(input.leg.departureMinute) + originAirport.utcOffsetMinutes,
      MINUTES_PER_DAY,
    );
    const destLocalDay = floorDiv(
      Number(input.leg.arrivalMinute) + destAirport.utcOffsetMinutes,
      MINUTES_PER_DAY,
    );
    const localArrivalDayOffset = destLocalDay - originLocalDay;

    const isOwn = input.leg.operatingAirlineId === actorAirlineId;
    const relationship = resolveRelationship(
      input.leg.operatingAirlineId,
      actorAirlineId,
      activePartnerIds,
    );
    const airlineName =
      projected.airlines[input.leg.operatingAirlineId]?.name ?? input.leg.operatingAirlineId;

    // Non-own patterns are NEVER keyed by aircraftId (strict tail redaction).
    const groupingCarrierUnit = isOwn
      ? (input.ownAircraftId ??
        (input.ownPlannedAircraft
          ? `${input.ownPlannedAircraft.planId}:${input.ownPlannedAircraft.batchRef}`
          : input.aircraftTypeId))
      : input.aircraftTypeId;

    const patternKey = [
      input.source,
      input.leg.operatingAirlineId,
      input.leg.serviceId,
      groupingCarrierUnit,
      String(localDepMin),
      String(localArrMin),
      String(localArrivalDayOffset),
      String(input.leg.capacity),
    ].join('|');

    let acc = patternMap.get(patternKey);
    if (!acc) {
      acc = {
        patternKey,
        airlineId: input.leg.operatingAirlineId,
        airlineName,
        relationship,
        direction: dir,
        originId: input.leg.originId,
        destinationId: input.leg.destinationId,
        serviceId: input.leg.serviceId,
        throughServiceIds: throughServiceIdsByServiceId.get(input.leg.serviceId) ?? [],
        aircraftTypeId: input.aircraftTypeId,
        operatingDaysSet: new Set<number>(),
        localDepartureMinuteOfDay: localDepMin,
        localArrivalMinuteOfDay: localArrMin,
        localArrivalDayOffset,
        capacity: input.leg.capacity,
        fareCents: input.fareCents,
        ...(input.cabinFaresCents !== undefined ? { cabinFaresCents: input.cabinFaresCents } : {}),
        maxBoardedPassengers: input.maxBoardedPassengers,
        effectiveFromMinute: input.effectiveFromMinute,
        lastWeekTraffic: publicTrafficByServiceId.get(input.leg.serviceId) ?? null,
        source: input.source,
        aircraftId: isOwn ? input.ownAircraftId : null,
        plannedAircraft: isOwn ? input.ownPlannedAircraft : null,
        pendingRevisions: isOwn ? input.ownPendingRevisions : [],
        discontinueEffectiveMinute: isOwn ? input.discontinueEffectiveMinute : null,
        ownLastWeekFinancials: isOwn
          ? (ownFinancialsByServiceId.get(input.leg.serviceId) ?? null)
          : null,
        occurrences: [],
      };
      patternMap.set(patternKey, acc);
    }

    acc.operatingDaysSet.add(depParts.localDayOfWeek);
    acc.occurrences.push({
      id: input.leg.id,
      departureMinute: Number(input.leg.departureMinute),
      arrivalMinute: Number(input.leg.arrivalMinute),
      capacity: input.leg.capacity,
      aircraftTypeId: input.aircraftTypeId,
      source: input.source,
      ...(isOwn && input.ownAircraftId !== null ? { aircraftId: input.ownAircraftId } : {}),
      ...(isOwn && input.ownPlannedAircraft !== null
        ? { plannedAircraft: input.ownPlannedAircraft }
        : {}),
      ...(isOwn ? { reservedSeats: input.leg.reservedSeats, frozen: input.leg.frozen } : {}),
    });

    serviceFreqCount.set(input.leg.serviceId, (serviceFreqCount.get(input.leg.serviceId) ?? 0) + 1);
    serviceSeatCapacity.set(
      input.leg.serviceId,
      (serviceSeatCapacity.get(input.leg.serviceId) ?? 0) + input.leg.capacity,
    );
    if (input.legCabinSeats) {
      let cabinAcc = serviceCabinSeats.get(input.leg.serviceId);
      if (!cabinAcc) {
        cabinAcc = { economy: 0, premiumEconomy: 0, business: 0, first: 0 };
        serviceCabinSeats.set(input.leg.serviceId, cabinAcc);
      }
      for (const cls of CABIN_CLASS4_ORDER) {
        cabinAcc[cls] += input.legCabinSeats[cls];
      }
    }
    let typeSet = serviceAircraftTypes.get(input.leg.serviceId);
    if (!typeSet) {
      typeSet = new Set<AircraftTypeId>();
      serviceAircraftTypes.set(input.leg.serviceId, typeSet);
    }
    typeSet.add(input.aircraftTypeId);
    if (input.effectiveFromMinute !== null) {
      const prevEff = serviceEffectiveFrom.get(input.leg.serviceId);
      if (prevEff === undefined || input.effectiveFromMinute < prevEff) {
        serviceEffectiveFrom.set(input.leg.serviceId, input.effectiveFromMinute);
      }
    }
  };

  let weeklyCommittedFlights = 0;
  let weeklyQueuedOwnFlights = 0;
  const committedOccurrenceIds = new Set<OccurrenceId>();

  for (const acId of [...committedAircraftTouchingPair].sort(compareCodepoint)) {
    const ac = projected.fleet[acId];
    if (!ac || ac.lifecycle === 'sold') continue;
    const isOwn = ac.ownerAirlineId === actorAirlineId;
    const sched = projected.schedules[ac.id];
    const pendingRevs: RoutePairPendingRevisionRef[] = isOwn
      ? (sched?.pendingRevisions ?? []).map((rev) => ({
          revisionId: rev.revisionId,
          effectiveFromMinute: rev.effectiveFromMinute,
        }))
      : [];

    const legs = materializeAircraftOccurrences({
      state: projected,
      aircraftId: ac.id,
      catalog,
      fromMinute: simMinute,
      toMinute: horizonEndMin,
      includeCarryIn: false,
      committedBeforeMinute: simMinute,
    });

    for (const leg of legs) {
      if (leg.isFerry === true) continue;
      if (isPairEndpoints(leg.originId, leg.destinationId) === null) continue;
      const svc = projected.services[leg.serviceId];
      if (!svc) continue;
      committedOccurrenceIds.add(leg.id);
      weeklyCommittedFlights += 1;

      const revEffective =
        sched?.activeRevision?.revisionId === leg.revisionId
          ? sched.activeRevision.effectiveFromMinute
          : (sched?.pendingRevisions.find((r) => r.revisionId === leg.revisionId)
              ?.effectiveFromMinute ?? null);

      const safeDiscontinue =
        isOwn && svc.discontinueEffectiveMinute !== null
          ? Number(svc.discontinueEffectiveMinute)
          : null;

      const svcCabinFares = cabinFaresBigIntToStringRecord(svc.cabinFaresCents);
      const acTypeForLeg = catalog.aircraftTypes.get(ac.typeId);
      const legCabinSeats = acTypeForLeg
        ? resolveEffectiveCabinClass4Capacities(
            acTypeForLeg,
            hasRealAircraftPhysics(acTypeForLeg)
              ? resolveAircraftCabinConfig(acTypeForLeg, ac.cabinConfig)
              : ac.cabinConfig,
            leg.capacity,
          )
        : undefined;

      recordPatternOccurrence({
        leg,
        aircraftTypeId: ac.typeId,
        legCabinSeats,
        source: 'committed',
        ownAircraftId: isOwn ? ac.id : null,
        ownPlannedAircraft: null,
        ownPendingRevisions: pendingRevs,
        fareCents: svc.fareCents.toString(10),
        cabinFaresCents: svcCabinFares,
        maxBoardedPassengers: svc.maxBoardedPassengers ?? null,
        effectiveFromMinute: revEffective,
        discontinueEffectiveMinute: safeDiscontinue,
      });
    }
  }

  // Collect own queued service edits/additions/cancellations and queued flight assignments.
  const queuedChangesByServiceId = new Map<ServiceId, RoutePairQueuedServiceChange[]>();
  const queuedExistingAircraftIds = new Set<AircraftId>();
  const recordQueuedChange = (svcId: ServiceId, change: RoutePairQueuedServiceChange) => {
    let list = queuedChangesByServiceId.get(svcId);
    if (!list) {
      list = [];
      queuedChangesByServiceId.set(svcId, list);
    }
    list.push(change);
  };

  for (const plan of planProjection.pendingPlans) {
    for (const env of plan.batch.commands) {
      const cmd = env.command;
      if (cmd.kind === 'UpsertService') {
        if (isPairEndpoints(cmd.originId, cmd.destinationId) !== null) {
          recordQueuedChange(cmd.serviceId, {
            batchId: plan.batchId,
            kind: 'upsert',
            fareCents: cmd.fareCents.toString(10),
          });
        }
      } else if (cmd.kind === 'CancelService') {
        const svc =
          projected.services[cmd.serviceId] ??
          planProjection.plannedServices.find((s) => s.id === cmd.serviceId);
        if (svc && isPairEndpoints(svc.originId, svc.destinationId) !== null) {
          recordQueuedChange(cmd.serviceId, {
            batchId: plan.batchId,
            kind: 'cancel',
            effectiveFromMinute: cmd.effectiveFromMinute,
          });
        }
      } else if (cmd.kind === 'SetAircraftSchedule') {
        let touchesPair = false;
        const touchedServiceIds = new Set<ServiceId>();
        for (const rot of cmd.revision.rotations) {
          for (const leg of rot.legs) {
            const svc =
              projected.services[leg.serviceId] ??
              planProjection.plannedServices.find((s) => s.id === leg.serviceId);
            if (svc && isPairEndpoints(svc.originId, svc.destinationId) !== null) {
              touchesPair = true;
              touchedServiceIds.add(leg.serviceId);
            }
          }
        }
        if (touchesPair) {
          for (const svcId of touchedServiceIds) {
            recordQueuedChange(svcId, {
              batchId: plan.batchId,
              kind: 'schedule',
              effectiveFromMinute: cmd.revision.effectiveFromMinute,
            });
          }
          if ('aircraftId' in cmd.aircraft) {
            queuedExistingAircraftIds.add(asAircraftId(cmd.aircraft.aircraftId));
          }
        }
      }
    }
  }

  // 1) Own queued flights on newly purchased planned aircraft (directly from cached `planProjection.plannedFleet`).
  const plannedServiceById = new Map(planProjection.plannedServices.map((s) => [s.id, s] as const));
  for (const pf of planProjection.plannedFleet) {
    const plannedRef: RoutePairPlannedAircraftRef = {
      planId: pf.planId,
      batchRef: pf.batchRef,
    };
    for (const occ of pf.plannedOccurrences) {
      if (isPairEndpoints(occ.originId, occ.destinationId) === null) continue;
      const svc = plannedServiceById.get(occ.serviceId);
      weeklyQueuedOwnFlights += 1;
      const pfAcType = catalog.aircraftTypes.get(pf.typeId);
      const pfLegCabinSeats = pfAcType
        ? resolveEffectiveCabinClass4Capacities(
            pfAcType,
            hasRealAircraftPhysics(pfAcType)
              ? resolveAircraftCabinConfig(pfAcType, pf.cabinConfig)
              : pf.cabinConfig,
            occ.capacity,
          )
        : undefined;
      recordPatternOccurrence({
        leg: {
          id: occ.id,
          serviceId: occ.serviceId,
          operatingAirlineId: actorAirlineId,
          originId: occ.originId,
          destinationId: occ.destinationId,
          departureMinute: asSimMinute(occ.departureMinute),
          arrivalMinute: asSimMinute(occ.arrivalMinute),
          capacity: occ.capacity,
          reservedSeats: occ.reservedSeats ?? 0,
          frozen: occ.frozen ?? false,
        },
        aircraftTypeId: pf.typeId,
        legCabinSeats: pfLegCabinSeats,
        source: 'queued',
        ownAircraftId: null,
        ownPlannedAircraft: plannedRef,
        ownPendingRevisions: pf.plannedScheduleRevision
          ? [
              {
                revisionId: pf.plannedScheduleRevision.revisionId,
                effectiveFromMinute: pf.plannedScheduleRevision.effectiveFromMinute,
              },
            ]
          : [],
        fareCents: svc?.fareCents ?? '0',
        cabinFaresCents: svc?.cabinFaresCents,
        maxBoardedPassengers: svc?.maxBoardedPassengers ?? null,
        effectiveFromMinute: pf.effectiveFromMinute,
        discontinueEffectiveMinute: svc?.discontinueEffectiveMinute ?? null,
      });
    }
  }

  // 2) Own queued schedule assignments on already-committed aircraft (materialize only affected tails).
  if (queuedExistingAircraftIds.size > 0 && ownPendingPlans.length > 0) {
    const terminalState = PlanQueueValidator.validateQueueOnly({
      committedState: state,
      catalog,
      actorAirlineId,
      pendingPlans: ownPendingPlans,
    });
    const qStart = nextBoundaryMinute;
    const qEnd = qStart + MINUTES_PER_WEEK;

    for (const acId of [...queuedExistingAircraftIds].sort(compareCodepoint)) {
      const ac = terminalState.fleet[acId];
      if (!ac || ac.ownerAirlineId !== actorAirlineId || ac.lifecycle === 'sold') continue;
      const sched = terminalState.schedules[ac.id];
      const pendingRevs: RoutePairPendingRevisionRef[] = (sched?.pendingRevisions ?? []).map(
        (rev) => ({
          revisionId: rev.revisionId,
          effectiveFromMinute: rev.effectiveFromMinute,
        }),
      );
      const legs = materializeAircraftOccurrences({
        state: terminalState,
        aircraftId: ac.id,
        catalog,
        fromMinute: qStart,
        toMinute: qEnd,
        includeCarryIn: false,
        committedBeforeMinute: qStart,
      });
      for (const leg of legs) {
        if (committedOccurrenceIds.has(leg.id)) continue;
        if (isPairEndpoints(leg.originId, leg.destinationId) === null) continue;
        const svc = terminalState.services[leg.serviceId];
        if (!svc) continue;
        weeklyQueuedOwnFlights += 1;
        const revEffective =
          sched?.activeRevision?.revisionId === leg.revisionId
            ? sched.activeRevision.effectiveFromMinute
            : (sched?.pendingRevisions.find((r) => r.revisionId === leg.revisionId)
                ?.effectiveFromMinute ?? nextBoundaryMinute);
        const qAcType = catalog.aircraftTypes.get(ac.typeId);
        const qLegCabinSeats = qAcType
          ? resolveEffectiveCabinClass4Capacities(
              qAcType,
              hasRealAircraftPhysics(qAcType)
                ? resolveAircraftCabinConfig(qAcType, ac.cabinConfig)
                : ac.cabinConfig,
              leg.capacity,
            )
          : undefined;
        recordPatternOccurrence({
          leg,
          aircraftTypeId: ac.typeId,
          legCabinSeats: qLegCabinSeats,
          source: 'queued',
          ownAircraftId: ac.id,
          ownPlannedAircraft: null,
          ownPendingRevisions: pendingRevs,
          fareCents: svc.fareCents.toString(10),
          cabinFaresCents: cabinFaresBigIntToStringRecord(svc.cabinFaresCents),
          maxBoardedPassengers: svc.maxBoardedPassengers ?? null,
          effectiveFromMinute: revEffective,
          discontinueEffectiveMinute:
            svc.discontinueEffectiveMinute !== null ? svc.discontinueEffectiveMinute : null,
        });
      }
    }
  }

  // Build service summaries combining committed actor-projected services + own queued-only services.
  const serviceSummaries: RoutePairServiceSummary[] = [];
  const seenServiceIds = new Set<ServiceId>();

  for (const svc of Object.values(projected.services)) {
    if (svc.lifecycle === 'discontinued') continue;
    const dir = isPairEndpoints(svc.originId, svc.destinationId);
    if (!dir) continue;
    seenServiceIds.add(svc.id);
    const isOwn = svc.airlineId === actorAirlineId;
    const airlineName = projected.airlines[svc.airlineId]?.name ?? svc.airlineId;
    const relationship = resolveRelationship(svc.airlineId, actorAirlineId, activePartnerIds);

    const svcCabinFares = cabinFaresBigIntToStringRecord(svc.cabinFaresCents);
    const svcCabinSeatsAcc = serviceCabinSeats.get(svc.id);
    const scheduledWeeklySeatsByCabin: CabinClass4Counts | undefined = svcCabinSeatsAcc
      ? {
          economy: svcCabinSeatsAcc.economy,
          premiumEconomy: svcCabinSeatsAcc.premiumEconomy,
          business: svcCabinSeatsAcc.business,
          first: svcCabinSeatsAcc.first,
        }
      : undefined;

    serviceSummaries.push({
      serviceId: svc.id,
      airlineId: svc.airlineId,
      airlineName,
      relationship,
      direction: dir,
      originId: svc.originId,
      destinationId: svc.destinationId,
      throughServiceIds: throughServiceIdsByServiceId.get(svc.id) ?? [],
      fareCents: svc.fareCents.toString(10),
      ...(svcCabinFares !== undefined ? { cabinFaresCents: svcCabinFares } : {}),
      maxBoardedPassengers: svc.maxBoardedPassengers ?? null,
      lifecycle: svc.lifecycle,
      weeklyFrequency: serviceFreqCount.get(svc.id) ?? 0,
      weeklySeatCapacity: serviceSeatCapacity.get(svc.id) ?? 0,
      ...(scheduledWeeklySeatsByCabin !== undefined ? { scheduledWeeklySeatsByCabin } : {}),
      aircraftTypeIds: [...(serviceAircraftTypes.get(svc.id) ?? [])].sort(compareCodepoint),
      effectiveFromMinute: serviceEffectiveFrom.get(svc.id) ?? null,
      lastWeekTraffic: publicTrafficByServiceId.get(svc.id) ?? null,
      discontinueEffectiveMinute:
        isOwn && svc.discontinueEffectiveMinute !== null
          ? Number(svc.discontinueEffectiveMinute)
          : null,
      isQueuedOnly: false,
      queuedChanges: isOwn ? (queuedChangesByServiceId.get(svc.id) ?? []) : [],
      ownLastWeekFinancials: isOwn ? (ownFinancialsByServiceId.get(svc.id) ?? null) : null,
    });
  }

  for (const svc of planProjection.plannedServices) {
    if (seenServiceIds.has(svc.id) || svc.lifecycle === 'discontinued') continue;
    const dir = isPairEndpoints(svc.originId, svc.destinationId);
    if (!dir) continue;
    seenServiceIds.add(svc.id);
    const airlineName = projected.airlines[actorAirlineId]?.name ?? actorAirlineId;
    const queuedCabinSeatsAcc = serviceCabinSeats.get(svc.id);
    const queuedScheduledWeeklySeatsByCabin: CabinClass4Counts | undefined = queuedCabinSeatsAcc
      ? {
          economy: queuedCabinSeatsAcc.economy,
          premiumEconomy: queuedCabinSeatsAcc.premiumEconomy,
          business: queuedCabinSeatsAcc.business,
          first: queuedCabinSeatsAcc.first,
        }
      : undefined;
    serviceSummaries.push({
      serviceId: svc.id,
      airlineId: actorAirlineId,
      airlineName,
      relationship: 'own',
      direction: dir,
      originId: svc.originId,
      destinationId: svc.destinationId,
      throughServiceIds: [],
      fareCents: svc.fareCents,
      ...(svc.cabinFaresCents !== undefined ? { cabinFaresCents: svc.cabinFaresCents } : {}),
      maxBoardedPassengers: svc.maxBoardedPassengers ?? null,
      lifecycle: svc.lifecycle,
      weeklyFrequency: serviceFreqCount.get(svc.id) ?? 0,
      weeklySeatCapacity: serviceSeatCapacity.get(svc.id) ?? 0,
      ...(queuedScheduledWeeklySeatsByCabin !== undefined
        ? { scheduledWeeklySeatsByCabin: queuedScheduledWeeklySeatsByCabin }
        : {}),
      aircraftTypeIds: [...(serviceAircraftTypes.get(svc.id) ?? [])].sort(compareCodepoint),
      effectiveFromMinute: serviceEffectiveFrom.get(svc.id) ?? nextBoundaryMinute,
      lastWeekTraffic: null,
      discontinueEffectiveMinute: svc.discontinueEffectiveMinute,
      isQueuedOnly: true,
      queuedChanges: queuedChangesByServiceId.get(svc.id) ?? [],
      ownLastWeekFinancials: null,
    });
  }

  serviceSummaries.sort((a, b) => {
    const relDiff = relationshipSortOrder(a.relationship) - relationshipSortOrder(b.relationship);
    if (relDiff !== 0) return relDiff;
    const dirDiff = compareCodepoint(a.direction, b.direction);
    if (dirDiff !== 0) return dirDiff;
    const airDiff = compareCodepoint(a.airlineId, b.airlineId);
    if (airDiff !== 0) return airDiff;
    return compareCodepoint(a.serviceId, b.serviceId);
  });

  const patterns: RoutePairFlightPattern[] = [...patternMap.values()]
    .map((acc) => {
      const sortedOccurrences = [...acc.occurrences].sort((a, b) =>
        a.departureMinute !== b.departureMinute
          ? a.departureMinute - b.departureMinute
          : compareCodepoint(a.id, b.id),
      );
      return {
        patternKey: acc.patternKey,
        airlineId: acc.airlineId,
        airlineName: acc.airlineName,
        relationship: acc.relationship,
        direction: acc.direction,
        originId: acc.originId,
        destinationId: acc.destinationId,
        serviceId: acc.serviceId,
        throughServiceIds: [...acc.throughServiceIds],
        aircraftTypeId: acc.aircraftTypeId,
        operatingDays: [...acc.operatingDaysSet].sort((a, b) => a - b),
        localDepartureMinuteOfDay: acc.localDepartureMinuteOfDay,
        localArrivalMinuteOfDay: acc.localArrivalMinuteOfDay,
        localArrivalDayOffset: acc.localArrivalDayOffset,
        weeklyFrequency: sortedOccurrences.length,
        capacity: acc.capacity,
        fareCents: acc.fareCents,
        ...(acc.cabinFaresCents !== undefined ? { cabinFaresCents: acc.cabinFaresCents } : {}),
        maxBoardedPassengers: acc.maxBoardedPassengers,
        effectiveFromMinute: acc.effectiveFromMinute,
        lastWeekTraffic: acc.lastWeekTraffic,
        source: acc.source,
        aircraftId: acc.aircraftId,
        plannedAircraft: acc.plannedAircraft,
        pendingRevisions: [...acc.pendingRevisions],
        discontinueEffectiveMinute: acc.discontinueEffectiveMinute,
        ownLastWeekFinancials: acc.ownLastWeekFinancials,
        occurrences: sortedOccurrences,
      };
    })
    .sort((a, b) => {
      const relDiff = relationshipSortOrder(a.relationship) - relationshipSortOrder(b.relationship);
      if (relDiff !== 0) return relDiff;
      if (a.source !== b.source) return a.source === 'committed' ? -1 : 1;
      const dirDiff = compareCodepoint(a.direction, b.direction);
      if (dirDiff !== 0) return dirDiff;
      if (a.localDepartureMinuteOfDay !== b.localDepartureMinuteOfDay) {
        return a.localDepartureMinuteOfDay - b.localDepartureMinuteOfDay;
      }
      return compareCodepoint(a.patternKey, b.patternKey);
    });

  const ownAirlineActive =
    patterns.some((p) => p.relationship === 'own') ||
    serviceSummaries.some((s) => s.relationship === 'own');
  const partnerAirlines = new Set<AirlineId>();
  const rivalAirlines = new Set<AirlineId>();
  for (const p of patterns) {
    if (p.relationship === 'partner') partnerAirlines.add(p.airlineId);
    if (p.relationship === 'rival') rivalAirlines.add(p.airlineId);
  }
  for (const s of serviceSummaries) {
    if (s.relationship === 'partner') partnerAirlines.add(s.airlineId);
    if (s.relationship === 'rival') rivalAirlines.add(s.airlineId);
  }

  const aToBShares = buildDirectionShare(airportAId, airportBId);
  const bToAShares = buildDirectionShare(airportBId, airportAId);
  const aToBShareByAirline = new Map<AirlineId, number>(
    aToBShares.map((s) => [s.airlineId, s.marketShareBps]),
  );
  const bToAShareByAirline = new Map<AirlineId, number>(
    bToAShares.map((s) => [s.airlineId, s.marketShareBps]),
  );

  const buildDirectionCorridorSummary = (
    dirFilter: 'both' | RoutePairDirection,
  ): RoutePairDirectionCorridorSummary => {
    const matchesDir = (d: RoutePairDirection): boolean => dirFilter === 'both' || d === dirFilter;
    const dirPatterns = patterns.filter((p) => matchesDir(p.direction));
    const dirServices = serviceSummaries.filter((s) => matchesDir(s.direction));

    const dABNum = Number(demandAtoB.weeklyPotentialDemand);
    const dBANum = Number(demandBtoA.weeklyPotentialDemand);
    const weeklyOdDemand =
      dirFilter === 'A_TO_B'
        ? dABNum
        : dirFilter === 'B_TO_A'
          ? dBANum
          : dABNum + dBANum;

    interface AirlineCorridorAcc {
      readonly airlineId: AirlineId;
      readonly airlineName: string;
      readonly relationship: RoutePairRelationship;
      weeklyCommittedFlights: number;
      weeklyQueuedFlights: number;
      weeklySeatCapacity: number;
      lastWeekOfferedSeats: bigint;
      lastWeekBoardedPassengers: bigint;
      hasTrafficRecord: boolean;
    }

    const airlineAccMap = new Map<AirlineId, AirlineCorridorAcc>();
    const ensureAirlineAcc = (
      airlineId: AirlineId,
      airlineName: string,
      relationship: RoutePairRelationship,
    ): AirlineCorridorAcc => {
      let acc = airlineAccMap.get(airlineId);
      if (!acc) {
        acc = {
          airlineId,
          airlineName,
          relationship,
          weeklyCommittedFlights: 0,
          weeklyQueuedFlights: 0,
          weeklySeatCapacity: 0,
          lastWeekOfferedSeats: 0n,
          lastWeekBoardedPassengers: 0n,
          hasTrafficRecord: false,
        };
        airlineAccMap.set(airlineId, acc);
      }
      return acc;
    };

    let dirCommittedFlights = 0;
    let dirQueuedFlights = 0;
    let dirWeeklySeatCapacity = 0;

    for (const pat of dirPatterns) {
      const acc = ensureAirlineAcc(pat.airlineId, pat.airlineName, pat.relationship);
      const patSeats = pat.occurrences.reduce((sum, occ) => sum + occ.capacity, 0);
      if (pat.source === 'committed') {
        acc.weeklyCommittedFlights += pat.weeklyFrequency;
        dirCommittedFlights += pat.weeklyFrequency;
      } else {
        acc.weeklyQueuedFlights += pat.weeklyFrequency;
        dirQueuedFlights += pat.weeklyFrequency;
      }
      acc.weeklySeatCapacity += patSeats;
      dirWeeklySeatCapacity += patSeats;
    }

    for (const svc of dirServices) {
      ensureAirlineAcc(svc.airlineId, svc.airlineName, svc.relationship);
    }

    // Aggregate completed last-week traffic uniquely per serviceId (never double-counting multi-pattern services).
    for (const traffic of publicTrafficByServiceId.values()) {
      const dir = isPairEndpoints(traffic.originId, traffic.destinationId);
      if (!dir || !matchesDir(dir)) continue;
      const isOwn = traffic.airlineId === actorAirlineId;
      if (!isOwn && !marketIntel.rivalHistoricalRouteTraffic) continue;
      const airlineName = projected.airlines[traffic.airlineId]?.name ?? traffic.airlineId;
      const relationship = resolveRelationship(
        traffic.airlineId,
        actorAirlineId,
        activePartnerIds,
      );
      const acc = ensureAirlineAcc(traffic.airlineId, airlineName, relationship);
      acc.lastWeekOfferedSeats += BigInt(traffic.offeredSeats);
      acc.lastWeekBoardedPassengers += BigInt(traffic.boardedPassengers);
      acc.hasTrafficRecord = true;
    }

    // Include any airline present in completed OD market shares for this direction.
    const shareSources =
      dirFilter === 'A_TO_B'
        ? aToBShares
        : dirFilter === 'B_TO_A'
          ? bToAShares
          : [...aToBShares, ...bToAShares];
    for (const sh of shareSources) {
      ensureAirlineAcc(sh.airlineId, sh.airlineName, sh.relationship);
    }

    const resolveOdShareBps = (airlineId: AirlineId): number | null => {
      if (latestWeekIndex === null) return null;
      if (dirFilter === 'A_TO_B') {
        return aToBShareByAirline.get(airlineId) ?? (aToBShares.length > 0 ? 0 : null);
      }
      if (dirFilter === 'B_TO_A') {
        return bToAShareByAirline.get(airlineId) ?? (bToAShares.length > 0 ? 0 : null);
      }
      if (aToBShares.length === 0 && bToAShares.length === 0) return null;
      const sAB = aToBShareByAirline.get(airlineId) ?? 0;
      const sBA = bToAShareByAirline.get(airlineId) ?? 0;
      const dAB = Number(demandAtoB.weeklyPotentialDemand);
      const dBA = Number(demandBtoA.weeklyPotentialDemand);
      const dTotal = dAB + dBA;
      if (dTotal <= 0) return Math.round((sAB + sBA) / 2);
      return Math.max(0, Math.min(10_000, Math.round((sAB * dAB + sBA * dBA) / dTotal)));
    };

    // Aggregate own completed last-week financials uniquely per serviceId (strictly own airline only).
    let ownRevenueCents = 0n;
    let ownCostCents = 0n;
    let ownContributionCents = 0n;
    let hasOwnFinancialRecord = false;
    for (const [svcId, fin] of ownFinancialsByServiceId.entries()) {
      const traffic = publicTrafficByServiceId.get(svcId);
      if (!traffic || traffic.airlineId !== actorAirlineId) continue;
      const dir = isPairEndpoints(traffic.originId, traffic.destinationId);
      if (!dir || !matchesDir(dir)) continue;
      ownRevenueCents += BigInt(fin.legRevenueCents);
      ownCostCents += BigInt(fin.legOperatingCostCents);
      ownContributionCents += BigInt(fin.legContributionCents);
      hasOwnFinancialRecord = true;
    }

    const byAirline: RoutePairAirlineCorridorSummary[] = [...airlineAccMap.values()]
      .map((acc) => {
        const isOwn = acc.airlineId === actorAirlineId;
        const canShowTraffic = isOwn || marketIntel.rivalHistoricalRouteTraffic;
        const offered =
          latestWeekIndex !== null && canShowTraffic && acc.hasTrafficRecord
            ? acc.lastWeekOfferedSeats
            : null;
        const boarded =
          latestWeekIndex !== null && canShowTraffic && acc.hasTrafficRecord
            ? acc.lastWeekBoardedPassengers
            : null;
        const lfBps =
          offered !== null && boarded !== null && offered > 0n
            ? Math.min(10_000, Number((boarded * 10_000n) / offered))
            : null;
        const capShareBps =
          dirWeeklySeatCapacity > 0
            ? Math.min(10_000, Math.round((acc.weeklySeatCapacity * 10_000) / dirWeeklySeatCapacity))
            : null;
        return {
          airlineId: acc.airlineId,
          airlineName: acc.airlineName,
          relationship: acc.relationship,
          weeklyFlights: acc.weeklyCommittedFlights + acc.weeklyQueuedFlights,
          weeklySeatCapacity: acc.weeklySeatCapacity,
          capacityShareBps: capShareBps,
          lastWeekOfferedSeats: offered !== null ? offered.toString(10) : null,
          lastWeekBoardedPassengers: boarded !== null ? boarded.toString(10) : null,
          lastWeekLoadFactorBps: lfBps,
          odMarketShareBps: resolveOdShareBps(acc.airlineId),
        };
      })
      .sort((a, b) => {
        const relDiff = relationshipSortOrder(a.relationship) - relationshipSortOrder(b.relationship);
        if (relDiff !== 0) return relDiff;
        if (b.weeklySeatCapacity !== a.weeklySeatCapacity) {
          return b.weeklySeatCapacity - a.weeklySeatCapacity;
        }
        const shareA = a.odMarketShareBps ?? -1;
        const shareB = b.odMarketShareBps ?? -1;
        if (shareB !== shareA) return shareB - shareA;
        return compareCodepoint(a.airlineId, b.airlineId);
      });

    const hasNonOwnCarrier = [...airlineAccMap.values()].some(
      (acc) => acc.airlineId !== actorAirlineId,
    );
    const canShowCorridorTotals =
      latestWeekIndex !== null && (marketIntel.rivalHistoricalRouteTraffic || !hasNonOwnCarrier);
    let corridorOffered = 0n;
    let corridorBoarded = 0n;
    let corridorHasAnyTraffic = false;
    if (canShowCorridorTotals) {
      for (const acc of airlineAccMap.values()) {
        if (!acc.hasTrafficRecord) continue;
        corridorOffered += acc.lastWeekOfferedSeats;
        corridorBoarded += acc.lastWeekBoardedPassengers;
        corridorHasAnyTraffic = true;
      }
    }
    const corridorLfBps =
      canShowCorridorTotals && corridorHasAnyTraffic && corridorOffered > 0n
        ? Math.min(10_000, Number((corridorBoarded * 10_000n) / corridorOffered))
        : null;

    const ownAcc = airlineAccMap.get(actorAirlineId);
    const ownWeeklyCommittedFlights = ownAcc?.weeklyCommittedFlights ?? 0;
    const ownWeeklyQueuedFlights = ownAcc?.weeklyQueuedFlights ?? 0;
    const ownWeeklySeats = ownAcc?.weeklySeatCapacity ?? 0;
    const ownOffered =
      latestWeekIndex !== null && ownAcc?.hasTrafficRecord ? ownAcc.lastWeekOfferedSeats : null;
    const ownBoarded =
      latestWeekIndex !== null && ownAcc?.hasTrafficRecord
        ? ownAcc.lastWeekBoardedPassengers
        : null;
    const ownLfBps =
      ownOffered !== null && ownBoarded !== null && ownOffered > 0n
        ? Math.min(10_000, Number((ownBoarded * 10_000n) / ownOffered))
        : null;
    const ownProfitMarginBps =
      hasOwnFinancialRecord && ownRevenueCents > 0n
        ? Number(divRoundHalfAwayFromZero(ownContributionCents * 10_000n, ownRevenueCents))
        : null;

    const ownSummary: RoutePairOwnCorridorSummary = {
      weeklyFlights: ownWeeklyCommittedFlights + ownWeeklyQueuedFlights,
      weeklyCommittedFlights: ownWeeklyCommittedFlights,
      weeklyQueuedFlights: ownWeeklyQueuedFlights,
      weeklySeatCapacity: ownWeeklySeats,
      capacityShareBps:
        dirWeeklySeatCapacity > 0
          ? Math.min(10_000, Math.round((ownWeeklySeats * 10_000) / dirWeeklySeatCapacity))
          : null,
      odMarketShareBps: resolveOdShareBps(actorAirlineId),
      lastWeekOfferedSeats: ownOffered !== null ? ownOffered.toString(10) : null,
      lastWeekBoardedPassengers: ownBoarded !== null ? ownBoarded.toString(10) : null,
      lastWeekLoadFactorBps: ownLfBps,
      lastWeekRevenueCents: hasOwnFinancialRecord ? ownRevenueCents.toString(10) : null,
      lastWeekOperatingCostCents: hasOwnFinancialRecord ? ownCostCents.toString(10) : null,
      lastWeekContributionCents: hasOwnFinancialRecord ? ownContributionCents.toString(10) : null,
      lastWeekProfitMarginBps: ownProfitMarginBps,
    };

    return {
      activeAirlines: byAirline.length,
      weeklyFlights: dirCommittedFlights + dirQueuedFlights,
      weeklyCommittedFlights: dirCommittedFlights,
      weeklyQueuedFlights: dirQueuedFlights,
      weeklySeatCapacity: dirWeeklySeatCapacity,
      weeklyOdDemand,
      lastWeekOfferedSeats:
        canShowCorridorTotals && corridorHasAnyTraffic ? corridorOffered.toString(10) : null,
      lastWeekBoardedPassengers:
        canShowCorridorTotals && corridorHasAnyTraffic ? corridorBoarded.toString(10) : null,
      lastWeekLoadFactorBps: corridorLfBps,
      byAirline,
      ownSummary,
    };
  };

  return {
    stateVersion,
    planQueueRevision,
    simMinute,
    nextBoundaryMinute,
    pairKey,
    airportAId,
    airportBId,
    distanceMeters,
    airportA,
    airportB,
    demandAtoB,
    demandBtoA,
    marketShare: {
      latestWeekIndex,
      aToB: aToBShares,
      bToA: bToAShares,
    },
    totals: {
      airlineCount: (ownAirlineActive ? 1 : 0) + partnerAirlines.size + rivalAirlines.size,
      ownAirlineActive,
      partnerAirlineCount: partnerAirlines.size,
      rivalAirlineCount: rivalAirlines.size,
      weeklyCommittedFlights,
      weeklyQueuedOwnFlights,
    },
    corridorSummary: {
      both: buildDirectionCorridorSummary('both'),
      aToB: buildDirectionCorridorSummary('A_TO_B'),
      bToA: buildDirectionCorridorSummary('B_TO_A'),
    },
    services: serviceSummaries,
    patterns,
  };
}

/**
 * Builds the on-demand actor-isolated Airport Modal summary (`GET /airports/:airportId/summary`):
 * authoritative 24h rolling `60m`/`15m` slot usage + local 24h outbound demand curve with explicit fixed UTC offset.
 */
export function buildAirportSummaryProjection(params: {
  readonly state: WorldState;
  readonly catalog: CatalogIndex;
  readonly actorAirlineId: AirlineId;
  readonly airportId: AirportId;
  readonly stateVersion: number;
  readonly planQueueRevision: number;
}): AirportSummaryResponse {
  const { state, catalog, actorAirlineId, airportId, stateVersion, planQueueRevision } = params;
  const airport = catalog.airports.get(airportId);
  if (!airport) {
    throw new RangeError(`Unknown airport "${airportId}"`);
  }

  const projected = projectWorldStateForActor({
    state,
    actorAirlineId,
    catalog,
  });

  const ringMap = collectAirportRingMovements({
    state: projected,
    catalog,
    airportIds: new Set([airportId]),
    horizonStartMinute: projected.clock.simMinute,
  });
  const ringMinutes = ringMap.get(airportId) ?? [];
  const slotCurve = buildAirportSlotCurve24h({
    airportId,
    catalog,
    existingRingMinutes: ringMinutes,
    proposedRingMinutes: ringMinutes,
  });

  let peak60MinMovements = 0;
  let peak15MinMovements = 0;
  for (const pt of slotCurve.hourly) {
    if (pt.peak60MinMovements > peak60MinMovements) peak60MinMovements = pt.peak60MinMovements;
    if (pt.peak15MinMovements > peak15MinMovements) peak15MinMovements = pt.peak15MinMovements;
  }

  const outboundDemandCurve = buildAirportOutboundDemandCurve24h({
    airportId,
    catalog,
    rulesVersion: state.rulesVersion,
  });
  if (!outboundDemandCurve) {
    throw new RangeError(`Unable to compute outbound demand curve for "${airportId}"`);
  }

  return {
    stateVersion,
    planQueueRevision,
    simMinute: Number(state.clock.simMinute),
    airport,
    slotCurve,
    outboundDemandCurve,
    peak60MinMovements,
    peak15MinMovements,
    totalWeeklyMovements: ringMinutes.length,
  };
}
