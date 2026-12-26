import {
  CABIN_CLASS4_ORDER,
  MINUTES_PER_DAY,
  MINUTES_PER_WEEK,
  asAirportId,
  asFlightLineId,
  asRotationId,
  asServiceId,
  asThroughServiceId,
  ceilToFiveMinutes,
  compareCodepoint,
  computeCabinReferenceFares,
  computeMaxExtraFlightMinutes,
  computeMaxRepeatsPerDay,
  deriveTwoCharAirlineCodeFromName,
  floorDiv,
  floorMod,
  normalizeCabinFaresNumber,
  requiresWeeklyBaseMaintenanceWindow,
  resolveActiveCabinClasses4,
  resolvePrimaryFareFromCabinFares,
  type AircraftCabinConfig,
  type AircraftId,
  type AircraftRef,
  type AircraftTypeFixture,
  type AirlineId,
  type AirportId,
  type BatchId,
  type CabinClass4,
  type CabinClass4Counts,
  type CabinFaresCents,
  type CabinFaresCentsString,
  type FlightLineId,
  type FlightLineTemplate,
  type FlightLineThroughDraftFare,
  type FlightLineTimeReference,
  type FlightLineView,
  type OwnAircraftView,
  type PendingTailTransition,
  type PlannedAircraftView,
  type PublicAirportView,
  type PublicScheduledLegView,
  type RealtimeFlightOccurrenceView,
  type RealtimeTailStateView,
  type RotationTemplate,
  type RouteServiceView,
  type RouteThroughServiceView,
  type TailOperationalState,
  type WorldClockMode,
} from '@airline-tycoon/shared';
import type { TFunction } from 'i18next';
import {
  formatClockTimeOfDay,
  formatDecimalCentsString,
  type TimeDisplayFormat,
} from '../i18n/format.js';
import type { SupportedLocale } from '../i18n/index.js';
import type { LegDispatchTelemetry } from './aircraftPhysicsUi.js';
import {
  MAX_THROUGH_DETOUR_DENOMINATOR,
  MAX_THROUGH_DETOUR_NUMERATOR,
  MAX_THROUGH_DWELL_MINUTES,
  MIN_MAINTENANCE_WINDOW_MINUTES,
  computeGanttLayout,
  estimateBlockMinutes,
  estimateDistanceMeters,
  estimateReferenceFareCents,
  validateLegPhysicalCompatibility,
  type GanttFrozenOccurrenceInput,
  type LegCompatibilityIssue,
} from './scheduleHelpers.js';

export interface SymmetricFlightLineLegSpec {
  readonly legIndex: number;
  readonly runIndex: number;
  readonly legInRunIndex: number;
  readonly legId: string;
  readonly direction: 'outbound' | 'inbound';
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly dwellAfterArrivalMinutes: number;
}

/**
 * Returns `true` when a Flight Line carries individually expanded per-run leg arrays
 * (`repeatsPerDay > 1` and `legServiceIds.length === repeatsPerDay * 2 * (stopAirportIds.length - 1)`).
 */
export function isFlightLineExpandedRuns(fl: {
  readonly stopAirportIds: readonly AirportId[];
  readonly legServiceIds: readonly string[];
  readonly repeatsPerDay?: number | undefined;
}): boolean {
  const repeats = Math.max(1, Math.trunc(fl.repeatsPerDay ?? 1));
  const legsPerRun = 2 * Math.max(0, fl.stopAirportIds.length - 1);
  return repeats > 1 && legsPerRun > 0 && fl.legServiceIds.length === repeats * legsPerRun;
}

/**
 * Deterministically expands a symmetric out-and-back stop chain `[S_1, S_2, ..., S_K]` (`2 <= K <= 5`)
 * across `repeatsPerDay` (`R >= 1`) daily runs into `R * 2 * (K - 1)` individually editable leg slots.
 */
export function expandSymmetricStopChain(
  stopAirportIds: readonly AirportId[],
  legDwellMinutes: readonly number[],
  minTurnaroundMinutes: number,
  repeatsPerDay = 1,
): readonly SymmetricFlightLineLegSpec[] {
  if (stopAirportIds.length < 2) return [];
  const outboundCount = stopAirportIds.length - 1;
  const legsPerRun = outboundCount * 2;
  const runs = Math.max(1, Math.trunc(repeatsPerDay));
  const legs: SymmetricFlightLineLegSpec[] = [];

  for (let runIndex = 0; runIndex < runs; runIndex += 1) {
    const runBase = runIndex * legsPerRun;
    for (let i = 0; i < outboundCount; i += 1) {
      const originId = stopAirportIds[i];
      const destinationId = stopAirportIds[i + 1];
      if (!originId || !destinationId) continue;
      const legIndex = runBase + i;
      const rawDwell = legDwellMinutes[legIndex] ?? legDwellMinutes[i] ?? minTurnaroundMinutes;
      legs.push({
        legIndex,
        runIndex,
        legInRunIndex: i,
        legId: `L${String(legIndex + 1)}`,
        direction: 'outbound',
        originId,
        destinationId,
        dwellAfterArrivalMinutes: Math.max(minTurnaroundMinutes, Math.trunc(rawDwell)),
      });
    }

    for (let i = 0; i < outboundCount; i += 1) {
      const legInRunIndex = outboundCount + i;
      const legIndex = runBase + legInRunIndex;
      const stopIdx = outboundCount - i;
      const originId = stopAirportIds[stopIdx];
      const destinationId = stopAirportIds[stopIdx - 1];
      if (!originId || !destinationId) continue;
      const rawDwell =
        legDwellMinutes[legIndex] ?? legDwellMinutes[legInRunIndex] ?? minTurnaroundMinutes;
      legs.push({
        legIndex,
        runIndex,
        legInRunIndex,
        legId: `L${String(legIndex + 1)}`,
        direction: 'inbound',
        originId,
        destinationId,
        dwellAfterArrivalMinutes: Math.max(minTurnaroundMinutes, Math.trunc(rawDwell)),
      });
    }
  }

  return legs;
}

export function deriveAirlineFlightPrefix(
  airlineName: string,
  airlineCode?: string | null,
): string {
  return deriveTwoCharAirlineCodeFromName(airlineName, airlineCode);
}

export interface AllocatedFlightLineIdentifiers {
  readonly flightLineId: FlightLineId;
  readonly flightNumberPrefix: string;
  readonly legFlightNumbers: readonly string[];
  readonly legServiceIds: readonly ReturnType<typeof asServiceId>[];
}

/**
 * Allocates deterministic, collision-free Flight Line IDs, readable Flight Numbers (`AT101/AT102...`),
 * and Flight-Line-scoped `ServiceId`s (`SVC_FL01_PEK_CAN`).
 * When editing an existing Flight Line, preserves existing `ServiceId`s whose `(originId, destinationId)`
 * match and allocates a fresh suffixed `ServiceId` if endpoints changed (avoiding `SERVICE_ENDPOINTS_IMMUTABLE`).
 */
export function allocateFlightLineIdentifiers(params: {
  readonly existingFlightLineId?: FlightLineId | null;
  readonly existingFlightNumberPrefix?: string | null;
  readonly existingLegFlightNumbers?: readonly string[];
  readonly existingLegServiceIds?: readonly string[];
  readonly existingFlightLines: readonly FlightLineView[];
  readonly existingServices: readonly RouteServiceView[];
  readonly stopAirportIds: readonly AirportId[];
  readonly repeatsPerDay?: number | undefined;
  readonly airportById: ReadonlyMap<string, PublicAirportView>;
  readonly airlineName?: string;
  readonly airlineCode?: string | null;
}): AllocatedFlightLineIdentifiers {
  const usedFlIds = new Set(params.existingFlightLines.map((fl) => String(fl.id)));
  const usedServiceIds = new Set(params.existingServices.map((svc) => String(svc.id)));
  const serviceById = new Map<string, RouteServiceView>();
  for (const svc of params.existingServices) {
    serviceById.set(svc.id, svc);
  }

  let flNumber = 1;
  let flightLineId: FlightLineId;
  if (params.existingFlightLineId) {
    flightLineId = params.existingFlightLineId;
    const numMatch = /(\d+)$/.exec(String(flightLineId));
    if (numMatch?.[1]) {
      flNumber = Math.max(1, Number(numMatch[1]));
    }
  } else {
    while (usedFlIds.has(`FL_${String(flNumber).padStart(2, '0')}`)) {
      flNumber += 1;
    }
    flightLineId = asFlightLineId(`FL_${String(flNumber).padStart(2, '0')}`);
  }

  const airlineCode = deriveAirlineFlightPrefix(params.airlineName ?? 'AT', params.airlineCode);
  const flightNumberPrefix =
    params.existingFlightNumberPrefix?.trim() || `${airlineCode}${String(flNumber * 100)}`;
  const prefixMatch = /^([A-Za-z0-9]{2}|[A-Za-z]{3})(\d+)$/.exec(flightNumberPrefix);
  const codeHead = prefixMatch?.[1]?.toUpperCase() ?? airlineCode;
  const codeBaseNum = prefixMatch?.[2] ? Number(prefixMatch[2]) : flNumber * 100;

  const repeats = Math.max(1, Math.trunc(params.repeatsPerDay ?? 1));
  const legs = expandSymmetricStopChain(params.stopAirportIds, [], 45, repeats);
  const flTag = String(flightLineId).replace(/[^A-Za-z0-9]/g, '');

  const legFlightNumbers: string[] = [];
  const legServiceIds: ReturnType<typeof asServiceId>[] = [];
  const allocatedInThisLine = new Set<string>();

  for (let i = 0; i < legs.length; i += 1) {
    const leg = legs[i];
    if (!leg) continue;
    const existingNum = params.existingLegFlightNumbers?.[i]?.trim();
    legFlightNumbers.push(
      existingNum && existingNum.length > 0
        ? existingNum
        : `${codeHead}${String(codeBaseNum + i + 1)}`,
    );

    // Check if existing legServiceIds[i] can be reused cleanly (same endpoints, not yet used in this line)
    const prevSvcId = params.existingLegServiceIds?.[i];
    const prevSvc = prevSvcId ? serviceById.get(prevSvcId) : undefined;
    if (
      prevSvcId &&
      !allocatedInThisLine.has(prevSvcId) &&
      (!prevSvc || (prevSvc.originId === leg.originId && prevSvc.destinationId === leg.destinationId))
    ) {
      allocatedInThisLine.add(prevSvcId);
      legServiceIds.push(asServiceId(prevSvcId));
      continue;
    }

    // Check if any of the previous legServiceIds of this Flight Line matches these endpoints
    const matchingPrevId = (params.existingLegServiceIds ?? []).find((candId) => {
      if (allocatedInThisLine.has(candId)) return false;
      const candSvc = serviceById.get(candId);
      return candSvc && candSvc.originId === leg.originId && candSvc.destinationId === leg.destinationId;
    });
    if (matchingPrevId) {
      allocatedInThisLine.add(matchingPrevId);
      legServiceIds.push(asServiceId(matchingPrevId));
      continue;
    }

    const origIata = params.airportById.get(leg.originId)?.iataCode ?? String(leg.originId);
    const destIata = params.airportById.get(leg.destinationId)?.iataCode ?? String(leg.destinationId);
    const runTag = leg.runIndex > 0 ? `_R${String(leg.runIndex + 1)}` : '';
    const baseSvcId = `SVC_${flTag}${runTag}_${origIata}_${destIata}`;
    let candidateId = baseSvcId;
    let suffix = 2;
    while (
      allocatedInThisLine.has(candidateId) ||
      (usedServiceIds.has(candidateId) &&
        (serviceById.get(candidateId)?.originId !== leg.originId ||
          serviceById.get(candidateId)?.destinationId !== leg.destinationId))
    ) {
      candidateId = `${baseSvcId}_${String(suffix)}`;
      suffix += 1;
    }
    allocatedInThisLine.add(candidateId);
    legServiceIds.push(asServiceId(candidateId));
  }

  return {
    flightLineId,
    flightNumberPrefix,
    legFlightNumbers,
    legServiceIds,
  };
}

export interface FlightLineLegDraftOverride {
  readonly fareDollars?: string;
  readonly cabinFareDollars?: Readonly<Partial<Record<CabinClass4, string>>>;
  readonly maxBoardedPassengers?: number | null;
}

/**
 * Resolves the active commercial cabin classes (`seats > 0`) for a Flight Line (P1-1.7):
 * 1. Union of non-zero commercial cabins across currently assigned tails on the Flight Line;
 * 2. If 0 cycles are assigned, union across compatible owned/planned tails of `aircraftTypeId`
 *    stationed at Stop 1 (if any exist);
 * 3. Otherwise the selected `aircraftTypeId`'s default catalog cabin configuration.
 */
export function resolveFlightLineActiveCabins(params: {
  readonly assignedTails: readonly EffectiveTailSnapshot[];
  readonly compatibleBaseTails: readonly EffectiveTailSnapshot[];
  readonly aircraftType: AircraftTypeFixture | null;
}): readonly CabinClass4[] {
  const { assignedTails, compatibleBaseTails, aircraftType } = params;
  if (!aircraftType) {
    return ['economy'];
  }
  const sourceTails = assignedTails.length > 0 ? assignedTails : compatibleBaseTails;
  if (sourceTails.length === 0) {
    return resolveActiveCabinClasses4(aircraftType, undefined);
  }
  const activeSet = new Set<CabinClass4>();
  for (const tail of sourceTails) {
    for (const cabin of resolveActiveCabinClasses4(aircraftType, tail.cabinConfig)) {
      activeSet.add(cabin);
    }
  }
  const ordered = CABIN_CLASS4_ORDER.filter((c) => activeSet.has(c));
  return ordered.length > 0 ? ordered : ['economy'];
}

export interface CompactCabinFareEntry {
  readonly cabin: CabinClass4;
  readonly fareCents: string;
  readonly formatted: string;
}

export interface CompactCabinFaresDisplay {
  readonly isMultiClass: boolean;
  readonly compactText: string;
  readonly entries: readonly CompactCabinFareEntry[];
}

/**
 * Derives currently active (`scheduledSeats > 0`) commercial cabins from `scheduledWeeklySeatsByCabin`
 * for scannable collapsed-row fare display (`RT-4b`); returns `undefined` when unassigned (`total === 0`)
 * so collapsed unassigned rows can show all configured cabins.
 */
export function deriveActiveCabinsFromScheduledSeats(
  scheduledWeeklySeatsByCabin: CabinClass4Counts | undefined,
): readonly CabinClass4[] | undefined {
  if (!scheduledWeeklySeatsByCabin) return undefined;
  const active = CABIN_CLASS4_ORDER.filter((c) => (scheduledWeeklySeatsByCabin[c] ?? 0) > 0);
  return active.length > 0 ? active : undefined;
}

/**
 * Formats 1-class (`$176`) vs multi-class (`$176 / $490`) cabin fares consistently across
 * `RoutesPortfolioScreen` and `SinglePairModal` (P1-1.7 / RT-4b).
 * When `filterCabins` is provided and non-empty, restricts displayed entries to those active cabins
 * so collapsed rows remain scannable even when all 4 cabin fares are stored on the flight.
 */
