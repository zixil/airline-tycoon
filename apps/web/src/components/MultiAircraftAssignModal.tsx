import {
  MINUTES_PER_WEEK,
  asCommandId,
  asServiceId,
  asThroughServiceId,
  floorMod,
  type AirportId,
  type CommandEnvelope,
  type ForecastResponse,
  type PlannedAircraftView,
  type PublicAirportView,
  type RotationTemplate,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ApiClientError,
  useAmendCommandBatchMutation,
  useFleetQuery,
  useForecastBatchMutation,
  usePlanProjectionQuery,
  useRoutesQuery,
  useSubmitCommandBatchMutation,
} from '../api/index.js';
import {
  formatBpsPercent,
  formatDecimalCentsString,
  formatIntegerCount,
  translateApiError,
} from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import {
  compileMultiAircraftSubmissionPlan,
  findPendingSchedulePlanForCommittedTail,
  hasMatchingThroughLegChainInRotations,
  resolveEffectiveOwnServicesFromPlans,
  type MultiAircraftSubmissionTarget,
} from '../screens/pendingPlanCompiler.js';
import {
  MAX_THROUGH_DWELL_MINUTES,
  WEEKDAY_PRESETS,
  computeAircraftScheduledUtilization,
  computeMultiAircraftAssignmentPlan,
  countActiveWeekdays,
  derivePhysicalServicesForLegs,
  deriveThroughOffersForLegs,
  estimateBlockMinutes,
  estimateDistanceMeters,
  expandStopChainToLegs,
  formatClockHhMm,
  formatUtcOffsetLabel,
  parseClockHhMm,
  weekdayFlagsEqual,
  type MultiAircraftCandidateInput,
  type MultiAircraftCoordinationMode,
  type WeekdayPresetId,
} from '../screens/scheduleHelpers.js';
import {
  ALL_WEEKDAYS_ACTIVE,
  useAppStore,
  type MultiAircraftModalTarget,
  type WeekdayFlags,
} from '../state/useAppStore.js';
import { getAirportByIdMap } from './airportSearch.js';
import { GameDialog } from './GameDialog.js';
import { RouteCoverageStrip } from './RouteCoverageStrip.js';
import { MetricTile, StatusBadge } from './UiPrimitives.js';

export interface MultiAircraftAssignModalProps {
  readonly open: boolean;
  readonly target: MultiAircraftModalTarget | null;
  readonly world: WorldSummaryResponse;
  readonly airports: readonly PublicAirportView[];
  readonly locale: SupportedLocale;
  readonly onClose: () => void;
}

interface MultiAircraftAssignModalInnerProps
  extends Omit<MultiAircraftAssignModalProps, 'open' | 'target'> {
  readonly target: MultiAircraftModalTarget;
}

const DAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;

interface EvaluatedFleetCandidate {
  readonly key: string;
  readonly kind: 'committed' | 'planned';
  readonly aircraftId?: WorldSummaryResponse['player']['homeAirportId'] extends never
    ? never
    : string;
  readonly plannedAircraft?: PlannedAircraftView;
  readonly label: string;
  readonly modelSummary: string;
  readonly baseId: AirportId;
  readonly input: MultiAircraftCandidateInput;
  readonly feasible: boolean;
  readonly infeasibleIssue: string | null;
  readonly existingUtilBps: number;
  readonly existingRotationsCount: number;
  readonly effectiveFromMinute: number;
}

