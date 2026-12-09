import { describe, expect, it } from 'vitest';
import {
  CatalogBundleSchema,
  MINUTES_PER_WEEK,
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
  createSeededRng,
  floorMod,
  type CatalogBundle,
  type CommandBatch,
} from '@airline-tycoon/shared';
import {
  activateDueScheduleRevisions,
  applyCommandBatch,
  computeLegBlockMinutes,
  createCatalogIndex,
  createInitialWorldState,
  validateWorldStateInvariants,
  type WorldState,
} from '@airline-tycoon/simulation';
import {
  AI_PERSONALITIES,
  DIFFICULTY_BUDGETS,
  buildAiPlanningSnapshot,
  evaluateBilateralPartnershipSynergy,
  generateAiCandidatePlans,
  planRivalAirlineWeek,
  type AiCandidatePlan,
} from './index.js';

const WORLD_ID = asWorldId('w-m4b-ai-diplomacy');
const HUB = asAirportId('APT_HUB');
const WEST = asAirportId('APT_WST');
const EAST = asAirportId('APT_EST');
const NORTH = asAirportId('APT_NTH');
const SOUTH = asAirportId('APT_STH');
const NB_TYPE = asAircraftTypeId('AC_NB_150');

const AI_WEST = asAirlineId('AIRLINE_AI_WEST');
const AI_EAST = asAirlineId('AIRLINE_AI_EAST');
const AI_OVERLAP = asAirlineId('AIRLINE_AI_OVERLAP');
const PLAYER = asAirlineId('AIRLINE_PLAYER');

