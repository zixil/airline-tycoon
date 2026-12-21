import {
  CABIN_CLASS4_ORDER,
  type AircraftCabinConfig,
  type AircraftTypeFixture,
  type AirportFixture,
  type CabinClass4,
  type CabinFaresBigIntCents,
  type CabinFaresCents,
  type CabinFaresCentsString,
  type CabinLayoutSection,
  type PlateauCategory,
  type SeatClassId,
} from '../contracts/core.js';

export const PLATEAU_ELEVATION_METERS = 1_524;
export const HIGH_PLATEAU_ELEVATION_METERS = 2_438;

export function isHighPlateauAirport(
  airport: Pick<AirportFixture, 'elevationMeters'> & {
    readonly plateauCategory?: PlateauCategory | undefined;
  },
): boolean {
  return (
    airport.plateauCategory === 'high_plateau' ||
    airport.elevationMeters >= HIGH_PLATEAU_ELEVATION_METERS
  );
}

export function isAircraftHighPlateauUncertifiedForAirport(
  airport: Pick<AirportFixture, 'elevationMeters'> & {
    readonly plateauCategory?: PlateauCategory | undefined;
  },
  aircraft: Pick<AircraftTypeFixture, 'breguetRangeKm' | 'highPlateauCertified'>,
): boolean {
  if (!isHighPlateauAirport(airport)) {
    return false;
  }
  if (aircraft.breguetRangeKm === undefined) {
    return false;
  }
  return aircraft.highPlateauCertified !== true;
}
import { expNegWeight, isqrtBigInt, lnScaled12 } from '../math/lut.js';
import {
  WEIGHT_SCALE_BIGINT,
  asCostFixed,
  divRoundHalfAwayFromZero,
} from '../units/index.js';

export type SeatCabinBucket = 'economy' | 'premium_economy' | 'business' | 'first';

export interface SeatClassSpec {
  readonly id: SeatClassId;
  readonly cabinBucket: SeatCabinBucket;
  readonly seatMassKg: number;
  readonly paxPlusBagMassKg: number;
  readonly pitchCm: number;
  readonly lateralEnvelopeCm: number;
  readonly comfortMultiplierBps: number;
  readonly installCostCents: bigint;
}

export const SEAT_CLASS_ORDER: readonly SeatClassId[] = [
  'slimline_economy',
  'standard_economy',
  'premium_economy',
  'regional_business',
  'lie_flat_business',
  'first_suite',
] as const;

export const SEAT_CLASS_SPECS: Readonly<Record<SeatClassId, SeatClassSpec>> = Object.freeze({
  slimline_economy: Object.freeze({
    id: 'slimline_economy',
    cabinBucket: 'economy',
    seatMassKg: 11,
    paxPlusBagMassKg: 94,
    pitchCm: 72,
    lateralEnvelopeCm: 47,
    comfortMultiplierBps: 9300,
    installCostCents: 450_000n,
  }),
  standard_economy: Object.freeze({
    id: 'standard_economy',
    cabinBucket: 'economy',
    seatMassKg: 15,
    paxPlusBagMassKg: 100,
    pitchCm: 79,
    lateralEnvelopeCm: 50,
    comfortMultiplierBps: 10000,
    installCostCents: 600_000n,
  }),
  premium_economy: Object.freeze({
    id: 'premium_economy',
    cabinBucket: 'premium_economy',
    seatMassKg: 26,
    paxPlusBagMassKg: 108,
    pitchCm: 97,
    lateralEnvelopeCm: 56,
    comfortMultiplierBps: 11600,
    installCostCents: 1_400_000n,
  }),
  regional_business: Object.freeze({
    id: 'regional_business',
    cabinBucket: 'business',
    seatMassKg: 46,
    paxPlusBagMassKg: 115,
    pitchCm: 114,
    lateralEnvelopeCm: 63,
    comfortMultiplierBps: 13500,
    installCostCents: 2_800_000n,
  }),
  lie_flat_business: Object.freeze({
    id: 'lie_flat_business',
    cabinBucket: 'business',
    seatMassKg: 85,
    paxPlusBagMassKg: 118,
    pitchCm: 152,
    lateralEnvelopeCm: 78,
    comfortMultiplierBps: 16500,
    installCostCents: 6_500_000n,
  }),
  first_suite: Object.freeze({
    id: 'first_suite',
    cabinBucket: 'first',
    seatMassKg: 145,
    paxPlusBagMassKg: 126,
    pitchCm: 208,
    lateralEnvelopeCm: 102,
    comfortMultiplierBps: 20500,
    installCostCents: 13_500_000n,
  }),
});

/** Seat removal labor in cents per removed seat ($1,000). */
export const CABIN_REFIT_REMOVAL_LABOR_CENTS = 100_000n;
/** Seat re-track labor in cents per retained seat when abreast changes ($500). */
export const CABIN_REFIT_RETRACK_LABOR_CENTS = 50_000n;

export type RealPhysicsAircraftType = AircraftTypeFixture & {
  readonly maxExitSeats: number;
  readonly takeoffRunwayMtowSlMeters: number;
  readonly landingRunwayMlwSlMeters: number;
  readonly bareEmptyWeightKg: number;
  readonly operatingEmptyWeightKg: number;
  readonly maxZeroFuelWeightKg: number;
  readonly maxLandingWeightKg: number;
  readonly maxTakeoffWeightKg: number;
  readonly maxFuelCapacityKg: number;
  readonly cabinLengthCm: number;
  readonly cabinWidthCm: number;
  readonly aisleCount: number;
  readonly standardEconomyAbreast: number;
  readonly maxEconomyAbreast: number;
  readonly breguetRangeKm: number;
  readonly taxiFuelKg: number;
  readonly climbFuelFractionPpm: number;
  readonly landingFuelFractionPpm: number;
  readonly reserveFuelFractionPpm: number;
  readonly watFlatRatedAltitudeMeters: number;
  readonly watClimbWeightLossPpmPerMeter: number;
};

/**
 * Type guard identifying aircraft types with full deterministic cabin-weight, Breguet-fuel,
 * and runway-elevation physics. Legacy synthetic catalogs (`catalog-m0-v1`, `catalog-mvp-100-v1`)
 * omit `breguetRangeKm` and fall back to exact legacy linear rules.
 */
export function hasRealAircraftPhysics(
  aircraft: AircraftTypeFixture,
): aircraft is RealPhysicsAircraftType {
  return (
    aircraft.breguetRangeKm !== undefined &&
    aircraft.maxExitSeats !== undefined &&
    aircraft.takeoffRunwayMtowSlMeters !== undefined &&
    aircraft.landingRunwayMlwSlMeters !== undefined &&
    aircraft.bareEmptyWeightKg !== undefined &&
    aircraft.operatingEmptyWeightKg !== undefined &&
    aircraft.maxZeroFuelWeightKg !== undefined &&
    aircraft.maxLandingWeightKg !== undefined &&
    aircraft.maxTakeoffWeightKg !== undefined &&
    aircraft.maxFuelCapacityKg !== undefined &&
    aircraft.cabinLengthCm !== undefined &&
    aircraft.cabinWidthCm !== undefined &&
    aircraft.aisleCount !== undefined &&
    aircraft.standardEconomyAbreast !== undefined &&
    aircraft.maxEconomyAbreast !== undefined &&
    aircraft.taxiFuelKg !== undefined &&
    aircraft.climbFuelFractionPpm !== undefined &&
    aircraft.landingFuelFractionPpm !== undefined &&
    aircraft.reserveFuelFractionPpm !== undefined &&
    aircraft.watFlatRatedAltitudeMeters !== undefined &&
    aircraft.watClimbWeightLossPpmPerMeter !== undefined
  );
}

