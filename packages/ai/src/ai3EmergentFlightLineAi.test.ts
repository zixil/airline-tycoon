import { describe, expect, it } from 'vitest';
import {
  CABIN_CLASS4_ORDER,
  CatalogBundleSchema,
  MINUTES_PER_WEEK,
  asAircraftTypeId,
  asAirlineId,
  asAirportId,
  asBatchId,
  asCatalogId,
  asCommandId,
  asDistanceMeters,
  asFlightLineId,
  asOccurrenceId,
  asRevisionId,
  asRotationId,
  asServiceId,
  asSimMinute,
  asWorldId,
  isHighPlateauAirport,
  type AirportFixture,
  type CatalogBundle,
  type RealPhysicsAircraftType,
} from '@airline-tycoon/shared';
import {
  advanceRealtimeTicks,
  applyRealtimeCommandBatch,
  computeAirlineFleetCommonality,
  createCatalogIndex,
  createInitialWorldState,
  getEffectiveAirlinePolicy,
  getEffectivePremiumnessReputationBps,
  getEffectiveSatisfactionReputationBps,
  getOrderedAircraftRevisions,
  validateWorldStateInvariants,
  type RollingSettledLegRecord,
  type WorldState,
} from '@airline-tycoon/simulation';
import {
  AI_PERSONALITIES,
  buildAiPlanningSnapshot,
  computeExistingFleetCostBase,
  createWorldAiPlanningHook,
  planRivalAirlineWeek,
  rankCommonalityAwareAircraftForCorridor,
  seedInitialRivalNetworks,
} from './index.js';

function makeAirport(params: {
  readonly id: string;
  readonly iataCode: string;
  readonly icaoCode: string;
  readonly city: string;
  readonly latitudeMicrodeg: number;
  readonly longitudeMicrodeg: number;
  readonly elevationMeters?: number;
  readonly populationCatchment: number;
  readonly incomeIndexBps: number;
  readonly tourismIndexBps: number;
  readonly longestRunwayMeters?: number;
  readonly movementsPerHour?: number;
  readonly movementsPer15Minutes?: number;
  readonly utcOffsetMinutes?: number;
}): AirportFixture {
  return {
    id: asAirportId(params.id),
    iataCode: params.iataCode,
    icaoCode: params.icaoCode,
    name: `${params.city} International`,
    city: params.city,
    country: 'US',
    region: 'NA',
    latitudeMicrodeg: params.latitudeMicrodeg,
    longitudeMicrodeg: params.longitudeMicrodeg,
    elevationMeters: params.elevationMeters ?? 30,
    populationCatchment: params.populationCatchment,
    incomeIndexBps: params.incomeIndexBps,
    tourismIndexBps: params.tourismIndexBps,
    runwayCount: 3,
    longestRunwayMeters: params.longestRunwayMeters ?? 3_600,
    runwayEfficiencyBps: 9_000,
    capacityProvenance: 'published',
    capacitySourceVersion: 'ai3-test-v1',
    movementsPerHour: params.movementsPerHour ?? 90,
    movementsPer15Minutes: params.movementsPer15Minutes ?? 28,
    departureFeeCents: 110_000,
    arrivalFeeCents: 110_000,
    utcOffsetMinutes: params.utcOffsetMinutes ?? 0,
  };
}

function makeRealJet(params: {
  readonly id: string;
  readonly modelCode: string;
  readonly icaoTypeCode: string;
  readonly manufacturer: string;
  readonly family: string;
  readonly name: string;
  readonly category: 'regional' | 'narrowbody' | 'widebody';
  readonly maintenanceFamily: string;
  readonly cockpitGroup: string;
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
  readonly minRunwayLengthMeters: number;
  readonly defaultCabinLayout: RealPhysicsAircraftType['defaultCabinLayout'];
  readonly bareEmptyWeightKg: number;
  readonly operatingEmptyWeightKg: number;
  readonly maxZeroFuelWeightKg: number;
  readonly maxLandingWeightKg: number;
  readonly maxTakeoffWeightKg: number;
  readonly maxFuelCapacityKg: number;
  readonly breguetRangeKm: number;
  readonly highPlateauCertified: boolean;
}): RealPhysicsAircraftType {
  return {
    id: asAircraftTypeId(params.id),
    modelCode: params.modelCode,
    icaoTypeCode: params.icaoTypeCode,
    manufacturer: params.manufacturer,
    family: params.family,
    name: params.name,
    category: params.category,
    maintenanceFamily: params.maintenanceFamily,
    cockpitGroup: params.cockpitGroup,
    introYear: 2020,
    inProduction: true,
    engineCount: 2,
    propulsionType: 'turbofan',
    economySeats: params.economySeats,
    maxExitSeats: params.maxExitSeats,
    rangeMeters: asDistanceMeters(params.rangeMeters),
    maxFuelRangeMeters: asDistanceMeters(params.rangeMeters + 1_100_000),
    cruiseKmh: params.cruiseKmh,
    turnaroundMinutes: params.turnaroundMinutes,
    fuelBurnKgPerKmMilli: params.category === 'widebody' ? 5_200 : 2_300,
    fixedFuelKgMilli: params.category === 'widebody' ? 480_000 : 190_000,
    maintenanceCentsPerBlockHour: params.maintenanceCentsPerBlockHour,
    crewCentsPerBlockHour: params.crewCentsPerBlockHour,
    purchasePriceCents: params.purchasePriceCents,
    minRunwayLengthMeters: params.minRunwayLengthMeters,
    takeoffRunwayMtowSlMeters: params.minRunwayLengthMeters + 250,
    landingRunwayMlwSlMeters: Math.max(1_300, params.minRunwayLengthMeters - 150),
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
    climbFuelFractionPpm: 14_000,
    landingFuelFractionPpm: 5_000,
    reserveFuelFractionPpm: 40_000,
    watFlatRatedAltitudeMeters: 1_800,
    watClimbWeightLossPpmPerMeter: 35,
    serviceCeilingMeters: 12_500,
    highPlateauCertified: params.highPlateauCertified,
  };
}

const AC_A320NEO = makeRealJet({
  id: 'AC_A320NEO',
  modelCode: 'A20N',
  icaoTypeCode: 'A20N',
  manufacturer: 'Airbus',
  family: 'A320neo',
  name: 'Airbus A320neo',
  category: 'narrowbody',
  maintenanceFamily: 'AIRBUS_A320_FAM',
  cockpitGroup: 'AIRBUS_FBW',
  cabinLengthCm: 2_390,
  cabinWidthCm: 370,
  aisleCount: 1,
  standardEconomyAbreast: 6,
  maxEconomyAbreast: 6,
  economySeats: 180,
  maxExitSeats: 194,
  rangeMeters: 6_300_000,
  cruiseKmh: 830,
  turnaroundMinutes: 35,
  maintenanceCentsPerBlockHour: 112_000,
  crewCentsPerBlockHour: 105_000,
  purchasePriceCents: '4200000000',
  minRunwayLengthMeters: 1_950,
  defaultCabinLayout: {
    slimline_economy: 0,
    standard_economy: 150,
    premium_economy: 0,
    regional_business: 12,
    lie_flat_business: 0,
    first_suite: 0,
  },
  bareEmptyWeightKg: 42_000,
  operatingEmptyWeightKg: 44_300,
  maxZeroFuelWeightKg: 64_300,
  maxLandingWeightKg: 67_400,
  maxTakeoffWeightKg: 79_000,
  maxFuelCapacityKg: 21_500,
  breguetRangeKm: 16_500,
  highPlateauCertified: true,
});

