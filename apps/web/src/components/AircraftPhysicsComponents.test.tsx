// @vitest-environment jsdom
import {
  asAircraftId,
  asAircraftTypeId,
  asAirlineId,
  asAirportId,
  asRevisionId,
  asRotationId,
  asServiceId,
  computeCabinRefitCostCents,
  getDefaultAircraftCabinConfig,
  type AircraftCabinConfig,
  type AircraftTypeFixture,
  type OwnAircraftView,
  type RealPhysicsAircraftType,
} from '@airline-tycoon/shared';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatDecimalCentsString } from '../i18n/format.js';
import { createWebI18n } from '../i18n/index.js';
import { AircraftMarketPicker } from './AircraftMarketPicker.js';
import { CabinConfiguratorModal } from './CabinConfiguratorModal.js';

afterEach(() => {
  cleanup();
});

const A320NEO: RealPhysicsAircraftType = {
  id: asAircraftTypeId('AC_A320NEO'),
  modelCode: 'A320NEO',
  icaoTypeCode: 'A20N',
  manufacturer: 'Airbus',
  family: 'Airbus A320neo',
  name: 'Airbus A320neo',
  category: 'narrowbody',
  introYear: 2016,
  inProduction: true,
  engineCount: 2,
  propulsionType: 'turbofan',
  economySeats: 174,
  maxExitSeats: 194,
  rangeMeters: 5_980_000,
  maxFuelRangeMeters: 10_817_350,
  cruiseKmh: 833,
  turnaroundMinutes: 38,
  fuelBurnKgPerKmMilli: 2110,
  fixedFuelKgMilli: 363_800,
  maintenanceCentsPerBlockHour: 172_000,
  crewCentsPerBlockHour: 138_000,
  purchasePriceCents: '5500000000',
  minRunwayLengthMeters: 1988,
  takeoffRunwayMtowSlMeters: 1988,
  landingRunwayMlwSlMeters: 1450,
  bareEmptyWeightKg: 41_690,
  operatingEmptyWeightKg: 44_300,
  maxZeroFuelWeightKg: 64_300,
  maxLandingWeightKg: 67_400,
  maxTakeoffWeightKg: 79_000,
  maxFuelCapacityKg: 21_385,
  cabinLengthCm: 2376,
  cabinWidthCm: 370,
  aisleCount: 1,
  standardEconomyAbreast: 6,
  maxEconomyAbreast: 6,
  defaultCabinLayout: {
    slimline_economy: 0,
    standard_economy: 174,
    premium_economy: 0,
    regional_business: 0,
    lie_flat_business: 0,
    first_suite: 0,
  },
  breguetRangeKm: 33_634,
  taxiFuelKg: 190,
  climbFuelFractionPpm: 22_000,
  landingFuelFractionPpm: 6_000,
  reserveFuelFractionPpm: 42_000,
  watFlatRatedAltitudeMeters: 1850,
  watClimbWeightLossPpmPerMeter: 68,
  serviceCeilingMeters: 12_130,
  highPlateauCertified: true,
};

const A380_800: RealPhysicsAircraftType = {
  ...A320NEO,
  id: asAircraftTypeId('AC_A380_800'),
  modelCode: 'A380-800',
  icaoTypeCode: 'A388',
  manufacturer: 'Airbus',
  family: 'Airbus A380',
  name: 'Airbus A380-800',
  category: 'jumbo',
  introYear: 2007,
  inProduction: false,
  engineCount: 4,
  economySeats: 515,
  maxExitSeats: 853,
  rangeMeters: 14_800_000,
  purchasePriceCents: '21500000000',
  highPlateauCertified: false,
};

const CONCORDE: RealPhysicsAircraftType = {
  ...A320NEO,
  id: asAircraftTypeId('AC_CONCORDE'),
  modelCode: 'CONCORDE',
  icaoTypeCode: 'CONC',
  manufacturer: 'Aerospatiale/BAC',
  family: 'Concorde',
  name: 'Aerospatiale/BAC Concorde',
  category: 'supersonic',
  introYear: 1976,
  inProduction: false,
  engineCount: 4,
  propulsionType: 'supersonic',
  economySeats: 100,
  maxExitSeats: 128,
  cruiseKmh: 2158,
  highPlateauCertified: false,
};

