import { describe, expect, it } from 'vitest';
import {
  AIRLINE_POLICY_COOLDOWN_MINUTES,
  CatalogBundleSchema,
  DEFAULT_AIRLINE_POLICY,
  MINUTES_PER_WEEK,
  REAL_AIRCRAFT_COMMONALITY_BY_ID,
  SYNTHETIC_AIRCRAFT_COMMONALITY_BY_ID,
  asAircraftTypeId,
  asAirlineId,
  asAirportId,
  asBatchId,
  asCatalogId,
  asCommandId,
  asDistanceMeters,
  asFlightLineId,
  asRevisionId,
  asRotationId,
  asServiceId,
  asSimMinute,
  asWorldId,
  canAircraftSupportSeatClass,
  computeFleetCommonalityMetrics,
  computeMaxSeatsAbreastForClass,
  resolveAircraftCommonality,
  type AircraftCabinConfig,
  type AirlinePolicyState,
  type CatalogBundle,
  type CommandBatch,
  type RealPhysicsAircraftType,
} from '@airline-tycoon/shared';
import {
  BOOKING_WAVE_MINUTES,
  advanceRealtimeTicks,
  applyCommandBatch,
  applyRealtimeCommandBatch,
  clearEpochItineraryPoolCacheForTesting,
  computeAirlineFleetCommonality,
  computeLegOperatingCost,
  computeRolling7dAirlineFinancials,
  computeRolling7dServiceTraffic,
  computeWorldStateHash,
  createCatalogIndex,
  createInitialWorldState,
  deserializeWorldStateFromJson,
  enumerateCohortCandidates,
  enumerateCohortCandidatesReference,
  forecastCommandBatch,
  generateCohortsForBookingEpoch,
  getEffectiveAirlinePolicy,
  getEffectivePremiumnessReputationBps,
  getEffectiveSatisfactionReputationBps,
  getEffectiveStaffProficiencyBps,
  getOrBuildCachedEpochItineraryPool,
  projectWorldStateForActor,
  serializeCanonicalWorldState,
  serializeWorldStateToJson,
  stepAirlineBrandAndProficiencyForWave,
  stepStaffProficiencyWave,
  validateWorldStateInvariants,
  verifyAccountingEquation,
  type RollingSettledLegRecord,
  type WorldState,
} from './index.js';

function must<T>(value: T | undefined, label = 'value'): T {
  if (value === undefined) {
    throw new Error(`Expected defined ${label}`);
  }
  return value;
}

interface MinimalNodeFs {
  readFileSync(filePath: string, encoding: 'utf8'): string;
  existsSync(filePath: string): boolean;
}

async function loadFixtureJson(relPath: string): Promise<CatalogBundle> {
  const fsSpecifier: string = 'node:fs';
  const fsMod = (await import(fsSpecifier)) as MinimalNodeFs;
  const resolved = fsMod.existsSync(relPath) ? relPath : `../../${relPath}`;
  const raw = fsMod.readFileSync(resolved, 'utf8');
  return CatalogBundleSchema.parse(JSON.parse(raw));
}

const WORLD_ID = asWorldId('world-ai1-carrier-positioning');
const CATALOG_ID = asCatalogId('cat-ai1-carrier-positioning');
const PLAYER_ID = asAirlineId('AIRLINE_PLAYER');
const RIVAL_ID = asAirlineId('AIRLINE_RIVAL');

const APT_HUB = asAirportId('APT_HUB');
const APT_SPOKE = asAirportId('APT_SPOKE');
const APT_LONG = asAirportId('APT_LONG');

function makeRealAircraftType(params: {
  readonly id: string;
  readonly modelCode: string;
  readonly icaoTypeCode: string;
  readonly manufacturer: string;
  readonly family: string;
  readonly name: string;
  readonly category: 'regional' | 'narrowbody' | 'widebody';
  readonly maintenanceFamily?: string;
  readonly cockpitGroup?: string;
  readonly cabinLengthCm: number;
  readonly cabinWidthCm: number;
  readonly aisleCount: 1 | 2;
  readonly standardEconomyAbreast: number;
  readonly maxEconomyAbreast: number;
  readonly economySeats: number;
  readonly maxExitSeats: number;
  readonly rangeMeters: number;
  readonly cruiseKmh: number;
  readonly turnaroundMinutes: number;
  readonly maintenanceCentsPerBlockHour: number;
  readonly crewCentsPerBlockHour: number;
  readonly purchasePriceCents: string;
  readonly defaultCabinLayout: RealPhysicsAircraftType['defaultCabinLayout'];
  readonly bareEmptyWeightKg: number;
  readonly operatingEmptyWeightKg: number;
  readonly maxZeroFuelWeightKg: number;
  readonly maxLandingWeightKg: number;
  readonly maxTakeoffWeightKg: number;
  readonly maxFuelCapacityKg: number;
  readonly breguetRangeKm: number;
}): RealPhysicsAircraftType {
  return {
    id: asAircraftTypeId(params.id),
    modelCode: params.modelCode,
    icaoTypeCode: params.icaoTypeCode,
    manufacturer: params.manufacturer,
    family: params.family,
    name: params.name,
    category: params.category,
    ...(params.maintenanceFamily !== undefined
      ? { maintenanceFamily: params.maintenanceFamily }
      : {}),
    ...(params.cockpitGroup !== undefined ? { cockpitGroup: params.cockpitGroup } : {}),
    introYear: 2020,
    inProduction: true,
    engineCount: 2,
    propulsionType: 'turbofan',
    economySeats: params.economySeats,
    maxExitSeats: params.maxExitSeats,
    rangeMeters: asDistanceMeters(params.rangeMeters),
    maxFuelRangeMeters: asDistanceMeters(params.rangeMeters + 1_200_000),
    cruiseKmh: params.cruiseKmh,
    turnaroundMinutes: params.turnaroundMinutes,
    fuelBurnKgPerKmMilli: params.category === 'widebody' ? 5_400 : 2_400,
    fixedFuelKgMilli: params.category === 'widebody' ? 500_000 : 200_000,
    maintenanceCentsPerBlockHour: params.maintenanceCentsPerBlockHour,
    crewCentsPerBlockHour: params.crewCentsPerBlockHour,
    purchasePriceCents: params.purchasePriceCents,
    minRunwayLengthMeters: 1_500,
    takeoffRunwayMtowSlMeters: 1_900,
    landingRunwayMlwSlMeters: 1_550,
    bareEmptyWeightKg: params.bareEmptyWeightKg,
    operatingEmptyWeightKg: params.operatingEmptyWeightKg,
    maxZeroFuelWeightKg: params.maxZeroFuelWeightKg,
    maxLandingWeightKg: params.maxLandingWeightKg,
    maxTakeoffWeightKg: params.maxTakeoffWeightKg,
    maxFuelCapacityKg: params.maxFuelCapacityKg,
    cabinLengthCm: params.cabinLengthCm,
    cabinWidthCm: params.cabinWidthCm,
    aisleCount: params.aisleCount,
    standardEconomyAbreast: params.standardEconomyAbreast,
    maxEconomyAbreast: params.maxEconomyAbreast,
    defaultCabinLayout: params.defaultCabinLayout,
    breguetRangeKm: params.breguetRangeKm,
    taxiFuelKg: 200,
    climbFuelFractionPpm: 15_000,
    landingFuelFractionPpm: 5_000,
    reserveFuelFractionPpm: 40_000,
    watFlatRatedAltitudeMeters: 1_500,
    watClimbWeightLossPpmPerMeter: 45,
    serviceCeilingMeters: 12_500,
    highPlateauCertified: true,
  };
}

// Narrow regional turboprop/commuter cabin (width 255 cm: cannot fit Lie-Flat or First suites!)
const TYPE_ATR72 = makeRealAircraftType({
  id: 'AC_AT72_600',
  modelCode: 'AT76',
  icaoTypeCode: 'AT76',
  manufacturer: 'ATR',
  family: 'ATR 72',
  name: 'ATR 72-600',
  category: 'regional',
  cabinLengthCm: 1_790,
  cabinWidthCm: 255,
  aisleCount: 1,
  standardEconomyAbreast: 4,
  maxEconomyAbreast: 4,
  economySeats: 72,
  maxExitSeats: 78,
  rangeMeters: 1_530_000,
  cruiseKmh: 510,
  turnaroundMinutes: 25,
  maintenanceCentsPerBlockHour: 76_000,
  crewCentsPerBlockHour: 68_000,
  purchasePriceCents: '2600000000',
  defaultCabinLayout: {
    slimline_economy: 0,
    standard_economy: 72,
    premium_economy: 0,
    regional_business: 0,
    lie_flat_business: 0,
    first_suite: 0,
  },
  bareEmptyWeightKg: 12_200,
  operatingEmptyWeightKg: 13_500,
  maxZeroFuelWeightKg: 21_000,
  maxLandingWeightKg: 22_350,
  maxTakeoffWeightKg: 23_000,
  maxFuelCapacityKg: 5_000,
  breguetRangeKm: 9_000,
});

const TYPE_A320NEO = makeRealAircraftType({
  id: 'AC_A320NEO',
  modelCode: 'A20N',
  icaoTypeCode: 'A20N',
  manufacturer: 'Airbus',
  family: 'A320neo',
  name: 'Airbus A320neo',
  category: 'narrowbody',
  cabinLengthCm: 2_750,
  cabinWidthCm: 370,
  aisleCount: 1,
  standardEconomyAbreast: 6,
  maxEconomyAbreast: 6,
  economySeats: 180,
  maxExitSeats: 194,
  rangeMeters: 6_300_000,
  cruiseKmh: 833,
  turnaroundMinutes: 35,
  maintenanceCentsPerBlockHour: 172_000,
  crewCentsPerBlockHour: 138_000,
  purchasePriceCents: '5200000000',
  defaultCabinLayout: {
    slimline_economy: 0,
    standard_economy: 150,
    premium_economy: 0,
    regional_business: 16,
    lie_flat_business: 0,
    first_suite: 0,
  },
  bareEmptyWeightKg: 40_500,
  operatingEmptyWeightKg: 44_300,
  maxZeroFuelWeightKg: 64_300,
  maxLandingWeightKg: 67_400,
  maxTakeoffWeightKg: 79_000,
  maxFuelCapacityKg: 21_500,
  breguetRangeKm: 24_500,
});

