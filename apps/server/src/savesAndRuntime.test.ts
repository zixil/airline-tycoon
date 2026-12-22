import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AdvanceWorldResponseSchema,
  ApiErrorEnvelopeSchema,
  CreateWorldSaveResponseSchema,
  DeleteWorldSaveResponseSchema,
  GetJobResponseSchema,
  GetReportsResponseSchema,
  ListSavesResponseSchema,
  MINUTES_PER_WEEK,
  SubmitCommandBatchResponseSchema,
  SystemExitResponseSchema,
  SystemRuntimeResponseSchema,
  UpdateWorldSettingsResponseSchema,
  WorldSummaryResponseSchema,
  asAircraftTypeId,
  asAirportId,
  asBatchId,
  asCommandId,
  asJobId,
  asRevisionId,
  asRotationId,
  asServiceId,
  type CommandBatch,
  type WorldId,
} from '@airline-tycoon/shared';
import {
  createPersistence,
  loadCatalogFixture,
  resolveMvp100CatalogFixturePath,
  resolvePgliteLockPath,
} from '@airline-tycoon/database';
import {
  PLAYER_AIRLINE_ID,
  bootServerPersistence,
  buildServerApp,
  createIdempotentServerShutdown,
  getServerWorldService,
  recoverAuthoritativeWorldState,
  resolveDeploymentModeFromEnv,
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
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/worlds/${worldId}/jobs/${jobId}`,
    });
    expect(res.statusCode).toBe(200);
    const parsed = GetJobResponseSchema.parse(res.json());
    if (parsed.status === 'SUCCEEDED' || parsed.status === 'FAILED') {
      return parsed;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out polling job ${jobId}`);
}

function buildSetupBatch(
  worldId: WorldId,
  batchId: string,
  originId: string,
  destinationId: string,
  expectedVersion: number,
): CommandBatch {
  return {
    id: asBatchId(batchId),
    commands: [
      {
        id: asCommandId(`${batchId}-buy`),
        worldId,
        airlineId: PLAYER_AIRLINE_ID,
        expectedVersion,
        command: {
          kind: 'BuyAircraft',
          ref: 'jet1',
          typeId: asAircraftTypeId('AC_NB_180'),
          baseId: asAirportId(originId),
        },
      },
      {
        id: asCommandId(`${batchId}-svc-out`),
        worldId,
        airlineId: PLAYER_AIRLINE_ID,
        expectedVersion,
        command: {
          kind: 'UpsertService',
          serviceId: asServiceId('SVC_P2_OUT'),
          originId: asAirportId(originId),
          destinationId: asAirportId(destinationId),
          fareCents: 29_000,
        },
      },
      {
        id: asCommandId(`${batchId}-svc-ret`),
        worldId,
        airlineId: PLAYER_AIRLINE_ID,
        expectedVersion,
        command: {
          kind: 'UpsertService',
          serviceId: asServiceId('SVC_P2_RET'),
          originId: asAirportId(destinationId),
          destinationId: asAirportId(originId),
          fareCents: 29_000,
        },
      },
      {
        id: asCommandId(`${batchId}-sched`),
        worldId,
        airlineId: PLAYER_AIRLINE_ID,
        expectedVersion,
        command: {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'jet1' },
          revision: {
            revisionId: asRevisionId('REV_P2_1'),
            effectiveFromMinute: 0,
            rotations: [
              {
                rotationId: asRotationId('ROT_P2_MON'),
                aircraft: { batchRef: 'jet1' },
                departureMinuteOfWeek: 480,
                legs: [
                  { legId: 'L1', serviceId: asServiceId('SVC_P2_OUT'), dwellAfterArrivalMinutes: 75 },
                  { legId: 'L2', serviceId: asServiceId('SVC_P2_RET'), dwellAfterArrivalMinutes: 75 },
                ],
              },
            ],
          },
        },
      },
    ],
  };
}

