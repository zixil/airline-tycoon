import {
  MINUTES_PER_DAY,
  MINUTES_PER_WEEK,
  asAircraftTypeId,
  asBatchId,
  asCommandId,
  asRevisionId,
  asRotationId,
  asServiceId,
  asThroughServiceId,
  floorMod,
  hasRealAircraftPhysics,
  isAircraftHighPlateauUncertifiedForAirport,
  requiresWeeklyBaseMaintenanceWindow,
  shouldEmitCabinReconfiguration,
  type AircraftCabinConfig,
  type AircraftRef,
  type AircraftTypeFixture,
  type AirlineId,
  type CommandBatch,
  type CommandEnvelope,
  type PublicAirportView,
  type RotationTemplate,
  type RouteServiceView,
  type RouteThroughServiceView,
  type WorldClockMode,
  type WorldId,
} from '@airline-tycoon/shared';
import {
  checkBaseAirportAircraftCompatibility,
  evaluateLegDispatchTelemetry,
  findMaxLegalBoardedPassengers,
  type LegDispatchTelemetry,
} from './aircraftPhysicsUi.js';
import type {
  CustomDraftLeg,
  DayPatternKind,
  RotationWaveDraft,
  RouteLoopPattern,
  ScheduleHandoffIntent,
  ScheduleHandoffPair,
  ServiceDraftOverride,
  ThroughDraftOverride,
  TimeLockMode,
  WaveReferenceTimezone,
  WeekdayFlags,
} from '../state/useAppStore.js';

export const MIN_MAINTENANCE_WINDOW_MINUTES = 420;
export const MAX_THROUGH_DWELL_MINUTES = 180;
export const MAX_THROUGH_DETOUR_NUMERATOR = 25n;
export const MAX_THROUGH_DETOUR_DENOMINATOR = 10n;

const EARTH_RADIUS_METERS = 6_371_000;
const DEG_TO_RAD = Math.PI / 180;

export function estimateDistanceMeters(
  origin: Pick<PublicAirportView, 'latitudeMicrodeg' | 'longitudeMicrodeg'>,
  destination: Pick<PublicAirportView, 'latitudeMicrodeg' | 'longitudeMicrodeg'>,
): number {
  const lat1 = (origin.latitudeMicrodeg / 1_000_000) * DEG_TO_RAD;
  const lat2 = (destination.latitudeMicrodeg / 1_000_000) * DEG_TO_RAD;
  const dLat = lat2 - lat1;
  const dLon = ((destination.longitudeMicrodeg - origin.longitudeMicrodeg) / 1_000_000) * DEG_TO_RAD;
  const sinHalfLat = Math.sin(dLat / 2);
  const sinHalfLon = Math.sin(dLon / 2);
  const a = sinHalfLat * sinHalfLat + Math.cos(lat1) * Math.cos(lat2) * sinHalfLon * sinHalfLon;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
  return Math.max(1_000, Math.round(EARTH_RADIUS_METERS * c));
}

/** Matches GAME_DESIGN.md §6: ceil(distanceMeters * 60 / (cruiseKmh * 1000)) + 20. */
export function estimateBlockMinutes(distanceMeters: number, cruiseKmh: number): number {
  const safeCruise = Math.max(100, cruiseKmh);
  return Math.ceil((distanceMeters * 60) / (safeCruise * 1000)) + 20;
}

/** Matches GAME_DESIGN.md §5 provisional reference fare: $50 + $0.12/km. */
export function estimateReferenceFareCents(distanceMeters: number): number {
  return 5_000 + Math.round((distanceMeters / 1000) * 12);
}

export function resolveActiveDaysOfWeek(
  pattern: DayPatternKind,
  customDays: readonly boolean[],
): readonly number[] {
  if (pattern === 'daily') return [0, 1, 2, 3, 4, 5, 6];
  if (pattern === 'weekday') return [0, 1, 2, 3, 4];
  const days: number[] = [];
  for (let d = 0; d < 7; d += 1) {
    if (customDays[d]) days.push(d);
  }
  return days.length > 0 ? days : [0];
}

/**
 * Computes UTC `departureMinuteOfWeek` in [0, 10079] from either:
 * - Local departure lock at `origin` (`lockMode === 'departure'`), or
 * - Target local arrival lock at `destination` (`lockMode === 'arrival'`).
 */
export function computeUtcDepartureMinuteFromLock(params: {
  readonly localDayIndex: number; // 0=Mon..6=Sun at the locked airport
  readonly lockedLocalHour: number;
  readonly lockedLocalMinute: number;
  readonly lockMode: TimeLockMode;
  readonly originUtcOffsetMinutes: number;
  readonly destinationUtcOffsetMinutes: number;
  readonly blockMinutes: number;
}): number {
  const localMinuteOfWeek =
    params.localDayIndex * MINUTES_PER_DAY +
    params.lockedLocalHour * 60 +
    params.lockedLocalMinute;

  if (params.lockMode === 'departure') {
    return floorMod(localMinuteOfWeek - params.originUtcOffsetMinutes, MINUTES_PER_WEEK);
  }
  const utcArrivalMinuteOfWeek = floorMod(
    localMinuteOfWeek - params.destinationUtcOffsetMinutes,
    MINUTES_PER_WEEK,
  );
  return floorMod(utcArrivalMinuteOfWeek - params.blockMinutes, MINUTES_PER_WEEK);
}

export interface ExpandedRotationLeg {
  readonly legIndex: number;
  readonly legId: string;
  readonly originId: string;
  readonly destinationId: string;
  readonly dwellAfterArrivalMinutes: number;
  readonly pairKey: string;
}

export function makeAirportPairKey(originId: string, destinationId: string): string {
  return `${originId}->${destinationId}`;
}

/**
 * Expands an ordered 2..5 airport stop chain `[Base, A, B, ...]` into a closed-loop physical leg list:
 * - `out_and_back`: `Base -> A -> B -> A -> Base` (or `Base -> A -> Base` for 2 stops)
 * - `circular`: `Base -> A -> B -> Base` (for 2 stops, identical to `Base -> A -> Base`)
 */
export function expandStopChainToLegs(
  stopAirportIds: readonly string[],
  loopPattern: RouteLoopPattern,
  defaultDwellMinutes: number,
): readonly ExpandedRotationLeg[] {
  const stops = stopAirportIds.filter((id) => id.trim().length > 0);
  if (stops.length < 2) {
    return [];
  }

  const sequence: string[] = [...stops];
  if (loopPattern === 'out_and_back') {
    for (let i = stops.length - 2; i >= 0; i -= 1) {
      const stop = stops[i];
      if (stop !== undefined) {
        sequence.push(stop);
      }
    }
  } else {
    // circular / triangle loop closes directly from last stop back to stops[0]
    const first = stops[0];
    if (first !== undefined) {
      sequence.push(first);
    }
  }

  const legs: ExpandedRotationLeg[] = [];
  for (let i = 0; i + 1 < sequence.length; i += 1) {
    const originId = sequence[i];
    const destinationId = sequence[i + 1];
    if (!originId || !destinationId || originId === destinationId) continue;
    legs.push({
      legIndex: legs.length,
      legId: `L${String(legs.length + 1)}`,
      originId,
      destinationId,
      dwellAfterArrivalMinutes: defaultDwellMinutes,
      pairKey: makeAirportPairKey(originId, destinationId),
    });
  }
  return legs;
}

export function expandCustomLegs(
  customLegs: readonly CustomDraftLeg[],
  minTurnaroundMinutes: number,
): readonly ExpandedRotationLeg[] {
  const result: ExpandedRotationLeg[] = [];
  for (const leg of customLegs) {
    if (!leg.originId || !leg.destinationId || leg.originId === leg.destinationId) continue;
    result.push({
      legIndex: result.length,
      legId: `L${String(result.length + 1)}`,
      originId: leg.originId,
      destinationId: leg.destinationId,
      dwellAfterArrivalMinutes: Math.max(minTurnaroundMinutes, leg.dwellMinutes),
      pairKey: makeAirportPairKey(leg.originId, leg.destinationId),
    });
  }
  return result;
}

export type LegCompatibilityIssueKind =
  | 'HIGH_PLATEAU_UNCERTIFIED'
  | 'RANGE_EXCEEDED'
  | 'FUEL_CAPACITY_EXCEEDED'
  | 'RUNWAY_TOO_SHORT'
  | 'ZERO_SLOTS'
  | 'DISCONTINUOUS'
  | 'MZFW_EXCEEDED'
  | 'MLW_OR_DEST_RUNWAY'
  | 'MTOW_OR_ORIGIN_RUNWAY';

export interface LegCompatibilityIssue {
  readonly kind: LegCompatibilityIssueKind;
  readonly severity?: 'error' | 'warning';
  readonly airportCode?: string;
  readonly airportName?: string;
  readonly elevationMeters?: number;
  readonly runwayMeters?: number;
  readonly requiredRunwayMeters?: number | undefined;
  readonly effectiveWeightKg?: number | undefined;
  readonly plannedWeightKg?: number | undefined;
  readonly originCode?: string;
  readonly destinationCode?: string;
  readonly distanceKm?: number;
  readonly maxRangeKm?: number;
  readonly configuredSeats?: number;
  readonly maxAllowedSeats?: number;
  readonly mtowGoverningLimit?: 'structural' | 'origin_runway' | 'wat_climb' | null;
  readonly mlwGoverningLimit?: 'structural' | 'dest_runway' | null;
}

export function getCompatibilityIssuePriority(kind: LegCompatibilityIssueKind): number {
  switch (kind) {
    case 'HIGH_PLATEAU_UNCERTIFIED':
      return 0;
    case 'ZERO_SLOTS':
      return 1;
    case 'RUNWAY_TOO_SHORT':
      return 2;
    case 'FUEL_CAPACITY_EXCEEDED':
      return 3;
    case 'RANGE_EXCEEDED':
      return 4;
    case 'MTOW_OR_ORIGIN_RUNWAY':
      return 5;
    case 'MLW_OR_DEST_RUNWAY':
      return 6;
    case 'MZFW_EXCEEDED':
      return 7;
    case 'DISCONTINUOUS':
      return 8;
  }
}

export function pickHighestPriorityCompatibilityIssue(
  a: LegCompatibilityIssue | null,
  b: LegCompatibilityIssue | null,
): LegCompatibilityIssue | null {
  if (!a) return b;
  if (!b) return a;
  // Hard errors always outrank payload-capped warnings; within same severity, use explicit priority.
  const aHard = a.severity !== 'warning';
  const bHard = b.severity !== 'warning';
  if (aHard !== bHard) return aHard ? a : b;
  return getCompatibilityIssuePriority(a.kind) <= getCompatibilityIssuePriority(b.kind) ? a : b;
}

export interface ResolvedDraftService {
  readonly pairKey: string;
  readonly originId: string;
  readonly destinationId: string;
  readonly originIata: string;
  readonly destinationIata: string;
  readonly serviceId: string;
  readonly reusedExisting: boolean;
  readonly fareDollars: string;
  readonly fareCents: number;
  readonly referenceFareCents: number;
  readonly distanceMeters: number;
  readonly blockMinutes: number;
  /** `null` when uncapped; integer `>= 1` when a passenger boarding cap is active. */
  readonly maxBoardedPassengers: number | null;
  /** True when the reused persisted service had a cap that was explicitly cleared to `null`. */
  readonly clearsExistingCap: boolean;
  /** Populated when `hasRealAircraftPhysics(aircraftType)` is true; `null` for legacy aircraft. */
  readonly dispatchTelemetry: LegDispatchTelemetry | null;
  readonly issues: readonly LegCompatibilityIssue[];
}

export function validateLegPhysicalCompatibility(params: {
  readonly origin: PublicAirportView;
  readonly destination: PublicAirportView;
  readonly aircraftType: AircraftTypeFixture | null;
  readonly distanceMeters: number;
  readonly cabinConfig?: AircraftCabinConfig | undefined;
  readonly maxBoardedPassengers?: number | null | undefined;
}): {
  readonly issues: readonly LegCompatibilityIssue[];
  readonly dispatchTelemetry: LegDispatchTelemetry | null;
} {
  const issues: LegCompatibilityIssue[] = [];
  const { origin, destination, aircraftType, distanceMeters, cabinConfig, maxBoardedPassengers } =
    params;

  // 1. Highest priority: High-Plateau certification (>= 2,438 m) for real-physics aircraft
  if (aircraftType && hasRealAircraftPhysics(aircraftType)) {
    if (isAircraftHighPlateauUncertifiedForAirport(origin, aircraftType)) {
      issues.push({
        kind: 'HIGH_PLATEAU_UNCERTIFIED',
        severity: 'error',
        airportCode: origin.iataCode,
        airportName: origin.name,
        elevationMeters: origin.elevationMeters,
        originCode: origin.iataCode,
        destinationCode: destination.iataCode,
      });
    } else if (isAircraftHighPlateauUncertifiedForAirport(destination, aircraftType)) {
      issues.push({
        kind: 'HIGH_PLATEAU_UNCERTIFIED',
        severity: 'error',
        airportCode: destination.iataCode,
        airportName: destination.name,
        elevationMeters: destination.elevationMeters,
        originCode: origin.iataCode,
        destinationCode: destination.iataCode,
      });
    }
  }

  if (origin.movementsPerHour <= 0 || origin.runwayCount <= 0) {
    issues.push({
      kind: 'ZERO_SLOTS',
      severity: 'error',
      airportCode: origin.iataCode,
      airportName: origin.name,
      originCode: origin.iataCode,
      destinationCode: destination.iataCode,
    });
  }
  if (destination.movementsPerHour <= 0 || destination.runwayCount <= 0) {
    issues.push({
      kind: 'ZERO_SLOTS',
      severity: 'error',
      airportCode: destination.iataCode,
      airportName: destination.name,
      originCode: origin.iataCode,
      destinationCode: destination.iataCode,
    });
  }

  let dispatchTelemetry: LegDispatchTelemetry | null = null;
  if (aircraftType) {
    const distanceKm = Math.round(distanceMeters / 1000);
    if (hasRealAircraftPhysics(aircraftType)) {
      dispatchTelemetry = evaluateLegDispatchTelemetry({
        aircraftType,
        cabinConfig,
        maxBoardedPassengers,
        origin,
        destination,
        distanceMeters,
      });
      if (!dispatchTelemetry.feasible && dispatchTelemetry.bottleneck !== 'high_plateau_uncertified') {
        const autoCap = findMaxLegalBoardedPassengers({
          aircraftType,
          cabinConfig,
          origin,
          destination,
          distanceMeters,
        });
        const maxAllowedSeats = autoCap.feasible ? autoCap.maxPassengers : 0;
        const severity: 'error' | 'warning' =
          maxAllowedSeats > 0 && maxAllowedSeats < dispatchTelemetry.configuredSeats
            ? 'warning'
            : 'error';
        const maxRangeKm = Math.round(dispatchTelemetry.maxAllowedDistanceMeters / 1000);
        if (dispatchTelemetry.bottleneck === 'mzfw_exceeded') {
          issues.push({
            kind: 'MZFW_EXCEEDED',
            severity,
            originCode: origin.iataCode,
            destinationCode: destination.iataCode,
            configuredSeats: dispatchTelemetry.configuredSeats,
            maxAllowedSeats,
            effectiveWeightKg: aircraftType.maxZeroFuelWeightKg,
            plannedWeightKg: dispatchTelemetry.cabinStats.zeroFuelWeightKg,
          });
        } else if (dispatchTelemetry.bottleneck === 'mlw_or_dest_runway_exceeded') {
          issues.push({
            kind: 'MLW_OR_DEST_RUNWAY',
            severity,
            airportCode: destination.iataCode,
            airportName: destination.name,
            elevationMeters: destination.elevationMeters,
            runwayMeters: destination.longestRunwayMeters,
            requiredRunwayMeters: dispatchTelemetry.requiredRunway?.requiredLandingRunwayMeters,
            effectiveWeightKg: dispatchTelemetry.effectiveMlwKg ?? undefined,
            plannedWeightKg: dispatchTelemetry.fuelBurn?.landingWeightKg ?? undefined,
            originCode: origin.iataCode,
            destinationCode: destination.iataCode,
            configuredSeats: dispatchTelemetry.configuredSeats,
            maxAllowedSeats,
            mlwGoverningLimit: dispatchTelemetry.mlwGoverningLimit,
          });
        } else if (dispatchTelemetry.bottleneck === 'mtow_or_origin_runway_exceeded') {
          issues.push({
            kind: 'MTOW_OR_ORIGIN_RUNWAY',
            severity,
            airportCode: origin.iataCode,
            airportName: origin.name,
            elevationMeters: origin.elevationMeters,
            runwayMeters: origin.longestRunwayMeters,
            requiredRunwayMeters: dispatchTelemetry.requiredRunway?.requiredTakeoffRunwayMeters,
            effectiveWeightKg: dispatchTelemetry.effectiveMtowKg ?? undefined,
            plannedWeightKg: dispatchTelemetry.plannedTowKg ?? undefined,
            originCode: origin.iataCode,
            destinationCode: destination.iataCode,
            configuredSeats: dispatchTelemetry.configuredSeats,
            maxAllowedSeats,
            mtowGoverningLimit: dispatchTelemetry.mtowGoverningLimit,
          });
        } else if (dispatchTelemetry.bottleneck === 'range_exceeded') {
          const isFuelTankLimit =
            aircraftType.maxFuelRangeMeters !== undefined &&
            distanceMeters > aircraftType.maxFuelRangeMeters;
          issues.push({
            kind: isFuelTankLimit ? 'FUEL_CAPACITY_EXCEEDED' : 'RANGE_EXCEEDED',
            severity,
            originCode: origin.iataCode,
            destinationCode: destination.iataCode,
            distanceKm,
            maxRangeKm,
            configuredSeats: dispatchTelemetry.configuredSeats,
            maxAllowedSeats,
          });
        }
      }
    } else {
      if (distanceMeters > aircraftType.rangeMeters) {
        issues.push({
          kind: 'RANGE_EXCEEDED',
          severity: 'error',
          originCode: origin.iataCode,
          destinationCode: destination.iataCode,
          distanceKm,
          maxRangeKm: Math.round(aircraftType.rangeMeters / 1000),
        });
      }
      if (origin.longestRunwayMeters < aircraftType.minRunwayLengthMeters) {
        issues.push({
          kind: 'RUNWAY_TOO_SHORT',
          severity: 'error',
          airportCode: origin.iataCode,
          airportName: origin.name,
          runwayMeters: origin.longestRunwayMeters,
          requiredRunwayMeters: aircraftType.minRunwayLengthMeters,
          originCode: origin.iataCode,
          destinationCode: destination.iataCode,
        });
      }
      if (destination.longestRunwayMeters < aircraftType.minRunwayLengthMeters) {
        issues.push({
          kind: 'RUNWAY_TOO_SHORT',
          severity: 'error',
          airportCode: destination.iataCode,
          airportName: destination.name,
          runwayMeters: destination.longestRunwayMeters,
          requiredRunwayMeters: aircraftType.minRunwayLengthMeters,
          originCode: origin.iataCode,
          destinationCode: destination.iataCode,
        });
      }
    }
  }
  return { issues, dispatchTelemetry };
}

/**
 * Deduplicates every physical leg in `legs` into unique directed `(originId, destinationId)` services,
 * reusing an existing active owned service if present or auto-generating `SVC_<ORIG>_<DEST>` + reference fare.
 */
export function derivePhysicalServicesForLegs(params: {
  readonly legs: readonly ExpandedRotationLeg[];
  readonly existingOwnServices: readonly RouteServiceView[];
  readonly airportById: ReadonlyMap<string, PublicAirportView>;
  readonly aircraftType: AircraftTypeFixture | null;
  readonly aircraftCabinConfig?: AircraftCabinConfig | undefined;
  readonly overrides: Readonly<Record<string, ServiceDraftOverride>>;
}): readonly ResolvedDraftService[] {
  const existingByPair = new Map<string, RouteServiceView>();
  for (const svc of params.existingOwnServices) {
    if (svc.lifecycle !== 'active') continue;
    const key = makeAirportPairKey(svc.originId, svc.destinationId);
    if (!existingByPair.has(key)) {
      existingByPair.set(key, svc);
    }
  }

  const seenPairs = new Set<string>();
  const resolved: ResolvedDraftService[] = [];

  for (const leg of params.legs) {
    if (seenPairs.has(leg.pairKey)) continue;
    seenPairs.add(leg.pairKey);

    const origin = params.airportById.get(leg.originId);
    const dest = params.airportById.get(leg.destinationId);
    if (!origin || !dest) continue;

    const dist = estimateDistanceMeters(origin, dest);
    const block = estimateBlockMinutes(dist, params.aircraftType?.cruiseKmh ?? 820);
    const refFareCents = estimateReferenceFareCents(dist);
    const existing = existingByPair.get(leg.pairKey);
    const override = params.overrides[leg.pairKey];

    const defaultServiceId = existing
      ? existing.id
      : `SVC_${origin.iataCode}_${dest.iataCode}`;
    const defaultFareDollars = existing
      ? String(Math.max(1, Math.round(Number(existing.fareCents) / 100)))
      : String(Math.max(10, Math.round(refFareCents / 100)));

    const serviceId =
      override?.serviceId !== undefined && override.serviceId.trim().length > 0
        ? override.serviceId.trim()
        : defaultServiceId;
    const fareDollars =
      override?.fareDollars !== undefined && override.fareDollars.trim().length > 0
        ? override.fareDollars
        : defaultFareDollars;
    const parsedFare = Number(fareDollars);
    const fareCents =
      Number.isFinite(parsedFare) && parsedFare > 0
        ? Math.round(parsedFare * 100)
        : refFareCents;

    const existingCap = existing?.maxBoardedPassengers ?? null;
    const maxBoardedPassengers =
      override?.maxBoardedPassengers !== undefined
        ? override.maxBoardedPassengers
        : existingCap;
    const clearsExistingCap = existingCap !== null && maxBoardedPassengers === null;

    const { issues, dispatchTelemetry } = validateLegPhysicalCompatibility({
      origin,
      destination: dest,
      aircraftType: params.aircraftType,
      distanceMeters: dist,
      cabinConfig: params.aircraftCabinConfig,
      maxBoardedPassengers,
    });

    resolved.push({
      pairKey: leg.pairKey,
      originId: origin.id,
      destinationId: dest.id,
      originIata: origin.iataCode,
      destinationIata: dest.iataCode,
      serviceId,
      reusedExisting: Boolean(existing && serviceId === existing.id),
      fareDollars,
      fareCents,
      referenceFareCents: refFareCents,
      distanceMeters: dist,
      blockMinutes: block,
      maxBoardedPassengers,
      clearsExistingCap,
      dispatchTelemetry,
      issues,
    });
  }

  return resolved;
}

