import {
  MINUTES_PER_WEEK,
  type WorldId,
} from '@airline-tycoon/shared';
import { createWorldAiPlanningHook, type AiPlanningProfiler } from '@airline-tycoon/ai';
import {
  EVENT_PRIORITY,
  advanceTo,
  canonicalJsonStringify,
  createCatalogIndex,
  deserializeWorldStateFromJson,
  formatEventCursor,
  getAirlineOperatingBaseIds,
  registerPrebuiltStaticCatalogOdDemandTable,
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
import { WorkerStageProfiler, nowMs, roundMs } from '../telemetry/perf.js';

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
  readonly serializeMs: number;
  readonly stateHashMs: number;
} {
  const tSer = nowMs();
  const canonicalJson = serializeCanonicalWorldState(state);
  const canonicalStateBytes = WORKER_UTF8_ENCODER.encode(canonicalJson);
  const serializeMs = nowMs() - tSer;

  const tHash = nowMs();
  const stateHash = sha256Bytes(canonicalStateBytes);
  const stateHashMs = nowMs() - tHash;
  return { canonicalJson, canonicalStateBytes, stateHash, serializeMs, stateHashMs };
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
    operatingBaseIds: [...getAirlineOperatingBaseIds(player)],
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
        ? {
            ok: true,
            ...(stepOutcome.resolvedAircraftRefs !== undefined
              ? { resolvedAircraftRefs: stepOutcome.resolvedAircraftRefs }
              : {}),
          }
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
  private activeAiProfiler: AiPlanningProfiler | undefined;
  private readonly aiPlanningHook = createWorldAiPlanningHook({
    profiler: {
      startRival: (airlineId) =>
        this.activeAiProfiler?.startRival?.(airlineId) ?? (() => undefined),
    },
  });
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
          let catalogIndexBuildMs = 0;
          let odPoolSpawnMs = 0;
          let odMatrixComputeMs = 0;
          let cacheHit = true;

          if (!catalog) {
            const shared = msg.sharedCatalogMatrices;
            const A = msg.catalog.airports.length;
            const totalCells = A * A;
            if (
              shared &&
              shared.airportCount === A &&
              shared.distanceMatrixBuffer.byteLength >= totalCells * Int32Array.BYTES_PER_ELEMENT &&
              shared.weeklyDemandBuffer.byteLength >= totalCells * Int32Array.BYTES_PER_ELEMENT &&
              shared.leisureDemandBuffer.byteLength >= totalCells * Int32Array.BYTES_PER_ELEMENT &&
              shared.businessDemandBuffer.byteLength >= totalCells * Int32Array.BYTES_PER_ELEMENT &&
              shared.premiumDemandBuffer.byteLength >= totalCells * Int32Array.BYTES_PER_ELEMENT &&
              shared.colonRankByAirportIdxBuffer.byteLength >= A * Uint16Array.BYTES_PER_ELEMENT &&
              shared.colonAirportIdxByRankBuffer.byteLength >= A * Uint16Array.BYTES_PER_ELEMENT
            ) {
              const tIdx = nowMs();
              const distanceMatrix = new Int32Array(shared.distanceMatrixBuffer, 0, totalCells);
              catalog = createCatalogIndex(msg.catalog, undefined, {
                prebuiltDistanceMatrix: distanceMatrix,
                prebuiltDistanceMatrixAllComputed: true,
              });
              registerPrebuiltStaticCatalogOdDemandTable(
                catalog,
                {
                  weeklyDemandMatrix: new Int32Array(shared.weeklyDemandBuffer, 0, totalCells),
                  leisureDemandMatrix: new Int32Array(shared.leisureDemandBuffer, 0, totalCells),
                  businessDemandMatrix: new Int32Array(shared.businessDemandBuffer, 0, totalCells),
                  premiumDemandMatrix: new Int32Array(shared.premiumDemandBuffer, 0, totalCells),
                  totalCatalogWeeklyPotentialDemand: BigInt(
                    shared.totalCatalogWeeklyPotentialDemand,
                  ),
                  epoch0TotalPotentialDemand: BigInt(shared.epoch0TotalPotentialDemand),
                  overflowCells: shared.overflowCells.map((cell) => ({
                    cellIndex: cell.cellIndex,
                    weekly: BigInt(cell.weekly),
                    leisure: BigInt(cell.leisure),
                    business: BigInt(cell.business),
                    premium: BigInt(cell.premium),
                  })),
                  colonRankByAirportIdx: new Uint16Array(shared.colonRankByAirportIdxBuffer, 0, A),
                  colonAirportIdxByRank: new Uint16Array(shared.colonAirportIdxByRankBuffer, 0, A),
                },
                shared.rulesVersion,
              );
              catalogIndexBuildMs = roundMs(nowMs() - tIdx);
              odPoolSpawnMs = 0;
              odMatrixComputeMs = 0;
              cacheHit = true;
            } else if (this.computePool) {
              const prepared = this.computePool.prepareCatalogAndStaticDemand(msg.catalog);
              catalog = prepared.catalog;
              catalogIndexBuildMs = prepared.perf.catalogIndexBuildMs;
              odPoolSpawnMs = prepared.perf.odPoolSpawnMs;
              odMatrixComputeMs = prepared.perf.odMatrixComputeMs;
              cacheHit = prepared.perf.cacheHit;
            } else {
              const tIdx = nowMs();
              catalog = createCatalogIndex(msg.catalog);
              catalogIndexBuildMs = roundMs(nowMs() - tIdx);
              cacheHit = false;
            }
            this.catalogs.set(catKey, catalog);
          }

          const tDeser = nowMs();
          const state = deserializeWorldStateFromJson(msg.stateJson);
          const deserializeMs = roundMs(nowMs() - tDeser);

          const initialEncoded = encodeAndHashCanonicalWorldState(state);
          let totalStateHashMs = initialEncoded.serializeMs + initialEncoded.stateHashMs;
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
          if (state.currentVersion !== msg.version) {
            totalStateHashMs += syncedEncoded.serializeMs + syncedEncoded.stateHashMs;
          }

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
            hydratePerf: {
              catalogIndexBuildMs: roundMs(catalogIndexBuildMs),
              odPoolSpawnMs: roundMs(odPoolSpawnMs),
              odMatrixComputeMs: roundMs(odMatrixComputeMs),
              cacheHit,
              deserializeMs,
              stateHashMs: roundMs(totalStateHashMs),
            },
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
          const stageProfiler = new WorkerStageProfiler();
          this.activeAiProfiler = stageProfiler;
          const tAdvance = nowMs();
          let step;
          try {
            step = advanceTo({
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
              captureServiceTraffic: true,
              captureLastWeekReplay: true,
              profiler: stageProfiler,
            });
          } finally {
            this.activeAiProfiler = undefined;
          }
          const advanceTotalMs = nowMs() - tAdvance;
          const profile = stageProfiler.snapshot();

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

          let checkpointSerializeMs = encodedCanonical ? encodedCanonical.serializeMs : 0;
          const stateHashMs = encodedCanonical ? encodedCanonical.stateHashMs : 0;

          const tSnapParse = nowMs();
          const snapshot =
            shouldSnapshot && encodedCanonical
              ? {
                  schemaVersion: candidateState.schemaVersion,
                  stateJson: JSON.parse(encodedCanonical.canonicalJson) as Record<string, unknown>,
                  stateHash: encodedCanonical.stateHash,
                }
              : undefined;

          const trafficByWeek = new Map<
            number,
            NonNullable<typeof step.weeklyServiceTraffic>[number]['byAirline']
          >();
          for (const wt of step.weeklyServiceTraffic ?? []) {
            trafficByWeek.set(wt.weekIndex, wt.byAirline);
          }

          const weeklyReports: ComputedWeeklyReportDelta[] = [];
          for (const wr of step.weekReports) {
            const weekTrafficByAirline = trafficByWeek.get(wr.weekIndex);
            for (const [airlineId, airlineReport] of Object.entries(wr.airlines)) {
              const metricsJson = JSON.parse(canonicalJsonStringify(airlineReport)) as Record<
                string,
                unknown
              >;
              const serviceTraffic = weekTrafficByAirline?.[airlineId];
              if (serviceTraffic !== undefined) {
                metricsJson.serviceTraffic = serviceTraffic.map((item) => ({
                  serviceId: item.serviceId,
                  airlineId: item.airlineId,
                  originId: item.originId,
                  destinationId: item.destinationId,
                  departures: item.departures,
                  offeredSeats: item.offeredSeats.toString(10),
                  boardedPassengers: item.boardedPassengers.toString(10),
                  loadFactorBps: item.loadFactorBps,
                  legRevenueCents: item.legRevenueCents.toString(10),
                  legOperatingCostCents: item.legOperatingCostCents.toString(10),
                }));
              }
              weeklyReports.push({
                week: wr.weekIndex,
                airlineId,
                metricsJson,
              });
            }
          }
          checkpointSerializeMs += nowMs() - tSnapParse;

          let activeRouteCount = 0;
          for (const svc of Object.values(candidateState.services)) {
            if (svc.lifecycle !== 'discontinued') {
              activeRouteCount += 1;
            }
          }
          const activeFlightCount = Object.keys(candidateState.occurrences).length;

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
            ...(step.lastCompletedWeekReplay !== undefined && step.lastCompletedWeekReplay !== null
              ? { lastCompletedWeekReplay: step.lastCompletedWeekReplay }
              : {}),
            batchOutcomes: mapBatchOutcomes(step.batchOutcomes),
            chunkPerf: {
              simulationTotalMs: roundMs(Math.max(0, advanceTotalMs - profile.aiPlanningTotalMs)),
              aiPlanningTotalMs: profile.aiPlanningTotalMs,
              simulationStagesMs: profile.simulationStagesMs,
              simulationCounters: profile.simulationCounters,
              aiRivals: profile.aiRivals,
              stateHashMs: roundMs(stateHashMs),
              checkpointSerializeMs: roundMs(checkpointSerializeMs),
              activeRouteCount,
              activeFlightCount,
            },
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