const TYPE_A321NEO = makeRealAircraftType({
  id: 'AC_A321NEO',
  modelCode: 'A21N',
  icaoTypeCode: 'A21N',
  manufacturer: 'Airbus',
  family: 'A320neo',
  name: 'Airbus A321neo',
  category: 'narrowbody',
  cabinLengthCm: 3_440,
  cabinWidthCm: 370,
  aisleCount: 1,
  standardEconomyAbreast: 6,
  maxEconomyAbreast: 6,
  economySeats: 206,
  maxExitSeats: 244,
  rangeMeters: 7_400_000,
  cruiseKmh: 838,
  turnaroundMinutes: 40,
  maintenanceCentsPerBlockHour: 192_000,
  crewCentsPerBlockHour: 146_000,
  purchasePriceCents: '6100000000',
  defaultCabinLayout: {
    slimline_economy: 0,
    standard_economy: 162,
    premium_economy: 18,
    regional_business: 16,
    lie_flat_business: 0,
    first_suite: 0,
  },
  bareEmptyWeightKg: 46_000,
  operatingEmptyWeightKg: 50_100,
  maxZeroFuelWeightKg: 75_600,
  maxLandingWeightKg: 79_200,
  maxTakeoffWeightKg: 97_000,
  maxFuelCapacityKg: 26_700,
  breguetRangeKm: 27_500,
});

// Widebody sharing AIRBUS_FBW cockpit with A320neo/A321neo (supports 4-abreast Lie-Flat & 3-abreast First!)
const TYPE_A350 = makeRealAircraftType({
  id: 'AC_A350_900',
  modelCode: 'A359',
  icaoTypeCode: 'A359',
  manufacturer: 'Airbus',
  family: 'A350',
  name: 'Airbus A350-900',
  category: 'widebody',
  cabinLengthCm: 5_100,
  cabinWidthCm: 561,
  aisleCount: 2,
  standardEconomyAbreast: 9,
  maxEconomyAbreast: 10,
  economySeats: 325,
  maxExitSeats: 440,
  rangeMeters: 15_000_000,
  cruiseKmh: 903,
  turnaroundMinutes: 75,
  maintenanceCentsPerBlockHour: 368_000,
  crewCentsPerBlockHour: 226_500,
  purchasePriceCents: '14500000000',
  defaultCabinLayout: {
    slimline_economy: 0,
    standard_economy: 234,
    premium_economy: 32,
    regional_business: 0,
    lie_flat_business: 36,
    first_suite: 6,
  },
  bareEmptyWeightKg: 132_000,
  operatingEmptyWeightKg: 142_400,
  maxZeroFuelWeightKg: 195_700,
  maxLandingWeightKg: 207_000,
  maxTakeoffWeightKg: 280_000,
  maxFuelCapacityKg: 110_500,
  breguetRangeKm: 44_000,
});

// Widebody in an unrelated cockpit group (BOEING_777_787)
const TYPE_B789 = makeRealAircraftType({
  id: 'AC_B787_9',
  modelCode: 'B789',
  icaoTypeCode: 'B789',
  manufacturer: 'Boeing',
  family: '787 Dreamliner',
  name: 'Boeing 787-9',
  category: 'widebody',
  cabinLengthCm: 4_750,
  cabinWidthCm: 549,
  aisleCount: 2,
  standardEconomyAbreast: 9,
  maxEconomyAbreast: 9,
  economySeats: 296,
  maxExitSeats: 420,
  rangeMeters: 14_010_000,
  cruiseKmh: 903,
  turnaroundMinutes: 70,
  maintenanceCentsPerBlockHour: 353_500,
  crewCentsPerBlockHour: 223_000,
  purchasePriceCents: '13800000000',
  defaultCabinLayout: {
    slimline_economy: 0,
    standard_economy: 216,
    premium_economy: 28,
    regional_business: 0,
    lie_flat_business: 32,
    first_suite: 6,
  },
  bareEmptyWeightKg: 119_000,
  operatingEmptyWeightKg: 128_850,
  maxZeroFuelWeightKg: 181_436,
  maxLandingWeightKg: 192_776,
  maxTakeoffWeightKg: 254_011,
  maxFuelCapacityKg: 101_323,
  breguetRangeKm: 42_000,
});

const SYNTHETIC_BUNDLE = CatalogBundleSchema.parse({
  catalogId: CATALOG_ID,
  version: '1.0.0-ai1',
  provenance: 'synthetic-ai1',
  licenseId: 'PROJECT-SYNTHETIC',
  airports: [
    {
      id: APT_HUB,
      iataCode: 'HUB',
      icaoCode: 'KHUB',
      name: 'Flagship Hub',
      city: 'Hub City',
      country: 'US',
      region: 'NA',
      latitudeMicrodeg: 40_640_000,
      longitudeMicrodeg: -73_780_000,
      elevationMeters: 12,
      populationCatchment: 18_500_000,
      incomeIndexBps: 14_200,
      tourismIndexBps: 11_500,
      runwayCount: 4,
      longestRunwayMeters: 4_200,
      runwayEfficiencyBps: 8_500,
      capacityProvenance: 'published',
      capacitySourceVersion: 'v1',
      movementsPerHour: 120,
      movementsPer15Minutes: 34,
      arrivalFeeCents: 45_000,
      departureFeeCents: 45_000,
      utcOffsetMinutes: -300,
    },
    {
      id: APT_SPOKE,
      iataCode: 'SPK',
      icaoCode: 'KSPK',
      name: 'Regional Spoke',
      city: 'Spoke Town',
      country: 'US',
      region: 'NA',
      latitudeMicrodeg: 42_360_000,
      longitudeMicrodeg: -71_010_000,
      elevationMeters: 18,
      populationCatchment: 4_200_000,
      incomeIndexBps: 12_800,
      tourismIndexBps: 10_400,
      runwayCount: 2,
      longestRunwayMeters: 3_000,
      runwayEfficiencyBps: 8_500,
      capacityProvenance: 'published',
      capacitySourceVersion: 'v1',
      movementsPerHour: 60,
      movementsPer15Minutes: 18,
      arrivalFeeCents: 22_000,
      departureFeeCents: 22_000,
      utcOffsetMinutes: -300,
    },
    {
      id: APT_LONG,
      iataCode: 'LNG',
      icaoCode: 'EGLL',
      name: 'Transoceanic Hub',
      city: 'Longville',
      country: 'GB',
      region: 'EU',
      latitudeMicrodeg: 51_470_000,
      longitudeMicrodeg: -454_000,
      elevationMeters: 25,
      populationCatchment: 16_000_000,
      incomeIndexBps: 14_500,
      tourismIndexBps: 13_000,
      runwayCount: 2,
      longestRunwayMeters: 3_900,
      runwayEfficiencyBps: 8_500,
      capacityProvenance: 'published',
      capacitySourceVersion: 'v1',
      movementsPerHour: 96,
      movementsPer15Minutes: 26,
      arrivalFeeCents: 55_000,
      departureFeeCents: 55_000,
      utcOffsetMinutes: 0,
    },
  ],
  aircraftTypes: [TYPE_ATR72, TYPE_A320NEO, TYPE_A321NEO, TYPE_A350, TYPE_B789],
});

const SYNTHETIC_CATALOG = createCatalogIndex(SYNTHETIC_BUNDLE);

function createV1World(seed = 'ai1-seed-01'): WorldState {
  return createInitialWorldState({
    worldId: WORLD_ID,
    ownerId: 'player-ai1',
    name: 'AI-1 Positioning World',
    seed,
    catalogId: CATALOG_ID,
    catalogVersion: SYNTHETIC_BUNDLE.version,
    clockMode: 'realtime',
    carrierPositioningMode: 'v1',
    airlines: [
      {
        id: PLAYER_ID,
        name: 'Player Carrier',
        isHuman: true,
        homeAirportId: APT_HUB,
        startingCashCents: 90_000_000_000n,
      },
      {
        id: RIVAL_ID,
        name: 'Rival Carrier',
        isHuman: false,
        homeAirportId: APT_HUB,
        startingCashCents: 90_000_000_000n,
      },
    ],
  }).state;
}

