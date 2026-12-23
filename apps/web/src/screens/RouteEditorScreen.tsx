import {
  MINUTES_PER_WEEK,
  asBatchId,
  asCommandId,
  asRevisionId,
  asServiceId,
  asThroughServiceId,
  compareCodepoint,
  floorMod,
  requiresWeeklyBaseMaintenanceWindow,
  resolveWorldClockMode,
  type AircraftTypeFixture,
  type CommandBatch,
  type CommandEnvelope,
  type FlightLineView,
  type ForecastResponse,
  type PublicAirportView,
  type RotationTemplate,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ApiClientError,
  getTrackedPlanQueueRevision,
  invalidateWorldQueries,
  useAirportsQuery,
  useAmendCommandBatchMutation,
  useFleetQuery,
  useForecastBatchMutation,
  useHasInFlightWorldCommandMutation,
  usePlanProjectionQuery,
  useRoutesQuery,
  useSubmitCommandBatchMutation,
  useTrackedPlanQueueRevision,
} from '../api/index.js';
import { MainGanttWithGhost, type PrimaryGanttBar } from '../components/MainGanttWithGhost.js';
import { PanelCard, StatusBadge } from '../components/UiPrimitives.js';
import {
  formatBpsPercent,
  formatClockTimeOfDay,
  formatDecimalCentsString,
  translateApiError,
} from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import { useAppStore } from '../state/useAppStore.js';
import { useRealtimeStore } from '../state/useRealtimeStore.js';
import {
  buildCancelPendingTransitionBatch,
  buildRecallAircraftToBaseBatch,
  describePendingTailTransition,
  describePostLandingStagingNotice,
  describeTailOperationalState,
  isMandatoryOutstationFerryTransition,
  resolveLiveExpectedVersion,
  type TailLiveStateLike,
} from './realtimeTailHelpers.js';
import {
  buildEffectiveTailSnapshots,
  buildFlightLineCycleRotationId,
  buildFlightLineDayRotations,
  buildFlightLineGhostOverlayOnTail,
  computeFlightLineCycleUtcDeparture,
  computeFlightLineTimings,
  computeGreedyAssignAllFitDays,
  deriveApexSafeThroughCandidates,
  evaluateTailForFlightLine,
  formatDurationMinutes,
  formatTailConflictOneLine,
  formatUtcOffsetLabel,
  parseFlightLineRotationId,
  resolveFlightLineCycleAssignments,
  rotationBelongsToFlightLine,
  synthesizeLegacyFlightLines,
  type EffectiveTailSnapshot,
} from './flightLineHelpers.js';
import {
  compilePlanScheduleAmendment,
  extractPendingBaseByAircraftId,
  extractPendingRotationsByAircraftId,
  findPendingSchedulePlanForCommittedTail,
  getCanonicalCommandRank,
  hasMatchingThroughLegChainInRotations,
  resolveEffectiveOwnFlightLinesFromPlans,
  resolveEffectiveOwnServicesFromPlans,
} from './pendingPlanCompiler.js';
import {
  MAX_THROUGH_DWELL_MINUTES,
  MIN_MAINTENANCE_WINDOW_MINUTES,
  computeAircraftScheduledUtilization,
  computeGanttLayout,
  estimateBlockMinutes,
  estimateDistanceMeters,
} from './scheduleHelpers.js';

export interface RouteEditorScreenProps {
  readonly world: WorldSummaryResponse;
  readonly locale: SupportedLocale;
  readonly onOpenQueuedPlans?: () => void;
}

let tailScheduleBatchSeq = 1;
function nextTailScheduleBatchNonce(): string {
  const n = tailScheduleBatchSeq;
  tailScheduleBatchSeq += 1;
  return `${String(n)}-${Date.now().toString(36).slice(-4)}`;
}

const WEEKDAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;

