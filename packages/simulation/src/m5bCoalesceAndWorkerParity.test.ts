import { describe, expect, it } from 'vitest';
import {
  asAircraftId,
  asAircraftTypeId,
  asAirlineId,
  asAirportId,
  asBatchId,
  asCatalogId,
  asCommandId,
  asCostFixed,
  asRevisionId,
  asRotationId,
  asServiceId,
  asSimMinute,
  asThroughServiceId,
  asWorldId,
  createSeededRng,
  type AirlineId,
  type AirportFixture,
  type CatalogBundle,
  type CommandBatch,
  type CommandEnvelope,
} from '@airline-tycoon/shared';
import {
  advanceWeek,
  applyCommandBatch,
  clearEpochItineraryPoolCacheForTesting,
  clearStaticCatalogDemandCacheForTesting,
  computeStaticOdDemandRowRange,
  computeWorldStateHash,
  createCatalogIndex,
  createInProcessMultiSliceExecutor,
  createInitialWorldState,
  deserializeWorldStateFromJson,
  estimateAirportRunwayCapacity,
  expNegWeight,
  expNegWeightNum,
  getStaticCatalogOdDemandTable,
  isqrtBigInt,
  isqrtSafeInt,
  partitionUpperTriangleRowRanges,
  serializeWorldStateToJson,
  sigmoidWeight,
  sigmoidWeightNum,
  validateWorldStateInvariants,
  type CatalogIndex,
  type WorldState,
} from './index.js';

const WORLD_ID = asWorldId('world-m5b-coalesce-parity');
const AIRLINE_A = asAirlineId('AIR_M5B_A');
const AIRLINE_B = asAirlineId('AIR_M5B_B');
const AIRLINE_C = asAirlineId('AIR_M5B_C');

