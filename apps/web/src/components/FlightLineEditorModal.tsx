import {
  MINUTES_PER_DAY,
  MINUTES_PER_WEEK,
  asAircraftTypeId,
  asAirportId,
  compareCodepoint,
  floorMod,
  hasRealAircraftPhysics,
  type AircraftTypeFixture,
  type AirportId,
  type FlightLineTemplate,
  type FlightLineTimeReference,
  type FlightLineView,
  type ForecastResponse,
  type PublicAirportView,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import { useEffect, useMemo, useState } from 'react';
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
  formatUsdCents,
  translateApiError,
} from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import { findMaxLegalBoardedPassengers } from '../screens/aircraftPhysicsUi.js';
import {
  allocateFlightLineIdentifiers,
  buildCandidateTailGhostLayer,
  buildEffectiveTailSnapshots,
  computeFlightLineCycleUtcDeparture,
  computeFlightLineTimings,
  computeGreedyAssignAllFitDays,
  deriveApexSafeThroughCandidates,
  evaluateTailForFlightLine,
  formatDurationMinutes,
  formatMinuteOfDayHHMM,
  formatTailConflictOneLine,
  formatUtcOffsetLabel,
  resolveFlightLineCycleAssignments,
  synthesizeLegacyFlightLines,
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
  pickDefaultDestinationForBase,
  validateLegPhysicalCompatibility,
} from '../screens/scheduleHelpers.js';
import {
  useAppStore,
  type FlightLineEditorStep,
  type FlightLineEditorTarget,
} from '../state/useAppStore.js';
import { AirportPicker } from './AirportPicker.js';
import { GameDialog } from './GameDialog.js';
import { MainGanttWithGhost, type PrimaryGanttBar } from './MainGanttWithGhost.js';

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
  const recentAirportIds = useAppStore((s) => s.recentAirportIds);
  const startMapPick = useAppStore((s) => s.startMapPick);
  const setFlightLineEditorDirty = useAppStore((s) => s.setFlightLineEditorDirty);
  const setActiveScreen = useAppStore((s) => s.setActiveScreen);

  const fleetQuery = useFleetQuery(open ? world.worldId : null, world.stateVersion);
  const routesQuery = useRoutesQuery(open ? world.worldId : null, world.stateVersion, 'own');
  const planProjectionQuery = usePlanProjectionQuery(
    open ? world.worldId : null,
    world.stateVersion,
    world.planQueueRevision,
  );

  const submitBatch = useSubmitCommandBatchMutation(world.worldId);
  const amendBatch = useAmendCommandBatchMutation(world.worldId);
  const forecastMutation = useForecastBatchMutation(world.worldId);

  const airportById = useMemo(() => {
    const map = new Map<string, PublicAirportView>();
    for (const ap of airports) map.set(ap.id, ap);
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
    });
  }, [aircraftTypeById, fleetQuery.data?.fleet, pendingPlans, plannedFleet]);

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

  // Draft state
  const [step, setStep] = useState<FlightLineEditorStep>(target.initialStep ?? 1);
  const [stopAirportIds, setStopAirportIds] = useState<AirportId[]>([]);
  const [aircraftTypeId, setAircraftTypeId] = useState<string>('');
  const [modelSearch, setModelSearch] = useState('');
  const [modelChangeNotice, setModelChangeNotice] = useState<string | null>(null);
  const [timeReference, setTimeReference] = useState<FlightLineTimeReference>('base_local');
  const [departureMinute, setDepartureMinute] = useState<number>(480); // 08:00
  const [activeWeekdays, setActiveWeekdays] = useState<number[]>([0, 1, 2, 3, 4, 5, 6]);
  const [legDwellMinutes, setLegDwellMinutes] = useState<number[]>([45, 45]);
  const [cascadeDwells, setCascadeDwells] = useState<boolean>(true);
  const [flightNumberPrefix, setFlightNumberPrefix] = useState<string>('');
  const [legFlightNumbers, setLegFlightNumbers] = useState<string[]>([]);
  const [legOverrides, setLegOverrides] = useState<Record<number, FlightLineLegDraftOverride>>({});
  const [throughOverrides, setThroughOverrides] = useState<
    Record<string, { readonly enabled?: boolean; readonly fareDollars?: string }>
  >({});
  const [ownerTailKeyByWeekday, setOwnerTailKeyByWeekday] = useState<
    Record<number, string | null>
  >({});
  const [hoveredTailKey, setHoveredTailKey] = useState<string | null>(null);
  const [pinnedTailKey, setPinnedTailKey] = useState<string | null>(null);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [forecastData, setForecastData] = useState<ForecastResponse | null>(null);

  const [hydratedTargetKey, setHydratedTargetKey] = useState<string>('');
  const dataReady =
    airports.length > 0 &&
    !fleetQuery.isLoading &&
    !routesQuery.isLoading &&
    !planProjectionQuery.isLoading;

  const targetIdentityKey = `${world.worldId}:${target.flightLineId ?? 'new'}:${target.initialServiceId ?? ''}:${target.initialBaseId ?? ''}:${target.initialDestinationId ?? ''}:${String(target.initialStep ?? 1)}`;

  // Hydrate draft once per opened target when data is ready (render-phase state sync, avoiding cascading useEffect setState)
  if (open && dataReady && hydratedTargetKey !== targetIdentityKey) {
    setHydratedTargetKey(targetIdentityKey);
    setSubmitError(null);
    setModelChangeNotice(null);
    setConfirmDeleteOpen(false);
    setHoveredTailKey(null);
    setPinnedTailKey(null);
    setForecastData(null);

    if (editingFlightLine) {
      setStep(target.initialStep ?? 1);
      setStopAirportIds([...editingFlightLine.stopAirportIds]);
      setAircraftTypeId(editingFlightLine.aircraftTypeId);
      setTimeReference(editingFlightLine.timeReference);
      setDepartureMinute(editingFlightLine.departureMinute);
      setActiveWeekdays([...editingFlightLine.activeWeekdays]);
      setLegDwellMinutes([...editingFlightLine.legDwellMinutes]);
      setFlightNumberPrefix(editingFlightLine.flightNumberPrefix);
      setLegFlightNumbers([...editingFlightLine.legFlightNumbers]);
      setLegOverrides({});
      setThroughOverrides({});
      const ownership = cycleAssignmentsByFlId.get(editingFlightLine.id);
      const nextOwners: Record<number, string | null> = {};
      for (const d of editingFlightLine.activeWeekdays) {
        nextOwners[d] = ownership?.ownerByWeekday[d]?.tailKey ?? null;
      }
      setOwnerTailKeyByWeekday(nextOwners);
    } else {
      // Creating a new Flight Line
      setStep(target.initialStep ?? 1);
      const resolvedBase: AirportId = (() => {
        if (target.initialStopAirportIds?.[0] && eligibleBaseSet.has(target.initialStopAirportIds[0])) {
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

      let initStops: AirportId[];
      if (target.initialStopAirportIds && target.initialStopAirportIds.length >= 2) {
        const rest = target.initialStopAirportIds.filter((id) => id !== resolvedBase);
        initStops = [resolvedBase, ...rest.slice(0, 4)];
      } else {
        const candidateDest =
          target.initialDestinationId && target.initialDestinationId !== resolvedBase
            ? target.initialDestinationId
            : target.initialBaseId && target.initialBaseId !== resolvedBase
              ? target.initialBaseId
              : null;
        if (candidateDest) {
          initStops = [resolvedBase, candidateDest];
        } else {
          const baseAp = airportById.get(resolvedBase);
          const firstType = aircraftTypes[0] ?? null;
          const picked = pickDefaultDestinationForBase(baseAp, airports, firstType);
          initStops = picked ? [resolvedBase, picked.id] : [resolvedBase];
        }
      }
      setStopAirportIds(initStops);

      // Default Step 2 model: prefer an owned/planned model stationed at Stop 1 that fits the route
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
      const origAp = airportById.get(initStops[0] ?? '');
      const destAp = airportById.get(initStops[1] ?? '');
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
                }).issues.length === 0
              );
            })
          : preferredOrder[0];
      const chosenType = fitModel ?? preferredOrder[0] ?? null;
      setAircraftTypeId(chosenType?.id ?? '');
      const minTurn = chosenType?.turnaroundMinutes ?? 45;
      const legCount = Math.max(2, (initStops.length - 1) * 2);
      setLegDwellMinutes(Array.from({ length: legCount }, () => minTurn));
      setTimeReference('base_local');
      setDepartureMinute(480);
      setActiveWeekdays([...ALL_WEEKDAYS]);
      setFlightNumberPrefix('');
      setLegFlightNumbers([]);
      setLegOverrides({});
      setThroughOverrides({});
      setOwnerTailKeyByWeekday({});
    }
  }

  const selectedAircraftType = aircraftTypeById.get(aircraftTypeId) ?? null;
  const minTurnaround = selectedAircraftType?.turnaroundMinutes ?? 45;

  const stop1Valid =
    stopAirportIds.length >= 2 &&
    stopAirportIds.length <= 5 &&
    eligibleBaseSet.has(stopAirportIds[0] ?? '') &&
    new Set(stopAirportIds).size === stopAirportIds.length;
  const step2Valid = stop1Valid && selectedAircraftType !== null;

  const expectedLegCount = Math.max(0, (stopAirportIds.length - 1) * 2);
  const normalizedDwells = useMemo(() => {
    const arr: number[] = [];
    for (let i = 0; i < expectedLegCount; i += 1) {
      arr.push(Math.max(minTurnaround, Math.trunc(legDwellMinutes[i] ?? minTurnaround)));
    }
    return arr;
  }, [expectedLegCount, legDwellMinutes, minTurnaround]);

  const allocatedIds = useMemo(
    () =>
      allocateFlightLineIdentifiers({
        existingFlightLineId: editingFlightLine?.id ?? null,
        existingFlightNumberPrefix: flightNumberPrefix || editingFlightLine?.flightNumberPrefix || null,
        existingLegFlightNumbers:
          legFlightNumbers.length === expectedLegCount
            ? legFlightNumbers
            : editingFlightLine?.legFlightNumbers ?? [],
        existingLegServiceIds: editingFlightLine?.legServiceIds ?? [],
        existingFlightLines: allEffectiveFlightLines,
        existingServices: effectiveServicesBundle.services,
        stopAirportIds,
        airportById,
        airlineName: world.player.name,
      }),
    [
      airportById,
      allEffectiveFlightLines,
      editingFlightLine?.flightNumberPrefix,
      editingFlightLine?.id,
      editingFlightLine?.legFlightNumbers,
      editingFlightLine?.legServiceIds,
      effectiveServicesBundle.services,
      expectedLegCount,
      flightNumberPrefix,
      legFlightNumbers,
      stopAirportIds,
      world.player.name,
    ],
  );

  const timings = useMemo(
    () =>
      computeFlightLineTimings({
        stopAirportIds,
        aircraftType: selectedAircraftType,
        airportById,
        timeReference,
        departureMinute,
        legDwellMinutes: normalizedDwells,
        legFlightNumbers: allocatedIds.legFlightNumbers,
        legServiceIds: allocatedIds.legServiceIds,
        existingServices: effectiveServicesBundle.services,
        legOverrides,
      }),
    [
      airportById,
      allocatedIds.legFlightNumbers,
      allocatedIds.legServiceIds,
      departureMinute,
      effectiveServicesBundle.services,
      legOverrides,
      normalizedDwells,
      selectedAircraftType,
      stopAirportIds,
      timeReference,
    ],
  );

  const savedDraftFares = editingFlightLine?.throughDraftFares;
  const throughOffers = useMemo(
    () =>
      deriveApexSafeThroughCandidates({
        flightLineId: allocatedIds.flightLineId,
        stopAirportIds,
        legs: timings.legs,
        existingThroughServices: effectiveServicesBundle.throughServices,
        ...(savedDraftFares ? { savedDraftFares } : {}),
        overrides: throughOverrides,
        airportById,
      }),
    [
      airportById,
      allocatedIds.flightLineId,
      effectiveServicesBundle.throughServices,
      savedDraftFares,
      stopAirportIds,
      throughOverrides,
      timings.legs,
    ],
  );

  const baseId = stopAirportIds[0] ?? world.player.homeAirportId;
  const baseAirport = airportById.get(baseId);
  const baseUtcOffsetMinutes = baseAirport?.utcOffsetMinutes ?? 0;
  const displayOffsetMinutes = timeReference === 'base_local' ? baseUtcOffsetMinutes : 0;
  const nextBoundaryMinute =
    planProjectionQuery.data?.nextBoundaryMinute ??
    Math.ceil(world.simMinute / MINUTES_PER_WEEK) * MINUTES_PER_WEEK;

  // Candidate tails matching Stop 1 base + Step 2 aircraftTypeId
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

  const flightLineLabelByRotationId = useMemo(() => {
    const map = new Map<string, string>();
    for (const fl of allEffectiveFlightLines) {
      for (let d = 0; d < 7; d += 1) {
        map.set(`ROT_${String(fl.id)}_D${String(d + 1)}`, `${fl.flightNumberPrefix} (${fl.id})`);
      }
    }
    return map;
  }, [allEffectiveFlightLines]);

  const draftFlightLineTemplate: FlightLineTemplate | null = useMemo(() => {
    if (!stop1Valid || !selectedAircraftType || activeWeekdays.length === 0) return null;
    const sortedDays = [...new Set(activeWeekdays)].sort((a, b) => a - b);
    return {
      id: allocatedIds.flightLineId,
      flightNumberPrefix: allocatedIds.flightNumberPrefix,
      legFlightNumbers: [...allocatedIds.legFlightNumbers],
      baseId,
      stopAirportIds: [...stopAirportIds],
      aircraftTypeId: asAircraftTypeId(selectedAircraftType.id),
      timeReference,
      departureMinute,
      legDwellMinutes: [...normalizedDwells],
      activeWeekdays: sortedDays,
      legServiceIds: [...allocatedIds.legServiceIds],
      throughDraftFares: throughOffers
        .filter((o) => o.detourValid)
        .map((o) => ({
          chainKey: o.chainKey,
          throughServiceId: o.throughServiceId,
          legServiceIds: [...o.serviceIds],
          fareCents: o.fareCents,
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
    normalizedDwells,
    selectedAircraftType,
    stop1Valid,
    stopAirportIds,
    throughOffers,
    timeReference,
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
  ]);

  // Active Ghost Overlay tail (hover overrides pin, or pinned tail)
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
  ]);

  // Build Main Gantt primary bars for this Flight Line's active cycles
  const mainGanttPrimaryBars: readonly PrimaryGanttBar[] = useMemo(() => {
    if (!draftFlightLineTemplate) return [];
    const ghostEval = activeGhostTailKey ? feasibilityByTailKey.get(activeGhostTailKey) : null;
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
      const isGhostConflict = Boolean(
        activeGhostTailKey &&
          ownerKey !== activeGhostTailKey &&
          ghostEval &&
          ghostEval.byWeekday[day] &&
          !ghostEval.byWeekday[day].fits,
      );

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
        for (const seg of segs) {
          const s0 = seg[0];
          const s1 = seg[1];
          if (s0 === undefined || s1 === undefined) continue;
          let cursor = s0;
          let part = 0;
          while (cursor < s1) {
            const dIdx = Math.floor(cursor / MINUTES_PER_DAY);
            const sliceEnd = Math.min(s1, (dIdx + 1) * MINUTES_PER_DAY);
            const style: PrimaryGanttBar['style'] = isGhostConflict
              ? 'conflict'
              : ownerTail
                ? ownerTail.kind === 'planned'
                  ? 'planned'
                  : 'assigned'
                : 'unassigned';
            bars.push({
              id: `fl-bar-d${String(day)}-l${String(leg.legIndex)}-p${String(part)}`,
              dayIndex: dIdx,
              startMinOfDay: cursor - dIdx * MINUTES_PER_DAY,
              endMinOfDay: sliceEnd - dIdx * MINUTES_PER_DAY,
              label: `${leg.flightNumber} ${leg.originIata}→${leg.destinationIata}`,
              sublabel: ownerTail ? ownerTail.label : t('common:flightLine.noPlaneShort'),
              style,
            });
            cursor = sliceEnd;
            part += 1;
          }
        }
      }
    }
    return bars;
  }, [
    activeGhostTailKey,
    baseUtcOffsetMinutes,
    displayOffsetMinutes,
    draftFlightLineTemplate,
    feasibilityByTailKey,
    ownerTailKeyByWeekday,
    t,
    tailByKey,
    timings.legs,
  ]);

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
      batchTag: `fl-${String(draftFlightLineTemplate.id).toLowerCase()}-v${String(world.stateVersion)}-q${String(world.planQueueRevision ?? 0)}`,
    });
  }, [
    baseUtcOffsetMinutes,
    draftFlightLineTemplate,
    editingFlightLine,
    effectiveServicesBundle.throughServices,
    effectiveTails,
    nextBoundaryMinute,
    ownerTailKeyByWeekday,
    pendingPlans,
    throughOffers,
    timings.legs,
    world.planQueueRevision,
    world.playerAirlineId,
    world.stateVersion,
    world.worldId,
  ]);

  // Debounced live non-mutating forecast on Steps 3 & 4
  const forecastKey = useMemo(
    () => (compiledPlan ? JSON.stringify(compiledPlan) : ''),
    [compiledPlan],
  );
  useEffect(() => {
    if (!open || !compiledPlan || (step !== 3 && step !== 4)) return;
    const timer = window.setTimeout(() => {
      const amendBatches = compiledPlan.amendItems.map((item) => ({
        batchId: item.batchId,
        batch: item.batch,
      }));
      forecastMutation.mutate(
        {
          ...(compiledPlan.trailingBatch ? { batch: compiledPlan.trailingBatch } : {}),
          ...(amendBatches.length > 0 ? { amendBatches } : {}),
          expectedQueueRevision: world.planQueueRevision ?? 0,
        },
        {
          onSuccess: (res) => {
            setForecastData(res);
          },
        },
      );
    }, 250);
    return () => { window.clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [forecastKey, open, step, world.planQueueRevision]);

  const markDirty = () => {
    setFlightLineEditorDirty(true);
    setSubmitError(null);
  };

  // Handlers
  const handleSelectBase = (nextBaseStr: string) => {
    const nextBase = asAirportId(nextBaseStr);
    if (!eligibleBaseSet.has(nextBase) || nextBase === stopAirportIds[0]) return;
    markDirty();
    const rest = stopAirportIds.slice(1).filter((id) => id !== nextBase);
    const nextStops = rest.length > 0 ? [nextBase, ...rest] : [nextBase];
    setStopAirportIds(nextStops);
    // Unassign tails from old base
    const hadAssigned = Object.values(ownerTailKeyByWeekday).some(Boolean);
    if (hadAssigned) {
      setOwnerTailKeyByWeekday({});
      setModelChangeNotice(t('common:flightLine.baseChangedUnassignedNotice'));
    }
  };

  const handleChangeStop = (idx: number, nextAirportStr: string) => {
    const nextAp = asAirportId(nextAirportStr);
    if (!nextAp) return;
    markDirty();
    const nextStops = [...stopAirportIds];
    nextStops[idx] = nextAp;
    setStopAirportIds(nextStops);
  };

  const handleAddStop = () => {
    if (stopAirportIds.length >= 5) return;
    markDirty();
    const usedSet = new Set<string>(stopAirportIds);
    const lastAp = airportById.get(stopAirportIds[stopAirportIds.length - 1] ?? baseId);
    const candidate =
      airports.find((ap) => !usedSet.has(ap.id) && ap.movementsPerHour > 0) ??
      pickDefaultDestinationForBase(lastAp, airports, selectedAircraftType);
    if (candidate && !usedSet.has(candidate.id)) {
      setStopAirportIds([...stopAirportIds, candidate.id]);
    }
  };

  const handleRemoveStop = (idx: number) => {
    if (idx === 0 || stopAirportIds.length <= 2) return;
    markDirty();
    setStopAirportIds(stopAirportIds.filter((_, i) => i !== idx));
  };

  const handlePickChainOnMap = () => {
    startMapPick({
      mode: 'stop_chain',
      title: t('common:flightLine.mapPickTitle'),
      instruction: t('common:flightLine.mapPickInstruction'),
      initialSelectedIds: stopAirportIds,
      minCount: 2,
      maxCount: 5,
      lockFirstStop: true,
      loopPattern: 'out_and_back',
      onConfirm: (picked) => {
        if (picked.length >= 2) {
          markDirty();
          setStopAirportIds([...picked]);
        }
      },
    });
  };

  const handleSelectModel = (nextTypeId: string) => {
    if (nextTypeId === aircraftTypeId) return;
    markDirty();
    const prevAssignedKeys = new Set(
      Object.values(ownerTailKeyByWeekday).filter((k): k is string => Boolean(k)),
    );
    const nextModel = aircraftTypeById.get(nextTypeId);
    setAircraftTypeId(nextTypeId);
    if (nextModel) {
      setLegDwellMinutes((prev) =>
        prev.map((d) => Math.max(nextModel.turnaroundMinutes, d)),
      );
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
  };

  const handleToggleActiveWeekday = (day: number) => {
    markDirty();
    const exists = activeWeekdays.includes(day);
    if (exists) {
      if (activeWeekdays.length <= 1) return; // keep at least 1 active day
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
    const curHour = Math.floor(departureMinute / 60);
    const curMin = departureMinute % 60;
    const nudged = nudgeLocalTime(curHour, curMin, deltaMin);
    setDepartureMinute(nudged.hour * 60 + nudged.minute);
  };

  const handleDwellChange = (legIdx: number, nextDwell: number) => {
    markDirty();
    const clamped = Math.max(minTurnaround, Math.min(2880, Math.trunc(nextDwell || minTurnaround)));
    setLegDwellMinutes((prev) => {
      const next = Array.from(
        { length: expectedLegCount },
        (_, i) => prev[i] ?? minTurnaround,
      );
      const prevVal = next[legIdx] ?? minTurnaround;
      const delta = clamped - prevVal;
      next[legIdx] = clamped;
      if (!cascadeDwells && legIdx + 1 < next.length && delta !== 0) {
        next[legIdx + 1] = Math.max(minTurnaround, (next[legIdx + 1] ?? minTurnaround) - delta);
      }
      return next;
    });
  };

  const handleToggleDayTailAssignment = (tailKey: string, day: number) => {
    markDirty();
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
    });
    if (added.length === 0) return;
    markDirty();
    setOwnerTailKeyByWeekday((prev) => {
      const next = { ...prev };
      for (const d of added) next[d] = tailKey;
      return next;
    });
  };

  const handleSave = async () => {
    if (!compiledPlan || !draftFlightLineTemplate) return;
    setIsSubmitting(true);
    setSubmitError(null);
    const submitPlan = compileFlightLineSubmissionPlan({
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
      batchTag: `fl-${String(draftFlightLineTemplate.id).toLowerCase()}-v${String(world.stateVersion)}-q${String(world.planQueueRevision ?? 0)}-${nextFlightLineBatchNonce()}`,
    });
    let currentQueueRevision = world.planQueueRevision ?? 0;
    try {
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
        });
        currentQueueRevision = res.planQueueRevision;
      }
      if (submitPlan.trailingBatch) {
        await submitBatch.mutateAsync({
          batch: submitPlan.trailingBatch,
          expectedQueueRevision: currentQueueRevision,
          label: `${draftFlightLineTemplate.flightNumberPrefix} (${timings.legs[0]?.originIata ?? ''}↔${timings.legs[Math.max(0, stopAirportIds.length - 2)]?.destinationIata ?? ''})`,
        });
      }
      setFlightLineEditorDirty(false);
      onClose();
    } catch (err) {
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
    setIsSubmitting(true);
    setSubmitError(null);
    const delPlan = compileDeleteFlightLineSubmissionPlan({
      flightLine: editingFlightLine,
      isPersisted: isEditingPersisted,
      otherFlightLines: allEffectiveFlightLines,
      allTails: effectiveTails,
      pendingPlans,
      existingThroughServices: effectiveServicesBundle.throughServices,
      nextBoundaryMinute,
      worldId: world.worldId,
      airlineId: world.playerAirlineId,
      expectedVersion: world.stateVersion,
      batchTag: `delfl-${String(editingFlightLine.id).toLowerCase()}-v${String(world.stateVersion)}-q${String(world.planQueueRevision ?? 0)}-${nextFlightLineBatchNonce()}`,
    });
    let currentQueueRevision = world.planQueueRevision ?? 0;
    try {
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
        });
        currentQueueRevision = res.planQueueRevision;
      }
      if (delPlan.trailingBatch) {
        await submitBatch.mutateAsync({
          batch: delPlan.trailingBatch,
          expectedQueueRevision: currentQueueRevision,
          label: `Delete ${editingFlightLine.flightNumberPrefix}`,
        });
      }
      setFlightLineEditorDirty(false);
      onClose();
    } catch (err) {
      if (err instanceof ApiClientError) {
        setSubmitError(translateApiError(t, err.toEnvelopeError(), locale));
      } else {
        setSubmitError(err instanceof Error ? err.message : t('errors:INTERNAL_ERROR'));
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  // Models grouped for Step 2: stationed at Stop 1 first, then catalog search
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

  const filteredModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    const list = aircraftTypes.filter((at) => {
      if (!q) return true;
      return (
        at.name.toLowerCase().includes(q) ||
        at.modelCode.toLowerCase().includes(q) ||
        at.manufacturer.toLowerCase().includes(q) ||
        at.id.toLowerCase().includes(q)
      );
    });
    return [...list].sort((a, b) => {
      const ca = stationedModelCounts.get(a.id);
      const cb = stationedModelCounts.get(b.id);
      const aStationed = ca ? ca.owned + ca.planned : 0;
      const bStationed = cb ? cb.owned + cb.planned : 0;
      if (aStationed !== bStationed) return bStationed - aStationed;
      return compareCodepoint(a.name, b.name);
    });
  }, [aircraftTypes, modelSearch, stationedModelCounts]);

  const assignedCycleCount = activeWeekdays.filter((d) => Boolean(ownerTailKeyByWeekday[d])).length;
  const symmetricChainLabel = stopAirportIds
    .map((id) => airportById.get(id)?.iataCode ?? String(id))
    .join(' ↔ ');

  const depHHMM = formatMinuteOfDayHHMM(departureMinute);
  const canSave =
    step2Valid &&
    activeWeekdays.length > 0 &&
    !timings.hasPhysicalIssues &&
    !isSubmitting &&
    compiledPlan !== null;

  return (
    <GameDialog
      open={open}
      suspendedForMapPick={suspendedForMapPick}
      titleId="flight-line-editor-title"
      testId="flight-line-editor-modal"
      maxWidthClass="max-w-6xl"
      onClose={onClose}
    >
      <div className="flex max-h-[calc(100dvh-2.5rem)] min-w-0 flex-col overflow-hidden">
        {/* Header + 4-Step Direct Tab Bar */}
        <div className="shrink-0 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <h2
                id="flight-line-editor-title"
                className="truncate text-base font-bold text-[var(--text-primary)]"
              >
                {editingFlightLine
                  ? t('common:flightLine.editTitle', {
                      prefix: allocatedIds.flightNumberPrefix,
                      chain: symmetricChainLabel,
                    })
                  : t('common:flightLine.createTitle')}
              </h2>
              <p className="truncate text-xs text-[var(--text-secondary)]">
                {symmetricChainLabel || t('common:flightLine.selectStopsHint')}
                {selectedAircraftType ? ` · ${selectedAircraftType.name}` : ''}
                {timings.totalCycleMinutes > 0
                  ? ` · ${formatDurationMinutes(timings.totalCycleMinutes)} (${String(timings.legs.length)} ${t('common:flightLine.legsShort')})`
                  : ''}
              </p>
            </div>
            <button
              type="button"
              data-testid="fl-close-btn"
              onClick={onClose}
              className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]"
            >
              ✕
            </button>
          </div>

          {/* Direct 4-Step Tabs */}
          <div className="mt-2.5 grid grid-cols-2 gap-1.5 sm:grid-cols-4">
            {([1, 2, 3, 4] as const).map((s) => {
              const disabled = (s === 2 && !stop1Valid) || ((s === 3 || s === 4) && !step2Valid);
              const active = step === s;
              const labelKey =
                s === 1
                  ? 'common:flightLine.steps.path'
                  : s === 2
                    ? 'common:flightLine.steps.model'
                    : s === 3
                      ? 'common:flightLine.steps.timingPricing'
                      : 'common:flightLine.steps.assignPlanes';
              return (
                <button
                  key={s}
                  type="button"
                  data-testid={`fl-step-tab-${String(s)}`}
                  disabled={disabled}
                  onClick={() => {
                    if (!disabled) setStep(s);
                  }}
                  className={`flex items-center justify-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-semibold transition ${
                    active
                      ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                      : disabled
                        ? 'cursor-not-allowed border-[var(--border-subtle)]/50 bg-[var(--bg-canvas)]/40 text-[var(--text-muted)] opacity-60'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <span className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-[var(--bg-surface)] text-[10px]">
                    {s}
                  </span>
                  <span className="truncate">{t(labelKey)}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Scrollable Body */}
        <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-4 py-3 space-y-3">
          {modelChangeNotice && (
            <div
              data-testid="fl-model-change-notice"
              className="flex items-center justify-between gap-2 rounded-lg border border-[#F59E0B]/50 bg-[#F59E0B]/10 px-3 py-2 text-xs text-[#FDE68A]"
            >
              <span>{modelChangeNotice}</span>
              <button
                type="button"
                onClick={() => { setModelChangeNotice(null); }}
                className="text-[11px] underline"
              >
                {t('common:actions.dismiss')}
              </button>
            </div>
          )}

          {submitError && (
            <div
              data-testid="fl-submit-error"
              role="alert"
              className="rounded-lg border border-[#EF4444]/60 bg-[#EF4444]/12 px-3 py-2 text-xs text-[#FCA5A5]"
            >
              {submitError}
            </div>
          )}

          {/* STEP 1: SYMMETRIC BASE-ANCHORED PATH */}
          {step === 1 && (
            <div data-testid="fl-step-1-panel" className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 p-3">
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-[var(--text-primary)]">
                    {t('common:flightLine.step1Heading')}
                  </div>
                  <div className="text-[11px] text-[var(--text-secondary)]">
                    {t('common:flightLine.step1Desc')}
                  </div>
                </div>
                <button
                  type="button"
                  data-testid="fl-pick-chain-map-btn"
                  onClick={handlePickChainOnMap}
                  className="rounded-lg border border-[var(--accent)]/60 bg-[var(--accent-soft)] px-3 py-1.5 text-xs font-semibold text-[var(--text-primary)] hover:brightness-110"
                >
                  {t('common:flightLine.pickChainOnMap')}
                </button>
              </div>

              <div className="space-y-2">
                {/* Stop 1: Operating Base ONLY */}
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/60 p-3">
                  <label className="mb-1.5 flex items-center justify-between text-xs font-semibold text-[var(--text-primary)]">
                    <span>{t('common:flightLine.stop1BaseLabel')}</span>
                    <span className="text-[11px] font-normal text-[var(--text-secondary)]">
                      {t('common:flightLine.operatingBaseOnlyBadge')}
                    </span>
                  </label>
                  <div className="flex flex-wrap gap-2">
                    {eligibleBaseIds.map((bId) => {
                      const ap = airportById.get(bId);
                      const selected = stopAirportIds[0] === bId;
                      const isPlannedOnly = !committedBaseSet.has(bId);
                      return (
                        <button
                          key={bId}
                          type="button"
                          data-testid={`fl-stop1-base-${bId}`}
                          onClick={() => { handleSelectBase(bId); }}
                          className={`rounded-lg border px-3 py-1.5 text-xs font-semibold transition ${
                            selected
                              ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                              : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)]'
                          }`}
                        >
                          <span>{ap ? `${ap.iataCode} · ${ap.city}` : bId}</span>
                          {isPlannedOnly && (
                            <span className="ml-1.5 rounded bg-[#0EA5E9]/20 px-1 py-0.5 text-[10px] text-[#7DD3FC]">
                              {t('common:flightLine.plannedBaseBadge')}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Stops 2..K */}
                {stopAirportIds.slice(1).map((stopId, relIdx) => {
                  const stopIdx = relIdx + 1;
                  const usedElsewhere = new Set(
                    stopAirportIds.filter((_, idx) => idx !== stopIdx),
                  );
                  return (
                    <div
                      key={`stop-${String(stopIdx)}`}
                      className="flex flex-wrap items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/60 p-3"
                    >
                      <div className="w-20 shrink-0 text-xs font-semibold text-[var(--text-secondary)]">
                        {t('common:flightLine.stopNumber', { n: stopIdx + 1 })}
                      </div>
                      <div className="min-w-[220px] flex-1">
                        <AirportPicker
                          testId={`fl-stop-picker-${String(stopIdx + 1)}`}
                          airports={airports}
                          value={stopId}
                          onChange={(val) => { handleChangeStop(stopIdx, val); }}
                          locale={locale}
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
                      {stopAirportIds.length > 2 && (
                        <button
                          type="button"
                          data-testid={`fl-remove-stop-${String(stopIdx + 1)}`}
                          onClick={() => { handleRemoveStop(stopIdx); }}
                          className="rounded-lg border border-[#EF4444]/40 px-2.5 py-1.5 text-xs text-[#FCA5A5] hover:bg-[#EF4444]/15"
                        >
                          {t('common:actions.remove')}
                        </button>
                      )}
                    </div>
                  );
                })}

                {stopAirportIds.length < 5 && (
                  <button
                    type="button"
                    data-testid="fl-add-stop-btn"
                    onClick={handleAddStop}
                    className="rounded-lg border border-dashed border-[var(--border-subtle)] px-3 py-1.5 text-xs font-semibold text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
                  >
                    + {t('common:flightLine.addStopButton')} ({stopAirportIds.length}/5)
                  </button>
                )}
              </div>

              {/* Symmetric out-and-back legs preview */}
              {stop1Valid && (
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-3">
                  <div className="text-[11px] font-semibold uppercase tracking-wide text-[var(--text-muted)]">
                    {t('common:flightLine.symmetricPreviewLabel', {
                      count: (stopAirportIds.length - 1) * 2,
                    })}
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs">
                    {timings.legs.map((leg) => (
                      <span
                        key={leg.legId}
                        className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 font-mono text-[11px] text-[var(--text-primary)]"
                      >
                        {leg.legId}: {leg.originIata} → {leg.destinationIata} (
                        {Math.round(leg.distanceMeters / 1000).toLocaleString()} km)
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* STEP 2: AIRCRAFT MODEL */}
          {step === 2 && (
            <div data-testid="fl-step-2-panel" className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-[var(--text-primary)]">
                    {t('common:flightLine.step2Heading')}
                  </div>
                  <div className="text-[11px] text-[var(--text-secondary)]">
                    {t('common:flightLine.step2Desc')}
                  </div>
                </div>
                <input
                  type="search"
                  data-testid="fl-model-search"
                  value={modelSearch}
                  onChange={(e) => { setModelSearch(e.target.value); }}
                  placeholder={t('common:flightLine.searchModelsPlaceholder')}
                  className="w-60 max-w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                />
              </div>

              <div className="grid max-h-[360px] grid-cols-1 gap-2 overflow-y-auto pr-1 sm:grid-cols-2 lg:grid-cols-3">
                {filteredModels.map((model) => {
                  const counts = stationedModelCounts.get(model.id);
                  const selected = aircraftTypeId === model.id;
                  // Check route feasibility on standard cabin
                  let worstIssue: string | null = null;
                  let totalBlock = 0;
                  for (let i = 0; i + 1 < stopAirportIds.length; i += 1) {
                    const stopA = stopAirportIds[i];
                    const stopB = stopAirportIds[i + 1];
                    const a = stopA ? airportById.get(stopA) : undefined;
                    const b = stopB ? airportById.get(stopB) : undefined;
                    if (!a || !b) continue;
                    const dist = estimateDistanceMeters(a, b);
                    totalBlock += estimateBlockMinutes(dist, model.cruiseKmh) * 2;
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
                    const issue = outCheck.issues[0] ?? inCheck.issues[0];
                    if (issue && !worstIssue) {
                      worstIssue = issue.kind;
                    }
                  }
                  const totalCycle = totalBlock + model.turnaroundMinutes * expectedLegCount;

                  return (
                    <button
                      key={model.id}
                      type="button"
                      data-testid={`fl-model-card-${model.id}`}
                      onClick={() => { handleSelectModel(model.id); }}
                      className={`flex flex-col justify-between rounded-xl border p-3 text-left transition ${
                        selected
                          ? 'border-[var(--accent)] bg-[var(--accent-soft)] ring-1 ring-[var(--accent)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 hover:bg-[var(--bg-surface-hover)]'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="truncate text-xs font-bold text-[var(--text-primary)]">
                            {model.name}
                          </div>
                          <div className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                            {model.economySeats} {t('common:flightLine.seatsShort')} ·{' '}
                            {Math.round(model.rangeMeters / 1000).toLocaleString()} km ·{' '}
                            {model.turnaroundMinutes}m
                          </div>
                        </div>
                        {counts && counts.owned + counts.planned > 0 && (
                          <span className="shrink-0 rounded-full bg-[#10B981]/20 px-2 py-0.5 text-[10px] font-semibold text-[#6EE7B7]">
                            {t('common:flightLine.stationedCount', {
                              owned: counts.owned,
                              planned: counts.planned,
                            })}
                          </span>
                        )}
                      </div>
                      <div className="mt-2 flex items-center justify-between text-[11px]">
                        <span className="text-[var(--text-muted)]">
                          {t('common:flightLine.cycleDurationLabel', {
                            duration: formatDurationMinutes(totalCycle),
                          })}
                        </span>
                        {worstIssue ? (
                          <span className="rounded bg-[#EF4444]/15 px-1.5 py-0.5 text-[10px] font-semibold text-[#FCA5A5]">
                            {worstIssue}
                          </span>
                        ) : (
                          <span className="rounded bg-[#10B981]/15 px-1.5 py-0.5 text-[10px] font-semibold text-[#6EE7B7]">
                            {t('common:flightLine.fitsRouteBadge')}
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* STEP 3: TIMING, ACTIVE WEEKDAYS & PER-FLIGHT PRICING */}
          {step === 3 && (
            <div data-testid="fl-step-3-panel" className="space-y-3">
              {/* Top Controls Row */}
              <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                {/* Departure Time & Reference */}
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 p-3 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-[var(--text-primary)]">
                      {t('common:flightLine.departureTimeLabel')}
                    </span>
                    <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 text-[11px]">
                      <button
                        type="button"
                        data-testid="fl-time-ref-local"
                        onClick={() => {
                          markDirty();
                          setTimeReference('base_local');
                        }}
                        className={`rounded-md px-2 py-0.5 font-medium ${
                          timeReference === 'base_local'
                            ? 'bg-[var(--accent)] text-white'
                            : 'text-[var(--text-secondary)]'
                        }`}
                      >
                        {baseAirport?.iataCode ?? baseId} ({formatUtcOffsetLabel(baseUtcOffsetMinutes)})
                      </button>
                      <button
                        type="button"
                        data-testid="fl-time-ref-utc"
                        onClick={() => {
                          markDirty();
                          setTimeReference('utc');
                        }}
                        className={`rounded-md px-2 py-0.5 font-medium ${
                          timeReference === 'utc'
                            ? 'bg-[var(--accent)] text-white'
                            : 'text-[var(--text-secondary)]'
                        }`}
                      >
                        UTC
                      </button>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="time"
                      data-testid="fl-departure-time-input"
                      value={depHHMM}
                      onChange={(e) => {
                        const [hhStr, mmStr] = e.target.value.split(':');
                        const hh = Number(hhStr);
                        const mm = Number(mmStr);
                        if (Number.isFinite(hh) && Number.isFinite(mm)) {
                          markDirty();
                          setDepartureMinute(hh * 60 + mm);
                        }
                      }}
                      className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 font-mono text-sm font-semibold text-[var(--text-primary)]"
                    />
                    {([-60, -15, 15, 60] as const).map((delta) => (
                      <button
                        key={delta}
                        type="button"
                        data-testid={`fl-nudge-${delta > 0 ? 'plus' : 'minus'}${String(Math.abs(delta))}`}
                        onClick={() => { handleNudgeDeparture(delta); }}
                        className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]"
                      >
                        {delta > 0 ? `+${String(delta)}m` : `${String(delta)}m`}
                      </button>
                    ))}
                    <label className="ml-auto flex items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
                      <input
                        type="checkbox"
                        checked={cascadeDwells}
                        onChange={(e) => { setCascadeDwells(e.target.checked); }}
                      />
                      <span>{t('common:flightLine.cascadeDwellsLabel')}</span>
                    </label>
                  </div>
                </div>

                {/* Active Weekday Cycles (Mon..Sun) */}
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 p-3 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-[var(--text-primary)]">
                      {t('common:flightLine.activeWeekdaysLabel')} ({activeWeekdays.length}/7)
                    </span>
                    <div className="flex flex-wrap gap-1 text-[10px]">
                      <button
                        type="button"
                        data-testid="fl-preset-daily"
                        onClick={() => { handleApplyWeekdayPreset([0, 1, 2, 3, 4, 5, 6]); }}
                        className="rounded border border-[var(--border-subtle)] px-1.5 py-0.5 hover:bg-[var(--bg-surface-hover)]"
                      >
                        {t('common:flightLine.presets.daily')}
                      </button>
                      <button
                        type="button"
                        data-testid="fl-preset-weekdays"
                        onClick={() => { handleApplyWeekdayPreset([0, 1, 2, 3, 4]); }}
                        className="rounded border border-[var(--border-subtle)] px-1.5 py-0.5 hover:bg-[var(--bg-surface-hover)]"
                      >
                        {t('common:flightLine.presets.weekdays')}
                      </button>
                      <button
                        type="button"
                        data-testid="fl-preset-mwf"
                        onClick={() => { handleApplyWeekdayPreset([0, 2, 4]); }}
                        className="rounded border border-[var(--border-subtle)] px-1.5 py-0.5 hover:bg-[var(--bg-surface-hover)]"
                      >
                        {t('common:flightLine.presets.mwf')}
                      </button>
                    </div>
                  </div>
                  <div className="grid grid-cols-7 gap-1">
                    {WEEKDAY_KEYS.map((dayKey, dayIdx) => {
                      const active = activeWeekdays.includes(dayIdx);
                      return (
                        <button
                          key={dayKey}
                          type="button"
                          data-testid={`fl-active-day-${String(dayIdx)}`}
                          onClick={() => { handleToggleActiveWeekday(dayIdx); }}
                          className={`rounded-lg border py-1.5 text-xs font-semibold transition ${
                            active
                              ? 'border-[var(--accent)] bg-[var(--accent)] text-white'
                              : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)]'
                          }`}
                        >
                          {t(`common:schedule.weekdays.${dayKey}`)}
                        </button>
                      );
                    })}
                  </div>
                  {timings.isLongHaulOver24h && (
                    <div
                      data-testid="fl-long-haul-notice"
                      className="rounded-lg bg-[#0EA5E9]/12 px-2.5 py-1 text-[11px] text-[#7DD3FC]"
                    >
                      {t('common:flightLine.longHaulDailyHint', {
                        duration: formatDurationMinutes(timings.totalCycleMinutes),
                      })}
                    </div>
                  )}
                </div>
              </div>

              {/* Per-Leg Timing & Pricing Table */}
              <div className="overflow-x-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/70">
                <table className="w-full min-w-[680px] text-left text-xs">
                  <thead className="border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 text-[11px] text-[var(--text-muted)]">
                    <tr>
                      <th className="px-3 py-2">{t('common:flightLine.colFlightNumber')}</th>
                      <th className="px-3 py-2">{t('common:flightLine.colLeg')}</th>
                      <th className="px-3 py-2">{t('common:flightLine.colSchedule')}</th>
                      <th className="px-3 py-2">{t('common:flightLine.colDwell')}</th>
                      <th className="px-3 py-2">{t('common:flightLine.colFare')}</th>
                      <th className="px-3 py-2">{t('common:flightLine.colPaxCap')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)]/60">
                    {timings.legs.map((leg) => {
                      const origAp = airportById.get(leg.originId);
                      const destAp = airportById.get(leg.destinationId);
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
                      return (
                        <tr key={leg.legId} data-testid={`fl-leg-row-${String(leg.legIndex)}`}>
                          <td className="px-3 py-2">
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
                              className="w-20 rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-1 font-mono text-xs text-[var(--text-primary)]"
                            />
                          </td>
                          <td className="px-3 py-2">
                            <div className="font-semibold text-[var(--text-primary)]">
                              {leg.originIata} → {leg.destinationIata}
                            </div>
                            <div className="text-[10px] text-[var(--text-muted)]">
                              {formatDurationMinutes(leg.blockMinutes)} ·{' '}
                              {Math.round(leg.distanceMeters / 1000).toLocaleString()} km
                            </div>
                          </td>
                          <td className="px-3 py-2 font-mono text-[11px] text-[var(--text-primary)]">
                            {formatMinuteOfDayHHMM(leg.depDisplayMinuteOfDay)}
                            {leg.depDayOffset > 0 ? `+${String(leg.depDayOffset)}` : ''} →{' '}
                            {formatMinuteOfDayHHMM(leg.arrDisplayMinuteOfDay)}
                            {leg.arrDayOffset > 0 ? `+${String(leg.arrDayOffset)}` : ''}
                          </td>
                          <td className="px-3 py-2">
                            <div className="flex items-center gap-1.5">
                              <input
                                type="number"
                                min={minTurnaround}
                                max={2880}
                                step={5}
                                data-testid={`fl-leg-dwell-${String(leg.legIndex)}`}
                                value={leg.dwellAfterArrivalMinutes}
                                onChange={(e) => { handleDwellChange(leg.legIndex, Number(e.target.value)); }
                                }
                                className="w-16 rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-1 font-mono text-xs text-[var(--text-primary)]"
                              />
                              <span className="text-[10px] text-[var(--text-muted)]">m</span>
                              {stopAirportIds.length >= 3 && (
                                <span
                                  className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                    leg.throughEligibleAfterLeg
                                      ? 'bg-[#10B981]/15 text-[#6EE7B7]'
                                      : 'bg-[#F59E0B]/15 text-[#FDE68A]'
                                  }`}
                                >
                                  {leg.throughEligibleAfterLeg
                                    ? t('common:flightLine.throughOkBadge')
                                    : t('common:flightLine.throughTooLongBadge')}
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="px-3 py-2">
                            <div className="flex items-center gap-1">
                              <span className="text-[var(--text-muted)]">$</span>
                              <input
                                type="number"
                                min={1}
                                step={5}
                                data-testid={`fl-leg-fare-${String(leg.legIndex)}`}
                                value={leg.fareDollars}
                                onChange={(e) => {
                                  markDirty();
                                  setLegOverrides((prev) => ({
                                    ...prev,
                                    [leg.legIndex]: {
                                      ...prev[leg.legIndex],
                                      fareDollars: e.target.value,
                                    },
                                  }));
                                }}
                                className="w-20 rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-1 font-mono text-xs text-[var(--text-primary)]"
                              />
                            </div>
                            <div className="text-[10px] text-[var(--text-muted)]">
                              {t('common:flightLine.refFareHint', {
                                fare: formatUsdCents(BigInt(leg.referenceFareCents), locale),
                              })}
                            </div>
                          </td>
                          <td className="px-3 py-2">
                            <div className="flex flex-wrap items-center gap-1.5">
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
                                  const parsed = raw === '' ? null : Math.max(1, Math.trunc(Number(raw)));
                                  setLegOverrides((prev) => ({
                                    ...prev,
                                    [leg.legIndex]: {
                                      ...prev[leg.legIndex],
                                      maxBoardedPassengers: parsed,
                                    },
                                  }));
                                }}
                                className="w-20 rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-1 font-mono text-xs text-[var(--text-primary)]"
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
                                  className="rounded bg-[#F59E0B]/20 px-1.5 py-0.5 text-[10px] font-semibold text-[#FDE68A] hover:bg-[#F59E0B]/30"
                                >
                                  {t('common:flightLine.autoCapButton', { pax: recommendedCap })}
                                </button>
                              )}
                            </div>
                            {leg.issues[0] && (
                              <div className="mt-0.5 text-[10px] text-[#FCA5A5]">
                                {leg.issues[0].kind}
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* Apex-Safe Through-Service Fares (3+ stops) */}
              {throughOffers.length > 0 && (
                <div
                  data-testid="fl-through-offers-section"
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 p-3 space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-[var(--text-primary)]">
                      {t('common:flightLine.throughFaresHeading')}
                    </span>
                    {assignedCycleCount === 0 && (
                      <span className="text-[11px] text-[#7DD3FC]">
                        {t('common:flightLine.throughDraftZeroTailsNote')}
                      </span>
                    )}
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {throughOffers.map((offer) => (
                      <div
                        key={offer.chainKey}
                        className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 px-2.5 py-1.5 text-xs"
                      >
                        <label className="flex items-center gap-2 min-w-0">
                          <input
                            type="checkbox"
                            disabled={!offer.detourValid || !offer.dwellValid}
                            checked={offer.enabled}
                            onChange={(e) => {
                              markDirty();
                              setThroughOverrides((prev) => ({
                                ...prev,
                                [offer.chainKey]: {
                                  ...prev[offer.chainKey],
                                  enabled: e.target.checked,
                                },
                              }));
                            }}
                          />
                          <div className="min-w-0">
                            <div className="truncate font-semibold text-[var(--text-primary)]">
                              {offer.originIata} → {offer.destinationIata}{' '}
                              <span className="font-normal text-[var(--text-muted)]">
                                ({t('common:flightLine.viaLabel', { via: offer.viaIatas.join('/') })})
                              </span>
                            </div>
                            <div className="text-[10px] text-[var(--text-muted)]">
                              {offer.detourRatio.toFixed(2)}×{' '}
                              {!offer.dwellValid ? `· ${t('common:flightLine.throughTooLongBadge')}` : ''}
                            </div>
                          </div>
                        </label>
                        <div className="flex items-center gap-1 shrink-0">
                          <span className="text-[var(--text-muted)]">$</span>
                          <input
                            type="number"
                            min={1}
                            step={5}
                            disabled={!offer.enabled}
                            value={offer.fareDollars}
                            onChange={(e) => {
                              markDirty();
                              setThroughOverrides((prev) => ({
                                ...prev,
                                [offer.chainKey]: {
                                  ...prev[offer.chainKey],
                                  fareDollars: e.target.value,
                                },
                              }));
                            }}
                            className="w-20 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-1 font-mono text-xs text-[var(--text-primary)] disabled:opacity-50"
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Main 7-Day Gantt + Step 3 Candidate Tail Ghost Preview Selector */}
              <MainGanttWithGhost
                testId="fl-main-gantt"
                title={t('common:flightLine.mainGanttTitle')}
                subtitle={
                  activeGhostTail
                    ? t('common:flightLine.ghostOverlayActiveSubtitle', {
                        tail: activeGhostTail.label,
                      })
                    : t('common:flightLine.mainGanttSubtitle')
                }
                primaryBars={mainGanttPrimaryBars}
                ghostBars={ghostBars}
                compact
                headerRight={
                  compatibleTails.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                      <span className="text-[var(--text-muted)]">
                        {t('common:flightLine.previewTailGhostLabel')}:
                      </span>
                      <select
                        data-testid="fl-step3-ghost-select"
                        value={pinnedTailKey ?? ''}
                        onChange={(e) => { setPinnedTailKey(e.target.value || null); }}
                        className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-0.5 text-[11px] text-[var(--text-primary)]"
                      >
                        <option value="">{t('common:flightLine.noGhostOption')}</option>
                        {compatibleTails.map((tail) => (
                          <option key={tail.tailKey} value={tail.tailKey}>
                            {tail.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  ) : null
                }
              />
            </div>
          )}

          {/* STEP 4: PER-CYCLE TAIL ASSIGNMENT + GHOST OVERLAY */}
          {step === 4 && (
            <div data-testid="fl-step-4-panel" className="space-y-3">
              {/* Full-Width Main Gantt with Live Hover/Pinned Ghost Layer */}
              <MainGanttWithGhost
                testId="fl-main-gantt"
                title={t('common:flightLine.mainGanttTitle')}
                subtitle={
                  activeGhostTail
                    ? t('common:flightLine.ghostOverlayActiveSubtitle', {
                        tail: activeGhostTail.label,
                      })
                    : t('common:flightLine.hoverOrPinTailHint')
                }
                primaryBars={mainGanttPrimaryBars}
                ghostBars={ghostBars}
                compact
                headerRight={
                  pinnedTailKey ? (
                    <button
                      type="button"
                      onClick={() => { setPinnedTailKey(null); }}
                      className="rounded-md border border-[var(--accent)]/60 bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] font-semibold text-[var(--text-primary)]"
                    >
                      {t('common:flightLine.unpinGhostButton', {
                        tail: tailByKey.get(pinnedTailKey)?.label ?? pinnedTailKey,
                      })}
                    </button>
                  ) : null
                }
              />

              {/* Per-Weekday Ownership Strip */}
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 p-3">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-semibold text-[var(--text-primary)]">
                    {t('common:flightLine.cycleOwnershipHeading', {
                      assigned: assignedCycleCount,
                      total: activeWeekdays.length,
                    })}
                  </span>
                  <span className="text-[11px] text-[var(--text-secondary)]">
                    {t('common:flightLine.unassignedAllowedHint')}
                  </span>
                </div>
                <div className="grid grid-cols-7 gap-1.5">
                  {WEEKDAY_KEYS.map((dayKey, dayIdx) => {
                    const isActive = activeWeekdays.includes(dayIdx);
                    const ownerKey = ownerTailKeyByWeekday[dayIdx] ?? null;
                    const ownerTail = ownerKey ? tailByKey.get(ownerKey) : null;
                    return (
                      <div
                        key={dayKey}
                        data-testid={`fl-cycle-slot-${String(dayIdx)}`}
                        className={`rounded-lg border p-1.5 text-center text-[11px] ${
                          !isActive
                            ? 'border-[var(--border-subtle)]/40 bg-[var(--bg-canvas)]/30 text-[var(--text-muted)] opacity-50'
                            : ownerTail
                              ? 'border-[#3B82F6]/60 bg-[#3B82F6]/15 text-[var(--text-primary)]'
                              : 'border-dashed border-[#38BDF8]/60 bg-[#38BDF8]/8 text-[#BAE6FD]'
                        }`}
                      >
                        <div className="font-semibold">{t(`common:schedule.weekdays.${dayKey}`)}</div>
                        <div className="mt-0.5 truncate text-[10px]">
                          {!isActive
                            ? '—'
                            : ownerTail
                              ? ownerTail.label
                              : t('common:flightLine.noPlaneShort')}
                        </div>
                        {isActive && ownerTail && (
                          <button
                            type="button"
                            data-testid={`fl-unassign-day-${String(dayIdx)}`}
                            onClick={() => {
                              markDirty();
                              setOwnerTailKeyByWeekday((prev) => ({ ...prev, [dayIdx]: null }));
                            }}
                            className="mt-1 text-[10px] text-[#FCA5A5] hover:underline"
                          >
                            {t('common:flightLine.unassignShort')}
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Candidate Compatible Tails List */}
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-xs font-semibold text-[var(--text-primary)]">
                    {t('common:flightLine.compatibleTailsHeading', {
                      base: baseAirport?.iataCode ?? baseId,
                      model: selectedAircraftType?.name ?? aircraftTypeId,
                    })}
                  </div>
                  <button
                    type="button"
                    data-testid="fl-go-buy-aircraft-btn"
                    onClick={() => {
                      onClose();
                      setActiveScreen('aircraft');
                    }}
                    className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-[11px] font-semibold text-[var(--accent)] hover:bg-[var(--bg-surface-hover)]"
                  >
                    + {t('common:flightLine.buyMoreAircraftCta')}
                  </button>
                </div>

                {compatibleTails.length === 0 ? (
                  <div
                    data-testid="fl-no-compatible-tails"
                    className="rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)]/50 p-4 text-center text-xs text-[var(--text-secondary)]"
                  >
                    {t('common:flightLine.noCompatibleTailsBody', {
                      base: baseAirport?.iataCode ?? baseId,
                      model: selectedAircraftType?.name ?? aircraftTypeId,
                    })}
                  </div>
                ) : (
                  <div className="space-y-2">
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

                      // Collect first blocked day reason for concise 1-line summary on this tail
                      const blockedReasons: { readonly day: number; readonly text: string }[] = [];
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
                              timeReference,
                            ),
                          });
                        }
                      }

                      return (
                        <div
                          key={tail.tailKey}
                          data-testid={`fl-candidate-tail-${tail.tailKey}`}
                          onMouseEnter={() => { setHoveredTailKey(tail.tailKey); }}
                          onMouseLeave={() => { setHoveredTailKey((prev) => (prev === tail.tailKey ? null : prev)); }
                          }
                          className={`rounded-xl border p-3 transition ${
                            isPinned || hoveredTailKey === tail.tailKey
                              ? 'border-[var(--accent)] bg-[var(--bg-surface-hover)]/70'
                              : 'border-[var(--border-subtle)] bg-[var(--bg-surface)]/70'
                          }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2 text-xs">
                              <span className="font-mono font-bold text-[var(--text-primary)]">
                                {tail.label}
                              </span>
                              <span
                                className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                                  tail.kind === 'planned'
                                    ? 'bg-[#0EA5E9]/20 text-[#7DD3FC]'
                                    : 'bg-[#10B981]/15 text-[#6EE7B7]'
                                }`}
                              >
                                {tail.kind === 'planned'
                                  ? t('common:flightLine.plannedTailBadge')
                                  : t('common:flightLine.ownedTailBadge')}
                              </span>
                              <span className="text-[11px] text-[var(--text-secondary)]">
                                {tail.configuredSeats} {t('common:flightLine.seatsShort')} ·{' '}
                                {formatBpsPercent(util.utilizationBps, locale)}{' '}
                                {t('common:flightLine.utilShort')}
                              </span>
                            </div>

                            <div className="flex flex-wrap items-center gap-1.5">
                              <button
                                type="button"
                                data-testid={`fl-pin-ghost-${tail.tailKey}`}
                                onClick={() => { setPinnedTailKey((prev) =>
                                    prev === tail.tailKey ? null : tail.tailKey,
                                  ); }
                                }
                                className={`rounded-lg border px-2 py-1 text-[11px] font-semibold ${
                                  isPinned
                                    ? 'border-[var(--accent)] bg-[var(--accent)] text-white'
                                    : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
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
                                onClick={() => { handleAssignAllFitDays(tail.tailKey); }}
                                className="rounded-lg border border-[var(--accent)]/60 bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-semibold text-[var(--text-primary)] hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-45"
                              >
                                {t('common:flightLine.assignAllFitDays')}
                              </button>
                            </div>
                          </div>

                          {/* Mon..Sun per-cycle assignment buttons */}
                          <div className="mt-2 grid grid-cols-7 gap-1">
                            {WEEKDAY_KEYS.map((dayKey, dayIdx) => {
                              const isActive = activeWeekdays.includes(dayIdx);
                              const isAssignedHere = ownerTailKeyByWeekday[dayIdx] === tail.tailKey;
                              const otherOwner =
                                ownerTailKeyByWeekday[dayIdx] && !isAssignedHere
                                  ? tailByKey.get(ownerTailKeyByWeekday[dayIdx])
                                  : null;
                              const feas = evalRes?.byWeekday[dayIdx];
                              const canAssign = isActive && (isAssignedHere || Boolean(feas?.fits));
                              const reasonText =
                                !isAssignedHere && feas?.conflict
                                  ? formatTailConflictOneLine(
                                      feas.conflict,
                                      t,
                                      baseUtcOffsetMinutes,
                                      timeReference,
                                    )
                                  : undefined;

                              return (
                                <button
                                  key={dayKey}
                                  type="button"
                                  data-testid={`fl-assign-day-${tail.tailKey}-${String(dayIdx)}`}
                                  disabled={!canAssign}
                                  title={reasonText}
                                  onClick={() => { handleToggleDayTailAssignment(tail.tailKey, dayIdx); }}
                                  className={`rounded-md border px-1 py-1 text-[11px] font-semibold transition ${
                                    !isActive
                                      ? 'cursor-not-allowed border-[var(--border-subtle)]/30 bg-[var(--bg-canvas)]/20 text-[var(--text-muted)] opacity-40'
                                      : isAssignedHere
                                        ? 'border-[#3B82F6] bg-[#3B82F6] text-white'
                                        : canAssign
                                          ? 'border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-primary)] hover:border-[var(--accent)] hover:bg-[var(--accent-soft)]'
                                          : 'cursor-not-allowed border-[#EF4444]/40 bg-[#EF4444]/10 text-[#FCA5A5]'
                                  }`}
                                >
                                  <div>{t(`common:schedule.weekdays.${dayKey}`)}</div>
                                  {otherOwner && (
                                    <div className="truncate text-[9px] opacity-75">
                                      {otherOwner.label}
                                    </div>
                                  )}
                                </button>
                              );
                            })}
                          </div>

                          {/* Crisp 1-line conflict reason(s) for blocked days */}
                          {blockedReasons.length > 0 && (
                            <div
                              data-testid={`fl-conflict-reason-${tail.tailKey}`}
                              className="mt-1.5 truncate text-[11px] text-[#FCA5A5]"
                            >
                              {blockedReasons
                                .slice(0, 2)
                                .map(
                                  (r) =>
                                    `${t(`common:schedule.weekdays.${WEEKDAY_KEYS[r.day] ?? 'mon'}`)}: ${r.text}`,
                                )
                                .join(' · ')}
                              {blockedReasons.length > 2 ? ` (+${String(blockedReasons.length - 2)})` : ''}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Compact Live Forecast Bar */}
              {forecastData && (
                <div
                  data-testid="fl-forecast-summary"
                  className={`rounded-xl border px-3 py-2 text-xs ${
                    forecastData.valid
                      ? 'border-[#10B981]/50 bg-[#10B981]/10 text-[#A7F3D0]'
                      : 'border-[#EF4444]/50 bg-[#EF4444]/12 text-[#FCA5A5]'
                  }`}
                >
                  {forecastData.valid ? (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>
                        ✓ {t('common:flightLine.forecastValidSummary', {
                          occurrences: forecastData.occurrences.length,
                        })}
                      </span>
                      <span>
                        {t('common:flightLine.forecastDemandSummary', {
                          pax: forecastData.totals.estimatedPassengers,
                          lf: formatDecimalCentsString(
                            forecastData.totals.estimatedContributionCents,
                            locale,
                          ),
                        })}
                      </span>
                    </div>
                  ) : (
                    <div>
                      ✕{' '}
                      {forecastData.conflicts
                        .map((c) => translateApiError(t, c, locale))
                        .join(' · ')}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer Actions */}
        <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3">
          <div className="flex items-center gap-2">
            {editingFlightLine && !confirmDeleteOpen && (
              <button
                type="button"
                data-testid="fl-delete-btn"
                disabled={isSubmitting}
                onClick={() => { setConfirmDeleteOpen(true); }}
                className="rounded-lg border border-[#EF4444]/50 px-3 py-1.5 text-xs font-semibold text-[#FCA5A5] hover:bg-[#EF4444]/15"
              >
                {t('common:flightLine.deleteFlightLine')}
              </button>
            )}
            {editingFlightLine && confirmDeleteOpen && (
              <div className="flex items-center gap-2 rounded-lg border border-[#EF4444]/60 bg-[#EF4444]/12 px-2.5 py-1 text-xs">
                <span className="text-[#FCA5A5]">{t('common:flightLine.confirmDeletePrompt')}</span>
                <button
                  type="button"
                  data-testid="fl-confirm-delete-btn"
                  disabled={isSubmitting}
                  onClick={() => void handleDelete()}
                  className="rounded bg-[#EF4444] px-2 py-0.5 font-semibold text-white hover:brightness-110"
                >
                  {t('common:actions.confirm')}
                </button>
                <button
                  type="button"
                  onClick={() => { setConfirmDeleteOpen(false); }}
                  className="text-[var(--text-secondary)] hover:underline"
                >
                  {t('common:actions.cancel')}
                </button>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {step > 1 && (
              <button
                type="button"
                data-testid="fl-prev-step-btn"
                onClick={() => { setStep((s) => Math.max(1, s - 1) as FlightLineEditorStep); }}
                className="rounded-lg border border-[var(--border-subtle)] px-3 py-1.5 text-xs font-semibold text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
              >
                ← {t('common:actions.back')}
              </button>
            )}
            {step < 4 && (
              <button
                type="button"
                data-testid="fl-next-step-btn"
                disabled={(step === 1 && !stop1Valid) || (step === 2 && !step2Valid)}
                onClick={() => { setStep((s) => Math.min(4, s + 1) as FlightLineEditorStep); }}
                className="rounded-lg border border-[var(--accent)]/70 bg-[var(--accent-soft)] px-3 py-1.5 text-xs font-semibold text-[var(--text-primary)] hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-45"
              >
                {t('common:actions.next')} →
              </button>
            )}
            <button
              type="button"
              data-testid="fl-save-btn"
              disabled={!canSave}
              onClick={() => void handleSave()}
              className="at-accent-btn rounded-lg px-4 py-1.5 text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-45"
            >
              {isSubmitting
                ? t('common:actions.saving')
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
    </GameDialog>
  );
}
