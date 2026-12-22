import type {
  AircraftTypeFixture,
  AirportFixture,
  AirportId,
  BatchId,
  BatchStatus,
  CatalogBundle,
  CatalogId,
  CommandBatch,
  CommandId,
  CommandStatus,
  JobId,
  JobStatus,
  SaveId,
  SaveSlotKind,
  SimMinute,
  WorldId,
  WorldStatus,
} from '@airline-tycoon/shared';

export type DbDriver = 'pglite' | 'postgres';

export class DatabaseConfigError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'DatabaseConfigError';
  }
}

export class PgliteDirectoryLockedError extends Error {
  public readonly dataDir: string;
  public readonly lockPath: string;

  public constructor(dataDir: string, lockPath: string, message: string) {
    super(message);
    this.name = 'PgliteDirectoryLockedError';
    this.dataDir = dataDir;
    this.lockPath = lockPath;
  }
}

export class PersistenceConflictError extends Error {
  public readonly code: 'STALE_VERSION' | 'WORLD_BUSY' | 'DUPLICATE_ID' | 'INVARIANT_VIOLATION';

  public constructor(
    code: 'STALE_VERSION' | 'WORLD_BUSY' | 'DUPLICATE_ID' | 'INVARIANT_VIOLATION',
    message: string,
  ) {
    super(message);
    this.name = 'PersistenceConflictError';
    this.code = code;
  }
}

export class PersistenceNotFoundError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'PersistenceNotFoundError';
  }
}

export interface WorldRecord {
  readonly id: WorldId;
  readonly ownerId: string;
  readonly name: string;
  readonly seed: string;
  readonly rulesVersion: string;
  readonly catalogId: CatalogId;
  readonly catalogVersion: string;
  readonly currentVersion: number;
  readonly planQueueRevision: number;
  readonly simMinute: SimMinute;
  readonly eventCursor: string;
  readonly status: WorldStatus;
  readonly claimToken: string | null;
  readonly autosaveEnabled: boolean;
  readonly lastManualSaveVersion: number | null;
  readonly updatedAt?: Date;
}

export interface CheckpointRecord {
  readonly world: WorldRecord;
  readonly version: number;
  readonly schemaVersion: number;
  readonly stateJson: unknown;
  readonly stateHash: string;
}

export interface PersistedCommandRecord {
  readonly worldId: WorldId;
  readonly commandId: CommandId;
  readonly sequence: number;
  readonly airlineId: string;
  readonly expectedVersion: number;
  readonly batchId: BatchId;
  readonly payload: unknown;
  readonly status: CommandStatus;
  readonly appliedVersion: number | null;
  readonly errorJson: unknown;
}

export interface PersistedBatchRecord {
  readonly worldId: WorldId;
  readonly batchId: BatchId;
  readonly airlineId: string;
  readonly expectedVersion: number;
  readonly queueOrder: number;
  readonly planRevision: number;
  readonly idempotencyKey: string | null;
  readonly label: string | null;
  readonly status: BatchStatus;
  readonly appliedVersion: number | null;
  readonly outcomeJson: unknown;
}

export interface PersistedPendingPlanRecord {
  readonly worldId: WorldId;
  readonly batchId: BatchId;
  readonly airlineId: string;
  readonly expectedVersion: number;
  readonly queueOrder: number;
  readonly planRevision: number;
  readonly idempotencyKey: string | null;
  readonly label: string | null;
  readonly batch: CommandBatch;
}

export interface RestorePendingPlanInput {
  readonly batch: CommandBatch;
  readonly queueOrder: number;
  readonly planRevision: number;
  readonly idempotencyKey?: string | null;
  readonly label?: string | null;
}

export interface PersistedLastWeekReplayRecord {
  readonly worldId: WorldId;
  readonly weekIndex: number;
  readonly stateVersion: number;
  readonly payloadJson: unknown;
  readonly updatedAt: Date;
}

export interface ReplayLog {
  readonly worldId: WorldId;
  readonly fromVersionExclusive: number;
  readonly batches: readonly PersistedBatchRecord[];
  readonly commands: readonly PersistedCommandRecord[];
  readonly events: readonly PersistedEventRecord[];
}