export interface CabinGeometryAircraftSpec {
  readonly cabinWidthCm: number;
  readonly aisleCount: number;
  readonly standardEconomyAbreast: number;
  readonly maxEconomyAbreast: number;
}

/**
 * Returns the physical valid seats-abreast options `[1 .. maxAbreast]` for a given seat class
 * and fuselage geometry, returning `[]` when the fuselage width minus minimum aisle width cannot
 * physically fit even 1 seat abreast of that seat class.
 */
export function getValidAbreastOptionsForClass(
  aircraft: CabinGeometryAircraftSpec,
  seatClassId: SeatClassId,
): readonly number[] {
  const seatSpec = SEAT_CLASS_SPECS[seatClassId];
  let rawMax: number;
  if (seatClassId === 'slimline_economy') {
    rawMax = aircraft.maxEconomyAbreast;
  } else if (seatClassId === 'standard_economy') {
    rawMax = aircraft.standardEconomyAbreast;
  } else {
    const minAisleCm = aircraft.cabinWidthCm < 200 ? 34 : aircraft.aisleCount === 2 ? 88 : 46;
    const usableWidthCm = aircraft.cabinWidthCm - minAisleCm;
    rawMax = Math.min(
      aircraft.maxEconomyAbreast,
      Math.floor(usableWidthCm / seatSpec.lateralEnvelopeCm),
    );
  }
  if (!Number.isFinite(rawMax) || rawMax < 1) {
    return [];
  }
  return Array.from({ length: Math.trunc(rawMax) }, (_, idx) => idx + 1);
}

/**
 * Computes maximum allowed seats abreast for a given seat class and fuselage geometry.
 */
export function computeMaxSeatsAbreastForClass(
  aircraft: CabinGeometryAircraftSpec,
  seatClassId: SeatClassId,
): number {
  const validOptions = getValidAbreastOptionsForClass(aircraft, seatClassId);
  if (validOptions.length > 0) {
    return validOptions[validOptions.length - 1] ?? 1;
  }
  return 1;
}

/**
 * Builds the canonical default `AircraftCabinConfig` for a real-physics aircraft type,
 * with explicit `abreast` resolved on every non-zero section ordered by `SEAT_CLASS_ORDER`.
 */
export function getDefaultAircraftCabinConfig(
  aircraft: RealPhysicsAircraftType,
): AircraftCabinConfig {
  const sections: CabinLayoutSection[] = [];
  if (aircraft.defaultCabinLayout) {
    for (const seatClassId of SEAT_CLASS_ORDER) {
      const count = aircraft.defaultCabinLayout[seatClassId];
      if (count > 0) {
        sections.push({
          seatClassId,
          seats: count,
          abreast: computeMaxSeatsAbreastForClass(aircraft, seatClassId),
        });
      }
    }
  }
  if (sections.length === 0) {
    sections.push({
      seatClassId: 'standard_economy',
      seats: aircraft.economySeats,
      abreast: computeMaxSeatsAbreastForClass(aircraft, 'standard_economy'),
    });
  }
  return { sections };
}

/**
 * Resolves an aircraft's effective cabin configuration: custom `cabinConfig` if set,
 * otherwise `getDefaultAircraftCabinConfig(aircraftType)`.
 */
export function resolveAircraftCabinConfig(
  aircraftType: RealPhysicsAircraftType,
  cabinConfig?: AircraftCabinConfig,
): AircraftCabinConfig {
  if (!cabinConfig) {
    return getDefaultAircraftCabinConfig(aircraftType);
  }
  const byClass = new Map<SeatClassId, CabinLayoutSection>();
  for (const sec of cabinConfig.sections) {
    if (sec.seats <= 0) continue;
    byClass.set(sec.seatClassId, {
      seatClassId: sec.seatClassId,
      seats: sec.seats,
      abreast: sec.abreast ?? computeMaxSeatsAbreastForClass(aircraftType, sec.seatClassId),
    });
  }
  const sections: CabinLayoutSection[] = [];
  for (const seatClassId of SEAT_CLASS_ORDER) {
    const found = byClass.get(seatClassId);
    if (found) {
      sections.push(found);
    }
  }
  return { sections };
}

/**
 * Returns total configured passenger seats for an aircraft instance (or `aircraftType.economySeats` when unconfigured).
 */
export function getAircraftConfiguredSeats(
  aircraftType: Pick<AircraftTypeFixture, 'economySeats'>,
  cabinConfig?: AircraftCabinConfig,
): number {
  if (!cabinConfig || cabinConfig.sections.length === 0) {
    return aircraftType.economySeats;
  }
  let total = 0;
  for (const sec of cabinConfig.sections) {
    total += sec.seats;
  }
  return total > 0 ? total : aircraftType.economySeats;
}

/**
 * Resolves effective bookable/manifestable seat capacity for a leg given an aircraft's configured seats
 * and optional route-level passenger boarding cap (`maxBoardedPassengers`).
 */
export function resolveEffectiveLegSeatCapacity(
  aircraftType: Pick<AircraftTypeFixture, 'economySeats'>,
  cabinConfig?: AircraftCabinConfig,
  maxBoardedPassengers?: number | null,
): number {
  const configuredSeats = getAircraftConfiguredSeats(aircraftType, cabinConfig);
  if (maxBoardedPassengers === undefined || maxBoardedPassengers === null) {
    return configuredSeats;
  }
  return Math.min(configuredSeats, maxBoardedPassengers);
}

/**
 * Checks whether two cabin configurations are canonically identical (same classes, seat counts,
 * and resolved `abreast` values).
 */
export function areCabinConfigsEqual(
  aircraftType: RealPhysicsAircraftType,
  prevConfig: AircraftCabinConfig,
  nextConfig: AircraftCabinConfig,
): boolean {
  const normA = resolveAircraftCabinConfig(aircraftType, prevConfig);
  const normB = resolveAircraftCabinConfig(aircraftType, nextConfig);
  if (normA.sections.length !== normB.sections.length) {
    return false;
  }
  for (let i = 0; i < normA.sections.length; i += 1) {
    const a = normA.sections[i];
    const b = normB.sections[i];
    if (!a || !b || a.seatClassId !== b.seatClassId || a.seats !== b.seats || a.abreast !== b.abreast) {
      return false;
    }
  }
  return true;
}

/**
 * Plan-compiler guard (ADR 0012): returns `true` iff `ReconfigureAircraftCabin` should be emitted
 * in a `CommandBatch` — i.e., `targetCabinConfig` is present, `hasRealAircraftPhysics(aircraftType)`
 * holds, and `targetCabinConfig` differs canonically from the effective current/default cabin layout.
 */
