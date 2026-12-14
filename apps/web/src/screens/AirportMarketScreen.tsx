import {
  asAirportId,
  asBatchId,
  asCommandId,
  asSimMinute,
  asUtcOffsetMinutes,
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
  useAirportsQuery,
  useFleetQuery,
  usePlanProjectionQuery,
  useRoutesQuery,
  useSubmitCommandBatchMutation,
} from '../api/index.js';
import { AirportPicker } from '../components/AirportPicker.js';
import { isAirportOperationalForBase, resolveLocalizedCountryName } from '../components/airportSearch.js';
import { MetricTile, PanelCard, StatusBadge } from '../components/UiPrimitives.js';
import {
  formatAirportLocalTime,
  formatDecimalCentsString,
  formatFixedUtcOffset,
  formatIntegerCount,
  parseDecimalBigInt,
} from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import { useAppStore } from '../state/useAppStore.js';
import { resolveAirportPlateauCategory } from './aircraftPhysicsUi.js';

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
}

interface AirportMarketRowProps {
  readonly airport: AirportItem;
  readonly locale: SupportedLocale;
  readonly isSelected: boolean;
  readonly isOwnBase: boolean;
  readonly rivalBaseCount: number;
  readonly pendingBaseKind: PendingBaseChangeView['kind'] | null;
  readonly labels: AirportRowLabels;
  readonly onSelect: (airportId: AirportItem['id']) => void;
}

interface AirportDetailPanelProps {
  readonly world: WorldSummaryResponse;
  readonly locale: SupportedLocale;
  readonly activeAirport: AirportItem;
  readonly activeIsPlayerBase: boolean;
  readonly activeIsLastBase: boolean;
  readonly activeRivalBases: readonly PublicRivalSummary[];
  readonly activePendingChange: PendingBaseChangeView | null;
  readonly competingServices : readonly RouteServiceView[];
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
          {ap.city}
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
      <td className="truncate whitespace-nowrap py-1 pr-2 text-[var(--text-secondary)]">{ap.region}</td>
      <td className="truncate whitespace-nowrap py-1 pr-2 text-[var(--text-primary)] tabular-nums">
        {formatIntegerCount(ap.populationCatchment, locale)}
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
  activeIsPlayerBase,
  activeIsLastBase,
  activeRivalBases,
  activePendingChange,
  competingServices,
}: AirportDetailPanelProps) => {
  const { t } = useTranslation('common');
  const [notice, setNotice] = useState<{ readonly airportId: string; readonly text: string; } | null>(null);
  const [prevAirportId, setPrevAirportId] = useState(activeAirport.id)
  const setLastError = useAppStore((s) => s.setLastError);

  if (prevAirportId !== activeAirport.id) {
    setPrevAirportId(activeAirport.id);
    setNotice(null);
  }

  const fleetQuery = useFleetQuery(world.worldId, world.stateVersion);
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
  const playerCashCents = parseDecimalBigInt(world.player.cashCents);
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
    const suffix = createBaseSuffix(world.stateVersion);
    const prefix = kind === 'EstablishBase' ? 'establish-base' : 'close-base';
    try {
      const receipt = await submitMutation.mutateAsync({
        id: asBatchId(`batch-${prefix}-${suffix}`),
        commands: [
          {
            id: asCommandId(`cmd-${prefix}-${suffix}`),
            worldId: world.worldId,
            airlineId: world.playerAirlineId,
            expectedVersion: world.stateVersion,
            command: {
              kind,
              airportId: activeAirport.id,
            },
          },
        ],
      });
      setNotice({
        airportId: activeAirport.id,
        text: t('airports.baseActionQueuedNotice', {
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
  const plateauCategory = resolveAirportPlateauCategory(activeAirport);

  return (
    <div className="space-y-3" data-testid="airport-detail-panel">
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-lg font-bold text-[var(--accent)]">
            {activeAirport.iataCode}
          </span>
          <span className="text-base font-semibold text-[var(--text-primary)]">
            {activeAirport.name}
          </span>
        </div>
        <p className="mt-1 text-xs text-[var(--text-secondary)]">
          {activeAirport.city}, {activeAirport.country} ({activeAirport.region})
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
          <span data-testid="airport-plateau-badge">
            <StatusBadge
              tone={
                plateauCategory === 'high_plateau'
                  ? 'danger'
                  : plateauCategory === 'plateau'
                    ? 'warning'
                    : 'neutral'
              }
              label={`${t(`airports.plateau.${plateauCategory}`)} · ${formatIntegerCount(activeAirport.elevationMeters, locale)} m`}
            />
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
          subtext={t(`airports.plateau.${plateauCategory}`)}
        />
        <MetricTile
          label={t('airports.fees')}
          value={`${formatDecimalCentsString(activeAirport.departureFeeCents, locale)} / ${formatDecimalCentsString(activeAirport.arrivalFeeCents, locale)}`}
        />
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

  const [search, setSearch] = useState('');
  const [regionFilter, setRegionFilter] = useState('ALL');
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

  const playerBaseIds = useMemo(
    () => getAirlineBaseIds(world.player.operatingBaseIds, world.player.homeAirportId),
    [world.player.homeAirportId, world.player.operatingBaseIds],
  );
  const playerBaseSet = useMemo(() => new Set<string>(playerBaseIds), [playerBaseIds]);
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
    return airports.filter((ap) => {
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
  }, [airports, locale, regionFilter, search]);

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
                  setSearch(e.target.value);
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
                  setRegionFilter(e.target.value);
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
              <table className="w-full min-w-[680px] table-fixed text-left text-xs">
                <colgroup>
                  <col className="w-[8%]" />
                  <col className="w-[28%]" />
                  <col className="w-[15%]" />
                  <col className="w-[10%]" />
                  <col className="w-[10%]" />
                  <col className="w-[12%]" />
                  <col className="w-[8%]" />
                  <col className="w-[9%]" />
                </colgroup>
                <thead className="sticky top-0 z-10 bg-[var(--bg-surface)] text-[var(--text-secondary)]">
                  <tr className="border-b border-[var(--border-subtle)]">
                    <th className="py-2 pr-2">{t('airports.colIata')}</th>
                    <th className="py-2 pr-2">{t('airports.colName')}</th>
                    <th className="py-2 pr-2">{t('airports.colBases')}</th>
                    <th className="py-2 pr-2">{t('airports.colRegion')}</th>
                    <th className="py-2 pr-2">{t('airports.colPop')}</th>
                    <th className="py-2 pr-2">{t('airports.colRunways')}</th>
                    <th className="py-2 pr-2">{t('airports.colSlots')}</th>
                    <th className="py-2">{t('airports.colOffset')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]/60">
                  {topSpacerHeight > 0 && (
                    <tr aria-hidden="true" className="border-0">
                      <td
                        colSpan={8}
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
                      labels={rowLabels}
                      onSelect={handleSelectAirport}
                    />
                  ))}
                  {bottomSpacerHeight > 0 && (
                    <tr aria-hidden="true" className="border-0">
                      <td
                        colSpan={8}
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
              activeIsPlayerBase={activeIsPlayerBase}
              activeIsLastBase={activeIsLastBase}
              activeRivalBases={activeRivalBases}
              activePendingChange={activePendingChange}
              competingServices={competingServices}
            />
          )}
        </PanelCard>
      </div>
    </div>
  );
}
