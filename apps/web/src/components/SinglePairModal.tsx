import {
  asBatchId,
  asCommandId,
  asSimMinute,
  asUtcOffsetMinutes,
  type AirportId,
  type CommandBatch,
  type ForecastResponse,
  type RoutePairFlightPattern,
  type RoutePairServiceSummary,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ApiClientError,
  getTrackedPlanQueueRevision,
  useFleetQuery,
  useForecastBatchMutation,
  usePlanProjectionQuery,
  useRoutePairDetailQuery,
  useSubmitCommandBatchMutation,
} from '../api/index.js';
import {
  formatAirportLocalTime,
  formatBpsPercent,
  formatClockTimeOfDay,
  formatDecimalCentsString,
  formatDistanceKm,
  formatFixedUtcOffset,
  formatIntegerCount,
  formatWeekNumber,
  parseDecimalBigInt,
  translateApiError,
} from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import { findPendingSchedulePlanForCommittedTail } from '../screens/pendingPlanCompiler.js';
import {
  computeServicesSevenDayCoverage,
  estimateBlockMinutes,
  type AircraftScheduleSnapshotForCoverage,
  type ServiceAircraftAssignmentChip,
  type ServiceSevenDayCoverage,
} from '../screens/scheduleHelpers.js';
import { useAppStore } from '../state/useAppStore.js';
import { resolveSearchAirportName } from './airportSearch.js';
import { AirfieldElevationIcon } from './AirfieldElevationIcon.js';
import { GameDialog } from './GameDialog.js';
import {
  AssignedAircraftChips,
  RouteCoverageStrip,
} from './RouteCoverageStrip.js';
import { StatusBadge } from './UiPrimitives.js';

export interface SinglePairModalProps {
  readonly open: boolean;
  readonly airportAId: AirportId | null;
  readonly airportBId: AirportId | null;
  readonly initialTab?: 'overview' | 'own' | 'partners' | 'competition';
  readonly world: WorldSummaryResponse;
  readonly locale: SupportedLocale;
  readonly onClose: () => void;
  readonly onOpenCreateService: (originId: AirportId, destinationId: AirportId) => void;
  readonly onOpenInSchedule?: (
    originId: AirportId,
    destinationId: AirportId,
    options?: {
      readonly directionFilter?: 'both' | 'A_TO_B' | 'B_TO_A';
      readonly preferredServiceIds?: readonly string[];
    },
  ) => void;
}

interface SinglePairModalInnerProps
  extends Omit<SinglePairModalProps, 'open' | 'airportAId' | 'airportBId'> {
  readonly airportAId: AirportId;
  readonly airportBId: AirportId;
}

type PairTabId = 'overview' | 'own' | 'partners' | 'competition';
type PairDirectionFilter = 'both' | 'A_TO_B' | 'B_TO_A';

const DAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;

function parseDollarsToCents(raw: string): bigint | null {
  const trimmed = raw.trim();
  if (!/^[0-9]+(\.[0-9]{1,2})?$/.test(trimmed)) return null;
  const [wholeStr, fracStr = ''] = trimmed.split('.');
  const cents = BigInt(wholeStr ?? '0') * 100n + BigInt(fracStr.padEnd(2, '0'));
  return cents > 0n ? cents : null;
}

function computeProfitMarginBps(revenueCents: string, contributionCents: string): number | null {
  const rev = parseDecimalBigInt(revenueCents);
  if (rev <= 0n) return null;
  const contrib = parseDecimalBigInt(contributionCents);
  return Math.round(Number((contrib * 10_000n) / rev));
}

function formatSignedMarginBps(marginBps: number | null, locale: SupportedLocale): string {
  if (marginBps === null) return '—';
  if (marginBps < 0) return `-${formatBpsPercent(-marginBps, locale)}`;
  return formatBpsPercent(marginBps, locale);
}

