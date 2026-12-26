import {
  CABIN_CLASS4_ORDER,
  MINUTES_PER_WEEK,
  asEventId,
  asSimMinute,
  compareCodepoint,
  divRoundHalfAwayFromZero,
  resolveCarrierPositioningMode,
  resolveEffectiveCabinClass4Capacities,
  resolveWorldClockMode,
  type AircraftId,
  type AirlineId,
  type AirportId,
  type BatchId,
  type CabinClass4,
  type CommandBatch,
  type CommandId,
  type CompletedWeekReplayFlight,
  type CompletedWeekReplaySnapshot,
  type EventId,
  type OccurrenceId,
  type ServiceId,
  type SimMinute,
  type ThroughServiceId,
} from '@airline-tycoon/shared';
import {
  allocateBookingEpoch,
  type EpochBookingSummary,
  type NestedLogitParams,
  type ParallelEpochExecutor,
} from '../allocation/index.js';
import {
  EVENT_PRIORITY,
  EventMinHeap,
  assertValidEventEnqueue,
  compareClockPositions,
  type ClockPosition,
  type EventPriorityCode,
} from '../clock/index.js';
import { BOOKING_WAVE_MINUTES, WAVES_PER_WEEK } from '../demand/cohorts.js';
import {
  REALTIME_MATERIALIZATION_HORIZON_MINUTES,
  activateDueScheduleRevisions,
  applyCommandBatch,
  applyRealtimeCommandBatch,
  executeAircraftRetirementEvent,
  executePendingTailTransitionAtGround,
  materializeAndEnqueueRealtimeDepartures,
  type DomainValidationError,
} from '../fleet/index.js';
import {
  computeAircraftSaleProceedsCents,
  computeAirlineWeeklyOverheadCents,
  evaluateInsolvency,
  postLegAncillaryRevenue,
  postLegSettlement,
  postWeeklyDepreciation,
  postWeeklyOverhead,
  type SimulationLedgerEntry,
} from '../ledger/index.js';
import type { CatalogIndex } from '../network/catalog.js';
import { SLOT_WINDOW_60_MINUTES } from '../network/slots.js';
import {
  getAirlineOperatingBaseIds,
  getEffectiveAirlinePolicy,
  type AircraftRetirementEvent,
  type AircraftScheduleState,
  type AircraftState,
  type AirlineState,
  type AirlineStatus,
  type BookingManifestState,
  type CommercialServiceState,
  type QueuedEventKind,
  type QueuedSimulationEvent,
  type RollingSettledLegRecord,
  type ScheduledLegState,
  type ThroughServiceState,
  type WeeklyAirlineMetricsBucket,
  type WeeklyMetricsAccumulator,
  type WorldState,
} from '../world/index.js';
import {
  computeAirlineFleetCommonality,
  computeLegAncillaryRevenueCents,
  stepAllAirlinesBrandAndProficiency,
} from './brandReputation.js';
import { sliceAndAppendRollingSettledLegs } from './rollingMetrics.js';
import {
  DEFAULT_ECONOMIC_CONFIG,
  buildWeekReport,
  computeLegOperatingCost,
  createEmptyWeekAccumulator,
  createEmptyWeeklyBucket,
  getOrCreateWeekAccumulator,
  updateAirlineWeekBucket,
  type SimulationEconomicConfig,
  type WeekReport,
} from './economics.js';
import type { SimulationProfiler } from './profiler.js';

/** Authoritative 5-minute operational tick quantum for `clockMode === 'realtime'` (`ADR 0015 §2.1`). */
export const TICK_MINUTES = 5;
export { BOOKING_WAVE_MINUTES, WAVES_PER_WEEK, REALTIME_MATERIALIZATION_HORIZON_MINUTES };

/**
 * Deterministic intra-week 6h-aligned evaluation offset (`0 < offset < 10,080`) for rival `k` of `K`
 * (`ADR 0015 §2.4`): `floor(((k + 1) * 28) / (K + 1)) * 360`.
 */
export function aiEvalOffsetMinutes(rivalOrdinal: number, totalRivalCount: number): number {
  if (
    !Number.isSafeInteger(totalRivalCount) ||
    totalRivalCount <= 0 ||
    !Number.isSafeInteger(rivalOrdinal) ||
    rivalOrdinal < 0 ||
    rivalOrdinal >= totalRivalCount
  ) {
    throw new RangeError(
      `Invalid rivalOrdinal (${String(rivalOrdinal)}) or totalRivalCount (${String(totalRivalCount)})`,
    );
  }
  return Math.floor(((rivalOrdinal + 1) * WAVES_PER_WEEK) / (totalRivalCount + 1)) * BOOKING_WAVE_MINUTES;
}

function computeStaggeredRivalEvalScheduleForWeek(
  state: WorldState,
  weekIndex: number,
): readonly { readonly airlineId: AirlineId; readonly evalMinute: SimMinute }[] {
  const rivals = Object.values(state.airlines)
    .filter((a) => !a.isHuman && a.status !== 'bankrupt')
    .sort((a, b) => compareCodepoint(a.id, b.id));
  const K = rivals.length;
  if (K === 0) {
    return [];
  }
  const weekStart = weekIndex * MINUTES_PER_WEEK;
  const usedOffsets = new Set<number>();
  const schedule: { readonly airlineId: AirlineId; readonly evalMinute: SimMinute }[] = [];
  for (let k = 0; k < K; k += 1) {
    const rival = rivals[k];
    if (!rival) continue;
    let offset = aiEvalOffsetMinutes(k, K);
    while (usedOffsets.has(offset) && offset + TICK_MINUTES < MINUTES_PER_WEEK) {
      offset += TICK_MINUTES;
    }
    usedOffsets.add(offset);
    schedule.push({
      airlineId: rival.id,
      evalMinute: asSimMinute(weekStart + offset),
    });
  }
  return schedule;
}

export interface CommandBatchStepOutcome {
  readonly batchId: BatchId;
  readonly commandIds: readonly CommandId[];
  readonly simMinute: SimMinute;
  readonly ok: boolean;
  readonly resolvedAircraftRefs?: Readonly<Record<string, AircraftId>>;
  readonly error?: DomainValidationError;
  readonly failedCommandId?: CommandId;
}

export interface ServiceWeeklyTrafficSummary {
  readonly serviceId: ServiceId;
  readonly airlineId: AirlineId;
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly departures: number;
  readonly offeredSeats: bigint;
  readonly boardedPassengers: bigint;
  readonly loadFactorBps: number | null;
  readonly legRevenueCents: bigint;
  readonly ticketRevenueCents?: bigint;
  readonly ancillaryRevenueCents?: bigint;
  readonly legOperatingCostCents: bigint;
  readonly offeredSeatsByCabin?: Partial<Readonly<Record<CabinClass4, bigint>>>;
  readonly boardedPassengersByCabin?: Partial<Readonly<Record<CabinClass4, bigint>>>;
  readonly loadFactorBpsByCabin?: Partial<Readonly<Record<CabinClass4, number | null>>>;
  readonly legRevenueCentsByCabin?: Partial<Readonly<Record<CabinClass4, bigint>>>;
}

export interface WeekServiceTrafficReport {
  readonly weekIndex: number;
  readonly byAirline: Readonly<Record<string, readonly ServiceWeeklyTrafficSummary[]>>;
}

export interface ExecutedEventRecord {
  readonly id: EventId;
  readonly kind: QueuedEventKind;
  readonly simMinute: SimMinute;
  readonly priority: EventPriorityCode;
  readonly sequence: number;
}

export interface AiPlanningHookOutput {
  readonly commandBatches: readonly CommandBatch[];
  readonly decisionLogs?: readonly unknown[];
}

export type AiPlanningHook = (context: {
  readonly state: WorldState;
  readonly catalog: CatalogIndex;
  readonly weekIndex: number;
  readonly weekReport: WeekReport;
  /** Optional single-rival or subset filter used by staggered real-time `ai_planning` ticks (`ADR 0015 §2.4`). */
  readonly targetAirlineIds?: readonly AirlineId[];
}) => readonly CommandBatch[] | AiPlanningHookOutput;

export interface AdvanceToParams {
  readonly state: WorldState;
  readonly catalog: CatalogIndex;
  readonly targetMinute: SimMinute;
  readonly targetPhase?: EventPriorityCode;
  readonly maxEvents?: number;
  readonly commandBatches?: readonly CommandBatch[];
  readonly economicConfig?: Partial<SimulationEconomicConfig>;
  readonly nestedLogitParams?: NestedLogitParams;
  readonly aiPlanningHook?: AiPlanningHook;
  /** Defaults to `true` (M4 1-transfer connections enabled); `false` runs M1 nonstop/through-only mode. */
  readonly allowTransfers?: boolean;
  /**
   * When `true` (or when `state.settings.pruneCompletedBookings === true`), prunes settled
   * completed booking manifests and retired historical leg occurrences at weekly accounting close.
   */
  readonly pruneCompletedBookings?: boolean;
  /**
   * When `true` (or when `state.settings.coalesceEpochManifests === true`), coalesces accepted
   * bookings per `(bookingEpochMinute, itineraryId)` with exact summed per-leg revenues.
   */
  readonly coalesceEpochManifests?: boolean;
  /** Optional `SharedArrayBuffer` multi-worker round evaluator (`ARCHITECTURE.md` §3 & §7). */
  readonly parallelExecutor?: ParallelEpochExecutor;
  /** Defaults to `true`; set `false` in differential equivalence tests to bypass itinerary pool caching. */
  readonly useItineraryPoolCache?: boolean;
  /** Optional minimum baseline weekly OD demand threshold (`0` = lossless default). */
  readonly minOdWeeklyDemandThreshold?: number;
  /**
   * Optional non-canonical extraction of per-service weekly settled traffic summaries at
   * `accounting_close` (priority 30, immediately before pruning). Defaults to `false` so
   * headless benchmarks pay zero extra overhead.
   */
  readonly captureServiceTraffic?: boolean;
  /**
   * Optional non-canonical extraction of the single latest completed week's replay snapshot
   * at `accounting_close` (priority 30, immediately before pruning). Defaults to `false` so
   * headless benchmarks pay zero extra overhead.
   */
  readonly captureLastWeekReplay?: boolean;
  /**
   * Optional real-time 3-cadence (`5m` / `360m` / `10,080m` + staggered AI) stepping flag (`ADR 0015 §2`).
   * Automatically enabled by `advanceRealtimeTicks` (and whenever a `'realtime'` world already has
   * `360m` wave watermarks or `tail_transition` events), while defaulting to `false` on legacy
   * `advanceWeek` / transitional `POST /advance` calls.
   */
  readonly useRealtimeCadence?: boolean;
  /** Optional wall-clock-free dependency-inverted stage profiler outside canonical `WorldState`. */
  readonly profiler?: SimulationProfiler;
}

export interface AdvanceToResult {
  readonly state: WorldState;
  readonly ledgerEntries: readonly SimulationLedgerEntry[];
  readonly weekReports: readonly WeekReport[];
  readonly weeklyServiceTraffic?: readonly WeekServiceTrafficReport[];
  readonly lastCompletedWeekReplay?: CompletedWeekReplaySnapshot | null;
  readonly batchOutcomes: readonly CommandBatchStepOutcome[];
  readonly bookingSummaries: readonly EpochBookingSummary[];
  readonly executedEvents: readonly ExecutedEventRecord[];
  readonly eventsProcessed: number;
  readonly reachedTarget: boolean;
  readonly stoppedByMaxEvents: boolean;
  readonly stoppedByBankruptcy: boolean;
}

export interface AdvanceWeekParams {
  readonly state: WorldState;
  readonly catalog: CatalogIndex;
  readonly commandBatches?: readonly CommandBatch[];
  readonly economicConfig?: Partial<SimulationEconomicConfig>;
  readonly nestedLogitParams?: NestedLogitParams;
  readonly aiPlanningHook?: AiPlanningHook;
  /** Defaults to `true` (M4 1-transfer connections enabled); `false` runs M1 nonstop/through-only mode. */
  readonly allowTransfers?: boolean;
  readonly pruneCompletedBookings?: boolean;
  readonly coalesceEpochManifests?: boolean;
  readonly parallelExecutor?: ParallelEpochExecutor;
  readonly useItineraryPoolCache?: boolean;
  readonly minOdWeeklyDemandThreshold?: number;
  readonly captureServiceTraffic?: boolean;
  readonly captureLastWeekReplay?: boolean;
  readonly profiler?: SimulationProfiler;
}

export interface AdvanceWeekResult extends AdvanceToResult {
  readonly weekReport: WeekReport | null;
}

function getCurrentSequenceHighWater(state: WorldState, queue?: readonly QueuedSimulationEvent[]): number {
  let maxSeq = Math.max(state.eventSequenceCounter ?? 0, state.clock.sequence);
  const events = queue ?? state.eventQueue;
  for (const ev of events) {
    if (ev.sequence > maxSeq) {
      maxSeq = ev.sequence;
    }
  }
  return maxSeq;
}

/**
 * Enqueues a CommandBatch into WorldState.eventQueue at (atMinute, priority 40) while enforcing
 * the monotonic event-queue cursor invariant.
 */
export function enqueueCommandBatch(params: {
  readonly state: WorldState;
  readonly batch: CommandBatch;
  readonly atMinute?: SimMinute;
}): WorldState {
  const { state, batch } = params;
  const atMinute = params.atMinute ?? state.clock.simMinute;
  const nextSeq = getCurrentSequenceHighWater(state) + 1;
  const event: QueuedSimulationEvent = {
    id: asEventId(`cmd-batch:${batch.id}:${String(nextSeq)}`),
    kind: 'command_batch',
    simMinute: atMinute,
    priority: EVENT_PRIORITY.QUEUED_COMMAND_BATCHES,
    sequence: nextSeq,
    payload: { batch, frozenAtVersion: state.currentVersion },
  };
  assertValidEventEnqueue(state.clock, event);
  return {
    ...state,
    eventSequenceCounter: nextSeq,
    eventQueue: [...state.eventQueue, event],
  };
}

/**
 * Computes which week index owns an arrival or staged lifecycle event at (simMinute, priority):
 * - Exact week boundary (simMinute > 0 && simMinute % 10080 === 0):
 *   - priorities <= 30 (arrivals=10, previously staged lifecycle/retirement=20, accounting close=30) belong to the CLOSING week (W - 1)
 *   - priorities >= 40 (commands=40, newly staged lifecycle/retirement=50, demand=60, departures=70) belong to the OPENING week (W).
 * - Non-boundary minutes belong to floor(simMinute / 10080).
 */
export function resolveAccountingWeekIndex(simMinute: SimMinute, priority: EventPriorityCode): number {
  const minuteNum = Number(simMinute);
  if (minuteNum > 0 && minuteNum % MINUTES_PER_WEEK === 0 && priority <= EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING) {
    return minuteNum / MINUTES_PER_WEEK - 1;
  }
  return Math.floor(minuteNum / MINUTES_PER_WEEK);
}

function getEffectiveEconomicConfig(
  overrides?: Partial<SimulationEconomicConfig>,
): SimulationEconomicConfig {
  return {
    fuelPriceCentsPerKg: overrides?.fuelPriceCentsPerKg ?? DEFAULT_ECONOMIC_CONFIG.fuelPriceCentsPerKg,
    passengerServiceCents:
      overrides?.passengerServiceCents ?? DEFAULT_ECONOMIC_CONFIG.passengerServiceCents,
    weeklyOverheadCents: overrides?.weeklyOverheadCents ?? DEFAULT_ECONOMIC_CONFIG.weeklyOverheadCents,
    extraBaseWeeklyOverheadCents:
      overrides?.extraBaseWeeklyOverheadCents ??
      DEFAULT_ECONOMIC_CONFIG.extraBaseWeeklyOverheadCents,
    permittedFinancingCents:
      overrides?.permittedFinancingCents ?? DEFAULT_ECONOMIC_CONFIG.permittedFinancingCents,
  };
}

