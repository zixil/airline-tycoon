import type { InterpolatedFlightPosition, MapFlightView, MapGeoPoint } from './types.js';

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const EPSILON = 1e-12;
const DEFAULT_CRUISE_ALTITUDE_METERS = 10_500;
const DEFAULT_PLAYER_FLIGHT_COLOR: readonly [number, number, number, number] = [56, 189, 248, 255];
const DEFAULT_RIVAL_FLIGHT_COLOR: readonly [number, number, number, number] = [251, 146, 60, 235];

export interface UnitVec3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/** Normalize longitude into [-180, 180], keeping +180 and -180 finite. */
export function normalizeLongitude(lon: number): number {
  if (!Number.isFinite(lon)) {
    return 0;
  }
  const wrapped = ((((lon + 180) % 360) + 360) % 360) - 180;
  if (wrapped === -180 && lon > 0) {
    return 180;
  }
  return Object.is(wrapped, -0) ? 0 : wrapped;
}

/** Clamp latitude into [-89.9999, 89.9999] or [-90, 90] cleanly. */
export function clampLatitude(lat: number): number {
  if (!Number.isFinite(lat)) {
    return 0;
  }
  if (lat > 90) return 90;
  if (lat < -90) return -90;
  return Object.is(lat, -0) ? 0 : lat;
}

/** Normalize an angle in degrees to [0, 360). */
export function normalizeBearingDegrees(deg: number): number {
  if (!Number.isFinite(deg)) {
    return 0;
  }
  const mod = ((deg % 360) + 360) % 360;
  return mod >= 360 || Object.is(mod, -0) ? 0 : mod;
}

/** Convert geographic (lon, lat) degrees to a unit Cartesian vector on the sphere. */
export function geoToUnitVec3(point: MapGeoPoint): UnitVec3 {
  const lonRad = normalizeLongitude(point.lon) * DEG_TO_RAD;
  const latRad = clampLatitude(point.lat) * DEG_TO_RAD;
  const cosLat = Math.cos(latRad);
  return {
    x: cosLat * Math.cos(lonRad),
    y: cosLat * Math.sin(lonRad),
    z: Math.sin(latRad),
  };
}

/** Convert a Cartesian vector back to geographic (lon, lat) degrees. */
export function unitVec3ToGeo(v: UnitVec3): MapGeoPoint {
  const len = Math.hypot(v.x, v.y, v.z);
  if (len <= EPSILON) {
    return { lon: 0, lat: 0 };
  }
  const nx = v.x / len;
  const ny = v.y / len;
  const nz = Math.max(-1, Math.min(1, v.z / len));
  const lat = Math.asin(nz) * RAD_TO_DEG;
  const lon = Math.atan2(ny, nx) * RAD_TO_DEG;
  return {
    lon: normalizeLongitude(lon),
    lat: clampLatitude(lat),
  };
}

