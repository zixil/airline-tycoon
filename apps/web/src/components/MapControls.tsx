import type {
  AircraftTypeFixture,
  AircraftTypeId,
  AirlineId,
  AirportId,
  PublicRivalSummary,
} from '@airline-tycoon/shared';
import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { shouldIgnoreShortcutEvent } from '../hooks/useKeyboardShortcuts.js';
import type { SupportedLocale } from '../i18n/index.js';
import {
  resolveLocalizedAirportName,
  resolveRivalHighlightHex,
  type FeasibilityPayloadMode,
  type MapAirportView,
  type MapLabelMode,
  type MapProjectionMode,
  type MapRouteLayerPreferences,
  type PartitionedRoutePair,
} from '../map/index.js';
import { getAirportByIdMap, resolveLocalizedCountryName, searchAirports } from './airportSearch.js';

export interface MapControlsFeasibilityProps {
  readonly enabled: boolean;
  readonly referenceBaseId: AirportId | null;
  readonly aircraftTypeId: AircraftTypeId | null;
  readonly payloadMode: FeasibilityPayloadMode;
  readonly baseOptions: readonly MapAirportView[];
  readonly aircraftTypes: readonly AircraftTypeFixture[];
  readonly onToggle: (enabled: boolean) => void;
  readonly onChangeReferenceBase: (airportId: AirportId) => void;
  readonly onChangeAircraftType: (aircraftTypeId: AircraftTypeId) => void;
  readonly onChangePayloadMode: (mode: FeasibilityPayloadMode) => void;
}

export interface MapControlsProps {
  readonly airports: readonly MapAirportView[];
  readonly baseAirportIds: ReadonlySet<string>;
  readonly locale: SupportedLocale;
  readonly projection: MapProjectionMode;
  readonly labelMode: MapLabelMode;
  readonly layerPrefs: MapRouteLayerPreferences;
  readonly rivals: readonly PublicRivalSummary[];
  readonly eligibleRoutePairs: readonly PartitionedRoutePair[];
  readonly feasibility?: MapControlsFeasibilityProps;
  readonly replayOpen?: boolean;
  readonly replayHasCompletedWeek?: boolean;
  readonly onToggleReplay?: () => void;
  readonly onSetProjection: (projection: MapProjectionMode) => void;
  readonly onSetLabelMode: (mode: MapLabelMode) => void;
  readonly onSetLayerPrefs: (patch: Partial<MapRouteLayerPreferences>) => void;
  readonly onToggleHighlightedRival: (airlineId: AirlineId) => void;
  readonly onResetLayerPrefs: () => void;
  readonly onZoomIn: () => void;
  readonly onZoomOut: () => void;
  readonly onFocusAirport: (airport: MapAirportView) => void;
  readonly onOpenRoutePair?: (airportAId: AirportId, airportBId: AirportId) => void;
  /** When true (during Map-Pick mode), hides search/route-layer controls so MapPickBar owns search. */
  readonly pickMode?: boolean;
}

const MAX_SEARCH_RESULTS = 12;
const EMPTY_SEARCH_MATCHES: readonly MapAirportView[] = Object.freeze([]);
const EMPTY_PAIR_MATCHES: readonly PartitionedRoutePair[] = Object.freeze([]);

