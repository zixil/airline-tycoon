import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  asBatchId,
  asCommandId,
  asJobId,
  asServiceId,
  asAirportId,
  asSimMinute,
  asWorldId,
  asAirlineId,
  type CommandBatch,
} from '@airline-tycoon/shared';
import {
  DatabaseConfigError,
  PersistenceConflictError,
  PgliteDirectoryLockedError,
  acquirePgliteDirectoryLock,
  createPersistence,
  loadCatalogFixture,
  probePidLiveness,
  resolveMvp100CatalogFixturePath,
  resolvePersistenceConfigFromEnv,
  type Persistence,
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

describe('packages/database config and fixtures', () => {
  it('validates DB_DRIVER environment configuration', () => {
    expect(() => resolvePersistenceConfigFromEnv({ DB_DRIVER: 'postgres' })).toThrow(DatabaseConfigError);
    expect(() => resolvePersistenceConfigFromEnv({ DB_DRIVER: 'unknown' })).toThrow(DatabaseConfigError);

    const pgliteCfg = resolvePersistenceConfigFromEnv({});
    expect(pgliteCfg.driver).toBe('pglite');
    expect(pgliteCfg.pgliteDataDir).toBe('./.pglite/data');

    const pgCfg = resolvePersistenceConfigFromEnv({
      DB_DRIVER: 'postgres',
      DATABASE_URL: 'postgres://airline:pw@localhost:5432/airline_tycoon',
    });
    expect(pgCfg.driver).toBe('postgres');
  });

  it('loads and validates the synthetic M0 runway-aware catalog fixture', () => {
    const { bundle, contentHash } = loadCatalogFixture();
    expect(contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(bundle.airports.length).toBeGreaterThanOrEqual(10);
    expect(bundle.aircraftTypes.length).toBeGreaterThanOrEqual(4);

    const closed = bundle.airports.find((a) => a.id === 'APT_CLS');
    expect(closed?.runwayCount).toBe(0);
    expect(closed?.movementsPerHour).toBe(0);
    expect(closed?.movementsPer15Minutes).toBe(0);
  });

  it('loads and validates the synthetic 100-airport / 10-aircraft MVP catalog fixture', () => {
    const { bundle, contentHash } = loadCatalogFixture(resolveMvp100CatalogFixturePath());
    expect(contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(bundle.airports).toHaveLength(100);
    expect(bundle.aircraftTypes).toHaveLength(10);

    const regions = new Set(bundle.airports.map((a) => a.region));
    expect(regions.size).toBeGreaterThanOrEqual(6);

    const offsets = bundle.airports.map((a) => a.utcOffsetMinutes);
    expect(Math.min(...offsets)).toBe(-720);
    expect(Math.max(...offsets)).toBe(840);
    expect(offsets.some((o) => o % 60 !== 0)).toBe(true);
  });
});

describe('packages/database PGLITE_DATA_DIR exclusive ownership lock', () => {
  it('blocks double-open in same process and live PID / EPERM contention, while reclaiming ESRCH dead locks', () => {
    const dir = makeTempDir('airline-tycoon-lock-');
    const lock1 = acquirePgliteDirectoryLock(dir);
    expect(fs.existsSync(lock1.lockPath)).toBe(true);

    // Same process contention
    expect(() => acquirePgliteDirectoryLock(dir)).toThrow(PgliteDirectoryLockedError);

    // Simulate another PID still running (or EPERM)
    fs.writeFileSync(
      lock1.lockPath,
      JSON.stringify({
        pid: 999_999_991,
        hostname: os.hostname(),
        acquiredAtIso: new Date().toISOString(),
        token: 'foreign-token',
      }),
      'utf8',
    );
    expect(() =>
      acquirePgliteDirectoryLock(dir, {
        pidProbe: () => 'alive',
      }),
    ).toThrow(PgliteDirectoryLockedError);

    // Different host must never be reclaimed even if PID probe looks dead
    fs.writeFileSync(
      lock1.lockPath,
      JSON.stringify({
        pid: 999_999_991,
        hostname: `${os.hostname()}-other-host`,
        acquiredAtIso: new Date().toISOString(),
        token: 'other-host-token',
      }),
      'utf8',
    );
    expect(() =>
      acquirePgliteDirectoryLock(dir, {
        pidProbe: () => 'dead',
      }),
    ).toThrow(PgliteDirectoryLockedError);

    // Same host + ESRCH confirmed dead -> cleanly reclaimed
    fs.writeFileSync(
      lock1.lockPath,
      JSON.stringify({
        pid: 999_999_991,
        hostname: os.hostname(),
        acquiredAtIso: new Date().toISOString(),
        token: 'dead-token',
      }),
      'utf8',
    );
    const lock2 = acquirePgliteDirectoryLock(dir, {
      pidProbe: () => 'dead',
    });
    expect(fs.existsSync(lock2.lockPath)).toBe(true);
    lock2.release();
    expect(fs.existsSync(lock2.lockPath)).toBe(false);
  });

  it('treats current process PID as alive in probePidLiveness', () => {
    expect(probePidLiveness(process.pid)).toBe('alive');
    expect(probePidLiveness(-1)).toBe('dead');
  });

  it('persists across disk PGlite close/restart and prevents concurrent opens on same dir', async () => {
    const dir = makeTempDir('airline-tycoon-pglite-disk-');
    const p1 = await createPersistence({ driver: 'pglite', pgliteDataDir: dir });
    try {
      await p1.migrate();
      const { bundle, contentHash } = loadCatalogFixture();
      await p1.worlds.upsertCatalog(bundle, contentHash);
      const worldId = asWorldId(`disk-world-${String(Date.now())}`);
      await p1.worlds.createWorld({
        id: worldId,
        ownerId: 'local-player',
        name: 'Disk Restart World',
        seed: 'disk-seed',
        rulesVersion: '0.3.4-m0',
        catalogId: bundle.catalogId,
        catalogVersion: bundle.version,
        schemaVersion: 1,
        initialStateJson: { tick: 0 },
        initialStateHash: 'hash-0',
      });

      await expect(createPersistence({ driver: 'pglite', pgliteDataDir: dir })).rejects.toThrow(
        PgliteDirectoryLockedError,
      );
      await p1.close();

      // Reopen same directory cleanly after close
      const p2 = await createPersistence({ driver: 'pglite', pgliteDataDir: dir });
      try {
        await p2.migrate();
        const reloaded = await p2.worlds.getWorld(worldId);
        expect(reloaded?.name).toBe('Disk Restart World');
        const checkpoint = await p2.worlds.loadCheckpoint(worldId);
        expect(checkpoint.stateHash).toBe('hash-0');
      } finally {
        await p2.close();
      }
    } finally {
      await p1.close();
    }
  });
});

function defineParitySuite(label: string, factory: () => Promise<Persistence>) {
  describe(`driver parity: ${label}`, () => {
    it('executes migrations, world lifecycle, batch/job isolation, and atomic commits identically', async () => {
      const persistence = await factory();
      try {
        await persistence.migrate();
        expect(await persistence.healthCheck()).toBe(true);

        const { bundle, contentHash } = loadCatalogFixture();
        await persistence.worlds.upsertCatalog(bundle, contentHash);

        const airports = await persistence.worlds.listAirports(bundle.catalogId);
        const aircraftTypes = await persistence.worlds.listAircraftTypes(bundle.catalogId);
        expect(airports).toHaveLength(bundle.airports.length);
        expect(aircraftTypes).toHaveLength(bundle.aircraftTypes.length);

        const suffix = `${label.replace(/[^a-z0-9]/gi, '-')}-${String(Date.now())}`;
        const worldId = asWorldId(`w-${suffix}`);
        const created = await persistence.worlds.createWorld({
          id: worldId,
          ownerId: 'player-1',
          name: 'Parity World',
          seed: 'parity-seed',
          rulesVersion: '0.3.4-m0',
          catalogId: bundle.catalogId,
          catalogVersion: bundle.version,
          schemaVersion: 1,
          initialStateJson: { version: 0 },
          initialStateHash: 'sha256-v0',
        });
        expect(created.currentVersion).toBe(0);
        expect(created.status).toBe('READY');

        // Enqueue an atomic command batch + verify idempotency on duplicate batchId
        const batchId = asBatchId(`batch-${suffix}`);
        const cmdId = asCommandId(`cmd-${suffix}`);
        const batch: CommandBatch = {
          id: batchId,
          commands: [
            {
              id: cmdId,
              worldId,
              airlineId: asAirlineId('AIRLINE_PLAYER'),
              expectedVersion: 0,
              command: {
                kind: 'UpsertService',
                serviceId: asServiceId('SVC_1'),
                originId: asAirportId('APT_WST'),
                destinationId: asAirportId('APT_EST'),
                fareCents: 25_000,
              },
            },
          ],
        };
        const persistedBatch = await persistence.worlds.enqueueCommandBatch(batch);
        expect(persistedBatch.status).toBe('PENDING');
        const duplicateBatch = await persistence.worlds.enqueueCommandBatch(batch);
        expect(duplicateBatch.batchId).toBe(batchId);

        // Advance job creation: idempotency, stale version, and unique active job
        const jobId1 = asJobId(`job-1-${suffix}`);
        const firstJob = await persistence.worlds.createAdvanceJob({
          jobId: jobId1,
          worldId,
          requestIdempotencyKey: 'req-advance-1',
          expectedVersion: 0,
          fencingToken: 'fence-1',
          leaseUntil: new Date(Date.now() + 60_000),
        });
        expect(firstJob.deduplicated).toBe(false);

        const dedupJob = await persistence.worlds.createAdvanceJob({
          jobId: asJobId(`job-dup-${suffix}`),
          worldId,
          requestIdempotencyKey: 'req-advance-1',
          expectedVersion: 0,
          fencingToken: 'fence-dup',
          leaseUntil: new Date(Date.now() + 60_000),
        });
        expect(dedupJob.deduplicated).toBe(true);
        expect(dedupJob.job.id).toBe(jobId1);

        // Different idempotency key while jobId1 is active -> WORLD_BUSY
        await expect(
          persistence.worlds.createAdvanceJob({
            jobId: asJobId(`job-2-${suffix}`),
            worldId,
            requestIdempotencyKey: 'req-advance-2',
            expectedVersion: 0,
            fencingToken: 'fence-2',
            leaseUntil: new Date(Date.now() + 60_000),
          }),
        ).rejects.toThrow(PersistenceConflictError);

        // Stale version check
        await expect(
          persistence.worlds.claimWorld({
            worldId,
            expectedVersion: 99,
            claimToken: 'claim-bad',
          }),
        ).rejects.toThrow(PersistenceConflictError);

        const claimed = await persistence.worlds.claimWorld({
          worldId,
          expectedVersion: 0,
          claimToken: 'claim-1',
        });
        expect(claimed.status).toBe('RUNNING');

        // Unbalanced ledger commit must fail and roll back cleanly
        await expect(
          persistence.worlds.commitChunk({
            worldId,
            claimToken: 'claim-1',
            expectedVersion: 0,
            newVersion: 1,
            simMinute: asSimMinute(10_080),
            eventCursor: '1:1:1',
            ledgerEntries: [
              {
                entryId: 'le-bad-1',
                airlineId: 'AIRLINE_PLAYER',
                account: 'cash',
                debitCents: 1000n,
                creditCents: 0n,
                transactionId: 'tx-unbalanced',
                settlementId: 'settle-1',
              },
            ],
          }),
        ).rejects.toThrow(PersistenceConflictError);

        // World must remain at version 0 after rollback
        const stillRunning = await persistence.worlds.getWorld(worldId);
        expect(stillRunning?.currentVersion).toBe(0);

        // Valid commit with balanced ledger, snapshot, event, report, batch outcome, and job completion
        const committed = await persistence.worlds.commitChunk({
          worldId,
          claimToken: 'claim-1',
          expectedVersion: 0,
          newVersion: 1,
          simMinute: asSimMinute(10_080),
          eventCursor: '1:1:1',
          jobId: jobId1,
          jobStatus: 'SUCCEEDED',
          snapshot: {
            schemaVersion: 1,
            stateJson: { version: 1 },
            stateHash: 'sha256-v1',
          },
          events: [
            {
              sequence: 1,
              eventId: `ev-${suffix}`,
              simMinute: asSimMinute(10_080),
              type: 'WEEK_CLOSED',
              payload: { week: 1 },
            },
          ],
          ledgerEntries: [
            {
              entryId: `le-dr-${suffix}`,
              airlineId: 'AIRLINE_PLAYER',
              account: 'cash',
              debitCents: 100_000_000n,
              creditCents: 0n,
              transactionId: `tx-1-${suffix}`,
              settlementId: `settle-1-${suffix}`,
            },
            {
              entryId: `le-cr-${suffix}`,
              airlineId: 'AIRLINE_PLAYER',
              account: 'equity',
              debitCents: 0n,
              creditCents: 100_000_000n,
              transactionId: `tx-1-${suffix}`,
              settlementId: `settle-1-${suffix}`,
            },
          ],
          weeklyReports: [
            {
              week: 1,
              airlineId: 'AIRLINE_PLAYER',
              metricsJson: { profitCents: '0' },
            },
          ],
          batchOutcomes: [
            {
              batchId,
              status: 'APPLIED',
              outcomeJson: { accepted: true },
              commandOutcomes: [
                {
                  commandId: cmdId,
                  status: 'APPLIED',
                  errorJson: null,
                },
              ],
            },
          ],
        });

        expect(committed.currentVersion).toBe(1);
        expect(committed.status).toBe('READY');
        expect(committed.claimToken).toBeNull();

        const checkpoint = await persistence.worlds.loadCheckpoint(worldId);
        expect(checkpoint.version).toBe(1);
        expect(checkpoint.stateHash).toBe('sha256-v1');

        const replay = await persistence.worlds.loadReplayLog(worldId, 0);
        expect(replay.batches).toHaveLength(1);
        expect(replay.batches[0]?.status).toBe('APPLIED');
        expect(replay.commands).toHaveLength(1);
        expect(replay.commands[0]?.status).toBe('APPLIED');
        expect(replay.events).toHaveLength(1);

        const jobAfter = await persistence.worlds.getJob(worldId, jobId1);
        expect(jobAfter?.status).toBe('SUCCEEDED');
        expect(jobAfter?.committedVersion).toBe(1);

        // Once job1 is SUCCEEDED, a new advance job can be created for version 1
        const job2 = await persistence.worlds.createAdvanceJob({
          jobId: asJobId(`job-2-ok-${suffix}`),
          worldId,
          requestIdempotencyKey: 'req-advance-next',
          expectedVersion: 1,
          fencingToken: 'fence-next',
          leaseUntil: new Date(Date.now() + 60_000),
        });
        expect(job2.deduplicated).toBe(false);
      } finally {
        await persistence.close();
      }
    });
  });
}

defineParitySuite('pglite-memory', () => createPersistence({ driver: 'pglite', pgliteDataDir: 'memory://' }));

defineParitySuite('pglite-disk', () => {
  const dir = makeTempDir('airline-tycoon-parity-disk-');
  return createPersistence({ driver: 'pglite', pgliteDataDir: dir });
});

const postgresUrl = process.env.DATABASE_URL?.trim();
const requirePostgres = process.env.CI === 'true' || process.env.DB_DRIVER === 'postgres';

if (requirePostgres && !postgresUrl) {
  throw new DatabaseConfigError('DATABASE_URL must be set when CI=true or DB_DRIVER=postgres');
}

describe.skipIf(!postgresUrl)('PostgreSQL parity suite (requires DATABASE_URL)', () => {
  defineParitySuite('postgres', () =>
    createPersistence({
      driver: 'postgres',
      databaseUrl: postgresUrl ?? '',
    }),
  );
});
