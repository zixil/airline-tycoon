import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import {
  GetWorldOverviewResponseSchema,
  MINUTES_PER_WEEK,
  SetWorldClockResponseSchema,
  SubmitCommandBatchResponseSchema,
  WorldSummaryResponseSchema,
  asBatchId,
  asCommandId,
  asFlightLineId,
  asRevisionId,
  asRotationId,
  asServiceId,
  asSimMinute,
  type AircraftTypeFixture,
  type AirportFixture,
  type CommandBatch,
  type WorldId,
} from '@airline-tycoon/shared';
import {
  loadCatalogFixture,
  resolveRealIata5000CatalogFixturePath,
} from '@airline-tycoon/database';
import {
  createCatalogIndex,
  validateAirportAircraftCompatibility,
  validatePhysicalLegFeasibility,
} from '@airline-tycoon/simulation';
import {
  PLAYER_AIRLINE_ID,
  addPerfLogObserver,
  bootServerPersistence,
  buildServerApp,
} from '@airline-tycoon/server';
import { sampleProcessMemoryMb } from './profiler/stageProfiler.js';

export interface Realtime32xBenchmarkReport {
  readonly benchmark: 'adr-0015-rt4-realtime-32x';
  readonly catalogId: string;
  readonly airportCount: number;
  readonly seed: string;
  readonly speedMultiplier: 32;
  readonly simulatedMinutesTarget: number;
  readonly simulatedMinutesActual: number;
  readonly theoreticalWallClockMsAt32x: number;
  readonly actualWallClockMs: number;
  readonly tickBatchesObserved: number;
  readonly batchComputeMs: {
    readonly avgMs: number;
    readonly p50Ms: number;
    readonly p95Ms: number;
    readonly maxMs: number;
  };
  readonly singleRivalAiPlanningMs: {
    readonly count: number;
    readonly avgMs: number;
    readonly p50Ms: number;
    readonly p95Ms: number;
    readonly maxMs: number;
  };
  readonly checkpointsObserved: number;
  readonly checkpointPersistMaxMs: number;
  readonly rolling7dPlayerCommercialDepartures: number;
  readonly rolling7dPlayerRevenueCents: string;
  readonly peakRssMb: number;
  readonly finalRssMb: number;
  readonly environment: {
    readonly nodeVersion: string;
    readonly platform: string;
    readonly arch: string;
    readonly cpuModel: string;
    readonly logicalCpus: number;
    readonly totalSystemMemoryGb: number;
  };
}

function roundMs(ms: number): number {
  return Math.round(ms * 100) / 100;
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return roundMs(sorted[idx] ?? 0);
}

