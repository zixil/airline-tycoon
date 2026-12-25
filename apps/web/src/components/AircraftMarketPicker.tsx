import {
  evaluateMarginalAircraftCommonalityImpact,
  type AircraftTypeFixture,
  type MarginalCommonalityImpact,
  type PublicAirportView,
} from '@airline-tycoon/shared';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import {
  formatDecimalCentsString,
  formatDistanceKm,
  formatIntegerCount,
  parseDecimalBigInt,
} from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import {
  AIRCRAFT_MARKET_CATEGORIES,
  checkBaseAirportAircraftCompatibility,
  filterAircraftCatalog,
  hasExtendedAircraftCatalogMetadata,
  type AircraftMarketCategoryFilter,
  type AircraftMarketEraFilter,
} from '../screens/aircraftPhysicsUi.js';
import { AviationGlyphSvg, AviationStatusIcon } from './AviationStatusIcon.js';
import { AircraftLineageBadges, MarginalCommonalityBadge } from './CarrierPositioningBadges.js';
import { StatusBadge } from './UiPrimitives.js';

export interface AircraftMarketPickerProps {
  readonly aircraftTypes: readonly AircraftTypeFixture[];
  readonly locale: SupportedLocale;
  readonly actionMode: 'buy' | 'select';
  readonly selectedTypeId?: string | null;
  readonly inspectedTypeId?: string | null;
  readonly actionPending?: boolean;
  /** Available projected cash in cents (decimal string or bigint); gates Buy buttons when price exceeds available cash. */
  readonly availableCashCents?: string | bigint | null;
  /** Optional delivery base airport; when provided in `buy` mode, blocks uncertified High-Plateau / short-runway purchases ahead of cash checks. */
  readonly deliveryBaseAirport?: PublicAirportView | null | undefined;
  /** When `carrierPositioningMode === 'v1'`, displays `(maintenanceFamily, cockpitGroup)` and marginal `(ΔMaint%, ΔCrew%)` badges. */
  readonly showCommonality?: boolean | undefined;
  readonly activeFleetTypes?: readonly AircraftTypeFixture[] | undefined;
  readonly onAction: (aircraftType: AircraftTypeFixture) => void;
  readonly onInspect?: (aircraftType: AircraftTypeFixture) => void;
  readonly maxHeightClassName?: string;
}

const ROW_HEIGHT_PX = 56;
const VIEWPORT_HEIGHT_PX = 540;
const VISIBLE_ROW_COUNT = Math.ceil(VIEWPORT_HEIGHT_PX / ROW_HEIGHT_PX);
const OVERSCAN_ROWS = 8;
const VIRTUALIZE_THRESHOLD = 30;

type PropulsionTypeKey = NonNullable<AircraftTypeFixture['propulsionType']>;

interface AircraftRowStaticLabels {
  readonly highPlateauCertifiedShort: string;
  readonly highPlateauCertifiedDetail: string;
  readonly statusInProduction: string;
  readonly statusOutOfProduction: string;
  readonly buyAction: string;
  readonly buying: string;
  readonly selectAction: string;
  readonly selectedAction: string;
  readonly propulsionNames: Readonly<Record<PropulsionTypeKey, string>>;
  readonly t: TFunction<'common'>;
}

interface AircraftCatalogRowProps {
  readonly acType: AircraftTypeFixture;
  readonly hasExtended: boolean;
  readonly showCommonality: boolean;
  readonly marginalImpact: MarginalCommonalityImpact | null;
  readonly locale: SupportedLocale;
  readonly actionMode: 'buy' | 'select';
  readonly isSelected: boolean;
  readonly isInspected: boolean;
  readonly actionPending: boolean;
  readonly availableCashBigInt: bigint | null;
  readonly deliveryBaseAirport?: PublicAirportView | null | undefined;
  readonly labels: AircraftRowStaticLabels;
  readonly onAction: (aircraftType: AircraftTypeFixture) => void;
  readonly onInspect?: (aircraftType: AircraftTypeFixture) => void;
}

