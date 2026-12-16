import {
  asAirportId,
  asBatchId,
  asCommandId,
  type PublicAirportView,
  type ServiceId,
  type ThroughServiceId,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ApiClientError,
  useAirportsQuery,
  useFleetQuery,
  usePlanProjectionQuery,
  useReportsQuery,
  useRoutesQuery,
  useSubmitCommandBatchMutation,
} from '../api/index.js';
import { GameDialog } from '../components/GameDialog.js';
import {
  AssignedAircraftChips,
  RouteCoverageStrip,
} from '../components/RouteCoverageStrip.js';
import { PanelCard, StatusBadge } from '../components/UiPrimitives.js';
import {
  formatBpsPercent,
  formatDecimalCentsString,
  parseDecimalBigInt,
} from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import { useAppStore } from '../state/useAppStore.js';
import {
  findPendingSchedulePlanForCommittedTail,
  resolveEffectiveOwnServicesFromPlans,
} from './pendingPlanCompiler.js';
import {
  computeServicesSevenDayCoverage,
  estimateBlockMinutes,
  estimateDistanceMeters,
  type AircraftScheduleSnapshotForCoverage,
  type ServiceAircraftAssignmentChip,
} from './scheduleHelpers.js';
import { getLatestOwnServiceTraffic } from './workspaceMetrics.js';

export interface RoutesPortfolioScreenProps {
  readonly world: WorldSummaryResponse;
  readonly locale: SupportedLocale;
  readonly onOpenQueuedPlans?: () => void;
}

type PortfolioStatusFilter =
  | 'all'
  | 'active'
  | 'unassigned'
  | 'queued'
  | 'closing'
  | 'discontinued';
type PortfolioSortKey = 'route' | 'frequency' | 'fare' | 'loadFactor' | 'contribution';

interface PortfolioServiceRow {
  readonly id: ServiceId;
  readonly originId: string;
  readonly destinationId: string;
  readonly originIata: string;
  readonly destinationIata: string;
  readonly originCity: string;
  readonly destinationCity: string;
  readonly originUtcOffsetMinutes: number;
  readonly statusKind: 'active' | 'queued' | 'closing' | 'discontinued';
  readonly weeklyFrequency: number;
  readonly dayCounts: readonly [number, number, number, number, number, number, number];
  readonly assignedChips: readonly ServiceAircraftAssignmentChip[];
  readonly assignedLabels: readonly string[];
  readonly fareCents: string;
  readonly maxBoardedPassengers: number | null;
  readonly loadFactorBps: number | null;
  readonly lastWeekRevenueCents: string | null;
  readonly lastWeekCostCents: string | null;
  readonly lastWeekContributionCents: string | null;
  readonly isQueuedOnly: boolean;
  readonly hasPendingUpdate: boolean;
}

const PORTFOLIO_ROW_HEIGHT_PX = 64;
const PORTFOLIO_VIEWPORT_HEIGHT_PX = 540;
const PORTFOLIO_VISIBLE_ROWS = Math.ceil(PORTFOLIO_VIEWPORT_HEIGHT_PX / PORTFOLIO_ROW_HEIGHT_PX);
const PORTFOLIO_OVERSCAN_ROWS = 8;
const PORTFOLIO_VIRTUALIZE_THRESHOLD = 80;

