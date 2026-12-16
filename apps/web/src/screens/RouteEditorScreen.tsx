import {
  asAirportId,
  asCommandId,
  asServiceId,
  asSimMinute,
  asThroughServiceId,
  asUtcOffsetMinutes,
  floorMod,
  getAircraftConfiguredSeats,
  hasRealAircraftPhysics,
  MINUTES_PER_DAY,
  MINUTES_PER_WEEK,
  type AircraftCabinConfig,
  type AircraftRef,
  type AircraftTypeFixture,
  type AirportId,
  type BatchId,
  type CommandBatch,
  type CommandEnvelope,
  type ForecastResponse,
  type OwnAircraftView,
  type PlannedAircraftView,
  type PublicAirportView,
  type RotationTemplate,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import type { EChartsCoreOption } from 'echarts';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ApiClientError,
  useAirportsQuery,
  useAmendCommandBatchMutation,
  useFleetQuery,
  useForecastBatchMutation,
  usePlanProjectionQuery,
  useRoutesQuery,
  useSubmitCommandBatchMutation,
} from '../api/index.js';
import { AircraftMarketPicker } from '../components/AircraftMarketPicker.js';
import {
  AirportPicker,
  type AirportEligibilityResult,
} from '../components/AirportPicker.js';
import { isAirportOperationalForBase } from '../components/airportSearch.js';
import { CabinConfiguratorModal } from '../components/CabinConfiguratorModal.js';
import { EChartPanel } from '../components/EChartPanel.js';
import { GameDialog } from '../components/GameDialog.js';
import { MetricTile, PanelCard, StatusBadge } from '../components/UiPrimitives.js';
import {
  formatAirportLocalTime,
  formatBpsPercent,
  formatDecimalCentsString,
  formatDistanceKm,
  formatFixedUtcOffset,
  formatIntegerCount,
  formatWeekNumber,
  translateApiError,
} from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import {
  createDefaultWaveDraft,
  useAppStore,
  type CustomDraftLeg,
  type RotationWaveDraft,
  type RouteLoopPattern,
  type RouteStructureMode,
  type ServiceDraftOverride,
  type TimeLockMode,
  type WaveReferenceTimezone,
} from '../state/useAppStore.js';
import {
  checkBaseAirportAircraftCompatibility,
  evaluateLegDispatchTelemetry,
  findMaxLegalBoardedPassengers,
  resolveAirportPlateauCategory,
  type DispatchBottleneckReason,
} from './aircraftPhysicsUi.js';
import {
  compilePendingAircraftBatchAmendment,
  compilePlanScheduleAmendment,
  computeEligibleBaseIdsForPlan,
  findPendingSchedulePlanForCommittedTail,
  hasMatchingThroughLegChainInRotations,
  resolveEffectiveOwnServicesFromPlans,
} from './pendingPlanCompiler.js';
import {
  MAX_THROUGH_DWELL_MINUTES,
  WEEKDAY_PRESETS,
  applyWaveLegDwellEdit,
  applyWaveLegLocalDepartureEdit,
  chooseDefaultCadenceForWave,
  compileAtomicMultiStopBatch,
  compileWaveToRotations,
  computeGanttLayout,
  computeWaveLegTimings,
  computeWaveUtcDepartureMinute,
  countActiveWeekdays,
  decompileScheduleToWaves,
  derivePhysicalServicesForLegs,
  deriveThroughOffersForLegs,
  estimateBlockMinutes,
  estimateDistanceMeters,
  expandStopChainToLegs,
  expandWaveDraftLegs,
  formatClockHhMm,
  formatUtcOffsetLabel,
  indicesToWeekdayFlags,
  makeAirportPairKey,
  nudgeLocalTime,
  parseClockHhMm,
  pickDefaultDestinationForBase,
  projectUtcDepartureToWaveLock,
  proposeAutoSpacedMultiLegSchedule,
  resetWaveDwellsToMinTurnaround,
  resolveScheduleHandoff,
  syncWaveLegDwells,
  validateWaveDayOccupancy,
  weekdayFlagsEqual,
  weekdayFlagsToIndices,
  type AutoSpaceProposal,
  type ExpandedRotationLeg,
  type GanttBarKind,
  type GanttBarSegment,
  type GanttFrozenOccurrenceInput,
  type ResolvedDraftService,
  type ResolvedDraftThroughOffer,
  type ScheduleHandoffAircraftCandidate,
  type WeekdayPresetId,
} from './scheduleHelpers.js';

export interface RouteEditorScreenProps {
  readonly world: WorldSummaryResponse;
  readonly locale: SupportedLocale;
}

const DAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
const PLANNED_AIRCRAFT_PREFIX = 'planned:';

let routeCmdSeq = 1;
function createRouteSuffix(version: number): string {
  const n = routeCmdSeq;
  routeCmdSeq += 1;
  return `${String(version)}-${String(n)}`;
}

let customLegSeq = 1;
function createCustomLegId(): string {
  const n = customLegSeq;
  customLegSeq += 1;
  return `cleg-${String(n)}`;
}

let waveDraftSeq = 10;
function createNextWaveId(): string {
  const n = waveDraftSeq;
  waveDraftSeq += 1;
  return `wave-${String(n)}`;
}

function formatDurationHoursMinutes(totalMinutes: number): string {
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return `${String(h)}h ${String(m).padStart(2, '0')}m`;
}

function ganttBarToneClass(
  kind: GanttBarKind,
  source: GanttBarSegment['source'],
  isThroughGroup: boolean | undefined,
  isSelected: boolean,
  isActiveWave?: boolean,
  isLockedTurnaround?: boolean,
  isInFlight?: boolean,
): string {
  const ring = isSelected ? 'ring-2 ring-white z-20' : '';
  const siblingDim = isActiveWave === false ? 'opacity-70 border border-white/35' : '';
  if (kind === 'maintenance') {
    return `bg-[#65B88A]/18 border border-dashed border-[#65B88A]/70 text-[#A7DFBF] z-0 ${ring}`;
  }
  if (kind === 'idle') {
    return `bg-[var(--bg-surface-elevated)]/65 text-[var(--text-secondary)] z-0 ${ring}`;
  }
  if (kind === 'frozen') {
    if (isLockedTurnaround) {
      return `bg-[#DF7474]/20 border border-dashed border-[#DF7474]/85 text-[#F7C6C6] z-20 ${ring}`;
    }
    return isInFlight
      ? `bg-[#DF7474]/42 border border-[#F08A8A] text-[#FDE4E4] z-20 ${ring}`
      : `bg-[#DF7474]/30 border border-[#DF7474] text-[#F7C6C6] z-20 ${ring}`;
  }
  if (kind === 'pending') {
    return `bg-[#80B5E0]/25 border border-dashed border-[#80B5E0] text-[#CBE2F6] z-10 ${ring}`;
  }
  if (kind === 'turnaround') {
    return `bg-[var(--status-warning)]/75 text-[#141414] z-10 ${siblingDim} ${ring}`;
  }
  // Flight leg
  const plannedBorder = source === 'planned' ? 'border border-dashed border-white/80' : '';
  const throughStyle = isThroughGroup
    ? 'border-b-2 border-[#65B88A]'
    : '';
  return `bg-[var(--accent)] text-[var(--on-accent)] z-10 ${plannedBorder} ${throughStyle} ${siblingDim} ${ring}`;
}