export interface ResolvedDraftThroughOffer {
  readonly chainKey: string;
  readonly throughServiceId: string;
  readonly reusedExisting: boolean;
  readonly originId: string;
  readonly destinationId: string;
  readonly originIata: string;
  readonly destinationIata: string;
  readonly viaIatas: readonly string[];
  readonly legServiceIds: readonly string[];
  readonly fareDollars: string;
  readonly fareCents: number;
  readonly referenceFareCents: number;
  readonly totalPathMeters: number;
  readonly directMeters: number;
  readonly detourRatio: number;
  readonly detourValid: boolean;
  readonly dwellExceedsMax: boolean;
  readonly enabled: boolean;
}

/**
 * Enumerates every contiguous 2+ leg sub-sequence along `legs` with zero repeated airports
 * (matching `packages/simulation` `applyUpsertThroughService`), checking detour ratio <= 2.5x
 * and intermediate dwell <= 180 minutes, and initializing each offer to its direct OD reference fare.
 */
export function deriveThroughOffersForLegs(params: {
  readonly legs: readonly ExpandedRotationLeg[];
  readonly resolvedServices: readonly ResolvedDraftService[];
  readonly existingThroughServices: readonly RouteThroughServiceView[];
  readonly airportById: ReadonlyMap<string, PublicAirportView>;
  readonly overrides: Readonly<Record<string, ThroughDraftOverride>>;
}): readonly ResolvedDraftThroughOffer[] {
  const serviceByPair = new Map<string, ResolvedDraftService>();
  for (const svc of params.resolvedServices) {
    serviceByPair.set(svc.pairKey, svc);
  }

  const existingByLegChain = new Map<string, RouteThroughServiceView>();
  for (const ts of params.existingThroughServices) {
    if (ts.lifecycle !== 'active') continue;
    existingByLegChain.set(ts.legServiceIds.join('|'), ts);
  }

  const seenChainKeys = new Set<string>();
  const offers: ResolvedDraftThroughOffer[] = [];

  for (let start = 0; start < params.legs.length; start += 1) {
    const firstLeg = params.legs[start];
    if (!firstLeg) continue;
    const visited = new Set<string>([firstLeg.originId, firstLeg.destinationId]);
    const airportsSeq: string[] = [firstLeg.originId, firstLeg.destinationId];
    const legSeq: ExpandedRotationLeg[] = [firstLeg];

    for (let end = start + 1; end < params.legs.length; end += 1) {
      const nextLeg = params.legs[end];
      const prevLeg = legSeq[legSeq.length - 1];
      if (!nextLeg || !prevLeg) break;
      // Must be airport-contiguous
      if (prevLeg.destinationId !== nextLeg.originId) break;
      // Zero repeated airports in a through-service
      if (visited.has(nextLeg.destinationId)) break;

      visited.add(nextLeg.destinationId);
      airportsSeq.push(nextLeg.destinationId);
      legSeq.push(nextLeg);

      const chainKey = airportsSeq.join('->');
      if (seenChainKeys.has(chainKey)) continue;
      seenChainKeys.add(chainKey);

      const legServices: ResolvedDraftService[] = [];
      let allResolved = true;
      for (const l of legSeq) {
        const s = serviceByPair.get(l.pairKey);
        if (!s) {
          allResolved = false;
          break;
        }
        legServices.push(s);
      }
      if (!allResolved || legServices.length < 2) continue;

      const origAirport = params.airportById.get(airportsSeq[0] ?? '');
      const destAirport = params.airportById.get(airportsSeq[airportsSeq.length - 1] ?? '');
      if (!origAirport || !destAirport) continue;

      const viaIatas: string[] = [];
      for (let k = 1; k + 1 < airportsSeq.length; k += 1) {
        const via = params.airportById.get(airportsSeq[k] ?? '');
        viaIatas.push(via?.iataCode ?? airportsSeq[k] ?? '');
      }

      const legServiceIds = legServices.map((s) => s.serviceId);
      const totalPathMeters = legServices.reduce((acc, s) => acc + s.distanceMeters, 0);
      const directMeters = estimateDistanceMeters(origAirport, destAirport);
      const detourValid =
        BigInt(totalPathMeters) * MAX_THROUGH_DETOUR_DENOMINATOR <=
        BigInt(directMeters) * MAX_THROUGH_DETOUR_NUMERATOR;
      const detourRatio = directMeters > 0 ? totalPathMeters / directMeters : 99;

      // Intermediate dwell is the dwell after arrival of legs 0..(len-2)
      const dwellExceedsMax = legSeq
        .slice(0, -1)
        .some((l) => l.dwellAfterArrivalMinutes > MAX_THROUGH_DWELL_MINUTES);

      const refFareCents = estimateReferenceFareCents(directMeters);
      const existing = existingByLegChain.get(legServiceIds.join('|'));
      const override = params.overrides[chainKey];

      const defaultThroughId = existing
        ? existing.id
        : `THRU_${origAirport.iataCode}_${viaIatas.join('_')}_${destAirport.iataCode}`;
      const defaultFareDollars = existing
        ? String(Math.max(1, Math.round(Number(existing.fareCents) / 100)))
        : String(Math.max(10, Math.round(refFareCents / 100)));

      const throughServiceId =
        override?.throughServiceId !== undefined && override.throughServiceId.trim().length > 0
          ? override.throughServiceId.trim()
          : defaultThroughId;
      const fareDollars =
        override?.fareDollars !== undefined && override.fareDollars.trim().length > 0
          ? override.fareDollars
          : defaultFareDollars;
      const parsedFare = Number(fareDollars);
      const fareCents =
        Number.isFinite(parsedFare) && parsedFare > 0
          ? Math.round(parsedFare * 100)
          : refFareCents;

      const enabled =
        override?.enabled !== undefined ? override.enabled && detourValid : detourValid;

      offers.push({
        chainKey,
        throughServiceId,
        reusedExisting: Boolean(existing && throughServiceId === existing.id),
        originId: origAirport.id,
        destinationId: destAirport.id,
        originIata: origAirport.iataCode,
        destinationIata: destAirport.iataCode,
        viaIatas,
        legServiceIds,
        fareDollars,
        fareCents,
        referenceFareCents: refFareCents,
        totalPathMeters,
        directMeters,
        detourRatio,
        detourValid,
        dwellExceedsMax,
        enabled,
      });
    }
  }

  return offers;
}

/**
 * Builds circular multi-leg RotationTemplates for the selected day pattern and local time lock.
 * When `lockMode === 'arrival'`, locks the arrival of Leg 1 at `legs[0].destinationId`.
 */
export function buildMultiLegRotations(params: {
  readonly aircraftRef: AircraftRef;
  readonly legs: readonly ExpandedRotationLeg[];
  readonly serviceIdByPair: ReadonlyMap<string, string>;
  readonly daysOfWeek: readonly number[];
  readonly lockedLocalHour: number;
  readonly lockedLocalMinute: number;
  readonly lockMode: TimeLockMode;
  readonly firstLegOriginUtcOffsetMinutes: number;
  readonly firstLegDestUtcOffsetMinutes: number;
  readonly firstLegBlockMinutes: number;
  readonly rotationPrefix?: string;
}): readonly RotationTemplate[] {
  if (params.legs.length === 0) return [];
  const prefix = params.rotationPrefix ?? 'ROT';
  const seenUtcStarts = new Set<number>();
  const rotations: RotationTemplate[] = [];

  for (const day of params.daysOfWeek) {
    const depUtc = computeUtcDepartureMinuteFromLock({
      localDayIndex: day,
      lockedLocalHour: params.lockedLocalHour,
      lockedLocalMinute: params.lockedLocalMinute,
      lockMode: params.lockMode,
      originUtcOffsetMinutes: params.firstLegOriginUtcOffsetMinutes,
      destinationUtcOffsetMinutes: params.firstLegDestUtcOffsetMinutes,
      blockMinutes: params.firstLegBlockMinutes,
    });
    if (seenUtcStarts.has(depUtc)) continue;
    seenUtcStarts.add(depUtc);

    rotations.push({
      rotationId: asRotationId(`${prefix}_D${String(day + 1)}`),
      aircraft: params.aircraftRef,
      departureMinuteOfWeek: depUtc,
      legs: params.legs.map((leg) => ({
        legId: leg.legId,
        serviceId: asServiceId(params.serviceIdByPair.get(leg.pairKey) ?? leg.pairKey),
        dwellAfterArrivalMinutes: leg.dwellAfterArrivalMinutes,
      })),
    });
  }

  return rotations.sort((a, b) => a.departureMinuteOfWeek - b.departureMinuteOfWeek);
}

/**
 * Backwards-compatible wrapper for 2-leg out-and-back schedules.
 */
export function buildRoundTripRotations(params: {
  readonly aircraftRef: AircraftRef;
  readonly outboundServiceId: string;
  readonly returnServiceId: string;
  readonly daysOfWeek: readonly number[];
  readonly lockedLocalHour: number;
  readonly lockedLocalMinute: number;
  readonly lockMode: TimeLockMode;
  readonly originUtcOffsetMinutes: number;
  readonly destinationUtcOffsetMinutes: number;
  readonly blockMinutes: number;
  readonly dwellMinutes: number;
  readonly rotationPrefix?: string;
}): readonly RotationTemplate[] {
  const legs: ExpandedRotationLeg[] = [
    {
      legIndex: 0,
      legId: 'L1',
      originId: 'O',
      destinationId: 'D',
      dwellAfterArrivalMinutes: params.dwellMinutes,
      pairKey: 'O->D',
    },
    {
      legIndex: 1,
      legId: 'L2',
      originId: 'D',
      destinationId: 'O',
      dwellAfterArrivalMinutes: params.dwellMinutes,
      pairKey: 'D->O',
    },
  ];
  return buildMultiLegRotations({
    aircraftRef: params.aircraftRef,
    legs,
    serviceIdByPair: new Map([
      ['O->D', params.outboundServiceId],
      ['D->O', params.returnServiceId],
    ]),
    daysOfWeek: params.daysOfWeek,
    lockedLocalHour: params.lockedLocalHour,
    lockedLocalMinute: params.lockedLocalMinute,
    lockMode: params.lockMode,
    firstLegOriginUtcOffsetMinutes: params.originUtcOffsetMinutes,
    firstLegDestUtcOffsetMinutes: params.destinationUtcOffsetMinutes,
    firstLegBlockMinutes: params.blockMinutes,
    ...(params.rotationPrefix !== undefined ? { rotationPrefix: params.rotationPrefix } : {}),
  });
}

/**
 * Compiles one atomic `CommandBatch` in authoritative order:
 * `[EstablishBase?] -> [BuyAircraft?] -> [ReconfigureAircraftCabin? iff shouldEmitCabinReconfiguration] -> UpsertService[] -> enabled UpsertThroughService[] -> SetAircraftSchedule`.
 */
export function compileAtomicMultiStopBatch(params: {
  readonly batchTag: string;
  readonly worldId: WorldId;
  readonly airlineId: AirlineId;
  readonly expectedVersion: number;
  readonly aircraftRef: AircraftRef;
  readonly establishBaseAirportId?: string;
  readonly buyAircraft?: {
    readonly ref: string;
    readonly typeId: string;
    readonly baseId: string;
    readonly aircraftType?: AircraftTypeFixture | null;
    readonly cabinConfig?: AircraftCabinConfig | null;
  };
  readonly resolvedServices: readonly ResolvedDraftService[];
  readonly throughOffers: readonly ResolvedDraftThroughOffer[];
  readonly rotations: readonly RotationTemplate[];
  readonly effectiveFromMinute: number;
}): CommandBatch {
  const commands: CommandEnvelope[] = [];

  if (params.establishBaseAirportId) {
    commands.push({
      id: asCommandId(`cmd-${params.batchTag}-base`),
      worldId: params.worldId,
      airlineId: params.airlineId,
      expectedVersion: params.expectedVersion,
      command: {
        kind: 'EstablishBase',
        airportId: params.establishBaseAirportId as PublicAirportView['id'],
      },
    });
  }

  if (params.buyAircraft) {
    commands.push({
      id: asCommandId(`cmd-${params.batchTag}-buy`),
      worldId: params.worldId,
      airlineId: params.airlineId,
      expectedVersion: params.expectedVersion,
      command: {
        kind: 'BuyAircraft',
        ref: params.buyAircraft.ref,
        typeId: asAircraftTypeId(params.buyAircraft.typeId),
        baseId: params.buyAircraft.baseId as PublicAirportView['id'],
      },
    });

    if (
      params.buyAircraft.aircraftType &&
      params.buyAircraft.cabinConfig &&
      shouldEmitCabinReconfiguration(
        params.buyAircraft.aircraftType,
        params.buyAircraft.cabinConfig,
        undefined,
      )
    ) {
      commands.push({
        id: asCommandId(`cmd-${params.batchTag}-cabin`),
        worldId: params.worldId,
        airlineId: params.airlineId,
        expectedVersion: params.expectedVersion,
        command: {
          kind: 'ReconfigureAircraftCabin',
          aircraft: { batchRef: params.buyAircraft.ref },
          cabinConfig: params.buyAircraft.cabinConfig,
        },
      });
    }
  }

  for (let i = 0; i < params.resolvedServices.length; i += 1) {
    const svc = params.resolvedServices[i];
    if (!svc) continue;
    commands.push({
      id: asCommandId(`cmd-${params.batchTag}-svc-${String(i + 1)}`),
      worldId: params.worldId,
      airlineId: params.airlineId,
      expectedVersion: params.expectedVersion,
      command: {
        kind: 'UpsertService',
        serviceId: asServiceId(svc.serviceId),
        originId: svc.originId as PublicAirportView['id'],
        destinationId: svc.destinationId as PublicAirportView['id'],
        fareCents: svc.fareCents,
        ...(svc.maxBoardedPassengers !== null
          ? { maxBoardedPassengers: svc.maxBoardedPassengers }
          : svc.clearsExistingCap
            ? { maxBoardedPassengers: null }
            : {}),
      },
    });
  }

  const enabledThrough = params.throughOffers.filter((o) => o.enabled && o.detourValid);
  for (let i = 0; i < enabledThrough.length; i += 1) {
    const offer = enabledThrough[i];
    if (!offer) continue;
    commands.push({
      id: asCommandId(`cmd-${params.batchTag}-thru-${String(i + 1)}`),
      worldId: params.worldId,
      airlineId: params.airlineId,
      expectedVersion: params.expectedVersion,
      command: {
        kind: 'UpsertThroughService',
        throughServiceId: asThroughServiceId(offer.throughServiceId),
        legServiceIds: offer.legServiceIds.map((id) => asServiceId(id)),
        fareCents: offer.fareCents,
      },
    });
  }

  commands.push({
    id: asCommandId(`cmd-${params.batchTag}-sched`),
    worldId: params.worldId,
    airlineId: params.airlineId,
    expectedVersion: params.expectedVersion,
    command: {
      kind: 'SetAircraftSchedule',
      aircraft: params.aircraftRef,
      revision: {
        revisionId: asRevisionId(`rev-${params.batchTag}`),
        effectiveFromMinute: params.effectiveFromMinute,
        rotations: [...params.rotations],
      },
    },
  });

  return {
    id: asBatchId(`batch-${params.batchTag}`),
    commands,
  };
}

export type GanttBarKind = 'leg' | 'turnaround' | 'maintenance' | 'idle' | 'frozen' | 'pending';
export type GanttBarSource = 'draft' | 'planned' | 'frozen' | 'pending';
export type GanttLockReason = 'in_flight' | 'booked' | 'dispatch_freeze';

export interface GanttBarSegment {
  readonly id: string;
  readonly rotationId: string;
  readonly waveId?: string;
  readonly isActiveWave?: boolean;
  readonly dayIndex: number; // 0=Mon..6=Sun in active display timezone
  readonly startMinOfDay: number; // 0..1440
  readonly endMinOfDay: number; // 0..1440
  readonly startWeekMin: number; // 0..10080 in active display timezone
  readonly endWeekMin: number; // 0..10080 in active display timezone
  readonly kind: GanttBarKind;
  readonly source: GanttBarSource;
  readonly label: string;
  readonly wrapsWeekBoundary: boolean;
  readonly legId?: string;
  readonly serviceId?: string;
  readonly isThroughGroup?: boolean;
  readonly blockMinutes?: number;
  readonly dwellMinutes?: number;
  readonly utcStartWeekMin?: number;
  readonly utcEndWeekMin?: number;
  readonly lockReason?: GanttLockReason;
  readonly reservedSeats?: number;
  readonly absoluteDepartureMinute?: number;
  readonly absoluteArrivalMinute?: number;
  readonly isInFlight?: boolean;
  readonly isLockedTurnaround?: boolean;
}

export interface ContinuousGanttSegment {
  readonly id: string;
  readonly rotationId: string;
  readonly waveId?: string;
  readonly isActiveWave?: boolean;
  readonly startWeekMin: number; // 0..10080 in active display timezone
  readonly endWeekMin: number; // 0..10080 in active display timezone
  readonly kind: GanttBarKind;
  readonly source: GanttBarSource;
  readonly label: string;
  readonly wrapsWeekBoundary: boolean;
  readonly legId?: string;
  readonly serviceId?: string;
  readonly isThroughGroup?: boolean;
  readonly blockMinutes?: number;
  readonly dwellMinutes?: number;
  readonly utcStartWeekMin?: number;
  readonly utcEndWeekMin?: number;
  readonly lockReason?: GanttLockReason;
  readonly reservedSeats?: number;
  readonly absoluteDepartureMinute?: number;
  readonly absoluteArrivalMinute?: number;
  readonly isInFlight?: boolean;
  readonly isLockedTurnaround?: boolean;
}

export interface GanttFrozenOccurrenceInput {
  readonly id: string;
  readonly rotationId: string;
  readonly serviceId: string;
  readonly departureMinute: number;
  readonly arrivalMinute: number;
  readonly label?: string;
  readonly reservedSeats?: number;
  readonly dwellAfterArrivalMinutes?: number;
  readonly isInFlight?: boolean;
}

export interface GanttFreezeHorizonSegment {
  readonly dayIndex: number; // 0..6 in active display timezone
  readonly startMinOfDay: number; // 0..1440
  readonly endMinOfDay: number; // 0..1440
  readonly startWeekMin: number; // 0..10080 in active display timezone
  readonly endWeekMin: number; // 0..10080 in active display timezone
}

export interface GanttFreezeHorizon {
  readonly startAbsoluteMinute: number;
  readonly endAbsoluteMinute: number;
  readonly nowWeekMinDisplay: number;
  readonly nowDayIndex: number;
  readonly nowMinOfDay: number;
  readonly cutoffWeekMinDisplay: number;
  readonly cutoffDayIndex: number;
  readonly cutoffMinOfDay: number;
  readonly dayBands: readonly GanttFreezeHorizonSegment[];
  readonly continuousBands: readonly {
    readonly startWeekMin: number;
    readonly endWeekMin: number;
  }[];
}

export interface GanttLayoutResult {
  readonly bars: readonly GanttBarSegment[];
  readonly continuousBars: readonly ContinuousGanttSegment[];
  readonly displayOffsetMinutes: number;
  readonly maxBaseMaintenanceGapMinutes: number;
  readonly maintenanceReserveMinutes: number;
  readonly meetsMaintenanceRequirement: boolean;
  readonly hasOverlap: boolean;
  readonly totalBlockMinutes: number;
  readonly totalTurnaroundMinutes: number;
  readonly utilizationBps: number;
  readonly freezeHorizon: GanttFreezeHorizon | null;
}

export interface NudgedLocalTime {
  readonly hour: number;
  readonly minute: number;
  readonly dayShift: -1 | 0 | 1;
}

/**
 * Pure draft-only local time nudge helper (`-60`, `-15`, `+15`, `+60` minutes).
 * Wraps cleanly across 00:00..23:59 without mutating authoritative state.
 */
export function nudgeLocalTime(
  hour: number,
  minute: number,
  deltaMinutes: number,
): NudgedLocalTime {
  const safeHour = Math.max(0, Math.min(23, Math.trunc(hour)));
  const safeMinute = Math.max(0, Math.min(59, Math.trunc(minute)));
  const raw = safeHour * 60 + safeMinute + Math.trunc(deltaMinutes);
  const dayShift: -1 | 0 | 1 = raw < 0 ? -1 : raw >= MINUTES_PER_DAY ? 1 : 0;
  const wrapped = floorMod(raw, MINUTES_PER_DAY);
  return {
    hour: Math.floor(wrapped / 60),
    minute: wrapped % 60,
    dayShift,
  };
}

export interface AircraftScheduledUtilization {
  readonly blockMinutes: number;
  readonly turnaroundMinutes: number;
  readonly totalOccupiedMinutes: number;
  readonly utilizationBps: number;
}

/**
 * Computes weekly scheduled aircraft utilization (block + turnaround minutes out of 10,080m week).
 */
export function computeAircraftScheduledUtilization(params: {
  readonly rotations: readonly RotationTemplate[];
  readonly blockMinutesByServiceId: ReadonlyMap<string, number>;
  readonly fallbackBlockMinutes: number;
  readonly minTurnaroundMinutes: number;
}): AircraftScheduledUtilization {
  let blockMinutes = 0;
  let turnaroundMinutes = 0;
  for (const rot of params.rotations) {
    for (const leg of rot.legs) {
      const blk =
        (params.blockMinutesByServiceId.get(leg.serviceId) ?? params.fallbackBlockMinutes) +
        (leg.extraFlightMinutes ?? 0);
      const dwell = Math.max(params.minTurnaroundMinutes, leg.dwellAfterArrivalMinutes);
      blockMinutes += blk;
      turnaroundMinutes += dwell;
    }
  }
  const totalOccupiedMinutes = Math.min(MINUTES_PER_WEEK, blockMinutes + turnaroundMinutes);
  const utilizationBps = Math.min(
    10_000,
    Math.round((totalOccupiedMinutes * 10_000) / MINUTES_PER_WEEK),
  );
  return {
    blockMinutes,
    turnaroundMinutes,
    totalOccupiedMinutes,
    utilizationBps,
  };
}

interface RingInterval {
  readonly start: number;
  readonly end: number;
}

function splitWrappedInterval(start: number, end: number): readonly RingInterval[] {
  const duration = end - start;
  if (duration <= 0) {
    return [];
  }
  if (duration >= MINUTES_PER_WEEK) {
    return [{ start: 0, end: MINUTES_PER_WEEK }];
  }
  const normStart = floorMod(start, MINUTES_PER_WEEK);
  const normEnd = normStart + duration;
  if (normEnd <= MINUTES_PER_WEEK) {
    return [{ start: normStart, end: normEnd }];
  }
  return [
    { start: normStart, end: MINUTES_PER_WEEK },
    { start: 0, end: normEnd - MINUTES_PER_WEEK },
  ];
}

