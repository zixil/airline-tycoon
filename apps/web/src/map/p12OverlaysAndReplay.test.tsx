// @vitest-environment jsdom
import {
  asAircraftTypeId,
  asAirlineId,
  asAirportId,
  asOccurrenceId,
  asServiceId,
  type AircraftTypeFixture,
  type CompletedWeekReplayFlightView,
  type PublicAirportView,
} from '@airline-tycoon/shared';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GlobeStarfieldBackdrop } from './GlobeStarfieldBackdrop.js';
import {
  buildGeodesicRangeRingSegments,
  evaluateFeasibilityOverlayForAirports,
} from './feasibilityOverlay.js';
import { MERCATOR_MAX_LAT_DEG, interpolateFlightAtTime } from './geometry.js';
import {
  advanceReplayCursorOffset,
  buildReplayMapFlights,
  countAirborneReplayFlightsAtMinute,
  formatReplayClockDisplay,
  type ReplaySpeedMultiplier,
} from './replayHelpers.js';
import { useReplayPlaybackLoop } from './useReplayPlaybackLoop.js';
import { DEFAULT_MAP_LAYER_PREFERENCES } from './routePairs.js';
import {
  DEFAULT_STATIC_GLOBE_STARS,
  GLOBE_SPACE_BACKGROUND_HEX,
  generateStaticGlobeStars,
} from './starfield.js';
import type { MapAirportView } from './types.js';

afterEach(() => {
  cleanup();
});

function makeAirport(
  overrides: Omit<Partial<PublicAirportView>, 'id'> & { id: string; iataCode: string },
): PublicAirportView {
  return {
    id: asAirportId(overrides.id),
    iataCode: overrides.iataCode,
    icaoCode: overrides.icaoCode ?? `Z${overrides.iataCode}`,
    name: overrides.name ?? `${overrides.iataCode} Intl`,
    city: overrides.city ?? overrides.iataCode,
    country: overrides.country ?? 'US',
    region: overrides.region ?? 'NA',
    latitudeMicrodeg: overrides.latitudeMicrodeg ?? 35_000_000,
    longitudeMicrodeg: overrides.longitudeMicrodeg ?? 139_000_000,
    elevationMeters: overrides.elevationMeters ?? 20,
    plateauCategory: overrides.plateauCategory,
    utcOffsetMinutes: overrides.utcOffsetMinutes ?? 0,
    longestRunwayMeters: overrides.longestRunwayMeters ?? 3_500,
    runwayCount: overrides.runwayCount ?? 2,
    runwayEfficiencyBps: overrides.runwayEfficiencyBps ?? 9_000,
    capacityProvenance: overrides.capacityProvenance ?? 'estimated',
    capacitySourceVersion: overrides.capacitySourceVersion ?? 'test-v1',
    movementsPerHour: overrides.movementsPerHour ?? 60,
    movementsPer15Minutes: overrides.movementsPer15Minutes ?? 18,
    populationCatchment: overrides.populationCatchment ?? 4_000_000,
    incomeIndexBps: overrides.incomeIndexBps ?? 10_000,
    tourismIndexBps: overrides.tourismIndexBps ?? 10_000,
    departureFeeCents: overrides.departureFeeCents ?? 1200,
    arrivalFeeCents: overrides.arrivalFeeCents ?? 1200,
  };
}

