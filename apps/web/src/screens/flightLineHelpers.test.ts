import {
  asAircraftId,
  asAircraftTypeId,
  asAirlineId,
  asAirportId,
  asBatchId,
  asCommandId,
  asFlightLineId,
  asServiceId,
  asThroughServiceId,
  asWorldId,
  ceilToFiveMinutes,
  type AircraftTypeFixture,
  type FlightLineTemplate,
  type FlightLineView,
  type PendingPlanSummaryView,
  type PlannedAircraftView,
  type PublicAirportView,
  type RouteServiceView,
  type RouteThroughServiceView,
} from '@airline-tycoon/shared';
import { describe, expect, it } from 'vitest';
import {
  formatClockTimeOfDay,
  formatGanttHourTick,
  parseClockTimeInput,
} from '../i18n/format.js';
import {
  allocateFlightLineIdentifiers,
  applyFlightLineLegArrEdit,
  applyFlightLineLegDepEdit,
  buildCandidateTailGhostLayer,
  buildFlightLineCycleRotation,
  buildFlightLineDayRotations,
  buildFlightLineGhostOverlayOnTail,
  computeFlightLineCycleUtcDeparture,
  computeFlightLineDailyWaves,
  computeFlightLineTimings,
  computeGreedyAssignAllFitDays,
  deriveAirlineFlightPrefix,
  deriveApexSafeThroughCandidates,
  evaluateTailForFlightLine,
  expandSymmetricStopChain,
  formatCompactCabinFaresDisplay,
  formatFlightLineLegTimeSubtitle,
  getScheduledMinTurnaroundMinutes,
  packGanttRowSubLanes,
  parseFlightLineRotationId,
  resolveFlightLineActiveCabins,
  resolveFlightLineCycleAssignments,
  rotationBelongsToFlightLine,
  synthesizeLegacyFlightLines,
  type EffectiveTailSnapshot,
} from './flightLineHelpers.js';
import {
  compileDeleteFlightLineSubmissionPlan,
  compileFlightLineSubmissionPlan,
  compilePendingAircraftBatchAmendment,
  getCanonicalCommandRank,
} from './pendingPlanCompiler.js';

const WORLD_ID = asWorldId('w-fl-unit');
const AIRLINE_ID = asAirlineId('AIRLINE_PLAYER');

const PEK: PublicAirportView = {
  id: asAirportId('APT_PEK'),
  iataCode: 'PEK',
  icaoCode: 'ZBAA',
  name: 'Beijing Capital',
  city: 'Beijing',
  country: 'CN',
  region: 'APAC',
  latitudeMicrodeg: 40_080_000,
  longitudeMicrodeg: 116_584_000,
  elevationMeters: 35,
  populationCatchment: 21_000_000,
  incomeIndexBps: 12_000,
  tourismIndexBps: 12_000,
  runwayCount: 3,
  longestRunwayMeters: 3800,
  runwayEfficiencyBps: 8500,
  capacityProvenance: 'published',
  capacitySourceVersion: 'v1',
  movementsPerHour: 88,
  movementsPer15Minutes: 26,
  departureFeeCents: 150_000,
  arrivalFeeCents: 150_000,
  utcOffsetMinutes: 480,
};

const SHA: PublicAirportView = {
  ...PEK,
  id: asAirportId('APT_SHA'),
  iataCode: 'SHA',
  icaoCode: 'ZSSS',
  name: 'Shanghai Hongqiao',
  city: 'Shanghai',
  latitudeMicrodeg: 31_197_900,
  longitudeMicrodeg: 121_336_300,
};

const CAN: PublicAirportView = {
  ...PEK,
  id: asAirportId('APT_CAN'),
  iataCode: 'CAN',
  icaoCode: 'ZGGG',
  name: 'Guangzhou Baiyun',
  city: 'Guangzhou',
  latitudeMicrodeg: 23_392_400,
  longitudeMicrodeg: 113_298_800,
};

