import {
  CABIN_CLASS4_ORDER,
  MINUTES_PER_DAY,
  MINUTES_PER_WEEK,
  asAircraftTypeId,
  asAirportId,
  asBatchId,
  asCommandId,
  ceilToFiveMinutes,
  compareCodepoint,
  evaluateMarginalAircraftCommonalityImpact,
  floorMod,
  hasRealAircraftPhysics,
  requiresWeeklyBaseMaintenanceWindow,
  resolveCarrierPositioningMode,
  resolveWorldClockMode,
  type AircraftTypeFixture,
  type AirportId,
  type CabinClass4,
  type FlightLineTemplate,
  type FlightLineTimeReference,
  type FlightLineView,
  type ForecastResponse,
  type MarginalCommonalityImpact,
  type PublicAirportView,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ApiClientError,
  getTrackedPlanQueueRevision,
  invalidateWorldQueries,
  useAmendCommandBatchMutation,
  useFleetQuery,
  useForecastBatchMutation,
  useHasInFlightWorldCommandMutation,
  usePlanProjectionQuery,
  useRoutesQuery,
  useSubmitCommandBatchMutation,
  useTrackedPlanQueueRevision,
} from '../api/index.js';
import {
  formatBpsPercent,
  formatClockTimeOfDay,
  formatDecimalCentsString,
  formatIntegerCount,
  formatUsdCents,
  parseDecimalBigInt,
  translateApiError,
} from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import {
  checkBaseAirportAircraftCompatibility,
  findMaxLegalBoardedPassengers,
} from '../screens/aircraftPhysicsUi.js';
import {
  allocateFlightLineIdentifiers,
  applyFlightLineLegArrEdit,
  applyFlightLineLegDepEdit,
  buildCandidateTailGhostLayer,
  buildEffectiveTailSnapshots,
  computeFlightLineCycleUtcDeparture,
  computeFlightLineTimings,
  computeGreedyAssignAllFitDays,
  deriveApexSafeThroughCandidates,
  evaluateTailForFlightLine,
  formatDayOffsetBadge,
  formatDurationMinutes,
  formatFlightLineLegTimeSubtitle,
  formatTailConflictOneLine,
  formatUtcOffsetLabel,
  getScheduledMinTurnaroundMinutes,
  parseFlightLineRotationId,
  resolveFlightLineActiveCabins,
  resolveFlightLineCycleAssignments,
  synthesizeLegacyFlightLines,
  type FlightLineInputTimeMode,
  type FlightLineLegDraftOverride,
} from '../screens/flightLineHelpers.js';
import {
  compileDeleteFlightLineSubmissionPlan,
  compileFlightLineSubmissionPlan,
  extractPendingBaseByAircraftId,
  extractPendingRotationsByAircraftId,
  resolveEffectiveOwnFlightLinesFromPlans,
  resolveEffectiveOwnServicesFromPlans,
} from '../screens/pendingPlanCompiler.js';
import {
  computeAircraftScheduledUtilization,
  estimateBlockMinutes,
  estimateDistanceMeters,
  nudgeLocalTime,
  pickHighestPriorityCompatibilityIssue,
  validateLegPhysicalCompatibility,
  type LegCompatibilityIssue,
} from '../screens/scheduleHelpers.js';
import { useAppStore, type FlightLineEditorTarget } from '../state/useAppStore.js';
import { useRealtimeStore } from '../state/useRealtimeStore.js';
import {
  describePostLandingStagingNotice,
  describeTailOperationalState,
  resolveLiveExpectedVersion,
  type TailLiveStateLike,
} from '../screens/realtimeTailHelpers.js';
import { formatEnvelopeIssueCopy } from '../screens/envelopeIssueCopy.js';
import { AirportPicker } from './AirportPicker.js';
import { AviationGlyphSvg, AviationStatusIcon } from './AviationStatusIcon.js';
import { MarginalCommonalityBadge } from './CarrierPositioningBadges.js';
import { DurationStepInput } from './DurationStepInput.js';
import { EnvelopeIssueIcon } from './EnvelopeIssueIcon.js';
import { GameDialog } from './GameDialog.js';
import { MainGanttWithGhost, type PrimaryGanttBar } from './MainGanttWithGhost.js';
import { TimeStepInput } from './TimeStepInput.js';
import { StatusBadge } from './UiPrimitives.js';

export interface FlightLineEditorModalProps {
  readonly open: boolean;
  readonly target: FlightLineEditorTarget;
  readonly world: WorldSummaryResponse;
  readonly airports: readonly PublicAirportView[];
  readonly locale: SupportedLocale;
  readonly suspendedForMapPick: boolean;
  readonly onClose: () => void;
}

const WEEKDAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
const ALL_WEEKDAYS = [0, 1, 2, 3, 4, 5, 6] as const;

let flightLineBatchSeq = 1;
function nextFlightLineBatchNonce(): string {
  const n = flightLineBatchSeq;
  flightLineBatchSeq += 1;
  return `${String(n)}-${Date.now().toString(36).slice(-4)}`;
}

