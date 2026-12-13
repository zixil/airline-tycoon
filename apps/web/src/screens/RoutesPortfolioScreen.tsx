import {
  asBatchId,
  asCommandId,
  type ServiceId,
  type ThroughServiceId,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ApiClientError,
  useAirportsQuery,
  usePlanProjectionQuery,
  useReportsQuery,
  useRoutesQuery,
  useSubmitCommandBatchMutation,
} from '../api/index.js';
import { PanelCard, StatusBadge } from '../components/UiPrimitives.js';
import {
  formatBpsPercent,
  formatDecimalCentsString,
  parseDecimalBigInt,
} from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import { useAppStore } from '../state/useAppStore.js';

export interface RoutesPortfolioScreenProps {
  readonly world: WorldSummaryResponse;
  readonly locale: SupportedLocale;
  readonly onOpenQueuedPlans?: () => void;
}

type PortfolioStatusFilter = 'all' | 'active' | 'queued' | 'closing';
type PortfolioSortKey = 'route' | 'frequency' | 'fare' | 'loadFactor';

interface PortfolioServiceRow {
  readonly id: ServiceId;
  readonly originId: string;
  readonly destinationId: string;
  readonly originIata: string;
  readonly destinationIata: string;
  readonly originCity: string;
  readonly destinationCity: string;
  readonly statusKind: 'active' | 'queued' | 'closing' | 'discontinued';
  readonly weeklyFrequency: number;
  readonly assignedLabels: readonly string[];
  readonly fareCents: string;
  readonly maxBoardedPassengers: number | null;
  readonly loadFactorBps: number | null;
  readonly isQueuedOnly: boolean;
}

