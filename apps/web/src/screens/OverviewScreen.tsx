import {
  resolveCarrierPositioningMode,
  resolveWorldClockMode,
  type PlanProjectionResponse,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import type { EChartsCoreOption } from 'echarts';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  useAirportsQuery,
  useFleetQuery,
  useReportsQuery,
  useWorldOverviewQuery,
} from '../api/index.js';
import { CompanyPolicyPanel } from '../components/CompanyPolicyPanel.js';
import { EChartPanel } from '../components/EChartPanel.js';
import { PanelCard, StatusBadge } from '../components/UiPrimitives.js';
import {
  formatBpsPercent,
  formatDecimalCentsString,
  formatIntegerCount,
  formatUnitRateFixed,
  formatWeekNumber,
  parseDecimalBigInt,
} from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import { useAppStore, type AppScreenId } from '../state/useAppStore.js';
import { useRealtimeStore } from '../state/useRealtimeStore.js';
import {
  computeProfitWeekOverWeekDelta,
  extractWeeklyReportMetrics,
  getLatestOwnServiceTraffic,
} from './workspaceMetrics.js';

export interface OverviewScreenProps {
  readonly world: WorldSummaryResponse;
  readonly planProjection?: PlanProjectionResponse | null;
  readonly locale: SupportedLocale;
  readonly onOpenQueuedPlans?: () => void;
}

interface ActionableAlertItem {
  readonly id: string;
  readonly severity: 'danger' | 'warning' | 'info';
  readonly message: string;
  readonly actionLabel: string;
  readonly onAction: () => void;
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
  if (batchId.includes('policy')) return t('overview.summaryPolicyUpdate');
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
  const [trendView, setTrendView] = useState<'chart' | 'table'>('chart');
  const isRealtime = resolveWorldClockMode(world.settings) === 'realtime';
  const isV1Positioning = resolveCarrierPositioningMode(world.settings) === 'v1';
  const livePlayerHud = useRealtimeStore((s) =>
    isRealtime && s.worldId === world.worldId ? s.playerHud : null,
  );

  const overviewQuery = useWorldOverviewQuery(isRealtime ? world.worldId : null);
  const reportsQuery = useReportsQuery(world.worldId, world.stateVersion);
  const airportsQuery = useAirportsQuery(world.worldId, world.stateVersion);
  const fleetQuery = useFleetQuery(world.worldId, world.stateVersion);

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

  const weeklyReports = useMemo(
    () => reportsQuery.data?.weeklyReports ?? [],
    [reportsQuery.data?.weeklyReports],
  );
  const weeklySummaries = useMemo(
    () => weeklyReports.map(extractWeeklyReportMetrics),
    [weeklyReports],
  );

  const latestSummary = weeklySummaries[weeklySummaries.length - 1] ?? null;
  const wowDelta = useMemo(() => computeProfitWeekOverWeekDelta(weeklyReports), [weeklyReports]);
  const latestTraffic = useMemo(() => getLatestOwnServiceTraffic(weeklyReports), [weeklyReports]);

  const rolling7d = overviewQuery.data?.rolling7d ?? world.rolling7d ?? null;
  const rolling7dServiceTraffic = useMemo(
    () => overviewQuery.data?.rolling7dServiceTraffic ?? [],
    [overviewQuery.data?.rolling7dServiceTraffic],
  );
  const liveCashCents =
    livePlayerHud?.cashCents ?? overviewQuery.data?.player.cashCents ?? world.player.cashCents;
  const liveEquityCents =
    livePlayerHud?.equityCents ??
    overviewQuery.data?.player.equityCents ??
    world.player.equityCents;
  const liveFleetCount =
    livePlayerHud?.fleetCount ?? overviewQuery.data?.player.fleetCount ?? world.player.fleetCount;
  const liveActiveServiceCount =
    livePlayerHud?.activeServiceCount ??
    overviewQuery.data?.player.activeServiceCount ??
    world.player.activeServiceCount;
  const livePendingTransitionCount =
    livePlayerHud?.pendingTransitionCount ??
    overviewQuery.data?.pendingTransitions.length ??
    world.pendingTransitionCount ??
    0;

