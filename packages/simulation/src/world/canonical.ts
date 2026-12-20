import { compareCodepoint, type ScheduleRevision } from '@airline-tycoon/shared';
import { canonicalJsonStringify, sha256Hex } from '../hash/index.js';
import {
  getAirlineOperatingBaseIds,
  type AircraftScheduleState,
  type AirlineState,
  type BookingManifestState,
  type FlightLineState,
  type QueuedSimulationEvent,
  type WeeklyAirlineMetricsBucket,
  type WeeklyMetricsAccumulator,
  type WorldSettings,
  type WorldState,
} from './index.js';

function sortRecordByKey<T>(
  record: Readonly<Record<string, T>>,
  transform?: (value: T) => unknown,
): Record<string, unknown> {
  const sorted: Record<string, unknown> = {};
  const keys = Object.keys(record).sort(compareCodepoint);
  for (const key of keys) {
    const val = record[key];
    if (val !== undefined) {
      sorted[key] = transform ? transform(val) : val;
    }
  }
  return sorted;
}

function canonicalizeRevision(revision: ScheduleRevision): ScheduleRevision {
  const sortedRotations = [...revision.rotations]
    .sort((a, b) => compareCodepoint(a.rotationId, b.rotationId))
    .map((rot) => ({
      ...rot,
      legs: rot.legs.map((leg) => ({
        legId: leg.legId,
        serviceId: leg.serviceId,
        dwellAfterArrivalMinutes: leg.dwellAfterArrivalMinutes,
        ...(leg.extraFlightMinutes !== undefined && leg.extraFlightMinutes > 0
          ? { extraFlightMinutes: leg.extraFlightMinutes }
          : {}),
      })),
    }));
  return {
    revisionId: revision.revisionId,
    effectiveFromMinute: revision.effectiveFromMinute,
    rotations: sortedRotations,
  };
}

function sortRevisions(revisions: readonly ScheduleRevision[]): ScheduleRevision[] {
  return [...revisions]
    .map(canonicalizeRevision)
    .sort((a, b) => {
      if (a.effectiveFromMinute !== b.effectiveFromMinute) {
        return a.effectiveFromMinute - b.effectiveFromMinute;
      }
      return compareCodepoint(a.revisionId, b.revisionId);
    });
}

function canonicalizeScheduleState(schedule: AircraftScheduleState): AircraftScheduleState {
  const sortedPending = sortRevisions(schedule.pendingRevisions);
  const sortedArchived = sortRevisions(schedule.archivedRevisions ?? []);
  return {
    aircraftId: schedule.aircraftId,
    activeRevision: schedule.activeRevision ? canonicalizeRevision(schedule.activeRevision) : null,
    pendingRevisions: sortedPending,
    ...(sortedArchived.length > 0 ? { archivedRevisions: sortedArchived } : {}),
  };
}

function canonicalizeBooking(booking: BookingManifestState): BookingManifestState {
  return {
    ...booking,
    settledLegOccurrenceIds: [...booking.settledLegOccurrenceIds].sort(compareCodepoint),
  };
}

function compareQueuedEvents(a: QueuedSimulationEvent, b: QueuedSimulationEvent): number {
  if (a.simMinute !== b.simMinute) {
    return a.simMinute - b.simMinute;
  }
  if (a.priority !== b.priority) {
    return a.priority - b.priority;
  }
  if (a.sequence !== b.sequence) {
    return a.sequence - b.sequence;
  }
  return compareCodepoint(a.id, b.id);
}

function canonicalizeWeeklyBucket(bucket: WeeklyAirlineMetricsBucket): Record<string, unknown> {
  return {
    offeredSeats: bucket.offeredSeats,
    boardedSeats: bucket.boardedSeats,
    rpkMeters: bucket.rpkMeters,
    askMeters: bucket.askMeters,
    legRevenueCents: bucket.legRevenueCents,
    legOperatingCostCents: bucket.legOperatingCostCents,
    disposalGainOrLossCents: bucket.disposalGainOrLossCents,
    blockMinutesFlown: bucket.blockMinutesFlown,
    flightsCompleted: bucket.flightsCompleted,
    baseReturns: bucket.baseReturns,
    localPassengers: bucket.localPassengers,
    throughPassengers: bucket.throughPassengers,
    transferPassengers: bucket.transferPassengers,
    completedOdTrips: bucket.completedOdTrips,
    departuresByAirport: sortRecordByKey(bucket.departuresByAirport),
    completedOdTripsByMarket: sortRecordByKey(bucket.completedOdTripsByMarket),
  };
}

function canonicalizeWeekAccumulator(
  accumulator: WeeklyMetricsAccumulator,
): Record<string, unknown> {
  return {
    weekIndex: accumulator.weekIndex,
    byAirline: sortRecordByKey(accumulator.byAirline, canonicalizeWeeklyBucket),
  };
}

