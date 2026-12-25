import {
  CABIN_CLASS4_ORDER,
  MINUTES_PER_WEEK,
  compareCodepoint,
  hasRealAircraftPhysics,
  resolveAircraftCabinConfig,
  resolveCarrierPositioningMode,
  resolveEffectiveCabinClass4Capacities,
  resolveEffectiveLegSeatCapacity,
  resolveWorldClockMode,
  type AircraftTypeFixture,
  type CabinClass4,
  type CabinClass4Counts,
  type CabinFaresCents,
  type CabinFaresCentsString,
  type FlightLineView,
  type OwnServiceWeeklyTraffic,
  type PublicAirportView,
  type PublicServiceWeeklyTraffic,
  type RoutePairOwnFinancials,
  type RouteServiceView,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import { Fragment, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  useAirportsQuery,
  useFleetQuery,
  usePlanProjectionQuery,
  useReportsQuery,
  useRoutesQuery,
  useWorldFinanceQuery,
} from '../api/index.js';
import { PublicCarrierPositioningPills } from '../components/CarrierPositioningBadges.js';
import { FlightCabinBreakdownPanel } from '../components/FlightCabinBreakdownPanel.js';
import { PanelCard, StatusBadge } from '../components/UiPrimitives.js';
import {
  formatBpsPercent,
  formatClockTimeOfDay,
  formatDecimalCentsString,
  formatIntegerCount,
  parseDecimalBigInt,
} from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import { useAppStore } from '../state/useAppStore.js';
import { useRealtimeStore } from '../state/useRealtimeStore.js';
import { buildPublicAirlinePositioningMap } from './carrierPositioningUi.js';
import {
  buildEffectiveTailSnapshots,
  computeFlightLineTimings,
  deriveActiveCabinsFromScheduledSeats,
  deriveApexSafeThroughCandidates,
  formatCompactCabinFaresDisplay,
  formatDayOffsetBadge,
  formatDurationMinutes,
  isFlightLineExpandedRuns,
  resolveFlightLineCycleAssignments,
  synthesizeLegacyFlightLines,
  type CycleTailOwner,
} from './flightLineHelpers.js';
import {
  extractPendingBaseByAircraftId,
  extractPendingRotationsByAircraftId,
  resolveEffectiveOwnFlightLinesFromPlans,
  resolveEffectiveOwnServicesFromPlans,
} from './pendingPlanCompiler.js';
import { getLatestOwnServiceTraffic } from './workspaceMetrics.js';

export interface RoutesPortfolioScreenProps {
  readonly world: WorldSummaryResponse;
  readonly locale: SupportedLocale;
  readonly onOpenQueuedPlans?: () => void;
}

type RoutePortfolioScope = 'own' | 'all';
type AllRoutesRelationshipFilter = 'all' | 'own' | 'partner' | 'rival';
type AllRoutesSortKey = 'airline' | 'capacity' | 'loadFactor' | 'fare';
type CycleCoverageFilter = 'all' | 'assigned' | 'unassigned';
type PortfolioSortKey = 'flightLine' | 'fare' | 'loadFactor' | 'contribution';

function computeProfitMarginBps(revenueCents: string, contributionCents: string): number | null {
  const rev = parseDecimalBigInt(revenueCents);
  if (rev <= 0n) return null;
  const contrib = parseDecimalBigInt(contributionCents);
  return Math.round(Number((contrib * 10_000n) / rev));
}

function formatSignedMarginBps(marginBps: number | null, locale: SupportedLocale): string {
  if (marginBps === null) return '—';
  if (marginBps < 0) return `-${formatBpsPercent(-marginBps, locale)}`;
  return formatBpsPercent(marginBps, locale);
}

const WEEKDAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;

interface SingleLegFlightRow {
  readonly rowKey: string;
  readonly flightLine: FlightLineView;
  readonly legIndex: number;
  readonly flightNumber: string;
  readonly serviceId: string;
  readonly originId: string;
  readonly destinationId: string;
  readonly originIata: string;
  readonly destinationIata: string;
  readonly originCity: string;
  readonly destinationCity: string;
  readonly depTimeLabel: string;
  readonly arrTimeLabel: string;
  readonly blockMinutes: number;
  readonly extraFlightMinutes: number;
  readonly aircraftModelLabel: string;
  readonly aircraftTypeId: string;
  readonly baseId: string;
  readonly baseIata: string;
  readonly fareCents: number;
  readonly cabinFaresCents?: CabinFaresCentsString | undefined;
  readonly runIndex: number | null;
  readonly repeatsPerDay: number;
  readonly maxBoardedPassengers: number | null;
  readonly activeWeekdays: readonly number[];
  readonly ownerByWeekday: Readonly<Record<number, CycleTailOwner | null>>;
  readonly assignedCount: number;
  readonly unassignedCount: number;
  readonly isQueuedOnly: boolean;
  readonly weeklySeatCapacity: number;
  readonly scheduledWeeklySeatsByCabin?: CabinClass4Counts | undefined;
  readonly lastWeekTraffic: PublicServiceWeeklyTraffic | null;
  readonly ownLastWeekFinancials: RoutePairOwnFinancials | null;
  readonly lastWeekOfferedSeats: string | null;
  readonly lastWeekBoardedPassengers: string | null;
  readonly loadFactorBps: number | null;
  readonly odMarketShareBps: number | null;
  readonly capacityShareBps: number | null;
  readonly lastWeekRevenueCents: string | null;
  readonly lastWeekOperatingCostCents: string | null;
  readonly lastWeekContributionCents: string | null;
  readonly lastWeekProfitMarginBps: number | null;
}

export function RoutesPortfolioScreen({
  world,
  locale,
  onOpenQueuedPlans,
}: RoutesPortfolioScreenProps) {
  const { t } = useTranslation('common');
  const openFlightLineEditor = useAppStore((s) => s.openFlightLineEditor);
  const timeFormat = useAppStore((s) => s.timeFormat);
  const isRealtime = resolveWorldClockMode(world.settings) === 'realtime';
  const isV1Positioning = resolveCarrierPositioningMode(world.settings) === 'v1';
  const positioningByAirlineId = useMemo(
    () => buildPublicAirlinePositioningMap(world),
    [world],
  );
  const liveTailStateById = useRealtimeStore((s) =>
    isRealtime && s.worldId === world.worldId ? s.tailStateById : null,
  );
  const liveOwnInFlightByTailId = useRealtimeStore((s) =>
    isRealtime && s.worldId === world.worldId ? s.ownInFlightByTailId : null,
  );

  const [routeScope, setRouteScope] = useState<RoutePortfolioScope>('own');
  const [allRelFilter, setAllRelFilter] = useState<AllRoutesRelationshipFilter>('all');
  const [allSortBy, setAllSortBy] = useState<AllRoutesSortKey>('capacity');
  const [search, setSearch] = useState('');
  const [flightLineFilter, setFlightLineFilter] = useState<string>('ALL');
  const [baseFilter, setBaseFilter] = useState<string>('ALL');
  const [modelFilter, setModelFilter] = useState<string>('ALL');
  const [coverageFilter, setCoverageFilter] = useState<CycleCoverageFilter>('all');
  const [groupByFlightLine, setGroupByFlightLine] = useState<boolean>(false);
  const [sortBy, setSortBy] = useState<PortfolioSortKey>('flightLine');
  const [expandedMyRouteIds, setExpandedMyRouteIds] = useState<Record<string, boolean>>({});
  const [expandedAllRouteIds, setExpandedAllRouteIds] = useState<Record<string, boolean>>({});

  const toggleMyRouteExpand = (serviceId: string) => {
    setExpandedMyRouteIds((prev) => ({ ...prev, [serviceId]: !prev[serviceId] }));
  };

  const toggleAllRouteExpand = (serviceId: string) => {
    setExpandedAllRouteIds((prev) => ({ ...prev, [serviceId]: !prev[serviceId] }));
  };

  const airportsQuery = useAirportsQuery(world.worldId, world.stateVersion);
  const fleetQuery = useFleetQuery(world.worldId, world.stateVersion);
  const routesQuery = useRoutesQuery(world.worldId, world.stateVersion, 'own');
  const allRoutesQuery = useRoutesQuery(
    world.worldId,
    world.stateVersion,
    'all',
    routeScope === 'all',
  );
  const planProjectionQuery = usePlanProjectionQuery(
    isRealtime ? null : world.worldId,
    world.stateVersion,
    world.planQueueRevision ?? 0,
  );
  const financeQuery = useWorldFinanceQuery(isRealtime ? world.worldId : null);
  const reportsQuery = useReportsQuery(isRealtime ? null : world.worldId, world.stateVersion);

  const airportById = useMemo(() => {
    const map = new Map<string, PublicAirportView>();
    for (const ap of airportsQuery.data?.airports ?? []) map.set(ap.id, ap);
    return map;
  }, [airportsQuery.data?.airports]);

  const aircraftTypeById = useMemo(() => {
    const map = new Map<string, AircraftTypeFixture>();
    for (const at of fleetQuery.data?.aircraftTypes ?? []) map.set(at.id, at);
    return map;
  }, [fleetQuery.data?.aircraftTypes]);

  const pendingPlans = useMemo(
    () => planProjectionQuery.data?.pendingPlans ?? [],
    [planProjectionQuery.data?.pendingPlans],
  );
  const plannedFleet = useMemo(
    () => planProjectionQuery.data?.plannedFleet ?? [],
    [planProjectionQuery.data?.plannedFleet],
  );

  const effectiveServicesBundle = useMemo(
    () =>
      resolveEffectiveOwnServicesFromPlans({
        committedServices: routesQuery.data?.services ?? [],
        committedThroughServices: routesQuery.data?.throughServices ?? [],
        pendingPlans,
        airlineId: world.playerAirlineId,
      }),
    [
      pendingPlans,
      routesQuery.data?.services,
      routesQuery.data?.throughServices,
      world.playerAirlineId,
    ],
  );

  const effectiveTails = useMemo(
    () =>
      buildEffectiveTailSnapshots({
        fleet: fleetQuery.data?.fleet ?? [],
        plannedFleet,
        aircraftTypesById: aircraftTypeById,
        pendingRotationsByAircraftId: extractPendingRotationsByAircraftId(pendingPlans),
        pendingBaseByAircraftId: extractPendingBaseByAircraftId(pendingPlans),
        ...(liveTailStateById ? { liveTailStateById } : {}),
        ...(liveOwnInFlightByTailId ? { liveOwnInFlightByTailId } : {}),
      }),
    [
      aircraftTypeById,
      fleetQuery.data?.fleet,
      liveOwnInFlightByTailId,
      liveTailStateById,
      pendingPlans,
      plannedFleet,
    ],
  );

  const persistedFlightLines = useMemo(() => {
    if (planProjectionQuery.data?.plannedFlightLines) {
      return planProjectionQuery.data.plannedFlightLines;
    }
    return resolveEffectiveOwnFlightLinesFromPlans({
      committedFlightLines: routesQuery.data?.flightLines ?? [],
      pendingPlans,
      airlineId: world.playerAirlineId,
    });
  }, [
    pendingPlans,
    planProjectionQuery.data?.plannedFlightLines,
    routesQuery.data?.flightLines,
    world.playerAirlineId,
  ]);

  const committedFlIdSet = useMemo(
    () => new Set<string>((routesQuery.data?.flightLines ?? []).map((fl) => String(fl.id))),
    [routesQuery.data?.flightLines],
  );

  const allFlightLines = useMemo(
    () =>
      synthesizeLegacyFlightLines({
        persistedFlightLines,
        tails: effectiveTails,
        ownServices: effectiveServicesBundle.services,
        airportById,
        airlineId: world.playerAirlineId,
        airlineName: world.player.name,
      }),
    [
      airportById,
      effectiveServicesBundle.services,
      effectiveTails,
      persistedFlightLines,
      world.player.name,
      world.playerAirlineId,
    ],
  );

  const ownershipByFlId = useMemo(
    () =>
      resolveFlightLineCycleAssignments({
        flightLines: allFlightLines,
        tails: effectiveTails,
        airportById,
      }),
    [airportById, allFlightLines, effectiveTails],
  );

  const latestTrafficSummary = useMemo(
    () => getLatestOwnServiceTraffic(reportsQuery.data?.weeklyReports ?? []),
    [reportsQuery.data?.weeklyReports],
  );
  const latestTrafficByServiceId = useMemo(() => {
    const map = new Map<string, OwnServiceWeeklyTraffic>();
    const items = isRealtime
      ? (financeQuery.data?.rolling7dServiceTraffic ?? [])
      : latestTrafficSummary.items;
    for (const entry of items) {
      map.set(entry.serviceId, entry);
    }
    return map;
  }, [financeQuery.data?.rolling7dServiceTraffic, isRealtime, latestTrafficSummary.items]);

  const committedOwnServiceById = useMemo(() => {
    const map = new Map<string, RouteServiceView>();
    for (const svc of routesQuery.data?.services ?? []) {
      map.set(String(svc.id), svc);
    }
    return map;
  }, [routesQuery.data?.services]);

  const effectiveOwnServiceById = useMemo(() => {
    const map = new Map<string, (typeof effectiveServicesBundle.services)[number]>();
    for (const svc of effectiveServicesBundle.services) {
      map.set(String(svc.id), svc);
    }
    return map;
  }, [effectiveServicesBundle]);

  // Expand every Flight Line into its individual single-leg flights
  const allLegRows = useMemo<readonly SingleLegFlightRow[]>(() => {
    const rows: SingleLegFlightRow[] = [];
    for (const fl of allFlightLines) {
      const acType = aircraftTypeById.get(fl.aircraftTypeId) ?? null;
      const timings = computeFlightLineTimings({
        stopAirportIds: fl.stopAirportIds,
        aircraftType: acType,
        airportById,
        timeReference: fl.timeReference,
        departureMinute: fl.departureMinute,
        legDwellMinutes: fl.legDwellMinutes,
        legExtraFlightMinutes: fl.legExtraFlightMinutes,
        legFlightNumbers: fl.legFlightNumbers,
        legServiceIds: fl.legServiceIds,
        existingServices: effectiveServicesBundle.services,
        repeatsPerDay: fl.repeatsPerDay,
      });
      const ownership = ownershipByFlId.get(fl.id);
      const ownerByWeekday = ownership?.ownerByWeekday ?? {};
      const assignedCount = ownership?.assignedCount ?? 0;
      const unassignedCount = Math.max(0, fl.activeWeekdays.length - assignedCount);
      const baseAp = airportById.get(fl.baseId);
      const isQueuedOnly = !committedFlIdSet.has(String(fl.id));
      const repeatsPerDay = Math.max(1, fl.repeatsPerDay ?? 1);
      const expandedRuns = isFlightLineExpandedRuns(fl);
      const rowFreqMultiplier = expandedRuns ? 1 : repeatsPerDay;

      const tailByKey = new Map(effectiveTails.map((tail) => [tail.tailKey, tail] as const));

      for (const leg of timings.legs) {
        const origAp = airportById.get(leg.originId);
        const destAp = airportById.get(leg.destinationId);
        const svcMeta = committedOwnServiceById.get(String(leg.serviceId));
        const effSvc = effectiveOwnServiceById.get(String(leg.serviceId));
        const traffic = latestTrafficByServiceId.get(String(leg.serviceId));
        const svcTraffic = svcMeta?.lastWeekTraffic ?? traffic ?? null;
        const ownFin: RoutePairOwnFinancials | null =
          svcMeta?.ownLastWeekFinancials ??
          (traffic
            ? {
                legRevenueCents: traffic.legRevenueCents,
                ...(traffic.ticketRevenueCents !== undefined
                  ? { ticketRevenueCents: traffic.ticketRevenueCents }
                  : {}),
                ...(traffic.ancillaryRevenueCents !== undefined
                  ? { ancillaryRevenueCents: traffic.ancillaryRevenueCents }
                  : {}),
                legOperatingCostCents: traffic.legOperatingCostCents,
                legContributionCents: traffic.legContributionCents,
                ...(traffic.ownRevenueCentsByCabin !== undefined
                  ? { ownRevenueCentsByCabin: traffic.ownRevenueCentsByCabin }
                  : {}),
              }
            : null);
        const perFlightSeats =
          leg.maxBoardedPassengers !== null && acType
            ? Math.min(leg.maxBoardedPassengers, acType.economySeats)
            : (acType?.economySeats ?? 0);
        const projectedSeats = assignedCount * rowFreqMultiplier * perFlightSeats;
        const weeklySeatCapacity =
          svcMeta?.weeklySeatCapacity !== undefined && svcMeta.weeklySeatCapacity > 0
            ? svcMeta.weeklySeatCapacity
            : projectedSeats;
        let scheduledWeeklySeatsByCabin: CabinClass4Counts | undefined =
          svcMeta?.scheduledWeeklySeatsByCabin ?? effSvc?.scheduledWeeklySeatsByCabin;
        if (!scheduledWeeklySeatsByCabin && acType && assignedCount > 0) {
          const acc: Record<CabinClass4, number> = {
            economy: 0,
            premiumEconomy: 0,
            business: 0,
            first: 0,
          };
          for (const day of fl.activeWeekdays) {
            const owner = ownerByWeekday[day];
            if (!owner) continue;
            const ownerTail = tailByKey.get(owner.tailKey);
            const effCfg = hasRealAircraftPhysics(acType)
              ? resolveAircraftCabinConfig(acType, ownerTail?.cabinConfig)
              : ownerTail?.cabinConfig;
            const effCap = resolveEffectiveLegSeatCapacity(
              acType,
              effCfg,
              leg.maxBoardedPassengers,
            );
            const caps = resolveEffectiveCabinClass4Capacities(acType, effCfg, effCap);
            for (const cls of CABIN_CLASS4_ORDER) {
              acc[cls] += caps[cls] * rowFreqMultiplier;
            }
          }
          scheduledWeeklySeatsByCabin = acc;
        }
        const revCents = ownFin?.legRevenueCents ?? null;
        const costCents = ownFin?.legOperatingCostCents ?? null;
        const contribCents = ownFin?.legContributionCents ?? null;
        const profitMarginBps =
          revCents !== null && contribCents !== null
            ? computeProfitMarginBps(revCents, contribCents)
            : null;
        rows.push({
          rowKey: `${String(fl.id)}:${String(leg.legIndex)}:${String(leg.serviceId)}`,
          flightLine: fl,
          legIndex: leg.legIndex,
          flightNumber: leg.flightNumber,
          serviceId: String(leg.serviceId),
          originId: leg.originId,
          destinationId: leg.destinationId,
          originIata: leg.originIata,
          destinationIata: leg.destinationIata,
          originCity: origAp?.city ?? leg.originIata,
          destinationCity: destAp?.city ?? leg.destinationIata,
          depTimeLabel: `${formatClockTimeOfDay(leg.depDisplayMinuteOfDay, timeFormat)}${formatDayOffsetBadge(leg.depDayOffset)}`,
          arrTimeLabel: `${formatClockTimeOfDay(leg.arrDisplayMinuteOfDay, timeFormat)}${formatDayOffsetBadge(leg.arrDayOffset)}`,
          blockMinutes: leg.blockMinutes,
          extraFlightMinutes: leg.extraFlightMinutes,
          aircraftModelLabel: acType ? acType.name : fl.aircraftTypeId,
          aircraftTypeId: fl.aircraftTypeId,
          baseId: fl.baseId,
          baseIata: baseAp?.iataCode ?? String(fl.baseId),
          fareCents: leg.fareCents,
          cabinFaresCents: effSvc?.cabinFaresCents ?? svcMeta?.cabinFaresCents,
          runIndex: expandedRuns ? leg.runIndex : null,
          repeatsPerDay: expandedRuns ? 1 : repeatsPerDay,
          maxBoardedPassengers: leg.maxBoardedPassengers,
          activeWeekdays: fl.activeWeekdays,
          ownerByWeekday,
          assignedCount,
          unassignedCount,
          isQueuedOnly,
          weeklySeatCapacity,
          ...(scheduledWeeklySeatsByCabin !== undefined ? { scheduledWeeklySeatsByCabin } : {}),
          lastWeekTraffic: svcTraffic,
          ownLastWeekFinancials: ownFin,
          lastWeekOfferedSeats: svcTraffic?.offeredSeats ?? null,
          lastWeekBoardedPassengers: svcTraffic?.boardedPassengers ?? null,
          loadFactorBps: svcTraffic?.loadFactorBps ?? null,
          odMarketShareBps: svcMeta?.odMarketShareBps ?? null,
          capacityShareBps: svcMeta?.capacityShareBps ?? null,
          lastWeekRevenueCents: revCents,
          lastWeekOperatingCostCents: costCents,
          lastWeekContributionCents: contribCents,
          lastWeekProfitMarginBps: profitMarginBps,
        });
      }
    }
    return rows;
  }, [
    aircraftTypeById,
    airportById,
    allFlightLines,
    committedFlIdSet,
    timeFormat,
    committedOwnServiceById,
    effectiveOwnServiceById,
    effectiveServicesBundle.services,
    effectiveTails,
    latestTrafficByServiceId,
    ownershipByFlId,
  ]);

  const filteredAllWorldServices = useMemo(() => {
    const list = allRoutesQuery.data?.services ?? [];
    const q = search.trim().toLowerCase();
    const filtered = list.filter((svc) => {
      const rel = svc.relationship ?? (svc.airlineId === world.playerAirlineId ? 'own' : 'rival');
      if (allRelFilter !== 'all' && rel !== allRelFilter) return false;
      if (q) {
        const orig = airportById.get(svc.originId);
        const dest = airportById.get(svc.destinationId);
        const hay =
          `${svc.airlineName ?? svc.airlineId} ${svc.id} ${orig?.iataCode ?? svc.originId} ${dest?.iataCode ?? svc.destinationId} ${orig?.city ?? ''} ${dest?.city ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    return [...filtered].sort((a, b) => {
      if (allSortBy === 'capacity') {
        return (b.weeklySeatCapacity ?? 0) - (a.weeklySeatCapacity ?? 0);
      }
      if (allSortBy === 'loadFactor') {
        return (b.lastWeekTraffic?.loadFactorBps ?? -1) - (a.lastWeekTraffic?.loadFactorBps ?? -1);
      }
      if (allSortBy === 'fare') {
        const fa = parseDecimalBigInt(a.fareCents);
        const fb = parseDecimalBigInt(b.fareCents);
        if (fa !== fb) return fb > fa ? 1 : -1;
      }
      const airCmp = compareCodepoint(a.airlineName ?? a.airlineId, b.airlineName ?? b.airlineId);
      if (airCmp !== 0) return airCmp;
      return compareCodepoint(a.id, b.id);
    });
  }, [
    airportById,
    allRelFilter,
    allRoutesQuery.data?.services,
    allSortBy,
    search,
    world.playerAirlineId,
  ]);

  const distinctBases = useMemo(() => {
    const ids = [...new Set(allFlightLines.map((fl) => fl.baseId))].sort(compareCodepoint);
    return ids.map((id) => ({ id, iata: airportById.get(id)?.iataCode ?? String(id) }));
  }, [airportById, allFlightLines]);

  const distinctModels = useMemo(() => {
    const ids = [...new Set(allFlightLines.map((fl) => fl.aircraftTypeId))].sort(compareCodepoint);
    return ids.map((id) => {
      const at = aircraftTypeById.get(id);
      return { id, label: at ? at.name : id };
    });
  }, [aircraftTypeById, allFlightLines]);

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = allLegRows.filter((row) => {
      if (flightLineFilter !== 'ALL' && row.flightLine.id !== flightLineFilter) return false;
      if (baseFilter !== 'ALL' && row.baseId !== baseFilter) return false;
      if (modelFilter !== 'ALL' && row.aircraftTypeId !== modelFilter) return false;
      if (coverageFilter === 'assigned' && row.assignedCount === 0) return false;
      if (coverageFilter === 'unassigned' && row.unassignedCount === 0) return false;
      if (q) {
        const hay =
          `${row.flightNumber} ${row.serviceId} ${row.flightLine.id} ${row.flightLine.flightNumberPrefix} ${row.originIata} ${row.destinationIata} ${row.originCity} ${row.destinationCity} ${row.aircraftModelLabel}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    return [...list].sort((a, b) => {
      if (sortBy === 'fare') return b.fareCents - a.fareCents;
      if (sortBy === 'loadFactor') return (b.loadFactorBps ?? -1) - (a.loadFactorBps ?? -1);
      if (sortBy === 'contribution') {
        const ca = a.lastWeekContributionCents ? parseDecimalBigInt(a.lastWeekContributionCents) : -999_999_999_999n;
        const cb = b.lastWeekContributionCents ? parseDecimalBigInt(b.lastWeekContributionCents) : -999_999_999_999n;
        if (ca !== cb) return cb > ca ? 1 : -1;
      }
      const flCmp = compareCodepoint(a.flightLine.id, b.flightLine.id);
      if (flCmp !== 0) return flCmp;
      return a.legIndex - b.legIndex;
    });
  }, [allLegRows, baseFilter, coverageFilter, flightLineFilter, modelFilter, search, sortBy]);

  const groupedRows = useMemo(() => {
    if (!groupByFlightLine) return null;
    const groups = new Map<string, { readonly fl: FlightLineView; readonly rows: SingleLegFlightRow[] }>();
    for (const row of filteredRows) {
      const existing = groups.get(row.flightLine.id);
      if (existing) {
        existing.rows.push(row);
      } else {
        groups.set(row.flightLine.id, { fl: row.flightLine, rows: [row] });
      }
    }
    return [...groups.values()];
  }, [filteredRows, groupByFlightLine]);

  const activeThroughServices = useMemo(
    () =>
      effectiveServicesBundle.throughServices.filter((ts) => ts.lifecycle !== 'discontinued'),
    [effectiveServicesBundle.throughServices],
  );

  // Read-only auto-summed through-service status rows across all 3+ stop Flight Lines
  const throughSummaryRows = useMemo(() => {
    const activeById = new Map<string, (typeof activeThroughServices)[number]>();
    for (const ts of activeThroughServices) {
      activeById.set(ts.id, ts);
    }
    const seenIds = new Set<string>();
    const rows: {
      readonly id: string;
      readonly flightLineId: FlightLineView['id'] | null;
      readonly originIata: string;
      readonly destinationIata: string;
      readonly viaIatas: readonly string[];
      readonly legCount: number;
      readonly fareCents: bigint;
      readonly cabinFaresCents?: CabinFaresCentsString | CabinFaresCents | undefined;
      readonly status: 'active' | 'pending_plane' | 'dwell_over_180m' | 'detour_exceeded';
    }[] = [];

    for (const fl of allFlightLines) {
      if (fl.stopAirportIds.length < 3) continue;
      const acType = aircraftTypeById.get(fl.aircraftTypeId) ?? null;
      const timings = computeFlightLineTimings({
        stopAirportIds: fl.stopAirportIds,
        aircraftType: acType,
        airportById,
        timeReference: fl.timeReference,
        departureMinute: fl.departureMinute,
        legDwellMinutes: fl.legDwellMinutes,
        legExtraFlightMinutes: fl.legExtraFlightMinutes,
        legFlightNumbers: fl.legFlightNumbers,
        legServiceIds: fl.legServiceIds,
        existingServices: effectiveServicesBundle.services,
        repeatsPerDay: fl.repeatsPerDay,
      });
      const offers = deriveApexSafeThroughCandidates({
        flightLineId: fl.id,
        stopAirportIds: fl.stopAirportIds,
        legs: timings.legs,
        existingThroughServices: effectiveServicesBundle.throughServices,
        airportById,
      });
      const assignedCount = ownershipByFlId.get(fl.id)?.assignedCount ?? 0;

      for (const offer of offers) {
        const activeTs = activeById.get(offer.throughServiceId);
        seenIds.add(offer.throughServiceId);
        const status: 'active' | 'pending_plane' | 'dwell_over_180m' | 'detour_exceeded' =
          activeTs && offer.detourValid && offer.dwellValid
            ? 'active'
            : !offer.detourValid
              ? 'detour_exceeded'
              : !offer.dwellValid
                ? 'dwell_over_180m'
                : assignedCount > 0
                  ? 'active'
                  : 'pending_plane';
        rows.push({
          id: offer.throughServiceId,
          flightLineId: fl.id,
          originIata: offer.originIata,
          destinationIata: offer.destinationIata,
          viaIatas: offer.viaIatas,
          legCount: offer.serviceIds.length,
          fareCents: activeTs ? parseDecimalBigInt(activeTs.fareCents) : BigInt(offer.fareCents),
          cabinFaresCents: activeTs?.cabinFaresCents ?? offer.cabinFaresCents,
          status,
        });
      }
    }

    // Also include any legacy active through-services not matched to a Flight Line
    for (const ts of activeThroughServices) {
      if (seenIds.has(ts.id)) continue;
      const firstSvc = effectiveServicesBundle.services.find((s) => s.id === ts.legServiceIds[0]);
      const lastSvc = effectiveServicesBundle.services.find(
        (s) => s.id === ts.legServiceIds[ts.legServiceIds.length - 1],
      );
      rows.push({
        id: ts.id,
        flightLineId: null,
        originIata: firstSvc
          ? (airportById.get(firstSvc.originId)?.iataCode ?? String(firstSvc.originId))
          : '—',
        destinationIata: lastSvc
          ? (airportById.get(lastSvc.destinationId)?.iataCode ?? String(lastSvc.destinationId))
          : '—',
        viaIatas: [],
        legCount: ts.legServiceIds.length,
        fareCents: parseDecimalBigInt(ts.fareCents),
        cabinFaresCents: ts.cabinFaresCents,
        status: 'active',
      });
    }

    return rows;
  }, [
    activeThroughServices,
    aircraftTypeById,
    airportById,
    allFlightLines,
    effectiveServicesBundle.services,
    effectiveServicesBundle.throughServices,
    ownershipByFlId,
  ]);

  // KPI summary
  const totalCycles = allFlightLines.reduce((acc, fl) => acc + fl.activeWeekdays.length, 0);
  const assignedCycles = allFlightLines.reduce(
    (acc, fl) => acc + (ownershipByFlId.get(fl.id)?.assignedCount ?? 0),
    0,
  );
  const unassignedCycles = Math.max(0, totalCycles - assignedCycles);

  const renderLegRow = (row: SingleLegFlightRow) => {
    const chainLabel = row.flightLine.stopAirportIds
      .map((id) => airportById.get(id)?.iataCode ?? String(id))
      .join('↔');
    const isExpanded = Boolean(expandedMyRouteIds[row.serviceId]);
    const activeRowCabins = deriveActiveCabinsFromScheduledSeats(row.scheduledWeeklySeatsByCabin);

    return (
      <Fragment key={row.rowKey}>
        <tr
          data-testid={`routes-leg-row-${row.serviceId}`}
          aria-expanded={isExpanded}
          onClick={(e) => {
            if ((e.target as HTMLElement | null)?.closest('button, a, input, select, textarea')) {
              return;
            }
            toggleMyRouteExpand(row.serviceId);
          }}
          className={`cursor-pointer border-b border-[var(--border-subtle)]/60 hover:bg-[var(--bg-surface-hover)]/45 ${
            isExpanded ? 'bg-[var(--bg-surface-hover)]/25' : ''
          }`}
        >
          {/* Flight Number & Parent Flight Line */}
          <td className="px-3 py-2.5 align-top">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                data-testid={`flight-cabin-toggle-${row.serviceId}`}
                aria-expanded={isExpanded}
                aria-label={t('cabinBreakdown.toggleRowAria', { flight: row.flightNumber })}
                onClick={(e) => {
                  e.stopPropagation();
                  toggleMyRouteExpand(row.serviceId);
                }}
                className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-[10px] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]"
              >
                {isExpanded ? '▾' : '▸'}
              </button>
              <span className="font-mono text-xs font-bold text-[var(--text-primary)]">
                {row.flightNumber}
              </span>
              {row.runIndex !== null && (
                <span
                  data-testid={`routes-run-badge-${row.serviceId}`}
                  className="rounded border border-[var(--accent)]/45 bg-[var(--accent-soft)] px-1 py-0.5 font-mono text-[9px] font-semibold text-[var(--text-primary)]"
                >
                  {t('flightLine.waveRunBadge', { n: row.runIndex + 1 })}
                </span>
              )}
              {row.repeatsPerDay > 1 && (
                <span
                  data-testid={`routes-repeats-badge-${row.serviceId}`}
                  className="rounded border border-[var(--accent)]/50 bg-[var(--accent-soft)] px-1 py-0.5 font-mono text-[9px] font-semibold text-[var(--text-primary)]"
                >
                  {t('flightLine.repeatsBadgeShort', { count: row.repeatsPerDay })}
                </span>
              )}
              {row.isQueuedOnly && (
                <StatusBadge tone="info" label={t('routes.status.queued')} />
              )}
            </div>
            <div className="mt-0.5 pl-5 text-[10px] text-[var(--text-muted)]">
              {row.flightLine.id} · {chainLabel}
            </div>
          </td>

          {/* Origin -> Dest */}
          <td className="px-3 py-2.5 align-top">
            <div className="text-xs font-semibold text-[var(--text-primary)]">
              {row.originIata} → {row.destinationIata}
            </div>
            <div className="text-[10px] text-[var(--text-secondary)]">
              {row.originCity} → {row.destinationCity}
            </div>
          </td>

          {/* Local Dep -> Arr (+d) */}
          <td className="px-3 py-2.5 align-top font-mono text-xs text-[var(--text-primary)]">
            <div>
              {row.depTimeLabel} → {row.arrTimeLabel}
            </div>
            <div className="text-[10px] text-[var(--text-muted)]">
              {formatDurationMinutes(row.blockMinutes)}
              {row.extraFlightMinutes > 0 ? ` (+${String(row.extraFlightMinutes)}m)` : ''} ·{' '}
              {row.flightLine.timeReference === 'utc' ? 'UTC' : row.baseIata}
            </div>
          </td>

          {/* Aircraft Model */}
          <td className="px-3 py-2.5 align-top text-xs text-[var(--text-secondary)]">
            <div className="max-w-[140px] truncate font-medium text-[var(--text-primary)]">
              {row.aircraftModelLabel}
            </div>
            <div className="text-[10px] text-[var(--text-muted)]">
              {t('flightLine.baseBadge', { base: row.baseIata })}
            </div>
          </td>

          {/* Fare & Pax Cap */}
          <td className="px-3 py-2.5 align-top font-mono text-xs text-[var(--text-primary)]">
            {(() => {
              const fareDisplay = formatCompactCabinFaresDisplay(
                row.fareCents,
                row.cabinFaresCents,
                locale,
                activeRowCabins,
              );
              const fareTooltip = fareDisplay.isMultiClass
                ? fareDisplay.entries
                    .map((e) => `${t(`cabin.commercialClasses.${e.cabin}`)}: ${e.formatted}`)
                    .join(' · ')
                : undefined;
              return (
                <div
                  data-testid={`route-fare-${row.serviceId}`}
                  title={fareTooltip}
                  className={
                    fareDisplay.isMultiClass
                      ? 'flex flex-col gap-0.5 cursor-help'
                      : undefined
                  }
                >
                  {fareDisplay.isMultiClass ? (
                    fareDisplay.entries.map((entry) => (
                      <div
                        key={entry.cabin}
                        data-testid={`route-fare-${row.serviceId}-${entry.cabin}`}
                        className="flex items-center gap-1.5 text-[11px] leading-tight whitespace-nowrap"
                      >
                        <span className="inline-block min-w-[2.2rem] font-sans text-[9px] font-semibold text-[var(--text-secondary)]">
                          {t(`cabin.shortLabels.${entry.cabin}`)}
                        </span>
                        <span>{entry.formatted}</span>
                      </div>
                    ))
                  ) : (
                    <span>{fareDisplay.compactText}</span>
                  )}
                </div>
              );
            })()}
            {row.maxBoardedPassengers !== null && (
              <div className="text-[10px] text-[#FDE68A]">
                {t('flightLine.capShort', { pax: row.maxBoardedPassengers })}
              </div>
            )}
          </td>

          {/* Mon..Sun 7-Cycle Tail-Assignment Strip */}
          <td className="px-3 py-2.5 align-top">
            <div
              data-testid={`routes-cycle-strip-${row.serviceId}`}
              className="flex flex-wrap items-center gap-1"
            >
              {WEEKDAY_KEYS.map((dayKey, dayIdx) => {
                const isActive = row.activeWeekdays.includes(dayIdx);
                if (!isActive) {
                  return (
                    <span
                      key={dayKey}
                      title={`${t(`schedule.weekdays.${dayKey}`)}: —`}
                      className="inline-flex h-6 w-7 items-center justify-center rounded border border-[var(--border-subtle)]/35 bg-[var(--bg-canvas)]/30 text-[10px] text-[var(--text-muted)] opacity-45"
                    >
                      —
                    </span>
                  );
                }
                const owner = row.ownerByWeekday[dayIdx] ?? null;
                if (owner) {
                  return (
                    <span
                      key={dayKey}
                      data-testid={`routes-cycle-pill-${row.serviceId}-${dayKey}`}
                      title={`${t(`schedule.weekdays.${dayKey}`)}: ${owner.label}`}
                      className={`inline-flex h-6 min-w-[2.1rem] flex-col items-center justify-center rounded border px-1 text-[9px] font-semibold leading-tight ${
                        owner.kind === 'planned'
                          ? 'border-dashed border-[#38BDF8] bg-[#0EA5E9]/20 text-[#BAE6FD]'
                          : 'border-[#3B82F6]/70 bg-[#3B82F6]/20 text-[#BFDBFE]'
                      }`}
                    >
                      <span>{t(`schedule.weekdays.${dayKey}`)}</span>
                      <span className="max-w-[3.2rem] truncate text-[8px] opacity-85">
                        {owner.label.replace(/^AC_/, '')}
                      </span>
                    </span>
                  );
                }
                return (
                  <span
                    key={dayKey}
                    data-testid={`routes-cycle-pill-${row.serviceId}-${dayKey}`}
                    title={`${t(`schedule.weekdays.${dayKey}`)}: ${t('flightLine.noPlaneShort')}`}
                    className="inline-flex h-6 w-7 flex-col items-center justify-center rounded border border-dashed border-[#F59E0B]/70 bg-[#F59E0B]/10 text-[9px] font-semibold leading-tight text-[#FDE68A]"
                  >
                    <span>{t(`schedule.weekdays.${dayKey}`)}</span>
                    <span className="text-[8px]">○</span>
                  </span>
                );
              })}
            </div>
          </td>

          {/* Capacity, Passenger Load & Market Share */}
          <td
            data-testid={`route-capacity-load-${row.serviceId}`}
            className="px-3 py-2.5 align-top text-right font-mono text-xs tabular-nums"
          >
            <div className="text-[var(--text-primary)]">
              {formatIntegerCount(row.weeklySeatCapacity, locale)}{' '}
              <span className="text-[10px] text-[var(--text-muted)]">
                {t('pairModal.seatsPerWeekShort')}
              </span>
            </div>
            <div className="text-[10px] text-[var(--text-secondary)]">
              {row.lastWeekBoardedPassengers !== null && row.loadFactorBps !== null
                ? `${formatIntegerCount(row.lastWeekBoardedPassengers, locale)} · ${formatBpsPercent(row.loadFactorBps, locale)}`
                : row.loadFactorBps !== null
                  ? formatBpsPercent(row.loadFactorBps, locale)
                  : '—'}
            </div>
            <div className="text-[10px] text-[var(--text-muted)]">
              {t('routes.shareShort')}:{' '}
              {row.odMarketShareBps !== null
                ? formatBpsPercent(row.odMarketShareBps, locale)
                : row.capacityShareBps !== null
                  ? formatBpsPercent(row.capacityShareBps, locale)
                  : '—'}
            </div>
          </td>

          {/* Own Financials: Income, Cost, Profit, Margin % */}
          <td
            data-testid={`route-financials-${row.serviceId}`}
            className="px-3 py-2.5 align-top text-right font-mono text-xs tabular-nums"
          >
            {row.lastWeekRevenueCents !== null &&
            row.lastWeekOperatingCostCents !== null &&
            row.lastWeekContributionCents !== null ? (
              <>
                <div className="text-[10px] text-[var(--text-secondary)]">
                  {t('pairModal.incomeShort')}{' '}
                  <span className="text-[var(--text-primary)]">
                    {formatDecimalCentsString(row.lastWeekRevenueCents, locale)}
                  </span>{' '}
                  · {t('pairModal.costShort')}{' '}
                  {formatDecimalCentsString(row.lastWeekOperatingCostCents, locale)}
                </div>
                <div
                  className={`text-xs font-semibold ${
                    parseDecimalBigInt(row.lastWeekContributionCents) < 0n
                      ? 'text-[#FCA5A5]'
                      : 'text-[#6EE7B7]'
                  }`}
                >
                  {formatDecimalCentsString(row.lastWeekContributionCents, locale)}
                  <span className="ml-1 text-[10px] font-normal text-[var(--text-secondary)]">
                    ({formatSignedMarginBps(row.lastWeekProfitMarginBps, locale)})
                  </span>
                </div>
              </>
            ) : (
              <span className="text-[var(--text-muted)]">—</span>
            )}
          </td>

          {/* Whole-Flight-Line Action (Single unified Edit CTA, click isolated) */}
          <td className="px-3 py-2.5 align-top text-right">
            <div className="flex flex-wrap justify-end gap-1.5">
              <button
                type="button"
                data-testid={`route-edit-fl-${row.serviceId}`}
                onClick={(e) => {
                  e.stopPropagation();
                  openFlightLineEditor({
                    flightLineId: row.flightLine.id,
                    initialStep: 1,
                  });
                }}
                className="rounded-lg border border-[var(--accent)]/60 bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-semibold text-[var(--text-primary)] hover:brightness-110"
              >
                {t('actions.edit')}
              </button>
            </div>
          </td>
        </tr>
        {isExpanded && (
          <tr
            data-testid={`routes-leg-breakdown-row-${row.serviceId}`}
            className="border-b border-[var(--border-subtle)]/60 bg-[var(--bg-surface)]/35"
          >
            <td colSpan={9} className="px-3 py-2.5">
              <FlightCabinBreakdownPanel
                serviceId={row.serviceId}
                isRealtime={isRealtime}
                isOwn
                locale={locale}
                fareCents={row.fareCents}
                cabinFaresCents={row.cabinFaresCents}
                scheduledWeeklySeatsTotal={row.weeklySeatCapacity}
                scheduledWeeklySeatsByCabin={row.scheduledWeeklySeatsByCabin}
                traffic={row.lastWeekTraffic}
                ownFinancials={row.ownLastWeekFinancials}
              />
            </td>
          </tr>
        )}
      </Fragment>
    );
  };

  return (
    <div data-testid="routes-portfolio-screen" className="mx-auto max-w-7xl space-y-4">
      {/* Header & KPI Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-bold text-[var(--text-primary)]">{t('routes.title')}</h2>
          <p className="text-xs text-[var(--text-secondary)]">
            {t('flightLine.routesSubtitle', {
              lines: allFlightLines.length,
              legs: allLegRows.length,
              assigned: assignedCycles,
              unassigned: unassignedCycles,
            })}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="tablist"
            aria-label={t('routes.scopeSwitchLabel')}
            className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 text-xs"
          >
            <button
              type="button"
              role="tab"
              aria-selected={routeScope === 'own'}
              data-testid="routes-scope-own"
              onClick={() => {
                setRouteScope('own');
              }}
              className={`rounded-md px-3 py-1 font-semibold transition ${
                routeScope === 'own'
                  ? 'bg-[var(--accent)] text-white'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              {t('routes.scopeOwn')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={routeScope === 'all'}
              data-testid="routes-scope-all"
              onClick={() => {
                setRouteScope('all');
              }}
              className={`rounded-md px-3 py-1 font-semibold transition ${
                routeScope === 'all'
                  ? 'bg-[var(--accent)] text-white'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              {t('routes.scopeAll')}
            </button>
          </div>

          {!isRealtime && pendingPlans.length > 0 && onOpenQueuedPlans && (
            <button
              type="button"
              onClick={onOpenQueuedPlans}
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-semibold text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
            >
              {t('queuedPlans.openButton', { count: pendingPlans.length })}
            </button>
          )}
          <button
            type="button"
            data-testid="routes-create-flight-line-btn"
            onClick={() => { openFlightLineEditor({ flightLineId: null, initialStep: 1 }); }}
            className="at-accent-btn rounded-lg px-3.5 py-1.5 text-xs font-semibold transition"
          >
            + {t('flightLine.createFlightLineButton')}
          </button>
        </div>
      </div>

      {routeScope === 'all' ? (
        <>
          <PanelCard>
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="search"
                data-testid="routes-all-search-input"
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                }}
                placeholder={t('routes.allRoutesSearchPlaceholder')}
                className="min-w-[200px] flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
              />
              <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 text-[11px]">
                {(['all', 'own', 'partner', 'rival'] as const).map((rel) => (
                  <button
                    key={rel}
                    type="button"
                    data-testid={`routes-all-rel-${rel}`}
                    onClick={() => {
                      setAllRelFilter(rel);
                    }}
                    className={`rounded-md px-2 py-1 font-medium ${
                      allRelFilter === rel
                        ? 'bg-[var(--accent)] text-white'
                        : 'text-[var(--text-secondary)]'
                    }`}
                  >
                    {t(`routes.relFilter.${rel}`)}
                  </button>
                ))}
              </div>
              <select
                data-testid="routes-all-sort-select"
                value={allSortBy}
                onChange={(e) => {
                  setAllSortBy(e.target.value as AllRoutesSortKey);
                }}
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
              >
                <option value="capacity">{t('routes.sort.capacity')}</option>
                <option value="loadFactor">{t('routes.sort.loadFactor')}</option>
                <option value="fare">{t('routes.sort.fare')}</option>
                <option value="airline">{t('routes.sort.airline')}</option>
              </select>
            </div>
          </PanelCard>

          <PanelCard>
            {allRoutesQuery.isLoading ? (
              <div className="py-10 text-center text-xs text-[var(--text-secondary)]">
                {t('states.loading')}
              </div>
            ) : filteredAllWorldServices.length === 0 ? (
              <div className="py-10 text-center text-xs text-[var(--text-secondary)]">
                {t('flightLine.noMatchingRoutesTitle')}
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table
                  data-testid="routes-all-table"
                  className="w-full min-w-[920px] text-left text-xs"
                >
                  <thead className="border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 text-[11px] text-[var(--text-muted)]">
                    <tr>
                      <th className="px-3 py-2">{t('pairModal.colAirline')}</th>
                      <th className="px-3 py-2">{t('flightLine.colLeg')}</th>
                      <th className="px-3 py-2 text-right">{t('pairModal.metricFlightsPerWeek')}</th>
                      <th className="px-3 py-2 text-right">{t('flightLine.colFare')}</th>
                      <th className="px-3 py-2 text-right">{t('pairModal.metricWeeklyCapacity')}</th>
                      <th className="px-3 py-2 text-right">
                        {isRealtime
                          ? t('realtime.analytics.metricPassengerLoadRolling7d')
                          : t('pairModal.metricPassengerLoad')}
                      </th>
                      <th className="px-3 py-2 text-right">{t('pairModal.metricMarketShare')}</th>
                      <th className="px-3 py-2 text-right">
                        {isRealtime
                          ? t('realtime.analytics.colFinancialsRolling7d')
                          : t('routes.colFinancials')}
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)]/50">
                    {filteredAllWorldServices.map((svc) => {
                      const rel =
                        svc.relationship ??
                        (svc.airlineId === world.playerAirlineId ? 'own' : 'rival');
                      const isOwn = rel === 'own';
                      const orig = airportById.get(svc.originId);
                      const dest = airportById.get(svc.destinationId);
                      const ownFin = isOwn ? (svc.ownLastWeekFinancials ?? null) : null;
                      const marginBps = ownFin
                        ? computeProfitMarginBps(ownFin.legRevenueCents, ownFin.legContributionCents)
                        : null;
                      const isExpanded = Boolean(expandedAllRouteIds[svc.id]);
                      const activeAllCabins = deriveActiveCabinsFromScheduledSeats(
                        svc.scheduledWeeklySeatsByCabin,
                      );
                      return (
                        <Fragment key={svc.id}>
                          <tr
                            data-testid={`routes-all-row-${svc.id}`}
                            data-relationship={rel}
                            aria-expanded={isExpanded}
                            onClick={(e) => {
                              if (
                                (e.target as HTMLElement | null)?.closest(
                                  'button, a, input, select, textarea',
                                )
                              ) {
                                return;
                              }
                              toggleAllRouteExpand(svc.id);
                            }}
                            className={`cursor-pointer hover:bg-[var(--bg-surface-hover)]/45 ${
                              isExpanded ? 'bg-[var(--bg-surface-hover)]/25' : ''
                            }`}
                          >
                            <td className="px-3 py-2 align-top">
                              <div className="flex items-center gap-1.5">
                                <button
                                  type="button"
                                  data-testid={`flight-cabin-toggle-${svc.id}`}
                                  aria-expanded={isExpanded}
                                  aria-label={t('cabinBreakdown.toggleRowAria', { flight: svc.id })}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    toggleAllRouteExpand(svc.id);
                                  }}
                                  className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-[10px] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]"
                                >
                                  {isExpanded ? '▾' : '▸'}
                                </button>
                                <span className="font-semibold text-[var(--text-primary)]">
                                  {svc.airlineName ?? svc.airlineId}
                                </span>
                                <StatusBadge
                                  tone={
                                    rel === 'own' ? 'success' : rel === 'partner' ? 'info' : 'neutral'
                                  }
                                  label={
                                    rel === 'own'
                                      ? t('map.relOwn')
                                      : rel === 'partner'
                                        ? t('map.relPartner')
                                        : t('map.relRival')
                                  }
                                />
                              </div>
                              <div className="pl-5 font-mono text-[10px] text-[var(--text-muted)]">
                                {svc.id}
                              </div>
                              {(() => {
                                const svcPos = isV1Positioning
                                  ? positioningByAirlineId.get(svc.airlineId)
                                  : undefined;
                                return svcPos ? (
                                  <div className="mt-1 pl-5">
                                    <PublicCarrierPositioningPills
                                      positioning={svcPos}
                                      locale={locale}
                                      compact
                                      testId={`routes-all-positioning-${svc.id}`}
                                    />
                                  </div>
                                ) : null;
                              })()}
                            </td>
                            <td className="px-3 py-2 align-top">
                              <div className="font-mono font-semibold text-[var(--text-primary)]">
                                {orig?.iataCode ?? svc.originId} → {dest?.iataCode ?? svc.destinationId}
                              </div>
                              <div className="text-[10px] text-[var(--text-secondary)]">
                                {orig?.city ?? svc.originId} → {dest?.city ?? svc.destinationId}
                              </div>
                            </td>
                            <td className="px-3 py-2 align-top text-right font-mono tabular-nums text-[var(--text-primary)]">
                              {svc.weeklyFrequency ?? 0}×/wk
                            </td>
                            <td className="px-3 py-2 align-top text-right font-mono tabular-nums text-[var(--text-primary)]">
                              {(() => {
                                const fd = formatCompactCabinFaresDisplay(
                                  svc.fareCents,
                                  svc.cabinFaresCents,
                                  locale,
                                  activeAllCabins,
                                );
                                const tip = fd.isMultiClass
                                  ? fd.entries
                                      .map(
                                        (e) =>
                                          `${t(`cabin.commercialClasses.${e.cabin}`)}: ${e.formatted}`,
                                      )
                                      .join(' · ')
                                  : undefined;
                                return (
                                  <div
                                    title={tip}
                                    className={
                                      fd.isMultiClass
                                        ? 'flex flex-col items-end gap-0.5 cursor-help'
                                        : undefined
                                    }
                                  >
                                    {fd.isMultiClass ? (
                                      fd.entries.map((entry) => (
                                        <div
                                          key={entry.cabin}
                                          className="flex items-center gap-1.5 text-[11px] leading-tight whitespace-nowrap"
                                        >
                                          <span className="font-sans text-[9px] font-semibold text-[var(--text-secondary)]">
                                            {t(`cabin.shortLabels.${entry.cabin}`)}
                                          </span>
                                          <span>{entry.formatted}</span>
                                        </div>
                                      ))
                                    ) : (
                                      <span>{fd.compactText}</span>
                                    )}
                                  </div>
                                );
                              })()}
                            </td>
                            <td className="px-3 py-2 align-top text-right font-mono tabular-nums">
                              <div className="text-[var(--text-primary)]">
                                {formatIntegerCount(svc.weeklySeatCapacity ?? 0, locale)}{' '}
                                <span className="text-[10px] text-[var(--text-muted)]">
                                  {t('pairModal.seatsPerWeekShort')}
                                </span>
                              </div>
                              <div className="text-[10px] text-[var(--text-muted)]">
                                {svc.capacityShareBps !== null && svc.capacityShareBps !== undefined
                                  ? formatBpsPercent(svc.capacityShareBps, locale)
                                  : '—'}
                              </div>
                            </td>
                            <td className="px-3 py-2 align-top text-right font-mono tabular-nums text-[var(--text-secondary)]">
                              {svc.lastWeekTraffic ? (
                                <>
                                  <div className="text-[var(--text-primary)]">
                                    {formatIntegerCount(svc.lastWeekTraffic.boardedPassengers, locale)} /{' '}
                                    {formatIntegerCount(svc.lastWeekTraffic.offeredSeats, locale)}
                                  </div>
                                  <div className="text-[10px]">
                                    {formatBpsPercent(svc.lastWeekTraffic.loadFactorBps, locale)}
                                  </div>
                                </>
                              ) : (
                                '—'
                              )}
                            </td>
                            <td className="px-3 py-2 align-top text-right font-mono tabular-nums text-[var(--text-primary)]">
                              {svc.odMarketShareBps !== null && svc.odMarketShareBps !== undefined
                                ? formatBpsPercent(svc.odMarketShareBps, locale)
                                : '—'}
                            </td>
                            <td
                              data-testid={`routes-all-financials-${svc.id}`}
                              className="px-3 py-2 align-top text-right font-mono tabular-nums"
                            >
                              {isOwn && ownFin ? (
                                <>
                                  <div className="text-[10px] text-[var(--text-secondary)]">
                                    {t('pairModal.incomeShort')}{' '}
                                    <span className="text-[var(--text-primary)]">
                                      {formatDecimalCentsString(ownFin.legRevenueCents, locale)}
                                    </span>{' '}
                                    · {t('pairModal.costShort')}{' '}
                                    {formatDecimalCentsString(ownFin.legOperatingCostCents, locale)}
                                  </div>
                                  <div
                                    className={`font-semibold ${
                                      parseDecimalBigInt(ownFin.legContributionCents) < 0n
                                        ? 'text-[#FCA5A5]'
                                        : 'text-[#6EE7B7]'
                                    }`}
                                  >
                                    {formatDecimalCentsString(ownFin.legContributionCents, locale)}{' '}
                                    <span className="text-[10px] font-normal text-[var(--text-secondary)]">
                                      ({formatSignedMarginBps(marginBps, locale)})
                                    </span>
                                  </div>
                                </>
                              ) : (
                                <span className="text-[var(--text-muted)]">—</span>
                              )}
                            </td>
                          </tr>
                          {isExpanded && (
                            <tr
                              data-testid={`routes-all-breakdown-row-${svc.id}`}
                              className="bg-[var(--bg-surface)]/35"
                            >
                              <td colSpan={8} className="px-3 py-2.5">
                                <FlightCabinBreakdownPanel
                                  serviceId={svc.id}
                                  isRealtime={isRealtime}
                                  isOwn={isOwn}
                                  locale={locale}
                                  fareCents={svc.fareCents}
                                  cabinFaresCents={svc.cabinFaresCents}
                                  scheduledWeeklySeatsTotal={svc.weeklySeatCapacity ?? 0}
                                  scheduledWeeklySeatsByCabin={svc.scheduledWeeklySeatsByCabin}
                                  traffic={svc.lastWeekTraffic ?? null}
                                  ownFinancials={ownFin}
                                />
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </PanelCard>
        </>
      ) : (
        <>

      {/* Filters & Grouping Bar */}
      <PanelCard>
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="search"
            data-testid="routes-search-input"
            value={search}
            onChange={(e) => { setSearch(e.target.value); }}
            placeholder={t('flightLine.routesSearchPlaceholder')}
            className="min-w-[180px] flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
          />

          <select
            data-testid="routes-filter-flightline"
            value={flightLineFilter}
            onChange={(e) => { setFlightLineFilter(e.target.value); }}
            className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
          >
            <option value="ALL">{t('flightLine.filterAllFlightLines')}</option>
            {allFlightLines.map((fl) => (
              <option key={fl.id} value={fl.id}>
                {fl.flightNumberPrefix} ({fl.id})
              </option>
            ))}
          </select>

          <select
            data-testid="routes-filter-base"
            value={baseFilter}
            onChange={(e) => { setBaseFilter(e.target.value); }}
            className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
          >
            <option value="ALL">{t('flightLine.filterAllBases')}</option>
            {distinctBases.map((b) => (
              <option key={b.id} value={b.id}>
                {b.iata}
              </option>
            ))}
          </select>

          <select
            data-testid="routes-filter-model"
            value={modelFilter}
            onChange={(e) => { setModelFilter(e.target.value); }}
            className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
          >
            <option value="ALL">{t('flightLine.filterAllModels')}</option>
            {distinctModels.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>

          <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 text-[11px]">
            {(['all', 'assigned', 'unassigned'] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                data-testid={`routes-coverage-filter-${mode}`}
                onClick={() => { setCoverageFilter(mode); }}
                className={`rounded-md px-2 py-1 font-medium ${
                  coverageFilter === mode
                    ? 'bg-[var(--accent)] text-white'
                    : 'text-[var(--text-secondary)]'
                }`}
              >
                {t(`flightLine.coverageFilter.${mode}`)}
              </button>
            ))}
          </div>

          <select
            data-testid="routes-sort-select"
            value={sortBy}
            onChange={(e) => { setSortBy(e.target.value as PortfolioSortKey); }}
            className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
          >
            <option value="flightLine">{t('flightLine.sortFlightLine')}</option>
            <option value="fare">{t('routes.sort.fare')}</option>
            <option value="loadFactor">{t('routes.sort.loadFactor')}</option>
            <option value="contribution">{t('routes.sort.contribution')}</option>
          </select>

          <label className="flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
            <input
              type="checkbox"
              data-testid="routes-group-by-fl-toggle"
              checked={groupByFlightLine}
              onChange={(e) => { setGroupByFlightLine(e.target.checked); }}
            />
            <span>{t('flightLine.groupByFlightLine')}</span>
          </label>
        </div>
      </PanelCard>

      {/* Main Single-Leg Flights Table */}
      <PanelCard>
        {filteredRows.length === 0 ? (
          <div className="py-10 text-center space-y-2">
            <div className="text-sm font-semibold text-[var(--text-primary)]">
              {allLegRows.length === 0
                ? t('flightLine.emptyRoutesTitle')
                : t('flightLine.noMatchingRoutesTitle')}
            </div>
            <p className="text-xs text-[var(--text-secondary)]">
              {t('flightLine.emptyRoutesBody')}
            </p>
            {allLegRows.length === 0 && (
              <button
                type="button"
                onClick={() => { openFlightLineEditor({ flightLineId: null, initialStep: 1 }); }}
                className="at-accent-btn mt-2 rounded-lg px-4 py-1.5 text-xs font-semibold"
              >
                + {t('flightLine.createFlightLineButton')}
              </button>
            )}
          </div>
        ) : groupByFlightLine && groupedRows ? (
          <div className="space-y-4">
            {groupedRows.map(({ fl, rows }) => {
              const chain = fl.stopAirportIds
                .map((id) => airportById.get(id)?.iataCode ?? String(id))
                .join(' ↔ ');
              const own = ownershipByFlId.get(fl.id);
              return (
                <div
                  key={fl.id}
                  data-testid={`routes-fl-group-${fl.id}`}
                  className="overflow-hidden rounded-xl border border-[var(--border-subtle)]"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 px-3 py-2">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="font-mono font-bold text-[var(--text-primary)]">
                        {fl.flightNumberPrefix} ({fl.id})
                      </span>
                      <span className="text-[var(--text-secondary)]">{chain}</span>
                      <StatusBadge
                        tone={(own?.unassignedWeekdays.length ?? 0) > 0 ? 'warning' : 'success'}
                        label={`${String(own?.assignedCount ?? 0)}/${String(fl.activeWeekdays.length)} ${t('flightLine.cyclesAssignedShort')}`}
                      />
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        data-testid={`route-group-edit-fl-${fl.id}`}
                        onClick={() => { openFlightLineEditor({ flightLineId: fl.id, initialStep: 1 }); }}
                        className="rounded border border-[var(--accent)]/60 bg-[var(--accent-soft)] px-2.5 py-0.5 text-[11px] font-semibold text-[var(--text-primary)] hover:brightness-110"
                      >
                        {t('actions.edit')}
                      </button>
                    </div>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[820px] text-left text-xs">
                      <tbody>{rows.map(renderLegRow)}</tbody>
                    </table>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[860px] text-left text-xs">
              <thead className="border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 text-[11px] text-[var(--text-muted)]">
                <tr>
                  <th className="px-3 py-2">{t('flightLine.colFlightNumber')}</th>
                  <th className="px-3 py-2">{t('flightLine.colLeg')}</th>
                  <th className="px-3 py-2">{t('flightLine.colSchedule')}</th>
                  <th className="px-3 py-2">{t('flightLine.colModel')}</th>
                  <th className="px-3 py-2">{t('flightLine.colFare')}</th>
                  <th className="px-3 py-2">{t('flightLine.colWeeklyCycles')}</th>
                  <th className="px-3 py-2 text-right">
                    {isRealtime
                      ? t('realtime.analytics.colCapacityLoadRolling7d')
                      : t('routes.colCapacityLoad')}
                  </th>
                  <th className="px-3 py-2 text-right">
                    {isRealtime
                      ? t('realtime.analytics.colFinancialsRolling7d')
                      : t('routes.colFinancials')}
                  </th>
                  <th className="px-3 py-2 text-right">{t('flightLine.colActions')}</th>
                </tr>
              </thead>
              <tbody>{filteredRows.map(renderLegRow)}</tbody>
            </table>
          </div>
        )}
      </PanelCard>

      {/* Compact Read-Only Auto-Summed Through-Flights (3+ stop Flight Lines) */}
      {throughSummaryRows.length > 0 && (
        <PanelCard title={t('flightLine.marketedThroughFlightsTitle')}>
          <div data-testid="routes-through-summary" className="space-y-1.5">
            <div className="text-[11px] text-[var(--text-secondary)]">
              {t('flightLine.throughAutoSumReadOnlyNote')}
            </div>
            {throughSummaryRows.map((row) => (
              <div
                key={row.id}
                data-testid={`routes-through-row-${row.id}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 px-3 py-1.5 text-xs"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono font-bold text-[var(--text-primary)]">{row.id}</span>
                  <span className="font-semibold text-[var(--text-primary)]">
                    {row.originIata} → {row.destinationIata}
                  </span>
                  {row.viaIatas.length > 0 && (
                    <span className="text-[11px] text-[var(--text-muted)]">
                      ({t('flightLine.viaLabel', { via: row.viaIatas.join('/') })})
                    </span>
                  )}
                  <span className="text-[11px] text-[var(--text-muted)]">
                    ({row.legCount} {t('flightLine.legsShort')})
                  </span>
                  <StatusBadge
                    tone={
                      row.status === 'active'
                        ? 'success'
                        : row.status === 'pending_plane'
                          ? 'info'
                          : 'warning'
                    }
                    label={t(`flightLine.throughStatus.${row.status}`)}
                  />
                  {(() => {
                    const throughFareDisplay = formatCompactCabinFaresDisplay(
                      row.fareCents.toString(10),
                      row.cabinFaresCents,
                      locale,
                    );
                    const throughTooltip = throughFareDisplay.isMultiClass
                      ? throughFareDisplay.entries
                          .map((e) => `${t(`cabin.commercialClasses.${e.cabin}`)}: ${e.formatted}`)
                          .join(' · ')
                      : undefined;
                    return (
                      <span
                        title={throughTooltip}
                        className="font-mono font-semibold text-[var(--text-primary)]"
                      >
                        {throughFareDisplay.compactText}
                      </span>
                    );
                  })()}
                  <span className="text-[10px] text-[var(--text-muted)]">
                    {t('flightLine.throughAutoSumTag')}
                  </span>
                </div>
                {row.flightLineId && (
                  <button
                    type="button"
                    onClick={() => {
                      openFlightLineEditor({ flightLineId: row.flightLineId, initialStep: 3 });
                    }}
                    className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-[11px] font-semibold text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
                  >
                    {t('actions.edit')}
                  </button>
                )}
              </div>
            ))}
          </div>
        </PanelCard>
      )}
        </>
      )}

      {/* Subtle week boundary reference */}
      <div className="text-right text-[10px] text-[var(--text-muted)]">
        {t('flightLine.weekHorizonNote', {
          week: Math.floor(world.simMinute / MINUTES_PER_WEEK) + 1,
        })}
      </div>
    </div>
  );
}
