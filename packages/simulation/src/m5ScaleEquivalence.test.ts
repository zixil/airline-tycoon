import { describe, expect, it } from 'vitest';
import {
  MINUTES_PER_WEEK,
  allocateLargestRemainder,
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
  compareCodepoint,
  createSeededRng,
  type AirportFixture,
  type AirlineId,
  type CatalogBundle,
  type CommandBatch,
  type CommandEnvelope,
} from '@airline-tycoon/shared';
import {
  PACKED_DEMAND_OVERFLOW_SENTINEL,
  PASSENGER_SEGMENTS,
  advanceWeek,
  allocateBookingEpoch,
  applyCommandBatch,
  clearCatalogDistanceCacheForTesting,
  clearEpochItineraryPoolCacheForTesting,
  clearStaticCatalogDemandCacheForTesting,
  computeHaversineDistanceMeters,
  computeWorldStateHash,
  createCatalogIndex,
  createInitialWorldState,
  decodeSegmentCode,
  deriveCohortId,
  derivePackedCohortTimingBounds,
  deserializeWorldStateFromJson,
  enumerateCohortCandidates,
  enumerateCohortCandidatesReference,
  estimateAirportRunwayCapacity,
  generateCohortsForBookingEpoch,
  generateCohortsForBookingEpochReference,
  generatePackedCohortsForBookingEpoch,
  getOrBuildCachedEpochItineraryPool,
  serializeWorldStateToJson,
  splitDemandBySegment,
  splitSegmentInto84LocalAnchors,
  splitSegmentInto84LocalAnchorsReference,
  validateWorldStateInvariants,
  type CatalogIndex,
  type WorldState,
} from './index.js';