function areRotationsEqual(
  a: readonly RotationTemplate[],
  b: readonly RotationTemplate[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const ra = a[i];
    const rb = b[i];
    if (
      !ra ||
      !rb ||
      ra.rotationId !== rb.rotationId ||
      ra.departureMinuteOfWeek !== rb.departureMinuteOfWeek ||
      ra.legs.length !== rb.legs.length
    ) {
      return false;
    }
    for (let j = 0; j < ra.legs.length; j += 1) {
      const la = ra.legs[j];
      const lb = rb.legs[j];
      if (
        !la ||
        !lb ||
        la.legId !== lb.legId ||
        la.serviceId !== lb.serviceId ||
        la.dwellAfterArrivalMinutes !== lb.dwellAfterArrivalMinutes
      ) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Purely Airplane-Centric Tail Schedule & Assignment Workspace (`Schedule` tab — `ADR 0013` / `P1-1.6`).
 * Select any owned or `plannedFleet` aircraft to inspect its full 7-day (`10,080m`) Gantt,
 * cross-boundary airborne & freeze horizon locks, `>= 420m` base maintenance gap, utilization %,
 * assigned Flight Lines, and compatible unassigned Flight Line cycles with live Ghost Overlay.
 */
export function RouteEditorScreen({
  world,
  locale,
  onOpenQueuedPlans,
}: RouteEditorScreenProps) {
  const { t } = useTranslation(['common', 'errors']);
  const { t: tCommon } = useTranslation('common');
  const selectedScheduleTailKey = useAppStore((s) => s.selectedScheduleTailKey);
  const setSelectedScheduleTailKey = useAppStore((s) => s.setSelectedScheduleTailKey);
  const timetableTimezoneMode = useAppStore((s) => s.timetableTimezoneMode);
  const setTimetableTimezoneMode = useAppStore((s) => s.setTimetableTimezoneMode);
  const timeFormat = useAppStore((s) => s.timeFormat);
  const setTimeFormat = useAppStore((s) => s.setTimeFormat);
  const openFlightLineEditor = useAppStore((s) => s.openFlightLineEditor);
  const setActiveScreen = useAppStore((s) => s.setActiveScreen);
  const markRouteEditorSubmitted = useAppStore((s) => s.markRouteEditorSubmitted);
  const setLastError = useAppStore((s) => s.setLastError);
  const worldClockMode = resolveWorldClockMode(world.settings);
  const isRealtime = worldClockMode === 'realtime';
  const requireBaseMaintenance = requiresWeeklyBaseMaintenanceWindow(worldClockMode);

  const liveTailStateById = useRealtimeStore((s) =>
    isRealtime && s.worldId === world.worldId ? s.tailStateById : null,
  );
  const liveOwnInFlightByTailId = useRealtimeStore((s) =>
    isRealtime && s.worldId === world.worldId ? s.ownInFlightByTailId : null,
  );
  const ganttBucketMinute = useRealtimeStore((s) =>
    isRealtime && s.worldId === world.worldId
      ? Math.floor(s.anchorSimMinute / 5) * 5
      : world.simMinute,
  );

  const queryClient = useQueryClient();
  const airportsQuery = useAirportsQuery(world.worldId, world.stateVersion);
  const fleetQuery = useFleetQuery(world.worldId, world.stateVersion);
  const routesQuery = useRoutesQuery(world.worldId, world.stateVersion, 'own');
  const planProjectionQuery = usePlanProjectionQuery(
    isRealtime ? null : world.worldId,
    world.stateVersion,
    world.planQueueRevision ?? 0,
  );

  const submitBatch = useSubmitCommandBatchMutation(world.worldId);
  const amendBatch = useAmendCommandBatchMutation(world.worldId);
  const forecastMutation = useForecastBatchMutation(world.worldId);
  const hasInFlightCommandMutation = useHasInFlightWorldCommandMutation(world.worldId);
  const forecastTimerRef = useRef<number | null>(null);
  const forecastAbortRef = useRef<AbortController | null>(null);

  const abortLiveForecast = useCallback(() => {
    if (forecastTimerRef.current !== null) {
      window.clearTimeout(forecastTimerRef.current);
      forecastTimerRef.current = null;
    }
    if (forecastAbortRef.current !== null) {
      forecastAbortRef.current.abort();
      forecastAbortRef.current = null;
    }
  }, []);

  const fallbackQueueRevision = Math.max(
    planProjectionQuery.data?.planQueueRevision ?? 0,
    world.planQueueRevision ?? 0,
  );
  const effectiveQueueRevision = useTrackedPlanQueueRevision(
    world.worldId,
    world.stateVersion,
    fallbackQueueRevision,
  );

  const [draftRotationsByTailKey, setDraftRotationsByTailKey] = useState<
    Record<string, readonly RotationTemplate[]>
  >({});
  const [hoveredFlightLineId, setHoveredFlightLineId] = useState<string | null>(null);
  const [selectedGhostFlightLineId, setSelectedGhostFlightLineId] = useState<string | null>(null);
  const [forecastData, setForecastData] = useState<ForecastResponse | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const airportById = useMemo(() => {
    const map = new Map<string, PublicAirportView>();
    for (const ap of airportsQuery.data?.airports ?? []) map.set(ap.id, ap);
    return map;
  }, [airportsQuery.data?.airports]);

  const iataByAirportId = useMemo(() => {
    const map = new Map<string, string>();
    for (const ap of airportsQuery.data?.airports ?? []) map.set(ap.id, ap.iataCode);
    return map;
  }, [airportsQuery.data?.airports]);

  const aircraftTypeById = useMemo(() => {
    const map = new Map<string, AircraftTypeFixture>();
    for (const at of fleetQuery.data?.aircraftTypes ?? []) map.set(at.id, at);
    return map;
  }, [fleetQuery.data?.aircraftTypes]);

  const pendingPlans = useMemo(
    () => planProjectionQuery.data?.pendingPlans ?? [],
    [planProjectionQuery.data?.pendingPlans],
  );
  const plannedFleet = useMemo(
    () => planProjectionQuery.data?.plannedFleet ?? [],
    [planProjectionQuery.data?.plannedFleet],
  );
  const nextBoundaryMinute = isRealtime
    ? world.simMinute
    : (planProjectionQuery.data?.nextBoundaryMinute ??
      fleetQuery.data?.nextBoundaryMinute ??
      Math.ceil(world.simMinute / MINUTES_PER_WEEK) * MINUTES_PER_WEEK);

  const effectiveServicesBundle = useMemo(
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

  const serviceById = useMemo(() => {
    const map = new Map<string, (typeof effectiveServicesBundle.services)[number]>();
    for (const svc of effectiveServicesBundle.services) map.set(svc.id, svc);
    return map;
  }, [effectiveServicesBundle]);

  const baseTails = useMemo(
    () =>
      buildEffectiveTailSnapshots({
        fleet: fleetQuery.data?.fleet ?? [],
        plannedFleet,
        aircraftTypesById: aircraftTypeById,
        pendingRotationsByAircraftId: extractPendingRotationsByAircraftId(pendingPlans),
        pendingBaseByAircraftId: extractPendingBaseByAircraftId(pendingPlans),
        ...(liveTailStateById ? { liveTailStateById } : {}),
        ...(liveOwnInFlightByTailId ? { liveOwnInFlightByTailId } : {}),
      }),
    [
      aircraftTypeById,
      fleetQuery.data?.fleet,
      liveOwnInFlightByTailId,
      liveTailStateById,
      pendingPlans,
      plannedFleet,
    ],
  );

  // Overlay any local unsaved tail rotation edits onto `baseTails`
  const workingTails = useMemo<readonly EffectiveTailSnapshot[]>(
    () =>
      baseTails.map((tail) => {
        const draftRots = draftRotationsByTailKey[tail.tailKey];
        return draftRots !== undefined ? { ...tail, rotations: draftRots } : tail;
      }),
    [baseTails, draftRotationsByTailKey],
  );

  // Sync dirty flag in app store
  const hasAnyDraftChanges = useMemo(() => {
    for (const tail of baseTails) {
      const draftRots = draftRotationsByTailKey[tail.tailKey];
      if (draftRots !== undefined && !areRotationsEqual(tail.rotations, draftRots)) {
        return true;
      }
    }
    return false;
  }, [baseTails, draftRotationsByTailKey]);

  useEffect(() => {
    useAppStore.setState({ routeEditorDirty: hasAnyDraftChanges });
  }, [hasAnyDraftChanges]);

  // Clear local drafts whenever world version or queue revision changes after commit in weekly mode;
  // in realtime mode, preserve unsaved local drafts across background tick refetches (`handleApplyChanges` clears on save).
  const worldSyncKey = isRealtime
    ? world.worldId
    : `${world.worldId}:${String(world.stateVersion)}:${String(world.planQueueRevision ?? 0)}`;
  const [prevWorldSyncKey, setPrevWorldSyncKey] = useState(worldSyncKey);
  if (prevWorldSyncKey !== worldSyncKey) {
    setPrevWorldSyncKey(worldSyncKey);
    setDraftRotationsByTailKey({});
    setForecastData(null);
    setSubmitError(null);
  }

  // Ensure a valid tail is selected
  const selectedTail: EffectiveTailSnapshot | null = useMemo(() => {
    if (workingTails.length === 0) return null;
    if (selectedScheduleTailKey) {
      const exact = workingTails.find((tail) => tail.tailKey === selectedScheduleTailKey);
      if (exact) return exact;
    }
    return workingTails[0] ?? null;
  }, [selectedScheduleTailKey, workingTails]);

  const selectedFleetAircraft = useMemo(() => {
    if (!selectedTail || selectedTail.kind !== 'committed') return null;
    return (fleetQuery.data?.fleet ?? []).find((ac) => ac.id === selectedTail.aircraftId) ?? null;
  }, [fleetQuery.data?.fleet, selectedTail]);

  const persistedFlightLines = useMemo(() => {
    if (planProjectionQuery.data?.plannedFlightLines) {
      return planProjectionQuery.data.plannedFlightLines;
    }
    return resolveEffectiveOwnFlightLinesFromPlans({
      committedFlightLines: routesQuery.data?.flightLines ?? [],
      pendingPlans,
      airlineId: world.playerAirlineId,
    });
  }, [
    pendingPlans,
    planProjectionQuery.data?.plannedFlightLines,
    routesQuery.data?.flightLines,
    world.playerAirlineId,
  ]);

  const allFlightLines = useMemo(
    () =>
      synthesizeLegacyFlightLines({
        persistedFlightLines,
        tails: workingTails,
        ownServices: effectiveServicesBundle.services,
        airportById,
        airlineId: world.playerAirlineId,
        airlineName: world.player.name,
      }),
    [
      airportById,
      effectiveServicesBundle.services,
      persistedFlightLines,
      workingTails,
      world.player.name,
      world.playerAirlineId,
    ],
  );

  const ownershipByFlId = useMemo(
    () =>
      resolveFlightLineCycleAssignments({
        flightLines: allFlightLines,
        tails: workingTails,
        airportById,
      }),
    [airportById, allFlightLines, workingTails],
  );

  const flightLineLabelByRotationId = useMemo(() => {
    const map = new Map<string, string>();
    const byId = new Map<string, string>();
    for (const fl of allFlightLines) {
      const label = `${fl.flightNumberPrefix} (${fl.id})`;
      byId.set(String(fl.id), label);
      const R = Math.max(1, fl.repeatsPerDay ?? 1);
      for (let d = 0; d < 7; d += 1) {
        map.set(`ROT_${String(fl.id)}_D${String(d + 1)}`, label);
        for (let r = 1; r < R; r += 1) {
          map.set(`ROT_${String(fl.id)}_D${String(d + 1)}_R${String(r + 1)}`, label);
        }
      }
    }
    for (const tail of workingTails) {
      for (const rot of tail.rotations) {
        const rotId = String(rot.rotationId);
        if (map.has(rotId)) continue;
        const parsed = parseFlightLineRotationId(rotId);
        const ownerLabel = parsed ? byId.get(parsed.flightLineId) : undefined;
        if (ownerLabel) {
          map.set(rotId, ownerLabel);
        }
      }
    }
    return map;
  }, [allFlightLines, workingTails]);

  const selectedAircraftType = selectedTail
    ? (aircraftTypeById.get(selectedTail.typeId) ?? null)
    : null;
  const selectedBaseAirport = selectedTail ? (airportById.get(selectedTail.baseId) ?? null) : null;
  const displayOffsetMinutes =
    timetableTimezoneMode === 'base_local' ? (selectedBaseAirport?.utcOffsetMinutes ?? 0) : 0;

  // Build selected tail's primary 7-day Gantt layout
  const tailGanttLayout = useMemo(() => {
    if (!selectedTail) return null;
    const minTurn = selectedAircraftType?.turnaroundMinutes ?? 45;
    const blockMap = new Map<string, number>();
    const destMap = new Map<string, string>();
    const labelMap = new Map<string, string>();
    for (const svc of effectiveServicesBundle.services) {
      const o = airportById.get(svc.originId);
      const d = airportById.get(svc.destinationId);
      if (o && d) {
        blockMap.set(
          svc.id,
          estimateBlockMinutes(
            estimateDistanceMeters(o, d),
            selectedAircraftType?.cruiseKmh ?? 820,
          ),
        );
        destMap.set(svc.id, svc.destinationId);
        labelMap.set(svc.id, `${o.iataCode}→${d.iataCode}`);
      }
    }
    return computeGanttLayout({
      rotations: selectedTail.rotations,
      blockMinutesByServiceId: blockMap,
      labelByServiceId: labelMap,
      fallbackBlockMinutes: 120,
      minTurnaroundMinutes: minTurn,
      maintenanceBaseId: selectedTail.baseId,
      destinationByServiceId: destMap,
      displayOffsetMinutes,
      isPlanned: selectedTail.kind === 'planned',
      frozenOccurrences: selectedTail.frozenOccurrences,
      currentSimMinute: world.simMinute,
      earliestUnfrozenTransitionMinute: selectedTail.earliestUnfrozenTransitionMinute,
      groundOccupancyUntilMinute: selectedTail.groundOccupancyUntilMinute,
      clockMode: worldClockMode,
    });
  }, [
    airportById,
    displayOffsetMinutes,
    effectiveServicesBundle.services,
    selectedAircraftType?.cruiseKmh,
    selectedAircraftType?.turnaroundMinutes,
    selectedTail,
    world.simMinute,
    worldClockMode,
  ]);

  const primaryBars: readonly PrimaryGanttBar[] = useMemo(() => {
    if (!tailGanttLayout) return [];
    const bars: PrimaryGanttBar[] = [];
    for (const seg of tailGanttLayout.bars) {
      if (seg.kind === 'idle' || (!requireBaseMaintenance && seg.kind === 'maintenance')) continue;
      const style: PrimaryGanttBar['style'] = seg.isInFlight
        ? 'in_flight'
        : seg.kind === 'frozen'
          ? 'frozen'
          : seg.kind === 'maintenance'
            ? 'maintenance'
            : seg.kind === 'turnaround'
              ? 'turnaround'
              : seg.source === 'planned'
                ? 'planned'
                : 'assigned';
      bars.push({
        id: seg.id,
        dayIndex: seg.dayIndex,
        startMinOfDay: seg.startMinOfDay,
        endMinOfDay: seg.endMinOfDay,
        label: seg.kind === 'maintenance' ? `${String(MIN_MAINTENANCE_WINDOW_MINUTES)}m Mnt` : seg.label,
        style,
      });
    }
    return bars;
  }, [requireBaseMaintenance, tailGanttLayout]);

  // Flight Lines compatible with the selected aircraft (same Base + same Model)
  const compatibleFlightLines = useMemo(() => {
    if (!selectedTail) return [];
    return allFlightLines.filter(
      (fl) => fl.baseId === selectedTail.baseId && fl.aircraftTypeId === selectedTail.typeId,
    );
  }, [allFlightLines, selectedTail]);

  // Precompute timings & tail feasibility for every compatible Flight Line
  const compatibleFlDetails = useMemo(() => {
    if (!selectedTail) return [];
    return compatibleFlightLines.map((fl) => {
      const timings = computeFlightLineTimings({
        stopAirportIds: fl.stopAirportIds,
        aircraftType: selectedAircraftType,
        airportById,
        timeReference: fl.timeReference,
        departureMinute: fl.departureMinute,
        legDwellMinutes: fl.legDwellMinutes,
        legExtraFlightMinutes: fl.legExtraFlightMinutes,
        legFlightNumbers: fl.legFlightNumbers,
        legServiceIds: fl.legServiceIds,
        existingServices: effectiveServicesBundle.services,
        cabinConfig: selectedTail.cabinConfig,
        repeatsPerDay: fl.repeatsPerDay,
      });
      const ownership = ownershipByFlId.get(fl.id);
      const assignedDaysHere = fl.activeWeekdays.filter(
        (d) => ownership?.ownerByWeekday[d]?.tailKey === selectedTail.tailKey,
      );
      const feasibility = evaluateTailForFlightLine({
        tail: selectedTail,
        flightLine: fl,
        legs: timings.legs,
        totalCycleMinutes: timings.totalCycleMinutes,
        selectedWeekdaysOnThisTail: assignedDaysHere,
        aircraftType: selectedAircraftType,
        airportById,
        serviceById,
        flightLineLabelByRotationId,
        nextBoundaryMinute,
        clockMode: worldClockMode,
      });
      return {
        flightLine: fl,
        timings,
        ownership,
        assignedDaysHere,
        feasibility,
      };
    });
  }, [
    airportById,
    compatibleFlightLines,
    effectiveServicesBundle.services,
    flightLineLabelByRotationId,
    nextBoundaryMinute,
    ownershipByFlId,
    selectedAircraftType,
    selectedTail,
    serviceById,
    worldClockMode,
  ]);

  // Flight Lines currently assigned to `selectedTail` (including any legacy/other-model lines if present)
  const assignedFlightLinesOnTail = useMemo(() => {
    if (!selectedTail) return [];
    return allFlightLines
      .map((fl) => {
        const ownership = ownershipByFlId.get(fl.id);
        const days = fl.activeWeekdays.filter(
          (d) => ownership?.ownerByWeekday[d]?.tailKey === selectedTail.tailKey,
        );
        return { fl, days };
      })
      .filter((entry) => entry.days.length > 0);
  }, [allFlightLines, ownershipByFlId, selectedTail]);

  // Active Ghost Overlay Flight Line (hover overrides clicked selection)
  const activeGhostFlId = hoveredFlightLineId ?? selectedGhostFlightLineId;
  const activeGhostDetail = useMemo(
    () => compatibleFlDetails.find((d) => String(d.flightLine.id) === activeGhostFlId) ?? null,
    [activeGhostFlId, compatibleFlDetails],
  );

  const ghostBars = useMemo(() => {
    if (!activeGhostDetail || !selectedTail) return [];
    const unassignedOrNotHereDays = activeGhostDetail.flightLine.activeWeekdays.filter(
      (d) => !activeGhostDetail.assignedDaysHere.includes(d),
    );
    return buildFlightLineGhostOverlayOnTail({
      flightLine: activeGhostDetail.flightLine,
      legs: activeGhostDetail.timings.legs,
      feasibilityByWeekday: activeGhostDetail.feasibility.byWeekday,
      baseUtcOffsetMinutes: selectedBaseAirport?.utcOffsetMinutes ?? 0,
      displayOffsetMinutes,
      filterWeekdays: unassignedOrNotHereDays,
    });
  }, [activeGhostDetail, displayOffsetMinutes, selectedBaseAirport?.utcOffsetMinutes, selectedTail]);

  // Mutate local draft for `selectedTail`
  const updateSelectedTailRotations = (nextRotations: readonly RotationTemplate[]) => {
    if (!selectedTail) return;
    setSubmitError(null);
    setNotice(null);
    const sorted = [...nextRotations].sort(
      (a, b) =>
        a.departureMinuteOfWeek - b.departureMinuteOfWeek ||
        compareCodepoint(a.rotationId, b.rotationId),
    );
    setDraftRotationsByTailKey((prev) => ({
      ...prev,
      [selectedTail.tailKey]: sorted,
    }));
  };

  const handleToggleDayOnSelectedTail = (fl: FlightLineView, day: number) => {
    if (!selectedTail) return;
    const baseOffset = airportById.get(fl.baseId)?.utcOffsetMinutes ?? 0;
    const expectedRotId = String(buildFlightLineCycleRotationId(fl.id, day));
    const expectedDayPrefix = `${expectedRotId}_R`;
    const depUtc = computeFlightLineCycleUtcDeparture({
      weekdayIndex: day,
      departureMinute: fl.departureMinute,
      timeReference: fl.timeReference,
      baseUtcOffsetMinutes: baseOffset,
    });
    const matchesDay = (rot: RotationTemplate): boolean => {
      const parsed = parseFlightLineRotationId(String(rot.rotationId));
      if (parsed) {
        return parsed.flightLineId === String(fl.id) && parsed.weekdayIndex === day;
      }
      return (
        String(rot.rotationId) === expectedRotId ||
        String(rot.rotationId).startsWith(expectedDayPrefix) ||
        (rotationBelongsToFlightLine({ rotation: rot, flightLine: fl }) &&
          rot.departureMinuteOfWeek === depUtc)
      );
    };

    const existsHere = selectedTail.rotations.some(matchesDay);
    if (existsHere) {
      updateSelectedTailRotations(selectedTail.rotations.filter((rot) => !matchesDay(rot)));
    } else {
      const detail = compatibleFlDetails.find((d) => d.flightLine.id === fl.id);
      const flTimings =
        detail?.timings ??
        computeFlightLineTimings({
          stopAirportIds: fl.stopAirportIds,
          aircraftType: selectedAircraftType,
          airportById,
          timeReference: fl.timeReference,
          departureMinute: fl.departureMinute,
          legDwellMinutes: fl.legDwellMinutes,
          legExtraFlightMinutes: fl.legExtraFlightMinutes,
          legFlightNumbers: fl.legFlightNumbers,
          legServiceIds: fl.legServiceIds,
          existingServices: effectiveServicesBundle.services,
          cabinConfig: selectedTail.cabinConfig,
          repeatsPerDay: fl.repeatsPerDay,
        });
      const added = buildFlightLineDayRotations({
        flightLineId: fl.id,
        weekdayIndex: day,
        aircraftRef: selectedTail.aircraftRef,
        firstDepartureMinuteOfWeek: depUtc,
        singleCycleMinutes: flTimings.firstRunCycleMinutes,
        repeatsPerDay: fl.repeatsPerDay,
        runStartOffsetsMinutes: flTimings.runStartOffsetsMinutes,
        legsPerRun: flTimings.legsPerRun,
        legServiceIds: fl.legServiceIds,
        legDwellMinutes: fl.legDwellMinutes,
        legExtraFlightMinutes: fl.legExtraFlightMinutes,
      });
      updateSelectedTailRotations([...selectedTail.rotations, ...added]);
    }
  };

  const handleUnassignWholeFlightLineFromTail = (fl: FlightLineView) => {
    if (!selectedTail) return;
    updateSelectedTailRotations(
      selectedTail.rotations.filter(
        (rot) => !rotationBelongsToFlightLine({ rotation: rot, flightLine: fl }),
      ),
    );
  };

  const handleAssignAllFitDaysForFl = (detail: (typeof compatibleFlDetails)[number]) => {
    if (!selectedTail) return;
    const fl = detail.flightLine;
    const unassignedDays = fl.activeWeekdays.filter((d) => !detail.ownership?.ownerByWeekday[d]);
    const addedDays = computeGreedyAssignAllFitDays({
      tail: selectedTail,
      flightLine: fl,
      legs: detail.timings.legs,
      totalCycleMinutes: detail.timings.totalCycleMinutes,
      candidateWeekdays: unassignedDays,
      alreadySelectedOnThisTail: detail.assignedDaysHere,
      aircraftType: selectedAircraftType,
      airportById,
      serviceById,
      nextBoundaryMinute,
      clockMode: worldClockMode,
    });
    if (addedDays.length === 0) return;
    const baseOffset = airportById.get(fl.baseId)?.utcOffsetMinutes ?? 0;
    const addedRots = addedDays.flatMap((day) =>
      buildFlightLineDayRotations({
        flightLineId: fl.id,
        weekdayIndex: day,
        aircraftRef: selectedTail.aircraftRef,
        firstDepartureMinuteOfWeek: computeFlightLineCycleUtcDeparture({
          weekdayIndex: day,
          departureMinute: fl.departureMinute,
          timeReference: fl.timeReference,
          baseUtcOffsetMinutes: baseOffset,
        }),
        singleCycleMinutes: detail.timings.firstRunCycleMinutes,
        repeatsPerDay: fl.repeatsPerDay,
        runStartOffsetsMinutes: detail.timings.runStartOffsetsMinutes,
        legsPerRun: detail.timings.legsPerRun,
        legServiceIds: fl.legServiceIds,
        legDwellMinutes: fl.legDwellMinutes,
        legExtraFlightMinutes: fl.legExtraFlightMinutes,
      }),
    );
    updateSelectedTailRotations([...selectedTail.rotations, ...addedRots]);
  };

  // Build atomic submission payload for the selected tail's schedule changes
  const buildSelectedTailPlan = useCallback(
    (batchTag: string, explicitExpectedVersion?: number) => {
      if (!selectedTail) return null;
      const baseTail = baseTails.find((tItem) => tItem.tailKey === selectedTail.tailKey);
      if (!baseTail || areRotationsEqual(baseTail.rotations, selectedTail.rotations)) return null;

      const targetExpectedVersion = explicitExpectedVersion ?? world.stateVersion;
      const effectiveFromMinute =
        !isRealtime && selectedTail.kind === 'committed'
          ? Math.max(
              nextBoundaryMinute,
              selectedTail.earliestUnfrozenTransitionMinute ?? nextBoundaryMinute,
            )
          : nextBoundaryMinute;

    // Collect all resulting rotations across the entire fleet to activate/prune ThroughServices cleanly
    const allResultingRotations: RotationTemplate[] = [];
    const externalRotations: RotationTemplate[] = [];
    for (const tail of workingTails) {
      allResultingRotations.push(...tail.rotations);
      if (
        isRealtime &&
        tail.operationalState !== undefined &&
        tail.operationalState !== 'idle_at_base' &&
        tail.activeCommittedRotations
      ) {
        allResultingRotations.push(...tail.activeCommittedRotations);
      }
      if (tail.tailKey !== selectedTail.tailKey) {
        externalRotations.push(...tail.rotations);
      }
    }

    // Emit UpsertThroughService for any drafted 3+ stop Flight Line now operated by >= 1 tail
    const throughUpsertEnvs: CommandEnvelope[] = [];
    const activeThroughIds = new Set<string>();
    let tSeq = 1;
    for (const fl of allFlightLines) {
      if (fl.stopAirportIds.length < 3) continue;
      const acType = aircraftTypeById.get(fl.aircraftTypeId) ?? null;
      const timings = computeFlightLineTimings({
        stopAirportIds: fl.stopAirportIds,
        aircraftType: acType,
        airportById,
        timeReference: fl.timeReference,
        departureMinute: fl.departureMinute,
        legDwellMinutes: fl.legDwellMinutes,
        legExtraFlightMinutes: fl.legExtraFlightMinutes,
        legFlightNumbers: fl.legFlightNumbers,
        legServiceIds: fl.legServiceIds,
        existingServices: effectiveServicesBundle.services,
        repeatsPerDay: fl.repeatsPerDay,
      });
      const offers = deriveApexSafeThroughCandidates({
        flightLineId: fl.id,
        stopAirportIds: fl.stopAirportIds,
        legs: timings.legs,
        existingThroughServices: effectiveServicesBundle.throughServices,
        savedDraftFares: fl.throughDraftFares,
        airportById,
      });
      for (const offer of offers) {
        if (!offer.enabled || !offer.detourValid || !offer.dwellValid) continue;
        if (
          hasMatchingThroughLegChainInRotations(
            offer.serviceIds,
            allResultingRotations,
            MAX_THROUGH_DWELL_MINUTES,
          )
        ) {
          activeThroughIds.add(String(offer.throughServiceId));
          const alreadyActive = effectiveServicesBundle.throughServices.some(
            (ts) => ts.id === offer.throughServiceId && ts.lifecycle === 'active',
          );
          if (!alreadyActive) {
            throughUpsertEnvs.push({
              id: asCommandId(`cmd-${batchTag}-thru-${String(tSeq)}`),
              worldId: world.worldId,
              airlineId: world.playerAirlineId,
              expectedVersion: targetExpectedVersion,
              command: {
                kind: 'UpsertThroughService',
                throughServiceId: offer.throughServiceId,
                legServiceIds: [...offer.serviceIds],
                fareCents: offer.fareCents,
              },
            });
            tSeq += 1;
          }
        }
      }
    }

    // Cancel any active through-service that no longer has any matching rotation across the fleet
    const cancelThroughEnvs: CommandEnvelope[] = [];
    let ctSeq = 1;
    for (const ts of effectiveServicesBundle.throughServices) {
      if (ts.lifecycle !== 'active') continue;
      if (activeThroughIds.has(String(ts.id))) continue;
      if (
        hasMatchingThroughLegChainInRotations(
          ts.legServiceIds,
          allResultingRotations,
          MAX_THROUGH_DWELL_MINUTES,
        )
      ) {
        continue;
      }
      cancelThroughEnvs.push({
        id: asCommandId(`cmd-${batchTag}-cthru-${String(ctSeq)}`),
        worldId: world.worldId,
        airlineId: world.playerAirlineId,
        expectedVersion: targetExpectedVersion,
        command: {
          kind: 'CancelThroughService',
          throughServiceId: asThroughServiceId(ts.id),
          effectiveFromMinute,
        },
      });
      ctSeq += 1;
    }

    // Check if this tail belongs to an existing pending plan (plannedFleet or pending committed schedule)
    const parentPlan = isRealtime
      ? null
      : selectedTail.kind === 'planned' && selectedTail.plannedAircraft
        ? pendingPlans.find((p) => p.batchId === selectedTail.plannedAircraft?.planId) ?? null
        : selectedTail.aircraftId
          ? (findPendingSchedulePlanForCommittedTail(selectedTail.aircraftId, pendingPlans)?.plan ??
            null)
          : null;

    if (parentPlan) {
      // Embed required UpsertService commands for any service referenced in selectedTail.rotations
      // so early queue_order plans never hit UNKNOWN_SERVICE!
      const referencedSvcIds = new Set<string>();
      for (const rot of selectedTail.rotations) {
        for (const leg of rot.legs) referencedSvcIds.add(String(leg.serviceId));
      }
      const svcEnvs: CommandEnvelope[] = [];
      let sSeq = 1;
      for (const sid of [...referencedSvcIds].sort(compareCodepoint)) {
        const svc = serviceById.get(sid);
        if (!svc) continue;
        svcEnvs.push({
          id: asCommandId(`cmd-${batchTag}-svc-${String(sSeq)}`),
          worldId: world.worldId,
          airlineId: world.playerAirlineId,
          expectedVersion: world.stateVersion,
          command: {
            kind: 'UpsertService',
            serviceId: asServiceId(svc.id),
            originId: svc.originId,
            destinationId: svc.destinationId,
            fareCents: Number(svc.fareCents),
            ...(svc.maxBoardedPassengers !== null && svc.maxBoardedPassengers !== undefined
              ? { maxBoardedPassengers: svc.maxBoardedPassengers }
              : {}),
          },
        });
        sSeq += 1;
      }

      const amended = compilePlanScheduleAmendment({
        parentPlan,
        worldId: world.worldId,
        airlineId: world.playerAirlineId,
        expectedVersion: world.stateVersion,
        commandTag: batchTag,
        replacements: [
          {
            aircraftRef: selectedTail.aircraftRef,
            rotations: selectedTail.rotations,
            effectiveFromMinute,
            revisionTag: `${batchTag}-r1`,
          },
        ],
        serviceEnvelopes: svcEnvs,
        throughServiceEnvelopes: throughUpsertEnvs,
        externalActiveRotations: externalRotations,
      });

      const trailingBatch: CommandBatch | null =
        cancelThroughEnvs.length > 0
          ? {
              id: asBatchId(`batch-${batchTag}-cleanup`),
              commands: cancelThroughEnvs,
            }
          : null;

      return {
        amendPlan: {
          batchId: parentPlan.batchId,
          expectedPlanRevision: parentPlan.planRevision,
          label: parentPlan.label,
          batch: amended,
        },
        trailingBatch,
      };
    }

    // Standalone trailing batch for a committed tail
    const cmds: CommandEnvelope[] = [
      ...throughUpsertEnvs,
      {
        id: asCommandId(`cmd-${batchTag}-sched`),
        worldId: world.worldId,
        airlineId: world.playerAirlineId,
        expectedVersion: targetExpectedVersion,
        command: {
          kind: 'SetAircraftSchedule',
          aircraft: selectedTail.aircraftRef,
          revision: {
            revisionId: asRevisionId(`rev-${batchTag}`),
            effectiveFromMinute,
            rotations: [...selectedTail.rotations],
          },
        },
      },
      ...cancelThroughEnvs,
    ];
    const indexed = cmds.map((env, index) => ({
      env,
      rank: getCanonicalCommandRank(env),
      index,
    }));
    indexed.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.index - b.index));
    return {
      amendPlan: null,
      trailingBatch: {
        id: asBatchId(`batch-${batchTag}`),
        commands: indexed.map((item) => item.env),
      },
    };
  }, [
    aircraftTypeById,
    airportById,
    allFlightLines,
    baseTails,
    effectiveServicesBundle.services,
    effectiveServicesBundle.throughServices,
    isRealtime,
    nextBoundaryMinute,
    pendingPlans,
    selectedTail,
    serviceById,
    workingTails,
    world.playerAirlineId,
    world.stateVersion,
    world.worldId,
  ]);

  const compiledSelectedTailPlan = useMemo(() => {
    if (!selectedTail) return null;
    const tag = `tail-${selectedTail.tailKey.replace(/[^A-Za-z0-9]/g, '').slice(-10)}-v${String(world.stateVersion)}-q${String(effectiveQueueRevision)}`;
    return buildSelectedTailPlan(tag);
  }, [buildSelectedTailPlan, effectiveQueueRevision, selectedTail, world.stateVersion]);

  // Debounced live non-mutating forecast (gated while projection is fetching/stale or mutations are running)
  const forecastKey = useMemo(
    () => (compiledSelectedTailPlan ? JSON.stringify(compiledSelectedTailPlan) : ''),
    [compiledSelectedTailPlan],
  );
  const visibleForecastData = compiledSelectedTailPlan ? forecastData : null;
  const projectionRevision = planProjectionQuery.data?.planQueueRevision;
  const isProjectionSynced =
    isRealtime ||
    (!planProjectionQuery.isPending &&
      !planProjectionQuery.isFetching &&
      (projectionRevision === undefined || projectionRevision >= effectiveQueueRevision));
  const isForecastBlocked =
    isSubmitting ||
    hasInFlightCommandMutation ||
    !isProjectionSynced;

  useEffect(() => {
    abortLiveForecast();
    if (isForecastBlocked || !compiledSelectedTailPlan) {
      return;
    }
    const controller = new AbortController();
    forecastAbortRef.current = controller;
    const timer = window.setTimeout(() => {
      forecastTimerRef.current = null;
      if (controller.signal.aborted) {
        return;
      }
      const expectedQueueRevision = isRealtime
        ? undefined
        : getTrackedPlanQueueRevision(
            queryClient,
            world.worldId,
            world.stateVersion,
            effectiveQueueRevision,
          );
      forecastMutation.mutate(
        {
          ...(compiledSelectedTailPlan.trailingBatch
            ? { batch: compiledSelectedTailPlan.trailingBatch }
            : {}),
          ...(!isRealtime && compiledSelectedTailPlan.amendPlan
            ? {
                amendBatches: [
                  {
                    batchId: compiledSelectedTailPlan.amendPlan.batchId,
                    batch: compiledSelectedTailPlan.amendPlan.batch,
                  },
                ],
              }
            : {}),
          ...(expectedQueueRevision !== undefined ? { expectedQueueRevision } : {}),
          signal: controller.signal,
        },
        {
          onSuccess: (res) => {
            if (!controller.signal.aborted) {
              setForecastData(res);
            }
          },
        },
      );
    }, 250);
    forecastTimerRef.current = timer;
    return () => {
      if (forecastTimerRef.current === timer) {
        window.clearTimeout(timer);
        forecastTimerRef.current = null;
      }
      controller.abort();
      if (forecastAbortRef.current === controller) {
        forecastAbortRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [forecastKey, isForecastBlocked, effectiveQueueRevision]);

  const handleApplyChanges = async () => {
    if (!compiledSelectedTailPlan || !selectedTail) return;
    abortLiveForecast();
    const liveExpectedVersion = isRealtime
      ? resolveLiveExpectedVersion(world.worldId, world.stateVersion)
      : world.stateVersion;
    let currentQueueRevision = getTrackedPlanQueueRevision(
      queryClient,
      world.worldId,
      world.stateVersion,
      effectiveQueueRevision,
    );
    const submitTag = `tail-${selectedTail.tailKey.replace(/[^A-Za-z0-9]/g, '').slice(-10)}-v${String(liveExpectedVersion)}-q${String(currentQueueRevision)}-${nextTailScheduleBatchNonce()}`;
    const submitPlan = buildSelectedTailPlan(submitTag, liveExpectedVersion);
    if (!submitPlan) return;
    setIsSubmitting(true);
    setSubmitError(null);
    let mutatedAny = false;
    let stagedSummaryText: string | null = null;
    try {
      if (!isRealtime && submitPlan.amendPlan) {
        const res = await amendBatch.mutateAsync({
          batchId: submitPlan.amendPlan.batchId,
          payload: {
            expectedWorldVersion: world.stateVersion,
            expectedQueueRevision: currentQueueRevision,
            expectedPlanRevision: submitPlan.amendPlan.expectedPlanRevision,
            ...(submitPlan.amendPlan.label !== null
              ? { label: submitPlan.amendPlan.label }
              : {}),
            batch: submitPlan.amendPlan.batch,
          },
          invalidateOnSuccess: false,
        });
        currentQueueRevision = res.planQueueRevision;
        mutatedAny = true;
      }
      if (submitPlan.trailingBatch) {
        const res = await submitBatch.mutateAsync({
          batch: submitPlan.trailingBatch,
          ...(!isRealtime ? { expectedQueueRevision: currentQueueRevision } : {}),
          label: `${selectedTail.label} Schedule`,
          invalidateOnSuccess: false,
        });
        if (res.planQueueRevision !== undefined) {
          currentQueueRevision = res.planQueueRevision;
        }
        const staged = res.stagedTransitions?.[0];
        if (isRealtime && staged && selectedTail.aircraftId) {
          const desc = describePendingTailTransition(
            tCommon,
            staged.transition,
            {
              aircraftId: selectedTail.aircraftId,
              maintenanceBaseId: selectedTail.baseId,
              currentAirportId: selectedTail.currentAirportId ?? selectedTail.baseId,
              groundOccupancyUntilMinute: selectedTail.groundOccupancyUntilMinute,
              operationalState: selectedTail.operationalState,
              pendingTransition: staged.transition,
              inFlightOccurrence: selectedTail.inFlightOccurrence,
            },
            iataByAirportId,
          );
          stagedSummaryText = t('common:realtime.fleet.transitionStagedNotice', {
            aircraftId: selectedTail.label,
            summary: desc.badgeLabel,
          });
        }
        mutatedAny = true;
      }
      if (mutatedAny) {
        await invalidateWorldQueries(queryClient, world.worldId);
      }
      setDraftRotationsByTailKey({});
      markRouteEditorSubmitted();
      setNotice(
        stagedSummaryText ??
          t('common:flightLine.tailScheduleSavedNotice', { tail: selectedTail.label }),
      );
    } catch (err) {
      if (mutatedAny) {
        await invalidateWorldQueries(queryClient, world.worldId);
      }
      if (err instanceof ApiClientError) {
        const envErr = err.toEnvelopeError();
        setLastError(envErr);
        setSubmitError(translateApiError(t, envErr, locale));
      } else {
        setSubmitError(err instanceof Error ? err.message : t('errors:INTERNAL_ERROR'));
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleRecallSelectedTail = async () => {
    if (!selectedTail?.aircraftId) return;
    setSubmitError(null);
    setNotice(null);
    setIsSubmitting(true);
    try {
      const expectedVersion = resolveLiveExpectedVersion(world.worldId, world.stateVersion);
      const batch = buildRecallAircraftToBaseBatch({
        worldId: world.worldId,
        airlineId: world.playerAirlineId,
        expectedVersion,
        aircraftId: selectedTail.aircraftId,
      });
      await submitBatch.mutateAsync({ batch });
      setDraftRotationsByTailKey({});
      const baseCode = iataByAirportId.get(selectedTail.baseId) ?? selectedTail.baseId;
      setNotice(
        t('common:realtime.fleet.recalledNotice', {
          aircraftId: selectedTail.label,
          base: baseCode,
        }),
      );
    } catch (err) {
      if (err instanceof ApiClientError) {
        const envErr = err.toEnvelopeError();
        setLastError(envErr);
        setSubmitError(translateApiError(t, envErr, locale));
      } else {
        setSubmitError(err instanceof Error ? err.message : t('errors:INTERNAL_ERROR'));
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCancelSelectedTailTransition = async () => {
    if (!selectedTail?.aircraftId) return;
    setSubmitError(null);
    setNotice(null);
    setIsSubmitting(true);
    try {
      const expectedVersion = resolveLiveExpectedVersion(world.worldId, world.stateVersion);
      const batch = buildCancelPendingTransitionBatch({
        worldId: world.worldId,
        airlineId: world.playerAirlineId,
        expectedVersion,
        aircraftId: selectedTail.aircraftId,
      });
      await submitBatch.mutateAsync({ batch });
      setDraftRotationsByTailKey({});
      setNotice(
        t('common:realtime.fleet.transitionCanceledNotice', {
          aircraftId: selectedTail.label,
        }),
      );
    } catch (err) {
      if (err instanceof ApiClientError) {
        const envErr = err.toEnvelopeError();
        setLastError(envErr);
        setSubmitError(translateApiError(t, envErr, locale));
      } else {
        setSubmitError(err instanceof Error ? err.message : t('errors:INTERNAL_ERROR'));
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  if (workingTails.length === 0) {
    return (
      <div data-testid="tail-schedule-workspace" className="mx-auto max-w-5xl py-10">
        <PanelCard>
          <div className="py-8 text-center space-y-3">
            <h2 className="text-base font-bold text-[var(--text-primary)]">
              {t('common:flightLine.noAircraftForScheduleTitle')}
            </h2>
            <p className="text-xs text-[var(--text-secondary)]">
              {t('common:flightLine.noAircraftForScheduleBody')}
            </p>
            <button
              type="button"
              data-testid="schedule-go-aircraft-btn"
              onClick={() => { setActiveScreen('aircraft'); }}
              className="at-accent-btn rounded-lg px-4 py-2 text-xs font-semibold"
            >
              {t('common:flightLine.buyInAircraftButton')}
            </button>
          </div>
        </PanelCard>
      </div>
    );
  }

  return (
    <div data-testid="tail-schedule-workspace" className="mx-auto max-w-7xl space-y-4">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-lg font-bold text-[var(--text-primary)]">
            {t('common:flightLine.tailScheduleTitle')}
          </h2>
          <p className="text-xs text-[var(--text-secondary)]">
            {t(
              requireBaseMaintenance
                ? 'common:flightLine.tailScheduleSubtitle'
                : 'common:flightLine.tailScheduleSubtitleRealtime',
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {pendingPlans.length > 0 && onOpenQueuedPlans && (
            <button
              type="button"
              onClick={onOpenQueuedPlans}
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-semibold text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
            >
              {t('common:queuedPlans.openButton', { count: pendingPlans.length })}
            </button>
          )}
          <button
            type="button"
            data-testid="schedule-create-fl-btn"
            onClick={() => { openFlightLineEditor({
                flightLineId: null,
                initialBaseId: selectedTail?.baseId ?? null,
                initialStep: 1,
              }); }
            }
            className="rounded-lg border border-[var(--accent)]/60 bg-[var(--accent-soft)] px-3 py-1.5 text-xs font-semibold text-[var(--text-primary)] hover:brightness-110"
          >
            + {t('common:flightLine.createFlightLineButton')}
          </button>
        </div>
      </div>

      {/* Tail Selector Strip (Owned + Planned Fleet) */}
      <PanelCard>
        <div className="flex flex-wrap items-center gap-2">
          {workingTails.map((tail) => {
            const acType = aircraftTypeById.get(tail.typeId);
            const baseAp = airportById.get(tail.baseId);
            const isSelected = selectedTail?.tailKey === tail.tailKey;
            const blkMap = new Map<string, number>();
            for (const svc of effectiveServicesBundle.services) {
              const o = airportById.get(svc.originId);
              const d = airportById.get(svc.destinationId);
              if (o && d) {
                blkMap.set(
                  svc.id,
                  estimateBlockMinutes(
                    estimateDistanceMeters(o, d),
                    acType?.cruiseKmh ?? 820,
                  ),
                );
              }
            }
            const util = computeAircraftScheduledUtilization({
              rotations: tail.rotations,
              blockMinutesByServiceId: blkMap,
              fallbackBlockMinutes: 120,
              minTurnaroundMinutes: acType?.turnaroundMinutes ?? 45,
            });
            return (
              <button
                key={tail.tailKey}
                type="button"
                data-testid={`schedule-tail-tab-${tail.tailKey}`}
                onClick={() => {
                  setSelectedScheduleTailKey(tail.tailKey);
                  setHoveredFlightLineId(null);
                  setSelectedGhostFlightLineId(null);
                }}
                className={`rounded-xl border px-3 py-2 text-left text-xs transition ${
                  isSelected
                    ? 'border-[var(--accent)] bg-[var(--accent-soft)] ring-1 ring-[var(--accent)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)] hover:bg-[var(--bg-surface-hover)]'
                }`}
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono font-bold text-[var(--text-primary)]">
                    {tail.label}
                  </span>
                  {isRealtime && tail.kind === 'committed' && tail.aircraftId ? (
                    (() => {
                      const tabOp = describeTailOperationalState(
                        tCommon,
                        {
                          aircraftId: tail.aircraftId,
                          maintenanceBaseId: tail.baseId,
                          currentAirportId: tail.currentAirportId ?? tail.baseId,
                          groundOccupancyUntilMinute: tail.groundOccupancyUntilMinute,
                          operationalState: tail.operationalState,
                          pendingTransition: tail.pendingTransition,
                          inFlightOccurrence: tail.inFlightOccurrence,
                        },
                        iataByAirportId,
                        ganttBucketMinute,
                      );
                      return (
                        <>
                          <StatusBadge tone={tabOp.tone} label={tabOp.label} />
                          {tail.pendingTransition && (
                            <StatusBadge
                              tone="warning"
                              label={tCommon('realtime.transitions.hudPillLabel')}
                            />
                          )}
                        </>
                      );
                    })()
                  ) : (
                    tail.kind === 'planned' && (
                      <span className="rounded bg-[#0EA5E9]/20 px-1 py-0.5 text-[9px] font-semibold text-[#7DD3FC]">
                        {t('common:flightLine.plannedTailBadge')}
                      </span>
                    )
                  )}
                </div>
                <div className="mt-0.5 text-[10px] text-[var(--text-secondary)]">
                  {baseAp?.iataCode ?? tail.baseId} · {acType?.name ?? tail.typeId} ·{' '}
                  {formatBpsPercent(util.utilizationBps, locale)}
                </div>
              </button>
            );
          })}
        </div>
      </PanelCard>

      {selectedTail && tailGanttLayout && (
        <>
          {/* Live Real-Time Operational Status & Post-Landing Transition Banner vs. Legacy Weekly Freeze Banners */}
          {isRealtime && selectedTail.kind === 'committed' && selectedTail.aircraftId ? (
            (() => {
              const selectedLiveLike: TailLiveStateLike = {
                aircraftId: selectedTail.aircraftId,
                maintenanceBaseId: selectedTail.baseId,
                currentAirportId: selectedTail.currentAirportId ?? selectedTail.baseId,
                groundOccupancyUntilMinute: selectedTail.groundOccupancyUntilMinute,
                operationalState: selectedTail.operationalState,
                pendingTransition: selectedTail.pendingTransition,
                inFlightOccurrence: selectedTail.inFlightOccurrence,
              };
              const selOpDesc = describeTailOperationalState(
                tCommon,
                selectedLiveLike,
                iataByAirportId,
                ganttBucketMinute,
              );
              const selPtDesc = selectedTail.pendingTransition
                ? describePendingTailTransition(
                    tCommon,
                    selectedTail.pendingTransition,
                    selectedLiveLike,
                    iataByAirportId,
                  )
                : null;
              const mandatoryFerry = isMandatoryOutstationFerryTransition(
                selectedLiveLike,
                (selectedTail.activeCommittedRotations?.length ?? 0) > 0,
              );
              return (
                <div
                  data-testid="schedule-realtime-status-bar"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 px-3.5 py-2 text-xs"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span data-testid="schedule-tail-op-state">
                      <StatusBadge tone={selOpDesc.tone} label={selOpDesc.label} />
                    </span>
                    {selOpDesc.opState !== 'idle_at_base' && (
                      <span className="text-[#FDE68A]">
                        ▲{' '}
                        {describePostLandingStagingNotice(
                          tCommon,
                          selectedLiveLike,
                          iataByAirportId,
                          'schedule',
                        )}
                      </span>
                    )}
                    {selPtDesc && (
                      <span
                        data-testid="schedule-pending-transition-banner"
                        className="rounded-[4px] border border-[var(--status-warning)]/55 bg-[var(--status-warning)]/14 px-2 py-0.5 font-medium text-[#FDE68A]"
                      >
                        {selPtDesc.badgeLabel}
                      </span>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {selOpDesc.opState !== 'idle_at_base' && (
                      <button
                        type="button"
                        data-testid="schedule-recall-btn"
                        disabled={isSubmitting || submitBatch.isPending}
                        onClick={() => {
                          void handleRecallSelectedTail();
                        }}
                        className="rounded-[4px] border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-1 text-xs font-semibold text-[var(--accent)] hover:brightness-110 disabled:opacity-50"
                      >
                        {t('common:realtime.transitions.recallToBaseAction')}
                      </button>
                    )}
                    {selectedTail.pendingTransition != null && (
                      <button
                        type="button"
                        data-testid="schedule-cancel-transition-btn"
                        disabled={isSubmitting || submitBatch.isPending || mandatoryFerry}
                        title={
                          mandatoryFerry
                            ? t('common:realtime.transitions.mandatoryFerryCannotCancelHint')
                            : undefined
                        }
                        onClick={() => {
                          void handleCancelSelectedTailTransition();
                        }}
                        className="rounded-[4px] border border-[#DF7474]/55 bg-[#DF7474]/14 px-2.5 py-1 text-xs font-semibold text-[#F4B6B6] hover:bg-[#DF7474]/24 disabled:cursor-not-allowed disabled:opacity-45"
                      >
                        {t('common:realtime.transitions.cancelTransitionAction')}
                      </button>
                    )}
                  </div>
                </div>
              );
            })()
          ) : (
            <>
              {selectedFleetAircraft?.inFlightOccurrence && (
                <div
                  data-testid="schedule-airborne-banner"
                  className="rounded-xl border border-[#8B5CF6]/50 bg-[#8B5CF6]/12 px-3.5 py-2 text-xs text-[#DDD6FE]"
                >
                  ✈{' '}
                  {t('common:flightLine.airborneBanner', {
                    tail: selectedTail.label,
                    origin:
                      airportById.get(selectedFleetAircraft.inFlightOccurrence.originId)
                        ?.iataCode ?? selectedFleetAircraft.inFlightOccurrence.originId,
                    dest:
                      airportById.get(selectedFleetAircraft.inFlightOccurrence.destinationId)
                        ?.iataCode ?? selectedFleetAircraft.inFlightOccurrence.destinationId,
                  })}
                </div>
              )}

              {selectedTail.earliestUnfrozenTransitionMinute !== null &&
                selectedTail.earliestUnfrozenTransitionMinute > nextBoundaryMinute && (
                  <div
                    data-testid="schedule-freeze-horizon-banner"
                    className="rounded-xl border border-[#F59E0B]/50 bg-[#F59E0B]/10 px-3.5 py-2 text-xs text-[#FDE68A]"
                  >
                    🔒{' '}
                    {t('common:flightLine.freezeHorizonBanner', {
                      minute: selectedTail.earliestUnfrozenTransitionMinute,
                    })}
                  </div>
                )}
            </>
          )}

          {notice && (
            <div
              data-testid="schedule-notice"
              className="rounded-xl border border-[#10B981]/50 bg-[#10B981]/10 px-3.5 py-2 text-xs text-[#A7F3D0]"
            >
              ✓ {notice}
            </div>
          )}

          {submitError && (
            <div
              data-testid="schedule-submit-error"
              role="alert"
              className="rounded-xl border border-[#EF4444]/60 bg-[#EF4444]/12 px-3.5 py-2 text-xs text-[#FCA5A5]"
            >
              {submitError}
            </div>
          )}

          {/* Selected Tail Primary 7-Day Gantt + Ghost Overlay */}
          <MainGanttWithGhost
            testId="schedule-tail-gantt"
            title={`${selectedTail.label} · ${selectedBaseAirport?.iataCode ?? selectedTail.baseId} · ${selectedAircraftType ? selectedAircraftType.name : selectedTail.typeId}`}
            subtitle={
              activeGhostDetail
                ? t('common:flightLine.tailGhostPreviewSubtitle', {
                    flightLine: `${activeGhostDetail.flightLine.flightNumberPrefix} (${activeGhostDetail.flightLine.id})`,
                  })
                : requireBaseMaintenance
                  ? t('common:flightLine.tailGanttStats', {
                      util: formatBpsPercent(tailGanttLayout.utilizationBps, locale),
                      maint: formatDurationMinutes(tailGanttLayout.maxBaseMaintenanceGapMinutes),
                    })
                  : t('common:flightLine.tailGanttStatsRealtime', {
                      util: formatBpsPercent(tailGanttLayout.utilizationBps, locale),
                    })
            }
            primaryBars={primaryBars}
            ghostBars={ghostBars}
            freezeHorizonBands={tailGanttLayout.freezeHorizon?.dayBands ?? []}
            emptyHint={t('common:flightLine.tailEmptyGanttHint')}
            reserveGhostSpace
            timeFormat={timeFormat}
            clockMode={worldClockMode}
            currentMinuteOfWeek={
              isRealtime
                ? floorMod(ganttBucketMinute + displayOffsetMinutes, MINUTES_PER_WEEK)
                : null
            }
            headerRight={
              <div className="flex shrink-0 items-center gap-2">
                {requireBaseMaintenance && (
                  <StatusBadge
                    tone={tailGanttLayout.meetsMaintenanceRequirement ? 'success' : 'danger'}
                    label={t('common:flightLine.maintBadge', {
                      gap: tailGanttLayout.maxBaseMaintenanceGapMinutes,
                      min: MIN_MAINTENANCE_WINDOW_MINUTES,
                    })}
                  />
                )}
                <div
                  role="group"
                  aria-label={t('common:appearance.timeFormatLabel')}
                  className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 text-[11px]"
                >
                  <button
                    type="button"
                    data-testid="schedule-time-format-24h"
                    aria-pressed={timeFormat === '24h'}
                    onClick={() => {
                      setTimeFormat('24h');
                    }}
                    className={`rounded-md px-1.5 py-0.5 font-mono font-medium ${
                      timeFormat === '24h'
                        ? 'bg-[var(--accent)] text-white'
                        : 'text-[var(--text-secondary)]'
                    }`}
                  >
                    24h
                  </button>
                  <button
                    type="button"
                    data-testid="schedule-time-format-12h"
                    aria-pressed={timeFormat === '12h'}
                    onClick={() => {
                      setTimeFormat('12h');
                    }}
                    className={`rounded-md px-1.5 py-0.5 font-mono font-medium ${
                      timeFormat === '12h'
                        ? 'bg-[var(--accent)] text-white'
                        : 'text-[var(--text-secondary)]'
                    }`}
                  >
                    12h
                  </button>
                </div>
                <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 text-[11px]">
                  <button
                    type="button"
                    data-testid="schedule-tz-local"
                    onClick={() => { setTimetableTimezoneMode('base_local'); }}
                    className={`rounded-md px-2 py-0.5 font-medium ${
                      timetableTimezoneMode === 'base_local'
                        ? 'bg-[var(--accent)] text-white'
                        : 'text-[var(--text-secondary)]'
                    }`}
                  >
                    {selectedBaseAirport?.iataCode ?? selectedTail.baseId} (
                    {formatUtcOffsetLabel(selectedBaseAirport?.utcOffsetMinutes ?? 0)})
                  </button>
                  <button
                    type="button"
                    data-testid="schedule-tz-utc"
                    onClick={() => { setTimetableTimezoneMode('utc'); }}
                    className={`rounded-md px-2 py-0.5 font-medium ${
                      timetableTimezoneMode === 'utc'
                        ? 'bg-[var(--accent)] text-white'
                        : 'text-[var(--text-secondary)]'
                    }`}
                  >
                    UTC
                  </button>
                </div>
              </div>
            }
          />

          {/* Side-by-Side: Assigned Flight Lines vs. Available / Unassigned Flight Line Cycles */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            {/* Assigned Flight Lines on Selected Aircraft */}
            <PanelCard title={t('common:flightLine.assignedLinesPanelTitle')}>
              {assignedFlightLinesOnTail.length === 0 ? (
                <div className="py-6 text-center text-xs text-[var(--text-muted)]">
                  {t('common:flightLine.noAssignedLinesOnTail')}
                </div>
              ) : (
                <div className="space-y-2">
                  {assignedFlightLinesOnTail.map(({ fl, days }) => {
                    const chain = fl.stopAirportIds
                      .map((id) => airportById.get(id)?.iataCode ?? String(id))
                      .join(' ↔ ');
                    return (
                      <div
                        key={fl.id}
                        data-testid={`schedule-assigned-fl-${fl.id}`}
                        className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-3 space-y-2"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="text-xs">
                            <span className="font-mono font-bold text-[var(--text-primary)]">
                              {fl.flightNumberPrefix} ({fl.id})
                            </span>
                            <span className="ml-2 text-[var(--text-secondary)]">{chain}</span>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              data-testid={`schedule-edit-fl-${fl.id}`}
                              onClick={() => { openFlightLineEditor({ flightLineId: fl.id, initialStep: 1 }); }
                              }
                              className="rounded border border-[var(--border-subtle)] px-2 py-0.5 text-[11px] font-semibold hover:bg-[var(--bg-surface-hover)]"
                            >
                              {t('common:flightLine.editFlightLineShort')}
                            </button>
                            <button
                              type="button"
                              data-testid={`schedule-unassign-all-${fl.id}`}
                              onClick={() => { handleUnassignWholeFlightLineFromTail(fl); }}
                              className="rounded border border-[#EF4444]/40 px-2 py-0.5 text-[11px] font-semibold text-[#FCA5A5] hover:bg-[#EF4444]/15"
                            >
                              {t('common:flightLine.unassignAllShort')}
                            </button>
                          </div>
                        </div>
                        <div className="flex flex-wrap gap-1">
                          {days.map((d) => (
                            <button
                              key={d}
                              type="button"
                              data-testid={`schedule-unassign-day-${fl.id}-${String(d)}`}
                              title={t('common:flightLine.clickToUnassignDay')}
                              onClick={() => { handleToggleDayOnSelectedTail(fl, d); }}
                              className="rounded-md border border-[#3B82F6]/70 bg-[#3B82F6]/20 px-2 py-0.5 text-[11px] font-semibold text-[#BFDBFE] hover:border-[#EF4444] hover:bg-[#EF4444]/20 hover:text-[#FCA5A5]"
                            >
                              {t(`common:schedule.weekdays.${WEEKDAY_KEYS[d] ?? 'mon'}`)} ×
                            </button>
                          ))}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </PanelCard>

            {/* Available / Unassigned Flight Line Cycles (Filtered to Base + Model) */}
            <PanelCard
              title={t('common:flightLine.availableCyclesPanelTitle', {
                base: selectedBaseAirport?.iataCode ?? selectedTail.baseId,
                model: selectedAircraftType?.name ?? selectedTail.typeId,
              })}
            >
              {compatibleFlDetails.length === 0 ? (
                <div className="py-6 text-center space-y-2">
                  <div className="text-xs text-[var(--text-muted)]">
                    {t('common:flightLine.noCompatibleFlightLinesForTail', {
                      base: selectedBaseAirport?.iataCode ?? selectedTail.baseId,
                      model: selectedAircraftType?.name ?? selectedTail.typeId,
                    })}
                  </div>
                  <button
                    type="button"
                    onClick={() => { openFlightLineEditor({
                        flightLineId: null,
                        initialBaseId: selectedTail.baseId,
                        initialStep: 1,
                      }); }
                    }
                    className="at-accent-btn rounded-lg px-3 py-1.5 text-xs font-semibold"
                  >
                    + {t('common:flightLine.createFlightLineButton')}
                  </button>
                </div>
              ) : (
                <div className="space-y-2">
                  {compatibleFlDetails.map((detail) => {
                    const { flightLine: fl, timings, ownership, assignedDaysHere, feasibility } =
                      detail;
                    const chain = fl.stopAirportIds
                      .map((id) => airportById.get(id)?.iataCode ?? String(id))
                      .join(' ↔ ');
                    const isGhostActive = activeGhostFlId === String(fl.id);
                    const unassignedCount = ownership?.unassignedWeekdays.length ?? 0;

                    const blockedReasons: { readonly day: number; readonly text: string }[] = [];
                    for (const d of fl.activeWeekdays) {
                      const dayFeas = feasibility.byWeekday[d];
                      if (!assignedDaysHere.includes(d) && dayFeas && !dayFeas.fits && dayFeas.conflict) {
                        blockedReasons.push({
                          day: d,
                          text: formatTailConflictOneLine(
                            dayFeas.conflict,
                            t,
                            selectedBaseAirport?.utcOffsetMinutes ?? 0,
                            fl.timeReference,
                          ),
                        });
                      }
                    }

                    return (
                      <div
                        key={fl.id}
                        data-testid={`schedule-available-fl-${fl.id}`}
                        onMouseEnter={() => { setHoveredFlightLineId(String(fl.id)); }}
                        onMouseLeave={() => { setHoveredFlightLineId((prev) => (prev === String(fl.id) ? null : prev)); }
                        }
                        onClick={() => { setSelectedGhostFlightLineId((prev) =>
                            prev === String(fl.id) ? null : String(fl.id),
                          ); }
                        }
                        className={`cursor-pointer rounded-xl border p-3 space-y-2 transition ${
                          isGhostActive
                            ? 'border-[var(--accent)] bg-[var(--bg-surface-hover)]/75'
                            : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 hover:bg-[var(--bg-surface-hover)]/45'
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="min-w-0 text-xs">
                            <span className="font-mono font-bold text-[var(--text-primary)]">
                              {fl.flightNumberPrefix} ({fl.id})
                            </span>
                            <span className="ml-2 font-semibold text-[var(--text-primary)]">
                              {chain}
                            </span>
                            <div className="text-[10px] text-[var(--text-muted)]">
                              {formatClockTimeOfDay(fl.departureMinute, timeFormat)} ·{' '}
                              {formatDurationMinutes(timings.totalCycleMinutes)} ·{' '}
                              {t('common:flightLine.unassignedCyclesCount', {
                                count: unassignedCount,
                              })}
                            </div>
                          </div>

                          <div
                            className="flex items-center gap-1.5"
                            onClick={(e) => { e.stopPropagation(); }}
                          >
                            <button
                              type="button"
                              data-testid={`schedule-assign-all-fit-${fl.id}`}
                              disabled={unassignedCount === 0 || feasibility.fitWeekdays.length === 0}
                              onClick={() => { handleAssignAllFitDaysForFl(detail); }}
                              className="rounded-lg border border-[var(--accent)]/60 bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-semibold text-[var(--text-primary)] hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-45"
                            >
                              {t('common:flightLine.assignAllFitDays')}
                            </button>
                          </div>
                        </div>

                        <div
                          className="grid grid-cols-7 gap-1"
                          onClick={(e) => { e.stopPropagation(); }}
                        >
                          {WEEKDAY_KEYS.map((dayKey, dayIdx) => {
                            const isActive = fl.activeWeekdays.includes(dayIdx);
                            const isHere = assignedDaysHere.includes(dayIdx);
                            const owner = ownership?.ownerByWeekday[dayIdx] ?? null;
                            const ownedByOther = Boolean(owner && !isHere);
                            const feas = feasibility.byWeekday[dayIdx];
                            const canClick =
                              isActive && !ownedByOther && (isHere || Boolean(feas?.fits));
                            const title =
                              !isHere && !ownedByOther && feas?.conflict
                                ? formatTailConflictOneLine(
                                    feas.conflict,
                                    t,
                                    selectedBaseAirport?.utcOffsetMinutes ?? 0,
                                    fl.timeReference,
                                  )
                                : ownedByOther && owner
                                  ? owner.label
                                  : undefined;
                            return (
                              <button
                                key={dayKey}
                                type="button"
                                data-testid={`schedule-fl-day-${fl.id}-${String(dayIdx)}`}
                                disabled={!canClick}
                                title={title}
                                onClick={() => { handleToggleDayOnSelectedTail(fl, dayIdx); }}
                                className={`rounded-md border px-1 py-1 text-[11px] font-semibold transition ${
                                  !isActive
                                    ? 'cursor-not-allowed border-[var(--border-subtle)]/30 bg-[var(--bg-surface)]/20 text-[var(--text-muted)] opacity-35'
                                    : isHere
                                      ? 'border-[#3B82F6] bg-[#3B82F6] text-white'
                                      : ownedByOther
                                        ? 'cursor-not-allowed border-[var(--border-subtle)]/50 bg-[var(--bg-surface)]/60 text-[var(--text-muted)]'
                                        : canClick
                                          ? 'border-[#22C55E]/60 bg-[#22C55E]/15 text-[#DCFCE7] hover:bg-[#22C55E]/30'
                                          : 'cursor-not-allowed border-[#EF4444]/40 bg-[#EF4444]/10 text-[#FCA5A5]'
                                }`}
                              >
                                <div>{t(`common:schedule.weekdays.${dayKey}`)}</div>
                                {ownedByOther && owner && (
                                  <div className="truncate text-[8px] opacity-80">
                                    {owner.label.replace(/^AC_/, '')}
                                  </div>
                                )}
                              </button>
                            );
                          })}
                        </div>

                        {blockedReasons.length > 0 && (() => {
                          const fullConflictText = blockedReasons
                            .map(
                              (r) =>
                                `${t(`common:schedule.weekdays.${WEEKDAY_KEYS[r.day] ?? 'mon'}`)}: ${r.text}`,
                            )
                            .join(' · ');
                          const summaryConflictText = blockedReasons
                            .slice(0, 2)
                            .map(
                              (r) =>
                                `${t(`common:schedule.weekdays.${WEEKDAY_KEYS[r.day] ?? 'mon'}`)}: ${r.text}`,
                            )
                            .join(' · ');
                          return (
                            <div
                              data-testid={`schedule-conflict-reason-${fl.id}`}
                              title={fullConflictText}
                              className="h-4 leading-4 truncate text-[11px] text-[#FCA5A5]"
                            >
                              {summaryConflictText}
                            </div>
                          );
                        })()}
                      </div>
                    );
                  })}
                </div>
              )}
            </PanelCard>
          </div>

          {/* Live Forecast + Sticky Apply Bar */}
          {(hasAnyDraftChanges || visibleForecastData) && (
            <PanelCard>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0 flex-1 text-xs">
                  {visibleForecastData ? (
                    visibleForecastData.valid ? (
                      <span className="text-[#A7F3D0]">
                        ✓{' '}
                        {t('common:flightLine.forecastValidSummary', {
                          occurrences: visibleForecastData.occurrences.length,
                        })}
                        {` · ${t('common:flightLine.forecastDemandSummary', {
                          pax: visibleForecastData.totals.estimatedPassengers,
                          lf: formatDecimalCentsString(
                            visibleForecastData.totals.estimatedContributionCents,
                            locale,
                          ),
                        })}`}
                      </span>
                    ) : (
                      <span className="text-[#FCA5A5]">
                        ✕{' '}
                        {visibleForecastData.conflicts
                          .map((c) => translateApiError(t, c, locale))
                          .join(' · ')}
                      </span>
                    )
                  ) : (
                    <span className="text-[var(--text-secondary)]">
                      {t('common:flightLine.unsavedTailChangesHint')}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    data-testid="schedule-discard-btn"
                    disabled={isSubmitting}
                    onClick={() => {
                      setDraftRotationsByTailKey({});
                      setSubmitError(null);
                    }}
                    className="rounded-lg border border-[var(--border-subtle)] px-3 py-1.5 text-xs font-semibold text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]"
                  >
                    {t('common:actions.discard')}
                  </button>
                  <button
                    type="button"
                    data-testid="schedule-submit-btn"
                    disabled={
                      !compiledSelectedTailPlan ||
                      isSubmitting ||
                      !tailGanttLayout.meetsMaintenanceRequirement ||
                      tailGanttLayout.hasOverlap
                    }
                    onClick={() => void handleApplyChanges()}
                    className="at-accent-btn rounded-lg px-4 py-1.5 text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    {isSubmitting
                      ? t('common:actions.saving')
                      : t('common:flightLine.applyTailScheduleButton')}
                  </button>
                </div>
              </div>
            </PanelCard>
          )}
        </>
      )}
    </div>
  );
}
