import {
  CABIN_CLASS4_ORDER,
  SEAT_CLASS_ORDER,
  SEAT_CLASS_SPECS,
  areCabinConfigsEqual,
  canAircraftSupportLieFlatBusiness,
  canAircraftSupportSeatClass,
  computeAllowedFlightEnvelope,
  computeCabinRefitCostCents,
  computeConfiguredCabinStats,
  computeMaxSeatsAbreastForClass,
  getValidAbreastOptionsForClass,
  resolveAircraftCabinConfig,
  resolveEffectiveLegSeatCapacity,
  type AircraftCabinConfig,
  type CabinClass4,
  type CabinLayoutSection,
  type OwnAircraftView,
  type PlannedAircraftView,
  type PublicAirportView,
  type RealPhysicsAircraftType,
  type SeatClassId,
  type TailOperationalState,
  type WorldClockMode,
} from '@airline-tycoon/shared';
import { useMemo, useState } from 'react';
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
import { GameDialog } from './GameDialog.js';
import { StatusBadge } from './UiPrimitives.js';

export interface CabinScheduledLegCheckInput {
  readonly origin: PublicAirportView;
  readonly destination: PublicAirportView;
  readonly distanceMeters: number;
  readonly maxBoardedPassengers: number | null;
}

export interface CabinConfiguratorModalProps {
  /** Committed owned aircraft (mutually exclusive with `plannedAircraft` / `draftPurchaseLabel`). */
  readonly aircraft?: OwnAircraftView;
  /** Accepted pending purchase from `planProjection.plannedFleet` (ADR 0012 / P0-3). */
  readonly plannedAircraft?: PlannedAircraftView;
  /** Pre-submission buy+schedule draft label (when configuring cabin before first submit). */
  readonly draftPurchaseLabel?: string;
  readonly initialCabinConfig?: AircraftCabinConfig | null;
  readonly aircraftType: RealPhysicsAircraftType;
  /** Unique active scheduled legs on `aircraft` validated against heavier cabin OEW/envelope (`RT-4b`). */
  readonly scheduledLegs?: readonly CabinScheduledLegCheckInput[] | undefined;
  /**
   * Available cash before this edit:
   * - For committed aircraft: `world.player.cashCents` (or projected remaining cash).
   * - For pending aircraft: `planProjection.projectedRemainingCashCents` (this modal automatically
   *   credits back `plannedAircraft.cabinRefitCostCents` so re-editing is never double-charged).
   */
  readonly availableCashCents: string;
  readonly nextBoundaryMinute: number;
  readonly locale: SupportedLocale;
  readonly isSubmitting: boolean;
  readonly clockMode?: WorldClockMode;
  readonly tailOperationalState?: TailOperationalState;
  readonly stagingNotice?: string | null;
  /** Optional localized server error returned by a rejected amendment (keeps draft open & editable). */
  readonly serverError?: string | null;
  readonly suspendedForMapPick?: boolean;
  readonly onClose: () => void;
  readonly onSubmit: (nextConfig: AircraftCabinConfig) => Promise<void>;
}

type EconomySubtype = 'slimline_economy' | 'standard_economy';
type BusinessSubtype = 'regional_business' | 'lie_flat_business';

interface DraftCabin4State {
  readonly economy: {
    readonly subtype: EconomySubtype;
    readonly seats: number;
    readonly abreast: number;
  };
  readonly premiumEconomy: {
    readonly seats: number;
    readonly abreast: number;
  };
  readonly business: {
    readonly subtype: BusinessSubtype;
    readonly seats: number;
    readonly abreast: number;
  };
  readonly first: {
    readonly seats: number;
    readonly abreast: number;
  };
}

function getSeatClassIdForRow(draft: DraftCabin4State, cabin: CabinClass4): SeatClassId {
  if (cabin === 'economy') return draft.economy.subtype;
  if (cabin === 'premiumEconomy') return 'premium_economy';
  if (cabin === 'business') return draft.business.subtype;
  return 'first_suite';
}