export function shouldEmitCabinReconfiguration(
  aircraftType: AircraftTypeFixture,
  targetCabinConfig: AircraftCabinConfig | undefined,
  currentCabinConfig?: AircraftCabinConfig,
): boolean {
  if (!targetCabinConfig || !hasRealAircraftPhysics(aircraftType)) {
    return false;
  }
  const baseline = resolveAircraftCabinConfig(aircraftType, currentCabinConfig);
  return !areCabinConfigsEqual(aircraftType, baseline, targetCabinConfig);
}

/**
 * Computes deterministic cabin refit cost in integer cents:
 * - Per-class seat install cost on `max(0, nextSeats - prevSeats)`
 * - Removal labor (`100_000n` cents = $1,000) on `max(0, prevSeats - nextSeats)`
 * - Re-track labor (`50_000n` cents = $500) on `min(prevSeats, nextSeats)` when a class's `abreast` changes.
 */
export function computeCabinRefitCostCents(
  prevConfig: AircraftCabinConfig,
  nextConfig: AircraftCabinConfig,
  aircraft?: CabinGeometryAircraftSpec,
): bigint {
  const prevByClass = new Map<SeatClassId, CabinLayoutSection>();
  const nextByClass = new Map<SeatClassId, CabinLayoutSection>();
  for (const sec of prevConfig.sections) {
    if (sec.seats > 0) prevByClass.set(sec.seatClassId, sec);
  }
  for (const sec of nextConfig.sections) {
    if (sec.seats > 0) nextByClass.set(sec.seatClassId, sec);
  }

  let totalCents = 0n;
  for (const seatClassId of SEAT_CLASS_ORDER) {
    const prev = prevByClass.get(seatClassId);
    const next = nextByClass.get(seatClassId);
    const prevSeats = prev?.seats ?? 0;
    const nextSeats = next?.seats ?? 0;
    if (prevSeats === 0 && nextSeats === 0) {
      continue;
    }

    const spec = SEAT_CLASS_SPECS[seatClassId];
    const added = Math.max(0, nextSeats - prevSeats);
    const removed = Math.max(0, prevSeats - nextSeats);
    const retained = Math.min(prevSeats, nextSeats);

    if (added > 0) {
      totalCents += BigInt(added) * spec.installCostCents;
    }
    if (removed > 0) {
      totalCents += BigInt(removed) * CABIN_REFIT_REMOVAL_LABOR_CENTS;
    }
    if (retained > 0) {
      const defaultAbreast = aircraft ? computeMaxSeatsAbreastForClass(aircraft, seatClassId) : undefined;
      const prevAbreast = prev?.abreast ?? defaultAbreast;
      const nextAbreast = next?.abreast ?? defaultAbreast;
      if (prevAbreast !== nextAbreast) {
        totalCents += BigInt(retained) * CABIN_REFIT_RETRACK_LABOR_CENTS;
      }
    }
  }

  return totalCents;
}

export interface CabinSectionEvaluationInput {
  readonly seatClassId: SeatClassId;
  readonly seats: number;
  readonly abreast?: number | undefined;
  readonly boardedPax?: number | undefined;
}

export interface ConfiguredCabinStats {
  readonly totalSeats: number;
  readonly totalBoardedPax: number;
  readonly seatFixtureMassKg: number;
  readonly fullCabinPaxMassKg: number;
  readonly boardedPaxMassKg: number;
  readonly configuredOewKg: number;
  readonly zeroFuelWeightKg: number;
  readonly floorLengthUsedCm: number;
  readonly valid: boolean;
  readonly validMinSeats: boolean;
  readonly validAbreast: boolean;
  readonly validExitLimit: boolean;
  readonly validFloorLength: boolean;
  readonly validMzfw: boolean;
}

/**
 * Evaluates configured Operating Empty Weight (OEW), floor-length/abreast/exit validity,
 * and Zero-Fuel Weight (ZFW) for any cabin configuration.
 *
 * When `aggregateBoardedPax` is supplied, computes exact proportional cabin-mix integer ceiling:
 * `boardedPax <= 0 ? 0 : floor((boardedPax * fullCabinPaxMassKg + totalSeats - 1) / totalSeats)`.
 * When `aggregateBoardedPax` is omitted, honors per-section `boardedPax` (defaulting each section to full seats).
 */
export function computeConfiguredCabinStats(
  aircraft: RealPhysicsAircraftType,
  layoutSections: readonly CabinSectionEvaluationInput[],
  aggregateBoardedPax?: number,
): ConfiguredCabinStats {
  let seatFixtureMassKg = 0;
  let fullCabinPaxMassKg = 0;
  let perSectionBoardedPaxMassKg = 0;
  let floorLengthUsedCm = 0;
  let totalSeats = 0;
  let perSectionBoardedPax = 0;
  let validAbreast = true;
  const seenClasses = new Set<SeatClassId>();

  for (const sec of layoutSections) {
    if (seenClasses.has(sec.seatClassId)) {
      validAbreast = false;
    }
    seenClasses.add(sec.seatClassId);

    const count = Number.isSafeInteger(sec.seats) ? Math.max(0, sec.seats) : 0;
    if (count === 0) continue;

    const spec = SEAT_CLASS_SPECS[sec.seatClassId];
    const maxAbreast = computeMaxSeatsAbreastForClass(aircraft, sec.seatClassId);

    let effectiveAbreast: number;
    if (sec.abreast !== undefined) {
      if (!Number.isSafeInteger(sec.abreast) || sec.abreast < 1 || sec.abreast > maxAbreast) {
        validAbreast = false;
        effectiveAbreast = Math.max(1, Math.min(maxAbreast, Math.trunc(sec.abreast || 1)));
      } else {
        effectiveAbreast = sec.abreast;
      }
    } else {
      effectiveAbreast = maxAbreast;
    }

    const rows = Math.floor((count + effectiveAbreast - 1) / effectiveAbreast);
    const secBoarded =
      sec.boardedPax === undefined
        ? count
        : Math.max(0, Math.min(count, Math.trunc(sec.boardedPax)));

    totalSeats += count;
    perSectionBoardedPax += secBoarded;
    seatFixtureMassKg += count * spec.seatMassKg;
    fullCabinPaxMassKg += count * spec.paxPlusBagMassKg;
    perSectionBoardedPaxMassKg += secBoarded * spec.paxPlusBagMassKg;
    floorLengthUsedCm += rows * spec.pitchCm;
  }

  let totalBoardedPax: number;
  let boardedPaxMassKg: number;
  if (aggregateBoardedPax !== undefined) {
    const clampedBoarded =
      totalSeats <= 0 ? 0 : Math.max(0, Math.min(totalSeats, Math.trunc(aggregateBoardedPax)));
    totalBoardedPax = clampedBoarded;
    boardedPaxMassKg =
      clampedBoarded <= 0
        ? 0
        : Number(
            (BigInt(clampedBoarded) * BigInt(fullCabinPaxMassKg) + BigInt(totalSeats) - 1n) /
              BigInt(totalSeats),
          );
  } else {
    totalBoardedPax = perSectionBoardedPax;
    boardedPaxMassKg = perSectionBoardedPaxMassKg;
  }

  const configuredOewKg = aircraft.bareEmptyWeightKg + seatFixtureMassKg;
  const zeroFuelWeightKg = configuredOewKg + boardedPaxMassKg;
  const validMinSeats = totalSeats >= 1;
  const validExitLimit = totalSeats <= aircraft.maxExitSeats;
  const validFloorLength = floorLengthUsedCm <= aircraft.cabinLengthCm;
  const validMzfw = zeroFuelWeightKg <= aircraft.maxZeroFuelWeightKg;

  return {
    totalSeats,
    totalBoardedPax,
    seatFixtureMassKg,
    fullCabinPaxMassKg,
    boardedPaxMassKg,
    configuredOewKg,
    zeroFuelWeightKg,
    floorLengthUsedCm,
    valid: validMinSeats && validAbreast && validExitLimit && validFloorLength && validMzfw,
    validMinSeats,
    validAbreast,
    validExitLimit,
    validFloorLength,
    validMzfw,
  };
}

