import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MINUTES_PER_WEEK,
  asAircraftTypeId,
  asAirlineId,
  asAirportId,
  asBatchId,
  asCommandId,
  asJobId,
  asRevisionId,
  asRotationId,
  asServiceId,
  asSimMinute,
  asWorldId,
  compareCodepoint,
  createSeededRng,
  type CatalogBundle,
  type CommandBatch,
  type WorldId,
} from '@airline-tycoon/shared';
import {
  createWorldAiPlanningHook,
  resolveWorldAiPersonality,
  seedInitialRivalNetworks,
} from '@airline-tycoon/ai';
import { createPersistence, loadCatalogFixture } from '@airline-tycoon/database';
import {
  DEFAULT_STARTING_CASH_CENTS,
  EVENT_PRIORITY,
  advanceTo,
  advanceWeek,
  applyCommandBatch,
  computeWorldStateHash,
  createCatalogIndex,
  createInitialWorldState,
  getStaticCatalogOdDemandTable,
  serializeWorldStateToJson,
  validateWorldStateInvariants,
  type WorldState,
} from '@airline-tycoon/simulation';
import { buildServerApp } from './app.js';
import {
  createPersistedWorld,
  exportWorld,
  importWorld,
  recoverAuthoritativeWorldState,
} from './persistence/index.js';
import { PLAYER_AIRLINE_ID, RIVAL_AI_SEEDS } from './services/worldService.js';
import { FencedWorldAdvanceCoordinator } from './workers/index.js';

const MVP_CATALOG_FIXTURE_PATH = path.resolve(
  import.meta.dirname,
  '..',
  '..',
  '..',
  'data',
  'fixtures',
  'catalog-mvp-100-v1.json',
);

function computeMedian(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid] ?? 0;
  }
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

function computePercentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

function computeMedianBigInt(values: readonly bigint[]): bigint {
  if (values.length === 0) return 0n;
  const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid] ?? 0n;
  }
  return ((sorted[mid - 1] ?? 0n) + (sorted[mid] ?? 0n)) / 2n;
}

function buildHeadlessCampaignInitialState(params: {
  readonly worldId: WorldId;
  readonly seed: string;
  readonly catalogBundle: CatalogBundle;
}): {
  readonly state: WorldState;
  readonly catalogIndex: ReturnType<typeof createCatalogIndex>;
} {
  const catalogIndex = createCatalogIndex(params.catalogBundle);
  const homeAirportId = asAirportId('APT_WST');

  const hubCandidates = catalogIndex.sortedAirports.filter(
    (a) =>
      a.id !== homeAirportId &&
      a.runwayCount > 0 &&
      a.movementsPerHour > 0 &&
      a.longestRunwayMeters >= 2_800 &&
      a.populationCatchment > 0,
  );
  const rng = createSeededRng(`${params.seed}:rival-homes`);
  const shuffledHomes = rng.shuffle(hubCandidates);

  const init = createInitialWorldState({
    worldId: params.worldId,
    ownerId: 'headless-gate',
    name: 'M3 52-Week Balance Gate',
    seed: params.seed,
    catalogId: params.catalogBundle.catalogId,
    catalogVersion: params.catalogBundle.version,
    difficulty: 'normal',
    airlines: [
      {
        id: PLAYER_AIRLINE_ID,
        name: 'Baseline Player Air',
        isHuman: true,
        homeAirportId,
        startingCashCents: DEFAULT_STARTING_CASH_CENTS,
      },
      ...RIVAL_AI_SEEDS.map((rival, idx) => ({
        id: rival.id,
        name: rival.name,
        isHuman: false,
        homeAirportId:
          shuffledHomes[idx]?.id ?? hubCandidates[0]?.id ?? homeAirportId,
        startingCashCents: DEFAULT_STARTING_CASH_CENTS,
      })),
    ],
  });

  // Seed diverse initial rival starter networks paid strictly from own $100m equity/cash
  const seeded = seedInitialRivalNetworks({
    state: init.state,
    catalog: catalogIndex,
    playerHomeAirportId: homeAirportId,
    difficulty: 'normal',
  });

  // Give baseline player a simple profitable WST <-> PAC daily shuttle so the player never
  // triggers human-bankruptcy auto-pause during the 52-week rival balance campaign.
  const playerStarterBatch: CommandBatch = {
    id: asBatchId('player-baseline-w0'),
    commands: [
      {
        id: asCommandId('p-buy-1'),
        worldId: params.worldId,
        airlineId: PLAYER_AIRLINE_ID,
        expectedVersion: 0,
        command: {
          kind: 'BuyAircraft',
          ref: 'p1',
          typeId: asAircraftTypeId('AC_NB_180'),
          baseId: homeAirportId,
        },
      },
      {
        id: asCommandId('p-svc-out'),
        worldId: params.worldId,
        airlineId: PLAYER_AIRLINE_ID,
        expectedVersion: 0,
        command: {
          kind: 'UpsertService',
          serviceId: asServiceId('SVC_P_WST_PAC'),
          originId: homeAirportId,
          destinationId: asAirportId('APT_PAC'),
          fareCents: 16_000,
        },
      },
      {
        id: asCommandId('p-svc-back'),
        worldId: params.worldId,
        airlineId: PLAYER_AIRLINE_ID,
        expectedVersion: 0,
        command: {
          kind: 'UpsertService',
          serviceId: asServiceId('SVC_P_PAC_WST'),
          originId: asAirportId('APT_PAC'),
          destinationId: homeAirportId,
          fareCents: 16_000,
        },
      },
      {
        id: asCommandId('p-sched'),
        worldId: params.worldId,
        airlineId: PLAYER_AIRLINE_ID,
        expectedVersion: 0,
        command: {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'p1' },
          revision: {
            revisionId: asRevisionId('REV_P_W0'),
            effectiveFromMinute: 0,
            rotations: Array.from({ length: 7 }, (_, day) => ({
              rotationId: asRotationId(`ROT_P_D${String(day)}`),
              aircraft: { batchRef: 'p1' },
              departureMinuteOfWeek: day * 1_440 + 480,
              legs: [
                {
                  legId: 'L1',
                  serviceId: asServiceId('SVC_P_WST_PAC'),
                  dwellAfterArrivalMinutes: 45,
                },
                {
                  legId: 'L2',
                  serviceId: asServiceId('SVC_P_PAC_WST'),
                  dwellAfterArrivalMinutes: 45,
                },
              ],
            })),
          },
        },
      },
    ],
  };

  const applied = applyCommandBatch({
    state: seeded.state,
    batch: playerStarterBatch,
    catalog: catalogIndex,
    nextBoundaryMinute: asSimMinute(0),
    materializeOccurrences: true,
  });
  if (!applied.ok) {
    throw new Error(`Baseline player starter batch failed: ${applied.error.message}`);
  }

  return {
    state: applied.state,
    catalogIndex,
  };
}

