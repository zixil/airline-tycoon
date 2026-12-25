import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page } from '@playwright/test';
import type { MapDebugBridge } from '../../src/map/types.js';

declare global {
  interface Window {
    __AIRLINE_TYCOON_MAP_DEBUG__?: MapDebugBridge;
  }
}

const WEB_ROOT = path.resolve(import.meta.dirname, '..', '..');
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

export interface FullStackHarness {
  readonly baseUrl: string;
  readonly apiPort: number;
  readonly pgliteDir: string;
  close(): Promise<void>;
}

export async function allocateFreePort(): Promise<number> {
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

export async function startFullStackHarness(): Promise<FullStackHarness> {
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

export async function attachOfflineGuard(page: Page): Promise<string[]> {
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

export async function attachPureOfflineGuard(page: Page): Promise<string[]> {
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

export async function selectAirportFromPicker(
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

export interface MapFrameHelpers {
  readonly isSoftwareRasterizer: boolean;
  readonly waitForBrowserDoubleRaf: () => Promise<void>;
  readonly computeBoundedObsMs: (p95FrameMs: number) => number;
  readonly waitIdleFrames: () => Promise<number>;
  readonly drainAndAssertCoveredFlatFrames: (preCoverFrames: number) => Promise<number>;
}

export async function createMapFrameHelpers(page: Page): Promise<MapFrameHelpers> {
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

export async function openNewGameSetupFromMainMenu(page: Page): Promise<void> {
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

export async function waitForMapShell(page: Page, timeout = 25_000): Promise<void> {
  await expect(page.getByTestId('gameplay-shell')).toBeVisible({ timeout });
  await expect(page.getByTestId('game-hud')).toBeVisible({ timeout });
  await expect(page.getByTestId('floating-toolbar')).toBeVisible({ timeout });
  await expect(page.getByTestId('world-map-screen')).toBeVisible({ timeout });
  await expect(page.getByTestId('workspace-overlay')).toHaveCount(0, { timeout });
}

export async function backToMap(page: Page): Promise<void> {
  const backBtn = page.getByTestId('workspace-back-to-map-btn');
  if ((await backBtn.count()) > 0) {
    await backBtn.click();
  }
  await expect(page.getByTestId('workspace-overlay')).toHaveCount(0);
  await expect(page.getByTestId('world-map-screen')).toBeVisible();
}

export async function openSettingsFromMenu(page: Page): Promise<void> {
  await page.getByTestId('header-ingame-menu-btn').click();
  await expect(page.getByTestId('ingame-menu-dialog')).toBeVisible();
  await page.getByTestId('ingame-menu-settings-btn').click();
  await expect(page.getByTestId('settings-screen')).toBeVisible();
}

export async function switchInGameLocale(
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

export async function openSaveLoadModal(page: Page): Promise<void> {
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

export async function openExitDesktopFromMenu(page: Page): Promise<void> {
  await page.getByTestId('header-ingame-menu-btn').click();
  await expect(page.getByTestId('ingame-menu-dialog')).toBeVisible();
  await page.getByTestId('ingame-menu-exit-desktop-btn').click();
  await expect(page.getByTestId('exit-game-dialog')).toBeVisible();
}

/**
 * Helper to create a symmetric base-anchored Flight Line via the 4-step `FlightLineEditorModal`
 * (P1-1.6 / ADR 0013). Assumes the modal is already open.
 */
export async function completeFlightLineModal(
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
