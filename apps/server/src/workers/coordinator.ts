import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import {
  MINUTES_PER_WEEK,
  asJobId,
  asSimMinute,
  type CatalogBundle,
  type CommandBatch,
  type JobId,
  type SimMinute,
  type WorldId,
} from '@airline-tycoon/shared';
import {
  PersistenceConflictError,
  PersistenceNotFoundError,
  type PersistedJobRecord,
  type WorldRecord,
  type WorldRepository,
} from '@airline-tycoon/database';
import {
  EVENT_PRIORITY,
  RULES_VERSION,
  STATE_SCHEMA_VERSION,
  compareClockPositions,
  createCatalogIndex,
  parseEventCursor,
  serializeWorldStateToJson,
  type EventPriorityCode,
  type SimulationProfileStage,
} from '@airline-tycoon/simulation';
import { CheckpointCorruptionError, recoverAuthoritativeWorldState } from '../persistence/recovery.js';
import type { ShadowVault } from '../persistence/shadowVault.js';
import type {
  CommittedWorldProjection,
  PlayerSaveSummary,
  SharedCatalogMatricesPayload,
} from './protocol.js';
import { prepareSharedCatalogMatrices } from './computePool.js';
import { WorldWorkerClient } from './workerClient.js';
import {
  emitPerfLog,
  nowMs,
  roundMs,
  startEventLoopLagMonitor,
  type RivalAiPerfEntry,
} from '../telemetry/perf.js';

export type CheckpointPolicy = 'week_boundaries' | 'every_chunk';

export interface TurnCommittedHookContext {
  readonly world: WorldRecord;
  readonly stateHash: string;
  readonly canonicalStateBytes: Uint8Array;
  readonly playerSaveSummary?: PlayerSaveSummary;
}

/**
 * Deterministic test hooks for fault-injection verification of ARCHITECTURE.md §3:
 * - CommitRejected rollback
 * - Lost CommitAccepted acknowledgement after durable DB commit
 * - Worker thread crash mid-job
 * - Stale fencing token race during lease reclaim.
 */
export interface AdvanceCoordinatorFaultHooks {
  onBeforeHostCommit?: (ctx: {
    readonly chunkIndex: number;
    readonly chunkId: string;
    readonly inputVersion: number;
    readonly proposedVersion: number;
    readonly fencingToken: string;
  }) => Promise<void> | void;
  onBeforeCommitAck?: (ctx: {
    readonly chunkIndex: number;
    readonly chunkId: string;
    readonly committedVersion: number;
    readonly fencingToken: string;
  }) => Promise<'deliver' | 'drop_ack'> | 'deliver' | 'drop_ack';
}

export interface ExecuteAdvanceJobOptions {
  readonly worldId: WorldId;
  readonly jobId: JobId;
  readonly targetMinute?: SimMinute;
  readonly targetPhase?: EventPriorityCode;
  readonly maxEventsPerChunk?: number;
  readonly checkpointPolicy?: CheckpointPolicy;
  readonly leaseDurationMs?: number;
  /** Optional heartbeat renewal cadence while awaiting long worker RPCs; defaults to `max(1_000, floor(leaseDurationMs / 3))` when `leaseDurationMs >= 1_000`. */
  readonly leaseRenewalIntervalMs?: number;
  readonly alreadyReclaimedFencingToken?: string;
  readonly faultHooks?: AdvanceCoordinatorFaultHooks;
  /** Optional `performance.now()` timestamp when the job was submitted, used to compute `queueWaitMs`. */
  readonly enqueuedAtMs?: number;
}

export interface AdvanceExecutionResult {
  readonly world: WorldRecord;
  readonly job: PersistedJobRecord;
  readonly chunksCommitted: number;
  readonly deduplicatedCompletedJob: boolean;
  readonly latestProjection: CommittedWorldProjection | null;
}

/**
 * Server-host orchestrator owning database transactions and fencing tokens across pure-compute
 * worker threads (ARCHITECTURE.md §3):
 * - Workers never open DB handles; host loads checkpoints + replay logs for cold workers
 * - Worker computes candidate chunk `(inputVersion, chunkId, fencingToken)`
 * - Host commits in a short transaction, then sends `CommitAccepted(chunkId, committedVersion, fencingToken)`
 * - Lost ack, CommitRejected, or worker crash immediately discards candidate state and reconciles
 *   from durable checkpoint + replay log before advancing further.
 */
export class FencedWorldAdvanceCoordinator {
  private readonly repo: WorldRepository;
  private readonly workerClient: WorldWorkerClient;
  private readonly shadowVault: ShadowVault | undefined;
  private readonly logger: FastifyBaseLogger | undefined;
  private onTurnCommitted: ((ctx: TurnCommittedHookContext) => Promise<void> | void) | undefined;
  private readonly catalogBundles = new Map<string, CatalogBundle>();
  private readonly sharedCatalogMatricesByKey = new Map<string, SharedCatalogMatricesPayload>();
  private sharedCatalogMatricesResolver:
    | ((
        bundle: CatalogBundle,
      ) => Promise<SharedCatalogMatricesPayload | undefined> | SharedCatalogMatricesPayload | undefined)
    | undefined;
  private readonly publishedProjections = new Map<WorldId, CommittedWorldProjection>();
  private readonly activeExecutions = new Set<Promise<AdvanceExecutionResult>>();
  private readonly defaultLeaseDurationMs: number;
  private closePromise: Promise<void> | null = null;

