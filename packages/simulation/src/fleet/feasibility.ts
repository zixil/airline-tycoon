import {
  asDurationMinutes,
  computeAllowedFlightEnvelope,
  computeConfiguredCabinStats,
  hasRealAircraftPhysics,
  isAircraftHighPlateauUncertifiedForAirport,
  resolveAircraftCabinConfig,
  resolveEffectiveLegSeatCapacity,
  type AircraftCabinConfig,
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

function validateAirportOperationalCapacity(airport: AirportFixture): DomainValidationError | null {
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
  return null;
}

/**
 * Validates airport operational movement capacity (> 0) and base/airport runway-elevation compatibility:
 * - For real-physics aircraft (`breguetRangeKm !== undefined`): verifies empty-aircraft (`configuredOewKg`)
 *   can safely take off and land at `airport` given its elevation and longest runway (enabling passenger-capped
 *   operations out of short-runway or high-plateau hubs like `LCY` or `LXA`).
 * - For legacy synthetic catalogs: preserves exact `longestRunwayMeters >= minRunwayLengthMeters` rule.
 */
export function validateAirportAircraftCompatibility(
  airport: AirportFixture,
  aircraftType: AircraftTypeFixture,
  cabinConfig?: AircraftCabinConfig,
): DomainValidationError | null {
  const capErr = validateAirportOperationalCapacity(airport);
  if (capErr) {
    return capErr;
  }

  if (hasRealAircraftPhysics(aircraftType)) {
    if (isAircraftHighPlateauUncertifiedForAirport(airport, aircraftType)) {
      return {
        code: 'INVALID_INPUT',
        message: `${aircraftType.name} (${aircraftType.modelCode}) is not High-Plateau certified for ${airport.iataCode} (${String(airport.elevationMeters)}m >= 2,438m)`,
        details: {
          reason: 'HIGH_PLATEAU_UNCERTIFIED',
          envelopeReason: 'high_plateau_uncertified',
          airportId: airport.id,
          airportCode: airport.iataCode,
          airportName: airport.name,
          elevationMeters: airport.elevationMeters,
          aircraftTypeId: aircraftType.id,
          aircraftModel: aircraftType.name,
        },
        params: {
          airportCode: airport.iataCode,
          airportName: airport.name,
          elevationMeters: airport.elevationMeters,
          aircraftModel: aircraftType.name,
        },
      };
    }
    const effectiveConfig = resolveAircraftCabinConfig(aircraftType, cabinConfig);
    const emptyStats = computeConfiguredCabinStats(aircraftType, effectiveConfig.sections, 0);
    const envelope = computeAllowedFlightEnvelope(
      aircraftType,
      emptyStats.configuredOewKg,
      airport,
      airport,
    );
    if (!envelope.allowed) {
      return {
        code: 'INVALID_INPUT',
        message: `Airport ${airport.iataCode} runway (${String(airport.longestRunwayMeters)}m, elev ${String(airport.elevationMeters)}m) cannot accommodate ${aircraftType.modelCode} even at empty OEW (${String(emptyStats.configuredOewKg)}kg): ${envelope.reason}`,
        details: {
          reason: 'RUNWAY_TOO_SHORT',
          envelopeReason: envelope.reason,
          airportId: airport.id,
          longestRunwayMeters: airport.longestRunwayMeters,
          elevationMeters: airport.elevationMeters,
          configuredOewKg: emptyStats.configuredOewKg,
          aircraftTypeId: aircraftType.id,
        },
      };
    }
    return null;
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
  readonly cabinConfig?: AircraftCabinConfig | undefined;
  readonly maxBoardedPassengers?: number | null | undefined;
}): ValidationResult<PhysicalLegSpec> {
  const { catalog, originId, destinationId, aircraftType, cabinConfig, maxBoardedPassengers } = params;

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

  const distanceMeters = catalog.getPairDistanceMeters(originId, destinationId);

  if (hasRealAircraftPhysics(aircraftType)) {
    const originCapErr = validateAirportOperationalCapacity(origin);
    if (originCapErr) return { ok: false, error: originCapErr };
    const destCapErr = validateAirportOperationalCapacity(destination);
    if (destCapErr) return { ok: false, error: destCapErr };

    if (isAircraftHighPlateauUncertifiedForAirport(origin, aircraftType)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: `${aircraftType.name} (${aircraftType.modelCode}) is not High-Plateau certified for ${origin.iataCode} (${String(origin.elevationMeters)}m >= 2,438m)`,
          details: {
            reason: 'HIGH_PLATEAU_UNCERTIFIED',
            envelopeReason: 'high_plateau_uncertified',
            airportId: origin.id,
            airportCode: origin.iataCode,
            airportName: origin.name,
            originId,
            destinationId,
            elevationMeters: origin.elevationMeters,
            aircraftTypeId: aircraftType.id,
            aircraftModel: aircraftType.name,
          },
          params: {
            airportCode: origin.iataCode,
            airportName: origin.name,
            elevationMeters: origin.elevationMeters,
            aircraftModel: aircraftType.name,
          },
        },
      };
    }
    if (isAircraftHighPlateauUncertifiedForAirport(destination, aircraftType)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: `${aircraftType.name} (${aircraftType.modelCode}) is not High-Plateau certified for ${destination.iataCode} (${String(destination.elevationMeters)}m >= 2,438m)`,
          details: {
            reason: 'HIGH_PLATEAU_UNCERTIFIED',
            envelopeReason: 'high_plateau_uncertified',
            airportId: destination.id,
            airportCode: destination.iataCode,
            airportName: destination.name,
            originId,
            destinationId,
            elevationMeters: destination.elevationMeters,
            aircraftTypeId: aircraftType.id,
            aircraftModel: aircraftType.name,
          },
          params: {
            airportCode: destination.iataCode,
            airportName: destination.name,
            elevationMeters: destination.elevationMeters,
            aircraftModel: aircraftType.name,
          },
        },
      };
    }

    const effectiveConfig = resolveAircraftCabinConfig(aircraftType, cabinConfig);
    const cappedPax = resolveEffectiveLegSeatCapacity(
      aircraftType,
      effectiveConfig,
      maxBoardedPassengers,
    );
    const cabinStats = computeConfiguredCabinStats(
      aircraftType,
      effectiveConfig.sections,
      cappedPax,
    );
    const envelope = computeAllowedFlightEnvelope(
      aircraftType,
      cabinStats.zeroFuelWeightKg,
      origin,
      destination,
    );

    if (!envelope.allowed) {
      if (envelope.reason === 'mzfw_exceeded') {
        return {
          ok: false,
          error: {
            code: 'INVALID_INPUT',
            message: `Leg ${origin.iataCode}->${destination.iataCode} dispatch ZFW (${String(cabinStats.zeroFuelWeightKg)}kg for ${String(cappedPax)} pax) exceeds ${aircraftType.modelCode} MZFW (${String(aircraftType.maxZeroFuelWeightKg)}kg)`,
            details: {
              reason: 'MZFW_EXCEEDED',
              originId,
              destinationId,
              aircraftTypeId: aircraftType.id,
              zeroFuelWeightKg: cabinStats.zeroFuelWeightKg,
              maxZeroFuelWeightKg: aircraftType.maxZeroFuelWeightKg,
              cappedPassengers: cappedPax,
            },
          },
        };
      }
      const constrainedAirport =
        envelope.reason === 'mlw_or_dest_runway_exceeded' ? destination : origin;
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: `Leg ${origin.iataCode}->${destination.iataCode} exceeds runway/elevation weight limit at ${constrainedAirport.iataCode} (${String(constrainedAirport.longestRunwayMeters)}m, elev ${String(constrainedAirport.elevationMeters)}m) for ${aircraftType.modelCode} at ${String(cappedPax)} pax (ZFW ${String(cabinStats.zeroFuelWeightKg)}kg): ${envelope.reason}`,
          details: {
            reason: 'RUNWAY_TOO_SHORT',
            envelopeReason: envelope.reason,
            airportId: constrainedAirport.id,
            originId,
            destinationId,
            longestRunwayMeters: constrainedAirport.longestRunwayMeters,
            elevationMeters: constrainedAirport.elevationMeters,
            aircraftTypeId: aircraftType.id,
            zeroFuelWeightKg: cabinStats.zeroFuelWeightKg,
            cappedPassengers: cappedPax,
            ...(envelope.effectiveMtowKg !== undefined
              ? { effectiveMtowKg: envelope.effectiveMtowKg }
              : {}),
            ...(envelope.effectiveMlwKg !== undefined
              ? { effectiveMlwKg: envelope.effectiveMlwKg }
              : {}),
          },
        },
      };
    }

    if (distanceMeters > envelope.maxAllowedDistanceMeters) {
      return {
        ok: false,
        error: {
          code: 'RANGE_EXCEEDED',
          message: `Leg ${origin.iataCode}->${destination.iataCode} distance (${String(distanceMeters)}m) exceeds ${aircraftType.modelCode} payload/runway-limited range (${String(envelope.maxAllowedDistanceMeters)}m at ${String(cappedPax)} pax, ZFW ${String(cabinStats.zeroFuelWeightKg)}kg)`,
          details: {
            originId,
            destinationId,
            distanceMeters,
            rangeMeters: envelope.maxAllowedDistanceMeters,
            maxAllowedDistanceMeters: envelope.maxAllowedDistanceMeters,
            aircraftTypeId: aircraftType.id,
            zeroFuelWeightKg: cabinStats.zeroFuelWeightKg,
            cappedPassengers: cappedPax,
            effectiveMtowKg: envelope.effectiveMtowKg,
            effectiveMlwKg: envelope.effectiveMlwKg,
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

  // Legacy linear fallback for catalogs without Breguet physics (`catalog-m0-v1`, `catalog-mvp-100-v1`).
  const originCompatErr = validateAirportAircraftCompatibility(origin, aircraftType);
  if (originCompatErr) {
    return { ok: false, error: originCompatErr };
  }

  const destCompatErr = validateAirportAircraftCompatibility(destination, aircraftType);
  if (destCompatErr) {
    return { ok: false, error: destCompatErr };
  }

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
