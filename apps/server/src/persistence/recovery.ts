import {
  CommandSchema,
  asAirlineId,
  asBatchId,
  asCommandId,
  asWorldId,
  type CommandBatch,
  type CommandEnvelope,
  type WorldId,
} from '@airline-tycoon/shared';
import { createWorldAiPlanningHook } from '@airline-tycoon/ai';
import {
  PersistenceConflictError,
  PersistenceNotFoundError,
  type PersistedCommandRecord,
  type PersistedEventRecord,
  type WorldRecord,
  type WorldRepository,
} from '@airline-tycoon/database';
import {
  EVENT_PRIORITY,
  RULES_VERSION,
  STATE_SCHEMA_VERSION,
  advanceTo,
  computeWorldStateHash,
  createCatalogIndex,
  createInitialWorldState,
  deserializeWorldStateFromJson,
  formatEventCursor,
  parseEventCursor,
  serializeCanonicalWorldState,
  sha256Bytes,
  type CatalogIndex,
  type CreateInitialWorldStateInput,
  type EventPriorityCode,
  type InitialWorldStateResult,
  type WorldState,
} from '@airline-tycoon/simulation';
import type { ShadowVault } from './shadowVault.js';
import { nowMs, roundMs } from '../telemetry/perf.js';

const RECOVERY_UTF8_ENCODER = new TextEncoder();

const RECOVERY_AI_PLANNING_HOOK = createWorldAiPlanningHook();

export class CheckpointCorruptionError extends Error {
  public readonly worldId: WorldId;

  public constructor(worldId: WorldId, message: string) {
    super(message);
    this.name = 'CheckpointCorruptionError';
    this.worldId = worldId;
  }
}

export interface PersistedWorldCreationPerf {
  readonly initialWorldSeedMs: number;
  readonly stateHashMs: number;
  readonly dbPersistMs: number;
}

export interface PersistedWorldCreationResult {
  readonly world: WorldRecord;
  readonly state: WorldState;
  readonly stateHash: string;
  readonly canonicalStateBytes: Uint8Array;
  readonly perf: PersistedWorldCreationPerf;
}

/**
 * Creates a new authoritative WorldState at (0, 30, 0) and persists the world row,
 * version-0 verified checkpoint, and initial equity funding ledger entries atomically.
 * Encodes canonical UTF-8 state bytes once for both SHA-256 and zero-copy shadow vault persistence.
 */
export async function createPersistedWorld(params: {
  readonly repo: WorldRepository;
  readonly input: CreateInitialWorldStateInput;
  readonly shadowVault?: ShadowVault;
  readonly autosaveEnabled?: boolean;
  readonly transformInitialState?: (
    initial: InitialWorldStateResult,
  ) => InitialWorldStateResult;
}): Promise<PersistedWorldCreationResult> {
  const { repo, input, shadowVault, autosaveEnabled, transformInitialState } = params;
  const tSeed = nowMs();
  const baseInitial = createInitialWorldState(input);
  const { state, ledgerEntries } = transformInitialState
    ? transformInitialState(baseInitial)
    : baseInitial;
  const initialWorldSeedMs = roundMs(nowMs() - tSeed);

  const tHash = nowMs();
  const canonicalJson = serializeCanonicalWorldState(state);
  const canonicalStateBytes = RECOVERY_UTF8_ENCODER.encode(canonicalJson);
  const stateHash = sha256Bytes(canonicalStateBytes);
  const stateJson = JSON.parse(canonicalJson) as Record<string, unknown>;
  const eventCursor = formatEventCursor(state.clock);
  const stateHashMs = roundMs(nowMs() - tHash);

  const tPersist = nowMs();
  const world = await repo.createWorld({
    id: state.worldId,
    ownerId: state.ownerId,
    name: state.name,
    seed: state.seed,
    rulesVersion: state.rulesVersion,
    catalogId: state.catalogId,
    catalogVersion: state.catalogVersion,
    schemaVersion: state.schemaVersion,
    initialStateJson: stateJson,
    initialStateHash: stateHash,
    initialVersion: 0,
    simMinute: state.clock.simMinute,
    eventCursor,
    ...(autosaveEnabled !== undefined ? { autosaveEnabled } : {}),
    initialLedgerEntries: ledgerEntries.map((entry) => ({
      entryId: entry.entryId,
      airlineId: entry.airlineId,
      account: entry.account,
      debitCents: entry.debitCents,
      creditCents: entry.creditCents,
      transactionId: entry.transactionId,
      settlementId: entry.settlementId,
    })),
  });

  if (shadowVault) {
    await shadowVault.writeWorldSnapshot({
      worldId: world.id,
      version: world.currentVersion,
      stateHash,
      canonicalStateBytes,
    });
  }
  const dbPersistMs = roundMs(nowMs() - tPersist);

  return {
    world,
    state,
    stateHash,
    canonicalStateBytes,
    perf: {
      initialWorldSeedMs,
      stateHashMs,
      dbPersistMs,
    },
  };
}