function makeRealPhysicsJet(overrides?: Partial<AircraftTypeFixture>): AircraftTypeFixture {
  return {
    id: asAircraftTypeId('AC_TEST_REAL_JET'),
    modelCode: 'A320N',
    icaoTypeCode: 'A20N',
    manufacturer: 'Airbus',
    family: 'A320neo',
    name: 'Airbus A320neo Test',
    category: 'narrowbody',
    inProduction: true,
    introYear: 2016,
    economySeats: 180,
    rangeMeters: 6_300_000,
    cruiseKmh: 840,
    minRunwayLengthMeters: 2_100,
    turnaroundMinutes: 45,
    fuelBurnKgPerKmMilli: 2_400,
    fixedFuelKgMilli: 450_000,
    crewCentsPerBlockHour: 120_000,
    maintenanceCentsPerBlockHour: 95_000,
    purchasePriceCents: '11000000000',
    highPlateauCertified: false,
    maxExitSeats: 194,
    takeoffRunwayMtowSlMeters: 2_100,
    landingRunwayMlwSlMeters: 1_500,
    bareEmptyWeightKg: 42_000,
    operatingEmptyWeightKg: 44_700,
    maxZeroFuelWeightKg: 64_300,
    maxLandingWeightKg: 67_400,
    maxTakeoffWeightKg: 79_000,
    maxFuelCapacityKg: 21_000,
    cabinLengthCm: 2_750,
    cabinWidthCm: 370,
    aisleCount: 1,
    standardEconomyAbreast: 6,
    maxEconomyAbreast: 6,
    breguetRangeKm: 19_500,
    taxiFuelKg: 250,
    climbFuelFractionPpm: 25_000,
    landingFuelFractionPpm: 12_000,
    reserveFuelFractionPpm: 45_000,
    watFlatRatedAltitudeMeters: 1_000,
    watClimbWeightLossPpmPerMeter: 50,
    ...overrides,
  };
}

describe('P1-2 Static #080808 Globe Starfield Backdrop', () => {
  it('generates deterministic sparse neutral stars and renders only in globe mode with zero rAF ticks', () => {
    const a = generateStaticGlobeStars(120, 42);
    const b = generateStaticGlobeStars(120, 42);
    expect(a).toEqual(b);
    expect(DEFAULT_STATIC_GLOBE_STARS.length).toBe(190);
    expect(GLOBE_SPACE_BACKGROUND_HEX).toBe('#080808');

    const rafSpy = vi.spyOn(window, 'requestAnimationFrame');
    try {
      const { rerender } = render(<GlobeStarfieldBackdrop visible />);
      const backdrop = screen.getByTestId('globe-starfield-backdrop');
      expect(backdrop).toBeDefined();
      expect(backdrop.getAttribute('aria-hidden')).toBe('true');
      expect(backdrop.style.backgroundColor).toBe('rgb(8, 8, 8)');
      expect(backdrop.querySelectorAll('circle').length).toBe(190);

      rerender(<GlobeStarfieldBackdrop visible={false} />);
      expect(screen.queryByTestId('globe-starfield-backdrop')).toBeNull();
      expect(rafSpy).not.toHaveBeenCalled();
    } finally {
      rafSpy.mockRestore();
    }
  });
});

