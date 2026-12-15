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
  type WorldId,
} from '@airline-tycoon/shared';
import {
  evaluateLegDispatchTelemetry,
  type LegDispatchTelemetry,
} from './aircraftPhysicsUi.js';
import type {
  CustomDraftLeg,
  DayPatternKind,
  RouteLoopPattern,
  ServiceDraftOverride,
  ThroughDraftOverride,
  TimeLockMode,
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

export interface LegCompatibilityIssue {
  readonly kind:
    | 'RANGE_EXCEEDED'
    | 'RUNWAY_TOO_SHORT'
    | 'ZERO_SLOTS'
    | 'DISCONTINUOUS'
    | 'MZFW_EXCEEDED'
    | 'MLW_OR_DEST_RUNWAY'
    | 'MTOW_OR_ORIGIN_RUNWAY';
  readonly airportCode?: string;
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

  if (origin.movementsPerHour <= 0 || origin.runwayCount <= 0) {
    issues.push({ kind: 'ZERO_SLOTS', airportCode: origin.iataCode });
  }
  if (destination.movementsPerHour <= 0 || destination.runwayCount <= 0) {
    issues.push({ kind: 'ZERO_SLOTS', airportCode: destination.iataCode });
  }

  let dispatchTelemetry: LegDispatchTelemetry | null = null;
  if (aircraftType) {
    if (hasRealAircraftPhysics(aircraftType)) {
      dispatchTelemetry = evaluateLegDispatchTelemetry({
        aircraftType,
        cabinConfig,
        maxBoardedPassengers,
        origin,
        destination,
        distanceMeters,
      });
      if (!dispatchTelemetry.feasible) {
        if (dispatchTelemetry.bottleneck === 'mzfw_exceeded') {
          issues.push({ kind: 'MZFW_EXCEEDED' });
        } else if (dispatchTelemetry.bottleneck === 'mlw_or_dest_runway_exceeded') {
          issues.push({ kind: 'MLW_OR_DEST_RUNWAY', airportCode: destination.iataCode });
        } else if (dispatchTelemetry.bottleneck === 'mtow_or_origin_runway_exceeded') {
          issues.push({ kind: 'MTOW_OR_ORIGIN_RUNWAY', airportCode: origin.iataCode });
        } else if (dispatchTelemetry.bottleneck === 'range_exceeded') {
          issues.push({ kind: 'RANGE_EXCEEDED' });
        }
      }
    } else {
      if (distanceMeters > aircraftType.rangeMeters) {
        issues.push({ kind: 'RANGE_EXCEEDED' });
      }
      if (origin.longestRunwayMeters < aircraftType.minRunwayLengthMeters) {
        issues.push({ kind: 'RUNWAY_TOO_SHORT', airportCode: origin.iataCode });
      }
      if (destination.longestRunwayMeters < aircraftType.minRunwayLengthMeters) {
        issues.push({ kind: 'RUNWAY_TOO_SHORT', airportCode: destination.iataCode });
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

export interface GanttBarSegment {
  readonly id: string;
  readonly rotationId: string;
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
}

export interface ContinuousGanttSegment {
  readonly id: string;
  readonly rotationId: string;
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
}

export interface GanttFrozenOccurrenceInput {
  readonly id: string;
  readonly rotationId: string;
  readonly serviceId: string;
  readonly departureMinute: number;
  readonly arrivalMinute: number;
  readonly label?: string;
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
      const blk = params.blockMinutesByServiceId.get(leg.serviceId) ?? params.fallbackBlockMinutes;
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
    ...(params.legId !== undefined ? { legId: params.legId } : {}),
    ...(params.serviceId !== undefined ? { serviceId: params.serviceId } : {}),
    ...(params.isThroughGroup !== undefined ? { isThroughGroup: params.isThroughGroup } : {}),
    ...(params.blockMinutes !== undefined ? { blockMinutes: params.blockMinutes } : {}),
    ...(params.dwellMinutes !== undefined ? { dwellMinutes: params.dwellMinutes } : {}),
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
}): GanttLayoutResult {
  const displayOffset = params.displayOffsetMinutes ?? 0;
  const primarySource: GanttBarSource = params.isPlanned ? 'planned' : 'draft';
  const bars: GanttBarSegment[] = [];
  const continuousBars: ContinuousGanttSegment[] = [];
  const occupiedIntervals: RingInterval[] = [];
  const rotationSpans: {
    readonly start: number;
    readonly end: number;
    readonly endAirportId: string | undefined;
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
    let cursor = rot.departureMinuteOfWeek;
    let lastDestAirportId: string | undefined;
    for (let i = 0; i < rot.legs.length; i += 1) {
      const leg = rot.legs[i];
      if (!leg) continue;
      const block = params.blockMinutesByServiceId.get(leg.serviceId) ?? params.fallbackBlockMinutes;
      const dwell = Math.max(params.minTurnaroundMinutes, leg.dwellAfterArrivalMinutes);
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

    const totalOccupancy = cursor - rot.departureMinuteOfWeek;
    if (totalOccupancy > 0 && totalOccupancy < MINUTES_PER_WEEK) {
      occupiedIntervals.push(...splitWrappedInterval(rot.departureMinuteOfWeek, cursor));
      rotationSpans.push({
        start: rot.departureMinuteOfWeek,
        end: cursor,
        endAirportId: lastDestAirportId,
      });
    } else if (totalOccupancy >= MINUTES_PER_WEEK) {
      occupiedIntervals.push({ start: 0, end: MINUTES_PER_WEEK });
      rotationSpans.push({
        start: 0,
        end: MINUTES_PER_WEEK,
        endAirportId: lastDestAirportId,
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
        if (gap > 0) {
          const gapEnd = curr.end + gap;
          if (curr.endAirportId === params.maintenanceBaseId && gap > maxGap) {
            maxGap = gap;
            bestMaintWindow = { start: curr.end, end: gapEnd };
          }
          idleWindows.push({ start: curr.end, end: gapEnd });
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

  // Emit distinct base maintenance window and idle gap bars (when non-overlapping)
  if (!hasOverlap && bestMaintWindow && bestMaintWindow.end - bestMaintWindow.start > 0) {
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

  // Optional frozen commitment overlay bars (from existing aircraft's frozen/booked occurrences)
  if (params.frozenOccurrences && params.frozenOccurrences.length > 0) {
    for (let i = 0; i < params.frozenOccurrences.length; i += 1) {
      const occ = params.frozenOccurrences[i];
      if (!occ) continue;
      const dur = Math.max(1, occ.arrivalMinute - occ.departureMinute);
      const startWk = floorMod(occ.departureMinute, MINUTES_PER_WEEK);
      pushSegments(
        splitIntoDisplaySegments({
          idPrefix: `frozen-${occ.id}-${String(i)}`,
          rotationId: occ.rotationId,
          startWeekMin: startWk,
          endWeekMin: startWk + dur,
          displayOffsetMinutes: displayOffset,
          kind: 'frozen',
          source: 'frozen',
          label: occ.label ?? params.labelByServiceId.get(occ.serviceId) ?? occ.serviceId,
          serviceId: occ.serviceId,
          blockMinutes: dur,
        }),
      );
    }
  }

  // Optional pending future-revision overlay bars
  if (params.pendingRotations && params.pendingRotations.length > 0) {
    for (let rIdx = 0; rIdx < params.pendingRotations.length; rIdx += 1) {
      const rot = params.pendingRotations[rIdx];
      if (!rot) continue;
      let cursor = rot.departureMinuteOfWeek;
      for (const leg of rot.legs) {
        const blk = params.blockMinutesByServiceId.get(leg.serviceId) ?? params.fallbackBlockMinutes;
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
    maintenanceReserveMinutes: maxGap - MIN_MAINTENANCE_WINDOW_MINUTES,
    meetsMaintenanceRequirement: !hasOverlap && maxGap >= MIN_MAINTENANCE_WINDOW_MINUTES,
    hasOverlap,
    totalBlockMinutes,
    totalTurnaroundMinutes,
    utilizationBps,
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
