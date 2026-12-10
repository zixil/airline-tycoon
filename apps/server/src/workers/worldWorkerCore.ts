import {
  MINUTES_PER_WEEK,
  type WorldId,
} from '@airline-tycoon/shared';
import { createWorldAiPlanningHook } from '@airline-tycoon/ai';
import {
  EVENT_PRIORITY,
  advanceTo,
  canonicalJsonStringify,
  createCatalogIndex,
  deserializeWorldStateFromJson,
  formatEventCursor,
  serializeCanonicalWorldState,
  sha256Bytes,
  type CatalogIndex,
  type CommandBatchStepOutcome,
  type WorldState,
} from '@airline-tycoon/simulation';
import type {
  CommittedWorldProjection,
  ComputedBatchOutcomeDelta,
  ComputedWeeklyReportDelta,
  HostToWorkerMessage,
  PlayerSaveSummary,
  WorkerToHostMessage,
} from './protocol.js';
import { SharedMemoryComputePool } from './computePool.js';

type HotWorldSlot =
  | {
      readonly mode: 'committed';
      readonly state: WorldState;
      readonly version: number;
      readonly fencingToken: string;
      readonly catalog: CatalogIndex;
    }
  | {
      readonly mode: 'unacknowledged_candidate';
      readonly chunkId: string;
      readonly inputVersion: number;
      readonly proposedVersion: number;
      readonly fencingToken: string;
      readonly candidateState: WorldState;
      readonly catalog: CatalogIndex;
    };

const WORKER_UTF8_ENCODER = new TextEncoder();

function encodeAndHashCanonicalWorldState(state: WorldState): {
  readonly canonicalJson: string;
  readonly canonicalStateBytes: Uint8Array;
  readonly stateHash: string;
} {
  const canonicalJson = serializeCanonicalWorldState(state);
  const canonicalStateBytes = WORKER_UTF8_ENCODER.encode(canonicalJson);
  const stateHash = sha256Bytes(canonicalStateBytes);
  return { canonicalJson, canonicalStateBytes, stateHash };
}

function buildPlayerSaveSummary(state: WorldState): PlayerSaveSummary | undefined {
  const player = Object.values(state.airlines).find((a) => a.isHuman);
  if (!player) {
    return undefined;
  }
  let fleetCount = 0;
  for (const ac of Object.values(state.fleet)) {
    if (ac.ownerAirlineId === player.id && ac.lifecycle !== 'sold') {
      fleetCount += 1;
    }
  }
  let routeCount = 0;
  for (const svc of Object.values(state.services)) {
    if (svc.airlineId === player.id && svc.lifecycle !== 'discontinued') {
      routeCount += 1;
    }
  }
  return {
    airlineName: player.name,
    cashCents: player.ledger.cash.toString(10),
    fleetCount,
    routeCount,
  };
}

function buildProjection(state: WorldState, committedVersion: number): CommittedWorldProjection {
  const airlineCashCents: Record<string, string> = {};
  for (const [airlineId, airline] of Object.entries(state.airlines)) {
    airlineCashCents[airlineId] = airline.ledger.cash.toString(10);
  }
  return {
    worldId: state.worldId,
    committedVersion,
    simMinute: state.clock.simMinute,
    eventCursor: formatEventCursor(state.clock),
    pausedForBankruptcy: Boolean(state.pausedForBankruptcy),
    airlineCashCents,
  };
}

function mapBatchOutcomes(
  stepOutcomes: readonly CommandBatchStepOutcome[],
): readonly ComputedBatchOutcomeDelta[] {
  if (stepOutcomes.length === 0) {
    return [];
  }

  return stepOutcomes.map((stepOutcome): ComputedBatchOutcomeDelta => {
    const batchStatus = stepOutcome.ok ? 'APPLIED' : 'REJECTED';
    const errorRecord: Record<string, unknown> | null =
      !stepOutcome.ok && stepOutcome.error
        ? {
            code: stepOutcome.error.code,
            message: stepOutcome.error.message,
            ...(stepOutcome.error.details !== undefined
              ? { details: stepOutcome.error.details }
              : {}),
            ...(stepOutcome.error.params !== undefined ? { params: stepOutcome.error.params } : {}),
          }
        : null;

    return {
      batchId: stepOutcome.batchId,
      status: batchStatus,
      outcomeJson: stepOutcome.ok
        ? { ok: true }
        : {
            ok: false,
            ...(stepOutcome.failedCommandId !== undefined
              ? { failedCommandId: stepOutcome.failedCommandId }
              : {}),
            error: errorRecord,
          },
      commandOutcomes: stepOutcome.commandIds.map((cmdId) => ({
        commandId: cmdId,
        status: batchStatus,
        errorJson:
          !stepOutcome.ok &&
          (stepOutcome.failedCommandId === undefined || stepOutcome.failedCommandId === cmdId)
            ? errorRecord
            : null,
      })),
    };
  });
}