function splitIntoDisplaySegments(params: {
  readonly idPrefix: string;
  readonly rotationId: string;
  readonly waveId?: string;
  readonly isActiveWave?: boolean;
  readonly startWeekMin: number;
  readonly endWeekMin: number;
  readonly displayOffsetMinutes: number;
  readonly kind: GanttBarKind;
  readonly source: GanttBarSource;
  readonly label: string;
  readonly legId?: string;
  readonly serviceId?: string;
  readonly isThroughGroup?: boolean;
  readonly blockMinutes?: number;
  readonly dwellMinutes?: number;
  readonly lockReason?: GanttLockReason;
  readonly reservedSeats?: number;
  readonly absoluteDepartureMinute?: number;
  readonly absoluteArrivalMinute?: number;
  readonly isInFlight?: boolean;
  readonly isLockedTurnaround?: boolean;
}): {
  readonly dayBars: readonly GanttBarSegment[];
  readonly continuousBars: readonly ContinuousGanttSegment[];
} {
  const dayBars: GanttBarSegment[] = [];
  const continuousBars: ContinuousGanttSegment[] = [];
  const duration = params.endWeekMin - params.startWeekMin;
  if (duration <= 0) {
    return { dayBars, continuousBars };
  }
  const shiftedStart = floorMod(params.startWeekMin + params.displayOffsetMinutes, MINUTES_PER_WEEK);
  const shiftedEnd = shiftedStart + duration;
  const wrapsDisplayWeek = shiftedEnd > MINUTES_PER_WEEK;
  const wrapped = splitWrappedInterval(shiftedStart, shiftedEnd);
  let dayPartIdx = 0;

  const extraMeta = {
    ...(params.waveId !== undefined ? { waveId: params.waveId } : {}),
    ...(params.isActiveWave !== undefined ? { isActiveWave: params.isActiveWave } : {}),
    ...(params.legId !== undefined ? { legId: params.legId } : {}),
    ...(params.serviceId !== undefined ? { serviceId: params.serviceId } : {}),
    ...(params.isThroughGroup !== undefined ? { isThroughGroup: params.isThroughGroup } : {}),
    ...(params.blockMinutes !== undefined ? { blockMinutes: params.blockMinutes } : {}),
    ...(params.dwellMinutes !== undefined ? { dwellMinutes: params.dwellMinutes } : {}),
    ...(params.lockReason !== undefined ? { lockReason: params.lockReason } : {}),
    ...(params.reservedSeats !== undefined ? { reservedSeats: params.reservedSeats } : {}),
    ...(params.absoluteDepartureMinute !== undefined
      ? { absoluteDepartureMinute: params.absoluteDepartureMinute }
      : {}),
    ...(params.absoluteArrivalMinute !== undefined
      ? { absoluteArrivalMinute: params.absoluteArrivalMinute }
      : {}),
    ...(params.isInFlight !== undefined ? { isInFlight: params.isInFlight } : {}),
    ...(params.isLockedTurnaround !== undefined
      ? { isLockedTurnaround: params.isLockedTurnaround }
      : {}),
    utcStartWeekMin: floorMod(params.startWeekMin, MINUTES_PER_WEEK),
    utcEndWeekMin: floorMod(params.endWeekMin, MINUTES_PER_WEEK),
  };

  for (let cIdx = 0; cIdx < wrapped.length; cIdx += 1) {
    const seg = wrapped[cIdx];
    if (!seg) continue;
    continuousBars.push({
      id: `${params.idPrefix}-c${String(cIdx)}`,
      rotationId: params.rotationId,
      startWeekMin: seg.start,
      endWeekMin: seg.end,
      kind: params.kind,
      source: params.source,
      label: params.label,
      wrapsWeekBoundary: wrapsDisplayWeek,
      ...extraMeta,
    });

    let cursor = seg.start;
    while (cursor < seg.end) {
      const dayIndex = Math.floor(cursor / MINUTES_PER_DAY);
      const dayEnd = (dayIndex + 1) * MINUTES_PER_DAY;
      const sliceEnd = Math.min(seg.end, dayEnd);
      dayBars.push({
        id: `${params.idPrefix}-${String(dayPartIdx)}`,
        rotationId: params.rotationId,
        dayIndex,
        startMinOfDay: cursor - dayIndex * MINUTES_PER_DAY,
        endMinOfDay: sliceEnd - dayIndex * MINUTES_PER_DAY,
        startWeekMin: cursor,
        endWeekMin: sliceEnd,
        kind: params.kind,
        source: params.source,
        label: params.label,
        wrapsWeekBoundary: wrapsDisplayWeek,
        ...extraMeta,
      });
      dayPartIdx += 1;
      cursor = sliceEnd;
    }
  }
  return { dayBars, continuousBars };
}

/**
 * Computes weekly 10,080-minute Gantt bars (handling midnight and Sun->Mon wrap splits,
 * fixed single-timezone display offset, continuous weekly bars, base maintenance & idle windows,
 * frozen commitments, and pending/planned overlays), overlap checks, and contiguous base
 * maintenance gap compliance (>= 420 minutes).
 */
export function computeGanttLayout(params: {
  readonly rotations: readonly RotationTemplate[];
  readonly blockMinutesByServiceId: ReadonlyMap<string, number>;
  readonly labelByServiceId: ReadonlyMap<string, string>;
  readonly fallbackBlockMinutes: number;
  readonly minTurnaroundMinutes: number;
  readonly maintenanceBaseId?: string;
  readonly destinationByServiceId?: ReadonlyMap<string, string>;
  readonly displayOffsetMinutes?: number;
  readonly throughLegServiceIds?: ReadonlySet<string>;
  readonly isPlanned?: boolean;
  readonly frozenOccurrences?: readonly GanttFrozenOccurrenceInput[];
  readonly pendingRotations?: readonly RotationTemplate[];
  readonly waveIdByRotationId?: ReadonlyMap<string, string>;
  readonly activeWaveId?: string;
  readonly currentSimMinute?: number;
  readonly earliestUnfrozenTransitionMinute?: number | null;
  readonly groundOccupancyUntilMinute?: number;
  readonly clockMode?: WorldClockMode;
}): GanttLayoutResult {
  const displayOffset = params.displayOffsetMinutes ?? 0;
  const requireBaseMaintenance = requiresWeeklyBaseMaintenanceWindow(params.clockMode);
  const primarySource: GanttBarSource = params.isPlanned ? 'planned' : 'draft';
  const bars: GanttBarSegment[] = [];
  const continuousBars: ContinuousGanttSegment[] = [];
  const occupiedIntervals: RingInterval[] = [];
  const rotationSpans: {
    readonly start: number;
    readonly end: number;
    readonly endAirportId: string | undefined;
    readonly finalExcessDwell: number;
  }[] = [];
  let maxIntermediateBaseIdle = 0;
  let totalBlockMinutes = 0;
  let totalTurnaroundMinutes = 0;

  const pushSegments = (segs: {
    readonly dayBars: readonly GanttBarSegment[];
    readonly continuousBars: readonly ContinuousGanttSegment[];
  }) => {
    bars.push(...segs.dayBars);
    continuousBars.push(...segs.continuousBars);
  };

  for (const rot of params.rotations) {
    const waveId = params.waveIdByRotationId?.get(rot.rotationId);
    const isActiveWave =
      params.activeWaveId !== undefined && waveId !== undefined
        ? waveId === params.activeWaveId
        : undefined;
    let cursor = rot.departureMinuteOfWeek;
    let lastDestAirportId: string | undefined;
    let lastDwell = params.minTurnaroundMinutes;
    for (let i = 0; i < rot.legs.length; i += 1) {
      const leg = rot.legs[i];
      if (!leg) continue;
      const block =
        (params.blockMinutesByServiceId.get(leg.serviceId) ?? params.fallbackBlockMinutes) +
        (leg.extraFlightMinutes ?? 0);
      const dwell = Math.max(params.minTurnaroundMinutes, leg.dwellAfterArrivalMinutes);
      lastDwell = dwell;
      totalBlockMinutes += block;
      totalTurnaroundMinutes += dwell;

      const legEnd = cursor + block;
      const dwellEnd = legEnd + dwell;
      const isThroughGroup = params.throughLegServiceIds?.has(leg.serviceId) ?? false;

      const destAirportId = params.destinationByServiceId?.get(leg.serviceId);
      lastDestAirportId = destAirportId;
      if (
        i + 1 < rot.legs.length &&
        params.maintenanceBaseId &&
        destAirportId === params.maintenanceBaseId
      ) {
        const excessBaseIdle = Math.max(0, dwell - params.minTurnaroundMinutes);
        if (excessBaseIdle > maxIntermediateBaseIdle) {
          maxIntermediateBaseIdle = excessBaseIdle;
        }
      }

      pushSegments(
        splitIntoDisplaySegments({
          idPrefix: `${rot.rotationId}-${leg.legId}-leg`,
          rotationId: rot.rotationId,
          ...(waveId !== undefined ? { waveId } : {}),
          ...(isActiveWave !== undefined ? { isActiveWave } : {}),
          startWeekMin: cursor,
          endWeekMin: legEnd,
          displayOffsetMinutes: displayOffset,
          kind: 'leg',
          source: primarySource,
          label: params.labelByServiceId.get(leg.serviceId) ?? leg.serviceId,
          legId: leg.legId,
          serviceId: leg.serviceId,
          isThroughGroup,
          blockMinutes: block,
          dwellMinutes: dwell,
        }),
      );
      pushSegments(
        splitIntoDisplaySegments({
          idPrefix: `${rot.rotationId}-${leg.legId}-dwell`,
          rotationId: rot.rotationId,
          ...(waveId !== undefined ? { waveId } : {}),
          ...(isActiveWave !== undefined ? { isActiveWave } : {}),
          startWeekMin: legEnd,
          endWeekMin: dwellEnd,
          displayOffsetMinutes: displayOffset,
          kind: 'turnaround',
          source: primarySource,
          label: `${String(dwell)}m`,
          legId: leg.legId,
          serviceId: leg.serviceId,
          isThroughGroup,
          blockMinutes: block,
          dwellMinutes: dwell,
        }),
      );

      cursor = dwellEnd;
    }

    const finalExcessDwell = Math.max(0, lastDwell - params.minTurnaroundMinutes);
    const totalOccupancy = cursor - rot.departureMinuteOfWeek;
    if (totalOccupancy > 0 && totalOccupancy < MINUTES_PER_WEEK) {
      occupiedIntervals.push(...splitWrappedInterval(rot.departureMinuteOfWeek, cursor));
      rotationSpans.push({
        start: rot.departureMinuteOfWeek,
        end: cursor,
        endAirportId: lastDestAirportId,
        finalExcessDwell,
      });
    } else if (totalOccupancy >= MINUTES_PER_WEEK) {
      occupiedIntervals.push({ start: 0, end: MINUTES_PER_WEEK });
      rotationSpans.push({
        start: 0,
        end: MINUTES_PER_WEEK,
        endAirportId: lastDestAirportId,
        finalExcessDwell: 0,
      });
    }
  }

  occupiedIntervals.sort((a, b) => a.start - b.start || a.end - b.end);

  let hasOverlap = false;
  for (let i = 1; i < occupiedIntervals.length; i += 1) {
    const prev = occupiedIntervals[i - 1];
    const curr = occupiedIntervals[i];
    if (prev && curr && curr.start < prev.end) {
      hasOverlap = true;
    }
  }

  let maxGap = MINUTES_PER_WEEK;
  let bestMaintWindow: { readonly start: number; readonly end: number } | null = null;
  const idleWindows: { readonly start: number; readonly end: number }[] = [];

  if (occupiedIntervals.length > 0) {
    if (params.maintenanceBaseId && params.destinationByServiceId) {
      const sortedSpans = [...rotationSpans].sort((a, b) => a.start - b.start || a.end - b.end);
      maxGap = maxIntermediateBaseIdle;
      for (let i = 0; i < sortedSpans.length; i += 1) {
        const curr = sortedSpans[i];
        const next = sortedSpans[(i + 1) % sortedSpans.length];
        if (!curr || !next) continue;
        const gap =
          i + 1 < sortedSpans.length
            ? next.start - curr.end
            : MINUTES_PER_WEEK - curr.end + next.start;
        if (gap >= 0) {
          const gapEnd = curr.end + gap;
          const totalBaseIdle = gap + curr.finalExcessDwell;
          if (curr.endAirportId === params.maintenanceBaseId && totalBaseIdle > maxGap) {
            maxGap = totalBaseIdle;
            if (gap > 0) {
              bestMaintWindow = { start: curr.end, end: gapEnd };
            }
          }
          if (gap > 0) {
            idleWindows.push({ start: curr.end, end: gapEnd });
          }
        }
      }
    } else {
      const merged: { start: number; end: number }[] = [];
      for (const iv of occupiedIntervals) {
        const last = merged[merged.length - 1];
        if (!last || iv.start > last.end) {
          merged.push({ start: iv.start, end: iv.end });
        } else if (iv.end > last.end) {
          last.end = iv.end;
        }
      }
      maxGap = 0;
      for (let i = 0; i < merged.length; i += 1) {
        const curr = merged[i];
        const next = merged[(i + 1) % merged.length];
        if (!curr || !next) continue;
        const gap =
          i + 1 < merged.length
            ? next.start - curr.end
            : MINUTES_PER_WEEK - curr.end + next.start;
        if (gap > 0) {
          const gapEnd = curr.end + gap;
          if (gap > maxGap) {
            maxGap = gap;
            bestMaintWindow = { start: curr.end, end: gapEnd };
          }
          idleWindows.push({ start: curr.end, end: gapEnd });
        }
      }
    }
  }

  // Emit distinct base maintenance window (legacy weekly mode only) and idle gap bars (when non-overlapping)
  if (
    requireBaseMaintenance &&
    !hasOverlap &&
    bestMaintWindow &&
    bestMaintWindow.end - bestMaintWindow.start > 0
  ) {
    const maintDur = bestMaintWindow.end - bestMaintWindow.start;
    pushSegments(
      splitIntoDisplaySegments({
        idPrefix: 'maint-window',
        rotationId: 'MAINTENANCE',
        startWeekMin: bestMaintWindow.start,
        endWeekMin: bestMaintWindow.end,
        displayOffsetMinutes: displayOffset,
        kind: 'maintenance',
        source: primarySource,
        label: `MAINT ${String(maintDur)}m`,
        dwellMinutes: maintDur,
      }),
    );
  }
  if (!hasOverlap) {
    let idleIdx = 0;
    for (const win of idleWindows) {
      if (
        requireBaseMaintenance &&
        bestMaintWindow &&
        win.start === bestMaintWindow.start &&
        win.end === bestMaintWindow.end
      ) {
        continue;
      }
      const dur = win.end - win.start;
      if (dur < 30) continue;
      idleIdx += 1;
      pushSegments(
        splitIntoDisplaySegments({
          idPrefix: `idle-gap-${String(idleIdx)}`,
          rotationId: `IDLE_${String(idleIdx)}`,
          startWeekMin: win.start,
          endWeekMin: win.end,
          displayOffsetMinutes: displayOffset,
          kind: 'idle',
          source: primarySource,
          label: `${String(dur)}m`,
          dwellMinutes: dur,
        }),
      );
    }
  }

  // Build fallback turnaround lookup by serviceId from draft/pending rotations so frozen bars never show Turn 0m
  const fallbackDwellByServiceId = new Map<string, number>();
  for (const rot of [...params.rotations, ...(params.pendingRotations ?? [])]) {
    for (const leg of rot.legs) {
      if (!fallbackDwellByServiceId.has(leg.serviceId)) {
        fallbackDwellByServiceId.set(
          leg.serviceId,
          Math.max(params.minTurnaroundMinutes, leg.dwellAfterArrivalMinutes),
        );
      }
    }
  }

  // Optional frozen / in-flight commitment overlay bars (from existing aircraft's airborne/frozen/booked occurrences)
  const simMinute = params.currentSimMinute;
  const displayNow = simMinute !== undefined ? simMinute + displayOffset : undefined;
  const displayWeekStart =
    displayNow !== undefined
      ? Math.floor(displayNow / MINUTES_PER_WEEK) * MINUTES_PER_WEEK
      : undefined;
  const displayWindowEnd =
    displayNow !== undefined ? displayNow + MINUTES_PER_WEEK : undefined;
  let maxFrozenEndUtc = simMinute ?? 0;

  if (params.frozenOccurrences && params.frozenOccurrences.length > 0) {
    for (let i = 0; i < params.frozenOccurrences.length; i += 1) {
      const occ = params.frozenOccurrences[i];
      if (!occ) continue;
      const fullBlockMinutes = Math.max(1, occ.arrivalMinute - occ.departureMinute);
      const isInFlight =
        occ.isInFlight === true ||
        (simMinute !== undefined &&
          occ.departureMinute < simMinute &&
          occ.arrivalMinute > simMinute);

      const resolvedDwell =
        occ.dwellAfterArrivalMinutes !== undefined && occ.dwellAfterArrivalMinutes > 0
          ? Math.max(params.minTurnaroundMinutes, occ.dwellAfterArrivalMinutes)
          : isInFlight &&
              params.groundOccupancyUntilMinute !== undefined &&
              params.groundOccupancyUntilMinute > occ.arrivalMinute
            ? Math.max(
                params.minTurnaroundMinutes,
                params.groundOccupancyUntilMinute - occ.arrivalMinute,
              )
            : (fallbackDwellByServiceId.get(occ.serviceId) ?? params.minTurnaroundMinutes);

      const lockReason: GanttLockReason = isInFlight
        ? 'in_flight'
        : (occ.reservedSeats ?? 0) > 0
          ? 'booked'
          : 'dispatch_freeze';

      const occGroundEndUtc = occ.arrivalMinute + resolvedDwell;
      if (occGroundEndUtc > maxFrozenEndUtc) {
        maxFrozenEndUtc = occGroundEndUtc;
      }

      if (
        simMinute !== undefined &&
        displayWeekStart !== undefined &&
        displayWindowEnd !== undefined
      ) {
        if (occ.arrivalMinute <= simMinute) continue;

        const occDisplayStart = occ.departureMinute + displayOffset;
        const occDisplayEnd = occ.arrivalMinute + displayOffset;
        // Clip carry-in airborne start ONLY when departure falls in the prior display week
        // (e.g. UTC Sun 23:00Z -> Mon 01:37Z clips to Mon 00:00Z..01:37Z so upcoming Sun 23:00Z stays unfrozen,
        // while PEK UTC+08:00 Mon 07:00..09:37 stays intact inside the current display week!).
        const visibleDisplayStart =
          occ.departureMinute < simMinute && occDisplayStart < displayWeekStart
            ? displayWeekStart
            : occDisplayStart;
        const visibleDisplayEnd = Math.min(occDisplayEnd, displayWindowEnd);

        if (visibleDisplayEnd > visibleDisplayStart) {
          pushSegments(
            splitIntoDisplaySegments({
              idPrefix: `frozen-${occ.id}-${String(i)}`,
              rotationId: occ.rotationId,
              startWeekMin: visibleDisplayStart - displayOffset,
              endWeekMin: visibleDisplayEnd - displayOffset,
              displayOffsetMinutes: displayOffset,
              kind: 'frozen',
              source: 'frozen',
              label: occ.label ?? params.labelByServiceId.get(occ.serviceId) ?? occ.serviceId,
              serviceId: occ.serviceId,
              blockMinutes: fullBlockMinutes,
              dwellMinutes: resolvedDwell,
              lockReason,
              ...(occ.reservedSeats !== undefined ? { reservedSeats: occ.reservedSeats } : {}),
              absoluteDepartureMinute: occ.departureMinute,
              absoluteArrivalMinute: occ.arrivalMinute,
              isInFlight,
            }),
          );
        }

        // Project post-landing ground occupancy up to `groundOccupancyUntilMinute` for active airborne legs
        if (isInFlight) {
          const groundEndUtc = Math.max(
            occ.arrivalMinute + resolvedDwell,
            params.groundOccupancyUntilMinute ?? 0,
          );
          if (groundEndUtc > occ.arrivalMinute) {
            const groundDisplayStart = occ.arrivalMinute + displayOffset;
            const groundDisplayEnd = Math.min(groundEndUtc + displayOffset, displayWindowEnd);
            if (groundDisplayEnd > groundDisplayStart) {
              const turnDur = groundEndUtc - occ.arrivalMinute;
              pushSegments(
                splitIntoDisplaySegments({
                  idPrefix: `frozen-turn-${occ.id}-${String(i)}`,
                  rotationId: occ.rotationId,
                  startWeekMin: groundDisplayStart - displayOffset,
                  endWeekMin: groundDisplayEnd - displayOffset,
                  displayOffsetMinutes: displayOffset,
                  kind: 'frozen',
                  source: 'frozen',
                  label: `${String(turnDur)}m`,
                  serviceId: occ.serviceId,
                  blockMinutes: fullBlockMinutes,
                  dwellMinutes: turnDur,
                  lockReason: 'in_flight',
                  ...(occ.reservedSeats !== undefined ? { reservedSeats: occ.reservedSeats } : {}),
                  absoluteDepartureMinute: occ.departureMinute,
                  absoluteArrivalMinute: occ.arrivalMinute,
                  isInFlight: true,
                  isLockedTurnaround: true,
                }),
              );
            }
          }
        }
      } else {
        const startWk = floorMod(occ.departureMinute, MINUTES_PER_WEEK);
        pushSegments(
          splitIntoDisplaySegments({
            idPrefix: `frozen-${occ.id}-${String(i)}`,
            rotationId: occ.rotationId,
            startWeekMin: startWk,
            endWeekMin: startWk + fullBlockMinutes,
            displayOffsetMinutes: displayOffset,
            kind: 'frozen',
            source: 'frozen',
            label: occ.label ?? params.labelByServiceId.get(occ.serviceId) ?? occ.serviceId,
            serviceId: occ.serviceId,
            blockMinutes: fullBlockMinutes,
            dwellMinutes: resolvedDwell,
            lockReason,
            ...(occ.reservedSeats !== undefined ? { reservedSeats: occ.reservedSeats } : {}),
            absoluteDepartureMinute: occ.departureMinute,
            absoluteArrivalMinute: occ.arrivalMinute,
            isInFlight,
          }),
        );
      }
    }
  }

  // Compute Near-Term Freeze Horizon band `[Current Turn Start -> Earliest Safe Transition]`
  let freezeHorizon: GanttFreezeHorizon | null = null;
  if (simMinute !== undefined) {
    const horizonEndUtc = Math.max(
      params.earliestUnfrozenTransitionMinute ?? simMinute,
      maxFrozenEndUtc,
      params.groundOccupancyUntilMinute ?? simMinute,
    );
    const hasLockedActivity =
      horizonEndUtc > simMinute &&
      ((params.earliestUnfrozenTransitionMinute !== undefined &&
        params.earliestUnfrozenTransitionMinute !== null &&
        params.earliestUnfrozenTransitionMinute > simMinute) ||
        (params.frozenOccurrences !== undefined && params.frozenOccurrences.length > 0));

    if (hasLockedActivity) {
      const clampedDuration = Math.min(MINUTES_PER_WEEK, horizonEndUtc - simMinute);
      const nowWeekMinDisplay = floorMod(simMinute + displayOffset, MINUTES_PER_WEEK);
      const cutoffWeekMinDisplay = floorMod(horizonEndUtc + displayOffset, MINUTES_PER_WEEK);
      const continuousBands = splitWrappedInterval(
        nowWeekMinDisplay,
        nowWeekMinDisplay + clampedDuration,
      ).map((seg) => ({ startWeekMin: seg.start, endWeekMin: seg.end }));

      const dayBands: GanttFreezeHorizonSegment[] = [];
      for (const seg of continuousBands) {
        let cursor = seg.startWeekMin;
        while (cursor < seg.endWeekMin) {
          const dayIndex = Math.floor(cursor / MINUTES_PER_DAY);
          const dayEnd = (dayIndex + 1) * MINUTES_PER_DAY;
          const sliceEnd = Math.min(seg.endWeekMin, dayEnd);
          dayBands.push({
            dayIndex,
            startMinOfDay: cursor - dayIndex * MINUTES_PER_DAY,
            endMinOfDay: sliceEnd - dayIndex * MINUTES_PER_DAY,
            startWeekMin: cursor,
            endWeekMin: sliceEnd,
          });
          cursor = sliceEnd;
        }
      }

      freezeHorizon = {
        startAbsoluteMinute: simMinute,
        endAbsoluteMinute: horizonEndUtc,
        nowWeekMinDisplay,
        nowDayIndex: Math.floor(nowWeekMinDisplay / MINUTES_PER_DAY),
        nowMinOfDay: nowWeekMinDisplay % MINUTES_PER_DAY,
        cutoffWeekMinDisplay,
        cutoffDayIndex: Math.floor(cutoffWeekMinDisplay / MINUTES_PER_DAY),
        cutoffMinOfDay: cutoffWeekMinDisplay % MINUTES_PER_DAY,
        dayBands,
        continuousBands,
      };
    }
  }

  // Optional pending future-revision overlay bars
  if (params.pendingRotations && params.pendingRotations.length > 0) {
    for (let rIdx = 0; rIdx < params.pendingRotations.length; rIdx += 1) {
      const rot = params.pendingRotations[rIdx];
      if (!rot) continue;
      let cursor = rot.departureMinuteOfWeek;
      for (const leg of rot.legs) {
        const blk =
        (params.blockMinutesByServiceId.get(leg.serviceId) ?? params.fallbackBlockMinutes) +
        (leg.extraFlightMinutes ?? 0);
        const dwell = Math.max(params.minTurnaroundMinutes, leg.dwellAfterArrivalMinutes);
        pushSegments(
          splitIntoDisplaySegments({
            idPrefix: `pending-${rot.rotationId}-${leg.legId}-${String(rIdx)}`,
            rotationId: rot.rotationId,
            startWeekMin: cursor,
            endWeekMin: cursor + blk,
            displayOffsetMinutes: displayOffset,
            kind: 'pending',
            source: 'pending',
            label: params.labelByServiceId.get(leg.serviceId) ?? leg.serviceId,
            legId: leg.legId,
            serviceId: leg.serviceId,
            blockMinutes: blk,
            dwellMinutes: dwell,
          }),
        );
        cursor += blk + dwell;
      }
    }
  }

  const totalOccupied = Math.min(MINUTES_PER_WEEK, totalBlockMinutes + totalTurnaroundMinutes);
  const utilizationBps = Math.min(
    10_000,
    Math.round((totalOccupied * 10_000) / MINUTES_PER_WEEK),
  );

  return {
    bars,
    continuousBars,
    displayOffsetMinutes: displayOffset,
    maxBaseMaintenanceGapMinutes: maxGap,
    maintenanceReserveMinutes: requireBaseMaintenance
      ? maxGap - MIN_MAINTENANCE_WINDOW_MINUTES
      : maxGap,
    meetsMaintenanceRequirement:
      !hasOverlap && (!requireBaseMaintenance || maxGap >= MIN_MAINTENANCE_WINDOW_MINUTES),
    hasOverlap,
    totalBlockMinutes,
    totalTurnaroundMinutes,
    utilizationBps,
    freezeHorizon,
  };
}