interface MutableWeeklyAirlineBucket {
  offeredSeats: bigint;
  boardedSeats: bigint;
  rpkMeters: bigint;
  askMeters: bigint;
  legRevenueCents: bigint;
  ancillaryRevenueCents: bigint;
  legOperatingCostCents: bigint;
  disposalGainOrLossCents: bigint;
  blockMinutesFlown: number;
  flightsCompleted: number;
  baseReturns: number;
  localPassengers: bigint;
  throughPassengers: bigint;
  transferPassengers: bigint;
  completedOdTrips: bigint;
  departuresByAirport: Record<string, number>;
  completedOdTripsByMarket: Record<string, bigint>;
}

interface MutableWeeklyAccumulator {
  weekIndex: number;
  byAirline: Record<string, MutableWeeklyAirlineBucket>;
}

function toMutableWeeklyAccumulator(
  acc: WeeklyMetricsAccumulator | undefined,
  defaultWeekIndex: number,
): MutableWeeklyAccumulator {
  if (!acc) {
    return { weekIndex: defaultWeekIndex, byAirline: {} };
  }
  const byAirline: Record<string, MutableWeeklyAirlineBucket> = {};
  for (const [airlineId, b] of Object.entries(acc.byAirline)) {
    byAirline[airlineId] = {
      offeredSeats: b.offeredSeats,
      boardedSeats: b.boardedSeats,
      rpkMeters: b.rpkMeters,
      askMeters: b.askMeters,
      legRevenueCents: b.legRevenueCents,
      ancillaryRevenueCents: b.ancillaryRevenueCents ?? 0n,
      legOperatingCostCents: b.legOperatingCostCents,
      disposalGainOrLossCents: b.disposalGainOrLossCents,
      blockMinutesFlown: b.blockMinutesFlown,
      flightsCompleted: b.flightsCompleted,
      baseReturns: b.baseReturns,
      localPassengers: b.localPassengers,
      throughPassengers: b.throughPassengers,
      transferPassengers: b.transferPassengers,
      completedOdTrips: b.completedOdTrips,
      departuresByAirport: { ...b.departuresByAirport },
      completedOdTripsByMarket: { ...b.completedOdTripsByMarket },
    };
  }
  return { weekIndex: acc.weekIndex, byAirline };
}

function getOrCreateMutableAirlineBucket(
  acc: MutableWeeklyAccumulator,
  airlineId: string,
): MutableWeeklyAirlineBucket {
  let b = acc.byAirline[airlineId];
  if (!b) {
    const empty = createEmptyWeeklyBucket();
    b = {
      offeredSeats: empty.offeredSeats,
      boardedSeats: empty.boardedSeats,
      rpkMeters: empty.rpkMeters,
      askMeters: empty.askMeters,
      legRevenueCents: empty.legRevenueCents,
      ancillaryRevenueCents: empty.ancillaryRevenueCents ?? 0n,
      legOperatingCostCents: empty.legOperatingCostCents,
      disposalGainOrLossCents: empty.disposalGainOrLossCents,
      blockMinutesFlown: empty.blockMinutesFlown,
      flightsCompleted: empty.flightsCompleted,
      baseReturns: empty.baseReturns,
      localPassengers: empty.localPassengers,
      throughPassengers: empty.throughPassengers,
      transferPassengers: empty.transferPassengers,
      completedOdTrips: empty.completedOdTrips,
      departuresByAirport: {},
      completedOdTripsByMarket: {},
    };
    acc.byAirline[airlineId] = b;
  }
  return b;
}

function freezeMutableWeeklyAccumulator(acc: MutableWeeklyAccumulator): WeeklyMetricsAccumulator {
  const byAirline: Record<string, WeeklyAirlineMetricsBucket> = {};
  for (const [airlineId, b] of Object.entries(acc.byAirline)) {
    byAirline[airlineId] = {
      offeredSeats: b.offeredSeats,
      boardedSeats: b.boardedSeats,
      rpkMeters: b.rpkMeters,
      askMeters: b.askMeters,
      legRevenueCents: b.legRevenueCents,
      ancillaryRevenueCents: b.ancillaryRevenueCents,
      legOperatingCostCents: b.legOperatingCostCents,
      disposalGainOrLossCents: b.disposalGainOrLossCents,
      blockMinutesFlown: b.blockMinutesFlown,
      flightsCompleted: b.flightsCompleted,
      baseReturns: b.baseReturns,
      localPassengers: b.localPassengers,
      throughPassengers: b.throughPassengers,
      transferPassengers: b.transferPassengers,
      completedOdTrips: b.completedOdTrips,
      departuresByAirport: { ...b.departuresByAirport },
      completedOdTripsByMarket: { ...b.completedOdTripsByMarket },
    };
  }
  return { weekIndex: acc.weekIndex, byAirline };
}

function handleDepartureEvent(params: {
  readonly state: WorldState;
  readonly event: QueuedSimulationEvent;
  readonly workingFleet: Record<string, AircraftState>;
  readonly workingBookings: Record<string, BookingManifestState>;
  readonly bookingsByOccurrence: ReadonlyMap<OccurrenceId, readonly string[]>;
  readonly pushEvent: (
    kind: QueuedEventKind,
    id: EventId,
    simMinute: SimMinute,
    priority: EventPriorityCode,
    payload: Readonly<Record<string, unknown>>,
  ) => void;
}): void {
  const { state, event, workingFleet, workingBookings, bookingsByOccurrence, pushEvent } = params;
  const occurrenceId = event.payload.occurrenceId as OccurrenceId | undefined;
  if (!occurrenceId) {
    throw new RangeError(`Departure event "${event.id}" missing occurrenceId`);
  }

  const occ = state.occurrences[occurrenceId];
  if (!occ) {
    // Occurrence was superseded by an unfrozen schedule revision before departure.
    return;
  }

  const aircraft = workingFleet[occ.aircraftId];
  if (!aircraft || aircraft.lifecycle === 'sold') {
    throw new Error(
      `Departure invariant failed: aircraft "${occ.aircraftId}" is missing or sold for occurrence "${occ.id}"`,
    );
  }

  if (aircraft.inFlightOccurrenceId !== undefined && aircraft.inFlightOccurrenceId !== null) {
    throw new Error(
      `Departure invariant failed: aircraft "${aircraft.id}" is already airborne on "${aircraft.inFlightOccurrenceId}"`,
    );
  }

  if (aircraft.currentAirportId !== occ.originId) {
    throw new Error(
      `Departure invariant failed: aircraft "${aircraft.id}" is at "${aircraft.currentAirportId}", expected "${occ.originId}" for "${occ.id}"`,
    );
  }

  if (aircraft.groundOccupancyUntilMinute > occ.departureMinute) {
    throw new Error(
      `Departure invariant failed: aircraft "${aircraft.id}" ground occupancy until ${String(aircraft.groundOccupancyUntilMinute)} exceeds departure ${String(occ.departureMinute)}`,
    );
  }

  // Transition bookings referencing this occurrence from 'booked' -> 'inTransit' in O(k) via occurrence index.
  const matchingIds = bookingsByOccurrence.get(occ.id);
  if (matchingIds) {
    for (const bookingId of matchingIds) {
      const manifest = workingBookings[bookingId];
      if (manifest && manifest.status === 'booked') {
        workingBookings[bookingId] = {
          ...manifest,
          status: 'inTransit',
        };
      }
    }
  }

  workingFleet[aircraft.id] = {
    ...aircraft,
    inFlightOccurrenceId: occ.id,
  };

  pushEvent(
    'arrival',
    asEventId(`arr:${occ.id}`),
    occ.arrivalMinute,
    EVENT_PRIORITY.ARRIVALS_AND_GROUND_OCCUPANCY,
    { occurrenceId: occ.id },
  );
}