const ELEV_SCALE = 1_000_000_000n; // 10^9: exact integer representation of quadratic elevation multipliers
const PPM_SCALE = 1_000_000n;

function ceilDivBigInt(numerator: bigint, denominator: bigint): bigint {
  if (numerator <= 0n) return 0n;
  return (numerator + denominator - 1n) / denominator;
}

/**
 * Exact fixed-point takeoff elevation multiplier K_to(h) at scale 10^9:
 * K_to(h) = 1 + 0.23 * (h / 1000) + 0.025 * (h / 1000)^2
 *         = (10^9 + 230_000 * h + 25 * h^2) / 10^9 (exact integer coefficients).
 */
export function computeTakeoffElevationMultiplierNano(elevationMeters: number): bigint {
  const h = BigInt(Math.max(0, Math.trunc(elevationMeters)));
  return ELEV_SCALE + 230_000n * h + 25n * h * h;
}

/**
 * Exact fixed-point landing elevation multiplier K_ldg(h) at scale 10^9:
 * K_ldg(h) = 1 + 0.14 * (h / 1000) + 0.012 * (h / 1000)^2
 *          = (10^9 + 140_000 * h + 12 * h^2) / 10^9 (exact integer coefficients).
 */
export function computeLandingElevationMultiplierNano(elevationMeters: number): bigint {
  const h = BigInt(Math.max(0, Math.trunc(elevationMeters)));
  return ELEV_SCALE + 140_000n * h + 12n * h * h;
}

export interface RequiredRunwayMetersResult {
  readonly requiredTakeoffRunwayMeters: number;
  readonly requiredLandingRunwayMeters: number;
}

/**
 * Deterministic integer required takeoff & landing runway lengths for a specific TOW, LW,
 * and origin/destination airport elevations.
 */
export function computeRequiredRunwayMeters(
  aircraft: Pick<
    RealPhysicsAircraftType,
    'maxTakeoffWeightKg' | 'maxLandingWeightKg' | 'takeoffRunwayMtowSlMeters' | 'landingRunwayMlwSlMeters'
  >,
  takeoffWeightKg: number,
  landingWeightKg: number,
  originElevationMeters = 0,
  destElevationMeters = 0,
): RequiredRunwayMetersResult {
  const mtowBig = BigInt(aircraft.maxTakeoffWeightKg);
  const mlwBig = BigInt(aircraft.maxLandingWeightKg);

  // Clamp ratios to [0.40, 1.25] at PPM_SCALE (10^6)
  const rawTowRatioPpm = (BigInt(Math.max(0, Math.trunc(takeoffWeightKg))) * PPM_SCALE) / mtowBig;
  const towRatioPpm =
    rawTowRatioPpm < 400_000n ? 400_000n : rawTowRatioPpm > 1_250_000n ? 1_250_000n : rawTowRatioPpm;

  const rawLwRatioPpm = (BigInt(Math.max(0, Math.trunc(landingWeightKg))) * PPM_SCALE) / mlwBig;
  const lwRatioPpm =
    rawLwRatioPpm < 400_000n ? 400_000n : rawLwRatioPpm > 1_250_000n ? 1_250_000n : rawLwRatioPpm;

  // (0.15 + 0.85 * towRatio^2) at 10^14 = 15 * 10^12 + 85 * towRatioPpm^2
  const toWeightFactor14 = 15_000_000_000_000n + 85n * towRatioPpm * towRatioPpm;
  const kToNano = computeTakeoffElevationMultiplierNano(originElevationMeters);
  const requiredTakeoffRunwayMeters = Number(
    ceilDivBigInt(
      BigInt(aircraft.takeoffRunwayMtowSlMeters) * toWeightFactor14 * kToNano,
      100_000_000_000_000n * ELEV_SCALE,
    ),
  );

  // (0.35 + 0.65 * lwRatio) at 10^8 = 35 * 10^6 + 65 * lwRatioPpm
  const ldgWeightFactor8 = 35_000_000n + 65n * lwRatioPpm;
  const kLdgNano = computeLandingElevationMultiplierNano(destElevationMeters);
  const requiredLandingRunwayMeters = Number(
    ceilDivBigInt(
      BigInt(aircraft.landingRunwayMlwSlMeters) * ldgWeightFactor8 * kLdgNano,
      100_000_000n * ELEV_SCALE,
    ),
  );

  return { requiredTakeoffRunwayMeters, requiredLandingRunwayMeters };
}

export type FlightEnvelopeRejectionReason =
  | 'high_plateau_uncertified'
  | 'mzfw_exceeded'
  | 'mlw_or_dest_runway_exceeded'
  | 'mtow_or_origin_runway_exceeded';

export type MtowGoverningLimit = 'structural' | 'origin_runway' | 'wat_climb';
export type MlwGoverningLimit = 'structural' | 'dest_runway';

export type AllowedFlightEnvelopeResult =
  | {
      readonly allowed: true;
      readonly effectiveMtowKg: number;
      readonly effectiveMlwKg: number;
      readonly mtowRunwayKg: number;
      readonly mtowWatClimbKg: number;
      readonly mtowGoverningLimit: MtowGoverningLimit;
      readonly mlwRunwayKg: number;
      readonly mlwGoverningLimit: MlwGoverningLimit;
      readonly maxBrakeReleaseTowKg: number;
      readonly plannedLandingWeightKg: number;
      readonly reserveFuelKg: number;
      readonly maxAllowedDistanceMeters: number;
    }
  | {
      readonly allowed: false;
      readonly reason: FlightEnvelopeRejectionReason;
      readonly constrainedEndpoint?: 'origin' | 'destination';
      readonly effectiveMtowKg?: number;
      readonly effectiveMlwKg?: number;
      readonly mtowRunwayKg?: number;
      readonly mtowWatClimbKg?: number;
      readonly mtowGoverningLimit?: MtowGoverningLimit;
      readonly mlwRunwayKg?: number;
      readonly mlwGoverningLimit?: MlwGoverningLimit;
      readonly plannedLandingWeightKg?: number;
      readonly reserveFuelKg?: number;
      readonly maxAllowedDistanceMeters: 0;
    };

export type AirportRunwayElevationSpec = Pick<
  AirportFixture,
  'elevationMeters' | 'longestRunwayMeters'
