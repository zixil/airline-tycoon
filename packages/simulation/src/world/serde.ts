import {
  AIRLINE_DESIGNATOR_CODE_REGEX,
  AircraftCabinConfigSchema,
  AirlinePolicyStateSchema,
  CABIN_CLASS4_ORDER,
  DEFAULT_AIRLINE_POLICY,
  DEFAULT_PREMIUMNESS_REPUTATION_BPS,
  DEFAULT_SATISFACTION_REPUTATION_BPS,
  DEFAULT_STAFF_PROFICIENCY_BPS,
  FlightLineTemplateSchema,
  MAX_AI_RIVAL_COUNT,
  MIN_AI_RIVAL_COUNT,
  PendingTailTransitionSchema,
  RngStateSnapshotSchema,
  ScheduleRevisionSchema,
  WorldStatusSchema,
  asAircraftId,
  asAircraftTypeId,
  asAirlineId,
  asAirportId,
  asBookingId,
  asCatalogId,
  asCohortId,
  asEventId,
  asOccurrenceId,
  asOfferId,
  asPartnershipId,
  asRevisionId,
  asRotationId,
  asServiceId,
  asSimMinute,
  asThroughServiceId,
  asWorldId,
  compareCodepoint,
  normalizeCabinFaresNumber,
  type CabinClass4,
  type CabinFaresBigIntCents,
  type CarrierPositioningMode,
  type Difficulty,
  type PendingTailTransition,
  type SimMinute,
  type WorldClockMode,
} from '@airline-tycoon/shared';
import { EVENT_PRIORITY, type EventPriorityCode } from '../clock/index.js';
import type { AirlineLedgerBalances } from '../ledger/index.js';
import { serializeCanonicalWorldState } from './canonical.js';
import type {
  AircraftLifecycle,
  AircraftScheduleState,
  AircraftState,
  AirlineDisruptionRecord,
  AirlineState,
  AirlineStatus,
  BookingLifecycleStatus,
  BookingManifestState,
  CommercialServiceState,
  ConnectionKind,
  FareSnapshot,
  FlightLineState,
  PartnershipOfferState,
  PartnershipOfferStatus,
  PartnershipState,
  PassengerItineraryState,
  PassengerSegment,
  QueuedEventKind,
  QueuedSimulationEvent,
  RollingSettledLegRecord,
  ScheduledLegState,
  ServiceLifecycle,
  SimulationClockCursor,
  ThroughServiceState,
  WeeklyAirlineMetricsBucket,
  WeeklyMetricsAccumulator,
  WorldState,
} from './index.js';

const VALID_PRIORITIES = new Set<number>(Object.values(EVENT_PRIORITY));
const DECIMAL_BIGINT_REGEX = /^-?[0-9]+$/;

/**
 * Formats an authoritative SimulationClockCursor into the canonical `simMinute:phase:sequence` string
 * persisted in `worlds.event_cursor`.
 */
export function formatEventCursor(clock: SimulationClockCursor): string {
  return `${String(clock.simMinute)}:${String(clock.phase)}:${String(clock.sequence)}`;
}

/**
 * Parses and validates a `simMinute:phase:sequence` event cursor string.
 */
export function parseEventCursor(cursor: string): SimulationClockCursor {
  const parts = cursor.split(':');
  if (parts.length !== 3) {
    throw new RangeError(`Invalid event_cursor format "${cursor}" (expected "simMinute:phase:sequence")`);
  }
  const [minStr, phaseStr, seqStr] = parts;
  if (!minStr || !phaseStr || !seqStr) {
    throw new RangeError(`Invalid event_cursor "${cursor}"`);
  }
  if (!/^[0-9]+$/.test(minStr) || !/^[0-9]+$/.test(phaseStr) || !/^[0-9]+$/.test(seqStr)) {
    throw new RangeError(`Non-numeric component in event_cursor "${cursor}"`);
  }
  const minNum = Number(minStr);
  const phaseNum = Number(phaseStr);
  const seqNum = Number(seqStr);
  if (!Number.isSafeInteger(minNum) || !Number.isSafeInteger(phaseNum) || !Number.isSafeInteger(seqNum)) {
    throw new RangeError(`Unsafe integer component in event_cursor "${cursor}"`);
  }
  if (!VALID_PRIORITIES.has(phaseNum)) {
    throw new RangeError(`Invalid event priority phase ${String(phaseNum)} in event_cursor "${cursor}"`);
  }
  return {
    simMinute: asSimMinute(minNum),
    phase: phaseNum as EventPriorityCode,
    sequence: seqNum,
  };
}

/**
 * Serializes an authoritative WorldState to a canonical JSON-safe object where all `bigint` fields
 * are encoded as explicit base-10 decimal strings and operational metadata is stripped.
 */
export function serializeWorldStateToJson(state: WorldState): Record<string, unknown> {
  return JSON.parse(serializeCanonicalWorldState(state)) as Record<string, unknown>;
}

function asObj(val: unknown, label: string): Record<string, unknown> {
  if (typeof val !== 'object' || val === null || Array.isArray(val)) {
    throw new TypeError(`${label} must be a non-null plain object`);
  }
  return val as Record<string, unknown>;
}

function asStr(val: unknown, label: string): string {
  if (typeof val !== 'string') {
    throw new TypeError(`${label} must be a string`);
  }
  return val;
}

function asNonEmptyStr(val: unknown, label: string): string {
  const s = asStr(val, label);
  if (s.length === 0) {
    throw new RangeError(`${label} must be a non-empty string`);
  }
  return s;
}

function asBool(val: unknown, label: string): boolean {
  if (typeof val !== 'boolean') {
    throw new TypeError(`${label} must be a boolean`);
  }
  return val;
}

function asSafeInt(val: unknown, label: string, min?: number): number {
  if (typeof val !== 'number' || !Number.isSafeInteger(val)) {
    throw new TypeError(`${label} must be a safe integer`);
  }
  if (min !== undefined && val < min) {
    throw new RangeError(`${label} must be >= ${String(min)}, received ${String(val)}`);
  }
  return val;
}

function asDecimalBigInt(val: unknown, label: string): bigint {
  if (typeof val !== 'string' || !DECIMAL_BIGINT_REGEX.test(val)) {
    throw new TypeError(`${label} must be an explicit decimal string for bigint`);
  }
  return BigInt(val);
}

function asSimMin(val: unknown, label: string): SimMinute {
  return asSimMinute(asSafeInt(val, label, 0));
}

function asOptionalSimMin(val: unknown, label: string): SimMinute | null {
  if (val === null) {
    return null;
  }
  return asSimMin(val, label);
}

function parseAirlineStatus(val: unknown, label: string): AirlineStatus {
  if (val === 'active' || val === 'distressed' || val === 'bankrupt') {
    return val;
  }
  throw new RangeError(`Invalid ${label}: "${String(val)}"`);
}

function parseAircraftLifecycle(val: unknown, label: string): AircraftLifecycle {
  if (val === 'active' || val === 'retiring' || val === 'sold') {
    return val;
  }
  throw new RangeError(`Invalid ${label}: "${String(val)}"`);
}

function parseServiceLifecycle(val: unknown, label: string): ServiceLifecycle {
  if (val === 'active' || val === 'discontinuing' || val === 'discontinued') {
    return val;
  }
  throw new RangeError(`Invalid ${label}: "${String(val)}"`);
}

function parseConnectionKind(val: unknown, label: string): ConnectionKind {
  if (val === 'through' || val === 'same-airline' || val === 'partner' || val === 'self-transfer') {
    return val;
  }
  throw new RangeError(`Invalid ${label}: "${String(val)}"`);
}

function parseCabinClass4(val: unknown, label: string): CabinClass4 {
  if (val === 'economy' || val === 'premiumEconomy' || val === 'business' || val === 'first') {
    return val;
  }
  throw new RangeError(`Invalid ${label}: "${String(val)}"`);
}