export interface PersistedEventRecord {
  readonly worldId: WorldId;
  readonly version: number;
  readonly sequence: number;
  readonly eventId: string;
  readonly simMinute: SimMinute;
  readonly type: string;
  readonly payload: unknown;
}

export interface PersistedJobRecord {
  readonly id: JobId;
  readonly worldId: WorldId;
  readonly requestIdempotencyKey: string;
  readonly inputVersion: number;
  readonly committedVersion: number | null;
  readonly status: JobStatus;
  readonly stage: string;
  readonly leaseUntil: Date | null;
  readonly fencingToken: string;
  readonly error: unknown;
}

export interface LedgerEntryInput {
  readonly entryId: string;
  readonly airlineId: string;
  readonly account: string;
  readonly debitCents: bigint;
  readonly creditCents: bigint;
  readonly transactionId: string;
  readonly settlementId: string;
}

export interface PersistedLedgerEntryRecord extends LedgerEntryInput {
  readonly worldId: WorldId;
  readonly version: number;
}

export interface WeeklyReportInput {
  readonly week: number;
  readonly airlineId: string;
  readonly metricsJson: unknown;
}

export interface PersistedWeeklyReportRecord extends WeeklyReportInput {
  readonly worldId: WorldId;
}

export interface BatchOutcomeInput {
  readonly batchId: BatchId;
  readonly status: Exclude<BatchStatus, 'PENDING'>;
  readonly outcomeJson: unknown;
  readonly commandOutcomes: readonly {
    readonly commandId: CommandId;
    readonly status: Exclude<CommandStatus, 'PENDING'>;
    readonly errorJson: unknown;
  }[];
}

export interface CreateWorldInput {
  readonly id: WorldId;
  readonly ownerId: string;
  readonly name: string;
  readonly seed: string;
  readonly rulesVersion: string;
  readonly catalogId: CatalogId;
  readonly catalogVersion: string;
  readonly schemaVersion: number;
  readonly initialStateJson: unknown;
  readonly initialStateHash: string;
  readonly initialVersion?: number;
  readonly initialPlanQueueRevision?: number;
  readonly simMinute?: SimMinute;
  readonly eventCursor?: string;
  readonly autosaveEnabled?: boolean;
  readonly lastManualSaveVersion?: number | null;
  readonly initialLedgerEntries?: readonly LedgerEntryInput[];
  readonly initialPendingPlans?: readonly RestorePendingPlanInput[];
  readonly initialWeeklyReports?: readonly WeeklyReportInput[];
  readonly initialLastWeekReplay?: {
    readonly weekIndex: number;
    readonly stateVersion: number;
    readonly payloadJson: unknown;
  } | null;
}

export interface ClaimWorldInput {
  readonly worldId: WorldId;
  readonly expectedVersion: number;
  readonly claimToken: string;
}

export interface CreateAdvanceJobInput {
  readonly jobId: JobId;
  readonly worldId: WorldId;
  readonly requestIdempotencyKey: string;
  readonly expectedVersion: number;
  readonly fencingToken: string;
  readonly leaseUntil: Date;
}

export interface CommitChunkInput {
  readonly worldId: WorldId;
  readonly claimToken: string;
  readonly fencingToken?: string;
  readonly expectedVersion: number;
  readonly newVersion: number;
  readonly simMinute: SimMinute;
  readonly eventCursor: string;
  readonly keepClaimed?: boolean;
  readonly jobId?: JobId;
  readonly jobStatus?: Extract<JobStatus, 'SUCCEEDED' | 'FAILED'>;
  readonly jobStage?: string;
  readonly jobLeaseUntil?: Date;
  readonly jobError?: unknown;
  readonly snapshot?: {
    readonly schemaVersion: number;
    readonly stateJson: unknown;
    readonly stateHash: string;
  };
  readonly events?: readonly {
    readonly sequence: number;
    readonly eventId: string;
    readonly simMinute: SimMinute;
    readonly type: string;
    readonly payload: unknown;
  }[];
  readonly ledgerEntries?: readonly LedgerEntryInput[];
  readonly weeklyReports?: readonly WeeklyReportInput[];
  readonly batchOutcomes?: readonly BatchOutcomeInput[];
  readonly lastWeekReplay?: {
    readonly weekIndex: number;
    readonly payloadJson: unknown;
  } | null;
}