  const idleAircraftCount = useMemo(() => {
    let count = 0;
    for (const ac of fleetQuery.data?.fleet ?? []) {
      if (ac.lifecycle !== 'active') continue;
      const hasActiveRots = (ac.activeRevision?.rotations.length ?? 0) > 0;
      const hasPendingRots = ac.pendingRevisions.some((r) => r.rotations.length > 0);
      const hasStagedRots =
        ac.pendingTransition?.action.kind === 'set_schedule' &&
        ac.pendingTransition.action.rotations.length > 0;
      if (!hasActiveRots && !hasPendingRots && !hasStagedRots) {
        count += 1;
      }
    }
    return count;
  }, [fleetQuery.data?.fleet]);

  const lossMakingRouteCount = useMemo(() => {
    const sourceItems =
      isRealtime && rolling7dServiceTraffic.length > 0
        ? rolling7dServiceTraffic
        : latestTraffic.items;
    return sourceItems.filter((item) => parseDecimalBigInt(item.legContributionCents) < 0n).length;
  }, [isRealtime, latestTraffic.items, rolling7dServiceTraffic]);

  const incomingOfferCount = useMemo(
    () => world.ownPartnershipOffers.filter((o) => o.direction === 'incoming').length,
    [world.ownPartnershipOffers],
  );

  const pendingPlanCount = planProjection?.pendingPlans.length ?? 0;
  const plannedFleetCount = planProjection?.plannedFleet.length ?? 0;
  const plannedServicesCount = planProjection?.plannedServices.length ?? 0;

  const alerts: readonly ActionableAlertItem[] = useMemo(() => {
    const list: ActionableAlertItem[] = [];
    const jump = (screen: AppScreenId) => () => {
      setActiveScreen(screen);
    };

    if (world.player.status === 'distressed') {
      list.push({
        id: 'distressed',
        severity: 'danger',
        message: t('overview.alertDistressed'),
        actionLabel: t('overview.actionViewFinance'),
        onAction: jump('reports'),
      });
    }
    if (liveFleetCount === 0 && plannedFleetCount === 0) {
      list.push({
        id: 'no-fleet',
        severity: 'warning',
        message: t('overview.alertNoFleet'),
        actionLabel: t('overview.actionBuyAircraft'),
        onAction: jump('aircraft'),
      });
    }
    if (liveActiveServiceCount === 0 && plannedServicesCount === 0) {
      list.push({
        id: 'no-routes',
        severity: 'warning',
        message: t('overview.alertNoRoutes'),
        actionLabel: t('overview.actionPlanRoute'),
        onAction: jump('schedule'),
      });
    }
    if (lossMakingRouteCount > 0) {
      list.push({
        id: 'loss-routes',
        severity: 'danger',
        message: t('overview.alertLossMakingRoutes', { count: lossMakingRouteCount }),
        actionLabel: t('overview.actionInspectRoutes'),
        onAction: jump('routes'),
      });
    }
    if (idleAircraftCount > 0) {
      list.push({
        id: 'idle-aircraft',
        severity: 'warning',
        message: t('overview.alertIdleAircraft', { count: idleAircraftCount }),
        actionLabel: t('overview.actionInspectFleet'),
        onAction: jump('fleet'),
      });
    }
    if (isRealtime && livePendingTransitionCount > 0) {
      list.push({
        id: 'pending-transitions',
        severity: 'info',
        message: t('realtime.analytics.alertPendingTransitions', {
          count: livePendingTransitionCount,
        }),
        actionLabel: t('overview.actionInspectFleet'),
        onAction: jump('fleet'),
      });
    }
    if (incomingOfferCount > 0) {
      list.push({
        id: 'incoming-offers',
        severity: 'info',
        message: t('overview.alertIncomingOffers', { count: incomingOfferCount }),
        actionLabel: t('overview.actionInspectRivals'),
        onAction: jump('rivals'),
      });
    }
    if (!isRealtime && pendingPlanCount > 0 && onOpenQueuedPlans) {
      list.push({
        id: 'queued-plans',
        severity: 'info',
        message: t('overview.alertQueuedPlans', { count: pendingPlanCount }),
        actionLabel: t('overview.actionReviewQueue'),
        onAction: onOpenQueuedPlans,
      });
    }
    return list;
  }, [
    idleAircraftCount,
    incomingOfferCount,
    isRealtime,
    liveActiveServiceCount,
    liveFleetCount,
    livePendingTransitionCount,
    lossMakingRouteCount,
    onOpenQueuedPlans,
    pendingPlanCount,
    plannedFleetCount,
    plannedServicesCount,
    setActiveScreen,
    t,
    world.player.status,
  ]);