export function MapControls({
  airports,
  baseAirportIds,
  locale,
  projection,
  labelMode,
  layerPrefs,
  rivals,
  eligibleRoutePairs,
  feasibility,
  replayOpen = false,
  replayHasCompletedWeek = false,
  onToggleReplay,
  onSetProjection,
  onSetLabelMode,
  onSetLayerPrefs,
  onToggleHighlightedRival,
  onResetLayerPrefs,
  onZoomIn,
  onZoomOut,
  onFocusAirport,
  onOpenRoutePair,
  pickMode = false,
}: MapControlsProps) {
  const { t } = useTranslation('common');
  const [searchOpen, setSearchOpen] = useState(false);
  const [layersOpen, setLayersOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchTab, setSearchTab] = useState<'airports' | 'routes'>('airports');
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const airportById = useMemo(() => getAirportByIdMap(airports), [airports]);
  const rivalOrder = useMemo(() => rivals.map((r) => r.id), [rivals]);

  const searchMatches = useMemo(() => {
    if (pickMode || !searchOpen || searchTab !== 'airports') {
      return EMPTY_SEARCH_MATCHES;
    }
    return searchAirports(airports, {
      query: searchQuery,
      locale,
      limit: MAX_SEARCH_RESULTS,
      priorityAirportIds: baseAirportIds,
    }).items;
  }, [airports, baseAirportIds, locale, pickMode, searchOpen, searchQuery, searchTab]);

  const routePairMatches = useMemo(() => {
    if (pickMode || !searchOpen || searchTab !== 'routes') {
      return EMPTY_PAIR_MATCHES;
    }
    const q = searchQuery.trim().toLowerCase();
    const out: PartitionedRoutePair[] = [];
    for (const pair of eligibleRoutePairs) {
      if (!pair.pickable) continue;
      if (q.length > 0) {
        const apA = airportById.get(pair.airportAId);
        const apB = airportById.get(pair.airportBId);
        const hay = `${apA?.iataCode ?? ''} ${apB?.iataCode ?? ''} ${apA?.city ?? ''} ${apB?.city ?? ''} ${apA?.name ?? ''} ${apB?.name ?? ''}`.toLowerCase();
        const tokens = q.split(/[\s\-↔→]+/).filter((tok) => tok.length > 0);
        if (!tokens.every((tok) => hay.includes(tok))) continue;
      }
      out.push(pair);
      if (out.length >= MAX_SEARCH_RESULTS) break;
    }
    return out;
  }, [airportById, eligibleRoutePairs, pickMode, searchOpen, searchQuery, searchTab]);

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

  const handlePickRoutePair = (pair: PartitionedRoutePair) => {
    onOpenRoutePair?.(pair.airportAId, pair.airportBId);
    setSearchOpen(false);
  };

  return (
    <div
      data-testid="map-floating-controls"
      className="pointer-events-none absolute right-3 top-3 z-20 flex items-start gap-2"
    >
      {/* Floating Search Popover (Airports + Eligible Geographic Route Pairs keyboard access) */}
      {!pickMode && searchOpen && (
        <div
          role="region"
          aria-label={t('map.searchTitle')}
          data-testid="map-search-popover"
          className="pointer-events-auto w-76 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 p-2.5 shadow-2xl"
        >
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="map-airport-search-input" className="block text-[11px] font-medium text-[var(--text-secondary)]">
              {searchTab === 'airports' ? t('map.searchTitle') : t('map.searchRoutesTitle')}
            </label>
            {onOpenRoutePair && (
              <div
                role="tablist"
                aria-label={t('map.searchTitle')}
                className="flex overflow-hidden rounded border border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[10px]"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={searchTab === 'airports'}
                  data-testid="map-search-tab-airports"
                  onClick={() => {
                    setSearchTab('airports');
                  }}
                  className={`px-2 py-0.5 font-medium ${
                    searchTab === 'airports'
                      ? 'at-accent-btn font-semibold'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {t('toolbar.airports')}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={searchTab === 'routes'}
                  data-testid="map-search-tab-routes"
                  onClick={() => {
                    setSearchTab('routes');
                  }}
                  className={`border-l border-[var(--border-subtle)] px-2 py-0.5 font-medium ${
                    searchTab === 'routes'
                      ? 'at-accent-btn font-semibold'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {t('toolbar.routes')} ({eligibleRoutePairs.length})
                </button>
              </div>
            )}
          </div>
          <input
            ref={searchInputRef}
            id="map-airport-search-input"
            data-testid="map-search-input"
            type="text"
            value={searchQuery}
            placeholder={
              searchTab === 'airports' ? t('map.searchPlaceholder') : t('map.searchRoutesPlaceholder')
            }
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
                !shouldIgnoreShortcutEvent(e.nativeEvent, { allowInInputs: true })
              ) {
                if (searchTab === 'airports' && searchMatches[0]) {
                  e.preventDefault();
                  handlePickAirport(searchMatches[0]);
                } else if (searchTab === 'routes' && routePairMatches[0]) {
                  e.preventDefault();
                  handlePickRoutePair(routePairMatches[0]);
                }
              }
            }}
            className="mt-1.5 w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
          />

          <ul
            data-testid="map-search-results"
            className="mt-2 max-h-60 space-y-1 overflow-y-auto"
          >
            {searchTab === 'airports' ? (
              searchMatches.length === 0 ? (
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
                          {ap.country && (
                            <span className="ml-1 text-[10px] text-[var(--text-secondary)]">
                              {resolveLocalizedCountryName(ap.country, locale)}
                            </span>
                          )}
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
              )
            ) : routePairMatches.length === 0 ? (
              <li className="px-2 py-2 text-xs text-[var(--text-secondary)]">
                {t('map.searchRoutesEmpty')}
              </li>
            ) : (
              routePairMatches.map((pair) => {
                const apA = airportById.get(pair.airportAId);
                const apB = airportById.get(pair.airportBId);
                const iataA = apA?.iataCode ?? pair.airportAId;
                const iataB = apB?.iataCode ?? pair.airportBId;
                const relKey =
                  pair.baseRelationship === 'own_committed'
                    ? 'map.relOwn'
                    : pair.baseRelationship === 'own_queued'
                      ? 'map.relQueuedOwn'
                      : pair.baseRelationship === 'own_unassigned'
                        ? 'map.relUnassignedOwn'
                        : pair.baseRelationship === 'own_queued_unassigned'
                          ? 'map.relQueuedUnassignedOwn'
                          : pair.baseRelationship === 'partner'
                            ? 'map.relPartner'
                            : 'map.relHighlightedRival';
                return (
                  <li key={pair.pairKey}>
                    <button
                      type="button"
                      data-testid={`map-search-route-${iataA}-${iataB}`}
                      onClick={() => {
                        handlePickRoutePair(pair);
                      }}
                      className="flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-[var(--bg-surface-hover)]"
                    >
                      <span className="min-w-0 truncate">
                        <span className="font-mono font-semibold text-[var(--accent)]">
                          {iataA} ↔ {iataB}
                        </span>{' '}
                        <span className="text-[11px] text-[var(--text-secondary)]">
                          {apA?.city ?? ''} ↔ {apB?.city ?? ''}
                        </span>
                      </span>
                      <span className="shrink-0 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                        {t(relKey)}
                      </span>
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
          className="pointer-events-auto max-h-[calc(100vh-11rem)] w-72 space-y-3 overflow-y-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 p-3 shadow-2xl"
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

          {!pickMode && (
            <div className="space-y-2.5 border-t border-[var(--border-subtle)] pt-2.5">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                  {t('map.networkLayersLabel')}
                </span>
                <button
                  type="button"
                  data-testid="map-layers-reset-btn"
                  onClick={onResetLayerPrefs}
                  className="text-[10px] font-medium text-[var(--accent)] hover:underline"
                >
                  {t('appearance.resetAction')}
                </button>
              </div>

              <div className="space-y-1.5 text-xs">
                <label className="flex cursor-pointer items-center justify-between gap-2 rounded px-1.5 py-1 hover:bg-[var(--bg-surface-hover)]">
                  <span className="flex items-center gap-2 text-[var(--text-primary)]">
                    <span
                      aria-hidden="true"
                      className="inline-block h-2 w-4 rounded-sm bg-[var(--accent)]"
                    />
                    {t('map.layerOwnToggle')}
                  </span>
                  <input
                    type="checkbox"
                    data-testid="map-layer-toggle-own"
                    checked={layerPrefs.showOwn}
                    onChange={(e) => {
                      onSetLayerPrefs({ showOwn: e.target.checked });
                    }}
                    className="h-3.5 w-3.5 accent-[var(--accent)]"
                  />
                </label>

                <label className="flex cursor-pointer items-center justify-between gap-2 rounded px-1.5 py-1 hover:bg-[var(--bg-surface-hover)]">
                  <span className="flex items-center gap-2 text-[var(--text-primary)]">
                    <span
                      aria-hidden="true"
                      className="inline-block h-1.5 w-4 rounded-sm bg-[#7A828E]/70"
                    />
                    {t('map.layerOwnUnassignedToggle')}
                  </span>
                  <input
                    type="checkbox"
                    data-testid="map-layer-toggle-own-unassigned"
                    checked={layerPrefs.showOwnUnassigned ?? true}
                    disabled={!layerPrefs.showOwn}
                    onChange={(e) => {
                      onSetLayerPrefs({ showOwnUnassigned: e.target.checked });
                    }}
                    className="h-3.5 w-3.5 accent-[var(--accent)] disabled:opacity-45"
                  />
                </label>

                <label className="flex cursor-pointer items-center justify-between gap-2 rounded px-1.5 py-1 hover:bg-[var(--bg-surface-hover)]">
                  <span className="flex items-center gap-2 text-[var(--text-primary)]">
                    <span
                      aria-hidden="true"
                      className="inline-block h-2 w-4 rounded-sm bg-[#60B6A0]"
                    />
                    {t('map.layerPartnerToggle')}
                  </span>
                  <input
                    type="checkbox"
                    data-testid="map-layer-toggle-partner"
                    checked={layerPrefs.showPartner}
                    onChange={(e) => {
                      onSetLayerPrefs({ showPartner: e.target.checked });
                    }}
                    className="h-3.5 w-3.5 accent-[var(--accent)]"
                  />
                </label>

                <label className="flex cursor-pointer items-center justify-between gap-2 rounded px-1.5 py-1 hover:bg-[var(--bg-surface-hover)]">
                  <span className="flex items-center gap-2 text-[var(--text-primary)]">
                    <span
                      aria-hidden="true"
                      className="inline-block h-2 w-4 rounded-sm bg-[#A8AEB8]/60"
                    />
                    {t('map.layerRivalToggle')}
                  </span>
                  <input
                    type="checkbox"
                    data-testid="map-layer-toggle-rival"
                    checked={layerPrefs.showRival}
                    onChange={(e) => {
                      onSetLayerPrefs({ showRival: e.target.checked });
                    }}
                    className="h-3.5 w-3.5 accent-[var(--accent)]"
                  />
                </label>
              </div>

              {layerPrefs.showRival && (
                <>
                  <div>
                    <div className="flex items-center justify-between text-[11px] text-[var(--text-secondary)]">
                      <label htmlFor="map-rival-opacity-slider">
                        {t('map.rivalOpacityLabel')}
                      </label>
                      <span className="font-mono tabular-nums">
                        {Math.round(layerPrefs.rivalOpacity * 100)}%
                      </span>
                    </div>
                    <input
                      id="map-rival-opacity-slider"
                      data-testid="map-rival-opacity-slider"
                      type="range"
                      min={15}
                      max={50}
                      step={1}
                      value={Math.round(layerPrefs.rivalOpacity * 100)}
                      onChange={(e) => {
                        onSetLayerPrefs({ rivalOpacity: Number(e.target.value) / 100 });
                      }}
                      className="mt-1 w-full accent-[var(--accent)]"
                    />
                  </div>

                  {rivals.length > 0 && (
                    <div>
                      <span className="block text-[11px] font-medium text-[var(--text-secondary)]">
                        {t('map.highlightRivalsLabel')}
                      </span>
                      <div className="mt-1.5 flex max-h-32 flex-col gap-1 overflow-y-auto">
                        {rivals.map((rival) => {
                          const highlighted = layerPrefs.highlightedRivalIds.includes(rival.id);
                          const hex = resolveRivalHighlightHex(
                            rival.id,
                            rivalOrder,
                            rival.brandColorHex ?? null,
                          );
                          return (
                            <label
                              key={rival.id}
                              className="flex cursor-pointer items-center justify-between gap-2 rounded px-1.5 py-1 text-xs hover:bg-[var(--bg-surface-hover)]"
                            >
                              <span className="flex min-w-0 items-center gap-1.5">
                                <span
                                  aria-hidden="true"
                                  className="inline-block h-2.5 w-2.5 shrink-0 rounded-full"
                                  style={{ backgroundColor: hex }}
                                />
                                <span className="truncate text-[var(--text-primary)]">
                                  {rival.name}
                                </span>
                              </span>
                              <input
                                type="checkbox"
                                data-testid={`map-highlight-rival-${rival.id}`}
                                checked={highlighted}
                                onChange={() => {
                                  onToggleHighlightedRival(rival.id);
                                }}
                                className="h-3.5 w-3.5 accent-[var(--accent)]"
                              />
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {!pickMode && feasibility && feasibility.aircraftTypes.length > 0 && (
            <div
              data-testid="map-feasibility-controls"
              className="space-y-2 border-t border-[var(--border-subtle)] pt-2.5"
            >
              <label className="flex cursor-pointer items-center justify-between gap-2 text-xs font-medium text-[var(--text-primary)]">
                <span>{t('map.feasibilityToggleLabel')}</span>
                <input
                  type="checkbox"
                  data-testid="map-feasibility-toggle"
                  checked={feasibility.enabled}
                  onChange={(e) => {
                    feasibility.onToggle(e.target.checked);
                  }}
                  className="h-3.5 w-3.5 accent-[var(--accent)]"
                />
              </label>

              {feasibility.enabled && (
                <div className="space-y-2 text-xs">
                  <div>
                    <label
                      htmlFor="map-feasibility-base-select"
                      className="block text-[10px] font-medium text-[var(--text-secondary)]"
                    >
                      {t('map.feasibilityBaseLabel')}
                    </label>
                    <select
                      id="map-feasibility-base-select"
                      data-testid="map-feasibility-base-select"
                      value={feasibility.referenceBaseId ?? ''}
                      onChange={(e) => {
                        if (e.target.value) {
                          feasibility.onChangeReferenceBase(e.target.value as AirportId);
                        }
                      }}
                      className="mt-1 w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1 text-xs text-[var(--text-primary)]"
                    >
                      {feasibility.baseOptions.map((ap) => (
                        <option key={ap.id} value={ap.id}>
                          {ap.iataCode} — {resolveLocalizedAirportName(ap, locale)}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label
                      htmlFor="map-feasibility-model-select"
                      className="block text-[10px] font-medium text-[var(--text-secondary)]"
                    >
                      {t('map.feasibilityModelLabel')}
                    </label>
                    <select
                      id="map-feasibility-model-select"
                      data-testid="map-feasibility-model-select"
                      value={feasibility.aircraftTypeId ?? ''}
                      onChange={(e) => {
                        if (e.target.value) {
                          feasibility.onChangeAircraftType(e.target.value as AircraftTypeId);
                        }
                      }}
                      className="mt-1 w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1 text-xs text-[var(--text-primary)]"
                    >
                      {feasibility.aircraftTypes.map((ac) => (
                        <option key={ac.id} value={ac.id}>
                          {ac.name} ({ac.modelCode})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <span className="block text-[10px] font-medium text-[var(--text-secondary)]">
                      {t('map.feasibilityPayloadModeLabel')}
                    </span>
                    <div className="mt-1 grid grid-cols-2 overflow-hidden rounded border border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[10px]">
                      <button
                        type="button"
                        data-testid="map-feasibility-mode-full"
                        aria-pressed={feasibility.payloadMode === 'full_cabin'}
                        onClick={() => {
                          feasibility.onChangePayloadMode('full_cabin');
                        }}
                        className={`px-1.5 py-1 font-medium ${
                          feasibility.payloadMode === 'full_cabin'
                            ? 'at-accent-btn font-semibold'
                            : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {t('map.feasibilityModeFullCabin')}
                      </button>
                      <button
                        type="button"
                        data-testid="map-feasibility-mode-capped"
                        aria-pressed={feasibility.payloadMode === 'allow_payload_cap'}
                        onClick={() => {
                          feasibility.onChangePayloadMode('allow_payload_cap');
                        }}
                        className={`border-l border-[var(--border-subtle)] px-1.5 py-1 font-medium ${
                          feasibility.payloadMode === 'allow_payload_cap'
                            ? 'at-accent-btn font-semibold'
                            : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {t('map.feasibilityModePayloadCapped')}
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Right-Edge Vertical Control Rail */}
      <div className="pointer-events-auto flex flex-col gap-1.5">
        {!pickMode && (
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
        )}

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

        {!pickMode && onToggleReplay && (
          <button
            type="button"
            data-testid="map-replay-toggle-btn"
            aria-pressed={replayOpen}
            title={
              replayHasCompletedWeek ? t('map.replayButtonTooltip') : t('map.replayNoCompletedWeek')
            }
            onClick={onToggleReplay}
            className={`inline-flex items-center justify-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium shadow-lg transition focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-focus)] ${
              replayOpen
                ? 'at-accent-btn border-transparent font-semibold'
                : 'border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]'
            }`}
          >
            <svg aria-hidden="true" viewBox="0 0 24 24" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.9">
              <polygon points="6,4 20,12 6,20" strokeLinejoin="round" />
            </svg>
            <span>{t('map.replayButtonLabel')}</span>
          </button>
        )}
      </div>
    </div>
  );
}
