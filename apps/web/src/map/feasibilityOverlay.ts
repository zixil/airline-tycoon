import {
  computeAllowedFlightEnvelope,
  computeBlockFuelBurnKg,
  computeConfiguredCabinStats,
  getAircraftConfiguredSeats,
  hasRealAircraftPhysics,
  isAircraftHighPlateauUncertifiedForAirport,
  resolveAircraftCabinConfig,
  type AircraftCabinConfig,
  type AircraftTypeFixture,
  type AirportId,
  type AircraftTypeId,
  type PublicAirportView,
} from '@airline-tycoon/shared';
import { findMaxLegalBoardedPassengers } from '../screens/aircraftPhysicsUi.js';
import {
  estimateDistanceMeters,
  pickHighestPriorityCompatibilityIssue,
  validateLegPhysicalCompatibility,
  type LegCompatibilityIssue,
} from '../screens/scheduleHelpers.js';
import {
  clipPolylineToMercatorLatitude,
  splitPolylineAtAntimeridian,
  stepGeoPointAlongBearing,
} from './geometry.js';
import type {
  FeasibilityAirportStatus,
  FeasibilityPayloadMode,
  MapGeoPoint,
  MapProjectionMode,
} from './types.js';

const EARTH_RADIUS_METERS = 6_371_000;
const RAD_TO_DEG = 180 / Math.PI;
const MAX_GEODESIC_RING_ANGLE_DEG = 179.2;
const IDEAL_SEA_LEVEL_AIRPORT = Object.freeze({
  elevationMeters: 0,
  longestRunwayMeters: 99_999,
});

/**
 * Generates an antimeridian-safe (and Mercator polar-clipped) geodesic range boundary circle
 * centered at `origin` with spherical radius `radiusMeters`.
 *
 * Works identically on 3D Globe and cylindrical wrapped Mercator (`renderWorldCopies: true`),
 * splitting cleanly across `±180°` and clipping cleanly at `±85.0511°` in Mercator without
 * horizontal wrap-around artifacts or infinite-Y projections.
 */
export function buildGeodesicRangeRingSegments(
  origin: MapGeoPoint,
  radiusMeters: number,
  options?: {
    readonly projection?: MapProjectionMode;
    readonly steps?: number;
    readonly altitudeMeters?: number;
  },
): (readonly [number, number, number])[][] {
  if (!Number.isFinite(radiusMeters) || radiusMeters <= 0) {
    return [];
  }
  const angularDistanceDeg = Math.min(
    MAX_GEODESIC_RING_ANGLE_DEG,
    (radiusMeters / EARTH_RADIUS_METERS) * RAD_TO_DEG,
  );
  if (angularDistanceDeg <= 0.01) {
    return [];
  }

  const steps = Math.max(24, Math.min(256, Math.trunc(options?.steps ?? 128)));
  const alt = Math.max(0, options?.altitudeMeters ?? 0);
  const projection: MapProjectionMode = options?.projection ?? 'globe';

  const rawPoints: (readonly [number, number, number])[] = [];
  for (let i = 0; i <= steps; i += 1) {
    const bearingDeg = (i / steps) * 360;
    const pt = stepGeoPointAlongBearing(origin, bearingDeg, angularDistanceDeg);
    rawPoints.push([pt.lon, pt.lat, alt]);
  }

  if (projection === 'mercator') {
    return clipPolylineToMercatorLatitude(rawPoints);
  }
  return splitPolylineAtAntimeridian(rawPoints);
}

export interface AirportFeasibilityEvaluation {
  readonly airportId: AirportId;
  readonly status: FeasibilityAirportStatus;
  readonly distanceMeters: number;
  readonly maxAllowedSeats: number;
  readonly configuredSeats: number;
  readonly limitingIssue: LegCompatibilityIssue | null;
}

export interface MapFeasibilityOverlayEvaluation {
  readonly referenceBaseId: AirportId;
  readonly aircraftTypeId: AircraftTypeId;
  readonly payloadMode: FeasibilityPayloadMode;
  readonly configuredSeats: number;
  readonly fullCabinRangeMeters: number;
  readonly maxFuelRangeMeters: number;
  readonly baseBlockingIssue: LegCompatibilityIssue | null;
  readonly resultsByAirportId: ReadonlyMap<string, AirportFeasibilityEvaluation>;
  readonly statusByAirportId: ReadonlyMap<string, FeasibilityAirportStatus>;
  readonly counts: {
    readonly feasibleFull: number;
    readonly payloadCapped: number;
    readonly incompatible: number;
    readonly outOfRange: number;
  };
}

