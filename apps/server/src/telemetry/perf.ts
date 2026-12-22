import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import type { FastifyBaseLogger } from 'fastify';
import type { AirlineId } from '@airline-tycoon/shared';
import type { AiPlanningProfiler, AiRivalPlanSummary } from '@airline-tycoon/ai';
import type { SimulationProfileStage, SimulationProfiler } from '@airline-tycoon/simulation';

export type PerfOp =
  | 'boot.recovery'
  | 'world.create'
  | 'world.load'
  | 'world.advance'
  | 'world.realtimeTickBatch'
  | 'world.realtimeCheckpoint'
  | 'http.slow';

export interface MemorySnapshotMb {
  readonly rssMb: number;
  readonly heapUsedMb: number;
}

export interface PerfLogRecord {
  readonly perfOp: PerfOp;
  readonly totalMs: number;
  readonly stagesMs: Readonly<Record<string, number>>;
  readonly pctOfTotal: Readonly<Record<string, number>>;
  readonly rssMb: number;
  readonly heapUsedMb: number;
  readonly meta?: Readonly<Record<string, unknown>>;
}

export interface PerfLoggerLike {
  readonly level?: string;
  info(obj: Record<string, unknown>, msg?: string): void;
}

export type PerfLogObserver = (record: PerfLogRecord, formattedSummary: string) => void;

const perfObservers = new Set<PerfLogObserver>();

export function addPerfLogObserver(observer: PerfLogObserver): () => void {
  perfObservers.add(observer);
  return () => {
    perfObservers.delete(observer);
  };
}

export function nowMs(): number {
  return performance.now();
}

/**
 * Monotonic cross-thread epoch timestamp (`performance.timeOrigin + performance.now()`)
 * suitable for measuring structured-clone IPC transit across `worker_threads.postMessage`.
 */
export function absoluteTimeMs(): number {
  return performance.timeOrigin + performance.now();
}

export function roundMs(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) {
    return 0;
  }
  return Math.round(ms * 100) / 100;
}

export function captureMemorySnapshot(): MemorySnapshotMb {
  const mem = process.memoryUsage();
  return {
    rssMb: roundMs(mem.rss / (1024 * 1024)),
    heapUsedMb: roundMs(mem.heapUsed / (1024 * 1024)),
  };
}

/**
 * Perf logging is enabled when `AIRLINE_TYCOON_PERF_LOG !== '0'`, except inside unit test runs
 * (`VITEST` / `NODE_ENV=test`) where it stays quiet by default unless `AIRLINE_TYCOON_PERF_LOG === '1'`.
 */
export function isPerfLoggingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env.AIRLINE_TYCOON_PERF_LOG;
  if (flag === '0') {
    return false;
  }
  if (flag === '1') {
    return true;
  }
  if (env.VITEST === 'true' || env.VITEST === '1' || env.NODE_ENV === 'test') {
    return false;
  }
  return true;
}

export interface EventLoopLagMonitor {
  stopAndGetMaxMs(): number;
}

export function startEventLoopLagMonitor(resolutionMs = 10): EventLoopLagMonitor {
  const histogram = monitorEventLoopDelay({ resolution: resolutionMs });
  histogram.enable();
  let stopped = false;
  return {
    stopAndGetMaxMs(): number {
      if (!stopped) {
        stopped = true;
        histogram.disable();
      }
      const maxNs = histogram.max;
      if (!Number.isFinite(maxNs) || maxNs <= 0) {
        return 0;
      }
      return roundMs(maxNs / 1_000_000);
    },
  };
}

export function computePctOfTotal(
  stagesMs: Readonly<Record<string, number>>,
  totalMs: number,
): Readonly<Record<string, number>> {
  const pct: Record<string, number> = {};
  for (const [stage, ms] of Object.entries(stagesMs)) {
    pct[stage] = totalMs > 0 ? roundMs((ms / totalMs) * 100) : 0;
  }
  return pct;
}

export function formatPerfSummary(record: PerfLogRecord): string {
  const metaParts: string[] = [];
  if (record.meta) {
    for (const [key, value] of Object.entries(record.meta)) {
      if (
        typeof value === 'string' ||
        typeof value === 'number' ||
        typeof value === 'boolean' ||
        typeof value === 'bigint'
      ) {
        metaParts.push(`${key}=${String(value)}`);
      }
    }
  }
  const stageParts = Object.entries(record.stagesMs).map(([name, ms]) => {
    const pct = record.pctOfTotal[name] ?? 0;
    return `${name}=${ms.toFixed(2)}ms (${pct.toFixed(1)}%)`;
  });
  const header = `[PERF] ${record.perfOp} total=${record.totalMs.toFixed(2)}ms rss=${record.rssMb.toFixed(2)}MB heap=${record.heapUsedMb.toFixed(2)}MB${
    metaParts.length > 0 ? ` | ${metaParts.join(' ')}` : ''
  }`;
  if (stageParts.length === 0) {
    return header;
  }
  return `${header}\n  stages: ${stageParts.join(' | ')}`;
}

