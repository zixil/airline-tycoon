import { type AircraftTypeFixture } from '@airline-tycoon/shared';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  formatDecimalCentsString,
  formatDistanceKm,
  formatIntegerCount,
} from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import {
  AIRCRAFT_MARKET_CATEGORIES,
  filterAircraftCatalog,
  hasExtendedAircraftCatalogMetadata,
  type AircraftMarketCategoryFilter,
  type AircraftMarketEraFilter,
} from '../screens/aircraftPhysicsUi.js';
import { StatusBadge } from './UiPrimitives.js';

export interface AircraftMarketPickerProps {
  readonly aircraftTypes: readonly AircraftTypeFixture[];
  readonly locale: SupportedLocale;
  readonly actionMode: 'buy' | 'select';
  readonly selectedTypeId?: string | null;
  readonly actionPending?: boolean;
  readonly onAction: (aircraftType: AircraftTypeFixture) => void;
  readonly maxHeightClassName?: string;
}

export function AircraftMarketPicker({
  aircraftTypes,
  locale,
  actionMode,
  selectedTypeId,
  actionPending = false,
  onAction,
  maxHeightClassName = 'max-h-[540px]',
}: AircraftMarketPickerProps) {
  const { t } = useTranslation('common');
  const [category, setCategory] = useState<AircraftMarketCategoryFilter>('all');
  const [era, setEra] = useState<AircraftMarketEraFilter>('all_eras');
  const [search, setSearch] = useState('');

  const hasExtended = useMemo(
    () => hasExtendedAircraftCatalogMetadata(aircraftTypes),
    [aircraftTypes],
  );

  const categoryCounts = useMemo(() => {
    const counts = new Map<AircraftMarketCategoryFilter, number>();
    for (const cat of AIRCRAFT_MARKET_CATEGORIES) {
      counts.set(cat, 0);
    }
    const baseFiltered = filterAircraftCatalog(aircraftTypes, {
      category: 'all',
      era,
      search,
    });
    counts.set('all', baseFiltered.length);
    for (const ac of baseFiltered) {
      if (ac.category !== undefined) {
        counts.set(ac.category, (counts.get(ac.category) ?? 0) + 1);
      }
    }
    return counts;
  }, [aircraftTypes, era, search]);

  const inProductionCount = useMemo(
    () => aircraftTypes.filter((ac) => ac.inProduction === true).length,
    [aircraftTypes],
  );

  const filteredAircraft = useMemo(
    () =>
      hasExtended
        ? filterAircraftCatalog(aircraftTypes, { category, era, search })
        : search.trim().length > 0
          ? filterAircraftCatalog(aircraftTypes, { category: 'all', era: 'all_eras', search })
          : aircraftTypes,
    [aircraftTypes, category, era, hasExtended, search],
  );

  return (
    <div className="space-y-3" data-testid="aircraft-market-picker">
      {(hasExtended || aircraftTypes.length > 10) && (
        <div className="space-y-2.5 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-[220px] flex-1 items-center gap-2">
              <label htmlFor="aircraft-market-search" className="sr-only">
                {t('fleet.marketSearchLabel')}
              </label>
              <input
                id="aircraft-market-search"
                data-testid="aircraft-market-search"
                type="search"
                value={search}
                placeholder={t('fleet.marketSearchPlaceholder')}
                onChange={(e) => {
                  setSearch(e.target.value);
                }}
                className="w-full max-w-sm rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-secondary)]"
              />
              <span
                className="text-xs text-[var(--text-secondary)] whitespace-nowrap"
                data-testid="aircraft-market-count"
              >
                {t('fleet.marketMatchCount', {
                  shown: filteredAircraft.length,
                  total: aircraftTypes.length,
                })}
              </span>
            </div>

            {hasExtended && (
              <div
                role="group"
                aria-label={t('fleet.eraToggleLabel')}
                data-testid="aircraft-era-toggle"
                className="inline-flex overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs"
              >
                <button
                  type="button"
                  data-testid="aircraft-era-all"
                  aria-pressed={era === 'all_eras'}
                  onClick={() => {
                    setEra('all_eras');
                  }}
                  className={`px-2.5 py-1 font-medium transition ${
                    era === 'all_eras'
                      ? 'at-accent-btn font-semibold'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {t('fleet.eraAll', { count: aircraftTypes.length })}
                </button>
                <button
                  type="button"
                  data-testid="aircraft-era-in-production"
                  aria-pressed={era === 'in_production'}
                  onClick={() => {
                    setEra('in_production');
                  }}
                  className={`border-l border-[var(--border-subtle)] px-2.5 py-1 font-medium transition ${
                    era === 'in_production'
                      ? 'at-accent-btn font-semibold'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {t('fleet.eraInProduction', { count: inProductionCount })}
                </button>
              </div>
            )}
          </div>

          {hasExtended && (
            <div
              role="group"
              aria-label={t('fleet.categoryFilterLabel')}
              data-testid="aircraft-category-pills"
              className="flex flex-wrap gap-1.5"
            >
              {AIRCRAFT_MARKET_CATEGORIES.map((cat) => {
                const active = category === cat;
                const count = categoryCounts.get(cat) ?? 0;
                return (
                  <button
                    key={cat}
                    type="button"
                    data-testid={`aircraft-category-${cat}`}
                    aria-pressed={active}
                    onClick={() => {
                      setCategory(cat);
                    }}
                    className={`rounded-[4px] border px-2.5 py-1 text-xs font-medium transition ${
                      active
                        ? 'at-accent-btn border-transparent font-semibold'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {t(`fleet.categories.${cat}`)}{' '}
                    <span className={active ? 'opacity-80' : 'text-[var(--text-secondary)]'}>({count})</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {filteredAircraft.length === 0 ? (
        <p className="py-4 text-center text-xs text-slate-400" data-testid="aircraft-market-empty">
          {t('fleet.marketEmpty')}
        </p>
      ) : (
        <div className={`overflow-auto ${hasExtended ? maxHeightClassName : ''}`}>
          <table className="w-full min-w-[780px] text-left text-xs">
            <thead className="sticky top-0 z-10 border-b border-slate-800 bg-slate-900 text-slate-400">
              <tr>
                <th className="py-2 pr-3">{t('fleet.colModel')}</th>
                {hasExtended && <th className="py-2 pr-3">{t('fleet.colEraPropulsion')}</th>}
                <th className="py-2 pr-3">{t('fleet.colSeats')}</th>
                <th className="py-2 pr-3">{t('fleet.colRange')}</th>
                <th className="py-2 pr-3">{t('fleet.colCruise')}</th>
                <th className="py-2 pr-3">
                  {hasExtended ? t('fleet.colRunwaysSl') : t('fleet.colMinRunway')}
                </th>
                <th className="py-2 pr-3">{t('fleet.colTurnaround')}</th>
                <th className="py-2 pr-3">{t('fleet.colHourlyCost')}</th>
                <th className="py-2 pr-3">{t('fleet.colPrice')}</th>
                <th className="py-2">{t('fleet.colAction')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {filteredAircraft.map((acType) => {
                const hourlyTotal =
                  acType.crewCentsPerBlockHour + acType.maintenanceCentsPerBlockHour;
                const isSelected = selectedTypeId === acType.id;
                return (
                  <tr
                    key={acType.id}
                    data-testid={`aircraft-catalog-row-${acType.id}`}
                    className={isSelected ? 'bg-[var(--accent-soft)]' : undefined}
                  >
                    <td className="py-2 pr-3">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold text-[var(--text-primary)]">{acType.name}</span>
                        {acType.icaoTypeCode && (
                          <span className="rounded-[3px] bg-[var(--bg-surface-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--accent)]">
                            {acType.icaoTypeCode}
                          </span>
                        )}
                        {acType.highPlateauCertified && (
                          <StatusBadge
                            tone="info"
                            label={t('fleet.highPlateauCertifiedShort')}
                          />
                        )}
                      </div>
                      <div className="mt-0.5 text-[11px] text-slate-400">
                        {acType.manufacturer}
                        {acType.family ? ` · ${acType.family}` : ''}
                        {' · '}
                        <span className="font-mono">{acType.modelCode}</span>
                      </div>
                    </td>

                    {hasExtended && (
                      <td className="py-2 pr-3 whitespace-nowrap">
                        <div className="flex flex-wrap items-center gap-1">
                          {acType.introYear !== undefined && (
                            <span className="font-mono text-slate-200">{acType.introYear}</span>
                          )}
                          {acType.inProduction !== undefined && (
                            <StatusBadge
                              tone={acType.inProduction ? 'success' : 'neutral'}
                              label={
                                acType.inProduction
                                  ? t('fleet.statusInProduction')
                                  : t('fleet.statusOutOfProduction')
                              }
                            />
                          )}
                        </div>
                        {acType.propulsionType !== undefined && (
                          <div className="mt-0.5 text-[11px] text-slate-400">
                            {acType.engineCount !== undefined
                              ? t('fleet.propulsionWithEngines', {
                                  count: acType.engineCount,
                                  type: t(`fleet.propulsion.${acType.propulsionType}`),
                                })
                              : t(`fleet.propulsion.${acType.propulsionType}`)}
                          </div>
                        )}
                      </td>
                    )}

                    <td className="py-2 pr-3 text-slate-200 whitespace-nowrap">
                      <div className="font-medium">
                        {formatIntegerCount(acType.economySeats, locale)}
                      </div>
                      {acType.maxExitSeats !== undefined && (
                        <div className="text-[11px] text-slate-400">
                          {t('fleet.maxExitSeatsShort', {
                            max: formatIntegerCount(acType.maxExitSeats, locale),
                          })}
                        </div>
                      )}
                    </td>

                    <td className="py-2 pr-3 text-slate-200 whitespace-nowrap">
                      <div>{formatDistanceKm(acType.rangeMeters, locale)}</div>
                      {acType.maxFuelRangeMeters !== undefined && (
                        <div className="text-[11px] text-slate-400">
                          {t('fleet.maxFuelRangeShort', {
                            range: formatDistanceKm(acType.maxFuelRangeMeters, locale),
                          })}
                        </div>
                      )}
                    </td>

                    <td className="py-2 pr-3 text-slate-200 whitespace-nowrap">
                      {t('fleet.cruiseValue', {
                        speed: formatIntegerCount(acType.cruiseKmh, locale),
                      })}
                    </td>

                    <td className="py-2 pr-3 text-slate-200 whitespace-nowrap">
                      {acType.takeoffRunwayMtowSlMeters !== undefined ? (
                        <div>
                          <div>
                            {t('fleet.runwayToShort', {
                              meters: formatIntegerCount(acType.takeoffRunwayMtowSlMeters, locale),
                            })}
                          </div>
                          {acType.landingRunwayMlwSlMeters !== undefined && (
                            <div className="text-[11px] text-slate-400">
                              {t('fleet.runwayLdgShort', {
                                meters: formatIntegerCount(acType.landingRunwayMlwSlMeters, locale),
                              })}
                            </div>
                          )}
                        </div>
                      ) : (
                        <span>
                          {formatIntegerCount(acType.minRunwayLengthMeters, locale)} m
                        </span>
                      )}
                    </td>

                    <td className="py-2 pr-3 text-slate-200 whitespace-nowrap">
                      {acType.turnaroundMinutes}m
                    </td>

                    <td className="py-2 pr-3 text-slate-200 whitespace-nowrap">
                      {formatDecimalCentsString(hourlyTotal, locale)}
                    </td>

                    <td className="py-2 pr-3 font-medium text-slate-100 whitespace-nowrap">
                      {formatDecimalCentsString(acType.purchasePriceCents, locale)}
                    </td>

                    <td className="py-2 whitespace-nowrap">
                      {actionMode === 'buy' ? (
                        <button
                          type="button"
                          data-testid={`buy-aircraft-${acType.id}`}
                          disabled={actionPending}
                          onClick={() => {
                            onAction(acType);
                          }}
                          className="at-accent-btn rounded-[4px] px-3 py-1 text-xs font-semibold transition disabled:opacity-50"
                        >
                          {actionPending ? t('fleet.buying') : t('fleet.buyAction')}
                        </button>
                      ) : (
                        <button
                          type="button"
                          data-testid={`select-aircraft-${acType.id}`}
                          onClick={() => {
                            onAction(acType);
                          }}
                          className={`rounded-[4px] px-3 py-1 text-xs font-semibold transition ${
                            isSelected
                              ? 'border border-[var(--status-positive)]/60 bg-[var(--status-positive)]/15 text-[#A7DFBF]'
                              : 'at-accent-btn'
                          }`}
                        >
                          {isSelected ? t('fleet.selectedAction') : t('fleet.selectAction')}
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
