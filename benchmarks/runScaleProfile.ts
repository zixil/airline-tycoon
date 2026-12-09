import os from 'node:os';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { createWorldAiPlanningHook } from '@airline-tycoon/ai';
import {
  advanceWeek,
  computeWorldStateHash,
  getStaticCatalogOdDemandTable,
  validateWorldStateInvariants,
  type EpochBookingSummary,
  type SimulationProfileStage,
} from '@airline-tycoon/simulation';
import {
  generateScaleBenchmarkFixture,
  type ScaleBenchmarkTierId,
} from './fixtures/scaleGenerator.js';
import {
  ORDERED_SIMULATION_STAGES,
  createWallClockStageProfiler,
  sampleProcessMemoryMb,
  type MemorySnapshotMb,
} from './profiler/stageProfiler.js';

export interface SingleWeekBenchmarkProfile {
  readonly weekIndex: number;
  readonly wallTotalMs: number;
  readonly stageMs: Readonly<Record<SimulationProfileStage, number>>;
  readonly counters: Readonly<Record<string, number>>;
  readonly eventsProcessed: number;
  readonly retainedOccurrences: number;
  readonly retainedBookings: number;
  readonly cumulativeTicketRevenueCents: string;
  readonly bookingSummary: {
    readonly totalPotentialDemand: string;
    readonly bookedPassengers: string;
    readonly initialOutside: string;
    readonly unreachable: string;
    readonly recaptureAbandonment: string;
    readonly capacityUnserved: string;
    readonly cohortCount: number;
  } | null;
  readonly memoryAfterWeek: MemorySnapshotMb;
  readonly peakRssMb: number;
}

export interface TierBenchmarkReport {
  readonly tier: ScaleBenchmarkTierId;
  readonly seed: string;
  readonly weeksSimulated: number;
  readonly aiEnabled: boolean;
  readonly pruneCompletedBookings: boolean;
  readonly coalesceEpochManifests: boolean;
  readonly minOdWeeklyDemandThreshold: number;
  readonly environment: {
    readonly nodeVersion: string;
    readonly platform: string;
    readonly arch: string;
    readonly cpuModel: string;
    readonly logicalCpus: number;
    readonly totalSystemMemoryGb: number;
  };
  readonly fixtureMetrics: {
    readonly airportCount: number;
    readonly airlineCount: number;
    readonly fleetCount: number;
    readonly directedServiceCount: number;
    readonly throughServiceCount: number;
    readonly partnershipCount: number;
    readonly weeklyRotationCount: number;
    readonly materializedOccurrenceCount: number;
  };
  readonly setupTimingsMs: {
    readonly fixtureAndInvariantInitMs: number;
    readonly staticOdDemandTableInitMs: number;
  };
  readonly weeks: readonly SingleWeekBenchmarkProfile[];
  readonly checkpointHash: {
    readonly stateHash: string;
    readonly serializeAndHashMs: number;
  };
  readonly postRunInvariantsOk: boolean;
  readonly overallPeakRssMb: number;
  readonly finalMemory: MemorySnapshotMb;
}

export interface RunTierProfileOptions {
  readonly tier: ScaleBenchmarkTierId;
  readonly weeks?: number;
  readonly enableAi?: boolean;
  readonly pruneCompletedBookings?: boolean;
  readonly coalesceEpochManifests?: boolean;
  readonly minOdWeeklyDemandThreshold?: number;
  readonly verifyInvariants?: boolean;
  readonly seed?: string;
  readonly verboseProgress?: boolean;
}