describe('ADR 0016 AI-1 — Decoupled Commonality, Salary/Proficiency, Ancillaries, Reputation & Nested Logit Physics', () => {
  it('1. maps all 144 real-world models + synthetic fixtures exhaustively with 1 <= C <= F <= M and authentic cockpit/maintenance boundaries', async () => {
    const realBundle = await loadFixtureJson('data/fixtures/catalog-real-iata-5000-v1.json');
    const mvp100Bundle = await loadFixtureJson('data/fixtures/catalog-mvp-100-v1.json');
    const m0Bundle = await loadFixtureJson('data/fixtures/catalog-m0-v1.json');

    expect(realBundle.aircraftTypes).toHaveLength(144);
    expect(Object.keys(REAL_AIRCRAFT_COMMONALITY_BY_ID)).toHaveLength(144);

    const familySet = new Set<string>();
    const cockpitSet = new Set<string>();
    const cockpitByFamily = new Map<string, string>();

    for (const acType of realBundle.aircraftTypes) {
      expect(REAL_AIRCRAFT_COMMONALITY_BY_ID[acType.id]).toBeDefined();
      const resolved = resolveAircraftCommonality(acType);
      expect(resolved.maintenanceFamily.startsWith('UNKNOWN:')).toBe(false);
      expect(resolved.cockpitGroup.startsWith('UNKNOWN:')).toBe(false);
      familySet.add(resolved.maintenanceFamily);
      cockpitSet.add(resolved.cockpitGroup);

      // Functional consistency: every maintenanceFamily maps to exactly one cockpitGroup,
      // which algebraically guarantees 1 <= C <= F <= M for ALL 2^144 - 1 non-empty fleet subsets!
      const priorCockpit = cockpitByFamily.get(resolved.maintenanceFamily);
      if (priorCockpit !== undefined) {
        expect(resolved.cockpitGroup).toBe(priorCockpit);
      } else {
        cockpitByFamily.set(resolved.maintenanceFamily, resolved.cockpitGroup);
      }
    }

    expect(familySet.size).toBe(64);
    expect(cockpitSet.size).toBe(54);

    for (const synBundle of [mvp100Bundle, m0Bundle]) {
      for (const acType of synBundle.aircraftTypes) {
        expect(SYNTHETIC_AIRCRAFT_COMMONALITY_BY_ID[acType.id]).toBeDefined();
        const resolved = resolveAircraftCommonality(acType);
        expect(resolved.maintenanceFamily.startsWith('UNKNOWN:')).toBe(false);
        expect(resolved.cockpitGroup.startsWith('UNKNOWN:')).toBe(false);
      }
    }

    // Verify aerospace lineage splits & shared-cockpit groupings per ADR 0016 §2.2.2
    const byId = new Map(realBundle.aircraftTypes.map((t) => [t.id, t] as const));
    const mustType = (id: string) => {
      const found = byId.get(asAircraftTypeId(id));
      expect(found, `Missing real catalog model ${id}`).toBeDefined();
      if (!found) throw new Error(`Missing ${id}`);
      return found;
    };

    // Airbus FBW vs A220 vs A300/A310
    expect(resolveAircraftCommonality(mustType('AC_A320NEO'))).toEqual({
      maintenanceFamily: 'A320_FAM',
      cockpitGroup: 'AIRBUS_FBW',
    });
    expect(resolveAircraftCommonality(mustType('AC_A350_900'))).toEqual({
      maintenanceFamily: 'A350_FAM',
      cockpitGroup: 'AIRBUS_FBW',
    });
    expect(resolveAircraftCommonality(mustType('AC_A220_300'))).toEqual({
      maintenanceFamily: 'A220_FAM',
      cockpitGroup: 'AIRBUS_A220',
    });
    expect(resolveAircraftCommonality(mustType('AC_A300_600R'))).toEqual({
      maintenanceFamily: 'A300_A310_FAM',
      cockpitGroup: 'AIRBUS_A300_A310',
    });

    // Boeing 737 NG+MAX merged maintenance family vs Classic vs Original sharing BOEING_737 cockpit
    expect(resolveAircraftCommonality(mustType('AC_B737_800'))).toEqual({
      maintenanceFamily: 'B737_NG_MAX_FAM',
      cockpitGroup: 'BOEING_737',
    });
    expect(resolveAircraftCommonality(mustType('AC_B737_MAX8'))).toEqual({
      maintenanceFamily: 'B737_NG_MAX_FAM',
      cockpitGroup: 'BOEING_737',
    });
    expect(resolveAircraftCommonality(mustType('AC_B737_400'))).toEqual({
      maintenanceFamily: 'B737_CL_FAM',
      cockpitGroup: 'BOEING_737',
    });
    expect(resolveAircraftCommonality(mustType('AC_B737_200'))).toEqual({
      maintenanceFamily: 'B737_ORIG_FAM',
      cockpitGroup: 'BOEING_737',
    });

    // Boeing 757+767, 777+787 shared cockpits, and 747 Classic vs Modern split
    expect(resolveAircraftCommonality(mustType('AC_B757_200'))).toEqual({
      maintenanceFamily: 'B757_FAM',
      cockpitGroup: 'BOEING_757_767',
    });
    expect(resolveAircraftCommonality(mustType('AC_B767_300ER'))).toEqual({
      maintenanceFamily: 'B767_FAM',
      cockpitGroup: 'BOEING_757_767',
    });
    expect(resolveAircraftCommonality(mustType('AC_B777_300ER'))).toEqual({
      maintenanceFamily: 'B777_FAM',
      cockpitGroup: 'BOEING_777_787',
    });
    expect(resolveAircraftCommonality(mustType('AC_B787_9'))).toEqual({
      maintenanceFamily: 'B787_FAM',
      cockpitGroup: 'BOEING_777_787',
    });
    expect(resolveAircraftCommonality(mustType('AC_B747_200B'))).toEqual({
      maintenanceFamily: 'B747_CLASSIC_FAM',
      cockpitGroup: 'BOEING_747_CLASSIC',
    });
    expect(resolveAircraftCommonality(mustType('AC_B747_8I'))).toEqual({
      maintenanceFamily: 'B747_MODERN_FAM',
      cockpitGroup: 'BOEING_747_MODERN',
    });

    // Embraer E1 vs E2 split maintenance + shared cockpit; Dornier 328 TP vs Jet full split
    expect(resolveAircraftCommonality(mustType('AC_E175'))).toEqual({
      maintenanceFamily: 'EJET_E1_FAM',
      cockpitGroup: 'EMBRAER_EJET',
    });
    expect(resolveAircraftCommonality(mustType('AC_E195_E2'))).toEqual({
      maintenanceFamily: 'EJET_E2_FAM',
      cockpitGroup: 'EMBRAER_EJET',
    });
    expect(resolveAircraftCommonality(mustType('AC_DO328'))).toEqual({
      maintenanceFamily: 'DO328_TP_FAM',
      cockpitGroup: 'DORNIER_328_TP',
    });
    expect(resolveAircraftCommonality(mustType('AC_J328'))).toEqual({
      maintenanceFamily: 'DO328_JET_FAM',
      cockpitGroup: 'DORNIER_328_JET',
    });

    // Verify 1 <= C <= F <= M across representative and full-catalog subsets
    const subsets = [
      [mustType('AC_A320NEO')],
      [mustType('AC_A319NEO'), mustType('AC_A320NEO'), mustType('AC_A321XLR')],
      [mustType('AC_A320NEO'), mustType('AC_A321NEO'), mustType('AC_A350_900')],
      [
        mustType('AC_A320NEO'),
        mustType('AC_A350_900'),
        mustType('AC_B777_300ER'),
        mustType('AC_B787_9'),
        mustType('AC_E175'),
        mustType('AC_E195_E2'),
      ],
      realBundle.aircraftTypes,
    ];
    for (const subset of subsets) {
      const m = computeFleetCommonalityMetrics(subset);
      expect(m.activeCockpitGroupCount).toBeGreaterThanOrEqual(1);
      expect(m.activeCockpitGroupCount).toBeLessThanOrEqual(m.activeMaintenanceFamilyCount);
      expect(m.activeMaintenanceFamilyCount).toBeLessThanOrEqual(m.activeModelCount);
    }
  });

  it('2. computes exact decoupled maintenance/crew commonality multipliers, salaryTier scaling, headcount dilution, and SetAirlinePolicy cooldown', () => {
    // Pure single-model (F=1, M=1, C=1): maint = 9000 bps (0.90x), crew = 10000 bps (1.00x)
    const singleModel = computeFleetCommonalityMetrics([TYPE_A320NEO, TYPE_A320NEO]);
    expect(singleModel.maintCommonalityMultiplierBps).toBe(9_000);
    expect(singleModel.crewCommonalityMultiplierBps).toBe(10_000);

    // Multi-gauge single-family (F=1, M=2, C=1): maint = 9200 bps (0.92x), crew = 10000 bps (1.00x)
    const singleFamTwoModels = computeFleetCommonalityMetrics([TYPE_A320NEO, TYPE_A321NEO]);
    expect(singleFamTwoModels.maintCommonalityMultiplierBps).toBe(9_200);
    expect(singleFamTwoModels.crewCommonalityMultiplierBps).toBe(10_000);

    // 2-family shared cockpit AIRBUS_FBW (F=2, M=2, C=1): maint = 10000 bps (1.00x), crew = 10200 bps (1.02x)
    const sharedCockpit = computeFleetCommonalityMetrics([TYPE_A320NEO, TYPE_A350]);
    expect(sharedCockpit.maintCommonalityMultiplierBps).toBe(10_000);
    expect(sharedCockpit.crewCommonalityMultiplierBps).toBe(10_200);

    // 2-family unrelated cockpits (F=2, M=2, C=2): maint = 10000 bps (ZERO cockpitGroup coupling!), crew = 10800 bps (1.08x)
    const splitCockpit = computeFleetCommonalityMetrics([TYPE_A320NEO, TYPE_B789]);
    expect(splitCockpit.maintCommonalityMultiplierBps).toBe(10_000);
    expect(splitCockpit.crewCommonalityMultiplierBps).toBe(10_800);

    // Verify computeLegOperatingCost applies decoupled commonality, salaryTier, and duration/cabin catering
    const origin = must(SYNTHETIC_CATALOG.airports.get(APT_HUB), 'APT_HUB');
    const dest = must(SYNTHETIC_CATALOG.airports.get(APT_SPOKE), 'APT_SPOKE');
    const distanceMeters = SYNTHETIC_CATALOG.getPairDistanceMeters(APT_HUB, APT_SPOKE);

    const costSharedStandard = computeLegOperatingCost({
      aircraftType: TYPE_A320NEO,
      origin,
      destination: dest,
      distanceMeters,
      blockMinutes: 120,
      boardedPassengers: 150,
      carrierPositioningMode: 'v1',
      maintCommonalityMultiplierBps: sharedCockpit.maintCommonalityMultiplierBps,
      crewCommonalityMultiplierBps: sharedCockpit.crewCommonalityMultiplierBps,
      policy: DEFAULT_AIRLINE_POLICY,
      boardedPassengersByCabin: { economy: 138, business: 12 },
    });

    const costSplitPremierHotMeal = computeLegOperatingCost({
      aircraftType: TYPE_A320NEO,
      origin,
      destination: dest,
      distanceMeters,
      blockMinutes: 120,
      boardedPassengers: 150,
      carrierPositioningMode: 'v1',
      maintCommonalityMultiplierBps: splitCockpit.maintCommonalityMultiplierBps,
      crewCommonalityMultiplierBps: splitCockpit.crewCommonalityMultiplierBps,
      policy: {
        salaryTier: 'premier',
        economyLuggagePolicy: 'checked_bag_included',
        economyMealPolicy: 'hot_meals_haul_scaled',
        premiumCabinServiceStandard: 'signature',
      },
      boardedPassengersByCabin: { economy: 138, business: 12 },
    });

    // Maintenance is IDENTICAL between sharedCockpit (C=1) and splitCockpit (C=2) because F=2, M=2 in both!
    expect(costSharedStandard.maintenanceCostCents).toBe(
      BigInt(TYPE_A320NEO.maintenanceCentsPerBlockHour * 2),
    );
    expect(costSplitPremierHotMeal.maintenanceCostCents).toBe(
      costSharedStandard.maintenanceCostCents,
    );
    // Crew cost scales by 1.02 * 1.00 vs 1.08 * 1.30
    expect(costSharedStandard.crewCostCents).toBe(281_520n); // 2h * 138,000 * 1.02
    expect(costSplitPremierHotMeal.crewCostCents).toBe(387_504n); // 2h * 138,000 * 1.08 * 1.30
    expect(costSplitPremierHotMeal.passengerServiceCostCents).toBeGreaterThan(
      costSharedStandard.passengerServiceCostCents,
    );

    // Delivery headcount proficiency dilution & SetAirlinePolicy cooldown
    let world = createV1World('ai1-dilution-seed');
    const competitivePolicy: AirlinePolicyState = {
      salaryTier: 'competitive',
      economyLuggagePolicy: 'checked_bag_included',
      economyMealPolicy: 'snacks_and_drinks',
      premiumCabinServiceStandard: 'signature',
    };

    const policyRes1 = applyRealtimeCommandBatch({
      state: world,
      catalog: SYNTHETIC_CATALOG,
      batch: {
        id: asBatchId('batch-policy-1'),
        commands: [
          {
            id: asCommandId('cmd-pol-1'),
            worldId: WORLD_ID,
            airlineId: PLAYER_ID,
            expectedVersion: world.currentVersion,
            command: { kind: 'SetAirlinePolicy', policy: competitivePolicy },
          },
        ],
      },
    });
    expect(policyRes1.ok).toBe(true);
    if (!policyRes1.ok) throw new Error(policyRes1.error.message);
    world = policyRes1.state;
    expect(getEffectiveAirlinePolicy(must(world.airlines[PLAYER_ID]))).toEqual(competitivePolicy);

    // Immediate second change before 10,080m must reject with POLICY_CHANGE_COOLDOWN
    const prematurePolicyRes = applyRealtimeCommandBatch({
      state: { ...world, clock: { ...world.clock, simMinute: asSimMinute(5_000) } },
      catalog: SYNTHETIC_CATALOG,
      batch: {
        id: asBatchId('batch-policy-too-soon'),
        commands: [
          {
            id: asCommandId('cmd-pol-soon'),
            worldId: WORLD_ID,
            airlineId: PLAYER_ID,
            expectedVersion: world.currentVersion,
            command: {
              kind: 'SetAirlinePolicy',
              policy: { ...competitivePolicy, salaryTier: 'premier' },
            },
          },
        ],
      },
    });
    expect(prematurePolicyRes.ok).toBe(false);
    if (!prematurePolicyRes.ok) {
      expect(prematurePolicyRes.error.code).toBe('INVALID_INPUT');
      expect(prematurePolicyRes.error.details?.reason).toBe('AIRLINE_POLICY_COOLDOWN_ACTIVE');
    }

    // At simMinute = 10,080, cooldown expires and policy update succeeds
    const afterCooldownWorld: WorldState = {
      ...world,
      clock: { ...world.clock, simMinute: asSimMinute(AIRLINE_POLICY_COOLDOWN_MINUTES) },
    };
    const allowedPolicyRes = applyRealtimeCommandBatch({
      state: afterCooldownWorld,
      catalog: SYNTHETIC_CATALOG,
      batch: {
        id: asBatchId('batch-policy-after-cooldown'),
        commands: [
          {
            id: asCommandId('cmd-pol-ok'),
            worldId: WORLD_ID,
            airlineId: PLAYER_ID,
            expectedVersion: afterCooldownWorld.currentVersion,
            command: {
              kind: 'SetAirlinePolicy',
              policy: competitivePolicy,
            },
          },
        ],
      },
    });
    expect(allowedPolicyRes.ok).toBe(true);

    // 1st aircraft delivery into empty fleet -> 0 dilution!
    const firstBuy = applyRealtimeCommandBatch({
      state: world,
      catalog: SYNTHETIC_CATALOG,
      batch: {
        id: asBatchId('batch-buy-first'),
        commands: [
          {
            id: asCommandId('cmd-buy-first'),
            worldId: WORLD_ID,
            airlineId: PLAYER_ID,
            expectedVersion: world.currentVersion,
            command: {
              kind: 'BuyAircraft',
              ref: 'first-a320',
              typeId: TYPE_A320NEO.id,
              baseId: APT_HUB,
            },
          },
        ],
      },
    });
    expect(firstBuy.ok).toBe(true);
    if (!firstBuy.ok) throw new Error(firstBuy.error.message);
    expect(getEffectiveStaffProficiencyBps(must(firstBuy.state.airlines[PLAYER_ID]))).toBe(7_000);

    // Raise proficiency to 8,500 via wave convergence, then compare dilution across 3 expansion paths:
    // (a) Same maintenanceFamily (A321neo), (b) Shared cockpitGroup (A350-900), (c) Unrelated cockpitGroup (787-9)
    const trainedProf = stepStaffProficiencyWave({
      currentProficiencyBps: 7_000,
      salaryTier: 'competitive',
      activeMaintenanceFamilyCount: 1,
      activeCockpitGroupCount: 1,
      waveCount: 90,
    });
    expect(trainedProf).toBe(8_500);

    const highProfBase: WorldState = {
      ...firstBuy.state,
      airlines: {
        ...firstBuy.state.airlines,
        [PLAYER_ID]: {
          ...must(firstBuy.state.airlines[PLAYER_ID]),
          staffProficiencyBps: trainedProf,
        },
      },
    };

    const buyVariant = (typeId: RealPhysicsAircraftType['id'], tag: string): number => {
      const res = applyRealtimeCommandBatch({
        state: highProfBase,
        catalog: SYNTHETIC_CATALOG,
        batch: {
          id: asBatchId(`batch-dil-${tag}`),
          commands: [
            {
              id: asCommandId(`cmd-dil-${tag}`),
              worldId: WORLD_ID,
              airlineId: PLAYER_ID,
              expectedVersion: highProfBase.currentVersion,
              command: { kind: 'BuyAircraft', ref: tag, typeId, baseId: APT_HUB },
            },
          ],
        },
      });
      if (!res.ok) throw new Error(res.error.message);
      return getEffectiveStaffProficiencyBps(must(res.state.airlines[PLAYER_ID]));
    };

    const profSameFamily = buyVariant(TYPE_A321NEO.id, 'same-fam');
    const profSharedCockpit = buyVariant(TYPE_A350.id, 'shared-ccq');
    const profUnrelatedCockpit = buyVariant(TYPE_B789.id, 'unrelated');

    // Note A350/787 also have higher crewCentsPerBlockHour than A321neo; compare A350 vs 787 directly (nearly identical crew rate ~226.5k vs 223k!)
    expect(profSameFamily).toBeLessThan(8_500);
    expect(profSameFamily).toBeGreaterThan(profSharedCockpit);
    expect(profSharedCockpit).toBeGreaterThan(profUnrelatedCockpit);
  });

  it('3. posts balanced ancillary_revenue ledger entries upon arrival settlement and matches Rolling 7d financials & forecastCommandBatch', () => {
    let world = createV1World('ai1-ancillary-ledger-seed');
    const lccPolicy: AirlinePolicyState = {
      salaryTier: 'lean',
      economyLuggagePolicy: 'unbundled_bag_fees',
      economyMealPolicy: 'buy_on_board',
      premiumCabinServiceStandard: 'standard',
    };

    const svcOut = asServiceId('SVC_HUB_SPK');
    const svcIn = asServiceId('SVC_SPK_HUB');
    const flId = asFlightLineId('FL_LCC_1');

    const setupBatch: CommandBatch = {
      id: asBatchId('batch-lcc-setup'),
      commands: [
        {
          id: asCommandId('c-lcc-pol'),
          worldId: WORLD_ID,
          airlineId: PLAYER_ID,
          expectedVersion: 0,
          command: { kind: 'SetAirlinePolicy', policy: lccPolicy },
        },
        {
          id: asCommandId('c-lcc-buy'),
          worldId: WORLD_ID,
          airlineId: PLAYER_ID,
          expectedVersion: 0,
          command: {
            kind: 'BuyAircraft',
            ref: 'lcc-1',
            typeId: TYPE_A320NEO.id,
            baseId: APT_HUB,
          },
        },
        {
          id: asCommandId('c-lcc-svc-out'),
          worldId: WORLD_ID,
          airlineId: PLAYER_ID,
          expectedVersion: 0,
          command: {
            kind: 'UpsertService',
            serviceId: svcOut,
            originId: APT_HUB,
            destinationId: APT_SPOKE,
            fareCents: 7_500,
          },
        },
        {
          id: asCommandId('c-lcc-svc-in'),
          worldId: WORLD_ID,
          airlineId: PLAYER_ID,
          expectedVersion: 0,
          command: {
            kind: 'UpsertService',
            serviceId: svcIn,
            originId: APT_SPOKE,
            destinationId: APT_HUB,
            fareCents: 7_500,
          },
        },
        {
          id: asCommandId('c-lcc-fl'),
          worldId: WORLD_ID,
          airlineId: PLAYER_ID,
          expectedVersion: 0,
          command: {
            kind: 'UpsertFlightLine',
            flightLine: {
              id: flId,
              flightNumberPrefix: 'LC',
              legFlightNumbers: ['LC101', 'LC102'],
              baseId: APT_HUB,
              stopAirportIds: [APT_HUB, APT_SPOKE],
              aircraftTypeId: TYPE_A320NEO.id,
              timeReference: 'utc',
              departureMinute: 480,
              legDwellMinutes: [40, 40],
              activeWeekdays: [0, 1, 2, 3, 4, 5, 6],
              legServiceIds: [svcOut, svcIn],
              throughDraftFares: [],
            },
          },
        },
        {
          id: asCommandId('c-lcc-sched'),
          worldId: WORLD_ID,
          airlineId: PLAYER_ID,
          expectedVersion: 0,
          command: {
            kind: 'SetAircraftSchedule',
            aircraft: { batchRef: 'lcc-1' },
            revision: {
              revisionId: asRevisionId('REV_LCC_1'),
              effectiveFromMinute: asSimMinute(0),
              rotations: [0, 1, 2, 3, 4, 5, 6].map((d) => ({
                rotationId: asRotationId(`ROT_LCC_D${String(d)}`),
                aircraft: { batchRef: 'lcc-1' },
                departureMinuteOfWeek: d * 1_440 + 480,
                legs: [
                  { legId: `L_OUT_${String(d)}`, serviceId: svcOut, dwellAfterArrivalMinutes: 40 },
                  { legId: `L_IN_${String(d)}`, serviceId: svcIn, dwellAfterArrivalMinutes: 40 },
                ],
              })),
            },
          },
        },
      ],
    };

    // Forecast BEFORE applying: verify estimatedAncillaryRevenueCents > 0 and totals reconcile!
    const forecast = forecastCommandBatch({
      state: world,
      catalog: SYNTHETIC_CATALOG,
      airlineId: PLAYER_ID,
      batch: setupBatch,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(forecast.valid).toBe(true);
    expect(BigInt(forecast.totals.estimatedAncillaryRevenueCents ?? '0')).toBeGreaterThan(0n);
    expect(BigInt(forecast.totals.estimatedRevenueCents)).toBe(
      BigInt(forecast.totals.estimatedTicketRevenueCents ?? '0') +
        BigInt(forecast.totals.estimatedAncillaryRevenueCents ?? '0'),
    );

    // Apply batch and advance 2 days (576 5-minute ticks = 2,880m) so flights book, depart, and settle
    const applied = applyRealtimeCommandBatch({
      state: world,
      catalog: SYNTHETIC_CATALOG,
      batch: setupBatch,
    });
    expect(applied.ok).toBe(true);
    if (!applied.ok) throw new Error(applied.error.message);
    world = applied.state;

    const advanced = advanceRealtimeTicks({
      state: world,
      catalog: SYNTHETIC_CATALOG,
      tickCount: 576,
    });
    world = advanced.state;

    const player = must(world.airlines[PLAYER_ID]);
    expect(player.ledger.ticket_revenue).toBeGreaterThan(0n);
    expect(player.ledger.ancillary_revenue).toBeGreaterThan(0n);
    expect(verifyAccountingEquation(player.ledger)).toBe(true);
    expect(
      advanced.ledgerEntries.some(
        (e) =>
          e.airlineId === PLAYER_ID &&
          e.account === 'ancillary_revenue' &&
          e.settlementId.startsWith('leg-ancillary:'),
      ),
    ).toBe(true);

    const inv = validateWorldStateInvariants({ state: world, catalog: SYNTHETIC_CATALOG });
    expect(inv.ok).toBe(true);

    const rollingFin = computeRolling7dAirlineFinancials({
      state: world,
      airlineId: PLAYER_ID,
    });
    expect(rollingFin.ticketRevenueCents).toBe(player.ledger.ticket_revenue);
    expect(rollingFin.ancillaryRevenueCents).toBe(player.ledger.ancillary_revenue);
    expect(rollingFin.legRevenueCents).toBe(
      rollingFin.ticketRevenueCents + rollingFin.ancillaryRevenueCents,
    );
    expect(rollingFin.flightContributionCents).toBe(
      rollingFin.legRevenueCents - rollingFin.totalOperatingCostCents,
    );

    const rollingTraffic = computeRolling7dServiceTraffic({
      state: world,
      actorAirlineId: PLAYER_ID,
    });
    const ownTrafficItems = rollingTraffic.byAirline[PLAYER_ID] ?? [];
    expect(ownTrafficItems.length).toBe(2);
    for (const item of ownTrafficItems) {
      expect(item.ancillaryRevenueCents).toBeGreaterThan(0n);
      expect(item.legRevenueCents).toBe(item.ticketRevenueCents + item.ancillaryRevenueCents);
    }
  });

  it('4. enforces envelope- & duration-aware Premiumness (non-dilutive regional feeder vs asymmetric Slimline/all-coach dilution) and Satisfaction disruption physics', () => {
    // Confirm physical envelope of ATR 72-600 vs A350-900 without any hardcoded `category` check
    expect(computeMaxSeatsAbreastForClass(TYPE_ATR72, 'lie_flat_business')).toBeLessThan(3);
    expect(computeMaxSeatsAbreastForClass(TYPE_ATR72, 'first_suite')).toBeLessThan(3);
    expect(canAircraftSupportSeatClass(TYPE_A350, 'lie_flat_business')).toBe(true);
    expect(computeMaxSeatsAbreastForClass(TYPE_A350, 'lie_flat_business')).toBeGreaterThanOrEqual(3);
    expect(computeMaxSeatsAbreastForClass(TYPE_A350, 'first_suite')).toBeGreaterThanOrEqual(3);

    const baseWorld = createV1World('ai1-reputation-seed');

    // Case A: High-Premiumness (9,000 bps) carrier operating short 65m ATR 72 feeder hops with
    // Standard Economy + checked_bag_included + snacks_and_drinks + premier staff (prof = 9,500)
    // -> MUST NOT dilute high Premiumness!
    const regionalSettledLeg: RollingSettledLegRecord = {
      occurrenceId: 'occ-reg-1' as RollingSettledLegRecord['occurrenceId'],
      serviceId: asServiceId('SVC_REG'),
      airlineId: PLAYER_ID,
      originId: APT_HUB,
      destinationId: APT_SPOKE,
      departureMinute: asSimMinute(60),
      arrivalMinute: asSimMinute(125), // 65m short hop
      isFerry: false,
      offeredSeats: 72,
      boardedPassengers: 60,
      legRevenueCents: 720_000n,
      ancillaryRevenueCents: 0n,
      legOperatingCostCents: 210_000n,
      aircraftTypeId: TYPE_ATR72.id,
      turnaroundSlackMinutes: 20,
    };

    const regionalAirlineInit = {
      ...must(baseWorld.airlines[PLAYER_ID]),
      policy: {
        salaryTier: 'premier',
        economyLuggagePolicy: 'checked_bag_included',
        economyMealPolicy: 'snacks_and_drinks',
        premiumCabinServiceStandard: 'signature',
      } as const,
      staffProficiencyBps: 9_500,
      premiumnessReputationBps: 9_000,
      satisfactionReputationBps: 8_500,
    };

    const regionalAirline = stepAirlineBrandAndProficiencyForWave({
      state: baseWorld,
      airline: regionalAirlineInit,
      settledCommercialLegs: [regionalSettledLeg],
      catalog: SYNTHETIC_CATALOG,
      asOfMinute: asSimMinute(28 * BOOKING_WAVE_MINUTES),
      waveCount: 28,
    });
    expect(getEffectivePremiumnessReputationBps(regionalAirline)).toBeGreaterThanOrEqual(8_900);
    expect(getEffectiveSatisfactionReputationBps(regionalAirline)).toBeGreaterThanOrEqual(8_400);

    // Case B: Putting Slimline Economy + unbundled_bag_fees + buy_on_board on the SAME 65m ATR 72 hop
    // -> triggers 1.5x asymmetric downward dilution on Premiumness!
    const slimlineConfig: AircraftCabinConfig = {
      sections: [{ seatClassId: 'slimline_economy', seats: 78, abreast: 4 }],
    };
    const unbundledRegional = stepAirlineBrandAndProficiencyForWave({
      state: baseWorld,
      airline: {
        ...regionalAirlineInit,
        policy: {
          salaryTier: 'lean',
          economyLuggagePolicy: 'unbundled_bag_fees',
          economyMealPolicy: 'buy_on_board',
          premiumCabinServiceStandard: 'standard',
        },
        premiumnessReputationBps: 9_000,
      },
      settledCommercialLegs: [{ ...regionalSettledLeg, cabinConfig: slimlineConfig }],
      catalog: SYNTHETIC_CATALOG,
      asOfMinute: asSimMinute(28 * BOOKING_WAVE_MINUTES),
      waveCount: 28,
    });
    expect(getEffectivePremiumnessReputationBps(unbundledRegional)).toBeLessThan(7_500);

    // Case C: Operating widebody A350-900 in an all-coach layout on a 420m long-haul trunk
    // -> envelope supports Lie-Flat + First, so omitting premium cabins dilutes Premiumness steeply!
    const allCoachWidebodyConfig: AircraftCabinConfig = {
      sections: [{ seatClassId: 'standard_economy', seats: 380, abreast: 9 }],
    };
    const longHaulAllCoachLeg: RollingSettledLegRecord = {
      occurrenceId: 'occ-lh-coach' as RollingSettledLegRecord['occurrenceId'],
      serviceId: asServiceId('SVC_LH'),
      airlineId: PLAYER_ID,
      originId: APT_HUB,
      destinationId: APT_LONG,
      departureMinute: asSimMinute(60),
      arrivalMinute: asSimMinute(480), // 420m > 300m long-haul
      isFerry: false,
      offeredSeats: 380,
      boardedPassengers: 320,
      legRevenueCents: 9_600_000n,
      ancillaryRevenueCents: 0n,
      legOperatingCostCents: 4_200_000n,
      aircraftTypeId: TYPE_A350.id,
      cabinConfig: allCoachWidebodyConfig,
      turnaroundSlackMinutes: 30,
    };
    const allCoachLongHaulCarrier = stepAirlineBrandAndProficiencyForWave({
      state: baseWorld,
      airline: {
        ...regionalAirlineInit,
        premiumnessReputationBps: 9_000,
      },
      settledCommercialLegs: [longHaulAllCoachLeg],
      catalog: SYNTHETIC_CATALOG,
      asOfMinute: asSimMinute(28 * BOOKING_WAVE_MINUTES),
      waveCount: 28,
    });
    expect(getEffectivePremiumnessReputationBps(allCoachLongHaulCarrier)).toBeLessThan(7_800);

    // Case D: Punctual low-fare LCC achieves LOW Premiumness + HIGH Satisfaction simultaneously,
    // while abrupt booked-passenger cancellations penalize Satisfaction (and graceful base_touchdown incurs 0 penalty!)
    const lowFareLccLeg: RollingSettledLegRecord = {
      ...regionalSettledLeg,
      aircraftTypeId: TYPE_A320NEO.id,
      cabinConfig: { sections: [{ seatClassId: 'slimline_economy', seats: 186, abreast: 6 }] },
      offeredSeats: 186,
      boardedPassengers: 170,
      // Reference fare on HUB-SPK (~300 km) is ~$95; charge $55/pax (0.58x ref -> strong value-for-money!)
      legRevenueCents: 170n * 5_500n + 170n * 1_900n,
      ancillaryRevenueCents: 170n * 1_900n,
      turnaroundSlackMinutes: 25,
    };
    const punctualLcc = stepAirlineBrandAndProficiencyForWave({
      state: baseWorld,
      airline: {
        ...must(baseWorld.airlines[PLAYER_ID]),
        policy: {
          salaryTier: 'standard',
          economyLuggagePolicy: 'unbundled_bag_fees',
          economyMealPolicy: 'buy_on_board',
          premiumCabinServiceStandard: 'standard',
        },
        staffProficiencyBps: 7_800,
        premiumnessReputationBps: 5_000,
        satisfactionReputationBps: 7_000,
      },
      settledCommercialLegs: [lowFareLccLeg],
      catalog: SYNTHETIC_CATALOG,
      asOfMinute: asSimMinute(84 * BOOKING_WAVE_MINUTES),
      waveCount: 84,
    });
    expect(getEffectivePremiumnessReputationBps(punctualLcc)).toBeLessThan(4_000);
    expect(getEffectiveSatisfactionReputationBps(punctualLcc)).toBeGreaterThan(7_800);

    // Abrupt cancellation of 200 booked passengers vs 0 disruption
    const disruptedLcc = stepAirlineBrandAndProficiencyForWave({
      state: baseWorld,
      airline: {
        ...punctualLcc,
        recentDisruptions: [{ atMinute: asSimMinute(20_100), voidedPassengers: 200 }],
      },
      settledCommercialLegs: [lowFareLccLeg],
      catalog: SYNTHETIC_CATALOG,
      asOfMinute: asSimMinute(20_160),
    });
    expect(getEffectiveSatisfactionReputationBps(disruptedLcc)).toBeLessThan(
      getEffectiveSatisfactionReputationBps(punctualLcc),
    );

    // Verify graceful base_touchdown schedule replacement on an airborne tail records ZERO disruptions!
    let liveWorld = createV1World('ai1-graceful-transition-seed');
    const sOut1 = asServiceId('SVC_GT_1_OUT');
    const sIn1 = asServiceId('SVC_GT_1_IN');
    const sOut2 = asServiceId('SVC_GT_2_OUT');
    const sIn2 = asServiceId('SVC_GT_2_IN');
    const initApply = applyRealtimeCommandBatch({
      state: liveWorld,
      catalog: SYNTHETIC_CATALOG,
      batch: {
        id: asBatchId('b-gt-init'),
        commands: [
          {
            id: asCommandId('c-gt-buy'),
            worldId: WORLD_ID,
            airlineId: PLAYER_ID,
            expectedVersion: 0,
            command: {
              kind: 'BuyAircraft',
              ref: 'gt-ac',
              typeId: TYPE_A350.id,
              baseId: APT_HUB,
            },
          },
          {
            id: asCommandId('c-gt-s1'),
            worldId: WORLD_ID,
            airlineId: PLAYER_ID,
            expectedVersion: 0,
            command: {
              kind: 'UpsertService',
              serviceId: sOut1,
              originId: APT_HUB,
              destinationId: APT_SPOKE,
              fareCents: 9_000,
            },
          },
          {
            id: asCommandId('c-gt-s2'),
            worldId: WORLD_ID,
            airlineId: PLAYER_ID,
            expectedVersion: 0,
            command: {
              kind: 'UpsertService',
              serviceId: sIn1,
              originId: APT_SPOKE,
              destinationId: APT_HUB,
              fareCents: 9_000,
            },
          },
          {
            id: asCommandId('c-gt-s3'),
            worldId: WORLD_ID,
            airlineId: PLAYER_ID,
            expectedVersion: 0,
            command: {
              kind: 'UpsertService',
              serviceId: sOut2,
              originId: APT_HUB,
              destinationId: APT_LONG,
              fareCents: 38_000,
            },
          },
          {
            id: asCommandId('c-gt-s4'),
            worldId: WORLD_ID,
            airlineId: PLAYER_ID,
            expectedVersion: 0,
            command: {
              kind: 'UpsertService',
              serviceId: sIn2,
              originId: APT_LONG,
              destinationId: APT_HUB,
              fareCents: 38_000,
            },
          },
          {
            id: asCommandId('c-gt-sched1'),
            worldId: WORLD_ID,
            airlineId: PLAYER_ID,
            expectedVersion: 0,
            command: {
              kind: 'SetAircraftSchedule',
              aircraft: { batchRef: 'gt-ac' },
              revision: {
                revisionId: asRevisionId('REV_GT_1'),
                effectiveFromMinute: asSimMinute(0),
                rotations: [0, 1, 2, 3, 4, 5, 6].map((d) => ({
                  rotationId: asRotationId(`ROT_GT1_${String(d)}`),
                  aircraft: { batchRef: 'gt-ac' },
                  departureMinuteOfWeek: d * 1_440 + 420,
                  legs: [
                    { legId: `GT1_O_${String(d)}`, serviceId: sOut1, dwellAfterArrivalMinutes: 80 },
                    { legId: `GT1_I_${String(d)}`, serviceId: sIn1, dwellAfterArrivalMinutes: 80 },
                  ],
                })),
              },
            },
          },
        ],
      },
    });
    if (!initApply.ok) throw new Error(initApply.error.message);
    liveWorld = initApply.state;
    const acId = must(initApply.resolvedAircraftRefs['gt-ac'], 'gt-ac');

    // Advance past wave 360m to minute 435m so bookings exist AND the tail is airborne!
    liveWorld = advanceRealtimeTicks({
      state: liveWorld,
      catalog: SYNTHETIC_CATALOG,
      tickCount: 87, // 87 * 5 = 435m (airborne on 420m departure!)
    }).state;
    expect(liveWorld.fleet[acId]?.inFlightOccurrenceId).toBeDefined();

    // Stage graceful `SetAircraftSchedule` while airborne -> stages `base_touchdown`
    const stageGraceful = applyRealtimeCommandBatch({
      state: liveWorld,
      catalog: SYNTHETIC_CATALOG,
      batch: {
        id: asBatchId('b-gt-stage'),
        commands: [
          {
            id: asCommandId('c-gt-stage'),
            worldId: WORLD_ID,
            airlineId: PLAYER_ID,
            expectedVersion: liveWorld.currentVersion,
            command: {
              kind: 'SetAircraftSchedule',
              aircraft: { aircraftId: acId },
              revision: {
                revisionId: asRevisionId('REV_GT_2'),
                effectiveFromMinute: liveWorld.clock.simMinute,
                rotations: [1, 3, 5].map((d) => ({
                  rotationId: asRotationId(`ROT_GT2_${String(d)}`),
                  aircraft: { aircraftId: acId },
                  departureMinuteOfWeek: d * 1_440 + 600,
                  legs: [
                    { legId: `GT2_O_${String(d)}`, serviceId: sOut2, dwellAfterArrivalMinutes: 90 },
                    { legId: `GT2_I_${String(d)}`, serviceId: sIn2, dwellAfterArrivalMinutes: 90 },
                  ],
                })),
              },
            },
          },
        ],
      },
    });
    if (!stageGraceful.ok) throw new Error(stageGraceful.error.message);
    expect(stageGraceful.state.fleet[acId]?.pendingTransition?.trigger).toBe('base_touchdown');

    // Advance past return-to-base touchdown (~720m -> +80 ticks = 835m) so base_touchdown executes
    liveWorld = advanceRealtimeTicks({
      state: stageGraceful.state,
      catalog: SYNTHETIC_CATALOG,
      tickCount: 80,
    }).state;
    expect(liveWorld.fleet[acId]?.pendingTransition).toBeUndefined();
    // Graceful base_touchdown must record ZERO disruption passengers!
    expect(liveWorld.airlines[PLAYER_ID]?.recentDisruptions ?? []).toHaveLength(0);
  });

  it('5. shifts Nested Logit business/premium cohorts toward high-Premiumness FSC and leisure toward low-fare LCC while invalidating pool cache on brand updates', () => {
    clearEpochItineraryPoolCacheForTesting();
    let world = createV1World('ai1-nested-logit-shift');

    const svcFscOut = asServiceId('SVC_FSC_LH_OUT');
    const svcFscIn = asServiceId('SVC_FSC_LH_IN');
    const svcLccOut = asServiceId('SVC_LCC_LH_OUT');
    const svcLccIn = asServiceId('SVC_LCC_LH_IN');

    // Player = High-Premiumness Flagship FSC; Rival = Low-Fare Unbundled LCC on identical departure times!
    const pBatch = applyRealtimeCommandBatch({
      state: world,
      catalog: SYNTHETIC_CATALOG,
      batch: {
        id: asBatchId('b-fsc-lh'),
        commands: [
          {
            id: asCommandId('c-fsc-pol'),
            worldId: WORLD_ID,
            airlineId: PLAYER_ID,
            expectedVersion: 0,
            command: {
              kind: 'SetAirlinePolicy',
              policy: {
                salaryTier: 'premier',
                economyLuggagePolicy: 'checked_bag_included',
                economyMealPolicy: 'hot_meals_haul_scaled',
                premiumCabinServiceStandard: 'signature',
              },
            },
          },
          {
            id: asCommandId('c-fsc-buy'),
            worldId: WORLD_ID,
            airlineId: PLAYER_ID,
            expectedVersion: 0,
            command: {
              kind: 'BuyAircraft',
              ref: 'fsc-wb',
              typeId: TYPE_A350.id,
              baseId: APT_HUB,
            },
          },
          {
            id: asCommandId('c-fsc-so'),
            worldId: WORLD_ID,
            airlineId: PLAYER_ID,
            expectedVersion: 0,
            command: {
              kind: 'UpsertService',
              serviceId: svcFscOut,
              originId: APT_HUB,
              destinationId: APT_LONG,
              fareCents: 52_000,
            },
          },
          {
            id: asCommandId('c-fsc-si'),
            worldId: WORLD_ID,
            airlineId: PLAYER_ID,
            expectedVersion: 0,
            command: {
              kind: 'UpsertService',
              serviceId: svcFscIn,
              originId: APT_LONG,
              destinationId: APT_HUB,
              fareCents: 52_000,
            },
          },
          {
            id: asCommandId('c-fsc-sched'),
            worldId: WORLD_ID,
            airlineId: PLAYER_ID,
            expectedVersion: 0,
            command: {
              kind: 'SetAircraftSchedule',
              aircraft: { batchRef: 'fsc-wb' },
              revision: {
                revisionId: asRevisionId('REV_FSC_LH'),
                effectiveFromMinute: asSimMinute(0),
                rotations: [0, 2, 4].map((d) => ({
                  rotationId: asRotationId(`ROT_FSC_${String(d)}`),
                  aircraft: { batchRef: 'fsc-wb' },
                  departureMinuteOfWeek: d * 1_440 + 540,
                  legs: [
                    { legId: `FO_${String(d)}`, serviceId: svcFscOut, dwellAfterArrivalMinutes: 90 },
                    { legId: `FI_${String(d)}`, serviceId: svcFscIn, dwellAfterArrivalMinutes: 90 },
                  ],
                })),
              },
            },
          },
        ],
      },
    });
    if (!pBatch.ok) throw new Error(pBatch.error.message);
    world = pBatch.state;

    const rBatch = applyRealtimeCommandBatch({
      state: world,
      catalog: SYNTHETIC_CATALOG,
      batch: {
        id: asBatchId('b-lcc-lh'),
        commands: [
          {
            id: asCommandId('c-lcc2-pol'),
            worldId: WORLD_ID,
            airlineId: RIVAL_ID,
            expectedVersion: world.currentVersion,
            command: {
              kind: 'SetAirlinePolicy',
              policy: {
                salaryTier: 'lean',
                economyLuggagePolicy: 'unbundled_bag_fees',
                economyMealPolicy: 'buy_on_board',
                premiumCabinServiceStandard: 'standard',
              },
            },
          },
          {
            id: asCommandId('c-lcc2-buy'),
            worldId: WORLD_ID,
            airlineId: RIVAL_ID,
            expectedVersion: world.currentVersion,
            command: {
              kind: 'BuyAircraft',
              ref: 'lcc-wb',
              typeId: TYPE_A350.id,
              baseId: APT_HUB,
            },
          },
          {
            id: asCommandId('c-lcc2-so'),
            worldId: WORLD_ID,
            airlineId: RIVAL_ID,
            expectedVersion: world.currentVersion,
            command: {
              kind: 'UpsertService',
              serviceId: svcLccOut,
              originId: APT_HUB,
              destinationId: APT_LONG,
              fareCents: 38_000, // $140 lower base fare, but unbundled bags + low Premiumness!
            },
          },
          {
            id: asCommandId('c-lcc2-si'),
            worldId: WORLD_ID,
            airlineId: RIVAL_ID,
            expectedVersion: world.currentVersion,
            command: {
              kind: 'UpsertService',
              serviceId: svcLccIn,
              originId: APT_LONG,
              destinationId: APT_HUB,
              fareCents: 38_000,
            },
          },
          {
            id: asCommandId('c-lcc2-sched'),
            worldId: WORLD_ID,
            airlineId: RIVAL_ID,
            expectedVersion: world.currentVersion,
            command: {
              kind: 'SetAircraftSchedule',
              aircraft: { batchRef: 'lcc-wb' },
              revision: {
                revisionId: asRevisionId('REV_LCC_LH'),
                effectiveFromMinute: asSimMinute(0),
                rotations: [0, 2, 4].map((d) => ({
                  rotationId: asRotationId(`ROT_LCC2_${String(d)}`),
                  aircraft: { batchRef: 'lcc-wb' },
                  departureMinuteOfWeek: d * 1_440 + 540,
                  legs: [
                    { legId: `LO_${String(d)}`, serviceId: svcLccOut, dwellAfterArrivalMinutes: 90 },
                    { legId: `LI_${String(d)}`, serviceId: svcLccIn, dwellAfterArrivalMinutes: 90 },
                  ],
                })),
              },
            },
          },
        ],
      },
    });
    if (!rBatch.ok) throw new Error(rBatch.error.message);
    world = {
      ...rBatch.state,
      airlines: {
        ...rBatch.state.airlines,
        [PLAYER_ID]: {
          ...must(rBatch.state.airlines[PLAYER_ID]),
          premiumnessReputationBps: 9_200,
          satisfactionReputationBps: 8_800,
        },
        [RIVAL_ID]: {
          ...must(rBatch.state.airlines[RIVAL_ID]),
          premiumnessReputationBps: 2_400,
          satisfactionReputationBps: 8_000,
        },
      },
    };

    // 1. Verify EpochItineraryPool cache key hits when unchanged, and invalidates when reputation/policy changes
    const build1 = getOrBuildCachedEpochItineraryPool({
      state: world,
      catalog: SYNTHETIC_CATALOG,
      bookingEpochMinute: asSimMinute(0),
      maxDepartureSearchMinute: MINUTES_PER_WEEK,
    });
    expect(build1.cacheHit).toBe(false);

    const build2 = getOrBuildCachedEpochItineraryPool({
      state: world,
      catalog: SYNTHETIC_CATALOG,
      bookingEpochMinute: asSimMinute(0),
      maxDepartureSearchMinute: MINUTES_PER_WEEK,
    });
    expect(build2.cacheHit).toBe(true);

    const tweakedBrandWorld: WorldState = {
      ...world,
      airlines: {
        ...world.airlines,
        [PLAYER_ID]: {
          ...must(world.airlines[PLAYER_ID]),
          satisfactionReputationBps: 8_850,
        },
      },
    };
    const build3 = getOrBuildCachedEpochItineraryPool({
      state: tweakedBrandWorld,
      catalog: SYNTHETIC_CATALOG,
      bookingEpochMinute: asSimMinute(0),
      maxDepartureSearchMinute: MINUTES_PER_WEEK,
    });
    expect(build3.cacheHit).toBe(false);

    // 2. Verify precomputed generalized costs match reference enumerator AND reverse preference by cohort!
    const remainingSeats = new Map<
      Parameters<typeof enumerateCohortCandidates>[0]['remainingSeatsAtRoundStart'] extends ReadonlyMap<
        infer K,
        number
      >
        ? K
        : never,
      number
    >();
    for (const occ of Object.values(world.occurrences)) {
      remainingSeats.set(occ.id, occ.capacity);
    }

    const cohorts = generateCohortsForBookingEpoch({
      catalog: SYNTHETIC_CATALOG,
      rulesVersion: world.rulesVersion,
      bookingEpochMinute: asSimMinute(0),
      cohortGenerationWatermarkMinute: asSimMinute(0),
      reachableOdPairKeys: build1.pool.reachableOdPairKeys,
    }).cohorts.filter((c) => c.originId === APT_HUB && c.destinationId === APT_LONG);

    const leisureCohort = cohorts.find(
      (c) =>
        c.segment === 'leisure' &&
        Number(c.minEligibleDepartureMinute) <= 540 &&
        Number(c.maxEligibleDepartureMinute) >= 540,
    );
    const premiumCohort = cohorts.find(
      (c) =>
        c.segment === 'premium' &&
        Number(c.minEligibleDepartureMinute) <= 540 &&
        Number(c.maxEligibleDepartureMinute) >= 540,
    );
    const validLeisureCohort = must(leisureCohort, 'leisureCohort');
    const validPremiumCohort = must(premiumCohort, 'premiumCohort');

    const leisureScored = enumerateCohortCandidates({
      cohort: validLeisureCohort,
      pool: build1.pool,
      remainingSeatsAtRoundStart: remainingSeats,
      catalog: SYNTHETIC_CATALOG,
    });
    const leisureRef = enumerateCohortCandidatesReference({
      cohort: validLeisureCohort,
      pool: build1.pool,
      remainingSeatsAtRoundStart: remainingSeats,
      catalog: SYNTHETIC_CATALOG,
    });
    expect(leisureScored).toEqual(leisureRef);

    const premiumScored = enumerateCohortCandidates({
      cohort: validPremiumCohort,
      pool: build1.pool,
      remainingSeatsAtRoundStart: remainingSeats,
      catalog: SYNTHETIC_CATALOG,
    });
    const premiumRef = enumerateCohortCandidatesReference({
      cohort: validPremiumCohort,
      pool: build1.pool,
      remainingSeatsAtRoundStart: remainingSeats,
      catalog: SYNTHETIC_CATALOG,
    });
    expect(premiumScored).toEqual(premiumRef);

    // Leisure ranks the lower-fare high-Satisfaction LCC #1 (lowest generalizedCost),
    // while Premium ranks the high-Premiumness Flagship FSC #1 despite its +$140 higher base fare!
    expect(leisureScored[0]?.offer.nestOwnerAirlineId).toBe(RIVAL_ID);
    expect(premiumScored[0]?.offer.nestOwnerAirlineId).toBe(PLAYER_ID);
  });

  it('6. enforces strict actor isolation on projectWorldStateForActor, round-trips v1 serde losslessly, and omits all v1 fields in legacy mode', () => {
    let world = createV1World('ai1-projection-serde');
    const rivalSvcId = asServiceId('SVC_RIVAL_4CAB');

    const rivalSetup = applyRealtimeCommandBatch({
      state: world,
      catalog: SYNTHETIC_CATALOG,
      batch: {
        id: asBatchId('b-rival-pub'),
        commands: [
          {
            id: asCommandId('c-r-pol'),
            worldId: WORLD_ID,
            airlineId: RIVAL_ID,
            expectedVersion: 0,
            command: {
              kind: 'SetAirlinePolicy',
              policy: {
                salaryTier: 'premier', // ACTOR-PRIVATE: must NOT leak to player!
                economyLuggagePolicy: 'unbundled_bag_fees',
                economyMealPolicy: 'buy_on_board',
                premiumCabinServiceStandard: 'signature',
              },
            },
          },
          {
            id: asCommandId('c-r-svc'),
            worldId: WORLD_ID,
            airlineId: RIVAL_ID,
            expectedVersion: 0,
            command: {
              kind: 'UpsertService',
              serviceId: rivalSvcId,
              originId: APT_HUB,
              destinationId: APT_LONG,
              fareCents: 41_000,
              cabinFaresCents: {
                economy: 41_000,
                premiumEconomy: 72_000,
                business: 165_000,
                first: 295_000,
              },
            },
          },
        ],
      },
    });
    if (!rivalSetup.ok) throw new Error(rivalSetup.error.message);
    world = {
      ...rivalSetup.state,
      airlines: {
        ...rivalSetup.state.airlines,
        [RIVAL_ID]: {
          ...must(rivalSetup.state.airlines[RIVAL_ID]),
          staffProficiencyBps: 9_123,
          premiumnessReputationBps: 6_543,
          satisfactionReputationBps: 8_111,
          recentDisruptions: [{ atMinute: asSimMinute(0), voidedPassengers: 42 }],
        },
      },
      rollingSettledLegs: [
        {
          occurrenceId: 'occ-r-settled' as RollingSettledLegRecord['occurrenceId'],
          serviceId: rivalSvcId,
          airlineId: RIVAL_ID,
          originId: APT_HUB,
          destinationId: APT_LONG,
          departureMinute: asSimMinute(0),
          arrivalMinute: asSimMinute(420),
          isFerry: false,
          offeredSeats: 300,
          boardedPassengers: 240,
          legRevenueCents: 12_000_000n,
          ancillaryRevenueCents: 480_000n,
          legOperatingCostCents: 5_000_000n,
        },
      ],
    };

    // 1. Serde & canonical hash round-trip on v1 state
    const hashBefore = computeWorldStateHash(world);
    const json = serializeWorldStateToJson(world);
    const restored = deserializeWorldStateFromJson(json);
    expect(computeWorldStateHash(restored)).toBe(hashBefore);
    expect(computeAirlineFleetCommonality(restored, PLAYER_ID, SYNTHETIC_CATALOG).activeAircraftCount).toBe(0);

    // 2. Public projection for PLAYER_ID:
    const projected = projectWorldStateForActor({
      state: world,
      actorAirlineId: PLAYER_ID,
      catalog: SYNTHETIC_CATALOG,
    });
    // Published rival 4-cabin fares ARE visible
    expect(projected.services[rivalSvcId]?.cabinFaresCents).toEqual({
      economy: 41_000n,
      premiumEconomy: 72_000n,
      business: 165_000n,
      first: 295_000n,
    });
    // Public rival service policies & reputations ARE visible
    const projRival = must(projected.airlines[RIVAL_ID]);
    expect(projRival.policy?.economyLuggagePolicy).toBe('unbundled_bag_fees');
    expect(projRival.policy?.economyMealPolicy).toBe('buy_on_board');
    expect(projRival.policy?.premiumCabinServiceStandard).toBe('signature');
    expect(projRival.premiumnessReputationBps).toBe(6_543);
    expect(projRival.satisfactionReputationBps).toBe(8_111);

    // Actor-private rival fields are STRICTLY redacted!
    expect(projRival.policy?.salaryTier).toBe('standard');
    expect(projRival.staffProficiencyBps).toBeUndefined();
    expect(projRival.lastPolicyChangeMinute).toBeUndefined();
    expect(projRival.recentDisruptions).toBeUndefined();
    expect(projRival.flightLines).toBeUndefined();
    expect(projRival.ledger.cash).toBe(0n);
    expect(projRival.ledger.ancillary_revenue).toBe(0n);
    expect(projected.rollingSettledLegs?.[0]?.legRevenueCents).toBe(0n);
    expect(projected.rollingSettledLegs?.[0]?.ancillaryRevenueCents).toBeUndefined();

    // 3. Legacy mode canonical omission & weekly command batch compatibility
    const legacyWorld = createInitialWorldState({
      worldId: asWorldId('world-legacy-check'),
      ownerId: 'player-legacy',
      name: 'Legacy Isolation Check',
      seed: 'legacy-seed',
      catalogId: CATALOG_ID,
      catalogVersion: SYNTHETIC_BUNDLE.version,
      airlines: [
        {
          id: PLAYER_ID,
          name: 'Legacy Carrier',
          isHuman: true,
          homeAirportId: APT_HUB,
          startingCashCents: 10_000_000_000n,
        },
      ],
    }).state;

    const canonicalLegacy = JSON.parse(serializeCanonicalWorldState(legacyWorld)) as Record<
      string,
      unknown
    >;
    const legacySettings = canonicalLegacy.settings as Record<string, unknown>;
    const legacyAirline = must(
      (canonicalLegacy.airlines as Record<string, Record<string, unknown>>)[PLAYER_ID],
    );
    const legacyLedger = legacyAirline.ledger as Record<string, unknown>;
    expect('carrierPositioningMode' in legacySettings).toBe(false);
    expect('policy' in legacyAirline).toBe(false);
    expect('staffProficiencyBps' in legacyAirline).toBe(false);
    expect('premiumnessReputationBps' in legacyAirline).toBe(false);
    expect('satisfactionReputationBps' in legacyAirline).toBe(false);
    expect('ancillary_revenue' in legacyLedger).toBe(false);

    // Also verify SetAirlinePolicy works through weekly applyCommandBatch when a weekly world opts into v1
    const v1Weekly = createInitialWorldState({
      worldId: asWorldId('world-weekly-v1'),
      ownerId: 'player-weekly-v1',
      name: 'Weekly V1',
      seed: 'weekly-v1-seed',
      catalogId: CATALOG_ID,
      catalogVersion: SYNTHETIC_BUNDLE.version,
      clockMode: 'weekly',
      carrierPositioningMode: 'v1',
      airlines: [
        {
          id: PLAYER_ID,
          name: 'Weekly V1 Carrier',
          isHuman: true,
          homeAirportId: APT_HUB,
          startingCashCents: 10_000_000_000n,
        },
      ],
    }).state;
    const wkRes = applyCommandBatch({
      state: v1Weekly,
      catalog: SYNTHETIC_CATALOG,
      nextBoundaryMinute: asSimMinute(MINUTES_PER_WEEK),
      batch: {
        id: asBatchId('b-wk-pol'),
        commands: [
          {
            id: asCommandId('c-wk-pol'),
            worldId: v1Weekly.worldId,
            airlineId: PLAYER_ID,
            expectedVersion: 0,
            command: {
              kind: 'SetAirlinePolicy',
              policy: {
                salaryTier: 'competitive',
                economyLuggagePolicy: 'checked_bag_included',
                economyMealPolicy: 'hot_meals_haul_scaled',
                premiumCabinServiceStandard: 'signature',
              },
            },
          },
        ],
      },
    });
    expect(wkRes.ok).toBe(true);
  });
});
