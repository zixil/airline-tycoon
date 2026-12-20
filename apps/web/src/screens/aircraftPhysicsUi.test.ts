import {
  asAircraftTypeId,
  asAirlineId,
  asAirportId,
  asServiceId,
  asWorldId,
  computeAllowedFlightEnvelope,
  computeConfiguredCabinStats,
  type AircraftTypeFixture,
  type PublicAirportView,
  type RealPhysicsAircraftType,
  type RouteServiceView,
} from '@airline-tycoon/shared';
import { describe, expect, it } from 'vitest';
import {
  CABIN_PRESET_IDS,
  buildCabinPresetConfig,
  computeMaxPaxWithinMzfw,
  evaluateLegDispatchTelemetry,
  filterAircraftCatalog,
  findMaxLegalBoardedPassengers,
  hasExtendedAircraftCatalogMetadata,
  resolveAirportPlateauCategory,
} from './aircraftPhysicsUi.js';
import {
  buildMultiLegRotations,
  compileAtomicMultiStopBatch,
  derivePhysicalServicesForLegs,
  expandStopChainToLegs,
} from './scheduleHelpers.js';

const A320NEO: RealPhysicsAircraftType = {
  id: asAircraftTypeId('AC_A320NEO'),
  modelCode: 'A320NEO',
  icaoTypeCode: 'A20N',
  manufacturer: 'Airbus',
  family: 'Airbus A320neo',
  name: 'Airbus A320neo',
  category: 'narrowbody',
  introYear: 2016,
  inProduction: true,
  engineCount: 2,
  propulsionType: 'turbofan',
  economySeats: 174,
  maxExitSeats: 194,
  rangeMeters: 5_980_000,
  maxFuelRangeMeters: 10_817_350,
  cruiseKmh: 833,
  turnaroundMinutes: 38,
  fuelBurnKgPerKmMilli: 2110,
  fixedFuelKgMilli: 363_800,
  maintenanceCentsPerBlockHour: 172_000,
  crewCentsPerBlockHour: 138_000,
  purchasePriceCents: '5500000000',
  minRunwayLengthMeters: 1988,
  takeoffRunwayMtowSlMeters: 1988,
  landingRunwayMlwSlMeters: 1450,
  bareEmptyWeightKg: 41_690,
  operatingEmptyWeightKg: 44_300,
  maxZeroFuelWeightKg: 64_300,
  maxLandingWeightKg: 67_400,
  maxTakeoffWeightKg: 79_000,
  maxFuelCapacityKg: 21_385,
  cabinLengthCm: 2376,
  cabinWidthCm: 370,
  aisleCount: 1,
  standardEconomyAbreast: 6,
  maxEconomyAbreast: 6,
  defaultCabinLayout: {
    slimline_economy: 0,
    standard_economy: 174,
    premium_economy: 0,
    regional_business: 0,
    lie_flat_business: 0,
    first_suite: 0,
  },
  breguetRangeKm: 33_634,
  taxiFuelKg: 190,
  climbFuelFractionPpm: 22_000,
  landingFuelFractionPpm: 6_000,
  reserveFuelFractionPpm: 42_000,
  watFlatRatedAltitudeMeters: 1850,
  watClimbWeightLossPpmPerMeter: 68,
  serviceCeilingMeters: 12_130,
  highPlateauCertified: true,
};