function buildM5bSyntheticCatalogBundle(airportCount = 48): CatalogBundle {
  const core: AirportFixture[] = [
    {
      id: asAirportId('APT_HUB_W'),
      iataCode: 'HBW',
      icaoCode: 'KHBW',
      name: 'Western Mega Hub',
      city: 'Westport',
      country: 'Pacifica',
      region: 'NA',
      latitudeMicrodeg: 37_621_300,
      longitudeMicrodeg: -122_379_000,
      elevationMeters: 4,
      populationCatchment: 9_400_000,
      incomeIndexBps: 13_200,
      tourismIndexBps: 12_400,
      runwayCount: 4,
      longestRunwayMeters: 3_800,
      runwayEfficiencyBps: 9_000,
      capacityProvenance: 'published',
      capacitySourceVersion: 'synthetic-m5b-v1',
      movementsPerHour: 120,
      movementsPer15Minutes: 36,
      departureFeeCents: 190_000,
      arrivalFeeCents: 190_000,
      utcOffsetMinutes: -480,
    },
    {
      id: asAirportId('APT_HUB_C'),
      iataCode: 'HBC',
      icaoCode: 'KHBC',
      name: 'Central Exchange Hub',
      city: 'Midcity',
      country: 'Midland',
      region: 'NA',
      latitudeMicrodeg: 41_974_200,
      longitudeMicrodeg: -87_907_300,
      elevationMeters: 200,
      populationCatchment: 8_700_000,
      incomeIndexBps: 12_500,
      tourismIndexBps: 11_400,
      runwayCount: 4,
      longestRunwayMeters: 3_950,
      runwayEfficiencyBps: 9_000,
      capacityProvenance: 'published',
      capacitySourceVersion: 'synthetic-m5b-v1',
      movementsPerHour: 124,
      movementsPer15Minutes: 38,
      departureFeeCents: 195_000,
      arrivalFeeCents: 195_000,
      utcOffsetMinutes: -360,
    },
    {
      id: asAirportId('APT_HUB_E'),
      iataCode: 'HBE',
      icaoCode: 'KHBE',
      name: 'Eastern Atlantic Hub',
      city: 'Eastgate',
      country: 'Atlantica',
      region: 'NA',
      latitudeMicrodeg: 40_641_300,
      longitudeMicrodeg: -73_778_100,
      elevationMeters: 5,
      populationCatchment: 10_200_000,
      incomeIndexBps: 13_600,
      tourismIndexBps: 13_000,
      runwayCount: 4,
      longestRunwayMeters: 3_900,
      runwayEfficiencyBps: 9_000,
      capacityProvenance: 'published',
      capacitySourceVersion: 'synthetic-m5b-v1',
      movementsPerHour: 120,
      movementsPer15Minutes: 36,
      departureFeeCents: 210_000,
      arrivalFeeCents: 210_000,
      utcOffsetMinutes: -300,
    },
    {
      id: asAirportId('APT_SPK_S'),
      iataCode: 'SPS',
      icaoCode: 'KSPS',
      name: 'Sunbelt Spoke',
      city: 'Sunville',
      country: 'Midland',
      region: 'NA',
      latitudeMicrodeg: 32_899_800,
      longitudeMicrodeg: -97_040_300,
      elevationMeters: 180,
      populationCatchment: 7_100_000,
      incomeIndexBps: 12_100,
      tourismIndexBps: 11_600,
      runwayCount: 3,
      longestRunwayMeters: 3_650,
      runwayEfficiencyBps: 8_800,
      capacityProvenance: 'published',
      capacitySourceVersion: 'synthetic-m5b-v1',
      movementsPerHour: 98,
      movementsPer15Minutes: 30,
      departureFeeCents: 175_000,
      arrivalFeeCents: 175_000,
      utcOffsetMinutes: -360,
    },
    {
      id: asAirportId('APT_SPK_P'),
      iataCode: 'SPP',
      icaoCode: 'KSPP',
      name: 'Pacific Coast Metro',
      city: 'Coastline',
      country: 'Pacifica',
      region: 'NA',
      latitudeMicrodeg: 33_941_600,
      longitudeMicrodeg: -118_408_500,
      elevationMeters: 38,
      populationCatchment: 9_800_000,
      incomeIndexBps: 12_900,
      tourismIndexBps: 13_500,
      runwayCount: 4,
      longestRunwayMeters: 3_900,
      runwayEfficiencyBps: 8_900,
      capacityProvenance: 'published',
      capacitySourceVersion: 'synthetic-m5b-v1',
      movementsPerHour: 122,
      movementsPer15Minutes: 38,
      departureFeeCents: 200_000,
      arrivalFeeCents: 200_000,
      utcOffsetMinutes: -480,
    },
  ];

  const rng = createSeededRng('m5b-parity-catalog-v1');
  const offsets = [-720, -480, -360, -300, 0, 60, 240, 480, 540, 720, 840];
  const airports: AirportFixture[] = [...core];

  for (let i = airports.length; i < airportCount; i += 1) {
    const num = String(i + 1).padStart(3, '0');
    const runwayCount = rng.nextInt(1, 4);
    const eff = rng.nextInt(8_200, 9_400);
    const cap = estimateAirportRunwayCapacity({ runwayCount, runwayEfficiencyBps: eff });
    const d1 = String.fromCharCode(65 + Math.floor(i / 26));
    const d2 = String.fromCharCode(65 + (i % 26));
    const iataCode = `Z${d1}${d2}`;
    airports.push({
      id: asAirportId(`APT_M5B_${num}`),
      iataCode,
      icaoCode: `K${iataCode}`,
      name: `Synthetic M5B Airport ${num}`,
      city: `Metro ${num}`,
      country: 'Synthetica',
      region: 'NA',
      latitudeMicrodeg: rng.nextInt(-38_000_000, 55_000_000),
      longitudeMicrodeg: rng.nextInt(-170_000_000, 175_000_000),
      elevationMeters: rng.nextInt(10, 400),
      populationCatchment: rng.nextInt(250_000, 4_800_000),
      incomeIndexBps: rng.nextInt(8_800, 13_000),
      tourismIndexBps: rng.nextInt(8_800, 13_000),
      runwayCount,
      longestRunwayMeters: rng.nextInt(2_400, 3_900),
      runwayEfficiencyBps: eff,
      capacityProvenance: 'estimated',
      capacitySourceVersion: 'synthetic-m5b-v1',
      movementsPerHour: cap.movementsPerHour,
      movementsPer15Minutes: cap.movementsPer15Minutes,
      departureFeeCents: 110_000,
      arrivalFeeCents: 110_000,
      utcOffsetMinutes: offsets[i % offsets.length] ?? 0,
    });
  }

  return {
    catalogId: asCatalogId('cat-m5b-parity-v1'),
    version: '1.0.0-m5b',
    provenance: 'original-synthetic-m5b-parity-fixture',
    licenseId: 'PROJECT-SYNTHETIC-M5B',
    airports,
    aircraftTypes: [
      {
        id: asAircraftTypeId('AC_RJ_76'),
        modelCode: 'SYN-R76',
        manufacturer: 'AeroSynth',
        name: 'Regional Jet 76',
        economySeats: 76,
        rangeMeters: 3_600_000,
        cruiseKmh: 790,
        turnaroundMinutes: 30,
        fuelBurnKgPerKmMilli: 1_750,
        fixedFuelKgMilli: 190_000,
        maintenanceCentsPerBlockHour: 112_000,
        crewCentsPerBlockHour: 88_000,
        purchasePriceCents: '2600000000',
        minRunwayLengthMeters: 1_650,
      },
      {
        id: asAircraftTypeId('AC_NB_160'),
        modelCode: 'SYN-N160',
        manufacturer: 'AeroSynth',
        name: 'Narrowbody 160',
        economySeats: 160,
        rangeMeters: 6_200_000,
        cruiseKmh: 840,
        turnaroundMinutes: 40,
        fuelBurnKgPerKmMilli: 2_550,
        fixedFuelKgMilli: 300_000,
        maintenanceCentsPerBlockHour: 175_000,
        crewCentsPerBlockHour: 128_000,
        purchasePriceCents: '4900000000',
        minRunwayLengthMeters: 2_000,
      },
    ],
  };
}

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

