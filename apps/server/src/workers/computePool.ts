import os from 'node:os';
import { Worker } from 'node:worker_threads';
import type { CatalogBundle } from '@airline-tycoon/shared';
import {
  RULES_VERSION,
  RecaptureSliceScratchWorkspace,
  buildCatalogColonRanks,
  computeCatalogCacheKey,
  computeStaticOdDemandRowRange,
  createCatalogIndex,
  evaluateRecaptureRoundSlice,
  getStaticCatalogOdDemandTable,
  partitionUpperTriangleRowRanges,
  peekStaticCatalogOdDemandTable,
  peekStaticCatalogOdDemandTableByKey,
  registerPrebuiltStaticCatalogOdDemandTable,
  type CatalogIndex,
  type OverflowDemandCell,
  type ParallelEpochExecutor,
  type RoundSliceEvaluationResult,
  type StaticCatalogOdDemandTable,
} from '@airline-tycoon/simulation';
import {
  computeFallbackCatalogSha256,
  resolveCatalogMatrixCacheDir,
  tryReadCatalogMatrixCache,
  tryWriteCatalogMatrixCache,
  type CatalogMatrixCacheLogger,
} from './catalogMatrixCache.js';
import type { ComputePoolWorkerTaskMessage } from './computePoolWorkerEntry.js';
import type { SharedCatalogMatricesPayload } from './protocol.js';
import { nowMs, roundMs } from '../telemetry/perf.js';

export interface PrepareCatalogStaticDemandPerf {
  readonly catalogIndexBuildMs: number;
  readonly odPoolSpawnMs: number;
  readonly odMatrixComputeMs: number;
  readonly cacheHit: boolean;
  readonly diskCacheHit?: boolean;
}

export interface BinaryMatrixCacheOptions {
  readonly catalogSha256?: string;
  /** Explicit cache directory (`null` disables disk cache; omitted resolves default `.cache/catalog-matrices`). */
  readonly cacheDir?: string | null;
  readonly logger?: CatalogMatrixCacheLogger;
}

export function extractSharedCatalogMatricesPayload(
  catalog: CatalogIndex,
  demandTable: StaticCatalogOdDemandTable,
): SharedCatalogMatricesPayload | undefined {
  if (typeof SharedArrayBuffer === 'undefined') {
    return undefined;
  }
  const distBuf = catalog.distanceMatrix.buffer;
  const weeklyBuf = demandTable.weeklyDemandMatrix.buffer;
  const leisureBuf = demandTable.leisureDemandMatrix.buffer;
  const businessBuf = demandTable.businessDemandMatrix.buffer;
  const premiumBuf = demandTable.premiumDemandMatrix.buffer;
  const rankByIdxBuf = demandTable.colonRankByAirportIdx.buffer;
  const idxByRankBuf = demandTable.colonAirportIdxByRank.buffer;

  if (
    !(distBuf instanceof SharedArrayBuffer) ||
    !(weeklyBuf instanceof SharedArrayBuffer) ||
    !(leisureBuf instanceof SharedArrayBuffer) ||
    !(businessBuf instanceof SharedArrayBuffer) ||
    !(premiumBuf instanceof SharedArrayBuffer) ||
    !(rankByIdxBuf instanceof SharedArrayBuffer) ||
    !(idxByRankBuf instanceof SharedArrayBuffer)
  ) {
    return undefined;
  }

  return {
    catalogCacheKey: catalog.cacheKey,
    rulesVersion: demandTable.rulesVersion,
    airportCount: catalog.airportCount,
    distanceMatrixBuffer: distBuf,
    weeklyDemandBuffer: weeklyBuf,
    leisureDemandBuffer: leisureBuf,
    businessDemandBuffer: businessBuf,
    premiumDemandBuffer: premiumBuf,
    colonRankByAirportIdxBuffer: rankByIdxBuf,
    colonAirportIdxByRankBuffer: idxByRankBuf,
    totalCatalogWeeklyPotentialDemand: demandTable.totalCatalogWeeklyPotentialDemand.toString(10),
    epoch0TotalPotentialDemand: demandTable.epoch0TotalPotentialDemand.toString(10),
    overflowCells: demandTable.overflowCells.map((cell) => ({
      cellIndex: cell.cellIndex,
      weekly: cell.weekly.toString(10),
      leisure: cell.leisure.toString(10),
      business: cell.business.toString(10),
      premium: cell.premium.toString(10),
    })),
  };
}