function classifySingleIssueStatus(issue: LegCompatibilityIssue): FeasibilityAirportStatus {
  if (issue.kind === 'RANGE_EXCEEDED' || issue.kind === 'FUEL_CAPACITY_EXCEEDED') {
    return 'out_of_range';
  }
  return 'incompatible';
}

function evaluateBothDirectionsWorstIssue(params: {
  readonly referenceBase: PublicAirportView;
  readonly target: PublicAirportView;
  readonly aircraftType: AircraftTypeFixture;
  readonly distanceMeters: number;
  readonly cabinConfig?: AircraftCabinConfig | undefined;
}): LegCompatibilityIssue | null {
  const outRes = validateLegPhysicalCompatibility({
    origin: params.referenceBase,
    destination: params.target,
    aircraftType: params.aircraftType,
    distanceMeters: params.distanceMeters,
    ...(params.cabinConfig !== undefined ? { cabinConfig: params.cabinConfig } : {}),
  });
  const retRes = validateLegPhysicalCompatibility({
    origin: params.target,
    destination: params.referenceBase,
    aircraftType: params.aircraftType,
    distanceMeters: params.distanceMeters,
    ...(params.cabinConfig !== undefined ? { cabinConfig: params.cabinConfig } : {}),
  });

  let worst: LegCompatibilityIssue | null = null;
  for (const iss of outRes.issues) {
    worst = pickHighestPriorityCompatibilityIssue(worst, iss);
  }
  for (const iss of retRes.issues) {
    worst = pickHighestPriorityCompatibilityIssue(worst, iss);
  }
  return worst;
}

/**
 * Lazily classifies every catalog airport's round-trip dispatch feasibility from `referenceBase`
 * using the shared deterministic `@airline-tycoon/shared` `aircraftEnvelope` and
 * `isAircraftHighPlateauUncertifiedForAirport` solvers (ADRs 0011, 0013 & 0014).
 */
