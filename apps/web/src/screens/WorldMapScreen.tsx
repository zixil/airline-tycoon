import {
  MINUTES_PER_WEEK,
  resolveWorldClockMode,
  type AirportId,
  type PublicAirportView,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  useAirportsQuery,
  useFleetQuery,
  useLastWeekReplayQuery,
  usePlanProjectionQuery,
  useRoutePairsQuery,
} from '../api/index.js';
import { getAirportByIdMap } from '../components/airportSearch.js';
import { AirfieldElevationIcon } from '../components/AirfieldElevationIcon.js';
import { MapControls } from '../components/MapControls.js';
import { MapFeasibilityPanel } from '../components/MapFeasibilityPanel.js';
import { MapPickBar } from '../components/MapPickBar.js';
import { MapReplayScrubber } from '../components/MapReplayScrubber.js';
import { NearbyPairChooser } from '../components/NearbyPairChooser.js';
import { StatusBadge } from '../components/UiPrimitives.js';
import { formatIntegerCount } from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import {
  WorldMapCanvas,
  buildRealtimeMapFlights,
  buildReplayMapFlights,
  countAirborneReplayFlightsAtMinute,
  derivePlayerBaseAirportIds,
  evaluateFeasibilityOverlayForAirports,
  partitionMapRoutePairs,
  resolveLocalizedAirportName,
  useReplayPlaybackLoop,
  type MapAirportView,
  type MapCameraController,
  type MapFeasibilityOverlayRenderData,
  type MapFlightView,
  type MapRendererAdapter,
  type MapRoutePickResult,
  type MapRouteView,
  type PartitionedRoutePair,
  type PickedRoutePairCandidate,
  type ReplaySpeedMultiplier,
  type ReplayTimezoneMode,
} from '../map/index.js';
import { buildMapPickPreviewLegPairs } from '../state/mapPickController.js';
import { useAppStore } from '../state/useAppStore.js';
import {
  computeInterpolatedSimMinute,
  useRealtimeStore,
} from '../state/useRealtimeStore.js';
import { resolveAccentTokens } from '../theme/tokens.js';

export interface WorldMapScreenProps {
  /** Active world summary, or `null` during pre-world Setup map-picking. */
  readonly world: WorldSummaryResponse | null;
  /** Default catalog airports used when `world === null` (pre-world Setup map-pick). */
  readonly preWorldAirports?: readonly PublicAirportView[];
  readonly locale: SupportedLocale;
  /** True when covered by an opaque full-screen workspace overlay (pauses idle rendering & hover picking). */
  readonly suspended?: boolean;
  /** True when an accessible modal is open over the map (dims & desaturates the canvas). */
  readonly dimmed?: boolean;
  /** Optional custom adapter factory for deterministic headless/unit testing. */
  readonly adapterFactory?: () => MapRendererAdapter;
}

interface ChooserState {
  readonly candidates: readonly PickedRoutePairCandidate[];
  readonly anchorX: number;
  readonly anchorY: number;
}

const EMPTY_BASE_IDS: ReadonlySet<string> = new Set();
const EMPTY_ROUTES: readonly MapRouteView[] = [];
const EMPTY_FLIGHTS: readonly MapFlightView[] = [];
const EMPTY_DRAFT_PREVIEW: readonly (readonly [AirportId, AirportId])[] = [];