export function formatCompactCabinFaresDisplay(
  fareCents: string | number,
  cabinFaresCents: CabinFaresCentsString | CabinFaresCents | undefined,
  locale: SupportedLocale,
  filterCabins?: readonly CabinClass4[],
): CompactCabinFaresDisplay {
  const allowedSet =
    filterCabins && filterCabins.length > 0 ? new Set<CabinClass4>(filterCabins) : null;
  const entries: CompactCabinFareEntry[] = [];
  if (cabinFaresCents) {
    for (const cabin of CABIN_CLASS4_ORDER) {
      if (allowedSet && !allowedSet.has(cabin)) continue;
      const raw = cabinFaresCents[cabin];
      if (raw !== undefined) {
        const str = typeof raw === 'number' ? String(Math.round(raw)) : raw;
        entries.push({
          cabin,
          fareCents: str,
          formatted: formatDecimalCentsString(str, locale),
        });
      }
    }
  }
  if (entries.length <= 1) {
    const fallbackStr =
      entries[0]?.fareCents ?? (typeof fareCents === 'number' ? String(Math.round(fareCents)) : fareCents);
    const formatted = entries[0]?.formatted ?? formatDecimalCentsString(fallbackStr, locale);
    return {
      isMultiClass: false,
      compactText: formatted,
      entries:
        entries.length === 1
          ? entries
          : [{ cabin: 'economy', fareCents: fallbackStr, formatted }],
    };
  }
  return {
    isMultiClass: true,
    compactText: entries.map((e) => e.formatted).join(' / '),
    entries,
  };
}

export interface FlightLineDailyWaveSummary {
  readonly runIndex: number;
  readonly depRefMinuteOfDay: number;
  readonly arrRefMinuteOfDay: number;
  readonly arrRefDayOffset: number;
}

/**
 * Computes the per-run start/end reference-axis clock summary for a repeated Flight Line (`R >= 1`).
 */
export function computeFlightLineDailyWaves(params: {
  readonly departureMinute: number;
  readonly totalCycleMinutes: number;
  readonly finalDwellMinutes: number;
  readonly repeatsPerDay: number;
}): readonly FlightLineDailyWaveSummary[] {
  const R = Math.max(1, Math.trunc(params.repeatsPerDay));
  const waves: FlightLineDailyWaveSummary[] = [];
  const flightSpan = Math.max(1, params.totalCycleMinutes - Math.max(0, params.finalDwellMinutes));
  for (let r = 0; r < R; r += 1) {
    const depTotal = params.departureMinute + r * params.totalCycleMinutes;
    const arrTotal = depTotal + flightSpan;
    waves.push({
      runIndex: r,
      depRefMinuteOfDay: floorMod(depTotal, MINUTES_PER_DAY),
      arrRefMinuteOfDay: floorMod(arrTotal, MINUTES_PER_DAY),
      arrRefDayOffset: floorDiv(arrTotal, MINUTES_PER_DAY) - floorDiv(depTotal, MINUTES_PER_DAY),
    });
  }
  return waves;
}

export interface ComputedFlightLineLeg {
  readonly legIndex: number;
  readonly runIndex: number;
  readonly legInRunIndex: number;
  readonly legId: string;
  readonly direction: 'outbound' | 'inbound';
  readonly flightNumber: string;
  readonly serviceId: ReturnType<typeof asServiceId>;
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly originIata: string;
  readonly destinationIata: string;
  readonly originUtcOffsetMinutes: number;
  readonly destinationUtcOffsetMinutes: number;
  readonly distanceMeters: number;
  /** Minimum cruise block time without stretched arrival padding. */
  readonly minBlockMinutes: number;
  /** Minimum 5-minute-grid scheduled block time (`ceilToFiveMinutes(minBlockMinutes)`). */
  readonly minScheduledBlockMinutes: number;
  /** Minimum extra flight minutes needed to snap `minBlockMinutes` onto the 5-minute grid (`0..4`). */
  readonly minExtraFlightMinutes: number;
  /** Stretched arrival padding in [0, maxExtraFlightMinutes]. */
  readonly extraFlightMinutes: number;
  /** Upper bound for stretched arrival padding on this leg. */
  readonly maxExtraFlightMinutes: number;
  /** Effective scheduled block time (`minBlockMinutes + extraFlightMinutes`). */
  readonly blockMinutes: number;
  readonly dwellAfterArrivalMinutes: number;
  /** Offset in minutes from cycle departure (0 for Leg 1). */
  readonly depOffsetMinutes: number;
  /** Arrival offset in minutes from cycle departure. */
  readonly arrOffsetMinutes: number;
  /** Origin airport local departure minute-of-day (0..1439). */
  readonly depLocalMinuteOfDay: number;
  /** Origin airport local departure day offset relative to cycle start day (..., -1, 0, +1, ...). */
  readonly depLocalDayOffset: number;
  /** Destination airport local arrival minute-of-day (0..1439). */
  readonly arrLocalMinuteOfDay: number;
  /** Destination airport local arrival day offset relative to cycle start day (..., -1, 0, +1, ...). */
  readonly arrLocalDayOffset: number;
  /** Reference Axis (Base Local or UTC) departure minute-of-day (0..1439). */
  readonly depRefMinuteOfDay: number;
  /** Reference Axis departure day offset relative to cycle start day. */
  readonly depRefDayOffset: number;
  /** Reference Axis (Base Local or UTC) arrival minute-of-day (0..1439). */
  readonly arrRefMinuteOfDay: number;
  /** Reference Axis arrival day offset relative to cycle start day. */
  readonly arrRefDayOffset: number;
  /** Stop 1 (Base) local departure minute-of-day (0..1439). */
  readonly depBaseMinuteOfDay: number;
  /** Stop 1 (Base) local departure day offset relative to cycle start day. */
  readonly depBaseDayOffset: number;
  /** Stop 1 (Base) local arrival minute-of-day (0..1439). */
  readonly arrBaseMinuteOfDay: number;
  /** Stop 1 (Base) local arrival day offset relative to cycle start day. */
  readonly arrBaseDayOffset: number;
  /** UTC departure minute-of-day (0..1439). */
  readonly depUtcMinuteOfDay: number;
  /** UTC departure day offset relative to cycle start day. */
  readonly depUtcDayOffset: number;
  /** UTC arrival minute-of-day (0..1439). */
  readonly arrUtcMinuteOfDay: number;
  /** UTC arrival day offset relative to cycle start day. */
  readonly arrUtcDayOffset: number;
  /** Departure minute-of-day (0..1439) in Origin Local Time (or UTC when axisTimeReference==='utc'). */
  readonly depDisplayMinuteOfDay: number;
  /** Arrival minute-of-day (0..1439) in Destination Local Time (or UTC when axisTimeReference==='utc'). */
  readonly arrDisplayMinuteOfDay: number;
  /** Day shift of departure relative to cycle start day in Base Local/UTC reference. */
  readonly depDayOffset: number;
  /** Day shift of arrival relative to cycle start day in Base Local/UTC reference. */
  readonly arrDayOffset: number;
  readonly referenceFareCents: number;
  readonly cabinReferenceFaresCents: Readonly<Record<CabinClass4, number>>;
  readonly fareDollars: string;
  readonly fareCents: number;
  readonly cabinFareDollars: Readonly<Record<CabinClass4, string>>;
  readonly cabinFaresCents: Readonly<Record<CabinClass4, number>>;
  /**
   * Authoritative `cabinFaresCents` payload emitted on `UpsertService` when the Flight Line
   * operates multi-cabin or non-Economy capacity (`undefined` for standard Economy-only lines).
   */
  readonly activeCabinFaresCents: CabinFaresCents | undefined;
  readonly maxBoardedPassengers: number | null;
  readonly clearsExistingCap: boolean;
  readonly throughEligibleAfterLeg: boolean;
  readonly dispatchTelemetry: LegDispatchTelemetry | null;
  readonly issues: readonly LegCompatibilityIssue[];
}

export interface ComputedFlightLineTimingSummary {
  readonly legs: readonly ComputedFlightLineLeg[];
  readonly legsPerRun: number;
  readonly runCycleMinutes: readonly number[];
  readonly runStartOffsetsMinutes: readonly number[];
  readonly firstRunCycleMinutes: number;
  readonly totalBlockMinutes: number;
  readonly totalDwellMinutes: number;
  readonly totalCycleMinutes: number;
  readonly maxRepeatsPerDay: number;
  readonly isLongHaulOver24h: boolean;
  readonly hasPhysicalIssues: boolean;
}

export function getScheduledMinTurnaroundMinutes(
  aircraftType: Pick<AircraftTypeFixture, 'turnaroundMinutes'> | null | undefined,
): number {
  return ceilToFiveMinutes(aircraftType?.turnaroundMinutes ?? 45);
}

export function getScheduledMinExtraFlightMinutes(rawMinBlockMinutes: number): number {
  const safeMin = Math.max(1, Math.trunc(rawMinBlockMinutes));
  return ceilToFiveMinutes(safeMin) - safeMin;
}

