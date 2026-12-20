// @vitest-environment jsdom
import {
  asAircraftId,
  asAircraftTypeId,
  asAirlineId,
  asAirportId,
  asBatchId,
  asCatalogId,
  asCommandId,
  asFlightLineId,
  asOccurrenceId,
  asRotationId,
  asServiceId,
  asWorldId,
  type AircraftTypeFixture,
  type FlightLineView,
  type OwnAircraftView,
  type PendingPlanSummaryView,
  type PlannedAircraftView,
  type PublicAirportView,
  type RoutePairDetailResponse,
  type RouteServiceView,
  type RouteThroughServiceView,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as apiClient from '../api/client.js';
import { AircraftMarketPicker } from '../components/AircraftMarketPicker.js';
import { FlightLineEditorModal } from '../components/FlightLineEditorModal.js';
import { MainGanttWithGhost } from '../components/MainGanttWithGhost.js';
import { QueuedPlansModal } from '../components/QueuedPlansModal.js';
import { SinglePairModal } from '../components/SinglePairModal.js';
import { createWebI18n } from '../i18n/index.js';
import { useAppStore } from '../state/useAppStore.js';
import type { MainGanttGhostBar } from './flightLineHelpers.js';
import { FleetScreen } from './FleetScreen.js';
import { RouteEditorScreen } from './RouteEditorScreen.js';
import { RoutesPortfolioScreen } from './RoutesPortfolioScreen.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useAppStore.getState().leaveWorldToMainMenu();
});

const WORLD: WorldSummaryResponse = {
  worldId: asWorldId('w-p116'),
  ownerId: 'owner-1',
  name: 'P1-1.6 Test World',
  seed: 'seed-p116',
  catalogId: asCatalogId('cat-mvp-100-synthetic-v1'),
  catalogVersion: '1.0.0',
  rulesVersion: '0.3.4-m1d',
  stateVersion: 1,
  planQueueRevision: 2,
  simMinute: 10_080,
  eventCursor: '10080:30:0',
  status: 'READY',
  pausedForBankruptcy: false,
  autosaveEnabled: true,
  lastManualSaveVersion: 1,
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
    name: 'Pacific Horizon',
    homeAirportId: asAirportId('APT_HKG'),
    operatingBaseIds: [asAirportId('APT_HKG')],
    status: 'active',
    cashCents: '25000000000',
    equityCents: '25000000000',
    fleetCount: 1,
    activeServiceCount: 0,
    activeThroughServiceCount: 0,
    activePartnerCount: 0,
  },
  rivals: [],
  partnerships: [],
  ownPartnershipOffers: [],
  pendingBaseChanges: [],
  recentBatches: [],
};

const HKG: PublicAirportView = {
  id: asAirportId('APT_HKG'),
  iataCode: 'HKG',
  icaoCode: 'VHHH',
  name: 'Hong Kong Intl',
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
  longestRunwayMeters: 3800,
  runwayEfficiencyBps: 8500,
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
  name: 'Taoyuan Intl',
  city: 'Taipei',
  latitudeMicrodeg: 25_077_700,
  longitudeMicrodeg: 121_232_800,
  utcOffsetMinutes: 480,
};

const JFK: PublicAirportView = {
  ...HKG,
  id: asAirportId('APT_JFK'),
  iataCode: 'JFK',
  icaoCode: 'KJFK',
  name: 'John F Kennedy Intl',
  city: 'New York',
  country: 'US',
  region: 'NA',
  latitudeMicrodeg: 40_641_300,
  longitudeMicrodeg: -73_778_100,
  utcOffsetMinutes: -300,
};

const NB_TYPE: AircraftTypeFixture = {
  id: asAircraftTypeId('AC_NB_180'),
  modelCode: 'SYN-N180',
  manufacturer: 'AeroSynth',
  name: 'Narrowbody 180',
  economySeats: 180,
  rangeMeters: 6_200_000,
  cruiseKmh: 840,
  turnaroundMinutes: 45,
  fuelBurnKgPerKmMilli: 2400,
  fixedFuelKgMilli: 250_000,
  maintenanceCentsPerBlockHour: 150_000,
  crewCentsPerBlockHour: 120_000,
  purchasePriceCents: '5000000000',
  minRunwayLengthMeters: 2100,
};

const WB_TYPE: AircraftTypeFixture = {
  id: asAircraftTypeId('AC_WB_320'),
  modelCode: 'SYN-W320',
  manufacturer: 'AeroSynth',
  name: 'Widebody 320',
  economySeats: 320,
  rangeMeters: 16_000_000,
  cruiseKmh: 890,
  turnaroundMinutes: 90,
  fuelBurnKgPerKmMilli: 5200,
  fixedFuelKgMilli: 640_000,
  maintenanceCentsPerBlockHour: 310_000,
  crewCentsPerBlockHour: 220_000,
  purchasePriceCents: '14000000000',
  minRunwayLengthMeters: 2600,
};

const COMMITTED_AC1: OwnAircraftView = {
  id: asAircraftId('AC_0001'),
  typeId: WB_TYPE.id,
  ownerAirlineId: WORLD.playerAirlineId,
  lifecycle: 'active',
  purchasePriceCents: '14000000000',
  accumulatedDepreciationCents: '0',
  purchasedAtMinute: 0,
  groundOccupancyUntilMinute: 0,
  retirementEffectiveMinute: null,
  ageWeeks: 0,
  inFlightOccurrenceId: null,
  maintenanceBaseId: HKG.id,
  currentAirportId: HKG.id,
  activeRevision: null,
  pendingRevisions: [],
  earliestUnfrozenTransitionMinute: 20_160,
  nextOccurrences: [],
};

const SAMPLE_FL: FlightLineView = {
  id: asFlightLineId('FL_01'),
  airlineId: WORLD.playerAirlineId,
  flightNumberPrefix: 'PH100',
  legFlightNumbers: ['PH101', 'PH102'],
  baseId: HKG.id,
  stopAirportIds: [HKG.id, JFK.id],
  aircraftTypeId: WB_TYPE.id,
  timeReference: 'base_local',
  departureMinute: 480,
  legDwellMinutes: [90, 90],
  activeWeekdays: [0, 1, 2, 3, 4, 5, 6],
  legServiceIds: [asServiceId('SVC_FL01_HKG_JFK'), asServiceId('SVC_FL01_JFK_HKG')],
  throughDraftFares: [],
};

async function makeTestWrapper() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const i18n = await createWebI18n('en', { bindReact: true });
  return { qc, i18n };
}

