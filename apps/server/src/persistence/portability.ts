import { z } from 'zod';
import {
  CatalogIdSchema,
  CommandBatchSchema,
  CompletedWeekReplaySnapshotSchema,
  MINUTES_PER_WEEK,
  WorldIdSchema,
  asSimMinute,
  type CatalogId,
  type CommandBatch,
  type CompletedWeekReplaySnapshot,
  type ErrorCode,
  type WorldId,
} from '@airline-tycoon/shared';
import {
  PersistenceConflictError,
  type PersistedCommandRecord,
  type RestorePendingPlanInput,
  type WorldRecord,
  type WorldRepository,
} from '@airline-tycoon/database';
import {
  RULES_VERSION,
  STATE_SCHEMA_VERSION,
  applyCommandBatch,
  canonicalJsonStringify,
  computeWorldStateHash,
  createCatalogIndex,
  deserializeWorldStateFromJson,
  formatEventCursor,
  parseEventCursor,
  serializeCanonicalWorldState,
  serializeWorldStateToJson,
  sha256Bytes,
  stripHiddenRivalPendingRevisions,
  validateWorldStateInvariants,
  type CatalogIndex,
  type WorldInvariantCategory,
  type WorldState,
} from '@airline-tycoon/simulation';
import { recoverAuthoritativeWorldState } from './recovery.js';
import type { ShadowVault } from './shadowVault.js';

const PORTABILITY_UTF8_ENCODER = new TextEncoder();

export const SAVE_BUNDLE_FORMAT = 'airline-tycoon-save' as const;
export const SAVE_BUNDLE_VERSION = 1 as const;
export const DEFAULT_MAX_SAVE_BUNDLE_BYTES = 128 * 1024 * 1024; // 128 MiB

export class SaveImportValidationError extends Error {
  public readonly code: ErrorCode;
  public readonly reason: WorldInvariantCategory | 'BUNDLE_SIZE' | 'BUNDLE_SCHEMA' | 'HASH_MISMATCH';

  public constructor(
    code: ErrorCode,
    reason: WorldInvariantCategory | 'BUNDLE_SIZE' | 'BUNDLE_SCHEMA' | 'HASH_MISMATCH',
    message: string,
  ) {
    super(message);
    this.name = 'SaveImportValidationError';
    this.code = code;
    this.reason = reason;
  }
}

const ExportedCommandHistoryEntrySchema = z.object({
  commandId: z.string().min(1).max(128),
  sequence: z.number().int().min(1),
  airlineId: z.string().min(1).max(128),
  expectedVersion: z.number().int().min(0),
  batchId: z.string().min(1).max(128),
  payload: z.record(z.string(), z.unknown()),
  status: z.enum(['PENDING', 'APPLIED', 'REJECTED']),
  appliedVersion: z.number().int().min(0).nullable(),
});

const ExportedPendingPlanBatchSchema = z.object({
  batch: CommandBatchSchema,
  queueOrder: z.number().int().min(0),
  planRevision: z.number().int().min(1),
  idempotencyKey: z.string().min(1).max(128).nullable().optional(),
  label: z.string().min(1).max(160).nullable().optional(),
});

const ExportedWeeklyReportEntrySchema = z.object({
  week: z.number().int().min(0),
  airlineId: z.string().min(1).max(128),
  metricsJson: z.record(z.string(), z.unknown()),
});

export const WorldSaveBundleSchema = z.object({
  format: z.literal(SAVE_BUNDLE_FORMAT),
  bundleVersion: z.literal(SAVE_BUNDLE_VERSION),
  exportedVersion: z.number().int().min(0),
  planQueueRevision: z.number().int().min(0).optional(),
  schemaVersion: z.number().int().min(1),
  rulesVersion: z.string().min(1).max(160),
  catalogId: CatalogIdSchema,
  catalogVersion: z.string().min(1).max(128),
  world: z.object({
    id: WorldIdSchema,
    ownerId: z.string().min(1).max(128),
    name: z.string().min(1).max(200),
    seed: z.string().min(1).max(256),
    simMinute: z.number().int().min(0),
    eventCursor: z.string().min(5).max(96),
  }),
  stateHash: z.string().regex(/^[a-f0-9]{64}$/),
  state: z.record(z.string(), z.unknown()),
  commandHistory: z.array(ExportedCommandHistoryEntrySchema).optional(),
  pendingCommandBatches: z.array(ExportedPendingPlanBatchSchema).optional(),
  weeklyReports: z.array(ExportedWeeklyReportEntrySchema).optional(),
  lastWeekReplay: CompletedWeekReplaySnapshotSchema.nullable().optional(),
});

