import {
  asDistanceMeters,
  compareCodepoint,
  divRoundHalfAwayFromZero,
  type AircraftTypeFixture,
  type AircraftTypeId,
  type AirportFixture,
  type AirportId,
  type CatalogBundle,
  type CatalogId,
  type DistanceMeters,
} from '@airline-tycoon/shared';
import { canonicalJsonStringify, sha256Hex } from '../hash/index.js';
import { isqrtBigInt } from '../lut/index.js';

export const EARTH_RADIUS_METERS = 6_371_000n;
export const DEFAULT_REF_MOVEMENTS_PER_RUNWAY_HOUR = 40;
export const DEFAULT_RUNWAY_EFFICIENCY_BPS = 8_500;

const TRIG_SCALE = 10n ** 36n;
const PI_36 = 3_141_592_653_589_793_238_462_643_383_279_502_884n; // pi * 10^36
const MICRODEG_180 = 180_000_000n;

// Fast 64-bit-word fixed-point scale (10^18) with half-meter tie guard falling back to 10^36 exact path.
const FAST_SCALE = 1_000_000_000_000_000_000n; // 10^18
const HALF_FAST_SCALE = 500_000_000_000_000_000n; // 0.5 * 10^18
const FAST_TIE_GUARD = 10_000_000_000n; // 10^-8 meter guard around 0.5m rounding boundary
const PI_HALF_18 = 1_570_796_326_794_896_619n; // (pi / 2) * 10^18

/**
 * Pure BigInt sin(x) for |x| <= pi (x scaled by 10^36), returning value scaled by 10^36.
 */
function sinHi(xHi: bigint): bigint {
  const neg = xHi < 0n;
  const absX = neg ? -xHi : xHi;
  const xSq = (absX * absX) / TRIG_SCALE;
  let term = absX;
  let sum = absX;
  for (let k = 1; k <= 18; k += 1) {
    term = (term * xSq) / (TRIG_SCALE * BigInt(2 * k * (2 * k + 1)));
    if (term === 0n) {
      break;
    }
    if ((k & 1) === 1) {
      sum -= term;
    } else {
      sum += term;
    }
  }
  return neg ? -sum : sum;
}

/**
 * Pure BigInt cos(x) for |x| <= pi/2 (x scaled by 10^36), returning value scaled by 10^36.
 */
function cosHi(xHi: bigint): bigint {
  const absX = xHi < 0n ? -xHi : xHi;
  const xSq = (absX * absX) / TRIG_SCALE;
  let term = TRIG_SCALE;
  let sum = TRIG_SCALE;
  for (let k = 1; k <= 18; k += 1) {
    term = (term * xSq) / (TRIG_SCALE * BigInt((2 * k - 1) * (2 * k)));
    if (term === 0n) {
      break;
    }
    if ((k & 1) === 1) {
      sum -= term;
    } else {
      sum += term;
    }
  }
  return sum;
}

/**
 * Pure BigInt atan(u) for 0 <= u <= 1 (u scaled by 10^36), using 3 half-angle reductions
 * atan(u) = 2 * atan(u / (1 + sqrt(1 + u^2))) so |u_3| <= 0.131, followed by Taylor series.
 */
function atanUnitHi(uHi: bigint): bigint {
  if (uHi <= 0n) {
    return 0n;
  }
  let cur = uHi;
  for (let r = 0; r < 3; r += 1) {
    const uSq = (cur * cur) / TRIG_SCALE;
    const hyp = isqrtBigInt((TRIG_SCALE + uSq) * TRIG_SCALE);
    cur = (cur * TRIG_SCALE) / (TRIG_SCALE + hyp);
  }
  const curSq = (cur * cur) / TRIG_SCALE;
  let power = cur;
  let sum = cur;
  for (let k = 1; k <= 12; k += 1) {
    power = (power * curSq) / TRIG_SCALE;
    if (power === 0n) {
      break;
    }
    const term = power / BigInt(2 * k + 1);
    if ((k & 1) === 1) {
      sum -= term;
    } else {
      sum += term;
    }
  }
  return sum * 8n;
}

/**
 * Pure BigInt atan2(y, x) for y >= 0, x >= 0 (scaled by 10^36).
 */
