import {
  asBatchId,
  asCommandId,
  asUtcOffsetMinutes,
  resolveWorldClockMode,
  type AirportId,
  type PublicAirportView,
  type RoutePairIndexItem,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ApiClientError,
  useAirportSummaryQuery,
  useFleetQuery,
  useSubmitCommandBatchMutation,
} from '../api/index.js';
import {
  formatDecimalCentsString,
  formatFixedUtcOffset,
  formatIntegerCount,
  parseDecimalBigInt,
} from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import { resolveAirportPlateauCategory } from '../screens/aircraftPhysicsUi.js';
import { resolveLiveExpectedVersion } from '../screens/realtimeTailHelpers.js';
import { useAppStore } from '../state/useAppStore.js';
import { useRealtimeStore } from '../state/useRealtimeStore.js';
import {
  getAirportByIdMap,
  resolveLocalizedCountryName,
  resolveSearchAirportName,
} from './airportSearch.js';
import { AirfieldElevationIcon } from './AirfieldElevationIcon.js';
import { GameDialog } from './GameDialog.js';
import { StatusBadge } from './UiPrimitives.js';

export interface AirportModalProps {
  readonly open: boolean;
  readonly airportId: AirportId | null;
  readonly world: WorldSummaryResponse;
  readonly airports: readonly PublicAirportView[];
  readonly routePairs: readonly RoutePairIndexItem[];
  readonly locale: SupportedLocale;
  readonly onClose: () => void;
  readonly onOpenPair: (airportAId: AirportId, airportBId: AirportId) => void;
  readonly onCreateService: (originId: AirportId) => void;
  readonly onCompareInMarket: (airportId: AirportId) => void;
}

interface AirportModalInnerProps extends Omit<AirportModalProps, 'open' | 'airportId'> {
  readonly airportId: AirportId;
}

