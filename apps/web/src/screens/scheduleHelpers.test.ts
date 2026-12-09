import { asAircraftId, asAirportId, asAircraftTypeId, type AircraftTypeFixture, type PublicAirportView } from '@airline-tycoon/shared';
import { describe, expect, it } from 'vitest';
import {
  buildRoundTripRotations,
  computeGanttLayout,
  computeUtcDepartureMinuteFromLock,
  estimateBlockMinutes,
  estimateDistanceMeters,
  estimateReferenceFareCents,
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

const AC_TYPE: AircraftTypeFixture = {
  id: asAircraftTypeId('SYN-N180'),
  modelCode: 'SYN-N180',
  manufacturer: 'SynthAir',
  name: 'SynthJet N180',
  economySeats: 180,
  rangeMeters: 6_200_000,
  cruiseKmh: 840,
  turnaroundMinutes: 45,
  fuelBurnKgPerKmMilli: 2400,
  fixedFuelKgMilli: 300_000,
  maintenanceCentsPerBlockHour: 95_000,
  crewCentsPerBlockHour: 85_000,
  purchasePriceCents: '4500000000',
  minRunwayLengthMeters: 2100,
};

describe('apps/web/src/screens scheduleHelpers (Gantt, locks & auto-space)', () => {
  it('converts local departure lock and target local arrival lock accurately across UTC offsets', () => {
    // 08:00 local Monday at UTC-08:00 => 16:00 UTC Monday (960)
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

    // Arrival lock at 16:20 local Monday at UTC-05:00 => 21:20 UTC Monday (1280) - 320m = 960 UTC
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

    // Late Sunday 22:00 UTC departure wraps across 10,080 into Monday!
    const rotations = buildRoundTripRotations({
      aircraftRef: { aircraftId: asAircraftId('ac-1') },
      outboundServiceId: 'SVC_OUT',
      returnServiceId: 'SVC_RET',
      daysOfWeek: [6], // Sunday local
      lockedLocalHour: 14, // 14:00 UTC-08:00 => 22:00 UTC Sunday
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
    expect(layout.bars.some((b) => b.dayIndex === 0)).toBe(true); // Wrapped onto Monday!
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
});
