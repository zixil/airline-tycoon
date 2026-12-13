import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  asBatchId,
  asCommandId,
  asJobId,
  asSaveId,
  asServiceId,
  asAirportId,
  asSimMinute,
  asWorldId,
  asAirlineId,
  type CommandBatch,
} from '@airline-tycoon/shared';
import { PGlite } from '@electric-sql/pglite';
import {
  DatabaseConfigError,
  PersistenceConflictError,
  PgliteDirectoryLockedError,
  acquirePgliteDirectoryLock,
  buildDiskPgliteStartParams,
  cleanupStalePostmasterPid,
  createPersistence,
  formatWindowsSafeCorruptTimestamp,
  loadCatalogFixture,
  probePidLiveness,
  resolveMvp100CatalogFixturePath,
  resolvePersistenceConfigFromEnv,
  resolvePgliteLockPath,
  resolveRealIata5000CatalogFixturePath,
  ACTIVE_GAME_CATALOG_FIXTURE_PATH,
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
    if (dir) {
      for (const candidate of [dir, `${dir}.lock`, `${dir}-vault`]) {
        if (fs.existsSync(candidate)) {
          fs.rmSync(candidate, { recursive: true, force: true });
        }
      }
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

  it('loads and validates the real IATA 5000 catalog fixture and active game catalog switch', () => {
    const resolvedPath = resolveRealIata5000CatalogFixturePath();
    expect(ACTIVE_GAME_CATALOG_FIXTURE_PATH).toBe(resolvedPath);

    const { bundle, contentHash } = loadCatalogFixture(ACTIVE_GAME_CATALOG_FIXTURE_PATH);
    expect(contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(bundle.catalogId).toBe('cat-real-iata-5000-v1');
    expect(bundle.airports.length).toBeGreaterThan(3_000);
    expect(bundle.aircraftTypes).toHaveLength(144);

    const a320neo = bundle.aircraftTypes.find((a) => a.id === 'AC_A320NEO');
    expect(a320neo?.breguetRangeKm).toBeGreaterThan(10_000);
    expect(a320neo?.defaultCabinLayout?.standard_economy).toBe(a320neo?.economySeats);
    expect(a320neo?.highPlateauCertified).toBe(true);

    const lxa = bundle.airports.find((a) => a.iataCode === 'LXA');
    expect(lxa?.plateauCategory).toBe('high_plateau');
  });

  it('round-trips extended aircraft physics and airport plateauCategory losslessly and prunes removed entities on catalog upgrade', async () => {
    const real = loadCatalogFixture(resolveRealIata5000CatalogFixturePath());
    const legacy = loadCatalogFixture(resolveMvp100CatalogFixturePath());
    const persistence = await createPersistence({
      driver: 'pglite',
      pgliteDataDir: 'memory://',
    });
    await persistence.migrate();
    try {
      // Seed an older catalog version under the same catalogId with legacy synthetic aircraft.
      const v1Bundle = {
        ...real.bundle,
        version: '1.0.0-legacy-upgrade-test',
        airports: real.bundle.airports.slice(0, 25),
        aircraftTypes: legacy.bundle.aircraftTypes,
      };
      await persistence.worlds.upsertCatalog(v1Bundle, 'hash-v1-upgrade-test');
      expect((await persistence.worlds.listAircraftTypes(v1Bundle.catalogId))).toHaveLength(10);

      // Upgrade in-place to the 144 real commercial aircraft + extended physics fields.
      const v2Bundle = {
        ...real.bundle,
        version: '1.1.0-real-iata-aircraft',
        airports: real.bundle.airports.slice(0, 20),
        aircraftTypes: real.bundle.aircraftTypes,
      };
      await persistence.worlds.upsertCatalog(v2Bundle, 'hash-v2-upgrade-test');

      const reloaded = await persistence.worlds.getCatalogBundle(v2Bundle.catalogId);
      expect(reloaded).not.toBeNull();
      expect(reloaded?.bundle.airports).toHaveLength(20);
      expect(reloaded?.bundle.aircraftTypes).toHaveLength(144);
      expect(reloaded?.bundle.aircraftTypes.some((a) => a.id === 'AC_NB_180')).toBe(false);

      const expectedA350 = v2Bundle.aircraftTypes.find((a) => a.id === 'AC_A350_900');
      const actualA350 = reloaded?.bundle.aircraftTypes.find((a) => a.id === 'AC_A350_900');
      expect(actualA350).toEqual(expectedA350);

      const expectedApt = v2Bundle.airports[0];
      const actualApt = reloaded?.bundle.airports.find((a) => a.id === expectedApt?.id);
      expect(actualApt?.plateauCategory).toBe(expectedApt?.plateauCategory);
    } finally {
      await persistence.close();
    }
  });

  it('batches multi-row upsertCatalog inserts (>350 airports), short-circuits unchanged catalogs, and updates on hash change', async () => {
    const base = loadCatalogFixture(resolveMvp100CatalogFixturePath());
    const persistence = await createPersistence({
      driver: 'pglite',
      pgliteDataDir: 'memory://',
    });
    await persistence.migrate();
    try {
      // Build a 420-airport catalog to exercise >1 chunk boundary (chunk size = 350).
      const expandedAirports = [];
      for (let i = 0; i < 420; i += 1) {
        const template = base.bundle.airports[i % base.bundle.airports.length];
        if (!template) {
          throw new Error('Expected template airport in MVP-100 fixture');
        }
        expandedAirports.push({
          ...template,
          id: `APT_BULK_${String(i).padStart(4, '0')}` as typeof template.id,
          iataCode: `B${String(i % 900 + 100).slice(0, 2)}`,
          icaoCode: `KB${String(i % 90 + 10)}`,
          name: `Bulk Airport ${String(i)}`,
        });
      }
      const bulkBundle = {
        ...base.bundle,
        catalogId: 'cat-bulk-test' as typeof base.bundle.catalogId,
        airports: expandedAirports,
      };

      await persistence.worlds.upsertCatalog(bulkBundle, 'a'.repeat(64));
      const loaded1 = await persistence.worlds.getCatalogBundle(bulkBundle.catalogId);
      expect(loaded1).not.toBeNull();
      expect(loaded1?.bundle.airports).toHaveLength(420);
      expect(loaded1?.bundle.aircraftTypes).toHaveLength(bulkBundle.aircraftTypes.length);
      expect(loaded1?.contentHash).toBe('a'.repeat(64));

      // Re-upserting identical (catalogId, version, contentHash) with matching row counts short-circuits cleanly.
      await persistence.worlds.upsertCatalog(bulkBundle, 'a'.repeat(64));
      const loaded2 = await persistence.worlds.getCatalogBundle(bulkBundle.catalogId);
      expect(loaded2?.bundle.airports).toHaveLength(420);
      expect(loaded2?.bundle.airports[0]?.name).toBe('Bulk Airport 0');

      // Updating an airport and bumping contentHash executes multi-row ON CONFLICT DO UPDATE.
      const updatedBundle = {
        ...bulkBundle,
        airports: bulkBundle.airports.map((a, idx) =>
          idx === 0 ? { ...a, name: 'Bulk Airport 0 Updated' } : a,
        ),
      };
      await persistence.worlds.upsertCatalog(updatedBundle, 'b'.repeat(64));
      const loaded3 = await persistence.worlds.getCatalogBundle(bulkBundle.catalogId);
      expect(loaded3?.contentHash).toBe('b'.repeat(64));
      expect(loaded3?.bundle.airports[0]?.name).toBe('Bulk Airport 0 Updated');
    } finally {
      await persistence.close();
    }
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

  it('strips -F and enables full_page_writes=on & synchronous_commit=on on disk PGlite only', () => {
    // Default PGlite parameters retain -F so pglite-memory stays fast.
    expect(PGlite.defaultStartParams).toContain('-F');

    const diskParams = buildDiskPgliteStartParams();
    expect(diskParams).not.toContain('-F');
    expect(diskParams).toContain('--single');
    expect(diskParams.join(' ')).toContain('-c full_page_writes=on');
    expect(diskParams.join(' ')).toContain('-c synchronous_commit=on');
  });

  it('acquires adjacent <dataDir>.lock and cleans up stale postmaster.pid when PG_VERSION exists', async () => {
    const sandbox = makeTempDir('airline-tycoon-stale-pid-');
    const dataDir = path.join(sandbox, 'pgdata');

    // Non-PG directory with a postmaster.pid file must NOT be unlinked when PG_VERSION is absent.
    fs.mkdirSync(dataDir, { recursive: true });
    const strayPidFile = path.join(dataDir, 'postmaster.pid');
    fs.writeFileSync(strayPidFile, '12345\n', 'utf8');
    expect(cleanupStalePostmasterPid(dataDir)).toBe(false);
    expect(fs.existsSync(strayPidFile)).toBe(true);
    fs.unlinkSync(strayPidFile);

    const p1 = await createPersistence({ driver: 'pglite', pgliteDataDir: dataDir });
    const expectedLockPath = resolvePgliteLockPath(dataDir);
    expect(expectedLockPath).toBe(`${path.resolve(dataDir)}.lock`);
    expect(fs.existsSync(expectedLockPath)).toBe(true);

    const { bundle, contentHash } = loadCatalogFixture();
    await p1.migrate();
    await p1.worlds.upsertCatalog(bundle, contentHash);
    const worldId = asWorldId('w-stale-pid-test');
    await p1.worlds.createWorld({
      id: worldId,
      ownerId: 'local-player',
      name: 'Stale PID World',
      seed: 'stale-pid-seed',
      rulesVersion: '0.3.4-m0',
      catalogId: bundle.catalogId,
      catalogVersion: bundle.version,
      schemaVersion: 1,
      initialStateJson: { tick: 0 },
      initialStateHash: 'hash-stale-0',
    });
    await p1.close();
    expect(fs.existsSync(expectedLockPath)).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'PG_VERSION'))).toBe(true);

    // Simulate power outage leaving behind a stale postmaster.pid inside <dataDir>.
    const postmasterPidPath = path.join(dataDir, 'postmaster.pid');
    fs.writeFileSync(postmasterPidPath, '999999991\n/pglite/base/data\n', 'utf8');
    expect(fs.existsSync(postmasterPidPath)).toBe(true);

    const p2 = await createPersistence({ driver: 'pglite', pgliteDataDir: dataDir });
    try {
      expect(p2.quarantinedCorruptDir).toBeNull();
      const loaded = await p2.worlds.getWorld(worldId);
      expect(loaded?.name).toBe('Stale PID World');
    } finally {
      await p2.close();
    }
    expect(fs.existsSync(postmasterPidPath)).toBe(false);
  });

  it('survives repeated CHECKPOINT + close/reopen cycles and quarantines corrupt DBs with Windows-safe timestamps (retaining <= 3)', async () => {
    const ts = formatWindowsSafeCorruptTimestamp(new Date('2026-12-09T18:05:09.000Z'));
    expect(ts).toBe('20261209-180509Z');
    expect(ts).not.toContain(':');

    const sandbox = makeTempDir('airline-tycoon-ckpt-quarantine-');
    const dataDir = path.join(sandbox, 'pgdata');
    const { bundle, contentHash } = loadCatalogFixture();
    const worldId = asWorldId('w-ckpt-cycle');

    // Cycle 1: createWorld + explicit checkpoint + close
    const p1 = await createPersistence({ driver: 'pglite', pgliteDataDir: dataDir });
    await p1.migrate();
    await p1.worlds.upsertCatalog(bundle, contentHash);
    await p1.worlds.createWorld({
      id: worldId,
      ownerId: 'player-1',
      name: 'Checkpoint Cycle World',
      seed: 'ckpt-seed',
      rulesVersion: '0.3.4-m0',
      catalogId: bundle.catalogId,
      catalogVersion: bundle.version,
      schemaVersion: 1,
      initialStateJson: { version: 0 },
      initialStateHash: 'hash-v0',
    });
    await p1.checkpoint();
    await p1.close();

    // Cycle 2 & 3: reopen, claim + commitChunk (returning to READY) + materializeSnapshot + checkpoint + close
    for (const nextVersion of [1, 2]) {
      const pCycle = await createPersistence({ driver: 'pglite', pgliteDataDir: dataDir });
      try {
        expect(pCycle.quarantinedCorruptDir).toBeNull();
        const claimToken = `claim-v${String(nextVersion)}`;
        await pCycle.worlds.claimWorld({
          worldId,
          expectedVersion: nextVersion - 1,
          claimToken,
        });
        await pCycle.worlds.commitChunk({
          worldId,
          claimToken,
          expectedVersion: nextVersion - 1,
          newVersion: nextVersion,
          simMinute: asSimMinute(nextVersion * 10_080),
          eventCursor: `${String(nextVersion * 10_080)}:30:0`,
        });
        await pCycle.worlds.materializeSnapshot({
          worldId,
          expectedVersion: nextVersion,
          schemaVersion: 1,
          stateJson: { version: nextVersion },
          stateHash: `hash-v${String(nextVersion)}`,
        });
        await pCycle.checkpoint();
      } finally {
        await pCycle.close();
      }
    }

    const pVerify = await createPersistence({ driver: 'pglite', pgliteDataDir: dataDir });
    try {
      const cp = await pVerify.worlds.loadCheckpoint(worldId);
      expect(cp.version).toBe(2);
      expect(cp.stateHash).toBe('hash-v2');
    } finally {
      await pVerify.close();
    }

    // Now simulate 4 consecutive fatal WAL/pg_control corruptions and verify Windows-safe quarantine + 3-newest retention!
    for (let round = 1; round <= 4; round += 1) {
      const pgControlPath = path.join(dataDir, 'global', 'pg_control');
      expect(fs.existsSync(pgControlPath)).toBe(true);
      const stat = fs.statSync(pgControlPath);
      fs.writeFileSync(pgControlPath, Buffer.alloc(stat.size, 0));

      const walDir = path.join(dataDir, 'pg_wal');
      if (fs.existsSync(walDir)) {
        for (const entry of fs.readdirSync(walDir, { withFileTypes: true })) {
          if (entry.isFile()) {
            const walFile = path.join(walDir, entry.name);
            fs.writeFileSync(walFile, Buffer.alloc(4096, 0));
          }
        }
      }

      const healed = await createPersistence({ driver: 'pglite', pgliteDataDir: dataDir });
      try {
        expect(healed.quarantinedCorruptDir).not.toBeNull();
        expect(path.basename(healed.quarantinedCorruptDir ?? '')).not.toContain(':');
        expect(path.basename(healed.quarantinedCorruptDir ?? '')).toMatch(
          /^pgdata\.corrupt-\d{8}-\d{6}Z(-\d{2})?$/,
        );
        expect(await healed.healthCheck()).toBe(true);
        // Fresh database is already migrated and writable.
        expect(await healed.worlds.listWorlds('player-1')).toEqual([]);
      } finally {
        await healed.close();
      }
    }

    const retainedCorruptDirs = fs
      .readdirSync(sandbox, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith('pgdata.corrupt-'));
    expect(retainedCorruptDirs).toHaveLength(3);
  }, 120_000);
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

        // Complete job2 so world is READY, then test world_saves CRUD, rolling-3 autosave pruning, and rewind cleanup.
        await persistence.worlds.claimWorld({
          worldId,
          expectedVersion: 1,
          claimToken: 'fence-next',
        });
        await persistence.worlds.commitChunk({
          worldId,
          claimToken: 'fence-next',
          fencingToken: 'fence-next',
          expectedVersion: 1,
          newVersion: 2,
          simMinute: asSimMinute(20_160),
          eventCursor: '20160:30:0',
          jobId: job2.job.id,
          jobStatus: 'SUCCEEDED',
          snapshot: {
            schemaVersion: 1,
            stateJson: { version: 2 },
            stateHash: 'sha256-v2',
          },
          weeklyReports: [
            {
              week: 2,
              airlineId: 'AIRLINE_PLAYER',
              metricsJson: { profitCents: '50000' },
            },
          ],
        });

        // Toggle autosaveEnabled preference
        const toggledOff = await persistence.worlds.updateWorldAutosaveEnabled(worldId, false);
        expect(toggledOff.autosaveEnabled).toBe(false);
        const toggledOn = await persistence.worlds.updateWorldAutosaveEnabled(worldId, true);
        expect(toggledOn.autosaveEnabled).toBe(true);

        // Manual save updates worlds.lastManualSaveVersion
        const manualSaveId = asSaveId(`save-man-${suffix}`);
        const createdManual = await persistence.worlds.upsertWorldSave({
          saveId: manualSaveId,
          worldId,
          slotKind: 'manual',
          name: 'Week 1 Checkpoint',
          airlineName: 'Parity Air',
          simMinute: asSimMinute(10_080),
          weekNumber: 1,
          cashCents: 100_000_000n,
          fleetCount: 1,
          routeCount: 2,
          stateVersion: 1,
          stateHash: 'a'.repeat(64),
          compressedByteLength: 4096,
        });
        expect(createdManual.saveId).toBe(manualSaveId);
        const worldAfterManual = await persistence.worlds.getWorld(worldId);
        expect(worldAfterManual?.lastManualSaveVersion).toBe(1);

        // Create 5 autosaves with strictly increasing updatedAt timestamps and verify rolling-3 pruning
        const baseTime = Date.now();
        for (let w = 1; w <= 5; w += 1) {
          await persistence.worlds.upsertWorldSave({
            saveId: asSaveId(`auto-w${String(w)}-${suffix}`),
            worldId,
            slotKind: 'autosave',
            name: `Week ${String(w)}`,
            airlineName: 'Parity Air',
            simMinute: asSimMinute(w * 10_080),
            weekNumber: w,
            cashCents: 100_000_000n,
            fleetCount: 1,
            routeCount: 2,
            stateVersion: w,
            stateHash: String(w).repeat(64),
            compressedByteLength: 4096,
            createdAt: new Date(baseTime + w * 1_000),
            updatedAt: new Date(baseTime + w * 1_000),
          });
        }
        const pruned = await persistence.worlds.pruneAutosaveSlots(worldId, 3);
        expect(pruned).toHaveLength(2);
        expect(pruned).toContain(asSaveId(`auto-w1-${suffix}`));
        expect(pruned).toContain(asSaveId(`auto-w2-${suffix}`));

        const remainingSaves = await persistence.worlds.listWorldSavesByWorld(worldId);
        expect(remainingSaves.filter((s) => s.slotKind === 'autosave')).toHaveLength(3);
        expect(remainingSaves.filter((s) => s.slotKind === 'manual')).toHaveLength(1);
        const ownerSaves = await persistence.worlds.listWorldSaves('player-1');
        expect(ownerSaves.some((s) => s.saveId === manualSaveId)).toBe(true);

        // ACID rewind via restoreWorldFromSave purges future Week 2 report while preserving all world_saves rows
        const rewound = await persistence.worlds.restoreWorldFromSave({
          worldId,
          ownerId: 'player-1',
          name: 'Parity World',
          seed: 'parity-seed',
          rulesVersion: '0.3.4-m0',
          catalogId: bundle.catalogId,
          catalogVersion: bundle.version,
          schemaVersion: 1,
          stateVersion: 1,
          simMinute: asSimMinute(10_080),
          eventCursor: '10080:30:0',
          stateJson: { version: 1 },
          stateHash: 'sha256-v1',
          lastManualSaveVersion: 1,
          weeklyReports: [
            {
              week: 1,
              airlineId: 'AIRLINE_PLAYER',
              metricsJson: { profitCents: '0' },
            },
          ],
        });
        expect(rewound.currentVersion).toBe(1);
        expect(rewound.lastManualSaveVersion).toBe(1);

        const reportsAfterRewind = await persistence.worlds.listWeeklyReports(worldId);
        expect(reportsAfterRewind.map((r) => r.week)).toEqual([1]);
        expect(await persistence.worlds.listWorldSavesByWorld(worldId)).toHaveLength(4);

        // ADR 0012: Plan queue fencing, in-place queue_order amendment, atomic cancel/amend,
        // single-row world_last_week_replays, and mid-turn pendingPlans restore parity.
        expect(rewound.planQueueRevision).toBe(0);
        const p1BatchId = asBatchId(`plan-1-${suffix}`);
        const p2BatchId = asBatchId(`plan-2-${suffix}`);
        const p3BatchId = asBatchId(`plan-3-${suffix}`);
        const makePlanBatch = (bId: ReturnType<typeof asBatchId>, svcCode: string, fareCents: number): CommandBatch => ({
          id: bId,
          commands: [
            {
              id: asCommandId(`${bId}-cmd-${svcCode}`),
              worldId,
              airlineId: asAirlineId('AIRLINE_PLAYER'),
              expectedVersion: 1,
              command: {
                kind: 'UpsertService',
                serviceId: asServiceId(svcCode),
                originId: asAirportId('APT_WST'),
                destinationId: asAirportId('APT_EST'),
                fareCents,
              },
            },
          ],
        });

        const enq1 = await persistence.worlds.enqueueCommandBatch(makePlanBatch(p1BatchId, 'SVC_P1', 21_000), {
          expectedQueueRevision: 0,
          idempotencyKey: `idem-p1-${suffix}`,
          label: 'Plan 1',
        });
        expect(enq1.deduplicated).toBe(false);
        expect(enq1.queueOrder).toBe(0);
        expect(enq1.planRevision).toBe(1);
        expect(enq1.planQueueRevision).toBe(1);

        // Idempotency key deduplicates even if retried with a different batchId
        const dedupByIdem = await persistence.worlds.enqueueCommandBatch(
          makePlanBatch(asBatchId(`plan-1-retry-${suffix}`), 'SVC_P1', 21_000),
          { idempotencyKey: `idem-p1-${suffix}` },
        );
        expect(dedupByIdem.deduplicated).toBe(true);
        expect(dedupByIdem.batchId).toBe(p1BatchId);

        // Stale expectedQueueRevision -> STALE_VERSION
        await expect(
          persistence.worlds.enqueueCommandBatch(makePlanBatch(p2BatchId, 'SVC_P2', 22_000), {
            expectedQueueRevision: 0,
          }),
        ).rejects.toThrow(PersistenceConflictError);

        const enq2 = await persistence.worlds.enqueueCommandBatch(makePlanBatch(p2BatchId, 'SVC_P2', 22_000), {
          expectedQueueRevision: 1,
          label: 'Plan 2',
        });
        expect(enq2.queueOrder).toBe(1);
        expect(enq2.planQueueRevision).toBe(2);

        const enq3 = await persistence.worlds.enqueueCommandBatch(makePlanBatch(p3BatchId, 'SVC_P3', 23_000), {
          expectedQueueRevision: 2,
          label: 'Plan 3',
        });
        expect(enq3.queueOrder).toBe(2);
        expect(enq3.planQueueRevision).toBe(3);

        // Failed validateBeforeWrite during amend aborts cleanly and preserves Plan 2 untouched
        await expect(
          persistence.worlds.amendPendingCommandBatch({
            worldId,
            batchId: p2BatchId,
            expectedWorldVersion: 1,
            expectedQueueRevision: 3,
            expectedPlanRevision: 1,
            batch: makePlanBatch(p2BatchId, 'SVC_P2', 99_000),
            validateBeforeWrite: () => {
              throw new Error('domain-rejected-amend');
            },
          }),
        ).rejects.toThrow('domain-rejected-amend');

        // Successful amend preserves queueOrder=1 in-place while incrementing planRevision=2 and planQueueRevision=4
        const amended2 = await persistence.worlds.amendPendingCommandBatch({
          worldId,
          batchId: p2BatchId,
          expectedWorldVersion: 1,
          expectedQueueRevision: 3,
          expectedPlanRevision: 1,
          batch: makePlanBatch(p2BatchId, 'SVC_P2', 26_500),
          label: 'Plan 2 Amended',
        });
        expect(amended2.batch.queueOrder).toBe(1);
        expect(amended2.batch.planRevision).toBe(2);
        expect(amended2.planQueueRevision).toBe(4);

        const orderedPlans = await persistence.worlds.listPendingPlans(worldId, 1);
        expect(orderedPlans.map((p) => p.batchId)).toEqual([p1BatchId, p2BatchId, p3BatchId]);
        expect(orderedPlans[1]?.batch.commands[0]?.command).toMatchObject({
          kind: 'UpsertService',
          fareCents: 26_500,
        });

        // Atomic cancel of Plan 1 + companion amend of Plan 3
        const cancelled = await persistence.worlds.cancelPendingCommandBatches({
          worldId,
          targetBatchId: p1BatchId,
          expectedWorldVersion: 1,
          expectedQueueRevision: 4,
          expectedPlanRevision: 1,
          amendBatches: [
            {
              batchId: p3BatchId,
              expectedPlanRevision: 1,
              batch: makePlanBatch(p3BatchId, 'SVC_P3', 27_500),
              label: 'Plan 3 Adjusted',
            },
          ],
        });
        expect(cancelled.planQueueRevision).toBe(5);
        expect(cancelled.cancelledBatchIds).toEqual([p1BatchId]);
        expect(cancelled.amendedBatchIds).toEqual([p3BatchId]);

        const remainingPending = await persistence.worlds.listPendingPlans(worldId, 1);
        expect(remainingPending.map((p) => p.batchId)).toEqual([p2BatchId, p3BatchId]);
        expect(remainingPending[1]?.planRevision).toBe(2);

        // Single-row world_last_week_replays overwrites in-place per worldId
        await persistence.worlds.upsertLastWeekReplay({
          worldId,
          weekIndex: 0,
          stateVersion: 1,
          payloadJson: { weekIndex: 0, flights: [{ id: 'occ-0' }] },
        });
        await persistence.worlds.upsertLastWeekReplay({
          worldId,
          weekIndex: 1,
          stateVersion: 2,
          payloadJson: { weekIndex: 1, flights: [{ id: 'occ-1' }] },
        });
        const latestReplay = await persistence.worlds.getLastWeekReplay(worldId);
        expect(latestReplay?.weekIndex).toBe(1);
        expect(latestReplay?.stateVersion).toBe(2);

        // Save slot operatingBaseIds & pendingPlanCount + mid-turn restoreWorldFromSave
        const midTurnSave = await persistence.worlds.upsertWorldSave({
          saveId: asSaveId(`save-midturn-${suffix}`),
          worldId,
          slotKind: 'manual',
          name: 'Mid-Turn Queued Plans',
          airlineName: 'Parity Air',
          operatingBaseIds: [asAirportId('APT_WST'), asAirportId('APT_EST')],
          simMinute: asSimMinute(10_080),
          weekNumber: 1,
          cashCents: 95_000_000n,
          fleetCount: 1,
          routeCount: 2,
          pendingPlanCount: remainingPending.length,
          stateVersion: 1,
          stateHash: 'b'.repeat(64),
          compressedByteLength: 5_120,
        });
        expect(midTurnSave.operatingBaseIds).toEqual(['APT_WST', 'APT_EST']);
        expect(midTurnSave.pendingPlanCount).toBe(2);

        const restoredMidTurn = await persistence.worlds.restoreWorldFromSave({
          worldId,
          ownerId: 'player-1',
          name: 'Parity World',
          seed: 'parity-seed',
          rulesVersion: '0.3.4-m0',
          catalogId: bundle.catalogId,
          catalogVersion: bundle.version,
          schemaVersion: 1,
          stateVersion: 1,
          planQueueRevision: 5,
          simMinute: asSimMinute(10_080),
          eventCursor: '10080:30:0',
          stateJson: { version: 1 },
          stateHash: 'sha256-v1',
          lastManualSaveVersion: 1,
          pendingPlans: remainingPending.map((p) => ({
            batch: p.batch,
            queueOrder: p.queueOrder,
            planRevision: p.planRevision,
            idempotencyKey: p.idempotencyKey,
            label: p.label,
          })),
          lastWeekReplay: {
            weekIndex: 0,
            stateVersion: 1,
            payloadJson: { weekIndex: 0, flights: [] },
          },
        });
        expect(restoredMidTurn.planQueueRevision).toBe(5);
        const restoredPlans = await persistence.worlds.listPendingPlans(worldId, 1);
        expect(restoredPlans.map((p) => p.batchId)).toEqual([p2BatchId, p3BatchId]);
        expect((await persistence.worlds.getLastWeekReplay(worldId))?.weekIndex).toBe(0);

        // Delete save slots
        expect(await persistence.worlds.deleteWorldSave(midTurnSave.saveId)).toBe(true);
        expect(await persistence.worlds.deleteWorldSave(manualSaveId)).toBe(true);
        expect(await persistence.worlds.getWorldSave(manualSaveId)).toBeNull();
      } finally {
        await persistence.close();
      }
    });
  });
}

defineParitySuite('pglite-memory', () => createPersistence({ driver: 'pglite', pgliteDataDir: 'memory://' }));

defineParitySuite('pglite-disk', () => {
  const dir = path.join(makeTempDir('airline-tycoon-parity-disk-'), 'pgdata');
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
