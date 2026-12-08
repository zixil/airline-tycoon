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
  asRevisionId,
  asRotationId,
  asServiceId,
  asSimMinute,
  asThroughServiceId,
  asWorldId,
  type CatalogBundle,
  type CommandBatch,
  type CommandEnvelope,
} from '@airline-tycoon/shared';
import {
  applyCommandBatch,
  computeHaversineDistanceMeters,
  computeLegBlockMinutes,
  createCatalogIndex,
  createInitialWorldState,
  estimateAirportRunwayCapacity,
  isServiceOccurrenceBookable,
  materializeThroughServiceOccurrences,
  validateGlobalAirportSlots,
  validatePhysicalLegFeasibility,
  type WorldState,
} from '../index.js';

const AIRLINE_A = asAirlineId('AIRLINE_A');
const AIRLINE_B = asAirlineId('AIRLINE_B');
const WORLD_ID = asWorldId('world-m1b-net');
const CATALOG_ID = asCatalogId('cat-m1b-net');

function buildSyntheticCatalog(slotOverride?: {
  readonly wstC60?: number;
  readonly wstC15?: number;
}): CatalogBundle {
  return CatalogBundleSchema.parse({
    catalogId: CATALOG_ID,
    version: '1.0.0-test',
    provenance: 'synthetic-m1b-test',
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
        latitudeMicrodeg: 37621313,
        longitudeMicrodeg: -122378955,
        elevationMeters: 4,
        populationCatchment: 4_800_000,
        incomeIndexBps: 12_500,
        tourismIndexBps: 11_500,
        runwayCount: 2,
        longestRunwayMeters: 3600,
        runwayEfficiencyBps: 8500,
        capacityProvenance: 'published',
        capacitySourceVersion: 'v1',
        movementsPerHour: slotOverride?.wstC60 ?? 68,
        movementsPer15Minutes: slotOverride?.wstC15 ?? 23,
        departureFeeCents: 100_000,
        arrivalFeeCents: 100_000,
        utcOffsetMinutes: -480,
      },
      {
        id: 'APT_CEN',
        iataCode: 'CEN',
        icaoCode: 'KCEN',
        name: 'Midland Hub',
        city: 'Midland',
        country: 'Pacifica',
        region: 'NA',
        latitudeMicrodeg: 39856096,
        longitudeMicrodeg: -104673737,
        elevationMeters: 1655,
        populationCatchment: 3_100_000,
        incomeIndexBps: 11_000,
        tourismIndexBps: 10_500,
        runwayCount: 2,
        longestRunwayMeters: 3500,
        runwayEfficiencyBps: 8500,
        capacityProvenance: 'estimated',
        capacitySourceVersion: 'v1',
        movementsPerHour: 68,
        movementsPer15Minutes: 23,
        departureFeeCents: 90_000,
        arrivalFeeCents: 90_000,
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
        latitudeMicrodeg: 40641311,
        longitudeMicrodeg: -73778139,
        elevationMeters: 4,
        populationCatchment: 8_200_000,
        incomeIndexBps: 13_000,
        tourismIndexBps: 12_000,
        runwayCount: 2,
        longestRunwayMeters: 3400,
        runwayEfficiencyBps: 8500,
        capacityProvenance: 'estimated',
        capacitySourceVersion: 'v1',
        movementsPerHour: 68,
        movementsPer15Minutes: 23,
        departureFeeCents: 120_000,
        arrivalFeeCents: 120_000,
        utcOffsetMinutes: -300,
      },
      {
        id: 'APT_SHORT',
        iataCode: 'SHT',
        icaoCode: 'KSHT',
        name: 'Short Atoll',
        city: 'Coral',
        country: 'Oceania',
        region: 'OC',
        latitudeMicrodeg: 36000000,
        longitudeMicrodeg: -120000000,
        elevationMeters: 5,
        populationCatchment: 250_000,
        incomeIndexBps: 9_000,
        tourismIndexBps: 13_000,
        runwayCount: 1,
        longestRunwayMeters: 1800,
        runwayEfficiencyBps: 8000,
        capacityProvenance: 'estimated',
        capacitySourceVersion: 'v1',
        movementsPerHour: 32,
        movementsPer15Minutes: 11,
        departureFeeCents: 50_000,
        arrivalFeeCents: 50_000,
        utcOffsetMinutes: -480,
      },
      {
        id: 'APT_CLS',
        iataCode: 'CLS',
        icaoCode: 'XCLS',
        name: 'Closed Field',
        city: 'Oldtown',
        country: 'Pacifica',
        region: 'NA',
        latitudeMicrodeg: 38000000,
        longitudeMicrodeg: -121000000,
        elevationMeters: 10,
        populationCatchment: 100_000,
        incomeIndexBps: 8_000,
        tourismIndexBps: 8_000,
        runwayCount: 0,
        longestRunwayMeters: 0,
        runwayEfficiencyBps: 0,
        capacityProvenance: 'estimated',
        capacitySourceVersion: 'v1',
        movementsPerHour: 0,
        movementsPer15Minutes: 0,
        departureFeeCents: 20_000,
        arrivalFeeCents: 20_000,
        utcOffsetMinutes: -480,
      },
    ],
    aircraftTypes: [
      {
        id: 'AC_NB',
        modelCode: 'SYN-N180',
        manufacturer: 'AeroSynth',
        name: 'Narrowbody 180',
        economySeats: 180,
        rangeMeters: 5_000_000,
        cruiseKmh: 600, // 10,000 meters per minute => 600km = 60m flight + 20m = 80m block!
        turnaroundMinutes: 40,
        fuelBurnKgPerKmMilli: 2500,
        fixedFuelKgMilli: 300_000,
        maintenanceCentsPerBlockHour: 180_000,
        crewCentsPerBlockHour: 130_000,
        purchasePriceCents: '3000000000',
        minRunwayLengthMeters: 2000,
      },
      {
        id: 'AC_REG',
        modelCode: 'SYN-R70',
        manufacturer: 'AeroSynth',
        name: 'Regional 70',
        economySeats: 70,
        rangeMeters: 1_500_000,
        cruiseKmh: 500,
        turnaroundMinutes: 25,
        fuelBurnKgPerKmMilli: 1700,
        fixedFuelKgMilli: 140_000,
        maintenanceCentsPerBlockHour: 90_000,
        crewCentsPerBlockHour: 70_000,
        purchasePriceCents: '1500000000',
        minRunwayLengthMeters: 1400,
      },
    ],
  });
}