function roundMs(ms: number): number {
  return Math.round(ms * 100) / 100;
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

export function runSingleTierProfile(options: RunTierProfileOptions): TierBenchmarkReport {
  const weeks = options.weeks ?? 2;
  const enableAi = options.enableAi ?? false;
  const pruneCompletedBookings = options.pruneCompletedBookings ?? true;
  const coalesceEpochManifests = options.coalesceEpochManifests ?? true;
  const minOdWeeklyDemandThreshold = options.minOdWeeklyDemandThreshold ?? 0;
  const verifyInvariants = options.verifyInvariants ?? true;
  const verbose = options.verboseProgress ?? false;
  const seed = options.seed ?? `m5-scale-world-${options.tier}-v1`;

  let overallPeakRssMb = sampleProcessMemoryMb().rssMb;
  const recordMemPeak = (mem: MemorySnapshotMb): void => {
    if (mem.rssMb > overallPeakRssMb) {
      overallPeakRssMb = mem.rssMb;
    }
  };

  if (verbose) {
    process.stderr.write(`[Tier ${options.tier}] Building fixture...\n`);
  }
  const tFixture0 = performance.now();
  const fixture = generateScaleBenchmarkFixture({
    tier: options.tier,
    seed,
    pruneCompletedBookings,
    coalesceEpochManifests,
    verifyInvariants,
  });
  const fixtureAndInvariantInitMs = roundMs(performance.now() - tFixture0);
  recordMemPeak(sampleProcessMemoryMb());
  if (verbose) {
    process.stderr.write(
      `[Tier ${options.tier}] Fixture ready in ${String(fixtureAndInvariantInitMs)}ms (services=${String(fixture.metrics.directedServiceCount)}, fleet=${String(fixture.metrics.fleetCount)}, RSS=${String(sampleProcessMemoryMb().rssMb)}MB)\n`,
    );
  }

  const tOd0 = performance.now();
  getStaticCatalogOdDemandTable(fixture.catalog, fixture.state.rulesVersion);
  const staticOdDemandTableInitMs = roundMs(performance.now() - tOd0);
  recordMemPeak(sampleProcessMemoryMb());
  if (verbose) {
    process.stderr.write(
      `[Tier ${options.tier}] Static OD demand table ready in ${String(staticOdDemandTableInitMs)}ms (RSS=${String(sampleProcessMemoryMb().rssMb)}MB)\n`,
    );
  }

  const aiHook = enableAi ? createWorldAiPlanningHook({ difficulty: 'easy' }) : undefined;
  let currentState = fixture.state;
  const weekProfiles: SingleWeekBenchmarkProfile[] = [];

  for (let w = 0; w < weeks; w += 1) {
    const profiler = createWallClockStageProfiler();
    const tWeek0 = performance.now();
    const res = advanceWeek({
      state: currentState,
      catalog: fixture.catalog,
      pruneCompletedBookings,
      coalesceEpochManifests,
      minOdWeeklyDemandThreshold,
      profiler,
      ...(aiHook ? { aiPlanningHook: aiHook } : {}),
    });
    const wallTotalMs = roundMs(performance.now() - tWeek0);
    currentState = res.state;

    const snap = profiler.snapshot();
    recordMemPeak(snap.latestMemory);
    if (snap.peakRssMb > overallPeakRssMb) {
      overallPeakRssMb = snap.peakRssMb;
    }

    const summary = res.bookingSummaries[0] ?? null;
    if (summary) {
      verifyFiveBucketConservation(summary);
    }

    let cumulativeTicketRevenue = 0n;
    for (const airline of Object.values(currentState.airlines)) {
      cumulativeTicketRevenue += airline.ledger.ticket_revenue;
    }

    weekProfiles.push({
      weekIndex: w,
      wallTotalMs,
      stageMs: snap.stageMs,
      counters: snap.counters,
      eventsProcessed: res.eventsProcessed,
      retainedOccurrences: Object.keys(currentState.occurrences).length,
      retainedBookings: Object.keys(currentState.bookings).length,
      cumulativeTicketRevenueCents: cumulativeTicketRevenue.toString(),
      bookingSummary: summary
        ? {
            totalPotentialDemand: summary.totals.potentialDemand.toString(),
            bookedPassengers: summary.totals.booked.toString(),
            initialOutside: summary.totals.initialOutside.toString(),
            unreachable: summary.totals.unreachable.toString(),
            recaptureAbandonment: summary.totals.recaptureAbandonment.toString(),
            capacityUnserved: summary.totals.capacityUnserved.toString(),
            cohortCount: summary.generatedCohortCount,
          }
        : null,
      memoryAfterWeek: snap.latestMemory,
      peakRssMb: snap.peakRssMb,
    });
  }

  const tHash0 = performance.now();
  const stateHash = computeWorldStateHash(currentState);
  const serializeAndHashMs = roundMs(performance.now() - tHash0);
  const finalMemory = sampleProcessMemoryMb();
  recordMemPeak(finalMemory);

  let postRunInvariantsOk = true;
  if (verifyInvariants) {
    const postCheck = validateWorldStateInvariants({
      state: currentState,
      catalog: fixture.catalog,
    });
    if (!postCheck.ok) {
      throw new Error(
        `Post-run Tier ${options.tier} invariant violation (${postCheck.violation.category}): ${postCheck.violation.message}`,
      );
    }
    postRunInvariantsOk = postCheck.ok;
  }

  const cpus = os.cpus();
  return {
    tier: options.tier,
    seed,
    weeksSimulated: weeks,
    aiEnabled: enableAi,
    pruneCompletedBookings,
    coalesceEpochManifests,
    minOdWeeklyDemandThreshold,
    environment: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      cpuModel: cpus[0]?.model.trim() ?? 'unknown',
      logicalCpus: cpus.length,
      totalSystemMemoryGb: Math.round((os.totalmem() / (1024 * 1024 * 1024)) * 100) / 100,
    },
    fixtureMetrics: fixture.metrics,
    setupTimingsMs: {
      fixtureAndInvariantInitMs,
      staticOdDemandTableInitMs,
    },
    weeks: weekProfiles,
    checkpointHash: {
      stateHash,
      serializeAndHashMs,
    },
    postRunInvariantsOk,
    overallPeakRssMb,
    finalMemory,
  };
}

