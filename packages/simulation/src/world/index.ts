import {
  AIRLINE_DESIGNATOR_CODE_REGEX,
  CARRIER_POSITIONING_MODES,
  DEFAULT_AIRLINE_POLICY,
  DEFAULT_PREMIUMNESS_REPUTATION_BPS,
  DEFAULT_SATISFACTION_REPUTATION_BPS,
  DEFAULT_STAFF_PROFICIENCY_BPS,
  MAX_AI_RIVAL_COUNT,
  MIN_AI_RIVAL_COUNT,
  WORLD_CLOCK_MODES,
  asSimMinute,
  compareCodepoint,
  createSeededRng,
  requiresWeeklyBaseMaintenanceWindow,
  resolveCarrierPositioningMode,
  resolveWorldClockMode,
  type AircraftCabinConfig,
  type AircraftId,
  type AircraftTypeId,
  type AirlineId,
  type AirlinePolicyState,
  type AirportId,
  type BookingId,
  type CabinClass4,
  type CabinFaresBigIntCents,
  type CabinFaresCents,
  type CarrierPositioningMode,
  type CatalogId,
  type CohortId,
  type CommandBatch,
  type Difficulty,
  type EventId,
  type FlightLineId,
  type FlightLineThroughDraftFare,
  type FlightLineTimeReference,
  type OccurrenceId,
  type OfferId,
  type PartnershipId,
  type PendingTailTransition,
  type RevisionId,
  type RngStateSnapshot,
  type RotationId,
  type ScheduleRevision,
  type ServiceId,
  type SimMinute,
  type TailOperationalState,
  type ThroughServiceId,
  type WorldClockMode,
  type WorldId,
  type WorldStatus,
} from '@airline-tycoon/shared';

export {
  requiresWeeklyBaseMaintenanceWindow,
  resolveCarrierPositioningMode,
  resolveWorldClockMode,
  type CarrierPositioningMode,
  type WorldClockMode,
};
import {
  EVENT_PRIORITY,
  RULES_VERSION,
  STATE_SCHEMA_VERSION,
  WORLD_EPOCH_MINUTE,
  type EventPriorityCode,
} from '../clock/index.js';
import {
  createEmptyLedgerBalances,
  postInitialEquityFunding,
  type AirlineLedgerBalances,
  type SimulationLedgerEntry,
} from '../ledger/index.js';

/** Default starting cash ($100m = 10,000,000,000 cents, GAME_DESIGN.md §2). */
export const DEFAULT_STARTING_CASH_CENTS = 10_000_000_000n;
export const DEFAULT_MAX_PARTNERS_PER_AIRLINE = 3;

