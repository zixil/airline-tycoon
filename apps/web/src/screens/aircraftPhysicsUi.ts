import {
  SEAT_CLASS_ORDER,
  SEAT_CLASS_SPECS,
  computeAllowedFlightEnvelope,
  computeBlockFuelBurnKg,
  computeConfiguredCabinStats,
  computeMaxSeatsAbreastForClass,
  computeRequiredRunwayMeters,
  getAircraftConfiguredSeats,
  getDefaultAircraftCabinConfig,
  hasRealAircraftPhysics,
  isAircraftHighPlateauUncertifiedForAirport,
  resolveAircraftCabinConfig,
  type AircraftCabinConfig,
  type AircraftCategory,
  type AircraftTypeFixture,
  type AirportRunwayElevationSpec,
  type AllowedFlightEnvelopeResult,
  type BlockFuelBurnResult,
  type CabinLayoutSection,
  type ConfiguredCabinStats,
  type FlightEnvelopeRejectionReason,
  type MlwGoverningLimit,
  type MtowGoverningLimit,
  type PlateauCategory,
  type RealPhysicsAircraftType,
  type RequiredRunwayMetersResult,
  type SeatClassId,
} from '@airline-tycoon/shared';

export type AircraftMarketCategoryFilter = 'all' | AircraftCategory;
export type AircraftMarketEraFilter = 'all_eras' | 'in_production';

export interface AircraftMarketFilters {
  readonly category: AircraftMarketCategoryFilter;
  readonly era: AircraftMarketEraFilter;
  readonly search: string;
}

export const AIRCRAFT_MARKET_CATEGORIES: readonly AircraftMarketCategoryFilter[] = [
  'all',
  'light',
  'regional',
  'narrowbody',
  'widebody',
  'jumbo',
  'supersonic',
] as const;

export function hasExtendedAircraftCatalogMetadata(
  aircraftTypes: readonly AircraftTypeFixture[],
): boolean {
  return aircraftTypes.some(
    (ac) =>
      ac.category !== undefined ||
      ac.inProduction !== undefined ||
      ac.introYear !== undefined ||
      hasRealAircraftPhysics(ac),
  );
}

export function filterAircraftCatalog(
  aircraftTypes: readonly AircraftTypeFixture[],
  filters: AircraftMarketFilters,
): readonly AircraftTypeFixture[] {
  const query = filters.search.trim().toLowerCase();
  return aircraftTypes.filter((ac) => {
    if (filters.category !== 'all' && ac.category !== filters.category) {
      return false;
    }
    if (filters.era === 'in_production' && ac.inProduction !== true) {
      return false;
    }
    if (query.length === 0) {
      return true;
    }
    return (
      ac.name.toLowerCase().includes(query) ||
      ac.modelCode.toLowerCase().includes(query) ||
      ac.manufacturer.toLowerCase().includes(query) ||
      (ac.icaoTypeCode?.toLowerCase().includes(query) ?? false) ||
      (ac.family?.toLowerCase().includes(query) ?? false)
    );
  });
}

export function resolveAirportPlateauCategory(airport: {
  readonly elevationMeters: number;
  readonly plateauCategory?: PlateauCategory | undefined;
}): PlateauCategory {
  if (airport.plateauCategory !== undefined) {
    return airport.plateauCategory;
  }
  if (airport.elevationMeters >= 2_438) {
    return 'high_plateau';
  }
  if (airport.elevationMeters >= 1_524) {
    return 'plateau';
  }
  return 'standard';
}

export interface BaseAirportCompatibilityResult {
  readonly compatible: boolean;
  readonly reason?: 'ZERO_AIRPORT_CAPACITY' | 'HIGH_PLATEAU_UNCERTIFIED' | 'RUNWAY_TOO_SHORT';
  readonly runwayMeters?: number | undefined;
  readonly requiredRunwayMeters?: number | undefined;
}

/**
 * Mirrors authoritative `validateAirportAircraftCompatibility` strictly from `@airline-tycoon/shared`
 * so FleetScreen can disable/flag incompatible target bases before submitting `RebaseAircraft`.
 */
