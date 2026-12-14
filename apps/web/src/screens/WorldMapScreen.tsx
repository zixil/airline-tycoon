import type { AirportId, PublicAirportView, WorldSummaryResponse } from '@airline-tycoon/shared';
import { useCallback, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useAirportsQuery, useFleetQuery, useRoutesQuery } from '../api/index.js';
import { MapControls } from '../components/MapControls.js';
import { MapPickBar } from '../components/MapPickBar.js';
import { StatusBadge } from '../components/UiPrimitives.js';
import { formatIntegerCount } from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import {
  WorldMapCanvas,
  derivePlayerBaseAirportIds,
  parseMapHexToRgb,
  resolveLocalizedAirportName,
  type MapAirportView,
  type MapCameraController,
  type MapFlightView,
  type MapRouteView,
} from '../map/index.js';
import { buildMapPickPreviewLegPairs } from '../state/mapPickController.js';
import { useAppStore } from '../state/useAppStore.js';
import { resolveAccentTokens } from '../theme/tokens.js';
import { resolveAirportPlateauCategory } from './aircraftPhysicsUi.js';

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

const EMPTY_BASE_IDS: ReadonlySet<string> = new Set();
const EMPTY_ROUTES: readonly MapRouteView[] = [];
const EMPTY_FLIGHTS: readonly MapFlightView[] = [];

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
  const mapRouteFilter = useAppStore((s) => s.mapRouteFilter);
  const setMapRouteFilter = useAppStore((s) => s.setMapRouteFilter);
  const selectedAirportId = useAppStore((s) => s.selectedAirportId);
  const setSelectedAirportId = useAppStore((s) => s.setSelectedAirportId);
  const setActiveScreen = useAppStore((s) => s.setActiveScreen);
  const accentPreset = useAppStore((s) => s.accentPreset);
  const customAccentHex = useAppStore((s) => s.customAccentHex);
  const mapPickSession = useAppStore((s) => s.mapPickSession);
  const pickAirportInMapSession = useAppStore((s) => s.pickAirportInMapSession);
  const focusAirportInMapSession = useAppStore((s) => s.focusAirportInMapSession);

  const activeAccentHex = useMemo(
    () => resolveAccentTokens(accentPreset, customAccentHex).hex,
    [accentPreset, customAccentHex],
  );

  const cameraControllerRef = useRef<MapCameraController | null>(null);

  const airportsQuery = useAirportsQuery(world?.worldId ?? null, world?.stateVersion);
  const routesQuery = useRoutesQuery(world?.worldId ?? null, world?.stateVersion, 'public');
  const fleetQuery = useFleetQuery(world?.worldId ?? null, world?.stateVersion);

  const rawAirports = useMemo(
    () => (world ? (airportsQuery.data?.airports ?? []) : preWorldAirports),
    [airportsQuery.data?.airports, preWorldAirports, world],
  );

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

  const airportById = useMemo(() => {
    const map = new Map<string, MapAirportView>();
    for (const ap of mapAirports) {
      map.set(ap.id, ap);
    }
    return map;
  }, [mapAirports]);

  const committedRoutes: readonly MapRouteView[] = useMemo(() => {
    if (!world) return EMPTY_ROUTES;
    const services = routesQuery.data?.services ?? [];
    const results: MapRouteView[] = [];
    for (const svc of services) {
      if (svc.lifecycle === 'discontinued') continue;
      const isOwn = svc.airlineId === world.playerAirlineId;
      if (mapRouteFilter === 'own' && !isOwn) continue;
      if (mapRouteFilter === 'rivals' && isOwn) continue;
      const orig = airportById.get(svc.originId);
      const dest = airportById.get(svc.destinationId);
      if (!orig || !dest) continue;
      results.push({
        id: svc.id,
        originId: svc.originId,
        destinationId: svc.destinationId,
        origin: { lon: orig.lon, lat: orig.lat },
        destination: { lon: dest.lon, lat: dest.lat },
        isPlayerOwned: isOwn,
        active: true,
      });
    }
    return results;
  }, [routesQuery.data?.services, airportById, mapRouteFilter, world]);

  // Temporary dotted great-circle preview arcs during origin_destination / stop_chain map-pick
  const effectiveMapRoutes: readonly MapRouteView[] = useMemo(() => {
    if (!mapPickSession) {
      return committedRoutes;
    }
    const previewPairs = buildMapPickPreviewLegPairs(mapPickSession);
    if (previewPairs.length === 0) {
      return committedRoutes;
    }
    const [accR, accG, accB] = parseMapHexToRgb(activeAccentHex);
    const previewRoutes: MapRouteView[] = [];
    for (let i = 0; i < previewPairs.length; i += 1) {
      const pair = previewPairs[i];
      if (!pair) continue;
      const orig = airportById.get(pair[0]);
      const dest = airportById.get(pair[1]);
      if (!orig || !dest) continue;
      previewRoutes.push({
        id: `map-pick-preview-${String(i)}-${orig.id}-${dest.id}`,
        originId: orig.id,
        destinationId: dest.id,
        origin: { lon: orig.lon, lat: orig.lat },
        destination: { lon: dest.lon, lat: dest.lat },
        isPlayerOwned: true,
        active: true,
        style: 'dotted',
        colorRgba: [accR, accG, accB, 255],
      });
    }
    if (previewRoutes.length === 0) {
      return committedRoutes;
    }
    return [...committedRoutes, ...previewRoutes];
  }, [activeAccentHex, airportById, committedRoutes, mapPickSession]);

  const mapFlights: readonly MapFlightView[] = useMemo(() => {
    if (!world) return EMPTY_FLIGHTS;
    const occurrences = routesQuery.data?.occurrences ?? [];
    const results: MapFlightView[] = [];
    for (const occ of occurrences) {
      const isOwn = occ.operatingAirlineId === world.playerAirlineId;
      if (mapRouteFilter === 'own' && !isOwn) continue;
      if (mapRouteFilter === 'rivals' && isOwn) continue;
      const orig = airportById.get(occ.originId);
      const dest = airportById.get(occ.destinationId);
      if (!orig || !dest) continue;
      results.push({
        id: occ.id,
        serviceId: occ.serviceId,
        origin: { lon: orig.lon, lat: orig.lat },
        destination: { lon: dest.lon, lat: dest.lat },
        departureMinute: occ.departureMinute,
        arrivalMinute: occ.arrivalMinute,
        isPlayerOwned: isOwn,
        status: 'airborne',
      });
    }
    return results;
  }, [routesQuery.data?.occurrences, airportById, mapRouteFilter, world]);

  const isMapPickActive = mapPickSession !== null;
  const effectiveSelectedAirportId: AirportId | null = isMapPickActive
    ? (mapPickSession.focusedAirportId ??
      mapPickSession.selectedIds[mapPickSession.selectedIds.length - 1] ??
      null)
    : selectedAirportId;

  const selectedAirport = effectiveSelectedAirportId
    ? (airportById.get(effectiveSelectedAirportId) ?? null)
    : null;
  const selectedRawAirport = useMemo(
    () =>
      effectiveSelectedAirportId
        ? (rawAirports.find((ap) => ap.id === effectiveSelectedAirportId) ?? null)
        : null,
    [effectiveSelectedAirportId, rawAirports],
  );
  const selectedPlateau = selectedRawAirport
    ? resolveAirportPlateauCategory(selectedRawAirport)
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
      if (useAppStore.getState().mapPickSession !== null) {
        if (airportId !== null) {
          pickAirportInMapSession(airportId);
        }
        return;
      }
      setSelectedAirportId(airportId);
    },
    [pickAirportInMapSession, setSelectedAirportId],
  );

  const handleFocusAirport = useCallback(
    (airport: MapAirportView) => {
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
          airports={mapAirports}
          routes={effectiveMapRoutes}
          flights={mapFlights}
          simMinute={world?.simMinute ?? 0}
          projection={mapProjection}
          locale={locale}
          labelMode={mapLabelMode}
          baseAirportIds={baseAirportIds}
          selectedAirportId={effectiveSelectedAirportId}
          accentColorHex={activeAccentHex}
          singleWorldMercator
          initialCamera={{ centerLon: 12, centerLat: 22, zoom: 1.75, bearing: 0, pitch: 0 }}
          suspended={suspended}
          fullViewport
          onSelectAirport={handleSelectAirportOnCanvas}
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
            routeFilter={mapRouteFilter}
            pickMode={isMapPickActive}
            onSetProjection={setMapProjection}
            onSetLabelMode={setMapLabelMode}
            onSetRouteFilter={setMapRouteFilter}
            onZoomIn={handleZoomIn}
            onZoomOut={handleZoomOut}
            onFocusAirport={handleFocusAirport}
          />

          {!isMapPickActive && world && (
            <div className="pointer-events-none absolute bottom-3 left-3 z-20 max-w-[min(34rem,calc(100vw-1.5rem))]">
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

                {selectedAirport && selectedRawAirport && selectedPlateau && (
                  <span data-testid="live-map-plateau-badge">
                    <StatusBadge
                      tone={
                        selectedPlateau === 'high_plateau'
                          ? 'danger'
                          : selectedPlateau === 'plateau'
                            ? 'warning'
                            : 'neutral'
                      }
                      label={t('airports.airfieldElevationRunwaySummary', {
                        plateau: t(`airports.plateau.${selectedPlateau}`),
                        elevation: formatIntegerCount(selectedRawAirport.elevationMeters, locale),
                        runway: formatIntegerCount(selectedRawAirport.longestRunwayMeters, locale),
                      })}
                    />
                  </span>
                )}

                {selectedAirport && baseAirportIds.has(selectedAirport.id) && (
                  <span data-testid="live-map-player-base-badge">
                    <StatusBadge tone="success" label={t('map.playerBaseBadge')} />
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
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