export interface ReclaimExpiredJobInput {
  readonly worldId: WorldId;
  readonly jobId: JobId;
  readonly now: Date;
  readonly newFencingToken: string;
  readonly newLeaseUntil: Date;
}

export interface RenewAdvanceJobLeaseInput {
  readonly worldId: WorldId;
  readonly jobId: JobId;
  readonly fencingToken: string;
  readonly newLeaseUntil: Date;
  readonly now?: Date;
}

export interface FailAdvanceJobInput {
  readonly worldId: WorldId;
  readonly jobId: JobId;
  readonly claimToken: string;
  readonly error: unknown;
  readonly markWorldFailed?: boolean;
}

export interface MaterializeSnapshotInput {
  readonly worldId: WorldId;
  readonly expectedVersion: number;
  readonly schemaVersion: number;
  readonly stateJson: unknown;
  readonly stateHash: string;
}

export interface InterruptedWorldSweepItem {
  readonly worldId: WorldId;
  readonly currentVersion: number;
  readonly latestSnapshotVersion: number | null;
}

export interface InterruptedRecoverySweepResult {
  readonly failedJobIds: readonly JobId[];
  readonly resetWorlds: readonly InterruptedWorldSweepItem[];
}

export interface RollbackWorldToSnapshotInput {
  readonly worldId: WorldId;
  readonly snapshotVersion: number;
  readonly simMinute: SimMinute;
  readonly eventCursor: string;
}