export function checkBaseAirportAircraftCompatibility(
  airport: {
    readonly runwayCount: number;
    readonly movementsPerHour: number;
    readonly movementsPer15Minutes: number;
    readonly longestRunwayMeters: number;
    readonly elevationMeters: number;
    readonly plateauCategory?: PlateauCategory | undefined;
  },
  aircraftType: AircraftTypeFixture,
  cabinConfig?: AircraftCabinConfig,
): BaseAirportCompatibilityResult {
  if (
    airport.runwayCount <= 0 ||
    airport.movementsPerHour <= 0 ||
    airport.movementsPer15Minutes <= 0
  ) {
    return { compatible: false, reason: 'ZERO_AIRPORT_CAPACITY' };
  }

  if (hasRealAircraftPhysics(aircraftType)) {
    if (isAircraftHighPlateauUncertifiedForAirport(airport, aircraftType)) {
      return { compatible: false, reason: 'HIGH_PLATEAU_UNCERTIFIED' };
    }
    const effectiveConfig = resolveAircraftCabinConfig(aircraftType, cabinConfig);
    const emptyStats = computeConfiguredCabinStats(aircraftType, effectiveConfig.sections, 0);
    const envelope = computeAllowedFlightEnvelope(
      aircraftType,
      emptyStats.configuredOewKg,
      airport,
      airport,
    );
    if (!envelope.allowed) {
      const reqRunway = computeRequiredRunwayMeters(
        aircraftType,
        emptyStats.configuredOewKg,
        emptyStats.configuredOewKg,
        airport.elevationMeters,
        airport.elevationMeters,
      );
      const requiredRunwayMeters = Math.max(
        reqRunway.requiredTakeoffRunwayMeters,
        reqRunway.requiredLandingRunwayMeters,
      );
      return {
        compatible: false,
        reason:
          envelope.reason === 'high_plateau_uncertified'
            ? 'HIGH_PLATEAU_UNCERTIFIED'
            : 'RUNWAY_TOO_SHORT',
        runwayMeters: airport.longestRunwayMeters,
        requiredRunwayMeters,
      };
    }
    return { compatible: true };
  }

  if (airport.longestRunwayMeters < aircraftType.minRunwayLengthMeters) {
    return {
      compatible: false,
      reason: 'RUNWAY_TOO_SHORT',
      runwayMeters: airport.longestRunwayMeters,
      requiredRunwayMeters: aircraftType.minRunwayLengthMeters,
    };
  }

  return { compatible: true };
}

export type CabinPresetId =
  | 'factory_standard'
  | 'high_density_slimline'
  | 'two_class_mainline'
  | 'three_class_flagship'
  | 'ultra_long_haul_premium';

export const CABIN_PRESET_IDS: readonly CabinPresetId[] = [
  'factory_standard',
  'high_density_slimline',
  'two_class_mainline',
  'three_class_flagship',
  'ultra_long_haul_premium',
] as const;

function sortAndCleanSections(sections: readonly CabinLayoutSection[]): AircraftCabinConfig {
  const byClass = new Map<SeatClassId, CabinLayoutSection>();
  for (const sec of sections) {
    if (sec.seats > 0) {
      byClass.set(sec.seatClassId, sec);
    }
  }
  const ordered: CabinLayoutSection[] = [];
  for (const cls of SEAT_CLASS_ORDER) {
    const found = byClass.get(cls);
    if (found) ordered.push(found);
  }
  return { sections: ordered };
}

/**
 * Deterministically trims seats until floor length, exit limit, and full-load MZFW all pass,
 * preserving at least 1 seat whenever physically possible.
 */
function trimPresetToValidEnvelope(
  aircraft: RealPhysicsAircraftType,
  initialSections: readonly CabinLayoutSection[],
): AircraftCabinConfig {
  const working = initialSections.map((s) => ({ ...s }));
  const totalSeats = () => working.reduce((acc, s) => acc + s.seats, 0);

  // Trim order: lowest cabin class first (SEAT_CLASS_ORDER is slimline -> first)
  while (totalSeats() > 1) {
    const cleaned = sortAndCleanSections(working);
    const stats = computeConfiguredCabinStats(aircraft, cleaned.sections);
    if (stats.valid) {
      return cleaned;
    }

    let trimmed = false;
    for (const cls of SEAT_CLASS_ORDER) {
      const sec = working.find((s) => s.seatClassId === cls && s.seats > 0);
      if (sec) {
        sec.seats -= 1;
        trimmed = true;
        break;
      }
    }
    if (!trimmed) break;
  }

  const finalCleaned = sortAndCleanSections(working);
  if (finalCleaned.sections.length > 0) {
    return finalCleaned;
  }
  return {
    sections: [
      {
        seatClassId: 'slimline_economy',
        seats: 1,
        abreast: computeMaxSeatsAbreastForClass(aircraft, 'slimline_economy'),
      },
    ],
  };
}