describe('M3-B Integration: Seeded Rivals, Hidden Queue Redaction, Priority-40 Slot Conflicts & 52-Week Balance Gate', () => {
  it('seeds diverse paid rival starter networks, redacts queued phase-30->40 AI plans & decision logs from all API reads/forecasts, and resolves priority-40 slot conflicts atomically', async () => {
    const { bundle: catalogBundle, contentHash: catalogHash } = loadCatalogFixture(
      MVP_CATALOG_FIXTURE_PATH,
    );
    const catalogIndex = createCatalogIndex(catalogBundle);

    const persistence = await createPersistence({
      driver: 'pglite',
      pgliteDataDir: 'memory://',
    });
    await persistence.migrate();
    const app = buildServerApp({
      persistence,
      defaultCatalog: {
        bundle: catalogBundle,
        contentHash: catalogHash,
      },
    });

    try {
      // 1. Create world via POST /api/v1/worlds -> 5 diverse AI rivals seeded from own $100m cash
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/worlds',
        payload: {
          name: 'M3-B Redaction & Seed World',
          airlineName: 'Redaction Test Airways',
          seed: 'm3b-redaction-seed-1',
          homeAirportId: 'APT_WST',
          difficulty: 'normal',
          clockMode: 'weekly',
        },
      });
      expect(createRes.statusCode).toBe(201);
      const summary = createRes.json<{
        readonly worldId: string;
        readonly stateVersion: number;
        readonly player: { readonly fleetCount: number; readonly cashCents: string };
        readonly rivals: readonly {
          readonly id: string;
          readonly fleetCount: number;
          readonly activeServiceCount: number;
        }[];
      }>();
      const worldId = asWorldId(summary.worldId);
      expect(summary.player.fleetCount).toBe(0);
      expect(summary.player.cashCents).toBe(DEFAULT_STARTING_CASH_CENTS.toString(10));
      expect(summary.rivals).toHaveLength(5);

      const rec0 = await recoverAuthoritativeWorldState({
        repo: persistence.worlds,
        worldId,
        catalog: catalogIndex,
      });
      expect(validateWorldStateInvariants({ state: rec0.state, catalog: catalogIndex }).ok).toBe(
        true,
      );

      // Verify 5 distinct deterministic personalities & strict paid starter aircraft (no free aircraft!)
      const personalitySet = new Set<string>();
      for (const rival of summary.rivals) {
        expect(rival.fleetCount).toBeGreaterThanOrEqual(1);
        expect(rival.activeServiceCount).toBeGreaterThanOrEqual(2);
        const rState = rec0.state.airlines[rival.id];
        expect(rState).toBeDefined();
        expect(rState && rState.ledger.cash < DEFAULT_STARTING_CASH_CENTS).toBe(true);
        expect(rState && rState.ledger.aircraft_assets > 0n).toBe(true);
        personalitySet.add(resolveWorldAiPersonality(rec0.state, asAirlineId(rival.id)).id);
      }
      expect(personalitySet.size).toBe(5);

      // Verify starter rival routes do NOT saturate the player's home airport (APT_WST)
      const rivalServicesTouchingPlayerHub = Object.values(rec0.state.services).filter(
        (s) =>
          s.airlineId !== PLAYER_AIRLINE_ID &&
          (s.originId === 'APT_WST' || s.destinationId === 'APT_WST'),
      );
      expect(rivalServicesTouchingPlayerHub).toHaveLength(0);

      // 2. Advance Week 0 -> stops at (10080, 30) right after priority-30 AI planning enqueues
      //    real unexecuted AI CommandBatches at (10080, 40)!
      const advRes = await app.inject({
        method: 'POST',
        url: `/api/v1/worlds/${worldId}/advance`,
        payload: { expectedVersion: 0, idempotencyKey: 'm3b-adv-w0' },
      });
      expect(advRes.statusCode).toBe(202);
      const advAccepted = advRes.json<{ readonly jobId: string }>();
      let advStatus = 'PENDING';
      for (let i = 0; i < 600; i += 1) {
        const jobRes = await app.inject({
          method: 'GET',
          url: `/api/v1/worlds/${worldId}/jobs/${advAccepted.jobId}`,
        });
        expect(jobRes.statusCode).toBe(200);
        const jobBody = jobRes.json<{ readonly status: string }>();
        advStatus = jobBody.status;
        if (advStatus === 'SUCCEEDED' || advStatus === 'FAILED') {
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(advStatus).toBe('SUCCEEDED');

      const recAfterW0 = await recoverAuthoritativeWorldState({
        repo: persistence.worlds,
        worldId,
        catalog: catalogIndex,
      });
      const queuedAiEvents = recAfterW0.state.eventQueue.filter(
        (ev) => ev.kind === 'command_batch' && ev.id.startsWith('ai-cmd-batch:'),
      );
      expect(queuedAiEvents.length).toBeGreaterThan(0);

      // Collect batch/service IDs from the queued unexecuted AI batches to verify zero leakage!
      const hiddenBatchIds = new Set<string>();
      const hiddenServiceIds = new Set<string>();
      for (const ev of queuedAiEvents) {
        const b = ev.payload.batch as CommandBatch;
        hiddenBatchIds.add(b.id);
        for (const env of b.commands) {
          if (env.command.kind === 'UpsertService') {
            if (!recAfterW0.state.services[env.command.serviceId]) {
              hiddenServiceIds.add(env.command.serviceId);
            }
          }
        }
      }

      // Audit GET /worlds/:id, GET /routes, GET /reports, and POST /forecast while AI batches sit at (10080, 40)
      const [worldRes, routesRes, reportsRes, forecastRes] = await Promise.all([
        app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}` }),
        app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}/routes?scope=public&pageSize=100` }),
        app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}/reports` }),
        app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/forecast`,
          payload: {
            batch: {
              id: asBatchId('player-forecast-between-30-40'),
              commands: [
                {
                  id: asCommandId('pf-buy'),
                  worldId,
                  airlineId: PLAYER_AIRLINE_ID,
                  expectedVersion: recAfterW0.world.currentVersion,
                  command: {
                    kind: 'BuyAircraft',
                    ref: 'p-f1',
                    typeId: asAircraftTypeId('AC_NB_180'),
                    baseId: asAirportId('APT_WST'),
                  },
                },
              ],
            },
          },
        }),
      ]);

      expect(worldRes.statusCode).toBe(200);
      expect(routesRes.statusCode).toBe(200);
      expect(reportsRes.statusCode).toBe(200);
      expect(forecastRes.statusCode).toBe(200);

      const combinedResponses = [
        worldRes.body,
        routesRes.body,
        reportsRes.body,
        forecastRes.body,
      ].join('\n');

      // Zero operationalMeta / lastAiDecisionLogs leakage
      expect(combinedResponses).not.toContain('lastAiDecisionLogs');
      expect(combinedResponses).not.toContain('operationalMeta');

      // Zero queued unexecuted AI batch IDs or newly queued service IDs leaked to player
      // (match exact JSON string tokens so `svc:...` does not substring-match an existing `tsvc:...` ID)
      for (const bid of hiddenBatchIds) {
        expect(combinedResponses).not.toContain(`"${bid}"`);
      }
      for (const sid of hiddenServiceIds) {
        expect(combinedResponses).not.toContain(`"${sid}"`);
      }

      // 3. Priority-40 rolling 60m/15m slot-conflict revalidation:
      //    Two carriers compete for the LAST slot at a 1-movement/15m constrained airport at the same boundary.
      const tinyCatalog: CatalogBundle = {
        ...catalogBundle,
        catalogId: catalogBundle.catalogId,
        airports: catalogBundle.airports
          .filter((a) => a.id === 'APT_WST' || a.id === 'APT_PAC' || a.id === 'APT_TXH')
          .map((a) =>
            a.id === 'APT_PAC'
              ? {
                  ...a,
                  movementsPerHour: 1,
                  movementsPer15Minutes: 1,
                }
              : a,
          ),
      };
      const slotPersistence = await createPersistence({
        driver: 'pglite',
        pgliteDataDir: 'memory://',
      });
      const coordinator = new FencedWorldAdvanceCoordinator({
        repo: slotPersistence.worlds,
        catalogBundles: [tinyCatalog],
      });
      try {
        await slotPersistence.migrate();
        await slotPersistence.worlds.upsertCatalog(tinyCatalog, catalogHash);

        const slotWorldId = asWorldId('w-m3b-slot-race');
        const rivalA = asAirlineId('AIRLINE_SLOT_RIVAL');
        await createPersistedWorld({
          repo: slotPersistence.worlds,
          input: {
            worldId: slotWorldId,
            ownerId: 'local-player',
            name: 'Priority-40 Slot Race',
            seed: 'm3b-slot-race-seed',
            catalogId: tinyCatalog.catalogId,
            catalogVersion: tinyCatalog.version,
            airlines: [
              {
                id: PLAYER_AIRLINE_ID,
                name: 'Player One',
                isHuman: true,
                homeAirportId: asAirportId('APT_WST'),
              },
              {
                id: rivalA,
                name: 'Rival Slot Racer',
                isHuman: false,
                homeAirportId: asAirportId('APT_TXH'),
              },
            ],
          },
        });

        // Both carriers arrive at APT_PAC in the exact same 15-minute window (only 1 movement allowed!)
        const playerSlotBatch: CommandBatch = {
          id: asBatchId('batch-slot-winner'),
          commands: [
            {
              id: asCommandId('sw-buy'),
              worldId: slotWorldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: 0,
              command: {
                kind: 'BuyAircraft',
                ref: 'sw1',
                typeId: asAircraftTypeId('AC_NB_180'),
                baseId: asAirportId('APT_WST'),
              },
            },
            {
              id: asCommandId('sw-out'),
              worldId: slotWorldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: 0,
              command: {
                kind: 'UpsertService',
                serviceId: asServiceId('SVC_SW_OUT'),
                originId: asAirportId('APT_WST'),
                destinationId: asAirportId('APT_PAC'),
                fareCents: 15_000,
              },
            },
            {
              id: asCommandId('sw-back'),
              worldId: slotWorldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: 0,
              command: {
                kind: 'UpsertService',
                serviceId: asServiceId('SVC_SW_BACK'),
                originId: asAirportId('APT_PAC'),
                destinationId: asAirportId('APT_WST'),
                fareCents: 15_000,
              },
            },
            {
              id: asCommandId('sw-sched'),
              worldId: slotWorldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: 0,
              command: {
                kind: 'SetAircraftSchedule',
                aircraft: { batchRef: 'sw1' },
                revision: {
                  revisionId: asRevisionId('REV_SW_0'),
                  effectiveFromMinute: 0,
                  rotations: [
                    {
                      rotationId: asRotationId('ROT_SW_0'),
                      aircraft: { batchRef: 'sw1' },
                      departureMinuteOfWeek: 480,
                      legs: [
                        {
                          legId: 'L1',
                          serviceId: asServiceId('SVC_SW_OUT'),
                          dwellAfterArrivalMinutes: 90,
                        },
                        {
                          legId: 'L2',
                          serviceId: asServiceId('SVC_SW_BACK'),
                          dwellAfterArrivalMinutes: 45,
                        },
                      ],
                    },
                  ],
                },
              },
            },
          ],
        };

        // Compute exact arrival minute of SW L1 at APT_PAC so Rival's arrival hits the exact same 15m slot!
        const tinyIndex = createCatalogIndex(tinyCatalog);
        const wstPacDist = tinyIndex.getPairDistanceMeters(asAirportId('APT_WST'), asAirportId('APT_PAC'));
        const txhPacDist = tinyIndex.getPairDistanceMeters(asAirportId('APT_TXH'), asAirportId('APT_PAC'));
        const nb180 = tinyIndex.aircraftTypes.get(asAircraftTypeId('AC_NB_180'));
        if (!nb180) throw new Error('Expected AC_NB_180');
        const wstPacBlock = Math.round((wstPacDist / 1000 / nb180.cruiseKmh) * 60) + 30;
        const txhPacBlock = Math.round((txhPacDist / 1000 / nb180.cruiseKmh) * 60) + 30;
        const rivalDep = Math.max(60, 480 + wstPacBlock - txhPacBlock);

        const rivalConflictBatch: CommandBatch = {
          id: asBatchId('batch-slot-loser'),
          commands: [
            {
              id: asCommandId('sl-buy'),
              worldId: slotWorldId,
              airlineId: rivalA,
              expectedVersion: 0,
              command: {
                kind: 'BuyAircraft',
                ref: 'sl1',
                typeId: asAircraftTypeId('AC_NB_180'),
                baseId: asAirportId('APT_TXH'),
              },
            },
            {
              id: asCommandId('sl-out'),
              worldId: slotWorldId,
              airlineId: rivalA,
              expectedVersion: 0,
              command: {
                kind: 'UpsertService',
                serviceId: asServiceId('SVC_SL_OUT'),
                originId: asAirportId('APT_TXH'),
                destinationId: asAirportId('APT_PAC'),
                fareCents: 15_000,
              },
            },
            {
              id: asCommandId('sl-back'),
              worldId: slotWorldId,
              airlineId: rivalA,
              expectedVersion: 0,
              command: {
                kind: 'UpsertService',
                serviceId: asServiceId('SVC_SL_BACK'),
                originId: asAirportId('APT_PAC'),
                destinationId: asAirportId('APT_TXH'),
                fareCents: 15_000,
              },
            },
            {
              id: asCommandId('sl-sched'),
              worldId: slotWorldId,
              airlineId: rivalA,
              expectedVersion: 0,
              command: {
                kind: 'SetAircraftSchedule',
                aircraft: { batchRef: 'sl1' },
                revision: {
                  revisionId: asRevisionId('REV_SL_0'),
                  effectiveFromMinute: 0,
                  rotations: [
                    {
                      rotationId: asRotationId('ROT_SL_0'),
                      aircraft: { batchRef: 'sl1' },
                      departureMinuteOfWeek: rivalDep,
                      legs: [
                        {
                          legId: 'L1',
                          serviceId: asServiceId('SVC_SL_OUT'),
                          dwellAfterArrivalMinutes: 180,
                        },
                        {
                          legId: 'L2',
                          serviceId: asServiceId('SVC_SL_BACK'),
                          dwellAfterArrivalMinutes: 45,
                        },
                      ],
                    },
                  ],
                },
              },
            },
          ],
        };

        await slotPersistence.worlds.enqueueCommandBatch(playerSlotBatch);
        await slotPersistence.worlds.enqueueCommandBatch(rivalConflictBatch);

        const sub = await coordinator.submitAdvanceJob({
          worldId: slotWorldId,
          expectedVersion: 0,
          requestIdempotencyKey: 'slot-race-w0',
          jobId: asJobId('job-slot-race-w0'),
        });
        const exec = await coordinator.executeAdvanceJob({
          worldId: slotWorldId,
          jobId: sub.job.id,
        });

        // World job MUST succeed without crashing!
        expect(exec.job.status).toBe('SUCCEEDED');
        expect(exec.world.status).toBe('READY');

        // Earlier batch APPLIED; later conflicting batch ROLLED BACK atomically as REJECTED with SLOT_LIMIT!
        const winnerRec = await slotPersistence.worlds.getCommandBatch(
          slotWorldId,
          playerSlotBatch.id,
        );
        const loserRec = await slotPersistence.worlds.getCommandBatch(
          slotWorldId,
          rivalConflictBatch.id,
        );
        expect(winnerRec?.status).toBe('APPLIED');
        expect(loserRec?.status).toBe('REJECTED');
        const loserOutcome = loserRec?.outcomeJson as
          | { readonly error?: { readonly code?: string; readonly details?: Record<string, unknown> } }
          | undefined;
        expect(loserOutcome?.error?.code).toBe('SLOT_LIMIT');
        expect(loserOutcome?.error?.details?.airportId).toBe('APT_PAC');

        // Confirm atomic rollback of rivalConflictBatch: Rival did NOT spend cash or acquire aircraft from rejected batch!
        const recAfterRace = await recoverAuthoritativeWorldState({
          repo: slotPersistence.worlds,
          worldId: slotWorldId,
          catalog: tinyIndex,
        });
        const rivalFleetAfterRace = Object.values(recAfterRace.state.fleet).filter(
          (ac) => ac.ownerAirlineId === rivalA,
        );
        expect(rivalFleetAfterRace).toHaveLength(0);
        expect(validateWorldStateInvariants({ state: recAfterRace.state, catalog: tinyIndex }).ok).toBe(
          true,
        );
      } finally {
        await coordinator.close();
        await slotPersistence.close();
      }
    } finally {
      await app.close();
      await persistence.close();
    }
  }, 120_000);

  it('completes a 52-week headless campaign on the 100-airport MVP catalog with zero rule bypasses, zero-spare-aircraft expansion, triangles, healthy balance, and exact Week-26 checkpoint & chunk-size parity', async () => {
    const { bundle: catalogBundle, contentHash: catalogHash } = loadCatalogFixture(
      MVP_CATALOG_FIXTURE_PATH,
    );
    const campaignWorldId = asWorldId('w-m3b-headless-52w');
    const campaignSeed = 'm3b-52w-balance-gate-seed-01';

    const { state: initialState, catalogIndex } = buildHeadlessCampaignInitialState({
      worldId: campaignWorldId,
      seed: campaignSeed,
      catalogBundle,
    });

    const aiHook = createWorldAiPlanningHook();
    const initialRivalFleetCount = Object.values(initialState.fleet).filter(
      (ac) => ac.ownerAirlineId !== PLAYER_AIRLINE_ID && ac.lifecycle !== 'sold',
    ).length;

    let currentState = initialState;
    let week26State: WorldState | null = null;
    const perWeekMs: number[] = [];
    let triangleRotationsObserved = 0;
    let totalAiBatchesApplied = 0;
    let totalAiBatchesRejected = 0;

    const latestReportsByAirline = new Map<
      string,
      {
        readonly loadFactorBps: number;
        readonly offeredSeats: bigint;
        readonly boardedSeats: bigint;
        readonly completedOdTrips: bigint;
        readonly ticketRevenueCents: bigint;
      }
    >();

    const campaignStart = performance.now();

    for (let week = 0; week < 52; week += 1) {
      const t0 = performance.now();
      const step = advanceWeek({
        state: currentState,
        catalog: catalogIndex,
        aiPlanningHook: aiHook,
      });
      const elapsedMs = performance.now() - t0;
      perWeekMs.push(elapsedMs);

      expect(step.stoppedByBankruptcy).toBe(false);
      currentState = step.state;

      for (const outcome of step.batchOutcomes) {
        if (outcome.ok) {
          totalAiBatchesApplied += 1;
        } else {
          totalAiBatchesRejected += 1;
        }
      }

      // Count any active rival triangle rotations (>= 3 physical legs touching >= 3 distinct airports)
      for (const ac of Object.values(currentState.fleet)) {
        if (ac.ownerAirlineId === PLAYER_AIRLINE_ID || ac.lifecycle === 'sold') continue;
        const rev = currentState.schedules[ac.id]?.activeRevision;
        if (!rev) continue;
        for (const rot of rev.rotations) {
          if (rot.legs.length >= 3) {
            const airports = new Set<string>();
            for (const leg of rot.legs) {
              const svc = currentState.services[leg.serviceId];
              if (svc) {
                airports.add(svc.originId);
                airports.add(svc.destinationId);
              }
            }
            if (airports.size >= 3) {
              triangleRotationsObserved += 1;
            }
          }
        }
      }

      if (step.weekReport) {
        for (const [airlineId, metrics] of Object.entries(step.weekReport.airlines)) {
          latestReportsByAirline.set(airlineId, {
            loadFactorBps: metrics.loadFactorBps ?? 0,
            offeredSeats: metrics.offeredSeats,
            boardedSeats: metrics.boardedSeats,
            completedOdTrips: metrics.completedOdTrips,
            ticketRevenueCents: metrics.ticketRevenueCents,
          });
        }
      }

      if (week === 25) {
        // End of Week 26 (26 * 10080, 30)
        week26State = currentState;
      }
    }

    const totalWallMs = performance.now() - campaignStart;
    const continuousWeek52Hash = computeWorldStateHash(currentState);

    // 1. Zero rule bypasses: full invariant validation at Week 52
    const invCheck = validateWorldStateInvariants({
      state: currentState,
      catalog: catalogIndex,
    });
    expect(invCheck.ok, invCheck.ok ? '' : invCheck.violation.message).toBe(true);

    // 2. Balance & growth telemetry
    const rivalAirlines = Object.values(currentState.airlines)
      .filter((a) => !a.isHuman)
      .sort((a, b) => compareCodepoint(a.id, b.id));
    const rivalCashValues = rivalAirlines.map((a) => a.ledger.cash);
    const medianRivalCashCents = computeMedianBigInt(rivalCashValues);
    const bankruptRivalCount = rivalAirlines.filter((a) => a.status === 'bankrupt').length;
    const distressedRivalCount = rivalAirlines.filter((a) => a.status === 'distressed').length;

    const finalRivalFleetCount = Object.values(currentState.fleet).filter(
      (ac) => ac.ownerAirlineId !== PLAYER_AIRLINE_ID && ac.lifecycle !== 'sold',
    ).length;
    const finalRivalActiveServices = Object.values(currentState.services).filter(
      (s) => s.airlineId !== PLAYER_AIRLINE_ID && s.lifecycle === 'active',
    ).length;

    const rivalLoadFactorsPct = rivalAirlines.map(
      (a) => (latestReportsByAirline.get(a.id)?.loadFactorBps ?? 0) / 100,
    );
    const avgRivalLoadFactorPct =
      rivalLoadFactorsPct.reduce((acc, v) => acc + v, 0) / Math.max(1, rivalLoadFactorsPct.length);

    // Market concentration (HHI & top-1 share by completed OD trips in Week 52)
    let totalCompletedTrips = 0n;
    const tripsByAirline: bigint[] = [];
    for (const a of Object.values(currentState.airlines)) {
      const trips = latestReportsByAirline.get(a.id)?.completedOdTrips ?? 0n;
      tripsByAirline.push(trips);
      totalCompletedTrips += trips;
    }
    const shares = tripsByAirline.map((t) =>
      totalCompletedTrips > 0n ? Number(t) / Number(totalCompletedTrips) : 0,
    );
    const top1SharePct = Math.max(...shares, 0) * 100;
    const hhi = Math.round(shares.reduce((acc, s) => acc + (s * 100) * (s * 100), 0));

    // Unserved weekly OD demand across catalog
    const staticOd = getStaticCatalogOdDemandTable(catalogIndex, currentState.rulesVersion);
    let totalWeeklyPotentialDemand = 0n;
    const airports = catalogIndex.sortedAirports;
    for (let i = 0; i < airports.length; i += 1) {
      const orig = airports[i];
      if (!orig) continue;
      for (let j = 0; j < airports.length; j += 1) {
        if (i === j) continue;
        const dest = airports[j];
        if (!dest) continue;
        totalWeeklyPotentialDemand +=
          staticOd.getPairBaseDemand(orig.id, dest.id)?.weeklyPotentialDemand ?? 0n;
      }
    }
    const unservedDemandPct =
      totalWeeklyPotentialDemand > 0n
        ? (1 - Number(totalCompletedTrips) / Number(totalWeeklyPotentialDemand)) * 100
        : 0;

    // Emit measured telemetry for ADR 0005 record
    console.info(
      JSON.stringify({
        event: 'M3_52W_HEADLESS_TELEMETRY',
        seed: campaignSeed,
        catalogId: catalogBundle.catalogId,
        week52Hash: continuousWeek52Hash,
        totalWallMs: Math.round(totalWallMs),
        perWeekMs: {
          min: Math.round(Math.min(...perWeekMs)),
          median: Math.round(computeMedian(perWeekMs)),
          mean: Math.round(perWeekMs.reduce((a, b) => a + b, 0) / perWeekMs.length),
          p95: Math.round(computePercentile(perWeekMs, 95)),
          max: Math.round(Math.max(...perWeekMs)),
        },
        initialRivalFleetCount,
        finalRivalFleetCount,
        netRivalFleetAdded: finalRivalFleetCount - initialRivalFleetCount,
        finalRivalActiveServices,
        triangleRotationsObserved,
        totalAiBatchesApplied,
        totalAiBatchesRejected,
        bankruptRivalCount,
        distressedRivalCount,
        medianRivalCashCents: medianRivalCashCents.toString(10),
        minRivalCashCents: rivalCashValues.reduce((a, b) => (a < b ? a : b)).toString(10),
        maxRivalCashCents: rivalCashValues.reduce((a, b) => (a > b ? a : b)).toString(10),
        avgRivalLoadFactorPct: Number(avgRivalLoadFactorPct.toFixed(2)),
        top1SharePct: Number(top1SharePct.toFixed(2)),
        hhi,
        totalCompletedTripsWeek52: totalCompletedTrips.toString(10),
        totalWeeklyPotentialDemand: totalWeeklyPotentialDemand.toString(10),
        unservedDemandPct: Number(unservedDemandPct.toFixed(2)),
        rivalsDetail: rivalAirlines.map((a) => ({
          id: a.id,
          personality: resolveWorldAiPersonality(currentState, a.id).id,
          status: a.status,
          cashCents: a.ledger.cash.toString(10),
          fleet: Object.values(currentState.fleet).filter(
            (ac) => ac.ownerAirlineId === a.id && ac.lifecycle !== 'sold',
          ).length,
          activeServices: Object.values(currentState.services).filter(
            (s) => s.airlineId === a.id && s.lifecycle === 'active',
          ).length,
          loadFactorPct: Number(((latestReportsByAirline.get(a.id)?.loadFactorBps ?? 0) / 100).toFixed(2)),
        })),
      }),
    );

    // Core balance & gameplay health assertions
    expect(finalRivalFleetCount).toBeGreaterThan(initialRivalFleetCount);
    expect(triangleRotationsObserved).toBeGreaterThan(0);
    expect(bankruptRivalCount).toBe(0);
    expect(medianRivalCashCents).toBeGreaterThan(0n);
    expect(finalRivalActiveServices).toBeGreaterThanOrEqual(20);
    expect(avgRivalLoadFactorPct).toBeGreaterThanOrEqual(25);

    // 3. Week-26 exportWorld -> importWorld checkpoint parity gate!
    expect(week26State).not.toBeNull();
    if (!week26State) throw new Error('Expected Week-26 state');

    const srcPersistence = await createPersistence({ driver: 'pglite', pgliteDataDir: 'memory://' });
    const dstPersistence = await createPersistence({ driver: 'pglite', pgliteDataDir: 'memory://' });

    try {
      await srcPersistence.migrate();
      await srcPersistence.worlds.upsertCatalog(catalogBundle, catalogHash);
      await dstPersistence.migrate();
      await dstPersistence.worlds.upsertCatalog(catalogBundle, catalogHash);

      const w26Hash = computeWorldStateHash(week26State);
      await srcPersistence.worlds.createWorld({
        id: campaignWorldId,
        ownerId: week26State.ownerId,
        name: week26State.name,
        seed: week26State.seed,
        rulesVersion: week26State.rulesVersion,
        catalogId: week26State.catalogId,
        catalogVersion: week26State.catalogVersion,
        schemaVersion: week26State.schemaVersion,
        initialStateJson: serializeWorldStateToJson(week26State),
        initialStateHash: w26Hash,
        initialVersion: week26State.currentVersion,
        simMinute: week26State.clock.simMinute,
        eventCursor: `${String(week26State.clock.simMinute)}:${String(week26State.clock.phase)}:${String(week26State.clock.sequence)}`,
      });

      const exported = await exportWorld({
        repo: srcPersistence.worlds,
        worldId: campaignWorldId,
        catalog: catalogIndex,
      });

      const imported = await importWorld({
        repo: dstPersistence.worlds,
        bundleInput: exported.json,
        catalog: catalogIndex,
        newWorldId: campaignWorldId,
      });
      expect(imported.stateHash).toBe(w26Hash);

      // Run Weeks 27..52 from the imported Week-26 checkpoint
      let resumedState = imported.state;
      for (let week = 26; week < 52; week += 1) {
        const step = advanceWeek({
          state: resumedState,
          catalog: catalogIndex,
          aiPlanningHook: aiHook,
        });
        resumedState = step.state;
      }

      // Bit-identical Week-52 canonical stateHash!
      expect(computeWorldStateHash(resumedState)).toBe(continuousWeek52Hash);
    } finally {
      await srcPersistence.close();
      await dstPersistence.close();
    }

    // 4. Chunk-size (`maxEvents`) invariance across phase-30 -> phase-40 AI execution (Weeks 0..2)
    let unchunked = initialState;
    for (let w = 0; w < 2; w += 1) {
      unchunked = advanceWeek({
        state: unchunked,
        catalog: catalogIndex,
        aiPlanningHook: aiHook,
      }).state;
    }

    let chunked = initialState;
    const targetMin = asSimMinute(2 * MINUTES_PER_WEEK);
    let guard = 0;
    while (guard < 500) {
      guard += 1;
      const step = advanceTo({
        state: chunked,
        catalog: catalogIndex,
        targetMinute: targetMin,
        targetPhase: EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING,
        maxEvents: 11,
        aiPlanningHook: aiHook,
      });
      chunked = {
        ...step.state,
        currentVersion: chunked.currentVersion + 1,
      };
      if (step.reachedTarget) {
        break;
      }
    }
    expect(computeWorldStateHash({ ...chunked, currentVersion: unchunked.currentVersion })).toBe(
      computeWorldStateHash(unchunked),
    );
  }, 900_000);
});
