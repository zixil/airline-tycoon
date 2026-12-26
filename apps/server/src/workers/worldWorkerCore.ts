import {
  CABIN_CLASS4_ORDER,
  MINUTES_PER_WEEK,
  compareCodepoint,
  type AircraftId,
  type CabinClass4,
  type CommandBatch,
  type CommandId,
  type CompletedWeekReplaySnapshot,
  type StagedTailTransitionReceipt,
  type WorldId,
} from '@airline-tycoon/shared';
import { createWorldAiPlanningHook, type AiPlanningProfiler } from '@airline-tycoon/ai';
import {
  EVENT_PRIORITY,
  advanceRealtimeTicks,
  advanceTo,
  applyRealtimeCommandBatch,
  canonicalJsonStringify,
  createCatalogIndex,
  deserializeWorldStateFromJson,
  formatEventCursor,
  getAirlineOperatingBaseIds,
  registerPrebuiltStaticCatalogOdDemandTable,
  resolveTailOperationalState,
  serializeCanonicalWorldState,
  sha256Bytes,
  type CatalogIndex,
  type CommandBatchStepOutcome,
  type WeekReport,
  type WeekServiceTrafficReport,
  type WorldState,
} from '@airline-tycoon/simulation';
import { computeWorkerRealtimeStatePatch } from './realtimeStatePatch.js';
import type {
  CommittedWorldProjection,
  ComputedBatchOutcomeDelta,
  ComputedEventDelta,
  ComputedWeeklyReportDelta,
  HostToWorkerMessage,
  PlayerSaveSummary,
  SerializedLedgerEntry,
  WorkerRealtimeAppliedBatchDelta,
  WorkerRealtimeCheckpointPayload,
  WorkerToHostMessage,
} from './protocol.js';
import { SharedMemoryComputePool } from './computePool.js';
import { WorkerStageProfiler, nowMs, roundMs } from '../telemetry/perf.js';

interface RealtimeDirtyBuffer {
  readonly events: (ComputedEventDelta & { readonly version: number })[];
  readonly ledgerEntries: (SerializedLedgerEntry & { readonly version: number })[];
  readonly weeklyReports: Map<string, ComputedWeeklyReportDelta>;
  readonly appliedBatches: WorkerRealtimeAppliedBatchDelta[];
  lastCompletedWeekReplay: CompletedWeekReplaySnapshot | null;
  crossedWeekClose: boolean;
}

interface RealtimeResidentSlot {
  readonly mode: 'realtime_resident';
  state: WorldState;
  liveVersion: number;
  durableVersion: number;
  readonly fencingToken: string;
  readonly catalog: CatalogIndex;
  dirty: RealtimeDirtyBuffer;
  pendingCheckpoint: {
    readonly checkpointId: string;
    readonly expectedDurableVersion: number;
    readonly proposedDurableVersion: number;
  } | null;
}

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
    }
  | RealtimeResidentSlot;

function createEmptyRealtimeDirtyBuffer(): RealtimeDirtyBuffer {
  return {
    events: [],
    ledgerEntries: [],
    weeklyReports: new Map<string, ComputedWeeklyReportDelta>(),
    appliedBatches: [],
    lastCompletedWeekReplay: null,
    crossedWeekClose: false,
  };
}

