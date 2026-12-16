// @vitest-environment jsdom
import {
  asAircraftId,
  asAircraftTypeId,
  asAirlineId,
  asAirportId,
  asBatchId,
  asCatalogId,
  asCommandId,
  asOccurrenceId,
  asRevisionId,
  asRotationId,
  asServiceId,
  asWorldId,
  type AircraftTypeFixture,
  type OwnAircraftView,
  type PendingPlanSummaryView,
  type PlannedAircraftView,
  type PublicAirportView,
  type RoutePairDetailResponse,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as apiClient from '../api/client.js';
import { MultiAircraftAssignModal } from '../components/MultiAircraftAssignModal.js';
import { SinglePairModal } from '../components/SinglePairModal.js';
import { createWebI18n } from '../i18n/index.js';
import { useAppStore } from '../state/useAppStore.js';
import { RouteEditorScreen } from './RouteEditorScreen.js';
import { RoutesPortfolioScreen } from './RoutesPortfolioScreen.js';
import { buildRoundTripRotations } from './scheduleHelpers.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useAppStore.getState().leaveWorldToMainMenu();
});

const WORLD: WorldSummaryResponse = {
  worldId: asWorldId('w-p115'),
  ownerId: 'owner-1',
  name: 'P1-1.5 Test World',
  seed: 'seed-p115',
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

async function makeTestWrapper() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const i18n = await createWebI18n('en', { bindReact: true });
  return { qc, i18n };
}