function loadMvp100CatalogBundle(): CatalogBundle {
  const namedCore: AirportFixture[] = [
    {
      id: asAirportId('APT_WST'),
      iataCode: 'WST',
      icaoCode: 'KWST',
      name: 'Westgate International',
      city: 'Westgate',
      country: 'Pacifica',
      region: 'NA',
      latitudeMicrodeg: 37_621_300,
      longitudeMicrodeg: -122_379_000,
      elevationMeters: 4,
      populationCatchment: 5_200_000,
      incomeIndexBps: 12_800,
      tourismIndexBps: 11_800,
      runwayCount: 3,
      longestRunwayMeters: 3_650,
      runwayEfficiencyBps: 8_500,
      capacityProvenance: 'published',
      capacitySourceVersion: 'synthetic-m5-eq-v1',
      movementsPerHour: 98,
      movementsPer15Minutes: 30,
      departureFeeCents: 185_000,
      arrivalFeeCents: 185_000,
      utcOffsetMinutes: -480,
    },
    {
      id: asAirportId('APT_EST'),
      iataCode: 'EST',
      icaoCode: 'KEST',
      name: 'Eastport Harbor',
      city: 'Eastport',
      country: 'Atlantica',
      region: 'NA',
      latitudeMicrodeg: 40_641_300,
      longitudeMicrodeg: -73_778_100,
      elevationMeters: 4,
      populationCatchment: 8_800_000,
      incomeIndexBps: 13_400,
      tourismIndexBps: 12_500,
      runwayCount: 3,
      longestRunwayMeters: 3_800,
      runwayEfficiencyBps: 9_000,
      capacityProvenance: 'published',
      capacitySourceVersion: 'synthetic-m5-eq-v1',
      movementsPerHour: 104,
      movementsPer15Minutes: 32,
      departureFeeCents: 215_000,
      arrivalFeeCents: 215_000,
      utcOffsetMinutes: -300,
    },
    {
      id: asAirportId('APT_PAC'),
      iataCode: 'PAC',
      icaoCode: 'KPAC',
      name: 'Pacific Basin Metro',
      city: 'Solaria',
      country: 'Pacifica',
      region: 'NA',
      latitudeMicrodeg: 33_941_600,
      longitudeMicrodeg: -118_408_500,
      elevationMeters: 38,
      populationCatchment: 9_600_000,
      incomeIndexBps: 12_600,
      tourismIndexBps: 13_200,
      runwayCount: 4,
      longestRunwayMeters: 3_900,
      runwayEfficiencyBps: 8_800,
      capacityProvenance: 'published',
      capacitySourceVersion: 'synthetic-m5-eq-v1',
      movementsPerHour: 124,
      movementsPer15Minutes: 38,
      departureFeeCents: 205_000,
      arrivalFeeCents: 205_000,
      utcOffsetMinutes: -480,
    },
    {
      id: asAirportId('APT_LKS'),
      iataCode: 'LKS',
      icaoCode: 'KLKS',
      name: 'Great Lakes Central',
      city: 'Laketon',
      country: 'Midland',
      region: 'NA',
      latitudeMicrodeg: 41_974_200,
      longitudeMicrodeg: -87_907_300,
      elevationMeters: 204,
      populationCatchment: 6_800_000,
      incomeIndexBps: 12_200,
      tourismIndexBps: 10_800,
      runwayCount: 4,
      longestRunwayMeters: 3_960,
      runwayEfficiencyBps: 8_600,
      capacityProvenance: 'published',
      capacitySourceVersion: 'synthetic-m5-eq-v1',
      movementsPerHour: 120,
      movementsPer15Minutes: 36,
      departureFeeCents: 195_000,
      arrivalFeeCents: 195_000,
      utcOffsetMinutes: -360,
    },
    {
      id: asAirportId('APT_TXH'),
      iataCode: 'TXH',
      icaoCode: 'KTXH',
      name: 'Lone Prairie Hub',
      city: 'Praxton',
      country: 'Midland',
      region: 'NA',
      latitudeMicrodeg: 32_899_800,
      longitudeMicrodeg: -97_040_300,
      elevationMeters: 185,
      populationCatchment: 5_900_000,
      incomeIndexBps: 11_900,
      tourismIndexBps: 10_200,
      runwayCount: 4,
      longestRunwayMeters: 3_850,
      runwayEfficiencyBps: 8_600,
      capacityProvenance: 'published',
      capacitySourceVersion: 'synthetic-m5-eq-v1',
      movementsPerHour: 120,
      movementsPer15Minutes: 36,
      departureFeeCents: 180_000,
      arrivalFeeCents: 180_000,
      utcOffsetMinutes: -360,
    },
  ];

  // Fill to 100 global synthetic airports spanning UTC-12 (-720) through UTC+14 (+840) and trans-Pacific longitudes.
  const rng = createSeededRng('m5a-eq-100-airports-v1');
  const offsets = [-720, -600, -480, -360, -300, -180, 0, 60, 120, 240, 330, 480, 540, 600, 720, 840];
  const regions = ['NA', 'EU', 'APAC', 'LATAM', 'MEA', 'OC'];
  const airports: AirportFixture[] = [...namedCore];

  for (let i = airports.length; i < 100; i += 1) {
    const num = String(i + 1).padStart(3, '0');
    const lat = rng.nextInt(-42_000_000, 58_000_000);
    const lon = rng.nextInt(-175_000_000, 178_000_000);
    const runwayCount = rng.nextInt(1, 4);
    const eff = rng.nextInt(8_000, 9_500);
    const cap = estimateAirportRunwayCapacity({ runwayCount, runwayEfficiencyBps: eff });
    const utcOffsetMinutes = offsets[i % offsets.length] ?? 0;
    const region = regions[i % regions.length] ?? 'NA';
    const d1 = String.fromCharCode(65 + Math.floor(i / 26));
    const d2 = String.fromCharCode(65 + (i % 26));
    const iataCode = `Q${d1}${d2}`;
    airports.push({
      id: asAirportId(`APT_S${num}`),
      iataCode,
      icaoCode: `K${iataCode}`,
      name: `Synthetic Global Airport ${num}`,
      city: `City ${num}`,
      country: `Country ${String((i % 10) + 1)}`,
      region,
      latitudeMicrodeg: lat,
      longitudeMicrodeg: lon,
      elevationMeters: rng.nextInt(5, 450),
      populationCatchment: rng.nextInt(80_000, 4_200_000),
      incomeIndexBps: rng.nextInt(8_200, 13_200),
      tourismIndexBps: rng.nextInt(8_400, 13_000),
      runwayCount,
      longestRunwayMeters: rng.nextInt(2_200, 3_900),
      runwayEfficiencyBps: eff,
      capacityProvenance: 'estimated',
      capacitySourceVersion: 'synthetic-m5-eq-v1',
      movementsPerHour: cap.movementsPerHour,
      movementsPer15Minutes: cap.movementsPer15Minutes,
      departureFeeCents: 95_000,
      arrivalFeeCents: 95_000,
      utcOffsetMinutes,
    });
  }

  return {
    catalogId: asCatalogId('cat-m5a-eq-100-v1'),
    version: '1.0.0-m5a-eq',
    provenance: 'original-synthetic-m5a-equivalence-fixture',
    licenseId: 'PROJECT-SYNTHETIC-M5A',
    airports,
    aircraftTypes: [
      {
        id: asAircraftTypeId('AC_NB_130'),
        modelCode: 'SYN-N130',
        manufacturer: 'AeroSynth',
        name: 'Compact Narrowbody 132',
        economySeats: 132,
        rangeMeters: 5_200_000,
        cruiseKmh: 830,
        turnaroundMinutes: 35,
        fuelBurnKgPerKmMilli: 2_350,
        fixedFuelKgMilli: 270_000,
        maintenanceCentsPerBlockHour: 158_000,
        crewCentsPerBlockHour: 118_000,
        purchasePriceCents: '4400000000',
        minRunwayLengthMeters: 1_850,
      },
      {
        id: asAircraftTypeId('AC_NB_180'),
        modelCode: 'SYN-N180',
        manufacturer: 'AeroSynth',
        name: 'Narrowbody 180',
        economySeats: 180,
        rangeMeters: 6_100_000,
        cruiseKmh: 840,
        turnaroundMinutes: 40,
        fuelBurnKgPerKmMilli: 2_650,
        fixedFuelKgMilli: 320_000,
        maintenanceCentsPerBlockHour: 185_000,
        crewCentsPerBlockHour: 135_000,
        purchasePriceCents: '5200000000',
        minRunwayLengthMeters: 2_050,
      },
      {
        id: asAircraftTypeId('AC_NB_220LR'),
        modelCode: 'SYN-N220LR',
        manufacturer: 'AeroSynth',
        name: 'Narrowbody 220 Long Range',
        economySeats: 220,
        rangeMeters: 8_400_000,
        cruiseKmh: 855,
        turnaroundMinutes: 45,
        fuelBurnKgPerKmMilli: 2_900,
        fixedFuelKgMilli: 365_000,
        maintenanceCentsPerBlockHour: 215_000,
        crewCentsPerBlockHour: 155_000,
        purchasePriceCents: '6800000000',
        minRunwayLengthMeters: 2_350,
      },
    ],
  };
}

