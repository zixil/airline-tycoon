import {
  asSimMinute,
  type CatalogBundle,
  type CatalogId,
  type JobId,
  type WorldId,
} from '@airline-tycoon/shared';
import {
  createPersistence,
  loadCatalogFixture,
  resolveDefaultCatalogFixturePath,
  resolveMvp100CatalogFixturePath,
  resolvePersistenceConfigFromEnv,
  type LoadedCatalogFixture,
  type Persistence,
  type PersistenceConfig,
  type WorldRepository,
} from '@airline-tycoon/database';
import {
  computeWorldStateHash,
  createCatalogIndex,
  deserializeWorldStateFromJson,
  formatEventCursor,
  serializeCanonicalWorldState,
  sha256Bytes,
  validateWorldStateInvariants,
  type CatalogIndex,
} from '@airline-tycoon/simulation';
import { recoverAuthoritativeWorldState } from './recovery.js';
import {
  createShadowVaultForPersistence,
  type ShadowVault,
} from './shadowVault.js';

const BOOT_UTF8_ENCODER = new TextEncoder();
const BOOT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

export interface RecoveryNotice {
  readonly recoveredWorlds: number;
  readonly recoveredSaves: number;
  readonly quarantinedDir: string;
}

export interface StartupRecoveryResult {
  readonly recoveryNotice: RecoveryNotice | null;
  readonly interruptedJobIds: readonly JobId[];
  readonly resetWorldIds: readonly WorldId[];
}

export interface BootServerPersistenceOptions {
  readonly config?: PersistenceConfig;
  readonly env?: NodeJS.ProcessEnv;
  readonly shadowVault?: ShadowVault;
  readonly catalogFixtures?: readonly LoadedCatalogFixture[];
}

export interface BootServerPersistenceResult extends StartupRecoveryResult {
  readonly persistence: Persistence;
  readonly shadowVault: ShadowVault;
}

function buildKnownCatalogMap(
  extra?: readonly LoadedCatalogFixture[],
): ReadonlyMap<CatalogId, LoadedCatalogFixture> {
  const map = new Map<CatalogId, LoadedCatalogFixture>();
  const builtIns: readonly (() => LoadedCatalogFixture)[] = [
    () => loadCatalogFixture(resolveMvp100CatalogFixturePath()),
    () => loadCatalogFixture(resolveDefaultCatalogFixturePath()),
  ];

  for (const loadFn of builtIns) {
    try {
      const loaded = loadFn();
      map.set(loaded.bundle.catalogId, loaded);
    } catch {
      // Ignore if optional fixture path is unavailable in custom test working directory.
    }
  }

  if (extra) {
    for (const item of extra) {
      map.set(item.bundle.catalogId, item);
    }
  }
  return map;
}

async function ensureCatalogForRecoveredWorld(params: {
  readonly repo: WorldRepository;
  readonly catalogId: CatalogId;
  readonly catalogVersion: string;
  readonly knownCatalogs: ReadonlyMap<CatalogId, LoadedCatalogFixture>;
  readonly indexCache: Map<string, CatalogIndex>;
}): Promise<CatalogIndex | null> {
  const { repo, catalogId, catalogVersion, knownCatalogs, indexCache } = params;
  const cacheKey = `${catalogId}@${catalogVersion}`;
  const cachedIndex = indexCache.get(cacheKey);
  if (cachedIndex) {
    return cachedIndex;
  }

  let persisted = await repo.getCatalogBundle(catalogId);
  if (!persisted) {
    const known = knownCatalogs.get(catalogId);
    if (!known || known.bundle.version !== catalogVersion) {
      return null;
    }
    await repo.upsertCatalog(known.bundle, known.contentHash);
    persisted = { bundle: known.bundle, contentHash: known.contentHash };
  } else if (persisted.bundle.version !== catalogVersion) {
    return null;
  }

  const index = createCatalogIndex(persisted.bundle);
  indexCache.set(cacheKey, index);
  return index;
}