function dot(a: UnitVec3, b: UnitVec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

/**
 * Great-circle central angle in radians in [0, pi].
 */
export function greatCircleCentralAngleRad(from: MapGeoPoint, to: MapGeoPoint): number {
  const a = geoToUnitVec3(from);
  const b = geoToUnitVec3(to);
  const cosTheta = Math.max(-1, Math.min(1, dot(a, b)));
  return Math.acos(cosTheta);
}

/**
 * Spherical linear interpolation (slerp) along the shortest great-circle arc between
 * `from` and `to` at clamped progress `t` in [0, 1].
 * For antipodal points (dot ~ -1), chooses a deterministic orthogonal meridian plane.
 */
export function slerpGreatCircle(from: MapGeoPoint, to: MapGeoPoint, rawT: number): MapGeoPoint {
  const t = Number.isFinite(rawT) ? Math.max(0, Math.min(1, rawT)) : 0;
  if (t <= 0) {
    return { lon: normalizeLongitude(from.lon), lat: clampLatitude(from.lat) };
  }
  if (t >= 1) {
    return { lon: normalizeLongitude(to.lon), lat: clampLatitude(to.lat) };
  }

  const a = geoToUnitVec3(from);
  const b = geoToUnitVec3(to);
  const cosTheta = Math.max(-1, Math.min(1, dot(a, b)));

  // Very short arc: normalized linear interpolation avoids sin(theta) -> 0 cancellation
  if (cosTheta > 1 - 1e-10) {
    return unitVec3ToGeo({
      x: a.x + (b.x - a.x) * t,
      y: a.y + (b.y - a.y) * t,
      z: a.z + (b.z - a.z) * t,
    });
  }

  // Antipodal guard: construct a deterministic perpendicular unit axis
  if (cosTheta < -1 + 1e-10) {
    const ref: UnitVec3 = Math.abs(a.z) < 0.9 ? { x: 0, y: 0, z: 1 } : { x: 1, y: 0, z: 0 };
    const cx = a.y * ref.z - a.z * ref.y;
    const cy = a.z * ref.x - a.x * ref.z;
    const cz = a.x * ref.y - a.y * ref.x;
    const clen = Math.hypot(cx, cy, cz);
    const axis: UnitVec3 = { x: cx / clen, y: cy / clen, z: cz / clen };
    const angle = Math.PI * t;
    const cosA = Math.cos(angle);
    const sinA = Math.sin(angle);
    return unitVec3ToGeo({
      x: a.x * cosA + axis.x * sinA,
      y: a.y * cosA + axis.y * sinA,
      z: a.z * cosA + axis.z * sinA,
    });
  }

  const theta = Math.acos(cosTheta);
  const sinTheta = Math.sin(theta);
  const wA = Math.sin((1 - t) * theta) / sinTheta;
  const wB = Math.sin(t * theta) / sinTheta;

  return unitVec3ToGeo({
    x: a.x * wA + b.x * wB,
    y: a.y * wA + b.y * wB,
    z: a.z * wA + b.z * wB,
  });
}

/**
 * Initial forward true-north azimuth bearing in degrees [0, 360) from `from` toward `to`:
 * 0° = North, 90° = East, 180° = South, 270° = West.
 */
export function initialGreatCircleBearingDeg(from: MapGeoPoint, to: MapGeoPoint): number {
  const lat1 = clampLatitude(from.lat) * DEG_TO_RAD;
  const lat2 = clampLatitude(to.lat) * DEG_TO_RAD;
  const dLon = normalizeLongitude(to.lon - from.lon) * DEG_TO_RAD;

  const y = Math.sin(dLon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);

  if (Math.hypot(x, y) <= EPSILON) {
    return 0;
  }
  return normalizeBearingDegrees(Math.atan2(y, x) * RAD_TO_DEG);
}

/**
 * Instantaneous forward true-north bearing in [0, 360) at progress `t` along the great circle
 * from `from` to `to`. At t = 1, evaluates the arriving tangent just before the endpoint.
 */
export function greatCircleBearingAtProgressDeg(
  from: MapGeoPoint,
  to: MapGeoPoint,
  rawT: number,
): number {
  const t = Number.isFinite(rawT) ? Math.max(0, Math.min(1, rawT)) : 0;
  const angle = greatCircleCentralAngleRad(from, to);
  if (angle <= 1e-9) {
    return 0;
  }
  if (t >= 1 - 1e-6) {
    const prev = slerpGreatCircle(from, to, Math.max(0, 1 - 1e-4));
    return initialGreatCircleBearingDeg(prev, to);
  }
  const current = slerpGreatCircle(from, to, t);
  return initialGreatCircleBearingDeg(current, to);
}

/**
 * Computes a destination point stepped along a true-north bearing by `angularDistanceDeg`
 * on the unit sphere (used to project exact local screen-space heading vectors).
 */
export function stepGeoPointAlongBearing(
  origin: MapGeoPoint,
  bearingDeg: number,
  angularDistanceDeg: number,
): MapGeoPoint {
  const lat1 = clampLatitude(origin.lat) * DEG_TO_RAD;
  const lon1 = normalizeLongitude(origin.lon) * DEG_TO_RAD;
  const brng = normalizeBearingDegrees(bearingDeg) * DEG_TO_RAD;
  const delta = angularDistanceDeg * DEG_TO_RAD;

  const sinLat1 = Math.sin(lat1);
  const cosLat1 = Math.cos(lat1);
  const sinDelta = Math.sin(delta);
  const cosDelta = Math.cos(delta);

  const sinLat2 = Math.max(-1, Math.min(1, sinLat1 * cosDelta + cosLat1 * sinDelta * Math.cos(brng)));
  const lat2 = Math.asin(sinLat2);
  const lon2 =
    lon1 + Math.atan2(Math.sin(brng) * sinDelta * cosLat1, cosDelta - sinLat1 * sinLat2);

  return {
    lon: normalizeLongitude(lon2 * RAD_TO_DEG),
    lat: clampLatitude(lat2 * RAD_TO_DEG),
  };
}

/**
 * Splits a sampled polyline `[lon, lat, alt?][]` whenever consecutive points cross
 * the ±180° antimeridian (|deltaLon| > 180°), inserting exact interpolated boundary
 * vertices at +180° and -180° so flat Mercator and MapLibre GeoJSON/deck.gl PathLayer
 * never draw false world-spanning horizontal artifacts.
 */
export function splitPolylineAtAntimeridian(
  points: readonly (readonly [number, number] | readonly [number, number, number])[],
): (readonly [number, number, number])[][ ] {
  if (points.length === 0) {
    return [];
  }
  const segments: (readonly [number, number, number])[][] = [];
  const first = points[0];
  if (!first) {
    return [];
  }
  let current: (readonly [number, number, number])[] = [
    [normalizeLongitude(first[0]), clampLatitude(first[1]), first[2] ?? 0],
  ];

  for (let i = 1; i < points.length; i += 1) {
    const prev = current[current.length - 1];
    const nextRaw = points[i];
    if (!prev || !nextRaw) {
      continue;
    }
    const nextLon = normalizeLongitude(nextRaw[0]);
    const nextLat = clampLatitude(nextRaw[1]);
    const nextAlt = nextRaw[2] ?? 0;

    const deltaLon = nextLon - prev[0];
    if (Math.abs(deltaLon) > 180) {
      // Crosses antimeridian:
      // Case A: prevLon > 0 (e.g. +170) -> nextLon < 0 (e.g. -170): crossing eastward via +180 / -180
      // Case B: prevLon < 0 (e.g. -170) -> nextLon > 0 (e.g. +170): crossing westward via -180 / +180
      const crossingEastward = deltaLon < -180;
      const seamExitLon = crossingEastward ? 180 : -180;
      const seamEnterLon = crossingEastward ? -180 : 180;
      const unwrappedNextLon = crossingEastward ? nextLon + 360 : nextLon - 360;
      const span = unwrappedNextLon - prev[0];
      const frac = Math.abs(span) > EPSILON ? (seamExitLon - prev[0]) / span : 0.5;
      const clampedFrac = Math.max(0, Math.min(1, frac));
      const crossLat = prev[1] + (nextLat - prev[1]) * clampedFrac;
      const crossAlt = prev[2] + (nextAlt - prev[2]) * clampedFrac;

      current.push([seamExitLon, crossLat, crossAlt]);
      if (current.length >= 2) {
        segments.push(current);
      }
      current = [
        [seamEnterLon, crossLat, crossAlt],
        [nextLon, nextLat, nextAlt],
      ];
    } else {
      current.push([nextLon, nextLat, nextAlt]);
    }
  }

  if (current.length >= 2) {
    segments.push(current);
  }
  return segments;
}

/**
 * Generates antimeridian-split great-circle arc coordinate segments between `from` and `to`,
 * with optional smooth parabolic altitude profile (for 3D globe visual separation).
 */
export function buildGreatCircleArcSegments(
  from: MapGeoPoint,
  to: MapGeoPoint,
  options?: {
    readonly steps?: number;
    readonly peakAltitudeMeters?: number;
  },
): (readonly [number, number, number])[][] {
  const angleRad = greatCircleCentralAngleRad(from, to);
  const autoSteps = Math.max(8, Math.min(64, Math.ceil((angleRad * RAD_TO_DEG) / 3)));
  const steps = Math.max(2, options?.steps ?? autoSteps);
  const peakAlt = Math.max(0, options?.peakAltitudeMeters ?? 0);

  const sampled: (readonly [number, number, number])[] = [];
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const pt = slerpGreatCircle(from, to, t);
    const alt = peakAlt > 0 ? Math.sin(Math.PI * t) * peakAlt : 0;
    sampled.push([pt.lon, pt.lat, alt]);
  }
  return splitPolylineAtAntimeridian(sampled);
}