export interface AutoSpaceProposal {
  readonly proposedDayPattern: DayPatternKind;
  readonly proposedCustomDays: readonly [boolean, boolean, boolean, boolean, boolean, boolean, boolean];
  readonly proposedLocalHour: number;
  readonly proposedLocalMinute: number;
  readonly rotationsPerWeek: number;
  readonly maxBaseMaintenanceGapMinutes: number;
  readonly meetsMaintenanceRequirement: boolean;
}

/**
 * Non-destructive Auto-Space / Auto-Slot Proposal Helper supporting arbitrary N-leg rotations.
 * Proposes an explicit departure time and weekly frequency that avoids overlapping existing
 * rotations and guarantees a >= 420-minute contiguous base maintenance window.
 * Never mutates or shifts existing rotations automatically.
 */
export function proposeAutoSpacedMultiLegSchedule(params: {
  readonly existingRotations: readonly RotationTemplate[];
  readonly aircraftRef: AircraftRef;
  readonly minTurnaroundMinutes: number;
  readonly legs: readonly ExpandedRotationLeg[];
  readonly resolvedServices: readonly ResolvedDraftService[];
  readonly firstLegOriginUtcOffsetMinutes: number;
  readonly firstLegDestUtcOffsetMinutes: number;
  readonly existingBlockMinutesByServiceId?: ReadonlyMap<string, number>;
  readonly clockMode?: WorldClockMode;
}): AutoSpaceProposal {
  const candidateHours = [7, 8, 9, 10, 12, 14, 16, 18];
  const candidatePatterns: readonly {
    readonly kind: DayPatternKind;
    readonly days: readonly number[];
  }[] = [
    { kind: 'daily', days: [0, 1, 2, 3, 4, 5, 6] },
    { kind: 'weekday', days: [0, 1, 2, 3, 4] },
    { kind: 'custom', days: [0, 2, 4] },
    { kind: 'custom', days: [0, 3] },
    { kind: 'custom', days: [0] },
  ];

  const serviceIdByPair = new Map<string, string>();
  const blockMap = new Map<string, number>(params.existingBlockMinutesByServiceId ?? []);
  for (const svc of params.resolvedServices) {
    serviceIdByPair.set(svc.pairKey, svc.serviceId);
    blockMap.set(svc.serviceId, svc.blockMinutes);
  }
  const firstLeg = params.legs[0];
  const firstBlock = firstLeg
    ? (blockMap.get(serviceIdByPair.get(firstLeg.pairKey) ?? '') ?? 120)
    : 120;

  for (const pat of candidatePatterns) {
    for (const hour of candidateHours) {
      const candidateRots = buildMultiLegRotations({
        aircraftRef: params.aircraftRef,
        legs: params.legs,
        serviceIdByPair,
        daysOfWeek: pat.days,
        lockedLocalHour: hour,
        lockedLocalMinute: 0,
        lockMode: 'departure',
        firstLegOriginUtcOffsetMinutes: params.firstLegOriginUtcOffsetMinutes,
        firstLegDestUtcOffsetMinutes: params.firstLegDestUtcOffsetMinutes,
        firstLegBlockMinutes: firstBlock,
        rotationPrefix: 'PROP',
      });
      const combined = [...params.existingRotations, ...candidateRots];
      const layout = computeGanttLayout({
        rotations: combined,
        blockMinutesByServiceId: blockMap,
        labelByServiceId: new Map(),
        fallbackBlockMinutes: firstBlock,
        minTurnaroundMinutes: params.minTurnaroundMinutes,
        ...(params.clockMode !== undefined ? { clockMode: params.clockMode } : {}),
      });
      if (layout.meetsMaintenanceRequirement) {
        const flags: [boolean, boolean, boolean, boolean, boolean, boolean, boolean] = [
          false,
          false,
          false,
          false,
          false,
          false,
          false,
        ];
        for (const d of pat.days) {
          if (d >= 0 && d < 7) flags[d] = true;
        }
        return {
          proposedDayPattern: pat.kind,
          proposedCustomDays: flags,
          proposedLocalHour: hour,
          proposedLocalMinute: 0,
          rotationsPerWeek: pat.days.length,
          maxBaseMaintenanceGapMinutes: layout.maxBaseMaintenanceGapMinutes,
          meetsMaintenanceRequirement: true,
        };
      }
    }
  }

  return {
    proposedDayPattern: 'custom',
    proposedCustomDays: [true, false, false, false, false, false, false],
    proposedLocalHour: 8,
    proposedLocalMinute: 0,
    rotationsPerWeek: 1,
    maxBaseMaintenanceGapMinutes: 0,
    meetsMaintenanceRequirement: false,
  };
}

/**
 * Backwards-compatible wrapper for 2-airport auto-space proposals.
 */
export function proposeAutoSpacedSchedule(params: {
  readonly existingRotations: readonly RotationTemplate[];
  readonly aircraftRef: AircraftRef;
  readonly aircraftType: AircraftTypeFixture;
  readonly origin: PublicAirportView;
  readonly destination: PublicAirportView;
  readonly outboundServiceId: string;
  readonly returnServiceId: string;
  readonly dwellMinutes: number;
  readonly blockMinutesByServiceId: ReadonlyMap<string, number>;
}): AutoSpaceProposal {
  const dwell = Math.max(params.aircraftType.turnaroundMinutes, params.dwellMinutes);
  const legs = expandStopChainToLegs([params.origin.id, params.destination.id], 'out_and_back', dwell);
  const airportById = new Map<string, PublicAirportView>([
    [params.origin.id, params.origin],
    [params.destination.id, params.destination],
  ]);
  const resolvedServices = derivePhysicalServicesForLegs({
    legs,
    existingOwnServices: [],
    airportById,
    aircraftType: params.aircraftType,
    overrides: {
      [makeAirportPairKey(params.origin.id, params.destination.id)]: {
        serviceId: params.outboundServiceId,
      },
      [makeAirportPairKey(params.destination.id, params.origin.id)]: {
        serviceId: params.returnServiceId,
      },
    },
  });
  return proposeAutoSpacedMultiLegSchedule({
    existingRotations: params.existingRotations,
    aircraftRef: params.aircraftRef,
    minTurnaroundMinutes: params.aircraftType.turnaroundMinutes,
    legs,
    resolvedServices,
    firstLegOriginUtcOffsetMinutes: params.origin.utcOffsetMinutes,
    firstLegDestUtcOffsetMinutes: params.destination.utcOffsetMinutes,
    existingBlockMinutesByServiceId: params.blockMinutesByServiceId,
  });
}

// ============================================================================
// P1-1.5: Multi-Wave Decompiler, Per-Leg Timing, 10,080m Occupancy & Stagger
// ============================================================================

export type WeekdayPresetId =
  | 'daily'
  | 'weekdays'
  | 'mwf'
  | 'tts'
  | 'mon_thu'
  | 'weekend'
  | 'clear';

export const WEEKDAY_PRESETS: Readonly<Record<WeekdayPresetId, WeekdayFlags>> = {
  daily: [true, true, true, true, true, true, true],
  weekdays: [true, true, true, true, true, false, false],
  mwf: [true, false, true, false, true, false, false],
  tts: [false, true, false, true, false, true, false],
  mon_thu: [true, false, false, true, false, false, false],
  weekend: [false, false, false, false, false, true, true],
  clear: [false, false, false, false, false, false, false],
};

export const NON_EMPTY_WEEKDAY_PRESET_IDS: readonly WeekdayPresetId[] = [
  'daily',
  'weekdays',
  'mwf',
  'tts',
  'mon_thu',
  'weekend',
];

export function countActiveWeekdays(flags: WeekdayFlags): number {
  let count = 0;
  for (const active of flags) {
    if (active) count += 1;
  }
  return count;
}

export function weekdayFlagsToIndices(flags: WeekdayFlags): readonly number[] {
  const days: number[] = [];
  for (let d = 0; d < 7; d += 1) {
    if (flags[d]) days.push(d);
  }
  return days;
}

export function indicesToWeekdayFlags(days: readonly number[]): WeekdayFlags {
  const next: [boolean, boolean, boolean, boolean, boolean, boolean, boolean] = [
    false,
    false,
    false,
    false,
    false,
    false,
    false,
  ];
  for (const d of days) {
    if (d >= 0 && d < 7) {
      next[d] = true;
    }
  }
  return next;
}

export function weekdayFlagsEqual(a: WeekdayFlags, b: WeekdayFlags): boolean {
  for (let i = 0; i < 7; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function formatUtcOffsetLabel(offsetMinutes: number): string {
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(Math.trunc(offsetMinutes));
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `UTC${sign}${hh}:${mm}`;
}

export function formatClockHhMm(hour: number, minute: number): string {
  const safeH = floorMod(Math.trunc(hour), 24);
  const safeM = floorMod(Math.trunc(minute), 60);
  return `${String(safeH).padStart(2, '0')}:${String(safeM).padStart(2, '0')}`;
}

export function parseClockHhMm(raw: string): { readonly hour: number; readonly minute: number } | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(raw.trim());
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h > 23 || m < 0 || m > 59) {
    return null;
  }
  return { hour: h, minute: m };
}

/**
 * Expands a `RotationWaveDraft` into physical closed-loop legs with per-leg dwell minutes
 * clamped to `>= minTurnaroundMinutes`.
 */
export function expandWaveDraftLegs(
  wave: RotationWaveDraft,
  minTurnaroundMinutes: number,
): readonly ExpandedRotationLeg[] {
  const baseLegs =
    wave.structureMode === 'chain'
      ? expandStopChainToLegs(wave.stopAirportIds, wave.loopPattern, minTurnaroundMinutes)
      : expandCustomLegs(wave.customLegs, minTurnaroundMinutes);

  return baseLegs.map((leg, idx) => {
    const rawDwell =
      wave.structureMode === 'custom'
        ? (wave.legDwells[idx] ?? wave.customLegs[idx]?.dwellMinutes ?? leg.dwellAfterArrivalMinutes)
        : (wave.legDwells[idx] ?? leg.dwellAfterArrivalMinutes);
    return {
      ...leg,
      dwellAfterArrivalMinutes: Math.max(minTurnaroundMinutes, Math.round(rawDwell)),
    };
  });
}

export function syncWaveLegDwells(
  wave: RotationWaveDraft,
  minTurnaroundMinutes: number,
): readonly number[] {
  const expanded = expandWaveDraftLegs(wave, minTurnaroundMinutes);
  return expanded.map((leg) => leg.dwellAfterArrivalMinutes);
}

/**
 * Computes UTC `departureMinuteOfWeek` in `[0, 10079]` symmetrically in `wave.referenceTimezone`:
 * - `'origin_local'`: locks weekday + `HH:MM` in Leg 1 Origin Local Time (when `lockMode === 'departure'`)
 *   or Leg 1 Destination Local Time (when `lockMode === 'arrival'`).
 * - `'utc'`: locks weekday + `HH:MM` in `UTC` (`offset = 0`).
 */
export function computeWaveUtcDepartureMinute(params: {
  readonly dayIndex: number; // 0=Mon..6=Sun in referenceTimezone
  readonly lockedLocalHour: number;
  readonly lockedLocalMinute: number;
  readonly lockMode: TimeLockMode;
  readonly referenceTimezone: WaveReferenceTimezone;
  readonly originUtcOffsetMinutes: number;
  readonly destinationUtcOffsetMinutes: number;
  readonly firstLegBlockMinutes: number;
}): number {
  const refOffset =
    params.referenceTimezone === 'utc'
      ? 0
      : params.lockMode === 'departure'
        ? params.originUtcOffsetMinutes
        : params.destinationUtcOffsetMinutes;
  const refMinuteOfWeek =
    params.dayIndex * MINUTES_PER_DAY +
    params.lockedLocalHour * 60 +
    params.lockedLocalMinute;
  const anchorUtc = floorMod(refMinuteOfWeek - refOffset, MINUTES_PER_WEEK);
  if (params.lockMode === 'departure') {
    return anchorUtc;
  }
  return floorMod(anchorUtc - params.firstLegBlockMinutes, MINUTES_PER_WEEK);
}

/**
 * Exact inverse of `computeWaveUtcDepartureMinute` on `Z / 10080Z`.
 * Projects an authoritative UTC `departureMinuteOfWeek` into `(dayIndex, lockedLocalHour, lockedLocalMinute)`
 * in `referenceTimezone` without UTC/local day-boundary drift.
 */
export function projectUtcDepartureToWaveLock(params: {
  readonly departureMinuteOfWeekUtc: number;
  readonly lockMode: TimeLockMode;
  readonly referenceTimezone: WaveReferenceTimezone;
  readonly originUtcOffsetMinutes: number;
  readonly destinationUtcOffsetMinutes: number;
  readonly firstLegBlockMinutes: number;
}): {
  readonly dayIndex: number;
  readonly lockedLocalHour: number;
  readonly lockedLocalMinute: number;
} {
  const refOffset =
    params.referenceTimezone === 'utc'
      ? 0
      : params.lockMode === 'departure'
        ? params.originUtcOffsetMinutes
        : params.destinationUtcOffsetMinutes;
  const anchorUtc =
    params.lockMode === 'departure'
      ? params.departureMinuteOfWeekUtc
      : floorMod(params.departureMinuteOfWeekUtc + params.firstLegBlockMinutes, MINUTES_PER_WEEK);
  const shifted = floorMod(anchorUtc + refOffset, MINUTES_PER_WEEK);
  const dayIndex = Math.floor(shifted / MINUTES_PER_DAY);
  const minuteOfDay = shifted % MINUTES_PER_DAY;
  return {
    dayIndex,
    lockedLocalHour: Math.floor(minuteOfDay / 60),
    lockedLocalMinute: minuteOfDay % 60,
  };
}

export function compileWaveToRotations(params: {
  readonly wave: RotationWaveDraft;
  readonly waveIndex: number;
  readonly aircraftRef: AircraftRef;
  readonly minTurnaroundMinutes: number;
  readonly serviceIdByPair: ReadonlyMap<string, string>;
  readonly originUtcOffsetMinutes: number;
  readonly destinationUtcOffsetMinutes: number;
  readonly firstLegBlockMinutes: number;
  readonly rotationPrefix?: string;
}): readonly RotationTemplate[] {
  const legs = expandWaveDraftLegs(params.wave, params.minTurnaroundMinutes);
  if (legs.length === 0) return [];
  const days = weekdayFlagsToIndices(params.wave.operatingDays);
  if (days.length === 0) return [];
  const prefix = params.rotationPrefix ?? `ROT_W${String(params.waveIndex + 1)}`;
  const seenUtcStarts = new Set<number>();
  const rotations: RotationTemplate[] = [];

  for (const day of days) {
    const depUtc = computeWaveUtcDepartureMinute({
      dayIndex: day,
      lockedLocalHour: params.wave.lockedLocalHour,
      lockedLocalMinute: params.wave.lockedLocalMinute,
      lockMode: params.wave.lockMode,
      referenceTimezone: params.wave.referenceTimezone,
      originUtcOffsetMinutes: params.originUtcOffsetMinutes,
      destinationUtcOffsetMinutes: params.destinationUtcOffsetMinutes,
      firstLegBlockMinutes: params.firstLegBlockMinutes,
    });
    if (seenUtcStarts.has(depUtc)) continue;
    seenUtcStarts.add(depUtc);
    rotations.push({
      rotationId: asRotationId(`${prefix}_D${String(day + 1)}`),
      aircraft: params.aircraftRef,
      departureMinuteOfWeek: depUtc,
      legs: legs.map((leg) => ({
        legId: leg.legId,
        serviceId: asServiceId(params.serviceIdByPair.get(leg.pairKey) ?? leg.pairKey),
        dwellAfterArrivalMinutes: leg.dwellAfterArrivalMinutes,
      })),
    });
  }

  return rotations.sort((a, b) => a.departureMinuteOfWeek - b.departureMinuteOfWeek);
}

export interface CompiledMultiWaveSchedule {
  readonly rotations: readonly RotationTemplate[];
  readonly waveIdByRotationId: ReadonlyMap<string, string>;
}

export function compileWavesToRotations(params: {
  readonly waves: readonly RotationWaveDraft[];
  readonly aircraftRef: AircraftRef;
  readonly minTurnaroundMinutes: number;
  readonly serviceIdByPair: ReadonlyMap<string, string>;
  readonly airportById: ReadonlyMap<string, PublicAirportView>;
  readonly blockMinutesByPair: ReadonlyMap<string, number>;
  readonly fallbackBlockMinutes?: number;
}): CompiledMultiWaveSchedule {
  const allRotations: RotationTemplate[] = [];
  const waveIdByRotationId = new Map<string, string>();
  const fallbackBlock = params.fallbackBlockMinutes ?? 120;

  for (let wIdx = 0; wIdx < params.waves.length; wIdx += 1) {
    const wave = params.waves[wIdx];
    if (!wave) continue;
    const legs = expandWaveDraftLegs(wave, params.minTurnaroundMinutes);
    const firstLeg = legs[0];
    if (!firstLeg) continue;
    const origAp = params.airportById.get(firstLeg.originId);
    const destAp = params.airportById.get(firstLeg.destinationId);
    const firstBlock = params.blockMinutesByPair.get(firstLeg.pairKey) ?? fallbackBlock;
    const waveRots = compileWaveToRotations({
      wave,
      waveIndex: wIdx,
      aircraftRef: params.aircraftRef,
      minTurnaroundMinutes: params.minTurnaroundMinutes,
      serviceIdByPair: params.serviceIdByPair,
      originUtcOffsetMinutes: origAp?.utcOffsetMinutes ?? 0,
      destinationUtcOffsetMinutes: destAp?.utcOffsetMinutes ?? 0,
      firstLegBlockMinutes: firstBlock,
    });
    for (const rot of waveRots) {
      waveIdByRotationId.set(rot.rotationId, wave.waveId);
      allRotations.push(rot);
    }
  }

  allRotations.sort((a, b) =>
    a.departureMinuteOfWeek !== b.departureMinuteOfWeek
      ? a.departureMinuteOfWeek - b.departureMinuteOfWeek
      : a.rotationId < b.rotationId
        ? -1
        : a.rotationId > b.rotationId
          ? 1
          : 0,
  );

  return {
    rotations: allRotations,
    waveIdByRotationId,
  };
}