export function WorldMapScreen({
  world,
  preWorldAirports = [],
  locale,
  suspended = false,
  dimmed = false,
  adapterFactory,
}: WorldMapScreenProps) {
  const { t } = useTranslation('common');
  const mapProjection = useAppStore((s) => s.mapProjection);
  const setMapProjection = useAppStore((s) => s.setMapProjection);
  const mapLabelMode = useAppStore((s) => s.mapLabelMode);
  const setMapLabelMode = useAppStore((s) => s.setMapLabelMode);
  const mapLayerPrefs = useAppStore((s) => s.mapLayerPrefs);
  const setMapLayerPrefs = useAppStore((s) => s.setMapLayerPrefs);
  const toggleHighlightedRival = useAppStore((s) => s.toggleHighlightedRival);
  const resetMapLayerPrefs = useAppStore((s) => s.resetMapLayerPrefs);
  const mapFeasibilityOverlay = useAppStore((s) => s.mapFeasibilityOverlay);
  const patchMapFeasibilityOverlay = useAppStore((s) => s.patchMapFeasibilityOverlay);
  const closeMapFeasibilityOverlay = useAppStore((s) => s.closeMapFeasibilityOverlay);
  const timeFormat = useAppStore((s) => s.timeFormat);
  const selectedAirportId = useAppStore((s) => s.selectedAirportId);
  const setSelectedAirportId = useAppStore((s) => s.setSelectedAirportId);
  const routePairModalTarget = useAppStore((s) => s.routePairModalTarget);
  const hoveredRoutePairKey = useAppStore((s) => s.hoveredRoutePairKey);
  const setHoveredRoutePairKey = useAppStore((s) => s.setHoveredRoutePairKey);
  const openAirportModal = useAppStore((s) => s.openAirportModal);
  const openRoutePairModal = useAppStore((s) => s.openRoutePairModal);
  const openFlightLineEditor = useAppStore((s) => s.openFlightLineEditor);
  const setActiveScreen = useAppStore((s) => s.setActiveScreen);
  const accentPreset = useAppStore((s) => s.accentPreset);
  const customAccentHex = useAppStore((s) => s.customAccentHex);
  const mapPickSession = useAppStore((s) => s.mapPickSession);
  const pickAirportInMapSession = useAppStore((s) => s.pickAirportInMapSession);
  const focusAirportInMapSession = useAppStore((s) => s.focusAirportInMapSession);

  const [chooserState, setChooserState] = useState<ChooserState | null>(null);
  const [hoveredFeasibilityAirportId, setHoveredFeasibilityAirportId] = useState<AirportId | null>(
    null,
  );
  const [replayOpen, setReplayOpen] = useState(false);
  const [replayPlaying, setReplayPlaying] = useState(false);
  const [replaySpeed, setReplaySpeed] = useState<ReplaySpeedMultiplier>(4);
  const [replayOffsetMinute, setReplayOffsetMinute] = useState<number>(0);
  const [replayTzMode, setReplayTzMode] = useState<ReplayTimezoneMode>('utc');
  const [trackedReplayWorldKey, setTrackedReplayWorldKey] = useState<string>('');
  const lastFeasibilityFocusNonceRef = useRef<number>(0);

  const worldReplayKey = world ? `${world.worldId}:${String(world.stateVersion)}` : 'none';
  if (trackedReplayWorldKey !== worldReplayKey) {
    setTrackedReplayWorldKey(worldReplayKey);
    if (replayPlaying) {
      setReplayPlaying(false);
    }
    if (replayOffsetMinute !== 0) {
      setReplayOffsetMinute(0);
    }
    if (!world && replayOpen) {
      setReplayOpen(false);
    }
  }

  const activeAccentHex = useMemo(
    () => resolveAccentTokens(accentPreset, customAccentHex).hex,
    [accentPreset, customAccentHex],
  );

  const cameraControllerRef = useRef<MapCameraController | null>(null);

  const airportsQuery = useAirportsQuery(world?.worldId ?? null, world?.stateVersion);
  const routePairsQuery = useRoutePairsQuery(
    world?.worldId ?? null,
    world?.stateVersion,
    world?.planQueueRevision ?? 0,
  );
  const fleetQuery = useFleetQuery(world?.worldId ?? null, world?.stateVersion);
  const planProjectionQuery = usePlanProjectionQuery(
    world?.worldId ?? null,
    world?.stateVersion,
    world?.planQueueRevision ?? 0,
  );
  const hasCompletedWeek = world !== null && world.simMinute >= MINUTES_PER_WEEK;
  const lastWeekReplayQuery = useLastWeekReplayQuery(
    world?.worldId ?? null,
    world?.stateVersion,
    replayOpen && hasCompletedWeek,
  );

  const rawAirports = useMemo(
    () => (world ? (airportsQuery.data?.airports ?? []) : preWorldAirports),
    [airportsQuery.data?.airports, preWorldAirports, world],
  );
  const rawAirportById = useMemo(() => getAirportByIdMap(rawAirports), [rawAirports]);

  const fleet = fleetQuery.data?.fleet;
  const baseAirportIds = useMemo(() => {
    if (!world) {
      return EMPTY_BASE_IDS;
    }
    return derivePlayerBaseAirportIds({
      homeAirportId: world.player.homeAirportId,
      operatingBaseIds: world.player.operatingBaseIds,
      ...(fleet ? { fleet } : {}),
    });
  }, [fleet, world]);

  const plannedBaseAirportIds = useMemo(() => {
    if (!world) {
      return EMPTY_BASE_IDS;
    }
    const ids = new Set<string>();
    for (const change of world.pendingBaseChanges) {
      if (change.kind === 'EstablishBase' && !baseAirportIds.has(change.airportId)) {
        ids.add(change.airportId);
      }
    }
    for (const id of planProjectionQuery.data?.plannedOperatingBaseIds ?? []) {
      if (!baseAirportIds.has(id)) {
        ids.add(id);
      }
    }
    return ids.size > 0 ? ids : EMPTY_BASE_IDS;
  }, [baseAirportIds, planProjectionQuery.data?.plannedOperatingBaseIds, world]);

  const rivalBaseCountByAirportId = useMemo(() => {
    const counts = new Map<string, number>();
    if (!world) return counts;
    for (const rival of world.rivals) {
      const bases =
        rival.operatingBaseIds.length > 0 ? rival.operatingBaseIds : [rival.homeAirportId];
      for (const baseId of bases) {
        counts.set(baseId, (counts.get(baseId) ?? 0) + 1);
      }
    }
    return counts;
  }, [world]);

  const rivalOrder = useMemo(
    () => (world ? world.rivals.map((r) => r.id) : []),
    [world],
  );
  const rivalBrandColorsById = useMemo(() => {
    const map = new Map<string, string>();
    if (!world) return map;
    for (const r of world.rivals) {
      if (r.brandColorHex) {
        map.set(r.id, r.brandColorHex);
      }
    }
    return map;
  }, [world]);

  const mapAirports: readonly MapAirportView[] = useMemo(() => {
    return rawAirports.map((ap) => ({
      id: ap.id,
      iataCode: ap.iataCode,
      icaoCode: ap.icaoCode,
      name: ap.name,
      ...(ap.localizedNames ? { localizedNames: ap.localizedNames } : {}),
      city: ap.city,
      country: ap.country,
      region: ap.region,
      lon: ap.longitudeMicrodeg / 1_000_000,
      lat: ap.latitudeMicrodeg / 1_000_000,
      isHub: baseAirportIds.has(ap.id) || ap.movementsPerHour >= 90,
      movementsPerHour: ap.movementsPerHour,
      populationCatchment: ap.populationCatchment,
    }));
  }, [rawAirports, baseAirportIds]);

  const airportById = useMemo(() => getAirportByIdMap(mapAirports), [mapAirports]);

  const aircraftTypes = useMemo(
    () => fleetQuery.data?.aircraftTypes ?? [],
    [fleetQuery.data?.aircraftTypes],
  );

  // Reference base options for the Feasibility Overlay (player bases + planned bases first, plus currently selected)
  const feasibilityBaseOptions = useMemo(() => {
    const ordered: MapAirportView[] = [];
    const seen = new Set<string>();
    const addById = (id: string | null | undefined) => {
      if (!id || seen.has(id)) return;
      const ap = airportById.get(id);
      if (ap) {
        seen.add(id);
        ordered.push(ap);
      }
    };
    addById(mapFeasibilityOverlay.referenceBaseId);
    for (const id of baseAirportIds) addById(id);
    for (const id of plannedBaseAirportIds) addById(id);
    if (ordered.length === 0 && mapAirports[0]) {
      ordered.push(mapAirports[0]);
    }
    return ordered;
  }, [
    airportById,
    baseAirportIds,
    mapAirports,
    mapFeasibilityOverlay.referenceBaseId,
    plannedBaseAirportIds,
  ]);

  const resolvedFeasibilityBaseId =
    mapFeasibilityOverlay.referenceBaseId ??
    feasibilityBaseOptions[0]?.id ??
    world?.player.homeAirportId ??
    null;
  const resolvedFeasibilityAircraftTypeId =
    mapFeasibilityOverlay.aircraftTypeId ?? aircraftTypes[0]?.id ?? null;

  const feasibilityRefBase = resolvedFeasibilityBaseId
    ? (rawAirportById.get(resolvedFeasibilityBaseId) ?? null)
    : null;
  const feasibilityAircraftType = useMemo(() => {
    if (!resolvedFeasibilityAircraftTypeId) return null;
    return aircraftTypes.find((ac) => ac.id === resolvedFeasibilityAircraftTypeId) ?? null;
  }, [aircraftTypes, resolvedFeasibilityAircraftTypeId]);

  // Strictly lazy evaluation: zero work whenever the feasibility overlay is toggled off.
  const feasibilityEvaluation = useMemo(() => {
    if (
      !mapFeasibilityOverlay.enabled ||
      !world ||
      !feasibilityRefBase ||
      !feasibilityAircraftType
    ) {
      return null;
    }
    return evaluateFeasibilityOverlayForAirports({
      referenceBase: feasibilityRefBase,
      aircraftType: feasibilityAircraftType,
      airports: rawAirports,
      cabinConfig: mapFeasibilityOverlay.cabinConfig,
      payloadMode: mapFeasibilityOverlay.payloadMode,
    });
  }, [
    feasibilityAircraftType,
    feasibilityRefBase,
    mapFeasibilityOverlay.cabinConfig,
    mapFeasibilityOverlay.enabled,
    mapFeasibilityOverlay.payloadMode,
    rawAirports,
    world,
  ]);

  const feasibilityRenderData: MapFeasibilityOverlayRenderData | null = useMemo(() => {
    if (!feasibilityEvaluation || !feasibilityRefBase) {
      return null;
    }
    const baseLon = feasibilityRefBase.longitudeMicrodeg / 1_000_000;
    const baseLat = feasibilityRefBase.latitudeMicrodeg / 1_000_000;
    return {
      key: `${feasibilityEvaluation.referenceBaseId}|${feasibilityEvaluation.aircraftTypeId}|${feasibilityEvaluation.payloadMode}|${String(feasibilityEvaluation.fullCabinRangeMeters)}|${String(feasibilityEvaluation.maxFuelRangeMeters)}`,
      referenceBase: { lon: baseLon, lat: baseLat },
      fullCabinRangeMeters: feasibilityEvaluation.fullCabinRangeMeters,
      maxFuelRangeMeters: feasibilityEvaluation.maxFuelRangeMeters,
      payloadMode: feasibilityEvaluation.payloadMode,
      statusByAirportId: feasibilityEvaluation.statusByAirportId,
    };
  }, [feasibilityEvaluation, feasibilityRefBase]);

  // Focus camera on the reference base once whenever "Preview Range on Map" opens the overlay.
  useEffect(() => {
    if (
      !mapFeasibilityOverlay.enabled ||
      !feasibilityRefBase ||
      mapFeasibilityOverlay.focusNonce <= lastFeasibilityFocusNonceRef.current
    ) {
      return;
    }
    lastFeasibilityFocusNonceRef.current = mapFeasibilityOverlay.focusNonce;
    cameraControllerRef.current?.focusPoint(
      feasibilityRefBase.longitudeMicrodeg / 1_000_000,
      feasibilityRefBase.latitudeMicrodeg / 1_000_000,
      3.2,
    );
  }, [feasibilityRefBase, mapFeasibilityOverlay.enabled, mapFeasibilityOverlay.focusNonce]);

  const isRealtime = Boolean(world && resolveWorldClockMode(world.settings) === 'realtime');
  const realtimePaused = useRealtimeStore((s) =>
    isRealtime && world
      ? s.worldId === world.worldId
        ? s.paused
        : (world.clock?.paused ?? true)
      : true,
  );

  // Last-Week visual flight replay data & strict rAF loop teardown on pause / close / overlay open
  const replayData = lastWeekReplayQuery.data ?? null;
  const replayAvailable = Boolean(
    !isRealtime && replayOpen && hasCompletedWeek && replayData?.available,
  );
  const replayWeekStartMinute = replayData?.weekStartMinute ?? 0;

  const replayMapFlights: readonly MapFlightView[] = useMemo(() => {
    if (!replayAvailable || !replayData) {
      return EMPTY_FLIGHTS;
    }
    return buildReplayMapFlights({
      flights: replayData.flights,
      airportById,
      layerPrefs: mapLayerPrefs,
      accentColorHex: activeAccentHex,
      rivalOrder,
      rivalBrandColorsById,
    });
  }, [
    activeAccentHex,
    airportById,
    mapLayerPrefs,
    replayAvailable,
    replayData,
    rivalBrandColorsById,
    rivalOrder,
  ]);

  const activeMapSimMinute = replayAvailable
    ? replayWeekStartMinute + replayOffsetMinute
    : (world?.simMinute ?? 0);

  const airborneReplayCount = useMemo(() => {
    if (!replayAvailable || replayMapFlights.length === 0) {
      return 0;
    }
    return countAirborneReplayFlightsAtMinute(replayMapFlights, activeMapSimMinute);
  }, [activeMapSimMinute, replayAvailable, replayMapFlights]);

  const isMapPickActiveForReplay = mapPickSession !== null;
  const replayBlockedByOverlay = suspended || dimmed || isMapPickActiveForReplay;

  // Auto-pause (never auto-resume) when any modal, full-screen workspace, or map-pick session opens.
  if (replayBlockedByOverlay && replayPlaying) {
    setReplayPlaying(false);
  }

  const stopReplayLoopImmediately = useReplayPlaybackLoop({
    active:
      !isRealtime &&
      replayAvailable &&
      replayPlaying &&
      !replayBlockedByOverlay &&
      replayMapFlights.length > 0,
    speed: replaySpeed,
    onAdvance: setReplayOffsetMinute,
  });

  // 60 FPS SSE-interpolated airborne aircraft stream for `'realtime'` worlds (`ADR 0015 §2.3`),
  // with strict 0-idle-frame `cancelAnimationFrame` teardown when paused or `suspended`.
  const realtimeWorldId = isRealtime && world ? world.worldId : null;
  const realtimeMapFlightsRef = useRef<readonly MapFlightView[]>(EMPTY_FLIGHTS);
  const realtimeDisplayMinuteRef = useRef<number>(world?.simMinute ?? 0);
  const worldSimMinuteRef = useRef<number>(world?.simMinute ?? 0);
  useEffect(() => {
    worldSimMinuteRef.current = world?.simMinute ?? 0;
  }, [world?.simMinute]);

  const rebuildRealtimeFlights = useCallback(() => {
    if (!realtimeWorldId) {
      realtimeMapFlightsRef.current = EMPTY_FLIGHTS;
      return;
    }
    const rt = useRealtimeStore.getState();
    const rawFlights = rt.worldId === realtimeWorldId ? rt.activeFlights : [];
    realtimeMapFlightsRef.current = buildRealtimeMapFlights({
      flights: rawFlights,
      airportById,
      layerPrefs: mapLayerPrefs,
      accentColorHex: activeAccentHex,
      rivalOrder,
      rivalBrandColorsById,
    });
  }, [activeAccentHex, airportById, mapLayerPrefs, realtimeWorldId, rivalBrandColorsById, rivalOrder]);

  // Sync converted `MapFlightView[]` whenever SSE `activeFlights` or layer/airport inputs change,
  // and push stationary updates immediately when paused so newly staged/loaded aircraft stay crisp.
  useEffect(() => {
    if (!realtimeWorldId) {
      realtimeMapFlightsRef.current = EMPTY_FLIGHTS;
      cameraControllerRef.current?.clearRealtimeFlights?.();
      return;
    }

    const pushStationaryIfPaused = () => {
      rebuildRealtimeFlights();
      const rt = useRealtimeStore.getState();
      const isPausedNow = rt.worldId === realtimeWorldId ? rt.paused : true;
      const simNow =
        rt.worldId === realtimeWorldId ? rt.anchorSimMinute : worldSimMinuteRef.current;
      if (isPausedNow || suspended) {
        realtimeDisplayMinuteRef.current = simNow;
        cameraControllerRef.current?.setRealtimeFlights?.(
          realtimeMapFlightsRef.current,
          simNow,
        );
      }
    };

    pushStationaryIfPaused();

    let prevActiveFlights = useRealtimeStore.getState().activeFlights;
    let prevAnchorMinute = useRealtimeStore.getState().anchorSimMinute;
    const unsubscribe = useRealtimeStore.subscribe((state) => {
      if (state.worldId !== realtimeWorldId) return;
      const flightsChanged = state.activeFlights !== prevActiveFlights;
      const anchorChanged = state.anchorSimMinute !== prevAnchorMinute;
      if (!flightsChanged && !anchorChanged) return;
      prevActiveFlights = state.activeFlights;
      prevAnchorMinute = state.anchorSimMinute;
      if (flightsChanged) {
        rebuildRealtimeFlights();
      }
      if (state.paused || suspended) {
        realtimeDisplayMinuteRef.current = state.anchorSimMinute;
        cameraControllerRef.current?.setRealtimeFlights?.(
          realtimeMapFlightsRef.current,
          state.anchorSimMinute,
        );
      }
    });

    return () => {
      unsubscribe();
    };
  }, [realtimeWorldId, rebuildRealtimeFlights, suspended]);

  // Run 60 FPS `requestAnimationFrame` ONLY while `isRealtime && !realtimePaused && !suspended`.
  useEffect(() => {
    if (!realtimeWorldId || realtimePaused || suspended) {
      if (realtimeWorldId) {
        const rt = useRealtimeStore.getState();
        const stationaryMin =
          rt.worldId === realtimeWorldId ? rt.anchorSimMinute : worldSimMinuteRef.current;
        realtimeDisplayMinuteRef.current = stationaryMin;
        rebuildRealtimeFlights();
        cameraControllerRef.current?.setRealtimeFlights?.(
          realtimeMapFlightsRef.current,
          stationaryMin,
        );
      }
      return;
    }

    let cancelled = false;
    let rafId: number | null = null;

    const step = (nowPerfMs: number) => {
      if (cancelled) return;
      const rt = useRealtimeStore.getState();
      if (rt.worldId !== realtimeWorldId || rt.paused) {
        return;
      }
      const interpMinute = computeInterpolatedSimMinute(
        {
          anchorSimMinute: rt.anchorSimMinute,
          anchorPerfMs: rt.anchorPerfMs,
          paused: false,
          speed: rt.speed,
        },
        nowPerfMs,
        realtimeDisplayMinuteRef.current,
      );
      realtimeDisplayMinuteRef.current = interpMinute;
      cameraControllerRef.current?.setRealtimeFlights?.(
        realtimeMapFlightsRef.current,
        interpMinute,
      );
      rafId = window.requestAnimationFrame(step);
    };

    rafId = window.requestAnimationFrame(step);

    return () => {
      cancelled = true;
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
    };
  }, [realtimePaused, realtimeWorldId, rebuildRealtimeFlights, suspended]);

  const homeBaseAirport = world ? (rawAirportById.get(world.player.homeAirportId) ?? null) : null;
  const homeBaseIata = homeBaseAirport?.iataCode ?? world?.player.homeAirportId ?? 'UTC';
  const homeBaseUtcOffsetMinutes = homeBaseAirport?.utcOffsetMinutes ?? 0;

  const inspectedFeasibilityAirportId = hoveredFeasibilityAirportId ?? selectedAirportId;
  const inspectedFeasibilityAirport =
    feasibilityEvaluation && inspectedFeasibilityAirportId
      ? (rawAirportById.get(inspectedFeasibilityAirportId) ?? null)
      : null;
  const inspectedFeasibilityResult =
    feasibilityEvaluation && inspectedFeasibilityAirportId
      ? (feasibilityEvaluation.resultsByAirportId.get(inspectedFeasibilityAirportId) ?? null)
      : null;

  const draftPreviewPairs = useMemo(() => {
    if (!mapPickSession) return EMPTY_DRAFT_PREVIEW;
    const pairs = buildMapPickPreviewLegPairs(mapPickSession);
    return pairs.length > 0 ? pairs : EMPTY_DRAFT_PREVIEW;
  }, [mapPickSession]);

  const partitionedRouteLayers = useMemo(() => {
    return partitionMapRoutePairs({
      routePairs: world ? (routePairsQuery.data?.pairs ?? []) : [],
      airportById,
      preferences: mapLayerPrefs,
      accentColorHex: activeAccentHex,
      selectedPairKey: routePairModalTarget?.pairKey ?? null,
      hoveredPairKey: hoveredRoutePairKey,
      draftPreviewPairs,
      rivalOrder,
      rivalBrandColorsById,
    });
  }, [
    activeAccentHex,
    airportById,
    draftPreviewPairs,
    hoveredRoutePairKey,
    mapLayerPrefs,
    rivalBrandColorsById,
    rivalOrder,
    routePairModalTarget?.pairKey,
    routePairsQuery.data?.pairs,
    world,
  ]);

  const eligibleRoutePairs: readonly PartitionedRoutePair[] = useMemo(() => {
    return [
      ...partitionedRouteLayers.selected,
      ...partitionedRouteLayers.ownCommitted,
      ...partitionedRouteLayers.ownQueued,
      ...partitionedRouteLayers.ownUnassigned,
      ...partitionedRouteLayers.ownQueuedUnassigned,
      ...partitionedRouteLayers.partner,
      ...partitionedRouteLayers.rivalHighlighted,
    ];
  }, [partitionedRouteLayers]);

  const isMapPickActive = mapPickSession !== null;
  const effectiveSelectedAirportId: AirportId | null = isMapPickActive
    ? (mapPickSession.focusedAirportId ??
      mapPickSession.selectedIds[mapPickSession.selectedIds.length - 1] ??
      null)
    : selectedAirportId;

  const selectedAirport = effectiveSelectedAirportId
    ? (airportById.get(effectiveSelectedAirportId) ?? null)
    : null;
  const selectedRawAirport = effectiveSelectedAirportId
    ? (rawAirportById.get(effectiveSelectedAirportId) ?? null)
    : null;

  const handleControllerReady = useCallback(
    (controller: MapCameraController | null) => {
      cameraControllerRef.current = controller;
      if (controller && realtimeWorldId) {
        rebuildRealtimeFlights();
        const rt = useRealtimeStore.getState();
        const initMin =
          rt.worldId === realtimeWorldId ? rt.anchorSimMinute : realtimeDisplayMinuteRef.current;
        controller.setRealtimeFlights?.(realtimeMapFlightsRef.current, initMin);
      }
    },
    [realtimeWorldId, rebuildRealtimeFlights],
  );

  const handleZoomIn = useCallback(() => {
    cameraControllerRef.current?.zoomBy(1);
  }, []);

  const handleZoomOut = useCallback(() => {
    cameraControllerRef.current?.zoomBy(-1);
  }, []);

  const handleSelectAirportOnCanvas = useCallback(
    (airportId: AirportId | null) => {
      setChooserState(null);
      setHoveredRoutePairKey(null);
      if (useAppStore.getState().mapPickSession !== null) {
        if (airportId !== null) {
          pickAirportInMapSession(airportId);
        }
        return;
      }
      if (airportId !== null) {
        openAirportModal(airportId);
      } else {
        setSelectedAirportId(null);
      }
    },
    [openAirportModal, pickAirportInMapSession, setHoveredRoutePairKey, setSelectedAirportId],
  );

  const handlePickRoutePairsOnCanvas = useCallback(
    (result: MapRoutePickResult) => {
      if (useAppStore.getState().mapPickSession !== null) {
        return;
      }
      if (result.candidates.length === 0) {
        setChooserState(null);
        setHoveredRoutePairKey(null);
        return;
      }
      if (result.candidates.length === 1) {
        const only = result.candidates[0];
        setChooserState(null);
        setHoveredRoutePairKey(null);
        if (only) {
          openRoutePairModal(
            only.airportAId,
            only.airportBId,
            only.baseRelationship === 'own_unassigned' ||
              only.baseRelationship === 'own_queued_unassigned'
              ? { initialTab: 'own' }
              : undefined,
          );
        }
        return;
      }
      setChooserState({
        candidates: result.candidates,
        anchorX: result.clientX,
        anchorY: result.clientY,
      });
    },
    [openRoutePairModal, setHoveredRoutePairKey],
  );

  const handleFocusAirport = useCallback(
    (airport: MapAirportView) => {
      setChooserState(null);
      if (useAppStore.getState().mapPickSession !== null) {
        focusAirportInMapSession(airport.id);
      } else {
        setSelectedAirportId(airport.id);
      }
      cameraControllerRef.current?.focusPoint(airport.lon, airport.lat, 5.8);
    },
    [focusAirportInMapSession, setSelectedAirportId],
  );

  return (
    <div
      className="relative h-full w-full overflow-hidden"
      data-testid="world-map-screen"
    >
      {/* Persistent WebGL MapLibre + deck.gl canvas: always mounted, never display:none */}
      <div
        className={`h-full w-full transition-[filter] duration-150 ${
          dimmed && !isMapPickActive ? 'brightness-75 saturate-[0.4]' : ''
        }`}
      >
        <WorldMapCanvas
          catalogId={world?.catalogId ?? 'default'}
          airports={mapAirports}
          routes={EMPTY_ROUTES}
          partitionedRouteLayers={partitionedRouteLayers}
          flights={replayAvailable ? replayMapFlights : EMPTY_FLIGHTS}
          simMinute={activeMapSimMinute}
          projection={mapProjection}
          locale={locale}
          labelMode={mapLabelMode}
          baseAirportIds={baseAirportIds}
          plannedBaseAirportIds={plannedBaseAirportIds}
          selectedAirportId={effectiveSelectedAirportId}
          accentColorHex={activeAccentHex}
          feasibilityOverlay={feasibilityRenderData}
          initialCamera={{ centerLon: 12, centerLat: 22, zoom: 1.75, bearing: 0, pitch: 0 }}
          suspended={suspended}
          fullViewport
          {...(adapterFactory ? { adapterFactory } : {})}
          onSelectAirport={handleSelectAirportOnCanvas}
          {...(mapFeasibilityOverlay.enabled
            ? { onHoverAirport: setHoveredFeasibilityAirportId }
            : {})}
          onPickRoutePairs={handlePickRoutePairsOnCanvas}
          onControllerReady={handleControllerReady}
        />
      </div>

      {/* Floating Map-Pick Bar when suspended-overlay picking is active */}
      {!suspended && isMapPickActive && (
        <MapPickBar
          airports={mapAirports}
          baseAirportIds={baseAirportIds}
          locale={locale}
          onFocusAirport={handleFocusAirport}
        />
      )}

      {/* Cursor-Adjacent Nearby Crossing-Arc Chooser */}
      {!suspended && !isMapPickActive && !dimmed && chooserState && (
        <NearbyPairChooser
          candidates={chooserState.candidates}
          anchorX={chooserState.anchorX}
          anchorY={chooserState.anchorY}
          airportById={airportById}
          onHoverPair={setHoveredRoutePairKey}
          onSelectPair={(a, b) => {
            const matched = chooserState.candidates.find(
              (c) =>
                (c.airportAId === a && c.airportBId === b) ||
                (c.airportAId === b && c.airportBId === a),
            );
            setChooserState(null);
            openRoutePairModal(
              a,
              b,
              matched?.baseRelationship === 'own_unassigned' ||
                matched?.baseRelationship === 'own_queued_unassigned'
                ? { initialTab: 'own' }
                : undefined,
            );
          }}
          onClose={() => {
            setChooserState(null);
          }}
        />
      )}

      {/* Floating Map Controls & Selected Airport Quick Bar (rendered inside safe insets when uncovered) */}
      {!suspended && (
        <div
          className={`pointer-events-none absolute inset-x-0 z-20 ${
            isMapPickActive ? 'bottom-4 top-28' : 'bottom-16 top-16'
          }`}
        >
          <MapControls
            airports={mapAirports}
            baseAirportIds={baseAirportIds}
            locale={locale}
            projection={mapProjection}
            labelMode={mapLabelMode}
            layerPrefs={mapLayerPrefs}
            rivals={world?.rivals ?? []}
            eligibleRoutePairs={eligibleRoutePairs}
            pickMode={isMapPickActive}
            {...(world
              ? {
                  feasibility: {
                    enabled: mapFeasibilityOverlay.enabled,
                    referenceBaseId: resolvedFeasibilityBaseId,
                    aircraftTypeId: resolvedFeasibilityAircraftTypeId,
                    payloadMode: mapFeasibilityOverlay.payloadMode,
                    baseOptions: feasibilityBaseOptions,
                    aircraftTypes,
                    onToggle: (enabled) => {
                      if (!enabled) {
                        setHoveredFeasibilityAirportId(null);
                      }
                      patchMapFeasibilityOverlay({
                        enabled,
                        ...(enabled && mapFeasibilityOverlay.referenceBaseId === null
                          ? { referenceBaseId: resolvedFeasibilityBaseId }
                          : {}),
                        ...(enabled && mapFeasibilityOverlay.aircraftTypeId === null
                          ? { aircraftTypeId: resolvedFeasibilityAircraftTypeId }
                          : {}),
                      });
                    },
                    onChangeReferenceBase: (airportId) => {
                      patchMapFeasibilityOverlay({ referenceBaseId: airportId });
                    },
                    onChangeAircraftType: (aircraftTypeId) => {
                      patchMapFeasibilityOverlay({ aircraftTypeId, cabinConfig: null });
                    },
                    onChangePayloadMode: (payloadMode) => {
                      patchMapFeasibilityOverlay({ payloadMode });
                    },
                  },
                  ...(isRealtime
                    ? {}
                    : {
                        replayOpen,
                        replayHasCompletedWeek: hasCompletedWeek,
                        onToggleReplay: () => {
                          setReplayOpen((prev) => {
                            const next = !prev;
                            if (!next) {
                              stopReplayLoopImmediately();
                              setReplayPlaying(false);
                            } else {
                              setReplayPlaying(false);
                            }
                            return next;
                          });
                        },
                      }),
                }
              : {})}
            onSetProjection={setMapProjection}
            onSetLabelMode={setMapLabelMode}
            onSetLayerPrefs={setMapLayerPrefs}
            onToggleHighlightedRival={toggleHighlightedRival}
            onResetLayerPrefs={resetMapLayerPrefs}
            onZoomIn={handleZoomIn}
            onZoomOut={handleZoomOut}
            onFocusAirport={handleFocusAirport}
            onOpenRoutePair={(a, b) => {
              setChooserState(null);
              openRoutePairModal(a, b);
            }}
          />

          {/* Top-Center Collapsible Last-Week Visual Flight Replay Scrubber (weekly mode only) */}
          {!isRealtime && !isMapPickActive && world && replayOpen && (
            <div className="pointer-events-none absolute left-1/2 top-3 z-20 max-w-[calc(100vw-11rem)] -translate-x-1/2">
              <MapReplayScrubber
                available={Boolean(hasCompletedWeek && replayData?.available)}
                isLoading={hasCompletedWeek && lastWeekReplayQuery.isLoading}
                weekIndex={replayData?.weekIndex ?? null}
                weekStartMinute={replayWeekStartMinute}
                offsetMinute={replayOffsetMinute}
                playing={replayPlaying}
                speed={replaySpeed}
                tzMode={replayTzMode}
                homeBaseIata={homeBaseIata}
                homeBaseUtcOffsetMinutes={homeBaseUtcOffsetMinutes}
                airborneCount={airborneReplayCount}
                totalWeekFlights={replayMapFlights.length}
                locale={locale}
                timeFormat={timeFormat}
                onTogglePlay={() => {
                  setReplayPlaying((prev) => {
                    const next = !prev;
                    if (!next) {
                      stopReplayLoopImmediately();
                    }
                    return next;
                  });
                }}
                onScrubOffset={(nextOffset) => {
                  setReplayOffsetMinute(nextOffset);
                }}
                onChangeSpeed={(nextSpeed) => {
                  setReplaySpeed(nextSpeed);
                }}
                onToggleTzMode={() => {
                  setReplayTzMode((prev) => (prev === 'utc' ? 'base_local' : 'utc'));
                }}
                onClose={() => {
                  stopReplayLoopImmediately();
                  setReplayPlaying(false);
                  setReplayOpen(false);
                }}
              />
            </div>
          )}

          {!isMapPickActive && world && (
            <div className="pointer-events-none absolute bottom-3 left-3 z-20 flex max-w-[min(40rem,calc(100vw-1.5rem))] flex-col items-start gap-2">
              {feasibilityEvaluation && feasibilityRefBase && feasibilityAircraftType && (
                <MapFeasibilityPanel
                  referenceBase={feasibilityRefBase}
                  aircraftType={feasibilityAircraftType}
                  evaluation={feasibilityEvaluation}
                  inspectedAirport={inspectedFeasibilityAirport}
                  inspectedResult={inspectedFeasibilityResult}
                  locale={locale}
                  onChangePayloadMode={(payloadMode) => {
                    patchMapFeasibilityOverlay({ payloadMode });
                  }}
                  onClose={() => {
                    setHoveredFeasibilityAirportId(null);
                    closeMapFeasibilityOverlay();
                  }}
                />
              )}
              <div
                data-testid="live-map-selection-bar"
                className="pointer-events-auto flex flex-wrap items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 px-3 py-2 text-xs text-[var(--text-primary)] shadow-xl"
              >
                <span data-testid="live-map-selected-airport" className="font-medium">
                  {selectedAirport
                    ? t('map.selectedAirport', {
                        iata: selectedAirport.iataCode,
                        name: resolveLocalizedAirportName(selectedAirport, locale),
                      })
                    : t('map.noAirportSelected')}
                </span>

                {selectedAirport && selectedRawAirport && (
                  <span
                    className="inline-flex items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-0.5 font-mono text-[11px] font-medium text-[var(--text-primary)] tabular-nums"
                    data-testid="live-map-plateau-badge"
                  >
                    <AirfieldElevationIcon
                      airport={selectedRawAirport}
                      locale={locale}
                      size={14}
                      testId="live-map-elevation-icon"
                    />
                    <span>
                      {t('airports.airfieldElevationRunwayCompact', {
                        elevation: formatIntegerCount(selectedRawAirport.elevationMeters, locale),
                        runway: formatIntegerCount(selectedRawAirport.longestRunwayMeters, locale),
                      })}
                    </span>
                  </span>
                )}

                {selectedAirport && baseAirportIds.has(selectedAirport.id) && (
                  <span data-testid="live-map-player-base-badge">
                    <StatusBadge tone="success" label={t('map.playerBaseBadge')} />
                  </span>
                )}

                {selectedAirport && plannedBaseAirportIds.has(selectedAirport.id) && (
                  <span data-testid="live-map-planned-base-badge">
                    <StatusBadge tone="warning" label={t('airports.queuedOpenBadge')} />
                  </span>
                )}

                {selectedAirport && (rivalBaseCountByAirportId.get(selectedAirport.id) ?? 0) > 0 && (
                  <span data-testid="live-map-rival-base-badge">
                    <StatusBadge
                      tone="warning"
                      label={t('map.rivalBaseBadge', {
                        count: rivalBaseCountByAirportId.get(selectedAirport.id) ?? 0,
                      })}
                    />
                  </span>
                )}

                {selectedAirport && (
                  <>
                    <button
                      type="button"
                      data-testid="live-map-open-airport-modal-btn"
                      onClick={() => {
                        openAirportModal(selectedAirport.id);
                      }}
                      className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2 py-0.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
                    >
                      {t('airportModal.inspectAirportAction')}
                    </button>
                    <button
                      type="button"
                      data-testid="live-map-create-service-btn"
                      onClick={() => {
                        openFlightLineEditor({ initialBaseId: selectedAirport.id, initialStep: 1 });
                      }}
                      className="at-accent-btn rounded px-2.5 py-0.5 text-xs font-semibold"
                    >
                      {t('airportModal.createServiceAction')}
                    </button>
                    <button
                      type="button"
                      data-testid="live-map-inspect-market-btn"
                      onClick={() => {
                        setActiveScreen('airports');
                      }}
                      className="at-accent-outline rounded border px-2.5 py-0.5 text-xs font-medium"
                    >
                      {t('map.inspectMarketAction')}
                    </button>
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