function buildDiplomacyCatalog(): CatalogBundle {
  return CatalogBundleSchema.parse({
    catalogId: asCatalogId('cat-m4b-ai-v1'),
    version: '1.0.0',
    provenance: 'synthetic-m4b-ai-fixture',
    licenseId: 'PROJECT-SYNTHETIC-M4B',
    airports: [
      {
        id: HUB,
        iataCode: 'HUB',
        icaoCode: 'KHUB',
        name: 'Central Hub',
        city: 'Hub City',
        country: 'Testland',
        region: 'NA',
        latitudeMicrodeg: 40_000_000,
        longitudeMicrodeg: -95_000_000,
        elevationMeters: 200,
        populationCatchment: 6_000_000,
        incomeIndexBps: 12_000,
        tourismIndexBps: 11_000,
        runwayCount: 4,
        longestRunwayMeters: 3_800,
        runwayEfficiencyBps: 8_500,
        capacityProvenance: 'published',
        capacitySourceVersion: 'm4b-ai-v1',
        movementsPerHour: 100,
        movementsPer15Minutes: 30,
        departureFeeCents: 25_000,
        arrivalFeeCents: 25_000,
        utcOffsetMinutes: 0,
      },
      {
        id: WEST,
        iataCode: 'WST',
        icaoCode: 'KWST',
        name: 'West Metro',
        city: 'West City',
        country: 'Testland',
        region: 'NA',
        latitudeMicrodeg: 40_000_000,
        longitudeMicrodeg: -107_000_000,
        elevationMeters: 40,
        populationCatchment: 8_500_000,
        incomeIndexBps: 12_500,
        tourismIndexBps: 11_500,
        runwayCount: 3,
        longestRunwayMeters: 3_600,
        runwayEfficiencyBps: 8_500,
        capacityProvenance: 'published',
        capacitySourceVersion: 'm4b-ai-v1',
        movementsPerHour: 90,
        movementsPer15Minutes: 28,
        departureFeeCents: 25_000,
        arrivalFeeCents: 25_000,
        utcOffsetMinutes: 0,
      },
      {
        id: EAST,
        iataCode: 'EST',
        icaoCode: 'KEST',
        name: 'East Metro',
        city: 'East City',
        country: 'Testland',
        region: 'NA',
        latitudeMicrodeg: 40_000_000,
        longitudeMicrodeg: -83_000_000,
        elevationMeters: 30,
        populationCatchment: 8_500_000,
        incomeIndexBps: 12_500,
        tourismIndexBps: 11_500,
        runwayCount: 3,
        longestRunwayMeters: 3_600,
        runwayEfficiencyBps: 8_500,
        capacityProvenance: 'published',
        capacitySourceVersion: 'm4b-ai-v1',
        movementsPerHour: 90,
        movementsPer15Minutes: 28,
        departureFeeCents: 25_000,
        arrivalFeeCents: 25_000,
        utcOffsetMinutes: 0,
      },
      {
        id: NORTH,
        iataCode: 'NTH',
        icaoCode: 'KNTH',
        name: 'North Spoke',
        city: 'North City',
        country: 'Testland',
        region: 'NA',
        latitudeMicrodeg: 47_000_000,
        longitudeMicrodeg: -95_000_000,
        elevationMeters: 150,
        populationCatchment: 6_500_000,
        incomeIndexBps: 11_800,
        tourismIndexBps: 10_800,
        runwayCount: 3,
        longestRunwayMeters: 3_400,
        runwayEfficiencyBps: 8_500,
        capacityProvenance: 'published',
        capacitySourceVersion: 'm4b-ai-v1',
        movementsPerHour: 80,
        movementsPer15Minutes: 25,
        departureFeeCents: 22_000,
        arrivalFeeCents: 22_000,
        utcOffsetMinutes: 0,
      },
      {
        id: SOUTH,
        iataCode: 'STH',
        icaoCode: 'KSTH',
        name: 'South Spoke',
        city: 'South City',
        country: 'Testland',
        region: 'NA',
        latitudeMicrodeg: 33_000_000,
        longitudeMicrodeg: -95_000_000,
        elevationMeters: 20,
        populationCatchment: 6_500_000,
        incomeIndexBps: 11_500,
        tourismIndexBps: 12_000,
        runwayCount: 3,
        longestRunwayMeters: 3_400,
        runwayEfficiencyBps: 8_500,
        capacityProvenance: 'published',
        capacitySourceVersion: 'm4b-ai-v1',
        movementsPerHour: 80,
        movementsPer15Minutes: 25,
        departureFeeCents: 22_000,
        arrivalFeeCents: 22_000,
        utcOffsetMinutes: 0,
      },
    ],
    aircraftTypes: [
      {
        id: NB_TYPE,
        modelCode: 'M4-N150',
        manufacturer: 'TestAero',
        name: 'TestAero N150',
        economySeats: 150,
        rangeMeters: 5_000_000,
        cruiseKmh: 820,
        turnaroundMinutes: 40,
        fuelBurnKgPerKmMilli: 2_600,
        fixedFuelKgMilli: 650_000,
        maintenanceCentsPerBlockHour: 65_000,
        crewCentsPerBlockHour: 75_000,
        purchasePriceCents: '2500000000',
        minRunwayLengthMeters: 1_800,
      },
    ],
  });
}