function inferWaveStructureFromLegPairs(
  legs: readonly {
    readonly originId: string;
    readonly destinationId: string;
    readonly dwellMinutes: number;
  }[],
): {
  readonly structureMode: 'chain' | 'custom';
  readonly loopPattern: RouteLoopPattern;
  readonly stopAirportIds: readonly string[];
  readonly customLegs: readonly CustomDraftLeg[];
} {
  const m = legs.length;
  if (m >= 2) {
    let contiguous = true;
    for (let i = 0; i + 1 < m; i += 1) {
      if (legs[i]?.destinationId !== legs[i + 1]?.originId) {
        contiguous = false;
        break;
      }
    }
    const closed = contiguous && legs[m - 1]?.destinationId === legs[0]?.originId;

    // Check out_and_back: m = 2 * (k - 1) for 2 <= k <= 5
    if (closed && m % 2 === 0) {
      const k = m / 2 + 1;
      const firstLeg0 = legs[0];
      if (k >= 2 && k <= 5 && firstLeg0) {
        const candidateStops: string[] = [firstLeg0.originId];
        for (let i = 0; i < k - 1; i += 1) {
          const legI = legs[i];
          if (legI) candidateStops.push(legI.destinationId);
        }
        const expanded = expandStopChainToLegs(candidateStops, 'out_and_back', 45);
        if (
          expanded.length === m &&
          expanded.every((exp, idx) => {
            const legAtIdx = legs[idx];
            return (
              legAtIdx !== undefined &&
              exp.originId === legAtIdx.originId &&
              exp.destinationId === legAtIdx.destinationId
            );
          })
        ) {
          return {
            structureMode: 'chain',
            loopPattern: 'out_and_back',
            stopAirportIds: candidateStops,
            customLegs: [],
          };
        }
      }
    }

    // Check circular loop: m = k for 3 <= k <= 5
    if (closed && m >= 3 && m <= 5) {
      const candidateStops = legs.map((l) => l.originId);
      const expanded = expandStopChainToLegs(candidateStops, 'circular', 45);
      if (
        expanded.length === m &&
        expanded.every((exp, idx) => {
          const legAtIdx = legs[idx];
          return (
            legAtIdx !== undefined &&
            exp.originId === legAtIdx.originId &&
            exp.destinationId === legAtIdx.destinationId
          );
        })
      ) {
        return {
          structureMode: 'chain',
          loopPattern: 'circular',
          stopAirportIds: candidateStops,
          customLegs: [],
        };
      }
    }
  }

  return {
    structureMode: 'custom',
    loopPattern: 'out_and_back',
    stopAirportIds: legs[0] ? [legs[0].originId, legs[0].destinationId] : [],
    customLegs: legs.map((l, idx) => ({
      id: `cleg-${String(idx + 1)}`,
      originId: l.originId,
      destinationId: l.destinationId,
      dwellMinutes: l.dwellMinutes,
    })),
  };
}

/**
 * Timezone-symmetric decompiler from authoritative UTC `RotationTemplate[]` into `RotationWaveDraft[]`.
 * Groups rotations sharing identical leg `serviceId` sequence, intra-leg dwells, and clock-face `HH:MM`
 * in `referenceTimezone` into one Wave with its exact 7-day `operatingDays` mask.
 */
export function decompileScheduleToWaves(params: {
  readonly rotations: readonly RotationTemplate[];
  readonly serviceEndpointsById: ReadonlyMap<
    string,
    { readonly originId: string; readonly destinationId: string }
  >;
  readonly airportById: ReadonlyMap<string, PublicAirportView>;
  readonly referenceTimezone?: WaveReferenceTimezone;
  readonly lockMode?: TimeLockMode;
  readonly blockMinutesByServiceId?: ReadonlyMap<string, number>;
  readonly fallbackBlockMinutes?: number;
  readonly minTurnaroundMinutes?: number;
}): readonly RotationWaveDraft[] {
  const referenceTimezone = params.referenceTimezone ?? 'origin_local';
  const lockMode = params.lockMode ?? 'departure';
  const minTurnaround = params.minTurnaroundMinutes ?? 30;
  const fallbackBlock = params.fallbackBlockMinutes ?? 120;

  interface WaveAccumulator {
    readonly legPairs: readonly {
      readonly originId: string;
      readonly destinationId: string;
      readonly dwellMinutes: number;
    }[];
    readonly lockedLocalHour: number;
    readonly lockedLocalMinute: number;
    readonly days: [boolean, boolean, boolean, boolean, boolean, boolean, boolean];
    readonly firstUtcMinute: number;
  }

  const groups = new Map<string, WaveAccumulator>();

  for (const rot of params.rotations) {
    if (rot.legs.length === 0) continue;
    const legPairs: {
      readonly originId: string;
      readonly destinationId: string;
      readonly dwellMinutes: number;
    }[] = [];
    let resolvable = true;
    for (const leg of rot.legs) {
      const ep = params.serviceEndpointsById.get(leg.serviceId);
      if (!ep) {
        resolvable = false;
        break;
      }
      legPairs.push({
        originId: ep.originId,
        destinationId: ep.destinationId,
        dwellMinutes: Math.max(minTurnaround, leg.dwellAfterArrivalMinutes),
      });
    }
    if (!resolvable || legPairs.length === 0) continue;

    const firstLeg = rot.legs[0];
    const firstPair = legPairs[0];
    if (!firstLeg || !firstPair) continue;
    const origAp = params.airportById.get(firstPair.originId);
    const destAp = params.airportById.get(firstPair.destinationId);
    const firstBlock = params.blockMinutesByServiceId?.get(firstLeg.serviceId) ?? fallbackBlock;

    const projected = projectUtcDepartureToWaveLock({
      departureMinuteOfWeekUtc: rot.departureMinuteOfWeek,
      lockMode,
      referenceTimezone,
      originUtcOffsetMinutes: origAp?.utcOffsetMinutes ?? 0,
      destinationUtcOffsetMinutes: destAp?.utcOffsetMinutes ?? 0,
      firstLegBlockMinutes: firstBlock,
    });

    const legSig = rot.legs
      .map(
        (l) =>
          `${l.serviceId}:${String(Math.max(minTurnaround, l.dwellAfterArrivalMinutes))}`,
      )
      .join('|');
    const groupKey = `${legSig}@${String(projected.lockedLocalHour)}:${String(projected.lockedLocalMinute)}`;

    const existing = groups.get(groupKey);
    if (existing) {
      existing.days[projected.dayIndex] = true;
    } else {
      const days: [boolean, boolean, boolean, boolean, boolean, boolean, boolean] = [
        false,
        false,
        false,
        false,
        false,
        false,
        false,
      ];
      days[projected.dayIndex] = true;
      groups.set(groupKey, {
        legPairs,
        lockedLocalHour: projected.lockedLocalHour,
        lockedLocalMinute: projected.lockedLocalMinute,
        days,
        firstUtcMinute: rot.departureMinuteOfWeek,
      });
    }
  }

  const orderedGroups = [...groups.values()].sort(
    (a, b) =>
      a.lockedLocalHour * 60 +
        a.lockedLocalMinute -
        (b.lockedLocalHour * 60 + b.lockedLocalMinute) ||
      a.firstUtcMinute - b.firstUtcMinute,
  );

  return orderedGroups.map((grp, idx) => {
    const structure = inferWaveStructureFromLegPairs(grp.legPairs);
    return {
      waveId: `wave-${String(idx + 1)}`,
      structureMode: structure.structureMode,
      loopPattern: structure.loopPattern,
      stopAirportIds: structure.stopAirportIds,
      customLegs: structure.customLegs,
      legDwells: grp.legPairs.map((l) => l.dwellMinutes),
      lockMode,
      referenceTimezone,
      lockedLocalHour: grp.lockedLocalHour,
      lockedLocalMinute: grp.lockedLocalMinute,
      operatingDays: grp.days,
      cascadeDwellChanges: true,
    };
  });
}

export interface WaveLegTimingRow {
  readonly legIndex: number;
  readonly legId: string;
  readonly pairKey: string;
  readonly originId: string;
  readonly destinationId: string;
  readonly originIata: string;
  readonly destinationIata: string;
  readonly originUtcOffsetMinutes: number;
  readonly destinationUtcOffsetMinutes: number;
  readonly serviceId: string;
  readonly blockMinutes: number;
  readonly depLocalHour: number;
  readonly depLocalMinute: number;
  readonly depDayDelta: number;
  readonly arrLocalHour: number;
  readonly arrLocalMinute: number;
  readonly arrDayDelta: number;
  readonly dwellMinutes: number;
  readonly minTurnaroundMinutes: number;
  readonly isFinalLeg: boolean;
  readonly isBaseTurnaround: boolean;
  readonly exceedsThroughDwellMax: boolean;
}

export interface WaveLegTimingTable {
  readonly rows: readonly WaveLegTimingRow[];
  readonly totalBlockMinutes: number;
  readonly totalDwellMinutes: number;
  readonly totalCycleMinutes: number;
  readonly exceeds24Hours: boolean;
  readonly hasThroughDwellViolation: boolean;
}

/**
 * Computes unwrapped per-leg Local Departure `HH:MM (+d)`, Local Arrival `HH:MM (+d)`,
 * block duration, post-arrival dwell, and `> 24h` / `> 180m` through-dwell flags for a Wave.
 */
export function computeWaveLegTimings(params: {
  readonly wave: RotationWaveDraft;
  readonly airportById: ReadonlyMap<string, PublicAirportView>;
  readonly resolvedServices: readonly ResolvedDraftService[];
  readonly minTurnaroundMinutes: number;
  readonly maintenanceBaseId?: string;
  readonly fallbackBlockMinutes?: number;
}): WaveLegTimingTable {
  const legs = expandWaveDraftLegs(params.wave, params.minTurnaroundMinutes);
  if (legs.length === 0) {
    return {
      rows: [],
      totalBlockMinutes: 0,
      totalDwellMinutes: 0,
      totalCycleMinutes: 0,
      exceeds24Hours: false,
      hasThroughDwellViolation: false,
    };
  }

  const svcByPair = new Map<string, ResolvedDraftService>();
  for (const svc of params.resolvedServices) {
    svcByPair.set(svc.pairKey, svc);
  }
  const fallbackBlock = params.fallbackBlockMinutes ?? 120;

  const firstLeg = legs[0];
  if (!firstLeg) {
    return {
      rows: [],
      totalBlockMinutes: 0,
      totalDwellMinutes: 0,
      totalCycleMinutes: 0,
      exceeds24Hours: false,
      hasThroughDwellViolation: false,
    };
  }
  const firstOrig = params.airportById.get(firstLeg.originId);
  const firstDest = params.airportById.get(firstLeg.destinationId);
  const firstOrigOffset = firstOrig?.utcOffsetMinutes ?? 0;
  const firstDestOffset = firstDest?.utcOffsetMinutes ?? 0;
  const firstBlock = svcByPair.get(firstLeg.pairKey)?.blockMinutes ?? fallbackBlock;

  // Use reference day 0 in unwrapped absolute minutes to compute exact calendar day deltas (+1d, -1d, etc.)
  const refOffset =
    params.wave.referenceTimezone === 'utc'
      ? 0
      : params.wave.lockMode === 'departure'
        ? firstOrigOffset
        : firstDestOffset;
  const anchorRefAbs = params.wave.lockedLocalHour * 60 + params.wave.lockedLocalMinute;
  const anchorUtcAbs = anchorRefAbs - refOffset;
  const rotStartUtcAbs =
    params.wave.lockMode === 'departure' ? anchorUtcAbs : anchorUtcAbs - firstBlock;
  const baseOriginCalendarDay = Math.floor((rotStartUtcAbs + firstOrigOffset) / MINUTES_PER_DAY);

  let cursorUtcAbs = rotStartUtcAbs;
  let totalBlockMinutes = 0;
  let totalDwellMinutes = 0;
  let hasThroughDwellViolation = false;
  const rows: WaveLegTimingRow[] = [];

  for (let i = 0; i < legs.length; i += 1) {
    const leg = legs[i];
    if (!leg) continue;
    const origAp = params.airportById.get(leg.originId);
    const destAp = params.airportById.get(leg.destinationId);
    const origOffset = origAp?.utcOffsetMinutes ?? 0;
    const destOffset = destAp?.utcOffsetMinutes ?? 0;
    const svc = svcByPair.get(leg.pairKey);
    const blockMinutes = svc?.blockMinutes ?? fallbackBlock;
    const dwellMinutes = Math.max(params.minTurnaroundMinutes, leg.dwellAfterArrivalMinutes);

    const depUtcAbs = cursorUtcAbs;
    const arrUtcAbs = depUtcAbs + blockMinutes;

    const depLocalAbs = depUtcAbs + origOffset;
    const depLocalDay = Math.floor(depLocalAbs / MINUTES_PER_DAY);
    const depLocalMinOfDay = floorMod(depLocalAbs, MINUTES_PER_DAY);

    const arrLocalAbs = arrUtcAbs + destOffset;
    const arrLocalDay = Math.floor(arrLocalAbs / MINUTES_PER_DAY);
    const arrLocalMinOfDay = floorMod(arrLocalAbs, MINUTES_PER_DAY);

    const isFinalLeg = i === legs.length - 1;
    const exceedsThroughDwellMax = !isFinalLeg && dwellMinutes > MAX_THROUGH_DWELL_MINUTES;
    if (exceedsThroughDwellMax) {
      hasThroughDwellViolation = true;
    }

    rows.push({
      legIndex: i,
      legId: leg.legId,
      pairKey: leg.pairKey,
      originId: leg.originId,
      destinationId: leg.destinationId,
      originIata: origAp?.iataCode ?? leg.originId,
      destinationIata: destAp?.iataCode ?? leg.destinationId,
      originUtcOffsetMinutes: origOffset,
      destinationUtcOffsetMinutes: destOffset,
      serviceId: svc?.serviceId ?? leg.pairKey,
      blockMinutes,
      depLocalHour: Math.floor(depLocalMinOfDay / 60),
      depLocalMinute: depLocalMinOfDay % 60,
      depDayDelta: depLocalDay - baseOriginCalendarDay,
      arrLocalHour: Math.floor(arrLocalMinOfDay / 60),
      arrLocalMinute: arrLocalMinOfDay % 60,
      arrDayDelta: arrLocalDay - baseOriginCalendarDay,
      dwellMinutes,
      minTurnaroundMinutes: params.minTurnaroundMinutes,
      isFinalLeg,
      isBaseTurnaround:
        params.maintenanceBaseId !== undefined
          ? leg.destinationId === params.maintenanceBaseId
          : isFinalLeg,
      exceedsThroughDwellMax,
    });

    totalBlockMinutes += blockMinutes;
    totalDwellMinutes += dwellMinutes;
    cursorUtcAbs = arrUtcAbs + dwellMinutes;
  }

  const totalCycleMinutes = totalBlockMinutes + totalDwellMinutes;
  return {
    rows,
    totalBlockMinutes,
    totalDwellMinutes,
    totalCycleMinutes,
    exceeds24Hours: totalCycleMinutes > MINUTES_PER_DAY,
    hasThroughDwellViolation,
  };
}

/**
 * Applies a Post-Arrival Dwell edit on Stop `legIndex` (`0..M-1`), enforcing `>= minTurnaroundMinutes`:
 * - When `wave.cascadeDwellChanges` is `true` (or editing the final leg): shifts all downstream legs naturally.
 * - When `wave.cascadeDwellChanges` is `false` (and `legIndex < M - 1`): absorbs `-delta` slack from Stop `legIndex + 1`
 *   (clamped to `>= minTurnaroundMinutes`) so legs `legIndex + 2 .. M` stay fixed where slack permits.
 */
export function applyWaveLegDwellEdit(
  wave: RotationWaveDraft,
  legIndex: number,
  requestedDwellMinutes: number,
  minTurnaroundMinutes: number,
): RotationWaveDraft {
  const currentDwells = [...syncWaveLegDwells(wave, minTurnaroundMinutes)];
  if (legIndex < 0 || legIndex >= currentDwells.length) {
    return wave;
  }
  const clampedNew = Math.max(
    minTurnaroundMinutes,
    Math.round(Number.isFinite(requestedDwellMinutes) ? requestedDwellMinutes : minTurnaroundMinutes),
  );
  const oldDwell = currentDwells[legIndex] ?? minTurnaroundMinutes;
  const delta = clampedNew - oldDwell;
  currentDwells[legIndex] = clampedNew;

  if (!wave.cascadeDwellChanges && legIndex + 1 < currentDwells.length) {
    const nextOld = currentDwells[legIndex + 1] ?? minTurnaroundMinutes;
    currentDwells[legIndex + 1] = Math.max(minTurnaroundMinutes, nextOld - delta);
  }

  const nextCustomLegs =
    wave.structureMode === 'custom'
      ? wave.customLegs.map((cl, idx) => ({
          ...cl,
          dwellMinutes: currentDwells[idx] ?? cl.dwellMinutes,
        }))
      : wave.customLegs;

  return {
    ...wave,
    legDwells: currentDwells,
    customLegs: nextCustomLegs,
  };
}

/**
 * Applies a direct Local Departure `HH:MM` edit on Leg `legIndex` (`0..M-1`):
 * - For `legIndex === 0`: updates the Wave's departure clock-face time (and when Cascade is OFF, absorbs slack at Stop 0).
 * - For `legIndex >= 1`: recomputes Stop `legIndex - 1`'s post-arrival dwell (`>= minTurnaroundMinutes`) and cascades/absorbs per `wave.cascadeDwellChanges`.
 */
export function applyWaveLegLocalDepartureEdit(params: {
  readonly wave: RotationWaveDraft;
  readonly legIndex: number;
  readonly newLocalHour: number;
  readonly newLocalMinute: number;
  readonly timingRows: readonly WaveLegTimingRow[];
  readonly minTurnaroundMinutes: number;
}): RotationWaveDraft {
  const safeHour = floorMod(Math.trunc(params.newLocalHour), 24);
  const safeMin = floorMod(Math.trunc(params.newLocalMinute), 60);
  const row = params.timingRows[params.legIndex];
  if (!row) return params.wave;

  if (params.legIndex === 0) {
    const oldDepMin = row.depLocalHour * 60 + row.depLocalMinute;
    const newDepMin = safeHour * 60 + safeMin;
    const delta = newDepMin - oldDepMin;
    const currentDwells = [...syncWaveLegDwells(params.wave, params.minTurnaroundMinutes)];
    if (!params.wave.cascadeDwellChanges && currentDwells.length >= 1) {
      currentDwells[0] = Math.max(params.minTurnaroundMinutes, (currentDwells[0] ?? params.minTurnaroundMinutes) - delta);
    }
    const nextHourInRef =
      params.wave.referenceTimezone === 'utc'
        ? floorMod(Math.floor(floorMod(newDepMin - row.originUtcOffsetMinutes, MINUTES_PER_DAY) / 60), 24)
        : safeHour;
    const nextMinInRef =
      params.wave.referenceTimezone === 'utc'
        ? floorMod(newDepMin - row.originUtcOffsetMinutes, MINUTES_PER_DAY) % 60
        : safeMin;
    return {
      ...params.wave,
      lockMode: 'departure',
      lockedLocalHour: nextHourInRef,
      lockedLocalMinute: nextMinInRef,
      legDwells: currentDwells,
    };
  }

  const prevRow = params.timingRows[params.legIndex - 1];
  if (!prevRow) return params.wave;
  const prevArrMin = prevRow.arrLocalHour * 60 + prevRow.arrLocalMinute;
  const targetDepMin = safeHour * 60 + safeMin;
  const rawDiff = floorMod(targetDepMin - prevArrMin, MINUTES_PER_DAY);
  const impliedDwell = Math.max(params.minTurnaroundMinutes, rawDiff);

  return applyWaveLegDwellEdit(
    params.wave,
    params.legIndex - 1,
    impliedDwell,
    params.minTurnaroundMinutes,
  );
}

export function resetWaveDwellsToMinTurnaround(
  wave: RotationWaveDraft,
  minTurnaroundMinutes: number,
): RotationWaveDraft {
  const legs = expandWaveDraftLegs(wave, minTurnaroundMinutes);
  const resetDwells = legs.map(() => minTurnaroundMinutes);
  return {
    ...wave,
    legDwells: resetDwells,
    customLegs:
      wave.structureMode === 'custom'
        ? wave.customLegs.map((cl) => ({ ...cl, dwellMinutes: minTurnaroundMinutes }))
        : wave.customLegs,
  };
}

export type WaveDayConflictKind =
  | 'same_wave_overlap'
  | 'other_wave_overlap'
  | 'maintenance_window'
  | 'frozen_commitment'
  | 'cycle_exceeds_week';

export interface WaveDayPillStatus {
  readonly dayIndex: number;
  readonly selected: boolean;
  readonly canEnable: boolean;
  readonly conflictKind: WaveDayConflictKind | null;
  readonly conflictingDayIndex?: number;
  readonly conflictingRotationId?: string;
}

export interface WaveOccupancyValidationResult {
  readonly cycleMinutes: number;
  readonly exceeds24Hours: boolean;
  readonly maxFixedTimeWeeklyFrequency: number;
  readonly dayStatuses: readonly [
    WaveDayPillStatus,
    WaveDayPillStatus,
    WaveDayPillStatus,
    WaveDayPillStatus,
    WaveDayPillStatus,
    WaveDayPillStatus,
    WaveDayPillStatus,
  ];
  readonly presetAvailability: Readonly<
    Record<
      WeekdayPresetId,
      { readonly valid: boolean; readonly conflictKind: WaveDayConflictKind | null }
    >
  >;
  readonly currentSelectionValid: boolean;
  readonly maxBaseMaintenanceGapMinutes: number;
  readonly meetsMaintenanceRequirement: boolean;
}

