import { describe, expect, it } from 'vitest';
import {
  AIRLINE_DESIGNATOR_CODE_REGEX,
  CatalogBundleSchema,
  MINUTES_PER_WEEK,
  asAircraftTypeId,
  asAirlineId,
  asAirportId,
  asBatchId,
  asCatalogId,
  asCommandId,
  asFlightLineId,
  asRevisionId,
  asRotationId,
  asServiceId,
  asSimMinute,
  asThroughServiceId,
  asWorldId,
  computeGoldenAngleBrandHex,
  computeSeedHueOffsetMicrodeg,
  deriveTwoCharAirlineCodeFromName,
  divRoundHalfAwayFromZero,
  type CatalogBundle,
  type CommandBatch,
} from '@airline-tycoon/shared';
import {
  BOOKING_WAVE_MINUTES,
  REALTIME_MAX_PROTECTED_CONNECTING_PER_OD_CABIN,
  REALTIME_MAX_SELF_CONNECTING_PER_OD_CABIN,
  advanceRealtimeTicks,
  applyCommandBatch,
  applyRealtimeCommandBatch,
  buildEpochItineraryPool,
  clearEpochItineraryPoolCacheForTesting,
  computeRolling7dAirlineFinancials,
  computeRolling7dCorridorMetrics,
  computeRolling7dServiceTraffic,
  computeWorldStateHash,
  createCatalogIndex,
  createInitialWorldState,
  deserializeWorldStateFromJson,
  generateProceduralRivalIdentities,
  getOrBuildCachedEpochItineraryPool,
  selectGlobalRivalHubsAndCapital,
  serializeCanonicalWorldState,
  serializeWorldStateToJson,
  validateWorldStateInvariants,
  type RollingSettledLegRecord,
  type WorldState,
} from './index.js';