export function computeFlightLineTimings(params: {
  readonly stopAirportIds: readonly AirportId[];
  readonly aircraftType: AircraftTypeFixture | null;
  readonly airportById: ReadonlyMap<string, PublicAirportView>;
  /** Canonical schedule anchor timezone for `departureMinute` (fixed on the Flight Line template). */
  readonly timeReference: FlightLineTimeReference;
  /** Optional pure display/Gantt Reference Axis (`'base_local' | 'utc'`); defaults to `timeReference`. */
  readonly axisTimeReference?: FlightLineTimeReference | undefined;
  readonly departureMinute: number;
  readonly legDwellMinutes: readonly number[];
  readonly legExtraFlightMinutes?: readonly number[] | undefined;
  readonly legFlightNumbers: readonly string[];
  readonly legServiceIds: readonly string[];
  readonly existingServices: readonly RouteServiceView[];
  readonly legOverrides?: Readonly<Record<number, FlightLineLegDraftOverride>>;
  readonly activeCabins?: readonly CabinClass4[] | undefined;
  readonly cabinConfig?: AircraftCabinConfig | undefined;
  readonly repeatsPerDay?: number | undefined;
  /** When true, rounds player-scheduled leg block times, min turnarounds, and departure onto the 5-minute grid. */
  readonly snapToFiveMinuteGrid?: boolean | undefined;
}): ComputedFlightLineTimingSummary {
  const snap = params.snapToFiveMinuteGrid === true;
  const rawMinTurn = params.aircraftType?.turnaroundMinutes ?? 45;
  const minTurn = snap ? ceilToFiveMinutes(rawMinTurn) : rawMinTurn;
  const effectiveDepartureMinute = snap
    ? ceilToFiveMinutes(floorMod(Math.trunc(params.departureMinute), MINUTES_PER_DAY)) %
      MINUTES_PER_DAY
    : params.departureMinute;
  const normalizedDwells = snap
    ? params.legDwellMinutes.map((d) => Math.max(minTurn, ceilToFiveMinutes(Math.trunc(d))))
    : params.legDwellMinutes;
  const legsPerRun = 2 * Math.max(0, params.stopAirportIds.length - 1);
  const runs = Math.max(
    1,
    Math.trunc(
      params.repeatsPerDay ??
        (legsPerRun > 0 && params.legServiceIds.length > legsPerRun && params.legServiceIds.length % legsPerRun === 0
          ? params.legServiceIds.length / legsPerRun
          : 1),
    ),
  );
  const specs = expandSymmetricStopChain(params.stopAirportIds, normalizedDwells, minTurn, runs);
  const serviceById = new Map<string, RouteServiceView>();
  for (const svc of params.existingServices) {
    serviceById.set(svc.id, svc);
  }

  const baseAirport = params.airportById.get(params.stopAirportIds[0] ?? '');
  const baseOffset = baseAirport?.utcOffsetMinutes ?? 0;
  const anchorOffset = params.timeReference === 'base_local' ? baseOffset : 0;
  const effectiveAxisRef: FlightLineTimeReference =
    params.axisTimeReference ?? params.timeReference;
  const axisOffset = effectiveAxisRef === 'base_local' ? baseOffset : 0;

  let cursor = 0;
  let totalBlockMinutes = 0;
  let totalDwellMinutes = 0;
  let hasPhysicalIssues = false;
  const legs: ComputedFlightLineLeg[] = [];

  for (const spec of specs) {
    const origin = params.airportById.get(spec.originId);
    const dest = params.airportById.get(spec.destinationId);
    const dist = origin && dest ? estimateDistanceMeters(origin, dest) : 1_000_000;
    const minBlock = estimateBlockMinutes(dist, params.aircraftType?.cruiseKmh ?? 820);
    const minScheduledBlockMinutes = ceilToFiveMinutes(minBlock);
    const minExtraFlightMinutes = minScheduledBlockMinutes - minBlock;
    const maxExtra = computeMaxExtraFlightMinutes(minBlock);
    const rawExtra =
      params.legExtraFlightMinutes?.[spec.legIndex] ??
      params.legExtraFlightMinutes?.[spec.legInRunIndex] ??
      0;
    const extraFlightMinutes = snap
      ? Math.max(
          minExtraFlightMinutes,
          Math.min(maxExtra, ceilToFiveMinutes(minBlock + Math.max(0, Math.trunc(rawExtra))) - minBlock),
        )
      : Math.max(0, Math.min(maxExtra, Math.trunc(rawExtra)));
    const block = minBlock + extraFlightMinutes;
    const refFareCents = estimateReferenceFareCents(dist);
    const cabinRefFaresCents = computeCabinReferenceFares(refFareCents);
    const serviceId = asServiceId(params.legServiceIds[spec.legIndex] ?? `SVC_${spec.legId}`);
    const existing = serviceById.get(serviceId);
    const override = params.legOverrides?.[spec.legIndex];
    const activeCabins: readonly CabinClass4[] =
      params.activeCabins && params.activeCabins.length > 0 ? params.activeCabins : ['economy'];

    const defaultEconFareDollars = existing?.cabinFaresCents?.economy
      ? String(Math.max(1, Math.round(Number(existing.cabinFaresCents.economy) / 100)))
      : existing
        ? String(Math.max(1, Math.round(Number(existing.fareCents) / 100)))
        : String(Math.max(10, Math.round(refFareCents / 100)));

    const econOverrideStr =
      override?.cabinFareDollars?.economy !== undefined &&
      override.cabinFareDollars.economy.trim().length > 0
        ? override.cabinFareDollars.economy
        : override?.fareDollars !== undefined && override.fareDollars.trim().length > 0
          ? override.fareDollars
          : defaultEconFareDollars;

    const cabinFareDollarsMutable = {} as Record<CabinClass4, string>;
    const cabinFaresCentsMutable = {} as Record<CabinClass4, number>;
    for (const cabin of CABIN_CLASS4_ORDER) {
      if (cabin === 'economy') {
        cabinFareDollarsMutable.economy = econOverrideStr;
        const parsed = Number(econOverrideStr);
        cabinFaresCentsMutable.economy =
          Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed * 100) : cabinRefFaresCents.economy;
      } else {
        const existingStr = existing?.cabinFaresCents?.[cabin];
        const defaultStr =
          existingStr !== undefined
            ? String(Math.max(1, Math.round(Number(existingStr) / 100)))
            : String(Math.max(10, Math.round(cabinRefFaresCents[cabin] / 100)));
        const overrideStr = override?.cabinFareDollars?.[cabin];
        const chosenStr =
          overrideStr !== undefined && overrideStr.trim().length > 0 ? overrideStr : defaultStr;
        cabinFareDollarsMutable[cabin] = chosenStr;
        const parsed = Number(chosenStr);
        cabinFaresCentsMutable[cabin] =
          Number.isFinite(parsed) && parsed > 0
            ? Math.round(parsed * 100)
            : cabinRefFaresCents[cabin];
      }
    }

    // RT-4b: Always persist full 4-class `cabinFaresCents` on player flights regardless of
    // currently assigned cabin layouts, initialized/backfilled from `computeCabinReferenceFares`.
    const activeCabinFaresCents = normalizeCabinFaresNumber({
      economy: cabinFaresCentsMutable.economy,
      premiumEconomy: cabinFaresCentsMutable.premiumEconomy,
      business: cabinFaresCentsMutable.business,
      first: cabinFaresCentsMutable.first,
    });

    const primaryCabin: CabinClass4 = activeCabins.includes('economy')
      ? 'economy'
      : (activeCabins[0] ?? 'economy');
    const fareDollars = cabinFareDollarsMutable[primaryCabin];
    const fareCents = activeCabinFaresCents
      ? resolvePrimaryFareFromCabinFares(activeCabinFaresCents, cabinFaresCentsMutable.economy)
      : cabinFaresCentsMutable.economy;

    const existingCap = existing?.maxBoardedPassengers ?? null;
    const maxBoardedPassengers =
      override?.maxBoardedPassengers !== undefined ? override.maxBoardedPassengers : existingCap;
    const clearsExistingCap = existingCap !== null && maxBoardedPassengers === null;

    const compat =
      origin && dest
        ? validateLegPhysicalCompatibility({
            origin,
            destination: dest,
            aircraftType: params.aircraftType,
            distanceMeters: dist,
            cabinConfig: params.cabinConfig,
            maxBoardedPassengers,
          })
        : { issues: [], dispatchTelemetry: null };
    if (compat.issues.length > 0) {
      hasPhysicalIssues = true;
    }

    const depOffsetMinutes = cursor;
    const arrOffsetMinutes = cursor + block;
    // Physical UTC instants derive strictly from the Flight Line's fixed anchor (`timeReference`),
    // so toggling the display Reference Axis (`axisTimeReference`) never shifts any leg in UTC.
    const depAnchorTotalMin = effectiveDepartureMinute + depOffsetMinutes;
    const arrAnchorTotalMin = effectiveDepartureMinute + arrOffsetMinutes;

    const depUtcTotalMin = depAnchorTotalMin - anchorOffset;
    const arrUtcTotalMin = arrAnchorTotalMin - anchorOffset;
    const originUtcOffsetMinutes = origin?.utcOffsetMinutes ?? baseOffset;
    const destinationUtcOffsetMinutes = dest?.utcOffsetMinutes ?? baseOffset;

    const depLocalTotalMin = depUtcTotalMin + originUtcOffsetMinutes;
    const arrLocalTotalMin = arrUtcTotalMin + destinationUtcOffsetMinutes;
    const depBaseTotalMin = depUtcTotalMin + baseOffset;
    const arrBaseTotalMin = arrUtcTotalMin + baseOffset;
    const depRefTotalMin = depUtcTotalMin + axisOffset;
    const arrRefTotalMin = arrUtcTotalMin + axisOffset;

    const depLocalMinuteOfDay = floorMod(depLocalTotalMin, MINUTES_PER_DAY);
    const depLocalDayOffset = floorDiv(depLocalTotalMin, MINUTES_PER_DAY);
    const arrLocalMinuteOfDay = floorMod(arrLocalTotalMin, MINUTES_PER_DAY);
    const arrLocalDayOffset = floorDiv(arrLocalTotalMin, MINUTES_PER_DAY);

    const depRefMinuteOfDay = floorMod(depRefTotalMin, MINUTES_PER_DAY);
    const depRefDayOffset = floorDiv(depRefTotalMin, MINUTES_PER_DAY);
    const arrRefMinuteOfDay = floorMod(arrRefTotalMin, MINUTES_PER_DAY);
    const arrRefDayOffset = floorDiv(arrRefTotalMin, MINUTES_PER_DAY);

    const depBaseMinuteOfDay = floorMod(depBaseTotalMin, MINUTES_PER_DAY);
    const depBaseDayOffset = floorDiv(depBaseTotalMin, MINUTES_PER_DAY);
    const arrBaseMinuteOfDay = floorMod(arrBaseTotalMin, MINUTES_PER_DAY);
    const arrBaseDayOffset = floorDiv(arrBaseTotalMin, MINUTES_PER_DAY);

    const depUtcMinuteOfDay = floorMod(depUtcTotalMin, MINUTES_PER_DAY);
    const depUtcDayOffset = floorDiv(depUtcTotalMin, MINUTES_PER_DAY);
    const arrUtcMinuteOfDay = floorMod(arrUtcTotalMin, MINUTES_PER_DAY);
    const arrUtcDayOffset = floorDiv(arrUtcTotalMin, MINUTES_PER_DAY);

    const depDisplayMinuteOfDay =
      effectiveAxisRef === 'base_local' ? depLocalMinuteOfDay : depRefMinuteOfDay;
    const arrDisplayMinuteOfDay =
      effectiveAxisRef === 'base_local' ? arrLocalMinuteOfDay : arrRefMinuteOfDay;
    const depDayOffset = depRefDayOffset;
    const arrDayOffset = arrRefDayOffset;

    totalBlockMinutes += block;
    totalDwellMinutes += spec.dwellAfterArrivalMinutes;
    cursor = arrOffsetMinutes + spec.dwellAfterArrivalMinutes;

    legs.push({
      legIndex: spec.legIndex,
      runIndex: spec.runIndex,
      legInRunIndex: spec.legInRunIndex,
      legId: spec.legId,
      direction: spec.direction,
      flightNumber: params.legFlightNumbers[spec.legIndex] ?? `FL${String(spec.legIndex + 1)}`,
      serviceId,
      originId: spec.originId,
      destinationId: spec.destinationId,
      originIata: origin?.iataCode ?? String(spec.originId),
      destinationIata: dest?.iataCode ?? String(spec.destinationId),
      originUtcOffsetMinutes,
      destinationUtcOffsetMinutes,
      distanceMeters: dist,
      minBlockMinutes: minBlock,
      minScheduledBlockMinutes,
      minExtraFlightMinutes,
      extraFlightMinutes,
      maxExtraFlightMinutes: maxExtra,
      blockMinutes: block,
      dwellAfterArrivalMinutes: spec.dwellAfterArrivalMinutes,
      depOffsetMinutes,
      arrOffsetMinutes,
      depLocalMinuteOfDay,
      depLocalDayOffset,
      arrLocalMinuteOfDay,
      arrLocalDayOffset,
      depRefMinuteOfDay,
      depRefDayOffset,
      arrRefMinuteOfDay,
      arrRefDayOffset,
      depBaseMinuteOfDay,
      depBaseDayOffset,
      arrBaseMinuteOfDay,
      arrBaseDayOffset,
      depUtcMinuteOfDay,
      depUtcDayOffset,
      arrUtcMinuteOfDay,
      arrUtcDayOffset,
      depDisplayMinuteOfDay,
      arrDisplayMinuteOfDay,
      depDayOffset,
      arrDayOffset,
      referenceFareCents: refFareCents,
      cabinReferenceFaresCents: cabinRefFaresCents,
      fareDollars,
      fareCents,
      cabinFareDollars: cabinFareDollarsMutable,
      cabinFaresCents: cabinFaresCentsMutable,
      activeCabinFaresCents,
      maxBoardedPassengers,
      clearsExistingCap,
      throughEligibleAfterLeg: spec.dwellAfterArrivalMinutes <= MAX_THROUGH_DWELL_MINUTES,
      dispatchTelemetry: compat.dispatchTelemetry,
      issues: compat.issues,
    });
  }

  const runCycleMinutes: number[] = [];
  const runStartOffsetsMinutes: number[] = [];
  if (legsPerRun > 0) {
    for (let r = 0; r < runs; r += 1) {
      const runSlice = legs.slice(r * legsPerRun, (r + 1) * legsPerRun);
      const startOff = runSlice[0]?.depOffsetMinutes ?? 0;
      const runDur = runSlice.reduce(
        (acc, l) => acc + l.blockMinutes + l.dwellAfterArrivalMinutes,
        0,
      );
      runStartOffsetsMinutes.push(startOff);
      runCycleMinutes.push(runDur);
    }
  }
  const firstRunCycleMinutes = runCycleMinutes[0] ?? cursor;

  let maxRepeatsPerDay = computeMaxRepeatsPerDay(firstRunCycleMinutes);
  if (runs > 1) {
    if (cursor > MINUTES_PER_DAY) {
      // Find how many of the currently drafted runs fit inside 24h (1440m)
      let acc = 0;
      let fitCount = 1;
      for (let r = 0; r < runCycleMinutes.length; r += 1) {
        acc += runCycleMinutes[r] ?? 0;
        if (acc <= MINUTES_PER_DAY) {
          fitCount = r + 1;
        } else {
          break;
        }
      }
      maxRepeatsPerDay = Math.max(1, fitCount);
    } else if (firstRunCycleMinutes > 0) {
      const additionalRuns = Math.floor((MINUTES_PER_DAY - cursor) / firstRunCycleMinutes);
      maxRepeatsPerDay = Math.max(runs, Math.min(24, runs + additionalRuns));
    }
  }

  return {
    legs,
    legsPerRun,
    runCycleMinutes,
    runStartOffsetsMinutes,
    firstRunCycleMinutes,
    totalBlockMinutes,
    totalDwellMinutes,
    totalCycleMinutes: cursor,
    maxRepeatsPerDay,
    isLongHaulOver24h: firstRunCycleMinutes > MINUTES_PER_DAY,
    hasPhysicalIssues,
  };
}

export type FlightLineInputTimeMode = 'airport_local' | 'reference';

/**
 * Computes shortest signed minute delta in `(-720, +720]` when moving a clock-of-day input
 * from `currentMinOfDay` to `targetMinOfDay` (handling midnight crossings cleanly).
 */
export function computeSignedMinuteDelta(currentMinOfDay: number, targetMinOfDay: number): number {
  const cur = floorMod(Math.trunc(currentMinOfDay), MINUTES_PER_DAY);
  const tgt = floorMod(Math.trunc(targetMinOfDay), MINUTES_PER_DAY);
  let delta = tgt - cur;
  if (delta > MINUTES_PER_DAY / 2) {
    delta -= MINUTES_PER_DAY;
  } else if (delta <= -MINUTES_PER_DAY / 2) {
    delta += MINUTES_PER_DAY;
  }
  return delta;
}

export function formatDayOffsetBadge(dayOffset: number): string {
  if (dayOffset > 0) return `+${String(dayOffset)}`;
  if (dayOffset < 0) return String(dayOffset);
  return '';
}

/**
 * Applies an independent per-leg `Dep` edit:
 * - Leg 0 (`Leg 1`): shifts the Flight Line `departureMinute` (converting from Airport Local when needed).
 * - Leg `i > 0`: adjusts preceding ground turnaround dwell `legDwellMinutes[i - 1]` (clamped to `[minTurnaround, 2880]`).
 *   When `cascadeDwells` is OFF, absorbs `-actualDelta` in `legDwellMinutes[i]` clamped to `>= minTurnaround`.
 */
export function applyFlightLineLegDepEdit(params: {
  readonly legIndex: number;
  readonly targetMinuteOfDay: number;
  readonly inputTimeMode: FlightLineInputTimeMode;
  /** Canonical schedule anchor timezone for `departureMinute`. */
  readonly timeReference: FlightLineTimeReference;
  /** Optional display Reference Axis (`'base_local' | 'utc'`); defaults to `timeReference`. */
  readonly axisTimeReference?: FlightLineTimeReference | undefined;
  readonly baseUtcOffsetMinutes: number;
  readonly departureMinute: number;
  readonly legDwellMinutes: readonly number[];
  readonly legs: readonly ComputedFlightLineLeg[];
  readonly minTurnaroundMinutes: number;
  readonly cascadeDwells: boolean;
  readonly snapToFiveMinuteGrid?: boolean | undefined;
}): {
  readonly departureMinute: number;
  readonly legDwellMinutes: readonly number[];
} {
  const {
    legIndex,
    targetMinuteOfDay,
    inputTimeMode,
    timeReference,
    axisTimeReference,
    baseUtcOffsetMinutes,
    departureMinute,
    legDwellMinutes,
    legs,
    minTurnaroundMinutes,
    cascadeDwells,
    snapToFiveMinuteGrid = false,
  } = params;
  const rawTarget = floorMod(Math.trunc(targetMinuteOfDay), MINUTES_PER_DAY);
  const safeTarget = snapToFiveMinuteGrid
    ? ceilToFiveMinutes(rawTarget) % MINUTES_PER_DAY
    : rawTarget;
  const effectiveMinTurn = snapToFiveMinuteGrid
    ? ceilToFiveMinutes(minTurnaroundMinutes)
    : minTurnaroundMinutes;
  const nextDwells = [...legDwellMinutes];

  if (legIndex === 0) {
    const effectiveAxisRef: FlightLineTimeReference = axisTimeReference ?? timeReference;
    const anchorOffset = timeReference === 'base_local' ? baseUtcOffsetMinutes : 0;
    const axisOffset = effectiveAxisRef === 'base_local' ? baseUtcOffsetMinutes : 0;
    let nextDeparture =
      inputTimeMode === 'airport_local'
        ? // Origin of Leg 1 is Stop 1 (`baseId`), so `safeTarget` is Base Local -> convert to anchor.
          floorMod(safeTarget - baseUtcOffsetMinutes + anchorOffset, MINUTES_PER_DAY)
        : // `safeTarget` is in the active display Reference Axis -> convert to anchor.
          floorMod(safeTarget - axisOffset + anchorOffset, MINUTES_PER_DAY);
    if (snapToFiveMinuteGrid) {
      nextDeparture = ceilToFiveMinutes(nextDeparture) % MINUTES_PER_DAY;
    }
    return {
      departureMinute: nextDeparture,
      legDwellMinutes: nextDwells,
    };
  }

  const leg = legs[legIndex];
  const prevIdx = legIndex - 1;
  if (!leg || prevIdx < 0 || prevIdx >= nextDwells.length) {
    return { departureMinute, legDwellMinutes: nextDwells };
  }

  const currentDepMin =
    inputTimeMode === 'airport_local' ? leg.depLocalMinuteOfDay : leg.depRefMinuteOfDay;
  const signedDelta = computeSignedMinuteDelta(currentDepMin, safeTarget);
  const prevDwell = nextDwells[prevIdx] ?? effectiveMinTurn;
  const candidateDwell = prevDwell + signedDelta;
  const snappedDwell = snapToFiveMinuteGrid ? ceilToFiveMinutes(candidateDwell) : candidateDwell;
  const clampedDwell = Math.max(effectiveMinTurn, Math.min(2880, snappedDwell));
  const actualDelta = clampedDwell - prevDwell;
  nextDwells[prevIdx] = clampedDwell;

  if (!cascadeDwells && legIndex < nextDwells.length && actualDelta !== 0) {
    const curLegDwell = nextDwells[legIndex] ?? effectiveMinTurn;
    const absorbed = curLegDwell - actualDelta;
    nextDwells[legIndex] = Math.max(
      effectiveMinTurn,
      Math.min(2880, snapToFiveMinuteGrid ? ceilToFiveMinutes(absorbed) : absorbed),
    );
  }

  return {
    departureMinute,
    legDwellMinutes: nextDwells,
  };
}

