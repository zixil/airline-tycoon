import { describe, expect, it } from 'vitest';
import {
  CatalogBundleSchema,
  SEAT_CLASS_SPECS,
  asAircraftId,
  asAircraftTypeId,
  asAirlineId,
  asAirportId,
  asBatchId,
  asCommandId,
  asDistanceMeters,
  asFlightLineId,
  asRevisionId,
  asRotationId,
  asServiceId,
  asSimMinute,
  asWorldId,
  computeAllowedFlightEnvelope,
  computeBlockFuelBurnKg,
  computeCabinRefitCostCents,
  computeConfiguredCabinStats,
  computeMaxSeatsAbreastForClass,
  getDefaultAircraftCabinConfig,
  hasRealAircraftPhysics,
  type AircraftCabinConfig,
  type AircraftTypeFixture,
  type AirportFixture,
  type CatalogBundle,
  type CommandBatch,
  type CommandEnvelope,
} from '@airline-tycoon/shared';
import {
  advanceWeek,
  applyCommandBatch,
  computeLegOperatingCost,
  createCatalogIndex,
  createInitialWorldState,
  validateWorldStateInvariants,
  verifyAccountingEquation,
} from '../index.js';

const REAL_BUNDLE: CatalogBundle = CatalogBundleSchema.parse({
  catalogId: 'cat-real-iata-5000-v1',
  version: '1.1.0-real-iata-aircraft',
  provenance: 'ourairports-public-domain+geonames-cc-by-4.0+worldbank-cc-by-4.0+open-aircraft-specs-v1',
  licenseId: 'PUBLIC-DOMAIN-AND-CC-BY-4.0',
  airports: [
    {
      id: 'APT_JFK', iataCode: 'JFK', icaoCode: 'KJFK', name: 'John F. Kennedy International Airport', city: 'New York', country: 'US', region: 'NA',
      latitudeMicrodeg: 40639447, longitudeMicrodeg: -73779317, elevationMeters: 4, plateauCategory: 'standard',
      populationCatchment: 12311747, incomeIndexBps: 12575, tourismIndexBps: 9494, runwayCount: 4, longestRunwayMeters: 4423,
      runwayEfficiencyBps: 9000, capacityProvenance: 'estimated', capacitySourceVersion: 'ourairports-paved-est-v1',
      movementsPerHour: 144, movementsPer15Minutes: 48, departureFeeCents: 250000, arrivalFeeCents: 250000, utcOffsetMinutes: -300,
    },
    {
      id: 'APT_LHR', iataCode: 'LHR', icaoCode: 'EGLL', name: 'London Heathrow Airport', city: 'London', country: 'GB', region: 'EU',
      latitudeMicrodeg: 51470748, longitudeMicrodeg: -459909, elevationMeters: 25, plateauCategory: 'standard',
      populationCatchment: 8104558, incomeIndexBps: 11929, tourismIndexBps: 9400, runwayCount: 2, longestRunwayMeters: 3901,
      runwayEfficiencyBps: 9000, capacityProvenance: 'estimated', capacitySourceVersion: 'ourairports-paved-est-v1',
      movementsPerHour: 72, movementsPer15Minutes: 24, departureFeeCents: 200000, arrivalFeeCents: 200000, utcOffsetMinutes: 0,
    },
    {
      id: 'APT_FRA', iataCode: 'FRA', icaoCode: 'EDDF', name: 'Frankfurt Main Airport', city: 'Frankfurt am Main', country: 'DE', region: 'EU',
      latitudeMicrodeg: 50026706, longitudeMicrodeg: 8558350, elevationMeters: 111, plateauCategory: 'standard',
      populationCatchment: 4758371, incomeIndexBps: 12230, tourismIndexBps: 9438, runwayCount: 4, longestRunwayMeters: 4000,
      runwayEfficiencyBps: 9000, capacityProvenance: 'estimated', capacitySourceVersion: 'ourairports-paved-est-v1',
      movementsPerHour: 144, movementsPer15Minutes: 48, departureFeeCents: 250000, arrivalFeeCents: 250000, utcOffsetMinutes: 60,
    },
    {
      id: 'APT_LCY', iataCode: 'LCY', icaoCode: 'EGLC', name: 'London City Airport', city: 'London', country: 'GB', region: 'EU',
      latitudeMicrodeg: 51505299, longitudeMicrodeg: 55278, elevationMeters: 6, plateauCategory: 'standard',
      populationCatchment: 1017974, incomeIndexBps: 11929, tourismIndexBps: 9400, runwayCount: 1, longestRunwayMeters: 1508,
      runwayEfficiencyBps: 8000, capacityProvenance: 'estimated', capacitySourceVersion: 'ourairports-paved-est-v1',
      movementsPerHour: 32, movementsPer15Minutes: 11, departureFeeCents: 105000, arrivalFeeCents: 105000, utcOffsetMinutes: 0,
    },
    {
      id: 'APT_LXA', iataCode: 'LXA', icaoCode: 'ZULS', name: 'Lhasa Gonggar International Airport', city: 'Shannan (Gonggar)', country: 'CN', region: 'AS',
      latitudeMicrodeg: 29298001, longitudeMicrodeg: 90911951, elevationMeters: 3570, plateauCategory: 'high_plateau',
      populationCatchment: 2054480, incomeIndexBps: 10391, tourismIndexBps: 8500, runwayCount: 3, longestRunwayMeters: 4000,
      runwayEfficiencyBps: 9000, capacityProvenance: 'estimated', capacitySourceVersion: 'ourairports-paved-est-v1',
      movementsPerHour: 108, movementsPer15Minutes: 36, departureFeeCents: 225000, arrivalFeeCents: 225000, utcOffsetMinutes: 480,
    },
  ],
  aircraftTypes: [
    {
      id: 'AC_A320NEO', modelCode: 'A320NEO', icaoTypeCode: 'A20N', manufacturer: 'Airbus', family: 'Airbus A320neo', name: 'Airbus A320neo',
      category: 'narrowbody', introYear: 2016, inProduction: true, engineCount: 2, propulsionType: 'turbofan',
      economySeats: 174, maxExitSeats: 194, rangeMeters: 5980000, maxFuelRangeMeters: 10817350, cruiseKmh: 833, turnaroundMinutes: 38,
      fuelBurnKgPerKmMilli: 2110, fixedFuelKgMilli: 363800, maintenanceCentsPerBlockHour: 172000, crewCentsPerBlockHour: 138000,
      purchasePriceCents: '5500000000', minRunwayLengthMeters: 1988, takeoffRunwayMtowSlMeters: 1988, landingRunwayMlwSlMeters: 1450,
      bareEmptyWeightKg: 41690, operatingEmptyWeightKg: 44300, maxZeroFuelWeightKg: 64300, maxLandingWeightKg: 67400,
      maxTakeoffWeightKg: 79000, maxFuelCapacityKg: 21385, cabinLengthCm: 2376, cabinWidthCm: 370, aisleCount: 1,
      standardEconomyAbreast: 6, maxEconomyAbreast: 6,
      defaultCabinLayout: { slimline_economy: 0, standard_economy: 174, premium_economy: 0, regional_business: 0, lie_flat_business: 0, first_suite: 0 },
      breguetRangeKm: 33634, taxiFuelKg: 190, climbFuelFractionPpm: 22000, landingFuelFractionPpm: 6000, reserveFuelFractionPpm: 42000,
      watFlatRatedAltitudeMeters: 1850, watClimbWeightLossPpmPerMeter: 68, serviceCeilingMeters: 12130, highPlateauCertified: true,
    },
    {
      id: 'AC_A319NEO', modelCode: 'A319NEO', icaoTypeCode: 'A19N', manufacturer: 'Airbus', family: 'Airbus A320neo', name: 'Airbus A319neo',
      category: 'narrowbody', introYear: 2019, inProduction: true, engineCount: 2, propulsionType: 'turbofan',
      economySeats: 140, maxExitSeats: 160, rangeMeters: 6940000, maxFuelRangeMeters: 10614931, cruiseKmh: 833, turnaroundMinutes: 36,
      fuelBurnKgPerKmMilli: 2099, fixedFuelKgMilli: 347100, maintenanceCentsPerBlockHour: 161500, crewCentsPerBlockHour: 125500,
      purchasePriceCents: '4900000000', minRunwayLengthMeters: 1800, takeoffRunwayMtowSlMeters: 1800, landingRunwayMlwSlMeters: 1360,
      bareEmptyWeightKg: 40500, operatingEmptyWeightKg: 42600, maxZeroFuelWeightKg: 60300, maxLandingWeightKg: 63900,
      maxTakeoffWeightKg: 75500, maxFuelCapacityKg: 21385, cabinLengthCm: 1944, cabinWidthCm: 370, aisleCount: 1,
      standardEconomyAbreast: 6, maxEconomyAbreast: 6,
      defaultCabinLayout: { slimline_economy: 0, standard_economy: 140, premium_economy: 0, regional_business: 0, lie_flat_business: 0, first_suite: 0 },
      breguetRangeKm: 31725, taxiFuelKg: 181, climbFuelFractionPpm: 22000, landingFuelFractionPpm: 6000, reserveFuelFractionPpm: 42000,
      watFlatRatedAltitudeMeters: 1850, watClimbWeightLossPpmPerMeter: 68, serviceCeilingMeters: 12500, highPlateauCertified: true,
    },
    {
      id: 'AC_B737_800', modelCode: 'B737-800', icaoTypeCode: 'B738', manufacturer: 'Boeing', family: 'Boeing 737 NG', name: 'Boeing 737-800',
      category: 'narrowbody', introYear: 1998, inProduction: false, engineCount: 2, propulsionType: 'turbofan',
      economySeats: 174, maxExitSeats: 189, rangeMeters: 5436000, maxFuelRangeMeters: 8086161, cruiseKmh: 842, turnaroundMinutes: 38,
      fuelBurnKgPerKmMilli: 2887, fixedFuelKgMilli: 363835, maintenanceCentsPerBlockHour: 192500, crewCentsPerBlockHour: 138000,
      purchasePriceCents: '4400000000', minRunwayLengthMeters: 2150, takeoffRunwayMtowSlMeters: 2150, landingRunwayMlwSlMeters: 1630,
      bareEmptyWeightKg: 38803, operatingEmptyWeightKg: 41413, maxZeroFuelWeightKg: 62732, maxLandingWeightKg: 66361,
      maxTakeoffWeightKg: 79016, maxFuelCapacityKg: 20894, cabinLengthCm: 2304, cabinWidthCm: 354, aisleCount: 1,
      standardEconomyAbreast: 6, maxEconomyAbreast: 6,
      defaultCabinLayout: { slimline_economy: 0, standard_economy: 174, premium_economy: 0, regional_business: 0, lie_flat_business: 0, first_suite: 0 },
      breguetRangeKm: 24062, taxiFuelKg: 190, climbFuelFractionPpm: 22000, landingFuelFractionPpm: 6000, reserveFuelFractionPpm: 42000,
      watFlatRatedAltitudeMeters: 1450, watClimbWeightLossPpmPerMeter: 85, serviceCeilingMeters: 12497, highPlateauCertified: false,
    },
    {
      id: 'AC_A350_900', modelCode: 'A350-900', icaoTypeCode: 'A359', manufacturer: 'Airbus', family: 'Airbus A350', name: 'Airbus A350-900',
      category: 'widebody', introYear: 2015, inProduction: true, engineCount: 2, propulsionType: 'turbofan',
      economySeats: 325, maxExitSeats: 440, rangeMeters: 15370000, maxFuelRangeMeters: 19112757, cruiseKmh: 903, turnaroundMinutes: 65,
      fuelBurnKgPerKmMilli: 6165, fixedFuelKgMilli: 1301600, maintenanceCentsPerBlockHour: 382000, crewCentsPerBlockHour: 235500,
      purchasePriceCents: '16000000000', minRunwayLengthMeters: 2600, takeoffRunwayMtowSlMeters: 2600, landingRunwayMlwSlMeters: 2000,
      bareEmptyWeightKg: 137525, operatingEmptyWeightKg: 142400, maxZeroFuelWeightKg: 195700, maxLandingWeightKg: 207000,
      maxTakeoffWeightKg: 283000, maxFuelCapacityKg: 113000, cabinLengthCm: 3168, cabinWidthCm: 561, aisleCount: 2,
      standardEconomyAbreast: 9, maxEconomyAbreast: 10,
      defaultCabinLayout: { slimline_economy: 0, standard_economy: 325, premium_economy: 0, regional_business: 0, lie_flat_business: 0, first_suite: 0 },
      breguetRangeKm: 37318, taxiFuelKg: 679, climbFuelFractionPpm: 22000, landingFuelFractionPpm: 6000, reserveFuelFractionPpm: 42000,
      watFlatRatedAltitudeMeters: 1850, watClimbWeightLossPpmPerMeter: 68, serviceCeilingMeters: 13136, highPlateauCertified: true,
    },
    {
      id: 'AC_L410NG', modelCode: 'L410NG', icaoTypeCode: 'L410', manufacturer: 'Let', family: 'Let L-410', name: 'Let L-410UVP-E20',
      category: 'light', introYear: 1990, inProduction: true, engineCount: 2, propulsionType: 'turboprop',
      economySeats: 19, maxExitSeats: 19, rangeMeters: 880000, maxFuelRangeMeters: 3877359, cruiseKmh: 395, turnaroundMinutes: 20,
      fuelBurnKgPerKmMilli: 358, fixedFuelKgMilli: 34520, maintenanceCentsPerBlockHour: 51000, crewCentsPerBlockHour: 34000,
      purchasePriceCents: '680000000', minRunwayLengthMeters: 565, takeoffRunwayMtowSlMeters: 565, landingRunwayMlwSlMeters: 525,
      bareEmptyWeightKg: 3795, operatingEmptyWeightKg: 4080, maxZeroFuelWeightKg: 5950, maxLandingWeightKg: 6400,
      maxTakeoffWeightKg: 6600, maxFuelCapacityKg: 1300, cabinLengthCm: 553, cabinWidthCm: 192, aisleCount: 1,
      standardEconomyAbreast: 3, maxEconomyAbreast: 3,
      defaultCabinLayout: { slimline_economy: 0, standard_economy: 19, premium_economy: 0, regional_business: 0, lie_flat_business: 0, first_suite: 0 },
      breguetRangeKm: 17716, taxiFuelKg: 20, climbFuelFractionPpm: 15000, landingFuelFractionPpm: 4500, reserveFuelFractionPpm: 35000,
      watFlatRatedAltitudeMeters: 1100, watClimbWeightLossPpmPerMeter: 95, serviceCeilingMeters: 6100, highPlateauCertified: false,
    },
  ],
});