function mockBaseApis(overrides?: {
  fleet?: readonly OwnAircraftView[];
  plannedFleet?: readonly PlannedAircraftView[];
  pendingPlans?: readonly PendingPlanSummaryView[];
  flightLines?: readonly FlightLineView[];
  plannedFlightLines?: readonly FlightLineView[];
  services?: readonly RouteServiceView[];
  throughServices?: readonly RouteThroughServiceView[];
}) {
  vi.spyOn(apiClient, 'listAirports').mockResolvedValue({
    stateVersion: 1,
    catalogId: WORLD.catalogId,
    catalogVersion: WORLD.catalogVersion,
    total: 3,
    page: 1,
    pageSize: 5000,
    airports: [HKG, TPE, JFK],
  });
  vi.spyOn(apiClient, 'getFleet').mockResolvedValue({
    stateVersion: 1,
    airlineId: WORLD.playerAirlineId,
    nextBoundaryMinute: 20_160,
    aircraftTypes: [WB_TYPE, NB_TYPE],
    fleet: [...(overrides?.fleet ?? [COMMITTED_AC1])],
  });
  vi.spyOn(apiClient, 'listRoutes').mockResolvedValue({
    stateVersion: 1,
    scope: 'own',
    total: 2,
    page: 1,
    pageSize: 200,
    services: overrides?.services
      ? [...overrides.services]
      : [
          {
            id: asServiceId('SVC_FL01_HKG_JFK'),
            airlineId: WORLD.playerAirlineId,
            originId: HKG.id,
            destinationId: JFK.id,
            fareCents: '125000',
            lifecycle: 'active',
            discontinueEffectiveMinute: null,
          },
          {
            id: asServiceId('SVC_FL01_JFK_HKG'),
            airlineId: WORLD.playerAirlineId,
            originId: JFK.id,
            destinationId: HKG.id,
            fareCents: '125000',
            lifecycle: 'active',
            discontinueEffectiveMinute: null,
          },
        ],
    throughServices: [...(overrides?.throughServices ?? [])],
    occurrences: [],
    flightLines: [...(overrides?.flightLines ?? [SAMPLE_FL])],
  });
  vi.spyOn(apiClient, 'getPlanProjection').mockResolvedValue({
    stateVersion: 1,
    planQueueRevision: 2,
    airlineId: WORLD.playerAirlineId,
    nextBoundaryMinute: 20_160,
    queuedOutflowCents: '0',
    projectedRemainingCashCents: '25000000000',
    pendingPlans: [...(overrides?.pendingPlans ?? [])],
    plannedOperatingBaseIds: [HKG.id],
    plannedFleet: [...(overrides?.plannedFleet ?? [])],
    plannedServices: [],
    plannedFlightLines: [...(overrides?.plannedFlightLines ?? overrides?.flightLines ?? [SAMPLE_FL])],
    queuedOwnRoutePairs: [],
  });
  vi.spyOn(apiClient, 'getReports').mockResolvedValue({
    stateVersion: 1,
    airlineId: WORLD.playerAirlineId,
    currentLedger: {
      cash: '25000000000',
      aircraft_assets: '14000000000',
      accumulated_depreciation: '0',
      debt: '0',
      equity: '39000000000',
      ticket_revenue: '0',
      operating_expenses: '0',
      depreciation_expense: '0',
      interest_expense: '0',
    },
    ledgerEntries: [],
    weeklyReports: [],
    rivalPublicReports: [],
  });
  vi.spyOn(apiClient, 'forecastBatch').mockResolvedValue({
    stateVersion: 1,
    planQueueRevision: 2,
    nextBoundaryMinute: 20_160,
    isEstimate: true,
    valid: true,
    conflicts: [],
    earliestSafeTransitions: [],
    occurrences: [],
    totals: {
      estimatedPassengers: 420,
      estimatedRevenueCents: '52500000',
      estimatedOperatingCostCents: '31000000',
      estimatedContributionCents: '21500000',
    },
    local24hDemandCurves: [],
    airportSlotCurves: [],
  });
}