function handleArrivalEvent(params: {
  readonly state: WorldState;
  readonly event: QueuedSimulationEvent;
  readonly catalog: CatalogIndex;
  readonly economicConfig: SimulationEconomicConfig;
  readonly workingAirlines: Record<string, AirlineState>;
  readonly workingFleet: Record<string, AircraftState>;
  readonly getWorkingAccumulator: (weekIndex: number) => MutableWeeklyAccumulator;
  readonly workingBookings: Record<string, BookingManifestState>;
  readonly bookingsByOccurrence: ReadonlyMap<OccurrenceId, readonly string[]>;
  readonly workingSettledIds: string[];
  readonly workingSettledSet: Set<string>;
  readonly workingRollingSettledLegs?: RollingSettledLegRecord[];
  readonly pushEvent: (
    kind: QueuedEventKind,
    id: EventId,
    simMinute: SimMinute,
    priority: EventPriorityCode,
    payload: Readonly<Record<string, unknown>>,
  ) => void;
}): readonly SimulationLedgerEntry[] {
  const {
    state,
    event,
    catalog,
    economicConfig,
    workingAirlines,
    workingFleet,
    getWorkingAccumulator,
    workingBookings,
    bookingsByOccurrence,
    workingSettledIds,
    workingSettledSet,
    workingRollingSettledLegs,
    pushEvent,
  } = params;
  const occurrenceId = event.payload.occurrenceId as OccurrenceId | undefined;
  if (!occurrenceId) {
    throw new RangeError(`Arrival event "${event.id}" missing occurrenceId`);
  }

  const occ = state.occurrences[occurrenceId];
  if (!occ) {
    throw new Error(`Arrival invariant failed: missing occurrence "${occurrenceId}"`);
  }

  const settlementId = `leg-settle:${occ.id}`;
  if (workingSettledSet.has(settlementId)) {
    // Idempotent duplicate protection: leg already settled.
    return [];
  }

  const aircraft = workingFleet[occ.aircraftId];
  if (!aircraft) {
    throw new Error(`Arrival invariant failed: missing aircraft "${occ.aircraftId}"`);
  }
  const aircraftType = catalog.aircraftTypes.get(aircraft.typeId);
  const origin = catalog.airports.get(occ.originId);
  const destination = catalog.airports.get(occ.destinationId);
  const operatingAirline = workingAirlines[occ.operatingAirlineId];
  if (!aircraftType || !origin || !destination || !operatingAirline) {
    throw new Error(`Arrival invariant failed: missing catalog/airline entities for "${occ.id}"`);
  }

  const distanceMeters = catalog.getPairDistanceMeters(occ.originId, occ.destinationId);
  const blockMinutes = occ.arrivalMinute - occ.departureMinute;

  // Gather locked per-leg revenue and update per-booking settlement markers & completion counts in O(k).
  let totalLegRevenueCents = 0n;
  let verifiedBoardedFromManifests = 0;
  const boardedByCabinMutable: Partial<Record<CabinClass4, number>> = {};
  const revenueByCabinMutable: Partial<Record<CabinClass4, bigint>> = {};

  interface CompletedTripAttribution {
    readonly nestOwnerAirlineId: AirlineId;
    readonly odKey: string;
    readonly passengerCount: bigint;
    readonly tripKind: 'local' | 'through' | 'transfer';
  }
  const completedTrips: CompletedTripAttribution[] = [];

  const sortedBookingIds = bookingsByOccurrence.get(occ.id) ?? [];
  for (const bookingId of sortedBookingIds) {
    const manifest = workingBookings[bookingId];
    if (!manifest) continue;
    const legIdx = manifest.itinerary.legOccurrenceIds.indexOf(occ.id);
    if (legIdx === -1) continue;

    verifiedBoardedFromManifests += manifest.passengerCount;

    if (manifest.settledLegOccurrenceIds.includes(occ.id)) {
      // Defensive per-booking duplicate settlement guard.
      continue;
    }

    const lockedShareCents = manifest.legRevenueCents[legIdx];
    if (lockedShareCents === undefined) {
      throw new Error(
        `Missing locked legRevenueCents at index ${String(legIdx)} on booking "${manifest.id}"`,
      );
    }
    totalLegRevenueCents += lockedShareCents;
    const cabin: CabinClass4 = manifest.itinerary.cabinClass ?? 'economy';
    boardedByCabinMutable[cabin] = (boardedByCabinMutable[cabin] ?? 0) + manifest.passengerCount;
    revenueByCabinMutable[cabin] = (revenueByCabinMutable[cabin] ?? 0n) + lockedShareCents;

    const nextSettledLegs = [...manifest.settledLegOccurrenceIds, occ.id];
    const allLegsSettled = manifest.itinerary.legOccurrenceIds.every((id) =>
      nextSettledLegs.includes(id),
    );
    const nextStatus = allLegsSettled ? 'completed' : 'inTransit';

    workingBookings[bookingId] = {
      ...manifest,
      settledLegOccurrenceIds: nextSettledLegs,
      status: nextStatus,
    };

    if (allLegsSettled) {
      const firstOccId = manifest.itinerary.legOccurrenceIds[0];
      const lastOccId =
        manifest.itinerary.legOccurrenceIds[manifest.itinerary.legOccurrenceIds.length - 1];
      const firstOcc = firstOccId ? state.occurrences[firstOccId] : undefined;
      const lastOcc = lastOccId ? state.occurrences[lastOccId] : undefined;
      const odOrigin = firstOcc?.originId ?? occ.originId;
      const odDest = lastOcc?.destinationId ?? occ.destinationId;
      const hasTransferConnection = manifest.itinerary.connectionKinds.some(
        (ck) => ck === 'same-airline' || ck === 'partner' || ck === 'self-transfer',
      );
      const tripKind: 'local' | 'through' | 'transfer' =
        manifest.itinerary.legOccurrenceIds.length <= 1
          ? 'local'
          : hasTransferConnection
            ? 'transfer'
            : 'through';

      completedTrips.push({
        nestOwnerAirlineId: manifest.itinerary.nestOwnerAirlineId,
        odKey: `${odOrigin}:${odDest}`,
        passengerCount: BigInt(manifest.passengerCount),
        tripKind,
      });
    }
  }

  if (verifiedBoardedFromManifests !== occ.reservedSeats) {
    throw new Error(
      `Seat conservation invariant failed on "${occ.id}": reservedSeats=${String(occ.reservedSeats)} !== manifestSum=${String(verifiedBoardedFromManifests)}`,
    );
  }

  const isV1Positioning = resolveCarrierPositioningMode(state.settings) === 'v1';
  const opPolicy = isV1Positioning ? getEffectiveAirlinePolicy(operatingAirline) : undefined;
  const opCommonality = isV1Positioning
    ? computeAirlineFleetCommonality({ fleet: workingFleet }, operatingAirline.id, catalog)
    : undefined;

  const costBreakdown = computeLegOperatingCost({
    aircraftType,
    origin,
    destination,
    distanceMeters,
    blockMinutes,
    boardedPassengers: occ.reservedSeats,
    cabinConfig: aircraft.cabinConfig,
    fuelPriceCentsPerKg: economicConfig.fuelPriceCentsPerKg,
    passengerServiceCents: economicConfig.passengerServiceCents,
    ...(isV1Positioning
      ? {
          carrierPositioningMode: 'v1' as const,
          maintCommonalityMultiplierBps: opCommonality?.maintCommonalityMultiplierBps,
          crewCommonalityMultiplierBps: opCommonality?.crewCommonalityMultiplierBps,
          policy: opPolicy,
          boardedPassengersByCabin: boardedByCabinMutable,
        }
      : {}),
  });

  const legAncillaryRevenueCents =
    isV1Positioning && opPolicy && occ.isFerry !== true && occ.reservedSeats > 0
      ? computeLegAncillaryRevenueCents({
          policy: opPolicy,
          blockMinutes,
          boardedPassengers: occ.reservedSeats,
          boardedPassengersByCabin: boardedByCabinMutable,
          aircraftType,
          cabinConfig: aircraft.cabinConfig,
        })
      : 0n;

  const settled = postLegSettlement({
    airlineId: operatingAirline.id,
    balances: operatingAirline.ledger,
    revenueCents: totalLegRevenueCents,
    operatingCostCents: costBreakdown.totalOperatingCostCents,
    settlementId,
    settledIds: workingSettledSet,
  });
  workingSettledIds.push(settlementId);
  workingSettledSet.add(settlementId);

  let finalBalances = settled.balances;
  const allEntries: SimulationLedgerEntry[] = [...settled.entries];
  if (legAncillaryRevenueCents > 0n) {
    const ancSettlementId = `leg-ancillary:${occ.id}`;
    const ancSettled = postLegAncillaryRevenue({
      airlineId: operatingAirline.id,
      balances: finalBalances,
      ancillaryRevenueCents: legAncillaryRevenueCents,
      settlementId: ancSettlementId,
      settledIds: workingSettledSet,
    });
    if (!ancSettled.skippedDuplicate) {
      finalBalances = ancSettled.balances;
      allEntries.push(...ancSettled.entries);
      workingSettledIds.push(ancSettlementId);
      workingSettledSet.add(ancSettlementId);
    }
  }

  const weekIndex = resolveAccountingWeekIndex(event.simMinute, event.priority);
  const workingAcc = getWorkingAccumulator(weekIndex);

  const offeredSeatsBig = BigInt(occ.capacity);
  const boardedSeatsBig = BigInt(occ.reservedSeats);
  const distBig = BigInt(distanceMeters);
  const isBaseReturn = occ.destinationId === aircraft.maintenanceBaseId;

  const opBucket = getOrCreateMutableAirlineBucket(workingAcc, operatingAirline.id);
  opBucket.offeredSeats += offeredSeatsBig;
  opBucket.boardedSeats += boardedSeatsBig;
  opBucket.rpkMeters += boardedSeatsBig * distBig;
  opBucket.askMeters += offeredSeatsBig * distBig;
  opBucket.legRevenueCents += totalLegRevenueCents;
  opBucket.ancillaryRevenueCents += legAncillaryRevenueCents;
  opBucket.legOperatingCostCents += costBreakdown.totalOperatingCostCents;
  opBucket.blockMinutesFlown += blockMinutes;
  opBucket.flightsCompleted += 1;
  if (isBaseReturn) {
    opBucket.baseReturns += 1;
  }
  opBucket.departuresByAirport[occ.originId] =
    (opBucket.departuresByAirport[occ.originId] ?? 0) + 1;

  for (const trip of completedTrips) {
    const nestBucket = getOrCreateMutableAirlineBucket(workingAcc, trip.nestOwnerAirlineId);
    nestBucket.completedOdTrips += trip.passengerCount;
    if (trip.tripKind === 'local') {
      nestBucket.localPassengers += trip.passengerCount;
    } else if (trip.tripKind === 'through') {
      nestBucket.throughPassengers += trip.passengerCount;
    } else {
      nestBucket.transferPassengers += trip.passengerCount;
    }
    nestBucket.completedOdTripsByMarket[trip.odKey] =
      (nestBucket.completedOdTripsByMarket[trip.odKey] ?? 0n) + trip.passengerCount;
  }

  const isRealtimeClock = resolveWorldClockMode(state.settings) === 'realtime';
  const requiredDwell = isRealtimeClock
    ? aircraftType.turnaroundMinutes
    : Math.max(aircraftType.turnaroundMinutes, occ.reservedDwellAfterArrivalMinutes);
  const groundOccupancyUntilMinute = asSimMinute(occ.arrivalMinute + requiredDwell);

  if (workingRollingSettledLegs) {
    let offeredSeatsByCabin: Partial<Record<CabinClass4, number>> | undefined;
    let boardedPassengersByCabin: Partial<Record<CabinClass4, number>> | undefined;
    let legRevenueCentsByCabin: Partial<Record<CabinClass4, bigint>> | undefined;
    if (occ.isFerry !== true && occ.capacity > 0) {
      const effCaps = resolveEffectiveCabinClass4Capacities(
        aircraftType,
        aircraft.cabinConfig,
        occ.capacity,
      );
      const offOut: Partial<Record<CabinClass4, number>> = {};
      const brdOut: Partial<Record<CabinClass4, number>> = {};
      const revOut: Partial<Record<CabinClass4, bigint>> = {};
      let hasOff = false;
      let hasBrd = false;
      let hasRev = false;
      for (const cls of CABIN_CLASS4_ORDER) {
        if (effCaps[cls] > 0) {
          offOut[cls] = effCaps[cls];
          hasOff = true;
        }
        const brd = boardedByCabinMutable[cls] ?? 0;
        if (brd > 0) {
          brdOut[cls] = brd;
          hasBrd = true;
        }
        const rev = revenueByCabinMutable[cls] ?? 0n;
        if (rev > 0n) {
          revOut[cls] = rev;
          hasRev = true;
        }
      }
      if (hasOff) offeredSeatsByCabin = offOut;
      if (hasBrd) boardedPassengersByCabin = brdOut;
      if (hasRev) legRevenueCentsByCabin = revOut;
    }

    const turnaroundSlackMinutes =
      isV1Positioning && occ.isFerry !== true
        ? isRealtimeClock
          ? Number(aircraft.groundOccupancyUntilMinute) > Number(aircraft.purchasedAtMinute)
            ? Math.max(0, Number(occ.departureMinute) - Number(aircraft.groundOccupancyUntilMinute))
            : Math.max(
                Math.max(
                  0,
                  Number(occ.departureMinute) - Number(aircraft.groundOccupancyUntilMinute),
                ),
                Math.max(0, occ.reservedDwellAfterArrivalMinutes - aircraftType.turnaroundMinutes),
              )
          : Math.max(0, occ.reservedDwellAfterArrivalMinutes - aircraftType.turnaroundMinutes) +
            Math.max(0, Number(occ.departureMinute) - Number(aircraft.groundOccupancyUntilMinute))
        : undefined;

    workingRollingSettledLegs.push({
      occurrenceId: occ.id,
      serviceId: occ.serviceId,
      airlineId: operatingAirline.id,
      originId: occ.originId,
      destinationId: occ.destinationId,
      departureMinute: occ.departureMinute,
      arrivalMinute: occ.arrivalMinute,
      offeredSeats: occ.capacity,
      boardedPassengers: occ.reservedSeats,
      legRevenueCents: totalLegRevenueCents + legAncillaryRevenueCents,
      ...(legAncillaryRevenueCents > 0n ? { ancillaryRevenueCents: legAncillaryRevenueCents } : {}),
      legOperatingCostCents: costBreakdown.totalOperatingCostCents,
      ...(offeredSeatsByCabin !== undefined ? { offeredSeatsByCabin } : {}),
      ...(boardedPassengersByCabin !== undefined ? { boardedPassengersByCabin } : {}),
      ...(legRevenueCentsByCabin !== undefined ? { legRevenueCentsByCabin } : {}),
      ...(isV1Positioning
        ? {
            aircraftId: aircraft.id,
            aircraftTypeId: aircraft.typeId,
            ...(aircraft.cabinConfig !== undefined ? { cabinConfig: aircraft.cabinConfig } : {}),
            ...(turnaroundSlackMinutes !== undefined ? { turnaroundSlackMinutes } : {}),
          }
        : {}),
      ...(occ.isFerry === true ? { isFerry: true } : {}),
    });
  }

  workingAirlines[operatingAirline.id] = {
    ...operatingAirline,
    ledger: finalBalances,
  };
  workingFleet[aircraft.id] = {
    ...aircraft,
    currentAirportId: occ.destinationId,
    groundOccupancyUntilMinute,
    inFlightOccurrenceId: null,
  };

  // Evaluate armed post-landing `PendingTailTransition` (`ADR 0015 §4.3`) and enqueue `tail_transition`
  // at `groundOccupancyUntilMinute` (`priority 20`, immediately after mandatory turnaround completes).
  const pt = aircraft.pendingTransition;
  if (pt !== undefined) {
    const shouldScheduleTransition =
      pt.trigger === 'next_touchdown' ||
      pt.trigger === 'ferry_after_touchdown' ||
      occ.destinationId === aircraft.maintenanceBaseId;
    if (shouldScheduleTransition) {
      pushEvent(
        'tail_transition',
        asEventId(`tail-trans:${aircraft.id}:${String(groundOccupancyUntilMinute)}`),
        groundOccupancyUntilMinute,
        EVENT_PRIORITY.STAGED_LIFECYCLE_AND_RETIREMENT,
        { aircraftId: aircraft.id },
      );
    }
  }

  return allEntries;
}

function handleServiceDiscontinuationEvent(
  state: WorldState,
  event: QueuedSimulationEvent,
): WorldState {
  const targetKind = event.payload.targetKind;
  if (targetKind === 'service') {
    const serviceId = event.payload.serviceId as ServiceId | undefined;
    if (!serviceId) return state;
    const svc = state.services[serviceId];
    if (!svc || svc.lifecycle === 'discontinued') return state;
    if (
      svc.discontinueEffectiveMinute !== null &&
      svc.discontinueEffectiveMinute <= event.simMinute
    ) {
      const updated: CommercialServiceState = {
        ...svc,
        lifecycle: 'discontinued',
      };
      return {
        ...state,
        services: {
          ...state.services,
          [serviceId]: updated,
        },
      };
    }
    return state;
  }

  if (targetKind === 'through_service') {
    const throughServiceId = event.payload.throughServiceId as ThroughServiceId | undefined;
    if (!throughServiceId) return state;
    const ts = state.throughServices[throughServiceId];
    if (!ts || ts.lifecycle === 'discontinued') return state;
    if (
      ts.discontinueEffectiveMinute !== null &&
      ts.discontinueEffectiveMinute <= event.simMinute
    ) {
      const updated: ThroughServiceState = {
        ...ts,
        lifecycle: 'discontinued',
      };
      return {
        ...state,
        throughServices: {
          ...state.throughServices,
          [throughServiceId]: updated,
        },
      };
    }
    return state;
  }

  return state;
}

function handleAircraftRetirementEvent(params: {
  readonly state: WorldState;
  readonly event: QueuedSimulationEvent;
}): {
  readonly state: WorldState;
  readonly ledgerEntries: readonly SimulationLedgerEntry[];
} {
  const { state, event } = params;
  const aircraftId = event.payload.aircraftId as AircraftId | undefined;
  if (!aircraftId) {
    throw new RangeError(`aircraft_retirement event "${event.id}" missing aircraftId`);
  }

  const preAircraft = state.fleet[aircraftId];
  const retirementEvent: AircraftRetirementEvent = {
    kind: 'aircraft_retirement',
    id: event.id,
    aircraftId,
    simMinute: event.simMinute,
    sequence: event.sequence,
  };

  const result = executeAircraftRetirementEvent({
    state,
    event: retirementEvent,
  });

  if (!result.ok) {
    throw new Error(
      `Aircraft retirement event "${event.id}" failed (${result.error.code}): ${result.error.message}`,
    );
  }

  let nextState = result.value.state;
  if (!result.value.skippedDuplicate && preAircraft) {
    const bookValueCents =
      preAircraft.purchasePriceCents - preAircraft.accumulatedDepreciationCents;
    const gainOrLossCents = result.value.saleProceedsCents - bookValueCents;
    const weekIndex = resolveAccountingWeekIndex(event.simMinute, event.priority);
    const acc = updateAirlineWeekBucket(
      getOrCreateWeekAccumulator(nextState, weekIndex),
      preAircraft.ownerAirlineId,
      (prev) => ({
        ...prev,
        disposalGainOrLossCents: prev.disposalGainOrLossCents + gainOrLossCents,
      }),
    );
    nextState = {
      ...nextState,
      weekAccumulator: acc,
    };
  }

  return {
    state: nextState,
    ledgerEntries: result.value.ledgerEntries,
  };
}

export interface PruneCompletedBookingsResult {
  readonly state: WorldState;
  readonly prunedBookingsCount: number;
  readonly prunedOccurrencesCount: number;
}

/**
 * Deterministically prunes settled completed booking manifests, retired historical leg occurrences,
 * retired `leg-settle:*` markers, and unreferenced archived revisions at weekly accounting close
 * (`priority 30`), while preserving 100% of `validateWorldStateInvariants` guarantees:
 * 1. Retains every occurrence within `[closeMinuteNum - 60, +inf)` (rolling 60m slot lookback),
 *    every unsettled or airborne occurrence, and the latest settled rotation instance per non-sold
 *    aircraft (preserving physical location continuity & boundary-straddling maintenance lookback).
 * 2. Computes the exact fixed-point closure over whole rotation instances
 *    `(aircraftId, revisionId, rotationId, absoluteRotationStartWeek)` and `BookingManifestState`s
 *    (seeded with all `status !== 'completed'` bookings) so `occ.reservedSeats === sum(manifestSeats)`
 *    and all constituent `legOccurrenceIds` remain exact on every retained entity.
 */