function intervalsOverlapOnWeeklyRing(
  startA: number,
  durationA: number,
  startB: number,
  durationB: number,
): boolean {
  if (durationA <= 0 || durationB <= 0) return false;
  if (durationA >= MINUTES_PER_WEEK || durationB >= MINUTES_PER_WEEK) return true;
  const segsA = splitWrappedInterval(startA, startA + durationA);
  const segsB = splitWrappedInterval(startB, startB + durationB);
  for (const a of segsA) {
    for (const b of segsB) {
      if (a.start < b.end && b.start < a.end) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Computes maximum weekly departures on 1 aircraft at a fixed clock-face departure time
 * on the repeating 7-day (`10,080m`) ring, accounting for `> 24h` cycle spacing and `>= 420m` base maintenance.
 */
export function computeMaxFixedTimeWeeklyFrequency(
  cycleMinutes: number,
  maxIntraOrFinalBaseExcessDwellMinutes = 0,
  clockMode?: WorldClockMode,
): number {
  if (cycleMinutes <= 0) return 7;
  if (cycleMinutes >= MINUTES_PER_WEEK) return 0;
  const minDayStep = Math.max(1, Math.ceil(cycleMinutes / MINUTES_PER_DAY));
  let maxDays = Math.floor(7 / minDayStep);
  if (maxDays <= 0) return 0;
  if (!requiresWeeklyBaseMaintenanceWindow(clockMode)) {
    return maxDays;
  }

  // Verify at least one gap around the 7-day circle provides >= 420m base maintenance
  while (maxDays > 0) {
    const largestDayGap = 7 - (maxDays - 1) * minDayStep;
    const freeGapMinutes = largestDayGap * MINUTES_PER_DAY - cycleMinutes;
    if (
      maxIntraOrFinalBaseExcessDwellMinutes >= MIN_MAINTENANCE_WINDOW_MINUTES ||
      freeGapMinutes + maxIntraOrFinalBaseExcessDwellMinutes >= MIN_MAINTENANCE_WINDOW_MINUTES
    ) {
      return maxDays;
    }
    maxDays -= 1;
  }
  return 0;
}

interface CompiledSpanForOccupancy {
  readonly rotationId: string;
  readonly startUtc: number;
  readonly duration: number;
  readonly endAirportId: string | undefined;
  readonly finalBaseExcessDwell: number;
  readonly maxIntraBaseIdle: number;
}

function evaluateCombinedMaintenanceGap(
  spans: readonly CompiledSpanForOccupancy[],
  maintenanceBaseId: string | undefined,
): number {
  if (spans.length === 0) return MINUTES_PER_WEEK;
  const sorted = [...spans].sort((a, b) => a.startUtc - b.startUtc);
  let maxIdle = 0;
  for (let i = 0; i < sorted.length; i += 1) {
    const cur = sorted[i];
    const next = sorted[(i + 1) % sorted.length];
    if (!cur || !next) continue;
    if (cur.maxIntraBaseIdle > maxIdle) {
      maxIdle = cur.maxIntraBaseIdle;
    }
    const freeGap =
      i + 1 < sorted.length
        ? next.startUtc - (cur.startUtc + cur.duration)
        : MINUTES_PER_WEEK - (cur.startUtc + cur.duration) + next.startUtc;
    if (!maintenanceBaseId || cur.endAirportId === maintenanceBaseId) {
      const candidateIdle = freeGap + cur.finalBaseExcessDwell;
      if (candidateIdle > maxIdle) {
        maxIdle = candidateIdle;
      }
    }
  }
  return maxIdle;
}

function compileOtherRotationsToOccupancySpans(params: {
  readonly rotations: readonly RotationTemplate[];
  readonly blockMinutesByServiceId: ReadonlyMap<string, number>;
  readonly destinationByServiceId: ReadonlyMap<string, string>;
  readonly fallbackBlockMinutes: number;
  readonly minTurnaroundMinutes: number;
  readonly maintenanceBaseId?: string;
}): readonly CompiledSpanForOccupancy[] {
  return params.rotations.map((rot) => {
    let duration = 0;
    let maxIntraBaseIdle = 0;
    let lastDest: string | undefined;
    let lastDwell = params.minTurnaroundMinutes;
    for (let i = 0; i < rot.legs.length; i += 1) {
      const leg = rot.legs[i];
      if (!leg) continue;
      const blk =
        (params.blockMinutesByServiceId.get(leg.serviceId) ?? params.fallbackBlockMinutes) +
        (leg.extraFlightMinutes ?? 0);
      const dwell = Math.max(params.minTurnaroundMinutes, leg.dwellAfterArrivalMinutes);
      duration += blk + dwell;
      lastDest = params.destinationByServiceId.get(leg.serviceId);
      lastDwell = dwell;
      if (
        i + 1 < rot.legs.length &&
        params.maintenanceBaseId &&
        lastDest === params.maintenanceBaseId
      ) {
        const excess = Math.max(0, dwell - params.minTurnaroundMinutes);
        if (excess > maxIntraBaseIdle) maxIntraBaseIdle = excess;
      }
    }
    return {
      rotationId: rot.rotationId,
      startUtc: rot.departureMinuteOfWeek,
      duration,
      endAirportId: lastDest,
      finalBaseExcessDwell:
        !params.maintenanceBaseId || lastDest === params.maintenanceBaseId
          ? Math.max(0, lastDwell - params.minTurnaroundMinutes)
          : 0,
      maxIntraBaseIdle,
    };
  });
}

/**
 * Circular `10,080m` weekly occupancy validator for arbitrary non-daily weekday selection.
 * Checks each weekday `0..6` and Quick Preset against:
 * 1. `> 24h` (`1,440m`) self-overlap within the same Wave (adjacent-day AND `Sun -> Mon` wrap),
 * 2. Cross-Wave collisions against `otherWavesRotations` on the same aircraft,
 * 3. Contiguous `>= 420m` Base Maintenance reserve at `maintenanceBaseId`,
 * 4. Frozen commitments (`frozenWeekIntervalsUtc`).
 */
export function validateWaveDayOccupancy(params: {
  readonly wave: RotationWaveDraft;
  readonly otherWavesRotations: readonly RotationTemplate[];
  readonly airportById: ReadonlyMap<string, PublicAirportView>;
  readonly resolvedServices: readonly ResolvedDraftService[];
  readonly blockMinutesByServiceId: ReadonlyMap<string, number>;
  readonly destinationByServiceId: ReadonlyMap<string, string>;
  readonly minTurnaroundMinutes: number;
  readonly maintenanceBaseId?: string;
  readonly fallbackBlockMinutes?: number;
  readonly frozenWeekIntervalsUtc?: readonly {
    readonly startWeekMin: number;
    readonly durationMinutes: number;
  }[];
  readonly clockMode?: WorldClockMode;
}): WaveOccupancyValidationResult {
  const fallbackBlock = params.fallbackBlockMinutes ?? 120;
  const requireBaseMaintenance = requiresWeeklyBaseMaintenanceWindow(params.clockMode);
  const legs = expandWaveDraftLegs(params.wave, params.minTurnaroundMinutes);
  const svcByPair = new Map<string, ResolvedDraftService>();
  for (const s of params.resolvedServices) {
    svcByPair.set(s.pairKey, s);
  }

  let cycleMinutes = 0;
  let maxIntraBaseIdle = 0;
  let finalDestId: string | undefined;
  let finalDwell = params.minTurnaroundMinutes;

  for (let i = 0; i < legs.length; i += 1) {
    const leg = legs[i];
    if (!leg) continue;
    const blk = svcByPair.get(leg.pairKey)?.blockMinutes ?? fallbackBlock;
    const dwell = Math.max(params.minTurnaroundMinutes, leg.dwellAfterArrivalMinutes);
    cycleMinutes += blk + dwell;
    finalDestId = leg.destinationId;
    finalDwell = dwell;
    if (
      i + 1 < legs.length &&
      params.maintenanceBaseId &&
      leg.destinationId === params.maintenanceBaseId
    ) {
      const excess = Math.max(0, dwell - params.minTurnaroundMinutes);
      if (excess > maxIntraBaseIdle) maxIntraBaseIdle = excess;
    }
  }

  const finalBaseExcessDwell =
    !params.maintenanceBaseId || finalDestId === params.maintenanceBaseId
      ? Math.max(0, finalDwell - params.minTurnaroundMinutes)
      : 0;
  const maxBaseExcess = Math.max(maxIntraBaseIdle, finalBaseExcessDwell);
  const maxFixedTimeWeeklyFrequency = computeMaxFixedTimeWeeklyFrequency(
    cycleMinutes,
    maxBaseExcess,
    params.clockMode,
  );

  const firstLeg = legs[0];
  const origOffset = firstLeg ? (params.airportById.get(firstLeg.originId)?.utcOffsetMinutes ?? 0) : 0;
  const destOffset = firstLeg
    ? (params.airportById.get(firstLeg.destinationId)?.utcOffsetMinutes ?? 0)
    : 0;
  const firstBlock = firstLeg ? (svcByPair.get(firstLeg.pairKey)?.blockMinutes ?? fallbackBlock) : fallbackBlock;

  const dayStartUtc: number[] = [];
  for (let d = 0; d < 7; d += 1) {
    dayStartUtc.push(
      computeWaveUtcDepartureMinute({
        dayIndex: d,
        lockedLocalHour: params.wave.lockedLocalHour,
        lockedLocalMinute: params.wave.lockedLocalMinute,
        lockMode: params.wave.lockMode,
        referenceTimezone: params.wave.referenceTimezone,
        originUtcOffsetMinutes: origOffset,
        destinationUtcOffsetMinutes: destOffset,
        firstLegBlockMinutes: firstBlock,
      }),
    );
  }

  const otherSpans = compileOtherRotationsToOccupancySpans({
    rotations: params.otherWavesRotations,
    blockMinutesByServiceId: params.blockMinutesByServiceId,
    destinationByServiceId: params.destinationByServiceId,
    fallbackBlockMinutes: fallbackBlock,
    minTurnaroundMinutes: params.minTurnaroundMinutes,
    ...(params.maintenanceBaseId !== undefined
      ? { maintenanceBaseId: params.maintenanceBaseId }
      : {}),
  });

  const frozenSpans = params.frozenWeekIntervalsUtc ?? [];

  const makeWaveSpan = (d: number): CompiledSpanForOccupancy => ({
    rotationId: `CAND_D${String(d + 1)}`,
    startUtc: dayStartUtc[d] ?? 0,
    duration: cycleMinutes,
    endAirportId: finalDestId,
    finalBaseExcessDwell,
    maxIntraBaseIdle,
  });

  const evaluateMask = (
    mask: WeekdayFlags,
  ): {
    readonly valid: boolean;
    readonly conflictKind: WaveDayConflictKind | null;
    readonly maxBaseGap: number;
  } => {
    const activeDays = weekdayFlagsToIndices(mask);
    if (activeDays.length === 0) {
      const gap = evaluateCombinedMaintenanceGap(otherSpans, params.maintenanceBaseId);
      return { valid: true, conflictKind: null, maxBaseGap: gap };
    }
    if (cycleMinutes >= MINUTES_PER_WEEK) {
      return { valid: false, conflictKind: 'cycle_exceeds_week', maxBaseGap: 0 };
    }
    for (const d of activeDays) {
      const startD = dayStartUtc[d] ?? 0;
      for (const frz of frozenSpans) {
        if (intervalsOverlapOnWeeklyRing(startD, cycleMinutes, frz.startWeekMin, frz.durationMinutes)) {
          return { valid: false, conflictKind: 'frozen_commitment', maxBaseGap: 0 };
        }
      }
      for (const other of otherSpans) {
        if (intervalsOverlapOnWeeklyRing(startD, cycleMinutes, other.startUtc, other.duration)) {
          return { valid: false, conflictKind: 'other_wave_overlap', maxBaseGap: 0 };
        }
      }
    }
    for (let i = 0; i < activeDays.length; i += 1) {
      for (let j = i + 1; j < activeDays.length; j += 1) {
        const d1 = activeDays[i] ?? 0;
        const d2 = activeDays[j] ?? 0;
        if (
          intervalsOverlapOnWeeklyRing(
            dayStartUtc[d1] ?? 0,
            cycleMinutes,
            dayStartUtc[d2] ?? 0,
            cycleMinutes,
          )
        ) {
          return { valid: false, conflictKind: 'same_wave_overlap', maxBaseGap: 0 };
        }
      }
    }
    const allSpans = [...otherSpans, ...activeDays.map(makeWaveSpan)];
    const maxBaseGap = evaluateCombinedMaintenanceGap(allSpans, params.maintenanceBaseId);
    if (requireBaseMaintenance && cycleMinutes > 0 && maxBaseGap < MIN_MAINTENANCE_WINDOW_MINUTES) {
      return { valid: false, conflictKind: 'maintenance_window', maxBaseGap };
    }
    return { valid: true, conflictKind: null, maxBaseGap };
  };

  const currentEval = evaluateMask(params.wave.operatingDays);
  const selectedIndices = weekdayFlagsToIndices(params.wave.operatingDays);

  const dayStatuses: WaveDayPillStatus[] = [];
  for (let d = 0; d < 7; d += 1) {
    const selected = Boolean(params.wave.operatingDays[d]);
    const startD = dayStartUtc[d] ?? 0;

    if (cycleMinutes >= MINUTES_PER_WEEK) {
      dayStatuses.push({
        dayIndex: d,
        selected,
        canEnable: false,
        conflictKind: 'cycle_exceeds_week',
      });
      continue;
    }

    // 1. Frozen commitment check
    const hitsFrozen = frozenSpans.some((frz) =>
      intervalsOverlapOnWeeklyRing(startD, cycleMinutes, frz.startWeekMin, frz.durationMinutes),
    );
    if (hitsFrozen) {
      dayStatuses.push({
        dayIndex: d,
        selected,
        canEnable: false,
        conflictKind: 'frozen_commitment',
      });
      continue;
    }

    // 2. Cross-wave overlap check
    const conflictingOther = otherSpans.find((other) =>
      intervalsOverlapOnWeeklyRing(startD, cycleMinutes, other.startUtc, other.duration),
    );
    if (conflictingOther) {
      dayStatuses.push({
        dayIndex: d,
        selected,
        canEnable: false,
        conflictKind: 'other_wave_overlap',
        conflictingRotationId: conflictingOther.rotationId,
      });
      continue;
    }

    // 3. Same-wave overlap against other currently selected days
    const conflictingDay = selectedIndices.find(
      (otherDay) =>
        otherDay !== d &&
        intervalsOverlapOnWeeklyRing(
          startD,
          cycleMinutes,
          dayStartUtc[otherDay] ?? 0,
          cycleMinutes,
        ),
    );
    if (conflictingDay !== undefined) {
      dayStatuses.push({
        dayIndex: d,
        selected,
        canEnable: false,
        conflictKind: 'same_wave_overlap',
        conflictingDayIndex: conflictingDay,
      });
      continue;
    }

    // 4. Base maintenance window check when enabling (or keeping) day d
    const testMask = indicesToWeekdayFlags(
      selected ? selectedIndices : [...selectedIndices, d],
    );
    const allSpans = [...otherSpans, ...weekdayFlagsToIndices(testMask).map(makeWaveSpan)];
    const gap = evaluateCombinedMaintenanceGap(allSpans, params.maintenanceBaseId);
    if (requireBaseMaintenance && cycleMinutes > 0 && gap < MIN_MAINTENANCE_WINDOW_MINUTES) {
      dayStatuses.push({
        dayIndex: d,
        selected,
        canEnable: false,
        conflictKind: 'maintenance_window',
      });
      continue;
    }

    dayStatuses.push({
      dayIndex: d,
      selected,
      canEnable: true,
      conflictKind: null,
    });
  }

  const presetAvailability = {
    daily: evaluateMask(WEEKDAY_PRESETS.daily),
    weekdays: evaluateMask(WEEKDAY_PRESETS.weekdays),
    mwf: evaluateMask(WEEKDAY_PRESETS.mwf),
    tts: evaluateMask(WEEKDAY_PRESETS.tts),
    mon_thu: evaluateMask(WEEKDAY_PRESETS.mon_thu),
    weekend: evaluateMask(WEEKDAY_PRESETS.weekend),
    clear: { valid: true, conflictKind: null as WaveDayConflictKind | null },
  };

  return {
    cycleMinutes,
    exceeds24Hours: cycleMinutes > MINUTES_PER_DAY,
    maxFixedTimeWeeklyFrequency,
    dayStatuses: dayStatuses as unknown as WaveOccupancyValidationResult['dayStatuses'],
    presetAvailability: {
      daily: {
        valid: presetAvailability.daily.valid,
        conflictKind: presetAvailability.daily.conflictKind,
      },
      weekdays: {
        valid: presetAvailability.weekdays.valid,
        conflictKind: presetAvailability.weekdays.conflictKind,
      },
      mwf: {
        valid: presetAvailability.mwf.valid,
        conflictKind: presetAvailability.mwf.conflictKind,
      },
      tts: {
        valid: presetAvailability.tts.valid,
        conflictKind: presetAvailability.tts.conflictKind,
      },
      mon_thu: {
        valid: presetAvailability.mon_thu.valid,
        conflictKind: presetAvailability.mon_thu.conflictKind,
      },
      weekend: {
        valid: presetAvailability.weekend.valid,
        conflictKind: presetAvailability.weekend.conflictKind,
      },
      clear: presetAvailability.clear,
    },
    currentSelectionValid:
      countActiveWeekdays(params.wave.operatingDays) > 0 && currentEval.valid,
    maxBaseMaintenanceGapMinutes: currentEval.maxBaseGap,
    meetsMaintenanceRequirement:
      !requireBaseMaintenance ||
      cycleMinutes === 0 ||
      currentEval.maxBaseGap >= MIN_MAINTENANCE_WINDOW_MINUTES,
  };
}

/**
 * Selects a conflict-free default weekday mask when a route's cycle exceeds `24h` (or collides with
 * sibling waves / `>= 420m` base maintenance), preferring `MWF (3x/wk)` for `24h-48h`, `Mon/Thu (2x/wk)`
 * for `48h-72h`, and greedy maximum valid weekday subset otherwise.
 */
export function chooseDefaultCadenceForWave(params: {
  readonly wave: RotationWaveDraft;
  readonly otherWavesRotations: readonly RotationTemplate[];
  readonly airportById: ReadonlyMap<string, PublicAirportView>;
  readonly resolvedServices: readonly ResolvedDraftService[];
  readonly blockMinutesByServiceId: ReadonlyMap<string, number>;
  readonly destinationByServiceId: ReadonlyMap<string, string>;
  readonly minTurnaroundMinutes: number;
  readonly maintenanceBaseId?: string;
  readonly fallbackBlockMinutes?: number;
  readonly clockMode?: WorldClockMode;
}): WeekdayFlags {
  const probe = validateWaveDayOccupancy({
    ...params,
    wave: { ...params.wave, operatingDays: WEEKDAY_PRESETS.clear },
  });

  if (probe.cycleMinutes >= MINUTES_PER_WEEK) {
    return WEEKDAY_PRESETS.clear;
  }

  const candidateOrders: readonly WeekdayFlags[] =
    probe.cycleMinutes > 2 * MINUTES_PER_DAY
      ? [
          WEEKDAY_PRESETS.mon_thu,
          [false, true, false, false, true, false, false],
          [true, false, false, false, false, false, false],
        ]
      : probe.cycleMinutes > MINUTES_PER_DAY
        ? [
            WEEKDAY_PRESETS.mwf,
            WEEKDAY_PRESETS.tts,
            WEEKDAY_PRESETS.mon_thu,
            [true, false, false, false, false, false, false],
          ]
        : [
            WEEKDAY_PRESETS.daily,
            [true, true, true, true, true, true, false], // Mon-Sat 6x when 7x lacks 420m maintenance
            WEEKDAY_PRESETS.weekdays,
            WEEKDAY_PRESETS.mwf,
            WEEKDAY_PRESETS.tts,
            WEEKDAY_PRESETS.mon_thu,
          ];

  for (const cand of candidateOrders) {
    const check = validateWaveDayOccupancy({
      ...params,
      wave: { ...params.wave, operatingDays: cand },
    });
    if (check.currentSelectionValid) {
      return cand;
    }
  }

  // Fallback: greedily pack valid days from Mon..Sun
  let working: WeekdayFlags = WEEKDAY_PRESETS.clear;
  for (let d = 0; d < 7; d += 1) {
    const check = validateWaveDayOccupancy({
      ...params,
      wave: { ...params.wave, operatingDays: working },
    });
    if (check.dayStatuses[d]?.canEnable) {
      working = indicesToWeekdayFlags([...weekdayFlagsToIndices(working), d]);
    }
  }
  return working;
}

// ============================================================================
// 7-Day Route Coverage Matrix & Multi-Aircraft Stagger Solver
// ============================================================================

export interface ServiceAircraftAssignmentChip {
  readonly chipKey: string;
  readonly kind: 'committed' | 'planned';
  readonly aircraftId?: string;
  readonly planningKey?: string;
  readonly batchRef?: string;
  readonly label: string;
  readonly weeklyFrequency: number;
  readonly isQueued: boolean;
}

export interface ServiceSevenDayCoverage {
  readonly serviceId: string;
  readonly originUtcOffsetMinutes: number;
  readonly dayCounts: readonly [number, number, number, number, number, number, number];
  readonly totalWeeklyFrequency: number;
  readonly assignedAircraft: readonly ServiceAircraftAssignmentChip[];
}

export interface AircraftScheduleSnapshotForCoverage {
  readonly chipKey: string;
  readonly kind: 'committed' | 'planned';
  readonly aircraftId?: string;
  readonly planningKey?: string;
  readonly batchRef?: string;
  readonly label: string;
  readonly isQueued: boolean;
  readonly rotations: readonly RotationTemplate[];
}

/**
 * Aggregates 7-day departure coverage (`Mon..Sun` in **Origin Local Time `UTC±HH:MM`**) and
 * assigned aircraft chips across all committed and planned/queued aircraft operating each `serviceId`.
 */
export function computeServicesSevenDayCoverage(params: {
  readonly services: readonly {
    readonly id: string;
    readonly originId: string;
    readonly destinationId: string;
  }[];
  readonly aircraftSchedules: readonly AircraftScheduleSnapshotForCoverage[];
  readonly airportById: ReadonlyMap<string, PublicAirportView>;
  readonly blockMinutesByServiceId: ReadonlyMap<string, number>;
  readonly fallbackBlockMinutes?: number;
  readonly minTurnaroundByChipKey?: ReadonlyMap<string, number>;
}): ReadonlyMap<string, ServiceSevenDayCoverage> {
  const fallbackBlock = params.fallbackBlockMinutes ?? 120;
  const originOffsetByServiceId = new Map<string, number>();
  const dayCountsByServiceId = new Map<string, [number, number, number, number, number, number, number]>();
  const chipsByServiceId = new Map<string, Map<string, ServiceAircraftAssignmentChip>>();

  for (const svc of params.services) {
    const origOffset = params.airportById.get(svc.originId)?.utcOffsetMinutes ?? 0;
    originOffsetByServiceId.set(svc.id, origOffset);
    dayCountsByServiceId.set(svc.id, [0, 0, 0, 0, 0, 0, 0]);
    chipsByServiceId.set(svc.id, new Map());
  }

  for (const snap of params.aircraftSchedules) {
    const minTurn = params.minTurnaroundByChipKey?.get(snap.chipKey) ?? 30;
    for (const rot of snap.rotations) {
      let cursorUtc = rot.departureMinuteOfWeek;
      for (const leg of rot.legs) {
        const blk = params.blockMinutesByServiceId.get(leg.serviceId) ?? fallbackBlock;
        const dwell = Math.max(minTurn, leg.dwellAfterArrivalMinutes);
        const dayCounts = dayCountsByServiceId.get(leg.serviceId);
        if (dayCounts) {
          const origOffset = originOffsetByServiceId.get(leg.serviceId) ?? 0;
          const localDepWeekMin = floorMod(cursorUtc + origOffset, MINUTES_PER_WEEK);
          const localDayIndex = Math.floor(localDepWeekMin / MINUTES_PER_DAY);
          dayCounts[localDayIndex] = (dayCounts[localDayIndex] ?? 0) + 1;

          const chipMap = chipsByServiceId.get(leg.serviceId);
          if (chipMap) {
            const prevChip = chipMap.get(snap.chipKey);
            chipMap.set(snap.chipKey, {
              chipKey: snap.chipKey,
              kind: snap.kind,
              ...(snap.aircraftId !== undefined ? { aircraftId: snap.aircraftId } : {}),
              ...(snap.planningKey !== undefined ? { planningKey: snap.planningKey } : {}),
              ...(snap.batchRef !== undefined ? { batchRef: snap.batchRef } : {}),
              label: snap.label,
              weeklyFrequency: (prevChip?.weeklyFrequency ?? 0) + 1,
              isQueued: snap.isQueued,
            });
          }
        }
        cursorUtc += blk + dwell;
      }
    }
  }

  const result = new Map<string, ServiceSevenDayCoverage>();
  for (const svc of params.services) {
    const counts = dayCountsByServiceId.get(svc.id) ?? [0, 0, 0, 0, 0, 0, 0];
    const totalWeeklyFrequency = counts.reduce((acc, v) => acc + v, 0);
    const assignedAircraft = [...(chipsByServiceId.get(svc.id)?.values() ?? [])];
    result.set(svc.id, {
      serviceId: svc.id,
      originUtcOffsetMinutes: originOffsetByServiceId.get(svc.id) ?? 0,
      dayCounts: counts,
      totalWeeklyFrequency,
      assignedAircraft,
    });
  }

  return result;
}

export type MultiAircraftCoordinationMode = 'day_stagger' | 'time_bank' | 'manual';

export interface MultiAircraftCandidateInput {
  readonly key: string;
  readonly label: string;
  readonly aircraftRef: AircraftRef;
  readonly aircraftType: AircraftTypeFixture;
  readonly cabinConfig?: AircraftCabinConfig | undefined;
  readonly maintenanceBaseId: string;
  readonly existingRotations: readonly RotationTemplate[];
  readonly existingBlockMinutesByServiceId: ReadonlyMap<string, number>;
  readonly existingDestinationByServiceId: ReadonlyMap<string, string>;
  readonly manualOverride?: {
    readonly operatingDays: WeekdayFlags;
    readonly localHour: number;
    readonly localMinute: number;
  };
}

export interface MultiAircraftPerPlanePlan {
  readonly key: string;
  readonly label: string;
  readonly aircraftRef: AircraftRef;
  readonly assignedDays: WeekdayFlags;
  readonly assignedCount: number;
  readonly localHour: number;
  readonly localMinute: number;
  readonly waveDraft: RotationWaveDraft;
  readonly newRotations: readonly RotationTemplate[];
  readonly combinedRotations: readonly RotationTemplate[];
  readonly occupancy: WaveOccupancyValidationResult;
  readonly utilizationBps: number;
  readonly existingUtilizationBps: number;
}

export interface MultiAircraftAssignmentPlanResult {
  readonly perPlane: readonly MultiAircraftPerPlanePlan[];
  readonly targetDays: WeekdayFlags;
  readonly requestedTargetDayCount: number;
  readonly coveredTargetDayCount: number;
  readonly uncoveredTargetDays: readonly number[];
  readonly combinedDayCounts: readonly [number, number, number, number, number, number, number];
  readonly totalWeeklyDepartures: number;
  readonly allPlanesValid: boolean;
}

/**
 * Computes coordinated multi-aircraft schedules across `1+` checked aircraft at Base `B`
 * supporting:
 * 1. `day_stagger` (distributes ONLY selected `targetDays` across checked aircraft at fixed clock-face time,
 *    avoiding `> 24h` self-overlaps including `Sun -> Mon` wrap, existing waves, and `>= 420m` maintenance violations),
 * 2. `time_bank` (applies selected `targetDays` to each checked aircraft at staggered clock-face hours),
 * 3. `manual` (per-plane weekday pills & `HH:MM` overrides guarded by `validateWaveDayOccupancy`).
 */
export function computeMultiAircraftAssignmentPlan(params: {
  readonly mode: MultiAircraftCoordinationMode;
  readonly targetDays: WeekdayFlags;
  readonly baseLocalHour: number;
  readonly baseLocalMinute: number;
  readonly timeBankStepMinutes: number;
  readonly stopAirportIds: readonly string[];
  readonly loopPattern: RouteLoopPattern;
  readonly legDwells?: readonly number[];
  readonly candidates: readonly MultiAircraftCandidateInput[];
  readonly airportById: ReadonlyMap<string, PublicAirportView>;
  readonly existingOwnServices: readonly RouteServiceView[];
  readonly serviceOverrides: Readonly<Record<string, ServiceDraftOverride>>;
}): MultiAircraftAssignmentPlanResult {
  const targetDayIndices = weekdayFlagsToIndices(params.targetDays);
  const nPlanes = params.candidates.length;

  // Precompute per-plane resolved services, merged block/destination maps, and base wave template
  const planeContexts = params.candidates.map((cand, idx) => {
    const minTurn = cand.aircraftType.turnaroundMinutes;
    const templateWave: RotationWaveDraft = {
      waveId: `multi-wave-${String(idx + 1)}`,
      structureMode: 'chain',
      loopPattern: params.loopPattern,
      stopAirportIds: params.stopAirportIds,
      customLegs: [],
      legDwells:
        params.legDwells && params.legDwells.length > 0
          ? params.legDwells.map((d) => Math.max(minTurn, d))
          : [minTurn, minTurn],
      lockMode: 'departure',
      referenceTimezone: 'origin_local',
      lockedLocalHour: params.baseLocalHour,
      lockedLocalMinute: params.baseLocalMinute,
      operatingDays: WEEKDAY_PRESETS.clear,
      cascadeDwellChanges: true,
    };
    const syncedDwells = syncWaveLegDwells(templateWave, minTurn);
    const baseWave: RotationWaveDraft = { ...templateWave, legDwells: syncedDwells };
    const expandedLegs = expandWaveDraftLegs(baseWave, minTurn);
    const resolvedServices = derivePhysicalServicesForLegs({
      legs: expandedLegs,
      existingOwnServices: params.existingOwnServices,
      airportById: params.airportById,
      aircraftType: cand.aircraftType,
      aircraftCabinConfig: cand.cabinConfig,
      overrides: params.serviceOverrides,
    });
    const blockMap = new Map<string, number>(cand.existingBlockMinutesByServiceId);
    const destMap = new Map<string, string>(cand.existingDestinationByServiceId);
    const serviceIdByPair = new Map<string, string>();
    for (const svc of resolvedServices) {
      blockMap.set(svc.serviceId, svc.blockMinutes);
      destMap.set(svc.serviceId, svc.destinationId);
      serviceIdByPair.set(svc.pairKey, svc.serviceId);
    }
    return {
      cand,
      minTurn,
      baseWave,
      expandedLegs,
      resolvedServices,
      blockMap,
      destMap,
      serviceIdByPair,
    };
  });

  const canPlaneAcceptMask = (
    planeIdx: number,
    mask: WeekdayFlags,
    hour: number,
    minute: number,
  ): WaveOccupancyValidationResult => {
    const ctx = planeContexts[planeIdx] ?? planeContexts[0];
    if (!ctx) {
      throw new Error(`Missing planeContext at index ${String(planeIdx)}`);
    }
    return validateWaveDayOccupancy({
      wave: {
        ...ctx.baseWave,
        lockedLocalHour: hour,
        lockedLocalMinute: minute,
        operatingDays: mask,
      },
      otherWavesRotations: ctx.cand.existingRotations,
      airportById: params.airportById,
      resolvedServices: ctx.resolvedServices,
      blockMinutesByServiceId: ctx.blockMap,
      destinationByServiceId: ctx.destMap,
      minTurnaroundMinutes: ctx.minTurn,
      maintenanceBaseId: ctx.cand.maintenanceBaseId,
    });
  };

  let assignedMasks: WeekdayFlags[] = planeContexts.map(() => WEEKDAY_PRESETS.clear);
  let assignedHours: number[] = planeContexts.map(() => params.baseLocalHour);
  let assignedMinutes: number[] = planeContexts.map(() => params.baseLocalMinute);

  if (nPlanes > 0) {
    if (params.mode === 'manual') {
      assignedMasks = planeContexts.map(
        (ctx) => ctx.cand.manualOverride?.operatingDays ?? WEEKDAY_PRESETS.clear,
      );
      assignedHours = planeContexts.map(
        (ctx) => ctx.cand.manualOverride?.localHour ?? params.baseLocalHour,
      );
      assignedMinutes = planeContexts.map(
        (ctx) => ctx.cand.manualOverride?.localMinute ?? params.baseLocalMinute,
      );
    } else if (params.mode === 'time_bank') {
      const step = Math.max(15, Math.round(params.timeBankStepMinutes));
      for (let p = 0; p < nPlanes; p += 1) {
        const totalMin = floorMod(
          params.baseLocalHour * 60 + params.baseLocalMinute + p * step,
          MINUTES_PER_DAY,
        );
        const h = Math.floor(totalMin / 60);
        const m = totalMin % 60;
        assignedHours[p] = h;
        assignedMinutes[p] = m;

        // Greedily enable every requested target day that is conflict-free on plane p at its staggered hour
        let mask: WeekdayFlags = WEEKDAY_PRESETS.clear;
        for (const d of targetDayIndices) {
          const check = canPlaneAcceptMask(p, mask, h, m);
          if (check.dayStatuses[d]?.canEnable) {
            mask = indicesToWeekdayFlags([...weekdayFlagsToIndices(mask), d]);
          }
        }
        assignedMasks[p] = mask;
      }
    } else {
      // mode === 'day_stagger': bounded branch-and-bound over targetDayIndices (<= 7 days)
      // Objective: (1) maximize covered target days, (2) minimize sum of squared plane day counts (balanced load),
      // (3) deterministic lexicographic plane index order (so 3 empty planes on 7/7 32h -> Mon/Thu, Tue/Fri/Sun, Wed/Sat).
      let bestCovered = -1;
      let bestSumSquares = Number.POSITIVE_INFINITY;
      let bestDaysPerPlane: number[][] = planeContexts.map(() => []);
      let visitedNodes = 0;
      const MAX_SEARCH_NODES = 4096;

      const fullTargetCount = targetDayIndices.length;
      const minQ = Math.floor(fullTargetCount / nPlanes);
      const minRem = fullTargetCount % nPlanes;
      const optimalFullSumSquares =
        minRem * (minQ + 1) * (minQ + 1) + (nPlanes - minRem) * minQ * minQ;

      const currentPerPlane: number[][] = planeContexts.map(() => []);

      const search = (targetPos: number, coveredSoFar: number): boolean => {
        if (visitedNodes >= MAX_SEARCH_NODES) return false;
        visitedNodes += 1;

        const remaining = fullTargetCount - targetPos;
        if (coveredSoFar + remaining < bestCovered) {
          return false; // Branch cannot beat bestCovered
        }

        if (targetPos === fullTargetCount) {
          let sumSq = 0;
          for (const list of currentPerPlane) {
            sumSq += list.length * list.length;
          }
          if (
            coveredSoFar > bestCovered ||
            (coveredSoFar === bestCovered && sumSq < bestSumSquares)
          ) {
            bestCovered = coveredSoFar;
            bestSumSquares = sumSq;
            bestDaysPerPlane = currentPerPlane.map((list) => [...list]);
            if (coveredSoFar === fullTargetCount && sumSq === optimalFullSumSquares) {
              return true;
            }
          }
          return false;
        }

        const day = targetDayIndices[targetPos];
        if (day === undefined) return false;
        const planeOrder = Array.from({ length: nPlanes }, (_, idx) => idx).sort(
          (a, b) =>
            (currentPerPlane[a]?.length ?? 0) - (currentPerPlane[b]?.length ?? 0) || a - b,
        );
        for (const p of planeOrder) {
          const planeDays = currentPerPlane[p];
          if (!planeDays) continue;
          const candidateDays = [...planeDays, day];
          const mask = indicesToWeekdayFlags(candidateDays);
          const check = canPlaneAcceptMask(
            p,
            mask,
            params.baseLocalHour,
            params.baseLocalMinute,
          );
          if (check.currentSelectionValid) {
            planeDays.push(day);
            const hitOptimal = search(targetPos + 1, coveredSoFar + 1);
            planeDays.pop();
            if (hitOptimal) return true;
          }
        }

        // Option to leave `day` unassigned when all checked planes conflict on `day`
        if (coveredSoFar + (remaining - 1) >= bestCovered) {
          return search(targetPos + 1, coveredSoFar);
        }
        return false;
      };

      search(0, 0);
      assignedMasks = bestDaysPerPlane.map((days) => indicesToWeekdayFlags(days));
    }
  }

  const combinedDayCounts: [number, number, number, number, number, number, number] = [
    0, 0, 0, 0, 0, 0, 0,
  ];
  let allPlanesValid = nPlanes > 0;

  const perPlane: MultiAircraftPerPlanePlan[] = planeContexts.map((ctx, p) => {
    const mask = assignedMasks[p] ?? WEEKDAY_PRESETS.clear;
    const hour = assignedHours[p] ?? params.baseLocalHour;
    const minute = assignedMinutes[p] ?? params.baseLocalMinute;
    const waveDraft: RotationWaveDraft = {
      ...ctx.baseWave,
      lockedLocalHour: hour,
      lockedLocalMinute: minute,
      operatingDays: mask,
    };
    const occupancy = canPlaneAcceptMask(p, mask, hour, minute);
    const activeIndices = weekdayFlagsToIndices(mask);
    for (const d of activeIndices) {
      combinedDayCounts[d] = (combinedDayCounts[d] ?? 0) + 1;
    }

    const firstLeg = ctx.expandedLegs[0];
    const origOffset = firstLeg
      ? (params.airportById.get(firstLeg.originId)?.utcOffsetMinutes ?? 0)
      : 0;
    const destOffset = firstLeg
      ? (params.airportById.get(firstLeg.destinationId)?.utcOffsetMinutes ?? 0)
      : 0;
    const firstBlock = firstLeg
      ? (ctx.resolvedServices.find((s) => s.pairKey === firstLeg.pairKey)?.blockMinutes ?? 120)
      : 120;

    // Generate unique rotation prefix avoiding any existing rotation IDs on this tail
    const existingIds = new Set(ctx.cand.existingRotations.map((r) => String(r.rotationId)));
    let waveNum = ctx.cand.existingRotations.length + 1;
    while (existingIds.has(`ROT_MW${String(waveNum)}_D1`)) {
      waveNum += 1;
    }

    const newRotations = compileWaveToRotations({
      wave: waveDraft,
      waveIndex: waveNum - 1,
      aircraftRef: ctx.cand.aircraftRef,
      minTurnaroundMinutes: ctx.minTurn,
      serviceIdByPair: ctx.serviceIdByPair,
      originUtcOffsetMinutes: origOffset,
      destinationUtcOffsetMinutes: destOffset,
      firstLegBlockMinutes: firstBlock,
      rotationPrefix: `ROT_MW${String(waveNum)}`,
    });

    const combinedRotations = [...ctx.cand.existingRotations, ...newRotations].sort(
      (a, b) => a.departureMinuteOfWeek - b.departureMinuteOfWeek,
    );

    const existingUtil = computeAircraftScheduledUtilization({
      rotations: ctx.cand.existingRotations,
      blockMinutesByServiceId: ctx.blockMap,
      fallbackBlockMinutes: firstBlock,
      minTurnaroundMinutes: ctx.minTurn,
    });
    const nextUtil = computeAircraftScheduledUtilization({
      rotations: combinedRotations,
      blockMinutesByServiceId: ctx.blockMap,
      fallbackBlockMinutes: firstBlock,
      minTurnaroundMinutes: ctx.minTurn,
    });

    const planeValid =
      activeIndices.length === 0 ? true : occupancy.currentSelectionValid;
    if (!planeValid) {
      allPlanesValid = false;
    }

    return {
      key: ctx.cand.key,
      label: ctx.cand.label,
      aircraftRef: ctx.cand.aircraftRef,
      assignedDays: mask,
      assignedCount: activeIndices.length,
      localHour: hour,
      localMinute: minute,
      waveDraft,
      newRotations,
      combinedRotations,
      occupancy,
      utilizationBps: nextUtil.utilizationBps,
      existingUtilizationBps: existingUtil.utilizationBps,
    };
  });

  const uncoveredTargetDays = targetDayIndices.filter((d) => (combinedDayCounts[d] ?? 0) === 0);
  const coveredTargetDayCount = targetDayIndices.length - uncoveredTargetDays.length;
  const totalWeeklyDepartures = combinedDayCounts.reduce((acc, v) => acc + v, 0);
  if (totalWeeklyDepartures === 0) {
    allPlanesValid = false;
  }

  return {
    perPlane,
    targetDays: params.targetDays,
    requestedTargetDayCount: targetDayIndices.length,
    coveredTargetDayCount,
    uncoveredTargetDays,
    combinedDayCounts,
    totalWeeklyDepartures,
    allPlanesValid,
  };
}

// ============================================================================
// Default Reachable Destination Picker & Unified Schedule Handoff Resolver
// ============================================================================

const DEFAULT_DEST_MIN_METERS = 500_000;
const DEFAULT_DEST_MAX_METERS = 3_500_000;

function isAirportOperational(ap: PublicAirportView): boolean {
  return ap.movementsPerHour > 0 && ap.movementsPer15Minutes > 0 && ap.longestRunwayMeters > 0;
}

/**
 * Deterministically picks the best reachable hub destination distinct from `baseAirport`
 * so cold-opening Schedule never falls back to `airports[0]` (e.g., `AAA` Anaa Atoll).
 * Prefers operational hubs within 500–3,500 km that pass range & runway compatibility
 * for `aircraftType` (when provided), ranked by `(movementsPerHour DESC, populationCatchment DESC, id ASC)`.
 */
export function pickDefaultDestinationForBase(
  baseAirport: PublicAirportView | undefined | null,
  airports: readonly PublicAirportView[],
  aircraftType?: AircraftTypeFixture | null,
  excludeAirportIds?: ReadonlySet<string>,
  cabinConfig?: AircraftCabinConfig,
): PublicAirportView | null {
  const rankCandidates = (
    ignoreExclusions: boolean,
  ): PublicAirportView | null => {
    let best: PublicAirportView | null = null;
    let bestTier = -1;

    for (const ap of airports) {
      if (baseAirport && ap.id === baseAirport.id) continue;
      if (!ignoreExclusions && excludeAirportIds?.has(ap.id)) continue;

      const operational = isAirportOperational(ap);
      const distMeters = baseAirport ? estimateDistanceMeters(baseAirport, ap) : DEFAULT_DEST_MIN_METERS;
      const inSweetSpot =
        distMeters >= DEFAULT_DEST_MIN_METERS && distMeters <= DEFAULT_DEST_MAX_METERS;

      let runwayOk = operational;
      let rangeOk = true;
      if (aircraftType) {
        runwayOk = checkBaseAirportAircraftCompatibility(ap, aircraftType, cabinConfig).compatible;
        rangeOk = !baseAirport || (distMeters > 0 && distMeters <= aircraftType.rangeMeters);
      }

      const tier =
        operational && runwayOk && rangeOk && inSweetSpot
          ? 4
          : operational && runwayOk && rangeOk
            ? 3
            : operational && inSweetSpot
              ? 2
              : operational
                ? 1
                : 0;

      if (
        best === null ||
        tier > bestTier ||
        (tier === bestTier &&
          (ap.movementsPerHour !== best.movementsPerHour
            ? ap.movementsPerHour > best.movementsPerHour
            : ap.populationCatchment !== best.populationCatchment
              ? ap.populationCatchment > best.populationCatchment
              : ap.id < best.id))
      ) {
        best = ap;
        bestTier = tier;
      }
    }
    return best;
  };

  return rankCandidates(false) ?? rankCandidates(true);
}

/**
 * Orients a pair or stop chain base-first against the player's owned/planned bases.
 * - Single-base pair (e.g. canonical `CAN <-> PEK` with `PEK` as base) -> `[PEK, CAN]`.
 * - Dual-base pair -> honors `directionFilter` (`A_TO_B` / `B_TO_A`), then prefers an
 *   endpoint with an operating tail on this route, then an endpoint with any available tail.
 */
export function orientStopsBaseFirst(params: {
  readonly pair?: ScheduleHandoffPair;
  readonly stopAirportIds?: readonly string[];
  readonly eligibleBaseIds: ReadonlySet<string>;
  readonly operatingBaseIds?: ReadonlySet<string>;
  readonly availableBaseIds?: ReadonlySet<string>;
}): readonly string[] {
  const rawStops =
    params.stopAirportIds && params.stopAirportIds.length >= 2
      ? [...params.stopAirportIds]
      : params.pair
        ? [params.pair.airportAId, params.pair.airportBId]
        : [];

  if (rawStops.length >= 3) {
    const first = rawStops[0] ?? '';
    const last = rawStops[rawStops.length - 1] ?? '';
    if (!params.eligibleBaseIds.has(first) && params.eligibleBaseIds.has(last)) {
      return [...rawStops].reverse();
    }
    return rawStops;
  }

  if (rawStops.length !== 2) {
    return rawStops;
  }

  const a = rawStops[0] ?? '';
  const b = rawStops[1] ?? '';
  if (!a || !b || a === b) return rawStops;

  const aIsBase = params.eligibleBaseIds.has(a);
  const bIsBase = params.eligibleBaseIds.has(b);

  if (aIsBase && !bIsBase) return [a, b];
  if (!aIsBase && bIsBase) return [b, a];

  if (aIsBase && bIsBase) {
    const dir = params.pair?.directionFilter;
    if (dir === 'A_TO_B') return [a, b];
    if (dir === 'B_TO_A') return [b, a];

    const aHasOp = params.operatingBaseIds?.has(a) ?? false;
    const bHasOp = params.operatingBaseIds?.has(b) ?? false;
    if (aHasOp && !bHasOp) return [a, b];
    if (!aHasOp && bHasOp) return [b, a];

    const aHasAvail = params.availableBaseIds?.has(a) ?? false;
    const bHasAvail = params.availableBaseIds?.has(b) ?? false;
    if (aHasAvail && !bHasAvail) return [a, b];
    if (!aHasAvail && bHasAvail) return [b, a];
  }

  return [a, b];
}

export interface ScheduleHandoffAircraftCandidate {
  readonly aircraftSelectKey: string;
  readonly identityKey: string;
  readonly kind: 'committed' | 'planned';
  readonly aircraftRef: AircraftRef;
  readonly baseId: string;
  readonly aircraftType: AircraftTypeFixture | null;
  readonly cabinConfig?: AircraftCabinConfig;
  readonly rotations: readonly RotationTemplate[];
}

export interface ResolvedScheduleHandoff {
  readonly assignmentMode: 'existing' | 'buy_and_schedule';
  readonly aircraftId: string;
  readonly buyTypeId?: string;
  readonly plannedBaseOverrideId: string | null;
  readonly waves: readonly RotationWaveDraft[];
  readonly activeWaveId: string;
  readonly hydratedAircraftKey: string;
  readonly serviceOverrides: Readonly<Record<string, ServiceDraftOverride>>;
}

function makeDefaultWaveDraftForHandoff(
  waveId: string,
  stopAirportIds: readonly string[],
  loopPattern: RouteLoopPattern,
  minTurnaroundMinutes: number,
): RotationWaveDraft {
  const legs = expandStopChainToLegs(stopAirportIds, loopPattern, minTurnaroundMinutes);
  return {
    waveId,
    structureMode: 'chain',
    loopPattern,
    stopAirportIds,
    customLegs: [],
    legDwells: legs.length > 0 ? legs.map(() => minTurnaroundMinutes) : [minTurnaroundMinutes, minTurnaroundMinutes],
    lockMode: 'departure',
    referenceTimezone: 'origin_local',
    lockedLocalHour: 8,
    lockedLocalMinute: 0,
    operatingDays: [true, true, true, true, true, true, true],
    cascadeDwellChanges: true,
  };
}

function buildHandoffSafeWave(params: {
  readonly wave: RotationWaveDraft;
  readonly existingRotations: readonly RotationTemplate[];
  readonly aircraftRef: AircraftRef;
  readonly baseId: string;
  readonly minTurnaroundMinutes: number;
  readonly airportById: ReadonlyMap<string, PublicAirportView>;
  readonly ownServices: readonly RouteServiceView[];
  readonly aircraftType: AircraftTypeFixture | null;
  readonly cabinConfig?: AircraftCabinConfig;
  readonly serviceOverrides: Readonly<Record<string, ServiceDraftOverride>>;
}): RotationWaveDraft {
  const syncedDwells = syncWaveLegDwells(params.wave, params.minTurnaroundMinutes);
  const candidate: RotationWaveDraft = { ...params.wave, legDwells: syncedDwells };
  const legs = expandWaveDraftLegs(candidate, params.minTurnaroundMinutes);
  if (legs.length === 0 || params.airportById.size === 0) return candidate;

  const svcs = derivePhysicalServicesForLegs({
    legs,
    existingOwnServices: params.ownServices,
    airportById: params.airportById,
    aircraftType: params.aircraftType,
    aircraftCabinConfig: params.cabinConfig,
    overrides: params.serviceOverrides,
  });

  const blkMap = new Map<string, number>();
  const dstMap = new Map<string, string>();
  for (const s of params.ownServices) {
    const orig = params.airportById.get(s.originId);
    const dest = params.airportById.get(s.destinationId);
    if (orig && dest) {
      blkMap.set(
        s.id,
        estimateBlockMinutes(
          estimateDistanceMeters(orig, dest),
          params.aircraftType?.cruiseKmh ?? 830,
        ),
      );
      dstMap.set(s.id, s.destinationId);
    }
  }
  for (const s of svcs) {
    blkMap.set(s.serviceId, s.blockMinutes);
    dstMap.set(s.serviceId, s.destinationId);
  }

  const occ = validateWaveDayOccupancy({
    wave: candidate,
    otherWavesRotations: params.existingRotations,
    airportById: params.airportById,
    resolvedServices: svcs,
    blockMinutesByServiceId: blkMap,
    destinationByServiceId: dstMap,
    minTurnaroundMinutes: params.minTurnaroundMinutes,
    maintenanceBaseId: params.baseId,
  });

  if (occ.currentSelectionValid) {
    return candidate;
  }

  const fallbackDays = chooseDefaultCadenceForWave({
    wave: candidate,
    otherWavesRotations: params.existingRotations,
    airportById: params.airportById,
    resolvedServices: svcs,
    blockMinutesByServiceId: blkMap,
    destinationByServiceId: dstMap,
    minTurnaroundMinutes: params.minTurnaroundMinutes,
    maintenanceBaseId: params.baseId,
  });

  if (countActiveWeekdays(fallbackDays) > 0) {
    return { ...candidate, operatingDays: fallbackDays };
  }

  // If 08:00 collides on all 7 days with existing sibling waves, auto-space the new wave's clock-face hour
  if (params.existingRotations.length > 0) {
    const firstLeg = legs[0];
    const origAp = firstLeg ? params.airportById.get(firstLeg.originId) : undefined;
    const destAp = firstLeg ? params.airportById.get(firstLeg.destinationId) : undefined;
    if (origAp && destAp) {
      const prop = proposeAutoSpacedMultiLegSchedule({
        existingRotations: params.existingRotations,
        aircraftRef: params.aircraftRef,
        minTurnaroundMinutes: params.minTurnaroundMinutes,
        legs,
        resolvedServices: svcs,
        firstLegOriginUtcOffsetMinutes: origAp.utcOffsetMinutes,
        firstLegDestUtcOffsetMinutes: destAp.utcOffsetMinutes,
      });
      if (prop.meetsMaintenanceRequirement) {
        return {
          ...candidate,
          lockedLocalHour: prop.proposedLocalHour,
          lockedLocalMinute: prop.proposedLocalMinute,
          operatingDays: prop.proposedCustomDays,
        };
      }
    }
  }

  return candidate;
}

/**
 * Unified, deterministic handoff resolver for `ScheduleHandoffIntent` across all entry points:
 * - Orients pairs base-first (`[CAN, PEK]` -> `[PEK, CAN]`),
 * - Case 1: explicit `aircraftId` OR `1+` own/planned aircraft already operating the target route ->
 *   `existing` mode on that aircraft, decompiling all waves intact and focusing the matching wave,
 * - Case 2: `0`-flight route with `1+` own/planned aircraft at the resolved base -> `existing` mode
 *   on best available aircraft (unscheduled first, then lowest utilization), keeping existing waves
 *   intact and populating/appending the target route wave,
 * - Case 3: `0` aircraft at resolved base -> `buy_and_schedule` at that base with `Wave 1` pre-filled
 *   with the target stops (or `pickDefaultDestinationForBase`, never `AAA`).
 */
export function resolveScheduleHandoff(params: {
  readonly intent: ScheduleHandoffIntent;
  readonly candidates: readonly ScheduleHandoffAircraftCandidate[];
  readonly ownServices: readonly RouteServiceView[];
  readonly ownedBaseIds: readonly string[];
  readonly plannedEligibleBaseIds: readonly string[];
  readonly homeAirportId: string;
  readonly airports: readonly PublicAirportView[];
  readonly airportById: ReadonlyMap<string, PublicAirportView>;
  readonly aircraftTypes: readonly AircraftTypeFixture[];
  readonly defaultBuyTypeId: string;
  readonly buyBatchRef: string;
  readonly currentServiceOverrides: Readonly<Record<string, ServiceDraftOverride>>;
  readonly createWaveId: () => string;
}): ResolvedScheduleHandoff {
  const { intent, candidates, ownServices, airportById, airports } = params;
  const loopPattern: RouteLoopPattern = intent.loopPattern ?? 'out_and_back';
  const eligibleBaseSet = new Set<string>(
    params.plannedEligibleBaseIds.length > 0
      ? params.plannedEligibleBaseIds
      : params.ownedBaseIds.length > 0
        ? params.ownedBaseIds
        : [params.homeAirportId],
  );

  const serviceEndpointsById = new Map<
    string,
    { readonly originId: string; readonly destinationId: string }
  >();
  const activeServiceByPair = new Map<string, RouteServiceView>();
  for (const svc of ownServices) {
    serviceEndpointsById.set(svc.id, { originId: svc.originId, destinationId: svc.destinationId });
    if (svc.lifecycle === 'active') {
      activeServiceByPair.set(makeAirportPairKey(svc.originId, svc.destinationId), svc);
    }
  }

  const targetServiceIds = new Set<string>();
  if (intent.serviceId) targetServiceIds.add(intent.serviceId);
  if (intent.preferredServiceIds) {
    for (const id of intent.preferredServiceIds) {
      if (id) targetServiceIds.add(id);
    }
  }

  const rawTargetPairEndpoints: readonly [string, string] | null = intent.pair
    ? [intent.pair.airportAId, intent.pair.airportBId]
    : intent.stopAirportIds && intent.stopAirportIds.length === 2
      ? [intent.stopAirportIds[0] ?? '', intent.stopAirportIds[1] ?? '']
      : null;

  const legMatchesTarget = (serviceId: string): boolean => {
    if (targetServiceIds.has(serviceId)) return true;
    if (rawTargetPairEndpoints) {
      const [pa, pb] = rawTargetPairEndpoints;
      const ep = serviceEndpointsById.get(serviceId);
      if (
        ep &&
        ((ep.originId === pa && ep.destinationId === pb) ||
          (ep.originId === pb && ep.destinationId === pa))
      ) {
        return true;
      }
    }
    return false;
  };

  const hasTargetRoute =
    Boolean(intent.pair) ||
    (intent.stopAirportIds !== undefined && intent.stopAirportIds.length >= 2) ||
    targetServiceIds.size > 0;

  const operatingCandidates = hasTargetRoute
    ? candidates.filter((cand) =>
        cand.rotations.some((rot) => rot.legs.some((leg) => legMatchesTarget(leg.serviceId))),
      )
    : [];

  const operatingBaseIds = new Set<string>(operatingCandidates.map((c) => c.baseId));
  const availableBaseIds = new Set<string>(candidates.map((c) => c.baseId));

  // Derive pair from serviceId when caller only supplied serviceId
  const derivedPair: ScheduleHandoffPair | undefined =
    intent.pair ??
    (intent.serviceId && serviceEndpointsById.has(intent.serviceId)
      ? {
          airportAId: serviceEndpointsById.get(intent.serviceId)?.originId ?? '',
          airportBId: serviceEndpointsById.get(intent.serviceId)?.destinationId ?? '',
          directionFilter: 'A_TO_B',
        }
      : undefined);

  const orientedStops = orientStopsBaseFirst({
    ...(derivedPair ? { pair: derivedPair } : {}),
    ...(intent.stopAirportIds ? { stopAirportIds: intent.stopAirportIds } : {}),
    eligibleBaseIds: eligibleBaseSet,
    operatingBaseIds,
    availableBaseIds,
  });

  // Pre-fill Route Book overrides for any oriented legs that match own active services
  const mergedServiceOverrides: Record<string, ServiceDraftOverride> = {
    ...params.currentServiceOverrides,
    ...(intent.serviceOverrides ?? {}),
  };
  if (orientedStops.length >= 2) {
    const previewLegs = expandStopChainToLegs(orientedStops, loopPattern, 45);
    for (const leg of previewLegs) {
      if (mergedServiceOverrides[leg.pairKey]) continue;
      const existingSvc = activeServiceByPair.get(leg.pairKey);
      if (existingSvc) {
        mergedServiceOverrides[leg.pairKey] = {
          serviceId: existingSvc.id,
          fareDollars: String(Math.max(1, Math.round(Number(existingSvc.fareCents) / 100))),
          maxBoardedPassengers: existingSvc.maxBoardedPassengers ?? null,
        };
      }
    }
  }

  const normalizeStopsForBase = (
    rawStops: readonly string[],
    baseId: string,
    acType: AircraftTypeFixture | null,
    cabinConfig?: AircraftCabinConfig,
  ): readonly string[] => {
    const baseAp = airportById.get(baseId);
    const defaultDest =
      pickDefaultDestinationForBase(baseAp, airports, acType, undefined, cabinConfig)?.id ?? '';
    if (rawStops.length < 2) {
      return defaultDest ? [baseId, defaultDest] : [baseId];
    }
    const next = [...rawStops];
    if (next.length === 2 && next[1] === baseId && next[0] && next[0] !== baseId) {
      // Preserve the non-base endpoint when reversing a 2-stop pair onto `baseId`
      return [baseId, next[0]];
    }
    next[0] = baseId;
    if (!next[1] || next[1] === baseId || (airportById.size > 0 && !airportById.has(next[1]))) {
      if (defaultDest) {
        next[1] = defaultDest;
      }
    }
    return next.slice(0, 5);
  };

  const computeCandidateUtilizationBps = (cand: ScheduleHandoffAircraftCandidate): number => {
    if (cand.rotations.length === 0) return 0;
    const blkMap = new Map<string, number>();
    for (const s of ownServices) {
      const orig = airportById.get(s.originId);
      const dest = airportById.get(s.destinationId);
      if (orig && dest) {
        blkMap.set(
          s.id,
          estimateBlockMinutes(
            estimateDistanceMeters(orig, dest),
            cand.aircraftType?.cruiseKmh ?? 830,
          ),
        );
      }
    }
    return computeAircraftScheduledUtilization({
      rotations: cand.rotations,
      blockMinutesByServiceId: blkMap,
      fallbackBlockMinutes: 120,
      minTurnaroundMinutes: cand.aircraftType?.turnaroundMinutes ?? 45,
    }).utilizationBps;
  };

  const waveMatchesTarget = (
    wave: RotationWaveDraft,
    normalizedTargetStops: readonly string[],
  ): boolean => {
    const legs = expandWaveDraftLegs(wave, 30);
    // 1. Direct match by serviceId on any leg of the wave
    for (const leg of legs) {
      const svc = activeServiceByPair.get(leg.pairKey);
      if (svc && legMatchesTarget(svc.id)) return true;
    }
    // 2. Match by stop chain or unordered 2-stop endpoints
    if (wave.structureMode === 'chain' && normalizedTargetStops.length >= 2) {
      if (
        wave.loopPattern === loopPattern &&
        wave.stopAirportIds.join('->') === normalizedTargetStops.join('->')
      ) {
        return true;
      }
      if (normalizedTargetStops.length === 2 && wave.stopAirportIds.length === 2) {
        const [ta, tb] = normalizedTargetStops;
        const [wa, wb] = wave.stopAirportIds;
        if ((wa === ta && wb === tb) || (wa === tb && wb === ta)) {
          return true;
        }
      }
    }
    if (rawTargetPairEndpoints) {
      const [pa, pb] = rawTargetPairEndpoints;
      if (
        legs.some(
          (l) =>
            (l.originId === pa && l.destinationId === pb) ||
            (l.originId === pb && l.destinationId === pa),
        )
      ) {
        return true;
      }
    }
    return false;
  };

  const resolveForExistingAircraft = (
    chosen: ScheduleHandoffAircraftCandidate,
    plannedBaseOverrideId: string | null,
  ): ResolvedScheduleHandoff => {
    const minTurn = chosen.aircraftType?.turnaroundMinutes ?? 45;
    const effectiveBase =
      chosen.kind === 'planned' && plannedBaseOverrideId && eligibleBaseSet.has(plannedBaseOverrideId)
        ? plannedBaseOverrideId
        : chosen.baseId;

    let existingWaves: readonly RotationWaveDraft[] =
      chosen.rotations.length > 0
        ? decompileScheduleToWaves({
            rotations: chosen.rotations,
            serviceEndpointsById,
            airportById,
            minTurnaroundMinutes: minTurn,
          })
        : [];

    // Re-anchor waves cleanly when Fleet's "Fix Base in Schedule" overrides a planned tail's base
    if (
      chosen.kind === 'planned' &&
      plannedBaseOverrideId &&
      plannedBaseOverrideId !== chosen.baseId &&
      existingWaves.length > 0
    ) {
      existingWaves = existingWaves.map((w) => ({
        ...w,
        stopAirportIds: normalizeStopsForBase(
          w.stopAirportIds,
          effectiveBase,
          chosen.aircraftType,
          chosen.cabinConfig,
        ),
      }));
    }

    if (hasTargetRoute && orientedStops.length >= 2) {
      const normalizedStops = normalizeStopsForBase(
        orientedStops,
        effectiveBase,
        chosen.aircraftType,
        chosen.cabinConfig,
      );
      const matchedWave = existingWaves.find((w) => waveMatchesTarget(w, normalizedStops));
      if (matchedWave) {
        return {
          assignmentMode: 'existing',
          aircraftId: chosen.aircraftSelectKey,
          plannedBaseOverrideId,
          waves: existingWaves,
          activeWaveId: matchedWave.waveId,
          hydratedAircraftKey: chosen.identityKey,
          serviceOverrides: mergedServiceOverrides,
        };
      }

      const newWaveId = existingWaves.length === 0 ? 'wave-1' : params.createWaveId();
      const rawNewWave = makeDefaultWaveDraftForHandoff(
        newWaveId,
        normalizedStops,
        loopPattern,
        minTurn,
      );
      const safeNewWave = buildHandoffSafeWave({
        wave: rawNewWave,
        existingRotations: chosen.rotations,
        aircraftRef: chosen.aircraftRef,
        baseId: effectiveBase,
        minTurnaroundMinutes: minTurn,
        airportById,
        ownServices,
        aircraftType: chosen.aircraftType,
        ...(chosen.cabinConfig !== undefined ? { cabinConfig: chosen.cabinConfig } : {}),
        serviceOverrides: mergedServiceOverrides,
      });

      const nextWaves =
        existingWaves.length > 0 ? [...existingWaves, safeNewWave] : [safeNewWave];
      return {
        assignmentMode: 'existing',
        aircraftId: chosen.aircraftSelectKey,
        plannedBaseOverrideId,
        waves: nextWaves,
        activeWaveId: safeNewWave.waveId,
        hydratedAircraftKey: chosen.identityKey,
        serviceOverrides: mergedServiceOverrides,
      };
    }

    // No target route (e.g. Fleet Schedule button, Routes header CTA, QueuedPlansModal)
    if (existingWaves.length > 0 && existingWaves[0]) {
      return {
        assignmentMode: 'existing',
        aircraftId: chosen.aircraftSelectKey,
        plannedBaseOverrideId,
        waves: existingWaves,
        activeWaveId: existingWaves[0].waveId,
        hydratedAircraftKey: chosen.identityKey,
        serviceOverrides: mergedServiceOverrides,
      };
    }

    const defaultStops = normalizeStopsForBase(
      [effectiveBase],
      effectiveBase,
      chosen.aircraftType,
      chosen.cabinConfig,
    );
    const seedWave = buildHandoffSafeWave({
      wave: makeDefaultWaveDraftForHandoff('wave-1', defaultStops, 'out_and_back', minTurn),
      existingRotations: [],
      aircraftRef: chosen.aircraftRef,
      baseId: effectiveBase,
      minTurnaroundMinutes: minTurn,
      airportById,
      ownServices,
      aircraftType: chosen.aircraftType,
      ...(chosen.cabinConfig !== undefined ? { cabinConfig: chosen.cabinConfig } : {}),
      serviceOverrides: mergedServiceOverrides,
    });
    return {
      assignmentMode: 'existing',
      aircraftId: chosen.aircraftSelectKey,
      plannedBaseOverrideId,
      waves: [seedWave],
      activeWaveId: seedWave.waveId,
      hydratedAircraftKey: chosen.identityKey,
      serviceOverrides: mergedServiceOverrides,
    };
  };

  // Resolved origin base for Case 0 / Case 2 / Case 3
  const candidateBaseFromStops = orientedStops[0];
  const resolvedOriginBase =
    candidateBaseFromStops && eligibleBaseSet.has(candidateBaseFromStops)
      ? candidateBaseFromStops
      : intent.preferredBaseId && eligibleBaseSet.has(intent.preferredBaseId)
        ? intent.preferredBaseId
        : (params.ownedBaseIds[0] ?? params.homeAirportId);

  const resolveForBuyAndSchedule = (): ResolvedScheduleHandoff => {
    const buyTypeId = intent.buyTypeId || params.defaultBuyTypeId;
    const buyType =
      params.aircraftTypes.find((at) => at.id === buyTypeId) ?? params.aircraftTypes[0] ?? null;
    const minTurn = buyType?.turnaroundMinutes ?? 45;
    const buyStops = normalizeStopsForBase(
      orientedStops.length >= 2 ? orientedStops : [resolvedOriginBase],
      resolvedOriginBase,
      buyType,
    );
    const buyRef: AircraftRef = { batchRef: params.buyBatchRef.trim() || 'new-ac-1' };
    const safeWave = buildHandoffSafeWave({
      wave: makeDefaultWaveDraftForHandoff('wave-1', buyStops, loopPattern, minTurn),
      existingRotations: [],
      aircraftRef: buyRef,
      baseId: resolvedOriginBase,
      minTurnaroundMinutes: minTurn,
      airportById,
      ownServices,
      aircraftType: buyType,
      serviceOverrides: mergedServiceOverrides,
    });
    const buyIdentityKey = `buy:${params.buyBatchRef.trim() || 'new-ac-1'}:${resolvedOriginBase}`;
    return {
      assignmentMode: 'buy_and_schedule',
      aircraftId: '',
      ...(buyTypeId ? { buyTypeId } : {}),
      plannedBaseOverrideId: null,
      waves: [safeWave],
      activeWaveId: safeWave.waveId,
      hydratedAircraftKey: buyIdentityKey,
      serviceOverrides: mergedServiceOverrides,
    };
  };

  // Case 0: Explicit Buy + Schedule intent (e.g. CreateServiceModal with a catalog aircraft type selected)
  if (intent.assignmentMode === 'buy_and_schedule') {
    return resolveForBuyAndSchedule();
  }

  // Case 1a: Explicit aircraftId supplied (aircraft chip, Fleet Schedule, QueuedPlansModal, CreateServiceModal specific tail)
  if (intent.aircraftId) {
    const explicitMatch = candidates.find((c) => c.aircraftSelectKey === intent.aircraftId);
    if (explicitMatch) {
      return resolveForExistingAircraft(
        explicitMatch,
        intent.plannedBaseOverrideId ?? null,
      );
    }
  }

  // Case 1b: 1+ committed or planned aircraft already operate the target serviceId / pair
  if (operatingCandidates.length > 0) {
    const sortedOperating = [...operatingCandidates].sort((a, b) => {
      const aExactSvc = intent.serviceId
        ? a.rotations.some((r) => r.legs.some((l) => l.serviceId === intent.serviceId))
        : false;
      const bExactSvc = intent.serviceId
        ? b.rotations.some((r) => r.legs.some((l) => l.serviceId === intent.serviceId))
        : false;
      if (aExactSvc !== bExactSvc) return aExactSvc ? -1 : 1;

      const aAtOrigin = a.baseId === resolvedOriginBase;
      const bAtOrigin = b.baseId === resolvedOriginBase;
      if (aAtOrigin !== bAtOrigin) return aAtOrigin ? -1 : 1;

      if (a.kind !== b.kind) return a.kind === 'committed' ? -1 : 1;
      return a.aircraftSelectKey < b.aircraftSelectKey
        ? -1
        : a.aircraftSelectKey > b.aircraftSelectKey
          ? 1
          : 0;
    });
    const bestOperating = sortedOperating[0];
    if (bestOperating) {
      return resolveForExistingAircraft(bestOperating, null);
    }
  }

  // Case 2: 0 own flights on target route (or header CTA), and 1+ committed/planned aircraft exist at resolved origin base
  const poolForCase2 = hasTargetRoute
    ? candidates.filter((c) => c.baseId === resolvedOriginBase)
    : candidates;

  if (poolForCase2.length > 0) {
    const utilByKey = new Map<string, number>();
    for (const c of poolForCase2) {
      utilByKey.set(c.aircraftSelectKey, computeCandidateUtilizationBps(c));
    }
    const sortedAvailable = [...poolForCase2].sort((a, b) => {
      const aIdle = a.rotations.length === 0 ? 0 : 1;
      const bIdle = b.rotations.length === 0 ? 0 : 1;
      if (aIdle !== bIdle) return aIdle - bIdle;

      const aUtil = utilByKey.get(a.aircraftSelectKey) ?? 0;
      const bUtil = utilByKey.get(b.aircraftSelectKey) ?? 0;
      if (aUtil !== bUtil) return aUtil - bUtil;

      if (a.kind !== b.kind) return a.kind === 'committed' ? -1 : 1;
      return a.aircraftSelectKey < b.aircraftSelectKey
        ? -1
        : a.aircraftSelectKey > b.aircraftSelectKey
          ? 1
          : 0;
    });
    const bestAvailable = sortedAvailable[0];
    if (bestAvailable) {
      return resolveForExistingAircraft(bestAvailable, null);
    }
  }

  // Case 3: 0 committed and 0 plannedFleet aircraft exist at the resolved origin base -> Atomic Buy + Schedule
  return resolveForBuyAndSchedule();
}