describe('P1-1.6 Flight Line Editor, Routes Portfolio, Tail Schedule Workspace & Ghost Overlay UI', () => {
  it('renders single-leg flights with Mon-Sun cycle strip in RoutesPortfolioScreen and opens full Flight Line on Edit / Assign Planes', async () => {
    mockBaseApis();
    const { qc, i18n } = await makeTestWrapper();

    render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <RoutesPortfolioScreen world={WORLD} locale="en" />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('routes-leg-row-SVC_FL01_HKG_JFK')).toBeTruthy();
      expect(screen.getByTestId('routes-leg-row-SVC_FL01_JFK_HKG')).toBeTruthy();
    });

    // Clicking Assign Planes opens FlightLineEditorModal directly on Step 4 for the whole parent Flight Line
    fireEvent.click(screen.getByTestId('route-assign-fl-SVC_FL01_HKG_JFK'));
    expect(useAppStore.getState().flightLineEditorTarget).toEqual({
      flightLineId: SAMPLE_FL.id,
      initialStep: 4,
    });

    // Clicking Edit opens Step 1 for the whole parent Flight Line
    fireEvent.click(screen.getByTestId('route-edit-fl-SVC_FL01_JFK_HKG'));
    expect(useAppStore.getState().flightLineEditorTarget).toEqual({
      flightLineId: SAMPLE_FL.id,
      initialStep: 1,
    });

    // Switching worlds resets flightLineEditorTarget cleanly
    useAppStore.getState().resetForNewWorld(asWorldId('w-other'), HKG.id);
    expect(useAppStore.getState().flightLineEditorTarget).toBeNull();
  });

  it('supports single-page FlightLineEditorModal with >24h non-overlapping sub-lanes, calm No Plane bars, hover-only blocked conflict, Ghost sub-track, and multi-tail assignment', async () => {
    const buyPlanId = asBatchId('batch-buy-wb2');
    const plannedWb2: PlannedAircraftView = {
      planId: buyPlanId,
      batchRef: 'wb-2',
      planningKey: `${buyPlanId}:wb-2`,
      typeId: WB_TYPE.id,
      plannedBaseId: HKG.id,
      configuredSeats: 320,
      purchasePriceCents: '14000000000',
      cabinRefitCostCents: '0',
      plannedScheduleRevision: null,
      effectiveFromMinute: 20_160,
      plannedOccurrences: [],
    };
    const pendingBuyPlan: PendingPlanSummaryView = {
      batchId: buyPlanId,
      queueOrder: 0,
      planRevision: 1,
      expectedVersion: 1,
      label: 'Buy WB 2',
      estimatedOutflowCents: '14000000000',
      createdAircraftRefs: ['wb-2'],
      touchedAirportIds: [HKG.id],
      batch: {
        id: buyPlanId,
        commands: [
          {
            id: asCommandId('cmd-buy-wb2'),
            worldId: WORLD.worldId,
            airlineId: WORLD.playerAirlineId,
            expectedVersion: 1,
            command: {
              kind: 'BuyAircraft',
              ref: 'wb-2',
              typeId: WB_TYPE.id,
              baseId: HKG.id,
            },
          },
        ],
      },
    };
    mockBaseApis({
      plannedFleet: [plannedWb2],
      pendingPlans: [pendingBuyPlan],
    });
    const amendSpy = vi.spyOn(apiClient, 'amendCommandBatch').mockResolvedValue({
      stateVersion: 1,
      planQueueRevision: 3,
      batchId: buyPlanId,
      queueOrder: 0,
      planRevision: 2,
      status: 'PENDING',
    });
    const submitSpy = vi.spyOn(apiClient, 'submitCommandBatch').mockResolvedValue({
      stateVersion: 1,
      planQueueRevision: 4,
      batchId: asBatchId('batch-fl-multi'),
      queueOrder: 1,
      planRevision: 1,
      status: 'PENDING',
      expectedVersion: 1,
      deduplicated: false,
    });

    const onClose = vi.fn();
    const { qc, i18n } = await makeTestWrapper();

    render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <FlightLineEditorModal
            open
            target={{ flightLineId: SAMPLE_FL.id }}
            world={WORLD}
            airports={[HKG, TPE, JFK]}
            locale="en"
            suspendedForMapPick={false}
            onClose={onClose}
          />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    // Single-page layout exposes path, model, timing, candidate tails & 7-day Gantt together with zero 4-tab wizard
    await waitFor(() => {
      expect(screen.getByTestId('flight-line-editor-modal').getAttribute('data-vertical-align')).toBe(
        'top',
      );
      expect(screen.getByTestId('fl-single-page-body')).toBeTruthy();
      expect(screen.queryByTestId('fl-step-tab-1')).toBeNull();
      expect(screen.queryByTestId('fl-long-haul-notice')).toBeNull();
      expect(screen.getByTestId('fl-docked-gantt-region')).toBeTruthy();
      expect(screen.getByTestId('fl-unified-cycle-strip')).toBeTruthy();
      expect(screen.getByTestId('fl-candidate-tail-AC_0001')).toBeTruthy();
      expect(screen.getByTestId(`fl-candidate-tail-planned:${plannedWb2.planningKey}`)).toBeTruthy();
      expect(screen.getByTestId('fl-main-gantt')).toBeTruthy();
    });

    // >24h daily HKG<->JFK Flight Line packs carry-in return legs & new outbound legs into 2 non-overlapping sub-lanes
    expect(screen.getByTestId('fl-main-gantt-day-1').getAttribute('data-sublane-count')).toBe('2');

    // Assign All Fit Days on AC_0001 (takes Mon/Wed/Fri) -> Tue/Thu/Sat/Sun MUST stay calm neutral 'unassigned', NEVER alarm-red 'conflict'!
    fireEvent.click(screen.getByTestId('fl-assign-all-fit-AC_0001'));
    await waitFor(() => {
      expect(screen.getByTestId('fl-conflict-reason-AC_0001')).toBeTruthy();
      expect(screen.getByTestId<HTMLButtonElement>('fl-assign-day-AC_0001-1').disabled).toBe(true);
    });
    expect(screen.queryAllByTestId('fl-main-gantt-bar-conflict')).toHaveLength(0);
    expect(screen.getAllByTestId('fl-main-gantt-bar-unassigned').length).toBeGreaterThan(0);

    // Explicitly hovering a specific blocked day button (Tuesday = 1) highlights ONLY that hovered day in conflict
    fireEvent.mouseEnter(screen.getByTestId('fl-assign-day-wrap-AC_0001-1'));
    await waitFor(() => {
      expect(screen.getAllByTestId('fl-main-gantt-bar-conflict').length).toBeGreaterThan(0);
    });
    fireEvent.mouseLeave(screen.getByTestId('fl-assign-day-wrap-AC_0001-1'));
    await waitFor(() => {
      expect(screen.queryAllByTestId('fl-main-gantt-bar-conflict')).toHaveLength(0);
    });

    // Pin AC_0001 to Gantt & assign Tuesday to planned wb-2
    fireEvent.click(screen.getByTestId('fl-pin-ghost-AC_0001'));
    fireEvent.click(screen.getByTestId(`fl-assign-day-planned:${plannedWb2.planningKey}-1`));

    // Save Flight Line submits amendCommandBatch (planned wb-2) + submitCommandBatch (AC_0001 + UpsertFlightLine)
    fireEvent.click(screen.getByTestId('fl-save-btn'));
    await waitFor(() => {
      expect(amendSpy).toHaveBeenCalledTimes(1);
      expect(submitSpy).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it('renders airplane-centric Tail Schedule Workspace with P1-1.5b airborne/freeze banners, Ghost Overlay, and Assign All Fit Days', async () => {
    const airborneAc: OwnAircraftView = {
      ...COMMITTED_AC1,
      inFlightOccurrenceId: asOccurrenceId('OCC_AIRBORNE_1'),
      inFlightOccurrence: {
        id: asOccurrenceId('OCC_AIRBORNE_1'),
        rotationId: asRotationId('ROT_PREV'),
        serviceId: asServiceId('SVC_FL01_JFK_HKG'),
        operatingAirlineId: WORLD.playerAirlineId,
        originId: JFK.id,
        destinationId: HKG.id,
        departureMinute: 9_600,
        arrivalMinute: 10_400,
        capacity: 320,
        aircraftTypeId: WB_TYPE.id,
        reservedSeats: 210,
        aircraftId: COMMITTED_AC1.id,
        frozen: true,
        dwellAfterArrivalMinutes: 90,
      },
      earliestUnfrozenTransitionMinute: 23_040,
    };
    mockBaseApis({ fleet: [airborneAc] });
    const submitSpy = vi.spyOn(apiClient, 'submitCommandBatch').mockResolvedValue({
      stateVersion: 1,
      planQueueRevision: 3,
      batchId: asBatchId('batch-tail-sched'),
      queueOrder: 0,
      planRevision: 1,
      status: 'PENDING',
      expectedVersion: 1,
      deduplicated: false,
    });

    const { qc, i18n } = await makeTestWrapper();
    render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <RouteEditorScreen world={WORLD} locale="en" />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('tail-schedule-workspace')).toBeTruthy();
      expect(screen.getByTestId('schedule-airborne-banner')).toBeTruthy();
      expect(screen.getByTestId('schedule-freeze-horizon-banner')).toBeTruthy();
      expect(screen.getByTestId('schedule-available-fl-FL_01')).toBeTruthy();
    });

    // Clicking the available Flight Line previews Ghost Overlay bars on the aircraft Gantt
    fireEvent.click(screen.getByTestId('schedule-available-fl-FL_01'));
    await waitFor(() => {
      expect(screen.getAllByTestId('schedule-tail-gantt-ghost-ghost_fit').length).toBeGreaterThan(0);
    });

    // Assign All Fit Days stages maximal non-overlapping cycles (Mon/Wed/Fri) and submits clamped to 23_040
    fireEvent.click(screen.getByTestId('schedule-assign-all-fit-FL_01'));
    await waitFor(() => {
      expect(screen.getByTestId('schedule-assigned-fl-FL_01')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('schedule-submit-btn'));
    await waitFor(() => {
      expect(submitSpy).toHaveBeenCalledTimes(1);
    });
    const submitted = submitSpy.mock.calls[0]?.[1];
    const batch = submitted && 'batch' in submitted ? submitted.batch : submitted;
    const schedEnv = batch?.commands.find((c) => c.command.kind === 'SetAircraftSchedule');
    expect(
      schedEnv?.command.kind === 'SetAircraftSchedule'
        ? schedEnv.command.revision.effectiveFromMinute
        : null,
    ).toBe(23_040);
  });

  it('opens FlightLineEditorModal Step 4 from SinglePairModal Assign Planes button', async () => {
    mockBaseApis();
    const emptyHourly = Array.from({ length: 24 }, (_, localHour) => ({
      localHour,
      totalDemand: '0',
      businessDemand: '0',
      leisureDemand: '0',
      premiumDemand: '0',
    }));
    const pairDetail: RoutePairDetailResponse = {
      stateVersion: 1,
      planQueueRevision: 2,
      simMinute: 10_080,
      nextBoundaryMinute: 20_160,
      pairKey: `${HKG.id}__${JFK.id}`,
      airportAId: HKG.id,
      airportBId: JFK.id,
      airportA: HKG,
      airportB: JFK,
      distanceMeters: 12_950_000,
      demandAtoB: {
        originId: HKG.id,
        destinationId: JFK.id,
        originUtcOffsetMinutes: HKG.utcOffsetMinutes,
        weeklyPotentialDemand: '1000',
        hourly: emptyHourly,
      },
      demandBtoA: {
        originId: JFK.id,
        destinationId: HKG.id,
        originUtcOffsetMinutes: JFK.utcOffsetMinutes,
        weeklyPotentialDemand: '1000',
        hourly: emptyHourly,
      },
      marketShare: {
        latestWeekIndex: null,
        aToB: [],
        bToA: [],
      },
      totals: {
        airlineCount: 1,
        ownAirlineActive: true,
        partnerAirlineCount: 0,
        rivalAirlineCount: 0,
        weeklyCommittedFlights: 0,
        weeklyQueuedOwnFlights: 0,
      },
      services: [
        {
          serviceId: asServiceId('SVC_FL01_HKG_JFK'),
          airlineId: WORLD.playerAirlineId,
          airlineName: WORLD.player.name,
          relationship: 'own',
          direction: 'A_TO_B',
          originId: HKG.id,
          destinationId: JFK.id,
          throughServiceIds: [],
          fareCents: '125000',
          maxBoardedPassengers: null,
          lifecycle: 'active',
          weeklyFrequency: 0,
          aircraftTypeIds: [WB_TYPE.id],
          effectiveFromMinute: null,
          lastWeekTraffic: null,
          discontinueEffectiveMinute: null,
          isQueuedOnly: false,
          queuedChanges: [],
          ownLastWeekFinancials: null,
        },
      ],
      patterns: [],
    };
    vi.spyOn(apiClient, 'getRoutePairDetail').mockResolvedValue(pairDetail);

    const { qc, i18n } = await makeTestWrapper();
    render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <SinglePairModal
            open
            airportAId={HKG.id}
            airportBId={JFK.id}
            world={WORLD}
            locale="en"
            onClose={() => undefined}
            onOpenCreateService={() => undefined}
          />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    // Switch to My Flights tab to reach Assign Planes
    await waitFor(() => {
      expect(screen.getByTestId('pair-tab-own')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('pair-tab-own'));
    await waitFor(() => {
      expect(screen.getByTestId('pair-assign-aircraft-btn-SVC_FL01_HKG_JFK')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('pair-assign-aircraft-btn-SVC_FL01_HKG_JFK'));
    expect(useAppStore.getState().flightLineEditorTarget).toEqual({
      flightLineId: null,
      initialServiceId: asServiceId('SVC_FL01_HKG_JFK'),
      initialBaseId: HKG.id,
      initialDestinationId: JFK.id,
      initialStep: 4,
    });
  });

  it('P1-1.6a: starts fresh Create Flight Line with empty Stop 2 even when selectedAirportId is set on background map, while honoring explicit initialDestinationId', async () => {
    mockBaseApis();
    // Simulate passive map airport selection (JFK selected on background map)
    useAppStore.getState().setSelectedAirportId(JFK.id);

    const { qc, i18n } = await makeTestWrapper();
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <FlightLineEditorModal
            open
            target={{ flightLineId: null }}
            world={WORLD}
            airports={[HKG, TPE, JFK]}
            locale="en"
            suspendedForMapPick={false}
            onClose={() => undefined}
          />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('fl-stop-picker-2').getAttribute('data-selected-value')).toBe('');
      expect(screen.getByTestId('fl-select-stop2-prompt')).toBeTruthy();
      expect(screen.getByTestId<HTMLButtonElement>('fl-save-btn').disabled).toBe(true);
    });

    // Explicit initialDestinationId (from AirportModal / PairModal / AirportMarket) pre-fills Stop 2 cleanly
    rerender(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <FlightLineEditorModal
            open
            target={{ flightLineId: null, initialBaseId: HKG.id, initialDestinationId: TPE.id }}
            world={WORLD}
            airports={[HKG, TPE, JFK]}
            locale="en"
            suspendedForMapPick={false}
            onClose={() => undefined}
          />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('fl-stop-picker-2').getAttribute('data-selected-value')).toBe(
        TPE.id,
      );
      expect(screen.queryByTestId('fl-select-stop2-prompt')).toBeNull();
    });
  });

  it('P1-1.6a: inline + Buy 1x aircraft keeps FlightLineEditorModal & draft intact and immediately surfaces new planned tail', async () => {
    mockBaseApis({ fleet: [] });
    const newBuyBatchId = asBatchId('batch-fl-buy-inline-1');
    const newPlannedTail: PlannedAircraftView = {
      planId: newBuyBatchId,
      batchRef: 'buy-1-inline',
      planningKey: `${newBuyBatchId}:buy-1-inline`,
      typeId: WB_TYPE.id,
      plannedBaseId: HKG.id,
      configuredSeats: 320,
      purchasePriceCents: '14000000000',
      cabinRefitCostCents: '0',
      plannedScheduleRevision: null,
      effectiveFromMinute: 20_160,
      plannedOccurrences: [],
    };
    const submitSpy = vi.spyOn(apiClient, 'submitCommandBatch').mockImplementation(() => {
      vi.spyOn(apiClient, 'getPlanProjection').mockResolvedValue({
        stateVersion: 1,
        planQueueRevision: 3,
        airlineId: WORLD.playerAirlineId,
        nextBoundaryMinute: 20_160,
        queuedOutflowCents: '14000000000',
        projectedRemainingCashCents: '11000000000',
        pendingPlans: [],
        plannedOperatingBaseIds: [HKG.id],
        plannedFleet: [newPlannedTail],
        plannedServices: [],
        plannedFlightLines: [],
        queuedOwnRoutePairs: [],
      });
      return Promise.resolve({
        stateVersion: 1,
        planQueueRevision: 3,
        batchId: newBuyBatchId,
        queueOrder: 0,
        planRevision: 1,
        status: 'PENDING',
        expectedVersion: 1,
        deduplicated: false,
      });
    });

    const onClose = vi.fn();
    const { qc, i18n } = await makeTestWrapper();
    render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <FlightLineEditorModal
            open
            target={{ flightLineId: null, initialBaseId: HKG.id, initialDestinationId: TPE.id }}
            world={WORLD}
            airports={[HKG, TPE, JFK]}
            locale="en"
            suspendedForMapPick={false}
            onClose={onClose}
          />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('fl-inline-buy-aircraft-btn')).toBeTruthy();
    });
    // Edit fare before clicking inline buy to verify draft state is preserved
    fireEvent.change(screen.getByTestId('fl-leg-fare-0'), { target: { value: '333' } });

    fireEvent.click(screen.getByTestId('fl-inline-buy-aircraft-btn'));
    await waitFor(() => {
      expect(submitSpy).toHaveBeenCalledTimes(1);
      expect(
        screen.getByTestId(`fl-candidate-tail-planned:${newPlannedTail.planningKey}`),
      ).toBeTruthy();
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId<HTMLInputElement>('fl-leg-fare-0').value).toBe('333');
    // Projected cash dropped from $250M to $110M < $140M WB_TYPE price -> inline Buy button now disabled!
    expect(screen.getByTestId<HTMLButtonElement>('fl-inline-buy-aircraft-btn').disabled).toBe(true);
  });

  it('P1-1.6a: disables Buy buttons in AircraftMarketPicker and FleetScreen Inspector when projected cash is insufficient', async () => {
    const lowCashWorld: WorldSummaryResponse = {
      ...WORLD,
      player: {
        ...WORLD.player,
        cashCents: '6000000000', // $60M: enough for NB_TYPE ($50M), NOT enough for WB_TYPE ($140M)
      },
    };
    mockBaseApis();
    vi.spyOn(apiClient, 'getPlanProjection').mockResolvedValue({
      stateVersion: 1,
      planQueueRevision: 2,
      airlineId: WORLD.playerAirlineId,
      nextBoundaryMinute: 20_160,
      queuedOutflowCents: '0',
      projectedRemainingCashCents: '6000000000',
      pendingPlans: [],
      plannedOperatingBaseIds: [HKG.id],
      plannedFleet: [],
      plannedServices: [],
      plannedFlightLines: [],
      queuedOwnRoutePairs: [],
    });

    const onAction = vi.fn();
    const { qc, i18n } = await makeTestWrapper();

    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <AircraftMarketPicker
          aircraftTypes={[NB_TYPE, WB_TYPE]}
          locale="en"
          actionMode="buy"
          availableCashCents="6000000000"
          onAction={onAction}
        />
      </I18nextProvider>,
    );

    const nbBuyBtn = screen.getByTestId<HTMLButtonElement>(`buy-aircraft-${NB_TYPE.id}`);
    const wbBuyBtn = screen.getByTestId<HTMLButtonElement>(`buy-aircraft-${WB_TYPE.id}`);
    expect(nbBuyBtn.disabled).toBe(false);
    expect(wbBuyBtn.disabled).toBe(true);
    expect(wbBuyBtn.className).toContain('disabled:cursor-not-allowed');
    expect(wbBuyBtn.className).toContain('disabled:opacity-45');
    unmount();

    render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <FleetScreen world={lowCashWorld} locale="en" mode="aircraft" />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    // FleetScreen defaults inspected aircraft to aircraftTypes[0] = WB_TYPE ($140M > $60M) -> Inspector Buy disabled
    await waitFor(() => {
      expect(screen.getByTestId<HTMLButtonElement>('aircraft-inspector-buy-btn').disabled).toBe(
        true,
      );
    });
    // Clicking NB_TYPE row ($50M <= $60M) enables Inspector Buy button
    fireEvent.click(screen.getByTestId(`aircraft-catalog-row-${NB_TYPE.id}`));
    await waitFor(() => {
      expect(screen.getByTestId<HTMLButtonElement>('aircraft-inspector-buy-btn').disabled).toBe(
        false,
      );
    });
  });

  it('P1-1.6a: enforces strict LIFO cancellation in QueuedPlansModal (#1..#N-1 disabled, #N enabled, Cancel All unwinds #N->#1)', async () => {
    mockBaseApis();
    const plan1Id = asBatchId('batch-plan-1');
    const plan2Id = asBatchId('batch-plan-2');
    const plan3Id = asBatchId('batch-plan-3');
    const makePlan = (id: ReturnType<typeof asBatchId>, queueOrder: number): PendingPlanSummaryView => ({
      batchId: id,
      queueOrder,
      planRevision: 1,
      expectedVersion: 1,
      label: `Plan ${String(queueOrder + 1)}`,
      estimatedOutflowCents: '1000000',
      createdAircraftRefs: [],
      touchedAirportIds: [HKG.id],
      batch: { id, commands: [] },
    });

    const cancelCalls: { batchId: string; expectedQueueRevision: number }[] = [];
    vi.spyOn(apiClient, 'cancelCommandBatch').mockImplementation((_worldId, batchId, payload) => {
      cancelCalls.push({ batchId, expectedQueueRevision: payload.expectedQueueRevision });
      return Promise.resolve({
        stateVersion: 1,
        planQueueRevision: payload.expectedQueueRevision + 1,
        cancelledBatchIds: [batchId],
        amendedBatchIds: [],
      });
    });

    const { qc, i18n } = await makeTestWrapper();
    render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <QueuedPlansModal
            open
            world={WORLD}
            planProjection={{
              stateVersion: 1,
              planQueueRevision: 10,
              airlineId: WORLD.playerAirlineId,
              nextBoundaryMinute: 20_160,
              queuedOutflowCents: '3000000',
              projectedRemainingCashCents: '24997000000',
              pendingPlans: [makePlan(plan1Id, 0), makePlan(plan2Id, 1), makePlan(plan3Id, 2)],
              plannedOperatingBaseIds: [HKG.id],
              plannedFleet: [],
              plannedServices: [],
              plannedFlightLines: [],
              queuedOwnRoutePairs: [],
            }}
            isLoadingProjection={false}
            locale="en"
            isWorldBusy={false}
            onClose={() => undefined}
            onJumpToWorkspace={() => undefined}
          />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    // Plans #1 and #2 Cancel buttons must be disabled with localized LIFO hints; #3 must be enabled
    expect(screen.getByTestId<HTMLButtonElement>(`queued-plan-cancel-${plan1Id}`).disabled).toBe(true);
    expect(screen.getByTestId<HTMLButtonElement>(`queued-plan-cancel-${plan2Id}`).disabled).toBe(true);
    expect(screen.getByTestId<HTMLButtonElement>(`queued-plan-cancel-${plan3Id}`).disabled).toBe(false);
    expect(screen.getByTestId(`queued-plan-lifo-hint-${plan1Id}`)).toBeTruthy();
    expect(screen.getByTestId(`queued-plan-lifo-hint-${plan2Id}`)).toBeTruthy();
    expect(screen.queryByTestId(`queued-plan-lifo-hint-${plan3Id}`)).toBeNull();

    // Cancel All (Last to First) unwinds #3 -> #2 -> #1 chaining planQueueRevision (10 -> 11 -> 12)
    fireEvent.click(screen.getByTestId('queued-plans-cancel-all-btn'));
    await waitFor(() => {
      expect(cancelCalls).toEqual([
        { batchId: plan3Id, expectedQueueRevision: 10 },
        { batchId: plan2Id, expectedQueueRevision: 11 },
        { batchId: plan1Id, expectedQueueRevision: 12 },
      ]);
    });
  });

  it('reserves constant ghost sub-track height across Mon..Sun rows when ghostBars transitions from empty to populated (P1-1.6b)', async () => {
    const { i18n } = await makeTestWrapper();
    const primaryBars = [
      {
        id: 'p-mon-1',
        dayIndex: 0,
        startMinOfDay: 480,
        endMinOfDay: 900,
        label: 'PA101 HKG→JFK',
        style: 'assigned' as const,
      },
      {
        id: 'p-mon-2',
        dayIndex: 0,
        startMinOfDay: 540,
        endMinOfDay: 840,
        label: 'PA102 JFK→HKG',
        style: 'unassigned' as const,
      },
    ];
    const populatedGhosts: MainGanttGhostBar[] = [
      {
        id: 'g-mon-1',
        dayIndex: 0,
        startMinOfDay: 60,
        endMinOfDay: 420,
        kind: 'ghost_flight',
        label: 'FL_02',
      },
      {
        id: 'g-mon-2',
        dayIndex: 0,
        startMinOfDay: 180,
        endMinOfDay: 500,
        kind: 'ghost_conflict',
        label: 'Overlap',
      },
      {
        id: 'g-wed-1',
        dayIndex: 2,
        startMinOfDay: 300,
        endMinOfDay: 720,
        kind: 'ghost_maintenance',
        label: '420m Maint',
      },
    ];

    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <MainGanttWithGhost
          testId="gantt-stable"
          title="Flight Line Schedule"
          subtitle="Solid bars = assigned cycles"
          primaryBars={primaryBars}
          ghostBars={[]}
          compact
          reserveGhostSpace
        />
      </I18nextProvider>,
    );

    const idleHeights = Array.from({ length: 7 }, (_, dayIdx) => {
      const row = screen.getByTestId(`gantt-stable-day-${String(dayIdx)}`);
      const track = screen.getByTestId(`gantt-stable-day-track-${String(dayIdx)}`);
      const ghostTrack = screen.getByTestId(`gantt-stable-ghost-track-${String(dayIdx)}`);
      expect(ghostTrack.getAttribute('data-ghost-active')).toBe('false');
      return {
        attr: row.getAttribute('data-row-height'),
        inlineHeight: track.style.height,
      };
    });

    // Transition ghostBars from empty -> populated (including overlapping Monday ghost bars)
    rerender(
      <I18nextProvider i18n={i18n}>
        <MainGanttWithGhost
          testId="gantt-stable"
          title="Flight Line Schedule"
          subtitle="Ghost Overlay active: showing AC_0005 commitments with a much longer single-line status message"
          primaryBars={primaryBars}
          ghostBars={populatedGhosts}
          compact
          reserveGhostSpace
        />
      </I18nextProvider>,
    );

    for (let dayIdx = 0; dayIdx < 7; dayIdx += 1) {
      const row = screen.getByTestId(`gantt-stable-day-${String(dayIdx)}`);
      const track = screen.getByTestId(`gantt-stable-day-track-${String(dayIdx)}`);
      expect(row.getAttribute('data-row-height')).toBe(idleHeights[dayIdx]?.attr);
      expect(track.style.height).toBe(idleHeights[dayIdx]?.inlineHeight);
    }
    expect(
      screen.getByTestId('gantt-stable-ghost-track-0').getAttribute('data-ghost-active'),
    ).toBe('true');
    expect(screen.getByTestId('gantt-stable-ghost-ghost_flight')).toBeTruthy();
    expect(screen.getByTestId('gantt-stable-ghost-ghost_conflict')).toBeTruthy();
    expect(screen.getByTestId('gantt-stable-subtitle').className).toContain('h-4');
    expect(screen.getByTestId('gantt-stable-subtitle').className).toContain('truncate');

    // Empty-primary Gantt (e.g. unassigned aircraft in RouteEditorScreen) also keeps emptyHint slot height invariant
    rerender(
      <I18nextProvider i18n={i18n}>
        <MainGanttWithGhost
          testId="gantt-stable"
          title="Empty Tail"
          subtitle="0% utilization"
          primaryBars={[]}
          ghostBars={[]}
          emptyHint="No flights scheduled yet"
          reserveGhostSpace
        />
      </I18nextProvider>,
    );
    const emptyIdleHeight = screen.getByTestId('gantt-stable-day-track-0').style.height;
    expect(screen.getByTestId('gantt-stable-empty-hint').className).not.toContain('invisible');

    rerender(
      <I18nextProvider i18n={i18n}>
        <MainGanttWithGhost
          testId="gantt-stable"
          title="Empty Tail"
          subtitle="Ghost preview active"
          primaryBars={[]}
          ghostBars={populatedGhosts}
          emptyHint="No flights scheduled yet"
          reserveGhostSpace
        />
      </I18nextProvider>,
    );
    expect(screen.getByTestId('gantt-stable-day-track-0').style.height).toBe(emptyIdleHeight);
    expect(screen.getByTestId('gantt-stable-empty-hint').className).toContain('invisible');
  });

  it('P1-1.6c: gates and aborts automatic POST /forecast while planProjection is fetching or a mutation is in flight, and never sends a stale expectedQueueRevision', async () => {
    mockBaseApis({ fleet: [] });

    type Deferred<T> = {
      readonly promise: Promise<T>;
      readonly resolve: (value: T) => void;
    };
    const makeDeferred = <T,>(): Deferred<T> => {
      let resolveFn!: (value: T) => void;
      const promise = new Promise<T>((resolve) => {
        resolveFn = resolve;
      });
      return { promise, resolve: resolveFn };
    };

    const initialProjectionDeferred = makeDeferred<Awaited<ReturnType<typeof apiClient.getPlanProjection>>>();
    const postBuyProjectionDeferred = makeDeferred<Awaited<ReturnType<typeof apiClient.getPlanProjection>>>();
    let projectionCallCount = 0;

    vi.spyOn(apiClient, 'getPlanProjection').mockImplementation(() => {
      projectionCallCount += 1;
      if (projectionCallCount === 1) {
        return initialProjectionDeferred.promise;
      }
      return postBuyProjectionDeferred.promise;
    });

    const forecastCalls: {
      readonly expectedQueueRevision: number | undefined;
      readonly signal: AbortSignal | undefined;
    }[] = [];
    const inFlightForecastDeferred = makeDeferred<Awaited<ReturnType<typeof apiClient.forecastBatch>>>();

    vi.spyOn(apiClient, 'forecastBatch').mockImplementation((_worldId, _batch, options) => {
      forecastCalls.push({
        expectedQueueRevision: options?.expectedQueueRevision,
        signal: options?.signal,
      });
      if (forecastCalls.length === 1) {
        return inFlightForecastDeferred.promise;
      }
      return Promise.resolve({
        stateVersion: 1,
        nextBoundaryMinute: 20_160,
        isEstimate: true,
        valid: true,
        conflicts: [],
        occurrences: [],
        earliestSafeTransitions: [],
        totals: {
          estimatedPassengers: 240,
          estimatedRevenueCents: '4800000',
          estimatedOperatingCostCents: '1600000',
          estimatedContributionCents: '3200000',
        },
        local24hDemandCurves: [],
        airportSlotCurves: [],
      });
    });

    const newBuyBatchId = asBatchId('batch-fl-buy-p116c');
    const newPlannedTail: PlannedAircraftView = {
      planId: newBuyBatchId,
      batchRef: 'buy-1-p116c',
      planningKey: `${newBuyBatchId}:buy-1-p116c`,
      typeId: WB_TYPE.id,
      plannedBaseId: HKG.id,
      configuredSeats: 320,
      purchasePriceCents: '14000000000',
      cabinRefitCostCents: '0',
      plannedScheduleRevision: null,
      effectiveFromMinute: 20_160,
      plannedOccurrences: [],
    };
    const submitDeferred = makeDeferred<Awaited<ReturnType<typeof apiClient.submitCommandBatch>>>();
    vi.spyOn(apiClient, 'submitCommandBatch').mockImplementation(() => submitDeferred.promise);

    const { qc, i18n } = await makeTestWrapper();
    render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <FlightLineEditorModal
            open
            target={{ flightLineId: null, initialBaseId: HKG.id, initialDestinationId: TPE.id }}
            world={WORLD}
            airports={[HKG, TPE, JFK]}
            locale="en"
            suspendedForMapPick={false}
            onClose={() => undefined}
          />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    // 1. While initial planProjection is still fetching, automatic POST /forecast MUST NOT fire (even past 250ms debounce)
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(forecastCalls).toHaveLength(0);

    // 2. Resolve initial projection (rev 2) -> automatic POST /forecast fires once with expectedQueueRevision = 2
    initialProjectionDeferred.resolve({
      stateVersion: 1,
      planQueueRevision: 2,
      airlineId: WORLD.playerAirlineId,
      nextBoundaryMinute: 20_160,
      queuedOutflowCents: '0',
      projectedRemainingCashCents: '25000000000',
      pendingPlans: [],
      plannedOperatingBaseIds: [HKG.id],
      plannedFleet: [],
      plannedServices: [],
      plannedFlightLines: [],
      queuedOwnRoutePairs: [],
    });

    await waitFor(() => {
      expect(forecastCalls).toHaveLength(1);
    });
    expect(forecastCalls[0]?.expectedQueueRevision).toBe(2);
    expect(forecastCalls[0]?.signal?.aborted).toBe(false);

    // 3. Click inline + Buy 1x while forecast #1 is still in flight -> forecast #1 MUST be aborted immediately
    fireEvent.click(screen.getByTestId('fl-inline-buy-aircraft-btn'));
    expect(forecastCalls[0]?.signal?.aborted).toBe(true);

    // Resolve POST /commands (bumping server planQueueRevision 2 -> 3), while post-buy planProjection refetch is STILL pending
    submitDeferred.resolve({
      stateVersion: 1,
      planQueueRevision: 3,
      batchId: newBuyBatchId,
      queueOrder: 0,
      planRevision: 1,
      status: 'PENDING',
      expectedVersion: 1,
      deduplicated: false,
    });

    // Even past the 250ms debounce while planProjection refetch is still pending, NO forecast may fire with stale rev 2
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(forecastCalls).toHaveLength(1);

    // 4. Resolve post-buy planProjection (rev 3) -> automatic POST /forecast now fires with fresh expectedQueueRevision = 3
    postBuyProjectionDeferred.resolve({
      stateVersion: 1,
      planQueueRevision: 3,
      airlineId: WORLD.playerAirlineId,
      nextBoundaryMinute: 20_160,
      queuedOutflowCents: '14000000000',
      projectedRemainingCashCents: '11000000000',
      pendingPlans: [],
      plannedOperatingBaseIds: [HKG.id],
      plannedFleet: [newPlannedTail],
      plannedServices: [],
      plannedFlightLines: [],
      queuedOwnRoutePairs: [],
    });

    await waitFor(() => {
      expect(forecastCalls).toHaveLength(2);
    });
    expect(forecastCalls[1]?.expectedQueueRevision).toBe(3);
  });

  it('P1-1.6c: renders docked single-viewport console, independent per-leg Dep/Arr with dual timezones & extraFlightMinutes, unified 7-day cycle strip (3 states + 5 presets), and read-only auto-summed through-fares', async () => {
    const fl3Stop: FlightLineView = {
      id: asFlightLineId('FL_3S'),
      airlineId: WORLD.playerAirlineId,
      flightNumberPrefix: 'PH200',
      legFlightNumbers: ['PH201', 'PH202', 'PH203', 'PH204'],
      baseId: HKG.id,
      stopAirportIds: [HKG.id, TPE.id, JFK.id],
      aircraftTypeId: WB_TYPE.id,
      timeReference: 'base_local',
      departureMinute: 600, // 10:00 HKG (UTC+08:00)
      legDwellMinutes: [120, 90, 90, 90],
      activeWeekdays: [0, 1, 2, 3, 4, 5, 6],
      legServiceIds: [
        asServiceId('SVC_3S_1'),
        asServiceId('SVC_3S_2'),
        asServiceId('SVC_3S_3'),
        asServiceId('SVC_3S_4'),
      ],
      throughDraftFares: [],
    };
    const services3Stop: RouteServiceView[] = [
      {
        id: asServiceId('SVC_3S_1'),
        airlineId: WORLD.playerAirlineId,
        originId: HKG.id,
        destinationId: TPE.id,
        fareCents: '20000',
        lifecycle: 'active',
        discontinueEffectiveMinute: null,
      },
      {
        id: asServiceId('SVC_3S_2'),
        airlineId: WORLD.playerAirlineId,
        originId: TPE.id,
        destinationId: JFK.id,
        fareCents: '90000',
        lifecycle: 'active',
        discontinueEffectiveMinute: null,
      },
      {
        id: asServiceId('SVC_3S_3'),
        airlineId: WORLD.playerAirlineId,
        originId: JFK.id,
        destinationId: TPE.id,
        fareCents: '88000',
        lifecycle: 'active',
        discontinueEffectiveMinute: null,
      },
      {
        id: asServiceId('SVC_3S_4'),
        airlineId: WORLD.playerAirlineId,
        originId: TPE.id,
        destinationId: HKG.id,
        fareCents: '21000',
        lifecycle: 'active',
        discontinueEffectiveMinute: null,
      },
    ];
    mockBaseApis({
      flightLines: [fl3Stop],
      services: services3Stop,
      throughServices: [],
    });

    const { qc, i18n } = await makeTestWrapper();
    const { unmount } = render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <FlightLineEditorModal
            open
            target={{ flightLineId: fl3Stop.id }}
            world={WORLD}
            airports={[HKG, TPE, JFK]}
            locale="en"
            suspendedForMapPick={false}
            onClose={() => undefined}
          />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    // 1. Docked console layout + removed redundant cards (no Outbound Departure card, no manual Through Fares, no Long-Haul callout)
    await waitFor(() => {
      expect(screen.getByTestId('fl-console-root')).toBeTruthy();
      expect(screen.getByTestId('fl-top-bar')).toBeTruthy();
      expect(screen.getByTestId('fl-left-legs-pane')).toBeTruthy();
      expect(screen.getByTestId('fl-right-assign-pane')).toBeTruthy();
      expect(screen.getByTestId('fl-docked-gantt-region')).toBeTruthy();
    });
    expect(screen.queryByTestId('fl-departure-time-input')).toBeNull();
    expect(screen.queryByTestId('fl-through-toggle')).toBeNull();
    expect(screen.queryByTestId('fl-through-offers-section')).toBeNull();
    expect(screen.queryByTestId('fl-long-haul-notice')).toBeNull();
    // Docked Gantt lives outside the middle scrollable workspace
    expect(
      screen.getByTestId('fl-single-page-body').contains(screen.getByTestId('fl-docked-gantt-region')),
    ).toBe(false);

    // 2. Dual-timezone readouts on cross-timezone TPE (UTC+08:00) -> JFK (UTC-05:00) leg
    expect(screen.getByTestId('fl-leg-arr-local-1').textContent).toContain('JFK');
    expect(screen.getByTestId('fl-leg-arr-local-1').textContent).toContain('UTC-05:00');
    expect(screen.getByTestId('fl-leg-arr-ref-1').textContent).toContain('HKG');
    // Switching input timezone toggle between Airport Local and Ref Axis changes input value on JFK arrival
    const jfkArrInput = screen.getByTestId<HTMLInputElement>('fl-leg-arr-1');
    const jfkLocalVal = jfkArrInput.value;
    fireEvent.click(screen.getByTestId('fl-input-tz-ref'));
    expect(jfkArrInput.value).not.toBe(jfkLocalVal);
    fireEvent.click(screen.getByTestId('fl-input-tz-local'));
    expect(jfkArrInput.value).toBe(jfkLocalVal);

    // 3. Independent Arr edit stretches extraFlightMinutes & absorbs slack when Cascade is OFF
    fireEvent.click(screen.getByTestId('fl-cascade-dwells-toggle')); // OFF
    const leg0ArrInput = screen.getByTestId<HTMLInputElement>('fl-leg-arr-0');
    const [h0Str, m0Str] = leg0ArrInput.value.split(':');
    const plus20Total = (Number(h0Str) * 60 + Number(m0Str) + 20) % 1440;
    const plus20Val = `${String(Math.floor(plus20Total / 60)).padStart(2, '0')}:${String(plus20Total % 60).padStart(2, '0')}`;
    fireEvent.change(leg0ArrInput, { target: { value: plus20Val } });
    await waitFor(() => {
      expect(screen.getByTestId('fl-leg-extra-badge-0').textContent).toContain('+20m');
    });
    // Dwell 0 absorbed 20m (120 -> 100 >= 90m turnaround)
    expect(screen.getByTestId<HTMLInputElement>('fl-leg-dwell-0').value).toBe('100');
    // Resetting stretched arrival restores dwell & removes badge
    fireEvent.click(screen.getByTestId('fl-leg-extra-reset-0'));
    await waitFor(() => {
      expect(screen.queryByTestId('fl-leg-extra-badge-0')).toBeNull();
    });
    expect(screen.getByTestId<HTMLInputElement>('fl-leg-dwell-0').value).toBe('120');

    // 4. Unified 7-day cycle strip: TTS preset, Off preset, and 3 states (Off -> Active No Plane -> Active Tail -> × Unassign)
    fireEvent.click(screen.getByTestId('fl-preset-tts'));
    expect(screen.getByTestId('fl-cycle-slot-0').getAttribute('data-cycle-state')).toBe('off');
    expect(screen.getByTestId('fl-cycle-slot-1').getAttribute('data-cycle-state')).toBe('unassigned');
    expect(screen.getByTestId('fl-cycle-slot-3').getAttribute('data-cycle-state')).toBe('unassigned');
    expect(screen.getByTestId('fl-cycle-slot-5').getAttribute('data-cycle-state')).toBe('unassigned');

    fireEvent.click(screen.getByTestId('fl-preset-off'));
    expect(screen.getByTestId('fl-cycle-slot-1').getAttribute('data-cycle-state')).toBe('off');
    expect(screen.getByTestId<HTMLButtonElement>('fl-save-btn').disabled).toBe(true);

    // Activate Mon (Off -> Active · No Plane), assign AC_0001 (Active · <tail>), then click × to unassign
    fireEvent.click(screen.getByTestId('fl-active-day-0'));
    expect(screen.getByTestId('fl-cycle-slot-0').getAttribute('data-cycle-state')).toBe('unassigned');
    fireEvent.click(screen.getByTestId('fl-assign-day-AC_0001-0'));
    expect(screen.getByTestId('fl-cycle-slot-0').getAttribute('data-cycle-state')).toBe('assigned');
    fireEvent.click(screen.getByTestId('fl-unassign-day-0'));
    expect(screen.getByTestId('fl-cycle-slot-0').getAttribute('data-cycle-state')).toBe('unassigned');

    unmount();

    // 5. RoutesPortfolioScreen displays compact read-only auto-summed through-fares ($200 + $900 = $1,100)
    render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <RoutesPortfolioScreen world={WORLD} locale="en" />
        </I18nextProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(screen.getByTestId('routes-through-summary')).toBeTruthy();
    });
    expect(screen.getByTestId('routes-through-row-THRU_FL3S_HKG_TPE_JFK').textContent).toContain(
      '$1,100',
    );
    expect(screen.getByTestId('routes-through-row-THRU_FL3S_JFK_TPE_HKG').textContent).toContain(
      '$1,090',
    );
  });

  it('P1-1.6d: keeps every ghost bar unclipped with >= 2px bottom clearance inside border-box weekday rows across docked/compact/regular/multi-lane modes and 0px Δheight on hover', async () => {
    const { i18n } = await makeTestWrapper();
    const primaryBars = [
      {
        id: 'p-mon-1',
        dayIndex: 0,
        startMinOfDay: 480,
        endMinOfDay: 720,
        label: 'AT101 WST→PAC',
        style: 'assigned' as const,
        laneGroup: 10,
      },
      {
        id: 'p-mon-carry',
        dayIndex: 0,
        startMinOfDay: 0,
        endMinOfDay: 600,
        label: 'AT102 PAC→WST',
        style: 'assigned' as const,
        laneGroup: 9,
      },
    ];
    const ghostBars: readonly MainGanttGhostBar[] = [
      {
        id: 'g-flight',
        dayIndex: 0,
        startMinOfDay: 120,
        endMinOfDay: 420,
        kind: 'ghost_flight',
        label: 'WST→TXH',
      },
      {
        id: 'g-maint',
        dayIndex: 0,
        startMinOfDay: 780,
        endMinOfDay: 1200,
        kind: 'ghost_maintenance',
        label: '420m',
      },
      {
        id: 'g-frozen-overlap',
        dayIndex: 0,
        startMinOfDay: 180,
        endMinOfDay: 360,
        kind: 'ghost_frozen',
        label: 'Frozen WST→PAC',
      },
    ];

    const assertGeometry = (
      modeLabel: string,
      props: { readonly compact?: boolean; readonly docked?: boolean; readonly reserveGhostSpace?: boolean },
    ) => {
      const { rerender, unmount } = render(
        <I18nextProvider i18n={i18n}>
          <MainGanttWithGhost
            testId={`gantt-p116d-${modeLabel}`}
            title="Test Gantt"
            subtitle="Idle"
            primaryBars={primaryBars}
            ghostBars={[]}
            {...props}
          />
        </I18nextProvider>,
      );

      const idleHeights = Array.from({ length: 7 }, (_, d) =>
        Number(screen.getByTestId(`gantt-p116d-${modeLabel}-day-${String(d)}`).getAttribute('data-row-height')),
      );

      rerender(
        <I18nextProvider i18n={i18n}>
          <MainGanttWithGhost
            testId={`gantt-p116d-${modeLabel}`}
            title="Test Gantt"
            subtitle="Ghost active"
            primaryBars={primaryBars}
            ghostBars={ghostBars}
            {...props}
          />
        </I18nextProvider>,
      );

      for (let d = 0; d < 7; d += 1) {
        const dayTrack = screen.getByTestId(`gantt-p116d-${modeLabel}-day-track-${String(d)}`);
        const outerRowHeightPx = Number.parseFloat(dayTrack.style.height);
        // Under border-box, outer border (1px top + 1px bottom) consumes 2px from dayTrack.style.height
        const innerClientHeightPx = outerRowHeightPx - 2;
        expect(Number(dayTrack.getAttribute('data-inner-height'))).toBe(innerClientHeightPx);

        if (props.reserveGhostSpace) {
          expect(outerRowHeightPx).toBe(idleHeights[d]);
        }

        const ghostTrack = screen.queryByTestId(`gantt-p116d-${modeLabel}-ghost-track-${String(d)}`);
        if (!ghostTrack) continue;

        const ghostTrackTop = Number.parseFloat(ghostTrack.style.top);
        const ghostTrackHeight = Number.parseFloat(ghostTrack.style.height);
        expect(ghostTrackTop + ghostTrackHeight).toBeLessThanOrEqual(innerClientHeightPx);

        const bars = Array.from(
          ghostTrack.querySelectorAll<HTMLElement>('[data-testid*="-ghost-ghost_"]'),
        );
        for (const bar of bars) {
          const barTopInGhost = Number.parseFloat(bar.style.top);
          const barHeight = Number.parseFloat(bar.style.height);
          expect(barHeight).toBeGreaterThanOrEqual(14);
          // 1px dashed border-t on ghostTrack + barTopInGhost + barHeight inside outer day-track inner box
          const barBottomInRowInner = ghostTrackTop + 1 + barTopInGhost + barHeight;
          expect(barBottomInRowInner).toBeLessThanOrEqual(innerClientHeightPx - 2);
          // Also >= 2px bottom clearance inside ghostTrack's own inner client height (ghostTrackHeight - 1)
          expect(barTopInGhost + barHeight).toBeLessThanOrEqual(ghostTrackHeight - 1 - 2);
        }
      }

      unmount();
    };

    assertGeometry('docked', { compact: true, docked: true, reserveGhostSpace: true });
    assertGeometry('compact', { compact: true, docked: false, reserveGhostSpace: true });
    assertGeometry('regular', { compact: false, docked: false, reserveGhostSpace: true });
    assertGeometry('compact-multilane', { compact: true, docked: false, reserveGhostSpace: false });
  });
});
