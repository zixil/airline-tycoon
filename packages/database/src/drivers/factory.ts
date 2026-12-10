import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { NodeFS } from '@electric-sql/pglite/nodefs';
import { compareCodepoint } from '@airline-tycoon/shared';
import { sql } from 'drizzle-orm';
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres';
import { migrate as migratePg } from 'drizzle-orm/node-postgres/migrator';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import { migrate as migratePglite } from 'drizzle-orm/pglite/migrator';
import { Pool } from 'pg';
import {
  DatabaseConfigError,
  type DbDriver,
  type Persistence,
  type PersistenceConfig,
} from '../contracts/index.js';
import { DrizzleWorldRepository } from '../repositories/worldRepository.js';
import * as schema from '../schema/index.js';
import { acquirePgliteDirectoryLock, type PgliteDirectoryLock } from './pgliteLock.js';

export const MAX_QUARANTINED_CORRUPT_DIRS = 3;

export function resolveDefaultMigrationsFolder(): string {
  const adjacent = path.resolve(import.meta.dirname, '../migrations');
  if (fs.existsSync(adjacent)) {
    return adjacent;
  }
  return path.resolve(import.meta.dirname, '../../src/migrations');
}

export function resolvePersistenceConfigFromEnv(env: NodeJS.ProcessEnv = process.env): PersistenceConfig {
  const rawDriver = env.DB_DRIVER ?? 'pglite';
  if (rawDriver !== 'pglite' && rawDriver !== 'postgres') {
    throw new DatabaseConfigError(`Unsupported DB_DRIVER "${rawDriver}". Expected "pglite" or "postgres".`);
  }

  const driver: DbDriver = rawDriver;
  if (driver === 'postgres') {
    const databaseUrl = env.DATABASE_URL?.trim();
    if (!databaseUrl) {
      throw new DatabaseConfigError('DATABASE_URL is required when DB_DRIVER=postgres');
    }
    return {
      driver,
      databaseUrl,
    };
  }

  const pgliteDataDir = env.PGLITE_DATA_DIR?.trim() || './.pglite/data';
  return {
    driver,
    pgliteDataDir,
  };
}

/**
 * Builds hardened PostgreSQL single-user startup flags for disk-backed PGlite ONLY:
 * - Strips `-F` (which disables `fsync()` in `PGlite.defaultStartParams`)
 * - Appends `-c full_page_writes=on` (prevents torn-page corruption on power loss)
 * - Appends `-c synchronous_commit=on` (flushes WAL before transaction commit returns)
 * In-memory `pglite-memory` instances retain default `-F` so unit tests stay fast.
 */
export function buildDiskPgliteStartParams(
  baseParams: readonly string[] = PGlite.defaultStartParams,
): string[] {
  return [
    ...baseParams.filter((param) => param !== '-F'),
    '-c',
    'full_page_writes=on',
    '-c',
    'synchronous_commit=on',
  ];
}

/**
 * Safely unlinks a stale `<dataDir>/postmaster.pid` left behind by an abrupt power loss
 * ONLY after `acquirePgliteDirectoryLock` has proven exclusive directory ownership
 * and `<dataDir>/PG_VERSION` confirms an initialized PostgreSQL cluster.
 */
