import { afterEach, describe, expect, it } from 'vitest';
import {
  loadCatalogFixture,
  resolveDefaultCatalogFixturePath,
} from '@airline-tycoon/database';
import { buildServerApp } from '../app.js';
import { bootServerPersistence } from '../persistence/bootRecovery.js';
import {
  addPerfLogObserver,
  computePctOfTotal,
  formatPerfSummary,
  isPerfLoggingEnabled,
  roundMs,
  startEventLoopLagMonitor,
  type PerfLogRecord,
} from './perf.js';

describe('server performance telemetry', () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) {
        await fn();
      }
    }
  });

  it('respects AIRLINE_TYCOON_PERF_LOG and stays quiet under Vitest by default', () => {
    expect(isPerfLoggingEnabled({ VITEST: 'true' })).toBe(false);
    expect(isPerfLoggingEnabled({ NODE_ENV: 'test' })).toBe(false);
    expect(isPerfLoggingEnabled({ VITEST: 'true', AIRLINE_TYCOON_PERF_LOG: '1' })).toBe(true);
    expect(isPerfLoggingEnabled({ AIRLINE_TYCOON_PERF_LOG: '0' })).toBe(false);
    expect(isPerfLoggingEnabled({})).toBe(true);
  });

  it('rounds milliseconds, computes stage percentages, and monitors event loop lag', () => {
    expect(roundMs(12.3456)).toBe(12.35);
    expect(roundMs(-5)).toBe(0);
    const pct = computePctOfTotal({ a: 25, b: 75 }, 100);
    expect(pct).toEqual({ a: 25, b: 75 });

    const lag = startEventLoopLagMonitor();
    const maxLag = lag.stopAndGetMaxMs();
    expect(maxLag).toBeGreaterThanOrEqual(0);

    const summary = formatPerfSummary({
      perfOp: 'world.create',
      totalMs: 100,
      stagesMs: { catalogLoadAndZodMs: 25, dbPersistMs: 75 },
      pctOfTotal: { catalogLoadAndZodMs: 25, dbPersistMs: 75 },
      rssMb: 120.5,
      heapUsedMb: 45.25,
      meta: { cacheHit: false },
    });
    expect(summary).toContain('[PERF] world.create');
    expect(summary).toContain('catalogLoadAndZodMs=25.00ms (25.0%)');
    expect(summary).toContain('cacheHit=false');
  });

  it('emits structured stage telemetry across boot, world create, load, advance, and HTTP routes', async () => {
    const records: PerfLogRecord[] = [];
    const unsubscribe = addPerfLogObserver((rec) => {
      records.push(rec);
    });
    cleanups.push(unsubscribe);

    const catalog = loadCatalogFixture(resolveDefaultCatalogFixturePath());
    const booted = await bootServerPersistence({
      config: { driver: 'pglite', pgliteDataDir: 'memory://' },
      catalogFixtures: [catalog],
    });
    cleanups.push(() => booted.persistence.close());

    const app = buildServerApp({
      persistence: booted.persistence,
      shadowVault: booted.shadowVault,
      defaultCatalog: catalog,
      logger: false,
    });
    cleanups.push(() => app.close());

    const bootRec = records.find((r) => r.perfOp === 'boot.recovery');
    expect(bootRec).toBeDefined();
    expect(bootRec?.stagesMs).toHaveProperty('catalogLoadAndZodMs');
    expect(bootRec?.stagesMs).toHaveProperty('dbReadAndParseMs');
    expect(bootRec?.rssMb).toBeGreaterThan(0);

    const homeAirportId = catalog.bundle.airports[0]?.id;
    expect(homeAirportId).toBeDefined();

    const prevPerfEnv = process.env.AIRLINE_TYCOON_PERF_LOG;
    process.env.AIRLINE_TYCOON_PERF_LOG = '1';
    cleanups.push(() => {
      if (prevPerfEnv === undefined) {
        delete process.env.AIRLINE_TYCOON_PERF_LOG;
      } else {
        process.env.AIRLINE_TYCOON_PERF_LOG = prevPerfEnv;
      }
    });

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/worlds',
      payload: {
        name: 'Telemetry World',
        seed: 'telemetry-seed-1',
        homeAirportId,
        clockMode: 'weekly',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const createdBody = createRes.json<{ worldId: string; stateVersion: number }>();

    const createRec = records.find((r) => r.perfOp === 'world.create');
    expect(createRec).toBeDefined();
    expect(createRec?.stagesMs).toHaveProperty('catalogLoadAndZodMs');
    expect(createRec?.stagesMs).toHaveProperty('catalogIndexBuildMs');
    expect(createRec?.stagesMs).toHaveProperty('odPoolSpawnMs');
    expect(createRec?.stagesMs).toHaveProperty('odMatrixComputeMs');
    expect(createRec?.stagesMs).toHaveProperty('initialWorldSeedMs');
    expect(createRec?.stagesMs).toHaveProperty('stateHashMs');
    expect(createRec?.stagesMs).toHaveProperty('dbPersistMs');

    const httpCreateRec = records.find(
      (r) => r.perfOp === 'http.slow' && r.meta?.url === '/api/v1/worlds',
    );
    expect(httpCreateRec).toBeDefined();
    expect(httpCreateRec?.meta?.method).toBe('POST');
    expect(httpCreateRec?.meta?.statusCode).toBe(201);

    const advRes = await app.inject({
      method: 'POST',
      url: `/api/v1/worlds/${createdBody.worldId}/advance`,
      payload: {
        expectedVersion: createdBody.stateVersion,
        idempotencyKey: 'telemetry-adv-w1',
      },
    });
    expect(advRes.statusCode).toBe(202);
    const advBody = advRes.json<{ jobId: string }>();

    // Poll job until SUCCEEDED (worker thread spawn can take several seconds under parallel test load)
    let finalStatus = 'PENDING';
    for (let i = 0; i < 400; i += 1) {
      const jobRes = await app.inject({
        method: 'GET',
        url: `/api/v1/worlds/${createdBody.worldId}/jobs/${advBody.jobId}`,
      });
      const job = jobRes.json<{ status: string }>();
      finalStatus = job.status;
      if (job.status === 'SUCCEEDED' || job.status === 'FAILED') {
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(finalStatus).toBe('SUCCEEDED');

    const loadRec = records.find(
      (r) => r.perfOp === 'world.load' && r.meta?.source === 'worker_hydrate',
    );
    expect(loadRec).toBeDefined();
    expect(loadRec?.stagesMs).toHaveProperty('workerHydrateMs');
    expect(loadRec?.stagesMs).toHaveProperty('dbReadAndParseMs');

    const advRec = records.find((r) => r.perfOp === 'world.advance');
    expect(advRec).toBeDefined();
    expect(advRec?.stagesMs).toHaveProperty('queueWaitMs');
    expect(advRec?.stagesMs).toHaveProperty('ipcToWorkerMs');
    expect(advRec?.stagesMs).toHaveProperty('aiPlanningTotalMs');
    expect(advRec?.stagesMs).toHaveProperty('simulationTotalMs');
    expect(advRec?.stagesMs).toHaveProperty('itineraryPoolBuild');
    expect(advRec?.stagesMs).toHaveProperty('cohortGeneration');
    expect(advRec?.stagesMs).toHaveProperty('recaptureAllocation');
    expect(advRec?.stagesMs).toHaveProperty('manifestCreation');
    expect(advRec?.stagesMs).toHaveProperty('flightDeparturesAndArrivals');
    expect(advRec?.stagesMs).toHaveProperty('accountingClose');
    expect(advRec?.stagesMs).toHaveProperty('bookingPruning');
    expect(advRec?.stagesMs).toHaveProperty('stateHashMs');
    expect(advRec?.stagesMs).toHaveProperty('checkpointSerializeMs');
    expect(advRec?.stagesMs).toHaveProperty('ipcFromWorkerMs');
    expect(advRec?.stagesMs).toHaveProperty('dbCommitMs');
    expect(typeof advRec?.meta?.eventLoopLagMaxMs).toBe('number');
    expect(typeof advRec?.meta?.activeRouteCount).toBe('number');
    expect(typeof advRec?.meta?.activeFlightCount).toBe('number');
    expect(Array.isArray(advRec?.meta?.aiRivals)).toBe(true);
  }, 30_000);
});
