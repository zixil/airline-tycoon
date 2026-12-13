import type { PlanProjectionResponse, WorldSummaryResponse } from '@airline-tycoon/shared';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useAirportsQuery, useReportsQuery } from '../api/index.js';
import { MetricTile, PanelCard, StatusBadge } from '../components/UiPrimitives.js';
import {
  formatBpsPercent,
  formatDecimalCentsString,
  formatUnitRateFixed,
  formatWeekNumber,
} from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import { useAppStore } from '../state/useAppStore.js';

export interface OverviewScreenProps {
  readonly world: WorldSummaryResponse;
  readonly planProjection?: PlanProjectionResponse | null;
  readonly locale: SupportedLocale;
  readonly onOpenQueuedPlans?: () => void;
}

function summarizeBatchOutcome(outcome: unknown): {
  readonly resolvedAircraft: readonly string[];
  readonly errorText: string | null;
} {
  if (!outcome || typeof outcome !== 'object' || Array.isArray(outcome)) {
    return { resolvedAircraft: [], errorText: null };
  }
  const rec = outcome as Record<string, unknown>;
  const resolvedAircraft: string[] = [];
  if (rec.resolvedAircraftRefs && typeof rec.resolvedAircraftRefs === 'object') {
    for (const [ref, id] of Object.entries(rec.resolvedAircraftRefs as Record<string, unknown>)) {
      if (typeof id === 'string') {
        resolvedAircraft.push(`${ref} → ${id}`);
      }
    }
  }
  let errorText: string | null = null;
  if (rec.ok === false) {
    if (typeof rec.message === 'string' && rec.message.length > 0) {
      errorText = rec.message;
    } else if (typeof rec.code === 'string') {
      errorText = rec.code;
    }
  }
  return { resolvedAircraft, errorText };
}

function humanizeBatchFallback(batchId: string, t: (key: string) => string): string {
  if (batchId.includes('buy')) return t('overview.summaryAircraftOrder');
  if (batchId.includes('sell') || batchId.includes('retire')) return t('overview.summaryFleetChange');
  if (batchId.includes('rebase')) return t('overview.summaryRebase');
  if (batchId.includes('cabin')) return t('overview.summaryCabinRefit');
  if (batchId.includes('base')) return t('overview.summaryBaseChange');
  if (batchId.includes('partner')) return t('overview.summaryPartnership');
  if (batchId.includes('cancel')) return t('overview.summaryDiscontinue');
  if (batchId.includes('rt-') || batchId.includes('sched')) return t('overview.summaryScheduleUpdate');
  return t('overview.summaryGeneralPlan');
}

