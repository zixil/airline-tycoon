import { describe, expect, it } from 'vitest';
import {
  CatalogBundleSchema,
  asAircraftTypeId,
  asAirlineId,
  asAirportId,
  asBatchId,
  asCatalogId,
  asCommandId,
  asOfferId,
  asPartnershipId,
  asRevisionId,
  asRotationId,
  asServiceId,
  asSimMinute,
  asWorldId,
  type CatalogBundle,
  type CommandBatch,
} from '@airline-tycoon/shared';
import {
  CALIBRATION_MU_AIRLINE_45_PARAMS,
  DEFAULT_NESTED_LOGIT_PARAMS,
  allocateBookingEpoch,
  applyCommandBatch,
  computeLegBlockMinutes,
  computeReferenceFareCents,
  createCatalogIndex,
  createInitialWorldState,
  type PassengerSegment,
} from './index.js';

const AIRLINE_NS = asAirlineId('AIRLINE_NS');
const AIRLINE_SA = asAirlineId('AIRLINE_SA');
const AIRLINE_PA = asAirlineId('AIRLINE_PA');
const AIRLINE_PB = asAirlineId('AIRLINE_PB');
const AIRLINE_ST1 = asAirlineId('AIRLINE_ST1');
const AIRLINE_ST2 = asAirlineId('AIRLINE_ST2');

const ORG = asAirportId('ORG');
const HUB = asAirportId('HUB');
const DST = asAirportId('DST');
const HUGE_JET = asAircraftTypeId('CAL_JET');

function buildCalibrationCatalog(): CatalogBundle {
  return CatalogBundleSchema.parse({
    catalogId: asCatalogId('cat-m4-calibration-v1'),
    version: '1.0.0',
    provenance: 'synthetic-m4b-calibration-fixture',
    licenseId: 'PROJECT-SYNTHETIC-M4B',
    airports: [
      {
        id: ORG,
        iataCode: 'ORG',
        icaoCode: 'KORG',
        name: 'Origin Metro',
        city: 'Origin City',
        country: 'Calibrationia',
        region: 'NA',
        latitudeMicrodeg: 40_000_000,
        longitudeMicrodeg: -75_000_000,
        elevationMeters: 20,
        populationCatchment: 26_000_000,
        incomeIndexBps: 18_000,
        tourismIndexBps: 11_000,
        runwayCount: 4,
        longestRunwayMeters: 4_000,
        runwayEfficiencyBps: 8_500,
        capacityProvenance: 'published',
        capacitySourceVersion: 'm4b-cal-v1',
        movementsPerHour: 120,
        movementsPer15Minutes: 40,
        departureFeeCents: 15_000,
        arrivalFeeCents: 15_000,
        utcOffsetMinutes: 0,
      },
      {
        id: HUB,
        iataCode: 'HUB',
        icaoCode: 'KHUB',
        name: 'Midpoint Hub',
        city: 'Hub City',
        country: 'Calibrationia',
        region: 'NA',
        latitudeMicrodeg: 40_400_000,
        longitudeMicrodeg: -88_000_000,
        elevationMeters: 150,
        populationCatchment: 4_000_000,
        incomeIndexBps: 12_000,
        tourismIndexBps: 9_500,
        runwayCount: 4,
        longestRunwayMeters: 4_000,
        runwayEfficiencyBps: 8_500,
        capacityProvenance: 'published',
        capacitySourceVersion: 'm4b-cal-v1',
        movementsPerHour: 120,
        movementsPer15Minutes: 40,
        departureFeeCents: 12_000,
        arrivalFeeCents: 12_000,
        utcOffsetMinutes: 0,
      },
      {
        id: DST,
        iataCode: 'DST',
        icaoCode: 'KDST',
        name: 'Destination Metro',
        city: 'Destination City',
        country: 'Calibrationia',
        region: 'NA',
        latitudeMicrodeg: 40_000_000,
        longitudeMicrodeg: -101_000_000,
        elevationMeters: 40,
        populationCatchment: 26_000_000,
        incomeIndexBps: 18_000,
        tourismIndexBps: 11_500,
        runwayCount: 4,
        longestRunwayMeters: 4_000,
        runwayEfficiencyBps: 8_500,
        capacityProvenance: 'published',
        capacitySourceVersion: 'm4b-cal-v1',
        movementsPerHour: 120,
        movementsPer15Minutes: 40,
        departureFeeCents: 15_000,
        arrivalFeeCents: 15_000,
        utcOffsetMinutes: 0,
      },
    ],
    aircraftTypes: [
      {
        id: HUGE_JET,
        modelCode: 'CAL-850',
        manufacturer: 'Calibration',
        name: 'CalJet-850',
        economySeats: 850,
        rangeMeters: 10_000_000,
        cruiseKmh: 840,
        turnaroundMinutes: 45,
        fuelBurnKgPerKmMilli: 4_000,
        fixedFuelKgMilli: 1_000_000,
        maintenanceCentsPerBlockHour: 80_000,
        crewCentsPerBlockHour: 100_000,
        purchasePriceCents: '500000000',
        minRunwayLengthMeters: 2_000,
      },
    ],
  });
}

