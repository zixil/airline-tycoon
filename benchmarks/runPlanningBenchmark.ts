import fs from 'node:fs';
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import {
  MINUTES_PER_WEEK,
  asBatchId,
  asCommandId,
  asRevisionId,
  asRotationId,
  asServiceId,
  asSimMinute,
  type AircraftTypeFixture,
  type AirportFixture,
  type BatchId,
  type CommandBatch,
  type WorldId,
} from '@airline-tycoon/shared';
import {
  createPersistence,
  loadCatalogFixture,
  resolveMvp100CatalogFixturePath,
  resolveRealIata5000CatalogFixturePath,
  type LoadedCatalogFixture,
} from '@airline-tycoon/database';
import {
  createCatalogIndex,
  validateAirportAircraftCompatibility,
  validatePhysicalLegFeasibility,
  type CatalogIndex,
} from '@airline-tycoon/simulation';
import {
  PLAYER_AIRLINE_ID,
  buildServerApp,
  getServerWorldService,
} from '@airline-tycoon/server';
import { sampleProcessMemoryMb } from './profiler/stageProfiler.js';

export const DEFAULT_PLANNING_DEPTHS = [1, 10, 25, 50, 100] as const;

export interface DepthPlanningProfile {
  readonly depth: number;
  readonly appendCumulativeMs: number;
  readonly appendStepP50Ms: number;
  readonly appendStepP95Ms: number;
  readonly appendNthStepMs: number;
  readonly midQueueAmendIndex: number;
  readonly midQueueAmendP50Ms: number;
  readonly midQueueAmendP95Ms: number;
  readonly forecastReplaceP50Ms: number;
  readonly forecastReplaceP95Ms: number;
  readonly planProjectionColdMissP50Ms: number;
  readonly planProjectionColdMissP95Ms: number;
  readonly planProjectionWarmHitP50Ms: number;
  readonly planProjectionWarmHitP95Ms: number;
  readonly midQueueCancelMs: number;
  readonly peakRssMb: number;
}

export interface CatalogPlanningBenchmarkReport {
  readonly catalogId: string;
  readonly airportCount: number;
  readonly aircraftTypeCount: number;
  readonly selectedHomeIata: string;
  readonly selectedAircraftModel: string;
  readonly candidateDestinationCount: number;
  readonly depths: readonly DepthPlanningProfile[];
}

export interface PlanningBenchmarkSuiteReport {
  readonly benchmark: 'adr-0012-same-turn-planning';
  readonly environment: {
    readonly nodeVersion: string;
    readonly platform: string;
    readonly arch: string;
    readonly cpuModel: string;
    readonly logicalCpus: number;
    readonly totalSystemMemoryGb: number;
  };
  readonly catalogs: readonly CatalogPlanningBenchmarkReport[];
}

function roundMs(ms: number): number {
  return Math.round(ms * 1000) / 1000;
}

function computePercentile(samples: readonly number[], percentile: number): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((percentile / 100) * sorted.length) - 1),
  );
  return roundMs(sorted[rank] ?? 0);
}

interface CandidateRouteTarget {
  readonly destination: AirportFixture;
  readonly blockMinutes: number;
}

interface SelectedPlanningRig {
  readonly homeAirport: AirportFixture;
  readonly aircraftType: AircraftTypeFixture;
  readonly targets: readonly CandidateRouteTarget[];
}

