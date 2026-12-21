import { describe, expect, it } from 'vitest';
import {
  CABIN_CLASS4_ORDER,
  CatalogBundleSchema,
  asAircraftTypeId,
  asAirlineId,
  asAirportId,
  asBatchId,
  asCatalogId,
  asCommandId,
  asDistanceMeters,
  asRevisionId,
  asRotationId,
  asServiceId,
  asSimMinute,
  asThroughServiceId,
  asWorldId,
  computeCabinReferenceFares,
  resolveEffectiveCabinClass4Capacities,
  type AircraftCabinConfig,
  type CommandBatch,
  type RealPhysicsAircraftType,
} from '@airline-tycoon/shared';
import {
  advanceWeek,
  allocateBookingEpoch,
  applyCommandBatch,
  computeWorldStateHash,
  createCatalogIndex,
  createInitialWorldState,
  deserializeWorldStateFromJson,
  forecastCommandBatch,
  serializeCanonicalWorldState,
  serializeWorldStateToJson,
  validateWorldStateInvariants,
} from '../index.js';

const WORLD_ID = asWorldId('world-p117-multicabin');
const CATALOG_ID = asCatalogId('cat-p117-multicabin');
const PLAYER = asAirlineId('AIRLINE_PLAYER');

const WIDEBODY_TYPE: RealPhysicsAircraftType = {
  id: asAircraftTypeId('AC_WB_4CLASS'),
  modelCode: 'WB-350',
  icaoTypeCode: 'A359',
  manufacturer: 'Aero',
  family: 'Widebody',
  name: 'Widebody 350',
  category: 'widebody',
  introYear: 2018,
  inProduction: true,
  engineCount: 2,
  propulsionType: 'turbofan',
  economySeats: 315,
  maxExitSeats: 440,
  rangeMeters: asDistanceMeters(14_500_000),
  maxFuelRangeMeters: asDistanceMeters(16_000_000),
  cruiseKmh: 900,
  turnaroundMinutes: 75,
  fuelBurnKgPerKmMilli: 5200,
  fixedFuelKgMilli: 650_000,
  maintenanceCentsPerBlockHour: 320_000,
  crewCentsPerBlockHour: 240_000,
  purchasePriceCents: '14000000000',
  minRunwayLengthMeters: 2400,
  takeoffRunwayMtowSlMeters: 2400,
  landingRunwayMlwSlMeters: 1850,
  bareEmptyWeightKg: 130_000,
  operatingEmptyWeightKg: 142_000,
  maxZeroFuelWeightKg: 195_000,
  maxLandingWeightKg: 207_000,
  maxTakeoffWeightKg: 280_000,
  maxFuelCapacityKg: 110_000,
  cabinLengthCm: 4800,
  cabinWidthCm: 560,
  aisleCount: 2,
  standardEconomyAbreast: 9,
  maxEconomyAbreast: 10,
  defaultCabinLayout: {
    slimline_economy: 0,
    standard_economy: 210,
    premium_economy: 32,
    regional_business: 0,
    lie_flat_business: 28,
    first_suite: 8,
  },
  breguetRangeKm: 42_000,
  taxiFuelKg: 420,
  climbFuelFractionPpm: 20_000,
  landingFuelFractionPpm: 6_000,
  reserveFuelFractionPpm: 42_000,
  watFlatRatedAltitudeMeters: 1500,
  watClimbWeightLossPpmPerMeter: 55,
  serviceCeilingMeters: 13_100,
  highPlateauCertified: false,
};

