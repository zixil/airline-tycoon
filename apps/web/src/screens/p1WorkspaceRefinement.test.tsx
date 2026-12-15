// @vitest-environment jsdom
import {
  asAircraftId,
  asAircraftTypeId,
  asAirlineId,
  asAirportId,
  asBatchId,
  asCatalogId,
  asOccurrenceId,
  asRevisionId,
  asRotationId,
  asServiceId,
  asWorldId,
  type AircraftTypeFixture,
  type GetReportsResponse,
  type OwnAircraftView,
  type RotationTemplate,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as apiClient from '../api/client.js';
import { AircraftMarketPicker } from '../components/AircraftMarketPicker.js';
import { FloatingToolbar } from '../components/FloatingToolbar.js';
import {
  formatBpsPercent,
  formatDecimalCentsString,
  formatUnitRateFixed,
} from '../i18n/format.js';
import { createWebI18n } from '../i18n/index.js';
import { useAppStore } from '../state/useAppStore.js';
import { OverviewScreen } from './OverviewScreen.js';
import {
  computeAircraftScheduledUtilization,
  computeGanttLayout,
  nudgeLocalTime,
} from './scheduleHelpers.js';
import { SettingsScreen } from './SettingsScreen.js';
import {
  classifyLedgerOperatingExpenses,
  computeProfitWeekOverWeekDelta,
  evaluateAircraftOperationalEligibility,
  getLatestOwnServiceTraffic,
  validatePartnerLimitInput,
} from './workspaceMetrics.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useAppStore.setState({
    activeWorldId: null,
    activeScreen: 'map',
    isSwitchingWorld: false,
    lastError: null,
  });
});

function makeWorldSummary(overrides: Partial<WorldSummaryResponse> = {}): WorldSummaryResponse {
  return {
    worldId: asWorldId('w-p1-test'),
    ownerId: 'owner-1',
    name: 'P1 Workspace Test',
    seed: 'p1-seed',
    catalogId: asCatalogId('cat-mvp-100-synthetic-v1'),
    catalogVersion: '1.0.0',
    rulesVersion: '0.3.4-m1d',
    stateVersion: 3,
    planQueueRevision: 0,
    simMinute: 20_160,
    eventCursor: '20160:30:0',
    status: 'READY',
    pausedForBankruptcy: false,
    autosaveEnabled: true,
    lastManualSaveVersion: 3,
    latestSave: null,
    settings: {
      maxPartnersPerAirline: 3,
      effectivePartnerCap: 3,
      baseEstablishmentCostCents: '1500000000',
      extraBaseWeeklyOverheadCents: '250000',
    },
    playerAirlineId: asAirlineId('AIRLINE_PLAYER'),
    player: {
      id: asAirlineId('AIRLINE_PLAYER'),
      name: 'Horizon Air',
      homeAirportId: asAirportId('APT_WST'),
      operatingBaseIds: [asAirportId('APT_WST')],
      status: 'active',
      cashCents: '10000000000',
      equityCents: '10000000000',
      fleetCount: 1,
      activeServiceCount: 2,
      activeThroughServiceCount: 0,
      activePartnerCount: 1,
    },
    rivals: [
      {
        id: asAirlineId('AIRLINE_AI_1'),
        name: 'Summit Airlines',
        homeAirportId: asAirportId('APT_PAC'),
        operatingBaseIds: [asAirportId('APT_PAC')],
        status: 'active',
        fleetCount: 2,
        activeServiceCount: 4,
        activePartnerCount: 2,
      },
      {
        id: asAirlineId('AIRLINE_AI_2'),
        name: 'Coastal Express',
        homeAirportId: asAirportId('APT_EST'),
        operatingBaseIds: [asAirportId('APT_EST')],
        status: 'active',
        fleetCount: 2,
        activeServiceCount: 4,
        activePartnerCount: 1,
      },
      {
        id: asAirlineId('AIRLINE_AI_3'),
        name: 'Midland Jet',
        homeAirportId: asAirportId('APT_TXH'),
        operatingBaseIds: [asAirportId('APT_TXH')],
        status: 'active',
        fleetCount: 2,
        activeServiceCount: 4,
        activePartnerCount: 0,
      },
    ],
    partnerships: [],
    ownPartnershipOffers: [],
    pendingBaseChanges: [],
    recentBatches: [],
    ...overrides,
  };
}

