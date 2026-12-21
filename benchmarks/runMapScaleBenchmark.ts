import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import {
  asAirlineId,
  buildGeographicPairKey,
  normalizeGeographicPair,
  type AirlineId,
  type AirportId,
  type RoutePairIndexItem,
} from '@airline-tycoon/shared';
import {
  loadCatalogFixture,
  resolveRealIata5000CatalogFixturePath,
} from '@airline-tycoon/database';
import {
  DEFAULT_MAP_LAYER_PREFERENCES,
  PairArcGeometryCache,
  buildUniformDashedPolylines,
  partitionMapRoutePairs,
  quantizeDashZoomBucket,
} from '@airline-tycoon/web/map/routePairs';
import type {
  MapAirportView,
  MapDebugBridge,
  MapProjectionMode,
  MapRouteLayerPreferences,
  PartitionedRoutePair,
} from '@airline-tycoon/web/map/types';
import { sampleProcessMemoryMb } from './profiler/stageProfiler.js';

declare global {
  interface Window {
    __AIRLINE_TYCOON_MAP_DEBUG__?: MapDebugBridge;
  }
}

const DEFAULT_SERVICE_TIERS = [500, 5_000, 10_000, 30_000, 100_000] as const;

interface SyntheticDirectedService {
  readonly airlineId: AirlineId;
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly kind:
    | 'own_committed'
    | 'own_queued'
    | 'own_unassigned'
    | 'own_queued_unassigned'
    | 'partner'
    | 'rival';
}

interface ProjectionScaleMetrics {
  readonly projection: MapProjectionMode;
  readonly coldGeometryBuildMs: number;
  readonly warmGeometryHitMs: number;
  readonly dashedResampleZoom2Ms: number;
  readonly dashedResampleZoom5Ms: number;
  readonly totalPolylineSegments: number;
  readonly dashedPolylineSegments: number;
  readonly geometryCacheEntries: number;
  readonly geometryCacheComputeCount: number;
}

interface TierMapScaleResult {
  readonly directedServiceCount: number;
  readonly uniquePairCount: number;
  readonly compressionRatio: number;
  readonly pickablePairCount: number;
  readonly layerPairCounts: Readonly<Record<string, number>>;
  readonly deduplicateMs: number;
  readonly partitionMs: number;
  readonly projections: readonly ProjectionScaleMetrics[];
  readonly memoryMb: {
    readonly heapUsedMb: number;
    readonly rssMb: number;
  };
}

interface BrowserGpuProbeResult {
  readonly renderer: string | null;
  readonly antialias: boolean | null;
  readonly viewport: string;
  readonly globeSteadyP50Ms: number;
  readonly globeSteadyP95Ms: number;
  readonly mercatorSteadyP50Ms: number;
  readonly mercatorSteadyP95Ms: number;
  readonly pausedIdleFrameDelta: number;
  readonly webglErrors: readonly string[];
}

interface MapScaleBenchmarkReport {
  readonly benchmark: 'p1-2-map-scale-and-deduplication';
  readonly catalogId: string;
  readonly airportCount: number;
  readonly environment: {
    readonly nodeVersion: string;
    readonly platform: string;
    readonly arch: string;
    readonly cpuModel: string;
    readonly logicalCpus: number;
    readonly totalSystemMemoryGb: number;
  };
  readonly tiers: readonly TierMapScaleResult[];
  readonly browserGpuProbe: BrowserGpuProbeResult | null;
}

