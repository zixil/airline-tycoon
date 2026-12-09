import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { createWorldAiPlanningHook } from '@airline-tycoon/ai';
import {
  createPersistence,
  type DbDriver,
  type LedgerEntryInput,
} from '@airline-tycoon/database';
import {
  DEFAULT_LOCAL_ACTOR_ID,
  FencedWorldAdvanceCoordinator,
  SharedMemoryComputePool,
  WorldWorkerClient,
  buildServerApp,
  createPersistedWorld,
} from '@airline-tycoon/server';
import {
  AdvanceWorldResponseSchema,
  GetJobResponseSchema,
  MINUTES_PER_WEEK,
  asWorldId,
} from '@airline-tycoon/shared';
import {
  RULES_VERSION,
  advanceWeek,
  clearEpochItineraryPoolCacheForTesting,
  clearPackedEpochPoolCache,
  clearStaticCatalogDemandCacheForTesting,
  computeWorldStateHash,
  formatEventCursor,
  releaseSharedArenaBuffers,
  serializeWorldStateToJson,
  validateWorldStateInvariants,
  type AdvanceToResult,
  type EpochBookingSummary,
  type SimulationProfileStage,
  type WorldState,
} from '@airline-tycoon/simulation';
import type { CatalogBundle } from '@airline-tycoon/shared';
import {
  generateScaleBenchmarkFixture,
  generateSyntheticScaleCatalog,
  type GeneratedScaleBenchmarkFixture,
  type ScaleBenchmarkTierId,
} from './fixtures/scaleGenerator.js';
import {
  ORDERED_SIMULATION_STAGES,
  createWallClockStageProfiler,
  sampleProcessMemoryMb,
  type MemorySnapshotMb,
} from './profiler/stageProfiler.js';

export interface DistributionStatsMs {
  readonly count: number;
  readonly minMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly meanMs: number;
  readonly maxMs: number;
}

export interface DbCommitTimingSummary {
  readonly driver: DbDriver;
  readonly worldInitMs: number;
  readonly chunkCommitMs: number;
  readonly eventsCommitted: number;
  readonly ledgerEntriesCommitted: number;
  readonly weeklyReportsCommitted: number;
}

export interface AiStepSampleSummary {
  readonly stepsMeasured: number;
  readonly totalWallMeanMs: number;
  readonly aiPlanningMeanMs: number;
  readonly batchesEnqueuedTotal: number;
}

export interface TierM5SuiteResult {
  readonly tier: ScaleBenchmarkTierId;
  readonly seed: string;
  readonly workerCount: number;
  readonly warmupSteps: number;
  readonly measuredSteps: number;
  readonly coalesceEpochManifests: boolean;
  readonly pruneCompletedBookings: boolean;
  readonly fixtureMetrics: GeneratedScaleBenchmarkFixture['metrics'];
  readonly setupTimingsMs: {
    readonly parallelCatalogAndStaticOdMs: number;
    readonly fixtureAndInvariantsMs: number;
  };
  readonly stepWallStatsMs: DistributionStatsMs;
  readonly stageStatsMs: Readonly<Record<SimulationProfileStage, DistributionStatsMs>>;
  readonly steadyStateCounts: {
    readonly eventsPerWeek: number;
    readonly cohortsPerWeek: number;
    readonly reachableOdPairs: number;
    readonly bookedPassengersPerWeek: string;
    readonly coalescedManifestsPerWeek: number;
    readonly retainedOccurrencesAfterPrune: number;
    readonly retainedBookingsAfterPrune: number;
  };
  readonly aiStepSample: AiStepSampleSummary | null;
  readonly checkpointSerializeAndHash: {
    readonly stateHash: string;
    readonly serializeMs: number;
    readonly sha256HashMs: number;
    readonly totalMs: number;
  };
  readonly pgliteCommit: DbCommitTimingSummary;
  readonly postgresCommit: DbCommitTimingSummary | null;
  readonly postRunInvariantsOk: boolean;
  readonly memory: {
    readonly overallPeakRssMb: number;
    readonly overallPeakHeapUsedMb: number;
    readonly finalMemory: MemorySnapshotMb;
    readonly within2048MbBudget: boolean;
  };
}

export interface ConcurrentApiLoadBenchmarkResult {
  readonly tier: ScaleBenchmarkTierId;
  readonly computePoolSize: number;
  readonly sampleCount: number;
  readonly errorCount: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly meanMs: number;
  readonly maxMs: number;
  readonly sloLimitMs: number;
  readonly passedSlo: boolean;
}

export interface M5FullBenchmarkSuiteReport {
  readonly generatedAtIso: string;
  readonly rulesVersion: string;
  readonly environment: {
    readonly nodeVersion: string;
    readonly platform: string;
    readonly arch: string;
    readonly cpuModel: string;
    readonly logicalCpus: number;
    readonly totalSystemMemoryGb: number;
    readonly workerCount: number;
    readonly postgresConfigured: boolean;
  };
  readonly tiers: readonly TierM5SuiteResult[];
  readonly concurrentApiLoadGate: ConcurrentApiLoadBenchmarkResult;
}

