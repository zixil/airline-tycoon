// @vitest-environment jsdom
import {
  asAircraftId,
  asAircraftTypeId,
  asAirlineId,
  asAirportId,
  asBatchId,
  asCatalogId,
  asPartnershipId,
  asServiceId,
  asWorldId,
  type AircraftTypeFixture,
  type GetWorldFinanceResponse,
  type GetWorldOverviewResponse,
  type OdDemandCurve24h,
  type PublicAirportView,
  type RealPhysicsAircraftType,
  type Rolling7dAirlineFinancialsView,
  type RoutePairDetailResponse,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from './api/client.js';
import * as apiClient from './api/client.js';
import { queryKeys } from './api/queries.js';
import { FlightCabinBreakdownPanel } from './components/FlightCabinBreakdownPanel.js';
import { SinglePairModal } from './components/SinglePairModal.js';
import { translateApiError } from './i18n/format.js';
import { createWebI18n } from './i18n/index.js';
import { FleetScreen } from './screens/FleetScreen.js';
import { OverviewScreen } from './screens/OverviewScreen.js';
import { ReportsScreen } from './screens/ReportsScreen.js';
import { RivalsScreen } from './screens/RivalsScreen.js';
import { useAppStore } from './state/useAppStore.js';
import { useRealtimeStore } from './state/useRealtimeStore.js';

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

const SIN: PublicAirportView = {
  ...HKG,
  id: asAirportId('APT_SIN'),
  iataCode: 'SIN',
  icaoCode: 'WSSS',
  name: 'Singapore Changi',
  city: 'Singapore',
  country: 'SG',
  latitudeMicrodeg: 1_364_400,
  longitudeMicrodeg: 103_991_500,
  elevationMeters: 7,
  longestRunwayMeters: 4_000,
  utcOffsetMinutes: 480,
};

function makeAircraftType(
  id: string,
  modelCode: string,
  manufacturer: string,
  name: string,
  seats: number,
  priceCents: string,
): AircraftTypeFixture & RealPhysicsAircraftType {
  return {
    id: asAircraftTypeId(id),
    modelCode,
    manufacturer,
    name,
    economySeats: seats,
    rangeMeters: 6_300_000,
    cruiseKmh: 840,
    turnaroundMinutes: 40,
    fuelBurnKgPerKmMilli: 2_600,
    fixedFuelKgMilli: 250_000,
    maintenanceCentsPerBlockHour: 72_000,
    crewCentsPerBlockHour: 58_000,
    purchasePriceCents: priceCents,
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
    maxExitSeats: Math.max(seats, 194),
    taxiFuelKg: 200,
    climbFuelFractionPpm: 24_000,
    landingFuelFractionPpm: 14_000,
    reserveFuelFractionPpm: 50_000,
    watFlatRatedAltitudeMeters: 1_500,
    watClimbWeightLossPpmPerMeter: 50,
    highPlateauCertified: false,
  };
}

const AC_A320NEO = makeAircraftType(
  'AC_A320NEO',
  'A320neo',
  'Airbus',
  'Airbus A320neo',
  180,
  '5200000000',
);
const AC_A321NEO = makeAircraftType(
  'AC_A321NEO',
  'A321neo',
  'Airbus',
  'Airbus A321neo',
  210,
  '6100000000',
);
const AC_A350_900 = makeAircraftType(
  'AC_A350_900',
  'A350-900',
  'Airbus',
  'Airbus A350-900',
  315,
  '14500000000',
);
const AC_B737_MAX8 = makeAircraftType(
  'AC_B737_MAX8',
  '737 MAX 8',
  'Boeing',
  'Boeing 737 MAX 8',
  178,
  '5100000000',
);

const CATALOG_MODELS = [AC_A320NEO, AC_A321NEO, AC_A350_900, AC_B737_MAX8] as const;

const SAMPLE_ROLLING_7D: Rolling7dAirlineFinancialsView = {
  windowStartMinute: 0,
  windowEndMinute: 1_440,
  commercialDepartures: 14,
  ferryDepartures: 0,
  offeredSeats: '2520',
  boardedPassengers: '2100',
  loadFactorBps: 8_333,
  legRevenueCents: '58000000',
  ticketRevenueCents: '50000000',
  ancillaryRevenueCents: '8000000',
  legOperatingCostCents: '36000000',
  ferryOperatingCostCents: '0',
  totalOperatingCostCents: '36000000',
  flightContributionCents: '22000000',
};

function makeDemandCurve(
  originId: ReturnType<typeof asAirportId>,
  destinationId: ReturnType<typeof asAirportId>,
): OdDemandCurve24h {
  return {
    originId,
    destinationId,
    originUtcOffsetMinutes: 480,
    weeklyPotentialDemand: '4200',
    hourly: Array.from({ length: 24 }, (_, localHour) => ({
      localHour,
      leisureDemand: '100',
      businessDemand: '55',
      premiumDemand: '20',
      totalDemand: '175',
    })),
  };
}

function makeV1World(overrides?: Partial<WorldSummaryResponse>): WorldSummaryResponse {
  return {
    worldId: asWorldId('w-ai2'),
    ownerId: 'owner-1',
    name: 'AI-2 Positioning World',
    seed: 'seed-ai2',
    catalogId: asCatalogId('cat-mvp-100-synthetic-v1'),
    catalogVersion: '1.0.0',
    rulesVersion: '0.3.4-m1d',
    stateVersion: 10,
    planQueueRevision: 0,
    simMinute: 1_440,
    eventCursor: '1440:30:0',
    status: 'READY',
    pausedForBankruptcy: false,
    autosaveEnabled: true,
    lastManualSaveVersion: 1,
    latestSave: null,
    clock: {
      paused: true,
      speed: 1,
      simMinute: 1_440,
      stateVersion: 10,
    },
    settings: {
      maxPartnersPerAirline: 3,
      effectivePartnerCap: 3,
      baseEstablishmentCostCents: '1500000000',
      extraBaseWeeklyOverheadCents: '250000',
      clockMode: 'realtime',
      carrierPositioningMode: 'v1',
    },
    playerAirlineId: asAirlineId('AIRLINE_PLAYER'),
    player: {
      id: asAirlineId('AIRLINE_PLAYER'),
      name: 'Cathay Horizon',
      homeAirportId: HKG.id,
      operatingBaseIds: [HKG.id],
      status: 'active',
      cashCents: '22000000000',
      equityCents: '27200000000',
      fleetCount: 1,
      activeServiceCount: 2,
      activeThroughServiceCount: 0,
      activePartnerCount: 1,
      policy: {
        salaryTier: 'standard',
        economyLuggagePolicy: 'carry_on_included',
        economyMealPolicy: 'snacks_and_drinks',
        premiumCabinServiceStandard: 'standard',
      },
      lastPolicyChangeMinute: null,
      staffProficiencyBps: 7_200,
      premiumnessReputationBps: 6_450,
      satisfactionReputationBps: 7_800,
      fleetCommonality: {
        activeAircraftCount: 1,
        activeModelCount: 1,
        activeMaintenanceFamilyCount: 1,
        activeCockpitGroupCount: 1,
        maintCommonalityMultiplierBps: 9_000,
        crewCommonalityMultiplierBps: 10_000,
      },
    },
    rolling7d: SAMPLE_ROLLING_7D,
    rivals: [
      {
        id: asAirlineId('AIRLINE_LCC'),
        name: 'JetValue Express',
        homeAirportId: SIN.id,
        operatingBaseIds: [SIN.id],
        status: 'active',
        fleetCount: 4,
        activeServiceCount: 6,
        activePartnerCount: 0,
        economyLuggagePolicy: 'unbundled_bag_fees',
        economyMealPolicy: 'buy_on_board',
        premiumCabinServiceStandard: 'standard',
        premiumnessReputationBps: 3_100,
        satisfactionReputationBps: 7_900,
        activeModelCount: 1,
        activeMaintenanceFamilyCount: 1,
        activeCockpitGroupCount: 1,
      },
      {
        id: asAirlineId('AIRLINE_FSC'),
        name: 'Meridian Flagship',
        homeAirportId: SIN.id,
        operatingBaseIds: [SIN.id, HKG.id],
        status: 'active',
        fleetCount: 8,
        activeServiceCount: 12,
        activePartnerCount: 1,
        economyLuggagePolicy: 'checked_bag_included',
        economyMealPolicy: 'hot_meals_haul_scaled',
        premiumCabinServiceStandard: 'signature',
        premiumnessReputationBps: 8_600,
        satisfactionReputationBps: 8_400,
        activeModelCount: 3,
        activeMaintenanceFamilyCount: 2,
        activeCockpitGroupCount: 1,
      },
    ],
    partnerships: [
      {
        id: asPartnershipId('PART_1'),
        airlineAId: asAirlineId('AIRLINE_PLAYER'),
        airlineBId: asAirlineId('AIRLINE_FSC'),
        effectiveFromMinute: 0,
        effectiveUntilMinute: null,
        activeNow: true,
      },
    ],
    ownPartnershipOffers: [],
    pendingBaseChanges: [],
    recentBatches: [],
    ...overrides,
  };
}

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

describe('AI-2 (ADR 0016): Brand Positioning, SetAirlinePolicy Cooldown, Fleet Commonality Deltas, Ancillary Revenue & Public Rival Positioning', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useRealtimeStore.getState().clearWorld();
    useAppStore.setState({
      timeFormat: '24h',
      timetableTimezoneMode: 'utc',
      activeScreen: 'overview',
      lastError: null,
    });
  });

  afterEach(() => {
    cleanup();
    useRealtimeStore.getState().clearWorld();
    vi.restoreAllMocks();
  });

  it('renders OverviewScreen brand & proficiency meters, preserves dirty draft across live 32x refreshes, submits SetAirlinePolicy, enforces 10,080m cooldown (including at minute 0), and hides cleanly in legacy mode', async () => {
    const baseWorld = makeV1World();

    const makeOverviewResponse = (
      worldSnap: WorldSummaryResponse,
    ): GetWorldOverviewResponse => ({
      worldId: worldSnap.worldId,
      stateVersion: worldSnap.stateVersion,
      simMinute: worldSnap.simMinute,
      clockMode: 'realtime',
      clock: worldSnap.clock ?? {
        paused: true,
        speed: 1,
        simMinute: worldSnap.simMinute,
        stateVersion: worldSnap.stateVersion,
      },
      player: worldSnap.player,
      rolling7d: worldSnap.rolling7d ?? SAMPLE_ROLLING_7D,
      rolling7dServiceTraffic: [],
      pendingTransitions: [],
      rivals: worldSnap.rivals,
      rivalRolling7d: [],
    });

    vi.spyOn(apiClient, 'getWorldOverview').mockResolvedValue(makeOverviewResponse(baseWorld));
    vi.spyOn(apiClient, 'getReports').mockResolvedValue({
      stateVersion: baseWorld.stateVersion,
      airlineId: baseWorld.playerAirlineId,
      currentLedger: {
        cash: '22000000000',
        equity: '27200000000',
        ticket_revenue: '50000000',
        ancillary_revenue: '8000000',
        operating_expenses: '36000000',
        depreciation_expense: '0',
        interest_expense: '0',
        aircraft_assets: '5200000000',
        accumulated_depreciation: '0',
        debt: '0',
      },
      weeklyReports: [],
      rivalPublicReports: [],
      ledgerEntries: [],
    });
    vi.spyOn(apiClient, 'listAirports').mockResolvedValue({
      stateVersion: baseWorld.stateVersion,
      catalogId: baseWorld.catalogId,
      catalogVersion: baseWorld.catalogVersion,
      total: 2,
      page: 1,
      pageSize: 5000,
      airports: [HKG, SIN],
    });
    vi.spyOn(apiClient, 'getFleet').mockResolvedValue({
      stateVersion: baseWorld.stateVersion,
      airlineId: baseWorld.playerAirlineId,
      nextBoundaryMinute: 1_440,
      aircraftTypes: [...CATALOG_MODELS],
      fleet: [],
    });

    const submitSpy = vi.spyOn(apiClient, 'submitCommandBatch').mockResolvedValue({
      stateVersion: 11,
      planQueueRevision: 0,
      simMinute: 1_440,
      batchId: asBatchId('batch-policy-10-1'),
      queueOrder: 0,
      planRevision: 1,
      status: 'APPLIED',
      expectedVersion: 10,
      deduplicated: false,
    });

    const { qc, i18n } = await makeTestEnv('en');
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <OverviewScreen world={baseWorld} locale="en" />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    // 1. Reputation (0–100) & private Staff Proficiency meters + Ticket vs Ancillary strip
    expect(screen.getByTestId('company-policy-panel')).toBeTruthy();
    expect(screen.getByTestId('brand-score-premiumness').textContent).toContain('64.5');
    expect(screen.getByTestId('brand-score-satisfaction').textContent).toContain('78');
    expect(screen.getByTestId('brand-score-proficiency').textContent).toContain('72');
    expect(screen.getByTestId('brand-meter-proficiency').textContent).toContain(
      'Target Ceiling 70 / 100',
    );
    expect(screen.getByTestId('overview-kpi-total-revenue').textContent).toContain('$580,000.00');
    expect(screen.getByTestId('overview-kpi-ticket-revenue').textContent).toContain('$500,000.00');
    expect(screen.getByTestId('overview-kpi-ancillary-revenue').textContent).toContain('$80,000.00');
    expect(screen.getByTestId('overview-kpi-operating-cost').textContent).toContain('$360,000.00');

    // Initially clean draft -> Apply disabled, Cooldown Ready
    expect(screen.getByTestId('policy-cooldown-status').getAttribute('data-on-cooldown')).toBe(
      'false',
    );
    expect(screen.getByTestId<HTMLButtonElement>('policy-apply-btn').disabled).toBe(true);

    // 2. Mutate policy draft -> background 32x clock/query updates must NOT clobber dirty selections!
    fireEvent.click(screen.getByTestId('policy-salary-competitive'));
    fireEvent.click(screen.getByTestId('policy-luggage-unbundled_bag_fees'));
    fireEvent.click(screen.getByTestId('policy-meal-buy_on_board'));
    fireEvent.click(screen.getByTestId('policy-premium-signature'));

    expect(screen.getByTestId<HTMLButtonElement>('policy-apply-btn').disabled).toBe(false);
    expect(screen.getByTestId('policy-salary-competitive').getAttribute('aria-pressed')).toBe(
      'true',
    );

    const tickedWorld: WorldSummaryResponse = {
      ...baseWorld,
      stateVersion: 12,
      simMinute: 1_500,
      clock: {
        paused: false,
        speed: 32,
        simMinute: 1_500,
        stateVersion: 12,
      },
      player: {
        ...baseWorld.player,
        cashCents: '22150000000',
        staffProficiencyBps: 7_240,
      },
    };
    act(() => {
      useRealtimeStore.getState().applySnapshotEvent(
        {
          kind: 'snapshot',
          worldId: tickedWorld.worldId,
          stateVersion: 12,
          simMinute: 1_500,
          paused: false,
          speed: 32,
          playerHud: {
            cashCents: '22150000000',
            equityCents: '27350000000',
            rolling7dProfitCents: '23500000',
            fleetCount: 1,
            activeServiceCount: 2,
            operatingBaseIds: [HKG.id],
            pendingTransitionCount: 0,
            pausedForBankruptcy: false,
          },
          tailStates: [],
          activeFlights: [],
        },
        2_000,
      );
    });
    rerender(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <OverviewScreen world={tickedWorld} locale="en" />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    // Dirty selections survived background refresh intact!
    expect(screen.getByTestId('policy-salary-competitive').getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(
      screen.getByTestId('policy-luggage-unbundled_bag_fees').getAttribute('aria-pressed'),
    ).toBe('true');
    expect(screen.getByTestId('policy-meal-buy_on_board').getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(screen.getByTestId('policy-premium-signature').getAttribute('aria-pressed')).toBe(
      'true',
    );

    // 3. Submit SetAirlinePolicy -> sends exact payload & activates 10,080m cooldown
    fireEvent.click(screen.getByTestId('policy-apply-btn'));
    await waitFor(() => {
      expect(submitSpy).toHaveBeenCalledTimes(1);
    });
    const callArg = submitSpy.mock.calls[0]?.[1];
    const submittedBatch = callArg && 'batch' in callArg ? callArg.batch : callArg;
    expect(submittedBatch?.commands[0]?.command).toEqual({
      kind: 'SetAirlinePolicy',
      policy: {
        salaryTier: 'competitive',
        economyLuggagePolicy: 'unbundled_bag_fees',
        economyMealPolicy: 'buy_on_board',
        premiumCabinServiceStandard: 'signature',
      },
    });
    await waitFor(() => {
      expect(screen.getByTestId('policy-feedback-notice')).toBeTruthy();
    });

    // 4. Verify cooldown enforcement at lastPolicyChangeMinute === 0 (simMinute === 0 edge case)
    const cooldownWorldAtZero = makeV1World({
      stateVersion: 13,
      simMinute: 0,
      clock: { paused: true, speed: 1, simMinute: 0, stateVersion: 13 },
      player: {
        ...baseWorld.player,
        lastPolicyChangeMinute: 0,
      },
    });
    qc.setQueryData(
      queryKeys.worldOverview(baseWorld.worldId),
      makeOverviewResponse(cooldownWorldAtZero),
    );
    act(() => {
      useRealtimeStore.getState().clearWorld();
    });
    rerender(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <OverviewScreen world={cooldownWorldAtZero} locale="en" />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByTestId('policy-cooldown-status').getAttribute('data-on-cooldown')).toBe(
      'true',
    );
    expect(screen.getByTestId('policy-cooldown-status').textContent).toContain('Cooldown 7d 0h');
    // Even if player edits draft while on cooldown, Apply remains disabled
    fireEvent.click(screen.getByTestId('policy-salary-premier'));
    expect(screen.getByTestId<HTMLButtonElement>('policy-apply-btn').disabled).toBe(true);

    // Verify localized SET_AIRLINE_POLICY_COOLDOWN error translation in en and zh-CN
    const apiErr = new ApiClientError({
      statusCode: 400,
      requestId: 'req-cooldown-1',
      error: {
        code: 'INVALID_INPUT',
        message: 'Policy is on cooldown',
        details: { reason: 'AIRLINE_POLICY_COOLDOWN_ACTIVE' },
        params: { availableAtMinute: 10_080, cooldownRemainingMinutes: 5_040 },
      },
    });
    expect(translateApiError(i18n.t.bind(i18n), apiErr.toEnvelopeError(), 'en')).toContain(
      '3d 12h',
    );
    await act(async () => {
      await i18n.changeLanguage('zh-CN');
    });
    expect(translateApiError(i18n.t.bind(i18n), apiErr.toEnvelopeError(), 'zh-CN')).toContain(
      '3 天 12 小时',
    );

    // 5. Legacy world cleanly omits CompanyPolicyPanel
    const legacyWorld = makeV1World({
      settings: {
        ...baseWorld.settings,
        clockMode: 'weekly',
        carrierPositioningMode: 'legacy',
      },
    });
    rerender(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <OverviewScreen world={legacyWorld} locale="zh-CN" />
        </I18nextProvider>
      </QueryClientProvider>,
    );
    expect(screen.queryByTestId('company-policy-panel')).toBeNull();
  });

  it('computes and displays FleetScreen (F, M, C) multipliers and all 5 Aircraft Market marginal commonality tiers (first, in-fleet, same-family +2%/+0%, CCQ shared-cockpit +10%/+2%, unrelated +10%/+8%)', async () => {
    const worldZeroFleet = makeV1World({
      worldId: asWorldId('w-comm-0'),
      player: {
        ...makeV1World().player,
        fleetCount: 0,
        fleetCommonality: {
          activeAircraftCount: 0,
          activeModelCount: 0,
          activeMaintenanceFamilyCount: 0,
          activeCockpitGroupCount: 0,
          maintCommonalityMultiplierBps: 10_000,
          crewCommonalityMultiplierBps: 10_000,
        },
      },
    });

    vi.spyOn(apiClient, 'listAirports').mockResolvedValue({
      stateVersion: 10,
      catalogId: worldZeroFleet.catalogId,
      catalogVersion: worldZeroFleet.catalogVersion,
      total: 2,
      page: 1,
      pageSize: 5000,
      airports: [HKG, SIN],
    });
    vi.spyOn(apiClient, 'listRoutes').mockResolvedValue({
      stateVersion: 10,
      scope: 'own',
      total: 0,
      page: 1,
      pageSize: 500,
      services: [],
      throughServices: [],
      occurrences: [],
      flightLines: [],
    });

    const getFleetSpy = vi.spyOn(apiClient, 'getFleet').mockResolvedValue({
      stateVersion: 10,
      airlineId: worldZeroFleet.playerAirlineId,
      nextBoundaryMinute: 1_440,
      aircraftTypes: [...CATALOG_MODELS],
      fleet: [],
    });

    const { qc, i18n } = await makeTestEnv('en');
    const { unmount } = render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <FleetScreen world={worldZeroFleet} locale="en" mode="aircraft" />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    // Case 0: 0 active aircraft -> every model shows `first_aircraft` (`0.90x` maint, `1.00x` crew)
    await waitFor(() => {
      expect(screen.getByTestId('aircraft-commonality-delta-AC_A320NEO')).toBeTruthy();
    });
    expect(
      screen
        .getByTestId('aircraft-commonality-delta-AC_A320NEO')
        .getAttribute('data-commonality-tier'),
    ).toBe('first_aircraft');
    expect(screen.getByTestId('aircraft-commonality-delta-AC_A320NEO').textContent).toContain(
      '0.90×',
    );
    unmount();

    // Case 1..4: 1 active Airbus A320neo (`A320_FAM` / `AIRBUS_FBW`) in fleet
    const worldWithA320 = makeV1World({ worldId: asWorldId('w-comm-1') });
    getFleetSpy.mockResolvedValue({
      stateVersion: 10,
      airlineId: worldWithA320.playerAirlineId,
      nextBoundaryMinute: 1_440,
      aircraftTypes: [...CATALOG_MODELS],
      fleet: [
        {
          id: asAircraftId('AC_0001'),
          ownerAirlineId: worldWithA320.playerAirlineId,
          typeId: AC_A320NEO.id,
          maintenanceBaseId: HKG.id,
          currentAirportId: HKG.id,
          lifecycle: 'active',
          purchasePriceCents: AC_A320NEO.purchasePriceCents,
          accumulatedDepreciationCents: '0',
          purchasedAtMinute: 0,
          groundOccupancyUntilMinute: 1_440,
          retirementEffectiveMinute: null,
          ageWeeks: 0,
          inFlightOccurrenceId: null,
          configuredSeats: 180,
          activeRevision: null,
          pendingRevisions: [],
          earliestUnfrozenTransitionMinute: 1_440,
          nextOccurrences: [],
          operationalState: 'idle_at_base',
        },
      ],
    });

    const { qc: qc2, i18n: i18n2 } = await makeTestEnv('en');
    const { rerender } = render(
      <QueryClientProvider client={qc2}>
        <I18nextProvider i18n={i18n2}>
          <FleetScreen world={worldWithA320} locale="en" mode="aircraft" />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('aircraft-commonality-delta-AC_A320NEO')).toBeTruthy();
    });

    // 1. A320neo -> `in_fleet_model` (+0 bps maint, +0 bps crew)
    const a320Badge = screen.getByTestId('aircraft-commonality-delta-AC_A320NEO');
    expect(a320Badge.getAttribute('data-commonality-tier')).toBe('in_fleet_model');
    expect(a320Badge.getAttribute('data-maint-delta-bps')).toBe('0');
    expect(a320Badge.getAttribute('data-crew-delta-bps')).toBe('0');

    // 2. A321neo -> `same_family_variant` (+200 bps = +2% maint, +0 bps = +0% crew)
    const a321Badge = screen.getByTestId('aircraft-commonality-delta-AC_A321NEO');
    expect(a321Badge.getAttribute('data-commonality-tier')).toBe('same_family_variant');
    expect(a321Badge.getAttribute('data-maint-delta-bps')).toBe('200');
    expect(a321Badge.getAttribute('data-crew-delta-bps')).toBe('0');
    expect(a321Badge.textContent).toContain('+2%');

    // 3. A350-900 -> `shared_cockpit_ccq` (+1,000 bps = +10% maint, +200 bps = +2% crew via AIRBUS_FBW CCQ!)
    const a350Badge = screen.getByTestId('aircraft-commonality-delta-AC_A350_900');
    expect(a350Badge.getAttribute('data-commonality-tier')).toBe('shared_cockpit_ccq');
    expect(a350Badge.getAttribute('data-maint-delta-bps')).toBe('1000');
    expect(a350Badge.getAttribute('data-crew-delta-bps')).toBe('200');
    expect(a350Badge.textContent).toContain('+10%');
    expect(a350Badge.textContent).toContain('+2%');

    // 4. 737 MAX 8 -> `new_family_and_cockpit` (+1,000 bps = +10% maint, +800 bps = +8% crew)
    const b737Badge = screen.getByTestId('aircraft-commonality-delta-AC_B737_MAX8');
    expect(b737Badge.getAttribute('data-commonality-tier')).toBe('new_family_and_cockpit');
    expect(b737Badge.getAttribute('data-maint-delta-bps')).toBe('1000');
    expect(b737Badge.getAttribute('data-crew-delta-bps')).toBe('800');
    expect(b737Badge.textContent).toContain('+10%');
    expect(b737Badge.textContent).toContain('+8%');

    // Inspect A350-900 -> Selected Aircraft Inspector shows multiplier transition (`0.90x -> 1.00x` maint, `1.00x -> 1.02x` crew) + 0.60x CCQ dilution
    fireEvent.click(screen.getByTestId('aircraft-catalog-row-AC_A350_900'));
    const inspectorComm = screen.getByTestId('inspector-commonality-panel');
    expect(inspectorComm.textContent).toContain('0.90× → 1.00×');
    expect(inspectorComm.textContent).toContain('1.00× → 1.02×');
    expect(inspectorComm.textContent).toContain('0.60×');

    // Switch to Owned Fleet workspace (`mode="fleet"`) -> verify (F=1, M=1, C=1), 0.90x (-10%) maint, 1.00x (Baseline) crew, and per-tail lineage badge
    rerender(
      <QueryClientProvider client={qc2}>
        <I18nextProvider i18n={i18n2}>
          <FleetScreen world={worldWithA320} locale="en" mode="fleet" />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('fleet-commonality-summary')).toBeTruthy();
    });
    expect(screen.getByTestId('fleet-commonality-families').textContent).toContain('1');
    expect(screen.getByTestId('fleet-commonality-models').textContent).toContain('1');
    expect(screen.getByTestId('fleet-commonality-cockpits').textContent).toContain('1');
    expect(screen.getByTestId('fleet-maint-multiplier').textContent).toContain('0.90× (-10%)');
    expect(screen.getByTestId('fleet-crew-multiplier').textContent).toContain('1.00× (Baseline)');
    const tailLineage = screen.getByTestId('owned-lineage-badges-AC_0001');
    expect(tailLineage.getAttribute('data-maint-family')).toBe('A320_FAM');
    expect(tailLineage.getAttribute('data-cockpit-group')).toBe('AIRBUS_FBW');
  });

  it('reconciles Ticket vs. Ancillary Revenue in ReportsScreen & FlightCabinBreakdownPanel, and displays public rival brand/service/multi-cabin fares in RivalsScreen & SinglePairModal with zero private leakage', async () => {
    const world = makeV1World();

    const financeResponse: GetWorldFinanceResponse = {
      stateVersion: world.stateVersion,
      simMinute: world.simMinute,
      clockMode: 'realtime',
      airlineId: world.playerAirlineId,
      currentLedger: {
        cash: '22000000000',
        equity: '27200000000',
        ticket_revenue: '50000000',
        ancillary_revenue: '8000000',
        operating_expenses: '36000000',
        depreciation_expense: '2000000',
        interest_expense: '0',
        aircraft_assets: '5200000000',
        accumulated_depreciation: '2000000',
        debt: '0',
      },
      rolling7d: SAMPLE_ROLLING_7D,
      rolling7dServiceTraffic: [
        {
          serviceId: asServiceId('SVC_HKG_SIN'),
          airlineId: world.playerAirlineId,
          originId: HKG.id,
          destinationId: SIN.id,
          departures: 7,
          offeredSeats: '1260',
          boardedPassengers: '1050',
          loadFactorBps: 8_333,
          legRevenueCents: '58000000',
          ticketRevenueCents: '50000000',
          ancillaryRevenueCents: '8000000',
          legOperatingCostCents: '36000000',
          legContributionCents: '22000000',
        },
      ],
      rivalRolling7d: [
        {
          airlineId: asAirlineId('AIRLINE_LCC'),
          airlineName: 'JetValue Express',
          status: 'active',
          departures: 14,
          offeredSeats: '2520',
          boardedPassengers: '2300',
          loadFactorBps: 9_127,
          marketShareBps: 4_200,
          serviceTraffic: [],
        },
      ],
      weeklyReports: [
        {
          week: 0,
          airlineId: world.playerAirlineId,
          localPassengers: '950',
          throughPassengers: '50',
          transferPassengers: '50',
          localPassengerShareBps: 9_048,
          throughPassengerShareBps: 476,
          transferPassengerShareBps: 476,
          serviceTraffic: [
            {
              serviceId: asServiceId('SVC_HKG_SIN'),
              airlineId: world.playerAirlineId,
              originId: HKG.id,
              destinationId: SIN.id,
              departures: 7,
              offeredSeats: '1260',
              boardedPassengers: '1050',
              loadFactorBps: 8_333,
              legRevenueCents: '58000000',
              ticketRevenueCents: '50000000',
              ancillaryRevenueCents: '8000000',
              legOperatingCostCents: '34000000',
              legContributionCents: '24000000',
            },
          ],
          metrics: {
            endingCashCents: '22000000000',
            endingEquityCents: '27200000000',
            ticketRevenueCents: '50000000',
            ancillaryRevenueCents: '8000000',
            legOperatingCostCents: '34000000',
            weeklyOverheadCents: '2000000',
            weeklyDepreciationCents: '2000000',
            operationalCostCents: '38000000',
            disposalGainOrLossCents: '0',
            operationalProfitCents: '20000000',
            netProfitCents: '20000000',
            loadFactorBps: 8_438,
            aircraftUtilizationBps: 7_143,
            rpk: '2700000',
            ask: '3200000',
            yield: '18518518',
            rask: '15625000',
            cask: '11875000',
          },
        },
      ],
      rivalPublicReports: [],
      ledgerEntries: [],
    };

    vi.spyOn(apiClient, 'getWorldFinance').mockResolvedValue(financeResponse);
    vi.spyOn(apiClient, 'listAirports').mockResolvedValue({
      stateVersion: 10,
      catalogId: world.catalogId,
      catalogVersion: world.catalogVersion,
      total: 2,
      page: 1,
      pageSize: 5000,
      airports: [HKG, SIN],
    });
    vi.spyOn(apiClient, 'getFleet').mockResolvedValue({
      stateVersion: 10,
      airlineId: world.playerAirlineId,
      nextBoundaryMinute: 1_440,
      aircraftTypes: [...CATALOG_MODELS],
      fleet: [],
    });
    vi.spyOn(apiClient, 'listRoutes').mockResolvedValue({
      stateVersion: 10,
      scope: 'own',
      total: 0,
      page: 1,
      pageSize: 500,
      services: [],
      throughServices: [],
      occurrences: [],
      flightLines: [],
    });

    const pairDetail: RoutePairDetailResponse = {
      stateVersion: 10,
      planQueueRevision: 0,
      simMinute: 1_440,
      nextBoundaryMinute: 1_440,
      pairKey: 'APT_HKG|APT_SIN',
      airportAId: HKG.id,
      airportBId: SIN.id,
      distanceMeters: 2_560_000,
      airportA: HKG,
      airportB: SIN,
      demandAtoB: makeDemandCurve(HKG.id, SIN.id),
      demandBtoA: makeDemandCurve(SIN.id, HKG.id),
      marketShare: {
        latestWeekIndex: 0,
        aToB: [],
        bToA: [],
      },
      totals: {
        airlineCount: 2,
        ownAirlineActive: false,
        partnerAirlineCount: 1,
        rivalAirlineCount: 1,
        weeklyCommittedFlights: 14,
        weeklyQueuedOwnFlights: 0,
      },
      services: [],
      patterns: [
        {
          patternKey: 'PAT_LCC_1',
          airlineId: asAirlineId('AIRLINE_LCC'),
          airlineName: 'JetValue Express',
          relationship: 'rival',
          direction: 'A_TO_B',
          originId: HKG.id,
          destinationId: SIN.id,
          serviceId: asServiceId('SVC_LCC_HKG_SIN'),
          throughServiceIds: [],
          aircraftTypeId: AC_A320NEO.id,
          operatingDays: [0, 1, 2, 3, 4, 5, 6],
          localDepartureMinuteOfDay: 555,
          localArrivalMinuteOfDay: 785,
          localArrivalDayOffset: 0,
          weeklyFrequency: 7,
          capacity: 186,
          fareCents: '11500',
          cabinFaresCents: {
            economy: '11500',
          },
          maxBoardedPassengers: null,
          effectiveFromMinute: 0,
          lastWeekTraffic: {
            serviceId: asServiceId('SVC_LCC_HKG_SIN'),
            airlineId: asAirlineId('AIRLINE_LCC'),
            originId: HKG.id,
            destinationId: SIN.id,
            departures: 7,
            offeredSeats: '1302',
            boardedPassengers: '1210',
            loadFactorBps: 9_293,
          },
          source: 'committed',
          aircraftId: null,
          plannedAircraft: null,
          pendingRevisions: [],
          discontinueEffectiveMinute: null,
          ownLastWeekFinancials: null,
          occurrences: [],
        },
        {
          patternKey: 'PAT_FSC_1',
          airlineId: asAirlineId('AIRLINE_FSC'),
          airlineName: 'Meridian Flagship',
          relationship: 'partner',
          direction: 'A_TO_B',
          originId: HKG.id,
          destinationId: SIN.id,
          serviceId: asServiceId('SVC_FSC_HKG_SIN'),
          throughServiceIds: [],
          aircraftTypeId: AC_A350_900.id,
          operatingDays: [0, 1, 2, 3, 4, 5, 6],
          localDepartureMinuteOfDay: 660,
          localArrivalMinuteOfDay: 890,
          localArrivalDayOffset: 0,
          weeklyFrequency: 7,
          capacity: 300,
          fareCents: '26000',
          cabinFaresCents: {
            economy: '26000',
            premiumEconomy: '44000',
            business: '98000',
            first: '185000',
          },
          maxBoardedPassengers: null,
          effectiveFromMinute: 0,
          lastWeekTraffic: {
            serviceId: asServiceId('SVC_FSC_HKG_SIN'),
            airlineId: asAirlineId('AIRLINE_FSC'),
            originId: HKG.id,
            destinationId: SIN.id,
            departures: 7,
            offeredSeats: '2100',
            boardedPassengers: '1750',
            loadFactorBps: 8_333,
          },
          source: 'committed',
          aircraftId: null,
          plannedAircraft: null,
          pendingRevisions: [],
          discontinueEffectiveMinute: null,
          ownLastWeekFinancials: null,
          occurrences: [],
        },
      ],
    };
    vi.spyOn(apiClient, 'getRoutePairDetail').mockResolvedValue(pairDetail);

    const { qc, i18n } = await makeTestEnv('en');

    // 1. ReportsScreen: Rolling 7d + Structured Income Statement + Route Contribution + Weekly KPI reconciliation
    const { unmount: unmountReports } = render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <ReportsScreen world={world} locale="en" />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('finance-rolling-7d-panel')).toBeTruthy();
    });
    expect(screen.getByTestId('finance-rolling-7d-revenue').textContent).toContain('$580,000.00');
    expect(screen.getByTestId('finance-rolling-7d-ticket-revenue').textContent).toContain(
      '$500,000.00',
    );
    expect(screen.getByTestId('finance-rolling-7d-ancillary-revenue').textContent).toContain(
      '$80,000.00',
    );
    expect(screen.getByTestId('income-row-ticket-revenue').textContent).toContain('$500,000.00');
    expect(screen.getByTestId('income-row-ancillary-revenue').textContent).toContain('$80,000.00');
    expect(screen.getByTestId('income-row-total-revenue').textContent).toContain('$580,000.00');
    expect(screen.getByTestId('reports-contrib-ticket-SVC_HKG_SIN').textContent).toContain(
      '$500,000.00',
    );
    expect(screen.getByTestId('reports-contrib-ancillary-SVC_HKG_SIN').textContent).toContain(
      '$80,000.00',
    );
    expect(screen.getByTestId('weekly-rev-breakdown-w1').textContent).toContain(
      'Tkt $500,000.00 · Anc $80,000.00',
    );
    unmountReports();

    // 2. FlightCabinBreakdownPanel: Σ cabinTicket ($500k) + ancillary ($80k) === Total Revenue ($580k); non-own strictly redacted
    const { rerender: rerenderBreakdown, unmount: unmountBreakdown } = render(
      <I18nextProvider i18n={i18n}>
        <FlightCabinBreakdownPanel
          serviceId="SVC_HKG_SIN"
          isRealtime
          isOwn
          locale="en"
          fareCents="35000"
          cabinFaresCents={{
            economy: '35000',
            premiumEconomy: '55000',
            business: '120000',
            first: '240000',
          }}
          scheduledWeeklySeatsTotal={1260}
          scheduledWeeklySeatsByCabin={{
            economy: 980,
            premiumEconomy: 140,
            business: 112,
            first: 28,
          }}
          traffic={{
            serviceId: asServiceId('SVC_HKG_SIN'),
            airlineId: world.playerAirlineId,
            originId: HKG.id,
            destinationId: SIN.id,
            departures: 7,
            offeredSeats: '1260',
            boardedPassengers: '1050',
            loadFactorBps: 8_333,
            offeredSeatsByCabin: {
              economy: '980',
              premiumEconomy: '140',
              business: '112',
              first: '28',
            },
            boardedPassengersByCabin: {
              economy: '850',
              premiumEconomy: '100',
              business: '85',
              first: '15',
            },
          }}
          ownFinancials={{
            legRevenueCents: '58000000',
            ticketRevenueCents: '50000000',
            ancillaryRevenueCents: '8000000',
            legOperatingCostCents: '36000000',
            legContributionCents: '22000000',
            ownRevenueCentsByCabin: {
              economy: '29750000',
              premiumEconomy: '5500000',
              business: '10200000',
              first: '4550000',
            },
          }}
        />
      </I18nextProvider>,
    );

    expect(screen.getByTestId('cabin-breakdown-rev-SVC_HKG_SIN-ancillary').textContent).toContain(
      '$80,000.00',
    );
    expect(screen.getByTestId('cabin-breakdown-pnl-ticket-SVC_HKG_SIN').textContent).toContain(
      '$500,000.00',
    );
    expect(screen.getByTestId('cabin-breakdown-pnl-ancillary-SVC_HKG_SIN').textContent).toContain(
      '$80,000.00',
    );
    expect(screen.getByTestId('cabin-breakdown-pnl-total-rev-SVC_HKG_SIN').textContent).toContain(
      '$580,000.00',
    );

    // Non-own row must strictly redact all financial figures even if ownFinancials were passed accidentally
    rerenderBreakdown(
      <I18nextProvider i18n={i18n}>
        <FlightCabinBreakdownPanel
          serviceId="SVC_RIVAL"
          isRealtime
          isOwn={false}
          locale="en"
          fareCents="11500"
          scheduledWeeklySeatsTotal={1260}
          traffic={{
            serviceId: asServiceId('SVC_RIVAL'),
            airlineId: asAirlineId('AIRLINE_LCC'),
            originId: HKG.id,
            destinationId: SIN.id,
            departures: 7,
            offeredSeats: '1260',
            boardedPassengers: '1100',
            loadFactorBps: 8_730,
          }}
          ownFinancials={{
            legRevenueCents: '58000000',
            ticketRevenueCents: '50000000',
            ancillaryRevenueCents: '8000000',
            legOperatingCostCents: '36000000',
            legContributionCents: '22000000',
          }}
        />
      </I18nextProvider>,
    );
    expect(screen.queryByTestId('cabin-breakdown-row-SVC_RIVAL-ancillary')).toBeNull();
    expect(screen.getByTestId('cabin-breakdown-pnl-SVC_RIVAL').textContent).not.toContain(
      '$580,000',
    );
    expect(screen.getByTestId('cabin-breakdown-pnl-SVC_RIVAL').textContent).not.toContain(
      '$80,000',
    );
    unmountBreakdown();

    // 3. RivalsScreen: shows public Premiumness, Satisfaction, service policies & observable (F, M, C) footprint; ZERO private salary/proficiency/cash
    const { unmount: unmountRivals } = render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <RivalsScreen world={world} locale="en" />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('rival-brand-AIRLINE_LCC')).toBeTruthy();
    });
    expect(screen.getByTestId('rival-brand-AIRLINE_LCC').textContent).toContain('Premiumness 31');
    expect(screen.getByTestId('rival-brand-AIRLINE_LCC').textContent).toContain('Satisfaction 79');
    expect(screen.getByTestId('rival-policy-AIRLINE_LCC').textContent).toContain('Paid Bags');
    expect(screen.getByTestId('rival-policy-AIRLINE_LCC').textContent).toContain('Buy-on-Board');
    expect(screen.getByTestId('rival-fleet-footprint-AIRLINE_LCC').textContent).toContain(
      '1F · 1M · 1C',
    );

    expect(screen.getByTestId('rival-brand-AIRLINE_FSC').textContent).toContain('Premiumness 86');
    expect(screen.getByTestId('rival-brand-AIRLINE_FSC').textContent).toContain('Satisfaction 84');
    expect(screen.getByTestId('rival-policy-AIRLINE_FSC').textContent).toContain(
      'Checked Bag Incl.',
    );
    expect(screen.getByTestId('rival-policy-AIRLINE_FSC').textContent).toContain('Hot Meals');
    expect(screen.getByTestId('rival-policy-AIRLINE_FSC').textContent).toContain('Signature');
    expect(screen.getByTestId('rival-fleet-footprint-AIRLINE_FSC').textContent).toContain(
      '2F · 3M · 1C',
    );

    const rivalsTableEl = screen.getByTestId('rivals-table');
    expect(rivalsTableEl.textContent).not.toContain('Staff Proficiency');
    expect(rivalsTableEl.textContent).not.toContain('Salary');
    expect(rivalsTableEl.textContent).not.toContain('Competitive');
    expect(rivalsTableEl.textContent).not.toContain('Lean');
    unmountRivals();

    // 4. SinglePairModal: Competition & Partners tabs render public brand/service pills and multi-cabin fares with zero private leakage
    render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <SinglePairModal
            open
            world={world}
            airportAId={HKG.id}
            airportBId={SIN.id}
            locale="en"
            onOpenCreateService={() => undefined}
            onOpenInSchedule={() => undefined}
            onClose={() => undefined}
          />
        </I18nextProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('pair-tab-competition')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('pair-tab-competition'));
    const lccCard = await screen.findByTestId('pair-pattern-SVC_LCC_HKG_SIN');
    expect(
      within(lccCard).getByTestId('pair-pattern-positioning-SVC_LCC_HKG_SIN').textContent,
    ).toContain('Prem 31');
    expect(
      within(lccCard).getByTestId('pair-pattern-positioning-SVC_LCC_HKG_SIN').textContent,
    ).toContain('Paid Bags');
    expect(within(lccCard).getByTestId('pair-pattern-fares-SVC_LCC_HKG_SIN').textContent).toContain(
      '$115.00',
    );

    fireEvent.click(screen.getByTestId('pair-tab-partners'));
    const fscCard = await screen.findByTestId('pair-pattern-SVC_FSC_HKG_SIN');
    expect(
      within(fscCard).getByTestId('pair-pattern-positioning-SVC_FSC_HKG_SIN').textContent,
    ).toContain('Prem 86');
    expect(
      within(fscCard).getByTestId('pair-pattern-positioning-SVC_FSC_HKG_SIN').textContent,
    ).toContain('Signature');
    const fscFaresEl = within(fscCard).getByTestId('pair-pattern-fares-SVC_FSC_HKG_SIN');
    expect(fscFaresEl.textContent).toContain('$260.00');
    expect(fscFaresEl.textContent).toContain('$440.00');
    expect(fscFaresEl.textContent).toContain('$980.00');
    expect(fscFaresEl.textContent).toContain('$1,850.00');
    expect(fscCard.textContent).not.toContain('Staff Proficiency');
  });
});
