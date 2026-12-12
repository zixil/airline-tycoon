import type { WorldSummaryResponse } from '@airline-tycoon/shared';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useAirportsQuery, useFleetQuery, useRoutesQuery } from '../api/index.js';
import { PanelCard, StatusBadge } from '../components/UiPrimitives.js';
import type { SupportedLocale } from '../i18n/index.js';
import {
  WorldMapCanvas,
  derivePlayerBaseAirportIds,
  resolveLocalizedAirportName,
  type MapAirportView,
  type MapFlightView,
  type MapLabelMode,
  type MapProjectionMode,
  type MapRouteView,
} from '../map/index.js';
import { useAppStore, type MapRouteFilter } from '../state/useAppStore.js';
import { formatIntegerCount } from '../i18n/format.js';
import { resolveAirportPlateauCategory } from './aircraftPhysicsUi.js';

export interface WorldMapScreenProps {
  readonly world: WorldSummaryResponse;
  readonly locale: SupportedLocale;
}

export function WorldMapScreen({ world, locale }: WorldMapScreenProps) {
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

  const selectedAirport = selectedAirportId ? airportById.get(selectedAirportId) ?? null : null;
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

  return (
    <div className="space-y-4" data-testid="world-map-screen">
      <PanelCard
        title={t('map.sectionTitle')}
        actions={
          <div className="flex flex-wrap items-center gap-3 text-xs">
            <span className="text-slate-400">{t('map.offlineBasemapBadge')}</span>
            <label htmlFor="live-map-projection" className="text-slate-300">
              {t('map.projectionLabel')}
            </label>
            <select
              id="live-map-projection"
              data-testid="live-map-projection"
              value={mapProjection}
              onChange={(e) => {
                setMapProjection(e.target.value as MapProjectionMode);
              }}
              className="rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
            >
              <option value="globe">{t('map.projectionGlobe')}</option>
              <option value="mercator">{t('map.projectionMercator')}</option>
            </select>

            <div className="flex items-center gap-1.5">
              <span className="text-slate-300">{t('map.labelsLabel')}</span>
              <div
                role="group"
                aria-label={t('map.labelsLabel')}
                data-testid="live-map-label-mode"
                className="inline-flex overflow-hidden rounded border border-slate-700 bg-slate-950"
              >
                {(
                  [
                    { value: 'city', labelKey: 'map.labelModeCity' },
                    { value: 'iata', labelKey: 'map.labelModeIata' },
                    { value: 'icao', labelKey: 'map.labelModeIcao' },
                    { value: 'none', labelKey: 'map.labelModeOff' },
                  ] as const satisfies readonly {
                    readonly value: MapLabelMode;
                    readonly labelKey: string;
                  }[]
                ).map((opt, idx) => {
                  const active = mapLabelMode === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      data-testid={`map-label-mode-${opt.value}`}
                      aria-pressed={active}
                      onClick={() => {
                        setMapLabelMode(opt.value);
                      }}
                      className={`px-2 py-1 text-xs font-medium transition ${
                        idx > 0 ? 'border-l border-slate-700' : ''
                      } ${
                        active
                          ? 'bg-sky-600 text-white'
                          : 'text-slate-300 hover:bg-slate-800 hover:text-slate-100'
                      }`}
                    >
                      {t(opt.labelKey)}
                    </button>
                  );
                })}
              </div>
            </div>

            <label htmlFor="live-map-filter" className="text-slate-300">
              {t('map.filterLabel')}
            </label>
            <select
              id="live-map-filter"
              data-testid="live-map-filter"
              value={mapRouteFilter}
              onChange={(e) => {
                setMapRouteFilter(e.target.value as MapRouteFilter);
              }}
              className="rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
            >
              <option value="all">{t('map.filterAll')}</option>
              <option value="own">{t('map.filterOwn')}</option>
              <option value="rivals">{t('map.filterRivals')}</option>
            </select>
          </div>
        }
      >
        {airportsQuery.isLoading ? (
          <p className="text-sm text-slate-400">{t('states.loading')}</p>
        ) : (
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
            onSelectAirport={setSelectedAirportId}
            heightPx={480}
          />
        )}

        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-300">
          <div className="flex flex-wrap items-center gap-2">
            <span data-testid="live-map-selected-airport">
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
          </div>
          {selectedAirport && (
            <button
              type="button"
              onClick={() => {
                setActiveScreen('airports');
              }}
              className="rounded border border-sky-600/70 bg-sky-950/60 px-2.5 py-1 text-xs font-medium text-sky-200 hover:bg-sky-900/70"
            >
              {t('map.inspectMarketAction')}
            </button>
          )}
        </div>
      </PanelCard>
    </div>
  );
}