function buildProportionalPreset(
  aircraft: RealPhysicsAircraftType,
  allocations: readonly { readonly seatClassId: SeatClassId; readonly floorShare: number }[],
  baseClassId: SeatClassId,
): AircraftCabinConfig {
  const sections: CabinLayoutSection[] = [];
  const baseAbreast = computeMaxSeatsAbreastForClass(aircraft, baseClassId);
  const basePitch = SEAT_CLASS_SPECS[baseClassId].pitchCm;

  let usedFloorCm = 0;
  let usedSeats = 0;

  // Reserve at least 1 row for the base class when allocating premium sections
  const minReservedBaseCm = allocations.length > 0 ? basePitch : 0;

  for (const alloc of allocations) {
    const abreast = computeMaxSeatsAbreastForClass(aircraft, alloc.seatClassId);
    const pitch = SEAT_CLASS_SPECS[alloc.seatClassId].pitchCm;
    const availForPremiumCm = aircraft.cabinLengthCm - usedFloorCm - minReservedBaseCm;
    if (availForPremiumCm < pitch) continue;

    const targetCm = Math.floor(aircraft.cabinLengthCm * alloc.floorShare);
    const maxRowsByAvail = Math.floor(availForPremiumCm / pitch);
    const targetRows = Math.min(maxRowsByAvail, Math.max(1, Math.floor(targetCm / pitch)));
    if (targetRows <= 0) continue;

    const remainingExitSeats = Math.max(0, aircraft.maxExitSeats - usedSeats - 1);
    const seats = Math.min(remainingExitSeats, targetRows * abreast);
    if (seats <= 0) continue;

    const actualRows = Math.ceil(seats / abreast);
    sections.push({
      seatClassId: alloc.seatClassId,
      seats,
      abreast,
    });
    usedFloorCm += actualRows * pitch;
    usedSeats += seats;
  }

  // Fill remaining floor length with base class up to exit limit
  const remainingFloorCm = Math.max(0, aircraft.cabinLengthCm - usedFloorCm);
  const baseRows = Math.floor(remainingFloorCm / basePitch);
  const remainingExitSeats = Math.max(0, aircraft.maxExitSeats - usedSeats);
  const baseSeats = Math.min(remainingExitSeats, baseRows * baseAbreast);
  if (baseSeats > 0) {
    sections.push({
      seatClassId: baseClassId,
      seats: baseSeats,
      abreast: baseAbreast,
    });
  } else if (sections.length === 0) {
    sections.push({
      seatClassId: baseClassId,
      seats: Math.max(1, Math.min(aircraft.maxExitSeats, baseAbreast)),
      abreast: baseAbreast,
    });
  }

  return trimPresetToValidEnvelope(aircraft, sections);
}

/**
 * Generates deterministic one-click cabin presets auto-fitted to fuselage `cabinLengthCm`,
 * `maxExitSeats`, abreast geometry, and (for non-factory presets) full-load `MZFW`.
 */
export function buildCabinPresetConfig(
  aircraft: RealPhysicsAircraftType,
  presetId: CabinPresetId,
): AircraftCabinConfig {
  switch (presetId) {
    case 'factory_standard':
      return getDefaultAircraftCabinConfig(aircraft);
    case 'high_density_slimline':
      return buildProportionalPreset(aircraft, [], 'slimline_economy');
    case 'two_class_mainline':
      return buildProportionalPreset(
        aircraft,
        [{ seatClassId: 'regional_business', floorShare: 0.16 }],
        'standard_economy',
      );
    case 'three_class_flagship': {
      const supportsFirstSuite =
        aircraft.aisleCount === 2 ||
        aircraft.cabinLengthCm >= 3_200 ||
        aircraft.cabinWidthCm >= 420;
      if (supportsFirstSuite) {
        return buildProportionalPreset(
          aircraft,
          [
            { seatClassId: 'first_suite', floorShare: 0.11 },
            { seatClassId: 'lie_flat_business', floorShare: 0.25 },
            { seatClassId: 'premium_economy', floorShare: 0.14 },
          ],
          'standard_economy',
        );
      }
      return buildProportionalPreset(
        aircraft,
        [
          { seatClassId: 'lie_flat_business', floorShare: 0.22 },
          { seatClassId: 'premium_economy', floorShare: 0.18 },
        ],
        'standard_economy',
      );
    }
    case 'ultra_long_haul_premium': {
      const supportsLieFlat = aircraft.cabinLengthCm >= 1_400;
      if (supportsLieFlat) {
        return buildProportionalPreset(
          aircraft,
          [
            { seatClassId: 'lie_flat_business', floorShare: 0.45 },
            { seatClassId: 'premium_economy', floorShare: 0.35 },
          ],
          'standard_economy',
        );
      }
      return buildProportionalPreset(
        aircraft,
        [{ seatClassId: 'regional_business', floorShare: 0.55 }],
        'premium_economy',
      );
    }
  }
}