const AC_A321NEO = makeRealJet({
  id: 'AC_A321NEO',
  modelCode: 'A21N',
  icaoTypeCode: 'A21N',
  manufacturer: 'Airbus',
  family: 'A320neo',
  name: 'Airbus A321neo',
  category: 'narrowbody',
  maintenanceFamily: 'AIRBUS_A320_FAM',
  cockpitGroup: 'AIRBUS_FBW',
  cabinLengthCm: 2_920,
  cabinWidthCm: 370,
  aisleCount: 1,
  standardEconomyAbreast: 6,
  maxEconomyAbreast: 6,
  economySeats: 220,
  maxExitSeats: 244,
  rangeMeters: 7_400_000,
  cruiseKmh: 835,
  turnaroundMinutes: 40,
  maintenanceCentsPerBlockHour: 126_000,
  crewCentsPerBlockHour: 114_000,
  purchasePriceCents: '4950000000',
  minRunwayLengthMeters: 2_150,
  defaultCabinLayout: {
    slimline_economy: 0,
    standard_economy: 180,
    premium_economy: 0,
    regional_business: 16,
    lie_flat_business: 0,
    first_suite: 0,
  },
  bareEmptyWeightKg: 47_500,
  operatingEmptyWeightKg: 50_100,
  maxZeroFuelWeightKg: 75_600,
  maxLandingWeightKg: 79_200,
  maxTakeoffWeightKg: 97_000,
  maxFuelCapacityKg: 26_000,
  breguetRangeKm: 17_200,
  highPlateauCertified: true,
});

const AC_B737_8 = makeRealJet({
  id: 'AC_B737_8',
  modelCode: 'B38M',
  icaoTypeCode: 'B38M',
  manufacturer: 'Boeing',
  family: '737 MAX',
  name: 'Boeing 737-8',
  category: 'narrowbody',
  maintenanceFamily: 'BOEING_737_FAM',
  cockpitGroup: 'BOEING_737',
  cabinLengthCm: 2_340,
  cabinWidthCm: 354,
  aisleCount: 1,
  standardEconomyAbreast: 6,
  maxEconomyAbreast: 6,
  economySeats: 178,
  maxExitSeats: 197,
  rangeMeters: 6_480_000,
  cruiseKmh: 835,
  turnaroundMinutes: 35,
  maintenanceCentsPerBlockHour: 113_000,
  crewCentsPerBlockHour: 105_000,
  purchasePriceCents: '4180000000',
  minRunwayLengthMeters: 2_050,
  defaultCabinLayout: {
    slimline_economy: 0,
    standard_economy: 150,
    premium_economy: 0,
    regional_business: 12,
    lie_flat_business: 0,
    first_suite: 0,
  },
  bareEmptyWeightKg: 42_800,
  operatingEmptyWeightKg: 45_100,
  maxZeroFuelWeightKg: 65_900,
  maxLandingWeightKg: 69_300,
  maxTakeoffWeightKg: 82_200,
  maxFuelCapacityKg: 20_800,
  breguetRangeKm: 16_800,
  highPlateauCertified: false,
});

const AC_B737_9 = makeRealJet({
  id: 'AC_B737_9',
  modelCode: 'B39M',
  icaoTypeCode: 'B39M',
  manufacturer: 'Boeing',
  family: '737 MAX',
  name: 'Boeing 737-9',
  category: 'narrowbody',
  maintenanceFamily: 'BOEING_737_FAM',
  cockpitGroup: 'BOEING_737',
  cabinLengthCm: 2_820,
  cabinWidthCm: 354,
  aisleCount: 1,
  standardEconomyAbreast: 6,
  maxEconomyAbreast: 6,
  economySeats: 214,
  maxExitSeats: 220,
  rangeMeters: 6_100_000,
  cruiseKmh: 835,
  turnaroundMinutes: 40,
  maintenanceCentsPerBlockHour: 125_000,
  crewCentsPerBlockHour: 113_000,
  purchasePriceCents: '4880000000',
  minRunwayLengthMeters: 2_200,
  defaultCabinLayout: {
    slimline_economy: 0,
    standard_economy: 174,
    premium_economy: 0,
    regional_business: 16,
    lie_flat_business: 0,
    first_suite: 0,
  },
  bareEmptyWeightKg: 46_500,
  operatingEmptyWeightKg: 49_000,
  maxZeroFuelWeightKg: 71_000,
  maxLandingWeightKg: 74_300,
  maxTakeoffWeightKg: 88_300,
  maxFuelCapacityKg: 20_800,
  breguetRangeKm: 16_300,
  highPlateauCertified: false,
});

const AC_A350_900 = makeRealJet({
  id: 'AC_A350_900',
  modelCode: 'A359',
  icaoTypeCode: 'A359',
  manufacturer: 'Airbus',
  family: 'A350',
  name: 'Airbus A350-900',
  category: 'widebody',
  maintenanceFamily: 'AIRBUS_A350_FAM',
  cockpitGroup: 'AIRBUS_FBW',
  cabinLengthCm: 5_100,
  cabinWidthCm: 561,
  aisleCount: 2,
  standardEconomyAbreast: 9,
  maxEconomyAbreast: 10,
  economySeats: 325,
  maxExitSeats: 440,
  rangeMeters: 15_000_000,
  cruiseKmh: 905,
  turnaroundMinutes: 75,
  maintenanceCentsPerBlockHour: 245_000,
  crewCentsPerBlockHour: 230_000,
  purchasePriceCents: '9200000000',
  minRunwayLengthMeters: 2_900,
  defaultCabinLayout: {
    slimline_economy: 0,
    standard_economy: 234,
    premium_economy: 24,
    regional_business: 0,
    lie_flat_business: 36,
    first_suite: 0,
  },
  bareEmptyWeightKg: 135_000,
  operatingEmptyWeightKg: 142_400,
  maxZeroFuelWeightKg: 195_700,
  maxLandingWeightKg: 207_000,
  maxTakeoffWeightKg: 280_000,
  maxFuelCapacityKg: 110_500,
  breguetRangeKm: 22_000,
  highPlateauCertified: true,
});

const ROTATION_ID_REGEX = /^ROT_[A-Za-z0-9_:-]+_D[1-7](?:_R[2-9][0-9]*)?$/;