function selectDeterministicPlanningRig(catalog: CatalogIndex): SelectedPlanningRig {
  // Prefer high-capacity hubs sorted deterministically so 100 aircraft x 2 weekly round-trips never hit slot limits.
  const hubCandidates = [...catalog.sortedAirports]
    .filter(
      (a) =>
        a.runwayCount > 0 &&
        a.movementsPerHour >= 24 &&
        a.movementsPer15Minutes >= 6 &&
        a.longestRunwayMeters >= 2_400,
    )
    .sort((a, b) => {
      if (b.movementsPerHour !== a.movementsPerHour) {
        return b.movementsPerHour - a.movementsPerHour;
      }
      return a.id.localeCompare(b.id);
    });

  // Prefer medium-capacity narrowbodies (100-220 seats, turnaround <= 60 min).
  const allAircraftTypes = [...catalog.aircraftTypes.values()];
  const aircraftCandidates = allAircraftTypes
    .filter((ac) => ac.turnaroundMinutes <= 60 && ac.economySeats >= 70 && ac.economySeats <= 240)
    .sort((a, b) => {
      const diff = BigInt(a.purchasePriceCents) - BigInt(b.purchasePriceCents);
      if (diff !== 0n) return diff < 0n ? -1 : 1;
      return a.id.localeCompare(b.id);
    });

  const fallbackAircraft = [...allAircraftTypes].sort(
    (a, b) => a.turnaroundMinutes - b.turnaroundMinutes || a.id.localeCompare(b.id),
  );
  const orderedAircraft =
    aircraftCandidates.length > 0 ? aircraftCandidates : fallbackAircraft;

  for (const homeAirport of hubCandidates.slice(0, 12)) {
    for (const aircraftType of orderedAircraft) {
      if (validateAirportAircraftCompatibility(homeAirport, aircraftType) !== null) {
        continue;
      }
      const targets: CandidateRouteTarget[] = [];
      for (const dest of catalog.sortedAirports) {
        if (dest.id === homeAirport.id) continue;
        if (dest.movementsPerHour < 16 || dest.movementsPer15Minutes < 4) continue;
        const outLeg = validatePhysicalLegFeasibility({
          catalog,
          originId: homeAirport.id,
          destinationId: dest.id,
          aircraftType,
        });
        if (!outLeg.ok || Number(outLeg.value.blockMinutes) > 180) continue;
        const retLeg = validatePhysicalLegFeasibility({
          catalog,
          originId: dest.id,
          destinationId: homeAirport.id,
          aircraftType,
        });
        if (!retLeg.ok || Number(retLeg.value.blockMinutes) > 180) continue;
        targets.push({
          destination: dest,
          blockMinutes: Math.max(
            Number(outLeg.value.blockMinutes),
            Number(retLeg.value.blockMinutes),
          ),
        });
        if (targets.length >= 25) {
          break;
        }
      }
      if (targets.length >= 12) {
        return { homeAirport, aircraftType, targets };
      }
    }
  }

  throw new Error(`Unable to build deterministic planning benchmark rig for catalog`);
}

function buildPlanBatchForSlot(params: {
  readonly worldId: WorldId;
  readonly expectedVersion: number;
  readonly rig: SelectedPlanningRig;
  readonly slotIndex: number; // 0-based (0..99)
  readonly batchIdOverride?: BatchId;
  readonly commandRevisionTag?: string;
  readonly fareOffsetCents?: number;
  readonly depShiftMinutes?: number;
}): CommandBatch {
  const {
    worldId,
    expectedVersion,
    rig,
    slotIndex,
    batchIdOverride,
    commandRevisionTag = 'r1',
    fareOffsetCents = 0,
    depShiftMinutes = 0,
  } = params;
  const target = rig.targets[slotIndex % rig.targets.length];
  if (!target) {
    throw new Error(`Missing target for slot ${String(slotIndex)}`);
  }

  const planNum = slotIndex + 1;
  const batchId = batchIdOverride ?? asBatchId(`plan-bench-${String(planNum).padStart(3, '0')}`);
  const cmdPrefix = `${batchId}-${commandRevisionTag}`;
  const batchRef = `jet-bench-${String(planNum).padStart(3, '0')}`;
  const outSvcId = asServiceId(`SVC_BENCH_${String(planNum).padStart(3, '0')}_OUT`);
  const retSvcId = asServiceId(`SVC_BENCH_${String(planNum).padStart(3, '0')}_RET`);

  // Spread 100 plans across 160 distinct weekly hour slots using coprime step 97 (gcd(97, 160) = 1).
  // Two round-trip rotations spaced 5,040 minutes apart leave > 4,400 minutes of contiguous base maintenance.
  const turnaround = Math.max(rig.aircraftType.turnaroundMinutes, 60);
  const dep1 = (((slotIndex * 97) % 160) * 60 + depShiftMinutes) % MINUTES_PER_WEEK;
  const dep2 = (dep1 + 5_040) % MINUTES_PER_WEEK;

  const fareCents = 24_000 + (slotIndex % 10) * 1_500 + fareOffsetCents;

  return {
    id: batchId,
    commands: [
      {
        id: asCommandId(`${cmdPrefix}-buy`),
        worldId,
        airlineId: PLAYER_AIRLINE_ID,
        expectedVersion,
        command: {
          kind: 'BuyAircraft',
          ref: batchRef,
          typeId: rig.aircraftType.id,
          baseId: rig.homeAirport.id,
        },
      },
      {
        id: asCommandId(`${cmdPrefix}-svc-out`),
        worldId,
        airlineId: PLAYER_AIRLINE_ID,
        expectedVersion,
        command: {
          kind: 'UpsertService',
          serviceId: outSvcId,
          originId: rig.homeAirport.id,
          destinationId: target.destination.id,
          fareCents,
        },
      },
      {
        id: asCommandId(`${cmdPrefix}-svc-ret`),
        worldId,
        airlineId: PLAYER_AIRLINE_ID,
        expectedVersion,
        command: {
          kind: 'UpsertService',
          serviceId: retSvcId,
          originId: target.destination.id,
          destinationId: rig.homeAirport.id,
          fareCents,
        },
      },
      {
        id: asCommandId(`${cmdPrefix}-sched`),
        worldId,
        airlineId: PLAYER_AIRLINE_ID,
        expectedVersion,
        command: {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef },
          revision: {
            revisionId: asRevisionId(`rev-${cmdPrefix}`),
            effectiveFromMinute: asSimMinute(0),
            rotations: [
              {
                rotationId: asRotationId(`rot-${cmdPrefix}-1`),
                aircraft: { batchRef },
                departureMinuteOfWeek: dep1,
                legs: [
                  {
                    legId: 'L1',
                    serviceId: outSvcId,
                    dwellAfterArrivalMinutes: turnaround,
                  },
                  {
                    legId: 'L2',
                    serviceId: retSvcId,
                    dwellAfterArrivalMinutes: turnaround,
                  },
                ],
              },
              {
                rotationId: asRotationId(`rot-${cmdPrefix}-2`),
                aircraft: { batchRef },
                departureMinuteOfWeek: dep2,
                legs: [
                  {
                    legId: 'L1',
                    serviceId: outSvcId,
                    dwellAfterArrivalMinutes: turnaround,
                  },
                  {
                    legId: 'L2',
                    serviceId: retSvcId,
                    dwellAfterArrivalMinutes: turnaround,
                  },
                ],
              },
            ],
          },
        },
      },
    ],
  };
}