> & {
  readonly plateauCategory?: PlateauCategory | undefined;
};

/**
 * Computes effective MTOW, effective MLW, and closed-form Breguet `maxAllowedDistanceMeters`
 * given Zero-Fuel Weight (from cabin seats + capped/boarded passengers) and origin/destination airports.
 * Pure deterministic integer/BigInt + `lnScaled12` + `isqrtBigInt` (zero `Math.log`/`Math.sqrt`).
 */
export function computeAllowedFlightEnvelope(
  aircraft: RealPhysicsAircraftType,
  zeroFuelWeightKg: number,
  originAirport: AirportRunwayElevationSpec = { elevationMeters: 0, longestRunwayMeters: 99_999 },
  destAirport: AirportRunwayElevationSpec = { elevationMeters: 0, longestRunwayMeters: 99_999 },
): AllowedFlightEnvelopeResult {
  if (isAircraftHighPlateauUncertifiedForAirport(originAirport, aircraft)) {
    return {
      allowed: false,
      reason: 'high_plateau_uncertified',
      constrainedEndpoint: 'origin',
      maxAllowedDistanceMeters: 0,
    };
  }
  if (isAircraftHighPlateauUncertifiedForAirport(destAirport, aircraft)) {
    return {
      allowed: false,
      reason: 'high_plateau_uncertified',
      constrainedEndpoint: 'destination',
      maxAllowedDistanceMeters: 0,
    };
  }

  const zfwInt = Math.trunc(zeroFuelWeightKg);
  if (zfwInt > aircraft.maxZeroFuelWeightKg) {
    return { allowed: false, reason: 'mzfw_exceeded', maxAllowedDistanceMeters: 0 };
  }
  const zfwBig = BigInt(Math.max(1, zfwInt));

  const origElev = Math.max(0, originAirport.elevationMeters);
  const destElev = Math.max(0, destAirport.elevationMeters);
  const origRunway = Math.max(0, originAirport.longestRunwayMeters);
  const destRunway = Math.max(0, destAirport.longestRunwayMeters);

  // Destination runway-limited & structural MLW
  const kLdgNano = computeLandingElevationMultiplierNano(destElev);
  const baseLdgScaled = BigInt(aircraft.landingRunwayMlwSlMeters) * kLdgNano; // meters * 10^9
  const availDestScaled = BigInt(destRunway) * ELEV_SCALE;
  let mlwRunwayKg: bigint;
  if (availDestScaled >= baseLdgScaled) {
    mlwRunwayKg = BigInt(aircraft.maxLandingWeightKg);
  } else if (availDestScaled * 100n <= baseLdgScaled * 35n) {
    mlwRunwayKg = 0n;
  } else {
    mlwRunwayKg =
      (BigInt(aircraft.maxLandingWeightKg) * (100n * availDestScaled - 35n * baseLdgScaled)) /
      (65n * baseLdgScaled);
  }
  const mlwBig = BigInt(aircraft.maxLandingWeightKg);
  const effectiveMlwBig = mlwRunwayKg < mlwBig ? mlwRunwayKg : mlwBig;
  const mlwGoverningLimit: MlwGoverningLimit =
    effectiveMlwBig < mlwBig ? 'dest_runway' : 'structural';

  const reserveFuelBig = ceilDivBigInt(zfwBig * BigInt(aircraft.reserveFuelFractionPpm), PPM_SCALE);
  const plannedLandingWeightBig = zfwBig + reserveFuelBig;
  if (plannedLandingWeightBig > effectiveMlwBig) {
    return {
      allowed: false,
      reason: 'mlw_or_dest_runway_exceeded',
      effectiveMlwKg: Number(effectiveMlwBig),
      mlwRunwayKg: Number(mlwRunwayKg),
      mlwGoverningLimit,
      plannedLandingWeightKg: Number(plannedLandingWeightBig),
      reserveFuelKg: Number(reserveFuelBig),
      maxAllowedDistanceMeters: 0,
    };
  }

  // Origin runway-limited, WAT climb-limited, and structural MTOW
  const kToNano = computeTakeoffElevationMultiplierNano(origElev);
  const baseToScaled = BigInt(aircraft.takeoffRunwayMtowSlMeters) * kToNano; // meters * 10^9
  const availOrigScaled = BigInt(origRunway) * ELEV_SCALE;
  const mtowBig = BigInt(aircraft.maxTakeoffWeightKg);
  let mtowRunwayKg: bigint;
  if (availOrigScaled >= baseToScaled) {
    mtowRunwayKg = mtowBig;
  } else if (availOrigScaled * 100n <= baseToScaled * 15n) {
    mtowRunwayKg = 0n;
  } else {
    // Exact floor(MTOW * sqrt((avail/base - 0.15) / 0.85)) via floor(sqrt(floor(X))) === floor(sqrt(X))
    const radicand =
      (mtowBig * mtowBig * (100n * availOrigScaled - 15n * baseToScaled)) / (85n * baseToScaled);
    mtowRunwayKg = isqrtBigInt(radicand);
  }

  const excessWatAlt = Math.max(0, origElev - aircraft.watFlatRatedAltitudeMeters);
  const watPenaltyPpm = BigInt(excessWatAlt) * BigInt(aircraft.watClimbWeightLossPpmPerMeter);
  const watFactorPpm = watPenaltyPpm >= 550_000n ? 450_000n : PPM_SCALE - watPenaltyPpm;
  const mtowWatClimbKg = (mtowBig * watFactorPpm) / PPM_SCALE;

  let effectiveMtowBig = mtowBig;
  if (mtowRunwayKg < effectiveMtowBig) effectiveMtowBig = mtowRunwayKg;
  if (mtowWatClimbKg < effectiveMtowBig) effectiveMtowBig = mtowWatClimbKg;
  const mtowGoverningLimit: MtowGoverningLimit =
    effectiveMtowBig >= mtowBig
      ? 'structural'
      : mtowRunwayKg <= mtowWatClimbKg
        ? 'origin_runway'
        : 'wat_climb';

  const tankTowCapBig = zfwBig + BigInt(aircraft.maxFuelCapacityKg) - BigInt(aircraft.taxiFuelKg);
  const maxBrakeReleaseTowBig =
    tankTowCapBig < effectiveMtowBig ? tankTowCapBig : effectiveMtowBig;

  const landingFuelBig = ceilDivBigInt(
    plannedLandingWeightBig * BigInt(aircraft.landingFuelFractionPpm),
    PPM_SCALE,
  );
  const weightTodBig = plannedLandingWeightBig + landingFuelBig;

  const climbKeepPpm = PPM_SCALE - BigInt(aircraft.climbFuelFractionPpm);
  const weightTocMaxScaled = maxBrakeReleaseTowBig * climbKeepPpm; // kg * 10^6
  const weightTodScaled = weightTodBig * PPM_SCALE; // kg * 10^6

  if (weightTocMaxScaled <= weightTodScaled) {
    return {
      allowed: false,
      reason: 'mtow_or_origin_runway_exceeded',
      effectiveMtowKg: Number(effectiveMtowBig),
      effectiveMlwKg: Number(effectiveMlwBig),
      mtowRunwayKg: Number(mtowRunwayKg),
      mtowWatClimbKg: Number(mtowWatClimbKg),
      mtowGoverningLimit,
      mlwRunwayKg: Number(mlwRunwayKg),
      mlwGoverningLimit,
      plannedLandingWeightKg: Number(plannedLandingWeightBig),
      reserveFuelKg: Number(reserveFuelBig),
      maxAllowedDistanceMeters: 0,
    };
  }

  const lnRatio12 = lnScaled12(weightTocMaxScaled, weightTodScaled);
  const maxAllowedDistanceMeters = Number(
    (BigInt(aircraft.breguetRangeKm) * 1_000n * lnRatio12) / WEIGHT_SCALE_BIGINT,
  );

  return {
    allowed: true,
    effectiveMtowKg: Number(effectiveMtowBig),
    effectiveMlwKg: Number(effectiveMlwBig),
    mtowRunwayKg: Number(mtowRunwayKg),
    mtowWatClimbKg: Number(mtowWatClimbKg),
    mtowGoverningLimit,
    mlwRunwayKg: Number(mlwRunwayKg),
    mlwGoverningLimit,
    maxBrakeReleaseTowKg: Number(maxBrakeReleaseTowBig),
    plannedLandingWeightKg: Number(plannedLandingWeightBig),
    reserveFuelKg: Number(reserveFuelBig),
    maxAllowedDistanceMeters: Math.max(0, maxAllowedDistanceMeters),
  };
}

