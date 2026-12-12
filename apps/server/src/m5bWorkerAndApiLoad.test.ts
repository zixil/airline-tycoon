import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import {
  AdvanceWorldResponseSchema,
  GetJobResponseSchema,
  MINUTES_PER_WEEK,
  asAircraftId,
  asAircraftTypeId,
  asAirlineId,
  asAirportId,
  asBatchId,
  asCatalogId,
  asCommandId,
  asPartnershipId,
  asRevisionId,
  asRotationId,
  asServiceId,
  asSimMinute,
  asThroughServiceId,
  asWorldId,
  createSeededRng,
  type AirportFixture,
  type CatalogBundle,
  type RotationTemplate,
} from '@airline-tycoon/shared';
import { createWorldAiPlanningHook, seedInitialRivalNetworks } from '@airline-tycoon/ai';
import {
  createPersistence,
  loadCatalogFixture,
  resolveMvp100CatalogFixturePath,
} from '@airline-tycoon/database';
import {
  advanceWeek,
  applyCommandBatch,
  clearCatalogDistanceCacheForTesting,
  clearEpochItineraryPoolCacheForTesting,
  clearStaticCatalogDemandCacheForTesting,
  computeLegBlockMinutes,
  computeReferenceFareCents,
  computeWorldStateHash,
  createInitialWorldState,
  estimateAirportRunwayCapacity,
  formatEventCursor,
  postAircraftPurchase,
  refreshMaterializedOccurrences,
  serializeWorldStateToJson,
  type AircraftScheduleState,
  type AircraftState,
  type AirlineState,
  type CommercialServiceState,
  type PartnershipState,
  type SimulationLedgerEntry,
  type WorldState,
} from '@airline-tycoon/simulation';
import {
  DEFAULT_LOCAL_ACTOR_ID,
  FencedWorldAdvanceCoordinator,
  PLAYER_AIRLINE_ID,
  RIVAL_AI_SEEDS,
  SharedMemoryComputePool,
  WorldWorkerClient,
  buildServerApp,
  createPersistedWorld,
  resolveDefaultComputePoolSize,
} from './index.js';

function computePercentile(sortedSamples: readonly number[], p: number): number {
  if (sortedSamples.length === 0) return 0;
  const idx = Math.min(
    sortedSamples.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedSamples.length) - 1),
  );
  return sortedSamples[idx] ?? 0;
}

