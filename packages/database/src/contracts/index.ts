import type {
  AircraftTypeFixture,
  AirportFixture,
  BatchId,
  BatchStatus,
  CatalogBundle,
  CatalogId,
  CommandBatch,
  CommandId,
  CommandStatus,
  JobId,
  JobStatus,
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
  readonly simMinute: SimMinute;
  readonly eventCursor: string;
  readonly status: WorldStatus;
  readonly claimToken: string | null;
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
  readonly status: BatchStatus;
  readonly appliedVersion: number | null;
  readonly outcomeJson: unknown;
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

export interface WeeklyReportInput {
  readonly week: number;
  readonly airlineId: string;
  readonly metricsJson: unknown;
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
  readonly expectedVersion: number;
  readonly newVersion: number;
  readonly simMinute: SimMinute;
  readonly eventCursor: string;
  readonly jobId?: JobId;
  readonly jobStatus?: Extract<JobStatus, 'SUCCEEDED' | 'FAILED'>;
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
}

export interface WorldRepository {
  upsertCatalog(bundle: CatalogBundle, contentHash: string): Promise<void>;
  listAirports(catalogId: CatalogId): Promise<AirportFixture[]>;
  listAircraftTypes(catalogId: CatalogId): Promise<AircraftTypeFixture[]>;
  createWorld(input: CreateWorldInput): Promise<WorldRecord>;
  getWorld(worldId: WorldId): Promise<WorldRecord | null>;
  loadCheckpoint(worldId: WorldId): Promise<CheckpointRecord>;
  loadReplayLog(worldId: WorldId, fromVersionExclusive: number): Promise<ReplayLog>;
  enqueueCommandBatch(batch: CommandBatch): Promise<PersistedBatchRecord>;
  getCommandBatch(worldId: WorldId, batchId: BatchId): Promise<PersistedBatchRecord | null>;
  createAdvanceJob(input: CreateAdvanceJobInput): Promise<{ job: PersistedJobRecord; deduplicated: boolean }>;
  getJob(worldId: WorldId, jobId: JobId): Promise<PersistedJobRecord | null>;
  claimWorld(input: ClaimWorldInput): Promise<WorldRecord>;
  commitChunk(input: CommitChunkInput): Promise<WorldRecord>;
}

export interface Persistence {
  readonly driver: DbDriver;
  readonly dataDir: string | null;
  readonly worlds: WorldRepository;
  migrate(): Promise<void>;
  healthCheck(): Promise<boolean>;
  close(): Promise<void>;
}

export interface PersistenceConfig {
  readonly driver: DbDriver;
  readonly pgliteDataDir?: string;
  readonly databaseUrl?: string;
  readonly migrationsFolder?: string;
}