export interface RecoveredWorldPerf {
  readonly dbReadAndParseMs: number;
  readonly catalogIndexBuildMs: number;
  readonly stateHashMs: number;
  readonly replayMs: number;
}

export interface RecoveredWorldResult {
  readonly world: WorldRecord;
  readonly catalog: CatalogIndex;
  readonly catalogBundleReady: boolean;
  readonly state: WorldState;
  readonly stateHash: string;
  readonly checkpointVersion: number;
  readonly replayedChunks: number;
  readonly perf: RecoveredWorldPerf;
}

async function resolveWorldCatalog(
  repo: WorldRepository,
  world: WorldRecord,
  provided?: CatalogIndex,
): Promise<CatalogIndex> {
  if (provided) {
    if (provided.catalogId !== world.catalogId || provided.version !== world.catalogVersion) {
      throw new PersistenceConflictError(
        'INVARIANT_VIOLATION',
        `Catalog mismatch for world "${world.id}": expected ${world.catalogId}@${world.catalogVersion}, got ${provided.catalogId}@${provided.version}`,
      );
    }
    return provided;
  }
  const persistedCatalog = await repo.getCatalogBundle(world.catalogId);
  if (!persistedCatalog) {
    throw new PersistenceNotFoundError(
      `Catalog "${world.catalogId}" required by world "${world.id}" is missing from persistence`,
    );
  }
  if (persistedCatalog.bundle.version !== world.catalogVersion) {
    throw new PersistenceConflictError(
      'INVARIANT_VIOLATION',
      `Catalog "${world.catalogId}" version mismatch: world pinned "${world.catalogVersion}", database holds "${persistedCatalog.bundle.version}"`,
    );
  }
  return createCatalogIndex(persistedCatalog.bundle);
}

/**
 * Recovers authoritative WorldState at the durable committed cursor (`worlds.current_version`, `worlds.event_cursor`):
 * 1. Always verifies `computeWorldStateHash(checkpoint) === storedHash` before accepting the snapshot.
 * 2. Validates pinned `rulesVersion`, `schemaVersion`, and `catalogVersion`.
 * 3. If `checkpoint.version < world.currentVersion`, deterministically replays intervening committed
 *    batches and events in version/sequence order up to `world.eventCursor` in memory—never inserting
 *    duplicate ledger rows or re-executing already-settled IDs.
 */
