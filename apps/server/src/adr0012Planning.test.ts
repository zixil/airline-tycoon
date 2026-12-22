import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AdvanceWorldResponseSchema,
  AmendCommandBatchResponseSchema,
  ApiErrorEnvelopeSchema,
  CancelCommandBatchResponseSchema,
  CompletedWeekReplaySnapshotSchema,
  CreateWorldSaveResponseSchema,
  ForecastResponseSchema,
  GetFleetResponseSchema,
  GetJobResponseSchema,
  GetReportsResponseSchema,
  ListRoutesResponseSchema,
  PlanProjectionResponseSchema,
  SubmitCommandBatchResponseSchema,
  WorldSummaryResponseSchema,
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
  computeConfiguredCabinStats,
  getAircraftConfiguredSeats,
  getDefaultAircraftCabinConfig,
  hasRealAircraftPhysics,
  shouldEmitCabinReconfiguration,
  type AircraftCabinConfig,
  type AircraftTypeFixture,
  type CatalogBundle,
  type CommandBatch,
  type WorldId,
} from '@airline-tycoon/shared';
import {
  createPersistence,
  loadCatalogFixture,
  resolveMvp100CatalogFixturePath,
  resolveRealIata5000CatalogFixturePath,
  type LoadedCatalogFixture,
} from '@airline-tycoon/database';
import { createCatalogIndex, sha256Hex } from '@airline-tycoon/simulation';
import {
  PLAYER_AIRLINE_ID,
  bootServerPersistence,
  buildServerApp,
  getServerWorldService,
} from './index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

async function pollJobUntilDone(
  app: ReturnType<typeof buildServerApp>,
  worldId: WorldId,
  jobId: string,
): Promise<ReturnType<typeof GetJobResponseSchema.parse>> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/worlds/${worldId}/jobs/${jobId}`,
    });
    expect(res.statusCode).toBe(200);
    const parsed = GetJobResponseSchema.parse(res.json());
    if (parsed.status === 'SUCCEEDED' || parsed.status === 'FAILED') {
      return parsed;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out polling job ${jobId}`);
}

/**
 * Builds a fast 12-airport subset of `catalog-real-iata-5000-v1.json` containing real-physics
 * narrowbodies so same-batch `ReconfigureAircraftCabin({ batchRef })` is tested end-to-end
 * without computing a 3,436-airport OD matrix inside unit tests.
 */
function buildCompactRealPhysicsCatalogFixture(): {
  readonly loaded: LoadedCatalogFixture;
  readonly realAircraft: AircraftTypeFixture;
  readonly twoClassCabin: AircraftCabinConfig;
  readonly hubAId: string;
  readonly hubBId: string;
  readonly destCId: string;
} {
  const realFull = loadCatalogFixture(resolveRealIata5000CatalogFixturePath());
  const europeanHubs = realFull.bundle.airports
    .filter(
      (a) =>
        a.runwayCount > 0 &&
        a.movementsPerHour >= 30 &&
        a.longestRunwayMeters >= 3_000 &&
        ['LHR', 'AMS', 'FRA', 'CDG', 'MAD', 'MUC', 'ZRH', 'FCO', 'VIE', 'CPH', 'BRU', 'DUB'].includes(
          a.iataCode,
        ),
    )
    .slice(0, 12);

  const realAircraft = realFull.bundle.aircraftTypes.find(
    (ac) =>
      hasRealAircraftPhysics(ac) &&
      ac.inProduction &&
      ac.category === 'narrowbody' &&
      ac.economySeats >= 140 &&
      ac.economySeats <= 200,
  );
  if (!realAircraft || !hasRealAircraftPhysics(realAircraft) || europeanHubs.length < 8) {
    throw new Error('Expected real-physics narrowbody and >= 8 European hubs in real catalog');
  }

  const defaultCabin = getDefaultAircraftCabinConfig(realAircraft);
  const stdSection = defaultCabin.sections[0];
  if (!stdSection) {
    throw new Error('Expected factory default cabin section');
  }
  const stdAbreast = stdSection.abreast ?? realAircraft.maxEconomyAbreast;
  const reducedEconomySeats = Math.max(
    stdAbreast * 12,
    stdSection.seats - stdAbreast * 6,
  );
  const twoClassCabin: AircraftCabinConfig = {
    sections: [
      {
        seatClassId: 'regional_business',
        seats: 16,
        abreast: 4,
      },
      {
        seatClassId: stdSection.seatClassId,
        seats: reducedEconomySeats,
        abreast: stdAbreast,
      },
    ],
  };
  const stats = computeConfiguredCabinStats(realAircraft, twoClassCabin.sections);
  expect(stats.floorLengthUsedCm).toBeLessThanOrEqual(realAircraft.cabinLengthCm);
  expect(stats.zeroFuelWeightKg).toBeLessThanOrEqual(realAircraft.maxZeroFuelWeightKg);

  const subsetBundle: CatalogBundle = {
    ...realFull.bundle,
    catalogId: asCatalogId('cat-real-physics-mini-12-v1'),
    airports: europeanHubs,
    aircraftTypes: [realAircraft],
  };
  const contentHash = sha256Hex(JSON.stringify(subsetBundle));

  const lhr = europeanHubs.find((a) => a.iataCode === 'LHR') ?? europeanHubs[0];
  const fra = europeanHubs.find((a) => a.iataCode === 'FRA') ?? europeanHubs[1];
  const ams = europeanHubs.find((a) => a.iataCode === 'AMS') ?? europeanHubs[2];
  if (!lhr || !fra || !ams) {
    throw new Error('Expected LHR, FRA, and AMS in European hub subset');
  }

  // Verify index builds cleanly
  createCatalogIndex(subsetBundle);

  return {
    loaded: {
      bundle: subsetBundle,
      contentHash,
    },
    realAircraft,
    twoClassCabin,
    hubAId: lhr.id,
    hubBId: fra.id,
    destCId: ams.id,
  };
}