function formatTierSummaryText(report: TierBenchmarkReport): string {
  const lines: string[] = [];
  const fm = report.fixtureMetrics;
  lines.push(
    `\n=== Tier ${report.tier}: ${String(fm.airportCount)} airports | ${String(fm.airlineCount)} airlines | ${String(fm.directedServiceCount)} services | ${String(fm.throughServiceCount)} through | ${String(fm.partnershipCount)} partnerships | ${String(fm.fleetCount)} aircraft ===`,
  );
  lines.push(
    `Env: ${report.environment.cpuModel} (${String(report.environment.logicalCpus)} logical CPUs, ${String(report.environment.totalSystemMemoryGb)} GB RAM) | Node ${report.environment.nodeVersion} (${report.environment.platform}/${report.environment.arch})`,
  );
  lines.push(
    `Setup: fixture+invariants=${String(report.setupTimingsMs.fixtureAndInvariantInitMs)}ms | staticOdTable=${String(report.setupTimingsMs.staticOdDemandTableInitMs)}ms | pruneCompleted=${String(report.pruneCompletedBookings)} | coalesce=${String(report.coalesceEpochManifests)} | minOdThreshold=${String(report.minOdWeeklyDemandThreshold)} | ai=${String(report.aiEnabled)}`,
  );

  for (const w of report.weeks) {
    lines.push(
      `  Week ${String(w.weekIndex)}: total=${String(w.wallTotalMs)}ms | events=${String(w.eventsProcessed)} | cohorts=${String(w.bookingSummary?.cohortCount ?? 0)} | booked=${w.bookingSummary?.bookedPassengers ?? '0'} | ticketRevCents=${w.cumulativeTicketRevenueCents} | retainedOcc=${String(w.retainedOccurrences)} | retainedBkg=${String(w.retainedBookings)} | RSS=${String(w.memoryAfterWeek.rssMb)}MB (heap=${String(w.memoryAfterWeek.heapUsedMb)}MB)`,
    );
    const stageParts: string[] = [];
    for (const stage of ORDERED_SIMULATION_STAGES) {
      const val = w.stageMs[stage];
      if (val > 0 || stage === 'itineraryPoolBuild' || stage === 'recaptureAllocation') {
        stageParts.push(`${stage}=${String(val)}ms`);
      }
    }
    lines.push(`    Stages: ${stageParts.join(' | ')}`);
    const counterParts = Object.entries(w.counters).map(([k, v]) => `${k}=${String(v)}`);
    if (counterParts.length > 0) {
      lines.push(`    Counters: ${counterParts.join(' | ')}`);
    }
  }

  lines.push(
    `Checkpoint SHA-256: ${report.checkpointHash.stateHash.slice(0, 16)}... in ${String(report.checkpointHash.serializeAndHashMs)}ms | Post-Invariants=${String(report.postRunInvariantsOk)} | Overall Peak RSS=${String(report.overallPeakRssMb)} MB (<= 2048 MB budget: ${String(report.overallPeakRssMb <= 2048)})`,
  );
  return lines.join('\n');
}