const E190_NON_PLATEAU: RealPhysicsAircraftType = {
  id: asAircraftTypeId('AC_E190'),
  modelCode: 'E190',
  icaoTypeCode: 'E190',
  manufacturer: 'Embraer',
  family: 'Embraer E-Jet',
  name: 'Embraer E190AR',
  category: 'regional',
  introYear: 2005,
  inProduction: false,
  engineCount: 2,
  propulsionType: 'turbofan',
  economySeats: 100,
  maxExitSeats: 114,
  rangeMeters: 4_537_000,
  maxFuelRangeMeters: 6_310_518,
  cruiseKmh: 829,
  turnaroundMinutes: 32,
  fuelBurnKgPerKmMilli: 2192,
  fixedFuelKgMilli: 237_960,
  maintenanceCentsPerBlockHour: 129_000,
  crewCentsPerBlockHour: 77_000,
  purchasePriceCents: '3650000000',
  minRunwayLengthMeters: 2056,
  takeoffRunwayMtowSlMeters: 2056,
  landingRunwayMlwSlMeters: 1323,
  bareEmptyWeightKg: 26_337,
  operatingEmptyWeightKg: 27_837,
  maxZeroFuelWeightKg: 40_900,
  maxLandingWeightKg: 44_000,
  maxTakeoffWeightKg: 51_800,
  maxFuelCapacityKg: 12_971,
  cabinLengthCm: 2088,
  cabinWidthCm: 274,
  aisleCount: 1,
  standardEconomyAbreast: 4,
  maxEconomyAbreast: 4,
  defaultCabinLayout: {
    slimline_economy: 0,
    standard_economy: 100,
    premium_economy: 0,
    regional_business: 0,
    lie_flat_business: 0,
    first_suite: 0,
  },
  breguetRangeKm: 20_350,
  taxiFuelKg: 124,
  climbFuelFractionPpm: 22_000,
  landingFuelFractionPpm: 6_000,
  reserveFuelFractionPpm: 42_000,
  watFlatRatedAltitudeMeters: 1450,
  watClimbWeightLossPpmPerMeter: 85,
  serviceCeilingMeters: 12_497,
  highPlateauCertified: false,
};

const B777_300ER: RealPhysicsAircraftType = {
  id: asAircraftTypeId('AC_B777_300ER'),
  modelCode: 'B777-300ER',
  icaoTypeCode: 'B77W',
  manufacturer: 'Boeing',
  family: 'Boeing 777',
  name: 'Boeing 777-300ER',
  category: 'widebody',
  introYear: 2004,
  inProduction: false,
  engineCount: 2,
  propulsionType: 'turbofan',
  economySeats: 368,
  maxExitSeats: 550,
  rangeMeters: 13_649_000,
  maxFuelRangeMeters: 16_198_592,
  cruiseKmh: 892,
  turnaroundMinutes: 72,
  fuelBurnKgPerKmMilli: 9482,
  fixedFuelKgMilli: 1_617_377,
  maintenanceCentsPerBlockHour: 460_500,
  crewCentsPerBlockHour: 248_000,
  purchasePriceCents: '15500000000',
  minRunwayLengthMeters: 3050,
  takeoffRunwayMtowSlMeters: 3050,
  landingRunwayMlwSlMeters: 1890,
  bareEmptyWeightKg: 162_309,
  operatingEmptyWeightKg: 167_829,
  maxZeroFuelWeightKg: 237_682,
  maxLandingWeightKg: 251_290,
  maxTakeoffWeightKg: 351_535,
  maxFuelCapacityKg: 145_538,
  cabinLengthCm: 3960,
  cabinWidthCm: 587,
  aisleCount: 2,
  standardEconomyAbreast: 9,
  maxEconomyAbreast: 10,
  defaultCabinLayout: {
    slimline_economy: 0,
    standard_economy: 368,
    premium_economy: 0,
    regional_business: 0,
    lie_flat_business: 0,
    first_suite: 0,
  },
  breguetRangeKm: 29_326,
  taxiFuelKg: 844,
  climbFuelFractionPpm: 22_000,
  landingFuelFractionPpm: 6_000,
  reserveFuelFractionPpm: 42_000,
  watFlatRatedAltitudeMeters: 1450,
  watClimbWeightLossPpmPerMeter: 85,
  serviceCeilingMeters: 13_140,
  highPlateauCertified: false,
};

