import type { AirportId, PublicAirportView, WorldSummaryResponse } from '@airline-tycoon/shared';
import { useCallback, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  useAirportsQuery,
  useFleetQuery,
  usePlanProjectionQuery,
  useRoutePairsQuery,
} from '../api/index.js';
import { getAirportByIdMap } from '../components/airportSearch.js';
import { AirfieldElevationIcon } from '../components/AirfieldElevationIcon.js';
import { MapControls } from '../components/MapControls.js';
import { MapPickBar } from '../components/MapPickBar.js';
import { NearbyPairChooser } from '../components/NearbyPairChooser.js';
import { StatusBadge } from '../components/UiPrimitives.js';
import { formatIntegerCount } from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import {
  WorldMapCanvas,
  derivePlayerBaseAirportIds,
  partitionMapRoutePairs,
  resolveLocalizedAirportName,
  type MapAirportView,
  type MapCameraController,
  type MapFlightView,
  type MapRoutePickResult,
  type MapRouteView,
  type PartitionedRoutePair,
  type PickedRoutePairCandidate,
} from '../map/index.js';
import { buildMapPickPreviewLegPairs } from '../state/mapPickController.js';
import { useAppStore } from '../state/useAppStore.js';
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
    });
  }, [
    activeAccentHex,
    airportById,
    draftPreviewPairs,
    hoveredRoutePairKey,
    mapLayerPrefs,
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

  const handleControllerReady = useCallback((controller: MapCameraController | null) => {
    cameraControllerRef.current = controller;
  }, []);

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
          flights={EMPTY_FLIGHTS}
          simMinute={world?.simMinute ?? 0}
          projection={mapProjection}
          locale={locale}
          labelMode={mapLabelMode}
          baseAirportIds={baseAirportIds}
          plannedBaseAirportIds={plannedBaseAirportIds}
          selectedAirportId={effectiveSelectedAirportId}
          accentColorHex={activeAccentHex}
          initialCamera={{ centerLon: 12, centerLat: 22, zoom: 1.75, bearing: 0, pitch: 0 }}
          suspended={suspended}
          fullViewport
          onSelectAirport={handleSelectAirportOnCanvas}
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

          {!isMapPickActive && world && (
            <div className="pointer-events-none absolute bottom-3 left-3 z-20 max-w-[min(40rem,calc(100vw-1.5rem))]">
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
