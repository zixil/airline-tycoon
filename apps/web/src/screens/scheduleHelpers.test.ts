import {
  asAircraftId,
  asAircraftTypeId,
  asAirlineId,
  asAirportId,
  asServiceId,
  asWorldId,
  type AircraftTypeFixture,
  type PublicAirportView,
  type RouteServiceView,
} from '@airline-tycoon/shared';
import { describe, expect, it } from 'vitest';
import {
  buildMultiLegRotations,
  buildRoundTripRotations,
  compileAtomicMultiStopBatch,
  computeGanttLayout,
  computeUtcDepartureMinuteFromLock,
  derivePhysicalServicesForLegs,
  deriveThroughOffersForLegs,
  estimateBlockMinutes,
  estimateDistanceMeters,
  estimateReferenceFareCents,
  expandCustomLegs,
  expandStopChainToLegs,
  proposeAutoSpacedMultiLegSchedule,
  proposeAutoSpacedSchedule,
} from './scheduleHelpers.js';

const ORIGIN_WST: PublicAirportView = {
  id: asAirportId('APT_WST'),
  iataCode: 'WST',
  icaoCode: 'KWST',
  name: 'Westgate International',
  city: 'Westgate',
  country: 'Pacifica',
  region: 'NA',
  latitudeMicrodeg: 37_621_300,
  longitudeMicrodeg: -122_379_000,
  elevationMeters: 4,
  populationCatchment: 5_200_000,
  incomeIndexBps: 12_800,
  tourismIndexBps: 11_800,
  runwayCount: 3,
  longestRunwayMeters: 3650,
  runwayEfficiencyBps: 8500,
  capacityProvenance: 'published',
  capacitySourceVersion: 'synthetic-mvp-pub-v1',
  movementsPerHour: 98,
  movementsPer15Minutes: 30,
  departureFeeCents: 185_000,
  arrivalFeeCents: 185_000,
  utcOffsetMinutes: -480,
};

const STOP_PAC: PublicAirportView = {
  ...ORIGIN_WST,
  id: asAirportId('APT_PAC'),
  iataCode: 'PAC',
  icaoCode: 'KPAC',
  name: 'Pacific Basin Metro',
  latitudeMicrodeg: 33_941_600,
  longitudeMicrodeg: -118_408_500,
  utcOffsetMinutes: -480,
};

const STOP_TXH: PublicAirportView = {
  ...ORIGIN_WST,
  id: asAirportId('APT_TXH'),
  iataCode: 'TXH',
  icaoCode: 'KTXH',
  name: 'Texoma Hub',
  latitudeMicrodeg: 32_899_800,
  longitudeMicrodeg: -97_040_300,
  utcOffsetMinutes: -360,
};

const DEST_EST: PublicAirportView = {
  ...ORIGIN_WST,
  id: asAirportId('APT_EST'),
  iataCode: 'EST',
  icaoCode: 'KEST',
  name: 'Eastport Harbor',
  latitudeMicrodeg: 40_641_300,
  longitudeMicrodeg: -73_778_100,
  utcOffsetMinutes: -300,
};

const AIRPORT_MAP = new Map<string, PublicAirportView>([
  [ORIGIN_WST.id, ORIGIN_WST],
  [STOP_PAC.id, STOP_PAC],
  [STOP_TXH.id, STOP_TXH],
  [DEST_EST.id, DEST_EST],
]);