const WORLD_ID = asWorldId('world-m5a-equivalence');
const AIRLINE_A = asAirlineId('AIR_M5_A');
const AIRLINE_B = asAirlineId('AIR_M5_B');
const AIRLINE_C = asAirlineId('AIR_M5_C');

function makeBatch(
  batchId: string,
  airlineId: AirlineId,
  commands: readonly CommandEnvelope['command'][],
  expectedVersion = 0,
): CommandBatch {
  return {
    id: asBatchId(batchId),
    commands: commands.map((command, idx) => ({
      id: asCommandId(`${batchId}-c${String(idx + 1)}`),
      worldId: WORLD_ID,
      airlineId,
      expectedVersion,
      command,
    })),
  };
}

function buildMultiCarrierMvp100World(params: {
  readonly catalog: CatalogIndex;
  readonly pruneCompletedBookings?: boolean;
}): WorldState {
  const { catalog } = params;
  const init = createInitialWorldState({
    worldId: WORLD_ID,
    ownerId: 'owner-m5a',
    name: 'M5-A Differential World',
    seed: 'm5a-differential-seed-v1',
    catalogId: catalog.catalogId,
    catalogVersion: catalog.version,
    maxPartnersPerAirline: 3,
    ...(params.pruneCompletedBookings !== undefined
      ? { pruneCompletedBookings: params.pruneCompletedBookings }
      : {}),
    airlines: [
      {
        id: AIRLINE_A,
        name: 'Alpha Trunk',
        isHuman: true,
        homeAirportId: asAirportId('APT_WST'),
        startingCashCents: 40_000_000_000n,
      },
      {
        id: AIRLINE_B,
        name: 'Bravo Partner',
        isHuman: false,
        homeAirportId: asAirportId('APT_LKS'),
        startingCashCents: 40_000_000_000n,
      },
      {
        id: AIRLINE_C,
        name: 'Charlie Independent',
        isHuman: false,
        homeAirportId: asAirportId('APT_EST'),
        startingCashCents: 40_000_000_000n,
      },
    ],
  });

  let state = init.state;

  // Airline A: Hub at APT_WST -> APT_LKS -> APT_EST (triangle + ThroughService) AND cross-week Sunday-night flight!
  const batchA = makeBatch('b-init-a', AIRLINE_A, [
    {
      kind: 'BuyAircraft',
      ref: 'ac-a1',
      typeId: asAircraftTypeId('AC_NB_180'),
      baseId: asAirportId('APT_WST'),
    },
    {
      kind: 'BuyAircraft',
      ref: 'ac-a2',
      typeId: asAircraftTypeId('AC_NB_220LR'),
      baseId: asAirportId('APT_WST'),
    },
    {
      kind: 'UpsertService',
      serviceId: asServiceId('SVC_A_WST_LKS'),
      originId: asAirportId('APT_WST'),
      destinationId: asAirportId('APT_LKS'),
      fareCents: 36_000,
    },
    {
      kind: 'UpsertService',
      serviceId: asServiceId('SVC_A_LKS_EST'),
      originId: asAirportId('APT_LKS'),
      destinationId: asAirportId('APT_EST'),
      fareCents: 22_000,
    },
    {
      kind: 'UpsertService',
      serviceId: asServiceId('SVC_A_EST_WST'),
      originId: asAirportId('APT_EST'),
      destinationId: asAirportId('APT_WST'),
      fareCents: 48_000,
    },
    {
      kind: 'UpsertThroughService',
      throughServiceId: asThroughServiceId('TSVC_A_WST_EST'),
      legServiceIds: [asServiceId('SVC_A_WST_LKS'), asServiceId('SVC_A_LKS_EST')],
      fareCents: 51_000,
    },
    {
      kind: 'UpsertService',
      serviceId: asServiceId('SVC_A_WST_PAC'),
      originId: asAirportId('APT_WST'),
      destinationId: asAirportId('APT_PAC'),
      fareCents: 14_000,
    },
    {
      kind: 'UpsertService',
      serviceId: asServiceId('SVC_A_PAC_WST'),
      originId: asAirportId('APT_PAC'),
      destinationId: asAirportId('APT_WST'),
      fareCents: 14_000,
    },
    {
      kind: 'SetAircraftSchedule',
      aircraft: { batchRef: 'ac-a1' },
      revision: {
        revisionId: asRevisionId('REV_A1_0'),
        effectiveFromMinute: 0,
        rotations: [0, 2, 4].map((day) => ({
          rotationId: asRotationId(`ROT_A1_D${String(day)}`),
          aircraft: { batchRef: 'ac-a1' },
          departureMinuteOfWeek: day * 1_440 + 420,
          legs: [
            { legId: 'L1', serviceId: asServiceId('SVC_A_WST_LKS'), dwellAfterArrivalMinutes: 60 },
            { legId: 'L2', serviceId: asServiceId('SVC_A_LKS_EST'), dwellAfterArrivalMinutes: 60 },
            { legId: 'L3', serviceId: asServiceId('SVC_A_EST_WST'), dwellAfterArrivalMinutes: 45 },
          ],
        })),
      },
    },
    {
      kind: 'SetAircraftSchedule',
      aircraft: { batchRef: 'ac-a2' },
      revision: {
        revisionId: asRevisionId('REV_A2_0'),
        effectiveFromMinute: 0,
        rotations: [
          {
            rotationId: asRotationId('ROT_A2_TUE'),
            aircraft: { batchRef: 'ac-a2' },
            departureMinuteOfWeek: 2_000,
            legs: [
              { legId: 'L1', serviceId: asServiceId('SVC_A_WST_PAC'), dwellAfterArrivalMinutes: 50 },
              { legId: 'L2', serviceId: asServiceId('SVC_A_PAC_WST'), dwellAfterArrivalMinutes: 45 },
            ],
          },
          // Cross-week Sunday-night rotation departing 9,990 (arrives in Week W+1)!
          {
            rotationId: asRotationId('ROT_A2_SUN_WRAP'),
            aircraft: { batchRef: 'ac-a2' },
            departureMinuteOfWeek: 9_990,
            legs: [
              { legId: 'L1', serviceId: asServiceId('SVC_A_WST_LKS'), dwellAfterArrivalMinutes: 60 },
              { legId: 'L2', serviceId: asServiceId('SVC_A_LKS_EST'), dwellAfterArrivalMinutes: 60 },
              { legId: 'L3', serviceId: asServiceId('SVC_A_EST_WST'), dwellAfterArrivalMinutes: 45 },
            ],
          },
        ],
      },
    },
    {
      kind: 'OfferPartnership',
      partnerAirlineId: AIRLINE_B,
    },
  ]);

  const resA = applyCommandBatch({
    state,
    batch: batchA,
    catalog,
    nextBoundaryMinute: asSimMinute(0),
    materializeOccurrences: true,
  });
  if (!resA.ok) {
    throw new Error(`Setup batch A failed: ${resA.error.message}`);
  }
  state = resA.state;

  const pendingOfferToB = Object.values(state.partnershipOffers).find(
    (o) => o.status === 'pending' && o.toAirlineId === AIRLINE_B,
  );
  if (!pendingOfferToB) {
    throw new Error('Expected pending partnership offer to AIRLINE_B');
  }

  // Airline B accepts partnership with Airline A and schedules banked feeder rotations out of APT_LKS -> APT_TXH.
  const batchB = makeBatch('b-init-b', AIRLINE_B, [
    {
      kind: 'AcceptPartnership',
      offerId: pendingOfferToB.id,
    },
    {
      kind: 'BuyAircraft',
      ref: 'ac-b1',
      typeId: asAircraftTypeId('AC_NB_130'),
      baseId: asAirportId('APT_LKS'),
    },
    {
      kind: 'UpsertService',
      serviceId: asServiceId('SVC_B_LKS_TXH'),
      originId: asAirportId('APT_LKS'),
      destinationId: asAirportId('APT_TXH'),
      fareCents: 21_500,
    },
    {
      kind: 'UpsertService',
      serviceId: asServiceId('SVC_B_TXH_LKS'),
      originId: asAirportId('APT_TXH'),
      destinationId: asAirportId('APT_LKS'),
      fareCents: 21_500,
    },
    {
      kind: 'SetAircraftSchedule',
      aircraft: { batchRef: 'ac-b1' },
      revision: {
        revisionId: asRevisionId('REV_B1_0'),
        effectiveFromMinute: 0,
        rotations: [0, 2, 4, 6].map((day) => ({
          rotationId: asRotationId(`ROT_B1_D${String(day)}`),
          aircraft: { batchRef: 'ac-b1' },
          // Banked ~95m after Airline A's arrival into APT_LKS (including Monday early-morning after Sunday wrap!).
          departureMinuteOfWeek: day === 6 ? 190 : day * 1_440 + 760,
          legs: [
            { legId: 'L1', serviceId: asServiceId('SVC_B_LKS_TXH'), dwellAfterArrivalMinutes: 45 },
            { legId: 'L2', serviceId: asServiceId('SVC_B_TXH_LKS'), dwellAfterArrivalMinutes: 40 },
          ],
        })),
      },
    },
  ]);

  const resB = applyCommandBatch({
    state,
    batch: batchB,
    catalog,
    nextBoundaryMinute: asSimMinute(0),
    materializeOccurrences: true,
  });
  if (!resB.ok) {
    throw new Error(`Setup batch B failed: ${resB.error.message}`);
  }
  state = resB.state;

  // Airline C (no partnership -> self-transfer joins at APT_EST!) operates APT_EST <-> APT_TXH.
  const batchC = makeBatch('b-init-c', AIRLINE_C, [
    {
      kind: 'BuyAircraft',
      ref: 'ac-c1',
      typeId: asAircraftTypeId('AC_NB_130'),
      baseId: asAirportId('APT_EST'),
    },
    {
      kind: 'UpsertService',
      serviceId: asServiceId('SVC_C_EST_TXH'),
      originId: asAirportId('APT_EST'),
      destinationId: asAirportId('APT_TXH'),
      fareCents: 26_000,
    },
    {
      kind: 'UpsertService',
      serviceId: asServiceId('SVC_C_TXH_EST'),
      originId: asAirportId('APT_TXH'),
      destinationId: asAirportId('APT_EST'),
      fareCents: 26_000,
    },
    {
      kind: 'SetAircraftSchedule',
      aircraft: { batchRef: 'ac-c1' },
      revision: {
        revisionId: asRevisionId('REV_C1_0'),
        effectiveFromMinute: 0,
        rotations: [0, 2, 4].map((day) => ({
          rotationId: asRotationId(`ROT_C1_D${String(day)}`),
          aircraft: { batchRef: 'ac-c1' },
          departureMinuteOfWeek: day * 1_440 + 1_040,
          legs: [
            { legId: 'L1', serviceId: asServiceId('SVC_C_EST_TXH'), dwellAfterArrivalMinutes: 45 },
            { legId: 'L2', serviceId: asServiceId('SVC_C_TXH_EST'), dwellAfterArrivalMinutes: 40 },
          ],
        })),
      },
    },
  ]);

  const resC = applyCommandBatch({
    state,
    batch: batchC,
    catalog,
    nextBoundaryMinute: asSimMinute(0),
    materializeOccurrences: true,
  });
  if (!resC.ok) {
    throw new Error(`Setup batch C failed: ${resC.error.message}`);
  }
  return resC.state;
}

