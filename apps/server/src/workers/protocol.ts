import type {
  AirportId,
  BatchId,
  BatchStatus,
  CatalogBundle,
  CommandBatch,
  CommandId,
  CommandStatus,
  CompletedWeekReplaySnapshot,
  SimMinute,
  WorldId,
} from '@airline-tycoon/shared';
import type { EventPriorityCode, SimulationProfileStage } from '@airline-tycoon/simulation';
import type { RivalAiPerfEntry } from '../telemetry/perf.js';

export interface WorkerHydratePerf {
  readonly catalogIndexBuildMs: number;
  readonly odPoolSpawnMs: number;
  readonly odMatrixComputeMs: number;
  readonly cacheHit: boolean;
  readonly deserializeMs: number;
  readonly stateHashMs: number;
  readonly ipcToWorkerMs?: number;
  readonly ipcFromWorkerMs?: number;
}

export interface WorkerChunkPerf {
  readonly simulationTotalMs: number;
  readonly aiPlanningTotalMs: number;
  readonly simulationStagesMs: Readonly<Record<SimulationProfileStage, number>>;
  readonly simulationCounters: Readonly<Record<string, number>>;
  readonly aiRivals: readonly RivalAiPerfEntry[];
  readonly stateHashMs: number;
  readonly checkpointSerializeMs: number;
  readonly activeRouteCount: number;
  readonly activeFlightCount: number;
  readonly ipcToWorkerMs?: number;
  readonly ipcFromWorkerMs?: number;
}

export interface SerializedLedgerEntry {
  readonly entryId: string;
  readonly airlineId: string;
  readonly account: string;
  readonly debitCents: string;
  readonly creditCents: string;
  readonly transactionId: string;
  readonly settlementId: string;
}

export interface ComputedEventDelta {
  readonly sequence: number;
  readonly eventId: string;
  readonly simMinute: SimMinute;
  readonly type: string;
  readonly payload: {
    readonly priority: EventPriorityCode;
  };
}

export interface ComputedWeeklyReportDelta {
  readonly week: number;
  readonly airlineId: string;
  readonly metricsJson: Record<string, unknown>;
}

export interface ComputedBatchOutcomeDelta {
  readonly batchId: BatchId;
  readonly status: Exclude<BatchStatus, 'PENDING'>;
  readonly outcomeJson: Record<string, unknown>;
  readonly commandOutcomes: readonly {
    readonly commandId: CommandId;
    readonly status: Exclude<CommandStatus, 'PENDING'>;
    readonly errorJson: Record<string, unknown> | null;
  }[];
}

export interface PlayerSaveSummary {
  readonly airlineName: string;
  readonly operatingBaseIds?: readonly AirportId[];
  readonly cashCents: string;
  readonly fleetCount: number;
  readonly routeCount: number;
}

export interface CommittedWorldProjection {
  readonly worldId: WorldId;
  readonly committedVersion: number;
  readonly simMinute: SimMinute;
  readonly eventCursor: string;
  readonly pausedForBankruptcy: boolean;
  readonly airlineCashCents: Readonly<Record<string, string>>;
}

export interface SharedCatalogMatricesPayload {
  readonly catalogCacheKey: string;
  readonly rulesVersion: string;
  readonly airportCount: number;
  readonly distanceMatrixBuffer: SharedArrayBuffer;
  readonly weeklyDemandBuffer: SharedArrayBuffer;
  readonly leisureDemandBuffer: SharedArrayBuffer;
  readonly businessDemandBuffer: SharedArrayBuffer;
  readonly premiumDemandBuffer: SharedArrayBuffer;
  readonly colonRankByAirportIdxBuffer: SharedArrayBuffer;
  readonly colonAirportIdxByRankBuffer: SharedArrayBuffer;
  readonly totalCatalogWeeklyPotentialDemand: string;
  readonly epoch0TotalPotentialDemand: string;
  readonly overflowCells: readonly {
    readonly cellIndex: number;
    readonly weekly: string;
    readonly leisure: string;
    readonly business: string;
    readonly premium: string;
  }[];
}