function mustAircraft(id: string): AircraftTypeFixture {
  const found = REAL_BUNDLE.aircraftTypes.find((a) => a.id === id);
  if (!found) {
    throw new Error(`Missing real aircraft "${id}" in catalog-real-iata-5000-v1.json`);
  }
  return found;
}

function mustAirport(iataCode: string): AirportFixture {
  const found = REAL_BUNDLE.airports.find((a) => a.iataCode === iataCode);
  if (!found) {
    throw new Error(`Missing airport "${iataCode}" in catalog-real-iata-5000-v1.json`);
  }
  return found;
}

function makeMiniRealCatalog(
  airports: readonly AirportFixture[],
  aircraftTypes: readonly AircraftTypeFixture[],
): CatalogBundle {
  return {
    catalogId: REAL_BUNDLE.catalogId,
    version: REAL_BUNDLE.version,
    provenance: REAL_BUNDLE.provenance,
    licenseId: REAL_BUNDLE.licenseId,
    airports: [...airports],
    aircraftTypes: [...aircraftTypes],
  };
}

function makeBatch(
  worldId: ReturnType<typeof asWorldId>,
  airlineId: ReturnType<typeof asAirlineId>,
  batchId: string,
  commands: readonly CommandEnvelope['command'][],
  expectedVersion = 0,
): CommandBatch {
  return {
    id: asBatchId(batchId),
    commands: commands.map((command, idx) => ({
      id: asCommandId(`${batchId}-c${String(idx)}`),
      worldId,
      airlineId,
      expectedVersion,
      command,
    })),
  };
}