function assertStrictSymmetricV1FlightLineInvariants(
  state: WorldState,
  aiAirlineIds: readonly string[],
): { totalFlightLines: number; multiRunShuttleCount: number } {
  let totalFlightLines = 0;
  let multiRunShuttleCount = 0;

  for (const rawId of aiAirlineIds) {
    const airline = state.airlines[rawId];
    expect(airline).toBeDefined();
    if (!airline) continue;

    const baseSet = new Set(airline.operatingBaseIds);
    const flMap = airline.flightLines ?? {};
    const flList = Object.values(flMap);
    totalFlightLines += flList.length;

    const flOwnedServices = new Set<string>();
    for (const fl of flList) {
      // S_1 must be anchored in airline.operatingBaseIds
      expect(fl.stopAirportIds[0]).toBe(fl.baseId);
      expect(baseSet.has(fl.baseId)).toBe(true);
      expect(fl.stopAirportIds.length).toBeGreaterThanOrEqual(2);
      expect(fl.stopAirportIds.length).toBeLessThanOrEqual(3);
      expect(fl.departureMinute % 5).toBe(0);
      for (const dw of fl.legDwellMinutes) {
        expect(dw % 5).toBe(0);
      }
      if ((fl.repeatsPerDay ?? 1) >= 2) {
        multiRunShuttleCount += 1;
      }
      for (const sId of fl.legServiceIds) {
        flOwnedServices.add(sId);
      }
    }

    // Zero orphan active one-way services and full 4-class cabinFaresCents on every active AI service
    for (const svc of Object.values(state.services)) {
      if (svc.airlineId !== airline.id) continue;
      if (svc.lifecycle === 'active' && svc.discontinueEffectiveMinute === null) {
        expect(flOwnedServices.has(svc.id)).toBe(true);
        expect(svc.cabinFaresCents).toBeDefined();
        for (const cls of CABIN_CLASS4_ORDER) {
          expect((svc.cabinFaresCents?.[cls] ?? 0n) > 0n).toBe(true);
        }
        expect((svc.cabinFaresCents?.premiumEconomy ?? 0n) > (svc.cabinFaresCents?.economy ?? 0n)).toBe(true);
        expect((svc.cabinFaresCents?.business ?? 0n) > (svc.cabinFaresCents?.premiumEconomy ?? 0n)).toBe(true);
        expect((svc.cabinFaresCents?.first ?? 0n) > (svc.cabinFaresCents?.business ?? 0n)).toBe(true);
      }
    }

    // Zero circular A -> B -> C -> A triangles; every active schedule rotation follows canonical ROT_<FL_ID>_D<1..7>[_R<2..R>]
    for (const ac of Object.values(state.fleet)) {
      if (ac.ownerAirlineId !== airline.id || ac.lifecycle === 'sold') continue;
      const revs = getOrderedAircraftRevisions(state.schedules[ac.id]);
      for (const rev of revs) {
        for (const rot of rev.rotations) {
          expect(rot.rotationId).toMatch(ROTATION_ID_REGEX);
          expect(rot.legs.length === 2 || rot.legs.length === 4).toBe(true);

          const endpoints = rot.legs.map((l) => {
            const s = state.services[l.serviceId];
            expect(s).toBeDefined();
            return [s?.originId ?? '', s?.destinationId ?? ''] as const;
          });
          // Symmetric out-and-back check: leg[k] = (A -> B) matches reverse leg[2n - 1 - k] = (B -> A)
          expect(baseSet.has(endpoints[0]?.[0] as never)).toBe(true);
          for (let k = 0; k < endpoints.length; k += 1) {
            const fwd = endpoints[k];
            const revLeg = endpoints[endpoints.length - 1 - k];
            expect(fwd?.[0]).toBe(revLeg?.[1]);
            expect(fwd?.[1]).toBe(revLeg?.[0]);
          }
        }
      }
    }
  }

  return { totalFlightLines, multiRunShuttleCount };
}

