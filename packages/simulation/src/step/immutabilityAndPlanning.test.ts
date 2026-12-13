import { describe, expect, it } from 'vitest';
import {
  CatalogBundleSchema,
  asAircraftTypeId,
  asAirlineId,
  asAirportId,
  asBatchId,
  asCommandId,
  asRevisionId,
  asRotationId,
  asServiceId,
  asSimMinute,
  asWorldId,
  getDefaultAircraftCabinConfig,
  hasRealAircraftPhysics,
  shouldEmitCabinReconfiguration,
  type AircraftCabinConfig,
  type CatalogBundle,
  type CommandBatch,
  type CommandEnvelope,
} from '@airline-tycoon/shared';
import {
  advanceWeek,
  applyCommandBatch,
  computeWorldStateHash,
  createCatalogIndex,
  createInitialWorldState,
  enqueueCommandBatch,
  forecastCommandBatch,
  type WorldState,
} from '../index.js';

const WORLD_ID = asWorldId('world-adr-0012-immutability');
const PLAYER_ID = asAirlineId('AIRLINE_PLAYER');
const RIVAL_ID = asAirlineId('AIRLINE_RIVAL');

const TEST_BUNDLE: CatalogBundle = CatalogBundleSchema.parse({
  catalogId: 'cat-adr-0012-test',
  version: '1.0.0-adr-0012',
  provenance: 'synthetic-adr-0012',
  licenseId: 'PROJECT-SYNTHETIC',
  airports: [
    {
      id: 'APT_JFK',
      iataCode: 'JFK',
      icaoCode: 'KJFK',
      name: 'John F. Kennedy International Airport',
      city: 'New York',
      country: 'US',
      region: 'NA',
      latitudeMicrodeg: 40_639_447,
      longitudeMicrodeg: -73_779_317,
      elevationMeters: 4,
      plateauCategory: 'standard',
      populationCatchment: 12_311_747,
      incomeIndexBps: 12_575,
      tourismIndexBps: 9_494,
      runwayCount: 4,
      longestRunwayMeters: 4_423,
      runwayEfficiencyBps: 9_000,
      capacityProvenance: 'estimated',
      capacitySourceVersion: 'v1',
      movementsPerHour: 144,
      movementsPer15Minutes: 48,
      departureFeeCents: 250_000,
      arrivalFeeCents: 250_000,
      utcOffsetMinutes: -300,
    },
    {
      id: 'APT_LHR',
      iataCode: 'LHR',
      icaoCode: 'EGLL',
      name: 'London Heathrow Airport',
      city: 'London',
      country: 'GB',
      region: 'EU',
      latitudeMicrodeg: 51_470_748,
      longitudeMicrodeg: -459_909,
      elevationMeters: 25,
      plateauCategory: 'standard',
      populationCatchment: 8_104_558,
      incomeIndexBps: 11_929,
      tourismIndexBps: 9_400,
      runwayCount: 2,
      longestRunwayMeters: 3_901,
      runwayEfficiencyBps: 9_000,
      capacityProvenance: 'estimated',
      capacitySourceVersion: 'v1',
      movementsPerHour: 72,
      movementsPer15Minutes: 24,
      departureFeeCents: 200_000,
      arrivalFeeCents: 200_000,
      utcOffsetMinutes: 0,
    },
    {
      id: 'APT_FRA',
      iataCode: 'FRA',
      icaoCode: 'EDDF',
      name: 'Frankfurt Main Airport',
      city: 'Frankfurt am Main',
      country: 'DE',
      region: 'EU',
      latitudeMicrodeg: 50_026_706,
      longitudeMicrodeg: 8_558_350,
      elevationMeters: 111,
      plateauCategory: 'standard',
      populationCatchment: 4_758_371,
      incomeIndexBps: 12_230,
      tourismIndexBps: 9_438,
      runwayCount: 4,
      longestRunwayMeters: 4_000,
      runwayEfficiencyBps: 9_000,
      capacityProvenance: 'estimated',
      capacitySourceVersion: 'v1',
      movementsPerHour: 144,
      movementsPer15Minutes: 48,
      departureFeeCents: 250_000,
      arrivalFeeCents: 250_000,
      utcOffsetMinutes: 60,
    },
  ],
  aircraftTypes: [
    {
      id: 'AC_A320NEO',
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
      rangeMeters: 6_500_000,
      maxFuelRangeMeters: 10_817_350,
      cruiseKmh: 833,
      turnaroundMinutes: 38,
      fuelBurnKgPerKmMilli: 2_110,
      fixedFuelKgMilli: 363_800,
      maintenanceCentsPerBlockHour: 172_000,
      crewCentsPerBlockHour: 138_000,
      purchasePriceCents: '5500000000',
      minRunwayLengthMeters: 1_988,
      takeoffRunwayMtowSlMeters: 1_988,
      landingRunwayMlwSlMeters: 1_450,
      bareEmptyWeightKg: 41_690,
      operatingEmptyWeightKg: 44_300,
      maxZeroFuelWeightKg: 64_300,
      maxLandingWeightKg: 67_400,
      maxTakeoffWeightKg: 79_000,
      maxFuelCapacityKg: 21_385,
      cabinLengthCm: 2_376,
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
      watFlatRatedAltitudeMeters: 1_850,
      watClimbWeightLossPpmPerMeter: 68,
      serviceCeilingMeters: 12_130,
      highPlateauCertified: true,
    },
    {
      id: 'AC_LEGACY_NB',
      modelCode: 'SYN-NB150',
      manufacturer: 'AeroSynth',
      name: 'Legacy Synthetic Narrowbody',
      economySeats: 150,
      rangeMeters: 6_500_000,
      cruiseKmh: 780,
      turnaroundMinutes: 40,
      fuelBurnKgPerKmMilli: 2_400,
      fixedFuelKgMilli: 320_000,
      maintenanceCentsPerBlockHour: 160_000,
      crewCentsPerBlockHour: 130_000,
      purchasePriceCents: '3500000000',
      minRunwayLengthMeters: 2_000,
    },
  ],
});