function buildTierMLoadTestFixture(): {
  readonly bundle: CatalogBundle;
  readonly contentHash: string;
  readonly state: WorldState;
  readonly initialLedgerEntries: readonly SimulationLedgerEntry[];
} {
  const rng = createSeededRng('m5b-tier-m-1000-api-load-v1');
  const offsets = [-480, -360, -300, -180, 0, 60, 120, 240, 480, 540];
  const regions = ['NA', 'EU', 'APAC', 'LATAM', 'MEA'];
  const airports: AirportFixture[] = [];

  for (let i = 0; i < 1_000; i += 1) {
    const isHub = i < 30;
    const runwayCount = isHub ? 4 : rng.nextInt(1, 3);
    const eff = isHub ? 9_200 : rng.nextInt(8_200, 9_000);
    const cap = estimateAirportRunwayCapacity({ runwayCount, runwayEfficiencyBps: eff });
    const c0 = String.fromCharCode(65 + Math.floor(i / 676));
    const c1 = String.fromCharCode(65 + (Math.floor(i / 26) % 26));
    const c2 = String.fromCharCode(65 + (i % 26));
    const iata = `${c0}${c1}${c2}`;
    const num = String(i + 1).padStart(4, '0');

    // Place hubs and spokes in tight regional clusters so every hub has scores of in-range spokes.
    const band = i % 5;
    const baseLat = [-20_000_000, 35_000_000, 46_000_000, 32_000_000, 15_000_000][band] ?? 35_000_000;
    const baseLon = [-55_000_000, -98_000_000, 10_000_000, 118_000_000, 45_000_000][band] ?? 0;

    airports.push({
      id: asAirportId(`APT_TM_${num}`),
      iataCode: iata,
      icaoCode: `K${iata}`,
      name: `Tier-M Load Airport ${num}`,
      city: `City ${num}`,
      country: `RegionCountry ${String(band + 1)}`,
      region: regions[band] ?? 'NA',
      latitudeMicrodeg: baseLat + rng.nextInt(-9_000_000, 9_000_000),
      longitudeMicrodeg: baseLon + rng.nextInt(-14_000_000, 14_000_000),
      elevationMeters: rng.nextInt(10, 350),
      populationCatchment: isHub ? rng.nextInt(4_500_000, 9_500_000) : rng.nextInt(250_000, 2_800_000),
      incomeIndexBps: rng.nextInt(9_000, 13_000),
      tourismIndexBps: rng.nextInt(9_000, 12_800),
      runwayCount,
      longestRunwayMeters: isHub ? 3_900 : 2_900,
      runwayEfficiencyBps: eff,
      capacityProvenance: isHub ? 'published' : 'estimated',
      capacitySourceVersion: 'synthetic-m5b-tier-m-api',
      movementsPerHour: isHub ? Math.max(180, cap.movementsPerHour) : cap.movementsPerHour,
      movementsPer15Minutes: isHub ? Math.max(60, cap.movementsPer15Minutes) : cap.movementsPer15Minutes,
      departureFeeCents: 130_000,
      arrivalFeeCents: 130_000,
      utcOffsetMinutes: offsets[band * 2] ?? 0,
    });
  }

  const acType = {
    id: asAircraftTypeId('AC_TM_NB180'),
    modelCode: 'TM-N180',
    manufacturer: 'AeroSynth',
    name: 'Tier-M Narrowbody 180',
    economySeats: 180,
    rangeMeters: 6_500_000,
    cruiseKmh: 845,
    turnaroundMinutes: 40,
    fuelBurnKgPerKmMilli: 2_600,
    fixedFuelKgMilli: 300_000,
    maintenanceCentsPerBlockHour: 180_000,
    crewCentsPerBlockHour: 130_000,
    purchasePriceCents: '4800000000',
    minRunwayLengthMeters: 2_000,
  };

  const bundle: CatalogBundle = {
    catalogId: asCatalogId('cat-m5b-tier-m-1000-api'),
    version: '1.0.0-m5b-load',
    provenance: 'synthetic-m5b-tier-m-api-load-test',
    licenseId: 'PROJECT-SYNTHETIC-M5B',
    airports,
    aircraftTypes: [acType],
  };

  const pool = new SharedMemoryComputePool({ workerCount: resolveDefaultComputePoolSize() });
  const { catalog } = pool.prepareCatalogAndStaticDemand(bundle);
  void pool.close();

  const airlineSeeds = Array.from({ length: 30 }, (_, idx) => {
    const id = idx === 0 ? PLAYER_AIRLINE_ID : asAirlineId(`AIR_TM_${String(idx).padStart(2, '0')}`);
    const hub = airports[idx];
    if (!hub) throw new Error('Missing hub airport');
    return {
      id,
      name: idx === 0 ? 'Player Tier-M Carrier' : `Rival Tier-M ${String(idx)}`,
      isHuman: idx === 0,
      homeAirportId: hub.id,
      startingCashCents: 350_000_000_000n,
    };
  });

  const init = createInitialWorldState({
    worldId: asWorldId('w-m5b-tier-m-load'),
    ownerId: DEFAULT_LOCAL_ACTOR_ID,
    name: 'Tier M 1000-Airport Concurrent Load World',
    seed: 'm5b-tier-m-world-seed',
    catalogId: bundle.catalogId,
    catalogVersion: bundle.version,
    maxPartnersPerAirline: 3,
    difficulty: 'easy',
    pruneCompletedBookings: true,
    coalesceEpochManifests: true,
    airlines: airlineSeeds,
  });

  const airlines: Record<string, AirlineState> = { ...init.state.airlines };
  const services: Record<string, CommercialServiceState> = {};
  const fleet: Record<string, AircraftState> = {};
  const schedules: Record<string, AircraftScheduleState> = {};
  const partnerships: Record<string, PartnershipState> = {};
  const ledgerEntries: SimulationLedgerEntry[] = [...init.ledgerEntries];
  const settledIds: string[] = [...init.state.settledIds];
  const settledSet = new Set<string>(settledIds);

  // Add 15 bilateral partnerships across pairs `(2k, 2k+1)`.
  for (let k = 0; k < 15; k += 1) {
    const a = airlineSeeds[k * 2]?.id;
    const b = airlineSeeds[k * 2 + 1]?.id;
    if (!a || !b) continue;
    const [airlineAId, airlineBId] = a < b ? [a, b] : [b, a];
    const pId = asPartnershipId(`PART_TM_${String(k + 1)}`);
    partnerships[pId] = {
      id: pId,
      airlineAId,
      airlineBId,
      effectiveFromMinute: asSimMinute(0),
      effectiveUntilMinute: null,
    };
  }

  // Give each of the 30 airlines 84 spoke pairs (`2 * 84 * 30 = 5,040` directed services!) across 42 tails (`1,260` aircraft).
  let acCounter = 0;
  for (let aIdx = 0; aIdx < 30; aIdx += 1) {
    const seedAir = airlineSeeds[aIdx];
    const hub = airports[aIdx];
    if (!seedAir || !hub) continue;
    const band = aIdx % 5;

    // Collect in-range spokes in the same regional band (`j >= 30 && j % 5 === band`).
    const spokes: AirportFixture[] = [];
    for (let j = 30 + band; j < 1_000 && spokes.length < 84; j += 5) {
      const cand = airports[j];
      if (!cand) continue;
      const dist = catalog.getPairDistanceMeters(hub.id, cand.id);
      if (dist >= 120_000 && dist <= 4_800_000) {
        spokes.push(cand);
      }
    }

    for (let t = 0; t < 42 && t * 2 < spokes.length; t += 1) {
      acCounter += 1;
      const acId = asAircraftId(`AC_TM_${String(acCounter).padStart(4, '0')}`);
      const airline = airlines[seedAir.id];
      if (!airline) continue;
      const settlementId = `buy:${acId}`;
      const price = BigInt(acType.purchasePriceCents);
      const bought = postAircraftPurchase({
        airlineId: seedAir.id,
        balances: airline.ledger,
        purchasePriceCents: price,
        settlementId,
        settledIds: settledSet,
      });
      if (!bought.ok) throw new Error('Purchase failed in Tier-M fixture');
      settledSet.add(settlementId);
      settledIds.push(settlementId);
      ledgerEntries.push(...bought.entries);
      airlines[seedAir.id] = { ...airline, ledger: bought.balances };

      fleet[acId] = {
        id: acId,
        ownerAirlineId: seedAir.id,
        typeId: acType.id,
        maintenanceBaseId: hub.id,
        currentAirportId: hub.id,
        lifecycle: 'active',
        purchasePriceCents: price,
        accumulatedDepreciationCents: 0n,
        purchasedAtMinute: asSimMinute(0),
        groundOccupancyUntilMinute: asSimMinute(0),
        retirementEffectiveMinute: null,
        saleSettlementId: null,
        inFlightOccurrenceId: null,
        ageWeeks: 0,
      };

      const rotations: RotationTemplate[] = [];
      for (let slot = 0; slot < 2; slot += 1) {
        const spoke = spokes[t * 2 + slot];
        if (!spoke) continue;
        const distOut = catalog.getPairDistanceMeters(hub.id, spoke.id);
        const fare = computeReferenceFareCents(distOut);
        const outId = asServiceId(`SVC_TM_${String(aIdx)}_${spoke.id}_OUT`);
        const inId = asServiceId(`SVC_TM_${String(aIdx)}_${spoke.id}_IN`);
        services[outId] = {
          id: outId,
          airlineId: seedAir.id,
          originId: hub.id,
          destinationId: spoke.id,
          fareCents: fare,
          fareHistory: [{ fareCents: fare, effectiveAtMinute: asSimMinute(0) }],
          lifecycle: 'active',
          discontinueEffectiveMinute: null,
        };
        services[inId] = {
          id: inId,
          airlineId: seedAir.id,
          originId: spoke.id,
          destinationId: hub.id,
          fareCents: fare,
          fareHistory: [{ fareCents: fare, effectiveAtMinute: asSimMinute(0) }],
          lifecycle: 'active',
          discontinueEffectiveMinute: null,
        };

        const blockMin = computeLegBlockMinutes(distOut, acType.cruiseKmh);
        const days = slot === 0 ? [0, 2, 4] : [1, 3, 5];
        const minuteOfDay = 360 + ((t * 19 + slot * 360) % 480);
        for (const day of days) {
          const depMin = day * 1_440 + minuteOfDay;
          if (depMin + blockMin * 2 + 120 >= (day + 1) * 1_440) continue;
          rotations.push({
            rotationId: asRotationId(`ROT_${acId}_S${String(slot)}_D${String(day)}`),
            aircraft: { aircraftId: acId },
            departureMinuteOfWeek: depMin,
            legs: [
              { legId: 'L1', serviceId: outId, dwellAfterArrivalMinutes: 45 },
              { legId: 'L2', serviceId: inId, dwellAfterArrivalMinutes: 45 },
            ],
          });
        }
      }

      rotations.sort((a, b) => a.departureMinuteOfWeek - b.departureMinuteOfWeek);
      schedules[acId] = {
        aircraftId: acId,
        activeRevision: {
          revisionId: asRevisionId(`REV_${acId}_0`),
          effectiveFromMinute: 0,
          rotations,
        },
        pendingRevisions: [],
      };
    }
  }

  let state: WorldState = {
    ...init.state,
    airlines,
    fleet,
    services,
    schedules,
    partnerships,
    settledIds,
  };
  state = refreshMaterializedOccurrences({
    state,
    catalog,
    nextBoundaryMinute: asSimMinute(0),
  });

  return {
    bundle,
    contentHash: 'sha256-m5b-tier-m-1000-api',
    state,
    initialLedgerEntries: ledgerEntries,
  };
}