export async function runRealtime32xBenchmark(): Promise<Realtime32xBenchmarkReport> {
  process.env.AIRLINE_TYCOON_PERF_LOG = '1';

  const loadedCatalog = loadCatalogFixture(resolveRealIata5000CatalogFixturePath());
  const catalogIndex = createCatalogIndex(loadedCatalog.bundle);
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'airline-tycoon-rt4-bench32x-'));
  const pgliteDataDir = path.join(tempRoot, 'pgdata');

  const batchComputeSamplesMs: number[] = [];
  const workerStageSamplesMs: number[] = [];
  const aiPlanningSamplesMs: number[] = [];
  const checkpointSamplesMs: number[] = [];
  let peakRssMb = sampleProcessMemoryMb().rssMb;

  const removePerfObserver = addPerfLogObserver((rec) => {
    if (rec.rssMb > peakRssMb) {
      peakRssMb = rec.rssMb;
    }
    if (rec.perfOp === 'world.realtimeTickBatch') {
      batchComputeSamplesMs.push(rec.totalMs);
      if (typeof rec.stagesMs.workerTickMs === 'number') {
        workerStageSamplesMs.push(rec.stagesMs.workerTickMs);
      }
      const aiMs = rec.stagesMs.aiPlanningMs;
      const aiCount =
        typeof rec.meta?.aiRivalsEvaluated === 'number' ? rec.meta.aiRivalsEvaluated : 0;
      if (typeof aiMs === 'number' && aiCount > 0) {
        aiPlanningSamplesMs.push(roundMs(aiMs / aiCount));
      }
    } else if (rec.perfOp === 'world.realtimeCheckpoint') {
      checkpointSamplesMs.push(rec.totalMs);
    }
  });

  const boot = await bootServerPersistence({
    config: { driver: 'pglite', pgliteDataDir },
  });
  const app = buildServerApp({
    persistence: boot.persistence,
    shadowVault: boot.shadowVault,
    defaultCatalog: loadedCatalog,
    logger: false,
  });

  try {
    // Select a large standard-elevation hub and 3 compatible medium-haul destinations
    const hubCandidates = [...catalogIndex.sortedAirports]
      .filter(
        (a) =>
          a.runwayCount > 0 &&
          a.movementsPerHour >= 24 &&
          a.longestRunwayMeters >= 2_400 &&
          a.elevationMeters < 1_500,
      )
      .sort((a, b) =>
        b.movementsPerHour !== a.movementsPerHour
          ? b.movementsPerHour - a.movementsPerHour
          : a.id.localeCompare(b.id),
      );
    const aircraftCandidates = [...catalogIndex.aircraftTypes.values()]
      .filter((t) => t.economySeats >= 120 && t.economySeats <= 240 && t.turnaroundMinutes <= 60)
      .sort((a, b) => b.rangeMeters - a.rangeMeters || a.id.localeCompare(b.id));

    let homeHub: AirportFixture | undefined;
    let nbType: AircraftTypeFixture | undefined;
    let activeDests: AirportFixture[] = [];

    for (const hub of hubCandidates.slice(0, 15)) {
      for (const acType of aircraftCandidates) {
        if (validateAirportAircraftCompatibility(hub, acType) !== null) continue;
        const feasible: AirportFixture[] = [];
        for (const dest of hubCandidates) {
          if (dest.id === hub.id) continue;
          const outLeg = validatePhysicalLegFeasibility({
            catalog: catalogIndex,
            originId: hub.id,
            destinationId: dest.id,
            aircraftType: acType,
          });
          if (!outLeg.ok) continue;
          const blockMin = Number(outLeg.value.blockMinutes);
          if (blockMin < 60 || blockMin > 260) continue;
          const retLeg = validatePhysicalLegFeasibility({
            catalog: catalogIndex,
            originId: dest.id,
            destinationId: hub.id,
            aircraftType: acType,
          });
          if (!retLeg.ok) continue;
          feasible.push(dest);
          if (feasible.length >= 3) break;
        }
        if (feasible.length >= 3) {
          homeHub = hub;
          nbType = acType;
          activeDests = feasible.slice(0, 3);
          break;
        }
      }
      if (homeHub && nbType && activeDests.length >= 3) break;
    }

    if (!homeHub || !nbType || activeDests.length === 0) {
      throw new Error('No feasible benchmark destinations found');
    }

    const seed = 'adr-0015-rt4-32x-bench-v1';
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/worlds',
      payload: {
        seed,
        name: 'RT-4 32x Scale Benchmark',
        airlineName: 'Velocity 32x Airways',
        homeAirportId: homeHub.id,
        difficulty: 'normal',
        startingCashCents: '60000000000',
        autosaveEnabled: true,
      },
    });
    if (createRes.statusCode !== 201) {
      throw new Error(`POST /worlds failed (${String(createRes.statusCode)}): ${createRes.body}`);
    }
    const world = WorldSummaryResponseSchema.parse(createRes.json());
    const worldId: WorldId = world.worldId;

    // Immediately purchase & schedule up to 3 daily 7/7 Flight Lines on the live realtime world
    let expectedVersion = world.stateVersion;
    for (let idx = 0; idx < activeDests.length; idx += 1) {
      const dest = activeDests[idx];
      if (!dest) continue;
      const ref = `bench-tail-${String(idx + 1)}`;
      const flId = asFlightLineId(`FL_BENCH_${String(idx + 1)}`);
      const svcOut = asServiceId(`SVC_BENCH_OUT_${String(idx + 1)}`);
      const svcIn = asServiceId(`SVC_BENCH_IN_${String(idx + 1)}`);
      const depMin = 360 + idx * 90;
      const dwellMin = Math.max(60, Math.ceil(nbType.turnaroundMinutes / 5) * 5);
      const rotations = [0, 1, 2, 3, 4, 5, 6].map((day) => ({
        rotationId: asRotationId(`ROT_BENCH_${String(idx + 1)}_D${String(day)}`),
        aircraft: { batchRef: ref },
        departureMinuteOfWeek: day * 1_440 + depMin,
        legs: [
          { legId: 'leg-out', serviceId: svcOut, dwellAfterArrivalMinutes: dwellMin },
          { legId: 'leg-in', serviceId: svcIn, dwellAfterArrivalMinutes: dwellMin },
        ],
      }));

      const batch: CommandBatch = {
        id: asBatchId(`batch-bench-${String(idx + 1)}`),
        commands: [
          {
            id: asCommandId(`cmd-buy-${String(idx + 1)}`),
            worldId,
            airlineId: PLAYER_AIRLINE_ID,
            expectedVersion,
            command: {
              kind: 'BuyAircraft',
              ref,
              typeId: nbType.id,
              baseId: homeHub.id,
            },
          },
          {
            id: asCommandId(`cmd-out-${String(idx + 1)}`),
            worldId,
            airlineId: PLAYER_AIRLINE_ID,
            expectedVersion,
            command: {
              kind: 'UpsertService',
              serviceId: svcOut,
              originId: homeHub.id,
              destinationId: dest.id,
              fareCents: 24_000,
            },
          },
          {
            id: asCommandId(`cmd-in-${String(idx + 1)}`),
            worldId,
            airlineId: PLAYER_AIRLINE_ID,
            expectedVersion,
            command: {
              kind: 'UpsertService',
              serviceId: svcIn,
              originId: dest.id,
              destinationId: homeHub.id,
              fareCents: 24_000,
            },
          },
          {
            id: asCommandId(`cmd-fl-${String(idx + 1)}`),
            worldId,
            airlineId: PLAYER_AIRLINE_ID,
            expectedVersion,
            command: {
              kind: 'UpsertFlightLine',
              flightLine: {
                id: flId,
                flightNumberPrefix: `VB${String(idx + 1)}0`,
                legFlightNumbers: [`VB${String(idx + 1)}01`, `VB${String(idx + 1)}02`],
                baseId: homeHub.id,
                stopAirportIds: [homeHub.id, dest.id],
                aircraftTypeId: nbType.id,
                timeReference: 'utc',
                departureMinute: depMin,
                legDwellMinutes: [dwellMin, dwellMin],
                activeWeekdays: [0, 1, 2, 3, 4, 5, 6],
                legServiceIds: [svcOut, svcIn],
                throughDraftFares: [],
              },
            },
          },
          {
            id: asCommandId(`cmd-sched-${String(idx + 1)}`),
            worldId,
            airlineId: PLAYER_AIRLINE_ID,
            expectedVersion,
            command: {
              kind: 'SetAircraftSchedule',
              aircraft: { batchRef: ref },
              revision: {
                revisionId: asRevisionId(`REV_BENCH_${String(idx + 1)}`),
                effectiveFromMinute: asSimMinute(0),
                rotations,
              },
            },
          },
        ],
      };

      const subRes = await app.inject({
        method: 'POST',
        url: `/api/v1/worlds/${worldId}/commands`,
        payload: { batch },
      });
      if (subRes.statusCode !== 202) {
        throw new Error(`POST /commands failed (${String(subRes.statusCode)}): ${subRes.body}`);
      }
      expectedVersion = SubmitCommandBatchResponseSchema.parse(subRes.json()).stateVersion;
    }

    // Clear setup perf samples so batch stats reflect steady-state 32x progression across 10,080m (1 full week)
    batchComputeSamplesMs.length = 0;
    workerStageSamplesMs.length = 0;
    aiPlanningSamplesMs.length = 0;
    checkpointSamplesMs.length = 0;

    const tStartMs = performance.now();
    const playRes = await app.inject({
      method: 'POST',
      url: `/api/v1/worlds/${worldId}/clock`,
      payload: { paused: false, speed: 32 },
    });
    SetWorldClockResponseSchema.parse(playRes.json());

    let currentSimMinute = 0;
    while (currentSimMinute < MINUTES_PER_WEEK) {
      await new Promise((r) => setTimeout(r, 150));
      const mem = sampleProcessMemoryMb().rssMb;
      if (mem > peakRssMb) peakRssMb = mem;
      const summaryRes = await app.inject({
        method: 'GET',
        url: `/api/v1/worlds/${worldId}`,
      });
      const summary = WorldSummaryResponseSchema.parse(summaryRes.json());
      currentSimMinute = summary.simMinute;
      if (summary.pausedForBankruptcy) {
        break;
      }
    }

    const pauseRes = await app.inject({
      method: 'POST',
      url: `/api/v1/worlds/${worldId}/clock`,
      payload: { paused: true },
    });
    const pausedClock = SetWorldClockResponseSchema.parse(pauseRes.json());
    const actualWallClockMs = roundMs(performance.now() - tStartMs);

    const overviewRes = await app.inject({
      method: 'GET',
      url: `/api/v1/worlds/${worldId}/overview`,
    });
    const overview = GetWorldOverviewResponseSchema.parse(overviewRes.json());

    const finalRssMb = sampleProcessMemoryMb().rssMb;
    if (finalRssMb > peakRssMb) peakRssMb = finalRssMb;

    const avgBatchMs =
      batchComputeSamplesMs.length > 0
        ? roundMs(
            batchComputeSamplesMs.reduce((acc, v) => acc + v, 0) / batchComputeSamplesMs.length,
          )
        : 0;
    const maxBatchMs =
      batchComputeSamplesMs.length > 0 ? roundMs(Math.max(...batchComputeSamplesMs)) : 0;
    const maxCkptMs =
      checkpointSamplesMs.length > 0 ? roundMs(Math.max(...checkpointSamplesMs)) : 0;

    const avgAiMs =
      aiPlanningSamplesMs.length > 0
        ? roundMs(
            aiPlanningSamplesMs.reduce((acc, v) => acc + v, 0) / aiPlanningSamplesMs.length,
          )
        : 0;
    const maxAiMs =
      aiPlanningSamplesMs.length > 0 ? roundMs(Math.max(...aiPlanningSamplesMs)) : 0;

    const cpus = os.cpus();
    return {
      benchmark: 'adr-0015-rt4-realtime-32x',
      catalogId: loadedCatalog.bundle.catalogId,
      airportCount: loadedCatalog.bundle.airports.length,
      seed,
      speedMultiplier: 32,
      simulatedMinutesTarget: MINUTES_PER_WEEK,
      simulatedMinutesActual: pausedClock.simMinute,
      theoreticalWallClockMsAt32x: roundMs((pausedClock.simMinute / 480) * 1000),
      actualWallClockMs,
      tickBatchesObserved: batchComputeSamplesMs.length,
      batchComputeMs: {
        avgMs: avgBatchMs,
        p50Ms: percentile(batchComputeSamplesMs, 50),
        p95Ms: percentile(batchComputeSamplesMs, 95),
        maxMs: maxBatchMs,
      },
      singleRivalAiPlanningMs: {
        count: aiPlanningSamplesMs.length,
        avgMs: avgAiMs,
        p50Ms: percentile(aiPlanningSamplesMs, 50),
        p95Ms: percentile(aiPlanningSamplesMs, 95),
        maxMs: maxAiMs,
      },
      checkpointsObserved: checkpointSamplesMs.length,
      checkpointPersistMaxMs: maxCkptMs,
      rolling7dPlayerCommercialDepartures: overview.rolling7d.commercialDepartures,
      rolling7dPlayerRevenueCents: overview.rolling7d.legRevenueCents,
      peakRssMb: roundMs(peakRssMb),
      finalRssMb: roundMs(finalRssMb),
      environment: {
        nodeVersion: process.version,
        platform: process.platform,
        arch: process.arch,
        cpuModel: cpus[0]?.model.trim() ?? 'unknown',
        logicalCpus: cpus.length,
        totalSystemMemoryGb: Math.round((os.totalmem() / 1024 ** 3) * 10) / 10,
      },
    };
  } finally {
    removePerfObserver();
    await app.close();
    await boot.persistence.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectEntry) {
  runRealtime32xBenchmark()
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
    })
    .catch((err: unknown) => {
      console.error(err);
      process.exitCode = 1;
    });
}