const CATALOG = createCatalogIndex(TEST_BUNDLE);

function deepFreeze<T>(value: T, visited = new WeakSet<object>()): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (visited.has(value)) {
    return value;
  }
  visited.add(value);
  for (const key of Reflect.ownKeys(value)) {
    const child = (value as Record<PropertyKey, unknown>)[key];
    if (child !== null && typeof child === 'object') {
      deepFreeze(child, visited);
    }
  }
  return Object.freeze(value);
}

function makeBatch(
  id: string,
  airlineId: ReturnType<typeof asAirlineId>,
  commands: CommandEnvelope['command'][],
  expectedVersion = 0,
): CommandBatch {
  return {
    id: asBatchId(id),
    commands: commands.map((command, idx) => ({
      id: asCommandId(`${id}-c${String(idx)}`),
      worldId: WORLD_ID,
      airlineId,
      expectedVersion,
      command,
    })),
  };
}

describe('ADR 0012: Deep-freeze input immutability, batchRef resolution, replaceBatchId forecast & priority-30 traffic extraction', () => {
  it('never mutates recursively Object.freeze-d WorldState across applyCommandBatch and forecastCommandBatch (including replaceBatchId)', () => {
    const initial = createInitialWorldState({
      worldId: WORLD_ID,
      ownerId: 'player-1',
      name: 'Immutability World',
      seed: 'adr-0012-immutability-seed',
      catalogId: CATALOG.catalogId,
      catalogVersion: CATALOG.version,
      airlines: [
        {
          id: PLAYER_ID,
          name: 'Player Carrier',
          isHuman: true,
          homeAirportId: asAirportId('APT_JFK'),
          startingCashCents: 40_000_000_000n,
        },
        {
          id: RIVAL_ID,
          name: 'Rival Carrier',
          isHuman: false,
          homeAirportId: asAirportId('APT_LHR'),
          startingCashCents: 40_000_000_000n,
        },
      ],
    }).state;

    const mixedCabin: AircraftCabinConfig = {
      sections: [
        { seatClassId: 'regional_business', seats: 16 },
        { seatClassId: 'standard_economy', seats: 126 },
      ],
    };

    // Plan 1: EstablishBase(LHR) + BuyAircraft(ref=jetA at LHR) + ReconfigureAircraftCabin({ batchRef: jetA }) + UpsertService + SetAircraftSchedule({ batchRef: jetA })
    const plan1 = deepFreeze(
      makeBatch('plan-1', PLAYER_ID, [
        { kind: 'EstablishBase', airportId: asAirportId('APT_LHR') },
        {
          kind: 'BuyAircraft',
          ref: 'jetA',
          typeId: asAircraftTypeId('AC_A320NEO'),
          baseId: asAirportId('APT_LHR'),
        },
        {
          kind: 'ReconfigureAircraftCabin',
          aircraft: { batchRef: 'jetA' },
          cabinConfig: mixedCabin,
        },
        {
          kind: 'UpsertService',
          serviceId: asServiceId('SVC_LHR_FRA'),
          originId: asAirportId('APT_LHR'),
          destinationId: asAirportId('APT_FRA'),
          fareCents: 22_000,
        },
        {
          kind: 'UpsertService',
          serviceId: asServiceId('SVC_FRA_LHR'),
          originId: asAirportId('APT_FRA'),
          destinationId: asAirportId('APT_LHR'),
          fareCents: 22_000,
        },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'jetA' },
          revision: {
            revisionId: asRevisionId('REV_P1_1'),
            effectiveFromMinute: 0,
            rotations: [
              {
                rotationId: asRotationId('ROT_P1_MON'),
                aircraft: { batchRef: 'jetA' },
                departureMinuteOfWeek: 480,
                legs: [
                  { legId: 'L1', serviceId: asServiceId('SVC_LHR_FRA'), dwellAfterArrivalMinutes: 60 },
                  { legId: 'L2', serviceId: asServiceId('SVC_FRA_LHR'), dwellAfterArrivalMinutes: 60 },
                ],
              },
            ],
          },
        },
      ]),
    );

    // Plan 2 depends on Plan 1's EstablishBase(LHR) and services!
    const plan2 = deepFreeze(
      makeBatch('plan-2', PLAYER_ID, [
        {
          kind: 'BuyAircraft',
          ref: 'jetB',
          typeId: asAircraftTypeId('AC_A320NEO'),
          baseId: asAirportId('APT_LHR'),
        },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'jetB' },
          revision: {
            revisionId: asRevisionId('REV_P2_1'),
            effectiveFromMinute: 0,
            rotations: [
              {
                rotationId: asRotationId('ROT_P2_WED'),
                aircraft: { batchRef: 'jetB' },
                departureMinuteOfWeek: 3_360,
                legs: [
                  { legId: 'L1', serviceId: asServiceId('SVC_LHR_FRA'), dwellAfterArrivalMinutes: 60 },
                  { legId: 'L2', serviceId: asServiceId('SVC_FRA_LHR'), dwellAfterArrivalMinutes: 60 },
                ],
              },
            ],
          },
        },
      ]),
    );

    const frozenInitial = deepFreeze(structuredClone<WorldState>(initial));
    const initialHash = computeWorldStateHash(frozenInitial);

    const applied1 = applyCommandBatch({
      state: frozenInitial,
      batch: plan1,
      catalog: CATALOG,
      nextBoundaryMinute: asSimMinute(0),
      materializeOccurrences: true,
    });
    expect(applied1.ok).toBe(true);
    if (!applied1.ok) return;
    expect(applied1.resolvedAircraftRefs).toEqual({ jetA: 'AC_0001' });
    expect(applied1.state.fleet.AC_0001?.cabinConfig?.sections.map((s) => s.seats)).toEqual([
      126, 16,
    ]);

    // Freeze S_1 and apply Plan 2 on top of S_1
    const frozenS1 = deepFreeze(applied1.state);
    const applied2 = applyCommandBatch({
      state: frozenS1,
      batch: plan2,
      catalog: CATALOG,
      nextBoundaryMinute: asSimMinute(0),
      materializeOccurrences: true,
    });
    expect(applied2.ok).toBe(true);
    if (!applied2.ok) return;
    expect(applied2.resolvedAircraftRefs).toEqual({ jetB: 'AC_0002' });

    // Forecast append on frozenInitial + [plan1]
    const appendForecast = forecastCommandBatch({
      state: frozenInitial,
      catalog: CATALOG,
      airlineId: PLAYER_ID,
      batch: plan2,
      ownPendingBatches: [plan1],
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(appendForecast.valid).toBe(true);
    // Both AC_0001 (plan1) and AC_0002 (plan2) fly the touched services SVC_LHR_FRA / SVC_FRA_LHR (4 weekly legs)
    expect(appendForecast.occurrences.length).toBe(4);

    // Forecast in-place amendment (`replaceBatchId: 'plan-1'`) that drops EstablishBase(LHR) -> must detect downstream failure in plan-2!
    const brokenPlan1 = deepFreeze(
      makeBatch('plan-1', PLAYER_ID, [
        {
          kind: 'BuyAircraft',
          ref: 'jetA',
          typeId: asAircraftTypeId('AC_A320NEO'),
          baseId: asAirportId('APT_JFK'),
        },
      ]),
    );
    const brokenAmendForecast = forecastCommandBatch({
      state: frozenInitial,
      catalog: CATALOG,
      airlineId: PLAYER_ID,
      batch: brokenPlan1,
      ownPendingBatches: [plan1, plan2],
      replaceBatchId: asBatchId('plan-1'),
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(brokenAmendForecast.valid).toBe(false);
    expect(brokenAmendForecast.conflicts[0]?.details?.downstreamFailedBatchId).toBe('plan-2');

    // Original frozen input hash remains 100% identical
    expect(computeWorldStateHash(frozenInitial)).toBe(initialHash);
  });

  it('guards shouldEmitCabinReconfiguration and resolves batchRef accurately when AI rival buys ahead at priority 40', () => {
    const a320 = CATALOG.aircraftTypes.get(asAircraftTypeId('AC_A320NEO'));
    const legacy = CATALOG.aircraftTypes.get(asAircraftTypeId('AC_LEGACY_NB'));
    expect(a320 && legacy).toBeTruthy();
    if (!a320 || !legacy) return;

    expect(hasRealAircraftPhysics(a320)).toBe(true);
    expect(hasRealAircraftPhysics(legacy)).toBe(false);
    if (!hasRealAircraftPhysics(a320)) return;

    const defaultA320 = getDefaultAircraftCabinConfig(a320);
    expect(shouldEmitCabinReconfiguration(legacy, defaultA320)).toBe(false);
    expect(shouldEmitCabinReconfiguration(a320, undefined)).toBe(false);
    expect(shouldEmitCabinReconfiguration(a320, defaultA320)).toBe(false);
    expect(
      shouldEmitCabinReconfiguration(a320, {
        sections: [
          { seatClassId: 'regional_business', seats: 12 },
          { seatClassId: 'standard_economy', seats: 138 },
        ],
      }),
    ).toBe(true);

    // Simulate AI rival priority-40 BuyAircraft queued BEFORE player priority-40 BuyAircraft
    let state = createInitialWorldState({
      worldId: WORLD_ID,
      ownerId: 'player-1',
      name: 'AI Ordering World',
      seed: 'adr-0012-ai-order-seed',
      catalogId: CATALOG.catalogId,
      catalogVersion: CATALOG.version,
      airlines: [
        {
          id: PLAYER_ID,
          name: 'Player Carrier',
          isHuman: true,
          homeAirportId: asAirportId('APT_JFK'),
          startingCashCents: 30_000_000_000n,
        },
        {
          id: RIVAL_ID,
          name: 'Rival Carrier',
          isHuman: false,
          homeAirportId: asAirportId('APT_LHR'),
          startingCashCents: 30_000_000_000n,
        },
      ],
    }).state;

    const aiBatch = makeBatch('ai-w0-buy', RIVAL_ID, [
      {
        kind: 'BuyAircraft',
        ref: 'aiJet',
        typeId: asAircraftTypeId('AC_A320NEO'),
        baseId: asAirportId('APT_LHR'),
      },
    ]);
    state = enqueueCommandBatch({ state, batch: aiBatch, atMinute: asSimMinute(0) });

    const playerBatch = makeBatch('player-w0-buy', PLAYER_ID, [
      {
        kind: 'BuyAircraft',
        ref: 'playerJet',
        typeId: asAircraftTypeId('AC_A320NEO'),
        baseId: asAirportId('APT_JFK'),
      },
      {
        kind: 'UpsertService',
        serviceId: asServiceId('SVC_JFK_LHR'),
        originId: asAirportId('APT_JFK'),
        destinationId: asAirportId('APT_LHR'),
        fareCents: 48_000,
      },
      {
        kind: 'UpsertService',
        serviceId: asServiceId('SVC_LHR_JFK'),
        originId: asAirportId('APT_LHR'),
        destinationId: asAirportId('APT_JFK'),
        fareCents: 48_000,
      },
      {
        kind: 'SetAircraftSchedule',
        aircraft: { batchRef: 'playerJet' },
        revision: {
          revisionId: asRevisionId('REV_JFK_LHR_1'),
          effectiveFromMinute: 0,
          rotations: [
            {
              rotationId: asRotationId('ROT_JFK_LHR_TUE'),
              aircraft: { batchRef: 'playerJet' },
              departureMinuteOfWeek: 1_800,
              legs: [
                { legId: 'L1', serviceId: asServiceId('SVC_JFK_LHR'), dwellAfterArrivalMinutes: 90 },
                { legId: 'L2', serviceId: asServiceId('SVC_LHR_JFK'), dwellAfterArrivalMinutes: 90 },
              ],
            },
          ],
        },
      },
    ]);

    const resCaptured = advanceWeek({
      state,
      catalog: CATALOG,
      commandBatches: [playerBatch],
      pruneCompletedBookings: true,
      captureServiceTraffic: true,
      captureLastWeekReplay: true,
    });
    const resPlain = advanceWeek({
      state,
      catalog: CATALOG,
      commandBatches: [playerBatch],
      pruneCompletedBookings: true,
    });

    // Authoritative canonical WorldState hash is 100% bit-identical whether non-canonical extraction is enabled or not!
    expect(computeWorldStateHash(resCaptured.state)).toBe(computeWorldStateHash(resPlain.state));

    // AI rival received AC_0001; player's `playerJet` resolved deterministically to AC_0002!
    const aiOutcome = resCaptured.batchOutcomes.find((o) => o.batchId === 'ai-w0-buy');
    const playerOutcome = resCaptured.batchOutcomes.find((o) => o.batchId === 'player-w0-buy');
    expect(aiOutcome?.ok).toBe(true);
    expect(aiOutcome?.resolvedAircraftRefs).toEqual({ aiJet: 'AC_0001' });
    expect(playerOutcome?.ok).toBe(true);
    expect(playerOutcome?.resolvedAircraftRefs).toEqual({ playerJet: 'AC_0002' });

    // Verify priority-30 serviceTraffic & lastCompletedWeekReplay reconcile with AirlineWeekReport despite pruning!
    const playerReport = resCaptured.weekReport?.airlines[PLAYER_ID];
    const playerServiceTraffic = resCaptured.weeklyServiceTraffic?.[0]?.byAirline[PLAYER_ID] ?? [];
    expect(playerReport).toBeDefined();
    expect(playerServiceTraffic).toHaveLength(2);

    const sumDeps = playerServiceTraffic.reduce((acc, s) => acc + s.departures, 0);
    const sumOffered = playerServiceTraffic.reduce((acc, s) => acc + s.offeredSeats, 0n);
    const sumBoarded = playerServiceTraffic.reduce((acc, s) => acc + s.boardedPassengers, 0n);
    const sumRev = playerServiceTraffic.reduce((acc, s) => acc + s.legRevenueCents, 0n);
    const sumCost = playerServiceTraffic.reduce((acc, s) => acc + s.legOperatingCostCents, 0n);

    expect(sumDeps).toBe(playerReport?.flightsCompleted);
    expect(sumOffered).toBe(playerReport?.offeredSeats);
    expect(sumBoarded).toBe(playerReport?.boardedSeats);
    expect(sumRev).toBe(playerReport?.ticketRevenueCents);
    expect(sumCost).toBe(playerReport?.legOperatingCostCents);

    expect(resCaptured.lastCompletedWeekReplay).toBeDefined();
    expect(resCaptured.lastCompletedWeekReplay?.weekIndex).toBe(0);
    expect(resCaptured.lastCompletedWeekReplay?.flights).toHaveLength(2);
    expect(
      resCaptured.lastCompletedWeekReplay?.flights.every(
        (f) => f.aircraftTypeId === 'AC_A320NEO' && typeof f.boardedPassengers === 'number',
      ),
    ).toBe(true);
  });
});