function atan2FirstQuadrantHi(yHi: bigint, xHi: bigint): bigint {
  if (yHi === 0n) {
    return 0n;
  }
  if (xHi === 0n) {
    return PI_36 / 2n;
  }
  if (yHi <= xHi) {
    const ratio = (yHi * TRIG_SCALE) / xHi;
    return atanUnitHi(ratio);
  }
  const invRatio = (xHi * TRIG_SCALE) / yHi;
  return PI_36 / 2n - atanUnitHi(invRatio);
}

function atanUnit18(u18: bigint): bigint {
  if (u18 <= 0n) {
    return 0n;
  }
  let cur = u18;
  // 2 half-angle reductions bring |cur| <= tan(pi / 16) ~= 0.1989; 7 Taylor terms reach < 10^-18.
  for (let r = 0; r < 2; r += 1) {
    const uSq = (cur * cur) / FAST_SCALE;
    const hyp = isqrtBigInt((FAST_SCALE + uSq) * FAST_SCALE);
    cur = (cur * FAST_SCALE) / (FAST_SCALE + hyp);
  }
  const curSq = (cur * cur) / FAST_SCALE;
  let power = cur;
  let sum = cur;
  for (let k = 1; k <= 7; k += 1) {
    power = (power * curSq) / FAST_SCALE;
    if (power === 0n) {
      break;
    }
    const term = power / BigInt(2 * k + 1);
    if ((k & 1) === 1) {
      sum -= term;
    } else {
      sum += term;
    }
  }
  return sum * 4n;
}

function atan2FirstQuadrant18(y18: bigint, x18: bigint): bigint {
  if (y18 === 0n) {
    return 0n;
  }
  if (x18 === 0n) {
    return PI_HALF_18;
  }
  if (y18 <= x18) {
    return atanUnit18((y18 * FAST_SCALE) / x18);
  }
  return PI_HALF_18 - atanUnit18((x18 * FAST_SCALE) / y18);
}

function computeHaversineWithCos(
  lat1Microdeg: number,
  lon1Microdeg: number,
  cosLat1: bigint,
  lat2Microdeg: number,
  lon2Microdeg: number,
  cosLat2: bigint,
): DistanceMeters {
  if (lat1Microdeg === lat2Microdeg && lon1Microdeg === lon2Microdeg) {
    return asDistanceMeters(0);
  }

  const dLatHalf = ((BigInt(lat2Microdeg) - BigInt(lat1Microdeg)) * PI_36) / (2n * MICRODEG_180);

  let dLonMicro = BigInt(lon2Microdeg) - BigInt(lon1Microdeg);
  if (dLonMicro > MICRODEG_180) {
    dLonMicro -= 2n * MICRODEG_180;
  } else if (dLonMicro < -MICRODEG_180) {
    dLonMicro += 2n * MICRODEG_180;
  }
  const dLonHalf = (dLonMicro * PI_36) / (2n * MICRODEG_180);

  const sinDLat = sinHi(dLatHalf);
  const sinDLon = sinHi(dLonHalf);

  const sinDLatSq = (sinDLat * sinDLat) / TRIG_SCALE;
  const sinDLonSq = (sinDLon * sinDLon) / TRIG_SCALE;
  const cosProd = (cosLat1 * cosLat2) / TRIG_SCALE;

  let aHi = sinDLatSq + (cosProd * sinDLonSq) / TRIG_SCALE;
  if (aHi < 0n) {
    aHi = 0n;
  } else if (aHi > TRIG_SCALE) {
    aHi = TRIG_SCALE;
  }

  const sqrtA = isqrtBigInt(aHi * TRIG_SCALE);
  const sqrtOneMinusA = isqrtBigInt((TRIG_SCALE - aHi) * TRIG_SCALE);
  const centralAngleHi = 2n * atan2FirstQuadrantHi(sqrtA, sqrtOneMinusA);

  const meters = divRoundHalfAwayFromZero(EARTH_RADIUS_METERS * centralAngleHi, TRIG_SCALE);
  return asDistanceMeters(Number(meters));
}

/**
 * Deterministic integer-meter Haversine distance (Earth radius 6371 km, GAME_DESIGN.md §3).
 * Uses pure BigInt fixed-point trigonometry with zero floating-point operations.
 */
