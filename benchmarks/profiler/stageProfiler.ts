import { performance } from 'node:perf_hooks';
import process from 'node:process';
import type { SimulationProfileStage, SimulationProfiler } from '@airline-tycoon/simulation';

export const ORDERED_SIMULATION_STAGES: readonly SimulationProfileStage[] = [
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
] as const;

export interface MemorySnapshotMb {
  readonly rssMb: number;
  readonly heapUsedMb: number;
  readonly heapTotalMb: number;
  readonly externalMb: number;
  readonly arrayBuffersMb: number;
}

export interface StageProfilerSnapshot {
  readonly stageMs: Readonly<Record<SimulationProfileStage, number>>;
  readonly stageCalls: Readonly<Record<SimulationProfileStage, number>>;
  readonly counters: Readonly<Record<string, number>>;
  readonly peakRssMb: number;
  readonly peakHeapUsedMb: number;
  readonly latestMemory: MemorySnapshotMb;
}

function bytesToMb(bytes: number): number {
  return Math.round((bytes / (1024 * 1024)) * 100) / 100;
}

export function sampleProcessMemoryMb(): MemorySnapshotMb {
  const mem = process.memoryUsage();
  return {
    rssMb: bytesToMb(mem.rss),
    heapUsedMb: bytesToMb(mem.heapUsed),
    heapTotalMb: bytesToMb(mem.heapTotal),
    externalMb: bytesToMb(mem.external),
    arrayBuffersMb: bytesToMb(mem.arrayBuffers),
  };
}

export interface WallClockStageProfiler extends SimulationProfiler {
  sampleMemory(): MemorySnapshotMb;
  reset(): void;
  snapshot(): StageProfilerSnapshot;
}

/**
 * Host-side wall-clock implementation of `SimulationProfiler` (`ARCHITECTURE.md` §7).
 * Lives strictly in `benchmarks/` so `packages/simulation` remains 100% free of wall-clock or `process` imports.
 */
export function createWallClockStageProfiler(): WallClockStageProfiler {
  const createZeroStageRecord = (): Record<SimulationProfileStage, number> => ({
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
  });

  let stageMs = createZeroStageRecord();
  let stageCalls = createZeroStageRecord();
  let counters: Record<string, number> = {};
  let latestMemory = sampleProcessMemoryMb();
  let peakRssMb = latestMemory.rssMb;
  let peakHeapUsedMb = latestMemory.heapUsedMb;

  const updatePeaks = (mem: MemorySnapshotMb): void => {
    latestMemory = mem;
    if (mem.rssMb > peakRssMb) {
      peakRssMb = mem.rssMb;
    }
    if (mem.heapUsedMb > peakHeapUsedMb) {
      peakHeapUsedMb = mem.heapUsedMb;
    }
  };

  return {
    startStage(stage: SimulationProfileStage): () => void {
      const start = performance.now();
      let stopped = false;
      return (): void => {
        if (stopped) {
          return;
        }
        stopped = true;
        const elapsed = performance.now() - start;
        stageMs[stage] += elapsed;
        stageCalls[stage] += 1;
        // Sample memory after macro booking/close stages without sampling per individual flight event.
        if (stage !== 'flightDeparturesAndArrivals') {
          updatePeaks(sampleProcessMemoryMb());
        }
      };
    },

    recordCounter(name: string, delta: number): void {
      counters[name] = (counters[name] ?? 0) + delta;
    },

    sampleMemory(): MemorySnapshotMb {
      const mem = sampleProcessMemoryMb();
      updatePeaks(mem);
      return mem;
    },

    reset(): void {
      stageMs = createZeroStageRecord();
      stageCalls = createZeroStageRecord();
      counters = {};
      latestMemory = sampleProcessMemoryMb();
      peakRssMb = latestMemory.rssMb;
      peakHeapUsedMb = latestMemory.heapUsedMb;
    },

    snapshot(): StageProfilerSnapshot {
      const mem = sampleProcessMemoryMb();
      updatePeaks(mem);
      const roundedMs = createZeroStageRecord();
      for (const stage of ORDERED_SIMULATION_STAGES) {
        roundedMs[stage] = Math.round(stageMs[stage] * 100) / 100;
      }
      return {
        stageMs: roundedMs,
        stageCalls: { ...stageCalls },
        counters: { ...counters },
        peakRssMb,
        peakHeapUsedMb,
        latestMemory: mem,
      };
    },
  };
}