/**
 * Pure-compute fenced world engine running inside a worker thread with ZERO database handles.
 * Enforces ARCHITECTURE.md §3 durable worker acknowledgement:
 * - Never retains two writable copies of WorldState
 * - Never advances or publishes projections from an unacknowledged candidate state
 * - Wipes hot state immediately on CommitRejected, EvictWorld, or fencing/version mismatch.
 */
export interface WorldComputeWorkerEngineOptions {
  readonly computePoolSize?: number;
}

export class WorldComputeWorkerEngine {
  private readonly slots = new Map<WorldId, HotWorldSlot>();
  private readonly catalogs = new Map<string, CatalogIndex>();
  private readonly aiPlanningHook = createWorldAiPlanningHook();
  private readonly computePool: SharedMemoryComputePool | null;

  public constructor(options?: WorldComputeWorkerEngineOptions) {
    const poolSize = options?.computePoolSize ?? 1;
    this.computePool =
      poolSize > 1 ? new SharedMemoryComputePool({ workerCount: poolSize }) : null;
  }

  public async close(): Promise<void> {
    this.slots.clear();
    this.catalogs.clear();
    if (this.computePool) {
      await this.computePool.close();
    }
  }

  public handleMessage(msg: HostToWorkerMessage): WorkerToHostMessage {
    switch (msg.kind) {
      case 'HydrateWorld': {
        try {
          const catKey = `${msg.catalog.catalogId}@${msg.catalog.version}`;
          let catalog = this.catalogs.get(catKey);
          if (!catalog) {
            catalog = this.computePool
              ? this.computePool.prepareCatalogAndStaticDemand(msg.catalog).catalog
              : createCatalogIndex(msg.catalog);
            this.catalogs.set(catKey, catalog);
          }

          const state = deserializeWorldStateFromJson(msg.stateJson);
          const initialEncoded = encodeAndHashCanonicalWorldState(state);
          if (initialEncoded.stateHash !== msg.stateHash) {
            this.slots.delete(msg.worldId);
            return {
              kind: 'WorkerError',
              requestId: msg.requestId,
              worldId: msg.worldId,
              code: 'HASH_MISMATCH',
              message: `Worker hydration hash mismatch for world "${msg.worldId}": expected ${msg.stateHash}, computed ${initialEncoded.stateHash}`,
            };
          }

          const syncedState: WorldState =
            state.currentVersion === msg.version
              ? state
              : {
                  ...state,
                  currentVersion: msg.version,
                };
          const syncedEncoded =
            state.currentVersion === msg.version
              ? initialEncoded
              : encodeAndHashCanonicalWorldState(syncedState);

          this.slots.set(msg.worldId, {
            mode: 'committed',
            state: syncedState,
            version: msg.version,
            fencingToken: msg.fencingToken,
            catalog,
          });

          return {
            kind: 'WorldHydrated',
            requestId: msg.requestId,
            worldId: msg.worldId,
            version: msg.version,
            eventCursor: formatEventCursor(syncedState.clock),
            stateHash: syncedEncoded.stateHash,
            canonicalStateBytes: syncedEncoded.canonicalStateBytes,
          };
        } catch (err) {
          this.slots.delete(msg.worldId);
          return {
            kind: 'WorkerError',
            requestId: msg.requestId,
            worldId: msg.worldId,
            code: 'COMPUTE_FAILURE',
            message: err instanceof Error ? err.message : String(err),
          };
        }
      }

      case 'ComputeChunk': {
        const slot = this.slots.get(msg.worldId);
        if (!slot) {
          return {
            kind: 'WorkerError',
            requestId: msg.requestId,
            worldId: msg.worldId,
            code: 'COLD_WORKER',
            message: `World "${msg.worldId}" is cold in worker; hydrate from checkpoint + replay log first`,
          };
        }

        if (slot.mode === 'unacknowledged_candidate') {
          // Strict invariant: NEVER advance unacknowledged candidate state! Wipe and require reconciliation.
          this.slots.delete(msg.worldId);
          return {
            kind: 'WorkerError',
            requestId: msg.requestId,
            worldId: msg.worldId,
            code: 'UNACKNOWLEDGED_CANDIDATE',
            message: `Cannot advance world "${msg.worldId}": chunk "${slot.chunkId}" is awaiting durable CommitAccepted acknowledgement`,
          };
        }

        if (slot.version !== msg.inputVersion || slot.fencingToken !== msg.fencingToken) {
          this.slots.delete(msg.worldId);
          return {
            kind: 'WorkerError',
            requestId: msg.requestId,
            worldId: msg.worldId,
            code: 'STALE_WORKER_FENCE',
            message: `Worker fencing/version mismatch on world "${msg.worldId}" (slot v=${String(slot.version)} fence=${slot.fencingToken}, request v=${String(msg.inputVersion)} fence=${msg.fencingToken})`,
          };
        }

        try {
          const step = advanceTo({
            state: {
              ...slot.state,
              currentVersion: msg.inputVersion,
            },
            catalog: slot.catalog,
            targetMinute: msg.targetMinute,
            targetPhase: msg.targetPhase,
            ...(msg.maxEvents !== undefined ? { maxEvents: msg.maxEvents } : {}),
            ...(msg.commandBatches && msg.commandBatches.length > 0
              ? { commandBatches: msg.commandBatches }
              : {}),
            ...(this.computePool ? { parallelExecutor: this.computePool } : {}),
            aiPlanningHook: this.aiPlanningHook,
          });

          const proposedVersion = msg.inputVersion + 1;
          const candidateState: WorldState = {
            ...step.state,
            currentVersion: proposedVersion,
          };

          // Replace slot with unacknowledged candidate (only one WorldState retained in memory).
          this.slots.set(msg.worldId, {
            mode: 'unacknowledged_candidate',
            chunkId: msg.chunkId,
            inputVersion: msg.inputVersion,
            proposedVersion,
            fencingToken: msg.fencingToken,
            candidateState,
            catalog: slot.catalog,
          });

          const isFinalChunk = step.reachedTarget || step.stoppedByBankruptcy;
          const atWeekCloseBoundary =
            Number(candidateState.clock.simMinute) % MINUTES_PER_WEEK === 0 &&
            candidateState.clock.phase === EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING;
          const shouldSnapshot =
            msg.emitSnapshot || atWeekCloseBoundary || step.stoppedByBankruptcy;
          const shouldEncodeCanonical = shouldSnapshot || isFinalChunk;
          const encodedCanonical = shouldEncodeCanonical
            ? encodeAndHashCanonicalWorldState(candidateState)
            : undefined;

          const snapshot =
            shouldSnapshot && encodedCanonical
              ? {
                  schemaVersion: candidateState.schemaVersion,
                  stateJson: JSON.parse(encodedCanonical.canonicalJson) as Record<string, unknown>,
                  stateHash: encodedCanonical.stateHash,
                }
              : undefined;

          const weeklyReports: ComputedWeeklyReportDelta[] = [];
          for (const wr of step.weekReports) {
            for (const [airlineId, airlineReport] of Object.entries(wr.airlines)) {
              weeklyReports.push({
                week: wr.weekIndex,
                airlineId,
                metricsJson: JSON.parse(canonicalJsonStringify(airlineReport)) as Record<
                  string,
                  unknown
                >,
              });
            }
          }

          const playerSaveSummary = encodedCanonical
            ? buildPlayerSaveSummary(candidateState)
            : undefined;

          return {
            kind: 'ChunkComputed',
            requestId: msg.requestId,
            worldId: msg.worldId,
            chunkId: msg.chunkId,
            inputVersion: msg.inputVersion,
            proposedVersion,
            fencingToken: msg.fencingToken,
            simMinute: candidateState.clock.simMinute,
            eventCursor: formatEventCursor(candidateState.clock),
            eventsProcessed: step.eventsProcessed,
            reachedTarget: step.reachedTarget,
            stoppedByMaxEvents: step.stoppedByMaxEvents,
            stoppedByBankruptcy: step.stoppedByBankruptcy,
            ...(snapshot ? { snapshot } : {}),
            ...(encodedCanonical
              ? {
                  canonicalStateBytes: encodedCanonical.canonicalStateBytes,
                  canonicalStateHash: encodedCanonical.stateHash,
                }
              : {}),
            ...(playerSaveSummary ? { playerSaveSummary } : {}),
            events: step.executedEvents.map((ev) => ({
              sequence: ev.sequence,
              eventId: ev.id,
              simMinute: ev.simMinute,
              type: ev.kind,
              payload: { priority: ev.priority },
            })),
            ledgerEntries: step.ledgerEntries.map((entry) => ({
              entryId: entry.entryId,
              airlineId: entry.airlineId,
              account: entry.account,
              debitCents: entry.debitCents.toString(10),
              creditCents: entry.creditCents.toString(10),
              transactionId: entry.transactionId,
              settlementId: entry.settlementId,
            })),
            weeklyReports,
            batchOutcomes: mapBatchOutcomes(step.batchOutcomes),
          };
        } catch (err) {
          this.slots.delete(msg.worldId);
          return {
            kind: 'WorkerError',
            requestId: msg.requestId,
            worldId: msg.worldId,
            code: 'COMPUTE_FAILURE',
            message: err instanceof Error ? err.message : String(err),
          };
        }
      }

      case 'CommitAccepted': {
        const slot = this.slots.get(msg.worldId);
        if (
          !slot ||
          slot.mode !== 'unacknowledged_candidate' ||
          slot.chunkId !== msg.chunkId ||
          slot.proposedVersion !== msg.committedVersion ||
          slot.fencingToken !== msg.fencingToken
        ) {
          this.slots.delete(msg.worldId);
          return {
            kind: 'WorkerError',
            requestId: msg.requestId,
            worldId: msg.worldId,
            code: 'ACK_MISMATCH',
            message: `CommitAccepted mismatch on world "${msg.worldId}" for chunk "${msg.chunkId}"`,
          };
        }

        const committedState: WorldState = {
          ...slot.candidateState,
          currentVersion: msg.committedVersion,
        };
        this.slots.set(msg.worldId, {
          mode: 'committed',
          state: committedState,
          version: msg.committedVersion,
          fencingToken: msg.fencingToken,
          catalog: slot.catalog,
        });

        return {
          kind: 'CommitAcknowledged',
          requestId: msg.requestId,
          worldId: msg.worldId,
          chunkId: msg.chunkId,
          committedVersion: msg.committedVersion,
          projection: buildProjection(committedState, msg.committedVersion),
        };
      }

      case 'CommitRejected': {
        this.slots.delete(msg.worldId);
        return {
          kind: 'CandidateDiscarded',
          requestId: msg.requestId,
          worldId: msg.worldId,
          chunkId: msg.chunkId,
        };
      }

      case 'EvictWorld': {
        this.slots.delete(msg.worldId);
        return {
          kind: 'CandidateDiscarded',
          requestId: msg.requestId,
          worldId: msg.worldId,
        };
      }

      case 'InspectSlot': {
        const slot = this.slots.get(msg.worldId);
        if (!slot) {
          return {
            kind: 'SlotInspected',
            requestId: msg.requestId,
            worldId: msg.worldId,
            mode: 'absent',
            version: null,
            fencingToken: null,
          };
        }
        return {
          kind: 'SlotInspected',
          requestId: msg.requestId,
          worldId: msg.worldId,
          mode: slot.mode,
          version: slot.mode === 'committed' ? slot.version : slot.proposedVersion,
          fencingToken: slot.fencingToken,
        };
      }

      case 'Shutdown': {
        this.slots.clear();
        this.catalogs.clear();
        return {
          kind: 'ShutdownAck',
          requestId: msg.requestId,
        };
      }
    }
  }
}