export function FlightLineEditorModal({
  open,
  target,
  world,
  airports,
  locale,
  suspendedForMapPick,
  onClose,
}: FlightLineEditorModalProps) {
  const { t } = useTranslation(['common', 'errors']);
  const { t: tCommon } = useTranslation('common');
  const queryClient = useQueryClient();
  const recentAirportIds = useAppStore((s) => s.recentAirportIds);
  const startMapPick = useAppStore((s) => s.startMapPick);
  const openMapFeasibilityOverlay = useAppStore((s) => s.openMapFeasibilityOverlay);
  const setFlightLineEditorDirty = useAppStore((s) => s.setFlightLineEditorDirty);
  const openNonce = useAppStore((s) => s.flightLineEditorOpenNonce);
  const timeFormat = useAppStore((s) => s.timeFormat);
  const setTimeFormat = useAppStore((s) => s.setTimeFormat);
  const worldClockMode = resolveWorldClockMode(world.settings);
  const isRealtime = worldClockMode === 'realtime';
  const isV1Positioning = resolveCarrierPositioningMode(world.settings) === 'v1';
  const requireBaseMaintenance = requiresWeeklyBaseMaintenanceWindow(worldClockMode);

  const liveTailStateById = useRealtimeStore((s) =>
    open && isRealtime && s.worldId === world.worldId ? s.tailStateById : null,
  );
  const liveOwnInFlightByTailId = useRealtimeStore((s) =>
    open && isRealtime && s.worldId === world.worldId ? s.ownInFlightByTailId : null,
  );
  const liveCashCents = useRealtimeStore((s) =>
    open && isRealtime && s.worldId === world.worldId && s.playerHud ? s.playerHud.cashCents : null,
  );

  const fleetQuery = useFleetQuery(open ? world.worldId : null, world.stateVersion);
  const routesQuery = useRoutesQuery(open ? world.worldId : null, world.stateVersion, 'own');
  const planProjectionQuery = usePlanProjectionQuery(
    open && !isRealtime ? world.worldId : null,
    world.stateVersion,
    world.planQueueRevision,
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

  const airportById = useMemo(() => {
    const map = new Map<string, PublicAirportView>();
    for (const ap of airports) map.set(ap.id, ap);
    return map;
  }, [airports]);

  const iataByAirportId = useMemo(() => {
    const map = new Map<string, string>();
    for (const ap of airports) map.set(ap.id, ap.iataCode);
    return map;
  }, [airports]);

  const aircraftTypes = useMemo(
    () => fleetQuery.data?.aircraftTypes ?? [],
    [fleetQuery.data?.aircraftTypes],
  );
  const aircraftTypeById = useMemo(() => {
    const map = new Map<string, AircraftTypeFixture>();
    for (const at of aircraftTypes) map.set(at.id, at);
    return map;
  }, [aircraftTypes]);
  const activeDeliveredFleetTypes = useMemo<readonly AircraftTypeFixture[]>(() => {
    if (!isV1Positioning) return [];
    const list: AircraftTypeFixture[] = [];
    for (const ac of fleetQuery.data?.fleet ?? []) {
      if (ac.lifecycle === 'sold') continue;
      const found = aircraftTypeById.get(ac.typeId);
      if (found) list.push(found);
    }
    return list;
  }, [aircraftTypeById, fleetQuery.data?.fleet, isV1Positioning]);
  const marginalCommonalityByModelId = useMemo(() => {
    if (!isV1Positioning) return null;
    const map = new Map<string, MarginalCommonalityImpact>();
    for (const at of aircraftTypes) {
      map.set(at.id, evaluateMarginalAircraftCommonalityImpact(activeDeliveredFleetTypes, at));
    }
    return map;
  }, [activeDeliveredFleetTypes, aircraftTypes, isV1Positioning]);

  const pendingPlans = useMemo(
    () => planProjectionQuery.data?.pendingPlans ?? [],
    [planProjectionQuery.data?.pendingPlans],
  );
  const plannedFleet = useMemo(
    () => planProjectionQuery.data?.plannedFleet ?? [],
    [planProjectionQuery.data?.plannedFleet],
  );

  const committedOperatingBaseIds = useMemo(
    () =>
      world.player.operatingBaseIds.length > 0
        ? world.player.operatingBaseIds
        : [world.player.homeAirportId],
    [world.player.homeAirportId, world.player.operatingBaseIds],
  );

  const eligibleBaseIds = useMemo(() => {
    const planned = planProjectionQuery.data?.plannedOperatingBaseIds ?? [];
    return [...new Set([...committedOperatingBaseIds, ...planned])];
  }, [committedOperatingBaseIds, planProjectionQuery.data?.plannedOperatingBaseIds]);

  const eligibleBaseSet = useMemo(() => new Set<string>(eligibleBaseIds), [eligibleBaseIds]);
  const committedBaseSet = useMemo(
    () => new Set<string>(committedOperatingBaseIds),
    [committedOperatingBaseIds],
  );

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
    for (const s of effectiveServicesBundle.services) map.set(s.id, s);
    return map;
  }, [effectiveServicesBundle]);

  const effectiveTails = useMemo(() => {
    const pendingRots = extractPendingRotationsByAircraftId(pendingPlans);
    const pendingBases = extractPendingBaseByAircraftId(pendingPlans);
    return buildEffectiveTailSnapshots({
      fleet: fleetQuery.data?.fleet ?? [],
      plannedFleet,
      aircraftTypesById: aircraftTypeById,
      pendingRotationsByAircraftId: pendingRots,
      pendingBaseByAircraftId: pendingBases,
      ...(liveTailStateById ? { liveTailStateById } : {}),
      ...(liveOwnInFlightByTailId ? { liveOwnInFlightByTailId } : {}),
    });
  }, [
    aircraftTypeById,
    fleetQuery.data?.fleet,
    liveOwnInFlightByTailId,
    liveTailStateById,
    pendingPlans,
    plannedFleet,
  ]);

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

  const allEffectiveFlightLines = useMemo(
    () =>
      synthesizeLegacyFlightLines({
        persistedFlightLines,
        tails: effectiveTails,
        ownServices: effectiveServicesBundle.services,
        airportById,
        airlineId: world.playerAirlineId,
        airlineName: world.player.name,
      }),
    [
      airportById,
      effectiveServicesBundle.services,
      effectiveTails,
      persistedFlightLines,
      world.player.name,
      world.playerAirlineId,
    ],
  );

  const cycleAssignmentsByFlId = useMemo(
    () =>
      resolveFlightLineCycleAssignments({
        flightLines: allEffectiveFlightLines,
        tails: effectiveTails,
        airportById,
      }),
    [airportById, allEffectiveFlightLines, effectiveTails],
  );

  // Resolve editing target (either by explicit flightLineId or by initialServiceId)
  const editingFlightLine: FlightLineView | null = useMemo(() => {
    if (target.flightLineId) {
      return allEffectiveFlightLines.find((fl) => fl.id === target.flightLineId) ?? null;
    }
    if (target.initialServiceId) {
      return (
        allEffectiveFlightLines.find((fl) =>
          fl.legServiceIds.some((sid) => String(sid) === target.initialServiceId),
        ) ?? null
      );
    }
    return null;
  }, [allEffectiveFlightLines, target.flightLineId, target.initialServiceId]);

  const isEditingPersisted = useMemo(
    () =>
      editingFlightLine !== null &&
      persistedFlightLines.some((fl) => fl.id === editingFlightLine.id),
    [editingFlightLine, persistedFlightLines],
  );

  // Draft state (single-page layout, no 4-tab wizard)
  // `stopSlots` holds `[Stop1Base, Stop2OrEmpty, ...]` so Stop 2 starts empty on fresh create.
  const [stopSlots, setStopSlots] = useState<string[]>([]);
  const [aircraftTypeId, setAircraftTypeId] = useState<string>('');
  const [modelPopoverOpen, setModelPopoverOpen] = useState(false);
  const [modelSearch, setModelSearch] = useState('');
  const [modelChangeNotice, setModelChangeNotice] = useState<string | null>(null);
  const [timeReference, setTimeReference] = useState<FlightLineTimeReference>('base_local');
  // Pure display & Gantt viewing axis (`Base Local | UTC`): toggling never mutates physical UTC instants or schedule anchor (`RT-4c`).
  const [axisTimeReference, setAxisTimeReference] = useState<FlightLineTimeReference>('base_local');
  const [inputTimeMode, setInputTimeMode] = useState<FlightLineInputTimeMode>('airport_local');
  const [departureMinute, setDepartureMinute] = useState<number>(480); // 08:00
  const [activeWeekdays, setActiveWeekdays] = useState<number[]>([0, 1, 2, 3, 4, 5, 6]);
  const [legDwellMinutes, setLegDwellMinutes] = useState<number[]>([45, 45]);
  const [legExtraFlightMinutes, setLegExtraFlightMinutes] = useState<number[]>([0, 0]);
  const [repeatsPerDay, setRepeatsPerDay] = useState<number>(1);
  const [cascadeDwells, setCascadeDwells] = useState<boolean>(true);
  const [flightNumberPrefix, setFlightNumberPrefix] = useState<string>('');
  const [legFlightNumbers, setLegFlightNumbers] = useState<string[]>([]);
  const [legOverrides, setLegOverrides] = useState<Record<number, FlightLineLegDraftOverride>>({});
  const [ownerTailKeyByWeekday, setOwnerTailKeyByWeekday] = useState<
    Record<number, string | null>
  >({});
  const [hoveredTailKey, setHoveredTailKey] = useState<string | null>(null);
  const [pinnedTailKey, setPinnedTailKey] = useState<string | null>(null);
  const [hoveredBlockedDay, setHoveredBlockedDay] = useState<{
    readonly tailKey: string;
    readonly dayIndex: number;
  } | null>(null);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [inlineBuyNotice, setInlineBuyNotice] = useState<string | null>(null);
  const [isBuyingInline, setIsBuyingInline] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [forecastData, setForecastData] = useState<ForecastResponse | null>(null);

  const modelPopoverRef = useRef<HTMLDivElement | null>(null);

  const [hydratedTargetKey, setHydratedTargetKey] = useState<string>('');
  const dataReady =
    airports.length > 0 &&
    !fleetQuery.isLoading &&
    !routesQuery.isLoading &&
    (isRealtime || !planProjectionQuery.isLoading);

  const targetIdentityKey = `${world.worldId}:${String(openNonce)}:${target.flightLineId ?? 'new'}:${target.initialServiceId ?? ''}:${target.initialBaseId ?? ''}:${target.initialDestinationId ?? ''}:${(target.initialStopAirportIds ?? []).join(',')}`;

  // Reset hydration key when modal closes so reopening fresh create never recycles prior stops
  if (!open && hydratedTargetKey !== '') {
    setHydratedTargetKey('');
  }

  // Hydrate draft once per opened target when data is ready (preserved across suspendedForMapPick)
  if (open && dataReady && hydratedTargetKey !== targetIdentityKey) {
    setHydratedTargetKey(targetIdentityKey);
    setSubmitError(null);
    setInlineBuyNotice(null);
    setModelChangeNotice(null);
    setModelPopoverOpen(false);
    setModelSearch('');
    setConfirmDeleteOpen(false);
    setHoveredTailKey(null);
    setPinnedTailKey(null);
    setHoveredBlockedDay(null);
    setForecastData(null);

    if (editingFlightLine) {
      setStopSlots([...editingFlightLine.stopAirportIds]);
      setAircraftTypeId(editingFlightLine.aircraftTypeId);
      setTimeReference(editingFlightLine.timeReference);
      setAxisTimeReference(editingFlightLine.timeReference);
      setInputTimeMode('airport_local');
      setDepartureMinute(editingFlightLine.departureMinute);
      setActiveWeekdays([...editingFlightLine.activeWeekdays]);
      setLegDwellMinutes([...editingFlightLine.legDwellMinutes]);
      setLegExtraFlightMinutes(
        editingFlightLine.legExtraFlightMinutes
          ? [...editingFlightLine.legExtraFlightMinutes]
          : Array.from({ length: editingFlightLine.legDwellMinutes.length }, () => 0),
      );
      setRepeatsPerDay(Math.max(1, editingFlightLine.repeatsPerDay ?? 1));
      setFlightNumberPrefix(editingFlightLine.flightNumberPrefix);
      setLegFlightNumbers([...editingFlightLine.legFlightNumbers]);
      setLegOverrides({});
      const ownership = cycleAssignmentsByFlId.get(editingFlightLine.id);
      const nextOwners: Record<number, string | null> = {};
      for (const d of editingFlightLine.activeWeekdays) {
        nextOwners[d] = ownership?.ownerByWeekday[d]?.tailKey ?? null;
      }
      setOwnerTailKeyByWeekday(nextOwners);
    } else {
      // Creating a new Flight Line: never auto-pick a fallback destination (YYZ) or leak passive selectedAirportId
      const resolvedBase: AirportId = (() => {
        if (
          target.initialStopAirportIds?.[0] &&
          eligibleBaseSet.has(target.initialStopAirportIds[0])
        ) {
          return target.initialStopAirportIds[0];
        }
        if (target.initialBaseId && eligibleBaseSet.has(target.initialBaseId)) {
          return target.initialBaseId;
        }
        if (target.initialDestinationId && eligibleBaseSet.has(target.initialDestinationId)) {
          return target.initialDestinationId;
        }
        return eligibleBaseIds[0] ?? world.player.homeAirportId;
      })();

      let initSlots: string[];
      if (target.initialStopAirportIds && target.initialStopAirportIds.length >= 2) {
        const rest = target.initialStopAirportIds.filter((id) => id !== resolvedBase);
        initSlots = rest.length > 0 ? [resolvedBase, ...rest.slice(0, 4)] : [resolvedBase, ''];
      } else {
        const candidateDest =
          target.initialDestinationId && target.initialDestinationId !== resolvedBase
            ? target.initialDestinationId
            : target.initialBaseId && target.initialBaseId !== resolvedBase
              ? target.initialBaseId
              : null;
        initSlots = candidateDest ? [resolvedBase, candidateDest] : [resolvedBase, ''];
      }
      setStopSlots(initSlots);

      // Default model: prefer an owned/planned model stationed at Stop 1 (that fits if Stop 2 was explicitly passed)
      const stationedTypeIds = [
        ...new Set(
          effectiveTails.filter((tail) => tail.baseId === resolvedBase).map((tail) => tail.typeId),
        ),
      ];
      const preferredOrder = [
        ...stationedTypeIds.flatMap((id) => {
          const found = aircraftTypeById.get(id);
          return found ? [found] : [];
        }),
        ...aircraftTypes.filter((at) => !stationedTypeIds.includes(at.id)),
      ];
      const origAp = airportById.get(initSlots[0] ?? '');
      const destAp = initSlots[1] ? airportById.get(initSlots[1]) : undefined;
      const fitModel =
        origAp && destAp
          ? preferredOrder.find((at) => {
              const dist = estimateDistanceMeters(origAp, destAp);
              return (
                validateLegPhysicalCompatibility({
                  origin: origAp,
                  destination: destAp,
                  aircraftType: at,
                  distanceMeters: dist,
                }).issues.length === 0 &&
                validateLegPhysicalCompatibility({
                  origin: destAp,
                  destination: origAp,
                  aircraftType: at,
                  distanceMeters: dist,
                }).issues.length === 0
              );
            }) ??
            preferredOrder.find(
              (at) =>
                checkBaseAirportAircraftCompatibility(origAp, at).compatible &&
                checkBaseAirportAircraftCompatibility(destAp, at).compatible,
            )
          : origAp
            ? preferredOrder.find(
                (at) => checkBaseAirportAircraftCompatibility(origAp, at).compatible,
              )
            : preferredOrder[0];
      const chosenType = fitModel ?? preferredOrder[0] ?? null;
      setAircraftTypeId(chosenType?.id ?? '');
      const minTurn = getScheduledMinTurnaroundMinutes(chosenType);
      const legCount = Math.max(2, (initSlots.length - 1) * 2);
      setLegDwellMinutes(Array.from({ length: legCount }, () => minTurn));
      setLegExtraFlightMinutes(Array.from({ length: legCount }, () => 0));
      setRepeatsPerDay(1);
      setTimeReference('base_local');
      setAxisTimeReference('base_local');
      setInputTimeMode('airport_local');
      setDepartureMinute(480);
      setActiveWeekdays([...ALL_WEEKDAYS]);
      setFlightNumberPrefix('');
      setLegFlightNumbers([]);
      setLegOverrides({});
      setOwnerTailKeyByWeekday({});
    }
  }

  // Close inline model picker popover when clicking outside it
  useEffect(() => {
    if (!modelPopoverOpen) return;
    const onDocMouseDown = (evt: MouseEvent) => {
      if (modelPopoverRef.current && !modelPopoverRef.current.contains(evt.target as Node)) {
        setModelPopoverOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocMouseDown);
    return () => {
      document.removeEventListener('mousedown', onDocMouseDown);
    };
  }, [modelPopoverOpen]);

  const filledStopAirportIds: AirportId[] = useMemo(
    () => stopSlots.filter((s) => s.length > 0).map((s) => asAirportId(s)),
    [stopSlots],
  );

  const stop1Valid =
    stopSlots.length >= 2 &&
    stopSlots.length <= 5 &&
    stopSlots.every((s) => s.length > 0) &&
    eligibleBaseSet.has(stopSlots[0] ?? '') &&
    new Set(stopSlots).size === stopSlots.length;

  const stopAirportIds: AirportId[] = useMemo(
    () => (stop1Valid ? stopSlots.map((s) => asAirportId(s)) : []),
    [stop1Valid, stopSlots],
  );

  const selectedAircraftType = aircraftTypeById.get(aircraftTypeId) ?? null;
  const minTurnaround = getScheduledMinTurnaroundMinutes(selectedAircraftType);
  const step2Valid = stop1Valid && selectedAircraftType !== null;

  const legsPerRun = Math.max(0, (stopAirportIds.length - 1) * 2);
  const draftRepeatsCount = Math.max(1, Math.trunc(repeatsPerDay));
  const expectedLegCount = legsPerRun * draftRepeatsCount;
  const normalizedDwells = useMemo(() => {
    const arr: number[] = [];
    for (let i = 0; i < expectedLegCount; i += 1) {
      const legInRun = legsPerRun > 0 ? i % legsPerRun : i;
      const raw = legDwellMinutes[i] ?? legDwellMinutes[legInRun] ?? minTurnaround;
      arr.push(Math.max(minTurnaround, ceilToFiveMinutes(Math.trunc(raw))));
    }
    return arr;
  }, [expectedLegCount, legDwellMinutes, legsPerRun, minTurnaround]);

  const normalizedExtraInput = useMemo(() => {
    const arr: number[] = [];
    for (let i = 0; i < expectedLegCount; i += 1) {
      const legInRun = legsPerRun > 0 ? i % legsPerRun : i;
      arr.push(Math.max(0, Math.trunc(legExtraFlightMinutes[i] ?? legExtraFlightMinutes[legInRun] ?? 0)));
    }
    return arr;
  }, [expectedLegCount, legExtraFlightMinutes, legsPerRun]);

  const allocatedIds = useMemo(
    () =>
      allocateFlightLineIdentifiers({
        existingFlightLineId: editingFlightLine?.id ?? null,
        existingFlightNumberPrefix: flightNumberPrefix || editingFlightLine?.flightNumberPrefix || null,
        existingLegFlightNumbers:
          legFlightNumbers.length > 0
            ? legFlightNumbers
            : editingFlightLine?.legFlightNumbers ?? [],
        existingLegServiceIds: editingFlightLine?.legServiceIds ?? [],
        existingFlightLines: allEffectiveFlightLines,
        existingServices: effectiveServicesBundle.services,
        stopAirportIds,
        repeatsPerDay: draftRepeatsCount,
        airportById,
        airlineName: world.player.name,
        airlineCode: world.player.code ?? null,
      }),
    [
      airportById,
      allEffectiveFlightLines,
      draftRepeatsCount,
      editingFlightLine?.flightNumberPrefix,
      editingFlightLine?.id,
      editingFlightLine?.legFlightNumbers,
      editingFlightLine?.legServiceIds,
      effectiveServicesBundle.services,
      flightNumberPrefix,
      legFlightNumbers,
      stopAirportIds,
      world.player.code,
      world.player.name,
    ],
  );

  const firstStopSlot = stopSlots[0] ?? '';
  const baseId: AirportId = useMemo(
    () =>
      firstStopSlot.length > 0
        ? asAirportId(firstStopSlot)
        : (eligibleBaseIds[0] ?? world.player.homeAirportId),
    [eligibleBaseIds, firstStopSlot, world.player.homeAirportId],
  );
  const baseAirport = useMemo(() => airportById.get(baseId), [airportById, baseId]);
  const baseUtcOffsetMinutes = baseAirport?.utcOffsetMinutes ?? 0;
  const displayOffsetMinutes = axisTimeReference === 'base_local' ? baseUtcOffsetMinutes : 0;
  const nextBoundaryMinute = isRealtime
    ? world.simMinute
    : (planProjectionQuery.data?.nextBoundaryMinute ??
      Math.ceil(world.simMinute / MINUTES_PER_WEEK) * MINUTES_PER_WEEK);

  // Candidate tails matching Stop 1 base + selected aircraftTypeId
  const compatibleTails = useMemo(
    () =>
      effectiveTails
        .filter((tail) => tail.baseId === baseId && tail.typeId === aircraftTypeId)
        .sort((a, b) => {
          if (a.kind !== b.kind) return a.kind === 'committed' ? -1 : 1;
          return compareCodepoint(a.tailKey, b.tailKey);
        }),
    [aircraftTypeId, baseId, effectiveTails],
  );

  const tailByKey = useMemo(() => {
    const map = new Map<string, (typeof effectiveTails)[number]>();
    for (const tail of effectiveTails) map.set(tail.tailKey, tail);
    return map;
  }, [effectiveTails]);

  const assignedTails = useMemo(() => {
    const seen = new Set<string>();
    const list: (typeof effectiveTails)[number][] = [];
    for (const day of activeWeekdays) {
      const key = ownerTailKeyByWeekday[day];
      if (!key || seen.has(key)) continue;
      const tail = tailByKey.get(key);
      if (tail) {
        seen.add(key);
        list.push(tail);
      }
    }
    return list;
  }, [activeWeekdays, ownerTailKeyByWeekday, tailByKey]);

  const activeCabins = useMemo(
    () =>
      resolveFlightLineActiveCabins({
        assignedTails,
        compatibleBaseTails: compatibleTails,
        aircraftType: selectedAircraftType,
      }),
    [assignedTails, compatibleTails, selectedAircraftType],
  );

  const rawTimings = useMemo(
    () =>
      computeFlightLineTimings({
        stopAirportIds,
        aircraftType: selectedAircraftType,
        airportById,
        timeReference,
        axisTimeReference,
        departureMinute,
        legDwellMinutes: normalizedDwells,
        legExtraFlightMinutes: normalizedExtraInput,
        legFlightNumbers: allocatedIds.legFlightNumbers,
        legServiceIds: allocatedIds.legServiceIds,
        existingServices: effectiveServicesBundle.services,
        legOverrides,
        activeCabins,
        repeatsPerDay: draftRepeatsCount,
        snapToFiveMinuteGrid: true,
      }),
    [
      activeCabins,
      airportById,
      allocatedIds.legFlightNumbers,
      allocatedIds.legServiceIds,
      axisTimeReference,
      departureMinute,
      draftRepeatsCount,
      effectiveServicesBundle.services,
      legOverrides,
      normalizedDwells,
      normalizedExtraInput,
      selectedAircraftType,
      stopAirportIds,
      timeReference,
    ],
  );

  const maxRepeatsPerDay = stop1Valid ? rawTimings.maxRepeatsPerDay : 1;
  const effectiveRepeatsPerDay = Math.max(1, Math.min(draftRepeatsCount, maxRepeatsPerDay));
  const effectiveLegCount = legsPerRun * effectiveRepeatsPerDay;
  const repeatClampNotice =
    stop1Valid && draftRepeatsCount > maxRepeatsPerDay
      ? t('common:flightLine.repeatsAutoClampedNotice', {
          max: maxRepeatsPerDay,
        })
      : null;

  const timings = useMemo(() => {
    if (rawTimings.legs.length <= effectiveLegCount) {
      return rawTimings;
    }
    const slicedLegs = rawTimings.legs.slice(0, effectiveLegCount);
    const totalBlockMinutes = slicedLegs.reduce((sum, l) => sum + l.blockMinutes, 0);
    const totalDwellMinutes = slicedLegs.reduce((sum, l) => sum + l.dwellAfterArrivalMinutes, 0);
    return {
      ...rawTimings,
      legs: slicedLegs,
      runCycleMinutes: rawTimings.runCycleMinutes.slice(0, effectiveRepeatsPerDay),
      runStartOffsetsMinutes: rawTimings.runStartOffsetsMinutes.slice(0, effectiveRepeatsPerDay),
      totalBlockMinutes,
      totalDwellMinutes,
      totalCycleMinutes: totalBlockMinutes + totalDwellMinutes,
      hasPhysicalIssues: slicedLegs.some((l) => l.issues.length > 0),
    };
  }, [effectiveLegCount, effectiveRepeatsPerDay, rawTimings]);

  const dailyWaves = useMemo(() => {
    if (!stop1Valid || timings.legs.length === 0 || effectiveRepeatsPerDay <= 1 || legsPerRun <= 0) {
      return [];
    }
    const waves: {
      readonly runIndex: number;
      readonly depRefMinuteOfDay: number;
      readonly arrRefMinuteOfDay: number;
      readonly arrRefDayOffset: number;
    }[] = [];
    for (let r = 0; r < effectiveRepeatsPerDay; r += 1) {
      const runLegs = timings.legs.slice(r * legsPerRun, (r + 1) * legsPerRun);
      const first = runLegs[0];
      const last = runLegs[runLegs.length - 1];
      if (!first || !last) continue;
      waves.push({
        runIndex: r,
        depRefMinuteOfDay: first.depRefMinuteOfDay,
        arrRefMinuteOfDay: last.arrRefMinuteOfDay,
        arrRefDayOffset: last.arrRefDayOffset - first.depRefDayOffset,
      });
    }
    return waves;
  }, [effectiveRepeatsPerDay, legsPerRun, stop1Valid, timings.legs]);

  const savedDraftFares = editingFlightLine?.throughDraftFares;
  const throughOffers = useMemo(
    () =>
      deriveApexSafeThroughCandidates({
        flightLineId: allocatedIds.flightLineId,
        stopAirportIds,
        legs: timings.legs,
        existingThroughServices: effectiveServicesBundle.throughServices,
        ...(savedDraftFares ? { savedDraftFares } : {}),
        airportById,
      }),
    [
      airportById,
      allocatedIds.flightLineId,
      effectiveServicesBundle.throughServices,
      savedDraftFares,
      stopAirportIds,
      timings.legs,
    ],
  );

  const availableCashCentsStr = isRealtime
    ? (liveCashCents ?? world.player.cashCents)
    : (planProjectionQuery.data?.projectedRemainingCashCents ?? world.player.cashCents);
  const availableCashCents = parseDecimalBigInt(availableCashCentsStr);
  const selectedModelPriceCents = selectedAircraftType
    ? parseDecimalBigInt(selectedAircraftType.purchasePriceCents)
    : 0n;
  const inlineBuyBaseCompat =
    baseAirport && selectedAircraftType
      ? checkBaseAirportAircraftCompatibility(baseAirport, selectedAircraftType)
      : null;
  const inlineBuyBaseBlocked = inlineBuyBaseCompat !== null && !inlineBuyBaseCompat.compatible;
  const inlineBuyInsufficientCash =
    selectedAircraftType !== null && selectedModelPriceCents > availableCashCents;
  const inlineBuyShortfallCents = inlineBuyInsufficientCash
    ? selectedModelPriceCents - availableCashCents
    : 0n;

  const flightLineLabelByRotationId = useMemo(() => {
    const map = new Map<string, string>();
    const byId = new Map<string, string>();
    for (const fl of allEffectiveFlightLines) {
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
    for (const tail of effectiveTails) {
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
  }, [allEffectiveFlightLines, effectiveTails]);

  const draftFlightLineTemplate: FlightLineTemplate | null = useMemo(() => {
    if (!stop1Valid || !selectedAircraftType || activeWeekdays.length === 0) return null;
    const sortedDays = [...new Set(activeWeekdays)].sort((a, b) => a - b);
    const clampedExtras = timings.legs.map((l) => l.extraFlightMinutes);
    const hasNonZeroExtra = clampedExtras.some((m) => m > 0);
    return {
      id: allocatedIds.flightLineId,
      flightNumberPrefix: allocatedIds.flightNumberPrefix,
      legFlightNumbers: allocatedIds.legFlightNumbers.slice(0, effectiveLegCount),
      baseId,
      stopAirportIds: [...stopAirportIds],
      aircraftTypeId: asAircraftTypeId(selectedAircraftType.id),
      timeReference,
      departureMinute:
        ceilToFiveMinutes(floorMod(Math.trunc(departureMinute), MINUTES_PER_DAY)) % MINUTES_PER_DAY,
      legDwellMinutes: normalizedDwells.slice(0, effectiveLegCount),
      ...(hasNonZeroExtra ? { legExtraFlightMinutes: clampedExtras } : {}),
      ...(effectiveRepeatsPerDay > 1 ? { repeatsPerDay: effectiveRepeatsPerDay } : {}),
      activeWeekdays: sortedDays,
      legServiceIds: allocatedIds.legServiceIds.slice(0, effectiveLegCount),
      ...(timings.legs[0]?.activeCabinFaresCents !== undefined
        ? { cabinFaresCents: timings.legs[0].activeCabinFaresCents }
        : {}),
      throughDraftFares: throughOffers
        .filter((o) => o.detourValid)
        .map((o) => ({
          chainKey: o.chainKey,
          throughServiceId: o.throughServiceId,
          legServiceIds: [...o.serviceIds],
          fareCents: o.fareCents,
          ...(o.cabinFaresCents !== undefined ? { cabinFaresCents: o.cabinFaresCents } : {}),
          enabled: o.enabled,
        })),
    };
  }, [
    activeWeekdays,
    allocatedIds.flightLineId,
    allocatedIds.flightNumberPrefix,
    allocatedIds.legFlightNumbers,
    allocatedIds.legServiceIds,
    baseId,
    departureMinute,
    effectiveLegCount,
    effectiveRepeatsPerDay,
    normalizedDwells,
    selectedAircraftType,
    stop1Valid,
    stopAirportIds,
    throughOffers,
    timeReference,
    timings.legs,
  ]);

  // Evaluate feasibility for every compatible tail
  const feasibilityByTailKey = useMemo(() => {
    const map = new Map<string, ReturnType<typeof evaluateTailForFlightLine>>();
    if (!draftFlightLineTemplate) return map;
    for (const tail of compatibleTails) {
      const alreadyOnThisTail = draftFlightLineTemplate.activeWeekdays.filter(
        (d) => ownerTailKeyByWeekday[d] === tail.tailKey,
      );
      map.set(
        tail.tailKey,
        evaluateTailForFlightLine({
          tail,
          flightLine: draftFlightLineTemplate,
          legs: timings.legs,
          totalCycleMinutes: timings.totalCycleMinutes,
          selectedWeekdaysOnThisTail: alreadyOnThisTail,
          aircraftType: selectedAircraftType,
          airportById,
          serviceById,
          flightLineLabelByRotationId,
          nextBoundaryMinute,
          clockMode: worldClockMode,
        }),
      );
    }
    return map;
  }, [
    airportById,
    compatibleTails,
    draftFlightLineTemplate,
    flightLineLabelByRotationId,
    nextBoundaryMinute,
    ownerTailKeyByWeekday,
    selectedAircraftType,
    serviceById,
    timings.legs,
    timings.totalCycleMinutes,
    worldClockMode,
  ]);

  // Active Ghost Overlay tail ONLY when player explicitly hovers a tail row or pins it
  const activeGhostTailKey = hoveredTailKey ?? pinnedTailKey;
  const activeGhostTail = activeGhostTailKey ? (tailByKey.get(activeGhostTailKey) ?? null) : null;

  const ghostBars = useMemo(() => {
    if (!activeGhostTail) return [];
    return buildCandidateTailGhostLayer({
      tail: activeGhostTail,
      excludeFlightLineId: allocatedIds.flightLineId,
      excludeLegServiceIds: allocatedIds.legServiceIds,
      aircraftType: selectedAircraftType,
      airportById,
      serviceById,
      displayOffsetMinutes,
      currentSimMinute: world.simMinute,
      clockMode: worldClockMode,
    });
  }, [
    activeGhostTail,
    airportById,
    allocatedIds.flightLineId,
    allocatedIds.legServiceIds,
    displayOffsetMinutes,
    selectedAircraftType,
    serviceById,
    world.simMinute,
    worldClockMode,
  ]);

  // Build Main Gantt primary bars with non-overlapping sub-lane groups (>24h carry-in vs. outbound)
  // across all individually editable daily runs (P1-1.7a: timings.legs already spans all R runs).
  const mainGanttPrimaryBars: readonly PrimaryGanttBar[] = useMemo(() => {
    if (!draftFlightLineTemplate) return [];
    const bars: PrimaryGanttBar[] = [];

    for (const day of draftFlightLineTemplate.activeWeekdays) {
      const ownerKey = ownerTailKeyByWeekday[day] ?? null;
      const ownerTail = ownerKey ? tailByKey.get(ownerKey) : null;
      const depUtc = computeFlightLineCycleUtcDeparture({
        weekdayIndex: day,
        departureMinute: draftFlightLineTemplate.departureMinute,
        timeReference: draftFlightLineTemplate.timeReference,
        baseUtcOffsetMinutes,
      });

      const ownerFeas = ownerKey ? feasibilityByTailKey.get(ownerKey)?.byWeekday[day] : null;
      const isAssignedConflict = Boolean(ownerTail && ownerFeas && !ownerFeas.fits);
      const isHoveredBlockedDayConflict =
        hoveredBlockedDay !== null && hoveredBlockedDay.dayIndex === day;

      const style: PrimaryGanttBar['style'] =
        isAssignedConflict || isHoveredBlockedDayConflict
          ? 'conflict'
          : ownerTail
            ? ownerTail.kind === 'planned'
              ? 'planned'
              : 'assigned'
            : 'unassigned';

      const cycleDepDisplayMinOfDay = floorMod(depUtc + displayOffsetMinutes, MINUTES_PER_DAY);

      for (const leg of timings.legs) {
        const legStartUtc = depUtc + leg.depOffsetMinutes;
        const legEndUtc = depUtc + leg.arrOffsetMinutes;
        const shiftedStart = floorMod(legStartUtc + displayOffsetMinutes, MINUTES_PER_WEEK);
        const duration = Math.max(1, legEndUtc - legStartUtc);
        const segs =
          shiftedStart + duration <= MINUTES_PER_WEEK
            ? [[shiftedStart, shiftedStart + duration]]
            : [
                [shiftedStart, MINUTES_PER_WEEK],
                [0, shiftedStart + duration - MINUTES_PER_WEEK],
              ];
        let elapsedWithinLeg = 0;
        let part = 0;
        for (const seg of segs) {
          const s0 = seg[0];
          const s1 = seg[1];
          if (s0 === undefined || s1 === undefined) continue;
          let cursor = s0;
          while (cursor < s1) {
            const dIdx = Math.floor(cursor / MINUTES_PER_DAY);
            const sliceEnd = Math.min(s1, (dIdx + 1) * MINUTES_PER_DAY);
            const sliceDur = sliceEnd - cursor;
            const cycleDayShift = Math.floor(
              (cycleDepDisplayMinOfDay + leg.depOffsetMinutes + elapsedWithinLeg) /
                MINUTES_PER_DAY,
            );
            const laneGroup = 10 - cycleDayShift;
            bars.push({
              id: `fl-bar-d${String(day)}-r${String(leg.runIndex)}-l${String(leg.legIndex)}-p${String(part)}`,
              dayIndex: dIdx,
              startMinOfDay: cursor - dIdx * MINUTES_PER_DAY,
              endMinOfDay: sliceEnd - dIdx * MINUTES_PER_DAY,
              label: `${leg.flightNumber} ${leg.originIata}→${leg.destinationIata}`,
              sublabel: ownerTail ? ownerTail.label : t('common:flightLine.noPlaneShort'),
              style,
              laneGroup,
            });
            cursor = sliceEnd;
            elapsedWithinLeg += sliceDur;
            part += 1;
          }
        }
      }
    }
    return bars;
  }, [
    baseUtcOffsetMinutes,
    displayOffsetMinutes,
    draftFlightLineTemplate,
    feasibilityByTailKey,
    hoveredBlockedDay,
    ownerTailKeyByWeekday,
    t,
    tailByKey,
    timings.legs,
  ]);

  const fallbackQueueRevision = Math.max(
    planProjectionQuery.data?.planQueueRevision ?? 0,
    world.planQueueRevision ?? 0,
  );
  const effectiveQueueRevision = useTrackedPlanQueueRevision(
    world.worldId,
    world.stateVersion,
    fallbackQueueRevision,
  );

  // Compile submission plan (used for both live forecast & save)
  const compiledPlan = useMemo(() => {
    if (!draftFlightLineTemplate) return null;
    return compileFlightLineSubmissionPlan({
      flightLine: draftFlightLineTemplate,
      previousFlightLine: editingFlightLine,
      legs: timings.legs,
      throughOffers,
      allTails: effectiveTails,
      ownerTailKeyByWeekday,
      pendingPlans,
      existingThroughServices: effectiveServicesBundle.throughServices,
      baseUtcOffsetMinutes,
      nextBoundaryMinute,
      worldId: world.worldId,
      airlineId: world.playerAirlineId,
      expectedVersion: world.stateVersion,
      batchTag: `fl-${String(draftFlightLineTemplate.id).toLowerCase()}-v${String(world.stateVersion)}-q${String(effectiveQueueRevision)}`,
      clockMode: worldClockMode,
    });
  }, [
    baseUtcOffsetMinutes,
    draftFlightLineTemplate,
    editingFlightLine,
    effectiveQueueRevision,
    effectiveServicesBundle.throughServices,
    effectiveTails,
    nextBoundaryMinute,
    ownerTailKeyByWeekday,
    pendingPlans,
    throughOffers,
    timings.legs,
    world.playerAirlineId,
    world.stateVersion,
    world.worldId,
    worldClockMode,
  ]);

  // Debounced live non-mutating forecast whenever draft is valid, projection is synced, and no mutation is in flight
  const forecastKey = useMemo(
    () => (compiledPlan ? JSON.stringify(compiledPlan) : ''),
    [compiledPlan],
  );
  const projectionRevision = planProjectionQuery.data?.planQueueRevision;
  const isProjectionSynced =
    isRealtime ||
    (!planProjectionQuery.isPending &&
      !planProjectionQuery.isFetching &&
      (projectionRevision === undefined || projectionRevision >= effectiveQueueRevision));
  const isForecastBlocked =
    !open ||
    isSubmitting ||
    isBuyingInline ||
    hasInFlightCommandMutation ||
    !isProjectionSynced;

  useEffect(() => {
    abortLiveForecast();
    if (isForecastBlocked || !compiledPlan) {
      return;
    }
    const controller = new AbortController();
    forecastAbortRef.current = controller;
    const timer = window.setTimeout(() => {
      forecastTimerRef.current = null;
      if (controller.signal.aborted) {
        return;
      }
      const amendBatches = isRealtime
        ? []
        : compiledPlan.amendItems.map((item) => ({
            batchId: item.batchId,
            batch: item.batch,
          }));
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
          ...(compiledPlan.trailingBatch ? { batch: compiledPlan.trailingBatch } : {}),
          ...(amendBatches.length > 0 ? { amendBatches } : {}),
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

  const markDirty = () => {
    setFlightLineEditorDirty(true);
    setSubmitError(null);
  };

  // Handlers
  const handleSelectBase = (nextBaseStr: string) => {
    const nextBase = asAirportId(nextBaseStr);
    if (!eligibleBaseSet.has(nextBase) || nextBase === stopSlots[0]) return;
    markDirty();
    setInlineBuyNotice(null);
    const rest = stopSlots.slice(1).filter((id) => id !== nextBase);
    const nextSlots = rest.length > 0 ? [nextBase, ...rest] : [nextBase, ''];
    setStopSlots(nextSlots);
    const hadAssigned = Object.values(ownerTailKeyByWeekday).some(Boolean);
    if (hadAssigned) {
      setOwnerTailKeyByWeekday({});
      setModelChangeNotice(t('common:flightLine.baseChangedUnassignedNotice'));
    }
  };

  const handleChangeStop = (idx: number, nextAirportStr: string) => {
    markDirty();
    const nextSlots = [...stopSlots];
    nextSlots[idx] = nextAirportStr;
    setStopSlots(nextSlots);
  };

  const handleAddStop = () => {
    if (stopSlots.length >= 5) return;
    markDirty();
    setStopSlots([...stopSlots, '']);
  };

  const handleRemoveStop = (idx: number) => {
    if (idx === 0 || stopSlots.length <= 2) return;
    markDirty();
    setStopSlots(stopSlots.filter((_, i) => i !== idx));
  };

  const handlePickChainOnMap = () => {
    startMapPick({
      mode: 'stop_chain',
      title: t('common:flightLine.mapPickTitle'),
      instruction: t('common:flightLine.mapPickInstruction'),
      initialSelectedIds: filledStopAirportIds.length > 0 ? filledStopAirportIds : [baseId],
      minCount: 2,
      maxCount: 5,
      lockFirstStop: true,
      loopPattern: 'out_and_back',
      onConfirm: (picked) => {
        if (picked.length >= 2) {
          markDirty();
          setStopSlots([...picked]);
        }
      },
    });
  };

  const handleSelectModel = (nextTypeId: string) => {
    setModelPopoverOpen(false);
    if (nextTypeId === aircraftTypeId) return;
    markDirty();
    setInlineBuyNotice(null);
    const prevAssignedKeys = new Set(
      Object.values(ownerTailKeyByWeekday).filter((k): k is string => Boolean(k)),
    );
    const nextModel = aircraftTypeById.get(nextTypeId);
    setAircraftTypeId(nextTypeId);
    if (nextModel) {
      const nextMinTurn = getScheduledMinTurnaroundMinutes(nextModel);
      setLegDwellMinutes((prev) =>
        prev.map((d) => Math.max(nextMinTurn, ceilToFiveMinutes(Math.trunc(d)))),
      );
      setLegExtraFlightMinutes((prev) => prev.map(() => 0));
    }
    if (prevAssignedKeys.size > 0) {
      let cleared = 0;
      const nextOwners: Record<number, string | null> = {};
      for (const [dayStr, key] of Object.entries(ownerTailKeyByWeekday)) {
        const day = Number(dayStr);
        const tail = key ? tailByKey.get(key) : null;
        if (tail && tail.typeId === nextTypeId) {
          nextOwners[day] = key;
        } else {
          if (key) cleared += 1;
          nextOwners[day] = null;
        }
      }
      setOwnerTailKeyByWeekday(nextOwners);
      if (cleared > 0) {
        setModelChangeNotice(
          t('common:flightLine.modelChangedUnassignedNotice', { count: cleared }),
        );
      }
    }
    if (pinnedTailKey && tailByKey.get(pinnedTailKey)?.typeId !== nextTypeId) {
      setPinnedTailKey(null);
    }
    setHoveredBlockedDay(null);
  };

  const handleInlineBuyAircraft = async () => {
    if (
      !selectedAircraftType ||
      inlineBuyBaseBlocked ||
      inlineBuyInsufficientCash ||
      isBuyingInline ||
      isSubmitting
    ) {
      return;
    }
    abortLiveForecast();
    setIsBuyingInline(true);
    setSubmitError(null);
    setInlineBuyNotice(null);
    const liveExpectedVersion = isRealtime
      ? resolveLiveExpectedVersion(world.worldId, world.stateVersion)
      : world.stateVersion;
    const nonce = nextFlightLineBatchNonce();
    const buyRef = `buy-${String(liveExpectedVersion)}-${nonce}`;
    const baseIata = baseAirport?.iataCode ?? String(baseId);
    const expectedQueueRevision = isRealtime
      ? undefined
      : getTrackedPlanQueueRevision(
          queryClient,
          world.worldId,
          world.stateVersion,
          effectiveQueueRevision,
        );
    try {
      await submitBatch.mutateAsync({
        batch: {
          id: asBatchId(`batch-fl-buy-${String(liveExpectedVersion)}-${nonce}`),
          commands: [
            {
              id: asCommandId(`cmd-fl-buy-${String(liveExpectedVersion)}-${nonce}`),
              worldId: world.worldId,
              airlineId: world.playerAirlineId,
              expectedVersion: liveExpectedVersion,
              command: {
                kind: 'BuyAircraft',
                ref: buyRef,
                typeId: selectedAircraftType.id,
                baseId,
              },
            },
          ],
        },
        ...(expectedQueueRevision !== undefined ? { expectedQueueRevision } : {}),
        label: t('common:queuedPlans.cmdBuyAircraft', {
          model: selectedAircraftType.name,
          base: baseIata,
        }),
      });
      setInlineBuyNotice(
        isRealtime
          ? t('common:realtime.flightLine.inlineBuyImmediateNotice', {
              model: selectedAircraftType.name,
              base: baseIata,
            })
          : t('common:flightLine.inlineBuyQueuedNotice', {
              ref: buyRef,
              model: selectedAircraftType.name,
              base: baseIata,
            }),
      );
    } catch (err) {
      if (err instanceof ApiClientError) {
        setSubmitError(translateApiError(t, err.toEnvelopeError(), locale));
      } else {
        setSubmitError(err instanceof Error ? err.message : t('errors:INTERNAL_ERROR'));
      }
    } finally {
      setIsBuyingInline(false);
    }
  };

  const handleToggleActiveWeekday = (day: number) => {
    markDirty();
    const exists = activeWeekdays.includes(day);
    if (exists) {
      setActiveWeekdays(activeWeekdays.filter((d) => d !== day));
      setOwnerTailKeyByWeekday((prev) => {
        const next: Record<number, string | null> = {};
        for (const [k, v] of Object.entries(prev)) {
          const d = Number(k);
          if (d !== day) next[d] = v;
        }
        return next;
      });
    } else {
      setActiveWeekdays([...activeWeekdays, day].sort((a, b) => a - b));
    }
  };

  const handleApplyWeekdayPreset = (days: readonly number[]) => {
    markDirty();
    const sorted = [...days].sort((a, b) => a - b);
    const set = new Set(sorted);
    setActiveWeekdays(sorted);
    setOwnerTailKeyByWeekday((prev) => {
      const next: Record<number, string | null> = {};
      for (const [k, v] of Object.entries(prev)) {
        const d = Number(k);
        if (set.has(d)) next[d] = v;
      }
      return next;
    });
  };

  const handleNudgeDeparture = (deltaMin: number) => {
    markDirty();
    const snappedCur =
      ceilToFiveMinutes(floorMod(Math.trunc(departureMinute), MINUTES_PER_DAY)) % MINUTES_PER_DAY;
    const curHour = Math.floor(snappedCur / 60);
    const curMin = snappedCur % 60;
    const nudged = nudgeLocalTime(curHour, curMin, deltaMin);
    setDepartureMinute(ceilToFiveMinutes(nudged.hour * 60 + nudged.minute) % MINUTES_PER_DAY);
  };

  const handleIncrementRepeats = () => {
    const nextRepeats = Math.min(maxRepeatsPerDay, effectiveRepeatsPerDay + 1);
    if (nextRepeats <= effectiveRepeatsPerDay) return;
    markDirty();
    const newTotalLegs = legsPerRun * nextRepeats;
    // Initialize newly appended Run rows from Run 1's dwells, extras, cabin fares, and boarding caps,
    // while preserving any previously drafted Run 2..R edits in this modal session.
    setLegDwellMinutes((prev) => {
      const next = [...prev];
      for (let i = 0; i < newTotalLegs; i += 1) {
        if (next[i] === undefined) {
          const legInRun = legsPerRun > 0 ? i % legsPerRun : i;
          next[i] = normalizedDwells[legInRun] ?? minTurnaround;
        }
      }
      return next;
    });
    setLegExtraFlightMinutes((prev) => {
      const next = [...prev];
      for (let i = 0; i < newTotalLegs; i += 1) {
        if (next[i] === undefined) {
          const legInRun = legsPerRun > 0 ? i % legsPerRun : i;
          next[i] = timings.legs[legInRun]?.extraFlightMinutes ?? 0;
        }
      }
      return next;
    });
    setLegOverrides((prev) => {
      const next = { ...prev };
      for (let i = legsPerRun * effectiveRepeatsPerDay; i < newTotalLegs; i += 1) {
        if (next[i] !== undefined) continue;
        const legInRun = legsPerRun > 0 ? i % legsPerRun : i;
        const run1Leg = timings.legs[legInRun];
        if (!run1Leg) continue;
        next[i] = {
          fareDollars: run1Leg.cabinFareDollars.economy,
          cabinFareDollars: { ...run1Leg.cabinFareDollars },
          maxBoardedPassengers: run1Leg.maxBoardedPassengers,
        };
      }
      return next;
    });
    setRepeatsPerDay(nextRepeats);
  };

  const handleLegDepChange = (legIdx: number, nextMinuteOfDay: number) => {
    if (!Number.isFinite(nextMinuteOfDay)) return;
    markDirty();
    const res = applyFlightLineLegDepEdit({
      legIndex: legIdx,
      targetMinuteOfDay: nextMinuteOfDay,
      inputTimeMode,
      timeReference,
      axisTimeReference,
      baseUtcOffsetMinutes,
      departureMinute,
      legDwellMinutes: normalizedDwells,
      legs: timings.legs,
      minTurnaroundMinutes: minTurnaround,
      cascadeDwells,
      snapToFiveMinuteGrid: true,
    });
    setDepartureMinute(res.departureMinute);
    setLegDwellMinutes([...res.legDwellMinutes]);
  };

  const handleLegArrChange = (legIdx: number, nextMinuteOfDay: number) => {
    if (!Number.isFinite(nextMinuteOfDay)) return;
    markDirty();
    const res = applyFlightLineLegArrEdit({
      legIndex: legIdx,
      targetMinuteOfDay: nextMinuteOfDay,
      inputTimeMode,
      legExtraFlightMinutes: timings.legs.map((l) => l.extraFlightMinutes),
      legDwellMinutes: normalizedDwells,
      legs: timings.legs,
      minTurnaroundMinutes: minTurnaround,
      cascadeDwells,
      snapToFiveMinuteGrid: true,
    });
    setLegExtraFlightMinutes([...res.legExtraFlightMinutes]);
    setLegDwellMinutes([...res.legDwellMinutes]);
  };

  const handleResetLegExtra = (legIdx: number) => {
    const leg = timings.legs[legIdx];
    if (!leg || leg.extraFlightMinutes <= leg.minExtraFlightMinutes) return;
    markDirty();
    const deltaReduced = leg.extraFlightMinutes - leg.minExtraFlightMinutes;
    const nextExtras = timings.legs.map((l, idx) =>
      idx === legIdx ? leg.minExtraFlightMinutes : l.extraFlightMinutes,
    );
    setLegExtraFlightMinutes(nextExtras);
    if (!cascadeDwells) {
      setLegDwellMinutes((prev) => {
        const next = Array.from({ length: expectedLegCount }, (_, i) => prev[i] ?? minTurnaround);
        next[legIdx] = Math.min(2880, (next[legIdx] ?? minTurnaround) + deltaReduced);
        return next;
      });
    }
  };

  const handleDwellChange = (legIdx: number, nextDwell: number) => {
    markDirty();
    const snapped = ceilToFiveMinutes(Math.trunc(nextDwell || minTurnaround));
    const clamped = Math.max(minTurnaround, Math.min(2880, snapped));
    setLegDwellMinutes((prev) => {
      const next = Array.from({ length: expectedLegCount }, (_, i) => prev[i] ?? minTurnaround);
      const prevVal = next[legIdx] ?? minTurnaround;
      const delta = clamped - prevVal;
      next[legIdx] = clamped;
      if (!cascadeDwells && legIdx + 1 < next.length && delta !== 0) {
        next[legIdx + 1] = Math.max(
          minTurnaround,
          ceilToFiveMinutes((next[legIdx + 1] ?? minTurnaround) - delta),
        );
      }
      return next;
    });
  };

  const handleToggleDayTailAssignment = (tailKey: string, day: number) => {
    markDirty();
    setHoveredBlockedDay(null);
    setOwnerTailKeyByWeekday((prev) => ({
      ...prev,
      [day]: prev[day] === tailKey ? null : tailKey,
    }));
  };

  const handleAssignAllFitDays = (tailKey: string) => {
    const tail = tailByKey.get(tailKey);
    if (!tail || !draftFlightLineTemplate) return;
    const unassignedDays = draftFlightLineTemplate.activeWeekdays.filter(
      (d) => !ownerTailKeyByWeekday[d],
    );
    const alreadyOnThisTail = draftFlightLineTemplate.activeWeekdays.filter(
      (d) => ownerTailKeyByWeekday[d] === tailKey,
    );
    const added = computeGreedyAssignAllFitDays({
      tail,
      flightLine: draftFlightLineTemplate,
      legs: timings.legs,
      totalCycleMinutes: timings.totalCycleMinutes,
      candidateWeekdays: unassignedDays,
      alreadySelectedOnThisTail: alreadyOnThisTail,
      aircraftType: selectedAircraftType,
      airportById,
      serviceById,
      nextBoundaryMinute,
      clockMode: worldClockMode,
    });
    if (added.length === 0) return;
    markDirty();
    setHoveredBlockedDay(null);
    setOwnerTailKeyByWeekday((prev) => {
      const next = { ...prev };
      for (const d of added) next[d] = tailKey;
      return next;
    });
  };

  const handleSave = async () => {
    if (!compiledPlan || !draftFlightLineTemplate) return;
    abortLiveForecast();
    setIsSubmitting(true);
    setSubmitError(null);
    const liveExpectedVersion = isRealtime
      ? resolveLiveExpectedVersion(world.worldId, world.stateVersion)
      : world.stateVersion;
    let currentQueueRevision = getTrackedPlanQueueRevision(
      queryClient,
      world.worldId,
      world.stateVersion,
      effectiveQueueRevision,
    );
    const submitPlan = compileFlightLineSubmissionPlan({
      flightLine: draftFlightLineTemplate,
      previousFlightLine: editingFlightLine,
      legs: timings.legs,
      throughOffers,
      allTails: effectiveTails,
      ownerTailKeyByWeekday,
      pendingPlans: isRealtime ? [] : pendingPlans,
      existingThroughServices: effectiveServicesBundle.throughServices,
      baseUtcOffsetMinutes,
      nextBoundaryMinute,
      worldId: world.worldId,
      airlineId: world.playerAirlineId,
      expectedVersion: liveExpectedVersion,
      batchTag: `fl-${String(draftFlightLineTemplate.id).toLowerCase()}-v${String(liveExpectedVersion)}-q${String(currentQueueRevision)}-${nextFlightLineBatchNonce()}`,
      clockMode: worldClockMode,
    });
    let mutatedAny = false;
    try {
      if (!isRealtime) {
        for (const item of submitPlan.amendItems) {
          const res = await amendBatch.mutateAsync({
            batchId: item.batchId,
            payload: {
              expectedWorldVersion: world.stateVersion,
              expectedQueueRevision: currentQueueRevision,
              expectedPlanRevision: item.expectedPlanRevision,
              ...(item.label !== null ? { label: item.label } : {}),
              batch: item.batch,
            },
            invalidateOnSuccess: false,
          });
          currentQueueRevision = res.planQueueRevision;
          mutatedAny = true;
        }
      }
      if (submitPlan.trailingBatch) {
        const res = await submitBatch.mutateAsync({
          batch: submitPlan.trailingBatch,
          ...(!isRealtime ? { expectedQueueRevision: currentQueueRevision } : {}),
          label: `${draftFlightLineTemplate.flightNumberPrefix} (${timings.legs[0]?.originIata ?? ''}↔${timings.legs[Math.max(0, stopAirportIds.length - 2)]?.destinationIata ?? ''})`,
          invalidateOnSuccess: false,
        });
        if (res.planQueueRevision !== undefined) {
          currentQueueRevision = res.planQueueRevision;
        }
        mutatedAny = true;
      }
      if (mutatedAny) {
        await invalidateWorldQueries(queryClient, world.worldId);
      }
      setFlightLineEditorDirty(false);
      onClose();
    } catch (err) {
      if (mutatedAny) {
        await invalidateWorldQueries(queryClient, world.worldId);
      }
      if (err instanceof ApiClientError) {
        setSubmitError(translateApiError(t, err.toEnvelopeError(), locale));
      } else {
        setSubmitError(err instanceof Error ? err.message : t('errors:INTERNAL_ERROR'));
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDelete = async () => {
    if (!editingFlightLine) return;
    abortLiveForecast();
    setIsSubmitting(true);
    setSubmitError(null);
    const liveExpectedVersion = isRealtime
      ? resolveLiveExpectedVersion(world.worldId, world.stateVersion)
      : world.stateVersion;
    let currentQueueRevision = getTrackedPlanQueueRevision(
      queryClient,
      world.worldId,
      world.stateVersion,
      effectiveQueueRevision,
    );
    const delPlan = compileDeleteFlightLineSubmissionPlan({
      flightLine: editingFlightLine,
      isPersisted: isEditingPersisted,
      otherFlightLines: persistedFlightLines,
      allTails: effectiveTails,
      pendingPlans: isRealtime ? [] : pendingPlans,
      existingThroughServices: effectiveServicesBundle.throughServices,
      nextBoundaryMinute,
      worldId: world.worldId,
      airlineId: world.playerAirlineId,
      expectedVersion: liveExpectedVersion,
      batchTag: `delfl-${String(editingFlightLine.id).toLowerCase()}-v${String(liveExpectedVersion)}-q${String(currentQueueRevision)}-${nextFlightLineBatchNonce()}`,
      clockMode: worldClockMode,
    });
    let mutatedAny = false;
    try {
      if (!isRealtime) {
        for (const item of delPlan.amendItems) {
          const res = await amendBatch.mutateAsync({
            batchId: item.batchId,
            payload: {
              expectedWorldVersion: world.stateVersion,
              expectedQueueRevision: currentQueueRevision,
              expectedPlanRevision: item.expectedPlanRevision,
              ...(item.label !== null ? { label: item.label } : {}),
              batch: item.batch,
            },
            invalidateOnSuccess: false,
          });
          currentQueueRevision = res.planQueueRevision;
          mutatedAny = true;
        }
      }
      if (delPlan.trailingBatch) {
        const res = await submitBatch.mutateAsync({
          batch: delPlan.trailingBatch,
          ...(!isRealtime ? { expectedQueueRevision: currentQueueRevision } : {}),
          label: `Delete ${editingFlightLine.flightNumberPrefix}`,
          invalidateOnSuccess: false,
        });
        if (res.planQueueRevision !== undefined) {
          currentQueueRevision = res.planQueueRevision;
        }
        mutatedAny = true;
      }
      if (mutatedAny) {
        await invalidateWorldQueries(queryClient, world.worldId);
      }
      setFlightLineEditorDirty(false);
      onClose();
    } catch (err) {
      if (mutatedAny) {
        await invalidateWorldQueries(queryClient, world.worldId);
      }
      if (err instanceof ApiClientError) {
        setSubmitError(translateApiError(t, err.toEnvelopeError(), locale));
      } else {
        setSubmitError(err instanceof Error ? err.message : t('errors:INTERNAL_ERROR'));
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  // Models stationed/planned at Stop 1 + full searchable catalog for inline model popover
  const stationedModelCounts = useMemo(() => {
    const counts = new Map<string, { owned: number; planned: number }>();
    for (const tail of effectiveTails) {
      if (tail.baseId !== baseId) continue;
      const cur = counts.get(tail.typeId) ?? { owned: 0, planned: 0 };
      if (tail.kind === 'committed') cur.owned += 1;
      else cur.planned += 1;
      counts.set(tail.typeId, cur);
    }
    return counts;
  }, [baseId, effectiveTails]);

  const stationedModels = useMemo(() => {
    return aircraftTypes
      .filter((at) => {
        const c = stationedModelCounts.get(at.id);
        return c !== undefined && c.owned + c.planned > 0;
      })
      .sort((a, b) => compareCodepoint(a.name, b.name));
  }, [aircraftTypes, stationedModelCounts]);

  const evaluateModelRouteCompat = useCallback(
    (model: AircraftTypeFixture) => {
      if (!stop1Valid) {
        if (baseAirport) {
          const baseCheck = checkBaseAirportAircraftCompatibility(baseAirport, model);
          if (!baseCheck.compatible) {
            const kind =
              baseCheck.reason === 'HIGH_PLATEAU_UNCERTIFIED'
                ? 'HIGH_PLATEAU_UNCERTIFIED'
                : baseCheck.reason === 'ZERO_AIRPORT_CAPACITY'
                  ? 'ZERO_SLOTS'
                  : 'RUNWAY_TOO_SHORT';
            return {
              worstIssue: {
                kind,
                severity: 'error' as const,
                airportCode: baseAirport.iataCode,
                airportName: baseAirport.name,
                elevationMeters: baseAirport.elevationMeters,
                runwayMeters: baseAirport.longestRunwayMeters,
                requiredRunwayMeters: baseCheck.requiredRunwayMeters,
              } satisfies LegCompatibilityIssue,
              totalCycle: 0,
            };
          }
        }
        return { worstIssue: null as LegCompatibilityIssue | null, totalCycle: 0 };
      }
      let worstIssue: LegCompatibilityIssue | null = null;
      let totalBlock = 0;
      for (let i = 0; i + 1 < stopAirportIds.length; i += 1) {
        const stopA = stopAirportIds[i];
        const stopB = stopAirportIds[i + 1];
        const a = stopA ? airportById.get(stopA) : undefined;
        const b = stopB ? airportById.get(stopB) : undefined;
        if (!a || !b) continue;
        const dist = estimateDistanceMeters(a, b);
        totalBlock += ceilToFiveMinutes(estimateBlockMinutes(dist, model.cruiseKmh)) * 2;
        const outCheck = validateLegPhysicalCompatibility({
          origin: a,
          destination: b,
          aircraftType: model,
          distanceMeters: dist,
        });
        const inCheck = validateLegPhysicalCompatibility({
          origin: b,
          destination: a,
          aircraftType: model,
          distanceMeters: dist,
        });
        for (const iss of outCheck.issues) {
          worstIssue = pickHighestPriorityCompatibilityIssue(worstIssue, iss);
        }
        for (const iss of inCheck.issues) {
          worstIssue = pickHighestPriorityCompatibilityIssue(worstIssue, iss);
        }
      }
      return {
        worstIssue,
        totalCycle: totalBlock + getScheduledMinTurnaroundMinutes(model) * expectedLegCount,
      };
    },
    [airportById, baseAirport, expectedLegCount, stop1Valid, stopAirportIds],
  );

  const evaluatedFilteredModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    const list = aircraftTypes.filter((at) => {
      if (!q) return true;
      return (
        at.name.toLowerCase().includes(q) ||
        at.modelCode.toLowerCase().includes(q) ||
        at.manufacturer.toLowerCase().includes(q) ||
        (at.icaoTypeCode?.toLowerCase().includes(q) ?? false) ||
        at.id.toLowerCase().includes(q)
      );
    });
    const entries = list.map((model) => {
      const counts = stationedModelCounts.get(model.id);
      const stationedCount = counts ? counts.owned + counts.planned : 0;
      const compat = evaluateModelRouteCompat(model);
      const isHardIncompatible =
        compat.worstIssue !== null && compat.worstIssue.severity !== 'warning';
      const isCapped = compat.worstIssue !== null && compat.worstIssue.severity === 'warning';
      // Tier 0: stationed & compatible/capped; Tier 1: catalog compatible/capped; Tier 2: hard-incompatible at bottom
      const sortTier = isHardIncompatible ? 2 : stationedCount > 0 ? 0 : 1;
      return {
        model,
        counts,
        stationedCount,
        compat,
        isHardIncompatible,
        isCapped,
        sortTier,
      };
    });
    entries.sort((a, b) => {
      if (a.sortTier !== b.sortTier) return a.sortTier - b.sortTier;
      if (a.sortTier === 0 && a.stationedCount !== b.stationedCount) {
        return b.stationedCount - a.stationedCount;
      }
      return compareCodepoint(a.model.name, b.model.name);
    });
    return entries;
  }, [aircraftTypes, evaluateModelRouteCompat, modelSearch, stationedModelCounts]);

  const assignedCycleCount = activeWeekdays.filter((d) => Boolean(ownerTailKeyByWeekday[d])).length;
  const symmetricChainLabel = filledStopAirportIds
    .map((id) => airportById.get(id)?.iataCode ?? String(id))
    .join(' ↔ ');
  const refAxisFullLabel =
    axisTimeReference === 'utc'
      ? 'UTC'
      : `${baseAirport?.iataCode ?? String(baseId)} (${formatUtcOffsetLabel(baseUtcOffsetMinutes)})`;

  const highestActiveLegIssue = useMemo<LegCompatibilityIssue | null>(() => {
    let worst: LegCompatibilityIssue | null = null;
    for (const leg of timings.legs) {
      for (const iss of leg.issues) {
        worst = pickHighestPriorityCompatibilityIssue(worst, iss);
      }
    }
    return worst;
  }, [timings.legs]);

  const canSave =
    step2Valid &&
    activeWeekdays.length > 0 &&
    !timings.hasPhysicalIssues &&
    !isSubmitting &&
    !isBuyingInline &&
    compiledPlan !== null;

  const inlineBuyTooltip = selectedAircraftType
    ? t('common:flightLine.inlineBuyButtonTooltip', {
        model: selectedAircraftType.name,
        base: baseAirport?.iataCode ?? String(baseId),
        price: formatDecimalCentsString(selectedAircraftType.purchasePriceCents, locale),
      })
    : undefined;

  const selectedModelCompat = selectedAircraftType
    ? {
        ...evaluateModelRouteCompat(selectedAircraftType),
        // Reflect active per-leg caps in the trigger icon so Auto-Cap clears warning icons live
        worstIssue: stop1Valid ? highestActiveLegIssue : null,
      }
    : null;
  const selectedModelCounts = selectedAircraftType
    ? stationedModelCounts.get(selectedAircraftType.id)
    : undefined;
  const selectedModelStationedTotal =
    (selectedModelCounts?.owned ?? 0) + (selectedModelCounts?.planned ?? 0);
  const selectedModelUnownedUnaffordable =
    selectedAircraftType !== null &&
    selectedModelStationedTotal === 0 &&
    selectedModelPriceCents > availableCashCents;

  return (
    <GameDialog
      open={open}
      suspendedForMapPick={suspendedForMapPick}
      titleId="flight-line-editor-title"
      testId="flight-line-editor-modal"
      maxWidthClass="max-w-[1256px]"
      panelHeightClass="h-[min(95vh,880px)]"
      overlayPaddingClass="items-start px-3 py-2"
      verticalAlign="top"
      onClose={onClose}
    >
      <div
        data-testid="fl-console-root"
        className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden"
      >
        {/* Compact Single-Line Header */}
        <div className="shrink-0 flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-1.5">
          <div className="flex min-w-0 items-baseline gap-2">
            <h2
              id="flight-line-editor-title"
              className="shrink-0 text-xs font-bold text-[var(--text-primary)]"
            >
              {editingFlightLine
                ? t('common:flightLine.editTitle', {
                    prefix: allocatedIds.flightNumberPrefix,
                    chain: symmetricChainLabel,
                  })
                : t('common:flightLine.createTitle')}
            </h2>
            <span className="truncate text-[11px] text-[var(--text-secondary)]">
              {stop1Valid ? symmetricChainLabel : t('common:flightLine.selectStopsHint')}
              {selectedAircraftType ? ` · ${selectedAircraftType.name}` : ''}
              {stop1Valid && timings.totalCycleMinutes > 0
                ? ` · ${formatDurationMinutes(timings.totalCycleMinutes)} (${String(timings.legs.length)} ${t('common:flightLine.legsShort')})`
                : ''}
              {stop1Valid && effectiveRepeatsPerDay > 1
                ? ` · ${t('common:flightLine.repeatsHeaderSummary', {
                    repeats: effectiveRepeatsPerDay,
                    weekly: effectiveRepeatsPerDay * activeWeekdays.length,
                  })}`
                : ''}
            </span>
          </div>
          <button
            type="button"
            data-testid="fl-close-btn"
            aria-label={t('common:saves.closeAction')}
            onClick={onClose}
            className="shrink-0 rounded-md border border-[var(--border-subtle)] px-2 py-0.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]"
          >
            ✕
          </button>
        </div>

        {modelChangeNotice && (
          <div
            data-testid="fl-model-change-notice"
            className="shrink-0 mx-3.5 mt-1.5 flex items-center justify-between gap-2 rounded-lg border border-[#F59E0B]/50 bg-[#F59E0B]/10 px-2.5 py-1 text-[11px] text-[#FDE68A]"
          >
            <span>{modelChangeNotice}</span>
            <button
              type="button"
              onClick={() => {
                setModelChangeNotice(null);
              }}
              className="text-[10px] underline"
            >
              {t('common:actions.dismiss')}
            </button>
          </div>
        )}

        {/* SLIM TOP BAR: Inline Base + Stop Pills (Left) & Compact Aircraft Model Selector Pill (Right) */}
        <div
          data-testid="fl-top-bar"
          className="shrink-0 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 px-3.5 py-1.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            {/* Left: Inline Operating Base + Stop 2..K Pills + Add Stop + Pick on Map */}
            <div
              data-testid="fl-top-path-strip"
              className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5"
            >
              <div className="flex flex-wrap items-center gap-1">
                {eligibleBaseIds.map((bId) => {
                  const ap = airportById.get(bId);
                  const selected = stopSlots[0] === bId;
                  const isPlannedOnly = !committedBaseSet.has(bId);
                  return (
                    <button
                      key={bId}
                      type="button"
                      data-testid={`fl-stop1-base-${bId}`}
                      onClick={() => {
                        handleSelectBase(bId);
                      }}
                      className={`rounded-md border px-2 py-0.5 text-[11px] font-semibold transition ${
                        selected
                          ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)]'
                      }`}
                    >
                      <span>{ap ? ap.iataCode : bId}</span>
                      {isPlannedOnly && (
                        <span className="ml-1 rounded bg-[#0EA5E9]/20 px-1 text-[9px] text-[#7DD3FC]">
                          {t('common:flightLine.plannedBaseBadge')}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>

              {stopSlots.slice(1).map((stopId, relIdx) => {
                const stopIdx = relIdx + 1;
                const usedElsewhere = new Set(
                  stopSlots.filter((s, idx) => idx !== stopIdx && s.length > 0),
                );
                return (
                  <div
                    key={`stop-${String(stopIdx)}`}
                    className="flex items-center gap-1 rounded-md border border-[var(--border-subtle)]/80 bg-[var(--bg-canvas)]/70 px-1.5 py-0.5"
                  >
                    <span className="text-[10px] text-[var(--text-muted)]">↔</span>
                    <div className="w-[126px] min-w-0">
                      <AirportPicker
                        testId={`fl-stop-picker-${String(stopIdx + 1)}`}
                        airports={airports}
                        value={stopId}
                        onChange={(val) => {
                          handleChangeStop(stopIdx, val);
                        }}
                        locale={locale}
                        compact
                        placeholder={t('common:flightLine.stopNumber', { n: stopIdx + 1 })}
                        ownedBaseIds={committedOperatingBaseIds}
                        recentAirportIds={recentAirportIds}
                        evaluateEligibility={(ap) => {
                          if (usedElsewhere.has(ap.id)) {
                            return {
                              eligible: false,
                              reason: t('common:flightLine.duplicateStopReason'),
                            };
                          }
                          if (ap.movementsPerHour <= 0 || ap.runwayCount <= 0) {
                            return {
                              eligible: false,
                              reason: t('common:flightLine.zeroSlotsReason'),
                            };
                          }
                          return { eligible: true };
                        }}
                      />
                    </div>
                    {stopSlots.length > 2 && (
                      <button
                        type="button"
                        data-testid={`fl-remove-stop-${String(stopIdx + 1)}`}
                        aria-label={t('common:actions.remove')}
                        onClick={() => {
                          handleRemoveStop(stopIdx);
                        }}
                        className="shrink-0 rounded px-1 text-[10px] text-[#FCA5A5] hover:bg-[#EF4444]/15"
                      >
                        ✕
                      </button>
                    )}
                  </div>
                );
              })}

              {stopSlots.length < 5 && (
                <button
                  type="button"
                  data-testid="fl-add-stop-btn"
                  onClick={handleAddStop}
                  className="rounded-md border border-dashed border-[var(--border-subtle)] px-2 py-0.5 text-[11px] font-semibold text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
                >
                  + {t('common:flightLine.addStopButton')} ({stopSlots.length}/5)
                </button>
              )}

              <button
                type="button"
                data-testid="fl-pick-chain-map-btn"
                onClick={handlePickChainOnMap}
                className="rounded-md border border-[var(--accent)]/60 bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] font-semibold text-[var(--text-primary)] hover:brightness-110"
              >
                {t('common:flightLine.pickChainOnMap')}
              </button>

              {stopSlots[0] && selectedAircraftType && (
                <button
                  type="button"
                  data-testid="fl-preview-range-btn"
                  onClick={() => {
                    const anchorBase = stopSlots[0];
                    if (!anchorBase) return;
                    openMapFeasibilityOverlay({
                      referenceBaseId: asAirportId(anchorBase),
                      aircraftTypeId: selectedAircraftType.id,
                    });
                    onClose();
                  }}
                  className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
                >
                  {t('common:map.previewRangeOnMapAction')}
                </button>
              )}
            </div>

            {/* Right: Compact Aircraft Model Selector Pill + Inline 144-Model Searchable Popover */}
            <div
              ref={modelPopoverRef}
              data-testid="fl-top-model-strip"
              className="relative flex shrink-0 items-center gap-1.5"
            >
              {stationedModels.length > 1 && (
                <div className="hidden xl:flex items-center gap-1">
                  {stationedModels.slice(0, 3).map((model) => {
                    const counts = stationedModelCounts.get(model.id);
                    const selected = model.id === aircraftTypeId;
                    return (
                      <button
                        key={model.id}
                        type="button"
                        data-testid={`fl-stationed-model-${model.id}`}
                        onClick={() => {
                          handleSelectModel(model.id);
                        }}
                        className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold transition ${
                          selected
                            ? 'border-[var(--accent)] bg-[var(--accent)] text-white'
                            : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {model.modelCode} ({(counts?.owned ?? 0) + (counts?.planned ?? 0)})
                      </button>
                    );
                  })}
                </div>
              )}

              <button
                type="button"
                data-testid="fl-model-picker-toggle"
                aria-expanded={modelPopoverOpen}
                onClick={() => {
                  setModelPopoverOpen((prev) => !prev);
                }}
                className="flex w-[356px] shrink-0 items-center justify-between gap-2 rounded-lg border border-[var(--accent)]/60 bg-[var(--accent-soft)]/70 px-2.5 py-1 text-left transition hover:brightness-110"
              >
                <div className="flex min-w-0 flex-1 items-center gap-1.5 text-[11px] font-bold text-[var(--text-primary)]">
                  <span className="min-w-0 truncate">
                    {selectedAircraftType?.name ?? t('common:flightLine.step2Heading')}
                  </span>
                  {selectedAircraftType && (
                    <span className="shrink-0 font-normal text-[10px] text-[var(--text-secondary)] tabular-nums">
                      {selectedAircraftType.economySeats}s ·{' '}
                      {getScheduledMinTurnaroundMinutes(selectedAircraftType)}m
                      {selectedModelCounts &&
                      selectedModelCounts.owned + selectedModelCounts.planned > 0
                        ? ` · ${String(selectedModelCounts.owned + selectedModelCounts.planned)}×`
                        : ''}
                    </span>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {selectedModelUnownedUnaffordable && (
                    <AviationStatusIcon
                      category="insufficient_cash"
                      variant="capped"
                      size={14}
                      title={t('common:flightLine.modelUnownedUnaffordableTitle')}
                      detail={t('common:flightLine.modelUnownedUnaffordableDetail', {
                        base: baseAirport?.iataCode ?? String(baseId),
                        required: formatDecimalCentsString(
                          selectedAircraftType.purchasePriceCents,
                          locale,
                        ),
                        available: formatDecimalCentsString(availableCashCents, locale),
                        shortfall: formatDecimalCentsString(inlineBuyShortfallCents, locale),
                      })}
                      testId="fl-model-trigger-cash-icon"
                      dataIssueKind="INSUFFICIENT_CASH"
                      dataIssueSeverity="warning"
                    />
                  )}
                  {stop1Valid && selectedModelCompat?.worstIssue && (
                    <EnvelopeIssueIcon
                      issue={selectedModelCompat.worstIssue}
                      locale={locale}
                      testId="fl-model-compat-icon"
                    />
                  )}
                  <span className="text-[10px] text-[var(--text-secondary)]">
                    {modelPopoverOpen ? '▴' : '▾'}
                  </span>
                </div>
              </button>

              {/* Inline Searchable 144-Model Popover */}
              {modelPopoverOpen && (
                <div
                  data-testid="fl-model-picker-popover"
                  className="absolute right-0 top-full z-30 mt-1 w-[384px] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] p-2.5 shadow-2xl space-y-2"
                >
                  <input
                    type="search"
                    autoFocus
                    data-testid="fl-model-search"
                    value={modelSearch}
                    onChange={(e) => {
                      setModelSearch(e.target.value);
                    }}
                    placeholder={t('common:flightLine.searchModelsPlaceholder')}
                    className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  />
                  {stationedModels.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1">
                      <span className="text-[10px] text-[var(--text-muted)]">
                        {t('common:flightLine.stationedAtBaseLabel', {
                          base: baseAirport?.iataCode ?? String(baseId),
                        })}
                        :
                      </span>
                      {stationedModels.map((model) => {
                        const counts = stationedModelCounts.get(model.id);
                        const selected = model.id === aircraftTypeId;
                        return (
                          <button
                            key={model.id}
                            type="button"
                            data-testid={`fl-stationed-model-pop-${model.id}`}
                            onClick={() => {
                              handleSelectModel(model.id);
                            }}
                            className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold transition ${
                              selected
                                ? 'border-[var(--accent)] bg-[var(--accent)] text-white'
                                : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
                            }`}
                          >
                            {model.name} ({(counts?.owned ?? 0) + (counts?.planned ?? 0)})
                          </button>
                        );
                      })}
                    </div>
                  )}
                  <div
                    role="listbox"
                    data-testid="fl-model-picker-list"
                    className="max-h-60 space-y-1 overflow-y-auto pr-1"
                  >
                    {evaluatedFilteredModels.map(
                      ({ model, counts, stationedCount, compat, isHardIncompatible, isCapped }) => {
                        const selected = aircraftTypeId === model.id;
                        const minScheduledTurn = getScheduledMinTurnaroundMinutes(model);
                        const modelPriceCents = parseDecimalBigInt(model.purchasePriceCents);
                        const isUnownedUnaffordable =
                          stationedCount === 0 && modelPriceCents > availableCashCents;
                        const modelShortfallCents = isUnownedUnaffordable
                          ? modelPriceCents - availableCashCents
                          : 0n;
                        return (
                          <div
                            key={model.id}
                            role="option"
                            tabIndex={isHardIncompatible ? -1 : 0}
                            aria-selected={selected}
                            aria-disabled={isHardIncompatible ? 'true' : undefined}
                            data-testid={`fl-model-card-${model.id}`}
                            data-model-incompatible={isHardIncompatible ? 'true' : 'false'}
                            onClick={() => {
                              if (isHardIncompatible) return;
                              handleSelectModel(model.id);
                            }}
                            onKeyDown={(e) => {
                              if (isHardIncompatible) return;
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                handleSelectModel(model.id);
                              }
                            }}
                            className={`flex w-full items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left text-xs transition ${
                              isHardIncompatible
                                ? 'cursor-not-allowed border-[var(--border-subtle)]/40 bg-[var(--bg-canvas)]/55 opacity-60'
                                : selected
                                  ? 'cursor-pointer border-[var(--accent)] bg-[var(--accent-soft)]'
                                  : 'cursor-pointer border-[var(--border-subtle)]/70 bg-[var(--bg-surface)]/80 hover:bg-[var(--bg-surface-hover)]'
                            }`}
                          >
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5">
                                <span className="truncate font-semibold text-[var(--text-primary)]">
                                  {model.name}
                                </span>
                              </div>
                              <div className="truncate text-[10px] text-[var(--text-secondary)]">
                                {model.economySeats} {t('common:flightLine.seatsShort')} ·{' '}
                                {Math.round(model.rangeMeters / 1000).toLocaleString()}km ·{' '}
                                {minScheduledTurn}m ·{' '}
                                {formatDecimalCentsString(model.purchasePriceCents, locale)}
                              </div>
                            </div>
                            <div className="flex shrink-0 flex-col items-end gap-0.5">
                              {counts && counts.owned + counts.planned > 0 && (
                                <span className="rounded bg-[#10B981]/20 px-1.5 py-0.5 text-[9px] font-semibold text-[#6EE7B7]">
                                  {t('common:flightLine.stationedCount', {
                                    owned: counts.owned,
                                    planned: counts.planned,
                                  })}
                                </span>
                              )}
                              {(() => {
                                const modelImpact = isV1Positioning
                                  ? marginalCommonalityByModelId?.get(model.id)
                                  : undefined;
                                return modelImpact ? (
                                  <MarginalCommonalityBadge
                                    impact={modelImpact}
                                    compact
                                    showDilution={false}
                                    testId={`fl-model-commonality-${model.id}`}
                                  />
                                ) : null;
                              })()}
                              <div className="flex items-center gap-1">
                                {stop1Valid && !isHardIncompatible && (
                                  <span
                                    data-testid={`fl-model-card-duration-${model.id}`}
                                    className="rounded bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-[9px] font-semibold text-[var(--text-secondary)] tabular-nums"
                                  >
                                    {formatDurationMinutes(compat.totalCycle)}
                                  </span>
                                )}
                                {isUnownedUnaffordable && (
                                  <AviationStatusIcon
                                    category="insufficient_cash"
                                    variant="capped"
                                    size={14}
                                    title={t('common:flightLine.modelUnownedUnaffordableTitle')}
                                    detail={t('common:flightLine.modelUnownedUnaffordableDetail', {
                                      base: baseAirport?.iataCode ?? String(baseId),
                                      required: formatDecimalCentsString(
                                        model.purchasePriceCents,
                                        locale,
                                      ),
                                      available: formatDecimalCentsString(
                                        availableCashCents,
                                        locale,
                                      ),
                                      shortfall: formatDecimalCentsString(
                                        modelShortfallCents,
                                        locale,
                                      ),
                                    })}
                                    testId={`fl-model-card-cash-${model.id}`}
                                    dataIssueKind="INSUFFICIENT_CASH"
                                    dataIssueSeverity="warning"
                                  />
                                )}
                                {(isCapped || isHardIncompatible) && compat.worstIssue && (
                                  <EnvelopeIssueIcon
                                    issue={compat.worstIssue}
                                    locale={locale}
                                    testId={`fl-model-card-issue-${model.id}`}
                                  />
                                )}
                              </div>
                            </div>
                          </div>
                        );
                      },
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* MIDDLE TWO-COLUMN INDEPENDENTLY SCROLLABLE WORKSPACE */}
        <div
          data-testid="fl-single-page-body"
          className="flex min-h-0 flex-1 flex-col overflow-hidden px-3.5 py-1.5"
        >
          {!stop1Valid ? (
            <div
              data-testid="fl-select-stop2-prompt"
              className="my-auto rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)]/55 px-4 py-8 text-center"
            >
              <div className="text-xs font-semibold text-[var(--text-primary)]">
                {t('common:flightLine.selectStop2PromptTitle')}
              </div>
              <p className="mt-1 text-[11px] text-[var(--text-secondary)]">
                {t('common:flightLine.selectStop2PromptBody')}
              </p>
            </div>
          ) : (
            <div className="grid h-full min-h-0 grid-cols-1 gap-2 overflow-hidden lg:grid-cols-12">
              {/* Left Pane: Timing Toolbar + Independently Scrollable Per-Leg Table (~66.7% width) */}
              <div
                data-testid="fl-left-legs-pane"
                className="lg:col-span-8 flex min-h-0 flex-col overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/70"
              >
                {/* Compact Timing / Dual-Timezone / Cascade Toolbar */}
                <div className="shrink-0 flex flex-wrap items-center justify-between gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/55 px-2.5 py-1.5 text-[10px]">
                  <div className="flex flex-wrap items-center gap-2">
                    {/* Reference Axis (matches Gantt ticks) */}
                    <div className="flex items-center gap-1">
                      <span className="font-semibold text-[var(--text-muted)]">
                        {t('common:flightLine.refAxisLabel')}:
                      </span>
                      <div className="inline-flex rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5">
                        <button
                          type="button"
                          data-testid="fl-time-ref-local"
                          onClick={() => {
                            setAxisTimeReference('base_local');
                          }}
                          className={`rounded px-1.5 py-0.5 font-medium ${
                            axisTimeReference === 'base_local'
                              ? 'bg-[var(--accent)] text-white'
                              : 'text-[var(--text-secondary)]'
                          }`}
                        >
                          {baseAirport?.iataCode ?? baseId} (
                          {formatUtcOffsetLabel(baseUtcOffsetMinutes)})
                        </button>
                        <button
                          type="button"
                          data-testid="fl-time-ref-utc"
                          onClick={() => {
                            setAxisTimeReference('utc');
                          }}
                          className={`rounded px-1.5 py-0.5 font-medium ${
                            axisTimeReference === 'utc'
                              ? 'bg-[var(--accent)] text-white'
                              : 'text-[var(--text-secondary)]'
                          }`}
                        >
                          UTC
                        </button>
                      </div>
                    </div>

                    {/* Input Edit Timezone Toggle */}
                    <div className="flex items-center gap-1">
                      <span className="font-semibold text-[var(--text-muted)]">
                        {t('common:flightLine.inputTimezoneLabel')}:
                      </span>
                      <div className="inline-flex rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5">
                        <button
                          type="button"
                          data-testid="fl-input-tz-local"
                          onClick={() => {
                            setInputTimeMode('airport_local');
                          }}
                          className={`rounded px-1.5 py-0.5 font-medium ${
                            inputTimeMode === 'airport_local'
                              ? 'bg-[var(--accent)] text-white'
                              : 'text-[var(--text-secondary)]'
                          }`}
                        >
                          {t('common:flightLine.inputTimezoneAirportLocal')}
                        </button>
                        <button
                          type="button"
                          data-testid="fl-input-tz-ref"
                          onClick={() => {
                            setInputTimeMode('reference');
                          }}
                          className={`rounded px-1.5 py-0.5 font-medium ${
                            inputTimeMode === 'reference'
                              ? 'bg-[var(--accent)] text-white'
                              : 'text-[var(--text-secondary)]'
                          }`}
                        >
                          {t('common:flightLine.inputTimezoneReference')}
                        </button>
                      </div>
                    </div>
                    {/* Global 24h | 12h Clock Display Toggle */}
                    <div
                      role="group"
                      aria-label={t('common:appearance.timeFormatLabel')}
                      className="inline-flex rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5"
                    >
                      <button
                        type="button"
                        data-testid="fl-time-format-24h"
                        aria-pressed={timeFormat === '24h'}
                        onClick={() => {
                          setTimeFormat('24h');
                        }}
                        className={`rounded px-1.5 py-0.5 font-mono font-medium ${
                          timeFormat === '24h'
                            ? 'bg-[var(--accent)] text-white'
                            : 'text-[var(--text-secondary)]'
                        }`}
                      >
                        24h
                      </button>
                      <button
                        type="button"
                        data-testid="fl-time-format-12h"
                        aria-pressed={timeFormat === '12h'}
                        onClick={() => {
                          setTimeFormat('12h');
                        }}
                        className={`rounded px-1.5 py-0.5 font-mono font-medium ${
                          timeFormat === '12h'
                            ? 'bg-[var(--accent)] text-white'
                            : 'text-[var(--text-secondary)]'
                        }`}
                      >
                        12h
                      </button>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {/* Same-Plane Daily Repeats Stepper (P1-1.7, locked at 1x for >= 24h / non-repeatable cycles) */}
                    <div
                      data-testid="fl-repeats-control"
                      title={
                        maxRepeatsPerDay <= 1
                          ? t('common:flightLine.repeatsLocked24hTooltip')
                          : t('common:flightLine.repeatsTooltip', { max: maxRepeatsPerDay })
                      }
                      className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5"
                    >
                      <span className="font-semibold text-[var(--text-muted)]">
                        {t('common:flightLine.repeatsPerDayLabel')}
                      </span>
                      <button
                        type="button"
                        data-testid="fl-repeats-dec"
                        aria-label={t('common:flightLine.repeatsDecrementAria')}
                        disabled={maxRepeatsPerDay <= 1 || effectiveRepeatsPerDay <= 1}
                        onClick={() => {
                          markDirty();
                          setRepeatsPerDay(Math.max(1, effectiveRepeatsPerDay - 1));
                        }}
                        className="rounded px-1 font-mono text-[10px] font-bold text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        −
                      </button>
                      <span
                        data-testid="fl-repeats-value"
                        className="min-w-[1.5rem] text-center font-mono text-[10px] font-bold text-[var(--text-primary)] tabular-nums"
                      >
                        {String(effectiveRepeatsPerDay)}×
                      </span>
                      <button
                        type="button"
                        data-testid="fl-repeats-inc"
                        aria-label={t('common:flightLine.repeatsIncrementAria')}
                        disabled={maxRepeatsPerDay <= 1 || effectiveRepeatsPerDay >= maxRepeatsPerDay}
                        onClick={handleIncrementRepeats}
                        className="rounded px-1 font-mono text-[10px] font-bold text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        +
                      </button>
                    </div>
                    <div className="inline-flex items-center gap-0.5">
                      {([-60, -15, 15, 60] as const).map((delta) => (
                        <button
                          key={delta}
                          type="button"
                          data-testid={`fl-nudge-${delta > 0 ? 'plus' : 'minus'}${String(Math.abs(delta))}`}
                          onClick={() => {
                            handleNudgeDeparture(delta);
                          }}
                          className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1 py-0.5 font-mono text-[9px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]"
                        >
                          {delta > 0 ? `+${String(delta)}m` : `${String(delta)}m`}
                        </button>
                      ))}
                    </div>
                    <label className="flex items-center gap-1 text-[10px] text-[var(--text-secondary)]">
                      <input
                        type="checkbox"
                        data-testid="fl-cascade-dwells-toggle"
                        checked={cascadeDwells}
                        onChange={(e) => {
                          setCascadeDwells(e.target.checked);
                        }}
                      />
                      <span>{t('common:flightLine.cascadeDwellsLabel')}</span>
                    </label>
                  </div>
                </div>

                {/* Inline Daily Waves Summary & Auto-Clamp Notice (P1-1.7) */}
                {(dailyWaves.length > 1 || repeatClampNotice) && (
                  <div className="shrink-0 space-y-1 border-b border-[var(--border-subtle)]/70 bg-[var(--bg-canvas)]/35 px-2.5 py-1 text-[10px]">
                    {dailyWaves.length > 1 && (
                      <div
                        data-testid="fl-daily-waves-summary"
                        className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[var(--text-secondary)] tabular-nums"
                      >
                        {dailyWaves.map((w, idx) => (
                          <span key={w.runIndex}>
                            {idx > 0 ? '· ' : ''}
                            <span className="font-semibold text-[var(--text-primary)]">
                              {t('common:flightLine.waveRunLabel', { n: w.runIndex + 1 })}
                            </span>{' '}
                            {formatClockTimeOfDay(w.depRefMinuteOfDay, timeFormat)}–
                            {formatClockTimeOfDay(w.arrRefMinuteOfDay, timeFormat)}
                            {formatDayOffsetBadge(w.arrRefDayOffset)}
                          </span>
                        ))}
                      </div>
                    )}
                    {repeatClampNotice && (
                      <div
                        data-testid="fl-repeats-clamped-notice"
                        className="flex items-center justify-between gap-2 rounded border border-[#F59E0B]/45 bg-[#F59E0B]/10 px-2 py-0.5 text-[10px] text-[#FDE68A]"
                      >
                        <span>{repeatClampNotice}</span>
                        <button
                          type="button"
                          onClick={() => {
                            setRepeatsPerDay(maxRepeatsPerDay);
                          }}
                          className="text-[9px] underline"
                        >
                          {t('common:actions.dismiss')}
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {/* Independently Scrollable Per-Leg Table (P1-1.7a: zero timezone subtitles, non-overlapping 7-column layout, per-run editable rows) */}
                <div
                  data-testid="fl-legs-table-scroll"
                  className="min-h-0 flex-1 overflow-y-auto overflow-x-auto"
                >
                  <table className="w-full table-fixed text-left text-[11px]">
                    <colgroup>
                      <col className="w-[64px]" />
                      <col className="w-[92px]" />
                      <col className="w-[102px]" />
                      <col className="w-[110px]" />
                      <col className="w-[84px]" />
                      <col className="w-[216px]" />
                      <col className="w-[84px]" />
                    </colgroup>
                    <thead className="sticky top-0 z-10 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[10px] text-[var(--text-muted)]">
                      <tr>
                        <th className="px-1.5 py-1">{t('common:flightLine.colFlightNumber')}</th>
                        <th className="px-1.5 py-1">{t('common:flightLine.colLeg')}</th>
                        <th className="px-1.5 py-1">{t('common:flightLine.colDep')}</th>
                        <th className="px-1.5 py-1">{t('common:flightLine.colArr')}</th>
                        <th className="px-1.5 py-1">{t('common:flightLine.colDwell')}</th>
                        <th className="px-1.5 py-1">{t('common:flightLine.colFare')}</th>
                        <th className="px-1.5 py-1">{t('common:flightLine.colPaxCap')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-subtle)]/60">
                      {timings.legs.map((leg) => {
                        const origAp = airportById.get(leg.originId);
                        const destAp = airportById.get(leg.destinationId);
                        const outboundCount = Math.max(1, stopAirportIds.length - 1);
                        const isIntermediateSameDirection =
                          stopAirportIds.length >= 3 &&
                          leg.legInRunIndex !== outboundCount - 1 &&
                          leg.legInRunIndex !== legsPerRun - 1;
                        const recommendedCap =
                          leg.dispatchTelemetry &&
                          !leg.dispatchTelemetry.feasible &&
                          selectedAircraftType &&
                          hasRealAircraftPhysics(selectedAircraftType) &&
                          origAp &&
                          destAp
                            ? (() => {
                                const autoCap = findMaxLegalBoardedPassengers({
                                  aircraftType: selectedAircraftType,
                                  origin: origAp,
                                  destination: destAp,
                                  distanceMeters: leg.distanceMeters,
                                });
                                return autoCap.feasible && autoCap.maxPassengers > 0
                                  ? autoCap.maxPassengers
                                  : null;
                              })()
                            : null;

                        const depInputMinuteOfDay =
                          inputTimeMode === 'airport_local'
                            ? leg.depLocalMinuteOfDay
                            : leg.depRefMinuteOfDay;
                        const depPrimaryDayBadge = formatDayOffsetBadge(
                          inputTimeMode === 'airport_local'
                            ? leg.depLocalDayOffset
                            : leg.depRefDayOffset,
                        );
                        const arrInputMinuteOfDay =
                          inputTimeMode === 'airport_local'
                            ? leg.arrLocalMinuteOfDay
                            : leg.arrRefMinuteOfDay;
                        const arrPrimaryDayBadge = formatDayOffsetBadge(
                          inputTimeMode === 'airport_local'
                            ? leg.arrLocalDayOffset
                            : leg.arrRefDayOffset,
                        );
                        const baseIata = baseAirport?.iataCode ?? String(baseId);
                        const depSubtitle = formatFlightLineLegTimeSubtitle({
                          airportIata: leg.originIata,
                          airportUtcOffsetMinutes: leg.originUtcOffsetMinutes,
                          isBaseAirport: leg.originId === baseId,
                          baseIata,
                          baseUtcOffsetMinutes,
                          localMinuteOfDay: leg.depLocalMinuteOfDay,
                          localDayOffset: leg.depLocalDayOffset,
                          baseMinuteOfDay: leg.depBaseMinuteOfDay,
                          baseDayOffset: leg.depBaseDayOffset,
                          utcMinuteOfDay: leg.depUtcMinuteOfDay,
                          utcDayOffset: leg.depUtcDayOffset,
                          axisTimeReference,
                          inputTimeMode,
                          timeFormat,
                        });
                        const arrSubtitle = formatFlightLineLegTimeSubtitle({
                          airportIata: leg.destinationIata,
                          airportUtcOffsetMinutes: leg.destinationUtcOffsetMinutes,
                          isBaseAirport: leg.destinationId === baseId,
                          baseIata,
                          baseUtcOffsetMinutes,
                          localMinuteOfDay: leg.arrLocalMinuteOfDay,
                          localDayOffset: leg.arrLocalDayOffset,
                          baseMinuteOfDay: leg.arrBaseMinuteOfDay,
                          baseDayOffset: leg.arrBaseDayOffset,
                          utcMinuteOfDay: leg.arrUtcMinuteOfDay,
                          utcDayOffset: leg.arrUtcDayOffset,
                          axisTimeReference,
                          inputTimeMode,
                          timeFormat,
                        });
                        const stretchedDeltaMinutes = Math.max(
                          0,
                          leg.extraFlightMinutes - leg.minExtraFlightMinutes,
                        );
                        const runWave =
                          effectiveRepeatsPerDay > 1 && leg.legInRunIndex === 0
                            ? dailyWaves[leg.runIndex]
                            : undefined;

                        return (
                          <Fragment key={leg.legId}>
                            {effectiveRepeatsPerDay > 1 && leg.legInRunIndex === 0 && (
                              <tr
                                data-testid={`fl-run-header-${String(leg.runIndex)}`}
                                className="bg-[var(--bg-canvas)]/75"
                              >
                                <td
                                  colSpan={7}
                                  className="px-2 py-1 text-[10px] font-semibold text-[var(--text-secondary)]"
                                >
                                  <span className="rounded border border-[var(--accent)]/40 bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[9px] text-[var(--text-primary)]">
                                    {t('common:flightLine.waveRunBadge', { n: leg.runIndex + 1 })}
                                  </span>
                                  {runWave && (
                                    <span className="ml-2 font-mono text-[10px] text-[var(--text-muted)] tabular-nums">
                                      {formatClockTimeOfDay(runWave.depRefMinuteOfDay, timeFormat)}–
                                      {formatClockTimeOfDay(runWave.arrRefMinuteOfDay, timeFormat)}
                                      {formatDayOffsetBadge(runWave.arrRefDayOffset)}
                                    </span>
                                  )}
                                </td>
                              </tr>
                            )}
                            <tr data-testid={`fl-leg-row-${String(leg.legIndex)}`}>
                              <td className="px-1.5 py-1.5 align-top">
                                <input
                                  type="text"
                                  data-testid={`fl-leg-flightnum-${String(leg.legIndex)}`}
                                  value={leg.flightNumber}
                                  onChange={(e) => {
                                    markDirty();
                                    const next = [...allocatedIds.legFlightNumbers];
                                    next[leg.legIndex] = e.target.value;
                                    setLegFlightNumbers(next);
                                  }}
                                  className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1 py-0.5 font-mono text-[10px] text-[var(--text-primary)]"
                                />
                              </td>
                              <td className="px-1.5 py-1.5 align-top">
                                <div className="truncate font-semibold text-[var(--text-primary)] whitespace-nowrap">
                                  {leg.originIata}→{leg.destinationIata}
                                </div>
                                <div className="truncate text-[9px] text-[var(--text-muted)] whitespace-nowrap">
                                  {formatDurationMinutes(leg.blockMinutes)} ·{' '}
                                  {Math.round(leg.distanceMeters / 1000).toLocaleString()}km
                                </div>
                              </td>
                              <td className="overflow-hidden px-1.5 py-1.5 align-top">
                                <div className="flex items-center gap-0.5">
                                  <TimeStepInput
                                    testId={`fl-leg-dep-${String(leg.legIndex)}`}
                                    ariaLabel={`${leg.originIata} ${t('common:flightLine.colDep')}`}
                                    valueMinuteOfDay={depInputMinuteOfDay}
                                    timeFormat={timeFormat}
                                    onChange={(nextMin) => {
                                      handleLegDepChange(leg.legIndex, nextMin);
                                    }}
                                  />
                                  {depPrimaryDayBadge && (
                                    <span
                                      data-testid={`fl-leg-dep-day-${String(leg.legIndex)}`}
                                      className="font-mono text-[9px] font-semibold text-[#FDE68A]"
                                    >
                                      {depPrimaryDayBadge}
                                    </span>
                                  )}
                                </div>
                                {depSubtitle && (
                                  <div
                                    data-testid={`fl-leg-dep-sub-${String(leg.legIndex)}`}
                                    title={depSubtitle}
                                    className="mt-0.5 whitespace-normal font-mono text-[9px] leading-tight text-[var(--text-muted)] tabular-nums"
                                  >
                                    {depSubtitle}
                                  </div>
                                )}
                              </td>
                              <td className="overflow-hidden px-1.5 py-1.5 align-top">
                                <div className="flex flex-wrap items-center gap-0.5">
                                  <TimeStepInput
                                    testId={`fl-leg-arr-${String(leg.legIndex)}`}
                                    ariaLabel={`${leg.destinationIata} ${t('common:flightLine.colArr')}`}
                                    valueMinuteOfDay={arrInputMinuteOfDay}
                                    timeFormat={timeFormat}
                                    onChange={(nextMin) => {
                                      handleLegArrChange(leg.legIndex, nextMin);
                                    }}
                                  />
                                  {arrPrimaryDayBadge && (
                                    <span
                                      data-testid={`fl-leg-arr-day-${String(leg.legIndex)}`}
                                      className="font-mono text-[9px] font-semibold text-[#FDE68A]"
                                    >
                                      {arrPrimaryDayBadge}
                                    </span>
                                  )}
                                  {stretchedDeltaMinutes > 0 && (
                                    <span
                                      data-testid={`fl-leg-extra-badge-${String(leg.legIndex)}`}
                                      title={t('common:flightLine.constantFuelNote')}
                                      className="inline-flex items-center gap-0.5 rounded bg-[#0EA5E9]/20 px-1 py-0.5 font-mono text-[9px] font-semibold text-[#7DD3FC] whitespace-nowrap"
                                    >
                                      +{String(stretchedDeltaMinutes)}m
                                      <button
                                        type="button"
                                        data-testid={`fl-leg-extra-reset-${String(leg.legIndex)}`}
                                        aria-label={t('common:flightLine.resetExtraFlightMinutes')}
                                        onClick={() => {
                                          handleResetLegExtra(leg.legIndex);
                                        }}
                                        className="ml-0.5 text-[#BAE6FD] hover:text-white"
                                      >
                                        ×
                                      </button>
                                    </span>
                                  )}
                                </div>
                                {arrSubtitle && (
                                  <div
                                    data-testid={`fl-leg-arr-sub-${String(leg.legIndex)}`}
                                    title={arrSubtitle}
                                    className="mt-0.5 whitespace-normal font-mono text-[9px] leading-tight text-[var(--text-muted)] tabular-nums"
                                  >
                                    {arrSubtitle}
                                  </div>
                                )}
                              </td>
                              <td className="px-1.5 py-1.5 align-top">
                                <div className="flex items-center gap-0.5">
                                  <DurationStepInput
                                    testId={`fl-leg-dwell-${String(leg.legIndex)}`}
                                    ariaLabel={`${leg.destinationIata} ${t('common:flightLine.colDwell')}`}
                                    valueMinutes={leg.dwellAfterArrivalMinutes}
                                    minMinutes={minTurnaround}
                                    maxMinutes={2880}
                                    onChange={(nextDwell) => {
                                      handleDwellChange(leg.legIndex, nextDwell);
                                    }}
                                  />
                                </div>
                                {isIntermediateSameDirection && !leg.throughEligibleAfterLeg && (
                                  <span className="mt-0.5 inline-block rounded bg-[#F59E0B]/15 px-1 py-0.5 text-[9px] font-medium text-[#FDE68A] whitespace-nowrap">
                                    {t('common:flightLine.throughTooLongBadge')}
                                  </span>
                                )}
                              </td>
                              <td
                                data-testid={`fl-leg-fare-cell-${String(leg.legIndex)}`}
                                className="overflow-hidden px-1.5 py-1.5 align-top"
                              >
                                {/* RT-4b: Always allow editing all 4 commercial cabin fares in a compact 2×2 grid */}
                                <div
                                  data-testid={`fl-leg-cabin-fares-${String(leg.legIndex)}`}
                                  className="grid min-w-0 grid-cols-2 gap-1"
                                >
                                  {CABIN_CLASS4_ORDER.map((cabin: CabinClass4) => {
                                    const inputTestId =
                                      cabin === 'economy'
                                        ? `fl-leg-fare-${String(leg.legIndex)}`
                                        : `fl-leg-fare-${String(leg.legIndex)}-${cabin}`;
                                    const refTooltip = t('common:flightLine.refFareHint', {
                                      fare: formatUsdCents(
                                        BigInt(leg.cabinReferenceFaresCents[cabin]),
                                        locale,
                                      ),
                                    });
                                    const refWholeDollars = Math.max(
                                      1,
                                      Math.round(leg.cabinReferenceFaresCents[cabin] / 100),
                                    );
                                    const isConfiguredOnAssigned = activeCabins.includes(cabin);
                                    return (
                                      <div
                                        key={cabin}
                                        data-testid={`fl-leg-cabin-row-${String(leg.legIndex)}-${cabin}`}
                                        title={`${t(`common:cabin.commercialClasses.${cabin}`)} · ${refTooltip}`}
                                        className={`flex min-w-0 flex-col rounded border px-1 py-0.5 ${
                                          isConfiguredOnAssigned
                                            ? 'border-[var(--border-subtle)]/80 bg-[var(--bg-canvas)]/60'
                                            : 'border-[var(--border-subtle)]/40 bg-[var(--bg-canvas)]/30 opacity-85'
                                        }`}
                                      >
                                        <div className="flex items-center justify-between gap-0.5 text-[8px] leading-none">
                                          <span className="truncate font-semibold text-[var(--text-secondary)]">
                                            {t(`common:cabin.shortLabels.${cabin}`)}
                                          </span>
                                          <span className="shrink-0 font-mono text-[var(--text-muted)] tabular-nums">
                                            ${formatIntegerCount(refWholeDollars, locale)}
                                          </span>
                                        </div>
                                        <div className="mt-0.5 flex min-w-0 items-center gap-0.5">
                                          <span className="shrink-0 text-[9px] text-[var(--text-muted)]">
                                            $
                                          </span>
                                          <input
                                            type="number"
                                            min={1}
                                            step={5}
                                            aria-label={`${leg.originIata}-${leg.destinationIata} ${t(`common:cabin.commercialClasses.${cabin}`)}`}
                                            data-testid={inputTestId}
                                            data-cabin-class={cabin}
                                            value={leg.cabinFareDollars[cabin]}
                                            onChange={(e) => {
                                              markDirty();
                                              const val = e.target.value;
                                              setLegOverrides((prev) => ({
                                                ...prev,
                                                [leg.legIndex]: {
                                                  ...prev[leg.legIndex],
                                                  ...(cabin === 'economy'
                                                    ? { fareDollars: val }
                                                    : {}),
                                                  cabinFareDollars: {
                                                    ...prev[leg.legIndex]?.cabinFareDollars,
                                                    [cabin]: val,
                                                  },
                                                },
                                              }));
                                            }}
                                            className="w-full min-w-0 rounded border border-[var(--border-subtle)]/80 bg-[var(--bg-canvas)] px-1 py-0.5 font-mono text-[10px] leading-tight text-[var(--text-primary)]"
                                          />
                                        </div>
                                      </div>
                                    );
                                  })}
                                </div>
                              </td>
                              <td
                                data-testid={`fl-leg-cap-cell-${String(leg.legIndex)}`}
                                className="overflow-hidden px-1.5 py-1.5 align-top"
                              >
                                <div className="flex flex-wrap items-center gap-1">
                                  <input
                                    type="number"
                                    min={1}
                                    max={selectedAircraftType?.economySeats ?? 999}
                                    placeholder={t('common:flightLine.uncappedPlaceholder')}
                                    data-testid={`fl-leg-cap-${String(leg.legIndex)}`}
                                    value={leg.maxBoardedPassengers ?? ''}
                                    onChange={(e) => {
                                      markDirty();
                                      const raw = e.target.value.trim();
                                      const parsed =
                                        raw === '' ? null : Math.max(1, Math.trunc(Number(raw)));
                                      setLegOverrides((prev) => ({
                                        ...prev,
                                        [leg.legIndex]: {
                                          ...prev[leg.legIndex],
                                          maxBoardedPassengers: parsed,
                                        },
                                      }));
                                    }}
                                    className="w-14 rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1 py-0.5 font-mono text-[10px] text-[var(--text-primary)]"
                                  />
                                  {recommendedCap !== null && recommendedCap > 0 && (
                                    <button
                                      type="button"
                                      data-testid={`fl-auto-cap-${String(leg.legIndex)}`}
                                      onClick={() => {
                                        markDirty();
                                        setLegOverrides((prev) => ({
                                          ...prev,
                                          [leg.legIndex]: {
                                            ...prev[leg.legIndex],
                                            maxBoardedPassengers: recommendedCap,
                                          },
                                        }));
                                      }}
                                      className="rounded bg-[#F59E0B]/20 px-1 py-0.5 text-[9px] font-semibold text-[#FDE68A] hover:bg-[#F59E0B]/30"
                                    >
                                      {t('common:flightLine.autoCapButton', {
                                        pax: recommendedCap,
                                      })}
                                    </button>
                                  )}
                                  {leg.issues[0] && (
                                    <EnvelopeIssueIcon
                                      issue={leg.issues[0]}
                                      locale={locale}
                                      testId={`fl-leg-issue-icon-${String(leg.legIndex)}`}
                                    />
                                  )}
                                </div>
                              </td>
                            </tr>
                          </Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Right Pane: Unified 7-Day Cycle Strip + Independently Scrollable Compatible Tails (~33.3% width) */}
              <div
                data-testid="fl-right-assign-pane"
                className="lg:col-span-4 flex min-h-0 flex-col gap-1.5 overflow-hidden"
              >
                {/* Unified 7-Day Cycle Strip (3 states: Off | Active · No Plane | Active · <tail> with ×) */}
                <div
                  data-testid="fl-unified-cycle-strip"
                  className="shrink-0 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 p-1.5"
                >
                  <div className="mb-1 flex flex-wrap items-center justify-between gap-1 text-[10px]">
                    <span className="font-semibold text-[var(--text-primary)]">
                      {t('common:flightLine.unifiedCyclesHeading', {
                        assigned: assignedCycleCount,
                        total: activeWeekdays.length,
                      })}
                    </span>
                    <div className="flex flex-wrap items-center gap-1">
                      <button
                        type="button"
                        data-testid="fl-preset-daily"
                        onClick={() => {
                          handleApplyWeekdayPreset([0, 1, 2, 3, 4, 5, 6]);
                        }}
                        className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]"
                      >
                        {t('common:flightLine.presets.daily')}
                      </button>
                      <button
                        type="button"
                        data-testid="fl-preset-weekdays"
                        onClick={() => {
                          handleApplyWeekdayPreset([0, 1, 2, 3, 4]);
                        }}
                        className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]"
                      >
                        {t('common:flightLine.presets.weekdays')}
                      </button>
                      <button
                        type="button"
                        data-testid="fl-preset-mwf"
                        onClick={() => {
                          handleApplyWeekdayPreset([0, 2, 4]);
                        }}
                        className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]"
                      >
                        {t('common:flightLine.presets.mwf')}
                      </button>
                      <button
                        type="button"
                        data-testid="fl-preset-tts"
                        onClick={() => {
                          handleApplyWeekdayPreset([1, 3, 5]);
                        }}
                        className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]"
                      >
                        {t('common:flightLine.presets.tts')}
                      </button>
                      <button
                        type="button"
                        data-testid="fl-preset-off"
                        onClick={() => {
                          handleApplyWeekdayPreset([]);
                        }}
                        className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]"
                      >
                        {t('common:flightLine.presets.off')}
                      </button>
                    </div>
                  </div>
                  <div className="grid grid-cols-7 gap-1">
                    {WEEKDAY_KEYS.map((dayKey, dayIdx) => {
                      const isActive = activeWeekdays.includes(dayIdx);
                      const ownerKey = ownerTailKeyByWeekday[dayIdx] ?? null;
                      const ownerTail = ownerKey ? tailByKey.get(ownerKey) : null;
                      const cycleState = !isActive
                        ? 'off'
                        : ownerTail
                          ? 'assigned'
                          : 'unassigned';
                      return (
                        <div
                          key={dayKey}
                          data-testid={`fl-cycle-slot-${String(dayIdx)}`}
                          data-cycle-state={cycleState}
                          className={`relative flex flex-col items-stretch rounded-md border text-center text-[10px] transition ${
                            !isActive
                              ? 'border-[var(--border-subtle)]/40 bg-[var(--bg-canvas)]/35 text-[var(--text-muted)] opacity-60 hover:opacity-90'
                              : ownerTail
                                ? 'border-[#3B82F6]/70 bg-[#3B82F6]/15 text-[var(--text-primary)]'
                                : 'border-dashed border-[#94A3B8]/65 bg-[#64748B]/14 text-[#CBD5E1]'
                          }`}
                        >
                          <button
                            type="button"
                            data-testid={`fl-active-day-${String(dayIdx)}`}
                            onClick={() => {
                              handleToggleActiveWeekday(dayIdx);
                            }}
                            className="w-full px-1 py-1 text-center focus:outline-none"
                          >
                            <div className="font-semibold leading-tight">
                              {t(`common:schedule.weekdays.${dayKey}`)}
                            </div>
                            <div className="mt-0.5 truncate text-[9px] leading-tight">
                              {!isActive
                                ? t('common:flightLine.cycleOffShort')
                                : ownerTail
                                  ? ownerTail.label.replace(/^AC_/, '')
                                  : t('common:flightLine.noPlaneShort')}
                            </div>
                          </button>
                          {isActive && ownerTail && (
                            <button
                              type="button"
                              data-testid={`fl-unassign-day-${String(dayIdx)}`}
                              aria-label={t('common:flightLine.unassignShort')}
                              title={t('common:flightLine.unassignShort')}
                              onClick={() => {
                                markDirty();
                                setOwnerTailKeyByWeekday((prev) => ({
                                  ...prev,
                                  [dayIdx]: null,
                                }));
                              }}
                              className="absolute right-0.5 top-0.5 flex h-3.5 w-3.5 items-center justify-center rounded text-[10px] leading-none text-[#FCA5A5] hover:bg-[#EF4444]/25 hover:text-white"
                            >
                              ×
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* Compatible Tails at <Base> (<Model>) + Inline 1-Click Buy */}
                <div
                  data-testid="fl-compatible-tails-pane"
                  className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 p-1.5"
                >
                  <div className="mb-1 shrink-0 flex flex-wrap items-center justify-between gap-1.5">
                    <div className="min-w-0 text-[11px] font-semibold text-[var(--text-primary)] truncate">
                      {t('common:flightLine.compatibleTailsHeading', {
                        base: baseAirport?.iataCode ?? baseId,
                        model: selectedAircraftType?.name ?? aircraftTypeId,
                      })}
                    </div>
                    {selectedAircraftType &&
                      (inlineBuyBaseBlocked || inlineBuyInsufficientCash ? (
                        <div
                          data-testid="fl-inline-buy-blocked"
                          className="inline-flex items-center gap-1.5"
                        >
                          {inlineBuyBaseBlocked && baseAirport && (
                            <AviationStatusIcon
                              category={
                                inlineBuyBaseCompat.reason === 'HIGH_PLATEAU_UNCERTIFIED'
                                  ? 'high_plateau'
                                  : 'runway_short'
                              }
                              variant="blocked"
                              size={15}
                              title={
                                inlineBuyBaseCompat.reason === 'HIGH_PLATEAU_UNCERTIFIED'
                                  ? t('common:envelopeIssues.highPlateauTitle')
                                  : t('common:envelopeIssues.runwayTitle')
                              }
                              detail={
                                inlineBuyBaseCompat.reason === 'HIGH_PLATEAU_UNCERTIFIED'
                                  ? t('common:envelopeIssues.highPlateauDetail', {
                                      airport: `${baseAirport.iataCode} (${baseAirport.name})`,
                                      elevation: formatIntegerCount(
                                        baseAirport.elevationMeters,
                                        locale,
                                      ),
                                    })
                                  : inlineBuyBaseCompat.requiredRunwayMeters !== undefined
                                    ? t('common:envelopeIssues.runwayRequiredDetail', {
                                        airport: `${baseAirport.iataCode} (${baseAirport.name})`,
                                        runway: formatIntegerCount(
                                          baseAirport.longestRunwayMeters,
                                          locale,
                                        ),
                                        requiredRunway: formatIntegerCount(
                                          inlineBuyBaseCompat.requiredRunwayMeters,
                                          locale,
                                        ),
                                      })
                                    : t('common:envelopeIssues.runwayDetail', {
                                        airport: `${baseAirport.iataCode} (${baseAirport.name})`,
                                        runway: formatIntegerCount(
                                          baseAirport.longestRunwayMeters,
                                          locale,
                                        ),
                                      })
                              }
                              testId="fl-inline-buy-base-icon"
                              dataIssueKind={inlineBuyBaseCompat.reason}
                              dataIssueSeverity="error"
                            />
                          )}
                          {inlineBuyInsufficientCash && (
                            <AviationStatusIcon
                              category="insufficient_cash"
                              variant="blocked"
                              size={15}
                              title={t('common:fleet.insufficientCashShort')}
                              detail={t('common:fleet.insufficientCashShortfallDetail', {
                                required: formatDecimalCentsString(
                                  selectedAircraftType.purchasePriceCents,
                                  locale,
                                ),
                                available: formatDecimalCentsString(availableCashCents, locale),
                                shortfall: formatDecimalCentsString(
                                  inlineBuyShortfallCents,
                                  locale,
                                ),
                              })}
                              testId="fl-inline-buy-cash-icon"
                              dataIssueKind="INSUFFICIENT_CASH"
                              dataIssueSeverity="error"
                            />
                          )}
                        </div>
                      ) : (
                        <div className="inline-flex flex-wrap items-center justify-end gap-1">
                          {(() => {
                            const selectedImpact = isV1Positioning
                              ? marginalCommonalityByModelId?.get(selectedAircraftType.id)
                              : undefined;
                            return selectedImpact ? (
                              <MarginalCommonalityBadge
                                impact={selectedImpact}
                                compact
                                showDilution={false}
                                testId="fl-inline-buy-commonality-badge"
                              />
                            ) : null;
                          })()}
                          <button
                            type="button"
                            data-testid="fl-inline-buy-aircraft-btn"
                            disabled={isBuyingInline || isSubmitting}
                            title={inlineBuyTooltip}
                            onClick={() => {
                              void handleInlineBuyAircraft();
                            }}
                            className="inline-flex items-center gap-1 rounded-md border border-[var(--accent)]/60 bg-[var(--accent-soft)] px-2 py-0.5 text-[10px] font-semibold text-[var(--text-primary)] hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-45"
                          >
                            <AviationGlyphSvg category="cash" size={12} />
                            <span>
                              {isBuyingInline
                                ? t('common:fleet.buying')
                                : t('common:flightLine.inlineBuyButton', {
                                    model: selectedAircraftType.name,
                                    price: formatDecimalCentsString(
                                      selectedAircraftType.purchasePriceCents,
                                      locale,
                                    ),
                                  })}
                            </span>
                          </button>
                        </div>
                      ))}
                  </div>

                  {compatibleTails.length === 0 ? (
                    <div
                      data-testid="fl-no-compatible-tails"
                      className="rounded-lg border border-dashed border-[var(--border-subtle)] bg-[var(--bg-canvas)]/50 p-3 text-center text-[11px] text-[var(--text-secondary)]"
                    >
                      {t('common:flightLine.noCompatibleTailsBody', {
                        base: baseAirport?.iataCode ?? baseId,
                        model: selectedAircraftType?.name ?? aircraftTypeId,
                      })}
                    </div>
                  ) : (
                    <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto pr-0.5">
                        {compatibleTails.map((tail) => {
                          const evalRes = feasibilityByTailKey.get(tail.tailKey);
                          const isPinned = pinnedTailKey === tail.tailKey;
                          const blockMap = new Map<string, number>();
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
                            }
                          }
                          const util = computeAircraftScheduledUtilization({
                            rotations: tail.rotations,
                            blockMinutesByServiceId: blockMap,
                            fallbackBlockMinutes: 120,
                            minTurnaroundMinutes: minTurnaround,
                          });

                          const blockedReasons: {
                            readonly day: number;
                            readonly text: string;
                          }[] = [];
                          for (const d of activeWeekdays) {
                            const dayFeas = evalRes?.byWeekday[d];
                            if (
                              ownerTailKeyByWeekday[d] !== tail.tailKey &&
                              dayFeas &&
                              !dayFeas.fits &&
                              dayFeas.conflict
                            ) {
                              blockedReasons.push({
                                day: d,
                                text: formatTailConflictOneLine(
                                  dayFeas.conflict,
                                  t,
                                  baseUtcOffsetMinutes,
                                  axisTimeReference,
                                ),
                              });
                            }
                          }

                          const tailLiveLike: TailLiveStateLike | null =
                            isRealtime && tail.kind === 'committed' && tail.aircraftId
                              ? {
                                  aircraftId: tail.aircraftId,
                                  maintenanceBaseId: tail.baseId,
                                  currentAirportId: tail.currentAirportId ?? tail.baseId,
                                  groundOccupancyUntilMinute: tail.groundOccupancyUntilMinute,
                                  operationalState: tail.operationalState,
                                  pendingTransition: tail.pendingTransition,
                                  inFlightOccurrence: tail.inFlightOccurrence,
                                }
                              : null;
                          const tailOpDesc = tailLiveLike
                            ? describeTailOperationalState(
                                tCommon,
                                tailLiveLike,
                                iataByAirportId,
                                world.simMinute,
                              )
                            : null;
                          const hasAssignedDayOnThisDraft = activeWeekdays.some(
                            (d) => ownerTailKeyByWeekday[d] === tail.tailKey,
                          );
                          const tailStagingNotice =
                            tailLiveLike &&
                            tailOpDesc &&
                            tailOpDesc.opState !== 'idle_at_base' &&
                            hasAssignedDayOnThisDraft
                              ? describePostLandingStagingNotice(
                                  tCommon,
                                  tailLiveLike,
                                  iataByAirportId,
                                  'schedule',
                                )
                              : null;

                          return (
                            <div
                              key={tail.tailKey}
                              data-testid={`fl-candidate-tail-${tail.tailKey}`}
                              onMouseEnter={() => {
                                setHoveredTailKey(tail.tailKey);
                              }}
                              onMouseLeave={() => {
                                setHoveredTailKey((prev) => (prev === tail.tailKey ? null : prev));
                                setHoveredBlockedDay((prev) =>
                                  prev?.tailKey === tail.tailKey ? null : prev,
                                );
                              }}
                              className={`rounded-lg border p-1.5 transition ${
                                isPinned || hoveredTailKey === tail.tailKey
                                  ? 'border-[var(--accent)] bg-[var(--bg-surface-hover)]/70'
                                  : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60'
                              }`}
                            >
                              <div className="flex flex-wrap items-center justify-between gap-1">
                                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                                  <span className="font-mono font-bold text-[var(--text-primary)]">
                                    {tail.label}
                                  </span>
                                  {tailOpDesc ? (
                                    <span data-testid={`fl-tail-op-state-${tail.tailKey}`}>
                                      <StatusBadge tone={tailOpDesc.tone} label={tailOpDesc.label} />
                                    </span>
                                  ) : (
                                    <span
                                      className={`rounded px-1 py-0.5 text-[9px] font-semibold ${
                                        tail.kind === 'planned'
                                          ? 'bg-[#0EA5E9]/20 text-[#7DD3FC]'
                                          : 'bg-[#10B981]/15 text-[#6EE7B7]'
                                      }`}
                                    >
                                      {tail.kind === 'planned'
                                        ? t('common:flightLine.plannedTailBadge')
                                        : t('common:flightLine.ownedTailBadge')}
                                    </span>
                                  )}
                                  <span className="text-[10px] text-[var(--text-secondary)]">
                                    {tail.configuredSeats}s ·{' '}
                                    {formatBpsPercent(util.utilizationBps, locale)}
                                  </span>
                                </div>

                                <div className="flex items-center gap-1">
                                  <button
                                    type="button"
                                    data-testid={`fl-pin-ghost-${tail.tailKey}`}
                                    onClick={() => {
                                      setPinnedTailKey((prev) =>
                                        prev === tail.tailKey ? null : tail.tailKey,
                                      );
                                    }}
                                    className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold ${
                                      isPinned
                                        ? 'border-[var(--accent)] bg-[var(--accent)] text-white'
                                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                                    }`}
                                  >
                                    {isPinned
                                      ? t('common:flightLine.pinnedToGantt')
                                      : t('common:flightLine.pinToGantt')}
                                  </button>
                                  <button
                                    type="button"
                                    data-testid={`fl-assign-all-fit-${tail.tailKey}`}
                                    disabled={!evalRes || evalRes.fitWeekdays.length === 0}
                                    onClick={() => {
                                      handleAssignAllFitDays(tail.tailKey);
                                    }}
                                    className="rounded border border-[var(--accent)]/60 bg-[var(--accent-soft)] px-2 py-0.5 text-[10px] font-semibold text-[var(--text-primary)] hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-45"
                                  >
                                    {t('common:flightLine.assignAllFitDays')}
                                  </button>
                                </div>
                              </div>

                              {/* Mon..Sun per-cycle assignment buttons */}
                              <div className="mt-1 grid grid-cols-7 gap-1">
                                {WEEKDAY_KEYS.map((dayKey, dayIdx) => {
                                  const isActive = activeWeekdays.includes(dayIdx);
                                  const isAssignedHere =
                                    ownerTailKeyByWeekday[dayIdx] === tail.tailKey;
                                  const otherOwner =
                                    ownerTailKeyByWeekday[dayIdx] && !isAssignedHere
                                      ? tailByKey.get(ownerTailKeyByWeekday[dayIdx])
                                      : null;
                                  const feas = evalRes?.byWeekday[dayIdx];
                                  const canAssign =
                                    isActive && (isAssignedHere || Boolean(feas?.fits));
                                  const isBlockedDay = isActive && !isAssignedHere && !canAssign;
                                  const reasonText =
                                    !isAssignedHere && feas?.conflict
                                      ? formatTailConflictOneLine(
                                          feas.conflict,
                                          t,
                                          baseUtcOffsetMinutes,
                                          axisTimeReference,
                                        )
                                      : undefined;

                                  return (
                                    <div
                                      key={dayKey}
                                      data-testid={`fl-assign-day-wrap-${tail.tailKey}-${String(dayIdx)}`}
                                      onMouseEnter={() => {
                                        if (isBlockedDay) {
                                          setHoveredBlockedDay({
                                            tailKey: tail.tailKey,
                                            dayIndex: dayIdx,
                                          });
                                        }
                                      }}
                                      onMouseLeave={() => {
                                        setHoveredBlockedDay((prev) =>
                                          prev?.tailKey === tail.tailKey &&
                                          prev.dayIndex === dayIdx
                                            ? null
                                            : prev,
                                        );
                                      }}
                                      title={reasonText}
                                      className="min-w-0"
                                    >
                                      <button
                                        type="button"
                                        data-testid={`fl-assign-day-${tail.tailKey}-${String(dayIdx)}`}
                                        disabled={!canAssign}
                                        title={reasonText}
                                        onClick={() => {
                                          handleToggleDayTailAssignment(tail.tailKey, dayIdx);
                                        }}
                                        className={`w-full rounded border px-0.5 py-0.5 text-[10px] font-semibold transition ${
                                          !isActive
                                            ? 'cursor-not-allowed border-[var(--border-subtle)]/30 bg-[var(--bg-canvas)]/20 text-[var(--text-muted)] opacity-40'
                                            : isAssignedHere
                                              ? 'border-[#3B82F6] bg-[#3B82F6] text-white'
                                              : canAssign
                                                ? 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:border-[var(--accent)] hover:bg-[var(--accent-soft)]'
                                                : 'cursor-not-allowed border-[#EF4444]/40 bg-[#EF4444]/10 text-[#FCA5A5]'
                                        }`}
                                      >
                                        <div>{t(`common:schedule.weekdays.${dayKey}`)}</div>
                                        {otherOwner && (
                                          <div className="truncate text-[8px] opacity-75">
                                            {otherOwner.label}
                                          </div>
                                        )}
                                      </button>
                                    </div>
                                  );
                                })}
                              </div>

                              {/* Crisp 1-line conflict reason(s) for blocked days */}
                              {blockedReasons.length > 0 && (() => {
                                const fullConflictText = blockedReasons
                                  .map(
                                    (r) =>
                                      `${t(`common:schedule.weekdays.${WEEKDAY_KEYS[r.day] ?? 'mon'}`)}: ${r.text}`,
                                  )
                                  .join(' · ');
                                const summaryConflictText = `${blockedReasons
                                  .slice(0, 2)
                                  .map(
                                    (r) =>
                                      `${t(`common:schedule.weekdays.${WEEKDAY_KEYS[r.day] ?? 'mon'}`)}: ${r.text}`,
                                  )
                                  .join(' · ')}${
                                  blockedReasons.length > 2
                                    ? ` (+${String(blockedReasons.length - 2)})`
                                    : ''
                                }`;
                                return (
                                  <div
                                    data-testid={`fl-conflict-reason-${tail.tailKey}`}
                                    title={fullConflictText}
                                    className="mt-1 h-4 leading-4 truncate text-[10px] text-[#FCA5A5]"
                                  >
                                    {summaryConflictText}
                                  </div>
                                );
                              })()}
                              {tailStagingNotice && (
                                <div
                                  data-testid={`fl-tail-staging-note-${tail.tailKey}`}
                                  title={tailStagingNotice}
                                  className="mt-1 truncate text-[10px] text-[#FDE68A]"
                                >
                                  ▲ {tailStagingNotice}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>
              </div>
          )}
        </div>

        {/* DOCKED BOTTOM 7-DAY FLIGHT LINE MAIN GANTT (always visible above footer) */}
        {stop1Valid && (
          <div data-testid="fl-docked-gantt-region" className="shrink-0 px-3.5 pb-1.5">
            <MainGanttWithGhost
              testId="fl-main-gantt"
              title={`${t('common:flightLine.mainGanttTitle')} · ${refAxisFullLabel}`}
              subtitle={
                activeGhostTail
                  ? t(
                      requireBaseMaintenance
                        ? 'common:flightLine.ghostOverlayActiveSubtitle'
                        : 'common:flightLine.ghostOverlayActiveSubtitleRealtime',
                      {
                        tail: activeGhostTail.label,
                      },
                    )
                  : t('common:flightLine.mainGanttSubtitle')
              }
              primaryBars={mainGanttPrimaryBars}
              ghostBars={ghostBars}
              clockMode={worldClockMode}
              currentMinuteOfWeek={
                isRealtime ? floorMod(world.simMinute + displayOffsetMinutes, MINUTES_PER_WEEK) : null
              }
              compact
              docked
              reserveGhostSpace
              headerRight={
                pinnedTailKey ? (
                  <button
                    type="button"
                    onClick={() => {
                      setPinnedTailKey(null);
                    }}
                    className="rounded-md border border-[var(--accent)]/60 bg-[var(--accent-soft)] px-2 py-0.5 text-[10px] font-semibold text-[var(--text-primary)]"
                  >
                    {t('common:flightLine.unpinGhostButton', {
                      tail: tailByKey.get(pinnedTailKey)?.label ?? pinnedTailKey,
                    })}
                  </button>
                ) : null
              }
            />
          </div>
        )}

        {/* Pinned Footer: Inline Error / Notice / Forecast Pill + Save Actions */}
        <div className="shrink-0 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2 space-y-1.5">
          {submitError && (
            <div
              data-testid="fl-submit-error"
              role="alert"
              className="rounded-lg border border-[#EF4444]/60 bg-[#EF4444]/14 px-3 py-1 text-xs text-[#FCA5A5]"
            >
              ✕ {submitError}
            </div>
          )}

          {inlineBuyNotice && (
            <div
              data-testid="fl-inline-buy-notice"
              role="status"
              className="rounded-lg border border-[#10B981]/50 bg-[#10B981]/12 px-3 py-1 text-xs text-[#A7F3D0]"
            >
              ✓ {inlineBuyNotice}
            </div>
          )}

          <div className="flex flex-nowrap items-center justify-between gap-2">
            <div className="flex flex-1 items-center gap-2 min-w-0">
              {editingFlightLine && !confirmDeleteOpen && (
                <button
                  type="button"
                  data-testid="fl-delete-btn"
                  disabled={isSubmitting || isBuyingInline}
                  onClick={() => {
                    setConfirmDeleteOpen(true);
                  }}
                  className="shrink-0 rounded-lg border border-[#EF4444]/50 px-2.5 py-1 text-xs font-semibold text-[#FCA5A5] hover:bg-[#EF4444]/15 disabled:opacity-45"
                >
                  {t('common:flightLine.deleteFlightLine')}
                </button>
              )}
              {editingFlightLine && confirmDeleteOpen && (
                <div className="flex items-center gap-2 rounded-lg border border-[#EF4444]/60 bg-[#EF4444]/12 px-2.5 py-1 text-xs">
                  <span className="text-[#FCA5A5]">
                    {t('common:flightLine.confirmDeletePrompt')}
                  </span>
                  <button
                    type="button"
                    data-testid="fl-confirm-delete-btn"
                    disabled={isSubmitting}
                    onClick={() => {
                      void handleDelete();
                    }}
                    className="rounded bg-[#EF4444] px-2 py-0.5 font-semibold text-white hover:brightness-110"
                  >
                    {t('common:actions.confirm')}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmDeleteOpen(false);
                    }}
                    className="text-[var(--text-secondary)] hover:underline"
                  >
                    {t('common:actions.cancel')}
                  </button>
                </div>
              )}

              {!submitError && stop1Valid && highestActiveLegIssue ? (() => {
                const copy = formatEnvelopeIssueCopy(highestActiveLegIssue, t, locale);
                const isWarn = highestActiveLegIssue.severity === 'warning';
                return (
                  <div
                    data-testid="fl-envelope-blocking-banner"
                    role="status"
                    title={`${copy.title}: ${copy.detail}`}
                    className={`min-w-0 truncate rounded-md border px-2 py-1 text-[10px] ${
                      isWarn
                        ? 'border-[#F59E0B]/50 bg-[#F59E0B]/10 text-[#FDE68A]'
                        : 'border-[#EF4444]/60 bg-[#EF4444]/14 text-[#FCA5A5]'
                    }`}
                  >
                    <span className="font-semibold">{copy.title}:</span> {copy.detail}
                  </div>
                );
              })() : forecastData && compiledPlan && stop1Valid && (
                <div
                  data-testid="fl-forecast-summary"
                  className={`truncate rounded-md border px-2 py-1 text-[10px] ${
                    forecastData.valid
                      ? 'border-[#10B981]/50 bg-[#10B981]/10 text-[#A7F3D0]'
                      : 'border-[#EF4444]/50 bg-[#EF4444]/12 text-[#FCA5A5]'
                  }`}
                >
                  {forecastData.valid ? (
                    <span>
                      ✓{' '}
                      {t('common:flightLine.forecastValidSummary', {
                        occurrences: forecastData.occurrences.length,
                      })}{' '}
                      ·{' '}
                      {t('common:flightLine.forecastDemandSummary', {
                        pax: forecastData.totals.estimatedPassengers,
                        lf: formatDecimalCentsString(
                          forecastData.totals.estimatedContributionCents,
                          locale,
                        ),
                      })}
                    </span>
                  ) : (
                    <span>
                      ✕{' '}
                      {forecastData.conflicts
                        .map((c) => translateApiError(t, c, locale))
                        .join(' · ')}
                    </span>
                  )}
                </div>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                data-testid="fl-cancel-btn"
                onClick={onClose}
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-1 text-xs font-semibold text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]"
              >
                {t('common:actions.cancel')}
              </button>
              <button
                type="button"
                data-testid="fl-save-btn"
                disabled={!canSave}
                onClick={() => {
                  void handleSave();
                }}
                className="at-accent-btn rounded-lg px-3.5 py-1 text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-45"
              >
                {isSubmitting
                  ? t('common:states.saving')
                  : assignedCycleCount > 0
                    ? t('common:flightLine.saveWithAssignedCount', {
                        assigned: assignedCycleCount,
                        total: activeWeekdays.length,
                      })
                    : t('common:flightLine.saveUnassigned')}
              </button>
            </div>
          </div>
        </div>
      </div>
    </GameDialog>
  );
}