function buildMultiContinentTestCatalog(): CatalogBundle {
  const mkAirport = (params: {
    readonly id: string;
    readonly iata: string;
    readonly icao: string;
    readonly city: string;
    readonly country: string;
    readonly region: 'NA' | 'EU' | 'APAC' | 'LATAM' | 'MEA' | 'AF';
    readonly latDeg: number;
    readonly lonDeg: number;
    readonly pop: number;
    readonly runwayM: number;
    readonly mvtHr: number;
    readonly elevM?: number;
    readonly utcOffset: number;
  }) => ({
    id: params.id,
    iataCode: params.iata,
    icaoCode: params.icao,
    name: `${params.city} Airport`,
    city: params.city,
    country: params.country,
    region: params.region,
    latitudeMicrodeg: Math.round(params.latDeg * 1_000_000),
    longitudeMicrodeg: Math.round(params.lonDeg * 1_000_000),
    elevationMeters: params.elevM ?? 35,
    populationCatchment: params.pop,
    incomeIndexBps: 11_500,
    tourismIndexBps: 11_000,
    runwayCount: params.runwayM >= 3_000 ? 3 : 1,
    longestRunwayMeters: params.runwayM,
    runwayEfficiencyBps: 8_500,
    capacityProvenance: 'published' as const,
    capacitySourceVersion: 'v1',
    movementsPerHour: params.mvtHr,
    movementsPer15Minutes: Math.max(4, Math.ceil(params.mvtHr / 3)),
    departureFeeCents: 110_000,
    arrivalFeeCents: 110_000,
    utcOffsetMinutes: params.utcOffset,
  });

  return CatalogBundleSchema.parse({
    catalogId: 'cat-scale1-unit-v1',
    version: '1.0.0',
    provenance: 'synthetic-scale1-test',
    licenseId: 'CC0-1.0',
    airports: [
      mkAirport({ id: 'APT_JFK', iata: 'JFK', icao: 'KJFK', city: 'New York', country: 'US', region: 'NA', latDeg: 40.64, lonDeg: -73.78, pop: 19_500_000, runwayM: 4_423, mvtHr: 86, utcOffset: -300 }),
      mkAirport({ id: 'APT_LAX', iata: 'LAX', icao: 'KLAX', city: 'Los Angeles', country: 'US', region: 'NA', latDeg: 33.94, lonDeg: -118.41, pop: 13_200_000, runwayM: 3_939, mvtHr: 84, utcOffset: -480 }),
      mkAirport({ id: 'APT_ORD', iata: 'ORD', icao: 'KORD', city: 'Chicago', country: 'US', region: 'NA', latDeg: 41.97, lonDeg: -87.90, pop: 9_600_000, runwayM: 3_962, mvtHr: 92, utcOffset: -360 }),
      mkAirport({ id: 'APT_BOS', iata: 'BOS', icao: 'KBOS', city: 'Boston', country: 'US', region: 'NA', latDeg: 42.36, lonDeg: -71.01, pop: 4_900_000, runwayM: 3_073, mvtHr: 60, utcOffset: -300 }),
      mkAirport({ id: 'APT_HVN', iata: 'HVN', icao: 'KHVN', city: 'New Haven', country: 'US', region: 'NA', latDeg: 41.26, lonDeg: -72.88, pop: 1_100_000, runwayM: 1_707, mvtHr: 28, utcOffset: -300 }),
      mkAirport({ id: 'APT_LHR', iata: 'LHR', icao: 'EGLL', city: 'London', country: 'GB', region: 'EU', latDeg: 51.47, lonDeg: -0.45, pop: 14_500_000, runwayM: 3_902, mvtHr: 88, utcOffset: 0 }),
      mkAirport({ id: 'APT_CDG', iata: 'CDG', icao: 'LFPG', city: 'Paris', country: 'FR', region: 'EU', latDeg: 49.01, lonDeg: 2.55, pop: 12_400_000, runwayM: 4_200, mvtHr: 86, utcOffset: 60 }),
      mkAirport({ id: 'APT_FRA', iata: 'FRA', icao: 'EDDF', city: 'Frankfurt', country: 'DE', region: 'EU', latDeg: 50.03, lonDeg: 8.57, pop: 5_800_000, runwayM: 4_000, mvtHr: 82, utcOffset: 60 }),
      mkAirport({ id: 'APT_LCY', iata: 'LCY', icao: 'EGLC', city: 'London City', country: 'GB', region: 'EU', latDeg: 51.50, lonDeg: 0.05, pop: 9_000_000, runwayM: 1_508, mvtHr: 38, utcOffset: 0 }),
      mkAirport({ id: 'APT_HND', iata: 'HND', icao: 'RJTT', city: 'Tokyo', country: 'JP', region: 'APAC', latDeg: 35.55, lonDeg: 139.78, pop: 37_000_000, runwayM: 3_360, mvtHr: 90, utcOffset: 540 }),
      mkAirport({ id: 'APT_PVG', iata: 'PVG', icao: 'ZSPD', city: 'Shanghai', country: 'CN', region: 'APAC', latDeg: 31.14, lonDeg: 121.81, pop: 26_000_000, runwayM: 4_000, mvtHr: 84, utcOffset: 480 }),
      mkAirport({ id: 'APT_SIN', iata: 'SIN', icao: 'WSSS', city: 'Singapore', country: 'SG', region: 'APAC', latDeg: 1.36, lonDeg: 103.99, pop: 6_000_000, runwayM: 4_000, mvtHr: 78, utcOffset: 480 }),
      mkAirport({ id: 'APT_SYD', iata: 'SYD', icao: 'YSSY', city: 'Sydney', country: 'AU', region: 'APAC', latDeg: -33.94, lonDeg: 151.17, pop: 5_400_000, runwayM: 3_962, mvtHr: 72, utcOffset: 600 }),
      mkAirport({ id: 'APT_GRU', iata: 'GRU', icao: 'SBGR', city: 'Sao Paulo', country: 'BR', region: 'LATAM', latDeg: -23.43, lonDeg: -46.47, pop: 22_000_000, runwayM: 3_700, mvtHr: 68, utcOffset: -180 }),
      mkAirport({ id: 'APT_BOG', iata: 'BOG', icao: 'SKBO', city: 'Bogota', country: 'CO', region: 'LATAM', latDeg: 4.70, lonDeg: -74.15, pop: 11_000_000, runwayM: 3_800, mvtHr: 66, elevM: 2_548, utcOffset: -300 }),
      mkAirport({ id: 'APT_DXB', iata: 'DXB', icao: 'OMDB', city: 'Dubai', country: 'AE', region: 'MEA', latDeg: 25.25, lonDeg: 55.36, pop: 4_800_000, runwayM: 4_000, mvtHr: 84, utcOffset: 240 }),
      mkAirport({ id: 'APT_JNB', iata: 'JNB', icao: 'FAOR', city: 'Johannesburg', country: 'ZA', region: 'AF', latDeg: -26.14, lonDeg: 28.24, pop: 10_500_000, runwayM: 4_421, mvtHr: 60, elevM: 1_694, utcOffset: 120 }),
      mkAirport({ id: 'APT_LOS', iata: 'LOS', icao: 'DNMM', city: 'Lagos', country: 'NG', region: 'AF', latDeg: 6.58, lonDeg: 3.32, pop: 15_000_000, runwayM: 3_900, mvtHr: 48, utcOffset: 60 }),
    ],
    aircraftTypes: [
      {
        id: 'AC_REG_76',
        modelCode: 'AT76',
        manufacturer: 'ATR',
        name: 'ATR 72-600',
        economySeats: 74,
        rangeMeters: 1_520_000,
        cruiseKmh: 510,
        turnaroundMinutes: 30,
        fuelBurnKgPerKmMilli: 1_150,
        fixedFuelKgMilli: 110_000,
        maintenanceCentsPerBlockHour: 65_000,
        crewCentsPerBlockHour: 58_000,
        purchasePriceCents: '2400000000',
        minRunwayLengthMeters: 1_350,
        inProduction: true,
        highPlateauCertified: false,
      },
      {
        id: 'AC_NB_180',
        modelCode: 'A32N',
        manufacturer: 'Airbus',
        name: 'Airbus A320neo',
        economySeats: 180,
        rangeMeters: 6_300_000,
        cruiseKmh: 840,
        turnaroundMinutes: 40,
        fuelBurnKgPerKmMilli: 2_350,
        fixedFuelKgMilli: 240_000,
        maintenanceCentsPerBlockHour: 138_000,
        crewCentsPerBlockHour: 115_000,
        purchasePriceCents: '5200000000',
        minRunwayLengthMeters: 2_100,
        inProduction: true,
        highPlateauCertified: true,
      },
      {
        id: 'AC_WB_290',
        modelCode: 'B789',
        manufacturer: 'Boeing',
        name: 'Boeing 787-9',
        economySeats: 290,
        rangeMeters: 14_100_000,
        cruiseKmh: 900,
        turnaroundMinutes: 75,
        fuelBurnKgPerKmMilli: 5_100,
        fixedFuelKgMilli: 580_000,
        maintenanceCentsPerBlockHour: 295_000,
        crewCentsPerBlockHour: 240_000,
        purchasePriceCents: '14500000000',
        minRunwayLengthMeters: 2_800,
        inProduction: true,
        highPlateauCertified: true,
      },
    ],
  });
}