function hashCatalogBundle(bundle: CatalogBundle): string {
  return createHash('sha256').update(JSON.stringify(bundle), 'utf8').digest('hex');
}

function round2(val: number): number {
  return Math.round(val * 100) / 100;
}

function computePercentile(sortedAsc: readonly number[], pct: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(
    sortedAsc.length - 1,
    Math.max(0, Math.ceil((pct / 100) * sortedAsc.length) - 1),
  );
  return sortedAsc[idx] ?? 0;
}

function computeDistributionStats(values: readonly number[]): DistributionStatsMs {
  if (values.length === 0) {
    return { count: 0, minMs: 0, p50Ms: 0, p95Ms: 0, meanMs: 0, maxMs: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  let sum = 0;
  for (const v of sorted) {
    sum += v;
  }
  return {
    count: sorted.length,
    minMs: round2(sorted[0] ?? 0),
    p50Ms: round2(computePercentile(sorted, 50)),
    p95Ms: round2(computePercentile(sorted, 95)),
    meanMs: round2(sum / sorted.length),
    maxMs: round2(sorted[sorted.length - 1] ?? 0),
  };
}

function verifyFiveBucketConservation(summary: EpochBookingSummary): void {
  const t = summary.totals;
  const sum =
    t.initialOutside +
    t.unreachable +
    t.recaptureAbandonment +
    t.capacityUnserved +
    t.booked;
  if (sum !== t.potentialDemand) {
    throw new Error(
      `5-bucket demand conservation violated at epoch ${String(summary.bookingEpochMinute)}: ${sum.toString()} !== ${t.potentialDemand.toString()}`,
    );
  }
}

async function measureDbChunkCommit(params: {
  readonly driver: DbDriver;
  readonly databaseUrl?: string;
  readonly fixture: GeneratedScaleBenchmarkFixture;
  readonly initialState: WorldState;
  readonly postStepResult: AdvanceToResult;
}): Promise<DbCommitTimingSummary> {
  const { driver, databaseUrl, fixture, initialState, postStepResult } = params;
  const persistence = await createPersistence(
    driver === 'postgres' && databaseUrl
      ? { driver: 'postgres', databaseUrl }
      : { driver: 'pglite', pgliteDataDir: 'memory://' },
  );

  try {
    await persistence.migrate();
    const contentHash = hashCatalogBundle(fixture.catalogFixture);
    await persistence.worlds.upsertCatalog(fixture.catalogFixture, contentHash);

    const benchWorldId = asWorldId(
      `bench-${fixture.tier.toLowerCase()}-${driver}-${String(Date.now())}`,
    );
    const initialForDb: WorldState = {
      ...initialState,
      worldId: benchWorldId,
    };
    const postForDb: WorldState = {
      ...postStepResult.state,
      worldId: benchWorldId,
      currentVersion: 1,
    };

    const initialJson = serializeWorldStateToJson(initialForDb);
    const initialHash = computeWorldStateHash(initialForDb);
    const postJson = serializeWorldStateToJson(postForDb);
    const postHash = computeWorldStateHash(postForDb);

    const mappedInitialLedger: LedgerEntryInput[] = fixture.initialLedgerEntries.map((e) => ({
      entryId: e.entryId,
      airlineId: e.airlineId,
      account: e.account,
      debitCents: e.debitCents,
      creditCents: e.creditCents,
      transactionId: e.transactionId,
      settlementId: e.settlementId,
    }));

    const tInit0 = performance.now();
    await persistence.worlds.createWorld({
      id: benchWorldId,
      ownerId: initialForDb.ownerId,
      name: initialForDb.name,
      seed: initialForDb.seed,
      rulesVersion: initialForDb.rulesVersion,
      catalogId: initialForDb.catalogId,
      catalogVersion: initialForDb.catalogVersion,
      schemaVersion: initialForDb.schemaVersion,
      initialStateJson: initialJson,
      initialStateHash: initialHash,
      initialVersion: 0,
      simMinute: initialForDb.clock.simMinute,
      eventCursor: formatEventCursor(initialForDb.clock),
      initialLedgerEntries: mappedInitialLedger,
    });
    const worldInitMs = round2(performance.now() - tInit0);

    const claimToken = `bench-claim-${fixture.tier}`;
    await persistence.worlds.claimWorld({
      worldId: benchWorldId,
      expectedVersion: 0,
      claimToken,
    });

    const mappedStepLedger: LedgerEntryInput[] = postStepResult.ledgerEntries.map((e) => ({
      entryId: e.entryId,
      airlineId: e.airlineId,
      account: e.account,
      debitCents: e.debitCents,
      creditCents: e.creditCents,
      transactionId: e.transactionId,
      settlementId: e.settlementId,
    }));

    const weeklyReportRows = postStepResult.weekReports.flatMap((wr) =>
      Object.entries(wr.airlines).map(([aid, rep]) => ({
        week: wr.weekIndex,
        airlineId: aid,
        metricsJson: JSON.parse(
          JSON.stringify(rep, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString(10) : v)),
        ) as unknown,
      })),
    );

    // Record representative committed event log entries (`1` per processed simulation event).
    const eventRows = Array.from({ length: postStepResult.eventsProcessed }, (_unused, idx) => ({
      sequence: idx + 1,
      eventId: `bench-ev-${String(idx + 1)}`,
      simMinute: postForDb.clock.simMinute,
      type: 'step_event',
      payload: { seq: idx + 1 },
    }));

    const tCommit0 = performance.now();
    await persistence.worlds.commitChunk({
      worldId: benchWorldId,
      claimToken,
      expectedVersion: 0,
      newVersion: 1,
      simMinute: postForDb.clock.simMinute,
      eventCursor: formatEventCursor(postForDb.clock),
      snapshot: {
        schemaVersion: postForDb.schemaVersion,
        stateJson: postJson,
        stateHash: postHash,
      },
      events: eventRows,
      ledgerEntries: mappedStepLedger,
      weeklyReports: weeklyReportRows,
    });
    const chunkCommitMs = round2(performance.now() - tCommit0);

    return {
      driver,
      worldInitMs,
      chunkCommitMs,
      eventsCommitted: eventRows.length,
      ledgerEntriesCommitted: mappedStepLedger.length,
      weeklyReportsCommitted: weeklyReportRows.length,
    };
  } finally {
    await persistence.close();
  }
}

function cleanupSimulationCaches(): void {
  releaseSharedArenaBuffers();
  clearPackedEpochPoolCache();
  clearEpochItineraryPoolCacheForTesting();
  clearStaticCatalogDemandCacheForTesting();
  if (typeof globalThis.gc === 'function') {
    globalThis.gc();
  }
}

type TierSimPhaseOutput = Omit<TierM5SuiteResult, 'pgliteCommit' | 'postgresCommit'>;

async function runTierSimulationPhase(params: {
  readonly tier: ScaleBenchmarkTierId;
  readonly warmupSteps: number;
  readonly measuredSteps: number;
  readonly aiSampleSteps: number;
  readonly workerCount: number;
  readonly minOdWeeklyDemandThreshold: number;
  readonly verbose: boolean;
}): Promise<TierSimPhaseOutput> {
  const {
    tier,
    warmupSteps,
    measuredSteps,
    aiSampleSteps,
    workerCount,
    minOdWeeklyDemandThreshold,
    verbose,
  } = params;
  const seed = `m5-scale-world-${tier}-v1`;

  cleanupSimulationCaches();

  const pool = new SharedMemoryComputePool({ workerCount });
  try {
    let overallPeakRssMb = sampleProcessMemoryMb().rssMb;
    let overallPeakHeapUsedMb = sampleProcessMemoryMb().heapUsedMb;
    const updatePeak = (mem: MemorySnapshotMb): void => {
      if (mem.rssMb > overallPeakRssMb) overallPeakRssMb = mem.rssMb;
      if (mem.heapUsedMb > overallPeakHeapUsedMb) overallPeakHeapUsedMb = mem.heapUsedMb;
    };

    if (verbose) {
      process.stderr.write(
        `\n[Tier ${tier}] Building SharedArrayBuffer catalog & static OD demand table (${String(pool.workerCount)} workers)...\n`,
      );
    }
    // Isolate setup variables in an inner scope so `catalogFixture`, `initialLedgerEntries`, and
    // initial `WorldState` are unrooted as soon as `currentState` advances on Step 1.
    const setupOut = (() => {
      const tCat0 = performance.now();
      const catFix = generateSyntheticScaleCatalog({
        tier,
        seed: `${seed}:catalog`,
      });
      const preparedCat = pool.prepareCatalogAndStaticDemand(catFix, RULES_VERSION);
      const parallelCatMs = round2(performance.now() - tCat0);
      updatePeak(sampleProcessMemoryMb());

      const tFix0 = performance.now();
      const genFix = generateScaleBenchmarkFixture({
        tier,
        seed,
        pruneCompletedBookings: true,
        coalesceEpochManifests: true,
        prebuiltCatalog: {
          catalogFixture: catFix,
          catalog: preparedCat.catalog,
        },
        verifyInvariants: true,
      });
      const fixMs = round2(performance.now() - tFix0);
      return {
        parallelCatalogAndStaticOdMs: parallelCatMs,
        fixtureAndInvariantsMs: fixMs,
        fixtureMetrics: genFix.metrics,
        catalog: genFix.catalog,
        initialState: genFix.state,
      };
    })();
    const {
      parallelCatalogAndStaticOdMs,
      fixtureAndInvariantsMs,
      fixtureMetrics,
      catalog,
    } = setupOut;
    let currentState: WorldState = setupOut.initialState;
    Reflect.deleteProperty(setupOut, 'initialState');
    if (typeof globalThis.gc === 'function') {
      globalThis.gc();
    }
    updatePeak(sampleProcessMemoryMb());

    if (verbose) {
      process.stderr.write(
        `[Tier ${tier}] Ready: staticOd=${String(parallelCatalogAndStaticOdMs)}ms | fixture=${String(fixtureAndInvariantsMs)}ms | services=${String(fixtureMetrics.directedServiceCount)} | fleet=${String(fixtureMetrics.fleetCount)} | RSS=${String(sampleProcessMemoryMb().rssMb)}MB\n`,
      );
    }

    const totalSteps = warmupSteps + measuredSteps;
    const measuredWallMs: number[] = [];
    const measuredStageLists: Record<SimulationProfileStage, number[]> = {
      occurrenceMaterialization: [],
      itineraryPoolBuild: [],
      cohortGeneration: [],
      recaptureAllocation: [],
      manifestCreation: [],
      flightDeparturesAndArrivals: [],
      lifecycleAndCommands: [],
      accountingClose: [],
      bookingPruning: [],
      aiPlanning: [],
    };

    let lastEventsPerWeek = 0;
    let lastCohortsPerWeek = 0;
    let lastReachableOdPairs = 0;
    let lastBookedPassengers = '0';
    let lastCoalescedManifests = 0;

    for (let stepIdx = 0; stepIdx < totalSteps; stepIdx += 1) {
      const profiler = createWallClockStageProfiler();
      const tStep0 = performance.now();
      const res = advanceWeek({
        state: currentState,
        catalog,
        pruneCompletedBookings: true,
        coalesceEpochManifests: true,
        ...(minOdWeeklyDemandThreshold > 0
          ? { minOdWeeklyDemandThreshold }
          : {}),
        parallelExecutor: pool,
        profiler,
      });
      const stepWallMs = round2(performance.now() - tStep0);
      currentState = res.state;

      if (currentState.pausedForBankruptcy || res.eventsProcessed <= 0) {
        throw new Error(
          `Tier ${tier} step ${String(stepIdx + 1)} halted unexpectedly (pausedForBankruptcy=${String(currentState.pausedForBankruptcy)}, eventsProcessed=${String(res.eventsProcessed)})`,
        );
      }

      const snap = profiler.snapshot();
      updatePeak(snap.latestMemory);
      if (snap.peakRssMb > overallPeakRssMb) overallPeakRssMb = snap.peakRssMb;
      if (snap.peakHeapUsedMb > overallPeakHeapUsedMb) overallPeakHeapUsedMb = snap.peakHeapUsedMb;

      const summary = res.bookingSummaries[0];
      if (summary) {
        verifyFiveBucketConservation(summary);
        lastCohortsPerWeek = summary.generatedCohortCount;
        lastBookedPassengers = summary.totals.booked.toString();
        lastCoalescedManifests = summary.newBookingsCount;
      }
      lastEventsPerWeek = res.eventsProcessed;
      lastReachableOdPairs = snap.counters.reachableOdPairs ?? lastReachableOdPairs;

      const isMeasured = stepIdx >= warmupSteps;
      if (isMeasured) {
        measuredWallMs.push(stepWallMs);
        for (const stage of ORDERED_SIMULATION_STAGES) {
          measuredStageLists[stage].push(snap.stageMs[stage]);
        }
      }

      if (
        verbose &&
        (stepIdx === 0 ||
          stepIdx === warmupSteps ||
          (stepIdx + 1) % 10 === 0 ||
          stepIdx + 1 === totalSteps)
      ) {
        process.stderr.write(
          `  [Tier ${tier}] Step ${String(stepIdx + 1)}/${String(totalSteps)} (${isMeasured ? 'measured' : 'warmup'}): ${String(stepWallMs)}ms | RSS=${String(snap.latestMemory.rssMb)}MB\n`,
        );
      }
    }

    const tSer0 = performance.now();
    serializeWorldStateToJson(currentState);
    const serializeMs = round2(performance.now() - tSer0);

    const tHash0 = performance.now();
    const stateHash = computeWorldStateHash(currentState);
    const sha256HashMs = round2(performance.now() - tHash0);
    updatePeak(sampleProcessMemoryMb());

    const invCheck = validateWorldStateInvariants({
      state: currentState,
      catalog,
    });
    if (!invCheck.ok) {
      throw new Error(
        `Post-benchmark Tier ${tier} invariant failure (${invCheck.violation.category}): ${invCheck.violation.message}`,
      );
    }

    let aiStepSample: AiStepSampleSummary | null = null;
    if (aiSampleSteps > 0) {
      const aiHook = createWorldAiPlanningHook({ difficulty: 'easy' });
      let aiState = currentState;
      let totalWallSum = 0;
      let aiPlanSum = 0;
      let batchesEnqueued = 0;

      for (let s = 0; s < aiSampleSteps; s += 1) {
        const aiProf = createWallClockStageProfiler();
        const t0 = performance.now();
        const aiRes = advanceWeek({
          state: aiState,
          catalog,
          pruneCompletedBookings: true,
          coalesceEpochManifests: true,
          parallelExecutor: pool,
          aiPlanningHook: aiHook,
          profiler: aiProf,
        });
        totalWallSum += performance.now() - t0;
        aiState = aiRes.state;
        const aiSnap = aiProf.snapshot();
        updatePeak(aiSnap.latestMemory);
        aiPlanSum += aiSnap.stageMs.aiPlanning;
        batchesEnqueued += aiState.eventQueue.filter((ev) => ev.kind === 'command_batch').length;
      }

      aiStepSample = {
        stepsMeasured: aiSampleSteps,
        totalWallMeanMs: round2(totalWallSum / aiSampleSteps),
        aiPlanningMeanMs: round2(aiPlanSum / aiSampleSteps),
        batchesEnqueuedTotal: batchesEnqueued,
      };
    }

    const finalMemory = sampleProcessMemoryMb();
    updatePeak(finalMemory);

    if (tier === 'L' && overallPeakRssMb > 2_048) {
      throw new Error(
        `Tier L exceeded 2,048 MB worker RSS budget: peakRssMb=${String(overallPeakRssMb)} MB`,
      );
    }

    const stageStatsMs = {
      occurrenceMaterialization: computeDistributionStats(
        measuredStageLists.occurrenceMaterialization,
      ),
      itineraryPoolBuild: computeDistributionStats(measuredStageLists.itineraryPoolBuild),
      cohortGeneration: computeDistributionStats(measuredStageLists.cohortGeneration),
      recaptureAllocation: computeDistributionStats(measuredStageLists.recaptureAllocation),
      manifestCreation: computeDistributionStats(measuredStageLists.manifestCreation),
      flightDeparturesAndArrivals: computeDistributionStats(
        measuredStageLists.flightDeparturesAndArrivals,
      ),
      lifecycleAndCommands: computeDistributionStats(measuredStageLists.lifecycleAndCommands),
      accountingClose: computeDistributionStats(measuredStageLists.accountingClose),
      bookingPruning: computeDistributionStats(measuredStageLists.bookingPruning),
      aiPlanning: computeDistributionStats(measuredStageLists.aiPlanning),
    } as const;

    return {
      tier,
      seed,
      workerCount: pool.workerCount,
      warmupSteps,
      measuredSteps,
      coalesceEpochManifests: true,
      pruneCompletedBookings: true,
      fixtureMetrics,
      setupTimingsMs: {
        parallelCatalogAndStaticOdMs,
        fixtureAndInvariantsMs,
      },
      stepWallStatsMs: computeDistributionStats(measuredWallMs),
      stageStatsMs,
      steadyStateCounts: {
        eventsPerWeek: lastEventsPerWeek,
        cohortsPerWeek: lastCohortsPerWeek,
        reachableOdPairs: lastReachableOdPairs,
        bookedPassengersPerWeek: lastBookedPassengers,
        coalescedManifestsPerWeek: lastCoalescedManifests,
        retainedOccurrencesAfterPrune: Object.keys(currentState.occurrences).length,
        retainedBookingsAfterPrune: Object.keys(currentState.bookings).length,
      },
      aiStepSample,
      checkpointSerializeAndHash: {
        stateHash,
        serializeMs,
        sha256HashMs,
        totalMs: round2(serializeMs + sha256HashMs),
      },
      postRunInvariantsOk: invCheck.ok,
      memory: {
        overallPeakRssMb,
        overallPeakHeapUsedMb,
        finalMemory,
        within2048MbBudget: overallPeakRssMb <= 2_048,
      },
    };
  } finally {
    await pool.close();
    cleanupSimulationCaches();
  }
}

async function runTierDbCommitPhase(params: {
  readonly tier: ScaleBenchmarkTierId;
  readonly seed: string;
  readonly workerCount: number;
  readonly databaseUrl?: string;
  readonly verbose: boolean;
}): Promise<{
  readonly pgliteCommit: DbCommitTimingSummary;
  readonly postgresCommit: DbCommitTimingSummary | null;
}> {
  const { tier, seed, workerCount, databaseUrl, verbose } = params;
  cleanupSimulationCaches();
  if (verbose) {
    process.stderr.write(`[Tier ${tier}] Measuring durable DB commitChunk timings...\n`);
  }

  const pool = new SharedMemoryComputePool({ workerCount });
  let fixture: GeneratedScaleBenchmarkFixture;
  let stepRes: AdvanceToResult;
  try {
    const catalogFixture = generateSyntheticScaleCatalog({
      tier,
      seed: `${seed}:catalog`,
    });
    const preparedCat = pool.prepareCatalogAndStaticDemand(catalogFixture, RULES_VERSION);
    fixture = generateScaleBenchmarkFixture({
      tier,
      seed,
      pruneCompletedBookings: true,
      coalesceEpochManifests: true,
      prebuiltCatalog: {
        catalogFixture,
        catalog: preparedCat.catalog,
      },
      verifyInvariants: false,
    });
    stepRes = advanceWeek({
      state: fixture.state,
      catalog: fixture.catalog,
      pruneCompletedBookings: true,
      coalesceEpochManifests: true,
      parallelExecutor: pool,
    });
  } finally {
    await pool.close();
    cleanupSimulationCaches();
  }

  const pgliteCommit = await measureDbChunkCommit({
    driver: 'pglite',
    fixture,
    initialState: fixture.state,
    postStepResult: stepRes,
  });
  const postgresCommit = databaseUrl
    ? await measureDbChunkCommit({
        driver: 'postgres',
        databaseUrl,
        fixture,
        initialState: fixture.state,
        postStepResult: stepRes,
      })
    : null;

  return { pgliteCommit, postgresCommit };
}

async function runConcurrentApiLoadGate(params: {
  readonly computePoolSize: number;
  readonly verbose: boolean;
}): Promise<ConcurrentApiLoadBenchmarkResult> {
  const { computePoolSize, verbose } = params;
  if (verbose) {
    process.stderr.write(
      `\n[API Load Gate] Starting concurrent /api/v1 read benchmark during active Tier-M advance (computePoolSize=${String(computePoolSize)})...\n`,
    );
  }

  const fixture = generateScaleBenchmarkFixture({
    tier: 'M',
    seed: 'm5b-api-load-bench-tier-m',
    pruneCompletedBookings: true,
    coalesceEpochManifests: true,
    verifyInvariants: false,
  });
  const contentHash = hashCatalogBundle(fixture.catalogFixture);

  const persistence = await createPersistence({ driver: 'pglite', pgliteDataDir: 'memory://' });
  const workerClient = new WorldWorkerClient({
    computePoolSize,
    defaultTimeoutMs: 180_000,
  });
  const coordinator = new FencedWorldAdvanceCoordinator({
    repo: persistence.worlds,
    workerClient,
    catalogBundles: [fixture.catalogFixture],
  });
  const app = buildServerApp({
    persistence,
    defaultCatalog: { bundle: fixture.catalogFixture, contentHash },
    coordinator,
  });

  try {
    await persistence.migrate();
    await persistence.worlds.upsertCatalog(fixture.catalogFixture, contentHash);

    const worldStateOwned: WorldState = {
      ...fixture.state,
      ownerId: DEFAULT_LOCAL_ACTOR_ID,
    };

    const created = await createPersistedWorld({
      repo: persistence.worlds,
      input: {
        worldId: worldStateOwned.worldId,
        ownerId: DEFAULT_LOCAL_ACTOR_ID,
        name: worldStateOwned.name,
        seed: worldStateOwned.seed,
        catalogId: fixture.catalogFixture.catalogId,
        catalogVersion: fixture.catalogFixture.version,
        maxPartnersPerAirline: 3,
        difficulty: 'easy',
        pruneCompletedBookings: true,
        coalesceEpochManifests: true,
        airlines: Object.values(worldStateOwned.airlines).map((a) => ({
          id: a.id,
          name: a.name,
          isHuman: a.isHuman,
          homeAirportId: a.homeAirportId,
        })),
      },
      transformInitialState: () => ({
        state: worldStateOwned,
        ledgerEntries: fixture.initialLedgerEntries,
      }),
    });

    const worldId = created.world.id;
    await app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}` });

    const advRes = await app.inject({
      method: 'POST',
      url: `/api/v1/worlds/${worldId}/advance`,
      payload: {
        expectedVersion: 0,
        idempotencyKey: 'bench-m5-api-load-1w',
        targetMinute: MINUTES_PER_WEEK,
      },
    });
    if (advRes.statusCode !== 202) {
      throw new Error(`Expected 202 from POST /advance, got ${String(advRes.statusCode)}`);
    }
    const jobId = AdvanceWorldResponseSchema.parse(advRes.json()).jobId;

    const endpoints = [
      `/api/v1/worlds/${worldId}`,
      `/api/v1/worlds/${worldId}/airports?page=1&pageSize=25`,
      `/api/v1/worlds/${worldId}/routes?scope=public&page=1&pageSize=25`,
      `/api/v1/worlds/${worldId}/reports`,
      `/api/v1/worlds/${worldId}/jobs/${jobId}`,
    ];

    const latenciesMs: number[] = [];
    let errorCount = 0;
    let jobDone = false;

    while (!jobDone) {
      await new Promise<void>((resolve) => setTimeout(resolve, 15));
      const burst = await Promise.all(
        endpoints.map(async (url) => {
          const t0 = performance.now();
          const res = await app.inject({ method: 'GET', url });
          const elapsed = performance.now() - t0;
          return { url, statusCode: res.statusCode, elapsed, body: res.json<unknown>() };
        }),
      );
      for (const item of burst) {
        latenciesMs.push(item.elapsed);
        if (item.statusCode !== 200) {
          errorCount += 1;
        }
        if (item.url.endsWith(`/jobs/${jobId}`) && item.statusCode === 200) {
          const job = GetJobResponseSchema.parse(item.body);
          if (job.status === 'FAILED') {
            throw new Error(`Tier-M advance failed during API load gate: ${JSON.stringify(job.error)}`);
          }
          if (job.status === 'SUCCEEDED') {
            jobDone = true;
          }
        }
      }
    }

    const stats = computeDistributionStats(latenciesMs);
    const sloLimitMs = 250;
    const passedSlo = errorCount === 0 && stats.p95Ms <= sloLimitMs;
    if (!passedSlo) {
      throw new Error(
        `Concurrent /api/v1 read SLO violated: p95=${String(stats.p95Ms)}ms (limit ${String(sloLimitMs)}ms), errors=${String(errorCount)}`,
      );
    }

    return {
      tier: 'M',
      computePoolSize,
      sampleCount: stats.count,
      errorCount,
      p50Ms: stats.p50Ms,
      p95Ms: stats.p95Ms,
      meanMs: stats.meanMs,
      maxMs: stats.maxMs,
      sloLimitMs,
      passedSlo,
    };
  } finally {
    await app.close();
    await persistence.close();
  }
}

function formatMarkdownSummary(report: M5FullBenchmarkSuiteReport): string {
  const lines: string[] = [];
  const env = report.environment;
  lines.push(`# Milestone 5 Scale Benchmark Suite Results`);
  lines.push(
    `- **Hardware:** ${env.cpuModel} (${String(env.logicalCpus)} logical CPUs, ${String(env.totalSystemMemoryGb)} GB RAM)`,
  );
  lines.push(
    `- **Runtime:** Node ${env.nodeVersion} (${env.platform}/${env.arch}) | Workers: ${String(env.workerCount)} | Rules: ${report.rulesVersion}`,
  );
  lines.push('');
  lines.push(
    `| Tier | Airports / Airlines / Services / Fleet | Steps (W+M) | Cold OD Init | Step Mean | Step p50 | Step p95 | Step Max | Peak RSS | PGlite Commit | Hash+Ser | Invariants |`,
  );
  lines.push(`|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|`);
  for (const t of report.tiers) {
    const fm = t.fixtureMetrics;
    lines.push(
      `| **Tier ${t.tier}** | ${String(fm.airportCount)} / ${String(fm.airlineCount)} / ${String(fm.directedServiceCount)} / ${String(fm.fleetCount)} | ${String(t.warmupSteps)}+${String(t.measuredSteps)} | ${String(t.setupTimingsMs.parallelCatalogAndStaticOdMs)} ms | ${String(t.stepWallStatsMs.meanMs)} ms | ${String(t.stepWallStatsMs.p50Ms)} ms | **${String(t.stepWallStatsMs.p95Ms)} ms** | ${String(t.stepWallStatsMs.maxMs)} ms | **${String(t.memory.overallPeakRssMb)} MB** | ${String(t.pgliteCommit.chunkCommitMs)} ms | ${String(t.checkpointSerializeAndHash.totalMs)} ms | \`${String(t.postRunInvariantsOk)}\` |`,
    );
  }
  lines.push('');
  lines.push(`## Per-Stage Mean / p95 Breakdown (ms)`);
  for (const t of report.tiers) {
    lines.push(
      `### Tier ${t.tier} (${String(t.warmupSteps)} warmup + ${String(t.measuredSteps)} measured, coalesced manifests=${String(t.steadyStateCounts.coalescedManifestsPerWeek)}/wk, cohorts=${String(t.steadyStateCounts.cohortsPerWeek)}/wk, booked=${t.steadyStateCounts.bookedPassengersPerWeek}/wk)`,
    );
    const parts: string[] = [];
    for (const stage of ORDERED_SIMULATION_STAGES) {
      const s = t.stageStatsMs[stage];
      if (s.maxMs > 0 || stage === 'recaptureAllocation' || stage === 'manifestCreation') {
        parts.push(`${stage}: mean=${String(s.meanMs)}ms (p95=${String(s.p95Ms)}ms)`);
      }
    }
    lines.push(`- ${parts.join(' | ')}`);
    if (t.aiStepSample) {
      lines.push(
        `- AI-enabled sample (${String(t.aiStepSample.stepsMeasured)} steps, difficulty=easy): stepMean=${String(t.aiStepSample.totalWallMeanMs)}ms | aiPlanningMean=${String(t.aiStepSample.aiPlanningMeanMs)}ms | batchesEnqueued=${String(t.aiStepSample.batchesEnqueuedTotal)}`,
      );
    }
  }
  lines.push('');
  const api = report.concurrentApiLoadGate;
  lines.push(
    `## Concurrent \`/api/v1\` Read Gate Under Active Tier-M Advance: samples=${String(api.sampleCount)}, errors=${String(api.errorCount)}, p50=${String(api.p50Ms)}ms, **p95=${String(api.p95Ms)}ms** (SLO <= ${String(api.sloLimitMs)}ms: \`${String(api.passedSlo)}\`), max=${String(api.maxMs)}ms`,
  );
  return lines.join('\n');
}

interface ParsedM5CliOptions {
  readonly tiers: readonly ScaleBenchmarkTierId[];
  readonly workerCount: number;
  readonly tierLWarmup: number;
  readonly tierLMeasured: number;
  readonly minOdWeeklyDemandThreshold: number;
  readonly includeAiSample: boolean;
  readonly skipApiGate: boolean;
  readonly jsonOutPath: string | null;
  readonly jsonStdout: boolean;
}

function parseM5CliArgs(argv: readonly string[]): ParsedM5CliOptions {
  const defaultWorkers = Math.min(4, Math.max(2, os.cpus().length));
  let tierArg = 'ALL';
  let workerCount = defaultWorkers;
  let tierLWarmup = 2;
  let tierLMeasured = 5;
  let minOdWeeklyDemandThreshold = 0;
  let includeAiSample = true;
  let skipApiGate = false;
  let jsonOutPath: string | null = null;
  let jsonStdout = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--tier' && next) {
      tierArg = next.toUpperCase();
      i += 1;
    } else if (arg === '--workers' && next) {
      workerCount = Math.max(1, Number.parseInt(next, 10));
      i += 1;
    } else if (arg === '--min-od-demand' && next) {
      minOdWeeklyDemandThreshold = Math.max(0, Number.parseInt(next, 10));
      i += 1;
    } else if (arg === '--full-30-l') {
      tierLWarmup = 5;
      tierLMeasured = 30;
    } else if (arg === '--tier-l-warmup' && next) {
      tierLWarmup = Math.max(0, Number.parseInt(next, 10));
      i += 1;
    } else if (arg === '--tier-l-steps' && next) {
      tierLMeasured = Math.max(1, Number.parseInt(next, 10));
      i += 1;
    } else if (arg === '--no-ai-sample') {
      includeAiSample = false;
    } else if (arg === '--skip-api-gate') {
      skipApiGate = true;
    } else if (arg === '--out' && next) {
      jsonOutPath = next;
      i += 1;
    } else if (arg === '--json') {
      jsonStdout = true;
    }
  }

  const tiers: readonly ScaleBenchmarkTierId[] =
    tierArg === 'S' || tierArg === 'M' || tierArg === 'L' ? [tierArg] : ['S', 'M', 'L'];

  return {
    tiers,
    workerCount,
    tierLWarmup,
    tierLMeasured,
    minOdWeeklyDemandThreshold,
    includeAiSample,
    skipApiGate,
    jsonOutPath,
    jsonStdout,
  };
}

