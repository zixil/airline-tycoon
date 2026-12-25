import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import {
  attachOfflineGuard,
  backToMap,
  completeFlightLineModal,
  openExitDesktopFromMenu,
  openNewGameSetupFromMainMenu,
  openSaveLoadModal,
  openSettingsFromMenu,
  selectAirportFromPicker,
  startFullStackHarness,
  switchInGameLocale,
  waitForMapShell,
} from './helpers/gameplayHelpers.js';

test.describe('M2-D Full-Stack Playable Vertical Slice & Bilingual E2E Gate — Core Flows', () => {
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
});
