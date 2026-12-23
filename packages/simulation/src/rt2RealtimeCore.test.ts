import { describe, expect, it } from 'vitest';
import {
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
  asRevisionId,
  asRotationId,
  asServiceId,
  asSimMinute,
  asWorldId,
  type AircraftCabinConfig,
  type AirlineId,
  type CommandBatch,
  type RealPhysicsAircraftType,
} from '@airline-tycoon/shared';
import {
  BOOKING_WAVE_MINUTES,
  TICK_MINUTES,
  WAVES_PER_WEEK,
  advanceRealtimeTicks,
  aiEvalOffsetMinutes,
  applyRealtimeCommandBatch,
  computeLegBlockMinutes,
  computeRolling7dAirlineFinancials,
  computeRolling7dCorridorMetrics,
  computeRolling7dServiceTraffic,
  computeWorldStateHash,
  createCatalogIndex,
  createInitialWorldState,
  deserializeWorldStateFromJson,
  forecastCommandBatch,
  generateCohortsForBookingEpoch,
  getStaticCatalogOdDemandTable,
  projectWorldStateForActor,
  resolveTailOperationalState,
  serializeCanonicalWorldState,
  serializeWorldStateToJson,
  stripHiddenRivalPendingRevisions,
  validateWorldStateInvariants,
  voidUnflownAircraftOccurrencesFrom,
  type AiPlanningHook,
  type WorldState,
} from './index.js';

const WORLD_ID = asWorldId('world-rt2-realtime-core');
const CATALOG_ID = asCatalogId('cat-rt2-realtime-core');
const PLAYER = asAirlineId('AIRLINE_PLAYER');
const RIVAL_A = asAirlineId('AIRLINE_RIVAL_A');
const RIVAL_B = asAirlineId('AIRLINE_RIVAL_B');
const RIVAL_C = asAirlineId('AIRLINE_RIVAL_C');

const APT_BASE = asAirportId('APT_BASE');
const APT_MID = asAirportId('APT_MID');
const APT_FAR = asAirportId('APT_FAR');
const APT_EAST = asAirportId('APT_EAST');

const REAL_NB_TYPE: RealPhysicsAircraftType = {
  id: asAircraftTypeId('AC_RT_NB'),
  modelCode: 'RT-321',
  icaoTypeCode: 'A21N',
  manufacturer: 'Aero',
  family: 'Narrowbody',
  name: 'Realtime 321neo',
  category: 'narrowbody',
  introYear: 2020,
  inProduction: true,
  engineCount: 2,
  propulsionType: 'turbofan',
  economySeats: 190,
  maxExitSeats: 244,
  rangeMeters: asDistanceMeters(7_400_000),
  maxFuelRangeMeters: asDistanceMeters(8_200_000),
  cruiseKmh: 840,
  turnaroundMinutes: 45,
  fuelBurnKgPerKmMilli: 2500,
  fixedFuelKgMilli: 220_000,
  maintenanceCentsPerBlockHour: 130_000,
  crewCentsPerBlockHour: 110_000,
  purchasePriceCents: '4200000000',
  minRunwayLengthMeters: 1900,
  takeoffRunwayMtowSlMeters: 2000,
  landingRunwayMlwSlMeters: 1650,
  bareEmptyWeightKg: 46_000,
  operatingEmptyWeightKg: 50_100,
  maxZeroFuelWeightKg: 75_600,
  maxLandingWeightKg: 79_200,
  maxTakeoffWeightKg: 97_000,
  maxFuelCapacityKg: 26_700,
  cabinLengthCm: 3440,
  cabinWidthCm: 370,
  aisleCount: 1,
  standardEconomyAbreast: 6,
  maxEconomyAbreast: 6,
  defaultCabinLayout: {
    slimline_economy: 0,
    standard_economy: 150,
    premium_economy: 18,
    regional_business: 12,
    lie_flat_business: 0,
    first_suite: 4,
  },
  breguetRangeKm: 28_500,
  taxiFuelKg: 200,
  climbFuelFractionPpm: 18_000,
  landingFuelFractionPpm: 5_000,
  reserveFuelFractionPpm: 40_000,
  watFlatRatedAltitudeMeters: 1500,
  watClimbWeightLossPpmPerMeter: 50,
  serviceCeilingMeters: 12_100,
  highPlateauCertified: false,
};

const SHORT_HOP_TURBOPROP_ID = asAircraftTypeId('AC_RT_SHORT');

const BUNDLE = CatalogBundleSchema.parse({
  catalogId: CATALOG_ID,
  version: '1.0.0-rt2',
  provenance: 'synthetic-rt2',
  licenseId: 'PROJECT-SYNTHETIC',
  airports: [
    {
      id: APT_BASE,
      iataCode: 'BAS',
      icaoCode: 'KBAS',
      name: 'Base Hub',
      city: 'Base',
      country: 'US',
      region: 'NA',
      latitudeMicrodeg: 37_600_000,
      longitudeMicrodeg: -122_380_000,
      elevationMeters: 10,
      populationCatchment: 12_000_000,
      incomeIndexBps: 13_500,
      tourismIndexBps: 12_000,
      runwayCount: 3,
      longestRunwayMeters: 3800,
      runwayEfficiencyBps: 8500,
      capacityProvenance: 'published',
      capacitySourceVersion: 'v1',
      movementsPerHour: 100,
      movementsPer15Minutes: 32,
      departureFeeCents: 80_000,
      arrivalFeeCents: 80_000,
      utcOffsetMinutes: -480,
    },
    {
      id: APT_MID,
      iataCode: 'MID',
      icaoCode: 'KMID',
      name: 'Midway Hub',
      city: 'Midway',
      country: 'US',
      region: 'NA',
      latitudeMicrodeg: 39_850_000,
      longitudeMicrodeg: -104_670_000,
      elevationMeters: 120,
      populationCatchment: 9_000_000,
      incomeIndexBps: 12_500,
      tourismIndexBps: 11_500,
      runwayCount: 3,
      longestRunwayMeters: 3600,
      runwayEfficiencyBps: 8500,
      capacityProvenance: 'published',
      capacitySourceVersion: 'v1',
      movementsPerHour: 96,
      movementsPer15Minutes: 30,
      departureFeeCents: 75_000,
      arrivalFeeCents: 75_000,
      utcOffsetMinutes: -420,
    },
    {
      id: APT_FAR,
      iataCode: 'FAR',
      icaoCode: 'KFAR',
      name: 'Far Metro',
      city: 'Far',
      country: 'US',
      region: 'NA',
      latitudeMicrodeg: 41_970_000,
      longitudeMicrodeg: -87_900_000,
      elevationMeters: 180,
      populationCatchment: 11_000_000,
      incomeIndexBps: 13_000,
      tourismIndexBps: 11_800,
      runwayCount: 3,
      longestRunwayMeters: 3700,
      runwayEfficiencyBps: 8500,
      capacityProvenance: 'published',
      capacitySourceVersion: 'v1',
      movementsPerHour: 98,
      movementsPer15Minutes: 30,
      departureFeeCents: 78_000,
      arrivalFeeCents: 78_000,
      utcOffsetMinutes: -360,
    },
    {
      id: APT_EAST,
      iataCode: 'EST',
      icaoCode: 'KEST',
      name: 'East Coast International',
      city: 'East',
      country: 'GB',
      region: 'EU',
      latitudeMicrodeg: 51_470_000,
      longitudeMicrodeg: -450_000,
      elevationMeters: 25,
      populationCatchment: 14_000_000,
      incomeIndexBps: 14_000,
      tourismIndexBps: 13_500,
      runwayCount: 2,
      longestRunwayMeters: 3900,
      runwayEfficiencyBps: 8500,
      capacityProvenance: 'published',
      capacitySourceVersion: 'v1',
      movementsPerHour: 88,
      movementsPer15Minutes: 26,
      departureFeeCents: 110_000,
      arrivalFeeCents: 110_000,
      utcOffsetMinutes: 0,
    },
  ],
  aircraftTypes: [
    REAL_NB_TYPE,
    {
      id: SHORT_HOP_TURBOPROP_ID,
      modelCode: 'RT-SHORT',
      manufacturer: 'Regional',
      name: 'Short-Hop Regional',
      economySeats: 76,
      // 2,100 km range covers BAS<->MID (~1,550 km) & MID<->FAR (~1,420 km),
      // while direct BAS<->FAR (~2,960 km) exceeds range so multi-hop ferry stepping is exercised!
      rangeMeters: asDistanceMeters(2_100_000),
      cruiseKmh: 620,
      turnaroundMinutes: 30,
      fuelBurnKgPerKmMilli: 1400,
      fixedFuelKgMilli: 110_000,
      maintenanceCentsPerBlockHour: 70_000,
      crewCentsPerBlockHour: 65_000,
      purchasePriceCents: '1800000000',
      minRunwayLengthMeters: 1400,
    },
  ],
});

const CATALOG = createCatalogIndex(BUNDLE);