export function pruneSettledCompletedBookingsAndOccurrences(
  state: WorldState,
  closeMinuteNum: number,
): PruneCompletedBookingsResult {
  const occEntries = Object.entries(state.occurrences);
  const bookingEntries = Object.entries(state.bookings);
  if (occEntries.length === 0 && bookingEntries.length === 0) {
    return { state, prunedBookingsCount: 0, prunedOccurrencesCount: 0 };
  }

  const retentionCutoffMinute = Math.max(0, closeMinuteNum - SLOT_WINDOW_60_MINUTES);
  const settledSet = new Set<string>(state.settledIds);

  const makeRotationClosureKey = (occ: ScheduledLegState): string =>
    `${occ.aircraftId}|${occ.revisionId}|${occ.rotationId}|${String(occ.absoluteRotationStartWeek)}`;

  const occIdsByRotationKey = new Map<string, string[]>();
  const latestSettledOccByAircraft = new Map<string, ScheduledLegState>();
  const retainedOccIds = new Set<string>();
  const occQueue: string[] = [];

  const retainOcc = (occId: string): void => {
    if (!retainedOccIds.has(occId) && state.occurrences[occId] !== undefined) {
      retainedOccIds.add(occId);
      occQueue.push(occId);
    }
  };

  for (const [occId, occ] of occEntries) {
    const rotKey = makeRotationClosureKey(occ);
    let rotGroup = occIdsByRotationKey.get(rotKey);
    if (!rotGroup) {
      rotGroup = [];
      occIdsByRotationKey.set(rotKey, rotGroup);
    }
    rotGroup.push(occId);

    const isSettled = settledSet.has(`leg-settle:${occId}`);
    if (isSettled) {
      const ac = state.fleet[occ.aircraftId];
      if (ac && ac.lifecycle !== 'sold') {
        const prevLatest = latestSettledOccByAircraft.get(occ.aircraftId);
        if (
          !prevLatest ||
          occ.departureMinute > prevLatest.departureMinute ||
          (occ.departureMinute === prevLatest.departureMinute &&
            (occ.arrivalMinute > prevLatest.arrivalMinute ||
              (occ.arrivalMinute === prevLatest.arrivalMinute &&
                compareCodepoint(occ.id, prevLatest.id) > 0)))
        ) {
          latestSettledOccByAircraft.set(occ.aircraftId, occ);
        }
      }
    }

    if (
      !isSettled ||
      Number(occ.departureMinute) >= retentionCutoffMinute ||
      Number(occ.arrivalMinute) + occ.reservedDwellAfterArrivalMinutes > retentionCutoffMinute
    ) {
      retainOcc(occId);
    }
  }

  for (const ac of Object.values(state.fleet)) {
    if (ac.inFlightOccurrenceId !== undefined && ac.inFlightOccurrenceId !== null) {
      retainOcc(ac.inFlightOccurrenceId);
    }
  }

  const bookingsByOccId = new Map<string, string[]>();
  const retainedBookingIds = new Set<string>();
  const bookingQueue: string[] = [];

  for (const [bookingId, booking] of bookingEntries) {
    for (const occId of booking.itinerary.legOccurrenceIds) {
      let list = bookingsByOccId.get(occId);
      if (!list) {
        list = [];
        bookingsByOccId.set(occId, list);
      }
      list.push(bookingId);
    }
    if (booking.status !== 'completed') {
      retainedBookingIds.add(bookingId);
      bookingQueue.push(bookingId);
    }
  }

  const expandedRotationKeys = new Set<string>();
  let occHead = 0;
  let bkgHead = 0;

  const propagateClosure = (): void => {
    while (occHead < occQueue.length || bkgHead < bookingQueue.length) {
      while (occHead < occQueue.length) {
        const occId = occQueue[occHead];
        occHead += 1;
        if (occId === undefined) continue;

        const occ = state.occurrences[occId];
        if (occ) {
          const rotKey = makeRotationClosureKey(occ);
          if (!expandedRotationKeys.has(rotKey)) {
            expandedRotationKeys.add(rotKey);
            const siblings = occIdsByRotationKey.get(rotKey);
            if (siblings) {
              for (const sibId of siblings) {
                retainOcc(sibId);
              }
            }
          }
        }

        const touchingBookings = bookingsByOccId.get(occId);
        if (touchingBookings) {
          for (const bId of touchingBookings) {
            if (!retainedBookingIds.has(bId)) {
              retainedBookingIds.add(bId);
              bookingQueue.push(bId);
            }
          }
        }
      }

      while (bkgHead < bookingQueue.length) {
        const bId = bookingQueue[bkgHead];
        bkgHead += 1;
        if (bId === undefined) continue;

        const bkg = state.bookings[bId];
        if (bkg) {
          for (const legOccId of bkg.itinerary.legOccurrenceIds) {
            retainOcc(legOccId);
          }
        }
      }
    }
  };

  propagateClosure();

  // Repair location continuity ONLY if an aircraft ended up with a partial subset of settled occurrences
  // whose latest retained settled leg landed somewhere other than `ac.currentAirportId` (`invariants.ts:199`).
  // Avoiding unconditional retention of every aircraft's Sunday legs prevents backward percolation across
  // the 1-transfer hub graph while preserving 100% invariant compliance!
  for (;;) {
    const latestRetainedSettledByAircraft = new Map<string, ScheduledLegState>();
    for (const occId of retainedOccIds) {
      if (!settledSet.has(`leg-settle:${occId}`)) continue;
      const occ = state.occurrences[occId];
      if (!occ) continue;
      const prev = latestRetainedSettledByAircraft.get(occ.aircraftId);
      if (!prev || occ.departureMinute > prev.departureMinute) {
        latestRetainedSettledByAircraft.set(occ.aircraftId, occ);
      }
    }

    let repairedAny = false;
    for (const [acId, lastRetained] of latestRetainedSettledByAircraft.entries()) {
      const ac = state.fleet[acId];
      if (!ac || ac.lifecycle === 'sold') continue;
      if (ac.inFlightOccurrenceId !== undefined && ac.inFlightOccurrenceId !== null) continue;
      if (lastRetained.destinationId !== ac.currentAirportId) {
        const trueLatest = latestSettledOccByAircraft.get(acId);
        if (trueLatest && !retainedOccIds.has(trueLatest.id)) {
          retainOcc(trueLatest.id);
          repairedAny = true;
        }
      }
    }

    if (!repairedAny) {
      break;
    }
    propagateClosure();
  }

  const prunedOccurrencesCount = occEntries.length - retainedOccIds.size;
  const prunedBookingsCount = bookingEntries.length - retainedBookingIds.size;
  if (prunedOccurrencesCount === 0 && prunedBookingsCount === 0) {
    return { state, prunedBookingsCount: 0, prunedOccurrencesCount: 0 };
  }

  const nextOccurrences: Record<string, ScheduledLegState> = {};
  const retainedRevisionIdsByAircraft = new Map<string, Set<string>>();
  const prunedSettleIds = new Set<string>();

  for (const [occId, occ] of occEntries) {
    if (retainedOccIds.has(occId)) {
      nextOccurrences[occId] = occ;
      let revSet = retainedRevisionIdsByAircraft.get(occ.aircraftId);
      if (!revSet) {
        revSet = new Set<string>();
        retainedRevisionIdsByAircraft.set(occ.aircraftId, revSet);
      }
      revSet.add(occ.revisionId);
    } else {
      prunedSettleIds.add(`leg-settle:${occId}`);
      prunedSettleIds.add(`leg-ancillary:${occId}`);
    }
  }

  const nextBookings: Record<string, BookingManifestState> = {};
  for (const [bookingId, booking] of bookingEntries) {
    if (retainedBookingIds.has(bookingId)) {
      nextBookings[bookingId] = booking;
    }
  }

  const nextSettledIds =
    prunedSettleIds.size > 0
      ? state.settledIds.filter((sid) => !prunedSettleIds.has(sid))
      : state.settledIds;

  let schedulesChanged = false;
  const nextSchedules: Record<string, AircraftScheduleState> = {};
  for (const [acId, sched] of Object.entries(state.schedules)) {
    if (!sched.archivedRevisions || sched.archivedRevisions.length === 0) {
      nextSchedules[acId] = sched;
      continue;
    }
    const keptRevIds = retainedRevisionIdsByAircraft.get(acId);
    const filteredArchived = sched.archivedRevisions.filter((r) => keptRevIds?.has(r.revisionId));
    if (filteredArchived.length === sched.archivedRevisions.length) {
      nextSchedules[acId] = sched;
    } else {
      schedulesChanged = true;
      nextSchedules[acId] = {
        aircraftId: sched.aircraftId,
        activeRevision: sched.activeRevision,
        pendingRevisions: sched.pendingRevisions,
        ...(filteredArchived.length > 0 ? { archivedRevisions: filteredArchived } : {}),
      };
    }
  }

  return {
    state: {
      ...state,
      occurrences: nextOccurrences,
      bookings: nextBookings,
      settledIds: nextSettledIds,
      ...(schedulesChanged ? { schedules: nextSchedules } : {}),
    },
    prunedBookingsCount,
    prunedOccurrencesCount,
  };
}

function extractWeekServiceTrafficReport(params: {
  readonly state: WorldState;
  readonly catalog: CatalogIndex;
  readonly economicConfig: SimulationEconomicConfig;
  readonly weekIndex: number;
  readonly settledSet: ReadonlySet<string>;
}): WeekServiceTrafficReport {
  const { state, catalog, economicConfig, weekIndex, settledSet } = params;
  const settledRevenueByOccId = new Map<string, bigint>();
  const settledBoardedByOccCabin = new Map<string, Partial<Record<CabinClass4, bigint>>>();
  const settledRevenueByOccCabin = new Map<string, Partial<Record<CabinClass4, bigint>>>();

  for (const bookingId of Object.keys(state.bookings).sort(compareCodepoint)) {
    const manifest = state.bookings[bookingId];
    if (!manifest) continue;
    const cabin: CabinClass4 = manifest.itinerary.cabinClass ?? 'economy';
    for (let legIdx = 0; legIdx < manifest.itinerary.legOccurrenceIds.length; legIdx += 1) {
      const occId = manifest.itinerary.legOccurrenceIds[legIdx];
      if (!occId || !manifest.settledLegOccurrenceIds.includes(occId)) {
        continue;
      }
      const share = manifest.legRevenueCents[legIdx] ?? 0n;
      settledRevenueByOccId.set(occId, (settledRevenueByOccId.get(occId) ?? 0n) + share);
      let brdMap = settledBoardedByOccCabin.get(occId);
      if (!brdMap) {
        brdMap = {};
        settledBoardedByOccCabin.set(occId, brdMap);
      }
      brdMap[cabin] = (brdMap[cabin] ?? 0n) + BigInt(manifest.passengerCount);
      let revMap = settledRevenueByOccCabin.get(occId);
      if (!revMap) {
        revMap = {};
        settledRevenueByOccCabin.set(occId, revMap);
      }
      revMap[cabin] = (revMap[cabin] ?? 0n) + share;
    }
  }

  interface MutableServiceAgg {
    readonly serviceId: ServiceId;
    readonly airlineId: AirlineId;
    readonly originId: AirportId;
    readonly destinationId: AirportId;
    departures: number;
    offeredSeats: bigint;
    boardedPassengers: bigint;
    legRevenueCents: bigint;
    ticketRevenueCents: bigint;
    ancillaryRevenueCents: bigint;
    legOperatingCostCents: bigint;
    readonly offeredSeatsByCabin: Record<CabinClass4, bigint>;
    readonly boardedPassengersByCabin: Record<CabinClass4, bigint>;
    readonly legRevenueCentsByCabin: Record<CabinClass4, bigint>;
  }

  const byAirlineService = new Map<string, Map<string, MutableServiceAgg>>();
  const isV1Positioning = resolveCarrierPositioningMode(state.settings) === 'v1';
  const commonalityByAirline = new Map<string, ReturnType<typeof computeAirlineFleetCommonality>>();
  if (isV1Positioning) {
    for (const aid of Object.keys(state.airlines).sort(compareCodepoint)) {
      commonalityByAirline.set(
        aid,
        computeAirlineFleetCommonality(state, aid as AirlineId, catalog),
      );
    }
  }

  for (const occId of Object.keys(state.occurrences).sort(compareCodepoint)) {
    const occ = state.occurrences[occId];
    if (!occ || !settledSet.has(`leg-settle:${occ.id}`)) {
      continue;
    }
    const occWeekIndex = resolveAccountingWeekIndex(
      occ.arrivalMinute,
      EVENT_PRIORITY.ARRIVALS_AND_GROUND_OCCUPANCY,
    );
    if (occWeekIndex !== weekIndex) {
      continue;
    }

    const aircraft = state.fleet[occ.aircraftId];
    const aircraftType = aircraft ? catalog.aircraftTypes.get(aircraft.typeId) : undefined;
    const origin = catalog.airports.get(occ.originId);
    const destination = catalog.airports.get(occ.destinationId);
    if (!aircraft || !aircraftType || !origin || !destination) {
      continue;
    }

    const distanceMeters = catalog.getPairDistanceMeters(occ.originId, occ.destinationId);
    const blockMinutes = occ.arrivalMinute - occ.departureMinute;
    const occBrdBig = settledBoardedByOccCabin.get(occ.id);
    let occBrdNum: Partial<Record<CabinClass4, number>> | undefined;
    if (occBrdBig) {
      occBrdNum = {};
      for (const cls of CABIN_CLASS4_ORDER) {
        const b = occBrdBig[cls];
        if (b !== undefined && b > 0n) {
          occBrdNum[cls] = Number(b);
        }
      }
    }
    const opAirline = state.airlines[occ.operatingAirlineId];
    const opPolicy = isV1Positioning ? getEffectiveAirlinePolicy(opAirline) : undefined;
    const opComm = isV1Positioning ? commonalityByAirline.get(occ.operatingAirlineId) : undefined;
    const costBreakdown = computeLegOperatingCost({
      aircraftType,
      origin,
      destination,
      distanceMeters,
      blockMinutes,
      boardedPassengers: occ.reservedSeats,
      cabinConfig: aircraft.cabinConfig,
      fuelPriceCentsPerKg: economicConfig.fuelPriceCentsPerKg,
      passengerServiceCents: economicConfig.passengerServiceCents,
      ...(isV1Positioning
        ? {
            carrierPositioningMode: 'v1' as const,
            maintCommonalityMultiplierBps: opComm?.maintCommonalityMultiplierBps,
            crewCommonalityMultiplierBps: opComm?.crewCommonalityMultiplierBps,
            policy: opPolicy,
            ...(occBrdNum !== undefined ? { boardedPassengersByCabin: occBrdNum } : {}),
          }
        : {}),
    });
    const occTicketRev = settledRevenueByOccId.get(occ.id) ?? 0n;
    const occAncillaryRev =
      isV1Positioning && opPolicy && occ.isFerry !== true && occ.reservedSeats > 0
        ? computeLegAncillaryRevenueCents({
            policy: opPolicy,
            blockMinutes,
            boardedPassengers: occ.reservedSeats,
            ...(occBrdNum !== undefined ? { boardedPassengersByCabin: occBrdNum } : {}),
            aircraftType,
            cabinConfig: aircraft.cabinConfig,
          })
        : 0n;

    let airlineMap = byAirlineService.get(occ.operatingAirlineId);
    if (!airlineMap) {
      airlineMap = new Map<string, MutableServiceAgg>();
      byAirlineService.set(occ.operatingAirlineId, airlineMap);
    }
    let agg = airlineMap.get(occ.serviceId);
    if (!agg) {
      agg = {
        serviceId: occ.serviceId,
        airlineId: occ.operatingAirlineId,
        originId: occ.originId,
        destinationId: occ.destinationId,
        departures: 0,
        offeredSeats: 0n,
        boardedPassengers: 0n,
        legRevenueCents: 0n,
        ticketRevenueCents: 0n,
        ancillaryRevenueCents: 0n,
        legOperatingCostCents: 0n,
        offeredSeatsByCabin: { economy: 0n, premiumEconomy: 0n, business: 0n, first: 0n },
        boardedPassengersByCabin: { economy: 0n, premiumEconomy: 0n, business: 0n, first: 0n },
        legRevenueCentsByCabin: { economy: 0n, premiumEconomy: 0n, business: 0n, first: 0n },
      };
      airlineMap.set(occ.serviceId, agg);
    }

    agg.departures += 1;
    agg.offeredSeats += BigInt(occ.capacity);
    agg.boardedPassengers += BigInt(occ.reservedSeats);
    agg.ticketRevenueCents += occTicketRev;
    agg.ancillaryRevenueCents += occAncillaryRev;
    agg.legRevenueCents += occTicketRev + occAncillaryRev;
    agg.legOperatingCostCents += costBreakdown.totalOperatingCostCents;
    if (occ.isFerry !== true && occ.capacity > 0) {
      const occCaps = resolveEffectiveCabinClass4Capacities(
        aircraftType,
        aircraft.cabinConfig,
        occ.capacity,
      );
      const occBrd = settledBoardedByOccCabin.get(occ.id);
      const occRev = settledRevenueByOccCabin.get(occ.id);
      for (const cls of CABIN_CLASS4_ORDER) {
        agg.offeredSeatsByCabin[cls] += BigInt(occCaps[cls]);
        agg.boardedPassengersByCabin[cls] += occBrd?.[cls] ?? 0n;
        agg.legRevenueCentsByCabin[cls] += occRev?.[cls] ?? 0n;
      }
    }
  }

  // `ADR 0017 §2.3.2`: When `360m`-cadence pruning is active in real-time mode, settled occurrences
  // from earlier in `weekIndex` were already pruned from `state.occurrences` while their full settled
  // metrics remain in `state.rollingSettledLegs`. Include any pruned settled legs belonging to `weekIndex`!
  if (state.rollingSettledLegs && state.rollingSettledLegs.length > 0) {
    for (const rec of state.rollingSettledLegs) {
      if (state.occurrences[rec.occurrenceId] !== undefined) {
        continue;
      }
      const recWeekIdx = resolveAccountingWeekIndex(
        rec.arrivalMinute,
        EVENT_PRIORITY.ARRIVALS_AND_GROUND_OCCUPANCY,
      );
      if (recWeekIdx !== weekIndex) {
        continue;
      }
      let airlineMap = byAirlineService.get(rec.airlineId);
      if (!airlineMap) {
        airlineMap = new Map<string, MutableServiceAgg>();
        byAirlineService.set(rec.airlineId, airlineMap);
      }
      let agg = airlineMap.get(rec.serviceId);
      if (!agg) {
        agg = {
          serviceId: rec.serviceId,
          airlineId: rec.airlineId,
          originId: rec.originId,
          destinationId: rec.destinationId,
          departures: 0,
          offeredSeats: 0n,
          boardedPassengers: 0n,
          legRevenueCents: 0n,
          ticketRevenueCents: 0n,
          ancillaryRevenueCents: 0n,
          legOperatingCostCents: 0n,
          offeredSeatsByCabin: { economy: 0n, premiumEconomy: 0n, business: 0n, first: 0n },
          boardedPassengersByCabin: { economy: 0n, premiumEconomy: 0n, business: 0n, first: 0n },
          legRevenueCentsByCabin: { economy: 0n, premiumEconomy: 0n, business: 0n, first: 0n },
        };
        airlineMap.set(rec.serviceId, agg);
      }
      const anc = rec.ancillaryRevenueCents ?? 0n;
      const tkt = rec.legRevenueCents > anc ? rec.legRevenueCents - anc : 0n;
      agg.departures += 1;
      agg.offeredSeats += BigInt(rec.offeredSeats);
      agg.boardedPassengers += BigInt(rec.boardedPassengers);
      agg.ticketRevenueCents += tkt;
      agg.ancillaryRevenueCents += anc;
      agg.legRevenueCents += rec.legRevenueCents;
      agg.legOperatingCostCents += rec.legOperatingCostCents;
      if (rec.isFerry !== true && rec.offeredSeats > 0) {
        for (const cls of CABIN_CLASS4_ORDER) {
          const off = rec.offeredSeatsByCabin?.[cls];
          if (off !== undefined && off > 0) {
            agg.offeredSeatsByCabin[cls] += BigInt(off);
          } else if (rec.offeredSeatsByCabin === undefined && cls === 'economy') {
            agg.offeredSeatsByCabin.economy += BigInt(rec.offeredSeats);
          }
          const brd = rec.boardedPassengersByCabin?.[cls];
          if (brd !== undefined && brd > 0) {
            agg.boardedPassengersByCabin[cls] += BigInt(brd);
          } else if (rec.boardedPassengersByCabin === undefined && cls === 'economy') {
            agg.boardedPassengersByCabin.economy += BigInt(rec.boardedPassengers);
          }
          const rev = rec.legRevenueCentsByCabin?.[cls];
          if (rev !== undefined && rev > 0n) {
            agg.legRevenueCentsByCabin[cls] += rev;
          } else if (rec.legRevenueCentsByCabin === undefined && cls === 'economy') {
            agg.legRevenueCentsByCabin.economy += tkt;
          }
        }
      }
    }
  }

  const byAirline: Record<string, readonly ServiceWeeklyTrafficSummary[]> = {};
  for (const airlineId of Object.keys(state.airlines).sort(compareCodepoint)) {
    const airlineMap = byAirlineService.get(airlineId);
    if (!airlineMap || airlineMap.size === 0) {
      byAirline[airlineId] = [];
      continue;
    }
    const items: ServiceWeeklyTrafficSummary[] = [];
    for (const svcId of [...airlineMap.keys()].sort(compareCodepoint)) {
      const agg = airlineMap.get(svcId);
      if (!agg) continue;
      const loadFactorBps =
        agg.offeredSeats === 0n
          ? null
          : Number(divRoundHalfAwayFromZero(agg.boardedPassengers * 10_000n, agg.offeredSeats));
      const offeredSeatsByCabin: Partial<Record<CabinClass4, bigint>> = {};
      const boardedPassengersByCabin: Partial<Record<CabinClass4, bigint>> = {};
      const loadFactorBpsByCabin: Partial<Record<CabinClass4, number | null>> = {};
      const legRevenueCentsByCabin: Partial<Record<CabinClass4, bigint>> = {};
      for (const cls of CABIN_CLASS4_ORDER) {
        const off = agg.offeredSeatsByCabin[cls];
        const brd = agg.boardedPassengersByCabin[cls];
        const rev = agg.legRevenueCentsByCabin[cls];
        offeredSeatsByCabin[cls] = off;
        boardedPassengersByCabin[cls] = brd;
        loadFactorBpsByCabin[cls] =
          off === 0n ? null : Number(divRoundHalfAwayFromZero(brd * 10_000n, off));
        legRevenueCentsByCabin[cls] = rev;
      }
      items.push({
        serviceId: agg.serviceId,
        airlineId: agg.airlineId,
        originId: agg.originId,
        destinationId: agg.destinationId,
        departures: agg.departures,
        offeredSeats: agg.offeredSeats,
        boardedPassengers: agg.boardedPassengers,
        loadFactorBps,
        legRevenueCents: agg.legRevenueCents,
        ticketRevenueCents: agg.ticketRevenueCents,
        ancillaryRevenueCents: agg.ancillaryRevenueCents,
        legOperatingCostCents: agg.legOperatingCostCents,
        offeredSeatsByCabin,
        boardedPassengersByCabin,
        loadFactorBpsByCabin,
        legRevenueCentsByCabin,
      });
    }
    byAirline[airlineId] = items;
  }

  return {
    weekIndex,
    byAirline,
  };
}

