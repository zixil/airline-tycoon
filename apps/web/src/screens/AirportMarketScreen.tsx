import {
  asAirportId,
  asBatchId,
  asCommandId,
  asSimMinute,
  asUtcOffsetMinutes,
  resolveWorldClockMode,
  type AirportId,
  type PendingBaseChangeView,
  type PublicRivalSummary,
  type RouteServiceView,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ApiClientError,
  useAirportSummaryQuery,
  useAirportsQuery,
  useFleetQuery,
  usePlanProjectionQuery,
  useRoutesQuery,
  useSubmitCommandBatchMutation,
} from '../api/index.js';
import { AirportPicker } from '../components/AirportPicker.js';
import { AirfieldElevationIcon } from '../components/AirfieldElevationIcon.js';
import { isAirportOperationalForBase, resolveLocalizedCountryName } from '../components/airportSearch.js';
import { MetricTile, PanelCard, StatusBadge } from '../components/UiPrimitives.js';
import {
  formatAirportLocalTime,
  formatDecimalCentsString,
  formatDistanceKm,
  formatFixedUtcOffset,
  formatIntegerCount,
  parseDecimalBigInt,
} from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import { useAppStore, type AirportMarketSortKey } from '../state/useAppStore.js';
import { useRealtimeStore } from '../state/useRealtimeStore.js';
import { resolveLiveExpectedVersion } from './realtimeTailHelpers.js';
import { estimateDistanceMeters } from './scheduleHelpers.js';

export interface AirportMarketScreenProps {
  readonly world: WorldSummaryResponse;
  readonly locale: SupportedLocale;
}

type AirportItem = NonNullable<ReturnType<typeof useAirportsQuery>['data']>['airports'][number];

interface AirportRowLabels {
  readonly yourBase: string;
  readonly rivalBase: string;
  readonly rivalBasesCount: (count: number) => string;
  readonly queuedOpen: string;
  readonly queuedClose: string;
  readonly distanceBaseSelf: string;
}

interface AirportMarketRowProps {
  readonly airport: AirportItem;
  readonly locale: SupportedLocale;
  readonly isSelected: boolean;
  readonly isOwnBase: boolean;
  readonly rivalBaseCount: number;
  readonly pendingBaseKind: PendingBaseChangeView['kind'] | null;
  readonly distanceMeters: number | null;
  readonly activeCarrierCount: number;
  readonly labels: AirportRowLabels;
  readonly onSelect: (airportId: AirportItem['id']) => void;
}

interface AirportDetailPanelProps {
  readonly world: WorldSummaryResponse;
  readonly locale: SupportedLocale;
  readonly activeAirport: AirportItem;
  readonly referenceBaseId: AirportId;
  readonly distanceFromRefBaseMeters: number | null;
  readonly activeIsPlayerBase: boolean;
  readonly activeIsLastBase: boolean;
  readonly activeRivalBases: readonly PublicRivalSummary[];
  readonly activePendingChange: PendingBaseChangeView | null;
  readonly competingServices: readonly RouteServiceView[];
  readonly activeCarrierCount: number;
}

const ROW_HEIGHT_PX = 48;
const VIEWPORT_HEIGHT_PX = 540;
const VISIBLE_ROW_COUNT = Math.ceil(VIEWPORT_HEIGHT_PX / ROW_HEIGHT_PX);
const OVERSCAN_ROWS = 8;
const VIRTUALIZE_THRESHOLD = 150;

let baseCmdSeq = 1;
function createBaseSuffix(version: number): string {
  const n = baseCmdSeq;
  baseCmdSeq += 1;
  return `${String(version)}-${String(n)}`;
}

function getAirlineBaseIds<T extends string>(
  operatingBaseIds: readonly T[],
  homeAirportId: T,
): readonly T[] {
  return operatingBaseIds.length > 0 ? operatingBaseIds : [homeAirportId];
}

const AirportMarketRow = memo(function AirportMarketRow({
  airport: ap,
  locale,
  isSelected,
  isOwnBase,
  rivalBaseCount,
  pendingBaseKind,
  distanceMeters,
  activeCarrierCount,
  labels,
  onSelect,
}: AirportMarketRowProps) {
  return (
    <tr
      data-testid={`airport-row-${ap.iataCode}`}
      onClick={() => {
        onSelect(ap.id);
      }}
      className={`h-12 cursor-pointer transition hover:bg-[var(--bg-surface-hover)] ${
        isSelected ? 'bg-[var(--accent-soft)]' : ''
      }`}
    >
      <td className="truncate whitespace-nowrap py-1 pr-2 font-mono font-semibold text-[var(--accent)]">
        {ap.iataCode}
      </td>
      <td className="overflow-hidden py-1 pr-2 text-[var(--text-primary)]">
        <div className="truncate" title={ap.name}>
          {ap.name}
        </div>
        <div className="truncate text-[11px] text-[var(--text-secondary)]" title={ap.city}>
          {ap.city} · {resolveLocalizedCountryName(ap.country, locale)}
        </div>
      </td>
      <td className="overflow-hidden py-1 pr-2">
        <div className="flex items-center gap-1 overflow-hidden whitespace-nowrap">
          {isOwnBase && <StatusBadge tone="success" label={labels.yourBase} />}
          {rivalBaseCount > 0 && (
            <StatusBadge
              tone="warning"
              label={
                rivalBaseCount === 1
                  ? labels.rivalBase
                  : labels.rivalBasesCount(rivalBaseCount)
              }
            />
          )}
          {pendingBaseKind && (
            <StatusBadge
              tone="info"
              label={
                pendingBaseKind === 'EstablishBase' ? labels.queuedOpen : labels.queuedClose
              }
            />
          )}
          {!isOwnBase && rivalBaseCount === 0 && !pendingBaseKind && (
            <span className="text-[var(--text-muted)]">—</span>
          )}
        </div>
      </td>
      <td className="truncate whitespace-nowrap py-1 pr-2 font-mono text-[var(--text-primary)] tabular-nums">
        {distanceMeters === null
          ? '—'
          : distanceMeters === 0
            ? labels.distanceBaseSelf
            : formatDistanceKm(distanceMeters, locale)}
      </td>
      <td className="truncate whitespace-nowrap py-1 pr-2 text-[var(--text-primary)] tabular-nums">
        {formatIntegerCount(ap.populationCatchment, locale)}
      </td>
      <td className="truncate whitespace-nowrap py-1 pr-2 font-mono text-[var(--text-primary)] tabular-nums">
        {activeCarrierCount}
      </td>
      <td className="truncate whitespace-nowrap py-1 pr-2 text-[var(--text-primary)] tabular-nums">
        {ap.runwayCount} / {formatIntegerCount(ap.longestRunwayMeters, locale)} m
      </td>
      <td className="truncate whitespace-nowrap py-1 pr-2 text-[var(--text-primary)] tabular-nums">
        {ap.movementsPerHour} / {ap.movementsPer15Minutes}
      </td>
      <td className="truncate whitespace-nowrap py-1 font-mono text-[var(--text-secondary)] tabular-nums">
        UTC{formatFixedUtcOffset(asUtcOffsetMinutes(ap.utcOffsetMinutes))}
      </td>
    </tr>
  );
});