function makeRealtimeWorld(startingCashCents = 50_000_000_000n): WorldState {
  return createInitialWorldState({
    worldId: WORLD_ID,
    ownerId: 'local-player',
    name: 'RT-2 Test World',
    seed: 'rt2-deterministic-seed',
    catalogId: CATALOG.catalogId,
    catalogVersion: CATALOG.version,
    clockMode: 'realtime',
    airlines: [
      {
        id: PLAYER,
        name: 'Player Air',
        isHuman: true,
        homeAirportId: APT_BASE,
        startingCashCents,
      },
      {
        id: RIVAL_A,
        name: 'Rival Alpha',
        isHuman: false,
        homeAirportId: APT_MID,
        startingCashCents,
      },
      {
        id: RIVAL_B,
        name: 'Rival Bravo',
        isHuman: false,
        homeAirportId: APT_FAR,
        startingCashCents,
      },
      {
        id: RIVAL_C,
        name: 'Rival Charlie',
        isHuman: false,
        homeAirportId: APT_EAST,
        startingCashCents,
      },
    ],
  }).state;
}

function assertWorldStateInvariants(state: WorldState, catalog = CATALOG): void {
  expect(validateWorldStateInvariants({ state, catalog })).toEqual({ ok: true });
}

function mustBeDefined<T>(val: T | undefined | null, label = 'value'): T {
  if (val === undefined || val === null) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return val;
}

let cmdSeq = 0;
function makeBatch(
  state: WorldState,
  airlineId: AirlineId,
  commands: readonly CommandBatch['commands'][number]['command'][],
): CommandBatch {
  cmdSeq += 1;
  const batchTag = String(cmdSeq);
  return {
    id: asBatchId(`batch_rt2_${batchTag}`),
    commands: commands.map((command, i) => ({
      id: asCommandId(`cmd_rt2_${batchTag}_${String(i + 1)}`),
      worldId: state.worldId,
      airlineId,
      expectedVersion: state.currentVersion,
      command,
    })),
  };
}