describe('Post-M5 Pass 2: Compact Defaults, Save/Load Slots, Rolling Autosaves & Runtime/Exit API', () => {
  it('defaults new playable worlds to pruneCompletedBookings=true, coalesceEpochManifests=true, autosaveEnabled=true', async () => {
    const persistence = await createPersistence({
      driver: 'pglite',
      pgliteDataDir: 'memory://',
    });
    await persistence.migrate();
    const app = buildServerApp({
      persistence,
      defaultCatalog: loadCatalogFixture(resolveMvp100CatalogFixturePath()),
    });

    try {
      const catRes = await app.inject({ method: 'GET', url: '/api/v1/catalog/default' });
      const homeId =
        catRes
          .json<{ airports: { id: string; runwayCount: number; movementsPerHour: number }[] }>()
          .airports.find((a) => a.runwayCount > 0 && a.movementsPerHour > 0)?.id ?? 'APT_001';

      // Default playable world creation
      const resDefault = await app.inject({
        method: 'POST',
        url: '/api/v1/worlds',
        payload: {
          seed: 'compact-defaults-seed',
          name: 'Compact Carrier',
          homeAirportId: homeId,
        },
      });
      expect(resDefault.statusCode).toBe(201);
      const defaultSummary = WorldSummaryResponseSchema.parse(resDefault.json());
      expect(defaultSummary.settings.pruneCompletedBookings).toBe(true);
      expect(defaultSummary.settings.coalesceEpochManifests).toBe(true);
      expect(defaultSummary.settings.clockMode).toBe('realtime');
      expect(defaultSummary.clock).toEqual({
        paused: true,
        speed: 1,
        simMinute: 0,
        stateVersion: 0,
      });
      expect(defaultSummary.autosaveEnabled).toBe(true);
      expect(defaultSummary.lastManualSaveVersion).toBeNull();

      const recoveredDefault = await recoverAuthoritativeWorldState({
        repo: persistence.worlds,
        worldId: defaultSummary.worldId,
      });
      expect(recoveredDefault.state.settings.pruneCompletedBookings).toBe(true);
      expect(recoveredDefault.state.settings.coalesceEpochManifests).toBe(true);

      // Explicit override remains honored
      const resOverride = await app.inject({
        method: 'POST',
        url: '/api/v1/worlds',
        payload: {
          seed: 'compact-override-seed',
          name: 'Legacy Flags Carrier',
          homeAirportId: homeId,
          pruneCompletedBookings: false,
          coalesceEpochManifests: false,
          autosaveEnabled: false,
        },
      });
      expect(resOverride.statusCode).toBe(201);
      const overrideSummary = WorldSummaryResponseSchema.parse(resOverride.json());
      expect(overrideSummary.settings.pruneCompletedBookings).toBe(false);
      expect(overrideSummary.settings.coalesceEpochManifests).toBe(false);
      expect(overrideSummary.autosaveEnabled).toBe(false);
    } finally {
      await app.close();
      await persistence.close();
    }
  });

  it(
    'supports manual save/overwrite validation, rolling 3-week autosave pruning, and ACID rewind without ghost reports',
    async () => {
      const sandbox = makeTempDir('airline-tycoon-p2-saves-');
      const dataDir = path.join(sandbox, 'pgdata');
      const booted = await bootServerPersistence({
        config: { driver: 'pglite', pgliteDataDir: dataDir },
      });
      const app = buildServerApp({
        persistence: booted.persistence,
        shadowVault: booted.shadowVault,
        defaultCatalog: loadCatalogFixture(resolveMvp100CatalogFixturePath()),
      });

      try {
        const catRes = await app.inject({ method: 'GET', url: '/api/v1/catalog/default' });
        const airports = catRes
          .json<{
            airports: {
              id: string;
              runwayCount: number;
              movementsPerHour: number;
              longestRunwayMeters: number;
            }[];
          }>()
          .airports.filter(
            (a) => a.runwayCount > 0 && a.movementsPerHour > 0 && a.longestRunwayMeters >= 2_500,
          );
        const homeId = airports[0]?.id ?? 'APT_001';
        const destId = airports[1]?.id ?? 'APT_002';

        // Create primary world and a secondary world (for cross-world overwrite rejection check)
        const createRes = await app.inject({
          method: 'POST',
          url: '/api/v1/worlds',
          payload: {
            seed: 'p2-saves-campaign-seed',
            name: 'Skyline Holdings',
            homeAirportId: homeId,
            difficulty: 'normal',
            clockMode: 'weekly',
          },
        });
        expect(createRes.statusCode).toBe(201);
        const worldId = WorldSummaryResponseSchema.parse(createRes.json()).worldId;

        const otherWorldRes = await app.inject({
          method: 'POST',
          url: '/api/v1/worlds',
          payload: {
            seed: 'p2-other-world-seed',
            name: 'Other Carrier',
            homeAirportId: homeId,
          },
        });
        expect(otherWorldRes.statusCode).toBe(201);
        const otherWorldId = WorldSummaryResponseSchema.parse(otherWorldRes.json()).worldId;

        const otherSaveRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${otherWorldId}/saves`,
          payload: { name: 'Other World Manual Slot' },
        });
        expect(otherSaveRes.statusCode).toBe(201);
        const otherWorldSaveId = CreateWorldSaveResponseSchema.parse(otherSaveRes.json()).save.saveId;

        // Setup player route & advance Week 0 -> Week 1
        const cmdRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/commands`,
          payload: buildSetupBatch(worldId, 'b-p2-w0', homeId, destId, 0),
        });
        expect(cmdRes.statusCode).toBe(202);
        SubmitCommandBatchResponseSchema.parse(cmdRes.json());

        const advanceToVersion = async (expectedVersion: number) => {
          const advRes = await app.inject({
            method: 'POST',
            url: `/api/v1/worlds/${worldId}/advance`,
            payload: {
              expectedVersion,
              idempotencyKey: `adv-p2-v${String(expectedVersion)}-${String(Date.now())}`,
            },
          });
          expect(advRes.statusCode).toBe(202);
          const job = AdvanceWorldResponseSchema.parse(advRes.json());
          const done = await pollJobUntilDone(app, worldId, job.jobId);
          expect(done.status).toBe('SUCCEEDED');
          expect(done.committedVersion).toBe(expectedVersion + 1);
        };

        await advanceToVersion(0);

        const week1Recovered = await recoverAuthoritativeWorldState({
          repo: booted.persistence.worlds,
          worldId,
        });
        const week1Summary = WorldSummaryResponseSchema.parse(
          (await app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}` })).json(),
        );
        const week1Reports = GetReportsResponseSchema.parse(
          (await app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}/reports` })).json(),
        );
        const week1ReportWeeks = week1Reports.weeklyReports.map((r) => r.week);
        expect(week1ReportWeeks.length).toBeGreaterThanOrEqual(1);

        // Create Manual Save at Week 1
        const w1SaveRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/saves`,
          payload: { name: 'Week 1 Baseline' },
        });
        expect(w1SaveRes.statusCode).toBe(201);
        const w1ManualSave = CreateWorldSaveResponseSchema.parse(w1SaveRes.json());
        expect(w1ManualSave.save.slotKind).toBe('manual');
        expect(w1ManualSave.save.stateVersion).toBe(1);
        expect(w1ManualSave.save.stateHash).toBe(week1Recovered.stateHash);
        expect(w1ManualSave.lastManualSaveVersion).toBe(1);

        // Overwrite validation: rejecting autosave slot & cross-world slot, allowing same-world manual slot
        const worldSavesW1 = ListSavesResponseSchema.parse(
          (await app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}/saves` })).json(),
        ).saves;
        const w1Autosave = worldSavesW1.find((s) => s.slotKind === 'autosave');
        expect(w1Autosave).toBeDefined();

        const badOverwriteAuto = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/saves`,
          payload: { name: 'Should Fail Auto', overwriteSaveId: w1Autosave?.saveId },
        });
        expect(badOverwriteAuto.statusCode).toBe(422);
        expect(ApiErrorEnvelopeSchema.parse(badOverwriteAuto.json()).error.code).toBe('INVALID_INPUT');

        const badOverwriteCrossWorld = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/saves`,
          payload: { name: 'Should Fail Cross World', overwriteSaveId: otherWorldSaveId },
        });
        expect(badOverwriteCrossWorld.statusCode).toBe(422);

        const okOverwrite = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/saves`,
          payload: { name: 'Week 1 Baseline Renamed', overwriteSaveId: w1ManualSave.save.saveId },
        });
        expect(okOverwrite.statusCode).toBe(201);
        const overwritten = CreateWorldSaveResponseSchema.parse(okOverwrite.json());
        expect(overwritten.save.saveId).toBe(w1ManualSave.save.saveId);
        expect(overwritten.save.name).toBe('Week 1 Baseline Renamed');

        // Advance through Weeks 2, 3, 4, 5 -> verify rolling autosaves are pruned to latest 3 (Weeks 3, 4, 5)!
        await advanceToVersion(1);
        await advanceToVersion(2);
        await advanceToVersion(3);
        await advanceToVersion(4);

        const savesAtWeek5 = ListSavesResponseSchema.parse(
          (await app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}/saves` })).json(),
        ).saves;
        const autosavesAtWeek5 = savesAtWeek5.filter((s) => s.slotKind === 'autosave');
        expect(autosavesAtWeek5).toHaveLength(3);
        expect(autosavesAtWeek5.map((s) => s.weekNumber).sort((a, b) => a - b)).toEqual([3, 4, 5]);

        // Vault blobs on disk must also have pruned Week 1 & Week 2 autosaves (remaining: 3 autosaves + 1 manual on worldId + 1 manual on otherWorldId = 5)
        const diskSaveBlobs = await booted.shadowVault.listSaveBlobs();
        expect(diskSaveBlobs).toHaveLength(5);

        // Save a newer Week 5 Manual Save (lastManualSaveVersion becomes 5)
        const w5SaveRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/saves`,
          payload: { name: 'Week 5 Peak' },
        });
        expect(w5SaveRes.statusCode).toBe(201);
        const w5ManualSave = CreateWorldSaveResponseSchema.parse(w5SaveRes.json());
        expect(w5ManualSave.lastManualSaveVersion).toBe(5);

        const reportsAtWeek5 = GetReportsResponseSchema.parse(
          (await app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}/reports` })).json(),
        );
        expect(reportsAtWeek5.weeklyReports.length).toBeGreaterThan(week1ReportWeeks.length);

        // LOAD Week 1 Manual Save (Rewind Week 5 -> Week 1)!
        const loadRes = await app.inject({
          method: 'POST',
          url: `/api/v1/saves/${w1ManualSave.save.saveId}/load`,
        });
        expect(loadRes.statusCode).toBe(200);
        const rewoundSummary = WorldSummaryResponseSchema.parse(loadRes.json());
        expect(rewoundSummary.stateVersion).toBe(1);
        expect(rewoundSummary.simMinute).toBe(MINUTES_PER_WEEK);
        // Refinement #1: lastManualSaveVersion must equal the loaded slot's stateVersion (1), NOT 5!
        expect(rewoundSummary.lastManualSaveVersion).toBe(1);
        expect(rewoundSummary.player.cashCents).toBe(week1Summary.player.cashCents);
        expect(rewoundSummary.player.fleetCount).toBe(week1Summary.player.fleetCount);
        expect(rewoundSummary.player.activeServiceCount).toBe(
          week1Summary.player.activeServiceCount,
        );

        const rewoundRecovered = await recoverAuthoritativeWorldState({
          repo: booted.persistence.worlds,
          worldId,
        });
        expect(rewoundRecovered.stateHash).toBe(week1Recovered.stateHash);

        // Verify ZERO ghost Week 2..5 reports remain in GET /reports!
        const reportsAfterRewind = GetReportsResponseSchema.parse(
          (await app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}/reports` })).json(),
        );
        expect(reportsAfterRewind.weeklyReports.map((r) => r.week)).toEqual(week1ReportWeeks);

        // Newer Week 5 manual save must still remain listed in GET /api/v1/saves!
        const allSavesAfterRewind = ListSavesResponseSchema.parse(
          (await app.inject({ method: 'GET', url: '/api/v1/saves' })).json(),
        ).saves;
        expect(allSavesAfterRewind.some((s) => s.saveId === w5ManualSave.save.saveId)).toBe(true);

        // Disable autosave via PATCH /settings, then advance Week 1 -> Week 2 cleanly in WorldWorker
        const patchSettingsRes = await app.inject({
          method: 'PATCH',
          url: `/api/v1/worlds/${worldId}/settings`,
          payload: { autosaveEnabled: false },
        });
        expect(patchSettingsRes.statusCode).toBe(200);
        expect(UpdateWorldSettingsResponseSchema.parse(patchSettingsRes.json()).autosaveEnabled).toBe(
          false,
        );

        await advanceToVersion(1);
        const savesAfterDisabledAutosave = ListSavesResponseSchema.parse(
          (await app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}/saves` })).json(),
        ).saves;
        // Still the same 3 autosaves (no new Week 2 autosave created when autosaveEnabled=false)
        expect(savesAfterDisabledAutosave.filter((s) => s.slotKind === 'autosave')).toHaveLength(3);

        // Delete a save slot -> removes both SQL row and vault blob
        const delRes = await app.inject({
          method: 'DELETE',
          url: `/api/v1/saves/${w5ManualSave.save.saveId}`,
        });
        expect(delRes.statusCode).toBe(200);
        expect(DeleteWorldSaveResponseSchema.parse(delRes.json()).deleted).toBe(true);
        expect(await booted.shadowVault.readSaveBlob(w5ManualSave.save.saveId)).toBeNull();
      } finally {
        await app.close();
        await booted.persistence.close();
      }
    },
    180_000,
  );

  it('enforces deploymentMode, loopback origin, active-job 409 guard, and Vitest-safe shutdown on /api/v1/system/runtime & /exit', async () => {
    expect(resolveDeploymentModeFromEnv({})).toBe('local_singleplayer');
    expect(resolveDeploymentModeFromEnv({ DEPLOYMENT_MODE: 'online' })).toBe('online');

    // 1. Online mode forbids POST /api/v1/system/exit
    const onlinePersistence = await createPersistence({
      driver: 'pglite',
      pgliteDataDir: 'memory://',
    });
    await onlinePersistence.migrate();
    const onlineApp = buildServerApp({
      persistence: onlinePersistence,
      deploymentMode: 'online',
    });
    try {
      const runtimeRes = await onlineApp.inject({
        method: 'GET',
        url: '/api/v1/system/runtime',
      });
      expect(runtimeRes.statusCode).toBe(200);
      expect(SystemRuntimeResponseSchema.parse(runtimeRes.json())).toEqual({
        deploymentMode: 'online',
        recoveryNotice: null,
      });

      const exitRes = await onlineApp.inject({
        method: 'POST',
        url: '/api/v1/system/exit',
      });
      expect(exitRes.statusCode).toBe(403);
      expect(ApiErrorEnvelopeSchema.parse(exitRes.json()).error.code).toBe('FORBIDDEN');
    } finally {
      await onlineApp.close();
      await onlinePersistence.close();
    }

    // 2. Local singleplayer mode: non-loopback 403, active RUNNING job 409, loopback idle 200 + clean teardown
    const sandbox = makeTempDir('airline-tycoon-p2-exit-');
    const dataDir = path.join(sandbox, 'pgdata');
    const persistence = await createPersistence({
      driver: 'pglite',
      pgliteDataDir: dataDir,
    });
    await persistence.migrate();

    let exitResolved!: () => void;
    const exitTriggered = new Promise<void>((resolve) => {
      exitResolved = resolve;
    });
    const exitCalls: number[] = [];
    let shutdownRef: ((sig: string) => Promise<void>) | null = null;

    const app = buildServerApp({
      persistence,
      deploymentMode: 'local_singleplayer',
      exitBusyWaitMs: 30,
      onRequestExit: async () => {
        await shutdownRef?.('API_EXIT');
        exitResolved();
      },
    });
    shutdownRef = createIdempotentServerShutdown({
      app,
      persistence,
      worldService: getServerWorldService(app),
      log: () => {
        // Silent in test
      },
      exit: (code) => {
        exitCalls.push(code);
      },
    });

    const runtimeRes = await app.inject({
      method: 'GET',
      url: '/api/v1/system/runtime',
    });
    expect(runtimeRes.statusCode).toBe(200);
    expect(SystemRuntimeResponseSchema.parse(runtimeRes.json())).toEqual({
      deploymentMode: 'local_singleplayer',
      recoveryNotice: null,
    });

    // Non-loopback request must be rejected with 403 FORBIDDEN
    const nonLoopbackRes = await app.inject({
      method: 'POST',
      url: '/api/v1/system/exit',
      remoteAddress: '203.0.113.42',
    });
    expect(nonLoopbackRes.statusCode).toBe(403);
    expect(ApiErrorEnvelopeSchema.parse(nonLoopbackRes.json()).error.code).toBe('FORBIDDEN');

    // Active advance job -> 409 WORLD_BUSY
    const catRes = await app.inject({ method: 'GET', url: '/api/v1/catalog/default' });
    const homeId =
      catRes
        .json<{ airports: { id: string; runwayCount: number; movementsPerHour: number }[] }>()
        .airports.find((a) => a.runwayCount > 0 && a.movementsPerHour > 0)?.id ?? 'APT_001';
    const worldRes = await app.inject({
      method: 'POST',
      url: '/api/v1/worlds',
      payload: {
        seed: 'exit-busy-seed',
        name: 'Busy Airline',
        homeAirportId: homeId,
      },
    });
    const worldId = WorldSummaryResponseSchema.parse(worldRes.json()).worldId;

    const activeJobId = asJobId('job-exit-busy-guard');
    await persistence.worlds.createAdvanceJob({
      jobId: activeJobId,
      worldId,
      requestIdempotencyKey: 'req-exit-busy',
      expectedVersion: 0,
      fencingToken: 'fence-exit-busy',
      leaseUntil: new Date(Date.now() + 60_000),
    });
    await persistence.worlds.claimWorld({
      worldId,
      expectedVersion: 0,
      claimToken: 'fence-exit-busy',
    });

    const busyExitRes = await app.inject({
      method: 'POST',
      url: '/api/v1/system/exit',
      remoteAddress: '127.0.0.1',
    });
    expect(busyExitRes.statusCode).toBe(409);
    expect(ApiErrorEnvelopeSchema.parse(busyExitRes.json()).error.code).toBe('WORLD_BUSY');

    // Release active job -> loopback exit succeeds 200 and tears down cleanly without killing Vitest!
    await persistence.worlds.failAdvanceJob({
      worldId,
      jobId: activeJobId,
      claimToken: 'fence-exit-busy',
      error: { message: 'cleared for exit test' },
      markWorldFailed: false,
    });

    const lockPath = resolvePgliteLockPath(dataDir);
    expect(fs.existsSync(lockPath)).toBe(true);

    const okExitRes = await app.inject({
      method: 'POST',
      url: '/api/v1/system/exit',
      remoteAddress: '::1',
    });
    expect(okExitRes.statusCode).toBe(200);
    expect(SystemExitResponseSchema.parse(okExitRes.json())).toEqual({ status: 'exiting' });

    await exitTriggered;
    expect(exitCalls).toEqual([0]);
    expect(fs.existsSync(lockPath)).toBe(false);
  }, 60_000);
});