export async function runM5BenchmarkSuite(
  cli: ParsedM5CliOptions,
): Promise<M5FullBenchmarkSuiteReport> {
  const verbose = !cli.jsonStdout;
  const databaseUrl = process.env.DATABASE_URL;

  try {
    // Phase 1: Pure worker simulation + SharedMemoryComputePool + serialization/hash/invariants
    // (executed before in-process host PGlite WASM spin-up so worker RSS is measured uncontaminated).
    const simOutputs: TierSimPhaseOutput[] = [];
    for (const tier of cli.tiers) {
      const warmupSteps = tier === 'L' ? cli.tierLWarmup : 5;
      const measuredSteps = tier === 'L' ? cli.tierLMeasured : 30;
      const aiSampleSteps =
        !cli.includeAiSample ? 0 : tier === 'S' ? 2 : tier === 'M' ? 1 : 0;

      const simOut = await runTierSimulationPhase({
        tier,
        warmupSteps,
        measuredSteps,
        aiSampleSteps,
        workerCount: cli.workerCount,
        minOdWeeklyDemandThreshold: cli.minOdWeeklyDemandThreshold,
        verbose,
      });
      simOutputs.push(simOut);
    }

    // Phase 2: Durable database commitChunk timings per tier (PGlite + optional PostgreSQL).
    const tierResults: TierM5SuiteResult[] = [];
    for (const simOut of simOutputs) {
      const dbOut = await runTierDbCommitPhase({
        tier: simOut.tier,
        seed: simOut.seed,
        workerCount: cli.workerCount,
        ...(databaseUrl ? { databaseUrl } : {}),
        verbose,
      });
      tierResults.push({
        ...simOut,
        pgliteCommit: dbOut.pgliteCommit,
        postgresCommit: dbOut.postgresCommit,
      });
    }

    // Phase 3: Concurrent /api/v1 read responsiveness gate (p95 <= 250ms) during active Tier-M advance.
    const concurrentApiLoadGate: ConcurrentApiLoadBenchmarkResult = cli.skipApiGate
      ? {
          tier: 'M',
          computePoolSize: 4,
          sampleCount: 0,
          errorCount: 0,
          p50Ms: 0,
          p95Ms: 0,
          meanMs: 0,
          maxMs: 0,
          sloLimitMs: 250,
          passedSlo: true,
        }
      : await runConcurrentApiLoadGate({
          computePoolSize: Math.min(4, cli.workerCount),
          verbose,
        });

    const cpus = os.cpus();
    const report: M5FullBenchmarkSuiteReport = {
      generatedAtIso: new Date().toISOString(),
      rulesVersion: RULES_VERSION,
      environment: {
        nodeVersion: process.version,
        platform: process.platform,
        arch: process.arch,
        cpuModel: cpus[0]?.model.trim() ?? 'unknown',
        logicalCpus: cpus.length,
        totalSystemMemoryGb: round2(os.totalmem() / (1024 * 1024 * 1024)),
        workerCount: cli.workerCount,
        postgresConfigured: Boolean(databaseUrl),
      },
      tiers: tierResults,
      concurrentApiLoadGate,
    };

    if (cli.jsonOutPath) {
      await fs.writeFile(cli.jsonOutPath, JSON.stringify(report, null, 2), 'utf8');
    }

    return report;
  } finally {
    cleanupSimulationCaches();
  }
}

const invokedPath = process.argv[1];
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
  const cli = parseM5CliArgs(process.argv.slice(2));
  runM5BenchmarkSuite(cli)
    .then((report) => {
      if (cli.jsonStdout) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        process.stdout.write(`\n${formatMarkdownSummary(report)}\n`);
      }
    })
    .catch((err: unknown) => {
      process.stderr.write(
        `bench:m5 failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
      );
      process.exitCode = 1;
    });
}