  const trendChartOption: EChartsCoreOption = useMemo(() => {
    const weeks = weeklySummaries.map((w) => `W${String(w.weekIndex + 1)}`);
    return {
      tooltip: { trigger: 'axis' },
      legend: { textStyle: { color: '#C8C8C8', fontSize: 11 }, top: 4 },
      grid: { left: 56, right: 56, top: 34, bottom: 26 },
      xAxis: { type: 'category', data: weeks, axisLabel: { color: '#A1A1A1', fontSize: 11 } },
      yAxis: [
        {
          type: 'value',
          name: '$M',
          nameTextStyle: { color: '#A1A1A1', fontSize: 10 },
          axisLabel: { color: '#A1A1A1', fontSize: 10 },
          splitLine: { lineStyle: { color: '#2A2A2A' } },
        },
        {
          type: 'value',
          name: '$M',
          nameTextStyle: { color: '#A1A1A1', fontSize: 10 },
          axisLabel: { color: '#A1A1A1', fontSize: 10 },
          splitLine: { show: false },
        },
      ],
      series: [
        {
          name: t('overview.trendCashSeries'),
          type: 'line',
          smooth: true,
          yAxisIndex: 0,
          itemStyle: { color: '#C9A66B' },
          data: weeklySummaries.map((w) =>
            Number((Number(w.endingCashCents) / 100_000_000).toFixed(2)),
          ),
        },
        {
          name: t('overview.trendProfitSeries'),
          type: 'bar',
          yAxisIndex: 1,
          itemStyle: { color: '#65B88A' },
          data: weeklySummaries.map((w) =>
            Number((Number(w.netProfitCents) / 100_000_000).toFixed(3)),
          ),
        },
      ],
    };
  }, [t, weeklySummaries]);

  const playerRecentBatches = useMemo(
    () => world.recentBatches.filter((b) => b.airlineId === world.playerAirlineId),
    [world.playerAirlineId, world.recentBatches],
  );

  const rollingProfitCentsStr =
    livePlayerHud?.rolling7dProfitCents ?? rolling7d?.flightContributionCents ?? '0';
  const rollingProfitBig = parseDecimalBigInt(rollingProfitCentsStr);

  const periodRevenueBreakdown = useMemo(() => {
    if (isRealtime && rolling7d) {
      const totalBig = parseDecimalBigInt(rolling7d.legRevenueCents);
      const ancBig = parseDecimalBigInt(rolling7d.ancillaryRevenueCents ?? '0');
      const tktBig =
        rolling7d.ticketRevenueCents !== undefined
          ? parseDecimalBigInt(rolling7d.ticketRevenueCents)
          : totalBig >= ancBig
            ? totalBig - ancBig
            : totalBig;
      const costBig = parseDecimalBigInt(rolling7d.totalOperatingCostCents);
      return {
        hasData: true,
        totalRevenueCents: totalBig,
        ticketRevenueCents: tktBig,
        ancillaryRevenueCents: ancBig,
        operatingCostCents: costBig,
      };
    }
    if (latestSummary) {
      return {
        hasData: true,
        totalRevenueCents:
          latestSummary.ticketRevenueCents + latestSummary.ancillaryRevenueCents,
        ticketRevenueCents: latestSummary.ticketRevenueCents,
        ancillaryRevenueCents: latestSummary.ancillaryRevenueCents,
        operatingCostCents: latestSummary.operationalCostCents,
      };
    }
    return {
      hasData: false,
      totalRevenueCents: 0n,
      ticketRevenueCents: 0n,
      ancillaryRevenueCents: 0n,
      operatingCostCents: 0n,
    };
  }, [isRealtime, latestSummary, rolling7d]);

  const lastNetProfitDisplay = isRealtime
    ? formatDecimalCentsString(rollingProfitCentsStr, locale)
    : latestSummary
      ? formatDecimalCentsString(latestSummary.netProfitCents, locale)
      : '—';
  const lastLfDisplay = isRealtime
    ? rolling7d && rolling7d.loadFactorBps !== null
      ? formatBpsPercent(rolling7d.loadFactorBps, locale)
      : latestSummary
        ? formatBpsPercent(latestSummary.loadFactorBps, locale)
        : '—'
    : latestSummary
      ? formatBpsPercent(latestSummary.loadFactorBps, locale)
      : '—';
  const lastRaskDisplay = latestSummary ? formatUnitRateFixed(latestSummary.raskFixed, locale) : '—';
  const lastCaskDisplay = latestSummary ? formatUnitRateFixed(latestSummary.caskFixed, locale) : '—';

