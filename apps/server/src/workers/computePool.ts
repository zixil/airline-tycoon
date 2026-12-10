import { Worker } from 'node:worker_threads';
import type { CatalogBundle } from '@airline-tycoon/shared';
import {
  RULES_VERSION,
  RecaptureSliceScratchWorkspace,
  computeStaticOdDemandRowRange,
  createCatalogIndex,
  evaluateRecaptureRoundSlice,
  getStaticCatalogOdDemandTable,
  partitionUpperTriangleRowRanges,
  peekStaticCatalogOdDemandTable,
  registerPrebuiltStaticCatalogOdDemandTable,
  type CatalogIndex,
  type OverflowDemandCell,
  type ParallelEpochExecutor,
  type RoundSliceEvaluationResult,
  type StaticCatalogOdDemandTable,
} from '@airline-tycoon/simulation';
import type { ComputePoolWorkerTaskMessage } from './computePoolWorkerEntry.js';
import { nowMs, roundMs } from '../telemetry/perf.js';

export interface PrepareCatalogStaticDemandPerf {
  readonly catalogIndexBuildMs: number;
  readonly odPoolSpawnMs: number;
  readonly odMatrixComputeMs: number;
  readonly cacheHit: boolean;
}

export interface SharedMemoryComputePoolOptions {
  /** Total parallel slices (`1` = inline single-thread, `N >= 2` = coordinator + `N - 1` persistent OS workers). */
  readonly workerCount: number;
  readonly sliceTimeoutMs?: number;
  readonly initialVarSlabInts?: number;
}

const DEFAULT_SLICE_TIMEOUT_MS = 120_000;
const DEFAULT_INITIAL_VAR_SLAB_INTS = 262_144; // 1 MB per worker slice

/**
 * Persistent `SharedArrayBuffer` + `worker_threads` pure-compute pool (`ARCHITECTURE.md` §3 & §7):
 * - Zero database handles inside workers (`computePoolWorkerEntry` excludes `@airline-tycoon/database`).
 * - Accelerates both cold `O(A^2)` Haversine + Gravity OD matrix construction and priority-60
 *   Nested Logit + 5-round conditional recapture evaluation.
 * - Coordinator thread evaluates Slice `0` concurrently while `workerCount - 1` OS worker threads
 *   evaluate Slices `1..workerCount-1`, synchronizing via `Atomics.wait`/`Atomics.notify` and
 *   applying sequential seat decrements in exact seeded cohort order (`0`-bit drift across `1..8` workers).
 */
export class SharedMemoryComputePool implements ParallelEpochExecutor {
  public readonly workerCount: number;
  public readonly useSharedMemory: boolean;
  private readonly sliceTimeoutMs: number;
  private readonly bgWorkerCount: number;
  private readonly bgWorkers: Worker[] = [];
  private readonly bgVarSlabs: Int32Array[] = [];
  private readonly metaI32: Int32Array;
  private readonly partialTotalsBig64: BigInt64Array;
  private readonly coordinatorScratch = new RecaptureSliceScratchWorkspace();
  private closed = false;

  public constructor(options: SharedMemoryComputePoolOptions) {
    const requested = Math.max(1, Math.min(32, Math.trunc(options.workerCount)));
    this.workerCount = requested;
    this.bgWorkerCount = requested - 1;
    this.useSharedMemory = requested > 1 && typeof SharedArrayBuffer !== 'undefined';
    this.sliceTimeoutMs = options.sliceTimeoutMs ?? DEFAULT_SLICE_TIMEOUT_MS;

    const metaInts = 4 + requested * 4;
    this.metaI32 = new Int32Array(
      this.useSharedMemory
        ? new SharedArrayBuffer(metaInts * Int32Array.BYTES_PER_ELEMENT)
        : new ArrayBuffer(metaInts * Int32Array.BYTES_PER_ELEMENT),
    );
    this.partialTotalsBig64 = new BigInt64Array(
      this.useSharedMemory
        ? new SharedArrayBuffer(requested * BigInt64Array.BYTES_PER_ELEMENT)
        : new ArrayBuffer(requested * BigInt64Array.BYTES_PER_ELEMENT),
    );

    const varSlabLen = Math.max(16_384, options.initialVarSlabInts ?? DEFAULT_INITIAL_VAR_SLAB_INTS);
    for (let i = 0; i < this.bgWorkerCount; i += 1) {
      this.bgVarSlabs.push(
        new Int32Array(
          this.useSharedMemory
            ? new SharedArrayBuffer(varSlabLen * Int32Array.BYTES_PER_ELEMENT)
            : new ArrayBuffer(varSlabLen * Int32Array.BYTES_PER_ELEMENT),
        ),
      );
    }
  }

