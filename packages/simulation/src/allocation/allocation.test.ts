import { describe, expect, it } from 'vitest';
import {
  CatalogBundleSchema,
  COST_SCALE,
  MINUTES_PER_WEEK,
  WEIGHT_SCALE,
  asAircraftTypeId,
  asAirlineId,
  asAirportId,
  asBatchId,
  asCatalogId,
  asCohortId,
  asCommandId,
  asCostFixed,
  asDistanceMeters,
  asOccurrenceId,
  asRevisionId,
  asRotationId,
  asServiceId,
  asSimMinute,
  asThroughServiceId,
  asWeightFixed,
  asWorldId,
  type CommandBatch,
  type CommandEnvelope,
} from '@airline-tycoon/shared';
import {
  CALIBRATION_MU_AIRLINE_45_PARAMS,
  DEFAULT_NESTED_LOGIT_PARAMS,
  FLAT_MNL_NESTED_LOGIT_PARAMS,
  allocateBookingEpoch,
  allocateCohortDemandRounds,
  applyCommandBatch,
  computeConditionalRetentionWeight,
  computeWorldStateHash,
  createCatalogIndex,
  createInitialWorldState,
  evaluateNestedLogit,
  prorateItineraryRevenueCents,
  type RecaptureAlternativeSpec,
  type WorldState,
} from '../index.js';

const WORLD_ID = asWorldId('world-m1c-alloc');
const CATALOG_ID = asCatalogId('cat-m1c-alloc');
const AIRLINE_A = asAirlineId('AIRLINE_A');
const AIRLINE_B = asAirlineId('AIRLINE_B');

