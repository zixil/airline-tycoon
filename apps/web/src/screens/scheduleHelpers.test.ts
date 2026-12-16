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
  WEEKDAY_PRESETS,
  applyWaveLegDwellEdit,
  applyWaveLegLocalDepartureEdit,
  buildMultiLegRotations,
  buildRoundTripRotations,
  chooseDefaultCadenceForWave,
  compileAtomicMultiStopBatch,
  compileWavesToRotations,
  computeGanttLayout,
  computeMultiAircraftAssignmentPlan,
  computeServicesSevenDayCoverage,
  computeUtcDepartureMinuteFromLock,
  computeWaveLegTimings,
  decompileScheduleToWaves,
  derivePhysicalServicesForLegs,
  deriveThroughOffersForLegs,
  estimateBlockMinutes,
  estimateDistanceMeters,
  estimateReferenceFareCents,
  expandCustomLegs,
  expandStopChainToLegs,
  expandWaveDraftLegs,
  indicesToWeekdayFlags,
  nudgeLocalTime,
  orientStopsBaseFirst,
  pickDefaultDestinationForBase,
  proposeAutoSpacedMultiLegSchedule,
  proposeAutoSpacedSchedule,
  resetWaveDwellsToMinTurnaround,
  resolveScheduleHandoff,
  validateWaveDayOccupancy,
  weekdayFlagsToIndices,
} from './scheduleHelpers.js';
import { createDefaultWaveDraft, type RotationWaveDraft } from '../state/useAppStore.js';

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

  it('P1-1.5: compiles and decompiles multi-wave schedules symmetrically across UTC+8 early-morning and UTC-5 late-evening boundaries without weekday drift', () => {
    const pekUtcPlus8: PublicAirportView = {
      ...ORIGIN_WST,
      id: asAirportId('APT_PEK'),
      iataCode: 'PEK',
      icaoCode: 'ZBAA',
      utcOffsetMinutes: 480,
    };
    const tfuUtcPlus8: PublicAirportView = {
      ...STOP_PAC,
      id: asAirportId('APT_TFU'),
      iataCode: 'TFU',
      icaoCode: 'ZUTF',
      utcOffsetMinutes: 480,
    };
    const airportMap = new Map<string, PublicAirportView>([
      [pekUtcPlus8.id, pekUtcPlus8],
      [tfuUtcPlus8.id, tfuUtcPlus8],
      [DEST_EST.id, DEST_EST],
      [STOP_TXH.id, STOP_TXH],
    ]);

    // Wave 1: PEK (UTC+8) Mon + Tue 02:00 local (= Sun 18:00 UTC and Mon 18:00 UTC!)
    const wave1: RotationWaveDraft = {
      ...createDefaultWaveDraft('wave-1', [pekUtcPlus8.id, tfuUtcPlus8.id], 50),
      lockedLocalHour: 2,
      lockedLocalMinute: 0,
      operatingDays: indicesToWeekdayFlags([0, 1]), // Mon + Tue
      legDwells: [50, 65],
    };
    // Wave 2 (duplicate at different hour on Fri + Sun): PEK <-> TFU at 14:30 local
    const nudged = nudgeLocalTime(14, 15, 15);
    const wave2: RotationWaveDraft = {
      ...wave1,
      waveId: 'wave-2',
      lockedLocalHour: nudged.hour,
      lockedLocalMinute: nudged.minute,
      operatingDays: indicesToWeekdayFlags([4, 6]), // Fri + Sun
      legDwells: [45, 45],
    };

    const serviceIdByPair = new Map([
      ['APT_PEK->APT_TFU', 'SVC_PEK_TFU'],
      ['APT_TFU->APT_PEK', 'SVC_TFU_PEK'],
      ['APT_EST->APT_TXH', 'SVC_EST_TXH'],
      ['APT_TXH->APT_EST', 'SVC_TXH_EST'],
    ]);
    const blockByPair = new Map([
      ['APT_PEK->APT_TFU', 165],
      ['APT_TFU->APT_PEK', 165],
      ['APT_EST->APT_TXH', 210],
      ['APT_TXH->APT_EST', 210],
    ]);

    const compiledPek = compileWavesToRotations({
      waves: [wave1, wave2],
      aircraftRef: { aircraftId: asAircraftId('AC_0001') },
      minTurnaroundMinutes: 40,
      serviceIdByPair,
      airportById: airportMap,
      blockMinutesByPair: blockByPair,
    });
    expect(compiledPek.rotations).toHaveLength(4);
    // Mon 02:00 UTC+8 = Sun 18:00 UTC = 6 * 1440 + 1080 = 9720
    expect(compiledPek.rotations.some((r) => r.departureMinuteOfWeek === 9720)).toBe(true);

    const endpoints = new Map([
      ['SVC_PEK_TFU', { originId: 'APT_PEK', destinationId: 'APT_TFU' }],
      ['SVC_TFU_PEK', { originId: 'APT_TFU', destinationId: 'APT_PEK' }],
      ['SVC_EST_TXH', { originId: 'APT_EST', destinationId: 'APT_TXH' }],
      ['SVC_TXH_EST', { originId: 'APT_TXH', destinationId: 'APT_EST' }],
    ]);

    const decompiledPek = decompileScheduleToWaves({
      rotations: compiledPek.rotations,
      serviceEndpointsById: endpoints,
      airportById: airportMap,
      minTurnaroundMinutes: 40,
    });
    expect(decompiledPek).toHaveLength(2);
    expect(decompiledPek[0]?.lockedLocalHour).toBe(2);
    expect(decompiledPek[0]?.lockedLocalMinute).toBe(0);
    expect(
      weekdayFlagsToIndices(decompiledPek[0]?.operatingDays ?? WEEKDAY_PRESETS.clear),
    ).toEqual([0, 1]); // Mon + Tue preserved!
    expect(decompiledPek[0]?.legDwells).toEqual([50, 65]);
    expect(decompiledPek[1]?.lockedLocalHour).toBe(14);
    expect(decompiledPek[1]?.lockedLocalMinute).toBe(30);
    expect(
      weekdayFlagsToIndices(decompiledPek[1]?.operatingDays ?? WEEKDAY_PRESETS.clear),
    ).toEqual([4, 6]); // Fri + Sun preserved!

    // Also verify UTC-5 late-evening: EST (UTC-5) Sun 22:00 local = Mon 03:00 UTC (180m)
    const waveEst: RotationWaveDraft = {
      ...createDefaultWaveDraft('wave-est', [DEST_EST.id, STOP_TXH.id], 45),
      lockedLocalHour: 22,
      lockedLocalMinute: 0,
      operatingDays: indicesToWeekdayFlags([4, 6]), // Fri + Sun
    };
    const compiledEst = compileWavesToRotations({
      waves: [waveEst],
      aircraftRef: { aircraftId: asAircraftId('AC_0002') },
      minTurnaroundMinutes: 40,
      serviceIdByPair,
      airportById: airportMap,
      blockMinutesByPair: blockByPair,
    });
    expect(compiledEst.rotations.some((r) => r.departureMinuteOfWeek === 180)).toBe(true);

    const decompiledEst = decompileScheduleToWaves({
      rotations: compiledEst.rotations,
      serviceEndpointsById: endpoints,
      airportById: airportMap,
      minTurnaroundMinutes: 40,
    });
    expect(decompiledEst).toHaveLength(1);
    expect(decompiledEst[0]?.lockedLocalHour).toBe(22);
    expect(
      weekdayFlagsToIndices(decompiledEst[0]?.operatingDays ?? WEEKDAY_PRESETS.clear),
    ).toEqual([4, 6]); // Fri + Sun preserved!
  });

  it('P1-1.5: supports per-leg dwell & direct departure editing (Cascade ON vs OFF, minTurnaround floor, reset, and >180m through-dwell flag)', () => {
    const baseWave: RotationWaveDraft = {
      ...createDefaultWaveDraft('wave-3stop', [ORIGIN_WST.id, STOP_PAC.id, STOP_TXH.id], 60),
      legDwells: [60, 90, 60, 60],
      lockedLocalHour: 8,
      lockedLocalMinute: 0,
      cascadeDwellChanges: true,
    };
    const legs = expandWaveDraftLegs(baseWave, AC_TYPE.turnaroundMinutes);
    const services = derivePhysicalServicesForLegs({
      legs,
      existingOwnServices: [],
      airportById: AIRPORT_MAP,
      aircraftType: AC_TYPE,
      overrides: {},
    });

    const initialTimings = computeWaveLegTimings({
      wave: baseWave,
      airportById: AIRPORT_MAP,
      resolvedServices: services,
      minTurnaroundMinutes: AC_TYPE.turnaroundMinutes,
      maintenanceBaseId: ORIGIN_WST.id,
    });
    expect(initialTimings.rows).toHaveLength(4);
    expect(initialTimings.hasThroughDwellViolation).toBe(false);

    // Cascade ON: adding +40m at Stop 0 shifts Leg 1, Leg 2, Leg 3 departures by +40m and increases total cycle by +40m
    const cascaded = applyWaveLegDwellEdit(baseWave, 0, 100, AC_TYPE.turnaroundMinutes);
    expect(cascaded.legDwells).toEqual([100, 90, 60, 60]);
    const cascadedTimings = computeWaveLegTimings({
      wave: cascaded,
      airportById: AIRPORT_MAP,
      resolvedServices: services,
      minTurnaroundMinutes: AC_TYPE.turnaroundMinutes,
    });
    expect(cascadedTimings.totalCycleMinutes).toBe(initialTimings.totalCycleMinutes + 40);

    // Cascade OFF: adding +30m at Stop 0 absorbs -30m slack from Stop 1 (90 -> 60 >= 40 minTurnaround), keeping total cycle unchanged!
    const nonCascadeWave: RotationWaveDraft = { ...baseWave, cascadeDwellChanges: false };
    const absorbed = applyWaveLegDwellEdit(nonCascadeWave, 0, 90, AC_TYPE.turnaroundMinutes);
    expect(absorbed.legDwells).toEqual([90, 60, 60, 60]);
    const absorbedTimings = computeWaveLegTimings({
      wave: absorbed,
      airportById: AIRPORT_MAP,
      resolvedServices: services,
      minTurnaroundMinutes: AC_TYPE.turnaroundMinutes,
    });
    expect(absorbedTimings.totalCycleMinutes).toBe(initialTimings.totalCycleMinutes);

    // Clamps below minTurnaround (40m) and clamps slack absorption at minTurnaround
    const floorClamped = applyWaveLegDwellEdit(baseWave, 0, 10, AC_TYPE.turnaroundMinutes);
    expect(floorClamped.legDwells[0]).toBe(40);

    // Direct next-leg Local Departure HH:MM edit recomputes preceding stop dwell (including >180m through-dwell violation)
    const leg0ArrMin =
      (initialTimings.rows[0]?.arrLocalHour ?? 0) * 60 +
      (initialTimings.rows[0]?.arrLocalMinute ?? 0);
    const targetLeg1DepMin = leg0ArrMin + 210; // 210m > 180m MAX_THROUGH_DWELL_MINUTES!
    const directEdited = applyWaveLegLocalDepartureEdit({
      wave: baseWave,
      legIndex: 1,
      newLocalHour: Math.floor(targetLeg1DepMin / 60) % 24,
      newLocalMinute: targetLeg1DepMin % 60,
      timingRows: initialTimings.rows,
      minTurnaroundMinutes: AC_TYPE.turnaroundMinutes,
    });
    expect(directEdited.legDwells[0]).toBe(210);
    const violationTimings = computeWaveLegTimings({
      wave: directEdited,
      airportById: AIRPORT_MAP,
      resolvedServices: services,
      minTurnaroundMinutes: AC_TYPE.turnaroundMinutes,
    });
    expect(violationTimings.hasThroughDwellViolation).toBe(true);

    // Reset dwells to minTurnaround
    const reset = resetWaveDwellsToMinTurnaround(directEdited, AC_TYPE.turnaroundMinutes);
    expect(reset.legDwells).toEqual([40, 40, 40, 40]);
  });

  it('P1-1.5: detects >24h circular 10,080m self-overlaps (adjacent-day and Sun->Mon wrap) and auto-downgrades default cadence', () => {
    const lhrUtc0: PublicAirportView = {
      ...ORIGIN_WST,
      id: asAirportId('APT_LHR'),
      iataCode: 'LHR',
      icaoCode: 'EGLL',
      latitudeMicrodeg: 51_470_000,
      longitudeMicrodeg: -454_300,
      utcOffsetMinutes: 0,
    };
    const sydUtc10: PublicAirportView = {
      ...ORIGIN_WST,
      id: asAirportId('APT_SYD'),
      iataCode: 'SYD',
      icaoCode: 'YSSY',
      latitudeMicrodeg: -33_946_100,
      longitudeMicrodeg: 151_177_200,
      utcOffsetMinutes: 600,
    };
    const ultraLongType: AircraftTypeFixture = {
      ...AC_TYPE,
      id: asAircraftTypeId('AC_ULR_300'),
      rangeMeters: 20_000_000,
      cruiseKmh: 900,
      turnaroundMinutes: 90,
    };
    const ulrAirports = new Map<string, PublicAirportView>([
      [lhrUtc0.id, lhrUtc0],
      [sydUtc10.id, sydUtc10],
    ]);

    // LHR <-> SYD (~17,000 km => ~1,155m each leg + 90m dwells => ~2,490m = 41h 30m cycle, in 24h..48h band)
    const ulrWave = createDefaultWaveDraft('wave-ulr', [lhrUtc0.id, sydUtc10.id], 90);
    const ulrLegs = expandWaveDraftLegs(ulrWave, 90);
    const ulrServices = derivePhysicalServicesForLegs({
      legs: ulrLegs,
      existingOwnServices: [],
      airportById: ulrAirports,
      aircraftType: ultraLongType,
      overrides: {},
    });
    const blockMap = new Map(ulrServices.map((s) => [s.serviceId, s.blockMinutes]));
    const destMap = new Map(ulrServices.map((s) => [s.serviceId, s.destinationId]));

    // Daily (7x) must be invalid due to >24h self-overlap
    const dailyOcc = validateWaveDayOccupancy({
      wave: { ...ulrWave, operatingDays: WEEKDAY_PRESETS.daily },
      otherWavesRotations: [],
      airportById: ulrAirports,
      resolvedServices: ulrServices,
      blockMinutesByServiceId: blockMap,
      destinationByServiceId: destMap,
      minTurnaroundMinutes: 90,
      maintenanceBaseId: lhrUtc0.id,
    });
    expect(dailyOcc.exceeds24Hours).toBe(true);
    expect(dailyOcc.maxFixedTimeWeeklyFrequency).toBe(3);
    expect(dailyOcc.currentSelectionValid).toBe(false);
    expect(dailyOcc.presetAvailability.daily.valid).toBe(false);
    expect(dailyOcc.presetAvailability.mwf.valid).toBe(true);

    // Auto-downgrade chooses MWF (3x/wk) for 24h..48h cycle!
    const default24to48 = chooseDefaultCadenceForWave({
      wave: ulrWave,
      otherWavesRotations: [],
      airportById: ulrAirports,
      resolvedServices: ulrServices,
      blockMinutesByServiceId: blockMap,
      destinationByServiceId: destMap,
      minTurnaroundMinutes: 90,
      maintenanceBaseId: lhrUtc0.id,
    });
    expect(weekdayFlagsToIndices(default24to48)).toEqual([0, 2, 4]); // Mon, Wed, Fri

    // With MWF selected, Tue (adjacent to Mon) AND Sun (Sun->Mon 10,080m wrap into Mon!) are both blocked with same_wave_overlap!
    const mwfOcc = validateWaveDayOccupancy({
      wave: { ...ulrWave, operatingDays: default24to48 },
      otherWavesRotations: [],
      airportById: ulrAirports,
      resolvedServices: ulrServices,
      blockMinutesByServiceId: blockMap,
      destinationByServiceId: destMap,
      minTurnaroundMinutes: 90,
      maintenanceBaseId: lhrUtc0.id,
    });
    expect(mwfOcc.currentSelectionValid).toBe(true);
    expect(mwfOcc.dayStatuses[1].canEnable).toBe(false);
    expect(mwfOcc.dayStatuses[1].conflictKind).toBe('same_wave_overlap');
    expect(mwfOcc.dayStatuses[6].canEnable).toBe(false); // Sun -> Mon wrap!
    expect(mwfOcc.dayStatuses[6].conflictKind).toBe('same_wave_overlap');
    expect(mwfOcc.dayStatuses[6].conflictingDayIndex).toBe(0);

    // Stretch dwell so cycle enters 48h..72h band (~55h = 3,300m) => auto-downgrades to Mon + Thu (2x/wk)!
    const cycle55hWave: RotationWaveDraft = {
      ...ulrWave,
      legDwells: [500, 500],
    };
    const default48to72 = chooseDefaultCadenceForWave({
      wave: cycle55hWave,
      otherWavesRotations: [],
      airportById: ulrAirports,
      resolvedServices: ulrServices,
      blockMinutesByServiceId: blockMap,
      destinationByServiceId: destMap,
      minTurnaroundMinutes: 90,
      maintenanceBaseId: lhrUtc0.id,
    });
    expect(weekdayFlagsToIndices(default48to72)).toEqual([0, 3]); // Mon + Thu
  });

  it('P1-1.5: staggers non-daily (Mon+Tue, Mon/Tue/Thu/Fri) and daily (6/7 on 2 tails, 7/7 on 3 tails) targets, Time-Bank Offset, Manual overrides, and 7-day Origin-Local coverage', () => {
    const baseB: PublicAirportView = {
      ...ORIGIN_WST,
      id: asAirportId('APT_HKG'),
      iataCode: 'HKG',
      icaoCode: 'VHHH',
      latitudeMicrodeg: 22_308_000,
      longitudeMicrodeg: 113_918_500,
      utcOffsetMinutes: 480,
    };
    const longDest: PublicAirportView = {
      ...DEST_EST,
      id: asAirportId('APT_JFK'),
      iataCode: 'JFK',
      icaoCode: 'KJFK',
      latitudeMicrodeg: 40_641_300,
      longitudeMicrodeg: -73_778_100,
      utcOffsetMinutes: -300,
    };
    const longType: AircraftTypeFixture = {
      ...AC_TYPE,
      id: asAircraftTypeId('AC_WB_320'),
      rangeMeters: 16_000_000,
      cruiseKmh: 890,
      turnaroundMinutes: 90,
    };
    const map = new Map<string, PublicAirportView>([
      [baseB.id, baseB],
      [longDest.id, longDest],
    ]);

    const makePlane = (idx: number) => ({
      key: `AC_000${String(idx)}`,
      label: `AC_000${String(idx)}`,
      aircraftRef: { aircraftId: asAircraftId(`AC_000${String(idx)}`) },
      aircraftType: longType,
      maintenanceBaseId: baseB.id,
      existingRotations: [],
      existingBlockMinutesByServiceId: new Map<string, number>(),
      existingDestinationByServiceId: new Map<string, string>(),
    });

    // HKG <-> JFK (~12,970 km => ~895m each leg + 90m dwells => ~1,970m = 32h 50m cycle > 24h)
    // 1. Non-daily Target Mon + Tue across 2 planes => Plane 1: Mon, Plane 2: Tue
    const monTuePlan = computeMultiAircraftAssignmentPlan({
      mode: 'day_stagger',
      targetDays: indicesToWeekdayFlags([0, 1]),
      baseLocalHour: 2, // 02:00 HKG UTC+8 (= prev day 18:00 UTC!)
      baseLocalMinute: 0,
      timeBankStepMinutes: 360,
      stopAirportIds: [baseB.id, longDest.id],
      loopPattern: 'out_and_back',
      candidates: [makePlane(1), makePlane(2)],
      airportById: map,
      existingOwnServices: [],
      serviceOverrides: {},
    });
    expect(monTuePlan.allPlanesValid).toBe(true);
    expect(monTuePlan.coveredTargetDayCount).toBe(2);
    expect(
      weekdayFlagsToIndices(monTuePlan.perPlane[0]?.assignedDays ?? WEEKDAY_PRESETS.clear),
    ).toEqual([0]); // Mon
    expect(
      weekdayFlagsToIndices(monTuePlan.perPlane[1]?.assignedDays ?? WEEKDAY_PRESETS.clear),
    ).toEqual([1]); // Tue

    // 2. Non-daily Target Mon/Tue/Thu/Fri across 2 planes => Plane 1: Mon/Thu, Plane 2: Tue/Fri
    const mttfPlan = computeMultiAircraftAssignmentPlan({
      mode: 'day_stagger',
      targetDays: indicesToWeekdayFlags([0, 1, 3, 4]),
      baseLocalHour: 9,
      baseLocalMinute: 0,
      timeBankStepMinutes: 360,
      stopAirportIds: [baseB.id, longDest.id],
      loopPattern: 'out_and_back',
      candidates: [makePlane(1), makePlane(2)],
      airportById: map,
      existingOwnServices: [],
      serviceOverrides: {},
    });
    expect(mttfPlan.allPlanesValid).toBe(true);
    expect(mttfPlan.coveredTargetDayCount).toBe(4);
    expect(
      weekdayFlagsToIndices(mttfPlan.perPlane[0]?.assignedDays ?? WEEKDAY_PRESETS.clear),
    ).toEqual([0, 3]);
    expect(
      weekdayFlagsToIndices(mttfPlan.perPlane[1]?.assignedDays ?? WEEKDAY_PRESETS.clear),
    ).toEqual([1, 4]);

    // 3. Daily 7/7 on >24h route: 2 planes achieve 6/7; 3 planes achieve full 7/7 (Mon/Thu, Tue/Fri/Sun, Wed/Sat)!
    const twoPlanesDaily = computeMultiAircraftAssignmentPlan({
      mode: 'day_stagger',
      targetDays: WEEKDAY_PRESETS.daily,
      baseLocalHour: 9,
      baseLocalMinute: 0,
      timeBankStepMinutes: 360,
      stopAirportIds: [baseB.id, longDest.id],
      loopPattern: 'out_and_back',
      candidates: [makePlane(1), makePlane(2)],
      airportById: map,
      existingOwnServices: [],
      serviceOverrides: {},
    });
    expect(twoPlanesDaily.allPlanesValid).toBe(true);
    expect(twoPlanesDaily.coveredTargetDayCount).toBe(6);

    const threePlanesDaily = computeMultiAircraftAssignmentPlan({
      mode: 'day_stagger',
      targetDays: WEEKDAY_PRESETS.daily,
      baseLocalHour: 9,
      baseLocalMinute: 0,
      timeBankStepMinutes: 360,
      stopAirportIds: [baseB.id, longDest.id],
      loopPattern: 'out_and_back',
      candidates: [makePlane(1), makePlane(2), makePlane(3)],
      airportById: map,
      existingOwnServices: [],
      serviceOverrides: {},
    });
    expect(threePlanesDaily.allPlanesValid).toBe(true);
    expect(threePlanesDaily.coveredTargetDayCount).toBe(7);
    expect(
      weekdayFlagsToIndices(threePlanesDaily.perPlane[0]?.assignedDays ?? WEEKDAY_PRESETS.clear),
    ).toEqual([0, 3]);
    expect(
      weekdayFlagsToIndices(threePlanesDaily.perPlane[1]?.assignedDays ?? WEEKDAY_PRESETS.clear),
    ).toEqual([1, 4, 6]);
    expect(
      weekdayFlagsToIndices(threePlanesDaily.perPlane[2]?.assignedDays ?? WEEKDAY_PRESETS.clear),
    ).toEqual([2, 5]);

    // 4. Verify 7-day Origin-Local coverage strip on early-morning UTC+8 Mon+Tue (02:00 HKG = Sun/Mon 18:00 UTC)
    // does NOT shift Mon+Tue into Sun+Mon!
    const coverage = computeServicesSevenDayCoverage({
      services: [{ id: 'SVC_HKG_JFK', originId: baseB.id, destinationId: longDest.id }],
      aircraftSchedules: monTuePlan.perPlane.map((p) => ({
        chipKey: p.key,
        kind: 'committed',
        aircraftId: p.key,
        label: p.label,
        isQueued: false,
        rotations: p.combinedRotations,
      })),
      airportById: map,
      blockMinutesByServiceId: new Map([
        ['SVC_HKG_JFK', 895],
        ['SVC_JFK_HKG', 895],
      ]),
    });
    const hkgJfkCov = coverage.get('SVC_HKG_JFK');
    expect(hkgJfkCov?.dayCounts).toEqual([1, 1, 0, 0, 0, 0, 0]); // Mon=1, Tue=1 in HKG Local Time!
    expect(hkgJfkCov?.totalWeeklyFrequency).toBe(2);
    expect(hkgJfkCov?.assignedAircraft.map((c) => `${c.label}:${String(c.weeklyFrequency)}`)).toEqual([
      'AC_0001:1',
      'AC_0002:1',
    ]);

    // 5. Short-haul Time-Bank Offset & Manual per-plane override
    const shortMap = new Map<string, PublicAirportView>([
      [ORIGIN_WST.id, ORIGIN_WST],
      [STOP_PAC.id, STOP_PAC],
    ]);
    const makeShortPlane = (idx: number, manualOverride?: { operatingDays: typeof WEEKDAY_PRESETS.clear; localHour: number; localMinute: number }) => ({
      key: `AC_S${String(idx)}`,
      label: `AC_S${String(idx)}`,
      aircraftRef: { aircraftId: asAircraftId(`AC_S${String(idx)}`) },
      aircraftType: AC_TYPE,
      maintenanceBaseId: ORIGIN_WST.id,
      existingRotations: [],
      existingBlockMinutesByServiceId: new Map<string, number>(),
      existingDestinationByServiceId: new Map<string, string>(),
      ...(manualOverride !== undefined ? { manualOverride } : {}),
    });

    const timeBankPlan = computeMultiAircraftAssignmentPlan({
      mode: 'time_bank',
      targetDays: indicesToWeekdayFlags([0, 1]), // Mon + Tue
      baseLocalHour: 8,
      baseLocalMinute: 0,
      timeBankStepMinutes: 360, // +6h
      stopAirportIds: [ORIGIN_WST.id, STOP_PAC.id],
      loopPattern: 'out_and_back',
      candidates: [makeShortPlane(1), makeShortPlane(2)],
      airportById: shortMap,
      existingOwnServices: [],
      serviceOverrides: {},
    });
    expect(timeBankPlan.allPlanesValid).toBe(true);
    expect(timeBankPlan.perPlane[0]?.localHour).toBe(8);
    expect(timeBankPlan.perPlane[1]?.localHour).toBe(14);
    expect(timeBankPlan.combinedDayCounts).toEqual([2, 2, 0, 0, 0, 0, 0]);

    const manualPlan = computeMultiAircraftAssignmentPlan({
      mode: 'manual',
      targetDays: indicesToWeekdayFlags([0, 1, 4]),
      baseLocalHour: 8,
      baseLocalMinute: 0,
      timeBankStepMinutes: 360,
      stopAirportIds: [ORIGIN_WST.id, STOP_PAC.id],
      loopPattern: 'out_and_back',
      candidates: [
        makeShortPlane(1, { operatingDays: indicesToWeekdayFlags([0, 1]), localHour: 7, localMinute: 30 }),
        makeShortPlane(2, { operatingDays: indicesToWeekdayFlags([4]), localHour: 15, localMinute: 0 }),
      ],
      airportById: shortMap,
      existingOwnServices: [],
      serviceOverrides: {},
    });
    expect(manualPlan.allPlanesValid).toBe(true);
    expect(manualPlan.combinedDayCounts).toEqual([1, 1, 0, 0, 1, 0, 0]);
  });

  it('P1-1.5 handoff: pickDefaultDestinationForBase avoids distant AAA fallback and resolveScheduleHandoff handles base-first orientation & Cases 1/2/3 deterministically', () => {
    const pek: PublicAirportView = {
      ...ORIGIN_WST,
      id: asAirportId('APT_PEK'),
      iataCode: 'PEK',
      icaoCode: 'ZBAA',
      name: 'Beijing Capital',
      city: 'Beijing',
      country: 'CN',
      region: 'APAC',
      latitudeMicrodeg: 40_079_900,
      longitudeMicrodeg: 116_603_100,
      movementsPerHour: 88,
      movementsPer15Minutes: 26,
      populationCatchment: 21_500_000,
      longestRunwayMeters: 3800,
      utcOffsetMinutes: 480,
    };
    const aaa: PublicAirportView = {
      ...ORIGIN_WST,
      id: asAirportId('APT_AAA'),
      iataCode: 'AAA',
      icaoCode: 'NTGA',
      name: 'Anaa Atoll',
      city: 'Anaa',
      country: 'PF',
      region: 'OC',
      latitudeMicrodeg: -17_352_600,
      longitudeMicrodeg: -145_510_000,
      movementsPerHour: 6,
      movementsPer15Minutes: 2,
      populationCatchment: 800,
      longestRunwayMeters: 1500,
      utcOffsetMinutes: -600,
    };
    const pvg: PublicAirportView = {
      ...pek,
      id: asAirportId('APT_PVG'),
      iataCode: 'PVG',
      icaoCode: 'ZSPD',
      name: 'Shanghai Pudong',
      city: 'Shanghai',
      latitudeMicrodeg: 31_143_400,
      longitudeMicrodeg: 121_805_200,
      movementsPerHour: 82,
      movementsPer15Minutes: 24,
      populationCatchment: 24_000_000,
      longestRunwayMeters: 4000,
    };
    const can: PublicAirportView = {
      ...pek,
      id: asAirportId('APT_CAN'),
      iataCode: 'CAN',
      icaoCode: 'ZGGG',
      name: 'Guangzhou Baiyun',
      city: 'Guangzhou',
      latitudeMicrodeg: 23_392_400,
      longitudeMicrodeg: 113_298_800,
      movementsPerHour: 76,
      movementsPer15Minutes: 22,
      populationCatchment: 18_000_000,
      longestRunwayMeters: 3800,
    };

    const allAirports = [aaa, can, pek, pvg];
    const airportById = new Map(allAirports.map((a) => [a.id, a] as const));

    // Even with AAA first alphabetically, pickDefaultDestinationForBase picks PVG (1,088 km, highest hub rank)
    const defaultDest = pickDefaultDestinationForBase(pek, allAirports, AC_TYPE);
    expect(defaultDest?.id).toBe(pvg.id);

    // Base-first orientation: canonical CAN <-> PEK with PEK as single base -> [PEK, CAN]
    expect(
      orientStopsBaseFirst({
        pair: { airportAId: can.id, airportBId: pek.id, directionFilter: 'both' },
        eligibleBaseIds: new Set([pek.id]),
      }),
    ).toEqual([pek.id, can.id]);

    // Dual-base orientation honors directionFilter and operatingBaseIds
    expect(
      orientStopsBaseFirst({
        pair: { airportAId: can.id, airportBId: pek.id, directionFilter: 'B_TO_A' },
        eligibleBaseIds: new Set([pek.id, can.id]),
      }),
    ).toEqual([pek.id, can.id]);
    expect(
      orientStopsBaseFirst({
        pair: { airportAId: can.id, airportBId: pek.id, directionFilter: 'both' },
        eligibleBaseIds: new Set([pek.id, can.id]),
        operatingBaseIds: new Set([pek.id]),
      }),
    ).toEqual([pek.id, can.id]);

    // Case 3: 0 aircraft at PEK -> buy_and_schedule with Wave 1 = [PEK, CAN] (never AAA)
    let waveCounter = 2;
    const case3 = resolveScheduleHandoff({
      intent: {
        handoffNonce: 1,
        source: 'single_pair',
        pair: { airportAId: can.id, airportBId: pek.id, directionFilter: 'both' },
        loopPattern: 'out_and_back',
      },
      candidates: [],
      ownServices: [],
      ownedBaseIds: [pek.id],
      plannedEligibleBaseIds: [pek.id],
      homeAirportId: pek.id,
      airports: allAirports,
      airportById,
      aircraftTypes: [AC_TYPE],
      defaultBuyTypeId: AC_TYPE.id,
      buyBatchRef: 'new-ac-1',
      currentServiceOverrides: {},
      createWaveId: () => `wave-${String(waveCounter++)}`,
    });
    expect(case3.assignmentMode).toBe('buy_and_schedule');
    expect(case3.waves[0]?.stopAirportIds).toEqual([pek.id, can.id]);

    // Case 2: Unassigned route with 2 aircraft at PEK (AC_BUSY flying PEK<->PVG, AC_IDLE with 0 rotations) -> picks AC_IDLE
    const busyRotations = buildRoundTripRotations({
      aircraftRef: { aircraftId: asAircraftId('AC_BUSY') },
      outboundServiceId: 'SVC_PEK_PVG',
      returnServiceId: 'SVC_PVG_PEK',
      blockMinutes: 135,
      dwellMinutes: 45,
      originUtcOffsetMinutes: 480,
      destinationUtcOffsetMinutes: 480,
      lockMode: 'departure',
      lockedLocalHour: 8,
      lockedLocalMinute: 0,
      daysOfWeek: [0, 1, 2, 3, 4, 5, 6],
    });
    const ownServices: RouteServiceView[] = [
      {
        id: asServiceId('SVC_PEK_PVG'),
        airlineId: asAirlineId('AIRLINE_PLAYER'),
        originId: pek.id,
        destinationId: pvg.id,
        fareCents: '16000',
        lifecycle: 'active',
        discontinueEffectiveMinute: null,
      },
      {
        id: asServiceId('SVC_PVG_PEK'),
        airlineId: asAirlineId('AIRLINE_PLAYER'),
        originId: pvg.id,
        destinationId: pek.id,
        fareCents: '16000',
        lifecycle: 'active',
        discontinueEffectiveMinute: null,
      },
    ];
    const case2 = resolveScheduleHandoff({
      intent: {
        handoffNonce: 2,
        source: 'single_pair',
        pair: { airportAId: can.id, airportBId: pek.id, directionFilter: 'both' },
        loopPattern: 'out_and_back',
      },
      candidates: [
        {
          aircraftSelectKey: 'AC_BUSY',
          identityKey: 'committed:AC_BUSY',
          kind: 'committed',
          aircraftRef: { aircraftId: asAircraftId('AC_BUSY') },
          baseId: pek.id,
          aircraftType: AC_TYPE,
          rotations: busyRotations,
        },
        {
          aircraftSelectKey: 'AC_IDLE',
          identityKey: 'committed:AC_IDLE',
          kind: 'committed',
          aircraftRef: { aircraftId: asAircraftId('AC_IDLE') },
          baseId: pek.id,
          aircraftType: AC_TYPE,
          rotations: [],
        },
      ],
      ownServices,
      ownedBaseIds: [pek.id],
      plannedEligibleBaseIds: [pek.id],
      homeAirportId: pek.id,
      airports: allAirports,
      airportById,
      aircraftTypes: [AC_TYPE],
      defaultBuyTypeId: AC_TYPE.id,
      buyBatchRef: 'new-ac-1',
      currentServiceOverrides: {},
      createWaveId: () => `wave-${String(waveCounter++)}`,
    });
    expect(case2.assignmentMode).toBe('existing');
    expect(case2.aircraftId).toBe('AC_IDLE');
    expect(case2.waves).toHaveLength(1);
    expect(case2.waves[0]?.stopAirportIds).toEqual([pek.id, can.id]);
  });

  it('P1-1.5b: projects cross-boundary airborne PEK<->CAN legs, 32m turnarounds, and [Turn Start -> Earliest Safe] freeze horizon accurately in both PEK UTC+08:00 and UTC modes', () => {
    // Week 2 Mon 00:00 UTC (simMinute = 10080):
    // Daily PEK <-> CAN at 07:00 PEK (UTC+08:00):
    // - Outbound airborne leg: Sun 23:00Z -> Mon 01:37Z (10020 -> 10177, block 157m, dwell 32m, groundUntil 10209)
    // - Mon Return: Mon 02:09Z -> Mon 04:46Z (10209 -> 10366, block 157m, dwell 32m, 42 booked seats)
    // - Tue Outbound: Mon 23:00Z -> Tue 01:37Z (11460 -> 11617, block 157m, dwell 32m)
    // - Tue Return: Tue 02:09Z -> Tue 04:46Z (11649 -> 11806, block 157m, dwell 32m)
    // - Earliest Safe Transition: 11838 (Tue 05:18Z = Tue 13:18 PEK)
    const dailyRotations = buildRoundTripRotations({
      aircraftRef: { aircraftId: asAircraftId('AC_0001') },
      outboundServiceId: 'SVC_PEK_CAN',
      returnServiceId: 'SVC_CAN_PEK',
      blockMinutes: 157,
      dwellMinutes: 32,
      originUtcOffsetMinutes: 480,
      destinationUtcOffsetMinutes: 480,
      lockMode: 'departure',
      lockedLocalHour: 7,
      lockedLocalMinute: 0,
      daysOfWeek: [0, 1, 2, 3, 4, 5, 6],
    });
    const blockMap = new Map([
      ['SVC_PEK_CAN', 157],
      ['SVC_CAN_PEK', 157],
    ]);
    const labelMap = new Map([
      ['SVC_PEK_CAN', 'PEK→CAN'],
      ['SVC_CAN_PEK', 'CAN→PEK'],
    ]);
    const destMap = new Map([
      ['SVC_PEK_CAN', 'APT_CAN'],
      ['SVC_CAN_PEK', 'APT_PEK'],
    ]);
    const frozenOccurrences = [
      {
        id: 'OCC_MON_OUT',
        rotationId: 'ROT_D1',
        serviceId: 'SVC_PEK_CAN',
        departureMinute: 10_020,
        arrivalMinute: 10_177,
        label: 'PEK→CAN',
        reservedSeats: 64,
        dwellAfterArrivalMinutes: 32,
        isInFlight: true,
      },
      {
        id: 'OCC_MON_RET',
        rotationId: 'ROT_D1',
        serviceId: 'SVC_CAN_PEK',
        departureMinute: 10_209,
        arrivalMinute: 10_366,
        label: 'CAN→PEK',
        reservedSeats: 42,
        dwellAfterArrivalMinutes: 32,
      },
      {
        id: 'OCC_TUE_OUT',
        rotationId: 'ROT_D2',
        serviceId: 'SVC_PEK_CAN',
        departureMinute: 11_460,
        arrivalMinute: 11_617,
        label: 'PEK→CAN',
        reservedSeats: 0,
        dwellAfterArrivalMinutes: 32,
      },
      {
        id: 'OCC_TUE_RET',
        rotationId: 'ROT_D2',
        serviceId: 'SVC_CAN_PEK',
        departureMinute: 11_649,
        arrivalMinute: 11_806,
        label: 'CAN→PEK',
        reservedSeats: 0,
        dwellAfterArrivalMinutes: 32,
      },
    ];

    // 1. Base Local (PEK UTC+08:00)
    const pekLayout = computeGanttLayout({
      rotations: dailyRotations,
      blockMinutesByServiceId: blockMap,
      labelByServiceId: labelMap,
      destinationByServiceId: destMap,
      fallbackBlockMinutes: 157,
      minTurnaroundMinutes: 32,
      maintenanceBaseId: 'APT_PEK',
      displayOffsetMinutes: 480,
      frozenOccurrences,
      currentSimMinute: 10_080,
      earliestUnfrozenTransitionMinute: 11_838,
      groundOccupancyUntilMinute: 10_209,
    });

    const pekFrozenFlights = pekLayout.bars.filter(
      (b) => b.kind === 'frozen' && !b.isLockedTurnaround,
    );
    expect(pekFrozenFlights).toHaveLength(4);
    // Mon 07:00-09:37 (420..577) airborne leg sits coherently on Monday with Mon 10:09-12:46 (609..766)
    const pekAirborne = pekFrozenFlights.find((b) => b.isInFlight);
    expect(pekAirborne).toBeDefined();
    expect(pekAirborne?.dayIndex).toBe(0);
    expect(pekAirborne?.startMinOfDay).toBe(420);
    expect(pekAirborne?.endMinOfDay).toBe(577);
    expect(pekAirborne?.blockMinutes).toBe(157);
    expect(pekAirborne?.dwellMinutes).toBe(32);
    expect(pekAirborne?.lockReason).toBe('in_flight');
    // Post-landing locked turnaround Mon 09:37-10:09 (577..609)
    const pekLockedTurn = pekLayout.bars.find((b) => b.kind === 'frozen' && b.isLockedTurnaround);
    expect(pekLockedTurn?.dayIndex).toBe(0);
    expect(pekLockedTurn?.startMinOfDay).toBe(577);
    expect(pekLockedTurn?.endMinOfDay).toBe(609);
    // Tue flights frozen, Wed..Sun completely unfrozen
    expect(pekFrozenFlights.filter((b) => b.dayIndex === 0)).toHaveLength(2);
    expect(pekFrozenFlights.filter((b) => b.dayIndex === 1)).toHaveLength(2);
    expect(pekFrozenFlights.filter((b) => b.dayIndex >= 2)).toHaveLength(0);
    // Freeze horizon band: Mon 08:00 (day 0, 480m) -> Tue 13:18 (day 1, 798m)
    expect(pekLayout.freezeHorizon).not.toBeNull();
    expect(pekLayout.freezeHorizon?.nowDayIndex).toBe(0);
    expect(pekLayout.freezeHorizon?.nowMinOfDay).toBe(480);
    expect(pekLayout.freezeHorizon?.cutoffDayIndex).toBe(1);
    expect(pekLayout.freezeHorizon?.cutoffMinOfDay).toBe(798);
    expect(pekLayout.freezeHorizon?.dayBands).toEqual([
      { dayIndex: 0, startMinOfDay: 480, endMinOfDay: 1440, startWeekMin: 480, endWeekMin: 1440 },
      { dayIndex: 1, startMinOfDay: 0, endMinOfDay: 798, startWeekMin: 1440, endWeekMin: 2238 },
    ]);

    // 2. UTC (UTC+00:00): ONLY Mon 00:00Z-01:37Z (0..97) is locked for the airborne leg; Sun 23:00Z-24:00Z stays unfrozen!
    const utcLayout = computeGanttLayout({
      rotations: dailyRotations,
      blockMinutesByServiceId: blockMap,
      labelByServiceId: labelMap,
      destinationByServiceId: destMap,
      fallbackBlockMinutes: 157,
      minTurnaroundMinutes: 32,
      maintenanceBaseId: 'APT_PEK',
      displayOffsetMinutes: 0,
      frozenOccurrences,
      currentSimMinute: 10_080,
      earliestUnfrozenTransitionMinute: 11_838,
      groundOccupancyUntilMinute: 10_209,
    });

    const utcFrozenFlights = utcLayout.bars.filter(
      (b) => b.kind === 'frozen' && !b.isLockedTurnaround,
    );
    const utcAirborne = utcFrozenFlights.filter((b) => b.isInFlight);
    expect(utcAirborne).toHaveLength(1);
    expect(utcAirborne[0]?.dayIndex).toBe(0);
    expect(utcAirborne[0]?.startMinOfDay).toBe(0);
    expect(utcAirborne[0]?.endMinOfDay).toBe(97);
    expect(utcAirborne[0]?.blockMinutes).toBe(157);
    expect(utcAirborne[0]?.dwellMinutes).toBe(32);
    // Upcoming Sun 23:00Z-24:00Z (dayIndex 6) MUST have ZERO frozen bars!
    expect(utcLayout.bars.filter((b) => b.kind === 'frozen' && b.dayIndex === 6)).toHaveLength(0);
    // Freeze horizon band in UTC: Mon 00:00Z (day 0, 0m) -> Tue 05:18Z (day 1, 318m)
    expect(utcLayout.freezeHorizon?.nowDayIndex).toBe(0);
    expect(utcLayout.freezeHorizon?.nowMinOfDay).toBe(0);
    expect(utcLayout.freezeHorizon?.cutoffDayIndex).toBe(1);
    expect(utcLayout.freezeHorizon?.cutoffMinOfDay).toBe(318);
  });
});