export function computeHaversineDistanceMeters(
  lat1Microdeg: number,
  lon1Microdeg: number,
  lat2Microdeg: number,
  lon2Microdeg: number,
): DistanceMeters {
  if (
    !Number.isSafeInteger(lat1Microdeg) ||
    !Number.isSafeInteger(lon1Microdeg) ||
    !Number.isSafeInteger(lat2Microdeg) ||
    !Number.isSafeInteger(lon2Microdeg)
  ) {
    throw new RangeError('Coordinates must be safe integer microdegrees');
  }
  if (lat1Microdeg === lat2Microdeg && lon1Microdeg === lon2Microdeg) {
    return asDistanceMeters(0);
  }
  const lat1Rad = (BigInt(lat1Microdeg) * PI_36) / MICRODEG_180;
  const lat2Rad = (BigInt(lat2Microdeg) * PI_36) / MICRODEG_180;
  return computeHaversineWithCos(
    lat1Microdeg,
    lon1Microdeg,
    cosHi(lat1Rad),
    lat2Microdeg,
    lon2Microdeg,
    cosHi(lat2Rad),
  );
}

export interface EstimateRunwayCapacityInput {
  readonly runwayCount: number;
  readonly referenceMovementsPerRunwayHour?: number;
  readonly runwayEfficiencyBps?: number;
  readonly overrideMovementsPerHour?: number;
  readonly overrideMovementsPer15Minutes?: number;
}

export interface EstimatedRunwayCapacity {
  readonly movementsPerHour: number;
  readonly movementsPer15Minutes: number;
}

/**
 * Catalog-preparation aggregate runway capacity estimator (GAME_DESIGN.md §6 & ARCHITECTURE.md §10):
 * C60 = floor(runwayCount * refMovements * runwayEfficiencyBps / 10000) (defaults: 40, 8500 bps)
 * C15 = min(C60, max(2, ceil(C60 / 3))) when C60 > 0, else 0.
 * Validates 0 <= C15 <= C60 and zero operational runways => zero capacity.
 */
export function estimateAirportRunwayCapacity(
  input: EstimateRunwayCapacityInput,
): EstimatedRunwayCapacity {
  const { runwayCount } = input;
  const refMovements = input.referenceMovementsPerRunwayHour ?? DEFAULT_REF_MOVEMENTS_PER_RUNWAY_HOUR;
  const efficiencyBps = input.runwayEfficiencyBps ?? DEFAULT_RUNWAY_EFFICIENCY_BPS;

  if (!Number.isSafeInteger(runwayCount) || runwayCount < 0) {
    throw new RangeError(`runwayCount must be a nonnegative integer, received ${String(runwayCount)}`);
  }
  if (!Number.isSafeInteger(refMovements) || refMovements < 0) {
    throw new RangeError(
      `referenceMovementsPerRunwayHour must be a nonnegative integer, received ${String(refMovements)}`,
    );
  }
  if (!Number.isSafeInteger(efficiencyBps) || efficiencyBps < 0 || efficiencyBps > 10_000) {
    throw new RangeError(`runwayEfficiencyBps must be in [0, 10000], received ${String(efficiencyBps)}`);
  }

  if (runwayCount === 0) {
    if (
      (input.overrideMovementsPerHour !== undefined && input.overrideMovementsPerHour !== 0) ||
      (input.overrideMovementsPer15Minutes !== undefined && input.overrideMovementsPer15Minutes !== 0)
    ) {
      throw new RangeError('Zero operational runways cannot have positive movement capacity overrides');
    }
    return { movementsPerHour: 0, movementsPer15Minutes: 0 };
  }

  let c60: number;
  if (input.overrideMovementsPerHour !== undefined) {
    if (!Number.isSafeInteger(input.overrideMovementsPerHour) || input.overrideMovementsPerHour < 0) {
      throw new RangeError(
        `overrideMovementsPerHour must be a nonnegative integer, received ${String(input.overrideMovementsPerHour)}`,
      );
    }
    c60 = input.overrideMovementsPerHour;
  } else {
    c60 = Number((BigInt(runwayCount) * BigInt(refMovements) * BigInt(efficiencyBps)) / 10_000n);
  }

  let c15: number;
  if (input.overrideMovementsPer15Minutes !== undefined) {
    if (
      !Number.isSafeInteger(input.overrideMovementsPer15Minutes) ||
      input.overrideMovementsPer15Minutes < 0 ||
      input.overrideMovementsPer15Minutes > c60
    ) {
      throw new RangeError(
        `overrideMovementsPer15Minutes (${String(input.overrideMovementsPer15Minutes)}) must be an integer in [0, C60=${String(c60)}]`,
      );
    }
    c15 = input.overrideMovementsPer15Minutes;
  } else if (c60 === 0) {
    c15 = 0;
  } else {
    const ceilDiv3 = Math.floor((c60 + 2) / 3);
    c15 = Math.min(c60, Math.max(2, ceilDiv3));
  }

  return { movementsPerHour: c60, movementsPer15Minutes: c15 };
}