function extractCompletedWeekReplaySnapshot(params: {
  readonly state: WorldState;
  readonly weekIndex: number;
  readonly weekStartMinute: SimMinute;
  readonly weekEndMinute: SimMinute;
  readonly settledSet: ReadonlySet<string>;
}): CompletedWeekReplaySnapshot {
  const { state, weekIndex, weekStartMinute, weekEndMinute, settledSet } = params;
  const startMin = Number(weekStartMinute);
  const endMin = Number(weekEndMinute);
  const flights: CompletedWeekReplayFlight[] = [];

  const matchingOccurrences = Object.values(state.occurrences)
    .filter((occ) => {
      if (occ.departureMinute >= endMin || occ.arrivalMinute <= startMin) {
        return false;
      }
      if (settledSet.has(`leg-settle:${occ.id}`)) {
        return true;
      }
      const ac = state.fleet[occ.aircraftId];
      return ac?.inFlightOccurrenceId === occ.id;
    })
    .sort((a, b) =>
      a.departureMinute !== b.departureMinute
        ? a.departureMinute - b.departureMinute
        : compareCodepoint(a.id, b.id),
    );

  for (const occ of matchingOccurrences) {
    const aircraft = state.fleet[occ.aircraftId];
    if (!aircraft) continue;
    const loadFactorBps =
      occ.capacity <= 0
        ? null
        : Number(divRoundHalfAwayFromZero(BigInt(occ.reservedSeats) * 10_000n, BigInt(occ.capacity)));
    flights.push({
      occurrenceId: occ.id,
      serviceId: occ.serviceId,
      operatingAirlineId: occ.operatingAirlineId,
      originId: occ.originId,
      destinationId: occ.destinationId,
      departureMinute: Number(occ.departureMinute),
      arrivalMinute: Number(occ.arrivalMinute),
      aircraftTypeId: aircraft.typeId,
      aircraftId: occ.aircraftId,
      capacity: occ.capacity,
      boardedPassengers: occ.reservedSeats,
      loadFactorBps,
    });
  }

  if (state.rollingSettledLegs && state.rollingSettledLegs.length > 0) {
    let fallbackFleetByAirline: Map<string, AircraftState> | undefined;
    for (const rec of state.rollingSettledLegs) {
      if (state.occurrences[rec.occurrenceId] !== undefined) continue;
      const depMin = Number(rec.departureMinute);
      const arrMin = Number(rec.arrivalMinute);
      if (depMin >= endMin || arrMin <= startMin) continue;
      let acId = rec.aircraftId;
      let acTypeId = rec.aircraftTypeId;
      if (acId === undefined || acTypeId === undefined) {
        if (!fallbackFleetByAirline) {
          fallbackFleetByAirline = new Map<string, AircraftState>();
          for (const ac of Object.values(state.fleet)) {
            if (!fallbackFleetByAirline.has(ac.ownerAirlineId)) {
              fallbackFleetByAirline.set(ac.ownerAirlineId, ac);
            }
          }
        }
        const fb = (acId ? state.fleet[acId] : undefined) ?? fallbackFleetByAirline.get(rec.airlineId);
        if (!fb) continue;
        acId = acId ?? fb.id;
        acTypeId = acTypeId ?? fb.typeId;
      }
      const loadFactorBps =
        rec.offeredSeats <= 0
          ? null
          : Number(
              divRoundHalfAwayFromZero(
                BigInt(rec.boardedPassengers) * 10_000n,
                BigInt(rec.offeredSeats),
              ),
            );
      flights.push({
        occurrenceId: rec.occurrenceId,
        serviceId: rec.serviceId,
        operatingAirlineId: rec.airlineId,
        originId: rec.originId,
        destinationId: rec.destinationId,
        departureMinute: depMin,
        arrivalMinute: arrMin,
        aircraftTypeId: acTypeId,
        aircraftId: acId,
        capacity: rec.offeredSeats,
        boardedPassengers: rec.boardedPassengers,
        loadFactorBps,
      });
    }
    flights.sort((a, b) =>
      a.departureMinute !== b.departureMinute
        ? a.departureMinute - b.departureMinute
        : compareCodepoint(a.occurrenceId, b.occurrenceId),
    );
  }

  return {
    weekIndex,
    weekStartMinute: startMin,
    weekEndMinute: endMin,
    flights,
  };
}

