import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { shouldIgnoreShortcutEvent } from '../hooks/useKeyboardShortcuts.js';
import type { SupportedLocale } from '../i18n/index.js';
import {
  resolveLocalizedAirportName,
  type MapAirportView,
  type MapLabelMode,
  type MapProjectionMode,
} from '../map/index.js';
import type { MapRouteFilter } from '../state/useAppStore.js';

export interface MapControlsProps {
  readonly airports: readonly MapAirportView[];
  readonly baseAirportIds: ReadonlySet<string>;
  readonly locale: SupportedLocale;
  readonly projection: MapProjectionMode;
  readonly labelMode: MapLabelMode;
  readonly routeFilter: MapRouteFilter;
  readonly onSetProjection: (projection: MapProjectionMode) => void;
  readonly onSetLabelMode: (mode: MapLabelMode) => void;
  readonly onSetRouteFilter: (filter: MapRouteFilter) => void;
  readonly onZoomIn: () => void;
  readonly onZoomOut: () => void;
  readonly onFocusAirport: (airport: MapAirportView) => void;
}

const MAX_SEARCH_RESULTS = 12;

export function MapControls({
  airports,
  baseAirportIds,
  locale,
  projection,
  labelMode,
  routeFilter,
  onSetProjection,
  onSetLabelMode,
  onSetRouteFilter,
  onZoomIn,
  onZoomOut,
  onFocusAirport,
}: MapControlsProps) {
  const { t } = useTranslation('common');
  const [searchOpen, setSearchOpen] = useState(false);
  const [layersOpen, setLayersOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const searchMatches = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (q.length === 0) {
      const bases = airports.filter((ap) => baseAirportIds.has(ap.id));
      const topHubs = airports
        .filter((ap) => !baseAirportIds.has(ap.id))
        .slice(0, Math.max(0, MAX_SEARCH_RESULTS - bases.length));
      return [...bases, ...topHubs].slice(0, MAX_SEARCH_RESULTS);
    }

    const scored: { readonly airport: MapAirportView; readonly rank: number }[] = [];
    for (const ap of airports) {
      const iata = ap.iataCode.toLowerCase();
      const icao = (ap.icaoCode ?? '').toLowerCase();
      const name = ap.name.toLowerCase();
      const localName = resolveLocalizedAirportName(ap, locale).toLowerCase();
      const city = ap.city.toLowerCase();

      let rank = -1;
      if (iata === q) rank = 0;
      else if (iata.startsWith(q)) rank = 1;
      else if (icao === q || icao.startsWith(q)) rank = 2;
      else if (city.startsWith(q) || name.startsWith(q) || localName.startsWith(q)) rank = 3;
      else if (
        city.includes(q) ||
        name.includes(q) ||
        localName.includes(q) ||
        iata.includes(q)
      ) {
        rank = 4;
      }

      if (rank >= 0) {
        scored.push({ airport: ap, rank });
      }
    }
    scored.sort(
      (a, b) =>
        a.rank - b.rank ||
        (baseAirportIds.has(b.airport.id) ? 1 : 0) - (baseAirportIds.has(a.airport.id) ? 1 : 0) ||
        (b.airport.movementsPerHour ?? 0) - (a.airport.movementsPerHour ?? 0) ||
        a.airport.iataCode.localeCompare(b.airport.iataCode),
    );
    return scored.slice(0, MAX_SEARCH_RESULTS).map((entry) => entry.airport);
  }, [airports, baseAirportIds, locale, searchQuery]);

  const handleToggleSearch = () => {
    const next = !searchOpen;
    setSearchOpen(next);
    if (next) {
      setLayersOpen(false);
      window.requestAnimationFrame(() => {
        searchInputRef.current?.focus();
      });
    }
  };

  const handleToggleLayers = () => {
    const next = !layersOpen;
    setLayersOpen(next);
    if (next) {
      setSearchOpen(false);
    }
  };

  const handlePickAirport = (airport: MapAirportView) => {
    onFocusAirport(airport);
    setSearchOpen(false);
  };

  return (
    <div
      data-testid="map-floating-controls"
      className="pointer-events-none absolute right-3 top-3 z-20 flex items-start gap-2"
    >
      {/* Floating Search Popover */}
      {searchOpen && (
        <div
          role="region"
          aria-label={t('map.searchTitle')}
          data-testid="map-search-popover"
          className="pointer-events-auto w-72 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 p-2.5 shadow-2xl"
        >
          <label htmlFor="map-airport-search-input" className="block text-[11px] font-medium text-[var(--text-secondary)]">
            {t('map.searchTitle')}
          </label>
          <input
            ref={searchInputRef}
            id="map-airport-search-input"
            data-testid="map-search-input"
            type="text"
            value={searchQuery}
            placeholder={t('map.searchPlaceholder')}
            onChange={(e) => {
              setSearchQuery(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && !shouldIgnoreShortcutEvent(e.nativeEvent, { allowInInputs: true })) {
                e.preventDefault();
                e.stopPropagation();
                setSearchOpen(false);
              } else if (
                e.key === 'Enter' &&
                !shouldIgnoreShortcutEvent(e.nativeEvent, { allowInInputs: true }) &&
                searchMatches[0]
              ) {
                e.preventDefault();
                handlePickAirport(searchMatches[0]);
              }
            }}
            className="mt-1.5 w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
          />

          <ul
            data-testid="map-search-results"
            className="mt-2 max-h-60 space-y-1 overflow-y-auto"
          >
            {searchMatches.length === 0 ? (
              <li className="px-2 py-2 text-xs text-[var(--text-secondary)]">
                {t('map.searchEmpty')}
              </li>
            ) : (
              searchMatches.map((ap) => {
                const isBase = baseAirportIds.has(ap.id);
                return (
                  <li key={ap.id}>
                    <button
                      type="button"
                      data-testid={`map-search-result-${ap.iataCode}`}
                      onClick={() => {
                        handlePickAirport(ap);
                      }}
                      className="flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-[var(--bg-surface-hover)]"
                    >
                      <span className="min-w-0 truncate">
                        <span className="font-mono font-semibold text-[var(--accent)]">
                          {ap.iataCode}
                        </span>{' '}
                        <span className="text-[var(--text-primary)]">
                          {resolveLocalizedAirportName(ap, locale)}
                        </span>
                      </span>
                      {isBase && (
                        <span className="shrink-0 rounded border border-[#65B88A]/45 bg-[#65B88A]/15 px-1.5 py-0.5 text-[10px] font-medium text-[#A7DFBF]">
                          {t('map.playerBaseBadge')}
                        </span>
                      )}
                    </button>
                  </li>
                );
              })
            )}
          </ul>
        </div>
      )}

      {/* Floating Layers Popover */}
      {layersOpen && (
        <div
          role="region"
          aria-label={t('map.layersTitle')}
          data-testid="map-layers-popover"
          className="pointer-events-auto w-72 space-y-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 p-3 shadow-2xl"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-[var(--text-primary)]">
              {t('map.layersTitle')}
            </span>
            <span className="text-[10px] text-[var(--text-secondary)]">
              {t('map.offlineBasemapBadge')}
            </span>
          </div>

          <div>
            <label
              htmlFor="live-map-projection"
              className="block text-[11px] font-medium text-[var(--text-secondary)]"
            >
              {t('map.projectionLabel')}
            </label>
            <select
              id="live-map-projection"
              data-testid="live-map-projection"
              value={projection}
              onChange={(e) => {
                onSetProjection(e.target.value as MapProjectionMode);
              }}
              className="mt-1 w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
            >
              <option value="mercator">{t('map.projectionMercator')}</option>
              <option value="globe">{t('map.projectionGlobe')}</option>
            </select>
          </div>

          <div>
            <span className="block text-[11px] font-medium text-[var(--text-secondary)]">
              {t('map.labelsLabel')}
            </span>
            <div
              role="group"
              aria-label={t('map.labelsLabel')}
              data-testid="live-map-label-mode"
              className="mt-1 grid grid-cols-4 overflow-hidden rounded border border-[var(--border-subtle)] bg-[var(--bg-workspace)]"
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
                const active = labelMode === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    data-testid={`map-label-mode-${opt.value}`}
                    aria-pressed={active}
                    onClick={() => {
                      onSetLabelMode(opt.value);
                    }}
                    className={`px-1.5 py-1 text-[11px] font-medium transition ${
                      idx > 0 ? 'border-l border-[var(--border-subtle)]' : ''
                    } ${
                      active
                        ? 'at-accent-btn font-semibold'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {t(opt.labelKey)}
                  </button>
                );
              })}
            </div>
          </div>

          <div>
            <label
              htmlFor="live-map-filter"
              className="block text-[11px] font-medium text-[var(--text-secondary)]"
            >
              {t('map.filterLabel')}
            </label>
            <select
              id="live-map-filter"
              data-testid="live-map-filter"
              value={routeFilter}
              onChange={(e) => {
                onSetRouteFilter(e.target.value as MapRouteFilter);
              }}
              className="mt-1 w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
            >
              <option value="all">{t('map.filterAll')}</option>
              <option value="own">{t('map.filterOwn')}</option>
              <option value="rivals">{t('map.filterRivals')}</option>
            </select>
          </div>
        </div>
      )}

      {/* Right-Edge Vertical Control Rail */}
      <div className="pointer-events-auto flex flex-col gap-1.5">
        <button
          type="button"
          data-testid="map-search-toggle-btn"
          aria-expanded={searchOpen}
          aria-label={t('map.searchButtonLabel')}
          title={t('map.searchButtonLabel')}
          onClick={handleToggleSearch}
          className={`inline-flex items-center justify-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium shadow-lg transition focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-focus)] ${
            searchOpen
              ? 'at-accent-btn border-transparent font-semibold'
              : 'border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]'
          }`}
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="2">
            <circle cx="11" cy="11" r="7" />
            <path d="M21 21l-4.35-4.35" strokeLinecap="round" />
          </svg>
          <span>{t('map.searchButtonLabel')}</span>
        </button>

        <div
          role="group"
          aria-label={t('map.zoomControlsAria')}
          className="flex flex-col overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 shadow-lg"
        >
          <button
            type="button"
            data-testid="map-zoom-in-btn"
            aria-label={t('map.zoomInAction')}
            title={t('map.zoomInAction')}
            onClick={onZoomIn}
            className="px-2.5 py-1.5 text-sm font-semibold text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-focus)]"
          >
            +
          </button>
          <button
            type="button"
            data-testid="map-zoom-out-btn"
            aria-label={t('map.zoomOutAction')}
            title={t('map.zoomOutAction')}
            onClick={onZoomOut}
            className="border-t border-[var(--border-subtle)] px-2.5 py-1.5 text-sm font-semibold text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-focus)]"
          >
            −
          </button>
        </div>

        <button
          type="button"
          data-testid="map-projection-toggle-btn"
          aria-pressed={projection === 'globe'}
          onClick={() => {
            onSetProjection(projection === 'mercator' ? 'globe' : 'mercator');
          }}
          className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] shadow-lg transition hover:bg-[var(--bg-surface-hover)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-focus)]"
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.8">
            <circle cx="12" cy="12" r="9" />
            <path d="M3.6 9h16.8M3.6 15h16.8M12 3a14 14 0 000 18M12 3a14 14 0 010 18" />
          </svg>
          <span>
            {projection === 'mercator' ? t('map.projectionShortMercator') : t('map.projectionShortGlobe')}
          </span>
        </button>

        <button
          type="button"
          data-testid="map-layers-toggle-btn"
          aria-expanded={layersOpen}
          onClick={handleToggleLayers}
          className={`inline-flex items-center justify-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium shadow-lg transition focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-focus)] ${
            layersOpen
              ? 'at-accent-btn border-transparent font-semibold'
              : 'border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]'
          }`}
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.8">
            <path d="M12 3l9 5-9 5-9-5 9-5zM3 13l9 5 9-5M3 17l9 5 9-5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <span>{t('map.layersButtonLabel')}</span>
        </button>
      </div>
    </div>
  );
}
