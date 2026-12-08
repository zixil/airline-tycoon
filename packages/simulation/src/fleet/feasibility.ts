import {
  asDurationMinutes,
  type AircraftTypeFixture,
  type AirportFixture,
  type AirportId,
  type DistanceMeters,
  type DurationMinutes,
  type ErrorCode,
} from '@airline-tycoon/shared';
import type { CatalogIndex } from '../network/catalog.js';

export interface DomainValidationError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly params?: Readonly<Record<string, string | number | boolean>>;
}

export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: DomainValidationError };

/**
 * Deterministic integer leg block-time calculation (GAME_DESIGN.md §6):
 * ceil((distanceMeters * 60) / (cruiseKmh * 1000)) + 20.
 */
export function computeLegBlockMinutes(
  distanceMeters: DistanceMeters,
  cruiseKmh: number,
): DurationMinutes {
  if (!Number.isSafeInteger(distanceMeters) || distanceMeters <= 0) {
    throw new RangeError(`distanceMeters must be a positive safe integer, received ${String(distanceMeters)}`);
  }
  if (!Number.isSafeInteger(cruiseKmh) || cruiseKmh <= 0) {
    throw new RangeError(`cruiseKmh must be a positive safe integer, received ${String(cruiseKmh)}`);
  }
  const num = BigInt(distanceMeters) * 60n;
  const den = BigInt(cruiseKmh) * 1_000n;
  const ceilFlightMinutes = (num + den - 1n) / den;
  return asDurationMinutes(Number(ceilFlightMinutes + 20n));
}

export interface PhysicalLegSpec {
  readonly origin: AirportFixture;
  readonly destination: AirportFixture;
  readonly aircraftType: AircraftTypeFixture;
  readonly distanceMeters: DistanceMeters;
  readonly blockMinutes: DurationMinutes;
}

/**
 * Validates airport existence, non-identical endpoints, operational movement capacity (> 0),
 * endpoint runway compatibility (longestRunwayMeters >= minRunwayLengthMeters at both endpoints),
 * and aircraft range (distanceMeters <= rangeMeters).
 */
export function validateAirportAircraftCompatibility(
  airport: AirportFixture,
  aircraftType: AircraftTypeFixture,
): DomainValidationError | null {
  if (
    airport.runwayCount <= 0 ||
    airport.movementsPerHour <= 0 ||
    airport.movementsPer15Minutes <= 0
  ) {
    return {
      code: 'SLOT_LIMIT',
      message: `Airport ${airport.iataCode} (${airport.id}) has zero operational movement capacity`,
      details: {
        reason: 'ZERO_AIRPORT_CAPACITY',
        airportId: airport.id,
        runwayCount: airport.runwayCount,
        movementsPerHour: airport.movementsPerHour,
        movementsPer15Minutes: airport.movementsPer15Minutes,
      },
      params: { airportCode: airport.iataCode },
    };
  }

  if (airport.longestRunwayMeters < aircraftType.minRunwayLengthMeters) {
    return {
      code: 'INVALID_INPUT',
      message: `Airport ${airport.iataCode} longest runway (${String(airport.longestRunwayMeters)}m) is shorter than ${aircraftType.modelCode} minimum (${String(aircraftType.minRunwayLengthMeters)}m)`,
      details: {
        reason: 'RUNWAY_TOO_SHORT',
        airportId: airport.id,
        longestRunwayMeters: airport.longestRunwayMeters,
        minRunwayLengthMeters: aircraftType.minRunwayLengthMeters,
        aircraftTypeId: aircraftType.id,
      },
    };
  }

  return null;
}

export function validatePhysicalLegFeasibility(params: {
  readonly catalog: CatalogIndex;
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly aircraftType: AircraftTypeFixture;
}): ValidationResult<PhysicalLegSpec> {
  const { catalog, originId, destinationId, aircraftType } = params;

  if (originId === destinationId) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Origin and destination cannot be identical ("${originId}")`,
        details: { reason: 'IDENTICAL_ENDPOINTS', airportId: originId },
      },
    };
  }

  const origin = catalog.airports.get(originId);
  if (!origin) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Unknown origin airport "${originId}"`,
        details: { reason: 'UNKNOWN_AIRPORT', airportId: originId },
      },
    };
  }

  const destination = catalog.airports.get(destinationId);
  if (!destination) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Unknown destination airport "${destinationId}"`,
        details: { reason: 'UNKNOWN_AIRPORT', airportId: destinationId },
      },
    };
  }

  const originCompatErr = validateAirportAircraftCompatibility(origin, aircraftType);
  if (originCompatErr) {
    return { ok: false, error: originCompatErr };
  }

  const destCompatErr = validateAirportAircraftCompatibility(destination, aircraftType);
  if (destCompatErr) {
    return { ok: false, error: destCompatErr };
  }

  const distanceMeters = catalog.getPairDistanceMeters(originId, destinationId);
  if (distanceMeters > aircraftType.rangeMeters) {
    return {
      ok: false,
      error: {
        code: 'RANGE_EXCEEDED',
        message: `Leg ${origin.iataCode}->${destination.iataCode} distance (${String(distanceMeters)}m) exceeds ${aircraftType.modelCode} range (${String(aircraftType.rangeMeters)}m)`,
        details: {
          originId,
          destinationId,
          distanceMeters,
          rangeMeters: aircraftType.rangeMeters,
          aircraftTypeId: aircraftType.id,
        },
      },
    };
  }

  const blockMinutes = computeLegBlockMinutes(distanceMeters, aircraftType.cruiseKmh);
  return {
    ok: true,
    value: {
      origin,
      destination,
      aircraftType,
      distanceMeters,
      blockMinutes,
    },
  };
}