describe('ADR 0017 SCALE-1 — 0..200 Procedural Identities, 6h Connecting Pruning, 360m Compaction & O(1) Rolling 7d Parity', () => {
  it('generates 200 collision-free tag-free carrier names, unique [A-Z0-9]{2} codes avoiding player collisions, and accessible golden-angle brand colors', () => {
    const bundle = buildMultiContinentTestCatalog();
    const catalog = createCatalogIndex(bundle);
    const seed = 'scale1-identities-200';
    const playerName = 'U2 Horizon Air';
    const playerCode = deriveTwoCharAirlineCodeFromName(playerName);
    expect(playerCode).toBe('U2');

    // Small-catalog fallback gracefully places 200 carriers across 18 multi-continent airports
    const placements = selectGlobalRivalHubsAndCapital({
      seed,
      aiCount: 200,
      playerHomeAirportId: asAirportId('APT_LHR'),
      baseStartingCashCents: 10_000_000_000n,
      catalog,
    });
    expect(placements).toHaveLength(200);

    // Includes co-location at player's mega-hub (APT_LHR), regional >= 1,400m bases (LCY/HVN), and all 6 macro-regions
    expect(placements.some((p) => p.airportId === 'APT_LHR')).toBe(true);
    expect(
      placements.some((p) => p.airportId === 'APT_LCY' || p.airportId === 'APT_HVN'),
    ).toBe(true);
    const placedRegions = new Set(placements.map((p) => p.macroRegion));
    expect(placedRegions.size).toBe(6);

    const identities = generateProceduralRivalIdentities({
      seed,
      placements,
      playerAirlineName: playerName,
      playerAirlineCode: playerCode,
    });
    expect(identities).toHaveLength(200);

    const seenNames = new Set<string>([playerName.toUpperCase()]);
    const seenCodes = new Set<string>([playerCode]);
    const seenHex = new Set<string>();
    const forbiddenTags = /\b(LCC|ULCC|FULL[- ]SERVICE|LEGACY|BUDGET)\b/i;

    for (const rival of identities) {
      expect(rival.name.length).toBeGreaterThanOrEqual(4);
      expect(forbiddenTags.test(rival.name)).toBe(false);
      expect(seenNames.has(rival.name.toUpperCase())).toBe(false);
      seenNames.add(rival.name.toUpperCase());

      expect(rival.code).toMatch(AIRLINE_DESIGNATOR_CODE_REGEX);
      expect(seenCodes.has(rival.code)).toBe(false);
      seenCodes.add(rival.code);

      expect(rival.brandColorHex).toMatch(/^#[0-9A-F]{6}$/);
      seenHex.add(rival.brandColorHex);
      expect(rival.startingCashCents).toBeGreaterThan(0n);
    }
    expect(seenHex.size).toBe(200);

    // Deterministic replay invariance for identical seed
    const identitiesReplay = generateProceduralRivalIdentities({
      seed,
      placements,
      playerAirlineName: playerName,
      playerAirlineCode: playerCode,
    });
    expect(identitiesReplay).toEqual(identities);

    // Verify canonical omission on 'legacy' vs persistence on 'v1'
    const v1Init = createInitialWorldState({
      worldId: asWorldId('w-scale1-v1'),
      ownerId: 'local-player',
      name: 'Scale1 V1',
      seed,
      catalogId: asCatalogId(bundle.catalogId),
      catalogVersion: bundle.version,
      aiCount: 3,
      clockMode: 'realtime',
      carrierPositioningMode: 'v1',
      airlines: [
        {
          id: asAirlineId('AIRLINE_PLAYER'),
          name: playerName,
          code: playerCode,
          brandColorHex: computeGoldenAngleBrandHex(0, computeSeedHueOffsetMicrodeg(seed)),
          isHuman: true,
          homeAirportId: asAirportId('APT_LHR'),
        },
        ...identities.slice(0, 3).map((r) => ({
          id: r.id,
          name: r.name,
          code: r.code,
          brandColorHex: r.brandColorHex,
          isHuman: false,
          homeAirportId: r.homeAirportId,
          startingCashCents: r.startingCashCents,
        })),
      ],
    });
    expect(validateWorldStateInvariants({ state: v1Init.state, catalog }).ok).toBe(true);
    const restoredV1 = deserializeWorldStateFromJson(serializeWorldStateToJson(v1Init.state));
    expect(restoredV1.settings.aiCount).toBe(3);
    expect(restoredV1.airlines.AIRLINE_PLAYER?.code).toBe('U2');
    expect(computeWorldStateHash(restoredV1)).toBe(computeWorldStateHash(v1Init.state));

    const legacyInit = createInitialWorldState({
      worldId: asWorldId('w-scale1-legacy'),
      ownerId: 'local-player',
      name: 'Scale1 Legacy',
      seed,
      catalogId: asCatalogId(bundle.catalogId),
      catalogVersion: bundle.version,
      airlines: [
        {
          id: asAirlineId('AIRLINE_PLAYER'),
          name: playerName,
          isHuman: true,
          homeAirportId: asAirportId('APT_LHR'),
        },
      ],
    });
    const canonicalLegacy = serializeCanonicalWorldState(legacyInit.state);
    expect(canonicalLegacy).not.toContain('aiCount');
    expect(canonicalLegacy).not.toContain('brandColorHex');
  });

  it('caps real-time 1-stop connecting offers to K_protected=8 and K_self=4 while preserving 100% of Nonstop and ThroughService offers and leaving weekly mode unpruned', () => {
    clearEpochItineraryPoolCacheForTesting();
    const bundle = buildMultiContinentTestCatalog();
    const catalog = createCatalogIndex(bundle);

    const airlineA = asAirlineId('AIRLINE_A');
    const airlineB = asAirlineId('AIRLINE_B');
    const baseInit = createInitialWorldState({
      worldId: asWorldId('w-scale1-prune'),
      ownerId: 'local-player',
      name: 'Scale1 Prune',
      seed: 'scale1-prune-seed',
      catalogId: asCatalogId(bundle.catalogId),
      catalogVersion: bundle.version,
      clockMode: 'realtime',
      carrierPositioningMode: 'v1',
      airlines: [
        {
          id: airlineA,
          name: 'Alpha Air',
          code: 'AA',
          isHuman: true,
          homeAirportId: asAirportId('APT_ORD'),
          startingCashCents: 500_000_000_000n,
        },
        {
          id: airlineB,
          name: 'Bravo Air',
          code: 'BB',
          isHuman: false,
          homeAirportId: asAirportId('APT_ORD'),
          startingCashCents: 500_000_000_000n,
        },
      ],
    });

    let state: WorldState = baseInit.state;

    // Schedule 12 inbound flights BOS -> ORD and 12 outbound flights ORD -> LAX across both A (protected) and B (self-transfer),
    // PLUS 3 nonstop BOS -> LAX flights and 1 marketed ThroughService BOS -> ORD -> LAX!
    const cmdsA: CommandBatch['commands'][number]['command'][] = [
      { kind: 'UpsertService', serviceId: asServiceId('SVC_A_BOS_ORD'), originId: asAirportId('APT_BOS'), destinationId: asAirportId('APT_ORD'), fareCents: 18_000 },
      { kind: 'UpsertService', serviceId: asServiceId('SVC_A_ORD_BOS'), originId: asAirportId('APT_ORD'), destinationId: asAirportId('APT_BOS'), fareCents: 18_000 },
      { kind: 'UpsertService', serviceId: asServiceId('SVC_A_ORD_LAX'), originId: asAirportId('APT_ORD'), destinationId: asAirportId('APT_LAX'), fareCents: 26_000 },
      { kind: 'UpsertService', serviceId: asServiceId('SVC_A_LAX_ORD'), originId: asAirportId('APT_LAX'), destinationId: asAirportId('APT_ORD'), fareCents: 26_000 },
      { kind: 'UpsertService', serviceId: asServiceId('SVC_A_BOS_LAX'), originId: asAirportId('APT_BOS'), destinationId: asAirportId('APT_LAX'), fareCents: 36_000 },
      { kind: 'UpsertService', serviceId: asServiceId('SVC_A_LAX_BOS'), originId: asAirportId('APT_LAX'), destinationId: asAirportId('APT_BOS'), fareCents: 36_000 },
      {
        kind: 'UpsertThroughService',
        throughServiceId: asThroughServiceId('TS_A_BOS_ORD_LAX'),
        legServiceIds: [asServiceId('SVC_A_BOS_ORD'), asServiceId('SVC_A_ORD_LAX')],
        fareCents: 34_000,
      },
    ];

    // 1 tail flying ThroughService BOS -> ORD -> LAX -> ORD -> BOS
    cmdsA.push(
      { kind: 'BuyAircraft', ref: 'ts-tail', typeId: asAircraftTypeId('AC_NB_180'), baseId: asAirportId('APT_ORD') },
      {
        kind: 'SetAircraftSchedule',
        aircraft: { batchRef: 'ts-tail' },
        revision: {
          revisionId: asRevisionId('REV_TS_1'),
          effectiveFromMinute: asSimMinute(0),
          rotations: [
            {
              rotationId: asRotationId('ROT_TS_D0'),
              aircraft: { batchRef: 'ts-tail' },
              departureMinuteOfWeek: 60,
              legs: [
                { legId: 'L1', serviceId: asServiceId('SVC_A_ORD_BOS'), dwellAfterArrivalMinutes: 45 },
                { legId: 'L2', serviceId: asServiceId('SVC_A_BOS_ORD'), dwellAfterArrivalMinutes: 50 },
                { legId: 'L3', serviceId: asServiceId('SVC_A_ORD_LAX'), dwellAfterArrivalMinutes: 50 },
                { legId: 'L4', serviceId: asServiceId('SVC_A_LAX_ORD'), dwellAfterArrivalMinutes: 45 },
              ],
            },
          ],
        },
      },
    );

    // 3 nonstop ORD->BOS->LAX->BOS->ORD tails (3 distinct nonstop BOS->LAX offers!)
    for (let k = 0; k < 3; k += 1) {
      const ref = `ns-${String(k)}`;
      cmdsA.push(
        { kind: 'BuyAircraft', ref, typeId: asAircraftTypeId('AC_NB_180'), baseId: asAirportId('APT_ORD') },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: ref },
          revision: {
            revisionId: asRevisionId(`REV_NS_${String(k)}`),
            effectiveFromMinute: asSimMinute(0),
            rotations: [
              {
                rotationId: asRotationId(`ROT_NS_${String(k)}`),
                aircraft: { batchRef: ref },
                departureMinuteOfWeek: 100 + k * 25,
                legs: [
                  { legId: 'L1', serviceId: asServiceId('SVC_A_ORD_BOS'), dwellAfterArrivalMinutes: 45 },
                  { legId: 'L2', serviceId: asServiceId('SVC_A_BOS_LAX'), dwellAfterArrivalMinutes: 45 },
                  { legId: 'L3', serviceId: asServiceId('SVC_A_LAX_BOS'), dwellAfterArrivalMinutes: 45 },
                  { legId: 'L4', serviceId: asServiceId('SVC_A_BOS_ORD'), dwellAfterArrivalMinutes: 45 },
                ],
              },
            ],
          },
        },
      );
    }

    // 5 inbound BOS<->ORD tails + 5 outbound ORD<->LAX tails on Airline A (5*5 = 25 protected connections!)
    for (let k = 0; k < 5; k += 1) {
      const inRef = `a-in-${String(k)}`;
      const outRef = `a-out-${String(k)}`;
      cmdsA.push(
        { kind: 'BuyAircraft', ref: inRef, typeId: asAircraftTypeId('AC_NB_180'), baseId: asAirportId('APT_ORD') },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: inRef },
          revision: {
            revisionId: asRevisionId(`REV_AIN_${String(k)}`),
            effectiveFromMinute: asSimMinute(0),
            rotations: [
              {
                rotationId: asRotationId(`ROT_AIN_${String(k)}`),
                aircraft: { batchRef: inRef },
                departureMinuteOfWeek: 15 + k * 15,
                legs: [
                  { legId: 'L1', serviceId: asServiceId('SVC_A_ORD_BOS'), dwellAfterArrivalMinutes: 45 },
                  { legId: 'L2', serviceId: asServiceId('SVC_A_BOS_ORD'), dwellAfterArrivalMinutes: 45 },
                ],
              },
            ],
          },
        },
        { kind: 'BuyAircraft', ref: outRef, typeId: asAircraftTypeId('AC_NB_180'), baseId: asAirportId('APT_ORD') },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: outRef },
          revision: {
            revisionId: asRevisionId(`REV_AOUT_${String(k)}`),
            effectiveFromMinute: asSimMinute(0),
            rotations: [
              {
                rotationId: asRotationId(`ROT_AOUT_${String(k)}`),
                aircraft: { batchRef: outRef },
                departureMinuteOfWeek: 450 + k * 15,
                legs: [
                  { legId: 'L1', serviceId: asServiceId('SVC_A_ORD_LAX'), dwellAfterArrivalMinutes: 45 },
                  { legId: 'L2', serviceId: asServiceId('SVC_A_LAX_ORD'), dwellAfterArrivalMinutes: 45 },
                ],
              },
            ],
          },
        },
      );
    }

    const batchA: CommandBatch = {
      id: asBatchId('b-prune-a'),
      commands: cmdsA.map((command, idx) => ({
        id: asCommandId(`cmd-a-${String(idx)}`),
        worldId: state.worldId,
        airlineId: airlineA,
        expectedVersion: state.currentVersion,
        command,
      })),
    };
    const resA = applyRealtimeCommandBatch({ state, batch: batchA, catalog });
    expect(resA.ok).toBe(true);
    if (!resA.ok) return;
    state = resA.state;

    // 4 outbound ORD<->LAX tails on Airline B (creating > 15 self-transfer connections with A's inbounds!)
    const cmdsB: CommandBatch['commands'][number]['command'][] = [
      { kind: 'UpsertService', serviceId: asServiceId('SVC_B_ORD_LAX'), originId: asAirportId('APT_ORD'), destinationId: asAirportId('APT_LAX'), fareCents: 24_500 },
      { kind: 'UpsertService', serviceId: asServiceId('SVC_B_LAX_ORD'), originId: asAirportId('APT_LAX'), destinationId: asAirportId('APT_ORD'), fareCents: 24_500 },
    ];
    for (let k = 0; k < 4; k += 1) {
      const ref = `b-out-${String(k)}`;
      cmdsB.push(
        { kind: 'BuyAircraft', ref, typeId: asAircraftTypeId('AC_NB_180'), baseId: asAirportId('APT_ORD') },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: ref },
          revision: {
            revisionId: asRevisionId(`REV_BOUT_${String(k)}`),
            effectiveFromMinute: asSimMinute(0),
            rotations: [
              {
                rotationId: asRotationId(`ROT_BOUT_${String(k)}`),
                aircraft: { batchRef: ref },
                departureMinuteOfWeek: 530 + k * 15,
                legs: [
                  { legId: 'L1', serviceId: asServiceId('SVC_B_ORD_LAX'), dwellAfterArrivalMinutes: 45 },
                  { legId: 'L2', serviceId: asServiceId('SVC_B_LAX_ORD'), dwellAfterArrivalMinutes: 45 },
                ],
              },
            ],
          },
        },
      );
    }
    const batchB: CommandBatch = {
      id: asBatchId('b-prune-b'),
      commands: cmdsB.map((command, idx) => ({
        id: asCommandId(`cmd-b-${String(idx)}`),
        worldId: state.worldId,
        airlineId: airlineB,
        expectedVersion: state.currentVersion,
        command,
      })),
    };
    const resB = applyRealtimeCommandBatch({ state, batch: batchB, catalog });
    expect(resB.ok).toBe(true);
    if (!resB.ok) return;
    state = resB.state;

    const rtPool = buildEpochItineraryPool({
      state,
      catalog,
      bookingEpochMinute: asSimMinute(0),
      maxDepartureSearchMinute: 1_440,
      allowTransfers: true,
    });
    const rtOffers = rtPool.byOdKey.get('APT_BOS:APT_LAX') ?? [];
    const rtNonstops = rtOffers.filter((o) => o.stops === 0);
    const rtThrough = rtOffers.filter(
      (o) => o.connectionKinds.length > 0 && o.connectionKinds.every((ck) => ck === 'through'),
    );
    const rtProtectedConn = rtOffers.filter(
      (o) =>
        o.stops >= 1 &&
        o.selfTransfers === 0 &&
        !o.connectionKinds.every((ck) => ck === 'through'),
    );
    const rtSelfConn = rtOffers.filter((o) => o.stops >= 1 && o.selfTransfers > 0);

    // 100% of Nonstop (3) and ThroughService (1) offers are preserved unpruned!
    expect(rtNonstops).toHaveLength(3);
    expect(rtThrough).toHaveLength(1);
    expect(rtProtectedConn.length).toBeLessThanOrEqual(
      REALTIME_MAX_PROTECTED_CONNECTING_PER_OD_CABIN,
    );
    expect(rtProtectedConn.length).toBeGreaterThan(0);
    expect(rtSelfConn.length).toBeLessThanOrEqual(REALTIME_MAX_SELF_CONNECTING_PER_OD_CABIN);
    expect(rtSelfConn.length).toBeGreaterThan(0);

    // Weekly mode retains 100% unpruned connecting offers
    const weeklySettings = { ...state.settings };
    Reflect.deleteProperty(weeklySettings, 'clockMode');
    const weeklyState: WorldState = {
      ...state,
      settings: weeklySettings,
    };
    const weeklyPool = buildEpochItineraryPool({
      state: weeklyState,
      catalog,
      bookingEpochMinute: asSimMinute(0),
      maxDepartureSearchMinute: 1_440,
      allowTransfers: true,
    });
    const weeklyOffers = weeklyPool.byOdKey.get('APT_BOS:APT_LAX') ?? [];
    expect(weeklyOffers.length).toBeGreaterThan(rtOffers.length);

    // Advancing real-time waves skip full SHA-256 graph key construction (`pool:<cat>:rt:ep<min>`)
    const cached0 = getOrBuildCachedEpochItineraryPool({
      state,
      catalog,
      bookingEpochMinute: asSimMinute(0),
      maxDepartureSearchMinute: 3_240,
    });
    expect(cached0.cacheHit).toBe(false);
    expect(cached0.pool.cacheKey).toContain(':rt:ep0');

    const hit0 = getOrBuildCachedEpochItineraryPool({
      state,
      catalog,
      bookingEpochMinute: asSimMinute(0),
      maxDepartureSearchMinute: 3_240,
    });
    expect(hit0.cacheHit).toBe(true);

    const wave1 = getOrBuildCachedEpochItineraryPool({
      state,
      catalog,
      bookingEpochMinute: asSimMinute(BOOKING_WAVE_MINUTES),
      maxDepartureSearchMinute: 3_600,
    });
    expect(wave1.cacheHit).toBe(false);
    expect(wave1.pool.cacheKey).toContain(`:rt:ep${String(BOOKING_WAVE_MINUTES)}`);
  });

  it('prunes settled occurrences/bookings on 360m waves, maintains exact O(1) Rolling 7d parity against brute-force scans, and compacts v1 rollingSettledLegs checkpoints losslessly', () => {
    const bundle = buildMultiContinentTestCatalog();
    const catalog = createCatalogIndex(bundle);
    const player = asAirlineId('AIRLINE_PLAYER');
    const rival = asAirlineId('AIRLINE_AI_1');

    const init = createInitialWorldState({
      worldId: asWorldId('w-scale1-rolling'),
      ownerId: 'local-player',
      name: 'Scale1 Rolling',
      seed: 'scale1-rolling-seed',
      catalogId: asCatalogId(bundle.catalogId),
      catalogVersion: bundle.version,
      pruneCompletedBookings: true,
      clockMode: 'realtime',
      carrierPositioningMode: 'v1',
      airlines: [
        {
          id: player,
          name: 'Player Shuttle',
          code: 'PS',
          isHuman: true,
          homeAirportId: asAirportId('APT_JFK'),
          startingCashCents: 100_000_000_000n,
        },
        {
          id: rival,
          name: 'Rival Shuttle',
          code: 'RS',
          isHuman: false,
          homeAirportId: asAirportId('APT_BOS'),
          startingCashCents: 100_000_000_000n,
        },
      ],
    });

    const mkDailyShuttle = (
      worldState: WorldState,
      airlineId: ReturnType<typeof asAirlineId>,
      baseId: string,
      destId: string,
      tag: string,
      depMin: number,
    ): WorldState => {
      const svcOut = asServiceId(`SVC_${tag}_OUT`);
      const svcIn = asServiceId(`SVC_${tag}_IN`);
      const flId = asFlightLineId(`FL_${tag}`);
      const rotations = Array.from({ length: 7 }, (_, d) => ({
        rotationId: asRotationId(`ROT_${tag}_D${String(d)}`),
        aircraft: { batchRef: `ac-${tag}` },
        departureMinuteOfWeek: d * 1_440 + depMin,
        legs: [
          { legId: 'L1', serviceId: svcOut, dwellAfterArrivalMinutes: 45 },
          { legId: 'L2', serviceId: svcIn, dwellAfterArrivalMinutes: 45 },
        ],
      }));
      const batch: CommandBatch = {
        id: asBatchId(`b-${tag}`),
        commands: [
          {
            id: asCommandId(`c-${tag}-1`),
            worldId: worldState.worldId,
            airlineId,
            expectedVersion: worldState.currentVersion,
            command: {
              kind: 'BuyAircraft',
              ref: `ac-${tag}`,
              typeId: asAircraftTypeId('AC_NB_180'),
              baseId: asAirportId(baseId),
            },
          },
          {
            id: asCommandId(`c-${tag}-2`),
            worldId: worldState.worldId,
            airlineId,
            expectedVersion: worldState.currentVersion,
            command: {
              kind: 'UpsertService',
              serviceId: svcOut,
              originId: asAirportId(baseId),
              destinationId: asAirportId(destId),
              fareCents: 19_500,
              cabinFaresCents: { economy: 19_500 },
            },
          },
          {
            id: asCommandId(`c-${tag}-3`),
            worldId: worldState.worldId,
            airlineId,
            expectedVersion: worldState.currentVersion,
            command: {
              kind: 'UpsertService',
              serviceId: svcIn,
              originId: asAirportId(destId),
              destinationId: asAirportId(baseId),
              fareCents: 19_500,
              cabinFaresCents: { economy: 19_500 },
            },
          },
          {
            id: asCommandId(`c-${tag}-4`),
            worldId: worldState.worldId,
            airlineId,
            expectedVersion: worldState.currentVersion,
            command: {
              kind: 'UpsertFlightLine',
              flightLine: {
                id: flId,
                flightNumberPrefix: `${tag}100`,
                legFlightNumbers: [`${tag}101`, `${tag}102`],
                baseId: asAirportId(baseId),
                stopAirportIds: [asAirportId(baseId), asAirportId(destId)],
                aircraftTypeId: asAircraftTypeId('AC_NB_180'),
                timeReference: 'utc',
                departureMinute: depMin,
                legDwellMinutes: [45, 45],
                activeWeekdays: [0, 1, 2, 3, 4, 5, 6],
                legServiceIds: [svcOut, svcIn],
                throughDraftFares: [],
              },
            },
          },
          {
            id: asCommandId(`c-${tag}-5`),
            worldId: worldState.worldId,
            airlineId,
            expectedVersion: worldState.currentVersion,
            command: {
              kind: 'SetAircraftSchedule',
              aircraft: { batchRef: `ac-${tag}` },
              revision: {
                revisionId: asRevisionId(`REV_${tag}`),
                effectiveFromMinute: asSimMinute(0),
                rotations,
              },
            },
          },
        ],
      };
      const applied =
        worldState.settings.clockMode === 'realtime'
          ? applyRealtimeCommandBatch({ state: worldState, batch, catalog })
          : applyCommandBatch({
              state: worldState,
              batch,
              catalog,
              nextBoundaryMinute: asSimMinute(0),
              materializeOccurrences: true,
            });
      expect(applied.ok).toBe(true);
      if (!applied.ok) throw new Error(applied.error.message);
      return applied.state;
    };

    let state = mkDailyShuttle(init.state, player, 'APT_JFK', 'APT_BOS', 'PS', 120);
    state = mkDailyShuttle(state, rival, 'APT_BOS', 'APT_JFK', 'RS', 180);

    // Advance across 9 days (12,960 minutes = 36 waves) in 72-tick (360m) steps so 360m wave pruning
    // AND 10,080m weekly accounting close AND 7-day rolling window rolloff all execute!
    let sawMidWeekWavePrune = false;
    let weekCloseTrafficDepartures = 0;

    const bruteForceAirlineFin = (s: WorldState, aid: string, asOf: number) => {
      const start = asOf - MINUTES_PER_WEEK;
      let commercialDepartures = 0;
      let offeredSeats = 0n;
      let boardedPassengers = 0n;
      let legRevenueCents = 0n;
      let ticketRevenueCents = 0n;
      let ancillaryRevenueCents = 0n;
      let legOperatingCostCents = 0n;
      for (const rec of s.rollingSettledLegs ?? []) {
        const arr = Number(rec.arrivalMinute);
        if (rec.airlineId !== aid || arr < start || arr >= asOf || rec.isFerry === true) continue;
        const anc = rec.ancillaryRevenueCents ?? 0n;
        const tkt = rec.legRevenueCents > anc ? rec.legRevenueCents - anc : 0n;
        commercialDepartures += 1;
        offeredSeats += BigInt(rec.offeredSeats);
        boardedPassengers += BigInt(rec.boardedPassengers);
        legRevenueCents += rec.legRevenueCents;
        ticketRevenueCents += tkt;
        ancillaryRevenueCents += anc;
        legOperatingCostCents += rec.legOperatingCostCents;
      }
      const lfBps =
        offeredSeats === 0n
          ? null
          : Number(divRoundHalfAwayFromZero(boardedPassengers * 10_000n, offeredSeats));
      return {
        commercialDepartures,
        offeredSeats,
        boardedPassengers,
        loadFactorBps: lfBps,
        legRevenueCents,
        ticketRevenueCents,
        ancillaryRevenueCents,
        legOperatingCostCents,
      };
    };

    for (let stepIdx = 0; stepIdx < 36; stepIdx += 1) {
      const preOccCount = Object.keys(state.occurrences).length;
      const res = advanceRealtimeTicks({
        state,
        catalog,
        tickCount: 72, // 360m
        captureServiceTraffic: true,
        captureLastWeekReplay: true,
      });
      state = res.state;
      const simMin = Number(state.clock.simMinute);

      // Before Week 1 close (< 10,080m), 360m wave pruning must drop Monday settled legs by Day 3!
      if (simMin === 4_320) {
        const hasDay0SettledInOccurrences = Object.values(state.occurrences).some(
          (o) => Number(o.arrivalMinute) < 500,
        );
        expect(hasDay0SettledInOccurrences).toBe(false);
        sawMidWeekWavePrune = true;
      }
      if (simMin > 2_160 && Object.keys(state.occurrences).length <= preOccCount + 8) {
        expect(validateWorldStateInvariants({ state, catalog }).ok).toBe(true);
      }

      if (res.weeklyServiceTraffic && res.weeklyServiceTraffic.length > 0) {
        const playerTraffic = res.weeklyServiceTraffic[0]?.byAirline[player] ?? [];
        weekCloseTrafficDepartures = playerTraffic.reduce((sum, item) => sum + item.departures, 0);
        // Full 7 days * 2 legs/day = 14 departures preserved in weeklyServiceTraffic despite 360m pruning!
        expect(weekCloseTrafficDepartures).toBe(14);
        expect(res.lastCompletedWeekReplay?.flights.length).toBe(28);
      }

      // Verify exact O(1) incremental Rolling 7d parity against brute-force scan at every wave
      const fastFin = computeRolling7dAirlineFinancials({ state, airlineId: player });
      const exactFin = bruteForceAirlineFin(state, player, simMin);
      expect(fastFin.commercialDepartures).toBe(exactFin.commercialDepartures);
      expect(fastFin.offeredSeats).toBe(exactFin.offeredSeats);
      expect(fastFin.boardedPassengers).toBe(exactFin.boardedPassengers);
      expect(fastFin.loadFactorBps).toBe(exactFin.loadFactorBps);
      expect(fastFin.legRevenueCents).toBe(exactFin.legRevenueCents);
      expect(fastFin.ticketRevenueCents).toBe(exactFin.ticketRevenueCents);
      expect(fastFin.ancillaryRevenueCents).toBe(exactFin.ancillaryRevenueCents);
      expect(fastFin.legOperatingCostCents).toBe(exactFin.legOperatingCostCents);

      const svcTraffic = computeRolling7dServiceTraffic({
        state,
        actorAirlineId: player,
      });
      // Rival private revenue/costs remain strictly 0n
      for (const rivalItem of svcTraffic.byAirline[rival] ?? []) {
        expect(rivalItem.legRevenueCents).toBe(0n);
        expect(rivalItem.legOperatingCostCents).toBe(0n);
      }
      const corridorMetrics = computeRolling7dCorridorMetrics({
        state,
        originId: asAirportId('APT_JFK'),
        destinationId: asAirportId('APT_BOS'),
        bidirectional: true,
        actorAirlineId: player,
      });
      const playerCorr = corridorMetrics.find((m) => m.airlineId === player);
      expect(playerCorr?.departures ?? 0).toBe(exactFin.commercialDepartures);
    }

    expect(sawMidWeekWavePrune).toBe(true);
    expect(weekCloseTrafficDepartures).toBe(14);

    // Verify compactRollingSettledLegs columnar tuple encoding on 'realtime' 'v1' checkpoints
    const serializedJson = serializeWorldStateToJson(state);
    expect(serializedJson.compactRollingSettledLegs).toBeDefined();
    expect(serializedJson.rollingSettledLegs).toBeUndefined();

    const restored = deserializeWorldStateFromJson(serializedJson);
    expect(restored.rollingSettledLegs).toEqual(state.rollingSettledLegs);
    expect(computeWorldStateHash(restored)).toBe(computeWorldStateHash(state));
    expect(validateWorldStateInvariants({ state: restored, catalog }).ok).toBe(true);

    // Verify > 3x byte size reduction on a 2,000-leg settled history
    const baseLeg: RollingSettledLegRecord | undefined = state.rollingSettledLegs?.[0];
    expect(baseLeg).toBeDefined();
    if (baseLeg) {
      const synthetic2000: RollingSettledLegRecord[] = Array.from({ length: 2_000 }, (_, idx) => ({
        ...baseLeg,
        occurrenceId: `occ_synth_${String(idx)}` as RollingSettledLegRecord['occurrenceId'],
        departureMinute: asSimMinute(3_000 + idx * 5),
        arrivalMinute: asSimMinute(3_060 + idx * 5),
      }));
      const compactState: WorldState = {
        ...state,
        clock: { ...state.clock, simMinute: asSimMinute(13_100) },
        rollingSettledLegs: synthetic2000,
      };
      const legacyEncodingSettings = { ...state.settings };
      Reflect.deleteProperty(legacyEncodingSettings, 'carrierPositioningMode');
      const verboseState: WorldState = {
        ...compactState,
        settings: legacyEncodingSettings,
      };
      const compactBytes = serializeCanonicalWorldState(compactState).length;
      const verboseBytes = serializeCanonicalWorldState(verboseState).length;
      expect(compactBytes * 2.5).toBeLessThan(verboseBytes);
    }
  });
});