/**
 * Applies an independent per-leg `Arr` edit:
 * - Adjusts `legExtraFlightMinutes[legIndex]` clamped to `[minExtra, leg.maxExtraFlightMinutes]`.
 * - When `cascadeDwells` is ON, downstream legs shift with the new arrival time.
 * - When `cascadeDwells` is OFF, `legDwellMinutes[legIndex]` absorbs `-actualDelta` where `>= minTurnaroundMinutes`.
 */
export function applyFlightLineLegArrEdit(params: {
  readonly legIndex: number;
  readonly targetMinuteOfDay: number;
  readonly inputTimeMode: FlightLineInputTimeMode;
  readonly legExtraFlightMinutes: readonly number[];
  readonly legDwellMinutes: readonly number[];
  readonly legs: readonly ComputedFlightLineLeg[];
  readonly minTurnaroundMinutes: number;
  readonly cascadeDwells: boolean;
  readonly snapToFiveMinuteGrid?: boolean | undefined;
}): {
  readonly legExtraFlightMinutes: readonly number[];
  readonly legDwellMinutes: readonly number[];
} {
  const {
    legIndex,
    targetMinuteOfDay,
    inputTimeMode,
    legExtraFlightMinutes,
    legDwellMinutes,
    legs,
    minTurnaroundMinutes,
    cascadeDwells,
    snapToFiveMinuteGrid = false,
  } = params;
  const effectiveMinTurn = snapToFiveMinuteGrid
    ? ceilToFiveMinutes(minTurnaroundMinutes)
    : minTurnaroundMinutes;
  const leg = legs[legIndex];
  const nextExtras = Array.from({ length: legs.length }, (_, i) => legExtraFlightMinutes[i] ?? 0);
  const nextDwells = Array.from(
    { length: legs.length },
    (_, i) => legDwellMinutes[i] ?? effectiveMinTurn,
  );
  if (!leg) {
    return { legExtraFlightMinutes: nextExtras, legDwellMinutes: nextDwells };
  }

  const rawTarget = floorMod(Math.trunc(targetMinuteOfDay), MINUTES_PER_DAY);
  const safeTarget = snapToFiveMinuteGrid
    ? ceilToFiveMinutes(rawTarget) % MINUTES_PER_DAY
    : rawTarget;
  const currentArrMin =
    inputTimeMode === 'airport_local' ? leg.arrLocalMinuteOfDay : leg.arrRefMinuteOfDay;
  const signedDelta = computeSignedMinuteDelta(currentArrMin, safeTarget);

  const prevExtra = leg.extraFlightMinutes;
  const minAllowedExtra = snapToFiveMinuteGrid ? leg.minExtraFlightMinutes : 0;
  const rawNextExtra = prevExtra + signedDelta;
  const snappedNextExtra = snapToFiveMinuteGrid
    ? ceilToFiveMinutes(leg.minBlockMinutes + Math.max(0, rawNextExtra)) - leg.minBlockMinutes
    : rawNextExtra;
  const nextExtra = Math.max(
    minAllowedExtra,
    Math.min(leg.maxExtraFlightMinutes, snappedNextExtra),
  );
  const actualDelta = nextExtra - prevExtra;
  nextExtras[legIndex] = nextExtra;

  if (!cascadeDwells && actualDelta !== 0) {
    const curDwell = nextDwells[legIndex] ?? effectiveMinTurn;
    const absorbed = curDwell - actualDelta;
    nextDwells[legIndex] = Math.max(
      effectiveMinTurn,
      Math.min(2880, snapToFiveMinuteGrid ? ceilToFiveMinutes(absorbed) : absorbed),
    );
  }

  return {
    legExtraFlightMinutes: nextExtras,
    legDwellMinutes: nextDwells,
  };
}

export interface ApexSafeThroughOffer {
  readonly chainKey: string;
  readonly direction: 'outbound' | 'inbound';
  readonly throughServiceId: ReturnType<typeof asThroughServiceId>;
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly originIata: string;
  readonly destinationIata: string;
  readonly viaIatas: readonly string[];
  readonly serviceIds: readonly ReturnType<typeof asServiceId>[];
  readonly fareDollars: string;
  readonly fareCents: number;
  readonly cabinFaresCents?: CabinFaresCents;
  readonly referenceFareCents: number;
  readonly detourRatio: number;
  readonly detourValid: boolean;
  readonly dwellValid: boolean;
  readonly enabled: boolean;
}

/**
 * Generates candidate `ThroughService` offers strictly within the outbound leg sequence
 * (`0 .. K-2`) and strictly within the inbound leg sequence (`K-1 .. 2*(K-1)-1`)—never
 * spanning across the turnaround apex `S_K`.
 */
export function deriveApexSafeThroughCandidates(params: {
  readonly flightLineId: FlightLineId;
  readonly stopAirportIds: readonly AirportId[];
  readonly legs: readonly ComputedFlightLineLeg[];
  readonly existingThroughServices: readonly RouteThroughServiceView[];
  readonly savedDraftFares?: readonly FlightLineThroughDraftFare[];
  readonly overrides?: Readonly<Record<string, { readonly enabled?: boolean; readonly fareDollars?: string }>>;
  readonly airportById: ReadonlyMap<string, PublicAirportView>;
}): readonly ApexSafeThroughOffer[] {
  const stopCount = params.stopAirportIds.length;
  const outboundCount = stopCount - 1;
  const legsPerRun = outboundCount * 2;
  if (stopCount < 3 || params.legs.length < legsPerRun) return [];

  const runCount = Math.max(1, Math.floor(params.legs.length / legsPerRun));
  const existingByChain = new Map<string, RouteThroughServiceView>();
  for (const ts of params.existingThroughServices) {
    if (ts.lifecycle === 'discontinued') continue;
    existingByChain.set(ts.legServiceIds.join('|'), ts);
  }
  const savedDraftByChain = new Map<string, FlightLineThroughDraftFare>();
  for (const d of params.savedDraftFares ?? []) {
    savedDraftByChain.set(d.legServiceIds.join('|'), d);
  }

  const flTag = String(params.flightLineId).replace(/[^A-Za-z0-9]/g, '');
  const offers: ApexSafeThroughOffer[] = [];

  for (let runIndex = 0; runIndex < runCount; runIndex += 1) {
    const runStart = runIndex * legsPerRun;
    const runTag = runIndex > 0 ? `_R${String(runIndex + 1)}` : '';
    const chainPrefix = runIndex > 0 ? `r${String(runIndex + 1)}:` : '';
    const ranges: readonly {
      readonly dir: 'outbound' | 'inbound';
      readonly start: number;
      readonly end: number;
    }[] = [
      { dir: 'outbound', start: runStart, end: runStart + outboundCount },
      { dir: 'inbound', start: runStart + outboundCount, end: runStart + legsPerRun },
    ];

    for (const range of ranges) {
      for (let s = range.start; s < range.end; s += 1) {
        for (let e = s + 1; e < range.end; e += 1) {
          const slice = params.legs.slice(s, e + 1);
          if (slice.length < 2) continue;
          const first = slice[0];
          const last = slice[slice.length - 1];
          if (!first || !last) continue;
          const origAp = params.airportById.get(first.originId);
          const destAp = params.airportById.get(last.destinationId);
          if (!origAp || !destAp || origAp.id === destAp.id) continue;

          const serviceIds = slice.map((l) => l.serviceId);
          const serviceKey = serviceIds.join('|');
          const chainKey = `${chainPrefix}${range.dir}:${first.originId}->${slice.map((l) => l.destinationId).join('->')}`;
          const viaIatas = slice.slice(0, -1).map((l) => l.destinationIata);

          const totalPathMeters = slice.reduce((acc, l) => acc + l.distanceMeters, 0);
          const directMeters = estimateDistanceMeters(origAp, destAp);
          const detourValid =
            BigInt(totalPathMeters) * MAX_THROUGH_DETOUR_DENOMINATOR <=
            BigInt(directMeters) * MAX_THROUGH_DETOUR_NUMERATOR;
          const detourRatio = directMeters > 0 ? totalPathMeters / directMeters : 99;
          const dwellValid = slice
            .slice(0, -1)
            .every((l) => l.dwellAfterArrivalMinutes <= MAX_THROUGH_DWELL_MINUTES);

          const refFareCents = estimateReferenceFareCents(directMeters);
          const existing = existingByChain.get(serviceKey);
          const savedDraft = savedDraftByChain.get(serviceKey);

          const throughServiceId = asThroughServiceId(
            existing?.id ??
              savedDraft?.throughServiceId ??
              `THRU_${flTag}${runTag}_${origAp.iataCode}_${viaIatas.join('_')}_${destAp.iataCode}`,
          );

          // P1-1.6c + P1-1.7 + P1-1.7a: Auto-sum component leg fares (and per-cabin fares when multi-cabin)
          // strictly within each individual run's outbound or inbound half.
          const hasMultiCabinLegs = slice.some((l) => l.activeCabinFaresCents !== undefined);
          let throughCabinFares: CabinFaresCents | undefined;
          if (hasMultiCabinLegs) {
            const summed: Partial<Record<CabinClass4, number>> = {};
            for (const cabin of CABIN_CLASS4_ORDER) {
              const presentOnAny = slice.some((l) => l.activeCabinFaresCents?.[cabin] !== undefined);
              if (!presentOnAny) continue;
              summed[cabin] = slice.reduce(
                (acc, l) => acc + (l.activeCabinFaresCents?.[cabin] ?? l.cabinFaresCents[cabin]),
                0,
              );
            }
            throughCabinFares = normalizeCabinFaresNumber(summed);
          }
          const sumScalarFareCents = slice.reduce((acc, l) => acc + l.fareCents, 0);
          const fareCents = throughCabinFares
            ? resolvePrimaryFareFromCabinFares(throughCabinFares, sumScalarFareCents)
            : sumScalarFareCents;
          const fareDollars = String(Math.max(1, Math.round(fareCents / 100)));
          const enabled = detourValid && dwellValid;

          offers.push({
            chainKey,
            direction: range.dir,
            throughServiceId,
            originId: origAp.id,
            destinationId: destAp.id,
            originIata: origAp.iataCode,
            destinationIata: destAp.iataCode,
            viaIatas,
            serviceIds,
            fareDollars,
            fareCents,
            ...(throughCabinFares !== undefined ? { cabinFaresCents: throughCabinFares } : {}),
            referenceFareCents: refFareCents,
            detourRatio,
            detourValid,
            dwellValid,
            enabled,
          });
        }
      }
    }
  }

  return offers;
}

/**
 * Computes UTC `departureMinuteOfWeek` (`0..10079`) for weekday `0=Mon..6=Sun` of a Flight Line.
 */
export function computeFlightLineCycleUtcDeparture(params: {
  readonly weekdayIndex: number; // 0=Mon..6=Sun in Flight Line's timeReference
  readonly departureMinute: number; // 0..1439
  readonly timeReference: FlightLineTimeReference;
  readonly baseUtcOffsetMinutes: number;
}): number {
  const refWeekMin = params.weekdayIndex * MINUTES_PER_DAY + params.departureMinute;
  const offset = params.timeReference === 'base_local' ? params.baseUtcOffsetMinutes : 0;
  return floorMod(refWeekMin - offset, MINUTES_PER_WEEK);
}

/**
 * Deterministic `RotationId` for a Flight Line weekday cycle:
 * - `repeatIndex === 0`: `ROT_<FL_ID>_D<1..7>` (100% backward-compatible)
 * - `repeatIndex >= 1`: `ROT_<FL_ID>_D<1..7>_R<2..R>` (P1-1.7 daily repeats).
 */
export function buildFlightLineCycleRotationId(
  flightLineId: FlightLineId,
  weekdayIndex: number,
  repeatIndex = 0,
): ReturnType<typeof asRotationId> {
  const base = `ROT_${String(flightLineId)}_D${String(weekdayIndex + 1)}`;
  return asRotationId(repeatIndex > 0 ? `${base}_R${String(repeatIndex + 1)}` : base);
}

export function buildFlightLineCycleRotation(params: {
  readonly flightLineId: FlightLineId;
  readonly weekdayIndex: number;
  readonly repeatIndex?: number | undefined;
  readonly aircraftRef: AircraftRef;
  readonly departureMinuteOfWeek: number;
  readonly legServiceIds: readonly ReturnType<typeof asServiceId>[];
  readonly legDwellMinutes: readonly number[];
  readonly legExtraFlightMinutes?: readonly number[] | undefined;
}): RotationTemplate {
  return {
    rotationId: buildFlightLineCycleRotationId(
      params.flightLineId,
      params.weekdayIndex,
      params.repeatIndex ?? 0,
    ),
    aircraft: params.aircraftRef,
    departureMinuteOfWeek: params.departureMinuteOfWeek,
    legs: params.legServiceIds.map((serviceId, idx) => {
      const extra = Math.max(0, Math.trunc(params.legExtraFlightMinutes?.[idx] ?? 0));
      return {
        legId: `L${String(idx + 1)}`,
        serviceId,
        dwellAfterArrivalMinutes: params.legDwellMinutes[idx] ?? 45,
        ...(extra > 0 ? { extraFlightMinutes: extra } : {}),
      };
    }),
  };
}

/**
 * Materializes `R = repeatsPerDay` consecutive daily rotations on one weekday `d`:
 * - When `legServiceIds` carries expanded per-run entries (`R * legsPerRun`, `P1-1.7a`), slices
 *   each run's own services/dwells/extras at `runStartOffsetsMinutes[r]`.
 * - When `legServiceIds` carries compact legacy entries (`legsPerRun`), repeats the single leg set
 *   at `r * singleCycleMinutes`.
 */
export function buildFlightLineDayRotations(params: {
  readonly flightLineId: FlightLineId;
  readonly weekdayIndex: number;
  readonly aircraftRef: AircraftRef;
  readonly firstDepartureMinuteOfWeek: number;
  readonly singleCycleMinutes: number;
  readonly repeatsPerDay?: number | undefined;
  readonly runStartOffsetsMinutes?: readonly number[] | undefined;
  readonly legsPerRun?: number | undefined;
  readonly legServiceIds: readonly ReturnType<typeof asServiceId>[];
  readonly legDwellMinutes: readonly number[];
  readonly legExtraFlightMinutes?: readonly number[] | undefined;
}): readonly RotationTemplate[] {
  const R = Math.max(1, Math.trunc(params.repeatsPerDay ?? 1));
  const inferredLegsPerRun =
    params.legsPerRun ??
    (R > 1 && params.legServiceIds.length % R === 0 && params.legServiceIds.length >= R * 2
      ? params.legServiceIds.length / R
      : params.legServiceIds.length);
  const isExpanded = R > 1 && params.legServiceIds.length === R * inferredLegsPerRun;
  const rotations: RotationTemplate[] = [];
  for (let r = 0; r < R; r += 1) {
    const startIdx = isExpanded ? r * inferredLegsPerRun : 0;
    const endIdx = isExpanded ? (r + 1) * inferredLegsPerRun : params.legServiceIds.length;
    const depOffset = params.runStartOffsetsMinutes?.[r] ?? r * params.singleCycleMinutes;
    rotations.push(
      buildFlightLineCycleRotation({
        flightLineId: params.flightLineId,
        weekdayIndex: params.weekdayIndex,
        repeatIndex: r,
        aircraftRef: params.aircraftRef,
        departureMinuteOfWeek: floorMod(
          params.firstDepartureMinuteOfWeek + depOffset,
          MINUTES_PER_WEEK,
        ),
        legServiceIds: params.legServiceIds.slice(startIdx, endIdx),
        legDwellMinutes: params.legDwellMinutes.slice(startIdx, endIdx),
        ...(params.legExtraFlightMinutes !== undefined
          ? { legExtraFlightMinutes: params.legExtraFlightMinutes.slice(startIdx, endIdx) }
          : {}),
      }),
    );
  }
  return rotations;
}