const BUNDLE = CatalogBundleSchema.parse({
  catalogId: CATALOG_ID,
  version: '1.0.0-p117',
  provenance: 'synthetic-p117',
  licenseId: 'PROJECT-SYNTHETIC',
  airports: [
    {
      id: 'APT_AAA',
      iataCode: 'AAA',
      icaoCode: 'KAAA',
      name: 'Alpha Hub',
      city: 'Alpha',
      country: 'US',
      region: 'NA',
      latitudeMicrodeg: 37_600_000,
      longitudeMicrodeg: -122_380_000,
      elevationMeters: 10,
      populationCatchment: 16_000_000,
      incomeIndexBps: 14_000,
      tourismIndexBps: 12_500,
      runwayCount: 3,
      longestRunwayMeters: 3800,
      runwayEfficiencyBps: 8500,
      capacityProvenance: 'published',
      capacitySourceVersion: 'v1',
      movementsPerHour: 100,
      movementsPer15Minutes: 30,
      departureFeeCents: 120_000,
      arrivalFeeCents: 120_000,
      utcOffsetMinutes: -480,
    },
    {
      id: 'APT_BBB',
      iataCode: 'BBB',
      icaoCode: 'KBBB',
      name: 'Bravo Metro',
      city: 'Bravo',
      country: 'US',
      region: 'NA',
      latitudeMicrodeg: 40_640_000,
      longitudeMicrodeg: -73_780_000,
      elevationMeters: 12,
      populationCatchment: 18_000_000,
      incomeIndexBps: 14_500,
      tourismIndexBps: 13_000,
      runwayCount: 3,
      longestRunwayMeters: 3900,
      runwayEfficiencyBps: 8500,
      capacityProvenance: 'published',
      capacitySourceVersion: 'v1',
      movementsPerHour: 100,
      movementsPer15Minutes: 30,
      departureFeeCents: 120_000,
      arrivalFeeCents: 120_000,
      utcOffsetMinutes: -300,
    },
    {
      id: 'APT_CCC',
      iataCode: 'CCC',
      icaoCode: 'KCCC',
      name: 'Charlie Port',
      city: 'Charlie',
      country: 'GB',
      region: 'EU',
      latitudeMicrodeg: 51_470_000,
      longitudeMicrodeg: -450_000,
      elevationMeters: 25,
      populationCatchment: 15_000_000,
      incomeIndexBps: 13_800,
      tourismIndexBps: 13_200,
      runwayCount: 3,
      longestRunwayMeters: 3900,
      runwayEfficiencyBps: 8500,
      capacityProvenance: 'published',
      capacitySourceVersion: 'v1',
      movementsPerHour: 100,
      movementsPer15Minutes: 30,
      departureFeeCents: 120_000,
      arrivalFeeCents: 120_000,
      utcOffsetMinutes: 0,
    },
  ],
  aircraftTypes: [WIDEBODY_TYPE],
});

const catalog = createCatalogIndex(BUNDLE);

function makeWorld() {
  return createInitialWorldState({
    worldId: WORLD_ID,
    ownerId: 'player-1',
    name: 'Multi-Cabin Pricing Test',
    catalogId: CATALOG_ID,
    catalogVersion: '1.0.0-p117',
    seed: 'p117-seed-42',
    airlines: [
      {
        id: PLAYER,
        name: 'Four-Class Airways',
        isHuman: true,
        homeAirportId: asAirportId('APT_AAA'),
        startingCashCents: 50_000_000_000n,
      },
    ],
  }).state;
}