/**
 * Computes clamped flight progress in [0, 1] from simulation time and scheduled window.
 * Safely handles pause (constant simMinute), speed changes, reverse scrubbing, and invalid durations.
 */
export function computeClampedFlightProgress(
  simMinute: number,
  departureMinute: number,
  arrivalMinute: number,
): number {
  if (
    !Number.isFinite(simMinute) ||
    !Number.isFinite(departureMinute) ||
    !Number.isFinite(arrivalMinute)
  ) {
    return 0;
  }
  const duration = arrivalMinute - departureMinute;
  if (duration <= 0) {
    return simMinute >= arrivalMinute ? 1 : 0;
  }
  const raw = (simMinute - departureMinute) / duration;
  if (raw <= 0) return 0;
  if (raw >= 1) return 1;
  return raw;
}

/**
 * Evaluates a single flight view model at `simMinute`.
 * - Cancelled flights always return `null`.
 * - Static probe flights (heading inspection rig) render at their fixed coordinates/bearing.
 * - Normal flights render only while active (`departureMinute <= simMinute <= arrivalMinute`,
 *   or if `includeEndpoints` is false, strictly inside `[departureMinute, arrivalMinute)` unless `arrived` is kept).
 */
export function interpolateFlightAtTime(
  flight: MapFlightView,
  simMinute: number,
  options?: { readonly includeOutsideWindowClamped?: boolean },
): InterpolatedFlightPosition | null {
  if (flight.status === 'cancelled') {
    return null;
  }

  const colorRgba =
    flight.colorRgba ??
    (flight.isPlayerOwned ? DEFAULT_PLAYER_FLIGHT_COLOR : DEFAULT_RIVAL_FLIGHT_COLOR);

  if (flight.staticProbe) {
    return {
      id: flight.id,
      lon: normalizeLongitude(flight.staticProbe.position.lon),
      lat: clampLatitude(flight.staticProbe.position.lat),
      altitudeMeters: flight.cruiseAltitudeMeters ?? DEFAULT_CRUISE_ALTITUDE_METERS,
      progress: 0.5,
      headingDeg: normalizeBearingDegrees(flight.staticProbe.headingDeg),
      isPlayerOwned: flight.isPlayerOwned,
      colorRgba,
      ...(flight.label !== undefined ? { label: flight.label } : {}),
      staticProbe: flight.staticProbe,
    };
  }

  const includeOutside = options?.includeOutsideWindowClamped ?? false;
  if (!includeOutside && (simMinute < flight.departureMinute || simMinute > flight.arrivalMinute)) {
    return null;
  }

  const progress = computeClampedFlightProgress(
    simMinute,
    flight.departureMinute,
    flight.arrivalMinute,
  );
  const pos = slerpGreatCircle(flight.origin, flight.destination, progress);
  const headingDeg = greatCircleBearingAtProgressDeg(flight.origin, flight.destination, progress);
  const peakAlt = flight.cruiseAltitudeMeters ?? DEFAULT_CRUISE_ALTITUDE_METERS;
  const altitudeMeters = Math.sin(Math.PI * progress) * peakAlt;

  return {
    id: flight.id,
    lon: pos.lon,
    lat: pos.lat,
    altitudeMeters,
    progress,
    headingDeg,
    isPlayerOwned: flight.isPlayerOwned,
    colorRgba,
    ...(flight.label !== undefined ? { label: flight.label } : {}),
  };
}

/**
 * Converts a compass screen-space forward bearing (0=up/north, 90=right/east, 180=down/south, 270=left/west)
 * into the verified `@deck.gl/layers@9.4.2` `IconLayer` `getAngle` rotation value (degrees CCW).
 *
 * Verified directly against `@deck.gl/layers/dist/icon-layer/icon-layer-vertex.glsl.js`:
 * For a north-pointing (upward) icon sprite:
 *   - angle =   0° -> points UP    (0° screen bearing)
 *   - angle = -90° -> points RIGHT (90° screen bearing)
 *   - angle = 180° -> points DOWN  (180° screen bearing)
 *   - angle = +90° -> points LEFT  (270° screen bearing)
 */
export function screenBearingToDeckIconAngleDeg(screenBearingDeg: number): number {
  const norm = normalizeBearingDegrees(screenBearingDeg);
  const ccw = normalizeBearingDegrees(360 - norm);
  return ccw === 360 ? 0 : ccw;
}
