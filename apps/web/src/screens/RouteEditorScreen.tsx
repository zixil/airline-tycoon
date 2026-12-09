import {
  MINUTES_PER_WEEK,
  asAircraftTypeId,
  asBatchId,
  asCommandId,
  asRevisionId,
  asServiceId,
  asSimMinute,
  asThroughServiceId,
  asUtcOffsetMinutes,
  type AircraftRef,
  type CommandBatch,
  type CommandEnvelope,
  type ForecastResponse,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import type { EChartsCoreOption } from 'echarts';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ApiClientError,
  useAirportsQuery,
  useFleetQuery,
  useForecastBatchMutation,
  useRoutesQuery,
  useSubmitCommandBatchMutation,
} from '../api/index.js';
import { EChartPanel } from '../components/EChartPanel.js';
import { MetricTile, PanelCard, StatusBadge } from '../components/UiPrimitives.js';
import {
  formatAirportLocalTime,
  formatBpsPercent,
  formatDecimalCentsString,
  formatDistanceKm,
  formatIntegerCount,
  translateApiError,
} from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import {
  useAppStore,
  type DayPatternKind,
  type TimeLockMode,
} from '../state/useAppStore.js';
import {
  buildRoundTripRotations,
  computeGanttLayout,
  computeUtcDepartureMinuteFromLock,
  estimateBlockMinutes,
  estimateDistanceMeters,
  estimateReferenceFareCents,
  proposeAutoSpacedSchedule,
  resolveActiveDaysOfWeek,
  type AutoSpaceProposal,
} from './scheduleHelpers.js';

export interface RouteEditorScreenProps {
  readonly world: WorldSummaryResponse;
  readonly locale: SupportedLocale;
}

const DAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;

let routeCmdSeq = 1;
function createRouteSuffix(version: number): string {
  const n = routeCmdSeq;
  routeCmdSeq += 1;
  return `${String(version)}-${String(n)}`;
}

