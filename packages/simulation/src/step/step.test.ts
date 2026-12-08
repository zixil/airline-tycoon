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
  asEventId,
  asRevisionId,
  asRotationId,
  asServiceId,
  asSimMinute,
  asThroughServiceId,
  asWorldId,
  type CommandBatch,
  type CommandEnvelope,
} from '@airline-tycoon/shared';
import {
  EVENT_PRIORITY,
  EventMinHeap,
  advanceTo,
  advanceWeek,
  assertValidEventEnqueue,
  computeLegOperatingCost,
  computeWorldStateHash,
  createCatalogIndex,
  createInitialWorldState,
  enqueueCommandBatch,
  verifyAccountingEquation,
  type QueuedSimulationEvent,
  type SimulationLedgerEntry,
  type WeekReport,
  type WorldState,
} from '../index.js';

const WORLD_ID = asWorldId('world-m1d-step');
const CATALOG_ID = asCatalogId('cat-m1d-step');
const AIRLINE_A = asAirlineId('AIRLINE_A');
const AIRLINE_B = asAirlineId('AIRLINE_B');

const TEST_BUNDLE = CatalogBundleSchema.parse({
  catalogId: CATALOG_ID,
  version: '1.0.0-m1d',
  provenance: 'synthetic-m1d-step',
  licenseId: 'PROJECT-SYNTHETIC',
  airports: [
    {
      id: 'APT_WST',
      iataCode: 'WST',
      icaoCode: 'KWST',
      name: 'Westgate',
      city: 'Westgate',
      country: 'Pacifica',
      region: 'NA',
      latitudeMicrodeg: 37_621_313,
      longitudeMicrodeg: -122_378_955,
      elevationMeters: 4,
      populationCatchment: 5_200_000,
      incomeIndexBps: 12_500,
      tourismIndexBps: 11_500,
      runwayCount: 3,
      longestRunwayMeters: 3600,
      runwayEfficiencyBps: 8500,
      capacityProvenance: 'published',
      capacitySourceVersion: 'v1',
      movementsPerHour: 96,
      movementsPer15Minutes: 30,
      departureFeeCents: 120_000,
      arrivalFeeCents: 120_000,
      utcOffsetMinutes: -480,
    },
    {
      id: 'APT_CEN',
      iataCode: 'CEN',
      icaoCode: 'KCEN',
      name: 'Centralia',
      city: 'Centralia',
      country: 'Pacifica',
      region: 'NA',
      latitudeMicrodeg: 39_856_096,
      longitudeMicrodeg: -104_673_737,
      elevationMeters: 1600,
      populationCatchment: 3_800_000,
      incomeIndexBps: 11_800,
      tourismIndexBps: 10_800,
      runwayCount: 2,
      longestRunwayMeters: 3500,
      runwayEfficiencyBps: 8500,
      capacityProvenance: 'estimated',
      capacitySourceVersion: 'v1',
      movementsPerHour: 68,
      movementsPer15Minutes: 23,
      departureFeeCents: 95_000,
      arrivalFeeCents: 95_000,
      utcOffsetMinutes: -420,
    },
    {
      id: 'APT_EST',
      iataCode: 'EST',
      icaoCode: 'KEST',
      name: 'Eastport',
      city: 'Eastport',
      country: 'Atlantica',
      region: 'NA',
      latitudeMicrodeg: 40_641_311,
      longitudeMicrodeg: -73_778_139,
      elevationMeters: 4,
      populationCatchment: 7_800_000,
      incomeIndexBps: 13_000,
      tourismIndexBps: 12_200,
      runwayCount: 2,
      longestRunwayMeters: 3400,
      runwayEfficiencyBps: 8500,
      capacityProvenance: 'estimated',
      capacitySourceVersion: 'v1',
      movementsPerHour: 68,
      movementsPer15Minutes: 23,
      departureFeeCents: 130_000,
      arrivalFeeCents: 130_000,
      utcOffsetMinutes: -300,
    },
    {
      id: 'APT_ZER',
      iataCode: 'ZER',
      icaoCode: 'XZER',
      name: 'Zero Pop Outpost',
      city: 'Emptyville',
      country: 'Pacifica',
      region: 'NA',
      latitudeMicrodeg: 35_000_000,
      longitudeMicrodeg: -115_000_000,
      elevationMeters: 500,
      populationCatchment: 0,
      incomeIndexBps: 10_000,
      tourismIndexBps: 10_000,
      runwayCount: 1,
      longestRunwayMeters: 3000,
      runwayEfficiencyBps: 8500,
      capacityProvenance: 'estimated',
      capacitySourceVersion: 'v1',
      movementsPerHour: 34,
      movementsPer15Minutes: 12,
      departureFeeCents: 50_000,
      arrivalFeeCents: 50_000,
      utcOffsetMinutes: -480,
    },
  ],
  aircraftTypes: [
    {
      id: 'AC_NB',
      modelCode: 'SYN-N150',
      manufacturer: 'AeroSynth',
      name: 'Narrowbody 150',
      economySeats: 150,
      rangeMeters: 6_000_000,
      cruiseKmh: 600,
      turnaroundMinutes: 40,
      fuelBurnKgPerKmMilli: 2500,
      fixedFuelKgMilli: 300_000,
      maintenanceCentsPerBlockHour: 180_000,
      crewCentsPerBlockHour: 130_000,
      purchasePriceCents: '3500000000',
      minRunwayLengthMeters: 2000,
    },
  ],
});