function parseCliArgs(argv: readonly string[]): {
  readonly tiers: readonly ScaleBenchmarkTierId[];
  readonly weeks: number;
  readonly enableAi: boolean;
  readonly pruneCompletedBookings: boolean;
  readonly coalesceEpochManifests: boolean;
  readonly minOdWeeklyDemandThreshold: number;
  readonly jsonOutput: boolean;
} {
  let tierArg = 'all';
  let weeks = 2;
  let enableAi = false;
  let pruneCompletedBookings = true;
  let coalesceEpochManifests = true;
  let minOdWeeklyDemandThreshold = 0;
  let jsonOutput = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--tier' && next) {
      tierArg = next.toUpperCase();
      i += 1;
    } else if (arg === '--weeks' && next) {
      weeks = Math.max(1, Number.parseInt(next, 10));
      i += 1;
    } else if (arg === '--ai') {
      enableAi = next !== 'false';
      if (next === 'true' || next === 'false') i += 1;
    } else if (arg === '--no-prune') {
      pruneCompletedBookings = false;
    } else if (arg === '--no-coalesce') {
      coalesceEpochManifests = false;
    } else if (arg === '--min-demand' && next) {
      minOdWeeklyDemandThreshold = Math.max(0, Number.parseInt(next, 10));
      i += 1;
    } else if (arg === '--json') {
      jsonOutput = true;
    }
  }

  let tiers: readonly ScaleBenchmarkTierId[];
  if (tierArg === 'S' || tierArg === 'M' || tierArg === 'L') {
    tiers = [tierArg];
  } else {
    tiers = ['S', 'M', 'L'];
  }

  return {
    tiers,
    weeks,
    enableAi,
    pruneCompletedBookings,
    coalesceEpochManifests,
    minOdWeeklyDemandThreshold,
    jsonOutput,
  };
}

const invokedPath = process.argv[1];
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
  const cli = parseCliArgs(process.argv.slice(2));
  const reports: TierBenchmarkReport[] = [];
  for (const tier of cli.tiers) {
    const report = runSingleTierProfile({
      tier,
      weeks: cli.weeks,
      enableAi: cli.enableAi,
      pruneCompletedBookings: cli.pruneCompletedBookings,
      coalesceEpochManifests: cli.coalesceEpochManifests,
      minOdWeeklyDemandThreshold: cli.minOdWeeklyDemandThreshold,
      verboseProgress: !cli.jsonOutput,
    });
    reports.push(report);
    if (!cli.jsonOutput) {
      process.stdout.write(`${formatTierSummaryText(report)}\n`);
    }
  }
  if (cli.jsonOutput) {
    process.stdout.write(`${JSON.stringify(reports, null, 2)}\n`);
  }
}