describe('M5-B: Real worker_threads SharedArrayBuffer Invariance & Concurrent Tier-M /api/v1 p95 <= 250ms Gate', () => {
  it(
    'produces bit-identical 3-week stateHash across workerCount = 1, 2, 4 on real OS worker_threads + FencedWorldAdvanceCoordinator',
    async () => {
      const mvp = loadCatalogFixture(resolveMvp100CatalogFixturePath());
      const aiHook = createWorldAiPlanningHook();

      const buildSeededMvpWorld = (): { state: WorldState } => {
        const poolTmp = new SharedMemoryComputePool({ workerCount: 1 });
        const { catalog } = poolTmp.prepareCatalogAndStaticDemand(mvp.bundle);
        void poolTmp.close();

        const home0 = catalog.sortedAirports[0];
        const homeSpoke1 = catalog.sortedAirports[1];
        const homeSpoke2 = catalog.sortedAirports[2];
        if (!home0 || !homeSpoke1 || !homeSpoke2) {
          throw new Error('Expected >= 3 airports in MVP catalog');
        }

        const init = createInitialWorldState({
          worldId: asWorldId('w-m5b-worker-parity'),
          ownerId: DEFAULT_LOCAL_ACTOR_ID,
          name: 'M5-B Worker Count Invariance World',
          seed: 'm5b-worker-threads-parity-seed',
          catalogId: mvp.bundle.catalogId,
          catalogVersion: mvp.bundle.version,
          maxPartnersPerAirline: 3,
          difficulty: 'normal',
          pruneCompletedBookings: true,
          coalesceEpochManifests: true,
          airlines: [
            {
              id: PLAYER_AIRLINE_ID,
              name: 'Player Parity Air',
              isHuman: true,
              homeAirportId: home0.id,
            },
            ...RIVAL_AI_SEEDS.map((r, idx) => ({
              id: r.id,
              name: r.name,
              isHuman: false,
              homeAirportId: (catalog.sortedAirports[(idx + 1) * 10] ?? home0).id,
            })),
          ],
        });

        const seeded = seedInitialRivalNetworks({
          state: init.state,
          catalog,
          playerHomeAirportId: home0.id,
          difficulty: 'normal',
        });

        // Add a player multi-stop triangle + ThroughService + bilateral partnership offer to AIRLINE_AI_1!
        const acType = [...catalog.aircraftTypes.values()].find((t) => t.rangeMeters >= 5_500_000);
        if (!acType) throw new Error('Expected narrowbody/widebody aircraft type');
        const playerSpokes = catalog.sortedAirports.filter((a) => {
          if (a.id === home0.id || a.longestRunwayMeters < acType.minRunwayLengthMeters) return false;
          const d = catalog.getPairDistanceMeters(home0.id, a.id);
          return d >= 400_000 && d <= 2_200_000;
        });
        const spA = playerSpokes[0];
        const spB = playerSpokes[1];
        let st = seeded.state;
        if (spA && spB && catalog.getPairDistanceMeters(spA.id, spB.id) <= acType.rangeMeters) {
          const applied = applyCommandBatch({
            state: st,
            catalog,
            nextBoundaryMinute: asSimMinute(0),
            materializeOccurrences: true,
            batch: {
              id: asBatchId('b-player-m5b-parity'),
              commands: [
                {
                  id: asCommandId('c-p1'),
                  worldId: st.worldId,
                  airlineId: PLAYER_AIRLINE_ID,
                  expectedVersion: 0,
                  command: {
                    kind: 'BuyAircraft',
                    ref: 'p-ac1',
                    typeId: acType.id,
                    baseId: home0.id,
                  },
                },
                {
                  id: asCommandId('c-p2'),
                  worldId: st.worldId,
                  airlineId: PLAYER_AIRLINE_ID,
                  expectedVersion: 0,
                  command: {
                    kind: 'UpsertService',
                    serviceId: asServiceId('SVC_P_1'),
                    originId: home0.id,
                    destinationId: spA.id,
                    fareCents: 24_500,
                  },
                },
                {
                  id: asCommandId('c-p3'),
                  worldId: st.worldId,
                  airlineId: PLAYER_AIRLINE_ID,
                  expectedVersion: 0,
                  command: {
                    kind: 'UpsertService',
                    serviceId: asServiceId('SVC_P_2'),
                    originId: spA.id,
                    destinationId: spB.id,
                    fareCents: 19_500,
                  },
                },
                {
                  id: asCommandId('c-p4'),
                  worldId: st.worldId,
                  airlineId: PLAYER_AIRLINE_ID,
                  expectedVersion: 0,
                  command: {
                    kind: 'UpsertService',
                    serviceId: asServiceId('SVC_P_3'),
                    originId: spB.id,
                    destinationId: home0.id,
                    fareCents: 26_500,
                  },
                },
                {
                  id: asCommandId('c-p5'),
                  worldId: st.worldId,
                  airlineId: PLAYER_AIRLINE_ID,
                  expectedVersion: 0,
                  command: {
                    kind: 'UpsertThroughService',
                    throughServiceId: asThroughServiceId('TSVC_P_12'),
                    legServiceIds: [asServiceId('SVC_P_1'), asServiceId('SVC_P_2')],
                    fareCents: 38_900,
                  },
                },
                {
                  id: asCommandId('c-p6'),
                  worldId: st.worldId,
                  airlineId: PLAYER_AIRLINE_ID,
                  expectedVersion: 0,
                  command: {
                    kind: 'SetAircraftSchedule',
                    aircraft: { batchRef: 'p-ac1' },
                    revision: {
                      revisionId: asRevisionId('REV_P_AC1_0'),
                      effectiveFromMinute: 0,
                      rotations: [0, 2, 4].map((d) => ({
                        rotationId: asRotationId(`ROT_P_D${String(d)}`),
                        aircraft: { batchRef: 'p-ac1' },
                        departureMinuteOfWeek: d * 1_440 + 450,
                        legs: [
                          { legId: 'L1', serviceId: asServiceId('SVC_P_1'), dwellAfterArrivalMinutes: 50 },
                          { legId: 'L2', serviceId: asServiceId('SVC_P_2'), dwellAfterArrivalMinutes: 50 },
                          { legId: 'L3', serviceId: asServiceId('SVC_P_3'), dwellAfterArrivalMinutes: 45 },
                        ],
                      })),
                    },
                  },
                },
                {
                  id: asCommandId('c-p7'),
                  worldId: st.worldId,
                  airlineId: PLAYER_AIRLINE_ID,
                  expectedVersion: 0,
                  command: {
                    kind: 'OfferPartnership',
                    partnerAirlineId: asAirlineId('AIRLINE_AI_1'),
                  },
                },
              ],
            },
          });
          if (applied.ok) {
            st = applied.state;
          }
        }
        return { state: st };
      };

      const hashesByWorkerCount = new Map<number, string>();

      for (const workerCount of [1, 2, 4]) {
        clearCatalogDistanceCacheForTesting();
        clearStaticCatalogDemandCacheForTesting();
        clearEpochItineraryPoolCacheForTesting();

        const pool = new SharedMemoryComputePool({ workerCount });
        try {
          const { catalog } = pool.prepareCatalogAndStaticDemand(mvp.bundle);
          let { state } = buildSeededMvpWorld();
          for (let w = 0; w < 3; w += 1) {
            const res = advanceWeek({
              state,
              catalog,
              parallelExecutor: pool,
              aiPlanningHook: aiHook,
            });
            state = {
              ...res.state,
              currentVersion: w + 1,
            };
          }
          hashesByWorkerCount.set(workerCount, computeWorldStateHash(state));
        } finally {
          await pool.close();
        }
      }

      const h1 = hashesByWorkerCount.get(1);
      const h2 = hashesByWorkerCount.get(2);
      const h4 = hashesByWorkerCount.get(4);
      expect(h1).toBeDefined();
      expect(h2).toBe(h1);
      expect(h4).toBe(h1);

      // Also verify full FencedWorldAdvanceCoordinator + WorldWorkerClient({ computePoolSize: 4 }) reproduces exact `h1`!
      const persistence = await createPersistence({ driver: 'pglite', pgliteDataDir: 'memory://' });
      const workerClient = new WorldWorkerClient({ computePoolSize: 4, defaultTimeoutMs: 60_000 });
      const coordinator = new FencedWorldAdvanceCoordinator({
        repo: persistence.worlds,
        workerClient,
        catalogBundles: [mvp.bundle],
      });

      try {
        await persistence.migrate();
        await persistence.worlds.upsertCatalog(mvp.bundle, mvp.contentHash);
        const { state: initialSeeded } = buildSeededMvpWorld();
        await persistence.worlds.createWorld({
          id: initialSeeded.worldId,
          ownerId: initialSeeded.ownerId,
          name: initialSeeded.name,
          seed: initialSeeded.seed,
          rulesVersion: initialSeeded.rulesVersion,
          catalogId: initialSeeded.catalogId,
          catalogVersion: initialSeeded.catalogVersion,
          schemaVersion: initialSeeded.schemaVersion,
          initialStateJson: serializeWorldStateToJson(initialSeeded),
          initialStateHash: computeWorldStateHash(initialSeeded),
          initialVersion: 0,
          simMinute: initialSeeded.clock.simMinute,
          eventCursor: formatEventCursor(initialSeeded.clock),
          initialLedgerEntries: [],
        });

        for (let w = 0; w < 3; w += 1) {
          const sub = await coordinator.submitAdvanceJob({
            worldId: initialSeeded.worldId,
            expectedVersion: w,
            requestIdempotencyKey: `idem-parity-w${String(w)}`,
          });
          await coordinator.executeAdvanceJob({
            worldId: initialSeeded.worldId,
            jobId: sub.job.id,
          });
        }

        const finalCp = await persistence.worlds.loadCheckpoint(initialSeeded.worldId);
        expect(finalCp.stateHash).toBe(h1);
      } finally {
        await coordinator.close();
        await persistence.close();
      }
    },
    120_000,
  );

  it(
    'maintains concurrent /api/v1 read p95 <= 250ms with 0 HTTP errors during active Tier-M (1,000-airport / 30-airline / ~5,000-service) step load',
    async () => {
      const tierM = buildTierMLoadTestFixture();
      expect(tierM.bundle.airports.length).toBe(1_000);
      expect(Object.keys(tierM.state.airlines).length).toBe(30);
      expect(Object.keys(tierM.state.services).length).toBeGreaterThanOrEqual(4_000);

      const persistence = await createPersistence({ driver: 'pglite', pgliteDataDir: 'memory://' });
      const workerClient = new WorldWorkerClient({
        computePoolSize: resolveDefaultComputePoolSize(),
      });
      const coordinator = new FencedWorldAdvanceCoordinator({
        repo: persistence.worlds,
        workerClient,
        catalogBundles: [tierM.bundle],
      });

      const app = buildServerApp({
        persistence,
        defaultCatalog: { bundle: tierM.bundle, contentHash: tierM.contentHash },
        coordinator,
      });

      try {
        await persistence.migrate();
        await persistence.worlds.upsertCatalog(tierM.bundle, tierM.contentHash);
        const created = await createPersistedWorld({
          repo: persistence.worlds,
          input: {
            worldId: tierM.state.worldId,
            ownerId: DEFAULT_LOCAL_ACTOR_ID,
            name: tierM.state.name,
            seed: tierM.state.seed,
            catalogId: tierM.bundle.catalogId,
            catalogVersion: tierM.bundle.version,
            maxPartnersPerAirline: 3,
            difficulty: 'easy',
            pruneCompletedBookings: true,
            coalesceEpochManifests: true,
            airlines: Object.values(tierM.state.airlines).map((a) => ({
              id: a.id,
              name: a.name,
              isHuman: a.isHuman,
              homeAirportId: a.homeAirportId,
            })),
          },
          transformInitialState: () => ({
            state: tierM.state,
            ledgerEntries: tierM.initialLedgerEntries,
          }),
        });

        const worldId = created.world.id;

        // Prime verified read cache with 1 warm read before launching the active multi-week Tier-M advance job.
        const warmRes = await app.inject({
          method: 'GET',
          url: `/api/v1/worlds/${worldId}`,
        });
        expect(warmRes.statusCode).toBe(200);

        // Kick off an asynchronous full-week advance job (`targetMinute = 10_080`) on Tier M!
        const advRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/advance`,
          payload: {
            expectedVersion: 0,
            idempotencyKey: 'tier-m-load-advance-1w',
            targetMinute: MINUTES_PER_WEEK,
          },
        });
        expect(advRes.statusCode).toBe(202);
        const advBody = AdvanceWorldResponseSchema.parse(advRes.json());
        const jobId = advBody.jobId;

        const readEndpoints = [
          `/api/v1/worlds/${worldId}`,
          `/api/v1/worlds/${worldId}/airports?page=1&pageSize=25`,
          `/api/v1/worlds/${worldId}/routes?scope=public&page=1&pageSize=25`,
          `/api/v1/worlds/${worldId}/reports`,
          `/api/v1/worlds/${worldId}/jobs/${jobId}`,
        ];

        const latenciesMs: number[] = [];
        let errorCount = 0;
        let jobSucceeded = false;

        while (!jobSucceeded) {
          // Yield to event loop so worker messages and PGlite commit callbacks interleave naturally with HTTP reads.
          await new Promise<void>((resolve) => setTimeout(resolve, 12));

          const burstResults = await Promise.all(
            readEndpoints.map(async (url) => {
              const t0 = performance.now();
              const res = await app.inject({ method: 'GET', url });
              const elapsedMs = performance.now() - t0;
              return { url, statusCode: res.statusCode, elapsedMs, body: res.json<unknown>() };
            }),
          );

          for (const item of burstResults) {
            latenciesMs.push(item.elapsedMs);
            if (item.statusCode !== 200) {
              errorCount += 1;
            }
            if (item.url.endsWith(`/jobs/${jobId}`) && item.statusCode === 200) {
              const parsedJob = GetJobResponseSchema.parse(item.body);
              if (parsedJob.status === 'FAILED') {
                throw new Error(
                  `Tier-M advance job failed under load: ${JSON.stringify(parsedJob.error)}`,
                );
              }
              if (parsedJob.status === 'SUCCEEDED') {
                jobSucceeded = true;
              }
            }
          }
        }

        const sorted = [...latenciesMs].sort((a, b) => a - b);
        const p50Ms = Number(computePercentile(sorted, 50).toFixed(2));
        const p95Ms = Number(computePercentile(sorted, 95).toFixed(2));
        const maxMs = Number((sorted[sorted.length - 1] ?? 0).toFixed(2));

        console.log(
          JSON.stringify({
            event: 'M5B_TIER_M_CONCURRENT_API_LOAD_GATE',
            sampleCount: sorted.length,
            errorCount,
            p50Ms,
            p95Ms,
            maxMs,
            sloP95LimitMs: 250,
          }),
        );

        expect(errorCount).toBe(0);
        expect(sorted.length).toBeGreaterThanOrEqual(15);
        expect(p95Ms).toBeLessThanOrEqual(250);
      } finally {
        await app.close();
        await persistence.close();
      }
    },
    300_000,
  );
});