export function RoutesPortfolioScreen({
  world,
  locale,
  onOpenQueuedPlans,
}: RoutesPortfolioScreenProps) {
  const { t } = useTranslation('common');
  const openScheduleWithIntent = useAppStore((s) => s.openScheduleWithIntent);
  const openCreateServiceModal = useAppStore((s) => s.openCreateServiceModal);
  const openMultiAircraftModal = useAppStore((s) => s.openMultiAircraftModal);
  const setLastError = useAppStore((s) => s.setLastError);

  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<PortfolioStatusFilter>('all');
  const [sortBy, setSortBy] = useState<PortfolioSortKey>('route');
  const [scrollRow, setScrollRow] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [editingFareRow, setEditingFareRow] = useState<PortfolioServiceRow | null>(null);
  const [fareEditDollars, setFareEditDollars] = useState('');
  const [fareEditCap, setFareEditCap] = useState('');
  const seqRef = useRef(1);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  const airportsQuery = useAirportsQuery(world.worldId, world.stateVersion);
  const fleetQuery = useFleetQuery(world.worldId, world.stateVersion);
  const routesQuery = useRoutesQuery(world.worldId, world.stateVersion, 'own');
  const planProjectionQuery = usePlanProjectionQuery(
    world.worldId,
    world.stateVersion,
    world.planQueueRevision ?? 0,
  );
  const reportsQuery = useReportsQuery(world.worldId, world.stateVersion);
  const submitMutation = useSubmitCommandBatchMutation(world.worldId);

  const airportById = useMemo(() => {
    const map = new Map<string, PublicAirportView>();
    for (const ap of airportsQuery.data?.airports ?? []) {
      map.set(ap.id, ap);
    }
    return map;
  }, [airportsQuery.data?.airports]);

  // Latest completed week's settled own per-service traffic & contribution (never forecast estimates)
  const latestTrafficSummary = useMemo(
    () => getLatestOwnServiceTraffic(reportsQuery.data?.weeklyReports ?? []),
    [reportsQuery.data?.weeklyReports],
  );

  const latestTrafficByServiceId = useMemo(() => {
    const map = new Map<
      string,
      {
        readonly loadFactorBps: number | null;
        readonly legRevenueCents: string;
        readonly legOperatingCostCents: string;
        readonly legContributionCents: string;
      }
    >();
    for (const entry of latestTrafficSummary.items) {
      map.set(entry.serviceId, {
        loadFactorBps: entry.loadFactorBps,
        legRevenueCents: entry.legRevenueCents,
        legOperatingCostCents: entry.legOperatingCostCents,
        legContributionCents: entry.legContributionCents,
      });
    }
    return map;
  }, [latestTrafficSummary.items]);

  const effectiveOwnNetwork = useMemo(
    () =>
      resolveEffectiveOwnServicesFromPlans({
        committedServices: routesQuery.data?.services ?? [],
        committedThroughServices: routesQuery.data?.throughServices ?? [],
        pendingPlans: planProjectionQuery.data?.pendingPlans ?? [],
        airlineId: world.playerAirlineId,
      }),
    [
      planProjectionQuery.data?.pendingPlans,
      routesQuery.data?.services,
      routesQuery.data?.throughServices,
      world.playerAirlineId,
    ],
  );

  const aircraftSchedulesForCoverage = useMemo<
    readonly AircraftScheduleSnapshotForCoverage[]
  >(() => {
    const pendingPlans = planProjectionQuery.data?.pendingPlans ?? [];
    const fleet = (fleetQuery.data?.fleet ?? []).filter((ac) => ac.lifecycle !== 'sold');
    const plannedFleet = planProjectionQuery.data?.plannedFleet ?? [];
    const list: AircraftScheduleSnapshotForCoverage[] = [];

    for (const ac of fleet) {
      const pendingMatch = findPendingSchedulePlanForCommittedTail(ac.id, pendingPlans);
      const latestRev =
        ac.pendingRevisions[ac.pendingRevisions.length - 1] ?? ac.activeRevision;
      const rotations = pendingMatch
        ? pendingMatch.rotations
        : (latestRev?.rotations ?? []);
      list.push({
        chipKey: ac.id,
        kind: 'committed',
        aircraftId: ac.id,
        label: ac.id,
        isQueued: Boolean(pendingMatch),
        rotations,
      });
    }

    for (const pf of plannedFleet) {
      list.push({
        chipKey: `planned:${pf.planningKey}`,
        kind: 'planned',
        planningKey: pf.planningKey,
        batchRef: pf.batchRef,
        label: pf.batchRef,
        isQueued: true,
        rotations: pf.plannedScheduleRevision?.rotations ?? [],
      });
    }

    return list;
  }, [
    fleetQuery.data?.fleet,
    planProjectionQuery.data?.pendingPlans,
    planProjectionQuery.data?.plannedFleet,
  ]);

  // Map contiguous leg pairs (svcA -> svcB) to intermediate dwell minutes from effective rotations
  const throughDwellByLegChain = useMemo(() => {
    const map = new Map<string, readonly number[]>();
    const allRotations = aircraftSchedulesForCoverage.flatMap((snap) => snap.rotations);
    for (const rot of allRotations) {
      for (let start = 0; start < rot.legs.length; start += 1) {
        const legIds: string[] = [];
        const dwells: number[] = [];
        for (let end = start; end < rot.legs.length; end += 1) {
          const leg = rot.legs[end];
          if (!leg) break;
          legIds.push(leg.serviceId);
          if (legIds.length >= 2) {
            const key = legIds.join('|');
            if (!map.has(key)) {
              map.set(key, [...dwells]);
            }
          }
          dwells.push(leg.dwellAfterArrivalMinutes);
        }
      }
    }
    return map;
  }, [aircraftSchedulesForCoverage]);

  const rows: readonly PortfolioServiceRow[] = useMemo(() => {
    const blockMinutesByServiceId = new Map<string, number>();
    for (const svc of effectiveOwnNetwork.services) {
      const orig = airportById.get(svc.originId);
      const dest = airportById.get(svc.destinationId);
      if (orig && dest) {
        blockMinutesByServiceId.set(
          svc.id,
          estimateBlockMinutes(estimateDistanceMeters(orig, dest), 830),
        );
      }
    }

    const minTurnaroundByChipKey = new Map<string, number>();
    const typeMap = new Map(
      (fleetQuery.data?.aircraftTypes ?? []).map((at) => [at.id, at.turnaroundMinutes] as const),
    );
    for (const ac of fleetQuery.data?.fleet ?? []) {
      minTurnaroundByChipKey.set(ac.id, typeMap.get(ac.typeId) ?? 30);
    }
    for (const pf of planProjectionQuery.data?.plannedFleet ?? []) {
      minTurnaroundByChipKey.set(`planned:${pf.planningKey}`, typeMap.get(pf.typeId) ?? 30);
    }

    const coverageByServiceId = computeServicesSevenDayCoverage({
      services: effectiveOwnNetwork.services,
      aircraftSchedules: aircraftSchedulesForCoverage,
      airportById,
      blockMinutesByServiceId,
      minTurnaroundByChipKey,
    });

    return effectiveOwnNetwork.services.map((svc) => {
      const orig = airportById.get(svc.originId);
      const dest = airportById.get(svc.destinationId);
      const statusKind = svc.isQueuedOnly
        ? 'queued'
        : svc.lifecycle === 'active'
          ? 'active'
          : svc.lifecycle === 'discontinuing'
            ? 'closing'
            : 'discontinued';
      const cov = coverageByServiceId.get(svc.id);
      const dayCounts = cov?.dayCounts ?? [0, 0, 0, 0, 0, 0, 0];
      const weeklyFrequency = cov?.totalWeeklyFrequency ?? 0;
      const assignedChips = cov?.assignedAircraft ?? [];
      const traffic = svc.isQueuedOnly ? null : (latestTrafficByServiceId.get(svc.id) ?? null);

      return {
        id: svc.id,
        originId: svc.originId,
        destinationId: svc.destinationId,
        originIata: orig?.iataCode ?? svc.originId,
        destinationIata: dest?.iataCode ?? svc.destinationId,
        originCity: orig?.city ?? '',
        destinationCity: dest?.city ?? '',
        originUtcOffsetMinutes: orig?.utcOffsetMinutes ?? 0,
        statusKind,
        weeklyFrequency,
        dayCounts,
        assignedChips,
        assignedLabels: assignedChips.map((c) => c.label),
        fareCents: svc.fareCents,
        maxBoardedPassengers: svc.maxBoardedPassengers ?? null,
        loadFactorBps: traffic ? traffic.loadFactorBps : null,
        lastWeekRevenueCents: traffic ? traffic.legRevenueCents : null,
        lastWeekCostCents: traffic ? traffic.legOperatingCostCents : null,
        lastWeekContributionCents: traffic ? traffic.legContributionCents : null,
        isQueuedOnly: svc.isQueuedOnly,
        hasPendingUpdate: svc.hasPendingUpdate,
      };
    });
  }, [
    aircraftSchedulesForCoverage,
    airportById,
    effectiveOwnNetwork.services,
    fleetQuery.data?.aircraftTypes,
    fleetQuery.data?.fleet,
    latestTrafficByServiceId,
    planProjectionQuery.data?.plannedFleet,
  ]);

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    const subset = rows.filter((r) => {
      if (statusFilter === 'active' && r.statusKind !== 'active') return false;
      if (
        statusFilter === 'unassigned' &&
        !(
          r.weeklyFrequency === 0 &&
          (r.statusKind === 'active' || r.statusKind === 'queued')
        )
      ) {
        return false;
      }
      if (statusFilter === 'queued' && r.statusKind !== 'queued') return false;
      if (statusFilter === 'closing' && r.statusKind !== 'closing') return false;
      if (statusFilter === 'discontinued' && r.statusKind !== 'discontinued') return false;
      if (q.length === 0) return true;
      return (
        r.originIata.toLowerCase().includes(q) ||
        r.destinationIata.toLowerCase().includes(q) ||
        r.originCity.toLowerCase().includes(q) ||
        r.destinationCity.toLowerCase().includes(q) ||
        r.id.toLowerCase().includes(q) ||
        r.assignedLabels.some((lbl) => lbl.toLowerCase().includes(q))
      );
    });

    const sorted = [...subset];
    sorted.sort((a, b) => {
      if (sortBy === 'frequency') {
        return b.weeklyFrequency - a.weeklyFrequency || a.originIata.localeCompare(b.originIata);
      }
      if (sortBy === 'fare') {
        const diff = parseDecimalBigInt(b.fareCents) - parseDecimalBigInt(a.fareCents);
        if (diff !== 0n) return diff > 0n ? 1 : -1;
      }
      if (sortBy === 'loadFactor') {
        return (b.loadFactorBps ?? -1) - (a.loadFactorBps ?? -1);
      }
      if (sortBy === 'contribution') {
        if (a.lastWeekContributionCents === null && b.lastWeekContributionCents !== null) return 1;
        if (a.lastWeekContributionCents !== null && b.lastWeekContributionCents === null) return -1;
        if (a.lastWeekContributionCents !== null && b.lastWeekContributionCents !== null) {
          const diff =
            parseDecimalBigInt(b.lastWeekContributionCents) -
            parseDecimalBigInt(a.lastWeekContributionCents);
          if (diff !== 0n) return diff > 0n ? 1 : -1;
        }
      }
      const routeA = `${a.originIata}-${a.destinationIata}`;
      const routeB = `${b.originIata}-${b.destinationIata}`;
      return routeA.localeCompare(routeB) || a.id.localeCompare(b.id);
    });
    return sorted;
  }, [rows, search, sortBy, statusFilter]);

  const isVirtualized = filteredRows.length > PORTFOLIO_VIRTUALIZE_THRESHOLD;
  const clampedScrollRow = Math.min(scrollRow, Math.max(0, filteredRows.length - 1));
  const startIndex = isVirtualized ? Math.max(0, clampedScrollRow - PORTFOLIO_OVERSCAN_ROWS) : 0;
  const endIndex = isVirtualized
    ? Math.min(filteredRows.length, clampedScrollRow + PORTFOLIO_VISIBLE_ROWS + PORTFOLIO_OVERSCAN_ROWS)
    : filteredRows.length;
  const visibleRows = isVirtualized ? filteredRows.slice(startIndex, endIndex) : filteredRows;
  const topSpacerHeight = isVirtualized ? startIndex * PORTFOLIO_ROW_HEIGHT_PX : 0;
  const bottomSpacerHeight = isVirtualized
    ? Math.max(0, (filteredRows.length - endIndex) * PORTFOLIO_ROW_HEIGHT_PX)
    : 0;

  const throughServices = effectiveOwnNetwork.throughServices;

  const serviceById = useMemo(() => {
    const map = new Map<string, { readonly originIata: string; readonly destinationIata: string }>();
    for (const r of rows) {
      map.set(r.id, { originIata: r.originIata, destinationIata: r.destinationIata });
    }
    return map;
  }, [rows]);

  const handleDiscontinueService = async (serviceId: ServiceId) => {
    setLastError(null);
    setNotice(null);
    const seq = seqRef.current;
    seqRef.current += 1;
    const suffix = `${String(world.stateVersion)}-${String(seq)}`;
    try {
      const receipt = await submitMutation.mutateAsync({
        id: asBatchId(`batch-cancel-svc-${suffix}`),
        commands: [
          {
            id: asCommandId(`cmd-cancel-svc-${suffix}`),
            worldId: world.worldId,
            airlineId: world.playerAirlineId,
            expectedVersion: world.stateVersion,
            command: {
              kind: 'CancelService',
              serviceId,
              effectiveFromMinute:
                (planProjectionQuery.data?.nextBoundaryMinute ?? world.simMinute + 10_080) + 10_080,
            },
          },
        ],
      });
      setNotice(
        t('fleet.batchQueuedNotice', {
          batchId: receipt.batchId,
          status: t(`batchStatus.${receipt.status}`),
        }),
      );
    } catch (err) {
      if (err instanceof ApiClientError) {
        setLastError(err.toEnvelopeError());
      } else {
        setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
      }
    }
  };

  const handleDiscontinueThrough = async (throughServiceId: ThroughServiceId) => {
    setLastError(null);
    setNotice(null);
    const seq = seqRef.current;
    seqRef.current += 1;
    const suffix = `${String(world.stateVersion)}-${String(seq)}`;
    try {
      const receipt = await submitMutation.mutateAsync({
        id: asBatchId(`batch-cancel-thru-${suffix}`),
        commands: [
          {
            id: asCommandId(`cmd-cancel-thru-${suffix}`),
            worldId: world.worldId,
            airlineId: world.playerAirlineId,
            expectedVersion: world.stateVersion,
            command: {
              kind: 'CancelThroughService',
              throughServiceId,
              effectiveFromMinute:
                planProjectionQuery.data?.nextBoundaryMinute ?? world.simMinute + 10_080,
            },
          },
        ],
      });
      setNotice(
        t('fleet.batchQueuedNotice', {
          batchId: receipt.batchId,
          status: t(`batchStatus.${receipt.status}`),
        }),
      );
    } catch (err) {
      if (err instanceof ApiClientError) {
        setLastError(err.toEnvelopeError());
      } else {
        setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
      }
    }
  };

  const handleOpenInSchedule = (row?: PortfolioServiceRow) => {
    if (row) {
      openScheduleWithIntent({
        source: 'routes_row',
        serviceId: row.id,
        pair: {
          airportAId: row.originId,
          airportBId: row.destinationId,
          directionFilter: 'A_TO_B',
        },
        loopPattern: 'out_and_back',
      });
      return;
    }
    openScheduleWithIntent({
      source: 'routes_header',
    });
  };

  const handleSelectAircraftChip = (
    chip: ServiceAircraftAssignmentChip,
    row: PortfolioServiceRow,
  ) => {
    const targetId =
      chip.kind === 'planned' && chip.planningKey
        ? `planned:${chip.planningKey}`
        : (chip.aircraftId ?? '');
    if (!targetId) return;
    openScheduleWithIntent({
      source: 'aircraft_chip',
      assignmentMode: 'existing',
      aircraftId: targetId,
      plannedBaseOverrideId: null,
      serviceId: row.id,
      pair: {
        airportAId: row.originId,
        airportBId: row.destinationId,
        directionFilter: 'A_TO_B',
      },
      loopPattern: 'out_and_back',
    });
  };

  const handleOpenFareEditor = (row: PortfolioServiceRow) => {
    setEditingFareRow(row);
    setFareEditDollars((Number(row.fareCents) / 100).toFixed(2));
    setFareEditCap(row.maxBoardedPassengers !== null ? String(row.maxBoardedPassengers) : '');
  };

  const handleSubmitFareEdit = async () => {
    if (!editingFareRow) return;
    setLastError(null);
    setNotice(null);
    const parsedDollars = Number(fareEditDollars.trim());
    if (!Number.isFinite(parsedDollars) || parsedDollars <= 0) {
      setLastError({ code: 'INVALID_INPUT', message: t('pairModal.invalidFareInput') });
      return;
    }
    const fareCents = Math.round(parsedDollars * 100);
    const rawCap = fareEditCap.trim();
    const nextCap =
      rawCap.length === 0 ? null : Math.max(1, Math.trunc(Number(rawCap)));
    if (rawCap.length > 0 && (!Number.isFinite(Number(rawCap)) || Number(rawCap) < 1)) {
      setLastError({ code: 'INVALID_INPUT', message: t('pairModal.invalidFareInput') });
      return;
    }

    const seq = seqRef.current;
    seqRef.current += 1;
    const suffix = `fare-${String(world.stateVersion)}-${String(seq)}`;
    try {
      const receipt = await submitMutation.mutateAsync({
        batch: {
          id: asBatchId(`batch-${suffix}`),
          commands: [
            {
              id: asCommandId(`cmd-${suffix}`),
              worldId: world.worldId,
              airlineId: world.playerAirlineId,
              expectedVersion: world.stateVersion,
              command: {
                kind: 'UpsertService',
                serviceId: editingFareRow.id,
                originId: asAirportId(editingFareRow.originId),
                destinationId: asAirportId(editingFareRow.destinationId),
                fareCents,
                ...(nextCap !== null
                  ? { maxBoardedPassengers: nextCap }
                  : editingFareRow.maxBoardedPassengers !== null
                    ? { maxBoardedPassengers: null }
                    : {}),
              },
            },
          ],
        },
        expectedQueueRevision: world.planQueueRevision ?? 0,
      });
      setEditingFareRow(null);
      setNotice(
        t('fleet.batchQueuedNotice', {
          batchId: receipt.batchId,
          status: t(`batchStatus.${receipt.status}`),
        }),
      );
    } catch (err) {
      if (err instanceof ApiClientError) {
        setLastError(err.toEnvelopeError());
      } else {
        setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
      }
    }
  };

  const resetScroll = () => {
    setScrollRow(0);
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }
  };

  return (
    <div className="space-y-4" data-testid="routes-portfolio-screen">
      {notice && (
        <div
          data-testid="routes-portfolio-notice"
          className="rounded-[5px] border border-[var(--status-positive)]/55 bg-[var(--status-positive)]/14 px-3 py-2 text-xs text-[#A7DFBF]"
        >
          {notice}
        </div>
      )}

      <PanelCard
        title={t('routesPortfolio.title', { count: filteredRows.length })}
        actions={
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <input
              type="search"
              data-testid="routes-portfolio-search"
              aria-label={t('routesPortfolio.searchLabel')}
              placeholder={t('routesPortfolio.searchPlaceholder')}
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                resetScroll();
              }}
              className="w-48 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2.5 py-1 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-secondary)]"
            />
            <select
              data-testid="routes-portfolio-status-filter"
              aria-label={t('routesPortfolio.statusFilterLabel')}
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value as PortfolioStatusFilter);
                resetScroll();
              }}
              className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1 text-xs text-[var(--text-primary)]"
            >
              <option value="all">{t('routesPortfolio.filterAll')}</option>
              <option value="active">{t('routesPortfolio.filterActive')}</option>
              <option value="unassigned">{t('routesPortfolio.filterUnassigned')}</option>
              <option value="queued">{t('routesPortfolio.filterQueued')}</option>
              <option value="closing">{t('routesPortfolio.filterClosing')}</option>
              <option value="discontinued">{t('routesPortfolio.filterDiscontinued')}</option>
            </select>
            <select
              data-testid="routes-portfolio-sort"
              aria-label={t('routesPortfolio.sortLabel')}
              value={sortBy}
              onChange={(e) => {
                setSortBy(e.target.value as PortfolioSortKey);
                resetScroll();
              }}
              className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1 text-xs text-[var(--text-primary)]"
            >
              <option value="route">{t('routesPortfolio.sortRoute')}</option>
              <option value="frequency">{t('routesPortfolio.sortFrequency')}</option>
              <option value="fare">{t('routesPortfolio.sortFare')}</option>
              <option value="loadFactor">{t('routesPortfolio.sortLoadFactor')}</option>
              <option value="contribution">{t('routesPortfolio.sortContribution')}</option>
            </select>
            <button
              type="button"
              data-testid="routes-create-commercial-btn"
              onClick={() => {
                openCreateServiceModal();
              }}
              className="at-accent-outline rounded-[4px] border px-3 py-1 text-xs font-semibold transition"
            >
              {t('routesPortfolio.createCommercialRouteAction')}
            </button>
            <button
              type="button"
              data-testid="routes-open-schedule-btn"
              onClick={() => {
                handleOpenInSchedule();
              }}
              className="at-accent-btn rounded-[4px] px-3 py-1 text-xs font-semibold transition"
            >
              {t('routesPortfolio.createInScheduleAction')}
            </button>
          </div>
        }
      >
        <p className="mb-2.5 text-[11px] text-[var(--text-secondary)]">
          {t('routesPortfolio.lastWeekSummaryNote')}
        </p>

        {filteredRows.length === 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-3 py-2" data-testid="routes-portfolio-empty">
            <p className="text-sm text-[var(--text-secondary)]">{t('routes.noServices')}</p>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  openCreateServiceModal();
                }}
                className="at-accent-btn rounded-[4px] px-3 py-1.5 text-xs font-semibold"
              >
                {t('routesPortfolio.createCommercialRouteAction')}
              </button>
              <button
                type="button"
                onClick={() => {
                  handleOpenInSchedule();
                }}
                className="at-accent-outline rounded-[4px] border px-3 py-1.5 text-xs font-semibold"
              >
                {t('routesPortfolio.createInScheduleAction')}
              </button>
            </div>
          </div>
        ) : (
          <div
            ref={scrollContainerRef}
            onScroll={(e) => {
              if (!isVirtualized) return;
              const nextRow = Math.floor(e.currentTarget.scrollTop / PORTFOLIO_ROW_HEIGHT_PX);
              setScrollRow((prev) => (prev === nextRow ? prev : nextRow));
            }}
            className={`overflow-x-auto ${isVirtualized ? 'max-h-[540px] overflow-y-auto' : ''}`}
          >
            <table className="w-full text-left text-xs" data-testid="existing-services-table">
              <thead className="sticky top-0 z-10 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]">
                <tr>
                  <th className="py-2 pr-3">{t('routesPortfolio.colRoute')}</th>
                  <th className="py-2 pr-3">{t('routesPortfolio.colStatus')}</th>
                  <th className="py-2 pr-3">{t('routesPortfolio.colFrequency')}</th>
                  <th className="py-2 pr-3">{t('routesPortfolio.colAircraft')}</th>
                  <th className="py-2 pr-3">{t('routesPortfolio.colFare')}</th>
                  <th className="py-2 pr-3">{t('routesPortfolio.colLoadFactor')}</th>
                  <th className="py-2 pr-3">{t('routesPortfolio.colContribution')}</th>
                  <th className="py-2">{t('fleet.colAction')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]/70">
                {topSpacerHeight > 0 && (
                  <tr aria-hidden="true" className="border-0">
                    <td colSpan={8} className="border-0 p-0" style={{ height: topSpacerHeight }} />
                  </tr>
                )}
                {visibleRows.map((row) => {
                  const contribBig =
                    row.lastWeekContributionCents !== null
                      ? parseDecimalBigInt(row.lastWeekContributionCents)
                      : null;
                  const contribClass =
                    contribBig === null
                      ? 'text-[var(--text-secondary)]'
                      : contribBig > 0n
                        ? 'text-[var(--status-positive)]'
                        : contribBig < 0n
                          ? 'text-[var(--status-negative)]'
                          : 'text-[var(--text-primary)]';

                  return (
                    <tr key={row.id} data-testid={`portfolio-service-row-${row.id}`}>
                      <td className="py-2 pr-3">
                        <div className="flex items-center gap-1.5 font-mono font-semibold text-[var(--text-primary)]">
                          <span className="text-[var(--accent)]">{row.originIata}</span>
                          <span className="text-[var(--text-secondary)]">→</span>
                          <span>{row.destinationIata}</span>
                        </div>
                        <div className="text-[11px] text-[var(--text-secondary)]">
                          {row.originCity && row.destinationCity
                            ? `${row.originCity} → ${row.destinationCity} · `
                            : ''}
                          <span className="font-mono">{row.id}</span>
                        </div>
                      </td>
                      <td className="py-2 pr-3">
                        <div className="flex flex-wrap items-center gap-1">
                          {row.weeklyFrequency === 0 &&
                          (row.statusKind === 'active' || row.statusKind === 'queued') ? (
                            <span data-testid={`portfolio-unassigned-badge-${row.id}`}>
                              <StatusBadge
                                tone="warning"
                                label={t('routesPortfolio.statusUnassignedZero')}
                              />
                            </span>
                          ) : (
                            <StatusBadge
                              tone={
                                row.statusKind === 'active'
                                  ? 'success'
                                  : row.statusKind === 'queued'
                                    ? 'info'
                                    : row.statusKind === 'closing'
                                      ? 'warning'
                                      : 'neutral'
                              }
                              label={
                                row.statusKind === 'queued'
                                  ? t('routesPortfolio.statusQueued')
                                  : row.statusKind === 'closing'
                                    ? t('routesPortfolio.statusClosing')
                                    : row.statusKind === 'active'
                                      ? t('lifecycle.active')
                                      : t('lifecycle.discontinued')
                              }
                            />
                          )}
                          {row.isQueuedOnly && row.weeklyFrequency === 0 && (
                            <StatusBadge
                              tone="info"
                              label={t('routesPortfolio.statusQueued')}
                            />
                          )}
                        </div>
                      </td>
                      <td className="py-2 pr-3">
                        <RouteCoverageStrip
                          serviceId={row.id}
                          dayCounts={row.dayCounts}
                          totalWeeklyFrequency={row.weeklyFrequency}
                          originUtcOffsetMinutes={row.originUtcOffsetMinutes}
                          testIdPrefix="portfolio-coverage"
                        />
                      </td>
                      <td className="py-2 pr-3">
                        <AssignedAircraftChips
                          serviceId={row.id}
                          chips={row.assignedChips}
                          onSelectChip={(chip) => {
                            handleSelectAircraftChip(chip, row);
                          }}
                        />
                      </td>
                      <td className="py-2 pr-3 font-mono text-[var(--text-primary)] tabular-nums">
                        <div>{formatDecimalCentsString(row.fareCents, locale)}</div>
                        {row.maxBoardedPassengers !== null && (
                          <span className="text-[11px] text-[var(--status-warning)]">
                            {t('routes.serviceCapBadge', { cap: row.maxBoardedPassengers })}
                          </span>
                        )}
                      </td>
                      <td className="py-2 pr-3 font-mono text-[var(--text-primary)] tabular-nums">
                        {formatBpsPercent(row.loadFactorBps, locale)}
                      </td>
                      <td
                        className={`py-2 pr-3 font-mono tabular-nums ${contribClass}`}
                        data-testid={`portfolio-contrib-${row.id}`}
                      >
                        <div className="font-semibold">
                          {row.lastWeekContributionCents !== null
                            ? formatDecimalCentsString(row.lastWeekContributionCents, locale)
                            : t('routesPortfolio.contributionUnavailable')}
                        </div>
                        {row.lastWeekRevenueCents !== null && row.lastWeekCostCents !== null && (
                          <div className="text-[10px] text-[var(--text-secondary)]">
                            {t('routesPortfolio.revCostInline', {
                              rev: formatDecimalCentsString(row.lastWeekRevenueCents, locale),
                              cost: formatDecimalCentsString(row.lastWeekCostCents, locale),
                            })}
                          </div>
                        )}
                      </td>
                      <td className="py-2">
                        <div className="flex flex-wrap gap-1.5">
                          {(row.statusKind === 'active' || row.statusKind === 'queued') && (
                            <>
                              <button
                                type="button"
                                data-testid={`portfolio-assign-aircraft-btn-${row.id}`}
                                onClick={() => {
                                  openMultiAircraftModal({
                                    stopAirportIds: [
                                      asAirportId(row.originId),
                                      asAirportId(row.destinationId),
                                    ],
                                    loopPattern: 'out_and_back',
                                  });
                                }}
                                className="at-accent-btn rounded-[4px] px-2 py-1 text-xs font-semibold"
                              >
                                {t('routesPortfolio.assignAircraftAction')}
                              </button>
                              <button
                                type="button"
                                data-testid={`portfolio-edit-fare-btn-${row.id}`}
                                onClick={() => {
                                  handleOpenFareEditor(row);
                                }}
                                className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2 py-1 text-xs text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
                              >
                                {t('routesPortfolio.editFaresAction')}
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            data-testid={`portfolio-open-schedule-btn-${row.id}`}
                            onClick={() => {
                              handleOpenInSchedule(row);
                            }}
                            className="at-accent-outline rounded-[4px] border px-2 py-1 text-xs font-medium"
                          >
                            {t('routesPortfolio.editInScheduleAction')}
                          </button>
                          {row.isQueuedOnly && onOpenQueuedPlans ? (
                            <button
                              type="button"
                              onClick={onOpenQueuedPlans}
                              className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2 py-1 text-xs text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
                            >
                              {t('hud.queuedPlansButton')}
                            </button>
                          ) : (
                            row.statusKind === 'active' && (
                              <button
                                type="button"
                                disabled={submitMutation.isPending}
                                onClick={() => {
                                  void handleDiscontinueService(row.id);
                                }}
                                className="rounded-[4px] border border-[var(--status-negative)]/55 bg-[var(--status-negative)]/12 px-2 py-1 text-xs text-[#F4B6B6] hover:bg-[var(--status-negative)]/22 disabled:opacity-50"
                              >
                                {t('routes.cancelServiceAction')}
                              </button>
                            )
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
                {bottomSpacerHeight > 0 && (
                  <tr aria-hidden="true" className="border-0">
                    <td colSpan={8} className="border-0 p-0" style={{ height: bottomSpacerHeight }} />
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </PanelCard>

      <PanelCard title={`${t('routes.existingThroughTitle')} (${String(throughServices.length)})`}>
        {throughServices.length === 0 ? (
          <p className="text-xs text-[var(--text-secondary)]">{t('routes.noThroughServices')}</p>
        ) : (
          <ul className="space-y-2 text-xs" data-testid="existing-through-list">
            {throughServices.map((ts) => {
              const legsText = ts.legServiceIds
                .map((legId) => {
                  const leg = serviceById.get(legId);
                  return leg ? `${leg.originIata}→${leg.destinationIata}` : legId;
                })
                .join(' · ');
              const dwells = throughDwellByLegChain.get(ts.legServiceIds.join('|'));
              const dwellText =
                dwells && dwells.length > 0
                  ? dwells.map((d) => `${String(d)}m`).join(' / ')
                  : t('routesPortfolio.throughDwellUnknown');

              return (
                <li
                  key={ts.id}
                  data-testid={`portfolio-through-row-${ts.id}`}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 py-2"
                >
                  <div className="space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono font-semibold text-[var(--text-primary)]">
                        {legsText}
                      </span>
                      <StatusBadge
                        tone={
                          ts.lifecycle === 'active'
                            ? 'success'
                            : ts.lifecycle === 'discontinuing'
                              ? 'warning'
                              : 'neutral'
                        }
                        label={t(`lifecycle.${ts.lifecycle}`)}
                      />
                      <span className="rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                        {t('routesPortfolio.throughDwellInline', { dwell: dwellText })}
                      </span>
                    </div>
                    <div className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
                      {ts.id} · {ts.legServiceIds.join(' → ')} ·{' '}
                      {formatDecimalCentsString(ts.fareCents, locale)}
                    </div>
                  </div>
                  {ts.lifecycle === 'active' && (
                    <button
                      type="button"
                      disabled={submitMutation.isPending}
                      onClick={() => {
                        void handleDiscontinueThrough(ts.id);
                      }}
                      className="rounded-[4px] border border-[var(--status-negative)]/55 bg-[var(--status-negative)]/12 px-2.5 py-1 text-xs text-[#F4B6B6] hover:bg-[var(--status-negative)]/22 disabled:opacity-50"
                    >
                      {t('routes.cancelThroughAction')}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </PanelCard>
      {editingFareRow && (
        <GameDialog
          open
          titleId="portfolio-fare-dialog-title"
          testId="portfolio-fare-dialog"
          maxWidthClass="max-w-md"
          onClose={() => {
            setEditingFareRow(null);
          }}
        >
          <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-3.5">
            <div>
              <h2
                id="portfolio-fare-dialog-title"
                className="text-sm font-semibold text-[var(--text-primary)]"
              >
                {t('routesPortfolio.editFareDialogTitle', {
                  origin: editingFareRow.originIata,
                  destination: editingFareRow.destinationIata,
                })}
              </h2>
              <p className="mt-0.5 font-mono text-[11px] text-[var(--text-secondary)]">
                {editingFareRow.id}
              </p>
            </div>
            <button
              type="button"
              aria-label={t('saves.closeAction')}
              onClick={() => {
                setEditingFareRow(null);
              }}
              className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              ✕
            </button>
          </div>
          <div className="space-y-3 px-5 py-4 text-xs">
            <div>
              <label
                htmlFor="portfolio-fare-edit-input"
                className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]"
              >
                {t('routesPortfolio.colFare')} ($)
              </label>
              <input
                id="portfolio-fare-edit-input"
                data-testid="portfolio-fare-edit-input"
                type="text"
                inputMode="decimal"
                value={fareEditDollars}
                onChange={(e) => {
                  setFareEditDollars(e.target.value);
                }}
                className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] tabular-nums"
              />
            </div>
            <div>
              <label
                htmlFor="portfolio-cap-edit-input"
                className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]"
              >
                {t('createService.boardingCapPlaceholder')}
              </label>
              <input
                id="portfolio-cap-edit-input"
                data-testid="portfolio-cap-edit-input"
                type="number"
                min={1}
                step={1}
                value={fareEditCap}
                onChange={(e) => {
                  setFareEditCap(e.target.value);
                }}
                placeholder={t('routesPortfolio.uncappedPlaceholder')}
                className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] tabular-nums"
              />
            </div>
          </div>
          <div className="flex items-center justify-end gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-3">
            <button
              type="button"
              onClick={() => {
                setEditingFareRow(null);
              }}
              className="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-3 py-1.5 text-xs text-[var(--text-primary)]"
            >
              {t('saves.cancelAction')}
            </button>
            <button
              type="button"
              data-testid="portfolio-fare-save-btn"
              disabled={submitMutation.isPending}
              onClick={() => {
                void handleSubmitFareEdit();
              }}
              className="at-accent-btn rounded-[5px] px-4 py-1.5 text-xs font-semibold disabled:opacity-50"
            >
              {t('pairModal.queueFareAction')}
            </button>
          </div>
        </GameDialog>
      )}
    </div>
  );
}
