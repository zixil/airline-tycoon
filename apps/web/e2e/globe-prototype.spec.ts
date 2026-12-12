import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type {
  CardinalProbeScreenMeasurement,
  MapDebugBridge,
  MapRuntimeTelemetry,
} from '../src/map/types.js';

declare global {
  interface Window {
    __AIRLINE_TYCOON_MAP_DEBUG__?: MapDebugBridge;
  }
}

const WEB_ROOT = path.resolve(import.meta.dirname, '..');
const DIST_DIR = path.resolve(WEB_ROOT, 'dist');
const WORKSPACE_ROOT = path.resolve(WEB_ROOT, '..', '..');
const IS_CI = process.env.CI === 'true';

function isSoftwareWebGLRenderer(renderer: string | null): boolean {
  if (!renderer) {
    return false;
  }
  return /swiftshader|llvmpipe|softpipe|mesa offscreen|software/i.test(renderer);
}

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.geojson': 'application/geo+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.wasm': 'application/wasm',
};

interface StaticServerHandle {
  readonly baseUrl: string;
  readonly requests: string[];
  close(): Promise<void>;
}

async function startDistStaticServer(distDir: string): Promise<StaticServerHandle> {
  if (!fs.existsSync(path.join(distDir, 'index.html'))) {
    throw new Error(
      `Production Vite build not found at ${distDir}. Run "pnpm --filter @airline-tycoon/web build" first.`,
    );
  }

  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    requests.push(reqUrl.pathname);

    const relPath = reqUrl.pathname === '/' ? 'index.html' : reqUrl.pathname.replace(/^\/+/, '');
    const candidate = path.resolve(distDir, relPath);
    if (!candidate.startsWith(distDir) || !fs.existsSync(candidate) || fs.statSync(candidate).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }

    const ext = path.extname(candidate).toLowerCase();
    const mime = MIME_TYPES[ext] ?? 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-cache' });
    fs.createReadStream(candidate).pipe(res);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind local static server');
  }

  return {
    baseUrl: `http://127.0.0.1:${String(addr.port)}`,
    requests,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}

interface NetworkGuard {
  readonly blockedExternal: string[];
  readonly localWorkerRequests: string[];
}

async function attachOfflineNetworkGuard(page: Page): Promise<NetworkGuard> {
  const blockedExternal: string[] = [];
  const localWorkerRequests: string[] = [];

  await page.route('**/*', async (route) => {
    const urlStr = route.request().url();
    if (urlStr.startsWith('data:') || urlStr.startsWith('blob:')) {
      await route.continue();
      return;
    }
    const parsed = new URL(urlStr);
    const isLoopback =
      parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
    if (!isLoopback) {
      blockedExternal.push(urlStr);
      await route.abort('internetdisconnected');
      return;
    }
    if (parsed.pathname.includes('maplibre-gl-worker')) {
      localWorkerRequests.push(parsed.pathname);
    }
    await route.continue();
  });

  return { blockedExternal, localWorkerRequests };
}

async function waitForMapReady(
  page: Page,
  timeoutMs = IS_CI ? 60_000 : 25_000,
): Promise<MapRuntimeTelemetry> {
  await page.waitForFunction(
    () => {
      const t = window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry();
      return Boolean(t && t.webgl2Supported && t.workerLoaded && t.styleLoaded);
    },
    undefined,
    { timeout: timeoutMs },
  );
  const telemetry = await page.evaluate(
    () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry() ?? null,
  );
  if (!telemetry) {
    throw new Error('Expected map telemetry handle');
  }
  return telemetry;
}

function angularDiffDeg(a: number, b: number): number {
  const na = ((a % 360) + 360) % 360;
  const nb = ((b % 360) + 360) % 360;
  const diff = Math.abs(na - nb);
  return Math.min(diff, 360 - diff);
}