const SAMPLE_TYPE_A: AircraftTypeFixture = {
  id: asAircraftTypeId('AC_NB_180'),
  modelCode: 'SYN-N180',
  manufacturer: 'AeroSynth',
  name: 'Narrowbody 180',
  economySeats: 180,
  rangeMeters: 6_100_000,
  cruiseKmh: 840,
  turnaroundMinutes: 40,
  fuelBurnKgPerKmMilli: 2650,
  fixedFuelKgMilli: 320_000,
  maintenanceCentsPerBlockHour: 185_000,
  crewCentsPerBlockHour: 135_000,
  purchasePriceCents: '5200000000',
  minRunwayLengthMeters: 2050,
};

const SAMPLE_TYPE_B: AircraftTypeFixture = {
  ...SAMPLE_TYPE_A,
  id: asAircraftTypeId('AC_WB_320'),
  modelCode: 'SYN-W320',
  name: 'Widebody 320',
  economySeats: 320,
  rangeMeters: 12_500_000,
  purchasePriceCents: '14000000000',
};

describe('P1-1 Timetable timezone projection, draft nudging & utilization', () => {
  it('shifts display segments uniformly by fixed base UTC offset without mixing zones and emits continuous 10,080m + maintenance + frozen + pending bars', () => {
    const rotations: RotationTemplate[] = [
      {
        rotationId: asRotationId('ROT_D1'),
        aircraft: { aircraftId: asAircraftId('AC_0001') },
        departureMinuteOfWeek: 960, // Mon 16:00 UTC = Mon 08:00 UTC-08:00
        legs: [
          { legId: 'L1', serviceId: asServiceId('SVC_WST_PAC'), dwellAfterArrivalMinutes: 45 },
          { legId: 'L2', serviceId: asServiceId('SVC_PAC_WST'), dwellAfterArrivalMinutes: 45 },
        ],
      },
    ];
    const blockMap = new Map<string, number>([
      ['SVC_WST_PAC', 120],
      ['SVC_PAC_WST', 120],
    ]);
    const labelMap = new Map<string, string>([
      ['SVC_WST_PAC', 'WST→PAC'],
      ['SVC_PAC_WST', 'PAC→WST'],
    ]);
    const destMap = new Map<string, string>([
      ['SVC_WST_PAC', 'APT_PAC'],
      ['SVC_PAC_WST', 'APT_WST'],
    ]);

    const utcLayout = computeGanttLayout({
      rotations,
      blockMinutesByServiceId: blockMap,
      labelByServiceId: labelMap,
      fallbackBlockMinutes: 90,
      minTurnaroundMinutes: 40,
      maintenanceBaseId: 'APT_WST',
      destinationByServiceId: destMap,
      displayOffsetMinutes: 0,
      throughLegServiceIds: new Set(['SVC_WST_PAC']),
      frozenOccurrences: [
        {
          id: 'OCC_FROZEN_1',
          rotationId: 'ROT_OLD',
          serviceId: 'SVC_WST_PAC',
          departureMinute: 10_080 + 2_400,
          arrivalMinute: 10_080 + 2_520,
          label: 'WST→PAC',
        },
      ],
    });

    const baseLocalLayout = computeGanttLayout({
      rotations,
      blockMinutesByServiceId: blockMap,
      labelByServiceId: labelMap,
      fallbackBlockMinutes: 90,
      minTurnaroundMinutes: 40,
      maintenanceBaseId: 'APT_WST',
      destinationByServiceId: destMap,
      displayOffsetMinutes: -480, // UTC-08:00 uniform base axis
      throughLegServiceIds: new Set(['SVC_WST_PAC']),
    });

    const utcFirstLeg = utcLayout.bars.find((b) => b.kind === 'leg' && b.legId === 'L1');
    const localFirstLeg = baseLocalLayout.bars.find((b) => b.kind === 'leg' && b.legId === 'L1');

    expect(utcFirstLeg?.startMinOfDay).toBe(960); // 16:00 UTC
    expect(localFirstLeg?.startMinOfDay).toBe(480); // 08:00 UTC-08:00
    expect(utcFirstLeg?.isThroughGroup).toBe(true);
    expect(utcLayout.continuousBars.some((b) => b.kind === 'maintenance')).toBe(true);
    expect(utcLayout.continuousBars.some((b) => b.kind === 'frozen')).toBe(true);
    expect(utcLayout.maintenanceReserveMinutes).toBeGreaterThan(0);
    expect(utcLayout.meetsMaintenanceRequirement).toBe(true);
    expect(utcLayout.totalBlockMinutes).toBe(240);
    expect(utcLayout.totalTurnaroundMinutes).toBe(90);

    const util = computeAircraftScheduledUtilization({
      rotations,
      blockMinutesByServiceId: blockMap,
      fallbackBlockMinutes: 90,
      minTurnaroundMinutes: 40,
    });
    expect(util.totalOccupiedMinutes).toBe(330);
    expect(util.utilizationBps).toBe(Math.round((330 * 10_000) / 10_080));
  });

  it('nudges draft local times by -60/-15/+15/+60 minutes cleanly across midnight without mutating authoritative state', () => {
    expect(nudgeLocalTime(8, 0, -15)).toEqual({ hour: 7, minute: 45, dayShift: 0 });
    expect(nudgeLocalTime(8, 0, 15)).toEqual({ hour: 8, minute: 15, dayShift: 0 });
    expect(nudgeLocalTime(8, 0, -60)).toEqual({ hour: 7, minute: 0, dayShift: 0 });
    expect(nudgeLocalTime(8, 0, 60)).toEqual({ hour: 9, minute: 0, dayShift: 0 });
    expect(nudgeLocalTime(0, 15, -60)).toEqual({ hour: 23, minute: 15, dayShift: -1 });
    expect(nudgeLocalTime(23, 45, 60)).toEqual({ hour: 0, minute: 45, dayShift: 1 });
  });
});