function buildMultiCarrierConnectingWorld(params: {
  readonly catalog: CatalogIndex;
  readonly coalesceEpochManifests?: boolean;
  readonly pruneCompletedBookings?: boolean;
}): WorldState {
  const { catalog } = params;
  const init = createInitialWorldState({
    worldId: WORLD_ID,
    ownerId: 'owner-m5b',
    name: 'M5-B Coalesced & Worker Parity World',
    seed: 'm5b-parity-world-seed-v1',
    catalogId: catalog.catalogId,
    catalogVersion: catalog.version,
    maxPartnersPerAirline: 3,
    ...(params.coalesceEpochManifests !== undefined
      ? { coalesceEpochManifests: params.coalesceEpochManifests }
      : {}),
    ...(params.pruneCompletedBookings !== undefined
      ? { pruneCompletedBookings: params.pruneCompletedBookings }
      : {}),
    airlines: [
      {
        id: AIRLINE_A,
        name: 'Alpha Hub Carrier',
        isHuman: true,
        homeAirportId: asAirportId('APT_HUB_W'),
        startingCashCents: 50_000_000_000n,
      },
      {
        id: AIRLINE_B,
        name: 'Bravo Bilateral Partner',
        isHuman: false,
        homeAirportId: asAirportId('APT_HUB_C'),
        startingCashCents: 50_000_000_000n,
      },
      {
        id: AIRLINE_C,
        name: 'Charlie Self-Transfer Carrier',
        isHuman: false,
        homeAirportId: asAirportId('APT_HUB_E'),
        operatingBaseIds: [asAirportId('APT_HUB_E'), asAirportId('APT_HUB_C')],
        startingCashCents: 50_000_000_000n,
      },
    ],
  });

  let state = init.state;

  // Airline A operates:
  // - Triangle + ThroughService: APT_HUB_W -> APT_HUB_C -> APT_HUB_E -> APT_HUB_W (tight 76-seat RJ to force multi-round spill!)
  // - Two identical wingtip-clone rotations on APT_HUB_W <-> APT_SPK_P at exact same departure minute (testing equal-cost capacity split!)
  // - Cross-week Sunday-night wrap flight
  // - Offers partnership to Airline B
  const batchA = makeBatch('b-m5b-a', AIRLINE_A, [
    {
      kind: 'BuyAircraft',
      ref: 'ac-a-tri',
      typeId: asAircraftTypeId('AC_NB_160'),
      baseId: asAirportId('APT_HUB_W'),
    },
    {
      kind: 'BuyAircraft',
      ref: 'ac-a-clone1',
      typeId: asAircraftTypeId('AC_RJ_76'),
      baseId: asAirportId('APT_HUB_W'),
    },
    {
      kind: 'BuyAircraft',
      ref: 'ac-a-clone2',
      typeId: asAircraftTypeId('AC_RJ_76'),
      baseId: asAirportId('APT_HUB_W'),
    },
    {
      kind: 'UpsertService',
      serviceId: asServiceId('SVC_A_W_C'),
      originId: asAirportId('APT_HUB_W'),
      destinationId: asAirportId('APT_HUB_C'),
      fareCents: 33_333, // non-divisible fare to exercise largest-remainder 1-cent proration!
    },
    {
      kind: 'UpsertService',
      serviceId: asServiceId('SVC_A_C_E'),
      originId: asAirportId('APT_HUB_C'),
      destinationId: asAirportId('APT_HUB_E'),
      fareCents: 21_777,
    },
    {
      kind: 'UpsertService',
      serviceId: asServiceId('SVC_A_E_W'),
      originId: asAirportId('APT_HUB_E'),
      destinationId: asAirportId('APT_HUB_W'),
      fareCents: 44_900,
    },
    {
      kind: 'UpsertThroughService',
      throughServiceId: asThroughServiceId('TSVC_A_W_E'),
      legServiceIds: [asServiceId('SVC_A_W_C'), asServiceId('SVC_A_C_E')],
      fareCents: 48_119, // prime/odd through-fare exercising exact per-cohort remainder proration!
    },
    {
      kind: 'UpsertService',
      serviceId: asServiceId('SVC_A_W_P'),
      originId: asAirportId('APT_HUB_W'),
      destinationId: asAirportId('APT_SPK_P'),
      fareCents: 13_500,
    },
    {
      kind: 'UpsertService',
      serviceId: asServiceId('SVC_A_P_W'),
      originId: asAirportId('APT_SPK_P'),
      destinationId: asAirportId('APT_HUB_W'),
      fareCents: 13_500,
    },
    {
      kind: 'SetAircraftSchedule',
      aircraft: { batchRef: 'ac-a-tri' },
      revision: {
        revisionId: asRevisionId('REV_A_TRI_0'),
        effectiveFromMinute: 0,
        rotations: [1, 3, 5, 6].map((day) => ({
          rotationId: asRotationId(`ROT_A_TRI_D${String(day)}`),
          aircraft: { batchRef: 'ac-a-tri' },
          departureMinuteOfWeek: day === 6 ? 9_960 : day * 1_440 + 420,
          legs: [
            { legId: 'L1', serviceId: asServiceId('SVC_A_W_C'), dwellAfterArrivalMinutes: 55 },
            { legId: 'L2', serviceId: asServiceId('SVC_A_C_E'), dwellAfterArrivalMinutes: 55 },
            { legId: 'L3', serviceId: asServiceId('SVC_A_E_W'), dwellAfterArrivalMinutes: 45 },
          ],
        })),
      },
    },
    {
      kind: 'SetAircraftSchedule',
      aircraft: { batchRef: 'ac-a-clone1' },
      revision: {
        revisionId: asRevisionId('REV_A_CL1_0'),
        effectiveFromMinute: 0,
        rotations: [0, 1, 2, 3, 4].map((day) => ({
          rotationId: asRotationId(`ROT_A_CL1_D${String(day)}`),
          aircraft: { batchRef: 'ac-a-clone1' },
          departureMinuteOfWeek: day * 1_440 + 540,
          legs: [
            { legId: 'L1', serviceId: asServiceId('SVC_A_W_P'), dwellAfterArrivalMinutes: 40 },
            { legId: 'L2', serviceId: asServiceId('SVC_A_P_W'), dwellAfterArrivalMinutes: 35 },
          ],
        })),
      },
    },
    {
      kind: 'SetAircraftSchedule',
      aircraft: { batchRef: 'ac-a-clone2' },
      revision: {
        revisionId: asRevisionId('REV_A_CL2_0'),
        effectiveFromMinute: 0,
        rotations: [0, 1, 2, 3, 4].map((day) => ({
          rotationId: asRotationId(`ROT_A_CL2_D${String(day)}`),
          aircraft: { batchRef: 'ac-a-clone2' },
          // Exact equal departureMinuteOfWeek => exact equal generalizedCost tie-group within AIRLINE_A!
          departureMinuteOfWeek: day * 1_440 + 540,
          legs: [
            { legId: 'L1', serviceId: asServiceId('SVC_A_W_P'), dwellAfterArrivalMinutes: 40 },
            { legId: 'L2', serviceId: asServiceId('SVC_A_P_W'), dwellAfterArrivalMinutes: 35 },
          ],
        })),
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
    throw new Error(`Batch A failed: ${resA.error.message}`);
  }
  state = resA.state;

  const pendingOffer = Object.values(state.partnershipOffers).find(
    (o) => o.status === 'pending' && o.toAirlineId === AIRLINE_B,
  );
  if (!pendingOffer) {
    throw new Error('Missing pending partnership offer to AIRLINE_B');
  }

  // Airline B accepts bilateral partnership with A and runs tight 76-seat RJ feeder APT_HUB_C <-> APT_SPK_S
  // banked for protected partner transfers (`[45, 360]`m) + multi-round capacity spill!
  const batchB = makeBatch('b-m5b-b', AIRLINE_B, [
    {
      kind: 'AcceptPartnership',
      offerId: pendingOffer.id,
    },
    {
      kind: 'BuyAircraft',
      ref: 'ac-b1',
      typeId: asAircraftTypeId('AC_RJ_76'),
      baseId: asAirportId('APT_HUB_C'),
    },
    {
      kind: 'UpsertService',
      serviceId: asServiceId('SVC_B_C_S'),
      originId: asAirportId('APT_HUB_C'),
      destinationId: asAirportId('APT_SPK_S'),
      fareCents: 19_450,
    },
    {
      kind: 'UpsertService',
      serviceId: asServiceId('SVC_B_S_C'),
      originId: asAirportId('APT_SPK_S'),
      destinationId: asAirportId('APT_HUB_C'),
      fareCents: 19_450,
    },
    {
      kind: 'SetAircraftSchedule',
      aircraft: { batchRef: 'ac-b1' },
      revision: {
        revisionId: asRevisionId('REV_B1_0'),
        effectiveFromMinute: 0,
        rotations: [1, 3, 5, 6].map((day) => ({
          rotationId: asRotationId(`ROT_B1_D${String(day)}`),
          aircraft: { batchRef: 'ac-b1' },
          departureMinuteOfWeek: day === 6 ? 180 : day * 1_440 + 755,
          legs: [
            { legId: 'L1', serviceId: asServiceId('SVC_B_C_S'), dwellAfterArrivalMinutes: 35 },
            { legId: 'L2', serviceId: asServiceId('SVC_B_S_C'), dwellAfterArrivalMinutes: 35 },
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
    throw new Error(`Batch B failed: ${resB.error.message}`);
  }
  state = resB.state;

  // Airline C (unpartnered => independent self-transfer `[120, 360]`m at APT_HUB_C) also operates APT_HUB_C <-> APT_SPK_S!
  const batchC = makeBatch('b-m5b-c', AIRLINE_C, [
    {
      kind: 'BuyAircraft',
      ref: 'ac-c1',
      typeId: asAircraftTypeId('AC_NB_160'),
      baseId: asAirportId('APT_HUB_C'),
    },
    {
      kind: 'UpsertService',
      serviceId: asServiceId('SVC_C_C_S'),
      originId: asAirportId('APT_HUB_C'),
      destinationId: asAirportId('APT_SPK_S'),
      fareCents: 17_900,
    },
    {
      kind: 'UpsertService',
      serviceId: asServiceId('SVC_C_S_C'),
      originId: asAirportId('APT_SPK_S'),
      destinationId: asAirportId('APT_HUB_C'),
      fareCents: 17_900,
    },
    {
      kind: 'SetAircraftSchedule',
      aircraft: { batchRef: 'ac-c1' },
      revision: {
        revisionId: asRevisionId('REV_C1_0'),
        effectiveFromMinute: 0,
        rotations: [1, 3, 5, 6].map((day) => ({
          rotationId: asRotationId(`ROT_C1_D${String(day)}`),
          aircraft: { batchRef: 'ac-c1' },
          departureMinuteOfWeek: day === 6 ? 260 : day * 1_440 + 835,
          legs: [
            { legId: 'L1', serviceId: asServiceId('SVC_C_C_S'), dwellAfterArrivalMinutes: 45 },
            { legId: 'L2', serviceId: asServiceId('SVC_C_S_C'), dwellAfterArrivalMinutes: 45 },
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
    throw new Error(`Batch C failed: ${resC.error.message}`);
  }
  return resC.state;
}

describe('M5-B: 0-ULP Fast Integer Math, Coalesced Manifests & Multi-Slice Partition Invariance', () => {
  it('verifies 0-ULP exactness of isqrtSafeInt and isqrtBigInt across safe-integer boundaries and 160-bit radicands', () => {
    for (let n = 0; n <= 50_000; n += 1) {
      const r = isqrtSafeInt(n);
      expect(r * r <= n).toBe(true);
      expect((r + 1) * (r + 1) > n).toBe(true);
      expect(isqrtBigInt(BigInt(n))).toBe(BigInt(r));
    }

    const boundaryRoots = [
      65_535n,
      65_536n,
      94_906_264n,
      94_906_265n, // floor(sqrt(Number.MAX_SAFE_INTEGER))
      94_906_266n,
      134_217_728n,
      4_294_967_296n,
      9_007_199_254_740_991n,
      10n ** 18n,
      10n ** 24n + 123_456_789n,
    ];

    for (const root of boundaryRoots) {
      const sq = root * root;
      for (const delta of [-2n, -1n, 0n, 1n, 2n]) {
        const candidate = sq + delta;
        if (candidate < 0n) continue;
        const computed = isqrtBigInt(candidate);
        expect(computed * computed <= candidate).toBe(true);
        expect((computed + 1n) * (computed + 1n) > candidate).toBe(true);
      }
    }

    expect(isqrtSafeInt(Number.MAX_SAFE_INTEGER)).toBe(94_906_265);
    expect(isqrtBigInt(BigInt(Number.MAX_SAFE_INTEGER))).toBe(94_906_265n);
    expect(isqrtBigInt(BigInt(Number.MAX_SAFE_INTEGER) + 1n)).toBe(94_906_265n);
    expect(isqrtBigInt(94_906_266n * 94_906_266n)).toBe(94_906_266n);
  });

  it('verifies 0-ULP equivalence of expNegWeightNum and sigmoidWeightNum against BigInt LUT functions', () => {
    for (let x = 0; x <= 32_005_000; x += 257) {
      expect(BigInt(expNegWeightNum(x))).toBe(expNegWeight(asCostFixed(BigInt(x))));
    }
    for (let x = -32_005_000; x <= 32_005_000; x += 509) {
      expect(BigInt(sigmoidWeightNum(x))).toBe(sigmoidWeight(asCostFixed(BigInt(x))));
    }
    // Check exact half-step rounding boundaries (rem = 499, 500, 501).
    for (const base of [0, 1_000, 750_000, 2_500_000, 15_999_000, 31_999_000]) {
      for (const rem of [0, 1, 499, 500, 501, 999]) {
        const x = base + rem;
        expect(BigInt(expNegWeightNum(x))).toBe(expNegWeight(asCostFixed(BigInt(x))));
        expect(BigInt(sigmoidWeightNum(x))).toBe(sigmoidWeight(asCostFixed(BigInt(x))));
        expect(BigInt(sigmoidWeightNum(-x))).toBe(sigmoidWeight(asCostFixed(BigInt(-x))));
      }
    }
  });

  it('verifies parallel upper-triangle static OD demand row partitioning matches single-threaded getStaticCatalogOdDemandTable bit-for-bit', () => {
    clearStaticCatalogDemandCacheForTesting();
    const catalog = createCatalogIndex(buildM5bSyntheticCatalogBundle(48));
    const refTable = getStaticCatalogOdDemandTable(catalog);
    const A = catalog.airportCount;

    for (const sliceCount of [1, 2, 4, 8]) {
      const ranges = partitionUpperTriangleRowRanges(A, sliceCount);
      const weekly = new Int32Array(A * A);
      const leisure = new Int32Array(A * A);
      const business = new Int32Array(A * A);
      const premium = new Int32Array(A * A);
      let sumTotal = 0n;

      for (const r of ranges) {
        const part = computeStaticOdDemandRowRange({
          catalog,
          rowStart: r.rowStart,
          rowEnd: r.rowEnd,
          weeklyDemandMatrix: weekly,
          leisureDemandMatrix: leisure,
          businessDemandMatrix: business,
          premiumDemandMatrix: premium,
        });
        sumTotal += part.partialTotalWeeklyDemand;
      }

      expect(sumTotal).toBe(refTable.totalCatalogWeeklyPotentialDemand);
      expect(weekly).toEqual(refTable.weeklyDemandMatrix);
      expect(leisure).toEqual(refTable.leisureDemandMatrix);
      expect(business).toEqual(refTable.businessDemandMatrix);
      expect(premium).toEqual(refTable.premiumDemandMatrix);
    }
  });

  it('proves coalesceEpochManifests: true vs false produces 0-cent, 0-passenger, 0-RPK exact identity across 4 weeks including retirement', () => {
    clearStaticCatalogDemandCacheForTesting();
    clearEpochItineraryPoolCacheForTesting();
    const catalog = createCatalogIndex(buildM5bSyntheticCatalogBundle(36));

    let uncoalesced = buildMultiCarrierConnectingWorld({
      catalog,
      coalesceEpochManifests: false,
      pruneCompletedBookings: true,
    });
    let coalesced = buildMultiCarrierConnectingWorld({
      catalog,
      coalesceEpochManifests: true,
      pruneCompletedBookings: true,
    });

    // Identify one of Airline A's clone aircraft IDs to stage a RetireAircraft at Week 2!
    const cloneAircraftId = Object.values(uncoalesced.fleet).find(
      (ac) => ac.ownerAirlineId === AIRLINE_A && ac.typeId === asAircraftTypeId('AC_RJ_76'),
    )?.id;
    expect(cloneAircraftId).toBeDefined();

    let totalUncoalescedNewBookings = 0;
    let totalCoalescedNewBookings = 0;

    for (let week = 0; week < 4; week += 1) {
      const batchesForWeek: CommandBatch[] =
        week === 1 && cloneAircraftId
          ? [
              makeBatch(
                `b-retire-w${String(week)}`,
                AIRLINE_A,
                [
                  {
                    kind: 'RetireAircraft',
                    aircraftId: asAircraftId(cloneAircraftId),
                    effectiveFromMinute: 30_240,
                  },
                ],
                uncoalesced.currentVersion,
              ),
            ]
          : [];

      const stepRef = advanceWeek({
        state: uncoalesced,
        catalog,
        ...(batchesForWeek.length > 0 ? { commandBatches: batchesForWeek } : {}),
      });
      const stepCoal = advanceWeek({
        state: coalesced,
        catalog,
        ...(batchesForWeek.length > 0 ? { commandBatches: batchesForWeek } : {}),
      });

      uncoalesced = stepRef.state;
      coalesced = stepCoal.state;

      expect(validateWorldStateInvariants({ state: uncoalesced, catalog }).ok).toBe(true);
      expect(validateWorldStateInvariants({ state: coalesced, catalog }).ok).toBe(true);

      const refBkgCount = stepRef.bookingSummaries[0]?.newBookingsCount ?? 0;
      const coalBkgCount = stepCoal.bookingSummaries[0]?.newBookingsCount ?? 0;
      totalUncoalescedNewBookings += refBkgCount;
      totalCoalescedNewBookings += coalBkgCount;

      // 1. Exact 5-bucket demand & roundsExecuted identity
      expect(stepCoal.bookingSummaries[0]?.roundsExecuted).toBe(
        stepRef.bookingSummaries[0]?.roundsExecuted,
      );
      expect(stepCoal.bookingSummaries[0]?.totals).toEqual(stepRef.bookingSummaries[0]?.totals);

      // 2. Exact 0-cent identity on every ledger entry (every leg-settle:<occurrenceId>, overhead, depreciation, retirement)!
      expect(stepCoal.ledgerEntries).toEqual(stepRef.ledgerEntries);

      // 3. Exact 0-cent, 0-passenger, 0-RPK, 0-bps WeekReport identity across all carriers (including through + partner + self-transfer)
      expect(stepCoal.weekReport).toEqual(stepRef.weekReport);

      // 4. Exact Airline ledger balances, Fleet lifecycles/retirement cutoffs, Services, and Occurrences reservedSeats/frozen identity
      expect(coalesced.airlines).toEqual(uncoalesced.airlines);
      expect(coalesced.fleet).toEqual(uncoalesced.fleet);
      expect(coalesced.services).toEqual(uncoalesced.services);
      expect(coalesced.occurrences).toEqual(uncoalesced.occurrences);
    }

    // Coalescing must dramatically reduce manifest count while carrying positive through & transfer passengers!
    expect(totalCoalescedNewBookings).toBeGreaterThan(0);
    expect(totalCoalescedNewBookings).toBeLessThan(totalUncoalescedNewBookings / 3);

    // Verify JSON serde round-trip preserves `settings.coalesceEpochManifests` and canonical stateHash.
    const json = serializeWorldStateToJson(coalesced);
    const restored = deserializeWorldStateFromJson(json);
    expect(restored.settings.coalesceEpochManifests).toBe(true);
    expect(computeWorldStateHash(restored)).toBe(computeWorldStateHash(coalesced));
  });

  it('proves multi-slice parallel round evaluation (sliceCount = 1, 2, 4, 8) produces bit-identical stateHash', () => {
    clearEpochItineraryPoolCacheForTesting();
    const catalog = createCatalogIndex(buildM5bSyntheticCatalogBundle(28));

    for (const coalesce of [false, true]) {
      const hashesBySliceCount: string[] = [];

      for (const sliceCount of [1, 2, 4, 8]) {
        let state = buildMultiCarrierConnectingWorld({
          catalog,
          coalesceEpochManifests: coalesce,
          pruneCompletedBookings: coalesce,
        });
        const executor = createInProcessMultiSliceExecutor(sliceCount, true);

        for (let w = 0; w < 2; w += 1) {
          const res = advanceWeek({
            state,
            catalog,
            parallelExecutor: executor,
          });
          state = res.state;
        }
        hashesBySliceCount.push(computeWorldStateHash(state));
      }

      expect(hashesBySliceCount[1]).toBe(hashesBySliceCount[0]);
      expect(hashesBySliceCount[2]).toBe(hashesBySliceCount[0]);
      expect(hashesBySliceCount[3]).toBe(hashesBySliceCount[0]);
    }
  });
});