/**
 * Runs startup self-healing and power-outage recovery on an already-migrated `Persistence`:
 * 1. Always initializes `shadowVault` (sweeping orphaned `*.tmp` files).
 * 2. If `persistence.quarantinedCorruptDir !== null` (disk PGlite had fatal WAL / `pg_control` corruption):
 *    - Scans `<dataDir>-vault/worlds/`, decompresses & verifies SHA-256 `stateHash` + domain invariants
 *      (`.latest.json.gz` with automatic fallback to `.prev.json.gz`), re-persists all valid worlds into
 *      the fresh database, verifies any `saves/*.json.gz` blobs, runs `CHECKPOINT;`, and records `recoveryNotice`.
 * 3. When PGlite opens normally:
 *    - Sweeps any `worlds` or `jobs` (`advance_jobs`) row left in `RUNNING` / `PENDING` after an abrupt
 *      power loss back to a verified durable `READY` checkpoint and runs `CHECKPOINT;`.
 */
export async function runServerStartupRecovery(params: {
  readonly persistence: Persistence;
  readonly shadowVault: ShadowVault;
  readonly catalogFixtures?: readonly LoadedCatalogFixture[];
}): Promise<StartupRecoveryResult> {
  const { persistence, shadowVault } = params;
  await shadowVault.init();

  const knownCatalogs = buildKnownCatalogMap(params.catalogFixtures);
  const catalogIndexCache = new Map<string, CatalogIndex>();

  if (persistence.quarantinedCorruptDir !== null) {
    const worldIds = await shadowVault.listWorldIds();
    let recoveredWorlds = 0;

    for (const worldId of worldIds) {
      const verified = await shadowVault.readVerifiedWorldSnapshot(worldId);
      if (!verified) {
        continue;
      }

      const catalogIndex = await ensureCatalogForRecoveredWorld({
        repo: persistence.worlds,
        catalogId: verified.state.catalogId,
        catalogVersion: verified.state.catalogVersion,
        knownCatalogs,
        indexCache: catalogIndexCache,
      });
      if (!catalogIndex) {
        continue;
      }

      const invariantCheck = validateWorldStateInvariants({
        state: verified.state,
        catalog: catalogIndex,
      });
      if (!invariantCheck.ok) {
        continue;
      }

      await persistence.worlds.createWorld({
        id: verified.state.worldId,
        ownerId: verified.state.ownerId,
        name: verified.state.name,
        seed: verified.state.seed,
        rulesVersion: verified.state.rulesVersion,
        catalogId: verified.state.catalogId,
        catalogVersion: verified.state.catalogVersion,
        schemaVersion: verified.state.schemaVersion,
        initialStateJson: verified.stateJson,
        initialStateHash: verified.stateHash,
        initialVersion: verified.state.currentVersion,
        simMinute: asSimMinute(Number(verified.state.clock.simMinute)),
        eventCursor: formatEventCursor(verified.state.clock),
      });
      recoveredWorlds += 1;
    }

    const saveIds = await shadowVault.listSaveBlobs();
    let recoveredSaves = 0;
    for (const saveId of saveIds) {
      try {
        const rawBytes = await shadowVault.readSaveBlob(saveId);
        if (rawBytes) {
          JSON.parse(BOOT_UTF8_DECODER.decode(rawBytes));
          recoveredSaves += 1;
        }
      } catch {
        // Skip corrupt save blob during self-healing scan.
      }
    }

    await persistence.checkpoint();

    return {
      recoveryNotice: {
        recoveredWorlds,
        recoveredSaves,
        quarantinedDir: persistence.quarantinedCorruptDir,
      },
      interruptedJobIds: [],
      resetWorldIds: [],
    };
  }

  // Normal DB open: sweep any interrupted RUNNING / PENDING jobs & worlds back to last durable READY checkpoint.
  const swept = await persistence.worlds.recoverInterruptedRunningState();

  for (const item of swept.resetWorlds) {
    try {
      const worldRow = await persistence.worlds.getWorld(item.worldId);
      if (!worldRow) continue;

      const catalogIndex = await ensureCatalogForRecoveredWorld({
        repo: persistence.worlds,
        catalogId: worldRow.catalogId,
        catalogVersion: worldRow.catalogVersion,
        knownCatalogs,
        indexCache: catalogIndexCache,
      });

      const recovered = await recoverAuthoritativeWorldState({
        repo: persistence.worlds,
        worldId: item.worldId,
        ...(catalogIndex ? { catalog: catalogIndex } : {}),
      });

      const canonicalJson = serializeCanonicalWorldState(recovered.state);
      const canonicalStateBytes = BOOT_UTF8_ENCODER.encode(canonicalJson);
      const stateHash = sha256Bytes(canonicalStateBytes);

      if (recovered.replayedChunks > 0) {
        await persistence.worlds.materializeSnapshot({
          worldId: item.worldId,
          expectedVersion: recovered.world.currentVersion,
          schemaVersion: recovered.state.schemaVersion,
          stateJson: JSON.parse(canonicalJson) as Record<string, unknown>,
          stateHash,
        });
      }

      if (recovered.replayedChunks > 0 || !(await shadowVault.hasWorldSnapshot(item.worldId))) {
        await shadowVault.writeWorldSnapshot({
          worldId: item.worldId,
          version: recovered.world.currentVersion,
          stateHash,
          canonicalStateBytes,
        });
      }
    } catch {
      // If post-checkpoint intermediate rows were incomplete/unreplayable, roll back cleanly
      // to the latest verified durable snapshot row.
      if (item.latestSnapshotVersion !== null) {
        try {
          const cp = await persistence.worlds.loadCheckpoint(item.worldId);
          const cpState = deserializeWorldStateFromJson(cp.stateJson);
          if (computeWorldStateHash(cpState) === cp.stateHash) {
            await persistence.worlds.rollbackWorldToSnapshotVersion({
              worldId: item.worldId,
              snapshotVersion: cp.version,
              simMinute: cpState.clock.simMinute,
              eventCursor: formatEventCursor(cpState.clock),
            });
          }
        } catch {
          // Leave world reset if synthetic non-domain stateJson was used in low-level DB unit tests.
        }
      }
    }
  }

  if (swept.failedJobIds.length > 0 || swept.resetWorlds.length > 0) {
    await persistence.checkpoint();
  }

  return {
    recoveryNotice: null,
    interruptedJobIds: swept.failedJobIds,
    resetWorldIds: swept.resetWorlds.map((w) => w.worldId),
  };
}

export async function bootServerPersistence(
  options?: BootServerPersistenceOptions,
): Promise<BootServerPersistenceResult> {
  const config = options?.config ?? resolvePersistenceConfigFromEnv(options?.env ?? process.env);
  const persistence = await createPersistence(config);
  try {
    await persistence.migrate();
    const shadowVault = options?.shadowVault ?? createShadowVaultForPersistence(persistence);
    const startup = await runServerStartupRecovery({
      persistence,
      shadowVault,
      ...(options?.catalogFixtures ? { catalogFixtures: options.catalogFixtures } : {}),
    });
    return {
      persistence,
      shadowVault,
      recoveryNotice: startup.recoveryNotice,
      interruptedJobIds: startup.interruptedJobIds,
      resetWorldIds: startup.resetWorldIds,
    };
  } catch (err) {
    await persistence.close();
    throw err;
  }
}

export function toCatalogFixtureEntry(input: {
  readonly bundle: CatalogBundle;
  readonly contentHash: string;
}): LoadedCatalogFixture {
  return {
    bundle: input.bundle,
    contentHash: input.contentHash,
  };
}
