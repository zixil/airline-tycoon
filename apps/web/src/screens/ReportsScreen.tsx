import type { WorldSummaryResponse } from '@airline-tycoon/shared';
import type { EChartsCoreOption } from 'echarts';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useReportsQuery } from '../api/index.js';
import { EChartPanel } from '../components/EChartPanel.js';
import { MetricTile, PanelCard } from '../components/UiPrimitives.js';
import {
  formatBpsPercent,
  formatDecimalCentsString,
  formatIntegerCount,
  formatUnitRateFixed,
  parseDecimalBigInt,
} from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';

export interface ReportsScreenProps {
  readonly world: WorldSummaryResponse;
  readonly locale: SupportedLocale;
}

function getStr(m: Record<string, unknown>, key: string): string | null {
  const v = m[key];
  return typeof v === 'string' ? v : null;
}

function getNum(m: Record<string, unknown>, key: string): number | null {
  const v = m[key];
  return typeof v === 'number' ? v : null;
}

export function ReportsScreen({ world, locale }: ReportsScreenProps) {
  const { t } = useTranslation('common');
  const reportsQuery = useReportsQuery(world.worldId, world.stateVersion);

  const weekly = useMemo(() => reportsQuery.data?.weeklyReports ?? [], [reportsQuery.data?.weeklyReports]);

  const profitChartOption: EChartsCoreOption = useMemo(() => {
    const weeks = weekly.map((w) => `W${String(w.week + 1)}`);
    return {
      tooltip: { trigger: 'axis' },
      legend: { textStyle: { color: '#cbd5e1', fontSize: 11 }, top: 4 },
      grid: { left: 68, right: 16, top: 34, bottom: 28 },
      xAxis: { type: 'category', data: weeks, axisLabel: { color: '#94a3b8', fontSize: 11 } },
      yAxis: {
        type: 'value',
        axisLabel: { color: '#94a3b8', fontSize: 10 },
        splitLine: { lineStyle: { color: '#1e293b' } },
      },
      series: [
        {
          name: t('reports.colRev'),
          type: 'bar',
          itemStyle: { color: '#38bdf8' },
          data: weekly.map((w) => Number(parseDecimalBigInt(getStr(w.metrics, 'ticketRevenueCents'))) / 100),
        },
        {
          name: t('reports.colOpCost'),
          type: 'bar',
          itemStyle: { color: '#f97316' },
          data: weekly.map((w) => Number(parseDecimalBigInt(getStr(w.metrics, 'operationalCostCents'))) / 100),
        },
        {
          name: t('reports.colNetProfit'),
          type: 'line',
          itemStyle: { color: '#34d399' },
          data: weekly.map((w) => Number(parseDecimalBigInt(getStr(w.metrics, 'netProfitCents'))) / 100),
        },
      ],
    };
  }, [t, weekly]);

  const kpiChartOption: EChartsCoreOption = useMemo(() => {
    const weeks = weekly.map((w) => `W${String(w.week + 1)}`);
    return {
      tooltip: { trigger: 'axis' },
      legend: { textStyle: { color: '#cbd5e1', fontSize: 11 }, top: 4 },
      grid: { left: 48, right: 16, top: 34, bottom: 28 },
      xAxis: { type: 'category', data: weeks, axisLabel: { color: '#94a3b8', fontSize: 11 } },
      yAxis: {
        type: 'value',
        min: 0,
        max: 100,
        axisLabel: { color: '#94a3b8', fontSize: 10, formatter: '{value}%' },
        splitLine: { lineStyle: { color: '#1e293b' } },
      },
      series: [
        {
          name: t('reports.colLf'),
          type: 'line',
          smooth: true,
          itemStyle: { color: '#38bdf8' },
          data: weekly.map((w) => {
            const lf = getNum(w.metrics, 'loadFactorBps');
            return lf !== null ? Number((lf / 100).toFixed(1)) : 0;
          }),
        },
        {
          name: t('reports.colUtil'),
          type: 'line',
          smooth: true,
          itemStyle: { color: '#a855f7' },
          data: weekly.map((w) => {
            const util = getNum(w.metrics, 'aircraftUtilizationBps');
            return util !== null ? Number((util / 100).toFixed(1)) : 0;
          }),
        },
      ],
    };
  }, [t, weekly]);

  const passengerMixChartOption: EChartsCoreOption = useMemo(() => {
    const weeks = weekly.map((w) => `W${String(w.week + 1)}`);
    return {
      tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
      legend: { textStyle: { color: '#cbd5e1', fontSize: 11 }, top: 4 },
      grid: { left: 56, right: 16, top: 34, bottom: 28 },
      xAxis: { type: 'category', data: weeks, axisLabel: { color: '#94a3b8', fontSize: 11 } },
      yAxis: {
        type: 'value',
        axisLabel: { color: '#94a3b8', fontSize: 10 },
        splitLine: { lineStyle: { color: '#1e293b' } },
      },
      series: [
        {
          name: t('reports.mixLocal'),
          type: 'bar',
          stack: 'paxMix',
          itemStyle: { color: '#38bdf8' },
          data: weekly.map((w) => Number(parseDecimalBigInt(w.localPassengers))),
        },
        {
          name: t('reports.mixThrough'),
          type: 'bar',
          stack: 'paxMix',
          itemStyle: { color: '#a855f7' },
          data: weekly.map((w) => Number(parseDecimalBigInt(w.throughPassengers))),
        },
        {
          name: t('reports.mixTransfer'),
          type: 'bar',
          stack: 'paxMix',
          itemStyle: { color: '#f59e0b' },
          data: weekly.map((w) => Number(parseDecimalBigInt(w.transferPassengers))),
        },
      ],
    };
  }, [t, weekly]);

  if (reportsQuery.isLoading) {
    return <p className="text-sm text-slate-400">{t('states.loading')}</p>;
  }

  const ledger = reportsQuery.data?.currentLedger;
  const entries = reportsQuery.data?.ledgerEntries ?? [];

  return (
    <div className="space-y-4" data-testid="reports-screen">
      {ledger && (
        <div className="grid gap-4 lg:grid-cols-2">
          <PanelCard title={t('reports.incomeTitle')} testId="income-statement-card">
            <div className="grid gap-2 sm:grid-cols-2">
              <MetricTile
                label={t('reports.ticketRevenue')}
                value={formatDecimalCentsString(ledger.ticket_revenue, locale)}
                testId="ledger-ticket-revenue"
              />
              <MetricTile
                label={t('reports.operatingExpenses')}
                value={formatDecimalCentsString(ledger.operating_expenses, locale)}
                testId="ledger-operating-expenses"
              />
              <MetricTile
                label={t('reports.depreciationExpense')}
                value={formatDecimalCentsString(ledger.depreciation_expense, locale)}
              />
              <MetricTile
                label={t('reports.interestExpense')}
                value={formatDecimalCentsString(ledger.interest_expense, locale)}
              />
            </div>
          </PanelCard>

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
        </div>
      )}

      <PanelCard title={t('reports.weeklyTableTitle')}>
        {weekly.length === 0 ? (
          <p className="text-sm text-slate-400" data-testid="reports-empty">
            {t('reports.noWeeklyReports')}
          </p>
        ) : (
          <>
            <div className="mb-4 grid gap-4 lg:grid-cols-3">
              <div>
                <h3 className="mb-1 text-xs font-semibold text-slate-300">{t('reports.profitChartTitle')}</h3>
                <EChartPanel
                  option={profitChartOption}
                  heightPx={230}
                  ariaLabel={t('reports.profitChartTitle')}
                  testId="reports-profit-chart"
                />
              </div>
              <div>
                <h3 className="mb-1 text-xs font-semibold text-slate-300">{t('reports.kpiChartTitle')}</h3>
                <EChartPanel
                  option={kpiChartOption}
                  heightPx={230}
                  ariaLabel={t('reports.kpiChartTitle')}
                  testId="reports-kpi-chart"
                />
              </div>
              <div>
                <h3 className="mb-1 text-xs font-semibold text-slate-300">
                  {t('reports.passengerMixChartTitle')}
                </h3>
                <EChartPanel
                  option={passengerMixChartOption}
                  heightPx={230}
                  ariaLabel={t('reports.passengerMixChartTitle')}
                  testId="reports-passenger-mix-chart"
                />
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs" data-testid="weekly-kpi-table">
                <thead className="border-b border-slate-800 text-slate-400">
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
                <tbody className="divide-y divide-slate-800/70">
                  {weekly.map((w) => {
                    const m = w.metrics;
                    return (
                      <tr key={w.week}>
                        <td className="py-2 pr-3 font-mono text-slate-200">W{w.week + 1}</td>
                        <td className="py-2 pr-3 text-slate-100">
                          {formatDecimalCentsString(getStr(m, 'ticketRevenueCents'), locale)}
                        </td>
                        <td className="py-2 pr-3 text-slate-200">
                          {formatDecimalCentsString(getStr(m, 'operationalCostCents'), locale)}
                        </td>
                        <td className="py-2 pr-3 font-medium text-slate-100">
                          {formatDecimalCentsString(getStr(m, 'netProfitCents'), locale)}
                        </td>
                        <td className="py-2 pr-3 text-slate-200">
                          {formatBpsPercent(getNum(m, 'loadFactorBps'), locale)}
                        </td>
                        <td className="py-2 pr-3 font-mono text-slate-300">
                          {formatIntegerCount(getStr(m, 'rpk'), locale)} /{' '}
                          {formatIntegerCount(getStr(m, 'ask'), locale)}
                        </td>
                        <td className="py-2 pr-3 text-slate-200">
                          {formatUnitRateFixed(getStr(m, 'yield'), locale)}
                        </td>
                        <td className="py-2 pr-3 text-slate-200">
                          {formatUnitRateFixed(getStr(m, 'rask'), locale)} /{' '}
                          {formatUnitRateFixed(getStr(m, 'cask'), locale)}
                        </td>
                        <td className="py-2 pr-3 text-slate-300" data-testid={`weekly-mix-w${String(w.week + 1)}`}>
                          <div>
                            {formatBpsPercent(w.localPassengerShareBps, locale)} /{' '}
                            {formatBpsPercent(w.throughPassengerShareBps, locale)} /{' '}
                            {formatBpsPercent(w.transferPassengerShareBps, locale)}
                          </div>
                          <div className="font-mono text-[11px] text-slate-400">
                            {formatIntegerCount(w.localPassengers, locale)} /{' '}
                            {formatIntegerCount(w.throughPassengers, locale)} /{' '}
                            {formatIntegerCount(w.transferPassengers, locale)}
                          </div>
                        </td>
                        <td className="py-2 text-slate-200">
                          {formatBpsPercent(getNum(m, 'aircraftUtilizationBps'), locale)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
      </PanelCard>

      <PanelCard title={t('reports.ledgerAuditTitle', { count: entries.length })}>
        {entries.length === 0 ? (
          <p className="text-xs text-slate-400">{t('states.empty')}</p>
        ) : (
          <div className="max-h-72 overflow-auto">
            <table className="w-full text-left text-xs">
              <thead className="sticky top-0 bg-slate-900 text-slate-400">
                <tr className="border-b border-slate-800">
                  <th className="py-1.5 pr-3">{t('reports.colEntryId')}</th>
                  <th className="py-1.5 pr-3">{t('reports.colAccount')}</th>
                  <th className="py-1.5 pr-3">{t('reports.colDebit')}</th>
                  <th className="py-1.5 pr-3">{t('reports.colCredit')}</th>
                  <th className="py-1.5">{t('reports.colSettlement')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {entries.slice(-40).reverse().map((e) => (
                  <tr key={e.entryId}>
                    <td className="py-1.5 pr-3 font-mono text-slate-300">{e.entryId}</td>
                    <td className="py-1.5 pr-3 font-mono text-sky-300">{e.account}</td>
                    <td className="py-1.5 pr-3 text-slate-200">
                      {e.debitCents !== '0' ? formatDecimalCentsString(e.debitCents, locale) : '—'}
                    </td>
                    <td className="py-1.5 pr-3 text-slate-200">
                      {e.creditCents !== '0' ? formatDecimalCentsString(e.creditCents, locale) : '—'}
                    </td>
                    <td className="py-1.5 font-mono text-slate-400">{e.settlementId}</td>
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
