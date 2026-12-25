import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { MapDebugBridge } from '../src/map/types.js';

declare global {
  interface Window {
    __AIRLINE_TYCOON_MAP_DEBUG__?: MapDebugBridge;
  }
}

const WEB_ROOT = path.resolve(import.meta.dirname, '..');
const WORKSPACE_ROOT = path.resolve(WEB_ROOT, '..', '..');
const DIST_DIR = path.resolve(WEB_ROOT, 'dist');
const SERVER_ENTRY = path.resolve(WORKSPACE_ROOT, 'apps', 'server', 'dist', 'main.js');

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

interface FullStackHarness {
  readonly baseUrl: string;
  readonly apiPort: number;
  readonly pgliteDir: string;
  close(): Promise<void>;
}

async function allocateFreePort(): Promise<number> {
  const srv = http.createServer();
  await new Promise<void>((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const addr = srv.address();
  const port = addr && typeof addr !== 'string' ? addr.port : 3099;
  await new Promise<void>((resolve) => {
    srv.close(() => {
      resolve();
    });
  });
  return port;
}

async function startFullStackHarness(): Promise<FullStackHarness> {
  if (!fs.existsSync(path.join(DIST_DIR, 'index.html'))) {
    throw new Error(`Built frontend not found at ${DIST_DIR}. Run pnpm build first.`);
  }
  if (!fs.existsSync(SERVER_ENTRY)) {
    throw new Error(`Built server not found at ${SERVER_ENTRY}. Run pnpm build first.`);
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'airline-tycoon-e2e-m2d-'));
  const pgliteDir = path.join(tempRoot, 'pgdata');
  const apiPort = await allocateFreePort();

  const serverProc: ChildProcess = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: WORKSPACE_ROOT,
    env: {
      ...process.env,
      DB_DRIVER: 'pglite',
      PGLITE_DATA_DIR: pgliteDir,
      HOST: '127.0.0.1',
      PORT: String(apiPort),
      AIRLINE_TYCOON_USE_MVP100_TEST_CATALOG: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let serverLogs = '';
  serverProc.stdout?.on('data', (chunk: Buffer) => {
    serverLogs += chunk.toString('utf8');
  });
  serverProc.stderr?.on('data', (chunk: Buffer) => {
    serverLogs += chunk.toString('utf8');
  });

  // Poll /api/v1/health until Fastify server is accepting requests
  let healthy = false;
  for (let i = 0; i < 80; i += 1) {
    if (serverProc.exitCode !== null) {
      throw new Error(`Fastify server exited early (${String(serverProc.exitCode)}): ${serverLogs}`);
    }
    try {
      const resp = await fetch(`http://127.0.0.1:${String(apiPort)}/api/v1/health`);
      if (resp.ok) {
        healthy = true;
        break;
      }
    } catch {
      // Waiting for startup
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!healthy) {
    serverProc.kill('SIGTERM');
    throw new Error(`Fastify server failed health check on port ${String(apiPort)}: ${serverLogs}`);
  }

  // Front static dist + reverse-proxy /api/* to the Fastify server on one loopback origin
  const proxyServer = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname.startsWith('/api/')) {
      req.socket.setNoDelay(true);
      res.socket?.setNoDelay(true);
      const isSseRoute = reqUrl.pathname.endsWith('/stream');
      let upstreamRes: http.IncomingMessage | null = null;
      const proxyReq = http.request(
        {
          hostname: '127.0.0.1',
          port: apiPort,
          path: `${reqUrl.pathname}${reqUrl.search}`,
          method: req.method,
          headers: {
            ...req.headers,
            ...(isSseRoute ? { 'accept-encoding': 'identity' } : {}),
            host: `127.0.0.1:${String(apiPort)}`,
          },
        },
        (proxyRes) => {
          upstreamRes = proxyRes;
          const contentType = proxyRes.headers['content-type'] ?? '';
          const isEventStream = isSseRoute || contentType.includes('text/event-stream');
          if (isEventStream) {
            res.writeHead(proxyRes.statusCode ?? 200, {
              ...proxyRes.headers,
              'cache-control': 'no-cache, no-transform',
              'x-accel-buffering': 'no',
            });
            res.flushHeaders();
            proxyRes.on('data', (chunk: Buffer) => {
              if (!res.writableEnded && !res.destroyed) {
                res.write(chunk);
              }
            });
            proxyRes.on('end', () => {
              if (!res.writableEnded && !res.destroyed) {
                res.end();
              }
            });
            proxyRes.on('error', () => {
              if (!res.writableEnded && !res.destroyed) {
                res.end();
              }
            });
          } else {
            res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
            proxyRes.pipe(res);
          }
        },
      );
      proxyReq.setNoDelay(true);
      proxyReq.on('error', (err) => {
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: err.message } }));
        } else if (!res.writableEnded) {
          res.end();
        }
      });
      res.on('close', () => {
        if (upstreamRes && !upstreamRes.destroyed) {
          upstreamRes.destroy();
        }
        if (!proxyReq.destroyed) {
          proxyReq.destroy();
        }
      });
      req.pipe(proxyReq);
      return;
    }

    const relPath = reqUrl.pathname === '/' ? 'index.html' : reqUrl.pathname.replace(/^\/+/, '');
    const candidate = path.resolve(DIST_DIR, relPath);
    const target =
      candidate.startsWith(DIST_DIR) && fs.existsSync(candidate) && !fs.statSync(candidate).isDirectory()
        ? candidate
        : path.join(DIST_DIR, 'index.html');
    const ext = path.extname(target).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    fs.createReadStream(target).pipe(res);
  });

  await new Promise<void>((resolve, reject) => {
    proxyServer.once('error', reject);
    proxyServer.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });

  const addr = proxyServer.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind local proxy server');
  }

  return {
    baseUrl: `http://127.0.0.1:${String(addr.port)}`,
    apiPort,
    pgliteDir,
    close: async () => {
      await new Promise<void>((resolve) => {
        proxyServer.close(() => {
          resolve();
        });
        proxyServer.closeAllConnections();
      });
      if (serverProc.exitCode === null) {
        serverProc.kill('SIGTERM');
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            serverProc.kill('SIGKILL');
            resolve();
          }, 4000);
          serverProc.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      fs.rmSync(tempRoot, { recursive: true, force: true });
    },
  };
}

async function attachOfflineGuard(page: Page): Promise<string[]> {
  const blockedExternal: string[] = [];
  await page.route('**/*', async (route) => {
    const urlStr = route.request().url();
    if (urlStr.startsWith('data:') || urlStr.startsWith('blob:')) {
      await route.continue();
      return;
    }
    const parsed = new URL(urlStr);
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
      blockedExternal.push(urlStr);
      await route.abort('internetdisconnected');
      return;
    }
    // Transitional RT-3 -> RT-4 bridge (`ADR 0015 §5.2`):
    // Pre-RT-4 UI screens still drive the legacy weekly `pending_plans` queue (`QueuedPlansModal`,
    // `plannedFleet`, `Advance 1 Week`, `MapReplayScrubber`). Inject explicit `clockMode: 'weekly'`
    // when creating legacy weekly-turn E2E test worlds unless `clockMode` is explicitly provided
    // or the world name opts into `[REALTIME]` mode.
    if (route.request().method() === 'POST' && parsed.pathname === '/api/v1/worlds') {
      const rawBody = route.request().postData();
      if (rawBody) {
        try {
          const parsedBody = JSON.parse(rawBody) as Record<string, unknown>;
          const worldName = typeof parsedBody.name === 'string' ? parsedBody.name : '';
          if (parsedBody.clockMode === undefined && !worldName.includes('[REALTIME]')) {
            await route.continue({
              postData: JSON.stringify({
                ...parsedBody,
                clockMode: 'weekly',
              }),
            });
            return;
          }
        } catch {
          // Fall through to unmodified continue on non-JSON payloads
        }
      }
    }
    await route.continue();
  });
  return blockedExternal;
}

async function attachPureOfflineGuard(page: Page): Promise<string[]> {
  const blockedExternal: string[] = [];
  await page.route('**/*', async (route) => {
    const urlStr = route.request().url();
    if (urlStr.startsWith('data:') || urlStr.startsWith('blob:')) {
      await route.continue();
      return;
    }
    const parsed = new URL(urlStr);
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
      blockedExternal.push(urlStr);
      await route.abort('internetdisconnected');
      return;
    }
    await route.continue();
  });
  return blockedExternal;
}

async function selectAirportFromPicker(
  page: Page,
  testId: string,
  query: string,
  optionValue: string,
): Promise<void> {
  const input = page.getByTestId(testId);
  await expect(input).toBeVisible();
  await input.click();
  if (query.length > 0) {
    await input.fill(query);
  }
  const option = page.getByTestId(`${testId}-option-${optionValue}`);
  await expect(option).toBeVisible();
  await option.click();
  await expect(input).toHaveAttribute('data-selected-value', optionValue);
}

interface MapFrameHelpers {
  readonly isSoftwareRasterizer: boolean;
  readonly waitForBrowserDoubleRaf: () => Promise<void>;
  readonly computeBoundedObsMs: (p95FrameMs: number) => number;
  readonly waitIdleFrames: () => Promise<number>;
  readonly drainAndAssertCoveredFlatFrames: (preCoverFrames: number) => Promise<number>;
}

async function createMapFrameHelpers(page: Page): Promise<MapFrameHelpers> {
  const isSoftwareRasterizer = await page.evaluate(() => {
    const renderer = window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry()?.webglRenderer ?? '';
    return /swiftshader|llvmpipe|softpipe|software|basic render driver/i.test(renderer);
  });

  const waitForBrowserDoubleRaf = async (): Promise<void> => {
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

  const computeBoundedObsMs = (p95FrameMs: number): number =>
    isSoftwareRasterizer
      ? Math.min(1_500, Math.max(350, Math.ceil((p95FrameMs || 800) * 1.5)))
      : 450;

  const waitIdleFrames = async (): Promise<number> => {
    const deadlineMs = Date.now() + (isSoftwareRasterizer ? 15_000 : 5_000);
    while (Date.now() < deadlineMs) {
      await page
        .waitForFunction(
          () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry()?.isMapIdle === true,
          undefined,
          { timeout: Math.max(500, deadlineMs - Date.now()) },
        )
        .catch(() => undefined);
      await waitForBrowserDoubleRaf();
      const a = await page.evaluate(
        () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry() ?? null,
      );
      const stepMs = isSoftwareRasterizer
        ? Math.min(1_200, Math.max(350, Math.ceil((a?.p95FrameMs ?? 800) * 1.25)))
        : 250;
      await page.waitForTimeout(stepMs);
      await waitForBrowserDoubleRaf();
      const b = await page.evaluate(
        () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry() ?? null,
      );
      if (a && b && b.isMapIdle && a.frameCount === b.frameCount) {
        return b.frameCount;
      }
    }
    return await page.evaluate(
      () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry()?.frameCount ?? 0,
    );
  };

  const drainAndAssertCoveredFlatFrames = async (preCoverFrames: number): Promise<number> => {
    await page.waitForFunction(
      () => {
        const t = window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry();
        return Boolean(t && t.suspended && t.isMapIdle);
      },
      undefined,
      { timeout: isSoftwareRasterizer ? 15_000 : 5_000 },
    );
    await waitForBrowserDoubleRaf();

    const settledTelemetry = await page.evaluate(
      () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry() ?? null,
    );
    const settledCoveredFrames = settledTelemetry?.frameCount ?? 0;
    expect(settledCoveredFrames - preCoverFrames).toBeLessThanOrEqual(1);
    expect(settledCoveredFrames).toBeGreaterThanOrEqual(preCoverFrames);

    const obsMs = computeBoundedObsMs(settledTelemetry?.p95FrameMs ?? 0);
    await page.waitForTimeout(obsMs);
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          window.requestAnimationFrame(() => {
            resolve();
          });
        }),
    );

    const framesAfterCoveredWindow = await page.evaluate(
      () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry()?.frameCount ?? 0,
    );
    expect(framesAfterCoveredWindow).toBe(settledCoveredFrames);
    return settledCoveredFrames;
  };

  return {
    isSoftwareRasterizer,
    waitForBrowserDoubleRaf,
    computeBoundedObsMs,
    waitIdleFrames,
    drainAndAssertCoveredFlatFrames,
  };
}

async function openNewGameSetupFromMainMenu(page: Page): Promise<void> {
  await expect(page.getByTestId('main-menu-screen')).toBeVisible();
  await page.getByTestId('main-menu-new-game-btn').click();
  await expect(page.getByTestId('setup-screen')).toBeVisible();
  await page.waitForFunction(() => {
    const input = document.querySelector('[data-testid="setup-home-airport"]');
    if (!(input instanceof HTMLInputElement)) return false;
    const selected = input.getAttribute('data-selected-value') ?? '';
    return !input.disabled && selected.length > 0;
  });
}

async function waitForMapShell(page: Page, timeout = 25_000): Promise<void> {
  await expect(page.getByTestId('gameplay-shell')).toBeVisible({ timeout });
  await expect(page.getByTestId('game-hud')).toBeVisible({ timeout });
  await expect(page.getByTestId('floating-toolbar')).toBeVisible({ timeout });
  await expect(page.getByTestId('world-map-screen')).toBeVisible({ timeout });
  await expect(page.getByTestId('workspace-overlay')).toHaveCount(0, { timeout });
}

async function backToMap(page: Page): Promise<void> {
  const backBtn = page.getByTestId('workspace-back-to-map-btn');
  if ((await backBtn.count()) > 0) {
    await backBtn.click();
  }
  await expect(page.getByTestId('workspace-overlay')).toHaveCount(0);
  await expect(page.getByTestId('world-map-screen')).toBeVisible();
}

async function openSettingsFromMenu(page: Page): Promise<void> {
  await page.getByTestId('header-ingame-menu-btn').click();
  await expect(page.getByTestId('ingame-menu-dialog')).toBeVisible();
  await page.getByTestId('ingame-menu-settings-btn').click();
  await expect(page.getByTestId('settings-screen')).toBeVisible();
}

async function switchInGameLocale(
  page: Page,
  locale: 'en' | 'zh-CN',
  returnToTestId?: string,
): Promise<void> {
  const settingsSelect = page.getByTestId('settings-language-select');
  const alreadyInSettings = await settingsSelect.isVisible();
  if (!alreadyInSettings) {
    await openSettingsFromMenu(page);
  }
  await settingsSelect.selectOption(locale);
  await expect(page.locator('html')).toHaveAttribute('lang', locale);
  if (returnToTestId) {
    await page.getByTestId(returnToTestId).click();
  } else if (!alreadyInSettings) {
    await backToMap(page);
  }
}

async function openSaveLoadModal(page: Page): Promise<void> {
  const hudBtn = page.getByTestId('header-save-load-btn');
  if (await hudBtn.isVisible()) {
    await hudBtn.click();
  } else {
    await page.getByTestId('header-ingame-menu-btn').click();
    await expect(page.getByTestId('ingame-menu-dialog')).toBeVisible();
    await page.getByTestId('ingame-menu-save-btn').click();
  }
  await expect(page.getByTestId('save-load-modal')).toBeVisible();
}

async function openExitDesktopFromMenu(page: Page): Promise<void> {
  await page.getByTestId('header-ingame-menu-btn').click();
  await expect(page.getByTestId('ingame-menu-dialog')).toBeVisible();
  await page.getByTestId('ingame-menu-exit-desktop-btn').click();
  await expect(page.getByTestId('exit-game-dialog')).toBeVisible();
}

/**
 * Helper to create a symmetric base-anchored Flight Line via the 4-step `FlightLineEditorModal`
 * (P1-1.6 / ADR 0013). Assumes the modal is already open.
 */
async function completeFlightLineModal(
  page: Page,
  options: {
    readonly baseId?: string;
    readonly stops: readonly { readonly query: string; readonly airportId: string }[];
    readonly modelId: string;
    readonly departureTime?: string;
    readonly fareDollars?: string;
    readonly dwellMinutes?: string;
    readonly assignAllOnFirstTail?: boolean;
  },
): Promise<void> {
  await expect(page.getByTestId('flight-line-editor-modal')).toBeVisible();
  if (options.baseId) {
    await page.getByTestId(`fl-stop1-base-${options.baseId}`).click();
  }
  for (let i = 0; i < options.stops.length; i += 1) {
    const stopNum = i + 2;
    if (i > 0) {
      const pickerCount = await page.getByTestId(`fl-stop-picker-${String(stopNum)}`).count();
      if (pickerCount === 0) {
        await page.getByTestId('fl-add-stop-btn').click();
      }
    }
    const s = options.stops[i];
    if (!s) continue;
    await selectAirportFromPicker(page, `fl-stop-picker-${String(stopNum)}`, s.query, s.airportId);
  }

  // Select Aircraft Model via inline searchable model popover (single-page editor)
  await page.getByTestId('fl-model-picker-toggle').click();
  await expect(page.getByTestId('fl-model-picker-popover')).toBeVisible();
  await page.getByTestId(`fl-model-card-${options.modelId}`).click();

  // Timing & Pricing (already visible on single-page workspace once Stop 2 is selected)
  if (options.departureTime) {
    await page.getByTestId('fl-leg-dep-0').fill(options.departureTime);
    await page.getByTestId('fl-leg-dep-0').press('Enter');
  }
  if (options.dwellMinutes) {
    await page.getByTestId('fl-leg-dwell-0').fill(options.dwellMinutes);
    await page.getByTestId('fl-leg-dwell-0').press('Enter');
  }
  if (options.fareDollars) {
    await page.getByTestId('fl-leg-fare-0').fill(options.fareDollars);
  }

  // Per-Cycle Tail Assignment (right column of single-page workspace)
  if (options.assignAllOnFirstTail) {
    const assignBtn = page.locator('[data-testid^="fl-assign-all-fit-"]').first();
    await expect(assignBtn).toBeVisible();
    await expect(assignBtn).toBeEnabled();
    await assignBtn.click();
    await expect(page.getByTestId('fl-forecast-summary')).toBeVisible({ timeout: 20_000 });
  }

  await page.getByTestId('fl-save-btn').click();
  await expect(page.getByTestId('flight-line-editor-modal')).toHaveCount(0, { timeout: 15_000 });
}