  public constructor(params: {
    readonly repo: WorldRepository;
    readonly workerClient?: WorldWorkerClient;
    readonly shadowVault?: ShadowVault;
    readonly logger?: FastifyBaseLogger;
    readonly onTurnCommitted?: (ctx: TurnCommittedHookContext) => Promise<void> | void;
    readonly catalogBundles?: readonly CatalogBundle[];
    readonly defaultLeaseDurationMs?: number;
  }) {
    this.repo = params.repo;
    this.workerClient = params.workerClient ?? new WorldWorkerClient();
    this.shadowVault = params.shadowVault;
    this.logger = params.logger;
    this.onTurnCommitted = params.onTurnCommitted;
    this.defaultLeaseDurationMs = params.defaultLeaseDurationMs ?? 30_000;
    if (params.catalogBundles) {
      for (const bundle of params.catalogBundles) {
        this.catalogBundles.set(bundle.catalogId, bundle);
      }
    }
  }

  public setOnTurnCommitted(
    hook: ((ctx: TurnCommittedHookContext) => Promise<void> | void) | undefined,
  ): void {
    this.onTurnCommitted = hook;
  }

  public registerSharedCatalogMatrices(
    catalogId: string,
    catalogVersion: string,
    payload: SharedCatalogMatricesPayload,
  ): void {
    this.sharedCatalogMatricesByKey.set(`${catalogId}@${catalogVersion}`, payload);
  }

  public setSharedCatalogMatricesResolver(
    resolver:
      | ((
          bundle: CatalogBundle,
        ) =>
          | Promise<SharedCatalogMatricesPayload | undefined>
          | SharedCatalogMatricesPayload
          | undefined)
      | undefined,
  ): void {
    this.sharedCatalogMatricesResolver = resolver;
  }

  private async resolveSharedCatalogMatrices(
    bundle: CatalogBundle,
  ): Promise<SharedCatalogMatricesPayload | undefined> {
    const key = `${bundle.catalogId}@${bundle.version}`;
    const existing = this.sharedCatalogMatricesByKey.get(key);
    if (existing) {
      return existing;
    }
    if (this.sharedCatalogMatricesResolver) {
      const resolved = await this.sharedCatalogMatricesResolver(bundle);
      if (resolved) {
        this.sharedCatalogMatricesByKey.set(key, resolved);
        return resolved;
      }
    }
    const prepared = prepareSharedCatalogMatrices(bundle, RULES_VERSION, {
      ...(this.logger ? { logger: this.logger } : {}),
    });
    if (prepared.sharedMatrices) {
      this.sharedCatalogMatricesByKey.set(key, prepared.sharedMatrices);
      return prepared.sharedMatrices;
    }
    return undefined;
  }

  public async rehydrateWorldAfterRestore(params: {
    readonly worldId: WorldId;
    readonly catalogBundle: CatalogBundle;
    readonly stateJson: Record<string, unknown>;
    readonly stateHash: string;
    readonly version: number;
  }): Promise<void> {
    this.catalogBundles.set(params.catalogBundle.catalogId, params.catalogBundle);
    this.publishedProjections.delete(params.worldId);
    await this.safeEvictWorkerWorld(params.worldId);
    const sharedCatalogMatrices = await this.resolveSharedCatalogMatrices(params.catalogBundle);

    const hydrated = await this.workerClient.request({
      kind: 'HydrateWorld',
      worldId: params.worldId,
      catalog: params.catalogBundle,
      ...(sharedCatalogMatrices ? { sharedCatalogMatrices } : {}),
      stateJson: params.stateJson,
      stateHash: params.stateHash,
      version: params.version,
      fencingToken: `restore-${params.worldId}-${randomUUID().slice(0, 8)}`,
    });

    if (hydrated.kind !== 'WorldHydrated') {
      throw new Error(
        `Failed to re-hydrate worker after loading save for world "${params.worldId}": ${hydrated.kind === 'WorkerError' ? hydrated.message : hydrated.kind}`,
      );
    }
  }

  public getWorkerClient(): WorldWorkerClient {
    return this.workerClient;
  }

  public async hydrateRealtimeWorld(
    worldId: WorldId,
    fencingToken: string,
  ): Promise<{
    readonly world: WorldRecord;
    readonly catalogBundle: CatalogBundle;
    readonly workerHydrateMs: number;
  }> {
    return this.reconcileAndHydrateWorker(worldId, fencingToken);
  }

  public async evictWorkerWorld(worldId: WorldId): Promise<void> {
    await this.safeEvictWorkerWorld(worldId);
  }

  public getLatestPublishedProjection(worldId: WorldId): CommittedWorldProjection | null {
    return this.publishedProjections.get(worldId) ?? null;
  }

  public registerCatalogBundle(bundle: CatalogBundle): void {
    this.catalogBundles.set(bundle.catalogId, bundle);
  }