describe('ADR 0012: Same-Turn Dependent Planning, Queue Amendment, Cache & Read Projections', () => {
  it(
    'supports real-physics same-batch [EstablishBase, BuyAircraft, ReconfigureAircraftCabin(batchRef), UpsertService, SetAircraftSchedule], PlanProjectionCache hits, and AI priority-40 resolvedAircraftRefs',
    async () => {
      const mini = buildCompactRealPhysicsCatalogFixture();
      expect(shouldEmitCabinReconfiguration(mini.realAircraft, mini.twoClassCabin)).toBe(true);

      const persistence = await createPersistence({
        driver: 'pglite',
        pgliteDataDir: 'memory://',
      });
      await persistence.migrate();
      const app = buildServerApp({
        persistence,
        defaultCatalog: mini.loaded,
      });
      const worldService = getServerWorldService(app);
      if (!worldService) {
        throw new Error('Expected WorldService instance on test app');
      }

      try {
        const createRes = await app.inject({
          method: 'POST',
          url: '/api/v1/worlds',
          payload: {
            seed: 'adr0012-real-physics-01',
            name: 'Real Physics Planning World',
            airlineName: 'EuroPlan Airways',
            homeAirportId: mini.hubAId,
            difficulty: 'easy',
            startingCashCents: '500000000000',
            autosaveEnabled: false,
            clockMode: 'weekly',
          },
        });
        expect(createRes.statusCode, createRes.body).toBe(201);
        const created = WorldSummaryResponseSchema.parse(createRes.json());
        const worldId = created.worldId;
        expect(created.planQueueRevision).toBe(0);

        // Build full dependent same-turn plan: open FRA base -> buy aircraft at FRA -> reconfigure 2-class cabin -> services FRA<->AMS -> schedule
        const dependentPlan: CommandBatch = {
          id: asBatchId('plan-fra-expansion-1'),
          commands: [
            {
              id: asCommandId('cmd-open-fra'),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: created.stateVersion,
              command: {
                kind: 'EstablishBase',
                airportId: asAirportId(mini.hubBId),
              },
            },
            {
              id: asCommandId('cmd-buy-a320'),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: created.stateVersion,
              command: {
                kind: 'BuyAircraft',
                ref: 'jet-alpha',
                typeId: mini.realAircraft.id,
                baseId: asAirportId(mini.hubBId),
              },
            },
            {
              id: asCommandId('cmd-cabin-a320'),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: created.stateVersion,
              command: {
                kind: 'ReconfigureAircraftCabin',
                aircraft: { batchRef: 'jet-alpha' },
                cabinConfig: mini.twoClassCabin,
              },
            },
            {
              id: asCommandId('cmd-svc-fra-ams'),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: created.stateVersion,
              command: {
                kind: 'UpsertService',
                serviceId: asServiceId('SVC_FRA_AMS'),
                originId: asAirportId(mini.hubBId),
                destinationId: asAirportId(mini.destCId),
                fareCents: 22_000,
              },
            },
            {
              id: asCommandId('cmd-svc-ams-fra'),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: created.stateVersion,
              command: {
                kind: 'UpsertService',
                serviceId: asServiceId('SVC_AMS_FRA'),
                originId: asAirportId(mini.destCId),
                destinationId: asAirportId(mini.hubBId),
                fareCents: 22_000,
              },
            },
            {
              id: asCommandId('cmd-sched-a320'),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: created.stateVersion,
              command: {
                kind: 'SetAircraftSchedule',
                aircraft: { batchRef: 'jet-alpha' },
                revision: {
                  revisionId: asRevisionId('REV_FRA_ALPHA_1'),
                  effectiveFromMinute: asSimMinute(0),
                  rotations: [
                    {
                      rotationId: asRotationId('ROT_FRA_MON'),
                      aircraft: { batchRef: 'jet-alpha' },
                      departureMinuteOfWeek: 420,
                      legs: [
                        {
                          legId: 'L1',
                          serviceId: asServiceId('SVC_FRA_AMS'),
                          dwellAfterArrivalMinutes: 60,
                        },
                        {
                          legId: 'L2',
                          serviceId: asServiceId('SVC_AMS_FRA'),
                          dwellAfterArrivalMinutes: 60,
                        },
                      ],
                    },
                  ],
                },
              },
            },
          ],
        };

        const submitRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/commands`,
          payload: {
            batch: dependentPlan,
            expectedQueueRevision: 0,
            idempotencyKey: 'idem-fra-1',
            label: 'FRA Hub + 2-Class Narrowbody',
          },
        });
        expect(submitRes.statusCode).toBe(202);
        const receipt = SubmitCommandBatchResponseSchema.parse(submitRes.json());
        expect(receipt.queueOrder).toBe(0);
        expect(receipt.planRevision).toBe(1);
        expect(receipt.planQueueRevision).toBe(1);

        // Verify PlanProjectionResponse & PlanProjectionCache:
        // submitCommandBatch pre-warms the cache on acceptance (1st GET is an immediate warm hit),
        // and explicit invalidation triggers a cold miss followed by a warm hit.
        const statsBefore = worldService.getPlanProjectionCacheStats();
        const projResWarm = await app.inject({
          method: 'GET',
          url: `/api/v1/worlds/${worldId}/plan-projection`,
        });
        expect(projResWarm.statusCode).toBe(200);
        const statsAfterPrewarmHit = worldService.getPlanProjectionCacheStats();
        expect(statsAfterPrewarmHit.hits).toBe(statsBefore.hits + 1);

        worldService.invalidatePlanProjectionCache(worldId);
        const projRes1 = await app.inject({
          method: 'GET',
          url: `/api/v1/worlds/${worldId}/plan-projection`,
        });
        expect(projRes1.statusCode).toBe(200);
        const projection = PlanProjectionResponseSchema.parse(projRes1.json());
        const statsAfterMiss = worldService.getPlanProjectionCacheStats();
        expect(statsAfterMiss.misses).toBe(statsAfterPrewarmHit.misses + 1);

        const projRes2 = await app.inject({
          method: 'GET',
          url: `/api/v1/worlds/${worldId}/plan-projection`,
        });
        expect(projRes2.statusCode).toBe(200);
        const statsAfterHit = worldService.getPlanProjectionCacheStats();
        expect(statsAfterHit.hits).toBe(statsAfterMiss.hits + 1);

        expect(projection.planQueueRevision).toBe(1);
        expect(projection.plannedOperatingBaseIds).toContain(mini.hubBId);
        expect(projection.pendingPlans).toHaveLength(1);
        expect(projection.pendingPlans[0]?.label).toBe('FRA Hub + 2-Class Narrowbody');

        const pendingTail = projection.plannedFleet.find(
          (ac) => ac.planId === dependentPlan.id && ac.batchRef === 'jet-alpha',
        );
        expect(pendingTail).toBeDefined();
        expect(pendingTail?.planningKey).toContain('jet-alpha');
        expect(pendingTail?.plannedBaseId).toBe(mini.hubBId);
        expect(pendingTail?.plannedScheduleRevision).not.toBeNull();
        expect(pendingTail?.plannedOccurrences.length).toBe(2);
        expect(pendingTail?.configuredSeats).toBe(
          getAircraftConfiguredSeats(mini.realAircraft, mini.twoClassCabin),
        );
        expect(BigInt(pendingTail?.cabinRefitCostCents ?? '0')).toBeGreaterThan(0n);
        expect(BigInt(projection.queuedOutflowCents)).toBeGreaterThan(
          BigInt(mini.realAircraft.purchasePriceCents),
        );
        expect(
          BigInt(created.player.cashCents) - BigInt(projection.queuedOutflowCents),
        ).toBe(BigInt(projection.projectedRemainingCashCents));
        expect(projection.queuedOwnRoutePairs).toHaveLength(1);
        expect(projection.queuedOwnRoutePairs[0]?.weeklyFlights).toBe(2);

        // Enqueue a priority-40 AI rival BuyAircraft batch (AIRLINE_AI_1 sorts before AIRLINE_PLAYER!)
        const rivalSummary =
          created.rivals.find((r) => r.id === 'AIRLINE_AI_1') ?? created.rivals[0];
        if (!rivalSummary) {
          throw new Error('Expected at least one AI rival in world');
        }
        await persistence.worlds.enqueueCommandBatch({
          id: asBatchId('ai-rival-preempt-buy'),
          commands: [
            {
              id: asCommandId('cmd-ai-preempt-buy'),
              worldId,
              airlineId: asAirlineId(rivalSummary.id),
              expectedVersion: created.stateVersion,
              command: {
                kind: 'BuyAircraft',
                ref: 'ai-jet-1',
                typeId: mini.realAircraft.id,
                baseId: rivalSummary.homeAirportId,
              },
            },
          ],
        });

        // Advance 1 week and verify resolvedAircraftRefs maps 'jet-alpha' to the shifted player tail ID!
        const advRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/advance`,
          payload: {
            weeks: 1,
            expectedVersion: created.stateVersion,
            idempotencyKey: 'adv-real-physics-w1',
          },
        });
        expect(advRes.statusCode).toBe(202);
        const advJob = AdvanceWorldResponseSchema.parse(advRes.json());
        const finishedJob = await pollJobUntilDone(app, worldId, advJob.jobId);
        expect(finishedJob.status).toBe('SUCCEEDED');

        const afterSummaryRes = await app.inject({
          method: 'GET',
          url: `/api/v1/worlds/${worldId}`,
        });
        const afterSummary = WorldSummaryResponseSchema.parse(afterSummaryRes.json());
        expect(afterSummary.planQueueRevision).toBe(0);

        const appliedBatch = afterSummary.recentBatches.find(
          (b) => b.batchId === dependentPlan.id,
        );
        expect(appliedBatch?.status).toBe('APPLIED');
        const outcome = appliedBatch?.outcome as
          | { ok?: boolean; resolvedAircraftRefs?: Record<string, string> }
          | undefined;
        expect(outcome?.ok).toBe(true);
        const resolvedId = outcome?.resolvedAircraftRefs?.['jet-alpha'];
        expect(typeof resolvedId).toBe('string');

        const fleetRes = await app.inject({
          method: 'GET',
          url: `/api/v1/worlds/${worldId}/fleet?scope=own`,
        });
        const fleet = GetFleetResponseSchema.parse(fleetRes.json());
        expect(fleet.fleet.some((a) => a.id === resolvedId)).toBe(true);

        // Verify world_last_week_replays persisted non-canonically
        const replayRow = await persistence.worlds.getLastWeekReplay(worldId);
        expect(replayRow).not.toBeNull();
        if (!replayRow) return;
        const replay = CompletedWeekReplaySnapshotSchema.parse(replayRow.payloadJson);
        expect(replay.weekEndMinute).toBeGreaterThan(replay.weekStartMinute);
        expect(replay.flights.length).toBeGreaterThan(0);
      } finally {
        await app.close();
        await persistence.close();
      }
    },
    45_000,
  );

  it(
    'enforces in-place PUT amendment, forecast replaceBatchId, 422 cancel dependency guard + atomic confirmed resolution, and 409 STALE_VERSION / WORLD_BUSY fencing',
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

      try {
        const airports = mvpCatalog.bundle.airports.filter(
          (a) => a.runwayCount > 0 && a.movementsPerHour >= 20 && a.longestRunwayMeters >= 2_500,
        );
        const homeA = airports[0];
        const baseB = airports[1];
        const destC = airports[2];
        const acType =
          mvpCatalog.bundle.aircraftTypes.find((a) => a.id === 'AC_NB_180') ??
          mvpCatalog.bundle.aircraftTypes[0];
        if (!homeA || !baseB || !destC || !acType) {
          throw new Error('Expected >= 3 airports and an aircraft type in MVP catalog');
        }

        const createRes = await app.inject({
          method: 'POST',
          url: '/api/v1/worlds',
          payload: {
            seed: 'adr0012-amend-cancel-01',
            name: 'Queue Amendment World',
            homeAirportId: homeA.id,
            startingCashCents: '500000000000',
            autosaveEnabled: false,
            clockMode: 'weekly',
          },
        });
        expect(createRes.statusCode, createRes.body).toBe(201);
        const world = WorldSummaryResponseSchema.parse(createRes.json());
        const worldId = world.worldId;
        const v = world.stateVersion;

        // Plan 1: EstablishBase(baseB) + BuyAircraft(p1) at baseB
        const plan1: CommandBatch = {
          id: asBatchId('plan-zzz-first'), // Intentionally sorts lexically AFTER 'plan-aaa-second' to prove queue_order wins!
          commands: [
            {
              id: asCommandId('p1-open-b'),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: v,
              command: { kind: 'EstablishBase', airportId: baseB.id },
            },
            {
              id: asCommandId('p1-buy'),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: v,
              command: {
                kind: 'BuyAircraft',
                ref: 'p1-jet',
                typeId: acType.id,
                baseId: baseB.id,
              },
            },
          ],
        };

        // Plan 2: Depends on baseB opened in Plan 1!
        const plan2: CommandBatch = {
          id: asBatchId('plan-aaa-second'),
          commands: [
            {
              id: asCommandId('p2-buy-at-b'),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: v,
              command: {
                kind: 'BuyAircraft',
                ref: 'p2-jet',
                typeId: acType.id,
                baseId: baseB.id,
              },
            },
            {
              id: asCommandId('p2-svc-out'),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: v,
              command: {
                kind: 'UpsertService',
                serviceId: asServiceId('SVC_B_C'),
                originId: baseB.id,
                destinationId: destC.id,
                fareCents: 25_000,
              },
            },
          ],
        };

        // Plan 3: Independent purchase at homeA
        const plan3: CommandBatch = {
          id: asBatchId('plan-mmm-third'),
          commands: [
            {
              id: asCommandId('p3-buy-home'),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: v,
              command: {
                kind: 'BuyAircraft',
                ref: 'p3-jet',
                typeId: acType.id,
                baseId: homeA.id,
              },
            },
          ],
        };

        const r1 = SubmitCommandBatchResponseSchema.parse(
          (
            await app.inject({
              method: 'POST',
              url: `/api/v1/worlds/${worldId}/commands`,
              payload: { batch: plan1, expectedQueueRevision: 0, label: 'Plan 1' },
            })
          ).json(),
        );
        const r2 = SubmitCommandBatchResponseSchema.parse(
          (
            await app.inject({
              method: 'POST',
              url: `/api/v1/worlds/${worldId}/commands`,
              payload: { batch: plan2, expectedQueueRevision: r1.planQueueRevision, label: 'Plan 2' },
            })
          ).json(),
        );
        const r3 = SubmitCommandBatchResponseSchema.parse(
          (
            await app.inject({
              method: 'POST',
              url: `/api/v1/worlds/${worldId}/commands`,
              payload: { batch: plan3, expectedQueueRevision: r2.planQueueRevision, label: 'Plan 3' },
            })
          ).json(),
        );
        expect([r1.queueOrder, r2.queueOrder, r3.queueOrder]).toEqual([0, 1, 2]);
        expect(r3.planQueueRevision).toBe(3);

        // Idempotent duplicate batchId replay returns 202 without duplicating queue entries
        const idempotentReplay = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/commands`,
          payload: { batch: plan3 },
        });
        expect(idempotentReplay.statusCode).toBe(202);

        // Stale expectedQueueRevision on a NEW POST /commands -> 409 STALE_VERSION
        const freshPlan4: CommandBatch = {
          id: asBatchId('plan-stale-fourth'),
          commands: [
            {
              id: asCommandId('p4-buy-home'),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: v,
              command: {
                kind: 'BuyAircraft',
                ref: 'p4-jet',
                typeId: acType.id,
                baseId: homeA.id,
              },
            },
          ],
        };
        const stalePost = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/commands`,
          payload: { batch: freshPlan4, expectedQueueRevision: 1 },
        });
        expect(stalePost.statusCode).toBe(409);
        expect(ApiErrorEnvelopeSchema.parse(stalePost.json()).error.code).toBe('STALE_VERSION');

        // POST /forecast with replaceBatchId on Plan 1 removing EstablishBase(baseB) catches downstream Plan 2 breakage!
        const brokenPlan1Draft: CommandBatch = {
          id: plan1.id,
          commands: [
            {
              id: asCommandId('p1-draft-home-only'),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: v,
              command: {
                kind: 'BuyAircraft',
                ref: 'p1-jet',
                typeId: acType.id,
                baseId: homeA.id,
              },
            },
          ],
        };
        const badForecastRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/forecast`,
          payload: {
            batch: brokenPlan1Draft,
            replaceBatchId: plan1.id,
            expectedQueueRevision: 3,
          },
        });
        expect(badForecastRes.statusCode).toBe(200);
        const badForecast = ForecastResponseSchema.parse(badForecastRes.json());
        expect(badForecast.valid).toBe(false);
        expect(badForecast.conflicts[0]?.details?.failedBatchId).toBe(plan2.id);

        // Rejected PUT amendment on Plan 1 leaves original Plan 1 intact!
        const rejectedPut = await app.inject({
          method: 'PUT',
          url: `/api/v1/worlds/${worldId}/commands/${plan1.id}`,
          payload: {
            expectedWorldVersion: v,
            expectedQueueRevision: 3,
            expectedPlanRevision: 1,
            batch: brokenPlan1Draft,
          },
        });
        expect(rejectedPut.statusCode).toBe(422);

        // Valid PUT amendment on Plan 2 preserves queueOrder = 1 in-place
        const firstPlan2Cmd = plan2.commands[0];
        if (!firstPlan2Cmd) {
          throw new Error('Expected first command on plan2');
        }
        const amendedPlan2: CommandBatch = {
          id: plan2.id,
          commands: [
            firstPlan2Cmd,
            {
              id: asCommandId('p2-svc-out-amended'),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: v,
              command: {
                kind: 'UpsertService',
                serviceId: asServiceId('SVC_B_C'),
                originId: baseB.id,
                destinationId: destC.id,
                fareCents: 31_500,
              },
            },
          ],
        };
        const putRes = await app.inject({
          method: 'PUT',
          url: `/api/v1/worlds/${worldId}/commands/${plan2.id}`,
          payload: {
            expectedWorldVersion: v,
            expectedQueueRevision: 3,
            expectedPlanRevision: 1,
            label: 'Plan 2 Amended',
            batch: amendedPlan2,
          },
        });
        expect(putRes.statusCode).toBe(200);
        const putReceipt = AmendCommandBatchResponseSchema.parse(putRes.json());
        expect(putReceipt.queueOrder).toBe(1);
        expect(putReceipt.planRevision).toBe(2);
        expect(putReceipt.planQueueRevision).toBe(4);

        // Stale expectedPlanRevision on PUT -> 409 STALE_VERSION
        const stalePlanRevPut = await app.inject({
          method: 'PUT',
          url: `/api/v1/worlds/${worldId}/commands/${plan2.id}`,
          payload: {
            expectedWorldVersion: v,
            expectedQueueRevision: 4,
            expectedPlanRevision: 1,
            batch: amendedPlan2,
          },
        });
        expect(stalePlanRevPut.statusCode).toBe(409);
        expect(ApiErrorEnvelopeSchema.parse(stalePlanRevPut.json()).error.code).toBe('STALE_VERSION');

        // Strict 422 guard on DELETE Plan 1 without resolving downstream Plan 2
        const blockedDelete = await app.inject({
          method: 'DELETE',
          url: `/api/v1/worlds/${worldId}/commands/${plan1.id}`,
          payload: {
            expectedWorldVersion: v,
            expectedQueueRevision: 4,
            expectedPlanRevision: 1,
          },
        });
        expect(blockedDelete.statusCode).toBe(422);
        const blockedErr = ApiErrorEnvelopeSchema.parse(blockedDelete.json());
        const blockedDetails = blockedErr.error.details as Record<string, unknown> | undefined;
        expect(blockedDetails?.failedBatchId).toBe(plan2.id);

        // Atomic player-confirmed DELETE Plan 1 + amendBatches rebasing Plan 2 onto homeA!
        const rebasedPlan2: CommandBatch = {
          id: plan2.id,
          commands: [
            {
              id: asCommandId('p2-buy-at-home'),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: v,
              command: {
                kind: 'BuyAircraft',
                ref: 'p2-jet',
                typeId: acType.id,
                baseId: homeA.id,
              },
            },
            {
              id: asCommandId('p2-svc-home-c'),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: v,
              command: {
                kind: 'UpsertService',
                serviceId: asServiceId('SVC_A_C'),
                originId: homeA.id,
                destinationId: destC.id,
                fareCents: 27_000,
              },
            },
          ],
        };
        const resolvedDelete = await app.inject({
          method: 'DELETE',
          url: `/api/v1/worlds/${worldId}/commands/${plan1.id}`,
          payload: {
            expectedWorldVersion: v,
            expectedQueueRevision: 4,
            expectedPlanRevision: 1,
            amendBatches: [
              {
                batchId: plan2.id,
                expectedPlanRevision: 2,
                label: 'Plan 2 Rebased to Home',
                batch: rebasedPlan2,
              },
            ],
          },
        });
        expect(resolvedDelete.statusCode).toBe(200);
        const delReceipt = CancelCommandBatchResponseSchema.parse(resolvedDelete.json());
        expect(delReceipt.cancelledBatchIds).toEqual([plan1.id]);
        expect(delReceipt.amendedBatchIds).toEqual([plan2.id]);
        expect(delReceipt.planQueueRevision).toBe(5);

        // Verify remaining queue order is strictly [plan2 (queueOrder=2), plan3 (queueOrder=3)]
        const projAfterDel = PlanProjectionResponseSchema.parse(
          (
            await app.inject({
              method: 'GET',
              url: `/api/v1/worlds/${worldId}/plan-projection`,
            })
          ).json(),
        );
        expect(projAfterDel.pendingPlans.map((p) => p.batchId)).toEqual([plan2.id, plan3.id]);

        // Verify 409 WORLD_BUSY fencing when world is claimed ('RUNNING')
        await persistence.worlds.claimWorld({
          worldId,
          expectedVersion: v,
          claimToken: 'test-running-claim-token',
        });
        const busyDelete = await app.inject({
          method: 'DELETE',
          url: `/api/v1/worlds/${worldId}/commands/${plan3.id}`,
          payload: {
            expectedWorldVersion: v,
            expectedQueueRevision: 5,
            expectedPlanRevision: 1,
          },
        });
        expect(busyDelete.statusCode).toBe(409);
        expect(ApiErrorEnvelopeSchema.parse(busyDelete.json()).error.code).toBe('WORLD_BUSY');

        const busyPut = await app.inject({
          method: 'PUT',
          url: `/api/v1/worlds/${worldId}/commands/${plan3.id}`,
          payload: {
            expectedWorldVersion: v,
            expectedQueueRevision: 5,
            expectedPlanRevision: 1,
            batch: plan3,
          },
        });
        expect(busyPut.statusCode).toBe(409);
        expect(ApiErrorEnvelopeSchema.parse(busyPut.json()).error.code).toBe('WORLD_BUSY');
      } finally {
        await app.close();
        await persistence.close();
      }
    },
    30_000,
  );

  it(
    'preserves mid-turn PENDING plans across manual Save -> Load (pglite-disk), Export -> Import (worldId remapping), and exposes DOT T-100 public historical serviceTraffic gated by resolveMarketIntelAccess',
    async () => {
      const sandbox = makeTempDir('airline-tycoon-adr0012-disk-');
      const dataDir = path.join(sandbox, 'pgdata');
      const mvpCatalog = loadCatalogFixture(resolveMvp100CatalogFixturePath());
      const booted = await bootServerPersistence({
        config: { driver: 'pglite', pgliteDataDir: dataDir },
        catalogFixtures: [mvpCatalog],
      });
      const app = buildServerApp({
        persistence: booted.persistence,
        shadowVault: booted.shadowVault,
        defaultCatalog: mvpCatalog,
      });

      try {
        const airports = mvpCatalog.bundle.airports.filter(
          (a) => a.runwayCount > 0 && a.movementsPerHour >= 20 && a.longestRunwayMeters >= 2_500,
        );
        const homeA = airports[0];
        const destB = airports[1];
        if (!homeA || !destB) {
          throw new Error('Expected >= 2 airports in MVP catalog');
        }

        const createRes = await app.inject({
          method: 'POST',
          url: '/api/v1/worlds',
          payload: {
            seed: 'adr0012-durability-intel-01',
            name: 'Durability & Market Intel World',
            homeAirportId: homeA.id,
            startingCashCents: '400000000000',
            autosaveEnabled: false,
            clockMode: 'weekly',
          },
        });
        expect(createRes.statusCode, createRes.body).toBe(201);
        const world = WorldSummaryResponseSchema.parse(createRes.json());
        const worldId = world.worldId;

        const queuedPlan: CommandBatch = {
          id: asBatchId('plan-midturn-durable-1'),
          commands: [
            {
              id: asCommandId('cmd-dur-buy'),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: world.stateVersion,
              command: {
                kind: 'BuyAircraft',
                ref: 'dur-jet',
                typeId: asAircraftTypeId('AC_NB_180'),
                baseId: homeA.id,
              },
            },
            {
              id: asCommandId('cmd-dur-out'),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: world.stateVersion,
              command: {
                kind: 'UpsertService',
                serviceId: asServiceId('SVC_DUR_OUT'),
                originId: homeA.id,
                destinationId: destB.id,
                fareCents: 26_000,
              },
            },
            {
              id: asCommandId('cmd-dur-ret'),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: world.stateVersion,
              command: {
                kind: 'UpsertService',
                serviceId: asServiceId('SVC_DUR_RET'),
                originId: destB.id,
                destinationId: homeA.id,
                fareCents: 26_000,
              },
            },
            {
              id: asCommandId('cmd-dur-sched'),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: world.stateVersion,
              command: {
                kind: 'SetAircraftSchedule',
                aircraft: { batchRef: 'dur-jet' },
                revision: {
                  revisionId: asRevisionId('REV_DUR_1'),
                  effectiveFromMinute: asSimMinute(0),
                  rotations: [
                    {
                      rotationId: asRotationId('ROT_DUR_1'),
                      aircraft: { batchRef: 'dur-jet' },
                      departureMinuteOfWeek: 540,
                      legs: [
                        {
                          legId: 'L1',
                          serviceId: asServiceId('SVC_DUR_OUT'),
                          dwellAfterArrivalMinutes: 75,
                        },
                        {
                          legId: 'L2',
                          serviceId: asServiceId('SVC_DUR_RET'),
                          dwellAfterArrivalMinutes: 75,
                        },
                      ],
                    },
                  ],
                },
              },
            },
          ],
        };

        const subRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/commands`,
          payload: {
            batch: queuedPlan,
            expectedQueueRevision: 0,
            label: 'Durable Mid-Turn Plan',
          },
        });
        expect(subRes.statusCode).toBe(202);

        // 1. Export mid-turn bundle and import into a brand-new worldId in the same DB!
        const exportRes = await app.inject({
          method: 'GET',
          url: `/api/v1/worlds/${worldId}/export`,
        });
        expect(exportRes.statusCode).toBe(200);
        const exportedBundle = exportRes.json<Record<string, unknown>>();
        expect(Array.isArray(exportedBundle.pendingCommandBatches)).toBe(true);
        expect((exportedBundle.pendingCommandBatches as unknown[]).length).toBe(1);

        const importRes = await app.inject({
          method: 'POST',
          url: '/api/v1/worlds/import',
          payload: exportedBundle,
        });
        expect(importRes.statusCode).toBe(201);
        const importedSummary = WorldSummaryResponseSchema.parse(importRes.json());
        expect(importedSummary.worldId).not.toBe(worldId);
        expect(importedSummary.planQueueRevision).toBe(1);

        const importedProj = PlanProjectionResponseSchema.parse(
          (
            await app.inject({
              method: 'GET',
              url: `/api/v1/worlds/${importedSummary.worldId}/plan-projection`,
            })
          ).json(),
        );
        expect(importedProj.pendingPlans).toHaveLength(1);
        expect(importedProj.pendingPlans[0]?.label).toBe('Durable Mid-Turn Plan');

        // 2. Manual Save -> Cancel plan on live world -> Load manual save -> verify mid-turn plan restored!
        const saveRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/saves`,
          payload: { name: 'Mid-Turn With Queued Plan' },
        });
        expect(saveRes.statusCode).toBe(201);
        const createdSave = CreateWorldSaveResponseSchema.parse(saveRes.json());
        expect(createdSave.save.pendingPlanCount).toBe(1);
        expect(createdSave.save.operatingBaseIds).toEqual([homeA.id]);

        const cancelLiveRes = await app.inject({
          method: 'DELETE',
          url: `/api/v1/worlds/${worldId}/commands/${queuedPlan.id}`,
          payload: {
            expectedWorldVersion: world.stateVersion,
            expectedQueueRevision: 1,
            expectedPlanRevision: 1,
          },
        });
        expect(cancelLiveRes.statusCode).toBe(200);

        const loadSaveRes = await app.inject({
          method: 'POST',
          url: `/api/v1/saves/${createdSave.save.saveId}/load`,
        });
        expect(loadSaveRes.statusCode).toBe(200);
        const restoredProj = PlanProjectionResponseSchema.parse(
          (
            await app.inject({
              method: 'GET',
              url: `/api/v1/worlds/${worldId}/plan-projection`,
            })
          ).json(),
        );
        expect(restoredProj.pendingPlans).toHaveLength(1);
        expect(restoredProj.pendingPlans[0]?.batchId).toBe(queuedPlan.id);

        // 3. Advance two 1-week turns (ADR 0010 weekly scope) so Week 1 deploys the player's aircraft/service and Week 2 settles completed flights for both player & rivals!
        const advRes1 = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/advance`,
          payload: {
            weeks: 1,
            expectedVersion: world.stateVersion,
            idempotencyKey: 'adv-dur-w1',
          },
        });
        expect(advRes1.statusCode, advRes1.body).toBe(202);
        const advJob1 = AdvanceWorldResponseSchema.parse(advRes1.json());
        const doneJob1 = await pollJobUntilDone(app, worldId, advJob1.jobId);
        expect(doneJob1.status).toBe('SUCCEEDED');

        const afterW1 = WorldSummaryResponseSchema.parse(
          (await app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}` })).json(),
        );
        const advRes2 = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/advance`,
          payload: {
            weeks: 1,
            expectedVersion: afterW1.stateVersion,
            idempotencyKey: 'adv-dur-w2',
          },
        });
        expect(advRes2.statusCode, advRes2.body).toBe(202);
        const advJob2 = AdvanceWorldResponseSchema.parse(advRes2.json());
        const doneJob2 = await pollJobUntilDone(app, worldId, advJob2.jobId);
        expect(doneJob2.status).toBe('SUCCEEDED');

        const reportsRes = await app.inject({
          method: 'GET',
          url: `/api/v1/worlds/${worldId}/reports`,
        });
        expect(reportsRes.statusCode).toBe(200);
        const reports = GetReportsResponseSchema.parse(reportsRes.json());

        const latestPlayerReport =
          reports.weeklyReports[reports.weeklyReports.length - 1];
        expect(latestPlayerReport?.serviceTraffic?.length).toBeGreaterThan(0);
        expect(typeof latestPlayerReport?.serviceTraffic?.[0]?.legRevenueCents).toBe('string');
        expect(typeof latestPlayerReport?.serviceTraffic?.[0]?.legOperatingCostCents).toBe('string');

        const rivalWithTraffic = reports.rivalPublicReports.find(
          (r) => (r.serviceTraffic?.length ?? 0) > 0,
        );
        expect(rivalWithTraffic).toBeDefined();
        const firstRivalSvc = rivalWithTraffic?.serviceTraffic?.[0] as
          | Record<string, unknown>
          | undefined;
        expect(firstRivalSvc).toBeDefined();
        if (!firstRivalSvc) return;
        expect(typeof firstRivalSvc.departures).toBe('number');
        expect(typeof firstRivalSvc.offeredSeats).toBe('string');
        expect(typeof firstRivalSvc.boardedPassengers).toBe('string');
        // Rival financials must NEVER be present on public reports!
        expect('legRevenueCents' in firstRivalSvc).toBe(false);
        expect('legOperatingCostCents' in firstRivalSvc).toBe(false);
        expect('legContributionCents' in firstRivalSvc).toBe(false);

        // 4. Verify future paid market-intelligence policy seam redacts rival historical serviceTraffic when disabled
        const gatedApp = buildServerApp({
          persistence: booted.persistence,
          shadowVault: booted.shadowVault,
          defaultCatalog: mvpCatalog,
          marketIntelPolicy: () => ({ rivalHistoricalRouteTraffic: false }),
        });
        try {
          const gatedRes = await gatedApp.inject({
            method: 'GET',
            url: `/api/v1/worlds/${worldId}/reports`,
          });
          expect(gatedRes.statusCode).toBe(200);
          const gatedReports = GetReportsResponseSchema.parse(gatedRes.json());
          const latestGatedOwn =
            gatedReports.weeklyReports[gatedReports.weeklyReports.length - 1];
          expect(latestGatedOwn?.serviceTraffic?.length).toBeGreaterThan(0);
          for (const rivalRep of gatedReports.rivalPublicReports) {
            expect(rivalRep.serviceTraffic).toBeUndefined();
          }
        } finally {
          await gatedApp.close();
        }
      } finally {
        await app.close();
        await booted.persistence.close();
      }
    },
    60_000,
  );

  it(
    'P0-3 real-physics same-turn BuyAircraft -> PUT Cabin + Planned Base Amendment + Schedule -> rejected 422 rollback preserves prior accepted plan -> 1 Advance Week delivers exact tail',
    async () => {
      const mini = buildCompactRealPhysicsCatalogFixture();
      const persistence = await createPersistence({
        driver: 'pglite',
        pgliteDataDir: 'memory://',
      });
      await persistence.migrate();
      const app = buildServerApp({
        persistence,
        defaultCatalog: mini.loaded,
      });

      try {
        const createRes = await app.inject({
          method: 'POST',
          url: '/api/v1/worlds',
          payload: {
            seed: 'p03-real-physics-amend-01',
            name: 'P0-3 Real Physics Amend World',
            airlineName: 'Alpine Express',
            homeAirportId: mini.hubAId,
            difficulty: 'easy',
            startingCashCents: '500000000000',
            autosaveEnabled: false,
            clockMode: 'weekly',
          },
        });
        expect(createRes.statusCode, createRes.body).toBe(201);
        const world = WorldSummaryResponseSchema.parse(createRes.json());
        const worldId = world.worldId;
        const v = world.stateVersion;

        // Plan 1: Establish secondary base FRA
        const plan1Res = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/commands`,
          payload: {
            batch: {
              id: asBatchId('p03-open-fra'),
              commands: [
                {
                  id: asCommandId('p03-cmd-open-fra'),
                  worldId,
                  airlineId: PLAYER_AIRLINE_ID,
                  expectedVersion: v,
                  command: {
                    kind: 'EstablishBase',
                    airportId: asAirportId(mini.hubBId),
                  },
                },
              ],
            },
            expectedQueueRevision: 0,
          },
        });
        expect(plan1Res.statusCode).toBe(202);
        const r1 = SubmitCommandBatchResponseSchema.parse(plan1Res.json());

        // Plan 2: Initial BuyAircraft at home base LHR (no cabin refit, no schedule yet)
        const buyBatchId = asBatchId('p03-buy-jet');
        const plan2Res = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/commands`,
          payload: {
            batch: {
              id: buyBatchId,
              commands: [
                {
                  id: asCommandId('p03-cmd-buy'),
                  worldId,
                  airlineId: PLAYER_AIRLINE_ID,
                  expectedVersion: v,
                  command: {
                    kind: 'BuyAircraft',
                    ref: 'p03-jet',
                    typeId: mini.realAircraft.id,
                    baseId: asAirportId(mini.hubAId),
                  },
                },
              ],
            },
            expectedQueueRevision: r1.planQueueRevision,
          },
        });
        expect(plan2Res.statusCode).toBe(202);
        const r2 = SubmitCommandBatchResponseSchema.parse(plan2Res.json());

        // Amend Plan 2 in-place: move delivery base to FRA (planned base from Plan 1) + 2-class cabin + FRA<->AMS schedule
        const amendedBatch: CommandBatch = {
          id: buyBatchId,
          commands: [
            {
              id: asCommandId('p03-cmd-buy'),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: v,
              command: {
                kind: 'BuyAircraft',
                ref: 'p03-jet',
                typeId: mini.realAircraft.id,
                baseId: asAirportId(mini.hubBId),
              },
            },
            {
              id: asCommandId('p03-cmd-cabin'),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: v,
              command: {
                kind: 'ReconfigureAircraftCabin',
                aircraft: { batchRef: 'p03-jet' },
                cabinConfig: mini.twoClassCabin,
              },
            },
            {
              id: asCommandId('p03-cmd-svc-out'),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: v,
              command: {
                kind: 'UpsertService',
                serviceId: asServiceId('SVC_FRA_AMS'),
                originId: asAirportId(mini.hubBId),
                destinationId: asAirportId(mini.destCId),
                fareCents: 21_000,
              },
            },
            {
              id: asCommandId('p03-cmd-svc-ret'),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: v,
              command: {
                kind: 'UpsertService',
                serviceId: asServiceId('SVC_AMS_FRA'),
                originId: asAirportId(mini.destCId),
                destinationId: asAirportId(mini.hubBId),
                fareCents: 21_000,
              },
            },
            {
              id: asCommandId('p03-cmd-sched'),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: v,
              command: {
                kind: 'SetAircraftSchedule',
                aircraft: { batchRef: 'p03-jet' },
                revision: {
                  revisionId: asRevisionId('REV_P03_FRA'),
                  effectiveFromMinute: asSimMinute(0),
                  rotations: [
                    {
                      rotationId: asRotationId('ROT_P03_MON'),
                      aircraft: { batchRef: 'p03-jet' },
                      departureMinuteOfWeek: 480,
                      legs: [
                        {
                          legId: 'L1',
                          serviceId: asServiceId('SVC_FRA_AMS'),
                          dwellAfterArrivalMinutes: 60,
                        },
                        {
                          legId: 'L2',
                          serviceId: asServiceId('SVC_AMS_FRA'),
                          dwellAfterArrivalMinutes: 60,
                        },
                      ],
                    },
                  ],
                },
              },
            },
          ],
        };

        const amendRes = await app.inject({
          method: 'PUT',
          url: `/api/v1/worlds/${worldId}/commands/${buyBatchId}`,
          payload: {
            expectedWorldVersion: v,
            expectedQueueRevision: r2.planQueueRevision,
            expectedPlanRevision: r2.planRevision,
            batch: amendedBatch,
          },
        });
        expect(amendRes.statusCode, amendRes.body).toBe(200);
        const amended = AmendCommandBatchResponseSchema.parse(amendRes.json());
        expect(amended.planRevision).toBe(2);

        // Attempt a rejected amendment: changing BuyAircraft.baseId back to LHR while attached rotation starts at FRA!
        const badBaseAmendRes = await app.inject({
          method: 'PUT',
          url: `/api/v1/worlds/${worldId}/commands/${buyBatchId}`,
          payload: {
            expectedWorldVersion: v,
            expectedQueueRevision: amended.planQueueRevision,
            expectedPlanRevision: amended.planRevision,
            batch: {
              ...amendedBatch,
              commands: amendedBatch.commands.map((env) =>
                env.command.kind === 'BuyAircraft'
                  ? {
                      ...env,
                      command: {
                        ...env.command,
                        baseId: asAirportId(mini.hubAId),
                      },
                    }
                  : env,
              ),
            },
          },
        });
        expect(badBaseAmendRes.statusCode).toBe(422);
        const badErr = ApiErrorEnvelopeSchema.parse(badBaseAmendRes.json());
        expect(badErr.error.code).toBeTruthy();

        // Attempt a second rejected amendment: invalid cabin exceeding exit limit
        const badCabinAmendRes = await app.inject({
          method: 'PUT',
          url: `/api/v1/worlds/${worldId}/commands/${buyBatchId}`,
          payload: {
            expectedWorldVersion: v,
            expectedQueueRevision: amended.planQueueRevision,
            expectedPlanRevision: amended.planRevision,
            batch: {
              ...amendedBatch,
              commands: amendedBatch.commands.map((env) =>
                env.command.kind === 'ReconfigureAircraftCabin'
                  ? {
                      ...env,
                      command: {
                        ...env.command,
                        cabinConfig: {
                          sections: [
                            {
                              seatClassId: 'slimline_economy',
                              seats: 999,
                              abreast: 6,
                            },
                          ],
                        },
                      },
                    }
                  : env,
              ),
            },
          },
        });
        expect(badCabinAmendRes.statusCode).toBe(422);

        // Verify prior accepted plan (FRA base, 2-class cabin, FRA<->AMS schedule, planRevision=2) is 100% intact!
        const projAfterReject = PlanProjectionResponseSchema.parse(
          (
            await app.inject({
              method: 'GET',
              url: `/api/v1/worlds/${worldId}/plan-projection`,
            })
          ).json(),
        );
        expect(projAfterReject.planQueueRevision).toBe(amended.planQueueRevision);
        const projectedTail = projAfterReject.plannedFleet.find(
          (pf) => pf.planId === buyBatchId && pf.batchRef === 'p03-jet',
        );
        expect(projectedTail?.plannedBaseId).toBe(mini.hubBId);
        expect(projectedTail?.configuredSeats).toBe(
          getAircraftConfiguredSeats(mini.realAircraft, mini.twoClassCabin),
        );

        // Advance 1 week -> verify atomic execution & (planId, batchRef) resolution to delivered tail!
        const advRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/advance`,
          payload: {
            weeks: 1,
            expectedVersion: v,
            idempotencyKey: 'p03-adv-w1',
          },
        });
        expect(advRes.statusCode).toBe(202);
        const advJob = AdvanceWorldResponseSchema.parse(advRes.json());
        const done = await pollJobUntilDone(app, worldId, advJob.jobId);
        expect(done.status).toBe('SUCCEEDED');

        const summaryAfter = WorldSummaryResponseSchema.parse(
          (await app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}` })).json(),
        );
        const applied = summaryAfter.recentBatches.find((b) => b.batchId === buyBatchId);
        expect(applied?.status).toBe('APPLIED');
        const resolvedId = (
          applied?.outcome as { resolvedAircraftRefs?: Record<string, string> } | undefined
        )?.resolvedAircraftRefs?.['p03-jet'];
        expect(typeof resolvedId).toBe('string');

        const fleetAfter = GetFleetResponseSchema.parse(
          (
            await app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}/fleet?scope=own` })
          ).json(),
        );
        const deliveredTail = fleetAfter.fleet.find((ac) => ac.id === resolvedId);
        expect(deliveredTail).toBeDefined();
        expect(deliveredTail?.maintenanceBaseId).toBe(mini.hubBId);
        expect(deliveredTail?.configuredSeats).toBe(
          getAircraftConfiguredSeats(mini.realAircraft, mini.twoClassCabin),
        );
        expect(deliveredTail?.activeRevision?.rotations.length).toBe(1);
      } finally {
        await app.close();
        await persistence.close();
      }
    },
    45_000,
  );

  it(
    'supports P1-1.5 joint multi-plan POST /forecast (amendBatches + trailing batch) for shared OD recapture, combined 15m slot limits, queue_order service dependencies, and actor/duplicate guards',
    async () => {
      const mvp = loadCatalogFixture(resolveMvp100CatalogFixturePath());
      // Construct a tight-slot test airport copy (movementsPer15Minutes = 2) on home hub so 3 simultaneous departures collide jointly
      const origHub = mvp.bundle.airports.find((a) => a.id === 'APT_WST') ?? mvp.bundle.airports[0];
      const destApt = mvp.bundle.airports.find((a) => a.id === 'APT_PAC') ?? mvp.bundle.airports[1];
      const acType =
        mvp.bundle.aircraftTypes.find((t) => t.id === 'AC_NB_180') ?? mvp.bundle.aircraftTypes[0];
      if (!origHub || !destApt || !acType) {
        throw new Error('Expected APT_WST, APT_PAC, and AC_NB_180 in MVP-100 catalog');
      }

      const tightBundle: CatalogBundle = {
        ...mvp.bundle,
        catalogId: asCatalogId('cat-mvp-100-tight-slot-v1'),
        airports: mvp.bundle.airports.map((a) =>
          a.id === origHub.id
            ? { ...a, movementsPerHour: 8, movementsPer15Minutes: 2 }
            : a,
        ),
      };
      const tightCatalog: LoadedCatalogFixture = {
        bundle: tightBundle,
        contentHash: sha256Hex(JSON.stringify(tightBundle)),
      };

      const persistence = await createPersistence({
        driver: 'pglite',
        pgliteDataDir: 'memory://',
      });
      await persistence.migrate();
      const app = buildServerApp({
        persistence,
        defaultCatalog: tightCatalog,
      });

      try {
        const createRes = await app.inject({
          method: 'POST',
          url: '/api/v1/worlds',
          payload: {
            seed: 'p115-multiplan-forecast-01',
            name: 'Multi-Plan Forecast World',
            airlineName: 'Stagger Air',
            homeAirportId: origHub.id,
            difficulty: 'easy',
            startingCashCents: '50000000000',
            autosaveEnabled: false,
            clockMode: 'weekly',
          },
        });
        expect(createRes.statusCode).toBe(201);
        const created = WorldSummaryResponseSchema.parse(createRes.json());
        const worldId = created.worldId;

        // Buy 1 committed aircraft and advance to Week 1 so we have 1 committed tail + 2 pending BuyAircraft plans
        const buyCommittedRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/commands`,
          payload: {
            batch: {
              id: asBatchId('buy-committed-w0'),
              commands: [
                {
                  id: asCommandId('cmd-buy-committed-w0'),
                  worldId,
                  airlineId: PLAYER_AIRLINE_ID,
                  expectedVersion: created.stateVersion,
                  command: {
                    kind: 'BuyAircraft',
                    ref: 'committed-ref',
                    typeId: acType.id,
                    baseId: origHub.id,
                  },
                },
              ],
            },
          },
        });
        expect(buyCommittedRes.statusCode).toBe(202);

        const adv0 = AdvanceWorldResponseSchema.parse(
          (
            await app.inject({
              method: 'POST',
              url: `/api/v1/worlds/${worldId}/advance`,
              payload: {
                expectedVersion: created.stateVersion,
                idempotencyKey: 'p115-adv-w0',
              },
            })
          ).json(),
        );
        expect((await pollJobUntilDone(app, worldId, adv0.jobId)).status).toBe('SUCCEEDED');

        const fleetW1 = GetFleetResponseSchema.parse(
          (await app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}/fleet` })).json(),
        );
        const committedTail = fleetW1.fleet[0];
        if (!committedTail) throw new Error('Expected committed tail after Week 1 advance');
        const v = fleetW1.stateVersion;
        const nextBoundary = fleetW1.nextBoundaryMinute;

        // Queue two separate pending BuyAircraft plans in Week 1 (queueOrder 0 and 1)
        const plan1Id = asBatchId('pending-buy-plan-1');
        const plan2Id = asBatchId('pending-buy-plan-2');
        for (const [bId, ref] of [
          [plan1Id, 'buy-1'],
          [plan2Id, 'buy-2'],
        ] as const) {
          const r = await app.inject({
            method: 'POST',
            url: `/api/v1/worlds/${worldId}/commands`,
            payload: {
              batch: {
                id: bId,
                commands: [
                  {
                    id: asCommandId(`cmd-${ref}`),
                    worldId,
                    airlineId: PLAYER_AIRLINE_ID,
                    expectedVersion: v,
                    command: {
                      kind: 'BuyAircraft',
                      ref,
                      typeId: acType.id,
                      baseId: origHub.id,
                    },
                  },
                ],
              },
            },
          });
          expect(r.statusCode).toBe(202);
        }

        // Also enqueue a rival pending batch to verify actor isolation on amendBatches
        const rival = created.rivals[0];
        if (!rival) throw new Error('Expected at least 1 rival');
        const rivalBatchId = asBatchId('rival-hidden-pending');
        await persistence.worlds.enqueueCommandBatch({
          id: rivalBatchId,
          commands: [
            {
              id: asCommandId('cmd-rival-hidden'),
              worldId,
              airlineId: rival.id,
              expectedVersion: v,
              command: {
                kind: 'UpsertService',
                serviceId: asServiceId('SVC_RIVAL_PRIV'),
                originId: rival.homeAirportId,
                destinationId: destApt.id,
                fareCents: 15_000,
              },
            },
          ],
        });

        // 1. Validation & security guards on POST /forecast
        const emptyFc = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/forecast`,
          payload: {},
        });
        expect(emptyFc.statusCode).toBe(400);

        const dupFc = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/forecast`,
          payload: {
            amendBatches: [
              {
                batchId: plan1Id,
                batch: {
                  id: plan1Id,
                  commands: [
                    {
                      id: asCommandId('cmd-buy-1'),
                      worldId,
                      airlineId: PLAYER_AIRLINE_ID,
                      expectedVersion: v,
                      command: { kind: 'BuyAircraft', ref: 'buy-1', typeId: acType.id, baseId: origHub.id },
                    },
                  ],
                },
              },
              {
                batchId: plan1Id,
                batch: {
                  id: plan1Id,
                  commands: [
                    {
                      id: asCommandId('cmd-buy-1b'),
                      worldId,
                      airlineId: PLAYER_AIRLINE_ID,
                      expectedVersion: v,
                      command: { kind: 'BuyAircraft', ref: 'buy-1', typeId: acType.id, baseId: origHub.id },
                    },
                  ],
                },
              },
            ],
          },
        });
        expect(dupFc.statusCode).toBe(400);

        const rivalTargetFc = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/forecast`,
          payload: {
            amendBatches: [
              {
                batchId: rivalBatchId,
                batch: {
                  id: rivalBatchId,
                  commands: [
                    {
                      id: asCommandId('cmd-probe-rival'),
                      worldId,
                      airlineId: PLAYER_AIRLINE_ID,
                      expectedVersion: v,
                      command: {
                        kind: 'UpsertService',
                        serviceId: asServiceId('SVC_PROBE'),
                        originId: origHub.id,
                        destinationId: destApt.id,
                        fareCents: 15_000,
                      },
                    },
                  ],
                },
              },
            ],
          },
        });
        expect(rivalTargetFc.statusCode).toBe(404);

        const makeServiceCmds = (tag: string) => [
          {
            id: asCommandId(`cmd-${tag}-svc-out`),
            worldId,
            airlineId: PLAYER_AIRLINE_ID,
            expectedVersion: v,
            command: {
              kind: 'UpsertService' as const,
              serviceId: asServiceId('SVC_WST_PAC'),
              originId: origHub.id,
              destinationId: destApt.id,
              fareCents: 18_000,
            },
          },
          {
            id: asCommandId(`cmd-${tag}-svc-ret`),
            worldId,
            airlineId: PLAYER_AIRLINE_ID,
            expectedVersion: v,
            command: {
              kind: 'UpsertService' as const,
              serviceId: asServiceId('SVC_PAC_WST'),
              originId: destApt.id,
              destinationId: origHub.id,
              fareCents: 18_000,
            },
          },
        ];

        const makePendingPlanSchedule = (
          bId: ReturnType<typeof asBatchId>,
          ref: string,
          depMin: number,
          includeServices: boolean,
        ): CommandBatch => ({
          id: bId,
          commands: [
            {
              id: asCommandId(`cmd-${ref}`),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: v,
              command: {
                kind: 'BuyAircraft',
                ref,
                typeId: acType.id,
                baseId: origHub.id,
              },
            },
            ...(includeServices ? makeServiceCmds(ref) : []),
            {
              id: asCommandId(`cmd-sched-${ref}`),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: v,
              command: {
                kind: 'SetAircraftSchedule',
                aircraft: { batchRef: ref },
                revision: {
                  revisionId: asRevisionId(`rev-${ref}`),
                  effectiveFromMinute: nextBoundary,
                  rotations: [
                    {
                      rotationId: asRotationId(`rot-${ref}-d1`),
                      aircraft: { batchRef: ref },
                      departureMinuteOfWeek: depMin,
                      legs: [
                        {
                          legId: 'L1',
                          serviceId: asServiceId('SVC_WST_PAC'),
                          dwellAfterArrivalMinutes: acType.turnaroundMinutes,
                        },
                        {
                          legId: 'L2',
                          serviceId: asServiceId('SVC_PAC_WST'),
                          dwellAfterArrivalMinutes: acType.turnaroundMinutes,
                        },
                      ],
                    },
                  ],
                },
              },
            },
          ],
        });

        const makeCommittedScheduleBatch = (depMin: number): CommandBatch => ({
          id: asBatchId('trailing-committed-sched'),
          commands: [
            ...makeServiceCmds('committed'),
            {
              id: asCommandId('cmd-sched-committed'),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: v,
              command: {
                kind: 'SetAircraftSchedule',
                aircraft: { aircraftId: committedTail.id },
                revision: {
                  revisionId: asRevisionId('rev-committed-1'),
                  effectiveFromMinute: nextBoundary,
                  rotations: [
                    {
                      rotationId: asRotationId('rot-committed-d1'),
                      aircraft: { aircraftId: committedTail.id },
                      departureMinuteOfWeek: depMin,
                      legs: [
                        {
                          legId: 'L1',
                          serviceId: asServiceId('SVC_WST_PAC'),
                          dwellAfterArrivalMinutes: acType.turnaroundMinutes,
                        },
                        {
                          legId: 'L2',
                          serviceId: asServiceId('SVC_PAC_WST'),
                          dwellAfterArrivalMinutes: acType.turnaroundMinutes,
                        },
                      ],
                    },
                  ],
                },
              },
            },
          ],
        });

        // 2. Missing UpsertService in early queue_order plan_1 fails cleanly with UNKNOWN_SERVICE
        const missingSvcFc = ForecastResponseSchema.parse(
          (
            await app.inject({
              method: 'POST',
              url: `/api/v1/worlds/${worldId}/forecast`,
              payload: {
                amendBatches: [
                  { batchId: plan1Id, batch: makePendingPlanSchedule(plan1Id, 'buy-1', 480, false) },
                ],
                batch: makeCommittedScheduleBatch(1920),
              },
            })
          ).json(),
        );
        expect(missingSvcFc.valid).toBe(false);
        expect(missingSvcFc.conflicts[0]?.details?.reason).toBe('UNKNOWN_SERVICE');

        // 3. Combined 15-minute slot collision across 3 planes departing at minute 480 (movementsPer15Minutes = 2)
        const slotCollisionFc = ForecastResponseSchema.parse(
          (
            await app.inject({
              method: 'POST',
              url: `/api/v1/worlds/${worldId}/forecast`,
              payload: {
                amendBatches: [
                  { batchId: plan1Id, batch: makePendingPlanSchedule(plan1Id, 'buy-1', 480, true) },
                  { batchId: plan2Id, batch: makePendingPlanSchedule(plan2Id, 'buy-2', 485, true) },
                ],
                batch: makeCommittedScheduleBatch(490),
              },
            })
          ).json(),
        );
        expect(slotCollisionFc.valid).toBe(false);
        expect(slotCollisionFc.conflicts[0]?.code).toBe('SLOT_LIMIT');

        // 4. Staggered days (Mon 480, Wed 3360, Fri 6240) pass jointly and return all 6 occurrences across the 3 planes
        const staggeredJointFc = ForecastResponseSchema.parse(
          (
            await app.inject({
              method: 'POST',
              url: `/api/v1/worlds/${worldId}/forecast`,
              payload: {
                amendBatches: [
                  { batchId: plan1Id, batch: makePendingPlanSchedule(plan1Id, 'buy-1', 480, true) },
                  { batchId: plan2Id, batch: makePendingPlanSchedule(plan2Id, 'buy-2', 3360, true) },
                ],
                batch: makeCommittedScheduleBatch(6240),
              },
            })
          ).json(),
        );
        expect(staggeredJointFc.valid).toBe(true);
        expect(staggeredJointFc.occurrences).toHaveLength(6);
        const distinctForecastAircraft = new Set(
          staggeredJointFc.occurrences.map((o) => o.aircraftId),
        );
        expect(distinctForecastAircraft.size).toBe(3);
      } finally {
        await app.close();
        await persistence.close();
      }
    },
    45_000,
  );

  it(
    'ADR 0013: projects queued UpsertFlightLine via GET /plan-projection, persists across advance & export/import, and removes via DeleteFlightLine',
    async () => {
      const fixture = loadCatalogFixture(resolveMvp100CatalogFixturePath());
      const persistence = await createPersistence({
        driver: 'pglite',
        pgliteDataDir: 'memory://',
      });
      await persistence.migrate();
      const app = buildServerApp({
        persistence,
        defaultCatalog: fixture,
      });
      try {
        const homeA = fixture.bundle.airports[0];
        const destB = fixture.bundle.airports[1];
        const acType = fixture.bundle.aircraftTypes[0];
        if (!homeA || !destB || !acType) {
          throw new Error('Expected at least 2 airports and 1 aircraft type in fixture');
        }

        const createRes = await app.inject({
          method: 'POST',
          url: '/api/v1/worlds',
          payload: {
            name: 'ADR 0013 Flight Line World',
            seed: '7713',
            airlineName: 'FlightLine Air',
            homeAirportId: homeA.id,
            difficulty: 'easy',
            autosaveEnabled: false,
            clockMode: 'weekly',
          },
        });
        expect(createRes.statusCode).toBe(201);
        const created = WorldSummaryResponseSchema.parse(createRes.json());
        const worldId = created.worldId;

        const batchId = asBatchId('BAT_FL_CREATE');
        const flId = asFlightLineId('FL_01');
        const svcOut = asServiceId('SVC_FL01_OUT');
        const svcIn = asServiceId('SVC_FL01_IN');

        const submitRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/commands`,
          payload: {
            batch: {
              id: batchId,
              commands: [
                {
                  id: asCommandId('CMD_FL_SVC_OUT'),
                  worldId,
                  airlineId: PLAYER_AIRLINE_ID,
                  expectedVersion: created.stateVersion,
                  command: {
                    kind: 'UpsertService',
                    serviceId: svcOut,
                    originId: homeA.id,
                    destinationId: destB.id,
                    fareCents: 22_000,
                  },
                },
                {
                  id: asCommandId('CMD_FL_SVC_IN'),
                  worldId,
                  airlineId: PLAYER_AIRLINE_ID,
                  expectedVersion: created.stateVersion,
                  command: {
                    kind: 'UpsertService',
                    serviceId: svcIn,
                    originId: destB.id,
                    destinationId: homeA.id,
                    fareCents: 22_500,
                  },
                },
                {
                  id: asCommandId('CMD_FL_UPSERT'),
                  worldId,
                  airlineId: PLAYER_AIRLINE_ID,
                  expectedVersion: created.stateVersion,
                  command: {
                    kind: 'UpsertFlightLine',
                    flightLine: {
                      id: flId,
                      flightNumberPrefix: 'FA100',
                      legFlightNumbers: ['FA101', 'FA102'],
                      baseId: homeA.id,
                      stopAirportIds: [homeA.id, destB.id],
                      aircraftTypeId: acType.id,
                      timeReference: 'base_local',
                      departureMinute: 480,
                      legDwellMinutes: [acType.turnaroundMinutes, acType.turnaroundMinutes],
                      activeWeekdays: [0, 2, 4],
                      legServiceIds: [svcOut, svcIn],
                      throughDraftFares: [],
                    },
                  },
                },
              ],
            },
          },
        });
        expect(submitRes.statusCode).toBe(202);
        SubmitCommandBatchResponseSchema.parse(submitRes.json());

        // Same-turn GET /plan-projection exposes plannedFlightLines
        const projRes = await app.inject({
          method: 'GET',
          url: `/api/v1/worlds/${worldId}/plan-projection`,
        });
        expect(projRes.statusCode).toBe(200);
        const proj = PlanProjectionResponseSchema.parse(projRes.json());
        expect(proj.plannedFlightLines).toHaveLength(1);
        expect(proj.plannedFlightLines?.[0]?.id).toBe(flId);
        expect(proj.plannedFlightLines?.[0]?.activeWeekdays).toEqual([0, 2, 4]);

        // Advance 1 week commits the Flight Line into GET /routes?scope=own
        const advRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/advance`,
          payload: { expectedVersion: created.stateVersion, idempotencyKey: 'adr0013-adv-1' },
        });
        expect(advRes.statusCode).toBe(202);
        const adv = AdvanceWorldResponseSchema.parse(advRes.json());
        const job = await pollJobUntilDone(app, worldId, adv.jobId);
        expect(job.status).toBe('SUCCEEDED');

        const routesRes = await app.inject({
          method: 'GET',
          url: `/api/v1/worlds/${worldId}/routes?scope=own`,
        });
        expect(routesRes.statusCode).toBe(200);
        const routes = ListRoutesResponseSchema.parse(routesRes.json());
        expect(routes.flightLines).toHaveLength(1);
        expect(routes.flightLines?.[0]?.id).toBe(flId);

        // Save export -> import round-trip preserves Flight Line
        const exportRes = await app.inject({
          method: 'GET',
          url: `/api/v1/worlds/${worldId}/export`,
        });
        expect(exportRes.statusCode).toBe(200);
        const bundle = exportRes.json();

        const importRes = await app.inject({
          method: 'POST',
          url: '/api/v1/worlds/import',
          payload: bundle,
        });
        expect(importRes.statusCode).toBe(201);
        const imported = WorldSummaryResponseSchema.parse(importRes.json());
        const importedRoutes = ListRoutesResponseSchema.parse(
          (
            await app.inject({
              method: 'GET',
              url: `/api/v1/worlds/${imported.worldId}/routes?scope=own`,
            })
          ).json(),
        );
        expect(importedRoutes.flightLines).toHaveLength(1);
        expect(importedRoutes.flightLines?.[0]?.id).toBe(flId);

        // DeleteFlightLine removes it cleanly
        const delRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${imported.worldId}/commands`,
          payload: {
            batch: {
              id: asBatchId('BAT_FL_DELETE'),
              commands: [
                {
                  id: asCommandId('CMD_FL_DELETE'),
                  worldId: imported.worldId,
                  airlineId: PLAYER_AIRLINE_ID,
                  expectedVersion: imported.stateVersion,
                  command: {
                    kind: 'DeleteFlightLine',
                    flightLineId: flId,
                  },
                },
              ],
            },
          },
        });
        expect(delRes.statusCode).toBe(202);

        const projAfterDel = PlanProjectionResponseSchema.parse(
          (
            await app.inject({
              method: 'GET',
              url: `/api/v1/worlds/${imported.worldId}/plan-projection`,
            })
          ).json(),
        );
        expect(projAfterDel.plannedFlightLines).toEqual([]);
      } finally {
        await app.close();
        await persistence.close();
      }
    },
    45_000,
  );
});
