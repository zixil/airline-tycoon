import {
  CABIN_CLASS4_ORDER,
  asSimMinute,
  asUtcOffsetMinutes,
  hasRealAircraftPhysics,
  resolveAircraftCabinConfig,
  resolveCarrierPositioningMode,
  resolveEffectiveCabinClass4Capacities,
  resolveEffectiveLegSeatCapacity,
  resolveWorldClockMode,
  type AircraftTypeFixture,
  type AirportId,
  type CabinClass4,
  type CabinClass4Counts,
  type CabinFaresCentsString,
  type FlightLineView,
  type PublicAirportView,
  type PublicServiceWeeklyTraffic,
  type RoutePairFlightPattern,
  type RoutePairOwnFinancials,
  type RoutePairServiceSummary,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import { Fragment, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  useAirportsQuery,
  useFleetQuery,
  usePlanProjectionQuery,
  useRoutePairDetailQuery,
  useRoutesQuery,
} from '../api/index.js';
import {
  formatAirportLocalTime,
  formatBpsPercent,
  formatClockTimeOfDay,
  formatDecimalCentsString,
  formatDistanceKm,
  formatFixedUtcOffset,
  formatIntegerCount,
  formatWeekNumber,
  parseDecimalBigInt,
} from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import {
  buildEffectiveTailSnapshots,
  computeFlightLineDailyWaves,
  computeFlightLineTimings,
  deriveActiveCabinsFromScheduledSeats,
  formatCompactCabinFaresDisplay,
  formatDayOffsetBadge,
  formatDurationMinutes,
  isFlightLineExpandedRuns,
  resolveFlightLineCycleAssignments,
  synthesizeLegacyFlightLines,
  type CycleTailOwner,
} from '../screens/flightLineHelpers.js';
import {
  extractPendingBaseByAircraftId,
  extractPendingRotationsByAircraftId,
  resolveEffectiveOwnFlightLinesFromPlans,
  resolveEffectiveOwnServicesFromPlans,
} from '../screens/pendingPlanCompiler.js';
import { buildPublicAirlinePositioningMap } from '../screens/carrierPositioningUi.js';
import { useAppStore } from '../state/useAppStore.js';
import { useRealtimeStore } from '../state/useRealtimeStore.js';
import { resolveSearchAirportName } from './airportSearch.js';
import { AirfieldElevationIcon } from './AirfieldElevationIcon.js';
import { PublicCarrierPositioningPills } from './CarrierPositioningBadges.js';
import { FlightCabinBreakdownPanel } from './FlightCabinBreakdownPanel.js';
import { GameDialog } from './GameDialog.js';
import { StatusBadge } from './UiPrimitives.js';

export interface SinglePairModalProps {
  readonly open: boolean;
  readonly airportAId: AirportId | null;
  readonly airportBId: AirportId | null;
  readonly initialTab?: 'overview' | 'own' | 'partners' | 'competition';
  readonly world: WorldSummaryResponse;
  readonly locale: SupportedLocale;
  readonly onClose: () => void;
  readonly onOpenCreateService: (originId: AirportId, destinationId: AirportId) => void;
  readonly onOpenInSchedule?: (
    originId: AirportId,
    destinationId: AirportId,
    options?: {
      readonly directionFilter?: 'both' | 'A_TO_B' | 'B_TO_A';
      readonly preferredServiceIds?: readonly string[];
    },
  ) => void;
}

interface SinglePairModalInnerProps
  extends Omit<SinglePairModalProps, 'open' | 'airportAId' | 'airportBId'> {
  readonly airportAId: AirportId;
  readonly airportBId: AirportId;
}

type PairTabId = 'overview' | 'own' | 'partners' | 'competition';
type PairDirectionFilter = 'both' | 'A_TO_B' | 'B_TO_A';

const DAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;

interface UnifiedOwnPairFlightRow {
  readonly rowKey: string;
  readonly flightLineId: FlightLineView['id'] | null;
  readonly serviceId: string;
  readonly flightNumber: string;
  readonly runIndex: number | null;
  readonly repeatsPerDay: number;
  readonly waveTimesText: string | null;
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly originIata: string;
  readonly destinationIata: string;
  readonly depTimeLabel: string;
  readonly arrTimeLabel: string;
  readonly blockMinutes: number | null;
  readonly aircraftModelLabel: string;
  readonly activeWeekdays: readonly number[];
  readonly ownerByWeekday: Readonly<Record<number, CycleTailOwner | null>>;
  readonly fareCents: string;
  readonly cabinFaresCents?: CabinFaresCentsString | undefined;
  readonly weeklyFlights: number;
  readonly weeklySeats: number;
  readonly scheduledWeeklySeatsByCabin?: CabinClass4Counts | undefined;
  readonly lastWeekTraffic: PublicServiceWeeklyTraffic | null;
  readonly ownLastWeekFinancials: RoutePairOwnFinancials | null;
  readonly isQueuedOnly: boolean;
  readonly lifecycle: string;
}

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

function SinglePairModalInner({
  airportAId,
  airportBId,
  initialTab = 'overview',
  world,
  locale,
  onClose,
  onOpenCreateService,
  onOpenInSchedule,
}: SinglePairModalInnerProps) {
  const { t } = useTranslation(['common', 'errors']);
  const highlightedRivalIds = useAppStore((s) => s.mapLayerPrefs.highlightedRivalIds);
  const toggleHighlightedRival = useAppStore((s) => s.toggleHighlightedRival);
  const timeFormat = useAppStore((s) => s.timeFormat);
  const openFlightLineEditor = useAppStore((s) => s.openFlightLineEditor);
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

  const [activeTab, setActiveTab] = useState<PairTabId>(initialTab);
  const [directionFilter, setDirectionFilter] = useState<PairDirectionFilter>('both');
  const [expandedPatterns, setExpandedPatterns] = useState<Readonly<Record<string, boolean>>>({});
  const [expandedOwnFlightIds, setExpandedOwnFlightIds] = useState<
    Readonly<Record<string, boolean>>
  >({});

  const detailQuery = useRoutePairDetailQuery(
    world.worldId,
    world.stateVersion,
    world.planQueueRevision ?? 0,
    airportAId,
    airportBId,
    true,
  );
  const airportsQuery = useAirportsQuery(world.worldId, world.stateVersion);
  const fleetQuery = useFleetQuery(world.worldId, world.stateVersion);
  const routesQuery = useRoutesQuery(world.worldId, world.stateVersion, 'own');
  const planProjectionQuery = usePlanProjectionQuery(
    isRealtime ? null : world.worldId,
    world.stateVersion,
    world.planQueueRevision ?? 0,
  );

  const detail = detailQuery.data ?? null;

  const airportById = useMemo(() => {
    const map = new Map<string, PublicAirportView>();
    for (const ap of airportsQuery.data?.airports ?? []) {
      map.set(ap.id, ap);
    }
    if (detail) {
      map.set(detail.airportA.id, detail.airportA);
      map.set(detail.airportB.id, detail.airportB);
    }
    return map;
  }, [airportsQuery.data?.airports, detail]);

  const aircraftTypeById = useMemo(() => {
    const map = new Map<string, AircraftTypeFixture>();
    for (const at of fleetQuery.data?.aircraftTypes ?? []) {
      map.set(at.id, at);
    }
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

  const allOwnFlightLines = useMemo(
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
        flightLines: allOwnFlightLines,
        tails: effectiveTails,
        airportById,
      }),
    [airportById, allOwnFlightLines, effectiveTails],
  );

  const filteredPatterns = useMemo(() => {
    if (!detail) return [];
    return detail.patterns.filter(
      (p) => directionFilter === 'both' || p.direction === directionFilter,
    );
  }, [detail, directionFilter]);

  const filteredServices = useMemo(() => {
    if (!detail) return [];
    return detail.services.filter(
      (s) => directionFilter === 'both' || s.direction === directionFilter,
    );
  }, [detail, directionFilter]);

  const activeCorridorSummary = useMemo(() => {
    if (!detail?.corridorSummary) return null;
    if (directionFilter === 'A_TO_B') return detail.corridorSummary.aToB;
    if (directionFilter === 'B_TO_A') return detail.corridorSummary.bToA;
    return detail.corridorSummary.both;
  }, [detail, directionFilter]);

  const ownPatterns = useMemo(
    () => filteredPatterns.filter((p) => p.relationship === 'own'),
    [filteredPatterns],
  );
  const ownServices = useMemo(
    () => filteredServices.filter((s) => s.relationship === 'own'),
    [filteredServices],
  );
  const partnerPatterns = useMemo(
    () => filteredPatterns.filter((p) => p.relationship === 'partner'),
    [filteredPatterns],
  );
  const rivalPatterns = useMemo(
    () => filteredPatterns.filter((p) => p.relationship === 'rival'),
    [filteredPatterns],
  );

  const unifiedOwnFlightRows = useMemo<readonly UnifiedOwnPairFlightRow[]>(() => {
    if (!detail) return [];
    const pairServiceById = new Map<string, RoutePairServiceSummary>();
    for (const svc of ownServices) {
      pairServiceById.set(String(svc.serviceId), svc);
    }
    const effServiceById = new Map<string, (typeof effectiveServicesBundle.services)[number]>();
    for (const svc of effectiveServicesBundle.services) {
      effServiceById.set(String(svc.id), svc);
    }
    const matchesDirection = (origId: AirportId, destId: AirportId): boolean => {
      const isAB = origId === detail.airportAId && destId === detail.airportBId;
      const isBA = origId === detail.airportBId && destId === detail.airportAId;
      if (!isAB && !isBA) return false;
      if (directionFilter === 'A_TO_B') return isAB;
      if (directionFilter === 'B_TO_A') return isBA;
      return true;
    };

    const rows: UnifiedOwnPairFlightRow[] = [];
    const coveredServiceIds = new Set<string>();

    for (const fl of allOwnFlightLines) {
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
      const repeatsPerDay = Math.max(1, fl.repeatsPerDay ?? 1);
      const expandedRuns = isFlightLineExpandedRuns(fl);
      const rowFreqMultiplier = expandedRuns ? 1 : repeatsPerDay;
      const isQueuedOnly = !committedFlIdSet.has(String(fl.id));

      const tailByKey = new Map(effectiveTails.map((tail) => [tail.tailKey, tail] as const));

      for (const leg of timings.legs) {
        if (!matchesDirection(leg.originId, leg.destinationId)) continue;
        const svcIdStr = String(leg.serviceId);
        coveredServiceIds.add(svcIdStr);
        const pairSvc = pairServiceById.get(svcIdStr);
        const effSvc = effServiceById.get(svcIdStr);
        const perFlightSeats =
          leg.maxBoardedPassengers !== null && acType
            ? Math.min(leg.maxBoardedPassengers, acType.economySeats)
            : (acType?.economySeats ?? 0);
        const weeklyFlights =
          pairSvc && pairSvc.weeklyFrequency > 0
            ? pairSvc.weeklyFrequency
            : assignedCount * rowFreqMultiplier;
        const weeklySeats =
          pairSvc && (pairSvc.weeklySeatCapacity ?? 0) > 0
            ? (pairSvc.weeklySeatCapacity ?? 0)
            : assignedCount * rowFreqMultiplier * perFlightSeats;

        let scheduledWeeklySeatsByCabin: CabinClass4Counts | undefined =
          pairSvc?.scheduledWeeklySeatsByCabin ?? effSvc?.scheduledWeeklySeatsByCabin;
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

        let waveTimesText: string | null = null;
        if (!expandedRuns && repeatsPerDay > 1) {
          const waves = computeFlightLineDailyWaves({
            departureMinute: leg.depDisplayMinuteOfDay,
            totalCycleMinutes: timings.firstRunCycleMinutes,
            finalDwellMinutes: timings.firstRunCycleMinutes - leg.blockMinutes,
            repeatsPerDay,
          });
          waveTimesText = waves
            .map((w) => formatClockTimeOfDay(w.depRefMinuteOfDay, timeFormat))
            .join(' · ');
        }

        rows.push({
          rowKey: `fl:${String(fl.id)}:${String(leg.legIndex)}:${svcIdStr}`,
          flightLineId: fl.id,
          serviceId: svcIdStr,
          flightNumber: leg.flightNumber,
          runIndex: expandedRuns ? leg.runIndex : null,
          repeatsPerDay: expandedRuns ? 1 : repeatsPerDay,
          waveTimesText,
          originId: leg.originId,
          destinationId: leg.destinationId,
          originIata: leg.originIata,
          destinationIata: leg.destinationIata,
          depTimeLabel: `${formatClockTimeOfDay(leg.depDisplayMinuteOfDay, timeFormat)}${formatDayOffsetBadge(leg.depDayOffset)}`,
          arrTimeLabel: `${formatClockTimeOfDay(leg.arrDisplayMinuteOfDay, timeFormat)}${formatDayOffsetBadge(leg.arrDayOffset)}`,
          blockMinutes: leg.blockMinutes,
          aircraftModelLabel: acType ? acType.name : fl.aircraftTypeId,
          activeWeekdays: fl.activeWeekdays,
          ownerByWeekday,
          fareCents: pairSvc?.fareCents ?? effSvc?.fareCents ?? String(leg.fareCents),
          cabinFaresCents: pairSvc?.cabinFaresCents ?? effSvc?.cabinFaresCents,
          weeklyFlights,
          weeklySeats,
          ...(scheduledWeeklySeatsByCabin !== undefined ? { scheduledWeeklySeatsByCabin } : {}),
          lastWeekTraffic: pairSvc?.lastWeekTraffic ?? null,
          ownLastWeekFinancials: pairSvc?.ownLastWeekFinancials ?? null,
          isQueuedOnly: pairSvc?.isQueuedOnly ?? isQueuedOnly,
          lifecycle: pairSvc?.lifecycle ?? effSvc?.lifecycle ?? 'active',
        });
      }
    }

    // Fallback for any standalone legacy own service on this pair not owned by a Flight Line
    for (const svc of ownServices) {
      if (coveredServiceIds.has(String(svc.serviceId))) continue;
      const origAp = svc.originId === detail.airportAId ? detail.airportA : detail.airportB;
      const destAp = svc.destinationId === detail.airportAId ? detail.airportA : detail.airportB;
      const matchingPatterns = ownPatterns.filter((p) => p.serviceId === svc.serviceId);
      const firstPat = matchingPatterns[0];
      const daySet = new Set<number>();
      const ownerByWeekday: Record<number, CycleTailOwner | null> = {};
      for (const pat of matchingPatterns) {
        const tailLabel = pat.aircraftId ?? pat.plannedAircraft?.batchRef ?? null;
        const tailKey = pat.aircraftId
          ? pat.aircraftId
          : pat.plannedAircraft
            ? `planned:${pat.plannedAircraft.planId}:${pat.plannedAircraft.batchRef}`
            : null;
        for (const d of pat.operatingDays) {
          daySet.add(d);
          if (tailLabel && tailKey && !ownerByWeekday[d]) {
            ownerByWeekday[d] = {
              tailKey,
              kind: pat.source === 'queued' && pat.plannedAircraft ? 'planned' : 'committed',
              aircraftId: pat.aircraftId,
              planId: pat.plannedAircraft?.planId ?? null,
              batchRef: pat.plannedAircraft?.batchRef ?? null,
              label: tailLabel,
              rotationId: '',
            };
          }
        }
      }
      const firstModelId = svc.aircraftTypeIds[0] ?? firstPat?.aircraftTypeId ?? null;
      const acType = firstModelId ? (aircraftTypeById.get(firstModelId) ?? null) : null;

      rows.push({
        rowKey: `svc:${String(svc.serviceId)}`,
        flightLineId: null,
        serviceId: String(svc.serviceId),
        flightNumber: String(svc.serviceId),
        runIndex: null,
        repeatsPerDay: 1,
        waveTimesText: null,
        originId: svc.originId,
        destinationId: svc.destinationId,
        originIata: origAp.iataCode,
        destinationIata: destAp.iataCode,
        depTimeLabel: firstPat
          ? formatClockTimeOfDay(firstPat.localDepartureMinuteOfDay, timeFormat)
          : '—',
        arrTimeLabel: firstPat
          ? `${formatClockTimeOfDay(firstPat.localArrivalMinuteOfDay, timeFormat)}${formatDayOffsetBadge(firstPat.localArrivalDayOffset)}`
          : '—',
        blockMinutes: null,
        aircraftModelLabel: acType ? acType.name : (firstModelId ?? '—'),
        activeWeekdays: [...daySet].sort((a, b) => a - b),
        ownerByWeekday,
        fareCents: svc.fareCents,
        cabinFaresCents: svc.cabinFaresCents,
        weeklyFlights: svc.weeklyFrequency,
        weeklySeats: svc.weeklySeatCapacity ?? 0,
        ...(svc.scheduledWeeklySeatsByCabin !== undefined
          ? { scheduledWeeklySeatsByCabin: svc.scheduledWeeklySeatsByCabin }
          : {}),
        lastWeekTraffic: svc.lastWeekTraffic,
        ownLastWeekFinancials: svc.ownLastWeekFinancials,
        isQueuedOnly: svc.isQueuedOnly,
        lifecycle: svc.lifecycle,
      });
    }

    return rows;
  }, [
    aircraftTypeById,
    airportById,
    allOwnFlightLines,
    committedFlIdSet,
    detail,
    directionFilter,
    effectiveServicesBundle,
    effectiveTails,
    ownPatterns,
    ownServices,
    ownershipByFlId,
    timeFormat,
  ]);

  const togglePatternExpand = (patternKey: string) => {
    setExpandedPatterns((prev) => ({ ...prev, [patternKey]: !prev[patternKey] }));
  };

  const toggleOwnFlightExpand = (serviceId: string) => {
    setExpandedOwnFlightIds((prev) => ({ ...prev, [serviceId]: !prev[serviceId] }));
  };

  const renderPatternList = (patterns: readonly RoutePairFlightPattern[], showHighlightToggle = false) => {
    if (!detail) return null;
    if (patterns.length === 0) {
      return (
        <p data-testid="pair-patterns-empty" className="py-3 text-xs text-[var(--text-secondary)]">
          {t('common:pairModal.noFlightsInView')}
        </p>
      );
    }

    return (
      <div className="space-y-2" data-testid="pair-patterns-list">
        {patterns.map((pat) => {
          const isExpanded = Boolean(expandedPatterns[pat.patternKey]);
          const origAp = pat.originId === detail.airportAId ? detail.airportA : detail.airportB;
          const destAp = pat.destinationId === detail.airportAId ? detail.airportA : detail.airportB;
          const daysText = pat.operatingDays
            .map((d) => t(`common:time.daysShort.${DAY_KEYS[d] ?? 'mon'}`))
            .join(' ');
          const dayOffsetLabel =
            pat.localArrivalDayOffset > 0
              ? ` (+${String(pat.localArrivalDayOffset)}d)`
              : pat.localArrivalDayOffset < 0
                ? ` (${String(pat.localArrivalDayOffset)}d)`
                : '';
          const isHighlighted = highlightedRivalIds.includes(pat.airlineId);

          return (
            <div
              key={pat.patternKey}
              data-testid={`pair-pattern-${pat.serviceId}`}
              className="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-semibold text-[var(--text-primary)]">{pat.airlineName}</span>
                    <span className="font-mono font-semibold text-[var(--accent)]">
                      {origAp.iataCode} → {destAp.iataCode}
                    </span>
                    <StatusBadge
                      tone={pat.source === 'queued' ? 'info' : pat.relationship === 'own' ? 'success' : pat.relationship === 'partner' ? 'info' : 'warning'}
                      label={
                        pat.source === 'queued'
                          ? t('common:map.relQueuedOwn')
                          : pat.relationship === 'own'
                            ? t('common:map.relOwn')
                            : pat.relationship === 'partner'
                              ? t('common:map.relPartner')
                              : t('common:map.relRival')
                      }
                    />
                    <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                      {pat.aircraftTypeId}
                    </span>
                    {pat.aircraftId && (
                      <span className="rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--accent)]">
                        {pat.aircraftId}
                      </span>
                    )}
                    {pat.plannedAircraft && (
                      <span className="rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--accent)]">
                        {pat.plannedAircraft.batchRef} ({t('common:routesPortfolio.statusQueued')})
                      </span>
                    )}
                    {(() => {
                      const patPos = isV1Positioning
                        ? positioningByAirlineId.get(pat.airlineId)
                        : undefined;
                      return patPos ? (
                        <PublicCarrierPositioningPills
                          positioning={patPos}
                          locale={locale}
                          compact
                          testId={`pair-pattern-positioning-${pat.serviceId}`}
                        />
                      ) : null;
                    })()}
                  </div>

                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[var(--text-secondary)]">
                    <span className="font-mono text-[var(--text-primary)] tabular-nums">
                      {formatClockTimeOfDay(pat.localDepartureMinuteOfDay, timeFormat)} →{' '}
                      {formatClockTimeOfDay(pat.localArrivalMinuteOfDay, timeFormat)}
                      {dayOffsetLabel}
                    </span>
                    <span>{daysText}</span>
                    <span className="font-mono tabular-nums">
                      {pat.weeklyFrequency}×/wk · {pat.capacity} {t('common:pairModal.seatsUnit')} (
                      {formatIntegerCount(pat.weeklyFrequency * pat.capacity, locale)}{' '}
                      {t('common:pairModal.seatsPerWeekShort')})
                    </span>
                    {(() => {
                      const fd = formatCompactCabinFaresDisplay(
                        pat.fareCents,
                        pat.cabinFaresCents,
                        locale,
                      );
                      const tip = fd.isMultiClass
                        ? fd.entries
                            .map(
                              (e) =>
                                `${t(`common:cabin.commercialClasses.${e.cabin}`)}: ${e.formatted}`,
                            )
                            .join(' · ')
                        : undefined;
                      return (
                        <span
                          data-testid={`pair-pattern-fares-${pat.serviceId}`}
                          title={tip}
                          className={`inline-flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono tabular-nums ${
                            fd.isMultiClass ? 'cursor-help text-[var(--text-primary)]' : ''
                          }`}
                        >
                          {fd.isMultiClass
                            ? fd.entries.map((entry) => (
                                <span
                                  key={entry.cabin}
                                  className="inline-flex items-baseline gap-1 whitespace-nowrap"
                                >
                                  <span className="font-sans text-[10px] font-semibold text-[var(--text-secondary)]">
                                    {t(`common:cabin.shortLabels.${entry.cabin}`)}
                                  </span>
                                  <span>{entry.formatted}</span>
                                </span>
                              ))
                            : fd.compactText}
                        </span>
                      );
                    })()}
                    {pat.maxBoardedPassengers !== null && (
                      <span className="text-[#EDD49F]">
                        {t('common:pairModal.boardingCapInline', { cap: pat.maxBoardedPassengers })}
                      </span>
                    )}
                    {pat.effectiveFromMinute !== null && (
                      <span>
                        {t('common:pairModal.effectiveWeekInline', {
                          week: formatWeekNumber(pat.effectiveFromMinute),
                        })}
                      </span>
                    )}
                  </div>

                  {(pat.lastWeekTraffic || (pat.relationship === 'own' && pat.ownLastWeekFinancials)) && (
                    <div
                      data-testid={`pair-pattern-traffic-${pat.serviceId}`}
                      className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[var(--text-secondary)]"
                    >
                      {pat.lastWeekTraffic && (
                        <span>
                          {t(
                            isRealtime
                              ? 'common:realtime.analytics.rolling7dTrafficInline'
                              : 'common:pairModal.lastWeekTrafficInline',
                            {
                              boarded: formatIntegerCount(
                                pat.lastWeekTraffic.boardedPassengers,
                                locale,
                              ),
                              offered: formatIntegerCount(pat.lastWeekTraffic.offeredSeats, locale),
                              lf: formatBpsPercent(pat.lastWeekTraffic.loadFactorBps, locale),
                            },
                          )}
                        </span>
                      )}
                      {pat.relationship === 'own' && pat.ownLastWeekFinancials && (() => {
                        const fin = pat.ownLastWeekFinancials;
                        const marginBps = computeProfitMarginBps(
                          fin.legRevenueCents,
                          fin.legContributionCents,
                        );
                        const contribBig = parseDecimalBigInt(fin.legContributionCents);
                        return (
                          <span className="flex flex-wrap items-center gap-x-2.5 font-mono tabular-nums">
                            <span className="text-[var(--text-primary)]">
                              {t('common:pairModal.incomeInline', {
                                amount: formatDecimalCentsString(fin.legRevenueCents, locale),
                              })}
                            </span>
                            <span className="text-[var(--text-secondary)]">
                              {t('common:pairModal.costInline', {
                                amount: formatDecimalCentsString(fin.legOperatingCostCents, locale),
                              })}
                            </span>
                            <span
                              className={
                                contribBig < 0n ? 'text-[#FCA5A5]' : 'text-[#A7DFBF]'
                              }
                            >
                              {t('common:pairModal.profitInline', {
                                amount: formatDecimalCentsString(fin.legContributionCents, locale),
                              })}
                            </span>
                            <span className="text-[var(--text-secondary)]">
                              {t('common:pairModal.marginInline', {
                                margin: formatSignedMarginBps(marginBps, locale),
                              })}
                            </span>
                          </span>
                        );
                      })()}
                    </div>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  {showHighlightToggle && pat.relationship === 'rival' && (
                    <button
                      type="button"
                      data-testid={`pair-toggle-highlight-${pat.airlineId}`}
                      onClick={() => {
                        toggleHighlightedRival(pat.airlineId);
                      }}
                      className={`rounded border px-2 py-1 text-[11px] font-medium ${
                        isHighlighted
                          ? 'at-accent-outline'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      {isHighlighted
                        ? t('common:pairModal.unhighlightOnMapAction')
                        : t('common:pairModal.highlightOnMapAction')}
                    </button>
                  )}

                  <button
                    type="button"
                    data-testid={`pair-expand-occ-${pat.serviceId}`}
                    aria-expanded={isExpanded}
                    onClick={() => {
                      togglePatternExpand(pat.patternKey);
                    }}
                    className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
                  >
                    {isExpanded
                      ? t('common:pairModal.hideOccurrencesAction')
                      : t('common:pairModal.showOccurrencesAction', {
                          count: pat.occurrences.length,
                        })}
                  </button>
                </div>
              </div>

              {isExpanded && (
                <div className="mt-2.5 overflow-x-auto border-t border-[var(--border-subtle)] pt-2">
                  <table className="w-full text-left text-[11px]">
                    <thead className="text-[var(--text-secondary)]">
                      <tr>
                        <th className="py-1 pr-2">{t('common:pairModal.colDeparture')}</th>
                        <th className="py-1 pr-2">{t('common:pairModal.colArrival')}</th>
                        <th className="py-1 pr-2">{t('common:pairModal.colCapacity')}</th>
                        {pat.relationship === 'own' && (
                          <th className="py-1 pr-2">{t('common:pairModal.colBooked')}</th>
                        )}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-subtle)]/50">
                      {pat.occurrences.map((occ) => (
                        <tr key={occ.id}>
                          <td className="py-1 pr-2 font-mono text-[var(--text-primary)] tabular-nums">
                            {
                              formatAirportLocalTime(
                                asSimMinute(occ.departureMinute),
                                asUtcOffsetMinutes(origAp.utcOffsetMinutes),
                                locale,
                                timeFormat,
                              ).formatted
                            }
                          </td>
                          <td className="py-1 pr-2 font-mono text-[var(--text-primary)] tabular-nums">
                            {
                              formatAirportLocalTime(
                                asSimMinute(occ.arrivalMinute),
                                asUtcOffsetMinutes(destAp.utcOffsetMinutes),
                                locale,
                                timeFormat,
                              ).formatted
                            }
                          </td>
                          <td className="py-1 pr-2 font-mono tabular-nums">{occ.capacity}</td>
                          {pat.relationship === 'own' && (
                            <td className="py-1 pr-2 font-mono tabular-nums">
                              {occ.reservedSeats ?? 0}
                              {occ.frozen ? ` · ${t('common:pairModal.frozenTag')}` : ''}
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          );
        })}
      </div>
    );
  };

  return (
    <GameDialog
      open
      titleId="single-pair-modal-title"
      testId="single-pair-modal"
      maxWidthClass="max-w-5xl"
      onClose={onClose}
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3.5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2
              id="single-pair-modal-title"
              data-testid="single-pair-modal-heading"
              className="font-mono text-lg font-bold text-[var(--text-primary)]"
            >
              <span className="text-[var(--accent)]">
                {detail?.airportA.iataCode ?? airportAId}
              </span>
              <span className="mx-1.5 text-[var(--text-secondary)]">↔</span>
              <span>{detail?.airportB.iataCode ?? airportBId}</span>
            </h2>
            {detail && (
              <StatusBadge
                tone="neutral"
                label={formatDistanceKm(detail.distanceMeters, locale)}
              />
            )}
            {detail && (
              <span className="text-xs text-[var(--text-secondary)]">
                {t('common:pairModal.headerTotals', {
                  airlines: detail.totals.airlineCount,
                  flights: detail.totals.weeklyCommittedFlights + detail.totals.weeklyQueuedOwnFlights,
                })}
              </span>
            )}
          </div>
          {detail && (
            <p className="mt-0.5 truncate text-xs text-[var(--text-secondary)]">
              {resolveSearchAirportName(detail.airportA, locale)} ({detail.airportA.city}) ↔{' '}
              {resolveSearchAirportName(detail.airportB, locale)} ({detail.airportB.city})
            </p>
          )}
        </div>

        <button
          type="button"
          data-testid="single-pair-modal-close-btn"
          aria-label={t('common:saves.closeAction')}
          onClick={onClose}
          className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]"
        >
          ✕
        </button>
      </div>

      {/* Direction Filter & Tabs */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-2 text-xs">
        <div role="tablist" aria-label={t('common:pairModal.tabsAria')} className="flex flex-wrap gap-1">
          {(
            [
              { id: 'overview', label: t('common:pairModal.tabOverview') },
              {
                id: 'own',
                label: `${t('common:pairModal.tabMyFlights')} (${String(unifiedOwnFlightRows.length)})`,
              },
              { id: 'partners', label: `${t('common:pairModal.tabPartners')} (${String(partnerPatterns.length)})` },
              { id: 'competition', label: `${t('common:pairModal.tabCompetition')} (${String(rivalPatterns.length)})` },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              data-testid={`pair-tab-${tab.id}`}
              onClick={() => {
                setActiveTab(tab.id);
              }}
              className={`rounded-[4px] px-2.5 py-1 text-xs font-medium transition ${
                activeTab === tab.id
                  ? 'at-accent-btn font-semibold'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {detail && (
          <div
            role="group"
            aria-label={t('common:pairModal.directionFilterAria')}
            className="flex overflow-hidden rounded border border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[11px]"
          >
            <button
              type="button"
              data-testid="pair-direction-both"
              aria-pressed={directionFilter === 'both'}
              onClick={() => {
                setDirectionFilter('both');
              }}
              className={`px-2 py-1 font-medium ${
                directionFilter === 'both'
                  ? 'at-accent-btn font-semibold'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              {t('common:pairModal.directionBoth')}
            </button>
            <button
              type="button"
              data-testid="pair-direction-ab"
              aria-pressed={directionFilter === 'A_TO_B'}
              onClick={() => {
                setDirectionFilter('A_TO_B');
              }}
              className={`border-l border-[var(--border-subtle)] px-2 py-1 font-mono font-medium ${
                directionFilter === 'A_TO_B'
                  ? 'at-accent-btn font-semibold'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              {detail.airportA.iataCode} → {detail.airportB.iataCode}
            </button>
            <button
              type="button"
              data-testid="pair-direction-ba"
              aria-pressed={directionFilter === 'B_TO_A'}
              onClick={() => {
                setDirectionFilter('B_TO_A');
              }}
              className={`border-l border-[var(--border-subtle)] px-2 py-1 font-mono font-medium ${
                directionFilter === 'B_TO_A'
                  ? 'at-accent-btn font-semibold'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              {detail.airportB.iataCode} → {detail.airportA.iataCode}
            </button>
          </div>
        )}
      </div>

      {/* Scrollable Body */}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-4 text-xs">
        {detailQuery.isLoading ? (
          <p className="py-4 text-xs text-[var(--text-secondary)]">{t('common:states.loading')}</p>
        ) : detailQuery.isError || !detail ? (
          <p className="py-4 text-xs text-[#F4B6B6]">{t('common:states.error')}</p>
        ) : (
          <>
            {activeTab === 'overview' && (
              <div className="space-y-3" data-testid="pair-overview-panel">
                {/* All Airlines on Pair: Total Corridor Summary + Per-Airline Breakdown */}
                {activeCorridorSummary && (
                  <div
                    data-testid="pair-corridor-summary"
                    className="space-y-2.5 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="text-xs font-semibold text-[var(--text-primary)]">
                        {t('common:pairModal.allAirlinesSummaryTitle')}
                      </h3>
                      <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
                        {t('common:pairModal.weeklyDemandInline', {
                          demand: formatIntegerCount(activeCorridorSummary.weeklyOdDemand, locale),
                        })}
                      </span>
                    </div>

                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 text-[11px]">
                      <div className="rounded border border-[var(--border-subtle)]/70 bg-[var(--bg-surface)] px-2.5 py-1.5">
                        <div className="text-[10px] text-[var(--text-secondary)]">
                          {t('common:pairModal.metricActiveAirlines')}
                        </div>
                        <div className="font-mono text-xs font-semibold text-[var(--text-primary)] tabular-nums">
                          {activeCorridorSummary.activeAirlines}
                        </div>
                      </div>
                      <div className="rounded border border-[var(--border-subtle)]/70 bg-[var(--bg-surface)] px-2.5 py-1.5">
                        <div className="text-[10px] text-[var(--text-secondary)]">
                          {t('common:pairModal.metricFlightsPerWeek')}
                        </div>
                        <div className="font-mono text-xs font-semibold text-[var(--text-primary)] tabular-nums">
                          {activeCorridorSummary.weeklyFlights}×/wk
                        </div>
                      </div>
                      <div className="rounded border border-[var(--border-subtle)]/70 bg-[var(--bg-surface)] px-2.5 py-1.5">
                        <div className="text-[10px] text-[var(--text-secondary)]">
                          {t('common:pairModal.metricWeeklyCapacity')}
                        </div>
                        <div className="font-mono text-xs font-semibold text-[var(--text-primary)] tabular-nums">
                          {formatIntegerCount(activeCorridorSummary.weeklySeatCapacity, locale)}{' '}
                          <span className="text-[10px] font-normal text-[var(--text-secondary)]">
                            {t('common:pairModal.seatsPerWeekShort')}
                          </span>
                        </div>
                      </div>
                      <div className="rounded border border-[var(--border-subtle)]/70 bg-[var(--bg-surface)] px-2.5 py-1.5">
                        <div className="text-[10px] text-[var(--text-secondary)]">
                          {isRealtime
                            ? t('common:realtime.analytics.metricPassengerLoadRolling7d')
                            : t('common:pairModal.metricPassengerLoad')}
                        </div>
                        <div className="font-mono text-xs font-semibold text-[var(--text-primary)] tabular-nums">
                          {activeCorridorSummary.lastWeekBoardedPassengers !== null &&
                          activeCorridorSummary.lastWeekOfferedSeats !== null
                            ? `${formatIntegerCount(activeCorridorSummary.lastWeekBoardedPassengers, locale)} (${formatBpsPercent(activeCorridorSummary.lastWeekLoadFactorBps, locale)})`
                            : '—'}
                        </div>
                      </div>
                    </div>

                    {activeCorridorSummary.byAirline.length > 0 && (
                      <div className="overflow-x-auto">
                        <table
                          data-testid="pair-airline-breakdown-table"
                          className="w-full text-left text-[11px]"
                        >
                          <thead className="border-b border-[var(--border-subtle)]/70 text-[10px] text-[var(--text-muted)]">
                            <tr>
                              <th className="py-1 pr-2 font-medium">
                                {t('common:pairModal.colAirline')}
                              </th>
                              <th className="py-1 px-2 text-right font-medium">
                                {t('common:pairModal.metricFlightsPerWeek')}
                              </th>
                              <th className="py-1 px-2 text-right font-medium">
                                {t('common:pairModal.metricWeeklyCapacity')}
                              </th>
                              <th className="py-1 px-2 text-right font-medium">
                                {t('common:pairModal.metricCapacityShare')}
                              </th>
                              <th className="py-1 px-2 text-right font-medium">
                                {isRealtime
                                  ? t('common:realtime.analytics.metricPassengerLoadRolling7d')
                                  : t('common:pairModal.metricPassengerLoad')}
                              </th>
                              <th className="py-1 pl-2 text-right font-medium">
                                {t('common:pairModal.metricMarketShare')}
                              </th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-[var(--border-subtle)]/40 font-mono tabular-nums">
                            {activeCorridorSummary.byAirline.map((row) => (
                              <tr key={row.airlineId} data-testid={`pair-airline-row-${row.airlineId}`}>
                                <td className="py-1.5 pr-2 font-sans">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <span className="truncate font-medium text-[var(--text-primary)]">
                                      {row.airlineName}
                                    </span>
                                    <StatusBadge
                                      tone={
                                        row.relationship === 'own'
                                          ? 'success'
                                          : row.relationship === 'partner'
                                            ? 'info'
                                            : 'neutral'
                                      }
                                      label={
                                        row.relationship === 'own'
                                          ? t('common:map.relOwn')
                                          : row.relationship === 'partner'
                                            ? t('common:map.relPartner')
                                            : t('common:map.relRival')
                                      }
                                    />
                                  </div>
                                  {(() => {
                                    const rowPos = isV1Positioning
                                      ? positioningByAirlineId.get(row.airlineId)
                                      : undefined;
                                    return rowPos ? (
                                      <div className="mt-1">
                                        <PublicCarrierPositioningPills
                                          positioning={rowPos}
                                          locale={locale}
                                          compact
                                          testId={`pair-overview-positioning-${row.airlineId}`}
                                        />
                                      </div>
                                    ) : null;
                                  })()}
                                </td>
                                <td className="py-1.5 px-2 text-right text-[var(--text-primary)]">
                                  {row.weeklyFlights}×/wk
                                </td>
                                <td className="py-1.5 px-2 text-right text-[var(--text-primary)]">
                                  {formatIntegerCount(row.weeklySeatCapacity, locale)}
                                </td>
                                <td className="py-1.5 px-2 text-right text-[var(--text-secondary)]">
                                  {row.capacityShareBps !== null
                                    ? formatBpsPercent(row.capacityShareBps, locale)
                                    : '—'}
                                </td>
                                <td className="py-1.5 px-2 text-right text-[var(--text-secondary)]">
                                  {row.lastWeekBoardedPassengers !== null &&
                                  row.lastWeekOfferedSeats !== null
                                    ? `${formatIntegerCount(row.lastWeekBoardedPassengers, locale)} (${formatBpsPercent(row.lastWeekLoadFactorBps, locale)})`
                                    : '—'}
                                </td>
                                <td className="py-1.5 pl-2 text-right text-[var(--text-primary)]">
                                  {row.odMarketShareBps !== null
                                    ? formatBpsPercent(row.odMarketShareBps, locale)
                                    : '—'}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                )}

                {/* My Flights on Pair: Own Summary Card (Capacity, Load, Market Share, Income, Cost, Profit, Margin) */}
                {activeCorridorSummary &&
                  (detail.totals.ownAirlineActive ||
                    activeCorridorSummary.ownSummary.weeklyFlights > 0 ||
                    activeCorridorSummary.ownSummary.lastWeekRevenueCents !== null) && (
                    <div
                      data-testid="pair-own-summary-card"
                      className="space-y-2 rounded-[5px] border border-[var(--accent-border)] bg-[var(--accent-soft)]/25 p-3"
                    >
                      <h3 className="text-xs font-semibold text-[var(--text-primary)]">
                        {t('common:pairModal.ownSummaryTitle')}
                      </h3>
                      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 text-[11px]">
                        <div className="rounded border border-[var(--border-subtle)]/70 bg-[var(--bg-surface)] px-2.5 py-1.5">
                          <div className="text-[10px] text-[var(--text-secondary)]">
                            {t('common:pairModal.metricFlightsAndCapacity')}
                          </div>
                          <div className="font-mono text-xs font-semibold text-[var(--text-primary)] tabular-nums">
                            {activeCorridorSummary.ownSummary.weeklyFlights}×/wk ·{' '}
                            {formatIntegerCount(
                              activeCorridorSummary.ownSummary.weeklySeatCapacity,
                              locale,
                            )}{' '}
                            {t('common:pairModal.seatsPerWeekShort')}
                          </div>
                        </div>
                        <div className="rounded border border-[var(--border-subtle)]/70 bg-[var(--bg-surface)] px-2.5 py-1.5">
                          <div className="text-[10px] text-[var(--text-secondary)]">
                            {isRealtime
                              ? t('common:realtime.analytics.metricPassengerLoadRolling7d')
                              : t('common:pairModal.metricPassengerLoad')}
                          </div>
                          <div className="font-mono text-xs font-semibold text-[var(--text-primary)] tabular-nums">
                            {activeCorridorSummary.ownSummary.lastWeekBoardedPassengers !== null &&
                            activeCorridorSummary.ownSummary.lastWeekOfferedSeats !== null
                              ? `${formatIntegerCount(activeCorridorSummary.ownSummary.lastWeekBoardedPassengers, locale)} / ${formatIntegerCount(activeCorridorSummary.ownSummary.lastWeekOfferedSeats, locale)} (${formatBpsPercent(activeCorridorSummary.ownSummary.lastWeekLoadFactorBps, locale)})`
                              : '—'}
                          </div>
                        </div>
                        <div className="rounded border border-[var(--border-subtle)]/70 bg-[var(--bg-surface)] px-2.5 py-1.5">
                          <div className="text-[10px] text-[var(--text-secondary)]">
                            {t('common:pairModal.metricMyMarketShare')}
                          </div>
                          <div className="font-mono text-xs font-semibold text-[var(--text-primary)] tabular-nums">
                            {activeCorridorSummary.ownSummary.odMarketShareBps !== null
                              ? formatBpsPercent(
                                  activeCorridorSummary.ownSummary.odMarketShareBps,
                                  locale,
                                )
                              : '—'}{' '}
                            <span className="text-[10px] font-normal text-[var(--text-secondary)]">
                              (
                              {t('common:pairModal.capShareInline', {
                                share:
                                  activeCorridorSummary.ownSummary.capacityShareBps !== null
                                    ? formatBpsPercent(
                                        activeCorridorSummary.ownSummary.capacityShareBps,
                                        locale,
                                      )
                                    : '—',
                              })}
                              )
                            </span>
                          </div>
                        </div>
                        <div className="rounded border border-[var(--border-subtle)]/70 bg-[var(--bg-surface)] px-2.5 py-1.5">
                          <div className="text-[10px] text-[var(--text-secondary)]">
                            {t('common:pairModal.metricIncome')}
                          </div>
                          <div className="font-mono text-xs font-semibold text-[var(--text-primary)] tabular-nums">
                            {activeCorridorSummary.ownSummary.lastWeekRevenueCents !== null
                              ? formatDecimalCentsString(
                                  activeCorridorSummary.ownSummary.lastWeekRevenueCents,
                                  locale,
                                )
                              : '—'}
                          </div>
                        </div>
                        <div className="rounded border border-[var(--border-subtle)]/70 bg-[var(--bg-surface)] px-2.5 py-1.5">
                          <div className="text-[10px] text-[var(--text-secondary)]">
                            {t('common:pairModal.metricOperatingCost')}
                          </div>
                          <div className="font-mono text-xs font-semibold text-[var(--text-primary)] tabular-nums">
                            {activeCorridorSummary.ownSummary.lastWeekOperatingCostCents !== null
                              ? formatDecimalCentsString(
                                  activeCorridorSummary.ownSummary.lastWeekOperatingCostCents,
                                  locale,
                                )
                              : '—'}
                          </div>
                        </div>
                        <div className="rounded border border-[var(--border-subtle)]/70 bg-[var(--bg-surface)] px-2.5 py-1.5">
                          <div className="text-[10px] text-[var(--text-secondary)]">
                            {t('common:pairModal.metricProfit')}
                          </div>
                          <div
                            className={`font-mono text-xs font-semibold tabular-nums ${
                              activeCorridorSummary.ownSummary.lastWeekContributionCents !== null &&
                              parseDecimalBigInt(
                                activeCorridorSummary.ownSummary.lastWeekContributionCents,
                              ) < 0n
                                ? 'text-[#FCA5A5]'
                                : 'text-[#A7DFBF]'
                            }`}
                          >
                            {activeCorridorSummary.ownSummary.lastWeekContributionCents !== null
                              ? formatDecimalCentsString(
                                  activeCorridorSummary.ownSummary.lastWeekContributionCents,
                                  locale,
                                )
                              : '—'}
                          </div>
                        </div>
                        <div className="rounded border border-[var(--border-subtle)]/70 bg-[var(--bg-surface)] px-2.5 py-1.5 sm:col-span-2">
                          <div className="text-[10px] text-[var(--text-secondary)]">
                            {t('common:pairModal.metricProfitMargin')}
                          </div>
                          <div className="font-mono text-xs font-semibold text-[var(--text-primary)] tabular-nums">
                            {formatSignedMarginBps(
                              activeCorridorSummary.ownSummary.lastWeekProfitMarginBps,
                              locale,
                            )}
                          </div>
                        </div>
                      </div>
                    </div>
                  )}

                {/* Directional Demand & Share */}
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {(
                    [
                      {
                        dir: 'A_TO_B' as const,
                        label: `${detail.airportA.iataCode} → ${detail.airportB.iataCode}`,
                        curve: detail.demandAtoB,
                        shares: detail.marketShare.aToB,
                      },
                      {
                        dir: 'B_TO_A' as const,
                        label: `${detail.airportB.iataCode} → ${detail.airportA.iataCode}`,
                        curve: detail.demandBtoA,
                        shares: detail.marketShare.bToA,
                      },
                    ] as const
                  )
                    .filter((item) => directionFilter === 'both' || directionFilter === item.dir)
                    .map((item) => {
                      const offsetText = `UTC${formatFixedUtcOffset(asUtcOffsetMinutes(item.curve.originUtcOffsetMinutes))}`;
                      return (
                        <div
                          key={item.dir}
                          className="space-y-2 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3"
                        >
                          <div className="flex items-center justify-between">
                            <span className="font-mono font-semibold text-[var(--accent)]">
                              {item.label}
                            </span>
                            <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
                              {t('common:pairModal.weeklyDemandInline', {
                                demand: formatIntegerCount(item.curve.weeklyPotentialDemand, locale),
                              })}
                            </span>
                          </div>
                          <div className="text-[10px] text-[var(--text-secondary)]">
                            {t('common:pairModal.originLocalTimeLabel', { offset: offsetText })}
                          </div>

                          <div className="border-t border-[var(--border-subtle)]/70 pt-2">
                            <div className="mb-1 text-[11px] font-medium text-[var(--text-secondary)]">
                              {isRealtime
                                ? t('common:realtime.analytics.odShareRolling7dTitle')
                                : detail.marketShare.latestWeekIndex !== null
                                  ? t('common:pairModal.odShareWeekTitle', {
                                      week: detail.marketShare.latestWeekIndex + 1,
                                    })
                                  : t('common:pairModal.odShareUnavailable')}
                            </div>
                            {item.shares.length === 0 ? (
                              <p className="text-[11px] text-[var(--text-muted)]">
                                {t('common:pairModal.noCompletedTripsYet')}
                              </p>
                            ) : (
                              <div className="space-y-1">
                                {item.shares.map((sh) => (
                                  <div
                                    key={sh.airlineId}
                                    className="flex items-center justify-between text-[11px]"
                                  >
                                    <span className="truncate text-[var(--text-primary)]">
                                      {sh.airlineName}
                                    </span>
                                    <span className="font-mono text-[var(--text-secondary)] tabular-nums">
                                      {formatBpsPercent(sh.marketShareBps, locale)}
                                    </span>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                </div>

                {/* Endpoint Airfield Quick Summary */}
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  {[detail.airportA, detail.airportB].map((ap) => (
                    <div
                      key={ap.id}
                      className="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5 text-[11px]"
                    >
                      <div className="flex items-center gap-1.5 font-mono font-semibold text-[var(--text-primary)]">
                        <AirfieldElevationIcon
                          airport={ap}
                          locale={locale}
                          size={13}
                          testId={`pair-airport-elevation-icon-${ap.iataCode}`}
                        />
                        <span>
                          {ap.iataCode} · {ap.city}
                        </span>
                      </div>
                      <div className="mt-1 text-[var(--text-secondary)] tabular-nums">
                        {formatIntegerCount(ap.longestRunwayMeters, locale)} m ·{' '}
                        {formatIntegerCount(ap.elevationMeters, locale)} m · {ap.movementsPerHour}/60m ·{' '}
                        UTC{formatFixedUtcOffset(asUtcOffsetMinutes(ap.utcOffsetMinutes))}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {activeTab === 'own' && (
              <div className="space-y-3" data-testid="pair-own-panel">
                {unifiedOwnFlightRows.length === 0 ? (
                  <p
                    data-testid="pair-own-flights-empty"
                    className="py-3 text-xs text-[var(--text-secondary)]"
                  >
                    {t('common:pairModal.noFlightsInView')}
                  </p>
                ) : (
                  <div className="overflow-x-auto rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)]">
                    <table
                      data-testid="pair-own-flights-table"
                      className="w-full min-w-[820px] text-left text-[11px]"
                    >
                      <thead className="border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[10px] text-[var(--text-muted)]">
                        <tr>
                          <th className="px-2.5 py-2">{t('common:flightLine.colFlightNumber')}</th>
                          <th className="px-2.5 py-2">{t('common:flightLine.colLeg')}</th>
                          <th className="px-2.5 py-2">{t('common:flightLine.colSchedule')}</th>
                          <th className="px-2.5 py-2">{t('common:flightLine.colModel')}</th>
                          <th className="px-2.5 py-2">{t('common:flightLine.colWeeklyCycles')}</th>
                          <th className="px-2.5 py-2">{t('common:flightLine.colFare')}</th>
                          <th className="px-2.5 py-2 text-right">
                            {isRealtime
                              ? t('common:realtime.analytics.colCapacityLoadRolling7d')
                              : t('common:routes.colCapacityLoad')}
                          </th>
                          <th className="px-2.5 py-2 text-right">
                            {isRealtime
                              ? t('common:realtime.analytics.colFinancialsRolling7d')
                              : t('common:routes.colFinancials')}
                          </th>
                          <th className="px-2.5 py-2 text-right">
                            {t('common:flightLine.colActions')}
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--border-subtle)]/60">
                        {unifiedOwnFlightRows.map((row) => {
                          const isExpanded = Boolean(expandedOwnFlightIds[row.serviceId]);
                          const activeRowCabins = deriveActiveCabinsFromScheduledSeats(
                            row.scheduledWeeklySeatsByCabin,
                          );
                          const fareDisplay = formatCompactCabinFaresDisplay(
                            row.fareCents,
                            row.cabinFaresCents,
                            locale,
                            activeRowCabins,
                          );
                          const fareTooltip = fareDisplay.isMultiClass
                            ? fareDisplay.entries
                                .map(
                                  (e) =>
                                    `${t(`common:cabin.commercialClasses.${e.cabin}`)}: ${e.formatted}`,
                                )
                                .join(' · ')
                            : undefined;
                          const fin = row.ownLastWeekFinancials;
                          const marginBps = fin
                            ? computeProfitMarginBps(fin.legRevenueCents, fin.legContributionCents)
                            : null;
                          const contribBig = fin ? parseDecimalBigInt(fin.legContributionCents) : null;

                          return (
                            <Fragment key={row.rowKey}>
                              <tr
                                data-testid={`pair-own-flight-row-${row.serviceId}`}
                                aria-expanded={isExpanded}
                                onClick={(e) => {
                                  if (
                                    (e.target as HTMLElement | null)?.closest(
                                      'button, a, input, select, textarea',
                                    )
                                  ) {
                                    return;
                                  }
                                  toggleOwnFlightExpand(row.serviceId);
                                }}
                                className={`cursor-pointer hover:bg-[var(--bg-surface-hover)]/40 ${
                                  isExpanded ? 'bg-[var(--bg-surface-hover)]/25' : ''
                                }`}
                              >
                                {/* Flight # (+ expand chevron, R×/day & wave times) */}
                                <td className="px-2.5 py-2 align-top">
                                  <div className="flex flex-wrap items-center gap-1">
                                    <button
                                      type="button"
                                      data-testid={`flight-cabin-toggle-${row.serviceId}`}
                                      aria-expanded={isExpanded}
                                      aria-label={t('common:cabinBreakdown.toggleRowAria', {
                                        flight: row.flightNumber,
                                      })}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        toggleOwnFlightExpand(row.serviceId);
                                      }}
                                      className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-[10px] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]"
                                    >
                                      {isExpanded ? '▾' : '▸'}
                                    </button>
                                    <span className="font-mono font-bold text-[var(--text-primary)]">
                                      {row.flightNumber}
                                    </span>
                                    {row.runIndex !== null && (
                                      <span className="rounded border border-[var(--accent)]/45 bg-[var(--accent-soft)] px-1 py-0.5 font-mono text-[9px] font-semibold text-[var(--text-primary)]">
                                        {t('common:flightLine.waveRunBadge', {
                                          n: row.runIndex + 1,
                                        })}
                                      </span>
                                    )}
                                    {row.repeatsPerDay > 1 && (
                                      <span className="rounded border border-[var(--accent)]/50 bg-[var(--accent-soft)] px-1 py-0.5 font-mono text-[9px] font-semibold text-[var(--text-primary)]">
                                        {t('common:flightLine.repeatsBadgeShort', {
                                          count: row.repeatsPerDay,
                                        })}
                                      </span>
                                    )}
                                    {row.isQueuedOnly && (
                                      <StatusBadge tone="info" label={t('common:map.relQueuedOwn')} />
                                    )}
                                    {row.lifecycle === 'discontinuing' && (
                                      <StatusBadge
                                        tone="warning"
                                        label={t('common:lifecycle.discontinuing')}
                                      />
                                    )}
                                  </div>
                                  {row.waveTimesText && (
                                    <div className="mt-0.5 pl-5 font-mono text-[9px] text-[var(--text-muted)] tabular-nums">
                                      {row.waveTimesText}
                                    </div>
                                  )}
                                </td>

                                {/* Origin -> Dest */}
                                <td className="px-2.5 py-2 align-top font-mono font-semibold text-[var(--accent)] whitespace-nowrap">
                                  {row.originIata} → {row.destinationIata}
                                </td>

                                {/* Dep -> Arr */}
                                <td className="px-2.5 py-2 align-top font-mono text-[var(--text-primary)] whitespace-nowrap tabular-nums">
                                  <div>
                                    {row.depTimeLabel} → {row.arrTimeLabel}
                                  </div>
                                  {row.blockMinutes !== null && (
                                    <div className="text-[9px] text-[var(--text-muted)]">
                                      {formatDurationMinutes(row.blockMinutes)}
                                    </div>
                                  )}
                                </td>

                                {/* Aircraft Model */}
                                <td className="px-2.5 py-2 align-top text-[var(--text-primary)]">
                                  <div className="max-w-[120px] truncate font-medium">
                                    {row.aircraftModelLabel}
                                  </div>
                                </td>

                                {/* Mon..Sun Tail-Assignment Strip */}
                                <td className="px-2.5 py-2 align-top">
                                  <div className="flex flex-wrap items-center gap-0.5">
                                    {DAY_KEYS.map((dayKey, dayIdx) => {
                                      const isActive = row.activeWeekdays.includes(dayIdx);
                                      if (!isActive) {
                                        return (
                                          <span
                                            key={dayKey}
                                            title={`${t(`common:schedule.weekdays.${dayKey}`)}: —`}
                                            className="inline-flex h-5 w-6 items-center justify-center rounded border border-[var(--border-subtle)]/35 bg-[var(--bg-canvas)]/30 text-[9px] text-[var(--text-muted)] opacity-45"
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
                                            data-testid={`pair-own-cycle-pill-${row.serviceId}-${dayKey}`}
                                            title={`${t(`common:schedule.weekdays.${dayKey}`)}: ${owner.label}`}
                                            className={`inline-flex h-5 min-w-[1.8rem] flex-col items-center justify-center rounded border px-1 text-[8px] font-semibold leading-none ${
                                              owner.kind === 'planned'
                                                ? 'border-dashed border-[#38BDF8] bg-[#0EA5E9]/20 text-[#BAE6FD]'
                                                : 'border-[#3B82F6]/70 bg-[#3B82F6]/20 text-[#BFDBFE]'
                                            }`}
                                          >
                                            <span>{t(`common:schedule.weekdays.${dayKey}`)}</span>
                                            <span className="max-w-[2.6rem] truncate text-[7px] opacity-85">
                                              {owner.label.replace(/^AC_/, '')}
                                            </span>
                                          </span>
                                        );
                                      }
                                      return (
                                        <span
                                          key={dayKey}
                                          data-testid={`pair-own-cycle-pill-${row.serviceId}-${dayKey}`}
                                          title={`${t(`common:schedule.weekdays.${dayKey}`)}: ${t('common:flightLine.noPlaneShort')}`}
                                          className="inline-flex h-5 w-6 flex-col items-center justify-center rounded border border-dashed border-[#F59E0B]/70 bg-[#F59E0B]/10 text-[8px] font-semibold leading-none text-[#FDE68A]"
                                        >
                                          <span>{t(`common:schedule.weekdays.${dayKey}`)}</span>
                                          <span>○</span>
                                        </span>
                                      );
                                    })}
                                  </div>
                                </td>

                                {/* Cabin Fare(s) — active cabins when assigned, all 4 when unassigned */}
                                <td className="px-2.5 py-2 align-top font-mono text-[var(--text-primary)] whitespace-nowrap tabular-nums">
                                  <div
                                    data-testid={`pair-own-fare-${row.serviceId}`}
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
                                          data-testid={`pair-own-fare-${row.serviceId}-${entry.cabin}`}
                                          className="flex items-center gap-1.5 text-[10px] leading-tight"
                                        >
                                          <span className="inline-block min-w-[2.2rem] font-sans text-[9px] font-semibold text-[var(--text-secondary)]">
                                            {t(`common:cabin.shortLabels.${entry.cabin}`)}
                                          </span>
                                          <span>{entry.formatted}</span>
                                        </div>
                                      ))
                                    ) : (
                                      <span>{fareDisplay.compactText}</span>
                                    )}
                                  </div>
                                </td>

                                {/* Flights/wk, Seats/wk & Last-Week Load */}
                                <td className="px-2.5 py-2 align-top text-right font-mono whitespace-nowrap tabular-nums">
                                  <div className="text-[var(--text-primary)]">
                                    {row.weeklyFlights}×/wk ·{' '}
                                    {formatIntegerCount(row.weeklySeats, locale)}{' '}
                                    <span className="text-[9px] text-[var(--text-muted)]">
                                      {t('common:pairModal.seatsPerWeekShort')}
                                    </span>
                                  </div>
                                  <div className="text-[10px] text-[var(--text-secondary)]">
                                    {row.lastWeekTraffic
                                      ? `${formatIntegerCount(row.lastWeekTraffic.boardedPassengers, locale)} (${formatBpsPercent(row.lastWeekTraffic.loadFactorBps, locale)})`
                                      : '—'}
                                  </div>
                                </td>

                                {/* Income, Cost, Profit + Margin % (3 stacked lines, P1-1.7a) */}
                                <td
                                  data-testid={`pair-own-financials-${row.serviceId}`}
                                  className="px-2.5 py-2 align-top text-right font-mono whitespace-nowrap tabular-nums"
                                >
                                  {fin && contribBig !== null ? (
                                    <div className="flex flex-col items-end gap-0.5 text-[10px] leading-tight">
                                      <div
                                        data-testid={`pair-own-fin-income-${row.serviceId}`}
                                        className="text-[var(--text-secondary)]"
                                      >
                                        {t('common:pairModal.incomeShort')}{' '}
                                        <span className="text-[var(--text-primary)]">
                                          {formatDecimalCentsString(fin.legRevenueCents, locale)}
                                        </span>
                                      </div>
                                      <div
                                        data-testid={`pair-own-fin-cost-${row.serviceId}`}
                                        className="text-[var(--text-secondary)]"
                                      >
                                        {t('common:pairModal.costShort')}{' '}
                                        <span>
                                          {formatDecimalCentsString(
                                            fin.legOperatingCostCents,
                                            locale,
                                          )}
                                        </span>
                                      </div>
                                      <div
                                        data-testid={`pair-own-fin-profit-${row.serviceId}`}
                                        className={`font-semibold ${
                                          contribBig < 0n ? 'text-[#FCA5A5]' : 'text-[#A7DFBF]'
                                        }`}
                                      >
                                        {t('common:pairModal.profitShort')}{' '}
                                        {formatDecimalCentsString(fin.legContributionCents, locale)}{' '}
                                        <span className="text-[9px] font-normal text-[var(--text-secondary)]">
                                          ({formatSignedMarginBps(marginBps, locale)})
                                        </span>
                                      </div>
                                    </div>
                                  ) : (
                                    <span className="text-[var(--text-muted)]">—</span>
                                  )}
                                </td>

                                {/* Single Edit Button (click isolated from row expand) */}
                                <td className="px-2.5 py-2 align-top text-right">
                                  <button
                                    type="button"
                                    data-testid={`pair-own-edit-${row.serviceId}`}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      openFlightLineEditor({
                                        flightLineId: row.flightLineId,
                                        initialServiceId: row.serviceId,
                                        initialBaseId: row.originId,
                                        initialDestinationId: row.destinationId,
                                        initialStep: 1,
                                      });
                                      onClose();
                                    }}
                                    className="rounded border border-[var(--accent)]/60 bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-semibold text-[var(--text-primary)] hover:brightness-110"
                                  >
                                    {t('common:actions.edit')}
                                  </button>
                                </td>
                              </tr>
                              {isExpanded && (
                                <tr
                                  data-testid={`pair-own-flight-breakdown-row-${row.serviceId}`}
                                  className="bg-[var(--bg-surface)]/35"
                                >
                                  <td colSpan={9} className="px-2.5 py-2">
                                    <FlightCabinBreakdownPanel
                                      serviceId={row.serviceId}
                                      isRealtime={isRealtime}
                                      isOwn
                                      locale={locale}
                                      fareCents={row.fareCents}
                                      cabinFaresCents={row.cabinFaresCents}
                                      scheduledWeeklySeatsTotal={row.weeklySeats}
                                      scheduledWeeklySeatsByCabin={row.scheduledWeeklySeatsByCabin}
                                      traffic={row.lastWeekTraffic}
                                      ownFinancials={row.ownLastWeekFinancials}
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
              </div>
            )}

            {activeTab === 'partners' && (
              <div className="space-y-2" data-testid="pair-partners-panel">
                <p className="text-[11px] text-[var(--text-secondary)]">
                  {t('common:pairModal.readOnlyPublicNotice')}
                </p>
                {renderPatternList(partnerPatterns, false)}
              </div>
            )}

            {activeTab === 'competition' && (
              <div className="space-y-2" data-testid="pair-competition-panel">
                <p className="text-[11px] text-[var(--text-secondary)]">
                  {t('common:pairModal.readOnlyPublicNotice')}
                </p>
                {renderPatternList(rivalPatterns, true)}
              </div>
            )}
          </>
        )}
      </div>

      {/* Footer */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-3">
        <button
          type="button"
          data-testid="single-pair-create-service-btn"
          onClick={() => {
            onOpenCreateService(airportAId, airportBId);
          }}
          className="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
        >
          {t('common:airportModal.createServiceAction')}
        </button>

        <button
          type="button"
          data-testid="single-pair-open-schedule-btn"
          onClick={() => {
            const preferredServiceIds = ownServices.map((s) => s.serviceId);
            if (onOpenInSchedule) {
              onOpenInSchedule(airportAId, airportBId, {
                directionFilter,
                preferredServiceIds,
              });
            } else {
              openFlightLineEditor({
                initialServiceId: preferredServiceIds[0] ?? null,
                initialBaseId: airportAId,
                initialDestinationId: airportBId,
                initialStep: 1,
              });
              onClose();
            }
          }}
          className="at-accent-btn rounded-[5px] px-4 py-1.5 text-xs font-semibold transition"
        >
          {t('common:pairModal.openInScheduleAction')}
        </button>
      </div>
    </GameDialog>
  );
}

export function SinglePairModal(props: SinglePairModalProps) {
  if (!props.open || !props.airportAId || !props.airportBId) {
    return null;
  }
  return (
    <SinglePairModalInner
      {...props}
      airportAId={props.airportAId}
      airportBId={props.airportBId}
    />
  );
}