export interface WorldSettings {
  readonly maxPartnersPerAirline: number;
  /** Optional AI difficulty level persisted for checkpoint/import invariance (omitted in M1 worlds). */
  readonly difficulty?: Difficulty;
  /**
   * Optional Milestone 5 scale flag: when `true`, prunes settled completed booking manifests
   * and retired historical leg occurrences at weekly accounting close (`priority 30`).
   * Omitted on M1–M4 worlds so canonical replay hashes remain bit-identical.
   */
  readonly pruneCompletedBookings?: boolean;
  /**
   * Optional Milestone 5 scale flag: when `true`, coalesces accepted bookings in each booking epoch
   * into at most one `BookingManifestState` per active `(bookingEpochMinute, itineraryId)`,
   * summing `passengerCount` and exact per-cohort largest-remainder `legRevenueCents[k]`.
   * Omitted on M1–M4 worlds so canonical replay hashes remain bit-identical.
   */
  readonly coalesceEpochManifests?: boolean;
  /**
   * Optional multi-base establishment fee in cents (defaults to `DEFAULT_BASE_ESTABLISHMENT_COST_CENTS` = 1,500,000,000n).
   * Omitted on default worlds so canonical replay hashes remain bit-identical.
   */
  readonly baseEstablishmentCostCents?: bigint;
  /**
   * Optional additional weekly fixed overhead in cents for each operating base beyond Base #1
   * (defaults to `DEFAULT_EXTRA_BASE_WEEKLY_OVERHEAD_CENTS` = 250,000n).
   * Omitted on default worlds so canonical replay hashes remain bit-identical.
   */
  readonly extraBaseWeeklyOverheadCents?: bigint;
  /**
   * Optional multi-base AI expansion flag: when `true`, cash-rich AI rivals may establish
   * secondary operating bases within deterministic personality, cap, and cooldown bounds.
   * Omitted from canonical JSON when `undefined` or `false` so legacy/golden replay hashes stay bit-identical.
   */
  readonly allowAiBaseExpansion?: boolean;
  /**
   * Optional configured AI rival count (`0..200`, `ADR 0017 §2.1`).
   * Omitted from canonical JSON when `undefined` so historical replay hashes stay bit-identical.
   */
  readonly aiCount?: number;
  /**
   * Optional clock & maintenance regime (`ADR 0015`): `'realtime'` for live single-player worlds
   * (Continuous Line Maintenance without a `>= 420m` weekly base maintenance gap), or `'weekly'`
   * for legacy turn-based saves and golden replay fixtures. Omitted from canonical JSON when
   * `undefined` or `'weekly'` so historical replay hashes remain bit-identical.
   */
  readonly clockMode?: WorldClockMode;
  /**
   * Optional carrier-positioning & brand physics regime (`ADR 0016`): `'v1'` enables decoupled
   * `(maintenanceFamily, cockpitGroup)` fleet commonality, company-wide salary & proficiency,
   * meal/luggage ancillaries, and `Premiumness`/`Satisfaction` reputations; `'legacy'` (default when
   * omitted) preserves exact historical replay hashes (`eef44bca...`, `58ee058a...`).
   */
  readonly carrierPositioningMode?: CarrierPositioningMode;
}

export interface SimulationClockCursor {
  readonly simMinute: SimMinute;
  readonly phase: EventPriorityCode;
  readonly sequence: number;
}

export type AirlineStatus = 'active' | 'distressed' | 'bankrupt';

export interface FlightLineState {
  readonly id: FlightLineId;
  readonly flightNumberPrefix: string;
  readonly legFlightNumbers: readonly string[];
  readonly baseId: AirportId;
  readonly stopAirportIds: readonly AirportId[];
  readonly aircraftTypeId: AircraftTypeId;
  readonly timeReference: FlightLineTimeReference;
  readonly departureMinute: number;
  readonly legDwellMinutes: readonly number[];
  readonly legExtraFlightMinutes?: readonly number[];
  readonly repeatsPerDay?: number;
  readonly activeWeekdays: readonly number[];
  readonly legServiceIds: readonly ServiceId[];
  readonly cabinFaresCents?: CabinFaresCents;
  readonly throughDraftFares: readonly FlightLineThroughDraftFare[];
}

export interface AirlineDisruptionRecord {
  readonly atMinute: SimMinute;
  readonly voidedPassengers: number;
}