const AirportDetailPanel = memo(({
  world,
  locale,
  activeAirport,
  referenceBaseId,
  distanceFromRefBaseMeters,
  activeIsPlayerBase,
  activeIsLastBase,
  activeRivalBases,
  activePendingChange,
  competingServices,
  activeCarrierCount,
}: AirportDetailPanelProps) => {
  const { t } = useTranslation('common');
  const [notice, setNotice] = useState<{ readonly airportId: string; readonly text: string; } | null>(null);
  const [curvesView, setCurvesView] = useState<'chart' | 'table'>('chart');
  const [prevAirportId, setPrevAirportId] = useState(activeAirport.id);
  const setLastError = useAppStore((s) => s.setLastError);
  const openFlightLineEditor = useAppStore((s) => s.openFlightLineEditor);
  const openTailSchedule = useAppStore((s) => s.openTailSchedule);
  const isRealtime = resolveWorldClockMode(world.settings) === 'realtime';
  const liveCashCents = useRealtimeStore((s) =>
    isRealtime && s.worldId === world.worldId && s.playerHud ? s.playerHud.cashCents : null,
  );

  if (prevAirportId !== activeAirport.id) {
    setPrevAirportId(activeAirport.id);
    setNotice(null);
  }

  const fleetQuery = useFleetQuery(world.worldId, world.stateVersion);
  const summaryQuery = useAirportSummaryQuery(
    world.worldId,
    world.stateVersion,
    world.planQueueRevision ?? 0,
    activeAirport.id,
    true,
  );
  const submitMutation = useSubmitCommandBatchMutation(world.worldId);

  const stationedAircraftByBase = useMemo(() => {
    const map = new Map<string, number>();
    for (const ac of fleetQuery.data?.fleet ?? []) {
      if (ac.lifecycle === 'sold') continue;
      map.set(ac.maintenanceBaseId, (map.get(ac.maintenanceBaseId) ?? 0) + 1);
    }
    return map;
  }, [fleetQuery.data?.fleet]);

  const activeStationedCount = stationedAircraftByBase.get(activeAirport.id) ?? 0

  const establishmentCostCents = parseDecimalBigInt(world.settings.baseEstablishmentCostCents);
  const playerCashCents = parseDecimalBigInt(liveCashCents ?? world.player.cashCents);
  const activeZeroCapacity = activeAirport.runwayCount <= 0 ||
      activeAirport.movementsPerHour <= 0 ||
      activeAirport.movementsPer15Minutes <= 0;
  const activeInsufficientCash = playerCashCents < establishmentCostCents;

  const establishDisabledReason = activePendingChange !== null
    ? t('airports.baseDisabledPending')
    : activeZeroCapacity
      ? t('airports.establishDisabledZeroCap')
      : activeInsufficientCash
        ? t('airports.establishDisabledCash', {
            required: formatDecimalCentsString(
              world.settings.baseEstablishmentCostCents,
              locale,
            ),
          })
        : null;

  const closeDisabledReason = activePendingChange !== null
    ? t('airports.baseDisabledPending')
    : activeIsLastBase
      ? t('airports.closeDisabledLastBase')
      : activeStationedCount > 0
        ? t('airports.closeDisabledHasAircraft', { count: activeStationedCount })
        : null;

  const handleSubmitBaseCommand = async (kind: 'EstablishBase' | 'CloseBase') => {
    setLastError(null);
    setNotice(null);
    const expectedVersion = isRealtime
      ? resolveLiveExpectedVersion(world.worldId, world.stateVersion)
      : world.stateVersion;
    const suffix = createBaseSuffix(expectedVersion);
    const prefix = kind === 'EstablishBase' ? 'establish-base' : 'close-base';
    try {
      const receipt = await submitMutation.mutateAsync({
        id: asBatchId(`batch-${prefix}-${suffix}`),
        commands: [
          {
            id: asCommandId(`cmd-${prefix}-${suffix}`),
            worldId: world.worldId,
            airlineId: world.playerAirlineId,
            expectedVersion,
            command: {
              kind,
              airportId: activeAirport.id,
            },
          },
        ],
      });
      setNotice({
        airportId: activeAirport.id,
        text: isRealtime
          ? kind === 'EstablishBase'
            ? t('realtime.airports.baseOpenedImmediateNotice', { iata: activeAirport.iataCode })
            : t('realtime.airports.baseClosedImmediateNotice', { iata: activeAirport.iataCode })
          : t('airports.baseActionQueuedNotice', {
              batchId: receipt.batchId,
              status: t(`batchStatus.${receipt.status}`),
            }),
      });
    } catch (err) {
      if (err instanceof ApiClientError) {
        setLastError(err.toEnvelopeError());
      } else {
        setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
      }
    }
  };

  const visibleNotice = notice?.airportId === activeAirport.id ? notice.text : null;
  const utcOffsetText = `UTC${formatFixedUtcOffset(asUtcOffsetMinutes(activeAirport.utcOffsetMinutes))}`;
  const summary = summaryQuery.data ?? null;
  const maxSlotHourVal = summary
    ? Math.max(
        1,
        summary.slotCurve.movementsPerHour,
        ...summary.slotCurve.hourly.map((h) => h.peak60MinMovements),
      )
    : 1;
  const maxDemandHourVal = summary
    ? Math.max(1, ...summary.outboundDemandCurve.hourly.map((h) => Number(h.totalDemand) || 0))
    : 1;

  const planOriginId = activeIsPlayerBase ? activeAirport.id : referenceBaseId;
  const planDestId = activeIsPlayerBase ? null : activeAirport.id;

  const handlePlanRoute = () => {
    openFlightLineEditor({
      initialBaseId: planOriginId,
      ...(planDestId && planDestId !== planOriginId ? { initialDestinationId: planDestId } : {}),
      initialStep: 1,
    });
  };

  const handleOpenInSchedule = () => {
    openTailSchedule();
  };

  return (
    <div className="space-y-3" data-testid="airport-detail-panel">
      <div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-lg font-bold text-[var(--accent)]">
              {activeAirport.iataCode}
            </span>
            <span className="text-base font-semibold text-[var(--text-primary)]">
              {activeAirport.name}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              data-testid="airport-plan-route-btn"
              disabled={activeZeroCapacity}
              onClick={handlePlanRoute}
              className="at-accent-btn rounded-[4px] px-2.5 py-1 text-xs font-semibold disabled:opacity-45"
            >
              {t('airports.planRouteAction')}
            </button>
            <button
              type="button"
              data-testid="airport-open-schedule-btn"
              disabled={activeZeroCapacity}
              onClick={handleOpenInSchedule}
              className="at-accent-outline rounded-[4px] border px-2 py-1 text-xs font-medium disabled:opacity-45"
            >
              {t('airports.openInScheduleAction')}
            </button>
          </div>
        </div>
        <p className="mt-1 text-xs text-[var(--text-secondary)]">
          {activeAirport.city}, {resolveLocalizedCountryName(activeAirport.country, locale)} (
          {activeAirport.region})
          {distanceFromRefBaseMeters !== null && distanceFromRefBaseMeters > 0
            ? ` · ${formatDistanceKm(distanceFromRefBaseMeters, locale)}`
            : ''}
        </p>
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <StatusBadge
            tone="info"
            label={`${t('time.utcOffsetLabel', {
              offset: formatFixedUtcOffset(
                asUtcOffsetMinutes(activeAirport.utcOffsetMinutes),
              ),
            })} · ${t('time.fixedStandardTimeBadge')}`}
          />
          <span
            data-testid="airport-plateau-badge"
            className="inline-flex items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[11px] font-medium text-[var(--text-primary)] tabular-nums"
          >
            <AirfieldElevationIcon
              airport={activeAirport}
              locale={locale}
              size={14}
              testId="airport-market-elevation-icon"
            />
            <span>
              {t('airports.airfieldElevationRunwayCompact', {
                elevation: formatIntegerCount(activeAirport.elevationMeters, locale),
                runway: formatIntegerCount(activeAirport.longestRunwayMeters, locale),
              })}
            </span>
          </span>
          {activeIsPlayerBase && (
            <span data-testid="airport-your-base-badge">
              <StatusBadge tone="success" label={t('airports.yourBaseBadge')} />
            </span>
          )}
          {activeIsPlayerBase && activeRivalBases.length > 0 && (
            <span data-testid="airport-shared-hub-badge">
              <StatusBadge tone="info" label={t('airports.sharedHubBadge')} />
            </span>
          )}
        </div>
      </div>

      <div
        className="space-y-2.5 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3 text-xs"
        data-testid="airport-bases-panel"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold text-[var(--text-primary)]">{t('airports.basesSectionTitle')}</h3>
          {activePendingChange && (
            <span data-testid="airport-pending-base-badge">
              <StatusBadge
                tone="info"
                label={
                  activePendingChange.kind === 'EstablishBase'
                    ? t('airports.queuedOpenBadge')
                    : t('airports.queuedCloseBadge')
                }
              />
            </span>
          )}
        </div>

        <p className="text-[11px] text-[var(--text-secondary)]">{t('airports.basesSharedHint')}</p>

        <div className="text-[var(--text-primary)]">
          {activeIsPlayerBase
            ? t('airports.yourBaseStatusActive')
            : t('airports.yourBaseStatusNone')}
        </div>

        <div data-testid="airport-rival-bases">
          <div className="mb-1 text-[11px] font-medium text-[var(--text-secondary)]">
            {t('airports.rivalBasesLabel')}
          </div>
          {activeRivalBases.length === 0 ? (
            <p className="text-[11px] text-[var(--text-muted)]">{t('airports.noRivalBases')}</p>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {activeRivalBases.map((rival) => (
                <StatusBadge
                  key={rival.id}
                  tone="warning"
                  label={`${rival.name} · ${t('airports.rivalBaseBadge')}`}
                />
              ))}
            </div>
          )}
        </div>

        <div className="grid grid-cols-2 gap-2 border-t border-[var(--border-subtle)] pt-2">
          <div>
            <div className="text-[11px] text-[var(--text-secondary)]">
              {t('airports.establishFeeLabel')}
            </div>
            <div
              className="font-mono font-semibold text-[var(--text-primary)] tabular-nums"
              data-testid="airport-establish-fee"
            >
              {formatDecimalCentsString(
                world.settings.baseEstablishmentCostCents,
                locale,
              )}
            </div>
          </div>
          <div>
            <div className="text-[11px] text-[var(--text-secondary)]">
              {t('airports.extraOverheadLabel')}
            </div>
            <div
              className="font-mono font-semibold text-[var(--text-primary)] tabular-nums"
              data-testid="airport-extra-overhead"
            >
              {t('airports.extraOverheadValue', {
                amount: formatDecimalCentsString(
                  world.settings.extraBaseWeeklyOverheadCents,
                  locale,
                ),
              })}
            </div>
          </div>
        </div>

        {visibleNotice && (
          <div
            data-testid="airport-base-notice"
            className="rounded-[4px] border border-[var(--status-positive)]/50 bg-[var(--status-positive)]/12 px-2.5 py-1.5 text-[#A7DFBF]"
          >
            {visibleNotice}
          </div>
        )}

        {!activeIsPlayerBase ? (
          <div className="space-y-1.5">
            <button
              type="button"
              data-testid="airport-establish-base-btn"
              disabled={submitMutation.isPending || establishDisabledReason !== null}
              onClick={() => {
                void handleSubmitBaseCommand('EstablishBase');
              }}
              className="at-accent-btn w-full rounded-[4px] px-3 py-1.5 text-xs font-semibold disabled:cursor-not-allowed disabled:opacity-50"
            >
              {submitMutation.isPending
                ? t('airports.establishingBase')
                : t('airports.establishBaseAction')}
            </button>
            {establishDisabledReason && (
              <p
                className="text-[11px] text-[#EDD49F]"
                data-testid="airport-establish-base-reason"
              >
                {establishDisabledReason}
              </p>
            )}
          </div>
        ) : (
          <div className="space-y-1.5">
            <button
              type="button"
              data-testid="airport-close-base-btn"
              disabled={submitMutation.isPending || closeDisabledReason !== null}
              onClick={() => {
                void handleSubmitBaseCommand('CloseBase');
              }}
              className="w-full rounded-[4px] border border-[var(--status-negative)]/60 bg-[var(--status-negative)]/14 px-3 py-1.5 text-xs font-semibold text-[#F4B6B6] hover:bg-[var(--status-negative)]/22 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {submitMutation.isPending
                ? t('airports.closingBase')
                : t('airports.closeBaseAction')}
            </button>
            {closeDisabledReason && (
              <p
                className="text-[11px] text-[#EDD49F]"
                data-testid="airport-close-base-reason"
              >
                {closeDisabledReason}
              </p>
            )}
          </div>
        )}
      </div>

      <div className="grid grid-cols-2 gap-2">
        <MetricTile
          label={t('airports.population')}
          value={formatIntegerCount(activeAirport.populationCatchment, locale)}
        />
        <MetricTile
          label={t('airports.slotCapacity')}
          value={`${String(activeAirport.movementsPerHour)} / ${String(activeAirport.movementsPer15Minutes)}`}
          subtext={t('airports.slotCapacityNote')}
        />
        <MetricTile
          label={t('airports.colCompetition')}
          value={t('airports.competitionCarriersValue', { count: activeCarrierCount })}
        />
        <MetricTile
          label={t('airports.incomeIndex')}
          value={(activeAirport.incomeIndexBps / 100).toFixed(0)}
        />
        <MetricTile
          label={t('airports.tourismIndex')}
          value={(activeAirport.tourismIndexBps / 100).toFixed(0)}
        />
        <MetricTile
          label={t('airports.runways')}
          value={`${String(activeAirport.runwayCount)} (${formatIntegerCount(activeAirport.longestRunwayMeters, locale)} m)`}
        />
        <MetricTile
          label={t('airports.elevation')}
          testId="airport-elevation-tile"
          value={`${formatIntegerCount(activeAirport.elevationMeters, locale)} m`}
        />
        <MetricTile
          label={t('airports.fees')}
          value={`${formatDecimalCentsString(activeAirport.departureFeeCents, locale)} / ${formatDecimalCentsString(activeAirport.arrivalFeeCents, locale)}`}
        />
      </div>

      <div
        data-testid="airport-market-curves"
        className="space-y-2 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3 text-xs"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold text-[var(--text-primary)]">
            {t('airports.curvesSectionTitle', { offset: utcOffsetText })}
          </h3>
          <div className="inline-flex overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px]">
            <button
              type="button"
              data-testid="airport-curves-view-chart"
              aria-pressed={curvesView === 'chart'}
              onClick={() => {
                setCurvesView('chart');
              }}
              className={`px-2 py-0.5 font-medium ${
                curvesView === 'chart'
                  ? 'at-accent-btn font-semibold'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              {t('airports.viewChartAction')}
            </button>
            <button
              type="button"
              data-testid="airport-curves-view-table"
              aria-pressed={curvesView === 'table'}
              onClick={() => {
                setCurvesView('table');
              }}
              className={`border-l border-[var(--border-subtle)] px-2 py-0.5 font-medium ${
                curvesView === 'table'
                  ? 'at-accent-btn font-semibold'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              {t('airports.viewTableAction')}
            </button>
          </div>
        </div>

        {summary ? (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-secondary)] tabular-nums">
              <span>
                {t('airportModal.weeklyOutboundDemand', {
                  demand: formatIntegerCount(summary.outboundDemandCurve.weeklyPotentialDemand, locale),
                })}
              </span>
              <span>
                {t('airportModal.peakSlotReadout', {
                  p60: summary.peak60MinMovements,
                  cap60: summary.slotCurve.movementsPerHour,
                  p15: summary.peak15MinMovements,
                  cap15: summary.slotCurve.movementsPer15Minutes,
                })}
              </span>
            </div>

            {curvesView === 'chart' ? (
              <div className="space-y-2.5">
                <div>
                  <div className="mb-1 text-[10px] text-[var(--text-secondary)]">
                    {t('airportModal.demandCurveLabel')}
                  </div>
                  <div className="flex h-12 items-end gap-0.5 rounded-[3px] border border-[var(--border-subtle)]/70 bg-[var(--bg-surface)] px-1 py-1">
                    {summary.outboundDemandCurve.hourly.map((pt) => {
                      const val = Number(pt.totalDemand) || 0;
                      const heightPct = Math.max(4, Math.round((val / maxDemandHourVal) * 100));
                      return (
                        <div
                          key={pt.localHour}
                          title={`${String(pt.localHour).padStart(2, '0')}:00 — ${formatIntegerCount(pt.totalDemand, locale)}`}
                          className="flex-1 rounded-t-[1px] bg-[var(--accent)]/80"
                          style={{ height: `${String(heightPct)}%` }}
                        />
                      );
                    })}
                  </div>
                </div>
                <div>
                  <div className="mb-1 text-[10px] text-[var(--text-secondary)]">
                    {t('airportModal.slotCurveLabel')}
                  </div>
                  <div className="flex h-12 items-end gap-0.5 rounded-[3px] border border-[var(--border-subtle)]/70 bg-[var(--bg-surface)] px-1 py-1">
                    {summary.slotCurve.hourly.map((pt) => {
                      const heightPct = Math.max(
                        4,
                        Math.round((pt.peak60MinMovements / maxSlotHourVal) * 100),
                      );
                      const isHot =
                        summary.slotCurve.movementsPerHour > 0 &&
                        pt.peak60MinMovements >= summary.slotCurve.movementsPerHour * 0.85;
                      return (
                        <div
                          key={pt.localHour}
                          title={`${String(pt.localHour).padStart(2, '0')}:00 — 60m: ${String(pt.peak60MinMovements)}/${String(summary.slotCurve.movementsPerHour)}, 15m: ${String(pt.peak15MinMovements)}/${String(summary.slotCurve.movementsPer15Minutes)}`}
                          className={`flex-1 rounded-t-[1px] ${
                            isHot ? 'bg-[var(--status-warning)]' : 'bg-[#65B88A]/80'
                          }`}
                          style={{ height: `${String(heightPct)}%` }}
                        />
                      );
                    })}
                  </div>
                  <div className="mt-0.5 flex justify-between font-mono text-[9px] text-[var(--text-secondary)] tabular-nums">
                    <span>00:00</span>
                    <span>06:00</span>
                    <span>12:00</span>
                    <span>18:00</span>
                    <span>23:00</span>
                  </div>
                </div>
              </div>
            ) : (
              <div className="max-h-44 overflow-auto">
                <table className="w-full text-left text-[11px]" data-testid="airport-curves-table">
                  <thead className="sticky top-0 bg-[var(--bg-workspace)] text-[var(--text-secondary)]">
                    <tr className="border-b border-[var(--border-subtle)]">
                      <th className="py-1 pr-2">{t('airports.colHour')}</th>
                      <th className="py-1 pr-2">{t('airports.colOutboundDemand')}</th>
                      <th className="py-1 pr-2">{t('airports.colSlotPeak60')}</th>
                      <th className="py-1">{t('airports.colSlotPeak15')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)]/50 font-mono tabular-nums">
                    {summary.outboundDemandCurve.hourly.map((pt, idx) => {
                      const slotPt = summary.slotCurve.hourly[idx];
                      return (
                        <tr key={pt.localHour}>
                          <td className="py-0.5 pr-2 text-[var(--text-secondary)]">
                            {String(pt.localHour).padStart(2, '0')}:00
                          </td>
                          <td className="py-0.5 pr-2 text-[var(--text-primary)]">
                            {formatIntegerCount(pt.totalDemand, locale)}
                          </td>
                          <td className="py-0.5 pr-2 text-[var(--text-primary)]">
                            {slotPt?.peak60MinMovements ?? 0} / {summary.slotCurve.movementsPerHour}
                          </td>
                          <td className="py-0.5 text-[var(--text-primary)]">
                            {slotPt?.peak15MinMovements ?? 0} / {summary.slotCurve.movementsPer15Minutes}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </>
        ) : (
          <p className="text-[11px] text-[var(--text-secondary)]">{t('airports.curvesLoading')}</p>
        )}
      </div>

      <div className="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5 text-xs text-[var(--text-primary)]">
        <div className="text-[var(--text-secondary)]">{t('airports.localClock')}</div>
        <div className="mt-0.5 font-mono tabular-nums">
          {
            formatAirportLocalTime(
              asSimMinute(world.simMinute),
              asUtcOffsetMinutes(activeAirport.utcOffsetMinutes),
              locale,
            ).formatted
          }
        </div>
      </div>

      <div>
        <h3 className="mb-2 text-xs font-semibold text-[var(--text-secondary)]">
          {t('airports.competingServicesTitle')}
        </h3>
        {competingServices.length === 0 ? (
          <p className="text-xs text-[var(--text-secondary)]">{t('airports.noCompetingServices')}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[var(--border-subtle)] text-[var(--text-secondary)]">
                <tr>
                  <th className="py-1.5 pr-2">{t('airports.colService')}</th>
                  <th className="py-1.5 pr-2">{t('airports.colRoute')}</th>
                  <th className="py-1.5 pr-2">{t('airports.colFare')}</th>
                  <th className="py-1.5">{t('airports.colStatus')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]/60">
                {competingServices.map((svc) => (
                  <tr key={svc.id}>
                    <td className="py-1.5 pr-2 font-mono text-[var(--text-primary)]">{svc.id}</td>
                    <td className="py-1.5 pr-2 text-[var(--text-secondary)]">
                      {svc.originId} → {svc.destinationId}
                    </td>
                    <td className="py-1.5 pr-2 text-[var(--text-primary)] tabular-nums">
                      {formatDecimalCentsString(svc.fareCents, locale)}
                    </td>
                    <td className="py-1.5">
                      <StatusBadge
                        tone={svc.lifecycle === 'active' ? 'success' : 'warning'}
                        label={t(`lifecycle.${svc.lifecycle}`)}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
});

export function AirportMarketScreen({ world, locale }: AirportMarketScreenProps) {
  const { t } = useTranslation('common');
  const selectedAirportId = useAppStore((s) => s.selectedAirportId);
  const setSelectedAirportId = useAppStore((s) => s.setSelectedAirportId);
  const recentAirportIds = useAppStore((s) => s.recentAirportIds);
  const recordRecentAirport = useAppStore((s) => s.recordRecentAirport);
  const startMapPick = useAppStore((s) => s.startMapPick);
  const marketFilters = useAppStore((s) => s.airportMarketFilters);
  const patchMarketFilters = useAppStore((s) => s.patchAirportMarketFilters);

  const { search, regionFilter, sortBy, sortDir } = marketFilters;
  const [scrollRow, setScrollRow] = useState(0);

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const didInitialScrollRef = useRef(false);

  const airportsQuery = useAirportsQuery(world.worldId, world.stateVersion);
  const routesQuery = useRoutesQuery(world.worldId, world.stateVersion, 'public');
  const planProjectionQuery = usePlanProjectionQuery(
    world.worldId,
    world.stateVersion,
    world.planQueueRevision ?? 0,
  );

  const airports = useMemo(() => airportsQuery.data?.airports ?? [], [airportsQuery.data?.airports]);

  const airportById = useMemo(() => {
    const map = new Map<string, AirportItem>();
    for (const ap of airports) map.set(ap.id, ap);
    return map;
  }, [airports]);

  const playerBaseIds = useMemo(
    () => getAirlineBaseIds(world.player.operatingBaseIds, world.player.homeAirportId),
    [world.player.homeAirportId, world.player.operatingBaseIds],
  );
  const playerBaseSet = useMemo(() => new Set<string>(playerBaseIds), [playerBaseIds]);
  const effectiveReferenceBaseId: AirportId = useMemo(() => {
    if (marketFilters.referenceBaseId && playerBaseSet.has(marketFilters.referenceBaseId)) {
      return asAirportId(marketFilters.referenceBaseId);
    }
    return playerBaseIds[0] ?? world.player.homeAirportId;
  }, [marketFilters.referenceBaseId, playerBaseIds, playerBaseSet, world.player.homeAirportId]);

  const referenceBaseAirport = airportById.get(effectiveReferenceBaseId) ?? null;

  const activeCarriersByAirport = useMemo(() => {
    const sets = new Map<string, Set<string>>();
    for (const svc of routesQuery.data?.services ?? []) {
      if (svc.lifecycle === 'discontinued') continue;
      let oSet = sets.get(svc.originId);
      if (!oSet) {
        oSet = new Set<string>();
        sets.set(svc.originId, oSet);
      }
      oSet.add(svc.airlineId);
      let dSet = sets.get(svc.destinationId);
      if (!dSet) {
        dSet = new Set<string>();
        sets.set(svc.destinationId, dSet);
      }
      dSet.add(svc.airlineId);
    }
    const counts = new Map<string, number>();
    for (const [apId, set] of sets.entries()) {
      counts.set(apId, set.size);
    }
    return counts;
  }, [routesQuery.data?.services]);

  const distanceByAirportId = useMemo(() => {
    const map = new Map<string, number>();
    if (!referenceBaseAirport) return map;
    for (const ap of airports) {
      map.set(
        ap.id,
        ap.id === referenceBaseAirport.id ? 0 : estimateDistanceMeters(referenceBaseAirport, ap),
      );
    }
    return map;
  }, [airports, referenceBaseAirport]);
  const plannedOnlyBaseIds = useMemo(
    () =>
      (planProjectionQuery.data?.plannedOperatingBaseIds ?? []).filter(
        (id) => !playerBaseSet.has(id),
      ),
    [planProjectionQuery.data?.plannedOperatingBaseIds, playerBaseSet],
  );

  const rivalsByBaseAirport = useMemo(() => {
    const map = new Map<string, PublicRivalSummary[]>();
    for (const rival of world.rivals) {
      const bases = getAirlineBaseIds(rival.operatingBaseIds, rival.homeAirportId);
      for (const baseId of bases) {
        const list = map.get(baseId);
        if (list) {
          list.push(rival);
        } else {
          map.set(baseId, [rival]);
        }
      }
    }
    return map;
  }, [world.rivals]);

  const pendingBaseByAirport = useMemo(() => {
    const map = new Map<string, PendingBaseChangeView>();
    for (const change of world.pendingBaseChanges) {
      map.set(change.airportId, change);
    }
    return map;
  }, [world.pendingBaseChanges]);

  const regions = useMemo(() => {
    const set = new Set<string>();
    for (const ap of airports) set.add(ap.region);
    return [...set].sort();
  }, [airports]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const subset = airports.filter((ap) => {
      if (regionFilter !== 'ALL' && ap.region !== regionFilter) return false;
      if (!q) return true;
      const countryLocal = resolveLocalizedCountryName(ap.country, locale).toLowerCase();
      return (
        ap.iataCode.toLowerCase().includes(q) ||
        ap.icaoCode.toLowerCase().includes(q) ||
        ap.name.toLowerCase().includes(q) ||
        (ap.localizedNames?.[locale]?.toLowerCase().includes(q) ?? false) ||
        ap.city.toLowerCase().includes(q) ||
        ap.country.toLowerCase().includes(q) ||
        countryLocal.includes(q)
      );
    });
    const dir = sortDir === 'asc' ? 1 : -1;
    subset.sort((a, b) => {
      let cmp = 0;
      switch (sortBy) {
        case 'iata':
          cmp = a.iataCode.localeCompare(b.iataCode);
          break;
        case 'name':
          cmp = a.name.localeCompare(b.name);
          break;
        case 'distance':
          cmp = (distanceByAirportId.get(a.id) ?? 0) - (distanceByAirportId.get(b.id) ?? 0);
          break;
        case 'catchment':
          cmp = a.populationCatchment - b.populationCatchment;
          break;
        case 'competition':
          cmp = (activeCarriersByAirport.get(a.id) ?? 0) - (activeCarriersByAirport.get(b.id) ?? 0);
          break;
        case 'runway':
          cmp = a.longestRunwayMeters - b.longestRunwayMeters || a.runwayCount - b.runwayCount;
          break;
        case 'slots':
          cmp = a.movementsPerHour - b.movementsPerHour || a.movementsPer15Minutes - b.movementsPer15Minutes;
          break;
        case 'offset':
          cmp = a.utcOffsetMinutes - b.utcOffsetMinutes;
          break;
      }
      return cmp !== 0 ? cmp * dir : a.iataCode.localeCompare(b.iataCode);
    });
    return subset;
  }, [activeCarriersByAirport, airports, distanceByAirportId, locale, regionFilter, search, sortBy, sortDir]);

  const activeAirport = useMemo(() => {
    const fallbackBase = world.player.operatingBaseIds[0] ?? world.player.homeAirportId;
    const chosen = selectedAirportId ?? fallbackBase;
    return airports.find((a) => a.id === chosen) ?? filtered[0] ?? null;
  }, [
    airports,
    filtered,
    selectedAirportId,
    world.player.homeAirportId,
    world.player.operatingBaseIds,
  ]);

  const rowLabels = useMemo<AirportRowLabels>(
    () => ({
      yourBase: t('airports.yourBaseBadge'),
      rivalBase: t('airports.rivalBaseBadge'),
      rivalBasesCount: (count: number) => t('airports.rivalBasesCountBadge', { count }),
      queuedOpen: t('airports.queuedOpenBadge'),
      queuedClose: t('airports.queuedCloseBadge'),
      distanceBaseSelf: t('airports.distanceBaseSelf'),
    }),
    [t],
  );

  const marketEligibilityResults = useMemo(
    () => ({
      eligible: { eligible: true } as const,
      zeroCapacityInspectable: {
        eligible: true,
        badgeLabel: t('airportPicker.badgeZeroCapacity'),
        badgeTone: 'warning' as const,
        reason: t('airportPicker.ineligibleZeroCapacity'),
      },
    }),
    [t],
  );

  const evaluateMarketAirportEligibility = useCallback(
    (ap: AirportItem) =>
      isAirportOperationalForBase(ap)
        ? marketEligibilityResults.eligible
        : marketEligibilityResults.zeroCapacityInspectable,
    [marketEligibilityResults],
  );

  const handleSelectAirport = useCallback(
    (airportId: AirportItem['id']) => {
      setSelectedAirportId(airportId);
      recordRecentAirport(airportId);
    },
    [recordRecentAirport, setSelectedAirportId],
  );

  const scrollToAirportRow = useCallback(
    (airportId: AirportId) => {
      const el = scrollContainerRef.current;
      if (!el) return;
      const idx = filtered.findIndex((ap) => ap.id === airportId);
      if (idx < 0) return;
      const targetTop = Math.max(0, idx * ROW_HEIGHT_PX - Math.floor(VIEWPORT_HEIGHT_PX / 2));
      el.scrollTop = targetTop;
      setScrollRow(Math.floor(targetTop / ROW_HEIGHT_PX));
    },
    [filtered],
  );

  const handleOpenMarketMapPick = useCallback(() => {
    startMapPick({
      mode: 'single',
      title: t('mapPick.marketFocusTitle'),
      instruction: t('mapPick.marketFocusInstruction'),
      initialSelectedIds: activeAirport ? [activeAirport.id] : [],
      onConfirm: (pickedIds: readonly AirportId[]) => {
        const picked = pickedIds[0];
        if (picked) {
          setSelectedAirportId(picked);
          scrollToAirportRow(picked);
        }
      },
    });
  }, [activeAirport, scrollToAirportRow, setSelectedAirportId, startMapPick, t]);

  const resetScroll = useCallback(() => {
    setScrollRow(0);
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }
  }, []);

  const handleToggleSort = useCallback(
    (key: AirportMarketSortKey) => {
      if (sortBy === key) {
        patchMarketFilters({ sortDir: sortDir === 'asc' ? 'desc' : 'asc' });
      } else {
        const defaultDir =
          key === 'iata' || key === 'name' || key === 'distance' ? 'asc' : 'desc';
        patchMarketFilters({ sortBy: key, sortDir: defaultDir });
      }
      resetScroll();
    },
    [patchMarketFilters, resetScroll, sortBy, sortDir],
  );

  useEffect(() => {
    if (didInitialScrollRef.current || filtered.length <= VIRTUALIZE_THRESHOLD) return;
    if (!selectedAirportId) return;
    const el = scrollContainerRef.current;
    if (!el) return;
    const idx = filtered.findIndex((ap) => ap.id === selectedAirportId);
    didInitialScrollRef.current = true;
    if (idx <= 0) return;
    const targetTop = Math.max(0, idx * ROW_HEIGHT_PX - Math.floor(VIEWPORT_HEIGHT_PX / 2));
    el.scrollTop = targetTop;
  }, [filtered, selectedAirportId]);

  const isVirtualized = filtered.length > VIRTUALIZE_THRESHOLD;
  const clampedScrollRow = Math.min(scrollRow, Math.max(0, filtered.length - 1));
  const startIndex = isVirtualized ? Math.max(0, clampedScrollRow - OVERSCAN_ROWS) : 0;
  const endIndex = isVirtualized
    ? Math.min(filtered.length, clampedScrollRow + VISIBLE_ROW_COUNT + OVERSCAN_ROWS)
    : filtered.length;
  const visibleAirports = isVirtualized ? filtered.slice(startIndex, endIndex) : filtered;
  const topSpacerHeight = isVirtualized ? startIndex * ROW_HEIGHT_PX : 0;
  const bottomSpacerHeight = isVirtualized
    ? Math.max(0, (filtered.length - endIndex) * ROW_HEIGHT_PX)
    : 0;

  const competingServices = useMemo(() => {
    if (!activeAirport) return [];
    return (routesQuery.data?.services ?? []).filter(
      (s) => s.originId === activeAirport.id || s.destinationId === activeAirport.id,
    );
  }, [activeAirport, routesQuery.data?.services]);

  const activeIsPlayerBase = activeAirport ? playerBaseSet.has(activeAirport.id) : false;
  const activeRivalBases = activeAirport ? (rivalsByBaseAirport.get(activeAirport.id) ?? []) : [];
  const activePendingChange = activeAirport
    ? (pendingBaseByAirport.get(activeAirport.id) ?? null)
    : null;

  const activeIsLastBase = playerBaseSet.size <= 1;

  return (
    <div className="grid gap-4 lg:grid-cols-3" data-testid="airport-market-screen">
      <div className="lg:col-span-2">
        <PanelCard
          title={t('airports.title')}
          actions={
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <div className="w-64">
                <AirportPicker
                  id="airport-market-picker"
                  testId="airport-market-picker"
                  ariaLabel={t('airports.quickJumpLabel')}
                  airports={airports}
                  value={activeAirport?.id ?? ''}
                  locale={locale}
                  compact
                  placeholder={t('airports.quickJumpPlaceholder')}
                  ownedBaseIds={playerBaseIds}
                  plannedBaseIds={plannedOnlyBaseIds}
                  recentAirportIds={recentAirportIds}
                  evaluateEligibility={evaluateMarketAirportEligibility}
                  onChange={(nextId) => {
                    const apId = asAirportId(nextId);
                    handleSelectAirport(apId);
                    scrollToAirportRow(apId);
                  }}
                  onPickOnMap={handleOpenMarketMapPick}
                />
              </div>
              <label htmlFor="airport-market-search" className="sr-only">
                {t('airports.searchLabel')}
              </label>
              <input
                id="airport-market-search"
                data-testid="airport-market-search"
                type="search"
                value={search}
                placeholder={t('airports.searchPlaceholder')}
                onChange={(e) => {
                  patchMarketFilters({ search: e.target.value });
                  resetScroll();
                }}
                className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2.5 py-1.5 text-[var(--text-primary)]"
              />
              <label htmlFor="airport-market-region" className="sr-only">
                {t('airports.regionLabel')}
              </label>
              <select
                id="airport-market-region"
                value={regionFilter}
                onChange={(e) => {
                  patchMarketFilters({ regionFilter: e.target.value });
                  resetScroll();
                }}
                className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2.5 py-1.5 text-[var(--text-primary)]"
              >
                <option value="ALL">{t('airports.regionAll')}</option>
                {regions.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
              {playerBaseIds.length > 1 && (
                <select
                  aria-label={t('airports.referenceBaseLabel')}
                  data-testid="airport-market-ref-base"
                  value={effectiveReferenceBaseId}
                  onChange={(e) => {
                    patchMarketFilters({ referenceBaseId: e.target.value });
                  }}
                  className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1.5 text-[var(--text-primary)]"
                >
                  {playerBaseIds.map((baseId) => {
                    const bAp = airportById.get(baseId);
                    return (
                      <option key={baseId} value={baseId}>
                        {bAp ? bAp.iataCode : baseId}
                      </option>
                    );
                  })}
                </select>
              )}
            </div>
          }
        >
          {airportsQuery.isLoading ? (
            <p className="text-sm text-[var(--text-secondary)]">{t('states.loading')}</p>
          ) : filtered.length === 0 ? (
            <p className="text-sm text-[var(--text-secondary)]">{t('states.empty')}</p>
          ) : (
            <div
              ref={scrollContainerRef}
              onScroll={(e) => {
                if (!isVirtualized) return;
                const nextRow = Math.floor(e.currentTarget.scrollTop / ROW_HEIGHT_PX);
                setScrollRow((prev) => (prev === nextRow ? prev : nextRow));
              }}
              className="max-h-[540px] overflow-auto"
            >
              <table className="w-full min-w-[760px] table-fixed text-left text-xs">
                <colgroup>
                  <col className="w-[7%]" />
                  <col className="w-[24%]" />
                  <col className="w-[14%]" />
                  <col className="w-[9%]" />
                  <col className="w-[10%]" />
                  <col className="w-[8%]" />
                  <col className="w-[11%]" />
                  <col className="w-[8%]" />
                  <col className="w-[9%]" />
                </colgroup>
                <thead className="sticky top-0 z-10 bg-[var(--bg-surface)] text-[var(--text-secondary)]">
                  <tr className="border-b border-[var(--border-subtle)]">
                    {(
                      [
                        { key: 'iata', label: t('airports.colIata') },
                        { key: 'name', label: t('airports.colName') },
                        { key: null, label: t('airports.colBases') },
                        { key: 'distance', label: t('airports.colDistance') },
                        { key: 'catchment', label: t('airports.colPop') },
                        { key: 'competition', label: t('airports.colCompetition') },
                        { key: 'runway', label: t('airports.colRunways') },
                        { key: 'slots', label: t('airports.colSlots') },
                        { key: 'offset', label: t('airports.colOffset') },
                      ] as const
                    ).map((col) => (
                      <th key={col.label} className="py-2 pr-2">
                        {col.key ? (
                          <button
                            type="button"
                            data-testid={`airport-sort-${col.key}`}
                            onClick={() => {
                              handleToggleSort(col.key);
                            }}
                            className="inline-flex items-center gap-1 font-semibold text-left hover:text-[var(--text-primary)]"
                          >
                            <span>{col.label}</span>
                            {sortBy === col.key && (
                              <span className="text-[var(--accent)]">
                                {sortDir === 'asc' ? '▲' : '▼'}
                              </span>
                            )}
                          </button>
                        ) : (
                          col.label
                        )}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]/60">
                  {topSpacerHeight > 0 && (
                    <tr aria-hidden="true" className="border-0">
                      <td
                        colSpan={9}
                        className="border-0 p-0"
                        style={{ height: topSpacerHeight }}
                      />
                    </tr>
                  )}
                  {visibleAirports.map((ap) => (
                    <AirportMarketRow
                      key={ap.id}
                      airport={ap}
                      locale={locale}
                      isSelected={activeAirport?.id === ap.id}
                      isOwnBase={playerBaseSet.has(ap.id)}
                      rivalBaseCount={rivalsByBaseAirport.get(ap.id)?.length ?? 0}
                      pendingBaseKind={pendingBaseByAirport.get(ap.id)?.kind ?? null}
                      distanceMeters={distanceByAirportId.get(ap.id) ?? null}
                      activeCarrierCount={activeCarriersByAirport.get(ap.id) ?? 0}
                      labels={rowLabels}
                      onSelect={handleSelectAirport}
                    />
                  ))}
                  {bottomSpacerHeight > 0 && (
                    <tr aria-hidden="true" className="border-0">
                      <td
                        colSpan={9}
                        className="border-0 p-0"
                        style={{ height: bottomSpacerHeight }}
                      />
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          )}
        </PanelCard>
      </div>

      <div className="space-y-4">
        <PanelCard title={t('airports.detailTitle')}>
          {!activeAirport ? (
            <p className="text-sm text-[var(--text-secondary)]">{t('states.empty')}</p>
          ) : (
            <AirportDetailPanel
              world={world}
              locale={locale}
              activeAirport={activeAirport}
              referenceBaseId={effectiveReferenceBaseId}
              distanceFromRefBaseMeters={distanceByAirportId.get(activeAirport.id) ?? null}
              activeIsPlayerBase={activeIsPlayerBase}
              activeIsLastBase={activeIsLastBase}
              activeRivalBases={activeRivalBases}
              activePendingChange={activePendingChange}
              competingServices={competingServices}
              activeCarrierCount={activeCarriersByAirport.get(activeAirport.id) ?? 0}
            />
          )}
        </PanelCard>
      </div>
    </div>
  );
}