  const wowDeltaText = useMemo(() => {
    if (!wowDelta || !latestSummary) return null;
    const sign = wowDelta.deltaCents > 0n ? '+' : '';
    const formatted = `${sign}${formatDecimalCentsString(wowDelta.deltaCents, locale)}`;
    return t('overview.wowDeltaLabel', {
      delta: formatted,
      prevWeek: latestSummary.weekIndex,
    });
  }, [latestSummary, locale, t, wowDelta]);

  return (
    <div className="space-y-4" data-testid="overview-screen">
      {/* Compact Financial Headline + Operational Summary (Replaces Equal-Weight KPI Card Grid) */}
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
            <StatusBadge
              tone={isRealtime ? 'info' : 'neutral'}
              label={
                isRealtime
                  ? t('realtime.analytics.rolling7dPeriodBadge')
                  : latestSummary
                    ? t('overview.headlinePeriod', { week: latestSummary.weekIndex + 1 })
                    : t('overview.headlineNoCompletedWeek')
              }
            />
            {!isRealtime && pendingPlanCount > 0 && onOpenQueuedPlans && (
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
        <div className="grid gap-4 lg:grid-cols-12">
          {/* Primary Financial Headline */}
          <div className="flex flex-wrap items-baseline justify-between gap-4 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3.5 lg:col-span-7">
            <div data-testid="overview-kpi-cash">
              <div className="text-[11px] font-medium text-[var(--text-secondary)]">
                {t('overview.kpiCash')}
              </div>
              <div className="mt-0.5 font-mono text-2xl font-bold text-[var(--text-primary)] tabular-nums">
                {formatDecimalCentsString(liveCashCents, locale)}
              </div>
              <div className="mt-0.5 text-[11px] text-[var(--text-secondary)] tabular-nums">
                {!isRealtime && pendingPlanCount > 0 && planProjection
                  ? t('hud.projectedCashCue', {
                      amount: formatDecimalCentsString(
                        planProjection.projectedRemainingCashCents,
                        locale,
                      ),
                    })
                  : t('finance.currencyNotice')}
              </div>
            </div>

            <div data-testid="overview-kpi-profit">
              <div className="text-[11px] font-medium text-[var(--text-secondary)]">
                {isRealtime
                  ? t('realtime.analytics.rolling7dFlightContribution')
                  : t('overview.kpiNetProfit')}
              </div>
              <div
                className={`mt-0.5 font-mono text-xl font-bold tabular-nums ${
                  isRealtime
                    ? rollingProfitBig > 0n
                      ? 'text-[var(--status-positive)]'
                      : rollingProfitBig < 0n
                        ? 'text-[var(--status-negative)]'
                        : 'text-[var(--text-primary)]'
                    : !latestSummary
                      ? 'text-[var(--text-secondary)]'
                      : latestSummary.netProfitCents > 0n
                        ? 'text-[var(--status-positive)]'
                        : latestSummary.netProfitCents < 0n
                          ? 'text-[var(--status-negative)]'
                          : 'text-[var(--text-primary)]'
                }`}
              >
                {lastNetProfitDisplay}
              </div>
              {isRealtime && rolling7d ? (
                <div
                  data-testid="overview-rolling-7d-meta"
                  className="mt-0.5 font-mono text-[11px] text-[var(--text-secondary)] tabular-nums"
                >
                  {t('realtime.analytics.rolling7dDeparturesAndPax', {
                    departures: formatIntegerCount(rolling7d.commercialDepartures, locale),
                    pax: formatIntegerCount(rolling7d.boardedPassengers, locale),
                  })}
                </div>
              ) : (
                wowDeltaText && (
                  <div
                    data-testid="overview-profit-wow-delta"
                    className={`mt-0.5 font-mono text-[11px] tabular-nums ${
                      wowDelta && wowDelta.deltaCents >= 0n
                        ? 'text-[var(--status-positive)]'
                        : 'text-[var(--status-negative)]'
                    }`}
                  >
                    {wowDeltaText}
                  </div>
                )
              )}
            </div>

            <div data-testid="overview-kpi-equity">
              <div className="text-[11px] font-medium text-[var(--text-secondary)]">
                {t('overview.kpiEquity')}
              </div>
              <div className="mt-0.5 font-mono text-base font-semibold text-[var(--text-primary)] tabular-nums">
                {formatDecimalCentsString(liveEquityCents, locale)}
              </div>
            </div>
          </div>

          {/* Secondary Operational Snapshot */}
          <div className="grid grid-cols-3 gap-2 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3 lg:col-span-5">
            <div data-testid="overview-kpi-fleet-routes">
              <div className="text-[11px] text-[var(--text-secondary)]">
                {t('overview.kpiFleetRoutes')}
              </div>
              <div className="mt-1 font-mono text-base font-semibold text-[var(--text-primary)] tabular-nums">
                {String(liveFleetCount)} / {String(liveActiveServiceCount)}
              </div>
            </div>
            <div data-testid="overview-kpi-lf">
              <div className="text-[11px] text-[var(--text-secondary)]">
                {isRealtime
                  ? t('realtime.analytics.rolling7dLoadFactor')
                  : t('overview.kpiLoadFactor')}
              </div>
              <div className="mt-1 font-mono text-base font-semibold text-[var(--text-primary)] tabular-nums">
                {lastLfDisplay}
              </div>
            </div>
            <div data-testid="overview-kpi-rask-cask">
              <div className="text-[11px] text-[var(--text-secondary)]">
                {t('overview.kpiRaskCask')}
              </div>
              <div className="mt-1 font-mono text-sm font-semibold text-[var(--text-primary)] tabular-nums">
                {lastRaskDisplay} / {lastCaskDisplay}
              </div>
            </div>
          </div>
        </div>

        {/* Ticket vs. Ancillary Revenue & Operating Cost Strip (Rolling 7d or Latest Completed Week) */}
        {(isV1Positioning ||
          periodRevenueBreakdown.ancillaryRevenueCents > 0n ||
          periodRevenueBreakdown.hasData) && (
          <div
            data-testid="overview-revenue-breakdown"
            className="mt-3 grid grid-cols-2 gap-2.5 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3.5 py-2.5 text-xs sm:grid-cols-4"
          >
            <div data-testid="overview-kpi-total-revenue">
              <div className="text-[11px] text-[var(--text-secondary)]">
                {t('overview.kpiTotalOperatingRevenue')}
              </div>
              <div className="mt-0.5 font-mono text-sm font-semibold text-[var(--text-primary)] tabular-nums">
                {periodRevenueBreakdown.hasData
                  ? formatDecimalCentsString(periodRevenueBreakdown.totalRevenueCents, locale)
                  : '—'}
              </div>
            </div>
            <div data-testid="overview-kpi-ticket-revenue">
              <div className="text-[11px] text-[var(--text-secondary)]">
                {t('reports.ticketRevenue')}
              </div>
              <div className="mt-0.5 font-mono text-sm font-semibold text-[var(--text-primary)] tabular-nums">
                {periodRevenueBreakdown.hasData
                  ? formatDecimalCentsString(periodRevenueBreakdown.ticketRevenueCents, locale)
                  : '—'}
              </div>
            </div>
            <div data-testid="overview-kpi-ancillary-revenue">
              <div className="text-[11px] text-[var(--text-secondary)]">
                {t('reports.accounts.ancillary_revenue')}
              </div>
              <div className="mt-0.5 font-mono text-sm font-semibold text-[var(--accent)] tabular-nums">
                {periodRevenueBreakdown.hasData
                  ? formatDecimalCentsString(periodRevenueBreakdown.ancillaryRevenueCents, locale)
                  : '—'}
              </div>
            </div>
            <div data-testid="overview-kpi-operating-cost">
              <div className="text-[11px] text-[var(--text-secondary)]">
                {t('overview.kpiOperatingCost')}
              </div>
              <div className="mt-0.5 font-mono text-sm font-semibold text-[var(--text-secondary)] tabular-nums">
                {periodRevenueBreakdown.hasData
                  ? formatDecimalCentsString(periodRevenueBreakdown.operatingCostCents, locale)
                  : '—'}
              </div>
            </div>
          </div>
        )}
      </PanelCard>

      {/* Brand Positioning, Staff Proficiency & Company Policy (ADR 0016 AI-2, carrierPositioningMode === 'v1') */}
      {isV1Positioning && (
        <CompanyPolicyPanel
          world={world}
          livePlayer={
            overviewQuery.data && overviewQuery.data.stateVersion >= world.stateVersion
              ? overviewQuery.data.player
              : undefined
          }
          planProjection={planProjection}
          locale={locale}
        />
      )}

      {/* Multi-Week Trend Chart + Prioritized Actionable Alerts */}
      <div className="grid gap-4 lg:grid-cols-12">
        <div className="lg:col-span-7">
          <PanelCard
            title={t('overview.trendChartTitle')}
            testId="overview-trend-panel"
            actions={
              weeklySummaries.length > 0 ? (
                <div className="inline-flex overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[11px]">
                  <button
                    type="button"
                    data-testid="overview-trend-view-chart"
                    aria-pressed={trendView === 'chart'}
                    onClick={() => {
                      setTrendView('chart');
                    }}
                    className={`px-2 py-0.5 font-medium ${
                      trendView === 'chart'
                        ? 'at-accent-btn font-semibold'
                        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {t('overview.chartViewChart')}
                  </button>
                  <button
                    type="button"
                    data-testid="overview-trend-view-table"
                    aria-pressed={trendView === 'table'}
                    onClick={() => {
                      setTrendView('table');
                    }}
                    className={`border-l border-[var(--border-subtle)] px-2 py-0.5 font-medium ${
                      trendView === 'table'
                        ? 'at-accent-btn font-semibold'
                        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {t('overview.chartViewTable')}
                  </button>
                </div>
              ) : undefined
            }
          >
            {weeklySummaries.length === 0 ? (
              <p className="py-6 text-center text-xs text-[var(--text-secondary)]">
                {t('overview.trendChartEmpty')}
              </p>
            ) : trendView === 'chart' ? (
              <EChartPanel
                option={trendChartOption}
                heightPx={220}
                ariaLabel={t('overview.trendChartTitle')}
                testId="overview-trend-chart"
              />
            ) : (
              <div className="max-h-56 overflow-auto">
                <table className="w-full text-left text-xs" data-testid="overview-trend-table">
                  <thead className="border-b border-[var(--border-subtle)] text-[var(--text-secondary)]">
                    <tr>
                      <th className="py-1.5 pr-3">{t('reports.colWeek')}</th>
                      <th className="py-1.5 pr-3">{t('reports.cashAccount')}</th>
                      <th className="py-1.5 pr-3">{t('reports.colNetProfit')}</th>
                      <th className="py-1.5">{t('reports.colLf')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)]/60 font-mono tabular-nums">
                    {weeklySummaries.map((w) => (
                      <tr key={w.weekIndex}>
                        <td className="py-1.5 pr-3 text-[var(--text-primary)]">
                          W{w.weekIndex + 1}
                        </td>
                        <td className="py-1.5 pr-3 text-[var(--text-primary)]">
                          {formatDecimalCentsString(w.endingCashCents, locale)}
                        </td>
                        <td className="py-1.5 pr-3 text-[var(--text-primary)]">
                          {formatDecimalCentsString(w.netProfitCents, locale)}
                        </td>
                        <td className="py-1.5 text-[var(--text-secondary)]">
                          {formatBpsPercent(w.loadFactorBps, locale)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </PanelCard>
        </div>

        <div className="lg:col-span-5">
          <PanelCard title={t('overview.alertsTitle')} testId="overview-alerts-panel">
            {alerts.length === 0 ? (
              <p className="text-sm text-[var(--text-secondary)]">{t('overview.noAlerts')}</p>
            ) : (
              <ul className="space-y-2 text-xs">
                {alerts.map((alert) => (
                  <li
                    key={alert.id}
                    data-testid={`overview-alert-${alert.id}`}
                    className={`flex flex-wrap items-center justify-between gap-2 rounded-[4px] border px-3 py-2 ${
                      alert.severity === 'danger'
                        ? 'border-[var(--status-negative)]/55 bg-[var(--status-negative)]/12 text-[#F4B6B6]'
                        : alert.severity === 'warning'
                          ? 'border-[var(--status-warning)]/50 bg-[var(--status-warning)]/10 text-[#EDD49F]'
                          : 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                    }`}
                  >
                    <span className="min-w-0 flex-1">
                      {alert.severity === 'danger' ? '✕' : alert.severity === 'warning' ? '▲' : '◆'}{' '}
                      {alert.message}
                    </span>
                    <button
                      type="button"
                      data-testid={`overview-alert-action-${alert.id}`}
                      onClick={alert.onAction}
                      className="shrink-0 rounded-[4px] border border-current/40 bg-[var(--bg-surface)]/80 px-2.5 py-1 text-[11px] font-semibold text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
                    >
                      {alert.actionLabel}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </PanelCard>
        </div>
      </div>

      {/* Operating Bases & Recent Activity */}
      <div className="grid gap-4 lg:grid-cols-2">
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

        <PanelCard
          title={t('overview.recentActivityTitle')}
          actions={
            !isRealtime && onOpenQueuedPlans ? (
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
