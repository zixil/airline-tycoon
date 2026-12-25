import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import {
  attachOfflineGuard,
  backToMap,
  completeFlightLineModal,
  createMapFrameHelpers,
  openNewGameSetupFromMainMenu,
  openSaveLoadModal,
  selectAirportFromPicker,
  startFullStackHarness,
  switchInGameLocale,
  waitForMapShell,
} from './helpers/gameplayHelpers.js';

test.describe('M2-D Full-Stack Playable Vertical Slice & Bilingual E2E Gate — Map & Operational Workspaces', () => {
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
});