export type WorldSaveBundle = z.infer<typeof WorldSaveBundleSchema>;

export interface ExportWorldResult {
  readonly bundle: WorldSaveBundle;
  /** Canonical driver-agnostic JSON string with explicit decimal strings for all bigint values. */
  readonly json: string;
}

/**
 * Exports a consistent driver-agnostic JSON save bundle at the world's committed cursor:
 * - Rejects export if world is not in `READY` status
 * - Recovers authoritative state (replaying any post-checkpoint chunks if needed)
 * - Materializes a checkpoint at the committed cursor in persistence if not yet stored
 * - Encodes all `bigint` monetary/metric values as explicit decimal strings.
 */
export async function exportWorld(params: {
  readonly repo: WorldRepository;
  readonly worldId: WorldId;
  readonly catalog?: CatalogIndex;
  readonly includeCommandHistory?: boolean;
}): Promise<ExportWorldResult> {
  const { repo, worldId } = params;
  const includeHistory = params.includeCommandHistory ?? true;

  const worldMeta = await repo.getWorld(worldId);
  if (!worldMeta) {
    throw new SaveImportValidationError('NOT_FOUND', 'BUNDLE_SCHEMA', `World "${worldId}" not found`);
  }
  if (worldMeta.status !== 'READY') {
    throw new PersistenceConflictError(
      'WORLD_BUSY',
      `World "${worldId}" cannot be exported while in status "${worldMeta.status}"`,
    );
  }

  const recovered = await recoverAuthoritativeWorldState({
    repo,
    worldId,
    ...(params.catalog ? { catalog: params.catalog } : {}),
  });

  const invariantCheck = validateWorldStateInvariants({
    state: recovered.state,
    catalog: recovered.catalog,
  });
  if (!invariantCheck.ok) {
    throw new PersistenceConflictError(
      'INVARIANT_VIOLATION',
      `Refusing to export world "${worldId}" with broken invariant (${invariantCheck.violation.category}): ${invariantCheck.violation.message}`,
    );
  }

  const stateJson = serializeWorldStateToJson(recovered.state);
  const stateHash = computeWorldStateHash(recovered.state);

  if (recovered.replayedChunks > 0) {
    await repo.materializeSnapshot({
      worldId,
      expectedVersion: recovered.world.currentVersion,
      schemaVersion: recovered.state.schemaVersion,
      stateJson,
      stateHash,
    });
  }

  let commandHistory: z.infer<typeof ExportedCommandHistoryEntrySchema>[] | undefined;
  if (includeHistory) {
    const fullLog = await repo.loadReplayLog(worldId, -1);
    commandHistory = fullLog.commands.map((c: PersistedCommandRecord) => ({
      commandId: c.commandId,
      sequence: c.sequence,
      airlineId: c.airlineId,
      expectedVersion: c.expectedVersion,
      batchId: c.batchId,
      payload:
        typeof c.payload === 'object' && c.payload !== null && !Array.isArray(c.payload)
          ? (c.payload as Record<string, unknown>)
          : {},
      status: c.status,
      appliedVersion: c.appliedVersion,
    }));
  }

  const pendingPlans = await repo.listPendingPlans(worldId, recovered.world.currentVersion);
  const exportedPendingBatches: z.infer<typeof ExportedPendingPlanBatchSchema>[] = pendingPlans.map(
    (plan) => ({
      batch: plan.batch,
      queueOrder: plan.queueOrder,
      planRevision: plan.planRevision,
      idempotencyKey: plan.idempotencyKey,
      label: plan.label,
    }),
  );

  const persistedWeeklyReports = await repo.listWeeklyReports(worldId);
  const exportedWeeklyReports: z.infer<typeof ExportedWeeklyReportEntrySchema>[] =
    persistedWeeklyReports.map((r) => ({
      week: r.week,
      airlineId: r.airlineId,
      metricsJson:
        typeof r.metricsJson === 'object' && r.metricsJson !== null && !Array.isArray(r.metricsJson)
          ? (r.metricsJson as Record<string, unknown>)
          : {},
    }));

  const replayRow = await repo.getLastWeekReplay(worldId);
  const parsedLastWeekReplay = replayRow
    ? CompletedWeekReplaySnapshotSchema.safeParse(replayRow.payloadJson)
    : null;
  const exportedLastWeekReplay: CompletedWeekReplaySnapshot | null =
    parsedLastWeekReplay && parsedLastWeekReplay.success ? parsedLastWeekReplay.data : null;

  const bundle: WorldSaveBundle = {
    format: SAVE_BUNDLE_FORMAT,
    bundleVersion: SAVE_BUNDLE_VERSION,
    exportedVersion: recovered.world.currentVersion,
    planQueueRevision: recovered.world.planQueueRevision,
    schemaVersion: recovered.state.schemaVersion,
    rulesVersion: recovered.state.rulesVersion,
    catalogId: recovered.state.catalogId,
    catalogVersion: recovered.state.catalogVersion,
    world: {
      id: recovered.world.id,
      ownerId: recovered.world.ownerId,
      name: recovered.world.name,
      seed: recovered.world.seed,
      simMinute: Number(recovered.state.clock.simMinute),
      eventCursor: formatEventCursor(recovered.state.clock),
    },
    stateHash,
    state: stateJson,
    ...(commandHistory !== undefined ? { commandHistory } : {}),
    ...(exportedPendingBatches.length > 0
      ? { pendingCommandBatches: exportedPendingBatches }
      : {}),
    ...(exportedWeeklyReports.length > 0 ? { weeklyReports: exportedWeeklyReports } : {}),
    ...(exportedLastWeekReplay !== null ? { lastWeekReplay: exportedLastWeekReplay } : {}),
  };

  return {
    bundle,
    json: canonicalJsonStringify(bundle),
  };
}