export interface PersistedWorldSaveRecord {
  readonly saveId: SaveId;
  readonly worldId: WorldId;
  readonly slotKind: SaveSlotKind;
  readonly name: string;
  readonly airlineName: string;
  readonly operatingBaseIds?: readonly AirportId[];
  readonly simMinute: SimMinute;
  readonly weekNumber: number;
  readonly cashCents: bigint;
  readonly fleetCount: number;
  readonly routeCount: number;
  readonly pendingPlanCount: number;
  readonly stateVersion: number;
  readonly stateHash: string;
  readonly compressedByteLength: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface UpsertWorldSaveInput {
  readonly saveId: SaveId;
  readonly worldId: WorldId;
  readonly slotKind: SaveSlotKind;
  readonly name: string;
  readonly airlineName: string;
  readonly operatingBaseIds?: readonly AirportId[];
  readonly simMinute: SimMinute;
  readonly weekNumber: number;
  readonly cashCents: bigint;
  readonly fleetCount: number;
  readonly routeCount: number;
  readonly pendingPlanCount?: number;
  readonly stateVersion: number;
  readonly stateHash: string;
  readonly compressedByteLength: number;
  readonly createdAt?: Date;
  readonly updatedAt?: Date;
  readonly updateLastManualSaveVersion?: boolean;
}

export interface RestoreWorldFromSaveInput {
  readonly worldId: WorldId;
  readonly ownerId: string;
  readonly name: string;
  readonly seed: string;
  readonly rulesVersion: string;
  readonly catalogId: CatalogId;
  readonly catalogVersion: string;
  readonly schemaVersion: number;
  readonly stateVersion: number;
  readonly planQueueRevision?: number;
  readonly simMinute: SimMinute;
  readonly eventCursor: string;
  readonly stateJson: unknown;
  readonly stateHash: string;
  readonly lastManualSaveVersion: number | null;
  readonly autosaveEnabled?: boolean;
  readonly weeklyReports?: readonly WeeklyReportInput[];
  readonly pendingPlans?: readonly RestorePendingPlanInput[];
  readonly lastWeekReplay?: {
    readonly weekIndex: number;
    readonly stateVersion: number;
    readonly payloadJson: unknown;
  } | null;
}

export interface EnqueueCommandBatchOptions {
  readonly expectedQueueRevision?: number;
  readonly idempotencyKey?: string;
  readonly label?: string | null;
  readonly validateBeforeWrite?: (ctx: {
    readonly world: WorldRecord;
    readonly existingPendingPlans: readonly PersistedPendingPlanRecord[];
  }) => Promise<void> | void;
}

export interface EnqueuedCommandBatchResult extends PersistedBatchRecord {
  readonly deduplicated: boolean;
  readonly planQueueRevision: number;
}

export interface AmendPendingCommandBatchInput {
  readonly worldId: WorldId;
  readonly batchId: BatchId;
  readonly expectedWorldVersion: number;
  readonly expectedQueueRevision: number;
  readonly expectedPlanRevision: number;
  readonly batch: CommandBatch;
  readonly idempotencyKey?: string;
  readonly label?: string | null;
  readonly validateBeforeWrite?: (ctx: {
    readonly world: WorldRecord;
    readonly existingPendingPlans: readonly PersistedPendingPlanRecord[];
    readonly targetPlan: PersistedPendingPlanRecord;
  }) => Promise<void> | void;
}

export interface AmendPendingCommandBatchResult {
  readonly batch: PersistedBatchRecord;
  readonly planQueueRevision: number;
  readonly deduplicated: boolean;
}

export interface CancelPendingCommandBatchesInput {
  readonly worldId: WorldId;
  readonly targetBatchId: BatchId;
  readonly expectedWorldVersion: number;
  readonly expectedQueueRevision: number;
  readonly expectedPlanRevision: number;
  readonly alsoCancelBatchIds?: readonly BatchId[];
  readonly amendBatches?: readonly {
    readonly batchId: BatchId;
    readonly expectedPlanRevision: number;
    readonly batch: CommandBatch;
    readonly label?: string | null;
  }[];
  readonly validateBeforeWrite?: (ctx: {
    readonly world: WorldRecord;
    readonly existingPendingPlans: readonly PersistedPendingPlanRecord[];
    readonly remainingPlans: readonly PersistedPendingPlanRecord[];
  }) => Promise<void> | void;
}

export interface CancelPendingCommandBatchesResult {
  readonly planQueueRevision: number;
  readonly cancelledBatchIds: readonly BatchId[];
  readonly amendedBatchIds: readonly BatchId[];
}

export interface RealtimeAppliedBatchInput {
  readonly batch: CommandBatch;
  readonly expectedVersion: number;
  readonly appliedVersion: number;
  readonly idempotencyKey?: string | null;
  readonly label?: string | null;
  readonly outcomeJson: unknown;
}

export interface RealtimeEventDeltaInput {
  readonly version?: number;
  readonly sequence: number;
  readonly eventId: string;
  readonly simMinute: SimMinute;
  readonly type: string;
  readonly payload: unknown;
}

export interface RealtimeLedgerEntryInput extends LedgerEntryInput {
  readonly version?: number;
}

export interface CommitRealtimeCheckpointInput {
  readonly worldId: WorldId;
  readonly expectedDurableVersion: number;
  readonly newVersion: number;
  readonly simMinute: SimMinute;
  readonly eventCursor: string;
  readonly snapshot: {
    readonly schemaVersion: number;
    readonly stateJson: unknown;
    readonly stateHash: string;
  };
  readonly events?: readonly RealtimeEventDeltaInput[];
  readonly ledgerEntries?: readonly RealtimeLedgerEntryInput[];
  readonly weeklyReports?: readonly WeeklyReportInput[];
  readonly appliedBatches?: readonly RealtimeAppliedBatchInput[];
  readonly lastWeekReplay?: {
    readonly weekIndex: number;
    readonly payloadJson: unknown;
  } | null;
}

export interface WorldRepository {
  upsertCatalog(bundle: CatalogBundle, contentHash: string): Promise<void>;
  getCatalogBundle(catalogId: CatalogId): Promise<{ bundle: CatalogBundle; contentHash: string } | null>;
  listAirports(catalogId: CatalogId): Promise<AirportFixture[]>;
  listAircraftTypes(catalogId: CatalogId): Promise<AircraftTypeFixture[]>;
  createWorld(input: CreateWorldInput): Promise<WorldRecord>;
  getWorld(worldId: WorldId): Promise<WorldRecord | null>;
  listWorlds(ownerId: string): Promise<WorldRecord[]>;
  loadCheckpoint(worldId: WorldId): Promise<CheckpointRecord>;
  loadReplayLog(worldId: WorldId, fromVersionExclusive: number): Promise<ReplayLog>;
  materializeSnapshot(input: MaterializeSnapshotInput): Promise<void>;
  enqueueCommandBatch(
    batch: CommandBatch,
    options?: EnqueueCommandBatchOptions,
  ): Promise<EnqueuedCommandBatchResult>;
  amendPendingCommandBatch(
    input: AmendPendingCommandBatchInput,
  ): Promise<AmendPendingCommandBatchResult>;
  cancelPendingCommandBatches(
    input: CancelPendingCommandBatchesInput,
  ): Promise<CancelPendingCommandBatchesResult>;
  getCommandBatch(worldId: WorldId, batchId: BatchId): Promise<PersistedBatchRecord | null>;
  findCommandBatchByIdempotencyKey(
    worldId: WorldId,
    idempotencyKey: string,
  ): Promise<PersistedBatchRecord | null>;
  listCommandBatches(worldId: WorldId, limit?: number): Promise<PersistedBatchRecord[]>;
  listPendingCommandBatches(worldId: WorldId, expectedVersion?: number): Promise<CommandBatch[]>;
  listPendingPlans(
    worldId: WorldId,
    expectedVersion?: number,
  ): Promise<PersistedPendingPlanRecord[]>;
  getLastWeekReplay(worldId: WorldId): Promise<PersistedLastWeekReplayRecord | null>;
  upsertLastWeekReplay(input: {
    readonly worldId: WorldId;
    readonly weekIndex: number;
    readonly stateVersion: number;
    readonly payloadJson: unknown;
  }): Promise<PersistedLastWeekReplayRecord>;
  listLedgerEntries(worldId: WorldId, airlineId?: string): Promise<PersistedLedgerEntryRecord[]>;
  listWeeklyReports(worldId: WorldId, airlineId?: string): Promise<PersistedWeeklyReportRecord[]>;
  createAdvanceJob(input: CreateAdvanceJobInput): Promise<{ job: PersistedJobRecord; deduplicated: boolean }>;
  getJob(worldId: WorldId, jobId: JobId): Promise<PersistedJobRecord | null>;
  claimWorld(input: ClaimWorldInput): Promise<WorldRecord>;
  reclaimExpiredAdvanceJob(input: ReclaimExpiredJobInput): Promise<{ world: WorldRecord; job: PersistedJobRecord }>;
  renewAdvanceJobLease(input: RenewAdvanceJobLeaseInput): Promise<boolean>;
  failAdvanceJob(input: FailAdvanceJobInput): Promise<WorldRecord>;
  commitChunk(input: CommitChunkInput): Promise<WorldRecord>;
  commitRealtimeCheckpoint(input: CommitRealtimeCheckpointInput): Promise<WorldRecord>;
  recoverInterruptedRunningState(now?: Date): Promise<InterruptedRecoverySweepResult>;
  rollbackWorldToSnapshotVersion(input: RollbackWorldToSnapshotInput): Promise<WorldRecord>;
  upsertWorldSave(input: UpsertWorldSaveInput): Promise<PersistedWorldSaveRecord>;
  getWorldSave(saveId: SaveId): Promise<PersistedWorldSaveRecord | null>;
  listWorldSaves(ownerId: string): Promise<PersistedWorldSaveRecord[]>;
  listWorldSavesByWorld(worldId: WorldId): Promise<PersistedWorldSaveRecord[]>;
  deleteWorldSave(saveId: SaveId): Promise<boolean>;
  pruneAutosaveSlots(worldId: WorldId, keepCount: number): Promise<SaveId[]>;
  updateWorldAutosaveEnabled(worldId: WorldId, autosaveEnabled: boolean): Promise<WorldRecord>;
  updateWorldLastManualSaveVersion(worldId: WorldId, version: number | null): Promise<WorldRecord>;
  hasRunningAdvanceActivity(): Promise<boolean>;
  restoreWorldFromSave(input: RestoreWorldFromSaveInput): Promise<WorldRecord>;
}

export interface Persistence {
  readonly driver: DbDriver;
  readonly dataDir: string | null;
  readonly quarantinedCorruptDir: string | null;
  readonly worlds: WorldRepository;
  migrate(): Promise<void>;
  checkpoint(): Promise<void>;
  healthCheck(): Promise<boolean>;
  close(): Promise<void>;
}

export interface PersistenceConfig {
  readonly driver: DbDriver;
  readonly pgliteDataDir?: string;
  readonly databaseUrl?: string;
  readonly migrationsFolder?: string;
}