export function RoutesPortfolioScreen({
  world,
  locale,
  onOpenQueuedPlans,
}: RoutesPortfolioScreenProps) {
  const { t } = useTranslation('common');
  const setActiveScreen = useAppStore((s) => s.setActiveScreen);
  const patchRouteEditorDraft = useAppStore((s) => s.patchRouteEditorDraft);
  const setLastError = useAppStore((s) => s.setLastError);

  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<PortfolioStatusFilter>('all');
  const [sortBy, setSortBy] = useState<PortfolioSortKey>('route');
  const [notice, setNotice] = useState<string | null>(null);
  const seqRef = useRef(1);

  const airportsQuery = useAirportsQuery(world.worldId, world.stateVersion);
  const routesQuery = useRoutesQuery(world.worldId, world.stateVersion, 'own');
  const planProjectionQuery = usePlanProjectionQuery(
    world.worldId,
    world.stateVersion,
    world.planQueueRevision ?? 0,
  );
  const reportsQuery = useReportsQuery(world.worldId, world.stateVersion);
  const submitMutation = useSubmitCommandBatchMutation(world.worldId);

  const airportById = useMemo(() => {
    const map = new Map<string, { readonly iataCode: string; readonly city: string; readonly name: string }>();
    for (const ap of airportsQuery.data?.airports ?? []) {
      map.set(ap.id, { iataCode: ap.iataCode, city: ap.city, name: ap.name });
    }
    return map;
  }, [airportsQuery.data?.airports]);

  // Latest completed week's own per-service load factors (DOT T-100 / own metrics)
  const latestLoadFactorByServiceId = useMemo(() => {
    const map = new Map<string, number | null>();
    const weeklyReports = reportsQuery.data?.weeklyReports ?? [];
    const latest = weeklyReports[weeklyReports.length - 1];
    for (const entry of latest?.serviceTraffic ?? []) {
      map.set(entry.serviceId, entry.loadFactorBps);
    }
    return map;
  }, [reportsQuery.data?.weeklyReports]);

  const rows: readonly PortfolioServiceRow[] = useMemo(() => {
    const committedServices = routesQuery.data?.services ?? [];
    const occurrences = routesQuery.data?.occurrences ?? [];
    const plannedServices = planProjectionQuery.data?.plannedServices ?? [];
    const plannedFleet = planProjectionQuery.data?.plannedFleet ?? [];

    const committedFreqBySvc = new Map<string, number>();
    const committedTailsBySvc = new Map<string, Set<string>>();
    for (const occ of occurrences) {
      committedFreqBySvc.set(occ.serviceId, (committedFreqBySvc.get(occ.serviceId) ?? 0) + 1);
      if (occ.aircraftId) {
        const set = committedTailsBySvc.get(occ.serviceId) ?? new Set<string>();
        set.add(occ.aircraftId);
        committedTailsBySvc.set(occ.serviceId, set);
      }
    }

    const plannedFreqBySvc = new Map<string, number>();
    const plannedRefsBySvc = new Map<string, Set<string>>();
    for (const pf of plannedFleet) {
      for (const occ of pf.plannedOccurrences) {
        plannedFreqBySvc.set(occ.serviceId, (plannedFreqBySvc.get(occ.serviceId) ?? 0) + 1);
        const set = plannedRefsBySvc.get(occ.serviceId) ?? new Set<string>();
        set.add(pf.batchRef);
        plannedRefsBySvc.set(occ.serviceId, set);
      }
    }

    const committedIds = new Set(committedServices.map((s) => s.id));
    const list: PortfolioServiceRow[] = [];

    for (const svc of committedServices) {
      const orig = airportById.get(svc.originId);
      const dest = airportById.get(svc.destinationId);
      const statusKind =
        svc.lifecycle === 'active'
          ? 'active'
          : svc.lifecycle === 'discontinuing'
            ? 'closing'
            : 'discontinued';
      const tails = [...(committedTailsBySvc.get(svc.id) ?? [])];
      const plannedRefs = [...(plannedRefsBySvc.get(svc.id) ?? [])].map((r) => `${r} (${t('routesPortfolio.statusQueued')})`);
      list.push({
        id: svc.id,
        originId: svc.originId,
        destinationId: svc.destinationId,
        originIata: orig?.iataCode ?? svc.originId,
        destinationIata: dest?.iataCode ?? svc.destinationId,
        originCity: orig?.city ?? '',
        destinationCity: dest?.city ?? '',
        statusKind,
        weeklyFrequency: committedFreqBySvc.get(svc.id) ?? 0,
        assignedLabels: [...tails, ...plannedRefs],
        fareCents: svc.fareCents,
        maxBoardedPassengers: svc.maxBoardedPassengers ?? null,
        loadFactorBps: latestLoadFactorByServiceId.get(svc.id) ?? null,
        isQueuedOnly: false,
      });
    }

    for (const svc of plannedServices) {
      if (committedIds.has(svc.id)) continue;
      const orig = airportById.get(svc.originId);
      const dest = airportById.get(svc.destinationId);
      const plannedRefs = [...(plannedRefsBySvc.get(svc.id) ?? [])];
      list.push({
        id: svc.id,
        originId: svc.originId,
        destinationId: svc.destinationId,
        originIata: orig?.iataCode ?? svc.originId,
        destinationIata: dest?.iataCode ?? svc.destinationId,
        originCity: orig?.city ?? '',
        destinationCity: dest?.city ?? '',
        statusKind: 'queued',
        weeklyFrequency: plannedFreqBySvc.get(svc.id) ?? 0,
        assignedLabels: plannedRefs,
        fareCents: svc.fareCents,
        maxBoardedPassengers: svc.maxBoardedPassengers ?? null,
        loadFactorBps: null,
        isQueuedOnly: true,
      });
    }

    return list;
  }, [
    airportById,
    latestLoadFactorByServiceId,
    planProjectionQuery.data?.plannedFleet,
    planProjectionQuery.data?.plannedServices,
    routesQuery.data?.occurrences,
    routesQuery.data?.services,
    t,
  ]);

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    const subset = rows.filter((r) => {
      if (statusFilter === 'active' && r.statusKind !== 'active') return false;
      if (statusFilter === 'queued' && r.statusKind !== 'queued') return false;
      if (statusFilter === 'closing' && r.statusKind !== 'closing' && r.statusKind !== 'discontinued') {
        return false;
      }
      if (q.length === 0) return true;
      return (
        r.originIata.toLowerCase().includes(q) ||
        r.destinationIata.toLowerCase().includes(q) ||
        r.originCity.toLowerCase().includes(q) ||
        r.destinationCity.toLowerCase().includes(q) ||
        r.id.toLowerCase().includes(q)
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
      const routeA = `${a.originIata}-${a.destinationIata}`;
      const routeB = `${b.originIata}-${b.destinationIata}`;
      return routeA.localeCompare(routeB) || a.id.localeCompare(b.id);
    });
    return sorted;
  }, [rows, search, sortBy, statusFilter]);

  const throughServices = useMemo(
    () => routesQuery.data?.throughServices ?? [],
    [routesQuery.data?.throughServices],
  );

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

  const handleOpenInSchedule = (originId?: string, destinationId?: string) => {
    if (originId && destinationId) {
      patchRouteEditorDraft({
        structureMode: 'chain',
        stopAirportIds: [originId, destinationId],
      });
    }
    setActiveScreen('schedule');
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
              }}
              className="w-48 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2.5 py-1 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-secondary)]"
            />
            <select
              data-testid="routes-portfolio-status-filter"
              aria-label={t('routesPortfolio.statusFilterLabel')}
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value as PortfolioStatusFilter);
              }}
              className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1 text-xs text-[var(--text-primary)]"
            >
              <option value="all">{t('routesPortfolio.filterAll')}</option>
              <option value="active">{t('routesPortfolio.filterActive')}</option>
              <option value="queued">{t('routesPortfolio.filterQueued')}</option>
              <option value="closing">{t('routesPortfolio.filterClosing')}</option>
            </select>
            <select
              data-testid="routes-portfolio-sort"
              aria-label={t('routesPortfolio.sortLabel')}
              value={sortBy}
              onChange={(e) => {
                setSortBy(e.target.value as PortfolioSortKey);
              }}
              className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1 text-xs text-[var(--text-primary)]"
            >
              <option value="route">{t('routesPortfolio.sortRoute')}</option>
              <option value="frequency">{t('routesPortfolio.sortFrequency')}</option>
              <option value="fare">{t('routesPortfolio.sortFare')}</option>
              <option value="loadFactor">{t('routesPortfolio.sortLoadFactor')}</option>
            </select>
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
        {filteredRows.length === 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-3 py-2" data-testid="routes-portfolio-empty">
            <p className="text-sm text-[var(--text-secondary)]">{t('routes.noServices')}</p>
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
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs" data-testid="existing-services-table">
              <thead className="border-b border-[var(--border-subtle)] text-[var(--text-secondary)]">
                <tr>
                  <th className="py-2 pr-3">{t('routesPortfolio.colRoute')}</th>
                  <th className="py-2 pr-3">{t('routesPortfolio.colStatus')}</th>
                  <th className="py-2 pr-3">{t('routesPortfolio.colFrequency')}</th>
                  <th className="py-2 pr-3">{t('routesPortfolio.colAircraft')}</th>
                  <th className="py-2 pr-3">{t('routesPortfolio.colFare')}</th>
                  <th className="py-2 pr-3">{t('routesPortfolio.colLoadFactor')}</th>
                  <th className="py-2">{t('fleet.colAction')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]/70">
                {filteredRows.map((row) => (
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
                    </td>
                    <td className="py-2 pr-3 font-mono text-[var(--text-primary)] tabular-nums">
                      {row.weeklyFrequency > 0
                        ? t('routesPortfolio.weeklyFreqValue', { count: row.weeklyFrequency })
                        : '—'}
                    </td>
                    <td className="py-2 pr-3 font-mono text-[var(--text-secondary)]">
                      {row.assignedLabels.length > 0 ? row.assignedLabels.join(', ') : '—'}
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
                    <td className="py-2">
                      <div className="flex flex-wrap gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            handleOpenInSchedule(row.originId, row.destinationId);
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
                ))}
              </tbody>
            </table>
          </div>
        )}
      </PanelCard>

      <PanelCard title={t('routes.existingThroughTitle')}>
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
              return (
                <li
                  key={ts.id}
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
    </div>
  );
}