function serializeWeeklyTrafficCabinBigInts(
  rec: Partial<Readonly<Record<CabinClass4, bigint>>> | undefined,
): Record<string, string> | undefined {
  if (!rec) return undefined;
  const out: Record<string, string> = {};
  let hasAny = false;
  for (const cls of CABIN_CLASS4_ORDER) {
    const val = rec[cls];
    if (val !== undefined) {
      out[cls] = val.toString(10);
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

function serializeWeeklyTrafficItem(
  item: NonNullable<WeekServiceTrafficReport['byAirline'][string]>[number],
): Record<string, unknown> {
  const offeredSeatsByCabin = serializeWeeklyTrafficCabinBigInts(item.offeredSeatsByCabin);
  const boardedPassengersByCabin = serializeWeeklyTrafficCabinBigInts(
    item.boardedPassengersByCabin,
  );
  const legRevenueCentsByCabin = serializeWeeklyTrafficCabinBigInts(item.legRevenueCentsByCabin);
  return {
    serviceId: item.serviceId,
    airlineId: item.airlineId,
    originId: item.originId,
    destinationId: item.destinationId,
    departures: item.departures,
    offeredSeats: item.offeredSeats.toString(10),
    boardedPassengers: item.boardedPassengers.toString(10),
    loadFactorBps: item.loadFactorBps,
    legRevenueCents: item.legRevenueCents.toString(10),
    ...(item.ticketRevenueCents !== undefined
      ? { ticketRevenueCents: item.ticketRevenueCents.toString(10) }
      : {}),
    ...(item.ancillaryRevenueCents !== undefined
      ? { ancillaryRevenueCents: item.ancillaryRevenueCents.toString(10) }
      : {}),
    legOperatingCostCents: item.legOperatingCostCents.toString(10),
    ...(offeredSeatsByCabin !== undefined ? { offeredSeatsByCabin } : {}),
    ...(boardedPassengersByCabin !== undefined ? { boardedPassengersByCabin } : {}),
    ...(item.loadFactorBpsByCabin !== undefined
      ? { loadFactorBpsByCabin: item.loadFactorBpsByCabin }
      : {}),
    ...(legRevenueCentsByCabin !== undefined ? { legRevenueCentsByCabin } : {}),
  };
}

function buildWeeklyReportDeltas(
  weekReports: readonly WeekReport[],
  weeklyServiceTraffic: readonly WeekServiceTrafficReport[] | undefined,
): ComputedWeeklyReportDelta[] {
  if (weekReports.length === 0) {
    return [];
  }
  const trafficByWeek = new Map<number, WeekServiceTrafficReport['byAirline']>();
  for (const wt of weeklyServiceTraffic ?? []) {
    trafficByWeek.set(wt.weekIndex, wt.byAirline);
  }
  const out: ComputedWeeklyReportDelta[] = [];
  for (const wr of weekReports) {
    const weekTrafficByAirline = trafficByWeek.get(wr.weekIndex);
    for (const [airlineId, airlineReport] of Object.entries(wr.airlines)) {
      const metricsJson = JSON.parse(canonicalJsonStringify(airlineReport)) as Record<
        string,
        unknown
      >;
      const serviceTraffic = weekTrafficByAirline?.[airlineId];
      if (serviceTraffic !== undefined) {
        metricsJson.serviceTraffic = serviceTraffic.map(serializeWeeklyTrafficItem);
      }
      out.push({
        week: wr.weekIndex,
        airlineId,
        metricsJson,
      });
    }
  }
  return out;
}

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
  private checkpointSeq = 0;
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

  private resolveRealtimeResidentSlot(params: {
    readonly requestId: string;
    readonly worldId: WorldId;
    readonly fencingToken: string;
    readonly expectedLiveVersion: number;
  }): { readonly ok: true; readonly slot: RealtimeResidentSlot } | { readonly ok: false; readonly err: WorkerToHostMessage } {
    const existing = this.slots.get(params.worldId);
    if (!existing) {
      return {
        ok: false,
        err: {
          kind: 'WorkerError',
          requestId: params.requestId,
          worldId: params.worldId,
          code: 'COLD_WORKER',
          message: `World "${params.worldId}" is cold in worker; hydrate from durable checkpoint first`,
        },
      };
    }
    if (existing.mode === 'unacknowledged_candidate') {
      this.slots.delete(params.worldId);
      return {
        ok: false,
        err: {
          kind: 'WorkerError',
          requestId: params.requestId,
          worldId: params.worldId,
          code: 'UNACKNOWLEDGED_CANDIDATE',
          message: `Cannot run realtime operation on world "${params.worldId}": chunk "${existing.chunkId}" is awaiting CommitAccepted`,
        },
      };
    }
    if (existing.mode === 'realtime_resident') {
      if (existing.pendingCheckpoint !== null) {
        this.slots.delete(params.worldId);
        return {
          ok: false,
          err: {
            kind: 'WorkerError',
            requestId: params.requestId,
            worldId: params.worldId,
            code: 'UNACKNOWLEDGED_CANDIDATE',
            message: `Cannot advance world "${params.worldId}": realtime checkpoint "${existing.pendingCheckpoint.checkpointId}" is awaiting AckRealtimeCheckpoint`,
          },
        };
      }
      if (
        existing.fencingToken !== params.fencingToken ||
        existing.liveVersion !== params.expectedLiveVersion
      ) {
        this.slots.delete(params.worldId);
        return {
          ok: false,
          err: {
            kind: 'WorkerError',
            requestId: params.requestId,
            worldId: params.worldId,
            code: 'STALE_WORKER_FENCE',
            message: `Realtime worker fencing/version mismatch on world "${params.worldId}" (slot liveV=${String(existing.liveVersion)} fence=${existing.fencingToken}, req liveV=${String(params.expectedLiveVersion)} fence=${params.fencingToken})`,
          },
        };
      }
      return { ok: true, slot: existing };
    }

    // Promote `committed` slot to `realtime_resident`.
    if (
      existing.fencingToken !== params.fencingToken ||
      existing.version !== params.expectedLiveVersion
    ) {
      this.slots.delete(params.worldId);
      return {
        ok: false,
        err: {
          kind: 'WorkerError',
          requestId: params.requestId,
          worldId: params.worldId,
          code: 'STALE_WORKER_FENCE',
          message: `Worker fencing/version mismatch on world "${params.worldId}" during realtime promotion`,
        },
      };
    }

    const promoted: RealtimeResidentSlot = {
      mode: 'realtime_resident',
      state: existing.state,
      liveVersion: existing.version,
      durableVersion: existing.version,
      fencingToken: existing.fencingToken,
      catalog: existing.catalog,
      dirty: createEmptyRealtimeDirtyBuffer(),
      pendingCheckpoint: null,
    };
    this.slots.set(params.worldId, promoted);
    return { ok: true, slot: promoted };
  }

  private sealRealtimeCheckpoint(slot: RealtimeResidentSlot): {
    readonly checkpoint: WorkerRealtimeCheckpointPayload;
    readonly serializeMs: number;
    readonly stateHashMs: number;
  } {
    this.checkpointSeq += 1;
    const checkpointId = `rt-ckpt-${slot.state.worldId}-v${String(slot.durableVersion)}-${String(slot.liveVersion)}-${String(this.checkpointSeq)}`;
    const encoded = encodeAndHashCanonicalWorldState(slot.state);
    const tParse = nowMs();
    const stateJson = JSON.parse(encoded.canonicalJson) as Record<string, unknown>;
    const parseMs = nowMs() - tParse;
    const playerSaveSummary = buildPlayerSaveSummary(slot.state);

    slot.pendingCheckpoint = {
      checkpointId,
      expectedDurableVersion: slot.durableVersion,
      proposedDurableVersion: slot.liveVersion,
    };

    const checkpoint: WorkerRealtimeCheckpointPayload = {
      checkpointId,
      expectedDurableVersion: slot.durableVersion,
      newVersion: slot.liveVersion,
      simMinute: slot.state.clock.simMinute,
      eventCursor: formatEventCursor(slot.state.clock),
      schemaVersion: slot.state.schemaVersion,
      stateJson,
      stateHash: encoded.stateHash,
      canonicalStateBytes: encoded.canonicalStateBytes,
      ...(playerSaveSummary ? { playerSaveSummary } : {}),
      crossedWeekClose: slot.dirty.crossedWeekClose,
      events: [...slot.dirty.events],
      ledgerEntries: [...slot.dirty.ledgerEntries],
      weeklyReports: [...slot.dirty.weeklyReports.values()],
      appliedBatches: [...slot.dirty.appliedBatches],
      lastCompletedWeekReplay: slot.dirty.lastCompletedWeekReplay,
    };

    return {
      checkpoint,
      serializeMs: encoded.serializeMs + parseMs,
      stateHashMs: encoded.stateHashMs,
    };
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

        if (slot.mode === 'unacknowledged_candidate' || slot.mode === 'realtime_resident') {
          // Strict invariant: NEVER run legacy weekly ComputeChunk on unacknowledged or realtime resident slots!
          this.slots.delete(msg.worldId);
          return {
            kind: 'WorkerError',
            requestId: msg.requestId,
            worldId: msg.worldId,
            code: 'UNACKNOWLEDGED_CANDIDATE',
            message:
              slot.mode === 'unacknowledged_candidate'
                ? `Cannot advance world "${msg.worldId}": chunk "${slot.chunkId}" is awaiting durable CommitAccepted acknowledgement`
                : `Cannot run weekly ComputeChunk on realtime resident world "${msg.worldId}"`,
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
                metricsJson.serviceTraffic = serviceTraffic.map(serializeWeeklyTrafficItem);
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

      case 'AdvanceRealtimeTicks': {
        const resolved = this.resolveRealtimeResidentSlot({
          requestId: msg.requestId,
          worldId: msg.worldId,
          fencingToken: msg.fencingToken,
          expectedLiveVersion: msg.expectedLiveVersion,
        });
        if (!resolved.ok) {
          return resolved.err;
        }
        const slot = resolved.slot;

        try {
          const preBatchVersion = slot.liveVersion;
          const preBatchState: WorldState = {
            ...slot.state,
            currentVersion: preBatchVersion,
          };
          const stageProfiler = new WorkerStageProfiler();
          this.activeAiProfiler = stageProfiler;
          const tAdvance = nowMs();
          let step;
          try {
            step = advanceRealtimeTicks({
              state: preBatchState,
              catalog: slot.catalog,
              tickCount: msg.tickCount,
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

          const didAdvance = step.ticksAdvanced > 0 || step.executedEvents.length > 0;
          const nextLiveVersion = didAdvance ? slot.liveVersion + 1 : slot.liveVersion;
          const nextState: WorldState = {
            ...step.state,
            currentVersion: nextLiveVersion,
          };

          const batchEvents: ComputedEventDelta[] = step.executedEvents.map((ev) => ({
            sequence: ev.sequence,
            eventId: ev.id,
            simMinute: ev.simMinute,
            type: ev.kind,
            payload: { priority: ev.priority },
          }));
          const batchLedgerEntries: (SerializedLedgerEntry & { readonly version: number })[] =
            step.ledgerEntries.map((entry) => ({
              version: nextLiveVersion,
              entryId: entry.entryId,
              airlineId: entry.airlineId,
              account: entry.account,
              debitCents: entry.debitCents.toString(10),
              creditCents: entry.creditCents.toString(10),
              transactionId: entry.transactionId,
              settlementId: entry.settlementId,
            }));
          const batchWeeklyReports = buildWeeklyReportDeltas(
            step.weekReports,
            step.weeklyServiceTraffic,
          );
          const crossedWeekClose =
            batchWeeklyReports.length > 0 ||
            step.executedEvents.some((ev) => ev.kind === 'accounting_close');

          slot.state = nextState;
          slot.liveVersion = nextLiveVersion;
          for (const ev of batchEvents) {
            slot.dirty.events.push({ ...ev, version: nextLiveVersion });
          }
          slot.dirty.ledgerEntries.push(...batchLedgerEntries);
          for (const wr of batchWeeklyReports) {
            slot.dirty.weeklyReports.set(`${String(wr.week)}:${wr.airlineId}`, wr);
          }
          if (step.lastCompletedWeekReplay !== undefined && step.lastCompletedWeekReplay !== null) {
            slot.dirty.lastCompletedWeekReplay = step.lastCompletedWeekReplay;
          }
          if (crossedWeekClose) {
            slot.dirty.crossedWeekClose = true;
          }

          const ranHeavyWaveOrAi = step.executedEvents.some(
            (ev) => ev.kind === 'demand_refresh' || ev.kind === 'ai_planning',
          );
          const mandatorySafetyCheckpoint = crossedWeekClose || step.stoppedByBankruptcy;
          const checkpointDeferred =
            msg.emitCheckpoint &&
            Boolean(msg.deferCheckpointOnHeavyWave) &&
            ranHeavyWaveOrAi &&
            !mandatorySafetyCheckpoint &&
            slot.liveVersion > slot.durableVersion;

          const shouldEmitCheckpoint =
            (msg.emitCheckpoint || mandatorySafetyCheckpoint) &&
            !checkpointDeferred &&
            slot.liveVersion > slot.durableVersion;

          let checkpoint: WorkerRealtimeCheckpointPayload | undefined;
          let checkpointSerializeMs = 0;
          let stateHashMs = 0;
          let liveStateJson: Record<string, unknown> | undefined;

          const tPatch = nowMs();
          const statePatch = computeWorkerRealtimeStatePatch(
            preBatchState,
            nextState,
            preBatchVersion,
          );
          const patchBuildMs = nowMs() - tPatch;

          if (shouldEmitCheckpoint) {
            const sealed = this.sealRealtimeCheckpoint(slot);
            checkpoint = sealed.checkpoint;
            checkpointSerializeMs = sealed.serializeMs + patchBuildMs;
            stateHashMs = sealed.stateHashMs;
            liveStateJson = sealed.checkpoint.stateJson;
          } else {
            checkpointSerializeMs = patchBuildMs;
          }

          let activeRouteCount = 0;
          for (const svc of Object.values(nextState.services)) {
            if (svc.lifecycle !== 'discontinued') {
              activeRouteCount += 1;
            }
          }
          const activeFlightCount = Object.keys(nextState.occurrences).length;

          return {
            kind: 'RealtimeTicksAdvanced',
            requestId: msg.requestId,
            worldId: msg.worldId,
            liveVersion: slot.liveVersion,
            durableVersion: slot.durableVersion,
            simMinute: nextState.clock.simMinute,
            eventCursor: formatEventCursor(nextState.clock),
            ticksAdvanced: step.ticksAdvanced,
            eventsProcessed: step.eventsProcessed,
            stoppedByBankruptcy: step.stoppedByBankruptcy,
            crossedWeekClose,
            statePatch,
            ...(liveStateJson ? { liveStateJson } : {}),
            ...(checkpointDeferred ? { checkpointDeferred: true } : {}),
            batchEvents,
            batchLedgerEntries,
            batchWeeklyReports,
            ...(step.lastCompletedWeekReplay !== undefined && step.lastCompletedWeekReplay !== null
              ? { lastCompletedWeekReplay: step.lastCompletedWeekReplay }
              : {}),
            ...(checkpoint ? { checkpoint } : {}),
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

      case 'ApplyRealtimeCommands': {
        const resolved = this.resolveRealtimeResidentSlot({
          requestId: msg.requestId,
          worldId: msg.worldId,
          fencingToken: msg.fencingToken,
          expectedLiveVersion: msg.expectedLiveVersion,
        });
        if (!resolved.ok) {
          return resolved.err;
        }
        const slot = resolved.slot;

        try {
          const preState: WorldState = {
            ...slot.state,
            currentVersion: slot.liveVersion,
          };

          // Reject fabricated future expectedVersions; rebase valid <= liveVersion envelopes so
          // non-blocking player edits submitted while the 1×..32× clock is ticking serialize cleanly.
          for (const env of msg.batch.commands) {
            if (env.expectedVersion < 0 || env.expectedVersion > preState.currentVersion) {
              return {
                kind: 'RealtimeCommandsRejected',
                requestId: msg.requestId,
                worldId: msg.worldId,
                ok: false,
                liveVersion: slot.liveVersion,
                failedCommandId: env.id,
                error: {
                  code: 'STALE_VERSION',
                  message: `Command "${env.id}" expected version ${String(env.expectedVersion)}, current live version is ${String(preState.currentVersion)}`,
                  params: {
                    expectedVersion: env.expectedVersion,
                    currentVersion: preState.currentVersion,
                  },
                },
              };
            }
          }

          const clientExpectedVersion = msg.batch.commands[0]?.expectedVersion ?? slot.liveVersion;
          const normalizedBatch: CommandBatch = {
            ...msg.batch,
            commands: msg.batch.commands.map((env) =>
              env.expectedVersion === preState.currentVersion
                ? env
                : { ...env, expectedVersion: preState.currentVersion },
            ),
          };

          const execRes = applyRealtimeCommandBatch({
            state: preState,
            batch: normalizedBatch,
            catalog: slot.catalog,
          });
          if (!execRes.ok) {
            return {
              kind: 'RealtimeCommandsRejected',
              requestId: msg.requestId,
              worldId: msg.worldId,
              ok: false,
              liveVersion: slot.liveVersion,
              ...(execRes.failedCommandId !== undefined
                ? { failedCommandId: execRes.failedCommandId }
                : {}),
              error: {
                code: execRes.error.code,
                message: execRes.error.message,
                ...(execRes.error.details !== undefined ? { details: execRes.error.details } : {}),
                ...(execRes.error.params !== undefined ? { params: execRes.error.params } : {}),
              },
            };
          }

          const postState = execRes.state;
          const nextLiveVersion = postState.currentVersion;
          const immediatelyAppliedCommandIds: CommandId[] = [];
          const stagedTransitionCommandIds: CommandId[] = [];

          const resolveTargetTailId = (
            cmd: CommandBatch['commands'][number]['command'],
          ): AircraftId | undefined => {
            if (cmd.kind === 'SetAircraftSchedule' || cmd.kind === 'ReconfigureAircraftCabin') {
              return 'aircraftId' in cmd.aircraft
                ? cmd.aircraft.aircraftId
                : execRes.resolvedAircraftRefs[cmd.aircraft.batchRef];
            }
            if (
              cmd.kind === 'RebaseAircraft' ||
              cmd.kind === 'SellAircraft' ||
              cmd.kind === 'RecallAircraftToBase'
            ) {
              return cmd.aircraftId;
            }
            return undefined;
          };

          for (const env of msg.batch.commands) {
            const targetAcId = resolveTargetTailId(env.command);
            if (targetAcId !== undefined) {
              const preAc = preState.fleet[targetAcId];
              const postAc = postState.fleet[targetAcId];
              const wasNonIdleExisting =
                preAc !== undefined &&
                resolveTailOperationalState(preAc, preState.clock.simMinute) !== 'idle_at_base';
              if (
                postAc?.pendingTransition !== undefined &&
                (wasNonIdleExisting || env.command.kind === 'RecallAircraftToBase') &&
                preAc?.pendingTransition !== postAc.pendingTransition
              ) {
                stagedTransitionCommandIds.push(env.id);
                continue;
              }
            }
            immediatelyAppliedCommandIds.push(env.id);
          }

          const actingAirlineId = msg.batch.commands[0]?.airlineId;
          const stagedTransitions: StagedTailTransitionReceipt[] = [];
          for (const acId of Object.keys(postState.fleet).sort(compareCodepoint)) {
            const postAc = postState.fleet[acId];
            if (
              !postAc ||
              postAc.lifecycle === 'sold' ||
              (actingAirlineId !== undefined && postAc.ownerAirlineId !== actingAirlineId) ||
              postAc.pendingTransition === undefined
            ) {
              continue;
            }
            const preAc = preState.fleet[acId];
            if (preAc?.pendingTransition !== postAc.pendingTransition) {
              stagedTransitions.push({
                aircraftId: postAc.id,
                operationalState: resolveTailOperationalState(postAc, postState.clock.simMinute),
                transition: postAc.pendingTransition,
              });
            }
          }

          const batchLedgerEntries: (SerializedLedgerEntry & { readonly version: number })[] =
            execRes.ledgerEntries.map((entry) => ({
              version: nextLiveVersion,
              entryId: entry.entryId,
              airlineId: entry.airlineId,
              account: entry.account,
              debitCents: entry.debitCents.toString(10),
              creditCents: entry.creditCents.toString(10),
              transactionId: entry.transactionId,
              settlementId: entry.settlementId,
            }));

          const outcomeJson: Record<string, unknown> = {
            ok: true,
            simMinute: Number(postState.clock.simMinute),
            immediatelyAppliedCommandIds,
            stagedTransitionCommandIds,
            ...(Object.keys(execRes.resolvedAircraftRefs).length > 0
              ? { resolvedAircraftRefs: execRes.resolvedAircraftRefs }
              : {}),
            ...(stagedTransitions.length > 0 ? { stagedTransitions } : {}),
          };

          slot.state = postState;
          slot.liveVersion = nextLiveVersion;
          slot.dirty.ledgerEntries.push(...batchLedgerEntries);
          slot.dirty.appliedBatches.push({
            batch: msg.batch,
            expectedVersion: clientExpectedVersion,
            appliedVersion: nextLiveVersion,
            idempotencyKey: msg.idempotencyKey ?? null,
            label: msg.label ?? null,
            outcomeJson,
          });

          const sealed = this.sealRealtimeCheckpoint(slot);

          return {
            kind: 'RealtimeCommandsApplied',
            requestId: msg.requestId,
            worldId: msg.worldId,
            ok: true,
            liveVersion: slot.liveVersion,
            simMinute: postState.clock.simMinute,
            eventCursor: formatEventCursor(postState.clock),
            liveStateJson: sealed.checkpoint.stateJson,
            resolvedAircraftRefs: execRes.resolvedAircraftRefs,
            immediatelyAppliedCommandIds,
            stagedTransitionCommandIds,
            stagedTransitions,
            batchLedgerEntries,
            checkpoint: sealed.checkpoint,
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

      case 'FlushRealtimeCheckpoint': {
        const resolved = this.resolveRealtimeResidentSlot({
          requestId: msg.requestId,
          worldId: msg.worldId,
          fencingToken: msg.fencingToken,
          expectedLiveVersion: msg.expectedLiveVersion,
        });
        if (!resolved.ok) {
          return resolved.err;
        }
        const slot = resolved.slot;
        if (slot.liveVersion <= slot.durableVersion) {
          return {
            kind: 'RealtimeCheckpointFlushed',
            requestId: msg.requestId,
            worldId: msg.worldId,
            liveVersion: slot.liveVersion,
            durableVersion: slot.durableVersion,
            checkpoint: null,
          };
        }
        try {
          const sealed = this.sealRealtimeCheckpoint(slot);
          return {
            kind: 'RealtimeCheckpointFlushed',
            requestId: msg.requestId,
            worldId: msg.worldId,
            liveVersion: slot.liveVersion,
            durableVersion: slot.durableVersion,
            checkpoint: sealed.checkpoint,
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

      case 'AckRealtimeCheckpoint': {
        const slot = this.slots.get(msg.worldId);
        if (
          !slot ||
          slot.mode !== 'realtime_resident' ||
          slot.pendingCheckpoint === null ||
          slot.pendingCheckpoint.checkpointId !== msg.checkpointId ||
          slot.pendingCheckpoint.proposedDurableVersion !== msg.committedVersion ||
          slot.fencingToken !== msg.fencingToken
        ) {
          this.slots.delete(msg.worldId);
          return {
            kind: 'WorkerError',
            requestId: msg.requestId,
            worldId: msg.worldId,
            code: 'ACK_MISMATCH',
            message: `AckRealtimeCheckpoint mismatch on world "${msg.worldId}" for checkpoint "${msg.checkpointId}"`,
          };
        }
        slot.durableVersion = msg.committedVersion;
        slot.dirty = createEmptyRealtimeDirtyBuffer();
        slot.pendingCheckpoint = null;
        return {
          kind: 'RealtimeCheckpointAcked',
          requestId: msg.requestId,
          worldId: msg.worldId,
          checkpointId: msg.checkpointId,
          durableVersion: slot.durableVersion,
          projection: buildProjection(slot.state, slot.durableVersion),
        };
      }

      case 'RejectRealtimeCheckpoint': {
        this.slots.delete(msg.worldId);
        return {
          kind: 'CandidateDiscarded',
          requestId: msg.requestId,
          worldId: msg.worldId,
          chunkId: msg.checkpointId,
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
          version:
            slot.mode === 'committed'
              ? slot.version
              : slot.mode === 'realtime_resident'
                ? slot.liveVersion
                : slot.proposedVersion,
          ...(slot.mode === 'realtime_resident' ? { durableVersion: slot.durableVersion } : {}),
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