export interface EffectiveTailSnapshot {
  readonly tailKey: string; // committed: aircraft.id; planned: `planned:${planningKey}`
  readonly kind: 'committed' | 'planned';
  readonly aircraftId: AircraftId | null;
  readonly plannedAircraft: PlannedAircraftView | null;
  readonly aircraftRef: AircraftRef;
  readonly label: string;
  readonly baseId: AirportId;
  readonly currentAirportId?: AirportId | undefined;
  readonly typeId: string;
  readonly cabinConfig: AircraftCabinConfig | undefined;
  readonly configuredSeats: number;
  readonly rotations: readonly RotationTemplate[];
  /** Authoritative `activeRevision.rotations` still flying until any staged `pendingTransition` activates. */
  readonly activeCommittedRotations?: readonly RotationTemplate[] | undefined;
  readonly earliestUnfrozenTransitionMinute: number | null;
  readonly groundOccupancyUntilMinute: number;
  readonly operationalState?: TailOperationalState | undefined;
  readonly pendingTransition?: PendingTailTransition | null | undefined;
  readonly inFlightOccurrence?:
    | Pick<
        PublicScheduledLegView,
        'id' | 'originId' | 'destinationId' | 'departureMinute' | 'arrivalMinute' | 'isFerry'
      >
    | null
    | undefined;
  readonly frozenOccurrences: readonly GanttFrozenOccurrenceInput[];
}

export interface CycleTailOwner {
  readonly tailKey: string;
  readonly kind: 'committed' | 'planned';
  readonly aircraftId: AircraftId | null;
  readonly planId: BatchId | null;
  readonly batchRef: string | null;
  readonly label: string;
  readonly rotationId: string;
}

export interface FlightLineCycleOwnership {
  readonly flightLineId: FlightLineId;
  /** Map from weekdayIndex (0..6) to owning tail, or null if unassigned (`No Plane`). */
  readonly ownerByWeekday: Readonly<Record<number, CycleTailOwner | null>>;
  readonly assignedCount: number;
  readonly activeCount: number;
  readonly unassignedWeekdays: readonly number[];
}

export function rotationMatchesFlightLineCycle(params: {
  readonly rotation: RotationTemplate;
  readonly flightLine: Pick<
    FlightLineView,
    'id' | 'legServiceIds' | 'departureMinute' | 'timeReference' | 'repeatsPerDay'
  >;
  readonly weekdayIndex: number;
  readonly baseUtcOffsetMinutes: number;
}): boolean {
  const { rotation, flightLine, weekdayIndex, baseUtcOffsetMinutes } = params;
  const repeats = Math.max(1, Math.trunc(flightLine.repeatsPerDay ?? 1));
  const run1LegCount =
    repeats > 1 && flightLine.legServiceIds.length % repeats === 0
      ? flightLine.legServiceIds.length / repeats
      : flightLine.legServiceIds.length;
  if (rotation.legs.length !== run1LegCount) return false;
  for (let i = 0; i < rotation.legs.length; i += 1) {
    if (rotation.legs[i]?.serviceId !== flightLine.legServiceIds[i]) {
      return false;
    }
  }
  const expectedUtc = computeFlightLineCycleUtcDeparture({
    weekdayIndex,
    departureMinute: flightLine.departureMinute,
    timeReference: flightLine.timeReference,
    baseUtcOffsetMinutes,
  });
  return rotation.departureMinuteOfWeek === expectedUtc;
}

const FLIGHT_LINE_ROTATION_ID_RE = /^ROT_(.+)_D([1-7])(?:_R([1-9]\d*))?$/;

export interface ParsedFlightLineRotationId {
  readonly flightLineId: string;
  readonly weekdayIndex: number;
  readonly runIndex: number;
}

export function parseFlightLineRotationId(
  rotationId: string,
): ParsedFlightLineRotationId | null {
  const match = FLIGHT_LINE_ROTATION_ID_RE.exec(rotationId);
  if (!match?.[1] || !match[2]) {
    return null;
  }
  const dayNum = Number(match[2]);
  const runNum = match[3] ? Number(match[3]) : 1;
  if (!Number.isInteger(dayNum) || dayNum < 1 || dayNum > 7) {
    return null;
  }
  if (!Number.isInteger(runNum) || runNum < 1) {
    return null;
  }
  return {
    flightLineId: match[1],
    weekdayIndex: dayNum - 1,
    runIndex: runNum - 1,
  };
}

export function rotationBelongsToFlightLine(params: {
  readonly rotation: RotationTemplate;
  readonly flightLine: {
    readonly id: FlightLineId;
    readonly legServiceIds: readonly ReturnType<typeof asServiceId>[];
    readonly stopAirportIds?: readonly AirportId[] | undefined;
    readonly repeatsPerDay?: number | undefined;
  };
  readonly claimDisjointServices?: boolean | undefined;
}): boolean {
  const parsedRot = parseFlightLineRotationId(String(params.rotation.rotationId));
  if (parsedRot?.flightLineId === String(params.flightLine.id)) {
    return true;
  }
  const allSvcs = params.flightLine.legServiceIds;
  if (allSvcs.length === 0 || params.rotation.legs.length === 0) {
    return false;
  }

  const candidateWidths = new Set<number>();
  if (params.flightLine.stopAirportIds && params.flightLine.stopAirportIds.length >= 2) {
    const stopPerRun = 2 * (params.flightLine.stopAirportIds.length - 1);
    if (stopPerRun > 0 && allSvcs.length % stopPerRun === 0) {
      candidateWidths.add(stopPerRun);
    }
  }
  const repeats = Math.max(1, Math.trunc(params.flightLine.repeatsPerDay ?? 1));
  if (repeats > 1 && allSvcs.length % repeats === 0) {
    candidateWidths.add(allSvcs.length / repeats);
  }
  candidateWidths.add(allSvcs.length);
  if (params.rotation.legs.length >= 2 && allSvcs.length % params.rotation.legs.length === 0) {
    candidateWidths.add(params.rotation.legs.length);
  }

  if (candidateWidths.has(params.rotation.legs.length)) {
    const perRun = params.rotation.legs.length;
    const runCount = Math.max(1, Math.floor(allSvcs.length / perRun));
    for (let r = 0; r < runCount; r += 1) {
      const start = r * perRun;
      if (params.rotation.legs.every((leg, idx) => leg.serviceId === allSvcs[start + idx])) {
        return true;
      }
    }
  }

  if (params.claimDisjointServices !== false) {
    const ownedServiceSet = new Set<string>(allSvcs.map(String));
    if (params.rotation.legs.some((leg) => ownedServiceSet.has(String(leg.serviceId)))) {
      return true;
    }
  }

  return false;
}

/**
 * Dynamically derives every Flight Line's per-weekday cycle tail ownership strictly from
 * effective committed + projected `SetAircraftSchedule` rotations (zero stale pointers).
 */
export function resolveFlightLineCycleAssignments(params: {
  readonly flightLines: readonly FlightLineView[];
  readonly tails: readonly EffectiveTailSnapshot[];
  readonly airportById: ReadonlyMap<string, PublicAirportView>;
}): ReadonlyMap<FlightLineId, FlightLineCycleOwnership> {
  const result = new Map<FlightLineId, FlightLineCycleOwnership>();

  for (const fl of params.flightLines) {
    const baseOffset = params.airportById.get(fl.baseId)?.utcOffsetMinutes ?? 0;
    const ownerByWeekday: Record<number, CycleTailOwner | null> = {};
    const unassignedWeekdays: number[] = [];
    let assignedCount = 0;

    for (const day of fl.activeWeekdays) {
      let matchedOwner: CycleTailOwner | null = null;
      const expectedRotId = String(buildFlightLineCycleRotationId(fl.id, day));

      for (const tail of params.tails) {
        const matchRot =
          tail.rotations.find(
            (rot) =>
              String(rot.rotationId) === expectedRotId ||
              rotationMatchesFlightLineCycle({
                rotation: rot,
                flightLine: fl,
                weekdayIndex: day,
                baseUtcOffsetMinutes: baseOffset,
              }),
          ) ??
          tail.rotations.find((rot) => {
            const parsed = parseFlightLineRotationId(String(rot.rotationId));
            return parsed !== null && parsed.flightLineId === String(fl.id) && parsed.weekdayIndex === day;
          });
        if (matchRot) {
          matchedOwner = {
            tailKey: tail.tailKey,
            kind: tail.kind,
            aircraftId: tail.aircraftId,
            planId: tail.plannedAircraft?.planId ?? null,
            batchRef: tail.plannedAircraft?.batchRef ?? null,
            label: tail.label,
            rotationId: String(matchRot.rotationId),
          };
          break;
        }
      }

      ownerByWeekday[day] = matchedOwner;
      if (matchedOwner) {
        assignedCount += 1;
      } else {
        unassignedWeekdays.push(day);
      }
    }

    result.set(fl.id, {
      flightLineId: fl.id,
      ownerByWeekday,
      assignedCount,
      activeCount: fl.activeWeekdays.length,
      unassignedWeekdays,
    });
  }

  return result;
}

/**
 * Gracefully synthesizes virtual `FlightLineView`s for any legacy / pre-P1-1.6 aircraft rotations
 * whose `legServiceIds` are not already represented by a persisted `FlightLineView`.
 */
export function synthesizeLegacyFlightLines(params: {
  readonly persistedFlightLines: readonly FlightLineView[];
  readonly tails: readonly EffectiveTailSnapshot[];
  readonly ownServices: readonly RouteServiceView[];
  readonly airportById: ReadonlyMap<string, PublicAirportView>;
  readonly airlineId: AirlineId;
  readonly airlineName?: string;
}): readonly FlightLineView[] {
  const coveredServiceChains = new Set<string>(
    params.persistedFlightLines.map((fl) => fl.legServiceIds.join('|')),
  );
  const claimedServiceIds = new Set<string>();
  for (const fl of params.persistedFlightLines) {
    for (const sid of fl.legServiceIds) {
      claimedServiceIds.add(String(sid));
    }
  }
  const serviceById = new Map<string, RouteServiceView>();
  for (const svc of params.ownServices) {
    serviceById.set(svc.id, svc);
  }

  // Group uncovered symmetric rotations by (baseId, typeId, legServiceIds, localDepMin)
  const grouped = new Map<
    string,
    {
      readonly baseId: AirportId;
      readonly typeId: string;
      readonly stopAirportIds: readonly AirportId[];
      readonly legServiceIds: readonly ReturnType<typeof asServiceId>[];
      readonly legDwellMinutes: readonly number[];
      readonly legExtraFlightMinutes?: readonly number[];
      readonly departureMinute: number;
      readonly weekdays: Set<number>;
    }
  >();

  for (const tail of params.tails) {
    const baseOffset = params.airportById.get(tail.baseId)?.utcOffsetMinutes ?? 0;
    for (const rot of tail.rotations) {
      if (rot.legs.length < 2 || rot.legs.length % 2 !== 0) continue;
      if (
        params.persistedFlightLines.some((fl) =>
          rotationBelongsToFlightLine({ rotation: rot, flightLine: fl }),
        )
      ) {
        continue;
      }
      const legSvcIds = rot.legs.map((l) => l.serviceId);
      if (legSvcIds.some((sid) => claimedServiceIds.has(String(sid)))) continue;
      const chainKey = legSvcIds.join('|');
      if (coveredServiceChains.has(chainKey)) continue;

      // Verify symmetric out-and-back stop chain anchored at tail.baseId
      const half = rot.legs.length / 2;
      if (half > 4) continue;
      const stops: AirportId[] = [];
      let symmetric = true;
      for (let i = 0; i < half; i += 1) {
        const legId = legSvcIds[i];
        const svc = legId ? serviceById.get(legId) : undefined;
        if (!svc) {
          symmetric = false;
          break;
        }
        if (i === 0) {
          if (svc.originId !== tail.baseId) {
            symmetric = false;
            break;
          }
          stops.push(asAirportId(svc.originId));
        } else if (svc.originId !== stops[stops.length - 1]) {
          symmetric = false;
          break;
        }
        stops.push(asAirportId(svc.destinationId));
      }
      if (!symmetric || new Set(stops).size !== stops.length) continue;

      for (let i = 0; i < half; i += 1) {
        const retLegId = legSvcIds[half + i];
        const retSvc = retLegId ? serviceById.get(retLegId) : undefined;
        const expectedOrig = stops[half - i];
        const expectedDest = stops[half - i - 1];
        if (!retSvc || retSvc.originId !== expectedOrig || retSvc.destinationId !== expectedDest) {
          symmetric = false;
          break;
        }
      }
      if (!symmetric) continue;

      const localWeekMin = floorMod(rot.departureMinuteOfWeek + baseOffset, MINUTES_PER_WEEK);
      const dayIdx = Math.floor(localWeekMin / MINUTES_PER_DAY);
      const depMin = localWeekMin % MINUTES_PER_DAY;
      const groupKey = `${tail.baseId}|${tail.typeId}|${chainKey}|${String(depMin)}`;

      let bucket = grouped.get(groupKey);
      if (!bucket) {
        const extras = rot.legs.map((l) => l.extraFlightMinutes ?? 0);
        bucket = {
          baseId: tail.baseId,
          typeId: tail.typeId,
          stopAirportIds: stops,
          legServiceIds: legSvcIds,
          legDwellMinutes: rot.legs.map((l) => l.dwellAfterArrivalMinutes),
          ...(extras.some((m) => m > 0) ? { legExtraFlightMinutes: extras } : {}),
          departureMinute: depMin,
          weekdays: new Set<number>(),
        };
        grouped.set(groupKey, bucket);
      }
      bucket.weekdays.add(dayIdx);
    }
  }

  if (grouped.size === 0) return params.persistedFlightLines;

  const synthesized: FlightLineView[] = [...params.persistedFlightLines];
  const airlineCode = deriveAirlineFlightPrefix(params.airlineName ?? 'AT');
  let seq = 1;
  const sortedKeys = [...grouped.keys()].sort(compareCodepoint);
  for (const key of sortedKeys) {
    const b = grouped.get(key);
    if (!b) continue;
    const id = asFlightLineId(`FL_LEG_${String(seq).padStart(2, '0')}`);
    const prefix = `${airlineCode}${String(900 + seq * 10)}`;
    synthesized.push({
      id,
      airlineId: params.airlineId,
      flightNumberPrefix: prefix,
      legFlightNumbers: b.legServiceIds.map((_, idx) => `${airlineCode}${String(900 + seq * 10 + idx + 1)}`),
      baseId: b.baseId,
      stopAirportIds: [...b.stopAirportIds],
      aircraftTypeId: b.typeId as FlightLineView['aircraftTypeId'],
      timeReference: 'base_local',
      departureMinute: b.departureMinute,
      legDwellMinutes: [...b.legDwellMinutes],
      ...(b.legExtraFlightMinutes ? { legExtraFlightMinutes: [...b.legExtraFlightMinutes] } : {}),
      activeWeekdays: [...b.weekdays].sort((a, bDay) => a - bDay),
      legServiceIds: [...b.legServiceIds],
      throughDraftFares: [],
    });
    seq += 1;
  }

  return synthesized;
}