const L410NG_MZFW_TIGHT: RealPhysicsAircraftType = {
  id: asAircraftTypeId('AC_L410NG'),
  modelCode: 'L410NG',
  icaoTypeCode: 'L410',
  manufacturer: 'Let',
  family: 'Let L-410',
  name: 'Let L-410UVP-E20',
  category: 'light',
  introYear: 1990,
  inProduction: true,
  engineCount: 2,
  propulsionType: 'turboprop',
  economySeats: 19,
  maxExitSeats: 19,
  rangeMeters: 880_000,
  maxFuelRangeMeters: 3_877_359,
  cruiseKmh: 395,
  turnaroundMinutes: 20,
  fuelBurnKgPerKmMilli: 358,
  fixedFuelKgMilli: 34_520,
  maintenanceCentsPerBlockHour: 51_000,
  crewCentsPerBlockHour: 34_000,
  purchasePriceCents: '680000000',
  minRunwayLengthMeters: 565,
  takeoffRunwayMtowSlMeters: 565,
  landingRunwayMlwSlMeters: 525,
  bareEmptyWeightKg: 3795,
  operatingEmptyWeightKg: 4080,
  maxZeroFuelWeightKg: 5950,
  maxLandingWeightKg: 6400,
  maxTakeoffWeightKg: 6600,
  maxFuelCapacityKg: 1300,
  cabinLengthCm: 553,
  cabinWidthCm: 192,
  aisleCount: 1,
  standardEconomyAbreast: 3,
  maxEconomyAbreast: 3,
  defaultCabinLayout: {
    slimline_economy: 0,
    standard_economy: 19,
    premium_economy: 0,
    regional_business: 0,
    lie_flat_business: 0,
    first_suite: 0,
  },
  breguetRangeKm: 17_716,
  taxiFuelKg: 20,
  climbFuelFractionPpm: 15_000,
  landingFuelFractionPpm: 4_500,
  reserveFuelFractionPpm: 35_000,
  watFlatRatedAltitudeMeters: 1100,
  watClimbWeightLossPpmPerMeter: 95,
  serviceCeilingMeters: 6100,
  highPlateauCertified: false,
};

const YK42D_MZFW_TIGHT: RealPhysicsAircraftType = {
  id: asAircraftTypeId('AC_YK42D'),
  modelCode: 'YK42D',
  icaoTypeCode: 'YK42',
  manufacturer: 'Yakovlev',
  family: 'Yakovlev Yak-42',
  name: 'Yakovlev Yak-42D',
  category: 'narrowbody',
  introYear: 1988,
  inProduction: false,
  engineCount: 3,
  propulsionType: 'turbofan',
  economySeats: 112,
  maxExitSeats: 120,
  rangeMeters: 2_900_000,
  maxFuelRangeMeters: 6_289_305,
  cruiseKmh: 750,
  turnaroundMinutes: 34,
  fuelBurnKgPerKmMilli: 2951,
  fixedFuelKgMilli: 264_500,
  maintenanceCentsPerBlockHour: 183_000,
  crewCentsPerBlockHour: 125_500,
  purchasePriceCents: '2100000000',
  minRunwayLengthMeters: 1800,
  takeoffRunwayMtowSlMeters: 1800,
  landingRunwayMlwSlMeters: 1450,
  bareEmptyWeightKg: 32_835,
  operatingEmptyWeightKg: 34_515,
  maxZeroFuelWeightKg: 45_500,
  maxLandingWeightKg: 51_000,
  maxTakeoffWeightKg: 57_500,
  maxFuelCapacityKg: 18_500,
  cabinLengthCm: 1501,
  cabinWidthCm: 360,
  aisleCount: 1,
  standardEconomyAbreast: 6,
  maxEconomyAbreast: 6,
  defaultCabinLayout: {
    slimline_economy: 0,
    standard_economy: 112,
    premium_economy: 0,
    regional_business: 0,
    lie_flat_business: 0,
    first_suite: 0,
  },
  breguetRangeKm: 17_607,
  taxiFuelKg: 138,
  climbFuelFractionPpm: 22_000,
  landingFuelFractionPpm: 6_000,
  reserveFuelFractionPpm: 42_000,
  watFlatRatedAltitudeMeters: 1450,
  watClimbWeightLossPpmPerMeter: 85,
  serviceCeilingMeters: 9600,
  highPlateauCertified: false,
};

