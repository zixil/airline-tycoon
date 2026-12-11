import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ApiClientError,
  queryKeys,
  useAdvanceWorldMutation,
  useAirportsQuery,
  useJobPollingQuery,
  useReportsQuery,
} from '../api/index.js';
import { MetricTile, PanelCard, StatusBadge } from '../components/UiPrimitives.js';
import {
  formatBpsPercent,
  formatDecimalCentsString,
  formatUnitRateFixed,
} from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import { useAppStore } from '../state/useAppStore.js';
import type { WorldSummaryResponse } from '@airline-tycoon/shared';

export interface OverviewScreenProps {
  readonly world: WorldSummaryResponse;
  readonly locale: SupportedLocale;
}

export function OverviewScreen({ world, locale }: OverviewScreenProps) {
  const { t } = useTranslation('common');
  const qc = useQueryClient();
  const activeJobId = useAppStore((s) => s.activeJobId);
  const setActiveJobId = useAppStore((s) => s.setActiveJobId);
  const setActiveScreen = useAppStore((s) => s.setActiveScreen);
  const setSelectedAirportId = useAppStore((s) => s.setSelectedAirportId);
  const setLastError = useAppStore((s) => s.setLastError);
  const [completedVersion, setCompletedVersion] = useState<number | null>(null);

  const reportsQuery = useReportsQuery(world.worldId, world.stateVersion);
  const airportsQuery = useAirportsQuery(world.worldId, world.stateVersion);
  const advanceMutation = useAdvanceWorldMutation(world.worldId);
  const jobQuery = useJobPollingQuery(world.worldId, activeJobId);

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

  useEffect(() => {
    const job = jobQuery.data;
    if (!job || !activeJobId) return;
    if (job.status === 'SUCCEEDED') {
      const nextVer = job.committedVersion ?? world.stateVersion + 1;
      setActiveJobId(null);
      void qc.invalidateQueries({ queryKey: ['world', world.worldId] }).then(() => {
        setCompletedVersion(nextVer);
      });
      void qc.invalidateQueries({ queryKey: queryKeys.worlds });
      void qc.invalidateQueries({ queryKey: queryKeys.allSaves });
      void qc.invalidateQueries({ queryKey: queryKeys.worldSaves(world.worldId) });
    } else if (job.status === 'FAILED') {
      setActiveJobId(null);
      const rawMsg =
        typeof job.error === 'object' && job.error !== null && 'message' in job.error
          ? (job.error as { message?: unknown }).message
          : undefined;
      setLastError({
        code: 'INTERNAL_ERROR',
        message: typeof rawMsg === 'string' && rawMsg.length > 0 ? rawMsg : 'Advance job failed',
      });
      void qc.invalidateQueries({ queryKey: ['world', world.worldId] });
    }
  }, [jobQuery.data, activeJobId, qc, setActiveJobId, setLastError, world.stateVersion, world.worldId]);

  const advanceNotice =
    completedVersion !== null ? t('overview.advanceSucceeded', { version: completedVersion }) : null;

  const isAdvancing =
    world.status === 'RUNNING' ||
    advanceMutation.isPending ||
    activeJobId !== null ||
    jobQuery.data?.status === 'PENDING' ||
    jobQuery.data?.status === 'RUNNING';

  const handleAdvanceWeek = async () => {
    if (isAdvancing || world.pausedForBankruptcy) return;
    setLastError(null);
    setCompletedVersion(null);
    const idempotencyKey = `adv-${world.worldId}-v${String(world.stateVersion)}`;
    try {
      const res = await advanceMutation.mutateAsync({
        expectedVersion: world.stateVersion,
        idempotencyKey,
      });
      setActiveJobId(res.jobId);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setLastError(err.toEnvelopeError());
      } else {
        setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
      }
    }
  };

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
            <button
              type="button"
              data-testid="advance-week-btn"
              disabled={isAdvancing || world.pausedForBankruptcy}
              onClick={() => {
                void handleAdvanceWeek();
              }}
              className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isAdvancing
                ? t('overview.advancingJob', { stage: jobQuery.data?.stage ?? 'RUNNING' })
                : t('overview.advanceWeekAction')}
            </button>
          </div>
        }
      >
        {advanceNotice && (
          <p className="mb-3 rounded-lg border border-emerald-700/60 bg-emerald-950/50 px-3 py-2 text-xs text-emerald-200" data-testid="advance-success-notice">
            {advanceNotice}
          </p>
        )}

        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <MetricTile
            label={t('overview.kpiCash')}
            value={formatDecimalCentsString(world.player.cashCents, locale)}
            subtext={t('finance.currencyNotice')}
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

        <div className="mt-4 flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => {
              setActiveScreen('fleet');
            }}
            className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-100 hover:bg-slate-700"
          >
            {t('overview.quickFleet')}
          </button>
          <button
            type="button"
            onClick={() => {
              setActiveScreen('routes');
            }}
            className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-100 hover:bg-slate-700"
          >
            {t('overview.quickRoutes')}
          </button>
          <button
            type="button"
            onClick={() => {
              setActiveScreen('reports');
            }}
            className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-100 hover:bg-slate-700"
          >
            {t('overview.quickReports')}
          </button>
          <button
            type="button"
            onClick={() => {
              setActiveScreen('airports');
            }}
            className="rounded-lg border border-sky-700/70 bg-sky-950/60 px-3 py-1.5 text-xs font-medium text-sky-200 hover:bg-sky-900/70"
          >
            {t('overview.quickAirports')}
          </button>
        </div>
      </PanelCard>

      <PanelCard
        title={t('overview.operatingBasesTitle', { count: ownedBaseIds.length })}
        testId="overview-operating-bases"
      >
        <p className="mb-2.5 text-xs text-slate-400">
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
                className="inline-flex items-center gap-1.5 rounded-full border border-emerald-700/70 bg-emerald-950/60 px-3 py-1 text-xs font-medium text-emerald-200 hover:bg-emerald-900/60"
              >
                <span className="font-mono font-semibold">{iata}</span>
                {ap && <span className="text-emerald-300/80">{ap.name}</span>}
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
            <p className="text-sm text-slate-400">{t('overview.noAlerts')}</p>
          ) : (
            <ul className="space-y-2 text-sm text-amber-200">
              {alerts.map((msg) => (
                <li
                  key={msg}
                  className="rounded-lg border border-amber-700/60 bg-amber-950/40 px-3 py-2"
                >
                  ▲ {msg}
                </li>
              ))}
            </ul>
          )}
        </PanelCard>

        <PanelCard title={t('overview.recentBatchesTitle')}>
          {world.recentBatches.length === 0 ? (
            <p className="text-sm text-slate-400">{t('overview.noBatches')}</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-800 text-slate-400">
                  <tr>
                    <th className="py-2 pr-3">{t('overview.batchIdCol')}</th>
                    <th className="py-2 pr-3">{t('overview.batchExpectedCol')}</th>
                    <th className="py-2 pr-3">{t('overview.batchStatusCol')}</th>
                    <th className="py-2">{t('overview.batchAppliedCol')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {world.recentBatches.map((b) => (
                    <tr key={b.batchId}>
                      <td className="py-2 pr-3 font-mono text-slate-200">{b.batchId}</td>
                      <td className="py-2 pr-3 text-slate-300">v{b.expectedVersion}</td>
                      <td className="py-2 pr-3">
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
                      </td>
                      <td className="py-2 text-slate-300">
                        {b.appliedVersion !== null ? `v${String(b.appliedVersion)}` : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </PanelCard>
      </div>
    </div>
  );
}