function makeDailyRoundTripBatch(params: {
  readonly batchId: string;
  readonly airlineId: ReturnType<typeof asAirlineId>;
  readonly baseId: ReturnType<typeof asAirportId>;
  readonly remoteId: ReturnType<typeof asAirportId>;
  readonly ref: string;
  readonly outSvcId: string;
  readonly retSvcId: string;
  readonly fareCents: number;
  readonly depMinuteOfDay: number;
  readonly dwellAtRemote: number;
  readonly aircraftCount?: number;
  readonly wavesPerDay?: 1 | 2;
}): CommandBatch {
  const worldId = asWorldId('w-m4-cal');
  const outSvc = asServiceId(params.outSvcId);
  const retSvc = asServiceId(params.retSvcId);
  const aircraftCount = params.aircraftCount ?? 1;
  const wavesPerDay = params.wavesPerDay ?? 2;
  const commands: CommandBatch['commands'][number][] = [
    {
      id: asCommandId(`${params.batchId}-svc1`),
      worldId,
      airlineId: params.airlineId,
      expectedVersion: 0,
      command: {
        kind: 'UpsertService',
        serviceId: outSvc,
        originId: params.baseId,
        destinationId: params.remoteId,
        fareCents: params.fareCents,
      },
    },
    {
      id: asCommandId(`${params.batchId}-svc2`),
      worldId,
      airlineId: params.airlineId,
      expectedVersion: 0,
      command: {
        kind: 'UpsertService',
        serviceId: retSvc,
        originId: params.remoteId,
        destinationId: params.baseId,
        fareCents: params.fareCents,
      },
    },
  ];

  for (let acIdx = 0; acIdx < aircraftCount; acIdx += 1) {
    const ref = aircraftCount === 1 ? params.ref : `${params.ref}-${String(acIdx + 1)}`;
    const rotations = [0, 1, 2, 3, 4, 5, 6].flatMap((day) => {
      const am = {
        rotationId: asRotationId(`rot-${ref}-d${String(day)}-am`),
        aircraft: { batchRef: ref },
        departureMinuteOfWeek: day * 1440 + params.depMinuteOfDay,
        legs: [
          { legId: 'l1', serviceId: outSvc, dwellAfterArrivalMinutes: params.dwellAtRemote },
          { legId: 'l2', serviceId: retSvc, dwellAfterArrivalMinutes: 45 },
        ],
      };
      if (wavesPerDay === 1) {
        return [am];
      }
      return [
        am,
        {
          rotationId: asRotationId(`rot-${ref}-d${String(day)}-pm`),
          aircraft: { batchRef: ref },
          departureMinuteOfWeek: (day * 1440 + params.depMinuteOfDay + 480) % 10080,
          legs: [
            { legId: 'l1', serviceId: outSvc, dwellAfterArrivalMinutes: params.dwellAtRemote },
            { legId: 'l2', serviceId: retSvc, dwellAfterArrivalMinutes: 45 },
          ],
        },
      ];
    });
    commands.push(
      {
        id: asCommandId(`${params.batchId}-buy-${String(acIdx + 1)}`),
        worldId,
        airlineId: params.airlineId,
        expectedVersion: 0,
        command: { kind: 'BuyAircraft', ref, typeId: HUGE_JET, baseId: params.baseId },
      },
      {
        id: asCommandId(`${params.batchId}-sched-${String(acIdx + 1)}`),
        worldId,
        airlineId: params.airlineId,
        expectedVersion: 0,
        command: {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: ref },
          revision: {
            revisionId: asRevisionId(`rev-${ref}`),
            effectiveFromMinute: 0,
            rotations,
          },
        },
      },
    );
  }

  return {
    id: asBatchId(params.batchId),
    commands,
  };
}