const LEGACY_NB180: AircraftTypeFixture = {
  id: asAircraftTypeId('AC_NB_180'),
  modelCode: 'SYN-N180',
  manufacturer: 'AeroSynth',
  name: 'Narrowbody 180',
  economySeats: 180,
  rangeMeters: 6_100_000,
  cruiseKmh: 840,
  turnaroundMinutes: 40,
  fuelBurnKgPerKmMilli: 2650,
  fixedFuelKgMilli: 320_000,
  maintenanceCentsPerBlockHour: 185_000,
  crewCentsPerBlockHour: 135_000,
  purchasePriceCents: '5200000000',
  minRunwayLengthMeters: 2050,
};

function makeAirport(
  overrides: Omit<Partial<PublicAirportView>, 'id'> & { readonly id: string; readonly iataCode: string },
): PublicAirportView {
  return {
    id: asAirportId(overrides.id),
    iataCode: overrides.iataCode,
    icaoCode: overrides.icaoCode ?? `K${overrides.iataCode}`,
    name: overrides.name ?? `${overrides.iataCode} Airport`,
    city: overrides.city ?? overrides.iataCode,
    country: overrides.country ?? 'US',
    region: overrides.region ?? 'NA',
    latitudeMicrodeg: overrides.latitudeMicrodeg ?? 40_000_000,
    longitudeMicrodeg: overrides.longitudeMicrodeg ?? -73_000_000,
    elevationMeters: overrides.elevationMeters ?? 10,
    ...(overrides.plateauCategory !== undefined ? { plateauCategory: overrides.plateauCategory } : {}),
    populationCatchment: overrides.populationCatchment ?? 2_000_000,
    incomeIndexBps: overrides.incomeIndexBps ?? 10_000,
    tourismIndexBps: overrides.tourismIndexBps ?? 10_000,
    runwayCount: overrides.runwayCount ?? 2,
    longestRunwayMeters: overrides.longestRunwayMeters ?? 3_500,
    runwayEfficiencyBps: overrides.runwayEfficiencyBps ?? 8_500,
    capacityProvenance: 'published',
    capacitySourceVersion: 'test-v1',
    movementsPerHour: overrides.movementsPerHour ?? 60,
    movementsPer15Minutes: overrides.movementsPer15Minutes ?? 18,
    departureFeeCents: 100_000,
    arrivalFeeCents: 100_000,
    utcOffsetMinutes: overrides.utcOffsetMinutes ?? 0,
  };
}

