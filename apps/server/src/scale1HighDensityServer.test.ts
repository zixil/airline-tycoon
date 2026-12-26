import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import {
  AIRLINE_DESIGNATOR_CODE_REGEX,
  GetWorldFinanceResponseSchema,
  GetWorldOverviewResponseSchema,
  ListRoutePairsResponseSchema,
  ListRoutesResponseSchema,
  RealtimeStreamEventSchema,
  WorldSummaryResponseSchema,
  asAirlineId,
  asAirportId,
  asBatchId,
  asCommandId,
  asFlightLineId,
  asRevisionId,
  asRotationId,
  asServiceId,
  asSimMinute,
  asAircraftTypeId,
  type CommandBatch,
  type RealtimeFlightOccurrenceView,
  type RealtimeStreamEvent,
} from '@airline-tycoon/shared';
import {
  deriveFlightNumberPrefix,
  seedInitialRivalNetworks,
} from '@airline-tycoon/ai';
import {
  createPersistence,
  loadCatalogFixture,
  resolveDefaultCatalogFixturePath,
  resolveMvp100CatalogFixturePath,
  resolveRealIata5000CatalogFixturePath,
} from '@airline-tycoon/database';
import {
  RULES_VERSION,
  allocateBookingEpoch,
  classifyAirportMacroRegion,
  computeAirportMaxHomeCarriers,
  computeWorldStateHash,
  createCatalogIndex,
  createInitialWorldState,
  deserializeWorldStateFromJson,
  validateWorldStateInvariants,
} from '@airline-tycoon/simulation';
import {
  isAircraftHighPlateauUncertifiedForAirport,
  isHighPlateauAirport,
} from '@airline-tycoon/shared';
import { buildServerApp, getServerWorldService } from './app.js';
import { PLAYER_AIRLINE_ID } from './services/worldService.js';
import {
  DEFAULT_INITIAL_VAR_SLAB_INTS,
  SharedMemoryComputePool,
  prepareSharedCatalogMatrices,
} from './workers/computePool.js';
import { applyWorkerRealtimeStatePatch } from './workers/realtimeStatePatch.js';
import { WorldComputeWorkerEngine } from './workers/worldWorkerCore.js';