function handleAccountingCloseEvent(params: {
  readonly state: WorldState;
  readonly event: QueuedSimulationEvent;
  readonly catalog: CatalogIndex;
  readonly economicConfig: SimulationEconomicConfig;
  readonly aiPlanningHook?: AiPlanningHook;
  readonly pruneCompletedBookings?: boolean;
  readonly captureServiceTraffic?: boolean;
  readonly captureLastWeekReplay?: boolean;
  readonly realtimeCadence?: boolean;
  readonly profiler?: SimulationProfiler;
  readonly pushEvent: (
    kind: QueuedEventKind,
    id: EventId,
    simMinute: SimMinute,
    priority: EventPriorityCode,
    payload: Readonly<Record<string, unknown>>,
  ) => void;
}): {
  readonly state: WorldState;
  readonly ledgerEntries: readonly SimulationLedgerEntry[];
  readonly weekReport: WeekReport;
  readonly serviceTrafficReport?: WeekServiceTrafficReport;
  readonly completedWeekReplay?: CompletedWeekReplaySnapshot;
  readonly pruned: boolean;
} {
  const {
    state,
    event,
    catalog,
    economicConfig,
    aiPlanningHook,
    pruneCompletedBookings,
    captureServiceTraffic,
    captureLastWeekReplay,
    realtimeCadence,
    profiler,
    pushEvent,
  } = params;
  const stopCloseTimer = profiler?.startStage('accountingClose');
  const closeMinuteNum = Number(event.simMinute);
  if (closeMinuteNum <= 0 || closeMinuteNum % MINUTES_PER_WEEK !== 0) {
    throw new RangeError(
      `accounting_close must fire at a positive UTC week boundary, received ${String(event.simMinute)}`,
    );
  }

  const closingWeekIndex = closeMinuteNum / MINUTES_PER_WEEK - 1;
  const weekStartMinute = asSimMinute(closingWeekIndex * MINUTES_PER_WEEK);
  const weekEndMinute = event.simMinute;

  const settledSet = new Set(state.settledIds);
  const addedSettledIds: string[] = [];
  const ledgerEntries: SimulationLedgerEntry[] = [];
  const nextAirlines: Record<string, AirlineState> = { ...state.airlines };
  const nextFleet: Record<string, AircraftState> = { ...state.fleet };

  const overheadByAirlineCents: Record<string, bigint> = {};
  const depreciationByAirlineCents: Record<string, bigint> = {};

  const sortedAirlineIds = Object.keys(state.airlines).sort(compareCodepoint);
  const sortedFleetIds = Object.keys(state.fleet).sort(compareCodepoint);
  const fleetIdsByAirline = new Map<string, string[]>();
  for (const rawAcId of sortedFleetIds) {
    const ac = nextFleet[rawAcId];
    if (!ac || ac.lifecycle === 'sold') continue;
    let list = fleetIdsByAirline.get(ac.ownerAirlineId);
    if (!list) {
      list = [];
      fleetIdsByAirline.set(ac.ownerAirlineId, list);
    }
    list.push(rawAcId);
  }

  for (const rawAirlineId of sortedAirlineIds) {
    const airline = nextAirlines[rawAirlineId];
    if (!airline) continue;
    let balances = airline.ledger;

    // 1. Weekly fixed overhead (Base #1 = weeklyOverheadCents; each additional base adds extraBaseWeeklyOverheadCents)
    const airlineWeeklyOverheadCents = computeAirlineWeeklyOverheadCents({
      operatingBaseCount: getAirlineOperatingBaseIds(airline).length,
      baseWeeklyOverheadCents: economicConfig.weeklyOverheadCents,
      extraBaseWeeklyOverheadCents:
        state.settings.extraBaseWeeklyOverheadCents ?? economicConfig.extraBaseWeeklyOverheadCents,
    });
    const overheadSettlementId = `overhead:${airline.id}:w${String(closingWeekIndex)}`;
    const overheadRes = postWeeklyOverhead({
      airlineId: airline.id,
      balances,
      overheadCents: airlineWeeklyOverheadCents,
      settlementId: overheadSettlementId,
      settledIds: settledSet,
    });
    if (!overheadRes.skippedDuplicate) {
      balances = overheadRes.balances;
      ledgerEntries.push(...overheadRes.entries);
      settledSet.add(overheadSettlementId);
      addedSettledIds.push(overheadSettlementId);
      overheadByAirlineCents[rawAirlineId] = airlineWeeklyOverheadCents;
    } else {
      overheadByAirlineCents[rawAirlineId] = 0n;
    }

    // 2. Straight-line weekly depreciation & deterministic aircraft age progression
    let airlineDeprTotal = 0n;
    const ownedFleetIds = fleetIdsByAirline.get(airline.id) ?? [];
    for (const rawAcId of ownedFleetIds) {
      const ac = nextFleet[rawAcId];
      if (!ac || ac.lifecycle === 'sold') {
        continue;
      }
      if (Number(ac.purchasedAtMinute) >= closeMinuteNum) {
        continue;
      }

      const deprSettlementId = `depr:${ac.id}:w${String(closingWeekIndex)}`;
      const deprRes = postWeeklyDepreciation({
        airlineId: airline.id,
        balances,
        purchasePriceCents: ac.purchasePriceCents,
        currentAccumulatedDepreciationCents: ac.accumulatedDepreciationCents,
        settlementId: deprSettlementId,
        settledIds: settledSet,
      });

      if (!deprRes.skippedDuplicate) {
        balances = deprRes.balances;
        ledgerEntries.push(...deprRes.entries);
        settledSet.add(deprSettlementId);
        addedSettledIds.push(deprSettlementId);
        airlineDeprTotal += deprRes.depreciationCents;
        nextFleet[rawAcId] = {
          ...ac,
          accumulatedDepreciationCents: deprRes.newAccumulatedDepreciationCents,
          ageWeeks: (ac.ageWeeks ?? 0) + 1,
        };
      }
    }
    depreciationByAirlineCents[rawAirlineId] = airlineDeprTotal;

    // 3. Evaluate distressed negative-cash insolvency
    const insolvency = evaluateInsolvency(balances, economicConfig.permittedFinancingCents);
    let nextStatus: AirlineStatus = 'active';
    if (insolvency.isInsolvent) {
      nextStatus = 'bankrupt';
    } else if (insolvency.isDistressed) {
      nextStatus = 'distressed';
    }

    nextAirlines[rawAirlineId] = {
      ...airline,
      status: nextStatus,
      ledger: balances,
    };
  }

  const closingAccumulator = getOrCreateWeekAccumulator(state, closingWeekIndex);
  const openingWeekIndex = closingWeekIndex + 1;

  const humanBankrupt = Object.values(nextAirlines).some(
    (a) => a.isHuman && a.status === 'bankrupt',
  );

  let closedState: WorldState = {
    ...state,
    airlines: nextAirlines,
    fleet: nextFleet,
    settledIds: [...state.settledIds, ...addedSettledIds],
    weekAccumulator: createEmptyWeekAccumulator(openingWeekIndex),
    ...(humanBankrupt ? { pausedForBankruptcy: true } : {}),
  };

  if (!realtimeCadence && resolveCarrierPositioningMode(closedState.settings) === 'v1') {
    closedState = stepAllAirlinesBrandAndProficiency({
      state: closedState,
      catalog,
      asOfMinute: weekEndMinute,
      waveCount: WAVES_PER_WEEK,
    });
  }

  const weekReport = buildWeekReport({
    state: closedState,
    weekIndex: closingWeekIndex,
    weekStartMinute,
    weekEndMinute,
    accumulator: closingAccumulator,
    overheadByAirlineCents,
    depreciationByAirlineCents,
  });

  const serviceTrafficReport = captureServiceTraffic
    ? extractWeekServiceTrafficReport({
        state: closedState,
        catalog,
        economicConfig,
        weekIndex: closingWeekIndex,
        settledSet,
      })
    : undefined;

  const completedWeekReplay = captureLastWeekReplay
    ? extractCompletedWeekReplaySnapshot({
        state: closedState,
        weekIndex: closingWeekIndex,
        weekStartMinute,
        weekEndMinute,
        settledSet,
      })
    : undefined;
  stopCloseTimer?.();

  let pruned = false;
  const shouldPrune = pruneCompletedBookings ?? Boolean(closedState.settings.pruneCompletedBookings);
  if (shouldPrune) {
    const stopPruneTimer = profiler?.startStage('bookingPruning');
    const pruneRes = pruneSettledCompletedBookingsAndOccurrences(closedState, closeMinuteNum);
    closedState = pruneRes.state;
    pruned = pruneRes.prunedBookingsCount > 0 || pruneRes.prunedOccurrencesCount > 0;
    profiler?.recordCounter?.('prunedBookings', pruneRes.prunedBookingsCount);
    profiler?.recordCounter?.('prunedOccurrences', pruneRes.prunedOccurrencesCount);
    stopPruneTimer?.();
  }

  if (realtimeCadence) {
    // In real-time mode (`ADR 0015 §2.3–§2.5`), stagger AI rival evaluations across `360m`-aligned
    // offsets inside `openingWeekIndex` (`<= 1` rival per tick) and schedule the opening `360m` wave.
    const staggered = computeStaggeredRivalEvalScheduleForWeek(closedState, openingWeekIndex);
    for (const item of staggered) {
      pushEvent(
        'ai_planning',
        asEventId(`ai-plan:w${String(openingWeekIndex)}:${item.airlineId}`),
        item.evalMinute,
        EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING,
        { weekIndex: openingWeekIndex, airlineId: item.airlineId },
      );
    }

    if (closedState.cohortGenerationWatermarkMinute <= weekEndMinute) {
      pushEvent(
        'demand_refresh',
        asEventId(`demand:rt:${String(weekEndMinute)}`),
        weekEndMinute,
        EVENT_PRIORITY.DEMAND_AND_BOOKING,
        { bookingEpochMinute: weekEndMinute, epochDurationMinutes: BOOKING_WAVE_MINUTES },
      );
    }
    pushEvent(
      'accounting_close',
      asEventId(`close:w${String(openingWeekIndex)}`),
      asSimMinute(closeMinuteNum + MINUTES_PER_WEEK),
      EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING,
      { weekIndex: openingWeekIndex },
    );
  } else {
    // Optional M3 AI planning hook at priority 30 right after weekly accounting close.
    // Evaluates against the committed post-close snapshot and enqueues accepted AI batches
    // for priority 40 revalidation at the same UTC week boundary.
    if (aiPlanningHook && !humanBankrupt) {
      const stopAiTimer = profiler?.startStage('aiPlanning');
      const rawOutput = aiPlanningHook({
        state: closedState,
        catalog,
        weekIndex: closingWeekIndex,
        weekReport,
      });
      stopAiTimer?.();
      const isHookOutput = (
        val: readonly CommandBatch[] | AiPlanningHookOutput,
      ): val is AiPlanningHookOutput => 'commandBatches' in val;
      const aiBatches: readonly CommandBatch[] = isHookOutput(rawOutput)
        ? rawOutput.commandBatches
        : rawOutput;
      const aiDecisionLogs = isHookOutput(rawOutput) ? rawOutput.decisionLogs : undefined;

      for (const batch of aiBatches) {
        const frozenAtVersion =
          batch.commands[0]?.expectedVersion ?? closedState.currentVersion;
        pushEvent(
          'command_batch',
          asEventId(`ai-cmd-batch:${batch.id}:w${String(openingWeekIndex)}`),
          weekEndMinute,
          EVENT_PRIORITY.QUEUED_COMMAND_BATCHES,
          { batch, frozenAtVersion },
        );
      }

      if (aiDecisionLogs !== undefined) {
        closedState = {
          ...closedState,
          operationalMeta: {
            ...(closedState.operationalMeta ?? {}),
            lastAiDecisionLogs: aiDecisionLogs,
          },
        };
      }
    }

    // Schedule opening week's demand refresh (priority 60) and closing accounting_close (priority 30 next week).
    pushEvent(
      'demand_refresh',
      asEventId(`demand:w${String(openingWeekIndex)}`),
      weekEndMinute,
      EVENT_PRIORITY.DEMAND_AND_BOOKING,
      { bookingEpochMinute: weekEndMinute },
    );
    pushEvent(
      'accounting_close',
      asEventId(`close:w${String(openingWeekIndex)}`),
      asSimMinute(closeMinuteNum + MINUTES_PER_WEEK),
      EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING,
      { weekIndex: openingWeekIndex },
    );
  }

  return {
    state: closedState,
    ledgerEntries,
    weekReport,
    ...(serviceTrafficReport ? { serviceTrafficReport } : {}),
    ...(completedWeekReplay ? { completedWeekReplay } : {}),
    pruned,
  };
}

/**
 * Advances a WorldState deterministically through its min-heap event queue up to
 * (targetMinute, targetPhase) or maxEvents, enforcing ARCHITECTURE.md §8 priority 10..70
 * ordering, monotonic enqueue guards, and exact chunk-size invariance.
 */