test.describe('M2-D Full-Stack Playable Vertical Slice & Bilingual E2E Gate', () => {
  test('core gameplay flow: create world -> buy aircraft -> schedule Gantt + forecast -> advance week -> inspect reports -> export & import save', async ({
    page,
  }) => {
    const harness = await startFullStackHarness();
    const blockedExternal = await attachOfflineGuard(page);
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
      await page.goto(harness.baseUrl, { waitUntil: 'domcontentloaded' });
      await openNewGameSetupFromMainMenu(page);

      await page.getByTestId('setup-airline-name').fill('Cascade Air Lines');
      await page.getByTestId('setup-world-name').fill('Vertical Slice Sandbox');
      await page.getByTestId('setup-seed').fill('m2d-e2e-seed-1');
      await selectAirportFromPicker(page, 'setup-home-airport', 'WST', 'APT_WST');
      await page.getByTestId('setup-create-submit').click();

      // Map-first shell loads at Week 1, v0; open Overview to check initial KPIs
      await waitForMapShell(page);
      await expect(page.getByTestId('header-airline-name')).toHaveText('Cascade Air Lines');
      await expect(page.getByTestId('header-week')).toContainText('Week 1');
      await page.getByTestId('nav-overview').click();
      await expect(page.getByTestId('overview-screen')).toBeVisible();
      await expect(page.getByTestId('overview-kpi-cash')).toContainText('$100,000,000.00');

      // Buy AC_NB_180 (SYN-N180) aircraft in Aircraft Market screen
      await page.getByTestId('nav-aircraft').click();
      await expect(page.getByTestId('aircraft-market-screen')).toBeVisible();
      await page.getByTestId('buy-aircraft-AC_NB_180').click();
      await expect(page.getByTestId('fleet-batch-notice')).toBeVisible();

      // Advance Week 1 -> Week 2 (applies queued aircraft purchase; verify button disables while running)
      await page.getByTestId('nav-overview').click();
      await expect(page.getByTestId('overview-screen')).toBeVisible();
      await page.getByTestId('advance-week-btn').click();
      await expect(page.getByTestId('header-week')).toContainText('Week 2', { timeout: 30_000 });
      await expect(page.getByTestId('overview-kpi-fleet-routes')).toContainText('1 / 0');

      // Open Routes -> Create Flight Line (WST <-> PAC, AC_NB_180, $150, Assign All Fit Days on AC_0001)
      await page.getByTestId('nav-routes').click();
      await expect(page.getByTestId('routes-portfolio-screen')).toBeVisible();
      await page.getByTestId('routes-create-flight-line-btn').click();
      await completeFlightLineModal(page, {
        stops: [{ query: 'PAC', airportId: 'APT_PAC' }],
        modelId: 'AC_NB_180',
        fareDollars: '150',
        assignAllOnFirstTail: true,
      });

      // Verify Flight Line legs appear in Routes and aircraft schedule appears in Tail Schedule Gantt
      await expect(page.getByTestId('routes-portfolio-screen')).toContainText('WST → PAC');
      await expect(page.getByTestId('routes-portfolio-screen')).toContainText('PAC → WST');
      await page.getByTestId('nav-schedule').click();
      await expect(page.getByTestId('tail-schedule-workspace')).toBeVisible();
      await expect(page.getByTestId('schedule-tail-gantt')).toBeVisible();

      // Advance Week 2 -> Week 3 so the schedule executes, books passengers, flies legs & settles revenue/costs
      await page.getByTestId('nav-overview').click();
      await page.getByTestId('advance-week-btn').click();
      await expect(page.getByTestId('header-week')).toContainText('Week 3', { timeout: 30_000 });
      await expect(page.getByTestId('overview-kpi-fleet-routes')).toContainText('1 / 2');

      // Inspect Financial Statements & Weekly KPIs (ledger-derived revenue, costs, ECharts)
      await page.getByTestId('nav-reports').click();
      await expect(page.getByTestId('reports-screen')).toBeVisible();
      const ticketRevText = (await page.getByTestId('ledger-ticket-revenue').textContent()) ?? '';
      const opExpText = (await page.getByTestId('ledger-operating-expenses').textContent()) ?? '';
      expect(ticketRevText).toContain('$');
      expect(ticketRevText.includes('$0.00')).toBe(false);
      expect(opExpText).toContain('$');
      expect(opExpText.includes('$0.00')).toBe(false);
      await expect(page.getByTestId('weekly-kpi-table')).toBeVisible();
      await expect(page.getByTestId('reports-profit-chart')).toBeVisible();
      await expect(page.getByTestId('reports-kpi-chart')).toBeVisible();

      // Return to persistent World Map, then inspect Airport Market & Rivals workspaces
      await backToMap(page);
      const mapWaitTimeoutMs = process.env.CI === 'true' ? 60_000 : 25_000;
      await page.waitForFunction(
        () => {
          const t = window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry();
          return Boolean(t && t.styleLoaded && t.workerLoaded && t.routeCount > 0);
        },
        undefined,
        { timeout: mapWaitTimeoutMs },
      );
      // Allow async icon/SDF atlas & initial MapLibre tile fade-in to finish, then confirm idle
      let settledFrames = -1;
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const before = await page.evaluate(
          () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry()?.frameCount ?? 0,
        );
        await page.waitForTimeout(350);
        const after = await page.evaluate(
          () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry()?.frameCount ?? 0,
        );
        if (after === before) {
          settledFrames = after;
          break;
        }
      }
      expect(settledFrames).toBeGreaterThan(0);
      await page.waitForTimeout(500);
      const idleMapFramesAfter = await page.evaluate(
        () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry()?.frameCount ?? 0,
      );
      expect(idleMapFramesAfter).toBe(settledFrames);
      await page.getByTestId('nav-airports').click();
      await expect(page.getByTestId('airport-market-screen')).toBeVisible();
      await expect(page.getByTestId('airport-detail-panel')).toBeVisible();
      await page.getByTestId('nav-rivals').click();
      await expect(page.getByTestId('rivals-screen')).toBeVisible();

      // Export save JSON & re-import as a restored playable world
      await openSettingsFromMenu(page);
      const downloadPromise = page.waitForEvent('download');
      await page.getByTestId('settings-export-btn').click();
      const download = await downloadPromise;
      const exportedPath = path.join(harness.pgliteDir, 'exported-save.json');
      await download.saveAs(exportedPath);
      expect(fs.existsSync(exportedPath)).toBe(true);

      const exportedJson = JSON.parse(fs.readFileSync(exportedPath, 'utf8')) as {
        readonly format?: string;
        readonly stateHash?: string;
      };
      expect(exportedJson.format).toBe('airline-tycoon-save');
      expect(exportedJson.stateHash).toMatch(/^[a-f0-9]{64}$/);

      const preImportWorldId = await page.getByTestId('game-hud').getAttribute('data-world-id');
      expect(preImportWorldId).toBeTruthy();

      // Simulate slow PGlite/CI save import latency to guarantee stale HUD/toolbar controls
      // cannot race or get clobbered by a late world-switch callback.
      const importDelayHandler = async (route: Parameters<Parameters<Page['route']>[1]>[0]) => {
        if (route.request().method() === 'POST') {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 450);
          });
        }
        await route.fallback();
      };
      await page.route('**/api/v1/worlds/import', importDelayHandler);
      try {
        const importResponsePromise = page.waitForResponse(
          (resp) =>
            resp.url().endsWith('/api/v1/worlds/import') && resp.request().method() === 'POST',
          { timeout: 25_000 },
        );
        await page.getByTestId('settings-import-file').setInputFiles(exportedPath);
        await expect(page.getByTestId('nav-overview')).toBeDisabled({ timeout: 5_000 });
        const importResponse = await importResponsePromise;
        expect(importResponse.ok()).toBe(true);
        const importedPayload = (await importResponse.json()) as { readonly worldId?: string };
        expect(importedPayload.worldId).toBeTruthy();
        expect(importedPayload.worldId).not.toBe(preImportWorldId);

        await expect(page.getByTestId('game-hud')).toHaveAttribute(
          'data-world-id',
          importedPayload.worldId ?? '',
          { timeout: 20_000 },
        );
      } finally {
        await page.unroute('**/api/v1/worlds/import', importDelayHandler);
      }

      await waitForMapShell(page, 20_000);
      await expect(page.getByTestId('header-week')).toContainText('Week 3');
      await expect(page.getByTestId('nav-overview')).toBeEnabled();
      await page.getByTestId('nav-overview').click();
      await expect(page.getByTestId('overview-screen')).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId('overview-kpi-fleet-routes')).toContainText('1 / 2');

      expect(blockedExternal).toEqual([]);
      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('bilingual en/zh-CN flow: Chinese IME composition, live mid-editor language switch, structured error localization & overflow checks', async ({
    page,
  }) => {
    const harness = await startFullStackHarness();
    const blockedExternal = await attachOfflineGuard(page);
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });

    try {
      await page.goto(harness.baseUrl, { waitUntil: 'domcontentloaded' });
      await openNewGameSetupFromMainMenu(page);

      // Switch live to Simplified Chinese (zh-CN) and verify document.documentElement.lang
      await page.locator('#language-select').selectOption('zh-CN');
      await expect(page.getByRole('heading', { name: '航空大亨' })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.lang)).toBe('zh-CN');

      // Simulate real Chinese IME compositionstart -> compositionupdate -> compositionend on airline name input
      const airlineInput = page.getByTestId('setup-airline-name');
      await airlineInput.click();
      await airlineInput.fill('');
      await airlineInput.evaluate((el) => {
        const input = el as HTMLInputElement;
        input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
        input.dispatchEvent(
          new CompositionEvent('compositionupdate', { bubbles: true, data: 'dongfang' }),
        );
        input.dispatchEvent(
          new CompositionEvent('compositionend', { bubbles: true, data: '东方天际航空' }),
        );
      });
      await airlineInput.fill('东方天际航空');
      await page.getByTestId('setup-seed').fill('m2d-zh-ime-seed');
      await page.getByTestId('setup-create-submit').click();

      await waitForMapShell(page);
      await expect(page.getByTestId('header-airline-name')).toHaveText('东方天际航空');

      // Verify cash-gated Buy slot in zh-CN (AC_VL_460 / SYN-V460 costs $210M vs $100M cash -> icon-only insufficient_cash with portaled zh-CN tooltip, no disabled Buy button)
      await page.getByTestId('nav-aircraft').click();
      await expect(page.getByTestId('aircraft-market-screen')).toBeVisible();
      await expect(page.getByTestId('buy-aircraft-AC_VL_460')).toHaveCount(0);
      const vlCashIcon = page.getByTestId('aircraft-buy-cash-icon-AC_VL_460');
      await expect(vlCashIcon).toBeVisible();
      await expect(vlCashIcon).toHaveAttribute('data-icon-category', 'insufficient_cash');
      await vlCashIcon.hover();
      const vlCashTip = page.getByTestId('envelope-issue-tooltip');
      await expect(vlCashTip).toBeVisible();
      await expect(vlCashTip).toContainText('现金不足');
      await expect(vlCashTip).toContainText('210,000,000.00');
      await expect(vlCashTip).toContainText('100,000,000.00');
      await page.getByTestId('aircraft-catalog-row-AC_VL_460').click();
      await expect(page.getByTestId('aircraft-inspector-buy-btn')).toHaveCount(0);
      await expect(page.getByTestId('inspector-cash-blocked-icon')).toBeVisible();

      // Buy AC_NB_180 + create an unassigned Flight Line, then open Tail Schedule and create an unsaved assignment draft
      await page.getByTestId('buy-aircraft-AC_NB_180').click();
      await expect(page.getByTestId('fleet-batch-notice')).toBeVisible();

      await page.getByTestId('nav-routes').click();
      await expect(page.getByTestId('routes-portfolio-screen')).toBeVisible();
      await page.getByTestId('routes-create-flight-line-btn').click();
      await completeFlightLineModal(page, {
        stops: [{ query: 'PAC', airportId: 'APT_PAC' }],
        modelId: 'AC_NB_180',
        fareDollars: '225',
        assignAllOnFirstTail: false,
      });

      await page.getByTestId('nav-schedule').click();
      await expect(page.getByTestId('tail-schedule-workspace')).toBeVisible();
      const versionBefore = await page.getByTestId('game-hud').getAttribute('data-world-version');

      await page.getByTestId('schedule-fl-day-FL_01-0').click();
      // Dirty draft must display the Unsaved changes HUD cue
      await expect(page.getByTestId('header-save-status')).toContainText('有未保存更改');

      // Live switch zh-CN -> en via Menu -> Settings and return to Schedule
      await switchInGameLocale(page, 'en', 'nav-schedule');
      await expect(page.getByTestId('tail-schedule-workspace')).toBeVisible();
      await expect(page.getByTestId('workspace-back-to-map-btn')).toContainText('Back to map');
      expect(await page.getByTestId('game-hud').getAttribute('data-world-version')).toBe(versionBefore);

      // Verify layout overflow/clipping bounds in English
      const enOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      expect(enOverflow).toBeLessThanOrEqual(4);
      const ganttBoxEn = await page.getByTestId('schedule-tail-gantt').boundingBox();
      expect(ganttBoxEn && ganttBoxEn.width > 300 && ganttBoxEn.height > 120).toBe(true);

      // Live switch en -> zh-CN via Menu -> Settings and verify layout overflow/clipping in Simplified Chinese
      await switchInGameLocale(page, 'zh-CN', 'nav-schedule');
      await expect(page.getByTestId('tail-schedule-workspace')).toBeVisible();
      const zhOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      expect(zhOverflow).toBeLessThanOrEqual(4);

      expect(blockedExternal).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('multi-stop & through-service flow: creates 3-airport route (WST -> PAC -> TXH) from scratch in one atomic batch and earns non-base & through revenue', async ({
    page,
  }) => {
    const harness = await startFullStackHarness();
    const blockedExternal = await attachOfflineGuard(page);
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
      await page.goto(harness.baseUrl, { waitUntil: 'domcontentloaded' });
      await openNewGameSetupFromMainMenu(page);

      await page.getByTestId('setup-airline-name').fill('TriCity Express');
      await page.getByTestId('setup-world-name').fill('Multi-Stop Through Sandbox');
      await page.getByTestId('setup-seed').fill('m2d-multistop-seed-1');
      await selectAirportFromPicker(page, 'setup-home-airport', 'WST', 'APT_WST');
      await page.getByTestId('setup-create-submit').click();

      await waitForMapShell(page);

      // Fetch created worldId from API list for direct read-model verification after week advance
      const worldsResp = await fetch(`${harness.baseUrl}/api/v1/worlds`);
      const worldsJson = (await worldsResp.json()) as {
        readonly worlds: readonly { readonly worldId: string }[];
      };
      const worldId = worldsJson.worlds[0]?.worldId ?? '';
      expect(worldId.length).toBeGreaterThan(0);

      // Buy AC_NB_180 in Aircraft Market (creates plannedFleet tail assignable on the same turn)
      await page.getByTestId('nav-aircraft').click();
      await expect(page.getByTestId('aircraft-market-screen')).toBeVisible();
      await page.getByTestId('buy-aircraft-AC_NB_180').click();
      await expect(page.getByTestId('fleet-batch-notice')).toBeVisible();

      // Build a 3-airport symmetric Flight Line: WST <-> PAC <-> TXH (4 legs: WST->PAC->TXH->PAC->WST)
      await page.getByTestId('nav-routes').click();
      await expect(page.getByTestId('routes-portfolio-screen')).toBeVisible();
      await page.getByTestId('routes-create-flight-line-btn').click();
      await expect(page.getByTestId('flight-line-editor-modal')).toBeVisible();
      await selectAirportFromPicker(page, 'fl-stop-picker-2', 'PAC', 'APT_PAC');
      await page.getByTestId('fl-add-stop-btn').click();
      await selectAirportFromPicker(page, 'fl-stop-picker-3', 'TXH', 'APT_TXH');

      await page.getByTestId('fl-model-picker-toggle').click();
      await page.getByTestId('fl-model-card-AC_NB_180').click();

      // Verify >180m dwell disables through-service eligibility and restoring 45m enables auto-summed apex-safe WST->TXH & TXH->WST
      await page.getByTestId('fl-leg-dwell-0').fill('200');
      await page.getByTestId('fl-leg-dwell-0').press('Enter');
      await expect(page.getByTestId('fl-leg-row-0')).toContainText('>180m');
      await page.getByTestId('fl-leg-dwell-0').fill('45');
      await page.getByTestId('fl-leg-dwell-0').press('Enter');
      // P1-1.6c: Manual Through-Service Fares inputs are removed; set component leg fares to verify exact auto-sum ($140 + $210 = $350)
      await expect(page.getByTestId('fl-through-toggle')).toHaveCount(0);
      await page.getByTestId('fl-leg-fare-0').fill('140');
      await page.getByTestId('fl-leg-fare-1').fill('210');

      // Assign All Fit Days on planned AC_NB_180 and save directly from single-page workspace
      await page.locator('[data-testid^="fl-assign-all-fit-"]').first().click();
      await expect(page.getByTestId('fl-forecast-summary')).toBeVisible({ timeout: 20_000 });
      await page.getByTestId('fl-save-btn').click();
      await expect(page.getByTestId('flight-line-editor-modal')).toHaveCount(0, { timeout: 15_000 });

      // Advance 1 week (Week 1 -> Week 2) so the batch executes, books both local & through cohorts, and settles revenue
      await page.getByTestId('nav-overview').click();
      await page.getByTestId('advance-week-btn').click();
      await expect(page.getByTestId('header-week')).toContainText('Week 2', { timeout: 30_000 });
      await expect(page.getByTestId('overview-kpi-fleet-routes')).toContainText('1 / 4');

      // Verify active services & read-only auto-summed through-services persisted in UI ($140 + $210 = $350)
      await page.getByTestId('nav-routes').click();
      await expect(page.getByTestId('routes-portfolio-screen')).toContainText('PAC → TXH');
      await expect(page.getByTestId('routes-through-summary')).toBeVisible();
      await expect(page.getByTestId('routes-through-row-THRU_FL01_WST_PAC_TXH')).toContainText(
        '$350.00',
      );

      // Verify via API read models that BOTH non-base leg (PAC -> TXH) and auto-summed WST -> TXH through-service carried passengers and earned revenue
      const routesResp = await fetch(
        `${harness.baseUrl}/api/v1/worlds/${encodeURIComponent(worldId)}/routes?scope=own`,
      );
      const routesJson = (await routesResp.json()) as {
        readonly throughServices: readonly {
          readonly id: string;
          readonly lifecycle: string;
          readonly fareCents: string;
        }[];
        readonly occurrences: readonly {
          readonly serviceId: string;
          readonly originId: string;
          readonly destinationId: string;
          readonly reservedSeats?: number;
        }[];
      };
      expect(
        routesJson.throughServices.some(
          (ts) =>
            ts.id === 'THRU_FL01_WST_PAC_TXH' &&
            ts.lifecycle === 'active' &&
            ts.fareCents === '35000',
        ),
      ).toBe(true);
      const nonBaseLegBooked = routesJson.occurrences
        .filter((o) => o.originId === 'APT_PAC' && o.destinationId === 'APT_TXH')
        .reduce((acc, o) => acc + (o.reservedSeats ?? 0), 0);
      expect(nonBaseLegBooked).toBeGreaterThan(0);

      const reportsResp = await fetch(
        `${harness.baseUrl}/api/v1/worlds/${encodeURIComponent(worldId)}/reports`,
      );
      const reportsJson = (await reportsResp.json()) as {
        readonly weeklyReports: readonly {
          readonly metrics: {
            readonly ticketRevenueCents?: string;
            readonly throughPassengers?: string;
            readonly localPassengers?: string;
          };
        }[];
      };
      const w0Metrics = reportsJson.weeklyReports[0]?.metrics;
      expect(BigInt(w0Metrics?.ticketRevenueCents ?? '0')).toBeGreaterThan(0n);
      expect(BigInt(w0Metrics?.localPassengers ?? '0')).toBeGreaterThan(0n);
      expect(BigInt(w0Metrics?.throughPassengers ?? '0')).toBeGreaterThan(0n);

      // Verify Reports screen reflects positive revenue
      await page.getByTestId('nav-reports').click();
      const revText = (await page.getByTestId('ledger-ticket-revenue').textContent()) ?? '';
      expect(revText).toContain('$');
      expect(revText.includes('$0.00')).toBe(false);

      expect(blockedExternal).toEqual([]);
      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('M4-B bilateral partnerships diplomacy, partner cap UI, transfer passenger mix chart & en/zh-CN localization offline', async ({
    page,
  }) => {
    const harness = await startFullStackHarness();
    const blockedExternal = await attachOfflineGuard(page);
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];

    try {
      page.on('pageerror', (err) => pageErrors.push(err.message));
      page.on('console', (msg) => {
        if (msg.type() === 'error') {
          consoleErrors.push(msg.text());
        }
      });

      await page.goto(harness.baseUrl, { waitUntil: 'domcontentloaded' });
      await openNewGameSetupFromMainMenu(page);

      // Create world with default partner cap 3
      await page.getByTestId('setup-world-name').fill('M4B Bilateral World');
      await page.getByTestId('setup-airline-name').fill('Pacific Connect');
      await page.getByTestId('setup-seed').fill('e2e-m4b-partners-01');
      await selectAirportFromPicker(page, 'setup-home-airport', 'WST', 'APT_WST');
      await page.getByTestId('setup-create-submit').click();
      await waitForMapShell(page, 25_000);

      // 1. Rivals Screen: verify bilateral partnership panel (0 / 3), zero alliance terminology, and submit OfferPartnership
      await page.getByTestId('nav-rivals').click();
      await expect(page.getByTestId('rivals-screen')).toBeVisible();
      await expect(page.getByTestId('bilateral-partnerships-panel')).toBeVisible();
      await expect(page.getByTestId('player-partner-cap-badge')).toContainText('0 / 3');

      const enRivalsText = (await page.getByTestId('rivals-screen').textContent()) ?? '';
      expect(enRivalsText.toLowerCase().includes('alliance')).toBe(false);

      await page.getByTestId('offer-partnership-btn-AIRLINE_AI_1').click();
      await expect(page.getByTestId('partnerships-notice')).toBeVisible();

      // Advance Week 1 -> Week 2 so OfferPartnership executes and Week 1 report is generated
      await page.getByTestId('nav-overview').click();
      await page.getByTestId('advance-week-btn').click();
      await expect(page.getByTestId('header-week')).toContainText('Week 2', { timeout: 30_000 });

      // Confirm pending outgoing offer appears on Rivals screen
      await page.getByTestId('nav-rivals').click();
      await expect(page.getByTestId('outgoing-offer-AIRLINE_AI_1')).toBeVisible();

      // 2. Settings Screen: inspect effective partner cap hint and set world cap to 0
      await openSettingsFromMenu(page);
      await expect(page.getByTestId('settings-partner-cap-hint')).toContainText('3');
      await page.getByTestId('settings-partner-limit').fill('0');
      await page.getByTestId('settings-partner-save').click();
      await expect(page.getByTestId('settings-notice')).toBeVisible();

      // Advance Week 2 -> Week 3 so SetPartnerLimit(0) takes effect
      await page.getByTestId('nav-overview').click();
      await page.getByTestId('advance-week-btn').click();
      await expect(page.getByTestId('header-week')).toContainText('Week 3', { timeout: 30_000 });

      // Verify Rivals screen now displays 0 / 0 cap and disables offers in English
      await page.getByTestId('nav-rivals').click();
      await expect(page.getByTestId('player-partner-cap-badge')).toContainText('0 / 0');
      await expect(page.getByTestId('rival-row-AIRLINE_AI_2')).toContainText('Cap = 0');

      // 3. Reports Screen: verify Local / Through / Transfer passenger mix ECharts panel & table column
      await page.getByTestId('nav-reports').click();
      await expect(page.getByTestId('reports-passenger-mix-chart')).toBeVisible();
      await expect(page.getByTestId('weekly-mix-w1')).toBeVisible();
      await expect(page.getByTestId('weekly-kpi-table')).toContainText('Local / Through / Transfer');

      // 4. Live en -> zh-CN switch via Menu -> Settings: verify bilingual partnership & transfer mix labels with zero errors
      await switchInGameLocale(page, 'zh-CN', 'nav-reports');
      await expect(page.getByTestId('weekly-kpi-table')).toContainText('直飞 / 经停 / 中转');
      await expect(page.getByTestId('reports-passenger-mix-chart')).toBeVisible();

      await page.getByTestId('nav-rivals').click();
      await expect(page.getByTestId('bilateral-partnerships-panel')).toContainText('双边合作伙伴管理');
      await expect(page.getByTestId('rival-row-AIRLINE_AI_2')).toContainText('上限为 0');

      expect(blockedExternal).toEqual([]);
      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('Post-M5 Pass 3: single-port static hosting, Save/Load slots, rolling autosave, rewind, bilingual modals & Save & Exit flow', async ({
    page,
  }) => {
    const harness = await startFullStackHarness();
    const blockedExternal = await attachOfflineGuard(page);
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];

    try {
      page.on('pageerror', (err) => pageErrors.push(err.message));
      page.on('console', (msg) => {
        if (msg.type() === 'error') {
          consoleErrors.push(msg.text());
        }
      });

      // Navigate directly to Fastify's single-port static web host (no Vite/proxy middleman)
      const directOrigin = `http://127.0.0.1:${String(harness.apiPort)}`;
      await page.goto(directOrigin, { waitUntil: 'domcontentloaded' });
      await expect(page.getByTestId('main-menu-screen')).toBeVisible();
      await expect(page.getByTestId('main-menu-resume-btn')).toHaveCount(0);
      await expect(page.getByTestId('main-menu-load-btn')).toHaveCount(0);
      await openNewGameSetupFromMainMenu(page);

      // Create a campaign
      await page.getByTestId('setup-world-name').fill('Pass 3 Save Campaign');
      await page.getByTestId('setup-airline-name').fill('Horizon Save Air');
      await page.getByTestId('setup-seed').fill('e2e-pass3-saves-01');
      await selectAirportFromPicker(page, 'setup-home-airport', 'WST', 'APT_WST');
      await page.getByTestId('setup-create-submit').click();
      await waitForMapShell(page, 25_000);
      await expect(page.getByTestId('header-week')).toContainText('Week 1');
      // Clean boot must NOT show a false "Unsaved changes" pill or stale-data warning banner
      await expect(page.getByTestId('header-save-status')).toHaveCount(0);
      await expect(page.getByTestId('stale-data-banner')).toHaveCount(0);

      const week1Cash = (await page.getByTestId('header-cash').textContent()) ?? '';

      // 1. Create named Manual Save at Week 1
      await openSaveLoadModal(page);
      await page.getByTestId('save-slot-name-input').fill('Week 1 Baseline');
      await page.getByTestId('save-slot-create-btn').click();
      await expect(page.getByTestId('save-load-notice')).toContainText('Week 1 Baseline');
      const manualRow = page.locator('[data-testid^="save-slot-row-"][data-slot-kind="manual"]').first();
      await expect(manualRow).toContainText('Week 1 Baseline');
      await expect(manualRow).toContainText('MANUAL');
      await page.getByTestId('save-load-close-btn').click();
      await expect(page.getByTestId('header-save-status')).toContainText('Saved · Week 1 Baseline');

      // 2. Advance Week 1 -> Week 2 and verify rolling [AUTOSAVE] creation + header badge update
      await page.getByTestId('advance-week-btn').click();
      await expect(page.getByTestId('header-week')).toContainText('Week 2', { timeout: 30_000 });
      await expect(page.getByTestId('header-save-status')).toContainText('Autosaved · Week 2', {
        timeout: 15_000,
      });

      // Open Save / Load modal and verify both AUTOSAVE and MANUAL slots exist
      await openSaveLoadModal(page);
      const autosaveRow = page.locator('[data-testid^="save-slot-row-"][data-slot-kind="autosave"]').first();
      await expect(autosaveRow).toBeVisible();
      await expect(autosaveRow).toContainText('AUTOSAVE');

      // 3. Rewind back to Week 1 via Load on the Manual Save (confirming unsaved-progress warning)
      const manualRowForLoad = page
        .locator('[data-testid^="save-slot-row-"][data-slot-kind="manual"]')
        .filter({ hasText: 'Week 1 Baseline' })
        .first();
      await manualRowForLoad.locator('[data-testid^="save-slot-load-"]').click();
      await expect(page.getByTestId('save-load-confirm-box')).toBeVisible();
      const rewindLoadRespPromise = page.waitForResponse(
        (resp) =>
          /\/api\/v1\/saves\/[^/]+\/load$/.test(new URL(resp.url()).pathname) &&
          resp.request().method() === 'POST',
        { timeout: 20_000 },
      );
      await page.getByTestId('save-load-confirm-accept-btn').click();
      expect((await rewindLoadRespPromise).ok()).toBe(true);

      await expect(page.getByTestId('save-load-modal')).toHaveCount(0, { timeout: 15_000 });
      await waitForMapShell(page, 15_000);
      await expect(page.getByTestId('header-week')).toContainText('Week 1', { timeout: 15_000 });
      await expect(page.getByTestId('header-cash')).toHaveText(week1Cash);

      // Verify Reports screen has zero ghost Week 2 reports after rewind
      await page.getByTestId('nav-reports').click();
      await expect(page.getByTestId('reports-screen')).toContainText(
        'Advance at least one week to generate weekly financial statements and KPIs.',
      );

      // 4. Verify leaving gameplay via In-Game Menu -> Main Menu Load Saved Game panel & cold-load navigation into Overview
      await expect(page.getByTestId('nav-setup')).toHaveCount(0);
      await page.getByTestId('header-ingame-menu-btn').click();
      await expect(page.getByTestId('ingame-menu-dialog')).toBeVisible();
      await page.getByTestId('ingame-menu-exit-main-btn').click();
      if ((await page.getByTestId('exit-game-dialog').count()) > 0) {
        await page.getByTestId('exit-without-saving-btn').click();
      }
      await expect(page.getByTestId('main-menu-screen')).toBeVisible();
      await expect(page.getByTestId('main-menu-resume-btn')).toBeVisible();
      await expect(page.getByTestId('main-menu-load-btn')).toBeVisible();
      await page.getByTestId('main-menu-load-btn').click();
      await expect(page.getByTestId('setup-saves-panel')).toBeVisible();
      await expect(page.getByTestId('setup-saves-list')).toBeVisible();
      await expect(page.getByTestId('setup-saves-list')).toContainText('Week 1 Baseline');
      const menuLoadRespPromise = page.waitForResponse(
        (resp) =>
          /\/api\/v1\/saves\/[^/]+\/load$/.test(new URL(resp.url()).pathname) &&
          resp.request().method() === 'POST',
        { timeout: 20_000 },
      );
      await page
        .locator('[data-testid^="setup-save-row-"][data-slot-kind="manual"]')
        .first()
        .locator('[data-testid^="setup-load-save-"]')
        .click();
      expect((await menuLoadRespPromise).ok()).toBe(true);
      await waitForMapShell(page, 15_000);

      // 5. Verify Settings Autosave toggle persists
      await openSettingsFromMenu(page);
      const autosaveToggle = page.getByTestId('settings-autosave-toggle');
      await expect(autosaveToggle).toBeChecked();
      await autosaveToggle.uncheck();
      await expect(page.getByTestId('settings-notice')).toContainText('Weekly autosave disabled.');
      await expect(autosaveToggle).not.toBeChecked();
      await autosaveToggle.check();
      await expect(page.getByTestId('settings-notice')).toContainText('Weekly autosave enabled.');

      // 6. Toggle en -> zh-CN via Settings across Save / Load modal and Exit Game warning dialog
      await page.getByTestId('settings-language-select').selectOption('zh-CN');
      await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');

      await openSaveLoadModal(page);
      await expect(page.getByTestId('save-load-modal')).toContainText('存档 / 读档');
      await expect(page.getByTestId('save-load-modal')).toContainText('手动存档');
      await page.getByTestId('save-load-close-btn').click();

      await openExitDesktopFromMenu(page);
      await expect(page.getByTestId('exit-game-warning')).toContainText(
        '确定要退出游戏吗？未保存的游戏进度可能会丢失。',
      );
      const zhDialogText = (await page.getByTestId('exit-game-dialog').textContent()) ?? '';
      expect(zhDialogText.includes('服务器')).toBe(false);
      await page.getByTestId('exit-cancel-btn').click();

      // Switch back to English via Settings and verify English Exit dialog copy
      await page.getByTestId('settings-language-select').selectOption('en');
      await expect(page.locator('html')).toHaveAttribute('lang', 'en');
      await openExitDesktopFromMenu(page);
      await expect(page.getByTestId('exit-game-warning')).toContainText(
        'Are you sure you want to exit? Any unsaved progress may be lost.',
      );
      const enDialogText = (await page.getByTestId('exit-game-dialog').textContent()) ?? '';
      expect(enDialogText.toLowerCase().includes('server')).toBe(false);

      // 7. Intercept POST /api/v1/system/exit so the harness stays alive while asserting
      // Save & Exit fires POST /worlds/:id/saves strictly before POST /api/v1/system/exit
      const exitSequence: string[] = [];
      let postExitApiRequests = 0;
      let exitTriggered = false;

      page.on('request', (req) => {
        const pathname = new URL(req.url()).pathname;
        if (exitTriggered && pathname.startsWith('/api/v1/')) {
          postExitApiRequests += 1;
        }
        if (req.method() === 'POST' && /^\/api\/v1\/worlds\/[^/]+\/saves$/.test(pathname)) {
          exitSequence.push('save');
        }
      });

      await page.route('**/api/v1/system/exit', async (route) => {
        exitSequence.push('exit');
        exitTriggered = true;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ status: 'exiting' }),
        });
      });

      await page.getByTestId('exit-save-and-exit-btn').click();
      await expect(page.getByTestId('exited-screen')).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId('exited-screen-title')).toHaveText('Game Saved & Exited');
      expect(exitSequence).toEqual(['save', 'exit']);

      // Click around the static exited screen and confirm zero trailing /api/v1 calls or errors
      await page.getByTestId('exited-screen-title').click();
      await page.waitForTimeout(300);
      expect(postExitApiRequests).toBe(0);
      expect(blockedExternal).toEqual([]);
      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('multi-base flow: establish shared base at rival hub, buy & schedule at Base #2, verify CloseBase guards and live en <-> zh-CN switching offline', async ({
    page,
  }) => {
    const harness = await startFullStackHarness();
    const blockedExternal = await attachOfflineGuard(page);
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
      await page.goto(harness.baseUrl, { waitUntil: 'networkidle' });
      await openNewGameSetupFromMainMenu(page);

      // 1. Create world at APT_WST
      await page.getByTestId('setup-world-name').fill('Multi-Base E2E Campaign');
      await page.getByTestId('setup-airline-name').fill('Skyline Multi-Base');
      await page.getByTestId('setup-seed').fill('e2e-multibase-01');
      await selectAirportFromPicker(page, 'setup-home-airport', 'WST', 'APT_WST');
      await page.getByTestId('setup-create-submit').click();
      await waitForMapShell(page, 25_000);
      await page.getByTestId('nav-overview').click();
      await expect(page.getByTestId('overview-screen')).toBeVisible();
      await expect(page.getByTestId('overview-operating-bases')).toBeVisible();
      await expect(page.getByTestId('overview-base-badge-WST')).toBeVisible();

      // 2. Inspect Rivals to pick a rival's operating base IATA distinct from WST
      await page.getByTestId('nav-rivals').click();
      await expect(page.getByTestId('rivals-table')).toBeVisible();
      const rivalBaseBadges = page.locator('[data-testid^="rival-bases-"] span');
      const badgeCount = await rivalBaseBadges.count();
      let rivalHubIata = '';
      for (let i = 0; i < badgeCount; i += 1) {
        const text = ((await rivalBaseBadges.nth(i).textContent()) ?? '').trim();
        if (/^[A-Z]{3}$/.test(text) && text !== 'WST') {
          rivalHubIata = text;
          break;
        }
      }
      expect(rivalHubIata).toMatch(/^[A-Z]{3}$/);

      // 3. Open Airport Market, locate the rival hub, verify rival base presence & authoritative fees
      await page.getByTestId('nav-airports').click();
      await expect(page.getByTestId('airport-market-screen')).toBeVisible();
      await page.getByTestId('airport-market-search').fill(rivalHubIata);
      await page.getByTestId(`airport-row-${rivalHubIata}`).click();
      await expect(page.getByTestId('airport-bases-panel')).toBeVisible();
      await expect(page.getByTestId('airport-rival-bases')).toContainText('Rival Base');
      await expect(page.getByTestId('airport-establish-fee')).toContainText('$15,000,000.00');
      await expect(page.getByTestId('airport-extra-overhead')).toContainText('$2,500.00');

      // Queue EstablishBase at rival hub & verify pending badge + duplicate click disabled
      await page.getByTestId('airport-establish-base-btn').click();
      await expect(page.getByTestId('airport-base-notice')).toBeVisible({ timeout: 10_000 });
      await expect(page.getByTestId('airport-pending-base-badge')).toContainText('Queued: Open Base');
      await expect(page.getByTestId('airport-establish-base-btn')).toBeDisabled();

      // 4. Advance Week 1 -> Week 2 and verify shared-hub presence on Overview & Airport Market
      await page.getByTestId('nav-overview').click();
      await expect(page.getByTestId(`overview-pending-base-${rivalHubIata}`)).toBeVisible();
      await page.getByTestId('advance-week-btn').click();
      await expect(page.getByTestId('header-week')).toContainText('Week 2', { timeout: 30_000 });
      await expect(page.getByTestId('overview-base-badge-WST')).toBeVisible();
      await expect(page.getByTestId(`overview-base-badge-${rivalHubIata}`)).toBeVisible();

      await page.getByTestId(`overview-base-badge-${rivalHubIata}`).click();
      await expect(page.getByTestId('airport-market-screen')).toBeVisible();
      await expect(page.getByTestId('airport-your-base-badge')).toBeVisible();
      await expect(page.getByTestId('airport-shared-hub-badge')).toBeVisible();
      await expect(page.getByTestId('airport-rival-bases')).toContainText('Rival Base');

      // 5. Buy an aircraft at Base #2 on Aircraft Market screen, then advance to Week 3
      await page.getByTestId('nav-aircraft').click();
      await expect(page.getByTestId('aircraft-market-screen')).toBeVisible();
      await page.getByTestId('fleet-delivery-base').click();
      await page.getByTestId('fleet-delivery-base').fill(rivalHubIata);
      const base2Option = page
        .locator('[data-testid^="fleet-delivery-base-option-"]')
        .filter({ hasText: rivalHubIata })
        .first();
      await expect(base2Option).toBeVisible();
      const base2OptionTestId = (await base2Option.getAttribute('data-testid')) ?? '';
      const base2OptionValue = base2OptionTestId.replace('fleet-delivery-base-option-', '');
      expect(base2OptionValue.length).toBeGreaterThan(0);
      await base2Option.click();
      await expect(page.getByTestId('fleet-delivery-base')).toHaveAttribute(
        'data-selected-value',
        base2OptionValue,
      );
      await page.getByTestId('buy-aircraft-AC_NB_180').click();
      await expect(page.getByTestId('fleet-batch-notice')).toBeVisible({ timeout: 10_000 });

      await page.getByTestId('nav-overview').click();
      await page.getByTestId('advance-week-btn').click();
      await expect(page.getByTestId('header-week')).toContainText('Week 3', { timeout: 30_000 });

      // 6. Verify aircraft stationed at Base #2, open Gantt from Base #2, and submit schedule
      await page.getByTestId('nav-fleet').click();
      await expect(page.getByTestId('owned-fleet-table')).toBeVisible();
      await selectAirportFromPicker(page, 'fleet-base-filter', rivalHubIata, base2OptionValue);
      await expect(page.getByTestId('owned-fleet-table')).toContainText(rivalHubIata);
      await page.locator('[data-testid^="open-gantt-"]').first().click();

      await expect(page.getByTestId('tail-schedule-workspace')).toBeVisible();
      // Select a destination in the same region as Base #2 so AC_NB_180 is guaranteed within range
      const mbWorldsResp = await fetch(`${harness.baseUrl}/api/v1/worlds`);
      const mbWorldsJson = (await mbWorldsResp.json()) as {
        readonly worlds: readonly { readonly worldId: string }[];
      };
      const mbWorldId = mbWorldsJson.worlds[0]?.worldId ?? '';
      expect(mbWorldId.length).toBeGreaterThan(0);
      const mbAirportsResp = await fetch(
        `${harness.baseUrl}/api/v1/worlds/${encodeURIComponent(mbWorldId)}/airports?pageSize=200`,
      );
      const mbAirportsJson = (await mbAirportsResp.json()) as {
        readonly airports: readonly {
          readonly id: string;
          readonly iataCode: string;
          readonly region: string;
        }[];
      };
      const base2Airport = mbAirportsJson.airports.find((a) => a.id === base2OptionValue);
      const b2DestAirport =
        mbAirportsJson.airports.find(
          (a) => a.id !== base2OptionValue && base2Airport && a.region === base2Airport.region,
        ) ?? mbAirportsJson.airports.find((a) => a.id !== base2OptionValue);
      expect(b2DestAirport).toBeTruthy();

      await page.getByTestId('schedule-create-fl-btn').click();
      await completeFlightLineModal(page, {
        baseId: base2OptionValue,
        stops: [{ query: b2DestAirport?.iataCode ?? '', airportId: b2DestAirport?.id ?? '' }],
        modelId: 'AC_NB_180',
        assignAllOnFirstTail: true,
      });

      await page.getByTestId('nav-overview').click();
      await page.getByTestId('advance-week-btn').click();
      await expect(page.getByTestId('header-week')).toContainText('Week 4', { timeout: 30_000 });

      // 7. Verify CloseBase guard on Base #2 (blocked while aircraft is stationed there)
      await page.getByTestId(`overview-base-badge-${rivalHubIata}`).click();
      await expect(page.getByTestId('airport-close-base-btn')).toBeDisabled();
      await expect(page.getByTestId('airport-close-base-reason')).toContainText('aircraft stationed here');

      // 8. Live en -> zh-CN localization check across multi-base screens & World Map
      await switchInGameLocale(page, 'zh-CN', 'nav-airports');
      await expect(page.getByTestId('airport-your-base-badge')).toContainText('我方基地');
      await expect(page.getByTestId('airport-shared-hub-badge')).toContainText('共享枢纽');
      await expect(page.getByTestId('airport-close-base-reason')).toContainText('驻场于此');

      await page.getByTestId('nav-overview').click();
      await expect(page.getByTestId('overview-operating-bases')).toContainText('运营基地（2 个）');

      await page.getByTestId('nav-rivals').click();
      await expect(page.getByTestId('rivals-table')).toContainText('运营基地');

      await backToMap(page);
      await expect(page.getByTestId('live-map-player-base-badge')).toContainText('我方基地');
      await expect(page.getByTestId('live-map-rival-base-badge')).toContainText('对手基地');

      // Switch back to English cleanly
      await switchInGameLocale(page, 'en');
      await expect(page.getByTestId('live-map-player-base-badge')).toContainText('Your Base');

      // 9. Increment C: Unassign previously scheduled daily aircraft at Base #2 if Monday commitments exist
      //    (or Clear & Rebase directly), then Rebase back to WST, verify pending badge + zh-CN copy, and CloseBase(Base #2)!
      await page.getByTestId('nav-fleet').click();
      await expect(page.getByTestId('owned-fleet-table')).toBeVisible();
      await selectAirportFromPicker(page, 'fleet-base-filter', '', 'ALL');

      const rebaseBtn = page.locator('[data-testid^="rebase-btn-"]').first();
      await expect(rebaseBtn).toBeVisible();
      let currentWeek = 4;
      if (await rebaseBtn.isDisabled()) {
        await expect(
          page.locator('[data-testid^="rebase-disabled-hint-"]').first(),
        ).toContainText('unassign schedule first');
        const unassignBtn = page.locator('[data-testid^="unassign-schedule-"]').first();
        await expect(unassignBtn).toBeVisible();
        await unassignBtn.click();
        await expect(page.getByTestId('fleet-batch-notice')).toBeVisible({ timeout: 10_000 });

        await page.getByTestId('nav-overview').click();
        await page.getByTestId('advance-week-btn').click();
        currentWeek += 1;
        await expect(page.getByTestId('header-week')).toContainText(`Week ${String(currentWeek)}`, {
          timeout: 30_000,
        });

        await page.getByTestId('nav-fleet').click();
        await expect(page.getByTestId('owned-fleet-table')).toBeVisible();
        await selectAirportFromPicker(page, 'fleet-base-filter', '', 'ALL');
      }

      await expect(rebaseBtn).toBeEnabled();
      await rebaseBtn.click();
      await expect(page.getByTestId('fleet-batch-notice')).toBeVisible({ timeout: 10_000 });
      await expect(page.locator('[data-testid^="pending-rebase-badge-"]').first()).toContainText(
        'Rebasing to WST next week',
      );
      await expect(rebaseBtn).toBeDisabled();

      // Check zh-CN copy on the pending rebase badge before advancing week
      await switchInGameLocale(page, 'zh-CN', 'nav-fleet');
      await expect(page.locator('[data-testid^="pending-rebase-badge-"]').first()).toContainText(
        '下周转场至 WST',
      );
      await switchInGameLocale(page, 'en', 'nav-fleet');

      // Advance week so RebaseAircraft executes
      await page.getByTestId('nav-overview').click();
      await page.getByTestId('advance-week-btn').click();
      currentWeek += 1;
      await expect(page.getByTestId('header-week')).toContainText(`Week ${String(currentWeek)}`, {
        timeout: 30_000,
      });

      // Confirm aircraft is now stationed at WST, and CloseBase on Base #2 is now enabled & succeeds!
      await page.getByTestId('nav-fleet').click();
      await selectAirportFromPicker(page, 'fleet-base-filter', 'WST', 'APT_WST');
      await expect(page.getByTestId('owned-fleet-table')).toContainText('WST');

      await page.getByTestId('nav-overview').click();
      await page.getByTestId(`overview-base-badge-${rivalHubIata}`).click();
      await expect(page.getByTestId('airport-close-base-btn')).toBeEnabled();
      await page.getByTestId('airport-close-base-btn').click();
      await expect(page.getByTestId('airport-base-notice')).toBeVisible({ timeout: 10_000 });

      await page.getByTestId('nav-overview').click();
      await page.getByTestId('advance-week-btn').click();
      currentWeek += 1;
      await expect(page.getByTestId('header-week')).toContainText(`Week ${String(currentWeek)}`, {
        timeout: 30_000,
      });
      await expect(page.getByTestId('overview-operating-bases')).toContainText(
        'Operating Bases (1)',
      );
      await expect(page.getByTestId(`overview-base-badge-${rivalHubIata}`)).toHaveCount(0);

      expect(blockedExternal).toEqual([]);
      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('UI_DESIGN v0.2.2 P0-1: Graphite Dark tokens, independent accent/density/locale preferences, Main Menu lifecycle & mid-turn queued plan save/leave/resume', async ({
    page,
  }) => {
    const harness = await startFullStackHarness();
    const blockedExternal = await attachOfflineGuard(page);
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];

    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });

    try {
      await page.goto(harness.baseUrl, { waitUntil: 'domcontentloaded' });
      await expect(page.getByTestId('main-menu-screen')).toBeVisible();

      // 1. Cold launch with zero saves: Resume & Load Game hidden; New Game, Settings & local Exit to Desktop visible
      await expect(page.getByTestId('main-menu-resume-btn')).toHaveCount(0);
      await expect(page.getByTestId('main-menu-load-btn')).toHaveCount(0);
      await expect(page.getByTestId('main-menu-new-game-btn')).toBeVisible();
      await expect(page.getByTestId('main-menu-settings-btn')).toBeVisible();
      await expect(page.getByTestId('main-menu-exit-desktop-btn')).toBeVisible();

      // 2. Verify Graphite Dark neutral background (#141414 = rgb(20, 20, 20), zero navy/purple tint) & Champagne default accent
      const initialTokens = await page.evaluate(() => {
        const rootStyle = getComputedStyle(document.documentElement);
        const menuEl = document.querySelector('[data-testid="main-menu-screen"]');
        return {
          theme: document.documentElement.dataset.theme,
          density: document.documentElement.dataset.density,
          accent: rootStyle.getPropertyValue('--accent').trim().toUpperCase(),
          bgRgb: menuEl ? getComputedStyle(menuEl).backgroundColor : '',
        };
      });
      expect(initialTokens.theme).toBe('graphite-dark');
      expect(initialTokens.density).toBe('comfortable');
      expect(initialTokens.accent).toBe('#C9A66B');
      expect(initialTokens.bgRgb).toBe('rgb(20, 20, 20)');

      // 3. Main Menu Settings: change accent to Jade & density to Compact before world creation
      await page.getByTestId('main-menu-settings-btn').click();
      await expect(page.getByTestId('main-menu-settings-view')).toBeVisible();
      await page.getByTestId('appearance-accent-jade').click();
      await page.getByTestId('appearance-density-compact').click();
      const afterMenuPrefs = await page.evaluate(() => ({
        density: document.documentElement.dataset.density,
        accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim().toUpperCase(),
      }));
      expect(afterMenuPrefs.density).toBe('compact');
      expect(afterMenuPrefs.accent).toBe('#60B6A0');
      await page.getByTestId('settings-back-to-menu-btn').click();

      // 4. Create campaign and verify active gameplay shell omits New Game (`nav-setup`)
      await openNewGameSetupFromMainMenu(page);
      await page.getByTestId('setup-airline-name').fill('Graphite Carrier');
      await page.getByTestId('setup-world-name').fill('P0-1 Campaign');
      await page.getByTestId('setup-seed').fill('e2e-p01-graphite-01');
      await selectAirportFromPicker(page, 'setup-home-airport', 'WST', 'APT_WST');
      await page.getByTestId('setup-create-submit').click();

      await waitForMapShell(page, 25_000);
      await expect(page.getByTestId('nav-setup')).toHaveCount(0);

      // 5. Queue a mid-turn plan (BuyAircraft) in Aircraft Market and verify header badge + /plan-projection API
      await page.getByTestId('nav-aircraft').click();
      await page.getByTestId('buy-aircraft-AC_NB_180').click();
      await expect(page.getByTestId('fleet-batch-notice')).toBeVisible();
      await expect(page.getByTestId('hud-queued-plans-count')).toHaveText('1');
      await expect(page.getByTestId('header-queued-plans')).toContainText('Queued Plans');

      // 6. Switch locale via Menu -> Settings and confirm queued plan & Tail Schedule survive untouched
      await page.getByTestId('nav-schedule').click();
      await expect(page.getByTestId('tail-schedule-workspace')).toBeVisible();
      await switchInGameLocale(page, 'zh-CN', 'nav-schedule');
      await expect(page.getByTestId('hud-queued-plans-count')).toHaveText('1');
      await expect(page.getByTestId('header-queued-plans')).toContainText('待执行计划');
      await expect(page.getByTestId('tail-schedule-workspace')).toBeVisible();
      await switchInGameLocale(page, 'en', 'nav-schedule');
      await expect(page.getByTestId('tail-schedule-workspace')).toBeVisible();

      // 7. In-Game Menu -> Exit to Main Menu -> verify truthful durable-turn & preserved-queued-plans copy -> Save & Return to Menu
      await page.getByTestId('header-ingame-menu-btn').click();
      await expect(page.getByTestId('ingame-menu-dialog')).toBeVisible();
      await page.getByTestId('ingame-menu-exit-main-btn').click();
      await expect(page.getByTestId('exit-game-dialog')).toBeVisible();
      await expect(page.getByTestId('exit-game-durable-note')).toBeVisible();
      await expect(page.getByTestId('exit-game-unsaved-callout')).toContainText('1 queued plan(s)');
      const leaveCopy = ((await page.getByTestId('exit-game-dialog').textContent()) ?? '').toLowerCase();
      expect(leaveCopy.includes('server')).toBe(false);

      await page.getByTestId('exit-save-and-exit-btn').click();
      await expect(page.getByTestId('main-menu-screen')).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId('main-menu-resume-btn')).toBeVisible();
      await expect(page.getByTestId('main-menu-load-btn')).toBeVisible();
      await expect(page.getByTestId('main-menu-resume-card')).toContainText('Graphite Carrier');
      await expect(page.getByTestId('main-menu-resume-card')).toContainText('WST');

      // Verify Load Game view displays base IATA and pending plan badge on the manual save slot, then load it!
      await page.getByTestId('main-menu-load-btn').click();
      await expect(page.getByTestId('setup-saves-list')).toContainText('1 queued plan(s)');
      await expect(page.getByTestId('setup-saves-list')).toContainText('WST');
      const queuedSaveLoadPromise = page.waitForResponse(
        (resp) =>
          /\/api\/v1\/saves\/[^/]+\/load$/.test(new URL(resp.url()).pathname) &&
          resp.request().method() === 'POST',
        { timeout: 20_000 },
      );
      await page
        .locator('[data-testid^="setup-save-row-"][data-slot-kind="manual"]')
        .first()
        .locator('[data-testid^="setup-load-save-"]')
        .click();
      expect((await queuedSaveLoadPromise).ok()).toBe(true);

      // 8. Confirm loaded campaign still has the mid-turn queued plan intact and executes it on Advance 1 Week!
      await waitForMapShell(page, 15_000);
      await expect(page.getByTestId('hud-queued-plans-count')).toHaveText('1');
      await page.getByTestId('advance-week-btn').click();
      await expect(page.getByTestId('header-week')).toContainText('Week 2', { timeout: 30_000 });
      await page.getByTestId('nav-overview').click();
      await expect(page.getByTestId('overview-screen')).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId('overview-kpi-fleet-routes')).toContainText('1 / 0');

      expect(blockedExternal).toEqual([]);
      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('UI_DESIGN v0.2.2 P0-2: edge-to-edge map shell, Mercator default + persisted Globe toggle, persistent covered canvas flat idle frameCount, accessible modal/IME guards, Queued Plans cancel & responsive en/zh-CN layout', async ({
    page,
  }) => {
    const harness = await startFullStackHarness();
    const blockedExternal = await attachOfflineGuard(page);
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];

    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });

    const screenshotDir = process.env.AIRLINE_TYCOON_P02_SCREENSHOT_DIR ?? '';
    const captureShot = async (filename: string) => {
      if (!screenshotDir) return;
      fs.mkdirSync(screenshotDir, { recursive: true });
      await page.screenshot({
        path: path.join(screenshotDir, filename),
        fullPage: false,
        animations: 'disabled',
      });
    };

    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(harness.baseUrl, { waitUntil: 'domcontentloaded' });
      await openNewGameSetupFromMainMenu(page);

      await page.getByTestId('setup-airline-name').fill('Meridian Air');
      await page.getByTestId('setup-world-name').fill('P0-2 Map Shell World');
      await page.getByTestId('setup-seed').fill('e2e-p02-shell-01');
      await selectAirportFromPicker(page, 'setup-home-airport', 'WST', 'APT_WST');
      await page.getByTestId('setup-create-submit').click();

      await waitForMapShell(page, 25_000);

      // 1. Edge-to-edge viewport map with zero permanent sidebar, zero page-wide scroll, and Mercator default
      const mapWaitTimeoutMs = process.env.CI === 'true' ? 60_000 : 25_000;
      await page.waitForFunction(
        () => {
          const t = window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry();
          return Boolean(t && t.styleLoaded && t.workerLoaded && t.airportCount > 0);
        },
        undefined,
        { timeout: mapWaitTimeoutMs },
      );

      const shellMetrics = await page.evaluate(() => {
        const mapBox = document
          .querySelector('[data-testid="world-map-canvas-wrapper"]')
          ?.getBoundingClientRect();
        const telemetry = window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry();
        return {
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          scrollWidth: document.documentElement.scrollWidth,
          scrollHeight: document.documentElement.scrollHeight,
          mapWidth: mapBox?.width ?? 0,
          mapHeight: mapBox?.height ?? 0,
          projection: telemetry?.projection ?? null,
          instanceId: telemetry?.instanceId ?? 0,
        };
      });
      expect(shellMetrics.mapWidth).toBe(shellMetrics.innerWidth);
      expect(shellMetrics.mapHeight).toBe(shellMetrics.innerHeight);
      expect(shellMetrics.scrollWidth).toBeLessThanOrEqual(shellMetrics.innerWidth + 2);
      expect(shellMetrics.scrollHeight).toBeLessThanOrEqual(shellMetrics.innerHeight + 2);
      expect(shellMetrics.projection).toBe('mercator');
      expect(shellMetrics.instanceId).toBeGreaterThan(0);

      // Verify clean HUD initial metrics: "—" for profit before any completed week, 1 base WST, 0 queued plans, UTC clock,
      // zero false stale banner, zero false Unsaved changes pill, zero diagnostic v0 label or HUD language selector
      await expect(page.getByTestId('hud-weekly-profit')).toHaveText('—');
      await expect(page.getByTestId('hud-operating-bases')).toContainText('WST');
      await expect(page.getByTestId('hud-utc-clock')).toContainText('UTC');
      await expect(page.getByTestId('hud-queued-plans-count')).toHaveText('0');
      await expect(page.getByTestId('stale-data-banner')).toHaveCount(0);
      await expect(page.getByTestId('header-save-status')).toHaveCount(0);
      await expect(page.locator('#language-select')).toHaveCount(0);
      const hudInitialText = (await page.getByTestId('game-hud').textContent()) ?? '';
      expect(hudInitialText).not.toMatch(/\bv0\b/);

      // 2. Test floating Map Controls (Search jump, Layers popover, Zoom +/-, Projection toggle + persistence)
      await page.getByTestId('map-search-toggle-btn').click();
      await expect(page.getByTestId('map-search-popover')).toBeVisible();
      await page.getByTestId('map-search-input').fill('PAC');
      await page.getByTestId('map-search-result-PAC').click();
      await expect(page.getByTestId('live-map-selected-airport')).toContainText('PAC');

      await page.getByTestId('map-layers-toggle-btn').click();
      await expect(page.getByTestId('map-layers-popover')).toBeVisible();
      await page.getByTestId('map-label-mode-iata').click();
      await page.getByTestId('map-layers-toggle-btn').click();

      // Toggle Mercator -> Globe and confirm localStorage persistence + preserved geographic focus
      await page.getByTestId('map-projection-toggle-btn').click();
      await page.waitForFunction(
        () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry()?.projection === 'globe',
      );
      expect(await page.evaluate(() => window.localStorage.getItem('airline-tycoon.mapProjection'))).toBe(
        'globe',
      );

      // Toggle back to Mercator and set a specific camera position to verify workspace preservation
      await page.getByTestId('map-projection-toggle-btn').click();
      await page.waitForFunction(
        () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry()?.projection === 'mercator',
      );
      await page.evaluate(() => {
        window.__AIRLINE_TYCOON_MAP_DEBUG__?.setCamera({
          centerLon: -95.25,
          centerLat: 34.5,
          zoom: 4.25,
        });
      });

      const {
        waitForBrowserDoubleRaf,
        computeBoundedObsMs,
        waitIdleFrames,
        drainAndAssertCoveredFlatFrames,
      } = await createMapFrameHelpers(page);

      const cameraBeforeWorkspaces = await page.evaluate(
        () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getCamera?.() ?? null,
      );
      const framesBeforeWorkspaces = await waitIdleFrames();

      // 3. Repeated full-screen workspace transitions & distinct workspace separation:
      //    Fleet (Owned/Planned only) !== Aircraft (Market catalog), Routes (Portfolio) !== Schedule (Gantt above fold)
      await page.getByTestId('nav-fleet').click();
      await expect(page.getByTestId('fleet-screen')).toBeVisible();
      await expect(page.getByTestId('aircraft-market-screen')).toHaveCount(0);
      await expect(page.getByTestId('aircraft-market-table')).toHaveCount(0);
      await expect(page.getByTestId('workspace-back-to-map-btn')).toBeVisible();
      await expect(page.getByTestId('stale-data-banner')).toHaveCount(0);

      // Covered map MUST remain mounted (non-zero box, not display:none), inert, aria-hidden, and suspended with flat frameCount
      const coveredState = await page.evaluate(() => {
        const layer = document.querySelector('[data-testid="persistent-map-layer"]');
        const canvasWrapper = document.querySelector('[data-testid="world-map-canvas-wrapper"]');
        const style = layer ? getComputedStyle(layer) : null;
        const rect = canvasWrapper?.getBoundingClientRect();
        const telemetry = window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry();
        return {
          display: style?.display ?? '',
          inert: layer?.hasAttribute('inert') ?? false,
          ariaHidden: layer?.getAttribute('aria-hidden') ?? null,
          width: rect?.width ?? 0,
          height: rect?.height ?? 0,
          suspended: telemetry?.suspended ?? false,
          instanceId: telemetry?.instanceId ?? 0,
          frameCount: telemetry?.frameCount ?? 0,
        };
      });
      expect(coveredState.display).not.toBe('none');
      expect(coveredState.inert).toBe(true);
      expect(coveredState.ariaHidden).toBe('true');
      expect(coveredState.width).toBeGreaterThan(0);
      expect(coveredState.height).toBeGreaterThan(0);
      expect(coveredState.suspended).toBe(true);
      expect(coveredState.instanceId).toBe(shellMetrics.instanceId);

      const settledCoveredFleetFrames = await drainAndAssertCoveredFlatFrames(framesBeforeWorkspaces);

      // Return to map via Back to map (zero visual changes while covered -> 0 extra frames)
      await backToMap(page);
      await waitForBrowserDoubleRaf();
      const afterFleetReturn = await page.evaluate(() => ({
        telemetry: window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry() ?? null,
        camera: window.__AIRLINE_TYCOON_MAP_DEBUG__?.getCamera?.() ?? null,
      }));
      expect(afterFleetReturn.telemetry?.instanceId).toBe(shellMetrics.instanceId);
      expect(afterFleetReturn.telemetry?.suspended).toBe(false);
      expect(afterFleetReturn.telemetry?.frameCount).toBe(settledCoveredFleetFrames);
      expect(afterFleetReturn.camera?.centerLon).toBeCloseTo(
        cameraBeforeWorkspaces?.centerLon ?? 0,
        2,
      );
      expect(afterFleetReturn.camera?.centerLat).toBeCloseTo(
        cameraBeforeWorkspaces?.centerLat ?? 0,
        2,
      );
      expect(afterFleetReturn.camera?.zoom).toBeCloseTo(cameraBeforeWorkspaces?.zoom ?? 0, 2);

      // Open Schedule -> verify Tail Schedule empty state & flat covered frameCount -> return via Escape (with IME guard)
      const preScheduleFrames = afterFleetReturn.telemetry?.frameCount ?? settledCoveredFleetFrames;
      await page.getByTestId('nav-schedule').click();
      await expect(page.getByTestId('tail-schedule-workspace')).toBeVisible();
      await expect(page.getByTestId('routes-portfolio-screen')).toHaveCount(0);

      // Dispatch IME-composing Escape (keyCode 229) -> must NOT close workspace!
      await page.evaluate(() => {
        const evt = new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        });
        Object.defineProperty(evt, 'keyCode', { value: 229 });
        window.dispatchEvent(evt);
      });
      await expect(page.getByTestId('workspace-overlay')).toBeVisible();

      const settledCoveredScheduleFrames = await drainAndAssertCoveredFlatFrames(preScheduleFrames);

      // Normal Escape returns cleanly to map with exact same instance & flat idle frameCount
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('workspace-overlay')).toHaveCount(0);
      await waitForBrowserDoubleRaf();
      const postEscapeObsMs = computeBoundedObsMs(
        afterFleetReturn.telemetry?.p95FrameMs ?? 0,
      );
      await page.waitForTimeout(postEscapeObsMs);
      const afterScheduleReturn = await page.evaluate(
        () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry() ?? null,
      );
      expect(afterScheduleReturn?.instanceId).toBe(shellMetrics.instanceId);
      expect(afterScheduleReturn?.frameCount).toBe(settledCoveredScheduleFrames);

      // 4. Queue a plan (BuyAircraft in Aircraft Market), verify Planned Fleet in Fleet & Schedule selector, open Queued Plans modal, test inertness/focus/IME/cancel
      await page.getByTestId('nav-aircraft').click();
      await expect(page.getByTestId('aircraft-market-screen')).toBeVisible();
      await expect(page.getByTestId('fleet-screen')).toHaveCount(0);
      await captureShot('p021-aircraft-en.png');

      await page.getByTestId('buy-aircraft-AC_NB_180').click();
      await expect(page.getByTestId('fleet-batch-notice')).toBeVisible();
      await expect(page.getByTestId('hud-queued-plans-count')).toHaveText('1');
      await expect(page.getByTestId('hud-cash-icon')).toBeVisible();
      await expect(page.getByTestId('hud-cash-metric')).not.toContainText('Cash');
      await expect(page.getByTestId('hud-fleet-icon')).toBeVisible();
      await expect(page.getByTestId('hud-fleet-count')).not.toContainText('Fleet');
      await expect(page.getByTestId('hud-fleet-count')).not.toContainText('planned');
      await expect(page.getByTestId('hud-planned-fleet-cue')).toHaveText('+1');
      await page.getByTestId('hud-fleet-count').hover();
      await expect(page.getByTestId('hud-fleet-tooltip')).toContainText('0 owned · 1 planned');
      // P1-1.7a: Verify top-bar portaled tooltips center directly beneath both Fleet and Cash metric pills (<= 4px)
      const fleetTriggerBox = await page.getByTestId('hud-fleet-count').boundingBox();
      const fleetTipBox = await page.getByTestId('hud-fleet-tooltip').boundingBox();
      expect(fleetTriggerBox).not.toBeNull();
      expect(fleetTipBox).not.toBeNull();
      if (fleetTriggerBox && fleetTipBox) {
        const trigCenter = fleetTriggerBox.x + fleetTriggerBox.width / 2;
        const tipCenter = fleetTipBox.x + fleetTipBox.width / 2;
        expect(Math.abs(tipCenter - trigCenter)).toBeLessThanOrEqual(4);
      }
      await page.getByTestId('hud-cash-metric').hover();
      await expect(page.getByTestId('hud-cash-tooltip')).toContainText('Cash');
      const cashTriggerBox = await page.getByTestId('hud-cash-metric').boundingBox();
      const cashTipBox = await page.getByTestId('hud-cash-tooltip').boundingBox();
      expect(cashTriggerBox).not.toBeNull();
      expect(cashTipBox).not.toBeNull();
      if (cashTriggerBox && cashTipBox) {
        const trigCenter = cashTriggerBox.x + cashTriggerBox.width / 2;
        const tipCenter = cashTipBox.x + cashTipBox.width / 2;
        expect(Math.abs(tipCenter - trigCenter)).toBeLessThanOrEqual(4);
      }
      await expect(page.getByTestId('hud-projected-cash')).toBeVisible();

      // Verify Planned Fleet appears in Fleet workspace AND in Schedule's tail tabs
      await page.getByTestId('nav-fleet').click();
      await expect(page.getByTestId('planned-fleet-panel')).toBeVisible();
      await expect(page.getByTestId('planned-fleet-table')).toContainText('Narrowbody 180');
      await page.getByTestId('nav-schedule').click();
      await expect(page.getByTestId('tail-schedule-workspace')).toContainText('Planned');
      await expect(page.getByTestId('schedule-tail-gantt')).toBeVisible();
      await backToMap(page);

      const queuedTrigger = page.getByTestId('header-queued-plans');
      await queuedTrigger.focus();
      await queuedTrigger.click();
      await expect(page.getByTestId('queued-plans-modal')).toBeVisible();
      await expect(page.getByTestId('queued-plans-list')).toContainText('Narrowbody 180');
      await expect(page.getByTestId('queued-plans-list')).toContainText('WST');

      // Background map & chrome layer must both be strictly inert while modal is open
      const modalInertCheck = await page.evaluate(() => ({
        mapInert:
          document.querySelector('[data-testid="persistent-map-layer"]')?.hasAttribute('inert') ??
          false,
        chromeInert:
          document.querySelector('[data-testid="gameplay-chrome-layer"]')?.hasAttribute('inert') ??
          false,
        activeInsideModal:
          document
            .querySelector('[data-testid="queued-plans-modal"]')
            ?.contains(document.activeElement) ?? false,
      }));
      expect(modalInertCheck.mapInert).toBe(true);
      expect(modalInertCheck.chromeInert).toBe(true);
      expect(modalInertCheck.activeInsideModal).toBe(true);

      // IME Escape inside modal must NOT dismiss modal
      await page.evaluate(() => {
        const evt = new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        });
        Object.defineProperty(evt, 'keyCode', { value: 229 });
        document.dispatchEvent(evt);
      });
      await expect(page.getByTestId('queued-plans-modal')).toBeVisible();

      // Normal Escape closes modal and restores focus to Queued Plans button
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('queued-plans-modal')).toHaveCount(0);
      await expect(queuedTrigger).toBeFocused();

      // Reopen Queued Plans modal and cancel the queued plan via DELETE /commands/:batchId
      await queuedTrigger.click();
      await expect(page.getByTestId('queued-plans-modal')).toBeVisible();
      await page.locator('[data-testid^="queued-plan-cancel-"]').first().click();
      await expect(page.getByTestId('queued-plans-notice')).toBeVisible();
      await expect(page.getByTestId('queued-plans-empty')).toBeVisible();
      await expect(page.getByTestId('hud-queued-plans-count')).toHaveText('0');
      await page.getByTestId('queued-plans-close-btn').click();
      await expect(page.getByTestId('hud-projected-cash')).toHaveCount(0);

      // 5. Buy AC_NB_180 in Aircraft, create & commit a Flight Line (WST <-> PAC), advance Week 1 -> Week 2, verify zero stale banner at rest
      await page.getByTestId('nav-aircraft').click();
      await page.getByTestId('buy-aircraft-AC_NB_180').click();
      await expect(page.getByTestId('fleet-batch-notice')).toBeVisible();

      await page.getByTestId('nav-routes').click();
      await expect(page.getByTestId('routes-portfolio-screen')).toBeVisible();
      await page.getByTestId('routes-create-flight-line-btn').click();
      await completeFlightLineModal(page, {
        stops: [{ query: 'PAC', airportId: 'APT_PAC' }],
        modelId: 'AC_NB_180',
        fareDollars: '165',
        assignAllOnFirstTail: true,
      });

      // Advance Week 1 -> Week 2
      await backToMap(page);
      await page.getByTestId('advance-week-btn').click();
      await expect(page.getByTestId('header-week')).toContainText('Week 2', { timeout: 30_000 });
      await expect(page.getByTestId('stale-data-banner')).toHaveCount(0);

      // Capture Mercator map screenshot with an active committed own route (WST <-> PAC) in active accent color
      await page.evaluate(() => {
        window.__AIRLINE_TYCOON_MAP_DEBUG__?.setCamera({
          centerLon: -105,
          centerLat: 36,
          zoom: 2.3,
        });
      });
      await waitIdleFrames();
      await captureShot('p021-map-active-route-en.png');

      // Queue one more aircraft purchase (Compact Narrowbody 132, $44M) so Fleet screenshot showcases BOTH Owned Fleet and Planned Fleet
      await page.getByTestId('nav-aircraft').click();
      await page.locator('[data-testid^="buy-aircraft-"]').first().click();
      await expect(page.getByTestId('fleet-batch-notice')).toBeVisible();

      await page.getByTestId('nav-fleet').click();
      await expect(page.getByTestId('owned-fleet-table')).toBeVisible();
      await expect(page.getByTestId('planned-fleet-panel')).toBeVisible();
      await expect(page.getByTestId('stale-data-banner')).toHaveCount(0);
      await captureShot('p021-fleet-en.png');

      // Routes Portfolio screenshot (distinct from Schedule!)
      await page.getByTestId('nav-routes').click();
      await expect(page.getByTestId('routes-portfolio-screen')).toBeVisible();
      await expect(page.getByTestId('tail-schedule-workspace')).toHaveCount(0);
      await expect(page.getByTestId('routes-portfolio-screen')).toContainText('WST');
      await expect(page.getByTestId('routes-portfolio-screen')).toContainText('PAC');
      await captureShot('p021-routes-en.png');

      // Schedule screenshot (Tail Schedule Gantt with owned + planned aircraft tabs)
      await page.getByTestId('nav-schedule').click();
      await expect(page.getByTestId('tail-schedule-workspace')).toBeVisible();
      await expect(page.getByTestId('schedule-tail-gantt')).toBeVisible();
      await captureShot('p021-schedule-en.png');

      // Finance screenshot (localized ledger accounts, Graphite charts)
      await page.getByTestId('nav-reports').click();
      await expect(page.getByTestId('reports-screen')).toBeVisible();
      await expect(page.getByTestId('ledger-audit-table')).toContainText('Cash');
      await expect(page.getByTestId('ledger-audit-table')).not.toContainText('ticket_revenue');
      await captureShot('p021-finance-en.png');

      // Rivals screenshot (zero raw AIRLINE_AI_1..5 visible subtitles)
      await page.getByTestId('nav-rivals').click();
      await expect(page.getByTestId('rivals-screen')).toBeVisible();
      const rivalsText = (await page.getByTestId('rivals-table').textContent()) ?? '';
      expect(rivalsText).not.toContain('AIRLINE_AI_');
      await captureShot('p021-rivals-en.png');

      // Switch to zh-CN via Menu -> Settings and capture bilingual map shell
      await switchInGameLocale(page, 'zh-CN');
      await waitIdleFrames();
      await captureShot('p021-map-active-route-zh.png');

      // 6. Layout / overflow checks across 1280x720, 1440x900, 1920x1080, 2560x1440 in both en and zh-CN
      const viewports = [
        { width: 1280, height: 720 },
        { width: 1440, height: 900 },
        { width: 1920, height: 1080 },
        { width: 2560, height: 1440 },
      ] as const;

      for (const locale of ['en', 'zh-CN'] as const) {
        await switchInGameLocale(page, locale);
        for (const vp of viewports) {
          await page.setViewportSize(vp);
          const mapOverflow = await page.evaluate(() => ({
            dx: document.documentElement.scrollWidth - window.innerWidth,
            dy: document.documentElement.scrollHeight - window.innerHeight,
          }));
          expect(
            mapOverflow.dx,
            `Map horizontal overflow (${locale} ${String(vp.width)}x${String(vp.height)})`,
          ).toBeLessThanOrEqual(4);
          expect(
            mapOverflow.dy,
            `Map vertical overflow (${locale} ${String(vp.width)}x${String(vp.height)})`,
          ).toBeLessThanOrEqual(4);

          await page.getByTestId('nav-overview').click();
          await expect(page.getByTestId('overview-screen')).toBeVisible();
          const wsOverflow = await page.evaluate(() => ({
            dx: document.documentElement.scrollWidth - window.innerWidth,
            dy: document.documentElement.scrollHeight - window.innerHeight,
          }));
          expect(
            wsOverflow.dx,
            `Workspace horizontal overflow (${locale} ${String(vp.width)}x${String(vp.height)})`,
          ).toBeLessThanOrEqual(4);
          expect(
            wsOverflow.dy,
            `Workspace vertical overflow (${locale} ${String(vp.width)}x${String(vp.height)})`,
          ).toBeLessThanOrEqual(4);
          await backToMap(page);
        }
      }

      expect(blockedExternal).toEqual([]);
      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('UI_DESIGN v0.2.2 P0-3: universal AirportPicker, suspended-overlay map-pick with single WebGL lifecycle, same-turn planned base/schedule amendment, rejected amendment rollback & mid-turn save/load', async ({
    page,
  }) => {
    const harness = await startFullStackHarness();
    const blockedExternal = await attachOfflineGuard(page);
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];

    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });

    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(harness.baseUrl, { waitUntil: 'domcontentloaded' });
      await openNewGameSetupFromMainMenu(page);

      // 1. SetupScreen: populate unsaved draft, open Map-Pick, verify IME Escape guard + normal Escape draft preservation + covered flat frames
      await page.getByTestId('setup-airline-name').fill('Apex Meridian');
      await page.getByTestId('setup-world-name').fill('P0-3 MapPick Campaign');
      await page.getByTestId('setup-seed').fill('e2e-p03-planning-01');
      const initialHomeAirportId =
        (await page.getByTestId('setup-home-airport').getAttribute('data-selected-value')) ?? '';
      expect(initialHomeAirportId.length).toBeGreaterThan(0);

      // Map is lazy-mounted until map-pick or gameplay
      await expect(page.getByTestId('persistent-map-layer')).toHaveCount(0);

      await page.getByTestId('setup-home-airport-map-pick-btn').click();
      await expect(page.getByTestId('map-pick-bar')).toBeVisible();
      const mapWaitTimeoutMs = process.env.CI === 'true' ? 60_000 : 25_000;
      await page.waitForFunction(
        () => {
          const t = window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry();
          return Boolean(t && t.styleLoaded && t.workerLoaded && t.airportCount > 0);
        },
        undefined,
        { timeout: mapWaitTimeoutMs },
      );

      const { waitIdleFrames, drainAndAssertCoveredFlatFrames } = await createMapFrameHelpers(page);
      const setupMapTelemetry = await page.evaluate(
        () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry() ?? null,
      );
      const setupMapInstanceId = setupMapTelemetry?.instanceId ?? 0;
      expect(setupMapInstanceId).toBeGreaterThan(0);

      // SetupScreen stays mounted but suspended (`inert` + `aria-hidden="true"`) behind map-pick
      const setupSuspendedState = await page.evaluate(() => {
        const menuLayer = document.querySelector('[data-testid="main-menu-layer"]');
        return {
          inert: menuLayer?.hasAttribute('inert') ?? false,
          ariaHidden: menuLayer?.getAttribute('aria-hidden') ?? null,
        };
      });
      expect(setupSuspendedState.inert).toBe(true);
      expect(setupSuspendedState.ariaHidden).toBe('true');

      // IME-composing Escape (keyCode 229) inside MapPickBar must NOT cancel map-pick
      await page.getByTestId('map-pick-search-input').focus();
      await page.evaluate(() => {
        const evt = new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        });
        Object.defineProperty(evt, 'keyCode', { value: 229 });
        window.dispatchEvent(evt);
      });
      await expect(page.getByTestId('map-pick-bar')).toBeVisible();

      const preSetupEscapeFrames = await waitIdleFrames();

      // Normal Escape cancels map-pick, restores SetupScreen with 100% preserved draft, and suspends map cleanly
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('map-pick-bar')).toHaveCount(0);
      await expect(page.getByTestId('setup-screen')).toBeVisible();
      expect(await page.getByTestId('setup-airline-name').inputValue()).toBe('Apex Meridian');
      expect(await page.getByTestId('setup-world-name').inputValue()).toBe('P0-3 MapPick Campaign');
      expect(await page.getByTestId('setup-seed').inputValue()).toBe('e2e-p03-planning-01');
      await expect(page.getByTestId('setup-home-airport')).toHaveAttribute(
        'data-selected-value',
        initialHomeAirportId,
      );
      await drainAndAssertCoveredFlatFrames(preSetupEscapeFrames);

      // Re-open Setup Map-Pick, zoom far out so low-zoom dots are thinned, search-reveal PAC and confirm
      await page.getByTestId('setup-home-airport-map-pick-btn').click();
      await expect(page.getByTestId('map-pick-bar')).toBeVisible();
      await page.evaluate(() => {
        window.__AIRLINE_TYCOON_MAP_DEBUG__?.setCamera({
          centerLon: -100,
          centerLat: 35,
          zoom: 1.4,
        });
      });
      await page.getByTestId('map-pick-search-input').fill('PAC');
      await page.getByTestId('map-pick-search-result-PAC').click();
      await expect(page.getByTestId('map-pick-chips')).toContainText('PAC');
      await page.getByTestId('map-pick-confirm-btn').click();
      await expect(page.getByTestId('map-pick-bar')).toHaveCount(0);
      await expect(page.getByTestId('setup-home-airport')).toHaveAttribute(
        'data-selected-value',
        'APT_PAC',
      );

      // Verify IME Enter guard (keyCode 229) on Setup AirportPicker, then select APT_WST and create world
      const setupPicker = page.getByTestId('setup-home-airport');
      await setupPicker.click();
      await setupPicker.fill('WST');
      await page.evaluate(() => {
        const el = document.querySelector('[data-testid="setup-home-airport"]');
        if (!el) return;
        const evt = new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true,
        });
        Object.defineProperty(evt, 'keyCode', { value: 229 });
        el.dispatchEvent(evt);
      });
      await expect(page.getByTestId('setup-home-airport-listbox')).toBeVisible();
      await page.getByTestId('setup-home-airport-option-APT_WST').click();
      await expect(setupPicker).toHaveAttribute('data-selected-value', 'APT_WST');
      await page.getByTestId('setup-create-submit').click();

      // Verify Setup (map pick) -> Create World -> Gameplay reuses the SINGLE persistent WebGL instance (zero remounts)
      await waitForMapShell(page, 25_000);
      const gameplayInstanceId = await page.evaluate(
        () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry()?.instanceId ?? 0,
      );
      expect(gameplayInstanceId).toBe(setupMapInstanceId);

      // 2. Airport Market: use universal AirportPicker to focus APT_PAC and queue EstablishBase
      await page.getByTestId('nav-airports').click();
      await expect(page.getByTestId('airport-market-screen')).toBeVisible();
      await selectAirportFromPicker(page, 'airport-market-picker', 'PAC', 'APT_PAC');
      await expect(page.getByTestId('airport-detail-panel')).toContainText('PAC');
      await page.getByTestId('airport-establish-base-btn').click();
      await expect(page.getByTestId('airport-base-notice')).toBeVisible({ timeout: 10_000 });
      await expect(page.getByTestId('hud-queued-plans-count')).toHaveText('1');
      await expect(page.getByTestId('hud-pending-bases-badge')).toHaveText('+PAC');

      // 3. Aircraft Market: buy AC_NB_180 at owned base APT_WST (while APT_PAC is queued as planned base)
      await page.getByTestId('nav-aircraft').click();
      await expect(page.getByTestId('aircraft-market-screen')).toBeVisible();
      await expect(page.getByTestId('fleet-delivery-base')).toHaveAttribute(
        'data-selected-value',
        'APT_WST',
      );
      await page.getByTestId('buy-aircraft-AC_NB_180').click();
      await expect(page.getByTestId('fleet-batch-notice')).toBeVisible({ timeout: 10_000 });
      await expect(page.getByTestId('hud-queued-plans-count')).toHaveText('2');

      // 4. Fleet: inspect planned aircraft, verify synthetic cabin guard, and amend planned delivery base WST -> PAC (planned base!)
      await page.getByTestId('nav-fleet').click();
      await expect(page.getByTestId('planned-fleet-panel')).toBeVisible();
      const firstPlannedRow = page.locator('[data-testid^="planned-aircraft-row-"]').first();
      await expect(firstPlannedRow).toBeVisible();
      const plannedRowTestId = (await firstPlannedRow.getAttribute('data-testid')) ?? '';
      const batchRef = plannedRowTestId.replace('planned-aircraft-row-', '');
      expect(batchRef.length).toBeGreaterThan(0);

      // Synthetic MVP-100 model has !hasRealAircraftPhysics -> Configure Cabin button must be absent
      await expect(page.getByTestId(`planned-configure-cabin-${batchRef}`)).toHaveCount(0);

      await selectAirportFromPicker(page, `planned-base-target-${batchRef}`, 'PAC', 'APT_PAC');
      await page.getByTestId(`planned-base-apply-${batchRef}`).click();
      await expect(page.getByTestId('fleet-batch-notice')).toBeVisible({ timeout: 10_000 });
      await expect(firstPlannedRow).toContainText('PAC');

      // 5. Open Schedule for the planned aircraft at PAC, launch Flight Line Editor with stop_chain Map-Pick (Escape preserves draft, Confirm applies stops)
      await page.getByTestId(`planned-schedule-${batchRef}`).click();
      await expect(page.getByTestId('tail-schedule-workspace')).toBeVisible();
      await expect(page.getByTestId('schedule-tail-gantt')).toContainText('PAC');

      await page.getByTestId('schedule-create-fl-btn').click();
      await expect(page.getByTestId('flight-line-editor-modal')).toBeVisible();

      const stop2BeforeCancel =
        (await page.getByTestId('fl-stop-picker-2').getAttribute('data-selected-value')) ?? '';

      await page.getByTestId('fl-pick-chain-map-btn').click();
      await expect(page.getByTestId('flight-line-editor-modal-suspended')).toBeAttached();
      await expect(page.getByTestId('map-pick-bar')).toBeVisible();
      await expect(page.getByTestId('map-pick-chips')).toContainText('PAC');
      await page.waitForFunction(
        () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry()?.suspended === false,
        undefined,
        { timeout: 10_000 },
      );
      const baselineRouteTelemetry = await page.evaluate(() => {
        const t = window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry();
        return {
          routeCount: t?.routeCount ?? 0,
          routeSegmentCount: t?.routeSegmentCount ?? 0,
        };
      });

      await page.getByTestId('map-pick-search-input').fill('WST');
      await page.getByTestId('map-pick-search-result-WST').click();
      await page.getByTestId('map-pick-search-input').fill('TXH');
      await page.getByTestId('map-pick-search-result-TXH').click();
      await expect(page.getByTestId('map-pick-loop-closure')).toBeVisible();

      // Verify uniform pixel-spaced preview great-circle segments are rendered on the map above baseline routes
      await page.waitForFunction(
        (baseline) => {
          const t = window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry();
          return Boolean(
            t &&
              t.routeCount > baseline.routeCount &&
              t.routeSegmentCount >= baseline.routeSegmentCount + 4,
          );
        },
        baselineRouteTelemetry,
        { timeout: 10_000 },
      );

      // Escape cancels stop-chain pick: restores FlightLineEditorModal with original empty stop unchanged
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('map-pick-bar')).toHaveCount(0);
      await expect(page.getByTestId('flight-line-editor-modal')).toBeVisible();
      await expect(page.getByTestId('fl-stop-picker-2')).toHaveAttribute(
        'data-selected-value',
        stop2BeforeCancel,
      );

      // Re-open stop_chain Map-Pick: prior cancelled preview arcs are cleared back to baseline before adding new stops
      await page.getByTestId('fl-pick-chain-map-btn').click();
      await expect(page.getByTestId('map-pick-bar')).toBeVisible();
      await page.waitForFunction(
        (baseline) => {
          const t = window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry();
          return Boolean(
            t &&
              !t.suspended &&
              t.routeCount === baseline.routeCount &&
              t.routeSegmentCount === baseline.routeSegmentCount,
          );
        },
        baselineRouteTelemetry,
        { timeout: 10_000 },
      );
      // Pick WST & TXH and reorder TXH before WST (Stop 2 started empty so no pre-seeded chip to remove)
      await page.getByTestId('map-pick-search-input').fill('WST');
      await page.getByTestId('map-pick-search-result-WST').click();
      await page.getByTestId('map-pick-search-input').fill('TXH');
      await page.getByTestId('map-pick-search-result-TXH').click();
      await page.getByTestId('map-pick-move-left-2').click();
      await expect(page.getByTestId('map-pick-chip-1')).toContainText('TXH');
      await expect(page.getByTestId('map-pick-chip-2')).toContainText('WST');
      await page.getByTestId('map-pick-confirm-btn').click();
      await expect(page.getByTestId('map-pick-bar')).toHaveCount(0);

      // Verify confirmed 3-stop chain applied to FlightLineEditorModal, assign to planned tail at PAC & amend pending purchase batch via PUT
      await expect(page.getByTestId('fl-stop-picker-2')).toHaveAttribute(
        'data-selected-value',
        'APT_TXH',
      );
      await expect(page.getByTestId('fl-stop-picker-3')).toHaveAttribute(
        'data-selected-value',
        'APT_WST',
      );
      await page.getByTestId('fl-model-picker-toggle').click();
      await page.getByTestId('fl-model-card-AC_NB_180').click();
      await page.locator('[data-testid^="fl-assign-all-fit-"]').first().click();
      await expect(page.getByTestId('fl-forecast-summary')).toBeVisible({ timeout: 20_000 });
      await page.getByTestId('fl-save-btn').click();
      await expect(page.getByTestId('flight-line-editor-modal')).toHaveCount(0, { timeout: 15_000 });

      // 6. Rejected amendment rollback: attempt changing planned base back to WST in Fleet while rotation starts at PAC
      await page.getByTestId('nav-fleet').click();
      await expect(page.getByTestId('planned-fleet-panel')).toBeVisible();
      await selectAirportFromPicker(page, `planned-base-target-${batchRef}`, 'WST', 'APT_WST');
      await page.getByTestId(`planned-base-apply-${batchRef}`).click();
      await expect(page.getByTestId(`planned-base-error-${batchRef}`)).toBeVisible({
        timeout: 10_000,
      });
      await expect(page.getByTestId(`planned-base-fix-in-schedule-${batchRef}`)).toBeVisible();
      // Prior accepted plan remains intact at PAC with attached schedule
      await expect(page.getByTestId(`planned-aircraft-row-${batchRef}`)).toContainText('PAC');
      await expect(page.getByTestId('hud-queued-plans-count')).toHaveText('2');

      // 7. Mid-turn Save Game -> Load Game preserves multi-step pending plan & stable reference
      await openSaveLoadModal(page);
      await page.getByTestId('save-slot-name-input').fill('P0-3 Mid-Turn Plan');
      await page.getByTestId('save-slot-create-btn').click();
      await expect(page.getByTestId('save-load-notice')).toContainText('P0-3 Mid-Turn Plan');
      const p03ManualRow = page
        .locator('[data-testid^="save-slot-row-"][data-slot-kind="manual"]')
        .filter({ hasText: 'P0-3 Mid-Turn Plan' })
        .first();
      await p03ManualRow.locator('[data-testid^="save-slot-load-"]').click();
      await expect(page.getByTestId('save-load-confirm-box')).toBeVisible();
      const sameWeekLoadPromise = page.waitForResponse(
        (resp) =>
          /\/api\/v1\/saves\/[^/]+\/load$/.test(new URL(resp.url()).pathname) &&
          resp.request().method() === 'POST',
        { timeout: 20_000 },
      );
      await page.getByTestId('save-load-confirm-accept-btn').click();
      expect((await sameWeekLoadPromise).ok()).toBe(true);
      await expect(page.getByTestId('save-load-modal')).toHaveCount(0, { timeout: 15_000 });
      await waitForMapShell(page, 15_000);
      await expect(page.getByTestId('hud-queued-plans-count')).toHaveText('2');

      await expect(page.getByTestId('nav-fleet')).toBeEnabled();
      await page.getByTestId('nav-fleet').click();
      await expect(page.getByTestId('fleet-screen')).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId(`planned-aircraft-row-${batchRef}`)).toBeVisible();
      await expect(page.getByTestId(`planned-aircraft-row-${batchRef}`)).toContainText('PAC');

      // 8. Advance 1 Week: atomic execution delivers aircraft at PAC with active schedule & maps (planId, batchRef) -> tail
      await backToMap(page);
      await page.getByTestId('advance-week-btn').click();
      await expect(page.getByTestId('header-week')).toContainText('Week 2', { timeout: 30_000 });
      await expect(page.getByTestId('hud-queued-plans-count')).toHaveText('0');

      await page.getByTestId('nav-fleet').click();
      await expect(page.getByTestId('owned-fleet-table')).toBeVisible();
      await expect(page.getByTestId('owned-fleet-table')).toContainText('PAC');
      await expect(page.getByTestId('owned-fleet-table')).toContainText('Narrowbody 180');

      await page.getByTestId('header-queued-plans').click();
      await expect(page.getByTestId('queued-plans-modal')).toBeVisible();
      await expect(page.getByTestId('queued-plans-outcomes-list')).toContainText(batchRef);
      await page.getByTestId('queued-plans-close-btn').click();

      expect(blockedExternal).toEqual([]);
      expect(pageErrors).toEqual([]);
      // Step 6 intentionally exercises a server-rejected 422 amendment; zero unexpected console errors allowed
      const unexpectedConsoleErrors = consoleErrors.filter(
        (msg) => !msg.includes('status of 422 (Unprocessable Entity)'),
      );
      expect(unexpectedConsoleErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('P0-4 geographic pair aggregation, 2b dashed queued-own styling, rival highlight privacy, airport/create-service/pair modals, flat idle frames & prototype isolation', async ({
    page,
  }) => {
    const harness = await startFullStackHarness();
    const blockedExternal = await attachOfflineGuard(page);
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
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(harness.baseUrl, { waitUntil: 'networkidle' });

      // 1. Create world at WST
      await openNewGameSetupFromMainMenu(page);
      await page.getByTestId('setup-seed').fill('p04-e2e-pairs-seed');
      await page.getByTestId('setup-world-name').fill('P04 Network Pairs');
      await page.getByTestId('setup-airline-name').fill('Horizon Global');
      await selectAirportFromPicker(page, 'setup-home-airport', 'WST', 'APT_WST');
      await page.getByTestId('setup-create-submit').click();
      await waitForMapShell(page);

      const frameHelpers = await createMapFrameHelpers(page);

      // Wait for default rival network pairs to mount on the map (ordinary rivals visible, non-pickable)
      await page.waitForFunction(
        () => {
          const snap = window.__AIRLINE_TYCOON_MAP_DEBUG__?.getRouteLayerSnapshot?.();
          return Boolean(snap && snap.totalUniquePairs > 0);
        },
        undefined,
        { timeout: 15_000 },
      );

      const initialSnap = await page.evaluate(
        () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getRouteLayerSnapshot?.() ?? null,
      );
      expect(initialSnap).not.toBeNull();
      expect(initialSnap?.layerIds).toContain('route-pairs-rival-ordinary');
      expect(initialSnap?.pickableLayerIds).not.toContain('route-pairs-rival-ordinary');
      expect(initialSnap?.pickableLayerIds).toEqual([]);

      // 2. Layers popover: highlight a rival carrier -> rival pairs become pickable & persist across preference changes
      await page.getByTestId('map-layers-toggle-btn').click();
      await expect(page.getByTestId('map-layers-popover')).toBeVisible();
      await page.getByTestId('map-highlight-rival-AIRLINE_AI_1').check();

      await page.waitForFunction(
        () => {
          const snap = window.__AIRLINE_TYCOON_MAP_DEBUG__?.getRouteLayerSnapshot?.();
          return Boolean(snap && snap.pickableLayerIds.includes('route-pairs-rival-highlighted'));
        },
        undefined,
        { timeout: 10_000 },
      );

      // Hide rivals -> zero rival pickable layers remain
      await page.getByTestId('map-layer-toggle-rival').uncheck();
      await page.waitForFunction(
        () => {
          const snap = window.__AIRLINE_TYCOON_MAP_DEBUG__?.getRouteLayerSnapshot?.();
          return Boolean(
            snap &&
              !snap.layerIds.includes('route-pairs-rival-ordinary') &&
              !snap.layerIds.includes('route-pairs-rival-highlighted') &&
              snap.pickableLayerIds.length === 0,
          );
        },
        undefined,
        { timeout: 10_000 },
      );
      // Re-enable rivals (AIRLINE_AI_1 remains highlighted)
      await page.getByTestId('map-layer-toggle-rival').check();
      await page.waitForFunction(
        () => {
          const snap = window.__AIRLINE_TYCOON_MAP_DEBUG__?.getRouteLayerSnapshot?.();
          return Boolean(snap && snap.pickableLayerIds.includes('route-pairs-rival-highlighted'));
        },
        undefined,
        { timeout: 10_000 },
      );
      await page.getByTestId('map-layers-toggle-btn').click();

      // Open highlighted rival pair via keyboard-accessible Search -> Routes tab & verify strict redaction
      await page.getByTestId('map-search-toggle-btn').click();
      await page.getByTestId('map-search-tab-routes').click();
      const firstRivalPairBtn = page.locator('[data-testid^="map-search-route-"]').first();
      await expect(firstRivalPairBtn).toBeVisible();
      await firstRivalPairBtn.click();

      await expect(page.getByTestId('single-pair-modal')).toBeVisible();
      await page.getByTestId('pair-tab-competition').click();
      await expect(page.getByTestId('pair-competition-panel')).toBeVisible();
      await expect(page.getByTestId('pair-patterns-list')).toBeVisible();
      // Expand first rival occurrence table: verify no private 'Booked' column exists
      const expandRivalBtn = page.locator('[data-testid^="pair-expand-occ-"]').first();
      await expandRivalBtn.click();
      await expect(page.getByTestId('pair-competition-panel')).not.toContainText('Booked');
      // Direction filter works
      await page.getByTestId('pair-direction-ab').click();
      await page.getByTestId('pair-direction-ba').click();
      await page.getByTestId('pair-direction-both').click();
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('single-pair-modal')).toHaveCount(0);

      // 3. Airport Modal -> Create-Service Modal (with Map-Pick suspension) -> Schedule handoff
      await page.getByTestId('live-map-open-airport-modal-btn').click();
      await expect(page.getByTestId('airport-modal')).toBeVisible();
      await expect(page.getByTestId('airport-modal-iata')).toHaveText('WST');
      await expect(page.getByTestId('airport-modal-slot-limits')).toBeVisible();
      await expect(page.getByTestId('airport-modal-curves')).toBeVisible();

      // Verify opening/closing Airport Modal does not rebuild route buffers
      const rebuildBeforeModalClose = await page.evaluate(
        () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getRouteLayerSnapshot?.()?.routeBufferRebuildCount ?? -1,
      );
      await page.getByTestId('airport-modal-create-service-btn').click();
      await expect(page.getByTestId('airport-modal')).toHaveCount(0);
      await expect(page.getByTestId('flight-line-editor-modal')).toBeVisible();

      // Use Map-Pick from FlightLineEditorModal (suspends dialog without unmounting draft)
      await page.getByTestId('fl-pick-chain-map-btn').click();
      await expect(page.getByTestId('flight-line-editor-modal-suspended')).toBeAttached();
      await expect(page.getByTestId('map-pick-bar')).toBeVisible();
      // Remove default pre-seeded stop 2 if present, then pick PAC
      const rem1 = page.getByTestId('map-pick-remove-1');
      if ((await rem1.count()) > 0) {
        await rem1.click();
      }
      await page.getByTestId('map-pick-search-input').fill('PAC');
      await page.getByTestId('map-pick-search-result-PAC').click();
      await page.getByTestId('map-pick-confirm-btn').click();
      await expect(page.getByTestId('flight-line-editor-modal')).toBeVisible();
      await expect(page.getByTestId('fl-stop-picker-2')).toHaveAttribute(
        'data-selected-value',
        'APT_PAC',
      );
      await page.getByTestId('fl-close-btn').click();
      await expect(page.getByTestId('flight-line-editor-modal')).toHaveCount(0);

      // 4. Buy AC_NB_180 in Aircraft + assign WST <-> PAC Flight Line -> Priority 2b DASHED queued-own arc
      await page.getByTestId('nav-aircraft').click();
      await page.getByTestId('buy-aircraft-AC_NB_180').click();
      await expect(page.getByTestId('fleet-batch-notice')).toBeVisible();

      await page.getByTestId('nav-routes').click();
      await page.getByTestId('routes-create-flight-line-btn').click();
      await completeFlightLineModal(page, {
        stops: [{ query: 'PAC', airportId: 'APT_PAC' }],
        modelId: 'AC_NB_180',
        assignAllOnFirstTail: true,
      });

      await backToMap(page);
      await page.waitForFunction(
        () => {
          const snap = window.__AIRLINE_TYCOON_MAP_DEBUG__?.getRouteLayerSnapshot?.();
          return Boolean(
            snap &&
              snap.layerIds.includes('route-pairs-own-queued') &&
              snap.dashedPairKeys.includes('APT_PAC|APT_WST'),
          );
        },
        undefined,
        { timeout: 15_000 },
      );

      // Cancel the queued plan via Queued Plans modal -> 2b dashed arc reverts cleanly
      await page.getByTestId('header-queued-plans').click();
      await expect(page.getByTestId('queued-plans-modal')).toBeVisible();
      await page.locator('[data-testid^="queued-plan-cancel-"]').first().click();
      await expect(page.getByTestId('hud-queued-plans-count')).toHaveText('0', { timeout: 10_000 });
      await page.getByTestId('queued-plans-close-btn').click();

      await page.waitForFunction(
        () => {
          const snap = window.__AIRLINE_TYCOON_MAP_DEBUG__?.getRouteLayerSnapshot?.();
          return Boolean(snap && !snap.dashedPairKeys.includes('APT_PAC|APT_WST'));
        },
        undefined,
        { timeout: 15_000 },
      );

      // Re-buy AC_NB_180 & create WST <-> PAC Flight Line and Advance 1 Week -> transitions from 2b dashed to SOLID own-committed!
      await page.getByTestId('nav-aircraft').click();
      await page.getByTestId('buy-aircraft-AC_NB_180').click();
      await expect(page.getByTestId('fleet-batch-notice')).toBeVisible();

      await page.getByTestId('nav-routes').click();
      await page.getByTestId('routes-create-flight-line-btn').click();
      await completeFlightLineModal(page, {
        stops: [{ query: 'PAC', airportId: 'APT_PAC' }],
        modelId: 'AC_NB_180',
        assignAllOnFirstTail: true,
      });

      await backToMap(page);
      await page.getByTestId('advance-week-btn').click();
      await expect(page.getByTestId('header-week')).toContainText('Week 2', { timeout: 30_000 });

      await page.waitForFunction(
        () => {
          const snap = window.__AIRLINE_TYCOON_MAP_DEBUG__?.getRouteLayerSnapshot?.();
          return Boolean(
            snap &&
              snap.layerIds.includes('route-pairs-own-committed') &&
              !snap.dashedPairKeys.includes('APT_PAC|APT_WST'),
          );
        },
        undefined,
        { timeout: 15_000 },
      );

      // 5. Open Single-Pair Modal for committed WST <-> PAC via Airport Modal connected-pair chip
      await page.getByTestId('live-map-open-airport-modal-btn').click();
      await expect(page.getByTestId('airport-modal')).toBeVisible();
      await page.getByTestId('airport-modal-pair-chip-PAC').click();
      await expect(page.getByTestId('single-pair-modal')).toBeVisible();
      await expect(page.getByTestId('single-pair-modal-heading')).toContainText('PAC');
      await expect(page.getByTestId('single-pair-modal-heading')).toContainText('WST');

      // P1-1.7: My Flights tab shows ONE unified table (no split two-section duplication) and single Edit button
      await page.getByTestId('pair-tab-own').click();
      await expect(page.getByTestId('pair-own-panel')).toBeVisible();
      await expect(page.getByTestId('pair-own-flights-table')).toBeVisible();
      await expect(page.getByTestId('pair-own-panel').getByTestId('pair-patterns-list')).toHaveCount(0);
      await expect(page.locator('[data-testid^="pair-own-flight-row-"]').first()).toBeVisible();
      await expect(page.locator('[data-testid^="pair-own-edit-"]').first()).toHaveText('Edit');
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('single-pair-modal')).toHaveCount(0);

      // Reset map layer prefs to defaults
      await page.getByTestId('map-layers-toggle-btn').click();
      await page.getByTestId('map-layers-reset-btn').click();
      await page.getByTestId('map-layers-toggle-btn').click();

      // Confirm idle frameCount stays flat and route buffers do not rebuild during camera pan
      const idleFramesA = await frameHelpers.waitIdleFrames();
      const rebuildsBeforePan = await page.evaluate(
        () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getRouteLayerSnapshot?.()?.routeBufferRebuildCount ?? -1,
      );
      expect(rebuildBeforeModalClose).toBeGreaterThanOrEqual(1);
      await page.evaluate(() => {
        window.__AIRLINE_TYCOON_MAP_DEBUG__?.setCamera({
          centerLon: -95,
          centerLat: 36,
          zoom: 3.2,
          bearing: 0,
          pitch: 0,
        });
      });
      await frameHelpers.waitIdleFrames();
      const rebuildsAfterPan = await page.evaluate(
        () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getRouteLayerSnapshot?.()?.routeBufferRebuildCount ?? -1,
      );
      expect(rebuildsAfterPan).toBe(rebuildsBeforePan);
      expect(idleFramesA).toBeGreaterThan(0);

      // 6. Verify `/?prototype=globe` remains completely isolated from gameplay HUD/modals
      await page.goto(`${harness.baseUrl}/?prototype=globe`, { waitUntil: 'networkidle' });
      await expect(page.getByTestId('game-hud')).toHaveCount(0);
      await expect(page.getByTestId('floating-toolbar')).toHaveCount(0);
      await expect(page.getByTestId('world-map-container')).toBeVisible({ timeout: 15_000 });

      expect(blockedExternal).toEqual([]);
      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('P1-1 operational workspaces refinement: timetable tz/axis/nudge, aircraft inspector, route contribution, finance tabular & transfer mix, settings SetPartnerLimit, and 4-resolution en/zh-CN overflow checks', async ({
    page,
  }) => {
    const harness = await startFullStackHarness();
    const blockedExternal = await attachOfflineGuard(page);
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
      await page.goto(harness.baseUrl, { waitUntil: 'domcontentloaded' });
      await openNewGameSetupFromMainMenu(page);
      await page.getByTestId('setup-airline-name').fill('Meridian Airways');
      await page.getByTestId('setup-world-name').fill('P1-1 Workspace Refinement');
      await page.getByTestId('setup-seed').fill('p1-1-workspaces-seed');
      await selectAirportFromPicker(page, 'setup-home-airport', 'WST', 'APT_WST');
      await page.getByTestId('setup-create-submit').click();
      await waitForMapShell(page);

      // 1. Aircraft Market Inspector (click row updates inspector without buying)
      await page.getByTestId('nav-aircraft').click();
      await expect(page.getByTestId('aircraft-inspector-panel')).toBeVisible();
      await page.getByTestId('aircraft-catalog-row-AC_NB_180').click();
      await expect(page.getByTestId('aircraft-inspector-name')).toContainText('Narrowbody 180');
      await expect(page.getByTestId('aircraft-inspector-cash-after')).toContainText('$48,000,000.00');
      await expect(page.getByTestId('hud-queued-plans-count')).toHaveText('0');

      // 2. Buy AC_NB_180 in Aircraft, then create WST <-> PAC Flight Line with timezone toggle & departure nudging
      await page.getByTestId('buy-aircraft-AC_NB_180').click();
      await expect(page.getByTestId('fleet-batch-notice')).toBeVisible();

      await page.getByTestId('nav-routes').click();
      await expect(page.getByTestId('routes-portfolio-screen')).toBeVisible();
      await page.getByTestId('routes-create-flight-line-btn').click();
      await expect(page.getByTestId('flight-line-editor-modal')).toBeVisible();
      await selectAirportFromPicker(page, 'fl-stop-picker-2', 'PAC', 'APT_PAC');
      await page.getByTestId('fl-model-picker-toggle').click();
      await page.getByTestId('fl-model-card-AC_NB_180').click();

      // Switch display timezone UTC <-> Base Local and nudge departure (+60m / -60m) without auto-committing
      await page.getByTestId('fl-time-ref-utc').click();
      await page.getByTestId('fl-time-ref-local').click();
      const depBefore = await page.getByTestId('fl-leg-dep-0').inputValue();
      await page.getByTestId('fl-nudge-plus60').click();
      expect(await page.getByTestId('fl-leg-dep-0').inputValue()).not.toBe(depBefore);
      await page.getByTestId('fl-nudge-minus60').click();
      expect(await page.getByTestId('fl-leg-dep-0').inputValue()).toBe(depBefore);

      // Assign All Fit Days on planned AC_NB_180 & save, then advance Week 1 -> Week 2
      await page.locator('[data-testid^="fl-assign-all-fit-"]').first().click();
      await expect(page.getByTestId('fl-forecast-summary')).toBeVisible({ timeout: 20_000 });
      await page.getByTestId('fl-save-btn').click();
      await expect(page.getByTestId('flight-line-editor-modal')).toHaveCount(0, { timeout: 15_000 });
      await page.getByTestId('advance-week-btn').click();
      await expect(page.getByTestId('header-week')).toContainText('Week 2', { timeout: 30_000 });

      // 3. Routes Portfolio: single-leg flights show settled last-week contribution (not "—")
      await page.getByTestId('nav-routes').click();
      await expect(page.getByTestId('routes-portfolio-screen')).toBeVisible();
      const firstLegRow = page.locator('[data-testid^="routes-leg-row-"]').first();
      await expect(firstLegRow).toBeVisible();
      expect((await firstLegRow.textContent()) ?? '').toContain('$');

      // 4. Fleet: weekly scheduled utilization & inline sell eligibility hint on scheduled aircraft
      await page.getByTestId('nav-fleet').click();
      await expect(page.getByTestId('fleet-screen')).toBeVisible();
      const utilCell = page.locator('[data-testid^="fleet-utilization-"]').first();
      await expect(utilCell).toContainText('/ 168h');
      const eligHint = page.locator('[data-testid^="fleet-eligibility-hints-"]').first();
      await expect(eligHint).toBeVisible();

      // 5. Airport Market: sortable columns, 24h curves chart/table toggle, and Plan Route handoff
      await page.getByTestId('nav-airports').click();
      await expect(page.getByTestId('airport-market-screen')).toBeVisible();
      await page.getByTestId('airport-sort-distance').click();
      await page.getByTestId('airport-market-search').fill('PAC');
      await page.getByTestId('airport-row-PAC').click();
      await expect(page.getByTestId('airport-market-curves')).toBeVisible();
      await page.getByTestId('airport-curves-view-table').click();
      await expect(page.getByTestId('airport-curves-table')).toBeVisible();
      await page.getByTestId('airport-plan-route-btn').click();
      await expect(page.getByTestId('flight-line-editor-modal')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('flight-line-editor-modal')).toHaveCount(0);
      // Verify search filter & selection survived navigation
      expect(await page.getByTestId('airport-market-search').inputValue()).toBe('PAC');

      // 6. Finance (Reports): leading trend charts, tabular toggle, structured income statement, route contribution, transfer mix
      await page.getByTestId('nav-reports').click();
      await expect(page.getByTestId('reports-screen')).toBeVisible();
      await expect(page.getByTestId('reports-cash-chart')).toBeVisible();
      await expect(page.getByTestId('reports-profit-chart')).toBeVisible();
      await expect(page.getByTestId('reports-passenger-mix-chart')).toBeVisible();
      await expect(page.getByTestId('structured-income-table')).toBeVisible();
      await expect(page.getByTestId('reports-route-contribution-table')).toBeVisible();
      await page.getByTestId('reports-view-tables-btn').click();
      await expect(page.getByTestId('reports-charts-tabular')).toBeVisible();
      await page.getByTestId('reports-view-charts-btn').click();
      await expect(page.getByTestId('reports-passenger-mix-chart')).toBeVisible();

      // 7. Rivals: public historical DOT T-100 traffic expansion & strict redaction
      await page.getByTestId('nav-rivals').click();
      await expect(page.getByTestId('rivals-screen')).toBeVisible();
      await page.locator('[data-testid^="rival-toggle-traffic-"]').first().click();
      await expect(page.locator('[data-testid^="rival-public-detail-"]').first()).toBeVisible();
      const rivalsText = (await page.getByTestId('rivals-table').textContent()) ?? '';
      expect(rivalsText).not.toContain('AIRLINE_AI_');

      // 8. Overview: financial headline, trend chart/table toggle
      await page.getByTestId('nav-overview').click();
      await expect(page.getByTestId('overview-screen')).toBeVisible();
      await expect(page.getByTestId('overview-trend-chart')).toBeVisible();
      await page.getByTestId('overview-trend-view-table').click();
      await expect(page.getByTestId('overview-trend-table')).toBeVisible();

      // 9. Settings: density preview, authoritative read-only base fees, and SetPartnerLimit submission
      await openSettingsFromMenu(page);
      await expect(page.getByTestId('appearance-density-preview')).toBeVisible();
      await expect(page.getByTestId('settings-base-fee-value')).toContainText('$15,000,000.00');
      await page.getByTestId('settings-partner-limit').fill('2');
      await page.getByTestId('settings-partner-save').click();
      await expect(page.getByTestId('settings-notice')).toBeVisible();

      // 10. 4-resolution en/zh-CN layout overflow checks on non-WebGL P1-1 workspaces
      const viewports = [
        { width: 1280, height: 720 },
        { width: 1440, height: 900 },
        { width: 1920, height: 1080 },
        { width: 2560, height: 1440 },
      ] as const;
      const workspaceNavs = ['nav-overview', 'nav-routes', 'nav-fleet', 'nav-reports'] as const;

      for (const locale of ['en', 'zh-CN'] as const) {
        await switchInGameLocale(page, locale, 'nav-overview');
        for (const vp of viewports) {
          await page.setViewportSize({ width: vp.width, height: vp.height });
          for (const navId of workspaceNavs) {
            await page.getByTestId(navId).click();
            const overflowPx = await page.evaluate(
              () => document.documentElement.scrollWidth - window.innerWidth,
            );
            expect(
              overflowPx,
              `Overflow detected for ${navId} at ${String(vp.width)}x${String(vp.height)} (${locale})`,
            ).toBeLessThanOrEqual(4);
          }
        }
      }

      expect(blockedExternal).toEqual([]);
      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('P1-1.6: Flight Line architecture — 0-tail No Plane save, two independent Flight Lines on same OD pair with independent fares, multi-tail cycle split with Ghost Overlay, Tail Schedule workspace & 1280x720 bilingual modal fit', async ({
    page,
  }) => {
    const harness = await startFullStackHarness();
    const blockedExternal = await attachOfflineGuard(page);
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    const conflictResponses: string[] = [];

    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });
    page.on('response', (res) => {
      if (res.status() === 409) {
        conflictResponses.push(`${res.request().method()} ${res.url()}`);
      }
    });

    // Simulate slow-runner plan-projection latency (~180ms) across inline buy, multi-tail save & Tail Schedule edits
    // while keeping attachOfflineGuard active via route.fallback().
    await page.route('**/api/v1/worlds/*/plan-projection', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 180));
      await route.fallback();
    });

    try {
      await page.setViewportSize({ width: 1280, height: 720 });
      await page.goto(harness.baseUrl, { waitUntil: 'domcontentloaded' });
      await openNewGameSetupFromMainMenu(page);
      await page.getByTestId('setup-airline-name').fill('Cascade Line Air');
      await page.getByTestId('setup-world-name').fill('P1-1.6 Flight Line Showcase');
      await page.getByTestId('setup-seed').fill('p1-16-flightline-seed');
      await selectAirportFromPicker(page, 'setup-home-airport', 'WST', 'APT_WST');
      await page.getByTestId('setup-create-submit').click();
      await waitForMapShell(page);

      // 1. Create Flight Line #1 (WST <-> PAC, 08:00, $195) with 0 planes assigned ("No Plane") -> renders as dashed Queued Own arc before advancing
      await page.getByTestId('nav-routes').click();
      await expect(page.getByTestId('routes-portfolio-screen')).toBeVisible();
      await page.getByTestId('routes-create-flight-line-btn').click();
      await expect(page.getByTestId('flight-line-editor-modal')).toBeVisible();
      await expect(page.getByTestId('fl-single-page-body')).toBeVisible();
      // Fresh Create Flight Line must start with empty Stop 2 (no fallback destination)
      await expect(page.getByTestId('fl-stop-picker-2')).toHaveAttribute('data-selected-value', '');

      // Verify FlightLineEditorModal fits 1280x720 cleanly with zero horizontal overflow
      const modalOverflowEn = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      expect(modalOverflowEn).toBeLessThanOrEqual(4);

      await completeFlightLineModal(page, {
        stops: [{ query: 'PAC', airportId: 'APT_PAC' }],
        modelId: 'AC_TP_78',
        departureTime: '08:00',
        fareDollars: '195',
        assignAllOnFirstTail: false,
      });

      await expect(page.getByTestId('routes-leg-row-SVC_FL01_WST_PAC')).toBeVisible();
      await expect(page.getByTestId('routes-leg-row-SVC_FL01_WST_PAC')).toContainText('$195.00');
      await expect(page.getByTestId('routes-cycle-strip-SVC_FL01_WST_PAC')).toContainText('○');

      // Newly queued 0/wk Flight Line renders on map as dashed muted-grey Own Queued Unassigned arc (NOT green Own Queued!)
      await backToMap(page);
      await waitForMapShell(page);
      await page.waitForFunction(
        () => {
          const snap = window.__AIRLINE_TYCOON_MAP_DEBUG__?.getRouteLayerSnapshot?.();
          return Boolean(
            snap &&
              snap.dashedPairKeys.includes('APT_PAC|APT_WST') &&
              snap.layerIds.includes('route-pairs-own-queued-unassigned') &&
              snap.pickableLayerIds.includes('route-pairs-own-queued-unassigned') &&
              !snap.layerIds.includes('route-pairs-own-queued'),
          );
        },
        undefined,
        { timeout: 15_000 },
      );

      // 2. Create Flight Line #2 on the SAME (WST <-> PAC) pair at 20:00 with independent fare ($245)
      await page.getByTestId('nav-routes').click();
      await page.getByTestId('routes-create-flight-line-btn').click();
      await completeFlightLineModal(page, {
        stops: [{ query: 'PAC', airportId: 'APT_PAC' }],
        modelId: 'AC_TP_78',
        departureTime: '20:00',
        fareDollars: '245',
        assignAllOnFirstTail: false,
      });
      await expect(page.getByTestId('routes-leg-row-SVC_FL02_WST_PAC')).toBeVisible();
      await expect(page.getByTestId('routes-leg-row-SVC_FL02_WST_PAC')).toContainText('$245.00');
      await expect(page.getByTestId('routes-leg-row-SVC_FL01_WST_PAC')).toContainText('$195.00');

      // 3. Verify clean LIFO cancellation UI in QueuedPlansModal (0 cancel buttons on #1, 1 enabled cancel button on #2 newest)
      await page.getByTestId('header-queued-plans').click();
      await expect(page.getByTestId('queued-plans-modal')).toBeVisible();
      const cancelButtons = page.locator('[data-testid^="queued-plan-cancel-"]');
      await expect(cancelButtons).toHaveCount(1);
      await expect(cancelButtons.nth(0)).toBeEnabled();
      await expect(page.locator('[data-testid^="queued-plan-lifo-hint-"]')).toHaveCount(0);
      await expect(page.getByTestId('queued-plans-cancel-all-btn')).toBeVisible();
      await page.getByTestId('queued-plans-close-btn').click();

      // Advance to Week 2 while 0/wk -> WST <-> PAC transitions to pickable muted-grey Own Unassigned arc on map
      await page.getByTestId('advance-week-btn').click();
      await expect(page.getByTestId('header-week')).toContainText('Week 2', { timeout: 30_000 });
      await backToMap(page);
      await page.waitForFunction(
        () => {
          const snap = window.__AIRLINE_TYCOON_MAP_DEBUG__?.getRouteLayerSnapshot?.();
          return Boolean(
            snap &&
              snap.layerIds.includes('route-pairs-own-unassigned') &&
              snap.pickableLayerIds.includes('route-pairs-own-unassigned'),
          );
        },
        undefined,
        { timeout: 15_000 },
      );

      // 4. Open single unified Edit CTA directly from FL_01 return leg -> buy 2x AC_TP_78 INLINE without leaving FlightLineEditorModal!
      await page.getByTestId('nav-routes').click();
      await expect(page.getByTestId('route-assign-fl-SVC_FL01_PAC_WST')).toHaveCount(0);
      await expect(page.getByTestId('route-edit-fl-SVC_FL01_PAC_WST')).toHaveText('Edit');
      await page.getByTestId('route-edit-fl-SVC_FL01_PAC_WST').click();
      await expect(page.getByTestId('flight-line-editor-modal')).toBeVisible();
      await expect(page.getByTestId('fl-single-page-body')).toBeVisible();
      await expect(page.getByTestId('fl-inline-buy-aircraft-btn')).toBeVisible();
      await page.getByTestId('fl-inline-buy-aircraft-btn').click();
      await expect(page.locator('[data-testid^="fl-candidate-tail-"]')).toHaveCount(1, {
        timeout: 15_000,
      });
      await page.getByTestId('fl-inline-buy-aircraft-btn').click();
      await expect(page.locator('[data-testid^="fl-candidate-tail-"]')).toHaveCount(2, {
        timeout: 15_000,
      });

      const candidateCards = page.locator('[data-testid^="fl-candidate-tail-"]');
      const tail1Key = ((await candidateCards.nth(0).getAttribute('data-testid')) ?? '').replace(
        'fl-candidate-tail-',
        '',
      );
      const tail2Key = ((await candidateCards.nth(1).getAttribute('data-testid')) ?? '').replace(
        'fl-candidate-tail-',
        '',
      );
      expect(tail1Key.length).toBeGreaterThan(0);
      expect(tail2Key.length).toBeGreaterThan(0);

      // Split Mon/Wed/Fri onto tail 1 and Tue/Thu/Sat onto tail 2, pinning Ghost Overlay
      await page.getByTestId(`fl-pin-ghost-${tail1Key}`).click();
      await page.getByTestId(`fl-assign-day-${tail1Key}-0`).click();
      await page.getByTestId(`fl-assign-day-${tail1Key}-2`).click();
      await page.getByTestId(`fl-assign-day-${tail1Key}-4`).click();
      await page.getByTestId(`fl-assign-day-${tail2Key}-1`).click();
      await page.getByTestId(`fl-assign-day-${tail2Key}-3`).click();
      await page.getByTestId(`fl-assign-day-${tail2Key}-5`).click();
      // Unassigned Sunday must stay calm neutral (zero alarm-red conflict bars)
      await expect(page.getByTestId('fl-main-gantt-bar-conflict')).toHaveCount(0);
      await expect(page.getByTestId('fl-forecast-summary')).toBeVisible({ timeout: 20_000 });
      await page.getByTestId('fl-save-btn').click();
      await expect(page.getByTestId('flight-line-editor-modal')).toHaveCount(0, { timeout: 15_000 });

      // 4b. P1-1.6b/d Zero-Layout-Shift + Unclipped Ghost Hover Check in FlightLineEditorModal:
      // Open FL_02 (where tail1 already owns FL_01 Mon/Wed/Fri), hover tail1 to populate Ghost Overlay,
      // and verify the candidate tail card & weekday row stay completely stationary (Δy < 0.5px, Δh < 0.5px)
      // while the rendered ghost bar lies strictly inside its parent weekday row without vertical clipping.
      await page.getByTestId('route-edit-fl-SVC_FL02_WST_PAC').click();
      await expect(page.getByTestId('flight-line-editor-modal')).toBeVisible();
      await expect(page.getByTestId('flight-line-editor-modal')).toHaveAttribute(
        'data-vertical-align',
        'top',
      );
      const flEditorTailCard = page.getByTestId(`fl-candidate-tail-${tail1Key}`);
      await expect(flEditorTailCard).toBeVisible();
      await flEditorTailCard.scrollIntoViewIfNeeded();
      const tailBoxBeforeHover = await flEditorTailCard.boundingBox();
      const day0RowTrack = page.getByTestId('fl-main-gantt-day-track-0');
      const day0RowBoxBeforeHover = await day0RowTrack.boundingBox();
      expect(tailBoxBeforeHover).not.toBeNull();
      expect(day0RowBoxBeforeHover).not.toBeNull();
      await flEditorTailCard.hover();
      await expect(page.getByTestId('fl-main-gantt-ghost-track-0')).toHaveAttribute(
        'data-ghost-active',
        'true',
      );
      // Legacy `clockMode: 'weekly'` preserves 420m base maintenance window bars on Ghost Overlay
      await expect(
        page.getByTestId('fl-main-gantt-ghost-ghost_maintenance').first(),
      ).toBeVisible();
      const firstMonGhostBar = day0RowTrack
        .locator('[data-testid^="fl-main-gantt-ghost-ghost_"]')
        .first();
      await expect(firstMonGhostBar).toBeVisible();
      const tailBoxDuringHover = await flEditorTailCard.boundingBox();
      const day0RowBoxDuringHover = await day0RowTrack.boundingBox();
      const firstMonGhostBox = await firstMonGhostBar.boundingBox();
      expect(tailBoxDuringHover).not.toBeNull();
      expect(day0RowBoxDuringHover).not.toBeNull();
      expect(firstMonGhostBox).not.toBeNull();
      if (tailBoxBeforeHover && tailBoxDuringHover) {
        expect(Math.abs(tailBoxDuringHover.y - tailBoxBeforeHover.y)).toBeLessThan(0.5);
        expect(Math.abs(tailBoxDuringHover.height - tailBoxBeforeHover.height)).toBeLessThan(0.5);
      }
      if (day0RowBoxBeforeHover && day0RowBoxDuringHover && firstMonGhostBox) {
        expect(Math.abs(day0RowBoxDuringHover.height - day0RowBoxBeforeHover.height)).toBeLessThan(
          0.5,
        );
        expect(firstMonGhostBox.height).toBeGreaterThanOrEqual(14);
        expect(firstMonGhostBox.y).toBeGreaterThanOrEqual(day0RowBoxDuringHover.y);
        expect(firstMonGhostBox.y + firstMonGhostBox.height).toBeLessThanOrEqual(
          day0RowBoxDuringHover.y + day0RowBoxDuringHover.height - 2,
        );
      }
      await page.getByTestId('fl-close-btn').click();
      await expect(page.getByTestId('flight-line-editor-modal')).toHaveCount(0);

      // 5. Open airplane-centric Tail Schedule Workspace, verify zero-layout-shift Ghost Hover on FL_02 card, then Assign All Fit Days
      await page.getByTestId('nav-schedule').click();
      await expect(page.getByTestId('tail-schedule-workspace')).toBeVisible();
      await expect(page.getByTestId('schedule-assigned-fl-FL_01')).toBeVisible();
      // Legacy `clockMode: 'weekly'` preserves 420m base maintenance window bars in Tail Schedule Gantt
      await expect(
        page.getByTestId('schedule-tail-gantt-bar-maintenance').first(),
      ).toBeVisible();
      const scheduleFl02Card = page.getByTestId('schedule-available-fl-FL_02');
      await expect(scheduleFl02Card).toBeVisible();
      await scheduleFl02Card.scrollIntoViewIfNeeded();
      const fl02BoxBeforeHover = await scheduleFl02Card.boundingBox();
      expect(fl02BoxBeforeHover).not.toBeNull();
      await scheduleFl02Card.hover();
      await expect(page.locator('[data-testid^="schedule-tail-gantt-ghost-ghost_"]').first()).toBeVisible();
      const fl02BoxDuringHover = await scheduleFl02Card.boundingBox();
      expect(fl02BoxDuringHover).not.toBeNull();
      if (fl02BoxBeforeHover && fl02BoxDuringHover) {
        expect(Math.abs(fl02BoxDuringHover.y - fl02BoxBeforeHover.y)).toBeLessThan(0.5);
        expect(Math.abs(fl02BoxDuringHover.height - fl02BoxBeforeHover.height)).toBeLessThan(0.5);
      }
      await scheduleFl02Card.click();
      await expect(page.getByTestId('schedule-tail-gantt')).toBeVisible();
      await page.getByTestId('schedule-assign-all-fit-FL_02').click();
      await page.getByTestId('schedule-submit-btn').click();
      await expect(page.getByTestId('schedule-notice')).toBeVisible({ timeout: 10_000 });

      // Advance Week 2 -> Week 3 and confirm both Flight Lines operate & settle cleanly
      await page.getByTestId('advance-week-btn').click();
      await expect(page.getByTestId('header-week')).toContainText('Week 3', { timeout: 30_000 });

      // P1-1.6e: Verify Routes My Routes & All Routes enriched metrics + rival financial redaction
      await page.getByTestId('nav-routes').click();
      await expect(page.getByTestId('route-capacity-load-SVC_FL01_WST_PAC')).toBeVisible();
      await expect(page.getByTestId('route-financials-SVC_FL01_WST_PAC')).toContainText('$');
      await page.getByTestId('routes-scope-all').click();
      await expect(page.getByTestId('routes-all-table')).toBeVisible({ timeout: 15_000 });
      const firstRivalRow = page.locator('[data-testid^="routes-all-row-"][data-relationship="rival"]').first();
      if ((await firstRivalRow.count()) > 0) {
        const rivalRowTestId = (await firstRivalRow.getAttribute('data-testid')) ?? '';
        const rivalSvcId = rivalRowTestId.replace('routes-all-row-', '');
        await expect(page.getByTestId(`routes-all-financials-${rivalSvcId}`)).toHaveText('—');
      }
      await page.getByTestId('routes-scope-own').click();

      // P1-1.7 / P1-1.7a E2E: (a) 2x daily repeats expands FL_01 into 4 independently editable rows (Run 1 & Run 2),
      // (b) 4-row Cabin Configurator always shows First + silent no-op Save, (c) zero Fare/Boarding Cap overlap at 1280x720
      await page.getByTestId('route-edit-fl-SVC_FL01_WST_PAC').click();
      await expect(page.getByTestId('flight-line-editor-modal')).toBeVisible();
      await expect(page.getByTestId('fl-repeats-value')).toHaveText('1×');
      await expect(page.locator('[data-testid^="fl-leg-row-"]')).toHaveCount(2);
      if (await page.getByTestId('fl-repeats-inc').isEnabled()) {
        await page.getByTestId('fl-repeats-inc').click();
        await expect(page.getByTestId('fl-repeats-value')).toHaveText('2×');
        await expect(page.getByTestId('fl-daily-waves-summary')).toContainText('Run 2');
        await expect(page.getByTestId('fl-run-header-0')).toBeVisible();
        await expect(page.getByTestId('fl-run-header-1')).toBeVisible();
        await expect(page.locator('[data-testid^="fl-leg-row-"]')).toHaveCount(4);
        const fn0 = await page.getByTestId('fl-leg-flightnum-0').inputValue();
        const fn2 = await page.getByTestId('fl-leg-flightnum-2').inputValue();
        expect(fn0).not.toBe(fn2);
        await page.getByTestId('fl-repeats-dec').click();
        await expect(page.getByTestId('fl-repeats-value')).toHaveText('1×');
        await expect(page.locator('[data-testid^="fl-leg-row-"]')).toHaveCount(2);
      }
      await page.getByTestId('fl-close-btn').click();
      await expect(page.getByTestId('flight-line-editor-modal')).toHaveCount(0);

      // Buy an idle aircraft and verify 4-row Cabin Configurator always renders First + silent no-op Save
      await page.getByTestId('nav-aircraft').click();
      await page.getByTestId('buy-aircraft-AC_NB_180').click();
      await expect(page.getByTestId('fleet-batch-notice')).toBeVisible();
      const queuedCountBeforeNoop = await page.getByTestId('hud-queued-plans-count').textContent();
      await page.getByTestId('nav-fleet').click();
      const cfgCabinBtn = page.locator('[data-testid^="planned-fleet-configure-cabin-"]').first();
      if ((await cfgCabinBtn.count()) > 0) {
        await cfgCabinBtn.click();
        await expect(page.getByTestId('cabin-configurator-modal')).toBeVisible();
        await expect(page.getByTestId('cabin-class-row-economy')).toBeVisible();
        await expect(page.getByTestId('cabin-class-row-premiumEconomy')).toBeVisible();
        await expect(page.getByTestId('cabin-class-row-business')).toBeVisible();
        await expect(page.getByTestId('cabin-class-row-first')).toBeVisible();
        await expect(page.getByTestId('cabin-submit-disabled-reason')).toHaveCount(0);
        await expect(page.getByTestId('cabin-submit-btn')).toBeEnabled();
        await page.getByTestId('cabin-submit-btn').click();
        await expect(page.getByTestId('cabin-configurator-modal')).toHaveCount(0);
        await expect(page.getByTestId('hud-queued-plans-count')).toHaveText(
          queuedCountBeforeNoop ?? '1',
        );
      }

      // Switch to zh-CN at 1280x720 and verify zero overflow + docked Gantt & Compatible Tails stay visible together on 5-stop (8-leg) route
      await page.setViewportSize({ width: 1280, height: 720 });
      await switchInGameLocale(page, 'zh-CN', 'nav-routes');
      await page.getByTestId('routes-create-flight-line-btn').click();
      await expect(page.getByTestId('flight-line-editor-modal')).toBeVisible();
      await selectAirportFromPicker(page, 'fl-stop-picker-2', 'PAC', 'APT_PAC');
      await page.getByTestId('fl-add-stop-btn').click();
      await selectAirportFromPicker(page, 'fl-stop-picker-3', 'TXH', 'APT_TXH');
      await page.getByTestId('fl-add-stop-btn').click();
      await selectAirportFromPicker(page, 'fl-stop-picker-4', 'LKS', 'APT_LKS');
      await page.getByTestId('fl-add-stop-btn').click();
      await selectAirportFromPicker(page, 'fl-stop-picker-5', 'EST', 'APT_EST');

      // P1-1.6e: Fixed-width Aircraft Model trigger button (0px width delta across models), zero "Fits Route", zero raw enum codes
      const modelToggle = page.getByTestId('fl-model-picker-toggle');
      const modelWidthBefore = (await modelToggle.boundingBox())?.width ?? 0;
      await modelToggle.click();
      const altModelCard = page.locator('[data-testid^="fl-model-card-"]').nth(1);
      await altModelCard.click();
      const modelWidthAfter = (await modelToggle.boundingBox())?.width ?? 0;
      expect(modelWidthBefore).toBeGreaterThan(280);
      expect(Math.abs(modelWidthAfter - modelWidthBefore)).toBeLessThan(0.5);
      const modalBodyText = (await page.getByTestId('flight-line-editor-modal').textContent()) ?? '';
      expect(modalBodyText).not.toContain('Fits Route');
      expect(modalBodyText).not.toContain('适配航线');
      expect(modalBodyText).not.toContain('MTOW_OR_ORIGIN_RUNWAY');
      expect(modalBodyText).not.toContain('RANGE_EXCEEDED');
      expect(modalBodyText).not.toContain('MZFW_EXCEEDED');

      // Verify 8 leg rows rendered inside independently scrollable table while BOTH Compatible Tails & 7-Day Gantt stay visible inside 1280x720
      await expect(page.locator('[data-testid^="fl-leg-row-"]')).toHaveCount(8);
      const tailsBox = await page.getByTestId('fl-compatible-tails-pane').boundingBox();
      const ganttBox = await page.getByTestId('fl-docked-gantt-region').boundingBox();
      expect(tailsBox).not.toBeNull();
      expect(ganttBox).not.toBeNull();
      if (tailsBox && ganttBox) {
        expect(tailsBox.y).toBeGreaterThanOrEqual(0);
        expect(tailsBox.height).toBeGreaterThan(80);
        expect(ganttBox.y).toBeGreaterThanOrEqual(tailsBox.y + tailsBox.height - 2);
        expect(ganttBox.y + ganttBox.height).toBeLessThanOrEqual(720);
      }

      // RT-4c: Verify 0 subtitles on base-timezone legs (Leg 0 Dep & Leg 7 Arr), compact offset-free base clock subtitle on cross-timezone Leg 1 Arr, and zero Fare -> Boarding Cap bounding-box overlap at 1280x720
      await expect(page.getByTestId('fl-leg-dep-local-0')).toHaveCount(0);
      await expect(page.getByTestId('fl-leg-dep-ref-0')).toHaveCount(0);
      await expect(page.getByTestId('fl-leg-dep-sub-0')).toHaveCount(0);
      await expect(page.getByTestId('fl-leg-arr-sub-7')).toHaveCount(0);
      await expect(page.getByTestId('fl-leg-arr-sub-1')).toBeVisible();
      await expect(page.getByTestId('fl-leg-arr-sub-1')).toContainText('WST ');
      await expect(page.getByTestId('fl-leg-arr-sub-1')).not.toContainText('UTC');
      const fareCellBox = await page.getByTestId('fl-leg-fare-cell-0').boundingBox();
      const capCellBox = await page.getByTestId('fl-leg-cap-cell-0').boundingBox();
      const fareInputBox = await page.getByTestId('fl-leg-fare-0').boundingBox();
      const capInputBox = await page.getByTestId('fl-leg-cap-0').boundingBox();
      expect(fareCellBox).not.toBeNull();
      expect(capCellBox).not.toBeNull();
      expect(fareInputBox).not.toBeNull();
      expect(capInputBox).not.toBeNull();
      if (fareCellBox && capCellBox && fareInputBox && capInputBox) {
        expect(fareCellBox.x + fareCellBox.width).toBeLessThanOrEqual(capCellBox.x + 1);
        expect(fareInputBox.x + fareInputBox.width).toBeLessThanOrEqual(capInputBox.x);
      }

      // P1-1.6f: Verify 0 native <input type="time"> controls, 2h Gantt ticks, 12h/24h toggle, and ±5m/Shift+±1h steppers
      await expect(page.locator('input[type="time"]')).toHaveCount(0);
      await expect(page.getByTestId('fl-main-gantt-hour-tick-2')).toHaveText('02:00');
      await expect(page.getByTestId('fl-main-gantt-hour-tick-14')).toHaveText('14:00');
      await page.getByTestId('fl-time-format-12h').click();
      await expect(page.getByTestId('fl-leg-dep-0-ampm')).toBeVisible();
      await expect(page.getByTestId('fl-main-gantt-hour-tick-14')).toHaveText('2p');
      await page.getByTestId('fl-time-format-24h').click();
      await expect(page.getByTestId('fl-leg-dep-0-ampm')).toHaveCount(0);

      // Stretch Leg 1 arrival by +20m and verify stretched arrival badge appears
      const leg0ArrVal = await page.getByTestId('fl-leg-arr-0').inputValue();
      const [lhStr, lmStr] = leg0ArrVal.split(':');
      const stretchedMin = (Number(lhStr) * 60 + Number(lmStr) + 20) % 1440;
      const stretchedVal = `${String(Math.floor(stretchedMin / 60)).padStart(2, '0')}:${String(stretchedMin % 60).padStart(2, '0')}`;
      await page.getByTestId('fl-leg-arr-0').fill(stretchedVal);
      await page.getByTestId('fl-leg-arr-0').press('Enter');
      await expect(page.getByTestId('fl-leg-extra-badge-0')).toContainText('+20m');

      // Verify unified 7-day cycle strip presets (TTS, Off, Daily)
      await page.getByTestId('fl-preset-tts').click();
      await expect(page.getByTestId('fl-cycle-slot-0')).toHaveAttribute('data-cycle-state', 'off');
      await expect(page.getByTestId('fl-cycle-slot-1')).toHaveAttribute(
        'data-cycle-state',
        'unassigned',
      );
      await page.getByTestId('fl-preset-off').click();
      await expect(page.getByTestId('fl-save-btn')).toBeDisabled();
      await page.getByTestId('fl-preset-daily').click();

      const modalOverflowZh = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      expect(modalOverflowZh).toBeLessThanOrEqual(4);
      await page.getByTestId('fl-close-btn').click();

      // P1-1.6f: Verify cylindrical Mercator Pacific wrapping is enabled (`renderWorldCopies: true`)
      const mercatorWraps = await page.evaluate(() => {
        const dbg = (
          window as Window & {
            __AIRLINE_TYCOON_MAP_DEBUG__?: {
              getTelemetry: () => { renderWorldCopies?: boolean; projection?: string } | null;
            };
          }
        ).__AIRLINE_TYCOON_MAP_DEBUG__;
        return dbg?.getTelemetry() ?? null;
      });
      expect(mercatorWraps).not.toBeNull();
      expect(mercatorWraps?.renderWorldCopies).toBe(true);

      // RT-1 + RT-3 (ADR 0015): Verify live `clockMode: 'realtime'` world executes `POST /commands`
      // immediately (`0` Advance Week delay) and renders Continuous Line Maintenance (`0` 420m bars)!
      await switchInGameLocale(page, 'en');
      await page.goto(harness.baseUrl, { waitUntil: 'domcontentloaded' });
      await openNewGameSetupFromMainMenu(page);
      await page.getByTestId('setup-airline-name').fill('Realtime Cascade');
      await page.getByTestId('setup-world-name').fill('[REALTIME] Continuous Maint World');
      await page.getByTestId('setup-seed').fill('rt3-e2e-realtime-maint-seed');
      await selectAirportFromPicker(page, 'setup-home-airport', 'WST', 'APT_WST');
      await page.getByTestId('setup-create-submit').click();
      await waitForMapShell(page);

      await page.getByTestId('nav-routes').click();
      await page.getByTestId('routes-create-flight-line-btn').click();
      await expect(page.getByTestId('flight-line-editor-modal')).toBeVisible();
      // Inline `+ Buy 1x` delivers immediately into committed fleet on `clockMode: 'realtime'`!
      await selectAirportFromPicker(page, 'fl-stop-picker-2', 'PAC', 'APT_PAC');
      await page.getByTestId('fl-model-picker-toggle').click();
      await expect(page.getByTestId('fl-model-picker-popover')).toBeVisible();
      await page.getByTestId('fl-model-card-AC_TP_78').click();
      await page.getByTestId('fl-inline-buy-aircraft-btn').click();
      await expect(page.locator('[data-testid^="fl-candidate-tail-"]')).toHaveCount(1, {
        timeout: 15_000,
      });
      await page.getByTestId('fl-leg-dep-0').fill('08:00');
      await page.getByTestId('fl-leg-dep-0').press('Enter');
      await page.getByTestId('fl-leg-fare-0').fill('195');
      const rtAssignBtn = page.locator('[data-testid^="fl-assign-all-fit-"]').first();
      await expect(rtAssignBtn).toBeVisible();
      await rtAssignBtn.click();
      await expect(page.getByTestId('fl-forecast-summary')).toBeVisible({ timeout: 20_000 });
      await page.getByTestId('fl-save-btn').click();
      await expect(page.getByTestId('flight-line-editor-modal')).toHaveCount(0, { timeout: 15_000 });
      await expect(page.getByTestId('routes-cycle-strip-SVC_FL01_WST_PAC')).toBeVisible({
        timeout: 15_000,
      });

      // Create a second Flight Line on the realtime world and pin/hover the immediately-assigned tail
      await page.getByTestId('routes-create-flight-line-btn').click();
      await selectAirportFromPicker(page, 'fl-stop-picker-2', 'PAC', 'APT_PAC');
      await page.getByTestId('fl-model-picker-toggle').click();
      await expect(page.getByTestId('fl-model-picker-popover')).toBeVisible();
      await page.getByTestId('fl-model-card-AC_TP_78').click();
      await expect(page.getByTestId('fl-model-picker-popover')).toHaveCount(0);
      const rtTailCard = page.locator('[data-testid^="fl-candidate-tail-"]').first();
      await expect(rtTailCard).toBeVisible();
      await rtTailCard.scrollIntoViewIfNeeded();
      await page.locator('[data-testid^="fl-pin-ghost-"]').first().click();
      await rtTailCard.hover();
      await expect(page.getByTestId('fl-main-gantt-ghost-track-0')).toHaveAttribute(
        'data-ghost-active',
        'true',
      );
      await expect(page.getByTestId('fl-main-gantt-ghost-ghost_maintenance')).toHaveCount(0);
      await expect(page.getByTestId('fl-main-gantt-subtitle')).not.toContainText('420');
      await page.getByTestId('fl-close-btn').click();

      await page.getByTestId('nav-schedule').click();
      await expect(page.getByTestId('tail-schedule-workspace')).toBeVisible();
      await expect(page.getByTestId('schedule-tail-gantt-bar-maintenance')).toHaveCount(0);
      await expect(page.getByTestId('schedule-tail-gantt-subtitle')).toContainText(
        'Continuous line maintenance',
      );
      await expect(page.getByTestId('tail-schedule-workspace')).not.toContainText('420m');

      expect(blockedExternal).toEqual([]);
      expect(pageErrors).toEqual([]);
      expect(conflictResponses).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('P1-2: Globe starfield, aircraftEnvelope map feasibility overlays & Last-Week Replay scrubber with flat idle frameCount', async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const harness = await startFullStackHarness();
    const blockedExternal = await attachOfflineGuard(page);
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(harness.baseUrl, { waitUntil: 'domcontentloaded' });
      await openNewGameSetupFromMainMenu(page);
      await page.getByTestId('setup-airline-name').fill('Starfield Air');
      await page.getByTestId('setup-world-name').fill('P1-2 Overlays World');
      await page.getByTestId('setup-seed').fill('p12-e2e-replay-seed');
      await selectAirportFromPicker(page, 'setup-home-airport', 'WST', 'APT_WST');
      await page.getByTestId('setup-create-submit').click();
      await waitForMapShell(page);

      const frameHelpers = await createMapFrameHelpers(page);

      // 1. Mercator default hides Globe starfield; toggling to Globe reveals static #080808 starfield with flat idle frameCount
      await expect(page.getByTestId('globe-starfield-backdrop')).toHaveCount(0);
      await page.getByTestId('map-projection-toggle-btn').click();
      await expect(page.getByTestId('globe-starfield-backdrop')).toBeVisible();
      const globeIdleFramesBefore = await frameHelpers.waitIdleFrames();
      await page.waitForTimeout(500);
      await frameHelpers.waitForBrowserDoubleRaf();
      const globeIdleFramesAfter = await page.evaluate(
        () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry()?.frameCount ?? 0,
      );
      expect(globeIdleFramesAfter).toBe(globeIdleFramesBefore);

      // Switch back to Mercator and verify starfield hides cleanly
      await page.getByTestId('map-projection-toggle-btn').click();
      await expect(page.getByTestId('globe-starfield-backdrop')).toHaveCount(0);

      // 2. Toggle aircraftEnvelope Feasibility Overlay from MapControls (Layers popover)
      await page.getByTestId('map-layers-toggle-btn').click();
      await expect(page.getByTestId('map-feasibility-controls')).toBeVisible();
      await page.getByTestId('map-feasibility-toggle').check();
      await expect(page.getByTestId('map-feasibility-overlay-panel')).toBeVisible();
      await expect(page.getByTestId('map-feasibility-counts')).toBeVisible();
      // Close layers popover and overlay cleanly
      await page.getByTestId('map-layers-toggle-btn').click();
      await page.getByTestId('map-feasibility-close-btn').click();
      await expect(page.getByTestId('map-feasibility-overlay-panel')).toHaveCount(0);

      // Trigger Feasibility Overlay from Aircraft Market -> Selected Aircraft Inspector -> "Preview Range on Map"
      await page.getByTestId('nav-aircraft').click();
      await expect(page.getByTestId('aircraft-inspector-panel')).toBeVisible();
      await page.getByTestId('aircraft-inspector-preview-range-btn').click();
      await waitForMapShell(page);
      await expect(page.getByTestId('map-feasibility-overlay-panel')).toBeVisible();
      await page.getByTestId('map-feasibility-close-btn').click();
      await expect(page.getByTestId('map-feasibility-overlay-panel')).toHaveCount(0);

      // 3. Last-Week Replay before Week 1 shows empty state
      await page.getByTestId('map-replay-toggle-btn').click();
      await expect(page.getByTestId('map-replay-empty-state')).toBeVisible();
      await page.getByTestId('map-replay-close-btn').click();
      await expect(page.getByTestId('map-replay-empty-state')).toHaveCount(0);

      // Advance past Week 1 (AI rivals operate flights in Week 1)
      await page.getByTestId('advance-week-btn').click();
      await expect(page.getByTestId('header-week')).toContainText('Week 2', { timeout: 45_000 });

      // Open Last-Week Replay -> verify populated scrubber, scrubbing, speed, TZ toggle, 24h vs 12h & flat paused frameCount
      await page.getByTestId('map-replay-toggle-btn').click();
      await expect(page.getByTestId('map-replay-scrubber')).toBeVisible();
      await expect(page.getByTestId('map-replay-week-badge')).toContainText('1');
      await expect(page.getByTestId('map-replay-clock')).toContainText('00:00');
      await expect(page.getByTestId('map-replay-clock')).toContainText('UTC');

      // Scrub slider to 14:30 (minute 870) and verify 24h display
      await page.getByTestId('map-replay-slider').fill('870');
      await expect(page.getByTestId('map-replay-clock')).toContainText('14:30');
      const clockUtc870 = (await page.getByTestId('map-replay-clock').textContent()) ?? '';

      // Toggle UTC -> Home Base Local and back
      await page.getByTestId('map-replay-tz-toggle').click();
      await expect(page.getByTestId('map-replay-clock')).not.toHaveText(clockUtc870);
      await page.getByTestId('map-replay-tz-toggle').click();
      await expect(page.getByTestId('map-replay-clock')).toHaveText(clockUtc870);

      // Play briefly at 16x, verify cursor advances, then Pause and assert frameCount stays flat
      await page.getByTestId('map-replay-speed-16x').click();
      await page.getByTestId('map-replay-play-btn').click();
      await page.waitForTimeout(350);
      await page.getByTestId('map-replay-play-btn').click();
      const clockAfterPlay = (await page.getByTestId('map-replay-clock').textContent()) ?? '';
      expect(clockAfterPlay).not.toContain('14:30');

      const pausedIdleBefore = await frameHelpers.waitIdleFrames();
      await page.waitForTimeout(500);
      await frameHelpers.waitForBrowserDoubleRaf();
      const pausedIdleAfter = await page.evaluate(
        () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry()?.frameCount ?? 0,
      );
      expect(pausedIdleAfter).toBe(pausedIdleBefore);

      // Switch timeFormat to 12h in Settings -> verify Replay scrubber updates to 12h AM/PM
      await openSettingsFromMenu(page);
      await expect(page.getByTestId('appearance-time-format-12h')).toBeVisible();
      await page.getByTestId('appearance-time-format-12h').click();
      await backToMap(page);
      await expect(page.getByTestId('map-replay-scrubber')).toBeVisible();
      await page.getByTestId('map-replay-slider').fill('870');
      await expect(page.getByTestId('map-replay-clock')).toContainText('2:30 PM');

      // Close Replay -> assert idle frameCount stays strictly flat
      await page.getByTestId('map-replay-close-btn').click();
      await expect(page.getByTestId('map-replay-scrubber')).toHaveCount(0);
      const closedIdleBefore = await frameHelpers.waitIdleFrames();
      await page.waitForTimeout(500);
      await frameHelpers.waitForBrowserDoubleRaf();
      const closedIdleAfter = await page.evaluate(
        () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry()?.frameCount ?? 0,
      );
      expect(closedIdleAfter).toBe(closedIdleBefore);

      expect(blockedExternal).toEqual([]);
      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

interface RealtimeTailApiSnapshot {
  readonly paused: boolean;
  readonly speed: number;
  readonly simMinute: number;
  readonly operationalState: string;
  readonly maintenanceBaseId: string;
  readonly currentAirportId: string;
  readonly inFlightDestinationId: string | null;
  readonly inFlightArrivalMinute: number | null;
  readonly pendingTransition: unknown;
}

async function fetchSingleWorldId(apiPort: number): Promise<string> {
  const resp = await fetch(`http://127.0.0.1:${String(apiPort)}/api/v1/worlds`);
  if (!resp.ok) {
    throw new Error(`GET /api/v1/worlds failed (${String(resp.status)})`);
  }
  const body = (await resp.json()) as {
    readonly worlds?: readonly { readonly worldId?: string }[];
  };
  const worldId = body.worlds?.[0]?.worldId;
  if (!worldId) {
    throw new Error('Expected at least one created world in GET /api/v1/worlds');
  }
  return worldId;
}

async function fetchTailRealtimeSnapshot(
  apiPort: number,
  worldId: string,
  tailId: string,
): Promise<RealtimeTailApiSnapshot> {
  const [worldResp, fleetResp] = await Promise.all([
    fetch(`http://127.0.0.1:${String(apiPort)}/api/v1/worlds/${worldId}`),
    fetch(`http://127.0.0.1:${String(apiPort)}/api/v1/worlds/${worldId}/fleet`),
  ]);
  if (!worldResp.ok) {
    throw new Error(`GET /api/v1/worlds/${worldId} failed (${String(worldResp.status)})`);
  }
  if (!fleetResp.ok) {
    throw new Error(`GET /api/v1/worlds/${worldId}/fleet failed (${String(fleetResp.status)})`);
  }
  const worldJson = (await worldResp.json()) as {
    readonly simMinute?: number;
    readonly clock?: { readonly paused?: boolean; readonly speed?: number };
  };
  const fleetJson = (await fleetResp.json()) as {
    readonly fleet?: readonly {
      readonly id?: string;
      readonly operationalState?: string;
      readonly maintenanceBaseId?: string;
      readonly currentAirportId?: string;
      readonly inFlightOccurrence?: {
        readonly destinationId?: string;
        readonly arrivalMinute?: number;
      } | null;
      readonly pendingTransition?: unknown;
    }[];
  };
  const tail = fleetJson.fleet?.find((ac) => ac.id === tailId);
  if (!tail) {
    throw new Error(`Tail "${tailId}" not found in GET /api/v1/worlds/${worldId}/fleet`);
  }
  return {
    paused: worldJson.clock?.paused ?? true,
    speed: worldJson.clock?.speed ?? 1,
    simMinute: worldJson.simMinute ?? 0,
    operationalState: tail.operationalState ?? 'idle_at_base',
    maintenanceBaseId: tail.maintenanceBaseId ?? '',
    currentAirportId: tail.currentAirportId ?? '',
    inFlightDestinationId: tail.inFlightOccurrence?.destinationId ?? null,
    inFlightArrivalMinute: tail.inFlightOccurrence?.arrivalMinute ?? null,
    pendingTransition: tail.pendingTransition ?? null,
  };
}

function isCancelableInboundInFlight(snap: RealtimeTailApiSnapshot): boolean {
  return (
    snap.paused &&
    snap.operationalState === 'in_flight' &&
    snap.inFlightDestinationId !== null &&
    snap.inFlightDestinationId === snap.maintenanceBaseId
  );
}

async function ensureRealtimeClockPaused(
  page: Page,
  apiPort: number,
  worldId: string,
): Promise<void> {
  const speedControls = page.getByTestId('hud-speed-controls');
  const uiPaused = (await speedControls.getAttribute('data-paused')) === 'true';
  if (!uiPaused) {
    await page.getByTestId('hud-clock-toggle-btn').click();
  }
  await expect(speedControls).toHaveAttribute('data-paused', 'true', { timeout: 15_000 });

  // Wait for authoritative backend paused state to settle so no further ticks advance.
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const resp = await fetch(`http://127.0.0.1:${String(apiPort)}/api/v1/worlds/${worldId}`);
    if (resp.ok) {
      const json = (await resp.json()) as { readonly clock?: { readonly paused?: boolean } };
      if (json.clock?.paused === true) {
        return;
      }
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`Backend clock for world "${worldId}" did not settle to paused: true`);
}

async function waitForBackendTailCondition(params: {
  readonly apiPort: number;
  readonly worldId: string;
  readonly tailId: string;
  readonly timeoutMs: number;
  readonly pollMs?: number;
  readonly predicate: (snap: RealtimeTailApiSnapshot) => boolean;
}): Promise<RealtimeTailApiSnapshot> {
  const pollMs = params.pollMs ?? 80;
  const deadline = Date.now() + params.timeoutMs;
  let lastSnap = await fetchTailRealtimeSnapshot(params.apiPort, params.worldId, params.tailId);
  while (Date.now() < deadline) {
    if (params.predicate(lastSnap)) {
      return lastSnap;
    }
    await new Promise((r) => setTimeout(r, pollMs));
    lastSnap = await fetchTailRealtimeSnapshot(params.apiPort, params.worldId, params.tailId);
  }
  return lastSnap;
}

/**
 * Deterministically pauses `tailId` while confirmed `in_flight` inbound to its maintenance base
 * (so `RecallAircraftToBase` stages a cancelable `PendingTailTransition` rather than a mandatory
 * outstation positioning ferry), resilient to multi-second SwiftShader/CI main-thread stalls.
 */
async function pauseTailInFlightReturningToBase(params: {
  readonly page: Page;
  readonly apiPort: number;
  readonly worldId: string;
  readonly tailId: string;
  readonly expectedInboundBadgeText: string;
}): Promise<RealtimeTailApiSnapshot> {
  const { page, apiPort, worldId, tailId, expectedInboundBadgeText } = params;
  await ensureRealtimeClockPaused(page, apiPort, worldId);
  let snap = await fetchTailRealtimeSnapshot(apiPort, worldId, tailId);

  for (let attempt = 0; attempt < 4 && !isCancelableInboundInFlight(snap); attempt += 1) {
    // Stage 1: If far from the inbound leg (idle at base, turnaround at base, or early outbound),
    // sprint at 16x (or 4x on retry attempts) on FleetScreen (map covered, 0 WebGL frames) until
    // approaching or at the outstation.
    const alreadyNearOrInbound =
      snap.operationalState === 'turnaround_outstation' ||
      (snap.operationalState === 'in_flight' &&
        (snap.inFlightDestinationId === snap.maintenanceBaseId ||
          (snap.inFlightArrivalMinute !== null &&
            snap.inFlightArrivalMinute - snap.simMinute <= 180)));

    if (!alreadyNearOrInbound) {
      const sprintSpeedBtn = attempt === 0 ? 'hud-speed-btn-16' : 'hud-speed-btn-4';
      await page.getByTestId(sprintSpeedBtn).click();
      await expect(page.getByTestId('hud-speed-controls')).toHaveAttribute('data-paused', 'false', {
        timeout: 10_000,
      });
      snap = await waitForBackendTailCondition({
        apiPort,
        worldId,
        tailId,
        timeoutMs: attempt === 0 ? 20_000 : 35_000,
        pollMs: 80,
        predicate: (s) =>
          s.operationalState === 'turnaround_outstation' ||
          (s.operationalState === 'in_flight' &&
            (s.inFlightDestinationId === s.maintenanceBaseId ||
              (s.inFlightArrivalMinute !== null && s.inFlightArrivalMinute - s.simMinute <= 180))),
      });
    }

    // Stage 2: Capture the ~320m inbound leg at 4x (~5.3s window) on attempt 0, falling back to 1x
    // (~21.3s window) on subsequent attempts so even severe CI main-thread stalls cannot overshoot.
    const captureSpeedBtn = attempt === 0 ? 'hud-speed-btn-4' : 'hud-speed-btn-1';
    if (
      !(
        snap.operationalState === 'in_flight' &&
        snap.inFlightDestinationId === snap.maintenanceBaseId
      )
    ) {
      await page.getByTestId(captureSpeedBtn).click();
      await expect(page.getByTestId('hud-speed-controls')).toHaveAttribute('data-paused', 'false', {
        timeout: 10_000,
      });
      await waitForBackendTailCondition({
        apiPort,
        worldId,
        tailId,
        timeoutMs: attempt === 0 ? 25_000 : 45_000,
        pollMs: 80,
        predicate: (s) =>
          s.operationalState === 'in_flight' &&
          s.inFlightDestinationId !== null &&
          s.inFlightDestinationId === s.maintenanceBaseId,
      });
    }

    // Immediately pause and verify settled backend state while paused.
    await ensureRealtimeClockPaused(page, apiPort, worldId);
    snap = await fetchTailRealtimeSnapshot(apiPort, worldId, tailId);
  }

  expect(
    isCancelableInboundInFlight(snap),
    `Expected tail "${tailId}" to be paused in_flight returning to base "${snap.maintenanceBaseId}", got ${JSON.stringify(snap)}`,
  ).toBe(true);
  await expect(page.getByTestId(`tail-op-state-${tailId}`)).toContainText(
    expectedInboundBadgeText,
    { timeout: 10_000 },
  );
  return snap;
}

  test('RT-4 (ADR 0015): default realtime boot, live HUD clock/speed/Space guards, SSE airborne traffic, post-landing PendingTailTransition staging & cancellation, bilingual labels, and 0 idle frames', async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const harness = await startFullStackHarness();
    const blockedExternal = await attachPureOfflineGuard(page);
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    const conflictResponses: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('response', (resp) => {
      if (resp.status() === 409 && resp.url().includes('/api/v1/')) {
        conflictResponses.push(`${String(resp.status())} ${resp.request().method()} ${resp.url()}`);
      }
    });

    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(harness.baseUrl, { waitUntil: 'domcontentloaded' });

      // 1. Default new game boots into `clockMode: 'realtime'` paused at simMinute 0 with 0 idle frameCount delta
      await openNewGameSetupFromMainMenu(page);
      await page.getByTestId('setup-airline-name').fill('Pacific Realtime');
      await page.getByTestId('setup-world-name').fill('RT-4 Live Operations');
      await page.getByTestId('setup-seed').fill('rt4-e2e-live-seed');
      await selectAirportFromPicker(page, 'setup-home-airport', 'WST', 'APT_WST');
      await page.getByTestId('setup-create-submit').click();
      await waitForMapShell(page);
      const worldId = await fetchSingleWorldId(harness.apiPort);

      await expect(page.getByTestId('game-hud')).toHaveAttribute('data-clock-mode', 'realtime');
      await expect(page.getByTestId('hud-speed-controls')).toHaveAttribute('data-paused', 'true');
      await expect(page.getByTestId('hud-live-clock')).toHaveAttribute('data-sim-minute', '0');
      await expect(page.getByTestId('hud-queued-plans-btn')).toHaveCount(0);
      await expect(page.getByTestId('advance-week-btn')).toHaveCount(0);
      await expect(page.getByTestId('map-replay-toggle-btn')).toHaveCount(0);
      await expect(page.getByTestId('map-replay-scrubber')).toHaveCount(0);

      const frameHelpers = await createMapFrameHelpers(page);
      const initialPausedFrames = await frameHelpers.waitIdleFrames();
      await page.waitForTimeout(600);
      await frameHelpers.waitForBrowserDoubleRaf();
      const afterPausedFrames = await page.evaluate(
        () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry()?.frameCount ?? 0,
      );
      expect(afterPausedFrames).toBe(initialPausedFrames);

      // 2. Immediate live execution while paused: buy AC_NB_180 -> immediate Fleet `Idle at Base`, create 7/7 Flight Line
      await page.getByTestId('nav-aircraft').click();
      await expect(page.getByTestId('buy-aircraft-AC_NB_180')).toBeVisible();
      await page.getByTestId('buy-aircraft-AC_NB_180').click();
      await expect(page.getByTestId('hud-fleet-count')).toHaveText('1', { timeout: 15_000 });
      await expect(page.getByTestId('hud-planned-fleet-cue')).toHaveCount(0);
      await expect(page.getByTestId('hud-live-clock')).toHaveAttribute('data-sim-minute', '0');

      await page.getByTestId('nav-fleet').click();
      const firstOpBadge = page.locator('[data-testid^="tail-op-state-"]').first();
      await expect(firstOpBadge).toBeVisible();
      await expect(firstOpBadge).toContainText('Idle at Base');
      const opBadgeTestId = (await firstOpBadge.getAttribute('data-testid')) ?? 'tail-op-state-AC_0001';
      const tailId = opBadgeTestId.replace('tail-op-state-', '');

      await page.getByTestId('nav-routes').click();
      await page.getByTestId('routes-create-flight-line-btn').click();
      await completeFlightLineModal(page, {
        stops: [{ query: 'EST', airportId: 'APT_EST' }],
        modelId: 'AC_NB_180',
        departureTime: '08:00',
        fareDollars: '290',
        assignAllOnFirstTail: true,
      });
      await expect(page.getByTestId('routes-portfolio-screen')).toContainText('WST → EST');
      await expect(page.getByTestId('routes-portfolio-screen')).toContainText('EST → WST');

      // 3. Space shortcut inside text `<input>` types space and NEVER toggles pause; global Space on map toggles Play/Pause
      const searchInput = page.getByTestId('routes-search-input');
      await searchInput.click();
      await page.keyboard.type('WST EST');
      await expect(searchInput).toHaveValue('WST EST');
      await expect(page.getByTestId('hud-speed-controls')).toHaveAttribute('data-paused', 'true');
      await searchInput.fill('');
      await searchInput.evaluate((el) => {
        (el as HTMLElement).blur();
      });

      await backToMap(page);
      await page.keyboard.press('Space');
      await expect(page.getByTestId('hud-speed-controls')).toHaveAttribute('data-paused', 'false');
      await page.keyboard.press('Space');
      await expect(page.getByTestId('hud-speed-controls')).toHaveAttribute('data-paused', 'true');

      // Exercise all HUD speed buttons (1x, 4x, 16x, 32x) independently of the mid-flight transition pause window,
      // then run at 32x -> live clock advances, SSE airborne aircraft render on WorldMapCanvas, and touchdown settles revenue.
      for (const speedStep of [1, 4, 16, 32] as const) {
        await page.getByTestId(`hud-speed-btn-${String(speedStep)}`).click();
        await expect(page.getByTestId('hud-speed-controls')).toHaveAttribute(
          'data-paused',
          'false',
        );
        await expect(page.getByTestId('hud-speed-controls')).toHaveAttribute(
          'data-speed',
          String(speedStep),
        );
      }

      await page.waitForFunction(
        () => {
          const clockEl = document.querySelector('[data-testid="hud-live-clock"]');
          const simMin = Number(clockEl?.getAttribute('data-sim-minute') ?? '0');
          const activeFlights =
            window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry()?.activeFlightCount ?? 0;
          return simMin > 0 && activeFlights > 0;
        },
        undefined,
        { timeout: 25_000 },
      );

      // Let first WST -> EST leg (departs 08:00 WST = simMinute 960, arrives ~1280) complete touchdown & settle revenue
      await page.waitForFunction(
        () => {
          const clockEl = document.querySelector('[data-testid="hud-live-clock"]');
          return Number(clockEl?.getAttribute('data-sim-minute') ?? '0') >= 1_360;
        },
        undefined,
        { timeout: 30_000 },
      );
      await ensureRealtimeClockPaused(page, harness.apiPort, worldId);

      // Verify Finance Rolling 7d panel & live settled ticket + ancillary revenue
      await page.getByTestId('nav-reports').click();
      await expect(page.getByTestId('finance-rolling-7d-panel')).toBeVisible();
      await expect(page.getByTestId('finance-rolling-7d-revenue')).toContainText('$');
      await expect(page.getByTestId('finance-rolling-7d-revenue')).not.toContainText('$0.00');
      await expect(page.getByTestId('finance-rolling-7d-ticket-revenue')).toBeVisible();
      await expect(page.getByTestId('finance-rolling-7d-ancillary-revenue')).toBeVisible();
      await expect(page.getByTestId('ledger-ticket-revenue')).toContainText('$');
      await expect(page.getByTestId('ledger-ticket-revenue')).not.toContainText('$0.00');
      await expect(page.getByTestId('ledger-ancillary-revenue')).toBeVisible();

      // AI-2 (ADR 0016): At 1280x720, verify Overview Company Policy & Brand Positioning + 7d cooldown activation,
      // Aircraft Market marginal commonality badges (in-fleet, same-family, CCQ shared-cockpit, new-pool), Fleet (F, M, C) summary, and Rivals public brand redaction
      await page.setViewportSize({ width: 1280, height: 720 });
      await page.getByTestId('nav-overview').click();
      await expect(page.getByTestId('company-policy-panel')).toBeVisible();
      await expect(page.getByTestId('brand-meter-premiumness')).toBeVisible();
      await expect(page.getByTestId('brand-meter-satisfaction')).toBeVisible();
      await expect(page.getByTestId('brand-meter-proficiency')).toBeVisible();
      await expect(page.getByTestId('overview-revenue-breakdown')).toBeVisible();
      await expect(page.getByTestId('policy-cooldown-status')).toHaveAttribute(
        'data-on-cooldown',
        'false',
      );
      await expect(page.getByTestId('policy-apply-btn')).toBeDisabled();
      await page.getByTestId('policy-salary-competitive').click();
      await page.getByTestId('policy-luggage-unbundled_bag_fees').click();
      await page.getByTestId('policy-meal-buy_on_board').click();
      await expect(page.getByTestId('policy-apply-btn')).toBeEnabled();
      await page.getByTestId('policy-apply-btn').click();
      await expect(page.getByTestId('policy-feedback-notice')).toBeVisible();
      await expect(page.getByTestId('policy-cooldown-status')).toHaveAttribute(
        'data-on-cooldown',
        'true',
      );
      await expect(page.getByTestId('policy-apply-btn')).toBeDisabled();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
      ).toBeLessThanOrEqual(4);

      await page.getByTestId('nav-aircraft').click();
      await expect(page.getByTestId('aircraft-commonality-delta-AC_NB_180')).toHaveAttribute(
        'data-commonality-tier',
        'in_fleet_model',
      );
      await expect(page.getByTestId('aircraft-commonality-delta-AC_NB_130')).toHaveAttribute(
        'data-commonality-tier',
        'same_family_variant',
      );
      await expect(page.getByTestId('aircraft-commonality-delta-AC_WB_260')).toHaveAttribute(
        'data-commonality-tier',
        'shared_cockpit_ccq',
      );
      await expect(page.getByTestId('aircraft-commonality-delta-AC_TP_78')).toHaveAttribute(
        'data-commonality-tier',
        'new_family_and_cockpit',
      );
      await page.getByTestId('aircraft-catalog-row-AC_WB_260').click();
      await expect(page.getByTestId('inspector-commonality-panel')).toBeVisible();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
      ).toBeLessThanOrEqual(4);

      await page.getByTestId('nav-fleet').click();
      await expect(page.getByTestId('fleet-commonality-summary')).toBeVisible();
      await expect(page.getByTestId('fleet-maint-multiplier')).toContainText('0.90×');
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
      ).toBeLessThanOrEqual(4);

      await page.getByTestId('nav-rivals').click();
      await expect(page.locator('[data-testid^="rival-brand-"]').first()).toBeVisible();
      await expect(page.locator('[data-testid^="rival-policy-"]').first()).toBeVisible();
      const rtRivalsText = (await page.getByTestId('rivals-table').textContent()) ?? '';
      expect(rtRivalsText).not.toContain('Staff Proficiency');
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
      ).toBeLessThanOrEqual(4);
      await page.setViewportSize({ width: 1440, height: 900 });

      // RT-4b / RT-4e: Verify click-to-expand 4-cabin + Total breakdown in RoutesPortfolioScreen AND 1280x720 2x2 4-cabin Fare/Cap non-overlap in FlightLineEditorModal
      await page.getByTestId('nav-routes').click();
      const firstLegRow = page.locator('[data-testid^="routes-leg-row-"]').first();
      await expect(firstLegRow).toBeVisible();
      await firstLegRow.locator('[data-testid^="flight-cabin-toggle-"]').click();
      await expect(firstLegRow).toHaveAttribute('aria-expanded', 'true');
      const firstBreakdown = page.locator('[data-testid^="flight-cabin-breakdown-"]').first();
      await expect(firstBreakdown).toBeVisible();
      await expect(firstBreakdown).toContainText('Economy');
      await expect(firstBreakdown).toContainText('First');
      await expect(firstBreakdown).toContainText('Total');

      // Clicking isolated Edit opens FlightLineEditorModal directly; verify 2x2 4-cabin grid never overlaps Boarding Cap at 1280x720
      await page.setViewportSize({ width: 1280, height: 720 });
      await firstLegRow.locator('button[data-testid^="route-edit-fl-"]').click();
      await expect(page.getByTestId('flight-line-editor-modal')).toBeVisible();
      await expect(page.getByTestId('fl-leg-fare-0')).toBeVisible();
      await expect(page.getByTestId('fl-leg-fare-0-premiumEconomy')).toBeVisible();
      await expect(page.getByTestId('fl-leg-fare-0-business')).toBeVisible();
      await expect(page.getByTestId('fl-leg-fare-0-first')).toBeVisible();
      const fareCellBox = await page.getByTestId('fl-leg-fare-cell-0').boundingBox();
      const capCellBox = await page.getByTestId('fl-leg-cap-cell-0').boundingBox();
      const firstInputBox = await page.getByTestId('fl-leg-fare-0-first').boundingBox();
      expect(fareCellBox && capCellBox && firstInputBox).toBeTruthy();
      if (fareCellBox && capCellBox && firstInputBox) {
        expect(fareCellBox.x + fareCellBox.width).toBeLessThanOrEqual(capCellBox.x + 1);
        expect(firstInputBox.x + firstInputBox.width).toBeLessThanOrEqual(
          fareCellBox.x + fareCellBox.width + 1,
        );
      }
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('flight-line-editor-modal')).toHaveCount(0);
      await page.setViewportSize({ width: 1440, height: 900 });

      // 4. Stage PendingTailTransition on airborne tail returning to base, verify HUD `Transitions (1)` + Cancel, bilingual zh-CN, and auto-execution on landing.
      //    Catch `tailId` paused while confirmed `in_flight` inbound (`EST -> WST`, destination === base) so `RecallAircraftToBase`
      //    is always cancelable (never hitting the mandatory outstation ferry lock under multi-second SwiftShader CI stalls).
      await page.getByTestId('nav-fleet').click();
      const tailOpLocator = page.getByTestId(`tail-op-state-${tailId}`);
      await expect(tailOpLocator).toBeVisible();
      await pauseTailInFlightReturningToBase({
        page,
        apiPort: harness.apiPort,
        worldId,
        tailId,
        expectedInboundBadgeText: 'In Flight EST → WST',
      });

      // Keep the clock strictly paused across staging -> popover inspection -> cancellation -> re-staging.
      await expect(page.getByTestId('hud-speed-controls')).toHaveAttribute('data-paused', 'true');
      await expect(page.getByTestId(`recall-to-base-btn-${tailId}`)).toBeEnabled({
        timeout: 10_000,
      });
      await page.getByTestId(`recall-to-base-btn-${tailId}`).click();
      await expect(page.getByTestId('hud-transitions-btn')).toBeVisible();
      await expect(page.getByTestId('hud-transitions-count')).toHaveText('1');
      await expect(page.getByTestId(`tail-pending-transition-${tailId}`)).toBeVisible();

      // Open HUD Transitions popover -> assert Cancel button is enabled (fails fast in 10s if disabled) -> click Cancel
      await page.getByTestId('hud-transitions-btn').click();
      await expect(page.getByTestId('hud-transitions-popover')).toBeVisible();
      await expect(page.getByTestId('hud-transitions-popover')).toContainText(tailId);
      const cancelTransitionBtn = page.getByTestId(`hud-cancel-transition-${tailId}`);
      await expect(cancelTransitionBtn).toBeEnabled({ timeout: 10_000 });
      await cancelTransitionBtn.click();
      await expect(page.getByTestId('hud-transitions-btn')).toHaveCount(0, { timeout: 10_000 });
      await expect(page.getByTestId(`tail-pending-transition-${tailId}`)).toHaveCount(0);

      // Re-stage RecallAircraftToBase while still paused, verify Simplified Chinese parity (`待切换`, `近7日`), then let landing execute it
      await expect(page.getByTestId('hud-speed-controls')).toHaveAttribute('data-paused', 'true');
      await expect(page.getByTestId(`recall-to-base-btn-${tailId}`)).toBeEnabled({
        timeout: 10_000,
      });
      await page.getByTestId(`recall-to-base-btn-${tailId}`).click();
      await expect(page.getByTestId('hud-transitions-count')).toHaveText('1');

      await switchInGameLocale(page, 'zh-CN', 'nav-reports');
      await expect(page.getByTestId('hud-transitions-btn')).toContainText('待切换');
      await expect(page.getByTestId('finance-rolling-7d-panel')).toContainText('近7日');
      await expect(page.getByTestId('finance-rolling-7d-ancillary-revenue')).toContainText('辅营业务收入');
      await page.setViewportSize({ width: 1280, height: 720 });
      await page.getByTestId('nav-overview').click();
      await expect(page.getByTestId('company-policy-panel')).toContainText('高端度');
      await expect(page.getByTestId('company-policy-panel')).toContainText('满意度');
      await expect(page.getByTestId('company-policy-panel')).toContainText('员工熟练度');
      await expect(page.getByTestId('policy-cooldown-status')).toContainText('冷却剩余');
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
      ).toBeLessThanOrEqual(4);
      await page.setViewportSize({ width: 1440, height: 900 });

      await switchInGameLocale(page, 'en', 'nav-fleet');
      await page.getByTestId('hud-speed-btn-32').click();
      await expect(page.getByTestId('hud-transitions-btn')).toHaveCount(0, { timeout: 30_000 });
      await expect(page.getByTestId(`tail-op-state-${tailId}`)).toContainText('Idle at Base', {
        timeout: 30_000,
      });

      // 5. Strict zero-idle-frame guarantees (`Δ = 0` over 600 ms) when covered while unpaused AND when paused on map.
      //    Drain any single in-flight SwiftShader frame triggered before cover/pause before starting the 600 ms window.
      await backToMap(page);
      await page.getByTestId('hud-speed-btn-16').click();
      await expect(page.getByTestId('hud-speed-controls')).toHaveAttribute('data-paused', 'false');
      await page.getByTestId('nav-fleet').click();
      await expect(page.getByTestId('workspace-overlay')).toBeVisible();
      await page.waitForFunction(
        () => {
          const t = window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry();
          return Boolean(t && t.suspended && t.isMapIdle);
        },
        undefined,
        { timeout: 15_000 },
      );
      const coveredFramesStart = await frameHelpers.waitIdleFrames();
      await page.waitForTimeout(600);
      await frameHelpers.waitForBrowserDoubleRaf();
      const coveredFramesEnd = await page.evaluate(
        () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry()?.frameCount ?? 0,
      );
      expect(coveredFramesEnd).toBe(coveredFramesStart);

      await backToMap(page);
      await page.getByTestId('hud-clock-toggle-btn').click();
      await expect(page.getByTestId('hud-speed-controls')).toHaveAttribute('data-paused', 'true');
      const finalPausedStart = await frameHelpers.waitIdleFrames();
      await page.waitForTimeout(600);
      await frameHelpers.waitForBrowserDoubleRaf();
      const finalPausedEnd = await page.evaluate(
        () => window.__AIRLINE_TYCOON_MAP_DEBUG__?.getTelemetry()?.frameCount ?? 0,
      );
      expect(finalPausedEnd).toBe(finalPausedStart);

      expect(blockedExternal).toEqual([]);
      expect(pageErrors).toEqual([]);
      expect(conflictResponses).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });
});