describe('ADR 0015 RT-2 — Real-Time Simulation Domain Core', () => {
  it('conserves 100% of weekly OD demand across 28 consecutive 360m waves and bijects all steady-state cohorts', () => {
    const staticTable = getStaticCatalogOdDemandTable(CATALOG);
    const reachableAll = new Set<string>(staticTable.byPairKey.keys());

    // Steady-state week 1: [10_080, 20_160)
    const weeklyGen = generateCohortsForBookingEpoch({
      catalog: CATALOG,
      bookingEpochMinute: asSimMinute(MINUTES_PER_WEEK),
      cohortGenerationWatermarkMinute: asSimMinute(MINUTES_PER_WEEK),
      reachableOdPairKeys: reachableAll,
    });
    expect(weeklyGen.totalPotentialDemand).toBe(staticTable.totalCatalogWeeklyPotentialDemand);

    let waveTotalPotentialSum = 0n;
    let waveReachableSum = 0n;
    const waveCohortDemands = new Map<string, bigint>();
    let watermark = asSimMinute(MINUTES_PER_WEEK);

    for (let w = 0; w < WAVES_PER_WEEK; w += 1) {
      const waveMinute = asSimMinute(MINUTES_PER_WEEK + w * BOOKING_WAVE_MINUTES);
      const waveGen = generateCohortsForBookingEpoch({
        catalog: CATALOG,
        bookingEpochMinute: waveMinute,
        cohortGenerationWatermarkMinute: watermark,
        reachableOdPairKeys: reachableAll,
        epochDurationMinutes: BOOKING_WAVE_MINUTES,
      });
      watermark = waveGen.nextWatermarkMinute;
      waveTotalPotentialSum += waveGen.totalPotentialDemand;
      waveReachableSum += waveGen.reachablePotentialDemand;
      for (const coh of waveGen.cohorts) {
        expect(waveCohortDemands.has(coh.id)).toBe(false);
        waveCohortDemands.set(coh.id, coh.potentialTravelers);
      }
    }

    expect(Number(watermark)).toBe(2 * MINUTES_PER_WEEK);
    expect(waveTotalPotentialSum).toBe(staticTable.totalCatalogWeeklyPotentialDemand);
    expect(waveReachableSum).toBe(weeklyGen.reachablePotentialDemand);
    expect(waveCohortDemands.size).toBe(weeklyGen.cohorts.length);
  });

  it('steps 2,016 five-minute ticks (1 full week), settles 4-cabin arrivals, staggers AI evaluations, and closes 10,080m accounting', () => {
    let state = makeRealtimeWorld();
    const svcOut = asServiceId('SVC_BAS_MID');
    const svcIn = asServiceId('SVC_MID_BAS');
    const dist = CATALOG.getPairDistanceMeters(APT_BASE, APT_MID);
    const blockMin = Number(computeLegBlockMinutes(dist, REAL_NB_TYPE.cruiseKmh));

    // Daily round-trip on 4-cabin RealPhysics narrowbody
    const rotations = Array.from({ length: 7 }, (_, day) => ({
      rotationId: asRotationId(`ROT_D${String(day)}`),
      aircraft: { batchRef: 'ac1' } as const,
      departureMinuteOfWeek: day * 1440 + 480,
      legs: [
        {
          legId: 'L1',
          serviceId: svcOut,
          dwellAfterArrivalMinutes: 60,
        },
        {
          legId: 'L2',
          serviceId: svcIn,
          dwellAfterArrivalMinutes: 1440 - (2 * blockMin + 60),
        },
      ],
    }));

    const initRes = applyRealtimeCommandBatch({
      state,
      catalog: CATALOG,
      batch: makeBatch(state, PLAYER, [
        {
          kind: 'BuyAircraft',
          ref: 'ac1',
          typeId: REAL_NB_TYPE.id,
          baseId: APT_BASE,
        },
        {
          kind: 'UpsertService',
          serviceId: svcOut,
          originId: APT_BASE,
          destinationId: APT_MID,
          fareCents: 22_000,
          cabinFaresCents: {
            economy: 22_000,
            premiumEconomy: 36_000,
            business: 68_000,
            first: 115_000,
          },
        },
        {
          kind: 'UpsertService',
          serviceId: svcIn,
          originId: APT_MID,
          destinationId: APT_BASE,
          fareCents: 22_000,
          cabinFaresCents: {
            economy: 22_000,
            premiumEconomy: 36_000,
            business: 68_000,
            first: 115_000,
          },
        },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'ac1' },
          revision: {
            revisionId: asRevisionId('REV_INIT_DAILY'),
            effectiveFromMinute: 0,
            rotations,
          },
        },
      ]),
    });
    expect(initRes.ok).toBe(true);
    if (!initRes.ok) return;
    state = initRes.state;

    const cashAfterPurchase = mustBeDefined(state.airlines[PLAYER]).ledger.cash;
    const aiEvalTicks: { readonly simMinute: number; readonly targets: readonly string[] }[] = [];
    const aiHook: AiPlanningHook = ({ state: hookState, targetAirlineIds }) => {
      aiEvalTicks.push({
        simMinute: Number(hookState.clock.simMinute),
        targets: [...(targetAirlineIds ?? [])],
      });
      return { commandBatches: [] };
    };

    let totalBookingWaves = 0;
    // Step 2,016 individual 5-minute ticks (`2,016 * 5 = 10,080` minutes)
    for (let tick = 0; tick < 2_016; tick += 1) {
      const prevEvalLen = aiEvalTicks.length;
      const stepRes = advanceRealtimeTicks({
        state,
        catalog: CATALOG,
        tickCount: 1,
        aiPlanningHook: aiHook,
      });
      expect(stepRes.ticksAdvanced).toBe(1);
      // At most 1 rival AI evaluated on any single 5m tick!
      expect(aiEvalTicks.length - prevEvalLen).toBeLessThanOrEqual(1);

      for (const summary of stepRes.bookingSummaries) {
        totalBookingWaves += 1;
        const t = summary.totals;
        const fiveBucket =
          t.unreachable +
          t.initialOutside +
          t.recaptureAbandonment +
          t.capacityUnserved +
          t.booked;
        expect(fiveBucket).toBe(t.potentialDemand);
      }
      state = stepRes.state;
    }

    expect(Number(state.clock.simMinute)).toBe(MINUTES_PER_WEEK);
    // Waves 0..27 of Week 0 PLUS opening Wave 0 of Week 1 at 10,080 (priority 60 <= targetPhase 70)
    expect(totalBookingWaves).toBe(WAVES_PER_WEEK + 1);
    expect(aiEvalTicks).toEqual([
      { simMinute: aiEvalOffsetMinutes(0, 3), targets: [RIVAL_A] },
      { simMinute: aiEvalOffsetMinutes(1, 3), targets: [RIVAL_B] },
      { simMinute: aiEvalOffsetMinutes(2, 3), targets: [RIVAL_C] },
    ]);

    const playerLedger = mustBeDefined(state.airlines[PLAYER]).ledger;
    expect(playerLedger.ticket_revenue).toBeGreaterThan(0n);
    expect(playerLedger.operating_expenses).toBeGreaterThan(0n);
    // 10,080m accounting close posted weekly depreciation and overhead
    expect(playerLedger.depreciation_expense).toBeGreaterThan(0n);
    expect(playerLedger.cash).not.toBe(cashAfterPurchase);
    expect(state.rollingSettledLegs?.length).toBe(14); // 7 outbound + 7 inbound legs

    assertWorldStateInvariants(state, CATALOG);
  });

  it('executes immediate currentSimMinute commands for bases, purchases, Flight Lines, boarding caps, and idle-at-base tail actions', () => {
    let state = makeRealtimeWorld(80_000_000_000n);
    // Advance to mid-week minute 135 (`27` five-minute ticks)
    state = advanceRealtimeTicks({ state, catalog: CATALOG, tickCount: 27 }).state;
    expect(Number(state.clock.simMinute)).toBe(135);

    const svcOut = asServiceId('SVC_IMM_OUT');
    const svcIn = asServiceId('SVC_IMM_IN');
    const flId = asFlightLineId('FL_IMM_1');

    // Immediate EstablishBase + BuyAircraft + ReconfigureAircraftCabin + 0/wk UpsertFlightLine + SetAircraftSchedule
    const customCabin: AircraftCabinConfig = {
      sections: [
        { seatClassId: 'first_suite', seats: 4 },
        { seatClassId: 'regional_business', seats: 16 },
        { seatClassId: 'premium_economy', seats: 24 },
        { seatClassId: 'standard_economy', seats: 120 },
      ],
    };

    const batch1 = applyRealtimeCommandBatch({
      state,
      catalog: CATALOG,
      batch: makeBatch(state, PLAYER, [
        { kind: 'EstablishBase', airportId: APT_MID },
        { kind: 'BuyAircraft', ref: 'newTail', typeId: REAL_NB_TYPE.id, baseId: APT_MID },
        {
          kind: 'ReconfigureAircraftCabin',
          aircraft: { batchRef: 'newTail' },
          cabinConfig: customCabin,
        },
        {
          kind: 'UpsertService',
          serviceId: svcOut,
          originId: APT_MID,
          destinationId: APT_FAR,
          fareCents: 19_500,
        },
        {
          kind: 'UpsertService',
          serviceId: svcIn,
          originId: APT_FAR,
          destinationId: APT_MID,
          fareCents: 19_500,
        },
        {
          kind: 'UpsertFlightLine',
          flightLine: {
            id: flId,
            flightNumberPrefix: 'PA10',
            legFlightNumbers: ['PA101', 'PA102'],
            baseId: APT_MID,
            stopAirportIds: [APT_MID, APT_FAR],
            aircraftTypeId: REAL_NB_TYPE.id,
            timeReference: 'utc',
            departureMinute: 600,
            legDwellMinutes: [60, 120],
            activeWeekdays: [0, 2, 4],
            legServiceIds: [svcOut, svcIn],
          },
        },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'newTail' },
          revision: {
            revisionId: asRevisionId('REV_IMM_1'),
            effectiveFromMinute: 135,
            rotations: [
              {
                rotationId: asRotationId('ROT_MON'),
                aircraft: { batchRef: 'newTail' },
                departureMinuteOfWeek: 600,
                legs: [
                  { legId: 'L1', serviceId: svcOut, dwellAfterArrivalMinutes: 60 },
                  { legId: 'L2', serviceId: svcIn, dwellAfterArrivalMinutes: 120 },
                ],
              },
            ],
          },
        },
      ]),
    });
    expect(batch1.ok).toBe(true);
    if (!batch1.ok) return;
    state = batch1.state;

    const acId = mustBeDefined(batch1.resolvedAircraftRefs.newTail);
    expect(mustBeDefined(state.airlines[PLAYER]).operatingBaseIds).toContain(APT_MID);
    expect(resolveTailOperationalState(mustBeDefined(state.fleet[acId]), state.clock.simMinute)).toBe(
      'idle_at_base',
    );
    expect(mustBeDefined(state.airlines[PLAYER]).flightLines?.[flId]).toBeDefined();
    const matOutOcc = Object.values(state.occurrences).find((o) => o.serviceId === svcOut);
    expect(matOutOcc?.capacity).toBe(164); // 4 + 16 + 24 + 120

    // Immediate boarding cap update clamps open materialized occurrences
    const capRes = applyRealtimeCommandBatch({
      state,
      catalog: CATALOG,
      batch: makeBatch(state, PLAYER, [
        {
          kind: 'UpsertService',
          serviceId: svcOut,
          originId: APT_MID,
          destinationId: APT_FAR,
          fareCents: 19_500,
          maxBoardedPassengers: 130,
        },
      ]),
    });
    expect(capRes.ok).toBe(true);
    if (!capRes.ok) return;
    state = capRes.state;
    expect(
      Object.values(state.occurrences).find((o) => o.serviceId === svcOut)?.capacity,
    ).toBe(130);

    // Bare RebaseAircraft while idle_at_base with active schedule rejects unless unassigned via Clear & Rebase
    const busyRebase = applyRealtimeCommandBatch({
      state,
      catalog: CATALOG,
      batch: makeBatch(state, PLAYER, [
        { kind: 'RebaseAircraft', aircraftId: acId, newBaseId: APT_BASE },
      ]),
    });
    expect(busyRebase.ok).toBe(false);
    if (!busyRebase.ok) {
      expect(busyRebase.error.code).toBe('AIRCRAFT_BUSY');
    }

    // While still idle_at_base at minute 135 (before departure at 600), Clear & Rebase + CloseBase + SellAircraft execute immediately!
    const rebaseRes = applyRealtimeCommandBatch({
      state,
      catalog: CATALOG,
      batch: makeBatch(state, PLAYER, [
        {
          kind: 'SetAircraftSchedule',
          aircraft: { aircraftId: acId },
          revision: {
            revisionId: asRevisionId('REV_IMM_CLEAR'),
            effectiveFromMinute: 135,
            rotations: [],
          },
        },
        { kind: 'RebaseAircraft', aircraftId: acId, newBaseId: APT_BASE },
        { kind: 'CloseBase', airportId: APT_MID },
      ]),
    });
    expect(rebaseRes.ok).toBe(true);
    if (!rebaseRes.ok) return;
    state = rebaseRes.state;
    expect(state.fleet[acId]?.maintenanceBaseId).toBe(APT_BASE);
    expect(state.airlines[PLAYER]?.operatingBaseIds).not.toContain(APT_MID);
    expect(Object.values(state.occurrences).filter((o) => o.aircraftId === acId)).toHaveLength(0);

    const sellRes = applyRealtimeCommandBatch({
      state,
      catalog: CATALOG,
      batch: makeBatch(state, PLAYER, [{ kind: 'SellAircraft', aircraftId: acId }]),
    });
    expect(sellRes.ok).toBe(true);
    if (!sellRes.ok) return;
    state = sellRes.state;
    expect(state.fleet[acId]?.lifecycle).toBe('sold');
    assertWorldStateInvariants(state, CATALOG);
  });

  it('executes next_touchdown, base_touchdown (latest-wins + cancel), and ferry_after_touchdown (including multi-hop range-safe ferry)', () => {
    let state = makeRealtimeWorld(80_000_000_000n);
    const svc1 = asServiceId('SVC_BM');
    const svc2 = asServiceId('SVC_MB');
    const svc3 = asServiceId('SVC_MF');
    const svc4 = asServiceId('SVC_FM');
    const flShort = asFlightLineId('FL_SHORT_CHAIN');

    const distBM = CATALOG.getPairDistanceMeters(APT_BASE, APT_MID);
    const blockNbBM = Number(computeLegBlockMinutes(distBM, REAL_NB_TYPE.cruiseKmh));

    // Tail 1: RealPhysics NB flying BAS -> MID (departs 60, lands 60 + blockNbBM, returns at 60 + blockNbBM + 90)
    // Tail 2: Short-hop turboprop on 3-stop chain BAS -> MID -> FAR -> MID -> BAS (where FAR -> BAS exceeds direct range!)
    const setupRes = applyRealtimeCommandBatch({
      state,
      catalog: CATALOG,
      batch: makeBatch(state, PLAYER, [
        { kind: 'EstablishBase', airportId: APT_EAST },
        { kind: 'BuyAircraft', ref: 'nbTail', typeId: REAL_NB_TYPE.id, baseId: APT_BASE },
        { kind: 'BuyAircraft', ref: 'propTail', typeId: SHORT_HOP_TURBOPROP_ID, baseId: APT_BASE },
        {
          kind: 'UpsertService',
          serviceId: svc1,
          originId: APT_BASE,
          destinationId: APT_MID,
          fareCents: 20_000,
        },
        {
          kind: 'UpsertService',
          serviceId: svc2,
          originId: APT_MID,
          destinationId: APT_BASE,
          fareCents: 20_000,
        },
        {
          kind: 'UpsertService',
          serviceId: svc3,
          originId: APT_MID,
          destinationId: APT_FAR,
          fareCents: 18_000,
        },
        {
          kind: 'UpsertService',
          serviceId: svc4,
          originId: APT_FAR,
          destinationId: APT_MID,
          fareCents: 18_000,
        },
        {
          kind: 'UpsertFlightLine',
          flightLine: {
            id: flShort,
            flightNumberPrefix: 'SH20',
            legFlightNumbers: ['SH201', 'SH202', 'SH203', 'SH204'],
            baseId: APT_BASE,
            stopAirportIds: [APT_BASE, APT_MID, APT_FAR],
            aircraftTypeId: SHORT_HOP_TURBOPROP_ID,
            timeReference: 'utc',
            departureMinute: 50,
            legDwellMinutes: [40, 60, 40, 120],
            activeWeekdays: [0],
            legServiceIds: [svc1, svc3, svc4, svc2],
          },
        },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'nbTail' },
          revision: {
            revisionId: asRevisionId('REV_NB_1'),
            effectiveFromMinute: 0,
            rotations: [
              {
                rotationId: asRotationId('ROT_NB_MON'),
                aircraft: { batchRef: 'nbTail' },
                departureMinuteOfWeek: 60,
                legs: [
                  { legId: 'L1', serviceId: svc1, dwellAfterArrivalMinutes: 120 },
                  { legId: 'L2', serviceId: svc2, dwellAfterArrivalMinutes: 90 },
                ],
              },
            ],
          },
        },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'propTail' },
          revision: {
            revisionId: asRevisionId('REV_PROP_1'),
            effectiveFromMinute: 0,
            rotations: [
              {
                rotationId: asRotationId('ROT_PROP_MON'),
                aircraft: { batchRef: 'propTail' },
                departureMinuteOfWeek: 50,
                legs: [
                  { legId: 'P1', serviceId: svc1, dwellAfterArrivalMinutes: 40 },
                  { legId: 'P2', serviceId: svc3, dwellAfterArrivalMinutes: 60 },
                  { legId: 'P3', serviceId: svc4, dwellAfterArrivalMinutes: 40 },
                  { legId: 'P4', serviceId: svc2, dwellAfterArrivalMinutes: 120 },
                ],
              },
            ],
          },
        },
      ]),
    });
    expect(setupRes.ok).toBe(true);
    if (!setupRes.ok) return;
    state = setupRes.state;
    const nbId = mustBeDefined(setupRes.resolvedAircraftRefs.nbTail);
    const propId = mustBeDefined(setupRes.resolvedAircraftRefs.propTail);

    // Advance to minute 80 (`16` ticks): nbTail is `in_flight` outbound BAS -> MID!
    state = advanceRealtimeTicks({ state, catalog: CATALOG, tickCount: 16 }).state;
    expect(resolveTailOperationalState(mustBeDefined(state.fleet[nbId]), state.clock.simMinute)).toBe('in_flight');

    // 1. `next_touchdown`: shift inbound L2 dwell/timing on same corridor BAS <-> MID (tightening dwell from 120m to 55m >= 45m turnaround)
    const nextTdRes = applyRealtimeCommandBatch({
      state,
      catalog: CATALOG,
      batch: makeBatch(state, PLAYER, [
        {
          kind: 'SetAircraftSchedule',
          aircraft: { aircraftId: nbId },
          revision: {
            revisionId: asRevisionId('REV_NB_TIGHT'),
            effectiveFromMinute: Number(state.clock.simMinute),
            rotations: [
              {
                rotationId: asRotationId('ROT_NB_MON'),
                aircraft: { aircraftId: nbId },
                departureMinuteOfWeek: 60,
                legs: [
                  { legId: 'L1', serviceId: svc1, dwellAfterArrivalMinutes: 55 },
                  { legId: 'L2', serviceId: svc2, dwellAfterArrivalMinutes: 90 },
                ],
              },
            ],
          },
        },
      ]),
    });
    expect(nextTdRes.ok).toBe(true);
    if (!nextTdRes.ok) return;
    state = nextTdRes.state;
    expect(state.fleet[nbId]?.pendingTransition?.trigger).toBe('next_touchdown');

    // Step until nbTail lands at MID + completes 45m turnaround, then departs MID -> BAS at revised minute `60 + blockNbBM + 55`
    const expectedRevisedReturnDep = 60 + blockNbBM + 55;
    while (Number(state.clock.simMinute) < expectedRevisedReturnDep + 5) {
      state = advanceRealtimeTicks({ state, catalog: CATALOG, tickCount: 1 }).state;
      assertWorldStateInvariants(state, CATALOG);
    }
    expect(state.fleet[nbId]?.pendingTransition).toBeUndefined();
    const activeNbOccId = mustBeDefined(state.fleet[nbId]?.inFlightOccurrenceId);
    expect(activeNbOccId).toBeTruthy();
    expect(Number(mustBeDefined(state.occurrences[activeNbOccId]).departureMinute)).toBe(
      expectedRevisedReturnDep,
    );

    // 2. `base_touchdown` + Latest-Wins + CloseBase protection: while nbTail is airborne inbound MID -> BAS:
    //    First stage RebaseAircraft(APT_EAST), verify CloseBase(APT_EAST) is blocked, then replace with latest-wins ReconfigureAircraftCabin!
    const stageRebase = applyRealtimeCommandBatch({
      state,
      catalog: CATALOG,
      batch: makeBatch(state, PLAYER, [
        { kind: 'RebaseAircraft', aircraftId: nbId, newBaseId: APT_EAST },
      ]),
    });
    expect(stageRebase.ok).toBe(true);
    if (!stageRebase.ok) return;
    state = stageRebase.state;
    expect(state.fleet[nbId]?.pendingTransition?.trigger).toBe('base_touchdown');

    const blockedClose = applyRealtimeCommandBatch({
      state,
      catalog: CATALOG,
      batch: makeBatch(state, PLAYER, [{ kind: 'CloseBase', airportId: APT_EAST }]),
    });
    expect(blockedClose.ok).toBe(false);
    if (!blockedClose.ok) {
      expect(blockedClose.error.code).toBe('AIRCRAFT_BUSY');
    }

    // CancelPendingTailTransition works cleanly, then re-stage two base_touchdown actions to verify latest-wins replacement
    const cancelPt = applyRealtimeCommandBatch({
      state,
      catalog: CATALOG,
      batch: makeBatch(state, PLAYER, [
        { kind: 'CancelPendingTailTransition', aircraftId: nbId },
      ]),
    });
    expect(cancelPt.ok).toBe(true);
    if (!cancelPt.ok) return;
    state = cancelPt.state;
    expect(state.fleet[nbId]?.pendingTransition).toBeUndefined();

    const refitCabin: AircraftCabinConfig = {
      sections: [
        { seatClassId: 'regional_business', seats: 20 },
        { seatClassId: 'standard_economy', seats: 138 },
      ],
    };
    const stageFirst = applyRealtimeCommandBatch({
      state,
      catalog: CATALOG,
      batch: makeBatch(state, PLAYER, [
        { kind: 'RebaseAircraft', aircraftId: nbId, newBaseId: APT_EAST },
      ]),
    });
    expect(stageFirst.ok).toBe(true);
    if (!stageFirst.ok) return;
    state = stageFirst.state;

    // Latest-wins: ReconfigureAircraftCabin overwrites the earlier pending RebaseAircraft with a schedule-preserving `reconfigure_cabin` transition!
    const stageLatest = applyRealtimeCommandBatch({
      state,
      catalog: CATALOG,
      batch: makeBatch(state, PLAYER, [
        {
          kind: 'ReconfigureAircraftCabin',
          aircraft: { aircraftId: nbId },
          cabinConfig: refitCabin,
        },
      ]),
    });
    expect(stageLatest.ok).toBe(true);
    if (!stageLatest.ok) return;
    state = stageLatest.state;
    expect(state.fleet[nbId]?.pendingTransition?.trigger).toBe('base_touchdown');
    expect(state.fleet[nbId]?.pendingTransition?.action.kind).toBe('reconfigure_cabin');

    // Advance until propTail is airborne on leg P2 (MID -> FAR) AND nbTail has landed at BAS + finished 45m turnaround
    for (;;) {
      const propInFlightId = state.fleet[propId]?.inFlightOccurrenceId;
      if (propInFlightId && state.occurrences[propInFlightId]?.serviceId === svc3) {
        break;
      }
      state = advanceRealtimeTicks({ state, catalog: CATALOG, tickCount: 1 }).state;
      assertWorldStateInvariants(state, CATALOG);
    }

    // 3. `ferry_after_touchdown` via DeleteFlightLine while propTail is airborne MID -> FAR!
    //    Direct FAR -> BAS (~2,960 km) exceeds propTail's 2,100 km range, so it MUST step backward FAR -> MID -> BAS!
    const delFlRes = applyRealtimeCommandBatch({
      state,
      catalog: CATALOG,
      batch: makeBatch(state, PLAYER, [{ kind: 'DeleteFlightLine', flightLineId: flShort }]),
    });
    expect(delFlRes.ok).toBe(true);
    if (!delFlRes.ok) return;
    state = delFlRes.state;
    expect(state.fleet[propId]?.pendingTransition?.trigger).toBe('ferry_after_touchdown');

    // Mandatory deleted-line ferry cannot be cancelled!
    const illegalCancel = applyRealtimeCommandBatch({
      state,
      catalog: CATALOG,
      batch: makeBatch(state, PLAYER, [
        { kind: 'CancelPendingTailTransition', aircraftId: propId },
      ]),
    });
    expect(illegalCancel.ok).toBe(false);

    // Advance through FAR landing + 2-hop positioning ferry (FAR -> MID -> BAS) + base turnaround
    let sawFerryOccurrence = false;
    for (let t = 0; t < 180; t += 1) {
      state = advanceRealtimeTicks({ state, catalog: CATALOG, tickCount: 1 }).state;
      if (Object.values(state.occurrences).some((o) => o.aircraftId === propId && o.isFerry)) {
        sawFerryOccurrence = true;
      }
      assertWorldStateInvariants(state, CATALOG);
    }

    expect(sawFerryOccurrence).toBe(true);
    // Both tails settled cleanly: nbTail keeps its scheduled rotation after latest-wins schedule-preserving refit,
    // while propTail returned to BAS (`idle_at_base`) via 2-hop positioning ferry!
    expect(state.fleet[nbId]?.maintenanceBaseId).toBe(APT_BASE);
    expect(state.fleet[nbId]?.cabinConfig).toEqual({
      sections: [
        { seatClassId: 'standard_economy', seats: 138, abreast: 6 },
        { seatClassId: 'regional_business', seats: 20, abreast: 5 },
      ],
    });
    expect(state.schedules[nbId]?.activeRevision?.rotations.length).toBe(1);
    expect(state.fleet[nbId]?.pendingTransition).toBeUndefined();
    expect(resolveTailOperationalState(mustBeDefined(state.fleet[propId]), state.clock.simMinute)).toBe(
      'idle_at_base',
    );
    expect(state.fleet[propId]?.currentAirportId).toBe(APT_BASE);
    expect(state.fleet[propId]?.pendingTransition).toBeUndefined();
  });

  it('voidUnflownAircraftOccurrencesFrom releases connecting cabin seats and trims odd-cent prorated multi-leg bookings cleanly', () => {
    let state = makeRealtimeWorld(50_000_000_000n);
    const svcLeg1 = asServiceId('SVC_CONN_1');
    const svcLeg2 = asServiceId('SVC_CONN_2');

    const batchRes = applyRealtimeCommandBatch({
      state,
      catalog: CATALOG,
      batch: makeBatch(state, PLAYER, [
        { kind: 'EstablishBase', airportId: APT_MID },
        { kind: 'BuyAircraft', ref: 'acA', typeId: REAL_NB_TYPE.id, baseId: APT_BASE },
        { kind: 'BuyAircraft', ref: 'acB', typeId: REAL_NB_TYPE.id, baseId: APT_MID },
        {
          kind: 'UpsertService',
          serviceId: svcLeg1,
          originId: APT_BASE,
          destinationId: APT_MID,
          fareCents: 15_000,
        },
        {
          kind: 'UpsertService',
          serviceId: svcLeg2,
          originId: APT_MID,
          destinationId: APT_FAR,
          fareCents: 15_000,
        },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'acA' },
          revision: {
            revisionId: asRevisionId('REV_CONN_A'),
            effectiveFromMinute: 0,
            rotations: [
              {
                rotationId: asRotationId('ROT_A'),
                aircraft: { batchRef: 'acA' },
                departureMinuteOfWeek: 100,
                legs: [
                  { legId: 'A1', serviceId: svcLeg1, dwellAfterArrivalMinutes: 60 },
                  {
                    legId: 'A2',
                    serviceId: asServiceId('SVC_CONN_1_RET'),
                    dwellAfterArrivalMinutes: 60,
                  },
                ],
              },
            ],
          },
        },
      ]),
    });
    // Add missing return service and schedule both tails
    expect(batchRes.ok).toBe(false);

    const svcRetA = asServiceId('SVC_RET_A');
    const svcRetB = asServiceId('SVC_RET_B');
    const validRes = applyRealtimeCommandBatch({
      state,
      catalog: CATALOG,
      batch: makeBatch(state, PLAYER, [
        { kind: 'EstablishBase', airportId: APT_MID },
        { kind: 'BuyAircraft', ref: 'acA', typeId: REAL_NB_TYPE.id, baseId: APT_BASE },
        { kind: 'BuyAircraft', ref: 'acB', typeId: REAL_NB_TYPE.id, baseId: APT_MID },
        {
          kind: 'UpsertService',
          serviceId: svcLeg1,
          originId: APT_BASE,
          destinationId: APT_MID,
          fareCents: 15_000,
        },
        {
          kind: 'UpsertService',
          serviceId: svcRetA,
          originId: APT_MID,
          destinationId: APT_BASE,
          fareCents: 15_000,
        },
        {
          kind: 'UpsertService',
          serviceId: svcLeg2,
          originId: APT_MID,
          destinationId: APT_FAR,
          fareCents: 15_000,
        },
        {
          kind: 'UpsertService',
          serviceId: svcRetB,
          originId: APT_FAR,
          destinationId: APT_MID,
          fareCents: 15_000,
        },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'acA' },
          revision: {
            revisionId: asRevisionId('REV_A_OK'),
            effectiveFromMinute: 0,
            rotations: [
              {
                rotationId: asRotationId('ROT_A_OK'),
                aircraft: { batchRef: 'acA' },
                departureMinuteOfWeek: 100,
                legs: [
                  { legId: 'A1', serviceId: svcLeg1, dwellAfterArrivalMinutes: 60 },
                  { legId: 'A2', serviceId: svcRetA, dwellAfterArrivalMinutes: 60 },
                ],
              },
            ],
          },
        },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'acB' },
          revision: {
            revisionId: asRevisionId('REV_B_OK'),
            effectiveFromMinute: 0,
            rotations: [
              {
                rotationId: asRotationId('ROT_B_OK'),
                aircraft: { batchRef: 'acB' },
                departureMinuteOfWeek: 400,
                legs: [
                  { legId: 'B1', serviceId: svcLeg2, dwellAfterArrivalMinutes: 60 },
                  { legId: 'B2', serviceId: svcRetB, dwellAfterArrivalMinutes: 60 },
                ],
              },
            ],
          },
        },
      ]),
    });
    expect(validRes.ok).toBe(true);
    if (!validRes.ok) return;
    state = validRes.state;
    const acB = mustBeDefined(validRes.resolvedAircraftRefs.acB);

    // Trigger Wave 0 bookings at minute 0 -> 5
    state = advanceRealtimeTicks({ state, catalog: CATALOG, tickCount: 1 }).state;
    const occA1 = mustBeDefined(Object.values(state.occurrences).find((o) => o.serviceId === svcLeg1));
    const occB1 = mustBeDefined(Object.values(state.occurrences).find((o) => o.serviceId === svcLeg2));

    // Locate any 2-leg connecting bookings touching both occA1 and occB1 before A1 departs
    const connectingBefore = Object.values(state.bookings).filter(
      (b) =>
        b.itinerary.legOccurrenceIds.includes(occA1.id) &&
        b.itinerary.legOccurrenceIds.includes(occB1.id),
    );
    const connPax = connectingBefore.reduce((sum, b) => sum + b.passengerCount, 0);
    expect(connPax).toBeGreaterThan(0);

    // Case A: Void acB while BOTH legs are still unflown -> connecting manifests deleted and seats released on occA1!
    const preReservedA1 = mustBeDefined(state.occurrences[occA1.id]).reservedSeats;
    const voidUnflownRes = voidUnflownAircraftOccurrencesFrom({
      state,
      aircraftId: acB,
      fromMinute: 5,
    });
    expect(voidUnflownRes.state.occurrences[occA1.id]?.reservedSeats).toBe(
      preReservedA1 - connPax,
    );
    const unassignB = {
      ...voidUnflownRes.state,
      schedules: {
        ...voidUnflownRes.state.schedules,
        [acB]: { aircraftId: acB, activeRevision: null, pendingRevisions: [] },
      },
    };
    assertWorldStateInvariants(unassignB, CATALOG);

    // Case B: Advance original `state` until occA1 has landed (`< 400`), then void acB before occB1 departs at 400!
    while (Number(state.clock.simMinute) < Number(occA1.arrivalMinute) + 5) {
      state = advanceRealtimeTicks({ state, catalog: CATALOG, tickCount: 1 }).state;
    }
    const recallB = applyRealtimeCommandBatch({
      state,
      catalog: CATALOG,
      batch: makeBatch(state, PLAYER, [{ kind: 'RecallAircraftToBase', aircraftId: acB }]),
    });
    expect(recallB.ok).toBe(true);
    if (!recallB.ok) return;
    assertWorldStateInvariants(recallB.state, CATALOG);
  });

  it('slides rolling 7-day [simMinute - 10080, simMinute) metrics smoothly across Monday 00:05 and preserves serde + actor redaction', () => {
    let state = makeRealtimeWorld(60_000_000_000n);
    const pOut = asServiceId('SVC_P_OUT');
    const pIn = asServiceId('SVC_P_IN');
    const rOut = asServiceId('SVC_R_OUT');
    const rIn = asServiceId('SVC_R_IN');
    const dist = CATALOG.getPairDistanceMeters(APT_BASE, APT_MID);
    const blockMin = Number(computeLegBlockMinutes(dist, REAL_NB_TYPE.cruiseKmh));

    const mkDaily = (ref: string, outId: typeof pOut, inId: typeof pIn, depOffset: number) =>
      Array.from({ length: 7 }, (_, day) => ({
        rotationId: asRotationId(`ROT_${ref}_${String(day)}`),
        aircraft: { batchRef: ref } as const,
        departureMinuteOfWeek: day * 1440 + depOffset,
        legs: [
          { legId: 'L1', serviceId: outId, dwellAfterArrivalMinutes: 60 },
          {
            legId: 'L2',
            serviceId: inId,
            dwellAfterArrivalMinutes: 1440 - (2 * blockMin + 60),
          },
        ],
      }));

    const pBatch = applyRealtimeCommandBatch({
      state,
      catalog: CATALOG,
      batch: makeBatch(state, PLAYER, [
        { kind: 'BuyAircraft', ref: 'p1', typeId: REAL_NB_TYPE.id, baseId: APT_BASE },
        {
          kind: 'UpsertService',
          serviceId: pOut,
          originId: APT_BASE,
          destinationId: APT_MID,
          fareCents: 21_000,
        },
        {
          kind: 'UpsertService',
          serviceId: pIn,
          originId: APT_MID,
          destinationId: APT_BASE,
          fareCents: 21_000,
        },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'p1' },
          revision: {
            revisionId: asRevisionId('REV_P_7D'),
            effectiveFromMinute: 0,
            rotations: mkDaily('p1', pOut, pIn, 300),
          },
        },
      ]),
    });
    expect(pBatch.ok).toBe(true);
    if (!pBatch.ok) return;
    state = pBatch.state;
    const pAcId = mustBeDefined(pBatch.resolvedAircraftRefs.p1);

    const rBatch = applyRealtimeCommandBatch({
      state,
      catalog: CATALOG,
      batch: makeBatch(state, RIVAL_A, [
        { kind: 'BuyAircraft', ref: 'r1', typeId: REAL_NB_TYPE.id, baseId: APT_MID },
        {
          kind: 'UpsertService',
          serviceId: rOut,
          originId: APT_MID,
          destinationId: APT_BASE,
          fareCents: 20_500,
        },
        {
          kind: 'UpsertService',
          serviceId: rIn,
          originId: APT_BASE,
          destinationId: APT_MID,
          fareCents: 20_500,
        },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'r1' },
          revision: {
            revisionId: asRevisionId('REV_R_7D'),
            effectiveFromMinute: 0,
            rotations: mkDaily('r1', rOut, rIn, 330),
          },
        },
      ]),
    });
    expect(rBatch.ok).toBe(true);
    if (!rBatch.ok) return;
    state = rBatch.state;
    const rAcId = mustBeDefined(rBatch.resolvedAircraftRefs.r1);

    // Advance straight through Monday 00:05 of Week 2 (`simMinute = 10_085` = `2,017` ticks)
    state = advanceRealtimeTicks({ state, catalog: CATALOG, tickCount: 2_017 }).state;
    expect(Number(state.clock.simMinute)).toBe(10_085);

    // No Monday 00:05 zero-reset cliff: full 7 days of flights remain in the trailing 10,080m window!
    const rollingAtMon0005 = computeRolling7dServiceTraffic({
      state,
      actorAirlineId: PLAYER,
    });
    const ownSummaries = mustBeDefined(rollingAtMon0005.byAirline[PLAYER]);
    const rivalSummaries = mustBeDefined(rollingAtMon0005.byAirline[RIVAL_A]);
    expect(ownSummaries.find((s) => s.serviceId === pOut)?.departures).toBe(7);
    expect(ownSummaries.find((s) => s.serviceId === pOut)?.legRevenueCents).toBeGreaterThan(0n);
    // Rival traffic counts are public, while rival private financials are strictly redacted (`0n`)!
    expect(rivalSummaries.find((s) => s.serviceId === rOut)?.departures).toBe(7);
    expect(rivalSummaries.find((s) => s.serviceId === rOut)?.legRevenueCents).toBe(0n);
    expect(rivalSummaries.find((s) => s.serviceId === rOut)?.legOperatingCostCents).toBe(0n);

    const corridor = computeRolling7dCorridorMetrics({
      state,
      originId: APT_BASE,
      destinationId: APT_MID,
      bidirectional: true,
      actorAirlineId: PLAYER,
    });
    expect(corridor.find((c) => c.airlineId === PLAYER)?.departures).toBe(14);
    expect(corridor.find((c) => c.airlineId === RIVAL_A)?.legContributionCents).toBe(0n);

    // Advance into a mid-flight window (`departureMinute < simMinute < arrivalMinute`) for both player and rival
    while (
      !(
        state.fleet[pAcId]?.inFlightOccurrenceId &&
        state.fleet[rAcId]?.inFlightOccurrenceId
      )
    ) {
      state = advanceRealtimeTicks({ state, catalog: CATALOG, tickCount: 1 }).state;
    }

    // Arm `pendingTransition` on BOTH player and rival while mid-flight!
    const armPlayer = applyRealtimeCommandBatch({
      state,
      catalog: CATALOG,
      batch: makeBatch(state, PLAYER, [
        {
          kind: 'RecallAircraftToBase',
          aircraftId: pAcId,
        },
      ]),
    });
    expect(armPlayer.ok).toBe(true);
    if (!armPlayer.ok) return;
    state = armPlayer.state;

    const armRival = applyRealtimeCommandBatch({
      state,
      catalog: CATALOG,
      batch: makeBatch(state, RIVAL_A, [
        {
          kind: 'SellAircraft',
          aircraftId: rAcId,
        },
      ]),
    });
    expect(armRival.ok).toBe(true);
    if (!armRival.ok) return;
    state = armRival.state;

    // 1. Mid-flight serde round-trip invariance (`departureMinute < simMinute < arrivalMinute` + `pendingTransition` + `rollingSettledLegs`)
    const hashBefore = computeWorldStateHash(state);
    const jsonPayload = serializeWorldStateToJson(state);
    const restored = deserializeWorldStateFromJson(jsonPayload);
    expect(computeWorldStateHash(restored)).toBe(hashBefore);
    assertWorldStateInvariants(restored, CATALOG);

    // 2. Public projection & forecast stripping strictly hide rival `pendingTransition` and rival `rollingSettledLegs` financials
    const projectedForPlayer = projectWorldStateForActor({
      state,
      actorAirlineId: PLAYER,
      catalog: CATALOG,
    });
    expect(projectedForPlayer.fleet[pAcId]?.pendingTransition).toBeDefined();
    expect(projectedForPlayer.fleet[rAcId]?.pendingTransition).toBeUndefined();
    expect(
      projectedForPlayer.rollingSettledLegs
        ?.filter((r) => r.airlineId === RIVAL_A)
        .every((r) => r.legRevenueCents === 0n && r.legOperatingCostCents === 0n),
    ).toBe(true);

    const strippedForPlayer = stripHiddenRivalPendingRevisions(state, PLAYER);
    expect(strippedForPlayer.fleet[pAcId]?.pendingTransition).toBeDefined();
    expect(strippedForPlayer.fleet[rAcId]?.pendingTransition).toBeUndefined();

    const ownFin = computeRolling7dAirlineFinancials({ state, airlineId: PLAYER });
    expect(ownFin.commercialDepartures).toBeGreaterThanOrEqual(14);
    expect(ownFin.legRevenueCents).toBeGreaterThan(0n);

    // 3. Canonical weekly omission check: legacy `'weekly'` world emits zero RT-2 keys
    const weeklyWorld = createInitialWorldState({
      worldId: WORLD_ID,
      ownerId: 'local-player',
      name: 'Legacy Weekly',
      seed: 'weekly-seed',
      catalogId: CATALOG.catalogId,
      catalogVersion: CATALOG.version,
      airlines: [
        { id: PLAYER, name: 'Player', isHuman: true, homeAirportId: APT_BASE },
      ],
    }).state;
    const canonicalWeekly = serializeCanonicalWorldState(weeklyWorld);
    expect(canonicalWeekly).not.toContain('clockMode');
    expect(canonicalWeekly).not.toContain('pendingTransition');
    expect(canonicalWeekly).not.toContain('rollingSettledLegs');
    expect(canonicalWeekly).not.toContain('isFerry');
    expect(TICK_MINUTES).toBe(5);
  });

  it('RT-4b: preserves 7/7 schedules on ReconfigureAircraftCabin (immediate at base + airborne base_touchdown), reconciles shrunk-cabin bookings, and tracks own-only per-cabin settled metrics', () => {
    let state = makeRealtimeWorld(50_000_000_000n);
    const svcOut = asServiceId('SVC_RT4B_OUT');
    const svcIn = asServiceId('SVC_RT4B_IN');
    const rivalOut = asServiceId('SVC_RT4B_RIVAL_OUT');
    const rivalIn = asServiceId('SVC_RT4B_RIVAL_IN');

    // Player starts with 2-class narrowbody (138 Econ + 20 Biz) and full 4-cabin fares on a 7/7 daily schedule
    const initialCabin: AircraftCabinConfig = {
      sections: [
        { seatClassId: 'standard_economy', seats: 138, abreast: 6 },
        { seatClassId: 'regional_business', seats: 20, abreast: 5 },
      ],
    };
    const pSetup = applyRealtimeCommandBatch({
      state,
      catalog: CATALOG,
      batch: makeBatch(state, PLAYER, [
        { kind: 'BuyAircraft', ref: 'p1', typeId: REAL_NB_TYPE.id, baseId: APT_BASE },
        { kind: 'ReconfigureAircraftCabin', aircraft: { batchRef: 'p1' }, cabinConfig: initialCabin },
        {
          kind: 'UpsertService',
          serviceId: svcOut,
          originId: APT_BASE,
          destinationId: APT_MID,
          fareCents: 18_000,
          cabinFaresCents: {
            economy: 18_000,
            premiumEconomy: 30_000,
            business: 56_000,
            first: 95_000,
          },
        },
        {
          kind: 'UpsertService',
          serviceId: svcIn,
          originId: APT_MID,
          destinationId: APT_BASE,
          fareCents: 18_000,
          cabinFaresCents: {
            economy: 18_000,
            premiumEconomy: 30_000,
            business: 56_000,
            first: 95_000,
          },
        },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'p1' },
          revision: {
            revisionId: asRevisionId('REV_RT4B_P1'),
            effectiveFromMinute: 0,
            rotations: Array.from({ length: 7 }, (_, d) => ({
              rotationId: asRotationId(`ROT_RT4B_P_D${String(d + 1)}`),
              aircraft: { batchRef: 'p1' } as const,
              departureMinuteOfWeek: d * 1_440 + 180,
              legs: [
                { legId: 'L1', serviceId: svcOut, dwellAfterArrivalMinutes: 45 },
                { legId: 'L2', serviceId: svcIn, dwellAfterArrivalMinutes: 45 },
              ],
            })),
          },
        },
      ]),
    });
    expect(pSetup.ok).toBe(true);
    if (!pSetup.ok) return;
    state = pSetup.state;
    const pAcId = mustBeDefined(pSetup.resolvedAircraftRefs['p1']);

    // Rival operates competing multi-cabin service on the same corridor (anchored at RIVAL_A's home base APT_MID)
    const rSetup = applyRealtimeCommandBatch({
      state,
      catalog: CATALOG,
      batch: makeBatch(state, RIVAL_A, [
        { kind: 'BuyAircraft', ref: 'r1', typeId: REAL_NB_TYPE.id, baseId: APT_MID },
        { kind: 'ReconfigureAircraftCabin', aircraft: { batchRef: 'r1' }, cabinConfig: initialCabin },
        {
          kind: 'UpsertService',
          serviceId: rivalOut,
          originId: APT_MID,
          destinationId: APT_BASE,
          fareCents: 18_000,
          cabinFaresCents: { economy: 18_000, business: 54_000 },
        },
        {
          kind: 'UpsertService',
          serviceId: rivalIn,
          originId: APT_BASE,
          destinationId: APT_MID,
          fareCents: 18_000,
          cabinFaresCents: { economy: 18_000, business: 54_000 },
        },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'r1' },
          revision: {
            revisionId: asRevisionId('REV_RT4B_R1'),
            effectiveFromMinute: 0,
            rotations: Array.from({ length: 7 }, (_, d) => ({
              rotationId: asRotationId(`ROT_RT4B_R_D${String(d + 1)}`),
              aircraft: { batchRef: 'r1' } as const,
              departureMinuteOfWeek: d * 1_440 + 210,
              legs: [
                { legId: 'L1', serviceId: rivalOut, dwellAfterArrivalMinutes: 45 },
                { legId: 'L2', serviceId: rivalIn, dwellAfterArrivalMinutes: 45 },
              ],
            })),
          },
        },
      ]),
    });
    expect(rSetup.ok).toBe(true);
    if (!rSetup.ok) return;
    state = rSetup.state;

    // 1. Advance 1 tick so wave 0 books Economy + Business seats on unflown occurrences while pAcId is still idle_at_base (dep=180)
    state = advanceRealtimeTicks({ state, catalog: CATALOG, tickCount: 1 }).state;
    assertWorldStateInvariants(state, CATALOG);
    const bookedFutureOcc = Object.values(state.occurrences).find(
      (o) => o.aircraftId === pAcId && o.departureMinute >= state.clock.simMinute && o.reservedSeats > 0,
    );
    expect(bookedFutureOcc).toBeDefined();

    // 2. Schedule-preserving immediate refit at base (`idle_at_base`) shrinking Business from 20 -> 8 and adding Premium Economy
    const shrunkBizCabin: AircraftCabinConfig = {
      sections: [
        { seatClassId: 'standard_economy', seats: 120 },
        { seatClassId: 'premium_economy', seats: 24 },
        { seatClassId: 'regional_business', seats: 8 },
      ],
    };
    const immRefit = applyRealtimeCommandBatch({
      state,
      catalog: CATALOG,
      batch: makeBatch(state, PLAYER, [
        { kind: 'ReconfigureAircraftCabin', aircraft: { aircraftId: pAcId }, cabinConfig: shrunkBizCabin },
      ]),
    });
    expect(immRefit.ok, immRefit.ok ? undefined : JSON.stringify(immRefit.error)).toBe(true);
    if (!immRefit.ok) return;
    state = immRefit.state;
    assertWorldStateInvariants(state, CATALOG);
    // All 7/7 rotations remain assigned & cabin updated immediately with 0 pendingTransition!
    expect(state.schedules[pAcId]?.activeRevision?.rotations.length).toBe(7);
    expect(state.fleet[pAcId]?.pendingTransition).toBeUndefined();
    expect(
      state.fleet[pAcId]?.cabinConfig?.sections.map((s) => ({
        seatClassId: s.seatClassId,
        seats: s.seats,
      })),
    ).toEqual(shrunkBizCabin.sections);
    // Reconciled unflown occurrences reflect the new total capacity (152) and capped Business seats (<= 8)
    for (const occ of Object.values(state.occurrences)) {
      if (occ.aircraftId === pAcId && occ.departureMinute >= state.clock.simMinute) {
        expect(occ.capacity).toBe(152);
        expect(occ.reservedSeatsByCabin?.business ?? 0).toBeLessThanOrEqual(8);
        expect(occ.reservedSeats).toBeLessThanOrEqual(152);
      }
    }

    // 3. Advance until pAcId is airborne (`in_flight`), then stage a schedule-preserving `base_touchdown` cabin refit
    while (!state.fleet[pAcId]?.inFlightOccurrenceId) {
      state = advanceRealtimeTicks({ state, catalog: CATALOG, tickCount: 1 }).state;
    }
    const airborneRefitCabin: AircraftCabinConfig = {
      sections: [
        { seatClassId: 'standard_economy', seats: 108 },
        { seatClassId: 'premium_economy', seats: 24 },
        { seatClassId: 'regional_business', seats: 16 },
      ],
    };
    const stageAirborneRefit = applyRealtimeCommandBatch({
      state,
      catalog: CATALOG,
      batch: makeBatch(state, PLAYER, [
        {
          kind: 'ReconfigureAircraftCabin',
          aircraft: { aircraftId: pAcId },
          cabinConfig: airborneRefitCabin,
        },
      ]),
    });
    expect(
      stageAirborneRefit.ok,
      stageAirborneRefit.ok ? undefined : JSON.stringify(stageAirborneRefit.error),
    ).toBe(true);
    if (!stageAirborneRefit.ok) return;
    state = stageAirborneRefit.state;
    expect(state.fleet[pAcId]?.pendingTransition?.trigger).toBe('base_touchdown');
    expect(state.fleet[pAcId]?.pendingTransition?.action.kind).toBe('reconfigure_cabin');

    // Advance 3 days so both airlines settle multiple multi-cabin flights AND pAcId lands at base and executes the staged refit
    for (let i = 0; i < 600; i += 1) {
      state = advanceRealtimeTicks({ state, catalog: CATALOG, tickCount: 1 }).state;
      if (i % 100 === 0) {
        assertWorldStateInvariants(state, CATALOG);
      }
    }
    assertWorldStateInvariants(state, CATALOG);
    expect(state.fleet[pAcId]?.pendingTransition).toBeUndefined();
    expect(
      state.fleet[pAcId]?.cabinConfig?.sections.map((s) => ({
        seatClassId: s.seatClassId,
        seats: s.seats,
      })),
    ).toEqual(airborneRefitCabin.sections);
    // Schedule stayed intact (still 7/7 rotations!) after returning to base and applying cabin refit
    expect(state.schedules[pAcId]?.activeRevision?.rotations.length).toBe(7);

    // 4. Verify per-cabin settled metrics on Rolling7dServiceTraffic & strict rival revenue redaction
    const rolling = computeRolling7dServiceTraffic({ state, actorAirlineId: PLAYER });
    const ownSvc = rolling.byAirline[PLAYER]?.find((s) => s.serviceId === svcOut);
    const rivalSvc = rolling.byAirline[RIVAL_A]?.find((s) => s.serviceId === rivalOut);
    expect(ownSvc).toBeDefined();
    expect(rivalSvc).toBeDefined();
    expect(ownSvc?.offeredSeatsByCabin?.economy ?? 0n).toBeGreaterThan(0n);
    expect(ownSvc?.offeredSeatsByCabin?.business ?? 0n).toBeGreaterThan(0n);
    expect(ownSvc?.boardedPassengersByCabin?.economy ?? 0n).toBeGreaterThan(0n);
    expect(ownSvc?.legRevenueCentsByCabin?.economy ?? 0n).toBeGreaterThan(0n);
    // Rival has public per-cabin seats & boarded counts, but strictly NO `legRevenueCentsByCabin`!
    expect(rivalSvc?.offeredSeatsByCabin?.economy ?? 0n).toBeGreaterThan(0n);
    expect(rivalSvc?.legRevenueCentsByCabin).toBeUndefined();

    // Public projection also strips `legRevenueCentsByCabin` on rival `rollingSettledLegs`
    const projected = projectWorldStateForActor({
      state,
      actorAirlineId: PLAYER,
      catalog: CATALOG,
    });
    expect(
      projected.rollingSettledLegs
        ?.filter((r) => r.airlineId === RIVAL_A)
        .every((r) => r.legRevenueCentsByCabin === undefined),
    ).toBe(true);

    // Serde round-trip preserves per-cabin settled fields and world hash bit-identically
    const hashBefore = computeWorldStateHash(state);
    const restored = deserializeWorldStateFromJson(serializeWorldStateToJson(state));
    expect(computeWorldStateHash(restored)).toBe(hashBefore);
  });

  it('RT-4c: realtime forecastCommandBatch and applyRealtimeCommandBatch succeed on assigned tails with materialized 72h bookings across idle_at_base, turnaround_at_base, and in_flight', () => {
    let state = makeRealtimeWorld(50_000_000_000n);
    const svcPa401 = asServiceId('SVC_PA401');
    const svcPa402 = asServiceId('SVC_PA402');
    const svcUrcOut = asServiceId('SVC_URC_OUT');
    const svcUrcIn = asServiceId('SVC_URC_IN');

    // Buy one aircraft flying TWO non-overlapping daily routes (PA400 at 06:00 UTC + URC at 16:00 UTC)
    const setupRes = applyRealtimeCommandBatch({
      state,
      catalog: CATALOG,
      batch: makeBatch(state, PLAYER, [
        { kind: 'BuyAircraft', ref: 'ac9', typeId: REAL_NB_TYPE.id, baseId: APT_BASE },
        {
          kind: 'UpsertService',
          serviceId: svcPa401,
          originId: APT_BASE,
          destinationId: APT_MID,
          fareCents: 22_000,
          cabinFaresCents: { economy: 22_000, premiumEconomy: 34_000, business: 62_000, first: 99_000 },
        },
        {
          kind: 'UpsertService',
          serviceId: svcPa402,
          originId: APT_MID,
          destinationId: APT_BASE,
          fareCents: 22_000,
          cabinFaresCents: { economy: 22_000, premiumEconomy: 34_000, business: 62_000, first: 99_000 },
        },
        {
          kind: 'UpsertService',
          serviceId: svcUrcOut,
          originId: APT_BASE,
          destinationId: APT_FAR,
          fareCents: 26_000,
          cabinFaresCents: { economy: 26_000, premiumEconomy: 40_000, business: 72_000, first: 115_000 },
        },
        {
          kind: 'UpsertService',
          serviceId: svcUrcIn,
          originId: APT_FAR,
          destinationId: APT_BASE,
          fareCents: 26_000,
          cabinFaresCents: { economy: 26_000, premiumEconomy: 40_000, business: 72_000, first: 115_000 },
        },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'ac9' },
          revision: {
            revisionId: asRevisionId('REV_AC9_INIT'),
            effectiveFromMinute: 0,
            rotations: [
              ...Array.from({ length: 7 }, (_, d) => ({
                rotationId: asRotationId(`ROT_PA400_D${String(d + 1)}`),
                aircraft: { batchRef: 'ac9' } as const,
                departureMinuteOfWeek: d * 1_440 + 180,
                legs: [
                  { legId: 'L1', serviceId: svcPa401, dwellAfterArrivalMinutes: 45 },
                  { legId: 'L2', serviceId: svcPa402, dwellAfterArrivalMinutes: 45 },
                ],
              })),
              ...Array.from({ length: 7 }, (_, d) => ({
                rotationId: asRotationId(`ROT_URC_D${String(d + 1)}`),
                aircraft: { batchRef: 'ac9' } as const,
                departureMinuteOfWeek: d * 1_440 + 840,
                legs: [
                  { legId: 'L1', serviceId: svcUrcOut, dwellAfterArrivalMinutes: 45 },
                  { legId: 'L2', serviceId: svcUrcIn, dwellAfterArrivalMinutes: 45 },
                ],
              })),
            ],
          },
        },
      ]),
    });
    expect(setupRes.ok, setupRes.ok ? undefined : JSON.stringify(setupRes.error)).toBe(true);
    if (!setupRes.ok) return;
    state = setupRes.state;
    const ac9Id = mustBeDefined(setupRes.resolvedAircraftRefs['ac9']);

    const makeEditBatch = (st: WorldState, revSuffix: string, pa400DepMinOfDay: number) =>
      makeBatch(st, PLAYER, [
        {
          kind: 'UpsertService',
          serviceId: svcPa401,
          originId: APT_BASE,
          destinationId: APT_MID,
          fareCents: 23_000,
          cabinFaresCents: { economy: 23_000, premiumEconomy: 35_000, business: 64_000, first: 102_000 },
        },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { aircraftId: ac9Id },
          revision: {
            revisionId: asRevisionId(`REV_AC9_${revSuffix}`),
            effectiveFromMinute: Number(st.clock.simMinute),
            rotations: [
              ...Array.from({ length: 7 }, (_, d) => ({
                rotationId: asRotationId(`ROT_PA400_D${String(d + 1)}`),
                aircraft: { aircraftId: ac9Id } as const,
                departureMinuteOfWeek: d * 1_440 + pa400DepMinOfDay,
                legs: [
                  { legId: 'L1', serviceId: svcPa401, dwellAfterArrivalMinutes: 45 },
                  { legId: 'L2', serviceId: svcPa402, dwellAfterArrivalMinutes: 45 },
                ],
              })),
              ...Array.from({ length: 7 }, (_, d) => ({
                rotationId: asRotationId(`ROT_URC_D${String(d + 1)}`),
                aircraft: { aircraftId: ac9Id } as const,
                departureMinuteOfWeek: d * 1_440 + 840,
                legs: [
                  { legId: 'L1', serviceId: svcUrcOut, dwellAfterArrivalMinutes: 45 },
                  { legId: 'L2', serviceId: svcUrcIn, dwellAfterArrivalMinutes: 45 },
                ],
              })),
            ],
          },
        },
      ]);

    // 1. Advance until ac9 has completed its first PA400 round-trip AND is `idle_at_base` with materialized 72h bookings
    for (let i = 0; i < 200; i += 1) {
      state = advanceRealtimeTicks({ state, catalog: CATALOG, tickCount: 1 }).state;
      const ac = mustBeDefined(state.fleet[ac9Id]);
      if (
        Number(state.clock.simMinute) > 500 &&
        resolveTailOperationalState(ac, state.clock.simMinute) === 'idle_at_base'
      ) {
        break;
      }
    }
    expect(resolveTailOperationalState(mustBeDefined(state.fleet[ac9Id]), state.clock.simMinute)).toBe(
      'idle_at_base',
    );
    expect(
      Object.values(state.occurrences).some(
        (o) => o.aircraftId === ac9Id && o.departureMinute >= state.clock.simMinute && o.reservedSeats > 0,
      ),
    ).toBe(true);

    // Forecast & live apply while `idle_at_base` at non-zero simMinute -> MUST succeed with 0 AIRCRAFT_BUSY errors!
    const idleEditBatch = makeEditBatch(state, 'IDLE_EDIT', 210);
    const fcIdle = forecastCommandBatch({
      state,
      catalog: CATALOG,
      airlineId: PLAYER,
      batch: idleEditBatch,
      nextBoundaryMinute: state.clock.simMinute,
      ownPendingBatches: [],
    });
    expect(fcIdle.valid, JSON.stringify(fcIdle.conflicts)).toBe(true);
    expect(fcIdle.conflicts).toEqual([]);
    expect(fcIdle.totals.estimatedPassengers).toBeGreaterThan(0);
    expect(BigInt(fcIdle.totals.estimatedRevenueCents)).toBeGreaterThan(0n);

    const applyIdle = applyRealtimeCommandBatch({ state, catalog: CATALOG, batch: idleEditBatch });
    expect(applyIdle.ok, applyIdle.ok ? undefined : JSON.stringify(applyIdle.error)).toBe(true);
    if (!applyIdle.ok) return;
    state = applyIdle.state;
    assertWorldStateInvariants(state, CATALOG);

    // 2. Advance until ac9 is `in_flight`, then run forecastCommandBatch + applyRealtimeCommandBatch
    for (let i = 0; i < 200; i += 1) {
      state = advanceRealtimeTicks({ state, catalog: CATALOG, tickCount: 1 }).state;
      if (resolveTailOperationalState(mustBeDefined(state.fleet[ac9Id]), state.clock.simMinute) === 'in_flight') {
        break;
      }
    }
    expect(resolveTailOperationalState(mustBeDefined(state.fleet[ac9Id]), state.clock.simMinute)).toBe(
      'in_flight',
    );

    const airborneEditBatch = makeEditBatch(state, 'AIRBORNE_EDIT', 240);
    const fcAirborne = forecastCommandBatch({
      state,
      catalog: CATALOG,
      airlineId: PLAYER,
      batch: airborneEditBatch,
      nextBoundaryMinute: state.clock.simMinute,
      ownPendingBatches: [],
    });
    expect(fcAirborne.valid, JSON.stringify(fcAirborne.conflicts)).toBe(true);
    expect(fcAirborne.conflicts).toEqual([]);
    expect(fcAirborne.totals.estimatedPassengers).toBeGreaterThan(0);
    expect(BigInt(fcAirborne.totals.estimatedRevenueCents)).toBeGreaterThan(0n);

    const applyAirborne = applyRealtimeCommandBatch({
      state,
      catalog: CATALOG,
      batch: airborneEditBatch,
    });
    expect(applyAirborne.ok, applyAirborne.ok ? undefined : JSON.stringify(applyAirborne.error)).toBe(
      true,
    );
    if (!applyAirborne.ok) return;
    state = applyAirborne.state;
    expect(state.fleet[ac9Id]?.pendingTransition?.action.kind).toBe('set_schedule');
    assertWorldStateInvariants(state, CATALOG);

    // 3. Advance until ac9 lands at base (`turnaround_at_base`) and verify forecast still succeeds cleanly
    for (let i = 0; i < 200; i += 1) {
      state = advanceRealtimeTicks({ state, catalog: CATALOG, tickCount: 1 }).state;
      if (
        resolveTailOperationalState(mustBeDefined(state.fleet[ac9Id]), state.clock.simMinute) ===
        'turnaround_at_base'
      ) {
        break;
      }
    }
    if (
      resolveTailOperationalState(mustBeDefined(state.fleet[ac9Id]), state.clock.simMinute) ===
      'turnaround_at_base'
    ) {
      const turnaroundBatch = makeEditBatch(state, 'TURNAROUND_EDIT', 255);
      const fcTurn = forecastCommandBatch({
        state,
        catalog: CATALOG,
        airlineId: PLAYER,
        batch: turnaroundBatch,
        nextBoundaryMinute: state.clock.simMinute,
        ownPendingBatches: [],
      });
      expect(fcTurn.valid, JSON.stringify(fcTurn.conflicts)).toBe(true);
      expect(fcTurn.conflicts).toEqual([]);
    }
  });
});
