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
  const cosLat1 = cosHi(lat1Rad);
  const cosLat2 = cosHi(lat2Rad);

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
  readonly airports: ReadonlyMap<AirportId, AirportFixture>;
  readonly sortedAirports: readonly AirportFixture[];
  readonly aircraftTypes: ReadonlyMap<AircraftTypeId, AircraftTypeFixture>;
  getPairDistanceMeters(originId: AirportId, destinationId: AirportId): DistanceMeters;
}

export function makeAirportPairKey(originId: AirportId, destinationId: AirportId): string {
  return `${originId}:${destinationId}`;
}

const MAX_CACHED_DISTANCE_TABLES = 16;
const distanceTableCache = new Map<string, ReadonlyMap<string, DistanceMeters>>();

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

/**
 * Builds an immutable CatalogIndex with precomputed integer-meter pair distances,
 * memoized by (catalogId, catalogVersion, geometry/override fingerprint) per ARCHITECTURE.md §7.
 */
export function createCatalogIndex(
  bundle: CatalogBundle,
  distanceOverrides?: Readonly<Record<string, DistanceMeters>>,
): CatalogIndex {
  const airports = new Map<AirportId, AirportFixture>();
  for (const airport of bundle.airports) {
    if (airports.has(airport.id)) {
      throw new RangeError(`Duplicate airport id in catalog: "${airport.id}"`);
    }
    airports.set(airport.id, airport);
  }

  const sortedAirports = [...airports.values()].sort((a, b) => compareCodepoint(a.id, b.id));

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
  let pairDistances = distanceTableCache.get(cacheKey);

  if (!pairDistances) {
    const computedMap = new Map<string, DistanceMeters>();
    for (const origin of sortedAirports) {
      for (const dest of sortedAirports) {
        if (origin.id === dest.id) {
          continue;
        }
        const key = makeAirportPairKey(origin.id, dest.id);
        const override = distanceOverrides?.[key];
        if (override !== undefined) {
          computedMap.set(key, override);
        } else {
          const computed = computeHaversineDistanceMeters(
            origin.latitudeMicrodeg,
            origin.longitudeMicrodeg,
            dest.latitudeMicrodeg,
            dest.longitudeMicrodeg,
          );
          computedMap.set(key, computed > 0 ? computed : asDistanceMeters(1));
        }
      }
    }
    if (distanceTableCache.size >= MAX_CACHED_DISTANCE_TABLES) {
      const oldestKey = distanceTableCache.keys().next().value;
      if (oldestKey !== undefined) {
        distanceTableCache.delete(oldestKey);
      }
    }
    distanceTableCache.set(cacheKey, computedMap);
    pairDistances = computedMap;
  }

  const resolvedDistances = pairDistances;

  return {
    catalogId: bundle.catalogId,
    version: bundle.version,
    cacheKey,
    airports,
    sortedAirports,
    aircraftTypes,
    getPairDistanceMeters(originId: AirportId, destinationId: AirportId): DistanceMeters {
      if (originId === destinationId) {
        throw new RangeError(
          `Identical origin and destination airport "${originId}" has no flight leg distance`,
        );
      }
      const dist = resolvedDistances.get(makeAirportPairKey(originId, destinationId));
      if (dist === undefined) {
        throw new RangeError(
          `Unknown airport pair "${originId}" -> "${destinationId}" in catalog "${bundle.catalogId}"`,
        );
      }
      return dist;
    },
  };
}