export interface AirlineState {
  readonly id: AirlineId;
  readonly name: string;
  /** Optional 2-character `[A-Z0-9]{2}` IATA-style designator (`ADR 0017 §2.1.2`); omitted in `'legacy'`. */
  readonly code?: string;
  /** Optional perceptual `#RRGGBB` brand/highlight color (`ADR 0017 §2.1.2`); omitted in `'legacy'`. */
  readonly brandColorHex?: string;
  readonly isHuman: boolean;
  readonly homeAirportId: AirportId;
  readonly operatingBaseIds: readonly AirportId[];
  readonly status: AirlineStatus;
  readonly ledger: AirlineLedgerBalances;
  /**
   * Optional airline-private Flight Line commercial/timing templates (`ADR 0013`).
   * Omitted when empty so canonical world hashes for M1–M5 worlds remain bit-identical.
   */
  readonly flightLines?: Readonly<Record<string, FlightLineState>>;
  /** `ADR 0016` airline policy (`salaryTier` is actor-private; service/luggage standards are public). */
  readonly policy?: AirlinePolicyState;
  /** Actor-private timestamp of the latest `SetAirlinePolicy` mutation (`10,080m` cooldown). */
  readonly lastPolicyChangeMinute?: SimMinute;
  /** Actor-private company-wide staff proficiency in basis points (`0..10,000`, default `7,000`). */
  readonly staffProficiencyBps?: number;
  /** Public brand luxury & soft-product reputation in basis points (`0..10,000`, default `5,000`). */
  readonly premiumnessReputationBps?: number;
  /** Public operational reliability & value reputation in basis points (`0..10,000`, default `7,000`). */
  readonly satisfactionReputationBps?: number;
  /** Rolling 7-day abrupt booked-passenger cancellation records (`Satisfaction` disruption penalty). */
  readonly recentDisruptions?: readonly AirlineDisruptionRecord[];
}

export function getEffectiveAirlinePolicy(
  airline: Pick<AirlineState, 'policy'> | undefined,
): AirlinePolicyState {
  return airline?.policy ?? DEFAULT_AIRLINE_POLICY;
}

export function getEffectiveStaffProficiencyBps(
  airline: Pick<AirlineState, 'staffProficiencyBps'> | undefined,
): number {
  return airline?.staffProficiencyBps ?? DEFAULT_STAFF_PROFICIENCY_BPS;
}

export function getEffectivePremiumnessReputationBps(
  airline: Pick<AirlineState, 'premiumnessReputationBps'> | undefined,
): number {
  return airline?.premiumnessReputationBps ?? DEFAULT_PREMIUMNESS_REPUTATION_BPS;
}

export function getEffectiveSatisfactionReputationBps(
  airline: Pick<AirlineState, 'satisfactionReputationBps'> | undefined,
): number {
  return airline?.satisfactionReputationBps ?? DEFAULT_SATISFACTION_REPUTATION_BPS;
}

/**
 * Returns the airline's active operating bases, falling back to `[airline.homeAirportId]`
 * for backward compatibility with unnormalized legacy objects.
 */
export function getAirlineOperatingBaseIds(
  airline: Pick<AirlineState, 'homeAirportId'> & { readonly operatingBaseIds?: readonly AirportId[] },
): readonly AirportId[] {
  return airline.operatingBaseIds ?? [airline.homeAirportId];
}

export type AircraftLifecycle = 'active' | 'retiring' | 'sold';

export interface AircraftState {
  readonly id: AircraftId;
  readonly ownerAirlineId: AirlineId;
  readonly typeId: AircraftTypeId;
  readonly maintenanceBaseId: AirportId;
  readonly currentAirportId: AirportId;
  readonly lifecycle: AircraftLifecycle;
  readonly purchasePriceCents: bigint;
  readonly accumulatedDepreciationCents: bigint;
  readonly purchasedAtMinute: SimMinute;
  readonly groundOccupancyUntilMinute: SimMinute;
  readonly retirementEffectiveMinute: SimMinute | null;
  readonly saleSettlementId: string | null;
  readonly inFlightOccurrenceId?: OccurrenceId | null;
  readonly ageWeeks?: number;
  readonly cabinConfig?: AircraftCabinConfig;
  readonly rebasedAtMinute?: SimMinute;
  readonly pendingTransition?: PendingTailTransition;
}

/**
 * Resolves the authoritative real-time operational state of an aircraft at `simMinute` (`ADR 0015 §4.1`).
 */