  private ensureBgWorkers(): readonly Worker[] {
    if (this.closed) {
      throw new Error('SharedMemoryComputePool is closed');
    }
    if (this.bgWorkers.length === this.bgWorkerCount) {
      return this.bgWorkers;
    }

    const entryExt = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
    const entryUrl = new URL(`./computePoolWorkerEntry${entryExt}`, import.meta.url);

    while (this.bgWorkers.length < this.bgWorkerCount) {
      const w = new Worker(entryUrl);
      w.unref();
      this.bgWorkers.push(w);
    }
    return this.bgWorkers;
  }

  private waitForBgWorkers(expectedBg: number): void {
    if (expectedBg <= 0) {
      return;
    }
    let done = Atomics.load(this.metaI32, 0);
    while (done < expectedBg) {
      const status = Atomics.wait(this.metaI32, 0, done, this.sliceTimeoutMs);
      if (status === 'timed-out') {
        throw new Error(
          `SharedMemoryComputePool timed out waiting for worker slices (${String(done)}/${String(expectedBg)})`,
        );
      }
      done = Atomics.load(this.metaI32, 0);
    }
    const errCount = Atomics.load(this.metaI32, 1);
    if (errCount > 0) {
      throw new Error(`SharedMemoryComputePool worker slice failed (${String(errCount)} worker errors)`);
    }
  }

  /**
   * Builds `CatalogIndex` (with `SharedArrayBuffer` distance matrix) and `StaticCatalogOdDemandTable`
   * (with `SharedArrayBuffer` weekly/segment demand matrices) in parallel across `workerCount` threads.
   */
  public prepareCatalogAndStaticDemand(
    bundle: CatalogBundle,
    rulesVersion: string = RULES_VERSION,
  ): {
    readonly catalog: CatalogIndex;
    readonly demandTable: StaticCatalogOdDemandTable;
    readonly perf: PrepareCatalogStaticDemandPerf;
  } {
    const A = bundle.airports.length;
    if (!this.useSharedMemory || this.workerCount <= 1 || A < 120) {
      const tIdx = nowMs();
      const catalog = createCatalogIndex(bundle);
      const catalogIndexBuildMs = roundMs(nowMs() - tIdx);
      const cacheHit = Boolean(peekStaticCatalogOdDemandTable(catalog, rulesVersion));
      const tOd = nowMs();
      const demandTable = getStaticCatalogOdDemandTable(catalog, rulesVersion);
      const odMatrixComputeMs = roundMs(nowMs() - tOd);
      return {
        catalog,
        demandTable,
        perf: {
          catalogIndexBuildMs,
          odPoolSpawnMs: 0,
          odMatrixComputeMs,
          cacheHit,
        },
      };
    }

    const tIdx = nowMs();
    const totalCells = A * A;
    const sharedDistanceMatrix = new Int32Array(
      new SharedArrayBuffer(totalCells * Int32Array.BYTES_PER_ELEMENT),
    );
    const catalog = createCatalogIndex(bundle, undefined, {
      prebuiltDistanceMatrix: sharedDistanceMatrix,
    });
    const catalogIndexBuildMs = roundMs(nowMs() - tIdx);

    const cached = peekStaticCatalogOdDemandTable(catalog, rulesVersion);
    if (cached) {
      return {
        catalog,
        demandTable: cached,
        perf: {
          catalogIndexBuildMs,
          odPoolSpawnMs: 0,
          odMatrixComputeMs: 0,
          cacheHit: true,
        },
      };
    }

    const ranges = partitionUpperTriangleRowRanges(A, this.workerCount);
    if (ranges.length <= 1) {
      const tOd = nowMs();
      const demandTable = getStaticCatalogOdDemandTable(catalog, rulesVersion);
      const odMatrixComputeMs = roundMs(nowMs() - tOd);
      return {
        catalog,
        demandTable,
        perf: {
          catalogIndexBuildMs,
          odPoolSpawnMs: 0,
          odMatrixComputeMs,
          cacheHit: false,
        },
      };
    }

    const tSpawn = nowMs();
    const workers = this.ensureBgWorkers();
    const odPoolSpawnMs = roundMs(nowMs() - tSpawn);

    const tOd = nowMs();
    const weeklyDemandMatrix = new Int32Array(
      new SharedArrayBuffer(totalCells * Int32Array.BYTES_PER_ELEMENT),
    );
    const leisureDemandMatrix = new Int32Array(
      new SharedArrayBuffer(totalCells * Int32Array.BYTES_PER_ELEMENT),
    );
    const businessDemandMatrix = new Int32Array(
      new SharedArrayBuffer(totalCells * Int32Array.BYTES_PER_ELEMENT),
    );
    const premiumDemandMatrix = new Int32Array(
      new SharedArrayBuffer(totalCells * Int32Array.BYTES_PER_ELEMENT),
    );

    const bgSlices = ranges.length - 1;
    Atomics.store(this.metaI32, 0, 0);
    Atomics.store(this.metaI32, 1, 0);

    for (let s = 1; s < ranges.length; s += 1) {
      const range = ranges[s];
      const w = workers[s - 1];
      if (!range || !w) continue;
      const msg: ComputePoolWorkerTaskMessage = {
        kind: 'ComputeStaticOdRows',
        expectedBgWorkers: bgSlices,
        metaI32: this.metaI32,
        metaSlotOffset: 4 + s * 4,
        partialTotalsBig64: this.partialTotalsBig64,
        sliceIndex: s,
        bundle,
        rowStart: range.rowStart,
        rowEnd: range.rowEnd,
        sharedDistanceMatrix,
        weeklyDemandMatrix,
        leisureDemandMatrix,
        businessDemandMatrix,
        premiumDemandMatrix,
      };
      w.postMessage(msg);
    }

    // Coordinator computes Slice 0 concurrently while background OS workers compute Slices 1..W-1!
    const slice0Range = ranges[0] ?? { rowStart: 0, rowEnd: 0 };
    const slice0Out = computeStaticOdDemandRowRange({
      catalog,
      rowStart: slice0Range.rowStart,
      rowEnd: slice0Range.rowEnd,
      weeklyDemandMatrix,
      leisureDemandMatrix,
      businessDemandMatrix,
      premiumDemandMatrix,
    });
    this.partialTotalsBig64[0] = slice0Out.partialTotalWeeklyDemand;

    this.waitForBgWorkers(bgSlices);

    const allOverflows: OverflowDemandCell[] = [...slice0Out.overflowCells];
    let totalWeekly = slice0Out.partialTotalWeeklyDemand;
    for (let s = 1; s < ranges.length; s += 1) {
      totalWeekly += this.partialTotalsBig64[s] ?? 0n;
      const ovCount = this.metaI32[4 + s * 4] ?? 0;
      if (ovCount > 0) {
        // Recompute overflow metadata inline for any rare >2.14B weekly pair slice.
        const r = ranges[s];
        if (r) {
          const rerun = computeStaticOdDemandRowRange({
            catalog,
            rowStart: r.rowStart,
            rowEnd: r.rowEnd,
            weeklyDemandMatrix,
            leisureDemandMatrix,
            businessDemandMatrix,
            premiumDemandMatrix,
          });
          allOverflows.push(...rerun.overflowCells);
        }
      }
    }

    const demandTable = registerPrebuiltStaticCatalogOdDemandTable(
      catalog,
      {
        weeklyDemandMatrix,
        leisureDemandMatrix,
        businessDemandMatrix,
        premiumDemandMatrix,
        totalCatalogWeeklyPotentialDemand: totalWeekly,
        overflowCells: allOverflows,
      },
      rulesVersion,
    );
    const odMatrixComputeMs = roundMs(nowMs() - tOd);

    return {
      catalog,
      demandTable,
      perf: {
        catalogIndexBuildMs,
        odPoolSpawnMs,
        odMatrixComputeMs,
        cacheHit: false,
      },
    };
  }