function configToDraft4(
  aircraftType: RealPhysicsAircraftType,
  config: AircraftCabinConfig,
): DraftCabin4State {
  const byClass = new Map<SeatClassId, CabinLayoutSection>();
  for (const sec of config.sections) {
    byClass.set(sec.seatClassId, sec);
  }

  const slimSec = byClass.get('slimline_economy');
  const stdSec = byClass.get('standard_economy');
  const slimSeats = slimSec?.seats ?? 0;
  const stdSeats = stdSec?.seats ?? 0;
  const econSubtype: EconomySubtype = slimSeats > stdSeats ? 'slimline_economy' : 'standard_economy';
  const econMaxAbreast = computeMaxSeatsAbreastForClass(aircraftType, econSubtype);
  const econSourceAbreast =
    econSubtype === 'slimline_economy' ? slimSec?.abreast : stdSec?.abreast;

  const premSec = byClass.get('premium_economy');
  const premMaxAbreast = computeMaxSeatsAbreastForClass(aircraftType, 'premium_economy');

  const regSec = byClass.get('regional_business');
  const lfSec = byClass.get('lie_flat_business');
  const regSeats = regSec?.seats ?? 0;
  const lfSeats = lfSec?.seats ?? 0;
  const lieFlatSupported = canAircraftSupportLieFlatBusiness(aircraftType);
  const bizSubtype: BusinessSubtype =
    lfSeats > regSeats && (lieFlatSupported || lfSeats > 0)
      ? 'lie_flat_business'
      : 'regional_business';
  const bizMaxAbreast = computeMaxSeatsAbreastForClass(aircraftType, bizSubtype);
  const bizSourceAbreast =
    bizSubtype === 'lie_flat_business' ? lfSec?.abreast : regSec?.abreast;

  const firstSec = byClass.get('first_suite');
  const firstMaxAbreast = computeMaxSeatsAbreastForClass(aircraftType, 'first_suite');

  return {
    economy: {
      subtype: econSubtype,
      seats: slimSeats + stdSeats,
      abreast: Math.max(1, Math.min(econMaxAbreast, econSourceAbreast ?? econMaxAbreast)),
    },
    premiumEconomy: {
      seats: premSec?.seats ?? 0,
      abreast: Math.max(1, Math.min(premMaxAbreast, premSec?.abreast ?? premMaxAbreast)),
    },
    business: {
      subtype: bizSubtype,
      seats: regSeats + lfSeats,
      abreast: Math.max(1, Math.min(bizMaxAbreast, bizSourceAbreast ?? bizMaxAbreast)),
    },
    first: {
      seats: firstSec?.seats ?? 0,
      abreast: Math.max(1, Math.min(firstMaxAbreast, firstSec?.abreast ?? firstMaxAbreast)),
    },
  };
}