function makeBatch(
  id: string,
  airlineId: ReturnType<typeof asAirlineId>,
  version: number,
  commands: CommandEnvelope['command'][],
): CommandBatch {
  return {
    id: asBatchId(id),
    commands: commands.map((command, idx) => ({
      id: asCommandId(`${id}-c${String(idx)}`),
      worldId: WORLD_ID,
      airlineId,
      expectedVersion: version,
      command,
    })),
  };
}

function createBaseWorld(): WorldState {
  return createInitialWorldState({
    worldId: WORLD_ID,
    ownerId: 'player-1',
    name: 'Network Test World',
    seed: 'm1b-network-seed',
    catalogId: CATALOG_ID,
    catalogVersion: '1.0.0-test',
    airlines: [
      { id: AIRLINE_A, name: 'Carrier Alpha', isHuman: true, homeAirportId: asAirportId('APT_WST') },
      { id: AIRLINE_B, name: 'Carrier Bravo', isHuman: false, homeAirportId: asAirportId('APT_EST') },
    ],
  }).state;
}

describe('M1-B catalog distances, runway capacity estimator, and physical leg feasibility', () => {
  it('matches IEEE-754 Math Haversine to within 1 meter across continental and antimeridian pairs', () => {
    const pairs: readonly [number, number, number, number][] = [
      [37_621_313, -122_378_955, 40_641_311, -73_778_139], // SFO-like to JFK-like
      [35_549_393, 139_779_839, 37_621_313, -122_378_955], // across Pacific / antimeridian
      [-18_141_600, 178_441_900, -14_275_600, -170_702_000], // across 180° meridian
      [51_470_022, -454_295, -33_946_111, 151_177_222], // long-haul Europe to Australia
    ];

    for (const [lat1, lon1, lat2, lon2] of pairs) {
      const got = computeHaversineDistanceMeters(lat1, lon1, lat2, lon2);
      const toRad = (micro: number) => ((micro / 1_000_000) * Math.PI) / 180;
      const dLat = toRad(lat2 - lat1);
      let dLonDeg = (lon2 - lon1) / 1_000_000;
      if (dLonDeg > 180) dLonDeg -= 360;
      if (dLonDeg < -180) dLonDeg += 360;
      const dLon = (dLonDeg * Math.PI) / 180;
      const a =
        Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
      const refMeters = Math.round(6_371_000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
      expect(Math.abs(got - refMeters)).toBeLessThanOrEqual(1);
    }
  });

  it('estimates multi-runway C60/C15 capacities and rejects invalid overrides', () => {
    expect(estimateAirportRunwayCapacity({ runwayCount: 0 })).toEqual({
      movementsPerHour: 0,
      movementsPer15Minutes: 0,
    });
    expect(() =>
      estimateAirportRunwayCapacity({ runwayCount: 0, overrideMovementsPerHour: 10 }),
    ).toThrow(RangeError);

    expect(estimateAirportRunwayCapacity({ runwayCount: 1 })).toEqual({
      movementsPerHour: 34,
      movementsPer15Minutes: 12,
    });
    expect(estimateAirportRunwayCapacity({ runwayCount: 2 })).toEqual({
      movementsPerHour: 68,
      movementsPer15Minutes: 23,
    });
    expect(estimateAirportRunwayCapacity({ runwayCount: 3 })).toEqual({
      movementsPerHour: 102,
      movementsPer15Minutes: 34,
    });
    expect(
      estimateAirportRunwayCapacity({ runwayCount: 1, overrideMovementsPerHour: 3 }),
    ).toEqual({
      movementsPerHour: 3,
      movementsPer15Minutes: 2,
    });
    expect(
      estimateAirportRunwayCapacity({ runwayCount: 1, overrideMovementsPerHour: 1 }),
    ).toEqual({
      movementsPerHour: 1,
      movementsPer15Minutes: 1,
    });
    expect(() =>
      estimateAirportRunwayCapacity({
        runwayCount: 1,
        overrideMovementsPerHour: 20,
        overrideMovementsPer15Minutes: 21,
      }),
    ).toThrow(RangeError);
  });

  it('computes exact integer block minutes and enforces range, runway length, and zero-capacity checks', () => {
    expect(computeLegBlockMinutes(asDistanceMeters(600_000), 600)).toBe(80); // 60 + 20
    expect(computeLegBlockMinutes(asDistanceMeters(600_001), 600)).toBe(81); // ceil(60.0001) + 20

    const catalog = createCatalogIndex(buildSyntheticCatalog(), {
      'APT_WST:APT_EST': asDistanceMeters(4_000_000),
    });
    const nb = catalog.aircraftTypes.get(asAircraftTypeId('AC_NB'));
    const reg = catalog.aircraftTypes.get(asAircraftTypeId('AC_REG'));
    expect(nb).toBeDefined();
    expect(reg).toBeDefined();
    if (!nb || !reg) return;

    // Range exceeded for Regional 70 (1,500 km < 4,000 km)
    const rangeRes = validatePhysicalLegFeasibility({
      catalog,
      originId: asAirportId('APT_WST'),
      destinationId: asAirportId('APT_EST'),
      aircraftType: reg,
    });
    expect(rangeRes.ok).toBe(false);
    if (!rangeRes.ok) expect(rangeRes.error.code).toBe('RANGE_EXCEEDED');

    // Runway too short for Narrowbody (needs 2,000m, APT_SHORT has 1,800m)
    const runwayRes = validatePhysicalLegFeasibility({
      catalog,
      originId: asAirportId('APT_WST'),
      destinationId: asAirportId('APT_SHORT'),
      aircraftType: nb,
    });
    expect(runwayRes.ok).toBe(false);
    if (!runwayRes.ok) {
      expect(runwayRes.error.code).toBe('INVALID_INPUT');
      expect(runwayRes.error.details?.reason).toBe('RUNWAY_TOO_SHORT');
    }

    // Zero operational runways -> SLOT_LIMIT
    const closedRes = validatePhysicalLegFeasibility({
      catalog,
      originId: asAirportId('APT_WST'),
      destinationId: asAirportId('APT_CLS'),
      aircraftType: reg,
    });
    expect(closedRes.ok).toBe(false);
    if (!closedRes.ok) expect(closedRes.error.code).toBe('SLOT_LIMIT');
  });
});

describe('M1-B commercial services, 180/181m through dwell boundary, and intermediate-revision service closure', () => {
  const catalog = createCatalogIndex(buildSyntheticCatalog(), {
    'APT_WST:APT_CEN': asDistanceMeters(1_200_000), // 120m flight + 20m = 140m block on AC_NB
    'APT_CEN:APT_WST': asDistanceMeters(1_200_000),
    'APT_CEN:APT_EST': asDistanceMeters(1_800_000), // 180m flight + 20m = 200m block on AC_NB
    'APT_EST:APT_CEN': asDistanceMeters(1_800_000),
    'APT_WST:APT_EST': asDistanceMeters(2_800_000), // direct 2,800km -> path 3,000km (detour 1.07x <= 2.5x)
    'APT_EST:APT_WST': asDistanceMeters(2_800_000),
  });

  it('enforces 180-minute vs 181-minute through-service dwell boundary and rejects repeated-airport loops', () => {
    const baseState = createBaseWorld();

    const buildThroughBatch = (intermediateDwell: number): CommandBatch =>
      makeBatch(`b-through-${String(intermediateDwell)}`, AIRLINE_A, 0, [
        { kind: 'BuyAircraft', ref: 'nb1', typeId: asAircraftTypeId('AC_NB'), baseId: asAirportId('APT_WST') },
        {
          kind: 'UpsertService',
          serviceId: asServiceId('SVC_WC'),
          originId: asAirportId('APT_WST'),
          destinationId: asAirportId('APT_CEN'),
          fareCents: 18_000,
        },
        {
          kind: 'UpsertService',
          serviceId: asServiceId('SVC_CE'),
          originId: asAirportId('APT_CEN'),
          destinationId: asAirportId('APT_EST'),
          fareCents: 22_000,
        },
        {
          kind: 'UpsertService',
          serviceId: asServiceId('SVC_EW'),
          originId: asAirportId('APT_EST'),
          destinationId: asAirportId('APT_WST'),
          fareCents: 30_000,
        },
        // Put UpsertThroughService BEFORE SetAircraftSchedule to also verify atomic post-batch ordering!
        {
          kind: 'UpsertThroughService',
          throughServiceId: asThroughServiceId('TS_WCE'),
          legServiceIds: [asServiceId('SVC_WC'), asServiceId('SVC_CE')],
          fareCents: 34_000,
        },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'nb1' },
          revision: {
            revisionId: asRevisionId('REV_THROUGH'),
            effectiveFromMinute: 0,
            rotations: [
              {
                rotationId: asRotationId('ROT_1'),
                aircraft: { batchRef: 'nb1' },
                departureMinuteOfWeek: 360,
                legs: [
                  { legId: 'L1', serviceId: asServiceId('SVC_WC'), dwellAfterArrivalMinutes: intermediateDwell },
                  { legId: 'L2', serviceId: asServiceId('SVC_CE'), dwellAfterArrivalMinutes: 60 },
                  { legId: 'L3', serviceId: asServiceId('SVC_EW'), dwellAfterArrivalMinutes: 40 },
                ],
              },
            ],
          },
        },
      ]);

    // 180 minutes dwell => ACCEPTED
    const ok180 = applyCommandBatch({
      state: baseState,
      batch: buildThroughBatch(180),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(ok180.ok).toBe(true);
    if (ok180.ok) {
      const matched = materializeThroughServiceOccurrences({
        state: ok180.state,
        throughServiceId: asThroughServiceId('TS_WCE'),
        catalog,
        fromMinute: 0,
        toMinute: MINUTES_PER_WEEK,
        bookingEpochMinute: asSimMinute(0),
      });
      expect(matched).toHaveLength(1);
      expect(matched[0]?.legOccurrences).toHaveLength(2);
    }

    // 181 minutes dwell => REJECTED (exceeds maxThroughDwellMinutes = 180)
    const bad181 = applyCommandBatch({
      state: baseState,
      batch: buildThroughBatch(181),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(bad181.ok).toBe(false);
    if (!bad181.ok) {
      expect(bad181.error.details?.reason).toBe('NO_MATCHING_SAME_AIRCRAFT_THROUGH_SEQUENCE');
    }

    // Repeated airport loop WST -> CEN -> EST -> WST in a single through-service => REJECTED
    if (ok180.ok) {
      const loopRes = applyCommandBatch({
        state: ok180.state,
        batch: makeBatch('b-loop', AIRLINE_A, 0, [
          {
            kind: 'UpsertThroughService',
            throughServiceId: asThroughServiceId('TS_LOOP'),
            legServiceIds: [asServiceId('SVC_WC'), asServiceId('SVC_CE'), asServiceId('SVC_EW')],
            fareCents: 40_000,
          },
        ]),
        catalog,
        nextBoundaryMinute: asSimMinute(0),
      });
      expect(loopRes.ok).toBe(false);
      if (!loopRes.ok) {
        expect(loopRes.error.details?.reason).toBe('REPEATED_AIRPORT_IN_THROUGH_SERVICE');
      }
    }
  });

  it('rejects service closure conflicting with an intermediate pending revision or active dependent through-service', () => {
    let state = createBaseWorld();

    // Setup aircraft with R0 (effective 0), R1 (effective week 2 = 20160, still flying SVC_WC),
    // and R2 (effective week 4 = 40320, switching exclusively to WST<->EST without SVC_WC).
    const setup = applyCommandBatch({
      state,
      batch: makeBatch('b-setup-revs', AIRLINE_A, 0, [
        { kind: 'BuyAircraft', ref: 'nb1', typeId: asAircraftTypeId('AC_NB'), baseId: asAirportId('APT_WST') },
        {
          kind: 'UpsertService',
          serviceId: asServiceId('SVC_WC'),
          originId: asAirportId('APT_WST'),
          destinationId: asAirportId('APT_CEN'),
          fareCents: 18_000,
        },
        {
          kind: 'UpsertService',
          serviceId: asServiceId('SVC_CW'),
          originId: asAirportId('APT_CEN'),
          destinationId: asAirportId('APT_WST'),
          fareCents: 18_000,
        },
        {
          kind: 'UpsertService',
          serviceId: asServiceId('SVC_CE'),
          originId: asAirportId('APT_CEN'),
          destinationId: asAirportId('APT_EST'),
          fareCents: 22_000,
        },
        {
          kind: 'UpsertService',
          serviceId: asServiceId('SVC_EW'),
          originId: asAirportId('APT_EST'),
          destinationId: asAirportId('APT_WST'),
          fareCents: 30_000,
        },
        {
          kind: 'UpsertService',
          serviceId: asServiceId('SVC_WE'),
          originId: asAirportId('APT_WST'),
          destinationId: asAirportId('APT_EST'),
          fareCents: 30_000,
        },
        // R0 at minute 0: WST -> CEN -> EST -> WST
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'nb1' },
          revision: {
            revisionId: asRevisionId('R0'),
            effectiveFromMinute: 0,
            rotations: [
              {
                rotationId: asRotationId('ROT_R0'),
                aircraft: { batchRef: 'nb1' },
                departureMinuteOfWeek: 300,
                legs: [
                  { legId: 'L1', serviceId: asServiceId('SVC_WC'), dwellAfterArrivalMinutes: 60 },
                  { legId: 'L2', serviceId: asServiceId('SVC_CE'), dwellAfterArrivalMinutes: 60 },
                  { legId: 'L3', serviceId: asServiceId('SVC_EW'), dwellAfterArrivalMinutes: 40 },
                ],
              },
            ],
          },
        },
        {
          kind: 'UpsertThroughService',
          throughServiceId: asThroughServiceId('TS_WCE'),
          legServiceIds: [asServiceId('SVC_WC'), asServiceId('SVC_CE')],
          fareCents: 35_000,
        },
        // R1 at week 2 (20,160): intermediate revision STILL operating SVC_WC -> SVC_CW
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'nb1' },
          revision: {
            revisionId: asRevisionId('R1_INTERMEDIATE'),
            effectiveFromMinute: 2 * MINUTES_PER_WEEK,
            rotations: [
              {
                rotationId: asRotationId('ROT_R1'),
                aircraft: { batchRef: 'nb1' },
                departureMinuteOfWeek: 600,
                legs: [
                  { legId: 'L1', serviceId: asServiceId('SVC_WC'), dwellAfterArrivalMinutes: 50 },
                  { legId: 'L2', serviceId: asServiceId('SVC_CW'), dwellAfterArrivalMinutes: 40 },
                ],
              },
            ],
          },
        },
        // R2 at week 4 (40,320): final revision removing SVC_WC (flies WST <-> EST only)
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'nb1' },
          revision: {
            revisionId: asRevisionId('R2_FINAL'),
            effectiveFromMinute: 4 * MINUTES_PER_WEEK,
            rotations: [
              {
                rotationId: asRotationId('ROT_R2'),
                aircraft: { batchRef: 'nb1' },
                departureMinuteOfWeek: 600,
                legs: [
                  { legId: 'L1', serviceId: asServiceId('SVC_WE'), dwellAfterArrivalMinutes: 60 },
                  { legId: 'L2', serviceId: asServiceId('SVC_EW'), dwellAfterArrivalMinutes: 40 },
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

    // 1. Attempting to cancel SVC_WC + TS_WCE at week 2 (20,160) MUST FAIL because intermediate R1 [20160, 40320) uses SVC_WC!
    const badIntermediate = applyCommandBatch({
      state,
      batch: makeBatch('b-cancel-w2', AIRLINE_A, 0, [
        { kind: 'CancelThroughService', throughServiceId: asThroughServiceId('TS_WCE'), effectiveFromMinute: 2 * MINUTES_PER_WEEK },
        { kind: 'CancelService', serviceId: asServiceId('SVC_WC'), effectiveFromMinute: 2 * MINUTES_PER_WEEK },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(badIntermediate.ok).toBe(false);
    if (!badIntermediate.ok) {
      expect(badIntermediate.error.code).toBe('SCHEDULE_TRANSITION');
      expect(badIntermediate.error.details?.reason).toBe('REVISION_REFERENCES_DISCONTINUED_SERVICE');
      expect(badIntermediate.error.details?.revisionId).toBe('R1_INTERMEDIATE');
    }

    // 2. Attempting to cancel SVC_WC at week 4 (40,320) WITHOUT cancelling dependent TS_WCE MUST FAIL!
    const missingThroughCancel = applyCommandBatch({
      state,
      batch: makeBatch('b-cancel-no-ts', AIRLINE_A, 0, [
        { kind: 'CancelService', serviceId: asServiceId('SVC_WC'), effectiveFromMinute: 4 * MINUTES_PER_WEEK },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(missingThroughCancel.ok).toBe(false);
    if (!missingThroughCancel.ok) {
      expect(missingThroughCancel.error.details?.reason).toBe('DEPENDENT_THROUGH_SERVICE_ACTIVE_AFTER_CUTOFF');
    }

    // 3. Cancelling both TS_WCE and SVC_WC at week 4 (40,320) SUCCEEDS and preserves pre-cutoff bookability!
    const validCancel = applyCommandBatch({
      state,
      batch: makeBatch('b-cancel-w4', AIRLINE_A, 0, [
        { kind: 'CancelThroughService', throughServiceId: asThroughServiceId('TS_WCE'), effectiveFromMinute: 4 * MINUTES_PER_WEEK },
        { kind: 'CancelService', serviceId: asServiceId('SVC_WC'), effectiveFromMinute: 4 * MINUTES_PER_WEEK },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(validCancel.ok).toBe(true);
    if (validCancel.ok) {
      const svc = validCancel.state.services['SVC_WC'];
      expect(svc?.lifecycle).toBe('discontinuing');
      expect(svc).toBeDefined();
      if (svc) {
        // Pre-cutoff week 2 occurrence (minute 20,760 < 40,320) remains bookable!
        expect(isServiceOccurrenceBookable(svc, asSimMinute(20_760), asSimMinute(0))).toBe(true);
        // At/post-cutoff occurrence (minute 40,320) is NOT bookable!
        expect(isServiceOccurrenceBookable(svc, asSimMinute(40_320), asSimMinute(0))).toBe(false);
      }
      // Physical legs of R0 and R1 are still intact!
      expect(validCancel.state.services['SVC_CE']?.lifecycle).toBe('active');
    }
  });
});

describe('M1-B global rolling 60/15-minute slot validator across staggered carriers and carry-out arrivals', () => {
  // Tight slot cap on APT_WST: C60 = 4, C15 = 2!
  const tightCatalog = createCatalogIndex(buildSyntheticCatalog({ wstC60: 4, wstC15: 2 }), {
    'APT_WST:APT_EST': asDistanceMeters(1_200_000), // 120m + 20m = 140m block on AC_NB
    'APT_EST:APT_WST': asDistanceMeters(1_200_000), // 140m block on AC_NB
  });

  it('enforces half-open [t, t+15) boundary stacking, cross-week wrap, carry-out bridge conflicts, and distant-future equivalence', () => {
    let state = createBaseWorld();

    // Carrier Alpha buys 2 aircraft at WST; Carrier Bravo buys 1 aircraft at EST.
    const initA = applyCommandBatch({
      state,
      batch: makeBatch('b-slot-init-a', AIRLINE_A, 0, [
        { kind: 'BuyAircraft', ref: 'a1', typeId: asAircraftTypeId('AC_NB'), baseId: asAirportId('APT_WST') },
        { kind: 'BuyAircraft', ref: 'a2', typeId: asAircraftTypeId('AC_NB'), baseId: asAirportId('APT_WST') },
        {
          kind: 'UpsertService',
          serviceId: asServiceId('A_WE'),
          originId: asAirportId('APT_WST'),
          destinationId: asAirportId('APT_EST'),
          fareCents: 20_000,
        },
        {
          kind: 'UpsertService',
          serviceId: asServiceId('A_EW'),
          originId: asAirportId('APT_EST'),
          destinationId: asAirportId('APT_WST'),
          fareCents: 20_000,
        },
        // AC_0001 departs WST at Sunday 23:55 (10,075) -> arrives EST 140m later, returns to WST at Monday 05:15 (315)
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'a1' },
          revision: {
            revisionId: asRevisionId('RA1_0'),
            effectiveFromMinute: 0,
            rotations: [
              {
                rotationId: asRotationId('ROTA1'),
                aircraft: { batchRef: 'a1' },
                departureMinuteOfWeek: 10_075,
                legs: [
                  { legId: 'L1', serviceId: asServiceId('A_WE'), dwellAfterArrivalMinutes: 40 },
                  { legId: 'L2', serviceId: asServiceId('A_EW'), dwellAfterArrivalMinutes: 40 },
                ],
              },
            ],
          },
        },
        // AC_0002 departs WST at Monday 00:05 (5) -> [10075, 10090) has 10075 and 10085 = 2 movements <= C15=2!
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'a2' },
          revision: {
            revisionId: asRevisionId('RA2_0'),
            effectiveFromMinute: 0,
            rotations: [
              {
                rotationId: asRotationId('ROTA2'),
                aircraft: { batchRef: 'a2' },
                departureMinuteOfWeek: 5,
                legs: [
                  { legId: 'L1', serviceId: asServiceId('A_WE'), dwellAfterArrivalMinutes: 40 },
                  { legId: 'L2', serviceId: asServiceId('A_EW'), dwellAfterArrivalMinutes: 40 },
                ],
              },
            ],
          },
        },
      ]),
      catalog: tightCatalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(initA.ok).toBe(true);
    if (!initA.ok) return;
    state = initA.state;

    // Carrier Bravo tries to arrive at WST at Monday 00:09 (ring minute 9 => 10,089 inside [10075, 10090)):
    // 3rd movement in wrapped 15m window [10075, 10090) => REJECTED with SLOT_LIMIT!
    // (Departing EST at 10,080 - 131 = 9,949 arrives WST at 9,949 + 140 = 10,089 => ring minute 9!)
    const wrapConflictB = applyCommandBatch({
      state,
      batch: makeBatch('b-wrap-conflict', AIRLINE_B, 0, [
        { kind: 'BuyAircraft', ref: 'b1', typeId: asAircraftTypeId('AC_NB'), baseId: asAirportId('APT_EST') },
        {
          kind: 'UpsertService',
          serviceId: asServiceId('B_EW'),
          originId: asAirportId('APT_EST'),
          destinationId: asAirportId('APT_WST'),
          fareCents: 20_000,
        },
        {
          kind: 'UpsertService',
          serviceId: asServiceId('B_WE'),
          originId: asAirportId('APT_WST'),
          destinationId: asAirportId('APT_EST'),
          fareCents: 20_000,
        },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'b1' },
          revision: {
            revisionId: asRevisionId('RB1_WRAP'),
            effectiveFromMinute: 0,
            rotations: [
              {
                rotationId: asRotationId('ROTB1'),
                aircraft: { batchRef: 'b1' },
                departureMinuteOfWeek: 9_949, // arrives WST at ring minute 9!
                legs: [
                  { legId: 'L1', serviceId: asServiceId('B_EW'), dwellAfterArrivalMinutes: 60 },
                  { legId: 'L2', serviceId: asServiceId('B_WE'), dwellAfterArrivalMinutes: 40 },
                ],
              },
            ],
          },
        },
      ]),
      catalog: tightCatalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(wrapConflictB.ok).toBe(false);
    if (!wrapConflictB.ok) {
      expect(wrapConflictB.error.code).toBe('SLOT_LIMIT');
      expect(wrapConflictB.error.details?.reason).toBe('ROLLING_15_SLOT_EXCEEDED');
    }

    // Half-open exact boundary: arriving at ring minute 10 (10,090 is OUTSIDE [10075, 10090),
    // and [5, 20) only has 5 and 10 = 2 <= 2!) => ACCEPTED!
    const exactBoundaryOkB = applyCommandBatch({
      state,
      batch: makeBatch('b-wrap-exact-ok', AIRLINE_B, 0, [
        { kind: 'BuyAircraft', ref: 'b1', typeId: asAircraftTypeId('AC_NB'), baseId: asAirportId('APT_EST') },
        {
          kind: 'UpsertService',
          serviceId: asServiceId('B_EW'),
          originId: asAirportId('APT_EST'),
          destinationId: asAirportId('APT_WST'),
          fareCents: 20_000,
        },
        {
          kind: 'UpsertService',
          serviceId: asServiceId('B_WE'),
          originId: asAirportId('APT_WST'),
          destinationId: asAirportId('APT_EST'),
          fareCents: 20_000,
        },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'b1' },
          revision: {
            revisionId: asRevisionId('RB1_OK'),
            effectiveFromMinute: 0,
            rotations: [
              {
                rotationId: asRotationId('ROTB1'),
                aircraft: { batchRef: 'b1' },
                departureMinuteOfWeek: 9_950, // arrives WST at exact ring minute 10!
                legs: [
                  { legId: 'L1', serviceId: asServiceId('B_EW'), dwellAfterArrivalMinutes: 60 },
                  { legId: 'L2', serviceId: asServiceId('B_WE'), dwellAfterArrivalMinutes: 40 },
                ],
              },
            ],
          },
        },
      ]),
      catalog: tightCatalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(exactBoundaryOkB.ok).toBe(true);
    if (!exactBoundaryOkB.ok) return;
    state = exactBoundaryOkB.state;

    // Staggered carry-out bridge conflict at week 12 (distant future, > 8 weeks = 120,960):
    // At week 12 (120,960), Carrier Alpha moves AC_0001 (which in week 11 departed WST at 11*10080 + 10075 = 120,955,
    // returning as a CARRY-OUT arrival to WST at 120,955 + 140 + 40 + 140 = 121,275 -> minute 315 of week 12!)
    // to a new revision effective at 121,400 (after carry-out completes), while AC_0002 + Carrier Bravo
    // ALREADY stage revisions at week 12 placing 2 movements at WST in [121,270, 121,280)!
    // In the final steady-state ring, AC_0001 no longer lands at minute 315 (so steady-state only has 2 <= 2),
    // BUT during the week-12 transition bridge, AC_0001's carry-out arrival at 121,275 creates 3 > 2 in [121,270, 121,285)!
    const ac1Id = initA.state.schedules['AC_0001']?.aircraftId;
    const ac2Id = initA.state.schedules['AC_0002']?.aircraftId;
    expect(ac1Id).toBeDefined();
    expect(ac2Id).toBeDefined();
    if (!ac1Id || !ac2Id) return;

    const setupBridgeA = applyCommandBatch({
      state,
      batch: makeBatch('b-bridge-a', AIRLINE_A, 0, [
        // AC_0001 switches at 121,400 to depart at minute 2,000 instead of 10,075
        {
          kind: 'SetAircraftSchedule',
          aircraft: { aircraftId: ac1Id },
          revision: {
            revisionId: asRevisionId('RA1_W12'),
            effectiveFromMinute: 12 * MINUTES_PER_WEEK + 440, // 121,400
            rotations: [
              {
                rotationId: asRotationId('ROTA1_NEW'),
                aircraft: { aircraftId: ac1Id },
                departureMinuteOfWeek: 2_000,
                legs: [
                  { legId: 'L1', serviceId: asServiceId('A_WE'), dwellAfterArrivalMinutes: 40 },
                  { legId: 'L2', serviceId: asServiceId('A_EW'), dwellAfterArrivalMinutes: 40 },
                ],
              },
            ],
          },
        },
        // AC_0002 switches at week 12 (120,960) to depart WST at minute 310 (121,270)
        {
          kind: 'SetAircraftSchedule',
          aircraft: { aircraftId: ac2Id },
          revision: {
            revisionId: asRevisionId('RA2_W12'),
            effectiveFromMinute: 12 * MINUTES_PER_WEEK,
            rotations: [
              {
                rotationId: asRotationId('ROTA2_NEW'),
                aircraft: { aircraftId: ac2Id },
                departureMinuteOfWeek: 310, // 121,270 at WST!
                legs: [
                  { legId: 'L1', serviceId: asServiceId('A_WE'), dwellAfterArrivalMinutes: 40 },
                  { legId: 'L2', serviceId: asServiceId('A_EW'), dwellAfterArrivalMinutes: 40 },
                ],
              },
            ],
          },
        },
      ]),
      catalog: tightCatalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(setupBridgeA.ok).toBe(true);
    if (!setupBridgeA.ok) return;

    // Differential test on valid distant-future state: optimized regime/bridge check === full expansion!
    const fastValid = validateGlobalAirportSlots({
      state: setupBridgeA.state,
      nextBoundaryMinute: asSimMinute(0),
      catalog: tightCatalog,
      forceFullExpansion: false,
    });
    const fullValid = validateGlobalAirportSlots({
      state: setupBridgeA.state,
      nextBoundaryMinute: asSimMinute(0),
      catalog: tightCatalog,
      forceFullExpansion: true,
    });
    expect(fastValid.ok).toBe(true);
    expect(fullValid.ok).toBe(true);

    // Now Carrier Bravo buys a second aircraft b2 at EST and stages a week-12 schedule arriving at WST at minute 318 (121,278).
    // In steady-state post-week-12 rings, WST around minute 310..325 only has AC_0002 (310) and b2 (318) = 2 <= C15=2,
    // BUT during the week-12 transition bridge, AC_0001's week-11->12 carry-out arrival at 121,275 stacks to 3 > 2 in [121,270, 121,285)!
    const bridgeConflictB = applyCommandBatch({
      state: setupBridgeA.state,
      batch: makeBatch('b-bridge-conflict', AIRLINE_B, 0, [
        { kind: 'BuyAircraft', ref: 'b2', typeId: asAircraftTypeId('AC_NB'), baseId: asAirportId('APT_EST') },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'b2' },
          revision: {
            revisionId: asRevisionId('RB2_W12_CONFLICT'),
            effectiveFromMinute: 12 * MINUTES_PER_WEEK,
            rotations: [
              {
                rotationId: asRotationId('ROTB2_NEW'),
                aircraft: { batchRef: 'b2' },
                departureMinuteOfWeek: 178, // 178 + 140 = 318 arrival at WST (121,278)!
                legs: [
                  { legId: 'L1', serviceId: asServiceId('B_EW'), dwellAfterArrivalMinutes: 60 },
                  { legId: 'L2', serviceId: asServiceId('B_WE'), dwellAfterArrivalMinutes: 40 },
                ],
              },
            ],
          },
        },
      ]),
      catalog: tightCatalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(bridgeConflictB.ok).toBe(false);
    if (!bridgeConflictB.ok) {
      expect(bridgeConflictB.error.code).toBe('SLOT_LIMIT');
      expect(bridgeConflictB.error.details?.scope).toBe('transition');
    }
  });
});