export interface BlockFuelBurnResult {
  readonly brakeReleaseTowKg: number;
  readonly landingWeightKg: number;
  readonly takeoffAndLandingFuelKg: number;
  readonly cruiseFuelKg: number;
  readonly tripFuelBurnKg: number;
  readonly reserveFuelKg: number;
  readonly upliftFuelKg: number;
}

/**
 * Deterministic Breguet mission fuel burn (in integer kg) for `distanceMeters` and actual boarded
 * Zero-Fuel Weight. Uses deterministic `expNegWeight` inverse (`exp(+x) = 1 / exp(-x)`) with zero `Math.exp`.
 */
export function computeBlockFuelBurnKg(
  aircraft: RealPhysicsAircraftType,
  zeroFuelWeightKg: number,
  distanceMeters: number,
): BlockFuelBurnResult {
  const zfwBig = BigInt(Math.max(1, Math.trunc(zeroFuelWeightKg)));
  const distMetersBig = BigInt(Math.max(0, Math.trunc(distanceMeters)));

  const reserveFuelBig = ceilDivBigInt(zfwBig * BigInt(aircraft.reserveFuelFractionPpm), PPM_SCALE);
  const landingWeightBig = zfwBig + reserveFuelBig;
  const landingFuelBig = ceilDivBigInt(
    landingWeightBig * BigInt(aircraft.landingFuelFractionPpm),
    PPM_SCALE,
  );
  const weightTodBig = landingWeightBig + landingFuelBig;

  // x = (distanceMeters / 1000) / breguetRangeKm; at COST_SCALE (10^6), xCost = distanceMeters * 1000 / breguetRangeKm.
  const xCost = asCostFixed(
    divRoundHalfAwayFromZero(distMetersBig * 1_000n, BigInt(aircraft.breguetRangeKm)),
  );
  const invExp12 = expNegWeight(xCost); // exp(-x) * 10^12
  if (invExp12 <= 0n) {
    throw new RangeError(
      `computeBlockFuelBurnKg distance ${String(distanceMeters)}m exceeds Breguet LUT exponent range for ${aircraft.id}`,
    );
  }

  // weightToc = weightTod * exp(+x) = (weightTod * 10^12) / invExp12
  const weightTocNum = weightTodBig * WEIGHT_SCALE_BIGINT;
  const weightTocCeilBig = ceilDivBigInt(weightTocNum, invExp12);
  const weightTocFloorBig = weightTocNum / invExp12;
  const cruiseFuelBig = weightTocCeilBig > weightTodBig ? weightTocCeilBig - weightTodBig : 0n;

  const climbKeepPpm = PPM_SCALE - BigInt(aircraft.climbFuelFractionPpm);
  const brakeReleaseTowBig = ceilDivBigInt(weightTocNum * PPM_SCALE, invExp12 * climbKeepPpm);
  const climbFuelBig =
    brakeReleaseTowBig > weightTocFloorBig ? brakeReleaseTowBig - weightTocFloorBig : 0n;

  const takeoffAndLandingFuelBig = BigInt(aircraft.taxiFuelKg) + climbFuelBig + landingFuelBig;
  const tripFuelBurnBig = takeoffAndLandingFuelBig + cruiseFuelBig;
  const upliftFuelBig = tripFuelBurnBig + reserveFuelBig;

  return {
    brakeReleaseTowKg: Number(brakeReleaseTowBig),
    landingWeightKg: Number(landingWeightBig),
    takeoffAndLandingFuelKg: Number(takeoffAndLandingFuelBig),
    cruiseFuelKg: Number(cruiseFuelBig),
    tripFuelBurnKg: Number(tripFuelBurnBig),
    reserveFuelKg: Number(reserveFuelBig),
    upliftFuelKg: Number(upliftFuelBig),
  };
}

// ---------------------------------------------------------------------------
// 4-Class Commercial Cabin Mapping, Reference Fares, Eligibility & Daily Repeats (P1-1.7)
// ---------------------------------------------------------------------------

export const SEAT_CLASS_TO_CABIN_CLASS4: Readonly<Record<SeatClassId, CabinClass4>> = Object.freeze({
  slimline_economy: 'economy',
  standard_economy: 'economy',
  premium_economy: 'premiumEconomy',
  regional_business: 'business',
  lie_flat_business: 'business',
  first_suite: 'first',
});

/**
 * Calibrated per-cabin reference fare multipliers (in basis points relative to Economy 1.0x = 10,000 bps).
 * Tuned against `SEGMENT_COEFFICIENTS` and `SEAT_CLASS_SPECS` comfort multipliers so reference fares
 * yield healthy load factors across leisure, business, and premium travelers.
 */
export const CABIN_REFERENCE_FARE_MULTIPLIERS_BPS: Readonly<Record<CabinClass4, number>> = Object.freeze({
  economy: 10_000,
  premiumEconomy: 15_500,
  business: 28_000,
  first: 45_000,
});

export function computeCabinReferenceFareBigInt(
  economyReferenceFareCents: bigint,
  cabinClass: CabinClass4,
): bigint {
  if (economyReferenceFareCents <= 0n) return 0n;
  const mult = BigInt(CABIN_REFERENCE_FARE_MULTIPLIERS_BPS[cabinClass]);
  return divRoundHalfAwayFromZero(economyReferenceFareCents * mult, 10_000n);
}

export function computeCabinReferenceFaresBigInt(
  economyReferenceFareCents: bigint,
): Readonly<Record<CabinClass4, bigint>> {
  return {
    economy: computeCabinReferenceFareBigInt(economyReferenceFareCents, 'economy'),
    premiumEconomy: computeCabinReferenceFareBigInt(economyReferenceFareCents, 'premiumEconomy'),
    business: computeCabinReferenceFareBigInt(economyReferenceFareCents, 'business'),
    first: computeCabinReferenceFareBigInt(economyReferenceFareCents, 'first'),
  };
}