function draft4ToCabinConfig(draft: DraftCabin4State): AircraftCabinConfig {
  const map = new Map<SeatClassId, CabinLayoutSection>();
  if (draft.economy.seats > 0) {
    map.set(draft.economy.subtype, {
      seatClassId: draft.economy.subtype,
      seats: draft.economy.seats,
      abreast: draft.economy.abreast,
    });
  }
  if (draft.premiumEconomy.seats > 0) {
    map.set('premium_economy', {
      seatClassId: 'premium_economy',
      seats: draft.premiumEconomy.seats,
      abreast: draft.premiumEconomy.abreast,
    });
  }
  if (draft.business.seats > 0) {
    map.set(draft.business.subtype, {
      seatClassId: draft.business.subtype,
      seats: draft.business.seats,
      abreast: draft.business.abreast,
    });
  }
  if (draft.first.seats > 0) {
    map.set('first_suite', {
      seatClassId: 'first_suite',
      seats: draft.first.seats,
      abreast: draft.first.abreast,
    });
  }
  const sections: CabinLayoutSection[] = [];
  for (const cls of SEAT_CLASS_ORDER) {
    const sec = map.get(cls);
    if (sec) {
      sections.push(sec);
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
  plannedAircraft,
  draftPurchaseLabel,
  initialCabinConfig,
  aircraftType,
  scheduledLegs,
  availableCashCents,
  nextBoundaryMinute,
  locale,
  isSubmitting,
  clockMode = 'weekly',
  tailOperationalState,
  stagingNotice = null,
  serverError = null,
  suspendedForMapPick = false,
  onClose,
  onSubmit,
}: CabinConfiguratorModalProps) {
  const { t } = useTranslation('common');
  const isRealtime = clockMode === 'realtime';
  const isRealtimeStagedOnReturn =
    isRealtime &&
    !plannedAircraft &&
    !draftPurchaseLabel &&
    (tailOperationalState === 'in_flight' || tailOperationalState === 'turnaround_outstation');

  const isPendingMode = plannedAircraft !== undefined || draftPurchaseLabel !== undefined;
  const targetLabel =
    aircraft?.id ?? plannedAircraft?.batchRef ?? draftPurchaseLabel ?? aircraftType.modelCode;
  const targetKey = `${aircraft?.id ?? plannedAircraft?.planningKey ?? draftPurchaseLabel ?? ''}:${aircraftType.id}`;

  const factoryBaselineConfig = useMemo(
    () => resolveAircraftCabinConfig(aircraftType, undefined),
    [aircraftType],
  );

  const currentConfig = useMemo(
    () =>
      resolveAircraftCabinConfig(
        aircraftType,
        aircraft?.cabinConfig ?? plannedAircraft?.cabinConfig ?? initialCabinConfig ?? undefined,
      ),
    [aircraft?.cabinConfig, aircraftType, initialCabinConfig, plannedAircraft?.cabinConfig],
  );

  const [prevTargetKey, setPrevTargetKey] = useState(targetKey);
  const [draft, setDraft] = useState<DraftCabin4State>(() =>
    configToDraft4(aircraftType, currentConfig),
  );

  if (prevTargetKey !== targetKey) {
    setPrevTargetKey(targetKey);
    setDraft(configToDraft4(aircraftType, currentConfig));
  }

  const lieFlatSupported = useMemo(
    () => canAircraftSupportLieFlatBusiness(aircraftType),
    [aircraftType],
  );
  // P1-1.7a: Always render all 4 commercial cabin rows; physically infeasible rows stay visible & disabled.
  const visibleCabins: readonly CabinClass4[] = CABIN_CLASS4_ORDER;

  const draftConfig = useMemo(() => draft4ToCabinConfig(draft), [draft]);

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

  // For pending purchases, ReconfigureAircraftCabin runs right after BuyAircraft (from factory default).
  const refitBaseline = isPendingMode ? factoryBaselineConfig : currentConfig;
  const refitCostCents = useMemo(
    () => computeCabinRefitCostCents(refitBaseline, draftConfig, aircraftType),
    [aircraftType, draftConfig, refitBaseline],
  );

  const priorPlannedRefitCents = useMemo(
    () => (plannedAircraft ? parseDecimalBigInt(plannedAircraft.cabinRefitCostCents) : 0n),
    [plannedAircraft],
  );

  const effectiveCashCentsBig = useMemo(
    () => parseDecimalBigInt(availableCashCents) + priorPlannedRefitCents,
    [availableCashCents, priorPlannedRefitCents],
  );

  const isUnchanged = useMemo(
    () =>
      draftConfig.sections.length > 0 &&
      areCabinConfigsEqual(aircraftType, currentConfig, draftConfig),
    [aircraftType, currentConfig, draftConfig],
  );

  const matchesFactoryDefault = useMemo(
    () =>
      draftConfig.sections.length > 0 &&
      areCabinConfigsEqual(aircraftType, factoryBaselineConfig, draftConfig),
    [aircraftType, draftConfig, factoryBaselineConfig],
  );

  const hasAssignedSchedule = useMemo(() => {
    if (!aircraft) return false;
    return (
      Boolean(aircraft.activeRevision && aircraft.activeRevision.rotations.length > 0) ||
      aircraft.pendingRevisions.some((rev) => rev.rotations.length > 0)
    );
  }, [aircraft]);

  const hasOutstandingCommitments = useMemo(() => {
    if (!aircraft) return false;
    return (
      aircraft.groundOccupancyUntilMinute > nextBoundaryMinute ||
      aircraft.nextOccurrences.some(
        (occ) =>
          occ.departureMinute >= nextBoundaryMinute ||
          occ.arrivalMinute > nextBoundaryMinute ||
          (occ.frozen === true &&
            (occ.reservedSeats ?? 0) > 0 &&
            occ.arrivalMinute >= nextBoundaryMinute),
      )
    );
  }, [aircraft, nextBoundaryMinute]);

  const incompatibleScheduledLeg = useMemo(() => {
    if (!isRealtime || !scheduledLegs || scheduledLegs.length === 0 || !stats.valid) {
      return null;
    }
    for (const leg of scheduledLegs) {
      const cappedPax = resolveEffectiveLegSeatCapacity(
        aircraftType,
        draftConfig,
        leg.maxBoardedPassengers,
      );
      if (cappedPax <= 0) {
        return leg;
      }
      const legStats = computeConfiguredCabinStats(aircraftType, draftConfig.sections, cappedPax);
      const env = computeAllowedFlightEnvelope(
        aircraftType,
        legStats.zeroFuelWeightKg,
        leg.origin,
        leg.destination,
      );
      if (!env.allowed || leg.distanceMeters > env.maxAllowedDistanceMeters) {
        return leg;
      }
    }
    return null;
  }, [aircraftType, draftConfig, isRealtime, scheduledLegs, stats.valid]);

  const disabledReason = useMemo((): string | null => {
    if (aircraft) {
      if (aircraft.lifecycle !== 'active' || aircraft.retirementEffectiveMinute !== null) {
        return t('cabin.disabledNotActive');
      }
      if (!isRealtime) {
        if (aircraft.inFlightOccurrenceId !== null) {
          return t('cabin.disabledAirborne');
        }
        if (hasAssignedSchedule) {
          return t('cabin.disabledAssignedSchedule');
        }
        if (hasOutstandingCommitments) {
          return t('cabin.disabledCommitments');
        }
      }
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
    if (incompatibleScheduledLeg) {
      return t('cabin.disabledScheduledLegIncompatible', {
        origin: incompatibleScheduledLeg.origin.iataCode,
        dest: incompatibleScheduledLeg.destination.iataCode,
      });
    }
    if (refitCostCents > effectiveCashCentsBig) {
      return t('cabin.disabledInsufficientCash', {
        required: formatDecimalCentsString(refitCostCents, locale),
        available: formatDecimalCentsString(effectiveCashCentsBig, locale),
      });
    }
    return null;
  }, [
    aircraft,
    aircraftType.cabinLengthCm,
    aircraftType.maxExitSeats,
    aircraftType.maxZeroFuelWeightKg,
    effectiveCashCentsBig,
    hasAssignedSchedule,
    hasOutstandingCommitments,
    incompatibleScheduledLeg,
    isRealtime,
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
    setDraft(configToDraft4(aircraftType, presetConfig));
  };

  const handleUpdateCabin = (
    cabin: CabinClass4,
    patch: { readonly seats?: number; readonly abreast?: number },
  ) => {
    setDraft((prev) => {
      const seatClassId = getSeatClassIdForRow(prev, cabin);
      const maxAbreast = computeMaxSeatsAbreastForClass(aircraftType, seatClassId);
      const current = prev[cabin];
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
        [cabin]: {
          ...current,
          seats: nextSeats,
          abreast: nextAbreast,
        },
      };
    });
  };

  const computeOtherCabinsUsage = (
    prev: DraftCabin4State,
    excludeCabin: CabinClass4,
  ): { readonly floorCm: number; readonly seats: number } => {
    let floorCm = 0;
    let seats = 0;
    for (const cabin of CABIN_CLASS4_ORDER) {
      if (cabin === excludeCabin) continue;
      const row = prev[cabin];
      if (row.seats <= 0) continue;
      const clsId = getSeatClassIdForRow(prev, cabin);
      const spec = SEAT_CLASS_SPECS[clsId];
      floorCm += Math.ceil(row.seats / row.abreast) * spec.pitchCm;
      seats += row.seats;
    }
    return { floorCm, seats };
  };

  const handleToggleEconomySubtype = (nextSubtype: EconomySubtype) => {
    setDraft((prev) => {
      if (prev.economy.subtype === nextSubtype) return prev;
      const maxAbreast = computeMaxSeatsAbreastForClass(aircraftType, nextSubtype);
      const nextAbreast = Math.max(1, Math.min(maxAbreast, prev.economy.abreast));
      const spec = SEAT_CLASS_SPECS[nextSubtype];
      const others = computeOtherCabinsUsage(prev, 'economy');
      const remainingFloorCm = Math.max(0, aircraftType.cabinLengthCm - others.floorCm);
      const maxRows = Math.floor(remainingFloorCm / spec.pitchCm);
      const maxByFloor = maxRows * nextAbreast;
      const maxByExit = Math.max(0, aircraftType.maxExitSeats - others.seats);
      const clampedSeats = Math.max(0, Math.min(prev.economy.seats, maxByFloor, maxByExit));
      return {
        ...prev,
        economy: {
          subtype: nextSubtype,
          seats: clampedSeats,
          abreast: nextAbreast,
        },
      };
    });
  };

  const handleToggleBusinessSubtype = (nextSubtype: BusinessSubtype) => {
    if (nextSubtype === 'lie_flat_business' && !lieFlatSupported) {
      return;
    }
    setDraft((prev) => {
      if (prev.business.subtype === nextSubtype) return prev;
      const maxAbreast = computeMaxSeatsAbreastForClass(aircraftType, nextSubtype);
      const nextAbreast = Math.max(1, Math.min(maxAbreast, prev.business.abreast));
      const spec = SEAT_CLASS_SPECS[nextSubtype];
      const others = computeOtherCabinsUsage(prev, 'business');
      const remainingFloorCm = Math.max(0, aircraftType.cabinLengthCm - others.floorCm);
      const maxRows = Math.floor(remainingFloorCm / spec.pitchCm);
      const maxByFloor = maxRows * nextAbreast;
      const maxByExit = Math.max(0, aircraftType.maxExitSeats - others.seats);
      const clampedSeats = Math.max(0, Math.min(prev.business.seats, maxByFloor, maxByExit));
      return {
        ...prev,
        business: {
          subtype: nextSubtype,
          seats: clampedSeats,
          abreast: nextAbreast,
        },
      };
    });
  };

  const floorPct = clampPct(stats.floorLengthUsedCm, aircraftType.cabinLengthCm);
  const exitPct = clampPct(stats.totalSeats, aircraftType.maxExitSeats);
  const zfwPct = clampPct(stats.zeroFuelWeightKg, aircraftType.maxZeroFuelWeightKg);

  return (
    <GameDialog
      open
      suspendedForMapPick={suspendedForMapPick}
      titleId="cabin-config-modal-title"
      testId="cabin-configurator-modal"
      maxWidthClass="max-w-4xl"
      dismissible={!isSubmitting}
      onClose={onClose}
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-5 py-3.5">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2
              id="cabin-config-modal-title"
              className="text-base font-semibold text-[var(--text-primary)]"
            >
              {t('cabin.modalTitle', {
                aircraftId: targetLabel,
                model: aircraftType.name,
              })}
            </h2>
            {isPendingMode && (
              <StatusBadge tone="warning" label={t('fleet.statusPlannedDelivery')} />
            )}
          </div>
          <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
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
          className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-3 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] disabled:opacity-50"
        >
          {t('saves.closeAction')}
        </button>
      </div>

      {/* Scrollable Body */}
      <div className="space-y-4 overflow-y-auto px-5 py-4 text-xs">
        {serverError && (
          <div
            role="alert"
            data-testid="cabin-server-error"
            className="rounded-[5px] border border-[var(--status-negative)]/65 bg-[var(--status-negative)]/15 px-3 py-2 text-xs text-[#F7C6C6]"
          >
            ✕ {serverError}
          </div>
        )}

        {isPendingMode && (
          <div
            data-testid="cabin-pending-mode-note"
            className="rounded-[5px] border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-2 text-xs text-[var(--text-primary)]"
          >
            {matchesFactoryDefault
              ? t('cabin.pendingFactoryOmitNote')
              : t('cabin.pendingOrderNote')}
          </div>
        )}

        {isRealtimeStagedOnReturn && stagingNotice && (
          <div
            data-testid="cabin-realtime-staging-banner"
            className="rounded-[5px] border border-[var(--status-warning)]/60 bg-[var(--status-warning)]/14 px-3 py-2 text-xs text-[#FDE68A]"
          >
            ▲ {stagingNotice}
          </div>
        )}

        {/* Quick Presets */}
        <div>
          <div className="mb-1.5 font-semibold text-[var(--text-secondary)]">
            {t('cabin.presetsLabel')}
          </div>
          <div className="flex flex-wrap gap-1.5" data-testid="cabin-preset-buttons">
            {CABIN_PRESET_IDS.map((presetId) => (
              <button
                key={presetId}
                type="button"
                data-testid={`cabin-preset-${presetId}`}
                onClick={() => {
                  handleApplyPreset(presetId);
                }}
                className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
              >
                {t(`cabin.presets.${presetId}`)}
              </button>
            ))}
          </div>
        </div>

        {/* 4 Commercial Cabin Classes Editor (P1-1.7) */}
        <div className="overflow-x-auto rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)]">
          <table className="w-full min-w-[640px] text-left text-xs">
            <thead className="border-b border-[var(--border-subtle)] text-[var(--text-secondary)]">
              <tr>
                <th className="px-3 py-2">{t('cabin.colSeatClass')}</th>
                <th className="px-3 py-2">{t('cabin.colSpecs')}</th>
                <th className="px-3 py-2">{t('cabin.colAbreast')}</th>
                <th className="px-3 py-2">{t('cabin.colSeats')}</th>
                <th className="px-3 py-2">{t('cabin.colRowsFloor')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-subtle)]/70">
              {visibleCabins.map((cabin) => {
                const cls = getSeatClassIdForRow(draft, cabin);
                const spec = SEAT_CLASS_SPECS[cls];
                const validAbreastOptions = getValidAbreastOptionsForClass(aircraftType, cls);
                const rowSupported =
                  cabin === 'business'
                    ? canAircraftSupportSeatClass(aircraftType, 'regional_business') ||
                      canAircraftSupportSeatClass(aircraftType, 'lie_flat_business')
                    : canAircraftSupportSeatClass(aircraftType, cls);
                const rowDisabled = !rowSupported;
                const row = draft[cabin];
                const rowsUsed = row.seats > 0 ? Math.ceil(row.seats / row.abreast) : 0;
                const classFloorCm = rowsUsed * spec.pitchCm;
                const cabinLabel = t(`cabin.commercialClasses.${cabin}`);

                return (
                  <tr
                    key={cabin}
                    data-testid={`cabin-class-row-${cabin}`}
                    className={rowDisabled ? 'opacity-55' : undefined}
                  >
                    <td className="px-3 py-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-[var(--text-primary)]">{cabinLabel}</span>
                        {cabin === 'economy' && (
                          <div
                            role="group"
                            aria-label={t('cabin.economySubtypeAria')}
                            className="inline-flex overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[10px]"
                          >
                            <button
                              type="button"
                              data-testid="cabin-subtype-slimline_economy"
                              aria-pressed={draft.economy.subtype === 'slimline_economy'}
                              disabled={rowDisabled}
                              onClick={() => {
                                handleToggleEconomySubtype('slimline_economy');
                              }}
                              className={`px-2 py-0.5 font-medium transition disabled:cursor-not-allowed disabled:opacity-40 ${
                                draft.economy.subtype === 'slimline_economy'
                                  ? 'bg-[var(--accent)] text-[#0E131A]'
                                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                              }`}
                            >
                              {t('cabin.subtypes.slimline')}
                            </button>
                            <button
                              type="button"
                              data-testid="cabin-subtype-standard_economy"
                              aria-pressed={draft.economy.subtype === 'standard_economy'}
                              disabled={rowDisabled}
                              onClick={() => {
                                handleToggleEconomySubtype('standard_economy');
                              }}
                              className={`border-l border-[var(--border-subtle)] px-2 py-0.5 font-medium transition disabled:cursor-not-allowed disabled:opacity-40 ${
                                draft.economy.subtype === 'standard_economy'
                                  ? 'bg-[var(--accent)] text-[#0E131A]'
                                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                              }`}
                            >
                              {t('cabin.subtypes.standard')}
                            </button>
                          </div>
                        )}
                        {cabin === 'business' && (
                          <div
                            role="group"
                            aria-label={t('cabin.businessSubtypeAria')}
                            className="inline-flex overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[10px]"
                          >
                            <button
                              type="button"
                              data-testid="cabin-subtype-regional_business"
                              aria-pressed={draft.business.subtype === 'regional_business'}
                              disabled={
                                !canAircraftSupportSeatClass(aircraftType, 'regional_business')
                              }
                              onClick={() => {
                                handleToggleBusinessSubtype('regional_business');
                              }}
                              className={`px-2 py-0.5 font-medium transition disabled:cursor-not-allowed disabled:opacity-40 ${
                                draft.business.subtype === 'regional_business'
                                  ? 'bg-[var(--accent)] text-[#0E131A]'
                                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                              }`}
                            >
                              {t('cabin.subtypes.regional')}
                            </button>
                            <button
                              type="button"
                              data-testid="cabin-subtype-lie_flat_business"
                              aria-pressed={draft.business.subtype === 'lie_flat_business'}
                              disabled={!lieFlatSupported}
                              title={
                                !lieFlatSupported ? t('cabin.lieFlatUnsupportedTooltip') : undefined
                              }
                              onClick={() => {
                                handleToggleBusinessSubtype('lie_flat_business');
                              }}
                              className={`border-l border-[var(--border-subtle)] px-2 py-0.5 font-medium transition disabled:cursor-not-allowed disabled:opacity-40 ${
                                draft.business.subtype === 'lie_flat_business'
                                  ? 'bg-[var(--accent)] text-[#0E131A]'
                                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                              }`}
                            >
                              {t('cabin.subtypes.lieFlat')}
                            </button>
                          </div>
                        )}
                      </div>
                      <div className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                        {rowDisabled ? (
                          <span
                            data-testid={`cabin-row-unsupported-${cabin}`}
                            className="text-[var(--status-warning)]"
                          >
                            {t('cabin.physicalWidthUnsupported', {
                              widthCm: aircraftType.cabinWidthCm,
                            })}
                          </span>
                        ) : (
                          t('cabin.installCostPerSeat', {
                            cost: formatDecimalCentsString(spec.installCostCents, locale),
                          })
                        )}
                      </div>
                    </td>

                    <td className="px-3 py-2 text-[11px] text-[var(--text-primary)] whitespace-nowrap">
                      <div>{t('cabin.pitchSpec', { pitchCm: spec.pitchCm })}</div>
                      <div className="text-[var(--text-secondary)]">
                        {t('cabin.massSpec', {
                          seatKg: spec.seatMassKg,
                          paxKg: spec.paxPlusBagMassKg,
                        })}
                      </div>
                    </td>

                    <td className="px-3 py-2 whitespace-nowrap">
                      <select
                        aria-label={t('cabin.abreastAria', {
                          seatClass: cabinLabel,
                        })}
                        data-testid={`cabin-abreast-${cabin}`}
                        disabled={rowDisabled}
                        value={row.abreast}
                        onChange={(e) => {
                          handleUpdateCabin(cabin, { abreast: Number(e.target.value) });
                        }}
                        className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-xs text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {(validAbreastOptions.length > 0 ? validAbreastOptions : [1]).map((val) => (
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
                            seatClass: cabinLabel,
                          })}
                          data-testid={`cabin-dec-${cabin}`}
                          disabled={rowDisabled}
                          onClick={() => {
                            handleUpdateCabin(cabin, {
                              seats: Math.max(0, row.seats - row.abreast),
                            });
                          }}
                          className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 font-mono text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          −{row.abreast}
                        </button>
                        <input
                          type="number"
                          min={0}
                          max={aircraftType.maxExitSeats}
                          aria-label={t('cabin.seatsAria', {
                            seatClass: cabinLabel,
                          })}
                          data-testid={`cabin-seats-${cabin}`}
                          disabled={rowDisabled}
                          value={rowDisabled ? 0 : row.seats}
                          onChange={(e) => {
                            handleUpdateCabin(cabin, { seats: Number(e.target.value) || 0 });
                          }}
                          className="w-20 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-center font-mono text-[var(--text-primary)] tabular-nums disabled:cursor-not-allowed disabled:opacity-50"
                        />
                        <button
                          type="button"
                          aria-label={t('cabin.incrementRowAria', {
                            seatClass: cabinLabel,
                          })}
                          data-testid={`cabin-inc-${cabin}`}
                          disabled={rowDisabled}
                          onClick={() => {
                            handleUpdateCabin(cabin, {
                              seats: row.seats + row.abreast,
                            });
                          }}
                          className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 font-mono text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          +{row.abreast}
                        </button>
                      </div>
                    </td>

                    <td className="px-3 py-2 font-mono text-[var(--text-secondary)] whitespace-nowrap tabular-nums">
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
          <div className="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-[var(--text-secondary)]">
                {t('cabin.gaugeFloorTitle')}
              </span>
              <span
                data-testid="cabin-gauge-floor"
                className={`font-mono font-semibold tabular-nums ${
                  stats.validFloorLength
                    ? 'text-[var(--status-positive)]'
                    : 'text-[var(--status-negative)]'
                }`}
              >
                {formatIntegerCount(stats.floorLengthUsedCm, locale)} /{' '}
                {formatIntegerCount(aircraftType.cabinLengthCm, locale)} cm ({floorPct}%)
              </span>
            </div>
            <div className="mt-2 h-2 overflow-hidden rounded-full bg-[var(--bg-surface-elevated)]">
              <div
                className={`h-full transition-all ${
                  stats.validFloorLength ? 'bg-[var(--accent)]' : 'bg-[var(--status-negative)]'
                }`}
                style={{ width: `${String(floorPct)}%` }}
              />
            </div>
          </div>

          {/* Exit Capacity Gauge */}
          <div className="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-[var(--text-secondary)]">
                {t('cabin.gaugeExitTitle')}
              </span>
              <span
                data-testid="cabin-gauge-exit"
                className={`font-mono font-semibold tabular-nums ${
                  stats.validExitLimit && stats.validMinSeats
                    ? 'text-[var(--status-positive)]'
                    : 'text-[var(--status-negative)]'
                }`}
              >
                {formatIntegerCount(stats.totalSeats, locale)} /{' '}
                {formatIntegerCount(aircraftType.maxExitSeats, locale)} ({exitPct}%)
              </span>
            </div>
            <div className="mt-2 h-2 overflow-hidden rounded-full bg-[var(--bg-surface-elevated)]">
              <div
                className={`h-full transition-all ${
                  stats.validExitLimit && stats.validMinSeats
                    ? 'bg-[var(--status-positive)]'
                    : 'bg-[var(--status-negative)]'
                }`}
                style={{ width: `${String(exitPct)}%` }}
              />
            </div>
          </div>

          {/* Mass & MZFW Breakdown Gauge */}
          <div className="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-[var(--text-secondary)]">
                {t('cabin.gaugeMassTitle')}
              </span>
              <span
                data-testid="cabin-gauge-zfw"
                className={`font-mono font-semibold tabular-nums ${
                  stats.validMzfw
                    ? 'text-[var(--status-positive)]'
                    : 'text-[var(--status-negative)]'
                }`}
              >
                {formatIntegerCount(stats.zeroFuelWeightKg, locale)} /{' '}
                {formatIntegerCount(aircraftType.maxZeroFuelWeightKg, locale)} kg ({zfwPct}%)
              </span>
            </div>
            <div className="mt-2 h-2 overflow-hidden rounded-full bg-[var(--bg-surface-elevated)]">
              <div
                className={`h-full transition-all ${
                  stats.validMzfw ? 'bg-[var(--status-warning)]' : 'bg-[var(--status-negative)]'
                }`}
                style={{ width: `${String(zfwPct)}%` }}
              />
            </div>
            <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-[var(--text-secondary)]">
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
                className="mt-2 rounded-[4px] border border-[var(--status-negative)]/60 bg-[var(--status-negative)]/12 px-2.5 py-1.5 text-[11px] text-[#F4B6B6]"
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
          <div className="space-y-2 rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-[var(--text-secondary)]">
                {t('cabin.gaugeRangeTitle')}
              </span>
              <span
                data-testid="cabin-range-preview"
                className="font-mono font-semibold text-[var(--accent)] tabular-nums"
              >
                {seaLevelEnvelope && seaLevelEnvelope.allowed
                  ? formatDistanceKm(seaLevelEnvelope.maxAllowedDistanceMeters, locale)
                  : '—'}
              </span>
            </div>
            <div className="text-[11px] text-[var(--text-secondary)]">
              {t('cabin.factoryRangeComparison', {
                factoryRange: formatDistanceKm(aircraftType.rangeMeters, locale),
              })}
            </div>
            <div className="flex items-center justify-between border-t border-[var(--border-subtle)] pt-2">
              <span className="font-medium text-[var(--text-secondary)]">
                {t('cabin.refitCostLabel')}
              </span>
              <span
                data-testid="cabin-refit-cost"
                className={`font-mono text-sm font-semibold tabular-nums ${
                  refitCostCents > effectiveCashCentsBig
                    ? 'text-[var(--status-negative)]'
                    : 'text-[var(--status-positive)]'
                }`}
              >
                {formatDecimalCentsString(refitCostCents, locale)}
              </span>
            </div>
            <div className="flex items-center justify-between text-[11px] text-[var(--text-secondary)]">
              <span>{t('cabin.availableCashLabel')}</span>
              <span data-testid="cabin-available-cash" className="font-mono tabular-nums">
                {formatDecimalCentsString(effectiveCashCentsBig, locale)}
              </span>
            </div>
          </div>
        </div>

        {disabledReason && (
          <div
            data-testid="cabin-submit-disabled-reason"
            className="rounded-[5px] border border-[var(--status-warning)]/55 bg-[var(--status-warning)]/12 px-3 py-2 text-xs text-[#EDD49F]"
          >
            <StatusBadge tone="warning" label={t('cabin.cannotSubmitBadge')} />{' '}
            <span className="ml-1.5">{disabledReason}</span>
          </div>
        )}
      </div>

      {/* Footer */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-5 py-3">
        <p className="text-[11px] text-[var(--text-secondary)]">
          {isPendingMode
            ? t('cabin.pendingTimingHint')
            : isRealtimeStagedOnReturn
              ? (stagingNotice ?? t('realtime.cabin.stagedTimingHint'))
              : isRealtime
                ? t('realtime.cabin.immediateTimingHint')
                : t('cabin.queuedTimingHint')}
        </p>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={isSubmitting}
            onClick={onClose}
            className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] disabled:opacity-50"
          >
            {t('saves.cancelAction')}
          </button>
          <button
            type="button"
            data-testid="cabin-submit-btn"
            disabled={isSubmitting || disabledReason !== null}
            onClick={() => {
              if (!draftPurchaseLabel && isUnchanged) {
                onClose();
                return;
              }
              void onSubmit(draftConfig);
            }}
            className="at-accent-btn rounded-[4px] px-4 py-1.5 text-xs font-semibold disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isSubmitting
              ? t('cabin.submitting')
              : draftPurchaseLabel
                ? t('cabin.applyDraftAction')
                : isPendingMode
                  ? t('cabin.amendPendingAction')
                  : isRealtimeStagedOnReturn
                    ? t('realtime.cabin.stageRefitAction')
                    : isRealtime
                      ? t('realtime.cabin.applyImmediateAction')
                      : t('cabin.submitAction')}
          </button>
        </div>
      </div>
    </GameDialog>
  );
}