describe('Milestone 5-A Differential Equivalence & Error-Budget Suite', () => {
  it('matches 36-digit reference Haversine distance down to 0 meters across all 9,900 pairs of catalog-mvp-100-v1 and asymmetric overrides', () => {
    clearCatalogDistanceCacheForTesting();
    const bundle = loadMvp100CatalogBundle();
    const catalog = createCatalogIndex(bundle);
    const matrix = catalog.ensureAllPairDistancesComputed();

    const A = catalog.airportCount;
    expect(A).toBe(100);
    expect(matrix.length).toBe(10_000);

    for (let i = 0; i < A; i += 1) {
      const orig = catalog.sortedAirports[i];
      expect(orig).toBeDefined();
      if (!orig) continue;
      expect(matrix[i * A + i]).toBe(0);

      for (let j = i + 1; j < A; j += 1) {
        const dest = catalog.sortedAirports[j];
        if (!dest) continue;
        const expected = computeHaversineDistanceMeters(
          orig.latitudeMicrodeg,
          orig.longitudeMicrodeg,
          dest.latitudeMicrodeg,
          dest.longitudeMicrodeg,
        );
        expect(catalog.getPairDistanceByIndex(i, j)).toBe(expected);
        expect(catalog.getPairDistanceByIndex(j, i)).toBe(expected);
        expect(catalog.getPairDistanceMeters(orig.id, dest.id)).toBe(expected);
      }
    }

    // Verify asymmetric override isolation (`A->B` overridden does not corrupt `B->A`).
    const overridden = createCatalogIndex(bundle, {
      'APT_WST:APT_EST': asDistanceMeters(1_234_567),
    });
    expect(overridden.getPairDistanceMeters(asAirportId('APT_WST'), asAirportId('APT_EST'))).toBe(
      1_234_567,
    );
    expect(
      overridden.getPairDistanceMeters(asAirportId('APT_EST'), asAirportId('APT_WST')),
    ).not.toBe(1_234_567);
  });

  it('matches largest-remainder reference implementations with 0-passenger delta on periodic segment & 84-anchor tables', () => {
    const testDemands: bigint[] = [];
    for (let d = 0n; d <= 1_600n; d += 1n) {
      testDemands.push(d);
    }
    testDemands.push(99_999n, 2_147_483_647n, 5_000_000_123n);

    for (const total of testDemands) {
      const fastSeg = splitDemandBySegment(total);
      const refSeg = allocateLargestRemainder(total, [
        { id: '0_leisure', weight: 70n },
        { id: '1_business', weight: 25n },
        { id: '2_premium', weight: 5n },
      ]);
      expect(fastSeg.leisure).toBe(refSeg[0]?.allocated ?? 0n);
      expect(fastSeg.business).toBe(refSeg[1]?.allocated ?? 0n);
      expect(fastSeg.premium).toBe(refSeg[2]?.allocated ?? 0n);
    }

    for (const seg of PASSENGER_SEGMENTS) {
      for (const total of testDemands) {
        const fastAnchors = splitSegmentInto84LocalAnchors(seg, total);
        const refAnchors = splitSegmentInto84LocalAnchorsReference(seg, total);
        expect(fastAnchors).toEqual(refAnchors);
      }
    }
  });

  it('produces 0-passenger bit-identical cohorts & unreachable totals vs O(A^2) reference generator at Week 0 and Week 1', () => {
    clearStaticCatalogDemandCacheForTesting();
    const bundle = loadMvp100CatalogBundle();
    const catalog = createCatalogIndex(bundle);

    // Pick 35 diverse reachable OD pairs spanning positive and negative UTC offsets.
    const reachableKeys = new Set<string>();
    const reachableCells: number[] = [];
    for (let i = 0; i < 35; i += 1) {
      const oIdx = (i * 3) % catalog.airportCount;
      const dIdx = (i * 7 + 11) % catalog.airportCount;
      if (oIdx === dIdx) continue;
      const orig = catalog.sortedAirports[oIdx];
      const dest = catalog.sortedAirports[dIdx];
      if (!orig || !dest) continue;
      const key = `${orig.id}:${dest.id}`;
      if (!reachableKeys.has(key)) {
        reachableKeys.add(key);
        reachableCells.push(oIdx * catalog.airportCount + dIdx);
      }
    }

    for (const epochMin of [asSimMinute(0), asSimMinute(MINUTES_PER_WEEK)]) {
      const refRes = generateCohortsForBookingEpochReference({
        catalog,
        bookingEpochMinute: epochMin,
        cohortGenerationWatermarkMinute: epochMin,
        reachableOdPairKeys: reachableKeys,
      });

      const sparseRes = generateCohortsForBookingEpoch({
        catalog,
        bookingEpochMinute: epochMin,
        cohortGenerationWatermarkMinute: epochMin,
        reachableOdPairKeys: reachableKeys,
        reachableOdIndices: Uint32Array.from(reachableCells),
      });

      const packedRes = generatePackedCohortsForBookingEpoch({
        catalog,
        bookingEpochMinute: epochMin,
        cohortGenerationWatermarkMinute: epochMin,
        reachableOdPairKeys: reachableKeys,
        reachableOdIndices: Uint32Array.from(reachableCells),
      });

      expect(sparseRes.totalPotentialDemand).toBe(refRes.totalPotentialDemand);
      expect(sparseRes.reachablePotentialDemand).toBe(refRes.reachablePotentialDemand);
      expect(sparseRes.unreachableDemand).toBe(refRes.unreachableDemand);
      expect(sparseRes.cohorts.length).toBe(refRes.cohorts.length);

      const sortedRef = [...refRes.cohorts].sort((a, b) => compareCodepoint(a.id, b.id));
      const sortedSparse = [...sparseRes.cohorts].sort((a, b) => compareCodepoint(a.id, b.id));
      expect(sortedSparse).toEqual(sortedRef);

      // Verify packed TypedArray generator emits the exact same cohorts ALREADY in canonical `compareCodepoint(id)` order!
      expect(packedRes.count).toBe(sortedRef.length);
      expect(packedRes.totalPotentialDemand).toBe(refRes.totalPotentialDemand);
      expect(packedRes.reachablePotentialDemand).toBe(refRes.reachablePotentialDemand);
      expect(packedRes.unreachableDemand).toBe(refRes.unreachableDemand);

      for (let i = 0; i < packedRes.count; i += 1) {
        const expected = sortedRef[i];
        expect(expected).toBeDefined();
        if (!expected) continue;

        const orig = catalog.sortedAirports[packedRes.originIndices[i] ?? 0];
        const dest = catalog.sortedAirports[packedRes.destIndices[i] ?? 0];
        const segSlot = packedRes.segAndSlots[i] ?? 0;
        const segCode = segSlot < 84 ? 0 : segSlot < 168 ? 1 : 2;
        const slotIdx = segSlot - segCode * 84;
        const segment = decodeSegmentCode(segCode);
        const rawDem = packedRes.demands[i] ?? 0;
        const demand =
          rawDem === PACKED_DEMAND_OVERFLOW_SENTINEL
            ? (packedRes.overflowDemands.get(i) ?? 0n)
            : BigInt(rawDem);

        const timing = derivePackedCohortTimingBounds(
          packedRes,
          i,
          orig?.utcOffsetMinutes ?? 0,
        );
        const derivedId = deriveCohortId({
          originId: orig?.id ?? asAirportId('APT_UNK'),
          destinationId: dest?.id ?? asAirportId('APT_UNK'),
          segment,
          localWeekIndex: timing.localWeekIndex,
          windowIndex: slotIdx >>> 1,
          anchorIndex: (slotIdx & 1) as 0 | 1,
        });

        expect(derivedId).toBe(expected.id);
        expect(demand).toBe(expected.potentialTravelers);
        expect(packedRes.utcAnchors[i]).toBe(Number(expected.utcAnchorMinute));
        expect(timing.minEligibleDepartureMinute).toBe(Number(expected.minEligibleDepartureMinute));
        expect(timing.maxEligibleDepartureMinute).toBe(Number(expected.maxEligibleDepartureMinute));
      }
    }
  });

  it('produces 0-cent / 0-passenger bit-identical stateHash across graph-versioned itinerary caching and packed TypedArray recapture', () => {
    clearEpochItineraryPoolCacheForTesting();
    const bundle = loadMvp100CatalogBundle();
    const catalog = createCatalogIndex(bundle);
    const baseState = buildMultiCarrierMvp100World({ catalog });

    // 1. Verify graph-versioned itinerary pool cache hits on unchanged topology and invalidates on fare change.
    const maxDep = MINUTES_PER_WEEK + 2 * 1_440;
    const firstBuild = getOrBuildCachedEpochItineraryPool({
      state: baseState,
      catalog,
      bookingEpochMinute: asSimMinute(0),
      maxDepartureSearchMinute: maxDep,
      allowTransfers: true,
    });
    expect(firstBuild.cacheHit).toBe(false);
    expect(firstBuild.pool.graphReachability?.twoUnitPairCount).toBeGreaterThan(
      firstBuild.pool.graphReachability?.oneUnitPairCount ?? 0,
    );

    const secondBuild = getOrBuildCachedEpochItineraryPool({
      state: baseState,
      catalog,
      bookingEpochMinute: asSimMinute(0),
      maxDepartureSearchMinute: maxDep,
      allowTransfers: true,
    });
    expect(secondBuild.cacheHit).toBe(true);

    // Mutate one fare -> must immediately invalidate cache (`cacheHit === false`).
    const repricedBatch = makeBatch('b-reprice', AIRLINE_A, [
      {
        kind: 'UpsertService',
        serviceId: asServiceId('SVC_A_WST_LKS'),
        originId: asAirportId('APT_WST'),
        destinationId: asAirportId('APT_LKS'),
        fareCents: 39_500,
      },
    ]);
    const repricedRes = applyCommandBatch({
      state: baseState,
      batch: repricedBatch,
      catalog,
      nextBoundaryMinute: asSimMinute(0),
      materializeOccurrences: true,
    });
    expect(repricedRes.ok).toBe(true);
    if (repricedRes.ok) {
      const thirdBuild = getOrBuildCachedEpochItineraryPool({
        state: repricedRes.state,
        catalog,
        bookingEpochMinute: asSimMinute(0),
        maxDepartureSearchMinute: maxDep,
        allowTransfers: true,
      });
      expect(thirdBuild.cacheHit).toBe(false);
    }

    // 2. Verify `enumerateCohortCandidates` vs `enumerateCohortCandidatesReference` across every generated cohort.
    const remSeats = new Map(
      Object.values(baseState.occurrences).map((o) => [o.id, o.capacity - o.reservedSeats]),
    );
    const sampleCohorts = generateCohortsForBookingEpoch({
      catalog,
      bookingEpochMinute: asSimMinute(0),
      cohortGenerationWatermarkMinute: asSimMinute(0),
      reachableOdPairKeys: firstBuild.pool.reachableOdPairKeys,
      ...(firstBuild.pool.reachableOdIndices
        ? { reachableOdIndices: firstBuild.pool.reachableOdIndices }
        : {}),
    });
    expect(sampleCohorts.cohorts.length).toBeGreaterThan(200);

    for (const cohort of sampleCohorts.cohorts) {
      const fastCands = enumerateCohortCandidates({
        cohort,
        pool: firstBuild.pool,
        remainingSeatsAtRoundStart: remSeats,
        catalog,
      });
      const refCands = enumerateCohortCandidatesReference({
        cohort,
        pool: firstBuild.pool,
        remainingSeatsAtRoundStart: remSeats,
        catalog,
      });
      expect(fastCands.map((c) => [c.offer.id, c.generalizedCost])).toEqual(
        refCands.map((c) => [c.offer.id, c.generalizedCost]),
      );
    }

    // 3. Verify `allocateBookingEpoch` packed TypedArray path vs object-based reference path produces bit-identical `stateHash`!
    const fastAlloc = allocateBookingEpoch({
      state: baseState,
      catalog,
      bookingEpochMinute: asSimMinute(0),
      useItineraryPoolCache: true,
      usePackedCohortAllocator: true,
    });
    const refAlloc = allocateBookingEpoch({
      state: baseState,
      catalog,
      bookingEpochMinute: asSimMinute(0),
      useItineraryPoolCache: false,
      usePackedCohortAllocator: false,
    });

    expect(fastAlloc.summary).toEqual(refAlloc.summary);
    expect(fastAlloc.newBookings).toEqual(refAlloc.newBookings);
    expect(computeWorldStateHash(fastAlloc.state)).toBe(computeWorldStateHash(refAlloc.state));
  });

  it('bounds WorldState.bookings via settled completed-manifest pruning while preserving 0-cent identical ledgers, WeekReports, and invariants across 4 weeks', () => {
    const bundle = loadMvp100CatalogBundle();
    const catalog = createCatalogIndex(bundle);

    let unprunedState = buildMultiCarrierMvp100World({
      catalog,
      pruneCompletedBookings: false,
    });
    let prunedState = buildMultiCarrierMvp100World({
      catalog,
      pruneCompletedBookings: true,
    });

    for (let week = 0; week < 4; week += 1) {
      const unprunedStep = advanceWeek({
        state: unprunedState,
        catalog,
        useItineraryPoolCache: false,
      });
      const prunedStep = advanceWeek({
        state: prunedState,
        catalog,
        useItineraryPoolCache: true,
      });

      unprunedState = unprunedStep.state;
      prunedState = prunedStep.state;

      expect(validateWorldStateInvariants({ state: unprunedState, catalog })).toEqual({ ok: true });
      expect(validateWorldStateInvariants({ state: prunedState, catalog })).toEqual({ ok: true });

      // Exact 0-cent financial, operational, and booking equivalence every single week!
      expect(prunedStep.ledgerEntries).toEqual(unprunedStep.ledgerEntries);
      expect(prunedStep.weekReport).toEqual(unprunedStep.weekReport);
      expect(prunedStep.bookingSummaries).toEqual(unprunedStep.bookingSummaries);
      expect(prunedState.airlines).toEqual(unprunedState.airlines);
      expect(prunedState.fleet).toEqual(unprunedState.fleet);

      // Active/upcoming occurrences (`departureMinute >= clock.simMinute`) must match verbatim (including reservedSeats)!
      const nowMin = prunedState.clock.simMinute;
      const upcomingPruned = Object.values(prunedState.occurrences)
        .filter((o) => o.departureMinute >= nowMin)
        .sort((a, b) => compareCodepoint(a.id, b.id));
      const upcomingUnpruned = Object.values(unprunedState.occurrences)
        .filter((o) => o.departureMinute >= nowMin)
        .sort((a, b) => compareCodepoint(a.id, b.id));
      expect(upcomingPruned).toEqual(upcomingUnpruned);
    }

    const unprunedBookingCount = Object.keys(unprunedState.bookings).length;
    const prunedBookingCount = Object.keys(prunedState.bookings).length;
    expect(unprunedBookingCount).toBeGreaterThan(200);
    expect(prunedBookingCount).toBeLessThan(unprunedBookingCount / 2);
    expect(Object.keys(prunedState.occurrences).length).toBeLessThan(
      Object.keys(unprunedState.occurrences).length,
    );

    // Verify canonical JSON serde round-trip preserves `pruneCompletedBookings` setting and stateHash.
    const hashBefore = computeWorldStateHash(prunedState);
    const jsonPayload = serializeWorldStateToJson(prunedState);
    const restored = deserializeWorldStateFromJson(jsonPayload);
    expect(restored.settings.pruneCompletedBookings).toBe(true);
    expect(computeWorldStateHash(restored)).toBe(hashBefore);
  });

  it('validates optional minOdWeeklyDemandThreshold sparse cutoff within ARCHITECTURE.md §7 <= 2% served-trip and revenue accuracy budget', () => {
    const bundle = loadMvp100CatalogBundle();
    const catalog = createCatalogIndex(bundle);
    const baseState = buildMultiCarrierMvp100World({
      catalog,
      pruneCompletedBookings: true,
    });

    const baselineStep = advanceWeek({
      state: baseState,
      catalog,
      minOdWeeklyDemandThreshold: 0,
    });
    const sparseStep = advanceWeek({
      state: baseState,
      catalog,
      minOdWeeklyDemandThreshold: 12,
    });

    const baseSummary = baselineStep.bookingSummaries[0];
    const sparseSummary = sparseStep.bookingSummaries[0];
    expect(baseSummary).toBeDefined();
    expect(sparseSummary).toBeDefined();
    if (!baseSummary || !sparseSummary) return;

    // 5-bucket conservation must remain 100% exact even under positive sparse threshold!
    const sumSparse =
      sparseSummary.totals.initialOutside +
      sparseSummary.totals.unreachable +
      sparseSummary.totals.recaptureAbandonment +
      sparseSummary.totals.capacityUnserved +
      sparseSummary.totals.booked;
    expect(sumSparse).toBe(sparseSummary.totals.potentialDemand);
    expect(sparseSummary.totals.potentialDemand).toBe(baseSummary.totals.potentialDemand);

    // Aggregate booked passengers & aggregate ticket revenue deviation must stay strictly <= 2% (200 bps).
    const baseBooked = baseSummary.totals.booked;
    const sparseBooked = sparseSummary.totals.booked;
    expect(baseBooked).toBeGreaterThan(0n);
    const bookedDiff = baseBooked >= sparseBooked ? baseBooked - sparseBooked : sparseBooked - baseBooked;
    const bookedErrBps = Number((bookedDiff * 10_000n) / baseBooked);
    expect(bookedErrBps).toBeLessThanOrEqual(200);

    let baseTicketRev = 0n;
    let sparseTicketRev = 0n;
    for (const airline of Object.values(baselineStep.state.airlines)) {
      baseTicketRev += airline.ledger.ticket_revenue;
    }
    for (const airline of Object.values(sparseStep.state.airlines)) {
      sparseTicketRev += airline.ledger.ticket_revenue;
    }
    expect(baseTicketRev).toBeGreaterThan(0n);
    const revDiff =
      baseTicketRev >= sparseTicketRev
        ? baseTicketRev - sparseTicketRev
        : sparseTicketRev - baseTicketRev;
    const revErrBps = Number((revDiff * 10_000n) / baseTicketRev);
    expect(revErrBps).toBeLessThanOrEqual(200);

    // Major trunk markets above threshold must suffer zero outlier collapse (within <= 2% per carrier).
    const baseRevA = baselineStep.state.airlines[AIRLINE_A]?.ledger.ticket_revenue ?? 0n;
    const sparseRevA = sparseStep.state.airlines[AIRLINE_A]?.ledger.ticket_revenue ?? 0n;
    const diffA = baseRevA >= sparseRevA ? baseRevA - sparseRevA : sparseRevA - baseRevA;
    expect(Number((diffA * 10_000n) / baseRevA)).toBeLessThanOrEqual(200);
  });
});