function roundMs(ms: number): number {
  return Math.round(ms * 1000) / 1000;
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Generates a realistic multi-carrier hub-and-spoke + trunk directed service network over the
 * 3,436-airport real IATA catalog spanning all 9 `ROUTE_LAYER_IDS` / priority tiers.
 */
function generateSyntheticDirectedServices(
  airports: readonly MapAirportView[],
  directedCount: number,
  seed: number,
): {
  readonly services: readonly SyntheticDirectedService[];
  readonly draftPreviewPairs: readonly (readonly [AirportId, AirportId])[];
  readonly rivalOrder: readonly AirlineId[];
  readonly highlightedRivalIds: readonly AirlineId[];
} {
  const rng = createMulberry32(seed);
  const sortedByHub = [...airports].sort(
    (a, b) =>
      (b.movementsPerHour ?? 0) - (a.movementsPerHour ?? 0) ||
      (b.populationCatchment ?? 0) - (a.populationCatchment ?? 0) ||
      a.id.localeCompare(b.id),
  );
  const majorHubs = sortedByHub.slice(0, Math.min(80, sortedByHub.length));
  const secondaryHubs = sortedByHub.slice(0, Math.min(350, sortedByHub.length));

  const playerAirlineId = asAirlineId('AIRLINE_PLAYER');
  const partnerIds = [
    asAirlineId('AIRLINE_PARTNER_1'),
    asAirlineId('AIRLINE_PARTNER_2'),
    asAirlineId('AIRLINE_PARTNER_3'),
  ] as const;
  const rivalOrder = [
    asAirlineId('AIRLINE_AI_1'),
    asAirlineId('AIRLINE_AI_2'),
    asAirlineId('AIRLINE_AI_3'),
    asAirlineId('AIRLINE_AI_4'),
    asAirlineId('AIRLINE_AI_5'),
    asAirlineId('AIRLINE_AI_6'),
    asAirlineId('AIRLINE_AI_7'),
    asAirlineId('AIRLINE_AI_8'),
  ] as const;
  const highlightedRivalIds = [rivalOrder[0], rivalOrder[1]] as const;

  const firstAirport = sortedByHub[0];
  if (!firstAirport) {
    return { services: [], draftPreviewPairs: [], rivalOrder, highlightedRivalIds };
  }

  const pickEndpoint = (preferHubProb: number): AirportId => {
    const r = rng();
    const pool =
      r < preferHubProb
        ? majorHubs
        : r < preferHubProb + 0.35
          ? secondaryHubs
          : sortedByHub;
    const ap = pool[Math.floor(rng() * pool.length)] ?? firstAirport;
    return ap.id;
  };

  const services: SyntheticDirectedService[] = [];
  for (let i = 0; i < directedCount; i += 1) {
    const originId = pickEndpoint(0.55);
    let destinationId = pickEndpoint(0.32);
    if (destinationId === originId) {
      const fallback = sortedByHub[(i + 17) % sortedByHub.length] ?? firstAirport;
      const altFallback = sortedByHub[(i + 31) % sortedByHub.length] ?? firstAirport;
      destinationId = fallback.id === originId ? altFallback.id : fallback.id;
    }

    // Realistic carrier mix covering all 9 map tiers
    const roleRoll = rng();
    let airlineId: AirlineId;
    let kind: SyntheticDirectedService['kind'];
    if (roleRoll < 0.08) {
      airlineId = playerAirlineId;
      kind = 'own_committed';
    } else if (roleRoll < 0.10) {
      airlineId = playerAirlineId;
      kind = 'own_queued';
    } else if (roleRoll < 0.115) {
      airlineId = playerAirlineId;
      kind = 'own_unassigned';
    } else if (roleRoll < 0.125) {
      airlineId = playerAirlineId;
      kind = 'own_queued_unassigned';
    } else if (roleRoll < 0.25) {
      airlineId = partnerIds[Math.floor(rng() * partnerIds.length)] ?? partnerIds[0];
      kind = 'partner';
    } else {
      airlineId = rivalOrder[Math.floor(rng() * rivalOrder.length)] ?? rivalOrder[0];
      kind = 'rival';
    }

    services.push({ airlineId, originId, destinationId, kind });
  }

  const draftPreviewPairs: (readonly [AirportId, AirportId])[] = [];
  const h0 = majorHubs[0];
  const h1 = majorHubs[1];
  const h3 = majorHubs[3];
  const h4 = majorHubs[4];
  if (h0 && h1 && h3 && h4) {
    draftPreviewPairs.push([h0.id, h3.id]);
    draftPreviewPairs.push([h1.id, h4.id]);
  }

  return {
    services,
    draftPreviewPairs,
    rivalOrder,
    highlightedRivalIds,
  };
}

/**
 * Collapses `N` directed services across airlines into canonical undirected `{A, B}` `RoutePairIndexItem`s
 * (mirroring `buildRoutePairsIndex` canonical folding).
 */
function deduplicateDirectedServicesToPairs(
  services: readonly SyntheticDirectedService[],
): RoutePairIndexItem[] {
  const byPair = new Map<
    string,
    {
      readonly pairKey: string;
      readonly airportAId: AirportId;
      readonly airportBId: AirportId;
      hasOwnCommitted: boolean;
      hasOwnQueued: boolean;
      hasOwnUnassigned: boolean;
      hasOwnQueuedUnassigned: boolean;
      readonly partnerIds: Set<AirlineId>;
      readonly rivalIds: Set<AirlineId>;
    }
  >();

  for (const svc of services) {
    if (svc.originId === svc.destinationId) continue;
    const [airportAId, airportBId] = normalizeGeographicPair(svc.originId, svc.destinationId);
    const pairKey = buildGeographicPairKey(airportAId, airportBId);
    let rec = byPair.get(pairKey);
    if (!rec) {
      rec = {
        pairKey,
        airportAId,
        airportBId,
        hasOwnCommitted: false,
        hasOwnQueued: false,
        hasOwnUnassigned: false,
        hasOwnQueuedUnassigned: false,
        partnerIds: new Set<AirlineId>(),
        rivalIds: new Set<AirlineId>(),
      };
      byPair.set(pairKey, rec);
    }
    switch (svc.kind) {
      case 'own_committed':
        rec.hasOwnCommitted = true;
        break;
      case 'own_queued':
        rec.hasOwnQueued = true;
        break;
      case 'own_unassigned':
        rec.hasOwnUnassigned = true;
        break;
      case 'own_queued_unassigned':
        rec.hasOwnQueuedUnassigned = true;
        break;
      case 'partner':
        rec.partnerIds.add(svc.airlineId);
        break;
      case 'rival':
        rec.rivalIds.add(svc.airlineId);
        break;
    }
  }

  const items: RoutePairIndexItem[] = [];
  for (const rec of byPair.values()) {
    items.push({
      pairKey: rec.pairKey,
      airportAId: rec.airportAId,
      airportBId: rec.airportBId,
      hasOwnCommitted: rec.hasOwnCommitted,
      hasOwnQueued: rec.hasOwnQueued,
      hasOwnUnassigned: rec.hasOwnUnassigned && !rec.hasOwnCommitted && !rec.hasOwnQueued,
      hasOwnQueuedUnassigned:
        rec.hasOwnQueuedUnassigned &&
        !rec.hasOwnCommitted &&
        !rec.hasOwnQueued &&
        !rec.hasOwnUnassigned,
      partnerAirlineIds: [...rec.partnerIds],
      rivalAirlineIds: [...rec.rivalIds],
    });
  }
  return items;
}

function measureProjectionGeometry(
  allPairs: readonly PartitionedRoutePair[],
  dashedPairs: readonly PartitionedRoutePair[],
  projection: MapProjectionMode,
  catalogId: string,
): ProjectionScaleMetrics {
  const cache = new PairArcGeometryCache();
  const isDense = allPairs.length > 500;
  const zoom2 = quantizeDashZoomBucket(2.0);
  const zoom5 = quantizeDashZoomBucket(5.0);

  let totalPolylineSegments = 0;
  const tCold0 = performance.now();
  for (const pair of allPairs) {
    const segs = cache.getSegments({
      catalogId,
      pairKey: pair.pairKey,
      origin: pair.origin,
      destination: pair.destination,
      projection,
      lineStyle: pair.lineStyle,
      isDense,
      zoom: zoom2,
    });
    totalPolylineSegments += segs.length;
  }
  const coldGeometryBuildMs = roundMs(performance.now() - tCold0);

  // Warm cache hit pass (simulating filter/selection updates with cached pair arcs)
  const tWarm0 = performance.now();
  for (const pair of allPairs) {
    cache.getSegments({
      catalogId,
      pairKey: pair.pairKey,
      origin: pair.origin,
      destination: pair.destination,
      projection,
      lineStyle: pair.lineStyle,
      isDense,
      zoom: zoom2,
    });
  }
  const warmGeometryHitMs = roundMs(performance.now() - tWarm0);

  // Measure uniform pixel dash resampling across dashed/dotted tiers at zoom 2 and zoom 5
  let dashedPolylineSegments = 0;
  const tDash2 = performance.now();
  for (const pair of dashedPairs) {
    const solid = cache.getSegments({
      catalogId,
      pairKey: pair.pairKey,
      origin: pair.origin,
      destination: pair.destination,
      projection,
      lineStyle: 'solid',
      isDense,
      zoom: zoom2,
    });
    const resampled = buildUniformDashedPolylines(solid, {
      projection,
      zoom: zoom2,
      dashPx: pair.lineStyle === 'dotted' ? 7 : 9,
      gapPx: 6,
    });
    dashedPolylineSegments += resampled.length;
  }
  const dashedResampleZoom2Ms = roundMs(performance.now() - tDash2);

  const tDash5 = performance.now();
  for (const pair of dashedPairs) {
    cache.getSegments({
      catalogId,
      pairKey: pair.pairKey,
      origin: pair.origin,
      destination: pair.destination,
      projection,
      lineStyle: pair.lineStyle,
      isDense,
      zoom: zoom5,
    });
  }
  const dashedResampleZoom5Ms = roundMs(performance.now() - tDash5);

  const stats = cache.getStats();
  return {
    projection,
    coldGeometryBuildMs,
    warmGeometryHitMs,
    dashedResampleZoom2Ms,
    dashedResampleZoom5Ms,
    totalPolylineSegments,
    dashedPolylineSegments,
    geometryCacheEntries: stats.size,
    geometryCacheComputeCount: stats.computeCount,
  };
}

async function runOptionalBrowserGpuProbe(): Promise<BrowserGpuProbeResult | null> {
  const distDir = path.resolve(process.cwd(), 'apps', 'web', 'dist');
  if (!fs.existsSync(path.join(distDir, 'index.html'))) {
    return null;
  }

  let chromiumLauncher: { launch: (opts: Record<string, unknown>) => Promise<unknown> } | null;
  try {
    const pw = (await import('@playwright/test')) as {
      chromium?: { launch: (opts: Record<string, unknown>) => Promise<unknown> };
    };
    chromiumLauncher = pw.chromium ?? null;
  } catch {
    chromiumLauncher = null;
  }
  if (!chromiumLauncher) return null;

  const mimeTypes: Readonly<Record<string, string>> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
    const full = path.resolve(distDir, rel);
    if (!full.startsWith(distDir) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(full).toLowerCase();
    res.writeHead(200, { 'Content-Type': mimeTypes[ext] ?? 'application/octet-stream' });
    fs.createReadStream(full).pipe(res);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const addr = server.address();
  const port = addr && typeof addr !== 'string' ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${String(port)}`;

  const isCi = process.env.CI === 'true';
  const launchArgs = isCi
    ? [
        '--ignore-gpu-blocklist',
        '--enable-webgl',
        '--use-gl=angle',
        '--use-angle=swiftshader',
        '--enable-unsafe-swiftshader',
      ]
    : ['--ignore-gpu-blocklist', '--enable-webgl', '--enable-unsafe-swiftshader'];

  const browser = (await chromiumLauncher.launch({
    headless: true,
    ...(isCi ? {} : { channel: 'chromium' }),
    args: launchArgs,
  })) as {
    newPage: (opts?: Record<string, unknown>) => Promise<{
      goto: (url: string, opts?: Record<string, unknown>) => Promise<unknown>;
      waitForFunction: (fn: unknown, arg?: unknown, opts?: Record<string, unknown>) => Promise<unknown>;
      evaluate: <T>(fn: () => T) => Promise<T>;
      getByTestId: (id: string) => { click: () => Promise<void> };
      waitForTimeout: (ms: number) => Promise<void>;
    }>;
    close: () => Promise<void>;
  };

  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 840 } });
    await page.goto(`${baseUrl}/?prototype=globe`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () => {
        const t = window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry();
        return Boolean(t && t.webgl2Supported && t.workerLoaded && t.styleLoaded);
      },
      undefined,
      { timeout: 60_000 },
    );

    const initTelemetry = await page.evaluate(
      () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry() ?? null,
    );
    const isSoftware =
      isCi ||
      /swiftshader|llvmpipe|softpipe|mesa offscreen|software/i.test(
        initTelemetry?.webglRenderer ?? '',
      );
    const warmupFrames = isSoftware ? 3 : 5;
    const steadyFrames = isSoftware ? 8 : 30;
    const frameTimeoutMs = isSoftware ? 60_000 : 30_000;

    const waitFrames = async (delta: number): Promise<void> => {
      const start = await page.evaluate(
        () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry()?.frameCount ?? 0,
      );
      await page.waitForFunction(
        (target: number) => (window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry()?.frameCount ?? 0) >= target,
        start + delta,
        { timeout: frameTimeoutMs },
      );
    };

    // Globe steady-state
    await waitFrames(warmupFrames);
    await page.evaluate(() => {
      window.__AIRLINE_TYCOON_MAP_DEBUG__?.resetFrameStats();
    });
    await waitFrames(steadyFrames);
    const globeStats = await page.evaluate(() => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry() ?? null);

    // Mercator steady-state
    await page.evaluate(() => {
      window.__AIRLINE_TYCOON_MAP_DEBUG__?.setProjection('mercator');
    });
    await waitFrames(warmupFrames);
    await page.evaluate(() => {
      window.__AIRLINE_TYCOON_MAP_DEBUG__?.resetFrameStats();
    });
    await waitFrames(steadyFrames);
    const mercatorStats = await page.evaluate(() => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry() ?? null);

    // Pause playback and assert flat idle frameCount over 600ms
    await page.getByTestId('playback-toggle').click();
    await page.waitForTimeout(250);
    const idleBefore = await page.evaluate(
      () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry()?.frameCount ?? 0,
    );
    await page.waitForTimeout(600);
    const idleAfter = await page.evaluate(
      () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry()?.frameCount ?? 0,
    );

    return {
      renderer: globeStats?.webglRenderer ?? null,
      antialias: globeStats?.webglAntialiasActual ?? null,
      viewport: '1280x840',
      globeSteadyP50Ms: globeStats?.p50FrameMs ?? 0,
      globeSteadyP95Ms: globeStats?.p95FrameMs ?? 0,
      mercatorSteadyP50Ms: mercatorStats?.p50FrameMs ?? 0,
      mercatorSteadyP95Ms: mercatorStats?.p95FrameMs ?? 0,
      pausedIdleFrameDelta: idleAfter - idleBefore,
      webglErrors: [...(globeStats?.errors ?? []), ...(mercatorStats?.errors ?? [])],
    };
  } finally {
    await browser.close();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
}

async function main(): Promise<void> {
  const skipBrowser = process.argv.includes('--cpu-only');
  const loaded = loadCatalogFixture(resolveRealIata5000CatalogFixturePath());
  const airports: MapAirportView[] = loaded.bundle.airports.map((ap) => ({
    id: ap.id,
    iataCode: ap.iataCode,
    icaoCode: ap.icaoCode,
    name: ap.name,
    city: ap.city,
    country: ap.country,
    region: ap.region,
    lon: ap.longitudeMicrodeg / 1_000_000,
    lat: ap.latitudeMicrodeg / 1_000_000,
    isHub: ap.movementsPerHour >= 90,
    movementsPerHour: ap.movementsPerHour,
    populationCatchment: ap.populationCatchment,
  }));
  const airportById = new Map<string, MapAirportView>();
  for (const ap of airports) {
    airportById.set(ap.id, ap);
  }

  const tiers: TierMapScaleResult[] = [];
  for (const directedServiceCount of DEFAULT_SERVICE_TIERS) {
    if (typeof global.gc === 'function') {
      global.gc();
    }
    const generated = generateSyntheticDirectedServices(
      airports,
      directedServiceCount,
      0x120000 + directedServiceCount,
    );

    const tDedup0 = performance.now();
    const pairIndexItems = deduplicateDirectedServicesToPairs(generated.services);
    const deduplicateMs = roundMs(performance.now() - tDedup0);

    const selectedPairKey = pairIndexItems[0]?.pairKey ?? null;
    const prefs: MapRouteLayerPreferences = {
      ...DEFAULT_MAP_LAYER_PREFERENCES,
      highlightedRivalIds: generated.highlightedRivalIds,
    };

    const tPart0 = performance.now();
    const partitioned = partitionMapRoutePairs({
      routePairs: pairIndexItems,
      airportById,
      preferences: prefs,
      accentColorHex: '#C9A66B',
      selectedPairKey,
      draftPreviewPairs: generated.draftPreviewPairs,
      rivalOrder: generated.rivalOrder,
    });
    const partitionMs = roundMs(performance.now() - tPart0);

    const allPairs = [...partitioned.byPairKey.values()];
    const dashedPairs = [
      ...partitioned.ownQueued,
      ...partitioned.ownQueuedUnassigned,
      ...partitioned.draftPreview,
      ...partitioned.selected.filter((p) => p.lineStyle === 'dashed'),
    ];
    const pickablePairCount =
      partitioned.selected.length +
      partitioned.ownCommitted.length +
      partitioned.ownQueued.length +
      partitioned.ownUnassigned.length +
      partitioned.ownQueuedUnassigned.length +
      partitioned.partner.length +
      partitioned.rivalHighlighted.length;

    const layerPairCounts: Record<string, number> = {
      'route-pairs-selected': partitioned.selected.length,
      'route-pairs-own-committed': partitioned.ownCommitted.length,
      'route-pairs-own-queued': partitioned.ownQueued.length,
      'route-pairs-own-unassigned': partitioned.ownUnassigned.length,
      'route-pairs-own-queued-unassigned': partitioned.ownQueuedUnassigned.length,
      'route-pairs-partner': partitioned.partner.length,
      'route-pairs-rival-highlighted': partitioned.rivalHighlighted.length,
      'route-pairs-rival-ordinary': partitioned.rivalOrdinary.length,
      'route-pairs-draft-preview': partitioned.draftPreview.length,
    };

    const mercatorMetrics = measureProjectionGeometry(
      allPairs,
      dashedPairs,
      'mercator',
      loaded.bundle.catalogId,
    );
    const globeMetrics = measureProjectionGeometry(
      allPairs,
      dashedPairs,
      'globe',
      loaded.bundle.catalogId,
    );

    const mem = sampleProcessMemoryMb();
    tiers.push({
      directedServiceCount,
      uniquePairCount: partitioned.byPairKey.size,
      compressionRatio:
        partitioned.byPairKey.size > 0
          ? Math.round((directedServiceCount / partitioned.byPairKey.size) * 100) / 100
          : 0,
      pickablePairCount,
      layerPairCounts,
      deduplicateMs,
      partitionMs,
      projections: [mercatorMetrics, globeMetrics],
      memoryMb: {
        heapUsedMb: mem.heapUsedMb,
        rssMb: mem.rssMb,
      },
    });
  }

  const browserGpuProbe = skipBrowser ? null : await runOptionalBrowserGpuProbe();
  const cpus = os.cpus();
  const report: MapScaleBenchmarkReport = {
    benchmark: 'p1-2-map-scale-and-deduplication',
    catalogId: loaded.bundle.catalogId,
    airportCount: airports.length,
    environment: {
      nodeVersion: process.version,
      platform: os.platform(),
      arch: os.arch(),
      cpuModel: cpus[0]?.model ?? 'unknown',
      logicalCpus: cpus.length,
      totalSystemMemoryGb: Math.round((os.totalmem() / (1024 ** 3)) * 10) / 10,
    },
    tiers,
    browserGpuProbe,
  };

  console.log(JSON.stringify(report, null, 2));
}

void main();