describe('P1-2 Geodesic Range Ring & aircraftEnvelope Map Feasibility Overlay', () => {
  it('splits antimeridian-crossing rings cleanly and clips polar Mercator rings to +/-85.0511 deg', () => {
    // Transpacific ring from Tokyo (139.8E, 35.5N) at 6,000 km crosses +-180 deg
    const pacificGlobe = buildGeodesicRangeRingSegments(
      { lon: 139.8, lat: 35.5 },
      6_000_000,
      { projection: 'globe', steps: 128 },
    );
    expect(pacificGlobe.length).toBeGreaterThanOrEqual(2);
    for (const seg of pacificGlobe) {
      expect(seg.length).toBeGreaterThanOrEqual(2);
      for (let i = 1; i < seg.length; i += 1) {
        const prev = seg[i - 1];
        const curr = seg[i];
        expect(prev).toBeDefined();
        expect(curr).toBeDefined();
        if (prev && curr) {
          expect(Math.abs(curr[0] - prev[0])).toBeLessThanOrEqual(180);
          expect(Number.isFinite(curr[0])).toBe(true);
          expect(Number.isFinite(curr[1])).toBe(true);
        }
      }
    }

    // Polar ring from Reykjavik (64N) at 4,000 km reaches > 85.0511N
    const polarMercator = buildGeodesicRangeRingSegments(
      { lon: -22.6, lat: 64.0 },
      4_000_000,
      { projection: 'mercator', steps: 128 },
    );
    expect(polarMercator.length).toBeGreaterThan(0);
    for (const seg of polarMercator) {
      for (const pt of seg) {
        expect(Math.abs(pt[1])).toBeLessThanOrEqual(MERCATOR_MAX_LAT_DEG + 1e-6);
        expect(Number.isFinite(pt[0])).toBe(true);
      }
    }
  });

  it('classifies feasible, payload-capped, High-Plateau uncertified, short-runway, and out-of-range airports deterministically', () => {
    const base = makeAirport({
      id: 'APT_BASE',
      iataCode: 'SHA',
      latitudeMicrodeg: 31_197_900,
      longitudeMicrodeg: 121_336_300,
      elevationMeters: 5,
      longestRunwayMeters: 3_400,
    });
    const nearFeasible = makeAirport({
      id: 'APT_OK',
      iataCode: 'PEK',
      latitudeMicrodeg: 40_080_100,
      longitudeMicrodeg: 116_584_500,
      elevationMeters: 35,
      longestRunwayMeters: 3_800,
    });
    const highPlateau = makeAirport({
      id: 'APT_LXA',
      iataCode: 'LXA',
      latitudeMicrodeg: 29_297_800,
      longitudeMicrodeg: 90_911_900,
      elevationMeters: 3_570,
      plateauCategory: 'high_plateau',
      longestRunwayMeters: 4_000,
    });
    const shortRunway = makeAirport({
      id: 'APT_SHORT',
      iataCode: 'SHRT',
      latitudeMicrodeg: 32_000_000,
      longitudeMicrodeg: 120_000_000,
      elevationMeters: 10,
      longestRunwayMeters: 700,
    });
    const farOutOfRange = makeAirport({
      id: 'APT_FAR',
      iataCode: 'EZE',
      latitudeMicrodeg: -34_822_200,
      longitudeMicrodeg: -58_535_800,
      elevationMeters: 20,
      longestRunwayMeters: 3_300,
    });
    // Place an airport inside maxFuelRange but beyond full-cabin range to trigger payload_capped
    const uncertJet = makeRealPhysicsJet({ highPlateauCertified: false });
    const prelimEval = evaluateFeasibilityOverlayForAirports({
      referenceBase: base,
      aircraftType: uncertJet,
      airports: [base],
      payloadMode: 'full_cabin',
    });
    expect(prelimEval.maxFuelRangeMeters).toBeGreaterThan(prelimEval.fullCabinRangeMeters + 200_000);
    const midCappedMeters = Math.round(
      (prelimEval.fullCabinRangeMeters + prelimEval.maxFuelRangeMeters) / 2,
    );
    const midCappedDegLat = Math.round((midCappedMeters / 111_195) * 1_000_000);
    const cappedTarget = makeAirport({
      id: 'APT_CAP',
      iataCode: 'CAP',
      latitudeMicrodeg: 31_197_900 + Math.min(50_000_000, midCappedDegLat),
      longitudeMicrodeg: 121_336_300,
      elevationMeters: 15,
      longestRunwayMeters: 3_600,
    });

    const evalRes = evaluateFeasibilityOverlayForAirports({
      referenceBase: base,
      aircraftType: uncertJet,
      airports: [base, nearFeasible, highPlateau, shortRunway, farOutOfRange, cappedTarget],
      payloadMode: 'full_cabin',
    });

    expect(evalRes.statusByAirportId.get(base.id)).toBe('reference_base');
    expect(evalRes.statusByAirportId.get(nearFeasible.id)).toBe('feasible_full');
    expect(evalRes.statusByAirportId.get(highPlateau.id)).toBe('incompatible');
    expect(evalRes.resultsByAirportId.get(highPlateau.id)?.limitingIssue?.kind).toBe(
      'HIGH_PLATEAU_UNCERTIFIED',
    );
    expect(evalRes.statusByAirportId.get(shortRunway.id)).toBe('incompatible');
    expect(evalRes.statusByAirportId.get(farOutOfRange.id)).toBe('out_of_range');
    expect(evalRes.statusByAirportId.get(cappedTarget.id)).toBe('payload_capped');
    const capRes = evalRes.resultsByAirportId.get(cappedTarget.id);
    expect(capRes?.maxAllowedSeats ?? 0).toBeGreaterThan(0);
    expect(capRes?.maxAllowedSeats ?? 999).toBeLessThan(evalRes.configuredSeats);

    // Certifying the aircraft for High-Plateau removes HIGH_PLATEAU_UNCERTIFIED at LXA
    const certJet = makeRealPhysicsJet({ highPlateauCertified: true });
    const certEval = evaluateFeasibilityOverlayForAirports({
      referenceBase: base,
      aircraftType: certJet,
      airports: [base, highPlateau],
      payloadMode: 'full_cabin',
    });
    expect(certEval.resultsByAirportId.get(highPlateau.id)?.limitingIssue?.kind).not.toBe(
      'HIGH_PLATEAU_UNCERTIFIED',
    );
  });
});