export function evaluateFeasibilityOverlayForAirports(params: {
  readonly referenceBase: PublicAirportView;
  readonly aircraftType: AircraftTypeFixture;
  readonly airports: readonly PublicAirportView[];
  readonly cabinConfig?: AircraftCabinConfig | null | undefined;
  readonly payloadMode: FeasibilityPayloadMode;
}): MapFeasibilityOverlayEvaluation {
  const { referenceBase, aircraftType, airports, payloadMode } = params;
  const effectiveCabinInput = params.cabinConfig ?? undefined;
  const isRealPhysics = hasRealAircraftPhysics(aircraftType);
  const resolvedCabin = isRealPhysics
    ? resolveAircraftCabinConfig(aircraftType, effectiveCabinInput)
    : undefined;
  const configuredSeats = getAircraftConfiguredSeats(aircraftType, resolvedCabin);

  let fullCabinRangeMeters = aircraftType.rangeMeters;
  let maxFuelRangeMeters = aircraftType.rangeMeters;
  let baseBlockingIssue: LegCompatibilityIssue | null = null;

  let fullCabinZfwKg = 0;
  let minPaxZfwKg = 0;

  if (isRealPhysics && resolvedCabin) {
    const fullStats = computeConfiguredCabinStats(aircraftType, resolvedCabin.sections);
    const minStats = computeConfiguredCabinStats(
      aircraftType,
      resolvedCabin.sections,
      Math.min(1, fullStats.totalSeats),
    );
    fullCabinZfwKg = fullStats.zeroFuelWeightKg;
    minPaxZfwKg = minStats.zeroFuelWeightKg;

    const baseFullEnv = computeAllowedFlightEnvelope(
      aircraftType,
      fullCabinZfwKg,
      referenceBase,
      IDEAL_SEA_LEVEL_AIRPORT,
    );
    const baseMinEnv = computeAllowedFlightEnvelope(
      aircraftType,
      minPaxZfwKg,
      referenceBase,
      IDEAL_SEA_LEVEL_AIRPORT,
    );

    fullCabinRangeMeters = baseFullEnv.allowed ? baseFullEnv.maxAllowedDistanceMeters : 0;
    maxFuelRangeMeters = baseMinEnv.allowed ? baseMinEnv.maxAllowedDistanceMeters : 0;

    if (isAircraftHighPlateauUncertifiedForAirport(referenceBase, aircraftType)) {
      baseBlockingIssue = {
        kind: 'HIGH_PLATEAU_UNCERTIFIED',
        severity: 'error',
        airportCode: referenceBase.iataCode,
        airportName: referenceBase.name,
        elevationMeters: referenceBase.elevationMeters,
      };
    } else if (
      referenceBase.runwayCount <= 0 ||
      referenceBase.movementsPerHour <= 0 ||
      referenceBase.movementsPer15Minutes <= 0
    ) {
      baseBlockingIssue = {
        kind: 'ZERO_SLOTS',
        severity: 'error',
        airportCode: referenceBase.iataCode,
        airportName: referenceBase.name,
      };
    } else if (!baseMinEnv.allowed) {
      baseBlockingIssue = evaluateBothDirectionsWorstIssue({
        referenceBase,
        target: referenceBase,
        aircraftType,
        distanceMeters: 100_000,
        cabinConfig: resolvedCabin,
      });
    }
  } else {
    if (
      referenceBase.runwayCount <= 0 ||
      referenceBase.movementsPerHour <= 0 ||
      referenceBase.movementsPer15Minutes <= 0
    ) {
      baseBlockingIssue = {
        kind: 'ZERO_SLOTS',
        severity: 'error',
        airportCode: referenceBase.iataCode,
        airportName: referenceBase.name,
      };
    } else if (referenceBase.longestRunwayMeters < aircraftType.minRunwayLengthMeters) {
      baseBlockingIssue = {
        kind: 'RUNWAY_TOO_SHORT',
        severity: 'error',
        airportCode: referenceBase.iataCode,
        airportName: referenceBase.name,
        runwayMeters: referenceBase.longestRunwayMeters,
        requiredRunwayMeters: aircraftType.minRunwayLengthMeters,
      };
    }
  }

  const resultsByAirportId = new Map<string, AirportFeasibilityEvaluation>();
  const statusByAirportId = new Map<string, FeasibilityAirportStatus>();
  let feasibleFull = 0;
  let payloadCapped = 0;
  let incompatible = 0;
  let outOfRange = 0;

  for (const ap of airports) {
    if (ap.id === referenceBase.id) {
      resultsByAirportId.set(ap.id, {
        airportId: ap.id,
        status: 'reference_base',
        distanceMeters: 0,
        maxAllowedSeats: baseBlockingIssue ? 0 : configuredSeats,
        configuredSeats,
        limitingIssue: baseBlockingIssue,
      });
      statusByAirportId.set(ap.id, 'reference_base');
      continue;
    }

    const distanceMeters = estimateDistanceMeters(referenceBase, ap);

    if (baseBlockingIssue !== null) {
      incompatible += 1;
      resultsByAirportId.set(ap.id, {
        airportId: ap.id,
        status: 'incompatible',
        distanceMeters,
        maxAllowedSeats: 0,
        configuredSeats,
        limitingIssue: baseBlockingIssue,
      });
      statusByAirportId.set(ap.id, 'incompatible');
      continue;
    }

    // 1. Highest-priority High-Plateau check (O(1))
    if (isAircraftHighPlateauUncertifiedForAirport(ap, aircraftType)) {
      incompatible += 1;
      resultsByAirportId.set(ap.id, {
        airportId: ap.id,
        status: 'incompatible',
        distanceMeters,
        maxAllowedSeats: 0,
        configuredSeats,
        limitingIssue: {
          kind: 'HIGH_PLATEAU_UNCERTIFIED',
          severity: 'error',
          airportCode: ap.iataCode,
          airportName: ap.name,
          elevationMeters: ap.elevationMeters,
        },
      });
      statusByAirportId.set(ap.id, 'incompatible');
      continue;
    }

    // 2. Zero airport movement capacity check (O(1))
    if (ap.runwayCount <= 0 || ap.movementsPerHour <= 0 || ap.movementsPer15Minutes <= 0) {
      incompatible += 1;
      resultsByAirportId.set(ap.id, {
        airportId: ap.id,
        status: 'incompatible',
        distanceMeters,
        maxAllowedSeats: 0,
        configuredSeats,
        limitingIssue: {
          kind: 'ZERO_SLOTS',
          severity: 'error',
          airportCode: ap.iataCode,
          airportName: ap.name,
        },
      });
      statusByAirportId.set(ap.id, 'incompatible');
      continue;
    }

    // 3. Legacy synthetic aircraft path
    if (!isRealPhysics || !resolvedCabin) {
      if (ap.longestRunwayMeters < aircraftType.minRunwayLengthMeters) {
        incompatible += 1;
        resultsByAirportId.set(ap.id, {
          airportId: ap.id,
          status: 'incompatible',
          distanceMeters,
          maxAllowedSeats: 0,
          configuredSeats,
          limitingIssue: {
            kind: 'RUNWAY_TOO_SHORT',
            severity: 'error',
            airportCode: ap.iataCode,
            airportName: ap.name,
            runwayMeters: ap.longestRunwayMeters,
            requiredRunwayMeters: aircraftType.minRunwayLengthMeters,
          },
        });
        statusByAirportId.set(ap.id, 'incompatible');
        continue;
      }
      if (distanceMeters > aircraftType.rangeMeters) {
        outOfRange += 1;
        resultsByAirportId.set(ap.id, {
          airportId: ap.id,
          status: 'out_of_range',
          distanceMeters,
          maxAllowedSeats: 0,
          configuredSeats,
          limitingIssue: {
            kind: 'RANGE_EXCEEDED',
            severity: 'error',
            originCode: referenceBase.iataCode,
            destinationCode: ap.iataCode,
            distanceKm: Math.round(distanceMeters / 1000),
            maxRangeKm: Math.round(aircraftType.rangeMeters / 1000),
          },
        });
        statusByAirportId.set(ap.id, 'out_of_range');
        continue;
      }

      feasibleFull += 1;
      resultsByAirportId.set(ap.id, {
        airportId: ap.id,
        status: 'feasible_full',
        distanceMeters,
        maxAllowedSeats: configuredSeats,
        configuredSeats,
        limitingIssue: null,
      });
      statusByAirportId.set(ap.id, 'feasible_full');
      continue;
    }

    // 4. Real-physics fast path: check both directions at full cabin ZFW
    const outFull = computeAllowedFlightEnvelope(aircraftType, fullCabinZfwKg, referenceBase, ap);
    const retFull = computeAllowedFlightEnvelope(aircraftType, fullCabinZfwKg, ap, referenceBase);

    if (
      outFull.allowed &&
      retFull.allowed &&
      distanceMeters <= outFull.maxAllowedDistanceMeters &&
      distanceMeters <= retFull.maxAllowedDistanceMeters
    ) {
      // Guard rare LUT overflow at extreme distances
      let lutSafe = true;
      try {
        computeBlockFuelBurnKg(aircraftType, fullCabinZfwKg, distanceMeters);
      } catch {
        lutSafe = false;
      }
      if (lutSafe) {
        feasibleFull += 1;
        resultsByAirportId.set(ap.id, {
          airportId: ap.id,
          status: 'feasible_full',
          distanceMeters,
          maxAllowedSeats: configuredSeats,
          configuredSeats,
          limitingIssue: null,
        });
        statusByAirportId.set(ap.id, 'feasible_full');
        continue;
      }
    }

    // 5. Check minimum-payload (1 pax) envelope to separate hard-blocked / out-of-range vs. payload-capped
    const outMin = computeAllowedFlightEnvelope(aircraftType, minPaxZfwKg, referenceBase, ap);
    const retMin = computeAllowedFlightEnvelope(aircraftType, minPaxZfwKg, ap, referenceBase);

    if (!outMin.allowed || !retMin.allowed) {
      const worst = evaluateBothDirectionsWorstIssue({
        referenceBase,
        target: ap,
        aircraftType,
        distanceMeters,
        cabinConfig: resolvedCabin,
      });
      const status = worst ? classifySingleIssueStatus(worst) : 'incompatible';
      if (status === 'out_of_range') {
        outOfRange += 1;
      } else {
        incompatible += 1;
      }
      resultsByAirportId.set(ap.id, {
        airportId: ap.id,
        status,
        distanceMeters,
        maxAllowedSeats: 0,
        configuredSeats,
        limitingIssue: worst,
      });
      statusByAirportId.set(ap.id, status);
      continue;
    }

    const minDirMaxRangeMeters = Math.min(
      outMin.maxAllowedDistanceMeters,
      retMin.maxAllowedDistanceMeters,
    );
    if (distanceMeters > minDirMaxRangeMeters) {
      outOfRange += 1;
      resultsByAirportId.set(ap.id, {
        airportId: ap.id,
        status: 'out_of_range',
        distanceMeters,
        maxAllowedSeats: 0,
        configuredSeats,
        limitingIssue: {
          kind: 'RANGE_EXCEEDED',
          severity: 'error',
          originCode: referenceBase.iataCode,
          destinationCode: ap.iataCode,
          distanceKm: Math.round(distanceMeters / 1000),
          maxRangeKm: Math.round(minDirMaxRangeMeters / 1000),
        },
      });
      statusByAirportId.set(ap.id, 'out_of_range');
      continue;
    }

    // 6. Feasible at >= 1 pax: binary search exact max legal boarded passengers across both directions
    const outCap = findMaxLegalBoardedPassengers({
      aircraftType,
      cabinConfig: resolvedCabin,
      origin: referenceBase,
      destination: ap,
      distanceMeters,
    });
    const retCap = findMaxLegalBoardedPassengers({
      aircraftType,
      cabinConfig: resolvedCabin,
      origin: ap,
      destination: referenceBase,
      distanceMeters,
    });

    if (!outCap.feasible || !retCap.feasible) {
      const worst = evaluateBothDirectionsWorstIssue({
        referenceBase,
        target: ap,
        aircraftType,
        distanceMeters,
        cabinConfig: resolvedCabin,
      });
      const status = worst ? classifySingleIssueStatus(worst) : 'incompatible';
      if (status === 'out_of_range') {
        outOfRange += 1;
      } else {
        incompatible += 1;
      }
      resultsByAirportId.set(ap.id, {
        airportId: ap.id,
        status,
        distanceMeters,
        maxAllowedSeats: 0,
        configuredSeats,
        limitingIssue: worst,
      });
      statusByAirportId.set(ap.id, status);
      continue;
    }

    const maxAllowedSeats = Math.min(outCap.maxPassengers, retCap.maxPassengers);
    if (maxAllowedSeats >= configuredSeats) {
      feasibleFull += 1;
      resultsByAirportId.set(ap.id, {
        airportId: ap.id,
        status: 'feasible_full',
        distanceMeters,
        maxAllowedSeats: configuredSeats,
        configuredSeats,
        limitingIssue: null,
      });
      statusByAirportId.set(ap.id, 'feasible_full');
      continue;
    }

    const rawWorst = evaluateBothDirectionsWorstIssue({
      referenceBase,
      target: ap,
      aircraftType,
      distanceMeters,
      cabinConfig: resolvedCabin,
    });
    const cappedIssue: LegCompatibilityIssue = rawWorst
      ? {
          ...rawWorst,
          severity: 'warning',
          configuredSeats,
          maxAllowedSeats,
        }
      : {
          kind: 'RANGE_EXCEEDED',
          severity: 'warning',
          originCode: referenceBase.iataCode,
          destinationCode: ap.iataCode,
          distanceKm: Math.round(distanceMeters / 1000),
          maxRangeKm: Math.round(
            Math.min(
              outFull.allowed ? outFull.maxAllowedDistanceMeters : 0,
              retFull.allowed ? retFull.maxAllowedDistanceMeters : 0,
            ) / 1000,
          ),
          configuredSeats,
          maxAllowedSeats,
        };

    payloadCapped += 1;
    resultsByAirportId.set(ap.id, {
      airportId: ap.id,
      status: 'payload_capped',
      distanceMeters,
      maxAllowedSeats,
      configuredSeats,
      limitingIssue: cappedIssue,
    });
    statusByAirportId.set(ap.id, 'payload_capped');
  }

  return {
    referenceBaseId: referenceBase.id,
    aircraftTypeId: aircraftType.id,
    payloadMode,
    configuredSeats,
    fullCabinRangeMeters,
    maxFuelRangeMeters,
    baseBlockingIssue,
    resultsByAirportId,
    statusByAirportId,
    counts: {
      feasibleFull,
      payloadCapped,
      incompatible,
      outOfRange,
    },
  };
}