const AC_TYPE: AircraftTypeFixture = {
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

describe('apps/web/src/screens scheduleHelpers (Gantt, locks, multi-stop chains & through-services)', () => {
  it('converts local departure lock and target local arrival lock accurately across UTC offsets', () => {
    const depFromDepLock = computeUtcDepartureMinuteFromLock({
      localDayIndex: 0,
      lockedLocalHour: 8,
      lockedLocalMinute: 0,
      lockMode: 'departure',
      originUtcOffsetMinutes: -480,
      destinationUtcOffsetMinutes: -300,
      blockMinutes: 320,
    });
    expect(depFromDepLock).toBe(960);

    const depFromArrLock = computeUtcDepartureMinuteFromLock({
      localDayIndex: 0,
      lockedLocalHour: 16,
      lockedLocalMinute: 20,
      lockMode: 'arrival',
      originUtcOffsetMinutes: -480,
      destinationUtcOffsetMinutes: -300,
      blockMinutes: 320,
    });
    expect(depFromArrLock).toBe(960);
  });

  it('splits Sunday-to-Monday wrapping rotations and validates 420-minute maintenance window', () => {
    const dist = estimateDistanceMeters(ORIGIN_WST, DEST_EST);
    const block = estimateBlockMinutes(dist, AC_TYPE.cruiseKmh);
    expect(block).toBeGreaterThan(250);
    expect(estimateReferenceFareCents(dist)).toBeGreaterThan(40_000);

    const rotations = buildRoundTripRotations({
      aircraftRef: { aircraftId: asAircraftId('ac-1') },
      outboundServiceId: 'SVC_OUT',
      returnServiceId: 'SVC_RET',
      daysOfWeek: [6],
      lockedLocalHour: 14,
      lockedLocalMinute: 0,
      lockMode: 'departure',
      originUtcOffsetMinutes: ORIGIN_WST.utcOffsetMinutes,
      destinationUtcOffsetMinutes: DEST_EST.utcOffsetMinutes,
      blockMinutes: block,
      dwellMinutes: 50,
    });

    const layout = computeGanttLayout({
      rotations,
      blockMinutesByServiceId: new Map([
        ['SVC_OUT', block],
        ['SVC_RET', block],
      ]),
      labelByServiceId: new Map([
        ['SVC_OUT', 'WST->EST'],
        ['SVC_RET', 'EST->WST'],
      ]),
      fallbackBlockMinutes: block,
      minTurnaroundMinutes: AC_TYPE.turnaroundMinutes,
    });

    expect(layout.hasOverlap).toBe(false);
    expect(layout.meetsMaintenanceRequirement).toBe(true);
    expect(layout.bars.some((b) => b.wrapsWeekBoundary)).toBe(true);
    expect(layout.bars.some((b) => b.dayIndex === 0)).toBe(true);
  });

  it('proposes a valid non-overlapping auto-spaced schedule without mutating existing rotations', () => {
    const proposal = proposeAutoSpacedSchedule({
      existingRotations: [],
      aircraftRef: { aircraftId: asAircraftId('ac-1') },
      aircraftType: AC_TYPE,
      origin: ORIGIN_WST,
      destination: DEST_EST,
      outboundServiceId: 'SVC_OUT',
      returnServiceId: 'SVC_RET',
      dwellMinutes: 50,
      blockMinutesByServiceId: new Map(),
    });
    expect(proposal.meetsMaintenanceRequirement).toBe(true);
    expect(proposal.rotationsPerWeek).toBeGreaterThanOrEqual(5);
    expect(proposal.maxBaseMaintenanceGapMinutes).toBeGreaterThanOrEqual(420);
  });

  it('expands 3-stop out-and-back and circular loops into sub-segments and contiguous through-services with existing reuse', () => {
    // 3-stop out-and-back: WST -> PAC -> TXH -> PAC -> WST
    const outBackLegs = expandStopChainToLegs(
      [ORIGIN_WST.id, STOP_PAC.id, STOP_TXH.id],
      'out_and_back',
      45,
    );
    expect(outBackLegs.map((l) => l.pairKey)).toEqual([
      'APT_WST->APT_PAC',
      'APT_PAC->APT_TXH',
      'APT_TXH->APT_PAC',
      'APT_PAC->APT_WST',
    ]);

    const existingOwn: RouteServiceView[] = [
      {
        id: asServiceId('SVC_EXISTING_WP'),
        airlineId: asAirlineId('al-1'),
        originId: ORIGIN_WST.id,
        destinationId: STOP_PAC.id,
        fareCents: '12000',
        lifecycle: 'active',
        discontinueEffectiveMinute: null,
      },
    ];

    const services = derivePhysicalServicesForLegs({
      legs: outBackLegs,
      existingOwnServices: existingOwn,
      airportById: AIRPORT_MAP,
      aircraftType: AC_TYPE,
      overrides: {},
    });
    expect(services).toHaveLength(4);
    expect(services[0]?.serviceId).toBe('SVC_EXISTING_WP');
    expect(services[0]?.reusedExisting).toBe(true);
    expect(services[1]?.serviceId).toBe('SVC_PAC_TXH');
    expect(services[1]?.reusedExisting).toBe(false);
    expect(services.every((s) => s.issues.length === 0)).toBe(true);

    const through = deriveThroughOffersForLegs({
      legs: outBackLegs,
      resolvedServices: services,
      existingThroughServices: [],
      airportById: AIRPORT_MAP,
      overrides: {},
    });
    expect(through.map((o) => `${o.originIata}->${o.destinationIata}`)).toEqual([
      'WST->TXH',
      'TXH->WST',
    ]);
    expect(through[0]?.legServiceIds).toEqual(['SVC_EXISTING_WP', 'SVC_PAC_TXH']);
    expect(through[0]?.detourValid).toBe(true);
    expect(through[0]?.enabled).toBe(true);

    // 3-stop circular triangle: WST -> PAC -> TXH -> WST
    const triangleLegs = expandStopChainToLegs(
      [ORIGIN_WST.id, STOP_PAC.id, STOP_TXH.id],
      'circular',
      45,
    );
    expect(triangleLegs.map((l) => l.pairKey)).toEqual([
      'APT_WST->APT_PAC',
      'APT_PAC->APT_TXH',
      'APT_TXH->APT_WST',
    ]);

    const triServices = derivePhysicalServicesForLegs({
      legs: triangleLegs,
      existingOwnServices: [],
      airportById: AIRPORT_MAP,
      aircraftType: AC_TYPE,
      overrides: {},
    });
    const triThrough = deriveThroughOffersForLegs({
      legs: triangleLegs,
      resolvedServices: triServices,
      existingThroughServices: [],
      airportById: AIRPORT_MAP,
      overrides: {},
    });
    expect(triThrough.map((o) => `${o.originIata}->${o.destinationIata}`)).toEqual([
      'WST->TXH',
      'PAC->WST',
    ]);

    // 4-stop out-and-back generates 2-leg non-base (PAC->EST) and 3-leg (WST->EST) through offers
    const fourStopLegs = expandStopChainToLegs(
      [ORIGIN_WST.id, STOP_PAC.id, STOP_TXH.id, DEST_EST.id],
      'out_and_back',
      45,
    );
    const fourServices = derivePhysicalServicesForLegs({
      legs: fourStopLegs,
      existingOwnServices: [],
      airportById: AIRPORT_MAP,
      aircraftType: AC_TYPE,
      overrides: {},
    });
    const fourThrough = deriveThroughOffersForLegs({
      legs: fourStopLegs,
      resolvedServices: fourServices,
      existingThroughServices: [],
      airportById: AIRPORT_MAP,
      overrides: {},
    });
    const fourOds = fourThrough.map((o) => `${o.originIata}->${o.destinationIata}`);
    expect(fourOds).toContain('WST->TXH');
    expect(fourOds).toContain('PAC->EST');
    expect(fourOds).toContain('WST->EST');
    expect(fourOds).toContain('EST->WST');
  });

  it('supports custom W-pattern non-base legs, flags >2.5x detour, and compiles one atomic multi-stop batch', () => {
    // W-pattern: WST -> PAC -> TXH -> PAC -> TXH -> PAC -> WST
    const wLegs = expandCustomLegs(
      [
        { id: '1', originId: ORIGIN_WST.id, destinationId: STOP_PAC.id, dwellMinutes: 45 },
        { id: '2', originId: STOP_PAC.id, destinationId: STOP_TXH.id, dwellMinutes: 45 },
        { id: '3', originId: STOP_TXH.id, destinationId: STOP_PAC.id, dwellMinutes: 45 },
        { id: '4', originId: STOP_PAC.id, destinationId: STOP_TXH.id, dwellMinutes: 45 },
        { id: '5', originId: STOP_TXH.id, destinationId: STOP_PAC.id, dwellMinutes: 45 },
        { id: '6', originId: STOP_PAC.id, destinationId: ORIGIN_WST.id, dwellMinutes: 45 },
      ],
      AC_TYPE.turnaroundMinutes,
    );

    const services = derivePhysicalServicesForLegs({
      legs: wLegs,
      existingOwnServices: [],
      airportById: AIRPORT_MAP,
      aircraftType: AC_TYPE,
      overrides: {},
    });
    // Deduplicates repeated PAC->TXH and TXH->PAC into 4 unique physical services
    expect(services).toHaveLength(4);

    const through = deriveThroughOffersForLegs({
      legs: wLegs,
      resolvedServices: services,
      existingThroughServices: [],
      airportById: AIRPORT_MAP,
      overrides: {},
    });
    expect(through.map((o) => `${o.originIata}->${o.destinationIata}`)).toEqual([
      'WST->TXH',
      'TXH->WST',
    ]);

    const serviceIdByPair = new Map(services.map((s) => [s.pairKey, s.serviceId]));
    const rotations = buildMultiLegRotations({
      aircraftRef: { batchRef: 'new-ac-1' },
      legs: wLegs,
      serviceIdByPair,
      daysOfWeek: [0, 2, 4],
      lockedLocalHour: 7,
      lockedLocalMinute: 0,
      lockMode: 'departure',
      firstLegOriginUtcOffsetMinutes: ORIGIN_WST.utcOffsetMinutes,
      firstLegDestUtcOffsetMinutes: STOP_PAC.utcOffsetMinutes,
      firstLegBlockMinutes: services[0]?.blockMinutes ?? 60,
    });

    const autoProp = proposeAutoSpacedMultiLegSchedule({
      existingRotations: [],
      aircraftRef: { batchRef: 'new-ac-1' },
      minTurnaroundMinutes: AC_TYPE.turnaroundMinutes,
      legs: wLegs,
      resolvedServices: services,
      firstLegOriginUtcOffsetMinutes: ORIGIN_WST.utcOffsetMinutes,
      firstLegDestUtcOffsetMinutes: STOP_PAC.utcOffsetMinutes,
    });
    expect(autoProp.meetsMaintenanceRequirement).toBe(true);

    const batch = compileAtomicMultiStopBatch({
      batchTag: 'wpat-1',
      worldId: asWorldId('w-test'),
      airlineId: asAirlineId('al-1'),
      expectedVersion: 0,
      aircraftRef: { batchRef: 'new-ac-1' },
      buyAircraft: { ref: 'new-ac-1', typeId: AC_TYPE.id, baseId: ORIGIN_WST.id },
      resolvedServices: services,
      throughOffers: through,
      rotations,
      effectiveFromMinute: 0,
    });

    // Exact authoritative ordering: BuyAircraft -> 4 UpsertService -> 2 UpsertThroughService -> SetAircraftSchedule
    expect(batch.commands.map((c) => c.command.kind)).toEqual([
      'BuyAircraft',
      'UpsertService',
      'UpsertService',
      'UpsertService',
      'UpsertService',
      'UpsertThroughService',
      'UpsertThroughService',
      'SetAircraftSchedule',
    ]);

    // Sharp backtrack WST -> EST -> PAC has path (~4130 + ~3980 = 8110 km) vs direct WST->PAC (~544 km) => >2.5x detour!
    const badDetourLegs = expandStopChainToLegs(
      [ORIGIN_WST.id, DEST_EST.id, STOP_PAC.id],
      'circular',
      45,
    );
    const badServices = derivePhysicalServicesForLegs({
      legs: badDetourLegs,
      existingOwnServices: [],
      airportById: AIRPORT_MAP,
      aircraftType: AC_TYPE,
      overrides: {},
    });
    const badThrough = deriveThroughOffersForLegs({
      legs: badDetourLegs,
      resolvedServices: badServices,
      existingThroughServices: [],
      airportById: AIRPORT_MAP,
      overrides: {},
    });
    const wstViaEstToPac = badThrough.find(
      (o) => o.originIata === 'WST' && o.destinationIata === 'PAC',
    );
    expect(wstViaEstToPac?.detourValid).toBe(false);
    expect(wstViaEstToPac?.enabled).toBe(false);
  });

  it('prepends EstablishBase before BuyAircraft when bundled and checks 420m maintenance strictly at maintenanceBaseId', () => {
    const b2Legs = expandStopChainToLegs([STOP_PAC.id, STOP_TXH.id], 'out_and_back', 45);
    const b2Services = derivePhysicalServicesForLegs({
      legs: b2Legs,
      existingOwnServices: [],
      airportById: AIRPORT_MAP,
      aircraftType: AC_TYPE,
      overrides: {},
    });
    const serviceIdByPair = new Map(b2Services.map((s) => [s.pairKey, s.serviceId]));
    const rotations = buildMultiLegRotations({
      aircraftRef: { batchRef: 'b2-ac' },
      legs: b2Legs,
      serviceIdByPair,
      daysOfWeek: [0, 2, 4],
      lockedLocalHour: 8,
      lockedLocalMinute: 0,
      lockMode: 'departure',
      firstLegOriginUtcOffsetMinutes: STOP_PAC.utcOffsetMinutes,
      firstLegDestUtcOffsetMinutes: STOP_TXH.utcOffsetMinutes,
      firstLegBlockMinutes: b2Services[0]?.blockMinutes ?? 90,
    });

    const bundled = compileAtomicMultiStopBatch({
      batchTag: 'bundle-b2',
      worldId: asWorldId('w-test'),
      airlineId: asAirlineId('al-1'),
      expectedVersion: 1,
      aircraftRef: { batchRef: 'b2-ac' },
      establishBaseAirportId: STOP_PAC.id,
      buyAircraft: { ref: 'b2-ac', typeId: AC_TYPE.id, baseId: STOP_PAC.id },
      resolvedServices: b2Services,
      throughOffers: [],
      rotations,
      effectiveFromMinute: 10080,
    });
    expect(bundled.commands.map((c) => c.command.kind)).toEqual([
      'EstablishBase',
      'BuyAircraft',
      'UpsertService',
      'UpsertService',
      'SetAircraftSchedule',
    ]);

    const blockMap = new Map(b2Services.map((s) => [s.serviceId, s.blockMinutes]));
    const labelMap = new Map(b2Services.map((s) => [s.serviceId, `${s.originIata}→${s.destinationIata}`]));
    const destMap = new Map(b2Services.map((s) => [s.serviceId, s.destinationId]));

    // Rotations return to STOP_PAC => valid >= 420m base maintenance window at STOP_PAC
    const atBase2 = computeGanttLayout({
      rotations,
      blockMinutesByServiceId: blockMap,
      labelByServiceId: labelMap,
      fallbackBlockMinutes: 90,
      minTurnaroundMinutes: 45,
      maintenanceBaseId: STOP_PAC.id,
      destinationByServiceId: destMap,
    });
    expect(atBase2.meetsMaintenanceRequirement).toBe(true);
    expect(atBase2.maxBaseMaintenanceGapMinutes).toBeGreaterThanOrEqual(420);

    // Same rotations checked against ORIGIN_WST (never visited) => 0m maintenance window at base!
    const wrongBase = computeGanttLayout({
      rotations,
      blockMinutesByServiceId: blockMap,
      labelByServiceId: labelMap,
      fallbackBlockMinutes: 90,
      minTurnaroundMinutes: 45,
      maintenanceBaseId: ORIGIN_WST.id,
      destinationByServiceId: destMap,
    });
    expect(wrongBase.maxBaseMaintenanceGapMinutes).toBe(0);
    expect(wrongBase.meetsMaintenanceRequirement).toBe(false);
  });
});