export interface ImportWorldResult {
  readonly world: WorldRecord;
  readonly state: WorldState;
  readonly stateHash: string;
  readonly canonicalStateBytes: Uint8Array;
}

async function resolveImportCatalog(
  repo: WorldRepository,
  catalogId: CatalogId,
  catalogVersion: string,
  provided?: CatalogIndex,
): Promise<CatalogIndex> {
  if (provided) {
    if (provided.catalogId !== catalogId || provided.version !== catalogVersion) {
      throw new SaveImportValidationError(
        'INVALID_INPUT',
        'VERSION_COMPATIBILITY',
        `Save bundle expects catalog ${catalogId}@${catalogVersion}, host provided ${provided.catalogId}@${provided.version}`,
      );
    }
    return provided;
  }
  const dbCatalog = await repo.getCatalogBundle(catalogId);
  if (!dbCatalog) {
    throw new SaveImportValidationError(
      'INVALID_INPUT',
      'VERSION_COMPATIBILITY',
      `Save bundle requires unknown catalog "${catalogId}"`,
    );
  }
  if (dbCatalog.bundle.version !== catalogVersion) {
    throw new SaveImportValidationError(
      'INVALID_INPUT',
      'VERSION_COMPATIBILITY',
      `Save bundle expects catalog ${catalogId}@${catalogVersion}, database holds version ${dbCatalog.bundle.version}`,
    );
  }
  return createCatalogIndex(dbCatalog.bundle);
}

/**
 * Validates and imports a driver-agnostic save bundle into persistence as an active `READY` world:
 * 1. Enforces payload byte size bound and strict Zod envelope schema (no executable content)
 * 2. Verifies schemaVersion, rulesVersion, and catalog compatibility
 * 3. Deserializes WorldState (checking decimal-string bigint representation) and verifies `stateHash`
 * 4. Runs full domain invariant verification (seats, manifests, revenue splits, double-entry ledger
 *    + fleet book-value reconciliation, circular location continuity, event queue monotonicity,
 *    service/aircraft lifecycles, and global rolling airport slots) BEFORE writing to the database.
 */