describe('P1-1 Route contribution, Finance expense separation & zero-denominator formatting', () => {
  it('returns empty service traffic before Week 1, extracts settled per-service contribution after Week 1, and renders — for zero denominators vs $0.00', () => {
    expect(getLatestOwnServiceTraffic([])).toEqual({ weekIndex: null, items: [] });

    const weeklyReports: GetReportsResponse['weeklyReports'] = [
      {
        week: 0,
        airlineId: asAirlineId('AIRLINE_PLAYER'),
        localPassengers: '800',
        throughPassengers: '100',
        transferPassengers: '50',
        localPassengerShareBps: 8421,
        throughPassengerShareBps: 1053,
        transferPassengerShareBps: 526,
        serviceTraffic: [
          {
            serviceId: asServiceId('SVC_WST_PAC'),
            airlineId: asAirlineId('AIRLINE_PLAYER'),
            originId: asAirportId('APT_WST'),
            destinationId: asAirportId('APT_PAC'),
            departures: 7,
            offeredSeats: '1260',
            boardedPassengers: '950',
            loadFactorBps: 7540,
            legRevenueCents: '14250000',
            legOperatingCostCents: '9250000',
            legContributionCents: '5000000',
          },
        ],
        metrics: {
          netProfitCents: '3500000',
          endingCashCents: '5150000000',
          ticketRevenueCents: '14250000',
          legOperatingCostCents: '9250000',
          weeklyOverheadCents: '500000',
          weeklyDepreciationCents: '1000000',
          operationalCostCents: '10750000',
          disposalGainOrLossCents: '0',
          operationalProfitCents: '3500000',
          loadFactorBps: 7540,
        },
      },
      {
        week: 1,
        airlineId: asAirlineId('AIRLINE_PLAYER'),
        localPassengers: '900',
        throughPassengers: '100',
        transferPassengers: '50',
        localPassengerShareBps: 8571,
        throughPassengerShareBps: 952,
        transferPassengerShareBps: 477,
        serviceTraffic: [
          {
            serviceId: asServiceId('SVC_WST_PAC'),
            airlineId: asAirlineId('AIRLINE_PLAYER'),
            originId: asAirportId('APT_WST'),
            destinationId: asAirportId('APT_PAC'),
            departures: 7,
            offeredSeats: '1260',
            boardedPassengers: '1050',
            loadFactorBps: 8333,
            legRevenueCents: '15750000',
            legOperatingCostCents: '9400000',
            legContributionCents: '6350000',
          },
        ],
        metrics: {
          netProfitCents: '4850000',
          endingCashCents: '5198500000',
          ticketRevenueCents: '15750000',
          legOperatingCostCents: '9400000',
          weeklyOverheadCents: '500000',
          weeklyDepreciationCents: '1000000',
          operationalCostCents: '10900000',
          disposalGainOrLossCents: '0',
          operationalProfitCents: '4850000',
          loadFactorBps: 8333,
        },
      },
    ];

    const latest = getLatestOwnServiceTraffic(weeklyReports);
    expect(latest.weekIndex).toBe(1);
    expect(latest.items[0]?.legContributionCents).toBe('6350000');

    const delta = computeProfitWeekOverWeekDelta(weeklyReports);
    expect(delta).toEqual({
      currentCents: 4_850_000n,
      previousCents: 3_500_000n,
      deltaCents: 1_350_000n,
    });

    // Zero-denominator KPIs must render "—" while literal zero money renders "$0.00"
    expect(formatBpsPercent(null, 'en')).toBe('—');
    expect(formatUnitRateFixed(null, 'en')).toBe('—');
    expect(formatDecimalCentsString('0', 'en')).toBe('$0.00');

    // Separate one-off base-establish:* and cabin-refit:* from recurring operating expenses
    const classified = classifyLedgerOperatingExpenses([
      {
        entryId: 'e1',
        version: 1,
        account: 'operating_expenses',
        debitCents: '1500000000',
        creditCents: '0',
        transactionId: 'tx1',
        settlementId: 'base-establish:AIRLINE_PLAYER:APT_PAC:cmd-1',
      },
      {
        entryId: 'e2',
        version: 1,
        account: 'operating_expenses',
        debitCents: '42000000',
        creditCents: '0',
        transactionId: 'tx2',
        settlementId: 'cabin-refit:AC_0001:cmd-2',
      },
      {
        entryId: 'e3',
        version: 2,
        account: 'operating_expenses',
        debitCents: '750000',
        creditCents: '0',
        transactionId: 'tx3',
        settlementId: 'week-overhead:0:AIRLINE_PLAYER',
      },
    ]);
    expect(classified.baseEstablishmentExpenseCents).toBe(1_500_000_000n);
    expect(classified.cabinRefitExpenseCents).toBe(42_000_000n);
    expect(classified.recurringOverheadAndOpsCents).toBe(750_000n);
  });

  it('evaluates aircraft operational sell/reconfigure eligibility reasons accurately', () => {
    const scheduledAc: OwnAircraftView = {
      id: asAircraftId('AC_0001'),
      ownerAirlineId: asAirlineId('AIRLINE_PLAYER'),
      typeId: asAircraftTypeId('AC_NB_180'),
      maintenanceBaseId: asAirportId('APT_WST'),
      currentAirportId: asAirportId('APT_WST'),
      lifecycle: 'active',
      purchasePriceCents: '5200000000',
      accumulatedDepreciationCents: '0',
      purchasedAtMinute: 0,
      groundOccupancyUntilMinute: 0,
      retirementEffectiveMinute: null,
      ageWeeks: 2,
      inFlightOccurrenceId: null,
      activeRevision: {
        revisionId: asRevisionId('rev-1'),
        effectiveFromMinute: 0,
        rotations: [
          {
            rotationId: asRotationId('ROT_1'),
            aircraft: { aircraftId: asAircraftId('AC_0001') },
            departureMinuteOfWeek: 480,
            legs: [{ legId: 'L1', serviceId: asServiceId('SVC_1'), dwellAfterArrivalMinutes: 45 }],
          },
        ],
      },
      pendingRevisions: [],
      earliestUnfrozenTransitionMinute: 20_160,
      nextOccurrences: [],
    };
    const eligScheduled = evaluateAircraftOperationalEligibility(scheduledAc, 10_080);
    expect(eligScheduled.sellBlocker).toBe('assigned_schedule');
    expect(eligScheduled.reconfigureBlocker).toBe('assigned_schedule');

    const airborneAc: OwnAircraftView = {
      ...scheduledAc,
      inFlightOccurrenceId: asOccurrenceId('OCC_1'),
    };
    expect(evaluateAircraftOperationalEligibility(airborneAc, 10_080).sellBlocker).toBe('airborne');
  });
});

