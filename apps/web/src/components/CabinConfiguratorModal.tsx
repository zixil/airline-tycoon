import {
  SEAT_CLASS_ORDER,
  SEAT_CLASS_SPECS,
  areCabinConfigsEqual,
  computeAllowedFlightEnvelope,
  computeCabinRefitCostCents,
  computeConfiguredCabinStats,
  computeMaxSeatsAbreastForClass,
  resolveAircraftCabinConfig,
  type AircraftCabinConfig,
  type CabinLayoutSection,
  type OwnAircraftView,
  type RealPhysicsAircraftType,
  type SeatClassId,
} from '@airline-tycoon/shared';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  formatDecimalCentsString,
  formatDistanceKm,
  formatIntegerCount,
  parseDecimalBigInt,
} from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import {
  CABIN_PRESET_IDS,
  buildCabinPresetConfig,
  computeMaxPaxWithinMzfw,
  type CabinPresetId,
} from '../screens/aircraftPhysicsUi.js';
import { StatusBadge } from './UiPrimitives.js';

export interface CabinConfiguratorModalProps {
  readonly aircraft: OwnAircraftView;
  readonly aircraftType: RealPhysicsAircraftType;
  readonly availableCashCents: string;
  readonly nextBoundaryMinute: number;
  readonly locale: SupportedLocale;
  readonly isSubmitting: boolean;
  readonly onClose: () => void;
  readonly onSubmit: (nextConfig: AircraftCabinConfig) => Promise<void>;
}

interface DraftClassRow {
  readonly seats: number;
  readonly abreast: number;
}

type DraftCabinMap = Readonly<Record<SeatClassId, DraftClassRow>>;

function configToDraftMap(
  aircraftType: RealPhysicsAircraftType,
  config: AircraftCabinConfig,
): DraftCabinMap {
  const byClass = new Map<SeatClassId, CabinLayoutSection>();
  for (const sec of config.sections) {
    byClass.set(sec.seatClassId, sec);
  }
  const map = {} as Record<SeatClassId, DraftClassRow>;
  for (const cls of SEAT_CLASS_ORDER) {
    const maxAbreast = computeMaxSeatsAbreastForClass(aircraftType, cls);
    const sec = byClass.get(cls);
    map[cls] = {
      seats: sec?.seats ?? 0,
      abreast: Math.max(1, Math.min(maxAbreast, sec?.abreast ?? maxAbreast)),
    };
  }
  return map;
}

function draftMapToCabinConfig(draft: DraftCabinMap): AircraftCabinConfig {
  const sections: CabinLayoutSection[] = [];
  for (const cls of SEAT_CLASS_ORDER) {
    const row = draft[cls];
    if (row.seats > 0) {
      sections.push({
        seatClassId: cls,
        seats: row.seats,
        abreast: row.abreast,
      });
    }
  }
  return { sections };
}

function clampPct(value: number, max: number): number {
  if (max <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((value / max) * 100)));
}