export function advanceTo(params: AdvanceToParams): AdvanceToResult {
  const {
    catalog,
    targetMinute,
    maxEvents,
    commandBatches,
    nestedLogitParams,
    aiPlanningHook,
    allowTransfers,
    pruneCompletedBookings,
    coalesceEpochManifests,
    parallelExecutor,
    useItineraryPoolCache,
    minOdWeeklyDemandThreshold,
    captureServiceTraffic,
    captureLastWeekReplay,
    profiler,
  } = params;
  const targetPhase = params.targetPhase ?? EVENT_PRIORITY.DEPARTURES;
  const economicConfig = getEffectiveEconomicConfig(params.economicConfig);

  if (maxEvents !== undefined && (!Number.isSafeInteger(maxEvents) || maxEvents < 0)) {
    throw new RangeError(`maxEvents must be a nonnegative safe integer, received ${String(maxEvents)}`);
  }

  let workingState = params.state;
  const isRealtimeWorld = resolveWorldClockMode(workingState.settings) === 'realtime';
  const realtimeCadence =
    params.useRealtimeCadence ??
    (isRealtimeWorld &&
      (Number(workingState.cohortGenerationWatermarkMinute) % MINUTES_PER_WEEK !== 0 ||
        workingState.eventQueue.some(
          (e) =>
            e.id.startsWith('demand:rt:') ||
            e.id.startsWith('ai-plan:w') ||
            e.kind === 'tail_transition',
        )));

  // Guard: target cannot move backward behind current clock cursor.
  const targetPos: ClockPosition = { simMinute: targetMinute, phase: targetPhase };
  if (compareClockPositions(targetPos, workingState.clock) < 0) {
    throw new RangeError(
      `Cannot advance backward to (${String(targetMinute)}, ${String(targetPhase)}) from (${String(workingState.clock.simMinute)}, ${String(workingState.clock.phase)})`,
    );
  }

  // Enqueue any submitted command batches at (current clock minute, priority 40).
  if (commandBatches && commandBatches.length > 0) {
    for (const batch of commandBatches) {
      workingState = enqueueCommandBatch({
        state: workingState,
        batch,
        atMinute: workingState.clock.simMinute,
      });
    }
  }

  let seqCounter = getCurrentSequenceHighWater(workingState);
  const heap = new EventMinHeap<QueuedSimulationEvent>(workingState.eventQueue);
  const queuedEventIds = new Set<string>(workingState.eventQueue.map((e) => e.id));

  const pushEvent = (
    kind: QueuedEventKind,
    id: EventId,
    simMinute: SimMinute,
    priority: EventPriorityCode,
    payload: Readonly<Record<string, unknown>>,
  ): void => {
    if (queuedEventIds.has(id)) {
      return;
    }
    assertValidEventEnqueue(workingState.clock, { id, simMinute, priority });
    seqCounter += 1;
    const ev: QueuedSimulationEvent = {
      id,
      kind,
      simMinute,
      priority,
      sequence: seqCounter,
      payload,
    };
    heap.push(ev);
    queuedEventIds.add(id);
  };

  // Deterministic bootstrap of week-boundary / real-time wave events if not yet queued.
  const currentWeekIdx = Math.floor(Number(workingState.clock.simMinute) / MINUTES_PER_WEEK);
  if (realtimeCadence) {
    // Ensure rolling 72h lookahead occurrences & departures exist for any schedules already active at bootstrap.
    const activeAcIds = Object.keys(workingState.fleet)
      .sort(compareCodepoint)
      .map((id) => workingState.fleet[id]?.id)
      .filter(
        (id): id is AircraftId =>
          id !== undefined && workingState.fleet[id]?.lifecycle !== 'sold',
      );
    if (activeAcIds.length > 0) {
      const matBoot = materializeAndEnqueueRealtimeDepartures({
        state: workingState,
        aircraftIds: activeAcIds,
        fromMinute: Number(workingState.clock.simMinute),
        horizonMinutes: REALTIME_MATERIALIZATION_HORIZON_MINUTES,
        catalog,
        nextEventSequence: seqCounter,
      });
      workingState = {
        ...workingState,
        occurrences: matBoot.state.occurrences,
      };
      for (const depEv of matBoot.newDepartureEvents) {
        if (
          compareClockPositions(
            { simMinute: depEv.simMinute, phase: depEv.priority },
            workingState.clock,
          ) >= 0
        ) {
          pushEvent(depEv.kind, depEv.id, depEv.simMinute, depEv.priority, depEv.payload);
        }
      }
    }

    const watermarkNum = Number(workingState.cohortGenerationWatermarkMinute);
    const alignedSimWave =
      Math.floor(Number(workingState.clock.simMinute) / BOOKING_WAVE_MINUTES) *
      BOOKING_WAVE_MINUTES;
    let bootWaveNum = Math.max(watermarkNum, alignedSimWave);
    if (
      compareClockPositions(
        { simMinute: asSimMinute(bootWaveNum), phase: EVENT_PRIORITY.DEMAND_AND_BOOKING },
        workingState.clock,
      ) < 0
    ) {
      bootWaveNum += BOOKING_WAVE_MINUTES;
    }
    const bootWaveMin = asSimMinute(bootWaveNum);
    pushEvent(
      'demand_refresh',
      asEventId(`demand:rt:${String(bootWaveNum)}`),
      bootWaveMin,
      EVENT_PRIORITY.DEMAND_AND_BOOKING,
      { bookingEpochMinute: bootWaveMin, epochDurationMinutes: BOOKING_WAVE_MINUTES },
    );

    const staggered = computeStaggeredRivalEvalScheduleForWeek(workingState, currentWeekIdx);
    for (const item of staggered) {
      if (
        compareClockPositions(
          {
            simMinute: item.evalMinute,
            phase: EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING,
          },
          workingState.clock,
        ) > 0 ||
        (item.evalMinute === workingState.clock.simMinute &&
          workingState.clock.phase < EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING)
      ) {
        pushEvent(
          'ai_planning',
          asEventId(`ai-plan:w${String(currentWeekIdx)}:${item.airlineId}`),
          item.evalMinute,
          EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING,
          { weekIndex: currentWeekIdx, airlineId: item.airlineId },
        );
      }
    }
  } else {
    const currentEpochMinute = asSimMinute(currentWeekIdx * MINUTES_PER_WEEK);
    const demandEventId = asEventId(`demand:w${String(currentWeekIdx)}`);
    if (
      workingState.cohortGenerationWatermarkMinute <= currentEpochMinute &&
      compareClockPositions(
        { simMinute: currentEpochMinute, phase: EVENT_PRIORITY.DEMAND_AND_BOOKING },
        workingState.clock,
      ) >= 0
    ) {
      pushEvent(
        'demand_refresh',
        demandEventId,
        currentEpochMinute,
        EVENT_PRIORITY.DEMAND_AND_BOOKING,
        { bookingEpochMinute: currentEpochMinute },
      );
    }
  }

  const nextCloseMinute = asSimMinute((currentWeekIdx + 1) * MINUTES_PER_WEEK);
  const closeEventId = asEventId(`close:w${String(currentWeekIdx)}`);
  if (
    compareClockPositions(
      { simMinute: nextCloseMinute, phase: EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING },
      workingState.clock,
    ) > 0
  ) {
    pushEvent(
      'accounting_close',
      closeEventId,
      nextCloseMinute,
      EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING,
      { weekIndex: currentWeekIdx },
    );
  }

  const ledgerEntries: SimulationLedgerEntry[] = [];
  const weekReports: WeekReport[] = [];
  const weeklyServiceTraffic: WeekServiceTrafficReport[] = [];
  let lastCompletedWeekReplay: CompletedWeekReplaySnapshot | null = null;
  const batchOutcomes: CommandBatchStepOutcome[] = [];
  const bookingSummaries: EpochBookingSummary[] = [];
  const executedEvents: ExecutedEventRecord[] = [];
  let eventsProcessed = 0;
  let stoppedByMaxEvents = false;
  let stoppedByBankruptcy = Boolean(workingState.pausedForBankruptcy);

  // Private mutable working copies for O(1) departure/arrival updates and settledId tracking
  // (never mutates caller `params.state`; exact canonical bookingId order preserved per occurrence).
  let workingAirlines: Record<string, AirlineState> = { ...workingState.airlines };
  let workingFleet: Record<string, AircraftState> = { ...workingState.fleet };
  let workingAccumulator: MutableWeeklyAccumulator | undefined = workingState.weekAccumulator
    ? toMutableWeeklyAccumulator(workingState.weekAccumulator, workingState.weekAccumulator.weekIndex)
    : undefined;
  let flightStateDirty = false;

  const getWorkingAccumulator = (weekIndex: number): MutableWeeklyAccumulator => {
    if (!workingAccumulator || workingAccumulator.weekIndex !== weekIndex) {
      workingAccumulator = { weekIndex, byAirline: {} };
    }
    return workingAccumulator;
  };

  const isV1Positioning = resolveCarrierPositioningMode(workingState.settings) === 'v1';
  const trackRollingSettled = isRealtimeWorld || isV1Positioning;
  let baseRollingSettledLegs: readonly RollingSettledLegRecord[] | undefined = trackRollingSettled
    ? workingState.rollingSettledLegs
    : undefined;
  const appendedRollingSettledLegs: RollingSettledLegRecord[] | undefined = trackRollingSettled
    ? []
    : undefined;

  const commitRollingSettledLegs = (
    cutoffMinute: number,
  ): readonly RollingSettledLegRecord[] | undefined => {
    if (!trackRollingSettled || appendedRollingSettledLegs === undefined) {
      return undefined;
    }
    const nextRolling = sliceAndAppendRollingSettledLegs({
      baseLegs: baseRollingSettledLegs,
      appendedLegs: appendedRollingSettledLegs,
      cutoffMinute,
    });
    baseRollingSettledLegs = nextRolling;
    appendedRollingSettledLegs.length = 0;
    return nextRolling;
  };

  const flushWorkingFlightState = (): void => {
    if (!flightStateDirty) {
      return;
    }
    const nextRolling = trackRollingSettled
      ? commitRollingSettledLegs(Number(workingState.clock.simMinute) - MINUTES_PER_WEEK)
      : undefined;
    const restWorking = { ...workingState };
    Reflect.deleteProperty(restWorking, 'rollingSettledLegs');
    workingState = {
      ...restWorking,
      airlines: { ...workingAirlines },
      fleet: { ...workingFleet },
      ...(workingAccumulator !== undefined
        ? { weekAccumulator: freezeMutableWeeklyAccumulator(workingAccumulator) }
        : {}),
      ...(nextRolling !== undefined ? { rollingSettledLegs: nextRolling } : {}),
    };
    flightStateDirty = false;
  };

  const reloadWorkingFlightState = (): void => {
    workingAirlines = { ...workingState.airlines };
    workingFleet = { ...workingState.fleet };
    workingAccumulator = workingState.weekAccumulator
      ? toMutableWeeklyAccumulator(workingState.weekAccumulator, workingState.weekAccumulator.weekIndex)
      : undefined;
    flightStateDirty = false;
  };

  let workingBookings: Record<string, BookingManifestState> = { ...workingState.bookings };
  const bookingsByOccurrence = new Map<OccurrenceId, string[]>();
  const indexBookings = (manifests: Iterable<BookingManifestState>): void => {
    const touchedOccs = new Set<OccurrenceId>();
    for (const manifest of manifests) {
      // Completed bookings never transition on future departures or arrivals.
      if (manifest.status === 'completed') {
        continue;
      }
      for (const occId of manifest.itinerary.legOccurrenceIds) {
        let list = bookingsByOccurrence.get(occId);
        if (!list) {
          list = [];
          bookingsByOccurrence.set(occId, list);
        }
        list.push(manifest.id);
        touchedOccs.add(occId);
      }
    }
    for (const occId of touchedOccs) {
      const list = bookingsByOccurrence.get(occId);
      if (list && list.length > 1) {
        list.sort(compareCodepoint);
      }
    }
  };
  indexBookings(Object.values(workingBookings));

  const workingSettledIds: string[] = [...workingState.settledIds];
  const workingSettledSet = new Set<string>(workingSettledIds);
  const syncSettledFromState = (nextSettled: readonly string[]): void => {
    for (let i = workingSettledIds.length; i < nextSettled.length; i += 1) {
      const sid = nextSettled[i];
      if (sid !== undefined && !workingSettledSet.has(sid)) {
        workingSettledIds.push(sid);
        workingSettledSet.add(sid);
      }
    }
  };

  while (!heap.isEmpty()) {
    if (workingState.pausedForBankruptcy) {
      stoppedByBankruptcy = true;
      break;
    }

    const peeked = heap.peek();
    if (!peeked) break;

    if (
      compareClockPositions(
        { simMinute: peeked.simMinute, phase: peeked.priority },
        targetPos,
      ) > 0
    ) {
      break;
    }

    if (maxEvents !== undefined && eventsProcessed >= maxEvents) {
      stoppedByMaxEvents = true;
      break;
    }

    const ev = heap.pop();
    if (!ev) break;
    queuedEventIds.delete(ev.id);

    // Advance authoritative clock cursor to the popped event before running its handler.
    workingState = {
      ...workingState,
      clock: {
        simMinute: ev.simMinute,
        phase: ev.priority,
        sequence: ev.sequence,
      },
      eventSequenceCounter: seqCounter,
    };

    switch (ev.kind) {
      case 'departure': {
        const stopTimer = profiler?.startStage('flightDeparturesAndArrivals');
        handleDepartureEvent({
          state: workingState,
          event: ev,
          workingFleet,
          workingBookings,
          bookingsByOccurrence,
          pushEvent,
        });
        flightStateDirty = true;
        stopTimer?.();
        break;
      }

      case 'arrival': {
        const stopTimer = profiler?.startStage('flightDeparturesAndArrivals');
        const entries = handleArrivalEvent({
          state: workingState,
          event: ev,
          catalog,
          economicConfig,
          workingAirlines,
          workingFleet,
          getWorkingAccumulator,
          workingBookings,
          bookingsByOccurrence,
          workingSettledIds,
          workingSettledSet,
          ...(appendedRollingSettledLegs
            ? { workingRollingSettledLegs: appendedRollingSettledLegs }
            : {}),
          pushEvent,
        });
        flightStateDirty = true;
        ledgerEntries.push(...entries);
        stopTimer?.();
        break;
      }

      case 'tail_transition': {
        const stopTimer = profiler?.startStage('lifecycleAndCommands');
        flushWorkingFlightState();
        const aircraftId = ev.payload.aircraftId as AircraftId | undefined;
        if (!aircraftId) {
          throw new RangeError(`tail_transition event "${ev.id}" missing aircraftId`);
        }
        const syncedState: WorldState = {
          ...workingState,
          bookings: workingBookings,
          settledIds: workingSettledIds,
          eventQueue: heap.toSortedArray(),
          eventSequenceCounter: seqCounter,
        };
        const transRes = executePendingTailTransitionAtGround({
          state: syncedState,
          aircraftId,
          atMinute: ev.simMinute,
          catalog,
          nextEventSequence: seqCounter,
        });
        workingState = transRes.state;
        if (transRes.nextEventSequence > seqCounter) {
          seqCounter = transRes.nextEventSequence;
        }
        reloadWorkingFlightState();
        syncSettledFromState(workingState.settledIds);
        if (workingState.bookings !== syncedState.bookings) {
          workingBookings = { ...workingState.bookings };
          bookingsByOccurrence.clear();
          indexBookings(Object.values(workingBookings));
        }
        ledgerEntries.push(...transRes.ledgerEntries);

        const rebuiltHeap = new EventMinHeap<QueuedSimulationEvent>(workingState.eventQueue);
        while (!heap.isEmpty()) {
          heap.pop();
        }
        queuedEventIds.clear();
        for (const qEv of rebuiltHeap.toSortedArray()) {
          heap.push(qEv);
          queuedEventIds.add(qEv.id);
        }
        stopTimer?.();
        break;
      }

      case 'revision_activation': {
        const stopTimer = profiler?.startStage('lifecycleAndCommands');
        flushWorkingFlightState();
        workingState = activateDueScheduleRevisions(workingState, ev.simMinute);
        stopTimer?.();
        break;
      }

      case 'service_discontinuation': {
        const stopTimer = profiler?.startStage('lifecycleAndCommands');
        flushWorkingFlightState();
        workingState = handleServiceDiscontinuationEvent(workingState, ev);
        stopTimer?.();
        break;
      }

      case 'aircraft_retirement': {
        const stopTimer = profiler?.startStage('lifecycleAndCommands');
        flushWorkingFlightState();
        // Sync queue, bookings, and settledIds before calling executeAircraftRetirementEvent.
        const syncedState: WorldState = {
          ...workingState,
          bookings: workingBookings,
          settledIds: workingSettledIds,
          eventQueue: heap.toSortedArray(),
        };
        const res = handleAircraftRetirementEvent({
          state: syncedState,
          event: ev,
        });
        workingState = res.state;
        reloadWorkingFlightState();
        syncSettledFromState(workingState.settledIds);
        ledgerEntries.push(...res.ledgerEntries);
        stopTimer?.();
        break;
      }

      case 'accounting_close': {
        flushWorkingFlightState();
        const syncedState: WorldState = {
          ...workingState,
          bookings: workingBookings,
          settledIds: workingSettledIds,
          eventQueue: heap.toSortedArray(),
        };
        const res = handleAccountingCloseEvent({
          state: syncedState,
          event: ev,
          catalog,
          economicConfig,
          ...(aiPlanningHook ? { aiPlanningHook } : {}),
          ...(pruneCompletedBookings !== undefined ? { pruneCompletedBookings } : {}),
          ...(captureServiceTraffic !== undefined ? { captureServiceTraffic } : {}),
          ...(captureLastWeekReplay !== undefined ? { captureLastWeekReplay } : {}),
          realtimeCadence,
          ...(profiler ? { profiler } : {}),
          pushEvent,
        });
        workingState = res.state;
        if (trackRollingSettled) {
          const nextRolling = commitRollingSettledLegs(Number(ev.simMinute) - MINUTES_PER_WEEK);
          const restClosed = { ...workingState };
          Reflect.deleteProperty(restClosed, 'rollingSettledLegs');
          workingState =
            nextRolling !== undefined
              ? { ...restClosed, rollingSettledLegs: nextRolling }
              : restClosed;
        }
        reloadWorkingFlightState();
        if (res.pruned) {
          workingBookings = { ...workingState.bookings };
          bookingsByOccurrence.clear();
          indexBookings(Object.values(workingBookings));
          workingSettledIds.length = 0;
          workingSettledSet.clear();
          for (const sid of workingState.settledIds) {
            workingSettledIds.push(sid);
            workingSettledSet.add(sid);
          }
        } else {
          syncSettledFromState(workingState.settledIds);
        }
        ledgerEntries.push(...res.ledgerEntries);
        weekReports.push(res.weekReport);
        if (res.serviceTrafficReport) {
          weeklyServiceTraffic.push(res.serviceTrafficReport);
        }
        if (res.completedWeekReplay) {
          lastCompletedWeekReplay = res.completedWeekReplay;
        }
        if (workingState.pausedForBankruptcy) {
          stoppedByBankruptcy = true;
        }
        break;
      }

      case 'ai_planning': {
        if (aiPlanningHook && !workingState.pausedForBankruptcy) {
          flushWorkingFlightState();
          const stopAiTimer = profiler?.startStage('aiPlanning');
          const rivalAirlineId =
            typeof ev.payload.airlineId === 'string'
              ? (ev.payload.airlineId as AirlineId)
              : undefined;
          const planWeekIdx =
            typeof ev.payload.weekIndex === 'number'
              ? ev.payload.weekIndex
              : Math.floor(Number(ev.simMinute) / MINUTES_PER_WEEK);
          const syncedState: WorldState = {
            ...workingState,
            bookings: workingBookings,
            settledIds: workingSettledIds,
            eventQueue: heap.toSortedArray(),
          };
          const fallbackReport =
            weekReports[weekReports.length - 1] ??
            buildWeekReport({
              state: syncedState,
              weekIndex: planWeekIdx,
              weekStartMinute: asSimMinute(planWeekIdx * MINUTES_PER_WEEK),
              weekEndMinute: ev.simMinute,
              accumulator: getOrCreateWeekAccumulator(syncedState, planWeekIdx),
              overheadByAirlineCents: {},
              depreciationByAirlineCents: {},
            });
          const rawOutput = aiPlanningHook({
            state: syncedState,
            catalog,
            weekIndex: planWeekIdx,
            weekReport: fallbackReport,
            ...(rivalAirlineId ? { targetAirlineIds: [rivalAirlineId] } : {}),
          });
          stopAiTimer?.();
          const isHookOutput = (
            val: readonly CommandBatch[] | AiPlanningHookOutput,
          ): val is AiPlanningHookOutput => 'commandBatches' in val;
          const aiBatches: readonly CommandBatch[] = isHookOutput(rawOutput)
            ? rawOutput.commandBatches
            : rawOutput;
          const aiDecisionLogs = isHookOutput(rawOutput) ? rawOutput.decisionLogs : undefined;

          for (const batch of aiBatches) {
            const frozenAtVersion =
              batch.commands[0]?.expectedVersion ?? syncedState.currentVersion;
            pushEvent(
              'command_batch',
              asEventId(`ai-cmd-batch:${batch.id}:m${String(ev.simMinute)}`),
              ev.simMinute,
              EVENT_PRIORITY.QUEUED_COMMAND_BATCHES,
              { batch, frozenAtVersion },
            );
          }

          if (aiDecisionLogs !== undefined) {
            workingState = {
              ...workingState,
              operationalMeta: {
                ...(workingState.operationalMeta ?? {}),
                lastAiDecisionLogs: aiDecisionLogs,
              },
            };
          }
        }
        break;
      }

      case 'command_batch': {
        const stopBatchTimer = profiler?.startStage('lifecycleAndCommands');
        flushWorkingFlightState();
        const batch = ev.payload.batch as CommandBatch | undefined;
        if (!batch) {
          throw new RangeError(`command_batch event "${ev.id}" missing batch payload`);
        }
        const frozenAtVersion =
          typeof ev.payload.frozenAtVersion === 'number'
            ? ev.payload.frozenAtVersion
            : workingState.currentVersion;
        const outerVersion = workingState.currentVersion;
        const preFleetSnapshot = workingState.fleet;
        const stateForBatch: WorldState = {
          ...workingState,
          bookings: workingBookings,
          settledIds: workingSettledIds,
          currentVersion: frozenAtVersion,
          eventQueue: heap.toSortedArray(),
          eventSequenceCounter: seqCounter,
        };
        const batchRes = realtimeCadence
          ? applyRealtimeCommandBatch({
              state: stateForBatch,
              batch,
              catalog,
            })
          : applyCommandBatch({
              state: stateForBatch,
              batch,
              catalog,
              nextBoundaryMinute: ev.simMinute,
              materializeOccurrences: true,
            });

        const batchCommandIds = batch.commands.map((c) => c.id);

        if (!batchRes.ok) {
          // Atomic rollback: workingState (cash, fleet, schedules, queue, RNG) remains unchanged.
          batchOutcomes.push({
            batchId: batch.id,
            commandIds: batchCommandIds,
            simMinute: ev.simMinute,
            ok: false,
            error: batchRes.error,
            ...(batchRes.failedCommandId !== undefined
              ? { failedCommandId: batchRes.failedCommandId }
              : {}),
          });
        } else {
          // Validate monotonic enqueue invariant on all newly staged events & rebuild heap from committed state.
          for (const staged of batchRes.stagedEvents) {
            assertValidEventEnqueue(workingState.clock, staged);
            if (staged.sequence > seqCounter) {
              seqCounter = staged.sequence;
            }
          }

          let committedState: WorldState = {
            ...batchRes.state,
            currentVersion: outerVersion,
          };

          // Record disposal gain/loss from any immediate SellAircraft command in opening week's accumulator
          // so operational CASK stays strictly isolated from one-off disposal gains/losses.
          const openingWeekIdx = resolveAccountingWeekIndex(ev.simMinute, ev.priority);
          let acc = getOrCreateWeekAccumulator(committedState, openingWeekIdx);
          let accTouched = false;
          for (const [acId, preAc] of Object.entries(preFleetSnapshot)) {
            const postAc = committedState.fleet[acId];
            if (preAc.lifecycle !== 'sold' && postAc?.lifecycle === 'sold') {
              const ageMinutes = Math.max(0, Number(ev.simMinute) - Number(preAc.purchasedAtMinute));
              const proceeds = computeAircraftSaleProceedsCents(preAc.purchasePriceCents, ageMinutes);
              const bookValue = preAc.purchasePriceCents - preAc.accumulatedDepreciationCents;
              const gainOrLoss = proceeds - bookValue;
              acc = updateAirlineWeekBucket(acc, preAc.ownerAirlineId, (prev) => ({
                ...prev,
                disposalGainOrLossCents: prev.disposalGainOrLossCents + gainOrLoss,
              }));
              accTouched = true;
            }
          }
          if (accTouched) {
            committedState = {
              ...committedState,
              weekAccumulator: acc,
            };
          }

          workingState = committedState;
          reloadWorkingFlightState();
          syncSettledFromState(workingState.settledIds);
          if (workingState.bookings !== stateForBatch.bookings) {
            workingBookings = { ...workingState.bookings };
            bookingsByOccurrence.clear();
            indexBookings(Object.values(workingBookings));
          }
          ledgerEntries.push(...batchRes.ledgerEntries);

          // Synchronize heap with any added/superseded events from applyCommandBatch.
          const rebuilt = new EventMinHeap<QueuedSimulationEvent>(workingState.eventQueue);
          while (!heap.isEmpty()) {
            heap.pop();
          }
          queuedEventIds.clear();
          for (const qEv of rebuilt.toSortedArray()) {
            heap.push(qEv);
            queuedEventIds.add(qEv.id);
          }

          batchOutcomes.push({
            batchId: batch.id,
            commandIds: batchCommandIds,
            simMinute: ev.simMinute,
            ok: true,
            resolvedAircraftRefs: batchRes.resolvedAircraftRefs,
          });
        }
        stopBatchTimer?.();
        break;
      }

      case 'demand_refresh': {
        flushWorkingFlightState();
        const bookingEpochMinute = ev.simMinute;
        const epochDurationMinutes =
          typeof ev.payload.epochDurationMinutes === 'number'
            ? ev.payload.epochDurationMinutes
            : realtimeCadence
              ? BOOKING_WAVE_MINUTES
              : MINUTES_PER_WEEK;
        if (
          realtimeCadence &&
          Number(bookingEpochMinute) > 0 &&
          resolveCarrierPositioningMode(workingState.settings) === 'v1'
        ) {
          workingState = stepAllAirlinesBrandAndProficiency({
            state: workingState,
            catalog,
            asOfMinute: bookingEpochMinute,
            waveCount: Math.max(1, Math.floor(epochDurationMinutes / BOOKING_WAVE_MINUTES)),
          });
          reloadWorkingFlightState();
        }
        const allocRes = allocateBookingEpoch({
          state: {
            ...workingState,
            bookings: workingBookings,
            settledIds: workingSettledIds,
          },
          catalog,
          bookingEpochMinute,
          epochDurationMinutes,
          ...(nestedLogitParams ? { nestedLogitParams } : {}),
          ...(allowTransfers !== undefined ? { allowTransfers } : {}),
          ...(coalesceEpochManifests !== undefined ? { coalesceEpochManifests } : {}),
          ...(parallelExecutor ? { parallelExecutor } : {}),
          ...(useItineraryPoolCache !== undefined ? { useItineraryPoolCache } : {}),
          ...(minOdWeeklyDemandThreshold !== undefined ? { minOdWeeklyDemandThreshold } : {}),
          ...(profiler ? { profiler } : {}),
        });
        workingState = allocRes.state;
        reloadWorkingFlightState();
        for (const newBkg of allocRes.newBookings) {
          workingBookings[newBkg.id] = newBkg;
        }
        indexBookings(allocRes.newBookings);
        bookingSummaries.push(allocRes.summary);

        const departureHorizonEnd =
          Number(bookingEpochMinute) +
          (epochDurationMinutes < MINUTES_PER_WEEK
            ? REALTIME_MATERIALIZATION_HORIZON_MINUTES
            : MINUTES_PER_WEEK);
        const horizonOccurrences = Object.values(workingState.occurrences)
          .filter((occ) => {
            if (
              occ.departureMinute < bookingEpochMinute ||
              occ.departureMinute >= departureHorizonEnd ||
              workingSettledSet.has(`leg-settle:${occ.id}`)
            ) {
              return false;
            }
            const ac = workingState.fleet[occ.aircraftId];
            return ac?.inFlightOccurrenceId !== occ.id;
          })
          .sort((a, b) =>
            a.departureMinute !== b.departureMinute
              ? a.departureMinute - b.departureMinute
              : compareCodepoint(a.id, b.id),
          );

        for (const occ of horizonOccurrences) {
          pushEvent(
            'departure',
            asEventId(`dep:${occ.id}`),
            occ.departureMinute,
            EVENT_PRIORITY.DEPARTURES,
            { occurrenceId: occ.id },
          );
        }

        if (realtimeCadence && epochDurationMinutes === BOOKING_WAVE_MINUTES) {
          const shouldPruneOnWave =
            Number(bookingEpochMinute) > 0 &&
            (pruneCompletedBookings ?? workingState.settings.pruneCompletedBookings ?? true);
          if (shouldPruneOnWave) {
            const stopPruneTimer = profiler?.startStage('bookingPruning');
            const pruneRes = pruneSettledCompletedBookingsAndOccurrences(
              {
                ...workingState,
                bookings: workingBookings,
                settledIds: workingSettledIds,
              },
              Number(bookingEpochMinute),
            );
            if (pruneRes.prunedBookingsCount > 0 || pruneRes.prunedOccurrencesCount > 0) {
              workingState = pruneRes.state;
              reloadWorkingFlightState();
              workingBookings = { ...workingState.bookings };
              bookingsByOccurrence.clear();
              indexBookings(Object.values(workingBookings));
              workingSettledIds.length = 0;
              workingSettledSet.clear();
              for (const sid of workingState.settledIds) {
                workingSettledIds.push(sid);
                workingSettledSet.add(sid);
              }
              profiler?.recordCounter?.('prunedBookings', pruneRes.prunedBookingsCount);
              profiler?.recordCounter?.('prunedOccurrences', pruneRes.prunedOccurrencesCount);
            }
            stopPruneTimer?.();
          }

          const nextWaveMin = asSimMinute(Number(bookingEpochMinute) + BOOKING_WAVE_MINUTES);
          pushEvent(
            'demand_refresh',
            asEventId(`demand:rt:${String(nextWaveMin)}`),
            nextWaveMin,
            EVENT_PRIORITY.DEMAND_AND_BOOKING,
            { bookingEpochMinute: nextWaveMin, epochDurationMinutes: BOOKING_WAVE_MINUTES },
          );
        }
        break;
      }
    }

    executedEvents.push({
      id: ev.id,
      kind: ev.kind,
      simMinute: ev.simMinute,
      priority: ev.priority,
      sequence: ev.sequence,
    });
    eventsProcessed += 1;
  }

  // Check if any due events remain at or before targetPos.
  const nextRemaining = heap.peek();
  const moreDueBeforeTarget =
    nextRemaining !== undefined &&
    compareClockPositions(
      { simMinute: nextRemaining.simMinute, phase: nextRemaining.priority },
      targetPos,
    ) <= 0;

  if (moreDueBeforeTarget && maxEvents !== undefined && eventsProcessed >= maxEvents) {
    stoppedByMaxEvents = true;
  }

  const reachedTarget = !moreDueBeforeTarget && !stoppedByMaxEvents && !stoppedByBankruptcy;

  flushWorkingFlightState();

  const finalClock =
    reachedTarget && compareClockPositions(targetPos, workingState.clock) > 0
      ? {
          simMinute: targetMinute,
          phase: targetPhase,
          sequence: workingState.clock.sequence,
        }
      : workingState.clock;

  const prunedRollingLegs: readonly RollingSettledLegRecord[] | undefined = trackRollingSettled
    ? commitRollingSettledLegs(Number(finalClock.simMinute) - MINUTES_PER_WEEK)
    : undefined;
  const workingWithoutRolling = { ...workingState };
  Reflect.deleteProperty(workingWithoutRolling, 'rollingSettledLegs');

  const finalState: WorldState = {
    ...workingWithoutRolling,
    bookings: { ...workingBookings },
    settledIds: [...workingSettledIds],
    clock: finalClock,
    eventSequenceCounter: seqCounter,
    eventQueue: heap.toSortedArray(),
    ...(prunedRollingLegs !== undefined ? { rollingSettledLegs: prunedRollingLegs } : {}),
  };

  return {
    state: finalState,
    ledgerEntries,
    weekReports,
    ...(captureServiceTraffic ? { weeklyServiceTraffic } : {}),
    ...(captureLastWeekReplay ? { lastCompletedWeekReplay } : {}),
    batchOutcomes,
    bookingSummaries,
    executedEvents,
    eventsProcessed,
    reachedTarget,
    stoppedByMaxEvents,
    stoppedByBankruptcy,
  };
}