describe('P1-1 SetPartnerLimit validation/submission & AircraftMarketPicker inspection', () => {
  it('validates SetPartnerLimit against highest active partner degree across airlines and submits valid command', async () => {
    const world = makeWorldSummary();
    // Rival AIRLINE_AI_1 has 2 active partners; lowering below 2 must fail client validation
    expect(validatePartnerLimitInput(world, 1)).toEqual({
      maxAllowedLimit: 3,
      highestActivePartnerDegree: 2,
      valid: false,
      reason: 'BELOW_ACTIVE_PARTNER_DEGREE',
    });
    expect(validatePartnerLimitInput(world, 5)).toEqual({
      maxAllowedLimit: 3,
      highestActivePartnerDegree: 2,
      valid: false,
      reason: 'OUT_OF_RANGE',
    });
    expect(validatePartnerLimitInput(world, 2)).toEqual({
      maxAllowedLimit: 3,
      highestActivePartnerDegree: 2,
      valid: true,
      reason: null,
    });

    const submitSpy = vi.spyOn(apiClient, 'submitCommandBatch').mockResolvedValue({
      stateVersion: 3,
      planQueueRevision: 1,
      batchId: asBatchId('batch-partner-cap-3-1'),
      queueOrder: 1,
      planRevision: 1,
      status: 'PENDING',
      expectedVersion: 3,
      deduplicated: false,
    });

    const i18n = await createWebI18n('en', { bindReact: true });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <SettingsScreen world={world} locale="en" onChangeLocale={() => undefined} />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    const input = screen.getByTestId('settings-partner-limit');
    const saveBtn = screen.getByTestId('settings-partner-save');

    // Attempt to lower below active degree (2) -> inline alert & disabled Save
    fireEvent.change(input, { target: { value: '1' } });
    expect(screen.getByTestId('settings-partner-limit-error')).toBeTruthy();
    expect((saveBtn as HTMLButtonElement).disabled).toBe(true);

    // Valid value (2) -> submits SetPartnerLimit command
    fireEvent.change(input, { target: { value: '2' } });
    expect(screen.queryByTestId('settings-partner-limit-error')).toBeNull();
    expect((saveBtn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(submitSpy).toHaveBeenCalledTimes(1);
    });
    const sentPayload = submitSpy.mock.calls[0]?.[1];
    expect(sentPayload).toMatchObject({
      commands: [
        {
          command: {
            kind: 'SetPartnerLimit',
            maxPartnersPerAirline: 2,
          },
        },
      ],
    });
  });

  it('inspects aircraft rows on click without triggering buy, and buys without re-triggering inspect', async () => {
    const i18n = await createWebI18n('en', { bindReact: true });
    const onBuy = vi.fn();
    const onInspect = vi.fn();

    render(
      <I18nextProvider i18n={i18n}>
        <AircraftMarketPicker
          aircraftTypes={[SAMPLE_TYPE_A, SAMPLE_TYPE_B]}
          locale="en"
          actionMode="buy"
          inspectedTypeId={SAMPLE_TYPE_A.id}
          onAction={onBuy}
          onInspect={onInspect}
        />
      </I18nextProvider>,
    );

    fireEvent.click(screen.getByTestId('aircraft-catalog-row-AC_WB_320'));
    expect(onInspect).toHaveBeenCalledWith(SAMPLE_TYPE_B);
    expect(onBuy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('buy-aircraft-AC_NB_180'));
    expect(onBuy).toHaveBeenCalledWith(SAMPLE_TYPE_A);
    expect(onInspect).toHaveBeenCalledTimes(1);
  });

  it('locks toolbar & import controls while save import is in flight and transitions cleanly on resolution', async () => {
    const oldWorld = makeWorldSummary({ worldId: asWorldId('w-old-week3'), simMinute: 20_160 });
    const importedWorld = makeWorldSummary({
      worldId: asWorldId('w-imported-week3'),
      simMinute: 20_160,
    });

    useAppStore.setState({
      activeWorldId: oldWorld.worldId,
      activeScreen: 'settings',
      isSwitchingWorld: false,
    });

    let resolveImport!: (value: WorldSummaryResponse) => void;
    const importPromise = new Promise<WorldSummaryResponse>((resolve) => {
      resolveImport = resolve;
    });
    vi.spyOn(apiClient, 'importWorldSave').mockReturnValue(importPromise);

    const i18n = await createWebI18n('en', { bindReact: true });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    function Harness() {
      const activeScreen = useAppStore((s) => s.activeScreen);
      const isSwitchingWorld = useAppStore((s) => s.isSwitchingWorld);
      const setActiveScreen = useAppStore((s) => s.setActiveScreen);
      return (
        <>
          <SettingsScreen world={oldWorld} locale="en" onChangeLocale={() => undefined} />
          <FloatingToolbar
            activeScreen={activeScreen}
            isExiting={false}
            isSwitchingWorld={isSwitchingWorld}
            onOpenMenu={() => undefined}
            onSelectScreen={setActiveScreen}
          />
        </>
      );
    }

    render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <Harness />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    const navOverview = screen.getByTestId<HTMLButtonElement>('nav-overview');
    const fileInput = screen.getByTestId<HTMLInputElement>('settings-import-file');
    expect(navOverview.disabled).toBe(false);

    const mockFile = new File([JSON.stringify({ format: 'airline-tycoon-save' })], 'save.json', {
      type: 'application/json',
    });
    Object.defineProperty(mockFile, 'text', {
      value: () => Promise.resolve(JSON.stringify({ format: 'airline-tycoon-save' })),
    });
    fireEvent.change(fileInput, { target: { files: [mockFile] } });

    await waitFor(() => {
      expect(useAppStore.getState().isSwitchingWorld).toBe(true);
      expect(navOverview.disabled).toBe(true);
      expect(fileInput.disabled).toBe(true);
    });

    resolveImport(importedWorld);

    await waitFor(() => {
      const state = useAppStore.getState();
      expect(state.activeWorldId).toBe(importedWorld.worldId);
      expect(state.activeScreen).toBe('map');
      expect(state.isSwitchingWorld).toBe(false);
      expect(navOverview.disabled).toBe(false);
    });
  });

  it('renders overview-kpi-fleet-routes immediately on mount even while async queries are pending', async () => {
    const world = makeWorldSummary({
      worldId: asWorldId('w-fresh-import'),
      player: {
        ...makeWorldSummary().player,
        fleetCount: 1,
        activeServiceCount: 2,
      },
    });
    // Keep fleet/reports/airports queries unresolved to verify immediate DOM rendering
    vi.spyOn(apiClient, 'getReports').mockReturnValue(new Promise(() => undefined));
    vi.spyOn(apiClient, 'listAirports').mockReturnValue(new Promise(() => undefined));
    vi.spyOn(apiClient, 'getFleet').mockReturnValue(new Promise(() => undefined));

    const i18n = await createWebI18n('en', { bindReact: true });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <OverviewScreen world={world} locale="en" />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByTestId('overview-screen')).toBeTruthy();
    expect(screen.getByTestId('overview-kpi-fleet-routes').textContent).toContain('1 / 2');
  });
});