export function emitPerfLog(params: {
  readonly logger?: FastifyBaseLogger | PerfLoggerLike | null | undefined;
  readonly perfOp: PerfOp;
  readonly totalMs: number;
  readonly stagesMs: Readonly<Record<string, number>>;
  readonly meta?: Readonly<Record<string, unknown>> | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}): PerfLogRecord {
  const roundedTotalMs = roundMs(params.totalMs);
  const roundedStagesMs: Record<string, number> = {};
  for (const [stage, ms] of Object.entries(params.stagesMs)) {
    roundedStagesMs[stage] = roundMs(ms);
  }
  const pctOfTotal = computePctOfTotal(roundedStagesMs, roundedTotalMs);
  const mem = captureMemorySnapshot();

  const record: PerfLogRecord = {
    perfOp: params.perfOp,
    totalMs: roundedTotalMs,
    stagesMs: roundedStagesMs,
    pctOfTotal,
    rssMb: mem.rssMb,
    heapUsedMb: mem.heapUsedMb,
    ...(params.meta !== undefined ? { meta: params.meta } : {}),
  };

  const summary = formatPerfSummary(record);
  for (const observer of perfObservers) {
    observer(record, summary);
  }

  if (!isPerfLoggingEnabled(params.env)) {
    return record;
  }

  const structuredPayload: Record<string, unknown> = {
    perfOp: record.perfOp,
    totalMs: record.totalMs,
    stagesMs: record.stagesMs,
    pctOfTotal: record.pctOfTotal,
    rssMb: record.rssMb,
    heapUsedMb: record.heapUsedMb,
    ...(record.meta ?? {}),
  };

  if (params.logger && params.logger.level !== 'silent') {
    params.logger.info(structuredPayload, `[perf] ${record.perfOp}`);
  } else {
    console.info(JSON.stringify({ level: 30, time: Date.now(), ...structuredPayload, msg: `[perf] ${record.perfOp}` }));
  }
  console.info(summary);

  return record;
}

export interface RivalAiPerfEntry {
  readonly airlineId: string;
  readonly durationMs: number;
  readonly candidateCount: number;
  readonly acceptedBatchCount: number;
}

export interface CollectedWorkerSimulationProfile {
  readonly simulationStagesMs: Readonly<Record<SimulationProfileStage, number>>;
  readonly simulationCounters: Readonly<Record<string, number>>;
  readonly aiPlanningTotalMs: number;
  readonly aiRivals: readonly RivalAiPerfEntry[];
}

const ALL_SIM_STAGES: readonly SimulationProfileStage[] = [
  'occurrenceMaterialization',
  'itineraryPoolBuild',
  'cohortGeneration',
  'recaptureAllocation',
  'manifestCreation',
  'flightDeparturesAndArrivals',
  'lifecycleAndCommands',
  'accountingClose',
  'bookingPruning',
  'aiPlanning',
];

/**
 * Concrete wall-clock `SimulationProfiler` + `AiPlanningProfiler` used inside `WorldWorker`.
 * Lives strictly in `apps/server`, keeping `packages/simulation` and `packages/ai` 100% pure.
 */
export class WorkerStageProfiler implements SimulationProfiler, AiPlanningProfiler {
  private readonly stageTotals = new Map<SimulationProfileStage, number>();
  private readonly counters = new Map<string, number>();
  private readonly rivalEntries: RivalAiPerfEntry[] = [];
  private aiTotalMs = 0;

  public startStage(stage: SimulationProfileStage): () => void {
    const start = performance.now();
    let stopped = false;
    return () => {
      if (stopped) return;
      stopped = true;
      const elapsed = performance.now() - start;
      this.stageTotals.set(stage, (this.stageTotals.get(stage) ?? 0) + elapsed);
    };
  }

  public recordCounter(name: string, delta: number): void {
    this.counters.set(name, (this.counters.get(name) ?? 0) + delta);
  }

  public startRival(airlineId: AirlineId): (summary: AiRivalPlanSummary) => void {
    const start = performance.now();
    let stopped = false;
    return (summary: AiRivalPlanSummary) => {
      if (stopped) return;
      stopped = true;
      const elapsed = performance.now() - start;
      this.aiTotalMs += elapsed;
      this.rivalEntries.push({
        airlineId: summary.airlineId || airlineId,
        durationMs: roundMs(elapsed),
        candidateCount: summary.candidateCount,
        acceptedBatchCount: summary.acceptedBatchCount,
      });
    };
  }

  public snapshot(): CollectedWorkerSimulationProfile {
    const simulationStagesMs = {} as Record<SimulationProfileStage, number>;
    for (const stage of ALL_SIM_STAGES) {
      simulationStagesMs[stage] = roundMs(this.stageTotals.get(stage) ?? 0);
    }
    const simulationCounters: Record<string, number> = {};
    for (const [k, v] of this.counters.entries()) {
      simulationCounters[k] = v;
    }
    const aiStageMs = simulationStagesMs.aiPlanning;
    const aiPlanningTotalMs = roundMs(Math.max(aiStageMs, this.aiTotalMs));
    return {
      simulationStagesMs,
      simulationCounters,
      aiPlanningTotalMs,
      aiRivals: [...this.rivalEntries],
    };
  }
}