/**
 * Weekly advancement wrapper around advanceTo (GAME_DESIGN.md §9 & ARCHITECTURE.md §8):
 * rests cleanly after ((W + 1) * 10080, priority 30) so initial world creation at (0, 30)
 * accepts Week 0 commands at (0, 40) and each weekly step closes at ((W + 1) * 10080, 30).
 */
export function advanceWeek(params: AdvanceWeekParams): AdvanceWeekResult {
  const {
    state,
    catalog,
    commandBatches,
    economicConfig,
    nestedLogitParams,
    aiPlanningHook,
    allowTransfers,
    pruneCompletedBookings,
    coalesceEpochManifests,
    parallelExecutor,
    useItineraryPoolCache,
    minOdWeeklyDemandThreshold,
    captureServiceTraffic,
    captureLastWeekReplay,
    profiler,
  } = params;

  const currentMin = Number(state.clock.simMinute);
  if (
    currentMin % MINUTES_PER_WEEK !== 0 ||
    state.clock.phase !== EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING
  ) {
    throw new RangeError(
      `advanceWeek requires clock resting at a weekly close boundary (W*10080, 30), received (${String(state.clock.simMinute)}, ${String(state.clock.phase)})`,
    );
  }

  const targetMinute = asSimMinute(currentMin + MINUTES_PER_WEEK);
  const res = advanceTo({
    state,
    catalog,
    targetMinute,
    targetPhase: EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING,
    ...(commandBatches ? { commandBatches } : {}),
    ...(economicConfig ? { economicConfig } : {}),
    ...(nestedLogitParams ? { nestedLogitParams } : {}),
    ...(aiPlanningHook ? { aiPlanningHook } : {}),
    ...(allowTransfers !== undefined ? { allowTransfers } : {}),
    ...(pruneCompletedBookings !== undefined ? { pruneCompletedBookings } : {}),
    ...(coalesceEpochManifests !== undefined ? { coalesceEpochManifests } : {}),
    ...(parallelExecutor ? { parallelExecutor } : {}),
    ...(useItineraryPoolCache !== undefined ? { useItineraryPoolCache } : {}),
    ...(minOdWeeklyDemandThreshold !== undefined ? { minOdWeeklyDemandThreshold } : {}),
    ...(captureServiceTraffic !== undefined ? { captureServiceTraffic } : {}),
    ...(captureLastWeekReplay !== undefined ? { captureLastWeekReplay } : {}),
    ...(profiler ? { profiler } : {}),
  });

  const lastReport = res.weekReports[res.weekReports.length - 1] ?? null;

  return {
    ...res,
    weekReport: lastReport,
  };
}

export interface AdvanceRealtimeTicksParams {
  readonly state: WorldState;
  readonly catalog: CatalogIndex;
  /** Number of 5-minute operational ticks (`TICK_MINUTES = 5`) to advance (`>= 1`). */
  readonly tickCount?: number;
  readonly commandBatches?: readonly CommandBatch[];
  readonly economicConfig?: Partial<SimulationEconomicConfig>;
  readonly nestedLogitParams?: NestedLogitParams;
  readonly aiPlanningHook?: AiPlanningHook;
  readonly allowTransfers?: boolean;
  readonly pruneCompletedBookings?: boolean;
  readonly coalesceEpochManifests?: boolean;
  readonly parallelExecutor?: ParallelEpochExecutor;
  readonly useItineraryPoolCache?: boolean;
  readonly minOdWeeklyDemandThreshold?: number;
  readonly captureServiceTraffic?: boolean;
  readonly captureLastWeekReplay?: boolean;
  readonly profiler?: SimulationProfiler;
}

export interface AdvanceRealtimeTicksResult extends AdvanceToResult {
  readonly ticksAdvanced: number;
  readonly targetSimMinute: SimMinute;
}

/**
 * Advances a `clockMode: 'realtime'` world across `1..N` deterministic 5-minute operational ticks
 * (`ADR 0015 §2`), executing `360m` (`6h`, 28/week) 4-cabin Nested Logit booking waves, per-leg
 * departure/arrival settlements, post-landing `PendingTailTransition` activations, staggered AI
 * rival planning evaluations, and `10,080m` weekly accounting closes.
 */
export function advanceRealtimeTicks(
  params: AdvanceRealtimeTicksParams,
): AdvanceRealtimeTicksResult {
  const { state, catalog } = params;
  if (resolveWorldClockMode(state.settings) !== 'realtime') {
    throw new RangeError(
      `advanceRealtimeTicks requires a world with clockMode === 'realtime', received '${resolveWorldClockMode(state.settings)}'`,
    );
  }
  const tickCount = params.tickCount ?? 1;
  if (!Number.isSafeInteger(tickCount) || tickCount < 1) {
    throw new RangeError(
      `tickCount must be a positive safe integer (>= 1), received ${String(tickCount)}`,
    );
  }

  const curMin = Number(state.clock.simMinute);
  const alignedBase =
    curMin % TICK_MINUTES === 0 ? curMin : Math.floor(curMin / TICK_MINUTES) * TICK_MINUTES;
  const targetSimMinute = asSimMinute(alignedBase + tickCount * TICK_MINUTES);

  const res = advanceTo({
    state,
    catalog,
    targetMinute: targetSimMinute,
    targetPhase: EVENT_PRIORITY.DEPARTURES,
    useRealtimeCadence: true,
    ...(params.commandBatches ? { commandBatches: params.commandBatches } : {}),
    ...(params.economicConfig ? { economicConfig: params.economicConfig } : {}),
    ...(params.nestedLogitParams ? { nestedLogitParams: params.nestedLogitParams } : {}),
    ...(params.aiPlanningHook ? { aiPlanningHook: params.aiPlanningHook } : {}),
    ...(params.allowTransfers !== undefined ? { allowTransfers: params.allowTransfers } : {}),
    ...(params.pruneCompletedBookings !== undefined
      ? { pruneCompletedBookings: params.pruneCompletedBookings }
      : {}),
    ...(params.coalesceEpochManifests !== undefined
      ? { coalesceEpochManifests: params.coalesceEpochManifests }
      : {}),
    ...(params.parallelExecutor ? { parallelExecutor: params.parallelExecutor } : {}),
    ...(params.useItineraryPoolCache !== undefined
      ? { useItineraryPoolCache: params.useItineraryPoolCache }
      : {}),
    ...(params.minOdWeeklyDemandThreshold !== undefined
      ? { minOdWeeklyDemandThreshold: params.minOdWeeklyDemandThreshold }
      : {}),
    ...(params.captureServiceTraffic !== undefined
      ? { captureServiceTraffic: params.captureServiceTraffic }
      : {}),
    ...(params.captureLastWeekReplay !== undefined
      ? { captureLastWeekReplay: params.captureLastWeekReplay }
      : {}),
    ...(params.profiler ? { profiler: params.profiler } : {}),
  });

  const actualAdvancedMinutes = Math.max(0, Number(res.state.clock.simMinute) - curMin);
  const ticksAdvanced = Math.floor(actualAdvancedMinutes / TICK_MINUTES);

  return {
    ...res,
    ticksAdvanced,
    targetSimMinute,
  };
}