export function CabinConfiguratorModal({
  aircraft,
  aircraftType,
  availableCashCents,
  nextBoundaryMinute,
  locale,
  isSubmitting,
  onClose,
  onSubmit,
}: CabinConfiguratorModalProps) {
  const { t } = useTranslation('common');

  const currentConfig = useMemo(
    () => resolveAircraftCabinConfig(aircraftType, aircraft.cabinConfig),
    [aircraft.cabinConfig, aircraftType],
  );

  const [draft, setDraft] = useState<DraftCabinMap>(() =>
    configToDraftMap(aircraftType, currentConfig),
  );

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isSubmitting) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isSubmitting, onClose]);

  const draftConfig = useMemo(() => draftMapToCabinConfig(draft), [draft]);

  const stats = useMemo(
    () => computeConfiguredCabinStats(aircraftType, draftConfig.sections),
    [aircraftType, draftConfig.sections],
  );

  const maxPaxWithinMzfw = useMemo(
    () => computeMaxPaxWithinMzfw(aircraftType, draftConfig.sections),
    [aircraftType, draftConfig.sections],
  );

  const seaLevelEnvelope = useMemo(
    () =>
      stats.totalSeats > 0
        ? computeAllowedFlightEnvelope(aircraftType, stats.zeroFuelWeightKg)
        : null,
    [aircraftType, stats.totalSeats, stats.zeroFuelWeightKg],
  );

  const refitCostCents = useMemo(
    () => computeCabinRefitCostCents(currentConfig, draftConfig, aircraftType),
    [aircraftType, currentConfig, draftConfig],
  );

  const cashCentsBig = useMemo(() => parseDecimalBigInt(availableCashCents), [availableCashCents]);
  const isUnchanged = useMemo(
    () =>
      draftConfig.sections.length > 0 &&
      areCabinConfigsEqual(aircraftType, currentConfig, draftConfig),
    [aircraftType, currentConfig, draftConfig],
  );

  const hasAssignedSchedule = useMemo(
    () =>
      Boolean(aircraft.activeRevision && aircraft.activeRevision.rotations.length > 0) ||
      aircraft.pendingRevisions.some((rev) => rev.rotations.length > 0),
    [aircraft.activeRevision, aircraft.pendingRevisions],
  );

  const hasOutstandingCommitments = useMemo(
    () =>
      aircraft.groundOccupancyUntilMinute > nextBoundaryMinute ||
      aircraft.nextOccurrences.some(
        (occ) =>
          occ.departureMinute >= nextBoundaryMinute ||
          occ.arrivalMinute > nextBoundaryMinute ||
          (occ.frozen === true &&
            (occ.reservedSeats ?? 0) > 0 &&
            occ.arrivalMinute >= nextBoundaryMinute),
      ),
    [aircraft.groundOccupancyUntilMinute, aircraft.nextOccurrences, nextBoundaryMinute],
  );

  const disabledReason = useMemo((): string | null => {
    if (aircraft.lifecycle !== 'active' || aircraft.retirementEffectiveMinute !== null) {
      return t('cabin.disabledNotActive');
    }
    if (aircraft.inFlightOccurrenceId !== null) {
      return t('cabin.disabledAirborne');
    }
    if (hasAssignedSchedule) {
      return t('cabin.disabledAssignedSchedule');
    }
    if (hasOutstandingCommitments) {
      return t('cabin.disabledCommitments');
    }
    if (!stats.validMinSeats) {
      return t('cabin.disabledMinSeats');
    }
    if (!stats.validAbreast) {
      return t('cabin.disabledAbreast');
    }
    if (!stats.validExitLimit) {
      return t('cabin.disabledExitLimit', {
        seats: formatIntegerCount(stats.totalSeats, locale),
        max: formatIntegerCount(aircraftType.maxExitSeats, locale),
      });
    }
    if (!stats.validFloorLength) {
      return t('cabin.disabledFloorLength', {
        used: formatIntegerCount(stats.floorLengthUsedCm, locale),
        max: formatIntegerCount(aircraftType.cabinLengthCm, locale),
      });
    }
    if (!stats.validMzfw) {
      return t('cabin.disabledMzfw', {
        zfw: formatIntegerCount(stats.zeroFuelWeightKg, locale),
        mzfw: formatIntegerCount(aircraftType.maxZeroFuelWeightKg, locale),
        maxPax: formatIntegerCount(maxPaxWithinMzfw, locale),
      });
    }
    if (isUnchanged) {
      return t('cabin.disabledUnchanged');
    }
    if (refitCostCents > cashCentsBig) {
      return t('cabin.disabledInsufficientCash', {
        required: formatDecimalCentsString(refitCostCents, locale),
        available: formatDecimalCentsString(cashCentsBig, locale),
      });
    }
    return null;
  }, [
    aircraft.inFlightOccurrenceId,
    aircraft.lifecycle,
    aircraft.retirementEffectiveMinute,
    aircraftType.cabinLengthCm,
    aircraftType.maxExitSeats,
    aircraftType.maxZeroFuelWeightKg,
    cashCentsBig,
    hasAssignedSchedule,
    hasOutstandingCommitments,
    isUnchanged,
    locale,
    maxPaxWithinMzfw,
    refitCostCents,
    stats.floorLengthUsedCm,
    stats.totalSeats,
    stats.validAbreast,
    stats.validExitLimit,
    stats.validFloorLength,
    stats.validMinSeats,
    stats.validMzfw,
    stats.zeroFuelWeightKg,
    t,
  ]);

  const handleApplyPreset = (presetId: CabinPresetId) => {
    const presetConfig = buildCabinPresetConfig(aircraftType, presetId);
    setDraft(configToDraftMap(aircraftType, presetConfig));
  };

  const handleUpdateClass = (cls: SeatClassId, patch: Partial<DraftClassRow>) => {
    const maxAbreast = computeMaxSeatsAbreastForClass(aircraftType, cls);
    setDraft((prev) => {
      const current = prev[cls];
      const nextSeats =
        patch.seats !== undefined
          ? Math.max(0, Math.min(aircraftType.maxExitSeats, Math.trunc(patch.seats)))
          : current.seats;
      const nextAbreast =
        patch.abreast !== undefined
          ? Math.max(1, Math.min(maxAbreast, Math.trunc(patch.abreast)))
          : current.abreast;
      return {
        ...prev,
        [cls]: {
          seats: nextSeats,
          abreast: nextAbreast,
        },
      };
    });
  };

  const floorPct = clampPct(stats.floorLengthUsedCm, aircraftType.cabinLengthCm);
  const exitPct = clampPct(stats.totalSeats, aircraftType.maxExitSeats);
  const zfwPct = clampPct(stats.zeroFuelWeightKg, aircraftType.maxZeroFuelWeightKg);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="cabin-config-modal-title"
      data-testid="cabin-configurator-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isSubmitting) {
          onClose();
        }
      }}
    >
      <div className="flex max-h-[90vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-slate-700 bg-slate-900 shadow-2xl">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-5 py-3.5">
          <div>
            <h2
              id="cabin-config-modal-title"
              className="text-base font-semibold text-slate-100"
            >
              {t('cabin.modalTitle', {
                aircraftId: aircraft.id,
                model: aircraftType.name,
              })}
            </h2>
            <p className="mt-0.5 text-xs text-slate-400">
              {t('cabin.fuselageMeta', {
                lengthCm: formatIntegerCount(aircraftType.cabinLengthCm, locale),
                widthCm: formatIntegerCount(aircraftType.cabinWidthCm, locale),
                aisles: aircraftType.aisleCount,
                maxExit: formatIntegerCount(aircraftType.maxExitSeats, locale),
              })}
            </p>
          </div>
          <button
            type="button"
            data-testid="cabin-modal-close"
            disabled={isSubmitting}
            onClick={onClose}
            className="rounded border border-slate-700 bg-slate-800 px-3 py-1 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
          >
            {t('saves.closeAction')}
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="space-y-4 overflow-y-auto px-5 py-4 text-xs">
          {/* Quick Presets */}
          <div>
            <div className="mb-1.5 font-semibold text-slate-300">{t('cabin.presetsLabel')}</div>
            <div className="flex flex-wrap gap-1.5" data-testid="cabin-preset-buttons">
              {CABIN_PRESET_IDS.map((presetId) => (
                <button
                  key={presetId}
                  type="button"
                  data-testid={`cabin-preset-${presetId}`}
                  onClick={() => {
                    handleApplyPreset(presetId);
                  }}
                  className="rounded-lg border border-slate-700 bg-slate-950/80 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:border-sky-500 hover:text-sky-200"
                >
                  {t(`cabin.presets.${presetId}`)}
                </button>
              ))}
            </div>
          </div>

          {/* 6 Seat Classes Editor */}
          <div className="overflow-x-auto rounded-lg border border-slate-800 bg-slate-950/60">
            <table className="w-full min-w-[640px] text-left text-xs">
              <thead className="border-b border-slate-800 text-slate-400">
                <tr>
                  <th className="px-3 py-2">{t('cabin.colSeatClass')}</th>
                  <th className="px-3 py-2">{t('cabin.colSpecs')}</th>
                  <th className="px-3 py-2">{t('cabin.colAbreast')}</th>
                  <th className="px-3 py-2">{t('cabin.colSeats')}</th>
                  <th className="px-3 py-2">{t('cabin.colRowsFloor')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {SEAT_CLASS_ORDER.map((cls) => {
                  const spec = SEAT_CLASS_SPECS[cls];
                  const maxAbreast = computeMaxSeatsAbreastForClass(aircraftType, cls);
                  const row = draft[cls];
                  const rowsUsed = row.seats > 0 ? Math.ceil(row.seats / row.abreast) : 0;
                  const classFloorCm = rowsUsed * spec.pitchCm;

                  return (
                    <tr key={cls} data-testid={`cabin-class-row-${cls}`}>
                      <td className="px-3 py-2">
                        <div className="font-medium text-slate-100">
                          {t(`cabin.seatClasses.${cls}`)}
                        </div>
                        <div className="text-[11px] text-slate-400">
                          {t('cabin.installCostPerSeat', {
                            cost: formatDecimalCentsString(spec.installCostCents, locale),
                          })}
                        </div>
                      </td>

                      <td className="px-3 py-2 text-[11px] text-slate-300 whitespace-nowrap">
                        <div>
                          {t('cabin.pitchSpec', { pitchCm: spec.pitchCm })}
                        </div>
                        <div className="text-slate-400">
                          {t('cabin.massSpec', {
                            seatKg: spec.seatMassKg,
                            paxKg: spec.paxPlusBagMassKg,
                          })}
                        </div>
                      </td>

                      <td className="px-3 py-2 whitespace-nowrap">
                        <select
                          aria-label={t('cabin.abreastAria', {
                            seatClass: t(`cabin.seatClasses.${cls}`),
                          })}
                          data-testid={`cabin-abreast-${cls}`}
                          value={row.abreast}
                          onChange={(e) => {
                            handleUpdateClass(cls, { abreast: Number(e.target.value) });
                          }}
                          className="rounded border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-slate-100"
                        >
                          {Array.from({ length: maxAbreast }, (_, idx) => idx + 1).map((val) => (
                            <option key={val} value={val}>
                              {t('cabin.abreastOption', { count: val })}
                            </option>
                          ))}
                        </select>
                      </td>

                      <td className="px-3 py-2 whitespace-nowrap">
                        <div className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            aria-label={t('cabin.decrementRowAria', {
                              seatClass: t(`cabin.seatClasses.${cls}`),
                            })}
                            data-testid={`cabin-dec-${cls}`}
                            onClick={() => {
                              handleUpdateClass(cls, {
                                seats: Math.max(0, row.seats - row.abreast),
                              });
                            }}
                            className="rounded border border-slate-700 bg-slate-900 px-2 py-1 font-mono text-slate-200 hover:bg-slate-800"
                          >
                            −{row.abreast}
                          </button>
                          <input
                            type="number"
                            min={0}
                            max={aircraftType.maxExitSeats}
                            aria-label={t('cabin.seatsAria', {
                              seatClass: t(`cabin.seatClasses.${cls}`),
                            })}
                            data-testid={`cabin-seats-${cls}`}
                            value={row.seats}
                            onChange={(e) => {
                              handleUpdateClass(cls, { seats: Number(e.target.value) || 0 });
                            }}
                            className="w-20 rounded border border-slate-700 bg-slate-900 px-2 py-1 text-center font-mono text-slate-100"
                          />
                          <button
                            type="button"
                            aria-label={t('cabin.incrementRowAria', {
                              seatClass: t(`cabin.seatClasses.${cls}`),
                            })}
                            data-testid={`cabin-inc-${cls}`}
                            onClick={() => {
                              handleUpdateClass(cls, {
                                seats: row.seats + row.abreast,
                              });
                            }}
                            className="rounded border border-slate-700 bg-slate-900 px-2 py-1 font-mono text-slate-200 hover:bg-slate-800"
                          >
                            +{row.abreast}
                          </button>
                        </div>
                      </td>

                      <td className="px-3 py-2 font-mono text-slate-300 whitespace-nowrap">
                        {rowsUsed > 0
                          ? t('cabin.rowsFloorSummary', {
                              rows: rowsUsed,
                              cm: formatIntegerCount(classFloorCm, locale),
                            })
                          : '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Live Deterministic Gauges */}
          <div className="grid gap-3 md:grid-cols-2" data-testid="cabin-live-gauges">
            {/* Floor Length Gauge */}
            <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-slate-300">{t('cabin.gaugeFloorTitle')}</span>
                <span
                  data-testid="cabin-gauge-floor"
                  className={`font-mono font-semibold ${
                    stats.validFloorLength ? 'text-emerald-300' : 'text-rose-300'
                  }`}
                >
                  {formatIntegerCount(stats.floorLengthUsedCm, locale)} /{' '}
                  {formatIntegerCount(aircraftType.cabinLengthCm, locale)} cm ({floorPct}%)
                </span>
              </div>
              <div className="mt-2 h-2 overflow-hidden rounded-full bg-slate-800">
                <div
                  className={`h-full transition-all ${
                    stats.validFloorLength ? 'bg-sky-500' : 'bg-rose-500'
                  }`}
                  style={{ width: `${String(floorPct)}%` }}
                />
              </div>
            </div>

            {/* Exit Capacity Gauge */}
            <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-slate-300">{t('cabin.gaugeExitTitle')}</span>
                <span
                  data-testid="cabin-gauge-exit"
                  className={`font-mono font-semibold ${
                    stats.validExitLimit && stats.validMinSeats
                      ? 'text-emerald-300'
                      : 'text-rose-300'
                  }`}
                >
                  {formatIntegerCount(stats.totalSeats, locale)} /{' '}
                  {formatIntegerCount(aircraftType.maxExitSeats, locale)} ({exitPct}%)
                </span>
              </div>
              <div className="mt-2 h-2 overflow-hidden rounded-full bg-slate-800">
                <div
                  className={`h-full transition-all ${
                    stats.validExitLimit && stats.validMinSeats ? 'bg-emerald-500' : 'bg-rose-500'
                  }`}
                  style={{ width: `${String(exitPct)}%` }}
                />
              </div>
            </div>

            {/* Mass & MZFW Breakdown Gauge */}
            <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-slate-300">{t('cabin.gaugeMassTitle')}</span>
                <span
                  data-testid="cabin-gauge-zfw"
                  className={`font-mono font-semibold ${
                    stats.validMzfw ? 'text-emerald-300' : 'text-rose-300'
                  }`}
                >
                  {formatIntegerCount(stats.zeroFuelWeightKg, locale)} /{' '}
                  {formatIntegerCount(aircraftType.maxZeroFuelWeightKg, locale)} kg ({zfwPct}%)
                </span>
              </div>
              <div className="mt-2 h-2 overflow-hidden rounded-full bg-slate-800">
                <div
                  className={`h-full transition-all ${
                    stats.validMzfw ? 'bg-amber-400' : 'bg-rose-500'
                  }`}
                  style={{ width: `${String(zfwPct)}%` }}
                />
              </div>
              <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-slate-400">
                <span>
                  {t('cabin.bareEmptyLabel', {
                    kg: formatIntegerCount(aircraftType.bareEmptyWeightKg, locale),
                  })}
                </span>
                <span>
                  {t('cabin.seatFixtureLabel', {
                    kg: formatIntegerCount(stats.seatFixtureMassKg, locale),
                  })}
                </span>
                <span>
                  {t('cabin.configuredOewLabel', {
                    kg: formatIntegerCount(stats.configuredOewKg, locale),
                  })}
                </span>
                <span>
                  {t('cabin.fullPaxMassLabel', {
                    kg: formatIntegerCount(stats.boardedPaxMassKg, locale),
                  })}
                </span>
              </div>
              {!stats.validMzfw && (
                <p
                  data-testid="cabin-mzfw-warning"
                  className="mt-2 rounded border border-rose-700/70 bg-rose-950/50 px-2.5 py-1.5 text-[11px] text-rose-200"
                >
                  ▲{' '}
                  {t('cabin.mzfwExceededWarning', {
                    excessKg: formatIntegerCount(
                      stats.zeroFuelWeightKg - aircraftType.maxZeroFuelWeightKg,
                      locale,
                    ),
                    maxPax: formatIntegerCount(maxPaxWithinMzfw, locale),
                  })}
                </p>
              )}
            </div>

            {/* Sea-Level Range Preview & Exact Refit Cost */}
            <div className="space-y-2 rounded-lg border border-slate-800 bg-slate-950/70 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-slate-300">{t('cabin.gaugeRangeTitle')}</span>
                <span data-testid="cabin-range-preview" className="font-mono font-semibold text-sky-300">
                  {seaLevelEnvelope && seaLevelEnvelope.allowed
                    ? formatDistanceKm(seaLevelEnvelope.maxAllowedDistanceMeters, locale)
                    : '—'}
                </span>
              </div>
              <div className="text-[11px] text-slate-400">
                {t('cabin.factoryRangeComparison', {
                  factoryRange: formatDistanceKm(aircraftType.rangeMeters, locale),
                })}
              </div>
              <div className="flex items-center justify-between border-t border-slate-800 pt-2">
                <span className="font-medium text-slate-300">{t('cabin.refitCostLabel')}</span>
                <span
                  data-testid="cabin-refit-cost"
                  className={`font-mono text-sm font-semibold ${
                    refitCostCents > cashCentsBig ? 'text-rose-300' : 'text-emerald-300'
                  }`}
                >
                  {formatDecimalCentsString(refitCostCents, locale)}
                </span>
              </div>
              <div className="flex items-center justify-between text-[11px] text-slate-400">
                <span>{t('cabin.availableCashLabel')}</span>
                <span className="font-mono">
                  {formatDecimalCentsString(cashCentsBig, locale)}
                </span>
              </div>
            </div>
          </div>

          {disabledReason && (
            <div
              data-testid="cabin-submit-disabled-reason"
              className="rounded-lg border border-amber-700/60 bg-amber-950/40 px-3 py-2 text-xs text-amber-200"
            >
              <StatusBadge tone="warning" label={t('cabin.cannotSubmitBadge')} />{' '}
              <span className="ml-1.5">{disabledReason}</span>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800 bg-slate-950/60 px-5 py-3">
          <p className="text-[11px] text-slate-400">{t('cabin.queuedTimingHint')}</p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={isSubmitting}
              onClick={onClose}
              className="rounded border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
            >
              {t('saves.cancelAction')}
            </button>
            <button
              type="button"
              data-testid="cabin-submit-btn"
              disabled={isSubmitting || disabledReason !== null}
              onClick={() => {
                void onSubmit(draftConfig);
              }}
              className="rounded bg-emerald-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isSubmitting ? t('cabin.submitting') : t('cabin.submitAction')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