function makeDailyPairBatch(params: {
  readonly batchId: string;
  readonly airlineId: ReturnType<typeof asAirlineId>;
  readonly baseId: ReturnType<typeof asAirportId>;
  readonly remoteId: ReturnType<typeof asAirportId>;
  readonly ref: string;
  readonly outSvc: string;
  readonly retSvc: string;
  readonly depMinuteOfDay: number;
  readonly fareCents?: number;
}): CommandBatch {
  const outId = asServiceId(params.outSvc);
  const retId = asServiceId(params.retSvc);
  const fare = params.fareCents ?? 18_000;
  return {
    id: asBatchId(params.batchId),
    commands: [
      {
        id: asCommandId(`${params.batchId}-buy`),
        worldId: WORLD_ID,
        airlineId: params.airlineId,
        expectedVersion: 0,
        command: { kind: 'BuyAircraft', ref: params.ref, typeId: NB_TYPE, baseId: params.baseId },
      },
      {
        id: asCommandId(`${params.batchId}-s1`),
        worldId: WORLD_ID,
        airlineId: params.airlineId,
        expectedVersion: 0,
        command: {
          kind: 'UpsertService',
          serviceId: outId,
          originId: params.baseId,
          destinationId: params.remoteId,
          fareCents: fare,
        },
      },
      {
        id: asCommandId(`${params.batchId}-s2`),
        worldId: WORLD_ID,
        airlineId: params.airlineId,
        expectedVersion: 0,
        command: {
          kind: 'UpsertService',
          serviceId: retId,
          originId: params.remoteId,
          destinationId: params.baseId,
          fareCents: fare,
        },
      },
      {
        id: asCommandId(`${params.batchId}-sched`),
        worldId: WORLD_ID,
        airlineId: params.airlineId,
        expectedVersion: 0,
        command: {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: params.ref },
          revision: {
            revisionId: asRevisionId(`rev-${params.ref}`),
            effectiveFromMinute: 0,
            rotations: [0, 1, 2, 3, 4, 5, 6].map((day) => ({
              rotationId: asRotationId(`rot-${params.ref}-d${String(day)}`),
              aircraft: { batchRef: params.ref },
              departureMinuteOfWeek: day * 1440 + params.depMinuteOfDay,
              legs: [
                { legId: 'l1', serviceId: outId, dwellAfterArrivalMinutes: 40 },
                { legId: 'l2', serviceId: retId, dwellAfterArrivalMinutes: 40 },
              ],
            })),
          },
        },
      },
    ],
  };
}