describe('P1-2 Last-Week Replay Interpolation, Filtering & Clock Formatting', () => {
  it('interpolates transpacific antimeridian flights smoothly at boundary and midpoint minutes and filters by layer preferences', () => {
    const tyo: MapAirportView = {
      id: asAirportId('APT_NRT'),
      iataCode: 'NRT',
      name: 'Narita',
      city: 'Tokyo',
      region: 'AS',
      lon: 140.386,
      lat: 35.7647,
    };
    const hnl: MapAirportView = {
      id: asAirportId('APT_HNL'),
      iataCode: 'HNL',
      name: 'Honolulu',
      city: 'Honolulu',
      region: 'NA',
      lon: -157.922,
      lat: 21.3187,
    };
    const airportById = new Map<string, MapAirportView>([
      [tyo.id, tyo],
      [hnl.id, hnl],
    ]);

    const flights: CompletedWeekReplayFlightView[] = [
      {
        occurrenceId: asOccurrenceId('OCC_OWN_1'),
        serviceId: asServiceId('SVC_OWN_1'),
        operatingAirlineId: asAirlineId('AIRLINE_PLAYER'),
        airlineName: 'Player Air',
        relationship: 'own',
        originId: tyo.id,
        destinationId: hnl.id,
        departureMinute: 100,
        arrivalMinute: 560,
        aircraftTypeId: asAircraftTypeId('AC_B789'),
        capacity: 250,
        boardedPassengers: 210,
        loadFactorBps: 8400,
      },
      {
        occurrenceId: asOccurrenceId('OCC_RIVAL_1'),
        serviceId: asServiceId('SVC_RIVAL_1'),
        operatingAirlineId: asAirlineId('AIRLINE_AI_1'),
        airlineName: 'Meridian Aero',
        relationship: 'rival',
        originId: hnl.id,
        destinationId: tyo.id,
        departureMinute: 200,
        arrivalMinute: 680,
        aircraftTypeId: asAircraftTypeId('AC_B789'),
        capacity: 250,
      },
    ];

    const allViews = buildReplayMapFlights({
      flights,
      airportById,
      layerPrefs: DEFAULT_MAP_LAYER_PREFERENCES,
      accentColorHex: '#C9A66B',
    });
    expect(allViews).toHaveLength(2);
    expect(countAirborneReplayFlightsAtMinute(allViews, 99)).toBe(0);
    expect(countAirborneReplayFlightsAtMinute(allViews, 100)).toBe(1);
    expect(countAirborneReplayFlightsAtMinute(allViews, 330)).toBe(2);
    expect(countAirborneReplayFlightsAtMinute(allViews, 681)).toBe(0);

    const ownFlightView = allViews[0];
    expect(ownFlightView).toBeDefined();
    if (ownFlightView) {
      const startPos = interpolateFlightAtTime(ownFlightView, 100);
      const midPos = interpolateFlightAtTime(ownFlightView, 330);
      const endPos = interpolateFlightAtTime(ownFlightView, 560);
      expect(startPos?.progress).toBe(0);
      expect(endPos?.progress).toBe(1);
      expect(midPos?.progress).toBeCloseTo(0.5, 4);
      // Transpacific midpoint between 140E and -158W lies near the antimeridian (~170E..-170W), NOT 0 deg!
      expect(Math.abs(midPos?.lon ?? 0)).toBeGreaterThan(150);
    }

    // Carrier filter respects map layer toggles
    const ownOnlyViews = buildReplayMapFlights({
      flights,
      airportById,
      layerPrefs: { ...DEFAULT_MAP_LAYER_PREFERENCES, showRival: false },
      accentColorHex: '#C9A66B',
    });
    expect(ownOnlyViews).toHaveLength(1);
    expect(ownOnlyViews[0]?.isPlayerOwned).toBe(true);

    // Cursor wraps cleanly at MINUTES_PER_WEEK (10080)
    expect(advanceReplayCursorOffset(10_079, 0.1, 16)).toBeLessThan(30);

    // 24h vs 12h & UTC vs Home Base Local formatting
    const utc24 = formatReplayClockDisplay({
      absoluteSimMinute: 14 * 60 + 30,
      tzMode: 'utc',
      homeBaseUtcOffsetMinutes: 480,
      locale: 'en',
      timeFormat: '24h',
    });
    expect(utc24.timeText).toBe('14:30');
    expect(utc24.tzLabel).toBe('UTC');

    const local12 = formatReplayClockDisplay({
      absoluteSimMinute: 14 * 60 + 30,
      tzMode: 'base_local',
      homeBaseUtcOffsetMinutes: 480,
      locale: 'en',
      timeFormat: '12h',
    });
    expect(local12.timeText).toBe('10:30 PM');
    expect(local12.tzLabel).toBe('UTC+08:00');
  });

  it('immediately cancels requestAnimationFrame on pause, close, and unmount with zero background ticks', () => {
    let nextRafId = 1;
    const pendingCallbacks = new Map<number, FrameRequestCallback>();
    const cancelledIds: number[] = [];

    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      const id = nextRafId;
      nextRafId += 1;
      pendingCallbacks.set(id, cb);
      return id;
    });
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      cancelledIds.push(id);
      pendingCallbacks.delete(id);
    });
    const perfSpy = vi.spyOn(performance, 'now').mockReturnValue(1_000);

    function Harness({
      active,
      speed,
      onAdvance,
    }: {
      active: boolean;
      speed: ReplaySpeedMultiplier;
      onAdvance: (updater: (prev: number) => number) => void;
    }) {
      useReplayPlaybackLoop({ active, speed, onAdvance });
      return null;
    }

    try {
      let cursor = 0;
      const onAdvance = vi.fn((updater: (prev: number) => number) => {
        cursor = updater(cursor);
      });

      // Initially paused/closed: zero rAF scheduled
      const { rerender, unmount } = render(
        <Harness active={false} speed={1} onAdvance={onAdvance} />,
      );
      expect(rafSpy).not.toHaveBeenCalled();
      expect(pendingCallbacks.size).toBe(0);

      // Start playback: schedules 1 frame
      rerender(<Harness active speed={4} onAdvance={onAdvance} />);
      expect(rafSpy).toHaveBeenCalledTimes(1);
      expect(pendingCallbacks.size).toBe(1);

      // Advance 1 frame (dt clamped to 0.1s at 4x * 15 sim-min/s = 6 sim minutes)
      const firstId = [...pendingCallbacks.keys()][0];
      const firstCb = firstId !== undefined ? pendingCallbacks.get(firstId) : undefined;
      expect(firstCb).toBeDefined();
      pendingCallbacks.delete(firstId ?? -1);
      firstCb?.(1_500);
      expect(cursor).toBe(6);
      expect(pendingCallbacks.size).toBe(1);
      const secondId = [...pendingCallbacks.keys()][0];

      // Pause/Close: cancels pending frame immediately and schedules nothing further
      rerender(<Harness active={false} speed={4} onAdvance={onAdvance} />);
      expect(secondId).toBeDefined();
      expect(cancelledIds).toContain(secondId);
      expect(pendingCallbacks.size).toBe(0);
      const callsAfterPause = rafSpy.mock.calls.length;

      // Resume then unmount: cancels pending frame immediately on unmount
      rerender(<Harness active speed={16} onAdvance={onAdvance} />);
      expect(rafSpy.mock.calls.length).toBe(callsAfterPause + 1);
      const thirdId = [...pendingCallbacks.keys()][0];
      expect(thirdId).toBeDefined();

      unmount();
      expect(cancelledIds).toContain(thirdId);
      expect(pendingCallbacks.size).toBe(0);
    } finally {
      rafSpy.mockRestore();
      cancelSpy.mockRestore();
      perfSpy.mockRestore();
    }
  });
});