  private async resolveCatalogBundle(catalogId: WorldRecord['catalogId']): Promise<CatalogBundle> {
    const cached = this.catalogBundles.get(catalogId);
    if (cached) {
      return cached;
    }
    const loaded = await this.repo.getCatalogBundle(catalogId);
    if (!loaded) {
      throw new PersistenceNotFoundError(`Catalog "${catalogId}" not found in persistence`);
    }
    this.catalogBundles.set(catalogId, loaded.bundle);
    return loaded.bundle;
  }

  /**
   * Creates or deduplicates an advance job by `(worldId, requestIdempotencyKey)`.
   */
  public async submitAdvanceJob(params: {
    readonly worldId: WorldId;
    readonly expectedVersion: number;
    readonly requestIdempotencyKey: string;
    readonly jobId?: JobId;
    readonly leaseDurationMs?: number;
    readonly now?: Date;
  }): Promise<{ readonly job: PersistedJobRecord; readonly deduplicated: boolean }> {
    const now = params.now ?? new Date();
    const leaseMs = params.leaseDurationMs ?? this.defaultLeaseDurationMs;
    const jobId = params.jobId ?? asJobId(`job-${randomUUID()}`);
    const fencingToken = `fence-${jobId}-1-${randomUUID().slice(0, 8)}`;

    return this.repo.createAdvanceJob({
      jobId,
      worldId: params.worldId,
      requestIdempotencyKey: params.requestIdempotencyKey,
      expectedVersion: params.expectedVersion,
      fencingToken,
      leaseUntil: new Date(now.getTime() + leaseMs),
    });
  }

  /**
   * Reclaims an expired advance job lease by bumping `fencing_token` and `worlds.claim_token`,
   * evicting any local hot state, and resuming execution cleanly from durable storage.
   */
  public async reclaimAndResumeExpiredJob(params: {
    readonly worldId: WorldId;
    readonly jobId: JobId;
    readonly now?: Date;
    readonly targetMinute?: SimMinute;
    readonly targetPhase?: EventPriorityCode;
    readonly maxEventsPerChunk?: number;
    readonly checkpointPolicy?: CheckpointPolicy;
    readonly leaseDurationMs?: number;
  }): Promise<AdvanceExecutionResult> {
    const now = params.now ?? new Date();
    const leaseMs = params.leaseDurationMs ?? this.defaultLeaseDurationMs;
    const newFencingToken = `fence-${params.jobId}-reclaim-${randomUUID().slice(0, 12)}`;
    const newLeaseUntil = new Date(now.getTime() + leaseMs);

    const reclaimed = await this.repo.reclaimExpiredAdvanceJob({
      worldId: params.worldId,
      jobId: params.jobId,
      now,
      newFencingToken,
      newLeaseUntil,
    });

    // Discard any cached worker slot before hydrating under the new fencing token.
    await this.safeEvictWorkerWorld(params.worldId);

    return this.executeAdvanceJob({
      worldId: params.worldId,
      jobId: params.jobId,
      ...(params.targetMinute !== undefined ? { targetMinute: params.targetMinute } : {}),
      ...(params.targetPhase !== undefined ? { targetPhase: params.targetPhase } : {}),
      ...(params.maxEventsPerChunk !== undefined
        ? { maxEventsPerChunk: params.maxEventsPerChunk }
        : {}),
      ...(params.checkpointPolicy !== undefined
        ? { checkpointPolicy: params.checkpointPolicy }
        : {}),
      leaseDurationMs: leaseMs,
      alreadyReclaimedFencingToken: reclaimed.job.fencingToken,
    });
  }

  private async safeEvictWorkerWorld(worldId: WorldId): Promise<void> {
    try {
      await this.workerClient.request({ kind: 'EvictWorld', worldId }, 2_000);
    } catch {
      // If worker crashed or timed out, a fresh cold worker will spawn on next request.
    }
  }

  /**
   * Keeps the durable advance job lease fresh while awaiting long worker RPCs (`HydrateWorld` / `ComputeChunk`),
   * fenced strictly by `fencingToken`. Always stops and drains any in-flight renewal before returning so
   * subsequent `commitChunk` / `failAdvanceJob` transactions never race a heartbeat write.
   */
  private async runWithActiveLeaseHeartbeat<T>(params: {
    readonly worldId: WorldId;
    readonly jobId: JobId;
    readonly fencingToken: string;
    readonly leaseMs: number;
    readonly leaseRenewalIntervalMs?: number;
    readonly fn: () => Promise<T>;
  }): Promise<T> {
    const { worldId, jobId, fencingToken, leaseMs, leaseRenewalIntervalMs, fn } = params;
    const shouldRenew = leaseRenewalIntervalMs !== undefined || leaseMs >= 1_000;
    if (!shouldRenew) {
      return fn();
    }

    const intervalMs = Math.max(
      20,
      Math.trunc(leaseRenewalIntervalMs ?? Math.max(1_000, Math.floor(leaseMs / 3))),
    );
    const heartbeatState: { stopped: boolean; inFlight: Promise<void> | null } = {
      stopped: false,
      inFlight: null,
    };

    const timer = setInterval(() => {
      if (heartbeatState.stopped || heartbeatState.inFlight !== null) {
        return;
      }
      const renewal = this.repo
        .renewAdvanceJobLease({
          worldId,
          jobId,
          fencingToken,
          newLeaseUntil: new Date(Date.now() + leaseMs),
        })
        .then((renewed) => {
          if (!renewed) {
            heartbeatState.stopped = true;
            clearInterval(timer);
          }
        })
        .catch(() => {
          // Non-fatal: the authoritative commitChunk fencing check remains the source of truth.
        })
        .finally(() => {
          if (heartbeatState.inFlight === renewal) {
            heartbeatState.inFlight = null;
          }
        });
      heartbeatState.inFlight = renewal;
    }, intervalMs);
    timer.unref();

    try {
      return await fn();
    } finally {
      heartbeatState.stopped = true;
      clearInterval(timer);
      if (heartbeatState.inFlight !== null) {
        await heartbeatState.inFlight;
      }
    }
  }