export function RouteEditorScreen({ world, locale }: RouteEditorScreenProps) {
  const { t } = useTranslation(['common', 'errors']);
  const draft = useAppStore((s) => s.routeEditorDraft);
  const patchDraft = useAppStore((s) => s.patchRouteEditorDraft);
  const setLastError = useAppStore((s) => s.setLastError);

  const [forecast, setForecast] = useState<ForecastResponse | null>(null);
  const [proposal, setProposal] = useState<AutoSpaceProposal | null>(null);
  const [submitNotice, setSubmitNotice] = useState<string | null>(null);

  const airportsQuery = useAirportsQuery(world.worldId, world.stateVersion);
  const fleetQuery = useFleetQuery(world.worldId, world.stateVersion);
  const routesQuery = useRoutesQuery(world.worldId, world.stateVersion, 'own');

  const forecastMutation = useForecastBatchMutation(world.worldId);
  const submitMutation = useSubmitCommandBatchMutation(world.worldId);

  const airports = useMemo(() => airportsQuery.data?.airports ?? [], [airportsQuery.data?.airports]);
  const aircraftTypes = useMemo(() => fleetQuery.data?.aircraftTypes ?? [], [fleetQuery.data?.aircraftTypes]);
  const ownedFleet = useMemo(
    () => (fleetQuery.data?.fleet ?? []).filter((ac) => ac.lifecycle !== 'sold'),
    [fleetQuery.data?.fleet],
  );

  const selectedAircraft = useMemo(() => {
    if (draft.assignmentMode !== 'existing') return null;
    return ownedFleet.find((a) => a.id === draft.aircraftId) ?? ownedFleet[0] ?? null;
  }, [draft.aircraftId, draft.assignmentMode, ownedFleet]);

  const effectiveAircraftType = useMemo(() => {
    const typeId =
      draft.assignmentMode === 'existing'
        ? (selectedAircraft?.typeId ?? draft.buyTypeId)
        : draft.buyTypeId;
    return aircraftTypes.find((at) => at.id === typeId) ?? aircraftTypes[0] ?? null;
  }, [aircraftTypes, draft.assignmentMode, draft.buyTypeId, selectedAircraft]);

  const originAirport = useMemo(() => {
    const targetId =
      draft.assignmentMode === 'existing' && selectedAircraft
        ? selectedAircraft.maintenanceBaseId
        : draft.originId || world.player.homeAirportId;
    return airports.find((a) => a.id === targetId) ?? airports[0] ?? null;
  }, [airports, draft.assignmentMode, draft.originId, selectedAircraft, world.player.homeAirportId]);

  const destinationAirport = useMemo(() => {
    const found = airports.find((a) => a.id === draft.destinationId);
    if (found && found.id !== originAirport?.id) return found;
    return airports.find((a) => a.id !== originAirport?.id) ?? airports[0] ?? null;
  }, [airports, draft.destinationId, originAirport]);

  const distanceMeters = useMemo(() => {
    if (!originAirport || !destinationAirport) return 1_000_000;
    return estimateDistanceMeters(originAirport, destinationAirport);
  }, [originAirport, destinationAirport]);

  const blockMinutes = useMemo(() => {
    return estimateBlockMinutes(distanceMeters, effectiveAircraftType?.cruiseKmh ?? 820);
  }, [distanceMeters, effectiveAircraftType]);

  const referenceFareCents = useMemo(() => estimateReferenceFareCents(distanceMeters), [distanceMeters]);
  const minTurnaround = effectiveAircraftType?.turnaroundMinutes ?? 45;
  const effectiveDwell = Math.max(minTurnaround, draft.dwellMinutes);

  const nextBoundary = fleetQuery.data?.nextBoundaryMinute ?? world.simMinute;
  const earliestUnfrozen = selectedAircraft?.earliestUnfrozenTransitionMinute ?? nextBoundary;
  const defaultSafeEffective = Math.max(nextBoundary, earliestUnfrozen);
  const resolvedEffectiveMinute =
    draft.effectiveFromMinute.trim().length > 0 && Number.isFinite(Number(draft.effectiveFromMinute))
      ? Math.max(0, Math.floor(Number(draft.effectiveFromMinute)))
      : defaultSafeEffective;

  const activeDays = useMemo(
    () => resolveActiveDaysOfWeek(draft.dayPattern, draft.customDays),
    [draft.customDays, draft.dayPattern],
  );

  const aircraftRef: AircraftRef = useMemo(() => {
    if (draft.assignmentMode === 'existing' && selectedAircraft) {
      return { aircraftId: selectedAircraft.id };
    }
    return { batchRef: draft.buyBatchRef.trim() || 'new-ac-1' };
  }, [draft.assignmentMode, draft.buyBatchRef, selectedAircraft]);

  const draftRotations = useMemo(() => {
    if (!originAirport || !destinationAirport) return [];
    return buildRoundTripRotations({
      aircraftRef,
      outboundServiceId: draft.outboundServiceId.trim() || 'SVC_OUT_1',
      returnServiceId: draft.returnServiceId.trim() || 'SVC_RET_1',
      daysOfWeek: activeDays,
      lockedLocalHour: draft.lockedLocalHour,
      lockedLocalMinute: draft.lockedLocalMinute,
      lockMode: draft.lockMode,
      originUtcOffsetMinutes: originAirport.utcOffsetMinutes,
      destinationUtcOffsetMinutes: destinationAirport.utcOffsetMinutes,
      blockMinutes,
      dwellMinutes: effectiveDwell,
      rotationPrefix: 'ROT',
    });
  }, [
    activeDays,
    aircraftRef,
    blockMinutes,
    destinationAirport,
    draft.lockMode,
    draft.lockedLocalHour,
    draft.lockedLocalMinute,
    draft.outboundServiceId,
    draft.returnServiceId,
    effectiveDwell,
    originAirport,
  ]);

  const ganttLayout = useMemo(() => {
    const outId = draft.outboundServiceId.trim() || 'SVC_OUT_1';
    const retId = draft.returnServiceId.trim() || 'SVC_RET_1';
    const origCode = originAirport?.iataCode ?? 'ORG';
    const destCode = destinationAirport?.iataCode ?? 'DST';
    return computeGanttLayout({
      rotations: draftRotations,
      blockMinutesByServiceId: new Map([
        [outId, blockMinutes],
        [retId, blockMinutes],
      ]),
      labelByServiceId: new Map([
        [outId, `${origCode}→${destCode}`],
        [retId, `${destCode}→${origCode}`],
      ]),
      fallbackBlockMinutes: blockMinutes,
      minTurnaroundMinutes: minTurnaround,
    });
  }, [
    blockMinutes,
    destinationAirport?.iataCode,
    draft.outboundServiceId,
    draft.returnServiceId,
    draftRotations,
    minTurnaround,
    originAirport?.iataCode,
  ]);

  // Derived local times for the first active day (shows rollover badges clearly!)
  const derivedSampleTimes = useMemo(() => {
    if (!originAirport || !destinationAirport) return null;
    const firstDay = activeDays[0] ?? 0;
    const depUtc = computeUtcDepartureMinuteFromLock({
      localDayIndex: firstDay,
      lockedLocalHour: draft.lockedLocalHour,
      lockedLocalMinute: draft.lockedLocalMinute,
      lockMode: draft.lockMode,
      originUtcOffsetMinutes: originAirport.utcOffsetMinutes,
      destinationUtcOffsetMinutes: destinationAirport.utcOffsetMinutes,
      blockMinutes,
    });
    const arrUtc = depUtc + blockMinutes;
    const retDepUtc = arrUtc + effectiveDwell;
    const retArrUtc = retDepUtc + blockMinutes;
    return {
      dep: formatAirportLocalTime(
        asSimMinute(depUtc),
        asUtcOffsetMinutes(originAirport.utcOffsetMinutes),
        locale,
      ).formatted,
      arr: formatAirportLocalTime(
        asSimMinute(arrUtc),
        asUtcOffsetMinutes(destinationAirport.utcOffsetMinutes),
        locale,
      ).formatted,
      retDep: formatAirportLocalTime(
        asSimMinute(retDepUtc),
        asUtcOffsetMinutes(destinationAirport.utcOffsetMinutes),
        locale,
      ).formatted,
      retArr: formatAirportLocalTime(
        asSimMinute(retArrUtc),
        asUtcOffsetMinutes(originAirport.utcOffsetMinutes),
        locale,
      ).formatted,
    };
  }, [
    activeDays,
    blockMinutes,
    destinationAirport,
    draft.lockMode,
    draft.lockedLocalHour,
    draft.lockedLocalMinute,
    effectiveDwell,
    locale,
    originAirport,
  ]);

  const nextSuffix = () => createRouteSuffix(world.stateVersion);

  const buildAtomicRouteBatch = (tag: string): CommandBatch | null => {
    if (!originAirport || !destinationAirport) return null;
    const outId = asServiceId(draft.outboundServiceId.trim() || 'SVC_OUT_1');
    const retId = asServiceId(draft.returnServiceId.trim() || 'SVC_RET_1');
    const fareCents = Math.max(100, Math.round((Number(draft.fareDollars) || 145) * 100));
    const commands: CommandEnvelope[] = [];

    if (draft.assignmentMode === 'buy_and_schedule') {
      commands.push({
        id: asCommandId(`cmd-${tag}-buy`),
        worldId: world.worldId,
        airlineId: world.playerAirlineId,
        expectedVersion: world.stateVersion,
        command: {
          kind: 'BuyAircraft',
          ref: draft.buyBatchRef.trim() || 'new-ac-1',
          typeId: asAircraftTypeId(effectiveAircraftType?.id ?? draft.buyTypeId),
          baseId: originAirport.id,
        },
      });
    } else if (!selectedAircraft) {
      setLastError({
        code: 'INVALID_INPUT',
        message: t('common:routes.noAircraftHint'),
      });
      return null;
    }

    commands.push(
      {
        id: asCommandId(`cmd-${tag}-svc-out`),
        worldId: world.worldId,
        airlineId: world.playerAirlineId,
        expectedVersion: world.stateVersion,
        command: {
          kind: 'UpsertService',
          serviceId: outId,
          originId: originAirport.id,
          destinationId: destinationAirport.id,
          fareCents,
        },
      },
      {
        id: asCommandId(`cmd-${tag}-svc-ret`),
        worldId: world.worldId,
        airlineId: world.playerAirlineId,
        expectedVersion: world.stateVersion,
        command: {
          kind: 'UpsertService',
          serviceId: retId,
          originId: destinationAirport.id,
          destinationId: originAirport.id,
          fareCents,
        },
      },
      {
        id: asCommandId(`cmd-${tag}-sched`),
        worldId: world.worldId,
        airlineId: world.playerAirlineId,
        expectedVersion: world.stateVersion,
        command: {
          kind: 'SetAircraftSchedule',
          aircraft: aircraftRef,
          revision: {
            revisionId: asRevisionId(`rev-${tag}`),
            effectiveFromMinute: resolvedEffectiveMinute,
            rotations: [...draftRotations],
          },
        },
      },
    );

    return {
      id: asBatchId(`batch-${tag}`),
      commands,
    };
  };

  const handleProposeAutoSpace = () => {
    if (!originAirport || !destinationAirport || !effectiveAircraftType) return;
    const prop = proposeAutoSpacedSchedule({
      existingRotations: selectedAircraft?.activeRevision?.rotations ?? [],
      aircraftRef,
      aircraftType: effectiveAircraftType,
      origin: originAirport,
      destination: destinationAirport,
      outboundServiceId: draft.outboundServiceId.trim() || 'SVC_OUT_1',
      returnServiceId: draft.returnServiceId.trim() || 'SVC_RET_1',
      dwellMinutes: effectiveDwell,
      blockMinutesByServiceId: new Map(),
    });
    setProposal(prop);
  };

  const handleApplyProposal = () => {
    if (!proposal) return;
    patchDraft({
      dayPattern: proposal.proposedDayPattern,
      customDays: proposal.proposedCustomDays,
      lockMode: 'departure',
      lockedLocalHour: proposal.proposedLocalHour,
      lockedLocalMinute: proposal.proposedLocalMinute,
    });
    setProposal(null);
  };

  const handlePreviewForecast = async () => {
    setLastError(null);
    setSubmitNotice(null);
    const batch = buildAtomicRouteBatch(`fc-${nextSuffix()}`);
    if (!batch) return;
    try {
      const res = await forecastMutation.mutateAsync(batch);
      setForecast(res);
      const firstTransition = res.earliestSafeTransitions[0];
      if (firstTransition && draft.effectiveFromMinute.trim().length === 0) {
        const safeMin = Math.max(res.nextBoundaryMinute, firstTransition.earliestUnfrozenTransitionMinute);
        patchDraft({ effectiveFromMinute: String(safeMin) });
      }
    } catch (err) {
      if (err instanceof ApiClientError) {
        setLastError(err.toEnvelopeError());
      } else {
        setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
      }
    }
  };

  const handleSubmitBatch = async () => {
    setLastError(null);
    setSubmitNotice(null);
    const batch = buildAtomicRouteBatch(`rt-${nextSuffix()}`);
    if (!batch) return;
    try {
      const receipt = await submitMutation.mutateAsync(batch);
      setSubmitNotice(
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

  const handleCancelService = async (serviceId: string) => {
    setLastError(null);
    setSubmitNotice(null);
    const suffix = nextSuffix();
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
              serviceId: asServiceId(serviceId),
              effectiveFromMinute: defaultSafeEffective + MINUTES_PER_WEEK,
            },
          },
        ],
      });
      setSubmitNotice(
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

  const handleUpsertThroughService = async () => {
    setLastError(null);
    setSubmitNotice(null);
    if (!draft.throughLeg1Id || !draft.throughLeg2Id) return;
    const suffix = nextSuffix();
    try {
      const receipt = await submitMutation.mutateAsync({
        id: asBatchId(`batch-thru-${suffix}`),
        commands: [
          {
            id: asCommandId(`cmd-thru-${suffix}`),
            worldId: world.worldId,
            airlineId: world.playerAirlineId,
            expectedVersion: world.stateVersion,
            command: {
              kind: 'UpsertThroughService',
              throughServiceId: asThroughServiceId(draft.throughServiceId.trim() || 'THRU_1'),
              legServiceIds: [asServiceId(draft.throughLeg1Id), asServiceId(draft.throughLeg2Id)],
              fareCents: Math.max(100, Math.round((Number(draft.throughFareDollars) || 260) * 100)),
            },
          },
        ],
      });
      setSubmitNotice(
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

  const handleCancelThroughService = async (throughServiceId: string) => {
    setLastError(null);
    setSubmitNotice(null);
    const suffix = nextSuffix();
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
              throughServiceId: asThroughServiceId(throughServiceId),
              effectiveFromMinute: defaultSafeEffective,
            },
          },
        ],
      });
      setSubmitNotice(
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

  const demandChartOption: EChartsCoreOption | null = useMemo(() => {
    const curve = forecast?.local24hDemandCurves[0];
    if (!curve) return null;
    const hours = curve.hourly.map((h) => `${String(h.localHour).padStart(2, '0')}:00`);
    return {
      tooltip: { trigger: 'axis' },
      legend: { textStyle: { color: '#cbd5e1', fontSize: 11 }, top: 4 },
      grid: { left: 48, right: 16, top: 34, bottom: 28 },
      xAxis: {
        type: 'category',
        data: hours,
        axisLabel: { color: '#94a3b8', fontSize: 10 },
      },
      yAxis: {
        type: 'value',
        axisLabel: { color: '#94a3b8', fontSize: 10 },
        splitLine: { lineStyle: { color: '#1e293b' } },
      },
      series: [
        {
          name: 'Leisure',
          type: 'bar',
          stack: 'dem',
          itemStyle: { color: '#38bdf8' },
          data: curve.hourly.map((h) => Number(h.leisureDemand)),
        },
        {
          name: 'Business',
          type: 'bar',
          stack: 'dem',
          itemStyle: { color: '#f59e0b' },
          data: curve.hourly.map((h) => Number(h.businessDemand)),
        },
        {
          name: 'Premium',
          type: 'bar',
          stack: 'dem',
          itemStyle: { color: '#a855f7' },
          data: curve.hourly.map((h) => Number(h.premiumDemand)),
        },
      ],
    };
  }, [forecast]);

  const slotChartOption: EChartsCoreOption | null = useMemo(() => {
    const curve = forecast?.airportSlotCurves[0];
    if (!curve) return null;
    const hours = curve.hourly.map((h) => `${String(h.localHour).padStart(2, '0')}:00`);
    return {
      tooltip: { trigger: 'axis' },
      legend: { textStyle: { color: '#cbd5e1', fontSize: 11 }, top: 4 },
      grid: { left: 44, right: 16, top: 34, bottom: 28 },
      xAxis: {
        type: 'category',
        data: hours,
        axisLabel: { color: '#94a3b8', fontSize: 10 },
      },
      yAxis: {
        type: 'value',
        axisLabel: { color: '#94a3b8', fontSize: 10 },
        splitLine: { lineStyle: { color: '#1e293b' } },
      },
      series: [
        {
          name: '60m Peak',
          type: 'line',
          smooth: true,
          itemStyle: { color: '#38bdf8' },
          data: curve.hourly.map((h) => h.peak60MinMovements),
        },
        {
          name: '15m Peak',
          type: 'line',
          smooth: true,
          itemStyle: { color: '#fb7185' },
          data: curve.hourly.map((h) => h.peak15MinMovements),
        },
        {
          name: 'Proposed',
          type: 'bar',
          itemStyle: { color: '#34d399' },
          data: curve.hourly.map((h) => h.proposedMovements),
        },
      ],
    };
  }, [forecast]);

  const ownServices = routesQuery.data?.services ?? [];
  const ownThrough = routesQuery.data?.throughServices ?? [];

  return (
    <div className="space-y-4" data-testid="route-editor-screen">
      {submitNotice && (
        <div
          data-testid="route-batch-notice"
          className="rounded-lg border border-emerald-700/60 bg-emerald-950/50 px-3 py-2 text-xs text-emerald-200"
        >
          {submitNotice}
        </div>
      )}

      <PanelCard title={t('common:routes.title')}>
        <div className="grid gap-3 md:grid-cols-3">
          <div>
            <label htmlFor="route-assign-mode" className="block text-xs text-slate-300">
              {t('common:routes.assignmentModeLabel')}
            </label>
            <select
              id="route-assign-mode"
              data-testid="route-assign-mode"
              value={draft.assignmentMode}
              onChange={(e) => {
                patchDraft({ assignmentMode: e.target.value as 'existing' | 'buy_and_schedule' });
              }}
              className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100"
            >
              <option value="existing">{t('common:routes.modeExisting')}</option>
              <option value="buy_and_schedule">{t('common:routes.modeBuyAndSchedule')}</option>
            </select>
          </div>

          {draft.assignmentMode === 'existing' ? (
            <div>
              <label htmlFor="route-aircraft-select" className="block text-xs text-slate-300">
                {t('common:routes.aircraftLabel')}
              </label>
              <select
                id="route-aircraft-select"
                data-testid="route-aircraft-select"
                value={selectedAircraft?.id ?? ''}
                onChange={(e) => {
                  const chosen = ownedFleet.find((a) => a.id === e.target.value);
                  patchDraft({
                    aircraftId: e.target.value,
                    ...(chosen ? { originId: chosen.maintenanceBaseId } : {}),
                  });
                }}
                className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100"
              >
                {ownedFleet.length === 0 && <option value="">{t('common:states.empty')}</option>}
                {ownedFleet.map((ac) => (
                  <option key={ac.id} value={ac.id}>
                    {ac.id} ({ac.typeId} · {ac.maintenanceBaseId})
                  </option>
                ))}
              </select>
              {ownedFleet.length === 0 && (
                <p className="mt-1 text-[11px] text-amber-300">{t('common:routes.noAircraftHint')}</p>
              )}
            </div>
          ) : (
            <>
              <div>
                <label htmlFor="route-buy-type" className="block text-xs text-slate-300">
                  {t('common:routes.buyTypeLabel')}
                </label>
                <select
                  id="route-buy-type"
                  data-testid="route-buy-type"
                  value={draft.buyTypeId}
                  onChange={(e) => {
                    patchDraft({ buyTypeId: e.target.value });
                  }}
                  className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100"
                >
                  {aircraftTypes.map((at) => (
                    <option key={at.id} value={at.id}>
                      {at.modelCode} ({at.economySeats}s · {formatDecimalCentsString(at.purchasePriceCents, locale)})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="route-batch-ref" className="block text-xs text-slate-300">
                  {t('common:routes.buyBatchRefLabel')}
                </label>
                <input
                  id="route-batch-ref"
                  type="text"
                  value={draft.buyBatchRef}
                  onChange={(e) => {
                    patchDraft({ buyBatchRef: e.target.value });
                  }}
                  className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100"
                />
              </div>
            </>
          )}

          <div>
            <label htmlFor="route-origin" className="block text-xs text-slate-300">
              {t('common:routes.originLabel')}
            </label>
            <select
              id="route-origin"
              data-testid="route-origin"
              disabled={draft.assignmentMode === 'existing' && selectedAircraft !== null}
              value={originAirport?.id ?? ''}
              onChange={(e) => {
                patchDraft({ originId: e.target.value });
              }}
              className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100 disabled:opacity-70"
            >
              {airports.map((ap) => (
                <option key={ap.id} value={ap.id}>
                  {ap.iataCode} — {ap.name}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="route-destination" className="block text-xs text-slate-300">
              {t('common:routes.destinationLabel')}
            </label>
            <select
              id="route-destination"
              data-testid="route-destination"
              value={destinationAirport?.id ?? ''}
              onChange={(e) => {
                patchDraft({ destinationId: e.target.value });
              }}
              className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100"
            >
              {airports
                .filter((ap) => ap.id !== originAirport?.id)
                .map((ap) => (
                  <option key={ap.id} value={ap.id}>
                    {ap.iataCode} — {ap.name} ({ap.region})
                  </option>
                ))}
            </select>
          </div>

          <div>
            <label htmlFor="route-fare" className="block text-xs text-slate-300">
              {t('common:routes.fareDollarsLabel')}
            </label>
            <input
              id="route-fare"
              data-testid="route-fare"
              type="number"
              min={10}
              step={5}
              value={draft.fareDollars}
              onChange={(e) => {
                patchDraft({ fareDollars: e.target.value });
              }}
              className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100"
            />
          </div>

          <div>
            <label htmlFor="route-out-id" className="block text-xs text-slate-300">
              {t('common:routes.outboundServiceIdLabel')}
            </label>
            <input
              id="route-out-id"
              data-testid="route-out-id"
              type="text"
              value={draft.outboundServiceId}
              onChange={(e) => {
                patchDraft({ outboundServiceId: e.target.value });
              }}
              className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-slate-100"
            />
          </div>

          <div>
            <label htmlFor="route-ret-id" className="block text-xs text-slate-300">
              {t('common:routes.returnServiceIdLabel')}
            </label>
            <input
              id="route-ret-id"
              data-testid="route-ret-id"
              type="text"
              value={draft.returnServiceId}
              onChange={(e) => {
                patchDraft({ returnServiceId: e.target.value });
              }}
              className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-slate-100"
            />
          </div>
        </div>

        <p className="mt-2 text-xs text-slate-400">
          {t('common:routes.referenceFareHint', {
            fare: formatDecimalCentsString(referenceFareCents, locale),
            distance: formatDistanceKm(distanceMeters, locale),
            block: blockMinutes,
          })}
        </p>

        {/* Local Time Lock + Day Pattern + Dwell + Effective Minute */}
        <div className="mt-4 grid gap-3 border-t border-slate-800 pt-3 md:grid-cols-4">
          <div>
            <label htmlFor="route-lock-mode" className="block text-xs text-slate-300">
              {t('common:routes.lockModeLabel')}
            </label>
            <select
              id="route-lock-mode"
              data-testid="route-lock-mode"
              value={draft.lockMode}
              onChange={(e) => {
                patchDraft({ lockMode: e.target.value as TimeLockMode });
              }}
              className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100"
            >
              <option value="departure">{t('common:routes.lockDeparture')}</option>
              <option value="arrival">{t('common:routes.lockArrival')}</option>
            </select>
          </div>

          <div>
            <label htmlFor="route-locked-hour" className="block text-xs text-slate-300">
              {t('common:routes.lockedTimeLabel')}
            </label>
            <div className="mt-1 flex gap-1.5">
              <input
                id="route-locked-hour"
                data-testid="route-locked-hour"
                type="number"
                min={0}
                max={23}
                value={draft.lockedLocalHour}
                onChange={(e) => {
                  const h = Math.max(0, Math.min(23, Number(e.target.value) || 0));
                  patchDraft({ lockedLocalHour: h });
                }}
                className="w-1/2 rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-xs text-slate-100"
              />
              <input
                id="route-locked-minute"
                aria-label="Locked local minute"
                type="number"
                min={0}
                max={55}
                step={5}
                value={draft.lockedLocalMinute}
                onChange={(e) => {
                  const m = Math.max(0, Math.min(59, Number(e.target.value) || 0));
                  patchDraft({ lockedLocalMinute: m });
                }}
                className="w-1/2 rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-xs text-slate-100"
              />
            </div>
          </div>

          <div>
            <label htmlFor="route-day-pattern" className="block text-xs text-slate-300">
              {t('common:routes.dayPatternLabel')}
            </label>
            <select
              id="route-day-pattern"
              data-testid="route-day-pattern"
              value={draft.dayPattern}
              onChange={(e) => {
                patchDraft({ dayPattern: e.target.value as DayPatternKind });
              }}
              className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100"
            >
              <option value="daily">{t('common:routes.patternDaily')}</option>
              <option value="weekday">{t('common:routes.patternWeekday')}</option>
              <option value="custom">{t('common:routes.patternCustom')}</option>
            </select>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div>
              <label htmlFor="route-dwell" className="block text-xs text-slate-300">
                {t('common:routes.dwellMinutesLabel')}
              </label>
              <input
                id="route-dwell"
                type="number"
                min={minTurnaround}
                max={360}
                value={draft.dwellMinutes}
                onChange={(e) => {
                  patchDraft({ dwellMinutes: Math.max(minTurnaround, Number(e.target.value) || minTurnaround) });
                }}
                className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-xs text-slate-100"
              />
            </div>
            <div>
              <label htmlFor="route-effective-min" className="block text-xs text-slate-300">
                {t('common:routes.effectiveFromLabel')}
              </label>
              <input
                id="route-effective-min"
                data-testid="route-effective-min"
                type="number"
                min={0}
                placeholder={String(defaultSafeEffective)}
                value={draft.effectiveFromMinute}
                onChange={(e) => {
                  patchDraft({ effectiveFromMinute: e.target.value });
                }}
                className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-xs text-slate-100"
              />
            </div>
          </div>
        </div>

        {draft.dayPattern === 'custom' && (
          <div className="mt-2 flex flex-wrap gap-2">
            {DAY_KEYS.map((key, idx) => (
              <label key={key} className="inline-flex items-center gap-1 text-xs text-slate-200">
                <input
                  type="checkbox"
                  checked={draft.customDays[idx] ?? false}
                  onChange={(e) => {
                    const next = [...draft.customDays] as [
                      boolean,
                      boolean,
                      boolean,
                      boolean,
                      boolean,
                      boolean,
                      boolean,
                    ];
                    next[idx] = e.target.checked;
                    patchDraft({ customDays: next });
                  }}
                />
                <span>{t(`common:time.daysShort.${key}`)}</span>
              </label>
            ))}
          </div>
        )}

        {derivedSampleTimes && (
          <p className="mt-2 text-xs text-sky-200" data-testid="derived-times-summary">
            {t('common:routes.derivedTimesSummary', derivedSampleTimes)}
          </p>
        )}
        <p className="mt-1 text-[11px] text-slate-400">
          {t('common:routes.effectiveDefaultHint', {
            minute: defaultSafeEffective,
            unfrozen: earliestUnfrozen,
          })}{' '}
          · {t('common:time.fixedStandardTimeBadge')}
        </p>

        {/* Actions */}
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="route-autospace-btn"
            onClick={handleProposeAutoSpace}
            className="rounded-lg border border-indigo-500/70 bg-indigo-950/60 px-3 py-2 text-xs font-semibold text-indigo-200 hover:bg-indigo-900/70"
          >
            {t('common:routes.autoSpaceAction')}
          </button>
          <button
            type="button"
            data-testid="route-forecast-btn"
            disabled={forecastMutation.isPending}
            onClick={() => {
              void handlePreviewForecast();
            }}
            className="rounded-lg border border-sky-500/70 bg-sky-950/60 px-3 py-2 text-xs font-semibold text-sky-200 hover:bg-sky-900/70 disabled:opacity-50"
          >
            {forecastMutation.isPending ? t('common:routes.forecasting') : t('common:routes.forecastAction')}
          </button>
          <button
            type="button"
            data-testid="route-submit-btn"
            disabled={submitMutation.isPending}
            onClick={() => {
              void handleSubmitBatch();
            }}
            className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
          >
            {submitMutation.isPending ? t('common:routes.submitting') : t('common:routes.submitBatchAction')}
          </button>
        </div>

        {/* Auto-Space Proposal Review Card (never silently applies!) */}
        {proposal && (
          <div
            data-testid="autospace-proposal-card"
            className="mt-3 rounded-lg border border-indigo-600/60 bg-indigo-950/40 p-3 text-xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <strong className="text-indigo-200">{t('common:routes.autoSpaceProposalTitle')}</strong>
              <button
                type="button"
                data-testid="autospace-apply-btn"
                onClick={handleApplyProposal}
                className="rounded bg-indigo-600 px-3 py-1 font-semibold text-white hover:bg-indigo-500"
              >
                {t('common:routes.autoSpaceApplyAction')}
              </button>
            </div>
            <p className="mt-1 text-slate-300">
              {proposal.proposedDayPattern} ({proposal.rotationsPerWeek}x/wk) ·{' '}
              {String(proposal.proposedLocalHour).padStart(2, '0')}:
              {String(proposal.proposedLocalMinute).padStart(2, '0')} ·{' '}
              {t('common:routes.ganttMaintOk', { minutes: proposal.maxBaseMaintenanceGapMinutes })}
            </p>
            <p className="mt-1 text-[11px] text-slate-400">{t('common:routes.autoSpaceNote')}</p>
          </div>
        )}
      </PanelCard>

      {/* Weekly 10,080-Minute Aircraft Gantt Timeline */}
      <PanelCard
        title={t('common:routes.ganttTitle')}
        testId="aircraft-gantt-panel"
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge
              tone={ganttLayout.meetsMaintenanceRequirement ? 'success' : 'danger'}
              label={
                ganttLayout.meetsMaintenanceRequirement
                  ? t('common:routes.ganttMaintOk', { minutes: ganttLayout.maxBaseMaintenanceGapMinutes })
                  : t('common:routes.ganttMaintFail', { minutes: ganttLayout.maxBaseMaintenanceGapMinutes })
              }
            />
            {ganttLayout.bars.some((b) => b.wrapsWeekBoundary) && (
              <StatusBadge tone="info" label={t('common:routes.ganttWrapBadge')} />
            )}
          </div>
        }
      >
        {ganttLayout.bars.length === 0 ? (
          <p className="text-sm text-slate-400">{t('common:routes.ganttEmpty')}</p>
        ) : (
          <div className="space-y-1.5 overflow-x-auto" data-testid="aircraft-gantt-grid">
            <div className="min-w-[600px]">
              <div className="mb-1 flex items-center text-[10px] text-slate-400">
                <div className="w-14 shrink-0" />
                <div className="flex flex-1 justify-between px-1 font-mono">
                  <span>00:00Z</span>
                  <span>06:00Z</span>
                  <span>12:00Z</span>
                  <span>18:00Z</span>
                  <span>24:00Z</span>
                </div>
              </div>
              {DAY_KEYS.map((dayKey, dayIdx) => {
                const dayBars = ganttLayout.bars.filter((b) => b.dayIndex === dayIdx);
                return (
                  <div key={dayKey} className="mb-1 flex items-center gap-2">
                    <div className="w-12 shrink-0 text-xs font-medium text-slate-300">
                      {t(`common:time.daysShort.${dayKey}`)}
                    </div>
                    <div className="relative h-7 flex-1 overflow-hidden rounded border border-slate-800 bg-slate-950/80">
                      {dayBars.map((bar) => {
                        const leftPct = (bar.startMinOfDay / 1440) * 100;
                        const widthPct = Math.max(0.8, ((bar.endMinOfDay - bar.startMinOfDay) / 1440) * 100);
                        return (
                          <div
                            key={bar.id}
                            title={`${bar.label} (${bar.rotationId})`}
                            className={`absolute top-0.5 bottom-0.5 flex items-center overflow-hidden rounded px-1 text-[10px] font-medium whitespace-nowrap ${
                              bar.kind === 'leg'
                                ? 'bg-sky-600/90 text-white'
                                : 'bg-amber-500/70 text-slate-950'
                            }`}
                            style={{ left: `${leftPct.toFixed(2)}%`, width: `${widthPct.toFixed(2)}%` }}
                          >
                            <span className="truncate">{bar.label}</span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
              <div className="mt-2 flex items-center gap-4 text-[11px] text-slate-400">
                <span className="inline-flex items-center gap-1">
                  <span className="inline-block h-2.5 w-3 rounded bg-sky-600" />
                  {t('common:routes.ganttLegendLeg')}
                </span>
                <span className="inline-flex items-center gap-1">
                  <span className="inline-block h-2.5 w-3 rounded bg-amber-500" />
                  {t('common:routes.ganttLegendTurn')}
                </span>
              </div>
            </div>
          </div>
        )}
      </PanelCard>

      {/* Non-Mutating Live Forecast Preview */}
      {forecast && (
        <PanelCard
          title={t('common:routes.forecastTitle')}
          testId="forecast-preview-panel"
          actions={
            <StatusBadge
              tone={forecast.valid ? 'success' : 'danger'}
              label={
                forecast.valid
                  ? t('common:routes.forecastValidBadge')
                  : t('common:routes.forecastInvalidBadge')
              }
            />
          }
        >
          <p className="mb-3 rounded border border-amber-700/50 bg-amber-950/40 px-3 py-1.5 text-xs text-amber-200" data-testid="forecast-disclaimer">
            ▲ {t('common:forecast.estimateDisclaimer')}
          </p>

          {forecast.conflicts.length > 0 && (
            <ul className="mb-3 space-y-1.5 text-xs text-rose-200" data-testid="forecast-conflicts">
              {forecast.conflicts.map((c, i) => (
                <li
                  key={`${c.code}-${String(i)}`}
                  className="rounded border border-rose-700/60 bg-rose-950/60 px-3 py-2"
                >
                  ✕ {translateApiError(t, { code: c.code, message: c.message, ...(c.details ? { details: c.details } : {}), ...(c.params ? { params: c.params } : {}) }, locale)}
                </li>
              ))}
            </ul>
          )}

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <MetricTile
              label={t('common:routes.forecastPax')}
              value={formatIntegerCount(forecast.totals.estimatedPassengers, locale)}
            />
            <MetricTile
              label={t('common:routes.forecastRev')}
              value={formatDecimalCentsString(forecast.totals.estimatedRevenueCents, locale)}
            />
            <MetricTile
              label={t('common:routes.forecastCost')}
              value={formatDecimalCentsString(forecast.totals.estimatedOperatingCostCents, locale)}
            />
            <MetricTile
              label={t('common:routes.forecastContrib')}
              value={formatDecimalCentsString(forecast.totals.estimatedContributionCents, locale)}
            />
          </div>

          <div className="mt-4 grid gap-4 lg:grid-cols-2">
            {demandChartOption && forecast.local24hDemandCurves[0] && (
              <div>
                <h3 className="mb-1 text-xs font-semibold text-slate-300">
                  {t('common:routes.demandChartTitle', {
                    origin: forecast.local24hDemandCurves[0].originId,
                    dest: forecast.local24hDemandCurves[0].destinationId,
                  })}
                </h3>
                <EChartPanel
                  option={demandChartOption}
                  heightPx={220}
                  ariaLabel={t('common:routes.demandChartTitle', {
                    origin: forecast.local24hDemandCurves[0].originId,
                    dest: forecast.local24hDemandCurves[0].destinationId,
                  })}
                  testId="forecast-demand-chart"
                />
              </div>
            )}
            {slotChartOption && forecast.airportSlotCurves[0] && (
              <div>
                <h3 className="mb-1 text-xs font-semibold text-slate-300">
                  {t('common:routes.slotChartTitle', {
                    iata: forecast.airportSlotCurves[0].iataCode,
                    c60: forecast.airportSlotCurves[0].movementsPerHour,
                    c15: forecast.airportSlotCurves[0].movementsPer15Minutes,
                  })}
                </h3>
                <EChartPanel
                  option={slotChartOption}
                  heightPx={220}
                  ariaLabel={t('common:routes.slotChartTitle', {
                    iata: forecast.airportSlotCurves[0].iataCode,
                    c60: forecast.airportSlotCurves[0].movementsPerHour,
                    c15: forecast.airportSlotCurves[0].movementsPer15Minutes,
                  })}
                  testId="forecast-slot-chart"
                />
              </div>
            )}
          </div>

          {forecast.occurrences.length > 0 && (
            <div className="mt-4 overflow-x-auto">
              <h3 className="mb-2 text-xs font-semibold text-slate-300">{t('common:routes.occTableTitle')}</h3>
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-800 text-slate-400">
                  <tr>
                    <th className="py-1.5 pr-3">{t('common:routes.colOccLeg')}</th>
                    <th className="py-1.5 pr-3">{t('common:routes.colOccLocalDep')}</th>
                    <th className="py-1.5 pr-3">{t('common:routes.colOccPax')}</th>
                    <th className="py-1.5 pr-3">{t('common:routes.colOccLf')}</th>
                    <th className="py-1.5 pr-3">{t('common:routes.colOccRev')}</th>
                    <th className="py-1.5">{t('common:routes.colOccContrib')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60">
                  {forecast.occurrences.slice(0, 14).map((occ) => (
                    <tr key={occ.occurrenceId}>
                      <td className="py-1.5 pr-3 font-mono text-slate-200">
                        {occ.serviceId} ({occ.originId}→{occ.destinationId})
                      </td>
                      <td className="py-1.5 pr-3 font-mono text-slate-300">{occ.departureMinute}m</td>
                      <td className="py-1.5 pr-3 text-slate-200">
                        {occ.estimatedBookedSeats} / {occ.capacity}
                      </td>
                      <td className="py-1.5 pr-3 text-slate-200">
                        {formatBpsPercent(occ.estimatedLoadFactorBps, locale)}
                      </td>
                      <td className="py-1.5 pr-3 text-slate-200">
                        {formatDecimalCentsString(occ.estimatedRevenueCents, locale)}
                      </td>
                      <td className="py-1.5 text-slate-200">
                        {formatDecimalCentsString(occ.estimatedContributionCents, locale)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </PanelCard>
      )}

      {/* Existing Services & Through-Service Editor */}
      <div className="grid gap-4 lg:grid-cols-2">
        <PanelCard title={t('common:routes.existingServicesTitle')}>
          {ownServices.length === 0 ? (
            <p className="text-xs text-slate-400">{t('common:routes.noServices')}</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-800 text-slate-400">
                  <tr>
                    <th className="py-1.5 pr-2">{t('common:airports.colService')}</th>
                    <th className="py-1.5 pr-2">{t('common:airports.colRoute')}</th>
                    <th className="py-1.5 pr-2">{t('common:airports.colFare')}</th>
                    <th className="py-1.5 pr-2">{t('common:airports.colStatus')}</th>
                    <th className="py-1.5">{t('common:fleet.colAction')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60">
                  {ownServices.map((svc) => (
                    <tr key={svc.id}>
                      <td className="py-1.5 pr-2 font-mono text-slate-200">{svc.id}</td>
                      <td className="py-1.5 pr-2 text-slate-300">
                        {svc.originId} → {svc.destinationId}
                      </td>
                      <td className="py-1.5 pr-2 text-slate-200">
                        {formatDecimalCentsString(svc.fareCents, locale)}
                      </td>
                      <td className="py-1.5 pr-2">
                        <StatusBadge
                          tone={svc.lifecycle === 'active' ? 'success' : 'warning'}
                          label={t(`common:lifecycle.${svc.lifecycle}`)}
                        />
                      </td>
                      <td className="py-1.5">
                        {svc.lifecycle === 'active' && (
                          <button
                            type="button"
                            onClick={() => {
                              void handleCancelService(svc.id);
                            }}
                            className="rounded border border-rose-600/70 bg-rose-950/50 px-2 py-0.5 text-[11px] text-rose-200 hover:bg-rose-900/60"
                          >
                            {t('common:routes.cancelServiceAction')}
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </PanelCard>

        <PanelCard title={t('common:routes.throughTitle')}>
          <div className="grid gap-2 sm:grid-cols-2">
            <div>
              <label htmlFor="through-id" className="block text-xs text-slate-300">
                {t('common:routes.throughIdLabel')}
              </label>
              <input
                id="through-id"
                type="text"
                value={draft.throughServiceId}
                onChange={(e) => {
                  patchDraft({ throughServiceId: e.target.value });
                }}
                className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-slate-100"
              />
            </div>
            <div>
              <label htmlFor="through-fare" className="block text-xs text-slate-300">
                {t('common:routes.throughFareLabel')}
              </label>
              <input
                id="through-fare"
                type="number"
                min={10}
                value={draft.throughFareDollars}
                onChange={(e) => {
                  patchDraft({ throughFareDollars: e.target.value });
                }}
                className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-slate-100"
              />
            </div>
            <div>
              <label htmlFor="through-leg-1" className="block text-xs text-slate-300">
                {t('common:routes.throughLeg1Label')}
              </label>
              <select
                id="through-leg-1"
                value={draft.throughLeg1Id}
                onChange={(e) => {
                  patchDraft({ throughLeg1Id: e.target.value });
                }}
                className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-slate-100"
              >
                <option value="">—</option>
                {ownServices.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.id} ({s.originId}→{s.destinationId})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="through-leg-2" className="block text-xs text-slate-300">
                {t('common:routes.throughLeg2Label')}
              </label>
              <select
                id="through-leg-2"
                value={draft.throughLeg2Id}
                onChange={(e) => {
                  patchDraft({ throughLeg2Id: e.target.value });
                }}
                className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-slate-100"
              >
                <option value="">—</option>
                {ownServices.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.id} ({s.originId}→{s.destinationId})
                  </option>
                ))}
              </select>
            </div>
          </div>
          <button
            type="button"
            disabled={!draft.throughLeg1Id || !draft.throughLeg2Id || submitMutation.isPending}
            onClick={() => {
              void handleUpsertThroughService();
            }}
            className="mt-3 rounded bg-sky-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-500 disabled:opacity-50"
          >
            {t('common:routes.upsertThroughAction')}
          </button>

          {ownThrough.length > 0 && (
            <ul className="mt-3 space-y-1.5 text-xs">
              {ownThrough.map((ts) => (
                <li
                  key={ts.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded border border-slate-800 bg-slate-950/60 px-2.5 py-1.5"
                >
                  <span className="font-mono text-slate-200">
                    {ts.id}: {ts.legServiceIds.join(' → ')} ({formatDecimalCentsString(ts.fareCents, locale)})
                  </span>
                  {ts.lifecycle === 'active' && (
                    <button
                      type="button"
                      onClick={() => {
                        void handleCancelThroughService(ts.id);
                      }}
                      className="rounded border border-rose-600/70 px-2 py-0.5 text-[11px] text-rose-200"
                    >
                      {t('common:routes.cancelThroughAction')}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </PanelCard>
      </div>
    </div>
  );
}