describe('aircraftPhysicsUi helpers (presets, binary-search Auto-Cap, filters & route batching)', () => {
  it('generates valid deterministic presets across light, narrowbody, widebody, and MZFW-tight frames', () => {
    const models: readonly RealPhysicsAircraftType[] = [
      A320NEO,
      E190_NON_PLATEAU,
      B777_300ER,
      L410NG_MZFW_TIGHT,
      YK42D_MZFW_TIGHT,
    ];

    for (const model of models) {
      for (const presetId of CABIN_PRESET_IDS) {
        const cfg = buildCabinPresetConfig(model, presetId);
        expect(cfg.sections.length).toBeGreaterThan(0);
        const stats = computeConfiguredCabinStats(model, cfg.sections);
        expect(stats.validMinSeats).toBe(true);
        expect(stats.validAbreast).toBe(true);
        expect(stats.validExitLimit).toBe(true);
        expect(stats.validFloorLength).toBe(true);
        // Every non-factory preset is strictly guaranteed to fit within MZFW even on MZFW-tight frames
        if (presetId !== 'factory_standard') {
          expect(stats.validMzfw).toBe(true);
          expect(stats.valid).toBe(true);
        }
      }
    }

    // Ultra-Long-Haul Premium reduces payload mass and unlocks strictly longer sea-level range than High-Density Slimline
    const hdStats = computeConfiguredCabinStats(
      B777_300ER,
      buildCabinPresetConfig(B777_300ER, 'high_density_slimline').sections,
    );
    const ulhStats = computeConfiguredCabinStats(
      B777_300ER,
      buildCabinPresetConfig(B777_300ER, 'ultra_long_haul_premium').sections,
    );
    const hdEnv = computeAllowedFlightEnvelope(B777_300ER, hdStats.zeroFuelWeightKg);
    const ulhEnv = computeAllowedFlightEnvelope(B777_300ER, ulhStats.zeroFuelWeightKg);
    expect(hdEnv.allowed).toBe(true);
    expect(ulhEnv.allowed).toBe(true);
    expect(ulhEnv.maxAllowedDistanceMeters).toBeGreaterThan(hdEnv.maxAllowedDistanceMeters);
  });

  it('unlocks short-runway LCY-style (1,500m) and high-plateau LXA-style (3,570m, non-certified) routes via Auto-Cap binary search', () => {
    const lcyShort = makeAirport({
      id: 'APT_LCY',
      iataCode: 'LCY',
      elevationMeters: 6,
      longestRunwayMeters: 1_508,
      plateauCategory: 'standard',
    });
    const fraHub = makeAirport({
      id: 'APT_FRA',
      iataCode: 'FRA',
      elevationMeters: 111,
      longestRunwayMeters: 4_000,
      plateauCategory: 'standard',
    });

    // Embraer E190 needs 2,056m at MTOW; on a 1,508m LCY runway + 2,600km sector, full load fails origin runway
    const fullLcy = evaluateLegDispatchTelemetry({
      aircraftType: E190_NON_PLATEAU,
      origin: lcyShort,
      destination: fraHub,
      distanceMeters: 2_600_000,
    });
    expect(fullLcy.feasible).toBe(false);
    expect(fullLcy.mtowGoverningLimit).toBe('origin_runway');

    const lcyAutoCap = findMaxLegalBoardedPassengers({
      aircraftType: E190_NON_PLATEAU,
      origin: lcyShort,
      destination: fraHub,
      distanceMeters: 2_600_000,
    });
    expect(lcyAutoCap.feasible).toBe(true);
    if (lcyAutoCap.feasible) {
      expect(lcyAutoCap.maxPassengers).toBeGreaterThan(0);
      expect(lcyAutoCap.maxPassengers).toBeLessThan(E190_NON_PLATEAU.economySeats);
      // Confirm maxPassengers is feasible and maxPassengers + 1 is NOT
      const atCap = evaluateLegDispatchTelemetry({
        aircraftType: E190_NON_PLATEAU,
        maxBoardedPassengers: lcyAutoCap.maxPassengers,
        origin: lcyShort,
        destination: fraHub,
        distanceMeters: 2_600_000,
      });
      const aboveCap = evaluateLegDispatchTelemetry({
        aircraftType: E190_NON_PLATEAU,
        maxBoardedPassengers: lcyAutoCap.maxPassengers + 1,
        origin: lcyShort,
        destination: fraHub,
        distanceMeters: 2_600_000,
      });
      expect(atCap.feasible).toBe(true);
      expect(aboveCap.feasible).toBe(false);
    }

    // LXA high-plateau departure (3,570m elev, 4,000m runway):
    // 1) Non-highPlateauCertified E190 MUST be hard-blocked with high_plateau_uncertified (0 seats legal)!
    const lxaHighPlateau = makeAirport({
      id: 'APT_LXA',
      iataCode: 'LXA',
      elevationMeters: 3_570,
      longestRunwayMeters: 4_000,
      plateauCategory: 'high_plateau',
    });
    expect(E190_NON_PLATEAU.highPlateauCertified).toBe(false);
    expect(resolveAirportPlateauCategory(lxaHighPlateau)).toBe('high_plateau');

    const fullLxaUncert = evaluateLegDispatchTelemetry({
      aircraftType: E190_NON_PLATEAU,
      origin: lxaHighPlateau,
      destination: fraHub,
      distanceMeters: 1_500_000,
    });
    expect(fullLxaUncert.feasible).toBe(false);
    expect(fullLxaUncert.bottleneck).toBe('high_plateau_uncertified');

    const uncertAutoCap = findMaxLegalBoardedPassengers({
      aircraftType: E190_NON_PLATEAU,
      origin: lxaHighPlateau,
      destination: fraHub,
      distanceMeters: 1_500_000,
    });
    expect(uncertAutoCap.feasible).toBe(false);
    if (!uncertAutoCap.feasible) {
      expect(uncertAutoCap.reason).toBe('high_plateau_uncertified');
    }

    // 2) High-plateau certified model at LXA is still subject to WAT climb limits and unlocks via Auto-Cap!
    const certifiedE190 = { ...E190_NON_PLATEAU, highPlateauCertified: true };
    const fullLxaCert = evaluateLegDispatchTelemetry({
      aircraftType: certifiedE190,
      origin: lxaHighPlateau,
      destination: fraHub,
      distanceMeters: 1_500_000,
    });
    expect(fullLxaCert.feasible).toBe(false);
    expect(fullLxaCert.mtowGoverningLimit).toBe('wat_climb');

    const lxaAutoCap = findMaxLegalBoardedPassengers({
      aircraftType: certifiedE190,
      origin: lxaHighPlateau,
      destination: fraHub,
      distanceMeters: 1_500_000,
    });
    expect(lxaAutoCap.feasible).toBe(true);
    if (lxaAutoCap.feasible) {
      expect(lxaAutoCap.maxPassengers).toBeGreaterThan(0);
      expect(lxaAutoCap.maxPassengers).toBeLessThan(certifiedE190.economySeats);
    }
  });

  it('resolves mzfw_exceeded on MZFW-tight factory frames (AC_L410NG & AC_YK42D) and detects impossible routes', () => {
    const seaLevelA = makeAirport({ id: 'APT_A', iataCode: 'AAA', elevationMeters: 20, longestRunwayMeters: 3_000 });
    const seaLevelB = makeAirport({ id: 'APT_B', iataCode: 'BBB', elevationMeters: 20, longestRunwayMeters: 3_000 });

    // AC_L410NG: 4,080 + 19*100 = 5,980 > 5,950 MZFW (18 pax max)
    expect(computeMaxPaxWithinMzfw(L410NG_MZFW_TIGHT, [{ seatClassId: 'standard_economy', seats: 19, abreast: 3 }])).toBe(18);
    const l410Full = evaluateLegDispatchTelemetry({
      aircraftType: L410NG_MZFW_TIGHT,
      origin: seaLevelA,
      destination: seaLevelB,
      distanceMeters: 500_000,
    });
    expect(l410Full.feasible).toBe(false);
    expect(l410Full.bottleneck).toBe('mzfw_exceeded');
    const l410Cap = findMaxLegalBoardedPassengers({
      aircraftType: L410NG_MZFW_TIGHT,
      origin: seaLevelA,
      destination: seaLevelB,
      distanceMeters: 500_000,
    });
    expect(l410Cap).toMatchObject({ feasible: true, maxPassengers: 18 });

    // AC_YK42D: 34,515 + 112*100 = 45,715 > 45,500 MZFW (109 pax max)
    const yk42Cap = findMaxLegalBoardedPassengers({
      aircraftType: YK42D_MZFW_TIGHT,
      origin: seaLevelA,
      destination: seaLevelB,
      distanceMeters: 1_500_000,
    });
    expect(yk42Cap).toMatchObject({ feasible: true, maxPassengers: 109 });

    // Impossible even at 1 passenger: 400m airstrip with B777-300ER
    const tinyStrip = makeAirport({ id: 'APT_TINY', iataCode: 'TNY', elevationMeters: 0, longestRunwayMeters: 400 });
    const impossible = findMaxLegalBoardedPassengers({
      aircraftType: B777_300ER,
      origin: tinyStrip,
      destination: seaLevelB,
      distanceMeters: 2_000_000,
    });
    expect(impossible.feasible).toBe(false);
  });

  it('filters multi-decade catalogs cleanly and compiles maxBoardedPassengers (and null clears) into UpsertService commands', () => {
    const catalog: readonly AircraftTypeFixture[] = [A320NEO, E190_NON_PLATEAU, B777_300ER, L410NG_MZFW_TIGHT];
    expect(hasExtendedAircraftCatalogMetadata(catalog)).toBe(true);
    expect(hasExtendedAircraftCatalogMetadata([LEGACY_NB180])).toBe(false);

    expect(filterAircraftCatalog(catalog, { category: 'all', era: 'all_eras', search: '' })).toHaveLength(4);
    expect(filterAircraftCatalog(catalog, { category: 'all', era: 'in_production', search: '' }).map((a) => a.id)).toEqual([
      A320NEO.id,
      L410NG_MZFW_TIGHT.id,
    ]);
    expect(filterAircraftCatalog(catalog, { category: 'widebody', era: 'all_eras', search: 'b77w' }).map((a) => a.id)).toEqual([
      B777_300ER.id,
    ]);

    const orig = makeAirport({ id: 'APT_JFK', iataCode: 'JFK', elevationMeters: 4, longestRunwayMeters: 4_423 });
    const dest = makeAirport({ id: 'APT_LXA', iataCode: 'LXA', elevationMeters: 3_570, longestRunwayMeters: 4_000, plateauCategory: 'high_plateau' });
    const airportMap = new Map<string, PublicAirportView>([
      [orig.id, orig],
      [dest.id, dest],
    ]);
    const existingServices: readonly RouteServiceView[] = [
      {
        id: asServiceId('SVC_JFK_LXA'),
        airlineId: asAirlineId('al-1'),
        originId: orig.id,
        destinationId: dest.id,
        fareCents: '40000',
        maxBoardedPassengers: 120,
        lifecycle: 'active',
        discontinueEffectiveMinute: null,
      },
    ];
    const legs = expandStopChainToLegs([orig.id, dest.id], 'out_and_back', 45);
    const resolved = derivePhysicalServicesForLegs({
      legs,
      existingOwnServices: existingServices,
      airportById: airportMap,
      aircraftType: A320NEO,
      overrides: {
        // Clear existing cap on outbound, set explicit cap on return
        'APT_JFK->APT_LXA': { maxBoardedPassengers: null },
        'APT_LXA->APT_JFK': { maxBoardedPassengers: 110 },
      },
    });
    expect(resolved[0]?.maxBoardedPassengers).toBeNull();
    expect(resolved[0]?.clearsExistingCap).toBe(true);
    expect(resolved[1]?.maxBoardedPassengers).toBe(110);

    const rotations = buildMultiLegRotations({
      aircraftRef: { batchRef: 'new-ac-1' },
      legs,
      serviceIdByPair: new Map(resolved.map((s) => [s.pairKey, s.serviceId])),
      daysOfWeek: [0, 2, 4],
      lockedLocalHour: 8,
      lockedLocalMinute: 0,
      lockMode: 'departure',
      firstLegOriginUtcOffsetMinutes: 0,
      firstLegDestUtcOffsetMinutes: 0,
      firstLegBlockMinutes: 200,
    });
    const batch = compileAtomicMultiStopBatch({
      batchTag: 'cap-test',
      worldId: asWorldId('w-cap'),
      airlineId: asAirlineId('al-1'),
      expectedVersion: 1,
      aircraftRef: { batchRef: 'new-ac-1' },
      resolvedServices: resolved,
      throughOffers: [],
      rotations,
      effectiveFromMinute: 10_080,
    });
    const upserts = batch.commands
      .map((c) => c.command)
      .filter((c) => c.kind === 'UpsertService');
    expect(upserts[0]).toMatchObject({ kind: 'UpsertService', maxBoardedPassengers: null });
    expect(upserts[1]).toMatchObject({ kind: 'UpsertService', maxBoardedPassengers: 110 });
  });
});
