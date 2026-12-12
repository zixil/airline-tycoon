import { describe, expect, it } from 'vitest';
import {
  CatalogBundleSchema,
  type AircraftTypeFixture,
  type CatalogBundle,
} from '@airline-tycoon/shared';
import { createCatalogIndex } from '@airline-tycoon/simulation';
import { getAiCandidateAircraftShortlist } from './candidates/generator.js';

function makeBaseAirport(): CatalogBundle['airports'][number] {
  return {
    id: 'APT_HUB' as CatalogBundle['airports'][number]['id'],
    iataCode: 'HUB',
    icaoCode: 'KHUB',
    name: 'Test Hub',
    city: 'Hubville',
    country: 'US',
    region: 'NA',
    latitudeMicrodeg: 40_000_000,
    longitudeMicrodeg: -74_000_000,
    elevationMeters: 10,
    populationCatchment: 5_000_000,
    incomeIndexBps: 11_000,
    tourismIndexBps: 10_000,
    runwayCount: 3,
    longestRunwayMeters: 3_600,
    runwayEfficiencyBps: 9_000,
    capacityProvenance: 'published',
    capacitySourceVersion: 'test-v1',
    movementsPerHour: 100,
    movementsPer15Minutes: 30,
    departureFeeCents: 150_000,
    arrivalFeeCents: 150_000,
    utcOffsetMinutes: -300,
  };
}

function makeSyntheticAircraft(
  index: number,
  overrides: Partial<AircraftTypeFixture>,
): AircraftTypeFixture {
  return {
    id: `AC_TEST_${String(index).padStart(2, '0')}` as AircraftTypeFixture['id'],
    modelCode: `T-${String(index)}`,
    manufacturer: 'AeroTest',
    name: `AeroTest ${String(index)}`,
    inProduction: true,
    propulsionType: 'turbofan',
    economySeats: 160,
    rangeMeters: 5_500_000,
    cruiseKmh: 830,
    turnaroundMinutes: 38,
    fuelBurnKgPerKmMilli: 2_300,
    fixedFuelKgMilli: 350_000,
    maintenanceCentsPerBlockHour: 160_000,
    crewCentsPerBlockHour: 120_000,
    purchasePriceCents: '5000000000',
    minRunwayLengthMeters: 2_000,
    ...overrides,
  };
}

describe('AI Pareto-efficient aircraft shortlist (pure unit)', () => {
  it('returns all catalog aircraft unchanged when catalog has <= 20 aircraft types', () => {
    const bundle = CatalogBundleSchema.parse({
      catalogId: 'cat-small-test',
      version: '1.0.0',
      provenance: 'test',
      licenseId: 'TEST',
      airports: [makeBaseAirport()],
      aircraftTypes: Array.from({ length: 10 }, (_, i) =>
        makeSyntheticAircraft(i + 1, { economySeats: 50 + i * 30 }),
      ),
    });
    const index = createCatalogIndex(bundle);
    const shortlist = getAiCandidateAircraftShortlist(index);
    expect(shortlist).toHaveLength(10);
  });

  it('filters out-of-production and dominated models into a deterministic <=12 shortlist when catalog has > 20 types', () => {
    const aircraftTypes: AircraftTypeFixture[] = [
      // Out-of-production legacy models that should be excluded
      ...Array.from({ length: 12 }, (_, i) =>
        makeSyntheticAircraft(i + 1, {
          inProduction: false,
          economySeats: 100 + i * 25,
          fuelBurnKgPerKmMilli: 3_800,
        }),
      ),
      // In-production spectrum across tiers (with dominated duplicates)
      makeSyntheticAircraft(20, { economySeats: 40, propulsionType: 'turboprop', minRunwayLengthMeters: 900, rangeMeters: 1_500_000, fuelBurnKgPerKmMilli: 650, purchasePriceCents: '1800000000' }),
      makeSyntheticAircraft(21, { economySeats: 72, propulsionType: 'turboprop', minRunwayLengthMeters: 1_250, rangeMeters: 1_800_000, fuelBurnKgPerKmMilli: 900, purchasePriceCents: '2400000000' }),
      makeSyntheticAircraft(22, { economySeats: 104, minRunwayLengthMeters: 1_550, rangeMeters: 5_200_000, fuelBurnKgPerKmMilli: 1_600, purchasePriceCents: '4000000000' }),
      makeSyntheticAircraft(23, { economySeats: 140, minRunwayLengthMeters: 1_850, rangeMeters: 6_200_000, fuelBurnKgPerKmMilli: 1_900, purchasePriceCents: '4700000000' }),
      makeSyntheticAircraft(24, { economySeats: 176, minRunwayLengthMeters: 2_000, rangeMeters: 6_000_000, fuelBurnKgPerKmMilli: 2_100, purchasePriceCents: '5500000000' }),
      // Strictly dominated duplicate of AC_TEST_24
      makeSyntheticAircraft(25, { economySeats: 176, minRunwayLengthMeters: 2_300, rangeMeters: 5_400_000, fuelBurnKgPerKmMilli: 2_700, purchasePriceCents: '6200000000' }),
      makeSyntheticAircraft(26, { economySeats: 210, minRunwayLengthMeters: 2_200, rangeMeters: 6_500_000, fuelBurnKgPerKmMilli: 2_500, purchasePriceCents: '6400000000' }),
      makeSyntheticAircraft(27, { economySeats: 200, minRunwayLengthMeters: 2_400, rangeMeters: 8_700_000, fuelBurnKgPerKmMilli: 2_450, purchasePriceCents: '7200000000' }),
      makeSyntheticAircraft(28, { economySeats: 290, minRunwayLengthMeters: 2_650, rangeMeters: 13_500_000, fuelBurnKgPerKmMilli: 5_400, purchasePriceCents: '14000000000' }),
      makeSyntheticAircraft(29, { economySeats: 325, minRunwayLengthMeters: 2_600, rangeMeters: 15_300_000, fuelBurnKgPerKmMilli: 6_100, purchasePriceCents: '16000000000' }),
      makeSyntheticAircraft(30, { economySeats: 365, minRunwayLengthMeters: 2_850, rangeMeters: 16_200_000, fuelBurnKgPerKmMilli: 6_900, purchasePriceCents: '18000000000' }),
      makeSyntheticAircraft(31, { economySeats: 420, minRunwayLengthMeters: 3_000, rangeMeters: 13_500_000, fuelBurnKgPerKmMilli: 7_500, purchasePriceCents: '19800000000' }),
    ];

    const bundle = CatalogBundleSchema.parse({
      catalogId: 'cat-large-test',
      version: '1.0.0',
      provenance: 'test',
      licenseId: 'TEST',
      airports: [makeBaseAirport()],
      aircraftTypes,
    });
    const index = createCatalogIndex(bundle);
    const shortlist = getAiCandidateAircraftShortlist(index);
    expect(getAiCandidateAircraftShortlist(index)).toBe(shortlist); // memoized
    expect(shortlist.length).toBeGreaterThanOrEqual(8);
    expect(shortlist.length).toBeLessThanOrEqual(12);
    expect(shortlist.every((ac) => ac.inProduction === true)).toBe(true);
    expect(shortlist.some((ac) => ac.id === 'AC_TEST_25')).toBe(false); // dominated excluded
  });
});