export function computeCabinReferenceFares(
  economyReferenceFareCents: number,
): Readonly<Record<CabinClass4, number>> {
  const safeBase = BigInt(Math.max(0, Math.round(economyReferenceFareCents)));
  const big = computeCabinReferenceFaresBigInt(safeBase);
  return {
    economy: Number(big.economy),
    premiumEconomy: Number(big.premiumEconomy),
    business: Number(big.business),
    first: Number(big.first),
  };
}

export interface CabinClass4SeatCounts {
  readonly economy: number;
  readonly premiumEconomy: number;
  readonly business: number;
  readonly first: number;
}

/**
 * Maps an aircraft's 6-field `AircraftCabinConfig` (or default catalog layout) into the 4 commercial
 * seat buckets: `economy = slimline + standard`, `premiumEconomy`, `business = regional + lieFlat`, `first`.
 */
export function resolveCabinClass4SeatCounts(
  aircraftType: AircraftTypeFixture,
  cabinConfig?: AircraftCabinConfig,
): CabinClass4SeatCounts {
  if (!hasRealAircraftPhysics(aircraftType)) {
    if (!cabinConfig || cabinConfig.sections.length === 0) {
      return { economy: aircraftType.economySeats, premiumEconomy: 0, business: 0, first: 0 };
    }
    let economy = 0;
    let premiumEconomy = 0;
    let business = 0;
    let first = 0;
    for (const sec of cabinConfig.sections) {
      if (sec.seats <= 0) continue;
      const bucket = SEAT_CLASS_TO_CABIN_CLASS4[sec.seatClassId];
      if (bucket === 'economy') economy += sec.seats;
      else if (bucket === 'premiumEconomy') premiumEconomy += sec.seats;
      else if (bucket === 'business') business += sec.seats;
      else first += sec.seats;
    }
    return economy + premiumEconomy + business + first > 0
      ? { economy, premiumEconomy, business, first }
      : { economy: aircraftType.economySeats, premiumEconomy: 0, business: 0, first: 0 };
  }

  const resolved = resolveAircraftCabinConfig(aircraftType, cabinConfig);
  let economy = 0;
  let premiumEconomy = 0;
  let business = 0;
  let first = 0;
  for (const sec of resolved.sections) {
    if (sec.seats <= 0) continue;
    const bucket = SEAT_CLASS_TO_CABIN_CLASS4[sec.seatClassId];
    if (bucket === 'economy') economy += sec.seats;
    else if (bucket === 'premiumEconomy') premiumEconomy += sec.seats;
    else if (bucket === 'business') business += sec.seats;
    else first += sec.seats;
  }
  return { economy, premiumEconomy, business, first };
}

/**
 * Resolves effective per-cabin seat capacity honoring optional route-level `maxBoardedPassengers`.
 * Excess seats above the boarding cap are trimmed deterministically from lowest cabin first
 * (`economy -> premiumEconomy -> business -> first`), guaranteeing:
 * - `0 <= cap[c] <= physicalSeats[c]` for every cabin `c`
 * - `sum(cap[c]) === min(configuredSeats, maxBoardedPassengers ?? configuredSeats)`.
 */
export function resolveEffectiveCabinClass4Capacities(
  aircraftType: AircraftTypeFixture,
  cabinConfig?: AircraftCabinConfig,
  maxBoardedPassengers?: number | null,
): CabinClass4SeatCounts {
  const physical = resolveCabinClass4SeatCounts(aircraftType, cabinConfig);
  const total = physical.economy + physical.premiumEconomy + physical.business + physical.first;
  if (
    maxBoardedPassengers === undefined ||
    maxBoardedPassengers === null ||
    maxBoardedPassengers >= total
  ) {
    return physical;
  }
  let excess = Math.max(0, total - Math.max(0, Math.trunc(maxBoardedPassengers)));
  const caps: Record<CabinClass4, number> = {
    economy: physical.economy,
    premiumEconomy: physical.premiumEconomy,
    business: physical.business,
    first: physical.first,
  };
  for (const cls of CABIN_CLASS4_ORDER) {
    if (excess <= 0) break;
    const trim = Math.min(caps[cls], excess);
    caps[cls] -= trim;
    excess -= trim;
  }
  return caps;
}

/**
 * Returns the ordered active commercial cabin classes (`seats > 0`) for an aircraft layout.
 */
export function resolveActiveCabinClasses4(
  aircraftType: AircraftTypeFixture,
  cabinConfig?: AircraftCabinConfig,
): readonly CabinClass4[] {
  const counts = resolveCabinClass4SeatCounts(aircraftType, cabinConfig);
  return CABIN_CLASS4_ORDER.filter((cls) => counts[cls] > 0);
}

/**
 * Computes seat-weighted integer average `comfortMultiplierBps` per commercial cabin class,
 * preserving hardware quality differences (`slimline_economy` 9300 vs `standard_economy` 10000,
 * `regional_business` 13500 vs `lie_flat_business` 16500).
 */
export function resolveCabinClass4ComfortBps(
  aircraftType: AircraftTypeFixture,
  cabinConfig?: AircraftCabinConfig,
): Readonly<Record<CabinClass4, number>> {
  const defaults: Record<CabinClass4, number> = {
    economy: SEAT_CLASS_SPECS.standard_economy.comfortMultiplierBps,
    premiumEconomy: SEAT_CLASS_SPECS.premium_economy.comfortMultiplierBps,
    business: SEAT_CLASS_SPECS.regional_business.comfortMultiplierBps,
    first: SEAT_CLASS_SPECS.first_suite.comfortMultiplierBps,
  };
  const sections = hasRealAircraftPhysics(aircraftType)
    ? resolveAircraftCabinConfig(aircraftType, cabinConfig).sections
    : (cabinConfig?.sections ?? []);
  if (sections.length === 0) {
    return defaults;
  }

  const weightedSum: Record<CabinClass4, bigint> = {
    economy: 0n,
    premiumEconomy: 0n,
    business: 0n,
    first: 0n,
  };
  const seatSum: Record<CabinClass4, bigint> = {
    economy: 0n,
    premiumEconomy: 0n,
    business: 0n,
    first: 0n,
  };
  for (const sec of sections) {
    if (sec.seats <= 0) continue;
    const bucket = SEAT_CLASS_TO_CABIN_CLASS4[sec.seatClassId];
    const bps = BigInt(SEAT_CLASS_SPECS[sec.seatClassId].comfortMultiplierBps);
    const seats = BigInt(sec.seats);
    weightedSum[bucket] += seats * bps;
    seatSum[bucket] += seats;
  }

  return {
    economy:
      seatSum.economy > 0n
        ? Number(divRoundHalfAwayFromZero(weightedSum.economy, seatSum.economy))
        : defaults.economy,
    premiumEconomy:
      seatSum.premiumEconomy > 0n
        ? Number(divRoundHalfAwayFromZero(weightedSum.premiumEconomy, seatSum.premiumEconomy))
        : defaults.premiumEconomy,
    business:
      seatSum.business > 0n
        ? Number(divRoundHalfAwayFromZero(weightedSum.business, seatSum.business))
        : defaults.business,
    first:
      seatSum.first > 0n
        ? Number(divRoundHalfAwayFromZero(weightedSum.first, seatSum.first))
        : defaults.first,
  };
}

