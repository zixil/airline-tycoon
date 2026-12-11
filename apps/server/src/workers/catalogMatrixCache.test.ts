import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  asAirlineId,
  asSimMinute,
  asWorldId,
  type CatalogBundle,
  type DistanceMeters,
} from '@airline-tycoon/shared';
import {
  loadCatalogFixture,
  resolveMvp100CatalogFixturePath,
  resolveRealIata5000CatalogFixturePath,
} from '@airline-tycoon/database';
import {
  EVENT_PRIORITY,
  RULES_VERSION,
  clearCatalogDistanceCacheForTesting,
  clearStaticCatalogDemandCacheForTesting,
  computeHaversineDistanceMeters,
  computeWeeklyOdDemand,
  createInitialWorldState,
  peekStaticCatalogOdDemandTable,
  serializeCanonicalWorldState,
  sha256Hex,
  splitDemandBySegment,
} from '@airline-tycoon/simulation';
import {
  WorldComputeWorkerEngine,
  WorldWorkerClient,
  buildCatalogMatrixCacheFilePath,
  prepareSharedCatalogMatrices,
  tryWriteCatalogMatrixCache,
} from './index.js';

describe('catalog matrix binary disk cache & zero-copy SharedArrayBuffer worker hydration', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function makeTempCacheDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'airline-tycoon-matrix-cache-'));
    tempDirs.push(dir);
    return dir;
  }

  it('persists matrices to binary cache, loads bit-identically into SharedArrayBuffer on hit, invalidates on key change, and recovers from corruption', () => {
    const { bundle, contentHash } = loadCatalogFixture(resolveMvp100CatalogFixturePath());
    const cacheDir = makeTempCacheDir();

    clearStaticCatalogDemandCacheForTesting();
    clearCatalogDistanceCacheForTesting();

    // 1. Cold build writes binary disk cache.
    const cold = prepareSharedCatalogMatrices(bundle, RULES_VERSION, {
      catalogSha256: contentHash,
      cacheDir,
    });
    expect(cold.perf.cacheHit).toBe(false);
    expect(cold.perf.diskCacheHit).toBe(false);
    expect(cold.sharedMatrices).toBeDefined();
    expect(cold.catalog.distanceMatrix.buffer).toBeInstanceOf(SharedArrayBuffer);
    expect(cold.demandTable.weeklyDemandMatrix.buffer).toBeInstanceOf(SharedArrayBuffer);

    const expectedFile = buildCatalogMatrixCacheFilePath({
      cacheDir,
      catalogId: bundle.catalogId,
      catalogSha256: contentHash,
      rulesVersion: RULES_VERSION,
    });
    expect(fs.existsSync(expectedFile)).toBe(true);

    // Snapshot cold arrays before clearing in-memory caches.
    const coldDist = Int32Array.from(cold.catalog.distanceMatrix);
    const coldWeekly = Int32Array.from(cold.demandTable.weeklyDemandMatrix);
    const coldLeisure = Int32Array.from(cold.demandTable.leisureDemandMatrix);
    const coldBusiness = Int32Array.from(cold.demandTable.businessDemandMatrix);
    const coldPremium = Int32Array.from(cold.demandTable.premiumDemandMatrix);
    const coldRankByIdx = Uint16Array.from(cold.demandTable.colonRankByAirportIdx);
    const coldIdxByRank = Uint16Array.from(cold.demandTable.colonAirportIdxByRank);
    const coldTotalWeekly = cold.demandTable.totalCatalogWeeklyPotentialDemand;
    const coldEpoch0 = cold.demandTable.epoch0TotalPotentialDemand;

    // 2. Fresh in-memory state hits binary disk cache directly into SharedArrayBuffer.
    clearStaticCatalogDemandCacheForTesting();
    clearCatalogDistanceCacheForTesting();

    const warmDisk = prepareSharedCatalogMatrices(bundle, RULES_VERSION, {
      catalogSha256: contentHash,
      cacheDir,
    });
    expect(warmDisk.perf.cacheHit).toBe(true);
    expect(warmDisk.perf.diskCacheHit).toBe(true);
    expect(warmDisk.catalog.distanceMatrix.buffer).toBeInstanceOf(SharedArrayBuffer);
    expect(warmDisk.demandTable.weeklyDemandMatrix.buffer).toBeInstanceOf(SharedArrayBuffer);
    expect(warmDisk.catalog.distanceMatrix).toEqual(coldDist);
    expect(warmDisk.demandTable.weeklyDemandMatrix).toEqual(coldWeekly);
    expect(warmDisk.demandTable.leisureDemandMatrix).toEqual(coldLeisure);
    expect(warmDisk.demandTable.businessDemandMatrix).toEqual(coldBusiness);
    expect(warmDisk.demandTable.premiumDemandMatrix).toEqual(coldPremium);
    expect(warmDisk.demandTable.colonRankByAirportIdx).toEqual(coldRankByIdx);
    expect(warmDisk.demandTable.colonAirportIdxByRank).toEqual(coldIdxByRank);
    expect(warmDisk.demandTable.totalCatalogWeeklyPotentialDemand).toBe(coldTotalWeekly);
    expect(warmDisk.demandTable.epoch0TotalPotentialDemand).toBe(coldEpoch0);

    // 3. Changing catalogSha256 invalidates cache (clean miss + new cache file).
    clearStaticCatalogDemandCacheForTesting();
    clearCatalogDistanceCacheForTesting();

    const differentSha = 'f'.repeat(64);
    const invalidated = prepareSharedCatalogMatrices(bundle, RULES_VERSION, {
      catalogSha256: differentSha,
      cacheDir,
    });
    expect(invalidated.perf.cacheHit).toBe(false);
    expect(invalidated.perf.diskCacheHit).toBe(false);
    expect(invalidated.demandTable.totalCatalogWeeklyPotentialDemand).toBe(coldTotalWeekly);

    // 4. Corrupt magic bytes & truncation fall back cleanly to recomputing without throwing.
    const raw = fs.readFileSync(expectedFile);
    raw[0] = 0x00; // corrupt magic
    fs.writeFileSync(expectedFile, raw);

    clearStaticCatalogDemandCacheForTesting();
    clearCatalogDistanceCacheForTesting();

    const recoveredMagic = prepareSharedCatalogMatrices(bundle, RULES_VERSION, {
      catalogSha256: contentHash,
      cacheDir,
    });
    expect(recoveredMagic.perf.cacheHit).toBe(false);
    expect(recoveredMagic.perf.diskCacheHit).toBe(false);
    expect(recoveredMagic.demandTable.totalCatalogWeeklyPotentialDemand).toBe(coldTotalWeekly);

    // Truncated file also falls back cleanly.
    fs.truncateSync(expectedFile, 40);
    clearStaticCatalogDemandCacheForTesting();
    clearCatalogDistanceCacheForTesting();

    const recoveredTrunc = prepareSharedCatalogMatrices(bundle, RULES_VERSION, {
      catalogSha256: contentHash,
      cacheDir,
    });
    expect(recoveredTrunc.perf.cacheHit).toBe(false);
    expect(recoveredTrunc.perf.diskCacheHit).toBe(false);
    expect(recoveredTrunc.demandTable.epoch0TotalPotentialDemand).toBe(coldEpoch0);

    // 5. Unwritable cacheDir (path is an existing file) logs warning and never throws.
    const blockingFile = path.join(cacheDir, 'not-a-directory');
    fs.writeFileSync(blockingFile, 'block', 'utf8');
    const warnings: string[] = [];
    const writeResult = tryWriteCatalogMatrixCache({
      cacheDir: blockingFile,
      catalogId: bundle.catalogId,
      catalogVersion: bundle.version,
      catalogCacheKey: recoveredTrunc.catalog.cacheKey,
      catalogSha256: contentHash,
      rulesVersion: RULES_VERSION,
      airportCount: bundle.airports.length,
      distanceMatrix: recoveredTrunc.catalog.distanceMatrix,
      weeklyDemandMatrix: recoveredTrunc.demandTable.weeklyDemandMatrix,
      leisureDemandMatrix: recoveredTrunc.demandTable.leisureDemandMatrix,
      businessDemandMatrix: recoveredTrunc.demandTable.businessDemandMatrix,
      premiumDemandMatrix: recoveredTrunc.demandTable.premiumDemandMatrix,
      colonRankByAirportIdx: recoveredTrunc.demandTable.colonRankByAirportIdx,
      colonAirportIdxByRank: recoveredTrunc.demandTable.colonAirportIdxByRank,
      totalCatalogWeeklyPotentialDemand: recoveredTrunc.demandTable.totalCatalogWeeklyPotentialDemand,
      epoch0TotalPotentialDemand: recoveredTrunc.demandTable.epoch0TotalPotentialDemand,
      overflowCells: recoveredTrunc.demandTable.overflowCells,
      logger: {
        warn(_obj, msg) {
          warnings.push(msg ?? 'warn');
        },
      },
    });
    expect(writeResult).toBeNull();
    expect(warnings.length).toBeGreaterThan(0);
  });

  it('hydrates WorldWorker with zero-copy SharedArrayBuffers and matches cold worker state hash identically', async () => {
    const { bundle, contentHash } = loadCatalogFixture(resolveMvp100CatalogFixturePath());
    const cacheDir = makeTempCacheDir();

    clearStaticCatalogDemandCacheForTesting();
    clearCatalogDistanceCacheForTesting();

    const hostPrepared = prepareSharedCatalogMatrices(bundle, RULES_VERSION, {
      catalogSha256: contentHash,
      cacheDir,
    });
    const sharedMatrices = hostPrepared.sharedMatrices;
    expect(sharedMatrices).toBeDefined();
    if (!sharedMatrices) {
      throw new Error('Expected SharedArrayBuffer matrices from host prepareSharedCatalogMatrices');
    }

    const homeAirport = bundle.airports[0];
    const rivalAirport = bundle.airports[1];
    if (!homeAirport || !rivalAirport) {
      throw new Error('Expected at least 2 airports in MVP-100 fixture');
    }
    const homeId = homeAirport.id;
    const rivalId = rivalAirport.id;
    const initial = createInitialWorldState({
      worldId: asWorldId('w-sab-hydrate-test'),
      ownerId: 'local-player',
      name: 'SAB Hydrate World',
      seed: 'sab-hydrate-seed-1',
      catalogId: bundle.catalogId,
      catalogVersion: bundle.version,
      airlines: [
        { id: asAirlineId('AIRLINE_PLAYER'), name: 'Player Air', isHuman: true, homeAirportId: homeId },
        { id: asAirlineId('AIRLINE_AI_1'), name: 'Rival Air', isHuman: false, homeAirportId: rivalId },
      ],
    });
    const canonicalJson = serializeCanonicalWorldState(initial.state);
    const stateJson = JSON.parse(canonicalJson) as Record<string, unknown>;
    const stateHash = sha256Hex(canonicalJson);

    // 1. In-process engine check: verifies exact SharedArrayBuffer backing store identity (zero copy).
    clearStaticCatalogDemandCacheForTesting();
    clearCatalogDistanceCacheForTesting();
    const inProcEngine = new WorldComputeWorkerEngine({ computePoolSize: 1 });
    const inProcHydrate = inProcEngine.handleMessage({
      kind: 'HydrateWorld',
      requestId: 'req-inproc',
      worldId: initial.state.worldId,
      catalog: bundle,
      sharedCatalogMatrices: sharedMatrices,
      stateJson,
      stateHash,
      version: 0,
      fencingToken: 'fence-1',
    });
    expect(inProcHydrate.kind).toBe('WorldHydrated');
    if (inProcHydrate.kind === 'WorldHydrated') {
      expect(inProcHydrate.hydratePerf?.cacheHit).toBe(true);
      expect(inProcHydrate.hydratePerf?.odPoolSpawnMs).toBe(0);
      expect(inProcHydrate.hydratePerf?.odMatrixComputeMs).toBe(0);
    }
    const hydratedDemand = peekStaticCatalogOdDemandTable(hostPrepared.catalog, RULES_VERSION);
    expect(hydratedDemand?.weeklyDemandMatrix.buffer).toBe(sharedMatrices.weeklyDemandBuffer);
    await inProcEngine.close();

    // 2. Real worker_threads comparison: SAB-hydrated worker vs cold worker produce identical Week 1 hash.
    const sabClient = new WorldWorkerClient({ computePoolSize: 2, defaultTimeoutMs: 60_000 });
    const coldClient = new WorldWorkerClient({ computePoolSize: 2, defaultTimeoutMs: 60_000 });
    try {
      const sabHydrated = await sabClient.request({
        kind: 'HydrateWorld',
        worldId: initial.state.worldId,
        catalog: bundle,
        sharedCatalogMatrices: sharedMatrices,
        stateJson,
        stateHash,
        version: 0,
        fencingToken: 'fence-sab',
      });
      expect(sabHydrated.kind).toBe('WorldHydrated');
      if (sabHydrated.kind === 'WorldHydrated') {
        expect(sabHydrated.hydratePerf?.cacheHit).toBe(true);
        expect(sabHydrated.hydratePerf?.odPoolSpawnMs).toBe(0);
        expect(sabHydrated.hydratePerf?.odMatrixComputeMs).toBe(0);
      }

      const coldHydrated = await coldClient.request({
        kind: 'HydrateWorld',
        worldId: initial.state.worldId,
        catalog: bundle,
        stateJson,
        stateHash,
        version: 0,
        fencingToken: 'fence-cold',
      });
      expect(coldHydrated.kind).toBe('WorldHydrated');

      const sabChunk = await sabClient.request({
        kind: 'ComputeChunk',
        worldId: initial.state.worldId,
        chunkId: 'chunk-sab-1',
        inputVersion: 0,
        fencingToken: 'fence-sab',
        targetMinute: asSimMinute(10_080),
        targetPhase: EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING,
        emitSnapshot: true,
      });
      const coldChunk = await coldClient.request({
        kind: 'ComputeChunk',
        worldId: initial.state.worldId,
        chunkId: 'chunk-cold-1',
        inputVersion: 0,
        fencingToken: 'fence-cold',
        targetMinute: asSimMinute(10_080),
        targetPhase: EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING,
        emitSnapshot: true,
      });

      expect(sabChunk.kind).toBe('ChunkComputed');
      expect(coldChunk.kind).toBe('ChunkComputed');
      if (sabChunk.kind === 'ChunkComputed' && coldChunk.kind === 'ChunkComputed') {
        expect(sabChunk.canonicalStateHash).toBe(coldChunk.canonicalStateHash);
        expect(sabChunk.snapshot?.stateHash).toBe(coldChunk.snapshot?.stateHash);
      }
    } finally {
      await sabClient.close();
      await coldClient.close();
    }
  }, 30_000);

  it('has 0 distance or gravity cell mismatches against BigInt reference on MVP-100 and high-demand/stratified pairs of real-iata-5000', () => {
    const checkCatalogPairs = (
      bundle: CatalogBundle,
      pairsToVerify: readonly (readonly [number, number])[],
    ): void => {
      clearStaticCatalogDemandCacheForTesting();
      clearCatalogDistanceCacheForTesting();

      const prepared = prepareSharedCatalogMatrices(bundle, RULES_VERSION, { cacheDir: null });
      const { catalog, demandTable } = prepared;
      const A = catalog.airportCount;

      let distanceMismatches = 0;
      let demandMismatches = 0;

      for (const [i, j] of pairsToVerify) {
        const origin = catalog.sortedAirports[i];
        const dest = catalog.sortedAirports[j];
        if (!origin || !dest) continue;
        const fastDist = catalog.distanceMatrix[i * A + j] ?? 0;
        const exactDistRaw = computeHaversineDistanceMeters(
          origin.latitudeMicrodeg,
          origin.longitudeMicrodeg,
          dest.latitudeMicrodeg,
          dest.longitudeMicrodeg,
        );
        const exactDist = exactDistRaw > 0 ? exactDistRaw : (1 as DistanceMeters);
        if (fastDist !== exactDist) {
          distanceMismatches += 1;
        }

        const exactWeekly = computeWeeklyOdDemand({
          origin,
          destination: dest,
          distanceMeters: exactDist,
        });
        const exactSplit = splitDemandBySegment(exactWeekly);
        const cellIdx = i * A + j;
        if (
          BigInt(demandTable.weeklyDemandMatrix[cellIdx] ?? 0) !== exactWeekly ||
          BigInt(demandTable.leisureDemandMatrix[cellIdx] ?? 0) !== exactSplit.leisure ||
          BigInt(demandTable.businessDemandMatrix[cellIdx] ?? 0) !== exactSplit.business ||
          BigInt(demandTable.premiumDemandMatrix[cellIdx] ?? 0) !== exactSplit.premium
        ) {
          demandMismatches += 1;
        }
      }

      expect(distanceMismatches).toBe(0);
      expect(demandMismatches).toBe(0);
    };

    // Exhaustive all 4,950 pairs on catalog-mvp-100-v1.json.
    const mvp = loadCatalogFixture(resolveMvp100CatalogFixturePath());
    const mvpPairs: [number, number][] = [];
    for (let i = 0; i < mvp.bundle.airports.length; i += 1) {
      for (let j = i + 1; j < mvp.bundle.airports.length; j += 1) {
        mvpPairs.push([i, j]);
      }
    }
    checkCatalogPairs(mvp.bundle, mvpPairs);

    // Top-50 highest-demand airports (all 1,225 pairs) + 5,000 deterministic strided pairs across all 3,436 airports.
    const real = loadCatalogFixture(resolveRealIata5000CatalogFixturePath());
    const sortedForIndices = [...real.bundle.airports].sort((a, b) =>
      a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
    );
    const A = sortedForIndices.length;
    const topByPop = sortedForIndices
      .map((apt, idx) => ({ idx, score: apt.populationCatchment * apt.incomeIndexBps }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 50)
      .map((x) => x.idx);

    const realPairs: [number, number][] = [];
    for (let a = 0; a < topByPop.length; a += 1) {
      const idxA = topByPop[a];
      if (idxA === undefined) continue;
      for (let b = a + 1; b < topByPop.length; b += 1) {
        const idxB = topByPop[b];
        if (idxB === undefined) continue;
        const i = Math.min(idxA, idxB);
        const j = Math.max(idxA, idxB);
        realPairs.push([i, j]);
      }
    }
    const stride = 1_171;
    for (let k = 0; k < 5_000; k += 1) {
      const i = (k * 97) % A;
      const j = (i + 1 + ((k * stride) % (A - 1))) % A;
      if (i !== j) {
        realPairs.push([Math.min(i, j), Math.max(i, j)]);
      }
    }
    checkCatalogPairs(real.bundle, realPairs);
  }, 60_000);
});