describe('Milestone 4, Increment B — Segment & Connection Calibration Suite', () => {
  const bundle = buildCalibrationCatalog();
  const catalog = createCatalogIndex(bundle);
  const directDistM = catalog.getPairDistanceMeters(ORG, DST);
  const leg1DistM = catalog.getPairDistanceMeters(ORG, HUB);
  const refFareCents = Number(computeReferenceFareCents(directDistM));
  const leg1BlockMin = computeLegBlockMinutes(leg1DistM, 840);
  const onlyOdKeys = new Set<string>([`${ORG}:${DST}`]);

  it('exhibits strictly ordered price elasticity across -20%, baseline, +20%, and +50% fares (leisure > business > premium)', () => {
    const multipliers = [0.8, 1.0, 1.2, 1.5] as const;
    const bookedByMult: Record<number, Record<PassengerSegment, number>> = {};

    for (const mult of multipliers) {
      const init = createInitialWorldState({
        worldId: asWorldId('w-m4-cal'),
        ownerId: 'owner',
        name: 'Calibration Price',
        seed: 'm4b-cal-price-seed',
        catalogId: bundle.catalogId,
        catalogVersion: bundle.version,
        airlines: [
          { id: AIRLINE_NS, name: 'Nonstop Cal', homeAirportId: ORG, isHuman: true },
        ],
      }).state;

      const fareCents = Math.round(refFareCents * mult);
      const setup = applyCommandBatch({
        state: init,
        batch: makeDailyRoundTripBatch({
          batchId: `b-ns-${String(mult)}`,
          airlineId: AIRLINE_NS,
          baseId: ORG,
          remoteId: DST,
          ref: 'ac-ns',
          outSvcId: 'svc-ns-out',
          retSvcId: 'svc-ns-ret',
          fareCents,
          depMinuteOfDay: 420, // 07:00 & 15:00
          dwellAtRemote: 45,
          aircraftCount: 2,
        }),
        catalog,
        nextBoundaryMinute: asSimMinute(0),
        materializeOccurrences: true,
      });
      expect(setup.ok).toBe(true);
      if (!setup.ok) throw new Error(setup.error.message);

      const allocated = allocateBookingEpoch({
        state: setup.state,
        catalog,
        bookingEpochMinute: asSimMinute(0),
        onlyOdKeys,
      });

      const counts: Record<PassengerSegment, number> = { leisure: 0, business: 0, premium: 0 };
      for (const b of allocated.newBookings) {
        counts[b.segment] += b.passengerCount;
      }
      bookedByMult[mult] = counts;

      // Verify exact 5-bucket conservation and zero capacity spill on every calibration sweep point.
      const t = allocated.summary.totals;
      expect(t.capacityUnserved).toBe(0n);
      expect(
        t.initialOutside + t.unreachable + t.recaptureAbandonment + t.capacityUnserved + t.booked,
      ).toBe(t.potentialDemand);
    }

    const q80 = bookedByMult[0.8];
    const q100 = bookedByMult[1.0];
    const q120 = bookedByMult[1.2];
    const q150 = bookedByMult[1.5];
    if (!q80 || !q100 || !q120 || !q150) {
      throw new Error('Missing fare sweep calibration points');
    }

    // Strict monotonic demand decay as fare increases across all three segments.
    for (const seg of ['leisure', 'business', 'premium'] as const) {
      expect(q80[seg]).toBeGreaterThan(q100[seg]);
      expect(q100[seg]).toBeGreaterThan(q120[seg]);
      expect(q120[seg]).toBeGreaterThan(q150[seg]);
    }

    // Relative volume drop from -20% to +50% fare (and 100% -> +20%) must strictly obey leisure > business > premium.
    const dropWide = {
      leisure: (q80.leisure - q150.leisure) / q80.leisure,
      business: (q80.business - q150.business) / q80.business,
      premium: (q80.premium - q150.premium) / q80.premium,
    };
    const dropMid = {
      leisure: (q100.leisure - q120.leisure) / q100.leisure,
      business: (q100.business - q120.business) / q100.business,
      premium: (q100.premium - q120.premium) / q100.premium,
    };

    expect(dropWide.leisure).toBeGreaterThan(dropWide.business);
    expect(dropWide.business).toBeGreaterThan(dropWide.premium);
    expect(dropMid.leisure).toBeGreaterThan(dropMid.business);
    expect(dropMid.business).toBeGreaterThan(dropMid.premium);

    console.info(
      JSON.stringify({
        event: 'M4B_CALIBRATION_PRICE_ELASTICITY',
        refFareCents,
        bookedByMult,
        dropWidePct: {
          leisure: Number((dropWide.leisure * 100).toFixed(2)),
          business: Number((dropWide.business * 100).toFixed(2)),
          premium: Number((dropWide.premium * 100).toFixed(2)),
        },
        dropMidPct: {
          leisure: Number((dropMid.leisure * 100).toFixed(2)),
          business: Number((dropMid.business * 100).toFixed(2)),
          premium: Number((dropMid.premium * 100).toFixed(2)),
        },
      }),
    );
  });

  it('exhibits strictly ordered time/layover sensitivity across 60m, 150m, and 300m protected connections', () => {
    const layovers = [60, 150, 300] as const;
    const connShareByLayover: Record<number, Record<PassengerSegment, number>> = {};

    for (const layoverMin of layovers) {
      const init = createInitialWorldState({
        worldId: asWorldId('w-m4-cal'),
        ownerId: 'owner',
        name: 'Calibration Layover',
        seed: 'm4b-cal-layover-seed',
        catalogId: bundle.catalogId,
        catalogVersion: bundle.version,
        airlines: [
          { id: AIRLINE_NS, name: 'Nonstop Air', homeAirportId: ORG, isHuman: true },
          {
            id: AIRLINE_SA,
            name: 'Hub Connect Air',
            homeAirportId: HUB,
            operatingBaseIds: [HUB, ORG],
            isHuman: false,
          },
        ],
      }).state;

      const legFare = Math.round(refFareCents * 0.42);
      const dep1 = 420; // 07:00 & 15:00
      const dep2 = dep1 + leg1BlockMin + layoverMin;

      const s1 = applyCommandBatch({
        state: init,
        batch: makeDailyRoundTripBatch({
          batchId: 'b-ns',
          airlineId: AIRLINE_NS,
          baseId: ORG,
          remoteId: DST,
          ref: 'ac-ns',
          outSvcId: 'svc-ns-out',
          retSvcId: 'svc-ns-ret',
          fareCents: refFareCents,
          depMinuteOfDay: 660, // 11:00 daily nonstop
          dwellAtRemote: 45,
          aircraftCount: 2,
          wavesPerDay: 1,
        }),
        catalog,
        nextBoundaryMinute: asSimMinute(0),
        materializeOccurrences: true,
      });
      if (!s1.ok) throw new Error(s1.error.message);

      // Feeder ORG -> HUB (departs ORG at dep1 = 08:00)
      const s2 = applyCommandBatch({
        state: s1.state,
        batch: makeDailyRoundTripBatch({
          batchId: 'b-sa-1',
          airlineId: AIRLINE_SA,
          baseId: ORG,
          remoteId: HUB,
          ref: 'ac-sa-1',
          outSvcId: 'svc-sa-oh',
          retSvcId: 'svc-sa-ho',
          fareCents: legFare,
          depMinuteOfDay: dep1,
          dwellAtRemote: 45,
        }),
        catalog,
        nextBoundaryMinute: asSimMinute(0),
        materializeOccurrences: true,
      });
      if (!s2.ok) throw new Error(s2.error.message);

      // Continuation HUB -> DST (departs HUB at dep2 = dep1 + leg1Block + layover)
      const s3 = applyCommandBatch({
        state: s2.state,
        batch: makeDailyRoundTripBatch({
          batchId: 'b-sa-2',
          airlineId: AIRLINE_SA,
          baseId: HUB,
          remoteId: DST,
          ref: 'ac-sa-2',
          outSvcId: 'svc-sa-hd',
          retSvcId: 'svc-sa-dh',
          fareCents: legFare,
          depMinuteOfDay: dep2,
          dwellAtRemote: 45,
        }),
        catalog,
        nextBoundaryMinute: asSimMinute(0),
        materializeOccurrences: true,
      });
      if (!s3.ok) throw new Error(s3.error.message);

      const allocated = allocateBookingEpoch({
        state: s3.state,
        catalog,
        bookingEpochMinute: asSimMinute(0),
        onlyOdKeys,
      });

      const nsCounts: Record<PassengerSegment, number> = { leisure: 0, business: 0, premium: 0 };
      const cnCounts: Record<PassengerSegment, number> = { leisure: 0, business: 0, premium: 0 };
      for (const b of allocated.newBookings) {
        if (b.itinerary.legOccurrenceIds.length === 1) {
          nsCounts[b.segment] += b.passengerCount;
        } else {
          cnCounts[b.segment] += b.passengerCount;
        }
      }

      connShareByLayover[layoverMin] = {
        leisure: cnCounts.leisure / Math.max(1, nsCounts.leisure + cnCounts.leisure),
        business: cnCounts.business / Math.max(1, nsCounts.business + cnCounts.business),
        premium: cnCounts.premium / Math.max(1, nsCounts.premium + cnCounts.premium),
      };
    }

    const s60 = connShareByLayover[60];
    const s150 = connShareByLayover[150];
    const s300 = connShareByLayover[300];
    if (!s60 || !s150 || !s300) {
      throw new Error('Missing layover calibration points');
    }

    // Longer layovers strictly reduce connecting share in every segment.
    for (const seg of ['leisure', 'business', 'premium'] as const) {
      expect(s60[seg]).toBeGreaterThan(s150[seg]);
      expect(s150[seg]).toBeGreaterThan(s300[seg]);
    }

    // Business and premium have strictly higher time & stop aversion than leisure (lower connecting share at equal fare).
    expect(s60.leisure).toBeGreaterThan(s60.business);
    expect(s60.leisure).toBeGreaterThan(s60.premium);
    expect(s150.leisure).toBeGreaterThan(s150.business);
    expect(s150.leisure).toBeGreaterThan(s150.premium);
    // Relative connecting share decay from 60m to 300m is steeper for time-sensitive business/premium than leisure.
    const decayLeisure = 1 - s300.leisure / s60.leisure;
    const decayBusiness = 1 - s300.business / s60.business;
    const decayPremium = 1 - s300.premium / s60.premium;
    expect(decayBusiness).toBeGreaterThan(decayLeisure);
    expect(decayPremium).toBeGreaterThan(decayLeisure);

    console.info(
      JSON.stringify({
        event: 'M4B_CALIBRATION_LAYOVER_SENSITIVITY',
        connSharePctByLayover: {
          '60m': {
            leisure: Number((s60.leisure * 100).toFixed(2)),
            business: Number((s60.business * 100).toFixed(2)),
            premium: Number((s60.premium * 100).toFixed(2)),
          },
          '150m': {
            leisure: Number((s150.leisure * 100).toFixed(2)),
            business: Number((s150.business * 100).toFixed(2)),
            premium: Number((s150.premium * 100).toFixed(2)),
          },
          '300m': {
            leisure: Number((s300.leisure * 100).toFixed(2)),
            business: Number((s300.business * 100).toFixed(2)),
            premium: Number((s300.premium * 100).toFixed(2)),
          },
        },
        decay60To300Pct: {
          leisure: Number((decayLeisure * 100).toFixed(2)),
          business: Number((decayBusiness * 100).toFixed(2)),
          premium: Number((decayPremium * 100).toFixed(2)),
        },
      }),
    );
  });

  it('orders nonstop > protected (same-airline/partner) > self-transfer across segments at both muAirline = 0.20 and 0.45', () => {
    const baseState = createInitialWorldState({
      worldId: asWorldId('w-m4-cal'),
      ownerId: 'owner',
      name: 'Calibration Mode Shares',
      seed: 'm4b-cal-modes-seed',
      catalogId: bundle.catalogId,
      catalogVersion: bundle.version,
      airlines: [
        { id: AIRLINE_NS, name: 'Nonstop Carrier', homeAirportId: ORG, isHuman: true },
        {
          id: AIRLINE_SA,
          name: 'Same-Airline Hub',
          homeAirportId: HUB,
          operatingBaseIds: [HUB, ORG],
          isHuman: false,
        },
        { id: AIRLINE_PA, name: 'Partner Feeder', homeAirportId: ORG, isHuman: false },
        { id: AIRLINE_PB, name: 'Partner Mainline', homeAirportId: HUB, isHuman: false },
        { id: AIRLINE_ST1, name: 'Self-Transfer Feeder', homeAirportId: ORG, isHuman: false },
        { id: AIRLINE_ST2, name: 'Self-Transfer Mainline', homeAirportId: HUB, isHuman: false },
      ],
    }).state;

    // Activate bilateral partnership strictly between PA and PB (ST1 and ST2 remain unpartnered).
    let state = {
      ...baseState,
      partnershipOffers: {
        ...baseState.partnershipOffers,
        [asOfferId('offer-pa-pb')]: {
          id: asOfferId('offer-pa-pb'),
          fromAirlineId: AIRLINE_PA,
          toAirlineId: AIRLINE_PB,
          proposedAtMinute: asSimMinute(0),
          status: 'accepted' as const,
        },
      },
      partnerships: {
        ...baseState.partnerships,
        [asPartnershipId('part-pa-pb')]: {
          id: asPartnershipId('part-pa-pb'),
          airlineAId: AIRLINE_PA,
          airlineBId: AIRLINE_PB,
          effectiveFromMinute: asSimMinute(0),
          effectiveUntilMinute: null,
        },
      },
    };

    const dep1 = 420; // 07:00 & 15:00 connecting waves
    const dep2 = dep1 + leg1BlockMin + 120; // 120m layover (valid for protected AND self-transfer)
    // Connecting combined fare = 84% of nonstop reference fare (42% per leg)
    const connLegFare = Math.round(refFareCents * 0.42);

    const batches: CommandBatch[] = [
      makeDailyRoundTripBatch({
        batchId: 'b-ns',
        airlineId: AIRLINE_NS,
        baseId: ORG,
        remoteId: DST,
        ref: 'ac-ns',
        outSvcId: 'svc-ns-od',
        retSvcId: 'svc-ns-do',
        fareCents: refFareCents,
        depMinuteOfDay: 660, // 11:00 daily nonstop
        dwellAtRemote: 45,
        aircraftCount: 2,
        wavesPerDay: 1,
      }),
      makeDailyRoundTripBatch({
        batchId: 'b-sa-1',
        airlineId: AIRLINE_SA,
        baseId: ORG,
        remoteId: HUB,
        ref: 'ac-sa-1',
        outSvcId: 'svc-sa-oh',
        retSvcId: 'svc-sa-ho',
        fareCents: connLegFare,
        depMinuteOfDay: dep1,
        dwellAtRemote: 45,
      }),
      makeDailyRoundTripBatch({
        batchId: 'b-sa-2',
        airlineId: AIRLINE_SA,
        baseId: HUB,
        remoteId: DST,
        ref: 'ac-sa-2',
        outSvcId: 'svc-sa-hd',
        retSvcId: 'svc-sa-dh',
        fareCents: connLegFare,
        depMinuteOfDay: dep2,
        dwellAtRemote: 45,
      }),
      makeDailyRoundTripBatch({
        batchId: 'b-pa',
        airlineId: AIRLINE_PA,
        baseId: ORG,
        remoteId: HUB,
        ref: 'ac-pa',
        outSvcId: 'svc-pa-oh',
        retSvcId: 'svc-pa-ho',
        fareCents: connLegFare,
        depMinuteOfDay: dep1,
        dwellAtRemote: 45,
      }),
      makeDailyRoundTripBatch({
        batchId: 'b-pb',
        airlineId: AIRLINE_PB,
        baseId: HUB,
        remoteId: DST,
        ref: 'ac-pb',
        outSvcId: 'svc-pb-hd',
        retSvcId: 'svc-pb-dh',
        fareCents: connLegFare,
        depMinuteOfDay: dep2,
        dwellAtRemote: 45,
      }),
      makeDailyRoundTripBatch({
        batchId: 'b-st1',
        airlineId: AIRLINE_ST1,
        baseId: ORG,
        remoteId: HUB,
        ref: 'ac-st1',
        outSvcId: 'svc-st1-oh',
        retSvcId: 'svc-st1-ho',
        fareCents: connLegFare,
        depMinuteOfDay: dep1,
        dwellAtRemote: 45,
      }),
      makeDailyRoundTripBatch({
        batchId: 'b-st2',
        airlineId: AIRLINE_ST2,
        baseId: HUB,
        remoteId: DST,
        ref: 'ac-st2',
        outSvcId: 'svc-st2-hd',
        retSvcId: 'svc-st2-dh',
        fareCents: connLegFare,
        depMinuteOfDay: dep2,
        dwellAtRemote: 45,
      }),
    ];

    for (const batch of batches) {
      const res = applyCommandBatch({
        state,
        batch,
        catalog,
        nextBoundaryMinute: asSimMinute(0),
        materializeOccurrences: true,
      });
      expect(res.ok).toBe(true);
      if (!res.ok) throw new Error(res.error.message);
      state = res.state;
    }

    const muSettings = [
      { label: 'muAirline=0.20', nestedLogitParams: DEFAULT_NESTED_LOGIT_PARAMS },
      { label: 'muAirline=0.45', nestedLogitParams: CALIBRATION_MU_AIRLINE_45_PARAMS },
    ] as const;

    const telemetry: Record<
      string,
      Record<
        PassengerSegment,
        {
          readonly nonstop: number;
          readonly sameAirline: number;
          readonly partner: number;
          readonly selfTransfer: number;
          readonly selfVsPartnerRatio: number;
        }
      >
    > = {};

    for (const cfg of muSettings) {
      const allocated = allocateBookingEpoch({
        state,
        catalog,
        bookingEpochMinute: asSimMinute(0),
        onlyOdKeys,
        nestedLogitParams: cfg.nestedLogitParams,
      });

      const t = allocated.summary.totals;
      expect(
        t.initialOutside + t.unreachable + t.recaptureAbandonment + t.capacityUnserved + t.booked,
      ).toBe(t.potentialDemand);

      const modeCounts: Record<
        PassengerSegment,
        { nonstop: number; sameAirline: number; partner: number; selfTransfer: number }
      > = {
        leisure: { nonstop: 0, sameAirline: 0, partner: 0, selfTransfer: 0 },
        business: { nonstop: 0, sameAirline: 0, partner: 0, selfTransfer: 0 },
        premium: { nonstop: 0, sameAirline: 0, partner: 0, selfTransfer: 0 },
      };

      for (const b of allocated.newBookings) {
        const cks = b.itinerary.connectionKinds;
        if (b.itinerary.legOccurrenceIds.length === 1) {
          modeCounts[b.segment].nonstop += b.passengerCount;
        } else if (cks.includes('same-airline')) {
          modeCounts[b.segment].sameAirline += b.passengerCount;
        } else if (cks.includes('partner')) {
          modeCounts[b.segment].partner += b.passengerCount;
        } else if (cks.includes('self-transfer')) {
          // Only count the clean ST1->ST2 self-transfer (cross-carrier unpartnered pairs also exist
          // between e.g. SA->PB, PA->ST2, etc.; filter by exact ST1->ST2 for 1-to-1 comparison vs PA->PB!)
          const occ0 = allocated.state.occurrences[b.itinerary.legOccurrenceIds[0] ?? ''];
          const occ1 = allocated.state.occurrences[b.itinerary.legOccurrenceIds[1] ?? ''];
          if (
            occ0?.serviceId === asServiceId('svc-st1-oh') &&
            occ1?.serviceId === asServiceId('svc-st2-hd')
          ) {
            modeCounts[b.segment].selfTransfer += b.passengerCount;
          }
        }
      }

      const ratios: Record<PassengerSegment, number> = {
        leisure: modeCounts.leisure.selfTransfer / Math.max(1, modeCounts.leisure.partner),
        business: modeCounts.business.selfTransfer / Math.max(1, modeCounts.business.partner),
        premium: modeCounts.premium.selfTransfer / Math.max(1, modeCounts.premium.partner),
      };

      for (const seg of ['leisure', 'business', 'premium'] as const) {
        const row = modeCounts[seg];
        // Well-priced nonstop outperforms each 1-stop connecting product.
        expect(row.nonstop).toBeGreaterThan(row.sameAirline);
        expect(row.nonstop).toBeGreaterThan(row.partner);
        expect(row.nonstop).toBeGreaterThan(row.selfTransfer);
        // Protected partner transfer strictly outperforms identical-geometry/fare independent self-transfer.
        expect(row.partner).toBeGreaterThan(row.selfTransfer);
        // Same-airline protected transfer also strictly outperforms independent self-transfer.
        expect(row.sameAirline).toBeGreaterThan(row.selfTransfer);
      }

      // Business and premium have strictly higher self-transfer aversion than leisure.
      expect(ratios.leisure).toBeGreaterThan(ratios.business);
      expect(ratios.leisure).toBeGreaterThan(ratios.premium);

      telemetry[cfg.label] = {
        leisure: { ...modeCounts.leisure, selfVsPartnerRatio: Number(ratios.leisure.toFixed(4)) },
        business: {
          ...modeCounts.business,
          selfVsPartnerRatio: Number(ratios.business.toFixed(4)),
        },
        premium: { ...modeCounts.premium, selfVsPartnerRatio: Number(ratios.premium.toFixed(4)) },
      };
    }

    console.info(JSON.stringify({ event: 'M4B_CALIBRATION_MODE_SHARES', telemetry }));
  });
});
