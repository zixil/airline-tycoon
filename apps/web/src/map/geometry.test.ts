import { describe, expect, it } from 'vitest';
import {
  buildGreatCircleArcSegments,
  computeClampedFlightProgress,
  greatCircleBearingAtProgressDeg,
  initialGreatCircleBearingDeg,
  interpolateFlightAtTime,
  normalizeBearingDegrees,
  screenBearingToDeckIconAngleDeg,
  slerpGreatCircle,
  splitPolylineAtAntimeridian,
  stepGeoPointAlongBearing,
} from './geometry.js';
import type { MapFlightView } from './types.js';

function angularDiffDeg(a: number, b: number): number {
  const diff = Math.abs(normalizeBearingDegrees(a) - normalizeBearingDegrees(b));
  return Math.min(diff, 360 - diff);
}

describe('apps/web/src/map great-circle interpolation & antimeridian geometry', () => {
  it('interpolates trans-Pacific antimeridian crossings (170E <-> -170W) along shortest path and splits seam cleanly', () => {
    const westOfSeam = { lon: 170, lat: 35 };
    const eastOfSeam = { lon: -170, lat: 35 };

    // Midpoint between 170E and 170W at 35N must cross the antimeridian (±180), NOT the prime meridian (0)!
    const mid = slerpGreatCircle(westOfSeam, eastOfSeam, 0.5);
    expect(Math.abs(Math.abs(mid.lon) - 180)).toBeLessThan(1e-6);
    expect(mid.lat).toBeGreaterThan(35); // Great circle bends poleward in northern hemisphere
    expect(mid.lat).toBeLessThan(36);

    // Eastbound heading at 170E -> -170W starts slightly north of east (~84°), crosses ±180 at 90° exact East
    const startBrng = greatCircleBearingAtProgressDeg(westOfSeam, eastOfSeam, 0);
    const midBrng = greatCircleBearingAtProgressDeg(westOfSeam, eastOfSeam, 0.5);
    expect(startBrng).toBeGreaterThan(80);
    expect(startBrng).toBeLessThan(90);
    expect(angularDiffDeg(midBrng, 90)).toBeLessThan(1e-3);

    // Westbound heading (-170W -> 170E) crosses ±180 at 270° exact West
    const midWestBrng = greatCircleBearingAtProgressDeg(eastOfSeam, westOfSeam, 0.5);
    expect(angularDiffDeg(midWestBrng, 270)).toBeLessThan(1e-3);

    // Antimeridian splitting produces two clean segments meeting at +180 and -180 with no >180° jump
    const eastSegments = buildGreatCircleArcSegments(westOfSeam, eastOfSeam, {
      steps: 16,
      peakAltitudeMeters: 10_000,
    });
    expect(eastSegments).toHaveLength(2);
    const seg0 = eastSegments[0];
    const seg1 = eastSegments[1];
    expect(seg0).toBeDefined();
    expect(seg1).toBeDefined();
    if (seg0 && seg1) {
      const exitPt = seg0[seg0.length - 1];
      const enterPt = seg1[0];
      expect(exitPt?.[0]).toBe(180);
      expect(enterPt?.[0]).toBe(-180);
      expect(Math.abs((exitPt?.[1] ?? 0) - (enterPt?.[1] ?? 0))).toBeLessThan(1e-6);
      for (const seg of eastSegments) {
        for (let i = 1; i < seg.length; i += 1) {
          const prev = seg[i - 1];
          const curr = seg[i];
          if (prev && curr) {
            expect(Math.abs(curr[0] - prev[0])).toBeLessThanOrEqual(180);
          }
        }
      }
    }

    // Reverse westbound crossing (-170 -> +170) splits at -180 then +180
    const westSegments = buildGreatCircleArcSegments(eastOfSeam, westOfSeam, { steps: 16 });
    expect(westSegments).toHaveLength(2);
    expect(westSegments[0]?.[westSegments[0].length - 1]?.[0]).toBe(-180);
    expect(westSegments[1]?.[0]?.[0]).toBe(180);

    // Direct polyline split test
    const manualSplit = splitPolylineAtAntimeridian([
      [175, 10, 0],
      [-175, 20, 1000],
    ]);
    expect(manualSplit).toHaveLength(2);
    expect(manualSplit[0]).toEqual([
      [175, 10, 0],
      [180, 15, 500],
    ]);
    expect(manualSplit[1]).toEqual([
      [-180, 15, 500],
      [-175, 20, 1000],
    ]);
  });

  it('computes accurate N/E/S/W cardinal bearings across 0, +35, -35, and +60 latitudes', () => {
    const latitudes = [0, 35, -35, 60];
    const cardinals: readonly { readonly name: string; readonly bearing: number }[] = [
      { name: 'N', bearing: 0 },
      { name: 'E', bearing: 90 },
      { name: 'S', bearing: 180 },
      { name: 'W', bearing: 270 },
    ];

    for (const lat of latitudes) {
      const origin = { lon: 10, lat };
      for (const c of cardinals) {
        const target = stepGeoPointAlongBearing(origin, c.bearing, 5);
        const computed = initialGreatCircleBearingDeg(origin, target);
        expect(
          angularDiffDeg(computed, c.bearing),
          `Lat ${String(lat)} cardinal ${c.name} expected ${String(c.bearing)} got ${String(computed)}`,
        ).toBeLessThan(1e-6);

        // Progress at t=0 matches initial bearing
        const atZero = greatCircleBearingAtProgressDeg(origin, target, 0);
        expect(angularDiffDeg(atZero, c.bearing)).toBeLessThan(1e-6);
      }
    }

    // Verify deck.gl CCW angle conversion for North/East/South/West
    expect(screenBearingToDeckIconAngleDeg(0)).toBe(0);
    expect(screenBearingToDeckIconAngleDeg(90)).toBe(270);
    expect(screenBearingToDeckIconAngleDeg(180)).toBe(180);
    expect(screenBearingToDeckIconAngleDeg(270)).toBe(90);
  });

  it('clamps flight progress across pause, speed change, reverse scrub, and excludes cancelled flights', () => {
    expect(computeClampedFlightProgress(50, 100, 200)).toBe(0);
    expect(computeClampedFlightProgress(100, 100, 200)).toBe(0);
    expect(computeClampedFlightProgress(125, 100, 200)).toBe(0.25);
    expect(computeClampedFlightProgress(200, 100, 200)).toBe(1);
    expect(computeClampedFlightProgress(350, 100, 200)).toBe(1);

    const flight: MapFlightView = {
      id: 'occ:test:1',
      origin: { lon: -73.7781, lat: 40.6413 },
      destination: { lon: -0.4543, lat: 51.47 },
      departureMinute: 1000,
      arrivalMinute: 1420,
      cruiseAltitudeMeters: 11_000,
      isPlayerOwned: true,
    };

    // Before departure / after arrival hidden by default
    expect(interpolateFlightAtTime(flight, 999)).toBeNull();
    expect(interpolateFlightAtTime(flight, 1421)).toBeNull();

    // Pause produces exact repeatable position
    const pausedA = interpolateFlightAtTime(flight, 1210);
    const pausedB = interpolateFlightAtTime(flight, 1210);
    expect(pausedA).toEqual(pausedB);
    expect(pausedA?.progress).toBeCloseTo(0.5, 10);
    expect(pausedA?.altitudeMeters).toBeCloseTo(11_000, 4);

    // Speed change / jump directly to 1315 (0.75) yields exact same state as stepping
    const jumped = interpolateFlightAtTime(flight, 1315);
    expect(jumped?.progress).toBeCloseTo(0.75, 10);
    expect(jumped?.lon).toBeGreaterThan(pausedA?.lon ?? -180);

    // Clamped mode keeps endpoints bounded inside [0, 1]
    const clampedBefore = interpolateFlightAtTime(flight, 500, {
      includeOutsideWindowClamped: true,
    });
    expect(clampedBefore?.progress).toBe(0);
    expect(clampedBefore?.lon).toBeCloseTo(flight.origin.lon, 6);

    // Cancelled flight always returns null even mid-window
    const cancelled: MapFlightView = { ...flight, status: 'cancelled' };
    expect(interpolateFlightAtTime(cancelled, 1210)).toBeNull();
    expect(
      interpolateFlightAtTime(cancelled, 1210, { includeOutsideWindowClamped: true }),
    ).toBeNull();
  });

  it('handles zero-length and antipodal endpoints deterministically without NaN', () => {
    const pt = { lon: 121.8058, lat: 31.1443 };
    const zeroMid = slerpGreatCircle(pt, pt, 0.5);
    expect(zeroMid.lon).toBeCloseTo(pt.lon, 6);
    expect(zeroMid.lat).toBeCloseTo(pt.lat, 6);
    expect(greatCircleBearingAtProgressDeg(pt, pt, 0.5)).toBe(0);

    const antipodeA = { lon: 0, lat: 0 };
    const antipodeB = { lon: 180, lat: 0 };
    const antiMid = slerpGreatCircle(antipodeA, antipodeB, 0.5);
    expect(Number.isFinite(antiMid.lon)).toBe(true);
    expect(Number.isFinite(antiMid.lat)).toBe(true);
  });
});