const JFK: PublicAirportView = {
  ...PEK,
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

const AIRPORT_BY_ID = new Map<string, PublicAirportView>([
  [PEK.id, PEK],
  [SHA.id, SHA],
  [CAN.id, CAN],
  [JFK.id, JFK],
]);

const NB_TYPE: AircraftTypeFixture = {
  id: asAircraftTypeId('AC_A320'),
  modelCode: 'A320',
  manufacturer: 'Airbus',
  name: 'Airbus A320neo',
  economySeats: 180,
  rangeMeters: 6_300_000,
  cruiseKmh: 840,
  turnaroundMinutes: 45,
  fuelBurnKgPerKmMilli: 2400,
  fixedFuelKgMilli: 250_000,
  maintenanceCentsPerBlockHour: 150_000,
  crewCentsPerBlockHour: 120_000,
  purchasePriceCents: '5000000000',
  minRunwayLengthMeters: 2100,
};

const WB_TYPE: AircraftTypeFixture = {
  ...NB_TYPE,
  id: asAircraftTypeId('AC_B789'),
  modelCode: 'B789',
  manufacturer: 'Boeing',
  name: 'Boeing 787-9',
  economySeats: 290,
  rangeMeters: 14_500_000,
  cruiseKmh: 900,
  turnaroundMinutes: 90,
};

function makeTail(overrides: Partial<EffectiveTailSnapshot>): EffectiveTailSnapshot {
  const id = overrides.aircraftId ?? asAircraftId('AC_0001');
  return {
    tailKey: overrides.tailKey ?? String(id),
    kind: overrides.kind ?? 'committed',
    aircraftId: overrides.kind === 'planned' ? null : id,
    plannedAircraft: overrides.plannedAircraft ?? null,
    aircraftRef: overrides.aircraftRef ?? { aircraftId: id },
    label: overrides.label ?? String(id),
    baseId: overrides.baseId ?? PEK.id,
    typeId: overrides.typeId ?? NB_TYPE.id,
    cabinConfig: overrides.cabinConfig,
    configuredSeats: overrides.configuredSeats ?? 180,
    rotations: overrides.rotations ?? [],
    earliestUnfrozenTransitionMinute: overrides.earliestUnfrozenTransitionMinute ?? 10_080,
    groundOccupancyUntilMinute: overrides.groundOccupancyUntilMinute ?? 0,
    frozenOccurrences: overrides.frozenOccurrences ?? [],
  };
}

describe('P1-1.6 Flight Line helpers, Ghost Overlay, and ADR 0013 Plan Compiler', () => {
  it('expands symmetric stop chains and generates strictly apex-safe ThroughService candidates', () => {
    const legs = expandSymmetricStopChain([PEK.id, SHA.id, CAN.id], [45, 60, 45, 60], 45);
    expect(legs.map((l) => `${l.originId}->${l.destinationId}`)).toEqual([
      'APT_PEK->APT_SHA',
      'APT_SHA->APT_CAN',
      'APT_CAN->APT_SHA',
      'APT_SHA->APT_PEK',
    ]);

    const ids = allocateFlightLineIdentifiers({
      existingFlightLines: [],
      existingServices: [],
      stopAirportIds: [PEK.id, SHA.id, CAN.id],
      airportById: AIRPORT_BY_ID,
      airlineName: 'Pacific Horizon',
    });
    expect(ids.flightLineId).toBe('FL_01');
    expect(ids.legFlightNumbers).toEqual(['PA101', 'PA102', 'PA103', 'PA104']);
    expect(ids.legServiceIds).toHaveLength(4);

    const timings = computeFlightLineTimings({
      stopAirportIds: [PEK.id, SHA.id, CAN.id],
      aircraftType: NB_TYPE,
      airportById: AIRPORT_BY_ID,
      timeReference: 'base_local',
      departureMinute: 480,
      legDwellMinutes: [45, 60, 45, 60],
      legFlightNumbers: ids.legFlightNumbers,
      legServiceIds: ids.legServiceIds,
      existingServices: [],
    });

    const through = deriveApexSafeThroughCandidates({
      flightLineId: ids.flightLineId,
      stopAirportIds: [PEK.id, SHA.id, CAN.id],
      legs: timings.legs,
      existingThroughServices: [],
      airportById: AIRPORT_BY_ID,
    });
    // Strictly outbound PEK->CAN and inbound CAN->PEK; NEVER SHA->CAN->SHA across apex CAN
    expect(through.map((o) => `${o.direction}:${o.originIata}->${o.destinationIata}`)).toEqual([
      'outbound:PEK->CAN',
      'inbound:CAN->PEK',
    ]);
  });

  it('allocates distinct ServiceIds for two Flight Lines on the same OD pair so fares & stats stay independent', () => {
    const fl1Ids = allocateFlightLineIdentifiers({
      existingFlightLines: [],
      existingServices: [],
      stopAirportIds: [PEK.id, CAN.id],
      airportById: AIRPORT_BY_ID,
      airlineName: 'Pacific Horizon',
    });
    const fl1: FlightLineView = {
      id: fl1Ids.flightLineId,
      airlineId: AIRLINE_ID,
      flightNumberPrefix: fl1Ids.flightNumberPrefix,
      legFlightNumbers: [...fl1Ids.legFlightNumbers],
      baseId: PEK.id,
      stopAirportIds: [PEK.id, CAN.id],
      aircraftTypeId: NB_TYPE.id,
      timeReference: 'base_local',
      departureMinute: 480,
      legDwellMinutes: [45, 45],
      activeWeekdays: [0, 1, 2, 3, 4, 5, 6],
      legServiceIds: [...fl1Ids.legServiceIds],
      throughDraftFares: [],
    };
    const svcOutId = fl1Ids.legServiceIds[0] ?? asServiceId('SVC_FALLBACK_1');
    const svcInId = fl1Ids.legServiceIds[1] ?? asServiceId('SVC_FALLBACK_2');
    const existingServices: RouteServiceView[] = [
      {
        id: svcOutId,
        airlineId: AIRLINE_ID,
        originId: PEK.id,
        destinationId: CAN.id,
        fareCents: '22000',
        lifecycle: 'active',
        discontinueEffectiveMinute: null,
      },
      {
        id: svcInId,
        airlineId: AIRLINE_ID,
        originId: CAN.id,
        destinationId: PEK.id,
        fareCents: '22000',
        lifecycle: 'active',
        discontinueEffectiveMinute: null,
      },
    ];

    const fl2Ids = allocateFlightLineIdentifiers({
      existingFlightLines: [fl1],
      existingServices,
      stopAirportIds: [PEK.id, CAN.id],
      airportById: AIRPORT_BY_ID,
      airlineName: 'Pacific Horizon',
    });
    expect(fl2Ids.flightLineId).toBe('FL_02');
    expect(fl2Ids.legServiceIds[0]).not.toBe(fl1Ids.legServiceIds[0]);
    expect(fl2Ids.legServiceIds[1]).not.toBe(fl1Ids.legServiceIds[1]);
  });

  it('derives schedule-based cycle ownership dynamically and evaluates >24h self-overlap & Ghost Overlay', () => {
    const flId = asFlightLineId('FL_LH');
    const legSvcs = [asServiceId('SVC_FLLH_PEK_JFK'), asServiceId('SVC_FLLH_JFK_PEK')];
    const timings = computeFlightLineTimings({
      stopAirportIds: [PEK.id, JFK.id],
      aircraftType: WB_TYPE,
      airportById: AIRPORT_BY_ID,
      timeReference: 'base_local',
      departureMinute: 600,
      legDwellMinutes: [90, 90],
      legFlightNumbers: ['PA501', 'PA502'],
      legServiceIds: legSvcs,
      existingServices: [],
    });
    expect(timings.isLongHaulOver24h).toBe(true);

    const longHaulFl: FlightLineView = {
      id: flId,
      airlineId: AIRLINE_ID,
      flightNumberPrefix: 'PA500',
      legFlightNumbers: ['PA501', 'PA502'],
      baseId: PEK.id,
      stopAirportIds: [PEK.id, JFK.id],
      aircraftTypeId: WB_TYPE.id,
      timeReference: 'base_local',
      departureMinute: 600,
      legDwellMinutes: [90, 90],
      activeWeekdays: [0, 1, 2, 3, 4, 5, 6],
      legServiceIds: legSvcs,
      throughDraftFares: [],
    };

    const tail1 = makeTail({
      aircraftId: asAircraftId('AC_0001'),
      typeId: WB_TYPE.id,
      configuredSeats: 290,
      rotations: [
        buildFlightLineCycleRotation({
          flightLineId: flId,
          weekdayIndex: 0, // Mon
          aircraftRef: { aircraftId: asAircraftId('AC_0001') },
          departureMinuteOfWeek: computeFlightLineCycleUtcDeparture({
            weekdayIndex: 0,
            departureMinute: 600,
            timeReference: 'base_local',
            baseUtcOffsetMinutes: PEK.utcOffsetMinutes,
          }),
          legServiceIds: legSvcs,
          legDwellMinutes: [90, 90],
        }),
      ],
    });

    const ownership = resolveFlightLineCycleAssignments({
      flightLines: [longHaulFl],
      tails: [tail1],
      airportById: AIRPORT_BY_ID,
    });
    expect(ownership.get(flId)?.ownerByWeekday[0]?.tailKey).toBe('AC_0001');
    expect(ownership.get(flId)?.ownerByWeekday[1]).toBeNull();
    expect(ownership.get(flId)?.assignedCount).toBe(1);

    // Evaluating Tuesday on tail1 while Monday is selected must report self_overlaps_prior_cycle
    const evalRes = evaluateTailForFlightLine({
      tail: tail1,
      flightLine: longHaulFl,
      legs: timings.legs,
      totalCycleMinutes: timings.totalCycleMinutes,
      selectedWeekdaysOnThisTail: [0],
      aircraftType: WB_TYPE,
      airportById: AIRPORT_BY_ID,
      serviceById: new Map(),
      nextBoundaryMinute: 10_080,
    });
    expect(evalRes.byWeekday[1]?.fits).toBe(false);
    expect(evalRes.byWeekday[1]?.conflict?.kind).toBe('self_overlaps_prior_cycle');
    expect(evalRes.byWeekday[2]?.fits).toBe(true); // Wednesday fits!

    // Greedy Assign All Fit Days on an empty widebody picks Mon/Wed/Fri (3 non-overlapping cycles)
    const emptyTail = makeTail({
      aircraftId: asAircraftId('AC_0002'),
      typeId: WB_TYPE.id,
      configuredSeats: 290,
    });
    const greedyDays = computeGreedyAssignAllFitDays({
      tail: emptyTail,
      flightLine: longHaulFl,
      legs: timings.legs,
      totalCycleMinutes: timings.totalCycleMinutes,
      candidateWeekdays: [0, 1, 2, 3, 4, 5, 6],
      alreadySelectedOnThisTail: [],
      aircraftType: WB_TYPE,
      airportById: AIRPORT_BY_ID,
      serviceById: new Map(),
      nextBoundaryMinute: 10_080,
    });
    expect(greedyDays).toEqual([0, 2, 4]);

    // Ghost overlay produces both ghost_fit and ghost_conflict bars
    const ghostOnTail = buildFlightLineGhostOverlayOnTail({
      flightLine: longHaulFl,
      legs: timings.legs,
      feasibilityByWeekday: evalRes.byWeekday,
      baseUtcOffsetMinutes: PEK.utcOffsetMinutes,
      displayOffsetMinutes: PEK.utcOffsetMinutes,
    });
    expect(ghostOnTail.some((b) => b.kind === 'ghost_conflict')).toBe(true);
    expect(ghostOnTail.some((b) => b.kind === 'ghost_fit')).toBe(true);

    const tailGhost = buildCandidateTailGhostLayer({
      tail: tail1,
      aircraftType: WB_TYPE,
      airportById: AIRPORT_BY_ID,
      serviceById: new Map(),
      displayOffsetMinutes: PEK.utcOffsetMinutes,
      currentSimMinute: 10_080,
    });
    expect(tailGhost.some((b) => b.kind === 'ghost_flight')).toBe(true);
  });

  it('compiles 0-tail saves without UpsertThroughService, enforces canonical rank, preserves Flight Lines on Fleet cabin amendments, and clamps deletions', () => {
    const flId = asFlightLineId('FL_01');
    const svcs = [
      asServiceId('SVC_FL01_PEK_SHA'),
      asServiceId('SVC_FL01_SHA_CAN'),
      asServiceId('SVC_FL01_CAN_SHA'),
      asServiceId('SVC_FL01_SHA_PEK'),
    ];
    const timings = computeFlightLineTimings({
      stopAirportIds: [PEK.id, SHA.id, CAN.id],
      aircraftType: NB_TYPE,
      airportById: AIRPORT_BY_ID,
      timeReference: 'base_local',
      departureMinute: 480,
      legDwellMinutes: [45, 60, 45, 60],
      legFlightNumbers: ['PA101', 'PA102', 'PA103', 'PA104'],
      legServiceIds: svcs,
      existingServices: [],
    });
    const throughOffers = deriveApexSafeThroughCandidates({
      flightLineId: flId,
      stopAirportIds: [PEK.id, SHA.id, CAN.id],
      legs: timings.legs,
      existingThroughServices: [],
      airportById: AIRPORT_BY_ID,
    });
    const template: FlightLineTemplate = {
      id: flId,
      flightNumberPrefix: 'PA100',
      legFlightNumbers: ['PA101', 'PA102', 'PA103', 'PA104'],
      baseId: PEK.id,
      stopAirportIds: [PEK.id, SHA.id, CAN.id],
      aircraftTypeId: NB_TYPE.id,
      timeReference: 'base_local',
      departureMinute: 480,
      legDwellMinutes: [45, 60, 45, 60],
      activeWeekdays: [0, 2, 4],
      legServiceIds: svcs,
      throughDraftFares: throughOffers.map((o) => ({
        chainKey: o.chainKey,
        throughServiceId: o.throughServiceId,
        legServiceIds: [...o.serviceIds],
        fareCents: o.fareCents,
        enabled: true,
      })),
    };

    // 1. 0-tail save emits UpsertService[] + UpsertFlightLine and NO UpsertThroughService
    const zeroTailPlan = compileFlightLineSubmissionPlan({
      flightLine: template,
      previousFlightLine: null,
      legs: timings.legs,
      throughOffers,
      allTails: [],
      ownerTailKeyByWeekday: { 0: null, 2: null, 4: null },
      pendingPlans: [],
      existingThroughServices: [],
      baseUtcOffsetMinutes: PEK.utcOffsetMinutes,
      nextBoundaryMinute: 10_080,
      worldId: WORLD_ID,
      airlineId: AIRLINE_ID,
      expectedVersion: 1,
      batchTag: 'zero',
    });
    expect(zeroTailPlan.amendItems).toHaveLength(0);
    expect(zeroTailPlan.trailingBatch).not.toBeNull();
    const zeroKinds = zeroTailPlan.trailingBatch?.commands.map((c) => c.command.kind) ?? [];
    expect(zeroKinds).toEqual([
      'UpsertService',
      'UpsertService',
      'UpsertService',
      'UpsertService',
      'UpsertFlightLine',
    ]);

    // 2. Planned tail assignment puts BuyAircraft -> UpsertService[] -> UpsertFlightLine -> UpsertThroughService[] -> SetAircraftSchedule in exact canonical rank order
    const plannedTailView: PlannedAircraftView = {
      planId: asBatchId('plan-buy-1'),
      batchRef: 'buy-1',
      planningKey: 'plan-buy-1:buy-1',
      typeId: NB_TYPE.id,
      plannedBaseId: PEK.id,
      configuredSeats: 180,
      purchasePriceCents: '5000000000',
      cabinRefitCostCents: '0',
      plannedScheduleRevision: null,
      effectiveFromMinute: 10_080,
      plannedOccurrences: [],
    };
    const buyPlan: PendingPlanSummaryView = {
      batchId: asBatchId('plan-buy-1'),
      queueOrder: 0,
      planRevision: 1,
      expectedVersion: 1,
      label: 'Buy A320',
      estimatedOutflowCents: '5000000000',
      createdAircraftRefs: ['buy-1'],
      touchedAirportIds: [PEK.id],
      batch: {
        id: asBatchId('plan-buy-1'),
        commands: [
          {
            id: asCommandId('cmd-buy-1'),
            worldId: WORLD_ID,
            airlineId: AIRLINE_ID,
            expectedVersion: 1,
            command: {
              kind: 'BuyAircraft',
              ref: 'buy-1',
              typeId: NB_TYPE.id,
              baseId: PEK.id,
            },
          },
        ],
      },
    };
    const plannedTail = makeTail({
      tailKey: 'planned:plan-buy-1:buy-1',
      kind: 'planned',
      plannedAircraft: plannedTailView,
      aircraftRef: { batchRef: 'buy-1' },
      label: 'buy-1',
    });

    const assignedPlan = compileFlightLineSubmissionPlan({
      flightLine: template,
      previousFlightLine: null,
      legs: timings.legs,
      throughOffers,
      allTails: [plannedTail],
      ownerTailKeyByWeekday: { 0: plannedTail.tailKey, 2: null, 4: null },
      pendingPlans: [buyPlan],
      existingThroughServices: [],
      baseUtcOffsetMinutes: PEK.utcOffsetMinutes,
      nextBoundaryMinute: 10_080,
      worldId: WORLD_ID,
      airlineId: AIRLINE_ID,
      expectedVersion: 1,
      batchTag: 'assign',
    });
    expect(assignedPlan.trailingBatch).toBeNull();
    expect(assignedPlan.amendItems).toHaveLength(1);
    const firstAmend = assignedPlan.amendItems[0];
    expect(firstAmend).toBeDefined();
    const amendedCmds = firstAmend?.batch.commands ?? [];
    for (let i = 1; i < amendedCmds.length; i += 1) {
      const cur = amendedCmds[i];
      const prev = amendedCmds[i - 1];
      if (cur && prev) {
        expect(getCanonicalCommandRank(cur)).toBeGreaterThanOrEqual(getCanonicalCommandRank(prev));
      }
    }
    expect(amendedCmds.some((c) => c.command.kind === 'UpsertFlightLine')).toBe(true);
    expect(amendedCmds.some((c) => c.command.kind === 'UpsertThroughService')).toBe(true);

    // 3. FleetScreen base amendment preserves UpsertFlightLine inside the parent plan
    const fleetAmended = compilePendingAircraftBatchAmendment({
      parentPlan: { ...buyPlan, batch: firstAmend?.batch ?? buyPlan.batch },
      batchRef: 'buy-1',
      aircraftType: NB_TYPE,
      worldId: WORLD_ID,
      airlineId: AIRLINE_ID,
      expectedVersion: 1,
      commandTag: 'rebase',
      nextBaseId: SHA.id,
    });
    expect(fleetAmended.commands.some((c) => c.command.kind === 'UpsertFlightLine')).toBe(true);

    // 4. Delete Flight Line clamps affected tail & service cancellations to earliestUnfrozenTransitionMinute
    const committedTail = makeTail({
      aircraftId: asAircraftId('AC_0001'),
      earliestUnfrozenTransitionMinute: 14_400,
      rotations: [
        buildFlightLineCycleRotation({
          flightLineId: flId,
          weekdayIndex: 0,
          aircraftRef: { aircraftId: asAircraftId('AC_0001') },
          departureMinuteOfWeek: 0,
          legServiceIds: svcs,
          legDwellMinutes: [45, 60, 45, 60],
        }),
      ],
    });
    const activeThru: RouteThroughServiceView = {
      id: asThroughServiceId('THRU_FL01_PEK_SHA_CAN'),
      airlineId: AIRLINE_ID,
      legServiceIds: svcs.slice(0, 2),
      fareCents: '35000',
      lifecycle: 'active',
      discontinueEffectiveMinute: null,
    };
    const delPlan = compileDeleteFlightLineSubmissionPlan({
      flightLine: { ...template, airlineId: AIRLINE_ID, throughDraftFares: template.throughDraftFares ?? [] },
      isPersisted: true,
      otherFlightLines: [],
      allTails: [committedTail],
      pendingPlans: [],
      existingThroughServices: [activeThru],
      nextBoundaryMinute: 10_080,
      worldId: WORLD_ID,
      airlineId: AIRLINE_ID,
      expectedVersion: 1,
      batchTag: 'del1',
    });
    expect(delPlan.trailingBatch).not.toBeNull();
    const delCmds = delPlan.trailingBatch?.commands ?? [];
    const schedCmd = delCmds.find((c) => c.command.kind === 'SetAircraftSchedule');
    const cancelThruCmd = delCmds.find((c) => c.command.kind === 'CancelThroughService');
    const cancelSvcCmd = delCmds.find((c) => c.command.kind === 'CancelService');
    expect(schedCmd?.command.kind === 'SetAircraftSchedule' && schedCmd.command.revision.effectiveFromMinute).toBe(14_400);
    expect(cancelThruCmd?.command.kind === 'CancelThroughService' && cancelThruCmd.command.effectiveFromMinute).toBe(14_400);
    expect(cancelSvcCmd?.command.kind === 'CancelService' && cancelSvcCmd.command.effectiveFromMinute).toBe(14_400);
    expect(delCmds.some((c) => c.command.kind === 'DeleteFlightLine')).toBe(true);
  });

  it('P1-1.6a: packs overlapping >24h carry-in return legs and new outbound departure legs into non-overlapping horizontal sub-lanes', () => {
    // Non-overlapping <24h day stays in 1 single sub-lane
    const shortHaul = packGanttRowSubLanes([
      { id: 'PA101', startMinOfDay: 480, endMinOfDay: 660, laneGroup: 10 },
      { id: 'PA102', startMinOfDay: 720, endMinOfDay: 900, laneGroup: 10 },
    ]);
    expect(shortHaul.laneCount).toBe(1);
    expect(shortHaul.items.every((it) => it.laneIndex === 0)).toBe(true);

    // >24h daily cycle (JFK<->LHR<->IST<->KWI): carry-in PA104..PA106 (00:00..13:37, laneGroup 9)
    // overlaps today's outbound PA101 (08:00..15:01, laneGroup 10) -> must pack into 2 distinct sub-lanes
    const longHaul = packGanttRowSubLanes([
      { id: 'PA104', startMinOfDay: 0, endMinOfDay: 210, laneGroup: 9 },
      { id: 'PA105', startMinOfDay: 255, endMinOfDay: 465, laneGroup: 9 },
      { id: 'PA106', startMinOfDay: 510, endMinOfDay: 817, laneGroup: 9 },
      { id: 'PA101', startMinOfDay: 480, endMinOfDay: 901, laneGroup: 10 },
      { id: 'PA102', startMinOfDay: 946, endMinOfDay: 1180, laneGroup: 10 },
    ]);
    expect(longHaul.laneCount).toBe(2);

    const laneById = new Map(longHaul.items.map((it) => [it.bar.id, it.laneIndex] as const));
    // Yesterday's carry-in legs all stay cleanly aligned on upper Sub-Lane 0
    expect(laneById.get('PA104')).toBe(0);
    expect(laneById.get('PA105')).toBe(0);
    expect(laneById.get('PA106')).toBe(0);
    // Today's outbound legs all stay cleanly aligned on lower Sub-Lane 1
    expect(laneById.get('PA101')).toBe(1);
    expect(laneById.get('PA102')).toBe(1);
  });

  it('P1-1.6c: edits per-leg Dep & Arr independently with dual timezones, cascade toggle, and auto-summed through-fares', () => {
    const flId = asFlightLineId('FL_01');
    const svcs = [
      asServiceId('SVC_FL01_PEK_SHA'),
      asServiceId('SVC_FL01_SHA_CAN'),
      asServiceId('SVC_FL01_CAN_SHA'),
      asServiceId('SVC_FL01_SHA_PEK'),
    ];
    const baseTimings = computeFlightLineTimings({
      stopAirportIds: [PEK.id, SHA.id, CAN.id],
      aircraftType: NB_TYPE,
      airportById: AIRPORT_BY_ID,
      timeReference: 'base_local',
      departureMinute: 480, // 08:00 PEK
      legDwellMinutes: [75, 60, 45, 45],
      legExtraFlightMinutes: [0, 0, 0, 0],
      legFlightNumbers: ['PA101', 'PA102', 'PA103', 'PA104'],
      legServiceIds: svcs,
      existingServices: [],
      legOverrides: {
        0: { fareDollars: '150' },
        1: { fareDollars: '180' },
        2: { fareDollars: '190' },
        3: { fareDollars: '160' },
      },
    });
    const leg0 = baseTimings.legs[0];
    const leg1 = baseTimings.legs[1];
    expect(leg0).toBeDefined();
    expect(leg1).toBeDefined();
    if (!leg0 || !leg1) return;

    // 1. Editing Leg 1 Dep shifts Flight Line departureMinute
    const dep0Res = applyFlightLineLegDepEdit({
      legIndex: 0,
      targetMinuteOfDay: 540, // 09:00
      inputTimeMode: 'airport_local',
      timeReference: 'base_local',
      baseUtcOffsetMinutes: PEK.utcOffsetMinutes,
      departureMinute: 480,
      legDwellMinutes: [75, 60, 45, 45],
      legs: baseTimings.legs,
      minTurnaroundMinutes: NB_TYPE.turnaroundMinutes,
      cascadeDwells: true,
    });
    expect(dep0Res.departureMinute).toBe(540);
    expect(dep0Res.legDwellMinutes).toEqual([75, 60, 45, 45]);

    // 2. Editing Leg 2 Dep adjusts preceding turnaround dwell (clamped to >= minTurnaroundMinutes)
    const dep1EarlierRes = applyFlightLineLegDepEdit({
      legIndex: 1,
      targetMinuteOfDay: leg1.depLocalMinuteOfDay - 60, // tries to drop 75m dwell -> 15m -> clamped to 45m
      inputTimeMode: 'airport_local',
      timeReference: 'base_local',
      baseUtcOffsetMinutes: PEK.utcOffsetMinutes,
      departureMinute: 480,
      legDwellMinutes: [75, 60, 45, 45],
      legs: baseTimings.legs,
      minTurnaroundMinutes: NB_TYPE.turnaroundMinutes,
      cascadeDwells: true,
    });
    expect(dep1EarlierRes.departureMinute).toBe(480);
    expect(dep1EarlierRes.legDwellMinutes[0]).toBe(45);

    // 3. Editing Leg 1 Arr with cascadeDwells=OFF stretches extraFlightMinutes & absorbs slack from legDwellMinutes[0]
    const arr0AbsorbRes = applyFlightLineLegArrEdit({
      legIndex: 0,
      targetMinuteOfDay: leg0.arrLocalMinuteOfDay + 20,
      inputTimeMode: 'airport_local',
      legExtraFlightMinutes: [0, 0, 0, 0],
      legDwellMinutes: [75, 60, 45, 45],
      legs: baseTimings.legs,
      minTurnaroundMinutes: NB_TYPE.turnaroundMinutes,
      cascadeDwells: false,
    });
    expect(arr0AbsorbRes.legExtraFlightMinutes[0]).toBe(20);
    expect(arr0AbsorbRes.legDwellMinutes[0]).toBe(55); // 75 - 20 = 55 >= 45m turnaround -> Leg 2 dep stays fixed!

    // 4. Editing Leg 1 Arr with cascadeDwells=ON keeps dwell unchanged (shifting downstream legs) and clamps to maxExtraFlightMinutes
    const arr0CascadeRes = applyFlightLineLegArrEdit({
      legIndex: 0,
      targetMinuteOfDay: leg0.arrLocalMinuteOfDay + 200,
      inputTimeMode: 'airport_local',
      legExtraFlightMinutes: [0, 0, 0, 0],
      legDwellMinutes: [75, 60, 45, 45],
      legs: baseTimings.legs,
      minTurnaroundMinutes: NB_TYPE.turnaroundMinutes,
      cascadeDwells: true,
    });
    expect(arr0CascadeRes.legExtraFlightMinutes[0]).toBe(leg0.maxExtraFlightMinutes);
    expect(arr0CascadeRes.legDwellMinutes[0]).toBe(75);

    // 5. Dual timezones on cross-timezone PEK (UTC+08:00) -> JFK (UTC-05:00)
    const lhTimings = computeFlightLineTimings({
      stopAirportIds: [PEK.id, JFK.id],
      aircraftType: WB_TYPE,
      airportById: AIRPORT_BY_ID,
      timeReference: 'base_local',
      departureMinute: 600, // 10:00 PEK = 02:00 UTC
      legDwellMinutes: [90, 90],
      legExtraFlightMinutes: [15, 0],
      legFlightNumbers: ['PA501', 'PA502'],
      legServiceIds: [asServiceId('SVC_PJ'), asServiceId('SVC_JP')],
      existingServices: [],
    });
    const pj = lhTimings.legs[0];
    expect(pj).toBeDefined();
    if (!pj) return;
    expect(pj.extraFlightMinutes).toBe(15);
    expect(pj.blockMinutes).toBe(pj.minBlockMinutes + 15);
    expect(pj.originUtcOffsetMinutes).toBe(480);
    expect(pj.destinationUtcOffsetMinutes).toBe(-300);
    // Ref Axis (PEK +480m) vs Airport Local (JFK -300m) differ by exactly 13 hours (780m)
    const refArrTotal = pj.arrRefDayOffset * 1440 + pj.arrRefMinuteOfDay;
    const localArrTotal = pj.arrLocalDayOffset * 1440 + pj.arrLocalMinuteOfDay;
    expect(refArrTotal - localArrTotal).toBe(780);

    // 6. Auto-summed through-fares: outbound = $150 + $180 = $330 (33000c); inbound = $190 + $160 = $350 (35000c)
    const throughOffers = deriveApexSafeThroughCandidates({
      flightLineId: flId,
      stopAirportIds: [PEK.id, SHA.id, CAN.id],
      legs: baseTimings.legs,
      existingThroughServices: [],
      airportById: AIRPORT_BY_ID,
    });
    expect(throughOffers.find((o) => o.direction === 'outbound')?.fareCents).toBe(33_000);
    expect(throughOffers.find((o) => o.direction === 'inbound')?.fareCents).toBe(35_000);

    const tail = makeTail({ aircraftId: asAircraftId('AC_0001') });
    const compiled = compileFlightLineSubmissionPlan({
      flightLine: {
        id: flId,
        flightNumberPrefix: 'PA100',
        legFlightNumbers: ['PA101', 'PA102', 'PA103', 'PA104'],
        baseId: PEK.id,
        stopAirportIds: [PEK.id, SHA.id, CAN.id],
        aircraftTypeId: NB_TYPE.id,
        timeReference: 'base_local',
        departureMinute: 480,
        legDwellMinutes: [75, 60, 45, 45],
        legExtraFlightMinutes: [20, 0, 0, 0],
        activeWeekdays: [0],
        legServiceIds: svcs,
        throughDraftFares: [],
      },
      previousFlightLine: null,
      legs: baseTimings.legs,
      throughOffers,
      allTails: [tail],
      ownerTailKeyByWeekday: { 0: tail.tailKey },
      pendingPlans: [],
      existingThroughServices: [],
      baseUtcOffsetMinutes: PEK.utcOffsetMinutes,
      nextBoundaryMinute: 10_080,
      worldId: WORLD_ID,
      airlineId: AIRLINE_ID,
      expectedVersion: 1,
      batchTag: 'p116c',
    });
    const cmds = compiled.trailingBatch?.commands ?? [];
    const thruCmds = cmds.filter((c) => c.command.kind === 'UpsertThroughService');
    expect(thruCmds).toHaveLength(2);
    expect(
      thruCmds
        .map((c) => (c.command.kind === 'UpsertThroughService' ? c.command.fareCents : 0))
        .sort((a, b) => a - b),
    ).toEqual([33_000, 35_000]);
    const schedCmd = cmds.find((c) => c.command.kind === 'SetAircraftSchedule');
    expect(
      schedCmd?.command.kind === 'SetAircraftSchedule' &&
        schedCmd.command.revision.rotations[0]?.legs[0]?.extraFlightMinutes,
    ).toBe(20);
    expect(
      schedCmd?.command.kind === 'SetAircraftSchedule' &&
        schedCmd.command.revision.rotations[0]?.legs[1]?.extraFlightMinutes,
    ).toBeUndefined();
  });

  it('P1-1.6f: quantizes player-scheduled timings up onto the 5-minute grid and formats 12h/24h clocks cleanly', () => {
    expect(ceilToFiveMinutes(24)).toBe(25);
    expect(ceilToFiveMinutes(32)).toBe(35);
    expect(ceilToFiveMinutes(38)).toBe(40);
    expect(ceilToFiveMinutes(45)).toBe(45);

    const oddTurnAc: AircraftTypeFixture = { ...NB_TYPE, turnaroundMinutes: 32 };
    expect(getScheduledMinTurnaroundMinutes(oddTurnAc)).toBe(35);

    const snappedTimings = computeFlightLineTimings({
      stopAirportIds: [PEK.id, SHA.id],
      aircraftType: oddTurnAc,
      airportById: AIRPORT_BY_ID,
      timeReference: 'base_local',
      departureMinute: 483, // 08:03 -> snaps up to 08:05 (485)
      legDwellMinutes: [32, 32],
      legFlightNumbers: ['PA101', 'PA102'],
      legServiceIds: [asServiceId('SVC_1'), asServiceId('SVC_2')],
      existingServices: [],
      snapToFiveMinuteGrid: true,
    });
    for (const leg of snappedTimings.legs) {
      expect(leg.blockMinutes % 5).toBe(0);
      expect(leg.dwellAfterArrivalMinutes).toBe(35);
      expect(leg.depRefMinuteOfDay % 5).toBe(0);
      expect(leg.arrRefMinuteOfDay % 5).toBe(0);
      expect(leg.blockMinutes).toBe(ceilToFiveMinutes(leg.minBlockMinutes));
      expect(leg.extraFlightMinutes).toBe(leg.blockMinutes - leg.minBlockMinutes);
    }

    // 12h/24h formatting and parser round-up
    expect(formatClockTimeOfDay(0, '24h')).toBe('00:00');
    expect(formatClockTimeOfDay(0, '12h')).toBe('12:00 AM');
    expect(formatClockTimeOfDay(720, '12h')).toBe('12:00 PM');
    expect(formatClockTimeOfDay(870, '12h')).toBe('2:30 PM');
    expect(formatGanttHourTick(0, '12h')).toBe('12a');
    expect(formatGanttHourTick(14, '12h')).toBe('2p');
    expect(formatGanttHourTick(14, '24h')).toBe('14:00');
    expect(parseClockTimeInput('8:03', '24h')).toBe(485); // 08:05
    expect(parseClockTimeInput('0805', '24h')).toBe(485);
    expect(parseClockTimeInput('23:57', '24h')).toBe(0); // wraps 1440 -> 00:00
    expect(parseClockTimeInput('2:12 pm', '12h', 'AM')).toBe(855); // 14:15
  });

  it('RT-4c: formats offset-free cross-timezone Dep/Arr subtitles (omitting same-timezone legs) and preserves Axis/Edit invariance', () => {
    // 1. Same timezone (PKX UTC+08:00 <-> PVG UTC+08:00 under Axis = PKX): 0 subtitles
    expect(
      formatFlightLineLegTimeSubtitle({
        airportIata: 'PKX',
        airportUtcOffsetMinutes: 480,
        isBaseAirport: true,
        baseIata: 'PKX',
        baseUtcOffsetMinutes: 480,
        localMinuteOfDay: 1280,
        localDayOffset: 0,
        baseMinuteOfDay: 1280,
        baseDayOffset: 0,
        utcMinuteOfDay: 800,
        utcDayOffset: 0,
        axisTimeReference: 'base_local',
        inputTimeMode: 'airport_local',
        timeFormat: '24h',
      }),
    ).toBeNull();
    expect(
      formatFlightLineLegTimeSubtitle({
        airportIata: 'PVG',
        airportUtcOffsetMinutes: 480,
        isBaseAirport: false,
        baseIata: 'PKX',
        baseUtcOffsetMinutes: 480,
        localMinuteOfDay: 1390,
        localDayOffset: 0,
        baseMinuteOfDay: 1390,
        baseDayOffset: 0,
        utcMinuteOfDay: 910,
        utcDayOffset: 0,
        axisTimeReference: 'base_local',
        inputTimeMode: 'airport_local',
        timeFormat: '24h',
      }),
    ).toBeNull();

    // 2. Cross-timezone PA401 PKX (UTC+08:00) -> ICN (UTC+09:00), 1h 30m, dep 21:20 PKX (13:20 UTC), arr 23:50 ICN (22:50 PKX, 14:50 UTC)
    // - Edit = Airport Local, Axis = PKX: Arr at ICN shows `PKX 22:50` (zero `UTC+08:00`/`UTC+09:00` text)
    expect(
      formatFlightLineLegTimeSubtitle({
        airportIata: 'ICN',
        airportUtcOffsetMinutes: 540,
        isBaseAirport: false,
        baseIata: 'PKX',
        baseUtcOffsetMinutes: 480,
        localMinuteOfDay: 1430,
        localDayOffset: 0,
        baseMinuteOfDay: 1370,
        baseDayOffset: 0,
        utcMinuteOfDay: 890,
        utcDayOffset: 0,
        axisTimeReference: 'base_local',
        inputTimeMode: 'airport_local',
        timeFormat: '24h',
      }),
    ).toBe('PKX 22:50');

    // - Edit = Airport Local, Axis = UTC: Dep at PKX shows `UTC 13:20`; Arr at ICN shows `UTC 14:50 · PKX 22:50`
    expect(
      formatFlightLineLegTimeSubtitle({
        airportIata: 'PKX',
        airportUtcOffsetMinutes: 480,
        isBaseAirport: true,
        baseIata: 'PKX',
        baseUtcOffsetMinutes: 480,
        localMinuteOfDay: 1280,
        localDayOffset: 0,
        baseMinuteOfDay: 1280,
        baseDayOffset: 0,
        utcMinuteOfDay: 800,
        utcDayOffset: 0,
        axisTimeReference: 'utc',
        inputTimeMode: 'airport_local',
        timeFormat: '24h',
      }),
    ).toBe('UTC 13:20');
    expect(
      formatFlightLineLegTimeSubtitle({
        airportIata: 'ICN',
        airportUtcOffsetMinutes: 540,
        isBaseAirport: false,
        baseIata: 'PKX',
        baseUtcOffsetMinutes: 480,
        localMinuteOfDay: 1430,
        localDayOffset: 0,
        baseMinuteOfDay: 1370,
        baseDayOffset: 0,
        utcMinuteOfDay: 890,
        utcDayOffset: 0,
        axisTimeReference: 'utc',
        inputTimeMode: 'airport_local',
        timeFormat: '24h',
      }),
    ).toBe('UTC 14:50 · PKX 22:50');

    // - Edit = Ref Axis: shows `<AirportIATA> <AirportLocalTime>` (no UTC offset strings)
    expect(
      formatFlightLineLegTimeSubtitle({
        airportIata: 'ICN',
        airportUtcOffsetMinutes: 540,
        isBaseAirport: false,
        baseIata: 'PKX',
        baseUtcOffsetMinutes: 480,
        localMinuteOfDay: 1430,
        localDayOffset: 0,
        baseMinuteOfDay: 1370,
        baseDayOffset: 0,
        utcMinuteOfDay: 890,
        utcDayOffset: 0,
        axisTimeReference: 'base_local',
        inputTimeMode: 'reference',
        timeFormat: '24h',
      }),
    ).toBe('ICN 23:50');
    expect(
      formatFlightLineLegTimeSubtitle({
        airportIata: 'PKX',
        airportUtcOffsetMinutes: 480,
        isBaseAirport: true,
        baseIata: 'PKX',
        baseUtcOffsetMinutes: 480,
        localMinuteOfDay: 1280,
        localDayOffset: 0,
        baseMinuteOfDay: 1280,
        baseDayOffset: 0,
        utcMinuteOfDay: 800,
        utcDayOffset: 0,
        axisTimeReference: 'utc',
        inputTimeMode: 'reference',
        timeFormat: '24h',
      }),
    ).toBe('PKX 21:20');

    // 3. 12h format + day rollover (+1)
    expect(
      formatFlightLineLegTimeSubtitle({
        airportIata: 'HKG',
        airportUtcOffsetMinutes: 480,
        isBaseAirport: false,
        baseIata: 'JFK',
        baseUtcOffsetMinutes: -300,
        localMinuteOfDay: 150,
        localDayOffset: 1,
        baseMinuteOfDay: 810,
        baseDayOffset: 0,
        utcMinuteOfDay: 1110,
        utcDayOffset: 0,
        axisTimeReference: 'base_local',
        inputTimeMode: 'reference',
        timeFormat: '12h',
      }),
    ).toBe('HKG 2:30 AM+1');

    // 4. Axis invariance on computeFlightLineTimings & applyFlightLineLegDepEdit (PKX +08:00 <-> ICN +09:00)
    const pkxAp: PublicAirportView = {
      ...PEK,
      id: asAirportId('APT_PKX'),
      iataCode: 'PKX',
      utcOffsetMinutes: 480,
      latitudeMicrodeg: 39_509_800,
      longitudeMicrodeg: 116_410_500,
    };
    const icnAp: PublicAirportView = {
      ...PEK,
      id: asAirportId('APT_ICN'),
      iataCode: 'ICN',
      utcOffsetMinutes: 540,
      latitudeMicrodeg: 37_469_100,
      longitudeMicrodeg: 126_450_500,
    };
    const apMap = new Map<string, PublicAirportView>([
      [pkxAp.id, pkxAp],
      [icnAp.id, icnAp],
    ]);
    const baseTimings = computeFlightLineTimings({
      stopAirportIds: [pkxAp.id, icnAp.id],
      aircraftType: NB_TYPE,
      airportById: apMap,
      timeReference: 'base_local',
      axisTimeReference: 'base_local',
      departureMinute: 1280, // 21:20 PKX = 13:20 UTC
      legDwellMinutes: [40, 40],
      legFlightNumbers: ['PA401', 'PA402'],
      legServiceIds: ['SVC_PA401', 'SVC_PA402'],
      existingServices: [],
      snapToFiveMinuteGrid: true,
    });
    const utcAxisTimings = computeFlightLineTimings({
      stopAirportIds: [pkxAp.id, icnAp.id],
      aircraftType: NB_TYPE,
      airportById: apMap,
      timeReference: 'base_local',
      axisTimeReference: 'utc',
      departureMinute: 1280, // 21:20 PKX = 13:20 UTC
      legDwellMinutes: [40, 40],
      legFlightNumbers: ['PA401', 'PA402'],
      legServiceIds: ['SVC_PA401', 'SVC_PA402'],
      existingServices: [],
      snapToFiveMinuteGrid: true,
    });
    // Physical Airport Local & UTC clocks are 100% invariant when switching Axis Base Local <-> UTC!
    expect(baseTimings.legs[0]?.depLocalMinuteOfDay).toBe(1280);
    expect(utcAxisTimings.legs[0]?.depLocalMinuteOfDay).toBe(1280);
    expect(utcAxisTimings.legs[0]?.depLocalDayOffset).toBe(0);
    expect(utcAxisTimings.legs[0]?.arrLocalMinuteOfDay).toBe(baseTimings.legs[0]?.arrLocalMinuteOfDay);
    expect(utcAxisTimings.legs[0]?.depUtcMinuteOfDay).toBe(800); // 13:20 UTC
    expect(baseTimings.legs[0]?.depRefMinuteOfDay).toBe(1280); // 21:20 PKX
    expect(utcAxisTimings.legs[0]?.depRefMinuteOfDay).toBe(800); // 13:20 UTC

    // Editing Leg 0 Dep while Axis = UTC converts back accurately to base_local anchor
    const editLocalUnderUtc = applyFlightLineLegDepEdit({
      legIndex: 0,
      targetMinuteOfDay: 1320, // 22:00 PKX (Airport Local)
      inputTimeMode: 'airport_local',
      timeReference: 'base_local',
      axisTimeReference: 'utc',
      baseUtcOffsetMinutes: 480,
      departureMinute: 1280,
      legDwellMinutes: [40, 40],
      legs: utcAxisTimings.legs,
      minTurnaroundMinutes: 40,
      cascadeDwells: true,
      snapToFiveMinuteGrid: true,
    });
    expect(editLocalUnderUtc.departureMinute).toBe(1320); // 22:00 PKX

    const editRefUnderUtc = applyFlightLineLegDepEdit({
      legIndex: 0,
      targetMinuteOfDay: 840, // 14:00 UTC (Ref Axis) -> 22:00 PKX
      inputTimeMode: 'reference',
      timeReference: 'base_local',
      axisTimeReference: 'utc',
      baseUtcOffsetMinutes: 480,
      departureMinute: 1280,
      legDwellMinutes: [40, 40],
      legs: utcAxisTimings.legs,
      minTurnaroundMinutes: 40,
      cascadeDwells: true,
      snapToFiveMinuteGrid: true,
    });
    expect(editRefUnderUtc.departureMinute).toBe(1320); // 22:00 PKX
  });

  it('P1-1.7: resolves active cabins by priority (assigned -> Stop 1 compatible -> catalog default), formats multi-cabin fares, auto-sums through cabin fares, and materializes R daily repeats', () => {
    // 1. Active cabin resolution priority
    const tailEconOnly = makeTail({
      aircraftId: asAircraftId('AC_ECON'),
      typeId: NB_TYPE.id,
      cabinConfig: { sections: [{ seatClassId: 'standard_economy', seats: 180, abreast: 6 }] },
    });
    const tailTwoClass = makeTail({
      aircraftId: asAircraftId('AC_BIZ'),
      typeId: NB_TYPE.id,
      cabinConfig: {
        sections: [
          { seatClassId: 'standard_economy', seats: 140, abreast: 6 },
          { seatClassId: 'regional_business', seats: 16, abreast: 4 },
        ],
      },
    });
    const tailThreeClassOtherBase = makeTail({
      aircraftId: asAircraftId('AC_OTHER_BASE'),
      baseId: SHA.id,
      typeId: NB_TYPE.id,
      cabinConfig: {
        sections: [
          { seatClassId: 'standard_economy', seats: 120, abreast: 6 },
          { seatClassId: 'premium_economy', seats: 24, abreast: 5 },
          { seatClassId: 'lie_flat_business', seats: 12, abreast: 4 },
        ],
      },
    });

    // Assigned tail takes precedence over other compatible Stop 1 tails
    expect(
      resolveFlightLineActiveCabins({
        assignedTails: [tailEconOnly],
        compatibleBaseTails: [tailEconOnly, tailTwoClass],
        aircraftType: NB_TYPE,
      }),
    ).toEqual(['economy']);

    // 0 assigned -> union of compatible Stop 1 tails (ignores other-base tails)
    expect(
      resolveFlightLineActiveCabins({
        assignedTails: [],
        compatibleBaseTails: [tailEconOnly, tailTwoClass],
        aircraftType: NB_TYPE,
      }),
    ).toEqual(['economy', 'business']);

    // 0 assigned and 0 Stop 1 compatible -> catalog default (Economy only on NB_TYPE)
    expect(
      resolveFlightLineActiveCabins({
        assignedTails: [],
        compatibleBaseTails: [],
        aircraftType: NB_TYPE,
      }),
    ).toEqual(['economy']);
    expect(tailThreeClassOtherBase.baseId).toBe(SHA.id);

    // 2. Compact multi-cabin fare formatting
    const singleDisplay = formatCompactCabinFaresDisplay('17600', undefined, 'en');
    expect(singleDisplay.isMultiClass).toBe(false);
    expect(singleDisplay.compactText).toContain('176');

    const multiDisplay = formatCompactCabinFaresDisplay(
      '17600',
      { economy: '17600', business: '49000' },
      'en',
    );
    expect(multiDisplay.isMultiClass).toBe(true);
    expect(multiDisplay.compactText).toContain('/');
    expect(multiDisplay.entries.map((e) => e.cabin)).toEqual(['economy', 'business']);

    // 3. Short-haul repeatsPerDay = 2 materializes ROT_FL_R1_D1 + ROT_FL_R1_D1_R2 and daily waves
    const flId = asFlightLineId('FL_R1');
    const legSvcs = [asServiceId('SVC_R1_PS'), asServiceId('SVC_R1_SP')];
    const timings = computeFlightLineTimings({
      stopAirportIds: [PEK.id, SHA.id],
      aircraftType: NB_TYPE,
      airportById: AIRPORT_BY_ID,
      timeReference: 'base_local',
      departureMinute: 420, // 07:00
      legDwellMinutes: [45, 45],
      legFlightNumbers: ['PA201', 'PA202'],
      legServiceIds: legSvcs,
      existingServices: [],
    });
    expect(timings.maxRepeatsPerDay).toBeGreaterThanOrEqual(2);
    const waves = computeFlightLineDailyWaves({
      departureMinute: 420,
      totalCycleMinutes: timings.totalCycleMinutes,
      finalDwellMinutes: 45,
      repeatsPerDay: 2,
    });
    expect(waves).toHaveLength(2);
    expect(waves[0]?.depRefMinuteOfDay).toBe(420);
    expect(waves[1]?.depRefMinuteOfDay).toBe((420 + timings.totalCycleMinutes) % 1440);

    const dayRots = buildFlightLineDayRotations({
      flightLineId: flId,
      weekdayIndex: 0,
      aircraftRef: { aircraftId: asAircraftId('AC_0001') },
      firstDepartureMinuteOfWeek: computeFlightLineCycleUtcDeparture({
        weekdayIndex: 0,
        departureMinute: 420,
        timeReference: 'base_local',
        baseUtcOffsetMinutes: PEK.utcOffsetMinutes,
      }),
      legServiceIds: legSvcs,
      legDwellMinutes: [45, 45],
      singleCycleMinutes: timings.totalCycleMinutes,
      repeatsPerDay: 2,
    });
    expect(dayRots.map((r) => r.rotationId)).toEqual(['ROT_FL_R1_D1', 'ROT_FL_R1_D1_R2']);

    // R=1 preserves exact legacy rotation ID without _R suffix
    const singleRots = buildFlightLineDayRotations({
      flightLineId: flId,
      weekdayIndex: 0,
      aircraftRef: { aircraftId: asAircraftId('AC_0001') },
      firstDepartureMinuteOfWeek: 420,
      legServiceIds: legSvcs,
      legDwellMinutes: [45, 45],
      singleCycleMinutes: timings.totalCycleMinutes,
      repeatsPerDay: 1,
    });
    expect(singleRots.map((r) => r.rotationId)).toEqual(['ROT_FL_R1_D1']);

    // 4. Multi-cabin through-fares auto-sum per cabin class across component legs
    const triSvcs = [
      asServiceId('SVC_TRI_1'),
      asServiceId('SVC_TRI_2'),
      asServiceId('SVC_TRI_3'),
      asServiceId('SVC_TRI_4'),
    ];
    const triTimings = computeFlightLineTimings({
      stopAirportIds: [PEK.id, SHA.id, CAN.id],
      aircraftType: NB_TYPE,
      airportById: AIRPORT_BY_ID,
      timeReference: 'base_local',
      departureMinute: 480,
      legDwellMinutes: [45, 60, 45, 60],
      legFlightNumbers: ['PA401', 'PA402', 'PA403', 'PA404'],
      legServiceIds: triSvcs,
      existingServices: [],
      activeCabins: ['economy', 'business'],
      legOverrides: {
        0: { cabinFareDollars: { economy: '180', business: '500' } },
        1: { cabinFareDollars: { economy: '180', business: '500' } },
        2: { cabinFareDollars: { economy: '190', business: '520' } },
        3: { cabinFareDollars: { economy: '190', business: '520' } },
      },
    });
    const throughMulti = deriveApexSafeThroughCandidates({
      flightLineId: asFlightLineId('FL_TRI'),
      stopAirportIds: [PEK.id, SHA.id, CAN.id],
      legs: triTimings.legs,
      existingThroughServices: [],
      airportById: AIRPORT_BY_ID,
    });
    expect(throughMulti[0]?.cabinFaresCents?.economy).toBe(36_000);
    expect(throughMulti[0]?.cabinFaresCents?.business).toBe(100_000);
    // RT-4b: all 4 commercial cabin fares are always initialized/backfilled and summed on ThroughServices
    expect(throughMulti[0]?.cabinFaresCents?.premiumEconomy).toBeGreaterThan(36_000);
    expect(throughMulti[0]?.cabinFaresCents?.first).toBeGreaterThan(100_000);
    expect(throughMulti[1]?.cabinFaresCents?.economy).toBe(38_000);
    expect(throughMulti[1]?.cabinFaresCents?.business).toBe(104_000);
    expect(throughMulti[1]?.cabinFaresCents?.premiumEconomy).toBeGreaterThan(38_000);
    expect(throughMulti[1]?.cabinFaresCents?.first).toBeGreaterThan(104_000);
  });

  it('P1-1.7a: expands repeatsPerDay=2 into 4 independently editable legs with distinct flight numbers, ServiceIds, per-run ThroughServices, and exact rotation slicing', () => {
    const ids = allocateFlightLineIdentifiers({
      existingFlightLines: [],
      existingServices: [],
      stopAirportIds: [PEK.id, SHA.id],
      repeatsPerDay: 2,
      airportById: AIRPORT_BY_ID,
      airlineName: 'Pacific Horizon',
    });
    expect(ids.legFlightNumbers).toEqual(['PA101', 'PA102', 'PA103', 'PA104']);
    expect(ids.legServiceIds).toEqual([
      'SVC_FL01_PEK_SHA',
      'SVC_FL01_SHA_PEK',
      'SVC_FL01_R2_PEK_SHA',
      'SVC_FL01_R2_SHA_PEK',
    ]);

    // Independent timing & fares on Run 1 vs Run 2
    const timings = computeFlightLineTimings({
      stopAirportIds: [PEK.id, SHA.id],
      aircraftType: NB_TYPE,
      airportById: AIRPORT_BY_ID,
      timeReference: 'base_local',
      departureMinute: 420,
      legDwellMinutes: [45, 90, 50, 60], // 90m base turnaround between Run 1 & Run 2
      legFlightNumbers: ids.legFlightNumbers,
      legServiceIds: ids.legServiceIds,
      existingServices: [],
      repeatsPerDay: 2,
      activeCabins: ['economy', 'business'],
      legOverrides: {
        0: { cabinFareDollars: { economy: '160', business: '440' } },
        1: { cabinFareDollars: { economy: '165', business: '450' } },
        2: { cabinFareDollars: { economy: '190', business: '520' } },
        3: { cabinFareDollars: { economy: '195', business: '530' } },
      },
    });
    expect(timings.legs).toHaveLength(4);
    expect(timings.legs.map((l) => l.runIndex)).toEqual([0, 0, 1, 1]);
    expect(timings.legs[2]?.depOffsetMinutes).toBe(timings.runStartOffsetsMinutes[1]);
    expect(timings.legs[2]?.fareCents).toBe(19_000);
    expect(timings.legs[0]?.fareCents).toBe(16_000);

    // Editing Run 2 leg 0 Dep by +30m adjusts Run 1's final base turnaround (index 1: 90 -> 120)
    const run2Dep = timings.legs[2]?.depRefMinuteOfDay ?? 0;
    const edited = applyFlightLineLegDepEdit({
      legIndex: 2,
      targetMinuteOfDay: (run2Dep + 30) % 1440,
      inputTimeMode: 'reference',
      timeReference: 'base_local',
      baseUtcOffsetMinutes: PEK.utcOffsetMinutes,
      departureMinute: 420,
      legDwellMinutes: [45, 90, 50, 60],
      legs: timings.legs,
      minTurnaroundMinutes: 45,
      cascadeDwells: true,
    });
    expect(edited.legDwellMinutes[1]).toBe(120);

    // buildFlightLineDayRotations slices expanded legs cleanly into Run 1 and Run 2 rotations
    const rots = buildFlightLineDayRotations({
      flightLineId: ids.flightLineId,
      weekdayIndex: 0,
      aircraftRef: { aircraftId: asAircraftId('AC_0001') },
      firstDepartureMinuteOfWeek: 420,
      singleCycleMinutes: timings.firstRunCycleMinutes,
      repeatsPerDay: 2,
      runStartOffsetsMinutes: timings.runStartOffsetsMinutes,
      legsPerRun: 2,
      legServiceIds: ids.legServiceIds,
      legDwellMinutes: [45, 90, 50, 60],
    });
    expect(rots.map((r) => r.rotationId)).toEqual(['ROT_FL_01_D1', 'ROT_FL_01_D1_R2']);
    expect(rots[0]?.legs.map((l) => l.serviceId)).toEqual([
      'SVC_FL01_PEK_SHA',
      'SVC_FL01_SHA_PEK',
    ]);
    expect(rots[1]?.legs.map((l) => l.serviceId)).toEqual([
      'SVC_FL01_R2_PEK_SHA',
      'SVC_FL01_R2_SHA_PEK',
    ]);
    expect(rots[1]?.departureMinuteOfWeek).toBe(420 + (timings.runStartOffsetsMinutes[1] ?? 0));

    // 3-stop repeatsPerDay=2 creates run-scoped ThroughServices strictly within Run 1 & Run 2
    const triIds = allocateFlightLineIdentifiers({
      existingFlightLines: [],
      existingServices: [],
      stopAirportIds: [PEK.id, SHA.id, CAN.id],
      repeatsPerDay: 2,
      airportById: AIRPORT_BY_ID,
      airlineName: 'Pacific Horizon',
    });
    const triTimings = computeFlightLineTimings({
      stopAirportIds: [PEK.id, SHA.id, CAN.id],
      aircraftType: NB_TYPE,
      airportById: AIRPORT_BY_ID,
      timeReference: 'base_local',
      departureMinute: 360,
      legDwellMinutes: [45, 45, 45, 45, 45, 45, 45, 45],
      legFlightNumbers: triIds.legFlightNumbers,
      legServiceIds: triIds.legServiceIds,
      existingServices: [],
      repeatsPerDay: 2,
    });
    const triThru = deriveApexSafeThroughCandidates({
      flightLineId: triIds.flightLineId,
      stopAirportIds: [PEK.id, SHA.id, CAN.id],
      legs: triTimings.legs,
      existingThroughServices: [],
      airportById: AIRPORT_BY_ID,
    });
    // 2 offers in Run 1 (PEK->CAN, CAN->PEK) + 2 offers in Run 2 (PEK->CAN, CAN->PEK), never crossing base or apex
    expect(triThru).toHaveLength(4);
    expect(triThru.map((o) => String(o.throughServiceId))).toEqual([
      'THRU_FL01_PEK_SHA_CAN',
      'THRU_FL01_CAN_SHA_PEK',
      'THRU_FL01_R2_PEK_SHA_CAN',
      'THRU_FL01_R2_CAN_SHA_PEK',
    ]);
  });

  it('RT-1 (ADR 0015): allows 7/7 high-utilization daily assignment and suppresses ghost_maintenance bars in clockMode="realtime" while preserving 420m checks in legacy "weekly" mode', () => {
    const flId = asFlightLineId('FL_RT1');
    const svcOut = asServiceId('SVC_FLRT1_PEK_CAN');
    const svcIn = asServiceId('SVC_FLRT1_CAN_PEK');
    const svcs = [svcOut, svcIn];
    // Stretch dwells so 1 daily run occupies ~1,380m (23h), leaving only ~60m/day base gap (< 420m!)
    const baseTimings = computeFlightLineTimings({
      stopAirportIds: [PEK.id, CAN.id],
      aircraftType: NB_TYPE,
      airportById: AIRPORT_BY_ID,
      timeReference: 'base_local',
      departureMinute: 360,
      legDwellMinutes: [45, 45],
      legFlightNumbers: ['PA801', 'PA802'],
      legServiceIds: svcs,
      existingServices: [],
    });
    const outstationStretch = 1_380 - baseTimings.totalBlockMinutes - 45;
    const timings = computeFlightLineTimings({
      stopAirportIds: [PEK.id, CAN.id],
      aircraftType: NB_TYPE,
      airportById: AIRPORT_BY_ID,
      timeReference: 'base_local',
      departureMinute: 360,
      legDwellMinutes: [outstationStretch, 45],
      legFlightNumbers: ['PA801', 'PA802'],
      legServiceIds: svcs,
      existingServices: [],
    });
    expect(timings.totalCycleMinutes).toBe(1_380);

    const fl: FlightLineView = {
      id: flId,
      airlineId: AIRLINE_ID,
      flightNumberPrefix: 'PA800',
      legFlightNumbers: ['PA801', 'PA802'],
      baseId: PEK.id,
      stopAirportIds: [PEK.id, CAN.id],
      aircraftTypeId: NB_TYPE.id,
      timeReference: 'base_local',
      departureMinute: 360,
      legDwellMinutes: [outstationStretch, 45],
      activeWeekdays: [0, 1, 2, 3, 4, 5, 6],
      legServiceIds: svcs,
      throughDraftFares: [],
    };
    const emptyTail = makeTail({
      aircraftId: asAircraftId('AC_0009'),
      typeId: NB_TYPE.id,
      baseId: PEK.id,
    });

    // Legacy weekly mode caps at 6/7 days because day 7 leaves < 420m base idle
    const weeklyDays = computeGreedyAssignAllFitDays({
      tail: emptyTail,
      flightLine: fl,
      legs: timings.legs,
      totalCycleMinutes: timings.totalCycleMinutes,
      candidateWeekdays: [0, 1, 2, 3, 4, 5, 6],
      alreadySelectedOnThisTail: [],
      aircraftType: NB_TYPE,
      airportById: AIRPORT_BY_ID,
      serviceById: new Map(),
      nextBoundaryMinute: 10_080,
      clockMode: 'weekly',
    });
    expect(weeklyDays).toEqual([0, 1, 2, 3, 4, 5]);

    const weeklyEvalDay6 = evaluateTailForFlightLine({
      tail: emptyTail,
      flightLine: fl,
      legs: timings.legs,
      totalCycleMinutes: timings.totalCycleMinutes,
      selectedWeekdaysOnThisTail: [0, 1, 2, 3, 4, 5],
      aircraftType: NB_TYPE,
      airportById: AIRPORT_BY_ID,
      serviceById: new Map(),
      nextBoundaryMinute: 10_080,
      clockMode: 'weekly',
    });
    expect(weeklyEvalDay6.byWeekday[6]?.fits).toBe(false);
    expect(weeklyEvalDay6.byWeekday[6]?.conflict?.kind).toBe('breaks_maintenance_window');

    // Realtime mode permits all 7/7 days under Continuous Line Maintenance!
    const realtimeDays = computeGreedyAssignAllFitDays({
      tail: emptyTail,
      flightLine: fl,
      legs: timings.legs,
      totalCycleMinutes: timings.totalCycleMinutes,
      candidateWeekdays: [0, 1, 2, 3, 4, 5, 6],
      alreadySelectedOnThisTail: [],
      aircraftType: NB_TYPE,
      airportById: AIRPORT_BY_ID,
      serviceById: new Map(),
      nextBoundaryMinute: 10_080,
      clockMode: 'realtime',
    });
    expect(realtimeDays).toEqual([0, 1, 2, 3, 4, 5, 6]);

    // Candidate tail ghost layer emits 0 ghost_maintenance bars in realtime mode (vs >=1 in weekly mode)
    const scheduledTail = makeTail({
      aircraftId: asAircraftId('AC_0010'),
      typeId: NB_TYPE.id,
      baseId: PEK.id,
      rotations: [
        buildFlightLineCycleRotation({
          flightLineId: asFlightLineId('FL_OTHER'),
          weekdayIndex: 0,
          aircraftRef: { aircraftId: asAircraftId('AC_0010') },
          departureMinuteOfWeek: 480,
          legServiceIds: svcs,
          legDwellMinutes: [45, 45],
        }),
      ],
    });
    const serviceMap = new Map<string, RouteServiceView>([
      [
        String(svcOut),
        {
          id: svcOut,
          airlineId: AIRLINE_ID,
          originId: PEK.id,
          destinationId: CAN.id,
          fareCents: '20000',
          lifecycle: 'active',
          discontinueEffectiveMinute: null,
        },
      ],
      [
        String(svcIn),
        {
          id: svcIn,
          airlineId: AIRLINE_ID,
          originId: CAN.id,
          destinationId: PEK.id,
          fareCents: '20000',
          lifecycle: 'active',
          discontinueEffectiveMinute: null,
        },
      ],
    ]);

    const weeklyGhosts = buildCandidateTailGhostLayer({
      tail: scheduledTail,
      aircraftType: NB_TYPE,
      airportById: AIRPORT_BY_ID,
      serviceById: serviceMap,
      displayOffsetMinutes: PEK.utcOffsetMinutes,
      currentSimMinute: 10_080,
      clockMode: 'weekly',
    });
    expect(weeklyGhosts.some((g) => g.kind === 'ghost_maintenance')).toBe(true);

    const realtimeGhosts = buildCandidateTailGhostLayer({
      tail: scheduledTail,
      aircraftType: NB_TYPE,
      airportById: AIRPORT_BY_ID,
      serviceById: serviceMap,
      displayOffsetMinutes: PEK.utcOffsetMinutes,
      currentSimMinute: 10_080,
      clockMode: 'realtime',
    });
    expect(realtimeGhosts.some((g) => g.kind === 'ghost_flight')).toBe(true);
    expect(realtimeGhosts.some((g) => g.kind === 'ghost_maintenance')).toBe(false);
  });

  it('RT-4a: claims all 5x/day (10-leg, 35-rotation) multi-run rotations without synthesizing 900-series lines, recovers partial-run ownership, and strips all 35 rotations + 10 services on delete', () => {
    const ids = allocateFlightLineIdentifiers({
      existingFlightLines: [],
      existingServices: [],
      stopAirportIds: [PEK.id, SHA.id],
      repeatsPerDay: 5,
      airportById: AIRPORT_BY_ID,
      airlineName: 'Pacific Horizon',
    });
    expect(ids.flightLineId).toBe('FL_01');
    expect(ids.flightNumberPrefix).toBe('PA100');
    expect(ids.legFlightNumbers).toEqual([
      'PA101',
      'PA102',
      'PA103',
      'PA104',
      'PA105',
      'PA106',
      'PA107',
      'PA108',
      'PA109',
      'PA110',
    ]);
    expect(ids.legServiceIds).toHaveLength(10);

    const dwells = Array.from({ length: 10 }, () => 45);
    const timings = computeFlightLineTimings({
      stopAirportIds: [PEK.id, SHA.id],
      aircraftType: NB_TYPE,
      airportById: AIRPORT_BY_ID,
      timeReference: 'base_local',
      departureMinute: 240, // 04:00
      legDwellMinutes: dwells,
      legFlightNumbers: ids.legFlightNumbers,
      legServiceIds: ids.legServiceIds,
      existingServices: [],
      repeatsPerDay: 5,
      snapToFiveMinuteGrid: true,
    });
    expect(timings.legs).toHaveLength(10);

    const fl5x: FlightLineView = {
      id: ids.flightLineId,
      airlineId: AIRLINE_ID,
      flightNumberPrefix: ids.flightNumberPrefix,
      legFlightNumbers: [...ids.legFlightNumbers],
      baseId: PEK.id,
      stopAirportIds: [PEK.id, SHA.id],
      aircraftTypeId: NB_TYPE.id,
      timeReference: 'base_local',
      departureMinute: 240,
      legDwellMinutes: dwells,
      repeatsPerDay: 5,
      activeWeekdays: [0, 1, 2, 3, 4, 5, 6],
      legServiceIds: [...ids.legServiceIds],
      throughDraftFares: [],
    };

    const ownServices: RouteServiceView[] = timings.legs.map((leg) => ({
      id: leg.serviceId,
      airlineId: AIRLINE_ID,
      originId: leg.originId,
      destinationId: leg.destinationId,
      fareCents: String(leg.fareCents),
      lifecycle: 'active',
      discontinueEffectiveMinute: null,
    }));

    const ac4Id = asAircraftId('AC_0004');
    const all35Rotations = [0, 1, 2, 3, 4, 5, 6].flatMap((day) =>
      buildFlightLineDayRotations({
        flightLineId: fl5x.id,
        weekdayIndex: day,
        aircraftRef: { aircraftId: ac4Id },
        firstDepartureMinuteOfWeek: computeFlightLineCycleUtcDeparture({
          weekdayIndex: day,
          departureMinute: fl5x.departureMinute,
          timeReference: fl5x.timeReference,
          baseUtcOffsetMinutes: PEK.utcOffsetMinutes,
        }),
        singleCycleMinutes: timings.firstRunCycleMinutes,
        repeatsPerDay: 5,
        runStartOffsetsMinutes: timings.runStartOffsetsMinutes,
        legsPerRun: timings.legsPerRun,
        legServiceIds: fl5x.legServiceIds,
        legDwellMinutes: fl5x.legDwellMinutes,
      }),
    );
    expect(all35Rotations).toHaveLength(35);

    expect(parseFlightLineRotationId('ROT_FL_01_D1')).toEqual({
      flightLineId: 'FL_01',
      weekdayIndex: 0,
      runIndex: 0,
    });
    expect(parseFlightLineRotationId('ROT_FL_01_D7_R5')).toEqual({
      flightLineId: 'FL_01',
      weekdayIndex: 6,
      runIndex: 4,
    });
    for (const rot of all35Rotations) {
      expect(rotationBelongsToFlightLine({ rotation: rot, flightLine: fl5x })).toBe(true);
    }

    const tailAc4 = makeTail({
      aircraftId: ac4Id,
      typeId: NB_TYPE.id,
      baseId: PEK.id,
      rotations: all35Rotations,
    });

    // 1. synthesizeLegacyFlightLines produces strictly 1 Flight Line (PA100) and 0 synthetic PA910.. lines
    const synthesized = synthesizeLegacyFlightLines({
      persistedFlightLines: [fl5x],
      tails: [tailAc4],
      ownServices,
      airportById: AIRPORT_BY_ID,
      airlineId: AIRLINE_ID,
      airlineName: 'Pacific Horizon',
    });
    expect(synthesized).toHaveLength(1);
    expect(synthesized[0]?.id).toBe('FL_01');
    expect(synthesized.some((line) => String(line.id).startsWith('FL_LEG_'))).toBe(false);

    // 2. Even if Run 1 on Monday was missing (partial transition / historical schedule), 0 synthetic lines
    //    are created and cycle ownership still resolves 7/7 to AC_0004
    const partialTail = makeTail({
      aircraftId: ac4Id,
      typeId: NB_TYPE.id,
      baseId: PEK.id,
      rotations: all35Rotations.filter((rot) => String(rot.rotationId) !== 'ROT_FL_01_D1'),
    });
    const partialSynthesized = synthesizeLegacyFlightLines({
      persistedFlightLines: [fl5x],
      tails: [partialTail],
      ownServices,
      airportById: AIRPORT_BY_ID,
      airlineId: AIRLINE_ID,
      airlineName: 'Pacific Horizon',
    });
    expect(partialSynthesized).toHaveLength(1);
    const partialOwnership = resolveFlightLineCycleAssignments({
      flightLines: [fl5x],
      tails: [partialTail],
      airportById: AIRPORT_BY_ID,
    });
    expect(partialOwnership.get(fl5x.id)?.assignedCount).toBe(7);

    // 3. Candidate tail ghost layer excludes all 35 rotations even when caller omits repeatsPerDay
    const serviceMap = new Map<string, RouteServiceView>(ownServices.map((s) => [String(s.id), s]));
    const selfExcludedGhosts = buildCandidateTailGhostLayer({
      tail: tailAc4,
      excludeFlightLineId: fl5x.id,
      excludeLegServiceIds: fl5x.legServiceIds,
      aircraftType: NB_TYPE,
      airportById: AIRPORT_BY_ID,
      serviceById: serviceMap,
      displayOffsetMinutes: PEK.utcOffsetMinutes,
      currentSimMinute: 10_080,
      clockMode: 'realtime',
    });
    expect(selfExcludedGhosts.filter((g) => g.kind === 'ghost_flight')).toHaveLength(0);

    // 4. Deleting PA100 in weekly mode removes all 35 rotations from AC_0004 and cancels all 10 services
    const weeklyDel = compileDeleteFlightLineSubmissionPlan({
      flightLine: fl5x,
      isPersisted: true,
      otherFlightLines: [fl5x],
      allTails: [tailAc4],
      pendingPlans: [],
      existingThroughServices: [],
      nextBoundaryMinute: 10_080,
      worldId: WORLD_ID,
      airlineId: AIRLINE_ID,
      expectedVersion: 1,
      batchTag: 'del5x-w',
      clockMode: 'weekly',
    });
    const weeklyCmds = weeklyDel.trailingBatch?.commands ?? [];
    const setSched = weeklyCmds.find((c) => c.command.kind === 'SetAircraftSchedule');
    expect(
      setSched?.command.kind === 'SetAircraftSchedule' &&
        setSched.command.revision.rotations.length === 0,
    ).toBe(true);
    expect(weeklyCmds.some((c) => c.command.kind === 'DeleteFlightLine')).toBe(true);
    expect(weeklyCmds.filter((c) => c.command.kind === 'CancelService')).toHaveLength(10);

    // 5. Deleting PA100 in realtime mode emits DeleteFlightLine + all 10 CancelService commands
    const realtimeDel = compileDeleteFlightLineSubmissionPlan({
      flightLine: fl5x,
      isPersisted: true,
      otherFlightLines: [fl5x],
      allTails: [tailAc4],
      pendingPlans: [],
      existingThroughServices: [],
      nextBoundaryMinute: 1_200,
      worldId: WORLD_ID,
      airlineId: AIRLINE_ID,
      expectedVersion: 2,
      batchTag: 'del5x-rt',
      clockMode: 'realtime',
    });
    const rtCmds = realtimeDel.trailingBatch?.commands ?? [];
    expect(rtCmds.some((c) => c.command.kind === 'DeleteFlightLine')).toBe(true);
    expect(rtCmds.filter((c) => c.command.kind === 'CancelService')).toHaveLength(10);
  });

  it('SCALE-1: parses and allocates 2-char alphanumeric and 3-letter flight prefixes (U2100, 9W101, 6E204, UAL100) without splitting digit designators', async () => {
    const { QueryClient } = await import('@tanstack/react-query');
    const { invalidateRealtimeWorldScopes, queryKeys } = await import('../api/queries.js');
    const { useRealtimeStore } = await import('../state/useRealtimeStore.js');

    expect(deriveAirlineFlightPrefix('U2 Easy Sky')).toBe('U2');
    expect(deriveAirlineFlightPrefix('9W Jet Wings')).toBe('9W');
    expect(deriveAirlineFlightPrefix('6E Indigo Horizon')).toBe('6E');
    expect(deriveAirlineFlightPrefix('Pacific Star Airways')).toBe('PA');
    expect(deriveAirlineFlightPrefix('Pacific Star Airways', 'B6')).toBe('B6');

    const mkExistingLine = (
      id: string,
      prefix: string,
      legNums: readonly string[],
    ): FlightLineView => ({
      id: asFlightLineId(id),
      airlineId: AIRLINE_ID,
      flightNumberPrefix: prefix,
      legFlightNumbers: [...legNums],
      baseId: PEK.id,
      stopAirportIds: [PEK.id, SHA.id],
      aircraftTypeId: NB_TYPE.id,
      timeReference: 'base_local',
      departureMinute: 480,
      legDwellMinutes: [45, 45],
      activeWeekdays: [0, 1, 2, 3, 4, 5, 6],
      legServiceIds: [asServiceId(`SVC_${id}_1`), asServiceId(`SVC_${id}_2`)],
      throughDraftFares: [],
    });

    const existing = [mkExistingLine('FL_01', 'U2100', ['U2101', 'U2102'])];

    // 1. Parsing explicit alphanumeric flightNumberPrefix ("U2100", "9W101", "6E204", "UAL100")
    const parsedU2 = allocateFlightLineIdentifiers({
      existingFlightLines: existing,
      existingServices: [],
      stopAirportIds: [PEK.id, SHA.id],
      airportById: AIRPORT_BY_ID,
      airlineName: 'Easy Sky',
      airlineCode: 'U2',
      existingFlightNumberPrefix: 'U2100',
    });
    expect(parsedU2.flightNumberPrefix).toBe('U2100');
    expect(parsedU2.legFlightNumbers).toEqual(['U2101', 'U2102']);

    const parsed9W = allocateFlightLineIdentifiers({
      existingFlightLines: existing,
      existingServices: [],
      stopAirportIds: [PEK.id, SHA.id],
      airportById: AIRPORT_BY_ID,
      airlineName: '9W Jet Wings',
      airlineCode: '9W',
      existingFlightNumberPrefix: '9W101',
    });
    expect(parsed9W.flightNumberPrefix).toBe('9W101');
    expect(parsed9W.legFlightNumbers).toEqual(['9W102', '9W103']);

    const parsed6E = allocateFlightLineIdentifiers({
      existingFlightLines: existing,
      existingServices: [],
      stopAirportIds: [PEK.id, SHA.id],
      airportById: AIRPORT_BY_ID,
      airlineName: '6E Indigo',
      airlineCode: '6E',
      existingFlightNumberPrefix: '6E204',
    });
    expect(parsed6E.flightNumberPrefix).toBe('6E204');
    expect(parsed6E.legFlightNumbers).toEqual(['6E205', '6E206']);

    const parsedUAL = allocateFlightLineIdentifiers({
      existingFlightLines: existing,
      existingServices: [],
      stopAirportIds: [PEK.id, SHA.id],
      airportById: AIRPORT_BY_ID,
      airlineName: 'United',
      existingFlightNumberPrefix: 'UAL100',
    });
    expect(parsedUAL.flightNumberPrefix).toBe('UAL100');
    expect(parsedUAL.legFlightNumbers).toEqual(['UAL101', 'UAL102']);

    // 2. Auto-allocating next line FL_02 with 2-char alphanumeric carrier code ("9W" -> "9W200" -> "9W201", "9W202")
    const next9W = allocateFlightLineIdentifiers({
      existingFlightLines: existing,
      existingServices: [],
      stopAirportIds: [PEK.id, SHA.id],
      airportById: AIRPORT_BY_ID,
      airlineName: '9W Jet Wings',
      airlineCode: '9W',
    });
    expect(next9W.flightLineId).toBe('FL_02');
    expect(next9W.flightNumberPrefix).toBe('9W200');
    expect(next9W.legFlightNumbers).toEqual(['9W201', '9W202']);

    // Verify delta SSE `useRealtimeStore.applyTickEvent` reconstruction (omitting full activeFlights/tailStates)
    const store = useRealtimeStore.getState();
    store.clearWorld();
    const hud = {
      cashCents: '5000000000',
      equityCents: '10000000000',
      rolling7dProfitCents: '12000000',
      fleetCount: 1,
      activeServiceCount: 2,
      operatingBaseIds: [PEK.id],
      pendingTransitionCount: 0,
      pausedForBankruptcy: false,
    };
    const tail1 = {
      aircraftId: asAircraftId('AC_0001'),
      typeId: NB_TYPE.id,
      operationalState: 'idle_at_base' as const,
      currentAirportId: PEK.id,
      maintenanceBaseId: PEK.id,
      groundOccupancyUntilMinute: 0,
      inFlightOccurrenceId: null,
      pendingTransition: null,
    };
    const flt1 = {
      occurrenceId: 'occ_1' as never,
      airlineId: AIRLINE_ID,
      airlineName: 'Player Air',
      relationship: 'own' as const,
      serviceId: asServiceId('SVC_1'),
      flightNumber: 'U2100',
      originId: PEK.id,
      destinationId: SHA.id,
      aircraftTypeId: NB_TYPE.id,
      departureMinute: 100,
      arrivalMinute: 220,
      capacity: 180,
      status: 'airborne' as const,
      aircraftId: asAircraftId('AC_0001'),
      isFerry: false,
      boardedPassengers: 150,
      loadFactorBps: 8333,
    };
    store.applySnapshotEvent({
      kind: 'snapshot',
      worldId: WORLD_ID,
      stateVersion: 1,
      simMinute: 105,
      paused: false,
      speed: 4,
      playerHud: hud,
      tailStates: [tail1],
      activeFlights: [flt1],
    });

    const refFlightsBefore = useRealtimeStore.getState().activeFlights;
    const refTailsBefore = useRealtimeStore.getState().tailStates;

    // Empty delta tick preserves exact array references (0 allocations)
    useRealtimeStore.getState().applyTickEvent({
      kind: 'tick',
      worldId: WORLD_ID,
      stateVersion: 2,
      simMinute: 110,
      paused: false,
      speed: 4,
      ticksAdvanced: 1,
      playerHud: hud,
      tailStatesChanged: [],
      departedFlights: [],
      landedOccurrenceIds: [],
      landedFlights: [],
      invalidatedScopes: [],
      alerts: [],
    });
    expect(useRealtimeStore.getState().activeFlights).toBe(refFlightsBefore);
    expect(useRealtimeStore.getState().tailStates).toBe(refTailsBefore);

    // Delta tick with 1 departure + 1 landing updates activeFlights & tailStates incrementally
    const flt2 = {
      ...flt1,
      occurrenceId: 'occ_2' as never,
      originId: SHA.id,
      destinationId: PEK.id,
      departureMinute: 265,
      arrivalMinute: 385,
    };
    const tail1Airborne = {
      ...tail1,
      operationalState: 'in_flight' as const,
      currentAirportId: SHA.id,
      inFlightOccurrenceId: 'occ_2' as never,
    };
    useRealtimeStore.getState().applyTickEvent({
      kind: 'tick',
      worldId: WORLD_ID,
      stateVersion: 3,
      simMinute: 270,
      paused: false,
      speed: 4,
      ticksAdvanced: 1,
      playerHud: hud,
      tailStatesChanged: [tail1Airborne],
      departedFlights: [flt2],
      landedOccurrenceIds: ['occ_1' as never],
      landedFlights: [],
      invalidatedScopes: ['routes'],
      alerts: [],
    });
    expect(useRealtimeStore.getState().activeFlights.map((f) => f.occurrenceId)).toEqual(['occ_2']);
    expect(useRealtimeStore.getState().tailStates[0]?.operationalState).toBe('in_flight');

    // Verify `invalidateRealtimeWorldScopes` de-storming: `'routes'` invalidates routes & routePairDetail, NOT routePairs!
    const qc = new QueryClient();
    qc.setQueryData(queryKeys.routePairs(WORLD_ID, 3, 0), { pairs: [] });
    qc.setQueryData(queryKeys.routePairDetail(WORLD_ID, 3, 0, PEK.id, SHA.id), { detail: true });
    qc.setQueryData(queryKeys.routes(WORLD_ID, 3, 'all'), { items: [] });

    invalidateRealtimeWorldScopes(qc, WORLD_ID, ['routes']);
    expect(qc.getQueryState(queryKeys.routePairs(WORLD_ID, 3, 0))?.isInvalidated).toBe(false);
    expect(
      qc.getQueryState(queryKeys.routePairDetail(WORLD_ID, 3, 0, PEK.id, SHA.id))?.isInvalidated,
    ).toBe(true);
    expect(qc.getQueryState(queryKeys.routes(WORLD_ID, 3, 'all'))?.isInvalidated).toBe(true);

    invalidateRealtimeWorldScopes(qc, WORLD_ID, ['routePairs']);
    expect(qc.getQueryState(queryKeys.routePairs(WORLD_ID, 3, 0))?.isInvalidated).toBe(true);
    store.clearWorld();
  });
});