export function resolveTailOperationalState(
  aircraft: Pick<
    AircraftState,
    'inFlightOccurrenceId' | 'currentAirportId' | 'maintenanceBaseId' | 'groundOccupancyUntilMinute'
  >,
  simMinute: SimMinute | number,
): TailOperationalState {
  if (aircraft.inFlightOccurrenceId !== undefined && aircraft.inFlightOccurrenceId !== null) {
    return 'in_flight';
  }
  if (aircraft.currentAirportId !== aircraft.maintenanceBaseId) {
    return 'turnaround_outstation';
  }
  if (Number(simMinute) < Number(aircraft.groundOccupancyUntilMinute)) {
    return 'turnaround_at_base';
  }
  return 'idle_at_base';
}

export type ServiceLifecycle = 'active' | 'discontinuing' | 'discontinued';

export interface FareSnapshot {
  readonly fareCents: bigint;
  readonly effectiveAtMinute: SimMinute;
}

export interface CommercialServiceState {
  readonly id: ServiceId;
  readonly airlineId: AirlineId;
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly fareCents: bigint;
  readonly cabinFaresCents?: CabinFaresBigIntCents;
  readonly maxBoardedPassengers?: number;
  readonly fareHistory: readonly FareSnapshot[];
  readonly lifecycle: ServiceLifecycle;
  readonly discontinueEffectiveMinute: SimMinute | null;
}

export interface ThroughServiceState {
  readonly id: ThroughServiceId;
  readonly airlineId: AirlineId;
  readonly legServiceIds: readonly ServiceId[];
  readonly fareCents: bigint;
  readonly cabinFaresCents?: CabinFaresBigIntCents;
  readonly maxBoardedPassengers?: number;
  readonly fareHistory: readonly FareSnapshot[];
  readonly lifecycle: ServiceLifecycle;
  readonly discontinueEffectiveMinute: SimMinute | null;
}

export interface AircraftScheduleState {
  readonly aircraftId: AircraftId;
  readonly activeRevision: ScheduleRevision | null;
  readonly pendingRevisions: readonly ScheduleRevision[];
  readonly archivedRevisions?: readonly ScheduleRevision[];
}

export interface ScheduledLegState {
  readonly id: OccurrenceId;
  readonly rotationId: RotationId;
  readonly revisionId: RevisionId;
  readonly legId: string;
  readonly absoluteRotationStartWeek: number;
  readonly serviceId: ServiceId;
  readonly aircraftId: AircraftId;
  readonly operatingAirlineId: AirlineId;
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly departureMinute: SimMinute;
  readonly arrivalMinute: SimMinute;
  readonly reservedDwellAfterArrivalMinutes: number;
  readonly capacity: number;
  readonly reservedSeats: number;
  readonly reservedSeatsByCabin?: Partial<Readonly<Record<CabinClass4, number>>>;
  readonly frozen: boolean;
  readonly isFerry?: boolean;
}

export type ConnectionKind = 'through' | 'same-airline' | 'partner' | 'self-transfer';
export type PassengerSegment = 'leisure' | 'business' | 'premium';
export type BookingLifecycleStatus = 'booked' | 'inTransit' | 'completed';

export interface PassengerItineraryState {
  readonly id: string;
  readonly nestOwnerAirlineId: AirlineId;
  readonly legOccurrenceIds: readonly OccurrenceId[];
  readonly connectionKinds: readonly ConnectionKind[];
  readonly totalFareCents: bigint;
  readonly departureMinute: SimMinute;
  readonly arrivalMinute: SimMinute;
  readonly cabinClass?: CabinClass4;
}

export interface BookingManifestState {
  readonly id: BookingId;
  readonly cohortId: CohortId;
  readonly itinerary: PassengerItineraryState;
  readonly passengerCount: number;
  readonly segment: PassengerSegment;
  readonly legRevenueCents: readonly bigint[];
  readonly settledLegOccurrenceIds: readonly OccurrenceId[];
  readonly status: BookingLifecycleStatus;
}

export type PartnershipOfferStatus = 'pending' | 'accepted' | 'rejected' | 'expired';

