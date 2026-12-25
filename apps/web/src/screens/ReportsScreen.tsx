import {
  resolveCarrierPositioningMode,
  resolveWorldClockMode,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import type { EChartsCoreOption } from 'echarts';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  useAirportsQuery,
  useReportsQuery,
  useWorldFinanceQuery,
} from '../api/index.js';
import { EChartPanel } from '../components/EChartPanel.js';
import { MetricTile, PanelCard, StatusBadge } from '../components/UiPrimitives.js';
import {
  formatBpsPercent,
  formatDecimalCentsString,
  formatIntegerCount,
  formatUnitRateFixed,
  parseDecimalBigInt,
} from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import {
  classifyLedgerOperatingExpenses,
  extractWeeklyReportMetrics,
  getLatestOwnServiceTraffic,
} from './workspaceMetrics.js';

export interface ReportsScreenProps {
  readonly world: WorldSummaryResponse;
  readonly locale: SupportedLocale;
}

type ContributionSortMode = 'contrib_desc' | 'contrib_asc' | 'rev_desc' | 'lf_desc' | 'route_asc';

const KNOWN_LEDGER_ACCOUNTS = new Set([
  'cash',
  'equity',
  'ticket_revenue',
  'ancillary_revenue',
  'operating_expenses',
  'depreciation_expense',
  'interest_expense',
  'aircraft_assets',
  'accumulated_depreciation',
  'debt',
]);

function formatLedgerAccountLabel(account: string, t: (key: string) => string): string {
  if (KNOWN_LEDGER_ACCOUNTS.has(account)) {
    return t(`reports.accounts.${account}`);
  }
  return account
    .split('_')
    .filter((p) => p.length > 0)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join(' ');
}

function summarizeSettlement(settlementId: string, t: (key: string) => string): string {
  if (settlementId.includes('initial') || settlementId.includes('seed')) {
    return t('reports.settlementInitialCapital');
  }
  if (settlementId.includes('buy') || settlementId.includes('aircraft')) {
    return t('reports.settlementAircraftOrder');
  }
  if (settlementId.includes('base')) {
    return t('reports.settlementBaseFee');
  }
  if (settlementId.includes('cabin') || settlementId.includes('refit')) {
    return t('reports.settlementCabinRefit');
  }
  if (settlementId.includes('ancillary')) {
    return t('reports.settlementAncillaryOps');
  }
  if (settlementId.includes('occ') || settlementId.includes('flight') || settlementId.includes('leg')) {
    return t('reports.settlementFlightOps');
  }
  if (settlementId.includes('week') || settlementId.includes('close') || settlementId.includes('dep')) {
    return t('reports.settlementWeeklyClose');
  }
  return t('reports.settlementGeneral');
}

