import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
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
      worlds,
      async migrate() {
        await migratePg(db, { migrationsFolder });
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
  const lock: PgliteDirectoryLock | null = isMemory ? null : acquirePgliteDirectoryLock(rawDataDir);

  let client: PGlite;
  try {
    client = isMemory ? new PGlite() : new PGlite(lock?.dataDir ?? rawDataDir);
    await client.waitReady;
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

  const db = drizzlePglite(client, { schema });
  const worlds = new DrizzleWorldRepository(db, serialize);
  let closed = false;

  return {
    driver: 'pglite',
    dataDir: lock ? lock.dataDir : null,
    worlds,
    async migrate() {
      await serialize(() => migratePglite(db, { migrationsFolder }));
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
        await queueTail;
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