export interface PartnershipOfferState {
  readonly id: OfferId;
  readonly fromAirlineId: AirlineId;
  readonly toAirlineId: AirlineId;
  readonly proposedAtMinute: SimMinute;
  readonly status: PartnershipOfferStatus;
}

export interface PartnershipState {
  readonly id: PartnershipId;
  readonly airlineAId: AirlineId;
  readonly airlineBId: AirlineId;
  readonly effectiveFromMinute: SimMinute;
  readonly effectiveUntilMinute: SimMinute | null;
}

export type QueuedEventKind =
  | 'departure'
  | 'arrival'
  | 'demand_refresh'
  | 'ai_planning'
  | 'accounting_close'
  | 'command_batch'
  | 'revision_activation'
  | 'service_discontinuation'
  | 'aircraft_retirement'
  | 'tail_transition';

export interface QueuedSimulationEvent {
  readonly id: EventId;
  readonly kind: QueuedEventKind;
  readonly simMinute: SimMinute;
  readonly priority: EventPriorityCode;
  readonly sequence: number;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface AircraftRetirementEvent {
  readonly kind: 'aircraft_retirement';
  readonly id: EventId;
  readonly aircraftId: AircraftId;
  readonly simMinute: SimMinute;
  readonly sequence: number;
}

export interface WeeklyAirlineMetricsBucket {
  readonly offeredSeats: bigint;
  readonly boardedSeats: bigint;
  readonly rpkMeters: bigint;
  readonly askMeters: bigint;
  readonly legRevenueCents: bigint;
  readonly ancillaryRevenueCents?: bigint;
  readonly legOperatingCostCents: bigint;
  readonly disposalGainOrLossCents: bigint;
  readonly blockMinutesFlown: number;
  readonly flightsCompleted: number;
  readonly baseReturns: number;
  readonly localPassengers: bigint;
  readonly throughPassengers: bigint;
  readonly transferPassengers: bigint;
  readonly completedOdTrips: bigint;
  readonly departuresByAirport: Readonly<Record<string, number>>;
  readonly completedOdTripsByMarket: Readonly<Record<string, bigint>>;
}

export interface WeeklyMetricsAccumulator {
  readonly weekIndex: number;
  readonly byAirline: Readonly<Record<string, WeeklyAirlineMetricsBucket>>;
}

/**
 * Non-authoritative operational metadata excluded from canonical state hashes.
 */
export interface WorldOperationalMeta {
  readonly claimToken?: string | null;
  readonly lastCommittedAtIso?: string;
  readonly workerInstanceId?: string;
  readonly lastAiDecisionLogs?: readonly unknown[];
}

export interface RollingSettledLegRecord {
  readonly occurrenceId: OccurrenceId;
  readonly serviceId: ServiceId;
  readonly airlineId: AirlineId;
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly departureMinute: SimMinute;
  readonly arrivalMinute: SimMinute;
  readonly offeredSeats: number;
  readonly boardedPassengers: number;
  readonly legRevenueCents: bigint;
  readonly ancillaryRevenueCents?: bigint;
  readonly legOperatingCostCents: bigint;
  readonly offeredSeatsByCabin?: Partial<Readonly<Record<CabinClass4, number>>>;
  readonly boardedPassengersByCabin?: Partial<Readonly<Record<CabinClass4, number>>>;
  readonly legRevenueCentsByCabin?: Partial<Readonly<Record<CabinClass4, bigint>>>;
  readonly aircraftId?: AircraftId;
  readonly aircraftTypeId?: AircraftTypeId;
  readonly cabinConfig?: AircraftCabinConfig;
  readonly turnaroundSlackMinutes?: number;
  readonly isFerry?: boolean;
}

export interface WorldState {
  readonly worldId: WorldId;
  readonly ownerId: string;
  readonly name: string;
  readonly seed: string;
  readonly rulesVersion: string;
  readonly schemaVersion: number;
  readonly catalogId: CatalogId;
  readonly catalogVersion: string;
  readonly currentVersion: number;
  readonly status: WorldStatus;
  readonly clock: SimulationClockCursor;
  readonly rng: RngStateSnapshot;
  readonly settings: WorldSettings;
  readonly cohortGenerationWatermarkMinute: SimMinute;
  readonly airlines: Readonly<Record<string, AirlineState>>;
  readonly fleet: Readonly<Record<string, AircraftState>>;
  readonly services: Readonly<Record<string, CommercialServiceState>>;
  readonly throughServices: Readonly<Record<string, ThroughServiceState>>;
  readonly schedules: Readonly<Record<string, AircraftScheduleState>>;
  readonly occurrences: Readonly<Record<string, ScheduledLegState>>;
  readonly bookings: Readonly<Record<string, BookingManifestState>>;
  readonly partnershipOffers: Readonly<Record<string, PartnershipOfferState>>;
  readonly partnerships: Readonly<Record<string, PartnershipState>>;
  readonly eventQueue: readonly QueuedSimulationEvent[];
  readonly settledIds: readonly string[];
  readonly eventSequenceCounter?: number;
  readonly weekAccumulator?: WeeklyMetricsAccumulator;
  readonly rollingSettledLegs?: readonly RollingSettledLegRecord[];
  readonly pausedForBankruptcy?: boolean;
  readonly operationalMeta?: WorldOperationalMeta;
}

export interface WorldStateHeader {
  readonly worldId: WorldId;
  readonly rulesVersion: string;
  readonly schemaVersion: number;
  readonly catalogId: CatalogId;
  readonly simMinute: SimMinute;
  readonly currentVersion: number;
  readonly status: WorldStatus;
  readonly rng: RngStateSnapshot;
  readonly settings: WorldSettings;
}

export interface StepInput {
  readonly state: WorldStateHeader;
  readonly commands: readonly CommandBatch[];
  readonly targetMinute: SimMinute;
}

export function extractWorldStateHeader(state: WorldState): WorldStateHeader {
  return {
    worldId: state.worldId,
    rulesVersion: state.rulesVersion,
    schemaVersion: state.schemaVersion,
    catalogId: state.catalogId,
    simMinute: state.clock.simMinute,
    currentVersion: state.currentVersion,
    status: state.status,
    rng: state.rng,
    settings: state.settings,
  };
}

export interface InitialAirlineSeed {
  readonly id: AirlineId;
  readonly name: string;
  readonly code?: string;
  readonly brandColorHex?: string;
  readonly isHuman: boolean;
  readonly homeAirportId: AirportId;
  readonly operatingBaseIds?: readonly AirportId[];
  readonly startingCashCents?: bigint;
}

export interface CreateInitialWorldStateInput {
  readonly worldId: WorldId;
  readonly ownerId: string;
  readonly name: string;
  readonly seed: string;
  readonly catalogId: CatalogId;
  readonly catalogVersion: string;
  readonly maxPartnersPerAirline?: number;
  readonly difficulty?: Difficulty;
  readonly pruneCompletedBookings?: boolean;
  readonly coalesceEpochManifests?: boolean;
  readonly baseEstablishmentCostCents?: bigint;
  readonly extraBaseWeeklyOverheadCents?: bigint;
  readonly allowAiBaseExpansion?: boolean;
  readonly aiCount?: number;
  readonly clockMode?: WorldClockMode;
  readonly carrierPositioningMode?: CarrierPositioningMode;
  readonly airlines: readonly InitialAirlineSeed[];
}

export interface InitialWorldStateResult {
  readonly state: WorldState;
  readonly ledgerEntries: readonly SimulationLedgerEntry[];
}

export function createInitialWorldState(input: CreateInitialWorldStateInput): InitialWorldStateResult {
  const maxPartnersPerAirline = input.maxPartnersPerAirline ?? DEFAULT_MAX_PARTNERS_PER_AIRLINE;
  if (!Number.isInteger(maxPartnersPerAirline) || maxPartnersPerAirline < 0) {
    throw new RangeError(`maxPartnersPerAirline must be a nonnegative integer, received ${String(maxPartnersPerAirline)}`);
  }

  if (input.baseEstablishmentCostCents !== undefined && input.baseEstablishmentCostCents < 0n) {
    throw new RangeError(
      `baseEstablishmentCostCents must be nonnegative, received ${input.baseEstablishmentCostCents.toString()}`,
    );
  }
  if (input.extraBaseWeeklyOverheadCents !== undefined && input.extraBaseWeeklyOverheadCents < 0n) {
    throw new RangeError(
      `extraBaseWeeklyOverheadCents must be nonnegative, received ${input.extraBaseWeeklyOverheadCents.toString()}`,
    );
  }

  const rawClockMode: unknown = input.clockMode;
  if (rawClockMode !== undefined && !WORLD_CLOCK_MODES.includes(rawClockMode as WorldClockMode)) {
    throw new RangeError(
      `clockMode must be "realtime" | "weekly", received ${JSON.stringify(rawClockMode)}`,
    );
  }
  const rawCarrierMode: unknown = input.carrierPositioningMode;
  if (
    rawCarrierMode !== undefined &&
    !CARRIER_POSITIONING_MODES.includes(rawCarrierMode as CarrierPositioningMode)
  ) {
    throw new RangeError(
      `carrierPositioningMode must be "legacy" | "v1", received ${JSON.stringify(rawCarrierMode)}`,
    );
  }
  if (
    input.aiCount !== undefined &&
    (!Number.isInteger(input.aiCount) ||
      input.aiCount < MIN_AI_RIVAL_COUNT ||
      input.aiCount > MAX_AI_RIVAL_COUNT)
  ) {
    throw new RangeError(
      `aiCount must be an integer in [${String(MIN_AI_RIVAL_COUNT)}, ${String(MAX_AI_RIVAL_COUNT)}], received ${String(input.aiCount)}`,
    );
  }
  const isV1Positioning = rawCarrierMode === 'v1';

  const rng = createSeededRng(input.seed);
  const airlines: Record<string, AirlineState> = {};
  const ledgerEntries: SimulationLedgerEntry[] = [];
  const settledIds: string[] = [];

  for (const seedAirline of input.airlines) {
    if (airlines[seedAirline.id] !== undefined) {
      throw new RangeError(`Duplicate initial airline id: "${seedAirline.id}"`);
    }
    const rawBases = seedAirline.operatingBaseIds ?? [seedAirline.homeAirportId];
    if (rawBases.length === 0) {
      throw new RangeError(`Initial airline "${seedAirline.id}" operatingBaseIds cannot be empty`);
    }
    const uniqueBases = new Set(rawBases);
    if (uniqueBases.size !== rawBases.length) {
      throw new RangeError(`Initial airline "${seedAirline.id}" operatingBaseIds contains duplicates`);
    }
    const operatingBaseIds = [...rawBases].sort(compareCodepoint);
    const startingCash = seedAirline.startingCashCents ?? DEFAULT_STARTING_CASH_CENTS;
    const settlementId = `init:${seedAirline.id}`;
    const funded = postInitialEquityFunding({
      airlineId: seedAirline.id,
      balances: createEmptyLedgerBalances(),
      amountCents: startingCash,
      settlementId,
    });
    let normalizedCode: string | undefined;
    if (isV1Positioning && seedAirline.code !== undefined) {
      const cleanCode = seedAirline.code.trim().toUpperCase();
      if (!AIRLINE_DESIGNATOR_CODE_REGEX.test(cleanCode)) {
        throw new RangeError(
          `Initial airline "${seedAirline.id}" code "${seedAirline.code}" must match /^[A-Z0-9]{2}$/`,
        );
      }
      normalizedCode = cleanCode;
    }
    let normalizedBrandHex: string | undefined;
    if (isV1Positioning && seedAirline.brandColorHex !== undefined) {
      const cleanHex = seedAirline.brandColorHex.trim().toUpperCase();
      if (!/^#[0-9A-F]{6}$/.test(cleanHex)) {
        throw new RangeError(
          `Initial airline "${seedAirline.id}" brandColorHex "${seedAirline.brandColorHex}" must match /^#[0-9A-Fa-f]{6}$/`,
        );
      }
      normalizedBrandHex = cleanHex;
    }
    airlines[seedAirline.id] = {
      id: seedAirline.id,
      name: seedAirline.name,
      ...(normalizedCode !== undefined ? { code: normalizedCode } : {}),
      ...(normalizedBrandHex !== undefined ? { brandColorHex: normalizedBrandHex } : {}),
      isHuman: seedAirline.isHuman,
      homeAirportId: seedAirline.homeAirportId,
      operatingBaseIds,
      status: 'active',
      ledger: funded.balances,
      ...(isV1Positioning
        ? {
            policy: { ...DEFAULT_AIRLINE_POLICY },
            staffProficiencyBps: DEFAULT_STAFF_PROFICIENCY_BPS,
            premiumnessReputationBps: DEFAULT_PREMIUMNESS_REPUTATION_BPS,
            satisfactionReputationBps: DEFAULT_SATISFACTION_REPUTATION_BPS,
          }
        : {}),
    };
    ledgerEntries.push(...funded.entries);
    settledIds.push(settlementId);
  }

  const state: WorldState = {
    worldId: input.worldId,
    ownerId: input.ownerId,
    name: input.name,
    seed: input.seed,
    rulesVersion: RULES_VERSION,
    schemaVersion: STATE_SCHEMA_VERSION,
    catalogId: input.catalogId,
    catalogVersion: input.catalogVersion,
    currentVersion: 0,
    status: 'READY',
    clock: {
      simMinute: WORLD_EPOCH_MINUTE,
      phase: EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING,
      sequence: 0,
    },
    rng: rng.snapshot(),
    settings: {
      maxPartnersPerAirline,
      ...(input.difficulty !== undefined ? { difficulty: input.difficulty } : {}),
      ...(input.pruneCompletedBookings !== undefined
        ? { pruneCompletedBookings: input.pruneCompletedBookings }
        : {}),
      ...(input.coalesceEpochManifests !== undefined
        ? { coalesceEpochManifests: input.coalesceEpochManifests }
        : {}),
      ...(input.baseEstablishmentCostCents !== undefined
        ? { baseEstablishmentCostCents: input.baseEstablishmentCostCents }
        : {}),
      ...(input.extraBaseWeeklyOverheadCents !== undefined
        ? { extraBaseWeeklyOverheadCents: input.extraBaseWeeklyOverheadCents }
        : {}),
      ...(input.allowAiBaseExpansion === true ? { allowAiBaseExpansion: true } : {}),
      ...(input.aiCount !== undefined ? { aiCount: input.aiCount } : {}),
      ...(input.clockMode === 'realtime' ? { clockMode: 'realtime' as const } : {}),
      ...(isV1Positioning ? { carrierPositioningMode: 'v1' as const } : {}),
    },
    cohortGenerationWatermarkMinute: asSimMinute(0),
    airlines,
    fleet: {},
    services: {},
    throughServices: {},
    schedules: {},
    occurrences: {},
    bookings: {},
    partnershipOffers: {},
    partnerships: {},
    eventQueue: [],
    settledIds,
  };

  return { state, ledgerEntries };
}

export * from './canonical.js';
export * from './serde.js';
export * from './invariants.js';
export * from './publicProjection.js';
export * from './rivalGenerator.js';