/**
 * Binary search for the highest passenger count (`0..totalSeats`) whose proportional cabin ZFW
 * does not exceed `aircraft.maxZeroFuelWeightKg`.
 */
export function computeMaxPaxWithinMzfw(
  aircraft: RealPhysicsAircraftType,
  sections: readonly CabinLayoutSection[],
): number {
  const fullStats = computeConfiguredCabinStats(aircraft, sections);
  if (fullStats.totalSeats <= 0) return 0;
  if (fullStats.validMzfw) return fullStats.totalSeats;

  let lo = 0;
  let hi = fullStats.totalSeats;
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    const stats = computeConfiguredCabinStats(aircraft, sections, mid);
    if (stats.validMzfw) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo;
}

export type DispatchBottleneckReason = FlightEnvelopeRejectionReason | 'range_exceeded';

export interface LegDispatchTelemetry {
  readonly configuredSeats: number;
  readonly effectivePassengerCap: number;
  readonly isCapped: boolean;
  readonly cabinStats: ConfiguredCabinStats;
  readonly envelope: AllowedFlightEnvelopeResult;
  readonly fuelBurn: BlockFuelBurnResult | null;
  readonly requiredRunway: RequiredRunwayMetersResult | null;
  readonly distanceMeters: number;
  readonly maxAllowedDistanceMeters: number;
  readonly plannedTowKg: number | null;
  readonly effectiveMtowKg: number | null;
  readonly effectiveMlwKg: number | null;
  readonly mtowGoverningLimit: MtowGoverningLimit | null;
  readonly mlwGoverningLimit: MlwGoverningLimit | null;
  readonly feasible: boolean;
  readonly bottleneck: DispatchBottleneckReason | null;
}

export function evaluateLegDispatchTelemetry(params: {
  readonly aircraftType: RealPhysicsAircraftType;
  readonly cabinConfig?: AircraftCabinConfig | undefined;
  readonly maxBoardedPassengers?: number | null | undefined;
  readonly origin: AirportRunwayElevationSpec;
  readonly destination: AirportRunwayElevationSpec;
  readonly distanceMeters: number;
}): LegDispatchTelemetry {
  const { aircraftType, cabinConfig, maxBoardedPassengers, origin, destination, distanceMeters } =
    params;

  const resolvedCabin = resolveAircraftCabinConfig(aircraftType, cabinConfig);
  const configuredSeats = getAircraftConfiguredSeats(aircraftType, resolvedCabin);
  const isCapped =
    maxBoardedPassengers !== undefined &&
    maxBoardedPassengers !== null &&
    maxBoardedPassengers < configuredSeats;
  const effectivePassengerCap =
    maxBoardedPassengers === undefined || maxBoardedPassengers === null
      ? configuredSeats
      : Math.max(1, Math.min(configuredSeats, Math.trunc(maxBoardedPassengers)));

  const cabinStats = computeConfiguredCabinStats(
    aircraftType,
    resolvedCabin.sections,
    effectivePassengerCap,
  );
  const envelope = computeAllowedFlightEnvelope(
    aircraftType,
    cabinStats.zeroFuelWeightKg,
    origin,
    destination,
  );

  let fuelBurn: BlockFuelBurnResult | null = null;
  try {
    fuelBurn = computeBlockFuelBurnKg(aircraftType, cabinStats.zeroFuelWeightKg, distanceMeters);
  } catch {
    // Distance exceeds deterministic Breguet exp LUT domain; leave fuelBurn as null
  }

  const requiredRunway = fuelBurn
    ? computeRequiredRunwayMeters(
        aircraftType,
        fuelBurn.brakeReleaseTowKg,
        fuelBurn.landingWeightKg,
        origin.elevationMeters,
        destination.elevationMeters,
      )
    : null;

  let bottleneck: DispatchBottleneckReason | null = null;
  if (!envelope.allowed) {
    bottleneck = envelope.reason;
  } else if (distanceMeters > envelope.maxAllowedDistanceMeters || fuelBurn === null) {
    bottleneck = 'range_exceeded';
  }

  return {
    configuredSeats,
    effectivePassengerCap,
    isCapped,
    cabinStats,
    envelope,
    fuelBurn,
    requiredRunway,
    distanceMeters,
    maxAllowedDistanceMeters: envelope.maxAllowedDistanceMeters,
    plannedTowKg: fuelBurn ? fuelBurn.brakeReleaseTowKg : null,
    effectiveMtowKg: envelope.effectiveMtowKg ?? null,
    effectiveMlwKg: envelope.effectiveMlwKg ?? null,
    mtowGoverningLimit: envelope.mtowGoverningLimit ?? null,
    mlwGoverningLimit: envelope.mlwGoverningLimit ?? null,
    feasible: bottleneck === null,
    bottleneck,
  };
}