const AircraftCatalogRow = memo(function AircraftCatalogRow({
  acType,
  hasExtended,
  showCommonality,
  marginalImpact,
  locale,
  actionMode,
  isSelected,
  isInspected,
  actionPending,
  availableCashBigInt,
  deliveryBaseAirport,
  labels,
  onAction,
  onInspect,
}: AircraftCatalogRowProps) {
  const { t } = labels;
  const hourlyTotal = acType.crewCentsPerBlockHour + acType.maintenanceCentsPerBlockHour;
  const highlighted = isSelected || isInspected;
  const baseCompat =
    actionMode === 'buy' && deliveryBaseAirport
      ? checkBaseAirportAircraftCompatibility(deliveryBaseAirport, acType)
      : null;
  const baseBlocked = baseCompat !== null && !baseCompat.compatible;
  const priceBigInt = actionMode === 'buy' ? parseDecimalBigInt(acType.purchasePriceCents) : 0n;
  const insufficientCash =
    actionMode === 'buy' && availableCashBigInt !== null && priceBigInt > availableCashBigInt;
  const cashShortfallBigInt = insufficientCash ? priceBigInt - availableCashBigInt : 0n;

  return (
    <tr
      data-testid={`aircraft-catalog-row-${acType.id}`}
      data-inspected={isInspected ? 'true' : undefined}
      onClick={
        onInspect
          ? () => {
              onInspect(acType);
            }
          : undefined
      }
      className={`h-14 transition ${onInspect ? 'cursor-pointer hover:bg-[var(--bg-surface-hover)]' : ''} ${
        highlighted ? 'bg-[var(--accent-soft)]' : ''
      }`}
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
            <AviationStatusIcon
              category="high_plateau"
              variant="certified"
              size={14}
              title={labels.highPlateauCertifiedShort}
              detail={labels.highPlateauCertifiedDetail}
              testId={`aircraft-hp-certified-icon-${acType.id}`}
            />
          )}
        </div>
        <div className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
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
              <span className="font-mono text-[var(--text-primary)]">{acType.introYear}</span>
            )}
            {acType.inProduction !== undefined && (
              <StatusBadge
                tone={acType.inProduction ? 'success' : 'neutral'}
                label={
                  acType.inProduction ? labels.statusInProduction : labels.statusOutOfProduction
                }
              />
            )}
          </div>
          {acType.propulsionType !== undefined && (
            <div className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
              {acType.engineCount !== undefined
                ? t('fleet.propulsionWithEngines', {
                    count: acType.engineCount,
                    type: labels.propulsionNames[acType.propulsionType],
                  })
                : labels.propulsionNames[acType.propulsionType]}
            </div>
          )}
        </td>
      )}

      <td className="py-2 pr-3 text-[var(--text-primary)] whitespace-nowrap tabular-nums">
        <div className="font-medium">{formatIntegerCount(acType.economySeats, locale)}</div>
        {acType.maxExitSeats !== undefined && (
          <div className="text-[11px] text-[var(--text-secondary)]">
            {t('fleet.maxExitSeatsShort', {
              max: formatIntegerCount(acType.maxExitSeats, locale),
            })}
          </div>
        )}
      </td>

      <td className="py-2 pr-3 text-[var(--text-primary)] whitespace-nowrap tabular-nums">
        <div>{formatDistanceKm(acType.rangeMeters, locale)}</div>
        {acType.maxFuelRangeMeters !== undefined && (
          <div className="text-[11px] text-[var(--text-secondary)]">
            {t('fleet.maxFuelRangeShort', {
              range: formatDistanceKm(acType.maxFuelRangeMeters, locale),
            })}
          </div>
        )}
      </td>

      <td className="py-2 pr-3 text-[var(--text-primary)] whitespace-nowrap tabular-nums">
        {t('fleet.cruiseValue', {
          speed: formatIntegerCount(acType.cruiseKmh, locale),
        })}
      </td>

      <td className="py-2 pr-3 text-[var(--text-primary)] whitespace-nowrap tabular-nums">
        {acType.takeoffRunwayMtowSlMeters !== undefined ? (
          <div>
            <div>
              {t('fleet.runwayToShort', {
                meters: formatIntegerCount(acType.takeoffRunwayMtowSlMeters, locale),
              })}
            </div>
            {acType.landingRunwayMlwSlMeters !== undefined && (
              <div className="text-[11px] text-[var(--text-secondary)]">
                {t('fleet.runwayLdgShort', {
                  meters: formatIntegerCount(acType.landingRunwayMlwSlMeters, locale),
                })}
              </div>
            )}
          </div>
        ) : (
          <span>{formatIntegerCount(acType.minRunwayLengthMeters, locale)} m</span>
        )}
      </td>

      <td className="py-2 pr-3 text-[var(--text-primary)] whitespace-nowrap tabular-nums">
        {acType.turnaroundMinutes}m
      </td>

      <td className="py-2 pr-3 text-[var(--text-primary)] whitespace-nowrap tabular-nums">
        {formatDecimalCentsString(hourlyTotal, locale)}
      </td>

      <td className="py-2 pr-3 font-medium text-[var(--text-primary)] whitespace-nowrap tabular-nums">
        {formatDecimalCentsString(acType.purchasePriceCents, locale)}
      </td>

      {showCommonality && (
        <td className="py-1.5 pr-3 whitespace-nowrap">
          <div className="flex flex-col items-start gap-0.5">
            <AircraftLineageBadges
              aircraftType={acType}
              compact
              testId={`aircraft-lineage-badges-${acType.id}`}
            />
            {marginalImpact && (
              <MarginalCommonalityBadge
                impact={marginalImpact}
                compact
                showDilution
                testId={`aircraft-commonality-delta-${acType.id}`}
              />
            )}
          </div>
        </td>
      )}

      <td className="py-2 whitespace-nowrap">
        {actionMode === 'buy' ? (
          baseBlocked || insufficientCash ? (
            <div
              data-testid={`aircraft-buy-blocked-${acType.id}`}
              className="inline-flex items-center gap-1.5"
              onClick={(e) => {
                e.stopPropagation();
              }}
            >
              {baseBlocked && deliveryBaseAirport && (
                <AviationStatusIcon
                  category={
                    baseCompat.reason === 'HIGH_PLATEAU_UNCERTIFIED'
                      ? 'high_plateau'
                      : 'runway_short'
                  }
                  variant="blocked"
                  size={15}
                  title={
                    baseCompat.reason === 'HIGH_PLATEAU_UNCERTIFIED'
                      ? t('envelopeIssues.highPlateauTitle')
                      : t('envelopeIssues.runwayTitle')
                  }
                  detail={
                    baseCompat.reason === 'HIGH_PLATEAU_UNCERTIFIED'
                      ? t('envelopeIssues.highPlateauDetail', {
                          airport: `${deliveryBaseAirport.iataCode} (${deliveryBaseAirport.name})`,
                          elevation: formatIntegerCount(
                            deliveryBaseAirport.elevationMeters,
                            locale,
                          ),
                        })
                      : baseCompat.requiredRunwayMeters !== undefined
                        ? t('envelopeIssues.runwayRequiredDetail', {
                            airport: `${deliveryBaseAirport.iataCode} (${deliveryBaseAirport.name})`,
                            runway: formatIntegerCount(
                              deliveryBaseAirport.longestRunwayMeters,
                              locale,
                            ),
                            requiredRunway: formatIntegerCount(
                              baseCompat.requiredRunwayMeters,
                              locale,
                            ),
                          })
                        : t('envelopeIssues.runwayDetail', {
                            airport: `${deliveryBaseAirport.iataCode} (${deliveryBaseAirport.name})`,
                            runway: formatIntegerCount(
                              deliveryBaseAirport.longestRunwayMeters,
                              locale,
                            ),
                          })
                  }
                  testId={`aircraft-buy-base-icon-${acType.id}`}
                  dataIssueKind={baseCompat.reason}
                  dataIssueSeverity="error"
                />
              )}
              {insufficientCash && (
                <AviationStatusIcon
                  category="insufficient_cash"
                  variant="blocked"
                  size={15}
                  title={t('fleet.insufficientCashShort')}
                  detail={t('fleet.insufficientCashShortfallDetail', {
                    required: formatDecimalCentsString(acType.purchasePriceCents, locale),
                    available: formatDecimalCentsString(availableCashBigInt, locale),
                    shortfall: formatDecimalCentsString(cashShortfallBigInt, locale),
                  })}
                  testId={`aircraft-buy-cash-icon-${acType.id}`}
                  dataIssueKind="INSUFFICIENT_CASH"
                  dataIssueSeverity="error"
                />
              )}
            </div>
          ) : (
            <button
              type="button"
              data-testid={`buy-aircraft-${acType.id}`}
              disabled={actionPending}
              onClick={(e) => {
                e.stopPropagation();
                onAction(acType);
              }}
              className="at-accent-btn inline-flex items-center gap-1.5 rounded-[4px] px-3 py-1 text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-45"
            >
              <AviationGlyphSvg category="cash" size={13} />
              <span>{actionPending ? labels.buying : labels.buyAction}</span>
            </button>
          )
        ) : (
          <button
            type="button"
            data-testid={`select-aircraft-${acType.id}`}
            onClick={(e) => {
              e.stopPropagation();
              onAction(acType);
            }}
            className={`rounded-[4px] px-3 py-1 text-xs font-semibold transition ${
              isSelected
                ? 'border border-[var(--status-positive)]/60 bg-[var(--status-positive)]/15 text-[#A7DFBF]'
                : 'at-accent-btn'
            }`}
          >
            {isSelected ? labels.selectedAction : labels.selectAction}
          </button>
        )}
      </td>
    </tr>
  );
});