  private async reconcileAndHydrateWorker(
    worldId: WorldId,
    fencingToken: string,
  ): Promise<{
    readonly world: WorldRecord;
    readonly catalogBundle: CatalogBundle;
    readonly workerHydrateMs: number;
  }> {
    const totalStart = nowMs();
    await this.safeEvictWorkerWorld(worldId);

    const tDbRead = nowMs();
    const checkpoint = await this.repo.loadCheckpoint(worldId);
    const worldMeta = checkpoint.world;
    const catalogBundle = await this.resolveCatalogBundle(worldMeta.catalogId);
    let dbReadAndParseMs = nowMs() - tDbRead;
    if (catalogBundle.version !== worldMeta.catalogVersion) {
      throw new PersistenceConflictError(
        'INVARIANT_VIOLATION',
        `Catalog "${worldMeta.catalogId}" version mismatch: world pinned "${worldMeta.catalogVersion}", database holds "${catalogBundle.version}"`,
      );
    }

    // Fast path (99.9% of cases): durable checkpoint is already at `worldMeta.currentVersion` (`0` replay chunks).
    // Delegate `deserializeWorldStateFromJson` + `computeWorldStateHash` directly to `WorldComputeWorkerEngine`
    // inside the worker thread so the Fastify HTTP main event loop is never blocked!
    if (checkpoint.version === worldMeta.currentVersion) {
      if (checkpoint.schemaVersion !== STATE_SCHEMA_VERSION) {
        throw new CheckpointCorruptionError(
          worldId,
          `Unsupported checkpoint schemaVersion ${String(checkpoint.schemaVersion)} (expected ${String(STATE_SCHEMA_VERSION)})`,
        );
      }
      if (worldMeta.rulesVersion !== RULES_VERSION) {
        throw new CheckpointCorruptionError(
          worldId,
          `Rules version mismatch on world "${worldId}": world=${worldMeta.rulesVersion}, host=${RULES_VERSION}`,
        );
      }
      const rawJson = checkpoint.stateJson;
      if (typeof rawJson !== 'object' || rawJson === null || Array.isArray(rawJson)) {
        throw new CheckpointCorruptionError(
          worldId,
          `Checkpoint stateJson is not an object on world "${worldId}" at version ${String(checkpoint.version)}`,
        );
      }
      const stateJsonObj = rawJson as Record<string, unknown>;
      if (
        stateJsonObj.schemaVersion !== STATE_SCHEMA_VERSION ||
        stateJsonObj.rulesVersion !== RULES_VERSION ||
        stateJsonObj.currentVersion !== checkpoint.version
      ) {
        throw new CheckpointCorruptionError(
          worldId,
          `Checkpoint header mismatch on world "${worldId}" at version ${String(checkpoint.version)}`,
        );
      }

      const sharedCatalogMatrices = await this.resolveSharedCatalogMatrices(catalogBundle);
      const tHydrate = nowMs();
      const hydrated = await this.workerClient.request({
        kind: 'HydrateWorld',
        worldId,
        catalog: catalogBundle,
        ...(sharedCatalogMatrices ? { sharedCatalogMatrices } : {}),
        stateJson: stateJsonObj,
        stateHash: checkpoint.stateHash,
        version: worldMeta.currentVersion,
        fencingToken,
      });
      const workerHydrateMs = nowMs() - tHydrate;

      if (hydrated.kind !== 'WorldHydrated') {
        if (hydrated.kind === 'WorkerError' && hydrated.code === 'HASH_MISMATCH') {
          throw new CheckpointCorruptionError(worldId, hydrated.message);
        }
        throw new Error(
          `Failed to hydrate worker for world "${worldId}": ${hydrated.kind === 'WorkerError' ? hydrated.message : hydrated.kind}`,
        );
      }

      if (hydrated.eventCursor !== worldMeta.eventCursor) {
        await this.safeEvictWorkerWorld(worldId);
        throw new CheckpointCorruptionError(
          worldId,
          `Checkpoint cursor "${hydrated.eventCursor}" disagrees with durable world cursor "${worldMeta.eventCursor}" at version ${String(checkpoint.version)}`,
        );
      }

      let dbPersistMs = 0;
      if (
        this.shadowVault &&
        hydrated.canonicalStateBytes &&
        !(await this.shadowVault.hasWorldSnapshot(worldId))
      ) {
        const tVault = nowMs();
        await this.shadowVault.writeWorldSnapshot({
          worldId,
          version: hydrated.version,
          stateHash: hydrated.stateHash,
          canonicalStateBytes: hydrated.canonicalStateBytes,
        });
        dbPersistMs = nowMs() - tVault;
      }

      const hp = hydrated.hydratePerf;
      emitPerfLog({
        logger: this.logger,
        perfOp: 'world.load',
        totalMs: nowMs() - totalStart,
        stagesMs: {
          catalogLoadAndZodMs: 0,
          catalogIndexBuildMs: hp?.catalogIndexBuildMs ?? 0,
          odPoolSpawnMs: hp?.odPoolSpawnMs ?? 0,
          odMatrixComputeMs: hp?.odMatrixComputeMs ?? 0,
          initialWorldSeedMs: 0,
          dbReadAndParseMs,
          workerHydrateMs,
          stateHashMs: hp?.stateHashMs ?? 0,
          dbPersistMs,
        },
        meta: {
          worldId,
          source: 'worker_hydrate',
          cacheHit: hp?.cacheHit ?? false,
          ipcToWorkerMs: hp?.ipcToWorkerMs ?? 0,
          ipcFromWorkerMs: hp?.ipcFromWorkerMs ?? 0,
        },
      });

      return { world: worldMeta, catalogBundle, workerHydrateMs };
    }

    // Post-checkpoint replay path (`checkpoint.version < worldMeta.currentVersion`).
    const tCatIdx = nowMs();
    const catalogIndex = createCatalogIndex(catalogBundle);
    const catalogIndexBuildMs = nowMs() - tCatIdx;
    const recovered = await recoverAuthoritativeWorldState({
      repo: this.repo,
      worldId,
      catalog: catalogIndex,
    });
    dbReadAndParseMs += recovered.perf.dbReadAndParseMs;

    const stateJson = serializeWorldStateToJson(recovered.state);
    const sharedCatalogMatrices = await this.resolveSharedCatalogMatrices(catalogBundle);
    const tHydrate = nowMs();
    const hydrated = await this.workerClient.request({
      kind: 'HydrateWorld',
      worldId,
      catalog: catalogBundle,
      ...(sharedCatalogMatrices ? { sharedCatalogMatrices } : {}),
      stateJson,
      stateHash: recovered.stateHash,
      version: recovered.world.currentVersion,
      fencingToken,
    });
    const workerHydrateMs = nowMs() - tHydrate;

    if (hydrated.kind !== 'WorldHydrated') {
      throw new Error(
        `Failed to hydrate worker for world "${worldId}": ${hydrated.kind === 'WorkerError' ? hydrated.message : hydrated.kind}`,
      );
    }

    let dbPersistMs = 0;
    if (
      this.shadowVault &&
      hydrated.canonicalStateBytes &&
      !(await this.shadowVault.hasWorldSnapshot(worldId))
    ) {
      const tVault = nowMs();
      await this.shadowVault.writeWorldSnapshot({
        worldId,
        version: hydrated.version,
        stateHash: hydrated.stateHash,
        canonicalStateBytes: hydrated.canonicalStateBytes,
      });
      dbPersistMs = nowMs() - tVault;
    }

    const hp = hydrated.hydratePerf;
    emitPerfLog({
      logger: this.logger,
      perfOp: 'world.load',
      totalMs: nowMs() - totalStart,
      stagesMs: {
        catalogLoadAndZodMs: 0,
        catalogIndexBuildMs: catalogIndexBuildMs + (hp?.catalogIndexBuildMs ?? 0),
        odPoolSpawnMs: hp?.odPoolSpawnMs ?? 0,
        odMatrixComputeMs: hp?.odMatrixComputeMs ?? 0,
        initialWorldSeedMs: 0,
        dbReadAndParseMs,
        workerHydrateMs,
        stateHashMs: recovered.perf.stateHashMs + (hp?.stateHashMs ?? 0),
        dbPersistMs,
      },
      meta: {
        worldId,
        source: 'worker_hydrate_replay',
        cacheHit: hp?.cacheHit ?? false,
        replayedChunks: recovered.replayedChunks,
      },
    });

    return { world: recovered.world, catalogBundle, workerHydrateMs };
  }