/**
 * Physical cabin feasibility for any `SeatClassId` based strictly on cabin width / abreast
 * geometry (`getValidAbreastOptionsForClass`) and single-row pitch length (`cabinLengthCm >= pitchCm`).
 */
export function canAircraftSupportSeatClass(
  aircraft: Pick<RealPhysicsAircraftType, 'cabinLengthCm' | 'cabinWidthCm'> &
    Partial<Pick<RealPhysicsAircraftType, 'aisleCount' | 'standardEconomyAbreast' | 'maxEconomyAbreast'>>,
  seatClassId: SeatClassId,
): boolean {
  const spec = SEAT_CLASS_SPECS[seatClassId];
  if (aircraft.cabinLengthCm < spec.pitchCm) {
    return false;
  }
  const geom: CabinGeometryAircraftSpec = {
    cabinWidthCm: aircraft.cabinWidthCm,
    aisleCount: aircraft.aisleCount ?? (aircraft.cabinWidthCm >= 420 ? 2 : 1),
    standardEconomyAbreast: aircraft.standardEconomyAbreast ?? 6,
    maxEconomyAbreast: aircraft.maxEconomyAbreast ?? 10,
  };
  return getValidAbreastOptionsForClass(geom, seatClassId).length > 0;
}

/**
 * Physical fuselage eligibility for Lie-Flat Business seats (`78cm` lateral envelope + aisle, `152cm` pitch).
 */
export function canAircraftSupportLieFlatBusiness(
  aircraft: Pick<RealPhysicsAircraftType, 'cabinLengthCm' | 'cabinWidthCm'> &
    Partial<Pick<RealPhysicsAircraftType, 'aisleCount' | 'standardEconomyAbreast' | 'maxEconomyAbreast'>>,
): boolean {
  return canAircraftSupportSeatClass(aircraft, 'lie_flat_business');
}

/**
 * Physical fuselage eligibility for First Class Suites (`102cm` lateral envelope + aisle, `208cm` pitch).
 * Single-aisle mainline jets (e.g. Airbus A321neo at 370cm width) physically support First Class.
 */
export function canAircraftSupportFirstClass(
  aircraft: Pick<RealPhysicsAircraftType, 'cabinLengthCm' | 'cabinWidthCm'> &
    Partial<Pick<RealPhysicsAircraftType, 'aisleCount' | 'standardEconomyAbreast' | 'maxEconomyAbreast'>>,
): boolean {
  return canAircraftSupportSeatClass(aircraft, 'first_suite');
}

/**
 * Normalizes optional numeric `cabinFaresCents` into canonical `CABIN_CLASS4_ORDER` or `undefined` if empty.
 */
export function normalizeCabinFaresNumber(
  raw: CabinFaresCents | undefined | null,
): CabinFaresCents | undefined {
  if (!raw) return undefined;
  const out: Partial<Record<CabinClass4, number>> = {};
  let count = 0;
  for (const cls of CABIN_CLASS4_ORDER) {
    const val = raw[cls];
    if (val !== undefined && Number.isSafeInteger(val) && val >= 0) {
      out[cls] = val;
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

/**
 * Normalizes optional bigint `cabinFaresCents` into canonical `CABIN_CLASS4_ORDER` or `undefined` if empty.
 */
export function normalizeCabinFaresBigInt(
  raw: CabinFaresBigIntCents | undefined | null,
): CabinFaresBigIntCents | undefined {
  if (!raw) return undefined;
  const out: Partial<Record<CabinClass4, bigint>> = {};
  let count = 0;
  for (const cls of CABIN_CLASS4_ORDER) {
    const val = raw[cls];
    if (val !== undefined && val >= 0n) {
      out[cls] = val;
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

export function cabinFaresNumberToBigInt(
  raw: CabinFaresCents | undefined | null,
): CabinFaresBigIntCents | undefined {
  const norm = normalizeCabinFaresNumber(raw);
  if (!norm) return undefined;
  const out: Partial<Record<CabinClass4, bigint>> = {};
  for (const cls of CABIN_CLASS4_ORDER) {
    const val = norm[cls];
    if (val !== undefined) {
      out[cls] = BigInt(val);
    }
  }
  return out;
}

export function cabinFaresBigIntToStringRecord(
  raw: CabinFaresBigIntCents | undefined | null,
): CabinFaresCentsString | undefined {
  const norm = normalizeCabinFaresBigInt(raw);
  if (!norm) return undefined;
  const out: Partial<Record<CabinClass4, string>> = {};
  for (const cls of CABIN_CLASS4_ORDER) {
    const val = norm[cls];
    if (val !== undefined) {
      out[cls] = val.toString(10);
    }
  }
  return out;
}

export function cabinFaresNumberToStringRecord(
  raw: CabinFaresCents | undefined | null,
): CabinFaresCentsString | undefined {
  const norm = normalizeCabinFaresNumber(raw);
  if (!norm) return undefined;
  const out: Partial<Record<CabinClass4, string>> = {};
  for (const cls of CABIN_CLASS4_ORDER) {
    const val = norm[cls];
    if (val !== undefined) {
      out[cls] = String(val);
    }
  }
  return out;
}

export function areCabinFaresBigIntEqual(
  a: CabinFaresBigIntCents | undefined,
  b: CabinFaresBigIntCents | undefined,
): boolean {
  for (const cls of CABIN_CLASS4_ORDER) {
    if (a?.[cls] !== b?.[cls]) return false;
  }
  return true;
}

/**
 * Resolves the backward-compatible primary scalar `fareCents` from `cabinFaresCents`:
 * uses `economy` when present, otherwise the lowest active cabin fare (`premiumEconomy -> business -> first`),
 * falling back to `fallbackFareCents`.
 */
export function resolvePrimaryFareFromCabinFares(
  cabinFares: CabinFaresCents | undefined | null,
  fallbackFareCents: number,
): number {
  if (!cabinFares) return fallbackFareCents;
  if (cabinFares.economy !== undefined && cabinFares.economy >= 0) {
    return cabinFares.economy;
  }
  for (const cls of CABIN_CLASS4_ORDER) {
    const val = cabinFares[cls];
    if (val !== undefined && val >= 0) {
      return val;
    }
  }
  return fallbackFareCents;
}

/**
 * Computes maximum same-plane daily repeats for a Flight Line with `singleCycleMinutes`
 * (including final return leg's post-arrival base turnaround).
 * Lines with `singleCycleMinutes >= 1440` (or `> 720`, i.e. `floor(1440 / singleCycleMinutes) <= 1`)
 * are strictly non-repeatable (`1`).
 */
export function computeMaxRepeatsPerDay(singleCycleMinutes: number): number {
  if (!Number.isFinite(singleCycleMinutes) || singleCycleMinutes <= 0 || singleCycleMinutes >= 1440) {
    return 1;
  }
  return Math.max(1, Math.min(24, Math.floor(1440 / Math.trunc(singleCycleMinutes))));
}