export function OverviewScreen({
  world,
  planProjection = null,
  locale,
  onOpenQueuedPlans,
}: OverviewScreenProps) {
  const { t } = useTranslation('common');
  const setActiveScreen = useAppStore((s) => s.setActiveScreen);
  const setSelectedAirportId = useAppStore((s) => s.setSelectedAirportId);

  const reportsQuery = useReportsQuery(world.worldId, world.stateVersion);
  const airportsQuery = useAirportsQuery(world.worldId, world.stateVersion);

  const airportById = useMemo(() => {
    const map = new Map<string, { readonly iataCode: string; readonly name: string }>();
    for (const ap of airportsQuery.data?.airports ?? []) {
      map.set(ap.id, { iataCode: ap.iataCode, name: ap.name });
    }
    return map;
  }, [airportsQuery.data?.airports]);

  const ownedBaseIds =
    world.player.operatingBaseIds.length > 0
      ? world.player.operatingBaseIds
      : [world.player.homeAirportId];

  const latestReport = reportsQuery.data?.weeklyReports[reportsQuery.data.weeklyReports.length - 1];
  const latestMetrics = latestReport?.metrics ?? null;
  const lastNetProfit =
    latestMetrics && typeof latestMetrics.netProfitCents === 'string'
      ? formatDecimalCentsString(latestMetrics.netProfitCents, locale)
      : '—';
  const lastLf =
    latestMetrics && typeof latestMetrics.loadFactorBps === 'number'
      ? formatBpsPercent(latestMetrics.loadFactorBps, locale)
      : '—';
  const lastRask =
    latestMetrics && (typeof latestMetrics.rask === 'string' || latestMetrics.rask === null)
      ? formatUnitRateFixed(latestMetrics.rask, locale)
      : '—';
  const lastCask =
    latestMetrics && (typeof latestMetrics.cask === 'string' || latestMetrics.cask === null)
      ? formatUnitRateFixed(latestMetrics.cask, locale)
      : '—';

  const alerts: string[] = [];
  if (world.player.fleetCount === 0) alerts.push(t('overview.alertNoFleet'));
  if (world.player.activeServiceCount === 0) alerts.push(t('overview.alertNoRoutes'));
  if (world.player.status === 'distressed') alerts.push(t('overview.alertDistressed'));

  const playerRecentBatches = useMemo(
    () => world.recentBatches.filter((b) => b.airlineId === world.playerAirlineId),
    [world.playerAirlineId, world.recentBatches],
  );
  const pendingPlanCount = planProjection?.pendingPlans.length ?? 0;

  return (
    <div className="space-y-4" data-testid="overview-screen">
      <PanelCard
        title={`${world.player.name} — ${t('overview.title')}`}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge
              tone={
                world.player.status === 'active'
                  ? 'success'
                  : world.player.status === 'distressed'
                    ? 'warning'
                    : 'danger'
              }
              label={t(`airlineStatus.${world.player.status}`)}
            />
            {pendingPlanCount > 0 && onOpenQueuedPlans && (
              <button
                type="button"
                data-testid="overview-open-queued-plans-btn"
                onClick={onOpenQueuedPlans}
                className="at-accent-outline rounded-[4px] border px-2.5 py-1 text-xs font-medium"
              >
                {t('hud.queuedPlansButton')} ({pendingPlanCount})
              </button>
            )}
          </div>
        }
      >
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <MetricTile
            label={t('overview.kpiCash')}
            value={formatDecimalCentsString(world.player.cashCents, locale)}
            subtext={
              pendingPlanCount > 0 && planProjection
                ? t('hud.projectedCashCue', {
                    amount: formatDecimalCentsString(
                      planProjection.projectedRemainingCashCents,
                      locale,
                    ),
                  })
                : t('finance.currencyNotice')
            }
            testId="overview-kpi-cash"
          />
          <MetricTile
            label={t('overview.kpiEquity')}
            value={formatDecimalCentsString(world.player.equityCents, locale)}
            testId="overview-kpi-equity"
          />
          <MetricTile
            label={t('overview.kpiNetProfit')}
            value={lastNetProfit}
            testId="overview-kpi-profit"
          />
          <MetricTile
            label={t('overview.kpiLoadFactor')}
            value={lastLf}
            testId="overview-kpi-lf"
          />
          <MetricTile
            label={t('overview.kpiRaskCask')}
            value={`${lastRask} / ${lastCask}`}
            testId="overview-kpi-rask-cask"
          />
          <MetricTile
            label={t('overview.kpiFleetRoutes')}
            value={`${String(world.player.fleetCount)} / ${String(world.player.activeServiceCount)}`}
            testId="overview-kpi-fleet-routes"
          />
        </div>
      </PanelCard>

      <PanelCard
        title={t('overview.operatingBasesTitle', { count: ownedBaseIds.length })}
        testId="overview-operating-bases"
      >
        <p className="mb-2.5 text-xs text-[var(--text-secondary)]">
          {t('overview.operatingBasesHint', {
            extraOverhead: formatDecimalCentsString(
              world.settings.extraBaseWeeklyOverheadCents,
              locale,
            ),
          })}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          {ownedBaseIds.map((baseId) => {
            const ap = airportById.get(baseId);
            const iata = ap?.iataCode ?? baseId;
            return (
              <button
                key={baseId}
                type="button"
                data-testid={`overview-base-badge-${iata}`}
                onClick={() => {
                  setSelectedAirportId(baseId);
                  setActiveScreen('airports');
                }}
                className="at-accent-outline inline-flex items-center gap-1.5 rounded-[4px] border px-2.5 py-1 text-xs font-medium transition hover:bg-[var(--bg-surface-hover)]"
              >
                <span className="font-mono font-semibold text-[var(--accent)]">{iata}</span>
                {ap && <span className="text-[var(--text-primary)]">{ap.name}</span>}
              </button>
            );
          })}
          {world.pendingBaseChanges.map((change) => {
            const ap = airportById.get(change.airportId);
            const iata = ap?.iataCode ?? change.airportId;
            return (
              <span
                key={`${change.batchId}-${change.airportId}-${change.kind}`}
                data-testid={`overview-pending-base-${iata}`}
              >
                <StatusBadge
                  tone={change.kind === 'EstablishBase' ? 'info' : 'warning'}
                  label={
                    change.kind === 'EstablishBase'
                      ? t('overview.pendingOpenBaseBadge', { iata })
                      : t('overview.pendingCloseBaseBadge', { iata })
                  }
                />
              </span>
            );
          })}
        </div>
      </PanelCard>

      <div className="grid gap-4 lg:grid-cols-2">
        <PanelCard title={t('overview.alertsTitle')}>
          {alerts.length === 0 ? (
            <p className="text-sm text-[var(--text-secondary)]">{t('overview.noAlerts')}</p>
          ) : (
            <ul className="space-y-2 text-xs text-[#EDD49F]">
              {alerts.map((msg) => (
                <li
                  key={msg}
                  className="rounded-[4px] border border-[var(--status-warning)]/50 bg-[var(--status-warning)]/10 px-3 py-2"
                >
                  ▲ {msg}
                </li>
              ))}
            </ul>
          )}
        </PanelCard>

        <PanelCard
          title={t('overview.recentActivityTitle')}
          actions={
            onOpenQueuedPlans ? (
              <button
                type="button"
                onClick={onOpenQueuedPlans}
                className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
              >
                {t('hud.queuedPlansButton')}
              </button>
            ) : undefined
          }
        >
          {playerRecentBatches.length === 0 ? (
            <p className="text-sm text-[var(--text-secondary)]">{t('overview.noBatches')}</p>
          ) : (
            <ul className="space-y-2 text-xs" data-testid="overview-recent-activity-list">
              {playerRecentBatches.slice(0, 8).map((b) => {
                const outcome = summarizeBatchOutcome(b.outcome);
                const headline = b.label ?? humanizeBatchFallback(b.batchId, t);
                return (
                  <li
                    key={b.batchId}
                    className="flex flex-wrap items-start justify-between gap-2 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 py-2"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-[var(--text-primary)]">{headline}</span>
                        <StatusBadge
                          tone={
                            b.status === 'APPLIED'
                              ? 'success'
                              : b.status === 'PENDING'
                                ? 'info'
                                : 'danger'
                          }
                          label={t(`batchStatus.${b.status}`)}
                        />
                      </div>
                      {outcome.resolvedAircraft.length > 0 && (
                        <div className="font-mono text-[11px] text-[#A7DFBF]">
                          {outcome.resolvedAircraft.join(' · ')}
                        </div>
                      )}
                      {outcome.errorText && (
                        <div className="text-[11px] text-[#F4B6B6]">{outcome.errorText}</div>
                      )}
                      <div className="font-mono text-[10px] text-[var(--text-muted)]">
                        {b.batchId}
                      </div>
                    </div>
                    <span className="text-[11px] text-[var(--text-secondary)] tabular-nums">
                      {b.status === 'PENDING'
                        ? t('header.weekBadge', { week: formatWeekNumber(world.simMinute) + 1 })
                        : t('overview.turnCompletedLabel')}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </PanelCard>
      </div>
    </div>
  );
}