export async function importWorld(params: {
  readonly repo: WorldRepository;
  readonly bundleInput: unknown;
  readonly catalog?: CatalogIndex;
  readonly newWorldId?: WorldId;
  readonly ownerId?: string;
  readonly maxBytes?: number;
  readonly shadowVault?: ShadowVault;
}): Promise<ImportWorldResult> {
  const { repo, bundleInput } = params;
  const maxBytes = params.maxBytes ?? DEFAULT_MAX_SAVE_BUNDLE_BYTES;

  let rawDecoded: unknown;
  if (typeof bundleInput === 'string') {
    const byteLength = Buffer.byteLength(bundleInput, 'utf8');
    if (byteLength > maxBytes) {
      throw new SaveImportValidationError(
        'INVALID_INPUT',
        'BUNDLE_SIZE',
        `Save bundle size (${String(byteLength)} bytes) exceeds maximum allowed (${String(maxBytes)} bytes)`,
      );
    }
    try {
      rawDecoded = JSON.parse(bundleInput);
    } catch (err) {
      throw new SaveImportValidationError(
        'INVALID_INPUT',
        'BUNDLE_SCHEMA',
        `Invalid JSON in save bundle: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  } else {
    if (typeof bundleInput !== 'object' || bundleInput === null) {
      throw new SaveImportValidationError(
        'INVALID_INPUT',
        'BUNDLE_SCHEMA',
        'Save bundle input must be a JSON string or non-null object',
      );
    }
    const serialized = JSON.stringify(bundleInput);
    const byteLength = Buffer.byteLength(serialized, 'utf8');
    if (byteLength > maxBytes) {
      throw new SaveImportValidationError(
        'INVALID_INPUT',
        'BUNDLE_SIZE',
        `Save bundle size (${String(byteLength)} bytes) exceeds maximum allowed (${String(maxBytes)} bytes)`,
      );
    }
    rawDecoded = bundleInput;
  }

  const parsedEnvelope = WorldSaveBundleSchema.safeParse(rawDecoded);
  if (!parsedEnvelope.success) {
    throw new SaveImportValidationError(
      'INVALID_INPUT',
      'BUNDLE_SCHEMA',
      `Save bundle schema validation failed: ${parsedEnvelope.error.issues[0]?.message ?? 'invalid shape'}`,
    );
  }
  const bundle = parsedEnvelope.data;

  if (bundle.schemaVersion !== STATE_SCHEMA_VERSION) {
    throw new SaveImportValidationError(
      'INVALID_INPUT',
      'VERSION_COMPATIBILITY',
      `Unsupported save schemaVersion ${String(bundle.schemaVersion)}, expected ${String(STATE_SCHEMA_VERSION)}`,
    );
  }
  if (bundle.rulesVersion !== RULES_VERSION) {
    throw new SaveImportValidationError(
      'INVALID_INPUT',
      'VERSION_COMPATIBILITY',
      `Incompatible save rulesVersion "${bundle.rulesVersion}", expected "${RULES_VERSION}"`,
    );
  }

  const catalog = await resolveImportCatalog(
    repo,
    bundle.catalogId,
    bundle.catalogVersion,
    params.catalog,
  );

  let decodedState: WorldState;
  try {
    decodedState = deserializeWorldStateFromJson(bundle.state);
  } catch (err) {
    throw new SaveImportValidationError(
      'INVALID_INPUT',
      'BUNDLE_SCHEMA',
      `Failed to deserialize WorldState from save bundle: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // Verify header consistency between outer bundle metadata and inner authoritative state.
  if (
    decodedState.worldId !== bundle.world.id ||
    decodedState.currentVersion !== bundle.exportedVersion ||
    decodedState.schemaVersion !== bundle.schemaVersion ||
    decodedState.rulesVersion !== bundle.rulesVersion ||
    decodedState.catalogId !== bundle.catalogId ||
    decodedState.catalogVersion !== bundle.catalogVersion ||
    Number(decodedState.clock.simMinute) !== bundle.world.simMinute ||
    formatEventCursor(decodedState.clock) !== bundle.world.eventCursor
  ) {
    throw new SaveImportValidationError(
      'INVALID_INPUT',
      'BUNDLE_SCHEMA',
      'Save bundle header metadata disagrees with embedded WorldState',
    );
  }

  try {
    parseEventCursor(bundle.world.eventCursor);
  } catch (err) {
    throw new SaveImportValidationError(
      'INVALID_INPUT',
      'BUNDLE_SCHEMA',
      err instanceof Error ? err.message : 'Invalid eventCursor in save bundle',
    );
  }

  const computedHash = computeWorldStateHash(decodedState);
  if (computedHash !== bundle.stateHash) {
    throw new SaveImportValidationError(
      'INVALID_INPUT',
      'HASH_MISMATCH',
      `Save bundle stateHash mismatch: expected ${bundle.stateHash}, computed ${computedHash}`,
    );
  }

  const invariantCheck = validateWorldStateInvariants({
    state: decodedState,
    catalog,
  });
  if (!invariantCheck.ok) {
    throw new SaveImportValidationError(
      'INVALID_INPUT',
      invariantCheck.violation.category,
      `Imported world failed invariant (${invariantCheck.violation.category}): ${invariantCheck.violation.message}`,
    );
  }

  const targetWorldId = params.newWorldId ?? decodedState.worldId;
  const targetOwnerId = params.ownerId ?? decodedState.ownerId;

  // When importing under a new worldId, remap `worldId` inside any queued `command_batch` envelopes
  // (e.g. pending AI batches sitting between priority 30 and priority 40) so they remain valid.
  const remappedEventQueue =
    targetWorldId === decodedState.worldId
      ? decodedState.eventQueue
      : decodedState.eventQueue.map((ev) => {
          if (ev.kind !== 'command_batch') {
            return ev;
          }
          const batchObj = ev.payload.batch as
            | { readonly id?: unknown; readonly commands?: readonly unknown[] }
            | undefined;
          if (!batchObj || !Array.isArray(batchObj.commands)) {
            return ev;
          }
          const remappedCommands = batchObj.commands.map((cmd): unknown => {
            if (typeof cmd === 'object' && cmd !== null && !Array.isArray(cmd)) {
              return {
                ...(cmd as Record<string, unknown>),
                worldId: targetWorldId,
              };
            }
            return cmd;
          });
          return {
            ...ev,
            payload: {
              ...ev.payload,
              batch: {
                ...batchObj,
                commands: remappedCommands,
              },
            },
          };
        });

  const finalState: WorldState = {
    ...decodedState,
    worldId: targetWorldId,
    ownerId: targetOwnerId,
    status: 'READY',
    eventQueue: remappedEventQueue,
  };

  // Remap worldId and sequentially re-validate any mid-turn unclaimed PENDING plans BEFORE writing to persistence.
  const remappedPendingPlans: RestorePendingPlanInput[] = [];
  if (bundle.pendingCommandBatches && bundle.pendingCommandBatches.length > 0) {
    const sortedPending = [...bundle.pendingCommandBatches].sort((a, b) =>
      a.queueOrder !== b.queueOrder
        ? a.queueOrder - b.queueOrder
        : a.batch.id.localeCompare(b.batch.id),
    );
    const humanAirline = Object.values(finalState.airlines).find((a) => a.isHuman);
    if (!humanAirline) {
      throw new SaveImportValidationError(
        'INVALID_INPUT',
        'BUNDLE_SCHEMA',
        'Cannot import pendingCommandBatches into a world without a human player airline',
      );
    }

    const nextBoundaryMinute = asSimMinute(
      Math.ceil(Number(finalState.clock.simMinute) / MINUTES_PER_WEEK) * MINUTES_PER_WEEK,
    );
    let workingState = stripHiddenRivalPendingRevisions(finalState, humanAirline.id);

    for (const pending of sortedPending) {
      for (const env of pending.batch.commands) {
        if (env.airlineId !== humanAirline.id) {
          throw new SaveImportValidationError(
            'INVALID_INPUT',
            'BUNDLE_SCHEMA',
            `Imported pending batch "${pending.batch.id}" contains non-player command "${env.id}"`,
          );
        }
        if (env.expectedVersion !== finalState.currentVersion) {
          throw new SaveImportValidationError(
            'INVALID_INPUT',
            'BUNDLE_SCHEMA',
            `Imported pending batch "${pending.batch.id}" expectedVersion ${String(env.expectedVersion)} disagrees with exportedVersion ${String(finalState.currentVersion)}`,
          );
        }
      }

      const remappedBatch: CommandBatch = {
        id: pending.batch.id,
        commands: pending.batch.commands.map((env) => ({
          ...env,
          worldId: targetWorldId,
          expectedVersion: finalState.currentVersion,
        })),
      };

      const check = applyCommandBatch({
        state: workingState,
        batch: remappedBatch,
        catalog,
        nextBoundaryMinute,
        materializeOccurrences: true,
      });
      if (!check.ok) {
        throw new SaveImportValidationError(
          'INVALID_INPUT',
          'BUNDLE_SCHEMA',
          `Imported pending batch "${pending.batch.id}" failed domain validation (${check.error.code}): ${check.error.message}`,
        );
      }
      workingState = check.state;
      remappedPendingPlans.push({
        batch: remappedBatch,
        queueOrder: pending.queueOrder,
        planRevision: pending.planRevision,
        idempotencyKey: pending.idempotencyKey ?? null,
        label: pending.label ?? null,
      });
    }
  }

  const finalPlanQueueRevision =
    bundle.planQueueRevision !== undefined
      ? Math.max(bundle.planQueueRevision, remappedPendingPlans.length)
      : remappedPendingPlans.length;

  const finalCanonicalJson = serializeCanonicalWorldState(finalState);
  const canonicalStateBytes = PORTABILITY_UTF8_ENCODER.encode(finalCanonicalJson);
  const finalStateHash = sha256Bytes(canonicalStateBytes);
  const finalStateJson = JSON.parse(finalCanonicalJson) as Record<string, unknown>;
  const finalCursor = formatEventCursor(finalState.clock);

  const worldRecord = await repo.createWorld({
    id: targetWorldId,
    ownerId: targetOwnerId,
    name: finalState.name,
    seed: finalState.seed,
    rulesVersion: finalState.rulesVersion,
    catalogId: finalState.catalogId,
    catalogVersion: finalState.catalogVersion,
    schemaVersion: finalState.schemaVersion,
    initialStateJson: finalStateJson,
    initialStateHash: finalStateHash,
    initialVersion: finalState.currentVersion,
    initialPlanQueueRevision: finalPlanQueueRevision,
    simMinute: asSimMinute(Number(finalState.clock.simMinute)),
    eventCursor: finalCursor,
    ...(remappedPendingPlans.length > 0 ? { initialPendingPlans: remappedPendingPlans } : {}),
    ...(bundle.weeklyReports && bundle.weeklyReports.length > 0
      ? { initialWeeklyReports: bundle.weeklyReports }
      : {}),
    ...(bundle.lastWeekReplay
      ? {
          initialLastWeekReplay: {
            weekIndex: bundle.lastWeekReplay.weekIndex,
            stateVersion: finalState.currentVersion,
            payloadJson: bundle.lastWeekReplay,
          },
        }
      : {}),
  });

  if (params.shadowVault) {
    await params.shadowVault.writeWorldSnapshot({
      worldId: worldRecord.id,
      version: worldRecord.currentVersion,
      planQueueRevision: finalPlanQueueRevision,
      pendingPlans: remappedPendingPlans.map((p) => ({
        batch: p.batch,
        queueOrder: p.queueOrder,
        planRevision: p.planRevision,
        idempotencyKey: p.idempotencyKey ?? null,
        label: p.label ?? null,
      })),
      lastWeekReplay: bundle.lastWeekReplay ?? null,
      stateHash: finalStateHash,
      canonicalStateBytes,
    });
  }

  return {
    world: worldRecord,
    state: finalState,
    stateHash: finalStateHash,
    canonicalStateBytes,
  };
}
