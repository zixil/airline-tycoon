// @vitest-environment jsdom
import {
  asAircraftId,
  asAircraftTypeId,
  asAirlineId,
  asAirportId,
  asBatchId,
  asCatalogId,
  asOccurrenceId,
  asRotationId,
  asServiceId,
  asWorldId,
  type AircraftTypeFixture,
  type OwnAircraftView,
  type PublicAirportView,
  type RealPhysicsAircraftType,
  type RealtimeFlightOccurrenceView,
  type RealtimeTailStateView,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as apiClient from '../api/client.js';
import { useGlobalGameShortcuts } from '../hooks/useKeyboardShortcuts.js';
import { createWebI18n } from '../i18n/index.js';
import type { MapRendererAdapter, MapRuntimeTelemetry } from '../map/types.js';
import { FleetScreen } from '../screens/FleetScreen.js';
import { WorldMapScreen } from '../screens/WorldMapScreen.js';
import { useAppStore } from '../state/useAppStore.js';
import {
  computeInterpolatedSimMinute,
  useRealtimeStore,
} from '../state/useRealtimeStore.js';
import { CabinConfiguratorModal } from './CabinConfiguratorModal.js';
import { GameHUD } from './GameHUD.js';

const HKG: PublicAirportView = {
  id: asAirportId('APT_HKG'),
  iataCode: 'HKG',
  icaoCode: 'VHHH',
  name: 'Hong Kong International',
  city: 'Hong Kong',
  country: 'HK',
  region: 'APAC',
  latitudeMicrodeg: 22_308_000,
  longitudeMicrodeg: 113_918_500,
  elevationMeters: 9,
  populationCatchment: 7_500_000,
  incomeIndexBps: 12_500,
  tourismIndexBps: 13_000,
  runwayCount: 3,
  longestRunwayMeters: 3_800,
  runwayEfficiencyBps: 8_500,
  capacityProvenance: 'published',
  capacitySourceVersion: 'v1',
  movementsPerHour: 68,
  movementsPer15Minutes: 20,
  departureFeeCents: 180_000,
  arrivalFeeCents: 180_000,
  utcOffsetMinutes: 480,
};

const TPE: PublicAirportView = {
  ...HKG,
  id: asAirportId('APT_TPE'),
  iataCode: 'TPE',
  icaoCode: 'RCTP',
  name: 'Taiwan Taoyuan International',
  city: 'Taipei',
  country: 'TW',
  latitudeMicrodeg: 25_077_700,
  longitudeMicrodeg: 121_232_800,
  elevationMeters: 33,
  populationCatchment: 7_000_000,
  movementsPerHour: 60,
  movementsPer15Minutes: 18,
  utcOffsetMinutes: 480,
};

const NB_REAL_TYPE: AircraftTypeFixture & RealPhysicsAircraftType = {
  id: asAircraftTypeId('AC_A320NEO'),
  modelCode: 'A320neo',
  manufacturer: 'Airbus',
  name: 'Airbus A320neo',
  economySeats: 180,
  rangeMeters: 6_300_000,
  cruiseKmh: 840,
  turnaroundMinutes: 40,
  fuelBurnKgPerKmMilli: 2_600,
  fixedFuelKgMilli: 250_000,
  maintenanceCentsPerBlockHour: 72_000,
  crewCentsPerBlockHour: 58_000,
  purchasePriceCents: '5200000000',
  minRunwayLengthMeters: 1_950,
  breguetRangeKm: 13_500,
  bareEmptyWeightKg: 39_500,
  operatingEmptyWeightKg: 44_300,
  maxZeroFuelWeightKg: 64_300,
  maxTakeoffWeightKg: 79_000,
  maxLandingWeightKg: 67_400,
  maxFuelCapacityKg: 21_400,
  takeoffRunwayMtowSlMeters: 1_950,
  landingRunwayMlwSlMeters: 1_500,
  cabinLengthCm: 2_751,
  cabinWidthCm: 370,
  aisleCount: 1,
  standardEconomyAbreast: 6,
  maxEconomyAbreast: 6,
  maxExitSeats: 194,
  taxiFuelKg: 200,
  climbFuelFractionPpm: 24_000,
  landingFuelFractionPpm: 14_000,
  reserveFuelFractionPpm: 50_000,
  watFlatRatedAltitudeMeters: 1_500,
  watClimbWeightLossPpmPerMeter: 50,
  highPlateauCertified: false,
};

const REALTIME_WORLD: WorldSummaryResponse = {
  worldId: asWorldId('w-rt4'),
  ownerId: 'owner-1',
  name: 'RT-4 Live World',
  seed: 'seed-rt4',
  catalogId: asCatalogId('cat-mvp-100-synthetic-v1'),
  catalogVersion: '1.0.0',
  rulesVersion: '0.3.4-m1d',
  stateVersion: 5,
  planQueueRevision: 0,
  simMinute: 485, // Week 1 · Mon 08:05 UTC (16:05 HKG)
  eventCursor: '485:30:0',
  status: 'READY',
  pausedForBankruptcy: false,
  autosaveEnabled: true,
  lastManualSaveVersion: 1,
  latestSave: null,
  clock: {
    paused: true,
    speed: 1,
    simMinute: 485,
    stateVersion: 5,
  },
  settings: {
    maxPartnersPerAirline: 3,
    effectivePartnerCap: 3,
    baseEstablishmentCostCents: '1500000000',
    extraBaseWeeklyOverheadCents: '250000',
    clockMode: 'realtime',
  },
  playerAirlineId: asAirlineId('AIRLINE_PLAYER'),
  player: {
    id: asAirlineId('AIRLINE_PLAYER'),
    name: 'Pacific Live',
    homeAirportId: HKG.id,
    operatingBaseIds: [HKG.id],
    status: 'active',
    cashCents: '18500000000',
    equityCents: '23700000000',
    fleetCount: 3,
    activeServiceCount: 2,
    activeThroughServiceCount: 0,
    activePartnerCount: 0,
  },
  rivals: [],
  partnerships: [],
  ownPartnershipOffers: [],
  pendingBaseChanges: [],
  recentBatches: [],
};

const ADVANCE_CONTROLLER_STUB = {
  isAdvancing: false,
  elapsedSeconds: 0,
  activeStepSummary: null,
  triggerAdvance: () => undefined,
  reset: () => undefined,
} as never;

async function makeTestEnv(locale: 'en' | 'zh-CN' = 'en') {
  const qc = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  const i18n = await createWebI18n(locale, { bindReact: true });
  return { qc, i18n };
}

describe('RT-4 (ADR 0015): Realtime HUD Clock/Speed/Transitions, Space Guards, 60 FPS rAF Teardown & Live Fleet Staging', () => {
  const originalWebGL2 = globalThis.WebGL2RenderingContext;

  beforeEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(globalThis, 'WebGL2RenderingContext', {
      configurable: true,
      writable: true,
      value: function MockWebGL2RenderingContext() {
        // marker constructor for detectWebGL2Support()
      },
    });
    useRealtimeStore.getState().clearWorld();
    useAppStore.setState({
      timeFormat: '24h',
      timetableTimezoneMode: 'utc',
      activeScreen: 'map',
      lastError: null,
    });
  });

  afterEach(() => {
    cleanup();
    useRealtimeStore.getState().clearWorld();
    Object.defineProperty(globalThis, 'WebGL2RenderingContext', {
      configurable: true,
      writable: true,
      value: originalWebGL2,
    });
    vi.restoreAllMocks();
  });

  it('renders live GameHUD clock (24h & 12h + UTC/Base toggle), speed pills, Rolling 7d profit, and Transitions (N) popover cancellation', async () => {
    const tailId = asAircraftId('AC_0001');
    const occId = asOccurrenceId('OCC_RT_1');

    vi.spyOn(apiClient, 'listAirports').mockResolvedValue({
      stateVersion: 5,
      catalogId: REALTIME_WORLD.catalogId,
      catalogVersion: REALTIME_WORLD.catalogVersion,
      total: 2,
      page: 1,
      pageSize: 5000,
      airports: [HKG, TPE],
    });
    vi.spyOn(apiClient, 'fetchDefaultCatalog').mockResolvedValue({
      catalogId: REALTIME_WORLD.catalogId,
      version: REALTIME_WORLD.catalogVersion,
      airports: [HKG, TPE],
      aircraftTypes: [NB_REAL_TYPE],
    });
    vi.spyOn(apiClient, 'getFleet').mockResolvedValue({
      stateVersion: 5,
      airlineId: REALTIME_WORLD.playerAirlineId,
      nextBoundaryMinute: 485,
      aircraftTypes: [NB_REAL_TYPE],
      fleet: [
        {
          id: tailId,
          ownerAirlineId: REALTIME_WORLD.playerAirlineId,
          typeId: NB_REAL_TYPE.id,
          maintenanceBaseId: HKG.id,
          currentAirportId: HKG.id,
          lifecycle: 'active',
          purchasePriceCents: NB_REAL_TYPE.purchasePriceCents,
          accumulatedDepreciationCents: '0',
          purchasedAtMinute: 0,
          groundOccupancyUntilMinute: 485,
          retirementEffectiveMinute: null,
          ageWeeks: 0,
          inFlightOccurrenceId: occId,
          configuredSeats: 180,
          activeRevision: null,
          pendingRevisions: [],
          earliestUnfrozenTransitionMinute: 600,
          nextOccurrences: [],
          operationalState: 'in_flight',
          pendingTransition: {
            trigger: 'base_touchdown',
            queuedAtMinute: 480,
            action: { kind: 'ferry_recall_to_base' },
          },
        },
      ],
    });

    const clockSpy = vi.spyOn(apiClient, 'setWorldClock').mockImplementation((_wid, req) =>
      Promise.resolve({
        worldId: REALTIME_WORLD.worldId,
        stateVersion: 5,
        simMinute: 485,
        paused: req.paused ?? false,
        speed: req.speed ?? 1,
        checkpointFlushed: req.paused === true,
      }),
    );
    const submitSpy = vi.spyOn(apiClient, 'submitCommandBatch').mockResolvedValue({
      stateVersion: 6,
      planQueueRevision: 0,
      batchId: asBatchId('batch-cancel-pt'),
      queueOrder: 0,
      planRevision: 1,
      status: 'APPLIED',
      expectedVersion: 5,
      deduplicated: false,
    });

    const inFlightView: RealtimeFlightOccurrenceView = {
      occurrenceId: occId,
      airlineId: REALTIME_WORLD.playerAirlineId,
      airlineName: REALTIME_WORLD.player.name,
      relationship: 'own',
      aircraftId: tailId,
      aircraftTypeId: NB_REAL_TYPE.id,
      serviceId: asServiceId('SVC_1'),
      originId: TPE.id,
      destinationId: HKG.id,
      departureMinute: 420,
      arrivalMinute: 530,
      capacity: 180,
      isFerry: false,
      status: 'airborne',
    };
    const pendingTailView: RealtimeTailStateView = {
      aircraftId: tailId,
      typeId: NB_REAL_TYPE.id,
      maintenanceBaseId: HKG.id,
      currentAirportId: TPE.id,
      groundOccupancyUntilMinute: 420,
      operationalState: 'in_flight',
      inFlightOccurrenceId: occId,
      pendingTransition: {
        trigger: 'base_touchdown',
        queuedAtMinute: 480,
        action: { kind: 'ferry_recall_to_base' },
      },
    };

    useRealtimeStore.getState().applySnapshotEvent(
      {
        kind: 'snapshot',
        worldId: REALTIME_WORLD.worldId,
        stateVersion: 5,
        simMinute: 485,
        paused: true,
        speed: 1,
        playerHud: {
          cashCents: '18500000000',
          equityCents: '23700000000',
          rolling7dProfitCents: '42500000',
          fleetCount: 3,
          activeServiceCount: 2,
          operatingBaseIds: [HKG.id],
          pendingTransitionCount: 1,
          pausedForBankruptcy: false,
        },
        tailStates: [pendingTailView],
        activeFlights: [inFlightView],
      },
      1_000,
    );

    const onJumpToScreen = vi.fn();
    const { qc, i18n } = await makeTestEnv('en');
    render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <GameHUD
            world={REALTIME_WORLD}
            planProjection={null}
            locale="en"
            activeScreen="map"
            advanceController={ADVANCE_CONTROLLER_STUB}
            saveStatusBadge={null}
            isExiting={false}
            onOpenQueuedPlans={() => undefined}
            onOpenSaveLoad={() => undefined}
            onOpenScreen={onJumpToScreen}
          />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    // Realtime HUD replaces Queued Plans & Advance 1 Week with live clock + speed bar + Transitions pill
    expect(screen.getByTestId('game-hud').getAttribute('data-clock-mode')).toBe('realtime');
    expect(screen.queryByTestId('hud-queued-plans-btn')).toBeNull();
    expect(screen.queryByTestId('advance-week-btn')).toBeNull();

    // 24h UTC clock -> 12h UTC -> 12h Home Base Local (HKG = UTC+8: 08:05 UTC -> 4:05 PM HKG)
    await waitFor(() => {
      expect(screen.getByTestId('hud-clock-tz-toggle').textContent).toBe('UTC');
    });
    expect(screen.getByTestId('hud-utc-clock').textContent).toBe('Mon 08:05');

    act(() => {
      useAppStore.getState().setTimeFormat('12h');
    });
    expect(screen.getByTestId('hud-utc-clock').textContent).toBe('Mon 8:05 AM');

    fireEvent.click(screen.getByTestId('hud-clock-tz-toggle'));
    await waitFor(() => {
      expect(screen.getByTestId('hud-clock-tz-toggle').textContent).toBe('HKG');
    });
    expect(screen.getByTestId('hud-utc-clock').textContent).toBe('Mon 4:05 PM');

    // Rolling 7d profit & owned-only fleet count (no +planned suffix)
    expect(screen.getByTestId('hud-rolling-7d-profit').textContent).toContain('$425,000.00');
    expect(screen.getByTestId('hud-fleet-count').textContent).toBe('3');

    // Speed controls: 16x unpauses at speed 16, toggle pauses
    fireEvent.click(screen.getByTestId('hud-speed-btn-16'));
    await waitFor(() => {
      expect(clockSpy).toHaveBeenCalledWith(REALTIME_WORLD.worldId, { paused: false, speed: 16 });
    });
    expect(screen.getByTestId('hud-speed-controls').getAttribute('data-paused')).toBe('false');
    expect(screen.getByTestId('hud-speed-controls').getAttribute('data-speed')).toBe('16');

    fireEvent.click(screen.getByTestId('hud-clock-toggle-btn'));
    await waitFor(() => {
      expect(clockSpy).toHaveBeenCalledWith(REALTIME_WORLD.worldId, { paused: true });
    });

    // Transitions (1) pill opens popover with In Flight TPE -> HKG badge & inline Cancel
    const transitionsBtn = screen.getByTestId('hud-transitions-btn');
    expect(screen.getByTestId('hud-transitions-count').textContent).toBe('1');
    fireEvent.click(transitionsBtn);

    const popover = screen.getByTestId('hud-transitions-popover');
    expect(popover.textContent).toContain('AC_0001');
    expect(popover.textContent).toContain('In Flight TPE → HKG');

    fireEvent.click(screen.getByTestId(`hud-cancel-transition-${tailId}`));
    await waitFor(() => {
      expect(submitSpy).toHaveBeenCalledTimes(1);
    });
    const cancelArg = submitSpy.mock.calls[0]?.[1];
    const cancelBatch = cancelArg && 'batch' in cancelArg ? cancelArg.batch : cancelArg;
    expect(cancelBatch?.commands[0]?.airlineId).toBe(REALTIME_WORLD.playerAirlineId);
    expect(cancelBatch?.commands[0]?.command).toEqual({
      kind: 'CancelPendingTailTransition',
      aircraftId: tailId,
    });

    // Bilingual zh-CN check on HUD labels
    await act(async () => {
      await i18n.changeLanguage('zh-CN');
    });
    expect(screen.getByTestId('hud-transitions-btn').textContent).toContain('待切换');
  });

  it('guards global Space pause/play shortcut against inputs, interactive controls, key repeat, and system modals', () => {
    const onTogglePause = vi.fn();

    function ShortcutHarness({ hasSystemModalOpen }: { readonly hasSystemModalOpen: boolean }) {
      useGlobalGameShortcuts({
        enabled: true,
        hasOpenModal: hasSystemModalOpen,
        hasSystemModalOpen,
        isRealtimeWorld: true,
        activeScreen: 'routes',
        onBackToMap: () => undefined,
        onToggleRealtimePause: onTogglePause,
      });
      return (
        <div>
          <input data-testid="test-input" type="text" />
          <textarea data-testid="test-textarea" />
          <select data-testid="test-select">
            <option value="a">A</option>
          </select>
          <button data-testid="test-button" type="button">
            Action
          </button>
          <div data-testid="test-contenteditable" contentEditable="true" />
          <div data-testid="test-combobox" role="combobox" tabIndex={0} />
        </div>
      );
    }

    const { rerender } = render(<ShortcutHarness hasSystemModalOpen={false} />);

    // 1. Plain Space on document.body toggles pause
    fireEvent.keyDown(document.body, { code: 'Space', key: ' ' });
    expect(onTogglePause).toHaveBeenCalledTimes(1);

    // 2. Repeated keydown while holding Space does NOT re-toggle
    fireEvent.keyDown(document.body, { code: 'Space', key: ' ', repeat: true });
    expect(onTogglePause).toHaveBeenCalledTimes(1);

    // 3. Focused form inputs, buttons, contenteditable, and ARIA comboboxes NEVER toggle pause
    for (const tid of [
      'test-input',
      'test-textarea',
      'test-select',
      'test-button',
      'test-contenteditable',
      'test-combobox',
    ]) {
      const el = screen.getByTestId(tid);
      fireEvent.keyDown(el, { code: 'Space', key: ' ' });
    }
    expect(onTogglePause).toHaveBeenCalledTimes(1);

    // 4. System/confirmation modal open blocks Space pause toggle
    rerender(<ShortcutHarness hasSystemModalOpen />);
    fireEvent.keyDown(document.body, { code: 'Space', key: ' ' });
    expect(onTogglePause).toHaveBeenCalledTimes(1);
  });

  it('interpolates displaySimMinute monotonically and cancels requestAnimationFrame immediately on Pause or full-screen workspace cover', async () => {
    // 1. Pure monotonic interpolation math (`ADR 0015 §2.3`)
    expect(
      computeInterpolatedSimMinute(
        { anchorSimMinute: 600, anchorPerfMs: 1_000, paused: true, speed: 32 },
        1_200,
      ),
    ).toBe(600);

    // 16x = 240 sim-min/s -> +100 ms = +24 sim-minutes
    const at100ms = computeInterpolatedSimMinute(
      { anchorSimMinute: 600, anchorPerfMs: 1_000, paused: false, speed: 16 },
      1_100,
    );
    expect(at100ms).toBeCloseTo(624, 5);

    // Clamped at 250 ms ceiling (+60 sim-minutes max at 16x even if 800 ms elapsed without tick)
    const clampedCeiling = computeInterpolatedSimMinute(
      { anchorSimMinute: 600, anchorPerfMs: 1_000, paused: false, speed: 16 },
      1_800,
    );
    expect(clampedCeiling).toBeCloseTo(660, 5);

    // Monotonic non-backward clamp if a slightly delayed tick arrives behind extrapolated displaySimMinute
    const nonBackward = computeInterpolatedSimMinute(
      { anchorSimMinute: 620, anchorPerfMs: 1_110, paused: false, speed: 16 },
      1_110,
      624,
    );
    expect(nonBackward).toBe(624);

    // Explicit save/load rewind (anchor jumps substantially backward) resets cleanly
    const rewound = computeInterpolatedSimMinute(
      { anchorSimMinute: 120, anchorPerfMs: 2_000, paused: false, speed: 16 },
      2_000,
      624,
    );
    expect(rewound).toBe(120);

    // 2. Strict zero-idle-frame rAF lifecycle on WorldMapScreen when paused or suspended
    let nextRafId = 1;
    const activeRafCallbacks = new Map<number, FrameRequestCallback>();
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      const id = nextRafId;
      nextRafId += 1;
      activeRafCallbacks.set(id, cb);
      return id;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id: number) => {
      activeRafCallbacks.delete(id);
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(((contextId: string) => {
      if (contextId === 'webgl2') {
        return {
          getExtension: () => ({ loseContext: () => undefined }),
        } as unknown as WebGL2RenderingContext;
      }
      return null;
    }) as typeof HTMLCanvasElement.prototype.getContext);

    vi.spyOn(apiClient, 'listAirports').mockResolvedValue({
      stateVersion: 5,
      catalogId: REALTIME_WORLD.catalogId,
      catalogVersion: REALTIME_WORLD.catalogVersion,
      total: 2,
      page: 1,
      pageSize: 5000,
      airports: [HKG, TPE],
    });
    vi.spyOn(apiClient, 'getFleet').mockResolvedValue({
      stateVersion: 5,
      airlineId: REALTIME_WORLD.playerAirlineId,
      nextBoundaryMinute: 500,
      aircraftTypes: [NB_REAL_TYPE],
      fleet: [],
    });
    vi.spyOn(apiClient, 'listRoutePairs').mockResolvedValue({
      stateVersion: 5,
      planQueueRevision: 0,
      pairs: [],
    });

    const realtimeCalls: number[] = [];
    const fakeAdapter: MapRendererAdapter = {
      id: 'mock-rt4',
      supportsGlobe: true,
      mount: () => undefined,
      update: () => undefined,
      setRealtimeFlights: (_flights, simMinute) => {
        realtimeCalls.push(simMinute);
      },
      setProjection: () => undefined,
      setCamera: () => undefined,
      getCamera: () => ({ centerLon: 114, centerLat: 22, zoom: 3, bearing: 0, pitch: 0 }),
      zoomBy: () => undefined,
      focusPoint: () => undefined,
      getTelemetry: (): MapRuntimeTelemetry => ({
        webgl2Supported: true,
        workerLoaded: true,
        workerUrl: '/mock-worker.mjs',
        styleLoaded: true,
        projection: 'globe',
        interleaved: true,
        webglAntialiasActual: true,
        webglRenderer: 'Mock GPU',
        airportCount: 2,
        routeCount: 0,
        routeSegmentCount: 0,
        activeFlightCount: 1,
        domAirportMarkerCount: 0,
        frameCount: realtimeCalls.length,
        updateCount: 1,
        isMapIdle: true,
        lastFrameMs: 1,
        avgFrameMs: 1,
        p50FrameMs: 1,
        p95FrameMs: 1,
        iconOrientationMode: 'billboard-projected',
        errors: [],
      }),
      measureCardinalProbes: () => [],
      resetFrameStats: () => undefined,
      destroy: () => undefined,
    };

    const tailId = asAircraftId('AC_0001');
    const occId = asOccurrenceId('OCC_FLY_1');
    useRealtimeStore.getState().applySnapshotEvent(
      {
        kind: 'snapshot',
        worldId: REALTIME_WORLD.worldId,
        stateVersion: 5,
        simMinute: 500,
        paused: true,
        speed: 16,
        playerHud: {
          cashCents: '18500000000',
          equityCents: '23700000000',
          rolling7dProfitCents: '0',
          fleetCount: 1,
          activeServiceCount: 1,
          operatingBaseIds: [HKG.id],
          pendingTransitionCount: 0,
          pausedForBankruptcy: false,
        },
        tailStates: [],
        activeFlights: [
          {
            occurrenceId: occId,
            airlineId: REALTIME_WORLD.playerAirlineId,
            airlineName: REALTIME_WORLD.player.name,
            relationship: 'own',
            aircraftId: tailId,
            aircraftTypeId: NB_REAL_TYPE.id,
            serviceId: asServiceId('SVC_1'),
            originId: HKG.id,
            destinationId: TPE.id,
            departureMinute: 480,
            arrivalMinute: 590,
            capacity: 180,
            isFerry: false,
            status: 'airborne',
          },
        ],
      },
      1_000,
    );

    const { qc, i18n } = await makeTestEnv('en');
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <WorldMapScreen
            world={REALTIME_WORLD}
            locale="en"
            suspended={false}
            adapterFactory={() => fakeAdapter}
          />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    // MapReplayScrubber toggle is hidden on `'realtime'` worlds, and 0 rAF loops are active while paused!
    expect(screen.queryByTestId('map-replay-toggle-btn')).toBeNull();
    expect(screen.queryByTestId('map-replay-scrubber')).toBeNull();
    expect(activeRafCallbacks.size).toBe(0);

    // Unpause -> rAF loop activates and drives smooth interpolated `setRealtimeFlights`
    act(() => {
      useRealtimeStore.getState().applyClockResponse(
        {
          worldId: REALTIME_WORLD.worldId,
          stateVersion: 5,
          simMinute: 500,
          paused: false,
          speed: 16,
          checkpointFlushed: false,
        },
        1_000,
      );
    });
    expect(activeRafCallbacks.size).toBe(1);

    const firstCb = [...activeRafCallbacks.values()][0];
    act(() => {
      activeRafCallbacks.clear();
      firstCb?.(1_050);
    });
    expect(realtimeCalls[realtimeCalls.length - 1]).toBeGreaterThan(500);
    expect(activeRafCallbacks.size).toBe(1);

    // Covering map with an opaque full-screen workspace (`suspended={true}`) cancels rAF immediately!
    rerender(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <WorldMapScreen
            world={REALTIME_WORLD}
            locale="en"
            suspended
            adapterFactory={() => fakeAdapter}
          />
        </I18nextProvider>
      </QueryClientProvider>,
    );
    expect(activeRafCallbacks.size).toBe(0);

    // Uncovering resumes rAF, and pausing cancels rAF immediately (strict 0 idle frames)!
    rerender(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <WorldMapScreen
            world={REALTIME_WORLD}
            locale="en"
            suspended={false}
            adapterFactory={() => fakeAdapter}
          />
        </I18nextProvider>
      </QueryClientProvider>,
    );
    expect(activeRafCallbacks.size).toBe(1);

    act(() => {
      useRealtimeStore.getState().applyClockResponse(
        {
          worldId: REALTIME_WORLD.worldId,
          stateVersion: 5,
          simMinute: 515,
          paused: true,
          speed: 16,
          checkpointFlushed: true,
        },
        1_100,
      );
    });
    expect(activeRafCallbacks.size).toBe(0);
  });

  it('renders FleetScreen live operationalState badges, RecallAircraftToBase, CancelPendingTailTransition, post-landing CabinConfiguratorModal staging, and preserves typed input across 32x SSE ticks', async () => {
    const idleTailId = asAircraftId('AC_IDLE');
    const outstationTailId = asAircraftId('AC_OUT');
    const airborneTailId = asAircraftId('AC_FLY');
    const flyOccId = asOccurrenceId('OCC_FLY_HKG_TPE');

    const makeFleetTail = (
      id: ReturnType<typeof asAircraftId>,
      overrides: Partial<OwnAircraftView>,
    ): OwnAircraftView => ({
      id,
      ownerAirlineId: REALTIME_WORLD.playerAirlineId,
      typeId: NB_REAL_TYPE.id,
      maintenanceBaseId: HKG.id,
      currentAirportId: HKG.id,
      lifecycle: 'active',
      purchasePriceCents: NB_REAL_TYPE.purchasePriceCents,
      accumulatedDepreciationCents: '0',
      purchasedAtMinute: 0,
      groundOccupancyUntilMinute: 485,
      retirementEffectiveMinute: null,
      ageWeeks: 0,
      inFlightOccurrenceId: null,
      configuredSeats: 180,
      cabinConfig: {
        sections: [{ seatClassId: 'standard_economy', seats: 180, abreast: 6 }],
      },
      activeRevision: null,
      pendingRevisions: [],
      earliestUnfrozenTransitionMinute: 485,
      nextOccurrences: [],
      ...overrides,
    });

    const fleetRows: OwnAircraftView[] = [
      makeFleetTail(idleTailId, {
        operationalState: 'idle_at_base',
      }),
      makeFleetTail(outstationTailId, {
        currentAirportId: TPE.id,
        operationalState: 'turnaround_outstation',
        groundOccupancyUntilMinute: 520,
        pendingTransition: {
          trigger: 'base_touchdown',
          queuedAtMinute: 480,
          action: { kind: 'unassign_and_followup', sellAircraft: true },
        },
      }),
      makeFleetTail(airborneTailId, {
        inFlightOccurrenceId: flyOccId,
        operationalState: 'in_flight',
        activeRevision: {
          revisionId: 'REV_ACTIVE_1' as NonNullable<OwnAircraftView['activeRevision']>['revisionId'],
          effectiveFromMinute: 0,
          rotations: [
            {
              rotationId: asRotationId('ROT_1'),
              aircraft: { aircraftId: airborneTailId },
              departureMinuteOfWeek: 450,
              legs: [
                { legId: 'l1', serviceId: asServiceId('SVC_1'), dwellAfterArrivalMinutes: 45 },
                { legId: 'l2', serviceId: asServiceId('SVC_2'), dwellAfterArrivalMinutes: 45 },
              ],
            },
          ],
        },
      }),
    ];

    vi.spyOn(apiClient, 'listAirports').mockResolvedValue({
      stateVersion: 5,
      catalogId: REALTIME_WORLD.catalogId,
      catalogVersion: REALTIME_WORLD.catalogVersion,
      total: 2,
      page: 1,
      pageSize: 5000,
      airports: [HKG, TPE],
    });
    vi.spyOn(apiClient, 'getFleet').mockResolvedValue({
      stateVersion: 5,
      airlineId: REALTIME_WORLD.playerAirlineId,
      nextBoundaryMinute: 485,
      aircraftTypes: [NB_REAL_TYPE],
      fleet: fleetRows,
    });
    vi.spyOn(apiClient, 'listRoutes').mockResolvedValue({
      stateVersion: 5,
      scope: 'own',
      total: 0,
      page: 1,
      pageSize: 200,
      services: [],
      throughServices: [],
      occurrences: [],
      flightLines: [],
    });

    const submitSpy = vi.spyOn(apiClient, 'submitCommandBatch').mockResolvedValue({
      stateVersion: 6,
      planQueueRevision: 0,
      batchId: asBatchId('batch-live-fleet'),
      queueOrder: 0,
      planRevision: 1,
      status: 'APPLIED',
      expectedVersion: 5,
      deduplicated: false,
      stagedTransitions: [],
    });

    const tailStatesSnapshot: RealtimeTailStateView[] = [
      {
        aircraftId: idleTailId,
        typeId: NB_REAL_TYPE.id,
        maintenanceBaseId: HKG.id,
        currentAirportId: HKG.id,
        groundOccupancyUntilMinute: 485,
        operationalState: 'idle_at_base',
        inFlightOccurrenceId: null,
        pendingTransition: null,
      },
      {
        aircraftId: outstationTailId,
        typeId: NB_REAL_TYPE.id,
        maintenanceBaseId: HKG.id,
        currentAirportId: TPE.id,
        groundOccupancyUntilMinute: 520,
        operationalState: 'turnaround_outstation',
        inFlightOccurrenceId: null,
        pendingTransition: {
          trigger: 'base_touchdown',
          queuedAtMinute: 480,
          action: { kind: 'unassign_and_followup', sellAircraft: true },
        },
      },
      {
        aircraftId: airborneTailId,
        typeId: NB_REAL_TYPE.id,
        maintenanceBaseId: HKG.id,
        currentAirportId: HKG.id,
        groundOccupancyUntilMinute: 450,
        operationalState: 'in_flight',
        inFlightOccurrenceId: flyOccId,
        pendingTransition: null,
      },
    ];
    const activeFlightsSnapshot: RealtimeFlightOccurrenceView[] = [
      {
        occurrenceId: flyOccId,
        airlineId: REALTIME_WORLD.playerAirlineId,
        airlineName: REALTIME_WORLD.player.name,
        relationship: 'own',
        aircraftId: airborneTailId,
        aircraftTypeId: NB_REAL_TYPE.id,
        serviceId: asServiceId('SVC_1'),
        originId: HKG.id,
        destinationId: TPE.id,
        departureMinute: 450,
        arrivalMinute: 560,
        capacity: 180,
        isFerry: false,
        status: 'airborne',
      },
    ];

    useRealtimeStore.getState().applySnapshotEvent(
      {
        kind: 'snapshot',
        worldId: REALTIME_WORLD.worldId,
        stateVersion: 5,
        simMinute: 485,
        paused: false,
        speed: 32,
        playerHud: {
          cashCents: '18500000000',
          equityCents: '23700000000',
          rolling7dProfitCents: '0',
          fleetCount: 3,
          activeServiceCount: 2,
          operatingBaseIds: [HKG.id],
          pendingTransitionCount: 1,
          pausedForBankruptcy: false,
        },
        tailStates: tailStatesSnapshot,
        activeFlights: activeFlightsSnapshot,
      },
      1_000,
    );

    const { qc, i18n } = await makeTestEnv('en');
    render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <FleetScreen world={REALTIME_WORLD} locale="en" mode="fleet" />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    // 1. Verify all 3 live operationalState badges + pendingTransition card
    await waitFor(() => {
      expect(screen.getByTestId(`tail-op-state-${idleTailId}`)).toBeTruthy();
    });
    expect(screen.getByTestId(`tail-op-state-${idleTailId}`).textContent).toContain('Idle at Base');
    expect(screen.getByTestId(`tail-op-state-${outstationTailId}`).textContent).toContain(
      'At Outstation TPE',
    );
    expect(screen.getByTestId(`tail-op-state-${airborneTailId}`).textContent).toContain(
      'In Flight HKG → TPE',
    );
    expect(screen.getByTestId(`tail-pending-transition-${outstationTailId}`).textContent).toContain(
      'Sell aircraft',
    );
    expect(screen.getByTestId(`tail-pending-transition-${outstationTailId}`).textContent).toContain(
      'upon return to base HKG',
    );

    // 2. RecallAircraftToBase on airborne tail & CancelPendingTailTransition on outstation tail
    fireEvent.click(screen.getByTestId(`recall-to-base-btn-${airborneTailId}`));
    await waitFor(() => {
      expect(submitSpy).toHaveBeenCalledTimes(1);
    });
    const recallArg = submitSpy.mock.calls[0]?.[1];
    const recallBatch = recallArg && 'batch' in recallArg ? recallArg.batch : recallArg;
    expect(recallBatch?.commands[0]?.airlineId).toBe(REALTIME_WORLD.playerAirlineId);
    expect(recallBatch?.commands[0]?.command).toEqual({
      kind: 'RecallAircraftToBase',
      aircraftId: airborneTailId,
    });

    fireEvent.click(screen.getByTestId(`cancel-transition-btn-${outstationTailId}`));
    await waitFor(() => {
      expect(submitSpy).toHaveBeenCalledTimes(2);
    });
    const cancelArg = submitSpy.mock.calls[1]?.[1];
    const cancelBatch = cancelArg && 'batch' in cancelArg ? cancelArg.batch : cancelArg;
    expect(cancelBatch?.commands[0]?.airlineId).toBe(REALTIME_WORLD.playerAirlineId);
    expect(cancelBatch?.commands[0]?.command).toEqual({
      kind: 'CancelPendingTailTransition',
      aircraftId: outstationTailId,
    });

    // 3. Open CabinConfiguratorModal on the airborne tail -> enabled with amber post-landing staging banner!
    fireEvent.click(screen.getByTestId(`configure-cabin-${airborneTailId}`));
    await waitFor(() => {
      expect(screen.getByTestId('cabin-configurator-modal')).toBeTruthy();
    });
    expect(screen.getByTestId('cabin-realtime-staging-banner').textContent).toContain(
      'return to base HKG',
    );
    expect(screen.getByTestId('cabin-submit-btn').textContent).toContain(
      'Stage Refit on Base Return',
    );
    expect(screen.queryByTestId('cabin-submit-disabled-reason')).toBeNull();

    // 4. High-frequency 32x SSE tick render isolation: typing into Economy seats input is NOT reset across 10 rapid ticks!
    const econInput = screen.getByTestId<HTMLInputElement>('cabin-seats-economy');
    fireEvent.change(econInput, { target: { value: '150' } });
    expect(econInput.value).toBe('150');

    act(() => {
      for (let tickIdx = 1; tickIdx <= 10; tickIdx += 1) {
        useRealtimeStore.getState().applyTickEvent(
          {
            kind: 'tick',
            worldId: REALTIME_WORLD.worldId,
            stateVersion: 5 + tickIdx,
            simMinute: 485 + tickIdx * 5,
            paused: false,
            speed: 32,
            ticksAdvanced: 1,
            playerHud: {
              cashCents: '18500000000',
              equityCents: '23700000000',
              rolling7dProfitCents: '0',
              fleetCount: 3,
              activeServiceCount: 2,
              operatingBaseIds: [HKG.id],
              pendingTransitionCount: 1,
              pausedForBankruptcy: false,
            },
            tailStates: tailStatesSnapshot,
            tailStatesChanged: [],
            activeFlights: activeFlightsSnapshot,
            departedFlights: [],
            landedOccurrenceIds: [],
            landedFlights: [],
            invalidatedScopes: [],
            alerts: [],
          },
          1_000 + tickIdx * 100,
        );
      }
    });

    expect(screen.getByTestId<HTMLInputElement>('cabin-seats-economy').value).toBe('150');
    expect(screen.getByTestId<HTMLButtonElement>('cabin-submit-btn').disabled).toBe(false);

    // Submitting stages ReconfigureAircraftCabin directly via POST /commands
    fireEvent.click(screen.getByTestId('cabin-submit-btn'));
    await waitFor(() => {
      expect(submitSpy).toHaveBeenCalledTimes(3);
    });
    const refitArg = submitSpy.mock.calls[2]?.[1];
    const refitBatch = refitArg && 'batch' in refitArg ? refitArg.batch : refitArg;
    expect(refitBatch?.commands[0]?.command.kind).toBe('ReconfigureAircraftCabin');
  });

  it('allows CabinConfiguratorModal standalone staging for airborne/outstation tails in realtime while keeping weekly lockouts intact', async () => {
    const airborneAc: OwnAircraftView = {
      id: asAircraftId('AC_STAGE_1'),
      ownerAirlineId: REALTIME_WORLD.playerAirlineId,
      typeId: NB_REAL_TYPE.id,
      maintenanceBaseId: HKG.id,
      currentAirportId: TPE.id,
      lifecycle: 'active',
      purchasePriceCents: NB_REAL_TYPE.purchasePriceCents,
      accumulatedDepreciationCents: '0',
      purchasedAtMinute: 0,
      groundOccupancyUntilMinute: 485,
      retirementEffectiveMinute: null,
      ageWeeks: 0,
      inFlightOccurrenceId: asOccurrenceId('OCC_1'),
      configuredSeats: 180,
      activeRevision: null,
      pendingRevisions: [],
      earliestUnfrozenTransitionMinute: 600,
      nextOccurrences: [],
      operationalState: 'in_flight',
    };

    const { i18n } = await makeTestEnv('en');
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <CabinConfiguratorModal
          aircraft={airborneAc}
          aircraftType={NB_REAL_TYPE}
          availableCashCents="18500000000"
          nextBoundaryMinute={10_080}
          locale="en"
          isSubmitting={false}
          clockMode="weekly"
          onClose={() => undefined}
          onSubmit={onSubmit}
        />
      </I18nextProvider>,
    );

    // Weekly mode blocks airborne cabin refit
    fireEvent.change(screen.getByTestId('cabin-seats-economy'), { target: { value: '156' } });
    expect(screen.getByTestId<HTMLButtonElement>('cabin-submit-btn').disabled).toBe(true);
    expect(screen.getByTestId('cabin-submit-disabled-reason')).toBeTruthy();

    // Realtime mode unlocks post-landing staging on the exact same airborne aircraft
    rerender(
      <I18nextProvider i18n={i18n}>
        <CabinConfiguratorModal
          aircraft={airborneAc}
          aircraftType={NB_REAL_TYPE}
          availableCashCents="18500000000"
          nextBoundaryMinute={490}
          locale="en"
          isSubmitting={false}
          clockMode="realtime"
          tailOperationalState="in_flight"
          stagingNotice="Applies upon return to base HKG after landing at TPE."
          onClose={() => undefined}
          onSubmit={onSubmit}
        />
      </I18nextProvider>,
    );

    expect(screen.getByTestId('cabin-realtime-staging-banner').textContent).toContain(
      'Applies upon return to base HKG',
    );
    expect(screen.getByTestId<HTMLButtonElement>('cabin-submit-btn').disabled).toBe(false);

    // RT-4b: `turnaround_at_base` applies immediately (no staging banner!) and keeps schedule intact
    rerender(
      <I18nextProvider i18n={i18n}>
        <CabinConfiguratorModal
          aircraft={{ ...airborneAc, inFlightOccurrenceId: null, currentAirportId: HKG.id }}
          aircraftType={NB_REAL_TYPE}
          availableCashCents="18500000000"
          nextBoundaryMinute={490}
          locale="en"
          isSubmitting={false}
          clockMode="realtime"
          tailOperationalState="turnaround_at_base"
          stagingNotice="Applies automatically upon return to base HKG while keeping the current schedule"
          onClose={() => undefined}
          onSubmit={onSubmit}
        />
      </I18nextProvider>,
    );
    expect(screen.queryByTestId('cabin-realtime-staging-banner')).toBeNull();
    expect(screen.getByTestId<HTMLButtonElement>('cabin-submit-btn').disabled).toBe(false);

    // RT-4b: Impossible scheduled leg distance blocks save with inline warning naming the leg!
    rerender(
      <I18nextProvider i18n={i18n}>
        <CabinConfiguratorModal
          aircraft={{ ...airborneAc, inFlightOccurrenceId: null, currentAirportId: HKG.id }}
          aircraftType={NB_REAL_TYPE}
          scheduledLegs={[
            {
              origin: HKG,
              destination: TPE,
              distanceMeters: 25_000_000, // far exceeds A320neo envelope
              maxBoardedPassengers: null,
            },
          ]}
          availableCashCents="18500000000"
          nextBoundaryMinute={490}
          locale="en"
          isSubmitting={false}
          clockMode="realtime"
          tailOperationalState="idle_at_base"
          onClose={() => undefined}
          onSubmit={onSubmit}
        />
      </I18nextProvider>,
    );
    expect(screen.getByTestId<HTMLButtonElement>('cabin-submit-btn').disabled).toBe(true);
    expect(screen.getByTestId('cabin-submit-disabled-reason').textContent).toContain('HKG → TPE');
  });
});