const TEST_CATALOG = createCatalogIndex(TEST_BUNDLE, {
  'APT_WST:APT_CEN': asDistanceMeters(1_200_000), // 140m block at 600 km/h
  'APT_CEN:APT_WST': asDistanceMeters(1_200_000),
  'APT_CEN:APT_EST': asDistanceMeters(1_800_000), // 200m block
  'APT_EST:APT_CEN': asDistanceMeters(1_800_000),
  'APT_WST:APT_EST': asDistanceMeters(2_800_000), // 300m block
  'APT_EST:APT_WST': asDistanceMeters(2_800_000),
  'APT_WST:APT_ZER': asDistanceMeters(600_000), // 80m block
  'APT_ZER:APT_WST': asDistanceMeters(600_000),
  'APT_CEN:APT_ZER': asDistanceMeters(900_000),
  'APT_ZER:APT_CEN': asDistanceMeters(900_000),
  'APT_EST:APT_ZER': asDistanceMeters(2_400_000),
  'APT_ZER:APT_EST': asDistanceMeters(2_400_000),
});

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

describe('M1-D EventMinHeap, priority 10..70 cursor guards, and leg economics', () => {
  it('orders events strictly by (simMinute, priority, sequence, id) and rejects backward enqueues', () => {
    const heap = new EventMinHeap<QueuedSimulationEvent>([
      {
        id: asEventId('e-dep'),
        kind: 'departure',
        simMinute: asSimMinute(100),
        priority: EVENT_PRIORITY.DEPARTURES,
        sequence: 1,
        payload: {},
      },
      {
        id: asEventId('e-arr-2'),
        kind: 'arrival',
        simMinute: asSimMinute(100),
        priority: EVENT_PRIORITY.ARRIVALS_AND_GROUND_OCCUPANCY,
        sequence: 5,
        payload: {},
      },
      {
        id: asEventId('e-arr-1'),
        kind: 'arrival',
        simMinute: asSimMinute(100),
        priority: EVENT_PRIORITY.ARRIVALS_AND_GROUND_OCCUPANCY,
        sequence: 2,
        payload: {},
      },
      {
        id: asEventId('e-early'),
        kind: 'accounting_close',
        simMinute: asSimMinute(50),
        priority: EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING,
        sequence: 9,
        payload: {},
      },
    ]);

    const popped: string[] = [];
    while (!heap.isEmpty()) {
      const next = heap.pop();
      if (next) popped.push(next.id);
    }
    expect(popped).toEqual(['e-early', 'e-arr-1', 'e-arr-2', 'e-dep']);

    // Monotonic enqueue guard rejects earlier minute or earlier same-minute priority
    const cursor = { simMinute: asSimMinute(10_080), phase: EVENT_PRIORITY.QUEUED_COMMAND_BATCHES };
    expect(() => {
      assertValidEventEnqueue(cursor, {
        id: 'bad-earlier-min',
        simMinute: asSimMinute(10_079),
        priority: EVENT_PRIORITY.DEPARTURES,
      });
    }).toThrow(RangeError);
    expect(() => {
      assertValidEventEnqueue(cursor, {
        id: 'bad-earlier-prio',
        simMinute: asSimMinute(10_080),
        priority: EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING,
      });
    }).toThrow(RangeError);
    assertValidEventEnqueue(cursor, {
      id: 'ok-same-min-higher-prio',
      simMinute: asSimMinute(10_080),
      priority: EVENT_PRIORITY.NEWLY_STAGED_SAME_MINUTE_LIFECYCLE,
    });
  });

  it('computes exact deterministic leg operating costs including empty flights and null KPI denominators', () => {
    const acType = TEST_CATALOG.aircraftTypes.get(asAircraftTypeId('AC_NB'));
    const wst = TEST_CATALOG.airports.get(asAirportId('APT_WST'));
    const zer = TEST_CATALOG.airports.get(asAirportId('APT_ZER'));
    expect(acType && wst && zer).toBeTruthy();
    if (!acType || !wst || !zer) return;

    // 600 km, 80m block, 0 passengers:
    // fuel = 300 kg fixed + 600 * 2.5 = 1800 kg => 1800 * 90 = 162,000c
    // crew = round(80 * 130,000 / 60) = 173,333c
    // maint = round(80 * 180,000 / 60) = 240,000c
    // airport = 120,000 + 50,000 = 170,000c
    // pax service = 0c
    // total = 745,333c
    const emptyCost = computeLegOperatingCost({
      aircraftType: acType,
      origin: wst,
      destination: zer,
      distanceMeters: asDistanceMeters(600_000),
      blockMinutes: 80,
      boardedPassengers: 0,
    });
    expect(emptyCost.fuelCostCents).toBe(162_000n);
    expect(emptyCost.crewCostCents).toBe(173_333n);
    expect(emptyCost.maintenanceCostCents).toBe(240_000n);
    expect(emptyCost.airportFeeCents).toBe(170_000n);
    expect(emptyCost.passengerServiceCostCents).toBe(0n);
    expect(emptyCost.totalOperatingCostCents).toBe(745_333n);

    // Run 1 week with an empty WST <-> ZER route (0 demand => 0 passengers, still pays operating costs!)
    // and an idle airline B (0 flights => null denominators for loadFactor, yield, rask, cask, utilization, HHI).
    const init = createInitialWorldState({
      worldId: WORLD_ID,
      ownerId: 'player-1',
      name: 'Empty Flight World',
      seed: 'm1d-empty-flight',
      catalogId: CATALOG_ID,
      catalogVersion: '1.0.0-m1d',
      airlines: [
        { id: AIRLINE_A, name: 'Ghost Flyer', isHuman: true, homeAirportId: asAirportId('APT_WST') },
        { id: AIRLINE_B, name: 'Idle Air', isHuman: false, homeAirportId: asAirportId('APT_EST') },
      ],
    }).state;

    const batch = makeBatch('b-empty', AIRLINE_A, [
      { kind: 'BuyAircraft', ref: 'p1', typeId: asAircraftTypeId('AC_NB'), baseId: asAirportId('APT_WST') },
      { kind: 'UpsertService', serviceId: asServiceId('SVC_WZ'), originId: asAirportId('APT_WST'), destinationId: asAirportId('APT_ZER'), fareCents: 15_000 },
      { kind: 'UpsertService', serviceId: asServiceId('SVC_ZW'), originId: asAirportId('APT_ZER'), destinationId: asAirportId('APT_WST'), fareCents: 15_000 },
      {
        kind: 'SetAircraftSchedule',
        aircraft: { batchRef: 'p1' },
        revision: {
          revisionId: asRevisionId('REV_EMPTY'),
          effectiveFromMinute: 0,
          rotations: [
            {
              rotationId: asRotationId('ROT_EMPTY'),
              aircraft: { batchRef: 'p1' },
              departureMinuteOfWeek: 600,
              legs: [
                { legId: 'L1', serviceId: asServiceId('SVC_WZ'), dwellAfterArrivalMinutes: 40 },
                { legId: 'L2', serviceId: asServiceId('SVC_ZW'), dwellAfterArrivalMinutes: 40 },
              ],
            },
          ],
        },
      },
    ]);

    const w0 = advanceWeek({
      state: init,
      catalog: TEST_CATALOG,
      commandBatches: [batch],
    });
    expect(w0.reachedTarget).toBe(true);
    expect(w0.state.clock.simMinute).toBe(MINUTES_PER_WEEK);
    expect(w0.state.clock.phase).toBe(EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING);
    expect(w0.weekReport !== null).toBe(true);
    if (!w0.weekReport) return;

    const repA = w0.weekReport.airlines[AIRLINE_A];
    const repB = w0.weekReport.airlines[AIRLINE_B];
    expect(repA).toBeDefined();
    expect(repB).toBeDefined();
    if (!repA || !repB) return;

    // Airline A flew 2 empty legs (WST->ZER and ZER->WST): 0 revenue, 2 * 745,333c leg cost, yield = null, CASK != null
    expect(repA.flightsCompleted).toBe(2);
    expect(repA.baseReturns).toBe(1);
    expect(repA.boardedSeats).toBe(0n);
    expect(repA.offeredSeats).toBe(300n);
    expect(repA.loadFactorBps).toBe(0);
    expect(repA.ticketRevenueCents).toBe(0n);
    expect(repA.legOperatingCostCents).toBe(745_333n * 2n);
    expect(repA.yield).toBeNull();
    expect(repA.rask).toBe(0n);
    expect(repA.cask !== null).toBe(true);
    expect(repA.completedOdTrips).toBe(0n);

    // Airline B had zero fleet and zero flights: every zero-denominator KPI returns null cleanly
    expect(repB.loadFactorBps).toBeNull();
    expect(repB.yield).toBeNull();
    expect(repB.rask).toBeNull();
    expect(repB.cask).toBeNull();
    expect(repB.marketShareBps).toBeNull();
    expect(repB.aircraftUtilizationBps).toBeNull();
    expect(repB.revenuePerAircraftDayCents).toBeNull();
    expect(repB.airportConcentrationHhiBps).toBeNull();

    // Accounting equations hold for both airlines
    const airlineA = w0.state.airlines[AIRLINE_A];
    const airlineB = w0.state.airlines[AIRLINE_B];
    expect(airlineA && verifyAccountingEquation(airlineA.ledger)).toBe(true);
    expect(airlineB && verifyAccountingEquation(airlineB.ledger)).toBe(true);
  });
});

