import { describe, expect, it } from 'vitest';
import {
  CatalogBundleSchema,
  asAircraftTypeId,
  asAirlineId,
  asAirportId,
  asBatchId,
  asCatalogId,
  asCommandId,
  asDistanceMeters,
  asFlightLineId,
  asServiceId,
  asSimMinute,
  asThroughServiceId,
  asWorldId,
  type CommandBatch,
} from '@airline-tycoon/shared';
import {
  applyCommandBatch,
  computeWorldStateHash,
  createCatalogIndex,
  createInitialWorldState,
  deserializeWorldStateFromJson,
  projectWorldStateForActor,
  serializeWorldStateToJson,
  validateWorldStateInvariants,
} from '../index.js';

const WORLD_ID = asWorldId('world-p116-flight-lines');
const CATALOG_ID = asCatalogId('cat-p116-flight-lines');
const PLAYER = asAirlineId('AIRLINE_PLAYER');
const RIVAL = asAirlineId('AIRLINE_RIVAL');

const catalogBundle = CatalogBundleSchema.parse({
  catalogId: CATALOG_ID,
  version: '1.0.0-p116',
  provenance: 'synthetic-p116',
  licenseId: 'PROJECT-SYNTHETIC',
  airports: [
    {
      id: 'APT_BASE',
      iataCode: 'BAS',
      icaoCode: 'KBAS',
      name: 'Base Hub',
      city: 'Base',
      country: 'US',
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
      id: 'APT_MID',
      iataCode: 'MID',
      icaoCode: 'KMID',
      name: 'Midway City',
      city: 'Midway',
      country: 'US',
      region: 'NA',
      latitudeMicrodeg: 35500000,
      longitudeMicrodeg: -120000000,
      elevationMeters: 20,
      populationCatchment: 3_000_000,
      incomeIndexBps: 11_000,
      tourismIndexBps: 10_000,
      runwayCount: 2,
      longestRunwayMeters: 3400,
      runwayEfficiencyBps: 8500,
      capacityProvenance: 'estimated',
      capacitySourceVersion: 'v1',
      movementsPerHour: 70,
      movementsPer15Minutes: 24,
      departureFeeCents: 90_000,
      arrivalFeeCents: 90_000,
      utcOffsetMinutes: -480,
    },
    {
      id: 'APT_FAR',
      iataCode: 'FAR',
      icaoCode: 'KFAR',
      name: 'Far Harbor',
      city: 'Far',
      country: 'US',
      region: 'NA',
      latitudeMicrodeg: 34000000,
      longitudeMicrodeg: -118000000,
      elevationMeters: 30,
      populationCatchment: 4_000_000,
      incomeIndexBps: 11_500,
      tourismIndexBps: 11_000,
      runwayCount: 2,
      longestRunwayMeters: 3500,
      runwayEfficiencyBps: 8500,
      capacityProvenance: 'estimated',
      capacitySourceVersion: 'v1',
      movementsPerHour: 76,
      movementsPer15Minutes: 26,
      departureFeeCents: 95_000,
      arrivalFeeCents: 95_000,
      utcOffsetMinutes: -480,
    },
  ],
  aircraftTypes: [
    {
      id: 'AC_NB',
      modelCode: 'SYN-N180',
      manufacturer: 'Aero',
      name: 'Narrowbody 180',
      economySeats: 180,
      rangeMeters: asDistanceMeters(5_500_000),
      cruiseKmh: 820,
      turnaroundMinutes: 45,
      fuelBurnKgPerKmMilli: 2600,
      fixedFuelKgMilli: 250_000,
      maintenanceCentsPerBlockHour: 150_000,
      crewCentsPerBlockHour: 120_000,
      purchasePriceCents: '4500000000',
      minRunwayLengthMeters: 1800,
    },
  ],
});

const catalog = createCatalogIndex(catalogBundle);

function makeWorld() {
  return createInitialWorldState({
    worldId: WORLD_ID,
    ownerId: 'local-player',
    name: 'Flight Line Test World',
    catalogId: CATALOG_ID,
    catalogVersion: '1.0.0-p116',
    seed: '1337',
    airlines: [
      { id: PLAYER, name: 'Player Air', isHuman: true, homeAirportId: asAirportId('APT_BASE') },
      { id: RIVAL, name: 'Rival Air', isHuman: false, homeAirportId: asAirportId('APT_FAR') },
    ],
  }).state;
}