export interface CatalogIndex {
  readonly catalogId: CatalogId;
  readonly version: string;
  /** Deterministic content key combining catalogId, catalog version, and airport/override geometry fingerprint. */
  readonly cacheKey: string;
  readonly airportCount: number;
  readonly airports: ReadonlyMap<AirportId, AirportFixture>;
  readonly sortedAirports: readonly AirportFixture[];
  /** Dense integer airport index `0..airportCount-1` aligned to `sortedAirports` (`compareCodepoint(id)`). */
  readonly airportIndexById: ReadonlyMap<AirportId, number>;
  readonly aircraftTypes: ReadonlyMap<AircraftTypeId, AircraftTypeFixture>;
  getAirportIndex(airportId: AirportId): number;
  getPairDistanceByIndex(originIndex: number, destinationIndex: number): DistanceMeters;
  getPairDistanceMeters(originId: AirportId, destinationId: AirportId): DistanceMeters;
  /** Ensures all `A*(A-1)` off-diagonal cells of the backing flat `Int32Array(A*A)` distance matrix are populated and returns it. */
  ensureAllPairDistancesComputed(): Int32Array;
}

export function makeAirportPairKey(originId: AirportId, destinationId: AirportId): string {
  return `${originId}:${destinationId}`;
}

interface CachedDistanceMatrix {
  readonly matrix: Int32Array;
  readonly overrideCellSet: ReadonlySet<number>;
  allComputed: boolean;
}

const MAX_CACHED_DISTANCE_TABLES = 16;
const distanceTableCache = new Map<string, CachedDistanceMatrix>();

function computeCatalogCacheKey(
  bundle: CatalogBundle,
  distanceOverrides?: Readonly<Record<string, DistanceMeters>>,
): string {
  const airportGeometry = [...bundle.airports]
    .sort((a, b) => compareCodepoint(a.id, b.id))
    .map((a) => [
      a.id,
      a.latitudeMicrodeg,
      a.longitudeMicrodeg,
      a.populationCatchment,
      a.incomeIndexBps,
      a.tourismIndexBps,
      a.utcOffsetMinutes,
    ]);
  const overridesSpec = distanceOverrides
    ? Object.keys(distanceOverrides)
        .sort(compareCodepoint)
        .map((k) => [k, distanceOverrides[k]])
    : [];
  const fingerprint = sha256Hex(
    canonicalJsonStringify({
      catalogId: bundle.catalogId,
      version: bundle.version,
      airports: airportGeometry,
      overrides: overridesSpec,
    }),
  ).slice(0, 24);
  return `${bundle.catalogId}@${bundle.version}#${fingerprint}`;
}

export interface CreateCatalogIndexOptions {
  readonly useSharedMemory?: boolean;
  readonly prebuiltDistanceMatrix?: Int32Array;
}

/**
 * Builds an immutable CatalogIndex with precomputed integer-meter pair distances,
 * memoized by (catalogId, catalogVersion, geometry/override fingerprint) per ARCHITECTURE.md §7.
 */