export async function recoverAuthoritativeWorldState(params: {
  readonly repo: WorldRepository;
  readonly worldId: WorldId;
  readonly catalog?: CatalogIndex;
}): Promise<RecoveredWorldResult> {
  const { repo, worldId } = params;
  const tDbLoad = nowMs();
  const checkpoint = await repo.loadCheckpoint(worldId);
  let dbReadAndParseMs = nowMs() - tDbLoad;

  let catalogIndexBuildMs = 0;
  let catalog: CatalogIndex;
  if (params.catalog) {
    catalog = await resolveWorldCatalog(repo, checkpoint.world, params.catalog);
  } else {
    const tCatDb = nowMs();
    const persistedCatalog = await repo.getCatalogBundle(checkpoint.world.catalogId);
    dbReadAndParseMs += nowMs() - tCatDb;
    if (!persistedCatalog) {
      throw new PersistenceNotFoundError(
        `Catalog "${checkpoint.world.catalogId}" required by world "${checkpoint.world.id}" is missing from persistence`,
      );
    }
    if (persistedCatalog.bundle.version !== checkpoint.world.catalogVersion) {
      throw new PersistenceConflictError(
        'INVARIANT_VIOLATION',
        `Catalog "${checkpoint.world.catalogId}" version mismatch: world pinned "${checkpoint.world.catalogVersion}", database holds "${persistedCatalog.bundle.version}"`,
      );
    }
    const tCatIdx = nowMs();
    catalog = createCatalogIndex(persistedCatalog.bundle);
    catalogIndexBuildMs = nowMs() - tCatIdx;
  }

  let checkpointState: WorldState;
  const tParse = nowMs();
  try {
    checkpointState = deserializeWorldStateFromJson(checkpoint.stateJson);
  } catch (err) {
    throw new CheckpointCorruptionError(
      worldId,
      `Failed to deserialize checkpoint v${String(checkpoint.version)} for world "${worldId}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  dbReadAndParseMs += nowMs() - tParse;

  const tHash = nowMs();
  const computedHash = computeWorldStateHash(checkpointState);
  let stateHashMs = nowMs() - tHash;
  if (computedHash !== checkpoint.stateHash) {
    throw new CheckpointCorruptionError(
      worldId,
      `Checkpoint hash mismatch on world "${worldId}" v${String(checkpoint.version)}: stored=${checkpoint.stateHash}, computed=${computedHash}`,
    );
  }

  if (checkpoint.schemaVersion !== STATE_SCHEMA_VERSION || checkpointState.schemaVersion !== STATE_SCHEMA_VERSION) {
    throw new CheckpointCorruptionError(
      worldId,
      `Unsupported checkpoint schemaVersion ${String(checkpoint.schemaVersion)} (expected ${String(STATE_SCHEMA_VERSION)})`,
    );
  }

  if (checkpointState.rulesVersion !== RULES_VERSION || checkpoint.world.rulesVersion !== RULES_VERSION) {
    throw new CheckpointCorruptionError(
      worldId,
      `Rules version mismatch on world "${worldId}": checkpoint=${checkpointState.rulesVersion}, host=${RULES_VERSION}`,
    );
  }

  if (checkpointState.currentVersion !== checkpoint.version) {
    throw new CheckpointCorruptionError(
      worldId,
      `Checkpoint internal currentVersion (${String(checkpointState.currentVersion)}) disagrees with snapshot row version (${String(checkpoint.version)})`,
    );
  }

  if (checkpoint.version > checkpoint.world.currentVersion) {
    throw new CheckpointCorruptionError(
      worldId,
      `Checkpoint version (${String(checkpoint.version)}) exceeds world currentVersion (${String(checkpoint.world.currentVersion)})`,
    );
  }

  const durableCursor = parseEventCursor(checkpoint.world.eventCursor);

  if (checkpoint.version === checkpoint.world.currentVersion) {
    const cpCursor = formatEventCursor(checkpointState.clock);
    if (cpCursor !== checkpoint.world.eventCursor) {
      throw new CheckpointCorruptionError(
        worldId,
        `Checkpoint cursor "${cpCursor}" disagrees with durable world cursor "${checkpoint.world.eventCursor}" at version ${String(checkpoint.version)}`,
      );
    }
    return {
      world: checkpoint.world,
      catalog,
      catalogBundleReady: true,
      state: checkpointState,
      stateHash: computedHash,
      checkpointVersion: checkpoint.version,
      replayedChunks: 0,
      perf: {
        dbReadAndParseMs: roundMs(dbReadAndParseMs),
        catalogIndexBuildMs: roundMs(catalogIndexBuildMs),
        stateHashMs: roundMs(stateHashMs),
        replayMs: 0,
      },
    };
  }

  // Post-checkpoint replay from (checkpoint.version + 1 .. checkpoint.world.currentVersion).
  const tReplayDb = nowMs();
  const replayLog = await repo.loadReplayLog(worldId, checkpoint.version);
  dbReadAndParseMs += nowMs() - tReplayDb;
  const tReplayStart = nowMs();

  const commandsByBatch = new Map<string, PersistedCommandRecord[]>();
  for (const cmdRow of replayLog.commands) {
    const list = commandsByBatch.get(cmdRow.batchId) ?? [];
    list.push(cmdRow);
    commandsByBatch.set(cmdRow.batchId, list);
  }

  // Order batches frozen into the queue at each version (expectedVersion in [checkpoint.version, currentVersion - 1]),
  // including any batch still PENDING inside an in-progress multi-chunk job, ordered by minimum command sequence.
  const batchesByFrozenVersion = new Map<number, CommandBatch[]>();
  const batchEntriesWithSeq = replayLog.batches
    .filter(
      (b) =>
        b.expectedVersion >= checkpoint.version &&
        b.expectedVersion < checkpoint.world.currentVersion &&
        (b.appliedVersion === null || b.appliedVersion > checkpoint.version),
    )
    .map((b) => {
      const cmdRows = [...(commandsByBatch.get(b.batchId) ?? [])].sort(
        (x, y) => x.sequence - y.sequence,
      );
      const minSeq = cmdRows[0]?.sequence ?? Number.MAX_SAFE_INTEGER;
      const envelopes: CommandEnvelope[] = cmdRows.map((c) => ({
        id: asCommandId(c.commandId),
        worldId: asWorldId(c.worldId),
        airlineId: asAirlineId(c.airlineId),
        expectedVersion: c.expectedVersion,
        command: CommandSchema.parse(c.payload),
      }));
      return {
        frozenAtVersion: b.expectedVersion,
        minSeq,
        batch: {
          id: asBatchId(b.batchId),
          commands: envelopes,
        },
      };
    })
    .sort((a, b) =>
      a.frozenAtVersion !== b.frozenAtVersion
        ? a.frozenAtVersion - b.frozenAtVersion
        : a.minSeq - b.minSeq,
    );

  for (const item of batchEntriesWithSeq) {
    if (item.batch.commands.length === 0) continue;
    const list = batchesByFrozenVersion.get(item.frozenAtVersion) ?? [];
    list.push(item.batch);
    batchesByFrozenVersion.set(item.frozenAtVersion, list);
  }

  const eventsByVersion = new Map<number, PersistedEventRecord[]>();
  for (const ev of replayLog.events) {
    const list = eventsByVersion.get(ev.version) ?? [];
    list.push(ev);
    eventsByVersion.set(ev.version, list);
  }

  let workingState = checkpointState;
  let replayedChunks = 0;

  const alreadyQueuedBatchIds = new Set<string>();
  for (const ev of workingState.eventQueue) {
    if (ev.kind === 'command_batch') {
      const b = ev.payload.batch as { id?: unknown } | undefined;
      if (typeof b?.id === 'string') {
        alreadyQueuedBatchIds.add(b.id);
      }
    }
  }

  for (let v = checkpoint.version + 1; v <= checkpoint.world.currentVersion; v += 1) {
    // Sort persisted events for version `v` in authoritative min-heap execution order:
    // (simMinute, priority, sequence, eventId) — since `sequence` is creation order and a
    // newly-staged priority-50 event created at priority-40 has a higher sequence than an
    // earlier-bootstrapped priority-60 demand_refresh event at the same simMinute.
    const rawVersionEvents = eventsByVersion.get(v) ?? [];
    const versionEvents = [...rawVersionEvents].sort((a, b) => {
      if (a.simMinute !== b.simMinute) {
        return a.simMinute - b.simMinute;
      }
      const prioA =
        typeof (a.payload as { priority?: unknown } | null)?.priority === 'number'
          ? ((a.payload as { priority: number }).priority)
          : EVENT_PRIORITY.DEPARTURES;
      const prioB =
        typeof (b.payload as { priority?: unknown } | null)?.priority === 'number'
          ? ((b.payload as { priority: number }).priority)
          : EVENT_PRIORITY.DEPARTURES;
      if (prioA !== prioB) {
        return prioA - prioB;
      }
      return a.sequence - b.sequence;
    });
    const candidateBatches = batchesByFrozenVersion.get(v - 1) ?? [];
    const versionBatches = candidateBatches.filter((b) => !alreadyQueuedBatchIds.has(b.id));
    for (const b of versionBatches) {
      alreadyQueuedBatchIds.add(b.id);
    }
    const isFinalVersion = v === checkpoint.world.currentVersion;

    const lastEv = versionEvents[versionEvents.length - 1];
    let targetMinute = durableCursor.simMinute;
    let targetPhase: EventPriorityCode = durableCursor.phase;

    if (!isFinalVersion) {
      if (lastEv) {
        targetMinute = lastEv.simMinute;
        const payloadObj =
          typeof lastEv.payload === 'object' && lastEv.payload !== null
            ? (lastEv.payload as { priority?: unknown })
            : undefined;
        const storedPriority =
          typeof payloadObj?.priority === 'number'
            ? (payloadObj.priority as EventPriorityCode)
            : EVENT_PRIORITY.DEPARTURES;
        targetPhase = storedPriority;
      } else {
        targetMinute = workingState.clock.simMinute;
        targetPhase = workingState.clock.phase;
      }
    }

    const step = advanceTo({
      state: {
        ...workingState,
        currentVersion: v - 1,
      },
      catalog,
      targetMinute,
      targetPhase,
      maxEvents: versionEvents.length,
      ...(versionBatches.length > 0 ? { commandBatches: versionBatches } : {}),
      aiPlanningHook: RECOVERY_AI_PLANNING_HOOK,
    });

    if (step.executedEvents.length !== versionEvents.length) {
      throw new CheckpointCorruptionError(
        worldId,
        `Replay event count mismatch at version ${String(v)}: expected ${String(versionEvents.length)}, executed ${String(step.executedEvents.length)}`,
      );
    }

    for (let i = 0; i < versionEvents.length; i += 1) {
      const expectedEv = versionEvents[i];
      const actualEv = step.executedEvents[i];
      if (
        !expectedEv ||
        !actualEv ||
        expectedEv.eventId !== actualEv.id ||
        expectedEv.simMinute !== actualEv.simMinute ||
        expectedEv.sequence !== actualEv.sequence ||
        expectedEv.type !== actualEv.kind
      ) {
        throw new CheckpointCorruptionError(
          worldId,
          `Replay determinism divergence at version ${String(v)} index ${String(i)} (expected "${expectedEv?.eventId ?? ''}", got "${actualEv?.id ?? ''}")`,
        );
      }
    }

    workingState = {
      ...step.state,
      currentVersion: v,
    };
    replayedChunks += 1;
  }

  const replayMs = nowMs() - tReplayStart;
  const finalCursorStr = formatEventCursor(workingState.clock);
  if (finalCursorStr !== checkpoint.world.eventCursor) {
    throw new CheckpointCorruptionError(
      worldId,
      `Replayed cursor "${finalCursorStr}" disagrees with durable world cursor "${checkpoint.world.eventCursor}"`,
    );
  }

  const tFinalHash = nowMs();
  const finalHash = computeWorldStateHash(workingState);
  stateHashMs += nowMs() - tFinalHash;

  return {
    world: checkpoint.world,
    catalog,
    catalogBundleReady: true,
    state: workingState,
    stateHash: finalHash,
    checkpointVersion: checkpoint.version,
    replayedChunks,
    perf: {
      dbReadAndParseMs: roundMs(dbReadAndParseMs),
      catalogIndexBuildMs: roundMs(catalogIndexBuildMs),
      stateHashMs: roundMs(stateHashMs),
      replayMs: roundMs(replayMs),
    },
  };
}
