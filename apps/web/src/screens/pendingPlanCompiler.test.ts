import {
  asAircraftId,
  asAircraftTypeId,
  asAirlineId,
  asAirportId,
  asBatchId,
  asCommandId,
  asRevisionId,
  asRotationId,
  asServiceId,
  asThroughServiceId,
  asWorldId,
  getDefaultAircraftCabinConfig,
  type AircraftCabinConfig,
  type AircraftTypeFixture,
  type CommandEnvelope,
  type PendingPlanSummaryView,
  type PlannedAircraftView,
  type RealPhysicsAircraftType,
} from '@airline-tycoon/shared';
import { describe, expect, it } from 'vitest';
import {
  compileMultiAircraftSubmissionPlan,
  compilePendingAircraftBatchAmendment,
  computeEligibleBaseIdsForPlan,
  resolveEffectiveOwnServicesFromPlans,
} from './pendingPlanCompiler.js';

const WORLD_ID = asWorldId('w-test');
const AIRLINE_ID = asAirlineId('AIRLINE_PLAYER');
const BASE_A = asAirportId('APT_WST');
const BASE_B = asAirportId('APT_PAC');
const BASE_C = asAirportId('APT_TXH');

const REAL_A320: RealPhysicsAircraftType = {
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

const SYNTHETIC_R90: AircraftTypeFixture = {
  id: asAircraftTypeId('AC_REG_90'),
  modelCode: 'SYN-R90',
  manufacturer: 'AeroSynth',
  name: 'Regional 90',
  economySeats: 90,
  rangeMeters: 3_200_000,
  cruiseKmh: 760,
  turnaroundMinutes: 30,
  fuelBurnKgPerKmMilli: 1800,
  fixedFuelKgMilli: 220_000,
  maintenanceCentsPerBlockHour: 120_000,
  crewCentsPerBlockHour: 95_000,
  purchasePriceCents: '2800000000',
  minRunwayLengthMeters: 1650,
};

function makeParentBuyPlan(
  batchId: string,
  queueOrder: number,
  extraCommands: PendingPlanSummaryView['batch']['commands'] = [],
): PendingPlanSummaryView {
  return {
    batchId: asBatchId(batchId),
    queueOrder,
    planRevision: 1,
    expectedVersion: 0,
    label: null,
    estimatedOutflowCents: '5500000000',
    createdAircraftRefs: ['buy-1'],
    touchedAirportIds: [BASE_A],
    batch: {
      id: asBatchId(batchId),
      commands: [
        {
          id: asCommandId('cmd-buy-1'),
          worldId: WORLD_ID,
          airlineId: AIRLINE_ID,
          expectedVersion: 0,
          command: {
            kind: 'BuyAircraft',
            ref: 'buy-1',
            typeId: REAL_A320.id,
            baseId: BASE_A,
          },
        },
        ...extraCommands,
      ],
    },
  };
}

describe('pendingPlanCompiler', () => {
  it('maintains canonical intra-batch order when amending cabin, base, and schedule on a real-physics pending aircraft', () => {
    const customCabin: AircraftCabinConfig = {
      sections: [
        { seatClassId: 'standard_economy', seats: 144, abreast: 6 },
        { seatClassId: 'regional_business', seats: 16, abreast: 4 },
      ],
    };

    const parent = makeParentBuyPlan('batch-plan-1', 1, [
      {
        id: asCommandId('cmd-svc-old'),
        worldId: WORLD_ID,
        airlineId: AIRLINE_ID,
        expectedVersion: 0,
        command: {
          kind: 'UpsertService',
          serviceId: asServiceId('SVC_WST_PAC'),
          originId: BASE_A,
          destinationId: BASE_B,
          fareCents: 18000,
        },
      },
      {
        id: asCommandId('cmd-sched-old'),
        worldId: WORLD_ID,
        airlineId: AIRLINE_ID,
        expectedVersion: 0,
        command: {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'buy-1' },
          revision: {
            revisionId: asRevisionId('rev-old'),
            effectiveFromMinute: 10_080,
            rotations: [
              {
                rotationId: asRotationId('ROT_1'),
                aircraft: { batchRef: 'buy-1' },
                departureMinuteOfWeek: 480,
                legs: [
                  {
                    legId: 'L1',
                    serviceId: asServiceId('SVC_WST_PAC'),
                    dwellAfterArrivalMinutes: 45,
                  },
                ],
              },
            ],
          },
        },
      },
    ]);

    const amended = compilePendingAircraftBatchAmendment({
      parentPlan: parent,
      batchRef: 'buy-1',
      aircraftType: REAL_A320,
      worldId: WORLD_ID,
      airlineId: AIRLINE_ID,
      expectedVersion: 2,
      commandTag: 'test-1',
      nextBaseId: BASE_B,
      nextCabinConfig: customCabin,
    });

    expect(amended.commands.map((c) => c.command.kind)).toEqual([
      'BuyAircraft',
      'ReconfigureAircraftCabin',
      'UpsertService',
      'SetAircraftSchedule',
    ]);
    const buyCmd = amended.commands[0]?.command;
    expect(buyCmd?.kind === 'BuyAircraft' && buyCmd.baseId).toBe(BASE_B);
    const cabinCmd = amended.commands[1]?.command;
    expect(cabinCmd?.kind === 'ReconfigureAircraftCabin' && cabinCmd.cabinConfig).toEqual(
      customCabin,
    );
  });

  it('omits ReconfigureAircraftCabin when reverting to factory default or on legacy synthetic aircraft', () => {
    const customCabin: AircraftCabinConfig = {
      sections: [{ seatClassId: 'slimline_economy', seats: 180, abreast: 6 }],
    };

    const parentWithCabin = makeParentBuyPlan('batch-plan-2', 1, [
      {
        id: asCommandId('cmd-cabin-prev'),
        worldId: WORLD_ID,
        airlineId: AIRLINE_ID,
        expectedVersion: 0,
        command: {
          kind: 'ReconfigureAircraftCabin',
          aircraft: { batchRef: 'buy-1' },
          cabinConfig: customCabin,
        },
      },
    ]);

    // Reverting to factory layout omits ReconfigureAircraftCabin via shouldEmitCabinReconfiguration
    const reverted = compilePendingAircraftBatchAmendment({
      parentPlan: parentWithCabin,
      batchRef: 'buy-1',
      aircraftType: REAL_A320,
      worldId: WORLD_ID,
      airlineId: AIRLINE_ID,
      expectedVersion: 1,
      commandTag: 'revert',
      nextCabinConfig: getDefaultAircraftCabinConfig(REAL_A320),
    });
    expect(reverted.commands.map((c) => c.command.kind)).toEqual(['BuyAircraft']);

    // Legacy synthetic aircraft omits ReconfigureAircraftCabin even when cabinConfig is passed
    const syntheticResult = compilePendingAircraftBatchAmendment({
      parentPlan: makeParentBuyPlan('batch-syn', 1),
      batchRef: 'buy-1',
      aircraftType: SYNTHETIC_R90,
      worldId: WORLD_ID,
      airlineId: AIRLINE_ID,
      expectedVersion: 1,
      commandTag: 'syn',
      nextCabinConfig: customCabin,
    });
    expect(syntheticResult.commands.map((c) => c.command.kind)).toEqual(['BuyAircraft']);
  });

  it('computes eligible operating bases respecting queueOrder of EstablishBase and CloseBase plans', () => {
    const plan1EstablishB: PendingPlanSummaryView = {
      batchId: asBatchId('batch-1'),
      queueOrder: 1,
      planRevision: 1,
      expectedVersion: 0,
      label: null,
      estimatedOutflowCents: '1500000000',
      createdAircraftRefs: [],
      touchedAirportIds: [BASE_B],
      batch: {
        id: asBatchId('batch-1'),
        commands: [
          {
            id: asCommandId('cmd-est-b'),
            worldId: WORLD_ID,
            airlineId: AIRLINE_ID,
            expectedVersion: 0,
            command: { kind: 'EstablishBase', airportId: BASE_B },
          },
        ],
      },
    };
    const plan2Buy = makeParentBuyPlan('batch-2', 2);
    const plan3EstablishC: PendingPlanSummaryView = {
      ...plan1EstablishB,
      batchId: asBatchId('batch-3'),
      queueOrder: 3,
      touchedAirportIds: [BASE_C],
      batch: {
        id: asBatchId('batch-3'),
        commands: [
          {
            id: asCommandId('cmd-est-c'),
            worldId: WORLD_ID,
            airlineId: AIRLINE_ID,
            expectedVersion: 0,
            command: { kind: 'EstablishBase', airportId: BASE_C },
          },
        ],
      },
    };

    // At plan 2's queueOrder, BASE_A (committed) and BASE_B (plan 1) are eligible, NOT BASE_C (plan 3)
    const atPlan2 = computeEligibleBaseIdsForPlan({
      committedOperatingBaseIds: [BASE_A],
      homeAirportId: BASE_A,
      pendingPlans: [plan3EstablishC, plan2Buy, plan1EstablishB],
      targetPlanId: plan2Buy.batchId,
    });
    expect(atPlan2.ownedBaseIds).toEqual([BASE_A]);
    expect(atPlan2.plannedOnlyBaseIds).toEqual([BASE_B]);
    expect(atPlan2.allEligibleBaseIds).toEqual([BASE_A, BASE_B]);

    // At the tail (new plan), all three bases are eligible
    const atTail = computeEligibleBaseIdsForPlan({
      committedOperatingBaseIds: [BASE_A],
      homeAirportId: BASE_A,
      pendingPlans: [plan3EstablishC, plan2Buy, plan1EstablishB],
      targetPlanId: null,
    });
    expect(atTail.allEligibleBaseIds).toEqual([BASE_A, BASE_B, BASE_C]);
  });

  it('P1-1.5: compiles ADR-0012 queue_order-safe multi-aircraft submissions across plannedFleet, committed tails with PENDING plans, and fresh committed tails, while pruning orphaned >180m UpsertThroughServices', () => {
    const plan1Buy = makeParentBuyPlan('batch-buy-1', 1);
    const plan2CommittedPending: PendingPlanSummaryView = {
      batchId: asBatchId('batch-ac1-sched'),
      queueOrder: 2,
      planRevision: 3,
      expectedVersion: 0,
      label: 'Existing AC_0001 plan',
      estimatedOutflowCents: '0',
      createdAircraftRefs: [],
      touchedAirportIds: [BASE_A, BASE_B, BASE_C],
      batch: {
        id: asBatchId('batch-ac1-sched'),
        commands: [
          {
            id: asCommandId('cmd-old-thru'),
            worldId: WORLD_ID,
            airlineId: AIRLINE_ID,
            expectedVersion: 0,
            command: {
              kind: 'UpsertThroughService',
              throughServiceId: asThroughServiceId('THRU_WST_PAC_TXH'),
              legServiceIds: [asServiceId('SVC_WST_PAC'), asServiceId('SVC_PAC_TXH')],
              fareCents: 31000,
            },
          },
          {
            id: asCommandId('cmd-old-ac1'),
            worldId: WORLD_ID,
            airlineId: AIRLINE_ID,
            expectedVersion: 0,
            command: {
              kind: 'SetAircraftSchedule',
              aircraft: { aircraftId: asAircraftId('AC_0001') },
              revision: {
                revisionId: asRevisionId('rev-ac1-old'),
                effectiveFromMinute: 10080,
                rotations: [],
              },
            },
          },
        ],
      },
    };

    const plannedView: PlannedAircraftView = {
      planId: plan1Buy.batchId,
      batchRef: 'buy-1',
      planningKey: `${plan1Buy.batchId}:buy-1`,
      typeId: REAL_A320.id,
      plannedBaseId: BASE_A,
      configuredSeats: 174,
      purchasePriceCents: '5500000000',
      cabinRefitCostCents: '0',
      plannedScheduleRevision: null,
      effectiveFromMinute: 10080,
      plannedOccurrences: [],
    };

    const svcOut: CommandEnvelope = {
      id: asCommandId('cmd-svc-out'),
      worldId: WORLD_ID,
      airlineId: AIRLINE_ID,
      expectedVersion: 0,
      command: {
        kind: 'UpsertService',
        serviceId: asServiceId('SVC_WST_PAC'),
        originId: BASE_A,
        destinationId: BASE_B,
        fareCents: 19500,
      },
    };
    const svcRet: CommandEnvelope = {
      id: asCommandId('cmd-svc-ret'),
      worldId: WORLD_ID,
      airlineId: AIRLINE_ID,
      expectedVersion: 0,
      command: {
        kind: 'UpsertService',
        serviceId: asServiceId('SVC_PAC_WST'),
        originId: BASE_B,
        destinationId: BASE_A,
        fareCents: 19500,
      },
    };

    const makeRot = (ref: { aircraftId: ReturnType<typeof asAircraftId> } | { batchRef: string }, dep: number) => ({
      rotationId: asRotationId(`ROT_${String(dep)}`),
      aircraft: ref,
      departureMinuteOfWeek: dep,
      legs: [
        { legId: 'L1', serviceId: asServiceId('SVC_WST_PAC'), dwellAfterArrivalMinutes: 45 },
        { legId: 'L2', serviceId: asServiceId('SVC_PAC_WST'), dwellAfterArrivalMinutes: 45 },
      ],
    });

    const compiled = compileMultiAircraftSubmissionPlan({
      targets: [
        {
          kind: 'committed',
          aircraftId: asAircraftId('AC_0002'),
          rotations: [makeRot({ aircraftId: asAircraftId('AC_0002') }, 960)],
          effectiveFromMinute: 10080,
        },
        {
          kind: 'committed',
          aircraftId: asAircraftId('AC_0001'),
          rotations: [makeRot({ aircraftId: asAircraftId('AC_0001') }, 480)],
          effectiveFromMinute: 10080,
        },
        {
          kind: 'planned',
          plannedAircraft: plannedView,
          rotations: [makeRot({ batchRef: 'buy-1' }, 1920)],
          effectiveFromMinute: 10080,
        },
      ],
      pendingPlans: [plan2CommittedPending, plan1Buy],
      serviceEnvelopes: [svcOut, svcRet],
      throughServiceEnvelopes: [],
      worldId: WORLD_ID,
      airlineId: AIRLINE_ID,
      expectedVersion: 0,
      batchTag: 'ma-test',
    });

    // Sorted strictly by queueOrder ASC: plan 1 (buy-1) first, plan 2 (AC_0001) second!
    expect(compiled.amendItems.map((a) => a.batchId)).toEqual([
      'batch-buy-1',
      'batch-ac1-sched',
    ]);
    // Plan 1 embeds UpsertService[] in canonical order BEFORE SetAircraftSchedule({ batchRef: 'buy-1' })!
    expect(compiled.amendItems[0]?.batch.commands.map((c) => c.command.kind)).toEqual([
      'BuyAircraft',
      'UpsertService',
      'UpsertService',
      'SetAircraftSchedule',
    ]);
    // Plan 2 amends AC_0001 in-place and prunes orphaned UpsertThroughService('THRU_WST_PAC_TXH')!
    expect(compiled.amendItems[1]?.batch.commands.map((c) => c.command.kind)).toEqual([
      'UpsertService',
      'UpsertService',
      'SetAircraftSchedule',
    ]);
    // Trailing POST batch contains AC_0002
    expect(compiled.trailingBatch?.commands.map((c) => c.command.kind)).toEqual([
      'UpsertService',
      'UpsertService',
      'SetAircraftSchedule',
    ]);

    // Also verify 0-aircraft standalone commercial route projection
    const projected = resolveEffectiveOwnServicesFromPlans({
      committedServices: [],
      committedThroughServices: [],
      pendingPlans: [
        {
          batchId: asBatchId('batch-route-book'),
          queueOrder: 3,
          planRevision: 1,
          expectedVersion: 0,
          label: 'Route Book',
          estimatedOutflowCents: '0',
          createdAircraftRefs: [],
          touchedAirportIds: [BASE_A, BASE_B],
          batch: {
            id: asBatchId('batch-route-book'),
            commands: [svcOut, svcRet],
          },
        },
      ],
      airlineId: AIRLINE_ID,
    });
    expect(projected.services).toHaveLength(2);
    expect(projected.services.every((s) => s.isQueuedOnly && s.lifecycle === 'active')).toBe(true);
  });
});