export function createCatalogIndex(
  bundle: CatalogBundle,
  distanceOverrides?: Readonly<Record<string, DistanceMeters>>,
  options?: CreateCatalogIndexOptions,
): CatalogIndex {
  const airports = new Map<AirportId, AirportFixture>();
  for (const airport of bundle.airports) {
    if (airports.has(airport.id)) {
      throw new RangeError(`Duplicate airport id in catalog: "${airport.id}"`);
    }
    airports.set(airport.id, airport);
  }

  const sortedAirports = [...airports.values()].sort((a, b) => compareCodepoint(a.id, b.id));
  const airportCount = sortedAirports.length;
  const airportIndexById = new Map<AirportId, number>();
  const latMicro = new Int32Array(airportCount);
  const lonMicro = new Int32Array(airportCount);
  const cosLatByIdx: bigint[] = new Array<bigint>(airportCount);
  const sinLatHalf18: bigint[] = new Array<bigint>(airportCount);
  const cosLatHalf18: bigint[] = new Array<bigint>(airportCount);
  const sinLonHalf18: bigint[] = new Array<bigint>(airportCount);
  const cosLonHalf18: bigint[] = new Array<bigint>(airportCount);
  const cosLat18: bigint[] = new Array<bigint>(airportCount);

  for (let idx = 0; idx < airportCount; idx += 1) {
    const apt = sortedAirports[idx];
    if (!apt) continue;
    airportIndexById.set(apt.id, idx);
    latMicro[idx] = apt.latitudeMicrodeg;
    lonMicro[idx] = apt.longitudeMicrodeg;
    const latRad = (BigInt(apt.latitudeMicrodeg) * PI_36) / MICRODEG_180;
    const lonRadHalf = (BigInt(apt.longitudeMicrodeg) * PI_36) / (2n * MICRODEG_180);
    const latRadHalf = latRad / 2n;
    const cLatHi = cosHi(latRad);
    cosLatByIdx[idx] = cLatHi;
    cosLat18[idx] = cLatHi / FAST_SCALE;
    sinLatHalf18[idx] = sinHi(latRadHalf) / FAST_SCALE;
    cosLatHalf18[idx] = cosHi(latRadHalf) / FAST_SCALE;
    sinLonHalf18[idx] = sinHi(lonRadHalf) / FAST_SCALE;
    cosLonHalf18[idx] = cosHi(lonRadHalf) / FAST_SCALE;
  }

  const aircraftTypes = new Map<AircraftTypeId, AircraftTypeFixture>();
  for (const aircraftType of bundle.aircraftTypes) {
    if (aircraftTypes.has(aircraftType.id)) {
      throw new RangeError(`Duplicate aircraftType id in catalog: "${aircraftType.id}"`);
    }
    aircraftTypes.set(aircraftType.id, aircraftType);
  }

  // Validate overrides eagerly even on cache hit.
  if (distanceOverrides) {
    for (const [key, override] of Object.entries(distanceOverrides)) {
      if (!Number.isSafeInteger(override) || override <= 0) {
        throw new RangeError(`Distance override for "${key}" must be a positive safe integer`);
      }
    }
  }

  const cacheKey = computeCatalogCacheKey(bundle, distanceOverrides);
  let cachedMatrix = distanceTableCache.get(cacheKey);
  if (
    options?.prebuiltDistanceMatrix &&
    options.prebuiltDistanceMatrix.length === airportCount * airportCount &&
    (!cachedMatrix || cachedMatrix.matrix !== options.prebuiltDistanceMatrix)
  ) {
    const overrideCellSet = new Set<number>();
    if (distanceOverrides) {
      for (const [key, override] of Object.entries(distanceOverrides)) {
        const sep = key.indexOf(':');
        if (sep <= 0) continue;
        const origId = key.slice(0, sep) as AirportId;
        const destId = key.slice(sep + 1) as AirportId;
        if (origId === destId) continue;
        const oIdx = airportIndexById.get(origId);
        const dIdx = airportIndexById.get(destId);
        if (oIdx !== undefined && dIdx !== undefined) {
          const cellIdx = oIdx * airportCount + dIdx;
          options.prebuiltDistanceMatrix[cellIdx] = override;
          overrideCellSet.add(cellIdx);
        }
      }
    }
    cachedMatrix = {
      matrix: options.prebuiltDistanceMatrix,
      overrideCellSet,
      allComputed: false,
    };
    distanceTableCache.set(cacheKey, cachedMatrix);
  }

  if (!cachedMatrix) {
    // Flat row-major Int32Array(A * A): 36.00 MB at A = 3,000 (zero heap string keys!).
    // 0 indicates uncomputed off-diagonal cell; positive integer meters >= 1 once computed.
    const totalCells = airportCount * airportCount;
    const useShared = Boolean(options?.useSharedMemory) && typeof SharedArrayBuffer !== 'undefined';
    const matrix = useShared
      ? new Int32Array(new SharedArrayBuffer(totalCells * Int32Array.BYTES_PER_ELEMENT))
      : new Int32Array(totalCells);
    const overrideCellSet = new Set<number>();

    if (distanceOverrides) {
      for (const [key, override] of Object.entries(distanceOverrides)) {
        const sep = key.indexOf(':');
        if (sep <= 0) continue;
        const origId = key.slice(0, sep) as AirportId;
        const destId = key.slice(sep + 1) as AirportId;
        if (origId === destId) continue;
        const oIdx = airportIndexById.get(origId);
        const dIdx = airportIndexById.get(destId);
        if (oIdx !== undefined && dIdx !== undefined) {
          const cellIdx = oIdx * airportCount + dIdx;
          matrix[cellIdx] = override;
          overrideCellSet.add(cellIdx);
        }
      }
    }

    cachedMatrix = {
      matrix,
      overrideCellSet,
      allComputed: airportCount <= 1,
    };

    if (distanceTableCache.size >= MAX_CACHED_DISTANCE_TABLES) {
      const oldestKey = distanceTableCache.keys().next().value;
      if (oldestKey !== undefined) {
        distanceTableCache.delete(oldestKey);
      }
    }
    distanceTableCache.set(cacheKey, cachedMatrix);
  }

  const resolvedMatrix = cachedMatrix;

  const computePairFastExact = (oIdx: number, dIdx: number): DistanceMeters => {
    const lat1 = latMicro[oIdx] ?? 0;
    const lon1 = lonMicro[oIdx] ?? 0;
    const lat2 = latMicro[dIdx] ?? 0;
    const lon2 = lonMicro[dIdx] ?? 0;
    if (lat1 === lat2 && lon1 === lon2) {
      return asDistanceMeters(1);
    }

    // sin((lat2 - lat1)/2) and sin((lon2 - lon1)/2) via precomputed half-angle vectors.
    // Note: adding +-2*pi to (lon2 - lon1) shifts (lon2 - lon1)/2 by +-pi, flipping only the sign of sin,
    // so sin^2(((lon2 - lon1) mod 360)/2) === sin^2((lon2 - lon1)/2) with zero wrap branching.
    const sLat1 = sinLatHalf18[oIdx] ?? 0n;
    const cLat1 = cosLatHalf18[oIdx] ?? FAST_SCALE;
    const sLat2 = sinLatHalf18[dIdx] ?? 0n;
    const cLat2 = cosLatHalf18[dIdx] ?? FAST_SCALE;
    const sinDLat = (sLat2 * cLat1 - cLat2 * sLat1) / FAST_SCALE;

    const sLon1 = sinLonHalf18[oIdx] ?? 0n;
    const cLon1 = cosLonHalf18[oIdx] ?? FAST_SCALE;
    const sLon2 = sinLonHalf18[dIdx] ?? 0n;
    const cLon2 = cosLonHalf18[dIdx] ?? FAST_SCALE;
    const sinDLon = (sLon2 * cLon1 - cLon2 * sLon1) / FAST_SCALE;

    const sinDLatSq = (sinDLat * sinDLat) / FAST_SCALE;
    const sinDLonSq = (sinDLon * sinDLon) / FAST_SCALE;
    const cosProd = ((cosLat18[oIdx] ?? FAST_SCALE) * (cosLat18[dIdx] ?? FAST_SCALE)) / FAST_SCALE;

    let a18 = sinDLatSq + (cosProd * sinDLonSq) / FAST_SCALE;
    if (a18 < 0n) {
      a18 = 0n;
    } else if (a18 > FAST_SCALE) {
      a18 = FAST_SCALE;
    }

    const sqrtA = isqrtBigInt(a18 * FAST_SCALE);
    const sqrtOneMinusA = isqrtBigInt((FAST_SCALE - a18) * FAST_SCALE);
    const centralAngle18 = 2n * atan2FirstQuadrant18(sqrtA, sqrtOneMinusA);
    const prod = EARTH_RADIUS_METERS * centralAngle18;
    const rem = prod % FAST_SCALE;

    // If within 10^-8 meter of a half-meter rounding boundary, fall back to full 10^36 reference path.
    if (rem >= HALF_FAST_SCALE - FAST_TIE_GUARD && rem <= HALF_FAST_SCALE + FAST_TIE_GUARD) {
      const exactRaw = computeHaversineWithCos(
        lat1,
        lon1,
        cosLatByIdx[oIdx] ?? TRIG_SCALE,
        lat2,
        lon2,
        cosLatByIdx[dIdx] ?? TRIG_SCALE,
      );
      return exactRaw > 0 ? exactRaw : asDistanceMeters(1);
    }

    const meters = Number((prod + HALF_FAST_SCALE) / FAST_SCALE);
    return meters > 0 ? asDistanceMeters(meters) : asDistanceMeters(1);
  };

  const computeCellIfNeeded = (oIdx: number, dIdx: number): DistanceMeters => {
    const cellIdx = oIdx * airportCount + dIdx;
    const existing = resolvedMatrix.matrix[cellIdx] ?? 0;
    if (existing > 0) {
      return asDistanceMeters(existing);
    }
    const clamped = computePairFastExact(oIdx, dIdx);
    resolvedMatrix.matrix[cellIdx] = clamped;
    const revCellIdx = dIdx * airportCount + oIdx;
    if (!resolvedMatrix.overrideCellSet.has(revCellIdx) && (resolvedMatrix.matrix[revCellIdx] ?? 0) === 0) {
      resolvedMatrix.matrix[revCellIdx] = clamped;
    }
    return clamped;
  };

  return {
    catalogId: bundle.catalogId,
    version: bundle.version,
    cacheKey,
    airportCount,
    airports,
    sortedAirports,
    airportIndexById,
    aircraftTypes,
    getAirportIndex(airportId: AirportId): number {
      const idx = airportIndexById.get(airportId);
      if (idx === undefined) {
        throw new RangeError(`Unknown airport "${airportId}" in catalog "${bundle.catalogId}"`);
      }
      return idx;
    },
    getPairDistanceByIndex(originIndex: number, destinationIndex: number): DistanceMeters {
      if (
        originIndex < 0 ||
        originIndex >= airportCount ||
        destinationIndex < 0 ||
        destinationIndex >= airportCount
      ) {
        throw new RangeError(
          `Airport index out of range (${String(originIndex)}, ${String(destinationIndex)}) for count ${String(airportCount)}`,
        );
      }
      if (originIndex === destinationIndex) {
        const id = sortedAirports[originIndex]?.id ?? String(originIndex);
        throw new RangeError(`Identical origin and destination airport "${id}" has no flight leg distance`);
      }
      return computeCellIfNeeded(originIndex, destinationIndex);
    },
    getPairDistanceMeters(originId: AirportId, destinationId: AirportId): DistanceMeters {
      if (originId === destinationId) {
        throw new RangeError(
          `Identical origin and destination airport "${originId}" has no flight leg distance`,
        );
      }
      const oIdx = airportIndexById.get(originId);
      const dIdx = airportIndexById.get(destinationId);
      if (oIdx === undefined || dIdx === undefined) {
        throw new RangeError(
          `Unknown airport pair "${originId}" -> "${destinationId}" in catalog "${bundle.catalogId}"`,
        );
      }
      return computeCellIfNeeded(oIdx, dIdx);
    },
    ensureAllPairDistancesComputed(): Int32Array {
      if (!resolvedMatrix.allComputed) {
        for (let i = 0; i < airportCount; i += 1) {
          const rowBase = i * airportCount;
          for (let j = i + 1; j < airportCount; j += 1) {
            if ((resolvedMatrix.matrix[rowBase + j] ?? 0) === 0) {
              computeCellIfNeeded(i, j);
            }
            const revIdx = j * airportCount + i;
            if ((resolvedMatrix.matrix[revIdx] ?? 0) === 0) {
              computeCellIfNeeded(j, i);
            }
          }
        }
        resolvedMatrix.allComputed = true;
      }
      return resolvedMatrix.matrix;
    },
  };
}

export function clearCatalogDistanceCacheForTesting(): void {
  distanceTableCache.clear();
}