describe('P1-1.5 Multi-Wave Timetable, Standalone Route Book, & Multi-Aircraft Assignment UI', () => {
  it('renders Unassigned (0/wk) standalone Route Book entries in RoutesPortfolioScreen and resets P1-1.5 store drafts on world switch', async () => {
    const routeBookPlan: PendingPlanSummaryView = {
      batchId: asBatchId('batch-rb-1'),
      queueOrder: 1,
      planRevision: 1,
      expectedVersion: 1,
      label: 'Route Book',
      estimatedOutflowCents: '0',
      createdAircraftRefs: [],
      touchedAirportIds: [HKG.id, TPE.id],
      batch: {
        id: asBatchId('batch-rb-1'),
        commands: [
          {
            id: asCommandId('cmd-rb-1'),
            worldId: WORLD.worldId,
            airlineId: WORLD.playerAirlineId,
            expectedVersion: 1,
            command: {
              kind: 'UpsertService',
              serviceId: asServiceId('SVC_HKG_TPE'),
              originId: HKG.id,
              destinationId: TPE.id,
              fareCents: 18500,
            },
          },
        ],
      },
    };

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
      aircraftTypes: [WB_TYPE],
      fleet: [COMMITTED_AC1],
    });
    vi.spyOn(apiClient, 'listRoutes').mockResolvedValue({
      stateVersion: 1,
      scope: 'own',
      total: 0,
      page: 1,
      pageSize: 200,
      services: [],
      throughServices: [],
      occurrences: [],
    });
    vi.spyOn(apiClient, 'getPlanProjection').mockResolvedValue({
      stateVersion: 1,
      planQueueRevision: 2,
      airlineId: WORLD.playerAirlineId,
      nextBoundaryMinute: 20_160,
      queuedOutflowCents: '0',
      projectedRemainingCashCents: '25000000000',
      pendingPlans: [routeBookPlan],
      plannedOperatingBaseIds: [HKG.id],
      plannedFleet: [],
      plannedServices: [],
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
        equity: '25000000000',
        ticket_revenue: '0',
        operating_expenses: '0',
        depreciation_expense: '0',
        interest_expense: '0',
      },
      ledgerEntries: [],
      weeklyReports: [],
      rivalPublicReports: [],
    });

    const { qc, i18n } = await makeTestWrapper();
    render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <RoutesPortfolioScreen world={WORLD} locale="en" />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    const unassignedBadge = await screen.findByTestId('portfolio-unassigned-badge-SVC_HKG_TPE');
    expect(unassignedBadge.textContent).toContain('Unassigned (0/wk)');
    expect(
      screen
        .getByTestId('portfolio-coverage-SVC_HKG_TPE')
        .getAttribute('data-weekly-frequency'),
    ).toBe('0');

    // Clicking Assign Aircraft opens MultiAircraftModalTarget in store; world reset tears it down cleanly
    fireEvent.click(screen.getByTestId('portfolio-assign-aircraft-btn-SVC_HKG_TPE'));
    expect(useAppStore.getState().multiAircraftModalTarget).not.toBeNull();
    useAppStore.getState().upsertWorldCorridorDraft(WORLD.worldId, {
      corridorId: 'c1',
      stopAirportIds: [HKG.id, TPE.id],
      loopPattern: 'out_and_back',
      serviceOverrides: {},
      throughOverrides: {},
    });
    useAppStore.getState().resetForLoadedWorld(asWorldId('w-other'), HKG.id);
    expect(useAppStore.getState().multiAircraftModalTarget).toBeNull();
    expect(useAppStore.getState().pendingScheduleHandoff).toBeNull();
    expect(useAppStore.getState().routeEditorDraft.waves).toHaveLength(1);
  });

  it('supports Multi-Wave tabs (+ Add Rotation, Duplicate Wave), >24h auto-downgrade badge, and MultiAircraftAssignModal sequential PUT -> POST chaining', async () => {
    const buyPlan: PendingPlanSummaryView = {
      batchId: asBatchId('batch-buy-wb'),
      queueOrder: 1,
      planRevision: 1,
      expectedVersion: 1,
      label: 'Buy WB',
      estimatedOutflowCents: '14000000000',
      createdAircraftRefs: ['wb-new-1'],
      touchedAirportIds: [HKG.id],
      batch: {
        id: asBatchId('batch-buy-wb'),
        commands: [
          {
            id: asCommandId('cmd-buy-wb'),
            worldId: WORLD.worldId,
            airlineId: WORLD.playerAirlineId,
            expectedVersion: 1,
            command: {
              kind: 'BuyAircraft',
              ref: 'wb-new-1',
              typeId: WB_TYPE.id,
              baseId: HKG.id,
            },
          },
        ],
      },
    };
    const plannedWb: PlannedAircraftView = {
      planId: buyPlan.batchId,
      batchRef: 'wb-new-1',
      planningKey: 'batch-buy-wb:wb-new-1',
      typeId: WB_TYPE.id,
      plannedBaseId: HKG.id,
      configuredSeats: 320,
      purchasePriceCents: '14000000000',
      cabinRefitCostCents: '0',
      plannedScheduleRevision: null,
      effectiveFromMinute: 20_160,
      plannedOccurrences: [],
    };

    vi.spyOn(apiClient, 'listAirports').mockResolvedValue({
      stateVersion: 1,
      catalogId: WORLD.catalogId,
      catalogVersion: WORLD.catalogVersion,
      total: 3,
      page: 1,
      pageSize: 5000,
      airports: [HKG, JFK, TPE],
    });
    vi.spyOn(apiClient, 'getFleet').mockResolvedValue({
      stateVersion: 1,
      airlineId: WORLD.playerAirlineId,
      nextBoundaryMinute: 20_160,
      aircraftTypes: [WB_TYPE],
      fleet: [COMMITTED_AC1],
    });
    vi.spyOn(apiClient, 'listRoutes').mockResolvedValue({
      stateVersion: 1,
      scope: 'own',
      total: 0,
      page: 1,
      pageSize: 200,
      services: [],
      throughServices: [],
      occurrences: [],
    });
    vi.spyOn(apiClient, 'getPlanProjection').mockResolvedValue({
      stateVersion: 1,
      planQueueRevision: 2,
      airlineId: WORLD.playerAirlineId,
      nextBoundaryMinute: 20_160,
      queuedOutflowCents: '14000000000',
      projectedRemainingCashCents: '11000000000',
      pendingPlans: [buyPlan],
      plannedOperatingBaseIds: [HKG.id],
      plannedFleet: [plannedWb],
      plannedServices: [],
      queuedOwnRoutePairs: [],
    });

    const forecastSpy = vi.spyOn(apiClient, 'forecastBatch').mockResolvedValue({
      stateVersion: 1,
      planQueueRevision: 2,
      nextBoundaryMinute: 20_160,
      isEstimate: true,
      valid: true,
      conflicts: [],
      earliestSafeTransitions: [],
      occurrences: [],
      totals: {
        estimatedPassengers: 480,
        estimatedRevenueCents: '42000000',
        estimatedOperatingCostCents: '29000000',
        estimatedContributionCents: '13000000',
      },
      local24hDemandCurves: [],
      airportSlotCurves: [],
    });
    const amendSpy = vi.spyOn(apiClient, 'amendCommandBatch').mockResolvedValue({
      stateVersion: 1,
      planQueueRevision: 3,
      batchId: buyPlan.batchId,
      queueOrder: 1,
      planRevision: 2,
      status: 'PENDING',
    });
    const submitSpy = vi.spyOn(apiClient, 'submitCommandBatch').mockResolvedValue({
      stateVersion: 1,
      planQueueRevision: 4,
      batchId: asBatchId('batch-trailing'),
      queueOrder: 2,
      planRevision: 1,
      status: 'PENDING',
      expectedVersion: 1,
      deduplicated: false,
    });

    useAppStore.getState().resetForNewWorld(WORLD.worldId, HKG.id);
    useAppStore.getState().openScheduleWithIntent({
      source: 'airport_market',
      pair: { airportAId: HKG.id, airportBId: JFK.id, directionFilter: 'A_TO_B' },
      loopPattern: 'out_and_back',
    });
    const { qc, i18n } = await makeTestWrapper();

    render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <RouteEditorScreen world={WORLD} locale="en" />
          <MultiAircraftAssignModal
            open
            target={{
              stopAirportIds: [HKG.id, JFK.id],
              loopPattern: 'out_and_back',
              initialTargetDays: [true, true, false, false, false, false, false], // Mon + Tue on >24h HKG<->JFK
            }}
            world={WORLD}
            airports={[HKG, JFK, TPE]}
            locale="en"
            onClose={() => undefined}
          />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    // RouteEditorScreen hands off HKG -> JFK (>24h) => auto-downgrades to MWF and shows >24h badge!
    const cycleBadge = await screen.findByTestId('wave-cycle-over-24h-badge');
    expect(cycleBadge.textContent).toContain('> 24h');
    expect(
      screen.getByTestId<HTMLButtonElement>('wave-preset-daily').disabled,
    ).toBe(true);
    // Duplicate Wave adds Wave 2 without destroying Wave 1
    fireEvent.click(screen.getByTestId('wave-duplicate-btn'));
    expect(screen.getByTestId('wave-tab-0')).toBeDefined();
    expect(screen.getByTestId('wave-tab-1')).toBeDefined();

    // MultiAircraftAssignModal staggers Mon + Tue across AC_0001 (Mon) and planned wb-new-1 (Tue)
    expect(screen.getByTestId('multi-assign-coverage-summary').textContent).toContain(
      'Covered 2 / 2 target days',
    );
    fireEvent.click(screen.getByTestId('multi-assign-submit-btn'));

    await waitFor(() => {
      expect(forecastSpy).toHaveBeenCalledTimes(1);
      expect(amendSpy).toHaveBeenCalledTimes(1);
      expect(submitSpy).toHaveBeenCalledTimes(1);
    });
    // Pre-flight joint forecast received both trailing batch (arg 1) and amendBatches (arg 2)
    expect(forecastSpy.mock.calls[0]?.[1]?.commands.length).toBeGreaterThan(0);
    expect(forecastSpy.mock.calls[0]?.[2]?.amendBatches).toHaveLength(1);
    // Sequential PUT (expectedQueueRevision: 2 -> returns 3) chained into POST (expectedQueueRevision: 3)!
    expect(amendSpy.mock.calls[0]?.[2]?.expectedQueueRevision).toBe(2);
    const submittedPayload = submitSpy.mock.calls[0]?.[1];
    expect(
      submittedPayload && 'expectedQueueRevision' in submittedPayload
        ? submittedPayload.expectedQueueRevision
        : undefined,
    ).toBe(3);
  });

  it('opens Schedule in existing mode on AC_0001 with PEK <-> CAN focused when clicking Open in Schedule from SinglePairModal on canonical CAN <-> PEK (even when draft was stuck on buy_and_schedule and AAA is airports[0])', async () => {
    const AAA: PublicAirportView = {
      ...HKG,
      id: asAirportId('APT_AAA'),
      iataCode: 'AAA',
      icaoCode: 'NTGA',
      name: 'Anaa Atoll',
      city: 'Anaa',
      country: 'PF',
      region: 'OC',
      latitudeMicrodeg: -17_352_600,
      longitudeMicrodeg: -145_510_000,
      populationCatchment: 800,
      longestRunwayMeters: 1500,
      movementsPerHour: 6,
      movementsPer15Minutes: 2,
      utcOffsetMinutes: -600,
    };
    const CAN: PublicAirportView = {
      ...HKG,
      id: asAirportId('APT_CAN'),
      iataCode: 'CAN',
      icaoCode: 'ZGGG',
      name: 'Guangzhou Baiyun Intl',
      city: 'Guangzhou',
      country: 'CN',
      region: 'APAC',
      latitudeMicrodeg: 23_392_400,
      longitudeMicrodeg: 113_298_800,
      populationCatchment: 18_000_000,
      longestRunwayMeters: 3800,
      movementsPerHour: 76,
      movementsPer15Minutes: 22,
      utcOffsetMinutes: 480,
    };
    const PEK: PublicAirportView = {
      ...HKG,
      id: asAirportId('APT_PEK'),
      iataCode: 'PEK',
      icaoCode: 'ZBAA',
      name: 'Beijing Capital Intl',
      city: 'Beijing',
      country: 'CN',
      region: 'APAC',
      latitudeMicrodeg: 40_079_900,
      longitudeMicrodeg: 116_603_100,
      populationCatchment: 21_500_000,
      longestRunwayMeters: 3800,
      movementsPerHour: 88,
      movementsPer15Minutes: 26,
      utcOffsetMinutes: 480,
    };
    const PVG: PublicAirportView = {
      ...PEK,
      id: asAirportId('APT_PVG'),
      iataCode: 'PVG',
      icaoCode: 'ZSPD',
      name: 'Shanghai Pudong Intl',
      city: 'Shanghai',
      latitudeMicrodeg: 31_143_400,
      longitudeMicrodeg: 121_805_200,
      populationCatchment: 24_000_000,
      longestRunwayMeters: 4000,
      movementsPerHour: 82,
      movementsPer15Minutes: 24,
    };
    const pekWorld: WorldSummaryResponse = {
      ...WORLD,
      stateVersion: 2,
      simMinute: 20_160,
      player: {
        ...WORLD.player,
        homeAirportId: PEK.id,
        operatingBaseIds: [PEK.id],
        fleetCount: 1,
        activeServiceCount: 2,
      },
    };
    const pekCanRotations = buildRoundTripRotations({
      aircraftRef: { aircraftId: asAircraftId('AC_0001') },
      outboundServiceId: 'SVC_PEK_CAN',
      returnServiceId: 'SVC_CAN_PEK',
      blockMinutes: 190,
      dwellMinutes: 90,
      originUtcOffsetMinutes: 480,
      destinationUtcOffsetMinutes: 480,
      lockMode: 'departure',
      lockedLocalHour: 8,
      lockedLocalMinute: 0,
      daysOfWeek: [0, 1, 2, 3, 4, 5, 6],
    });
    const ac1Pek: OwnAircraftView = {
      ...COMMITTED_AC1,
      maintenanceBaseId: PEK.id,
      currentAirportId: PEK.id,
      activeRevision: {
        revisionId: asRevisionId('REV_1'),
        effectiveFromMinute: 10_080,
        rotations: [...pekCanRotations],
      },
    };
    const emptyHourly = Array.from({ length: 24 }, (_, h) => ({
      localHour: h,
      leisureDemand: '10',
      businessDemand: '5',
      premiumDemand: '2',
      totalDemand: '17',
    }));
    const pairDetail: RoutePairDetailResponse = {
      stateVersion: 2,
      planQueueRevision: 2,
      simMinute: 20_160,
      nextBoundaryMinute: 30_240,
      pairKey: 'APT_CAN|APT_PEK',
      airportAId: CAN.id,
      airportBId: PEK.id,
      distanceMeters: 1_888_000,
      airportA: CAN,
      airportB: PEK,
      demandAtoB: {
        originId: CAN.id,
        destinationId: PEK.id,
        originUtcOffsetMinutes: 480,
        weeklyPotentialDemand: '5000',
        hourly: emptyHourly,
      },
      demandBtoA: {
        originId: PEK.id,
        destinationId: CAN.id,
        originUtcOffsetMinutes: 480,
        weeklyPotentialDemand: '5000',
        hourly: emptyHourly,
      },
      marketShare: { latestWeekIndex: null, aToB: [], bToA: [] },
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
          serviceId: asServiceId('SVC_PEK_CAN'),
          airlineId: pekWorld.playerAirlineId,
          airlineName: pekWorld.player.name,
          relationship: 'own',
          direction: 'B_TO_A',
          originId: PEK.id,
          destinationId: CAN.id,
          throughServiceIds: [],
          fareCents: '22000',
          maxBoardedPassengers: null,
          lifecycle: 'active',
          weeklyFrequency: 7,
          aircraftTypeIds: [WB_TYPE.id],
          effectiveFromMinute: 10_080,
          lastWeekTraffic: null,
          discontinueEffectiveMinute: null,
          isQueuedOnly: false,
          queuedChanges: [],
          ownLastWeekFinancials: null,
        },
        {
          serviceId: asServiceId('SVC_CAN_PEK'),
          airlineId: pekWorld.playerAirlineId,
          airlineName: pekWorld.player.name,
          relationship: 'own',
          direction: 'A_TO_B',
          originId: CAN.id,
          destinationId: PEK.id,
          throughServiceIds: [],
          fareCents: '22000',
          maxBoardedPassengers: null,
          lifecycle: 'active',
          weeklyFrequency: 7,
          aircraftTypeIds: [WB_TYPE.id],
          effectiveFromMinute: 10_080,
          lastWeekTraffic: null,
          discontinueEffectiveMinute: null,
          isQueuedOnly: false,
          queuedChanges: [],
          ownLastWeekFinancials: null,
        },
      ],
      patterns: [],
    };

    vi.spyOn(apiClient, 'listAirports').mockResolvedValue({
      stateVersion: 2,
      catalogId: pekWorld.catalogId,
      catalogVersion: pekWorld.catalogVersion,
      total: 4,
      page: 1,
      pageSize: 5000,
      airports: [AAA, CAN, PEK, PVG],
    });
    vi.spyOn(apiClient, 'getFleet').mockResolvedValue({
      stateVersion: 2,
      airlineId: pekWorld.playerAirlineId,
      nextBoundaryMinute: 30_240,
      aircraftTypes: [WB_TYPE],
      fleet: [ac1Pek],
    });
    vi.spyOn(apiClient, 'listRoutes').mockResolvedValue({
      stateVersion: 2,
      scope: 'own',
      total: 2,
      page: 1,
      pageSize: 200,
      services: [
        {
          id: asServiceId('SVC_PEK_CAN'),
          airlineId: pekWorld.playerAirlineId,
          originId: PEK.id,
          destinationId: CAN.id,
          fareCents: '22000',
          lifecycle: 'active',
          discontinueEffectiveMinute: null,
        },
        {
          id: asServiceId('SVC_CAN_PEK'),
          airlineId: pekWorld.playerAirlineId,
          originId: CAN.id,
          destinationId: PEK.id,
          fareCents: '22000',
          lifecycle: 'active',
          discontinueEffectiveMinute: null,
        },
      ],
      throughServices: [],
      occurrences: [],
    });
    vi.spyOn(apiClient, 'getPlanProjection').mockResolvedValue({
      stateVersion: 2,
      planQueueRevision: 2,
      airlineId: pekWorld.playerAirlineId,
      nextBoundaryMinute: 30_240,
      queuedOutflowCents: '0',
      projectedRemainingCashCents: '11000000000',
      pendingPlans: [],
      plannedOperatingBaseIds: [PEK.id],
      plannedFleet: [],
      plannedServices: [],
      queuedOwnRoutePairs: [],
    });
    vi.spyOn(apiClient, 'getRoutePairDetail').mockResolvedValue(pairDetail);

    // Simulate draft left stuck in Atomic Buy + Schedule from Week 1!
    useAppStore.getState().resetForNewWorld(pekWorld.worldId, PEK.id);
    useAppStore.getState().patchRouteEditorDraft({ assignmentMode: 'buy_and_schedule' });

    const { qc, i18n } = await makeTestWrapper();
    const PairToScheduleHarness = () => {
      const activeScreen = useAppStore((s) => s.activeScreen);
      return activeScreen === 'schedule' ? (
        <RouteEditorScreen world={pekWorld} locale="en" />
      ) : (
        <SinglePairModal
          open
          airportAId={CAN.id}
          airportBId={PEK.id}
          world={pekWorld}
          locale="en"
          onClose={() => undefined}
          onOpenCreateService={() => undefined}
        />
      );
    };

    render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <PairToScheduleHarness />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    const openBtn = await screen.findByTestId('single-pair-open-schedule-btn');
    fireEvent.click(openBtn);

    await waitFor(() => {
      expect(screen.getByTestId<HTMLSelectElement>('route-assign-mode').value).toBe('existing');
      expect(screen.getByTestId<HTMLSelectElement>('route-aircraft-select').value).toBe('AC_0001');
      expect(screen.getByTestId('route-stop-0').getAttribute('data-selected-value')).toBe(PEK.id);
      expect(screen.getByTestId('route-destination').getAttribute('data-selected-value')).toBe(
        CAN.id,
      );
    });
  });

  it('appends and focuses Wave 2 on AC_0001 while keeping Wave 1 (PEK <-> TFU) intact when clicking Open in Schedule on an Unassigned (0/wk) route in RoutesPortfolioScreen', async () => {
    const PEK: PublicAirportView = {
      ...HKG,
      id: asAirportId('APT_PEK'),
      iataCode: 'PEK',
      icaoCode: 'ZBAA',
      name: 'Beijing Capital Intl',
      city: 'Beijing',
      country: 'CN',
      region: 'APAC',
      latitudeMicrodeg: 40_079_900,
      longitudeMicrodeg: 116_603_100,
      movementsPerHour: 88,
      movementsPer15Minutes: 26,
      utcOffsetMinutes: 480,
    };
    const TFU: PublicAirportView = {
      ...PEK,
      id: asAirportId('APT_TFU'),
      iataCode: 'TFU',
      icaoCode: 'ZUTF',
      name: 'Chengdu Tianfu Intl',
      city: 'Chengdu',
      latitudeMicrodeg: 30_312_500,
      longitudeMicrodeg: 104_441_300,
      movementsPerHour: 68,
      movementsPer15Minutes: 20,
    };
    const SHA: PublicAirportView = {
      ...PEK,
      id: asAirportId('APT_SHA'),
      iataCode: 'SHA',
      icaoCode: 'ZSSS',
      name: 'Shanghai Hongqiao Intl',
      city: 'Shanghai',
      latitudeMicrodeg: 31_197_900,
      longitudeMicrodeg: 121_336_300,
      movementsPerHour: 72,
      movementsPer15Minutes: 22,
    };
    const pekWorld: WorldSummaryResponse = {
      ...WORLD,
      stateVersion: 2,
      simMinute: 20_160,
      player: {
        ...WORLD.player,
        homeAirportId: PEK.id,
        operatingBaseIds: [PEK.id],
        fleetCount: 1,
        activeServiceCount: 4,
      },
    };
    const pekTfuRotations = buildRoundTripRotations({
      aircraftRef: { aircraftId: asAircraftId('AC_0001') },
      outboundServiceId: 'SVC_PEK_TFU',
      returnServiceId: 'SVC_TFU_PEK',
      blockMinutes: 165,
      dwellMinutes: 90,
      originUtcOffsetMinutes: 480,
      destinationUtcOffsetMinutes: 480,
      lockMode: 'departure',
      lockedLocalHour: 8,
      lockedLocalMinute: 0,
      daysOfWeek: [0, 1, 2, 3, 4, 5, 6],
    });
    const ac1Pek: OwnAircraftView = {
      ...COMMITTED_AC1,
      maintenanceBaseId: PEK.id,
      currentAirportId: PEK.id,
      activeRevision: {
        revisionId: asRevisionId('REV_TFU'),
        effectiveFromMinute: 10_080,
        rotations: [...pekTfuRotations],
      },
    };

    vi.spyOn(apiClient, 'listAirports').mockResolvedValue({
      stateVersion: 2,
      catalogId: pekWorld.catalogId,
      catalogVersion: pekWorld.catalogVersion,
      total: 3,
      page: 1,
      pageSize: 5000,
      airports: [PEK, SHA, TFU],
    });
    vi.spyOn(apiClient, 'getFleet').mockResolvedValue({
      stateVersion: 2,
      airlineId: pekWorld.playerAirlineId,
      nextBoundaryMinute: 30_240,
      aircraftTypes: [WB_TYPE],
      fleet: [ac1Pek],
    });
    vi.spyOn(apiClient, 'listRoutes').mockResolvedValue({
      stateVersion: 2,
      scope: 'own',
      total: 4,
      page: 1,
      pageSize: 200,
      services: [
        {
          id: asServiceId('SVC_PEK_TFU'),
          airlineId: pekWorld.playerAirlineId,
          originId: PEK.id,
          destinationId: TFU.id,
          fareCents: '19000',
          lifecycle: 'active',
          discontinueEffectiveMinute: null,
        },
        {
          id: asServiceId('SVC_TFU_PEK'),
          airlineId: pekWorld.playerAirlineId,
          originId: TFU.id,
          destinationId: PEK.id,
          fareCents: '19000',
          lifecycle: 'active',
          discontinueEffectiveMinute: null,
        },
        {
          id: asServiceId('SVC_PEK_SHA'),
          airlineId: pekWorld.playerAirlineId,
          originId: PEK.id,
          destinationId: SHA.id,
          fareCents: '17500',
          lifecycle: 'active',
          discontinueEffectiveMinute: null,
        },
        {
          id: asServiceId('SVC_SHA_PEK'),
          airlineId: pekWorld.playerAirlineId,
          originId: SHA.id,
          destinationId: PEK.id,
          fareCents: '17500',
          lifecycle: 'active',
          discontinueEffectiveMinute: null,
        },
      ],
      throughServices: [],
      occurrences: [],
    });
    vi.spyOn(apiClient, 'getPlanProjection').mockResolvedValue({
      stateVersion: 2,
      planQueueRevision: 2,
      airlineId: pekWorld.playerAirlineId,
      nextBoundaryMinute: 30_240,
      queuedOutflowCents: '0',
      projectedRemainingCashCents: '11000000000',
      pendingPlans: [],
      plannedOperatingBaseIds: [PEK.id],
      plannedFleet: [],
      plannedServices: [],
      queuedOwnRoutePairs: [],
    });
    vi.spyOn(apiClient, 'getReports').mockResolvedValue({
      stateVersion: 2,
      airlineId: pekWorld.playerAirlineId,
      currentLedger: {
        cash: '11000000000',
        aircraft_assets: '14000000000',
        accumulated_depreciation: '0',
        debt: '0',
        equity: '25000000000',
        ticket_revenue: '0',
        operating_expenses: '0',
        depreciation_expense: '0',
        interest_expense: '0',
      },
      ledgerEntries: [],
      weeklyReports: [],
      rivalPublicReports: [],
    });

    useAppStore.getState().resetForNewWorld(pekWorld.worldId, PEK.id);
    const { qc, i18n } = await makeTestWrapper();
    const RoutesToScheduleHarness = () => {
      const activeScreen = useAppStore((s) => s.activeScreen);
      return activeScreen === 'schedule' ? (
        <RouteEditorScreen world={pekWorld} locale="en" />
      ) : (
        <RoutesPortfolioScreen world={pekWorld} locale="en" />
      );
    };

    render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <RoutesToScheduleHarness />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    const openUnassignedBtn = await screen.findByTestId('portfolio-open-schedule-btn-SVC_PEK_SHA');
    fireEvent.click(openUnassignedBtn);

    await waitFor(() => {
      expect(screen.getByTestId<HTMLSelectElement>('route-assign-mode').value).toBe('existing');
      expect(screen.getByTestId<HTMLSelectElement>('route-aircraft-select').value).toBe('AC_0001');
      // Wave 1 (PEK <-> TFU) stays intact AND Wave 2 (PEK <-> SHA) is appended & focused!
      expect(screen.getByTestId('wave-tab-0').textContent).toContain('TFU');
      expect(screen.getByTestId('wave-tab-1').textContent).toContain('SHA');
      expect(screen.getByTestId('route-destination').getAttribute('data-selected-value')).toBe(
        SHA.id,
      );
    });
  });

  it('cold-opens Schedule on a real-catalog-like list with AAA first and picks reachable hub PVG instead of AAA', async () => {
    const AAA: PublicAirportView = {
      ...HKG,
      id: asAirportId('APT_AAA'),
      iataCode: 'AAA',
      icaoCode: 'NTGA',
      name: 'Anaa Atoll',
      city: 'Anaa',
      country: 'PF',
      region: 'OC',
      latitudeMicrodeg: -17_352_600,
      longitudeMicrodeg: -145_510_000,
      populationCatchment: 800,
      longestRunwayMeters: 1500,
      movementsPerHour: 6,
      movementsPer15Minutes: 2,
      utcOffsetMinutes: -600,
    };
    const PEK: PublicAirportView = {
      ...HKG,
      id: asAirportId('APT_PEK'),
      iataCode: 'PEK',
      icaoCode: 'ZBAA',
      name: 'Beijing Capital Intl',
      city: 'Beijing',
      country: 'CN',
      region: 'APAC',
      latitudeMicrodeg: 40_079_900,
      longitudeMicrodeg: 116_603_100,
      populationCatchment: 21_500_000,
      longestRunwayMeters: 3800,
      movementsPerHour: 88,
      movementsPer15Minutes: 26,
      utcOffsetMinutes: 480,
    };
    const PVG: PublicAirportView = {
      ...PEK,
      id: asAirportId('APT_PVG'),
      iataCode: 'PVG',
      icaoCode: 'ZSPD',
      name: 'Shanghai Pudong Intl',
      city: 'Shanghai',
      latitudeMicrodeg: 31_143_400,
      longitudeMicrodeg: 121_805_200,
      populationCatchment: 24_000_000,
      longestRunwayMeters: 4000,
      movementsPerHour: 82,
      movementsPer15Minutes: 24,
    };
    const pekWorld: WorldSummaryResponse = {
      ...WORLD,
      player: {
        ...WORLD.player,
        homeAirportId: PEK.id,
        operatingBaseIds: [PEK.id],
      },
    };
    const ac1Pek: OwnAircraftView = {
      ...COMMITTED_AC1,
      maintenanceBaseId: PEK.id,
      currentAirportId: PEK.id,
    };

    vi.spyOn(apiClient, 'listAirports').mockResolvedValue({
      stateVersion: 1,
      catalogId: pekWorld.catalogId,
      catalogVersion: pekWorld.catalogVersion,
      total: 3,
      page: 1,
      pageSize: 5000,
      airports: [AAA, PEK, PVG],
    });
    vi.spyOn(apiClient, 'getFleet').mockResolvedValue({
      stateVersion: 1,
      airlineId: pekWorld.playerAirlineId,
      nextBoundaryMinute: 20_160,
      aircraftTypes: [WB_TYPE],
      fleet: [ac1Pek],
    });
    vi.spyOn(apiClient, 'listRoutes').mockResolvedValue({
      stateVersion: 1,
      scope: 'own',
      total: 0,
      page: 1,
      pageSize: 200,
      services: [],
      throughServices: [],
      occurrences: [],
    });
    vi.spyOn(apiClient, 'getPlanProjection').mockResolvedValue({
      stateVersion: 1,
      planQueueRevision: 2,
      airlineId: pekWorld.playerAirlineId,
      nextBoundaryMinute: 20_160,
      queuedOutflowCents: '0',
      projectedRemainingCashCents: '25000000000',
      pendingPlans: [],
      plannedOperatingBaseIds: [PEK.id],
      plannedFleet: [],
      plannedServices: [],
      queuedOwnRoutePairs: [],
    });

    useAppStore.getState().resetForNewWorld(pekWorld.worldId, PEK.id);
    const { qc, i18n } = await makeTestWrapper();

    render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <RouteEditorScreen world={pekWorld} locale="en" />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('route-stop-0').getAttribute('data-selected-value')).toBe(PEK.id);
      expect(screen.getByTestId('route-destination').getAttribute('data-selected-value')).toBe(
        PVG.id,
      );
    });
  });

  it('P1-1.5b: renders cross-boundary airborne PEK<->CAN block, [Mon 08:00 -> Tue 13:18] freeze horizon, actual Turn 32m, localized lock reasons, and clamps effectiveFromMinute safely', async () => {
    const PEK: PublicAirportView = {
      ...HKG,
      id: asAirportId('APT_PEK'),
      iataCode: 'PEK',
      icaoCode: 'ZBAA',
      name: 'Beijing Capital Intl',
      city: 'Beijing',
      country: 'CN',
      region: 'APAC',
      latitudeMicrodeg: 40_079_900,
      longitudeMicrodeg: 116_603_100,
      movementsPerHour: 88,
      movementsPer15Minutes: 26,
      utcOffsetMinutes: 480,
    };
    const CAN: PublicAirportView = {
      ...PEK,
      id: asAirportId('APT_CAN'),
      iataCode: 'CAN',
      icaoCode: 'ZGGG',
      name: 'Guangzhou Baiyun Intl',
      city: 'Guangzhou',
      latitudeMicrodeg: 23_392_400,
      longitudeMicrodeg: 113_298_800,
      movementsPerHour: 76,
      movementsPer15Minutes: 22,
    };
    const nbType: AircraftTypeFixture = {
      ...WB_TYPE,
      id: asAircraftTypeId('AC_NB_180'),
      turnaroundMinutes: 32,
      cruiseKmh: 840,
    };
    const pekWorld: WorldSummaryResponse = {
      ...WORLD,
      stateVersion: 2,
      simMinute: 10_080, // Week 2 Mon 00:00 UTC = Mon 08:00 PEK
      player: {
        ...WORLD.player,
        homeAirportId: PEK.id,
        operatingBaseIds: [PEK.id],
        fleetCount: 1,
        activeServiceCount: 2,
      },
    };
    const dailyRotations = buildRoundTripRotations({
      aircraftRef: { aircraftId: asAircraftId('AC_0001') },
      outboundServiceId: 'SVC_PEK_CAN',
      returnServiceId: 'SVC_CAN_PEK',
      blockMinutes: 157,
      dwellMinutes: 32,
      originUtcOffsetMinutes: 480,
      destinationUtcOffsetMinutes: 480,
      lockMode: 'departure',
      lockedLocalHour: 7,
      lockedLocalMinute: 0,
      daysOfWeek: [0, 1, 2, 3, 4, 5, 6],
    });
    const ac1Pek: OwnAircraftView = {
      ...COMMITTED_AC1,
      typeId: nbType.id,
      maintenanceBaseId: PEK.id,
      currentAirportId: CAN.id,
      groundOccupancyUntilMinute: 10_209,
      inFlightOccurrenceId: asOccurrenceId('OCC_MON_OUT'),
      inFlightOccurrence: {
        id: asOccurrenceId('OCC_MON_OUT'),
        rotationId: asRotationId('ROT_D1'),
        serviceId: asServiceId('SVC_PEK_CAN'),
        operatingAirlineId: pekWorld.playerAirlineId,
        originId: PEK.id,
        destinationId: CAN.id,
        departureMinute: 10_020,
        arrivalMinute: 10_177,
        capacity: 180,
        aircraftTypeId: nbType.id,
        reservedSeats: 64,
        aircraftId: asAircraftId('AC_0001'),
        frozen: true,
        dwellAfterArrivalMinutes: 32,
      },
      activeRevision: {
        revisionId: asRevisionId('REV_1'),
        effectiveFromMinute: 0,
        rotations: [...dailyRotations],
      },
      earliestUnfrozenTransitionMinute: 11_838,
      nextOccurrences: [
        {
          id: asOccurrenceId('OCC_MON_RET'),
          rotationId: asRotationId('ROT_D1'),
          serviceId: asServiceId('SVC_CAN_PEK'),
          operatingAirlineId: pekWorld.playerAirlineId,
          originId: CAN.id,
          destinationId: PEK.id,
          departureMinute: 10_209,
          arrivalMinute: 10_366,
          capacity: 180,
          aircraftTypeId: nbType.id,
          reservedSeats: 42,
          aircraftId: asAircraftId('AC_0001'),
          frozen: true,
          dwellAfterArrivalMinutes: 32,
        },
        {
          id: asOccurrenceId('OCC_TUE_OUT'),
          rotationId: asRotationId('ROT_D2'),
          serviceId: asServiceId('SVC_PEK_CAN'),
          operatingAirlineId: pekWorld.playerAirlineId,
          originId: PEK.id,
          destinationId: CAN.id,
          departureMinute: 11_460,
          arrivalMinute: 11_617,
          capacity: 180,
          aircraftTypeId: nbType.id,
          reservedSeats: 0,
          aircraftId: asAircraftId('AC_0001'),
          frozen: true,
          dwellAfterArrivalMinutes: 32,
        },
        {
          id: asOccurrenceId('OCC_TUE_RET'),
          rotationId: asRotationId('ROT_D2'),
          serviceId: asServiceId('SVC_CAN_PEK'),
          operatingAirlineId: pekWorld.playerAirlineId,
          originId: CAN.id,
          destinationId: PEK.id,
          departureMinute: 11_649,
          arrivalMinute: 11_806,
          capacity: 180,
          aircraftTypeId: nbType.id,
          reservedSeats: 0,
          aircraftId: asAircraftId('AC_0001'),
          frozen: true,
          dwellAfterArrivalMinutes: 32,
        },
      ],
    };

    vi.spyOn(apiClient, 'listAirports').mockResolvedValue({
      stateVersion: 2,
      catalogId: pekWorld.catalogId,
      catalogVersion: pekWorld.catalogVersion,
      total: 2,
      page: 1,
      pageSize: 5000,
      airports: [PEK, CAN],
    });
    vi.spyOn(apiClient, 'getFleet').mockResolvedValue({
      stateVersion: 2,
      airlineId: pekWorld.playerAirlineId,
      nextBoundaryMinute: 10_080,
      aircraftTypes: [nbType],
      fleet: [ac1Pek],
    });
    vi.spyOn(apiClient, 'listRoutes').mockResolvedValue({
      stateVersion: 2,
      scope: 'own',
      total: 2,
      page: 1,
      pageSize: 200,
      services: [
        {
          id: asServiceId('SVC_PEK_CAN'),
          airlineId: pekWorld.playerAirlineId,
          originId: PEK.id,
          destinationId: CAN.id,
          fareCents: '22000',
          lifecycle: 'active',
          discontinueEffectiveMinute: null,
        },
        {
          id: asServiceId('SVC_CAN_PEK'),
          airlineId: pekWorld.playerAirlineId,
          originId: CAN.id,
          destinationId: PEK.id,
          fareCents: '22000',
          lifecycle: 'active',
          discontinueEffectiveMinute: null,
        },
      ],
      throughServices: [],
      occurrences: [],
    });
    vi.spyOn(apiClient, 'getPlanProjection').mockResolvedValue({
      stateVersion: 2,
      planQueueRevision: 2,
      airlineId: pekWorld.playerAirlineId,
      nextBoundaryMinute: 10_080,
      queuedOutflowCents: '0',
      projectedRemainingCashCents: '11000000000',
      pendingPlans: [],
      plannedOperatingBaseIds: [PEK.id],
      plannedFleet: [],
      plannedServices: [],
      queuedOwnRoutePairs: [],
    });
    const submitSpy = vi.spyOn(apiClient, 'submitCommandBatch').mockResolvedValue({
      stateVersion: 2,
      planQueueRevision: 3,
      batchId: asBatchId('batch-safe-eff'),
      queueOrder: 1,
      planRevision: 1,
      status: 'PENDING',
      expectedVersion: 2,
      deduplicated: false,
    });

    useAppStore.getState().resetForNewWorld(pekWorld.worldId, PEK.id);
    useAppStore.getState().setTimetableTimezoneMode('base_local');
    const { qc, i18n } = await makeTestWrapper();

    render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <RouteEditorScreen world={pekWorld} locale="en" />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    // Freeze horizon banner renders [Mon 08:00 -> Tue 13:18] in PEK UTC+08:00
    const freezeBanner = await screen.findByTestId('timetable-freeze-horizon-banner');
    expect(freezeBanner.textContent).toContain('Mon 08:00');
    expect(freezeBanner.textContent).toContain('Tue 13:18');
    expect(screen.getByTestId('gantt-freeze-band-day-0')).toBeDefined();
    expect(screen.getByTestId('gantt-freeze-band-day-1')).toBeDefined();
    expect(screen.getByTestId('gantt-freeze-cutoff-marker')).toBeDefined();
    expect(screen.getByTestId('timetable-transition-scope-note').textContent).toContain('Tue 13:18');

    // Click airborne Mon 07:00 PEK->CAN block: shows Turn 32m (not 0m), Status: In Flight (not Source: frozen), and landing time Mon 09:37
    fireEvent.click(screen.getByTestId('gantt-block-frozen-OCC_MON_OUT-0-0'));
    const airborneMeta = screen.getByTestId('timetable-selected-block-meta').textContent;
    expect(airborneMeta).toContain('Block 157m');
    expect(airborneMeta).toContain('Turn 32m');
    expect(airborneMeta).toContain('In Flight');
    expect(airborneMeta).not.toContain('Turn 0m');
    expect(airborneMeta).not.toContain('Source: frozen');
    expect(screen.getByTestId('timetable-selected-block-lock-reason').textContent).toContain(
      'Mon 09:37',
    );

    // Click booked Mon 10:09 CAN->PEK block: shows 42 booked passengers
    fireEvent.click(screen.getByTestId('gantt-block-frozen-OCC_MON_RET-1-0'));
    expect(screen.getByTestId('timetable-selected-block-lock-reason').textContent).toContain('42');

    // Click Tue dispatch-freeze block: shows dispatch freeze explanation before Tue 13:18
    fireEvent.click(screen.getByTestId('gantt-block-frozen-OCC_TUE_OUT-2-0'));
    expect(screen.getByTestId('timetable-selected-block-lock-reason').textContent).toContain(
      'Tue 13:18',
    );

    // Switch to UTC mode -> banner shows Mon 00:00 -> Tue 05:18
    fireEvent.click(screen.getByTestId('timetable-tz-utc'));
    expect(screen.getByTestId('timetable-freeze-horizon-banner').textContent).toContain('Mon 00:00');
    expect(screen.getByTestId('timetable-freeze-horizon-banner').textContent).toContain('Tue 05:18');

    // Nudge draft wave by +60m -> immovable airborne block remains visible & submit clamps effectiveFromMinute = 11838
    fireEvent.click(screen.getByTestId('timetable-nudge-+60'));
    expect(screen.getByTestId('gantt-block-frozen-OCC_MON_OUT-0-0')).toBeDefined();
    fireEvent.click(screen.getByTestId('route-submit-btn'));

    await waitFor(() => {
      expect(submitSpy).toHaveBeenCalledTimes(1);
    });
    const submitted = submitSpy.mock.calls[0]?.[1];
    const submittedBatch = submitted && 'batch' in submitted ? submitted.batch : submitted;
    const schedCmd = submittedBatch?.commands.find(
      (c) => c.command.kind === 'SetAircraftSchedule',
    );
    expect(
      schedCmd && schedCmd.command.kind === 'SetAircraftSchedule'
        ? schedCmd.command.revision.effectiveFromMinute
        : null,
    ).toBe(11_838);
  });
});