function resolveEffectiveDiskCacheDir(
  airportCount: number,
  options?: BinaryMatrixCacheOptions,
): string | null {
  if (options?.cacheDir !== undefined) {
    return options.cacheDir;
  }
  const env = process.env;
  if (env.AIRLINE_TYCOON_MATRIX_CACHE_DIR !== undefined) {
    return resolveCatalogMatrixCacheDir(env);
  }
  if (env.VITEST === 'true' || env.VITEST === '1' || env.NODE_ENV === 'test') {
    return null;
  }
  if (airportCount < 120) {
    return null;
  }
  return resolveCatalogMatrixCacheDir(env);
}

export interface SharedMemoryComputePoolOptions {
  /** Total parallel slices (`1` = inline single-thread, `N >= 2` = coordinator + `N - 1` persistent OS workers). Defaults to `resolveDefaultComputePoolSize()`. */
  readonly workerCount?: number;
  readonly sliceTimeoutMs?: number;
  readonly initialVarSlabInts?: number;
}

const DEFAULT_SLICE_TIMEOUT_MS = 300_000;
/** `ADR 0017 §2.3.1 #3`: Pre-size worker variable-length recapture slabs to 4 MB/worker (`1,048,576` Int32s). */
export const DEFAULT_INITIAL_VAR_SLAB_INTS = 1_048_576; // 4 MB per worker slice

/**
 * Hardware-aware default compute pool sizing (`ADR 0007` ceiling = `4` slices):
 * - `<= 2` logical CPUs -> `1` (inline; avoids worker thread contention on 1-2 vCPU hosts)
 * - `3..4` logical CPUs -> `2` (leaves room for Fastify + WorldWorker + DB on 2-core/4-thread SMT CI runners)
 * - `5..7` logical CPUs -> `3`
 * - `>= 8` logical CPUs -> `4` (ADR `0007` default ceiling satisfying the `<= 2,048 MB` Tier-L RSS budget)
 */
