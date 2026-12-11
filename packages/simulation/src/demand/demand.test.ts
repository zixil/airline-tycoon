import { describe, expect, it } from 'vitest';
import {
  CatalogBundleSchema,
  MINUTES_PER_WEEK,
  asAirportId,
  asCatalogId,
  asDistanceMeters,
  asSimMinute,
  type CatalogBundle,
} from '@airline-tycoon/shared';
import {
  DEFAULT_GRAVITY_ALPHA_COST,
  DEMAND_TABLES_HASH,
  PASSENGER_SEGMENTS,
  RULES_VERSION,
  computeCohortBookingEpoch,
  computeItineraryGeneralizedCost,
  computeReferenceDirectMinutes,
  computeReferenceFareCents,
  computeWeeklyOdDemand,
  createCatalogIndex,
  generateCohortsForBookingEpoch,
  getStaticCatalogOdDemandTable,
  gravityDistanceDenominator,
  gravityDistanceDenominatorNum,
  splitDemandBySegment,
  splitSegmentInto84LocalAnchors,
} from '../index.js';

const CATALOG_ID = asCatalogId('cat-m1c-demand');

function buildTimezoneCatalog(): CatalogBundle {
  return CatalogBundleSchema.parse({
    catalogId: CATALOG_ID,
    version: '1.0.0-m1c',
    provenance: 'synthetic-m1c-demand',
    licenseId: 'PROJECT-SYNTHETIC',
    airports: [
      {
        id: 'APT_DAT', // UTC-12 (-720)
        iataCode: 'DAT',
        icaoCode: 'PDAT',
        name: 'Dateline West',
        city: 'Midway',
        country: 'Pacifica',
        region: 'OC',
        latitudeMicrodeg: -14_000_000,
        longitudeMicrodeg: -170_000_000,
        elevationMeters: 8,
        populationCatchment: 1_200_000,
        incomeIndexBps: 10_000,
        tourismIndexBps: 11_000,
        runwayCount: 1,
        longestRunwayMeters: 2800,
        runwayEfficiencyBps: 8500,
        capacityProvenance: 'estimated',
        capacitySourceVersion: 'v1',
        movementsPerHour: 34,
        movementsPer15Minutes: 12,
        departureFeeCents: 60_000,
        arrivalFeeCents: 60_000,
        utcOffsetMinutes: -720,
      },
      {
        id: 'APT_WST', // UTC-8 (-480)
        iataCode: 'WST',
        icaoCode: 'KWST',
        name: 'Westgate',
        city: 'Westgate',
        country: 'Pacifica',
        region: 'NA',
        latitudeMicrodeg: 37_621_313,
        longitudeMicrodeg: -122_378_955,
        elevationMeters: 4,
        populationCatchment: 4_800_000,
        incomeIndexBps: 12_500,
        tourismIndexBps: 11_500,
        runwayCount: 3,
        longestRunwayMeters: 3600,
        runwayEfficiencyBps: 8500,
        capacityProvenance: 'published',
        capacitySourceVersion: 'v1',
        movementsPerHour: 96,
        movementsPer15Minutes: 30,
        departureFeeCents: 150_000,
        arrivalFeeCents: 150_000,
        utcOffsetMinutes: -480,
      },
      {
        id: 'APT_IND', // UTC+5:30 (+330)
        iataCode: 'IND',
        icaoCode: 'VIND',
        name: 'Indus Hub',
        city: 'Indus',
        country: 'Aryavarta',
        region: 'AS',
        latitudeMicrodeg: 19_089_559,
        longitudeMicrodeg: 72_865_614,
        elevationMeters: 12,
        populationCatchment: 8_500_000,
        incomeIndexBps: 9_000,
        tourismIndexBps: 10_500,
        runwayCount: 2,
        longestRunwayMeters: 3500,
        runwayEfficiencyBps: 8500,
        capacityProvenance: 'estimated',
        capacitySourceVersion: 'v1',
        movementsPerHour: 68,
        movementsPer15Minutes: 23,
        departureFeeCents: 110_000,
        arrivalFeeCents: 110_000,
        utcOffsetMinutes: 330,
      },
      {
        id: 'APT_ISL', // UTC+14 (+840)
        iataCode: 'ISL',
        icaoCode: 'NISL',
        name: 'Line Atoll',
        city: 'Coralton',
        country: 'Oceania',
        region: 'OC',
        latitudeMicrodeg: 1_987_000,
        longitudeMicrodeg: -157_477_000,
        elevationMeters: 5,
        populationCatchment: 900_000,
        incomeIndexBps: 9_500,
        tourismIndexBps: 14_000,
        runwayCount: 1,
        longestRunwayMeters: 2600,
        runwayEfficiencyBps: 8000,
        capacityProvenance: 'estimated',
        capacitySourceVersion: 'v1',
        movementsPerHour: 32,
        movementsPer15Minutes: 11,
        departureFeeCents: 55_000,
        arrivalFeeCents: 55_000,
        utcOffsetMinutes: 840,
      },
      {
        id: 'APT_ZERO', // Zero population => 0 demand
        iataCode: 'ZER',
        icaoCode: 'XZER',
        name: 'Ghost Research Base',
        city: 'None',
        country: 'Pacifica',
        region: 'OC',
        latitudeMicrodeg: 0,
        longitudeMicrodeg: -140_000_000,
        elevationMeters: 10,
        populationCatchment: 0,
        incomeIndexBps: 10_000,
        tourismIndexBps: 10_000,
        runwayCount: 1,
        longestRunwayMeters: 2500,
        runwayEfficiencyBps: 8500,
        capacityProvenance: 'estimated',
        capacitySourceVersion: 'v1',
        movementsPerHour: 34,
        movementsPer15Minutes: 12,
        departureFeeCents: 40_000,
        arrivalFeeCents: 40_000,
        utcOffsetMinutes: 0,
      },
    ],
    aircraftTypes: [
      {
        id: 'AC_NB',
        modelCode: 'SYN-N180',
        manufacturer: 'AeroSynth',
        name: 'Narrowbody 180',
        economySeats: 180,
        rangeMeters: 9_000_000,
        cruiseKmh: 840,
        turnaroundMinutes: 40,
        fuelBurnKgPerKmMilli: 2600,
        fixedFuelKgMilli: 320_000,
        maintenanceCentsPerBlockHour: 180_000,
        crewCentsPerBlockHour: 130_000,
        purchasePriceCents: '4500000000',
        minRunwayLengthMeters: 2000,
      },
    ],
  });
}

