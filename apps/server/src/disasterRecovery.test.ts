import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AdvanceWorldResponseSchema,
  CreateWorldSaveResponseSchema,
  GetJobResponseSchema,
  ListSavesResponseSchema,
  MINUTES_PER_WEEK,
  SubmitCommandBatchResponseSchema,
  WorldSummaryResponseSchema,
  asAircraftTypeId,
  asAirportId,
  asBatchId,
  asCommandId,
  asJobId,
  asRevisionId,
  asRotationId,
  asServiceId,
  asSimMinute,
  type CommandBatch,
  type WorldId,
} from '@airline-tycoon/shared';
import {
  createPersistence,
  loadCatalogFixture,
  resolveMvp100CatalogFixturePath,
  resolvePgliteLockPath,
} from '@airline-tycoon/database';
import { sha256Bytes } from '@airline-tycoon/simulation';
import {
  DiskShadowVault,
  PLAYER_AIRLINE_ID,
  WorldWorkerClient,
  bootServerPersistence,
  buildServerApp,
  createIdempotentServerShutdown,
  getServerWorldService,
  getSupportedShutdownSignals,
  recoverAuthoritativeWorldState,
  resolveShadowVaultDir,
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

function buildPlayerSetupBatch(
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
          serviceId: asServiceId('SVC_DR_OUT'),
          originId: asAirportId(originId),
          destinationId: asAirportId(destinationId),
          fareCents: 28_000,
        },
      },
      {
        id: asCommandId(`${batchId}-svc-ret`),
        worldId,
        airlineId: PLAYER_AIRLINE_ID,
        expectedVersion,
        command: {
          kind: 'UpsertService',
          serviceId: asServiceId('SVC_DR_RET'),
          originId: asAirportId(destinationId),
          destinationId: asAirportId(originId),
          fareCents: 28_000,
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
            revisionId: asRevisionId('REV_DR_1'),
            effectiveFromMinute: 0,
            rotations: [
              {
                rotationId: asRotationId('ROT_DR_MON'),
                aircraft: { batchRef: 'jet1' },
                departureMinuteOfWeek: 480,
                legs: [
                  {
                    legId: 'L1',
                    serviceId: asServiceId('SVC_DR_OUT'),
                    dwellAfterArrivalMinutes: 75,
                  },
                  {
                    legId: 'L2',
                    serviceId: asServiceId('SVC_DR_RET'),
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
}

function zeroPgliteWalAndControlFiles(dataDir: string): void {
  const pgControlPath = path.join(dataDir, 'global', 'pg_control');
  expect(fs.existsSync(pgControlPath)).toBe(true);
  const ctrlStat = fs.statSync(pgControlPath);
  fs.writeFileSync(pgControlPath, Buffer.alloc(ctrlStat.size, 0));

  const walDir = path.join(dataDir, 'pg_wal');
  expect(fs.existsSync(walDir)).toBe(true);
  let zeroedWalFiles = 0;
  for (const entry of fs.readdirSync(walDir, { withFileTypes: true })) {
    if (entry.isFile()) {
      const walFile = path.join(walDir, entry.name);
      const walStat = fs.statSync(walFile);
      fs.writeFileSync(walFile, Buffer.alloc(Math.max(4096, walStat.size), 0));
      zeroedWalFiles += 1;
    }
  }
  expect(zeroedWalFiles).toBeGreaterThan(0);
}

describe('Post-M5 Pass 1: Zero-Copy Shadow Vault & Power-Outage Self-Healing Boot Recovery', () => {
  it(
    'recovers bit-identical world stateHash after zeroing pg_wal + global/pg_control, and falls back cleanly from corrupt .latest.json.gz to .prev.json.gz',
    async () => {
      const sandbox = makeTempDir('airline-tycoon-dr-wal-');
      const dataDir = path.join(sandbox, 'pgdata');
      const vaultDir = resolveShadowVaultDir(dataDir);

      // 1. Boot initial disk-backed server, create a world, advance 1 week, and close cleanly.
      const boot1 = await bootServerPersistence({
        config: { driver: 'pglite', pgliteDataDir: dataDir },
      });
      expect(boot1.recoveryNotice).toBeNull();
      const mvpCatalog = loadCatalogFixture(resolveMvp100CatalogFixturePath());
      const app1 = buildServerApp({
        persistence: boot1.persistence,
        shadowVault: boot1.shadowVault,
        recoveryNotice: boot1.recoveryNotice,
        defaultCatalog: mvpCatalog,
      });

      let worldId!: WorldId;
      let v0Hash!: string;
      let v1Hash!: string;

      try {
        const catRes = await app1.inject({ method: 'GET', url: '/api/v1/catalog/default' });
        expect(catRes.statusCode).toBe(200);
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

        const createRes = await app1.inject({
          method: 'POST',
          url: '/api/v1/worlds',
          payload: {
            seed: 'post-m5-dr-seed-1',
            name: 'Resilient Carrier',
            homeAirportId: homeId,
            difficulty: 'normal',
            clockMode: 'weekly',
          },
        });
        expect(createRes.statusCode).toBe(201);
        const createdSummary = WorldSummaryResponseSchema.parse(createRes.json());
        worldId = createdSummary.worldId;

        const v0Recovered = await recoverAuthoritativeWorldState({
          repo: boot1.persistence.worlds,
          worldId,
        });
        v0Hash = v0Recovered.stateHash;

        // Verify initial .latest.json.gz was written to <dataDir>-vault/worlds/
        const latestPath = path.join(vaultDir, 'worlds', `${worldId}.latest.json.gz`);
        const prevPath = path.join(vaultDir, 'worlds', `${worldId}.prev.json.gz`);
        expect(fs.existsSync(latestPath)).toBe(true);
        expect(fs.existsSync(prevPath)).toBe(false);

        // Submit player setup batch and advance Week 0 -> Week 1
        const setupBatch = buildPlayerSetupBatch(worldId, 'b-dr-w0', homeId, destId, 0);
        const cmdRes = await app1.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/commands`,
          payload: setupBatch,
        });
        expect(cmdRes.statusCode).toBe(202);
        SubmitCommandBatchResponseSchema.parse(cmdRes.json());

        const advRes = await app1.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/advance`,
          payload: { expectedVersion: 0, idempotencyKey: 'adv-dr-w1' },
        });
        expect(advRes.statusCode).toBe(202);
        const advJob = AdvanceWorldResponseSchema.parse(advRes.json());
        const doneJob = await pollJobUntilDone(app1, worldId, advJob.jobId);
        expect(doneJob.status).toBe('SUCCEEDED');
        expect(doneJob.committedVersion).toBe(1);

        const v1Recovered = await recoverAuthoritativeWorldState({
          repo: boot1.persistence.worlds,
          worldId,
        });
        v1Hash = v1Recovered.stateHash;
        expect(v1Hash).not.toBe(v0Hash);

        // Verify .latest.json.gz (v1) AND rotated .prev.json.gz (v0) exist on disk, plus create a real manual save slot.
        // Note: advancing Week 0 -> Week 1 also automatically wrote 1 rolling autosave slot!
        expect(fs.existsSync(latestPath)).toBe(true);
        expect(fs.existsSync(prevPath)).toBe(true);

        const saveRes = await app1.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/saves`,
          payload: { name: 'Disaster Recovery Manual W1' },
        });
        expect(saveRes.statusCode).toBe(201);
        const createdSave = CreateWorldSaveResponseSchema.parse(saveRes.json());
        expect(createdSave.lastManualSaveVersion).toBe(1);
      } finally {
        await app1.close();
        await boot1.persistence.close();
      }

      // Plant orphaned .tmp files to verify startup sweep cleans them up.
      const orphanWorldTmp = path.join(vaultDir, 'worlds', `${worldId}.latest.json.gz.tmp`);
      const orphanSaveTmp = path.join(vaultDir, 'saves', 'interrupted-save.json.gz.tmp');
      fs.writeFileSync(orphanWorldTmp, 'partial-power-loss-bytes', 'utf8');
      fs.writeFileSync(orphanSaveTmp, 'partial-save-bytes', 'utf8');

      // 2. Simulate fatal power-outage WAL + global/pg_control corruption!
      zeroPgliteWalAndControlFiles(dataDir);

      // 3. Boot again: server must quarantine <dataDir>.corrupt-*, initialize fresh PGlite DB,
      //    and restore the world at version 1 with BIT-IDENTICAL stateHash!
      const boot2 = await bootServerPersistence({
        config: { driver: 'pglite', pgliteDataDir: dataDir },
      });
      const app2 = buildServerApp({
        persistence: boot2.persistence,
        shadowVault: boot2.shadowVault,
        recoveryNotice: boot2.recoveryNotice,
        defaultCatalog: mvpCatalog,
      });

      try {
        expect(boot2.recoveryNotice).not.toBeNull();
        expect(boot2.recoveryNotice?.recoveredWorlds).toBe(1);
        // Both the manual save AND the rolling Week 1 autosave must be recovered into `world_saves`!
        expect(boot2.recoveryNotice?.recoveredSaves).toBe(2);
        expect(path.basename(boot2.recoveryNotice?.quarantinedDir ?? '')).not.toContain(':');
        expect(fs.existsSync(boot2.recoveryNotice?.quarantinedDir ?? '')).toBe(true);
        expect(fs.existsSync(orphanWorldTmp)).toBe(false);
        expect(fs.existsSync(orphanSaveTmp)).toBe(false);

        const recStatusRes = await app2.inject({
          method: 'GET',
          url: '/api/v1/recovery-status',
        });
        expect(recStatusRes.statusCode).toBe(200);
        expect(recStatusRes.json()).toEqual({ recoveryNotice: boot2.recoveryNotice });

        const recoveredSavesRes = await app2.inject({
          method: 'GET',
          url: '/api/v1/saves',
        });
        expect(recoveredSavesRes.statusCode).toBe(200);
        const recoveredSaves = ListSavesResponseSchema.parse(recoveredSavesRes.json());
        expect(recoveredSaves.saves).toHaveLength(2);
        expect(recoveredSaves.saves.some((s) => s.slotKind === 'manual')).toBe(true);
        expect(recoveredSaves.saves.some((s) => s.slotKind === 'autosave')).toBe(true);

        const restoredV1 = await recoverAuthoritativeWorldState({
          repo: boot2.persistence.worlds,
          worldId,
        });
        expect(restoredV1.world.currentVersion).toBe(1);
        expect(Number(restoredV1.world.simMinute)).toBe(MINUTES_PER_WEEK);
        expect(restoredV1.stateHash).toBe(v1Hash);

        const summaryRes = await app2.inject({
          method: 'GET',
          url: `/api/v1/worlds/${worldId}`,
        });
        expect(summaryRes.statusCode).toBe(200);
        const summary = WorldSummaryResponseSchema.parse(summaryRes.json());
        expect(summary.stateVersion).toBe(1);
        expect(summary.lastManualSaveVersion).toBe(1);
        expect(summary.player.fleetCount).toBe(1);
      } finally {
        await app2.close();
        await boot2.persistence.close();
      }

      // 4. Corrupt BOTH PGlite WAL/pg_control AND .latest.json.gz (sub-case A: torn gzip stream) ->
      //    must fall back cleanly to .prev.json.gz (version 0, bit-identical v0Hash)!
      const latestPath = path.join(vaultDir, 'worlds', `${worldId}.latest.json.gz`);
      const validLatestBackup = fs.readFileSync(latestPath);
      fs.writeFileSync(latestPath, Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xff, 0x00, 0xdead]));
      zeroPgliteWalAndControlFiles(dataDir);

      const boot3 = await bootServerPersistence({
        config: { driver: 'pglite', pgliteDataDir: dataDir },
      });
      try {
        expect(boot3.recoveryNotice?.recoveredWorlds).toBe(1);
        const restoredFromPrev = await recoverAuthoritativeWorldState({
          repo: boot3.persistence.worlds,
          worldId,
        });
        expect(restoredFromPrev.world.currentVersion).toBe(0);
        expect(restoredFromPrev.stateHash).toBe(v0Hash);
      } finally {
        await boot3.persistence.close();
      }

      // 5. Sub-case B: valid gzip + valid JSON in .latest.json.gz, but tampered state failing SHA-256 verification ->
      //    must ALSO fall back cleanly to .prev.json.gz!
      const decodedEnvelope = JSON.parse(
        zlib.gunzipSync(validLatestBackup).toString('utf8'),
      ) as {
        format: string;
        vaultVersion: number;
        worldId: string;
        version: number;
        stateHash: string;
        state: Record<string, unknown>;
      };
      decodedEnvelope.state = {
        ...decodedEnvelope.state,
        name: 'Tampered Unverified State Name',
      };
      fs.writeFileSync(latestPath, zlib.gzipSync(JSON.stringify(decodedEnvelope), { level: 1 }));
      zeroPgliteWalAndControlFiles(dataDir);

      const boot4 = await bootServerPersistence({
        config: { driver: 'pglite', pgliteDataDir: dataDir },
      });
      try {
        expect(boot4.recoveryNotice?.recoveredWorlds).toBe(1);
        expect(boot4.recoveryNotice?.recoveredSaves).toBe(2);
        const restoredAfterHashReject = await recoverAuthoritativeWorldState({
          repo: boot4.persistence.worlds,
          worldId,
        });
        expect(restoredAfterHashReject.world.currentVersion).toBe(0);
        expect(restoredAfterHashReject.stateHash).toBe(v0Hash);
      } finally {
        await boot4.persistence.close();
      }

      // 6. Save-only world recovery: remove BOTH .latest.json.gz and .prev.json.gz from `worlds/`
      //    so the world exists ONLY inside `saves/*.json.gz`, corrupt DB, and verify boot recovery
      //    restores both the world AND its `world_saves` rows!
      fs.rmSync(latestPath, { force: true });
      fs.rmSync(path.join(vaultDir, 'worlds', `${worldId}.prev.json.gz`), { force: true });
      zeroPgliteWalAndControlFiles(dataDir);

      const boot5 = await bootServerPersistence({
        config: { driver: 'pglite', pgliteDataDir: dataDir },
      });
      try {
        expect(boot5.recoveryNotice?.recoveredWorlds).toBe(1);
        expect(boot5.recoveryNotice?.recoveredSaves).toBe(2);
        const restoredFromSaveOnly = await recoverAuthoritativeWorldState({
          repo: boot5.persistence.worlds,
          worldId,
        });
        expect(restoredFromSaveOnly.world.currentVersion).toBe(1);
        expect(restoredFromSaveOnly.stateHash).toBe(v1Hash);
        expect(await boot5.persistence.worlds.listWorldSavesByWorld(worldId)).toHaveLength(2);
      } finally {
        await boot5.persistence.close();
      }
    },
    180_000,
  );

  it(
    'recovers worlds and advance_jobs left in RUNNING after an abrupt power loss on normal DB startup',
    async () => {
      const sandbox = makeTempDir('airline-tycoon-dr-running-');
      const dataDir = path.join(sandbox, 'pgdata');

      // 1. Create a disk-backed world and leave it mid-advance in RUNNING status with an active RUNNING job.
      const boot1 = await bootServerPersistence({
        config: { driver: 'pglite', pgliteDataDir: dataDir },
      });
      const mvpCatalog = loadCatalogFixture(resolveMvp100CatalogFixturePath());
      const app1 = buildServerApp({
        persistence: boot1.persistence,
        shadowVault: boot1.shadowVault,
        defaultCatalog: mvpCatalog,
      });

      let worldId!: WorldId;
      let baselineHash!: string;
      const interruptedJobId = asJobId('job-power-loss-mid-turn');

      try {
        const catRes = await app1.inject({ method: 'GET', url: '/api/v1/catalog/default' });
        const homeId =
          catRes
            .json<{
              airports: { id: string; runwayCount: number; movementsPerHour: number }[];
            }>()
            .airports.find((a) => a.runwayCount > 0 && a.movementsPerHour > 0)?.id ?? 'APT_001';

        const createRes = await app1.inject({
          method: 'POST',
          url: '/api/v1/worlds',
          payload: {
            seed: 'running-sweep-seed',
            name: 'Interrupted Turn World',
            homeAirportId: homeId,
            difficulty: 'normal',
            clockMode: 'weekly',
          },
        });
        expect(createRes.statusCode).toBe(201);
        worldId = WorldSummaryResponseSchema.parse(createRes.json()).worldId;

        const baseline = await recoverAuthoritativeWorldState({
          repo: boot1.persistence.worlds,
          worldId,
        });
        baselineHash = baseline.stateHash;

        // Simulate a claimed RUNNING world + active job right when power cuts out before commitChunk.
        const fence = 'fence-abrupt-power-loss';
        await boot1.persistence.worlds.createAdvanceJob({
          jobId: interruptedJobId,
          worldId,
          requestIdempotencyKey: 'req-interrupted-turn',
          expectedVersion: 0,
          fencingToken: fence,
          leaseUntil: new Date(Date.now() + 300_000),
        });
        await boot1.persistence.worlds.claimWorld({
          worldId,
          expectedVersion: 0,
          claimToken: fence,
        });
        await boot1.persistence.worlds.commitChunk({
          worldId,
          claimToken: fence,
          fencingToken: fence,
          expectedVersion: 0,
          newVersion: 0,
          simMinute: asSimMinute(0),
          eventCursor: baseline.world.eventCursor,
          keepClaimed: true,
          jobId: interruptedJobId,
          jobStage: 'CHUNK_1',
          jobLeaseUntil: new Date(Date.now() + 300_000),
        });

        const stuckWorld = await boot1.persistence.worlds.getWorld(worldId);
        const stuckJob = await boot1.persistence.worlds.getJob(worldId, interruptedJobId);
        expect(stuckWorld?.status).toBe('RUNNING');
        expect(stuckJob?.status).toBe('RUNNING');
      } finally {
        await app1.close();
        await boot1.persistence.close();
      }

      // 2. Reboot server on the same PGlite dataDir: startup sweep must reset RUNNING world -> READY
      //    and mark the interrupted job FAILED without quarantining the healthy DB.
      const boot2 = await bootServerPersistence({
        config: { driver: 'pglite', pgliteDataDir: dataDir },
      });
      const app2 = buildServerApp({
        persistence: boot2.persistence,
        shadowVault: boot2.shadowVault,
        defaultCatalog: mvpCatalog,
      });

      try {
        expect(boot2.recoveryNotice).toBeNull();
        expect(boot2.interruptedJobIds).toContain(interruptedJobId);
        expect(boot2.resetWorldIds).toContain(worldId);

        const healedWorld = await boot2.persistence.worlds.getWorld(worldId);
        expect(healedWorld?.status).toBe('READY');
        expect(healedWorld?.claimToken).toBeNull();

        const healedJob = await boot2.persistence.worlds.getJob(worldId, interruptedJobId);
        expect(healedJob?.status).toBe('FAILED');
        expect(healedJob?.stage).toBe('INTERRUPTED');

        const recovered = await recoverAuthoritativeWorldState({
          repo: boot2.persistence.worlds,
          worldId,
        });
        expect(recovered.stateHash).toBe(baselineHash);

        // Verify a fresh weekly advance now succeeds without 409 WORLD_BUSY!
        const advRes = await app2.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/advance`,
          payload: { expectedVersion: 0, idempotencyKey: 'adv-after-power-recovery' },
        });
        expect(advRes.statusCode).toBe(202);
        const advJob = AdvanceWorldResponseSchema.parse(advRes.json());
        const finished = await pollJobUntilDone(app2, worldId, advJob.jobId);
        expect(finished.status).toBe('SUCCEEDED');
        expect(finished.committedVersion).toBe(1);
      } finally {
        await app2.close();
        await boot2.persistence.close();
      }
    },
    120_000,
  );

  it('verifies zero-copy worker canonical Uint8Array return, save-blob CRUD, Windows ID safety, and idempotent shutdownOnce', async () => {
    const sandbox = makeTempDir('airline-tycoon-vault-shutdown-');
    const vault = new DiskShadowVault(path.join(sandbox, 'pgdata-vault'));
    await vault.init();

    // Save-slot namespace CRUD (`saves/<saveId>.json.gz`)
    const payloadObj = { slot: 'autosave-1', cashCents: '10000000000' };
    const payloadStr = JSON.stringify(payloadObj);
    const receipt = await vault.writeSaveBlob('autosave-1', payloadStr);
    expect(receipt.uncompressedBytes).toBe(Buffer.byteLength(payloadStr, 'utf8'));
    expect(receipt.compressedBytes).toBeGreaterThan(0);

    await vault.writeSaveBlob('autosave-2', new TextEncoder().encode(payloadStr));
    expect(await vault.listSaveBlobs()).toEqual(['autosave-1', 'autosave-2']);

    const readBack = await vault.readSaveBlob('autosave-1');
    expect(readBack).not.toBeNull();
    expect(JSON.parse(new TextDecoder().decode(readBack ?? new Uint8Array()))).toEqual(payloadObj);

    expect(await vault.deleteSaveBlob('autosave-1')).toBe(true);
    expect(await vault.deleteSaveBlob('autosave-1')).toBe(false);
    expect(await vault.readSaveBlob('autosave-1')).toBeNull();
    expect(await vault.listSaveBlobs()).toEqual(['autosave-2']);

    // Windows unsafe / traversal filenames must be rejected
    await expect(vault.writeSaveBlob('../escape', '{}')).rejects.toThrow(RangeError);
    await expect(vault.writeSaveBlob('bad:colon', '{}')).rejects.toThrow(RangeError);
    await expect(vault.writeSaveBlob('CON', '{}')).rejects.toThrow(RangeError);
    await expect(vault.writeSaveBlob('NUL.txt', '{}')).rejects.toThrow(RangeError);

    // Verify Windows signal list includes SIGBREAK and shutdownOnce is strictly idempotent & ordered.
    expect(getSupportedShutdownSignals('win32')).toEqual([
      'SIGINT',
      'SIGTERM',
      'SIGHUP',
      'SIGBREAK',
    ]);

    const dataDir = path.join(sandbox, 'shutdown-pgdata');
    const persistence = await createPersistence({ driver: 'pglite', pgliteDataDir: dataDir });
    await persistence.migrate();
    const app = buildServerApp({
      persistence,
      shadowVault: vault,
      defaultCatalog: loadCatalogFixture(resolveMvp100CatalogFixturePath()),
    });
    const worldService = getServerWorldService(app);
    expect(worldService).not.toBeNull();

    // Also verify WorldWorkerClient zero-copy canonicalStateBytes matches stateHash on hydration.
    const workerClient = new WorldWorkerClient();
    const catRes = await app.inject({ method: 'GET', url: '/api/v1/catalog/default' });
    const catBody = catRes.json<{
      catalogId: string;
      version: string;
      airports: { id: string; runwayCount: number; movementsPerHour: number }[];
      aircraftTypes: unknown[];
    }>();
    const homeId =
      catBody.airports.find((a) => a.runwayCount > 0 && a.movementsPerHour > 0)?.id ?? 'APT_001';
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/worlds',
      payload: {
        seed: 'worker-zerocopy-seed',
        name: 'ZeroCopy World',
        homeAirportId: homeId,
        difficulty: 'normal',
      },
    });
    const createdWorldId = WorldSummaryResponseSchema.parse(createRes.json()).worldId;
    const cp = await persistence.worlds.loadCheckpoint(createdWorldId);
    const persistedCat = await persistence.worlds.getCatalogBundle(cp.world.catalogId);
    expect(persistedCat).not.toBeNull();
    if (persistedCat) {
      const hydrated = await workerClient.request({
        kind: 'HydrateWorld',
        worldId: createdWorldId,
        catalog: persistedCat.bundle,
        stateJson: cp.stateJson as Record<string, unknown>,
        stateHash: cp.stateHash,
        version: cp.version,
        fencingToken: 'fence-zerocopy-check',
      });
      expect(hydrated.kind).toBe('WorldHydrated');
      if (hydrated.kind === 'WorldHydrated') {
        expect(hydrated.canonicalStateBytes).toBeInstanceOf(Uint8Array);
        expect(sha256Bytes(hydrated.canonicalStateBytes ?? new Uint8Array())).toBe(cp.stateHash);
      }
    }

    const events: string[] = [];
    const exitCodes: number[] = [];
    const lockPath = resolvePgliteLockPath(dataDir);
    expect(fs.existsSync(lockPath)).toBe(true);

    const shutdownOnce = createIdempotentServerShutdown({
      app,
      persistence,
      worldService,
      workerClient: {
        async close() {
          events.push('workerClient.close');
          await workerClient.close();
        },
      },
      computePool: {
        close() {
          events.push('computePool.close');
          return Promise.resolve();
        },
      },
      log: (msg) => {
        events.push(`log:${msg}`);
      },
      exit: (code) => {
        events.push(`exit:${String(code)}`);
        exitCodes.push(code);
      },
    });

    // Fire SIGBREAK and SIGINT concurrently: teardown must execute once and release <dataDir>.lock!
    await Promise.all([shutdownOnce('SIGBREAK'), shutdownOnce('SIGINT'), shutdownOnce('SIGTERM')]);

    expect(exitCodes).toEqual([0]);
    expect(events.filter((e) => e.startsWith('log:'))).toHaveLength(1);
    expect(events).toContain('workerClient.close');
    expect(events).toContain('computePool.close');
    expect(fs.existsSync(lockPath)).toBe(false);
  }, 60_000);
});