export type HostToWorkerMessage =
  | {
      readonly kind: 'HydrateWorld';
      readonly requestId: string;
      readonly sentAtAbsMs?: number;
      readonly worldId: WorldId;
      readonly catalog: CatalogBundle;
      readonly sharedCatalogMatrices?: SharedCatalogMatricesPayload;
      readonly stateJson: Record<string, unknown>;
      readonly stateHash: string;
      readonly version: number;
      readonly fencingToken: string;
    }
  | {
      readonly kind: 'ComputeChunk';
      readonly requestId: string;
      readonly sentAtAbsMs?: number;
      readonly worldId: WorldId;
      readonly chunkId: string;
      readonly inputVersion: number;
      readonly fencingToken: string;
      readonly targetMinute: SimMinute;
      readonly targetPhase: EventPriorityCode;
      readonly maxEvents?: number;
      readonly commandBatches?: readonly CommandBatch[];
      readonly emitSnapshot: boolean;
    }
  | {
      readonly kind: 'CommitAccepted';
      readonly requestId: string;
      readonly sentAtAbsMs?: number;
      readonly worldId: WorldId;
      readonly chunkId: string;
      readonly committedVersion: number;
      readonly fencingToken: string;
    }
  | {
      readonly kind: 'CommitRejected';
      readonly requestId: string;
      readonly sentAtAbsMs?: number;
      readonly worldId: WorldId;
      readonly chunkId: string;
      readonly fencingToken: string;
      readonly reason: string;
    }
  | {
      readonly kind: 'EvictWorld';
      readonly requestId: string;
      readonly sentAtAbsMs?: number;
      readonly worldId: WorldId;
    }
  | {
      readonly kind: 'InspectSlot';
      readonly requestId: string;
      readonly sentAtAbsMs?: number;
      readonly worldId: WorldId;
    }
  | {
      readonly kind: 'Shutdown';
      readonly requestId: string;
      readonly sentAtAbsMs?: number;
    };

export type HostToWorkerRequest = HostToWorkerMessage extends infer M
  ? M extends HostToWorkerMessage
    ? Omit<M, 'requestId'>
    : never
  : never;

export type WorkerToHostMessage =
  | {
      readonly kind: 'WorldHydrated';
      readonly requestId: string;
      readonly workerSentAtAbsMs?: number;
      readonly worldId: WorldId;
      readonly version: number;
      readonly eventCursor: string;
      readonly stateHash: string;
      readonly canonicalStateBytes?: Uint8Array;
      readonly hydratePerf?: WorkerHydratePerf;
    }
  | {
      readonly kind: 'ChunkComputed';
      readonly requestId: string;
      readonly workerSentAtAbsMs?: number;
      readonly worldId: WorldId;
      readonly chunkId: string;
      readonly inputVersion: number;
      readonly proposedVersion: number;
      readonly fencingToken: string;
      readonly simMinute: SimMinute;
      readonly eventCursor: string;
      readonly eventsProcessed: number;
      readonly reachedTarget: boolean;
      readonly stoppedByMaxEvents: boolean;
      readonly stoppedByBankruptcy: boolean;
      readonly snapshot?: {
        readonly schemaVersion: number;
        readonly stateJson: Record<string, unknown>;
        readonly stateHash: string;
      };
      readonly canonicalStateBytes?: Uint8Array;
      readonly canonicalStateHash?: string;
      readonly playerSaveSummary?: PlayerSaveSummary;
      readonly events: readonly ComputedEventDelta[];
      readonly ledgerEntries: readonly SerializedLedgerEntry[];
      readonly weeklyReports: readonly ComputedWeeklyReportDelta[];
      readonly lastCompletedWeekReplay?: CompletedWeekReplaySnapshot | null;
      readonly batchOutcomes: readonly ComputedBatchOutcomeDelta[];
      readonly chunkPerf?: WorkerChunkPerf;
    }
  | {
      readonly kind: 'CommitAcknowledged';
      readonly requestId: string;
      readonly workerSentAtAbsMs?: number;
      readonly worldId: WorldId;
      readonly chunkId: string;
      readonly committedVersion: number;
      readonly projection: CommittedWorldProjection;
    }
  | {
      readonly kind: 'CandidateDiscarded';
      readonly requestId: string;
      readonly workerSentAtAbsMs?: number;
      readonly worldId: WorldId;
      readonly chunkId?: string;
    }
  | {
      readonly kind: 'SlotInspected';
      readonly requestId: string;
      readonly workerSentAtAbsMs?: number;
      readonly worldId: WorldId;
      readonly mode: 'absent' | 'committed' | 'unacknowledged_candidate';
      readonly version: number | null;
      readonly fencingToken: string | null;
    }
  | {
      readonly kind: 'ShutdownAck';
      readonly requestId: string;
      readonly workerSentAtAbsMs?: number;
    }
  | {
      readonly kind: 'WorkerError';
      readonly requestId: string;
      readonly workerSentAtAbsMs?: number;
      readonly worldId?: WorldId;
      readonly code:
        | 'COLD_WORKER'
        | 'UNACKNOWLEDGED_CANDIDATE'
        | 'STALE_WORKER_FENCE'
        | 'ACK_MISMATCH'
        | 'HASH_MISMATCH'
        | 'COMPUTE_FAILURE';
      readonly message: string;
    };