  /**
   * Executes a queued or reclaimed advance job across one or more fenced bounded chunks.
   * Default target advances cleanly to the next weekly accounting close boundary `((W + 1) * 10080, 30)`.
   */
  public async executeAdvanceJob(options: ExecuteAdvanceJobOptions): Promise<AdvanceExecutionResult> {
    const execution = this.runExecuteAdvanceJob(options);
    this.activeExecutions.add(execution);
    return execution.finally(() => {
      this.activeExecutions.delete(execution);
    });
  }

  private async runExecuteAdvanceJob(
    options: ExecuteAdvanceJobOptions,
  ): Promise<AdvanceExecutionResult> {
    const { worldId, jobId } = options;
    const totalStart = nowMs();
    const queueWaitMs =
      options.enqueuedAtMs !== undefined ? Math.max(0, totalStart - options.enqueuedAtMs) : 0;
    const lagMonitor = startEventLoopLagMonitor();

    try {
      const checkpointPolicy = options.checkpointPolicy ?? 'week_boundaries';
      const leaseMs = options.leaseDurationMs ?? this.defaultLeaseDurationMs;

      const existingJob = await this.repo.getJob(worldId, jobId);
      if (!existingJob) {
        throw new PersistenceNotFoundError(`Advance job "${jobId}" not found for world "${worldId}"`);
      }

      // Duplicate/idempotent advance handling: already-succeeded job returns immediately with zero mutation.
      if (existingJob.status === 'SUCCEEDED') {
        const worldNow = await this.repo.getWorld(worldId);
        if (!worldNow) {
          throw new PersistenceNotFoundError(`World "${worldId}" not found`);
        }
        return {
          world: worldNow,
          job: existingJob,
          chunksCommitted: 0,
          deduplicatedCompletedJob: true,
          latestProjection: this.publishedProjections.get(worldId) ?? null,
        };
      }

      if (existingJob.status === 'FAILED') {
        throw new PersistenceConflictError(
          'INVARIANT_VIOLATION',
          `Advance job "${jobId}" is already in terminal FAILED state`,
        );
      }

      const fencingToken = options.alreadyReclaimedFencingToken ?? existingJob.fencingToken;

      let claimedWorld: WorldRecord;
      if (options.alreadyReclaimedFencingToken) {
        const w = await this.repo.getWorld(worldId);
        if (!w) {
          throw new PersistenceNotFoundError(`World "${worldId}" not found`);
        }
        claimedWorld = w;
      } else {
        claimedWorld = await this.repo.claimWorld({
          worldId,
          expectedVersion: existingJob.inputVersion,
          claimToken: fencingToken,
        });
      }

      const startWeek = Math.floor(Number(claimedWorld.simMinute) / MINUTES_PER_WEEK);
      const defaultTargetMinute = asSimMinute((startWeek + 1) * MINUTES_PER_WEEK);
      const targetMinute = options.targetMinute ?? defaultTargetMinute;
      const targetPhase = options.targetPhase ?? EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING;

      // Check whether worker already holds committed hot state at (currentVersion, fencingToken);
      // if not, reconcile from durable checkpoint + replay log.
      const inspected = await this.workerClient.request({ kind: 'InspectSlot', worldId });
      let activeWorld = claimedWorld;
      let workerHydrateMs = 0;
      if (
        inspected.kind !== 'SlotInspected' ||
        inspected.mode !== 'committed' ||
        inspected.version !== claimedWorld.currentVersion ||
        inspected.fencingToken !== fencingToken
      ) {
        const reconciled = await this.runWithActiveLeaseHeartbeat({
          worldId,
          jobId,
          fencingToken,
          leaseMs,
          ...(options.leaseRenewalIntervalMs !== undefined
            ? { leaseRenewalIntervalMs: options.leaseRenewalIntervalMs }
            : {}),
          fn: () => this.reconcileAndHydrateWorker(worldId, fencingToken),
        });
        activeWorld = reconciled.world;
        workerHydrateMs += reconciled.workerHydrateMs;
      }

      // If a reclaimed job already reached target before the crash/lost-ack, finalize the job cleanly!
      const currentCursor = parseEventCursor(activeWorld.eventCursor);
      if (
        compareClockPositions(currentCursor, { simMinute: targetMinute, phase: targetPhase }) >= 0
      ) {
        const settledWorld = await this.repo.commitChunk({
          worldId,
          claimToken: fencingToken,
          fencingToken,
          expectedVersion: activeWorld.currentVersion,
          newVersion: activeWorld.currentVersion,
          simMinute: activeWorld.simMinute,
          eventCursor: activeWorld.eventCursor,
          keepClaimed: false,
          jobId,
          jobStatus: 'SUCCEEDED',
        });
        const finalJob = await this.repo.getJob(worldId, jobId);
        if (!finalJob) {
          throw new Error(`Job "${jobId}" disappeared after finalization`);
        }
        return {
          world: settledWorld,
          job: finalJob,
          chunksCommitted: 0,
          deduplicatedCompletedJob: false,
          latestProjection: this.publishedProjections.get(worldId) ?? null,
        };
      }

      let chunksCommitted = 0;
      let latestProjection: CommittedWorldProjection | null =
        this.publishedProjections.get(worldId) ?? null;
      let chunkIndex = 0;

      // Aggregate per-advance telemetry across all chunks.
      let ipcToWorkerMs = 0;
      let ipcFromWorkerMs = 0;
      let aiPlanningTotalMs = 0;
      let simulationTotalMs = 0;
      let stateHashMs = 0;
      let checkpointSerializeMs = 0;
      let dbCommitMs = 0;
      let totalEventsProcessed = 0;
      let activeRouteCount = 0;
      let activeFlightCount = 0;
      const simStagesMs: Record<SimulationProfileStage, number> = {
        occurrenceMaterialization: 0,
        itineraryPoolBuild: 0,
        cohortGeneration: 0,
        recaptureAllocation: 0,
        manifestCreation: 0,
        flightDeparturesAndArrivals: 0,
        lifecycleAndCommands: 0,
        accountingClose: 0,
        bookingPruning: 0,
        aiPlanning: 0,
      };
      const simCounters: Record<string, number> = {};
      const aiRivals: RivalAiPerfEntry[] = [];

      for (;;) {
        // Freeze any still-PENDING command batches matching current committed version.
        const pendingBatches: readonly CommandBatch[] = await this.repo.listPendingCommandBatches(
          worldId,
          activeWorld.currentVersion,
        );

        const chunkId = `${jobId}:chunk-${String(chunkIndex)}:${randomUUID().slice(0, 8)}`;
        const inputVersion = activeWorld.currentVersion;

        let computed;
        try {
          computed = await this.runWithActiveLeaseHeartbeat({
            worldId,
            jobId,
            fencingToken,
            leaseMs,
            ...(options.leaseRenewalIntervalMs !== undefined
              ? { leaseRenewalIntervalMs: options.leaseRenewalIntervalMs }
              : {}),
            fn: () =>
              this.workerClient.request({
                kind: 'ComputeChunk',
                worldId,
                chunkId,
                inputVersion,
                fencingToken,
                targetMinute,
                targetPhase,
                ...(options.maxEventsPerChunk !== undefined
                  ? { maxEvents: options.maxEventsPerChunk }
                  : {}),
                ...(pendingBatches.length > 0 ? { commandBatches: pendingBatches } : {}),
                emitSnapshot: checkpointPolicy === 'every_chunk',
              }),
          });
        } catch (workerErr) {
          // Worker crashed or timed out during compute (no DB transaction ran yet):
          // mark job failed or leave previous committed chunk completely intact.
          await this.safeEvictWorkerWorld(worldId);
          throw workerErr;
        }

        if (computed.kind !== 'ChunkComputed') {
          await this.safeEvictWorkerWorld(worldId);
          const errMessage =
            computed.kind === 'WorkerError'
              ? `${computed.code}: ${computed.message}`
              : `Unexpected worker response "${computed.kind}"`;
          await this.repo.failAdvanceJob({
            worldId,
            jobId,
            claimToken: fencingToken,
            error: { message: errMessage },
            markWorldFailed: false,
          });
          throw new Error(errMessage);
        }

        totalEventsProcessed += computed.eventsProcessed;
        if (computed.chunkPerf) {
          const cp = computed.chunkPerf;
          ipcToWorkerMs += cp.ipcToWorkerMs ?? 0;
          ipcFromWorkerMs += cp.ipcFromWorkerMs ?? 0;
          aiPlanningTotalMs += cp.aiPlanningTotalMs;
          simulationTotalMs += cp.simulationTotalMs;
          stateHashMs += cp.stateHashMs;
          checkpointSerializeMs += cp.checkpointSerializeMs;
          activeRouteCount = cp.activeRouteCount;
          activeFlightCount = cp.activeFlightCount;
          for (const [stage, ms] of Object.entries(cp.simulationStagesMs) as [
            SimulationProfileStage,
            number,
          ][]) {
            simStagesMs[stage] += ms;
          }
          for (const [counterKey, val] of Object.entries(cp.simulationCounters)) {
            simCounters[counterKey] = (simCounters[counterKey] ?? 0) + val;
          }
          aiRivals.push(...cp.aiRivals);
        }

        const isFinalChunk = computed.reachedTarget || computed.stoppedByBankruptcy;

        let committedWorld: WorldRecord;
        const tCommitStart = nowMs();
        try {
          if (options.faultHooks?.onBeforeHostCommit) {
            await options.faultHooks.onBeforeHostCommit({
              chunkIndex,
              chunkId,
              inputVersion,
              proposedVersion: computed.proposedVersion,
              fencingToken,
            });
          }

          // If this is the final chunk of the job and checkpointPolicy didn't already emit a snapshot
          // (e.g., sub-week target), we still have replay logs; week-boundary targets always carry computed.snapshot.
          committedWorld = await this.repo.commitChunk({
            worldId,
            claimToken: fencingToken,
            fencingToken,
            expectedVersion: inputVersion,
            newVersion: computed.proposedVersion,
            simMinute: computed.simMinute,
            eventCursor: computed.eventCursor,
            keepClaimed: !isFinalChunk,
            jobId,
            ...(isFinalChunk
              ? { jobStatus: 'SUCCEEDED' }
              : {
                  jobStage: `CHUNK_${String(chunkIndex + 1)}`,
                  jobLeaseUntil: new Date(Date.now() + leaseMs),
                }),
            ...(computed.snapshot ? { snapshot: computed.snapshot } : {}),
            events: computed.events,
            ledgerEntries: computed.ledgerEntries.map((e) => ({
              entryId: e.entryId,
              airlineId: e.airlineId,
              account: e.account,
              debitCents: BigInt(e.debitCents),
              creditCents: BigInt(e.creditCents),
              transactionId: e.transactionId,
              settlementId: e.settlementId,
            })),
            weeklyReports: computed.weeklyReports,
            batchOutcomes: computed.batchOutcomes,
            ...(computed.lastCompletedWeekReplay
              ? {
                  lastWeekReplay: {
                    weekIndex: computed.lastCompletedWeekReplay.weekIndex,
                    payloadJson: computed.lastCompletedWeekReplay,
                  },
                }
              : {}),
          });
        } catch (commitErr) {
          // CommitRejected path: discard candidate state in worker immediately!
          try {
            await this.workerClient.request(
              {
                kind: 'CommitRejected',
                worldId,
                chunkId,
                fencingToken,
                reason: commitErr instanceof Error ? commitErr.message : String(commitErr),
              },
              2_000,
            );
          } catch {
            await this.safeEvictWorkerWorld(worldId);
          }
          throw commitErr;
        }
        dbCommitMs += nowMs() - tCommitStart;

        chunksCommitted += 1;
        activeWorld = committedWorld;

        if (
          isFinalChunk &&
          computed.canonicalStateBytes &&
          computed.canonicalStateHash
        ) {
          const tPostCommit = nowMs();
          if (this.shadowVault) {
            await this.shadowVault.writeWorldSnapshot({
              worldId,
              version: committedWorld.currentVersion,
              stateHash: computed.canonicalStateHash,
              canonicalStateBytes: computed.canonicalStateBytes,
            });
          }
          if (this.onTurnCommitted && committedWorld.status === 'READY') {
            await this.onTurnCommitted({
              world: committedWorld,
              stateHash: computed.canonicalStateHash,
              canonicalStateBytes: computed.canonicalStateBytes,
              ...(computed.playerSaveSummary
                ? { playerSaveSummary: computed.playerSaveSummary }
                : {}),
            });
          }
          dbCommitMs += nowMs() - tPostCommit;
        }

        // Fault-injection / lost CommitAccepted acknowledgement check:
        let ackDisposition: 'deliver' | 'drop_ack' = 'deliver';
        if (options.faultHooks?.onBeforeCommitAck) {
          ackDisposition = await options.faultHooks.onBeforeCommitAck({
            chunkIndex,
            chunkId,
            committedVersion: computed.proposedVersion,
            fencingToken,
          });
        }

        if (ackDisposition === 'drop_ack') {
          // Lost acknowledgement after durable commit!
          // Never advance unacknowledged candidate state: discard candidate and reconcile from durable DB cursor.
          const reconciled = await this.reconcileAndHydrateWorker(worldId, fencingToken);
          workerHydrateMs += reconciled.workerHydrateMs;
        } else {
          try {
            const ack = await this.workerClient.request({
              kind: 'CommitAccepted',
              worldId,
              chunkId,
              committedVersion: computed.proposedVersion,
              fencingToken,
            });
            if (ack.kind !== 'CommitAcknowledged') {
              const reconciled = await this.reconcileAndHydrateWorker(worldId, fencingToken);
              workerHydrateMs += reconciled.workerHydrateMs;
            } else {
              latestProjection = ack.projection;
              this.publishedProjections.set(worldId, ack.projection);
            }
          } catch {
            // Ambiguous / timed-out CommitAccepted response: discard candidate and reconcile from durable DB state!
            if (!isFinalChunk) {
              const reconciled = await this.reconcileAndHydrateWorker(worldId, fencingToken);
              workerHydrateMs += reconciled.workerHydrateMs;
            } else {
              await this.safeEvictWorkerWorld(worldId);
            }
          }
        }

        chunkIndex += 1;
        if (isFinalChunk) {
          break;
        }
      }

      const completedJob = await this.repo.getJob(worldId, jobId);
      if (!completedJob) {
        throw new Error(`Advance job "${jobId}" missing after completion`);
      }

      const eventLoopLagMaxMs = lagMonitor.stopAndGetMaxMs();
      emitPerfLog({
        logger: this.logger,
        perfOp: 'world.advance',
        totalMs: nowMs() - totalStart,
        stagesMs: {
          queueWaitMs,
          workerHydrateMs,
          ipcToWorkerMs,
          aiPlanningTotalMs,
          simulationTotalMs,
          occurrenceMaterialization: simStagesMs.occurrenceMaterialization,
          itineraryPoolBuild: simStagesMs.itineraryPoolBuild,
          cohortGeneration: simStagesMs.cohortGeneration,
          recaptureAllocation: simStagesMs.recaptureAllocation,
          manifestCreation: simStagesMs.manifestCreation,
          flightDeparturesAndArrivals: simStagesMs.flightDeparturesAndArrivals,
          lifecycleAndCommands: simStagesMs.lifecycleAndCommands,
          accountingClose: simStagesMs.accountingClose,
          bookingPruning: simStagesMs.bookingPruning,
          stateHashMs,
          checkpointSerializeMs,
          ipcFromWorkerMs,
          dbCommitMs,
        },
        meta: {
          worldId,
          jobId,
          week: Math.floor(Number(activeWorld.simMinute) / MINUTES_PER_WEEK),
          chunksCommitted,
          eventsProcessed: totalEventsProcessed,
          activeRouteCount,
          activeFlightCount,
          eventLoopLagMaxMs,
          aiRivals: aiRivals.map((r) => ({
            airlineId: r.airlineId,
            durationMs: roundMs(r.durationMs),
            candidateCount: r.candidateCount,
            acceptedBatchCount: r.acceptedBatchCount,
          })),
          simulationCounters: simCounters,
        },
      });

      return {
        world: activeWorld,
        job: completedJob,
        chunksCommitted,
        deduplicatedCompletedJob: false,
        latestProjection,
      };
    } finally {
      lagMonitor.stopAndGetMaxMs();
    }
  }

  public async close(): Promise<void> {
    if (this.closePromise !== null) {
      return this.closePromise;
    }
    this.closePromise = (async () => {
      if (this.activeExecutions.size > 0) {
        await Promise.allSettled([...this.activeExecutions]);
      }
      if (this.shadowVault) {
        await this.shadowVault.flush();
      }
      await this.workerClient.close();
    })();
    return this.closePromise;
  }
}