export const AircraftMarketPicker = memo(function AircraftMarketPicker({
  aircraftTypes,
  locale,
  actionMode,
  selectedTypeId,
  inspectedTypeId,
  actionPending = false,
  availableCashCents,
  deliveryBaseAirport,
  showCommonality = false,
  activeFleetTypes,
  onAction,
  onInspect,
  maxHeightClassName = 'max-h-[540px]',
}: AircraftMarketPickerProps) {
  const { t } = useTranslation('common');
  const [category, setCategory] = useState<AircraftMarketCategoryFilter>('all');
  const [era, setEra] = useState<AircraftMarketEraFilter>('all_eras');
  const [search, setSearch] = useState('');
  const [scrollRow, setScrollRow] = useState(0);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const lastAutoScrolledSelectedRef = useRef<string | null>(null);

  const hasExtended = useMemo(
    () => hasExtendedAircraftCatalogMetadata(aircraftTypes),
    [aircraftTypes],
  );

  const baseFiltered = useMemo(
    () =>
      hasExtended
        ? filterAircraftCatalog(aircraftTypes, { category: 'all', era, search })
        : search.trim().length > 0
          ? filterAircraftCatalog(aircraftTypes, { category: 'all', era: 'all_eras', search })
          : aircraftTypes,
    [aircraftTypes, era, hasExtended, search],
  );

  const categoryCounts = useMemo(() => {
    const counts = new Map<AircraftMarketCategoryFilter, number>();
    for (const cat of AIRCRAFT_MARKET_CATEGORIES) {
      counts.set(cat, 0);
    }
    counts.set('all', baseFiltered.length);
    for (const ac of baseFiltered) {
      if (ac.category !== undefined) {
        counts.set(ac.category, (counts.get(ac.category) ?? 0) + 1);
      }
    }
    return counts;
  }, [baseFiltered]);

  const inProductionCount = useMemo(
    () => aircraftTypes.filter((ac) => ac.inProduction === true).length,
    [aircraftTypes],
  );

  const filteredAircraft = useMemo(
    () =>
      hasExtended && category !== 'all'
        ? baseFiltered.filter((ac) => ac.category === category)
        : baseFiltered,
    [baseFiltered, category, hasExtended],
  );

  const availableCashBigInt = useMemo(() => {
    if (availableCashCents === undefined || availableCashCents === null) return null;
    return typeof availableCashCents === 'bigint'
      ? availableCashCents
      : parseDecimalBigInt(availableCashCents);
  }, [availableCashCents]);

  const rowLabels = useMemo<AircraftRowStaticLabels>(
    () => ({
      highPlateauCertifiedShort: t('fleet.highPlateauCertifiedShort'),
      highPlateauCertifiedDetail: t('fleet.inspectorPlateauNoteCertified'),
      statusInProduction: t('fleet.statusInProduction'),
      statusOutOfProduction: t('fleet.statusOutOfProduction'),
      buyAction: t('fleet.buyAction'),
      buying: t('fleet.buying'),
      selectAction: t('fleet.selectAction'),
      selectedAction: t('fleet.selectedAction'),
      propulsionNames: {
        turbofan: t('fleet.propulsion.turbofan'),
        turboprop: t('fleet.propulsion.turboprop'),
        piston: t('fleet.propulsion.piston'),
        supersonic: t('fleet.propulsion.supersonic'),
      },
      t,
    }),
    [t],
  );

  const resetScroll = useCallback(() => {
    setScrollRow(0);
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }
  }, []);

  const isVirtualized = filteredAircraft.length > VIRTUALIZE_THRESHOLD;

  // When opened in 'select' mode with a selectedTypeId outside the initial window, scroll cleanly into view
  useEffect(() => {
    if (actionMode !== 'select' || !selectedTypeId || !isVirtualized) {
      lastAutoScrolledSelectedRef.current = selectedTypeId ?? null;
      return;
    }
    if (lastAutoScrolledSelectedRef.current === selectedTypeId) {
      return;
    }
    const idx = filteredAircraft.findIndex((ac) => ac.id === selectedTypeId);
    lastAutoScrolledSelectedRef.current = selectedTypeId;
    if (idx < VISIBLE_ROW_COUNT) {
      return;
    }
    const targetTop = Math.max(0, idx * ROW_HEIGHT_PX - Math.floor(VIEWPORT_HEIGHT_PX / 2));
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = targetTop;
    }
    setScrollRow(Math.floor(targetTop / ROW_HEIGHT_PX));
  }, [actionMode, filteredAircraft, isVirtualized, selectedTypeId]);

  const clampedScrollRow = Math.min(scrollRow, Math.max(0, filteredAircraft.length - 1));
  const startIndex = isVirtualized ? Math.max(0, clampedScrollRow - OVERSCAN_ROWS) : 0;
  const endIndex = isVirtualized
    ? Math.min(filteredAircraft.length, clampedScrollRow + VISIBLE_ROW_COUNT + OVERSCAN_ROWS)
    : filteredAircraft.length;
  const visibleAircraft = isVirtualized
    ? filteredAircraft.slice(startIndex, endIndex)
    : filteredAircraft;
  const topSpacerHeight = isVirtualized ? startIndex * ROW_HEIGHT_PX : 0;
  const bottomSpacerHeight = isVirtualized
    ? Math.max(0, (filteredAircraft.length - endIndex) * ROW_HEIGHT_PX)
    : 0;
  const tableColCount = (hasExtended ? 10 : 9) + (showCommonality ? 1 : 0);

  const marginalImpactById = useMemo(() => {
    if (!showCommonality) return null;
    const activeList = activeFleetTypes ?? [];
    const map = new Map<string, MarginalCommonalityImpact>();
    for (const acType of aircraftTypes) {
      map.set(acType.id, evaluateMarginalAircraftCommonalityImpact(activeList, acType));
    }
    return map;
  }, [activeFleetTypes, aircraftTypes, showCommonality]);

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
                  resetScroll();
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
                    resetScroll();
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
                    resetScroll();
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
                      resetScroll();
                    }}
                    className={`rounded-[4px] border px-2.5 py-1 text-xs font-medium transition ${
                      active
                        ? 'at-accent-btn border-transparent font-semibold'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {t(`fleet.categories.${cat}`)}{' '}
                    <span className={active ? 'opacity-80' : 'text-[var(--text-secondary)]'}>
                      ({count})
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {filteredAircraft.length === 0 ? (
        <p
          className="py-4 text-center text-xs text-[var(--text-secondary)]"
          data-testid="aircraft-market-empty"
        >
          {t('fleet.marketEmpty')}
        </p>
      ) : (
        <div
          ref={scrollContainerRef}
          data-testid="aircraft-market-scroll-container"
          onScroll={(e) => {
            if (!isVirtualized) return;
            const nextRow = Math.floor(e.currentTarget.scrollTop / ROW_HEIGHT_PX);
            setScrollRow((prev) => (prev === nextRow ? prev : nextRow));
          }}
          className={`overflow-auto ${hasExtended || isVirtualized ? maxHeightClassName : ''}`}
        >
          <table className="w-full min-w-[780px] text-left text-xs">
            <thead className="sticky top-0 z-10 border-b border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] text-[var(--text-secondary)]">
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
                {showCommonality && (
                  <th className="py-2 pr-3">{t('commonality.colMarketDelta')}</th>
                )}
                <th className="py-2">{t('fleet.colAction')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-subtle)]/70">
              {topSpacerHeight > 0 && (
                <tr aria-hidden="true" className="border-0">
                  <td
                    colSpan={tableColCount}
                    className="border-0 p-0"
                    style={{ height: topSpacerHeight }}
                  />
                </tr>
              )}
              {visibleAircraft.map((acType) => (
                <AircraftCatalogRow
                  key={acType.id}
                  acType={acType}
                  hasExtended={hasExtended}
                  showCommonality={showCommonality}
                  marginalImpact={marginalImpactById?.get(acType.id) ?? null}
                  locale={locale}
                  actionMode={actionMode}
                  isSelected={selectedTypeId === acType.id}
                  isInspected={inspectedTypeId === acType.id}
                  actionPending={actionPending}
                  availableCashBigInt={availableCashBigInt}
                  deliveryBaseAirport={deliveryBaseAirport}
                  labels={rowLabels}
                  onAction={onAction}
                  {...(onInspect ? { onInspect } : {})}
                />
              ))}
              {bottomSpacerHeight > 0 && (
                <tr aria-hidden="true" className="border-0">
                  <td
                    colSpan={tableColCount}
                    className="border-0 p-0"
                    style={{ height: bottomSpacerHeight }}
                  />
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
});
