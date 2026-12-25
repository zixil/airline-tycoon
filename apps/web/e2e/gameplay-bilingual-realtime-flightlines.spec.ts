import { expect, test, type Page } from '@playwright/test';
import {
  attachOfflineGuard,
  attachPureOfflineGuard,
  backToMap,
  completeFlightLineModal,
  createMapFrameHelpers,
  openNewGameSetupFromMainMenu,
  openSettingsFromMenu,
  selectAirportFromPicker,
  startFullStackHarness,
  switchInGameLocale,
  waitForMapShell,
} from './helpers/gameplayHelpers.js';

test.describe('M2-D Full-Stack Playable Vertical Slice & Bilingual E2E Gate — Flight Lines & Realtime', () => {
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