describe('Real commercial aircraft cabin, Breguet fuel, elevation/runway, and boarding-cap physics', () => {
  it('validates seat reconfiguration, abreast alignment, cabinLengthCm, maxExitSeats, MZFW, and OEW delta', () => {
    const a320neo = mustAircraft('AC_A320NEO');
    expect(hasRealAircraftPhysics(a320neo)).toBe(true);
    if (!hasRealAircraftPhysics(a320neo)) return;

    // A320neo: cabinWidthCm=370, aisleCount=1 -> minAisle=46, usable=324
    expect(computeMaxSeatsAbreastForClass(a320neo, 'standard_economy')).toBe(6);
    expect(computeMaxSeatsAbreastForClass(a320neo, 'slimline_economy')).toBe(6);
    expect(computeMaxSeatsAbreastForClass(a320neo, 'lie_flat_business')).toBe(4); // floor(324/78) = 4

    // Default cabin stats
    const defaultCfg = getDefaultAircraftCabinConfig(a320neo);
    const defaultStats = computeConfiguredCabinStats(a320neo, defaultCfg.sections);
    expect(defaultStats.valid).toBe(true);
    expect(defaultStats.totalSeats).toBe(a320neo.economySeats);
    expect(defaultStats.configuredOewKg).toBe(a320neo.operatingEmptyWeightKg);

    // Lighter slimline cabin reduces OEW and ZFW
    const slimlineCfg: AircraftCabinConfig = {
      sections: [{ seatClassId: 'slimline_economy', seats: 150, abreast: 6 }],
    };
    const slimStats = computeConfiguredCabinStats(a320neo, slimlineCfg.sections);
    expect(slimStats.valid).toBe(true);
    expect(slimStats.configuredOewKg).toBe(
      a320neo.bareEmptyWeightKg + 150 * SEAT_CLASS_SPECS.slimline_economy.seatMassKg,
    );
    expect(slimStats.configuredOewKg).toBeLessThan(a320neo.operatingEmptyWeightKg);

    // Invalid abreast (> 4 lie-flat business in narrowbody)
    const badAbreast = computeConfiguredCabinStats(a320neo, [
      { seatClassId: 'lie_flat_business', seats: 10, abreast: 5 },
    ]);
    expect(badAbreast.valid).toBe(false);
    expect(badAbreast.validAbreast).toBe(false);

    // Invalid exit limit (> maxExitSeats)
    const badExit = computeConfiguredCabinStats(a320neo, [
      { seatClassId: 'slimline_economy', seats: a320neo.maxExitSeats + 1, abreast: 6 },
    ]);
    expect(badExit.valid).toBe(false);
    expect(badExit.validExitLimit).toBe(false);

    // Invalid floor length (> cabinLengthCm) via excessive 2-abreast first_suite rows
    const badLength = computeConfiguredCabinStats(a320neo, [
      { seatClassId: 'first_suite', seats: 40, abreast: 2 },
    ]);
    expect(badLength.valid).toBe(false);
    expect(badLength.validFloorLength).toBe(false);

    // Invalid MZFW: verify heavy seat + pax load breaching MZFW on a weight-tight aircraft (AC_L410NG)
    const l410 = mustAircraft('AC_L410NG');
    expect(hasRealAircraftPhysics(l410)).toBe(true);
    if (!hasRealAircraftPhysics(l410)) return;
    const l410FullStd = computeConfiguredCabinStats(l410, [
      { seatClassId: 'standard_economy', seats: 19, abreast: 3 },
    ]);
    expect(l410FullStd.validMzfw).toBe(false);
    const l410Slim = computeConfiguredCabinStats(l410, [
      { seatClassId: 'slimline_economy', seats: 19, abreast: 3 },
    ]);
    expect(l410Slim.valid).toBe(true);

    // Proportional cabin-mix scalar passenger mass ceiling (strictly monotonic & exact at 0 / full)
    const mixedSections = [
      { seatClassId: 'lie_flat_business' as const, seats: 20, abreast: 4 },
      { seatClassId: 'standard_economy' as const, seats: 100, abreast: 6 },
    ];
    const mixedFull = computeConfiguredCabinStats(a320neo, mixedSections, 120);
    const mixedHalf = computeConfiguredCabinStats(a320neo, mixedSections, 60);
    const mixedEmpty = computeConfiguredCabinStats(a320neo, mixedSections, 0);
    expect(mixedEmpty.boardedPaxMassKg).toBe(0);
    expect(mixedFull.boardedPaxMassKg).toBe(20 * 118 + 100 * 100); // 12,360 kg
    expect(mixedHalf.boardedPaxMassKg).toBe(Math.floor((60 * 12_360 + 120 - 1) / 120)); // 6,180 kg
    expect(mixedEmpty.zeroFuelWeightKg).toBeLessThan(mixedHalf.zeroFuelWeightKg);
    expect(mixedHalf.zeroFuelWeightKg).toBeLessThan(mixedFull.zeroFuelWeightKg);
  });

  it('computes exact cabin refit cost (install + removal + abreast re-track) and reconciles ledger on ReconfigureAircraftCabin', () => {
    const a320neo = mustAircraft('AC_A320NEO');
    const jfk = mustAirport('JFK');
    const lhr = mustAirport('LHR');
    expect(hasRealAircraftPhysics(a320neo)).toBe(true);
    if (!hasRealAircraftPhysics(a320neo)) return;

    const prevCfg = getDefaultAircraftCabinConfig(a320neo); // 174 standard_economy @ 6-abreast
    const nextCfg: AircraftCabinConfig = {
      sections: [
        { seatClassId: 'standard_economy', seats: 120, abreast: 5 }, // -54 removed, 120 retained with abreast 6->5
        { seatClassId: 'lie_flat_business', seats: 12, abreast: 4 }, // +12 installed
      ],
    };
    const expectedCost =
      54n * 100_000n + // removal labor
      120n * 50_000n + // re-track labor on retained 120 seats
      12n * 6_500_000n; // install 12 lie-flat business seats
    expect(computeCabinRefitCostCents(prevCfg, nextCfg, a320neo)).toBe(expectedCost);

    const bundle = makeMiniRealCatalog([jfk, lhr], [a320neo]);
    const catalog = createCatalogIndex(bundle);
    const worldId = asWorldId('w-refit-test');
    const airlineId = asAirlineId('AIRLINE_PLAYER');
    const init = createInitialWorldState({
      worldId,
      ownerId: 'p1',
      name: 'Refit Test',
      seed: 'refit-seed',
      catalogId: bundle.catalogId,
      catalogVersion: bundle.version,
      airlines: [
        {
          id: airlineId,
          name: 'Test Air',
          isHuman: true,
          homeAirportId: jfk.id,
          startingCashCents: 10_000_000_000n,
        },
      ],
    }).state;

    // Atomic BuyAircraft + ReconfigureAircraftCabin via batchRef
    const batch = makeBatch(worldId, airlineId, 'b-buy-refit', [
      { kind: 'BuyAircraft', ref: 'tail1', typeId: a320neo.id, baseId: jfk.id },
      { kind: 'ReconfigureAircraftCabin', aircraft: { batchRef: 'tail1' }, cabinConfig: nextCfg },
    ]);
    const res = applyCommandBatch({
      state: init,
      batch,
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const ac = res.state.fleet[asAircraftId('AC_0001')];
    expect(ac?.cabinConfig?.sections).toEqual([
      { seatClassId: 'standard_economy', seats: 120, abreast: 5 },
      { seatClassId: 'lie_flat_business', seats: 12, abreast: 4 },
    ]);
    const airline = res.state.airlines[airlineId];
    expect(airline?.ledger.cash).toBe(
      10_000_000_000n - BigInt(a320neo.purchasePriceCents) - expectedCost,
    );
    expect(airline?.ledger.operating_expenses).toBe(expectedCost);
    expect(airline && verifyAccountingEquation(airline.ledger)).toBe(true);
    expect(validateWorldStateInvariants({ state: res.state, catalog }).ok).toBe(true);

    // Reject no-op identical cabin reconfiguration
    const noopRes = applyCommandBatch({
      state: res.state,
      batch: makeBatch(worldId, airlineId, 'b-noop-refit', [
        {
          kind: 'ReconfigureAircraftCabin',
          aircraft: { aircraftId: asAircraftId('AC_0001') },
          cabinConfig: nextCfg,
        },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(noopRes.ok).toBe(false);
    if (!noopRes.ok) {
      expect(noopRes.error.code).toBe('INVALID_INPUT');
      expect(noopRes.error.details?.reason).toBe('CABIN_CONFIG_UNCHANGED');
    }

    // Reject insufficient cash for expensive refit
    const existingAirline = res.state.airlines[airlineId];
    if (!existingAirline) {
      throw new Error('Expected airline to exist');
    }
    const brokeState = {
      ...res.state,
      airlines: {
        ...res.state.airlines,
        [airlineId]: {
          ...existingAirline,
          ledger: {
            ...existingAirline.ledger,
            cash: 100n,
          },
        },
      },
    };
    const brokeRes = applyCommandBatch({
      state: brokeState,
      batch: makeBatch(worldId, airlineId, 'b-broke-refit', [
        {
          kind: 'ReconfigureAircraftCabin',
          aircraft: { aircraftId: asAircraftId('AC_0001') },
          cabinConfig: { sections: [{ seatClassId: 'first_suite', seats: 20, abreast: 2 }] },
        },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(brokeRes.ok).toBe(false);
    if (!brokeRes.ok) {
      expect(brokeRes.error.code).toBe('INSUFFICIENT_CASH');
    }
  });

  it('increases maxAllowedDistanceMeters when switching to lighter/fewer seats or lowering maxBoardedPassengers', () => {
    const a320neo = mustAircraft('AC_A320NEO');
    const jfk = mustAirport('JFK');
    const lhr = mustAirport('LHR');
    expect(hasRealAircraftPhysics(a320neo)).toBe(true);
    if (!hasRealAircraftPhysics(a320neo)) return;

    const fullStdStats = computeConfiguredCabinStats(a320neo, [
      { seatClassId: 'standard_economy', seats: 174, abreast: 6 },
    ]);
    const cappedStats = computeConfiguredCabinStats(
      a320neo,
      [{ seatClassId: 'standard_economy', seats: 174, abreast: 6 }],
      110,
    );
    const lightSlimStats = computeConfiguredCabinStats(a320neo, [
      { seatClassId: 'slimline_economy', seats: 120, abreast: 6 },
    ]);

    const envFull = computeAllowedFlightEnvelope(a320neo, fullStdStats.zeroFuelWeightKg, jfk, lhr);
    const envCapped = computeAllowedFlightEnvelope(a320neo, cappedStats.zeroFuelWeightKg, jfk, lhr);
    const envLight = computeAllowedFlightEnvelope(a320neo, lightSlimStats.zeroFuelWeightKg, jfk, lhr);

    expect(envFull.allowed).toBe(true);
    expect(envCapped.allowed).toBe(true);
    expect(envLight.allowed).toBe(true);
    expect(envCapped.maxAllowedDistanceMeters).toBeGreaterThan(envFull.maxAllowedDistanceMeters);
    expect(envLight.maxAllowedDistanceMeters).toBeGreaterThan(envFull.maxAllowedDistanceMeters);
  });

  it('unlocks short-runway (1,500m) airports via maxBoardedPassengers and enforces High-Plateau (>= 2,438m) certification on schedules and 0-plane Flight Lines', () => {
    // 1. Short runway (~1,500 m, sea level): A319neo has takeoffRunwayMtowSlMeters = 1800 m.
    const a319neo = mustAircraft('AC_A319NEO');
    const lcy = mustAirport('LCY'); // ~1,508 m runway, sea level
    const fra = mustAirport('FRA'); // 4,000 m runway, ~636 km from LCY
    const lhr = mustAirport('LHR');
    const jfk = mustAirport('JFK');
    expect(hasRealAircraftPhysics(a319neo)).toBe(true);
    if (!hasRealAircraftPhysics(a319neo)) return;

    // Synthesize a 1,500m sea-level airport and a 3,570m high-plateau airport (matching LXA).
    const shortRunwayApt: AirportFixture = {
      ...lcy,
      id: asAirportId('APT_LCY'),
      longestRunwayMeters: 1_500,
      elevationMeters: 6,
      plateauCategory: 'standard',
    };
    const lxaApt: AirportFixture = {
      ...mustAirport('LXA'),
      elevationMeters: 3_570,
      longestRunwayMeters: 4_000,
      plateauCategory: 'high_plateau',
    };

    // Use B737_800 which has highPlateauCertified === false!
    const b738 = mustAircraft('AC_B737_800');
    expect(b738.highPlateauCertified).toBe(false);
    expect(hasRealAircraftPhysics(b738)).toBe(true);
    if (!hasRealAircraftPhysics(b738)) return;

    // A) Short runway (1,500m) with B737-800 (takeoffRunwayMtowSlMeters = 2,150m, landingRunwayMlwSlMeters = 1,630m):
    // Full load (174 pax, ZFW=58,813kg) cannot land on 1,500m runway (MLW runway limit exceeded),
    // but capping boarded passengers to 100 unlocks LCY<->FRA!
    const bundle = makeMiniRealCatalog([fra, shortRunwayApt, lxaApt, jfk, lhr], [b738, a319neo]);
    const catalog = createCatalogIndex(bundle);
    const worldId = asWorldId('w-rwy-plateau');
    const airlineId = asAirlineId('AIRLINE_PLAYER');

    const init = createInitialWorldState({
      worldId,
      ownerId: 'p1',
      name: 'Runway & Plateau Test',
      seed: 'rwy-plateau-seed',
      catalogId: bundle.catalogId,
      catalogVersion: bundle.version,
      airlines: [
        {
          id: airlineId,
          name: 'Alpine ShortAir',
          isHuman: true,
          homeAirportId: fra.id,
          startingCashCents: 20_000_000_000n,
        },
      ],
    }).state;

    // Try scheduling uncapped B737-800 FRA -> LCY (1,500m) -> FRA: must FAIL runway/MLW check!
    const uncappedShortRes = applyCommandBatch({
      state: init,
      batch: makeBatch(worldId, airlineId, 'b-short-uncapped', [
        { kind: 'BuyAircraft', ref: 'ac1', typeId: b738.id, baseId: fra.id },
        { kind: 'UpsertService', serviceId: asServiceId('SVC_FRA_LCY'), originId: fra.id, destinationId: shortRunwayApt.id, fareCents: 20_000 },
        { kind: 'UpsertService', serviceId: asServiceId('SVC_LCY_FRA'), originId: shortRunwayApt.id, destinationId: fra.id, fareCents: 20_000 },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'ac1' },
          revision: {
            revisionId: asRevisionId('REV_SHORT_1'),
            effectiveFromMinute: 0,
            rotations: [
              {
                rotationId: asRotationId('ROT_SHORT_1'),
                aircraft: { batchRef: 'ac1' },
                departureMinuteOfWeek: 480,
                legs: [
                  { legId: 'L1', serviceId: asServiceId('SVC_FRA_LCY'), dwellAfterArrivalMinutes: 45 },
                  { legId: 'L2', serviceId: asServiceId('SVC_LCY_FRA'), dwellAfterArrivalMinutes: 45 },
                ],
              },
            ],
          },
        },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(uncappedShortRes.ok).toBe(false);
    if (!uncappedShortRes.ok) {
      expect(uncappedShortRes.error.code).toBe('INVALID_INPUT');
      expect(uncappedShortRes.error.details?.reason).toBe('RUNWAY_TOO_SHORT');
    }

    // Now cap maxBoardedPassengers = 90 on both legs: unlocks the 1,500m runway!
    const cappedShortRes = applyCommandBatch({
      state: init,
      batch: makeBatch(worldId, airlineId, 'b-short-capped', [
        { kind: 'BuyAircraft', ref: 'ac1', typeId: b738.id, baseId: fra.id },
        { kind: 'UpsertService', serviceId: asServiceId('SVC_FRA_LCY'), originId: fra.id, destinationId: shortRunwayApt.id, fareCents: 20_000, maxBoardedPassengers: 90 },
        { kind: 'UpsertService', serviceId: asServiceId('SVC_LCY_FRA'), originId: shortRunwayApt.id, destinationId: fra.id, fareCents: 20_000, maxBoardedPassengers: 90 },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'ac1' },
          revision: {
            revisionId: asRevisionId('REV_SHORT_CAP'),
            effectiveFromMinute: 0,
            rotations: [
              {
                rotationId: asRotationId('ROT_SHORT_CAP'),
                aircraft: { batchRef: 'ac1' },
                departureMinuteOfWeek: 480,
                legs: [
                  { legId: 'L1', serviceId: asServiceId('SVC_FRA_LCY'), dwellAfterArrivalMinutes: 45 },
                  { legId: 'L2', serviceId: asServiceId('SVC_LCY_FRA'), dwellAfterArrivalMinutes: 45 },
                ],
              },
            ],
          },
        },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(cappedShortRes.ok).toBe(true);
    if (!cappedShortRes.ok) return;

    // Verify materialized occurrences honor the 90-passenger cap!
    const occs = Object.values(cappedShortRes.state.occurrences);
    expect(occs.length).toBeGreaterThan(0);
    for (const occ of occs) {
      expect(occ.capacity).toBe(90);
    }

    // Attempting to clear the boarding cap via UpsertService while scheduled MUST be rejected!
    const clearCapRes = applyCommandBatch({
      state: cappedShortRes.state,
      batch: makeBatch(worldId, airlineId, 'b-clear-cap-fail', [
        {
          kind: 'UpsertService',
          serviceId: asServiceId('SVC_FRA_LCY'),
          originId: fra.id,
          destinationId: shortRunwayApt.id,
          fareCents: 20_000,
          maxBoardedPassengers: null,
        },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(clearCapRes.ok).toBe(false);

    // B) High-plateau airport (LXA, 3,570m elevation, 4,000m runway):
    // 1) Uncertified B737-800 (highPlateauCertified = false) MUST be blocked with HIGH_PLATEAU_UNCERTIFIED
    //    even at minimum load or on a 0-plane Flight Line template!
    const fullB738Zfw = computeConfiguredCabinStats(b738, getDefaultAircraftCabinConfig(b738).sections, 174).zeroFuelWeightKg;
    const capB738Zfw = computeConfiguredCabinStats(b738, getDefaultAircraftCabinConfig(b738).sections, 70).zeroFuelWeightKg;
    const lxaB738FullEnv = computeAllowedFlightEnvelope(b738, fullB738Zfw, lxaApt, fra);
    const lxaB738CapEnv = computeAllowedFlightEnvelope(b738, capB738Zfw, lxaApt, fra);
    expect(lxaB738FullEnv.allowed).toBe(false);
    if (!lxaB738FullEnv.allowed) {
      expect(lxaB738FullEnv.reason).toBe('high_plateau_uncertified');
    }
    expect(lxaB738CapEnv.allowed).toBe(false);

    // 2) Certified A319neo (highPlateauCertified = true) IS allowed at LXA, and WAT climb limits full load
    //    so capping boarded passengers unlocks longer range!
    expect(a319neo.highPlateauCertified).toBe(true);
    const fullA319Zfw = computeConfiguredCabinStats(a319neo, getDefaultAircraftCabinConfig(a319neo).sections, a319neo.economySeats).zeroFuelWeightKg;
    const capA319Zfw = computeConfiguredCabinStats(a319neo, getDefaultAircraftCabinConfig(a319neo).sections, 60).zeroFuelWeightKg;
    const lxaFullEnv = computeAllowedFlightEnvelope(a319neo, fullA319Zfw, lxaApt, fra);
    const lxaCapEnv = computeAllowedFlightEnvelope(a319neo, capA319Zfw, lxaApt, fra);
    expect(lxaCapEnv.allowed).toBe(true);
    expect(lxaCapEnv.maxAllowedDistanceMeters).toBeGreaterThan(lxaFullEnv.maxAllowedDistanceMeters);

    const midDist = asDistanceMeters(
      Math.floor((lxaFullEnv.maxAllowedDistanceMeters + lxaCapEnv.maxAllowedDistanceMeters) / 2),
    );
    const plateauCatalog = createCatalogIndex(bundle, {
      [`${lxaApt.id}:${fra.id}`]: midDist,
      [`${fra.id}:${lxaApt.id}`]: midDist,
    });

    // Uncertified B737-800 is rejected on 0-plane UpsertFlightLine touching High-Plateau LXA!
    const uncertifiedFlRes = applyCommandBatch({
      state: init,
      batch: makeBatch(worldId, airlineId, 'b-lxa-fl-uncertified', [
        { kind: 'UpsertService', serviceId: asServiceId('SVC_FRA_LXA'), originId: fra.id, destinationId: lxaApt.id, fareCents: 35_000 },
        { kind: 'UpsertService', serviceId: asServiceId('SVC_LXA_FRA'), originId: lxaApt.id, destinationId: fra.id, fareCents: 35_000 },
        {
          kind: 'UpsertFlightLine',
          flightLine: {
            id: asFlightLineId('FL_HP_BLOCK'),
            flightNumberPrefix: 'HP100',
            legFlightNumbers: ['HP101', 'HP102'],
            baseId: fra.id,
            stopAirportIds: [fra.id, lxaApt.id],
            aircraftTypeId: b738.id,
            timeReference: 'base_local',
            departureMinute: 480,
            legDwellMinutes: [b738.turnaroundMinutes, b738.turnaroundMinutes],
            activeWeekdays: [0, 2, 4],
            legServiceIds: [asServiceId('SVC_FRA_LXA'), asServiceId('SVC_LXA_FRA')],
            throughDraftFares: [],
          },
        },
      ]),
      catalog: plateauCatalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(uncertifiedFlRes.ok).toBe(false);
    if (!uncertifiedFlRes.ok) {
      expect(uncertifiedFlRes.error.code).toBe('INVALID_INPUT');
      expect(uncertifiedFlRes.error.details?.reason).toBe('HIGH_PLATEAU_UNCERTIFIED');
    }

    // Uncertified B737-800 is also rejected when scheduling capped flights to LXA!
    const lxaB738Capped = applyCommandBatch({
      state: init,
      batch: makeBatch(worldId, airlineId, 'b-lxa-b738-blocked', [
        { kind: 'BuyAircraft', ref: 'ac2', typeId: b738.id, baseId: fra.id },
        { kind: 'UpsertService', serviceId: asServiceId('SVC_FRA_LXA'), originId: fra.id, destinationId: lxaApt.id, fareCents: 35_000, maxBoardedPassengers: 60 },
        { kind: 'UpsertService', serviceId: asServiceId('SVC_LXA_FRA'), originId: lxaApt.id, destinationId: fra.id, fareCents: 35_000, maxBoardedPassengers: 60 },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'ac2' },
          revision: {
            revisionId: asRevisionId('REV_LXA_B738'),
            effectiveFromMinute: 0,
            rotations: [
              {
                rotationId: asRotationId('ROT_LXA_B738'),
                aircraft: { batchRef: 'ac2' },
                departureMinuteOfWeek: 480,
                legs: [
                  { legId: 'L1', serviceId: asServiceId('SVC_FRA_LXA'), dwellAfterArrivalMinutes: 45 },
                  { legId: 'L2', serviceId: asServiceId('SVC_LXA_FRA'), dwellAfterArrivalMinutes: 45 },
                ],
              },
            ],
          },
        },
      ]),
      catalog: plateauCatalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(lxaB738Capped.ok).toBe(false);
    if (!lxaB738Capped.ok) {
      expect(lxaB738Capped.error.code).toBe('INVALID_INPUT');
      expect(lxaB738Capped.error.details?.reason).toBe('HIGH_PLATEAU_UNCERTIFIED');
    }

    // Certified A319neo uncapped fails WAT/range, but capped at 60 passengers succeeds out of LXA!
    const lxaUncapped = applyCommandBatch({
      state: init,
      batch: makeBatch(worldId, airlineId, 'b-lxa-uncapped', [
        { kind: 'BuyAircraft', ref: 'ac2', typeId: a319neo.id, baseId: fra.id },
        { kind: 'UpsertService', serviceId: asServiceId('SVC_FRA_LXA'), originId: fra.id, destinationId: lxaApt.id, fareCents: 35_000 },
        { kind: 'UpsertService', serviceId: asServiceId('SVC_LXA_FRA'), originId: lxaApt.id, destinationId: fra.id, fareCents: 35_000 },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'ac2' },
          revision: {
            revisionId: asRevisionId('REV_LXA_1'),
            effectiveFromMinute: 0,
            rotations: [
              {
                rotationId: asRotationId('ROT_LXA_1'),
                aircraft: { batchRef: 'ac2' },
                departureMinuteOfWeek: 480,
                legs: [
                  { legId: 'L1', serviceId: asServiceId('SVC_FRA_LXA'), dwellAfterArrivalMinutes: 45 },
                  { legId: 'L2', serviceId: asServiceId('SVC_LXA_FRA'), dwellAfterArrivalMinutes: 45 },
                ],
              },
            ],
          },
        },
      ]),
      catalog: plateauCatalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(lxaUncapped.ok).toBe(false);
    if (!lxaUncapped.ok) {
      expect(['RANGE_EXCEEDED', 'INVALID_INPUT']).toContain(lxaUncapped.error.code);
    }

    const lxaCapped = applyCommandBatch({
      state: init,
      batch: makeBatch(worldId, airlineId, 'b-lxa-capped', [
        { kind: 'BuyAircraft', ref: 'ac2', typeId: a319neo.id, baseId: fra.id },
        { kind: 'UpsertService', serviceId: asServiceId('SVC_FRA_LXA'), originId: fra.id, destinationId: lxaApt.id, fareCents: 35_000, maxBoardedPassengers: 60 },
        { kind: 'UpsertService', serviceId: asServiceId('SVC_LXA_FRA'), originId: lxaApt.id, destinationId: fra.id, fareCents: 35_000, maxBoardedPassengers: 60 },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'ac2' },
          revision: {
            revisionId: asRevisionId('REV_LXA_CAP'),
            effectiveFromMinute: 0,
            rotations: [
              {
                rotationId: asRotationId('ROT_LXA_CAP'),
                aircraft: { batchRef: 'ac2' },
                departureMinuteOfWeek: 480,
                legs: [
                  { legId: 'L1', serviceId: asServiceId('SVC_FRA_LXA'), dwellAfterArrivalMinutes: 45 },
                  { legId: 'L2', serviceId: asServiceId('SVC_LXA_FRA'), dwellAfterArrivalMinutes: 45 },
                ],
              },
            ],
          },
        },
      ]),
      catalog: plateauCatalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(lxaCapped.ok).toBe(true);
  });

  it('burns strictly less Breguet trip fuel at lighter actual boarded passenger loads during flight execution', () => {
    const a350 = mustAircraft('AC_A350_900');
    const jfk = mustAirport('JFK');
    const lhr = mustAirport('LHR');
    expect(hasRealAircraftPhysics(a350)).toBe(true);
    if (!hasRealAircraftPhysics(a350)) return;

    const dist = asDistanceMeters(5_540_000);
    const emptyCost = computeLegOperatingCost({
      aircraftType: a350,
      origin: jfk,
      destination: lhr,
      distanceMeters: dist,
      blockMinutes: 400,
      boardedPassengers: 0,
    });
    const halfCost = computeLegOperatingCost({
      aircraftType: a350,
      origin: jfk,
      destination: lhr,
      distanceMeters: dist,
      blockMinutes: 400,
      boardedPassengers: 160,
    });
    const fullCost = computeLegOperatingCost({
      aircraftType: a350,
      origin: jfk,
      destination: lhr,
      distanceMeters: dist,
      blockMinutes: 400,
      boardedPassengers: 325,
    });

    expect(emptyCost.totalFuelMicroKg).toBeLessThan(halfCost.totalFuelMicroKg);
    expect(halfCost.totalFuelMicroKg).toBeLessThan(fullCost.totalFuelMicroKg);
    expect(emptyCost.fuelCostCents).toBeLessThan(fullCost.fuelCostCents);

    // Exact match against computeBlockFuelBurnKg
    const fullZfw = computeConfiguredCabinStats(a350, getDefaultAircraftCabinConfig(a350).sections, 325).zeroFuelWeightKg;
    const expectedBurn = computeBlockFuelBurnKg(a350, fullZfw, dist);
    expect(fullCost.totalFuelMicroKg).toBe(BigInt(expectedBurn.tripFuelBurnKg) * 1_000_000n);

    // End-to-end week execution with capped service verifies manifests never exceed cap and accounting balances
    const bundle = makeMiniRealCatalog([jfk, lhr], [a350]);
    const catalog = createCatalogIndex(bundle);
    const worldId = asWorldId('w-exec-cap');
    const airlineId = asAirlineId('AIRLINE_PLAYER');
    const init = createInitialWorldState({
      worldId,
      ownerId: 'p1',
      name: 'Exec Cap Test',
      seed: 'exec-cap-seed',
      catalogId: bundle.catalogId,
      catalogVersion: bundle.version,
      airlines: [
        {
          id: airlineId,
          name: 'Breguet Air',
          isHuman: true,
          homeAirportId: jfk.id,
          startingCashCents: 30_000_000_000n,
        },
      ],
    }).state;

    const setupBatch = makeBatch(worldId, airlineId, 'b-exec-setup', [
      { kind: 'BuyAircraft', ref: 'ac1', typeId: a350.id, baseId: jfk.id },
      { kind: 'UpsertService', serviceId: asServiceId('SVC_JFK_LHR'), originId: jfk.id, destinationId: lhr.id, fareCents: 65_000, maxBoardedPassengers: 180 },
      { kind: 'UpsertService', serviceId: asServiceId('SVC_LHR_JFK'), originId: lhr.id, destinationId: jfk.id, fareCents: 65_000, maxBoardedPassengers: 180 },
      {
        kind: 'SetAircraftSchedule',
        aircraft: { batchRef: 'ac1' },
        revision: {
          revisionId: asRevisionId('REV_W0'),
          effectiveFromMinute: 0,
          rotations: [
            {
              rotationId: asRotationId('ROT_MON'),
              aircraft: { batchRef: 'ac1' },
              departureMinuteOfWeek: 480,
              legs: [
                { legId: 'L1', serviceId: asServiceId('SVC_JFK_LHR'), dwellAfterArrivalMinutes: 90 },
                { legId: 'L2', serviceId: asServiceId('SVC_LHR_JFK'), dwellAfterArrivalMinutes: 90 },
              ],
            },
          ],
        },
      },
    ]);

    const w1 = advanceWeek({
      state: init,
      catalog,
      commandBatches: [setupBatch],
    });
    expect(w1.batchOutcomes[0]?.ok).toBe(true);
    const settledOccs = Object.values(w1.state.occurrences).filter(
      (o) => o.serviceId === 'SVC_JFK_LHR' || o.serviceId === 'SVC_LHR_JFK',
    );
    expect(settledOccs.length).toBeGreaterThan(0);
    for (const occ of settledOccs) {
      expect(occ.capacity).toBe(180);
      expect(occ.reservedSeats).toBeLessThanOrEqual(180);
    }
    expect(validateWorldStateInvariants({ state: w1.state, catalog }).ok).toBe(true);
  });

  it('P1-1.6f: rejects BuyAircraft and RebaseAircraft at High-Plateau bases for uncertified real-physics models while allowing certified models', () => {
    const fra = mustAirport('FRA');
    const lxa = mustAirport('LXA');
    const a319neo = mustAircraft('AC_A319NEO');
    const uncertifiedAc: AircraftTypeFixture = {
      ...a319neo,
      id: asAircraftTypeId('AC_UNCERT_HP_TEST'),
      modelCode: 'A319-STD',
      name: 'Uncertified Narrowbody Test',
      highPlateauCertified: false,
    };
    const bundle = makeMiniRealCatalog([fra, lxa], [a319neo, uncertifiedAc]);
    const catalog = createCatalogIndex(bundle);
    const worldId = asWorldId('w-hp-base-guard');
    const airlineId = asAirlineId('AIRLINE_PLAYER');
    const created = createInitialWorldState({
      worldId,
      ownerId: 'p1',
      name: 'High Plateau Base Guard',
      seed: 'hp-base-guard',
      catalogId: bundle.catalogId,
      catalogVersion: bundle.version,
      airlines: [
        {
          id: airlineId,
          name: 'Tibet Wing',
          isHuman: true,
          homeAirportId: fra.id,
          startingCashCents: 50_000_000_000n,
        },
      ],
    }).state;
    const playerAirline = created.airlines[airlineId];
    expect(playerAirline).toBeDefined();
    if (!playerAirline) return;
    const init = {
      ...created,
      airlines: {
        ...created.airlines,
        [airlineId]: {
          ...playerAirline,
          operatingBaseIds: [fra.id, lxa.id],
        },
      },
    };

    const buyUncertAtLxa = applyCommandBatch({
      state: init,
      batch: makeBatch(worldId, airlineId, 'b-buy-uncert-lxa', [
        { kind: 'BuyAircraft', ref: 'ac-bad', typeId: uncertifiedAc.id, baseId: lxa.id },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(buyUncertAtLxa.ok).toBe(false);
    if (!buyUncertAtLxa.ok) {
      expect(buyUncertAtLxa.error.details?.reason).toBe('HIGH_PLATEAU_UNCERTIFIED');
    }

    const buyCertAtLxa = applyCommandBatch({
      state: init,
      batch: makeBatch(worldId, airlineId, 'b-buy-cert-lxa', [
        { kind: 'BuyAircraft', ref: 'ac-good', typeId: a319neo.id, baseId: lxa.id },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(buyCertAtLxa.ok).toBe(true);

    const buyAtFra = applyCommandBatch({
      state: init,
      batch: makeBatch(worldId, airlineId, 'b-buy-uncert-fra', [
        { kind: 'BuyAircraft', ref: 'ac-fra', typeId: uncertifiedAc.id, baseId: fra.id },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(buyAtFra.ok).toBe(true);
    if (!buyAtFra.ok) return;
    const fraAcId = Object.keys(buyAtFra.state.fleet)[0];
    expect(fraAcId).toBeDefined();
    if (!fraAcId) return;
    const rebaseToLxa = applyCommandBatch({
      state: buyAtFra.state,
      batch: makeBatch(worldId, airlineId, 'b-rebase-uncert-lxa', [
        { kind: 'RebaseAircraft', aircraftId: asAircraftId(fraAcId), newBaseId: lxa.id },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(10_080),
    });
    expect(rebaseToLxa.ok).toBe(false);
    if (!rebaseToLxa.ok) {
      expect(rebaseToLxa.error.details?.reason).toBe('HIGH_PLATEAU_UNCERTIFIED');
    }
  });
});