describe('M1-C v0.3.2 mandatory 1,000-traveler recapture regression & Nested Logit limiting cases', () => {
  it('passes the 1,000-traveler recapture regression (881 baseline; adding 10-seat flight never reduces served trips; conditional retention yields exact 896)', () => {
    const occ1000 = asOccurrenceId('occ:f1000');
    const occ10 = asOccurrenceId('occ:f10');
    const cohortId = asCohortId('coh:regression:1000');

    const alt1000: RecaptureAlternativeSpec = {
      id: 'itin:1000',
      nestOwnerAirlineId: AIRLINE_A,
      generalizedCost: asCostFixed(1_500_000n), // G = 1.5
      legOccurrenceIds: [occ1000],
    };
    const alt10Exact: RecaptureAlternativeSpec = {
      id: 'itin:10',
      nestOwnerAirlineId: AIRLINE_A,
      generalizedCost: asCostFixed(1_500_000n), // G = 1.5
      legOccurrenceIds: [occ10],
    };
    const alt10NearTie: RecaptureAlternativeSpec = {
      id: 'itin:10-near',
      nestOwnerAirlineId: AIRLINE_A,
      generalizedCost: asCostFixed(1_501_000n), // G = 1.501 (forces Round 2 spill & conditional retention)
      legOccurrenceIds: [occ10],
    };

    // 1. Baseline: single 1,000-seat flight at G = 1.5 => exact 881 flyers!
    const baseline = allocateCohortDemandRounds({
      cohorts: [
        {
          cohortId,
          potentialDemand: 1_000n,
          enumerateCandidates: (rem) => ((rem.get(occ1000) ?? 0) > 0 ? [alt1000] : []),
        },
      ],
      initialLegCapacities: new Map([[occ1000, 1_000]]),
      seed: 'v032-recapture-seed',
      bookingEpochMinute: asSimMinute(0),
      nestedLogitParams: CALIBRATION_MU_AIRLINE_45_PARAMS, // lambda=2, G0=2.5, muFly=0.50, muAirline=0.45
    });
    expect(baseline.totals.booked).toBe(881n);
    expect(baseline.totals.initialOutside).toBe(119n);
    expect(baseline.totals.recaptureAbandonment).toBe(0n);
    expect(baseline.totals.capacityUnserved).toBe(0n);

    // 2. Adding identical 10-seat flight at G = 1.5 with pure conditional retention (no equal-cost capacity split):
    // Round 1 splits 910 => 455 + 455 (445 spills from 10-seat flight); Round 2 retains 431 => exact 896 flyers!
    const pureConditionalRetention = allocateCohortDemandRounds({
      cohorts: [
        {
          cohortId,
          potentialDemand: 1_000n,
          enumerateCandidates: (rem) => {
            const list: RecaptureAlternativeSpec[] = [];
            if ((rem.get(occ1000) ?? 0) > 0) list.push(alt1000);
            if ((rem.get(occ10) ?? 0) > 0) list.push(alt10Exact);
            return list;
          },
        },
      ],
      initialLegCapacities: new Map([
        [occ1000, 1_000],
        [occ10, 10],
      ]),
      seed: 'v032-recapture-seed',
      bookingEpochMinute: asSimMinute(0),
      nestedLogitParams: CALIBRATION_MU_AIRLINE_45_PARAMS,
      enableEqualCostCapacitySplit: false,
    });
    expect(pureConditionalRetention.totals.booked).toBe(896n);
    expect(pureConditionalRetention.totals.booked >= baseline.totals.booked).toBe(true);
    expect(pureConditionalRetention.totals.initialOutside).toBe(90n);
    expect(pureConditionalRetention.totals.recaptureAbandonment).toBe(14n);
    expect(pureConditionalRetention.totals.capacityUnserved).toBe(0n);

    // 3. Default authoritative mode with near-identical G = 1.501 (Round 1 -> Round 2 conditional retention) => exact 896 flyers!
    const nearTieDefault = allocateCohortDemandRounds({
      cohorts: [
        {
          cohortId,
          potentialDemand: 1_000n,
          enumerateCandidates: (rem) => {
            const list: RecaptureAlternativeSpec[] = [];
            if ((rem.get(occ1000) ?? 0) > 0) list.push(alt1000);
            if ((rem.get(occ10) ?? 0) > 0) list.push(alt10NearTie);
            return list;
          },
        },
      ],
      initialLegCapacities: new Map([
        [occ1000, 1_000],
        [occ10, 10],
      ]),
      seed: 'v032-recapture-seed',
      bookingEpochMinute: asSimMinute(0),
      nestedLogitParams: CALIBRATION_MU_AIRLINE_45_PARAMS,
    });
    expect(nearTieDefault.totals.booked).toBe(896n);
    expect(nearTieDefault.totals.booked >= baseline.totals.booked).toBe(true);

    // 4. Default authoritative mode with exact equal G = 1.5 (capacity-stage tie split 1000:10) => 910 flyers (>= 881)!
    const exactEqualDefault = allocateCohortDemandRounds({
      cohorts: [
        {
          cohortId,
          potentialDemand: 1_000n,
          enumerateCandidates: (rem) => {
            const list: RecaptureAlternativeSpec[] = [];
            if ((rem.get(occ1000) ?? 0) > 0) list.push(alt1000);
            if ((rem.get(occ10) ?? 0) > 0) list.push(alt10Exact);
            return list;
          },
        },
      ],
      initialLegCapacities: new Map([
        [occ1000, 1_000],
        [occ10, 10],
      ]),
      seed: 'v032-recapture-seed',
      bookingEpochMinute: asSimMinute(0),
      nestedLogitParams: CALIBRATION_MU_AIRLINE_45_PARAMS,
    });
    expect(exactEqualDefault.totals.booked).toBe(910n);
    expect(exactEqualDefault.totals.booked >= baseline.totals.booked).toBe(true);
  });

  it('matches flat Multinomial Logit at muAirline = muFly = 1.0 regardless of nest grouping, and handles empty/zero/5-round residual', () => {
    const g1 = asCostFixed(1_400_000n);
    const g2 = asCostFixed(1_800_000n);
    const g3 = asCostFixed(2_200_000n);

    // Same 3 costs grouped under 1 airline vs 3 distinct airlines at muAirline = muFly = 1.0
    const singleNest = evaluateNestedLogit(
      [
        { id: 'p1', nestOwnerAirlineId: AIRLINE_A, generalizedCost: g1 },
        { id: 'p2', nestOwnerAirlineId: AIRLINE_A, generalizedCost: g2 },
        { id: 'p3', nestOwnerAirlineId: AIRLINE_A, generalizedCost: g3 },
      ],
      FLAT_MNL_NESTED_LOGIT_PARAMS,
    );
    const separateNests = evaluateNestedLogit(
      [
        { id: 'p1', nestOwnerAirlineId: AIRLINE_A, generalizedCost: g1 },
        { id: 'p2', nestOwnerAirlineId: AIRLINE_B, generalizedCost: g2 },
        { id: 'p3', nestOwnerAirlineId: asAirlineId('AIRLINE_C'), generalizedCost: g3 },
      ],
      FLAT_MNL_NESTED_LOGIT_PARAMS,
    );

    expect(Math.abs(Number(singleNest.flyProbability - separateNests.flyProbability))).toBeLessThanOrEqual(5);

    // Compare against offline Math.exp MNL formula
    const u0 = Math.exp(-2 * 2.5);
    const u1 = Math.exp(-2 * 1.4);
    const u2 = Math.exp(-2 * 1.8);
    const u3 = Math.exp(-2 * 2.2);
    const refFly = (u1 + u2 + u3) / (u0 + u1 + u2 + u3);
    expect(Math.abs(Number(singleNest.flyProbability) / WEIGHT_SCALE - refFly)).toBeLessThan(1e-6);

    // Empty set => F = 0, outside = 100%, and Fprev=0 with positive spill throws invariant error
    const emptyNl = evaluateNestedLogit([]);
    expect(emptyNl.flyProbability).toBe(0n);
    expect(emptyNl.outsideProbability).toBe(BigInt(WEIGHT_SCALE));
    expect(() =>
      computeConditionalRetentionWeight(asWeightFixed(500_000_000_000n), asWeightFixed(0n), 10n),
    ).toThrow(/Recapture invariant violation/);

    // Extreme cost saturation (G = 30.0 => F = 0 => 100% initialOutside) + 5-round residual exhaustion
    const sixLegs = Array.from({ length: 6 }, (_, i) => asOccurrenceId(`occ:tiny:${String(i)}`));
    const sixAlts: RecaptureAlternativeSpec[] = sixLegs.map((occId, i) => ({
      id: `itin:tiny:${String(i)}`,
      nestOwnerAirlineId: AIRLINE_A,
      generalizedCost: asCostFixed(1_500_000n + BigInt(i) * 10_000n), // distinct G_p so all 5 rounds spill progressively
      legOccurrenceIds: [occId],
    }));

    // Give 5 tiny flights 5 seats each and 6th flight 500 seats, or 6 tiny flights of 5 seats each (total 30 seats < 1000 demand)
    const fiveRoundResidual = allocateCohortDemandRounds({
      cohorts: [
        {
          cohortId: asCohortId('coh:zero-prob'),
          potentialDemand: 200n,
          enumerateCandidates: () => [
            {
              id: 'itin:saturated',
              nestOwnerAirlineId: AIRLINE_A,
              generalizedCost: asCostFixed(30_000_000n),
              legOccurrenceIds: [sixLegs[0] ?? asOccurrenceId('occ:tiny:0')],
            },
          ],
        },
        {
          cohortId: asCohortId('coh:5round'),
          potentialDemand: 1_000n,
          enumerateCandidates: (rem) =>
            sixAlts.filter((a) => a.legOccurrenceIds.every((id) => (rem.get(id) ?? 0) > 0)),
        },
      ],
      initialLegCapacities: new Map(sixLegs.map((id) => [id, 5])),
      seed: '5-round-seed',
      bookingEpochMinute: asSimMinute(0),
    });

    expect(fiveRoundResidual.roundsExecuted).toBeLessThanOrEqual(5);
    expect(fiveRoundResidual.totals.booked).toBeLessThanOrEqual(30n);
    expect(fiveRoundResidual.totals.capacityUnserved > 0n).toBe(true);
    expect(
      fiveRoundResidual.totals.initialOutside +
        fiveRoundResidual.totals.recaptureAbandonment +
        fiveRoundResidual.totals.capacityUnserved +
        fiveRoundResidual.totals.booked,
    ).toBe(1_200n);
  });

  it('compares wingtip-clone (08:00+08:05) vs spaced departures (08:00+17:30) vs equal-capacity upgauging (1x200) at muAirline .20 and .45 across profit, market share, and served demand', () => {
    // Two cohorts on the same day: morning 08:00 (480) and late afternoon 17:30 (1050), 180 business travelers each.
    // Rival AIRLINE_B operates symmetric 100-seat morning (09:00 = 540) and evening (18:30 = 1110) flights so market share is measured competitively across the full day.
    // Base non-displacement cost = 1.40; business gamma = 0.60 per 240m => 0.0025 per minute of displacement.
    // Fare = $220 (22,000c); 100-seat flight operating cost = $11,500 (1,150,000c); 200-seat upgauged flight cost = $18,500 (1,850,000c, lower per-seat cost).
    const ticketFareCents = 22_000n;
    const costAtDisp = (depMin: number, anchorMin: number) =>
      asCostFixed(1_400_000n + BigInt(Math.round((Math.abs(depMin - anchorMin) * 600_000) / 240)));

    const runScenario = (
      airlineAFlights: readonly {
        readonly id: string;
        readonly depMin: number;
        readonly cap: number;
        readonly flightOpCostCents: bigint;
      }[],
      params: typeof DEFAULT_NESTED_LOGIT_PARAMS,
    ) => {
      const rivalFlights = [
        { id: 'b_0900', airlineId: AIRLINE_B, depMin: 540, cap: 100 },
        { id: 'b_1830', airlineId: AIRLINE_B, depMin: 1110, cap: 100 },
      ];
      const allFlights = [
        ...airlineAFlights.map((f) => ({ ...f, airlineId: AIRLINE_A })),
        ...rivalFlights,
      ];
      const capMap = new Map(allFlights.map((f) => [asOccurrenceId(`occ:${f.id}`), f.cap]));
      const cohorts = [
        { id: 'coh:morning', anchor: 480, maxDisp: 360 },
        { id: 'coh:evening', anchor: 1050, maxDisp: 360 },
      ].map((c) => ({
        cohortId: asCohortId(c.id),
        potentialDemand: 180n,
        enumerateCandidates: (rem: ReadonlyMap<ReturnType<typeof asOccurrenceId>, number>) =>
          allFlights
            .filter(
              (f) =>
                Math.abs(f.depMin - c.anchor) <= c.maxDisp &&
                (rem.get(asOccurrenceId(`occ:${f.id}`)) ?? 0) > 0,
            )
            .map(
              (f): RecaptureAlternativeSpec => ({
                id: `itin:${f.id}`,
                nestOwnerAirlineId: f.airlineId,
                generalizedCost: costAtDisp(f.depMin, c.anchor),
                legOccurrenceIds: [asOccurrenceId(`occ:${f.id}`)],
              }),
            ),
      }));

      const res = allocateCohortDemandRounds({
        cohorts,
        initialLegCapacities: capMap,
        seed: 'spacing-comparison',
        bookingEpochMinute: asSimMinute(0),
        nestedLogitParams: params,
      });

      const airlineAPax = res.reservations
        .filter((r) => r.alternative.nestOwnerAirlineId === AIRLINE_A)
        .reduce((acc, r) => acc + BigInt(r.passengerCount), 0n);
      const totalServed = res.totals.booked;
      const marketShareBps =
        totalServed > 0n ? Number((airlineAPax * 10_000n) / totalServed) : 0;
      const totalOpCostCents = airlineAFlights.reduce((acc, f) => acc + f.flightOpCostCents, 0n);
      const profitCents = airlineAPax * ticketFareCents - totalOpCostCents;

      return {
        servedDemand: totalServed,
        airlineAPax,
        marketShareBps,
        profitCents,
      };
    };

    const upgauge20 = runScenario(
      [{ id: 'u200', depMin: 480, cap: 200, flightOpCostCents: 1_850_000n }],
      DEFAULT_NESTED_LOGIT_PARAMS,
    );
    const wingtip20 = runScenario(
      [
        { id: 'w1', depMin: 480, cap: 100, flightOpCostCents: 1_150_000n },
        { id: 'w2', depMin: 485, cap: 100, flightOpCostCents: 1_150_000n },
      ],
      DEFAULT_NESTED_LOGIT_PARAMS,
    );
    const spaced20 = runScenario(
      [
        { id: 's1', depMin: 480, cap: 100, flightOpCostCents: 1_150_000n },
        { id: 's2', depMin: 1050, cap: 100, flightOpCostCents: 1_150_000n },
      ],
      DEFAULT_NESTED_LOGIT_PARAMS,
    );

    const upgauge45 = runScenario(
      [{ id: 'u200', depMin: 480, cap: 200, flightOpCostCents: 1_850_000n }],
      CALIBRATION_MU_AIRLINE_45_PARAMS,
    );
    const wingtip45 = runScenario(
      [
        { id: 'w1', depMin: 480, cap: 100, flightOpCostCents: 1_150_000n },
        { id: 'w2', depMin: 485, cap: 100, flightOpCostCents: 1_150_000n },
      ],
      CALIBRATION_MU_AIRLINE_45_PARAMS,
    );
    const spaced45 = runScenario(
      [
        { id: 's1', depMin: 480, cap: 100, flightOpCostCents: 1_150_000n },
        { id: 's2', depMin: 1050, cap: 100, flightOpCostCents: 1_150_000n },
      ],
      CALIBRATION_MU_AIRLINE_45_PARAMS,
    );

    for (const [upgauge, wingtip, spaced] of [
      [upgauge20, wingtip20, spaced20],
      [upgauge45, wingtip45, spaced45],
    ] as const) {
      // Spaced departures (08:00 + 17:30) beat wingtip-clone and single-time upgauging on served demand, market share, and profit!
      expect(spaced.servedDemand > wingtip.servedDemand).toBe(true);
      expect(spaced.servedDemand > upgauge.servedDemand).toBe(true);
      expect(spaced.marketShareBps).toBeGreaterThan(wingtip.marketShareBps);
      expect(spaced.marketShareBps).toBeGreaterThan(upgauge.marketShareBps);
      expect(spaced.profitCents > wingtip.profitCents).toBe(true);
      expect(spaced.profitCents > upgauge.profitCents).toBe(true);
    }

    // At gameplay default muAirline=0.20, equal-capacity upgauging (1x200 at 08:00) beats wingtip-cloning (2x100 at 08:00+08:05) on profit!
    expect(upgauge20.profitCents > wingtip20.profitCents).toBe(true);

    // Stronger within-airline nesting (muAirline=0.20) suppresses wingtip-clone share & passenger inflation over 1x200 upgauging relative to muAirline=0.45!
    const cloneShareGain20 = wingtip20.marketShareBps - upgauge20.marketShareBps;
    const cloneShareGain45 = wingtip45.marketShareBps - upgauge45.marketShareBps;
    expect(cloneShareGain20).toBeLessThan(cloneShareGain45);
    expect(wingtip20.airlineAPax - upgauge20.airlineAPax < wingtip45.airlineAPax - upgauge45.airlineAPax).toBe(
      true,
    );

    // Verify duplicate-clone logsum inflation is strictly smaller at muAirline=0.20 than at muAirline=0.45:
    const nlClone20 = evaluateNestedLogit(
      [
        { id: 'c1', nestOwnerAirlineId: AIRLINE_A, generalizedCost: asCostFixed(1_400_000n) },
        { id: 'c2', nestOwnerAirlineId: AIRLINE_A, generalizedCost: asCostFixed(1_412_500n) },
      ],
      DEFAULT_NESTED_LOGIT_PARAMS,
    );
    const nlClone45 = evaluateNestedLogit(
      [
        { id: 'c1', nestOwnerAirlineId: AIRLINE_A, generalizedCost: asCostFixed(1_400_000n) },
        { id: 'c2', nestOwnerAirlineId: AIRLINE_A, generalizedCost: asCostFixed(1_412_500n) },
      ],
      CALIBRATION_MU_AIRLINE_45_PARAMS,
    );
    const gain20 = 1_400_000 - Number(nlClone20.inclusiveFlyCostC ?? 1_400_000n) / 1;
    const gain45 = 1_400_000 - Number(nlClone45.inclusiveFlyCostC ?? 1_400_000n) / 1;
    expect(gain20 / COST_SCALE).toBeLessThan(gain45 / COST_SCALE);
  });
});