export type TailCycleConflictKind =
  | 'base_mismatch'
  | 'model_mismatch'
  | 'cabin_envelope_limit'
  | 'frozen_commitment'
  | 'overlaps_flight'
  | 'self_overlaps_prior_cycle'
  | 'breaks_maintenance_window';

export interface TailCycleConflict {
  readonly kind: TailCycleConflictKind;
  readonly detailLabel?: string;
  readonly untilMinute?: number;
  readonly airportCode?: string;
  readonly maxMaintenanceGapMinutes?: number;
}

export interface TailCycleFeasibility {
  readonly weekdayIndex: number;
  readonly fits: boolean;
  readonly conflict: TailCycleConflict | null;
}

function intervalsOverlapOnWeekRing(
  startA: number,
  durA: number,
  startB: number,
  durB: number,
): boolean {
  if (durA <= 0 || durB <= 0) return false;
  if (durA >= MINUTES_PER_WEEK || durB >= MINUTES_PER_WEEK) return true;
  const a0 = floorMod(startA, MINUTES_PER_WEEK);
  const b0 = floorMod(startB, MINUTES_PER_WEEK);
  const segsA =
    a0 + durA <= MINUTES_PER_WEEK
      ? [[a0, a0 + durA]]
      : [
          [a0, MINUTES_PER_WEEK],
          [0, a0 + durA - MINUTES_PER_WEEK],
        ];
  const segsB =
    b0 + durB <= MINUTES_PER_WEEK
      ? [[b0, b0 + durB]]
      : [
          [b0, MINUTES_PER_WEEK],
          [0, b0 + durB - MINUTES_PER_WEEK],
        ];
  for (const segA of segsA) {
    const sa = segA[0];
    const ea = segA[1];
    if (sa === undefined || ea === undefined) continue;
    for (const segB of segsB) {
      const sb = segB[0];
      const eb = segB[1];
      if (sb === undefined || eb === undefined) continue;
      if (sa < eb && sb < ea) return true;
    }
  }
  return false;
}

function computeRotationSpanMinutes(
  rotation: RotationTemplate,
  blockMinutesByServiceId: ReadonlyMap<string, number>,
  minTurnaroundMinutes: number,
): number {
  let total = 0;
  for (const leg of rotation.legs) {
    const blk = (blockMinutesByServiceId.get(leg.serviceId) ?? 120) + (leg.extraFlightMinutes ?? 0);
    total += blk + Math.max(minTurnaroundMinutes, leg.dwellAfterArrivalMinutes);
  }
  return total;
}

/**
 * Evaluates whether a specific candidate tail (owned or `plannedFleet`) can operate each active weekday
 * of a Flight Line, returning crisp structured 1-line conflict reasons on any blocked weekday.
 */
export function evaluateTailForFlightLine(params: {
  readonly tail: EffectiveTailSnapshot;
  readonly flightLine: {
    readonly id: FlightLineId;
    readonly baseId: AirportId;
    readonly aircraftTypeId: string;
    readonly timeReference: FlightLineTimeReference;
    readonly departureMinute: number;
    readonly activeWeekdays: readonly number[];
    readonly legServiceIds: readonly ReturnType<typeof asServiceId>[];
    readonly legDwellMinutes: readonly number[];
    readonly legExtraFlightMinutes?: readonly number[] | undefined;
    readonly repeatsPerDay?: number | undefined;
  };
  readonly legs: readonly ComputedFlightLineLeg[];
  readonly totalCycleMinutes: number;
  /** Other weekdays of THIS Flight Line already assigned to `tail` in the current draft. */
  readonly selectedWeekdaysOnThisTail: readonly number[];
  readonly aircraftType: AircraftTypeFixture | null;
  readonly airportById: ReadonlyMap<string, PublicAirportView>;
  readonly serviceById: ReadonlyMap<string, RouteServiceView>;
  readonly flightLineLabelByRotationId?: ReadonlyMap<string, string>;
  readonly nextBoundaryMinute: number;
  readonly clockMode?: WorldClockMode;
}): {
  readonly tailEligibleForModelAndBase: boolean;
  readonly cabinIssue: LegCompatibilityIssue | null;
  readonly byWeekday: Readonly<Record<number, TailCycleFeasibility>>;
  readonly fitWeekdays: readonly number[];
} {
  const { tail, flightLine, legs, totalCycleMinutes, aircraftType, airportById, serviceById } =
    params;
  const minTurn = aircraftType?.turnaroundMinutes ?? 45;
  const baseOffset = airportById.get(flightLine.baseId)?.utcOffsetMinutes ?? 0;

  const byWeekday: Record<number, TailCycleFeasibility> = {};

  if (tail.baseId !== flightLine.baseId) {
    for (const day of flightLine.activeWeekdays) {
      byWeekday[day] = {
        weekdayIndex: day,
        fits: false,
        conflict: { kind: 'base_mismatch' },
      };
    }
    return { tailEligibleForModelAndBase: false, cabinIssue: null, byWeekday, fitWeekdays: [] };
  }

  if (tail.typeId !== flightLine.aircraftTypeId) {
    for (const day of flightLine.activeWeekdays) {
      byWeekday[day] = {
        weekdayIndex: day,
        fits: false,
        conflict: { kind: 'model_mismatch' },
      };
    }
    return { tailEligibleForModelAndBase: false, cabinIssue: null, byWeekday, fitWeekdays: [] };
  }

  // Verify candidate tail's configured cabin against aircraftEnvelope on every leg
  let cabinIssue: LegCompatibilityIssue | null = null;
  for (const leg of legs) {
    const orig = airportById.get(leg.originId);
    const dest = airportById.get(leg.destinationId);
    if (!orig || !dest) continue;
    const compat = validateLegPhysicalCompatibility({
      origin: orig,
      destination: dest,
      aircraftType,
      distanceMeters: leg.distanceMeters,
      cabinConfig: tail.cabinConfig,
      maxBoardedPassengers: leg.maxBoardedPassengers,
    });
    const firstIssue = compat.issues[0];
    if (firstIssue) {
      cabinIssue = firstIssue;
      break;
    }
  }
  if (cabinIssue) {
    for (const day of flightLine.activeWeekdays) {
      byWeekday[day] = {
        weekdayIndex: day,
        fits: false,
        conflict: {
          kind: 'cabin_envelope_limit',
          ...(cabinIssue.airportCode ? { airportCode: cabinIssue.airportCode } : {}),
        },
      };
    }
    return { tailEligibleForModelAndBase: true, cabinIssue, byWeekday, fitWeekdays: [] };
  }

  // Build lookup maps for tail's OTHER rotations (excluding rotations belonging to this Flight Line)
  const otherRotations = tail.rotations.filter(
    (rot) => !rotationBelongsToFlightLine({ rotation: rot, flightLine }),
  );
  const blockMap = new Map<string, number>();
  const destMap = new Map<string, string>();
  const labelMap = new Map<string, string>();

  for (const svc of serviceById.values()) {
    const orig = airportById.get(svc.originId);
    const dest = airportById.get(svc.destinationId);
    if (orig && dest) {
      blockMap.set(
        svc.id,
        estimateBlockMinutes(estimateDistanceMeters(orig, dest), aircraftType?.cruiseKmh ?? 820),
      );
      destMap.set(svc.id, svc.destinationId);
      labelMap.set(svc.id, `${orig.iataCode}→${dest.iataCode}`);
    }
  }
  for (const leg of legs) {
    blockMap.set(leg.serviceId, leg.minBlockMinutes);
    destMap.set(leg.serviceId, leg.destinationId);
    labelMap.set(leg.serviceId, `${leg.originIata}→${leg.destinationIata}`);
  }

  // Build rotations for already-selected days of THIS flight line on `tail` (all R daily repeats).
  const repeatsPerDay = Math.max(1, Math.trunc(flightLine.repeatsPerDay ?? 1));
  const isExpandedRuns =
    repeatsPerDay > 1 &&
    flightLine.legServiceIds.length % repeatsPerDay === 0 &&
    legs.length === flightLine.legServiceIds.length;
  const legsPerRun = isExpandedRuns
    ? flightLine.legServiceIds.length / repeatsPerDay
    : flightLine.legServiceIds.length;
  const runStartOffsetsMinutes: number[] = [];
  const runSpanMinutes: number[] = [];
  if (isExpandedRuns) {
    for (let r = 0; r < repeatsPerDay; r += 1) {
      const slice = legs.slice(r * legsPerRun, (r + 1) * legsPerRun);
      runStartOffsetsMinutes.push(slice[0]?.depOffsetMinutes ?? 0);
      runSpanMinutes.push(
        slice.reduce((sum, l) => sum + l.blockMinutes + l.dwellAfterArrivalMinutes, 0),
      );
    }
  } else {
    const singleSpan =
      legs.reduce((sum, l) => sum + l.blockMinutes + l.dwellAfterArrivalMinutes, 0) ||
      totalCycleMinutes;
    for (let r = 0; r < repeatsPerDay; r += 1) {
      runStartOffsetsMinutes.push(r * singleSpan);
      runSpanMinutes.push(singleSpan);
    }
  }

  const selectedDayRotations = new Map<number, readonly RotationTemplate[]>();
  for (const d of params.selectedWeekdaysOnThisTail) {
    const depUtc = computeFlightLineCycleUtcDeparture({
      weekdayIndex: d,
      departureMinute: flightLine.departureMinute,
      timeReference: flightLine.timeReference,
      baseUtcOffsetMinutes: baseOffset,
    });
    selectedDayRotations.set(
      d,
      buildFlightLineDayRotations({
        flightLineId: flightLine.id,
        weekdayIndex: d,
        aircraftRef: tail.aircraftRef,
        firstDepartureMinuteOfWeek: depUtc,
        singleCycleMinutes: runSpanMinutes[0] ?? totalCycleMinutes,
        repeatsPerDay,
        runStartOffsetsMinutes,
        legsPerRun,
        legServiceIds: flightLine.legServiceIds,
        legDwellMinutes: flightLine.legDwellMinutes,
        legExtraFlightMinutes: flightLine.legExtraFlightMinutes,
      }),
    );
  }

  const fitWeekdays: number[] = [];

  for (const day of flightLine.activeWeekdays) {
    const depUtc = computeFlightLineCycleUtcDeparture({
      weekdayIndex: day,
      departureMinute: flightLine.departureMinute,
      timeReference: flightLine.timeReference,
      baseUtcOffsetMinutes: baseOffset,
    });
    const candidateDayRotations = buildFlightLineDayRotations({
      flightLineId: flightLine.id,
      weekdayIndex: day,
      aircraftRef: tail.aircraftRef,
      firstDepartureMinuteOfWeek: depUtc,
      singleCycleMinutes: runSpanMinutes[0] ?? totalCycleMinutes,
      repeatsPerDay,
      runStartOffsetsMinutes,
      legsPerRun,
      legServiceIds: flightLine.legServiceIds,
      legDwellMinutes: flightLine.legDwellMinutes,
      legExtraFlightMinutes: flightLine.legExtraFlightMinutes,
    });

    // Check if adding/removing any run on this day conflicts with an active frozen occurrence on this tail
    // (Legacy weekly worlds only; in `'realtime'` worlds, schedule changes stage post-landing transitions).
    const effectiveTransitionMin = Math.max(
      params.nextBoundaryMinute,
      tail.earliestUnfrozenTransitionMinute ?? params.nextBoundaryMinute,
    );
    const hasFrozenOverlap =
      params.clockMode !== 'realtime' &&
      candidateDayRotations.some((candRot, runIdx) => {
        const candSpan = runSpanMinutes[runIdx] ?? totalCycleMinutes;
        return tail.frozenOccurrences.some((occ) => {
          if (occ.arrivalMinute <= params.nextBoundaryMinute) return false;
          const occDur = Math.max(
            1,
            occ.arrivalMinute - occ.departureMinute + (occ.dwellAfterArrivalMinutes ?? minTurn),
          );
          const occStartWeek = floorMod(occ.departureMinute, MINUTES_PER_WEEK);
          const alreadyRunningThisSlot = tail.rotations.some(
            (r) =>
              String(r.rotationId) === String(candRot.rotationId) &&
              r.departureMinuteOfWeek === candRot.departureMinuteOfWeek,
          );
          if (alreadyRunningThisSlot) return false;
          return (
            effectiveTransitionMin > params.nextBoundaryMinute &&
            occ.departureMinute < effectiveTransitionMin &&
            intervalsOverlapOnWeekRing(
              candRot.departureMinuteOfWeek,
              candSpan,
              occStartWeek,
              occDur,
            )
          );
        });
      });

    if (hasFrozenOverlap) {
      byWeekday[day] = {
        weekdayIndex: day,
        fits: false,
        conflict: {
          kind: 'frozen_commitment',
          untilMinute: effectiveTransitionMin,
        },
      };
      continue;
    }

    // Check overlap with tail's OTHER Flight Line rotations across all R runs
    let conflictingOtherLabel: string | null = null;
    for (let runIdx = 0; runIdx < candidateDayRotations.length; runIdx += 1) {
      const candRot = candidateDayRotations[runIdx];
      if (!candRot) continue;
      const candSpan = runSpanMinutes[runIdx] ?? totalCycleMinutes;
      for (const rot of otherRotations) {
        const otherDur = computeRotationSpanMinutes(rot, blockMap, minTurn);
        if (
          intervalsOverlapOnWeekRing(
            candRot.departureMinuteOfWeek,
            candSpan,
            rot.departureMinuteOfWeek,
            otherDur,
          )
        ) {
          const firstSvc = rot.legs[0]?.serviceId;
          conflictingOtherLabel =
            params.flightLineLabelByRotationId?.get(String(rot.rotationId)) ??
            (firstSvc ? labelMap.get(firstSvc) : undefined) ??
            String(rot.rotationId);
          break;
        }
      }
      if (conflictingOtherLabel) break;
    }
    if (conflictingOtherLabel) {
      byWeekday[day] = {
        weekdayIndex: day,
        fits: false,
        conflict: {
          kind: 'overlaps_flight',
          detailLabel: conflictingOtherLabel,
        },
      };
      continue;
    }

    // Check self-overlap with OTHER selected days of THIS Flight Line on the same tail
    let selfOverlap = false;
    for (const [selDay, selRots] of selectedDayRotations.entries()) {
      if (selDay === day) continue;
      for (let candIdx = 0; candIdx < candidateDayRotations.length; candIdx += 1) {
        const candRot = candidateDayRotations[candIdx];
        if (!candRot) continue;
        const candSpan = runSpanMinutes[candIdx] ?? totalCycleMinutes;
        for (let selIdx = 0; selIdx < selRots.length; selIdx += 1) {
          const selRot = selRots[selIdx];
          if (!selRot) continue;
          const selSpan = runSpanMinutes[selIdx] ?? totalCycleMinutes;
          if (
            intervalsOverlapOnWeekRing(
              candRot.departureMinuteOfWeek,
              candSpan,
              selRot.departureMinuteOfWeek,
              selSpan,
            )
          ) {
            selfOverlap = true;
            break;
          }
        }
        if (selfOverlap) break;
      }
      if (selfOverlap) break;
    }
    if (selfOverlap) {
      byWeekday[day] = {
        weekdayIndex: day,
        fits: false,
        conflict: {
          kind: 'self_overlaps_prior_cycle',
        },
      };
      continue;
    }

    // Check non-overlap (and >= 420m contiguous base maintenance window in legacy weekly mode) across all R daily runs
    const combinedRotations: RotationTemplate[] = [
      ...otherRotations,
      ...[...selectedDayRotations.entries()]
        .filter(([d]) => d !== day)
        .flatMap(([, rots]) => rots),
      ...candidateDayRotations,
    ];
    const layout = computeGanttLayout({
      rotations: combinedRotations,
      blockMinutesByServiceId: blockMap,
      labelByServiceId: labelMap,
      fallbackBlockMinutes: 120,
      minTurnaroundMinutes: minTurn,
      maintenanceBaseId: tail.baseId,
      destinationByServiceId: destMap,
      ...(params.clockMode !== undefined ? { clockMode: params.clockMode } : {}),
    });

    if (layout.hasOverlap) {
      byWeekday[day] = {
        weekdayIndex: day,
        fits: false,
        conflict: { kind: 'overlaps_flight' },
      };
      continue;
    }

    if (requiresWeeklyBaseMaintenanceWindow(params.clockMode) && !layout.meetsMaintenanceRequirement) {
      byWeekday[day] = {
        weekdayIndex: day,
        fits: false,
        conflict: {
          kind: 'breaks_maintenance_window',
          maxMaintenanceGapMinutes: layout.maxBaseMaintenanceGapMinutes,
        },
      };
      continue;
    }

    byWeekday[day] = { weekdayIndex: day, fits: true, conflict: null };
    fitWeekdays.push(day);
  }

  return {
    tailEligibleForModelAndBase: true,
    cabinIssue: null,
    byWeekday,
    fitWeekdays,
  };
}