describe('Milestone 4, Increment B — AI Hub-Wave Scheduling & Mutual Bilateral Partnership Diplomacy', () => {
  const catalogBundle = buildDiplomacyCatalog();
  const catalog = createCatalogIndex(catalogBundle);
  const blockWestHub = computeLegBlockMinutes(catalog.getPairDistanceMeters(WEST, HUB), 820);

  function buildComplementaryTwoCarrierWorld(maxPartnersPerAirline = 3): WorldState {
    let state = createInitialWorldState({
      worldId: WORLD_ID,
      ownerId: 'owner',
      name: 'M4-B AI Diplomacy',
      seed: 'm4b-diplomacy-seed-01',
      catalogId: catalogBundle.catalogId,
      catalogVersion: catalogBundle.version,
      maxPartnersPerAirline,
      airlines: [
        { id: PLAYER, name: 'Player Air', homeAirportId: NORTH, isHuman: true },
        { id: AI_WEST, name: 'West Feeder AI', homeAirportId: WEST, isHuman: false },
        { id: AI_EAST, name: 'East Mainline AI', homeAirportId: HUB, isHuman: false },
        { id: AI_OVERLAP, name: 'West Rival Overlap', homeAirportId: WEST, isHuman: false },
      ],
    }).state;

    // AI_WEST operates WEST <-> HUB departing WEST at 07:00 (420), arriving HUB at 420 + blockWestHub
    // AI_EAST operates HUB <-> EAST departing HUB 75m after AI_WEST arrives (strictly inside [45, 119]m protected window!)
    // AI_OVERLAP operates the exact same WEST <-> HUB corridor (zero connecting feed + nonstop overlap with AI_WEST!)
    const hubWaveDep = 420 + blockWestHub + 75;
    const batches = [
      makeDailyPairBatch({
        batchId: 'setup-west',
        airlineId: AI_WEST,
        baseId: WEST,
        remoteId: HUB,
        ref: 'ac-west-1',
        outSvc: 'svc-west-wh',
        retSvc: 'svc-west-hw',
        depMinuteOfDay: 420,
      }),
      makeDailyPairBatch({
        batchId: 'setup-east',
        airlineId: AI_EAST,
        baseId: HUB,
        remoteId: EAST,
        ref: 'ac-east-1',
        outSvc: 'svc-east-he',
        retSvc: 'svc-east-eh',
        depMinuteOfDay: hubWaveDep,
      }),
      makeDailyPairBatch({
        batchId: 'setup-overlap',
        airlineId: AI_OVERLAP,
        baseId: WEST,
        remoteId: HUB,
        ref: 'ac-ov-1',
        outSvc: 'svc-ov-wh',
        retSvc: 'svc-ov-hw',
        depMinuteOfDay: 435,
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
      if (!res.ok) throw new Error(res.error.message);
      state = res.state;
    }

    return activateDueScheduleRevisions(state, asSimMinute(0));
  }

  it('generates Hub-Wave Bank candidates aligned within 60..150m protected cross-spoke layovers while passing slot & maintenance validation', () => {
    let state = createInitialWorldState({
      worldId: WORLD_ID,
      ownerId: 'owner',
      name: 'M4-B Hub Wave',
      seed: 'm4b-hub-wave-seed',
      catalogId: catalogBundle.catalogId,
      catalogVersion: catalogBundle.version,
      airlines: [
        { id: PLAYER, name: 'Player Air', homeAirportId: NORTH, isHuman: true },
        { id: AI_EAST, name: 'Hub Connector AI', homeAirportId: HUB, isHuman: false },
      ],
    }).state;

    // Seed AI_EAST with one existing spoke HUB -> WEST -> HUB departing HUB at 07:00 (420)
    // Inbound return WEST -> HUB arrives at HUB at 420 + block + 40 + block.
    const setup = applyCommandBatch({
      state,
      batch: makeDailyPairBatch({
        batchId: 'setup-hub-spoke1',
        airlineId: AI_EAST,
        baseId: HUB,
        remoteId: WEST,
        ref: 'ac-hub-1',
        outSvc: 'svc-hub-hw',
        retSvc: 'svc-hub-wh',
        depMinuteOfDay: 420,
      }),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
      materializeOccurrences: true,
    });
    expect(setup.ok).toBe(true);
    if (!setup.ok) throw new Error(setup.error.message);
    state = activateDueScheduleRevisions(setup.state, asSimMinute(0));

    const existingInboundArrLocal = floorMod(420 + blockWestHub + 40 + blockWestHub, 1440);
    const snapshot = buildAiPlanningSnapshot(state, AI_EAST, { catalog });
    const preIds = new Set(snapshot.self.fleet.map((ac) => ac.id));

    const candidates = generateAiCandidatePlans({
      snapshot,
      workingState: snapshot.sandboxState,
      catalog,
      personality: AI_PERSONALITIES.hub_connector,
      budget: DIFFICULTY_BUDGETS.normal,
      rng: createSeededRng('hub-wave-gen-test'),
      roundIndex: 1,
      preExistingOwnAircraftIds: preIds,
      isDistressed: false,
    });

    const waveCandidates = candidates.filter((c) => c.topology === 'hub_wave');
    expect(waveCandidates.length).toBeGreaterThan(0);

    // Every hub_wave candidate must pass full authoritative validation (slots, >=420m base maintenance, circularity)
    // and align its departure/arrival within [60, 150]m of an existing hub arrival/departure wave!
    for (const wc of waveCandidates) {
      expect(wc.hubWaveTargetLayoverMinutes).toBe(90);
      expect(wc.touchedOdMarkets.some((od) => od.startsWith(`${WEST}:`) || od.endsWith(`:${WEST}`))).toBe(
        true,
      );

      const applied = applyCommandBatch({
        state,
        batch: wc.batch,
        catalog,
        nextBoundaryMinute: asSimMinute(0),
        materializeOccurrences: true,
      });
      expect(applied.ok).toBe(true);
      if (applied.ok) {
        expect(() => validateWorldStateInvariants({ state: applied.state, catalog })).not.toThrow();
        const schedCmd = wc.batch.commands.find((c) => c.command.kind === 'SetAircraftSchedule');
        expect(schedCmd).toBeDefined();
        if (schedCmd && schedCmd.command.kind === 'SetAircraftSchedule') {
          const firstRot = schedCmd.command.revision.rotations[0];
          expect(firstRot).toBeDefined();
          if (firstRot) {
            const depModDay = floorMod(firstRot.departureMinuteOfWeek, 1440);
            const layoverFromInbound = floorMod(depModDay - existingInboundArrLocal, 1440);
            // Either outbound bank (60..150m after existing inbound arrival) or inbound bank feeding 07:00 dep
            const isOutboundWave = layoverFromInbound >= 60 && layoverFromInbound <= 150;
            const firstSvcId = firstRot.legs[0]?.serviceId;
            const firstSvc = firstSvcId ? applied.state.services[firstSvcId] : undefined;
            let isInboundWave = false;
            if (firstSvc) {
              const blk = computeLegBlockMinutes(
                catalog.getPairDistanceMeters(HUB, firstSvc.destinationId),
                820,
              );
              const retArrModDay = floorMod(depModDay + blk + 40 + blk, 1440);
              const layoverToOutbound = floorMod(420 - retArrModDay, 1440);
              isInboundWave = layoverToOutbound >= 60 && layoverToOutbound <= 150;
            }
            expect(isOutboundWave || isInboundWave).toBe(true);
          }
        }
      }
    }
  });

  it('offers and accepts mutually beneficial bilateral partnerships while rejecting zero-synergy/overlapping rivals, enforcing caps, 4-week cooldowns, and third-party offer redaction', () => {
    const state = buildComplementaryTwoCarrierWorld(3);

    // 1. Complementary pair (AI_WEST <-> AI_EAST) has strong mutual synergy; overlapping pair (AI_WEST <-> AI_OVERLAP) does NOT.
    const synComplementary = evaluateBilateralPartnershipSynergy({
      state,
      catalog,
      actorAirlineId: AI_WEST,
      partnerAirlineId: AI_EAST,
      atMinute: asSimMinute(0),
    });
    expect(synComplementary.mutuallyBeneficial).toBe(true);
    expect(synComplementary.newlyUnlockedOdCount).toBeGreaterThan(0);
    expect(synComplementary.actorNetWeeklyProfitDeltaCents).toBeGreaterThan(0n);
    expect(synComplementary.partnerNetWeeklyProfitDeltaCents).toBeGreaterThan(0n);

    const synOverlap = evaluateBilateralPartnershipSynergy({
      state,
      catalog,
      actorAirlineId: AI_WEST,
      partnerAirlineId: AI_OVERLAP,
      atMinute: asSimMinute(0),
    });
    expect(synOverlap.mutuallyBeneficial).toBe(false);
    expect(synOverlap.overlappingNonstopOdCount).toBeGreaterThan(0);

    // 2. AI_WEST plans its week and emits an OfferPartnership strictly to AI_EAST (never AI_OVERLAP or idle PLAYER).
    const westSnap = buildAiPlanningSnapshot(state, AI_WEST, { catalog });
    const westPlan = planRivalAirlineWeek({
      snapshot: westSnap,
      catalog,
      personalityId: 'hub_connector',
      difficulty: 'normal',
    });
    const offerBatch = westPlan.acceptedBatches.find((b) =>
      b.commands.some((c) => c.command.kind === 'OfferPartnership'),
    );
    expect(offerBatch).toBeDefined();
    if (!offerBatch) throw new Error('Expected OfferPartnership batch');
    const offerCmd = offerBatch.commands.find((c) => c.command.kind === 'OfferPartnership');
    expect(offerCmd?.command.kind).toBe('OfferPartnership');
    if (offerCmd?.command.kind === 'OfferPartnership') {
      expect(offerCmd.command.partnerAirlineId).toBe(AI_EAST);
    }

    // 3. Apply AI_WEST's offer and verify AI_EAST accepts the mutually beneficial incoming offer,
    //    while rejecting an incoming zero-synergy offer from AI_OVERLAP!
    const afterOffer = applyCommandBatch({
      state,
      batch: offerBatch,
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(afterOffer.ok).toBe(true);
    if (!afterOffer.ok) throw new Error(afterOffer.error.message);

    // Inject an unsolicited pending offer from AI_OVERLAP -> AI_WEST (zero synergy / nonstop overlap)
    const zeroSynOfferId = asOfferId('offer-overlap-to-west');
    const stateWithBothOffers: WorldState = {
      ...afterOffer.state,
      partnershipOffers: {
        ...afterOffer.state.partnershipOffers,
        [zeroSynOfferId]: {
          id: zeroSynOfferId,
          fromAirlineId: AI_OVERLAP,
          toAirlineId: AI_WEST,
          proposedAtMinute: asSimMinute(0),
          status: 'pending',
        },
      },
    };

    // AI_EAST should accept AI_WEST's incoming offer.
    const eastSnap = buildAiPlanningSnapshot(stateWithBothOffers, AI_EAST, { catalog });
    expect(eastSnap.self.ownIncomingPendingOffers.length).toBe(1);
    const eastPlan = planRivalAirlineWeek({
      snapshot: eastSnap,
      catalog,
      personalityId: 'hub_connector',
      difficulty: 'normal',
    });
    const acceptBatch = eastPlan.acceptedBatches.find((b) =>
      b.commands.some((c) => c.command.kind === 'AcceptPartnership'),
    );
    expect(acceptBatch).toBeDefined();

    // AI_WEST must reject the zero-synergy incoming offer from AI_OVERLAP even if explicitly injected.
    const westSnapWithOverlapOffer = buildAiPlanningSnapshot(stateWithBothOffers, AI_WEST, {
      catalog,
    });
    const injectedZeroSynAccept: AiCandidatePlan = {
      candidateId: 'inj:accept:overlap',
      kind: 'partnership_accept',
      description: 'Injected zero-synergy accept from AI_OVERLAP',
      effectiveFromMinute: 0,
      touchedOdMarkets: [],
      tieBreakDraw: 1,
      batch: {
        id: asBatchId('b-inj-accept-overlap'),
        commands: [
          {
            id: asCommandId('c-inj-accept-overlap'),
            worldId: WORLD_ID,
            airlineId: AI_WEST,
            expectedVersion: 0,
            command: { kind: 'AcceptPartnership', offerId: zeroSynOfferId },
          },
        ],
      },
    };
    const westZeroSynPlan = planRivalAirlineWeek({
      snapshot: westSnapWithOverlapOffer,
      catalog,
      includeGeneratedCandidates: false,
      injectedCandidates: [injectedZeroSynAccept],
    });
    expect(westZeroSynPlan.acceptedBatches).toHaveLength(0);
    expect(
      westZeroSynPlan.decisionLog.evaluations.some(
        (e) => e.rejectionCode === 'PARTNERSHIP_NO_MUTUAL_SYNERGY',
      ),
    ).toBe(true);

    // 4. Respect effectiveCap = 0: no partnership offers are emitted when maxPartnersPerAirline === 0.
    const zeroCapState = buildComplementaryTwoCarrierWorld(0);
    const zeroCapSnap = buildAiPlanningSnapshot(zeroCapState, AI_WEST, { catalog });
    expect(zeroCapSnap.self.effectivePartnerCap).toBe(0);
    const zeroCapPlan = planRivalAirlineWeek({
      snapshot: zeroCapSnap,
      catalog,
      personalityId: 'hub_connector',
    });
    expect(
      zeroCapPlan.acceptedBatches.some((b) =>
        b.commands.some(
          (c) =>
            c.command.kind === 'OfferPartnership' || c.command.kind === 'AcceptPartnership',
        ),
      ),
    ).toBe(false);

    // 5. 4-week partnership reversal cooldown: ending an active partnership within < 4 weeks is blocked,
    //    and re-offering within < 4 weeks after ending is blocked (lifting cleanly at Week + 4).
    const activePairId = asPartnershipId('part-west-overlap');
    const stateWithRecentPartnership: WorldState = {
      ...state,
      clock: { simMinute: asSimMinute(2 * MINUTES_PER_WEEK), phase: 30, sequence: 0 },
      partnerships: {
        [activePairId]: {
          id: activePairId,
          airlineAId: AI_OVERLAP,
          airlineBId: AI_WEST,
          effectiveFromMinute: asSimMinute(0),
          effectiveUntilMinute: null,
        },
      },
    };
    const injectedEnd: AiCandidatePlan = {
      candidateId: 'inj:end:overlap',
      kind: 'partnership_end',
      description: 'Injected EndPartnership with AI_OVERLAP',
      effectiveFromMinute: 2 * MINUTES_PER_WEEK,
      touchedOdMarkets: [],
      tieBreakDraw: 1,
      batch: {
        id: asBatchId('b-inj-end-overlap'),
        commands: [
          {
            id: asCommandId('c-inj-end-overlap'),
            worldId: WORLD_ID,
            airlineId: AI_WEST,
            expectedVersion: 0,
            command: { kind: 'EndPartnership', partnerAirlineId: AI_OVERLAP },
          },
        ],
      },
    };

    const week2Snap = buildAiPlanningSnapshot(stateWithRecentPartnership, AI_WEST, { catalog });
    const week2EndPlan = planRivalAirlineWeek({
      snapshot: week2Snap,
      catalog,
      includeGeneratedCandidates: false,
      injectedCandidates: [injectedEnd],
    });
    expect(week2EndPlan.acceptedBatches).toHaveLength(0);
    expect(
      week2EndPlan.decisionLog.evaluations.some(
        (e) => e.rejectionCode === 'COOLDOWN_PARTNERSHIP_REVERSAL',
      ),
    ).toBe(true);

    // At Week 4 (4 weeks after activation at Week 0), cooldown lifts and ending negative-synergy overlap partnership is accepted!
    const week4State: WorldState = {
      ...stateWithRecentPartnership,
      clock: { simMinute: asSimMinute(4 * MINUTES_PER_WEEK), phase: 30, sequence: 0 },
    };
    const week4Snap = buildAiPlanningSnapshot(week4State, AI_WEST, { catalog });
    const week4EndPlan = planRivalAirlineWeek({
      snapshot: week4Snap,
      catalog,
      includeGeneratedCandidates: false,
      injectedCandidates: [injectedEnd],
    });
    expect(week4EndPlan.acceptedBatches).toHaveLength(1);
    expect(week4EndPlan.acceptedBatches[0]?.commands[0]?.command.kind).toBe('EndPartnership');

    // 6. Strict Public Information Barrier: private pending offers between two THIRD-PARTY airlines
    //    (PLAYER -> AI_OVERLAP) must NEVER alter AI_WEST's emitted CommandBatches.
    const stateWithThirdPartyOffer: WorldState = {
      ...state,
      partnershipOffers: {
        [asOfferId('offer-player-to-overlap')]: {
          id: asOfferId('offer-player-to-overlap'),
          fromAirlineId: PLAYER,
          toAirlineId: AI_OVERLAP,
          proposedAtMinute: asSimMinute(0),
          status: 'pending',
        },
      },
    };
    const snapClean = buildAiPlanningSnapshot(state, AI_WEST, { catalog });
    const snapHiddenThirdParty = buildAiPlanningSnapshot(stateWithThirdPartyOffer, AI_WEST, {
      catalog,
    });
    expect(Object.keys(snapHiddenThirdParty.sandboxState.partnershipOffers)).toHaveLength(0);
    const planClean = planRivalAirlineWeek({
      snapshot: snapClean,
      catalog,
      personalityId: 'hub_connector',
      difficulty: 'normal',
    });
    const planHidden = planRivalAirlineWeek({
      snapshot: snapHiddenThirdParty,
      catalog,
      personalityId: 'hub_connector',
      difficulty: 'normal',
    });
    expect(planHidden.acceptedBatches).toEqual(planClean.acceptedBatches);
  });
});