async function profileDepthForCatalog(
  loadedFixture: LoadedCatalogFixture,
  rig: SelectedPlanningRig,
  depth: number,
): Promise<DepthPlanningProfile> {
  if (typeof globalThis.gc === 'function') {
    globalThis.gc();
  }

  let peakRssMb = sampleProcessMemoryMb().rssMb;
  const recordMem = () => {
    const rss = sampleProcessMemoryMb().rssMb;
    if (rss > peakRssMb) {
      peakRssMb = rss;
    }
  };

  const persistence = await createPersistence({
    driver: 'pglite',
    pgliteDataDir: 'memory://',
  });
  await persistence.migrate();
  const app = buildServerApp({
    persistence,
    defaultCatalog: loadedFixture,
  });
  const worldService = getServerWorldService(app);
  if (!worldService) {
    throw new Error('WorldService missing on benchmark server app');
  }

  try {
    const created = await worldService.createWorld({
      seed: `adr0012-bench-seed-n${String(depth)}`,
      name: `Planning Bench N=${String(depth)}`,
      airlineName: 'Bench Carrier',
      homeAirportId: rig.homeAirport.id,
      difficulty: 'normal',
      maxPartnersPerAirline: 3,
      startingCashCents: '9000000000000', // $90B so N=100 aircraft purchases never hit cash limits
      autosaveEnabled: false,
      clockMode: 'weekly',
    });
    const worldId = created.worldId;
    const stateVersion = created.stateVersion;
    let queueRevision = created.planQueueRevision ?? 0;

    // Warm catalog index & OD table once before timed planning calls.
    await worldService.getPlanProjection(worldId);

    // 1. Sequential append 1..depth
    const appendStepsMs: number[] = [];
    const batchIds: BatchId[] = [];
    const planRevisions = new Map<BatchId, number>();

    const tAppendStart = performance.now();
    for (let i = 0; i < depth; i += 1) {
      const batch = buildPlanBatchForSlot({
        worldId,
        expectedVersion: stateVersion,
        rig,
        slotIndex: i,
      });
      const t0 = performance.now();
      const res = await worldService.submitCommandBatch(worldId, {
        batch,
        expectedQueueRevision: queueRevision,
        label: `Bench Plan #${String(i + 1)}`,
      });
      const dt = performance.now() - t0;
      appendStepsMs.push(dt);
      batchIds.push(res.batchId);
      queueRevision = res.planQueueRevision ?? queueRevision;
      planRevisions.set(res.batchId, res.planRevision ?? 1);
    }
    const appendCumulativeMs = roundMs(performance.now() - tAppendStart);
    recordMem();

    // 2. Mid-queue amend at k = floor(depth / 2) (1-based index -> 0-based midIdx)
    const midOneBased = Math.max(1, Math.floor(depth / 2));
    const midIdx = midOneBased - 1;
    const midBatchId = batchIds[midIdx];
    if (!midBatchId) {
      throw new Error(`Missing midBatchId at index ${String(midIdx)}`);
    }

    const amendSamplesMs: number[] = [];
    for (let iter = 0; iter < 5; iter += 1) {
      const currentPlanRev = planRevisions.get(midBatchId) ?? 1;
      const amendedBatch = buildPlanBatchForSlot({
        worldId,
        expectedVersion: stateVersion,
        rig,
        slotIndex: midIdx,
        batchIdOverride: midBatchId,
        commandRevisionTag: `amend${String(iter + 1)}`,
        fareOffsetCents: (iter + 1) * 500,
        depShiftMinutes: iter % 2 === 0 ? 5 : 0,
      });
      const t0 = performance.now();
      const res = await worldService.amendCommandBatch(worldId, midBatchId, {
        expectedWorldVersion: stateVersion,
        expectedQueueRevision: queueRevision,
        expectedPlanRevision: currentPlanRev,
        label: `Amended Plan #${String(midOneBased)}`,
        batch: amendedBatch,
      });
      amendSamplesMs.push(performance.now() - t0);
      queueRevision = res.planQueueRevision;
      planRevisions.set(midBatchId, res.planRevision);
    }
    recordMem();

    // 3. POST /forecast with replaceBatchId at depth N
    const forecastSamplesMs: number[] = [];
    for (let iter = 0; iter < 3; iter += 1) {
      const draftBatch = buildPlanBatchForSlot({
        worldId,
        expectedVersion: stateVersion,
        rig,
        slotIndex: midIdx,
        batchIdOverride: midBatchId,
        commandRevisionTag: `fcast${String(iter + 1)}`,
        fareOffsetCents: 1_200 + iter * 300,
      });
      const t0 = performance.now();
      const forecast = await worldService.forecastBatch(worldId, draftBatch, {
        replaceBatchId: midBatchId,
        expectedQueueRevision: queueRevision,
      });
      forecastSamplesMs.push(performance.now() - t0);
      if (!forecast.valid) {
        throw new Error(
          `Forecast unexpectedly invalid at depth ${String(depth)}: ${JSON.stringify(forecast.conflicts)}`,
        );
      }
    }
    recordMem();

    // 4. GET /plan-projection: Cold Miss vs. Warm Hit
    const coldSamplesMs: number[] = [];
    for (let iter = 0; iter < 5; iter += 1) {
      worldService.invalidatePlanProjectionCache(worldId);
      const t0 = performance.now();
      const proj = await worldService.getPlanProjection(worldId);
      coldSamplesMs.push(performance.now() - t0);
      if (proj.pendingPlans.length !== depth) {
        throw new Error(`Expected ${String(depth)} pending plans in projection`);
      }
    }

    const warmSamplesMs: number[] = [];
    for (let iter = 0; iter < 20; iter += 1) {
      const t0 = performance.now();
      const proj = await worldService.getPlanProjection(worldId);
      warmSamplesMs.push(performance.now() - t0);
      if (proj.pendingPlans.length !== depth) {
        throw new Error(`Expected ${String(depth)} pending plans in cached projection`);
      }
    }
    recordMem();

    // 5. Mid-queue cancel at k
    const cancelPlanRev = planRevisions.get(midBatchId) ?? 1;
    const tCancel0 = performance.now();
    const cancelRes = await worldService.cancelCommandBatch(worldId, midBatchId, {
      expectedWorldVersion: stateVersion,
      expectedQueueRevision: queueRevision,
      expectedPlanRevision: cancelPlanRev,
    });
    const midQueueCancelMs = roundMs(performance.now() - tCancel0);
    if (cancelRes.cancelledBatchIds.length !== 1) {
      throw new Error(`Expected 1 cancelled batch ID after cancel`);
    }
    recordMem();

    return {
      depth,
      appendCumulativeMs,
      appendStepP50Ms: computePercentile(appendStepsMs, 50),
      appendStepP95Ms: computePercentile(appendStepsMs, 95),
      appendNthStepMs: roundMs(appendStepsMs[appendStepsMs.length - 1] ?? 0),
      midQueueAmendIndex: midOneBased,
      midQueueAmendP50Ms: computePercentile(amendSamplesMs, 50),
      midQueueAmendP95Ms: computePercentile(amendSamplesMs, 95),
      forecastReplaceP50Ms: computePercentile(forecastSamplesMs, 50),
      forecastReplaceP95Ms: computePercentile(forecastSamplesMs, 95),
      planProjectionColdMissP50Ms: computePercentile(coldSamplesMs, 50),
      planProjectionColdMissP95Ms: computePercentile(coldSamplesMs, 95),
      planProjectionWarmHitP50Ms: computePercentile(warmSamplesMs, 50),
      planProjectionWarmHitP95Ms: computePercentile(warmSamplesMs, 95),
      midQueueCancelMs,
      peakRssMb,
    };
  } finally {
    await app.close();
    await persistence.close();
  }
}