/**
 * Greedily selects the maximal valid subset of unassigned active weekdays of a Flight Line that
 * can be assigned simultaneously to `tail` without overlapping other flights, self-overlapping
 * (`>24h` long-haul), or breaking the `420m` contiguous base maintenance window.
 */
export function computeGreedyAssignAllFitDays(params: {
  readonly tail: EffectiveTailSnapshot;
  readonly flightLine: {
    readonly id: FlightLineId;
    readonly baseId: AirportId;
    readonly aircraftTypeId: string;
    readonly timeReference: FlightLineTimeReference;
    readonly departureMinute: number;
    readonly activeWeekdays: readonly number[];
    readonly legServiceIds: readonly ReturnType<typeof asServiceId>[];
    readonly legDwellMinutes: readonly number[];
    readonly legExtraFlightMinutes?: readonly number[] | undefined;
    readonly repeatsPerDay?: number | undefined;
  };
  readonly legs: readonly ComputedFlightLineLeg[];
  readonly totalCycleMinutes: number;
  readonly candidateWeekdays: readonly number[];
  readonly alreadySelectedOnThisTail: readonly number[];
  readonly aircraftType: AircraftTypeFixture | null;
  readonly airportById: ReadonlyMap<string, PublicAirportView>;
  readonly serviceById: ReadonlyMap<string, RouteServiceView>;
  readonly nextBoundaryMinute: number;
  readonly clockMode?: WorldClockMode;
}): readonly number[] {
  const chosen = [...params.alreadySelectedOnThisTail];
  const added: number[] = [];

  for (const day of params.candidateWeekdays) {
    if (chosen.includes(day)) continue;
    const evalRes = evaluateTailForFlightLine({
      tail: params.tail,
      flightLine: params.flightLine,
      legs: params.legs,
      totalCycleMinutes: params.totalCycleMinutes,
      selectedWeekdaysOnThisTail: chosen,
      aircraftType: params.aircraftType,
      airportById: params.airportById,
      serviceById: params.serviceById,
      nextBoundaryMinute: params.nextBoundaryMinute,
      ...(params.clockMode !== undefined ? { clockMode: params.clockMode } : {}),
    });
    if (evalRes.byWeekday[day]?.fits) {
      chosen.push(day);
      added.push(day);
    }
  }
  return added;
}

export interface MainGanttGhostBar {
  readonly id: string;
  readonly dayIndex: number; // 0..6 in display timezone
  readonly startMinOfDay: number;
  readonly endMinOfDay: number;
  readonly kind: 'ghost_flight' | 'ghost_maintenance' | 'ghost_frozen' | 'ghost_fit' | 'ghost_conflict';
  readonly label: string;
  readonly weekdaySource?: number;
  readonly laneGroup?: number;
}

export interface PackableGanttInterval {
  readonly id: string;
  readonly startMinOfDay: number;
  readonly endMinOfDay: number;
  readonly laneGroup?: number;
}

export interface PackedGanttRow<T extends PackableGanttInterval> {
  readonly laneCount: number;
  readonly items: readonly { readonly bar: T; readonly laneIndex: number }[];
}

function ganttIntervalsOverlap(
  a: { readonly start: number; readonly end: number },
  b: { readonly start: number; readonly end: number },
): boolean {
  return a.start < b.end && b.start < a.end;
}

/**
 * Deterministically packs overlapping bars within a single weekday Gantt row into
 * non-overlapping horizontal sub-lanes. Bars sharing the same `laneGroup` (e.g. yesterday's
 * carry-in return legs vs. today's outbound departure legs on `>24h` Flight Lines) stay
 * aligned on the same sub-lane whenever mutually non-overlapping.
 */
export function packGanttRowSubLanes<T extends PackableGanttInterval>(
  bars: readonly T[],
): PackedGanttRow<T> {
  if (bars.length === 0) {
    return { laneCount: 1, items: [] };
  }

  const byStart = [...bars].sort((a, b) =>
    a.startMinOfDay !== b.startMinOfDay
      ? a.startMinOfDay - b.startMinOfDay
      : a.endMinOfDay !== b.endMinOfDay
        ? a.endMinOfDay - b.endMinOfDay
        : compareCodepoint(a.id, b.id),
  );

  let hasAnyOverlap = false;
  let maxEnd = -Infinity;
  for (const bar of byStart) {
    const start = bar.startMinOfDay;
    const end = Math.max(bar.startMinOfDay + 1, bar.endMinOfDay);
    if (start < maxEnd) {
      hasAnyOverlap = true;
      break;
    }
    if (end > maxEnd) maxEnd = end;
  }

  if (!hasAnyOverlap) {
    return {
      laneCount: 1,
      items: byStart.map((bar) => ({ bar, laneIndex: 0 })),
    };
  }

  const grouped = new Map<number, T[]>();
  const ungrouped: T[] = [];
  for (const bar of byStart) {
    if (bar.laneGroup !== undefined) {
      const list = grouped.get(bar.laneGroup) ?? [];
      list.push(bar);
      grouped.set(bar.laneGroup, list);
    } else {
      ungrouped.push(bar);
    }
  }

  const lanes: { readonly start: number; readonly end: number }[][] = [];
  const placed: { readonly bar: T; readonly laneIndex: number }[] = [];

  const placeSingle = (bar: T) => {
    const iv = { start: bar.startMinOfDay, end: Math.max(bar.startMinOfDay + 1, bar.endMinOfDay) };
    let targetLane = -1;
    for (let i = 0; i < lanes.length; i += 1) {
      const lane = lanes[i];
      if (lane && !lane.some((existing) => ganttIntervalsOverlap(existing, iv))) {
        targetLane = i;
        break;
      }
    }
    if (targetLane < 0) {
      targetLane = lanes.length;
      lanes.push([]);
    }
    lanes[targetLane]?.push(iv);
    placed.push({ bar, laneIndex: targetLane });
  };

  const sortedGroupKeys = [...grouped.keys()].sort((a, b) => a - b);
  for (const groupKey of sortedGroupKeys) {
    const groupBars = grouped.get(groupKey) ?? [];
    // Check if bars within this group are mutually non-overlapping
    let groupInternalOverlap = false;
    let grpMaxEnd = -Infinity;
    for (const b of groupBars) {
      const s = b.startMinOfDay;
      const e = Math.max(b.startMinOfDay + 1, b.endMinOfDay);
      if (s < grpMaxEnd) {
        groupInternalOverlap = true;
        break;
      }
      if (e > grpMaxEnd) grpMaxEnd = e;
    }

    if (groupInternalOverlap) {
      for (const b of groupBars) {
        placeSingle(b);
      }
      continue;
    }

    const groupIntervals = groupBars.map((b) => ({
      start: b.startMinOfDay,
      end: Math.max(b.startMinOfDay + 1, b.endMinOfDay),
    }));

    let targetLane = -1;
    for (let i = 0; i < lanes.length; i += 1) {
      const lane = lanes[i];
      if (
        lane &&
        !groupIntervals.some((iv) => lane.some((existing) => ganttIntervalsOverlap(existing, iv)))
      ) {
        targetLane = i;
        break;
      }
    }
    if (targetLane < 0) {
      targetLane = lanes.length;
      lanes.push([]);
    }
    for (let i = 0; i < groupBars.length; i += 1) {
      const b = groupBars[i];
      const iv = groupIntervals[i];
      if (!b || !iv) continue;
      lanes[targetLane]?.push(iv);
      placed.push({ bar: b, laneIndex: targetLane });
    }
  }

  for (const bar of ungrouped) {
    placeSingle(bar);
  }

  placed.sort((a, b) =>
    a.laneIndex !== b.laneIndex
      ? a.laneIndex - b.laneIndex
      : a.bar.startMinOfDay !== b.bar.startMinOfDay
        ? a.bar.startMinOfDay - b.bar.startMinOfDay
        : compareCodepoint(a.bar.id, b.bar.id),
  );

  return {
    laneCount: Math.max(1, lanes.length),
    items: placed,
  };
}

/**
 * Projects a candidate aircraft's existing flights and frozen commitments (plus legacy `420m`
 * maintenance gap only in `'weekly'` worlds) onto the 7-day Main Gantt inside `FlightLineEditorModal`.
 */
export function buildCandidateTailGhostLayer(params: {
  readonly tail: EffectiveTailSnapshot;
  readonly excludeFlightLineId?: FlightLineId | null;
  readonly excludeLegServiceIds?: readonly string[];
  readonly aircraftType: AircraftTypeFixture | null;
  readonly airportById: ReadonlyMap<string, PublicAirportView>;
  readonly serviceById: ReadonlyMap<string, RouteServiceView>;
  readonly displayOffsetMinutes: number;
  readonly currentSimMinute: number;
  readonly clockMode?: WorldClockMode;
}): readonly MainGanttGhostBar[] {
  const { tail, aircraftType, airportById, serviceById, displayOffsetMinutes } = params;
  const minTurn = aircraftType?.turnaroundMinutes ?? 45;
  const requireBaseMaintenance = requiresWeeklyBaseMaintenanceWindow(params.clockMode);

  const filteredRotations = tail.rotations.filter((rot) => {
    if (
      params.excludeFlightLineId &&
      params.excludeLegServiceIds &&
      rotationBelongsToFlightLine({
        rotation: rot,
        flightLine: {
          id: params.excludeFlightLineId,
          legServiceIds: params.excludeLegServiceIds.map((s) => asServiceId(s)),
        },
      })
    ) {
      return false;
    }
    return true;
  });

  const blockMap = new Map<string, number>();
  const destMap = new Map<string, string>();
  const labelMap = new Map<string, string>();
  for (const svc of serviceById.values()) {
    const orig = airportById.get(svc.originId);
    const dest = airportById.get(svc.destinationId);
    if (orig && dest) {
      blockMap.set(
        svc.id,
        estimateBlockMinutes(estimateDistanceMeters(orig, dest), aircraftType?.cruiseKmh ?? 820),
      );
      destMap.set(svc.id, svc.destinationId);
      labelMap.set(svc.id, `${orig.iataCode}→${dest.iataCode}`);
    }
  }

  const layout = computeGanttLayout({
    rotations: filteredRotations,
    blockMinutesByServiceId: blockMap,
    labelByServiceId: labelMap,
    fallbackBlockMinutes: 120,
    minTurnaroundMinutes: minTurn,
    maintenanceBaseId: tail.baseId,
    destinationByServiceId: destMap,
    displayOffsetMinutes,
    frozenOccurrences: tail.frozenOccurrences,
    currentSimMinute: params.currentSimMinute,
    earliestUnfrozenTransitionMinute: tail.earliestUnfrozenTransitionMinute,
    groundOccupancyUntilMinute: tail.groundOccupancyUntilMinute,
    ...(params.clockMode !== undefined ? { clockMode: params.clockMode } : {}),
  });

  const ghostBars: MainGanttGhostBar[] = [];
  for (const bar of layout.bars) {
    if (bar.kind === 'leg' || bar.kind === 'turnaround') {
      ghostBars.push({
        id: `ghost-${bar.id}`,
        dayIndex: bar.dayIndex,
        startMinOfDay: bar.startMinOfDay,
        endMinOfDay: bar.endMinOfDay,
        kind: 'ghost_flight',
        label: bar.kind === 'leg' ? bar.label : '',
      });
    } else if (bar.kind === 'maintenance' && requireBaseMaintenance) {
      ghostBars.push({
        id: `ghost-${bar.id}`,
        dayIndex: bar.dayIndex,
        startMinOfDay: bar.startMinOfDay,
        endMinOfDay: bar.endMinOfDay,
        kind: 'ghost_maintenance',
        label: `${String(MIN_MAINTENANCE_WINDOW_MINUTES)}m`,
      });
    } else if (bar.kind === 'frozen') {
      ghostBars.push({
        id: `ghost-${bar.id}`,
        dayIndex: bar.dayIndex,
        startMinOfDay: bar.startMinOfDay,
        endMinOfDay: bar.endMinOfDay,
        kind: 'ghost_frozen',
        label: bar.label,
      });
    }
  }
  return ghostBars;
}

/**
 * Projects a hovered/selected Flight Line's active cycles onto a selected aircraft's 7-day Gantt
 * inside Fleet `Schedule` (`RouteEditorScreen`), color-coding fit days vs. red conflict days.
 */