describe('AI-3 (ADR 0016): Symmetric Base-Anchored Flight-Line & Emergent Multi-Cabin AI', () => {
  it('enforces 100% symmetric FlightLineState invariants (0 triangles, 0 orphan services, multi-run shuttles, 4-class fares) across multi-week real-time execution', () => {
    const bundle: CatalogBundle = CatalogBundleSchema.parse({
      catalogId: 'cat-ai3-symmetric-v1',
      version: '1.0.0',
      provenance: 'synthetic-ai3-realtime-test',
      licenseId: 'PROJECT-SYNTHETIC-AI3',
      airports: [
        makeAirport({
          id: 'APT_PLAYER',
          iataCode: 'PLY',
          icaoCode: 'KPLY',
          city: 'Playerburg',
          latitudeMicrodeg: 25_795_865,
          longitudeMicrodeg: -80_287_046,
          populationCatchment: 4_500_000,
          incomeIndexBps: 11_500,
          tourismIndexBps: 11_000,
        }),
        makeAirport({
          id: 'APT_HUB1',
          iataCode: 'HB1',
          icaoCode: 'KHB1',
          city: 'Metro One',
          latitudeMicrodeg: 33_640_728,
          longitudeMicrodeg: -84_427_700,
          populationCatchment: 7_200_000,
          incomeIndexBps: 12_200,
          tourismIndexBps: 12_500,
        }),
        makeAirport({
          id: 'APT_HUB2',
          iataCode: 'HB2',
          icaoCode: 'KHB2',
          city: 'Metro Two',
          latitudeMicrodeg: 41_974_162,
          longitudeMicrodeg: -87_907_321,
          populationCatchment: 8_100_000,
          incomeIndexBps: 13_400,
          tourismIndexBps: 11_200,
        }),
        makeAirport({
          id: 'APT_SH1',
          iataCode: 'SH1',
          icaoCode: 'KSH1',
          city: 'Shortville',
          latitudeMicrodeg: 36_124_477,
          longitudeMicrodeg: -86_678_181,
          populationCatchment: 5_800_000,
          incomeIndexBps: 11_200,
          tourismIndexBps: 13_800,
        }),
        makeAirport({
          id: 'APT_SH2',
          iataCode: 'SH2',
          icaoCode: 'KSH2',
          city: 'Suncoast',
          latitudeMicrodeg: 28_431_158,
          longitudeMicrodeg: -81_308_083,
          populationCatchment: 6_400_000,
          incomeIndexBps: 10_800,
          tourismIndexBps: 14_600,
        }),
        makeAirport({
          id: 'APT_NE1',
          iataCode: 'NE1',
          icaoCode: 'KNE1',
          city: 'Eastport',
          latitudeMicrodeg: 40_641_311,
          longitudeMicrodeg: -73_778_139,
          populationCatchment: 9_600_000,
          incomeIndexBps: 14_200,
          tourismIndexBps: 12_400,
        }),
        makeAirport({
          id: 'APT_EU1',
          iataCode: 'EU1',
          icaoCode: 'EGLL',
          city: 'Londinium',
          latitudeMicrodeg: 51_470_022,
          longitudeMicrodeg: -454_295,
          populationCatchment: 10_400_000,
          incomeIndexBps: 14_800,
          tourismIndexBps: 13_000,
        }),
      ],
      aircraftTypes: [AC_A320NEO, AC_A321NEO, AC_B737_8, AC_A350_900],
    });
    const catalog = createCatalogIndex(bundle);

    const init = createInitialWorldState({
      worldId: asWorldId('w-ai3-sym'),
      ownerId: 'local',
      name: 'AI-3 Symmetric World',
      seed: 'ai3-sym-seed-1',
      catalogId: asCatalogId(bundle.catalogId),
      catalogVersion: bundle.version,
      difficulty: 'normal',
      clockMode: 'realtime',
      carrierPositioningMode: 'v1',
      pruneCompletedBookings: true,
      coalesceEpochManifests: true,
      airlines: [
        {
          id: asAirlineId('AIR_PLY'),
          name: 'Player Air',
          isHuman: true,
          homeAirportId: asAirportId('APT_PLAYER'),
          startingCashCents: 18_000_000_000n,
        },
        {
          id: asAirlineId('AIR_RIV1'),
          name: 'Rival One',
          isHuman: false,
          homeAirportId: asAirportId('APT_HUB1'),
          startingCashCents: 18_000_000_000n,
        },
        {
          id: asAirlineId('AIR_RIV2'),
          name: 'Rival Two',
          isHuman: false,
          homeAirportId: asAirportId('APT_HUB2'),
          startingCashCents: 18_000_000_000n,
        },
      ],
    });

    const seeded = seedInitialRivalNetworks({
      state: init.state,
      catalog,
      playerHomeAirportId: asAirportId('APT_PLAYER'),
      maxStarterBatchesPerRival: 2,
    });
    expect(seeded.seededBatchIds.length).toBeGreaterThanOrEqual(2);
    expect(validateWorldStateInvariants({ state: seeded.state, catalog })).toEqual({ ok: true });

    const seedCheck = assertStrictSymmetricV1FlightLineInvariants(seeded.state, [
      'AIR_RIV1',
      'AIR_RIV2',
    ]);
    expect(seedCheck.totalFlightLines).toBeGreaterThanOrEqual(2);
    expect(seedCheck.multiRunShuttleCount).toBeGreaterThanOrEqual(1);

    // Advance 2 full simulated weeks (20,160m = 4,032 ticks) with staggered AI waves & 360m 4-cabin booking waves
    const aiHook = createWorldAiPlanningHook();
    let state = seeded.state;
    const ticksPerHalfWeek = 1_008; // 5,040m chunks
    for (let stepIdx = 0; stepIdx < 4; stepIdx += 1) {
      const res = advanceRealtimeTicks({
        state,
        catalog,
        tickCount: ticksPerHalfWeek,
        aiPlanningHook: aiHook,
      });
      state = res.state;
      expect(validateWorldStateInvariants({ state, catalog })).toEqual({ ok: true });
      const liveCheck = assertStrictSymmetricV1FlightLineInvariants(state, [
        'AIR_RIV1',
        'AIR_RIV2',
      ]);
      expect(liveCheck.totalFlightLines).toBeGreaterThanOrEqual(2);
      expect(liveCheck.multiRunShuttleCount).toBeGreaterThanOrEqual(1);
    }
  });

  it('produces emergent strategic divergence (Slimline unbundled shuttle vs Lie-Flat full-service trunk & commonality family discipline) with identical AI code and zero archetype tags', () => {
    // Cluster 1 (Sun Isles): 3 dense short-haul leisure islands (~650-950 km apart, 2,250m runways, isolated >8,000 km from Trunk cluster)
    // Cluster 2 (Global Trunk Capitals): 3 ultra-affluent intercontinental hubs (~5,600-6,400 km apart, 3,900m runways)
    const bundle: CatalogBundle = CatalogBundleSchema.parse({
      catalogId: 'cat-ai3-divergence-v1',
      version: '1.0.0',
      provenance: 'synthetic-ai3-divergence-test',
      licenseId: 'PROJECT-SYNTHETIC-AI3',
      airports: [
        // High-density short-haul leisure island shuttle cluster (~380-450 km apart, 2,150m secondary island runways, isolated >14,000 km from Trunk cluster)
        makeAirport({
          id: 'APT_SUN_BASE',
          iataCode: 'SNB',
          icaoCode: 'YSNB',
          city: 'Coral Bay',
          latitudeMicrodeg: -27_384_167,
          longitudeMicrodeg: 153_117_500,
          populationCatchment: 14_500_000,
          incomeIndexBps: 8_800,
          tourismIndexBps: 16_200,
          longestRunwayMeters: 2_150,
          movementsPerHour: 60,
          movementsPer15Minutes: 18,
          utcOffsetMinutes: 600,
        }),
        makeAirport({
          id: 'APT_SUN_A',
          iataCode: 'SNA',
          icaoCode: 'YSNA',
          city: 'Palm Reef',
          latitudeMicrodeg: -23_850_000,
          longitudeMicrodeg: 151_250_000,
          populationCatchment: 13_800_000,
          incomeIndexBps: 8_600,
          tourismIndexBps: 16_500,
          longestRunwayMeters: 2_150,
          movementsPerHour: 60,
          movementsPer15Minutes: 18,
          utcOffsetMinutes: 600,
        }),
        makeAirport({
          id: 'APT_SUN_B',
          iataCode: 'SNC',
          icaoCode: 'YSNC',
          city: 'Lagoon Coast',
          latitudeMicrodeg: -30_950_000,
          longitudeMicrodeg: 152_850_000,
          populationCatchment: 14_800_000,
          incomeIndexBps: 9_000,
          tourismIndexBps: 15_800,
          longestRunwayMeters: 2_150,
          movementsPerHour: 60,
          movementsPer15Minutes: 18,
          utcOffsetMinutes: 600,
        }),
        // Long-haul high-income trunk cluster (New York / London / Tokyo distances ~5,570-6,700 km, isolated from -27,+153 > 15,000 km / beyond narrowbody range)
        makeAirport({
          id: 'APT_TRK_BASE',
          iataCode: 'TKB',
          icaoCode: 'KTKB',
          city: 'New Amsterdam',
          latitudeMicrodeg: 40_641_311,
          longitudeMicrodeg: -73_778_139,
          populationCatchment: 15_500_000,
          incomeIndexBps: 16_500,
          tourismIndexBps: 9_800,
          longestRunwayMeters: 4_000,
          utcOffsetMinutes: -300,
        }),
        makeAirport({
          id: 'APT_TRK_LON',
          iataCode: 'TKL',
          icaoCode: 'ETKL',
          city: 'Thames Spire',
          latitudeMicrodeg: 51_470_022,
          longitudeMicrodeg: -454_295,
          populationCatchment: 14_800_000,
          incomeIndexBps: 16_200,
          tourismIndexBps: 10_000,
          longestRunwayMeters: 3_900,
          utcOffsetMinutes: 0,
        }),
        makeAirport({
          id: 'APT_TRK_FRA',
          iataCode: 'TKF',
          icaoCode: 'ETKF',
          city: 'Rhine Finanz',
          latitudeMicrodeg: 50_033_333,
          longitudeMicrodeg: 8_570_556,
          populationCatchment: 13_600_000,
          incomeIndexBps: 16_400,
          tourismIndexBps: 9_400,
          longestRunwayMeters: 4_000,
          utcOffsetMinutes: 60,
        }),
      ],
      aircraftTypes: [AC_A320NEO, AC_A321NEO, AC_B737_8, AC_B737_9, AC_A350_900],
    });
    const catalog = createCatalogIndex(bundle);

    const init = createInitialWorldState({
      worldId: asWorldId('w-ai3-diverge'),
      ownerId: 'local',
      name: 'AI-3 Emergent Divergence',
      seed: 'ai3-divergence-seed',
      catalogId: asCatalogId(bundle.catalogId),
      catalogVersion: bundle.version,
      difficulty: 'normal',
      clockMode: 'realtime',
      carrierPositioningMode: 'v1',
      pruneCompletedBookings: true,
      coalesceEpochManifests: true,
      airlines: [
        {
          id: asAirlineId('AIR_SUN'),
          name: 'Carrier Alpha',
          isHuman: false,
          homeAirportId: asAirportId('APT_SUN_BASE'),
          startingCashCents: 26_000_000_000n,
        },
        {
          id: asAirlineId('AIR_TRK'),
          name: 'Carrier Beta',
          isHuman: false,
          homeAirportId: asAirportId('APT_TRK_BASE'),
          startingCashCents: 26_000_000_000n,
        },
      ],
    });

    // Force BOTH carriers to use the EXACT same 'balanced' personality weights (whose legacy preferredCategories[0] is 'narrowbody'!)
    // so 100% of fleet, cabin, policy, and brand divergence emerges strictly from local OD market physics!
    const neutralOverrides = {
      AIR_SUN: 'balanced' as const,
      AIR_TRK: 'balanced' as const,
    };

    const seeded = seedInitialRivalNetworks({
      state: init.state,
      catalog,
      maxStarterBatchesPerRival: 2,
      personalityOverrides: neutralOverrides,
    });
    expect(validateWorldStateInvariants({ state: seeded.state, catalog })).toEqual({ ok: true });

    const aiHook = createWorldAiPlanningHook({
      personalityOverrides: neutralOverrides,
    });
    const sim = advanceRealtimeTicks({
      state: seeded.state,
      catalog,
      tickCount: (MINUTES_PER_WEEK * 2) / 5, // 2 full weeks
      aiPlanningHook: aiHook,
    });
    const finalState = sim.state;
    expect(validateWorldStateInvariants({ state: finalState, catalog })).toEqual({ ok: true });

    const sunAirline = finalState.airlines.AIR_SUN;
    const trkAirline = finalState.airlines.AIR_TRK;
    expect(sunAirline).toBeDefined();
    expect(trkAirline).toBeDefined();
    if (!sunAirline || !trkAirline) return;

    // Both carriers remain solvent with healthy Satisfaction
    expect(sunAirline.status).toBe('active');
    expect(trkAirline.status).toBe('active');
    expect(sunAirline.ledger.cash > 0n).toBe(true);
    expect(trkAirline.ledger.cash > 0n).toBe(true);
    expect(getEffectiveSatisfactionReputationBps(sunAirline)).toBeGreaterThanOrEqual(5_500);
    expect(getEffectiveSatisfactionReputationBps(trkAirline)).toBeGreaterThanOrEqual(6_000);

    // 1. Policy divergence: short-haul leisure carrier adopts unbundled ancillaries; long-haul trunk carrier adopts included bags & hot meals
    const sunPolicy = getEffectiveAirlinePolicy(sunAirline);
    const trkPolicy = getEffectiveAirlinePolicy(trkAirline);
    expect(sunPolicy.economyLuggagePolicy).toBe('unbundled_bag_fees');
    expect(sunPolicy.economyMealPolicy).toBe('buy_on_board');
    expect(trkPolicy.economyLuggagePolicy).toBe('checked_bag_included');
    expect(trkPolicy.economyMealPolicy).toBe('hot_meals_haul_scaled');
    expect(['competitive', 'premier']).toContain(trkPolicy.salaryTier);

    // 2. Fleet & Cabin Hardware divergence: Sun operates high-density narrowbody shuttles; Trunk operates Lie-Flat widebodies
    const sunFleet = Object.values(finalState.fleet).filter(
      (a) => a.ownerAirlineId === 'AIR_SUN' && a.lifecycle === 'active',
    );
    const trkFleet = Object.values(finalState.fleet).filter(
      (a) => a.ownerAirlineId === 'AIR_TRK' && a.lifecycle === 'active',
    );
    expect(sunFleet.length).toBeGreaterThanOrEqual(1);
    expect(trkFleet.length).toBeGreaterThanOrEqual(1);

    const sunHasSlimline = sunFleet.some((a) =>
      a.cabinConfig?.sections.some((s) => s.seatClassId === 'slimline_economy' && s.seats >= 170),
    );
    const trkHasLieFlat = trkFleet.some((a) =>
      a.cabinConfig?.sections.some(
        (s) =>
          (s.seatClassId === 'lie_flat_business' || s.seatClassId === 'first_suite') &&
          s.seats > 0,
      ),
    );
    expect(sunHasSlimline).toBe(true);
    expect(trkHasLieFlat).toBe(true);

    // 3. Commonality discipline: Sun maintains 100% single-family narrowbody commonality (0.90x..0.92x maint discount, 1.00x crew!)
    const sunComm = computeAirlineFleetCommonality(finalState, asAirlineId('AIR_SUN'), catalog);
    expect(sunComm.activeMaintenanceFamilyCount).toBe(1);
    expect(sunComm.activeCockpitGroupCount).toBe(1);
    expect(sunComm.maintCommonalityMultiplierBps).toBeLessThanOrEqual(9_200);
    expect(sunComm.crewCommonalityMultiplierBps).toBe(10_000);

    // Also verify marginal fleet commonality spillover prefers active AIRBUS_A320_FAM over unrelated BOEING_737_FAM
    const costBase = computeExistingFleetCostBase({
      state: finalState,
      airlineId: asAirlineId('AIR_SUN'),
      catalog,
    });
    const ranked = rankCommonalityAwareAircraftForCorridor({
      state: finalState,
      airlineId: asAirlineId('AIR_SUN'),
      catalog,
      baseId: asAirportId('APT_SUN_BASE'),
      stopAirportIds: [asAirportId('APT_SUN_BASE'), asAirportId('APT_SUN_B')],
      underservedBiDemand: 3_800n,
      fleetCostBase: costBase,
      maxPurchasePriceCents: 10_000_000_000n,
    });
    const sameFamilyEntry = ranked.find((r) =>
      costBase.activeFamilies.has(r.aircraftType.maintenanceFamily ?? ''),
    );
    const otherFamilyEntry = ranked.find(
      (r) => !costBase.activeFamilies.has(r.aircraftType.maintenanceFamily ?? ''),
    );
    expect((sameFamilyEntry?.fleetSpilloverPenaltyCents ?? 0n) < (otherFamilyEntry?.fleetSpilloverPenaltyCents ?? 1n)).toBe(true);

    // 4. Emergent Premiumness Reputation separation
    const sunPrem = getEffectivePremiumnessReputationBps(sunAirline);
    const trkPrem = getEffectivePremiumnessReputationBps(trkAirline);
    expect(trkPrem).toBeGreaterThan(sunPrem + 1_800);
  });

  it('enforces High-Plateau (>= 2,438m) certification, mid-flight PendingTailTransition safety, DeleteFlightLine ferry recall, and strict actor isolation', () => {
    const bundle: CatalogBundle = CatalogBundleSchema.parse({
      catalogId: 'cat-ai3-plateau-rt-v1',
      version: '1.0.0',
      provenance: 'synthetic-ai3-safety-test',
      licenseId: 'PROJECT-SYNTHETIC-AI3',
      airports: [
        makeAirport({
          id: 'APT_LHA',
          iataCode: 'LHA',
          icaoCode: 'ZLHA',
          city: 'Plateau Summit',
          latitudeMicrodeg: 29_297_778,
          longitudeMicrodeg: 90_911_944,
          elevationMeters: 3_570, // >= 2,438m High-Plateau!
          populationCatchment: 5_200_000,
          incomeIndexBps: 11_500,
          tourismIndexBps: 14_000,
          longestRunwayMeters: 4_000,
        }),
        makeAirport({
          id: 'APT_CTU',
          iataCode: 'CTU',
          icaoCode: 'ZCTU',
          city: 'Basin Hub',
          latitudeMicrodeg: 30_578_528,
          longitudeMicrodeg: 103_947_086,
          elevationMeters: 495,
          populationCatchment: 9_200_000,
          incomeIndexBps: 12_200,
          tourismIndexBps: 13_200,
          longestRunwayMeters: 3_800,
        }),
        makeAirport({
          id: 'APT_CKG',
          iataCode: 'CKG',
          icaoCode: 'ZCKG',
          city: 'River Gorge',
          latitudeMicrodeg: 29_719_217,
          longitudeMicrodeg: 106_641_678,
          elevationMeters: 416,
          populationCatchment: 8_800_000,
          incomeIndexBps: 11_800,
          tourismIndexBps: 12_800,
          longestRunwayMeters: 3_600,
        }),
        makeAirport({
          id: 'APT_TINY',
          iataCode: 'TNY',
          icaoCode: 'ZTNY',
          city: 'Remote Outpost',
          latitudeMicrodeg: 31_120_000,
          longitudeMicrodeg: 97_180_000,
          elevationMeters: 3_200,
          populationCatchment: 18_000, // Chronically unprofitable thin market for a 180-seat jet!
          incomeIndexBps: 6_500,
          tourismIndexBps: 7_000,
          longestRunwayMeters: 3_600,
        }),
      ],
      // AC_B737_8 is slightly cheaper than AC_A320NEO, so without High-Plateau awareness an AI would try B737-8 and fail HIGH_PLATEAU_UNCERTIFIED!
      aircraftTypes: [AC_B737_8, AC_A320NEO],
    });
    const catalog = createCatalogIndex(bundle);
    const lha = catalog.airports.get(asAirportId('APT_LHA'));
    expect(lha && isHighPlateauAirport(lha)).toBe(true);

    const init = createInitialWorldState({
      worldId: asWorldId('w-ai3-safety'),
      ownerId: 'local',
      name: 'AI-3 Plateau & Realtime Transition Safety',
      seed: 'ai3-safety-seed',
      catalogId: asCatalogId(bundle.catalogId),
      catalogVersion: bundle.version,
      difficulty: 'normal',
      clockMode: 'realtime',
      carrierPositioningMode: 'v1',
      pruneCompletedBookings: true,
      coalesceEpochManifests: true,
      airlines: [
        {
          id: asAirlineId('AIR_PLAT'),
          name: 'Plateau Air',
          isHuman: false,
          homeAirportId: asAirportId('APT_LHA'),
          startingCashCents: 14_000_000_000n,
        },
        {
          id: asAirlineId('AIR_BASIN'),
          name: 'Basin Air',
          isHuman: false,
          homeAirportId: asAirportId('APT_CTU'),
          startingCashCents: 14_000_000_000n,
        },
      ],
    });

    const seeded = seedInitialRivalNetworks({
      state: init.state,
      catalog,
      maxStarterBatchesPerRival: 1,
    });
    expect(validateWorldStateInvariants({ state: seeded.state, catalog })).toEqual({ ok: true });

    // 1. High-Plateau safety: Plateau Air MUST exclusively purchase highPlateauCertified AC_A320NEO (zero AC_B737_8)
    const platFleet = Object.values(seeded.state.fleet).filter(
      (a) => a.ownerAirlineId === 'AIR_PLAT' && a.lifecycle === 'active',
    );
    expect(platFleet.length).toBe(1);
    expect(platFleet[0]?.typeId).toBe(AC_A320NEO.id);

    // 2. Strict Actor Isolation: perturbing AIR_BASIN's private cash, salaryTier, staffProficiencyBps, and flightLines
    // must leave AIR_PLAT's snapshot and planned batches 100% identical!
    const snapClean = buildAiPlanningSnapshot(seeded.state, asAirlineId('AIR_PLAT'), { catalog });
    const planClean = planRivalAirlineWeek({
      snapshot: snapClean,
      catalog,
      customPersonality: AI_PERSONALITIES.balanced,
    });

    const basinOrig = seeded.state.airlines.AIR_BASIN;
    expect(basinOrig).toBeDefined();
    if (!basinOrig) return;

    const perturbedPrivateState: WorldState = {
      ...seeded.state,
      airlines: {
        ...seeded.state.airlines,
        AIR_BASIN: {
          ...basinOrig,
          ledger: {
            ...basinOrig.ledger,
            cash: basinOrig.ledger.cash + 99_000_000_000n,
            equity: basinOrig.ledger.equity + 99_000_000_000n,
          },
          policy: {
            ...(basinOrig.policy ?? getEffectiveAirlinePolicy(basinOrig)),
            salaryTier: 'premier',
          },
          staffProficiencyBps: 9_999,
          flightLines: {},
        },
      },
    };
    const snapPerturbed = buildAiPlanningSnapshot(perturbedPrivateState, asAirlineId('AIR_PLAT'), {
      catalog,
    });
    const planPerturbed = planRivalAirlineWeek({
      snapshot: snapPerturbed,
      catalog,
      customPersonality: AI_PERSONALITIES.balanced,
    });

    // Rival private fields are stripped from sandboxState and produce 100% identical decisions
    expect(snapPerturbed.sandboxState.airlines.AIR_BASIN?.policy?.salaryTier).toBe('standard');
    expect(snapPerturbed.sandboxState.airlines.AIR_BASIN?.staffProficiencyBps).toBeUndefined();
    expect(snapPerturbed.sandboxState.airlines.AIR_BASIN?.flightLines).toBeUndefined();
    expect(planPerturbed.acceptedBatches).toEqual(planClean.acceptedBatches);

    // 3. Mid-flight PendingTailTransition & DeleteFlightLine ferry recall safety:
    // Reassign AIR_PLAT's tail onto a genuinely thin loss-making Flight Line (APT_LHA <-> APT_TINY),
    // advance until airborne outbound (`APT_LHA -> APT_TINY`), and verify AI retires the loss-making line
    // via DeleteFlightLine, arming `ferry_after_touchdown` recall without thrashing!
    const platTailId = platFleet[0]?.id;
    expect(platTailId).toBeDefined();
    if (!platTailId) return;

    const oldFlId = Object.keys(seeded.state.airlines.AIR_PLAT?.flightLines ?? {})[0];
    const thinFlId = asFlightLineId('FL_TINY_LOSS');
    const svcTinyOut = asServiceId('SVC_FL_TINY_LOSS_L1_LHA_TNY');
    const svcTinyIn = asServiceId('SVC_FL_TINY_LOSS_L2_TNY_LHA');

    const setupLossBatch = {
      id: asBatchId('batch-setup-thin-loss'),
      commands: [
        ...(oldFlId
          ? [
              {
                id: asCommandId('cmd-del-old-fl'),
                worldId: seeded.state.worldId,
                airlineId: asAirlineId('AIR_PLAT'),
                expectedVersion: seeded.state.currentVersion,
                command: {
                  kind: 'DeleteFlightLine' as const,
                  flightLineId: asFlightLineId(oldFlId),
                },
              },
            ]
          : []),
        {
          id: asCommandId('cmd-svc-tny-out'),
          worldId: seeded.state.worldId,
          airlineId: asAirlineId('AIR_PLAT'),
          expectedVersion: seeded.state.currentVersion,
          command: {
            kind: 'UpsertService' as const,
            serviceId: svcTinyOut,
            originId: asAirportId('APT_LHA'),
            destinationId: asAirportId('APT_TINY'),
            fareCents: 12_000,
            cabinFaresCents: {
              economy: 12_000,
              premiumEconomy: 18_600,
              business: 33_600,
              first: 54_000,
            },
          },
        },
        {
          id: asCommandId('cmd-svc-tny-in'),
          worldId: seeded.state.worldId,
          airlineId: asAirlineId('AIR_PLAT'),
          expectedVersion: seeded.state.currentVersion,
          command: {
            kind: 'UpsertService' as const,
            serviceId: svcTinyIn,
            originId: asAirportId('APT_TINY'),
            destinationId: asAirportId('APT_LHA'),
            fareCents: 12_000,
            cabinFaresCents: {
              economy: 12_000,
              premiumEconomy: 18_600,
              business: 33_600,
              first: 54_000,
            },
          },
        },
        {
          id: asCommandId('cmd-fl-tny'),
          worldId: seeded.state.worldId,
          airlineId: asAirlineId('AIR_PLAT'),
          expectedVersion: seeded.state.currentVersion,
          command: {
            kind: 'UpsertFlightLine' as const,
            flightLine: {
              id: thinFlId,
              flightNumberPrefix: 'PL',
              legFlightNumbers: ['PL901', 'PL902'],
              baseId: asAirportId('APT_LHA'),
              stopAirportIds: [asAirportId('APT_LHA'), asAirportId('APT_TINY')],
              aircraftTypeId: AC_A320NEO.id,
              timeReference: 'base_local' as const,
              departureMinute: 60,
              legDwellMinutes: [50, 50],
              activeWeekdays: [0, 1, 2, 3, 4, 5, 6],
              legServiceIds: [svcTinyOut, svcTinyIn],
              throughDraftFares: [],
            },
          },
        },
        {
          id: asCommandId('cmd-sched-tny'),
          worldId: seeded.state.worldId,
          airlineId: asAirlineId('AIR_PLAT'),
          expectedVersion: seeded.state.currentVersion,
          command: {
            kind: 'SetAircraftSchedule' as const,
            aircraft: { aircraftId: platTailId },
            revision: {
              revisionId: asRevisionId('rev-thin-loss'),
              effectiveFromMinute: 0,
              rotations: [0, 1, 2, 3, 4, 5, 6].map((d) => ({
                rotationId: asRotationId(`ROT_FL_TINY_LOSS_D${String(d + 1)}`),
                aircraft: { aircraftId: platTailId },
                departureMinuteOfWeek: d * 1_440 + 60,
                legs: [
                  { legId: 'L1', serviceId: svcTinyOut, dwellAfterArrivalMinutes: 50 },
                  { legId: 'L2', serviceId: svcTinyIn, dwellAfterArrivalMinutes: 50 },
                ],
              })),
            },
          },
        },
      ],
    };

    const thinApplied = applyRealtimeCommandBatch({
      state: seeded.state,
      batch: setupLossBatch,
      catalog,
    });
    expect(thinApplied.ok).toBe(true);
    if (!thinApplied.ok) return;

    let rtState = thinApplied.state;
    let airborneOutboundFound = false;
    for (let t = 0; t < 200; t += 1) {
      rtState = advanceRealtimeTicks({ state: rtState, catalog, tickCount: 1 }).state;
      const inFlightId = rtState.fleet[platTailId]?.inFlightOccurrenceId;
      const inFlightOcc = inFlightId ? rtState.occurrences[inFlightId] : undefined;
      if (inFlightOcc && inFlightOcc.destinationId === asAirportId('APT_TINY')) {
        airborneOutboundFound = true;
        break;
      }
    }
    expect(airborneOutboundFound).toBe(true);

    const platAirline = rtState.airlines.AIR_PLAT;
    expect(platAirline).toBeDefined();
    if (!platAirline) return;

    const lossRecords: RollingSettledLegRecord[] = [];
    for (let i = 0; i < 8; i += 1) {
      const svcId = i % 2 === 0 ? svcTinyOut : svcTinyIn;
      const svc = rtState.services[svcId];
      if (!svc) continue;
      lossRecords.push({
        occurrenceId: asOccurrenceId(`occ:loss:${String(i)}`),
        serviceId: svc.id,
        airlineId: asAirlineId('AIR_PLAT'),
        originId: svc.originId,
        destinationId: svc.destinationId,
        departureMinute: asSimMinute(Math.max(0, Number(rtState.clock.simMinute) - 40 + i * 2)),
        arrivalMinute: asSimMinute(Math.max(0, Number(rtState.clock.simMinute) - 20 + i * 2)),
        offeredSeats: 180,
        boardedPassengers: 4,
        legRevenueCents: 48_000n,
        legOperatingCostCents: 1_500_000n,
      });
    }

    const distressedMidFlightState: WorldState = {
      ...rtState,
      airlines: {
        ...rtState.airlines,
        AIR_PLAT: {
          ...platAirline,
          status: 'distressed',
        },
      },
      rollingSettledLegs: [...(rtState.rollingSettledLegs ?? []), ...lossRecords],
    };

    const midFlightSnap = buildAiPlanningSnapshot(
      distressedMidFlightState,
      asAirlineId('AIR_PLAT'),
      { catalog },
    );
    const midFlightPlan = planRivalAirlineWeek({
      snapshot: midFlightSnap,
      catalog,
    });
    expect(midFlightPlan.acceptedBatches.length).toBeGreaterThanOrEqual(1);
    const hasDeleteFl = midFlightPlan.acceptedBatches.some((b) =>
      b.commands.some((c) => c.command.kind === 'DeleteFlightLine' && c.command.flightLineId === thinFlId),
    );
    expect(hasDeleteFl).toBe(true);

    // Execute via applyRealtimeCommandBatch while airborne outbound -> stages ferry_after_touchdown PendingTailTransition!
    let postBatchRt = distressedMidFlightState;
    for (const b of midFlightPlan.acceptedBatches) {
      const stamped = {
        ...b,
        commands: b.commands.map((c) => ({ ...c, expectedVersion: postBatchRt.currentVersion })),
      };
      const exec = applyRealtimeCommandBatch({
        state: postBatchRt,
        batch: stamped,
        catalog,
      });
      expect(exec.ok).toBe(true);
      if (exec.ok) {
        postBatchRt = exec.state;
      }
    }
    expect(postBatchRt.fleet[platTailId]?.inFlightOccurrenceId).not.toBeNull();
    expect(postBatchRt.fleet[platTailId]?.pendingTransition?.trigger).toBe('ferry_after_touchdown');
    expect(validateWorldStateInvariants({ state: postBatchRt, catalog })).toEqual({ ok: true });

    // Anti-thrash guard: running another AI planning wave immediately while pendingTransition is armed must NOT touch platTailId
    const antiThrashSnap = buildAiPlanningSnapshot(postBatchRt, asAirlineId('AIR_PLAT'), {
      catalog,
    });
    const antiThrashPlan = planRivalAirlineWeek({
      snapshot: antiThrashSnap,
      catalog,
    });
    const touchesBusyTail = antiThrashPlan.acceptedBatches.some((b) =>
      b.commands.some(
        (c) =>
          ((c.command.kind === 'SetAircraftSchedule' ||
            c.command.kind === 'ReconfigureAircraftCabin') &&
            'aircraftId' in c.command.aircraft &&
            c.command.aircraft.aircraftId === platTailId) ||
          (c.command.kind === 'SellAircraft' && c.command.aircraftId === platTailId),
      ),
    );
    expect(touchesBusyTail).toBe(false);

    // Advance past touchdown & ferry completion and verify pendingTransition resolves cleanly with 100% world invariants
    for (let step = 0; step < 120; step += 1) {
      postBatchRt = advanceRealtimeTicks({ state: postBatchRt, catalog, tickCount: 1 }).state;
      expect(validateWorldStateInvariants({ state: postBatchRt, catalog })).toEqual({ ok: true });
    }
    expect(postBatchRt.fleet[platTailId]?.pendingTransition).toBeUndefined();
    expect(postBatchRt.fleet[platTailId]?.currentAirportId).toBe(asAirportId('APT_LHA'));
  });

  it('constructs selective 3-stop symmetric ThroughService Flight Lines when range-bridging beats nonstop and tunes 4-class cabinFaresCents independently from settled per-cabin loads', () => {
    // Range-capped crossover jet (2,400 km max range): can fly Base -> Mid (1,550 km) and Mid -> End (1,550 km),
    // but CANNOT fly Base -> End nonstop (3,050 km > 2,400 km)!
    const acCrossover = makeRealJet({
      id: 'AC_E195_E2_SHORT',
      modelCode: 'E295',
      icaoTypeCode: 'E295',
      manufacturer: 'Embraer',
      family: 'E-Jet E2',
      name: 'Embraer E195-E2 Crossover',
      category: 'regional',
      maintenanceFamily: 'EMBRAER_E2_FAM',
      cockpitGroup: 'EMBRAER_EJET',
      cabinLengthCm: 2_380,
      cabinWidthCm: 274,
      aisleCount: 1,
      standardEconomyAbreast: 4,
      maxEconomyAbreast: 4,
      economySeats: 120,
      maxExitSeats: 136,
      rangeMeters: 2_400_000,
      cruiseKmh: 820,
      turnaroundMinutes: 30,
      maintenanceCentsPerBlockHour: 84_000,
      crewCentsPerBlockHour: 76_000,
      purchasePriceCents: '3100000000',
      minRunwayLengthMeters: 1_650,
      defaultCabinLayout: {
        slimline_economy: 0,
        standard_economy: 108,
        premium_economy: 0,
        regional_business: 12,
        lie_flat_business: 0,
        first_suite: 0,
      },
      bareEmptyWeightKg: 33_200,
      operatingEmptyWeightKg: 35_400,
      maxZeroFuelWeightKg: 51_800,
      maxLandingWeightKg: 54_000,
      maxTakeoffWeightKg: 61_500,
      maxFuelCapacityKg: 13_500,
      breguetRangeKm: 15_500,
      highPlateauCertified: true,
    });

    const bundle: CatalogBundle = CatalogBundleSchema.parse({
      catalogId: 'cat-ai3-3stop-pricing-v1',
      version: '1.0.0',
      provenance: 'synthetic-ai3-3stop-test',
      licenseId: 'PROJECT-SYNTHETIC-AI3',
      airports: [
        makeAirport({
          id: 'APT_WEST',
          iataCode: 'WST',
          icaoCode: 'KWST',
          city: 'West Coast',
          latitudeMicrodeg: 34_052_235,
          longitudeMicrodeg: -118_243_683,
          populationCatchment: 8_500_000,
          incomeIndexBps: 13_500,
          tourismIndexBps: 12_000,
        }),
        makeAirport({
          id: 'APT_STEP',
          iataCode: 'STP',
          icaoCode: 'KSTP',
          city: 'Midway Step',
          latitudeMicrodeg: 36_153_980,
          longitudeMicrodeg: -101_831_297,
          populationCatchment: 3_400_000,
          incomeIndexBps: 12_200,
          tourismIndexBps: 11_000,
        }),
        makeAirport({
          id: 'APT_EAST',
          iataCode: 'EST',
          icaoCode: 'KEST',
          city: 'East Coast',
          latitudeMicrodeg: 38_907_192,
          longitudeMicrodeg: -84_512_020,
          populationCatchment: 9_800_000,
          incomeIndexBps: 14_200,
          tourismIndexBps: 12_500,
        }),
      ],
      aircraftTypes: [acCrossover],
    });
    const catalog = createCatalogIndex(bundle);

    const init = createInitialWorldState({
      worldId: asWorldId('w-ai3-3stop'),
      ownerId: 'local',
      name: 'AI-3 3-Stop & 4-Cabin Pricing',
      seed: 'ai3-3stop-seed',
      catalogId: asCatalogId(bundle.catalogId),
      catalogVersion: bundle.version,
      difficulty: 'normal',
      clockMode: 'realtime',
      carrierPositioningMode: 'v1',
      airlines: [
        {
          id: asAirlineId('AIR_BRIDGE'),
          name: 'Bridge Carrier',
          isHuman: false,
          homeAirportId: asAirportId('APT_WEST'),
          startingCashCents: 16_000_000_000n,
        },
      ],
    });

    const seeded = seedInitialRivalNetworks({
      state: init.state,
      catalog,
      maxStarterBatchesPerRival: 2,
    });
    expect(validateWorldStateInvariants({ state: seeded.state, catalog })).toEqual({ ok: true });

    const bridgeAirline = seeded.state.airlines.AIR_BRIDGE;
    expect(bridgeAirline).toBeDefined();
    if (!bridgeAirline) return;
    const fls = Object.values(bridgeAirline.flightLines ?? {});
    const threeStopFl = fls.find((fl) => fl.stopAirportIds.length === 3);
    expect(threeStopFl).toBeDefined();
    if (!threeStopFl) return;

    // Verify 4 symmetric legs (WST -> STP -> EST -> STP -> WST), <= 180m intermediate dwell, and 2 auto-summed 4-class ThroughServices
    expect(threeStopFl.stopAirportIds).toEqual([
      asAirportId('APT_WEST'),
      asAirportId('APT_STEP'),
      asAirportId('APT_EAST'),
    ]);
    expect(threeStopFl.legServiceIds.length).toBe(4);
    expect(threeStopFl.legDwellMinutes[0]).toBeLessThanOrEqual(180);
    expect(threeStopFl.legDwellMinutes[2]).toBeLessThanOrEqual(180);
    expect(threeStopFl.throughDraftFares.length).toBe(2);

    for (const td of threeStopFl.throughDraftFares) {
      const ts = seeded.state.throughServices[td.throughServiceId];
      expect(ts).toBeDefined();
      expect(ts?.cabinFaresCents).toBeDefined();
      const s0 = seeded.state.services[td.legServiceIds[0] ?? ''];
      const s1 = seeded.state.services[td.legServiceIds[1] ?? ''];
      for (const cls of CABIN_CLASS4_ORDER) {
        expect(ts?.cabinFaresCents?.[cls]).toBe(
          (s0?.cabinFaresCents?.[cls] ?? 0n) + (s1?.cabinFaresCents?.[cls] ?? 0n),
        );
      }
    }

    // Inject settled per-cabin traffic where Business is 95% full while Economy is 32% full,
    // and verify AI raises Business fare while discounting Economy independently!
    const targetSvcId = threeStopFl.legServiceIds[0];
    const targetSvcBefore = targetSvcId ? seeded.state.services[targetSvcId] : undefined;
    expect(targetSvcBefore?.cabinFaresCents).toBeDefined();
    if (!targetSvcId || !targetSvcBefore?.cabinFaresCents) return;

    const splitTrafficRecords: RollingSettledLegRecord[] = [];
    for (let k = 0; k < 5; k += 1) {
      for (const sId of threeStopFl.legServiceIds) {
        const s = seeded.state.services[sId];
        if (!s) continue;
        splitTrafficRecords.push({
          occurrenceId: asOccurrenceId(`occ:split:${sId}:${String(k)}`),
          serviceId: s.id,
          airlineId: asAirlineId('AIR_BRIDGE'),
          originId: s.originId,
          destinationId: s.destinationId,
          departureMinute: asSimMinute(200 + k * 60),
          arrivalMinute: asSimMinute(320 + k * 60),
          offeredSeats: 120,
          boardedPassengers: 46,
          legRevenueCents: 1_250_000n,
          legOperatingCostCents: 880_000n,
          offeredSeatsByCabin: { economy: 108, business: 12 },
          boardedPassengersByCabin: { economy: 34, business: 12 }, // Economy 31.5% LF (< 38%), Business 100% LF (>= 92%)!
        });
      }
    }

    const stateForPricing: WorldState = {
      ...seeded.state,
      clock: { ...seeded.state.clock, simMinute: asSimMinute(720) },
      rollingSettledLegs: splitTrafficRecords,
      // Exhaust cash reserve for new aircraft purchases so round focuses on commercial fare optimization
      airlines: {
        ...seeded.state.airlines,
        AIR_BRIDGE: {
          ...bridgeAirline,
          ledger: {
            ...bridgeAirline.ledger,
            cash: 400_000_000n,
            equity: bridgeAirline.ledger.equity - (bridgeAirline.ledger.cash - 400_000_000n),
          },
        },
      },
    };

    const snapPricing = buildAiPlanningSnapshot(stateForPricing, asAirlineId('AIR_BRIDGE'), {
      catalog,
    });
    const pricingCandidates = snapPricing.self.services;
    expect(pricingCandidates.length).toBeGreaterThanOrEqual(4);

    const planPricing = planRivalAirlineWeek({
      snapshot: snapPricing,
      catalog,
      minScoreThresholdCost: -1_000_000n as never, // Observe exact generated fare_adjustment candidate direction
    });
    const fareBatch = planPricing.acceptedBatches.find((b) =>
      b.commands.some((c) => c.command.kind === 'UpsertService' && c.command.serviceId === targetSvcId),
    );
    expect(fareBatch).toBeDefined();
    const upsertCmd = fareBatch?.commands.find(
      (c) => c.command.kind === 'UpsertService' && c.command.serviceId === targetSvcId,
    )?.command;
    if (upsertCmd?.kind === 'UpsertService') {
      expect(BigInt(upsertCmd.cabinFaresCents?.business ?? 0) > (targetSvcBefore.cabinFaresCents.business ?? 0n)).toBe(true);
      expect(BigInt(upsertCmd.cabinFaresCents?.economy ?? 0) < (targetSvcBefore.cabinFaresCents.economy ?? 0n)).toBe(true);
    }
  });
});