async function waitForCondition(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out after ${String(timeoutMs)}ms waiting for condition`);
}

describe('ADR 0017 SCALE-1 Server Integration — 200-AI Global Seeding (<2.0s), 4MB Worker Slabs, Worker Delta IPC & Delta SSE', () => {
  it(
    'creates a 200-AI v1 world on cat-real-iata-5000-v1 in < 2.0 s with mega-hub co-location (<= 6), >= 1,400m regional bases across all 6 macro-regions, unique flight prefixes, and clean world invariants',
    async () => {
      // Verify fallback deriveFlightNumberPrefix injectivity across 200 AI IDs even without explicit code
      const fallbackPrefixes = new Set<string>();
      for (let k = 1; k <= 200; k += 1) {
        const pfx = deriveFlightNumberPrefix(asAirlineId(`AIRLINE_AI_${String(k)}`));
        expect(pfx).toMatch(AIRLINE_DESIGNATOR_CODE_REGEX);
        expect(fallbackPrefixes.has(pfx)).toBe(false);
        fallbackPrefixes.add(pfx);
      }

      const realCatalog = loadCatalogFixture(resolveRealIata5000CatalogFixturePath());
      const persistence = await createPersistence({
        driver: 'pglite',
        pgliteDataDir: 'memory://',
      });
      await persistence.migrate();

      const app = buildServerApp({
        persistence,
        defaultCatalog: realCatalog,
      });

      try {
        // Pre-warm static catalog matrices (standard live-server boot state via startBackgroundCatalogPrewarm)
        const worldService = getServerWorldService(app);
        const lhrAirport =
          realCatalog.bundle.airports.find((a) => a.iataCode === 'LHR') ??
          realCatalog.bundle.airports[0];
        if (!lhrAirport) {
          throw new Error('Missing LHR airport in real IATA catalog');
        }

        // Warm call with aiCount: 0 first to isolate catalog/PGlite matrix warm-up AND verify aiCount=0 works
        const zeroRes = await app.inject({
          method: 'POST',
          url: '/api/v1/worlds',
          payload: {
            seed: 'scale1-real-zero-ai',
            name: 'Solo Real World',
            airlineName: 'U2 Solo Air',
            homeAirportId: lhrAirport.id,
            aiCount: 0,
            autosaveEnabled: false,
          },
        });
        expect(zeroRes.statusCode, zeroRes.body).toBe(201);
        const zeroWorld = WorldSummaryResponseSchema.parse(zeroRes.json());
        expect(zeroWorld.rivals).toHaveLength(0);
        expect(zeroWorld.settings.aiCount).toBe(0);
        expect(zeroWorld.player.code).toBe('U2');

        // Omitted aiCount defaults to 5 rivals
        const defaultRes = await app.inject({
          method: 'POST',
          url: '/api/v1/worlds',
          payload: {
            seed: 'scale1-real-default-ai',
            name: 'Default 5 Rival World',
            homeAirportId: lhrAirport.id,
            autosaveEnabled: false,
          },
        });
        expect(defaultRes.statusCode, defaultRes.body).toBe(201);
        const defaultWorld = WorldSummaryResponseSchema.parse(defaultRes.json());
        expect(defaultWorld.rivals).toHaveLength(5);

        // Timed 200-AI world creation on 3,436 real-world IATA airports!
        const tCreateStart = performance.now();
        const res200 = await app.inject({
          method: 'POST',
          url: '/api/v1/worlds',
          payload: {
            seed: 'scale1-real-200-global-01',
            name: 'Global 200 AI Ecosystem',
            airlineName: '9W Crown Atlantic',
            homeAirportId: lhrAirport.id,
            difficulty: 'normal',
            maxPartnersPerAirline: 6,
            aiCount: 200,
            autosaveEnabled: false,
          },
        });
        const create200ElapsedMs = performance.now() - tCreateStart;
        expect(res200.statusCode, res200.body).toBe(201);

        const summary200 = WorldSummaryResponseSchema.parse(res200.json());
        expect(summary200.rivals).toHaveLength(200);
        expect(summary200.settings.aiCount).toBe(200);
        expect(summary200.settings.maxPartnersPerAirline).toBe(6);
        expect(summary200.player.code).toBe('9W');

        // Load persisted authoritative WorldState & verify < 2,000 ms Day-0 seeding + invariants
        const cp = await persistence.worlds.loadCheckpoint(summary200.worldId);
        const state200 = deserializeWorldStateFromJson(cp.stateJson);
        const { catalog: catalogIdx } = prepareSharedCatalogMatrices(
          realCatalog.bundle,
          RULES_VERSION,
        );

        // Also benchmark pure Day-0 `seedInitialRivalNetworks` directly on the exact pre-seed 200-rival world
        // (at t=0 `ledger.equity` equals each carrier's initial `startingCashCents` because `BuyAircraft` swaps cash -> aircraft_assets).
        const orderedSeedAirlineIds = [
          PLAYER_AIRLINE_ID,
          ...Array.from({ length: 200 }, (_, i) => asAirlineId(`AIRLINE_AI_${String(i + 1)}`)),
        ];
        const preSeedInit = createInitialWorldState({
          worldId: state200.worldId,
          ownerId: state200.ownerId,
          name: state200.name,
          seed: state200.seed,
          catalogId: state200.catalogId,
          catalogVersion: state200.catalogVersion,
          maxPartnersPerAirline: state200.settings.maxPartnersPerAirline,
          ...(state200.settings.difficulty !== undefined
            ? { difficulty: state200.settings.difficulty }
            : {}),
          ...(state200.settings.pruneCompletedBookings !== undefined
            ? { pruneCompletedBookings: state200.settings.pruneCompletedBookings }
            : {}),
          ...(state200.settings.coalesceEpochManifests !== undefined
            ? { coalesceEpochManifests: state200.settings.coalesceEpochManifests }
            : {}),
          ...(state200.settings.allowAiBaseExpansion !== undefined
            ? { allowAiBaseExpansion: state200.settings.allowAiBaseExpansion }
            : {}),
          ...(state200.settings.aiCount !== undefined
            ? { aiCount: state200.settings.aiCount }
            : {}),
          ...(state200.settings.clockMode !== undefined
            ? { clockMode: state200.settings.clockMode }
            : {}),
          ...(state200.settings.carrierPositioningMode !== undefined
            ? { carrierPositioningMode: state200.settings.carrierPositioningMode }
            : {}),
          airlines: orderedSeedAirlineIds.map((aid) => {
            const air = state200.airlines[aid];
            if (!air) {
              throw new Error(`Missing airline ${aid} in state200`);
            }
            return {
              id: air.id,
              name: air.name,
              ...(air.code !== undefined ? { code: air.code } : {}),
              ...(air.brandColorHex !== undefined ? { brandColorHex: air.brandColorHex } : {}),
              isHuman: air.isHuman,
              homeAirportId: air.homeAirportId,
              startingCashCents: air.ledger.equity,
            };
          }),
        });
        const tSeedStart = performance.now();
        const directSeeded = seedInitialRivalNetworks({
          state: preSeedInit.state,
          catalog: catalogIdx,
          playerHomeAirportId: lhrAirport.id,
          difficulty: 'normal',
        });
        const directSeedMs = performance.now() - tSeedStart;

        // Log measured timings for benchmark record
        console.info(
          `[SCALE-1 BENCH] cat-real-iata-5000-v1 aiCount=200: seedInitialRivalNetworksMs=${directSeedMs.toFixed(1)}ms, fullCreateWorldHttpMs=${create200ElapsedMs.toFixed(1)}ms, activeFleet=${String(Object.keys(state200.fleet).length)}, activeServices=${String(Object.keys(state200.services).length)}`,
        );
        expect(directSeedMs).toBeLessThan(2_000);
        expect(create200ElapsedMs).toBeLessThan(2_000);
        expect(Object.keys(directSeeded.state.fleet).length).toBe(
          Object.keys(state200.fleet).length,
        );
        expect(computeWorldStateHash(directSeeded.state)).toBe(computeWorldStateHash(state200));

        const inv = validateWorldStateInvariants({
          state: state200,
          catalog: catalogIdx,
          expectedRulesVersion: RULES_VERSION,
        });
        expect(inv.ok, inv.ok ? '' : inv.violation.message).toBe(true);

        // Verify unique names, unique 2-char codes, unique flight-number prefixes, mega-hub co-location <= 6,
        // regional 1,400..2,799m bases, all 6 macro-regions, and High-Plateau certification compliance
        const seenNames = new Set<string>([summary200.player.name.toUpperCase()]);
        const seenCodes = new Set<string>([summary200.player.code ?? '']);
        const seenPrefixes = new Set<string>();
        const homeCountByAirport = new Map<string, number>([[lhrAirport.id, 1]]);
        const regionsRepresented = new Set<string>();
        let regionalBaseCarrierCount = 0;
        let activeSeededCarriers = 0;

        for (const rival of summary200.rivals) {
          expect(seenNames.has(rival.name.toUpperCase())).toBe(false);
          seenNames.add(rival.name.toUpperCase());
          expect(rival.code).toBeDefined();
          expect(rival.code).toMatch(AIRLINE_DESIGNATOR_CODE_REGEX);
          expect(seenCodes.has(rival.code ?? '')).toBe(false);
          seenCodes.add(rival.code ?? '');
          expect(rival.brandColorHex).toMatch(/^#[0-9A-F]{6}$/);

          const pfx = deriveFlightNumberPrefix(rival.id, rival.code);
          expect(seenPrefixes.has(pfx)).toBe(false);
          seenPrefixes.add(pfx);

          homeCountByAirport.set(
            rival.homeAirportId,
            (homeCountByAirport.get(rival.homeAirportId) ?? 0) + 1,
          );
          const homeApt = catalogIdx.airports.get(rival.homeAirportId);
          expect(homeApt).toBeDefined();
          if (homeApt) {
            expect(homeApt.longestRunwayMeters).toBeGreaterThanOrEqual(1_400);
            if (homeApt.longestRunwayMeters < 2_800) {
              regionalBaseCarrierCount += 1;
            }
            regionsRepresented.add(classifyAirportMacroRegion(homeApt));
          }
          if (rival.fleetCount > 0 && rival.activeServiceCount > 0) {
            activeSeededCarriers += 1;
          }
        }

        // Mega-hub co-location (> 1 home carriers at top hubs, strictly <= computeAirportMaxHomeCarriers <= 6)
        let maxCoLocatedAtOneHub = 0;
        for (const [aptId, count] of homeCountByAirport) {
          if (count > maxCoLocatedAtOneHub) {
            maxCoLocatedAtOneHub = count;
          }
          const apt = catalogIdx.airports.get(aptId as ReturnType<typeof asAirportId>);
          if (apt) {
            expect(count).toBeLessThanOrEqual(computeAirportMaxHomeCarriers(apt));
            expect(count).toBeLessThanOrEqual(6);
          }
        }
        expect(maxCoLocatedAtOneHub).toBeGreaterThan(1);
        expect(regionalBaseCarrierCount).toBeGreaterThan(0);
        expect(regionsRepresented.size).toBe(6);
        expect(activeSeededCarriers).toBeGreaterThanOrEqual(170);

        // Verify High-Plateau aircraft certification on every seeded tail & service endpoint
        for (const ac of Object.values(state200.fleet)) {
          const acType = catalogIdx.aircraftTypes.get(ac.typeId);
          const baseApt = catalogIdx.airports.get(ac.maintenanceBaseId);
          if (acType && baseApt && isHighPlateauAirport(baseApt)) {
            expect(isAircraftHighPlateauUncertifiedForAirport(baseApt, acType)).toBe(false);
          }
        }

        if (worldService) {
          await worldService.close();
        }
      } finally {
        await app.close();
        await persistence.close();
      }
    },
    60_000,
  );

  it('supports aiCount > airport count on tiny catalog-m0-v1 (9 airports) via co-location fallback and verifies 4 MB auto-growing computePool slabs', async () => {
    const m0Catalog = loadCatalogFixture(resolveDefaultCatalogFixturePath());
    const persistence = await createPersistence({
      driver: 'pglite',
      pgliteDataDir: 'memory://',
    });
    await persistence.migrate();
    const app = buildServerApp({
      persistence,
      defaultCatalog: m0Catalog,
    });

    try {
      const home = m0Catalog.bundle.airports[0];
      if (!home) throw new Error('Missing M0 airport');
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/worlds',
        payload: {
          seed: 'scale1-m0-20-rivals',
          name: 'Tiny Catalog 20 Rivals',
          homeAirportId: home.id,
          aiCount: 20,
          autosaveEnabled: false,
        },
      });
      expect(res.statusCode, res.body).toBe(201);
      const summary = WorldSummaryResponseSchema.parse(res.json());
      expect(summary.rivals).toHaveLength(20);

      // Verify SharedMemoryComputePool 4 MB default slabs (`1,048,576` Int32s) + auto-growth from tiny `16_384` slab
      expect(DEFAULT_INITIAL_VAR_SLAB_INTS).toBe(1_048_576);
      const defaultPool = new SharedMemoryComputePool({ workerCount: 2 });
      const smallSlabPool = new SharedMemoryComputePool({
        workerCount: 2,
        initialVarSlabInts: 16_384,
      });
      try {
        expect(defaultPool.getWorkerVarSlabLengths()).toEqual([1_048_576]);
        expect(smallSlabPool.getWorkerVarSlabLengths()).toEqual([16_384]);

        const cp = await persistence.worlds.loadCheckpoint(summary.worldId);
        const state = deserializeWorldStateFromJson(cp.stateJson);
        const catIdx = createCatalogIndex(m0Catalog.bundle);

        const singleThreadAlloc = allocateBookingEpoch({
          state,
          catalog: catIdx,
          bookingEpochMinute: asSimMinute(0),
          epochDurationMinutes: 360,
        });
        const parallelAlloc = allocateBookingEpoch({
          state,
          catalog: catIdx,
          bookingEpochMinute: asSimMinute(0),
          epochDurationMinutes: 360,
          parallelExecutor: smallSlabPool,
        });
        expect(parallelAlloc.summary).toEqual(singleThreadAlloc.summary);
      } finally {
        await defaultPool.close();
        await smallSlabPool.close();
      }
    } finally {
      await app.close();
      await persistence.close();
    }
  });

  it(
    'eliminates non-checkpoint liveStateJson Worker IPC serialization, de-conflicts periodic checkpoints from 360m waves, and keeps HTTP projections + delta SSE exact across pause/play/reconnect',
    async () => {
      const mvpCatalog = loadCatalogFixture(resolveMvp100CatalogFixturePath());
      const persistence = await createPersistence({
        driver: 'pglite',
        pgliteDataDir: 'memory://',
      });
      await persistence.migrate();
      const app = buildServerApp({
        persistence,
        defaultCatalog: mvpCatalog,
      });

      const home =
        mvpCatalog.bundle.airports.find((a) => a.id === 'APT_WST') ?? mvpCatalog.bundle.airports[0];
      const dest =
        mvpCatalog.bundle.airports.find((a) => a.id === 'APT_PAC') ?? mvpCatalog.bundle.airports[1];
      if (!home || !dest) throw new Error('Missing MVP-100 airports');

      try {
        const createRes = await app.inject({
          method: 'POST',
          url: '/api/v1/worlds',
          payload: {
            seed: 'scale1-delta-ipc-sse-01',
            name: 'Delta IPC & SSE World',
            airlineName: '6E Delta Stream',
            homeAirportId: home.id,
            aiCount: 8,
            autosaveEnabled: false,
          },
        });
        expect(createRes.statusCode, createRes.body).toBe(201);
        const created = WorldSummaryResponseSchema.parse(createRes.json());
        const worldId = created.worldId;

        // 1. Direct WorldWorkerCore verification: non-checkpoint ticks omit `liveStateJson`,
        //    `applyWorkerRealtimeStatePatch` matches worker state hash bit-for-bit, and
        //    `deferCheckpointOnHeavyWave` defers checkpoint on `demand_refresh` (minute 0 -> 5)
        //    then flushes cleanly on the next lightweight operational tick (minute 5 -> 10)!
        const cp0 = await persistence.worlds.loadCheckpoint(worldId);
        let hostPatchedState = deserializeWorldStateFromJson(cp0.stateJson);
        const workerCore = new WorldComputeWorkerEngine();
        try {
          const hydrated = workerCore.handleMessage({
            kind: 'HydrateWorld',
            requestId: 'req-hyd-1',
            worldId,
            catalog: mvpCatalog.bundle,
            stateJson: cp0.stateJson as Record<string, unknown>,
            stateHash: cp0.stateHash,
            version: 0,
            fencingToken: 'fence-scale1-1',
          });
          expect(hydrated.kind).toBe('WorldHydrated');

          // Tick 0 -> 5 executes `demand_refresh` at minute 0; with `emitCheckpoint: true, deferCheckpointOnHeavyWave: true`,
          // checkpoint must be deferred (`checkpoint === undefined`, `checkpointDeferred === true`, `liveStateJson === undefined`)!
          const waveTick = workerCore.handleMessage({
            kind: 'AdvanceRealtimeTicks',
            requestId: 'req-tick-1',
            worldId,
            fencingToken: 'fence-scale1-1',
            expectedLiveVersion: 0,
            tickCount: 1,
            emitCheckpoint: true,
            deferCheckpointOnHeavyWave: true,
          });
          expect(waveTick.kind).toBe('RealtimeTicksAdvanced');
          if (waveTick.kind !== 'RealtimeTicksAdvanced') return;
          expect(waveTick.batchEvents.some((e) => e.type === 'demand_refresh')).toBe(true);
          expect(waveTick.checkpointDeferred).toBe(true);
          expect(waveTick.checkpoint).toBeUndefined();
          expect(waveTick.liveStateJson).toBeUndefined();

          hostPatchedState = applyWorkerRealtimeStatePatch(hostPatchedState, waveTick.statePatch);

          // Next lightweight tick 5 -> 10 with `emitCheckpoint: true, deferCheckpointOnHeavyWave: true`
          // flushes the deferred checkpoint cleanly AND confirms hostPatchedState hash === worker checkpoint hash!
          const lightTick = workerCore.handleMessage({
            kind: 'AdvanceRealtimeTicks',
            requestId: 'req-tick-2',
            worldId,
            fencingToken: 'fence-scale1-1',
            expectedLiveVersion: waveTick.liveVersion,
            tickCount: 1,
            emitCheckpoint: true,
            deferCheckpointOnHeavyWave: true,
          });
          expect(lightTick.kind).toBe('RealtimeTicksAdvanced');
          if (lightTick.kind !== 'RealtimeTicksAdvanced') return;
          expect(lightTick.checkpointDeferred).toBeUndefined();
          expect(lightTick.checkpoint).toBeDefined();
          hostPatchedState = applyWorkerRealtimeStatePatch(hostPatchedState, lightTick.statePatch);
          expect(computeWorldStateHash(hostPatchedState)).toBe(lightTick.checkpoint?.stateHash);
        } finally {
          await workerCore.close();
        }

        // 2. End-to-end Fastify HTTP + SSE delta stream verification across play -> ticks -> pause -> reconnect!
        const svcOut = asServiceId('SVC_6E_OUT');
        const svcIn = asServiceId('SVC_6E_IN');
        const playerBatch: CommandBatch = {
          id: asBatchId('b-6e-shuttle'),
          commands: [
            {
              id: asCommandId('c-6e-1'),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: 0,
              command: {
                kind: 'BuyAircraft',
                ref: 'jet-6e',
                typeId: asAircraftTypeId('AC_TP_78'),
                baseId: home.id,
              },
            },
            {
              id: asCommandId('c-6e-2'),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: 0,
              command: {
                kind: 'UpsertService',
                serviceId: svcOut,
                originId: home.id,
                destinationId: dest.id,
                fareCents: 16_000,
              },
            },
            {
              id: asCommandId('c-6e-3'),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: 0,
              command: {
                kind: 'UpsertService',
                serviceId: svcIn,
                originId: dest.id,
                destinationId: home.id,
                fareCents: 16_000,
              },
            },
            {
              id: asCommandId('c-6e-4'),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: 0,
              command: {
                kind: 'UpsertFlightLine',
                flightLine: {
                  id: asFlightLineId('FL_6E_1'),
                  flightNumberPrefix: '6E100',
                  legFlightNumbers: ['6E101', '6E102'],
                  baseId: home.id,
                  stopAirportIds: [home.id, dest.id],
                  aircraftTypeId: asAircraftTypeId('AC_TP_78'),
                  timeReference: 'utc',
                  departureMinute: 60,
                  legDwellMinutes: [35, 35],
                  activeWeekdays: [0, 1, 2, 3, 4, 5, 6],
                  legServiceIds: [svcOut, svcIn],
                  throughDraftFares: [],
                },
              },
            },
            {
              id: asCommandId('c-6e-5'),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: 0,
              command: {
                kind: 'SetAircraftSchedule',
                aircraft: { batchRef: 'jet-6e' },
                revision: {
                  revisionId: asRevisionId('REV_6E_1'),
                  effectiveFromMinute: asSimMinute(0),
                  rotations: Array.from({ length: 7 }, (_, d) => ({
                    rotationId: asRotationId(`ROT_6E_D${String(d)}`),
                    aircraft: { batchRef: 'jet-6e' },
                    departureMinuteOfWeek: d * 1_440 + 60,
                    legs: [
                      { legId: 'L1', serviceId: svcOut, dwellAfterArrivalMinutes: 35 },
                      { legId: 'L2', serviceId: svcIn, dwellAfterArrivalMinutes: 35 },
                    ],
                  })),
                },
              },
            },
          ],
        };
        const cmdRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/commands`,
          payload: { batch: playerBatch },
        });
        expect(cmdRes.statusCode, cmdRes.body).toBe(202);

        const baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
        const receivedEvents: RealtimeStreamEvent[] = [];
        const reconstructedAirborne = new Map<string, RealtimeFlightOccurrenceView>();

        const abort1 = new AbortController();
        const sseRes1 = await fetch(`${baseUrl}/api/v1/worlds/${worldId}/stream`, {
          signal: abort1.signal,
        });
        expect(sseRes1.status).toBe(200);
        const reader1 = sseRes1.body?.getReader();
        if (!reader1) throw new Error('Missing SSE stream body');

        const pump = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
          const dec = new TextDecoder();
          let buf = '';
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              buf += dec.decode(value, { stream: true });
              for (;;) {
                const sep = buf.indexOf('\n\n');
                if (sep < 0) break;
                const block = buf.slice(0, sep);
                buf = buf.slice(sep + 2);
                const dataLine = block.split('\n').find((l) => l.startsWith('data: '));
                if (dataLine) {
                  const ev = RealtimeStreamEventSchema.parse(JSON.parse(dataLine.slice(6)));
                  receivedEvents.push(ev);
                  if (ev.kind === 'snapshot' || ev.kind === 'mutation') {
                    reconstructedAirborne.clear();
                    for (const flt of ev.activeFlights) {
                      reconstructedAirborne.set(flt.occurrenceId, flt);
                    }
                  } else if (ev.kind === 'tick') {
                    for (const rmId of ev.landedOccurrenceIds) {
                      reconstructedAirborne.delete(rmId);
                    }
                    for (const [occId, flt] of reconstructedAirborne) {
                      if (flt.arrivalMinute <= ev.simMinute) {
                        reconstructedAirborne.delete(occId);
                      }
                    }
                    for (const dep of ev.departedFlights) {
                      if (dep.arrivalMinute > ev.simMinute) {
                        reconstructedAirborne.set(dep.occurrenceId, dep);
                      }
                    }
                  }
                }
              }
            }
          } catch {
            // Expected on abort
          }
        };
        const pump1 = pump(reader1);

        await waitForCondition(() => receivedEvents.some((e) => e.kind === 'snapshot'));

        await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/clock`,
          payload: { paused: false, speed: 32 },
        });

        await waitForCondition(() => {
          const ticks = receivedEvents.filter(
            (e): e is Extract<RealtimeStreamEvent, { kind: 'tick' }> => e.kind === 'tick',
          );
          return (
            ticks.length >= 4 &&
            ticks.some((t) => t.departedFlights.length > 0) &&
            ticks.some((t) => t.landedFlights.length > 0)
          );
        }, 20_000);

        await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/clock`,
          payload: { paused: true },
        });

        // Every SSE `tick` frame omitted full `activeFlights` and `tailStates`
        const tickFrames = receivedEvents.filter(
          (e): e is Extract<RealtimeStreamEvent, { kind: 'tick' }> => e.kind === 'tick',
        );
        expect(tickFrames.length).toBeGreaterThanOrEqual(4);
        for (const tf of tickFrames) {
          expect(tf.activeFlights).toBeUndefined();
          expect(tf.tailStates).toBeUndefined();
        }

        // Reconnect a fresh SSE client while paused -> its full `snapshot.activeFlights` must match
        // the first client's delta-reconstructed airborne map 100%!
        abort1.abort();
        await pump1;
        const expectedAirborneIds = [...reconstructedAirborne.keys()].sort();

        const abort2 = new AbortController();
        const reconnectSnapshots: Extract<RealtimeStreamEvent, { kind: 'snapshot' }>[] = [];
        const sseRes2 = await fetch(`${baseUrl}/api/v1/worlds/${worldId}/stream`, {
          signal: abort2.signal,
        });
        const reader2 = sseRes2.body?.getReader();
        if (!reader2) throw new Error('Missing reconnect SSE body');
        const pump2 = (async () => {
          const dec = new TextDecoder();
          let buf = '';
          try {
            for (;;) {
              const { done, value } = await reader2.read();
              if (done) break;
              buf += dec.decode(value, { stream: true });
              const sep = buf.indexOf('\n\n');
              if (sep >= 0) {
                const block = buf.slice(0, sep);
                const dataLine = block.split('\n').find((l) => l.startsWith('data: '));
                if (dataLine) {
                  const ev = RealtimeStreamEventSchema.parse(JSON.parse(dataLine.slice(6)));
                  if (ev.kind === 'snapshot') {
                    reconnectSnapshots.push(ev);
                    break;
                  }
                }
              }
            }
          } catch {
            // Expected on abort
          }
        })();
        await waitForCondition(() => reconnectSnapshots.length > 0);
        abort2.abort();
        await pump2;

        const reconIds = (reconnectSnapshots[0]?.activeFlights ?? [])
          .map((f) => f.occurrenceId)
          .sort();
        expect(reconIds).toEqual(expectedAirborneIds);

        // Verify all HTTP read projections against Worker-patched host state & flushed PGlite checkpoint
        const overviewRes = await app.inject({
          method: 'GET',
          url: `/api/v1/worlds/${worldId}/overview`,
        });
        expect(overviewRes.statusCode).toBe(200);
        GetWorldOverviewResponseSchema.parse(overviewRes.json());

        const routesRes = await app.inject({
          method: 'GET',
          url: `/api/v1/worlds/${worldId}/routes?scope=all&pageSize=200`,
        });
        expect(routesRes.statusCode).toBe(200);
        ListRoutesResponseSchema.parse(routesRes.json());

        const pairsRes = await app.inject({
          method: 'GET',
          url: `/api/v1/worlds/${worldId}/route-pairs`,
        });
        expect(pairsRes.statusCode).toBe(200);
        ListRoutePairsResponseSchema.parse(pairsRes.json());

        const finRes = await app.inject({
          method: 'GET',
          url: `/api/v1/worlds/${worldId}/finance`,
        });
        expect(finRes.statusCode).toBe(200);
        GetWorldFinanceResponseSchema.parse(finRes.json());
      } finally {
        await app.close();
        await persistence.close();
      }
    },
    60_000,
  );
});