function canonicalizeFlightLine(fl: FlightLineState): Record<string, unknown> {
  const sortedWeekdays = [...fl.activeWeekdays].sort((a, b) => a - b);
  const sortedThrough = [...fl.throughDraftFares].sort((a, b) =>
    compareCodepoint(a.chainKey, b.chainKey),
  );
  const legExtra = fl.legExtraFlightMinutes;
  const hasNonZeroExtra = legExtra !== undefined && legExtra.some((m) => m > 0);
  return {
    id: fl.id,
    flightNumberPrefix: fl.flightNumberPrefix,
    legFlightNumbers: [...fl.legFlightNumbers],
    baseId: fl.baseId,
    stopAirportIds: [...fl.stopAirportIds],
    aircraftTypeId: fl.aircraftTypeId,
    timeReference: fl.timeReference,
    departureMinute: fl.departureMinute,
    legDwellMinutes: [...fl.legDwellMinutes],
    ...(hasNonZeroExtra ? { legExtraFlightMinutes: [...legExtra] } : {}),
    activeWeekdays: sortedWeekdays,
    legServiceIds: [...fl.legServiceIds],
    throughDraftFares: sortedThrough,
  };
}

function canonicalizeAirline(airline: AirlineState): Record<string, unknown> {
  const bases = getAirlineOperatingBaseIds(airline);
  const isDefaultSingleBase = bases.length === 1 && bases[0] === airline.homeAirportId;
  const flightLinesRecord = airline.flightLines;
  const hasFlightLines =
    flightLinesRecord !== undefined && Object.keys(flightLinesRecord).length > 0;
  return {
    id: airline.id,
    name: airline.name,
    isHuman: airline.isHuman,
    homeAirportId: airline.homeAirportId,
    ...(isDefaultSingleBase ? {} : { operatingBaseIds: [...bases].sort(compareCodepoint) }),
    status: airline.status,
    ledger: airline.ledger,
    ...(hasFlightLines
      ? { flightLines: sortRecordByKey(flightLinesRecord, canonicalizeFlightLine) }
      : {}),
  };
}

function canonicalizeWorldSettings(settings: WorldSettings): Record<string, unknown> {
  return {
    maxPartnersPerAirline: settings.maxPartnersPerAirline,
    ...(settings.difficulty !== undefined ? { difficulty: settings.difficulty } : {}),
    ...(settings.pruneCompletedBookings !== undefined
      ? { pruneCompletedBookings: settings.pruneCompletedBookings }
      : {}),
    ...(settings.coalesceEpochManifests !== undefined
      ? { coalesceEpochManifests: settings.coalesceEpochManifests }
      : {}),
    ...(settings.baseEstablishmentCostCents !== undefined
      ? { baseEstablishmentCostCents: settings.baseEstablishmentCostCents }
      : {}),
    ...(settings.extraBaseWeeklyOverheadCents !== undefined
      ? { extraBaseWeeklyOverheadCents: settings.extraBaseWeeklyOverheadCents }
      : {}),
    ...(settings.allowAiBaseExpansion === true ? { allowAiBaseExpansion: true } : {}),
  };
}

/**
 * Strips non-authoritative operational metadata and normalizes all maps and entity arrays
 * into canonical deterministic ordering for hashing and checkpoint serialization.
 */
export function canonicalizeWorldState(state: WorldState): Record<string, unknown> {
  return {
    worldId: state.worldId,
    ownerId: state.ownerId,
    name: state.name,
    seed: state.seed,
    rulesVersion: state.rulesVersion,
    schemaVersion: state.schemaVersion,
    catalogId: state.catalogId,
    catalogVersion: state.catalogVersion,
    currentVersion: state.currentVersion,
    status: state.status,
    clock: state.clock,
    rng: state.rng,
    settings: canonicalizeWorldSettings(state.settings),
    cohortGenerationWatermarkMinute: state.cohortGenerationWatermarkMinute,
    airlines: sortRecordByKey(state.airlines, canonicalizeAirline),
    fleet: sortRecordByKey(state.fleet),
    services: sortRecordByKey(state.services),
    throughServices: sortRecordByKey(state.throughServices),
    schedules: sortRecordByKey(state.schedules, canonicalizeScheduleState),
    occurrences: sortRecordByKey(state.occurrences),
    bookings: sortRecordByKey(state.bookings, canonicalizeBooking),
    partnershipOffers: sortRecordByKey(state.partnershipOffers),
    partnerships: sortRecordByKey(state.partnerships),
    eventQueue: [...state.eventQueue].sort(compareQueuedEvents),
    settledIds: [...state.settledIds].sort(compareCodepoint),
    ...(state.eventSequenceCounter !== undefined
      ? { eventSequenceCounter: state.eventSequenceCounter }
      : {}),
    ...(state.weekAccumulator !== undefined
      ? { weekAccumulator: canonicalizeWeekAccumulator(state.weekAccumulator) }
      : {}),
    ...(state.pausedForBankruptcy !== undefined
      ? { pausedForBankruptcy: state.pausedForBankruptcy }
      : {}),
  };
}

/**
 * Serializes authoritative WorldState to canonical JSON (sorted keys, decimal bigint strings,
 * operational metadata excluded).
 */
export function serializeCanonicalWorldState(state: WorldState): string {
  return canonicalJsonStringify(canonicalizeWorldState(state));
}

/**
 * Computes deterministic lowercase SHA-256 hex digest of authoritative WorldState.
 */
export function computeWorldStateHash(state: WorldState): string {
  return sha256Hex(serializeCanonicalWorldState(state));
}