function AirportModalInner({
  airportId,
  world,
  airports,
  routePairs,
  locale,
  onClose,
  onOpenPair,
  onCreateService,
  onCompareInMarket,
}: AirportModalInnerProps) {
  const { t } = useTranslation('common');
  const setLastError = useAppStore((s) => s.setLastError);
  const [notice, setNotice] = useState<string | null>(null);
  const cmdSeqRef = useRef(1);
  const isRealtime = resolveWorldClockMode(world.settings) === 'realtime';
  const liveCashCents = useRealtimeStore((s) =>
    isRealtime && s.worldId === world.worldId && s.playerHud ? s.playerHud.cashCents : null,
  );

  const airportById = useMemo(() => getAirportByIdMap(airports), [airports]);
  const airport = airportById.get(airportId) ?? null;

  const summaryQuery = useAirportSummaryQuery(
    world.worldId,
    world.stateVersion,
    world.planQueueRevision ?? 0,
    airportId,
    true,
  );
  const fleetQuery = useFleetQuery(world.worldId, world.stateVersion);
  const submitMutation = useSubmitCommandBatchMutation(world.worldId);

  const playerBaseIds = useMemo(
    () =>
      world.player.operatingBaseIds.length > 0
        ? world.player.operatingBaseIds
        : [world.player.homeAirportId],
    [world.player.homeAirportId, world.player.operatingBaseIds],
  );
  const isPlayerBase = playerBaseIds.includes(airportId);
  const isLastBase = isPlayerBase && playerBaseIds.length <= 1;

  const rivalBasesAtAirport = useMemo(
    () =>
      world.rivals.filter((r) => {
        const bases = r.operatingBaseIds.length > 0 ? r.operatingBaseIds : [r.homeAirportId];
        return bases.includes(airportId);
      }),
    [airportId, world.rivals],
  );

  const pendingBaseChange = useMemo(
    () => world.pendingBaseChanges.find((c) => c.airportId === airportId) ?? null,
    [airportId, world.pendingBaseChanges],
  );

  const stationedAircraftCount = useMemo(() => {
    let count = 0;
    for (const ac of fleetQuery.data?.fleet ?? []) {
      if (ac.lifecycle !== 'sold' && ac.maintenanceBaseId === airportId) {
        count += 1;
      }
    }
    return count;
  }, [airportId, fleetQuery.data?.fleet]);

  const connectedSummary = useMemo(() => {
    let ownCommitted = 0;
    let ownQueued = 0;
    let partner = 0;
    let rival = 0;
    const interactivePairs: {
      readonly pairKey: string;
      readonly otherAirportId: AirportId;
      readonly otherIata: string;
      readonly kind: 'own' | 'queued' | 'partner' | 'rival';
    }[] = [];

    for (const pair of routePairs) {
      if (pair.airportAId !== airportId && pair.airportBId !== airportId) continue;
      const otherId = pair.airportAId === airportId ? pair.airportBId : pair.airportAId;
      const otherAp = airportById.get(otherId);
      const otherIata = otherAp?.iataCode ?? otherId;
      if (pair.hasOwnCommitted) {
        ownCommitted += 1;
        interactivePairs.push({ pairKey: pair.pairKey, otherAirportId: otherId, otherIata, kind: 'own' });
      } else if (pair.hasOwnQueued) {
        ownQueued += 1;
        interactivePairs.push({ pairKey: pair.pairKey, otherAirportId: otherId, otherIata, kind: 'queued' });
      } else if (pair.hasOwnUnassigned || pair.hasOwnQueuedUnassigned) {
        ownQueued += 1;
        interactivePairs.push({ pairKey: pair.pairKey, otherAirportId: otherId, otherIata, kind: 'queued' });
      } else if (pair.partnerAirlineIds.length > 0) {
        partner += 1;
        interactivePairs.push({ pairKey: pair.pairKey, otherAirportId: otherId, otherIata, kind: 'partner' });
      } else if (pair.rivalAirlineIds.length > 0) {
        rival += 1;
      }
    }
    return {
      total: ownCommitted + ownQueued + partner + rival,
      ownCommitted,
      ownQueued,
      partner,
      rival,
      interactivePairs: interactivePairs.slice(0, 10),
    };
  }, [airportById, airportId, routePairs]);

  if (!airport) {
    return null;
  }

  const utcOffsetText = `UTC${formatFixedUtcOffset(asUtcOffsetMinutes(airport.utcOffsetMinutes))}`;
  const localizedCountry = resolveLocalizedCountryName(airport.country, locale);
  const localizedName = resolveSearchAirportName(airport, locale);

  const establishmentCostCents = parseDecimalBigInt(world.settings.baseEstablishmentCostCents);
  const playerCashCents = parseDecimalBigInt(liveCashCents ?? world.player.cashCents);
  const zeroCapacity =
    airport.runwayCount <= 0 || airport.movementsPerHour <= 0 || airport.movementsPer15Minutes <= 0;
  const insufficientCash = playerCashCents < establishmentCostCents;

  const establishDisabledReason =
    pendingBaseChange !== null
      ? t('airports.baseDisabledPending')
      : zeroCapacity
        ? t('airports.establishDisabledZeroCap')
        : insufficientCash
          ? t('airports.establishDisabledCash', {
              required: formatDecimalCentsString(world.settings.baseEstablishmentCostCents, locale),
            })
          : null;

  const closeDisabledReason =
    pendingBaseChange !== null
      ? t('airports.baseDisabledPending')
      : isLastBase
        ? t('airports.closeDisabledLastBase')
        : stationedAircraftCount > 0
          ? t('airports.closeDisabledHasAircraft', { count: stationedAircraftCount })
          : null;

  const handleBaseCommand = async (kind: 'EstablishBase' | 'CloseBase') => {
    setLastError(null);
    setNotice(null);
    const seq = cmdSeqRef.current;
    cmdSeqRef.current += 1;
    const expectedVersion = isRealtime
      ? resolveLiveExpectedVersion(world.worldId, world.stateVersion)
      : world.stateVersion;
    const suffix = `modal-${String(expectedVersion)}-${String(seq)}`;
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
              airportId: airport.id,
            },
          },
        ],
      });
      setNotice(
        isRealtime
          ? kind === 'EstablishBase'
            ? t('realtime.airports.baseOpenedImmediateNotice', { iata: airport.iataCode })
            : t('realtime.airports.baseClosedImmediateNotice', { iata: airport.iataCode })
          : t('airports.baseActionQueuedNotice', {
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

  const summary = summaryQuery.data;
  const plateau = resolveAirportPlateauCategory(airport);
  const maxSlotHourVal = summary
    ? Math.max(1, summary.slotCurve.movementsPerHour, ...summary.slotCurve.hourly.map((h) => h.peak60MinMovements))
    : 1;
  const maxDemandHourVal = summary
    ? Math.max(1, ...summary.outboundDemandCurve.hourly.map((h) => Number(h.totalDemand) || 0))
    : 1;

  return (
    <GameDialog
      open
      titleId="airport-modal-title"
      testId="airport-modal"
      maxWidthClass="max-w-2xl"
      onClose={onClose}
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3.5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span
              data-testid="airport-modal-iata"
              className="font-mono text-lg font-bold text-[var(--accent)]"
            >
              {airport.iataCode}
            </span>
            <span className="font-mono text-xs text-[var(--text-secondary)]">
              {airport.icaoCode}
            </span>
            <h2
              id="airport-modal-title"
              className="truncate text-base font-semibold text-[var(--text-primary)]"
            >
              {localizedName}
            </h2>
          </div>
          <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
            {airport.city}, {localizedCountry} ({airport.region}) · {utcOffsetText} ·{' '}
            {t('time.fixedStandardTimeBadge')}
          </p>
        </div>

        <button
          type="button"
          data-testid="airport-modal-close-btn"
          aria-label={t('saves.closeAction')}
          onClick={onClose}
          className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]"
        >
          ✕
        </button>
      </div>

      {/* Scrollable Body */}
      <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto px-5 py-4 text-xs">
        {/* Badges */}
        <div className="flex flex-wrap items-center gap-1.5">
          <span
            data-testid="airport-modal-plateau-badge"
            className="inline-flex items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[11px] font-medium text-[var(--text-primary)] tabular-nums"
          >
            <AirfieldElevationIcon
              airport={airport}
              locale={locale}
              size={14}
              testId="airport-modal-elevation-icon"
            />
            <span>
              {t('airports.airfieldElevationRunwayCompact', {
                elevation: formatIntegerCount(airport.elevationMeters, locale),
                runway: formatIntegerCount(airport.longestRunwayMeters, locale),
              })}
            </span>
          </span>
          {isPlayerBase && (
            <span data-testid="airport-modal-own-base-badge">
              <StatusBadge tone="success" label={t('airports.yourBaseBadge')} />
            </span>
          )}
          {isPlayerBase && rivalBasesAtAirport.length > 0 && (
            <span data-testid="airport-modal-shared-hub-badge">
              <StatusBadge tone="info" label={t('airports.sharedHubBadge')} />
            </span>
          )}
          {rivalBasesAtAirport.map((r) => (
            <StatusBadge
              key={r.id}
              tone="warning"
              label={`${r.name} · ${t('airports.rivalBaseBadge')}`}
            />
          ))}
          {pendingBaseChange && (
            <StatusBadge
              tone="info"
              label={
                pendingBaseChange.kind === 'EstablishBase'
                  ? t('airports.queuedOpenBadge')
                  : t('airports.queuedCloseBadge')
              }
            />
          )}
        </div>

        {/* Airfield vs Rolling Airport-Wide Slot Limits */}
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
          <div className="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5">
            <div className="text-[11px] text-[var(--text-secondary)]">{t('airports.colRunways')}</div>
            <div className="mt-1 font-mono text-sm font-semibold text-[var(--text-primary)] tabular-nums">
              {airport.runwayCount} · {formatIntegerCount(airport.longestRunwayMeters, locale)} m
            </div>
            {plateau !== 'standard' && (
              <div className="mt-0.5 text-[10px] text-[#EDD49F]">
                {t('airportModal.watNote')}
              </div>
            )}
          </div>

          <div className="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5">
            <div className="text-[11px] text-[var(--text-secondary)]">
              {t('airportModal.rollingSlotLimitsLabel')}
            </div>
            <div
              data-testid="airport-modal-slot-limits"
              className="mt-1 font-mono text-sm font-semibold text-[var(--text-primary)] tabular-nums"
            >
              {airport.movementsPerHour}/60m · {airport.movementsPer15Minutes}/15m
            </div>
            <div className="mt-0.5 text-[10px] text-[var(--text-secondary)]">
              {t('airportModal.airportWideSlotNote')}
            </div>
          </div>

          <div className="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5">
            <div className="text-[11px] text-[var(--text-secondary)]">{t('airports.colCatchment')}</div>
            <div className="mt-1 font-mono text-sm font-semibold text-[var(--text-primary)] tabular-nums">
              {formatIntegerCount(airport.populationCatchment, locale)}
            </div>
          </div>

          <div className="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5">
            <div className="text-[11px] text-[var(--text-secondary)]">
              {t('airportModal.weeklyMovementsLabel')}
            </div>
            <div className="mt-1 font-mono text-sm font-semibold text-[var(--text-primary)] tabular-nums">
              {summary
                ? `${formatIntegerCount(summary.totalWeeklyMovements, locale)} (${String(summary.peak60MinMovements)}/${String(airport.movementsPerHour)})`
                : t('states.loading')}
            </div>
          </div>
        </div>

        {/* Local 24h Demand & Slot Curve Summary */}
        <div
          data-testid="airport-modal-curves"
          className="space-y-2 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold text-[var(--text-primary)]">
              {t('airportModal.curvesTitle', { offset: utcOffsetText })}
            </span>
            {summary && (
              <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
                {t('airportModal.weeklyOutboundDemand', {
                  demand: formatIntegerCount(summary.outboundDemandCurve.weeklyPotentialDemand, locale),
                })}
              </span>
            )}
          </div>

          {summary ? (
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <div>
                <div className="mb-1 flex items-center justify-between text-[10px] text-[var(--text-secondary)]">
                  <span>{t('airportModal.slotCurveLabel')}</span>
                  <span className="font-mono tabular-nums">
                    {t('airportModal.peakSlotReadout', {
                      p60: summary.peak60MinMovements,
                      cap60: summary.slotCurve.movementsPerHour,
                      p15: summary.peak15MinMovements,
                      cap15: summary.slotCurve.movementsPer15Minutes,
                    })}
                  </span>
                </div>
                <div
                  className="flex h-12 items-end gap-0.5 rounded border border-[var(--border-subtle)]/70 bg-[var(--bg-surface)] px-1.5 py-1"
                  aria-label={t('airportModal.slotCurveLabel')}
                >
                  {summary.slotCurve.hourly.map((pt) => {
                    const pct = Math.min(100, Math.round((pt.peak60MinMovements / maxSlotHourVal) * 100));
                    const nearCap =
                      summary.slotCurve.movementsPerHour > 0 &&
                      pt.peak60MinMovements >= summary.slotCurve.movementsPerHour * 0.85;
                    return (
                      <div
                        key={pt.localHour}
                        title={`${String(pt.localHour).padStart(2, '0')}:00 (${utcOffsetText}) · ${String(pt.peak60MinMovements)}/60m`}
                        className="flex h-full flex-1 items-end"
                      >
                        <div
                          className={`w-full rounded-t-[1px] ${
                            nearCap ? 'bg-[#D6AD60]' : 'bg-[var(--accent)]/80'
                          }`}
                          style={{ height: `${String(Math.max(pt.peak60MinMovements > 0 ? 12 : 4, pct))}%` }}
                        />
                      </div>
                    );
                  })}
                </div>
                <div className="mt-0.5 flex justify-between font-mono text-[9px] text-[var(--text-muted)]">
                  <span>00:00</span>
                  <span>06:00</span>
                  <span>12:00</span>
                  <span>18:00</span>
                  <span>23:00</span>
                </div>
              </div>

              <div>
                <div className="mb-1 flex items-center justify-between text-[10px] text-[var(--text-secondary)]">
                  <span>{t('airportModal.demandCurveLabel')}</span>
                  <span className="font-mono">{utcOffsetText}</span>
                </div>
                <div
                  className="flex h-12 items-end gap-0.5 rounded border border-[var(--border-subtle)]/70 bg-[var(--bg-surface)] px-1.5 py-1"
                  aria-label={t('airportModal.demandCurveLabel')}
                >
                  {summary.outboundDemandCurve.hourly.map((pt) => {
                    const val = Number(pt.totalDemand) || 0;
                    const pct = Math.min(100, Math.round((val / maxDemandHourVal) * 100));
                    return (
                      <div
                        key={pt.localHour}
                        title={`${String(pt.localHour).padStart(2, '0')}:00 (${utcOffsetText}) · ${formatIntegerCount(pt.totalDemand, locale)}`}
                        className="flex h-full flex-1 items-end"
                      >
                        <div
                          className="w-full rounded-t-[1px] bg-[#65B88A]/80"
                          style={{ height: `${String(Math.max(val > 0 ? 10 : 4, pct))}%` }}
                        />
                      </div>
                    );
                  })}
                </div>
                <div className="mt-0.5 flex justify-between font-mono text-[9px] text-[var(--text-muted)]">
                  <span>00:00</span>
                  <span>06:00</span>
                  <span>12:00</span>
                  <span>18:00</span>
                  <span>23:00</span>
                </div>
              </div>
            </div>
          ) : (
            <p className="text-[11px] text-[var(--text-secondary)]">{t('states.loading')}</p>
          )}
        </div>

        {/* Operating Base Controls */}
        <div className="space-y-2 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold text-[var(--text-primary)]">
              {t('airports.basesSectionTitle')}
            </span>
            <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
              {t('airports.establishFeeLabel')}:{' '}
              {formatDecimalCentsString(world.settings.baseEstablishmentCostCents, locale)} ·{' '}
              {t('airports.extraOverheadValue', {
                amount: formatDecimalCentsString(world.settings.extraBaseWeeklyOverheadCents, locale),
              })}
            </span>
          </div>

          {notice && (
            <div
              data-testid="airport-modal-base-notice"
              className="rounded border border-[var(--status-positive)]/50 bg-[var(--status-positive)]/12 px-2.5 py-1.5 text-[#A7DFBF]"
            >
              {notice}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            {!isPlayerBase ? (
              <button
                type="button"
                data-testid="airport-modal-establish-base-btn"
                disabled={submitMutation.isPending || establishDisabledReason !== null}
                onClick={() => {
                  void handleBaseCommand('EstablishBase');
                }}
                className="at-accent-outline rounded-[4px] border px-3 py-1.5 text-xs font-semibold disabled:cursor-not-allowed disabled:opacity-50"
              >
                {submitMutation.isPending
                  ? t('airports.establishingBase')
                  : t('airports.establishBaseAction')}
              </button>
            ) : (
              <button
                type="button"
                data-testid="airport-modal-close-base-btn"
                disabled={submitMutation.isPending || closeDisabledReason !== null}
                onClick={() => {
                  void handleBaseCommand('CloseBase');
                }}
                className="rounded-[4px] border border-[var(--status-negative)]/60 bg-[var(--status-negative)]/14 px-3 py-1.5 text-xs font-semibold text-[#F4B6B6] hover:bg-[var(--status-negative)]/22 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {submitMutation.isPending
                  ? t('airports.closingBase')
                  : t('airports.closeBaseAction')}
              </button>
            )}
            {(establishDisabledReason || closeDisabledReason) && (
              <span className="text-[11px] text-[#EDD49F]">
                {!isPlayerBase ? establishDisabledReason : closeDisabledReason}
              </span>
            )}
          </div>
        </div>

        {/* Connected Geographic Pairs Summary */}
        <div
          data-testid="airport-modal-connected-pairs"
          className="space-y-2 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold text-[var(--text-primary)]">
              {t('airportModal.connectedPairsTitle', { count: connectedSummary.total })}
            </span>
            <span className="text-[11px] text-[var(--text-secondary)]">
              {t('airportModal.connectedPairsBreakdown', {
                own: connectedSummary.ownCommitted,
                queued: connectedSummary.ownQueued,
                partner: connectedSummary.partner,
                rival: connectedSummary.rival,
              })}
            </span>
          </div>

          {connectedSummary.interactivePairs.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {connectedSummary.interactivePairs.map((item) => (
                <button
                  key={item.pairKey}
                  type="button"
                  data-testid={`airport-modal-pair-chip-${item.otherIata}`}
                  onClick={() => {
                    onOpenPair(airport.id, item.otherAirportId);
                  }}
                  className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 font-mono text-[11px] text-[var(--text-primary)] hover:border-[var(--accent-border)] hover:bg-[var(--bg-surface-hover)]"
                >
                  <span className="text-[var(--accent)]">{airport.iataCode}</span>
                  <span className="text-[var(--text-secondary)]">↔</span>
                  <span>{item.otherIata}</span>
                  {item.kind === 'queued' && (
                    <span className="text-[9px] text-[var(--accent)]">
                      ({t('map.relQueuedOwn')})
                    </span>
                  )}
                </button>
              ))}
            </div>
          ) : (
            <p className="text-[11px] text-[var(--text-secondary)]">
              {t('airportModal.noOwnOrPartnerPairs')}
            </p>
          )}
        </div>
      </div>

      {/* Footer Actions */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-3">
        <button
          type="button"
          data-testid="airport-modal-compare-market-btn"
          onClick={() => {
            onCompareInMarket(airport.id);
          }}
          className="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
        >
          {t('airportModal.compareInMarketAction')}
        </button>

        <button
          type="button"
          data-testid="airport-modal-create-service-btn"
          onClick={() => {
            onCreateService(airport.id);
          }}
          className="at-accent-btn rounded-[5px] px-4 py-1.5 text-xs font-semibold transition"
        >
          {t('airportModal.createServiceAction')}
        </button>
      </div>
    </GameDialog>
  );
}

export function AirportModal(props: AirportModalProps) {
  if (!props.open || !props.airportId) {
    return null;
  }
  return <AirportModalInner {...props} airportId={props.airportId} />;
}
