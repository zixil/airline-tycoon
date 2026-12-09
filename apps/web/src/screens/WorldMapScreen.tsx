import type { WorldSummaryResponse } from '@airline-tycoon/shared';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useAirportsQuery, useRoutesQuery } from '../api/index.js';
import { PanelCard } from '../components/UiPrimitives.js';
import type { SupportedLocale } from '../i18n/index.js';
import {
  WorldMapCanvas,
  resolveLocalizedAirportName,
  type MapAirportView,
  type MapFlightView,
  type MapProjectionMode,
  type MapRouteView,
} from '../map/index.js';
import { useAppStore, type MapRouteFilter } from '../state/useAppStore.js';

export interface WorldMapScreenProps {
  readonly world: WorldSummaryResponse;
  readonly locale: SupportedLocale;
}

export function WorldMapScreen({ world, locale }: WorldMapScreenProps) {
  const { t } = useTranslation('common');
  const mapProjection = useAppStore((s) => s.mapProjection);
  const setMapProjection = useAppStore((s) => s.setMapProjection);
  const mapRouteFilter = useAppStore((s) => s.mapRouteFilter);
  const setMapRouteFilter = useAppStore((s) => s.setMapRouteFilter);
  const selectedAirportId = useAppStore((s) => s.selectedAirportId);
  const setSelectedAirportId = useAppStore((s) => s.setSelectedAirportId);
  const setActiveScreen = useAppStore((s) => s.setActiveScreen);

  const airportsQuery = useAirportsQuery(world.worldId, world.stateVersion);
  const routesQuery = useRoutesQuery(world.worldId, world.stateVersion, 'public');

  const mapAirports: readonly MapAirportView[] = useMemo(() => {
    return (airportsQuery.data?.airports ?? []).map((ap) => ({
      id: ap.id,
      iataCode: ap.iataCode,
      name: ap.name,
      ...(ap.localizedNames ? { localizedNames: ap.localizedNames } : {}),
      city: ap.city,
      region: ap.region,
      lon: ap.longitudeMicrodeg / 1_000_000,
      lat: ap.latitudeMicrodeg / 1_000_000,
      isHub: ap.id === world.player.homeAirportId || ap.movementsPerHour >= 90,
      movementsPerHour: ap.movementsPerHour,
    }));
  }, [airportsQuery.data?.airports, world.player.homeAirportId]);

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
            selectedAirportId={selectedAirportId}
            onSelectAirport={setSelectedAirportId}
            heightPx={480}
          />
        )}

        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-300">
          <span data-testid="live-map-selected-airport">
            {selectedAirport
              ? t('map.selectedAirport', {
                  iata: selectedAirport.iataCode,
                  name: resolveLocalizedAirportName(selectedAirport, locale),
                })
              : t('map.noAirportSelected')}
          </span>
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