describe('M1-C WorldState booking epochs, shared through/local seats, revenue proration, and early-Monday freezing', () => {
  const bundle = CatalogBundleSchema.parse({
    catalogId: CATALOG_ID,
    version: '1.0.0-m1c-world',
    provenance: 'synthetic-m1c-world',
    licenseId: 'PROJECT-SYNTHETIC',
    airports: [
      {
        id: 'APT_WST',
        iataCode: 'WST',
        icaoCode: 'KWST',
        name: 'Westgate',
        city: 'Westgate',
        country: 'Pacifica',
        region: 'NA',
        latitudeMicrodeg: 37_621_313,
        longitudeMicrodeg: -122_378_955,
        elevationMeters: 4,
        populationCatchment: 5_000_000,
        incomeIndexBps: 12_500,
        tourismIndexBps: 11_500,
        runwayCount: 3,
        longestRunwayMeters: 3600,
        runwayEfficiencyBps: 8500,
        capacityProvenance: 'published',
        capacitySourceVersion: 'v1',
        movementsPerHour: 96,
        movementsPer15Minutes: 30,
        departureFeeCents: 120_000,
        arrivalFeeCents: 120_000,
        utcOffsetMinutes: -480,
      },
      {
        id: 'APT_CEN',
        iataCode: 'CEN',
        icaoCode: 'KCEN',
        name: 'Centralia',
        city: 'Centralia',
        country: 'Pacifica',
        region: 'NA',
        latitudeMicrodeg: 39_856_096,
        longitudeMicrodeg: -104_673_737,
        elevationMeters: 1600,
        populationCatchment: 3_600_000,
        incomeIndexBps: 11_500,
        tourismIndexBps: 10_500,
        runwayCount: 2,
        longestRunwayMeters: 3500,
        runwayEfficiencyBps: 8500,
        capacityProvenance: 'estimated',
        capacitySourceVersion: 'v1',
        movementsPerHour: 68,
        movementsPer15Minutes: 23,
        departureFeeCents: 95_000,
        arrivalFeeCents: 95_000,
        utcOffsetMinutes: -420,
      },
      {
        id: 'APT_EST',
        iataCode: 'EST',
        icaoCode: 'KEST',
        name: 'Eastport',
        city: 'Eastport',
        country: 'Atlantica',
        region: 'NA',
        latitudeMicrodeg: 40_641_311,
        longitudeMicrodeg: -73_778_139,
        elevationMeters: 4,
        populationCatchment: 7_500_000,
        incomeIndexBps: 13_000,
        tourismIndexBps: 12_000,
        runwayCount: 2,
        longestRunwayMeters: 3400,
        runwayEfficiencyBps: 8500,
        capacityProvenance: 'estimated',
        capacitySourceVersion: 'v1',
        movementsPerHour: 68,
        movementsPer15Minutes: 23,
        departureFeeCents: 130_000,
        arrivalFeeCents: 130_000,
        utcOffsetMinutes: -300,
      },
    ],
    aircraftTypes: [
      {
        id: 'AC_NB',
        modelCode: 'SYN-N150',
        manufacturer: 'AeroSynth',
        name: 'Narrowbody 150',
        economySeats: 150,
        rangeMeters: 6_000_000,
        cruiseKmh: 600,
        turnaroundMinutes: 40,
        fuelBurnKgPerKmMilli: 2500,
        fixedFuelKgMilli: 300_000,
        maintenanceCentsPerBlockHour: 180_000,
        crewCentsPerBlockHour: 130_000,
        purchasePriceCents: '3500000000',
        minRunwayLengthMeters: 2000,
      },
    ],
  });

  const catalog = createCatalogIndex(bundle, {
    'APT_WST:APT_CEN': asDistanceMeters(1_200_000), // 140m block
    'APT_CEN:APT_WST': asDistanceMeters(1_200_000),
    'APT_CEN:APT_EST': asDistanceMeters(1_800_000), // 200m block
    'APT_EST:APT_CEN': asDistanceMeters(1_800_000),
    'APT_WST:APT_EST': asDistanceMeters(2_800_000), // 300m block
    'APT_EST:APT_WST': asDistanceMeters(2_800_000),
  });

  function makeBatch(id: string, commands: CommandEnvelope['command'][]): CommandBatch {
    return {
      id: asBatchId(id),
      commands: commands.map((command, idx) => ({
        id: asCommandId(`${id}-c${String(idx)}`),
        worldId: WORLD_ID,
        airlineId: AIRLINE_A,
        expectedVersion: 0,
        command,
      })),
    };
  }

  it('prorates multi-leg revenue by standalone fares with exact integer distance fallback when standalone fares are zero', () => {
    const legA = asOccurrenceId('occ:legA');
    const legB = asOccurrenceId('occ:legB');

    // Weighted by standalone fares 18,000 : 22,000 on 7 passengers * 33,333c = 233,331c
    const byFare = prorateItineraryRevenueCents({
      totalFareCents: 33_333n,
      passengerCount: 7,
      legs: [
        { occurrenceId: legA, standaloneFareCents: 18_000n, distanceMeters: asDistanceMeters(1_200_000) },
        { occurrenceId: legB, standaloneFareCents: 22_000n, distanceMeters: asDistanceMeters(1_800_000) },
      ],
    });
    expect((byFare[0] ?? 0n) + (byFare[1] ?? 0n)).toBe(33_333n * 7n);

    // All-zero standalone fares => falls back to integer distanceMeters (1,200,000 : 1,800,000 = 2 : 3)
    const byDistance = prorateItineraryRevenueCents({
      totalFareCents: 25_000n,
      passengerCount: 3, // total 75,000c => 30,000c and 45,000c
      legs: [
        { occurrenceId: legA, standaloneFareCents: 0n, distanceMeters: asDistanceMeters(1_200_000) },
        { occurrenceId: legB, standaloneFareCents: 0n, distanceMeters: asDistanceMeters(1_800_000) },
      ],
    });
    expect(byDistance).toEqual([30_000n, 45_000n]);
  });

  it('conserves shared leg seats across through and local submarket bookings and freezes early-Monday Week W+1 flights across rolling epochs', () => {
    const initial: WorldState = createInitialWorldState({
      worldId: WORLD_ID,
      ownerId: 'player-1',
      name: 'M1-C Rolling World',
      seed: 'm1c-rolling-seed',
      catalogId: CATALOG_ID,
      catalogVersion: '1.0.0-m1c-world',
      airlines: [
        { id: AIRLINE_A, name: 'Pacific Through', isHuman: true, homeAirportId: asAirportId('APT_WST') },
      ],
    }).state;

    // Schedule an early-Monday rotation departing at UTC minute 540 (Monday 09:00 UTC = Monday 01:00 local WST,
    // so in Week 1 its departure is 10,080 + 540 = 10,620, reachable from Week 0 by leisure cohorts with 1440m displacement!)
    // plus a Thursday rotation departing at UTC minute 5,040.
    const setup = applyCommandBatch({
      state: initial,
      batch: makeBatch('b-m1c-setup', [
        { kind: 'BuyAircraft', ref: 'p1', typeId: asAircraftTypeId('AC_NB'), baseId: asAirportId('APT_WST') },
        {
          kind: 'UpsertService',
          serviceId: asServiceId('SVC_WC'),
          originId: asAirportId('APT_WST'),
          destinationId: asAirportId('APT_CEN'),
          fareCents: 16_000,
        },
        {
          kind: 'UpsertService',
          serviceId: asServiceId('SVC_CE'),
          originId: asAirportId('APT_CEN'),
          destinationId: asAirportId('APT_EST'),
          fareCents: 20_000,
        },
        {
          kind: 'UpsertService',
          serviceId: asServiceId('SVC_EW'),
          originId: asAirportId('APT_EST'),
          destinationId: asAirportId('APT_WST'),
          fareCents: 28_000,
        },
        {
          kind: 'UpsertThroughService',
          throughServiceId: asThroughServiceId('TS_WCE'),
          legServiceIds: [asServiceId('SVC_WC'), asServiceId('SVC_CE')],
          fareCents: 31_000,
        },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'p1' },
          revision: {
            revisionId: asRevisionId('REV_M1C'),
            effectiveFromMinute: 0,
            rotations: [
              {
                rotationId: asRotationId('ROT_MON'),
                aircraft: { batchRef: 'p1' },
                departureMinuteOfWeek: 540, // Monday 09:00 UTC
                legs: [
                  { legId: 'L1', serviceId: asServiceId('SVC_WC'), dwellAfterArrivalMinutes: 60 },
                  { legId: 'L2', serviceId: asServiceId('SVC_CE'), dwellAfterArrivalMinutes: 60 },
                  { legId: 'L3', serviceId: asServiceId('SVC_EW'), dwellAfterArrivalMinutes: 40 },
                ],
              },
              {
                rotationId: asRotationId('ROT_THU'),
                aircraft: { batchRef: 'p1' },
                departureMinuteOfWeek: 5_040, // Thursday 12:00 UTC
                legs: [
                  { legId: 'L1', serviceId: asServiceId('SVC_WC'), dwellAfterArrivalMinutes: 60 },
                  { legId: 'L2', serviceId: asServiceId('SVC_CE'), dwellAfterArrivalMinutes: 60 },
                  { legId: 'L3', serviceId: asServiceId('SVC_EW'), dwellAfterArrivalMinutes: 40 },
                ],
              },
            ],
          },
        },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(setup.ok).toBe(true);
    if (!setup.ok) return;

    // Epoch 0 allocation
    const epoch0 = allocateBookingEpoch({
      state: setup.state,
      catalog,
      bookingEpochMinute: asSimMinute(0),
    });

    const t0 = epoch0.summary.totals;
    expect(
      t0.unreachable + t0.initialOutside + t0.recaptureAbandonment + t0.capacityUnserved + t0.booked,
    ).toBe(t0.potentialDemand);
    expect(t0.booked > 0n).toBe(true);
    // Unserved pairs CEN->WST and EST->CEN have no services => unreachable > 0!
    expect(t0.unreachable > 0n).toBe(true);
    expect(epoch0.state.cohortGenerationWatermarkMinute).toBe(MINUTES_PER_WEEK);

    // Verify both through bookings (2 legs) and local nonstop bookings (1 leg) exist and conserve revenue
    const hasThroughBooking = epoch0.newBookings.some((b) => b.itinerary.legOccurrenceIds.length === 2);
    const hasLocalBooking = epoch0.newBookings.some((b) => b.itinerary.legOccurrenceIds.length === 1);
    expect(hasThroughBooking).toBe(true);
    expect(hasLocalBooking).toBe(true);

    // Check early-Monday Week 1 occurrence (dep 10,620) was frozen during Week 0 booking!
    const earlyMonWeek1 = Object.values(epoch0.state.occurrences).filter(
      (occ) => occ.absoluteRotationStartWeek === 1 && occ.rotationId === 'ROT_MON',
    );
    expect(earlyMonWeek1.length).toBe(3);
    expect(earlyMonWeek1.every((occ) => occ.frozen)).toBe(true);
    expect(earlyMonWeek1.some((occ) => occ.reservedSeats > 0)).toBe(true);

    // Re-running epoch 0 is rejected by cohortGenerationWatermarkMinute
    expect(() =>
      allocateBookingEpoch({
        state: epoch0.state,
        catalog,
        bookingEpochMinute: asSimMinute(0),
      }),
    ).toThrow(RangeError);

    // Epoch 1 (minute 10,080) allocation
    const epoch1 = allocateBookingEpoch({
      state: epoch0.state,
      catalog,
      bookingEpochMinute: asSimMinute(MINUTES_PER_WEEK),
    });
    const t1 = epoch1.summary.totals;
    expect(
      t1.unreachable + t1.initialOutside + t1.recaptureAbandonment + t1.capacityUnserved + t1.booked,
    ).toBe(t1.potentialDemand);

    // Zero duplicate CohortIds across Epoch 0 and Epoch 1 manifests!
    const epoch0Cohorts = new Set(epoch0.newBookings.map((b) => b.cohortId));
    for (const b of epoch1.newBookings) {
      expect(epoch0Cohorts.has(b.cohortId)).toBe(false);
    }

    // Verify exact physical seat conservation and locked revenue conservation across ALL manifests & occurrences!
    const seatSumByOcc = new Map<string, number>();
    for (const manifest of Object.values(epoch1.state.bookings)) {
      const sumRev = manifest.legRevenueCents.reduce((a, v) => a + v, 0n);
      expect(sumRev).toBe(manifest.itinerary.totalFareCents * BigInt(manifest.passengerCount));
      for (const occId of manifest.itinerary.legOccurrenceIds) {
        seatSumByOcc.set(occId, (seatSumByOcc.get(occId) ?? 0) + manifest.passengerCount);
      }
    }

    for (const occ of Object.values(epoch1.state.occurrences)) {
      expect(occ.reservedSeats >= 0 && occ.reservedSeats <= occ.capacity).toBe(true);
      expect(occ.reservedSeats).toBe(seatSumByOcc.get(occ.id) ?? 0);
    }

    // Canonical WorldState hash succeeds cleanly with BookingManifestStates persisted
    expect(computeWorldStateHash(epoch1.state)).toMatch(/^[a-f0-9]{64}$/);
  });
});