function parseOptionalCabinFaresBigInt(
  raw: unknown,
  label: string,
): CabinFaresBigIntCents | undefined {
  if (raw === undefined) return undefined;
  const obj = asObj(raw, label);
  const out: Partial<Record<CabinClass4, bigint>> = {};
  let count = 0;
  for (const cls of CABIN_CLASS4_ORDER) {
    const v = obj[cls];
    if (v !== undefined) {
      const parsed = asDecimalBigInt(v, `${label}.${cls}`);
      if (parsed < 0n) {
        throw new RangeError(`${label}.${cls} must be nonnegative`);
      }
      out[cls] = parsed;
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

function parseOptionalReservedSeatsByCabin(
  raw: unknown,
  label: string,
): Partial<Readonly<Record<CabinClass4, number>>> | undefined {
  if (raw === undefined) return undefined;
  const obj = asObj(raw, label);
  const out: Partial<Record<CabinClass4, number>> = {};
  let count = 0;
  for (const cls of CABIN_CLASS4_ORDER) {
    const v = obj[cls];
    if (v !== undefined) {
      const n = asSafeInt(v, `${label}.${cls}`, 0);
      if (n > 0) {
        out[cls] = n;
        count += 1;
      }
    }
  }
  return count > 0 ? out : undefined;
}

function parsePassengerSegment(val: unknown, label: string): PassengerSegment {
  if (val === 'leisure' || val === 'business' || val === 'premium') {
    return val;
  }
  throw new RangeError(`Invalid ${label}: "${String(val)}"`);
}

function parseBookingStatus(val: unknown, label: string): BookingLifecycleStatus {
  if (val === 'booked' || val === 'inTransit' || val === 'completed') {
    return val;
  }
  throw new RangeError(`Invalid ${label}: "${String(val)}"`);
}

function parseOfferStatus(val: unknown, label: string): PartnershipOfferStatus {
  if (val === 'pending' || val === 'accepted' || val === 'rejected' || val === 'expired') {
    return val;
  }
  throw new RangeError(`Invalid ${label}: "${String(val)}"`);
}

const VALID_EVENT_KINDS = new Set<QueuedEventKind>([
  'departure',
  'arrival',
  'demand_refresh',
  'ai_planning',
  'accounting_close',
  'command_batch',
  'revision_activation',
  'service_discontinuation',
  'aircraft_retirement',
  'tail_transition',
]);

function parseEventKind(val: unknown, label: string): QueuedEventKind {
  if (typeof val === 'string' && VALID_EVENT_KINDS.has(val as QueuedEventKind)) {
    return val as QueuedEventKind;
  }
  throw new RangeError(`Invalid ${label}: "${String(val)}"`);
}

function parseLedgerBalances(raw: unknown, label: string): AirlineLedgerBalances {
  const obj = asObj(raw, label);
  return {
    cash: asDecimalBigInt(obj.cash, `${label}.cash`),
    aircraft_assets: asDecimalBigInt(obj.aircraft_assets, `${label}.aircraft_assets`),
    accumulated_depreciation: asDecimalBigInt(
      obj.accumulated_depreciation,
      `${label}.accumulated_depreciation`,
    ),
    debt: asDecimalBigInt(obj.debt, `${label}.debt`),
    equity: asDecimalBigInt(obj.equity, `${label}.equity`),
    ticket_revenue: asDecimalBigInt(obj.ticket_revenue, `${label}.ticket_revenue`),
    ancillary_revenue:
      obj.ancillary_revenue === undefined
        ? 0n
        : asDecimalBigInt(obj.ancillary_revenue, `${label}.ancillary_revenue`),
    operating_expenses: asDecimalBigInt(obj.operating_expenses, `${label}.operating_expenses`),
    depreciation_expense: asDecimalBigInt(obj.depreciation_expense, `${label}.depreciation_expense`),
    interest_expense: asDecimalBigInt(obj.interest_expense, `${label}.interest_expense`),
  };
}

function parseFareHistory(raw: unknown, label: string): readonly FareSnapshot[] {
  if (!Array.isArray(raw)) {
    throw new TypeError(`${label} must be an array`);
  }
  return raw.map((item, idx) => {
    const obj = asObj(item, `${label}[${String(idx)}]`);
    return {
      fareCents: asDecimalBigInt(obj.fareCents, `${label}[${String(idx)}].fareCents`),
      effectiveAtMinute: asSimMin(
        obj.effectiveAtMinute,
        `${label}[${String(idx)}].effectiveAtMinute`,
      ),
    };
  });
}

function parseWeeklyBucket(raw: unknown, label: string): WeeklyAirlineMetricsBucket {
  const obj = asObj(raw, label);
  const depObj = asObj(obj.departuresByAirport, `${label}.departuresByAirport`);
  const departuresByAirport: Record<string, number> = {};
  for (const [k, v] of Object.entries(depObj)) {
    departuresByAirport[k] = asSafeInt(v, `${label}.departuresByAirport.${k}`, 0);
  }

  const odObj = asObj(obj.completedOdTripsByMarket, `${label}.completedOdTripsByMarket`);
  const completedOdTripsByMarket: Record<string, bigint> = {};
  for (const [k, v] of Object.entries(odObj)) {
    completedOdTripsByMarket[k] = asDecimalBigInt(v, `${label}.completedOdTripsByMarket.${k}`);
  }

  return {
    offeredSeats: asDecimalBigInt(obj.offeredSeats, `${label}.offeredSeats`),
    boardedSeats: asDecimalBigInt(obj.boardedSeats, `${label}.boardedSeats`),
    rpkMeters: asDecimalBigInt(obj.rpkMeters, `${label}.rpkMeters`),
    askMeters: asDecimalBigInt(obj.askMeters, `${label}.askMeters`),
    legRevenueCents: asDecimalBigInt(obj.legRevenueCents, `${label}.legRevenueCents`),
    ancillaryRevenueCents:
      obj.ancillaryRevenueCents === undefined
        ? 0n
        : asDecimalBigInt(obj.ancillaryRevenueCents, `${label}.ancillaryRevenueCents`),
    legOperatingCostCents: asDecimalBigInt(
      obj.legOperatingCostCents,
      `${label}.legOperatingCostCents`,
    ),
    disposalGainOrLossCents: asDecimalBigInt(
      obj.disposalGainOrLossCents,
      `${label}.disposalGainOrLossCents`,
    ),
    blockMinutesFlown: asSafeInt(obj.blockMinutesFlown, `${label}.blockMinutesFlown`, 0),
    flightsCompleted: asSafeInt(obj.flightsCompleted, `${label}.flightsCompleted`, 0),
    baseReturns: asSafeInt(obj.baseReturns, `${label}.baseReturns`, 0),
    localPassengers: asDecimalBigInt(obj.localPassengers, `${label}.localPassengers`),
    throughPassengers: asDecimalBigInt(obj.throughPassengers, `${label}.throughPassengers`),
    transferPassengers: asDecimalBigInt(obj.transferPassengers, `${label}.transferPassengers`),
    completedOdTrips: asDecimalBigInt(obj.completedOdTrips, `${label}.completedOdTrips`),
    departuresByAirport,
    completedOdTripsByMarket,
  };
}

/**
 * Deserializes and strictly validates a JSON-decoded WorldState checkpoint or save bundle payload,
 * restoring all decimal-string `bigint` values and branded domain identifiers.
 */
export function deserializeWorldStateFromJson(raw: unknown): WorldState {
  const root = asObj(raw, 'WorldState');

  const clockObj = asObj(root.clock, 'WorldState.clock');
  const phaseNum = asSafeInt(clockObj.phase, 'WorldState.clock.phase', 0);
  if (!VALID_PRIORITIES.has(phaseNum)) {
    throw new RangeError(`Invalid WorldState.clock.phase: ${String(phaseNum)}`);
  }
  const clock: SimulationClockCursor = {
    simMinute: asSimMin(clockObj.simMinute, 'WorldState.clock.simMinute'),
    phase: phaseNum as EventPriorityCode,
    sequence: asSafeInt(clockObj.sequence, 'WorldState.clock.sequence', 0),
  };

  const rng = RngStateSnapshotSchema.parse(root.rng);
  if (rng.state[0] === 0 && rng.state[1] === 0 && rng.state[2] === 0 && rng.state[3] === 0) {
    throw new RangeError('WorldState.rng xoshiro128++ state cannot be all zeroes');
  }

  const settingsObj = asObj(root.settings, 'WorldState.settings');
  const rawDifficulty = settingsObj.difficulty;
  let difficulty: Difficulty | undefined;
  if (rawDifficulty !== undefined) {
    if (rawDifficulty === 'easy' || rawDifficulty === 'normal' || rawDifficulty === 'hard') {
      difficulty = rawDifficulty;
    } else {
      const renderedDifficulty =
        typeof rawDifficulty === 'string' ? rawDifficulty : typeof rawDifficulty;
      throw new RangeError(
        `WorldState.settings.difficulty must be "easy" | "normal" | "hard", received ${renderedDifficulty}`,
      );
    }
  }
  const pruneCompletedBookings =
    settingsObj.pruneCompletedBookings === undefined
      ? undefined
      : asBool(
          settingsObj.pruneCompletedBookings,
          'WorldState.settings.pruneCompletedBookings',
        );
  const coalesceEpochManifests =
    settingsObj.coalesceEpochManifests === undefined
      ? undefined
      : asBool(
          settingsObj.coalesceEpochManifests,
          'WorldState.settings.coalesceEpochManifests',
        );
  const baseEstablishmentCostCents =
    settingsObj.baseEstablishmentCostCents === undefined
      ? undefined
      : asDecimalBigInt(
          settingsObj.baseEstablishmentCostCents,
          'WorldState.settings.baseEstablishmentCostCents',
        );
  const extraBaseWeeklyOverheadCents =
    settingsObj.extraBaseWeeklyOverheadCents === undefined
      ? undefined
      : asDecimalBigInt(
          settingsObj.extraBaseWeeklyOverheadCents,
          'WorldState.settings.extraBaseWeeklyOverheadCents',
        );
  const allowAiBaseExpansion =
    settingsObj.allowAiBaseExpansion === undefined
      ? undefined
      : asBool(settingsObj.allowAiBaseExpansion, 'WorldState.settings.allowAiBaseExpansion');
  const aiCount =
    settingsObj.aiCount === undefined
      ? undefined
      : asSafeInt(settingsObj.aiCount, 'WorldState.settings.aiCount', MIN_AI_RIVAL_COUNT);
  if (aiCount !== undefined && aiCount > MAX_AI_RIVAL_COUNT) {
    throw new RangeError(
      `WorldState.settings.aiCount cannot exceed ${String(MAX_AI_RIVAL_COUNT)}, received ${String(aiCount)}`,
    );
  }
  const rawClockMode = settingsObj.clockMode;
  let clockMode: WorldClockMode | undefined;
  if (rawClockMode !== undefined) {
    if (rawClockMode === 'realtime' || rawClockMode === 'weekly') {
      clockMode = rawClockMode;
    } else {
      const renderedClockMode =
        typeof rawClockMode === 'string' ? rawClockMode : typeof rawClockMode;
      throw new RangeError(
        `WorldState.settings.clockMode must be "realtime" | "weekly", received ${renderedClockMode}`,
      );
    }
  }
  const rawCarrierMode = settingsObj.carrierPositioningMode;
  let carrierPositioningMode: CarrierPositioningMode | undefined;
  if (rawCarrierMode !== undefined) {
    if (rawCarrierMode === 'legacy' || rawCarrierMode === 'v1') {
      carrierPositioningMode = rawCarrierMode;
    } else {
      const renderedCarrierMode =
        typeof rawCarrierMode === 'string' ? rawCarrierMode : typeof rawCarrierMode;
      throw new RangeError(
        `WorldState.settings.carrierPositioningMode must be "legacy" | "v1", received ${renderedCarrierMode}`,
      );
    }
  }
  const isV1Positioning = carrierPositioningMode === 'v1';
  const settings = {
    maxPartnersPerAirline: asSafeInt(
      settingsObj.maxPartnersPerAirline,
      'WorldState.settings.maxPartnersPerAirline',
      0,
    ),
    ...(difficulty !== undefined ? { difficulty } : {}),
    ...(pruneCompletedBookings !== undefined ? { pruneCompletedBookings } : {}),
    ...(coalesceEpochManifests !== undefined ? { coalesceEpochManifests } : {}),
    ...(baseEstablishmentCostCents !== undefined ? { baseEstablishmentCostCents } : {}),
    ...(extraBaseWeeklyOverheadCents !== undefined ? { extraBaseWeeklyOverheadCents } : {}),
    ...(allowAiBaseExpansion === true ? { allowAiBaseExpansion: true } : {}),
    ...(aiCount !== undefined ? { aiCount } : {}),
    ...(clockMode === 'realtime' ? { clockMode: 'realtime' as const } : {}),
    ...(isV1Positioning ? { carrierPositioningMode: 'v1' as const } : {}),
  };

  const airlinesObj = asObj(root.airlines, 'WorldState.airlines');
  const airlines: Record<string, AirlineState> = {};
  for (const [key, val] of Object.entries(airlinesObj)) {
    const obj = asObj(val, `airlines.${key}`);
    const id = asAirlineId(asNonEmptyStr(obj.id, `airlines.${key}.id`));
    if (id !== key) {
      throw new RangeError(`Airline record key "${key}" does not match id "${id}"`);
    }
    const homeAirportId = asAirportId(
      asNonEmptyStr(obj.homeAirportId, `airlines.${key}.homeAirportId`),
    );
    let operatingBaseIds: readonly ReturnType<typeof asAirportId>[];
    if (obj.operatingBaseIds === undefined) {
      operatingBaseIds = [homeAirportId];
    } else {
      if (!Array.isArray(obj.operatingBaseIds)) {
        throw new TypeError(`airlines.${key}.operatingBaseIds must be an array`);
      }
      operatingBaseIds = obj.operatingBaseIds.map((b, idx) =>
        asAirportId(asNonEmptyStr(b, `airlines.${key}.operatingBaseIds[${String(idx)}]`)),
      );
    }
    let flightLines: Record<string, FlightLineState> | undefined;
    if (obj.flightLines !== undefined) {
      const flObj = asObj(obj.flightLines, `airlines.${key}.flightLines`);
      const parsedMap: Record<string, FlightLineState> = {};
      for (const flKey of Object.keys(flObj).sort(compareCodepoint)) {
        const parsedFl = FlightLineTemplateSchema.parse(flObj[flKey]);
        if (parsedFl.id !== flKey) {
          throw new RangeError(
            `Airline "${key}" flightLine record key "${flKey}" does not match id "${parsedFl.id}"`,
          );
        }
        const hasNonZeroExtra =
          parsedFl.legExtraFlightMinutes !== undefined &&
          parsedFl.legExtraFlightMinutes.some((m) => m > 0);
        const repeatsPerDay =
          parsedFl.repeatsPerDay !== undefined && parsedFl.repeatsPerDay > 1
            ? parsedFl.repeatsPerDay
            : undefined;
        const flCabinFares = normalizeCabinFaresNumber(parsedFl.cabinFaresCents);
        parsedMap[flKey] = {
          id: parsedFl.id,
          flightNumberPrefix: parsedFl.flightNumberPrefix,
          legFlightNumbers: [...parsedFl.legFlightNumbers],
          baseId: parsedFl.baseId,
          stopAirportIds: [...parsedFl.stopAirportIds],
          aircraftTypeId: parsedFl.aircraftTypeId,
          timeReference: parsedFl.timeReference,
          departureMinute: parsedFl.departureMinute,
          legDwellMinutes: [...parsedFl.legDwellMinutes],
          ...(hasNonZeroExtra && parsedFl.legExtraFlightMinutes
            ? { legExtraFlightMinutes: [...parsedFl.legExtraFlightMinutes] }
            : {}),
          ...(repeatsPerDay !== undefined ? { repeatsPerDay } : {}),
          activeWeekdays: [...parsedFl.activeWeekdays].sort((a, b) => a - b),
          legServiceIds: [...parsedFl.legServiceIds],
          ...(flCabinFares !== undefined ? { cabinFaresCents: flCabinFares } : {}),
          throughDraftFares: [...(parsedFl.throughDraftFares ?? [])]
            .sort((a, b) => compareCodepoint(a.chainKey, b.chainKey))
            .map((draft) => {
              const draftCabinFares = normalizeCabinFaresNumber(draft.cabinFaresCents);
              return {
                chainKey: draft.chainKey,
                throughServiceId: draft.throughServiceId,
                legServiceIds: [...draft.legServiceIds],
                fareCents: draft.fareCents,
                ...(draftCabinFares !== undefined ? { cabinFaresCents: draftCabinFares } : {}),
                enabled: draft.enabled,
              };
            }),
        };
      }
      if (Object.keys(parsedMap).length > 0) {
        flightLines = parsedMap;
      }
    }
    let v1AirlineFields: Partial<AirlineState> = {};
    if (isV1Positioning) {
      const policy =
        obj.policy === undefined
          ? { ...DEFAULT_AIRLINE_POLICY }
          : AirlinePolicyStateSchema.parse(obj.policy);
      const lastPolicyChangeMinute =
        obj.lastPolicyChangeMinute === undefined
          ? undefined
          : asSimMin(obj.lastPolicyChangeMinute, `airlines.${key}.lastPolicyChangeMinute`);
      const staffProficiencyBps =
        obj.staffProficiencyBps === undefined
          ? DEFAULT_STAFF_PROFICIENCY_BPS
          : asSafeInt(obj.staffProficiencyBps, `airlines.${key}.staffProficiencyBps`, 0);
      if (staffProficiencyBps > 10_000) {
        throw new RangeError(`airlines.${key}.staffProficiencyBps cannot exceed 10000`);
      }
      const premiumnessReputationBps =
        obj.premiumnessReputationBps === undefined
          ? DEFAULT_PREMIUMNESS_REPUTATION_BPS
          : asSafeInt(obj.premiumnessReputationBps, `airlines.${key}.premiumnessReputationBps`, 0);
      if (premiumnessReputationBps > 10_000) {
        throw new RangeError(`airlines.${key}.premiumnessReputationBps cannot exceed 10000`);
      }
      const satisfactionReputationBps =
        obj.satisfactionReputationBps === undefined
          ? DEFAULT_SATISFACTION_REPUTATION_BPS
          : asSafeInt(
              obj.satisfactionReputationBps,
              `airlines.${key}.satisfactionReputationBps`,
              0,
            );
      if (satisfactionReputationBps > 10_000) {
        throw new RangeError(`airlines.${key}.satisfactionReputationBps cannot exceed 10000`);
      }
      let recentDisruptions: AirlineDisruptionRecord[] | undefined;
      if (obj.recentDisruptions !== undefined) {
        if (!Array.isArray(obj.recentDisruptions)) {
          throw new TypeError(`airlines.${key}.recentDisruptions must be an array`);
        }
        const parsedDisruptions = obj.recentDisruptions.map((item, dIdx) => {
          const dObj = asObj(item, `airlines.${key}.recentDisruptions[${String(dIdx)}]`);
          return {
            atMinute: asSimMin(
              dObj.atMinute,
              `airlines.${key}.recentDisruptions[${String(dIdx)}].atMinute`,
            ),
            voidedPassengers: asSafeInt(
              dObj.voidedPassengers,
              `airlines.${key}.recentDisruptions[${String(dIdx)}].voidedPassengers`,
              1,
            ),
          };
        });
        if (parsedDisruptions.length > 0) {
          recentDisruptions = parsedDisruptions;
        }
      }
      let parsedCode: string | undefined;
      if (obj.code !== undefined) {
        const rawCode = asNonEmptyStr(obj.code, `airlines.${key}.code`).trim().toUpperCase();
        if (!AIRLINE_DESIGNATOR_CODE_REGEX.test(rawCode)) {
          throw new RangeError(`airlines.${key}.code "${rawCode}" must match /^[A-Z0-9]{2}$/`);
        }
        parsedCode = rawCode;
      }
      let parsedBrandHex: string | undefined;
      if (obj.brandColorHex !== undefined) {
        const rawHex = asNonEmptyStr(obj.brandColorHex, `airlines.${key}.brandColorHex`)
          .trim()
          .toUpperCase();
        if (!/^#[0-9A-F]{6}$/.test(rawHex)) {
          throw new RangeError(
            `airlines.${key}.brandColorHex "${rawHex}" must match /^#[0-9A-Fa-f]{6}$/`,
          );
        }
        parsedBrandHex = rawHex;
      }
      v1AirlineFields = {
        ...(parsedCode !== undefined ? { code: parsedCode } : {}),
        ...(parsedBrandHex !== undefined ? { brandColorHex: parsedBrandHex } : {}),
        policy,
        ...(lastPolicyChangeMinute !== undefined ? { lastPolicyChangeMinute } : {}),
        staffProficiencyBps,
        premiumnessReputationBps,
        satisfactionReputationBps,
        ...(recentDisruptions !== undefined ? { recentDisruptions } : {}),
      };
    }
    airlines[key] = {
      id,
      name: asNonEmptyStr(obj.name, `airlines.${key}.name`),
      isHuman: asBool(obj.isHuman, `airlines.${key}.isHuman`),
      homeAirportId,
      operatingBaseIds,
      status: parseAirlineStatus(obj.status, `airlines.${key}.status`),
      ledger: parseLedgerBalances(obj.ledger, `airlines.${key}.ledger`),
      ...(flightLines !== undefined ? { flightLines } : {}),
      ...v1AirlineFields,
    };
  }

  const fleetObj = asObj(root.fleet, 'WorldState.fleet');
  const fleet: Record<string, AircraftState> = {};
  for (const [key, val] of Object.entries(fleetObj)) {
    const obj = asObj(val, `fleet.${key}`);
    const id = asAircraftId(asNonEmptyStr(obj.id, `fleet.${key}.id`));
    if (id !== key) {
      throw new RangeError(`Aircraft record key "${key}" does not match id "${id}"`);
    }
    const inFlightRaw = obj.inFlightOccurrenceId;
    const inFlightOccurrenceId =
      inFlightRaw === undefined
        ? undefined
        : inFlightRaw === null
          ? null
          : asOccurrenceId(asNonEmptyStr(inFlightRaw, `fleet.${key}.inFlightOccurrenceId`));
    const ageWeeks =
      obj.ageWeeks === undefined
        ? undefined
        : asSafeInt(obj.ageWeeks, `fleet.${key}.ageWeeks`, 0);
    const cabinConfig =
      obj.cabinConfig === undefined
        ? undefined
        : AircraftCabinConfigSchema.parse(obj.cabinConfig);
    const rebasedAtMinute =
      obj.rebasedAtMinute === undefined
        ? undefined
        : asSimMin(obj.rebasedAtMinute, `fleet.${key}.rebasedAtMinute`);
    let pendingTransition: PendingTailTransition | undefined;
    if (obj.pendingTransition !== undefined) {
      const parsedPt = PendingTailTransitionSchema.parse(obj.pendingTransition);
      if (parsedPt.action.kind === 'set_schedule') {
        pendingTransition = {
          ...parsedPt,
          action: {
            ...parsedPt.action,
            rotations: parsedPt.action.rotations.map((rot) => ({
              ...rot,
              legs: rot.legs.map((leg) => ({
                legId: leg.legId,
                serviceId: leg.serviceId,
                dwellAfterArrivalMinutes: leg.dwellAfterArrivalMinutes,
                ...(leg.extraFlightMinutes !== undefined && leg.extraFlightMinutes > 0
                  ? { extraFlightMinutes: leg.extraFlightMinutes }
                  : {}),
              })),
            })),
          },
        };
      } else {
        pendingTransition = parsedPt;
      }
    }

    fleet[key] = {
      id,
      ownerAirlineId: asAirlineId(asNonEmptyStr(obj.ownerAirlineId, `fleet.${key}.ownerAirlineId`)),
      typeId: asAircraftTypeId(asNonEmptyStr(obj.typeId, `fleet.${key}.typeId`)),
      maintenanceBaseId: asAirportId(
        asNonEmptyStr(obj.maintenanceBaseId, `fleet.${key}.maintenanceBaseId`),
      ),
      currentAirportId: asAirportId(
        asNonEmptyStr(obj.currentAirportId, `fleet.${key}.currentAirportId`),
      ),
      lifecycle: parseAircraftLifecycle(obj.lifecycle, `fleet.${key}.lifecycle`),
      purchasePriceCents: asDecimalBigInt(
        obj.purchasePriceCents,
        `fleet.${key}.purchasePriceCents`,
      ),
      accumulatedDepreciationCents: asDecimalBigInt(
        obj.accumulatedDepreciationCents,
        `fleet.${key}.accumulatedDepreciationCents`,
      ),
      purchasedAtMinute: asSimMin(obj.purchasedAtMinute, `fleet.${key}.purchasedAtMinute`),
      groundOccupancyUntilMinute: asSimMin(
        obj.groundOccupancyUntilMinute,
        `fleet.${key}.groundOccupancyUntilMinute`,
      ),
      retirementEffectiveMinute: asOptionalSimMin(
        obj.retirementEffectiveMinute,
        `fleet.${key}.retirementEffectiveMinute`,
      ),
      saleSettlementId:
        obj.saleSettlementId === null
          ? null
          : asNonEmptyStr(obj.saleSettlementId, `fleet.${key}.saleSettlementId`),
      ...(inFlightOccurrenceId !== undefined ? { inFlightOccurrenceId } : {}),
      ...(ageWeeks !== undefined ? { ageWeeks } : {}),
      ...(cabinConfig !== undefined ? { cabinConfig } : {}),
      ...(rebasedAtMinute !== undefined ? { rebasedAtMinute } : {}),
      ...(pendingTransition !== undefined ? { pendingTransition } : {}),
    };
  }

  const servicesObj = asObj(root.services, 'WorldState.services');
  const services: Record<string, CommercialServiceState> = {};
  for (const [key, val] of Object.entries(servicesObj)) {
    const obj = asObj(val, `services.${key}`);
    const id = asServiceId(asNonEmptyStr(obj.id, `services.${key}.id`));
    if (id !== key) {
      throw new RangeError(`Service record key "${key}" does not match id "${id}"`);
    }
    const maxBoardedPassengers =
      obj.maxBoardedPassengers === undefined
        ? undefined
        : asSafeInt(obj.maxBoardedPassengers, `services.${key}.maxBoardedPassengers`, 1);
    const cabinFaresCents = parseOptionalCabinFaresBigInt(
      obj.cabinFaresCents,
      `services.${key}.cabinFaresCents`,
    );
    services[key] = {
      id,
      airlineId: asAirlineId(asNonEmptyStr(obj.airlineId, `services.${key}.airlineId`)),
      originId: asAirportId(asNonEmptyStr(obj.originId, `services.${key}.originId`)),
      destinationId: asAirportId(asNonEmptyStr(obj.destinationId, `services.${key}.destinationId`)),
      fareCents: asDecimalBigInt(obj.fareCents, `services.${key}.fareCents`),
      ...(cabinFaresCents !== undefined ? { cabinFaresCents } : {}),
      ...(maxBoardedPassengers !== undefined ? { maxBoardedPassengers } : {}),
      fareHistory: parseFareHistory(obj.fareHistory, `services.${key}.fareHistory`),
      lifecycle: parseServiceLifecycle(obj.lifecycle, `services.${key}.lifecycle`),
      discontinueEffectiveMinute: asOptionalSimMin(
        obj.discontinueEffectiveMinute,
        `services.${key}.discontinueEffectiveMinute`,
      ),
    };
  }

  const throughServicesObj = asObj(root.throughServices, 'WorldState.throughServices');
  const throughServices: Record<string, ThroughServiceState> = {};
  for (const [key, val] of Object.entries(throughServicesObj)) {
    const obj = asObj(val, `throughServices.${key}`);
    const id = asThroughServiceId(asNonEmptyStr(obj.id, `throughServices.${key}.id`));
    if (id !== key) {
      throw new RangeError(`ThroughService record key "${key}" does not match id "${id}"`);
    }
    if (!Array.isArray(obj.legServiceIds) || obj.legServiceIds.length < 2) {
      throw new RangeError(`throughServices.${key}.legServiceIds must have >= 2 legs`);
    }
    const tsCabinFaresCents = parseOptionalCabinFaresBigInt(
      obj.cabinFaresCents,
      `throughServices.${key}.cabinFaresCents`,
    );
    throughServices[key] = {
      id,
      airlineId: asAirlineId(asNonEmptyStr(obj.airlineId, `throughServices.${key}.airlineId`)),
      legServiceIds: obj.legServiceIds.map((s, idx) =>
        asServiceId(asNonEmptyStr(s, `throughServices.${key}.legServiceIds[${String(idx)}]`)),
      ),
      fareCents: asDecimalBigInt(obj.fareCents, `throughServices.${key}.fareCents`),
      ...(tsCabinFaresCents !== undefined ? { cabinFaresCents: tsCabinFaresCents } : {}),
      fareHistory: parseFareHistory(obj.fareHistory, `throughServices.${key}.fareHistory`),
      lifecycle: parseServiceLifecycle(obj.lifecycle, `throughServices.${key}.lifecycle`),
      discontinueEffectiveMinute: asOptionalSimMin(
        obj.discontinueEffectiveMinute,
        `throughServices.${key}.discontinueEffectiveMinute`,
      ),
    };
  }

  const schedulesObj = asObj(root.schedules, 'WorldState.schedules');
  const schedules: Record<string, AircraftScheduleState> = {};
  for (const [key, val] of Object.entries(schedulesObj)) {
    const obj = asObj(val, `schedules.${key}`);
    const aircraftId = asAircraftId(asNonEmptyStr(obj.aircraftId, `schedules.${key}.aircraftId`));
    if (aircraftId !== key) {
      throw new RangeError(`Schedule record key "${key}" does not match aircraftId "${aircraftId}"`);
    }
    if (!Array.isArray(obj.pendingRevisions)) {
      throw new TypeError(`schedules.${key}.pendingRevisions must be an array`);
    }
    const normalizeParsedRevision = (rawRev: unknown) => {
      const parsed = ScheduleRevisionSchema.parse(rawRev);
      return {
        ...parsed,
        rotations: parsed.rotations.map((rot) => ({
          ...rot,
          legs: rot.legs.map((leg) => ({
            legId: leg.legId,
            serviceId: leg.serviceId,
            dwellAfterArrivalMinutes: leg.dwellAfterArrivalMinutes,
            ...(leg.extraFlightMinutes !== undefined && leg.extraFlightMinutes > 0
              ? { extraFlightMinutes: leg.extraFlightMinutes }
              : {}),
          })),
        })),
      };
    };
    const archivedRevisions =
      obj.archivedRevisions === undefined
        ? undefined
        : Array.isArray(obj.archivedRevisions)
          ? obj.archivedRevisions.map(normalizeParsedRevision)
          : (() => {
              throw new TypeError(`schedules.${key}.archivedRevisions must be an array`);
            })();

    schedules[key] = {
      aircraftId,
      activeRevision:
        obj.activeRevision === null ? null : normalizeParsedRevision(obj.activeRevision),
      pendingRevisions: obj.pendingRevisions.map(normalizeParsedRevision),
      ...(archivedRevisions !== undefined && archivedRevisions.length > 0
        ? { archivedRevisions }
        : {}),
    };
  }

  const occurrencesObj = asObj(root.occurrences, 'WorldState.occurrences');
  const occurrences: Record<string, ScheduledLegState> = {};
  for (const [key, val] of Object.entries(occurrencesObj)) {
    const obj = asObj(val, `occurrences.${key}`);
    const id = asOccurrenceId(asNonEmptyStr(obj.id, `occurrences.${key}.id`));
    if (id !== key) {
      throw new RangeError(`Occurrence record key "${key}" does not match id "${id}"`);
    }
    occurrences[key] = {
      id,
      rotationId: asRotationId(asNonEmptyStr(obj.rotationId, `occurrences.${key}.rotationId`)),
      revisionId: asRevisionId(asNonEmptyStr(obj.revisionId, `occurrences.${key}.revisionId`)),
      legId: asNonEmptyStr(obj.legId, `occurrences.${key}.legId`),
      absoluteRotationStartWeek: asSafeInt(
        obj.absoluteRotationStartWeek,
        `occurrences.${key}.absoluteRotationStartWeek`,
      ),
      serviceId: asServiceId(asNonEmptyStr(obj.serviceId, `occurrences.${key}.serviceId`)),
      aircraftId: asAircraftId(asNonEmptyStr(obj.aircraftId, `occurrences.${key}.aircraftId`)),
      operatingAirlineId: asAirlineId(
        asNonEmptyStr(obj.operatingAirlineId, `occurrences.${key}.operatingAirlineId`),
      ),
      originId: asAirportId(asNonEmptyStr(obj.originId, `occurrences.${key}.originId`)),
      destinationId: asAirportId(
        asNonEmptyStr(obj.destinationId, `occurrences.${key}.destinationId`),
      ),
      departureMinute: asSimMin(obj.departureMinute, `occurrences.${key}.departureMinute`),
      arrivalMinute: asSimMin(obj.arrivalMinute, `occurrences.${key}.arrivalMinute`),
      reservedDwellAfterArrivalMinutes: asSafeInt(
        obj.reservedDwellAfterArrivalMinutes,
        `occurrences.${key}.reservedDwellAfterArrivalMinutes`,
        0,
      ),
      capacity: asSafeInt(obj.capacity, `occurrences.${key}.capacity`),
      reservedSeats: asSafeInt(obj.reservedSeats, `occurrences.${key}.reservedSeats`),
      ...(() => {
        const byCabin = parseOptionalReservedSeatsByCabin(
          obj.reservedSeatsByCabin,
          `occurrences.${key}.reservedSeatsByCabin`,
        );
        return byCabin !== undefined ? { reservedSeatsByCabin: byCabin } : {};
      })(),
      frozen: asBool(obj.frozen, `occurrences.${key}.frozen`),
      ...(obj.isFerry !== undefined
        ? asBool(obj.isFerry, `occurrences.${key}.isFerry`)
          ? { isFerry: true }
          : {}
        : {}),
    };
  }

  const bookingsObj = asObj(root.bookings, 'WorldState.bookings');
  const bookings: Record<string, BookingManifestState> = {};
  for (const [key, val] of Object.entries(bookingsObj)) {
    const obj = asObj(val, `bookings.${key}`);
    const id = asBookingId(asNonEmptyStr(obj.id, `bookings.${key}.id`));
    if (id !== key) {
      throw new RangeError(`Booking record key "${key}" does not match id "${id}"`);
    }
    const itinObj = asObj(obj.itinerary, `bookings.${key}.itinerary`);
    if (!Array.isArray(itinObj.legOccurrenceIds) || !Array.isArray(itinObj.connectionKinds)) {
      throw new TypeError(`bookings.${key}.itinerary leg arrays are invalid`);
    }
    const itinerary: PassengerItineraryState = {
      id: asNonEmptyStr(itinObj.id, `bookings.${key}.itinerary.id`),
      nestOwnerAirlineId: asAirlineId(
        asNonEmptyStr(itinObj.nestOwnerAirlineId, `bookings.${key}.itinerary.nestOwnerAirlineId`),
      ),
      legOccurrenceIds: itinObj.legOccurrenceIds.map((occId, i) =>
        asOccurrenceId(
          asNonEmptyStr(occId, `bookings.${key}.itinerary.legOccurrenceIds[${String(i)}]`),
        ),
      ),
      connectionKinds: itinObj.connectionKinds.map((ck, i) =>
        parseConnectionKind(ck, `bookings.${key}.itinerary.connectionKinds[${String(i)}]`),
      ),
      totalFareCents: asDecimalBigInt(
        itinObj.totalFareCents,
        `bookings.${key}.itinerary.totalFareCents`,
      ),
      departureMinute: asSimMin(
        itinObj.departureMinute,
        `bookings.${key}.itinerary.departureMinute`,
      ),
      arrivalMinute: asSimMin(itinObj.arrivalMinute, `bookings.${key}.itinerary.arrivalMinute`),
      ...(itinObj.cabinClass !== undefined
        ? { cabinClass: parseCabinClass4(itinObj.cabinClass, `bookings.${key}.itinerary.cabinClass`) }
        : {}),
    };

    if (!Array.isArray(obj.legRevenueCents) || !Array.isArray(obj.settledLegOccurrenceIds)) {
      throw new TypeError(`bookings.${key} revenue/settlement arrays must be arrays`);
    }

    bookings[key] = {
      id,
      cohortId: asCohortId(asNonEmptyStr(obj.cohortId, `bookings.${key}.cohortId`)),
      itinerary,
      passengerCount: asSafeInt(obj.passengerCount, `bookings.${key}.passengerCount`),
      segment: parsePassengerSegment(obj.segment, `bookings.${key}.segment`),
      legRevenueCents: obj.legRevenueCents.map((rev, i) =>
        asDecimalBigInt(rev, `bookings.${key}.legRevenueCents[${String(i)}]`),
      ),
      settledLegOccurrenceIds: obj.settledLegOccurrenceIds.map((occId, i) =>
        asOccurrenceId(
          asNonEmptyStr(occId, `bookings.${key}.settledLegOccurrenceIds[${String(i)}]`),
        ),
      ),
      status: parseBookingStatus(obj.status, `bookings.${key}.status`),
    };
  }

  const offersObj = asObj(root.partnershipOffers, 'WorldState.partnershipOffers');
  const partnershipOffers: Record<string, PartnershipOfferState> = {};
  for (const [key, val] of Object.entries(offersObj)) {
    const obj = asObj(val, `partnershipOffers.${key}`);
    const id = asOfferId(asNonEmptyStr(obj.id, `partnershipOffers.${key}.id`));
    if (id !== key) {
      throw new RangeError(`PartnershipOffer record key "${key}" does not match id "${id}"`);
    }
    partnershipOffers[key] = {
      id,
      fromAirlineId: asAirlineId(
        asNonEmptyStr(obj.fromAirlineId, `partnershipOffers.${key}.fromAirlineId`),
      ),
      toAirlineId: asAirlineId(
        asNonEmptyStr(obj.toAirlineId, `partnershipOffers.${key}.toAirlineId`),
      ),
      proposedAtMinute: asSimMin(
        obj.proposedAtMinute,
        `partnershipOffers.${key}.proposedAtMinute`,
      ),
      status: parseOfferStatus(obj.status, `partnershipOffers.${key}.status`),
    };
  }

  const partnershipsObj = asObj(root.partnerships, 'WorldState.partnerships');
  const partnerships: Record<string, PartnershipState> = {};
  for (const [key, val] of Object.entries(partnershipsObj)) {
    const obj = asObj(val, `partnerships.${key}`);
    const id = asPartnershipId(asNonEmptyStr(obj.id, `partnerships.${key}.id`));
    if (id !== key) {
      throw new RangeError(`Partnership record key "${key}" does not match id "${id}"`);
    }
    partnerships[key] = {
      id,
      airlineAId: asAirlineId(asNonEmptyStr(obj.airlineAId, `partnerships.${key}.airlineAId`)),
      airlineBId: asAirlineId(asNonEmptyStr(obj.airlineBId, `partnerships.${key}.airlineBId`)),
      effectiveFromMinute: asSimMin(
        obj.effectiveFromMinute,
        `partnerships.${key}.effectiveFromMinute`,
      ),
      effectiveUntilMinute: asOptionalSimMin(
        obj.effectiveUntilMinute,
        `partnerships.${key}.effectiveUntilMinute`,
      ),
    };
  }

  if (!Array.isArray(root.eventQueue)) {
    throw new TypeError('WorldState.eventQueue must be an array');
  }
  const eventQueue: QueuedSimulationEvent[] = root.eventQueue.map((item, idx) => {
    const obj = asObj(item, `eventQueue[${String(idx)}]`);
    const prio = asSafeInt(obj.priority, `eventQueue[${String(idx)}].priority`, 0);
    if (!VALID_PRIORITIES.has(prio)) {
      throw new RangeError(`Invalid priority ${String(prio)} at eventQueue[${String(idx)}]`);
    }
    return {
      id: asEventId(asNonEmptyStr(obj.id, `eventQueue[${String(idx)}].id`)),
      kind: parseEventKind(obj.kind, `eventQueue[${String(idx)}].kind`),
      simMinute: asSimMin(obj.simMinute, `eventQueue[${String(idx)}].simMinute`),
      priority: prio as EventPriorityCode,
      sequence: asSafeInt(obj.sequence, `eventQueue[${String(idx)}].sequence`, 0),
      payload: asObj(obj.payload, `eventQueue[${String(idx)}].payload`),
    };
  });

  if (!Array.isArray(root.settledIds)) {
    throw new TypeError('WorldState.settledIds must be an array');
  }
  const settledIds = root.settledIds.map((id, idx) =>
    asNonEmptyStr(id, `settledIds[${String(idx)}]`),
  );

  const eventSequenceCounter =
    root.eventSequenceCounter === undefined
      ? undefined
      : asSafeInt(root.eventSequenceCounter, 'WorldState.eventSequenceCounter', 0);

  let weekAccumulator: WeeklyMetricsAccumulator | undefined;
  if (root.weekAccumulator !== undefined) {
    const accObj = asObj(root.weekAccumulator, 'WorldState.weekAccumulator');
    const byAirlineObj = asObj(accObj.byAirline, 'WorldState.weekAccumulator.byAirline');
    const byAirline: Record<string, WeeklyAirlineMetricsBucket> = {};
    for (const [airlineId, b] of Object.entries(byAirlineObj)) {
      byAirline[airlineId] = parseWeeklyBucket(
        b,
        `WorldState.weekAccumulator.byAirline.${airlineId}`,
      );
    }
    weekAccumulator = {
      weekIndex: asSafeInt(accObj.weekIndex, 'WorldState.weekAccumulator.weekIndex', 0),
      byAirline,
    };
  }

  let rollingSettledLegs: RollingSettledLegRecord[] | undefined;
  if (root.compactRollingSettledLegs !== undefined) {
    const compactObj = asObj(
      root.compactRollingSettledLegs,
      'WorldState.compactRollingSettledLegs',
    );
    const fmtVersion = asSafeInt(compactObj.v, 'WorldState.compactRollingSettledLegs.v', 1);
    if (fmtVersion !== 1) {
      throw new RangeError(
        `Unsupported compactRollingSettledLegs format version ${String(fmtVersion)}`,
      );
    }
    if (!Array.isArray(compactObj.strings) || !Array.isArray(compactObj.rows)) {
      throw new TypeError('WorldState.compactRollingSettledLegs strings and rows must be arrays');
    }
    const stringTable = compactObj.strings.map((s, idx) =>
      asNonEmptyStr(s, `WorldState.compactRollingSettledLegs.strings[${String(idx)}]`),
    );
    const cabinConfigsTable =
      compactObj.cabinConfigs === undefined
        ? []
        : Array.isArray(compactObj.cabinConfigs)
          ? compactObj.cabinConfigs.map((cfg) => AircraftCabinConfigSchema.parse(cfg))
          : (() => {
              throw new TypeError(
                'WorldState.compactRollingSettledLegs.cabinConfigs must be an array',
              );
            })();
    const lookupStr = (idxVal: unknown, label: string): string => {
      const idx = asSafeInt(idxVal, label, 0);
      const val = stringTable[idx];
      if (val === undefined) {
        throw new RangeError(`${label} index ${String(idx)} out of bounds`);
      }
      return val;
    };
    const decodeCabinNumbersTuple = (
      rawTuple: unknown,
      label: string,
    ): Partial<Record<CabinClass4, number>> | undefined => {
      if (rawTuple === 0) return undefined;
      if (!Array.isArray(rawTuple) || rawTuple.length !== 4) {
        throw new TypeError(`${label} must be 0 or a 4-element number tuple`);
      }
      const out: Partial<Record<CabinClass4, number>> = {};
      let hasAny = false;
      for (let c = 0; c < 4; c += 1) {
        const cls = CABIN_CLASS4_ORDER[c];
        const v = asSafeInt(rawTuple[c], `${label}[${String(c)}]`, 0);
        if (cls && v > 0) {
          out[cls] = v;
          hasAny = true;
        }
      }
      return hasAny ? out : undefined;
    };
    const decodeCabinBigIntsTuple = (
      rawTuple: unknown,
      label: string,
    ): Partial<Record<CabinClass4, bigint>> | undefined => {
      if (rawTuple === 0) return undefined;
      if (!Array.isArray(rawTuple) || rawTuple.length !== 4) {
        throw new TypeError(`${label} must be 0 or a 4-element bigint string tuple`);
      }
      const out: Partial<Record<CabinClass4, bigint>> = {};
      let hasAny = false;
      for (let c = 0; c < 4; c += 1) {
        const cls = CABIN_CLASS4_ORDER[c];
        const v = asDecimalBigInt(rawTuple[c], `${label}[${String(c)}]`);
        if (v < 0n) {
          throw new RangeError(`${label}[${String(c)}] must be nonnegative`);
        }
        if (cls && v > 0n) {
          out[cls] = v;
          hasAny = true;
        }
      }
      return hasAny ? out : undefined;
    };

    rollingSettledLegs = compactObj.rows.map((rowRaw, idx) => {
      const rowLabel = `WorldState.compactRollingSettledLegs.rows[${String(idx)}]`;
      if (!Array.isArray(rowRaw) || (rowRaw.length !== 19 && rowRaw.length !== 20)) {
        throw new TypeError(`${rowLabel} must be a 19- or 20-element tuple`);
      }
      const occurrenceId = asOccurrenceId(asNonEmptyStr(rowRaw[0], `${rowLabel}[0]`));
      const serviceId = asServiceId(lookupStr(rowRaw[1], `${rowLabel}[1]`));
      const airlineId = asAirlineId(lookupStr(rowRaw[2], `${rowLabel}[2]`));
      const originId = asAirportId(lookupStr(rowRaw[3], `${rowLabel}[3]`));
      const destinationId = asAirportId(lookupStr(rowRaw[4], `${rowLabel}[4]`));
      const departureMinute = asSimMin(rowRaw[5], `${rowLabel}[5]`);
      const arrivalMinute = asSimMin(rowRaw[6], `${rowLabel}[6]`);
      const offeredSeats = asSafeInt(rowRaw[7], `${rowLabel}[7]`, 0);
      const boardedPassengers = asSafeInt(rowRaw[8], `${rowLabel}[8]`, 0);
      const legRevenueCents = asDecimalBigInt(rowRaw[9], `${rowLabel}[9]`);
      const ancCents = asDecimalBigInt(rowRaw[10], `${rowLabel}[10]`);
      if (ancCents < 0n) {
        throw new RangeError(`${rowLabel}[10] ancillaryRevenueCents must be nonnegative`);
      }
      const legOperatingCostCents = asDecimalBigInt(rowRaw[11], `${rowLabel}[11]`);
      const ferryFlag = asSafeInt(rowRaw[12], `${rowLabel}[12]`, 0);
      if (ferryFlag !== 0 && ferryFlag !== 1) {
        throw new RangeError(`${rowLabel}[12] ferryFlag must be 0 or 1`);
      }
      const acTypeIdx = asSafeInt(rowRaw[13], `${rowLabel}[13]`, -1);
      const cabinCfgIdx = asSafeInt(rowRaw[14], `${rowLabel}[14]`, -1);
      const slackMinutes = asSafeInt(rowRaw[15], `${rowLabel}[15]`, -1);
      const offeredSeatsByCabin = decodeCabinNumbersTuple(rowRaw[16], `${rowLabel}[16]`);
      const boardedPassengersByCabin = decodeCabinNumbersTuple(rowRaw[17], `${rowLabel}[17]`);
      const legRevenueCentsByCabin = decodeCabinBigIntsTuple(rowRaw[18], `${rowLabel}[18]`);
      const acIdIdx = rowRaw.length >= 20 ? asSafeInt(rowRaw[19], `${rowLabel}[19]`, -1) : -1;

      const aircraftTypeId =
        isV1Positioning && acTypeIdx >= 0
          ? asAircraftTypeId(lookupStr(acTypeIdx, `${rowLabel}[13]`))
          : undefined;
      const aircraftId =
        isV1Positioning && acIdIdx >= 0
          ? asAircraftId(lookupStr(acIdIdx, `${rowLabel}[19]`))
          : undefined;
      const cabinConfig =
        isV1Positioning && cabinCfgIdx >= 0
          ? (() => {
              const cfg = cabinConfigsTable[cabinCfgIdx];
              if (!cfg) {
                throw new RangeError(
                  `${rowLabel}[14] cabinConfig index ${String(cabinCfgIdx)} out of bounds`,
                );
              }
              return cfg;
            })()
          : undefined;

      return {
        occurrenceId,
        serviceId,
        airlineId,
        originId,
        destinationId,
        departureMinute,
        arrivalMinute,
        offeredSeats,
        boardedPassengers,
        legRevenueCents,
        ...(ancCents > 0n ? { ancillaryRevenueCents: ancCents } : {}),
        legOperatingCostCents,
        ...(offeredSeatsByCabin !== undefined ? { offeredSeatsByCabin } : {}),
        ...(boardedPassengersByCabin !== undefined ? { boardedPassengersByCabin } : {}),
        ...(legRevenueCentsByCabin !== undefined ? { legRevenueCentsByCabin } : {}),
        ...(aircraftId !== undefined ? { aircraftId } : {}),
        ...(aircraftTypeId !== undefined ? { aircraftTypeId } : {}),
        ...(cabinConfig !== undefined ? { cabinConfig } : {}),
        ...(isV1Positioning && slackMinutes >= 0 ? { turnaroundSlackMinutes: slackMinutes } : {}),
        ...(ferryFlag === 1 ? { isFerry: true } : {}),
      };
    });
    if (rollingSettledLegs.length === 0) {
      rollingSettledLegs = undefined;
    }
  } else if (root.rollingSettledLegs !== undefined) {
    if (!Array.isArray(root.rollingSettledLegs)) {
      throw new TypeError('WorldState.rollingSettledLegs must be an array');
    }
    rollingSettledLegs = root.rollingSettledLegs.map((item, idx) => {
      const obj = asObj(item, `WorldState.rollingSettledLegs[${String(idx)}]`);
      const isFerry =
        obj.isFerry === undefined
          ? undefined
          : asBool(obj.isFerry, `WorldState.rollingSettledLegs[${String(idx)}].isFerry`);
      const offeredSeatsByCabin = parseOptionalReservedSeatsByCabin(
        obj.offeredSeatsByCabin,
        `WorldState.rollingSettledLegs[${String(idx)}].offeredSeatsByCabin`,
      );
      const boardedPassengersByCabin = parseOptionalReservedSeatsByCabin(
        obj.boardedPassengersByCabin,
        `WorldState.rollingSettledLegs[${String(idx)}].boardedPassengersByCabin`,
      );
      const rawRevByCabin = parseOptionalCabinFaresBigInt(
        obj.legRevenueCentsByCabin,
        `WorldState.rollingSettledLegs[${String(idx)}].legRevenueCentsByCabin`,
      );
      let legRevenueCentsByCabin: Partial<Record<CabinClass4, bigint>> | undefined;
      if (rawRevByCabin) {
        const filteredRev: Partial<Record<CabinClass4, bigint>> = {};
        let revCount = 0;
        for (const cls of CABIN_CLASS4_ORDER) {
          const val = rawRevByCabin[cls];
          if (val !== undefined && val > 0n) {
            filteredRev[cls] = val;
            revCount += 1;
          }
        }
        if (revCount > 0) {
          legRevenueCentsByCabin = filteredRev;
        }
      }
      return {
        occurrenceId: asOccurrenceId(
          asNonEmptyStr(
            obj.occurrenceId,
            `WorldState.rollingSettledLegs[${String(idx)}].occurrenceId`,
          ),
        ),
        serviceId: asServiceId(
          asNonEmptyStr(obj.serviceId, `WorldState.rollingSettledLegs[${String(idx)}].serviceId`),
        ),
        airlineId: asAirlineId(
          asNonEmptyStr(obj.airlineId, `WorldState.rollingSettledLegs[${String(idx)}].airlineId`),
        ),
        originId: asAirportId(
          asNonEmptyStr(obj.originId, `WorldState.rollingSettledLegs[${String(idx)}].originId`),
        ),
        destinationId: asAirportId(
          asNonEmptyStr(
            obj.destinationId,
            `WorldState.rollingSettledLegs[${String(idx)}].destinationId`,
          ),
        ),
        departureMinute: asSimMin(
          obj.departureMinute,
          `WorldState.rollingSettledLegs[${String(idx)}].departureMinute`,
        ),
        arrivalMinute: asSimMin(
          obj.arrivalMinute,
          `WorldState.rollingSettledLegs[${String(idx)}].arrivalMinute`,
        ),
        offeredSeats: asSafeInt(
          obj.offeredSeats,
          `WorldState.rollingSettledLegs[${String(idx)}].offeredSeats`,
          0,
        ),
        boardedPassengers: asSafeInt(
          obj.boardedPassengers,
          `WorldState.rollingSettledLegs[${String(idx)}].boardedPassengers`,
          0,
        ),
        legRevenueCents: asDecimalBigInt(
          obj.legRevenueCents,
          `WorldState.rollingSettledLegs[${String(idx)}].legRevenueCents`,
        ),
        ...(obj.ancillaryRevenueCents !== undefined
          ? (() => {
              const anc = asDecimalBigInt(
                obj.ancillaryRevenueCents,
                `WorldState.rollingSettledLegs[${String(idx)}].ancillaryRevenueCents`,
              );
              if (anc < 0n) {
                throw new RangeError(
                  `WorldState.rollingSettledLegs[${String(idx)}].ancillaryRevenueCents must be nonnegative`,
                );
              }
              return anc > 0n ? { ancillaryRevenueCents: anc } : {};
            })()
          : {}),
        legOperatingCostCents: asDecimalBigInt(
          obj.legOperatingCostCents,
          `WorldState.rollingSettledLegs[${String(idx)}].legOperatingCostCents`,
        ),
        ...(offeredSeatsByCabin !== undefined ? { offeredSeatsByCabin } : {}),
        ...(boardedPassengersByCabin !== undefined ? { boardedPassengersByCabin } : {}),
        ...(legRevenueCentsByCabin !== undefined ? { legRevenueCentsByCabin } : {}),
        ...(isV1Positioning && obj.aircraftTypeId !== undefined
          ? {
              aircraftTypeId: asAircraftTypeId(
                asNonEmptyStr(
                  obj.aircraftTypeId,
                  `WorldState.rollingSettledLegs[${String(idx)}].aircraftTypeId`,
                ),
              ),
            }
          : {}),
        ...(isV1Positioning && obj.cabinConfig !== undefined
          ? { cabinConfig: AircraftCabinConfigSchema.parse(obj.cabinConfig) }
          : {}),
        ...(isV1Positioning && obj.turnaroundSlackMinutes !== undefined
          ? {
              turnaroundSlackMinutes: asSafeInt(
                obj.turnaroundSlackMinutes,
                `WorldState.rollingSettledLegs[${String(idx)}].turnaroundSlackMinutes`,
                0,
              ),
            }
          : {}),
        ...(isFerry === true ? { isFerry: true } : {}),
      };
    });
    if (rollingSettledLegs.length === 0) {
      rollingSettledLegs = undefined;
    }
  }

  const pausedForBankruptcy =
    root.pausedForBankruptcy === undefined
      ? undefined
      : asBool(root.pausedForBankruptcy, 'WorldState.pausedForBankruptcy');

  return {
    worldId: asWorldId(asNonEmptyStr(root.worldId, 'WorldState.worldId')),
    ownerId: asNonEmptyStr(root.ownerId, 'WorldState.ownerId'),
    name: asNonEmptyStr(root.name, 'WorldState.name'),
    seed: asNonEmptyStr(root.seed, 'WorldState.seed'),
    rulesVersion: asNonEmptyStr(root.rulesVersion, 'WorldState.rulesVersion'),
    schemaVersion: asSafeInt(root.schemaVersion, 'WorldState.schemaVersion', 1),
    catalogId: asCatalogId(asNonEmptyStr(root.catalogId, 'WorldState.catalogId')),
    catalogVersion: asNonEmptyStr(root.catalogVersion, 'WorldState.catalogVersion'),
    currentVersion: asSafeInt(root.currentVersion, 'WorldState.currentVersion', 0),
    status: WorldStatusSchema.parse(root.status),
    clock,
    rng,
    settings,
    cohortGenerationWatermarkMinute: asSimMin(
      root.cohortGenerationWatermarkMinute,
      'WorldState.cohortGenerationWatermarkMinute',
    ),
    airlines,
    fleet,
    services,
    throughServices,
    schedules,
    occurrences,
    bookings,
    partnershipOffers,
    partnerships,
    eventQueue,
    settledIds,
    ...(eventSequenceCounter !== undefined ? { eventSequenceCounter } : {}),
    ...(weekAccumulator !== undefined ? { weekAccumulator } : {}),
    ...(rollingSettledLegs !== undefined ? { rollingSettledLegs } : {}),
    ...(pausedForBankruptcy !== undefined ? { pausedForBankruptcy } : {}),
  };
}
