import { describe, expect, it } from 'vitest';
import {
  CatalogBundleSchema,
  asAircraftId,
  asAircraftTypeId,
  asAirlineId,
  asAirportId,
  asBatchId,
  asCatalogId,
  asCommandId,
  asDistanceMeters,
  asRevisionId,
  asRotationId,
  asServiceId,
  asSimMinute,
  asWorldId,
  type CommandBatch,
  type CommandEnvelope,
} from '@airline-tycoon/shared';
import {
  advanceWeek,
  applyCommandBatch,
  computeEarliestUnfrozenTransitionMinute,
  computeWorldStateHash,
  createCatalogIndex,
  createInitialWorldState,
  deriveOccurrenceId,
  executeAircraftRetirementEvent,
  forecastCommandBatch,
  isOccurrenceBookableForAircraft,
  validateWorldStateInvariants,
  verifyAccountingEquation,
  type WorldState,
} from '../index.js';

const WORLD_ID = asWorldId('world-m1b-fleet');
const CATALOG_ID = asCatalogId('cat-m1b-fleet');
const PLAYER = asAirlineId('AIRLINE_PLAYER');

const catalogBundle = CatalogBundleSchema.parse({
  catalogId: CATALOG_ID,
  version: '1.0.0-fleet',
  provenance: 'synthetic-m1b-fleet',
  licenseId: 'PROJECT-SYNTHETIC',
  airports: [
    {
      id: 'APT_BASE',
      iataCode: 'BAS',
      icaoCode: 'KBAS',
      name: 'Base Hub',
      city: 'Base',
      country: 'Pacifica',
      region: 'NA',
      latitudeMicrodeg: 37000000,
      longitudeMicrodeg: -122000000,
      elevationMeters: 10,
      populationCatchment: 5_000_000,
      incomeIndexBps: 12_000,
      tourismIndexBps: 10_000,
      runwayCount: 3,
      longestRunwayMeters: 3800,
      runwayEfficiencyBps: 8500,
      capacityProvenance: 'estimated',
      capacitySourceVersion: 'v1',
      movementsPerHour: 102,
      movementsPer15Minutes: 34,
      departureFeeCents: 100_000,
      arrivalFeeCents: 100_000,
      utcOffsetMinutes: -480,
    },
    {
      id: 'APT_A',
      iataCode: 'AAA',
      icaoCode: 'KAAA',
      name: 'Alpha City',
      city: 'Alpha',
      country: 'Pacifica',
      region: 'NA',
      latitudeMicrodeg: 34000000,
      longitudeMicrodeg: -118000000,
      elevationMeters: 30,
      populationCatchment: 4_000_000,
      incomeIndexBps: 11_000,
      tourismIndexBps: 12_000,
      runwayCount: 2,
      longestRunwayMeters: 3400,
      runwayEfficiencyBps: 8500,
      capacityProvenance: 'estimated',
      capacitySourceVersion: 'v1',
      movementsPerHour: 68,
      movementsPer15Minutes: 23,
      departureFeeCents: 90_000,
      arrivalFeeCents: 90_000,
      utcOffsetMinutes: -480,
    },
    {
      id: 'APT_B',
      iataCode: 'BBB',
      icaoCode: 'KBBB',
      name: 'Bravo City',
      city: 'Bravo',
      country: 'Pacifica',
      region: 'NA',
      latitudeMicrodeg: 40000000,
      longitudeMicrodeg: -105000000,
      elevationMeters: 1600,
      populationCatchment: 3_000_000,
      incomeIndexBps: 11_500,
      tourismIndexBps: 11_000,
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
  ],
  aircraftTypes: [
    {
      id: 'AC_NB',
      modelCode: 'SYN-N180',
      manufacturer: 'AeroSynth',
      name: 'Narrowbody 180',
      economySeats: 180,
      rangeMeters: 6_000_000,
      cruiseKmh: 600, // 1,000,000m => 100m flight + 20m = 120m block!
      turnaroundMinutes: 40,
      fuelBurnKgPerKmMilli: 2500,
      fixedFuelKgMilli: 300_000,
      maintenanceCentsPerBlockHour: 180_000,
      crewCentsPerBlockHour: 130_000,
      purchasePriceCents: '4000000000', // $40m
      minRunwayLengthMeters: 2000,
    },
  ],
});

// Exact 1,000,000m on every pair => every leg block time is exact 120 minutes!
const catalog = createCatalogIndex(catalogBundle, {
  'APT_BASE:APT_A': asDistanceMeters(1_000_000),
  'APT_A:APT_BASE': asDistanceMeters(1_000_000),
  'APT_A:APT_B': asDistanceMeters(1_000_000),
  'APT_B:APT_A': asDistanceMeters(1_000_000),
  'APT_BASE:APT_B': asDistanceMeters(1_000_000),
  'APT_B:APT_BASE': asDistanceMeters(1_000_000),
});

function makeBatch(id: string, commands: CommandEnvelope['command'][], version = 0): CommandBatch {
  return {
    id: asBatchId(id),
    commands: commands.map((command, idx) => ({
      id: asCommandId(`${id}-c${String(idx)}`),
      worldId: WORLD_ID,
      airlineId: PLAYER,
      expectedVersion: version,
      command,
    })),
  };
}

function createWorldWithServices(): WorldState {
  const initial = createInitialWorldState({
    worldId: WORLD_ID,
    ownerId: 'player-1',
    name: 'Fleet Test World',
    seed: 'm1b-fleet-seed',
    catalogId: CATALOG_ID,
    catalogVersion: '1.0.0-fleet',
    airlines: [
      { id: PLAYER, name: 'Pacific Star', isHuman: true, homeAirportId: asAirportId('APT_BASE') },
    ],
  }).state;

  const res = applyCommandBatch({
    state: initial,
    batch: makeBatch('b-services', [
      { kind: 'UpsertService', serviceId: asServiceId('S_BA'), originId: asAirportId('APT_BASE'), destinationId: asAirportId('APT_A'), fareCents: 15_000 },
      { kind: 'UpsertService', serviceId: asServiceId('S_AB'), originId: asAirportId('APT_A'), destinationId: asAirportId('APT_B'), fareCents: 15_000 },
      { kind: 'UpsertService', serviceId: asServiceId('S_BBASE'), originId: asAirportId('APT_B'), destinationId: asAirportId('APT_BASE'), fareCents: 15_000 },
      { kind: 'UpsertService', serviceId: asServiceId('S_ABASE'), originId: asAirportId('APT_A'), destinationId: asAirportId('APT_BASE'), fareCents: 15_000 },
      { kind: 'UpsertService', serviceId: asServiceId('S_BASEB'), originId: asAirportId('APT_BASE'), destinationId: asAirportId('APT_B'), fareCents: 15_000 },
    ]),
    catalog,
    nextBoundaryMinute: asSimMinute(0),
  });
  if (!res.ok) {
    throw new Error(`Failed to initialize services: ${res.error.message}`);
  }
  return res.state;
}

describe('M1-B circular multi-leg timetables, wrapped maintenance, and atomic batch rollback', () => {
  it('packs multi-route triangle + shuttle rotations across week wrap and materializes stable cross-week OccurrenceIds', () => {
    const state = createWorldWithServices();

    // Buy aircraft via batchRef and assign 2 rotations:
    // 1. Triangle BASE -> A -> B -> BASE starting Monday 06:00 (360)
    // 2. Wrapped Sunday night shuttle BASE -> A -> BASE starting Sunday 20:00 (9,840):
    //    L1: 9840 -> 9960 (at A), dwell 60 -> L2: 10020 -> 10140 (crosses week boundary 10080 into Monday 01:00!),
    //    final dwell 40 -> ends at 10180 (ring minute 100).
    //    Notice wrapped gap at BASE from 100 to 360 is only 260m, while gap from triangle end to Sunday 9840 is > 8000m (>= 420m)!
    const res = applyCommandBatch({
      state,
      batch: makeBatch('b-triangle-wrap', [
        { kind: 'BuyAircraft', ref: 'plane1', typeId: asAircraftTypeId('AC_NB'), baseId: asAirportId('APT_BASE') },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'plane1' },
          revision: {
            revisionId: asRevisionId('REV_1'),
            effectiveFromMinute: 0,
            rotations: [
              {
                rotationId: asRotationId('ROT_TRI'),
                aircraft: { batchRef: 'plane1' },
                departureMinuteOfWeek: 360,
                legs: [
                  { legId: 'L1', serviceId: asServiceId('S_BA'), dwellAfterArrivalMinutes: 45 },
                  { legId: 'L2', serviceId: asServiceId('S_AB'), dwellAfterArrivalMinutes: 50 },
                  { legId: 'L3', serviceId: asServiceId('S_BBASE'), dwellAfterArrivalMinutes: 40 },
                ],
              },
              {
                rotationId: asRotationId('ROT_WRAP'),
                aircraft: { batchRef: 'plane1' },
                departureMinuteOfWeek: 9_840,
                legs: [
                  { legId: 'W1', serviceId: asServiceId('S_BA'), dwellAfterArrivalMinutes: 60 },
                  { legId: 'W2', serviceId: asServiceId('S_ABASE'), dwellAfterArrivalMinutes: 40 },
                ],
              },
            ],
          },
        },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;

    // Verify batchRef was resolved to deterministic AC_0001 before persistence
    const schedCmd = res.resolvedCommands[1]?.command;
    expect(schedCmd?.kind).toBe('SetAircraftSchedule');
    if (schedCmd?.kind === 'SetAircraftSchedule') {
      expect(schedCmd.aircraft).toEqual({ aircraftId: 'AC_0001' });
      expect(schedCmd.revision.rotations[0]?.aircraft).toEqual({ aircraftId: 'AC_0001' });
    }

    // Cross-week leg W2 in week 0 departs at 10,020 and lands at 10,140 (in week 1),
    // with OccurrenceId pinned to rotation start week 0!
    const crossWeekId = deriveOccurrenceId(asRevisionId('REV_1'), asRotationId('ROT_WRAP'), 'W2', 0);
    const crossWeekOcc = res.state.occurrences[crossWeekId];
    expect(crossWeekOcc).toBeDefined();
    expect(crossWeekOcc?.departureMinute).toBe(10_020);
    expect(crossWeekOcc?.arrivalMinute).toBe(10_140);
  });

  it('enforces exact 420-minute base maintenance (excluding turnaround), ring overlap, wrap continuity, and full rollback on failure', () => {
    const state = createWorldWithServices();
    const hashBefore = computeWorldStateHash(state);

    // Build a dense ring of 29 back-to-back BASE <-> A shuttles:
    // Each shuttle: L1 (120m + 40m dwell) + L2 (120m + 40m dwell) = 320m occupancy.
    // Wait: 30 shuttles * 320m = 9,600m => remaining free gap = 10,080 - 9,600 = 480m!
    // If we add one slightly longer outstation dwell at A (+61m => 9,661m total),
    // the ONLY base idle gap (across Sunday->Monday wrap!) becomes 10,080 - 9,661 = 419m (< 420m) => FAILS MAINTENANCE_WINDOW!
    // Whereas +60m outstation dwell => 10,080 - 9,660 = 420m base idle => SUCCEEDS!
    const makeDenseRotations = (extraOutstationDwell: number) =>
      Array.from({ length: 30 }, (_, idx) => ({
        rotationId: asRotationId(`R_${String(idx)}`),
        aircraft: { batchRef: 'p1' } as const,
        departureMinuteOfWeek: idx * 320 + (idx > 0 ? extraOutstationDwell : 0),
        legs: [
          {
            legId: 'L1',
            serviceId: asServiceId('S_BA'),
            dwellAfterArrivalMinutes: 40 + (idx === 0 ? extraOutstationDwell : 0),
          },
          { legId: 'L2', serviceId: asServiceId('S_ABASE'), dwellAfterArrivalMinutes: 40 },
        ],
      }));

    // 419m wrapped base idle => FAILS with MAINTENANCE_WINDOW and leaves WorldState hash 100% unchanged!
    const fail419 = applyCommandBatch({
      state,
      batch: makeBatch('b-maint-419', [
        { kind: 'BuyAircraft', ref: 'p1', typeId: asAircraftTypeId('AC_NB'), baseId: asAirportId('APT_BASE') },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'p1' },
          revision: {
            revisionId: asRevisionId('REV_419'),
            effectiveFromMinute: 0,
            rotations: makeDenseRotations(61),
          },
        },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(fail419.ok).toBe(false);
    if (!fail419.ok) {
      expect(fail419.error.code).toBe('MAINTENANCE_WINDOW');
    }
    // Atomic rollback invariant: cash, fleet, schedule, and RNG hash unchanged!
    expect(computeWorldStateHash(state)).toBe(hashBefore);
    expect(Object.keys(state.fleet)).toHaveLength(0);

    // 420m wrapped base idle => SUCCEEDS!
    const ok420 = applyCommandBatch({
      state,
      batch: makeBatch('b-maint-420', [
        { kind: 'BuyAircraft', ref: 'p1', typeId: asAircraftTypeId('AC_NB'), baseId: asAirportId('APT_BASE') },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'p1' },
          revision: {
            revisionId: asRevisionId('REV_420'),
            effectiveFromMinute: 0,
            rotations: makeDenseRotations(60),
          },
        },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(ok420.ok).toBe(true);

    // Wrapped ring overlap across 10,080 => FAILS with AIRCRAFT_BUSY
    const failWrapOverlap = applyCommandBatch({
      state,
      batch: makeBatch('b-wrap-overlap', [
        { kind: 'BuyAircraft', ref: 'p1', typeId: asAircraftTypeId('AC_NB'), baseId: asAirportId('APT_BASE') },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'p1' },
          revision: {
            revisionId: asRevisionId('REV_OVERLAP'),
            effectiveFromMinute: 0,
            rotations: [
              {
                rotationId: asRotationId('EARLY'),
                aircraft: { batchRef: 'p1' },
                departureMinuteOfWeek: 50,
                legs: [
                  { legId: 'L1', serviceId: asServiceId('S_BA'), dwellAfterArrivalMinutes: 40 },
                  { legId: 'L2', serviceId: asServiceId('S_ABASE'), dwellAfterArrivalMinutes: 40 },
                ],
              },
              {
                rotationId: asRotationId('LATE_WRAP'),
                aircraft: { batchRef: 'p1' },
                departureMinuteOfWeek: 9_900, // 9,900 + 320 = 10,220 => wraps to 140 > 50!
                legs: [
                  { legId: 'L1', serviceId: asServiceId('S_BA'), dwellAfterArrivalMinutes: 40 },
                  { legId: 'L2', serviceId: asServiceId('S_ABASE'), dwellAfterArrivalMinutes: 40 },
                ],
              },
            ],
          },
        },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(failWrapOverlap.ok).toBe(false);
    if (!failWrapOverlap.ok) {
      expect(failWrapOverlap.error.code).toBe('AIRCRAFT_BUSY');
    }

    // Final dwell < turnaroundMinutes (39 < 40) => FAILS
    const failFinalDwell = applyCommandBatch({
      state,
      batch: makeBatch('b-final-dwell', [
        { kind: 'BuyAircraft', ref: 'p1', typeId: asAircraftTypeId('AC_NB'), baseId: asAirportId('APT_BASE') },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'p1' },
          revision: {
            revisionId: asRevisionId('REV_DWELL'),
            effectiveFromMinute: 0,
            rotations: [
              {
                rotationId: asRotationId('R1'),
                aircraft: { batchRef: 'p1' },
                departureMinuteOfWeek: 100,
                legs: [
                  { legId: 'L1', serviceId: asServiceId('S_BA'), dwellAfterArrivalMinutes: 40 },
                  { legId: 'L2', serviceId: asServiceId('S_ABASE'), dwellAfterArrivalMinutes: 39 },
                ],
              },
            ],
          },
        },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(failFinalDwell.ok).toBe(false);
    if (!failFinalDwell.ok) {
      expect(failFinalDwell.error.details?.reason).toBe('TURNAROUND_TOO_SHORT');
    }

    // Wrap location discontinuity (ends at APT_A, starts at APT_BASE) => FAILS with SCHEDULE_TRANSITION
    const failDiscont = applyCommandBatch({
      state,
      batch: makeBatch('b-discont', [
        { kind: 'BuyAircraft', ref: 'p1', typeId: asAircraftTypeId('AC_NB'), baseId: asAirportId('APT_BASE') },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'p1' },
          revision: {
            revisionId: asRevisionId('REV_DISC'),
            effectiveFromMinute: 0,
            rotations: [
              {
                rotationId: asRotationId('ONE_WAY'),
                aircraft: { batchRef: 'p1' },
                departureMinuteOfWeek: 100,
                legs: [{ legId: 'L1', serviceId: asServiceId('S_BA'), dwellAfterArrivalMinutes: 500 }],
              },
            ],
          },
        },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(failDiscont.ok).toBe(false);
    if (!failDiscont.ok) {
      expect(failDiscont.error.code).toBe('SCHEDULE_TRANSITION');
    }
  });
});

describe('M1-B SellAircraft, idle/outstation RetireAircraft, replay idempotency, and frozen Monday retirement', () => {
  it('handles immediate SellAircraft vs idle RetireAircraft without arrival and credits sale proceeds exactly once on replay', () => {
    let state = createWorldWithServices();

    const bought = applyCommandBatch({
      state,
      batch: makeBatch('b-buy-2', [
        { kind: 'BuyAircraft', ref: 'p1', typeId: asAircraftTypeId('AC_NB'), baseId: asAirportId('APT_BASE') },
        { kind: 'BuyAircraft', ref: 'p2', typeId: asAircraftTypeId('AC_NB'), baseId: asAirportId('APT_BASE') },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(bought.ok).toBe(true);
    if (!bought.ok) return;
    state = bought.state;

    // Immediate SellAircraft on unassigned idle AC_0001 at maintenance base succeeds at 80% of $40m = $32m
    const sold = applyCommandBatch({
      state,
      batch: makeBatch('b-sell-1', [{ kind: 'SellAircraft', aircraftId: asAircraftId('AC_0001') }]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(sold.ok).toBe(true);
    if (!sold.ok) return;
    state = sold.state;
    expect(state.fleet['AC_0001']?.lifecycle).toBe('sold');
    const airlineAfterSell = state.airlines[PLAYER];
    expect(airlineAfterSell).toBeDefined();
    if (!airlineAfterSell) return;
    expect(verifyAccountingEquation(airlineAfterSell.ledger)).toBe(true);

    // Idle aircraft AC_0002 with ground occupancy until minute 250 retired at effectiveFromMinute = 100 (no future arrival!)
    const ac2 = state.fleet['AC_0002'];
    expect(ac2).toBeDefined();
    if (!ac2) return;
    state = {
      ...state,
      fleet: {
        ...state.fleet,
        AC_0002: {
          ...ac2,
          groundOccupancyUntilMinute: asSimMinute(250),
        },
      },
    };

    const retiredIdle = applyCommandBatch({
      state,
      batch: makeBatch('b-retire-idle', [
        { kind: 'RetireAircraft', aircraftId: asAircraftId('AC_0002'), effectiveFromMinute: 100 },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(100),
    });
    expect(retiredIdle.ok).toBe(true);
    if (!retiredIdle.ok) return;

    const retireEv = retiredIdle.retirementEvents[0];
    expect(retireEv).toBeDefined();
    // Scheduled at max(effectiveFromMinute=100, groundOccupancyUntilMinute=250) = 250!
    expect(retireEv?.simMinute).toBe(250);
    if (!retireEv) return;

    // Execute retirement event once at minute 250 -> credits sale proceeds
    const exec1 = executeAircraftRetirementEvent({
      state: retiredIdle.state,
      event: retireEv,
    });
    expect(exec1.ok).toBe(true);
    if (!exec1.ok) return;
    expect(exec1.value.skippedDuplicate).toBe(false);
    expect(exec1.value.state.fleet['AC_0002']?.lifecycle).toBe('sold');
    const airlineAfterExec1 = exec1.value.state.airlines[PLAYER];
    expect(airlineAfterExec1).toBeDefined();
    if (!airlineAfterExec1) return;
    const cashAfterFirst = airlineAfterExec1.ledger.cash;
    expect(verifyAccountingEquation(airlineAfterExec1.ledger)).toBe(true);

    // Replay same retirement event -> idempotent no-op, cannot pay twice!
    const execReplay = executeAircraftRetirementEvent({
      state: exec1.value.state,
      event: retireEv,
    });
    expect(execReplay.ok).toBe(true);
    if (execReplay.ok) {
      expect(execReplay.value.skippedDuplicate).toBe(true);
      expect(execReplay.value.ledgerEntries).toHaveLength(0);
      expect(execReplay.value.state.airlines[PLAYER]?.ledger.cash).toBe(cashAfterFirst);
    }
  });

  it('rejects outstation retirement unless a feasible return leg to maintenance base is staged', () => {
    let state = createWorldWithServices();
    const bought = applyCommandBatch({
      state,
      batch: makeBatch('b-buy-out', [
        { kind: 'BuyAircraft', ref: 'p1', typeId: asAircraftTypeId('AC_NB'), baseId: asAirportId('APT_BASE') },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(bought.ok).toBe(true);
    if (!bought.ok) return;

    const boughtAc1 = bought.state.fleet['AC_0001'];
    expect(boughtAc1).toBeDefined();
    if (!boughtAc1) return;

    // Place AC_0001 at outstation APT_A (maintenanceBase remains APT_BASE)
    state = {
      ...bought.state,
      fleet: {
        ...bought.state.fleet,
        AC_0001: {
          ...boughtAc1,
          currentAirportId: asAirportId('APT_A'),
        },
      },
    };

    // 1. Standalone SellAircraft at outstation => REJECTED
    const sellOut = applyCommandBatch({
      state,
      batch: makeBatch('b-sell-out', [{ kind: 'SellAircraft', aircraftId: asAircraftId('AC_0001') }]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(sellOut.ok).toBe(false);

    // 2. Standalone RetireAircraft at outstation => REJECTED (SCHEDULE_TRANSITION)
    const retireOut = applyCommandBatch({
      state,
      batch: makeBatch('b-retire-out', [
        { kind: 'RetireAircraft', aircraftId: asAircraftId('AC_0001'), effectiveFromMinute: 0 },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(retireOut.ok).toBe(false);
    if (!retireOut.ok) {
      expect(retireOut.error.code).toBe('SCHEDULE_TRANSITION');
    }

    // 3. Staged nonperiodic return flight APT_A -> APT_BASE at minute 0 (departs 60, lands 180, reserved dwell 75 => 255)
    //    followed by RetireAircraft at minute 200 => SUCCEEDS and schedules retirement at max(200, 180+75) = 255!
    const retireWithReturn = applyCommandBatch({
      state,
      batch: makeBatch('b-retire-return', [
        {
          kind: 'SetAircraftSchedule',
          aircraft: { aircraftId: asAircraftId('AC_0001') },
          revision: {
            revisionId: asRevisionId('REV_RETURN_HOME'),
            effectiveFromMinute: 0,
            rotations: [
              {
                rotationId: asRotationId('ROT_HOME'),
                aircraft: { aircraftId: asAircraftId('AC_0001') },
                departureMinuteOfWeek: 60,
                legs: [
                  { legId: 'HOME_LEG', serviceId: asServiceId('S_ABASE'), dwellAfterArrivalMinutes: 75 },
                ],
              },
            ],
          },
        },
        {
          kind: 'RetireAircraft',
          aircraftId: asAircraftId('AC_0001'),
          effectiveFromMinute: 200,
        },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(retireWithReturn.ok).toBe(true);
    if (retireWithReturn.ok) {
      expect(retireWithReturn.retirementEvents[0]?.simMinute).toBe(255);
    }
  });

  it('preserves early-Monday next-week frozen bookings across staged future revisions and retirement without perpetual lock', () => {
    let state = createWorldWithServices();

    // Schedule AC_0001 with Monday morning shuttle (dep 360 -> 480, dwell 40 -> 520 -> 640, dwell 40 => safe at 680)
    // and Wednesday shuttle (dep 3240).
    const setup = applyCommandBatch({
      state,
      batch: makeBatch('b-frozen-setup', [
        { kind: 'BuyAircraft', ref: 'p1', typeId: asAircraftTypeId('AC_NB'), baseId: asAirportId('APT_BASE') },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'p1' },
          revision: {
            revisionId: asRevisionId('REV_INIT'),
            effectiveFromMinute: 0,
            rotations: [
              {
                rotationId: asRotationId('MON_ROT'),
                aircraft: { batchRef: 'p1' },
                departureMinuteOfWeek: 360,
                legs: [
                  { legId: 'M1', serviceId: asServiceId('S_BA'), dwellAfterArrivalMinutes: 40 },
                  { legId: 'M2', serviceId: asServiceId('S_ABASE'), dwellAfterArrivalMinutes: 40 },
                ],
              },
              {
                rotationId: asRotationId('WED_ROT'),
                aircraft: { batchRef: 'p1' },
                departureMinuteOfWeek: 3_240,
                legs: [
                  { legId: 'W1', serviceId: asServiceId('S_BA'), dwellAfterArrivalMinutes: 40 },
                  { legId: 'W2', serviceId: asServiceId('S_ABASE'), dwellAfterArrivalMinutes: 40 },
                ],
              },
            ],
          },
        },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(setup.ok).toBe(true);
    if (!setup.ok) return;
    state = setup.state;

    // Simulate next-week early-Monday frozen booking on week 1 MON_ROT (10,080 + 360 = 10,440 .. 10,720, safe at 10,760)!
    const w1M1Id = deriveOccurrenceId(asRevisionId('REV_INIT'), asRotationId('MON_ROT'), 'M1', 1);
    const w1M2Id = deriveOccurrenceId(asRevisionId('REV_INIT'), asRotationId('MON_ROT'), 'M2', 1);
    const occM1 = state.occurrences[w1M1Id];
    const occM2 = state.occurrences[w1M2Id];
    expect(occM1).toBeDefined();
    expect(occM2).toBeDefined();
    if (!occM1 || !occM2) return;
    state = {
      ...state,
      occurrences: {
        ...state.occurrences,
        [w1M1Id]: { ...occM1, frozen: true, reservedSeats: 95 },
        [w1M2Id]: { ...occM2, frozen: true, reservedSeats: 80 },
      },
    };

    // Advance boundary to Week 1 (10,080): computeEarliestUnfrozenTransitionMinute reports 10,760 at APT_BASE!
    const transitionInfo = computeEarliestUnfrozenTransitionMinute({
      state,
      aircraftId: asAircraftId('AC_0001'),
      nextBoundaryMinute: asSimMinute(10_080),
      catalog,
    });
    expect(transitionInfo.earliestEffectiveMinute).toBe(10_760);
    expect(transitionInfo.airportAtEarliestMinute).toBe('APT_BASE');

    // Trying to stage a new revision BEFORE frozen Monday completes (at 10,080 < 10,760) is rejected!
    const tooEarlyRev = applyCommandBatch({
      state,
      batch: makeBatch('b-too-early-rev', [
        {
          kind: 'SetAircraftSchedule',
          aircraft: { aircraftId: asAircraftId('AC_0001') },
          revision: {
            revisionId: asRevisionId('REV_EARLY_BAD'),
            effectiveFromMinute: 10_080,
            rotations: [
              {
                rotationId: asRotationId('NEW_B'),
                aircraft: { aircraftId: asAircraftId('AC_0001') },
                departureMinuteOfWeek: 1_500,
                legs: [
                  { legId: 'B1', serviceId: asServiceId('S_BASEB'), dwellAfterArrivalMinutes: 40 },
                  { legId: 'B2', serviceId: asServiceId('S_BBASE'), dwellAfterArrivalMinutes: 40 },
                ],
              },
            ],
          },
        },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(10_080),
    });
    expect(tooEarlyRev.ok).toBe(false);

    // Staging a new revision at 10,760 (switching to APT_BASE <-> APT_B on Thursdays) + RetireAircraft at Week 2 (20,160)
    // SUCCEEDS without perpetual lock, preserving frozen Monday occurrences & reservedSeats verbatim!
    const revAndRetire = applyCommandBatch({
      state,
      batch: makeBatch('b-rev-then-retire', [
        {
          kind: 'SetAircraftSchedule',
          aircraft: { aircraftId: asAircraftId('AC_0001') },
          revision: {
            revisionId: asRevisionId('REV_AFTER_FROZEN'),
            effectiveFromMinute: 10_760,
            rotations: [
              {
                rotationId: asRotationId('THU_B'),
                aircraft: { aircraftId: asAircraftId('AC_0001') },
                departureMinuteOfWeek: 4_500,
                legs: [
                  { legId: 'B1', serviceId: asServiceId('S_BASEB'), dwellAfterArrivalMinutes: 40 },
                  { legId: 'B2', serviceId: asServiceId('S_BBASE'), dwellAfterArrivalMinutes: 40 },
                ],
              },
            ],
          },
        },
        {
          kind: 'RetireAircraft',
          aircraftId: asAircraftId('AC_0001'),
          effectiveFromMinute: 20_160,
        },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(10_080),
    });
    expect(revAndRetire.ok).toBe(true);
    if (revAndRetire.ok) {
      // Frozen Monday occurrences and seat counts preserved untouched!
      expect(revAndRetire.state.occurrences[w1M1Id]?.reservedSeats).toBe(95);
      expect(revAndRetire.state.occurrences[w1M2Id]?.reservedSeats).toBe(80);
      // Unfrozen Wednesday rotation from REV_INIT was superseded by REV_AFTER_FROZEN!
      const supersededWedId = deriveOccurrenceId(asRevisionId('REV_INIT'), asRotationId('WED_ROT'), 'W1', 1);
      expect(revAndRetire.state.occurrences[supersededWedId]).toBeUndefined();
      // Retirement scheduled cleanly at 20,160 and post-cutoff departures blocked from booking!
      expect(revAndRetire.retirementEvents[0]?.simMinute).toBe(20_160);
      const retiredAc = revAndRetire.state.fleet['AC_0001'];
      expect(retiredAc).toBeDefined();
      if (retiredAc) {
        expect(isOccurrenceBookableForAircraft(retiredAc, asSimMinute(14_580))).toBe(true);
        expect(isOccurrenceBookableForAircraft(retiredAc, asSimMinute(20_160))).toBe(false);
      }
    }
  });

  it('RT-1 (ADR 0015): bypasses >= 420m weekly base maintenance in clockMode="realtime" (Continuous Line Maintenance) while retaining turnaround, overlap, and airport continuity invariants', () => {
    const legacyWeeklyState = createWorldWithServices();
    const realtimeState: WorldState = {
      ...legacyWeeklyState,
      settings: {
        ...legacyWeeklyState.settings,
        clockMode: 'realtime',
      },
    };

    // 7/7 daily schedule where each day runs 4 back-to-back BASE <-> A shuttles + 100m outstation dwell:
    // Per day: 4 * 320m + 100m = 1,380m (23h 00m) occupied, leaving only 60m/day base idle (< 420m!).
    const build7x23hRotations = (finalTurnaroundDwell = 40) =>
      Array.from({ length: 7 }, (_, day) => ({
        rotationId: asRotationId(`RT1_D${String(day + 1)}`),
        aircraft: { batchRef: 'rt1_p1' } as const,
        departureMinuteOfWeek: day * 1_440,
        legs: [
          { legId: 'L1', serviceId: asServiceId('S_BA'), dwellAfterArrivalMinutes: 140 },
          { legId: 'L2', serviceId: asServiceId('S_ABASE'), dwellAfterArrivalMinutes: 40 },
          { legId: 'L3', serviceId: asServiceId('S_BA'), dwellAfterArrivalMinutes: 40 },
          { legId: 'L4', serviceId: asServiceId('S_ABASE'), dwellAfterArrivalMinutes: 40 },
          { legId: 'L5', serviceId: asServiceId('S_BA'), dwellAfterArrivalMinutes: 40 },
          { legId: 'L6', serviceId: asServiceId('S_ABASE'), dwellAfterArrivalMinutes: 40 },
          { legId: 'L7', serviceId: asServiceId('S_BA'), dwellAfterArrivalMinutes: 40 },
          {
            legId: 'L8',
            serviceId: asServiceId('S_ABASE'),
            dwellAfterArrivalMinutes: finalTurnaroundDwell,
          },
        ],
      }));

    const highUtilBatch = makeBatch('b-rt1-7x23h', [
      {
        kind: 'BuyAircraft',
        ref: 'rt1_p1',
        typeId: asAircraftTypeId('AC_NB'),
        baseId: asAirportId('APT_BASE'),
      },
      {
        kind: 'SetAircraftSchedule',
        aircraft: { batchRef: 'rt1_p1' },
        revision: {
          revisionId: asRevisionId('REV_RT1_7X23H'),
          effectiveFromMinute: 0,
          rotations: build7x23hRotations(40),
        },
      },
    ]);

    // 1. Legacy weekly world rejects 60m max base idle with MAINTENANCE_WINDOW
    const weeklyRes = applyCommandBatch({
      state: legacyWeeklyState,
      batch: highUtilBatch,
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(weeklyRes.ok).toBe(false);
    if (!weeklyRes.ok) {
      expect(weeklyRes.error.code).toBe('MAINTENANCE_WINDOW');
    }

    // 2. Realtime world accepts the exact 7/7 high-utilization schedule across forecast, command application, invariants, and step execution
    const forecastRes = forecastCommandBatch({
      state: realtimeState,
      airlineId: PLAYER,
      batch: highUtilBatch,
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(forecastRes.valid).toBe(true);
    expect(forecastRes.conflicts).toHaveLength(0);

    const realtimeRes = applyCommandBatch({
      state: realtimeState,
      batch: highUtilBatch,
      catalog,
      nextBoundaryMinute: asSimMinute(0),
      materializeOccurrences: true,
    });
    expect(realtimeRes.ok).toBe(true);
    if (realtimeRes.ok) {
      expect(validateWorldStateInvariants({ state: realtimeRes.state, catalog }).ok).toBe(true);
      const stepped = advanceWeek({ state: realtimeRes.state, catalog });
      expect(validateWorldStateInvariants({ state: stepped.state, catalog }).ok).toBe(true);
    }

    // 3. Realtime world STILL rejects < minTurnaroundMinutes (39m < 40m turnaround)
    const shortTurnRes = applyCommandBatch({
      state: realtimeState,
      batch: makeBatch('b-rt1-short-turn', [
        {
          kind: 'BuyAircraft',
          ref: 'rt1_p1',
          typeId: asAircraftTypeId('AC_NB'),
          baseId: asAirportId('APT_BASE'),
        },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'rt1_p1' },
          revision: {
            revisionId: asRevisionId('REV_RT1_SHORT_TURN'),
            effectiveFromMinute: 0,
            rotations: build7x23hRotations(39),
          },
        },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(shortTurnRes.ok).toBe(false);
    if (!shortTurnRes.ok) {
      expect(shortTurnRes.error.code).toBe('INVALID_INPUT');
    }

    // 4. Realtime world STILL rejects overlapping rotations (110m extra dwell pushes Day 1 past 1,440m into Day 2's 1,440m departure)
    const overlapRes = applyCommandBatch({
      state: realtimeState,
      batch: makeBatch('b-rt1-overlap', [
        {
          kind: 'BuyAircraft',
          ref: 'rt1_p1',
          typeId: asAircraftTypeId('AC_NB'),
          baseId: asAirportId('APT_BASE'),
        },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'rt1_p1' },
          revision: {
            revisionId: asRevisionId('REV_RT1_OVERLAP'),
            effectiveFromMinute: 0,
            rotations: build7x23hRotations(110),
          },
        },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(overlapRes.ok).toBe(false);
    if (!overlapRes.ok) {
      expect(overlapRes.error.code).toBe('AIRCRAFT_BUSY');
    }

    // 5. Realtime world STILL rejects broken circular airport continuity (ending at APT_A while next day departs APT_BASE)
    const brokenContinuityRes = applyCommandBatch({
      state: realtimeState,
      batch: makeBatch('b-rt1-discont', [
        {
          kind: 'BuyAircraft',
          ref: 'rt1_p1',
          typeId: asAircraftTypeId('AC_NB'),
          baseId: asAirportId('APT_BASE'),
        },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'rt1_p1' },
          revision: {
            revisionId: asRevisionId('REV_RT1_DISCONT'),
            effectiveFromMinute: 0,
            rotations: [
              {
                rotationId: asRotationId('RT1_ONEWAY_1'),
                aircraft: { batchRef: 'rt1_p1' },
                departureMinuteOfWeek: 0,
                legs: [{ legId: 'L1', serviceId: asServiceId('S_BA'), dwellAfterArrivalMinutes: 40 }],
              },
              {
                rotationId: asRotationId('RT1_ONEWAY_2'),
                aircraft: { batchRef: 'rt1_p1' },
                departureMinuteOfWeek: 1_440,
                legs: [{ legId: 'L1', serviceId: asServiceId('S_BA'), dwellAfterArrivalMinutes: 40 }],
              },
            ],
          },
        },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(brokenContinuityRes.ok).toBe(false);
    if (!brokenContinuityRes.ok) {
      expect(brokenContinuityRes.error.code).toBe('SCHEDULE_TRANSITION');
    }
  });
});