function SinglePairModalInner({
  airportAId,
  airportBId,
  initialTab = 'overview',
  world,
  locale,
  onClose,
  onOpenCreateService,
  onOpenInSchedule,
}: SinglePairModalInnerProps) {
  const { t } = useTranslation(['common', 'errors']);
  const queryClient = useQueryClient();
  const setLastError = useAppStore((s) => s.setLastError);
  const highlightedRivalIds = useAppStore((s) => s.mapLayerPrefs.highlightedRivalIds);
  const toggleHighlightedRival = useAppStore((s) => s.toggleHighlightedRival);
  const timeFormat = useAppStore((s) => s.timeFormat);
  const openFlightLineEditor = useAppStore((s) => s.openFlightLineEditor);
  const openTailSchedule = useAppStore((s) => s.openTailSchedule);

  const [activeTab, setActiveTab] = useState<PairTabId>(initialTab);
  const [directionFilter, setDirectionFilter] = useState<PairDirectionFilter>('both');
  const [expandedPatterns, setExpandedPatterns] = useState<Readonly<Record<string, boolean>>>({});
  const [fareDrafts, setFareDrafts] = useState<Readonly<Record<string, string>>>({});
  const [fareForecastBySvc, setFareForecastBySvc] = useState<
    Readonly<Record<string, ForecastResponse>>
  >({});
  const [notice, setNotice] = useState<string | null>(null);
  const seqRef = useRef(1);

  const detailQuery = useRoutePairDetailQuery(
    world.worldId,
    world.stateVersion,
    world.planQueueRevision ?? 0,
    airportAId,
    airportBId,
    true,
  );
  const fleetQuery = useFleetQuery(world.worldId, world.stateVersion);
  const planProjectionQuery = usePlanProjectionQuery(
    world.worldId,
    world.stateVersion,
    world.planQueueRevision ?? 0,
  );
  const forecastMutation = useForecastBatchMutation(world.worldId);
  const submitMutation = useSubmitCommandBatchMutation(world.worldId);

  const detail = detailQuery.data ?? null;

  const ownCoverageByServiceId = useMemo<ReadonlyMap<string, ServiceSevenDayCoverage>>(() => {
    if (!detail) return new Map<string, ServiceSevenDayCoverage>();
    const pairAirportMap = new Map([
      [detail.airportA.id, detail.airportA],
      [detail.airportB.id, detail.airportB],
    ]);
    const pendingPlans = planProjectionQuery.data?.pendingPlans ?? [];
    const fleet = (fleetQuery.data?.fleet ?? []).filter((ac) => ac.lifecycle !== 'sold');
    const plannedFleet = planProjectionQuery.data?.plannedFleet ?? [];
    const snapshots: AircraftScheduleSnapshotForCoverage[] = [];

    for (const ac of fleet) {
      const pendingMatch = findPendingSchedulePlanForCommittedTail(ac.id, pendingPlans);
      const latestRev =
        ac.pendingRevisions[ac.pendingRevisions.length - 1] ?? ac.activeRevision;
      snapshots.push({
        chipKey: ac.id,
        kind: 'committed',
        aircraftId: ac.id,
        label: ac.id,
        isQueued: Boolean(pendingMatch),
        rotations: pendingMatch ? pendingMatch.rotations : (latestRev?.rotations ?? []),
      });
    }
    for (const pf of plannedFleet) {
      snapshots.push({
        chipKey: `planned:${pf.planningKey}`,
        kind: 'planned',
        planningKey: pf.planningKey,
        batchRef: pf.batchRef,
        label: pf.batchRef,
        isQueued: true,
        rotations: pf.plannedScheduleRevision?.rotations ?? [],
      });
    }

    const estBlock = estimateBlockMinutes(detail.distanceMeters, 830);
    const ownSvcs = detail.services.filter((s) => s.relationship === 'own');
    const blockBySvc = new Map(ownSvcs.map((s) => [s.serviceId, estBlock] as const));

    return computeServicesSevenDayCoverage({
      services: ownSvcs.map((s) => ({
        id: s.serviceId,
        originId: s.originId,
        destinationId: s.destinationId,
      })),
      aircraftSchedules: snapshots,
      airportById: pairAirportMap,
      blockMinutesByServiceId: blockBySvc,
      fallbackBlockMinutes: estBlock,
    });
  }, [
    detail,
    fleetQuery.data?.fleet,
    planProjectionQuery.data?.pendingPlans,
    planProjectionQuery.data?.plannedFleet,
  ]);

  const handleSelectChip = (chip: ServiceAircraftAssignmentChip) => {
    const targetId =
      chip.kind === 'planned' && chip.planningKey
        ? `planned:${chip.planningKey}`
        : (chip.aircraftId ?? '');
    if (!targetId) return;
    openTailSchedule(targetId);
    onClose();
  };

  const filteredPatterns = useMemo(() => {
    if (!detail) return [];
    return detail.patterns.filter(
      (p) => directionFilter === 'both' || p.direction === directionFilter,
    );
  }, [detail, directionFilter]);

  const filteredServices = useMemo(() => {
    if (!detail) return [];
    return detail.services.filter(
      (s) => directionFilter === 'both' || s.direction === directionFilter,
    );
  }, [detail, directionFilter]);

  const activeCorridorSummary = useMemo(() => {
    if (!detail?.corridorSummary) return null;
    if (directionFilter === 'A_TO_B') return detail.corridorSummary.aToB;
    if (directionFilter === 'B_TO_A') return detail.corridorSummary.bToA;
    return detail.corridorSummary.both;
  }, [detail, directionFilter]);

  const ownPatterns = useMemo(
    () => filteredPatterns.filter((p) => p.relationship === 'own'),
    [filteredPatterns],
  );
  const ownServices = useMemo(
    () => filteredServices.filter((s) => s.relationship === 'own'),
    [filteredServices],
  );
  const partnerPatterns = useMemo(
    () => filteredPatterns.filter((p) => p.relationship === 'partner'),
    [filteredPatterns],
  );
  const rivalPatterns = useMemo(
    () => filteredPatterns.filter((p) => p.relationship === 'rival'),
    [filteredPatterns],
  );

  const togglePatternExpand = (patternKey: string) => {
    setExpandedPatterns((prev) => ({ ...prev, [patternKey]: !prev[patternKey] }));
  };

  const buildFareUpdateBatch = (svc: RoutePairServiceSummary, fareCents: bigint): CommandBatch => {
    const seq = seqRef.current;
    seqRef.current += 1;
    const suffix = `pair-fare-${String(world.stateVersion)}-${String(seq)}`;
    return {
      id: asBatchId(`batch-${suffix}`),
      commands: [
        {
          id: asCommandId(`cmd-${suffix}`),
          worldId: world.worldId,
          airlineId: world.playerAirlineId,
          expectedVersion: world.stateVersion,
          command: {
            kind: 'UpsertService',
            serviceId: svc.serviceId,
            originId: svc.originId,
            destinationId: svc.destinationId,
            fareCents: Number(fareCents),
            ...(svc.maxBoardedPassengers !== null
              ? { maxBoardedPassengers: svc.maxBoardedPassengers }
              : {}),
          },
        },
      ],
    };
  };

  const handleForecastFare = async (svc: RoutePairServiceSummary) => {
    setLastError(null);
    setNotice(null);
    const rawDollars = fareDrafts[svc.serviceId] ?? (Number(svc.fareCents) / 100).toFixed(2);
    const cents = parseDollarsToCents(rawDollars);
    if (cents === null) {
      setLastError({ code: 'INVALID_INPUT', message: t('common:pairModal.invalidFareInput') });
      return;
    }
    try {
      const batch = buildFareUpdateBatch(svc, cents);
      const expectedQueueRevision = getTrackedPlanQueueRevision(
        queryClient,
        world.worldId,
        world.stateVersion,
        planProjectionQuery.data?.planQueueRevision ?? world.planQueueRevision ?? 0,
      );
      const res = await forecastMutation.mutateAsync({
        batch,
        expectedQueueRevision,
      });
      setFareForecastBySvc((prev) => ({ ...prev, [svc.serviceId]: res }));
    } catch (err) {
      if (err instanceof ApiClientError) {
        setLastError(err.toEnvelopeError());
      } else {
        setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
      }
    }
  };

  const handleQueueFareUpdate = async (svc: RoutePairServiceSummary) => {
    setLastError(null);
    setNotice(null);
    const rawDollars = fareDrafts[svc.serviceId] ?? (Number(svc.fareCents) / 100).toFixed(2);
    const cents = parseDollarsToCents(rawDollars);
    if (cents === null) {
      setLastError({ code: 'INVALID_INPUT', message: t('common:pairModal.invalidFareInput') });
      return;
    }
    try {
      const batch = buildFareUpdateBatch(svc, cents);
      const expectedQueueRevision = getTrackedPlanQueueRevision(
        queryClient,
        world.worldId,
        world.stateVersion,
        planProjectionQuery.data?.planQueueRevision ?? world.planQueueRevision ?? 0,
      );
      const receipt = await submitMutation.mutateAsync({
        batch,
        expectedQueueRevision,
      });
      setNotice(
        t('common:fleet.batchQueuedNotice', {
          batchId: receipt.batchId,
          status: t(`common:batchStatus.${receipt.status}`),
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

  const handleDiscontinueService = async (svc: RoutePairServiceSummary) => {
    if (!detail) return;
    setLastError(null);
    setNotice(null);
    const seq = seqRef.current;
    seqRef.current += 1;
    const suffix = `pair-cancel-${String(world.stateVersion)}-${String(seq)}`;
    try {
      const expectedQueueRevision = getTrackedPlanQueueRevision(
        queryClient,
        world.worldId,
        world.stateVersion,
        planProjectionQuery.data?.planQueueRevision ?? world.planQueueRevision ?? 0,
      );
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
                kind: 'CancelService',
                serviceId: svc.serviceId,
                effectiveFromMinute: detail.nextBoundaryMinute + 10_080,
              },
            },
          ],
        },
        expectedQueueRevision,
      });
      setNotice(
        t('common:fleet.batchQueuedNotice', {
          batchId: receipt.batchId,
          status: t(`common:batchStatus.${receipt.status}`),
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

  const renderPatternList = (patterns: readonly RoutePairFlightPattern[], showHighlightToggle = false) => {
    if (!detail) return null;
    if (patterns.length === 0) {
      return (
        <p data-testid="pair-patterns-empty" className="py-3 text-xs text-[var(--text-secondary)]">
          {t('common:pairModal.noFlightsInView')}
        </p>
      );
    }

    return (
      <div className="space-y-2" data-testid="pair-patterns-list">
        {patterns.map((pat) => {
          const isExpanded = Boolean(expandedPatterns[pat.patternKey]);
          const origAp = pat.originId === detail.airportAId ? detail.airportA : detail.airportB;
          const destAp = pat.destinationId === detail.airportAId ? detail.airportA : detail.airportB;
          const daysText = pat.operatingDays
            .map((d) => t(`common:time.daysShort.${DAY_KEYS[d] ?? 'mon'}`))
            .join(' ');
          const dayOffsetLabel =
            pat.localArrivalDayOffset > 0
              ? ` (+${String(pat.localArrivalDayOffset)}d)`
              : pat.localArrivalDayOffset < 0
                ? ` (${String(pat.localArrivalDayOffset)}d)`
                : '';
          const isHighlighted = highlightedRivalIds.includes(pat.airlineId);

          return (
            <div
              key={pat.patternKey}
              data-testid={`pair-pattern-${pat.serviceId}`}
              className="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-semibold text-[var(--text-primary)]">{pat.airlineName}</span>
                    <span className="font-mono font-semibold text-[var(--accent)]">
                      {origAp.iataCode} → {destAp.iataCode}
                    </span>
                    <StatusBadge
                      tone={pat.source === 'queued' ? 'info' : pat.relationship === 'own' ? 'success' : pat.relationship === 'partner' ? 'info' : 'warning'}
                      label={
                        pat.source === 'queued'
                          ? t('common:map.relQueuedOwn')
                          : pat.relationship === 'own'
                            ? t('common:map.relOwn')
                            : pat.relationship === 'partner'
                              ? t('common:map.relPartner')
                              : t('common:map.relRival')
                      }
                    />
                    <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                      {pat.aircraftTypeId}
                    </span>
                    {pat.aircraftId && (
                      <span className="rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--accent)]">
                        {pat.aircraftId}
                      </span>
                    )}
                    {pat.plannedAircraft && (
                      <span className="rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--accent)]">
                        {pat.plannedAircraft.batchRef} ({t('common:routesPortfolio.statusQueued')})
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[var(--text-secondary)]">
                    <span className="font-mono text-[var(--text-primary)] tabular-nums">
                      {formatClockTimeOfDay(pat.localDepartureMinuteOfDay, timeFormat)} →{' '}
                      {formatClockTimeOfDay(pat.localArrivalMinuteOfDay, timeFormat)}
                      {dayOffsetLabel}
                    </span>
                    <span>{daysText}</span>
                    <span className="font-mono tabular-nums">
                      {pat.weeklyFrequency}×/wk · {pat.capacity} {t('common:pairModal.seatsUnit')} (
                      {formatIntegerCount(pat.weeklyFrequency * pat.capacity, locale)}{' '}
                      {t('common:pairModal.seatsPerWeekShort')})
                    </span>
                    <span className="font-mono tabular-nums">
                      {formatDecimalCentsString(pat.fareCents, locale)}
                    </span>
                    {pat.maxBoardedPassengers !== null && (
                      <span className="text-[#EDD49F]">
                        {t('common:pairModal.boardingCapInline', { cap: pat.maxBoardedPassengers })}
                      </span>
                    )}
                    {pat.effectiveFromMinute !== null && (
                      <span>
                        {t('common:pairModal.effectiveWeekInline', {
                          week: formatWeekNumber(pat.effectiveFromMinute),
                        })}
                      </span>
                    )}
                  </div>

                  {(pat.lastWeekTraffic || (pat.relationship === 'own' && pat.ownLastWeekFinancials)) && (
                    <div
                      data-testid={`pair-pattern-traffic-${pat.serviceId}`}
                      className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[var(--text-secondary)]"
                    >
                      {pat.lastWeekTraffic && (
                        <span>
                          {t('common:pairModal.lastWeekTrafficInline', {
                            boarded: formatIntegerCount(pat.lastWeekTraffic.boardedPassengers, locale),
                            offered: formatIntegerCount(pat.lastWeekTraffic.offeredSeats, locale),
                            lf: formatBpsPercent(pat.lastWeekTraffic.loadFactorBps, locale),
                          })}
                        </span>
                      )}
                      {pat.relationship === 'own' && pat.ownLastWeekFinancials && (() => {
                        const fin = pat.ownLastWeekFinancials;
                        const marginBps = computeProfitMarginBps(
                          fin.legRevenueCents,
                          fin.legContributionCents,
                        );
                        const contribBig = parseDecimalBigInt(fin.legContributionCents);
                        return (
                          <span className="flex flex-wrap items-center gap-x-2.5 font-mono tabular-nums">
                            <span className="text-[var(--text-primary)]">
                              {t('common:pairModal.incomeInline', {
                                amount: formatDecimalCentsString(fin.legRevenueCents, locale),
                              })}
                            </span>
                            <span className="text-[var(--text-secondary)]">
                              {t('common:pairModal.costInline', {
                                amount: formatDecimalCentsString(fin.legOperatingCostCents, locale),
                              })}
                            </span>
                            <span
                              className={
                                contribBig < 0n ? 'text-[#FCA5A5]' : 'text-[#A7DFBF]'
                              }
                            >
                              {t('common:pairModal.profitInline', {
                                amount: formatDecimalCentsString(fin.legContributionCents, locale),
                              })}
                            </span>
                            <span className="text-[var(--text-secondary)]">
                              {t('common:pairModal.marginInline', {
                                margin: formatSignedMarginBps(marginBps, locale),
                              })}
                            </span>
                          </span>
                        );
                      })()}
                    </div>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  {showHighlightToggle && pat.relationship === 'rival' && (
                    <button
                      type="button"
                      data-testid={`pair-toggle-highlight-${pat.airlineId}`}
                      onClick={() => {
                        toggleHighlightedRival(pat.airlineId);
                      }}
                      className={`rounded border px-2 py-1 text-[11px] font-medium ${
                        isHighlighted
                          ? 'at-accent-outline'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      {isHighlighted
                        ? t('common:pairModal.unhighlightOnMapAction')
                        : t('common:pairModal.highlightOnMapAction')}
                    </button>
                  )}

                  <button
                    type="button"
                    data-testid={`pair-expand-occ-${pat.serviceId}`}
                    aria-expanded={isExpanded}
                    onClick={() => {
                      togglePatternExpand(pat.patternKey);
                    }}
                    className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
                  >
                    {isExpanded
                      ? t('common:pairModal.hideOccurrencesAction')
                      : t('common:pairModal.showOccurrencesAction', {
                          count: pat.occurrences.length,
                        })}
                  </button>
                </div>
              </div>

              {isExpanded && (
                <div className="mt-2.5 overflow-x-auto border-t border-[var(--border-subtle)] pt-2">
                  <table className="w-full text-left text-[11px]">
                    <thead className="text-[var(--text-secondary)]">
                      <tr>
                        <th className="py-1 pr-2">{t('common:pairModal.colDeparture')}</th>
                        <th className="py-1 pr-2">{t('common:pairModal.colArrival')}</th>
                        <th className="py-1 pr-2">{t('common:pairModal.colCapacity')}</th>
                        {pat.relationship === 'own' && (
                          <th className="py-1 pr-2">{t('common:pairModal.colBooked')}</th>
                        )}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-subtle)]/50">
                      {pat.occurrences.map((occ) => (
                        <tr key={occ.id}>
                          <td className="py-1 pr-2 font-mono text-[var(--text-primary)] tabular-nums">
                            {
                              formatAirportLocalTime(
                                asSimMinute(occ.departureMinute),
                                asUtcOffsetMinutes(origAp.utcOffsetMinutes),
                                locale,
                                timeFormat,
                              ).formatted
                            }
                          </td>
                          <td className="py-1 pr-2 font-mono text-[var(--text-primary)] tabular-nums">
                            {
                              formatAirportLocalTime(
                                asSimMinute(occ.arrivalMinute),
                                asUtcOffsetMinutes(destAp.utcOffsetMinutes),
                                locale,
                                timeFormat,
                              ).formatted
                            }
                          </td>
                          <td className="py-1 pr-2 font-mono tabular-nums">{occ.capacity}</td>
                          {pat.relationship === 'own' && (
                            <td className="py-1 pr-2 font-mono tabular-nums">
                              {occ.reservedSeats ?? 0}
                              {occ.frozen ? ` · ${t('common:pairModal.frozenTag')}` : ''}
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          );
        })}
      </div>
    );
  };

  return (
    <GameDialog
      open
      titleId="single-pair-modal-title"
      testId="single-pair-modal"
      maxWidthClass="max-w-3xl"
      onClose={onClose}
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3.5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2
              id="single-pair-modal-title"
              data-testid="single-pair-modal-heading"
              className="font-mono text-lg font-bold text-[var(--text-primary)]"
            >
              <span className="text-[var(--accent)]">
                {detail?.airportA.iataCode ?? airportAId}
              </span>
              <span className="mx-1.5 text-[var(--text-secondary)]">↔</span>
              <span>{detail?.airportB.iataCode ?? airportBId}</span>
            </h2>
            {detail && (
              <StatusBadge
                tone="neutral"
                label={formatDistanceKm(detail.distanceMeters, locale)}
              />
            )}
            {detail && (
              <span className="text-xs text-[var(--text-secondary)]">
                {t('common:pairModal.headerTotals', {
                  airlines: detail.totals.airlineCount,
                  flights: detail.totals.weeklyCommittedFlights + detail.totals.weeklyQueuedOwnFlights,
                })}
              </span>
            )}
          </div>
          {detail && (
            <p className="mt-0.5 truncate text-xs text-[var(--text-secondary)]">
              {resolveSearchAirportName(detail.airportA, locale)} ({detail.airportA.city}) ↔{' '}
              {resolveSearchAirportName(detail.airportB, locale)} ({detail.airportB.city})
            </p>
          )}
        </div>

        <button
          type="button"
          data-testid="single-pair-modal-close-btn"
          aria-label={t('common:saves.closeAction')}
          onClick={onClose}
          className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]"
        >
          ✕
        </button>
      </div>

      {/* Direction Filter & Tabs */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-2 text-xs">
        <div role="tablist" aria-label={t('common:pairModal.tabsAria')} className="flex flex-wrap gap-1">
          {(
            [
              { id: 'overview', label: t('common:pairModal.tabOverview') },
              {
                id: 'own',
                label: `${t('common:pairModal.tabMyFlights')} (${String(ownPatterns.length > 0 ? ownPatterns.length : ownServices.length)})`,
              },
              { id: 'partners', label: `${t('common:pairModal.tabPartners')} (${String(partnerPatterns.length)})` },
              { id: 'competition', label: `${t('common:pairModal.tabCompetition')} (${String(rivalPatterns.length)})` },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              data-testid={`pair-tab-${tab.id}`}
              onClick={() => {
                setActiveTab(tab.id);
              }}
              className={`rounded-[4px] px-2.5 py-1 text-xs font-medium transition ${
                activeTab === tab.id
                  ? 'at-accent-btn font-semibold'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {detail && (
          <div
            role="group"
            aria-label={t('common:pairModal.directionFilterAria')}
            className="flex overflow-hidden rounded border border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[11px]"
          >
            <button
              type="button"
              data-testid="pair-direction-both"
              aria-pressed={directionFilter === 'both'}
              onClick={() => {
                setDirectionFilter('both');
              }}
              className={`px-2 py-1 font-medium ${
                directionFilter === 'both'
                  ? 'at-accent-btn font-semibold'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              {t('common:pairModal.directionBoth')}
            </button>
            <button
              type="button"
              data-testid="pair-direction-ab"
              aria-pressed={directionFilter === 'A_TO_B'}
              onClick={() => {
                setDirectionFilter('A_TO_B');
              }}
              className={`border-l border-[var(--border-subtle)] px-2 py-1 font-mono font-medium ${
                directionFilter === 'A_TO_B'
                  ? 'at-accent-btn font-semibold'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              {detail.airportA.iataCode} → {detail.airportB.iataCode}
            </button>
            <button
              type="button"
              data-testid="pair-direction-ba"
              aria-pressed={directionFilter === 'B_TO_A'}
              onClick={() => {
                setDirectionFilter('B_TO_A');
              }}
              className={`border-l border-[var(--border-subtle)] px-2 py-1 font-mono font-medium ${
                directionFilter === 'B_TO_A'
                  ? 'at-accent-btn font-semibold'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              {detail.airportB.iataCode} → {detail.airportA.iataCode}
            </button>
          </div>
        )}
      </div>

      {/* Scrollable Body */}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-4 text-xs">
        {notice && (
          <div
            data-testid="single-pair-notice"
            className="rounded border border-[var(--status-positive)]/50 bg-[var(--status-positive)]/12 px-3 py-2 text-[#A7DFBF]"
          >
            {notice}
          </div>
        )}

        {detailQuery.isLoading ? (
          <p className="py-4 text-xs text-[var(--text-secondary)]">{t('common:states.loading')}</p>
        ) : detailQuery.isError || !detail ? (
          <p className="py-4 text-xs text-[#F4B6B6]">{t('common:states.error')}</p>
        ) : (
          <>
            {activeTab === 'overview' && (
              <div className="space-y-3" data-testid="pair-overview-panel">
                {/* All Airlines on Pair: Total Corridor Summary + Per-Airline Breakdown */}
                {activeCorridorSummary && (
                  <div
                    data-testid="pair-corridor-summary"
                    className="space-y-2.5 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="text-xs font-semibold text-[var(--text-primary)]">
                        {t('common:pairModal.allAirlinesSummaryTitle')}
                      </h3>
                      <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
                        {t('common:pairModal.weeklyDemandInline', {
                          demand: formatIntegerCount(activeCorridorSummary.weeklyOdDemand, locale),
                        })}
                      </span>
                    </div>

                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 text-[11px]">
                      <div className="rounded border border-[var(--border-subtle)]/70 bg-[var(--bg-surface)] px-2.5 py-1.5">
                        <div className="text-[10px] text-[var(--text-secondary)]">
                          {t('common:pairModal.metricActiveAirlines')}
                        </div>
                        <div className="font-mono text-xs font-semibold text-[var(--text-primary)] tabular-nums">
                          {activeCorridorSummary.activeAirlines}
                        </div>
                      </div>
                      <div className="rounded border border-[var(--border-subtle)]/70 bg-[var(--bg-surface)] px-2.5 py-1.5">
                        <div className="text-[10px] text-[var(--text-secondary)]">
                          {t('common:pairModal.metricFlightsPerWeek')}
                        </div>
                        <div className="font-mono text-xs font-semibold text-[var(--text-primary)] tabular-nums">
                          {activeCorridorSummary.weeklyFlights}×/wk
                        </div>
                      </div>
                      <div className="rounded border border-[var(--border-subtle)]/70 bg-[var(--bg-surface)] px-2.5 py-1.5">
                        <div className="text-[10px] text-[var(--text-secondary)]">
                          {t('common:pairModal.metricWeeklyCapacity')}
                        </div>
                        <div className="font-mono text-xs font-semibold text-[var(--text-primary)] tabular-nums">
                          {formatIntegerCount(activeCorridorSummary.weeklySeatCapacity, locale)}{' '}
                          <span className="text-[10px] font-normal text-[var(--text-secondary)]">
                            {t('common:pairModal.seatsPerWeekShort')}
                          </span>
                        </div>
                      </div>
                      <div className="rounded border border-[var(--border-subtle)]/70 bg-[var(--bg-surface)] px-2.5 py-1.5">
                        <div className="text-[10px] text-[var(--text-secondary)]">
                          {t('common:pairModal.metricPassengerLoad')}
                        </div>
                        <div className="font-mono text-xs font-semibold text-[var(--text-primary)] tabular-nums">
                          {activeCorridorSummary.lastWeekBoardedPassengers !== null &&
                          activeCorridorSummary.lastWeekOfferedSeats !== null
                            ? `${formatIntegerCount(activeCorridorSummary.lastWeekBoardedPassengers, locale)} (${formatBpsPercent(activeCorridorSummary.lastWeekLoadFactorBps, locale)})`
                            : '—'}
                        </div>
                      </div>
                    </div>

                    {activeCorridorSummary.byAirline.length > 0 && (
                      <div className="overflow-x-auto">
                        <table
                          data-testid="pair-airline-breakdown-table"
                          className="w-full text-left text-[11px]"
                        >
                          <thead className="border-b border-[var(--border-subtle)]/70 text-[10px] text-[var(--text-muted)]">
                            <tr>
                              <th className="py-1 pr-2 font-medium">
                                {t('common:pairModal.colAirline')}
                              </th>
                              <th className="py-1 px-2 text-right font-medium">
                                {t('common:pairModal.metricFlightsPerWeek')}
                              </th>
                              <th className="py-1 px-2 text-right font-medium">
                                {t('common:pairModal.metricWeeklyCapacity')}
                              </th>
                              <th className="py-1 px-2 text-right font-medium">
                                {t('common:pairModal.metricCapacityShare')}
                              </th>
                              <th className="py-1 px-2 text-right font-medium">
                                {t('common:pairModal.metricPassengerLoad')}
                              </th>
                              <th className="py-1 pl-2 text-right font-medium">
                                {t('common:pairModal.metricMarketShare')}
                              </th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-[var(--border-subtle)]/40 font-mono tabular-nums">
                            {activeCorridorSummary.byAirline.map((row) => (
                              <tr key={row.airlineId} data-testid={`pair-airline-row-${row.airlineId}`}>
                                <td className="py-1.5 pr-2 font-sans">
                                  <div className="flex items-center gap-1.5">
                                    <span className="truncate font-medium text-[var(--text-primary)]">
                                      {row.airlineName}
                                    </span>
                                    <StatusBadge
                                      tone={
                                        row.relationship === 'own'
                                          ? 'success'
                                          : row.relationship === 'partner'
                                            ? 'info'
                                            : 'neutral'
                                      }
                                      label={
                                        row.relationship === 'own'
                                          ? t('common:map.relOwn')
                                          : row.relationship === 'partner'
                                            ? t('common:map.relPartner')
                                            : t('common:map.relRival')
                                      }
                                    />
                                  </div>
                                </td>
                                <td className="py-1.5 px-2 text-right text-[var(--text-primary)]">
                                  {row.weeklyFlights}×/wk
                                </td>
                                <td className="py-1.5 px-2 text-right text-[var(--text-primary)]">
                                  {formatIntegerCount(row.weeklySeatCapacity, locale)}
                                </td>
                                <td className="py-1.5 px-2 text-right text-[var(--text-secondary)]">
                                  {row.capacityShareBps !== null
                                    ? formatBpsPercent(row.capacityShareBps, locale)
                                    : '—'}
                                </td>
                                <td className="py-1.5 px-2 text-right text-[var(--text-secondary)]">
                                  {row.lastWeekBoardedPassengers !== null &&
                                  row.lastWeekOfferedSeats !== null
                                    ? `${formatIntegerCount(row.lastWeekBoardedPassengers, locale)} (${formatBpsPercent(row.lastWeekLoadFactorBps, locale)})`
                                    : '—'}
                                </td>
                                <td className="py-1.5 pl-2 text-right text-[var(--text-primary)]">
                                  {row.odMarketShareBps !== null
                                    ? formatBpsPercent(row.odMarketShareBps, locale)
                                    : '—'}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                )}

                {/* My Flights on Pair: Own Summary Card (Capacity, Load, Market Share, Income, Cost, Profit, Margin) */}
                {activeCorridorSummary &&
                  (detail.totals.ownAirlineActive ||
                    activeCorridorSummary.ownSummary.weeklyFlights > 0 ||
                    activeCorridorSummary.ownSummary.lastWeekRevenueCents !== null) && (
                    <div
                      data-testid="pair-own-summary-card"
                      className="space-y-2 rounded-[5px] border border-[var(--accent-border)] bg-[var(--accent-soft)]/25 p-3"
                    >
                      <h3 className="text-xs font-semibold text-[var(--text-primary)]">
                        {t('common:pairModal.ownSummaryTitle')}
                      </h3>
                      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 text-[11px]">
                        <div className="rounded border border-[var(--border-subtle)]/70 bg-[var(--bg-surface)] px-2.5 py-1.5">
                          <div className="text-[10px] text-[var(--text-secondary)]">
                            {t('common:pairModal.metricFlightsAndCapacity')}
                          </div>
                          <div className="font-mono text-xs font-semibold text-[var(--text-primary)] tabular-nums">
                            {activeCorridorSummary.ownSummary.weeklyFlights}×/wk ·{' '}
                            {formatIntegerCount(
                              activeCorridorSummary.ownSummary.weeklySeatCapacity,
                              locale,
                            )}{' '}
                            {t('common:pairModal.seatsPerWeekShort')}
                          </div>
                        </div>
                        <div className="rounded border border-[var(--border-subtle)]/70 bg-[var(--bg-surface)] px-2.5 py-1.5">
                          <div className="text-[10px] text-[var(--text-secondary)]">
                            {t('common:pairModal.metricPassengerLoad')}
                          </div>
                          <div className="font-mono text-xs font-semibold text-[var(--text-primary)] tabular-nums">
                            {activeCorridorSummary.ownSummary.lastWeekBoardedPassengers !== null &&
                            activeCorridorSummary.ownSummary.lastWeekOfferedSeats !== null
                              ? `${formatIntegerCount(activeCorridorSummary.ownSummary.lastWeekBoardedPassengers, locale)} / ${formatIntegerCount(activeCorridorSummary.ownSummary.lastWeekOfferedSeats, locale)} (${formatBpsPercent(activeCorridorSummary.ownSummary.lastWeekLoadFactorBps, locale)})`
                              : '—'}
                          </div>
                        </div>
                        <div className="rounded border border-[var(--border-subtle)]/70 bg-[var(--bg-surface)] px-2.5 py-1.5">
                          <div className="text-[10px] text-[var(--text-secondary)]">
                            {t('common:pairModal.metricMyMarketShare')}
                          </div>
                          <div className="font-mono text-xs font-semibold text-[var(--text-primary)] tabular-nums">
                            {activeCorridorSummary.ownSummary.odMarketShareBps !== null
                              ? formatBpsPercent(
                                  activeCorridorSummary.ownSummary.odMarketShareBps,
                                  locale,
                                )
                              : '—'}{' '}
                            <span className="text-[10px] font-normal text-[var(--text-secondary)]">
                              (
                              {t('common:pairModal.capShareInline', {
                                share:
                                  activeCorridorSummary.ownSummary.capacityShareBps !== null
                                    ? formatBpsPercent(
                                        activeCorridorSummary.ownSummary.capacityShareBps,
                                        locale,
                                      )
                                    : '—',
                              })}
                              )
                            </span>
                          </div>
                        </div>
                        <div className="rounded border border-[var(--border-subtle)]/70 bg-[var(--bg-surface)] px-2.5 py-1.5">
                          <div className="text-[10px] text-[var(--text-secondary)]">
                            {t('common:pairModal.metricIncome')}
                          </div>
                          <div className="font-mono text-xs font-semibold text-[var(--text-primary)] tabular-nums">
                            {activeCorridorSummary.ownSummary.lastWeekRevenueCents !== null
                              ? formatDecimalCentsString(
                                  activeCorridorSummary.ownSummary.lastWeekRevenueCents,
                                  locale,
                                )
                              : '—'}
                          </div>
                        </div>
                        <div className="rounded border border-[var(--border-subtle)]/70 bg-[var(--bg-surface)] px-2.5 py-1.5">
                          <div className="text-[10px] text-[var(--text-secondary)]">
                            {t('common:pairModal.metricOperatingCost')}
                          </div>
                          <div className="font-mono text-xs font-semibold text-[var(--text-primary)] tabular-nums">
                            {activeCorridorSummary.ownSummary.lastWeekOperatingCostCents !== null
                              ? formatDecimalCentsString(
                                  activeCorridorSummary.ownSummary.lastWeekOperatingCostCents,
                                  locale,
                                )
                              : '—'}
                          </div>
                        </div>
                        <div className="rounded border border-[var(--border-subtle)]/70 bg-[var(--bg-surface)] px-2.5 py-1.5">
                          <div className="text-[10px] text-[var(--text-secondary)]">
                            {t('common:pairModal.metricProfit')}
                          </div>
                          <div
                            className={`font-mono text-xs font-semibold tabular-nums ${
                              activeCorridorSummary.ownSummary.lastWeekContributionCents !== null &&
                              parseDecimalBigInt(
                                activeCorridorSummary.ownSummary.lastWeekContributionCents,
                              ) < 0n
                                ? 'text-[#FCA5A5]'
                                : 'text-[#A7DFBF]'
                            }`}
                          >
                            {activeCorridorSummary.ownSummary.lastWeekContributionCents !== null
                              ? formatDecimalCentsString(
                                  activeCorridorSummary.ownSummary.lastWeekContributionCents,
                                  locale,
                                )
                              : '—'}
                          </div>
                        </div>
                        <div className="rounded border border-[var(--border-subtle)]/70 bg-[var(--bg-surface)] px-2.5 py-1.5 sm:col-span-2">
                          <div className="text-[10px] text-[var(--text-secondary)]">
                            {t('common:pairModal.metricProfitMargin')}
                          </div>
                          <div className="font-mono text-xs font-semibold text-[var(--text-primary)] tabular-nums">
                            {formatSignedMarginBps(
                              activeCorridorSummary.ownSummary.lastWeekProfitMarginBps,
                              locale,
                            )}
                          </div>
                        </div>
                      </div>
                    </div>
                  )}

                {/* Directional Demand & Share */}
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {(
                    [
                      {
                        dir: 'A_TO_B' as const,
                        label: `${detail.airportA.iataCode} → ${detail.airportB.iataCode}`,
                        curve: detail.demandAtoB,
                        shares: detail.marketShare.aToB,
                      },
                      {
                        dir: 'B_TO_A' as const,
                        label: `${detail.airportB.iataCode} → ${detail.airportA.iataCode}`,
                        curve: detail.demandBtoA,
                        shares: detail.marketShare.bToA,
                      },
                    ] as const
                  )
                    .filter((item) => directionFilter === 'both' || directionFilter === item.dir)
                    .map((item) => {
                      const offsetText = `UTC${formatFixedUtcOffset(asUtcOffsetMinutes(item.curve.originUtcOffsetMinutes))}`;
                      return (
                        <div
                          key={item.dir}
                          className="space-y-2 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3"
                        >
                          <div className="flex items-center justify-between">
                            <span className="font-mono font-semibold text-[var(--accent)]">
                              {item.label}
                            </span>
                            <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
                              {t('common:pairModal.weeklyDemandInline', {
                                demand: formatIntegerCount(item.curve.weeklyPotentialDemand, locale),
                              })}
                            </span>
                          </div>
                          <div className="text-[10px] text-[var(--text-secondary)]">
                            {t('common:pairModal.originLocalTimeLabel', { offset: offsetText })}
                          </div>

                          <div className="border-t border-[var(--border-subtle)]/70 pt-2">
                            <div className="mb-1 text-[11px] font-medium text-[var(--text-secondary)]">
                              {detail.marketShare.latestWeekIndex !== null
                                ? t('common:pairModal.odShareWeekTitle', {
                                    week: detail.marketShare.latestWeekIndex + 1,
                                  })
                                : t('common:pairModal.odShareUnavailable')}
                            </div>
                            {item.shares.length === 0 ? (
                              <p className="text-[11px] text-[var(--text-muted)]">
                                {t('common:pairModal.noCompletedTripsYet')}
                              </p>
                            ) : (
                              <div className="space-y-1">
                                {item.shares.map((sh) => (
                                  <div
                                    key={sh.airlineId}
                                    className="flex items-center justify-between text-[11px]"
                                  >
                                    <span className="truncate text-[var(--text-primary)]">
                                      {sh.airlineName}
                                    </span>
                                    <span className="font-mono text-[var(--text-secondary)] tabular-nums">
                                      {formatBpsPercent(sh.marketShareBps, locale)}
                                    </span>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                </div>

                {/* Endpoint Airfield Quick Summary */}
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  {[detail.airportA, detail.airportB].map((ap) => (
                    <div
                      key={ap.id}
                      className="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5 text-[11px]"
                    >
                      <div className="flex items-center gap-1.5 font-mono font-semibold text-[var(--text-primary)]">
                        <AirfieldElevationIcon
                          airport={ap}
                          locale={locale}
                          size={13}
                          testId={`pair-airport-elevation-icon-${ap.iataCode}`}
                        />
                        <span>
                          {ap.iataCode} · {ap.city}
                        </span>
                      </div>
                      <div className="mt-1 text-[var(--text-secondary)] tabular-nums">
                        {formatIntegerCount(ap.longestRunwayMeters, locale)} m ·{' '}
                        {formatIntegerCount(ap.elevationMeters, locale)} m · {ap.movementsPerHour}/60m ·{' '}
                        UTC{formatFixedUtcOffset(asUtcOffsetMinutes(ap.utcOffsetMinutes))}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {activeTab === 'own' && (
              <div className="space-y-3" data-testid="pair-own-panel">
                {ownServices.length > 0 && (
                  <div className="space-y-2">
                    <h3 className="text-xs font-semibold text-[var(--text-primary)]">
                      {t('common:pairModal.ownServicesManageTitle')}
                    </h3>
                    {ownServices.map((svc) => {
                      const origAp = svc.originId === detail.airportAId ? detail.airportA : detail.airportB;
                      const destAp = svc.destinationId === detail.airportAId ? detail.airportA : detail.airportB;
                      const draftVal =
                        fareDrafts[svc.serviceId] ?? (Number(svc.fareCents) / 100).toFixed(2);
                      const fc = fareForecastBySvc[svc.serviceId];
                      const cov = ownCoverageByServiceId.get(svc.serviceId);
                      return (
                        <div
                          key={svc.serviceId}
                          data-testid={`pair-own-service-${svc.serviceId}`}
                          className="space-y-2 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-mono font-semibold text-[var(--accent)]">
                                {origAp.iataCode} → {destAp.iataCode}
                              </span>
                              <span className="font-mono text-[11px] text-[var(--text-secondary)]">
                                {svc.serviceId}
                              </span>
                              {svc.isQueuedOnly && (
                                <StatusBadge tone="info" label={t('common:map.relQueuedOwn')} />
                              )}
                              {svc.lifecycle === 'discontinuing' && (
                                <StatusBadge
                                  tone="warning"
                                  label={t('common:lifecycle.discontinuing')}
                                />
                              )}
                            </div>

                            {svc.lifecycle === 'active' && (
                              <div className="flex flex-wrap items-center gap-1.5">
                                <button
                                  type="button"
                                  data-testid={`pair-assign-aircraft-btn-${svc.serviceId}`}
                                  onClick={() => {
                                    openFlightLineEditor({
                                      initialServiceId: svc.serviceId,
                                      initialBaseId: svc.originId,
                                      initialDestinationId: svc.destinationId,
                                      initialStep: 4,
                                    });
                                  }}
                                  className="at-accent-outline rounded border px-2 py-1 text-[11px] font-semibold"
                                >
                                  {t('common:routesPortfolio.assignAircraftAction')}
                                </button>
                                <label className="sr-only" htmlFor={`fare-input-${svc.serviceId}`}>
                                  {t('common:routesPortfolio.colFare')}
                                </label>
                                <input
                                  id={`fare-input-${svc.serviceId}`}
                                  data-testid={`pair-fare-input-${svc.serviceId}`}
                                  type="text"
                                  inputMode="decimal"
                                  value={draftVal}
                                  onChange={(e) => {
                                    setFareDrafts((prev) => ({
                                      ...prev,
                                      [svc.serviceId]: e.target.value,
                                    }));
                                  }}
                                  className="w-20 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 font-mono text-xs text-[var(--text-primary)] tabular-nums"
                                />
                                <button
                                  type="button"
                                  data-testid={`pair-fare-forecast-btn-${svc.serviceId}`}
                                  disabled={forecastMutation.isPending}
                                  onClick={() => {
                                    void handleForecastFare(svc);
                                  }}
                                  className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
                                >
                                  {t('common:pairModal.forecastAction')}
                                </button>
                                <button
                                  type="button"
                                  data-testid={`pair-fare-queue-btn-${svc.serviceId}`}
                                  disabled={submitMutation.isPending}
                                  onClick={() => {
                                    void handleQueueFareUpdate(svc);
                                  }}
                                  className="at-accent-btn rounded px-2.5 py-1 text-[11px] font-semibold"
                                >
                                  {t('common:pairModal.queueFareAction')}
                                </button>
                                {!svc.isQueuedOnly && (
                                  <button
                                    type="button"
                                    data-testid={`pair-discontinue-btn-${svc.serviceId}`}
                                    disabled={submitMutation.isPending}
                                    onClick={() => {
                                      void handleDiscontinueService(svc);
                                    }}
                                    className="rounded border border-[var(--status-negative)]/60 bg-[var(--status-negative)]/12 px-2 py-1 text-[11px] text-[#F4B6B6] hover:bg-[var(--status-negative)]/22"
                                  >
                                    {t('common:routesPortfolio.discontinueAction')}
                                  </button>
                                )}
                              </div>
                            )}
                          </div>

                          {/* Per-Service Capacity, Load & Own Financials */}
                          <div
                            data-testid={`pair-own-service-metrics-${svc.serviceId}`}
                            className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[var(--text-secondary)] font-mono tabular-nums"
                          >
                            <span>
                              {svc.weeklyFrequency}×/wk ·{' '}
                              {formatIntegerCount(svc.weeklySeatCapacity ?? 0, locale)}{' '}
                              {t('common:pairModal.seatsPerWeekShort')}
                            </span>
                            {svc.lastWeekTraffic ? (
                              <span>
                                {t('common:pairModal.lastWeekTrafficInline', {
                                  boarded: formatIntegerCount(
                                    svc.lastWeekTraffic.boardedPassengers,
                                    locale,
                                  ),
                                  offered: formatIntegerCount(
                                    svc.lastWeekTraffic.offeredSeats,
                                    locale,
                                  ),
                                  lf: formatBpsPercent(svc.lastWeekTraffic.loadFactorBps, locale),
                                })}
                              </span>
                            ) : (
                              <span>{t('common:pairModal.noCompletedTripsYet')}</span>
                            )}
                            {svc.ownLastWeekFinancials && (() => {
                              const fin = svc.ownLastWeekFinancials;
                              const marginBps = computeProfitMarginBps(
                                fin.legRevenueCents,
                                fin.legContributionCents,
                              );
                              const contribBig = parseDecimalBigInt(fin.legContributionCents);
                              return (
                                <>
                                  <span className="text-[var(--text-primary)]">
                                    {t('common:pairModal.incomeInline', {
                                      amount: formatDecimalCentsString(fin.legRevenueCents, locale),
                                    })}
                                  </span>
                                  <span>
                                    {t('common:pairModal.costInline', {
                                      amount: formatDecimalCentsString(
                                        fin.legOperatingCostCents,
                                        locale,
                                      ),
                                    })}
                                  </span>
                                  <span
                                    className={
                                      contribBig < 0n ? 'text-[#FCA5A5]' : 'text-[#A7DFBF]'
                                    }
                                  >
                                    {t('common:pairModal.profitInline', {
                                      amount: formatDecimalCentsString(
                                        fin.legContributionCents,
                                        locale,
                                      ),
                                    })}
                                  </span>
                                  <span>
                                    {t('common:pairModal.marginInline', {
                                      margin: formatSignedMarginBps(marginBps, locale),
                                    })}
                                  </span>
                                </>
                              );
                            })()}
                          </div>

                          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)]/60 pt-2">
                            <RouteCoverageStrip
                              serviceId={svc.serviceId}
                              dayCounts={cov?.dayCounts ?? [0, 0, 0, 0, 0, 0, 0]}
                              totalWeeklyFrequency={cov?.totalWeeklyFrequency ?? svc.weeklyFrequency}
                              originUtcOffsetMinutes={origAp.utcOffsetMinutes}
                              testIdPrefix="pair-coverage"
                            />
                            <AssignedAircraftChips
                              serviceId={svc.serviceId}
                              chips={cov?.assignedAircraft ?? []}
                              onSelectChip={(chip) => {
                                handleSelectChip(chip);
                              }}
                            />
                          </div>

                          {fc && (
                            <div
                              data-testid={`pair-fare-forecast-result-${svc.serviceId}`}
                              className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11px]"
                            >
                              {fc.valid ? (
                                <span className="text-[#A7DFBF]">
                                  {t('common:pairModal.forecastPreviewValid', {
                                    pax: formatIntegerCount(fc.totals.estimatedPassengers, locale),
                                    contrib: formatDecimalCentsString(
                                      fc.totals.estimatedContributionCents,
                                      locale,
                                    ),
                                  })}
                                </span>
                              ) : (
                                <span className="text-[#F4B6B6]">
                                  {fc.conflicts[0]
                                    ? translateApiError(t, fc.conflicts[0], locale)
                                    : t('common:states.error')}
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {renderPatternList(ownPatterns, false)}
              </div>
            )}

            {activeTab === 'partners' && (
              <div className="space-y-2" data-testid="pair-partners-panel">
                <p className="text-[11px] text-[var(--text-secondary)]">
                  {t('common:pairModal.readOnlyPublicNotice')}
                </p>
                {renderPatternList(partnerPatterns, false)}
              </div>
            )}

            {activeTab === 'competition' && (
              <div className="space-y-2" data-testid="pair-competition-panel">
                <p className="text-[11px] text-[var(--text-secondary)]">
                  {t('common:pairModal.readOnlyPublicNotice')}
                </p>
                {renderPatternList(rivalPatterns, true)}
              </div>
            )}
          </>
        )}
      </div>

      {/* Footer */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-3">
        <button
          type="button"
          data-testid="single-pair-create-service-btn"
          onClick={() => {
            onOpenCreateService(airportAId, airportBId);
          }}
          className="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
        >
          {t('common:airportModal.createServiceAction')}
        </button>

        <button
          type="button"
          data-testid="single-pair-open-schedule-btn"
          onClick={() => {
            const preferredServiceIds = ownServices.map((s) => s.serviceId);
            if (onOpenInSchedule) {
              onOpenInSchedule(airportAId, airportBId, {
                directionFilter,
                preferredServiceIds,
              });
            } else {
              openFlightLineEditor({
                initialServiceId: preferredServiceIds[0] ?? null,
                initialBaseId: airportAId,
                initialDestinationId: airportBId,
                initialStep: 1,
              });
              onClose();
            }
          }}
          className="at-accent-btn rounded-[5px] px-4 py-1.5 text-xs font-semibold transition"
        >
          {t('common:pairModal.openInScheduleAction')}
        </button>
      </div>
    </GameDialog>
  );
}

export function SinglePairModal(props: SinglePairModalProps) {
  if (!props.open || !props.airportAId || !props.airportBId) {
    return null;
  }
  return (
    <SinglePairModalInner
      {...props}
      airportAId={props.airportAId}
      airportBId={props.airportBId}
    />
  );
}