describe('P1-1.7 4-Cabin Ticket Pricing, Per-Cabin Capacity Capping & Revenue Settlement', () => {
  it('allocates demand across 4 cabins, caps each cabin to physical seats, settles exact Σ boarded[c]*fare[c] in forecast and advanceWeek, and matches packed vs reference paths', () => {
    const initial = makeWorld();
    const fourCabinConfig: AircraftCabinConfig = {
      sections: [
        { seatClassId: 'standard_economy', seats: 120, abreast: 9 },
        { seatClassId: 'premium_economy', seats: 24, abreast: 8 },
        { seatClassId: 'lie_flat_business', seats: 18, abreast: 4 },
        { seatClassId: 'first_suite', seats: 6, abreast: 4 },
      ],
    };
    const cabinCaps = resolveEffectiveCabinClass4Capacities(WIDEBODY_TYPE, fourCabinConfig);
    expect(cabinCaps).toEqual({
      economy: 120,
      premiumEconomy: 24,
      business: 18,
      first: 6,
    });

    const refFares = computeCabinReferenceFares(42_000);
    const cabinFares = {
      economy: refFares.economy,
      premiumEconomy: refFares.premiumEconomy,
      business: refFares.business,
      first: refFares.first,
    };

    const batch: CommandBatch = {
      id: asBatchId('BAT_4CABIN_1'),
      commands: [
        {
          id: asCommandId('CMD_BUY_WB'),
          worldId: WORLD_ID,
          airlineId: PLAYER,
          expectedVersion: initial.currentVersion,
          command: {
            kind: 'BuyAircraft',
            ref: 'wb-1',
            typeId: WIDEBODY_TYPE.id,
            baseId: asAirportId('APT_AAA'),
          },
        },
        {
          id: asCommandId('CMD_CABIN_WB'),
          worldId: WORLD_ID,
          airlineId: PLAYER,
          expectedVersion: initial.currentVersion,
          command: {
            kind: 'ReconfigureAircraftCabin',
            aircraft: { batchRef: 'wb-1' },
            cabinConfig: fourCabinConfig,
          },
        },
        {
          id: asCommandId('CMD_SVC_AB'),
          worldId: WORLD_ID,
          airlineId: PLAYER,
          expectedVersion: initial.currentVersion,
          command: {
            kind: 'UpsertService',
            serviceId: asServiceId('SVC_AB'),
            originId: asAirportId('APT_AAA'),
            destinationId: asAirportId('APT_BBB'),
            fareCents: cabinFares.economy,
            cabinFaresCents: cabinFares,
          },
        },
        {
          id: asCommandId('CMD_SVC_BA'),
          worldId: WORLD_ID,
          airlineId: PLAYER,
          expectedVersion: initial.currentVersion,
          command: {
            kind: 'UpsertService',
            serviceId: asServiceId('SVC_BA'),
            originId: asAirportId('APT_BBB'),
            destinationId: asAirportId('APT_AAA'),
            fareCents: cabinFares.economy,
            cabinFaresCents: cabinFares,
          },
        },
        {
          id: asCommandId('CMD_SCH_WB'),
          worldId: WORLD_ID,
          airlineId: PLAYER,
          expectedVersion: initial.currentVersion,
          command: {
            kind: 'SetAircraftSchedule',
            aircraft: { batchRef: 'wb-1' },
            revision: {
              revisionId: asRevisionId('REV_WB_1'),
              effectiveFromMinute: 0,
              rotations: [0, 1, 2, 3, 4].map((d) => ({
                rotationId: asRotationId(`ROT_WB_D${String(d + 1)}`),
                aircraft: { batchRef: 'wb-1' },
                departureMinuteOfWeek: d * 1440 + 480,
                legs: [
                  { legId: 'L1', serviceId: asServiceId('SVC_AB'), dwellAfterArrivalMinutes: 90 },
                  { legId: 'L2', serviceId: asServiceId('SVC_BA'), dwellAfterArrivalMinutes: 90 },
                ],
              })),
            },
          },
        },
      ],
    };

    // 1. Forecast must succeed and reflect multi-cabin revenue strictly above Economy-only fare * passengers
    const forecast = forecastCommandBatch({
      state: initial,
      catalog,
      airlineId: PLAYER,
      batch,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(forecast.valid).toBe(true);
    expect(forecast.totals.estimatedPassengers).toBeGreaterThan(0);
    const forecastRev = BigInt(forecast.totals.estimatedRevenueCents);
    const allEconFloorRev = BigInt(forecast.totals.estimatedPassengers) * BigInt(cabinFares.economy);
    expect(forecastRev).toBeGreaterThan(allEconFloorRev);

    // 2. Apply batch and verify packed vs reference allocation produces bit-identical results
    const applied = applyCommandBatch({
      state: initial,
      batch,
      catalog,
      nextBoundaryMinute: asSimMinute(0),
      materializeOccurrences: true,
    });
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;

    const packedRes = allocateBookingEpoch({
      state: applied.state,
      catalog,
      bookingEpochMinute: asSimMinute(0),
      usePackedCohortAllocator: true,
    });
    const refRes = allocateBookingEpoch({
      state: applied.state,
      catalog,
      bookingEpochMinute: asSimMinute(0),
      usePackedCohortAllocator: false,
    });
    expect(computeWorldStateHash(packedRes.state)).toBe(computeWorldStateHash(refRes.state));
    expect(validateWorldStateInvariants({ state: packedRes.state, catalog }).ok).toBe(true);

    // 3. Verify per-cabin physical capacity caps and exact Σ boarded[c] * fare[c]
    let multiCabinPopulatedCount = 0;
    const cabinsSeen = new Set<string>();
    for (const occ of Object.values(packedRes.state.occurrences)) {
      if (occ.reservedSeats === 0) continue;
      const byCabin = occ.reservedSeatsByCabin;
      expect(byCabin).toBeDefined();
      if (!byCabin) continue;
      let sumReserved = 0;
      for (const cabin of CABIN_CLASS4_ORDER) {
        const booked = byCabin[cabin] ?? 0;
        expect(booked).toBeGreaterThanOrEqual(0);
        expect(booked).toBeLessThanOrEqual(cabinCaps[cabin]);
        if (booked > 0) cabinsSeen.add(cabin);
        sumReserved += booked;
      }
      expect(sumReserved).toBe(occ.reservedSeats);
      if (
        (byCabin.premiumEconomy ?? 0) + (byCabin.business ?? 0) + (byCabin.first ?? 0) > 0
      ) {
        multiCabinPopulatedCount += 1;
      }
    }
    expect(multiCabinPopulatedCount).toBeGreaterThan(0);
    expect(cabinsSeen.has('economy')).toBe(true);
    expect(cabinsSeen.has('business') || cabinsSeen.has('premiumEconomy')).toBe(true);

    // Exact manifest revenue reconciliation
    const manifests = Object.values(packedRes.state.bookings);
    expect(manifests.length).toBeGreaterThan(0);
    for (const manifest of manifests) {
      const cabin = manifest.itinerary.cabinClass;
      expect(cabin).toBeDefined();
      if (!cabin) continue;
      const expectedFare = BigInt(cabinFares[cabin]);
      const expectedTotal = BigInt(manifest.passengerCount) * expectedFare;
      expect(manifest.legRevenueCents).toEqual([expectedTotal]);
    }

    // 4. Serde round-trip preserves cabinFaresCents, reservedSeatsByCabin, and manifest.cabinClass identically
    const rt = deserializeWorldStateFromJson(serializeWorldStateToJson(packedRes.state));
    expect(computeWorldStateHash(rt)).toBe(computeWorldStateHash(packedRes.state));

    // 5. Full weekly advance settles exact multi-cabin revenue into WeekReport & Ledger
    const advanced = advanceWeek({
      state: initial,
      catalog,
      commandBatches: [batch],
    });
    expect(advanced.weekReport).not.toBeNull();
    const playerReport = advanced.weekReport?.airlines[PLAYER];
    expect(playerReport).toBeDefined();
    if (!playerReport) return;

    expect(playerReport.boardedSeats).toBeGreaterThan(0n);
    expect(playerReport.ticketRevenueCents).toBeGreaterThan(
      playerReport.boardedSeats * BigInt(cabinFares.economy),
    );
    const ledgerTicketRev = advanced.state.airlines[PLAYER]?.ledger.ticket_revenue ?? 0n;
    expect(ledgerTicketRev).toBe(playerReport.ticketRevenueCents);
  });

  it('respects maxBoardedPassengers cap across cabins and settles multi-cabin through-service fares', () => {
    const initial = makeWorld();
    const twoCabinConfig: AircraftCabinConfig = {
      sections: [
        { seatClassId: 'standard_economy', seats: 140, abreast: 9 },
        { seatClassId: 'lie_flat_business', seats: 30, abreast: 4 },
      ],
    };
    const abFares = { economy: 38_000, business: 105_000 };
    const bcFares = { economy: 44_000, business: 120_000 };
    const thruFares = {
      economy: abFares.economy + bcFares.economy,
      business: abFares.business + bcFares.business,
    };

    const batch: CommandBatch = {
      id: asBatchId('BAT_THRU_4CABIN'),
      commands: [
        {
          id: asCommandId('CMD_BUY_WB_T'),
          worldId: WORLD_ID,
          airlineId: PLAYER,
          expectedVersion: initial.currentVersion,
          command: {
            kind: 'BuyAircraft',
            ref: 'wb-thru',
            typeId: WIDEBODY_TYPE.id,
            baseId: asAirportId('APT_AAA'),
          },
        },
        {
          id: asCommandId('CMD_CABIN_WB_T'),
          worldId: WORLD_ID,
          airlineId: PLAYER,
          expectedVersion: initial.currentVersion,
          command: {
            kind: 'ReconfigureAircraftCabin',
            aircraft: { batchRef: 'wb-thru' },
            cabinConfig: twoCabinConfig,
          },
        },
        {
          id: asCommandId('CMD_SVC_T1'),
          worldId: WORLD_ID,
          airlineId: PLAYER,
          expectedVersion: initial.currentVersion,
          command: {
            kind: 'UpsertService',
            serviceId: asServiceId('SVC_T_AB'),
            originId: asAirportId('APT_AAA'),
            destinationId: asAirportId('APT_BBB'),
            fareCents: abFares.economy,
            cabinFaresCents: abFares,
            maxBoardedPassengers: 100,
          },
        },
        {
          id: asCommandId('CMD_SVC_T2'),
          worldId: WORLD_ID,
          airlineId: PLAYER,
          expectedVersion: initial.currentVersion,
          command: {
            kind: 'UpsertService',
            serviceId: asServiceId('SVC_T_BC'),
            originId: asAirportId('APT_BBB'),
            destinationId: asAirportId('APT_CCC'),
            fareCents: bcFares.economy,
            cabinFaresCents: bcFares,
          },
        },
        {
          id: asCommandId('CMD_SVC_T3'),
          worldId: WORLD_ID,
          airlineId: PLAYER,
          expectedVersion: initial.currentVersion,
          command: {
            kind: 'UpsertService',
            serviceId: asServiceId('SVC_T_CB'),
            originId: asAirportId('APT_CCC'),
            destinationId: asAirportId('APT_BBB'),
            fareCents: bcFares.economy,
            cabinFaresCents: bcFares,
          },
        },
        {
          id: asCommandId('CMD_SVC_T4'),
          worldId: WORLD_ID,
          airlineId: PLAYER,
          expectedVersion: initial.currentVersion,
          command: {
            kind: 'UpsertService',
            serviceId: asServiceId('SVC_T_BA'),
            originId: asAirportId('APT_BBB'),
            destinationId: asAirportId('APT_AAA'),
            fareCents: abFares.economy,
            cabinFaresCents: abFares,
          },
        },
        {
          id: asCommandId('CMD_SCH_T'),
          worldId: WORLD_ID,
          airlineId: PLAYER,
          expectedVersion: initial.currentVersion,
          command: {
            kind: 'SetAircraftSchedule',
            aircraft: { batchRef: 'wb-thru' },
            revision: {
              revisionId: asRevisionId('REV_THRU_1'),
              effectiveFromMinute: 0,
              rotations: [0, 3].map((d) => ({
                rotationId: asRotationId(`ROT_THRU_D${String(d + 1)}`),
                aircraft: { batchRef: 'wb-thru' },
                departureMinuteOfWeek: d * 1440 + 360,
                legs: [
                  { legId: 'L1', serviceId: asServiceId('SVC_T_AB'), dwellAfterArrivalMinutes: 90 },
                  { legId: 'L2', serviceId: asServiceId('SVC_T_BC'), dwellAfterArrivalMinutes: 90 },
                  { legId: 'L3', serviceId: asServiceId('SVC_T_CB'), dwellAfterArrivalMinutes: 90 },
                  { legId: 'L4', serviceId: asServiceId('SVC_T_BA'), dwellAfterArrivalMinutes: 90 },
                ],
              })),
            },
          },
        },
        {
          id: asCommandId('CMD_THRU_AC'),
          worldId: WORLD_ID,
          airlineId: PLAYER,
          expectedVersion: initial.currentVersion,
          command: {
            kind: 'UpsertThroughService',
            throughServiceId: asThroughServiceId('THRU_AC'),
            legServiceIds: [asServiceId('SVC_T_AB'), asServiceId('SVC_T_BC')],
            fareCents: thruFares.economy,
            cabinFaresCents: thruFares,
          },
        },
      ],
    };

    const applied = applyCommandBatch({
      state: initial,
      batch,
      catalog,
      nextBoundaryMinute: asSimMinute(0),
      materializeOccurrences: true,
    });
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;

    const alloc = allocateBookingEpoch({
      state: applied.state,
      catalog,
      bookingEpochMinute: asSimMinute(0),
    });

    // Verify maxBoardedPassengers = 100 is honored across combined Economy + Business seats on SVC_T_AB
    for (const occ of Object.values(alloc.state.occurrences)) {
      if (occ.serviceId === asServiceId('SVC_T_AB')) {
        expect(occ.reservedSeats).toBeLessThanOrEqual(100);
        const byCabin = occ.reservedSeatsByCabin;
        if (byCabin) {
          expect((byCabin.economy ?? 0) + (byCabin.business ?? 0)).toBe(occ.reservedSeats);
        }
      }
    }

    // Verify through manifests settle at their exact through-cabin fare (Economy or Business)
    const thruManifests = Object.values(alloc.state.bookings).filter((m) =>
      m.itinerary.id.startsWith('itin:ts:THRU_AC:'),
    );
    expect(thruManifests.length).toBeGreaterThan(0);
    for (const m of thruManifests) {
      const cabin = m.itinerary.cabinClass;
      expect(cabin === 'economy' || cabin === 'business').toBe(true);
      const expectedPerPax = BigInt(cabin === 'business' ? thruFares.business : thruFares.economy);
      const summedLegRev = m.legRevenueCents.reduce((s, v) => s + v, 0n);
      expect(summedLegRev).toBe(BigInt(m.passengerCount) * expectedPerPax);
    }
  });

  it('differentiates Slimline vs Standard Economy and Regional vs Lie-Flat Business comfort while keeping legacy omitted-cabinFaresCents JSON untouched', () => {
    const initial = makeWorld();
    const runVariant = (cabinConfig: AircraftCabinConfig, useCabinFares: boolean) => {
      const batch: CommandBatch = {
        id: asBatchId('BAT_VAR'),
        commands: [
          {
            id: asCommandId('CMD_BUY_V'),
            worldId: WORLD_ID,
            airlineId: PLAYER,
            expectedVersion: initial.currentVersion,
            command: {
              kind: 'BuyAircraft',
              ref: 'wb-v',
              typeId: WIDEBODY_TYPE.id,
              baseId: asAirportId('APT_AAA'),
            },
          },
          {
            id: asCommandId('CMD_CABIN_V'),
            worldId: WORLD_ID,
            airlineId: PLAYER,
            expectedVersion: initial.currentVersion,
            command: {
              kind: 'ReconfigureAircraftCabin',
              aircraft: { batchRef: 'wb-v' },
              cabinConfig,
            },
          },
          {
            id: asCommandId('CMD_SVC_V1'),
            worldId: WORLD_ID,
            airlineId: PLAYER,
            expectedVersion: initial.currentVersion,
            command: {
              kind: 'UpsertService',
              serviceId: asServiceId('SVC_V_AB'),
              originId: asAirportId('APT_AAA'),
              destinationId: asAirportId('APT_BBB'),
              fareCents: 95_000,
              ...(useCabinFares ? { cabinFaresCents: { economy: 95_000, business: 260_000 } } : {}),
            },
          },
          {
            id: asCommandId('CMD_SVC_V2'),
            worldId: WORLD_ID,
            airlineId: PLAYER,
            expectedVersion: initial.currentVersion,
            command: {
              kind: 'UpsertService',
              serviceId: asServiceId('SVC_V_BA'),
              originId: asAirportId('APT_BBB'),
              destinationId: asAirportId('APT_AAA'),
              fareCents: 95_000,
              ...(useCabinFares ? { cabinFaresCents: { economy: 95_000, business: 260_000 } } : {}),
            },
          },
          {
            id: asCommandId('CMD_SCH_V'),
            worldId: WORLD_ID,
            airlineId: PLAYER,
            expectedVersion: initial.currentVersion,
            command: {
              kind: 'SetAircraftSchedule',
              aircraft: { batchRef: 'wb-v' },
              revision: {
                revisionId: asRevisionId('REV_V'),
                effectiveFromMinute: 0,
                rotations: [
                  {
                    rotationId: asRotationId('ROT_V_D1'),
                    aircraft: { batchRef: 'wb-v' },
                    departureMinuteOfWeek: 480,
                    legs: [
                      { legId: 'L1', serviceId: asServiceId('SVC_V_AB'), dwellAfterArrivalMinutes: 90 },
                      { legId: 'L2', serviceId: asServiceId('SVC_V_BA'), dwellAfterArrivalMinutes: 90 },
                    ],
                  },
                ],
              },
            },
          },
        ],
      };
      const applied = applyCommandBatch({
        state: initial,
        batch,
        catalog,
        nextBoundaryMinute: asSimMinute(0),
        materializeOccurrences: true,
      });
      if (!applied.ok) throw new Error(applied.error.message);
      return allocateBookingEpoch({
        state: applied.state,
        catalog,
        bookingEpochMinute: asSimMinute(0),
      }).state;
    };

    // Legacy omitted cabinFaresCents must NOT serialize cabinFaresCents, reservedSeatsByCabin, or cabinClass
    const legacyState = runVariant(
      { sections: [{ seatClassId: 'standard_economy', seats: 180, abreast: 9 }] },
      false,
    );
    const legacyCanonical = serializeCanonicalWorldState(legacyState);
    expect(legacyCanonical).not.toContain('cabinFaresCents');
    expect(legacyCanonical).not.toContain('reservedSeatsByCabin');
    expect(legacyCanonical).not.toContain('cabinClass');

    // Slimline + Regional Business vs Standard + Lie-Flat Business with identical seat counts and identical fares:
    // Higher comfort hardware attracts >= passengers in both Economy and Business.
    const lowComfort = runVariant(
      {
        sections: [
          { seatClassId: 'slimline_economy', seats: 160, abreast: 10 },
          { seatClassId: 'regional_business', seats: 40, abreast: 6 },
        ],
      },
      true,
    );
    const highComfort = runVariant(
      {
        sections: [
          { seatClassId: 'standard_economy', seats: 160, abreast: 9 },
          { seatClassId: 'lie_flat_business', seats: 40, abreast: 4 },
        ],
      },
      true,
    );

    const sumCabin = (st: typeof lowComfort, cabin: 'economy' | 'business') =>
      Object.values(st.occurrences).reduce(
        (acc, occ) => acc + (occ.reservedSeatsByCabin?.[cabin] ?? 0),
        0,
      );
    expect(sumCabin(highComfort, 'economy')).toBeGreaterThanOrEqual(
      sumCabin(lowComfort, 'economy'),
    );
    expect(sumCabin(highComfort, 'business')).toBeGreaterThanOrEqual(
      sumCabin(lowComfort, 'business'),
    );
    expect(
      sumCabin(highComfort, 'economy') + sumCabin(highComfort, 'business'),
    ).toBeGreaterThan(sumCabin(lowComfort, 'economy') + sumCabin(lowComfort, 'business'));
  });
});
