import {
  asSimMinute,
  asUtcOffsetMinutes,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAirportsQuery, useRoutesQuery } from '../api/index.js';
import { MetricTile, PanelCard, StatusBadge } from '../components/UiPrimitives.js';
import {
  formatAirportLocalTime,
  formatDecimalCentsString,
  formatFixedUtcOffset,
  formatIntegerCount,
} from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import { useAppStore } from '../state/useAppStore.js';

export interface AirportMarketScreenProps {
  readonly world: WorldSummaryResponse;
  readonly locale: SupportedLocale;
}

export function AirportMarketScreen({ world, locale }: AirportMarketScreenProps) {
  const { t } = useTranslation('common');
  const selectedAirportId = useAppStore((s) => s.selectedAirportId);
  const setSelectedAirportId = useAppStore((s) => s.setSelectedAirportId);

  const [search, setSearch] = useState('');
  const [regionFilter, setRegionFilter] = useState('ALL');

  const airportsQuery = useAirportsQuery(world.worldId, world.stateVersion);
  const routesQuery = useRoutesQuery(world.worldId, world.stateVersion, 'public');

  const airports = useMemo(() => airportsQuery.data?.airports ?? [], [airportsQuery.data?.airports]);

  const regions = useMemo(() => {
    const set = new Set<string>();
    for (const ap of airports) set.add(ap.region);
    return [...set].sort();
  }, [airports]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return airports.filter((ap) => {
      if (regionFilter !== 'ALL' && ap.region !== regionFilter) return false;
      if (!q) return true;
      return (
        ap.iataCode.toLowerCase().includes(q) ||
        ap.name.toLowerCase().includes(q) ||
        ap.city.toLowerCase().includes(q) ||
        ap.country.toLowerCase().includes(q)
      );
    });
  }, [airports, regionFilter, search]);

  const activeAirport = useMemo(() => {
    const chosen = selectedAirportId ?? world.player.homeAirportId;
    return airports.find((a) => a.id === chosen) ?? filtered[0] ?? null;
  }, [airports, filtered, selectedAirportId, world.player.homeAirportId]);

  const competingServices = useMemo(() => {
    if (!activeAirport) return [];
    return (routesQuery.data?.services ?? []).filter(
      (s) => s.originId === activeAirport.id || s.destinationId === activeAirport.id,
    );
  }, [activeAirport, routesQuery.data?.services]);

  return (
    <div className="grid gap-4 lg:grid-cols-3" data-testid="airport-market-screen">
      <div className="lg:col-span-2">
        <PanelCard
          title={t('airports.title')}
          actions={
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <label htmlFor="airport-market-search" className="sr-only">
                {t('airports.searchLabel')}
              </label>
              <input
                id="airport-market-search"
                data-testid="airport-market-search"
                type="search"
                value={search}
                placeholder={t('airports.searchPlaceholder')}
                onChange={(e) => {
                  setSearch(e.target.value);
                }}
                className="rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-slate-100"
              />
              <label htmlFor="airport-market-region" className="sr-only">
                {t('airports.regionLabel')}
              </label>
              <select
                id="airport-market-region"
                value={regionFilter}
                onChange={(e) => {
                  setRegionFilter(e.target.value);
                }}
                className="rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100"
              >
                <option value="ALL">{t('airports.regionAll')}</option>
                {regions.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
            </div>
          }
        >
          {airportsQuery.isLoading ? (
            <p className="text-sm text-slate-400">{t('states.loading')}</p>
          ) : filtered.length === 0 ? (
            <p className="text-sm text-slate-400">{t('states.empty')}</p>
          ) : (
            <div className="max-h-[540px] overflow-auto">
              <table className="w-full text-left text-xs">
                <thead className="sticky top-0 bg-slate-900 text-slate-400">
                  <tr className="border-b border-slate-800">
                    <th className="py-2 pr-2">{t('airports.colIata')}</th>
                    <th className="py-2 pr-2">{t('airports.colName')}</th>
                    <th className="py-2 pr-2">{t('airports.colRegion')}</th>
                    <th className="py-2 pr-2">{t('airports.colPop')}</th>
                    <th className="py-2 pr-2">{t('airports.colRunways')}</th>
                    <th className="py-2 pr-2">{t('airports.colSlots')}</th>
                    <th className="py-2">{t('airports.colOffset')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60">
                  {filtered.map((ap) => {
                    const isSelected = activeAirport?.id === ap.id;
                    return (
                      <tr
                        key={ap.id}
                        onClick={() => {
                          setSelectedAirportId(ap.id);
                        }}
                        className={`cursor-pointer transition hover:bg-slate-800/70 ${
                          isSelected ? 'bg-sky-950/60' : ''
                        }`}
                      >
                        <td className="py-2 pr-2 font-mono font-semibold text-sky-300">{ap.iataCode}</td>
                        <td className="py-2 pr-2 text-slate-100">
                          {ap.name}
                          <div className="text-[11px] text-slate-400">{ap.city}</div>
                        </td>
                        <td className="py-2 pr-2 text-slate-300">{ap.region}</td>
                        <td className="py-2 pr-2 text-slate-200">
                          {formatIntegerCount(ap.populationCatchment, locale)}
                        </td>
                        <td className="py-2 pr-2 text-slate-200">
                          {ap.runwayCount} / {formatIntegerCount(ap.longestRunwayMeters, locale)} m
                        </td>
                        <td className="py-2 pr-2 text-slate-200">
                          {ap.movementsPerHour} / {ap.movementsPer15Minutes}
                        </td>
                        <td className="py-2 font-mono text-slate-300">
                          UTC{formatFixedUtcOffset(asUtcOffsetMinutes(ap.utcOffsetMinutes))}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </PanelCard>
      </div>

      <div className="space-y-4">
        <PanelCard title={t('airports.detailTitle')}>
          {!activeAirport ? (
            <p className="text-sm text-slate-400">{t('states.empty')}</p>
          ) : (
            <div className="space-y-3" data-testid="airport-detail-panel">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-lg font-bold text-sky-300">{activeAirport.iataCode}</span>
                  <span className="text-base font-semibold text-slate-100">{activeAirport.name}</span>
                </div>
                <p className="mt-1 text-xs text-slate-400">
                  {activeAirport.city}, {activeAirport.country} ({activeAirport.region})
                </p>
                <div className="mt-2">
                  <StatusBadge
                    tone="info"
                    label={`${t('time.utcOffsetLabel', {
                      offset: formatFixedUtcOffset(asUtcOffsetMinutes(activeAirport.utcOffsetMinutes)),
                    })} · ${t('time.fixedStandardTimeBadge')}`}
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <MetricTile
                  label={t('airports.population')}
                  value={formatIntegerCount(activeAirport.populationCatchment, locale)}
                />
                <MetricTile
                  label={t('airports.slotCapacity')}
                  value={`${String(activeAirport.movementsPerHour)} / ${String(activeAirport.movementsPer15Minutes)}`}
                />
                <MetricTile
                  label={t('airports.incomeIndex')}
                  value={(activeAirport.incomeIndexBps / 100).toFixed(0)}
                />
                <MetricTile
                  label={t('airports.tourismIndex')}
                  value={(activeAirport.tourismIndexBps / 100).toFixed(0)}
                />
                <MetricTile
                  label={t('airports.runways')}
                  value={`${String(activeAirport.runwayCount)} (${formatIntegerCount(activeAirport.longestRunwayMeters, locale)} m)`}
                />
                <MetricTile
                  label={t('airports.fees')}
                  value={`${formatDecimalCentsString(activeAirport.departureFeeCents, locale)} / ${formatDecimalCentsString(activeAirport.arrivalFeeCents, locale)}`}
                />
              </div>

              <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-2.5 text-xs text-slate-200">
                <div className="text-slate-400">{t('airports.localClock')}</div>
                <div className="mt-0.5 font-mono">
                  {
                    formatAirportLocalTime(
                      asSimMinute(world.simMinute),
                      asUtcOffsetMinutes(activeAirport.utcOffsetMinutes),
                      locale,
                    ).formatted
                  }
                </div>
              </div>

              <div>
                <h3 className="mb-2 text-xs font-semibold text-slate-300">
                  {t('airports.competingServicesTitle')}
                </h3>
                {competingServices.length === 0 ? (
                  <p className="text-xs text-slate-400">{t('airports.noCompetingServices')}</p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-slate-800 text-slate-400">
                        <tr>
                          <th className="py-1.5 pr-2">{t('airports.colService')}</th>
                          <th className="py-1.5 pr-2">{t('airports.colRoute')}</th>
                          <th className="py-1.5 pr-2">{t('airports.colFare')}</th>
                          <th className="py-1.5">{t('airports.colStatus')}</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/60">
                        {competingServices.map((svc) => (
                          <tr key={svc.id}>
                            <td className="py-1.5 pr-2 font-mono text-slate-200">{svc.id}</td>
                            <td className="py-1.5 pr-2 text-slate-300">
                              {svc.originId} → {svc.destinationId}
                            </td>
                            <td className="py-1.5 pr-2 text-slate-200">
                              {formatDecimalCentsString(svc.fareCents, locale)}
                            </td>
                            <td className="py-1.5">
                              <StatusBadge
                                tone={svc.lifecycle === 'active' ? 'success' : 'warning'}
                                label={t(`lifecycle.${svc.lifecycle}`)}
                              />
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          )}
        </PanelCard>
      </div>
    </div>
  );
}
