import type { WorldSummaryResponse } from '@airline-tycoon/shared';
import { useCallback, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useAirportsQuery, useFleetQuery, useRoutesQuery } from '../api/index.js';
import { MapControls } from '../components/MapControls.js';
import { StatusBadge } from '../components/UiPrimitives.js';
import { formatIntegerCount } from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import {
  WorldMapCanvas,
  derivePlayerBaseAirportIds,
  resolveLocalizedAirportName,
  type MapAirportView,
  type MapCameraController,
  type MapFlightView,
  type MapRouteView,
} from '../map/index.js';
import { useAppStore } from '../state/useAppStore.js';
import { resolveAccentTokens } from '../theme/tokens.js';
import { resolveAirportPlateauCategory } from './aircraftPhysicsUi.js';

export interface WorldMapScreenProps {
  readonly world: WorldSummaryResponse;
  readonly locale: SupportedLocale;
  /** True when covered by an opaque full-screen workspace overlay (pauses idle rendering & hover picking). */
  readonly suspended?: boolean;
  /** True when an accessible modal is open over the map (dims & desaturates the canvas). */
  readonly dimmed?: boolean;
}

export function WorldMapScreen({
  world,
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
  const activeAccentHex = useMemo(
    () => resolveAccentTokens(accentPreset, customAccentHex).hex,
    [accentPreset, customAccentHex],
  );

  const cameraControllerRef = useRef<MapCameraController | null>(null);

  const airportsQuery = useAirportsQuery(world.worldId, world.stateVersion);
  const routesQuery = useRoutesQuery(world.worldId, world.stateVersion, 'public');
  const fleetQuery = useFleetQuery(world.worldId, world.stateVersion);

  const fleet = fleetQuery.data?.fleet;
  const baseAirportIds = useMemo(
    () =>
      derivePlayerBaseAirportIds({
        homeAirportId: world.player.homeAirportId,
        operatingBaseIds: world.player.operatingBaseIds,
        ...(fleet ? { fleet } : {}),
      }),
    [world.player.homeAirportId, world.player.operatingBaseIds, fleet],
  );

  const rivalBaseCountByAirportId = useMemo(() => {
    const counts = new Map<string, number>();
    for (const rival of world.rivals) {
      const bases =
        rival.operatingBaseIds.length > 0 ? rival.operatingBaseIds : [rival.homeAirportId];
      for (const baseId of bases) {
        counts.set(baseId, (counts.get(baseId) ?? 0) + 1);
      }
    }
    return counts;
  }, [world.rivals]);

  const mapAirports: readonly MapAirportView[] = useMemo(() => {
    return (airportsQuery.data?.airports ?? []).map((ap) => ({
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
  }, [airportsQuery.data?.airports, baseAirportIds]);

  const airportById = useMemo(() => {
    const map = new Map<string, MapAirportView>();
    for (const ap of mapAirports) {
      map.set(ap.id, ap);
    }
    return map;
  }, [mapAirports]);

  const mapRoutes: readonly MapRouteView[] = useMemo(() => {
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
  }, [routesQuery.data?.services, airportById, mapRouteFilter, world.playerAirlineId]);

  const mapFlights: readonly MapFlightView[] = useMemo(() => {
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
  }, [routesQuery.data?.occurrences, airportById, mapRouteFilter, world.playerAirlineId]);

  const selectedAirport = selectedAirportId ? (airportById.get(selectedAirportId) ?? null) : null;
  const selectedRawAirport = useMemo(
    () =>
      selectedAirportId
        ? ((airportsQuery.data?.airports ?? []).find((ap) => ap.id === selectedAirportId) ?? null)
        : null,
    [airportsQuery.data?.airports, selectedAirportId],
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

  const handleFocusAirport = useCallback(
    (airport: MapAirportView) => {
      setSelectedAirportId(airport.id);
      cameraControllerRef.current?.focusPoint(airport.lon, airport.lat, 5.8);
    },
    [setSelectedAirportId],
  );

  return (
    <div
      className="relative h-full w-full overflow-hidden"
      data-testid="world-map-screen"
    >
      {/* Persistent WebGL MapLibre + deck.gl canvas: always mounted, never display:none */}
      <div
        className={`h-full w-full transition-[filter] duration-150 ${
          dimmed ? 'brightness-75 saturate-[0.4]' : ''
        }`}
      >
        <WorldMapCanvas
          airports={mapAirports}
          routes={mapRoutes}
          flights={mapFlights}
          simMinute={world.simMinute}
          projection={mapProjection}
          locale={locale}
          labelMode={mapLabelMode}
          baseAirportIds={baseAirportIds}
          selectedAirportId={selectedAirportId}
          accentColorHex={activeAccentHex}
          singleWorldMercator
          initialCamera={{ centerLon: 12, centerLat: 22, zoom: 1.75, bearing: 0, pitch: 0 }}
          suspended={suspended}
          fullViewport
          onSelectAirport={setSelectedAirportId}
          onControllerReady={handleControllerReady}
        />
      </div>

      {/* Floating Map Controls & Selected Airport Quick Bar (rendered inside safe insets when uncovered) */}
      {!suspended && (
        <div className="pointer-events-none absolute inset-x-0 bottom-16 top-16 z-20">
          <MapControls
            airports={mapAirports}
            baseAirportIds={baseAirportIds}
            locale={locale}
            projection={mapProjection}
            labelMode={mapLabelMode}
            routeFilter={mapRouteFilter}
            onSetProjection={setMapProjection}
            onSetLabelMode={setMapLabelMode}
            onSetRouteFilter={setMapRouteFilter}
            onZoomIn={handleZoomIn}
            onZoomOut={handleZoomOut}
            onFocusAirport={handleFocusAirport}
          />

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
        </div>
      )}
    </div>
  );
}