export function cleanupStalePostmasterPid(dataDir: string): boolean {
  const normalizedDir = path.resolve(dataDir);
  const pgVersionPath = path.join(normalizedDir, 'PG_VERSION');
  const postmasterPidPath = path.join(normalizedDir, 'postmaster.pid');

  if (!fs.existsSync(pgVersionPath) || !fs.existsSync(postmasterPidPath)) {
    return false;
  }

  try {
    fs.unlinkSync(postmasterPidPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw err;
  }
}

/**
 * Formats a UTC timestamp `<YYYYMMDD-HHmmssZ>` containing ZERO colons (`:`)
 * so Windows NTFS `fs.rename` never fails with `EINVAL`.
 */
export function formatWindowsSafeCorruptTimestamp(date: Date = new Date()): string {
  const yyyy = String(date.getUTCFullYear()).padStart(4, '0');
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mi = String(date.getUTCMinutes()).padStart(2, '0');
  const ss = String(date.getUTCSeconds()).padStart(2, '0');
  return `${yyyy}${mm}${dd}-${hh}${mi}${ss}Z`;
}

function renameSyncWithWindowsRetry(srcPath: string, destPath: string): void {
  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      fs.renameSync(srcPath, destPath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const transient = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
      if (!transient || attempt === maxAttempts) {
        throw err;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * attempt);
    }
  }
}

/**
 * Quarantines a corrupted `<dataDir>` to `<dataDir>.corrupt-<YYYYMMDD-HHmmssZ>`,
 * prunes older `.corrupt-*` sibling directories beyond the 3 newest,
 * and creates a clean `<dataDir>` ready for fresh initialization.
 */
export function quarantineCorruptPgliteDir(
  rawDataDir: string,
  now: Date = new Date(),
  maxRetained: number = MAX_QUARANTINED_CORRUPT_DIRS,
): string {
  const dataDir = path.resolve(rawDataDir);
  const parentDir = path.dirname(dataDir);
  const baseName = path.basename(dataDir);
  const corruptPrefix = `${baseName}.corrupt-`;
  const baseTimestamp = formatWindowsSafeCorruptTimestamp(now);

  let quarantinedDir = path.join(parentDir, `${corruptPrefix}${baseTimestamp}`);
  let collisionIndex = 1;
  while (fs.existsSync(quarantinedDir)) {
    quarantinedDir = path.join(
      parentDir,
      `${corruptPrefix}${baseTimestamp}-${String(collisionIndex).padStart(2, '0')}`,
    );
    collisionIndex += 1;
  }

  if (fs.existsSync(dataDir)) {
    renameSyncWithWindowsRetry(dataDir, quarantinedDir);
  } else {
    fs.mkdirSync(quarantinedDir, { recursive: true });
  }

  // Prune older `.corrupt-*` directories beyond the `maxRetained` (3) newest.
  const entries = fs.readdirSync(parentDir, { withFileTypes: true });
  const corruptNames = entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(corruptPrefix))
    .map((entry) => entry.name)
    .sort(compareCodepoint);

  const retainCount = Math.max(1, Math.trunc(maxRetained));
  if (corruptNames.length > retainCount) {
    const toPrune = corruptNames.slice(0, corruptNames.length - retainCount);
    for (const staleName of toPrune) {
      fs.rmSync(path.join(parentDir, staleName), { recursive: true, force: true });
    }
  }

  fs.mkdirSync(dataDir, { recursive: true });
  return quarantinedDir;
}

async function openDiskPgliteWithSanityCheck(
  dataDir: string,
  startParams: string[],
): Promise<{ readonly client: PGlite; readonly nodeFs: NodeFS }> {
  const nodeFs = new NodeFS(dataDir);
  let partialClient: PGlite | null = null;
  try {
    partialClient = await PGlite.create(dataDir, {
      fs: nodeFs,
      startParams,
    });
    await partialClient.exec('SELECT 1;');
    return { client: partialClient, nodeFs };
  } catch (openErr) {
    if (partialClient) {
      try {
        await partialClient.close();
      } catch {
        // Ignore secondary close error on broken handle.
      }
    }
    try {
      await nodeFs.closeFs();
    } catch {
      // Ignore secondary FS quit error if module failed prior to FS mount.
    }
    throw openErr;
  }
}