export function ReportsScreen({ world, locale }: ReportsScreenProps) {
  const { t } = useTranslation('common');
  const [chartsMode, setChartsMode] = useState<'charts' | 'tables'>('charts');
  const [contribSort, setContribSort] = useState<ContributionSortMode>('contrib_desc');
  const isRealtime = resolveWorldClockMode(world.settings) === 'realtime';
  const isV1Positioning = resolveCarrierPositioningMode(world.settings) === 'v1';

  const financeQuery = useWorldFinanceQuery(isRealtime ? world.worldId : null);
  const reportsQuery = useReportsQuery(isRealtime ? null : world.worldId, world.stateVersion);
  const reportsData = isRealtime ? financeQuery.data : reportsQuery.data;
  const isReportsLoading = isRealtime ? financeQuery.isLoading : reportsQuery.isLoading;
  const airportsQuery = useAirportsQuery(world.worldId, world.stateVersion);

  const airportIataById = useMemo(() => {
    const map = new Map<string, string>();
    for (const ap of airportsQuery.data?.airports ?? []) {
      map.set(ap.id, ap.iataCode);
    }
    return map;
  }, [airportsQuery.data?.airports]);

  const weekly = useMemo(
    () => reportsData?.weeklyReports ?? [],
    [reportsData?.weeklyReports],
  );
  const weeklySummaries = useMemo(
    () => weekly.map(extractWeeklyReportMetrics),
    [weekly],
  );
  const latestWeek = weeklySummaries[weeklySummaries.length - 1] ?? null;

  const entries = useMemo(
    () => reportsData?.ledgerEntries ?? [],
    [reportsData?.ledgerEntries],
  );
  const expenseBreakdown = useMemo(
    () => classifyLedgerOperatingExpenses(entries),
    [entries],
  );

  const rolling7d = reportsData?.rolling7d ?? world.rolling7d ?? null;
  const rolling7dServiceTraffic = useMemo(
    () => reportsData?.rolling7dServiceTraffic ?? [],
    [reportsData?.rolling7dServiceTraffic],
  );

  const latestServiceTraffic = useMemo(
    () => getLatestOwnServiceTraffic(weekly),
    [weekly],
  );

  const activeContributionItems = useMemo(
    () => (isRealtime ? rolling7dServiceTraffic : latestServiceTraffic.items),
    [isRealtime, latestServiceTraffic.items, rolling7dServiceTraffic],
  );

  const sortedRouteContributions = useMemo(() => {
    const list = [...activeContributionItems];
    list.sort((a, b) => {
      if (contribSort === 'contrib_desc') {
        const diff =
          parseDecimalBigInt(b.legContributionCents) - parseDecimalBigInt(a.legContributionCents);
        if (diff !== 0n) return diff > 0n ? 1 : -1;
      } else if (contribSort === 'contrib_asc') {
        const diff =
          parseDecimalBigInt(a.legContributionCents) - parseDecimalBigInt(b.legContributionCents);
        if (diff !== 0n) return diff > 0n ? 1 : -1;
      } else if (contribSort === 'rev_desc') {
        const diff =
          parseDecimalBigInt(b.legRevenueCents) - parseDecimalBigInt(a.legRevenueCents);
        if (diff !== 0n) return diff > 0n ? 1 : -1;
      } else if (contribSort === 'lf_desc') {
        const diff = (b.loadFactorBps ?? -1) - (a.loadFactorBps ?? -1);
        if (diff !== 0) return diff;
      }
      const routeA = `${airportIataById.get(a.originId) ?? a.originId}-${airportIataById.get(a.destinationId) ?? a.destinationId}`;
      const routeB = `${airportIataById.get(b.originId) ?? b.originId}-${airportIataById.get(b.destinationId) ?? b.destinationId}`;
      return routeA.localeCompare(routeB) || a.serviceId.localeCompare(b.serviceId);
    });
    return list;
  }, [activeContributionItems, airportIataById, contribSort]);

  const cashChartOption: EChartsCoreOption = useMemo(() => {
    const weeks = weeklySummaries.map((w) => `W${String(w.weekIndex + 1)}`);
    return {
      tooltip: { trigger: 'axis' },
      legend: { textStyle: { color: '#C8C8C8', fontSize: 11 }, top: 4 },
      grid: { left: 68, right: 16, top: 34, bottom: 28 },
      xAxis: { type: 'category', data: weeks, axisLabel: { color: '#A1A1A1', fontSize: 11 } },
      yAxis: {
        type: 'value',
        axisLabel: { color: '#A1A1A1', fontSize: 10 },
        splitLine: { lineStyle: { color: '#2A2A2A' } },
      },
      series: [
        {
          name: t('reports.endingCashSeries'),
          type: 'line',
          smooth: true,
          areaStyle: { color: 'rgba(201, 166, 107, 0.14)' },
          itemStyle: { color: '#C9A66B' },
          data: weeklySummaries.map((w) => Number(w.endingCashCents) / 100),
        },
      ],
    };
  }, [t, weeklySummaries]);

  const profitChartOption: EChartsCoreOption = useMemo(() => {
    const weeks = weeklySummaries.map((w) => `W${String(w.weekIndex + 1)}`);
    return {
      tooltip: { trigger: 'axis' },
      legend: { textStyle: { color: '#C8C8C8', fontSize: 11 }, top: 4 },
      grid: { left: 68, right: 16, top: 34, bottom: 28 },
      xAxis: { type: 'category', data: weeks, axisLabel: { color: '#A1A1A1', fontSize: 11 } },
      yAxis: {
        type: 'value',
        axisLabel: { color: '#A1A1A1', fontSize: 10 },
        splitLine: { lineStyle: { color: '#2A2A2A' } },
      },
      series: [
        {
          name: t('reports.colRev'),
          type: 'bar',
          itemStyle: { color: '#C9A66B' },
          data: weeklySummaries.map(
            (w) => Number(w.ticketRevenueCents + w.ancillaryRevenueCents) / 100,
          ),
        },
        {
          name: t('reports.colOpCost'),
          type: 'bar',
          itemStyle: { color: '#DF7474' },
          data: weeklySummaries.map((w) => Number(w.operationalCostCents) / 100),
        },
        {
          name: t('reports.colNetProfit'),
          type: 'line',
          itemStyle: { color: '#65B88A' },
          data: weeklySummaries.map((w) => Number(w.netProfitCents) / 100),
        },
      ],
    };
  }, [t, weeklySummaries]);

  const kpiChartOption: EChartsCoreOption = useMemo(() => {
    const weeks = weeklySummaries.map((w) => `W${String(w.weekIndex + 1)}`);
    return {
      tooltip: { trigger: 'axis' },
      legend: { textStyle: { color: '#C8C8C8', fontSize: 11 }, top: 4 },
      grid: { left: 48, right: 16, top: 34, bottom: 28 },
      xAxis: { type: 'category', data: weeks, axisLabel: { color: '#A1A1A1', fontSize: 11 } },
      yAxis: {
        type: 'value',
        min: 0,
        max: 100,
        axisLabel: { color: '#A1A1A1', fontSize: 10, formatter: '{value}%' },
        splitLine: { lineStyle: { color: '#2A2A2A' } },
      },
      series: [
        {
          name: t('reports.colLf'),
          type: 'line',
          smooth: true,
          itemStyle: { color: '#C9A66B' },
          data: weeklySummaries.map((w) =>
            w.loadFactorBps !== null ? Number((w.loadFactorBps / 100).toFixed(1)) : 0,
          ),
        },
        {
          name: t('reports.colUtil'),
          type: 'line',
          smooth: true,
          itemStyle: { color: '#65B88A' },
          data: weeklySummaries.map((w) =>
            w.aircraftUtilizationBps !== null
              ? Number((w.aircraftUtilizationBps / 100).toFixed(1))
              : 0,
          ),
        },
      ],
    };
  }, [t, weeklySummaries]);

  const passengerMixChartOption: EChartsCoreOption = useMemo(() => {
    const weeks = weekly.map((w) => `W${String(w.week + 1)}`);
    return {
      tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
      legend: { textStyle: { color: '#C8C8C8', fontSize: 11 }, top: 4 },
      grid: { left: 56, right: 16, top: 34, bottom: 28 },
      xAxis: { type: 'category', data: weeks, axisLabel: { color: '#A1A1A1', fontSize: 11 } },
      yAxis: {
        type: 'value',
        axisLabel: { color: '#A1A1A1', fontSize: 10 },
        splitLine: { lineStyle: { color: '#2A2A2A' } },
      },
      series: [
        {
          name: t('reports.mixLocal'),
          type: 'bar',
          stack: 'paxMix',
          itemStyle: { color: '#8E95A0' },
          data: weekly.map((w) => Number(parseDecimalBigInt(w.localPassengers))),
        },
        {
          name: t('reports.mixThrough'),
          type: 'bar',
          stack: 'paxMix',
          itemStyle: { color: '#C9A66B' },
          data: weekly.map((w) => Number(parseDecimalBigInt(w.throughPassengers))),
        },
        {
          name: t('reports.mixTransfer'),
          type: 'bar',
          stack: 'paxMix',
          itemStyle: { color: '#65B88A' },
          data: weekly.map((w) => Number(parseDecimalBigInt(w.transferPassengers))),
        },
      ],
    };
  }, [t, weekly]);

  if (isReportsLoading) {
    return <p className="text-sm text-[var(--text-secondary)]">{t('states.loading')}</p>;
  }

  const ledger = reportsData?.currentLedger;
  const ledgerAncillaryBig = parseDecimalBigInt(ledger?.ancillary_revenue ?? '0');
  const showAncillaryLines =
    isV1Positioning ||
    ledgerAncillaryBig > 0n ||
    (latestWeek !== null && latestWeek.ancillaryRevenueCents > 0n) ||
    (rolling7d !== null && parseDecimalBigInt(rolling7d.ancillaryRevenueCents ?? '0') > 0n);

  const rolling7dRevenueParts = (() => {
    if (!rolling7d) return null;
    const total = parseDecimalBigInt(rolling7d.legRevenueCents);
    const anc = parseDecimalBigInt(rolling7d.ancillaryRevenueCents ?? '0');
    const tkt =
      rolling7d.ticketRevenueCents !== undefined
        ? parseDecimalBigInt(rolling7d.ticketRevenueCents)
        : total >= anc
          ? total - anc
          : total;
    return { total, ticket: tkt, ancillary: anc };
  })();

  return (
    <div className="space-y-4" data-testid="reports-screen">
      {/* Real-Time Rolling 7-Day Live Flight Financials (`GET /finance`, ADR 0015 & ADR 0016) */}
      {isRealtime && rolling7d && rolling7dRevenueParts && (
        <PanelCard
          title={t('realtime.analytics.rolling7dFinancePanelTitle')}
          testId="finance-rolling-7d-panel"
          actions={
            <StatusBadge tone="info" label={t('realtime.analytics.rolling7dPeriodBadge')} />
          }
        >
          <div
            className={`grid gap-2.5 sm:grid-cols-2 ${
              showAncillaryLines ? 'lg:grid-cols-7' : 'lg:grid-cols-5'
            }`}
          >
            <MetricTile
              label={t('realtime.analytics.rolling7dFlightContribution')}
              value={formatDecimalCentsString(rolling7d.flightContributionCents, locale)}
              testId="finance-rolling-7d-contribution"
            />
            <MetricTile
              label={t('realtime.analytics.rolling7dRevenue')}
              value={formatDecimalCentsString(rolling7dRevenueParts.total, locale)}
              testId="finance-rolling-7d-revenue"
            />
            {showAncillaryLines && (
              <>
                <MetricTile
                  label={t('reports.ticketRevenue')}
                  value={formatDecimalCentsString(rolling7dRevenueParts.ticket, locale)}
                  testId="finance-rolling-7d-ticket-revenue"
                />
                <MetricTile
                  label={t('reports.accounts.ancillary_revenue')}
                  value={formatDecimalCentsString(rolling7dRevenueParts.ancillary, locale)}
                  testId="finance-rolling-7d-ancillary-revenue"
                />
              </>
            )}
            <MetricTile
              label={t('realtime.analytics.rolling7dOperatingCost')}
              value={formatDecimalCentsString(rolling7d.totalOperatingCostCents, locale)}
              testId="finance-rolling-7d-cost"
            />
            <MetricTile
              label={t('realtime.analytics.rolling7dDeparturesLabel')}
              value={
                rolling7d.ferryDepartures > 0
                  ? `${formatIntegerCount(rolling7d.commercialDepartures, locale)} (+${String(rolling7d.ferryDepartures)} ${t('realtime.analytics.ferryShort')})`
                  : formatIntegerCount(rolling7d.commercialDepartures, locale)
              }
              testId="finance-rolling-7d-departures"
            />
            <MetricTile
              label={t('realtime.analytics.rolling7dLoadFactor')}
              value={
                rolling7d.loadFactorBps !== null
                  ? `${formatBpsPercent(rolling7d.loadFactorBps, locale)} (${formatIntegerCount(rolling7d.boardedPassengers, locale)} / ${formatIntegerCount(rolling7d.offeredSeats, locale)})`
                  : '—'
              }
              testId="finance-rolling-7d-lf"
            />
          </div>
        </PanelCard>
      )}
      {/* 1. Lead with Cash & Profitability Trend Charts + Accessible Tabular Toggle */}
      <PanelCard
        title={t('reports.chartsSectionTitle')}
        actions={
          weekly.length > 0 ? (
            <div
              role="group"
              data-testid="reports-charts-view-toggle"
              className="inline-flex overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-xs"
            >
              <button
                type="button"
                data-testid="reports-view-charts-btn"
                aria-pressed={chartsMode === 'charts'}
                onClick={() => {
                  setChartsMode('charts');
                }}
                className={`px-2.5 py-1 text-[11px] font-medium ${
                  chartsMode === 'charts'
                    ? 'at-accent-btn font-semibold'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                {t('reports.viewChartsAction')}
              </button>
              <button
                type="button"
                data-testid="reports-view-tables-btn"
                aria-pressed={chartsMode === 'tables'}
                onClick={() => {
                  setChartsMode('tables');
                }}
                className={`border-l border-[var(--border-subtle)] px-2.5 py-1 text-[11px] font-medium ${
                  chartsMode === 'tables'
                    ? 'at-accent-btn font-semibold'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                {t('reports.viewTablesAction')}
              </button>
            </div>
          ) : undefined
        }
      >
        {weekly.length === 0 ? (
          <p className="text-sm text-[var(--text-secondary)]" data-testid="reports-empty">
            {t('reports.noWeeklyReports')}
          </p>
        ) : chartsMode === 'charts' ? (
          <div className="grid gap-4 lg:grid-cols-2">
            <div>
              <h3 className="mb-1 text-xs font-semibold text-[var(--text-secondary)]">
                {t('reports.cashTrendChartTitle')}
              </h3>
              <EChartPanel
                option={cashChartOption}
                heightPx={220}
                ariaLabel={t('reports.cashTrendChartTitle')}
                testId="reports-cash-chart"
              />
            </div>
            <div>
              <h3 className="mb-1 text-xs font-semibold text-[var(--text-secondary)]">
                {t('reports.profitChartTitle')}
              </h3>
              <EChartPanel
                option={profitChartOption}
                heightPx={220}
                ariaLabel={t('reports.profitChartTitle')}
                testId="reports-profit-chart"
              />
            </div>
            <div>
              <h3 className="mb-1 text-xs font-semibold text-[var(--text-secondary)]">
                {t('reports.kpiChartTitle')}
              </h3>
              <EChartPanel
                option={kpiChartOption}
                heightPx={210}
                ariaLabel={t('reports.kpiChartTitle')}
                testId="reports-kpi-chart"
              />
            </div>
            <div>
              <h3 className="mb-1 text-xs font-semibold text-[var(--text-secondary)]">
                {t('reports.passengerMixChartTitle')}
              </h3>
              <EChartPanel
                option={passengerMixChartOption}
                heightPx={210}
                ariaLabel={t('reports.passengerMixChartTitle')}
                testId="reports-passenger-mix-chart"
              />
            </div>
          </div>
        ) : (
          <div className="overflow-x-auto" data-testid="reports-charts-tabular">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[var(--border-subtle)] text-[var(--text-secondary)]">
                <tr>
                  <th className="py-1.5 pr-3">{t('reports.colWeek')}</th>
                  <th className="py-1.5 pr-3">{t('reports.cashAccount')}</th>
                  <th className="py-1.5 pr-3">{t('reports.colRev')}</th>
                  <th className="py-1.5 pr-3">{t('reports.colOpCost')}</th>
                  <th className="py-1.5 pr-3">{t('reports.colNetProfit')}</th>
                  <th className="py-1.5 pr-3">{t('reports.colLf')}</th>
                  <th className="py-1.5 pr-3">{t('reports.colUtil')}</th>
                  <th className="py-1.5">{t('reports.colMix')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]/60 font-mono tabular-nums">
                {weekly.map((w, idx) => {
                  const s = weeklySummaries[idx];
                  if (!s) return null;
                  return (
                    <tr key={w.week}>
                      <td className="py-1.5 pr-3 text-[var(--text-primary)]">W{w.week + 1}</td>
                      <td className="py-1.5 pr-3 text-[var(--text-primary)]">
                        {formatDecimalCentsString(s.endingCashCents, locale)}
                      </td>
                      <td className="py-1.5 pr-3 text-[var(--text-primary)]">
                        {formatDecimalCentsString(
                          s.ticketRevenueCents + s.ancillaryRevenueCents,
                          locale,
                        )}
                      </td>
                      <td className="py-1.5 pr-3 text-[var(--text-secondary)]">
                        {formatDecimalCentsString(s.operationalCostCents, locale)}
                      </td>
                      <td className="py-1.5 pr-3 text-[var(--text-primary)]">
                        {formatDecimalCentsString(s.netProfitCents, locale)}
                      </td>
                      <td className="py-1.5 pr-3 text-[var(--text-primary)]">
                        {formatBpsPercent(s.loadFactorBps, locale)}
                      </td>
                      <td className="py-1.5 pr-3 text-[var(--text-primary)]">
                        {formatBpsPercent(s.aircraftUtilizationBps, locale)}
                      </td>
                      <td className="py-1.5 text-[var(--text-secondary)]">
                        {formatIntegerCount(w.localPassengers, locale)} /{' '}
                        {formatIntegerCount(w.throughPassengers, locale)} /{' '}
                        {formatIntegerCount(w.transferPassengers, locale)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </PanelCard>

      {/* 2. Structured Income Statement (Separating Recurring Overhead vs One-Off Base Establishment & Disposal) & Balance Sheet */}
      {ledger && (
        <div className="grid gap-4 lg:grid-cols-12">
          <div className="lg:col-span-7">
            <PanelCard
              title={
                latestWeek
                  ? t('reports.incomeStatementLatestTitle', { week: latestWeek.weekIndex + 1 })
                  : t('reports.incomeStatementCumulativeTitle')
              }
              testId="income-statement-card"
            >
              {/* Preserved Cumulative Ledger Headline Tiles (keeps E2E selectors intact) */}
              <div
                className={`mb-3 grid gap-2 ${
                  showAncillaryLines ? 'sm:grid-cols-3' : 'sm:grid-cols-2'
                }`}
              >
                <MetricTile
                  label={t('reports.ticketRevenue')}
                  value={formatDecimalCentsString(ledger.ticket_revenue, locale)}
                  testId="ledger-ticket-revenue"
                />
                {showAncillaryLines && (
                  <MetricTile
                    label={t('reports.accounts.ancillary_revenue')}
                    value={formatDecimalCentsString(ledger.ancillary_revenue ?? '0', locale)}
                    testId="ledger-ancillary-revenue"
                  />
                )}
                <MetricTile
                  label={t('reports.operatingExpenses')}
                  value={formatDecimalCentsString(ledger.operating_expenses, locale)}
                  testId="ledger-operating-expenses"
                />
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs" data-testid="structured-income-table">
                  <tbody className="divide-y divide-[var(--border-subtle)]/60">
                    <tr data-testid="income-row-ticket-revenue">
                      <td className="py-1.5 pr-3 text-[var(--text-primary)]">
                        {t('reports.rowTicketRevenue')}
                      </td>
                      <td className="py-1.5 text-right font-mono font-semibold text-[var(--text-primary)] tabular-nums">
                        {latestWeek
                          ? formatDecimalCentsString(latestWeek.ticketRevenueCents, locale)
                          : formatDecimalCentsString(ledger.ticket_revenue, locale)}
                      </td>
                    </tr>
                    {showAncillaryLines && (
                      <>
                        <tr data-testid="income-row-ancillary-revenue">
                          <td className="py-1.5 pr-3 text-[var(--text-primary)]">
                            {t('reports.accounts.ancillary_revenue')}
                          </td>
                          <td className="py-1.5 text-right font-mono font-semibold text-[var(--accent)] tabular-nums">
                            {latestWeek
                              ? formatDecimalCentsString(latestWeek.ancillaryRevenueCents, locale)
                              : formatDecimalCentsString(ledger.ancillary_revenue ?? '0', locale)}
                          </td>
                        </tr>
                        <tr
                          data-testid="income-row-total-revenue"
                          className="bg-[var(--bg-workspace)]/40"
                        >
                          <td className="py-1.5 pr-3 font-medium text-[var(--text-primary)]">
                            {t('reports.rowTotalOperatingRevenue')}
                          </td>
                          <td className="py-1.5 text-right font-mono font-semibold text-[var(--text-primary)] tabular-nums">
                            {latestWeek
                              ? formatDecimalCentsString(
                                  latestWeek.ticketRevenueCents + latestWeek.ancillaryRevenueCents,
                                  locale,
                                )
                              : formatDecimalCentsString(
                                  parseDecimalBigInt(ledger.ticket_revenue) + ledgerAncillaryBig,
                                  locale,
                                )}
                          </td>
                        </tr>
                      </>
                    )}
                    <tr>
                      <td className="py-1.5 pr-3 text-[var(--text-secondary)]">
                        {t('reports.rowLegOpCost')}
                      </td>
                      <td className="py-1.5 text-right font-mono text-[var(--text-secondary)] tabular-nums">
                        {latestWeek
                          ? formatDecimalCentsString(-latestWeek.legOperatingCostCents, locale)
                          : '—'}
                      </td>
                    </tr>
                    <tr className="bg-[var(--bg-workspace)]/60">
                      <td className="py-1.5 pr-3 font-medium text-[var(--text-primary)]">
                        {t('reports.rowRouteContribution')}
                      </td>
                      <td className="py-1.5 text-right font-mono font-semibold text-[var(--text-primary)] tabular-nums">
                        {latestWeek
                          ? formatDecimalCentsString(
                              latestWeek.ticketRevenueCents +
                                latestWeek.ancillaryRevenueCents -
                                latestWeek.legOperatingCostCents,
                              locale,
                            )
                          : '—'}
                      </td>
                    </tr>
                    <tr>
                      <td className="py-1.5 pr-3 text-[var(--text-secondary)]">
                        {t('reports.rowRecurringOverhead')}
                      </td>
                      <td className="py-1.5 text-right font-mono text-[var(--text-secondary)] tabular-nums">
                        {latestWeek
                          ? formatDecimalCentsString(-latestWeek.weeklyOverheadCents, locale)
                          : '—'}
                      </td>
                    </tr>
                    <tr>
                      <td className="py-1.5 pr-3 text-[var(--text-secondary)]">
                        {t('reports.rowDepreciation')}
                      </td>
                      <td className="py-1.5 text-right font-mono text-[var(--text-secondary)] tabular-nums">
                        {latestWeek
                          ? formatDecimalCentsString(-latestWeek.weeklyDepreciationCents, locale)
                          : formatDecimalCentsString(
                              -parseDecimalBigInt(ledger.depreciation_expense),
                              locale,
                            )}
                      </td>
                    </tr>
                    <tr className="bg-[var(--bg-workspace)]/60">
                      <td className="py-1.5 pr-3 font-semibold text-[var(--accent)]">
                        {t('reports.rowOperatingProfit')}
                      </td>
                      <td className="py-1.5 text-right font-mono font-semibold text-[var(--accent)] tabular-nums">
                        {latestWeek
                          ? formatDecimalCentsString(latestWeek.operationalProfitCents, locale)
                          : '—'}
                      </td>
                    </tr>
                    <tr>
                      <td className="py-1.5 pr-3 text-[var(--text-secondary)]">
                        {t('reports.rowBaseEstablishment')}
                      </td>
                      <td
                        data-testid="income-base-establish-expense"
                        className="py-1.5 text-right font-mono text-[var(--text-secondary)] tabular-nums"
                      >
                        {formatDecimalCentsString(
                          -expenseBreakdown.baseEstablishmentExpenseCents,
                          locale,
                        )}
                      </td>
                    </tr>
                    {expenseBreakdown.cabinRefitExpenseCents !== 0n && (
                      <tr>
                        <td className="py-1.5 pr-3 text-[var(--text-secondary)]">
                          {t('reports.rowCabinRefit')}
                        </td>
                        <td className="py-1.5 text-right font-mono text-[var(--text-secondary)] tabular-nums">
                          {formatDecimalCentsString(-expenseBreakdown.cabinRefitExpenseCents, locale)}
                        </td>
                      </tr>
                    )}
                    <tr>
                      <td className="py-1.5 pr-3 text-[var(--text-secondary)]">
                        {t('reports.rowDisposalGainLoss')}
                      </td>
                      <td
                        data-testid="income-disposal-gain-loss"
                        className="py-1.5 text-right font-mono text-[var(--text-secondary)] tabular-nums"
                      >
                        {formatDecimalCentsString(
                          latestWeek
                            ? latestWeek.disposalGainOrLossCents
                            : expenseBreakdown.disposalNetGainOrLossCents,
                          locale,
                        )}
                      </td>
                    </tr>
                    <tr className="border-t-2 border-[var(--border-subtle)] bg-[var(--bg-workspace)]">
                      <td className="py-2 pr-3 font-semibold text-[var(--text-primary)]">
                        {t('reports.rowNetProfit')}
                      </td>
                      <td className="py-2 text-right font-mono text-sm font-bold text-[var(--text-primary)] tabular-nums">
                        {latestWeek
                          ? formatDecimalCentsString(latestWeek.netProfitCents, locale)
                          : formatDecimalCentsString(
                              parseDecimalBigInt(ledger.ticket_revenue) +
                                parseDecimalBigInt(ledger.ancillary_revenue ?? '0') -
                                parseDecimalBigInt(ledger.operating_expenses) -
                                parseDecimalBigInt(ledger.depreciation_expense) -
                                parseDecimalBigInt(ledger.interest_expense),
                              locale,
                            )}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <p className="mt-2 text-[11px] text-[var(--text-secondary)]">
                {t('reports.rowCashFlowNote')}
              </p>
            </PanelCard>
          </div>

          <div className="space-y-4 lg:col-span-5">
            <PanelCard title={t('reports.balanceTitle')} testId="balance-sheet-card">
              <div className="grid gap-2 sm:grid-cols-2">
                <MetricTile
                  label={t('reports.cashAccount')}
                  value={formatDecimalCentsString(ledger.cash, locale)}
                />
                <MetricTile
                  label={t('reports.aircraftAssets')}
                  value={formatDecimalCentsString(ledger.aircraft_assets, locale)}
                />
                <MetricTile
                  label={t('reports.accumulatedDepreciation')}
                  value={formatDecimalCentsString(ledger.accumulated_depreciation, locale)}
                />
                <MetricTile
                  label={t('reports.equityAccount')}
                  value={formatDecimalCentsString(ledger.equity, locale)}
                />
              </div>
            </PanelCard>

            <PanelCard title={t('reports.unitDefinitionsTitle')}>
              <ul className="space-y-1 text-[11px] text-[var(--text-secondary)]">
                <li>• {t('reports.unitDefRask')}</li>
                <li>• {t('reports.unitDefCask')}</li>
                <li>• {t('reports.unitDefYield')}</li>
                <li>• {t('reports.unitDefAskRpk')}</li>
              </ul>
            </PanelCard>
          </div>
        </div>
      )}

      {/* 3. Sortable Rolling 7d / Last-Week Route Contribution Table */}
      <PanelCard
        title={
          isRealtime
            ? t('realtime.analytics.rolling7dRouteContributionTitle')
            : latestServiceTraffic.weekIndex !== null
              ? t('reports.routeContributionTitle', { week: latestServiceTraffic.weekIndex + 1 })
              : t('reports.colLegContribution')
        }
        actions={
          sortedRouteContributions.length > 0 ? (
            <select
              aria-label={t('routesPortfolio.sortLabel')}
              data-testid="reports-contrib-sort"
              value={contribSort}
              onChange={(e) => {
                setContribSort(e.target.value as ContributionSortMode);
              }}
              className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1 text-xs text-[var(--text-primary)]"
            >
              <option value="contrib_desc">{t('reports.sortContribDesc')}</option>
              <option value="contrib_asc">{t('reports.sortContribAsc')}</option>
              <option value="rev_desc">{t('reports.sortRevDesc')}</option>
              <option value="lf_desc">{t('reports.sortLfDesc')}</option>
              <option value="route_asc">{t('reports.sortRouteAsc')}</option>
            </select>
          ) : undefined
        }
      >
        {sortedRouteContributions.length === 0 ? (
          <p
            className="text-xs text-[var(--text-secondary)]"
            data-testid="reports-route-contribution-empty"
          >
            {t('reports.routeContributionEmpty')}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table
              className="w-full text-left text-xs"
              data-testid="reports-route-contribution-table"
            >
              <thead className="border-b border-[var(--border-subtle)] text-[var(--text-secondary)]">
                <tr>
                  <th className="py-2 pr-3">{t('reports.colServiceRoute')}</th>
                  <th className="py-2 pr-3">{t('reports.colDepartures')}</th>
                  <th className="py-2 pr-3">{t('reports.colPaxOffered')}</th>
                  <th className="py-2 pr-3">{t('reports.colLf')}</th>
                  {showAncillaryLines && (
                    <>
                      <th className="py-2 pr-3">{t('reports.ticketRevenue')}</th>
                      <th className="py-2 pr-3">{t('reports.accounts.ancillary_revenue')}</th>
                    </>
                  )}
                  <th className="py-2 pr-3">{t('reports.colLegRevenue')}</th>
                  <th className="py-2 pr-3">{t('reports.colLegCost')}</th>
                  <th className="py-2">{t('reports.colLegContribution')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]/70 font-mono tabular-nums">
                {sortedRouteContributions.map((item) => {
                  const origIata = airportIataById.get(item.originId) ?? item.originId;
                  const destIata = airportIataById.get(item.destinationId) ?? item.destinationId;
                  const contrib = parseDecimalBigInt(item.legContributionCents);
                  const itemTotalRev = parseDecimalBigInt(item.legRevenueCents);
                  const itemAncRev = parseDecimalBigInt(item.ancillaryRevenueCents ?? '0');
                  const itemTktRev =
                    item.ticketRevenueCents !== undefined
                      ? parseDecimalBigInt(item.ticketRevenueCents)
                      : itemTotalRev >= itemAncRev
                        ? itemTotalRev - itemAncRev
                        : itemTotalRev;
                  return (
                    <tr key={item.serviceId} data-testid={`reports-contrib-row-${item.serviceId}`}>
                      <td className="py-2 pr-3">
                        <div className="font-semibold text-[var(--text-primary)]">
                          <span className="text-[var(--accent)]">{origIata}</span> → {destIata}
                        </div>
                        <div className="text-[10px] text-[var(--text-secondary)]">
                          {item.serviceId}
                        </div>
                      </td>
                      <td className="py-2 pr-3 text-[var(--text-primary)]">{item.departures}</td>
                      <td className="py-2 pr-3 text-[var(--text-secondary)]">
                        {formatIntegerCount(item.boardedPassengers, locale)} /{' '}
                        {formatIntegerCount(item.offeredSeats, locale)}
                      </td>
                      <td className="py-2 pr-3 text-[var(--text-primary)]">
                        {formatBpsPercent(item.loadFactorBps, locale)}
                      </td>
                      {showAncillaryLines && (
                        <>
                          <td
                            data-testid={`reports-contrib-ticket-${item.serviceId}`}
                            className="py-2 pr-3 text-[var(--text-primary)]"
                          >
                            {formatDecimalCentsString(itemTktRev, locale)}
                          </td>
                          <td
                            data-testid={`reports-contrib-ancillary-${item.serviceId}`}
                            className="py-2 pr-3 text-[var(--accent)]"
                          >
                            {formatDecimalCentsString(itemAncRev, locale)}
                          </td>
                        </>
                      )}
                      <td className="py-2 pr-3 text-[var(--text-primary)]">
                        {formatDecimalCentsString(item.legRevenueCents, locale)}
                      </td>
                      <td className="py-2 pr-3 text-[var(--text-secondary)]">
                        {formatDecimalCentsString(item.legOperatingCostCents, locale)}
                      </td>
                      <td
                        className={`py-2 font-semibold ${
                          contrib > 0n
                            ? 'text-[var(--status-positive)]'
                            : contrib < 0n
                              ? 'text-[var(--status-negative)]'
                              : 'text-[var(--text-primary)]'
                        }`}
                      >
                        {formatDecimalCentsString(item.legContributionCents, locale)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </PanelCard>

      {/* 4. Weekly Operating KPIs Table (Preserved with Local/Through/Transfer Mix) */}
      <PanelCard title={t('reports.weeklyTableTitle')}>
        {weekly.length === 0 ? (
          <p className="text-sm text-[var(--text-secondary)]">{t('reports.noWeeklyReports')}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs" data-testid="weekly-kpi-table">
              <thead className="border-b border-[var(--border-subtle)] text-[var(--text-secondary)]">
                <tr>
                  <th className="py-2 pr-3">{t('reports.colWeek')}</th>
                  <th className="py-2 pr-3">{t('reports.colRev')}</th>
                  <th className="py-2 pr-3">{t('reports.colOpCost')}</th>
                  <th className="py-2 pr-3">{t('reports.colNetProfit')}</th>
                  <th className="py-2 pr-3">{t('reports.colLf')}</th>
                  <th className="py-2 pr-3">{t('reports.colRpkAsk')}</th>
                  <th className="py-2 pr-3">{t('reports.colYield')}</th>
                  <th className="py-2 pr-3">{t('reports.colRaskCask')}</th>
                  <th className="py-2 pr-3">{t('reports.colMix')}</th>
                  <th className="py-2">{t('reports.colUtil')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]/70">
                {weekly.map((w, idx) => {
                  const s = weeklySummaries[idx];
                  if (!s) return null;
                  return (
                    <tr key={w.week}>
                      <td className="py-2 pr-3 font-mono text-[var(--text-primary)] tabular-nums">
                        W{w.week + 1}
                      </td>
                      <td className="py-2 pr-3 text-[var(--text-primary)] tabular-nums">
                        <div>
                          {formatDecimalCentsString(
                            s.ticketRevenueCents + s.ancillaryRevenueCents,
                            locale,
                          )}
                        </div>
                        {(showAncillaryLines || s.ancillaryRevenueCents > 0n) && (
                          <div
                            data-testid={`weekly-rev-breakdown-w${String(w.week + 1)}`}
                            className="font-mono text-[10px] text-[var(--text-secondary)]"
                          >
                            {t('reports.weeklyTicketAncillaryInline', {
                              ticket: formatDecimalCentsString(s.ticketRevenueCents, locale),
                              ancillary: formatDecimalCentsString(s.ancillaryRevenueCents, locale),
                            })}
                          </div>
                        )}
                      </td>
                      <td className="py-2 pr-3 text-[var(--text-secondary)] tabular-nums">
                        {formatDecimalCentsString(s.operationalCostCents, locale)}
                      </td>
                      <td className="py-2 pr-3 font-medium text-[var(--text-primary)] tabular-nums">
                        {formatDecimalCentsString(s.netProfitCents, locale)}
                      </td>
                      <td className="py-2 pr-3 text-[var(--text-primary)] tabular-nums">
                        {formatBpsPercent(s.loadFactorBps, locale)}
                      </td>
                      <td className="py-2 pr-3 font-mono text-[var(--text-secondary)] tabular-nums">
                        {formatIntegerCount(s.rpk, locale)} / {formatIntegerCount(s.ask, locale)}
                      </td>
                      <td className="py-2 pr-3 text-[var(--text-primary)] tabular-nums">
                        {formatUnitRateFixed(s.yieldFixed, locale)}
                      </td>
                      <td className="py-2 pr-3 text-[var(--text-primary)] tabular-nums">
                        {formatUnitRateFixed(s.raskFixed, locale)} /{' '}
                        {formatUnitRateFixed(s.caskFixed, locale)}
                      </td>
                      <td
                        className="py-2 pr-3 text-[var(--text-secondary)] tabular-nums"
                        data-testid={`weekly-mix-w${String(w.week + 1)}`}
                      >
                        <div>
                          {formatBpsPercent(w.localPassengerShareBps, locale)} /{' '}
                          {formatBpsPercent(w.throughPassengerShareBps, locale)} /{' '}
                          {formatBpsPercent(w.transferPassengerShareBps, locale)}
                        </div>
                        <div className="font-mono text-[11px] text-[var(--text-muted)]">
                          {formatIntegerCount(w.localPassengers, locale)} /{' '}
                          {formatIntegerCount(w.throughPassengers, locale)} /{' '}
                          {formatIntegerCount(w.transferPassengers, locale)}
                        </div>
                      </td>
                      <td className="py-2 text-[var(--text-primary)] tabular-nums">
                        {formatBpsPercent(s.aircraftUtilizationBps, locale)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </PanelCard>

      {/* 5. Recent Double-Entry Ledger Entries */}
      <PanelCard title={t('reports.ledgerAuditTitle', { count: entries.length })}>
        {entries.length === 0 ? (
          <p className="text-xs text-[var(--text-secondary)]">{t('states.empty')}</p>
        ) : (
          <div className="max-h-72 overflow-auto">
            <table className="w-full text-left text-xs" data-testid="ledger-audit-table">
              <thead className="sticky top-0 bg-[var(--bg-surface)] text-[var(--text-secondary)]">
                <tr className="border-b border-[var(--border-subtle)]">
                  <th className="py-1.5 pr-3">{t('reports.colAccount')}</th>
                  <th className="py-1.5 pr-3">{t('reports.colDescription')}</th>
                  <th className="py-1.5 pr-3">{t('reports.colDebit')}</th>
                  <th className="py-1.5 pr-3">{t('reports.colCredit')}</th>
                  <th className="py-1.5">{t('reports.colReference')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]/60">
                {entries.slice(-40).reverse().map((e) => (
                  <tr key={e.entryId}>
                    <td className="py-1.5 pr-3 font-medium text-[var(--accent)]">
                      {formatLedgerAccountLabel(e.account, t)}
                    </td>
                    <td className="py-1.5 pr-3 text-[var(--text-primary)]">
                      {summarizeSettlement(e.settlementId, t)}
                    </td>
                    <td className="py-1.5 pr-3 text-[var(--text-primary)] tabular-nums">
                      {e.debitCents !== '0' ? formatDecimalCentsString(e.debitCents, locale) : '—'}
                    </td>
                    <td className="py-1.5 pr-3 text-[var(--text-primary)] tabular-nums">
                      {e.creditCents !== '0' ? formatDecimalCentsString(e.creditCents, locale) : '—'}
                    </td>
                    <td className="py-1.5 font-mono text-[11px] text-[var(--text-muted)]">
                      {e.settlementId} · {e.entryId}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </PanelCard>
    </div>
  );
}