export async function runPlanningBenchmarkSuite(
  depths: readonly number[] = DEFAULT_PLANNING_DEPTHS,
): Promise<PlanningBenchmarkSuiteReport> {
  const catalogPaths: string[] = [resolveMvp100CatalogFixturePath()];
  const real5000Path = resolveRealIata5000CatalogFixturePath();
  if (fs.existsSync(real5000Path)) {
    catalogPaths.push(real5000Path);
  }

  const catalogReports: CatalogPlanningBenchmarkReport[] = [];

  for (const fixturePath of catalogPaths) {
    const loaded = loadCatalogFixture(fixturePath);
    const catalogIndex = createCatalogIndex(loaded.bundle);
    const rig = selectDeterministicPlanningRig(catalogIndex);
    process.stderr.write(
      `[bench:planning] Running ${loaded.bundle.catalogId} (${String(loaded.bundle.airports.length)} airports, hub=${rig.homeAirport.iataCode}, ac=${rig.aircraftType.modelCode}, targets=${String(rig.targets.length)})...\n`,
    );

    const depthProfiles: DepthPlanningProfile[] = [];
    for (const depth of depths) {
      const profile = await profileDepthForCatalog(loaded, rig, depth);
      depthProfiles.push(profile);
      process.stderr.write(
        `  N=${String(depth).padStart(3, ' ')} | appendCum=${String(profile.appendCumulativeMs)}ms (Nth=${String(profile.appendNthStepMs)}ms) | amend p50=${String(profile.midQueueAmendP50Ms)}ms | forecast p50=${String(profile.forecastReplaceP50Ms)}ms | proj cold/warm p50=${String(profile.planProjectionColdMissP50Ms)}/${String(profile.planProjectionWarmHitP50Ms)}ms | cancel=${String(profile.midQueueCancelMs)}ms | RSS=${String(profile.peakRssMb)}MB\n`,
      );
    }

    catalogReports.push({
      catalogId: loaded.bundle.catalogId,
      airportCount: loaded.bundle.airports.length,
      aircraftTypeCount: loaded.bundle.aircraftTypes.length,
      selectedHomeIata: rig.homeAirport.iataCode,
      selectedAircraftModel: rig.aircraftType.modelCode,
      candidateDestinationCount: rig.targets.length,
      depths: depthProfiles,
    });
  }

  const cpus = os.cpus();
  return {
    benchmark: 'adr-0012-same-turn-planning',
    environment: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      cpuModel: cpus[0]?.model.trim() ?? 'unknown',
      logicalCpus: cpus.length,
      totalSystemMemoryGb: Math.round((os.totalmem() / (1024 * 1024 * 1024)) * 10) / 10,
    },
    catalogs: catalogReports,
  };
}

const isMainModule =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
  runPlanningBenchmarkSuite()
    .then((report) => {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    })
    .catch((err: unknown) => {
      process.stderr.write(
        `[bench:planning] FAILED: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
      );
      process.exitCode = 1;
    });
}