const L410NG: RealPhysicsAircraftType = {
  ...A320NEO,
  id: asAircraftTypeId('AC_L410NG'),
  modelCode: 'L410NG',
  icaoTypeCode: 'L410',
  manufacturer: 'Let',
  family: 'Let L-410',
  name: 'Let L-410UVP-E20',
  category: 'light',
  introYear: 1990,
  inProduction: true,
  propulsionType: 'turboprop',
  economySeats: 19,
  maxExitSeats: 19,
  bareEmptyWeightKg: 3795,
  operatingEmptyWeightKg: 4080,
  maxZeroFuelWeightKg: 5950,
  maxLandingWeightKg: 6400,
  maxTakeoffWeightKg: 6600,
  maxFuelCapacityKg: 1300,
  cabinLengthCm: 553,
  cabinWidthCm: 192,
  standardEconomyAbreast: 3,
  maxEconomyAbreast: 3,
  defaultCabinLayout: {
    slimline_economy: 0,
    standard_economy: 19,
    premium_economy: 0,
    regional_business: 0,
    lie_flat_business: 0,
    first_suite: 0,
  },
  highPlateauCertified: false,
};

const LEGACY_NB180: AircraftTypeFixture = {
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

function makeOwnedAircraft(overrides: Partial<OwnAircraftView> = {}): OwnAircraftView {
  return {
    id: asAircraftId('AC_0001'),
    ownerAirlineId: asAirlineId('al-1'),
    typeId: A320NEO.id,
    maintenanceBaseId: asAirportId('APT_JFK'),
    currentAirportId: asAirportId('APT_JFK'),
    lifecycle: 'active',
    purchasePriceCents: A320NEO.purchasePriceCents,
    accumulatedDepreciationCents: '0',
    purchasedAtMinute: 0,
    groundOccupancyUntilMinute: 0,
    retirementEffectiveMinute: null,
    ageWeeks: 4,
    inFlightOccurrenceId: null,
    activeRevision: null,
    pendingRevisions: [],
    earliestUnfrozenTransitionMinute: 10_080,
    nextOccurrences: [],
    ...overrides,
  };
}

describe('AircraftMarketPicker & CabinConfiguratorModal UI components', () => {
  it('renders legacy 10-aircraft catalogs without extended filters and preserves buy-aircraft-* selectors', async () => {
    const i18n = await createWebI18n('en', { bindReact: true });
    const onBuy = vi.fn();

    render(
      <I18nextProvider i18n={i18n}>
        <AircraftMarketPicker
          aircraftTypes={[LEGACY_NB180]}
          locale="en"
          actionMode="buy"
          onAction={onBuy}
        />
      </I18nextProvider>,
    );

    expect(screen.queryByTestId('aircraft-category-pills')).toBeNull();
    expect(screen.queryByTestId('aircraft-era-toggle')).toBeNull();
    const buyBtn = screen.getByTestId('buy-aircraft-AC_NB_180');
    fireEvent.click(buyBtn);
    expect(onBuy).toHaveBeenCalledWith(LEGACY_NB180);
  });

  it('defaults multi-decade market to All Eras, filters by category pills, In Production Only, and ICAO search', async () => {
    const i18n = await createWebI18n('en', { bindReact: true });
    const onSelect = vi.fn();

    render(
      <I18nextProvider i18n={i18n}>
        <AircraftMarketPicker
          aircraftTypes={[A320NEO, A380_800, CONCORDE, L410NG]}
          locale="en"
          actionMode="select"
          selectedTypeId={A320NEO.id}
          onAction={onSelect}
        />
      </I18nextProvider>,
    );

    // Defaults to All Eras so Jumbo & Supersonic models are immediately visible
    expect(screen.getByTestId('aircraft-catalog-row-AC_A380_800')).toBeTruthy();
    expect(screen.getByTestId('aircraft-catalog-row-AC_CONCORDE')).toBeTruthy();

    // Filter to Supersonic pill
    fireEvent.click(screen.getByTestId('aircraft-category-supersonic'));
    expect(screen.getByTestId('aircraft-catalog-row-AC_CONCORDE')).toBeTruthy();
    expect(screen.queryByTestId('aircraft-catalog-row-AC_A320NEO')).toBeNull();

    // Switch back to All + In Production Only -> hides A380 & Concorde
    fireEvent.click(screen.getByTestId('aircraft-category-all'));
    fireEvent.click(screen.getByTestId('aircraft-era-in-production'));
    expect(screen.getByTestId('aircraft-catalog-row-AC_A320NEO')).toBeTruthy();
    expect(screen.getByTestId('aircraft-catalog-row-AC_L410NG')).toBeTruthy();
    expect(screen.queryByTestId('aircraft-catalog-row-AC_A380_800')).toBeNull();

    // Search by ICAO code "L410"
    fireEvent.change(screen.getByTestId('aircraft-market-search'), { target: { value: 'L410' } });
    expect(screen.getByTestId('aircraft-catalog-row-AC_L410NG')).toBeTruthy();
    expect(screen.queryByTestId('aircraft-catalog-row-AC_A320NEO')).toBeNull();

    fireEvent.click(screen.getByTestId('select-aircraft-AC_L410NG'));
    expect(onSelect).toHaveBeenCalledWith(L410NG);
  });

  it('displays live CabinConfiguratorModal gauges, exact refit cost, presets, and MZFW warning + max uncapped pax', async () => {
    const i18n = await createWebI18n('en', { bindReact: true });
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();

    // 1. Factory MZFW-tight AC_L410NG shows MZFW warning (max 18 pax) and disables submit until fixed
    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <CabinConfiguratorModal
          aircraft={makeOwnedAircraft({ typeId: L410NG.id })}
          aircraftType={L410NG}
          availableCashCents="5000000000"
          nextBoundaryMinute={10_080}
          locale="en"
          isSubmitting={false}
          onClose={onClose}
          onSubmit={onSubmit}
        />
      </I18nextProvider>,
    );

    expect(screen.getByTestId('cabin-mzfw-warning').textContent).toContain('18');
    expect(screen.getByTestId<HTMLButtonElement>('cabin-submit-btn').disabled).toBe(true);

    // Click High-Density Slimline preset -> valid within MZFW and enables submission with exact refit cost
    fireEvent.click(screen.getByTestId('cabin-preset-high_density_slimline'));
    expect(screen.queryByTestId('cabin-mzfw-warning')).toBeNull();
    const expectedCost = computeCabinRefitCostCents(
      getDefaultAircraftCabinConfig(L410NG),
      { sections: [{ seatClassId: 'slimline_economy', seats: 19, abreast: 3 }] },
      L410NG,
    );
    expect(screen.getByTestId('cabin-refit-cost').textContent).toBe(
      formatDecimalCentsString(expectedCost, 'en'),
    );
    expect(screen.getByTestId<HTMLButtonElement>('cabin-submit-btn').disabled).toBe(false);
    fireEvent.click(screen.getByTestId('cabin-submit-btn'));
    expect(onSubmit).toHaveBeenCalledWith({
      sections: [{ seatClassId: 'slimline_economy', seats: 19, abreast: 3 }],
    } satisfies AircraftCabinConfig);

    // 2. Assigned schedule blocks reconfiguration with clear explanation (tested in zh-CN too!)
    const i18nZh = await createWebI18n('zh-CN', { bindReact: true });
    rerender(
      <I18nextProvider i18n={i18nZh}>
        <CabinConfiguratorModal
          aircraft={makeOwnedAircraft({
            activeRevision: {
              revisionId: asRevisionId('rev-1'),
              effectiveFromMinute: 0,
              rotations: [
                {
                  rotationId: asRotationId('ROT_1'),
                  aircraft: { aircraftId: asAircraftId('AC_0001') },
                  departureMinuteOfWeek: 480,
                  legs: [
                    {
                      legId: 'L1',
                      serviceId: asServiceId('SVC_1'),
                      dwellAfterArrivalMinutes: 45,
                    },
                  ],
                },
              ],
            },
          })}
          aircraftType={A320NEO}
          availableCashCents="5000000000"
          nextBoundaryMinute={10_080}
          locale="zh-CN"
          isSubmitting={false}
          onClose={onClose}
          onSubmit={onSubmit}
        />
      </I18nextProvider>,
    );

    expect(screen.getByTestId<HTMLButtonElement>('cabin-submit-btn').disabled).toBe(true);
    expect(screen.getByTestId('cabin-submit-disabled-reason').textContent).toContain('清空');

    // 3. Insufficient cash disables submit even on a valid preset edit
    rerender(
      <I18nextProvider i18n={i18n}>
        <CabinConfiguratorModal
          aircraft={makeOwnedAircraft()}
          aircraftType={A320NEO}
          availableCashCents="1000"
          nextBoundaryMinute={10_080}
          locale="en"
          isSubmitting={false}
          onClose={onClose}
          onSubmit={onSubmit}
        />
      </I18nextProvider>,
    );
    fireEvent.click(screen.getByTestId('cabin-preset-two_class_mainline'));
    expect(screen.getByTestId<HTMLButtonElement>('cabin-submit-btn').disabled).toBe(true);
    expect(screen.getByTestId('cabin-submit-disabled-reason').textContent).toContain('Insufficient cash');
  });
});