test.describe('M2-C Offline MapLibre v6 + deck.gl v9 Globe Prototype Verification', () => {
  test('production build: 1,000 aircraft / 5,000 routes, zero external network, worker loading, projection toggle & bilingual UI', async ({
    page,
  }) => {
    test.setTimeout(IS_CI ? 240_000 : 120_000);
    const server = await startDistStaticServer(DIST_DIR);
    const guard = await attachOfflineNetworkGuard(page);
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];

    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });

    try {
      await page.goto(`${server.baseUrl}/?prototype=globe`, { waitUntil: 'domcontentloaded' });
      const initialTelemetry = await waitForMapReady(page);

      expect(initialTelemetry.webgl2Supported).toBe(true);
      expect(initialTelemetry.workerLoaded).toBe(true);
      expect(initialTelemetry.styleLoaded).toBe(true);
      expect(initialTelemetry.interleaved).toBe(true);
      expect(initialTelemetry.projection).toBe('globe');
      expect(initialTelemetry.airportCount).toBe(100);
      expect(initialTelemetry.routeCount).toBe(5000);
      // Must exceed 5,000 because trans-Pacific antimeridian routes split into 2 segments
      expect(initialTelemetry.routeSegmentCount).toBeGreaterThan(5000);
      expect(initialTelemetry.activeFlightCount).toBe(1000);
      expect(initialTelemetry.domAirportMarkerCount).toBe(0);
      expect(initialTelemetry.errors).toEqual([]);

      // Verify zero per-airport DOM markers exist
      const domMarkers = await page.locator('.maplibregl-marker').count();
      expect(domMarkers).toBe(0);

      // Verify Vite production build loaded local bundled maplibre-gl-worker asset
      expect(guard.localWorkerRequests.length).toBeGreaterThanOrEqual(1);
      expect(
        server.requests.some((p) => p.includes('maplibre-gl-worker') && p.endsWith('.mjs')),
      ).toBe(true);

      // Detect CI / software rasterizer (SwiftShader / llvmpipe) to keep hardware GPU samples
      // at 35/30 frames while giving x64 and ARM64 software-WebGL runners safe sample & timeout budgets.
      const isSoftwareRasterizer =
        IS_CI || isSoftwareWebGLRenderer(initialTelemetry.webglRenderer);
      if (isSoftwareRasterizer) {
        test.setTimeout(240_000);
      }
      const frameWaitTimeoutMs = isSoftwareRasterizer ? 60_000 : 25_000;
      const warmupFrames = isSoftwareRasterizer ? 3 : 5;
      const steadyGlobeFrames = isSoftwareRasterizer ? 8 : 35;
      const steadyMercatorFrames = isSoftwareRasterizer ? 8 : 30;

      // Run warmup frames, reset stats, then measure steady-state frames in 3D Globe mode
      const warmupEndGlobe = initialTelemetry.frameCount + warmupFrames;
      await page.waitForFunction(
        (targetFrames) => {
          const t = window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry();
          return Boolean(t && t.frameCount >= targetFrames);
        },
        warmupEndGlobe,
        { timeout: frameWaitTimeoutMs },
      );
      await page.evaluate(() => {
        window.__AIRLINE_TYCOON_MAP_DEBUG__?.resetFrameStats();
      });
      const steadyStartGlobe =
        (await page.evaluate(
          () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry()?.frameCount ?? 0,
        )) + steadyGlobeFrames;
      await page.waitForFunction(
        (targetFrames) => {
          const t = window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry();
          return Boolean(t && t.frameCount >= targetFrames);
        },
        steadyStartGlobe,
        { timeout: frameWaitTimeoutMs },
      );

      const globeTelemetry = await page.evaluate(
        () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry() ?? null,
      );
      expect(globeTelemetry).not.toBeNull();
      expect(globeTelemetry?.frameCount ?? 0).toBeGreaterThanOrEqual(steadyStartGlobe);
      expect(globeTelemetry?.p50FrameMs ?? 0).toBeGreaterThan(0);
      expect(globeTelemetry?.errors).toEqual([]);

      // Switch projection globe -> mercator via UI control, run warmups, and measure steady-state frames
      await page.getByTestId('projection-select').selectOption('mercator');
      await page.waitForFunction(
        () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry()?.projection === 'mercator',
        undefined,
        { timeout: frameWaitTimeoutMs },
      );
      const warmupEndMercator =
        (await page.evaluate(
          () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry()?.frameCount ?? 0,
        )) + warmupFrames;
      await page.waitForFunction(
        (targetFrames) => {
          const t = window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry();
          return Boolean(t && t.frameCount >= targetFrames);
        },
        warmupEndMercator,
        { timeout: frameWaitTimeoutMs },
      );
      await page.evaluate(() => {
        window.__AIRLINE_TYCOON_MAP_DEBUG__?.resetFrameStats();
      });
      const steadyStartMercator =
        (await page.evaluate(
          () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry()?.frameCount ?? 0,
        )) + steadyMercatorFrames;
      await page.waitForFunction(
        (targetFrames) => {
          const t = window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry();
          return Boolean(t && t.frameCount >= targetFrames);
        },
        steadyStartMercator,
        { timeout: frameWaitTimeoutMs },
      );

      const mercatorTelemetry = await page.evaluate(
        () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry() ?? null,
      );
      expect(mercatorTelemetry?.projection).toBe('mercator');
      expect(mercatorTelemetry?.activeFlightCount).toBe(1000);
      expect(mercatorTelemetry?.frameCount ?? 0).toBeGreaterThanOrEqual(steadyStartMercator);
      expect(mercatorTelemetry?.p50FrameMs ?? 0).toBeGreaterThan(0);
      expect(mercatorTelemetry?.errors).toEqual([]);

      if (!isSoftwareRasterizer) {
        // Hardware-GPU interactive frame-time guardrails (kept separate from software SwiftShader CI runs)
        expect(globeTelemetry?.p95FrameMs ?? Number.POSITIVE_INFINITY).toBeLessThan(120);
        expect(mercatorTelemetry?.p95FrameMs ?? Number.POSITIVE_INFINITY).toBeLessThan(120);
      }

      // Switch back to globe
      await page.getByTestId('projection-select').selectOption('globe');
      await page.waitForFunction(
        () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry()?.projection === 'globe',
        undefined,
        { timeout: frameWaitTimeoutMs },
      );

      // Switch UI language en -> zh-CN offline and verify localized map controls & zero network calls
      await page.locator('#language-select').selectOption('zh-CN');
      await expect(page.getByRole('heading', { name: '航空大亨' })).toBeVisible();
      await expect(page.getByTestId('map-worker-status')).toContainText('就绪');
      const docLang = await page.evaluate(() => document.documentElement.lang);
      expect(docLang).toBe('zh-CN');

      // Pause playback and verify simMinute stops advancing, React stops calling adapter.update(),
      // and the WebGL render loop settles genuinely idle (synchronized to browser RAF + dynamic p95).
      const waitForBrowserDoubleRaf = async () => {
        await page.evaluate(
          () =>
            new Promise<void>((resolve) => {
              window.requestAnimationFrame(() => {
                window.requestAnimationFrame(() => {
                  resolve();
                });
              });
            }),
        );
      };

      await page.getByTestId('playback-toggle').click();
      // Confirm React has committed the paused state (zh-CN locale is active above -> '播放')
      await expect(page.getByTestId('playback-toggle')).toHaveText(/^(播放|Play)$/);
      const pausedTextA = await page.getByTestId('sim-minute-label').textContent();

      // Let any already-queued browser frame paint complete before sampling baseline counts
      await waitForBrowserDoubleRaf();
      const baselineTelemetry = await page.evaluate(
        () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry() ?? null,
      );
      expect(baselineTelemetry).not.toBeNull();

      let prevFrames = baselineTelemetry?.frameCount ?? 0;
      let prevUpdates = baselineTelemetry?.updateCount ?? 0;
      let observedP95FrameMs = Math.max(
        globeTelemetry?.p95FrameMs ?? 0,
        mercatorTelemetry?.p95FrameMs ?? 0,
        baselineTelemetry?.p95FrameMs ?? 0,
      );

      const settleDeadlineMs = Date.now() + (isSoftwareRasterizer ? 25_000 : 5_000);
      let settledPausedFrames = -1;
      let settledUpdateCount = -1;
      let unchangedStreak = 0;

      while (Date.now() < settleDeadlineMs) {
        const stepMs = isSoftwareRasterizer
          ? Math.max(900, Math.ceil((observedP95FrameMs || 1000) * 1.25))
          : 350;
        await page.waitForTimeout(stepMs);
        await waitForBrowserDoubleRaf();

        const current = await page.evaluate(
          () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry() ?? null,
        );
        const currentFrames = current?.frameCount ?? 0;
        const currentUpdates = current?.updateCount ?? 0;
        observedP95FrameMs = Math.max(observedP95FrameMs, current?.p95FrameMs ?? 0);

        if (currentFrames === prevFrames && currentUpdates === prevUpdates) {
          unchangedStreak += 1;
          if ((current?.isMapIdle === true && unchangedStreak >= 1) || unchangedStreak >= 2) {
            settledPausedFrames = currentFrames;
            settledUpdateCount = currentUpdates;
            break;
          }
        } else {
          prevFrames = currentFrames;
          prevUpdates = currentUpdates;
          unchangedStreak = 0;
        }
      }

      expect(settledPausedFrames).toBeGreaterThan(0);
      expect(settledUpdateCount).toBeGreaterThanOrEqual(0);

      const obsMs = isSoftwareRasterizer
        ? Math.max(1_500, Math.ceil((observedP95FrameMs || 1000) * 1.4))
        : 600;
      await page.waitForTimeout(obsMs);
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            window.requestAnimationFrame(() => {
              resolve();
            });
          }),
      );

      const pausedTextB = await page.getByTestId('sim-minute-label').textContent();
      const postObsTelemetry = await page.evaluate(
        () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry() ?? null,
      );
      const pausedFramesB = postObsTelemetry?.frameCount ?? 0;
      const pausedUpdateCountB = postObsTelemetry?.updateCount ?? -1;

      expect(pausedTextB).toBe(pausedTextA);
      expect(pausedUpdateCountB).toBe(settledUpdateCount);
      expect(pausedFramesB).toBe(settledPausedFrames);

      // Report measured metrics cleanly to test log for ADR 0003
      console.log(
        '[M2C_METRICS_PRODUCTION]',
        JSON.stringify({
          runtime: {
            node: process.version,
            platform: process.platform,
            arch: process.arch,
            cpus: os.cpus().length,
            cpuModel: os.cpus()[0]?.model ?? 'unknown',
          },
          isSoftwareRasterizer,
          steadyGlobeFrames,
          steadyMercatorFrames,
          workerUrl: globeTelemetry?.workerUrl,
          workerRequests: guard.localWorkerRequests,
          webglAntialiasActual: globeTelemetry?.webglAntialiasActual,
          webglRenderer: globeTelemetry?.webglRenderer,
          globe: {
            frameCount: globeTelemetry?.frameCount,
            avgFrameMs: globeTelemetry?.avgFrameMs,
            p50FrameMs: globeTelemetry?.p50FrameMs,
            p95FrameMs: globeTelemetry?.p95FrameMs,
            routeCount: globeTelemetry?.routeCount,
            routeSegmentCount: globeTelemetry?.routeSegmentCount,
            activeFlightCount: globeTelemetry?.activeFlightCount,
          },
          mercator: {
            frameCount: mercatorTelemetry?.frameCount,
            avgFrameMs: mercatorTelemetry?.avgFrameMs,
            p50FrameMs: mercatorTelemetry?.p50FrameMs,
            p95FrameMs: mercatorTelemetry?.p95FrameMs,
          },
          pauseSettle: {
            observedP95FrameMs,
            settledUpdateCount,
            settledPausedFrames,
            postObsUpdateCount: pausedUpdateCountB,
            postObsFrames: pausedFramesB,
            isMapIdle: postObsTelemetry?.isMapIdle ?? false,
          },
          blockedExternalCount: guard.blockedExternal.length,
        }),
      );

      expect(guard.blockedExternal).toEqual([]);
      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await server.close();
    }
  });

  test('production build: N/E/S/W cardinal headings across 0, +35, -35, +60 latitudes, globe occlusion & orientation modes', async ({
    page,
  }) => {
    const server = await startDistStaticServer(DIST_DIR);
    const guard = await attachOfflineNetworkGuard(page);
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });

    try {
      await page.goto(`${server.baseUrl}/?prototype=globe`, { waitUntil: 'domcontentloaded' });
      await waitForMapReady(page);

      // Switch to Cardinal N/E/S/W inspection rig
      await page.getByTestId('dataset-mode-select').selectOption('cardinal');
      await page.waitForFunction(
        () => (window.__AIRLINE_TYCOON_MAP_DEBUG__?.measureCardinalProbes().length ?? 0) === 17,
      );

      // 1) Measure in Mercator (north-up, bearing=0) across 0, +35, -35, +60
      await page.getByTestId('projection-select').selectOption('mercator');
      await page.evaluate(() => {
        window.__AIRLINE_TYCOON_MAP_DEBUG__?.setCamera({
          centerLon: 0,
          centerLat: 15,
          zoom: 1.3,
          bearing: 0,
          pitch: 0,
        });
      });
      await page.waitForTimeout(250);

      const mercatorProbes: readonly CardinalProbeScreenMeasurement[] = await page.evaluate(
        () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.measureCardinalProbes() ?? [],
      );
      expect(mercatorProbes).toHaveLength(17);

      const expectedBearings: Readonly<Record<'N' | 'E' | 'S' | 'W', number>> = {
        N: 0,
        E: 90,
        S: 180,
        W: 270,
      };
      const expectedDeckAngles: Readonly<Record<'N' | 'E' | 'S' | 'W', number>> = {
        N: 0,
        E: 270,
        S: 180,
        W: 90,
      };

      for (const probe of mercatorProbes) {
        if (probe.id === 'probe-farside-N') continue;
        expect(probe.visibleHemisphere).toBe(true);
        expect(
          angularDiffDeg(probe.projectedScreenHeadingDeg, expectedBearings[probe.cardinal]),
        ).toBeLessThan(0.5);
        expect(
          angularDiffDeg(probe.appliedIconAngleDeg, expectedDeckAngles[probe.cardinal]),
        ).toBeLessThan(0.5);
      }

      // 2) Measure in 3D Globe centered on prime meridian (lon=0, lat=15)
      await page.getByTestId('projection-select').selectOption('globe');
      await page.evaluate(() => {
        window.__AIRLINE_TYCOON_MAP_DEBUG__?.setCamera({
          centerLon: 0,
          centerLat: 15,
          zoom: 1.4,
          bearing: 0,
          pitch: 0,
        });
      });
      await page.waitForTimeout(300);

      const globeProbesNorthUp = await page.evaluate(
        () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.measureCardinalProbes() ?? [],
      );
      const farProbe = globeProbesNorthUp.find((p) => p.id === 'probe-farside-N');
      expect(farProbe?.visibleHemisphere).toBe(false);

      // Verify near-side probes on equator/mid/high latitudes are visible and capture real spherical meridian convergence
      const lat60NorthProbe = globeProbesNorthUp.find((p) => p.id === 'probe-latp60-N');
      expect(lat60NorthProbe?.visibleHemisphere).toBe(true);
      // At +60°N and lon=-18° (west of camera meridian 0°), true North converges clockwise toward the North Pole (> 0° screen bearing)
      expect(lat60NorthProbe?.projectedScreenHeadingDeg ?? 0).toBeGreaterThan(5);
      expect(lat60NorthProbe?.projectedScreenHeadingDeg ?? 0).toBeLessThan(35);

      // 3) Rotate globe camera bearing by +45° and confirm billboard-projected heading tracks camera rotation
      await page.evaluate(() => {
        window.__AIRLINE_TYCOON_MAP_DEBUG__?.setCamera({
          centerLon: 0,
          centerLat: 0,
          zoom: 1.5,
          bearing: 45,
          pitch: 0,
        });
      });
      await page.waitForTimeout(250);
      const globeProbesRotated = await page.evaluate(
        () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.measureCardinalProbes() ?? [],
      );
      const eqNorthRot = globeProbesRotated.find((p) => p.id === 'probe-latp0-N');
      // With map rotated +45° CW, North moves ~45° CCW on screen (~315°)
      expect(angularDiffDeg(eqNorthRot?.projectedScreenHeadingDeg ?? 0, 315)).toBeLessThan(8);

      // 4) Switch to surface-flat (billboard: false) orientation mode and ensure zero WebGL errors
      await page.getByTestId('orientation-mode-select').selectOption('surface-flat');
      await page.waitForTimeout(250);
      const flatTelemetry = await page.evaluate(
        () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry() ?? null,
      );
      expect(flatTelemetry?.iconOrientationMode).toBe('surface-flat');
      expect(flatTelemetry?.errors).toEqual([]);

      console.log(
        '[M2C_CARDINAL_PROBES]',
        JSON.stringify({
          mercatorSample: mercatorProbes.filter((p) => p.latitudeBandDeg === 60 || p.latitudeBandDeg === 0),
          globeNorthUpSample: globeProbesNorthUp.filter(
            (p) => p.latitudeBandDeg === 60 || p.latitudeBandDeg === 0 || p.latitudeBandDeg === -35,
          ),
          globeBearing45EqN: eqNorthRot,
          farSideVisible: farProbe?.visibleHemisphere,
        }),
      );

      expect(guard.blockedExternal).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await server.close();
    }
  });

  test('Vite dev server: verifies offline MapLibre worker loading in development mode', async ({
    page,
  }) => {
    const portProbe = http.createServer();
    await new Promise<void>((resolve) => {
      portProbe.listen(0, '127.0.0.1', () => {
        resolve();
      });
    });
    const probeAddr = portProbe.address();
    const devPort = probeAddr && typeof probeAddr !== 'string' ? probeAddr.port : 4179;
    await new Promise<void>((resolve) => {
      portProbe.close(() => {
        resolve();
      });
    });

    const viteBin = path.resolve(WORKSPACE_ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
    const child: ChildProcess = spawn(
      process.execPath,
      [viteBin, '--configLoader', 'native', '--bypass-lock', '--host', '127.0.0.1', '--port', String(devPort), '--strictPort'],
      {
        cwd: WEB_ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    const guard = await attachOfflineNetworkGuard(page);
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });

    try {
      // Wait for Vite dev server to accept connections (up to 60s for cold CI starts)
      const devUrl = `http://127.0.0.1:${String(devPort)}`;
      let ready = false;
      for (let attempt = 0; attempt < 240; attempt += 1) {
        try {
          const resp = await fetch(devUrl);
          if (resp.ok) {
            ready = true;
            break;
          }
        } catch {
          // Server still starting
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      expect(ready).toBe(true);

      await page.goto(`${devUrl}/?prototype=globe`, { waitUntil: 'domcontentloaded' });
      const devTelemetry = await waitForMapReady(page);

      expect(devTelemetry.webgl2Supported).toBe(true);
      expect(devTelemetry.workerLoaded).toBe(true);
      expect(devTelemetry.styleLoaded).toBe(true);
      expect(devTelemetry.activeFlightCount).toBe(1000);
      expect(devTelemetry.routeCount).toBe(5000);
      expect(devTelemetry.errors).toEqual([]);
      expect(guard.localWorkerRequests.length).toBeGreaterThanOrEqual(1);
      expect(guard.blockedExternal).toEqual([]);
      expect(pageErrors).toEqual([]);

      console.log(
        '[M2C_DEV_WORKER]',
        JSON.stringify({
          workerUrl: devTelemetry.workerUrl,
          workerRequests: guard.localWorkerRequests,
          webglAntialiasActual: devTelemetry.webglAntialiasActual,
        }),
      );
    } finally {
      child.kill('SIGTERM');
    }
  });

  test('production build: gracefully displays bilingual fallback when WebGL2 is unavailable', async ({
    page,
  }) => {
    const server = await startDistStaticServer(DIST_DIR);
    const guard = await attachOfflineNetworkGuard(page);
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });

    try {
      await page.addInitScript(() => {
        const origGetContext = HTMLCanvasElement.prototype.getContext.bind(
          HTMLCanvasElement.prototype,
        );
        HTMLCanvasElement.prototype.getContext = function (
          this: HTMLCanvasElement,
          contextId: string,
          options?: unknown,
        ) {
          if (contextId === 'webgl2') {
            return null;
          }
          return origGetContext.call(this, contextId as '2d', options as CanvasRenderingContext2DSettings);
        } as typeof HTMLCanvasElement.prototype.getContext;
      });

      await page.goto(`${server.baseUrl}/?prototype=globe`, { waitUntil: 'domcontentloaded' });
      await expect(page.getByTestId('map-webgl-fallback')).toBeVisible();
      await expect(page.getByTestId('map-webgl-fallback')).toContainText(
        'WebGL2 Graphics Unavailable',
      );

      await page.locator('#language-select').selectOption('zh-CN');
      await expect(page.getByTestId('map-webgl-fallback')).toContainText(
        '无法启用 WebGL2 图形渲染',
      );

      expect(guard.blockedExternal).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await server.close();
    }
  });
});
