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
  asRevisionId,
  asRotationId,
  asServiceId,
  asSimMinute,
  asThroughServiceId,
  asWorldId,
  computeMaxExtraFlightMinutes,
  type CommandBatch,
} from '@airline-tycoon/shared';
import {
  applyCommandBatch,
  computeLegBlockMinutes,
  computeLegOperatingCost,
  computeWorldStateHash,
  createCatalogIndex,
  createInitialWorldState,
  deserializeWorldStateFromJson,
  materializeAircraftOccurrences,
  projectWorldStateForActor,
  serializeCanonicalWorldState,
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

  it('P1-1.6c: validates extraFlightMinutes bounds, omits zero values from canonical JSON, extends occurrences, and keeps fuel burn unchanged', () => {
    // 1. Verify computeMaxExtraFlightMinutes formula bounds (aligned up to 5-minute grid) across short, medium, and ultra-long legs
    expect(computeMaxExtraFlightMinutes(30)).toBe(25); // ceil5(30+25)-30 = 25
    expect(computeMaxExtraFlightMinutes(60)).toBe(30); // ceil5(60+26)-60 = 30
    expect(computeMaxExtraFlightMinutes(100)).toBe(35); // ceil5(100+33)-100 = 35
    expect(computeMaxExtraFlightMinutes(600)).toBe(120); // ceil5(600+120)-600 = 120
    expect(computeMaxExtraFlightMinutes(597)).toBe(123); // ceil5(597+120)-597 = 123 (<= 124 cap)

    const initial = makeWorld();
    const baseDist = catalog.getPairDistanceMeters(asAirportId('APT_BASE'), asAirportId('APT_MID'));
    const acType = catalog.aircraftTypes.get(asAircraftTypeId('AC_NB'));
    expect(acType).toBeDefined();
    if (!acType) return;
    const minBlock = computeLegBlockMinutes(baseDist, acType.cruiseKmh);
    const maxExtra = computeMaxExtraFlightMinutes(minBlock);

    // 2. Fuel burn is strictly unchanged by extraFlightMinutes, while crew & maintenance scale with blockMinutes
    const originAp = catalog.airports.get(asAirportId('APT_BASE'));
    const destAp = catalog.airports.get(asAirportId('APT_MID'));
    expect(originAp && destAp).toBeTruthy();
    if (!originAp || !destAp) return;

    const baseCost = computeLegOperatingCost({
      aircraftType: acType,
      origin: originAp,
      destination: destAp,
      distanceMeters: baseDist,
      blockMinutes: minBlock,
      boardedPassengers: 120,
    });
    const stretchedCost = computeLegOperatingCost({
      aircraftType: acType,
      origin: originAp,
      destination: destAp,
      distanceMeters: baseDist,
      blockMinutes: minBlock + 20,
      boardedPassengers: 120,
    });
    expect(stretchedCost.totalFuelMicroKg).toBe(baseCost.totalFuelMicroKg);
    expect(stretchedCost.fuelCostCents).toBe(baseCost.fuelCostCents);
    expect(stretchedCost.airportFeeCents).toBe(baseCost.airportFeeCents);
    expect(stretchedCost.passengerServiceCostCents).toBe(baseCost.passengerServiceCostCents);
    expect(stretchedCost.crewCostCents).toBeGreaterThan(baseCost.crewCostCents);
    expect(stretchedCost.maintenanceCostCents).toBeGreaterThan(baseCost.maintenanceCostCents);

    // 3. Explicit extraFlightMinutes: 0 produces bit-identical canonical JSON & hash as omitted
    const makeScheduleBatch = (batchId: string, extraL1?: number): CommandBatch => ({
      id: asBatchId(batchId),
      commands: [
        {
          id: asCommandId(`CMD_BUY_${batchId}`),
          worldId: WORLD_ID,
          airlineId: PLAYER,
          expectedVersion: initial.currentVersion,
          command: {
            kind: 'BuyAircraft',
            ref: 'tail-1',
            typeId: asAircraftTypeId('AC_NB'),
            baseId: asAirportId('APT_BASE'),
          },
        },
        {
          id: asCommandId(`CMD_S1_${batchId}`),
          worldId: WORLD_ID,
          airlineId: PLAYER,
          expectedVersion: initial.currentVersion,
          command: {
            kind: 'UpsertService',
            serviceId: asServiceId('SVC_BM'),
            originId: asAirportId('APT_BASE'),
            destinationId: asAirportId('APT_MID'),
            fareCents: 18_000,
          },
        },
        {
          id: asCommandId(`CMD_S2_${batchId}`),
          worldId: WORLD_ID,
          airlineId: PLAYER,
          expectedVersion: initial.currentVersion,
          command: {
            kind: 'UpsertService',
            serviceId: asServiceId('SVC_MB'),
            originId: asAirportId('APT_MID'),
            destinationId: asAirportId('APT_BASE'),
            fareCents: 18_000,
          },
        },
        {
          id: asCommandId(`CMD_FL_${batchId}`),
          worldId: WORLD_ID,
          airlineId: PLAYER,
          expectedVersion: initial.currentVersion,
          command: {
            kind: 'UpsertFlightLine',
            flightLine: {
              id: asFlightLineId('FL_01'),
              flightNumberPrefix: 'PA100',
              legFlightNumbers: ['PA101', 'PA102'],
              baseId: asAirportId('APT_BASE'),
              stopAirportIds: [asAirportId('APT_BASE'), asAirportId('APT_MID')],
              aircraftTypeId: asAircraftTypeId('AC_NB'),
              timeReference: 'base_local',
              departureMinute: 480,
              legDwellMinutes: [45, 45],
              ...(extraL1 !== undefined ? { legExtraFlightMinutes: [extraL1, 0] } : {}),
              activeWeekdays: [0],
              legServiceIds: [asServiceId('SVC_BM'), asServiceId('SVC_MB')],
              throughDraftFares: [],
            },
          },
        },
        {
          id: asCommandId(`CMD_SCH_${batchId}`),
          worldId: WORLD_ID,
          airlineId: PLAYER,
          expectedVersion: initial.currentVersion,
          command: {
            kind: 'SetAircraftSchedule',
            aircraft: { batchRef: 'tail-1' },
            revision: {
              revisionId: asRevisionId('REV_1'),
              effectiveFromMinute: 0,
              rotations: [
                {
                  rotationId: asRotationId('ROT_FL_01_D1'),
                  aircraft: { batchRef: 'tail-1' },
                  departureMinuteOfWeek: 480,
                  legs: [
                    {
                      legId: 'L1',
                      serviceId: asServiceId('SVC_BM'),
                      dwellAfterArrivalMinutes: 45,
                      ...(extraL1 !== undefined ? { extraFlightMinutes: extraL1 } : {}),
                    },
                    {
                      legId: 'L2',
                      serviceId: asServiceId('SVC_MB'),
                      dwellAfterArrivalMinutes: 45,
                    },
                  ],
                },
              ],
            },
          },
        },
      ],
    });

    const omittedRes = applyCommandBatch({
      state: initial,
      batch: makeScheduleBatch('B_OMIT'),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    const zeroRes = applyCommandBatch({
      state: initial,
      batch: makeScheduleBatch('B_ZERO', 0),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(omittedRes.ok).toBe(true);
    expect(zeroRes.ok).toBe(true);
    if (!omittedRes.ok || !zeroRes.ok) return;

    expect(computeWorldStateHash(zeroRes.state)).toBe(computeWorldStateHash(omittedRes.state));
    const canonicalJsonZero = serializeCanonicalWorldState(zeroRes.state);
    expect(canonicalJsonZero).not.toContain('extraFlightMinutes');
    expect(canonicalJsonZero).not.toContain('legExtraFlightMinutes');

    // 4. Valid stretched arrival (extra = maxExtra) extends materialized occurrence duration & round-trips cleanly
    const stretchedRes = applyCommandBatch({
      state: initial,
      batch: makeScheduleBatch('B_STRETCH', maxExtra),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(stretchedRes.ok).toBe(true);
    if (!stretchedRes.ok) return;
    expect(validateWorldStateInvariants({ state: stretchedRes.state, catalog }).ok).toBe(true);
    const acId = stretchedRes.resolvedAircraftRefs['tail-1'];
    expect(acId).toBeDefined();
    if (!acId) return;
    const occs = materializeAircraftOccurrences({
      state: stretchedRes.state,
      aircraftId: acId,
      catalog,
      fromMinute: 0,
      toMinute: 10_080,
    });
    const leg1Occ = occs.find((o) => o.legId === 'L1');
    const leg2Occ = occs.find((o) => o.legId === 'L2');
    expect(leg1Occ).toBeDefined();
    expect(leg2Occ).toBeDefined();
    if (!leg1Occ || !leg2Occ) return;
    expect(Number(leg1Occ.arrivalMinute) - Number(leg1Occ.departureMinute)).toBe(
      minBlock + maxExtra,
    );
    expect(Number(leg2Occ.arrivalMinute) - Number(leg2Occ.departureMinute)).toBe(minBlock);
    expect(Number(leg2Occ.departureMinute)).toBe(Number(leg1Occ.arrivalMinute) + 45);

    const rtStretched = deserializeWorldStateFromJson(
      serializeWorldStateToJson(stretchedRes.state),
    );
    expect(computeWorldStateHash(rtStretched)).toBe(computeWorldStateHash(stretchedRes.state));

    // 5. Exceeding maxExtraMinutes is rejected on UpsertFlightLine & SetAircraftSchedule
    const tooHighRes = applyCommandBatch({
      state: initial,
      batch: makeScheduleBatch('B_HIGH', maxExtra + 1),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(tooHighRes.ok).toBe(false);
    if (!tooHighRes.ok) {
      expect(tooHighRes.error.details?.reason).toBe('EXTRA_FLIGHT_MINUTES_OUT_OF_RANGE');
    }
  });

  it('P1-1.7: validates repeatsPerDay against singleCycleMinutes, omits repeatsPerDay=1 from canonical state, and rejects exceeding maxRepeatsPerDay', () => {
    const initial = makeWorld();
    const baseAp = catalog.airports.get(asAirportId('APT_BASE'));
    const midAp = catalog.airports.get(asAirportId('APT_MID'));
    const nb = catalog.aircraftTypes.get(asAircraftTypeId('AC_NB'));
    expect(baseAp && midAp && nb).toBeTruthy();
    if (!baseAp || !midAp || !nb) return;

    const legMinBlock = computeLegBlockMinutes(
      catalog.getPairDistanceMeters(baseAp.id, midAp.id),
      nb.cruiseKmh,
    );
    const singleCycleMinutes = 2 * (legMinBlock + 45);
    const maxRepeats = Math.floor(1440 / singleCycleMinutes);
    expect(maxRepeats).toBeGreaterThanOrEqual(2);

    const makeRepeatBatch = (batchId: string, repeatsPerDay?: number): CommandBatch => ({
      id: asBatchId(batchId),
      commands: [
        {
          id: asCommandId(`CMD_S1_${batchId}`),
          worldId: WORLD_ID,
          airlineId: PLAYER,
          expectedVersion: initial.currentVersion,
          command: {
            kind: 'UpsertService',
            serviceId: asServiceId('SVC_R_BM'),
            originId: asAirportId('APT_BASE'),
            destinationId: asAirportId('APT_MID'),
            fareCents: 18_000,
          },
        },
        {
          id: asCommandId(`CMD_S2_${batchId}`),
          worldId: WORLD_ID,
          airlineId: PLAYER,
          expectedVersion: initial.currentVersion,
          command: {
            kind: 'UpsertService',
            serviceId: asServiceId('SVC_R_MB'),
            originId: asAirportId('APT_MID'),
            destinationId: asAirportId('APT_BASE'),
            fareCents: 18_000,
          },
        },
        {
          id: asCommandId(`CMD_FL_${batchId}`),
          worldId: WORLD_ID,
          airlineId: PLAYER,
          expectedVersion: initial.currentVersion,
          command: {
            kind: 'UpsertFlightLine',
            flightLine: {
              id: asFlightLineId('FL_REP'),
              flightNumberPrefix: 'PA300',
              legFlightNumbers: ['PA301', 'PA302'],
              baseId: asAirportId('APT_BASE'),
              stopAirportIds: [asAirportId('APT_BASE'), asAirportId('APT_MID')],
              aircraftTypeId: asAircraftTypeId('AC_NB'),
              timeReference: 'base_local',
              departureMinute: 420,
              legDwellMinutes: [45, 45],
              activeWeekdays: [0, 1, 2, 3, 4],
              legServiceIds: [asServiceId('SVC_R_BM'), asServiceId('SVC_R_MB')],
              throughDraftFares: [],
              ...(repeatsPerDay !== undefined ? { repeatsPerDay } : {}),
            },
          },
        },
      ],
    });

    // 1. repeatsPerDay = 1 produces exact same canonical JSON/hash as omitted and does not emit key
    const omittedRes = applyCommandBatch({
      state: initial,
      batch: makeRepeatBatch('B_REP_OMIT'),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    const oneRes = applyCommandBatch({
      state: initial,
      batch: makeRepeatBatch('B_REP_1', 1),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(omittedRes.ok).toBe(true);
    expect(oneRes.ok).toBe(true);
    if (!omittedRes.ok || !oneRes.ok) return;
    expect(computeWorldStateHash(oneRes.state)).toBe(computeWorldStateHash(omittedRes.state));
    expect(serializeCanonicalWorldState(oneRes.state)).not.toContain('repeatsPerDay');

    // 2. repeatsPerDay = maxRepeats succeeds, validates invariants, and serde round-trips identically
    const validRepeatRes = applyCommandBatch({
      state: initial,
      batch: makeRepeatBatch('B_REP_MAX', maxRepeats),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(validRepeatRes.ok).toBe(true);
    if (!validRepeatRes.ok) return;
    expect(validRepeatRes.state.airlines[PLAYER]?.flightLines?.['FL_REP']?.repeatsPerDay).toBe(
      maxRepeats,
    );
    expect(validateWorldStateInvariants({ state: validRepeatRes.state, catalog }).ok).toBe(true);
    const rt = deserializeWorldStateFromJson(serializeWorldStateToJson(validRepeatRes.state));
    expect(computeWorldStateHash(rt)).toBe(computeWorldStateHash(validRepeatRes.state));

    // 3. repeatsPerDay = maxRepeats + 1 is rejected
    const tooManyRes = applyCommandBatch({
      state: initial,
      batch: makeRepeatBatch('B_REP_OVER', maxRepeats + 1),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(tooManyRes.ok).toBe(false);
    if (!tooManyRes.ok) {
      expect(tooManyRes.error.details?.reason).toBe('REPEATS_PER_DAY_EXCEEDS_CYCLE_LIMIT');
    }

    // 4. P1-1.7a: Expanded per-run Flight Line (repeatsPerDay = 2 with 4 distinct ServiceIds & independent dwells)
    const makeExpandedBatch = (batchId: string, run2BaseDwell: number): CommandBatch => ({
      id: asBatchId(batchId),
      commands: [
        {
          id: asCommandId(`CMD_E1_${batchId}`),
          worldId: WORLD_ID,
          airlineId: PLAYER,
          expectedVersion: initial.currentVersion,
          command: {
            kind: 'UpsertService',
            serviceId: asServiceId('SVC_ER1_BM'),
            originId: asAirportId('APT_BASE'),
            destinationId: asAirportId('APT_MID'),
            fareCents: 18_000,
          },
        },
        {
          id: asCommandId(`CMD_E2_${batchId}`),
          worldId: WORLD_ID,
          airlineId: PLAYER,
          expectedVersion: initial.currentVersion,
          command: {
            kind: 'UpsertService',
            serviceId: asServiceId('SVC_ER1_MB'),
            originId: asAirportId('APT_MID'),
            destinationId: asAirportId('APT_BASE'),
            fareCents: 18_500,
          },
        },
        {
          id: asCommandId(`CMD_E3_${batchId}`),
          worldId: WORLD_ID,
          airlineId: PLAYER,
          expectedVersion: initial.currentVersion,
          command: {
            kind: 'UpsertService',
            serviceId: asServiceId('SVC_ER2_BM'),
            originId: asAirportId('APT_BASE'),
            destinationId: asAirportId('APT_MID'),
            fareCents: 21_000,
          },
        },
        {
          id: asCommandId(`CMD_E4_${batchId}`),
          worldId: WORLD_ID,
          airlineId: PLAYER,
          expectedVersion: initial.currentVersion,
          command: {
            kind: 'UpsertService',
            serviceId: asServiceId('SVC_ER2_MB'),
            originId: asAirportId('APT_MID'),
            destinationId: asAirportId('APT_BASE'),
            fareCents: 22_000,
          },
        },
        {
          id: asCommandId(`CMD_EFL_${batchId}`),
          worldId: WORLD_ID,
          airlineId: PLAYER,
          expectedVersion: initial.currentVersion,
          command: {
            kind: 'UpsertFlightLine',
            flightLine: {
              id: asFlightLineId('FL_EXP'),
              flightNumberPrefix: 'PA400',
              legFlightNumbers: ['PA401', 'PA402', 'PA403', 'PA404'],
              baseId: asAirportId('APT_BASE'),
              stopAirportIds: [asAirportId('APT_BASE'), asAirportId('APT_MID')],
              aircraftTypeId: asAircraftTypeId('AC_NB'),
              timeReference: 'base_local',
              departureMinute: 420,
              legDwellMinutes: [45, 90, 50, run2BaseDwell],
              repeatsPerDay: 2,
              activeWeekdays: [0, 1, 2, 3, 4],
              legServiceIds: [
                asServiceId('SVC_ER1_BM'),
                asServiceId('SVC_ER1_MB'),
                asServiceId('SVC_ER2_BM'),
                asServiceId('SVC_ER2_MB'),
              ],
              throughDraftFares: [],
            },
          },
        },
      ],
    });

    const expOk = applyCommandBatch({
      state: initial,
      batch: makeExpandedBatch('B_EXP_OK', 60),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(expOk.ok).toBe(true);
    if (expOk.ok) {
      expect(expOk.state.airlines[PLAYER]?.flightLines?.['FL_EXP']?.legServiceIds).toHaveLength(4);
      expect(validateWorldStateInvariants({ state: expOk.state, catalog }).ok).toBe(true);
      const rtExp = deserializeWorldStateFromJson(serializeWorldStateToJson(expOk.state));
      expect(computeWorldStateHash(rtExp)).toBe(computeWorldStateHash(expOk.state));
    }

    // Expanded 2-run Flight Line whose total daily duration exceeds 1440m is rejected
    const expOver24h = applyCommandBatch({
      state: initial,
      batch: makeExpandedBatch('B_EXP_OVER', 1200),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(expOver24h.ok).toBe(false);
    if (!expOver24h.ok) {
      expect(expOver24h.error.details?.reason).toBe('REPEATS_PER_DAY_EXCEEDS_CYCLE_LIMIT');
    }
  });
});