export type AutoCapResult =
  | {
      readonly feasible: true;
      readonly maxPassengers: number;
      readonly configuredSeats: number;
      readonly alreadyFeasibleAtFullLoad: boolean;
    }
  | {
      readonly feasible: false;
      readonly maxPassengers: 0;
      readonly configuredSeats: number;
      readonly reason: DispatchBottleneckReason;
    };

/**
 * Deterministic binary search over `1..configuredSeats` against `computeAllowedFlightEnvelope`
 * to find the highest legal passenger boarding cap for a directed sector.
 */
export function findMaxLegalBoardedPassengers(params: {
  readonly aircraftType: RealPhysicsAircraftType;
  readonly cabinConfig?: AircraftCabinConfig | undefined;
  readonly origin: AirportRunwayElevationSpec;
  readonly destination: AirportRunwayElevationSpec;
  readonly distanceMeters: number;
}): AutoCapResult {
  const { aircraftType, cabinConfig, origin, destination, distanceMeters } = params;
  const resolvedCabin = resolveAircraftCabinConfig(aircraftType, cabinConfig);
  const configuredSeats = getAircraftConfiguredSeats(aircraftType, resolvedCabin);

  const checkPax = (pax: number): { readonly ok: boolean; readonly reason: DispatchBottleneckReason | null } => {
    const stats = computeConfiguredCabinStats(aircraftType, resolvedCabin.sections, pax);
    const env = computeAllowedFlightEnvelope(
      aircraftType,
      stats.zeroFuelWeightKg,
      origin,
      destination,
    );
    if (!env.allowed) {
      return { ok: false, reason: env.reason };
    }
    if (distanceMeters > env.maxAllowedDistanceMeters) {
      return { ok: false, reason: 'range_exceeded' };
    }
    try {
      computeBlockFuelBurnKg(aircraftType, stats.zeroFuelWeightKg, distanceMeters);
    } catch {
      return { ok: false, reason: 'range_exceeded' };
    }
    return { ok: true, reason: null };
  };

  if (configuredSeats <= 0) {
    return {
      feasible: false,
      maxPassengers: 0,
      configuredSeats: 0,
      reason: 'mzfw_exceeded',
    };
  }

  const fullCheck = checkPax(configuredSeats);
  if (fullCheck.ok) {
    return {
      feasible: true,
      maxPassengers: configuredSeats,
      configuredSeats,
      alreadyFeasibleAtFullLoad: true,
    };
  }

  const minCheck = checkPax(1);
  if (!minCheck.ok) {
    return {
      feasible: false,
      maxPassengers: 0,
      configuredSeats,
      reason: minCheck.reason ?? 'range_exceeded',
    };
  }

  let lo = 1;
  let hi = configuredSeats - 1;
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    if (checkPax(mid).ok) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  return {
    feasible: true,
    maxPassengers: lo,
    configuredSeats,
    alreadyFeasibleAtFullLoad: false,
  };
}