export function buildFlightLineGhostOverlayOnTail(params: {
  readonly flightLine: FlightLineView;
  readonly legs: readonly ComputedFlightLineLeg[];
  readonly feasibilityByWeekday: Readonly<Record<number, TailCycleFeasibility>>;
  readonly baseUtcOffsetMinutes: number;
  readonly displayOffsetMinutes: number;
  readonly filterWeekdays?: readonly number[];
}): readonly MainGanttGhostBar[] {
  const { flightLine, legs, feasibilityByWeekday, baseUtcOffsetMinutes, displayOffsetMinutes } =
    params;
  const days = params.filterWeekdays ?? flightLine.activeWeekdays;
  const repeatsPerDay = Math.max(1, Math.trunc(flightLine.repeatsPerDay ?? 1));
  const legsPerRun = 2 * Math.max(0, flightLine.stopAirportIds.length - 1);
  const legsAlreadyExpanded = repeatsPerDay > 1 && legsPerRun > 0 && legs.length === repeatsPerDay * legsPerRun;
  const loopRuns = legsAlreadyExpanded ? 1 : repeatsPerDay;
  const singleCycleMinutes = legs.reduce(
    (sum, leg) => sum + leg.blockMinutes + leg.dwellAfterArrivalMinutes,
    0,
  );
  const bars: MainGanttGhostBar[] = [];

  for (const day of days) {
    const firstDepUtc = computeFlightLineCycleUtcDeparture({
      weekdayIndex: day,
      departureMinute: flightLine.departureMinute,
      timeReference: flightLine.timeReference,
      baseUtcOffsetMinutes,
    });
    const fits = feasibilityByWeekday[day]?.fits ?? false;
    const kind: MainGanttGhostBar['kind'] = fits ? 'ghost_fit' : 'ghost_conflict';

    for (let r = 0; r < loopRuns; r += 1) {
      const depUtc = floorMod(firstDepUtc + r * singleCycleMinutes, MINUTES_PER_WEEK);
      for (const leg of legs) {
        const startUtc = depUtc + leg.depOffsetMinutes;
        const endUtc = depUtc + leg.arrOffsetMinutes + leg.dwellAfterArrivalMinutes;
        const shiftedStart = floorMod(startUtc + displayOffsetMinutes, MINUTES_PER_WEEK);
        const duration = endUtc - startUtc;
        const segs =
          shiftedStart + duration <= MINUTES_PER_WEEK
            ? [[shiftedStart, shiftedStart + duration]]
            : [
                [shiftedStart, MINUTES_PER_WEEK],
                [0, shiftedStart + duration - MINUTES_PER_WEEK],
              ];
        for (const seg of segs) {
          const segStart = seg[0];
          const segEnd = seg[1];
          if (segStart === undefined || segEnd === undefined) continue;
          let cursor = segStart;
          let part = 0;
          while (cursor < segEnd) {
            const dayIndex = Math.floor(cursor / MINUTES_PER_DAY);
            const sliceEnd = Math.min(segEnd, (dayIndex + 1) * MINUTES_PER_DAY);
            bars.push({
              id: `fl-ghost-${flightLine.id}-d${String(day)}-r${String(r)}-l${String(leg.legIndex)}-p${String(part)}`,
              dayIndex,
              startMinOfDay: cursor - dayIndex * MINUTES_PER_DAY,
              endMinOfDay: sliceEnd - dayIndex * MINUTES_PER_DAY,
              kind,
              label:
                part === 0 ? `${leg.flightNumber} ${leg.originIata}→${leg.destinationIata}` : '',
              weekdaySource: day,
            });
            cursor = sliceEnd;
            part += 1;
          }
        }
      }
    }
  }

  return bars;
}

/**
 * Helper to construct `EffectiveTailSnapshot[]` from committed fleet + `plannedFleet` + `pendingPlans`.
 */
export function buildEffectiveTailSnapshots(params: {
  readonly fleet: readonly OwnAircraftView[];
  readonly plannedFleet: readonly PlannedAircraftView[];
  readonly aircraftTypesById: ReadonlyMap<string, AircraftTypeFixture>;
  readonly pendingRotationsByAircraftId: ReadonlyMap<string, readonly RotationTemplate[]>;
  readonly pendingBaseByAircraftId?: ReadonlyMap<string, AirportId>;
  readonly liveTailStateById?: ReadonlyMap<string, RealtimeTailStateView>;
  readonly liveOwnInFlightByTailId?: ReadonlyMap<string, RealtimeFlightOccurrenceView>;
}): readonly EffectiveTailSnapshot[] {
  const snapshots: EffectiveTailSnapshot[] = [];

  for (const ac of params.fleet) {
    if (ac.lifecycle !== 'active') continue;
    const acType = params.aircraftTypesById.get(ac.typeId);
    const liveTail = params.liveTailStateById?.get(ac.id);
    const liveFlight = params.liveOwnInFlightByTailId?.get(ac.id);
    const effectivePendingTransition =
      liveTail !== undefined ? liveTail.pendingTransition : (ac.pendingTransition ?? null);
    const effectiveInFlight =
      liveTail !== undefined
        ? liveTail.inFlightOccurrenceId === null
          ? null
          : liveFlight
            ? {
                id: liveFlight.occurrenceId,
                rotationId: asRotationId('ROT_LIVE'),
                serviceId: liveFlight.serviceId,
                operatingAirlineId: ac.ownerAirlineId,
                originId: liveFlight.originId,
                destinationId: liveFlight.destinationId,
                departureMinute: liveFlight.departureMinute,
                arrivalMinute: liveFlight.arrivalMinute,
                capacity: liveFlight.capacity,
                ...(liveFlight.boardedPassengers !== undefined
                  ? { reservedSeats: liveFlight.boardedPassengers }
                  : {}),
                ...(liveFlight.isFerry !== undefined ? { isFerry: liveFlight.isFerry } : {}),
              }
            : (ac.inFlightOccurrence ?? null)
        : (ac.inFlightOccurrence ?? null);
    const effectiveBaseId =
      params.pendingBaseByAircraftId?.get(ac.id) ??
      liveTail?.maintenanceBaseId ??
      ac.maintenanceBaseId;
    const effectiveCurrentAirportId = liveTail?.currentAirportId ?? ac.currentAirportId;
    const effectiveGroundOccupancy =
      liveTail?.groundOccupancyUntilMinute ?? ac.groundOccupancyUntilMinute;
    const effectiveOpState = liveTail?.operationalState ?? ac.operationalState;

    const latestPendingRev =
      ac.pendingRevisions.length > 0 ? ac.pendingRevisions[ac.pendingRevisions.length - 1] : null;
    const activeCommittedRotations = ac.activeRevision?.rotations ?? [];
    const stagedTransitionRotations =
      effectivePendingTransition?.action.kind === 'set_schedule'
        ? effectivePendingTransition.action.rotations
        : effectivePendingTransition?.action.kind === 'unassign_and_followup' ||
            effectivePendingTransition?.action.kind === 'ferry_recall_to_base'
          ? []
          : undefined;
    const committedRotations =
      stagedTransitionRotations ?? latestPendingRev?.rotations ?? activeCommittedRotations;
    const effectiveRotations = params.pendingRotationsByAircraftId.get(ac.id) ?? committedRotations;
    const frozenOccurrences: GanttFrozenOccurrenceInput[] = [];
    if (effectiveInFlight) {
      frozenOccurrences.push({
        id: effectiveInFlight.id,
        rotationId: effectiveInFlight.rotationId,
        serviceId: effectiveInFlight.serviceId,
        departureMinute: effectiveInFlight.departureMinute,
        arrivalMinute: effectiveInFlight.arrivalMinute,
        reservedSeats: effectiveInFlight.reservedSeats ?? 0,
        ...(effectiveInFlight.dwellAfterArrivalMinutes !== undefined
          ? { dwellAfterArrivalMinutes: effectiveInFlight.dwellAfterArrivalMinutes }
          : {}),
        isInFlight: true,
      });
    }
    for (const occ of ac.nextOccurrences) {
      if (!occ.frozen) continue;
      if (effectiveInFlight && occ.id === effectiveInFlight.id) continue;
      frozenOccurrences.push({
        id: occ.id,
        rotationId: occ.rotationId,
        serviceId: occ.serviceId,
        departureMinute: occ.departureMinute,
        arrivalMinute: occ.arrivalMinute,
        reservedSeats: occ.reservedSeats ?? 0,
        ...(occ.dwellAfterArrivalMinutes !== undefined
          ? { dwellAfterArrivalMinutes: occ.dwellAfterArrivalMinutes }
          : {}),
      });
    }

    snapshots.push({
      tailKey: ac.id,
      kind: 'committed',
      aircraftId: ac.id,
      plannedAircraft: null,
      aircraftRef: { aircraftId: ac.id },
      label: ac.id,
      baseId: effectiveBaseId,
      currentAirportId: effectiveCurrentAirportId,
      typeId: ac.typeId,
      cabinConfig: ac.cabinConfig,
      configuredSeats: ac.configuredSeats ?? acType?.economySeats ?? 0,
      rotations: effectiveRotations,
      activeCommittedRotations,
      earliestUnfrozenTransitionMinute: ac.earliestUnfrozenTransitionMinute,
      groundOccupancyUntilMinute: effectiveGroundOccupancy,
      ...(effectiveOpState !== undefined ? { operationalState: effectiveOpState } : {}),
      pendingTransition: effectivePendingTransition,
      inFlightOccurrence: effectiveInFlight,
      frozenOccurrences,
    });
  }

  for (const pf of params.plannedFleet) {
    snapshots.push({
      tailKey: `planned:${pf.planningKey}`,
      kind: 'planned',
      aircraftId: null,
      plannedAircraft: pf,
      aircraftRef: { batchRef: pf.batchRef },
      label: pf.batchRef,
      baseId: pf.plannedBaseId,
      typeId: pf.typeId,
      cabinConfig: pf.cabinConfig,
      configuredSeats: pf.configuredSeats,
      rotations: pf.plannedScheduleRevision?.rotations ?? [],
      earliestUnfrozenTransitionMinute: null,
      groundOccupancyUntilMinute: 0,
      frozenOccurrences: [],
    });
  }

  return snapshots;
}

export function formatDurationMinutes(minutes: number): string {
  const total = Math.max(0, Math.round(minutes));
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h <= 0) return `${String(m)}m`;
  return m === 0 ? `${String(h)}h` : `${String(h)}h ${String(m)}m`;
}

export function formatMinuteOfDayHHMM(minuteOfDay: number): string {
  const safe = floorMod(Math.trunc(minuteOfDay), MINUTES_PER_DAY);
  const hh = Math.floor(safe / 60);
  const mm = safe % 60;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

export function formatUtcOffsetLabel(offsetMinutes: number): string {
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  const hh = Math.floor(abs / 60);
  const mm = abs % 60;
  return `UTC${sign}${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

/**
 * Formats the compact cross-timezone subtitle beneath a Flight Line leg `Dep` or `Arr` input (`RT-4c`).
 * Returns `null` whenever the airport's UTC offset matches the active Reference Axis offset
 * (keeping same-timezone legs clean with zero subtitles and never printing verbose `UTC±HH:MM` offsets):
 * - `Edit = Airport Local` & `Axis = Base Local`: `<BaseIATA> <BaseLocalTime>` (e.g. `PKX 22:50`).
 * - `Edit = Airport Local` & `Axis = UTC`: `UTC <UtcTime>` on base airport (e.g. `UTC 13:20`),
 *   or `UTC <UtcTime> · <BaseIATA> <BaseLocalTime>` on non-base airports when `baseOffset !== 0`
 *   (e.g. `UTC 14:50 · PKX 22:50`).
 * - `Edit = Ref Axis`: `<AirportIATA> <AirportLocalTime>` (e.g. `ICN 23:50`, `PKX 21:20`).
 */
export function formatFlightLineLegTimeSubtitle(params: {
  readonly airportIata: string;
  readonly airportUtcOffsetMinutes: number;
  readonly isBaseAirport: boolean;
  readonly baseIata: string;
  readonly baseUtcOffsetMinutes: number;
  readonly localMinuteOfDay: number;
  readonly localDayOffset: number;
  readonly baseMinuteOfDay: number;
  readonly baseDayOffset: number;
  readonly utcMinuteOfDay: number;
  readonly utcDayOffset: number;
  readonly axisTimeReference: FlightLineTimeReference;
  readonly inputTimeMode: FlightLineInputTimeMode;
  readonly timeFormat: TimeDisplayFormat;
}): string | null {
  const axisOffset =
    params.axisTimeReference === 'base_local' ? params.baseUtcOffsetMinutes : 0;
  if (params.airportUtcOffsetMinutes === axisOffset) {
    return null;
  }

  const fmt = (minuteOfDay: number, dayOffset: number): string =>
    `${formatClockTimeOfDay(minuteOfDay, params.timeFormat)}${formatDayOffsetBadge(dayOffset)}`;

  if (params.inputTimeMode === 'airport_local') {
    if (params.axisTimeReference === 'base_local') {
      return `${params.baseIata} ${fmt(params.baseMinuteOfDay, params.baseDayOffset)}`;
    }
    const utcPart = `UTC ${fmt(params.utcMinuteOfDay, params.utcDayOffset)}`;
    if (params.isBaseAirport || params.baseUtcOffsetMinutes === 0) {
      return utcPart;
    }
    return `${utcPart} · ${params.baseIata} ${fmt(params.baseMinuteOfDay, params.baseDayOffset)}`;
  }

  return `${params.airportIata} ${fmt(params.localMinuteOfDay, params.localDayOffset)}`;
}

export function toFlightLineTemplate(view: FlightLineView): FlightLineTemplate {
  return {
    id: view.id,
    flightNumberPrefix: view.flightNumberPrefix,
    legFlightNumbers: [...view.legFlightNumbers],
    baseId: view.baseId,
    stopAirportIds: [...view.stopAirportIds],
    aircraftTypeId: view.aircraftTypeId,
    timeReference: view.timeReference,
    departureMinute: view.departureMinute,
    legDwellMinutes: [...view.legDwellMinutes],
    ...(view.legExtraFlightMinutes && view.legExtraFlightMinutes.some((m) => m > 0)
      ? { legExtraFlightMinutes: [...view.legExtraFlightMinutes] }
      : {}),
    ...(view.repeatsPerDay !== undefined && view.repeatsPerDay > 1
      ? { repeatsPerDay: view.repeatsPerDay }
      : {}),
    activeWeekdays: [...view.activeWeekdays].sort((a, b) => a - b),
    legServiceIds: [...view.legServiceIds],
    ...(view.cabinFaresCents !== undefined ? { cabinFaresCents: { ...view.cabinFaresCents } } : {}),
    throughDraftFares: view.throughDraftFares.map((d) => ({
      chainKey: d.chainKey,
      throughServiceId: d.throughServiceId,
      legServiceIds: [...d.legServiceIds],
      fareCents: d.fareCents,
      ...(d.cabinFaresCents !== undefined ? { cabinFaresCents: { ...d.cabinFaresCents } } : {}),
      enabled: d.enabled,
    })),
  };
}

const WEEKDAY_KEYS_FOR_CONFLICT = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;

export function formatTailConflictOneLine(
  conflict: TailCycleConflict,
  t: TFunction<readonly ['common', 'errors']>,
  baseUtcOffsetMinutes: number,
  timeReference: FlightLineTimeReference,
): string {
  switch (conflict.kind) {
    case 'base_mismatch':
      return t('common:flightLine.conflicts.baseMismatch');
    case 'model_mismatch':
      return t('common:flightLine.conflicts.modelMismatch');
    case 'cabin_envelope_limit':
      return t('common:flightLine.conflicts.cabinEnvelopeLimit', {
        airport: conflict.airportCode ?? '',
      });
    case 'frozen_commitment': {
      const offset = timeReference === 'base_local' ? baseUtcOffsetMinutes : 0;
      const until = conflict.untilMinute ?? 0;
      const localWeek = floorMod(until + offset, MINUTES_PER_WEEK);
      const dayIdx = Math.floor(localWeek / MINUTES_PER_DAY);
      const timeStr = formatMinuteOfDayHHMM(localWeek % MINUTES_PER_DAY);
      const dayLabel = t(`common:schedule.weekdays.${WEEKDAY_KEYS_FOR_CONFLICT[dayIdx] ?? 'mon'}`);
      return t('common:flightLine.conflicts.frozenCommitment', {
        until: `${dayLabel} ${timeStr}`,
      });
    }
    case 'overlaps_flight':
      return t('common:flightLine.conflicts.overlapsFlight', {
        flight: conflict.detailLabel ?? '',
      });
    case 'self_overlaps_prior_cycle':
      return t('common:flightLine.conflicts.selfOverlapsPriorCycle');
    case 'breaks_maintenance_window':
      return t('common:flightLine.conflicts.breaksMaintenanceWindow', {
        gap: conflict.maxMaintenanceGapMinutes ?? 0,
      });
  }
}
