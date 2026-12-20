import type {
  AircraftCabinConfig,
  AircraftTypeFixture,
  AirportFixture,
  CabinLayoutSection,
  PlateauCategory,
  SeatClassId,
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
 * Computes maximum allowed seats abreast for a given seat class and fuselage geometry.
 */
export function computeMaxSeatsAbreastForClass(
  aircraft: CabinGeometryAircraftSpec,
  seatClassId: SeatClassId,
): number {
  const seatSpec = SEAT_CLASS_SPECS[seatClassId];
  if (seatClassId === 'slimline_economy') {
    return aircraft.maxEconomyAbreast;
  }
  if (seatClassId === 'standard_economy') {
    return aircraft.standardEconomyAbreast;
  }
  const minAisleCm = aircraft.cabinWidthCm < 200 ? 34 : aircraft.aisleCount === 2 ? 88 : 46;
  const usableWidthCm = Math.max(50, aircraft.cabinWidthCm - minAisleCm);
  const geometricMax = Math.max(1, Math.floor(usableWidthCm / seatSpec.lateralEnvelopeCm));
  return Math.min(aircraft.maxEconomyAbreast, geometricMax);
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