function MultiAircraftAssignModalInner({
  target,
  world,
  airports,
  locale,
  onClose,
}: MultiAircraftAssignModalInnerProps) {
  const { t } = useTranslation(['common', 'errors']);
  const patchRouteEditorDraft = useAppStore((s) => s.patchRouteEditorDraft);
  const setLastError = useAppStore((s) => s.setLastError);

  const fleetQuery = useFleetQuery(world.worldId, world.stateVersion);
  const routesQuery = useRoutesQuery(world.worldId, world.stateVersion, 'own');
  const planProjectionQuery = usePlanProjectionQuery(
    world.worldId,
    world.stateVersion,
    world.planQueueRevision ?? 0,
  );
  const forecastMutation = useForecastBatchMutation(world.worldId);
  const submitMutation = useSubmitCommandBatchMutation(world.worldId);
  const amendMutation = useAmendCommandBatchMutation(world.worldId);
  const seqRef = useRef(1);

  const airportById = useMemo(() => getAirportByIdMap(airports), [airports]);
  const ownedFleet = useMemo(
    () => (fleetQuery.data?.fleet ?? []).filter((ac) => ac.lifecycle === 'active'),
    [fleetQuery.data?.fleet],
  );
  const plannedFleet = useMemo(
    () => planProjectionQuery.data?.plannedFleet ?? [],
    [planProjectionQuery.data?.plannedFleet],
  );
  const pendingPlans = useMemo(
    () => planProjectionQuery.data?.pendingPlans ?? [],
    [planProjectionQuery.data?.pendingPlans],
  );
  const aircraftTypeById = useMemo(
    () => new Map((fleetQuery.data?.aircraftTypes ?? []).map((at) => [at.id, at] as const)),
    [fleetQuery.data?.aircraftTypes],
  );

  // Allow reversing stop order for 2-stop pairs if the user opened from a normalized pair modal where Stop 2 is their base
  const [reversedDirection, setReversedDirection] = useState<boolean>(() => {
    if (target.stopAirportIds.length === 2) {
      const first = target.stopAirportIds[0];
      const second = target.stopAirportIds[1];
      const hasAtFirst =
        ownedFleet.some((a) => a.maintenanceBaseId === first) ||
        plannedFleet.some((p) => p.plannedBaseId === first);
      const hasAtSecond =
        ownedFleet.some((a) => a.maintenanceBaseId === second) ||
        plannedFleet.some((p) => p.plannedBaseId === second);
      if (!hasAtFirst && hasAtSecond) {
        return true;
      }
    }
    return false;
  });

  const activeStops = useMemo<readonly AirportId[]>(() => {
    const first = target.stopAirportIds[0];
    const second = target.stopAirportIds[1];
    if (reversedDirection && target.stopAirportIds.length === 2 && first && second) {
      return [second, first];
    }
    return target.stopAirportIds;
  }, [reversedDirection, target.stopAirportIds]);

  const baseId = activeStops[0] ?? world.player.homeAirportId;
  const baseAirport = airportById.get(baseId);
  const baseOffsetMinutes = baseAirport?.utcOffsetMinutes ?? 0;
  const baseTzLabel = `${baseAirport?.iataCode ?? baseId} ${formatUtcOffsetLabel(baseOffsetMinutes)}`;

  const [targetDays, setTargetDays] = useState<WeekdayFlags>(
    () => target.initialTargetDays ?? ALL_WEEKDAYS_ACTIVE,
  );
  const [mode, setMode] = useState<MultiAircraftCoordinationMode>('day_stagger');
  const [baseLocalHour, setBaseLocalHour] = useState<number>(target.initialLocalHour ?? 8);
  const [baseLocalMinute, setBaseLocalMinute] = useState<number>(target.initialLocalMinute ?? 0);
  const [timeBankStepMinutes, setTimeBankStepMinutes] = useState<number>(360);
  const [manualSelectionKeys, setManualSelectionKeys] = useState<readonly string[] | null>(null);
  const [manualOverrides, setManualOverrides] = useState<
    Readonly<
      Record<
        string,
        {
          readonly operatingDays: WeekdayFlags;
          readonly localHour: number;
          readonly localMinute: number;
        }
      >
    >
  >({});
  const [timeInputDrafts, setTimeInputDrafts] = useState<Readonly<Record<string, string>>>({});
  const [forecast, setForecast] = useState<ForecastResponse | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const effectiveOwnNetwork = useMemo(
    () =>
      resolveEffectiveOwnServicesFromPlans({
        committedServices: routesQuery.data?.services ?? [],
        committedThroughServices: routesQuery.data?.throughServices ?? [],
        pendingPlans,
        airlineId: world.playerAirlineId,
      }),
    [
      pendingPlans,
      routesQuery.data?.services,
      routesQuery.data?.throughServices,
      world.playerAirlineId,
    ],
  );

  const nextBoundary =
    planProjectionQuery.data?.nextBoundaryMinute ??
    fleetQuery.data?.nextBoundaryMinute ??
    world.simMinute;

  // Evaluate all owned + planned aircraft stationed at `baseId`
  const baseCandidates = useMemo<readonly EvaluatedFleetCandidate[]>(() => {
    const chainLegs = expandStopChainToLegs(activeStops, target.loopPattern, 45);
    const list: EvaluatedFleetCandidate[] = [];

    const buildExistingMaps = (cruiseKmh: number) => {
      const blk = new Map<string, number>();
      const dst = new Map<string, string>();
      for (const svc of effectiveOwnNetwork.services) {
        const orig = airportById.get(svc.originId);
        const dest = airportById.get(svc.destinationId);
        if (orig && dest) {
          blk.set(svc.id, estimateBlockMinutes(estimateDistanceMeters(orig, dest), cruiseKmh));
          dst.set(svc.id, svc.destinationId);
        }
      }
      return { blk, dst };
    };

    for (const ac of ownedFleet) {
      if (ac.maintenanceBaseId !== baseId) continue;
      const acType = aircraftTypeById.get(ac.typeId);
      if (!acType) continue;
      const pendingMatch = findPendingSchedulePlanForCommittedTail(ac.id, pendingPlans);
      const latestRev =
        ac.pendingRevisions[ac.pendingRevisions.length - 1] ?? ac.activeRevision;
      const existingRotations = pendingMatch
        ? pendingMatch.rotations
        : (latestRev?.rotations ?? []);
      const { blk, dst } = buildExistingMaps(acType.cruiseKmh);
      const legServices = derivePhysicalServicesForLegs({
        legs: chainLegs,
        existingOwnServices: effectiveOwnNetwork.services,
        airportById,
        aircraftType: acType,
        aircraftCabinConfig: ac.cabinConfig,
        overrides: target.serviceOverrides ?? {},
      });
      const firstIssue = legServices.flatMap((s) => s.issues)[0] ?? null;
      const util = computeAircraftScheduledUtilization({
        rotations: existingRotations,
        blockMinutesByServiceId: blk,
        fallbackBlockMinutes: 120,
        minTurnaroundMinutes: acType.turnaroundMinutes,
      });
      const safeEff = Math.max(
        nextBoundary,
        ac.earliestUnfrozenTransitionMinute ?? nextBoundary,
      );

      list.push({
        key: ac.id,
        kind: 'committed',
        aircraftId: ac.id,
        label: ac.id,
        modelSummary: `${acType.modelCode}${pendingMatch ? ` · ${t('common:routesPortfolio.statusQueued')}` : ''}`,
        baseId: ac.maintenanceBaseId,
        feasible: firstIssue === null,
        infeasibleIssue: firstIssue ? firstIssue.kind : null,
        existingUtilBps: util.utilizationBps,
        existingRotationsCount: existingRotations.length,
        effectiveFromMinute: safeEff,
        input: {
          key: ac.id,
          label: ac.id,
          aircraftRef: { aircraftId: ac.id },
          aircraftType: acType,
          cabinConfig: ac.cabinConfig,
          maintenanceBaseId: ac.maintenanceBaseId,
          existingRotations,
          existingBlockMinutesByServiceId: blk,
          existingDestinationByServiceId: dst,
          ...(manualOverrides[ac.id] !== undefined
            ? { manualOverride: manualOverrides[ac.id] }
            : {}),
        },
      });
    }

    for (const pf of plannedFleet) {
      if (pf.plannedBaseId !== baseId) continue;
      const acType = aircraftTypeById.get(pf.typeId);
      if (!acType) continue;
      const existingRotations = pf.plannedScheduleRevision?.rotations ?? [];
      const { blk, dst } = buildExistingMaps(acType.cruiseKmh);
      const legServices = derivePhysicalServicesForLegs({
        legs: chainLegs,
        existingOwnServices: effectiveOwnNetwork.services,
        airportById,
        aircraftType: acType,
        aircraftCabinConfig: pf.cabinConfig,
        overrides: target.serviceOverrides ?? {},
      });
      const firstIssue = legServices.flatMap((s) => s.issues)[0] ?? null;
      const util = computeAircraftScheduledUtilization({
        rotations: existingRotations,
        blockMinutesByServiceId: blk,
        fallbackBlockMinutes: 120,
        minTurnaroundMinutes: acType.turnaroundMinutes,
      });
      const key = `planned:${pf.planningKey}`;

      list.push({
        key,
        kind: 'planned',
        plannedAircraft: pf,
        label: pf.batchRef,
        modelSummary: `${acType.modelCode} · ${t('common:routesPortfolio.statusQueued')}`,
        baseId: pf.plannedBaseId,
        feasible: firstIssue === null,
        infeasibleIssue: firstIssue ? firstIssue.kind : null,
        existingUtilBps: util.utilizationBps,
        existingRotationsCount: existingRotations.length,
        effectiveFromMinute: Math.max(nextBoundary, pf.effectiveFromMinute),
        input: {
          key,
          label: pf.batchRef,
          aircraftRef: { batchRef: pf.batchRef },
          aircraftType: acType,
          cabinConfig: pf.cabinConfig,
          maintenanceBaseId: pf.plannedBaseId,
          existingRotations,
          existingBlockMinutesByServiceId: blk,
          existingDestinationByServiceId: dst,
          ...(manualOverrides[key] !== undefined
            ? { manualOverride: manualOverrides[key] }
            : {}),
        },
      });
    }

    return list;
  }, [
    activeStops,
    aircraftTypeById,
    airportById,
    baseId,
    effectiveOwnNetwork.services,
    manualOverrides,
    nextBoundary,
    ownedFleet,
    pendingPlans,
    plannedFleet,
    t,
    target.loopPattern,
    target.serviceOverrides,
  ]);

  const selectedKeys = useMemo<readonly string[]>(() => {
    const feasibleKeys = baseCandidates.filter((c) => c.feasible).map((c) => c.key);
    if (manualSelectionKeys !== null) {
      const validSet = new Set(feasibleKeys);
      return manualSelectionKeys.filter((k) => validSet.has(k));
    }
    return feasibleKeys.slice(0, Math.min(3, feasibleKeys.length));
  }, [baseCandidates, manualSelectionKeys]);

  const selectedKeySet = useMemo(() => new Set(selectedKeys), [selectedKeys]);

  const selectedCandidates = useMemo(
    () => baseCandidates.filter((c) => selectedKeySet.has(c.key)),
    [baseCandidates, selectedKeySet],
  );

  const assignmentPlan = useMemo(
    () =>
      computeMultiAircraftAssignmentPlan({
        mode,
        targetDays,
        baseLocalHour,
        baseLocalMinute,
        timeBankStepMinutes,
        stopAirportIds: activeStops,
        loopPattern: target.loopPattern,
        candidates: selectedCandidates.map((c) => c.input),
        airportById,
        existingOwnServices: effectiveOwnNetwork.services,
        serviceOverrides: target.serviceOverrides ?? {},
      }),
    [
      activeStops,
      airportById,
      baseLocalHour,
      baseLocalMinute,
      effectiveOwnNetwork.services,
      mode,
      selectedCandidates,
      target.loopPattern,
      target.serviceOverrides,
      targetDays,
      timeBankStepMinutes,
    ],
  );

  const snapshotIntoManualOverrides = () => {
    const seeded: Record<
      string,
      {
        readonly operatingDays: WeekdayFlags;
        readonly localHour: number;
        readonly localMinute: number;
      }
    > = { ...manualOverrides };
    for (const p of assignmentPlan.perPlane) {
      seeded[p.key] = {
        operatingDays: p.assignedDays,
        localHour: p.localHour,
        localMinute: p.localMinute,
      };
    }
    return seeded;
  };

  const buildCompiledSubmission = (tag: string) => {
    const activePlanes = assignmentPlan.perPlane.filter((p) => p.assignedCount > 0);
    if (activePlanes.length === 0) return null;

    const repType = selectedCandidates[0]?.input.aircraftType ?? null;
    const repCabin = selectedCandidates[0]?.input.cabinConfig;
    const minTurn = repType?.turnaroundMinutes ?? 45;
    const legs = expandStopChainToLegs(activeStops, target.loopPattern, minTurn);
    const resolvedServices = derivePhysicalServicesForLegs({
      legs,
      existingOwnServices: effectiveOwnNetwork.services,
      airportById,
      aircraftType: repType,
      aircraftCabinConfig: repCabin,
      overrides: target.serviceOverrides ?? {},
    });
    const throughOffers = deriveThroughOffersForLegs({
      legs,
      resolvedServices,
      existingThroughServices: effectiveOwnNetwork.throughServices,
      airportById,
      overrides: target.throughOverrides ?? {},
    });

    const allResultingRotations: RotationTemplate[] = activePlanes.flatMap(
      (p) => p.combinedRotations,
    );

    const serviceEnvelopes: CommandEnvelope[] = resolvedServices.map((svc, idx) => ({
      id: asCommandId(`cmd-${tag}-svc-${String(idx + 1)}`),
      worldId: world.worldId,
      airlineId: world.playerAirlineId,
      expectedVersion: world.stateVersion,
      command: {
        kind: 'UpsertService',
        serviceId: asServiceId(svc.serviceId),
        originId: svc.originId as AirportId,
        destinationId: svc.destinationId as AirportId,
        fareCents: svc.fareCents,
        ...(svc.maxBoardedPassengers !== null
          ? { maxBoardedPassengers: svc.maxBoardedPassengers }
          : svc.clearsExistingCap
            ? { maxBoardedPassengers: null }
            : {}),
      },
    }));

    const validThrough = throughOffers.filter(
      (o) =>
        o.enabled &&
        o.detourValid &&
        !o.dwellExceedsMax &&
        hasMatchingThroughLegChainInRotations(
          o.legServiceIds,
          allResultingRotations,
          MAX_THROUGH_DWELL_MINUTES,
        ),
    );
    const throughServiceEnvelopes: CommandEnvelope[] = validThrough.map((offer, idx) => ({
      id: asCommandId(`cmd-${tag}-thru-${String(idx + 1)}`),
      worldId: world.worldId,
      airlineId: world.playerAirlineId,
      expectedVersion: world.stateVersion,
      command: {
        kind: 'UpsertThroughService',
        throughServiceId: asThroughServiceId(offer.throughServiceId),
        legServiceIds: offer.legServiceIds.map((id) => asServiceId(id)),
        fareCents: offer.fareCents,
      },
    }));

    // Collect non-selected aircraft rotations so pre-existing through-services flown by other planes aren't pruned
    const selectedSet = new Set(activePlanes.map((p) => p.key));
    const externalActiveRotations: RotationTemplate[] = [];
    for (const ac of ownedFleet) {
      if (selectedSet.has(ac.id)) continue;
      const pm = findPendingSchedulePlanForCommittedTail(ac.id, pendingPlans);
      const rev = ac.pendingRevisions[ac.pendingRevisions.length - 1] ?? ac.activeRevision;
      externalActiveRotations.push(...(pm ? pm.rotations : (rev?.rotations ?? [])));
    }
    for (const pf of plannedFleet) {
      if (selectedSet.has(`planned:${pf.planningKey}`)) continue;
      externalActiveRotations.push(...(pf.plannedScheduleRevision?.rotations ?? []));
    }

    const targets: MultiAircraftSubmissionTarget[] = activePlanes.flatMap((p) => {
      const cand = selectedCandidates.find((c) => c.key === p.key);
      if (!cand) return [];
      return [
        {
          kind: cand.kind,
          ...(cand.kind === 'committed' && cand.aircraftId
            ? { aircraftId: cand.aircraftId as never }
            : {}),
          ...(cand.kind === 'planned' && cand.plannedAircraft
            ? { plannedAircraft: cand.plannedAircraft }
            : {}),
          rotations: p.combinedRotations,
          effectiveFromMinute: cand.effectiveFromMinute,
        },
      ];
    });

    return compileMultiAircraftSubmissionPlan({
      targets,
      pendingPlans,
      serviceEnvelopes,
      throughServiceEnvelopes,
      externalActiveRotations,
      worldId: world.worldId,
      airlineId: world.playerAirlineId,
      expectedVersion: world.stateVersion,
      batchTag: tag,
    });
  };

  const handlePreviewJointForecast = async () => {
    setLocalError(null);
    setLastError(null);
    const seq = seqRef.current++;
    const compiled = buildCompiledSubmission(
      `mafc-${String(world.stateVersion)}-${String(seq)}`,
    );
    if (!compiled || (compiled.amendItems.length === 0 && !compiled.trailingBatch)) {
      setLocalError(t('common:multiAssign.noActivePlanesSelectedError'));
      return;
    }

    try {
      const res = await forecastMutation.mutateAsync({
        ...(compiled.amendItems.length > 0
          ? {
              amendBatches: compiled.amendItems.map((item) => ({
                batchId: item.batchId,
                batch: item.batch,
              })),
            }
          : {}),
        ...(compiled.trailingBatch ? { batch: compiled.trailingBatch } : {}),
        expectedQueueRevision:
          planProjectionQuery.data?.planQueueRevision ?? world.planQueueRevision ?? 0,
      });
      setForecast(res);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setLocalError(translateApiError(t, err.toEnvelopeError(), locale));
        setLastError(err.toEnvelopeError());
      } else {
        setLocalError(String(err));
      }
    }
  };

  const handleConfirmSubmit = async () => {
    setLocalError(null);
    setLastError(null);
    const seq = seqRef.current++;
    const compiled = buildCompiledSubmission(
      `masub-${String(world.stateVersion)}-${String(seq)}`,
    );
    if (!compiled || (compiled.amendItems.length === 0 && !compiled.trailingBatch)) {
      setLocalError(t('common:multiAssign.noActivePlanesSelectedError'));
      return;
    }

    const totalBatchCount =
      compiled.amendItems.length + (compiled.trailingBatch !== null ? 1 : 0);
    let runningQueueRevision =
      planProjectionQuery.data?.planQueueRevision ?? world.planQueueRevision ?? 0;

    setIsSubmitting(true);
    try {
      // Joint pre-flight POST /forecast whenever spanning 2+ batches (e.g. PUT + POST or 2+ PUTs)
      if (totalBatchCount >= 2) {
        const preflight = await forecastMutation.mutateAsync({
          ...(compiled.amendItems.length > 0
            ? {
                amendBatches: compiled.amendItems.map((item) => ({
                  batchId: item.batchId,
                  batch: item.batch,
                })),
              }
            : {}),
          ...(compiled.trailingBatch ? { batch: compiled.trailingBatch } : {}),
          expectedQueueRevision: runningQueueRevision,
        });
        setForecast(preflight);
        if (!preflight.valid) {
          const firstConflict = preflight.conflicts[0];
          if (firstConflict) {
            setLocalError(
              translateApiError(
                t,
                {
                  code: firstConflict.code,
                  message: firstConflict.message,
                  ...(firstConflict.details ? { details: firstConflict.details } : {}),
                  ...(firstConflict.params ? { params: firstConflict.params } : {}),
                },
                locale,
              ),
            );
          }
          return;
        }
      }

      // Sequential PUT amendments in strict queueOrder ASC, chaining planQueueRevision
      for (const item of compiled.amendItems) {
        const receipt = await amendMutation.mutateAsync({
          batchId: item.batchId,
          payload: {
            expectedWorldVersion: world.stateVersion,
            expectedQueueRevision: runningQueueRevision,
            expectedPlanRevision: item.expectedPlanRevision,
            ...(item.label ? { label: item.label } : {}),
            batch: item.batch,
          },
        });
        runningQueueRevision = receipt.planQueueRevision;
      }

      // Single atomic trailing POST /commands for committed tails without a prior PENDING schedule plan
      if (compiled.trailingBatch) {
        await submitMutation.mutateAsync({
          batch: compiled.trailingBatch,
          expectedQueueRevision: runningQueueRevision,
        });
      }

      // Force RouteEditorScreen to re-hydrate waves on next view so newly appended waves appear immediately
      patchRouteEditorDraft({ hydratedAircraftKey: '' });
      onClose();
    } catch (err) {
      if (err instanceof ApiClientError) {
        setLocalError(translateApiError(t, err.toEnvelopeError(), locale));
        setLastError(err.toEnvelopeError());
      } else {
        setLocalError(String(err));
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const stopChainLabel = activeStops
    .map((id) => airportById.get(id)?.iataCode ?? id)
    .join(target.loopPattern === 'circular' ? ' → ' : ' ↔ ');

  const presets: readonly { readonly id: WeekdayPresetId; readonly label: string }[] = [
    { id: 'daily', label: t('common:routes.presetDaily7x') },
    { id: 'weekdays', label: t('common:routes.presetWeekdays5x') },
    { id: 'mwf', label: t('common:routes.presetMwf3x') },
    { id: 'tts', label: t('common:routes.presetTts3x') },
    { id: 'mon_thu', label: t('common:routes.presetMonThu2x') },
    { id: 'weekend', label: t('common:routes.presetWeekend2x') },
    { id: 'clear', label: t('common:routes.presetClear') },
  ];

  return (
    <GameDialog
      open
      titleId="multi-aircraft-assign-title"
      testId="multi-aircraft-assign-modal"
      maxWidthClass="max-w-4xl"
      onClose={onClose}
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3.5">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2
              id="multi-aircraft-assign-title"
              className="text-base font-semibold text-[var(--text-primary)]"
            >
              {t('common:multiAssign.title')}
            </h2>
            <span className="rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-xs font-semibold text-[var(--accent)]">
              {stopChainLabel}
            </span>
            {target.stopAirportIds.length === 2 && (
              <button
                type="button"
                data-testid="multi-assign-swap-direction-btn"
                onClick={() => {
                  setReversedDirection((prev) => !prev);
                  setManualSelectionKeys(null);
                  setForecast(null);
                }}
                className="rounded border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                ⇄ {t('common:multiAssign.swapBaseDirectionAction')}
              </button>
            )}
          </div>
          <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
            {t('common:multiAssign.subtitle', { base: baseTzLabel })}
          </p>
        </div>

        <button
          type="button"
          data-testid="multi-assign-close-btn"
          aria-label={t('common:saves.closeAction')}
          onClick={onClose}
          className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
        >
          ✕
        </button>
      </div>

      {/* Scrollable Body */}
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4 text-xs">
        {localError && (
          <div
            role="alert"
            data-testid="multi-assign-error"
            className="rounded-[5px] border border-[#DF7474]/65 bg-[#2A1919] px-3 py-2 text-xs text-[#F7C6C6]"
          >
            ✕ {localError}
          </div>
        )}

        {/* 1. Target Operating Days & Coordination Mode */}
        <div className="grid gap-3 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3 md:grid-cols-12">
          <div className="space-y-2 md:col-span-7">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-[var(--text-primary)]">
                {t('common:multiAssign.targetDaysLabel')}
              </span>
              <span
                data-testid="multi-assign-base-tz-label"
                className="rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--accent)]"
              >
                {baseTzLabel}
              </span>
            </div>

            <div className="grid grid-cols-7 gap-1">
              {DAY_KEYS.map((dayKey, idx) => {
                const active = Boolean(targetDays[idx]);
                return (
                  <button
                    key={dayKey}
                    type="button"
                    data-testid={`multi-assign-target-day-${String(idx)}`}
                    aria-pressed={active}
                    onClick={() => {
                      const next = [...targetDays] as [
                        boolean,
                        boolean,
                        boolean,
                        boolean,
                        boolean,
                        boolean,
                        boolean,
                      ];
                      next[idx] = !active;
                      setTargetDays(next);
                      setForecast(null);
                    }}
                    className={`rounded-[4px] border py-1.5 font-semibold transition ${
                      active
                        ? 'at-accent-btn border-transparent'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {t(`common:time.daysShort.${dayKey}`)}
                  </button>
                );
              })}
            </div>

            <div className="flex flex-wrap gap-1">
              {presets.map((preset) => {
                const isMatch = weekdayFlagsEqual(targetDays, WEEKDAY_PRESETS[preset.id]);
                return (
                  <button
                    key={preset.id}
                    type="button"
                    data-testid={`multi-assign-preset-${preset.id}`}
                    onClick={() => {
                      setTargetDays(WEEKDAY_PRESETS[preset.id]);
                      setForecast(null);
                    }}
                    className={`rounded-[3px] border px-2 py-0.5 text-[10px] font-medium ${
                      isMatch
                        ? 'border-[var(--accent)] bg-[var(--accent-soft)] font-semibold text-[var(--accent)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {preset.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-2 border-t border-[var(--border-subtle)]/70 pt-2 md:col-span-5 md:border-t-0 md:border-l md:pt-0 md:pl-3">
            <span className="block font-semibold text-[var(--text-primary)]">
              {t('common:multiAssign.coordinationModeLabel')}
            </span>
            <div className="flex flex-wrap gap-1">
              {(
                [
                  { id: 'day_stagger', label: t('common:multiAssign.modeDayStagger') },
                  { id: 'time_bank', label: t('common:multiAssign.modeTimeBank') },
                  { id: 'manual', label: t('common:multiAssign.modeManual') },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  data-testid={`multi-assign-mode-${opt.id}`}
                  aria-pressed={mode === opt.id}
                  onClick={() => {
                    if (opt.id === 'manual' && mode !== 'manual') {
                      setManualOverrides(snapshotIntoManualOverrides());
                    }
                    setMode(opt.id);
                    setForecast(null);
                  }}
                  className={`rounded-[4px] border px-2 py-1 text-[11px] font-medium ${
                    mode === opt.id
                      ? 'at-accent-btn border-transparent font-semibold'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <div className="grid grid-cols-2 gap-2 pt-1">
              <div>
                <label
                  htmlFor="multi-assign-base-hour"
                  className="block text-[10px] text-[var(--text-secondary)]"
                >
                  {t('common:multiAssign.departureClockLabel')}
                </label>
                <div className="mt-0.5 flex gap-1">
                  <input
                    id="multi-assign-base-hour"
                    data-testid="multi-assign-base-hour"
                    type="number"
                    min={0}
                    max={23}
                    value={baseLocalHour}
                    onChange={(e) => {
                      setBaseLocalHour(Math.max(0, Math.min(23, Number(e.target.value) || 0)));
                      setForecast(null);
                    }}
                    className="w-1/2 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-1 font-mono text-xs text-[var(--text-primary)] tabular-nums"
                  />
                  <input
                    data-testid="multi-assign-base-minute"
                    aria-label="Departure minute"
                    type="number"
                    min={0}
                    max={59}
                    step={5}
                    value={baseLocalMinute}
                    onChange={(e) => {
                      setBaseLocalMinute(Math.max(0, Math.min(59, Number(e.target.value) || 0)));
                      setForecast(null);
                    }}
                    className="w-1/2 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-1 font-mono text-xs text-[var(--text-primary)] tabular-nums"
                  />
                </div>
              </div>

              {mode === 'time_bank' && (
                <div>
                  <label
                    htmlFor="multi-assign-timebank-step"
                    className="block text-[10px] text-[var(--text-secondary)]"
                  >
                    {t('common:multiAssign.timeBankOffsetLabel')}
                  </label>
                  <select
                    id="multi-assign-timebank-step"
                    data-testid="multi-assign-timebank-step"
                    value={timeBankStepMinutes}
                    onChange={(e) => {
                      setTimeBankStepMinutes(Number(e.target.value) || 360);
                      setForecast(null);
                    }}
                    className="mt-0.5 w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-1 text-xs text-[var(--text-primary)]"
                  >
                    <option value={180}>+3h (180m)</option>
                    <option value={240}>+4h (240m)</option>
                    <option value={360}>+6h (360m)</option>
                    <option value={480}>+8h (480m)</option>
                  </select>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* 2. Combined 7-Day Route Coverage Summary */}
        <div
          data-testid="multi-assign-coverage-summary"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 py-2.5"
        >
          <RouteCoverageStrip
            serviceId="combined"
            dayCounts={assignmentPlan.combinedDayCounts}
            totalWeeklyFrequency={assignmentPlan.totalWeeklyDepartures}
            originUtcOffsetMinutes={baseOffsetMinutes}
            testIdPrefix="multi-assign-combined-coverage"
          />
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge
              tone={
                assignmentPlan.requestedTargetDayCount > 0 &&
                assignmentPlan.coveredTargetDayCount === assignmentPlan.requestedTargetDayCount
                  ? 'success'
                  : 'warning'
              }
              label={t('common:multiAssign.coveredTargetDaysBadge', {
                covered: assignmentPlan.coveredTargetDayCount,
                requested: assignmentPlan.requestedTargetDayCount,
              })}
            />
            {assignmentPlan.perPlane[0]?.occupancy.exceeds24Hours && (
              <StatusBadge
                tone="info"
                label={t('common:multiAssign.longCycleBadge', {
                  maxPerPlane: assignmentPlan.perPlane[0].occupancy.maxFixedTimeWeeklyFrequency,
                })}
              />
            )}
          </div>
        </div>

        {/* 3. Eligible Base Aircraft Checklist & Per-Plane Stagger / Manual Overrides + Mini-Gantt */}
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <h3 className="font-semibold text-[var(--text-primary)]">
              {t('common:multiAssign.eligibleAircraftAtBaseTitle', {
                iata: baseAirport?.iataCode ?? baseId,
                count: baseCandidates.length,
              })}
            </h3>
            <span className="text-[11px] text-[var(--text-secondary)]">
              {t('common:multiAssign.appendNonDestructiveHint')}
            </span>
          </div>

          {baseCandidates.length === 0 ? (
            <p
              data-testid="multi-assign-no-aircraft"
              className="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3 text-xs text-[#EDD49F]"
            >
              {t('common:multiAssign.noAircraftAtBaseNotice', {
                iata: baseAirport?.iataCode ?? baseId,
              })}
            </p>
          ) : (
            <div className="space-y-2" data-testid="multi-assign-aircraft-list">
              {baseCandidates.map((cand) => {
                const isChecked = selectedKeySet.has(cand.key);
                const planePlan =
                  assignmentPlan.perPlane.find((p) => p.key === cand.key) ?? null;
                const timeKey = cand.key;
                const formattedTime = planePlan
                  ? formatClockHhMm(planePlan.localHour, planePlan.localMinute)
                  : formatClockHhMm(baseLocalHour, baseLocalMinute);
                const timeVal = timeInputDrafts[timeKey] ?? formattedTime;

                return (
                  <div
                    key={cand.key}
                    data-testid={`multi-assign-row-${cand.key}`}
                    className={`space-y-2 rounded-[5px] border p-2.5 transition ${
                      isChecked
                        ? 'border-[var(--accent-border)] bg-[var(--bg-workspace)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-workspace)]/50 opacity-75'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label className="inline-flex items-center gap-2 font-mono font-semibold text-[var(--text-primary)]">
                        <input
                          type="checkbox"
                          data-testid={`multi-assign-check-${cand.key}`}
                          disabled={!cand.feasible}
                          checked={isChecked}
                          onChange={(e) => {
                            const nextSet = new Set(selectedKeys);
                            if (e.target.checked) nextSet.add(cand.key);
                            else nextSet.delete(cand.key);
                            setManualSelectionKeys(
                              baseCandidates
                                .filter((c) => nextSet.has(c.key))
                                .map((c) => c.key),
                            );
                            setForecast(null);
                          }}
                        />
                        <span>{cand.label}</span>
                        <span className="font-sans text-[11px] font-normal text-[var(--text-secondary)]">
                          ({cand.modelSummary})
                        </span>
                      </label>

                      <div className="flex flex-wrap items-center gap-1.5">
                        {cand.feasible ? (
                          <StatusBadge
                            tone="success"
                            label={t('common:routes.envelopeFeasibleBadge')}
                          />
                        ) : (
                          <StatusBadge
                            tone="danger"
                            label={t('common:createService.dispatchInfeasible', {
                              reason: cand.infeasibleIssue ?? 'ENVELOPE',
                            })}
                          />
                        )}
                        <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
                          {t('common:multiAssign.utilTransitionInline', {
                            before: formatBpsPercent(cand.existingUtilBps, locale),
                            after: formatBpsPercent(
                              planePlan ? planePlan.utilizationBps : cand.existingUtilBps,
                              locale,
                            ),
                          })}
                        </span>
                      </div>
                    </div>

                    {isChecked && planePlan && (
                      <>
                        {/* Interactive Per-Plane Day Pills & Local Departure HH:MM Override */}
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="inline-grid grid-cols-7 gap-1">
                            {DAY_KEYS.map((dayKey, dIdx) => {
                              const status = planePlan.occupancy.dayStatuses[dIdx];
                              if (!status) return null;
                              const disabled = !status.selected && !status.canEnable;
                              return (
                                <button
                                  key={dayKey}
                                  type="button"
                                  data-testid={`multi-assign-plane-day-${cand.key}-${String(dIdx)}`}
                                  aria-pressed={status.selected}
                                  disabled={disabled}
                                  onClick={() => {
                                    const seeded = snapshotIntoManualOverrides();
                                    const currentMask =
                                      seeded[cand.key]?.operatingDays ?? planePlan.assignedDays;
                                    const nextFlags = [...currentMask] as [
                                      boolean,
                                      boolean,
                                      boolean,
                                      boolean,
                                      boolean,
                                      boolean,
                                      boolean,
                                    ];
                                    nextFlags[dIdx] = !status.selected;
                                    seeded[cand.key] = {
                                      operatingDays: nextFlags,
                                      localHour: planePlan.localHour,
                                      localMinute: planePlan.localMinute,
                                    };
                                    setManualOverrides(seeded);
                                    setMode('manual');
                                    setForecast(null);
                                  }}
                                  className={`min-w-[34px] rounded-[3px] border px-1.5 py-0.5 text-[10px] font-semibold transition ${
                                    status.selected
                                      ? 'at-accent-btn border-transparent'
                                      : disabled
                                        ? 'cursor-not-allowed border-[var(--border-subtle)]/50 bg-[var(--bg-surface)]/40 text-[var(--text-muted)] line-through opacity-50'
                                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                                  }`}
                                >
                                  {t(`common:time.daysShort.${dayKey}`)}
                                </button>
                              );
                            })}
                          </div>

                          <div className="flex items-center gap-1.5">
                            <span className="text-[10px] text-[var(--text-secondary)]">
                              {t('common:multiAssign.planeDepTimeLabel')}:
                            </span>
                            <input
                              type="text"
                              data-testid={`multi-assign-plane-time-${cand.key}`}
                              aria-label={`${cand.label} local departure`}
                              value={timeVal}
                              onChange={(e) => {
                                const raw = e.target.value;
                                setTimeInputDrafts((prev) => ({ ...prev, [timeKey]: raw }));
                                const parsed = parseClockHhMm(raw);
                                if (parsed) {
                                  const seeded = snapshotIntoManualOverrides();
                                  seeded[cand.key] = {
                                    operatingDays: planePlan.assignedDays,
                                    localHour: parsed.hour,
                                    localMinute: parsed.minute,
                                  };
                                  setManualOverrides(seeded);
                                  setMode('manual');
                                  setForecast(null);
                                }
                              }}
                              onBlur={() => {
                                setTimeInputDrafts((prev) => {
                                  if (!(timeKey in prev)) return prev;
                                  return Object.fromEntries(
                                    Object.entries(prev).filter(([k]) => k !== timeKey),
                                  );
                                });
                              }}
                              className="w-16 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-primary)] tabular-nums"
                            />
                            <span className="font-mono text-[11px] text-[var(--accent)] tabular-nums">
                              {planePlan.assignedCount}×/wk
                            </span>
                          </div>
                        </div>

                        {/* Compact 7-Day 10,080m Per-Tail Mini-Gantt Preview */}
                        <div
                          data-testid={`multi-assign-minigantt-${cand.key}`}
                          className="relative h-5 w-full overflow-hidden rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
                        >
                          {[1, 2, 3, 4, 5, 6].map((d) => (
                            <div
                              key={d}
                              aria-hidden="true"
                              className="pointer-events-none absolute top-0 bottom-0 border-l border-[var(--border-subtle)]/50"
                              style={{ left: `${((d / 7) * 100).toFixed(3)}%` }}
                            />
                          ))}
                          {[
                            ...cand.input.existingRotations.map((r) => ({
                              rot: r,
                              isNew: false,
                            })),
                            ...planePlan.newRotations.map((r) => ({
                              rot: r,
                              isNew: true,
                            })),
                          ].flatMap(({ rot, isNew }) => {
                            const dur = isNew
                              ? planePlan.occupancy.cycleMinutes
                              : rot.legs.reduce(
                                  (acc, l) =>
                                    acc +
                                    (cand.input.existingBlockMinutesByServiceId.get(
                                      l.serviceId,
                                    ) ?? 120) +
                                    Math.max(
                                      cand.input.aircraftType.turnaroundMinutes,
                                      l.dwellAfterArrivalMinutes,
                                    ),
                                  0,
                                );
                            const startLocal = floorMod(
                              rot.departureMinuteOfWeek + baseOffsetMinutes,
                              MINUTES_PER_WEEK,
                            );
                            const endLocal = startLocal + Math.max(30, dur);
                            const slices =
                              endLocal <= MINUTES_PER_WEEK
                                ? [{ s: startLocal, e: endLocal }]
                                : [
                                    { s: startLocal, e: MINUTES_PER_WEEK },
                                    { s: 0, e: Math.min(MINUTES_PER_WEEK, endLocal - MINUTES_PER_WEEK) },
                                  ];
                            return slices.map((sl, sIdx) => (
                              <div
                                key={`${rot.rotationId}-${String(sIdx)}`}
                                className={`absolute top-0.5 bottom-0.5 rounded-[2px] ${
                                  isNew
                                    ? 'bg-[var(--accent)]'
                                    : 'bg-[var(--text-secondary)]/45'
                                }`}
                                style={{
                                  left: `${((sl.s / MINUTES_PER_WEEK) * 100).toFixed(2)}%`,
                                  width: `${Math.max(0.5, ((sl.e - sl.s) / MINUTES_PER_WEEK) * 100).toFixed(2)}%`,
                                }}
                              />
                            ));
                          })}
                        </div>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* 4. Joint Multi-Plan Forecast Preview */}
        {forecast && (
          <div
            data-testid="multi-assign-forecast-panel"
            className="space-y-2.5 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3"
          >
            <div className="flex items-center justify-between">
              <span className="font-semibold text-[var(--text-primary)]">
                {t('common:multiAssign.jointForecastTitle')}
              </span>
              <StatusBadge
                tone={forecast.valid ? 'success' : 'danger'}
                label={
                  forecast.valid
                    ? t('common:routes.forecastValidBadge')
                    : t('common:routes.forecastInvalidBadge')
                }
              />
            </div>

            {forecast.conflicts.length > 0 && (
              <ul className="space-y-1 text-xs text-[#F4B6B6]" data-testid="multi-assign-forecast-conflicts">
                {forecast.conflicts.map((c, idx) => (
                  <li key={`${c.code}-${String(idx)}`}>
                    ✕{' '}
                    {translateApiError(
                      t,
                      {
                        code: c.code,
                        message: c.message,
                        ...(c.details ? { details: c.details } : {}),
                        ...(c.params ? { params: c.params } : {}),
                      },
                      locale,
                    )}
                  </li>
                ))}
              </ul>
            )}

            <div className="grid gap-2 sm:grid-cols-4">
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
          </div>
        )}
      </div>

      {/* Footer */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-3">
        <button
          type="button"
          onClick={onClose}
          className="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
        >
          {t('common:saves.cancelAction')}
        </button>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="multi-assign-forecast-btn"
            disabled={
              !assignmentPlan.allPlanesValid ||
              countActiveWeekdays(targetDays) === 0 ||
              forecastMutation.isPending ||
              isSubmitting
            }
            onClick={() => {
              void handlePreviewJointForecast();
            }}
            className="at-accent-outline rounded-[5px] border px-3 py-1.5 text-xs font-semibold disabled:cursor-not-allowed disabled:opacity-50"
          >
            {forecastMutation.isPending
              ? t('common:routes.forecasting')
              : t('common:multiAssign.previewJointForecastAction')}
          </button>

          <button
            type="button"
            data-testid="multi-assign-submit-btn"
            disabled={!assignmentPlan.allPlanesValid || isSubmitting}
            onClick={() => {
              void handleConfirmSubmit();
            }}
            className="at-accent-btn rounded-[5px] px-4 py-1.5 text-xs font-semibold disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isSubmitting
              ? t('common:routes.submitting')
              : t('common:multiAssign.confirmAssignAction', {
                  planes: assignmentPlan.perPlane.filter((p) => p.assignedCount > 0).length,
                  flights: assignmentPlan.totalWeeklyDepartures,
                })}
          </button>
        </div>
      </div>
    </GameDialog>
  );
}

export function MultiAircraftAssignModal(props: MultiAircraftAssignModalProps) {
  if (!props.open || !props.target) {
    return null;
  }
  return <MultiAircraftAssignModalInner {...props} target={props.target} />;
}