describe('M1-C gravity OD demand, 42-window splits, and generalized cost', () => {
  const bundle = buildTimezoneCatalog();
  const catalog = createCatalogIndex(bundle);

  it('embeds DEMAND_TABLES_HASH in RULES_VERSION and computes exact gravity OD demand', () => {
    expect(RULES_VERSION).toContain(DEMAND_TABLES_HASH.slice(0, 8));

    const wst = catalog.airports.get(asAirportId('APT_WST'));
    const ind = catalog.airports.get(asAirportId('APT_IND'));
    const zero = catalog.airports.get(asAirportId('APT_ZERO'));
    expect(wst).toBeDefined();
    expect(ind).toBeDefined();
    expect(zero).toBeDefined();
    if (!wst || !ind || !zero) return;

    // Self-pair and zero-population yield 0
    expect(
      computeWeeklyOdDemand({ origin: wst, destination: wst, distanceMeters: asDistanceMeters(1000) }),
    ).toBe(0n);
    expect(
      computeWeeklyOdDemand({
        origin: wst,
        destination: zero,
        distanceMeters: catalog.getPairDistanceMeters(wst.id, zero.id),
      }),
    ).toBe(0n);

    // Compare against offline Math reference on WST -> IND at 4,000 km
    const d4000 = computeWeeklyOdDemand({
      origin: wst,
      destination: ind,
      distanceMeters: asDistanceMeters(4_000_000),
    });
    const refFloat =
      (100 *
        Math.sqrt((wst.populationCatchment / 100_000) * (ind.populationCatchment / 100_000)) *
        Math.sqrt((wst.incomeIndexBps / 10_000) * (ind.incomeIndexBps / 10_000))) /
      Math.pow(1 + 4_000 / 1_000, 1.2);
    expect(Math.abs(Number(d4000) - Math.round(refFloat))).toBeLessThanOrEqual(1);

    // Distance decay monotonicity: 1,000 km > 4,000 km > 10,000 km
    const d1000 = computeWeeklyOdDemand({
      origin: wst,
      destination: ind,
      distanceMeters: asDistanceMeters(1_000_000),
    });
    const d10000 = computeWeeklyOdDemand({
      origin: wst,
      destination: ind,
      distanceMeters: asDistanceMeters(10_000_000),
    });
    expect(d1000 > d4000).toBe(true);
    expect(d4000 > d10000).toBe(true);
  });

  it('conserves exact integer demand across 70/25/5 segment split and 84 local-week anchors', () => {
    for (const total of [0n, 1n, 3n, 17n, 99n, 1_159n, 24_321n]) {
      const segs = splitDemandBySegment(total);
      expect(segs.leisure + segs.business + segs.premium).toBe(total);

      for (const seg of PASSENGER_SEGMENTS) {
        const anchors = splitSegmentInto84LocalAnchors(seg, segs[seg]);
        expect(anchors).toHaveLength(84);
        const sumAnchors = anchors.reduce((acc, v) => acc + v, 0n);
        expect(sumAnchors).toBe(segs[seg]);
      }
    }
  });

  it('truncates initial eligibility at initialEpoch = 0 across UTC-12..UTC+14 and generates cohorts exact-once across weeks', () => {
    expect(computeCohortBookingEpoch(200, 1440, 0)).toBe(0);
    expect(computeCohortBookingEpoch(10_500, 1440, 0)).toBe(0); // early Monday week 1 leisure -> epoch 0
    expect(computeCohortBookingEpoch(12_000, 1440, 0)).toBe(10_080); // Tuesday week 1 leisure -> epoch 10080

    // Only mark WST->ISL and ISL->WST reachable; all other pairs count into unreachableDemand
    const reachable = new Set<string>(['APT_WST:APT_ISL', 'APT_ISL:APT_WST', 'APT_DAT:APT_IND']);

    const seenCohortIds = new Set<string>();
    let watermark = asSimMinute(0);

    for (let week = 0; week < 4; week += 1) {
      const epoch = asSimMinute(week * MINUTES_PER_WEEK);
      const gen = generateCohortsForBookingEpoch({
        catalog,
        bookingEpochMinute: epoch,
        cohortGenerationWatermarkMinute: watermark,
        reachableOdPairKeys: reachable,
      });

      expect(gen.reachablePotentialDemand + gen.unreachableDemand).toBe(gen.totalPotentialDemand);
      expect(gen.unreachableDemand > 0n).toBe(true);
      expect(gen.cohorts.length).toBeGreaterThan(0);

      let sumInstantiated = 0n;
      for (const c of gen.cohorts) {
        expect(c.utcAnchorMinute >= 0).toBe(true);
        expect(c.minEligibleDepartureMinute >= epoch).toBe(true);
        expect(c.minEligibleDepartureMinute >= 0).toBe(true);
        expect(c.maxEligibleDepartureMinute >= c.minEligibleDepartureMinute).toBe(true);
        expect(seenCohortIds.has(c.id)).toBe(false);
        seenCohortIds.add(c.id);
        sumInstantiated += c.potentialTravelers;
      }
      expect(sumInstantiated).toBe(gen.reachablePotentialDemand);

      watermark = gen.nextWatermarkMinute;
    }

    // Re-generating an already-processed epoch below watermark must throw
    expect(() =>
      generateCohortsForBookingEpoch({
        catalog,
        bookingEpochMinute: asSimMinute(MINUTES_PER_WEEK),
        cohortGenerationWatermarkMinute: watermark,
        reachableOdPairKeys: reachable,
      }),
    ).toThrow(RangeError);
  });

  it('computes generalized cost reflecting aircraft speed differences, fare/time elasticities, and night-hour penalties', () => {
    const dist = asDistanceMeters(1_680_000); // 1,680 km => refFare = 5000 + 20160 = 25,160c; refDirect = 120 + 20 = 140m
    expect(computeReferenceFareCents(dist)).toBe(25_160n);
    expect(computeReferenceDirectMinutes(dist)).toBe(140);

    // Fast jet (130m elapsed) vs slow turboprop (210m elapsed) at identical daytime local hours (10:00 -> 12:10 / 13:30)
    const fastG = computeItineraryGeneralizedCost({
      segment: 'business',
      fareCents: 25_160n,
      directDistanceMeters: dist,
      elapsedMinutes: 130,
      departureMinute: asSimMinute(600), // 10:00 UTC
      arrivalMinute: asSimMinute(730),
      utcAnchorMinute: asSimMinute(600),
      originUtcOffsetMinutes: 0,
      destinationUtcOffsetMinutes: 0,
      stops: 0,
    });
    const slowG = computeItineraryGeneralizedCost({
      segment: 'business',
      fareCents: 25_160n,
      directDistanceMeters: dist,
      elapsedMinutes: 210,
      departureMinute: asSimMinute(600),
      arrivalMinute: asSimMinute(810),
      utcAnchorMinute: asSimMinute(600),
      originUtcOffsetMinutes: 0,
      destinationUtcOffsetMinutes: 0,
      stops: 0,
    });
    expect(fastG < slowG).toBe(true);

    // Inconvenient 02:00 local night departure has higher generalized cost than 10:00 daytime departure
    const nightG = computeItineraryGeneralizedCost({
      segment: 'business',
      fareCents: 25_160n,
      directDistanceMeters: dist,
      elapsedMinutes: 130,
      departureMinute: asSimMinute(120), // 02:00 UTC
      arrivalMinute: asSimMinute(250), // 04:10 UTC
      utcAnchorMinute: asSimMinute(120),
      originUtcOffsetMinutes: 0,
      destinationUtcOffsetMinutes: 0,
      stops: 0,
    });
    expect(nightG > fastG).toBe(true);
  });

  it('memoizes static catalog OD base demand by (catalogVersion, rulesVersion) and excludes zero-population pairs', () => {
    const t1 = getStaticCatalogOdDemandTable(catalog, RULES_VERSION);
    const t2 = getStaticCatalogOdDemandTable(catalog, RULES_VERSION);
    expect(t1).toBe(t2);

    // Distinct rulesVersion or catalogVersion produces a separate cache entry
    const tOtherRules = getStaticCatalogOdDemandTable(catalog, `${RULES_VERSION}-alt`);
    expect(tOtherRules !== t1).toBe(true);

    const bumpedCatalog = createCatalogIndex({ ...bundle, version: '1.0.1-m2a' });
    const tBumpedCatalog = getStaticCatalogOdDemandTable(bumpedCatalog, RULES_VERSION);
    expect(tBumpedCatalog !== t1).toBe(true);

    // Zero-population airport APT_ZERO is excluded from activePairs
    expect(t1.getPairBaseDemand(asAirportId('APT_WST'), asAirportId('APT_ZERO'))).toBeNull();
    const wstInd = t1.getPairBaseDemand(asAirportId('APT_WST'), asAirportId('APT_IND'));
    expect(wstInd !== null).toBe(true);
    if (wstInd) {
      expect(
        wstInd.segmentTotals.leisure +
          wstInd.segmentTotals.business +
          wstInd.segmentTotals.premium,
      ).toBe(wstInd.weeklyPotentialDemand);
    }
  });

  it('matches BigInt gravityDistanceDenominator to 0 ULP across Earth distances and matches exact epoch0 potential demand', () => {
    const sampleDistances = [
      0, 1, 2, 10, 999, 1_000, 1_001, 48_576, 524_288, 1_000_000, 1_048_576, 2_097_151,
      2_097_152, 4_194_304, 8_388_608, 12_345_678, 16_777_216, 20_015_087,
    ];
    for (let d = 1_500; d <= 20_000_000; d += 19_997) {
      sampleDistances.push(d);
    }
    for (const d of sampleDistances) {
      const fast = gravityDistanceDenominatorNum(d);
      const exact = Number(
        gravityDistanceDenominator(asDistanceMeters(d), DEFAULT_GRAVITY_ALPHA_COST),
      );
      expect(fast).toBe(exact);
    }

    // Verify precomputed epoch0TotalPotentialDemand === exhaustive slot-by-slot sum for epoch 0 and shifted week epochs.
    const staticTable = getStaticCatalogOdDemandTable(catalog, RULES_VERSION);
    const allPairKeys = new Set<string>();
    for (const a of catalog.sortedAirports) {
      for (const b of catalog.sortedAirports) {
        if (a.id !== b.id) {
          allPairKeys.add(`${a.id}:${b.id}`);
        }
      }
    }

    const genEpoch0 = generateCohortsForBookingEpoch({
      catalog,
      bookingEpochMinute: asSimMinute(0),
      cohortGenerationWatermarkMinute: asSimMinute(0),
      reachableOdPairKeys: allPairKeys,
      initialEpochMinute: asSimMinute(0),
    });
    expect(staticTable.epoch0TotalPotentialDemand).toBe(genEpoch0.reachablePotentialDemand);
    expect(staticTable.computeEpochTotalPotentialDemand(asSimMinute(0), asSimMinute(0))).toBe(
      genEpoch0.reachablePotentialDemand,
    );
    expect(genEpoch0.unreachableDemand).toBe(0n);

    // Shift-invariance check for week-aligned initialEpochMinute = 10080.
    const genShifted = generateCohortsForBookingEpoch({
      catalog,
      bookingEpochMinute: asSimMinute(10_080),
      cohortGenerationWatermarkMinute: asSimMinute(10_080),
      reachableOdPairKeys: allPairKeys,
      initialEpochMinute: asSimMinute(10_080),
    });
    expect(
      staticTable.computeEpochTotalPotentialDemand(asSimMinute(10_080), asSimMinute(10_080)),
    ).toBe(genShifted.reachablePotentialDemand);
    expect(genShifted.unreachableDemand).toBe(0n);

    // Non-week-aligned initialEpochMinute fallback path check.
    const genNonAligned = generateCohortsForBookingEpoch({
      catalog,
      bookingEpochMinute: asSimMinute(0),
      cohortGenerationWatermarkMinute: asSimMinute(0),
      reachableOdPairKeys: allPairKeys,
      initialEpochMinute: asSimMinute(123),
    });
    expect(staticTable.computeEpochTotalPotentialDemand(asSimMinute(0), asSimMinute(123))).toBe(
      genNonAligned.reachablePotentialDemand,
    );
    expect(genNonAligned.unreachableDemand).toBe(0n);
  });
});