describe('Flight Line commands, canonicalization, invariants, and isolation (ADR 0013)', () => {
  it('upserts, serializes/deserializes, validates, isolates to actor, and omits flightLines when deleted', () => {
    const initial = makeWorld();
    const initialHash = computeWorldStateHash(initial);

    // 3-stop symmetric chain: BAS -> MID -> FAR -> MID -> BAS (4 legs)
    const upsertBatch: CommandBatch = {
      id: asBatchId('BAT_FL_1'),
      commands: [
        {
          id: asCommandId('CMD_SVC_1'),
          worldId: WORLD_ID,
          airlineId: PLAYER,
          expectedVersion: initial.currentVersion,
          command: {
            kind: 'UpsertService',
            serviceId: asServiceId('SVC_FL01_1'),
            originId: asAirportId('APT_BASE'),
            destinationId: asAirportId('APT_MID'),
            fareCents: 18_000,
          },
        },
        {
          id: asCommandId('CMD_SVC_2'),
          worldId: WORLD_ID,
          airlineId: PLAYER,
          expectedVersion: initial.currentVersion,
          command: {
            kind: 'UpsertService',
            serviceId: asServiceId('SVC_FL01_2'),
            originId: asAirportId('APT_MID'),
            destinationId: asAirportId('APT_FAR'),
            fareCents: 19_000,
          },
        },
        {
          id: asCommandId('CMD_SVC_3'),
          worldId: WORLD_ID,
          airlineId: PLAYER,
          expectedVersion: initial.currentVersion,
          command: {
            kind: 'UpsertService',
            serviceId: asServiceId('SVC_FL01_3'),
            originId: asAirportId('APT_FAR'),
            destinationId: asAirportId('APT_MID'),
            fareCents: 19_500,
          },
        },
        {
          id: asCommandId('CMD_SVC_4'),
          worldId: WORLD_ID,
          airlineId: PLAYER,
          expectedVersion: initial.currentVersion,
          command: {
            kind: 'UpsertService',
            serviceId: asServiceId('SVC_FL01_4'),
            originId: asAirportId('APT_MID'),
            destinationId: asAirportId('APT_BASE'),
            fareCents: 18_500,
          },
        },
        {
          id: asCommandId('CMD_FL_1'),
          worldId: WORLD_ID,
          airlineId: PLAYER,
          expectedVersion: initial.currentVersion,
          command: {
            kind: 'UpsertFlightLine',
            flightLine: {
              id: asFlightLineId('FL_01'),
              flightNumberPrefix: 'PA100',
              legFlightNumbers: ['PA101', 'PA102', 'PA103', 'PA104'],
              baseId: asAirportId('APT_BASE'),
              stopAirportIds: [
                asAirportId('APT_BASE'),
                asAirportId('APT_MID'),
                asAirportId('APT_FAR'),
              ],
              aircraftTypeId: asAircraftTypeId('AC_NB'),
              timeReference: 'base_local',
              departureMinute: 480,
              legDwellMinutes: [45, 60, 45, 60],
              activeWeekdays: [4, 0, 2],
              legServiceIds: [
                asServiceId('SVC_FL01_1'),
                asServiceId('SVC_FL01_2'),
                asServiceId('SVC_FL01_3'),
                asServiceId('SVC_FL01_4'),
              ],
              throughDraftFares: [
                {
                  chainKey: 'outbound:APT_BASE->APT_MID->APT_FAR',
                  throughServiceId: asThroughServiceId('THRU_FL01_OUT'),
                  legServiceIds: [asServiceId('SVC_FL01_1'), asServiceId('SVC_FL01_2')],
                  fareCents: 32_000,
                  enabled: true,
                },
                {
                  chainKey: 'inbound:APT_FAR->APT_MID->APT_BASE',
                  throughServiceId: asThroughServiceId('THRU_FL01_IN'),
                  legServiceIds: [asServiceId('SVC_FL01_3'), asServiceId('SVC_FL01_4')],
                  fareCents: 32_500,
                  enabled: true,
                },
              ],
            },
          },
        },
      ],
    };

    const upserted = applyCommandBatch({
      state: initial,
      batch: upsertBatch,
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(upserted.ok).toBe(true);
    if (!upserted.ok) return;

    const fl = upserted.state.airlines[PLAYER]?.flightLines?.['FL_01'];
    expect(fl).toBeDefined();
    expect(fl?.activeWeekdays).toEqual([0, 2, 4]);
    expect(validateWorldStateInvariants({ state: upserted.state, catalog }).ok).toBe(true);

    // Serde round-trip preserves exact hash
    const roundTripped = deserializeWorldStateFromJson(serializeWorldStateToJson(upserted.state));
    expect(computeWorldStateHash(roundTripped)).toBe(computeWorldStateHash(upserted.state));

    // Actor isolation: player sees own flightLines, rival does not
    const playerView = projectWorldStateForActor({ state: upserted.state, actorAirlineId: PLAYER });
    const rivalView = projectWorldStateForActor({ state: upserted.state, actorAirlineId: RIVAL });
    expect(playerView.airlines[PLAYER]?.flightLines?.['FL_01']).toBeDefined();
    expect(rivalView.airlines[PLAYER]?.flightLines).toBeUndefined();

    // Deleting the last Flight Line omits flightLines completely
    const deleted = applyCommandBatch({
      state: upserted.state,
      batch: {
        id: asBatchId('BAT_FL_DEL'),
        commands: [
          {
            id: asCommandId('CMD_FL_DEL'),
            worldId: WORLD_ID,
            airlineId: PLAYER,
            expectedVersion: upserted.state.currentVersion,
            command: {
              kind: 'DeleteFlightLine',
              flightLineId: asFlightLineId('FL_01'),
            },
          },
        ],
      },
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(deleted.ok).toBe(true);
    if (!deleted.ok) return;
    const deletedAirline = deleted.state.airlines[PLAYER];
    expect(deletedAirline).toBeDefined();
    expect(deletedAirline?.flightLines).toBeUndefined();
    expect(deletedAirline ? 'flightLines' in deletedAirline : true).toBe(false);
    expect(validateWorldStateInvariants({ state: deleted.state, catalog }).ok).toBe(true);

    // Sanity check initial state hash remained pure without flightLines key
    expect(computeWorldStateHash(makeWorld())).toBe(initialHash);
  });

  it('rejects non-operating base, dwell below turnaround, and through-fares crossing turnaround apex', () => {
    const initial = makeWorld();
    const servicesBatch: CommandBatch = {
      id: asBatchId('BAT_SVCS'),
      commands: [
        {
          id: asCommandId('CMD_S1'),
          worldId: WORLD_ID,
          airlineId: PLAYER,
          expectedVersion: initial.currentVersion,
          command: {
            kind: 'UpsertService',
            serviceId: asServiceId('SVC_1'),
            originId: asAirportId('APT_BASE'),
            destinationId: asAirportId('APT_MID'),
            fareCents: 18_000,
          },
        },
        {
          id: asCommandId('CMD_S2'),
          worldId: WORLD_ID,
          airlineId: PLAYER,
          expectedVersion: initial.currentVersion,
          command: {
            kind: 'UpsertService',
            serviceId: asServiceId('SVC_2'),
            originId: asAirportId('APT_MID'),
            destinationId: asAirportId('APT_FAR'),
            fareCents: 18_000,
          },
        },
        {
          id: asCommandId('CMD_S3'),
          worldId: WORLD_ID,
          airlineId: PLAYER,
          expectedVersion: initial.currentVersion,
          command: {
            kind: 'UpsertService',
            serviceId: asServiceId('SVC_3'),
            originId: asAirportId('APT_FAR'),
            destinationId: asAirportId('APT_MID'),
            fareCents: 18_000,
          },
        },
        {
          id: asCommandId('CMD_S4'),
          worldId: WORLD_ID,
          airlineId: PLAYER,
          expectedVersion: initial.currentVersion,
          command: {
            kind: 'UpsertService',
            serviceId: asServiceId('SVC_4'),
            originId: asAirportId('APT_MID'),
            destinationId: asAirportId('APT_BASE'),
            fareCents: 18_000,
          },
        },
      ],
    };
    const withServices = applyCommandBatch({
      state: initial,
      batch: servicesBatch,
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(withServices.ok).toBe(true);
    if (!withServices.ok) return;

    // 1. Cross-apex through-fare (MID->FAR->MID) must be rejected
    const apexCross = applyCommandBatch({
      state: withServices.state,
      batch: {
        id: asBatchId('BAT_BAD_APEX'),
        commands: [
          {
            id: asCommandId('CMD_BAD_APEX'),
            worldId: WORLD_ID,
            airlineId: PLAYER,
            expectedVersion: withServices.state.currentVersion,
            command: {
              kind: 'UpsertFlightLine',
              flightLine: {
                id: asFlightLineId('FL_BAD_1'),
                flightNumberPrefix: 'PA200',
                legFlightNumbers: ['PA201', 'PA202', 'PA203', 'PA204'],
                baseId: asAirportId('APT_BASE'),
                stopAirportIds: [
                  asAirportId('APT_BASE'),
                  asAirportId('APT_MID'),
                  asAirportId('APT_FAR'),
                ],
                aircraftTypeId: asAircraftTypeId('AC_NB'),
                timeReference: 'base_local',
                departureMinute: 480,
                legDwellMinutes: [45, 45, 45, 45],
                activeWeekdays: [0, 1, 2, 3, 4, 5, 6],
                legServiceIds: [
                  asServiceId('SVC_1'),
                  asServiceId('SVC_2'),
                  asServiceId('SVC_3'),
                  asServiceId('SVC_4'),
                ],
                throughDraftFares: [
                  {
                    chainKey: 'bad:APT_MID->APT_FAR->APT_MID',
                    throughServiceId: asThroughServiceId('THRU_BAD_APEX'),
                    legServiceIds: [asServiceId('SVC_2'), asServiceId('SVC_3')],
                    fareCents: 30_000,
                    enabled: true,
                  },
                ],
              },
            },
          },
        ],
      },
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(apexCross.ok).toBe(false);
    if (!apexCross.ok) {
      expect(apexCross.error.details?.reason).toBe('INVALID_THROUGH_SUBCHAIN');
    }

    // 2. Dwell below aircraft turnaroundMinutes (45m) must be rejected
    const badDwell = applyCommandBatch({
      state: withServices.state,
      batch: {
        id: asBatchId('BAT_BAD_DWELL'),
        commands: [
          {
            id: asCommandId('CMD_BAD_DWELL'),
            worldId: WORLD_ID,
            airlineId: PLAYER,
            expectedVersion: withServices.state.currentVersion,
            command: {
              kind: 'UpsertFlightLine',
              flightLine: {
                id: asFlightLineId('FL_BAD_2'),
                flightNumberPrefix: 'PA300',
                legFlightNumbers: ['PA301', 'PA302', 'PA303', 'PA304'],
                baseId: asAirportId('APT_BASE'),
                stopAirportIds: [
                  asAirportId('APT_BASE'),
                  asAirportId('APT_MID'),
                  asAirportId('APT_FAR'),
                ],
                aircraftTypeId: asAircraftTypeId('AC_NB'),
                timeReference: 'base_local',
                departureMinute: 480,
                legDwellMinutes: [30, 45, 45, 45],
                activeWeekdays: [0],
                legServiceIds: [
                  asServiceId('SVC_1'),
                  asServiceId('SVC_2'),
                  asServiceId('SVC_3'),
                  asServiceId('SVC_4'),
                ],
                throughDraftFares: [],
              },
            },
          },
        ],
      },
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(badDwell.ok).toBe(false);
    if (!badDwell.ok) {
      expect(badDwell.error.details?.reason).toBe('DWELL_BELOW_TURNAROUND');
    }

    // 3. Non-operating base must be rejected
    const badBase = applyCommandBatch({
      state: withServices.state,
      batch: {
        id: asBatchId('BAT_BAD_BASE'),
        commands: [
          {
            id: asCommandId('CMD_BAD_BASE'),
            worldId: WORLD_ID,
            airlineId: PLAYER,
            expectedVersion: withServices.state.currentVersion,
            command: {
              kind: 'UpsertFlightLine',
              flightLine: {
                id: asFlightLineId('FL_BAD_3'),
                flightNumberPrefix: 'PA400',
                legFlightNumbers: ['PA401', 'PA402'],
                baseId: asAirportId('APT_FAR'),
                stopAirportIds: [asAirportId('APT_FAR'), asAirportId('APT_MID')],
                aircraftTypeId: asAircraftTypeId('AC_NB'),
                timeReference: 'base_local',
                departureMinute: 480,
                legDwellMinutes: [45, 45],
                activeWeekdays: [0],
                legServiceIds: [asServiceId('SVC_3'), asServiceId('SVC_2')],
                throughDraftFares: [],
              },
            },
          },
        ],
      },
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(badBase.ok).toBe(false);
    if (!badBase.ok) {
      expect(badBase.error.details?.reason).toBe('BASE_NOT_OPERATING');
    }
  });
});
