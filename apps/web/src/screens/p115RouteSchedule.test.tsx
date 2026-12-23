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
  asRevisionId,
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
import { AirportModal } from '../components/AirportModal.js';
import { AviationStatusIcon } from '../components/AviationStatusIcon.js';
import { DurationStepInput } from '../components/DurationStepInput.js';
import { EnvelopeIssueIcon } from '../components/EnvelopeIssueIcon.js';
import { FlightLineEditorModal } from '../components/FlightLineEditorModal.js';
import { GameHUD } from '../components/GameHUD.js';
import { MainGanttWithGhost } from '../components/MainGanttWithGhost.js';
import { QueuedPlansModal } from '../components/QueuedPlansModal.js';
import { SinglePairModal } from '../components/SinglePairModal.js';
import { TimeStepInput } from '../components/TimeStepInput.js';
import { createWebI18n } from '../i18n/index.js';
import { useAppStore } from '../state/useAppStore.js';
import type { MainGanttGhostBar } from './flightLineHelpers.js';
import {
  buildFlightLineDayRotations,
  computeFlightLineCycleUtcDeparture,
  computeFlightLineTimings,
} from './flightLineHelpers.js';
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
    clockMode: 'weekly',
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
  airports?: readonly PublicAirportView[];
  aircraftTypes?: readonly AircraftTypeFixture[];
  fleet?: readonly OwnAircraftView[];
  plannedFleet?: readonly PlannedAircraftView[];
  pendingPlans?: readonly PendingPlanSummaryView[];
  flightLines?: readonly FlightLineView[];
  plannedFlightLines?: readonly FlightLineView[];
  services?: readonly RouteServiceView[];
  throughServices?: readonly RouteThroughServiceView[];
}) {
  const airports = [...(overrides?.airports ?? [HKG, TPE, JFK])];
  const aircraftTypes = [...(overrides?.aircraftTypes ?? [WB_TYPE, NB_TYPE])];
  vi.spyOn(apiClient, 'listAirports').mockResolvedValue({
    stateVersion: 1,
    catalogId: WORLD.catalogId,
    catalogVersion: WORLD.catalogVersion,
    total: airports.length,
    page: 1,
    pageSize: 5000,
    airports,
  });
  vi.spyOn(apiClient, 'getFleet').mockResolvedValue({
    stateVersion: 1,
    airlineId: WORLD.playerAirlineId,
    nextBoundaryMinute: 20_160,
    aircraftTypes,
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

    // P1-1.7: single unified Edit button (no duplicate Edit / Assign Planes CTA)
    expect(screen.queryByTestId('route-assign-fl-SVC_FL01_HKG_JFK')).toBeNull();
    const editBtn = screen.getByTestId('route-edit-fl-SVC_FL01_HKG_JFK');
    expect(editBtn.textContent.trim()).toBe('Edit');

    fireEvent.click(editBtn);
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

    // P1-1.7: My Flights tab shows ONE unified table (both HKG->JFK and JFK->HKG legs of SAMPLE_FL, no split two-section duplication) and single Edit button
    await waitFor(() => {
      expect(screen.getByTestId('pair-tab-own').textContent).toContain('(2)');
    });
    fireEvent.click(screen.getByTestId('pair-tab-own'));
    await waitFor(() => {
      expect(screen.getByTestId('pair-own-flights-table')).toBeTruthy();
      expect(screen.getByTestId('pair-own-flight-row-SVC_FL01_HKG_JFK')).toBeTruthy();
      expect(screen.getByTestId('pair-own-flight-row-SVC_FL01_JFK_HKG')).toBeTruthy();
      expect(screen.getByTestId('pair-own-edit-SVC_FL01_HKG_JFK')).toBeTruthy();
    });
    expect(screen.queryByTestId('pair-patterns-list')).toBeNull();
    expect(screen.queryByTestId('pair-assign-aircraft-btn-SVC_FL01_HKG_JFK')).toBeNull();
    expect(screen.getByTestId('pair-own-edit-SVC_FL01_HKG_JFK').textContent.trim()).toBe('Edit');

    fireEvent.click(screen.getByTestId('pair-own-edit-SVC_FL01_HKG_JFK'));
    expect(useAppStore.getState().flightLineEditorTarget).toEqual({
      flightLineId: SAMPLE_FL.id,
      initialServiceId: asServiceId('SVC_FL01_HKG_JFK'),
      initialBaseId: HKG.id,
      initialDestinationId: JFK.id,
      initialStep: 1,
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
    // P1-1.6g: Projected cash dropped from $250M to $110M < $140M WB_TYPE price ->
    // inline Buy button is removed and replaced with insufficient_cash SVG icon + tooltip!
    expect(screen.queryByTestId('fl-inline-buy-aircraft-btn')).toBeNull();
    const cashIcon = screen.getByTestId('fl-inline-buy-cash-icon');
    expect(cashIcon.getAttribute('data-icon-category')).toBe('insufficient_cash');
    fireEvent.mouseEnter(cashIcon);
    await waitFor(() => {
      expect(screen.getByTestId('envelope-issue-tooltip').textContent).toContain('30,000,000');
    });
  });

  it('P1-1.6g: renders insufficient_cash SVG icons instead of disabled Buy buttons in AircraftMarketPicker and FleetScreen Inspector', async () => {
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
    expect(nbBuyBtn.disabled).toBe(false);
    // WB_TYPE ($140M > $60M): no disabled Buy button, only insufficient_cash icon!
    expect(screen.queryByTestId(`buy-aircraft-${WB_TYPE.id}`)).toBeNull();
    const wbCashIcon = screen.getByTestId(`aircraft-buy-cash-icon-${WB_TYPE.id}`);
    expect(wbCashIcon.getAttribute('data-icon-category')).toBe('insufficient_cash');
    fireEvent.mouseEnter(wbCashIcon);
    await waitFor(() => {
      expect(screen.getByTestId('envelope-issue-tooltip').textContent).toContain('80,000,000');
    });
    unmount();

    render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <FleetScreen world={lowCashWorld} locale="en" mode="aircraft" />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    // FleetScreen defaults inspected aircraft to aircraftTypes[0] = WB_TYPE ($140M > $60M) -> icon only
    await waitFor(() => {
      expect(screen.queryByTestId('aircraft-inspector-buy-btn')).toBeNull();
      expect(
        screen.getByTestId('inspector-cash-blocked-icon').getAttribute('data-icon-category'),
      ).toBe('insufficient_cash');
    });
    // Clicking NB_TYPE row ($50M <= $60M) shows clickable Inspector Buy button
    fireEvent.click(screen.getByTestId(`aircraft-catalog-row-${NB_TYPE.id}`));
    await waitFor(() => {
      expect(screen.getByTestId<HTMLButtonElement>('aircraft-inspector-buy-btn').disabled).toBe(
        false,
      );
      expect(screen.queryByTestId('inspector-cash-blocked-icon')).toBeNull();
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

    // Plans #1 and #2 must NOT render a disabled Cancel button or LIFO caption; only #3 (newest) renders Cancel Plan
    expect(screen.queryByTestId(`queued-plan-cancel-${plan1Id}`)).toBeNull();
    expect(screen.queryByTestId(`queued-plan-cancel-${plan2Id}`)).toBeNull();
    expect(screen.getByTestId<HTMLButtonElement>(`queued-plan-cancel-${plan3Id}`).disabled).toBe(false);
    expect(screen.queryByTestId(`queued-plan-lifo-hint-${plan1Id}`)).toBeNull();
    expect(screen.queryByTestId(`queued-plan-lifo-hint-${plan2Id}`)).toBeNull();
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
        kind: 'ghost_fit',
        label: 'FL_03 Fit',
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

    // 2. RT-4c: Same-timezone base/TPE legs (UTC+08:00) have 0 subtitles, while cross-timezone JFK legs (Leg 1 Arr) show compact offset-free HKG clock subtitle
    expect(screen.queryByTestId('fl-leg-dep-sub-0')).toBeNull();
    expect(screen.queryByTestId('fl-leg-arr-sub-0')).toBeNull();
    expect(screen.getByTestId('fl-leg-arr-sub-1').textContent).toContain('HKG ');
    expect(screen.getByTestId('fl-leg-arr-sub-1').textContent).not.toContain('UTC+');
    expect(screen.queryByTestId('fl-leg-dep-local-0')).toBeNull();
    expect(screen.queryByTestId('fl-leg-dep-ref-0')).toBeNull();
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
    fireEvent.blur(leg0ArrInput);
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
        id: 'g-fit',
        dayIndex: 0,
        startMinOfDay: 780,
        endMinOfDay: 1200,
        kind: 'ghost_fit',
        label: 'WST→EST',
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

  it('P1-1.6e: enforces High-Plateau certification priority with portaled tooltips, fixed-width model trigger, zero Fits Route & zero raw enum codes in FlightLineEditorModal', async () => {
    const BOG: PublicAirportView = {
      ...TPE,
      id: asAirportId('APT_BOG'),
      iataCode: 'BOG',
      icaoCode: 'SKBO',
      name: 'El Dorado International',
      city: 'Bogota',
      country: 'CO',
      elevationMeters: 2_548,
      longestRunwayMeters: 3_800,
      plateauCategory: 'high_plateau',
      latitudeMicrodeg: 4_701_594,
      longitudeMicrodeg: -74_146_947,
    };
    const JFK_NEAR: PublicAirportView = {
      ...HKG,
      id: asAirportId('APT_JFK'),
      iataCode: 'JFK',
      icaoCode: 'KJFK',
      name: 'John F. Kennedy International',
      city: 'New York',
      country: 'US',
      elevationMeters: 4,
      longestRunwayMeters: 4_423,
      plateauCategory: 'standard',
      latitudeMicrodeg: 40_639_751,
      longitudeMicrodeg: -73_778_925,
    };
    const UNCERT_REAL: AircraftTypeFixture = {
      ...NB_TYPE,
      id: asAircraftTypeId('AC_B737_800'),
      modelCode: 'B737-800',
      name: 'Boeing 737-800',
      breguetRangeKm: 20_000,
      bareEmptyWeightKg: 38_800,
      operatingEmptyWeightKg: 41_413,
      maxZeroFuelWeightKg: 62_730,
      maxTakeoffWeightKg: 79_010,
      maxLandingWeightKg: 66_360,
      maxFuelCapacityKg: 20_894,
      takeoffRunwayMtowSlMeters: 2_150,
      landingRunwayMlwSlMeters: 1_630,
      cabinLengthCm: 2_800,
      cabinWidthCm: 354,
      aisleCount: 1,
      standardEconomyAbreast: 6,
      maxEconomyAbreast: 6,
      maxExitSeats: 189,
      taxiFuelKg: 250,
      climbFuelFractionPpm: 25_000,
      landingFuelFractionPpm: 15_000,
      reserveFuelFractionPpm: 50_000,
      watFlatRatedAltitudeMeters: 1_200,
      watClimbWeightLossPpmPerMeter: 55,
      highPlateauCertified: false,
    };
    const CERT_REAL: AircraftTypeFixture = {
      ...UNCERT_REAL,
      id: asAircraftTypeId('AC_A320NEO'),
      modelCode: 'A320neo',
      name: 'Boeing 747-8 Intercontinental', // long 29-char name to verify fixed-width trigger stability
      breguetRangeKm: 28_000,
      watFlatRatedAltitudeMeters: 3_000,
      highPlateauCertified: true,
    };

    const hpWorld: WorldSummaryResponse = {
      ...WORLD,
      player: {
        ...WORLD.player,
        homeAirportId: JFK_NEAR.id,
        operatingBaseIds: [JFK_NEAR.id],
      },
    };
    mockBaseApis({
      airports: [JFK_NEAR, BOG],
      aircraftTypes: [UNCERT_REAL, CERT_REAL],
      fleet: [],
      services: [],
    });

    const { qc, i18n } = await makeTestWrapper();
    render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <FlightLineEditorModal
            open
            target={{ flightLineId: null, initialBaseId: JFK_NEAR.id, initialDestinationId: BOG.id }}
            world={hpWorld}
            airports={[JFK_NEAR, BOG]}
            locale="en"
            suspendedForMapPick={false}
            onClose={() => undefined}
          />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('fl-model-picker-toggle').textContent).toContain(CERT_REAL.name);
    });

    // 1. Model trigger uses fixed constant width class (`w-[356px]`) and initially auto-picks CERT_REAL with zero "Fits Route" badge
    const triggerBtn = screen.getByTestId('fl-model-picker-toggle');
    expect(triggerBtn.className).toContain('w-[356px]');
    expect(screen.queryByTestId('fl-model-compat-icon')).toBeNull();
    expect(screen.getByTestId('flight-line-editor-modal').textContent).not.toContain('Fits Route');

    // 2. Open model picker: compatible CERT_REAL is sorted at top & selectable; hard-incompatible UNCERT_REAL is sorted to bottom as aria-disabled="true" with working red high_plateau tooltip
    fireEvent.click(triggerBtn);
    const modelCards = screen.getAllByRole('option');
    expect(modelCards[0]?.getAttribute('data-testid')).toBe(`fl-model-card-${CERT_REAL.id}`);
    expect(modelCards[modelCards.length - 1]?.getAttribute('data-testid')).toBe(
      `fl-model-card-${UNCERT_REAL.id}`,
    );
    const uncertCard = screen.getByTestId(`fl-model-card-${UNCERT_REAL.id}`);
    expect(uncertCard.getAttribute('aria-disabled')).toBe('true');

    const uncertIcon = screen.getByTestId(`fl-model-card-issue-${UNCERT_REAL.id}`);
    expect(uncertIcon.getAttribute('data-issue-kind')).toBe('HIGH_PLATEAU_UNCERTIFIED');
    expect(uncertIcon.getAttribute('data-icon-category')).toBe('high_plateau');
    expect(uncertIcon.getAttribute('data-icon-variant')).toBe('blocked');
    expect(screen.queryByTestId(`fl-model-card-issue-${CERT_REAL.id}`)).toBeNull();

    // Clicking disabled incompatible model does NOT change selection away from CERT_REAL
    fireEvent.click(uncertCard);
    expect(triggerBtn.textContent).toContain(CERT_REAL.name);

    // 3. Zero raw enum strings and zero "Fits Route" text anywhere in rendered modal text
    const modalText = screen.getByTestId('flight-line-editor-modal').textContent;
    expect(modalText).not.toContain('Fits Route');
    expect(modalText).not.toContain('MTOW_OR_ORIGIN_RUNWAY');
    expect(modalText).not.toContain('MLW_OR_DEST_RUNWAY');
    expect(modalText).not.toContain('RANGE_EXCEEDED');
    expect(modalText).not.toContain('MZFW_EXCEEDED');
    expect(modalText).not.toContain('HIGH_PLATEAU_UNCERTIFIED');

    // 4. Hovering the red icon inside the disabled row opens viewport-portaled tooltip in document.body explaining BOG 2,548 m
    fireEvent.mouseEnter(uncertIcon);
    const tooltip = screen.getByTestId('envelope-issue-tooltip');
    expect(tooltip.parentElement).toBe(document.body);
    expect(tooltip.style.position).toBe('fixed');
    expect(tooltip.textContent).toContain('Not High-Plateau Certified');
    expect(tooltip.textContent).toContain('BOG');
    expect(tooltip.textContent).toContain('2,548');
    fireEvent.mouseLeave(uncertIcon);
    expect(screen.queryByTestId('envelope-issue-tooltip')).toBeNull();

    // 5. Certified model has zero warning icon, zero "Fits Route" text, and Save enabled
    fireEvent.click(screen.getByTestId(`fl-model-card-${CERT_REAL.id}`));
    await waitFor(() => {
      expect(screen.queryByTestId('fl-model-compat-icon')).toBeNull();
      expect(screen.getByTestId<HTMLButtonElement>('fl-save-btn').disabled).toBe(false);
    });
    expect(screen.getByTestId('flight-line-editor-modal').textContent).not.toContain('Fits Route');
  });

  it('P1-1.6e: renders SinglePairModal corridor/own metrics and RoutesPortfolioScreen My Routes & All Routes with strict rival financial redaction', async () => {
    const rivalId = asAirlineId('AIRLINE_AI_1');
    const ownSvcId = asServiceId('SVC_OWN_HKG_TPE');
    const rivalSvcId = asServiceId('SVC_RIVAL_HKG_TPE');
    const pairDetail: RoutePairDetailResponse = {
      stateVersion: 1,
      planQueueRevision: 2,
      simMinute: 10_080,
      nextBoundaryMinute: 20_160,
      pairKey: `${HKG.id}|${TPE.id}`,
      airportAId: HKG.id,
      airportBId: TPE.id,
      distanceMeters: 806_000,
      airportA: HKG,
      airportB: TPE,
      demandAtoB: {
        originId: HKG.id,
        destinationId: TPE.id,
        originUtcOffsetMinutes: 480,
        weeklyPotentialDemand: '2800',
        hourly: Array.from({ length: 24 }, (_, h) => ({
          localHour: h,
          leisureDemand: '5',
          businessDemand: '3',
          premiumDemand: '2',
          totalDemand: '10',
        })),
      },
      demandBtoA: {
        originId: TPE.id,
        destinationId: HKG.id,
        originUtcOffsetMinutes: 480,
        weeklyPotentialDemand: '2800',
        hourly: Array.from({ length: 24 }, (_, h) => ({
          localHour: h,
          leisureDemand: '5',
          businessDemand: '3',
          premiumDemand: '2',
          totalDemand: '10',
        })),
      },
      marketShare: {
        latestWeekIndex: 0,
        aToB: [
          { airlineId: WORLD.playerAirlineId, airlineName: WORLD.player.name, relationship: 'own', marketShareBps: 6_000 },
          { airlineId: rivalId, airlineName: 'Rival Air', relationship: 'rival', marketShareBps: 4_000 },
        ],
        bToA: [],
      },
      totals: {
        airlineCount: 2,
        ownAirlineActive: true,
        partnerAirlineCount: 0,
        rivalAirlineCount: 1,
        weeklyCommittedFlights: 14,
        weeklyQueuedOwnFlights: 0,
      },
      corridorSummary: {
        both: {
          activeAirlines: 2,
          weeklyFlights: 14,
          weeklyCommittedFlights: 14,
          weeklyQueuedFlights: 0,
          weeklySeatCapacity: 2_520,
          weeklyOdDemand: 5_600,
          lastWeekOfferedSeats: '2520',
          lastWeekBoardedPassengers: '2016',
          lastWeekLoadFactorBps: 8_000,
          byAirline: [
            {
              airlineId: WORLD.playerAirlineId,
              airlineName: WORLD.player.name,
              relationship: 'own',
              weeklyFlights: 7,
              weeklySeatCapacity: 1_260,
              capacityShareBps: 5_000,
              lastWeekOfferedSeats: '1260',
              lastWeekBoardedPassengers: '1071',
              lastWeekLoadFactorBps: 8_500,
              odMarketShareBps: 6_000,
            },
            {
              airlineId: rivalId,
              airlineName: 'Rival Air',
              relationship: 'rival',
              weeklyFlights: 7,
              weeklySeatCapacity: 1_260,
              capacityShareBps: 5_000,
              lastWeekOfferedSeats: '1260',
              lastWeekBoardedPassengers: '945',
              lastWeekLoadFactorBps: 7_500,
              odMarketShareBps: 4_000,
            },
          ],
          ownSummary: {
            weeklyFlights: 7,
            weeklyCommittedFlights: 7,
            weeklyQueuedFlights: 0,
            weeklySeatCapacity: 1_260,
            capacityShareBps: 5_000,
            odMarketShareBps: 6_000,
            lastWeekOfferedSeats: '1260',
            lastWeekBoardedPassengers: '1071',
            lastWeekLoadFactorBps: 8_500,
            lastWeekRevenueCents: '20000000',
            lastWeekOperatingCostCents: '14000000',
            lastWeekContributionCents: '6000000',
            lastWeekProfitMarginBps: 3_000,
          },
        },
        aToB: {
          activeAirlines: 2,
          weeklyFlights: 14,
          weeklyCommittedFlights: 14,
          weeklyQueuedFlights: 0,
          weeklySeatCapacity: 2_520,
          weeklyOdDemand: 2_800,
          lastWeekOfferedSeats: '2520',
          lastWeekBoardedPassengers: '2016',
          lastWeekLoadFactorBps: 8_000,
          byAirline: [],
          ownSummary: {
            weeklyFlights: 7,
            weeklyCommittedFlights: 7,
            weeklyQueuedFlights: 0,
            weeklySeatCapacity: 1_260,
            capacityShareBps: 5_000,
            odMarketShareBps: 6_000,
            lastWeekOfferedSeats: '1260',
            lastWeekBoardedPassengers: '1071',
            lastWeekLoadFactorBps: 8_500,
            lastWeekRevenueCents: '20000000',
            lastWeekOperatingCostCents: '14000000',
            lastWeekContributionCents: '6000000',
            lastWeekProfitMarginBps: 3_000,
          },
        },
        bToA: {
          activeAirlines: 0,
          weeklyFlights: 0,
          weeklyCommittedFlights: 0,
          weeklyQueuedFlights: 0,
          weeklySeatCapacity: 0,
          weeklyOdDemand: 2_800,
          lastWeekOfferedSeats: null,
          lastWeekBoardedPassengers: null,
          lastWeekLoadFactorBps: null,
          byAirline: [],
          ownSummary: {
            weeklyFlights: 0,
            weeklyCommittedFlights: 0,
            weeklyQueuedFlights: 0,
            weeklySeatCapacity: 0,
            capacityShareBps: null,
            odMarketShareBps: null,
            lastWeekOfferedSeats: null,
            lastWeekBoardedPassengers: null,
            lastWeekLoadFactorBps: null,
            lastWeekRevenueCents: null,
            lastWeekOperatingCostCents: null,
            lastWeekContributionCents: null,
            lastWeekProfitMarginBps: null,
          },
        },
      },
      services: [],
      patterns: [],
    };

    mockBaseApis();
    vi.spyOn(apiClient, 'getRoutePairDetail').mockResolvedValue(pairDetail);
    const ownServiceView: RouteServiceView = {
      id: ownSvcId,
      airlineId: WORLD.playerAirlineId,
      airlineName: WORLD.player.name,
      relationship: 'own',
      originId: HKG.id,
      destinationId: TPE.id,
      fareCents: '20000',
      lifecycle: 'active',
      discontinueEffectiveMinute: null,
      weeklyFrequency: 7,
      weeklySeatCapacity: 1_260,
      lastWeekTraffic: {
        serviceId: ownSvcId,
        airlineId: WORLD.playerAirlineId,
        originId: HKG.id,
        destinationId: TPE.id,
        departures: 7,
        offeredSeats: '1260',
        boardedPassengers: '1071',
        loadFactorBps: 8_500,
      },
      odMarketShareBps: 6_000,
      capacityShareBps: 5_000,
      ownLastWeekFinancials: {
        legRevenueCents: '20000000',
        legOperatingCostCents: '14000000',
        legContributionCents: '6000000',
      },
    };
    const rivalServiceView: RouteServiceView = {
      id: rivalSvcId,
      airlineId: rivalId,
      airlineName: 'Rival Air',
      relationship: 'rival',
      originId: HKG.id,
      destinationId: TPE.id,
      fareCents: '21500',
      lifecycle: 'active',
      discontinueEffectiveMinute: null,
      weeklyFrequency: 7,
      weeklySeatCapacity: 1_260,
      lastWeekTraffic: {
        serviceId: rivalSvcId,
        airlineId: rivalId,
        originId: HKG.id,
        destinationId: TPE.id,
        departures: 7,
        offeredSeats: '1260',
        boardedPassengers: '945',
        loadFactorBps: 7_500,
      },
      odMarketShareBps: 4_000,
      capacityShareBps: 5_000,
      ownLastWeekFinancials: null,
    };
    vi.spyOn(apiClient, 'listRoutes').mockImplementation((_worldId, q) =>
      Promise.resolve({
        stateVersion: 1,
        scope: q?.scope ?? 'own',
        total: q?.scope === 'all' ? 2 : 1,
        page: 1,
        pageSize: 200,
        services: q?.scope === 'all' ? [ownServiceView, rivalServiceView] : [ownServiceView],
        throughServices: [],
        occurrences: [],
        flightLines: [],
      }),
    );

    const { qc, i18n } = await makeTestWrapper();
    const { unmount } = render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <SinglePairModal
            open
            airportAId={HKG.id}
            airportBId={TPE.id}
            world={WORLD}
            locale="en"
            onClose={() => undefined}
            onOpenCreateService={() => undefined}
          />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('pair-corridor-summary')).toBeTruthy();
      expect(screen.getByTestId('pair-own-summary-card')).toBeTruthy();
    });
    expect(screen.getByTestId('pair-corridor-summary').textContent).toContain('2,520');
    expect(screen.getByTestId(`pair-airline-row-${rivalId}`).textContent).toContain('75.0%');
    expect(screen.getByTestId(`pair-airline-row-${rivalId}`).textContent).toContain('40.0%');
    const ownCardText = screen.getByTestId('pair-own-summary-card').textContent;
    expect(ownCardText).toContain('$200,000.00');
    expect(ownCardText).toContain('$140,000.00');
    expect(ownCardText).toContain('$60,000.00');
    expect(ownCardText).toContain('30.0%');
    unmount();

    render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <RoutesPortfolioScreen world={WORLD} locale="en" />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByTestId('routes-scope-all'));
    await waitFor(() => {
      expect(screen.getByTestId('routes-all-table')).toBeTruthy();
    });
    expect(screen.getByTestId(`routes-all-financials-${ownSvcId}`).textContent).toContain(
      '$60,000.00',
    );
    expect(screen.getByTestId(`routes-all-financials-${ownSvcId}`).textContent).toContain('30.0%');
    expect(screen.getByTestId(`routes-all-financials-${rivalSvcId}`).textContent.trim()).toBe('—');
  });

  it('P1-1.6f: renders 4 aviation SVG icon categories, TimeStepInput/DurationStepInput (±5m / Shift ±1h, 0 native time inputs), 2h/1h Gantt axis, High-Plateau Buy guard ahead of cash, and +BASE HUD badge', async () => {
    const { qc, i18n } = await makeTestWrapper();

    // 1. All 4 distinct SVG categories + portaled tooltips (high_plateau, out_of_range, runway_short, weight_limit)
    const { unmount: unmountIcons } = render(
      <I18nextProvider i18n={i18n}>
        <div>
          <AviationStatusIcon
            category="high_plateau"
            variant="certified"
            title="High-Plateau Certified"
            detail="Certified >= 2,438 m"
            testId="icon-hp-cert"
          />
          <AviationStatusIcon
            category="high_plateau"
            variant="airport"
            title="High-Plateau Airfield"
            detail="LXA 3,570 m"
            testId="icon-hp-apt"
          />
          <EnvelopeIssueIcon
            issue={{
              kind: 'RANGE_EXCEEDED',
              severity: 'warning',
              originCode: 'JFK',
              destinationCode: 'HKG',
              distanceKm: 12_900,
              maxRangeKm: 12_000,
              maxAllowedSeats: 210,
              configuredSeats: 290,
            }}
            locale="en"
            testId="icon-range-capped"
          />
          <EnvelopeIssueIcon
            issue={{
              kind: 'MTOW_OR_ORIGIN_RUNWAY',
              severity: 'warning',
              airportCode: 'LGA',
              runwayMeters: 2_134,
              requiredRunwayMeters: 2_450,
              mtowGoverningLimit: 'origin_runway',
              maxAllowedSeats: 140,
              configuredSeats: 180,
            }}
            locale="en"
            testId="icon-runway-capped"
          />
          <EnvelopeIssueIcon
            issue={{
              kind: 'MZFW_EXCEEDED',
              severity: 'error',
              effectiveWeightKg: 62_000,
              plannedWeightKg: 64_500,
            }}
            locale="en"
            testId="icon-weight-blocked"
          />
        </div>
      </I18nextProvider>,
    );
    expect(screen.getByTestId('icon-hp-cert').getAttribute('data-icon-category')).toBe('high_plateau');
    expect(screen.getByTestId('icon-hp-cert').getAttribute('data-icon-variant')).toBe('certified');
    expect(screen.getByTestId('icon-hp-apt').getAttribute('data-icon-variant')).toBe('airport');
    expect(screen.getByTestId('icon-range-capped').getAttribute('data-icon-category')).toBe('out_of_range');
    expect(screen.getByTestId('icon-range-capped').getAttribute('data-icon-variant')).toBe('capped');
    expect(screen.getByTestId('icon-runway-capped').getAttribute('data-icon-category')).toBe('runway_short');
    expect(screen.getByTestId('icon-runway-capped').getAttribute('data-icon-variant')).toBe('capped');
    expect(screen.getByTestId('icon-weight-blocked').getAttribute('data-icon-category')).toBe('weight_limit');
    expect(screen.getByTestId('icon-weight-blocked').getAttribute('data-icon-variant')).toBe('blocked');
    fireEvent.mouseEnter(screen.getByTestId('icon-runway-capped'));
    expect(screen.getByTestId('envelope-issue-tooltip').textContent).toContain('2,134');
    expect(screen.getByTestId('envelope-issue-tooltip').textContent).toContain('2,450');
    fireEvent.mouseLeave(screen.getByTestId('icon-runway-capped'));
    unmountIcons();

    // 2. TimeStepInput & DurationStepInput (±5m click, Shift+Click ±60m, 12h AM/PM pill, 0 <input type="time">)
    const onTimeChange = vi.fn();
    const onDurChange = vi.fn();
    const { container: stepContainer, unmount: unmountStep } = render(
      <I18nextProvider i18n={i18n}>
        <div>
          <TimeStepInput
            testId="test-time-step"
            ariaLabel="Dep"
            valueMinuteOfDay={480}
            timeFormat="12h"
            onChange={onTimeChange}
          />
          <DurationStepInput
            testId="test-dur-step"
            ariaLabel="Turnaround"
            valueMinutes={45}
            minMinutes={32}
            onChange={onDurChange}
          />
        </div>
      </I18nextProvider>,
    );
    expect(stepContainer.querySelectorAll('input[type="time"]')).toHaveLength(0);
    expect(screen.getByTestId<HTMLInputElement>('test-time-step').value).toBe('8:00');
    expect(screen.getByTestId('test-time-step-ampm').textContent).toBe('AM');
    fireEvent.click(screen.getByTestId('test-time-step-inc'));
    expect(onTimeChange).toHaveBeenLastCalledWith(485);
    fireEvent.click(screen.getByTestId('test-time-step-inc'), { shiftKey: true });
    expect(onTimeChange).toHaveBeenLastCalledWith(540);
    fireEvent.click(screen.getByTestId('test-time-step-ampm'));
    expect(onTimeChange).toHaveBeenLastCalledWith(1200); // 8:00 PM
    fireEvent.click(screen.getByTestId('test-dur-step-dec'));
    expect(onDurChange).toHaveBeenLastCalledWith(40);
    fireEvent.click(screen.getByTestId('test-dur-step-inc'), { shiftKey: true });
    expect(onDurChange).toHaveBeenLastCalledWith(105);
    unmountStep();

    // 3. MainGanttWithGhost renders 13 2-hour labeled ticks (24h & 12h) and 23 1-hour gridlines per row
    const { container: ganttEl, rerender: rerenderGantt, unmount: unmountGantt } = render(
      <I18nextProvider i18n={i18n}>
        <MainGanttWithGhost
          testId="gantt-2h"
          title="Precision Gantt"
          primaryBars={[]}
          timeFormat="24h"
        />
      </I18nextProvider>,
    );
    expect(screen.getByTestId('gantt-2h-hour-tick-0').textContent).toBe('00:00');
    expect(screen.getByTestId('gantt-2h-hour-tick-2').textContent).toBe('02:00');
    expect(screen.getByTestId('gantt-2h-hour-tick-14').textContent).toBe('14:00');
    expect(screen.getByTestId('gantt-2h-hour-tick-24').textContent).toBe('24:00');
    expect(
      ganttEl
        .querySelector('[data-testid="gantt-2h-day-track-0"]')
        ?.querySelectorAll('[data-gridline-hour]').length,
    ).toBe(23);
    rerenderGantt(
      <I18nextProvider i18n={i18n}>
        <MainGanttWithGhost
          testId="gantt-2h"
          title="Precision Gantt"
          primaryBars={[]}
          timeFormat="12h"
        />
      </I18nextProvider>,
    );
    expect(screen.getByTestId('gantt-2h-hour-tick-0').textContent).toBe('12a');
    expect(screen.getByTestId('gantt-2h-hour-tick-12').textContent).toBe('12p');
    expect(screen.getByTestId('gantt-2h-hour-tick-14').textContent).toBe('2p');
    unmountGantt();

    // 4. AircraftMarketPicker blocks uncertified aircraft at High-Plateau LXA prioritized AHEAD of insufficient cash
    const LXA: PublicAirportView = {
      ...TPE,
      id: asAirportId('APT_LXA'),
      iataCode: 'LXA',
      icaoCode: 'ZULS',
      name: 'Lhasa Gonggar',
      city: 'Lhasa',
      elevationMeters: 3_570,
      longestRunwayMeters: 4_000,
      plateauCategory: 'high_plateau',
    };
    const uncertExpensive: AircraftTypeFixture = {
      ...NB_TYPE,
      id: asAircraftTypeId('AC_UNCERT_HP'),
      modelCode: 'B738',
      name: 'Uncertified Jet',
      purchasePriceCents: '999999999999', // far above cash
      breguetRangeKm: 20_000,
      bareEmptyWeightKg: 38_800,
      operatingEmptyWeightKg: 41_413,
      maxZeroFuelWeightKg: 62_730,
      maxTakeoffWeightKg: 79_010,
      maxLandingWeightKg: 66_360,
      maxFuelCapacityKg: 20_894,
      takeoffRunwayMtowSlMeters: 2_150,
      landingRunwayMlwSlMeters: 1_630,
      cabinLengthCm: 2_800,
      cabinWidthCm: 354,
      aisleCount: 1,
      standardEconomyAbreast: 6,
      maxEconomyAbreast: 6,
      maxExitSeats: 189,
      taxiFuelKg: 250,
      climbFuelFractionPpm: 25_000,
      landingFuelFractionPpm: 15_000,
      reserveFuelFractionPpm: 50_000,
      watFlatRatedAltitudeMeters: 1_200,
      watClimbWeightLossPpmPerMeter: 55,
      highPlateauCertified: false,
    };
    const { unmount: unmountPicker } = render(
      <I18nextProvider i18n={i18n}>
        <AircraftMarketPicker
          aircraftTypes={[uncertExpensive]}
          locale="en"
          actionMode="buy"
          availableCashCents="100"
          deliveryBaseAirport={LXA}
          onAction={() => undefined}
        />
      </I18nextProvider>,
    );
    // P1-1.6g: No disabled "Base incompatible" or "Insufficient cash" button; BOTH blocking SVG icons render side-by-side!
    expect(screen.queryByTestId(`buy-aircraft-${uncertExpensive.id}`)).toBeNull();
    expect(screen.getByTestId(`aircraft-buy-blocked-${uncertExpensive.id}`)).toBeTruthy();
    expect(
      screen
        .getByTestId(`aircraft-buy-base-icon-${uncertExpensive.id}`)
        .getAttribute('data-icon-category'),
    ).toBe('high_plateau');
    expect(
      screen
        .getByTestId(`aircraft-buy-cash-icon-${uncertExpensive.id}`)
        .getAttribute('data-icon-category'),
    ).toBe('insufficient_cash');
    expect(document.body.textContent).not.toContain('Base incompatible');
    expect(document.body.textContent).not.toContain('Insufficient cash');
    unmountPicker();

    // 5. GameHUD shows +LXA (not "1 pending") when EstablishBase for LXA is queued
    mockBaseApis({ airports: [HKG, LXA], aircraftTypes: [], fleet: [], services: [] });
    const worldWithPendingBase: WorldSummaryResponse = {
      ...WORLD,
      pendingBaseChanges: [
        {
          kind: 'EstablishBase',
          airportId: LXA.id,
          batchId: asBatchId('batch-base-lxa'),
        },
      ],
    };
    const { unmount: unmountHud } = render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <GameHUD
            world={worldWithPendingBase}
            planProjection={null}
            locale="en"
            activeScreen="map"
            advanceController={{
              isAdvancing: false,
              jobStage: null,
              completedVersion: null,
              handleAdvanceWeek: () => Promise.resolve(),
              clearCompletedNotice: () => undefined,
            }}
            saveStatusBadge={null}
            isExiting={false}
            onOpenQueuedPlans={() => undefined}
            onOpenSaveLoad={() => undefined}
            onOpenScreen={() => undefined}
          />
        </I18nextProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(screen.getByTestId('hud-pending-bases-badge').textContent).toBe('+LXA');
    });
    expect(screen.getByTestId('hud-pending-bases-badge').textContent).not.toContain('pending');
    unmountHud();
  });

  it('P1-1.6g: AirportModal uses elevation-tier SVG icons without pill text labels, and FlightLineEditorModal hides High-Plateau Certified while flagging unowned unaffordable models without disabling them', async () => {
    const BOG: PublicAirportView = {
      ...HKG,
      id: asAirportId('APT_BOG'),
      iataCode: 'BOG',
      name: 'El Dorado International',
      elevationMeters: 2_548,
      longestRunwayMeters: 3_800,
      plateauCategory: 'high_plateau',
    };
    const KMG: PublicAirportView = {
      ...HKG,
      id: asAirportId('APT_KMG'),
      iataCode: 'KMG',
      name: 'Kunming Changshui',
      elevationMeters: 2_104,
      longestRunwayMeters: 4_000,
      plateauCategory: 'plateau',
    };
    const MIA: PublicAirportView = {
      ...HKG,
      id: asAirportId('APT_MIA'),
      iataCode: 'MIA',
      name: 'Miami International',
      elevationMeters: 2,
      longestRunwayMeters: 3_962,
      plateauCategory: 'standard',
    };

    const { qc, i18n } = await makeTestWrapper();

    // 1. AirportModal renders red high_plateau, amber plateau_airfield, and slate standard_airfield icons with ZERO text pills
    for (const [ap, expectedCategory] of [
      [BOG, 'high_plateau'],
      [KMG, 'plateau_airfield'],
      [MIA, 'standard_airfield'],
    ] as const) {
      mockBaseApis({ airports: [BOG, KMG, MIA] });
      vi.spyOn(apiClient, 'getAirportSummary').mockResolvedValue({
        stateVersion: 1,
        planQueueRevision: 1,
        simMinute: 10_080,
        airport: ap,
        slotCurve: {
          airportId: ap.id,
          iataCode: ap.iataCode,
          utcOffsetMinutes: ap.utcOffsetMinutes,
          movementsPerHour: ap.movementsPerHour,
          movementsPer15Minutes: ap.movementsPer15Minutes,
          hourly: Array.from({ length: 24 }, (_, localHour) => ({
            localHour,
            existingMovements: 0,
            proposedMovements: 0,
            peak60MinMovements: 0,
            peak15MinMovements: 0,
          })),
        },
        outboundDemandCurve: {
          utcOffsetMinutes: ap.utcOffsetMinutes,
          weeklyPotentialDemand: '0',
          hourly: Array.from({ length: 24 }, (_, localHour) => ({
            localHour,
            leisureDemand: '0',
            businessDemand: '0',
            premiumDemand: '0',
            totalDemand: '0',
          })),
        },
        peak60MinMovements: 0,
        peak15MinMovements: 0,
        totalWeeklyMovements: 0,
      });
      const { unmount } = render(
        <QueryClientProvider client={qc}>
          <I18nextProvider i18n={i18n}>
            <AirportModal
              open
              airportId={ap.id}
              world={WORLD}
              airports={[BOG, KMG, MIA]}
              routePairs={[]}
              locale="en"
              onClose={() => undefined}
              onOpenPair={() => undefined}
              onCreateService={() => undefined}
              onCompareInMarket={() => undefined}
            />
          </I18nextProvider>
        </QueryClientProvider>,
      );
      await waitFor(() => {
        expect(screen.getByTestId('airport-modal-elevation-icon')).toBeTruthy();
      });
      const icon = screen.getByTestId('airport-modal-elevation-icon');
      expect(icon.getAttribute('data-icon-category')).toBe(expectedCategory);
      expect(icon.getAttribute('data-icon-variant')).toBe('airport');
      const modalText = screen.getByTestId('airport-modal').textContent;
      expect(modalText).not.toContain('High-Plateau Airfield');
      expect(modalText).not.toContain('Plateau Airfield');
      expect(modalText).not.toContain('Standard Field');
      unmount();
    }

    // 2. FlightLineEditorModal: hides emerald High-Plateau Certified icon inside picker,
    // shows insufficient_cash icon on 0-tail unaffordable compatible model without disabling or bottom-sorting it
    const certAffordable: AircraftTypeFixture = {
      ...NB_TYPE,
      id: asAircraftTypeId('AC_CERT_AFF'),
      name: 'Airbus A319neo Certified',
      purchasePriceCents: '4500000000', // $45M <= $60M
      highPlateauCertified: true,
    };
    const certExpensiveUnowned: AircraftTypeFixture = {
      ...WB_TYPE,
      id: asAircraftTypeId('AC_EXP_UNOWNED'),
      name: 'Boeing 787-9 Expensive',
      purchasePriceCents: '24000000000', // $240M > $60M
      highPlateauCertified: true,
    };
    const shortRangeBlocked: AircraftTypeFixture = {
      ...NB_TYPE,
      id: asAircraftTypeId('AC_SHORT_BLOCKED'),
      name: 'ATR 42 Short',
      rangeMeters: 300_000, // cannot fly HKG -> TPE (~800 km)
      purchasePriceCents: '2000000000',
    };
    const lowCashWorld: WorldSummaryResponse = {
      ...WORLD,
      player: {
        ...WORLD.player,
        cashCents: '6000000000', // $60M
      },
    };
    mockBaseApis({
      airports: [HKG, TPE],
      aircraftTypes: [certAffordable, certExpensiveUnowned, shortRangeBlocked],
      fleet: [],
    });
    vi.spyOn(apiClient, 'getPlanProjection').mockResolvedValue({
      stateVersion: 1,
      planQueueRevision: 1,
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

    const { qc: qcFl } = await makeTestWrapper();
    const { unmount: unmountFl } = render(
      <QueryClientProvider client={qcFl}>
        <I18nextProvider i18n={i18n}>
          <FlightLineEditorModal
            open
            target={{
              flightLineId: null,
              initialBaseId: HKG.id,
              initialDestinationId: TPE.id,
            }}
            world={lowCashWorld}
            airports={[HKG, TPE]}
            locale="en"
            suspendedForMapPick={false}
            onClose={() => undefined}
          />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('fl-model-picker-toggle').textContent).toContain(
        certAffordable.name,
      );
    });
    fireEvent.click(screen.getByTestId('fl-model-picker-toggle'));
    await waitFor(() => {
      expect(screen.getByTestId('fl-model-picker-list')).toBeTruthy();
    });

    // Zero emerald High-Plateau Certified icons anywhere inside FlightLineEditorModal
    expect(
      screen
        .getByTestId('flight-line-editor-modal')
        .querySelectorAll('[data-icon-variant="certified"]').length,
    ).toBe(0);

    // Expensive unowned compatible model shows insufficient_cash icon, remains selectable, and stays sorted ABOVE hard-incompatible short-range model
    const expCard = screen.getByTestId(`fl-model-card-${certExpensiveUnowned.id}`);
    expect(expCard.getAttribute('aria-disabled')).toBeNull();
    expect(expCard.getAttribute('data-model-incompatible')).toBe('false');
    expect(
      screen
        .getByTestId(`fl-model-card-cash-${certExpensiveUnowned.id}`)
        .getAttribute('data-icon-category'),
    ).toBe('insufficient_cash');

    const optionIds = Array.from(
      screen.getByTestId('fl-model-picker-list').querySelectorAll('[role="option"]'),
    ).map((el) => el.getAttribute('data-testid'));
    expect(optionIds.indexOf(`fl-model-card-${certExpensiveUnowned.id}`)).toBeLessThan(
      optionIds.indexOf(`fl-model-card-${shortRangeBlocked.id}`),
    );

    // Selecting the unaffordable compatible model succeeds and shows trigger + inline buy insufficient_cash icons
    fireEvent.click(expCard);
    await waitFor(() => {
      expect(
        screen.getByTestId('fl-model-trigger-cash-icon').getAttribute('data-icon-category'),
      ).toBe('insufficient_cash');
      expect(screen.queryByTestId('fl-inline-buy-aircraft-btn')).toBeNull();
      expect(
        screen.getByTestId('fl-inline-buy-cash-icon').getAttribute('data-icon-category'),
      ).toBe('insufficient_cash');
    });
    unmountFl();
  });

  it('P1-1.7: GameHUD renders Cash SVG icon + <FleetIcon> 0+1 with localized portaled tooltips and no Cash/Fleet/planned text in bar', async () => {
    mockBaseApis({ fleet: [] });
    const zeroFleetWorld: WorldSummaryResponse = {
      ...WORLD,
      player: {
        ...WORLD.player,
        fleetCount: 0,
      },
    };
    const plannedTail: PlannedAircraftView = {
      planId: asBatchId('batch-hud-buy'),
      batchRef: 'nb-1',
      planningKey: 'batch-hud-buy:nb-1',
      typeId: NB_TYPE.id,
      plannedBaseId: HKG.id,
      configuredSeats: 180,
      purchasePriceCents: '5000000000',
      cabinRefitCostCents: '0',
      plannedScheduleRevision: null,
      effectiveFromMinute: 20_160,
      plannedOccurrences: [],
    };
    const projection = {
      stateVersion: 1,
      planQueueRevision: 2,
      airlineId: WORLD.playerAirlineId,
      nextBoundaryMinute: 20_160,
      queuedOutflowCents: '5000000000',
      projectedRemainingCashCents: '20000000000',
      pendingPlans: [],
      plannedOperatingBaseIds: [HKG.id],
      plannedFleet: [plannedTail],
      plannedServices: [],
      plannedFlightLines: [],
      queuedOwnRoutePairs: [],
    };
    const advanceController = {
      isAdvancing: false,
      elapsedSeconds: 0,
      activeStepSummary: null,
      triggerAdvance: () => undefined,
      reset: () => undefined,
    } as never;

    const { qc, i18n } = await makeTestWrapper();
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <GameHUD
            world={zeroFleetWorld}
            planProjection={projection}
            locale="en"
            activeScreen="map"
            advanceController={advanceController}
            saveStatusBadge={null}
            isExiting={false}
            onOpenQueuedPlans={() => undefined}
            onOpenSaveLoad={() => undefined}
            onOpenScreen={() => undefined}
          />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    const cashMetric = screen.getByTestId('hud-cash-metric');
    expect(screen.getByTestId('hud-cash-icon')).toBeTruthy();
    expect(cashMetric.textContent).not.toContain('Cash');

    const fleetMetric = screen.getByTestId('hud-fleet-count');
    expect(screen.getByTestId('hud-fleet-icon')).toBeTruthy();
    expect(fleetMetric.textContent).not.toContain('Fleet');
    expect(fleetMetric.textContent).not.toContain('planned');
    expect(screen.getByTestId('hud-planned-fleet-cue').textContent).toBe('+1');

    // Hovering cash & fleet metrics opens viewport-portaled tooltips
    fireEvent.mouseEnter(cashMetric);
    await waitFor(() => {
      expect(screen.getByTestId('hud-cash-tooltip').textContent).toContain('Cash');
    });
    fireEvent.mouseLeave(cashMetric);

    fireEvent.mouseEnter(fleetMetric);
    await waitFor(() => {
      expect(screen.getByTestId('hud-fleet-tooltip').textContent).toContain('0 owned · 1 planned');
    });
    fireEvent.mouseLeave(fleetMetric);

    // Simplified Chinese parity on portaled Fleet tooltip
    const i18nZh = await createWebI18n('zh-CN', { bindReact: true });
    rerender(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18nZh}>
          <GameHUD
            world={zeroFleetWorld}
            planProjection={projection}
            locale="zh-CN"
            activeScreen="map"
            advanceController={advanceController}
            saveStatusBadge={null}
            isExiting={false}
            onOpenQueuedPlans={() => undefined}
            onOpenSaveLoad={() => undefined}
            onOpenScreen={() => undefined}
          />
        </I18nextProvider>
      </QueryClientProvider>,
    );
    fireEvent.mouseEnter(screen.getByTestId('hud-fleet-count'));
    await waitFor(() => {
      expect(screen.getByTestId('hud-fleet-tooltip').textContent).toContain('已拥有 0 · 计划中 1');
    });
  });

  it('P1-1.7: FlightLineEditorModal dynamically shows active multi-cabin fare inputs, locks repeatsPerDay at 1x for >=24h lines, and supports 2x repeats with daily waves on short-haul lines', async () => {
    const fourCabinTail: OwnAircraftView = {
      ...COMMITTED_AC1,
      id: asAircraftId('AC_WB_4C'),
      typeId: WB_TYPE.id,
      cabinConfig: {
        sections: [
          { seatClassId: 'standard_economy', seats: 180, abreast: 9 },
          { seatClassId: 'premium_economy', seats: 30, abreast: 8 },
          { seatClassId: 'lie_flat_business', seats: 24, abreast: 4 },
          { seatClassId: 'first_suite', seats: 8, abreast: 4 },
        ],
      },
    };
    const shortHaulNbTail: OwnAircraftView = {
      ...COMMITTED_AC1,
      id: asAircraftId('AC_NB_1C'),
      typeId: NB_TYPE.id,
      cabinConfig: {
        sections: [{ seatClassId: 'standard_economy', seats: 180, abreast: 6 }],
      },
    };
    mockBaseApis({
      airports: [HKG, TPE, JFK],
      aircraftTypes: [NB_TYPE, WB_TYPE],
      fleet: [fourCabinTail, shortHaulNbTail],
    });

    const { qc, i18n } = await makeTestWrapper();

    // 1. Long-haul >= 24h HKG <-> JFK Flight Line with 4-class widebody at Stop 1:
    //    shows all 4 active cabin fare inputs AND locks repeatsPerDay at 1x!
    const { unmount: unmountLong } = render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <FlightLineEditorModal
            open
            target={{ flightLineId: SAMPLE_FL.id }}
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
      expect(screen.getByTestId('fl-leg-cabin-fares-0')).toBeTruthy();
      expect(screen.getByTestId('fl-leg-cabin-row-0-economy')).toBeTruthy();
      expect(screen.getByTestId('fl-leg-cabin-row-0-premiumEconomy')).toBeTruthy();
      expect(screen.getByTestId('fl-leg-cabin-row-0-business')).toBeTruthy();
      expect(screen.getByTestId('fl-leg-cabin-row-0-first')).toBeTruthy();
      expect(screen.getByTestId('fl-repeats-value').textContent).toBe('1×');
      expect(screen.getByTestId<HTMLButtonElement>('fl-repeats-inc').disabled).toBe(true);
    });
    unmountLong();

    // 2. Short-haul HKG <-> TPE: switching model to Economy-only Narrowbody 180 dynamically collapses
    //    the 4-cabin fare grid to a clean single fare input AND allows incrementing repeatsPerDay to 2x!
    const { qc: qcShort } = await makeTestWrapper();
    const { unmount: unmountShort } = render(
      <QueryClientProvider client={qcShort}>
        <I18nextProvider i18n={i18n}>
          <FlightLineEditorModal
            open
            target={{
              flightLineId: null,
              initialBaseId: HKG.id,
              initialDestinationId: TPE.id,
            }}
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
      expect(screen.getByTestId('fl-model-picker-toggle')).toBeTruthy();
      expect(screen.getByTestId('fl-leg-cabin-fares-0')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('fl-model-picker-toggle'));
    await waitFor(() => {
      expect(screen.getByTestId(`fl-model-card-${NB_TYPE.id}`)).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId(`fl-model-card-${NB_TYPE.id}`));

    await waitFor(() => {
      // RT-4b: All 4 commercial cabin fare inputs remain editable in a compact 2×2 grid even on Economy-only aircraft
      expect(screen.getByTestId('fl-leg-fare-0')).toBeTruthy();
      expect(screen.getByTestId('fl-leg-cabin-fares-0')).toBeTruthy();
      expect(screen.getByTestId('fl-leg-fare-0-premiumEconomy')).toBeTruthy();
      expect(screen.getByTestId('fl-leg-fare-0-business')).toBeTruthy();
      expect(screen.getByTestId('fl-leg-fare-0-first')).toBeTruthy();
      expect(screen.getByTestId<HTMLButtonElement>('fl-repeats-inc').disabled).toBe(false);
    });

    fireEvent.click(screen.getByTestId('fl-repeats-inc'));
    await waitFor(() => {
      expect(screen.getByTestId('fl-repeats-value').textContent).toBe('2×');
      expect(screen.getByTestId('fl-daily-waves-summary').textContent).toContain('Run 2');
      // P1-1.7a: 2x expands into 4 independently editable rows (Run 1: 2 legs, Run 2: 2 legs) with distinct flight numbers
      expect(screen.getByTestId('fl-run-header-0')).toBeTruthy();
      expect(screen.getByTestId('fl-run-header-1')).toBeTruthy();
      expect(screen.getByTestId('fl-leg-row-0')).toBeTruthy();
      expect(screen.getByTestId('fl-leg-row-1')).toBeTruthy();
      expect(screen.getByTestId('fl-leg-row-2')).toBeTruthy();
      expect(screen.getByTestId('fl-leg-row-3')).toBeTruthy();
      expect(screen.getByTestId<HTMLInputElement>('fl-leg-flightnum-0').value).not.toBe(
        screen.getByTestId<HTMLInputElement>('fl-leg-flightnum-2').value,
      );
      expect(screen.queryByTestId('fl-leg-dep-sub-0')).toBeNull();
      expect(screen.queryByTestId('fl-leg-arr-sub-0')).toBeNull();
    });
    unmountShort();
  });

  it('P1-1.7a: SinglePairModal My Flights renders class-labeled multi-cabin fares and 3-line financials (Income, Cost, Profit + Margin)', async () => {
    mockBaseApis({
      services: [
        {
          id: asServiceId('SVC_FL01_HKG_JFK'),
          airlineId: WORLD.playerAirlineId,
          originId: HKG.id,
          destinationId: JFK.id,
          fareCents: '17600',
          cabinFaresCents: { economy: '17600', business: '49300' },
          lifecycle: 'active',
          discontinueEffectiveMinute: null,
        },
        {
          id: asServiceId('SVC_FL01_JFK_HKG'),
          airlineId: WORLD.playerAirlineId,
          originId: JFK.id,
          destinationId: HKG.id,
          fareCents: '17600',
          cabinFaresCents: { economy: '17600', business: '49300' },
          lifecycle: 'active',
          discontinueEffectiveMinute: null,
        },
      ],
    });
    const emptyHourly = Array.from({ length: 24 }, (_, localHour) => ({
      localHour,
      totalDemand: '0',
      businessDemand: '0',
      leisureDemand: '0',
      premiumDemand: '0',
    }));
    vi.spyOn(apiClient, 'getRoutePairDetail').mockResolvedValue({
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
      marketShare: { latestWeekIndex: 0, aToB: [], bToA: [] },
      totals: {
        airlineCount: 1,
        ownAirlineActive: true,
        partnerAirlineCount: 0,
        rivalAirlineCount: 0,
        weeklyCommittedFlights: 7,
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
          fareCents: '17600',
          cabinFaresCents: { economy: '17600', business: '49300' },
          maxBoardedPassengers: null,
          lifecycle: 'active',
          weeklyFrequency: 7,
          aircraftTypeIds: [WB_TYPE.id],
          effectiveFromMinute: null,
          lastWeekTraffic: {
            serviceId: asServiceId('SVC_FL01_HKG_JFK'),
            airlineId: WORLD.playerAirlineId,
            originId: HKG.id,
            destinationId: JFK.id,
            departures: 7,
            offeredSeats: '2240',
            boardedPassengers: '1900',
            loadFactorBps: 8482,
          },
          discontinueEffectiveMinute: null,
          isQueuedOnly: false,
          queuedChanges: [],
          ownLastWeekFinancials: {
            legRevenueCents: '45000000',
            legOperatingCostCents: '31000000',
            legContributionCents: '14000000',
          },
        },
      ],
      patterns: [],
    });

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

    await waitFor(() => {
      expect(screen.getByTestId('pair-tab-own').textContent).toContain('(2)');
    });
    fireEvent.click(screen.getByTestId('pair-tab-own'));
    await waitFor(() => {
      expect(screen.getByTestId('pair-own-fare-SVC_FL01_HKG_JFK')).toBeTruthy();
    });

    // Class-labeled fares (Econ $176.00 + Biz $493.00, NOT bare slash "$176.00 / $493.00")
    const fareCell = screen.getByTestId('pair-own-fare-SVC_FL01_HKG_JFK');
    expect(fareCell.textContent).not.toContain('/');
    expect(screen.getByTestId('pair-own-fare-SVC_FL01_HKG_JFK-economy').textContent).toContain(
      'Econ',
    );
    expect(screen.getByTestId('pair-own-fare-SVC_FL01_HKG_JFK-business').textContent).toContain(
      'Biz',
    );

    // 3-line stacked financials (Income / Cost / Profit + Margin)
    expect(screen.getByTestId('pair-own-fin-income-SVC_FL01_HKG_JFK').textContent).toContain(
      'Income',
    );
    expect(screen.getByTestId('pair-own-fin-cost-SVC_FL01_HKG_JFK').textContent).toContain('Cost');
    expect(screen.getByTestId('pair-own-fin-profit-SVC_FL01_HKG_JFK').textContent).toContain(
      'Profit',
    );
    expect(screen.getByTestId('pair-own-fin-profit-SVC_FL01_HKG_JFK').textContent).toContain('%');
  });

  it('RT-1 (ADR 0015): renders 0 ghost_maintenance / maintenance bars, clean Continuous Line Maintenance bilingual copy, and enables 7/7 high-utilization assignment in clockMode="realtime"', async () => {
    const rtWorld: WorldSummaryResponse = {
      ...WORLD,
      settings: {
        ...WORLD.settings,
        clockMode: 'realtime',
      },
    };
    const busyTail: OwnAircraftView = {
      id: asAircraftId('AC_0001'),
      ownerAirlineId: WORLD.playerAirlineId,
      typeId: NB_TYPE.id,
      maintenanceBaseId: HKG.id,
      currentAirportId: HKG.id,
      lifecycle: 'active',
      purchasePriceCents: '5200000000',
      accumulatedDepreciationCents: '0',
      purchasedAtMinute: 0,
      groundOccupancyUntilMinute: 10_080,
      retirementEffectiveMinute: null,
      ageWeeks: 1,
      inFlightOccurrenceId: null,
      configuredSeats: 180,
      activeRevision: {
        revisionId: asAircraftId('REV_OTHER') as unknown as NonNullable<
          OwnAircraftView['activeRevision']
        >['revisionId'],
        effectiveFromMinute: 0,
        rotations: [
          {
            rotationId: asRotationId('ROT_FL_OTHER_D1'),
            aircraft: { aircraftId: asAircraftId('AC_0001') },
            departureMinuteOfWeek: 60,
            legs: [
              { legId: 'l1', serviceId: asServiceId('SVC_OTHER_1'), dwellAfterArrivalMinutes: 45 },
              { legId: 'l2', serviceId: asServiceId('SVC_OTHER_2'), dwellAfterArrivalMinutes: 45 },
            ],
          },
        ],
      },
      pendingRevisions: [],
      earliestUnfrozenTransitionMinute: 10_080,
      nextOccurrences: [],
    };
    const otherServices: RouteServiceView[] = [
      {
        id: asServiceId('SVC_OTHER_1'),
        airlineId: WORLD.playerAirlineId,
        originId: HKG.id,
        destinationId: TPE.id,
        fareCents: '16000',
        lifecycle: 'active',
        discontinueEffectiveMinute: null,
      },
      {
        id: asServiceId('SVC_OTHER_2'),
        airlineId: WORLD.playerAirlineId,
        originId: TPE.id,
        destinationId: HKG.id,
        fareCents: '16000',
        lifecycle: 'active',
        discontinueEffectiveMinute: null,
      },
    ];

    mockBaseApis({
      fleet: [busyTail],
      services: otherServices,
      flightLines: [],
    });

    const { qc, i18n } = await makeTestWrapper();
    const { unmount } = render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <FlightLineEditorModal
            open
            target={{ flightLineId: null, initialBaseId: HKG.id, initialDestinationId: TPE.id }}
            world={rtWorld}
            airports={[HKG, TPE, JFK]}
            locale="en"
            suspendedForMapPick={false}
            onClose={() => undefined}
          />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('fl-candidate-tail-AC_0001')).toBeTruthy();
    });
    // Pin AC_0001 to project its existing schedule onto the docked Flight Line Gantt
    fireEvent.click(screen.getByTestId('fl-pin-ghost-AC_0001'));
    expect(screen.queryAllByTestId('fl-main-gantt-ghost-ghost_flight').length).toBeGreaterThan(0);
    expect(screen.queryAllByTestId('fl-main-gantt-ghost-ghost_maintenance')).toHaveLength(0);
    const flSubtitleEn = screen.getByTestId('fl-main-gantt-subtitle').textContent;
    expect(flSubtitleEn).not.toContain('420');
    expect(flSubtitleEn).toContain('AC_0001');
    unmount();

    // Render Tail Schedule workspace (`RouteEditorScreen`) with an unassigned 23h/day 7/7 Flight Line (< 420m base gap)
    const highUtilFl: FlightLineView = {
      id: asFlightLineId('FL_23H'),
      airlineId: WORLD.playerAirlineId,
      flightNumberPrefix: 'PH900',
      legFlightNumbers: ['PH901', 'PH902'],
      baseId: HKG.id,
      stopAirportIds: [HKG.id, TPE.id],
      aircraftTypeId: NB_TYPE.id,
      timeReference: 'base_local',
      departureMinute: 360,
      legDwellMinutes: [1100, 45],
      activeWeekdays: [0, 1, 2, 3, 4, 5, 6],
      legServiceIds: [asServiceId('SVC_23H_1'), asServiceId('SVC_23H_2')],
      throughDraftFares: [],
    };
    const emptyTail: OwnAircraftView = {
      ...busyTail,
      id: asAircraftId('AC_0002'),
      activeRevision: null,
    };
    mockBaseApis({
      fleet: [emptyTail],
      flightLines: [highUtilFl],
      services: [
        {
          id: asServiceId('SVC_23H_1'),
          airlineId: WORLD.playerAirlineId,
          originId: HKG.id,
          destinationId: TPE.id,
          fareCents: '18000',
          lifecycle: 'active',
          discontinueEffectiveMinute: null,
        },
        {
          id: asServiceId('SVC_23H_2'),
          airlineId: WORLD.playerAirlineId,
          originId: TPE.id,
          destinationId: HKG.id,
          fareCents: '18000',
          lifecycle: 'active',
          discontinueEffectiveMinute: null,
        },
      ],
    });

    const { qc: qc2, i18n: i18n2 } = await makeTestWrapper();
    render(
      <QueryClientProvider client={qc2}>
        <I18nextProvider i18n={i18n2}>
          <RouteEditorScreen world={rtWorld} locale="en" />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('schedule-assign-all-fit-FL_23H')).toBeTruthy();
    });
    // Click Assign All Fit Days -> all 7/7 days assign cleanly (zero 420m maintenance block!)
    fireEvent.click(screen.getByTestId('schedule-assign-all-fit-FL_23H'));
    for (let d = 0; d < 7; d += 1) {
      expect(screen.getByTestId(`schedule-unassign-day-FL_23H-${String(d)}`)).toBeTruthy();
    }
    expect(screen.queryAllByTestId('schedule-tail-gantt-bar-maintenance')).toHaveLength(0);
    const tailSubtitleEn = screen.getByTestId('schedule-tail-gantt-subtitle').textContent;
    expect(tailSubtitleEn).toContain('Continuous line maintenance');
    expect(tailSubtitleEn).not.toContain('420');
    expect(screen.getByTestId('tail-schedule-workspace').textContent).not.toContain('420m');

    // Switch live to zh-CN and verify clean Chinese Continuous Line Maintenance copy
    await i18n2.changeLanguage('zh-CN');
    await waitFor(() => {
      expect(screen.getByTestId('schedule-tail-gantt-subtitle').textContent).toContain(
        '航线连续过站维护',
      );
    });
    expect(screen.getByTestId('tail-schedule-workspace').textContent).not.toContain('420');
  });

  it('RT-4a: 5x/day (10-leg, 35-rotation) Flight Line renders 10 clean PA101..PA110 rows (0 phantom PA910/PA911 rows, colon-free Run badges), opens PA100 on Run 3 Edit, and deletes all 10 services', async () => {
    const rtWorld: WorldSummaryResponse = {
      ...WORLD,
      settings: {
        ...WORLD.settings,
        clockMode: 'realtime',
      },
    };
    const flId = asFlightLineId('FL_01');
    const legFlightNumbers = [
      'PA101',
      'PA102',
      'PA103',
      'PA104',
      'PA105',
      'PA106',
      'PA107',
      'PA108',
      'PA109',
      'PA110',
    ];
    const legServiceIds = Array.from({ length: 10 }, (_, idx) => {
      const runTag = Math.floor(idx / 2) > 0 ? `_R${String(Math.floor(idx / 2) + 1)}` : '';
      const dir = idx % 2 === 0 ? 'HKG_TPE' : 'TPE_HKG';
      return asServiceId(`SVC_FL01${runTag}_${dir}`);
    });
    const dwells = Array.from({ length: 10 }, () => 45);
    const airportMap = new Map<string, PublicAirportView>([
      [HKG.id, HKG],
      [TPE.id, TPE],
    ]);
    const timings = computeFlightLineTimings({
      stopAirportIds: [HKG.id, TPE.id],
      aircraftType: NB_TYPE,
      airportById: airportMap,
      timeReference: 'base_local',
      departureMinute: 240, // 04:00
      legDwellMinutes: dwells,
      legFlightNumbers,
      legServiceIds,
      existingServices: [],
      repeatsPerDay: 5,
      snapToFiveMinuteGrid: true,
    });

    const fl5x: FlightLineView = {
      id: flId,
      airlineId: rtWorld.playerAirlineId,
      flightNumberPrefix: 'PA100',
      legFlightNumbers,
      baseId: HKG.id,
      stopAirportIds: [HKG.id, TPE.id],
      aircraftTypeId: NB_TYPE.id,
      timeReference: 'base_local',
      departureMinute: 240,
      legDwellMinutes: dwells,
      repeatsPerDay: 5,
      activeWeekdays: [0, 1, 2, 3, 4, 5, 6],
      legServiceIds,
      throughDraftFares: [],
    };

    const ac4Id = asAircraftId('AC_0004');
    const rotations35 = [0, 1, 2, 3, 4, 5, 6].flatMap((day) =>
      buildFlightLineDayRotations({
        flightLineId: flId,
        weekdayIndex: day,
        aircraftRef: { aircraftId: ac4Id },
        firstDepartureMinuteOfWeek: computeFlightLineCycleUtcDeparture({
          weekdayIndex: day,
          departureMinute: 240,
          timeReference: 'base_local',
          baseUtcOffsetMinutes: HKG.utcOffsetMinutes,
        }),
        singleCycleMinutes: timings.firstRunCycleMinutes,
        repeatsPerDay: 5,
        runStartOffsetsMinutes: timings.runStartOffsetsMinutes,
        legsPerRun: timings.legsPerRun,
        legServiceIds,
        legDwellMinutes: dwells,
      }),
    );
    expect(rotations35).toHaveLength(35);

    const ac4: OwnAircraftView = {
      ...COMMITTED_AC1,
      id: ac4Id,
      typeId: NB_TYPE.id,
      maintenanceBaseId: HKG.id,
      currentAirportId: HKG.id,
      operationalState: 'idle_at_base',
      activeRevision: {
        revisionId: 'rev-5x' as NonNullable<OwnAircraftView['activeRevision']>['revisionId'],
        effectiveFromMinute: 0,
        rotations: [...rotations35],
      },
    };

    const services10: RouteServiceView[] = timings.legs.map((leg) => ({
      id: leg.serviceId,
      airlineId: rtWorld.playerAirlineId,
      originId: leg.originId,
      destinationId: leg.destinationId,
      fareCents: String(leg.fareCents),
      lifecycle: 'active',
      discontinueEffectiveMinute: null,
    }));

    mockBaseApis({
      fleet: [ac4],
      flightLines: [fl5x],
      services: services10,
    });
    vi.spyOn(apiClient, 'getWorldFinance').mockResolvedValue({
      stateVersion: 1,
      airlineId: rtWorld.playerAirlineId,
      simMinute: rtWorld.simMinute,
      clockMode: 'realtime',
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
      rolling7dServiceTraffic: [],
      weeklyReports: [],
      rivalPublicReports: [],
    });

    const emptyHourly = Array.from({ length: 24 }, (_, localHour) => ({
      localHour,
      totalDemand: '0',
      businessDemand: '0',
      leisureDemand: '0',
      premiumDemand: '0',
    }));
    vi.spyOn(apiClient, 'getRoutePairDetail').mockResolvedValue({
      stateVersion: 1,
      planQueueRevision: 2,
      simMinute: rtWorld.simMinute,
      nextBoundaryMinute: rtWorld.simMinute,
      pairKey: `${HKG.id}__${TPE.id}`,
      airportAId: HKG.id,
      airportBId: TPE.id,
      airportA: HKG,
      airportB: TPE,
      distanceMeters: 806_000,
      demandAtoB: {
        originId: HKG.id,
        destinationId: TPE.id,
        originUtcOffsetMinutes: HKG.utcOffsetMinutes,
        weeklyPotentialDemand: '1200',
        hourly: emptyHourly,
      },
      demandBtoA: {
        originId: TPE.id,
        destinationId: HKG.id,
        originUtcOffsetMinutes: TPE.utcOffsetMinutes,
        weeklyPotentialDemand: '1200',
        hourly: emptyHourly,
      },
      marketShare: { latestWeekIndex: 0, aToB: [], bToA: [] },
      totals: {
        airlineCount: 1,
        ownAirlineActive: true,
        partnerAirlineCount: 0,
        rivalAirlineCount: 0,
        weeklyCommittedFlights: 70,
        weeklyQueuedOwnFlights: 0,
      },
      services: timings.legs.map((leg, idx) => ({
        serviceId: leg.serviceId,
        airlineId: rtWorld.playerAirlineId,
        airlineName: rtWorld.player.name,
        relationship: 'own' as const,
        direction: idx % 2 === 0 ? ('A_TO_B' as const) : ('B_TO_A' as const),
        originId: leg.originId,
        destinationId: leg.destinationId,
        throughServiceIds: [],
        fareCents: String(leg.fareCents),
        maxBoardedPassengers: null,
        lifecycle: 'active' as const,
        weeklyFrequency: 7,
        aircraftTypeIds: [NB_TYPE.id],
        effectiveFromMinute: null,
        lastWeekTraffic: null,
        discontinueEffectiveMinute: null,
        isQueuedOnly: false,
        queuedChanges: [],
        ownLastWeekFinancials: null,
      })),
      patterns: [],
    });

    // 1. SinglePairModal (`My Flights`) shows strictly 10 rows (PA101..PA110), 0 PA910/PA911 rows, and colon-free Run 1..5 pills
    const { qc, i18n } = await makeTestWrapper();
    const { unmount: unmountPair } = render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <SinglePairModal
            open
            airportAId={HKG.id}
            airportBId={TPE.id}
            world={rtWorld}
            locale="en"
            onClose={() => undefined}
            onOpenCreateService={() => undefined}
          />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('pair-tab-own').textContent).toContain('(10)');
    });
    fireEvent.click(screen.getByTestId('pair-tab-own'));
    const run3OutboundSvcId = String(legServiceIds[4]); // PA105 (Run 3)
    await waitFor(() => {
      expect(screen.getByTestId(`pair-own-flight-row-${run3OutboundSvcId}`)).toBeTruthy();
    });

    const pairTableText = screen.getByTestId('pair-own-flights-table').textContent;
    for (const fn of legFlightNumbers) {
      expect(pairTableText).toContain(fn);
    }
    expect(pairTableText).not.toContain('910');
    expect(pairTableText).not.toContain('911');
    expect(pairTableText).not.toContain('921');
    expect(pairTableText).toContain('Run 1');
    expect(pairTableText).toContain('Run 3');
    expect(pairTableText).toContain('Run 5');
    expect(pairTableText).not.toContain('Run 1:');
    expect(pairTableText).not.toContain('Run 3:');

    // 2. Clicking Edit on Run 3 (PA105) opens parent explicit Flight Line PA100 (FL_01)
    fireEvent.click(screen.getByTestId(`pair-own-edit-${run3OutboundSvcId}`));
    expect(useAppStore.getState().flightLineEditorTarget?.flightLineId).toBe(flId);
    unmountPair();

    // 3. RoutesPortfolioScreen shows strictly 1 Flight Line (10 legs), colon-free Run badges in en & zh-CN, and opens FL_01 on Run 3 Edit
    const { qc: qcRoutes, i18n: i18nRoutes } = await makeTestWrapper();
    const { unmount: unmountRoutes } = render(
      <QueryClientProvider client={qcRoutes}>
        <I18nextProvider i18n={i18nRoutes}>
          <RoutesPortfolioScreen world={rtWorld} locale="en" />
        </I18nextProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(screen.getByTestId(`routes-run-badge-${run3OutboundSvcId}`).textContent).toBe('Run 3');
    });
    expect(screen.getByTestId('routes-portfolio-screen').textContent).not.toContain('911');
    await i18nRoutes.changeLanguage('zh-CN');
    await waitFor(() => {
      expect(screen.getByTestId(`routes-run-badge-${run3OutboundSvcId}`).textContent).toBe('第 3 班');
    });
    unmountRoutes();

    // 4. FlightLineEditorModal Delete Flight Line on PA100 deletes FL_01 and cancels all 10 services
    const submitSpy = vi.spyOn(apiClient, 'submitCommandBatch').mockResolvedValue({
      stateVersion: 2,
      batchId: asBatchId('batch-del-5x'),
      status: 'APPLIED',
      expectedVersion: 1,
      deduplicated: false,
      simMinute: rtWorld.simMinute,
      appliedImmediately: true,
    });

    const { qc: qcDel, i18n: i18nDel } = await makeTestWrapper();
    render(
      <QueryClientProvider client={qcDel}>
        <I18nextProvider i18n={i18nDel}>
          <FlightLineEditorModal
            open
            target={{ flightLineId: flId }}
            world={rtWorld}
            airports={[HKG, TPE, JFK]}
            locale="en"
            suspendedForMapPick={false}
            onClose={() => undefined}
          />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('fl-delete-btn')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('fl-delete-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('fl-confirm-delete-btn')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('fl-confirm-delete-btn'));

    await waitFor(() => {
      expect(submitSpy).toHaveBeenCalledTimes(1);
    });
    const firstArgPayload = submitSpy.mock.calls[0]?.[1];
    const submittedCmds =
      firstArgPayload && 'batch' in firstArgPayload
        ? firstArgPayload.batch.commands
        : (firstArgPayload?.commands ?? []);
    expect(
      submittedCmds.some(
        (c) => c.command.kind === 'DeleteFlightLine' && c.command.flightLineId === flId,
      ),
    ).toBe(true);
    expect(submittedCmds.filter((c) => c.command.kind === 'CancelService')).toHaveLength(10);
  });

  it('RT-4b: always edits all 4 cabin prices in a 2×2 grid on FlightLineEditorModal, and expands 4-cabin + Total breakdown in SinglePairModal My Flights & RoutesPortfolioScreen with rival redaction', async () => {
    const flId = asFlightLineId('FL_01');
    const svcOut = asServiceId('SVC_FL01_HKG_JFK');
    const svcIn = asServiceId('SVC_FL01_JFK_HKG');
    const rivalSvcId = asServiceId('SVC_RIVAL_HKG_JFK');

    const ownCabinFares = {
      economy: '65000',
      premiumEconomy: '115000',
      business: '240000',
      first: '420000',
    };
    const ownScheduledByCabin = {
      economy: 1200,
      premiumEconomy: 180,
      business: 140,
      first: 0,
    };
    const ownTraffic = {
      serviceId: svcOut,
      airlineId: WORLD.playerAirlineId,
      originId: HKG.id,
      destinationId: JFK.id,
      departures: 7,
      offeredSeats: '1520',
      boardedPassengers: '1290',
      loadFactorBps: 8487,
      offeredSeatsByCabin: { economy: '1200', premiumEconomy: '180', business: '140', first: '0' },
      boardedPassengersByCabin: { economy: '1040', premiumEconomy: '140', business: '110', first: '0' },
      loadFactorBpsByCabin: { economy: 8667, premiumEconomy: 7778, business: 7857, first: null },
    };
    const ownFin = {
      legRevenueCents: '110100000',
      legOperatingCostCents: '72000000',
      legContributionCents: '38100000',
      ownRevenueCentsByCabin: {
        economy: '67600000',
        premiumEconomy: '16100000',
        business: '26400000',
        first: '0',
      },
    };
    const rivalTraffic = {
      serviceId: rivalSvcId,
      airlineId: asAirlineId('AIR_RIVAL'),
      originId: HKG.id,
      destinationId: JFK.id,
      departures: 7,
      offeredSeats: '1400',
      boardedPassengers: '1050',
      loadFactorBps: 7500,
      offeredSeatsByCabin: { economy: '1120', premiumEconomy: '0', business: '280', first: '0' },
      boardedPassengersByCabin: { economy: '840', premiumEconomy: '0', business: '210', first: '0' },
      loadFactorBpsByCabin: { economy: 7500, premiumEconomy: null, business: 7500, first: null },
    };

    const flTemplate: FlightLineView = {
      id: flId,
      airlineId: WORLD.playerAirlineId,
      flightNumberPrefix: 'PA100',
      legFlightNumbers: ['PA101', 'PA102'],
      baseId: HKG.id,
      stopAirportIds: [HKG.id, JFK.id],
      aircraftTypeId: WB_TYPE.id,
      timeReference: 'base_local',
      departureMinute: 480,
      legDwellMinutes: [90, 90],
      activeWeekdays: [0, 1, 2, 3, 4, 5, 6],
      legServiceIds: [svcOut, svcIn],
      throughDraftFares: [],
    };

    mockBaseApis({
      flightLines: [flTemplate],
      services: [
        {
          id: svcOut,
          airlineId: WORLD.playerAirlineId,
          airlineName: WORLD.player.name,
          relationship: 'own',
          originId: HKG.id,
          destinationId: JFK.id,
          fareCents: '65000',
          cabinFaresCents: ownCabinFares,
          lifecycle: 'active',
          discontinueEffectiveMinute: null,
          weeklyFrequency: 7,
          weeklySeatCapacity: 1520,
          scheduledWeeklySeatsByCabin: ownScheduledByCabin,
          lastWeekTraffic: ownTraffic,
          ownLastWeekFinancials: ownFin,
        },
        {
          id: svcIn,
          airlineId: WORLD.playerAirlineId,
          airlineName: WORLD.player.name,
          relationship: 'own',
          originId: JFK.id,
          destinationId: HKG.id,
          fareCents: '65000',
          cabinFaresCents: ownCabinFares,
          lifecycle: 'active',
          discontinueEffectiveMinute: null,
          weeklyFrequency: 7,
          weeklySeatCapacity: 1520,
          scheduledWeeklySeatsByCabin: ownScheduledByCabin,
        },
      ],
    });

    vi.spyOn(apiClient, 'listRoutes').mockImplementation((_wId, query) => {
      if (query?.scope === 'all') {
        return Promise.resolve({
          stateVersion: WORLD.stateVersion,
          scope: 'all',
          total: 2,
          page: 1,
          pageSize: 200,
          services: [
            {
              id: svcOut,
              airlineId: WORLD.playerAirlineId,
              airlineName: WORLD.player.name,
              relationship: 'own',
              originId: HKG.id,
              destinationId: JFK.id,
              fareCents: '65000',
              cabinFaresCents: ownCabinFares,
              lifecycle: 'active',
              discontinueEffectiveMinute: null,
              weeklyFrequency: 7,
              weeklySeatCapacity: 1520,
              scheduledWeeklySeatsByCabin: ownScheduledByCabin,
              lastWeekTraffic: ownTraffic,
              ownLastWeekFinancials: ownFin,
            },
            {
              id: rivalSvcId,
              airlineId: asAirlineId('AIR_RIVAL'),
              airlineName: 'Rival Air',
              relationship: 'rival',
              originId: HKG.id,
              destinationId: JFK.id,
              fareCents: '70000',
              cabinFaresCents: { economy: '70000', business: '250000' },
              lifecycle: 'active',
              discontinueEffectiveMinute: null,
              weeklyFrequency: 7,
              weeklySeatCapacity: 1400,
              scheduledWeeklySeatsByCabin: {
                economy: 1120,
                premiumEconomy: 0,
                business: 280,
                first: 0,
              },
              lastWeekTraffic: rivalTraffic,
              ownLastWeekFinancials: null,
            },
          ],
          throughServices: [],
          occurrences: [],
        });
      }
      return Promise.resolve({
        stateVersion: WORLD.stateVersion,
        scope: 'own',
        total: 2,
        page: 1,
        pageSize: 200,
        services: [
          {
            id: svcOut,
            airlineId: WORLD.playerAirlineId,
            airlineName: WORLD.player.name,
            relationship: 'own',
            originId: HKG.id,
            destinationId: JFK.id,
            fareCents: '65000',
            cabinFaresCents: ownCabinFares,
            lifecycle: 'active',
            discontinueEffectiveMinute: null,
            weeklyFrequency: 7,
            weeklySeatCapacity: 1520,
            scheduledWeeklySeatsByCabin: ownScheduledByCabin,
            lastWeekTraffic: ownTraffic,
            ownLastWeekFinancials: ownFin,
          },
          {
            id: svcIn,
            airlineId: WORLD.playerAirlineId,
            airlineName: WORLD.player.name,
            relationship: 'own',
            originId: JFK.id,
            destinationId: HKG.id,
            fareCents: '65000',
            cabinFaresCents: ownCabinFares,
            lifecycle: 'active',
            discontinueEffectiveMinute: null,
            weeklyFrequency: 7,
            weeklySeatCapacity: 1520,
            scheduledWeeklySeatsByCabin: ownScheduledByCabin,
          },
        ],
        throughServices: [],
        occurrences: [],
        flightLines: [flTemplate],
      });
    });

    vi.spyOn(apiClient, 'getRoutePairDetail').mockResolvedValue({
      stateVersion: WORLD.stateVersion,
      planQueueRevision: 0,
      simMinute: WORLD.simMinute,
      nextBoundaryMinute: 10_080,
      pairKey: `${HKG.id}|${JFK.id}`,
      airportAId: HKG.id,
      airportBId: JFK.id,
      distanceMeters: 12_970_000,
      airportA: HKG,
      airportB: JFK,
      demandAtoB: {
        originId: HKG.id,
        destinationId: JFK.id,
        originUtcOffsetMinutes: 480,
        weeklyPotentialDemand: '4000',
        hourly: Array.from({ length: 24 }, (_, h) => ({
          localHour: h,
          leisureDemand: '100',
          businessDemand: '40',
          premiumDemand: '20',
          totalDemand: '160',
        })),
      },
      demandBtoA: {
        originId: JFK.id,
        destinationId: HKG.id,
        originUtcOffsetMinutes: -300,
        weeklyPotentialDemand: '4000',
        hourly: Array.from({ length: 24 }, (_, h) => ({
          localHour: h,
          leisureDemand: '100',
          businessDemand: '40',
          premiumDemand: '20',
          totalDemand: '160',
        })),
      },
      marketShare: { latestWeekIndex: 0, aToB: [], bToA: [] },
      totals: {
        airlineCount: 1,
        ownAirlineActive: true,
        partnerAirlineCount: 0,
        rivalAirlineCount: 0,
        weeklyCommittedFlights: 14,
        weeklyQueuedOwnFlights: 0,
      },
      services: [
        {
          serviceId: svcOut,
          airlineId: WORLD.playerAirlineId,
          airlineName: WORLD.player.name,
          relationship: 'own',
          direction: 'A_TO_B',
          originId: HKG.id,
          destinationId: JFK.id,
          throughServiceIds: [],
          fareCents: '65000',
          cabinFaresCents: ownCabinFares,
          maxBoardedPassengers: null,
          lifecycle: 'active',
          weeklyFrequency: 7,
          weeklySeatCapacity: 1520,
          scheduledWeeklySeatsByCabin: ownScheduledByCabin,
          aircraftTypeIds: [WB_TYPE.id],
          effectiveFromMinute: 0,
          lastWeekTraffic: ownTraffic,
          discontinueEffectiveMinute: null,
          isQueuedOnly: false,
          queuedChanges: [],
          ownLastWeekFinancials: ownFin,
        },
      ],
      patterns: [],
    });

    // 1. SinglePairModal -> My Flights: collapsed shows active cabins (no First since 0 seats);
    //    clicking the row expands all 4 cabins + Total P&L, while clicking Edit opens FlightLineEditorModal directly!
    const openEditorSpy = vi.spyOn(useAppStore.getState(), 'openFlightLineEditor');
    const { qc, i18n } = await makeTestWrapper();
    const { unmount: unmountPair } = render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <SinglePairModal
            open
            airportAId={HKG.id}
            airportBId={JFK.id}
            initialTab="own"
            world={WORLD}
            locale="en"
            onClose={() => undefined}
            onOpenCreateService={() => undefined}
          />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId(`pair-own-flight-row-${svcOut}`)).toBeTruthy();
    });
    // Collapsed row shows Econ, Prem, Biz (active cabins) and hides 0-seat First for scannability
    expect(screen.getByTestId(`pair-own-fare-${svcOut}-economy`)).toBeTruthy();
    expect(screen.getByTestId(`pair-own-fare-${svcOut}-business`)).toBeTruthy();
    expect(screen.queryByTestId(`pair-own-fare-${svcOut}-first`)).toBeNull();
    expect(screen.queryByTestId(`pair-own-flight-breakdown-row-${svcOut}`)).toBeNull();

    // Clicking Edit does NOT toggle row expansion and opens FlightLineEditorModal directly
    fireEvent.click(screen.getByTestId(`pair-own-edit-${svcOut}`));
    expect(openEditorSpy).toHaveBeenCalledWith(expect.objectContaining({ flightLineId: flId }));
    expect(screen.queryByTestId(`pair-own-flight-breakdown-row-${svcOut}`)).toBeNull();

    // RT-4e: Clicking the expand chevron button toggles cleanly once (no double-toggle bubbling onto <tr>)
    const pairToggleBtn = screen.getByTestId(`flight-cabin-toggle-${svcOut}`);
    fireEvent.click(pairToggleBtn);
    expect(screen.getByTestId(`pair-own-flight-row-${svcOut}`).getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId(`pair-own-flight-breakdown-row-${svcOut}`)).toBeTruthy();
    fireEvent.click(pairToggleBtn);
    expect(screen.getByTestId(`pair-own-flight-row-${svcOut}`).getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId(`pair-own-flight-breakdown-row-${svcOut}`)).toBeNull();

    // RT-4e: Clicking a read-only Mon–Sun status pill inside the row expands FlightCabinBreakdownPanel
    fireEvent.click(screen.getByTestId(`pair-own-cycle-pill-${svcOut}-mon`));
    expect(screen.getByTestId(`pair-own-flight-row-${svcOut}`).getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId(`pair-own-flight-breakdown-row-${svcOut}`)).toBeTruthy();
    expect(screen.getByTestId(`cabin-breakdown-row-${svcOut}-economy`)).toBeTruthy();
    expect(screen.getByTestId(`cabin-breakdown-row-${svcOut}-premiumEconomy`)).toBeTruthy();
    expect(screen.getByTestId(`cabin-breakdown-row-${svcOut}-business`)).toBeTruthy();
    expect(screen.getByTestId(`cabin-breakdown-row-${svcOut}-first`)).toBeTruthy();
    expect(screen.getByTestId(`cabin-breakdown-row-${svcOut}-total`)).toBeTruthy();
    expect(screen.getByTestId(`cabin-breakdown-rev-${svcOut}-business`).textContent).toContain('$264,000');
    expect(screen.getByTestId(`cabin-breakdown-pnl-${svcOut}`).textContent).toContain('$381,000');
    unmountPair();

    // 2. RoutesPortfolioScreen: click-to-expand in BOTH My Routes AND All Routes (with strict rival redaction to —)
    const { qc: qcRoutes, i18n: i18nRoutes } = await makeTestWrapper();
    const { rerender: rerenderRoutes } = render(
      <QueryClientProvider client={qcRoutes}>
        <I18nextProvider i18n={i18nRoutes}>
          <RoutesPortfolioScreen world={WORLD} locale="en" />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId(`routes-leg-row-${svcOut}`)).toBeTruthy();
    });
    // Clicking Edit opens FlightLineEditorModal without expanding the row
    openEditorSpy.mockClear();
    fireEvent.click(screen.getByTestId(`route-edit-fl-${svcOut}`));
    expect(openEditorSpy).toHaveBeenCalledWith(expect.objectContaining({ flightLineId: flId }));
    expect(screen.queryByTestId(`routes-leg-breakdown-row-${svcOut}`)).toBeNull();

    // Clicking the expand chevron button toggles cleanly once without double-toggling
    const routesToggleBtn = screen.getByTestId(`flight-cabin-toggle-${svcOut}`);
    fireEvent.click(routesToggleBtn);
    expect(screen.getByTestId(`routes-leg-row-${svcOut}`).getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId(`routes-leg-breakdown-row-${svcOut}`)).toBeTruthy();
    fireEvent.click(routesToggleBtn);
    expect(screen.getByTestId(`routes-leg-row-${svcOut}`).getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId(`routes-leg-breakdown-row-${svcOut}`)).toBeNull();

    // Clicking a read-only Mon–Sun weekday status pill inside the row expands FlightCabinBreakdownPanel
    fireEvent.click(screen.getByTestId(`routes-cycle-pill-${svcOut}-mon`));
    expect(screen.getByTestId(`routes-leg-row-${svcOut}`).getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId(`routes-leg-breakdown-row-${svcOut}`)).toBeTruthy();
    expect(screen.getByTestId(`cabin-breakdown-rev-${svcOut}-economy`).textContent).toContain('$676,000');

    // Expanded serviceId state persists cleanly across live world updates / query refetches
    rerenderRoutes(
      <QueryClientProvider client={qcRoutes}>
        <I18nextProvider i18n={i18nRoutes}>
          <RoutesPortfolioScreen
            world={{ ...WORLD, simMinute: WORLD.simMinute + 5, stateVersion: WORLD.stateVersion + 1 }}
            locale="en"
          />
        </I18nextProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(screen.getByTestId(`routes-leg-breakdown-row-${svcOut}`)).toBeTruthy();
    });

    // Switch to All Routes and expand rival row -> public per-cabin seats/traffic visible, all money redacted to —!
    fireEvent.click(screen.getByTestId('routes-scope-all'));
    await waitFor(() => {
      expect(screen.getByTestId(`routes-all-row-${rivalSvcId}`)).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId(`flight-cabin-toggle-${rivalSvcId}`));
    expect(screen.getByTestId(`routes-all-row-${rivalSvcId}`).getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId(`routes-all-breakdown-row-${rivalSvcId}`)).toBeTruthy();
    expect(screen.getByTestId(`cabin-breakdown-row-${rivalSvcId}-business`).textContent).toContain('280');
    expect(screen.getByTestId(`cabin-breakdown-rev-${rivalSvcId}-economy`).textContent.trim()).toBe('—');
    expect(screen.getByTestId(`cabin-breakdown-rev-${rivalSvcId}-total`).textContent.trim()).toBe('—');
    expect(screen.getByTestId(`cabin-breakdown-pnl-${rivalSvcId}`).textContent).not.toContain('$');
  });

  it('RT-4c: PKX<->ICN FlightLineEditorModal restores offset-free cross-timezone subtitles and keeps Axis (PKX <-> UTC) 100% display-invariant without false overlap on AC_0009', async () => {
    const pkxAp: PublicAirportView = {
      ...HKG,
      id: asAirportId('APT_PKX'),
      iataCode: 'PKX',
      icaoCode: 'ZBAD',
      name: 'Beijing Daxing Intl',
      city: 'Beijing',
      country: 'CN',
      latitudeMicrodeg: 39_509_800,
      longitudeMicrodeg: 116_410_500,
      utcOffsetMinutes: 480,
    };
    const icnAp: PublicAirportView = {
      ...HKG,
      id: asAirportId('APT_ICN'),
      iataCode: 'ICN',
      icaoCode: 'RKSI',
      name: 'Incheon Intl',
      city: 'Seoul',
      country: 'KR',
      latitudeMicrodeg: 37_469_100,
      longitudeMicrodeg: 126_450_500,
      utcOffsetMinutes: 540,
    };
    const urcAp: PublicAirportView = {
      ...HKG,
      id: asAirportId('APT_URC'),
      iataCode: 'URC',
      icaoCode: 'ZWWW',
      name: 'Urumqi Diwopu Intl',
      city: 'Urumqi',
      country: 'CN',
      latitudeMicrodeg: 43_907_100,
      longitudeMicrodeg: 87_474_200,
      utcOffsetMinutes: 480,
    };
    const realtimeWorld: WorldSummaryResponse = {
      ...WORLD,
      simMinute: 4_320,
      settings: { ...WORLD.settings, clockMode: 'realtime' },
      player: {
        ...WORLD.player,
        homeAirportId: pkxAp.id,
        operatingBaseIds: [pkxAp.id],
      },
    };
    const svcPa401 = asServiceId('SVC_PA401');
    const svcPa402 = asServiceId('SVC_PA402');
    const svcUrcOut = asServiceId('SVC_URC_OUT');
    const svcUrcIn = asServiceId('SVC_URC_IN');
    const ac9Id = asAircraftId('AC_0009');
    const flPa400: FlightLineView = {
      id: asFlightLineId('FL_04'),
      airlineId: WORLD.playerAirlineId,
      flightNumberPrefix: 'PA400',
      legFlightNumbers: ['PA401', 'PA402'],
      baseId: pkxAp.id,
      stopAirportIds: [pkxAp.id, icnAp.id],
      aircraftTypeId: NB_TYPE.id,
      timeReference: 'base_local',
      departureMinute: 1280, // 21:20 PKX = 13:20 UTC
      legDwellMinutes: [40, 40],
      activeWeekdays: [0, 1, 2, 3, 4, 5, 6],
      legServiceIds: [svcPa401, svcPa402],
      throughDraftFares: [],
    };
    const flUrc: FlightLineView = {
      id: asFlightLineId('FL_05'),
      airlineId: WORLD.playerAirlineId,
      flightNumberPrefix: 'PA500',
      legFlightNumbers: ['PA501', 'PA502'],
      baseId: pkxAp.id,
      stopAirportIds: [pkxAp.id, urcAp.id],
      aircraftTypeId: NB_TYPE.id,
      timeReference: 'base_local',
      departureMinute: 320, // 05:20 PKX = 21:20 UTC (would collide if PA400 were mis-interpreted as 21:20 UTC!)
      legDwellMinutes: [45, 45],
      activeWeekdays: [0, 1, 2, 3, 4, 5, 6],
      legServiceIds: [svcUrcOut, svcUrcIn],
      throughDraftFares: [],
    };
    const ac9Rotations = [
      ...Array.from({ length: 7 }, (_, d) => ({
        rotationId: asRotationId(`ROT_FL_04_D${String(d + 1)}`),
        aircraft: { aircraftId: ac9Id } as const,
        departureMinuteOfWeek: ((d * 1440 + 1280 - 480) % 10080 + 10080) % 10080, // 13:20 UTC
        legs: [
          { legId: 'L1', serviceId: svcPa401, dwellAfterArrivalMinutes: 40 },
          { legId: 'L2', serviceId: svcPa402, dwellAfterArrivalMinutes: 40 },
        ],
      })),
      ...Array.from({ length: 7 }, (_, d) => ({
        rotationId: asRotationId(`ROT_FL_05_D${String(d + 1)}`),
        aircraft: { aircraftId: ac9Id } as const,
        departureMinuteOfWeek: ((d * 1440 + 320 - 480) % 10080 + 10080) % 10080, // 21:20 UTC
        legs: [
          { legId: 'L1', serviceId: svcUrcOut, dwellAfterArrivalMinutes: 45 },
          { legId: 'L2', serviceId: svcUrcIn, dwellAfterArrivalMinutes: 45 },
        ],
      })),
    ];

    const forecastPayloads: unknown[] = [];
    mockBaseApis({
      airports: [pkxAp, icnAp, urcAp],
      fleet: [
        {
          ...COMMITTED_AC1,
          id: ac9Id,
          typeId: NB_TYPE.id,
          ownerAirlineId: WORLD.playerAirlineId,
          maintenanceBaseId: pkxAp.id,
          currentAirportId: pkxAp.id,
          lifecycle: 'active',
          purchasedAtMinute: 0,
          purchasePriceCents: NB_TYPE.purchasePriceCents,
          accumulatedDepreciationCents: '0',
          groundOccupancyUntilMinute: 4_000,
          retirementEffectiveMinute: null,
          operationalState: 'idle_at_base',
          activeRevision: {
            revisionId: asRevisionId('REV_AC9_LIVE'),
            effectiveFromMinute: 0,
            rotations: ac9Rotations,
          },
          pendingRevisions: [],
          earliestUnfrozenTransitionMinute: 4_320,
        },
      ],
      services: [
        {
          id: svcPa401,
          airlineId: WORLD.playerAirlineId,
          originId: pkxAp.id,
          destinationId: icnAp.id,
          fareCents: '21000',
          lifecycle: 'active',
          discontinueEffectiveMinute: null,
          weeklyFrequency: 7,
          weeklySeatCapacity: 1260,
          relationship: 'own',
        },
        {
          id: svcPa402,
          airlineId: WORLD.playerAirlineId,
          originId: icnAp.id,
          destinationId: pkxAp.id,
          fareCents: '21000',
          lifecycle: 'active',
          discontinueEffectiveMinute: null,
          weeklyFrequency: 7,
          weeklySeatCapacity: 1260,
          relationship: 'own',
        },
        {
          id: svcUrcOut,
          airlineId: WORLD.playerAirlineId,
          originId: pkxAp.id,
          destinationId: urcAp.id,
          fareCents: '28000',
          lifecycle: 'active',
          discontinueEffectiveMinute: null,
          weeklyFrequency: 7,
          weeklySeatCapacity: 1260,
          relationship: 'own',
        },
        {
          id: svcUrcIn,
          airlineId: WORLD.playerAirlineId,
          originId: urcAp.id,
          destinationId: pkxAp.id,
          fareCents: '28000',
          lifecycle: 'active',
          discontinueEffectiveMinute: null,
          weeklyFrequency: 7,
          weeklySeatCapacity: 1260,
          relationship: 'own',
        },
      ],
      flightLines: [flPa400, flUrc],
    });
    vi.spyOn(apiClient, 'forecastBatch').mockImplementation((_worldId, payload) => {
      forecastPayloads.push(payload);
      return Promise.resolve({
        stateVersion: 1,
        nextBoundaryMinute: 4_320,
        isEstimate: true,
        valid: true,
        conflicts: [],
        earliestSafeTransitions: [],
        occurrences: [],
        totals: {
          estimatedPassengers: 2100,
          estimatedRevenueCents: '44100000',
          estimatedOperatingCostCents: '21000000',
          estimatedContributionCents: '23100000',
        },
        local24hDemandCurves: [],
        airportSlotCurves: [],
      });
    });

    const { qc, i18n } = await makeTestWrapper();
    render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <FlightLineEditorModal
            open
            world={realtimeWorld}
            airports={[pkxAp, icnAp, urcAp]}
            locale="en"
            target={{ flightLineId: flPa400.id }}
            suspendedForMapPick={false}
            onClose={() => undefined}
          />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId<HTMLInputElement>('fl-leg-dep-0').value).toBe('21:20');
    });

    // 1. Axis = PKX (UTC+08:00), Edit = Airport Local:
    //    PA401 Dep (PKX) has NO subtitle; PA401 Arr (ICN) shows `PKX <time>` with zero `UTC+` text
    expect(screen.queryByTestId('fl-leg-dep-sub-0')).toBeNull();
    const arrInputPkxAxis = screen.getByTestId<HTMLInputElement>('fl-leg-arr-0').value;
    const arrSubPkxAxis = screen.getByTestId('fl-leg-arr-sub-0').textContent;
    expect(arrSubPkxAxis).toMatch(/^PKX \d{2}:\d{2}/);
    expect(arrSubPkxAxis).not.toContain('UTC+');

    // Capture Mon Gantt PA401 bar left position under PKX axis (`21:20` = 1280/1440 ≈ 88.9%)
    const findMonPa401Bar = (): HTMLElement => {
      const monRow = screen.getByTestId('fl-main-gantt-day-0');
      const bars = monRow.querySelectorAll<HTMLElement>('[data-testid="fl-main-gantt-bar-assigned"]');
      const matched = [...bars].find((el) => el.textContent.includes('PA401'));
      if (!matched) {
        throw new Error('Expected PA401 bar on Mon Gantt row');
      }
      return matched;
    };
    const barMonPkx = findMonPa401Bar();
    const leftPctPkx = parseFloat(barMonPkx.style.left);
    expect(leftPctPkx).toBeCloseTo((1280 / 1440) * 100, 1); // 21:20 PKX

    // 2. Toggle Axis -> UTC: MUST be a 100% pure display transform!
    fireEvent.click(screen.getByTestId('fl-time-ref-utc'));

    // PA401 Dep stays `21:20` (NEVER `05:20`!), now with `UTC 13:20` subtitle; PA401 Arr stays identical with `UTC ... · PKX ...` subtitle
    expect(screen.getByTestId<HTMLInputElement>('fl-leg-dep-0').value).toBe('21:20');
    expect(screen.queryByTestId('fl-leg-dep-day-0')).toBeNull();
    expect(screen.getByTestId('fl-leg-dep-sub-0').textContent).toBe('UTC 13:20');
    expect(screen.getByTestId<HTMLInputElement>('fl-leg-arr-0').value).toBe(arrInputPkxAxis);
    expect(screen.getByTestId('fl-leg-arr-sub-0').textContent).toMatch(/^UTC \d{2}:\d{2} · PKX \d{2}:\d{2}/);

    // MainGanttWithGhost bar shifts cleanly by -8h from 21:20 PKX (~88.9%) to 13:20 UTC (800/1440 ≈ 55.6%)
    // with ZERO overlap conflict against AC_0009's 05:20 PKX (21:20 UTC) PKX<->URC rotation!
    const barMonUtc = findMonPa401Bar();
    const leftPctUtc = parseFloat(barMonUtc.style.left);
    expect(leftPctUtc).toBeCloseTo((800 / 1440) * 100, 1);
    expect(screen.queryByTestId('fl-main-gantt-bar-conflict')).toBeNull();
    expect(screen.queryByText(/overlaps/i)).toBeNull();

    // 3. Toggle Edit -> Ref Axis while Axis = UTC: PA401 Dep shows `13:20` with `PKX 21:20` subtitle
    fireEvent.click(screen.getByTestId('fl-input-tz-ref'));
    expect(screen.getByTestId<HTMLInputElement>('fl-leg-dep-0').value).toBe('13:20');
    expect(screen.getByTestId('fl-leg-dep-sub-0').textContent).toBe('PKX 21:20');
    expect(screen.getByTestId('fl-leg-arr-sub-0').textContent).toBe(`ICN ${arrInputPkxAxis}`);
  });
});