  public evaluateRecaptureRound(
    params: Parameters<ParallelEpochExecutor['evaluateRecaptureRound']>[0],
  ): readonly RoundSliceEvaluationResult[] {
    const { activeCount } = params;
    const overflowMap = new Map<number, bigint>();
    for (const [cIdx, dec] of params.spilledOverflowEntries) {
      overflowMap.set(cIdx, BigInt(dec));
    }

    if (!this.useSharedMemory || this.workerCount <= 1 || activeCount < 512) {
      return [
        evaluateRecaptureRoundSlice({
          sliceIndex: 0,
          pStart: 0,
          pEnd: activeCount,
          poolShared: params.poolShared,
          cohortsShared: params.cohortsShared,
          round: params.round,
          activePerm: params.activePerm,
          spilled: params.spilled,
          spilledOverflowMap: overflowMap,
          fPrevArr: params.fPrevArr,
          roundStartSeats: params.roundStartSeats,
          logitParams: params.logitParams,
          maxCandidates: params.maxCandidates,
          outputs: params.outputs,
          scratch: this.coordinatorScratch,
        }),
      ];
    }

    const actualSlices = Math.max(1, Math.min(this.workerCount, Math.floor(activeCount / 256)));
    if (actualSlices <= 1) {
      return [
        evaluateRecaptureRoundSlice({
          sliceIndex: 0,
          pStart: 0,
          pEnd: activeCount,
          poolShared: params.poolShared,
          cohortsShared: params.cohortsShared,
          round: params.round,
          activePerm: params.activePerm,
          spilled: params.spilled,
          spilledOverflowMap: overflowMap,
          fPrevArr: params.fPrevArr,
          roundStartSeats: params.roundStartSeats,
          logitParams: params.logitParams,
          maxCandidates: params.maxCandidates,
          outputs: params.outputs,
          scratch: this.coordinatorScratch,
        }),
      ];
    }

    const workers = this.ensureBgWorkers();
    const bgSlices = actualSlices - 1;
    Atomics.store(this.metaI32, 0, 0);
    Atomics.store(this.metaI32, 1, 0);

    for (let s = 1; s < actualSlices; s += 1) {
      const pStart = Math.floor((activeCount * s) / actualSlices);
      const pEnd = Math.floor((activeCount * (s + 1)) / actualSlices);
      const w = workers[s - 1];
      const sharedVarSlab = this.bgVarSlabs[s - 1];
      if (!w || !sharedVarSlab) continue;

      const msg: ComputePoolWorkerTaskMessage = {
        kind: 'EvalRoundSlice',
        expectedBgWorkers: bgSlices,
        metaI32: this.metaI32,
        metaSlotOffset: 4 + s * 4,
        sharedVarSlab,
        sliceIndex: s,
        pStart,
        pEnd,
        poolShared: params.poolShared,
        cohortsShared: params.cohortsShared,
        round: params.round,
        activePerm: params.activePerm,
        spilled: params.spilled,
        spilledOverflowEntries: params.spilledOverflowEntries,
        fPrevArr: params.fPrevArr,
        roundStartSeats: params.roundStartSeats,
        logitParams: params.logitParams,
        maxCandidates: params.maxCandidates,
        outputs: params.outputs,
      };
      w.postMessage(msg);
    }

    // Coordinator computes Slice 0 concurrently while background workers compute Slices 1..actualSlices-1!
    const slice0End = Math.floor(activeCount / actualSlices);
    const slice0Result = evaluateRecaptureRoundSlice({
      sliceIndex: 0,
      pStart: 0,
      pEnd: slice0End,
      poolShared: params.poolShared,
      cohortsShared: params.cohortsShared,
      round: params.round,
      activePerm: params.activePerm,
      spilled: params.spilled,
      spilledOverflowMap: overflowMap,
      fPrevArr: params.fPrevArr,
      roundStartSeats: params.roundStartSeats,
      logitParams: params.logitParams,
      maxCandidates: params.maxCandidates,
      outputs: params.outputs,
      scratch: this.coordinatorScratch,
    });

    this.waitForBgWorkers(bgSlices);

    const results: RoundSliceEvaluationResult[] = [slice0Result];
    for (let s = 1; s < actualSlices; s += 1) {
      const slotOff = 4 + s * 4;
      const reportedLen = this.metaI32[slotOff] ?? 0;
      const invErrCohort = this.metaI32[slotOff + 1] ?? -1;
      const hasOverflow = (this.metaI32[slotOff + 2] ?? 0) !== 0;
      let sharedSlab = this.bgVarSlabs[s - 1];

      if (reportedLen < 0 || hasOverflow || !sharedSlab) {
        if (reportedLen < 0) {
          const needed = Math.max(-reportedLen * 2, (sharedSlab?.length ?? 65_536) * 2);
          sharedSlab = new Int32Array(new SharedArrayBuffer(needed * Int32Array.BYTES_PER_ELEMENT));
          this.bgVarSlabs[s - 1] = sharedSlab;
        }
        const pStart = Math.floor((activeCount * s) / actualSlices);
        const pEnd = Math.floor((activeCount * (s + 1)) / actualSlices);
        const fallbackScratch = new RecaptureSliceScratchWorkspace();
        results.push(
          evaluateRecaptureRoundSlice({
            sliceIndex: s,
            pStart,
            pEnd,
            poolShared: params.poolShared,
            cohortsShared: params.cohortsShared,
            round: params.round,
            activePerm: params.activePerm,
            spilled: params.spilled,
            spilledOverflowMap: overflowMap,
            fPrevArr: params.fPrevArr,
            roundStartSeats: params.roundStartSeats,
            logitParams: params.logitParams,
            maxCandidates: params.maxCandidates,
            outputs: params.outputs,
            scratch: fallbackScratch,
          }),
        );
      } else {
        results.push({
          sliceIndex: s,
          varSlab: sharedSlab,
          varSlabLength: reportedLen,
          overflowDrops: [],
          overflowVarProposed: [],
          invariantErrorCohortIdx: invErrCohort,
        });
      }
    }

    return results;
  }

  public async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    const workers = this.bgWorkers.splice(0, this.bgWorkers.length);
    await Promise.all(workers.map((w) => w.terminate()));
  }
}