export function RouteEditorScreen({ world, locale }: RouteEditorScreenProps) {
  const { t } = useTranslation(['common', 'errors']);
  const draft = useAppStore((s) => s.routeEditorDraft);
  const patchDraft = useAppStore((s) => s.patchRouteEditorDraft);
  const markRouteEditorSubmitted = useAppStore((s) => s.markRouteEditorSubmitted);
  const setActiveScreen = useAppStore((s) => s.setActiveScreen);
  const setLastError = useAppStore((s) => s.setLastError);
  const recentAirportIds = useAppStore((s) => s.recentAirportIds);
  const recordRecentAirport = useAppStore((s) => s.recordRecentAirport);
  const startMapPick = useAppStore((s) => s.startMapPick);
  const suspendedForMapPick = useAppStore((s) => s.suspendedForMapPick);
  const timetableTimezoneMode = useAppStore((s) => s.timetableTimezoneMode);
  const setTimetableTimezoneMode = useAppStore((s) => s.setTimetableTimezoneMode);
  const timetableAxisMode = useAppStore((s) => s.timetableAxisMode);
  const setTimetableAxisMode = useAppStore((s) => s.setTimetableAxisMode);
  const openMultiAircraftModal = useAppStore((s) => s.openMultiAircraftModal);
  const pendingScheduleHandoff = useAppStore((s) => s.pendingScheduleHandoff);
  const consumeScheduleHandoff = useAppStore((s) => s.consumeScheduleHandoff);
  const corridorDraftsByWorldId = useAppStore((s) => s.corridorDraftsByWorldId);

  const [forecast, setForecast] = useState<ForecastResponse | null>(null);
  const [proposal, setProposal] = useState<AutoSpaceProposal | null>(null);
  const [submitNotice, setSubmitNotice] = useState<string | null>(null);
  const [selectedGanttBlockId, setSelectedGanttBlockId] = useState<string | null>(null);
  const [aircraftPickerOpen, setAircraftPickerOpen] = useState(false);
  const [cabinModalMode, setCabinModalMode] = useState<'planned' | 'buy_draft' | null>(null);
  const [cabinServerError, setCabinServerError] = useState<string | null>(null);
  const [autoCapImpossibleByPair, setAutoCapImpossibleByPair] = useState<
    Readonly<Record<string, DispatchBottleneckReason>>
  >({});
  const [routeBookSearch, setRouteBookSearch] = useState('');
  const [legDepInputDrafts, setLegDepInputDrafts] = useState<Readonly<Record<string, string>>>({});

  const airportsQuery = useAirportsQuery(world.worldId, world.stateVersion);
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

  const airports = useMemo(() => airportsQuery.data?.airports ?? [], [airportsQuery.data?.airports]);
  const airportById = useMemo(() => {
    const map = new Map<string, PublicAirportView>();
    for (const ap of airports) map.set(ap.id, ap);
    return map;
  }, [airports]);

  const aircraftTypes = useMemo(() => fleetQuery.data?.aircraftTypes ?? [], [fleetQuery.data?.aircraftTypes]);
  const ownedFleet = useMemo(
    () => (fleetQuery.data?.fleet ?? []).filter((ac) => ac.lifecycle !== 'sold'),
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
  const ownServices = effectiveOwnNetwork.services;
  const ownThrough = effectiveOwnNetwork.throughServices;

  const selectedPlannedAircraft: PlannedAircraftView | null = useMemo(() => {
    if (draft.assignmentMode !== 'existing') return null;
    if (draft.aircraftId.startsWith(PLANNED_AIRCRAFT_PREFIX)) {
      const key = draft.aircraftId.slice(PLANNED_AIRCRAFT_PREFIX.length);
      const matched = plannedFleet.find((pf) => pf.planningKey === key);
      if (matched) return matched;
    }
    if (ownedFleet.length === 0 && plannedFleet.length > 0) {
      return plannedFleet[0] ?? null;
    }
    return null;
  }, [draft.aircraftId, draft.assignmentMode, ownedFleet.length, plannedFleet]);

  const selectedAircraft = useMemo(() => {
    if (draft.assignmentMode !== 'existing' || selectedPlannedAircraft !== null) return null;
    return ownedFleet.find((a) => a.id === draft.aircraftId) ?? ownedFleet[0] ?? null;
  }, [draft.aircraftId, draft.assignmentMode, ownedFleet, selectedPlannedAircraft]);

  const selectedAircraftSelectValue = selectedPlannedAircraft
    ? `${PLANNED_AIRCRAFT_PREFIX}${selectedPlannedAircraft.planningKey}`
    : (selectedAircraft?.id ?? '');

  const effectiveAircraftType = useMemo(() => {
    const typeId =
      draft.assignmentMode === 'existing'
        ? (selectedPlannedAircraft?.typeId ?? selectedAircraft?.typeId ?? draft.buyTypeId)
        : draft.buyTypeId;
    return aircraftTypes.find((at) => at.id === typeId) ?? aircraftTypes[0] ?? null;
  }, [aircraftTypes, draft.assignmentMode, draft.buyTypeId, selectedAircraft, selectedPlannedAircraft]);

  const minTurnaround = effectiveAircraftType?.turnaroundMinutes ?? 45;

  const committedOwnedBaseIds = useMemo(
    () =>
      world.player.operatingBaseIds.length > 0
        ? world.player.operatingBaseIds
        : [world.player.homeAirportId],
    [world.player.homeAirportId, world.player.operatingBaseIds],
  );

  // Eligible bases for new Buy+Schedule plans (owned + all currently queued EstablishBase plans)
  const buyBaseScope = useMemo(
    () =>
      computeEligibleBaseIdsForPlan({
        committedOperatingBaseIds: committedOwnedBaseIds,
        homeAirportId: world.player.homeAirportId,
        pendingPlans,
        targetPlanId: null,
      }),
    [committedOwnedBaseIds, pendingPlans, world.player.homeAirportId],
  );

  // Eligible bases for amending the currently selected planned aircraft (respects queueOrder)
  const plannedBaseScope = useMemo(
    () =>
      selectedPlannedAircraft
        ? computeEligibleBaseIdsForPlan({
            committedOperatingBaseIds: committedOwnedBaseIds,
            homeAirportId: world.player.homeAirportId,
            pendingPlans,
            targetPlanId: selectedPlannedAircraft.planId,
          })
        : buyBaseScope,
    [
      buyBaseScope,
      committedOwnedBaseIds,
      pendingPlans,
      selectedPlannedAircraft,
      world.player.homeAirportId,
    ],
  );

  const ownedBaseIds = useMemo(
    () => [...buyBaseScope.allEligibleBaseIds],
    [buyBaseScope.allEligibleBaseIds],
  );
  const ownedBaseSet = useMemo(() => new Set<string>(ownedBaseIds), [ownedBaseIds]);
  const plannedBaseSet = useMemo(
    () => new Set<string>(plannedBaseScope.allEligibleBaseIds),
    [plannedBaseScope.allEligibleBaseIds],
  );
  const ownedBaseAirports = useMemo(
    () => airports.filter((ap) => ownedBaseSet.has(ap.id)),
    [airports, ownedBaseSet],
  );

  // Effective Stop 1 (Base):
  // - Committed existing aircraft: locked to aircraft maintenance base
  // - Planned aircraft: uses optional `plannedBaseOverrideId` (if eligible at its queueOrder) else `plannedBaseId`
  // - Buy + Schedule: restricted to owned + planned operating bases
  const effectiveBaseAirportId = useMemo(() => {
    if (draft.assignmentMode === 'existing') {
      if (selectedPlannedAircraft) {
        if (
          draft.plannedBaseOverrideId &&
          plannedBaseSet.has(draft.plannedBaseOverrideId)
        ) {
          return draft.plannedBaseOverrideId;
        }
        return selectedPlannedAircraft.plannedBaseId;
      }
      if (selectedAircraft) return selectedAircraft.maintenanceBaseId;
    }
    const candidate = draft.waves[0]?.stopAirportIds[0] ?? draft.stopAirportIds[0];
    if (candidate && ownedBaseSet.has(candidate)) {
      return candidate;
    }
    return ownedBaseIds[0] ?? world.player.homeAirportId;
  }, [
    draft.assignmentMode,
    draft.plannedBaseOverrideId,
    draft.stopAirportIds,
    draft.waves,
    ownedBaseIds,
    ownedBaseSet,
    plannedBaseSet,
    selectedAircraft,
    selectedPlannedAircraft,
    world.player.homeAirportId,
  ]);

  const activeAircraftIdentityKey = useMemo(() => {
    if (draft.assignmentMode === 'buy_and_schedule') {
      return `buy:${draft.buyBatchRef.trim() || 'new-ac-1'}:${effectiveBaseAirportId}`;
    }
    if (selectedPlannedAircraft) {
      return `planned:${selectedPlannedAircraft.planningKey}`;
    }
    if (selectedAircraft) {
      return `committed:${selectedAircraft.id}`;
    }
    return 'none';
  }, [
    draft.assignmentMode,
    draft.buyBatchRef,
    effectiveBaseAirportId,
    selectedAircraft,
    selectedPlannedAircraft,
  ]);

  const committedPendingScheduleMatch = useMemo(
    () =>
      draft.assignmentMode === 'existing' && selectedAircraft
        ? findPendingSchedulePlanForCommittedTail(selectedAircraft.id, pendingPlans)
        : null,
    [draft.assignmentMode, pendingPlans, selectedAircraft],
  );

  const persistedRotationsForSelectedAircraft = useMemo<readonly RotationTemplate[]>(() => {
    if (draft.assignmentMode !== 'existing') return [];
    if (selectedPlannedAircraft) {
      return selectedPlannedAircraft.plannedScheduleRevision?.rotations ?? [];
    }
    if (selectedAircraft) {
      if (committedPendingScheduleMatch) {
        return committedPendingScheduleMatch.rotations;
      }
      const latestRev =
        selectedAircraft.pendingRevisions[selectedAircraft.pendingRevisions.length - 1] ??
        selectedAircraft.activeRevision;
      return latestRev?.rotations ?? [];
    }
    return [];
  }, [
    committedPendingScheduleMatch,
    draft.assignmentMode,
    selectedAircraft,
    selectedPlannedAircraft,
  ]);

  const serviceEndpointsById = useMemo(() => {
    const map = new Map<string, { readonly originId: string; readonly destinationId: string }>();
    for (const svc of ownServices) {
      map.set(svc.id, { originId: svc.originId, destinationId: svc.destinationId });
    }
    return map;
  }, [ownServices]);

  const activeAircraftCabinConfig =
    draft.assignmentMode === 'existing'
      ? (selectedPlannedAircraft?.cabinConfig ?? selectedAircraft?.cabinConfig)
      : (draft.buyCabinConfig ?? undefined);

  const normalizeWaveStopsForBase = useCallback(
    (rawStops: readonly string[], baseId: string): readonly string[] => {
      const baseAp = airportById.get(baseId);
      const fallbackDest =
        pickDefaultDestinationForBase(
          baseAp,
          airports,
          effectiveAircraftType,
          undefined,
          activeAircraftCabinConfig,
        )?.id ?? '';
      if (rawStops.length < 2) {
        return fallbackDest ? [baseId, fallbackDest] : [baseId];
      }
      const next = [...rawStops];
      if (next.length === 2 && next[1] === baseId && next[0] && next[0] !== baseId) {
        return [baseId, next[0]];
      }
      next[0] = baseId;
      if (!next[1] || next[1] === baseId || (airportById.size > 0 && !airportById.has(next[1]))) {
        next[1] = fallbackDest;
      }
      return next.slice(0, 5);
    },
    [activeAircraftCabinConfig, airportById, airports, effectiveAircraftType],
  );

  const buildAutoDowngradedWaveIfNeeded = useCallback(
    (
      candidateWave: RotationWaveDraft,
      otherRotations: readonly RotationTemplate[],
      baseId: string,
    ): RotationWaveDraft => {
      const syncedDwells = syncWaveLegDwells(candidateWave, minTurnaround);
      const waveWithDwells: RotationWaveDraft = { ...candidateWave, legDwells: syncedDwells };
      const legs = expandWaveDraftLegs(waveWithDwells, minTurnaround);
      if (legs.length === 0 || airportById.size === 0) return waveWithDwells;
      const svcs = derivePhysicalServicesForLegs({
        legs,
        existingOwnServices: ownServices,
        airportById,
        aircraftType: effectiveAircraftType,
        aircraftCabinConfig: activeAircraftCabinConfig,
        overrides: draft.serviceOverrides,
      });
      const blkMap = new Map<string, number>();
      const dstMap = new Map<string, string>();
      for (const s of ownServices) {
        const orig = airportById.get(s.originId);
        const dest = airportById.get(s.destinationId);
        if (orig && dest) {
          blkMap.set(
            s.id,
            estimateBlockMinutes(
              estimateDistanceMeters(orig, dest),
              effectiveAircraftType?.cruiseKmh ?? 830,
            ),
          );
          dstMap.set(s.id, s.destinationId);
        }
      }
      for (const s of svcs) {
        blkMap.set(s.serviceId, s.blockMinutes);
        dstMap.set(s.serviceId, s.destinationId);
      }
      const occ = validateWaveDayOccupancy({
        wave: waveWithDwells,
        otherWavesRotations: otherRotations,
        airportById,
        resolvedServices: svcs,
        blockMinutesByServiceId: blkMap,
        destinationByServiceId: dstMap,
        minTurnaroundMinutes: minTurnaround,
        maintenanceBaseId: baseId,
      });
      if (occ.currentSelectionValid) {
        return waveWithDwells;
      }
      const fallbackDays = chooseDefaultCadenceForWave({
        wave: waveWithDwells,
        otherWavesRotations: otherRotations,
        airportById,
        resolvedServices: svcs,
        blockMinutesByServiceId: blkMap,
        destinationByServiceId: dstMap,
        minTurnaroundMinutes: minTurnaround,
        maintenanceBaseId: baseId,
      });
      return {
        ...waveWithDwells,
        operatingDays:
          countActiveWeekdays(fallbackDays) > 0 ? fallbackDays : waveWithDwells.operatingDays,
      };
    },
    [
      activeAircraftCabinConfig,
      airportById,
      draft.serviceOverrides,
      effectiveAircraftType,
      minTurnaround,
      ownServices,
    ],
  );

  const handoffCandidates = useMemo<readonly ScheduleHandoffAircraftCandidate[]>(() => {
    const typeById = new Map<string, AircraftTypeFixture>(
      aircraftTypes.map((at) => [at.id, at] as const),
    );
    const list: ScheduleHandoffAircraftCandidate[] = [];
    for (const ac of ownedFleet) {
      const pendingMatch = findPendingSchedulePlanForCommittedTail(ac.id, pendingPlans);
      const latestRev =
        ac.pendingRevisions[ac.pendingRevisions.length - 1] ?? ac.activeRevision;
      list.push({
        aircraftSelectKey: ac.id,
        identityKey: `committed:${ac.id}`,
        kind: 'committed',
        aircraftRef: { aircraftId: ac.id },
        baseId: ac.maintenanceBaseId,
        aircraftType: typeById.get(ac.typeId) ?? null,
        ...(ac.cabinConfig !== undefined ? { cabinConfig: ac.cabinConfig } : {}),
        rotations: pendingMatch ? pendingMatch.rotations : (latestRev?.rotations ?? []),
      });
    }
    for (const pf of plannedFleet) {
      list.push({
        aircraftSelectKey: `${PLANNED_AIRCRAFT_PREFIX}${pf.planningKey}`,
        identityKey: `planned:${pf.planningKey}`,
        kind: 'planned',
        aircraftRef: { batchRef: pf.batchRef },
        baseId: pf.plannedBaseId,
        aircraftType: typeById.get(pf.typeId) ?? null,
        ...(pf.cabinConfig !== undefined ? { cabinConfig: pf.cabinConfig } : {}),
        rotations: pf.plannedScheduleRevision?.rotations ?? [],
      });
    }
    return list;
  }, [aircraftTypes, ownedFleet, pendingPlans, plannedFleet]);

  const areScheduleQueriesReady =
    airports.length > 0 &&
    !fleetQuery.isLoading &&
    !routesQuery.isLoading &&
    !planProjectionQuery.isLoading;

  // Hydrate / decompile aircraft waves when switching aircraft or receiving an external schedule handoff intent
  useEffect(() => {
    if (!areScheduleQueriesReady) return;

    if (pendingScheduleHandoff !== null) {
      const resolved = resolveScheduleHandoff({
        intent: pendingScheduleHandoff,
        candidates: handoffCandidates,
        ownServices,
        ownedBaseIds: committedOwnedBaseIds,
        plannedEligibleBaseIds: ownedBaseIds,
        homeAirportId: world.player.homeAirportId,
        airports,
        airportById,
        aircraftTypes,
        defaultBuyTypeId: draft.buyTypeId || aircraftTypes[0]?.id || '',
        buyBatchRef: draft.buyBatchRef,
        currentServiceOverrides: draft.serviceOverrides,
        createWaveId: createNextWaveId,
      });

      consumeScheduleHandoff(pendingScheduleHandoff.handoffNonce);
      patchDraft({
        assignmentMode: resolved.assignmentMode,
        aircraftId: resolved.aircraftId,
        ...(resolved.buyTypeId !== undefined ? { buyTypeId: resolved.buyTypeId } : {}),
        plannedBaseOverrideId: resolved.plannedBaseOverrideId,
        waves: resolved.waves,
        activeWaveId: resolved.activeWaveId,
        hydratedAircraftKey: resolved.hydratedAircraftKey,
        serviceOverrides: resolved.serviceOverrides,
        effectiveFromMinute: '',
      });
      return;
    }

    if (activeAircraftIdentityKey === 'none') return;

    if (draft.hydratedAircraftKey !== activeAircraftIdentityKey) {
      if (persistedRotationsForSelectedAircraft.length > 0) {
        const decompiled = decompileScheduleToWaves({
          rotations: persistedRotationsForSelectedAircraft,
          serviceEndpointsById,
          airportById,
          minTurnaroundMinutes: minTurnaround,
        });
        const firstDecompiled = decompiled[0];
        if (firstDecompiled) {
          patchDraft({
            waves: decompiled,
            activeWaveId: firstDecompiled.waveId,
            hydratedAircraftKey: activeAircraftIdentityKey,
          });
          return;
        }
      }

      const seedStops = normalizeWaveStopsForBase(
        draft.waves[0]?.stopAirportIds.length
          ? draft.waves[0].stopAirportIds
          : draft.stopAirportIds,
        effectiveBaseAirportId,
      );
      const baseWave = draft.waves[0]
        ? {
            ...draft.waves[0],
            stopAirportIds: seedStops,
          }
        : createDefaultWaveDraft('wave-1', seedStops, minTurnaround);
      const safeWave = buildAutoDowngradedWaveIfNeeded(
        baseWave,
        [],
        effectiveBaseAirportId,
      );
      patchDraft({
        waves: [safeWave],
        activeWaveId: safeWave.waveId,
        hydratedAircraftKey: activeAircraftIdentityKey,
      });
    }
  }, [
    activeAircraftIdentityKey,
    aircraftTypes,
    airportById,
    airports,
    areScheduleQueriesReady,
    buildAutoDowngradedWaveIfNeeded,
    committedOwnedBaseIds,
    consumeScheduleHandoff,
    draft.buyBatchRef,
    draft.buyTypeId,
    draft.hydratedAircraftKey,
    draft.serviceOverrides,
    draft.stopAirportIds,
    draft.waves,
    effectiveBaseAirportId,
    handoffCandidates,
    minTurnaround,
    normalizeWaveStopsForBase,
    ownServices,
    ownedBaseIds,
    patchDraft,
    pendingScheduleHandoff,
    persistedRotationsForSelectedAircraft,
    serviceEndpointsById,
    world.player.homeAirportId,
  ]);

  const effectiveWaves = useMemo<readonly RotationWaveDraft[]>(() => {
    const rawWaves =
      draft.waves.length > 0
        ? draft.waves
        : [createDefaultWaveDraft('wave-1', draft.stopAirportIds, minTurnaround)];
    return rawWaves.map((w) => {
      const normalizedStops = normalizeWaveStopsForBase(
        w.stopAirportIds,
        effectiveBaseAirportId,
      );
      const nextWave: RotationWaveDraft = {
        ...w,
        stopAirportIds: normalizedStops,
      };
      return {
        ...nextWave,
        legDwells: syncWaveLegDwells(nextWave, minTurnaround),
      };
    });
  }, [draft.stopAirportIds, draft.waves, effectiveBaseAirportId, minTurnaround, normalizeWaveStopsForBase]);

  const activeWaveIndex = useMemo(() => {
    const idx = effectiveWaves.findIndex((w) => w.waveId === draft.activeWaveId);
    return idx >= 0 ? idx : 0;
  }, [draft.activeWaveId, effectiveWaves]);

  const activeWave =
    effectiveWaves[activeWaveIndex] ??
    effectiveWaves[0] ??
    createDefaultWaveDraft('wave-1', draft.stopAirportIds, minTurnaround);

  const updateActiveWave = useCallback(
    (updater: (prev: RotationWaveDraft) => RotationWaveDraft) => {
      const nextWaves = effectiveWaves.map((w) =>
        w.waveId === activeWave.waveId ? updater(w) : w,
      );
      patchDraft({
        waves: nextWaves,
        activeWaveId: activeWave.waveId,
      });
    },
    [activeWave.waveId, effectiveWaves, patchDraft],
  );

  const effectiveStopIds = activeWave.stopAirportIds;
  const expandedLegs = useMemo(
    () => expandWaveDraftLegs(activeWave, minTurnaround),
    [activeWave, minTurnaround],
  );

  const allWavesExpandedLegs = useMemo(() => {
    const byWave = new Map<string, readonly ExpandedRotationLeg[]>();
    const combined: ExpandedRotationLeg[] = [];
    for (const w of effectiveWaves) {
      const legs = expandWaveDraftLegs(w, minTurnaround);
      byWave.set(w.waveId, legs);
      combined.push(...legs);
    }
    return { byWave, combined };
  }, [effectiveWaves, minTurnaround]);

  const customLoopBroken = useMemo(() => {
    if (activeWave.structureMode !== 'custom' || expandedLegs.length === 0) return false;
    const first = expandedLegs[0];
    const last = expandedLegs[expandedLegs.length - 1];
    if (!first || !last) return false;
    if (first.originId !== effectiveBaseAirportId || last.destinationId !== effectiveBaseAirportId) {
      return true;
    }
    for (let i = 1; i < expandedLegs.length; i += 1) {
      if (expandedLegs[i - 1]?.destinationId !== expandedLegs[i]?.originId) {
        return true;
      }
    }
    return false;
  }, [activeWave.structureMode, effectiveBaseAirportId, expandedLegs]);

  const anyIntermediateDwellTooLong = useMemo(() => {
    if (expandedLegs.length < 2) return false;
    return expandedLegs
      .slice(0, -1)
      .some((leg) => leg.dwellAfterArrivalMinutes > MAX_THROUGH_DWELL_MINUTES);
  }, [expandedLegs]);

  const resolvedServices = useMemo(
    () =>
      derivePhysicalServicesForLegs({
        legs: allWavesExpandedLegs.combined,
        existingOwnServices: ownServices,
        airportById,
        aircraftType: effectiveAircraftType,
        aircraftCabinConfig: activeAircraftCabinConfig,
        overrides: draft.serviceOverrides,
      }),
    [
      activeAircraftCabinConfig,
      airportById,
      allWavesExpandedLegs.combined,
      draft.serviceOverrides,
      effectiveAircraftType,
      ownServices,
    ],
  );

  const resolvedThroughOffers = useMemo(() => {
    const seen = new Set<string>();
    const merged: ResolvedDraftThroughOffer[] = [];
    for (const w of effectiveWaves) {
      const wLegs = allWavesExpandedLegs.byWave.get(w.waveId) ?? [];
      const offers = deriveThroughOffersForLegs({
        legs: wLegs,
        resolvedServices,
        existingThroughServices: ownThrough,
        airportById,
        overrides: draft.throughOverrides,
      });
      for (const offer of offers) {
        if (seen.has(offer.chainKey)) continue;
        seen.add(offer.chainKey);
        merged.push(offer);
      }
    }
    return merged;
  }, [
    airportById,
    allWavesExpandedLegs.byWave,
    draft.throughOverrides,
    effectiveWaves,
    ownThrough,
    resolvedServices,
  ]);

  const serviceByPair = useMemo(() => {
    const map = new Map<string, ResolvedDraftService>();
    for (const s of resolvedServices) map.set(s.pairKey, s);
    return map;
  }, [resolvedServices]);

  const nextBoundary = fleetQuery.data?.nextBoundaryMinute ?? world.simMinute;
  const earliestUnfrozen =
    selectedPlannedAircraft?.effectiveFromMinute ??
    selectedAircraft?.earliestUnfrozenTransitionMinute ??
    nextBoundary;
  const defaultSafeEffective = Math.max(nextBoundary, earliestUnfrozen);
  const resolvedEffectiveMinute =
    draft.effectiveFromMinute.trim().length > 0 && Number.isFinite(Number(draft.effectiveFromMinute))
      ? Math.max(0, Math.floor(Number(draft.effectiveFromMinute)))
      : defaultSafeEffective;

  const activeDays = useMemo(
    () => weekdayFlagsToIndices(activeWave.operatingDays),
    [activeWave.operatingDays],
  );

  const aircraftRef: AircraftRef = useMemo(() => {
    if (draft.assignmentMode === 'existing') {
      if (selectedPlannedAircraft) {
        return { batchRef: selectedPlannedAircraft.batchRef };
      }
      if (selectedAircraft) {
        return { aircraftId: selectedAircraft.id };
      }
    }
    return { batchRef: draft.buyBatchRef.trim() || 'new-ac-1' };
  }, [draft.assignmentMode, draft.buyBatchRef, selectedAircraft, selectedPlannedAircraft]);

  const firstLeg = expandedLegs[0] ?? null;
  const firstLegOrigin = firstLeg ? airportById.get(firstLeg.originId) ?? null : null;
  const firstLegDest = firstLeg ? airportById.get(firstLeg.destinationId) ?? null : null;
  const firstLegService = firstLeg ? serviceByPair.get(firstLeg.pairKey) ?? null : null;

  const compiledMultiWave = useMemo(() => {
    const serviceIdByPair = new Map<string, string>();
    for (const s of resolvedServices) serviceIdByPair.set(s.pairKey, s.serviceId);
    const rotationsByWaveId = new Map<string, readonly RotationTemplate[]>();
    const waveIdByRotationId = new Map<string, string>();
    const allRotations: RotationTemplate[] = [];

    for (let idx = 0; idx < effectiveWaves.length; idx += 1) {
      const w = effectiveWaves[idx];
      if (!w) continue;
      const wLegs = allWavesExpandedLegs.byWave.get(w.waveId) ?? [];
      const wFirst = wLegs[0];
      if (!wFirst) {
        rotationsByWaveId.set(w.waveId, []);
        continue;
      }
      const wOrig = airportById.get(wFirst.originId);
      const wDest = airportById.get(wFirst.destinationId);
      if (!wOrig || !wDest) {
        rotationsByWaveId.set(w.waveId, []);
        continue;
      }
      const wFirstSvc = serviceByPair.get(wFirst.pairKey);
      const rots = compileWaveToRotations({
        wave: w,
        waveIndex: idx,
        aircraftRef,
        minTurnaroundMinutes: minTurnaround,
        serviceIdByPair,
        originUtcOffsetMinutes: wOrig.utcOffsetMinutes,
        destinationUtcOffsetMinutes: wDest.utcOffsetMinutes,
        firstLegBlockMinutes: wFirstSvc?.blockMinutes ?? 90,
        rotationPrefix: effectiveWaves.length === 1 ? 'ROT' : `ROT_W${String(idx + 1)}`,
      });
      rotationsByWaveId.set(w.waveId, rots);
      for (const r of rots) {
        waveIdByRotationId.set(r.rotationId, w.waveId);
        allRotations.push(r);
      }
    }

    allRotations.sort((a, b) => a.departureMinuteOfWeek - b.departureMinuteOfWeek);
    return {
      rotations: allRotations,
      rotationsByWaveId,
      waveIdByRotationId,
    };
  }, [
    aircraftRef,
    airportById,
    allWavesExpandedLegs.byWave,
    effectiveWaves,
    minTurnaround,
    resolvedServices,
    serviceByPair,
  ]);

  const draftRotations = compiledMultiWave.rotations;

  const otherWavesRotations = useMemo(() => {
    const list: RotationTemplate[] = [];
    for (const w of effectiveWaves) {
      if (w.waveId === activeWave.waveId) continue;
      list.push(...(compiledMultiWave.rotationsByWaveId.get(w.waveId) ?? []));
    }
    return list;
  }, [activeWave.waveId, compiledMultiWave.rotationsByWaveId, effectiveWaves]);

  const allBlockAndDestMaps = useMemo(() => {
    const blockMap = new Map<string, number>();
    const labelMap = new Map<string, string>();
    const destinationMap = new Map<string, string>();
    for (const s of ownServices) {
      const orig = airportById.get(s.originId);
      const dest = airportById.get(s.destinationId);
      if (orig && dest) {
        blockMap.set(
          s.id,
          estimateBlockMinutes(
            estimateDistanceMeters(orig, dest),
            effectiveAircraftType?.cruiseKmh ?? 830,
          ),
        );
        labelMap.set(s.id, `${orig.iataCode}→${dest.iataCode}`);
        destinationMap.set(s.id, s.destinationId);
      }
    }
    for (const s of resolvedServices) {
      blockMap.set(s.serviceId, s.blockMinutes);
      labelMap.set(s.serviceId, `${s.originIata}→${s.destinationIata}`);
      destinationMap.set(s.serviceId, s.destinationId);
    }
    return { blockMap, labelMap, destinationMap };
  }, [airportById, effectiveAircraftType?.cruiseKmh, ownServices, resolvedServices]);

  const activeWaveLegTimings = useMemo(
    () =>
      computeWaveLegTimings({
        wave: activeWave,
        airportById,
        resolvedServices,
        minTurnaroundMinutes: minTurnaround,
        maintenanceBaseId: effectiveBaseAirportId,
      }),
    [activeWave, airportById, effectiveBaseAirportId, minTurnaround, resolvedServices],
  );

  const frozenWeekIntervalsUtc = useMemo(() => {
    if (draft.assignmentMode !== 'existing' || !selectedAircraft) return [];
    const intervals: { readonly startWeekMin: number; readonly durationMinutes: number }[] = [];
    if (resolvedEffectiveMinute < earliestUnfrozen) {
      const dur = Math.min(MINUTES_PER_WEEK, earliestUnfrozen - resolvedEffectiveMinute);
      intervals.push({
        startWeekMin: floorMod(resolvedEffectiveMinute, MINUTES_PER_WEEK),
        durationMinutes: dur,
      });
    }
    for (const occ of selectedAircraft.nextOccurrences) {
      if (!occ.frozen && (occ.reservedSeats ?? 0) === 0) continue;
      const safeEnd = occ.arrivalMinute + minTurnaround;
      if (safeEnd > resolvedEffectiveMinute && occ.departureMinute < resolvedEffectiveMinute + MINUTES_PER_WEEK) {
        intervals.push({
          startWeekMin: floorMod(occ.departureMinute, MINUTES_PER_WEEK),
          durationMinutes: Math.max(1, safeEnd - occ.departureMinute),
        });
      }
    }
    return intervals;
  }, [
    draft.assignmentMode,
    earliestUnfrozen,
    minTurnaround,
    resolvedEffectiveMinute,
    selectedAircraft,
  ]);

  const activeWaveOccupancy = useMemo(
    () =>
      validateWaveDayOccupancy({
        wave: activeWave,
        otherWavesRotations,
        airportById,
        resolvedServices,
        blockMinutesByServiceId: allBlockAndDestMaps.blockMap,
        destinationByServiceId: allBlockAndDestMaps.destinationMap,
        minTurnaroundMinutes: minTurnaround,
        maintenanceBaseId: effectiveBaseAirportId,
        frozenWeekIntervalsUtc,
      }),
    [
      activeWave,
      airportById,
      allBlockAndDestMaps.blockMap,
      allBlockAndDestMaps.destinationMap,
      effectiveBaseAirportId,
      frozenWeekIntervalsUtc,
      minTurnaround,
      otherWavesRotations,
      resolvedServices,
    ],
  );

  // Route Book picker items starting at effectiveBaseAirportId (corridor drafts + active/queued services)
  const routeBookItems = useMemo(() => {
    interface RouteBookOption {
      readonly key: string;
      readonly label: string;
      readonly stopAirportIds: readonly string[];
      readonly loopPattern: RouteLoopPattern;
      readonly serviceOverrides: Readonly<Record<string, ServiceDraftOverride>>;
      readonly isQueuedOnly: boolean;
    }
    const items: RouteBookOption[] = [];
    const seenKeys = new Set<string>();

    const worldCorridors = corridorDraftsByWorldId[world.worldId] ?? [];
    for (const corr of worldCorridors) {
      if (corr.stopAirportIds[0] !== effectiveBaseAirportId || corr.stopAirportIds.length < 2) {
        continue;
      }
      const key = `${corr.loopPattern}:${corr.stopAirportIds.join('->')}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const stopCodes = corr.stopAirportIds
        .map((id) => airportById.get(id)?.iataCode ?? id)
        .join(corr.loopPattern === 'circular' ? ' → ' : ' ↔ ');
      items.push({
        key,
        label: stopCodes,
        stopAirportIds: corr.stopAirportIds,
        loopPattern: corr.loopPattern,
        serviceOverrides: corr.serviceOverrides,
        isQueuedOnly: false,
      });
    }

    const activeByPair = new Map<string, (typeof ownServices)[number]>();
    for (const svc of ownServices) {
      if (svc.lifecycle !== 'active') continue;
      activeByPair.set(makeAirportPairKey(svc.originId, svc.destinationId), svc);
    }

    for (const svc of ownServices) {
      if (svc.lifecycle !== 'active' || svc.originId !== effectiveBaseAirportId) continue;
      const key = `out_and_back:${svc.originId}->${svc.destinationId}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const origIata = airportById.get(svc.originId)?.iataCode ?? svc.originId;
      const destIata = airportById.get(svc.destinationId)?.iataCode ?? svc.destinationId;
      const retSvc = activeByPair.get(makeAirportPairKey(svc.destinationId, svc.originId));
      const overrides: Record<string, ServiceDraftOverride> = {
        [makeAirportPairKey(svc.originId, svc.destinationId)]: {
          serviceId: svc.id,
          fareDollars: String(Math.max(1, Math.round(Number(svc.fareCents) / 100))),
          maxBoardedPassengers: svc.maxBoardedPassengers ?? null,
        },
      };
      if (retSvc) {
        overrides[makeAirportPairKey(retSvc.originId, retSvc.destinationId)] = {
          serviceId: retSvc.id,
          fareDollars: String(Math.max(1, Math.round(Number(retSvc.fareCents) / 100))),
          maxBoardedPassengers: retSvc.maxBoardedPassengers ?? null,
        };
      }
      items.push({
        key,
        label: `${origIata} ↔ ${destIata} (${svc.id})`,
        stopAirportIds: [svc.originId, svc.destinationId],
        loopPattern: 'out_and_back',
        serviceOverrides: overrides,
        isQueuedOnly: svc.isQueuedOnly,
      });
    }

    const q = routeBookSearch.trim().toLowerCase();
    if (q.length === 0) return items;
    return items.filter((it) => it.label.toLowerCase().includes(q));
  }, [airportById, corridorDraftsByWorldId, effectiveBaseAirportId, ownServices, routeBookSearch, world.worldId]);

  const effectiveBaseAirport = useMemo(
    () => airportById.get(effectiveBaseAirportId) ?? null,
    [airportById, effectiveBaseAirportId],
  );

  const timetableDisplayOffsetMinutes =
    timetableTimezoneMode === 'base_local' && effectiveBaseAirport
      ? effectiveBaseAirport.utcOffsetMinutes
      : 0;

  const timetableActiveZoneLabel =
    timetableTimezoneMode === 'base_local' && effectiveBaseAirport
      ? `${effectiveBaseAirport.iataCode} UTC${formatFixedUtcOffset(asUtcOffsetMinutes(effectiveBaseAirport.utcOffsetMinutes))}`
      : 'UTC+00:00';

  const throughLegServiceIds = useMemo(() => {
    const set = new Set<string>();
    for (const offer of resolvedThroughOffers) {
      if (offer.enabled && offer.detourValid && !offer.dwellExceedsMax) {
        for (const svcId of offer.legServiceIds) {
          set.add(svcId);
        }
      }
    }
    return set;
  }, [resolvedThroughOffers]);

  const ganttLayout = useMemo(() => {
    const frozenOccurrences: GanttFrozenOccurrenceInput[] = [];
    if (draft.assignmentMode === 'existing' && selectedAircraft) {
      const seenFrozenIds = new Set<string>();
      const pushFrozenOcc = (
        occ: OwnAircraftView['nextOccurrences'][number],
        forceInFlight: boolean,
      ) => {
        if (seenFrozenIds.has(occ.id)) return;
        seenFrozenIds.add(occ.id);
        const origIata = airportById.get(occ.originId)?.iataCode ?? occ.originId;
        const destIata = airportById.get(occ.destinationId)?.iataCode ?? occ.destinationId;
        const isInFlight =
          forceInFlight ||
          occ.id === selectedAircraft.inFlightOccurrenceId ||
          (occ.departureMinute < world.simMinute && occ.arrivalMinute > world.simMinute);
        frozenOccurrences.push({
          id: occ.id,
          rotationId: occ.rotationId,
          serviceId: occ.serviceId,
          departureMinute: occ.departureMinute,
          arrivalMinute: occ.arrivalMinute,
          label: `${origIata}→${destIata}`,
          ...(occ.reservedSeats !== undefined ? { reservedSeats: occ.reservedSeats } : {}),
          ...(occ.dwellAfterArrivalMinutes !== undefined
            ? { dwellAfterArrivalMinutes: occ.dwellAfterArrivalMinutes }
            : {}),
          isInFlight,
        });
      };

      if (
        selectedAircraft.inFlightOccurrence &&
        selectedAircraft.inFlightOccurrence.arrivalMinute > world.simMinute
      ) {
        pushFrozenOcc(selectedAircraft.inFlightOccurrence, true);
      }

      for (const occ of selectedAircraft.nextOccurrences) {
        const isInFlight =
          occ.id === selectedAircraft.inFlightOccurrenceId ||
          (occ.departureMinute < world.simMinute && occ.arrivalMinute > world.simMinute);
        if (isInFlight || occ.frozen || (occ.reservedSeats ?? 0) > 0) {
          pushFrozenOcc(occ, isInFlight);
        }
      }
    }
    const pendingRotations =
      draft.assignmentMode === 'existing' && selectedAircraft
        ? selectedAircraft.pendingRevisions.flatMap((rev) => rev.rotations)
        : [];
    return computeGanttLayout({
      rotations: draftRotations,
      blockMinutesByServiceId: allBlockAndDestMaps.blockMap,
      labelByServiceId: allBlockAndDestMaps.labelMap,
      fallbackBlockMinutes: firstLegService?.blockMinutes ?? 90,
      minTurnaroundMinutes: minTurnaround,
      maintenanceBaseId: effectiveBaseAirportId,
      destinationByServiceId: allBlockAndDestMaps.destinationMap,
      displayOffsetMinutes: timetableDisplayOffsetMinutes,
      throughLegServiceIds,
      isPlanned:
        draft.assignmentMode === 'buy_and_schedule' || selectedPlannedAircraft !== null,
      frozenOccurrences,
      pendingRotations,
      waveIdByRotationId: compiledMultiWave.waveIdByRotationId,
      activeWaveId: activeWave.waveId,
      ...(draft.assignmentMode === 'existing' && selectedAircraft
        ? {
            currentSimMinute: world.simMinute,
            earliestUnfrozenTransitionMinute: selectedAircraft.earliestUnfrozenTransitionMinute,
            groundOccupancyUntilMinute: selectedAircraft.groundOccupancyUntilMinute,
          }
        : {}),
    });
  }, [
    activeWave.waveId,
    airportById,
    allBlockAndDestMaps.blockMap,
    allBlockAndDestMaps.destinationMap,
    allBlockAndDestMaps.labelMap,
    compiledMultiWave.waveIdByRotationId,
    draft.assignmentMode,
    draftRotations,
    effectiveBaseAirportId,
    firstLegService?.blockMinutes,
    minTurnaround,
    selectedAircraft,
    selectedPlannedAircraft,
    throughLegServiceIds,
    timetableDisplayOffsetMinutes,
    world.simMinute,
  ]);

  const selectedGanttBar: GanttBarSegment | null = useMemo(() => {
    if (!selectedGanttBlockId) return null;
    const direct = ganttLayout.bars.find((b) => b.id === selectedGanttBlockId);
    if (direct) return direct;
    const byContinuous = ganttLayout.continuousBars.find((b) => b.id === selectedGanttBlockId);
    if (byContinuous) {
      return (
        ganttLayout.bars.find(
          (b) =>
            b.rotationId === byContinuous.rotationId &&
            b.kind === byContinuous.kind &&
            b.startWeekMin === byContinuous.startWeekMin &&
            b.legId === byContinuous.legId,
        ) ??
        ganttLayout.bars.find(
          (b) =>
            b.rotationId === byContinuous.rotationId &&
            b.legId === byContinuous.legId &&
            b.kind === byContinuous.kind,
        ) ??
        null
      );
    }
    return null;
  }, [ganttLayout.bars, ganttLayout.continuousBars, selectedGanttBlockId]);

  const formatDayClockInDisplayZone = useCallback(
    (absMinute: number): string => {
      const shifted = floorMod(absMinute + timetableDisplayOffsetMinutes, MINUTES_PER_WEEK);
      const dIdx = Math.floor(shifted / MINUTES_PER_DAY);
      const minOfDay = shifted % MINUTES_PER_DAY;
      const dayKey = DAY_KEYS[dIdx] ?? 'mon';
      return `${t(`common:time.daysShort.${dayKey}`)} ${formatClockHhMm(Math.floor(minOfDay / 60), minOfDay % 60)}`;
    },
    [t, timetableDisplayOffsetMinutes],
  );

  const selectedBlockSourceLabel = useMemo(() => {
    if (!selectedGanttBar) return '';
    if (selectedGanttBar.kind === 'frozen' && selectedGanttBar.lockReason === 'in_flight') {
      return t('common:routes.blockSource.inFlight');
    }
    if (selectedGanttBar.source === 'frozen') {
      return t('common:routes.blockSource.frozen');
    }
    if (selectedGanttBar.source === 'planned') {
      return t('common:routes.blockSource.planned');
    }
    if (selectedGanttBar.source === 'pending') {
      return t('common:routes.blockSource.pending');
    }
    return t('common:routes.blockSource.draft');
  }, [selectedGanttBar, t]);

  const selectedBlockLockExplanation = useMemo(() => {
    if (!selectedGanttBar || selectedGanttBar.kind !== 'frozen') return null;
    const earliestSafeText = formatDayClockInDisplayZone(defaultSafeEffective);
    if (selectedGanttBar.lockReason === 'in_flight') {
      const landingText =
        selectedGanttBar.absoluteArrivalMinute !== undefined
          ? formatDayClockInDisplayZone(selectedGanttBar.absoluteArrivalMinute)
          : earliestSafeText;
      return t('common:routes.lockReasonInFlight', {
        landingTime: landingText,
        zone: timetableActiveZoneLabel,
        earliestSafe: earliestSafeText,
      });
    }
    if (selectedGanttBar.lockReason === 'booked') {
      return t('common:routes.lockReasonBooked', {
        seats: formatIntegerCount(selectedGanttBar.reservedSeats ?? 1, locale),
        earliestSafe: earliestSafeText,
      });
    }
    return t('common:routes.lockReasonDispatchFreeze', {
      earliestSafe: earliestSafeText,
    });
  }, [
    defaultSafeEffective,
    formatDayClockInDisplayZone,
    locale,
    selectedGanttBar,
    t,
    timetableActiveZoneLabel,
  ]);

  const handleDraftTimeNudge = useCallback(
    (deltaMinutes: -60 | -15 | 15 | 60) => {
      updateActiveWave((w) => {
        const nudged = nudgeLocalTime(w.lockedLocalHour, w.lockedLocalMinute, deltaMinutes);
        return {
          ...w,
          lockedLocalHour: nudged.hour,
          lockedLocalMinute: nudged.minute,
        };
      });
    },
    [updateActiveWave],
  );

  const derivedSampleTimes = useMemo(() => {
    if (!firstLegOrigin || !firstLegDest || expandedLegs.length === 0) return null;
    const firstDay = activeDays[0] ?? 0;
    const firstBlock = firstLegService?.blockMinutes ?? 90;
    const depUtc = computeWaveUtcDepartureMinute({
      dayIndex: firstDay,
      lockedLocalHour: activeWave.lockedLocalHour,
      lockedLocalMinute: activeWave.lockedLocalMinute,
      lockMode: activeWave.lockMode,
      referenceTimezone: activeWave.referenceTimezone,
      originUtcOffsetMinutes: firstLegOrigin.utcOffsetMinutes,
      destinationUtcOffsetMinutes: firstLegDest.utcOffsetMinutes,
      firstLegBlockMinutes: firstBlock,
    });
    const arrUtc = depUtc + firstBlock;

    let cursor = depUtc;
    let lastDepUtc = depUtc;
    let lastArrUtc = arrUtc;
    for (const leg of expandedLegs) {
      const svc = serviceByPair.get(leg.pairKey);
      const blk = svc?.blockMinutes ?? 90;
      lastDepUtc = cursor;
      lastArrUtc = cursor + blk;
      cursor = lastArrUtc + Math.max(minTurnaround, leg.dwellAfterArrivalMinutes);
    }
    const lastLeg = expandedLegs[expandedLegs.length - 1];
    const lastOrig = lastLeg ? airportById.get(lastLeg.originId) ?? firstLegDest : firstLegDest;
    const lastDest = lastLeg ? airportById.get(lastLeg.destinationId) ?? firstLegOrigin : firstLegOrigin;

    return {
      dep: formatAirportLocalTime(
        asSimMinute(depUtc),
        asUtcOffsetMinutes(firstLegOrigin.utcOffsetMinutes),
        locale,
      ).formatted,
      arr: formatAirportLocalTime(
        asSimMinute(arrUtc),
        asUtcOffsetMinutes(firstLegDest.utcOffsetMinutes),
        locale,
      ).formatted,
      retDep: formatAirportLocalTime(
        asSimMinute(lastDepUtc),
        asUtcOffsetMinutes(lastOrig.utcOffsetMinutes),
        locale,
      ).formatted,
      retArr: formatAirportLocalTime(
        asSimMinute(lastArrUtc),
        asUtcOffsetMinutes(lastDest.utcOffsetMinutes),
        locale,
      ).formatted,
    };
  }, [
    activeDays,
    activeWave.lockMode,
    activeWave.lockedLocalHour,
    activeWave.lockedLocalMinute,
    activeWave.referenceTimezone,
    airportById,
    expandedLegs,
    firstLegDest,
    firstLegOrigin,
    firstLegService?.blockMinutes,
    locale,
    minTurnaround,
    serviceByPair,
  ]);

  const handleStopChange = (stopIndex: number, airportId: string) => {
    const next = [...effectiveStopIds];
    next[stopIndex] = airportId;
    if (stopIndex === 0 && draft.assignmentMode === 'existing' && selectedPlannedAircraft) {
      const fallbackStop1 =
        pickDefaultDestinationForBase(
          airportById.get(airportId),
          airports,
          effectiveAircraftType,
          undefined,
          activeAircraftCabinConfig,
        )?.id ?? airportId;
      if (next[1] === airportId) {
        next[1] = fallbackStop1;
      }
      const nextWaves = effectiveWaves.map((w) => {
        const wStops = [...w.stopAirportIds];
        wStops[0] = airportId;
        if (wStops[1] === airportId) wStops[1] = next[1] ?? fallbackStop1;
        return w.waveId === activeWave.waveId
          ? buildAutoDowngradedWaveIfNeeded(
              { ...w, stopAirportIds: next },
              otherWavesRotations,
              airportId,
            )
          : { ...w, stopAirportIds: wStops };
      });
      patchDraft({
        plannedBaseOverrideId: airportId,
        waves: nextWaves,
      });
    } else if (stopIndex === 0 && draft.assignmentMode === 'buy_and_schedule') {
      const fallbackStop1 =
        pickDefaultDestinationForBase(
          airportById.get(airportId),
          airports,
          effectiveAircraftType,
          undefined,
          activeAircraftCabinConfig,
        )?.id ?? airportId;
      if (next[1] === airportId) {
        next[1] = fallbackStop1;
      }
      const nextWaves = effectiveWaves.map((w) => {
        const wStops = [...w.stopAirportIds];
        wStops[0] = airportId;
        if (wStops[1] === airportId) wStops[1] = next[1] ?? fallbackStop1;
        return w.waveId === activeWave.waveId
          ? buildAutoDowngradedWaveIfNeeded(
              { ...w, stopAirportIds: next },
              otherWavesRotations,
              airportId,
            )
          : { ...w, stopAirportIds: wStops };
      });
      patchDraft({ waves: nextWaves });
    } else {
      updateActiveWave((w) =>
        buildAutoDowngradedWaveIfNeeded(
          { ...w, stopAirportIds: next },
          otherWavesRotations,
          effectiveBaseAirportId,
        ),
      );
    }
    recordRecentAirport(asAirportId(airportId));
  };

  const handleSelectCatalogAircraft = useCallback(
    (acType: AircraftTypeFixture) => {
      patchDraft({ buyTypeId: acType.id, buyCabinConfig: null });
      setAircraftPickerOpen(false);
    },
    [patchDraft],
  );

  const routeEligibilityResults = useMemo<{
    readonly eligible: AirportEligibilityResult;
    readonly zeroCapacity: AirportEligibilityResult;
    readonly notBase: AirportEligibilityResult;
    readonly runwayTooShort: AirportEligibilityResult;
    readonly runwayWarning: AirportEligibilityResult;
  }>(
    () => ({
      eligible: { eligible: true },
      zeroCapacity: {
        eligible: false,
        badgeLabel: t('common:airportPicker.badgeZeroCapacity'),
        badgeTone: 'danger',
        reason: t('common:airportPicker.ineligibleZeroCapacity'),
      },
      notBase: {
        eligible: false,
        badgeLabel: t('common:airportPicker.badgeNotBase'),
        badgeTone: 'warning',
        reason: t('common:airportPicker.ineligibleNotOperatingBase'),
      },
      runwayTooShort: {
        eligible: false,
        badgeLabel: t('common:airportPicker.badgeRunwayIncompatible'),
        badgeTone: 'danger',
        reason: t('common:airportPicker.ineligibleRunwayTooShort'),
      },
      runwayWarning: {
        eligible: true,
        badgeLabel: t('common:airportPicker.badgeRunwayWarning'),
        badgeTone: 'warning',
        reason: t('common:airportPicker.warningRunwayOrElevation'),
      },
    }),
    [t],
  );

  const evaluateOperatingBaseEligibility = useCallback(
    (ap: PublicAirportView, scopeSet: ReadonlySet<string>): AirportEligibilityResult => {
      if (!isAirportOperationalForBase(ap)) {
        return routeEligibilityResults.zeroCapacity;
      }
      if (!scopeSet.has(ap.id)) {
        return routeEligibilityResults.notBase;
      }
      if (effectiveAircraftType) {
        const compat = checkBaseAirportAircraftCompatibility(
          ap,
          effectiveAircraftType,
          activeAircraftCabinConfig,
        );
        if (!compat.compatible) {
          return routeEligibilityResults.runwayTooShort;
        }
      }
      return routeEligibilityResults.eligible;
    },
    [activeAircraftCabinConfig, effectiveAircraftType, routeEligibilityResults],
  );

  const evaluateOwnedBaseEligibility = useCallback(
    (ap: PublicAirportView) => evaluateOperatingBaseEligibility(ap, ownedBaseSet),
    [evaluateOperatingBaseEligibility, ownedBaseSet],
  );

  const isOwnedBaseEligible = useCallback(
    (ap: PublicAirportView): boolean => {
      if (!ownedBaseSet.has(ap.id) || !isAirportOperationalForBase(ap)) return false;
      if (effectiveAircraftType) {
        return checkBaseAirportAircraftCompatibility(
          ap,
          effectiveAircraftType,
          activeAircraftCabinConfig,
        ).compatible;
      }
      return true;
    },
    [activeAircraftCabinConfig, effectiveAircraftType, ownedBaseSet],
  );

  const evaluatePlannedBaseEligibility = useCallback(
    (ap: PublicAirportView) => evaluateOperatingBaseEligibility(ap, plannedBaseSet),
    [evaluateOperatingBaseEligibility, plannedBaseSet],
  );

  const isPlannedBaseEligible = useCallback(
    (ap: PublicAirportView): boolean => {
      if (!plannedBaseSet.has(ap.id) || !isAirportOperationalForBase(ap)) return false;
      if (effectiveAircraftType) {
        return checkBaseAirportAircraftCompatibility(
          ap,
          effectiveAircraftType,
          activeAircraftCabinConfig,
        ).compatible;
      }
      return true;
    },
    [activeAircraftCabinConfig, effectiveAircraftType, plannedBaseSet],
  );

  const evaluateDestinationEligibility = useCallback(
    (ap: PublicAirportView): AirportEligibilityResult => {
      if (!isAirportOperationalForBase(ap)) {
        return routeEligibilityResults.zeroCapacity;
      }
      if (effectiveAircraftType) {
        const compat = checkBaseAirportAircraftCompatibility(
          ap,
          effectiveAircraftType,
          activeAircraftCabinConfig,
        );
        if (!compat.compatible) {
          return routeEligibilityResults.runwayWarning;
        }
      }
      return routeEligibilityResults.eligible;
    },
    [activeAircraftCabinConfig, effectiveAircraftType, routeEligibilityResults],
  );

  const operationalAirportIdSet = useMemo(() => {
    const set = new Set<string>();
    for (const ap of airports) {
      if (isAirportOperationalForBase(ap)) {
        set.add(ap.id);
      }
    }
    return set;
  }, [airports]);

  const handleAmendPlannedCabinInSchedule = async (nextCabinConfig: AircraftCabinConfig) => {
    if (!selectedPlannedAircraft || !effectiveAircraftType) return;
    setCabinServerError(null);
    setLastError(null);
    setSubmitNotice(null);
    const parentPlan = pendingPlans.find((p) => p.batchId === selectedPlannedAircraft.planId);
    if (!parentPlan) {
      setCabinServerError(t('common:fleet.pendingPlanMissingError'));
      return;
    }
    const tag = `cab-${createRouteSuffix(world.stateVersion)}`;
    const amendedBatch = compilePendingAircraftBatchAmendment({
      parentPlan,
      batchRef: selectedPlannedAircraft.batchRef,
      aircraftType: effectiveAircraftType,
      worldId: world.worldId,
      airlineId: world.playerAirlineId,
      expectedVersion: world.stateVersion,
      commandTag: tag,
      nextCabinConfig,
    });
    try {
      const receipt = await amendMutation.mutateAsync({
        batchId: parentPlan.batchId,
        payload: {
          expectedWorldVersion: world.stateVersion,
          expectedQueueRevision:
            planProjectionQuery.data?.planQueueRevision ?? world.planQueueRevision ?? 0,
          expectedPlanRevision: parentPlan.planRevision,
          ...(parentPlan.label ? { label: parentPlan.label } : {}),
          batch: amendedBatch,
        },
      });
      setCabinModalMode(null);
      setSubmitNotice(
        t('common:fleet.pendingCabinAmendedNotice', {
          ref: selectedPlannedAircraft.batchRef,
          batchId: receipt.batchId,
        }),
      );
    } catch (err) {
      if (err instanceof ApiClientError) {
        setCabinServerError(translateApiError(t, err.toEnvelopeError(), locale));
        setLastError(err.toEnvelopeError());
      } else {
        setCabinServerError(String(err));
        setLastError({ code: 'INTERNAL_ERROR', message: String(err) });
      }
    }
  };

  const handleAddStop = () => {
    if (effectiveStopIds.length >= 5) return;
    const used = new Set(effectiveStopIds);
    const lastStopId = effectiveStopIds[effectiveStopIds.length - 1] ?? effectiveBaseAirportId;
    const candidate =
      pickDefaultDestinationForBase(
        airportById.get(lastStopId),
        airports,
        effectiveAircraftType,
        used,
        activeAircraftCabinConfig,
      )?.id ?? '';
    if (!candidate) return;
    updateActiveWave((w) => {
      const nextStops = [...effectiveStopIds, candidate];
      const nextLegs = expandStopChainToLegs(nextStops, w.loopPattern, minTurnaround);
      return buildAutoDowngradedWaveIfNeeded(
        {
          ...w,
          stopAirportIds: nextStops,
          legDwells: nextLegs.map((_, idx) => w.legDwells[idx] ?? minTurnaround),
        },
        otherWavesRotations,
        effectiveBaseAirportId,
      );
    });
  };

  const handleRemoveStop = (stopIndex: number) => {
    if (effectiveStopIds.length <= 2 || stopIndex === 0) return;
    const next = effectiveStopIds.filter((_, idx) => idx !== stopIndex);
    updateActiveWave((w) => {
      const nextLegs = expandStopChainToLegs(next, w.loopPattern, minTurnaround);
      return buildAutoDowngradedWaveIfNeeded(
        {
          ...w,
          stopAirportIds: next,
          legDwells: nextLegs.map((_, idx) => w.legDwells[idx] ?? minTurnaround),
        },
        otherWavesRotations,
        effectiveBaseAirportId,
      );
    });
  };

  const handleSwitchToCustomLegs = () => {
    const seeded: CustomDraftLeg[] = expandedLegs.map((leg) => ({
      id: createCustomLegId(),
      originId: leg.originId,
      destinationId: leg.destinationId,
      dwellMinutes: leg.dwellAfterArrivalMinutes,
    }));
    updateActiveWave((w) => ({
      ...w,
      structureMode: 'custom',
      customLegs: seeded,
      legDwells: seeded.map((c) => c.dwellMinutes),
    }));
  };

  const handleAddCustomLeg = () => {
    const prev = activeWave.customLegs[activeWave.customLegs.length - 1];
    const nextOrigin = prev ? prev.destinationId : effectiveBaseAirportId;
    const nextDest =
      nextOrigin !== effectiveBaseAirportId
        ? effectiveBaseAirportId
        : (pickDefaultDestinationForBase(
            airportById.get(nextOrigin),
            airports,
            effectiveAircraftType,
            undefined,
            activeAircraftCabinConfig,
          )?.id ?? nextOrigin);
    updateActiveWave((w) => {
      const nextCustom = [
        ...w.customLegs,
        {
          id: createCustomLegId(),
          originId: nextOrigin,
          destinationId: nextDest,
          dwellMinutes: Math.min(MAX_THROUGH_DWELL_MINUTES, minTurnaround),
        },
      ];
      return buildAutoDowngradedWaveIfNeeded(
        {
          ...w,
          customLegs: nextCustom,
          legDwells: nextCustom.map((c) => c.dwellMinutes),
        },
        otherWavesRotations,
        effectiveBaseAirportId,
      );
    });
  };

  const handleUpdateCustomLeg = (legId: string, patch: Partial<CustomDraftLeg>) => {
    updateActiveWave((w) => {
      const nextCustom = w.customLegs.map((leg) =>
        leg.id === legId ? { ...leg, ...patch } : leg,
      );
      return buildAutoDowngradedWaveIfNeeded(
        {
          ...w,
          customLegs: nextCustom,
          legDwells: nextCustom.map((c) => c.dwellMinutes),
        },
        otherWavesRotations,
        effectiveBaseAirportId,
      );
    });
  };

  const handleRemoveCustomLeg = (legId: string) => {
    updateActiveWave((w) => {
      const nextCustom = w.customLegs.filter((leg) => leg.id !== legId);
      return {
        ...w,
        customLegs: nextCustom,
        legDwells: nextCustom.map((c) => c.dwellMinutes),
      };
    });
  };

  const handleAddRotationWave = () => {
    const excludeCurrent = activeWave.stopAirportIds[1]
      ? new Set<string>([activeWave.stopAirportIds[1]])
      : undefined;
    const altDest =
      pickDefaultDestinationForBase(
        airportById.get(effectiveBaseAirportId),
        airports,
        effectiveAircraftType,
        excludeCurrent,
        activeAircraftCabinConfig,
      )?.id ??
      activeWave.stopAirportIds[1] ??
      '';
    const newId = createNextWaveId();
    const seedWave = createDefaultWaveDraft(
      newId,
      [effectiveBaseAirportId, altDest],
      minTurnaround,
    );
    const legs = expandWaveDraftLegs(seedWave, minTurnaround);
    const svcs = derivePhysicalServicesForLegs({
      legs,
      existingOwnServices: ownServices,
      airportById,
      aircraftType: effectiveAircraftType,
      aircraftCabinConfig: activeAircraftCabinConfig,
      overrides: draft.serviceOverrides,
    });
    const origAp = legs[0] ? airportById.get(legs[0].originId) : undefined;
    const destAp = legs[0] ? airportById.get(legs[0].destinationId) : undefined;

    let candidateWave = buildAutoDowngradedWaveIfNeeded(
      seedWave,
      draftRotations,
      effectiveBaseAirportId,
    );
    if (origAp && destAp && countActiveWeekdays(candidateWave.operatingDays) === 0) {
      const prop = proposeAutoSpacedMultiLegSchedule({
        existingRotations: draftRotations,
        aircraftRef,
        minTurnaroundMinutes: minTurnaround,
        legs,
        resolvedServices: svcs,
        firstLegOriginUtcOffsetMinutes: origAp.utcOffsetMinutes,
        firstLegDestUtcOffsetMinutes: destAp.utcOffsetMinutes,
        existingBlockMinutesByServiceId: allBlockAndDestMaps.blockMap,
      });
      if (prop.meetsMaintenanceRequirement) {
        candidateWave = {
          ...seedWave,
          lockedLocalHour: prop.proposedLocalHour,
          lockedLocalMinute: prop.proposedLocalMinute,
          operatingDays: prop.proposedCustomDays,
        };
      }
    }
    patchDraft({
      waves: [...effectiveWaves, candidateWave],
      activeWaveId: candidateWave.waveId,
    });
  };

  const handleDuplicateActiveWave = () => {
    const newId = createNextWaveId();
    // First check if free weekdays remain at the same clock-face time (e.g. Mon-Sat -> duplicate picks Sun)
    const remainingFreeDays: number[] = [];
    for (let d = 0; d < 7; d += 1) {
      if (!activeWave.operatingDays[d] && activeWaveOccupancy.dayStatuses[d]?.canEnable) {
        remainingFreeDays.push(d);
      }
    }
    let duplicated: RotationWaveDraft = {
      ...activeWave,
      waveId: newId,
    };

    if (remainingFreeDays.length > 0) {
      duplicated = buildAutoDowngradedWaveIfNeeded(
        {
          ...duplicated,
          operatingDays: indicesToWeekdayFlags(remainingFreeDays),
        },
        draftRotations,
        effectiveBaseAirportId,
      );
    } else {
      // Otherwise stagger clock-face departure time via non-destructive Auto-Space against all current rotations
      const legs = expandWaveDraftLegs(duplicated, minTurnaround);
      const origAp = legs[0] ? airportById.get(legs[0].originId) : undefined;
      const destAp = legs[0] ? airportById.get(legs[0].destinationId) : undefined;
      if (origAp && destAp) {
        const prop = proposeAutoSpacedMultiLegSchedule({
          existingRotations: draftRotations,
          aircraftRef,
          minTurnaroundMinutes: minTurnaround,
          legs,
          resolvedServices,
          firstLegOriginUtcOffsetMinutes: origAp.utcOffsetMinutes,
          firstLegDestUtcOffsetMinutes: destAp.utcOffsetMinutes,
          existingBlockMinutesByServiceId: allBlockAndDestMaps.blockMap,
        });
        if (prop.meetsMaintenanceRequirement) {
          duplicated = {
            ...duplicated,
            lockMode: 'departure',
            lockedLocalHour: prop.proposedLocalHour,
            lockedLocalMinute: prop.proposedLocalMinute,
            operatingDays: prop.proposedCustomDays,
          };
        } else {
          const nudged = nudgeLocalTime(duplicated.lockedLocalHour, duplicated.lockedLocalMinute, 360);
          duplicated = buildAutoDowngradedWaveIfNeeded(
            {
              ...duplicated,
              lockedLocalHour: nudged.hour,
              lockedLocalMinute: nudged.minute,
            },
            draftRotations,
            effectiveBaseAirportId,
          );
        }
      }
    }

    patchDraft({
      waves: [...effectiveWaves, duplicated],
      activeWaveId: duplicated.waveId,
    });
  };

  const handleDeleteWave = (waveIdToRemove: string) => {
    if (effectiveWaves.length <= 1) return;
    const remaining = effectiveWaves.filter((w) => w.waveId !== waveIdToRemove);
    const nextActive =
      draft.activeWaveId === waveIdToRemove
        ? (remaining[0]?.waveId ?? 'wave-1')
        : draft.activeWaveId;
    patchDraft({
      waves: remaining,
      activeWaveId: nextActive,
    });
  };

  const handleSwitchWaveReferenceTimezone = (nextTz: WaveReferenceTimezone) => {
    if (nextTz === activeWave.referenceTimezone) return;
    if (!firstLegOrigin || !firstLegDest) {
      updateActiveWave((w) => ({ ...w, referenceTimezone: nextTz }));
      return;
    }
    const firstBlock = firstLegService?.blockMinutes ?? 90;
    const activeIndices = weekdayFlagsToIndices(activeWave.operatingDays);
    if (activeIndices.length === 0) {
      updateActiveWave((w) => ({ ...w, referenceTimezone: nextTz }));
      return;
    }
    const projectedDays: number[] = [];
    let nextHour = activeWave.lockedLocalHour;
    let nextMinute = activeWave.lockedLocalMinute;
    for (let i = 0; i < activeIndices.length; i += 1) {
      const d = activeIndices[i];
      if (d === undefined) continue;
      const depUtc = computeWaveUtcDepartureMinute({
        dayIndex: d,
        lockedLocalHour: activeWave.lockedLocalHour,
        lockedLocalMinute: activeWave.lockedLocalMinute,
        lockMode: activeWave.lockMode,
        referenceTimezone: activeWave.referenceTimezone,
        originUtcOffsetMinutes: firstLegOrigin.utcOffsetMinutes,
        destinationUtcOffsetMinutes: firstLegDest.utcOffsetMinutes,
        firstLegBlockMinutes: firstBlock,
      });
      const proj = projectUtcDepartureToWaveLock({
        departureMinuteOfWeekUtc: depUtc,
        lockMode: activeWave.lockMode,
        referenceTimezone: nextTz,
        originUtcOffsetMinutes: firstLegOrigin.utcOffsetMinutes,
        destinationUtcOffsetMinutes: firstLegDest.utcOffsetMinutes,
        firstLegBlockMinutes: firstBlock,
      });
      projectedDays.push(proj.dayIndex);
      if (i === 0) {
        nextHour = proj.lockedLocalHour;
        nextMinute = proj.lockedLocalMinute;
      }
    }
    updateActiveWave((w) => ({
      ...w,
      referenceTimezone: nextTz,
      lockedLocalHour: nextHour,
      lockedLocalMinute: nextMinute,
      operatingDays: indicesToWeekdayFlags(projectedDays),
    }));
  };

  const handleServiceOverride = (pairKey: string, patch: Partial<ServiceDraftOverride>) => {
    const prev = draft.serviceOverrides[pairKey] ?? {};
    patchDraft({
      serviceOverrides: {
        ...draft.serviceOverrides,
        [pairKey]: { ...prev, ...patch },
      },
    });
    if (patch.maxBoardedPassengers !== undefined) {
      setAutoCapImpossibleByPair((curr) => {
        if (!(pairKey in curr)) return curr;
        return Object.fromEntries(
          Object.entries(curr).filter(([key]) => key !== pairKey),
        );
      });
    }
  };

  const handleAutoCapLeg = (svc: (typeof resolvedServices)[number]) => {
    if (!effectiveAircraftType || !hasRealAircraftPhysics(effectiveAircraftType)) return;
    const origin = airportById.get(svc.originId);
    const destination = airportById.get(svc.destinationId);
    if (!origin || !destination) return;

    const result = findMaxLegalBoardedPassengers({
      aircraftType: effectiveAircraftType,
      cabinConfig: activeAircraftCabinConfig,
      origin,
      destination,
      distanceMeters: svc.distanceMeters,
    });
    if (result.feasible) {
      handleServiceOverride(svc.pairKey, {
        maxBoardedPassengers: result.alreadyFeasibleAtFullLoad ? null : result.maxPassengers,
      });
    } else {
      setAutoCapImpossibleByPair((curr) => ({
        ...curr,
        [svc.pairKey]: result.reason,
      }));
    }
  };

  const handleThroughOverride = (
    chainKey: string,
    patch: { enabled?: boolean; throughServiceId?: string; fareDollars?: string },
  ) => {
    const prev = draft.throughOverrides[chainKey] ?? {};
    patchDraft({
      throughOverrides: {
        ...draft.throughOverrides,
        [chainKey]: { ...prev, ...patch },
      },
    });
  };

  const buildSubmissionPlan = (
    tag: string,
  ):
    | {
        readonly mode: 'submit';
        readonly batch: CommandBatch;
      }
    | {
        readonly mode: 'amend';
        readonly batch: CommandBatch;
        readonly targetPlanId: BatchId;
        readonly expectedPlanRevision: number;
        readonly expectedQueueRevision: number;
        readonly label: string | null;
      }
    | null => {
    if (
      allWavesExpandedLegs.combined.length === 0 ||
      resolvedServices.length === 0 ||
      draftRotations.length === 0
    ) {
      setLastError({ code: 'INVALID_INPUT', message: t('common:routes.ganttEmpty') });
      return null;
    }

    // Filter out through-service offers whose intermediate dwell > 180m or lack a matching rotation sequence
    const validThroughOffers = resolvedThroughOffers.filter(
      (offer) =>
        offer.enabled &&
        offer.detourValid &&
        !offer.dwellExceedsMax &&
        hasMatchingThroughLegChainInRotations(
          offer.legServiceIds,
          draftRotations,
          MAX_THROUGH_DWELL_MINUTES,
        ),
    );

    if (draft.assignmentMode === 'existing' && selectedPlannedAircraft) {
      const parentPlan = pendingPlans.find((p) => p.batchId === selectedPlannedAircraft.planId);
      if (!parentPlan || !effectiveAircraftType) {
        setLastError({ code: 'INVALID_INPUT', message: t('common:routes.noAircraftHint') });
        return null;
      }
      const routeDelta = compileAtomicMultiStopBatch({
        batchTag: tag,
        worldId: world.worldId,
        airlineId: world.playerAirlineId,
        expectedVersion: world.stateVersion,
        aircraftRef: { batchRef: selectedPlannedAircraft.batchRef },
        resolvedServices,
        throughOffers: validThroughOffers,
        rotations: draftRotations,
        effectiveFromMinute: resolvedEffectiveMinute,
      });

      const nextBaseId =
        effectiveBaseAirportId !== selectedPlannedAircraft.plannedBaseId
          ? asAirportId(effectiveBaseAirportId)
          : undefined;

      const amendedBatch = compilePendingAircraftBatchAmendment({
        parentPlan,
        batchRef: selectedPlannedAircraft.batchRef,
        aircraftType: effectiveAircraftType,
        worldId: world.worldId,
        airlineId: world.playerAirlineId,
        expectedVersion: world.stateVersion,
        commandTag: tag,
        ...(nextBaseId !== undefined ? { nextBaseId } : {}),
        nextRouteCommands: routeDelta.commands,
      });

      return {
        mode: 'amend',
        targetPlanId: parentPlan.batchId,
        expectedPlanRevision: parentPlan.planRevision,
        expectedQueueRevision:
          planProjectionQuery.data?.planQueueRevision ?? world.planQueueRevision ?? 0,
        label: parentPlan.label,
        batch: amendedBatch,
      };
    }

    if (draft.assignmentMode === 'existing' && !selectedAircraft) {
      setLastError({ code: 'INVALID_INPUT', message: t('common:routes.noAircraftHint') });
      return null;
    }

    // If this committed aircraft ALREADY has an unclaimed PENDING schedule plan this turn,
    // amend that PENDING plan in-place via PUT instead of double-queuing a second schedule batch!
    if (
      draft.assignmentMode === 'existing' &&
      selectedAircraft &&
      committedPendingScheduleMatch
    ) {
      const parentPlan = committedPendingScheduleMatch.plan;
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
      const throughEnvelopes: CommandEnvelope[] = validThroughOffers.map((offer, idx) => ({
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

      const amendedBatch = compilePlanScheduleAmendment({
        parentPlan,
        worldId: world.worldId,
        airlineId: world.playerAirlineId,
        expectedVersion: world.stateVersion,
        commandTag: tag,
        replacements: [
          {
            aircraftRef: { aircraftId: selectedAircraft.id },
            rotations: draftRotations,
            effectiveFromMinute: resolvedEffectiveMinute,
            revisionTag: tag,
          },
        ],
        serviceEnvelopes,
        throughServiceEnvelopes: throughEnvelopes,
      });

      return {
        mode: 'amend',
        targetPlanId: parentPlan.batchId,
        expectedPlanRevision: parentPlan.planRevision,
        expectedQueueRevision:
          planProjectionQuery.data?.planQueueRevision ?? world.planQueueRevision ?? 0,
        label: parentPlan.label,
        batch: amendedBatch,
      };
    }

    return {
      mode: 'submit',
      batch: compileAtomicMultiStopBatch({
        batchTag: tag,
        worldId: world.worldId,
        airlineId: world.playerAirlineId,
        expectedVersion: world.stateVersion,
        aircraftRef,
        ...(draft.assignmentMode === 'buy_and_schedule'
          ? {
              buyAircraft: {
                ref: draft.buyBatchRef.trim() || 'new-ac-1',
                typeId: effectiveAircraftType?.id ?? draft.buyTypeId,
                baseId: effectiveBaseAirportId,
                aircraftType: effectiveAircraftType,
                cabinConfig: draft.buyCabinConfig,
              },
            }
          : {}),
        resolvedServices,
        throughOffers: validThroughOffers,
        rotations: draftRotations,
        effectiveFromMinute: resolvedEffectiveMinute,
      }),
    };
  };

  const handleProposeAutoSpace = () => {
    if (!firstLegOrigin || !firstLegDest || expandedLegs.length === 0) return;
    // Propose a non-overlapping slot for the ACTIVE wave against sibling waves on this aircraft!
    const prop = proposeAutoSpacedMultiLegSchedule({
      existingRotations: otherWavesRotations,
      aircraftRef,
      minTurnaroundMinutes: minTurnaround,
      legs: expandedLegs,
      resolvedServices,
      firstLegOriginUtcOffsetMinutes: firstLegOrigin.utcOffsetMinutes,
      firstLegDestUtcOffsetMinutes: firstLegDest.utcOffsetMinutes,
      existingBlockMinutesByServiceId: allBlockAndDestMaps.blockMap,
    });
    setProposal(prop);
  };

  const handleApplyProposal = () => {
    if (!proposal) return;
    updateActiveWave((w) => ({
      ...w,
      operatingDays: proposal.proposedCustomDays,
      lockMode: 'departure',
      referenceTimezone: 'origin_local',
      lockedLocalHour: proposal.proposedLocalHour,
      lockedLocalMinute: proposal.proposedLocalMinute,
    }));
    setProposal(null);
  };

  const handlePreviewForecast = async () => {
    setLastError(null);
    setSubmitNotice(null);
    const plan = buildSubmissionPlan(`fc-${createRouteSuffix(world.stateVersion)}`);
    if (!plan) return;
    try {
      const res =
        plan.mode === 'amend'
          ? await forecastMutation.mutateAsync({
              batch: plan.batch,
              replaceBatchId: plan.targetPlanId,
              expectedQueueRevision: plan.expectedQueueRevision,
            })
          : await forecastMutation.mutateAsync(plan.batch);
      setForecast(res);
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
    const plan = buildSubmissionPlan(`rt-${createRouteSuffix(world.stateVersion)}`);
    if (!plan) return;
    try {
      if (plan.mode === 'amend') {
        const receipt = await amendMutation.mutateAsync({
          batchId: plan.targetPlanId,
          payload: {
            expectedWorldVersion: world.stateVersion,
            expectedQueueRevision: plan.expectedQueueRevision,
            expectedPlanRevision: plan.expectedPlanRevision,
            ...(plan.label ? { label: plan.label } : {}),
            batch: plan.batch,
          },
        });
        markRouteEditorSubmitted();
        if (draft.plannedBaseOverrideId !== null) {
          patchDraft({ plannedBaseOverrideId: null });
          markRouteEditorSubmitted();
        }
        setSubmitNotice(
          t('common:fleet.batchQueuedNotice', {
            batchId: receipt.batchId,
            status: t(`common:batchStatus.${receipt.status}`),
          }),
        );
      } else {
        const receipt = await submitMutation.mutateAsync(plan.batch);
        markRouteEditorSubmitted();
        if (draft.plannedBaseOverrideId !== null) {
          patchDraft({ plannedBaseOverrideId: null });
          markRouteEditorSubmitted();
        }
        setSubmitNotice(
          t('common:fleet.batchQueuedNotice', {
            batchId: receipt.batchId,
            status: t(`common:batchStatus.${receipt.status}`),
          }),
        );
      }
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
      legend: { textStyle: { color: '#C8C8C8', fontSize: 11 }, top: 4 },
      grid: { left: 48, right: 16, top: 34, bottom: 28 },
      xAxis: { type: 'category', data: hours, axisLabel: { color: '#A1A1A1', fontSize: 10 } },
      yAxis: {
        type: 'value',
        axisLabel: { color: '#A1A1A1', fontSize: 10 },
        splitLine: { lineStyle: { color: '#2A2A2A' } },
      },
      series: [
        {
          name: 'Leisure',
          type: 'bar',
          stack: 'dem',
          itemStyle: { color: '#8E95A0' },
          data: curve.hourly.map((h) => Number(h.leisureDemand)),
        },
        {
          name: 'Business',
          type: 'bar',
          stack: 'dem',
          itemStyle: { color: '#C9A66B' },
          data: curve.hourly.map((h) => Number(h.businessDemand)),
        },
        {
          name: 'Premium',
          type: 'bar',
          stack: 'dem',
          itemStyle: { color: '#65B88A' },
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
      legend: { textStyle: { color: '#C8C8C8', fontSize: 11 }, top: 4 },
      grid: { left: 44, right: 16, top: 34, bottom: 28 },
      xAxis: { type: 'category', data: hours, axisLabel: { color: '#A1A1A1', fontSize: 10 } },
      yAxis: {
        type: 'value',
        axisLabel: { color: '#A1A1A1', fontSize: 10 },
        splitLine: { lineStyle: { color: '#2A2A2A' } },
      },
      series: [
        {
          name: '60m Peak',
          type: 'line',
          smooth: true,
          itemStyle: { color: '#C9A66B' },
          data: curve.hourly.map((h) => h.peak60MinMovements),
        },
        {
          name: '15m Peak',
          type: 'line',
          smooth: true,
          itemStyle: { color: '#DF7474' },
          data: curve.hourly.map((h) => h.peak15MinMovements),
        },
        {
          name: 'Proposed',
          type: 'bar',
          itemStyle: { color: '#65B88A' },
          data: curve.hourly.map((h) => h.proposedMovements),
        },
      ],
    };
  }, [forecast]);

  const isMutating = submitMutation.isPending || amendMutation.isPending;

  return (
    <div className="space-y-4" data-testid="route-editor-screen">
      {submitNotice && (
        <div
          data-testid="route-batch-notice"
          className="rounded-[5px] border border-[var(--status-positive)]/50 bg-[var(--status-positive)]/12 px-3 py-2 text-xs text-[#A7DFBF]"
        >
          {submitNotice}
        </div>
      )}

      {/* Top Schedule Command Bar: Aircraft Selector (Committed + Planned) & Primary Actions */}
      <PanelCard
        title={t('common:routes.title')}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="schedule-view-routes-btn"
              onClick={() => {
                setActiveScreen('routes');
              }}
              className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
            >
              {t('common:routes.viewPortfolioAction')}
            </button>
            <button
              type="button"
              data-testid="route-open-multi-assign-btn"
              disabled={effectiveStopIds.length < 2}
              onClick={() => {
                openMultiAircraftModal({
                  stopAirportIds: effectiveStopIds.map((id) => asAirportId(id)),
                  loopPattern: activeWave.loopPattern,
                  serviceOverrides: draft.serviceOverrides,
                  throughOverrides: draft.throughOverrides,
                  initialTargetDays: activeWave.operatingDays,
                  initialLocalHour: activeWave.lockedLocalHour,
                  initialLocalMinute: activeWave.lockedLocalMinute,
                });
              }}
              className="rounded-[4px] border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-1 text-xs font-semibold text-[var(--accent)] hover:brightness-110 disabled:opacity-45"
            >
              {t('common:routes.assignMultipleAircraftAction')}
            </button>
            <button
              type="button"
              data-testid="route-autospace-btn"
              onClick={handleProposeAutoSpace}
              className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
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
              className="at-accent-outline rounded-[4px] border px-2.5 py-1 text-xs font-semibold disabled:opacity-50"
            >
              {forecastMutation.isPending ? t('common:routes.forecasting') : t('common:routes.forecastAction')}
            </button>
            <button
              type="button"
              data-testid="route-submit-btn"
              disabled={isMutating}
              onClick={() => {
                void handleSubmitBatch();
              }}
              className="at-accent-btn rounded-[4px] px-3 py-1 text-xs font-semibold disabled:opacity-50"
            >
              {isMutating ? t('common:routes.submitting') : t('common:routes.submitBatchAction')}
            </button>
          </div>
        }
      >
        <div className="grid gap-3 md:grid-cols-4">
          <div>
            <label htmlFor="route-assign-mode" className="block text-xs text-[var(--text-secondary)]">
              {t('common:routes.assignmentModeLabel')}
            </label>
            <select
              id="route-assign-mode"
              data-testid="route-assign-mode"
              value={draft.assignmentMode}
              onChange={(e) => {
                patchDraft({ assignmentMode: e.target.value as 'existing' | 'buy_and_schedule' });
              }}
              className="mt-1 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
            >
              <option value="existing">{t('common:routes.modeExisting')}</option>
              <option value="buy_and_schedule">{t('common:routes.modeBuyAndSchedule')}</option>
            </select>
          </div>

          {draft.assignmentMode === 'existing' ? (
            <div className="md:col-span-2">
              <label htmlFor="route-aircraft-select" className="block text-xs text-[var(--text-secondary)]">
                {t('common:routes.aircraftLabel')}
              </label>
              <select
                id="route-aircraft-select"
                data-testid="route-aircraft-select"
                value={selectedAircraftSelectValue}
                onChange={(e) => {
                  const val = e.target.value;
                  const nextStops = [...effectiveStopIds];
                  if (val.startsWith(PLANNED_AIRCRAFT_PREFIX)) {
                    const key = val.slice(PLANNED_AIRCRAFT_PREFIX.length);
                    const planned = plannedFleet.find((pf) => pf.planningKey === key);
                    if (planned) nextStops[0] = planned.plannedBaseId;
                  } else {
                    const chosen = ownedFleet.find((a) => a.id === val);
                    if (chosen) nextStops[0] = chosen.maintenanceBaseId;
                  }
                  patchDraft({
                    aircraftId: val,
                    plannedBaseOverrideId: null,
                    stopAirportIds: nextStops,
                    effectiveFromMinute: '',
                  });
                }}
                className="mt-1 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
              >
                {ownedFleet.length === 0 && plannedFleet.length === 0 && (
                  <option value="">{t('common:states.empty')}</option>
                )}
                {ownedFleet.length > 0 && (
                  <optgroup label={t('common:routes.ownedAircraftGroup')}>
                    {ownedFleet.map((ac) => {
                      const baseAp = airportById.get(ac.maintenanceBaseId);
                      return (
                        <option key={ac.id} value={ac.id}>
                          {ac.id} ({ac.typeId} · {baseAp ? baseAp.iataCode : ac.maintenanceBaseId})
                        </option>
                      );
                    })}
                  </optgroup>
                )}
                {plannedFleet.length > 0 && (
                  <optgroup label={t('common:routes.plannedAircraftGroup')}>
                    {plannedFleet.map((pf) => {
                      const baseAp = airportById.get(pf.plannedBaseId);
                      return (
                        <option
                          key={pf.planningKey}
                          value={`${PLANNED_AIRCRAFT_PREFIX}${pf.planningKey}`}
                        >
                          {pf.batchRef} ({pf.typeId} · {baseAp ? baseAp.iataCode : pf.plannedBaseId} ·{' '}
                          {t('common:fleet.statusPlannedDelivery')})
                        </option>
                      );
                    })}
                  </optgroup>
                )}
              </select>
              {ownedFleet.length === 0 && plannedFleet.length === 0 && (
                <p className="mt-1 text-[11px] text-[#EDD49F]">{t('common:routes.noAircraftHint')}</p>
              )}
              {effectiveAircraftType && (selectedAircraft || selectedPlannedAircraft) && (
                <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
                  <span>
                    {effectiveAircraftType.name} ·{' '}
                    {t('common:fleet.configuredSeatsSummary', {
                      seats: formatIntegerCount(
                        selectedPlannedAircraft
                          ? selectedPlannedAircraft.configuredSeats
                          : getAircraftConfiguredSeats(
                              effectiveAircraftType,
                              selectedAircraft?.cabinConfig,
                            ),
                        locale,
                      ),
                    })}
                  </span>
                  {selectedPlannedAircraft && (
                    <StatusBadge tone="warning" label={t('common:fleet.statusPlannedDelivery')} />
                  )}
                  {effectiveAircraftType.highPlateauCertified && (
                    <StatusBadge
                      tone="info"
                      label={t('common:fleet.highPlateauCertifiedShort')}
                    />
                  )}
                  {selectedPlannedAircraft && hasRealAircraftPhysics(effectiveAircraftType) && (
                    <button
                      type="button"
                      data-testid="route-planned-configure-cabin-btn"
                      onClick={() => {
                        setCabinServerError(null);
                        setCabinModalMode('planned');
                      }}
                      className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
                    >
                      {t('common:fleet.configureCabinAction')}
                    </button>
                  )}
                </div>
              )}
              {selectedPlannedAircraft && plannedBaseScope.allEligibleBaseIds.length >= 1 && (
                <div className="mt-2">
                  <label
                    htmlFor="route-planned-base"
                    className="block text-[11px] text-[var(--text-secondary)]"
                  >
                    {t('common:routes.plannedBaseLabel')}
                  </label>
                  <div className="mt-1">
                    <AirportPicker
                      id="route-planned-base"
                      testId="route-planned-base"
                      ariaLabel={t('common:routes.plannedBaseLabel')}
                      airports={airports}
                      value={effectiveBaseAirportId}
                      locale={locale}
                      compact
                      ownedBaseIds={plannedBaseScope.ownedBaseIds}
                      plannedBaseIds={plannedBaseScope.plannedOnlyBaseIds}
                      recentAirportIds={recentAirportIds}
                      evaluateEligibility={evaluatePlannedBaseEligibility}
                      isAirportEligible={isPlannedBaseEligible}
                      onChange={(nextId) => {
                        handleStopChange(0, nextId);
                      }}
                      onPickOnMap={() => {
                        const eligibleIds = new Set<string>();
                        const reasons = new Map<string, string>();
                        for (const ap of airports) {
                          const res = evaluateOperatingBaseEligibility(ap, plannedBaseSet);
                          if (res.eligible) eligibleIds.add(ap.id);
                          else if (res.reason) reasons.set(ap.id, res.reason);
                        }
                        startMapPick({
                          mode: 'single',
                          title: t('common:mapPick.plannedBaseTitle', {
                            ref: selectedPlannedAircraft.batchRef,
                          }),
                          instruction: t('common:mapPick.plannedBaseInstruction'),
                          initialSelectedIds: [asAirportId(effectiveBaseAirportId)],
                          eligibleAirportIds: eligibleIds,
                          ineligibleReasonByAirportId: reasons,
                          defaultIneligibleReason: t(
                            'common:airportPicker.ineligibleNotOwnedAtPlanOrder',
                          ),
                          onConfirm: (pickedIds: readonly AirportId[]) => {
                            const picked = pickedIds[0];
                            if (picked) {
                              handleStopChange(0, picked);
                            }
                          },
                        });
                      }}
                    />
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="grid gap-2 sm:grid-cols-3 md:col-span-2">
              <div>
                <label htmlFor="route-buy-type" className="block text-xs text-[var(--text-secondary)]">
                  {t('common:routes.buyTypeLabel')}
                </label>
                {aircraftTypes.length <= 20 ? (
                  <select
                    id="route-buy-type"
                    data-testid="route-buy-type"
                    value={effectiveAircraftType?.id ?? ''}
                    onChange={(e) => {
                      patchDraft({ buyTypeId: e.target.value, buyCabinConfig: null });
                    }}
                    className="mt-1 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
                  >
                    {aircraftTypes.map((at) => (
                      <option key={at.id} value={at.id}>
                        {at.modelCode} ({at.economySeats}s · {formatDecimalCentsString(at.purchasePriceCents, locale)})
                      </option>
                    ))}
                  </select>
                ) : (
                  <div className="mt-1 space-y-1">
                    <div
                      data-testid="route-selected-aircraft-summary"
                      className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1 text-xs text-[var(--text-primary)]"
                    >
                      {effectiveAircraftType ? (
                        <div className="truncate font-semibold">{effectiveAircraftType.name}</div>
                      ) : (
                        <span className="text-[var(--text-secondary)]">{t('common:states.empty')}</span>
                      )}
                    </div>
                    <button
                      type="button"
                      data-testid="route-open-aircraft-picker-btn"
                      onClick={() => {
                        setAircraftPickerOpen(true);
                      }}
                      className="at-accent-outline w-full rounded-[4px] border px-2 py-1 text-xs font-medium"
                    >
                      {t('common:routes.browseAircraftMarketAction', {
                        count: aircraftTypes.length,
                      })}
                    </button>
                  </div>
                )}
                {effectiveAircraftType && hasRealAircraftPhysics(effectiveAircraftType) && (
                  <button
                    type="button"
                    data-testid="route-buy-configure-cabin-btn"
                    onClick={() => {
                      setCabinServerError(null);
                      setCabinModalMode('buy_draft');
                    }}
                    className="mt-1 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
                  >
                    {draft.buyCabinConfig
                      ? t('common:routes.editBuyCabinAction', {
                          seats: formatIntegerCount(
                            getAircraftConfiguredSeats(effectiveAircraftType, draft.buyCabinConfig),
                            locale,
                          ),
                        })
                      : t('common:fleet.configureCabinAction')}
                  </button>
                )}
              </div>
              <div>
                <label htmlFor="route-batch-ref" className="block text-xs text-[var(--text-secondary)]">
                  {t('common:routes.buyBatchRefLabel')}
                </label>
                <input
                  id="route-batch-ref"
                  type="text"
                  value={draft.buyBatchRef}
                  onChange={(e) => {
                    patchDraft({ buyBatchRef: e.target.value });
                  }}
                  className="mt-1 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
                />
              </div>
              <div>
                <label htmlFor="route-buy-base" className="block text-xs text-[var(--text-secondary)]">
                  {t('common:routes.buyBaseLabel')}
                </label>
                <div className="mt-1">
                  <AirportPicker
                    id="route-buy-base"
                    testId="route-buy-base"
                    ariaLabel={t('common:routes.buyBaseLabel')}
                    airports={airports}
                    value={effectiveBaseAirportId}
                    locale={locale}
                    compact
                    ownedBaseIds={buyBaseScope.ownedBaseIds}
                    plannedBaseIds={buyBaseScope.plannedOnlyBaseIds}
                    recentAirportIds={recentAirportIds}
                    evaluateEligibility={evaluateOwnedBaseEligibility}
                    isAirportEligible={isOwnedBaseEligible}
                    onChange={(nextId) => {
                      handleStopChange(0, nextId);
                    }}
                    onPickOnMap={() => {
                      const eligibleIds = new Set<string>();
                      const reasons = new Map<string, string>();
                      for (const ap of airports) {
                        const res = evaluateOperatingBaseEligibility(ap, ownedBaseSet);
                        if (res.eligible) eligibleIds.add(ap.id);
                        else if (res.reason) reasons.set(ap.id, res.reason);
                      }
                      startMapPick({
                        mode: 'single',
                        title: t('common:mapPick.deliveryBaseTitle'),
                        instruction: t('common:mapPick.deliveryBaseInstruction'),
                        initialSelectedIds: [asAirportId(effectiveBaseAirportId)],
                        eligibleAirportIds: eligibleIds,
                        ineligibleReasonByAirportId: reasons,
                        defaultIneligibleReason: t(
                          'common:airportPicker.ineligibleNotOperatingBase',
                        ),
                        onConfirm: (pickedIds: readonly AirportId[]) => {
                          const picked = pickedIds[0];
                          if (picked) {
                            handleStopChange(0, picked);
                          }
                        },
                      });
                    }}
                  />
                </div>
              </div>
            </div>
          )}

          <div>
            <label htmlFor="route-structure-mode" className="block text-xs text-[var(--text-secondary)]">
              {t('common:routes.structureModeLabel')}
            </label>
            <select
              id="route-structure-mode"
              data-testid="route-structure-mode"
              value={activeWave.structureMode}
              onChange={(e) => {
                const nextMode = e.target.value as RouteStructureMode;
                if (nextMode === 'custom' && activeWave.customLegs.length === 0) {
                  handleSwitchToCustomLegs();
                } else {
                  updateActiveWave((w) => ({ ...w, structureMode: nextMode }));
                }
              }}
              className="mt-1 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
            >
              <option value="chain">{t('common:routes.structureModeChain')}</option>
              <option value="custom">{t('common:routes.structureModeCustom')}</option>
            </select>
          </div>
        </div>
      </PanelCard>

      {/* Primary 2-Column Split: Gantt Timetable Above the Fold (Left) + Compact Route Inspector (Right) */}
      <div className="grid items-start gap-4 xl:grid-cols-12">
        <div className="space-y-4 xl:col-span-7">
          {/* Weekly 10,080-Minute Aircraft Gantt Timeline (Primary Surface Above the Fold) */}
          <PanelCard
            title={t('common:routes.ganttTitle')}
            testId="aircraft-gantt-panel"
            actions={
              <div className="flex flex-wrap items-center gap-1.5">
                <StatusBadge
                  tone="info"
                  label={t('common:routes.timetableUtilBadge', {
                    hours: (
                      (ganttLayout.totalBlockMinutes + ganttLayout.totalTurnaroundMinutes) /
                      60
                    ).toFixed(1),
                    pct: formatBpsPercent(ganttLayout.utilizationBps, locale),
                  })}
                />
                <StatusBadge
                  tone={ganttLayout.meetsMaintenanceRequirement ? 'success' : 'danger'}
                  label={
                    ganttLayout.meetsMaintenanceRequirement
                      ? t('common:routes.ganttMaintOk', { minutes: ganttLayout.maxBaseMaintenanceGapMinutes })
                      : t('common:routes.ganttMaintFail', { minutes: ganttLayout.maxBaseMaintenanceGapMinutes })
                  }
                />
                <StatusBadge
                  tone={ganttLayout.maintenanceReserveMinutes >= 0 ? 'success' : 'danger'}
                  label={
                    ganttLayout.maintenanceReserveMinutes >= 0
                      ? t('common:routes.timetableMaintReserve', {
                          minutes: ganttLayout.maintenanceReserveMinutes,
                        })
                      : t('common:routes.timetableMaintDeficit', {
                          minutes: Math.abs(ganttLayout.maintenanceReserveMinutes),
                        })
                  }
                />
                {ganttLayout.bars.some((b) => b.wrapsWeekBoundary) && (
                  <StatusBadge tone="info" label={t('common:routes.ganttWrapBadge')} />
                )}
              </div>
            }
          >
            {/* Timetable Display Controls: Explicit Single Timezone Toggle & Axis Mode Toggle */}
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2.5 py-2 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                  {t('common:routes.timetableTzLabel')}:
                </span>
                <div
                  role="group"
                  aria-label={t('common:routes.timetableTzLabel')}
                  className="inline-flex overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
                >
                  <button
                    type="button"
                    data-testid="timetable-tz-utc"
                    aria-pressed={timetableTimezoneMode === 'utc'}
                    onClick={() => {
                      setTimetableTimezoneMode('utc');
                    }}
                    className={`px-2 py-1 text-[11px] font-medium transition ${
                      timetableTimezoneMode === 'utc'
                        ? 'at-accent-btn font-semibold'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {t('common:routes.timetableTzUtc')}
                  </button>
                  <button
                    type="button"
                    data-testid="timetable-tz-base"
                    aria-pressed={timetableTimezoneMode === 'base_local'}
                    disabled={!effectiveBaseAirport}
                    onClick={() => {
                      setTimetableTimezoneMode('base_local');
                    }}
                    className={`border-l border-[var(--border-subtle)] px-2 py-1 text-[11px] font-medium transition disabled:opacity-45 ${
                      timetableTimezoneMode === 'base_local'
                        ? 'at-accent-btn font-semibold'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {t('common:routes.timetableTzBaseLocal', {
                      iata: effectiveBaseAirport?.iataCode ?? effectiveBaseAirportId,
                      offset: effectiveBaseAirport
                        ? `UTC${formatFixedUtcOffset(asUtcOffsetMinutes(effectiveBaseAirport.utcOffsetMinutes))}`
                        : 'UTC+00:00',
                    })}
                  </button>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                  {t('common:routes.timetableAxisLabel')}:
                </span>
                <div
                  role="group"
                  aria-label={t('common:routes.timetableAxisLabel')}
                  className="inline-flex overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
                >
                  <button
                    type="button"
                    data-testid="timetable-axis-days"
                    aria-pressed={timetableAxisMode === 'days'}
                    onClick={() => {
                      setTimetableAxisMode('days');
                    }}
                    className={`px-2 py-1 text-[11px] font-medium transition ${
                      timetableAxisMode === 'days'
                        ? 'at-accent-btn font-semibold'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {t('common:routes.timetableAxisDays')}
                  </button>
                  <button
                    type="button"
                    data-testid="timetable-axis-continuous"
                    aria-pressed={timetableAxisMode === 'continuous'}
                    onClick={() => {
                      setTimetableAxisMode('continuous');
                    }}
                    className={`border-l border-[var(--border-subtle)] px-2 py-1 text-[11px] font-medium transition ${
                      timetableAxisMode === 'continuous'
                        ? 'at-accent-btn font-semibold'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {t('common:routes.timetableAxisContinuous')}
                  </button>
                </div>
              </div>
            </div>

            <p
              data-testid="timetable-active-zone-note"
              className="mb-2 text-[11px] text-[var(--text-secondary)]"
            >
              {t('common:routes.timetableActiveZoneNote', { zone: timetableActiveZoneLabel })}
            </p>

            {ganttLayout.freezeHorizon && (
              <div
                data-testid="timetable-freeze-horizon-banner"
                className="mb-2.5 flex flex-wrap items-center justify-between gap-2 rounded-[5px] border border-[#DF7474]/45 bg-[#DF7474]/10 px-2.5 py-1.5 text-[11px] text-[#F7C6C6]"
              >
                <span>
                  {t('common:routes.timetableFreezeHorizonBanner', {
                    start: formatDayClockInDisplayZone(ganttLayout.freezeHorizon.startAbsoluteMinute),
                    end: formatDayClockInDisplayZone(ganttLayout.freezeHorizon.endAbsoluteMinute),
                    zone: timetableActiveZoneLabel,
                  })}
                </span>
              </div>
            )}

            {ganttLayout.bars.length === 0 ? (
              <p className="text-sm text-[var(--text-secondary)]">{t('common:routes.ganttEmpty')}</p>
            ) : timetableAxisMode === 'days' ? (
              <div className="space-y-1.5 overflow-x-auto" data-testid="aircraft-gantt-grid">
                <div className="min-w-[540px]">
                  <div className="mb-1 flex items-center text-[10px] text-[var(--text-secondary)]">
                    <div className="w-12 shrink-0 font-mono text-[10px] text-[var(--accent)]">
                      {timetableTimezoneMode === 'utc' ? 'UTC' : (effectiveBaseAirport?.iataCode ?? 'LOC')}
                    </div>
                    <div className="flex flex-1 justify-between px-1 font-mono tabular-nums">
                      <span>{timetableTimezoneMode === 'utc' ? '00:00Z' : '00:00'}</span>
                      <span>{timetableTimezoneMode === 'utc' ? '06:00Z' : '06:00'}</span>
                      <span>{timetableTimezoneMode === 'utc' ? '12:00Z' : '12:00'}</span>
                      <span>{timetableTimezoneMode === 'utc' ? '18:00Z' : '18:00'}</span>
                      <span>{timetableTimezoneMode === 'utc' ? '24:00Z' : '24:00'}</span>
                    </div>
                  </div>
                  {DAY_KEYS.map((dayKey, dayIdx) => {
                    const dayBars = ganttLayout.bars.filter((b) => b.dayIndex === dayIdx);
                    const freezeHorizon = ganttLayout.freezeHorizon;
                    const dayFreezeBands =
                      freezeHorizon?.dayBands.filter((band) => band.dayIndex === dayIdx) ?? [];
                    return (
                      <div key={dayKey} className="mb-1 flex items-center gap-2">
                        <div className="w-10 shrink-0 text-xs font-medium text-[var(--text-secondary)]">
                          {t(`common:time.daysShort.${dayKey}`)}
                        </div>
                        <div className="relative h-8 flex-1 overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)]">
                          {dayFreezeBands.map((band, bIdx) => (
                            <div
                              key={`freeze-band-${String(dayIdx)}-${String(bIdx)}`}
                              data-testid={`gantt-freeze-band-day-${String(dayIdx)}`}
                              aria-hidden="true"
                              className="pointer-events-none absolute top-0 bottom-0 z-0 border-x border-[#DF7474]/35 bg-[#DF7474]/10"
                              style={{
                                left: `${((band.startMinOfDay / 1440) * 100).toFixed(2)}%`,
                                width: `${Math.max(0.5, ((band.endMinOfDay - band.startMinOfDay) / 1440) * 100).toFixed(2)}%`,
                              }}
                            />
                          ))}
                          {freezeHorizon && freezeHorizon.nowDayIndex === dayIdx && (
                            <div
                              data-testid="gantt-freeze-now-marker"
                              title={t('common:routes.timetableFreezeNowTag', {
                                time: formatDayClockInDisplayZone(freezeHorizon.startAbsoluteMinute),
                              })}
                              aria-hidden="true"
                              className="pointer-events-none absolute top-0 bottom-0 z-30 w-0.5 bg-[#80B5E0]"
                              style={{
                                left: `${((freezeHorizon.nowMinOfDay / 1440) * 100).toFixed(2)}%`,
                              }}
                            />
                          )}
                          {freezeHorizon && freezeHorizon.cutoffDayIndex === dayIdx && (
                            <div
                              data-testid="gantt-freeze-cutoff-marker"
                              title={t('common:routes.timetableFreezeCutoffTag', {
                                time: formatDayClockInDisplayZone(freezeHorizon.endAbsoluteMinute),
                              })}
                              aria-hidden="true"
                              className="pointer-events-none absolute top-0 bottom-0 z-30 w-0.5 bg-[#F08A8A]"
                              style={{
                                left: `${((freezeHorizon.cutoffMinOfDay / 1440) * 100).toFixed(2)}%`,
                              }}
                            />
                          )}
                          {dayBars.map((bar) => {
                            const leftPct = (bar.startMinOfDay / 1440) * 100;
                            const widthPct = Math.max(0.9, ((bar.endMinOfDay - bar.startMinOfDay) / 1440) * 100);
                            const isInteractive =
                              bar.kind === 'leg' ||
                              bar.kind === 'turnaround' ||
                              bar.kind === 'frozen' ||
                              bar.kind === 'pending';
                            const isSelected =
                              selectedGanttBar !== null &&
                              (selectedGanttBar.id === bar.id ||
                                (selectedGanttBar.rotationId === bar.rotationId &&
                                  selectedGanttBar.kind !== 'frozen' &&
                                  (bar.kind === 'leg' || bar.kind === 'turnaround')));

                            if (!isInteractive) {
                              return (
                                <div
                                  key={bar.id}
                                  data-testid={`gantt-bg-${bar.kind}-${bar.id}`}
                                  title={`${bar.label} (${bar.rotationId})`}
                                  className={`pointer-events-none absolute top-0.5 bottom-0.5 flex items-center overflow-hidden rounded-[3px] px-1 text-[9px] font-medium whitespace-nowrap ${ganttBarToneClass(
                                    bar.kind,
                                    bar.source,
                                    bar.isThroughGroup,
                                    false,
                                  )}`}
                                  style={{ left: `${leftPct.toFixed(2)}%`, width: `${widthPct.toFixed(2)}%` }}
                                >
                                  <span className="truncate opacity-80">{bar.label}</span>
                                </div>
                              );
                            }

                            return (
                              <button
                                key={bar.id}
                                type="button"
                                data-testid={`gantt-block-${bar.id}`}
                                aria-pressed={isSelected}
                                title={`${bar.label} (${bar.rotationId})`}
                                onClick={() => {
                                  setSelectedGanttBlockId((curr) =>
                                    curr === bar.id ? null : bar.id,
                                  );
                                  if (bar.waveId && bar.waveId !== activeWave.waveId) {
                                    patchDraft({ activeWaveId: bar.waveId });
                                  }
                                }}
                                className={`absolute top-0.5 bottom-0.5 flex cursor-pointer items-center overflow-hidden rounded-[3px] px-1 text-left text-[10px] font-semibold whitespace-nowrap transition focus:outline-none focus-visible:ring-2 focus-visible:ring-white ${ganttBarToneClass(
                                  bar.kind,
                                  bar.source,
                                  bar.isThroughGroup,
                                  isSelected,
                                  bar.isActiveWave,
                                  bar.isLockedTurnaround,
                                  bar.isInFlight,
                                )}`}
                                style={{ left: `${leftPct.toFixed(2)}%`, width: `${widthPct.toFixed(2)}%` }}
                              >
                                <span className="truncate">{bar.label}</span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : (
              <div className="space-y-2 overflow-x-auto" data-testid="aircraft-gantt-continuous">
                <div className="min-w-[680px]">
                  <div className="mb-1 grid grid-cols-7 text-[10px] font-medium text-[var(--text-secondary)]">
                    {DAY_KEYS.map((dayKey) => (
                      <div key={dayKey} className="border-l border-[var(--border-subtle)]/70 pl-1">
                        {t(`common:time.daysShort.${dayKey}`)} 00:00
                      </div>
                    ))}
                  </div>
                  <div className="relative h-12 w-full overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)]">
                    {[1, 2, 3, 4, 5, 6].map((d) => (
                      <div
                        key={d}
                        aria-hidden="true"
                        className="pointer-events-none absolute top-0 bottom-0 border-l border-[var(--border-subtle)]/50"
                        style={{ left: `${((d / 7) * 100).toFixed(4)}%` }}
                      />
                    ))}
                    {ganttLayout.freezeHorizon?.continuousBands.map((band, bIdx) => (
                      <div
                        key={`cont-freeze-band-${String(bIdx)}`}
                        data-testid={`gantt-continuous-freeze-band-${String(bIdx)}`}
                        aria-hidden="true"
                        className="pointer-events-none absolute top-0 bottom-0 z-0 border-x border-[#DF7474]/35 bg-[#DF7474]/10"
                        style={{
                          left: `${((band.startWeekMin / 10_080) * 100).toFixed(3)}%`,
                          width: `${Math.max(0.4, ((band.endWeekMin - band.startWeekMin) / 10_080) * 100).toFixed(3)}%`,
                        }}
                      />
                    ))}
                    {ganttLayout.freezeHorizon && (
                      <>
                        <div
                          aria-hidden="true"
                          className="pointer-events-none absolute top-0 bottom-0 z-30 w-0.5 bg-[#80B5E0]"
                          style={{
                            left: `${((ganttLayout.freezeHorizon.nowWeekMinDisplay / 10_080) * 100).toFixed(3)}%`,
                          }}
                        />
                        <div
                          aria-hidden="true"
                          className="pointer-events-none absolute top-0 bottom-0 z-30 w-0.5 bg-[#F08A8A]"
                          style={{
                            left: `${((ganttLayout.freezeHorizon.cutoffWeekMinDisplay / 10_080) * 100).toFixed(3)}%`,
                          }}
                        />
                      </>
                    )}
                    {ganttLayout.continuousBars.map((bar) => {
                      const leftPct = (bar.startWeekMin / 10_080) * 100;
                      const widthPct = Math.max(0.35, ((bar.endWeekMin - bar.startWeekMin) / 10_080) * 100);
                      const isInteractive =
                        bar.kind === 'leg' ||
                        bar.kind === 'turnaround' ||
                        bar.kind === 'frozen' ||
                        bar.kind === 'pending';
                      const isSelected =
                        selectedGanttBar !== null &&
                        (selectedGanttBar.id === bar.id ||
                          (selectedGanttBar.rotationId === bar.rotationId &&
                            selectedGanttBar.kind !== 'frozen' &&
                            (bar.kind === 'leg' || bar.kind === 'turnaround')));

                      if (!isInteractive) {
                        return (
                          <div
                            key={bar.id}
                            title={`${bar.label} (${bar.rotationId})`}
                            className={`pointer-events-none absolute top-1 bottom-1 flex items-center overflow-hidden rounded-[3px] px-1 text-[9px] font-medium whitespace-nowrap ${ganttBarToneClass(
                              bar.kind,
                              bar.source,
                              bar.isThroughGroup,
                              false,
                            )}`}
                            style={{ left: `${leftPct.toFixed(3)}%`, width: `${widthPct.toFixed(3)}%` }}
                          >
                            <span className="truncate opacity-80">{bar.label}</span>
                          </div>
                        );
                      }

                      return (
                        <button
                          key={bar.id}
                          type="button"
                          data-testid={`gantt-continuous-block-${bar.id}`}
                          aria-pressed={isSelected}
                          title={`${bar.label} (${bar.rotationId})`}
                          onClick={() => {
                            setSelectedGanttBlockId((curr) => (curr === bar.id ? null : bar.id));
                            if (bar.waveId && bar.waveId !== activeWave.waveId) {
                              patchDraft({ activeWaveId: bar.waveId });
                            }
                          }}
                          className={`absolute top-1 bottom-1 flex cursor-pointer items-center overflow-hidden rounded-[3px] px-1 text-left text-[10px] font-semibold whitespace-nowrap transition focus:outline-none focus-visible:ring-2 focus-visible:ring-white ${ganttBarToneClass(
                            bar.kind,
                            bar.source,
                            bar.isThroughGroup,
                            isSelected,
                            bar.isActiveWave,
                            bar.isLockedTurnaround,
                            bar.isInFlight,
                          )}`}
                          style={{ left: `${leftPct.toFixed(3)}%`, width: `${widthPct.toFixed(3)}%` }}
                        >
                          <span className="truncate">{bar.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}

            {/* Block Legend */}
            {ganttLayout.bars.length > 0 && (
              <div className="mt-2.5 flex flex-wrap items-center gap-x-3.5 gap-y-1 text-[11px] text-[var(--text-secondary)]">
                <span className="inline-flex items-center gap-1.5">
                  <span className="inline-block h-2.5 w-3 rounded-[2px] bg-[var(--accent)]" />
                  {t('common:routes.ganttLegendLeg')}
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="inline-block h-2.5 w-3 rounded-[2px] border-b-2 border-[#65B88A] bg-[var(--accent)]" />
                  {t('common:routes.timetableLegendThrough')}
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="inline-block h-2.5 w-3 rounded-[2px] bg-[var(--status-warning)]/80" />
                  {t('common:routes.ganttLegendTurn')}
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="inline-block h-2.5 w-3 rounded-[2px] border border-dashed border-[#65B88A] bg-[#65B88A]/20" />
                  {t('common:routes.timetableLegendMaint')}
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="inline-block h-2.5 w-3 rounded-[2px] bg-[var(--bg-surface-elevated)]" />
                  {t('common:routes.timetableLegendIdle')}
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="inline-block h-2.5 w-3 rounded-[2px] border border-[#DF7474] bg-[#DF7474]/30" />
                  {t('common:routes.timetableLegendFrozen')}
                </span>
                {ganttLayout.freezeHorizon && (
                  <span className="inline-flex items-center gap-1.5">
                    <span className="inline-block h-2.5 w-3 rounded-[2px] border border-[#DF7474]/45 bg-[#DF7474]/12" />
                    {t('common:routes.timetableLegendFreezeWindow')}
                  </span>
                )}
                <span className="inline-flex items-center gap-1.5">
                  <span className="inline-block h-2.5 w-3 rounded-[2px] border border-dashed border-[#80B5E0] bg-[#80B5E0]/25" />
                  {t('common:routes.timetableLegendPending')}
                </span>
              </div>
            )}

            {/* Selected Block Inspector & Draft-Only Time Nudges (-60 / -15 / +15 / +60 min) */}
            <div
              data-testid="timetable-nudge-bar"
              className="mt-3 space-y-2 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  {selectedGanttBar ? (
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          data-testid="timetable-selected-block-label"
                          className="font-semibold text-[var(--text-primary)]"
                        >
                          {t('common:routes.timetableSelectedBlockTitle', {
                            label: selectedGanttBar.label,
                            rotationId: selectedGanttBar.rotationId,
                          })}
                        </span>
                        {selectedGanttBar.isThroughGroup && (
                          <StatusBadge tone="success" label={t('common:routes.timetableThroughBadge')} />
                        )}
                        <span
                          data-testid="timetable-selected-block-meta"
                          className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums"
                        >
                          {t('common:routes.timetableBlockMeta', {
                            block: selectedGanttBar.blockMinutes ?? 0,
                            dwell: selectedGanttBar.dwellMinutes ?? minTurnaround,
                            source: selectedBlockSourceLabel,
                          })}
                        </span>
                      </div>
                      {selectedBlockLockExplanation && (
                        <p
                          data-testid="timetable-selected-block-lock-reason"
                          className="text-[11px] text-[#F7C6C6]"
                        >
                          {selectedBlockLockExplanation}
                        </p>
                      )}
                    </div>
                  ) : (
                    <span className="text-[11px] text-[var(--text-secondary)]">
                      {t('common:routes.timetableSelectBlockHint')}
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] text-[var(--text-secondary)]">
                    {t('common:routes.timetableDraftNudgeLabel')}
                  </span>
                  {([-60, -15, 15, 60] as const).map((delta) => (
                    <button
                      key={delta}
                      type="button"
                      data-testid={`timetable-nudge-${delta > 0 ? `+${String(delta)}` : String(delta)}`}
                      onClick={() => {
                        handleDraftTimeNudge(delta);
                      }}
                      className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2 py-0.5 font-mono text-[11px] font-semibold text-[var(--text-primary)] transition hover:bg-[var(--bg-surface-hover)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-focus)]"
                    >
                      {delta > 0 ? `+${String(delta)}m` : `${String(delta)}m`}
                    </button>
                  ))}
                </div>
              </div>
              <p className="text-[11px] text-[var(--text-secondary)]">
                {t('common:routes.timetableNudgeDraftNote')}
              </p>
            </div>

            {/* Auto-Space Proposal Review Card (never silently applies!) */}
            {proposal && (
              <div
                data-testid="autospace-proposal-card"
                className="mt-3 rounded-[5px] border border-[var(--accent-border)] bg-[var(--accent-soft)] p-3 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <strong className="text-[var(--accent)]">{t('common:routes.autoSpaceProposalTitle')}</strong>
                  <button
                    type="button"
                    data-testid="autospace-apply-btn"
                    onClick={handleApplyProposal}
                    className="at-accent-btn rounded-[4px] px-3 py-1 font-semibold"
                  >
                    {t('common:routes.autoSpaceApplyAction')}
                  </button>
                </div>
                <p className="mt-1 text-[var(--text-primary)] tabular-nums">
                  {proposal.proposedDayPattern} ({proposal.rotationsPerWeek}x/wk) ·{' '}
                  {String(proposal.proposedLocalHour).padStart(2, '0')}:
                  {String(proposal.proposedLocalMinute).padStart(2, '0')} ·{' '}
                  {t('common:routes.ganttMaintOk', { minutes: proposal.maxBaseMaintenanceGapMinutes })}
                </p>
                <p className="mt-1 text-[11px] text-[var(--text-secondary)]">{t('common:routes.autoSpaceNote')}</p>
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
              <p
                className="mb-3 rounded-[4px] border border-[var(--status-warning)]/45 bg-[var(--status-warning)]/10 px-3 py-1.5 text-xs text-[#EDD49F]"
                data-testid="forecast-disclaimer"
              >
                ▲ {t('common:forecast.estimateDisclaimer')}
              </p>

              {forecast.conflicts.length > 0 && (
                <ul className="mb-3 space-y-1.5 text-xs text-[#F4B6B6]" data-testid="forecast-conflicts">
                  {forecast.conflicts.map((c, i) => (
                    <li
                      key={`${c.code}-${String(i)}`}
                      className="rounded-[4px] border border-[var(--status-negative)]/55 bg-[var(--status-negative)]/12 px-3 py-2"
                    >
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
                    <h3 className="mb-1 text-xs font-semibold text-[var(--text-secondary)]">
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
                    <h3 className="mb-1 text-xs font-semibold text-[var(--text-secondary)]">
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
                  <h3 className="mb-2 text-xs font-semibold text-[var(--text-secondary)]">
                    {t('common:routes.occTableTitle')}
                  </h3>
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-[var(--border-subtle)] text-[var(--text-secondary)]">
                      <tr>
                        <th className="py-1.5 pr-3">{t('common:routes.colOccLeg')}</th>
                        <th className="py-1.5 pr-3">{t('common:routes.colOccLocalDep')}</th>
                        <th className="py-1.5 pr-3">{t('common:routes.colOccPax')}</th>
                        <th className="py-1.5 pr-3">{t('common:routes.colOccLf')}</th>
                        <th className="py-1.5 pr-3">{t('common:routes.colOccRev')}</th>
                        <th className="py-1.5">{t('common:routes.colOccContrib')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-subtle)]/60">
                      {forecast.occurrences.slice(0, 14).map((occ) => (
                        <tr key={occ.occurrenceId}>
                          <td className="py-1.5 pr-3 font-mono text-[var(--text-primary)]">
                            {occ.serviceId} ({occ.originId}→{occ.destinationId})
                          </td>
                          <td className="py-1.5 pr-3 font-mono text-[var(--text-secondary)] tabular-nums">
                            {occ.departureMinute}m
                          </td>
                          <td className="py-1.5 pr-3 text-[var(--text-primary)] tabular-nums">
                            {occ.estimatedBookedSeats} / {occ.capacity}
                          </td>
                          <td className="py-1.5 pr-3 text-[var(--text-primary)] tabular-nums">
                            {formatBpsPercent(occ.estimatedLoadFactorBps, locale)}
                          </td>
                          <td className="py-1.5 pr-3 text-[var(--text-primary)] tabular-nums">
                            {formatDecimalCentsString(occ.estimatedRevenueCents, locale)}
                          </td>
                          <td className="py-1.5 text-[var(--text-primary)] tabular-nums">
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

          {/* Auto-Generated Physical Leg Sub-Segments & Through-Services Tables */}
          <PanelCard
            title={`${t('common:routes.subSegmentsTitle')} (${String(resolvedServices.length)})`}
          >
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs" data-testid="route-subsegment-table">
                <thead className="border-b border-[var(--border-subtle)] text-[var(--text-secondary)]">
                  <tr>
                    <th className="py-1.5 pr-2">{t('common:routes.colSubRoute')}</th>
                    <th className="py-1.5 pr-2">{t('common:routes.colSubServiceId')}</th>
                    <th className="py-1.5 pr-2">{t('common:routes.colSubDistanceBlock')}</th>
                    <th className="py-1.5 pr-2">{t('common:routes.colSubRefFare')}</th>
                    <th className="py-1.5 pr-2">{t('common:routes.colSubFareUsd')}</th>
                    <th className="py-1.5">{t('common:routes.colSubStatus')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]/60">
                  {resolvedServices.map((svc, idx) => (
                    <tr key={svc.pairKey}>
                      <td className="py-1.5 pr-2 font-mono text-[var(--text-primary)]">
                        {svc.originIata} → {svc.destinationIata}
                        <div className="mt-0.5">
                          <StatusBadge
                            tone={svc.reusedExisting ? 'info' : 'neutral'}
                            label={
                              svc.reusedExisting
                                ? t('common:routes.badgeExistingService')
                                : t('common:routes.badgeNewService')
                            }
                          />
                        </div>
                      </td>
                      <td className="py-1.5 pr-2">
                        <input
                          type="text"
                          aria-label={`Service ID ${svc.originIata}-${svc.destinationIata}`}
                          data-testid={idx === 0 ? 'route-out-id' : `sub-service-id-${svc.originIata}-${svc.destinationIata}`}
                          value={svc.serviceId}
                          onChange={(e) => {
                            handleServiceOverride(svc.pairKey, { serviceId: e.target.value });
                          }}
                          className="w-36 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1 font-mono text-xs text-[var(--text-primary)]"
                        />
                      </td>
                      <td className="py-1.5 pr-2 text-[var(--text-secondary)] tabular-nums">
                        {formatDistanceKm(svc.distanceMeters, locale)} · {svc.blockMinutes}m
                      </td>
                      <td className="py-1.5 pr-2 text-[var(--text-secondary)] tabular-nums">
                        {formatDecimalCentsString(svc.referenceFareCents, locale)}
                      </td>
                      <td className="py-1.5 pr-2">
                        <input
                          type="number"
                          min={10}
                          step={5}
                          aria-label={`Fare USD ${svc.originIata}-${svc.destinationIata}`}
                          data-testid={idx === 0 ? 'route-fare' : `sub-service-fare-${svc.originIata}-${svc.destinationIata}`}
                          value={svc.fareDollars}
                          onChange={(e) => {
                            handleServiceOverride(svc.pairKey, { fareDollars: e.target.value });
                          }}
                          className="w-24 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1 text-xs text-[var(--text-primary)] tabular-nums"
                        />
                      </td>
                      <td className="py-1.5">
                        {svc.issues.length === 0 ? (
                          <StatusBadge tone="success" label={t('common:routes.badgeFeasible')} />
                        ) : (
                          <div className="flex flex-wrap gap-1">
                            {svc.issues.map((iss, i) => (
                              <StatusBadge
                                key={`${iss.kind}-${String(i)}`}
                                tone="danger"
                                label={
                                  iss.kind === 'RANGE_EXCEEDED'
                                    ? t('common:routes.issueRangeExceeded')
                                    : iss.kind === 'RUNWAY_TOO_SHORT'
                                      ? t('common:routes.issueRunwayTooShort', { iata: iss.airportCode ?? '' })
                                      : iss.kind === 'MZFW_EXCEEDED'
                                        ? t('common:routes.issueMzfwExceeded')
                                        : iss.kind === 'MLW_OR_DEST_RUNWAY'
                                          ? t('common:routes.issueMlwOrDestRunway', { iata: iss.airportCode ?? '' })
                                          : iss.kind === 'MTOW_OR_ORIGIN_RUNWAY'
                                            ? t('common:routes.issueMtowOrOriginRunway', { iata: iss.airportCode ?? '' })
                                            : t('common:routes.issueZeroSlots', { iata: iss.airportCode ?? '' })
                                }
                              />
                            ))}
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="mt-4 border-t border-[var(--border-subtle)] pt-3">
              <h3 className="mb-2 text-xs font-semibold text-[var(--text-primary)]">
                {t('common:routes.autoThroughTitle')} ({resolvedThroughOffers.filter((o) => o.enabled).length}/
                {resolvedThroughOffers.length})
              </h3>
              {resolvedThroughOffers.length === 0 ? (
                <p className="text-xs text-[var(--text-secondary)]">{t('common:routes.autoThroughEmpty')}</p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs" data-testid="route-through-table">
                    <thead className="border-b border-[var(--border-subtle)] text-[var(--text-secondary)]">
                      <tr>
                        <th className="py-1.5 pr-2">{t('common:routes.colThroughEnable')}</th>
                        <th className="py-1.5 pr-2">{t('common:routes.colThroughOd')}</th>
                        <th className="py-1.5 pr-2">{t('common:routes.colThroughId')}</th>
                        <th className="py-1.5 pr-2">{t('common:routes.colThroughLegs')}</th>
                        <th className="py-1.5 pr-2">{t('common:routes.colThroughRefFare')}</th>
                        <th className="py-1.5 pr-2">{t('common:routes.colThroughFareUsd')}</th>
                        <th className="py-1.5">{t('common:routes.colThroughEligibility')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-subtle)]/60">
                      {resolvedThroughOffers.map((offer) => (
                        <tr key={offer.chainKey}>
                          <td className="py-1.5 pr-2">
                            <input
                              type="checkbox"
                              aria-label={`Include through-service ${offer.originIata} to ${offer.destinationIata}`}
                              data-testid={`through-toggle-${offer.originIata}-${offer.destinationIata}`}
                              disabled={!offer.detourValid}
                              checked={offer.enabled}
                              onChange={(e) => {
                                handleThroughOverride(offer.chainKey, { enabled: e.target.checked });
                              }}
                            />
                          </td>
                          <td className="py-1.5 pr-2 font-mono text-[var(--text-primary)]">
                            {offer.originIata} → {offer.destinationIata}
                            <div className="text-[11px] text-[var(--text-secondary)]">
                              via {offer.viaIatas.join(', ')}
                            </div>
                          </td>
                          <td className="py-1.5 pr-2">
                            <input
                              type="text"
                              aria-label={`Through service ID ${offer.originIata}-${offer.destinationIata}`}
                              data-testid={`through-id-${offer.originIata}-${offer.destinationIata}`}
                              value={offer.throughServiceId}
                              onChange={(e) => {
                                handleThroughOverride(offer.chainKey, { throughServiceId: e.target.value });
                              }}
                              className="w-40 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1 font-mono text-xs text-[var(--text-primary)]"
                            />
                          </td>
                          <td className="py-1.5 pr-2 font-mono text-[11px] text-[var(--text-secondary)]">
                            {offer.legServiceIds.join(' → ')}
                          </td>
                          <td className="py-1.5 pr-2 text-[var(--text-secondary)] tabular-nums">
                            {formatDecimalCentsString(offer.referenceFareCents, locale)}
                          </td>
                          <td className="py-1.5 pr-2">
                            <input
                              type="number"
                              min={10}
                              step={5}
                              aria-label={`Through fare USD ${offer.originIata}-${offer.destinationIata}`}
                              data-testid={`through-fare-${offer.originIata}-${offer.destinationIata}`}
                              value={offer.fareDollars}
                              onChange={(e) => {
                                handleThroughOverride(offer.chainKey, { fareDollars: e.target.value });
                              }}
                              className="w-24 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1 text-xs text-[var(--text-primary)] tabular-nums"
                            />
                          </td>
                          <td className="py-1.5">
                            {!offer.detourValid ? (
                              <StatusBadge
                                tone="danger"
                                label={t('common:routes.throughDetourExceeded', {
                                  ratio: offer.detourRatio.toFixed(2),
                                })}
                              />
                            ) : offer.dwellExceedsMax ? (
                              <StatusBadge tone="warning" label={t('common:routes.throughDwellTooLong')} />
                            ) : (
                              <StatusBadge
                                tone="success"
                                label={t('common:routes.throughEligibleBadge', {
                                  ratio: offer.detourRatio.toFixed(2),
                                })}
                              />
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </PanelCard>
        </div>

        {/* Right Side Inspector: Multi-Rotation Wave Tabs + Route Book Picker + Per-Leg Timing + Weekday Pills */}
        <div className="space-y-4 xl:col-span-5">
          <PanelCard
            title={
              activeWave.structureMode === 'chain'
                ? t('common:routes.stopChainTitle')
                : t('common:routes.customLegsTitle')
            }
            testId="route-inspector-panel"
            actions={
              activeWave.structureMode === 'chain' ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    data-testid="route-pick-chain-on-map-btn"
                    onClick={() => {
                      const validInitial = effectiveStopIds
                        .filter((id) => id.trim().length > 0)
                        .map((id) => asAirportId(id));
                      startMapPick({
                        mode: 'stop_chain',
                        title: t('common:mapPick.stopChainTitle'),
                        instruction: t('common:mapPick.stopChainInstruction'),
                        initialSelectedIds: validInitial,
                        minCount: 2,
                        maxCount: 5,
                        lockFirstStop: true,
                        loopPattern: activeWave.loopPattern,
                        eligibleAirportIds: operationalAirportIdSet,
                        defaultIneligibleReason: t('common:airportPicker.ineligibleZeroCapacity'),
                        onConfirm: (pickedIds: readonly AirportId[]) => {
                          if (pickedIds.length >= 2) {
                            updateActiveWave((w) =>
                              buildAutoDowngradedWaveIfNeeded(
                                { ...w, stopAirportIds: [...pickedIds] },
                                otherWavesRotations,
                                effectiveBaseAirportId,
                              ),
                            );
                          }
                        },
                      });
                    }}
                    className="at-accent-outline rounded-[4px] border px-2 py-1 text-xs font-medium"
                  >
                    {t('common:routes.pickChainOnMapAction')}
                  </button>
                  <select
                    id="route-loop-pattern"
                    data-testid="route-loop-pattern"
                    aria-label={t('common:routes.loopPatternLabel')}
                    value={activeWave.loopPattern}
                    onChange={(e) => {
                      const nextPattern = e.target.value as RouteLoopPattern;
                      updateActiveWave((w) =>
                        buildAutoDowngradedWaveIfNeeded(
                          { ...w, loopPattern: nextPattern },
                          otherWavesRotations,
                          effectiveBaseAirportId,
                        ),
                      );
                    }}
                    className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1 text-xs text-[var(--text-primary)]"
                  >
                    <option value="out_and_back">{t('common:routes.loopOutAndBack')}</option>
                    <option value="circular">{t('common:routes.loopCircular')}</option>
                  </select>
                  <button
                    type="button"
                    data-testid="route-customize-legs-btn"
                    onClick={handleSwitchToCustomLegs}
                    className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2 py-1 text-xs text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
                  >
                    {t('common:routes.customizeLegsAction')}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  data-testid="route-add-custom-leg-btn"
                  onClick={handleAddCustomLeg}
                  className="at-accent-outline rounded-[4px] border px-2 py-1 text-xs font-semibold"
                >
                  + {t('common:routes.addCustomLegAction')}
                </button>
              )
            }
          >
            {/* Multi-Rotation Wave Tabs Header (+ Add Rotation & Duplicate Wave) */}
            <div
              data-testid="wave-tabs-bar"
              className="mb-3 space-y-2 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] font-semibold text-[var(--text-secondary)]">
                  {t('common:routes.waveTabsTitle', { count: effectiveWaves.length })}
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    data-testid="wave-duplicate-btn"
                    onClick={handleDuplicateActiveWave}
                    className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
                  >
                    {t('common:routes.waveDuplicateAction')}
                  </button>
                  <button
                    type="button"
                    data-testid="wave-add-btn"
                    onClick={handleAddRotationWave}
                    className="at-accent-outline rounded-[4px] border px-2 py-1 text-[11px] font-semibold"
                  >
                    + {t('common:routes.waveAddAction')}
                  </button>
                </div>
              </div>

              <div className="flex flex-wrap gap-1.5" role="tablist" aria-label={t('common:routes.waveTabsTitle', { count: effectiveWaves.length })}>
                {effectiveWaves.map((w, idx) => {
                  const isCurrent = w.waveId === activeWave.waveId;
                  const wStopsText =
                    w.structureMode === 'chain'
                      ? w.stopAirportIds
                          .map((id) => airportById.get(id)?.iataCode ?? id)
                          .join(w.loopPattern === 'circular' ? '→' : '↔')
                      : w.customLegs
                          .map((cl) => airportById.get(cl.originId)?.iataCode ?? cl.originId)
                          .join('→');
                  const wDaysCount = countActiveWeekdays(w.operatingDays);
                  const wTime = formatClockHhMm(w.lockedLocalHour, w.lockedLocalMinute);

                  return (
                    <div
                      key={w.waveId}
                      className={`inline-flex items-center overflow-hidden rounded-[4px] border text-[11px] transition ${
                        isCurrent
                          ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)] font-semibold'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      <button
                        type="button"
                        role="tab"
                        aria-selected={isCurrent}
                        data-testid={`wave-tab-${String(idx)}`}
                        onClick={() => {
                          patchDraft({ activeWaveId: w.waveId });
                        }}
                        className="px-2 py-1 text-left font-mono"
                      >
                        W{idx + 1}: {wStopsText || '—'} · {wDaysCount}× {wTime}
                      </button>
                      {effectiveWaves.length > 1 && (
                        <button
                          type="button"
                          data-testid={`wave-delete-btn-${String(idx)}`}
                          aria-label={t('common:routes.waveDeleteAria', { index: idx + 1 })}
                          onClick={() => {
                            handleDeleteWave(w.waveId);
                          }}
                          className="border-l border-[var(--border-subtle)]/70 px-1.5 py-1 text-[10px] text-[#F4B6B6] hover:bg-[var(--status-negative)]/20"
                        >
                          ✕
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Searchable Route Book Quick-Picker */}
              {routeBookItems.length > 0 || routeBookSearch.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1.5 border-t border-[var(--border-subtle)]/70 pt-2">
                  <input
                    type="search"
                    data-testid="wave-routebook-search"
                    value={routeBookSearch}
                    onChange={(e) => {
                      setRouteBookSearch(e.target.value);
                    }}
                    placeholder={t('common:routes.routeBookSearchPlaceholder')}
                    className="w-36 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
                  />
                  <select
                    data-testid="wave-routebook-picker"
                    aria-label={t('common:routes.pickFromRouteBookLabel')}
                    value=""
                    onChange={(e) => {
                      const chosenKey = e.target.value;
                      const chosen = routeBookItems.find((it) => it.key === chosenKey);
                      if (!chosen) return;
                      const nextWaves = effectiveWaves.map((w) =>
                        w.waveId === activeWave.waveId
                          ? buildAutoDowngradedWaveIfNeeded(
                              {
                                ...w,
                                structureMode: 'chain',
                                loopPattern: chosen.loopPattern,
                                stopAirportIds: [...chosen.stopAirportIds],
                              },
                              otherWavesRotations,
                              effectiveBaseAirportId,
                            )
                          : w,
                      );
                      patchDraft({
                        waves: nextWaves,
                        serviceOverrides: {
                          ...draft.serviceOverrides,
                          ...chosen.serviceOverrides,
                        },
                      });
                    }}
                    className="min-w-0 flex-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-primary)]"
                  >
                    <option value="">
                      {t('common:routes.pickFromRouteBookPlaceholder', {
                        count: routeBookItems.length,
                      })}
                    </option>
                    {routeBookItems.map((it) => (
                      <option key={it.key} value={it.key}>
                        {it.label}
                        {it.isQueuedOnly ? ` (${t('common:routesPortfolio.statusQueued')})` : ''}
                      </option>
                    ))}
                  </select>
                </div>
              ) : null}
            </div>

            {activeWave.structureMode === 'chain' ? (
              <div className="space-y-2" data-testid="stop-chain-builder">
                <div className="grid gap-2 sm:grid-cols-2">
                  {effectiveStopIds.map((stopId, idx) => (
                    <div
                      key={`stop-${String(idx)}`}
                      className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)]/70 p-2"
                    >
                      <div className="mb-1 flex items-center justify-between gap-1">
                        <label
                          htmlFor={`route-stop-${String(idx)}`}
                          className="text-[11px] font-medium text-[var(--text-secondary)]"
                        >
                          {idx === 0
                            ? t('common:routes.stopBaseBadge')
                            : t('common:routes.stopLabel', { index: idx + 1 })}
                        </label>
                        {idx >= 2 && (
                          <button
                            type="button"
                            data-testid={`route-remove-stop-${String(idx)}`}
                            onClick={() => {
                              handleRemoveStop(idx);
                            }}
                            className="text-[11px] text-[#F4B6B6] hover:underline"
                          >
                            {t('common:routes.removeStopAction')}
                          </button>
                        )}
                      </div>
                      <AirportPicker
                        id={`route-stop-${String(idx)}`}
                        testId={idx === 1 ? 'route-destination' : `route-stop-${String(idx)}`}
                        ariaLabel={
                          idx === 0
                            ? t('common:routes.stopBaseBadge')
                            : t('common:routes.stopLabel', { index: idx + 1 })
                        }
                        airports={idx === 0 ? ownedBaseAirports : airports}
                        value={stopId}
                        locale={locale}
                        compact
                        disabled={
                          idx === 0 &&
                          draft.assignmentMode === 'existing' &&
                          (selectedAircraft !== null || selectedPlannedAircraft !== null)
                        }
                        ownedBaseIds={buyBaseScope.ownedBaseIds}
                        plannedBaseIds={buyBaseScope.plannedOnlyBaseIds}
                        recentAirportIds={recentAirportIds}
                        evaluateEligibility={
                          idx === 0
                            ? evaluateOwnedBaseEligibility
                            : evaluateDestinationEligibility
                        }
                        isAirportEligible={
                          idx === 0 ? isOwnedBaseEligible : isAirportOperationalForBase
                        }
                        onChange={(nextId) => {
                          handleStopChange(idx, nextId);
                        }}
                        onPickOnMap={
                          idx === 0 &&
                          draft.assignmentMode === 'existing' &&
                          (selectedAircraft !== null || selectedPlannedAircraft !== null)
                            ? undefined
                            : () => {
                                startMapPick({
                                  mode: 'single',
                                  title:
                                    idx === 0
                                      ? t('common:mapPick.deliveryBaseTitle')
                                      : t('common:mapPick.stopPickTitle', { index: idx + 1 }),
                                  instruction:
                                    idx === 0
                                      ? t('common:mapPick.deliveryBaseInstruction')
                                      : t('common:mapPick.stopPickInstruction'),
                                  initialSelectedIds: stopId ? [asAirportId(stopId)] : [],
                                  eligibleAirportIds:
                                    idx === 0 ? ownedBaseSet : operationalAirportIdSet,
                                  defaultIneligibleReason:
                                    idx === 0
                                      ? t('common:airportPicker.ineligibleNotOperatingBase')
                                      : t('common:airportPicker.ineligibleZeroCapacity'),
                                  onConfirm: (pickedIds: readonly AirportId[]) => {
                                    const picked = pickedIds[0];
                                    if (picked) {
                                      handleStopChange(idx, picked);
                                    }
                                  },
                                });
                              }
                        }
                      />
                      {(() => {
                        const stopAp = airportById.get(stopId);
                        if (!stopAp) return null;
                        const plateau = resolveAirportPlateauCategory(stopAp);
                        return (
                          <div
                            data-testid={`route-stop-airfield-${String(idx)}`}
                            className="mt-1.5 flex flex-wrap items-center gap-1 text-[10px] text-[var(--text-secondary)]"
                          >
                            <StatusBadge
                              tone={
                                plateau === 'high_plateau'
                                  ? 'danger'
                                  : plateau === 'plateau'
                                    ? 'warning'
                                    : 'neutral'
                              }
                              label={t(`common:airports.plateau.${plateau}`)}
                            />
                            <span className="tabular-nums">
                              {t('common:routes.airfieldElevRwyBrief', {
                                elevation: formatIntegerCount(stopAp.elevationMeters, locale),
                                runway: formatIntegerCount(stopAp.longestRunwayMeters, locale),
                              })}
                            </span>
                          </div>
                        );
                      })()}
                    </div>
                  ))}
                  {effectiveStopIds.length < 5 && (
                    <button
                      type="button"
                      data-testid="route-add-stop-btn"
                      onClick={handleAddStop}
                      className="flex min-h-[68px] items-center justify-center rounded-[4px] border border-dashed border-[var(--accent-border)] bg-[var(--accent-soft)] p-2 text-xs font-semibold text-[var(--accent)] hover:bg-[var(--accent-soft)]/80"
                    >
                      + {t('common:routes.addStopAction')}
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div data-testid="custom-legs-builder">
                {customLoopBroken && (
                  <p className="mb-2 rounded-[4px] border border-[var(--status-warning)]/55 bg-[var(--status-warning)]/12 px-2.5 py-1.5 text-xs text-[#EDD49F]">
                    ▲ {t('common:routes.customLoopWarning', { base: effectiveBaseAirportId })}
                  </p>
                )}

                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-[var(--border-subtle)] text-[var(--text-secondary)]">
                      <tr>
                        <th className="py-1.5 pr-2">{t('common:routes.colLegOrder')}</th>
                        <th className="py-1.5 pr-2">{t('common:routes.colLegOrigin')}</th>
                        <th className="py-1.5 pr-2">{t('common:routes.colLegDest')}</th>
                        <th className="py-1.5 pr-2">{t('common:routes.colLegDwell')}</th>
                        <th className="py-1.5">{t('common:fleet.colAction')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-subtle)]/60">
                      {activeWave.customLegs.map((leg, idx) => (
                        <tr key={leg.id}>
                          <td className="py-1.5 pr-2 font-mono text-[var(--text-secondary)]">L{idx + 1}</td>
                          <td className="py-1.5 pr-2">
                            <div className="w-40">
                              <AirportPicker
                                testId={`custom-leg-origin-${String(idx)}`}
                                ariaLabel={`Leg ${String(idx + 1)} origin`}
                                airports={airports}
                                value={leg.originId}
                                locale={locale}
                                compact
                                ownedBaseIds={buyBaseScope.ownedBaseIds}
                                plannedBaseIds={buyBaseScope.plannedOnlyBaseIds}
                                recentAirportIds={recentAirportIds}
                                evaluateEligibility={evaluateDestinationEligibility}
                                isAirportEligible={isAirportOperationalForBase}
                                onChange={(nextId) => {
                                  handleUpdateCustomLeg(leg.id, { originId: nextId });
                                  recordRecentAirport(asAirportId(nextId));
                                }}
                              />
                            </div>
                          </td>
                          <td className="py-1.5 pr-2">
                            <div className="w-40">
                              <AirportPicker
                                testId={`custom-leg-dest-${String(idx)}`}
                                ariaLabel={`Leg ${String(idx + 1)} destination`}
                                airports={airports}
                                value={leg.destinationId}
                                locale={locale}
                                compact
                                ownedBaseIds={buyBaseScope.ownedBaseIds}
                                plannedBaseIds={buyBaseScope.plannedOnlyBaseIds}
                                recentAirportIds={recentAirportIds}
                                evaluateEligibility={evaluateDestinationEligibility}
                                isAirportEligible={isAirportOperationalForBase}
                                onChange={(nextId) => {
                                  handleUpdateCustomLeg(leg.id, { destinationId: nextId });
                                  recordRecentAirport(asAirportId(nextId));
                                }}
                              />
                            </div>
                          </td>
                          <td className="py-1.5 pr-2">
                            <input
                              type="number"
                              min={minTurnaround}
                              max={360}
                              value={leg.dwellMinutes}
                              onChange={(e) => {
                                handleUpdateCustomLeg(leg.id, {
                                  dwellMinutes: Math.max(minTurnaround, Number(e.target.value) || minTurnaround),
                                });
                              }}
                              className="w-16 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-1.5 py-1 text-xs text-[var(--text-primary)] tabular-nums"
                            />
                          </td>
                          <td className="py-1.5">
                            <div className="flex flex-wrap items-center gap-1">
                              <button
                                type="button"
                                data-testid={`custom-leg-pick-sector-${String(idx)}`}
                                onClick={() => {
                                  startMapPick({
                                    mode: 'origin_destination',
                                    title: t('common:mapPick.sectorTitle', { index: idx + 1 }),
                                    instruction: t('common:mapPick.sectorInstruction'),
                                    initialSelectedIds:
                                      leg.originId && leg.destinationId
                                        ? [asAirportId(leg.originId), asAirportId(leg.destinationId)]
                                        : [],
                                    minCount: 2,
                                    maxCount: 2,
                                    eligibleAirportIds: operationalAirportIdSet,
                                    defaultIneligibleReason: t(
                                      'common:airportPicker.ineligibleZeroCapacity',
                                    ),
                                    onConfirm: (pickedIds: readonly AirportId[]) => {
                                      const orig = pickedIds[0];
                                      const dest = pickedIds[1];
                                      if (orig && dest) {
                                        handleUpdateCustomLeg(leg.id, {
                                          originId: orig,
                                          destinationId: dest,
                                        });
                                      }
                                    },
                                  });
                                }}
                                className="at-accent-outline rounded-[4px] border px-2 py-0.5 text-[11px] font-medium"
                              >
                                {t('common:airportPicker.pickOnMapShort')}
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  handleRemoveCustomLeg(leg.id);
                                }}
                                className="rounded-[4px] border border-[var(--status-negative)]/55 px-2 py-0.5 text-[11px] text-[#F4B6B6] hover:bg-[var(--status-negative)]/15"
                              >
                                {t('common:routes.removeCustomLegAction')}
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* Wave Clock-Face Time Lock + Reference Timezone + Effective Minute */}
            <div className="mt-4 grid gap-2.5 border-t border-[var(--border-subtle)] pt-3 sm:grid-cols-3">
              <div>
                <label htmlFor="route-lock-mode" className="block text-xs text-[var(--text-secondary)]">
                  {t('common:routes.lockModeLabel')}
                </label>
                <select
                  id="route-lock-mode"
                  data-testid="route-lock-mode"
                  value={activeWave.lockMode}
                  onChange={(e) => {
                    const nextLock = e.target.value as TimeLockMode;
                    updateActiveWave((w) => ({ ...w, lockMode: nextLock }));
                  }}
                  className="mt-1 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
                >
                  <option value="departure">{t('common:routes.lockDeparture')}</option>
                  <option value="arrival">{t('common:routes.lockArrival')}</option>
                </select>
              </div>

              <div>
                <label htmlFor="route-locked-hour" className="block text-xs text-[var(--text-secondary)]">
                  {t('common:routes.lockedTimeLabel')}
                </label>
                <div className="mt-1 flex gap-1.5">
                  <input
                    id="route-locked-hour"
                    data-testid="route-locked-hour"
                    type="number"
                    min={0}
                    max={23}
                    value={activeWave.lockedLocalHour}
                    onChange={(e) => {
                      const h = Math.max(0, Math.min(23, Number(e.target.value) || 0));
                      updateActiveWave((w) => ({ ...w, lockedLocalHour: h }));
                    }}
                    className="w-1/2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1.5 text-xs text-[var(--text-primary)] tabular-nums"
                  />
                  <input
                    id="route-locked-minute"
                    data-testid="route-locked-minute"
                    aria-label="Locked local minute"
                    type="number"
                    min={0}
                    max={59}
                    step={5}
                    value={activeWave.lockedLocalMinute}
                    onChange={(e) => {
                      const m = Math.max(0, Math.min(59, Number(e.target.value) || 0));
                      updateActiveWave((w) => ({ ...w, lockedLocalMinute: m }));
                    }}
                    className="w-1/2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1.5 text-xs text-[var(--text-primary)] tabular-nums"
                  />
                </div>
              </div>

              <div>
                <label htmlFor="route-effective-min" className="block text-xs text-[var(--text-secondary)]">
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
                  className="mt-1 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1.5 text-xs text-[var(--text-primary)] tabular-nums"
                />
              </div>
            </div>

            {/* Arbitrary Non-Daily Weekday Pills (Mon..Sun), Quick Presets & > 24h Circular Overlap Guard */}
            {(() => {
              const refAirport =
                activeWave.lockMode === 'departure' ? firstLegOrigin : firstLegDest;
              const activeTzLabel =
                activeWave.referenceTimezone === 'utc'
                  ? 'UTC+00:00'
                  : refAirport
                    ? `${refAirport.iataCode} ${formatUtcOffsetLabel(refAirport.utcOffsetMinutes)}`
                    : formatUtcOffsetLabel(0);

              const describeConflict = (
                status: (typeof activeWaveOccupancy.dayStatuses)[number],
              ): string => {
                if (!status.conflictKind) return '';
                if (status.conflictKind === 'same_wave_overlap') {
                  const otherDayKey =
                    status.conflictingDayIndex !== undefined
                      ? (DAY_KEYS[status.conflictingDayIndex] ?? 'mon')
                      : 'mon';
                  return t('common:routes.dayConflictSameWave', {
                    day: t(`common:time.daysShort.${otherDayKey}`),
                  });
                }
                if (status.conflictKind === 'other_wave_overlap') {
                  return t('common:routes.dayConflictOtherWave', {
                    rotation: status.conflictingRotationId ?? '',
                  });
                }
                if (status.conflictKind === 'maintenance_window') {
                  return t('common:routes.dayConflictMaintenance');
                }
                if (status.conflictKind === 'frozen_commitment') {
                  return t('common:routes.dayConflictFrozen');
                }
                return t('common:routes.dayConflictExceedsWeek');
              };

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
                <div
                  data-testid="wave-weekday-section"
                  className="mt-3 space-y-2 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-semibold text-[var(--text-primary)]">
                        {t('common:routes.dayPatternLabel')}
                      </span>
                      <span
                        data-testid="wave-weekday-tz-label"
                        className="rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--accent)]"
                      >
                        {activeTzLabel}
                      </span>
                    </div>

                    <div
                      role="group"
                      aria-label={t('common:routes.waveRefTzAria')}
                      className="inline-flex overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[10px]"
                    >
                      <button
                        type="button"
                        data-testid="wave-ref-tz-local"
                        aria-pressed={activeWave.referenceTimezone === 'origin_local'}
                        onClick={() => {
                          handleSwitchWaveReferenceTimezone('origin_local');
                        }}
                        className={`px-2 py-0.5 font-medium ${
                          activeWave.referenceTimezone === 'origin_local'
                            ? 'at-accent-btn font-semibold'
                            : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {t('common:routes.waveRefTzLocal')}
                      </button>
                      <button
                        type="button"
                        data-testid="wave-ref-tz-utc"
                        aria-pressed={activeWave.referenceTimezone === 'utc'}
                        onClick={() => {
                          handleSwitchWaveReferenceTimezone('utc');
                        }}
                        className={`border-l border-[var(--border-subtle)] px-2 py-0.5 font-medium ${
                          activeWave.referenceTimezone === 'utc'
                            ? 'at-accent-btn font-semibold'
                            : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        UTC
                      </button>
                    </div>
                  </div>

                  {activeWaveOccupancy.exceeds24Hours && (
                    <div
                      data-testid="wave-cycle-over-24h-badge"
                      className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--status-warning)]/60 bg-[var(--status-warning)]/14 px-2.5 py-1.5 text-[11px] text-[#EDD49F]"
                    >
                      <span>
                        ▲{' '}
                        {t('common:routes.cycleExceeds24hBadge', {
                          duration: formatDurationHoursMinutes(activeWaveOccupancy.cycleMinutes),
                          maxFreq: activeWaveOccupancy.maxFixedTimeWeeklyFrequency,
                        })}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          openMultiAircraftModal({
                            stopAirportIds: effectiveStopIds.map((id) => asAirportId(id)),
                            loopPattern: activeWave.loopPattern,
                            serviceOverrides: draft.serviceOverrides,
                            throughOverrides: draft.throughOverrides,
                            initialLocalHour: activeWave.lockedLocalHour,
                            initialLocalMinute: activeWave.lockedLocalMinute,
                          });
                        }}
                        className="underline font-semibold text-[var(--accent)]"
                      >
                        {t('common:routes.assignMultipleAircraftAction')}
                      </button>
                    </div>
                  )}

                  {/* 7 Interactive Mon..Sun Toggle Pills */}
                  <div className="grid grid-cols-7 gap-1" role="group" aria-label={t('common:routes.dayPatternLabel')}>
                    {DAY_KEYS.map((dayKey, dayIdx) => {
                      const status = activeWaveOccupancy.dayStatuses[dayIdx];
                      if (!status) return null;
                      const dayShort = t(`common:time.daysShort.${dayKey}`);
                      const isDisabled = !status.selected && !status.canEnable;
                      const conflictReason = describeConflict(status);
                      const hasActiveConflict = status.selected && status.conflictKind !== null;

                      return (
                        <button
                          key={dayKey}
                          type="button"
                          data-testid={`wave-day-pill-${String(dayIdx)}`}
                          data-conflict={status.conflictKind ?? ''}
                          aria-pressed={status.selected}
                          disabled={isDisabled}
                          title={conflictReason || `${dayShort} (${activeTzLabel})`}
                          onClick={() => {
                            const nextFlags = [...activeWave.operatingDays] as [
                              boolean,
                              boolean,
                              boolean,
                              boolean,
                              boolean,
                              boolean,
                              boolean,
                            ];
                            nextFlags[dayIdx] = !status.selected;
                            updateActiveWave((w) => ({
                              ...w,
                              operatingDays: nextFlags,
                            }));
                          }}
                          className={`flex flex-col items-center justify-center rounded-[4px] border px-1 py-1.5 text-[11px] font-semibold transition ${
                            hasActiveConflict
                              ? 'border-[var(--status-negative)] bg-[var(--status-negative)]/25 text-[#F4B6B6]'
                              : status.selected
                                ? 'at-accent-btn border-transparent'
                                : isDisabled
                                  ? 'cursor-not-allowed border-[var(--border-subtle)]/50 bg-[var(--bg-surface)]/40 text-[var(--text-muted)] line-through opacity-55'
                                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:border-[var(--accent-border)]'
                          }`}
                        >
                          <span>{dayShort}</span>
                          {status.conflictKind && !status.selected && (
                            <span className="mt-0.5 text-[9px] leading-none text-[#EDD49F] no-underline">
                              !
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>

                  {/* Quick Preset Chips */}
                  <div className="flex flex-wrap items-center gap-1 pt-0.5">
                    {presets.map((preset) => {
                      const avail = activeWaveOccupancy.presetAvailability[preset.id];
                      const isMatch = weekdayFlagsEqual(
                        activeWave.operatingDays,
                        WEEKDAY_PRESETS[preset.id],
                      );
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          data-testid={`wave-preset-${preset.id}`}
                          disabled={!avail.valid}
                          onClick={() => {
                            updateActiveWave((w) => ({
                              ...w,
                              operatingDays: WEEKDAY_PRESETS[preset.id],
                            }));
                          }}
                          className={`rounded-[3px] border px-2 py-0.5 text-[10px] font-medium transition ${
                            isMatch
                              ? 'border-[var(--accent)] bg-[var(--accent-soft)] font-semibold text-[var(--accent)]'
                              : !avail.valid
                                ? 'cursor-not-allowed border-[var(--border-subtle)]/50 bg-[var(--bg-surface)]/40 text-[var(--text-muted)] opacity-50'
                                : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          {preset.label}
                        </button>
                      );
                    })}
                  </div>

                  {countActiveWeekdays(activeWave.operatingDays) === 0 && (
                    <p
                      data-testid="wave-no-days-warning"
                      className="text-[11px] text-[#F4B6B6]"
                    >
                      {t('common:routes.selectAtLeastOneDayWarning')}
                    </p>
                  )}
                </div>
              );
            })()}

            {/* Per-Leg Dwell & Direct Local Departure Timing Table */}
            {activeWaveLegTimings.rows.length > 0 && (
              <div
                data-testid="wave-per-leg-timing-table"
                className="mt-3 space-y-2 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="font-semibold text-[var(--text-primary)]">
                      {t('common:routes.perLegTimingTitle')}
                    </span>
                    <span className="ml-2 font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
                      {formatDurationHoursMinutes(activeWaveLegTimings.totalCycleMinutes)}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <label className="inline-flex items-center gap-1 text-[11px] text-[var(--text-secondary)]">
                      <input
                        type="checkbox"
                        data-testid="wave-cascade-dwell-toggle"
                        checked={activeWave.cascadeDwellChanges}
                        onChange={(e) => {
                          const checked = e.target.checked;
                          updateActiveWave((w) => ({ ...w, cascadeDwellChanges: checked }));
                        }}
                      />
                      <span>{t('common:routes.cascadeDownstreamLabel')}</span>
                    </label>
                    <button
                      type="button"
                      data-testid="wave-reset-dwells-btn"
                      onClick={() => {
                        setLegDepInputDrafts({});
                        updateActiveWave((w) =>
                          resetWaveDwellsToMinTurnaround(w, minTurnaround),
                        );
                      }}
                      className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
                    >
                      {t('common:routes.resetDwellsMinAction', { min: minTurnaround })}
                    </button>
                  </div>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-left text-[11px]">
                    <thead className="border-b border-[var(--border-subtle)] text-[var(--text-secondary)]">
                      <tr>
                        <th className="py-1 pr-2">{t('common:routes.colLegOrder')}</th>
                        <th className="py-1 pr-2">{t('common:routes.colBlockMin')}</th>
                        <th className="py-1 pr-2">{t('common:routes.colLocalDep')}</th>
                        <th className="py-1 pr-2">{t('common:routes.colLocalArr')}</th>
                        <th className="py-1">{t('common:routes.colPostArrDwell')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-subtle)]/60">
                      {activeWaveLegTimings.rows.map((row) => {
                        const depDraftKey = `${activeWave.waveId}:${String(row.legIndex)}`;
                        const formattedDep = formatClockHhMm(row.depLocalHour, row.depLocalMinute);
                        const depVal = legDepInputDrafts[depDraftKey] ?? formattedDep;
                        const depDeltaStr =
                          row.depDayDelta > 0
                            ? ` (+${String(row.depDayDelta)}d)`
                            : row.depDayDelta < 0
                              ? ` (${String(row.depDayDelta)}d)`
                              : '';
                        const arrDeltaStr =
                          row.arrDayDelta > 0
                            ? ` (+${String(row.arrDayDelta)}d)`
                            : row.arrDayDelta < 0
                              ? ` (${String(row.arrDayDelta)}d)`
                              : '';

                        return (
                          <tr key={row.legId}>
                            <td className="py-1.5 pr-2 font-mono font-semibold text-[var(--text-primary)]">
                              {row.originIata}→{row.destinationIata}
                            </td>
                            <td className="py-1.5 pr-2 font-mono text-[var(--text-secondary)] tabular-nums">
                              {row.blockMinutes}m
                            </td>
                            <td className="py-1.5 pr-2">
                              <div className="flex items-center gap-1">
                                <input
                                  type="text"
                                  data-testid={`wave-leg-dep-${String(row.legIndex)}`}
                                  aria-label={`Leg ${String(row.legIndex + 1)} local departure`}
                                  value={depVal}
                                  onChange={(e) => {
                                    const raw = e.target.value;
                                    setLegDepInputDrafts((prev) => ({
                                      ...prev,
                                      [depDraftKey]: raw,
                                    }));
                                    const parsed = parseClockHhMm(raw);
                                    if (parsed) {
                                      updateActiveWave((w) =>
                                        applyWaveLegLocalDepartureEdit({
                                          wave: w,
                                          legIndex: row.legIndex,
                                          newLocalHour: parsed.hour,
                                          newLocalMinute: parsed.minute,
                                          timingRows: activeWaveLegTimings.rows,
                                          minTurnaroundMinutes: minTurnaround,
                                        }),
                                      );
                                    }
                                  }}
                                  onBlur={() => {
                                    setLegDepInputDrafts((prev) => {
                                      if (!(depDraftKey in prev)) return prev;
                                      return Object.fromEntries(
                                        Object.entries(prev).filter(([k]) => k !== depDraftKey),
                                      );
                                    });
                                  }}
                                  className="w-16 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-primary)] tabular-nums"
                                />
                                {depDeltaStr && (
                                  <span className="font-mono text-[10px] text-[var(--accent)]">
                                    {depDeltaStr}
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="py-1.5 pr-2 font-mono text-[var(--text-primary)] tabular-nums">
                              {formatClockHhMm(row.arrLocalHour, row.arrLocalMinute)}
                              {arrDeltaStr && (
                                <span className="ml-0.5 text-[10px] text-[var(--accent)]">
                                  {arrDeltaStr}
                                </span>
                              )}
                            </td>
                            <td className="py-1.5">
                              <div className="flex items-center gap-1">
                                <input
                                  type="number"
                                  min={minTurnaround}
                                  max={4320}
                                  data-testid={
                                    row.legIndex === 0
                                      ? 'route-dwell'
                                      : `wave-leg-dwell-${String(row.legIndex)}`
                                  }
                                  aria-label={`Stop ${String(row.legIndex + 1)} dwell minutes`}
                                  value={row.dwellMinutes}
                                  onChange={(e) => {
                                    const nextVal = Number(e.target.value);
                                    setLegDepInputDrafts({});
                                    updateActiveWave((w) =>
                                      applyWaveLegDwellEdit(
                                        w,
                                        row.legIndex,
                                        Number.isFinite(nextVal) ? nextVal : minTurnaround,
                                        minTurnaround,
                                      ),
                                    );
                                  }}
                                  className={`w-16 rounded border bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-primary)] tabular-nums ${
                                    row.exceedsThroughDwellMax
                                      ? 'border-[var(--status-warning)]'
                                      : 'border-[var(--border-subtle)]'
                                  }`}
                                />
                                <span className="text-[10px] text-[var(--text-secondary)]">
                                  {row.isFinalLeg
                                    ? t('common:routes.baseTurnTag')
                                    : `≥${String(minTurnaround)}m`}
                                </span>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {anyIntermediateDwellTooLong && (
              <p
                data-testid="dwell-through-warning"
                className="mt-2 rounded-[4px] border border-[var(--status-warning)]/55 bg-[var(--status-warning)]/12 px-3 py-1.5 text-xs text-[#EDD49F]"
              >
                ▲ {t('common:routes.dwellThroughWarning')}
              </p>
            )}

            {derivedSampleTimes && (
              <p className="mt-2.5 text-xs text-[var(--accent)] tabular-nums" data-testid="derived-times-summary">
                {t('common:routes.derivedTimesSummary', derivedSampleTimes)}
              </p>
            )}
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <span data-testid="timetable-requested-week">
                <StatusBadge
                  tone={resolvedEffectiveMinute < defaultSafeEffective ? 'warning' : 'info'}
                  label={t('common:routes.timetableRequestedWeek', {
                    week: formatWeekNumber(resolvedEffectiveMinute),
                    minute: resolvedEffectiveMinute,
                  })}
                />
              </span>
              <span data-testid="timetable-earliest-safe-week">
                <StatusBadge
                  tone="success"
                  label={t('common:routes.timetableEarliestSafeWeek', {
                    week: formatWeekNumber(defaultSafeEffective),
                    minute: defaultSafeEffective,
                  })}
                />
              </span>
            </div>
            <p className="mt-1 text-[11px] text-[var(--text-secondary)]">
              {t('common:routes.effectiveDefaultHint', {
                minute: defaultSafeEffective,
                unfrozen: earliestUnfrozen,
              })}{' '}
              · {t('common:time.fixedStandardTimeBadge')}
            </p>
            {ganttLayout.freezeHorizon && (
              <p
                data-testid="timetable-transition-scope-note"
                className="mt-1 text-[11px] text-[#EDD49F]"
              >
                {t('common:routes.timetableTransitionScopeNote', {
                  earliestSafe: formatDayClockInDisplayZone(defaultSafeEffective),
                  zone: timetableActiveZoneLabel,
                })}
              </p>
            )}
          </PanelCard>

          {/* Live Payload-Range Envelope, Airfield Constraints & Passenger Boarding Cap */}
          {effectiveAircraftType &&
            hasRealAircraftPhysics(effectiveAircraftType) &&
            resolvedServices.length > 0 && (
              <PanelCard
                title={t('common:routes.envelopeSectionTitle')}
                testId="route-physics-panel"
                actions={
                  effectiveAircraftType.highPlateauCertified ? (
                    <StatusBadge tone="info" label={t('common:routes.highPlateauCertifiedInfo')} />
                  ) : (
                    <StatusBadge
                      tone="neutral"
                      label={t('common:routes.highPlateauNotCertifiedInfo')}
                    />
                  )
                }
              >
                <p className="mb-3 text-[11px] text-[var(--text-secondary)]">
                  {t('common:routes.envelopeSectionHint')}
                </p>

                <div className="space-y-3">
                  {resolvedServices.map((svc) => {
                    const telemetry = svc.dispatchTelemetry;
                    const origAp = airportById.get(svc.originId);
                    const destAp = airportById.get(svc.destinationId);
                    if (!telemetry || !origAp || !destAp) return null;

                    const origPlateau = resolveAirportPlateauCategory(origAp);
                    const destPlateau = resolveAirportPlateauCategory(destAp);
                    const fullLoadTelemetry = evaluateLegDispatchTelemetry({
                      aircraftType: effectiveAircraftType,
                      cabinConfig: activeAircraftCabinConfig,
                      maxBoardedPassengers: null,
                      origin: origAp,
                      destination: destAp,
                      distanceMeters: svc.distanceMeters,
                    });
                    const capEnabled = svc.maxBoardedPassengers !== null;
                    const showAutoCapBtn = !fullLoadTelemetry.feasible || !telemetry.feasible;
                    const impossibleReason = autoCapImpossibleByPair[svc.pairKey];

                    return (
                      <div
                        key={svc.pairKey}
                        data-testid={`leg-envelope-card-${svc.originIata}-${svc.destinationIata}`}
                        className="space-y-2.5 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)]/80 p-3 text-xs"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="font-mono font-semibold text-[var(--text-primary)]">
                            {svc.originIata} → {svc.destinationIata}
                          </div>
                          <StatusBadge
                            tone={telemetry.feasible ? 'success' : 'danger'}
                            label={
                              telemetry.feasible
                                ? t('common:routes.envelopeFeasibleBadge')
                                : t(`common:routes.bottlenecks.${telemetry.bottleneck ?? 'range_exceeded'}`)
                            }
                          />
                        </div>

                        <div className="flex flex-wrap gap-1.5 text-[11px] text-[var(--text-secondary)]">
                          <span className="inline-flex items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5">
                            <span className="font-mono font-semibold text-[var(--accent)]">{origAp.iataCode}</span>
                            <span className="tabular-nums">
                              {t('common:routes.airfieldElevRwyBrief', {
                                elevation: formatIntegerCount(origAp.elevationMeters, locale),
                                runway: formatIntegerCount(origAp.longestRunwayMeters, locale),
                              })}
                            </span>
                            <StatusBadge
                              tone={
                                origPlateau === 'high_plateau'
                                  ? 'danger'
                                  : origPlateau === 'plateau'
                                    ? 'warning'
                                    : 'neutral'
                              }
                              label={t(`common:airports.plateau.${origPlateau}`)}
                            />
                          </span>
                          <span className="inline-flex items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5">
                            <span className="font-mono font-semibold text-[var(--accent)]">{destAp.iataCode}</span>
                            <span className="tabular-nums">
                              {t('common:routes.airfieldElevRwyBrief', {
                                elevation: formatIntegerCount(destAp.elevationMeters, locale),
                                runway: formatIntegerCount(destAp.longestRunwayMeters, locale),
                              })}
                            </span>
                            <StatusBadge
                              tone={
                                destPlateau === 'high_plateau'
                                  ? 'danger'
                                  : destPlateau === 'plateau'
                                    ? 'warning'
                                    : 'neutral'
                              }
                              label={t(`common:airports.plateau.${destPlateau}`)}
                            />
                          </span>
                        </div>

                        <div className="space-y-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 p-2.5">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <label className="inline-flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                              <input
                                type="checkbox"
                                data-testid={`leg-cap-toggle-${svc.originIata}-${svc.destinationIata}`}
                                checked={capEnabled}
                                onChange={(e) => {
                                  handleServiceOverride(svc.pairKey, {
                                    maxBoardedPassengers: e.target.checked
                                      ? telemetry.configuredSeats
                                      : null,
                                  });
                                }}
                              />
                              <span>
                                {capEnabled
                                  ? t('common:routes.boardingCapActiveLabel', {
                                      cap: formatIntegerCount(telemetry.effectivePassengerCap, locale),
                                      seats: formatIntegerCount(telemetry.configuredSeats, locale),
                                    })
                                  : t('common:routes.boardingCapUncappedLabel', {
                                      seats: formatIntegerCount(telemetry.configuredSeats, locale),
                                    })}
                              </span>
                            </label>

                            {showAutoCapBtn && (
                              <button
                                type="button"
                                data-testid={`leg-autocap-btn-${svc.originIata}-${svc.destinationIata}`}
                                onClick={() => {
                                  handleAutoCapLeg(svc);
                                }}
                                className="rounded-[4px] border border-[var(--status-warning)]/60 bg-[var(--status-warning)]/14 px-2.5 py-1 text-[11px] font-semibold text-[#EDD49F] hover:bg-[var(--status-warning)]/22"
                              >
                                {t('common:routes.autoCapToFitAction')}
                              </button>
                            )}
                          </div>

                          {capEnabled && (
                            <div className="flex items-center gap-2">
                              <input
                                type="range"
                                min={1}
                                max={telemetry.configuredSeats}
                                aria-label={t('common:routes.boardingCapSliderAria', {
                                  origin: svc.originIata,
                                  dest: svc.destinationIata,
                                })}
                                data-testid={`leg-cap-slider-${svc.originIata}-${svc.destinationIata}`}
                                value={telemetry.effectivePassengerCap}
                                onChange={(e) => {
                                  handleServiceOverride(svc.pairKey, {
                                    maxBoardedPassengers: Math.max(
                                      1,
                                      Math.min(telemetry.configuredSeats, Number(e.target.value) || 1),
                                    ),
                                  });
                                }}
                                className="flex-1 accent-[var(--accent)]"
                              />
                              <input
                                type="number"
                                min={1}
                                max={telemetry.configuredSeats}
                                aria-label={t('common:routes.boardingCapInputAria', {
                                  origin: svc.originIata,
                                  dest: svc.destinationIata,
                                })}
                                data-testid={`leg-cap-input-${svc.originIata}-${svc.destinationIata}`}
                                value={telemetry.effectivePassengerCap}
                                onChange={(e) => {
                                  const parsed = Math.trunc(Number(e.target.value) || 1);
                                  handleServiceOverride(svc.pairKey, {
                                    maxBoardedPassengers: Math.max(
                                      1,
                                      Math.min(telemetry.configuredSeats, parsed),
                                    ),
                                  });
                                }}
                                className="w-20 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1 text-center font-mono text-xs text-[var(--text-primary)] tabular-nums"
                              />
                            </div>
                          )}

                          {impossibleReason && (
                            <p
                              data-testid={`leg-autocap-impossible-${svc.originIata}-${svc.destinationIata}`}
                              className="rounded-[4px] border border-[var(--status-negative)]/60 bg-[var(--status-negative)]/12 px-2 py-1 text-[11px] text-[#F4B6B6]"
                            >
                              ✕{' '}
                              {t('common:routes.autoCapImpossible', {
                                reason: t(`common:routes.bottlenecks.${impossibleReason}`),
                              })}
                            </p>
                          )}
                        </div>

                        <div className="grid grid-cols-2 gap-2 text-[11px]">
                          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 p-2">
                            <div className="text-[var(--text-secondary)]">{t('common:routes.telemetryDistance')}</div>
                            <div
                              className={`mt-0.5 font-mono font-semibold tabular-nums ${
                                telemetry.envelope.allowed &&
                                telemetry.distanceMeters <= telemetry.maxAllowedDistanceMeters
                                  ? 'text-[var(--status-positive)]'
                                  : 'text-[var(--status-negative)]'
                              }`}
                            >
                              {formatDistanceKm(telemetry.distanceMeters, locale)} /{' '}
                              {formatDistanceKm(telemetry.maxAllowedDistanceMeters, locale)}
                            </div>
                          </div>

                          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 p-2">
                            <div className="text-[var(--text-secondary)]">{t('common:routes.telemetryTowMtow')}</div>
                            <div className="mt-0.5 font-mono font-semibold text-[var(--text-primary)] tabular-nums">
                              {telemetry.plannedTowKg !== null
                                ? `${formatIntegerCount(telemetry.plannedTowKg, locale)} kg`
                                : '—'}{' '}
                              /{' '}
                              {telemetry.effectiveMtowKg !== null
                                ? `${formatIntegerCount(telemetry.effectiveMtowKg, locale)} kg`
                                : '—'}
                            </div>
                            {telemetry.mtowGoverningLimit && (
                              <div className="mt-0.5 text-[10px] text-[var(--accent)]">
                                {t(`common:routes.mtowLimit.${telemetry.mtowGoverningLimit}`)}
                              </div>
                            )}
                          </div>

                          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 p-2">
                            <div className="text-[var(--text-secondary)]">{t('common:routes.telemetryRunwayTo')}</div>
                            <div
                              className={`mt-0.5 font-mono font-semibold tabular-nums ${
                                telemetry.requiredRunway &&
                                telemetry.requiredRunway.requiredTakeoffRunwayMeters <=
                                  origAp.longestRunwayMeters
                                  ? 'text-[var(--status-positive)]'
                                  : 'text-[var(--status-negative)]'
                              }`}
                            >
                              {telemetry.requiredRunway
                                ? `${formatIntegerCount(telemetry.requiredRunway.requiredTakeoffRunwayMeters, locale)} m`
                                : '—'}{' '}
                              / {formatIntegerCount(origAp.longestRunwayMeters, locale)} m
                            </div>
                          </div>

                          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 p-2">
                            <div className="text-[var(--text-secondary)]">{t('common:routes.telemetryRunwayLdg')}</div>
                            <div
                              className={`mt-0.5 font-mono font-semibold tabular-nums ${
                                telemetry.requiredRunway &&
                                telemetry.requiredRunway.requiredLandingRunwayMeters <=
                                  destAp.longestRunwayMeters
                                  ? 'text-[var(--status-positive)]'
                                  : 'text-[var(--status-negative)]'
                              }`}
                            >
                              {telemetry.requiredRunway
                                ? `${formatIntegerCount(telemetry.requiredRunway.requiredLandingRunwayMeters, locale)} m`
                                : '—'}{' '}
                              / {formatIntegerCount(destAp.longestRunwayMeters, locale)} m
                            </div>
                          </div>

                          <div className="col-span-2 flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 px-2.5 py-1.5">
                            <span className="text-[var(--text-secondary)]">
                              {t('common:routes.telemetryTripFuel')}
                            </span>
                            <span
                              data-testid={`leg-trip-fuel-${svc.originIata}-${svc.destinationIata}`}
                              className="font-mono font-semibold text-[#EDD49F] tabular-nums"
                            >
                              {telemetry.fuelBurn
                                ? t('common:routes.telemetryTripFuelValue', {
                                    tripKg: formatIntegerCount(telemetry.fuelBurn.tripFuelBurnKg, locale),
                                    reserveKg: formatIntegerCount(telemetry.fuelBurn.reserveFuelKg, locale),
                                  })
                                : '—'}
                            </span>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </PanelCard>
            )}
        </div>
      </div>

      {aircraftPickerOpen && (
        <GameDialog
          open
          suspendedForMapPick={suspendedForMapPick}
          titleId="route-aircraft-picker-title"
          testId="route-aircraft-picker-modal"
          maxWidthClass="max-w-6xl"
          onClose={() => {
            setAircraftPickerOpen(false);
          }}
        >
          <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-5 py-3">
            <h2
              id="route-aircraft-picker-title"
              className="text-base font-semibold text-[var(--text-primary)]"
            >
              {t('common:routes.selectAircraftModalTitle')}
            </h2>
            <button
              type="button"
              data-testid="route-aircraft-picker-close"
              onClick={() => {
                setAircraftPickerOpen(false);
              }}
              className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-3 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
            >
              {t('common:saves.closeAction')}
            </button>
          </div>
          <div className="overflow-y-auto p-4">
            <AircraftMarketPicker
              aircraftTypes={aircraftTypes}
              locale={locale}
              actionMode="select"
              selectedTypeId={effectiveAircraftType?.id ?? null}
              onAction={handleSelectCatalogAircraft}
              maxHeightClassName="max-h-[65vh]"
            />
          </div>
        </GameDialog>
      )}

      {cabinModalMode === 'planned' &&
        selectedPlannedAircraft &&
        effectiveAircraftType &&
        hasRealAircraftPhysics(effectiveAircraftType) && (
          <CabinConfiguratorModal
            plannedAircraft={selectedPlannedAircraft}
            aircraftType={effectiveAircraftType}
            availableCashCents={
              planProjectionQuery.data?.projectedRemainingCashCents ?? world.player.cashCents
            }
            nextBoundaryMinute={
              planProjectionQuery.data?.nextBoundaryMinute ??
              fleetQuery.data?.nextBoundaryMinute ??
              world.simMinute
            }
            locale={locale}
            isSubmitting={amendMutation.isPending}
            serverError={cabinServerError}
            suspendedForMapPick={suspendedForMapPick}
            onClose={() => {
              setCabinModalMode(null);
              setCabinServerError(null);
            }}
            onSubmit={handleAmendPlannedCabinInSchedule}
          />
        )}

      {cabinModalMode === 'buy_draft' &&
        draft.assignmentMode === 'buy_and_schedule' &&
        effectiveAircraftType &&
        hasRealAircraftPhysics(effectiveAircraftType) && (
          <CabinConfiguratorModal
            draftPurchaseLabel={draft.buyBatchRef.trim() || 'new-ac-1'}
            initialCabinConfig={draft.buyCabinConfig}
            aircraftType={effectiveAircraftType}
            availableCashCents={
              planProjectionQuery.data?.projectedRemainingCashCents ?? world.player.cashCents
            }
            nextBoundaryMinute={
              planProjectionQuery.data?.nextBoundaryMinute ??
              fleetQuery.data?.nextBoundaryMinute ??
              world.simMinute
            }
            locale={locale}
            isSubmitting={false}
            suspendedForMapPick={suspendedForMapPick}
            onClose={() => {
              setCabinModalMode(null);
            }}
            onSubmit={(nextConfig) => {
              patchDraft({ buyCabinConfig: nextConfig });
              setCabinModalMode(null);
              return Promise.resolve();
            }}
          />
        )}
    </div>
  );
}