export async function createPersistence(config: PersistenceConfig): Promise<Persistence> {
  const migrationsFolder = config.migrationsFolder ?? resolveDefaultMigrationsFolder();

  if (config.driver === 'postgres') {
    if (!config.databaseUrl) {
      throw new DatabaseConfigError('databaseUrl is required for postgres driver');
    }
    const pool = new Pool({ connectionString: config.databaseUrl });
    const db = drizzlePg(pool, { schema });
    const worlds = new DrizzleWorldRepository(db);

    return {
      driver: 'postgres',
      dataDir: null,
      quarantinedCorruptDir: null,
      worlds,
      async migrate() {
        await migratePg(db, { migrationsFolder });
      },
      async checkpoint() {
        // External PostgreSQL manages its own WAL background checkpointer.
      },
      async healthCheck() {
        await db.execute(sql`SELECT 1`);
        return true;
      },
      async close() {
        await pool.end();
      },
    };
  }

  const rawDataDir = config.pgliteDataDir ?? './.pglite/data';
  const isMemory = rawDataDir === 'memory://';
  const normalizedDataDir = isMemory ? null : path.resolve(rawDataDir);
  const lock: PgliteDirectoryLock | null =
    normalizedDataDir === null ? null : acquirePgliteDirectoryLock(normalizedDataDir);

  let client: PGlite;
  let quarantinedCorruptDir: string | null = null;

  try {
    if (isMemory || normalizedDataDir === null) {
      client = await PGlite.create();
    } else {
      cleanupStalePostmasterPid(normalizedDataDir);
      const diskStartParams = buildDiskPgliteStartParams();
      try {
        const opened = await openDiskPgliteWithSanityCheck(normalizedDataDir, diskStartParams);
        client = opened.client;
      } catch {
        // Corrupt disk PGlite cluster (e.g. torn WAL / corrupt pg_control after power outage):
        // quarantine `<dataDir>` -> `<dataDir>.corrupt-<YYYYMMDD-HHmmssZ>` while retaining `<dataDir>.lock`,
        // then initialize and migrate a fresh PGlite database at `<dataDir>`.
        quarantinedCorruptDir = quarantineCorruptPgliteDir(normalizedDataDir);
        const freshOpened = await openDiskPgliteWithSanityCheck(normalizedDataDir, diskStartParams);
        client = freshOpened.client;
        const freshDb = drizzlePglite(client, { schema });
        await migratePglite(freshDb, { migrationsFolder });
      }
    }
  } catch (error) {
    lock?.release();
    throw error;
  }

  // Serialize embedded PGlite operations inside the single owner process.
  let queueTail: Promise<unknown> = Promise.resolve();
  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queueTail.then(fn, fn);
    queueTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  let closed = false;
  const execRawDiskCheckpoint = async (): Promise<void> => {
    if (isMemory) {
      return;
    }
    await client.exec('CHECKPOINT;');
  };

  const db = drizzlePglite(client, { schema });
  const worlds = new DrizzleWorldRepository(
    db,
    serialize,
    isMemory ? undefined : execRawDiskCheckpoint,
  );

  return {
    driver: 'pglite',
    dataDir: normalizedDataDir,
    quarantinedCorruptDir,
    worlds,
    async migrate() {
      await serialize(() => migratePglite(db, { migrationsFolder }));
    },
    async checkpoint() {
      if (isMemory || closed) {
        return;
      }
      await serialize(execRawDiskCheckpoint);
    },
    async healthCheck() {
      await serialize(() => db.execute(sql`SELECT 1`));
      return true;
    },
    async close() {
      if (closed) {
        return;
      }
      closed = true;
      try {
        if (!isMemory) {
          try {
            await serialize(execRawDiskCheckpoint);
          } catch {
            // Best-effort final CHECKPOINT; never block client.close() or lock release.
          }
        } else {
          await queueTail;
        }
        await client.close();
      } finally {
        lock?.release();
      }
    },
  };
}

export async function createPersistenceFromEnv(env: NodeJS.ProcessEnv = process.env): Promise<Persistence> {
  return createPersistence(resolvePersistenceConfigFromEnv(env));
}