describe('M1-D Chunk-size invariance, cross-week accounting, rollback, duplicate protection & insolvency', () => {
  function createComplexScenario(): {
    readonly initialState: WorldState;
    readonly week0Batches: readonly CommandBatch[];
    readonly week1Batches: readonly CommandBatch[];
  } {
    const initialState = createInitialWorldState({
      worldId: WORLD_ID,
      ownerId: 'player-1',
      name: 'Complex Multi-Week World',
      seed: 'm1d-chunk-invariance-seed',
      catalogId: CATALOG_ID,
      catalogVersion: '1.0.0-m1d',
      airlines: [
        { id: AIRLINE_A, name: 'Pacific Through', isHuman: true, homeAirportId: asAirportId('APT_WST') },
        { id: AIRLINE_B, name: 'Atlantic Direct', isHuman: false, homeAirportId: asAirportId('APT_EST') },
      ],
    }).state;

    // Airline A:
    // - Aircraft 1 (AC_0001): Through-service WST->CEN->EST->WST with a midweek rotation AND a Sunday-night
    //   cross-week rotation departing Sunday 21:00 UTC (minute 9,900 -> L1 arrives 10,040, L2 departs 10,100 in Week 1, arrives 10,300, L3 arrives 10,660!).
    // - Aircraft 2 (AC_0002): Flies WST->CEN->WST in Week 0, then retired at Week 1 (effectiveFromMinute = 10,080)
    //   and service SVC_A_ALT discontinued at Week 2 (effectiveFromMinute = 20,160).
    // Airline B:
    // - Aircraft 3 (AC_0003): Flies EST->WST->EST nonstop competing directly against A's through-service,
    //   with a future schedule revision staged for Week 1 (effectiveFromMinute = 10,080).
    const week0BatchA = makeBatch('w0-a', AIRLINE_A, [
      { kind: 'BuyAircraft', ref: 'a1', typeId: asAircraftTypeId('AC_NB'), baseId: asAirportId('APT_WST') },
      { kind: 'BuyAircraft', ref: 'a2', typeId: asAircraftTypeId('AC_NB'), baseId: asAirportId('APT_WST') },
      { kind: 'UpsertService', serviceId: asServiceId('SVC_A_WC'), originId: asAirportId('APT_WST'), destinationId: asAirportId('APT_CEN'), fareCents: 16_000 },
      { kind: 'UpsertService', serviceId: asServiceId('SVC_A_CE'), originId: asAirportId('APT_CEN'), destinationId: asAirportId('APT_EST'), fareCents: 20_000 },
      { kind: 'UpsertService', serviceId: asServiceId('SVC_A_EW'), originId: asAirportId('APT_EST'), destinationId: asAirportId('APT_WST'), fareCents: 28_000 },
      { kind: 'UpsertService', serviceId: asServiceId('SVC_A_CW'), originId: asAirportId('APT_CEN'), destinationId: asAirportId('APT_WST'), fareCents: 16_000 },
      {
        kind: 'UpsertThroughService',
        throughServiceId: asThroughServiceId('TS_A_WCE'),
        legServiceIds: [asServiceId('SVC_A_WC'), asServiceId('SVC_A_CE')],
        fareCents: 31_000,
      },
      {
        kind: 'SetAircraftSchedule',
        aircraft: { batchRef: 'a1' },
        revision: {
          revisionId: asRevisionId('REV_A1_W0'),
          effectiveFromMinute: 0,
          rotations: [
            {
              rotationId: asRotationId('ROT_A1_WED'),
              aircraft: { batchRef: 'a1' },
              departureMinuteOfWeek: 3_600,
              legs: [
                { legId: 'L1', serviceId: asServiceId('SVC_A_WC'), dwellAfterArrivalMinutes: 60 },
                { legId: 'L2', serviceId: asServiceId('SVC_A_CE'), dwellAfterArrivalMinutes: 60 },
                { legId: 'L3', serviceId: asServiceId('SVC_A_EW'), dwellAfterArrivalMinutes: 40 },
              ],
            },
            {
              rotationId: asRotationId('ROT_A1_SUN'),
              aircraft: { batchRef: 'a1' },
              departureMinuteOfWeek: 9_900, // Sunday 21:00 UTC => L1 arrives 10,040 (Week 0), L2 & L3 arrive in Week 1!
              legs: [
                { legId: 'L1', serviceId: asServiceId('SVC_A_WC'), dwellAfterArrivalMinutes: 60 },
                { legId: 'L2', serviceId: asServiceId('SVC_A_CE'), dwellAfterArrivalMinutes: 60 },
                { legId: 'L3', serviceId: asServiceId('SVC_A_EW'), dwellAfterArrivalMinutes: 40 },
              ],
            },
          ],
        },
      },
      {
        kind: 'SetAircraftSchedule',
        aircraft: { batchRef: 'a2' },
        revision: {
          revisionId: asRevisionId('REV_A2_W0'),
          effectiveFromMinute: 0,
          rotations: [
            {
              rotationId: asRotationId('ROT_A2_TUE'),
              aircraft: { batchRef: 'a2' },
              departureMinuteOfWeek: 2_000,
              legs: [
                { legId: 'L1', serviceId: asServiceId('SVC_A_WC'), dwellAfterArrivalMinutes: 45 },
                { legId: 'L2', serviceId: asServiceId('SVC_A_CW'), dwellAfterArrivalMinutes: 45 },
              ],
            },
          ],
        },
      },
    ]);

    const week0BatchB = makeBatch('w0-b', AIRLINE_B, [
      { kind: 'BuyAircraft', ref: 'b1', typeId: asAircraftTypeId('AC_NB'), baseId: asAirportId('APT_EST') },
      { kind: 'UpsertService', serviceId: asServiceId('SVC_B_EW'), originId: asAirportId('APT_EST'), destinationId: asAirportId('APT_WST'), fareCents: 29_000 },
      { kind: 'UpsertService', serviceId: asServiceId('SVC_B_WE'), originId: asAirportId('APT_WST'), destinationId: asAirportId('APT_EST'), fareCents: 29_000 },
      {
        kind: 'SetAircraftSchedule',
        aircraft: { batchRef: 'b1' },
        revision: {
          revisionId: asRevisionId('REV_B1_W0'),
          effectiveFromMinute: 0,
          rotations: [
            {
              rotationId: asRotationId('ROT_B1_THU'),
              aircraft: { batchRef: 'b1' },
              departureMinuteOfWeek: 4_800,
              legs: [
                { legId: 'L1', serviceId: asServiceId('SVC_B_EW'), dwellAfterArrivalMinutes: 60 },
                { legId: 'L2', serviceId: asServiceId('SVC_B_WE'), dwellAfterArrivalMinutes: 60 },
              ],
            },
          ],
        },
      },
    ]);

    // Week 1 batches (submitted at minute 10,080):
    // - Retire AC_0002 effective 10,080 (same-minute newly staged retirement -> priority 50, opening-week Week 1 accounting!)
    // - Cancel SVC_A_CW effective 10,080 (no longer flown by AC_0002!)
    // - Future schedule revision on AC_0003 effective 20,160 (Week 2!)
    const week1BatchA = makeBatch('w1-a', AIRLINE_A, [
      { kind: 'RetireAircraft', aircraftId: asAircraftTypeId('AC_0002') as never, effectiveFromMinute: MINUTES_PER_WEEK },
      { kind: 'CancelService', serviceId: asServiceId('SVC_A_CW'), effectiveFromMinute: MINUTES_PER_WEEK },
    ]);

    const week1BatchB = makeBatch('w1-b', AIRLINE_B, [
      {
        kind: 'SetAircraftSchedule',
        aircraft: { aircraftId: asAircraftTypeId('AC_0003') as never },
        revision: {
          revisionId: asRevisionId('REV_B1_W2'),
          effectiveFromMinute: 2 * MINUTES_PER_WEEK,
          rotations: [
            {
              rotationId: asRotationId('ROT_B1_FRI'),
              aircraft: { aircraftId: asAircraftTypeId('AC_0003') as never },
              departureMinuteOfWeek: 6_200,
              legs: [
                { legId: 'L1', serviceId: asServiceId('SVC_B_EW'), dwellAfterArrivalMinutes: 60 },
                { legId: 'L2', serviceId: asServiceId('SVC_B_WE'), dwellAfterArrivalMinutes: 60 },
              ],
            },
          ],
        },
      },
    ]);

    return {
      initialState,
      week0Batches: [week0BatchA, week0BatchB],
      week1Batches: [week1BatchA, week1BatchB],
    };
  }

  it('satisfies exact chunk-size invariance (1 call vs sub-week chunks vs maxEvents=1), cross-week arrival attribution, and operational CASK disposal exclusion', () => {
    const { initialState, week0Batches, week1Batches } = createComplexScenario();
    const targetEndMinute = asSimMinute(3 * MINUTES_PER_WEEK); // 3 full weeks (30,240)

    // Pre-enqueue Week 0 batches at (0, 40) and Week 1 batches at (10080, 40) directly into eventQueue
    // so all three chunking strategies start from the EXACT same initial WorldState!
    let seededWorld = initialState;
    for (const b of week0Batches) {
      seededWorld = enqueueCommandBatch({ state: seededWorld, batch: b, atMinute: asSimMinute(0) });
    }
    for (const b of week1Batches) {
      seededWorld = enqueueCommandBatch({
        state: seededWorld,
        batch: b,
        atMinute: asSimMinute(MINUTES_PER_WEEK),
      });
    }

    // Strategy 1: Single advanceTo call across all 3 weeks
    const singleRun = advanceTo({
      state: seededWorld,
      catalog: TEST_CATALOG,
      targetMinute: targetEndMinute,
      targetPhase: EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING,
    });
    expect(singleRun.reachedTarget).toBe(true);
    expect(singleRun.weekReports).toHaveLength(3);
    expect(singleRun.batchOutcomes.every((o) => o.ok)).toBe(true);

    // Strategy 2: Arbitrary sub-week time chunks (including mid-flight Sunday-night minute 10,000!)
    const subTargets: readonly { readonly m: number; readonly p: (typeof EVENT_PRIORITY)[keyof typeof EVENT_PRIORITY] }[] = [
      { m: 0, p: EVENT_PRIORITY.DEMAND_AND_BOOKING },
      { m: 4_000, p: EVENT_PRIORITY.DEPARTURES },
      { m: 10_000, p: EVENT_PRIORITY.ARRIVALS_AND_GROUND_OCCUPANCY }, // mid-air on Sunday cross-week flight!
      { m: MINUTES_PER_WEEK, p: EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING },
      { m: MINUTES_PER_WEEK + 5_000, p: EVENT_PRIORITY.DEPARTURES },
      { m: 2 * MINUTES_PER_WEEK, p: EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING },
      { m: 3 * MINUTES_PER_WEEK, p: EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING },
    ];
    let chunkState = seededWorld;
    const chunkLedger: SimulationLedgerEntry[] = [];
    const chunkReports: WeekReport[] = [];
    for (const t of subTargets) {
      const step = advanceTo({
        state: chunkState,
        catalog: TEST_CATALOG,
        targetMinute: asSimMinute(t.m),
        targetPhase: t.p,
      });
      expect(step.reachedTarget).toBe(true);
      chunkState = step.state;
      chunkLedger.push(...step.ledgerEntries);
      chunkReports.push(...step.weekReports);
    }

    // Strategy 3: Single-event chunks (maxEvents: 1)
    let eventState = seededWorld;
    const eventLedger: SimulationLedgerEntry[] = [];
    const eventReports: WeekReport[] = [];
    let guardIterations = 0;
    while (guardIterations < 2_000) {
      guardIterations += 1;
      const step = advanceTo({
        state: eventState,
        catalog: TEST_CATALOG,
        targetMinute: targetEndMinute,
        targetPhase: EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING,
        maxEvents: 1,
      });
      eventState = step.state;
      eventLedger.push(...step.ledgerEntries);
      eventReports.push(...step.weekReports);
      if (step.reachedTarget) break;
    }

    const singleHash = computeWorldStateHash(singleRun.state);
    expect(computeWorldStateHash(chunkState)).toBe(singleHash);
    expect(computeWorldStateHash(eventState)).toBe(singleHash);
    expect(chunkLedger).toEqual(singleRun.ledgerEntries);
    expect(eventLedger).toEqual(singleRun.ledgerEntries);
    expect(chunkReports).toEqual(singleRun.weekReports);
    expect(eventReports).toEqual(singleRun.weekReports);

    // Verify retirement executed cleanly in Week 1, service discontinued, and future revision activated in Week 2
    expect(singleRun.state.fleet.AC_0002?.lifecycle).toBe('sold');
    expect(singleRun.state.services.SVC_A_CW?.lifecycle).toBe('discontinued');
    expect(singleRun.state.schedules.AC_0003?.activeRevision?.revisionId).toBe('REV_B1_W2');

    // Verify Week 1 report recorded disposalGainOrLossCents from AC_0002 retirement AND excluded it from operational CASK!
    const w1ReportA = singleRun.weekReports[1]?.airlines[AIRLINE_A];
    expect(w1ReportA).toBeDefined();
    if (w1ReportA) {
      expect(w1ReportA.disposalGainOrLossCents !== 0n).toBe(true);
      expect(w1ReportA.operationalCostCents).toBe(
        w1ReportA.legOperatingCostCents +
          w1ReportA.weeklyOverheadCents +
          w1ReportA.weeklyDepreciationCents,
      );
      expect(w1ReportA.netProfitCents).toBe(
        w1ReportA.operationalProfitCents + w1ReportA.disposalGainOrLossCents,
      );
      // Cross-week Sunday-night flight L2 & L3 arrived in Week 1 -> through passengers completed in Week 1!
      expect(w1ReportA.throughPassengers > 0n).toBe(true);
      expect(w1ReportA.completedOdTrips).toBe(
        w1ReportA.localPassengers + w1ReportA.throughPassengers + w1ReportA.transferPassengers,
      );
    }

    // Verify double-entry accounting equation holds for all airlines
    for (const airline of Object.values(singleRun.state.airlines)) {
      expect(verifyAccountingEquation(airline.ledger)).toBe(true);
    }
  });

  it('enforces atomic CommandBatch rollback, duplicate settlement protection, and distressed insolvency pause', () => {
    // 1. Atomic rollback inside advanceWeek when a batch fails mid-batch
    const init = createInitialWorldState({
      worldId: WORLD_ID,
      ownerId: 'player-1',
      name: 'Rollback & Insolvency World',
      seed: 'm1d-rollback-insolvency',
      catalogId: CATALOG_ID,
      catalogVersion: '1.0.0-m1d',
      airlines: [
        {
          id: AIRLINE_A,
          name: 'Thin Capital Air',
          isHuman: true,
          homeAirportId: asAirportId('APT_WST'),
          startingCashCents: 300_000n, // Below weekly overhead of 500,000c => goes insolvent at Week 0 close!
        },
      ],
    }).state;

    // Invalid batch: first command upserts service, second command buys aircraft with insufficient cash -> whole batch rolls back!
    const failingBatch = makeBatch('b-fail', AIRLINE_A, [
      { kind: 'UpsertService', serviceId: asServiceId('SVC_SHOULD_ROLLBACK'), originId: asAirportId('APT_WST'), destinationId: asAirportId('APT_CEN'), fareCents: 15_000 },
      { kind: 'BuyAircraft', ref: 'too-expensive', typeId: asAircraftTypeId('AC_NB'), baseId: asAirportId('APT_WST') },
    ]);

    const res = advanceWeek({
      state: init,
      catalog: TEST_CATALOG,
      commandBatches: [failingBatch],
    });

    expect(res.batchOutcomes).toHaveLength(1);
    expect(res.batchOutcomes[0]?.ok).toBe(false);
    expect(res.batchOutcomes[0]?.error?.code).toBe('INSUFFICIENT_CASH');
    // Rollback verified: SVC_SHOULD_ROLLBACK was NOT persisted, fleet still empty, RNG untouched!
    expect(res.state.services.SVC_SHOULD_ROLLBACK).toBeUndefined();
    expect(Object.keys(res.state.fleet)).toHaveLength(0);
    expect(res.state.rng).toEqual(init.rng);

    // Insolvency verified: cash = 300,000 - 500,000 = -200,000 => bankrupt + pausedForBankruptcy!
    expect(res.state.airlines[AIRLINE_A]?.ledger.cash).toBe(-200_000n);
    expect(res.state.airlines[AIRLINE_A]?.status).toBe('bankrupt');
    expect(res.state.pausedForBankruptcy).toBe(true);
    expect(res.stoppedByBankruptcy).toBe(true);
    expect(res.weekReport?.bankruptAirlineIds).toEqual([AIRLINE_A]);

    // 2. Duplicate settlement protection: re-injecting an already-settled overhead settlement ID produces 0 duplicate ledger entries!
    const dupRes = advanceTo({
      state: {
        ...res.state,
        pausedForBankruptcy: false,
        clock: { simMinute: asSimMinute(MINUTES_PER_WEEK), phase: EVENT_PRIORITY.ARRIVALS_AND_GROUND_OCCUPANCY, sequence: 999 },
        eventQueue: [
          {
            id: asEventId('dup-close-w0'),
            kind: 'accounting_close',
            simMinute: asSimMinute(MINUTES_PER_WEEK),
            priority: EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING,
            sequence: 1000,
            payload: { weekIndex: 0 },
          },
        ],
      },
      catalog: TEST_CATALOG,
      targetMinute: asSimMinute(MINUTES_PER_WEEK),
      targetPhase: EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING,
    });
    // Overhead settlementId `overhead:AIRLINE_A:w0` is already in settledIds => 0 ledger entries posted!
    expect(dupRes.ledgerEntries).toHaveLength(0);
    expect(dupRes.state.airlines[AIRLINE_A]?.ledger.cash).toBe(-200_000n);
  });
});