export function resolveDefaultComputePoolSize(
  availableParallelism: number = os.availableParallelism(),
): number {
  const threads = Math.max(1, Math.trunc(availableParallelism));
  if (threads <= 2) {
    return 1;
  }
  if (threads <= 4) {
    return 2;
  }
  if (threads <= 7) {
    return 3;
  }
  return 4;
}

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
  private readonly partialEpoch0Big64: BigInt64Array;
  private readonly coordinatorScratch = new RecaptureSliceScratchWorkspace();
  private closed = false;

  public constructor(options?: SharedMemoryComputePoolOptions) {
    const requested = Math.max(
      1,
      Math.min(32, Math.trunc(options?.workerCount ?? resolveDefaultComputePoolSize())),
    );
    this.workerCount = requested;
    this.bgWorkerCount = requested - 1;
    this.useSharedMemory = requested > 1 && typeof SharedArrayBuffer !== 'undefined';
    this.sliceTimeoutMs = options?.sliceTimeoutMs ?? DEFAULT_SLICE_TIMEOUT_MS;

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
    this.partialEpoch0Big64 = new BigInt64Array(
      this.useSharedMemory
        ? new SharedArrayBuffer(requested * BigInt64Array.BYTES_PER_ELEMENT)
        : new ArrayBuffer(requested * BigInt64Array.BYTES_PER_ELEMENT),
    );

    const varSlabLen = Math.max(16_384, options?.initialVarSlabInts ?? DEFAULT_INITIAL_VAR_SLAB_INTS);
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
    cacheOptions?: BinaryMatrixCacheOptions,
  ): {
    readonly catalog: CatalogIndex;
    readonly demandTable: StaticCatalogOdDemandTable;
    readonly sharedMatrices: SharedCatalogMatricesPayload | undefined;
    readonly perf: PrepareCatalogStaticDemandPerf;
  } {
    const A = bundle.airports.length;
    const canShare = typeof SharedArrayBuffer !== 'undefined';
    const effectiveCacheDir = resolveEffectiveDiskCacheDir(A, cacheOptions);
    const catalogSha256 =
      effectiveCacheDir !== null
        ? (cacheOptions?.catalogSha256 ?? computeFallbackCatalogSha256(bundle))
        : '';

    // 1. Check in-memory cache without allocating any matrix buffer.
    const tKey = nowMs();
    const cacheKey = computeCatalogCacheKey(bundle);
    const memHit = peekStaticCatalogOdDemandTableByKey(cacheKey, rulesVersion);
    if (memHit) {
      const catalog = createCatalogIndex(bundle, undefined, { useSharedMemory: canShare });
      const catalogIndexBuildMs = roundMs(nowMs() - tKey);
      return {
        catalog,
        demandTable: memHit,
        sharedMatrices: extractSharedCatalogMatricesPayload(catalog, memHit),
        perf: {
          catalogIndexBuildMs,
          odPoolSpawnMs: 0,
          odMatrixComputeMs: 0,
          cacheHit: true,
          diskCacheHit: false,
        },
      };
    }

    // 2. Check binary disk cache straight into SharedArrayBuffers before allocating compute buffers.
    if (effectiveCacheDir !== null) {
      const tDisk = nowMs();
      const diskLoaded = tryReadCatalogMatrixCache({
        cacheDir: effectiveCacheDir,
        catalogId: bundle.catalogId,
        catalogVersion: bundle.version,
        catalogCacheKey: cacheKey,
        catalogSha256,
        rulesVersion,
        airportCount: A,
        useSharedMemory: canShare,
      });
      if (diskLoaded) {
        const tIdx = nowMs();
        const catalog = createCatalogIndex(bundle, undefined, {
          prebuiltDistanceMatrix: diskLoaded.distanceMatrix,
          prebuiltDistanceMatrixAllComputed: true,
        });
        const demandTable = registerPrebuiltStaticCatalogOdDemandTable(
          catalog,
          {
            weeklyDemandMatrix: diskLoaded.weeklyDemandMatrix,
            leisureDemandMatrix: diskLoaded.leisureDemandMatrix,
            businessDemandMatrix: diskLoaded.businessDemandMatrix,
            premiumDemandMatrix: diskLoaded.premiumDemandMatrix,
            totalCatalogWeeklyPotentialDemand: diskLoaded.totalCatalogWeeklyPotentialDemand,
            epoch0TotalPotentialDemand: diskLoaded.epoch0TotalPotentialDemand,
            overflowCells: diskLoaded.overflowCells,
            colonRankByAirportIdx: diskLoaded.colonRankByAirportIdx,
            colonAirportIdxByRank: diskLoaded.colonAirportIdxByRank,
          },
          rulesVersion,
        );
        const catalogIndexBuildMs = roundMs(nowMs() - tIdx);
        const odMatrixComputeMs = roundMs(tIdx - tDisk);
        return {
          catalog,
          demandTable,
          sharedMatrices: extractSharedCatalogMatricesPayload(catalog, demandTable),
          perf: {
            catalogIndexBuildMs,
            odPoolSpawnMs: 0,
            odMatrixComputeMs,
            cacheHit: true,
            diskCacheHit: true,
          },
        };
      }
    }

    // 3. Inline single-thread build (for small catalogs or workerCount <= 1), still SharedArrayBuffer-backed.
    if (!this.useSharedMemory || this.workerCount <= 1 || A < 120) {
      const tIdx = nowMs();
      const catalog = createCatalogIndex(bundle, undefined, { useSharedMemory: canShare });
      const catalogIndexBuildMs = roundMs(nowMs() - tIdx);
      const cacheHit = Boolean(peekStaticCatalogOdDemandTable(catalog, rulesVersion));
      const tOd = nowMs();
      const demandTable = getStaticCatalogOdDemandTable(catalog, rulesVersion, {
        useSharedMemory: canShare,
      });
      if (A > 1) {
        // Ensure all off-diagonal pair distances are populated (including any zero-population airports)
        // before marking the matrix complete or persisting to disk cache.
        catalog.ensureAllPairDistancesComputed();
      }
      const odMatrixComputeMs = roundMs(nowMs() - tOd);
      if (effectiveCacheDir !== null && !cacheHit) {
        tryWriteCatalogMatrixCache({
          cacheDir: effectiveCacheDir,
          catalogId: bundle.catalogId,
          catalogVersion: bundle.version,
          catalogCacheKey: catalog.cacheKey,
          catalogSha256,
          rulesVersion,
          airportCount: A,
          distanceMatrix: catalog.distanceMatrix,
          weeklyDemandMatrix: demandTable.weeklyDemandMatrix,
          leisureDemandMatrix: demandTable.leisureDemandMatrix,
          businessDemandMatrix: demandTable.businessDemandMatrix,
          premiumDemandMatrix: demandTable.premiumDemandMatrix,
          colonRankByAirportIdx: demandTable.colonRankByAirportIdx,
          colonAirportIdxByRank: demandTable.colonAirportIdxByRank,
          totalCatalogWeeklyPotentialDemand: demandTable.totalCatalogWeeklyPotentialDemand,
          epoch0TotalPotentialDemand: demandTable.epoch0TotalPotentialDemand,
          overflowCells: demandTable.overflowCells,
          ...(cacheOptions?.logger ? { logger: cacheOptions.logger } : {}),
        });
      }
      return {
        catalog,
        demandTable,
        sharedMatrices: extractSharedCatalogMatricesPayload(catalog, demandTable),
        perf: {
          catalogIndexBuildMs,
          odPoolSpawnMs: 0,
          odMatrixComputeMs,
          cacheHit,
          diskCacheHit: false,
        },
      };
    }

    // 4. Multi-threaded SharedArrayBuffer upper-triangle build.
    const tIdx = nowMs();
    const totalCells = A * A;
    const sharedDistanceMatrix = new Int32Array(
      new SharedArrayBuffer(totalCells * Int32Array.BYTES_PER_ELEMENT),
    );
    const catalog = createCatalogIndex(bundle, undefined, {
      prebuiltDistanceMatrix: sharedDistanceMatrix,
    });
    const catalogIndexBuildMs = roundMs(nowMs() - tIdx);

    const ranges = partitionUpperTriangleRowRanges(A, this.workerCount);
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
        partialEpoch0Big64: this.partialEpoch0Big64,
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
    this.partialEpoch0Big64[0] = slice0Out.partialEpoch0TotalDemand;

    this.waitForBgWorkers(bgSlices);

    const allOverflows: OverflowDemandCell[] = [...slice0Out.overflowCells];
    let totalWeekly = slice0Out.partialTotalWeeklyDemand;
    let totalEpoch0 = slice0Out.partialEpoch0TotalDemand;
    for (let s = 1; s < ranges.length; s += 1) {
      totalWeekly += this.partialTotalsBig64[s] ?? 0n;
      totalEpoch0 += this.partialEpoch0Big64[s] ?? 0n;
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

    // Fill any uncomputed distances for zero-population airports (if any) and mark complete.
    catalog.ensureAllPairDistancesComputed();
    const colonRanks = buildCatalogColonRanks(catalog, true);

    const demandTable = registerPrebuiltStaticCatalogOdDemandTable(
      catalog,
      {
        weeklyDemandMatrix,
        leisureDemandMatrix,
        businessDemandMatrix,
        premiumDemandMatrix,
        totalCatalogWeeklyPotentialDemand: totalWeekly,
        epoch0TotalPotentialDemand: totalEpoch0,
        overflowCells: allOverflows,
        colonRankByAirportIdx: colonRanks.rankByAirportIdx,
        colonAirportIdxByRank: colonRanks.airportIdxByRank,
      },
      rulesVersion,
    );

    if (effectiveCacheDir !== null) {
      tryWriteCatalogMatrixCache({
        cacheDir: effectiveCacheDir,
        catalogId: bundle.catalogId,
        catalogVersion: bundle.version,
        catalogCacheKey: catalog.cacheKey,
        catalogSha256,
        rulesVersion,
        airportCount: A,
        distanceMatrix: sharedDistanceMatrix,
        weeklyDemandMatrix,
        leisureDemandMatrix,
        businessDemandMatrix,
        premiumDemandMatrix,
        colonRankByAirportIdx: colonRanks.rankByAirportIdx,
        colonAirportIdxByRank: colonRanks.airportIdxByRank,
        totalCatalogWeeklyPotentialDemand: totalWeekly,
        epoch0TotalPotentialDemand: totalEpoch0,
        overflowCells: allOverflows,
        ...(cacheOptions?.logger ? { logger: cacheOptions.logger } : {}),
      });
    }

    const odMatrixComputeMs = roundMs(nowMs() - tOd);

    return {
      catalog,
      demandTable,
      sharedMatrices: extractSharedCatalogMatricesPayload(catalog, demandTable),
      perf: {
        catalogIndexBuildMs,
        odPoolSpawnMs,
        odMatrixComputeMs,
        cacheHit: false,
        diskCacheHit: false,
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

    // `ADR 0017 §2.3.1 #3`: If any worker slice exceeded its current `bgVarSlabs[s - 1]` capacity
    // (`reportedLen < 0`), auto-grow that worker's `SharedArrayBuffer` slab and re-dispatch ONLY
    // the overflowed worker slices in parallel so dense 200-AI waves never fall back to single-threaded
    // coordinator execution!
    const retrySlices: number[] = [];
    for (let s = 1; s < actualSlices; s += 1) {
      const slotOff = 4 + s * 4;
      const reportedLen = this.metaI32[slotOff] ?? 0;
      const hasBigIntOverflow = (this.metaI32[slotOff + 2] ?? 0) !== 0;
      if (reportedLen < 0 && !hasBigIntOverflow) {
        const curLen = this.bgVarSlabs[s - 1]?.length ?? DEFAULT_INITIAL_VAR_SLAB_INTS;
        const needed = Math.max(-reportedLen * 2, curLen * 2);
        this.bgVarSlabs[s - 1] = new Int32Array(
          new SharedArrayBuffer(needed * Int32Array.BYTES_PER_ELEMENT),
        );
        retrySlices.push(s);
      }
    }

    if (retrySlices.length > 0) {
      Atomics.store(this.metaI32, 0, 0);
      Atomics.store(this.metaI32, 1, 0);
      for (const s of retrySlices) {
        const pStart = Math.floor((activeCount * s) / actualSlices);
        const pEnd = Math.floor((activeCount * (s + 1)) / actualSlices);
        const w = workers[s - 1];
        const sharedVarSlab = this.bgVarSlabs[s - 1];
        if (!w || !sharedVarSlab) continue;
        const retryMsg: ComputePoolWorkerTaskMessage = {
          kind: 'EvalRoundSlice',
          expectedBgWorkers: retrySlices.length,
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
        w.postMessage(retryMsg);
      }
      this.waitForBgWorkers(retrySlices.length);
    }

    const results: RoundSliceEvaluationResult[] = [slice0Result];
    for (let s = 1; s < actualSlices; s += 1) {
      const slotOff = 4 + s * 4;
      const reportedLen = this.metaI32[slotOff] ?? 0;
      const invErrCohort = this.metaI32[slotOff + 1] ?? -1;
      const hasOverflow = (this.metaI32[slotOff + 2] ?? 0) !== 0;
      let sharedSlab = this.bgVarSlabs[s - 1];

      if (reportedLen < 0 || hasOverflow || !sharedSlab) {
        if (reportedLen < 0) {
          const needed = Math.max(-reportedLen * 2, (sharedSlab?.length ?? DEFAULT_INITIAL_VAR_SLAB_INTS) * 2);
          sharedSlab = new Int32Array(
            new SharedArrayBuffer(needed * Int32Array.BYTES_PER_ELEMENT),
          );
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

  public getWorkerVarSlabLengths(): readonly number[] {
    return this.bgVarSlabs.map((slab) => slab.length);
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

/**
 * Host-side one-shot helper that resolves a `SharedArrayBuffer`-backed `CatalogIndex` +
 * `StaticCatalogOdDemandTable` in order:
 *   1. In-memory cache (0 allocations)
 *   2. Binary disk cache under `.cache/catalog-matrices/` (zero-copy direct read into SABs)
 *   3. Multi-threaded `SharedMemoryComputePool` build (spawning workers ONLY on cold cache miss).
 */
export function prepareSharedCatalogMatrices(
  bundle: CatalogBundle,
  rulesVersion: string = RULES_VERSION,
  options?: BinaryMatrixCacheOptions & { readonly workerCount?: number },
): {
  readonly catalog: CatalogIndex;
  readonly demandTable: StaticCatalogOdDemandTable;
  readonly sharedMatrices: SharedCatalogMatricesPayload | undefined;
  readonly perf: PrepareCatalogStaticDemandPerf;
} {
  const A = bundle.airports.length;
  const canShare = typeof SharedArrayBuffer !== 'undefined';
  const effectiveCacheDir = resolveEffectiveDiskCacheDir(A, options);
  const catalogSha256 =
    effectiveCacheDir !== null
      ? (options?.catalogSha256 ?? computeFallbackCatalogSha256(bundle))
      : '';

  const tKey = nowMs();
  const cacheKey = computeCatalogCacheKey(bundle);
  const memHit = peekStaticCatalogOdDemandTableByKey(cacheKey, rulesVersion);
  if (memHit) {
    const catalog = createCatalogIndex(bundle, undefined, { useSharedMemory: canShare });
    const catalogIndexBuildMs = roundMs(nowMs() - tKey);
    return {
      catalog,
      demandTable: memHit,
      sharedMatrices: extractSharedCatalogMatricesPayload(catalog, memHit),
      perf: {
        catalogIndexBuildMs,
        odPoolSpawnMs: 0,
        odMatrixComputeMs: 0,
        cacheHit: true,
        diskCacheHit: false,
      },
    };
  }

  if (effectiveCacheDir !== null) {
    const tDisk = nowMs();
    const diskLoaded = tryReadCatalogMatrixCache({
      cacheDir: effectiveCacheDir,
      catalogId: bundle.catalogId,
      catalogVersion: bundle.version,
      catalogCacheKey: cacheKey,
      catalogSha256,
      rulesVersion,
      airportCount: A,
      useSharedMemory: canShare,
    });
    if (diskLoaded) {
      const tIdx = nowMs();
      const catalog = createCatalogIndex(bundle, undefined, {
        prebuiltDistanceMatrix: diskLoaded.distanceMatrix,
        prebuiltDistanceMatrixAllComputed: true,
      });
      const demandTable = registerPrebuiltStaticCatalogOdDemandTable(
        catalog,
        {
          weeklyDemandMatrix: diskLoaded.weeklyDemandMatrix,
          leisureDemandMatrix: diskLoaded.leisureDemandMatrix,
          businessDemandMatrix: diskLoaded.businessDemandMatrix,
          premiumDemandMatrix: diskLoaded.premiumDemandMatrix,
          totalCatalogWeeklyPotentialDemand: diskLoaded.totalCatalogWeeklyPotentialDemand,
          epoch0TotalPotentialDemand: diskLoaded.epoch0TotalPotentialDemand,
          overflowCells: diskLoaded.overflowCells,
          colonRankByAirportIdx: diskLoaded.colonRankByAirportIdx,
          colonAirportIdxByRank: diskLoaded.colonAirportIdxByRank,
        },
        rulesVersion,
      );
      const catalogIndexBuildMs = roundMs(nowMs() - tIdx);
      const odMatrixComputeMs = roundMs(tIdx - tDisk);
      return {
        catalog,
        demandTable,
        sharedMatrices: extractSharedCatalogMatricesPayload(catalog, demandTable),
        perf: {
          catalogIndexBuildMs,
          odPoolSpawnMs: 0,
          odMatrixComputeMs,
          cacheHit: true,
          diskCacheHit: true,
        },
      };
    }
  }

  const requestedWorkers = options?.workerCount ?? resolveDefaultComputePoolSize();
  const poolWorkerCount = A >= 120 && requestedWorkers > 1 ? requestedWorkers : 1;
  const tPool = nowMs();
  const pool = new SharedMemoryComputePool({ workerCount: poolWorkerCount });
  const poolInitMs = nowMs() - tPool;
  try {
    const prepared = pool.prepareCatalogAndStaticDemand(bundle, rulesVersion, {
      cacheDir: effectiveCacheDir,
      catalogSha256,
      ...(options?.logger ? { logger: options.logger } : {}),
    });
    return {
      ...prepared,
      perf: {
        ...prepared.perf,
        odPoolSpawnMs: roundMs(poolInitMs + prepared.perf.odPoolSpawnMs),
      },
    };
  } finally {
    void pool.close();
  }
}
