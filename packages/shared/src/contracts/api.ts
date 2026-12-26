import { z } from 'zod';
import {
  AircraftIdSchema,
  AircraftTypeIdSchema,
  AirlineIdSchema,
  AirportIdSchema,
  BatchIdSchema,
  CatalogIdSchema,
  CommandIdSchema,
  JobIdSchema,
  OccurrenceIdSchema,
  OfferIdSchema,
  PartnershipIdSchema,
  RevisionIdSchema,
  RotationIdSchema,
  SaveIdSchema,
  ServiceIdSchema,
  ThroughServiceIdSchema,
  WorldIdSchema,
  type AirportId,
} from '../ids/index.js';
import { compareCodepoint } from '../units/index.js';
import {
  CommandBatchSchema,
  FlightLineTemplateObjectSchema,
  FlightLineThroughDraftFareSchema,
  PendingTailTransitionSchema,
  ScheduleRevisionSchema,
} from '../commands/index.js';
import {
  AircraftCabinConfigSchema,
  AircraftTypeFixtureSchema,
  AirlinePolicyStateSchema,
  AirportFixtureObjectSchema,
  BatchStatusSchema,
  CabinClass4BigIntStringSchema,
  CabinClass4CountsSchema,
  CabinClass4LoadFactorBpsSchema,
  CabinFaresCentsStringSchema,
  CarrierPositioningModeSchema,
  EconomyLuggagePolicySchema,
  EconomyMealPolicySchema,
  ErrorCodeSchema,
  JobStatusSchema,
  PremiumCabinServiceStandardSchema,
  RealtimeSpeedMultiplierSchema,
  TailOperationalStateSchema,
  WorldClockModeSchema,
  WorldStatusSchema,
} from './core.js';

export const DecimalBigIntStringSchema = z.string().regex(/^-?[0-9]+$/);
export const DifficultySchema = z.enum(['easy', 'normal', 'hard']);
export type Difficulty = z.infer<typeof DifficultySchema>;

export const AirlineStatusSchema = z.enum(['active', 'distressed', 'bankrupt']);
export const ServiceLifecycleSchema = z.enum(['active', 'discontinuing', 'discontinued']);
export const AircraftLifecycleSchema = z.enum(['active', 'retiring', 'sold']);

// ---------------------------------------------------------------------------
// POST /api/v1/worlds, GET /api/v1/worlds, GET /api/v1/worlds/:id
// ---------------------------------------------------------------------------

export const AirlineDesignatorCodeSchema = z.string().regex(/^[A-Z0-9]{2}$/);
export const AirlineBrandColorHexSchema = z.string().regex(/^#[0-9A-Fa-f]{6}$/);
export const MIN_AI_RIVAL_COUNT = 0;
export const MAX_AI_RIVAL_COUNT = 200;
export const DEFAULT_API_AI_RIVAL_COUNT = 5;

export const CreateWorldRequestSchema = z.object({
  seed: z.string().trim().min(1).max(128),
  name: z.string().trim().min(1).max(120),
  airlineName: z.string().trim().min(1).max(120).optional(),
  homeAirportId: AirportIdSchema,
  difficulty: DifficultySchema.default('normal'),
  aiCount: z.number().int().min(MIN_AI_RIVAL_COUNT).max(MAX_AI_RIVAL_COUNT).optional(),
  maxPartnersPerAirline: z.number().int().min(0).max(10).default(3),
  startingCashCents: DecimalBigIntStringSchema.optional(),
  catalogId: CatalogIdSchema.optional(),
  pruneCompletedBookings: z.boolean().optional(),
  coalesceEpochManifests: z.boolean().optional(),
  allowAiBaseExpansion: z.boolean().optional(),
  clockMode: WorldClockModeSchema.optional(),
  carrierPositioningMode: CarrierPositioningModeSchema.optional(),
  autosaveEnabled: z.boolean().optional(),
});
export type CreateWorldRequest = z.infer<typeof CreateWorldRequestSchema>;

export const WorldBatchStatusSummarySchema = z.object({
  batchId: BatchIdSchema,
  airlineId: AirlineIdSchema,
  expectedVersion: z.number().int().min(0),
  queueOrder: z.number().int().min(0).optional(),
  planRevision: z.number().int().min(1).optional(),
  label: z.string().nullable().optional(),
  status: BatchStatusSchema,
  appliedVersion: z.number().int().min(0).nullable(),
  outcome: z.unknown().nullable(),
});
export type WorldBatchStatusSummary = z.infer<typeof WorldBatchStatusSummarySchema>;

export const FleetCommonalitySummarySchema = z.object({
  activeAircraftCount: z.number().int().min(0),
  activeModelCount: z.number().int().min(0),
  activeMaintenanceFamilyCount: z.number().int().min(0),
  activeCockpitGroupCount: z.number().int().min(0),
  maintCommonalityMultiplierBps: z.number().int().min(0),
  crewCommonalityMultiplierBps: z.number().int().min(0),
});
export type FleetCommonalitySummary = z.infer<typeof FleetCommonalitySummarySchema>;

export const PlayerAirlineSummarySchema = z.object({
  id: AirlineIdSchema,
  name: z.string().min(1),
  code: AirlineDesignatorCodeSchema.optional(),
  brandColorHex: AirlineBrandColorHexSchema.optional(),
  homeAirportId: AirportIdSchema,
  operatingBaseIds: z.array(AirportIdSchema),
  status: AirlineStatusSchema,
  cashCents: DecimalBigIntStringSchema,
  equityCents: DecimalBigIntStringSchema,
  fleetCount: z.number().int().min(0),
  activeServiceCount: z.number().int().min(0),
  activeThroughServiceCount: z.number().int().min(0),
  activePartnerCount: z.number().int().min(0),
  policy: AirlinePolicyStateSchema.optional(),
  lastPolicyChangeMinute: z.number().int().min(0).nullable().optional(),
  staffProficiencyBps: z.number().int().min(0).max(10_000).optional(),
  premiumnessReputationBps: z.number().int().min(0).max(10_000).optional(),
  satisfactionReputationBps: z.number().int().min(0).max(10_000).optional(),
  fleetCommonality: FleetCommonalitySummarySchema.optional(),
});
export type PlayerAirlineSummary = z.infer<typeof PlayerAirlineSummarySchema>;

/**
 * Public-only rival airline summary: strictly excludes private cash, ledger, costs,
 * hidden plans, internal `salaryTier`, and internal `staffProficiencyBps`.
 */
export const PublicRivalSummarySchema = z.object({
  id: AirlineIdSchema,
  name: z.string().min(1),
  code: AirlineDesignatorCodeSchema.optional(),
  brandColorHex: AirlineBrandColorHexSchema.optional(),
  homeAirportId: AirportIdSchema,
  operatingBaseIds: z.array(AirportIdSchema),
  status: AirlineStatusSchema,
  fleetCount: z.number().int().min(0),
  activeServiceCount: z.number().int().min(0),
  activePartnerCount: z.number().int().min(0),
  economyLuggagePolicy: EconomyLuggagePolicySchema.optional(),
  economyMealPolicy: EconomyMealPolicySchema.optional(),
  premiumCabinServiceStandard: PremiumCabinServiceStandardSchema.optional(),
  premiumnessReputationBps: z.number().int().min(0).max(10_000).optional(),
  satisfactionReputationBps: z.number().int().min(0).max(10_000).optional(),
  activeModelCount: z.number().int().min(0).optional(),
  activeMaintenanceFamilyCount: z.number().int().min(0).optional(),
  activeCockpitGroupCount: z.number().int().min(0).optional(),
  fleetCommonality: FleetCommonalitySummarySchema.optional(),
});
export type PublicRivalSummary = z.infer<typeof PublicRivalSummarySchema>;

export const PendingBaseChangeViewSchema = z.object({
  kind: z.enum(['EstablishBase', 'CloseBase']),
  airportId: AirportIdSchema,
  batchId: BatchIdSchema,
});
export type PendingBaseChangeView = z.infer<typeof PendingBaseChangeViewSchema>;

export const PublicPartnershipViewSchema = z.object({
  id: PartnershipIdSchema,
  airlineAId: AirlineIdSchema,
  airlineBId: AirlineIdSchema,
  effectiveFromMinute: z.number().int().min(0),
  effectiveUntilMinute: z.number().int().min(0).nullable(),
  activeNow: z.boolean(),
});
export type PublicPartnershipView = z.infer<typeof PublicPartnershipViewSchema>;

export const OwnPartnershipOfferViewSchema = z.object({
  id: OfferIdSchema,
  fromAirlineId: AirlineIdSchema,
  toAirlineId: AirlineIdSchema,
  proposedAtMinute: z.number().int().min(0),
  status: z.enum(['pending', 'accepted', 'rejected', 'withdrawn', 'expired']),
  direction: z.enum(['incoming', 'outgoing']),
});
export type OwnPartnershipOfferView = z.infer<typeof OwnPartnershipOfferViewSchema>;

export const SaveSlotKindSchema = z.enum(['manual', 'autosave']);
export type SaveSlotKind = z.infer<typeof SaveSlotKindSchema>;

export const ClockStateSchema = z.object({
  paused: z.boolean(),
  speed: RealtimeSpeedMultiplierSchema,
  simMinute: z.number().int().min(0),
  stateVersion: z.number().int().min(0),
});
export type ClockState = z.infer<typeof ClockStateSchema>;

export const SetWorldClockRequestSchema = z
  .object({
    paused: z.boolean().optional(),
    speed: RealtimeSpeedMultiplierSchema.optional(),
  })
  .superRefine((val, ctx) => {
    if (val.paused === undefined && val.speed === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'SetWorldClockRequest requires at least one of paused or speed',
      });
    }
  });
export type SetWorldClockRequest = z.infer<typeof SetWorldClockRequestSchema>;

export const SetWorldClockResponseSchema = ClockStateSchema.extend({
  worldId: WorldIdSchema,
  checkpointFlushed: z.boolean(),
});
export type SetWorldClockResponse = z.infer<typeof SetWorldClockResponseSchema>;

export const Rolling7dAirlineFinancialsViewSchema = z.object({
  windowStartMinute: z.number().int().min(0),
  windowEndMinute: z.number().int().min(0),
  commercialDepartures: z.number().int().min(0),
  ferryDepartures: z.number().int().min(0),
  offeredSeats: DecimalBigIntStringSchema,
  boardedPassengers: DecimalBigIntStringSchema,
  loadFactorBps: z.number().int().min(0).max(10_000).nullable(),
  legRevenueCents: DecimalBigIntStringSchema,
  ticketRevenueCents: DecimalBigIntStringSchema.optional(),
  ancillaryRevenueCents: DecimalBigIntStringSchema.optional(),
  legOperatingCostCents: DecimalBigIntStringSchema,
  ferryOperatingCostCents: DecimalBigIntStringSchema,
  totalOperatingCostCents: DecimalBigIntStringSchema,
  flightContributionCents: DecimalBigIntStringSchema,
});
export type Rolling7dAirlineFinancialsView = z.infer<typeof Rolling7dAirlineFinancialsViewSchema>;

export const WorldSaveSlotSchema = z.object({
  saveId: SaveIdSchema,
  worldId: WorldIdSchema,
  slotKind: SaveSlotKindSchema,
  name: z.string().min(1).max(160),
  airlineName: z.string().min(1).max(160),
  operatingBaseIds: z.array(AirportIdSchema).optional(),
  simMinute: z.number().int().min(0),
  weekNumber: z.number().int().min(0),
  cashCents: DecimalBigIntStringSchema,
  fleetCount: z.number().int().min(0),
  routeCount: z.number().int().min(0),
  pendingPlanCount: z.number().int().min(0).optional(),
  stateVersion: z.number().int().min(0),
  stateHash: z.string().regex(/^[a-f0-9]{64}$/),
  compressedByteLength: z.number().int().min(0),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type WorldSaveSlot = z.infer<typeof WorldSaveSlotSchema>;

export const WorldSummaryResponseSchema = z.object({
  worldId: WorldIdSchema,
  ownerId: z.string().min(1),
  name: z.string().min(1),
  seed: z.string().min(1),
  catalogId: CatalogIdSchema,
  catalogVersion: z.string().min(1),
  rulesVersion: z.string().min(1),
  stateVersion: z.number().int().min(0),
  planQueueRevision: z.number().int().min(0).optional(),
  simMinute: z.number().int().min(0),
  eventCursor: z.string().min(1),
  status: WorldStatusSchema,
  pausedForBankruptcy: z.boolean(),
  autosaveEnabled: z.boolean().optional(),
  lastManualSaveVersion: z.number().int().min(0).nullable().optional(),
  latestSave: WorldSaveSlotSchema.nullable().optional(),
  settings: z.object({
    maxPartnersPerAirline: z.number().int().min(0),
    effectivePartnerCap: z.number().int().min(0),
    baseEstablishmentCostCents: DecimalBigIntStringSchema,
    extraBaseWeeklyOverheadCents: DecimalBigIntStringSchema,
    pruneCompletedBookings: z.boolean().optional(),
    coalesceEpochManifests: z.boolean().optional(),
    allowAiBaseExpansion: z.boolean().optional(),
    aiCount: z.number().int().min(MIN_AI_RIVAL_COUNT).max(MAX_AI_RIVAL_COUNT).optional(),
    clockMode: WorldClockModeSchema.optional(),
    carrierPositioningMode: CarrierPositioningModeSchema.optional(),
  }),
  playerAirlineId: AirlineIdSchema,
  player: PlayerAirlineSummarySchema,
  clock: ClockStateSchema.optional(),
  rolling7d: Rolling7dAirlineFinancialsViewSchema.optional(),
  pendingTransitionCount: z.number().int().min(0).optional(),
  rivals: z.array(PublicRivalSummarySchema),
  partnerships: z.array(PublicPartnershipViewSchema),
  ownPartnershipOffers: z.array(OwnPartnershipOfferViewSchema),
  pendingBaseChanges: z.array(PendingBaseChangeViewSchema),
  recentBatches: z.array(WorldBatchStatusSummarySchema),
});
export type WorldSummaryResponse = z.infer<typeof WorldSummaryResponseSchema>;

export const WorldListItemSchema = z.object({
  worldId: WorldIdSchema,
  name: z.string().min(1),
  seed: z.string().min(1),
  catalogId: CatalogIdSchema,
  catalogVersion: z.string().min(1),
  rulesVersion: z.string().min(1),
  stateVersion: z.number().int().min(0),
  planQueueRevision: z.number().int().min(0).optional(),
  simMinute: z.number().int().min(0),
  eventCursor: z.string().min(1),
  status: WorldStatusSchema,
  airlineName: z.string().min(1).optional(),
  operatingBaseIds: z.array(AirportIdSchema).optional(),
  cashCents: DecimalBigIntStringSchema.optional(),
  fleetCount: z.number().int().min(0).optional(),
  routeCount: z.number().int().min(0).optional(),
  pendingPlanCount: z.number().int().min(0).optional(),
  updatedAt: z.string().min(1).optional(),
  latestSave: WorldSaveSlotSchema.nullable().optional(),
});
export type WorldListItem = z.infer<typeof WorldListItemSchema>;

export const ListWorldsResponseSchema = z.object({
  worlds: z.array(WorldListItemSchema),
});
export type ListWorldsResponse = z.infer<typeof ListWorldsResponseSchema>;

// ---------------------------------------------------------------------------
// GET /api/v1/worlds/:id/airports
// ---------------------------------------------------------------------------

export const ListAirportsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(5_000).default(100),
  region: z.string().trim().min(1).max(32).optional(),
  search: z.string().trim().min(1).max(64).optional(),
});
export type ListAirportsQuery = z.infer<typeof ListAirportsQuerySchema>;

export const PublicAirportViewSchema = AirportFixtureObjectSchema.extend({
  localizedNames: z.record(z.string(), z.string()).optional(),
});
export type PublicAirportView = z.infer<typeof PublicAirportViewSchema>;

export const ListAirportsResponseSchema = z.object({
  stateVersion: z.number().int().min(0),
  catalogId: CatalogIdSchema,
  catalogVersion: z.string().min(1),
  total: z.number().int().min(0),
  page: z.number().int().min(1),
  pageSize: z.number().int().min(1),
  airports: z.array(PublicAirportViewSchema),
});
export type ListAirportsResponse = z.infer<typeof ListAirportsResponseSchema>;

// ---------------------------------------------------------------------------
// GET /api/v1/worlds/:id/routes
// ---------------------------------------------------------------------------

export const RoutePairRelationshipSchema = z.enum(['own', 'partner', 'rival']);
export type RoutePairRelationship = z.infer<typeof RoutePairRelationshipSchema>;

export const RoutePairDirectionSchema = z.enum(['A_TO_B', 'B_TO_A']);
export type RoutePairDirection = z.infer<typeof RoutePairDirectionSchema>;

/**
 * Public historical per-service traffic summary (DOT T-100 rule, ADR 0012 §2.4):
 * completed historical departures, seats, passengers, and load factor are public across
 * own, partner, and rival airlines (gated by `resolveMarketIntelAccess`), while route
 * revenue, operating cost, and contribution remain strictly own-airline private.
 */
export const PublicServiceWeeklyTrafficSchema = z.object({
  serviceId: ServiceIdSchema,
  airlineId: AirlineIdSchema,
  originId: AirportIdSchema,
  destinationId: AirportIdSchema,
  departures: z.number().int().min(0),
  offeredSeats: DecimalBigIntStringSchema,
  boardedPassengers: DecimalBigIntStringSchema,
  loadFactorBps: z.number().int().min(0).max(10_000).nullable(),
  offeredSeatsByCabin: CabinClass4BigIntStringSchema.optional(),
  boardedPassengersByCabin: CabinClass4BigIntStringSchema.optional(),
  loadFactorBpsByCabin: CabinClass4LoadFactorBpsSchema.optional(),
});
export type PublicServiceWeeklyTraffic = z.infer<typeof PublicServiceWeeklyTrafficSchema>;

export const OwnServiceWeeklyTrafficSchema = PublicServiceWeeklyTrafficSchema.extend({
  legRevenueCents: DecimalBigIntStringSchema,
  ticketRevenueCents: DecimalBigIntStringSchema.optional(),
  ancillaryRevenueCents: DecimalBigIntStringSchema.optional(),
  legOperatingCostCents: DecimalBigIntStringSchema,
  legContributionCents: DecimalBigIntStringSchema,
  /** Strictly own-only per-cabin settled ticket revenue; omitted on non-own records. */
  ownRevenueCentsByCabin: CabinClass4BigIntStringSchema.optional(),
});
export type OwnServiceWeeklyTraffic = z.infer<typeof OwnServiceWeeklyTrafficSchema>;

export const RoutePairOwnFinancialsSchema = z.object({
  legRevenueCents: DecimalBigIntStringSchema,
  ticketRevenueCents: DecimalBigIntStringSchema.optional(),
  ancillaryRevenueCents: DecimalBigIntStringSchema.optional(),
  legOperatingCostCents: DecimalBigIntStringSchema,
  legContributionCents: DecimalBigIntStringSchema,
  /** Strictly own-only per-cabin settled ticket revenue; omitted on non-own records. */
  ownRevenueCentsByCabin: CabinClass4BigIntStringSchema.optional(),
});
export type RoutePairOwnFinancials = z.infer<typeof RoutePairOwnFinancialsSchema>;

export const ListRoutesQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(100),
  scope: z.enum(['public', 'own', 'all']).default('public'),
  airlineId: AirlineIdSchema.optional(),
  originId: AirportIdSchema.optional(),
  destinationId: AirportIdSchema.optional(),
});
export type ListRoutesQuery = z.infer<typeof ListRoutesQuerySchema>;

export const PublicScheduledLegViewSchema = z.object({
  id: OccurrenceIdSchema,
  rotationId: RotationIdSchema,
  serviceId: ServiceIdSchema,
  operatingAirlineId: AirlineIdSchema,
  originId: AirportIdSchema,
  destinationId: AirportIdSchema,
  departureMinute: z.number().int().min(0),
  arrivalMinute: z.number().int().min(0),
  capacity: z.number().int().min(0),
  aircraftTypeId: AircraftTypeIdSchema.optional(),
  /** Only populated for the player's own airline; omitted for rival airlines on unflown occurrences. */
  reservedSeats: z.number().int().min(0).optional(),
  aircraftId: AircraftIdSchema.optional(),
  /** Only populated for the player's own airline; non-own positioning ferry legs are redacted. */
  isFerry: z.boolean().optional(),
  frozen: z.boolean().optional(),
  /** Only populated for the player's own fleet read projection; omitted for rival/partner public routes. */
  dwellAfterArrivalMinutes: z.number().int().min(0).optional(),
});
export type PublicScheduledLegView = z.infer<typeof PublicScheduledLegViewSchema>;

export const RouteServiceViewSchema = z.object({
  id: ServiceIdSchema,
  airlineId: AirlineIdSchema,
  airlineName: z.string().min(1).optional(),
  relationship: RoutePairRelationshipSchema.optional(),
  originId: AirportIdSchema,
  destinationId: AirportIdSchema,
  fareCents: DecimalBigIntStringSchema,
  cabinFaresCents: CabinFaresCentsStringSchema.optional(),
  maxBoardedPassengers: z.number().int().min(1).nullable().optional(),
  lifecycle: ServiceLifecycleSchema,
  discontinueEffectiveMinute: z.number().int().min(0).nullable(),
  weeklyFrequency: z.number().int().min(0).optional(),
  weeklySeatCapacity: z.number().int().min(0).optional(),
  scheduledWeeklySeatsByCabin: CabinClass4CountsSchema.optional(),
  lastWeekTraffic: PublicServiceWeeklyTrafficSchema.nullable().optional(),
  odMarketShareBps: z.number().int().min(0).max(10_000).nullable().optional(),
  capacityShareBps: z.number().int().min(0).max(10_000).nullable().optional(),
  /** Strictly own-only; always null or omitted for rival/partner services. */
  ownLastWeekFinancials: RoutePairOwnFinancialsSchema.nullable().optional(),
  /** Only included for player's own airline. */
  fareHistory: z
    .array(
      z.object({
        fareCents: DecimalBigIntStringSchema,
        effectiveAtMinute: z.number().int().min(0),
      }),
    )
    .optional(),
});
export type RouteServiceView = z.infer<typeof RouteServiceViewSchema>;

export const RouteThroughServiceViewSchema = z.object({
  id: ThroughServiceIdSchema,
  airlineId: AirlineIdSchema,
  legServiceIds: z.array(ServiceIdSchema).min(2),
  fareCents: DecimalBigIntStringSchema,
  cabinFaresCents: CabinFaresCentsStringSchema.optional(),
  maxBoardedPassengers: z.number().int().min(1).nullable().optional(),
  lifecycle: ServiceLifecycleSchema,
  discontinueEffectiveMinute: z.number().int().min(0).nullable(),
});
export type RouteThroughServiceView = z.infer<typeof RouteThroughServiceViewSchema>;

export const FlightLineViewSchema = FlightLineTemplateObjectSchema.extend({
  airlineId: AirlineIdSchema,
  throughDraftFares: z.array(FlightLineThroughDraftFareSchema),
});
export type FlightLineView = z.infer<typeof FlightLineViewSchema>;

export const ListRoutesResponseSchema = z.object({
  stateVersion: z.number().int().min(0),
  scope: z.enum(['public', 'own', 'all']),
  total: z.number().int().min(0),
  page: z.number().int().min(1),
  pageSize: z.number().int().min(1),
  services: z.array(RouteServiceViewSchema),
  throughServices: z.array(RouteThroughServiceViewSchema),
  occurrences: z.array(PublicScheduledLegViewSchema),
  flightLines: z.array(FlightLineViewSchema).optional(),
});
export type ListRoutesResponse = z.infer<typeof ListRoutesResponseSchema>;

// ---------------------------------------------------------------------------
// GET /api/v1/worlds/:id/fleet
// ---------------------------------------------------------------------------

export const FleetQuerySchema = z.object({
  airlineId: AirlineIdSchema.optional(),
});
export type FleetQuery = z.infer<typeof FleetQuerySchema>;

export const OwnAircraftViewSchema = z.object({
  id: AircraftIdSchema,
  ownerAirlineId: AirlineIdSchema,
  typeId: AircraftTypeIdSchema,
  maintenanceBaseId: AirportIdSchema,
  currentAirportId: AirportIdSchema,
  lifecycle: AircraftLifecycleSchema,
  purchasePriceCents: DecimalBigIntStringSchema,
  accumulatedDepreciationCents: DecimalBigIntStringSchema,
  purchasedAtMinute: z.number().int().min(0),
  groundOccupancyUntilMinute: z.number().int().min(0),
  retirementEffectiveMinute: z.number().int().min(0).nullable(),
  ageWeeks: z.number().int().min(0),
  inFlightOccurrenceId: OccurrenceIdSchema.nullable(),
  /** Active airborne leg crossing current simMinute (`departureMinute < simMinute < arrivalMinute`), if any. */
  inFlightOccurrence: PublicScheduledLegViewSchema.nullable().optional(),
  operationalState: TailOperationalStateSchema.optional(),
  pendingTransition: PendingTailTransitionSchema.nullable().optional(),
  cabinConfig: AircraftCabinConfigSchema.optional(),
  configuredSeats: z.number().int().min(1).optional(),
  activeRevision: ScheduleRevisionSchema.nullable(),
  pendingRevisions: z.array(ScheduleRevisionSchema),
  earliestUnfrozenTransitionMinute: z.number().int().min(0).nullable(),
  nextOccurrences: z.array(PublicScheduledLegViewSchema),
  pendingRebase: z
    .object({
      newBaseId: AirportIdSchema,
      batchId: BatchIdSchema,
    })
    .nullable()
    .optional(),
});
export type OwnAircraftView = z.infer<typeof OwnAircraftViewSchema>;

export const GetFleetResponseSchema = z.object({
  stateVersion: z.number().int().min(0),
  airlineId: AirlineIdSchema,
  nextBoundaryMinute: z.number().int().min(0),
  aircraftTypes: z.array(AircraftTypeFixtureSchema),
  fleet: z.array(OwnAircraftViewSchema),
});
export type GetFleetResponse = z.infer<typeof GetFleetResponseSchema>;

// ---------------------------------------------------------------------------
// POST /api/v1/worlds/:id/forecast
// ---------------------------------------------------------------------------

export const ForecastBatchAmendmentItemSchema = z.object({
  batchId: BatchIdSchema,
  batch: CommandBatchSchema,
});
export type ForecastBatchAmendmentItem = z.infer<typeof ForecastBatchAmendmentItemSchema>;

export const ForecastRequestSchema = z
  .object({
    batch: CommandBatchSchema.optional(),
    replaceBatchId: BatchIdSchema.optional(),
    amendBatches: z.array(ForecastBatchAmendmentItemSchema).max(64).optional(),
    expectedQueueRevision: z.number().int().min(0).optional(),
  })
  .superRefine((val, ctx) => {
    const hasBatch = val.batch !== undefined;
    const hasAmend = val.amendBatches !== undefined && val.amendBatches.length > 0;
    if (!hasBatch && !hasAmend) {
      ctx.addIssue({
        code: 'custom',
        message: 'ForecastRequest requires batch and/or non-empty amendBatches',
        path: ['batch'],
      });
    }
    if (val.replaceBatchId !== undefined && !hasBatch) {
      ctx.addIssue({
        code: 'custom',
        message: 'replaceBatchId requires batch to be provided',
        path: ['replaceBatchId'],
      });
    }
    const seenIds = new Set<string>();
    if (val.replaceBatchId !== undefined) {
      seenIds.add(val.replaceBatchId);
    }
    if (val.amendBatches) {
      for (let i = 0; i < val.amendBatches.length; i += 1) {
        const item = val.amendBatches[i];
        if (!item) continue;
        if (item.batch.id !== item.batchId) {
          ctx.addIssue({
            code: 'custom',
            message: `amendBatches[${String(i)}].batch.id ("${item.batch.id}") must match batchId ("${item.batchId}")`,
            path: ['amendBatches', i, 'batch', 'id'],
          });
        }
        if (seenIds.has(item.batchId)) {
          ctx.addIssue({
            code: 'custom',
            message: `Duplicate batchId "${item.batchId}" across replaceBatchId and amendBatches`,
            path: ['amendBatches', i, 'batchId'],
          });
        }
        seenIds.add(item.batchId);
      }
    }
  });
export type ForecastRequest = z.infer<typeof ForecastRequestSchema>;

export const ForecastConflictSchema = z.object({
  code: ErrorCodeSchema,
  message: z.string(),
  failedCommandId: CommandIdSchema.optional(),
  details: z.record(z.string(), z.unknown()).optional(),
  params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
});
export type ForecastConflict = z.infer<typeof ForecastConflictSchema>;

export const ForecastSafeTransitionSchema = z.object({
  aircraftId: AircraftIdSchema,
  earliestUnfrozenTransitionMinute: z.number().int().min(0),
  effectiveBaseAirportId: AirportIdSchema,
});
export type ForecastSafeTransition = z.infer<typeof ForecastSafeTransitionSchema>;

export const ForecastOccurrenceEstimateSchema = z.object({
  occurrenceId: OccurrenceIdSchema,
  aircraftId: AircraftIdSchema,
  revisionId: RevisionIdSchema,
  rotationId: RotationIdSchema,
  serviceId: ServiceIdSchema,
  originId: AirportIdSchema,
  destinationId: AirportIdSchema,
  departureMinute: z.number().int().min(0),
  arrivalMinute: z.number().int().min(0),
  capacity: z.number().int().min(1),
  estimatedBookedSeats: z.number().int().min(0),
  estimatedLoadFactorBps: z.number().int().min(0).max(10_000),
  estimatedRevenueCents: DecimalBigIntStringSchema,
  estimatedTicketRevenueCents: DecimalBigIntStringSchema.optional(),
  estimatedAncillaryRevenueCents: DecimalBigIntStringSchema.optional(),
  estimatedOperatingCostCents: DecimalBigIntStringSchema,
  estimatedContributionCents: DecimalBigIntStringSchema,
});
export type ForecastOccurrenceEstimate = z.infer<typeof ForecastOccurrenceEstimateSchema>;

export const LocalHourDemandPointSchema = z.object({
  localHour: z.number().int().min(0).max(23),
  leisureDemand: DecimalBigIntStringSchema,
  businessDemand: DecimalBigIntStringSchema,
  premiumDemand: DecimalBigIntStringSchema,
  totalDemand: DecimalBigIntStringSchema,
});
export type LocalHourDemandPoint = z.infer<typeof LocalHourDemandPointSchema>;

export const OdDemandCurve24hSchema = z.object({
  originId: AirportIdSchema,
  destinationId: AirportIdSchema,
  originUtcOffsetMinutes: z.number().int().min(-720).max(840),
  weeklyPotentialDemand: DecimalBigIntStringSchema,
  hourly: z.array(LocalHourDemandPointSchema).length(24),
});
export type OdDemandCurve24h = z.infer<typeof OdDemandCurve24hSchema>;

export const LocalHourSlotPointSchema = z.object({
  localHour: z.number().int().min(0).max(23),
  existingMovements: z.number().int().min(0),
  proposedMovements: z.number().int().min(0),
  peak60MinMovements: z.number().int().min(0),
  peak15MinMovements: z.number().int().min(0),
});
export type LocalHourSlotPoint = z.infer<typeof LocalHourSlotPointSchema>;

export const AirportSlotCurve24hSchema = z.object({
  airportId: AirportIdSchema,
  iataCode: z.string().min(3).max(3),
  utcOffsetMinutes: z.number().int().min(-720).max(840),
  movementsPerHour: z.number().int().min(0),
  movementsPer15Minutes: z.number().int().min(0),
  hourly: z.array(LocalHourSlotPointSchema).length(24),
});
export type AirportSlotCurve24h = z.infer<typeof AirportSlotCurve24hSchema>;

export const ForecastResponseSchema = z.object({
  stateVersion: z.number().int().min(0),
  planQueueRevision: z.number().int().min(0).optional(),
  nextBoundaryMinute: z.number().int().min(0),
  isEstimate: z.literal(true),
  valid: z.boolean(),
  conflicts: z.array(ForecastConflictSchema),
  earliestSafeTransitions: z.array(ForecastSafeTransitionSchema),
  occurrences: z.array(ForecastOccurrenceEstimateSchema),
  totals: z.object({
    estimatedPassengers: z.number().int().min(0),
    estimatedRevenueCents: DecimalBigIntStringSchema,
    estimatedTicketRevenueCents: DecimalBigIntStringSchema.optional(),
    estimatedAncillaryRevenueCents: DecimalBigIntStringSchema.optional(),
    estimatedOperatingCostCents: DecimalBigIntStringSchema,
    estimatedContributionCents: DecimalBigIntStringSchema,
  }),
  local24hDemandCurves: z.array(OdDemandCurve24hSchema),
  airportSlotCurves: z.array(AirportSlotCurve24hSchema),
});
export type ForecastResponse = z.infer<typeof ForecastResponseSchema>;

// ---------------------------------------------------------------------------
// POST / PUT / DELETE /api/v1/worlds/:id/commands & GET /plan-projection (ADR 0012)
// ---------------------------------------------------------------------------

export const SubmitCommandBatchRequestSchema = z.union([
  CommandBatchSchema.extend({
    expectedQueueRevision: z.number().int().min(0).optional(),
    idempotencyKey: z.string().trim().min(1).max(128).optional(),
    label: z.string().trim().min(1).max(160).nullable().optional(),
  }),
  z.object({
    batch: CommandBatchSchema,
    expectedQueueRevision: z.number().int().min(0).optional(),
    idempotencyKey: z.string().trim().min(1).max(128).optional(),
    label: z.string().trim().min(1).max(160).nullable().optional(),
  }),
]);
export type SubmitCommandBatchRequest = z.infer<typeof SubmitCommandBatchRequestSchema>;

export const StagedTailTransitionReceiptSchema = z.object({
  aircraftId: AircraftIdSchema,
  operationalState: TailOperationalStateSchema,
  transition: PendingTailTransitionSchema,
});
export type StagedTailTransitionReceipt = z.infer<typeof StagedTailTransitionReceiptSchema>;

export const SubmitCommandBatchResponseSchema = z.object({
  stateVersion: z.number().int().min(0),
  planQueueRevision: z.number().int().min(0).optional(),
  batchId: BatchIdSchema,
  queueOrder: z.number().int().min(0).optional(),
  planRevision: z.number().int().min(1).optional(),
  status: BatchStatusSchema,
  expectedVersion: z.number().int().min(0),
  deduplicated: z.boolean(),
  simMinute: z.number().int().min(0).optional(),
  appliedImmediately: z.boolean().optional(),
  immediatelyAppliedCommandIds: z.array(CommandIdSchema).optional(),
  stagedTransitionCommandIds: z.array(CommandIdSchema).optional(),
  resolvedAircraftRefs: z.record(z.string(), AircraftIdSchema).optional(),
  stagedTransitions: z.array(StagedTailTransitionReceiptSchema).optional(),
});
export type SubmitCommandBatchResponse = z.infer<typeof SubmitCommandBatchResponseSchema>;

export const AmendCommandBatchRequestSchema = z.object({
  expectedWorldVersion: z.number().int().min(0),
  expectedQueueRevision: z.number().int().min(0),
  expectedPlanRevision: z.number().int().min(1),
  batch: CommandBatchSchema,
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
  label: z.string().trim().min(1).max(160).nullable().optional(),
});
export type AmendCommandBatchRequest = z.infer<typeof AmendCommandBatchRequestSchema>;

export const AmendCommandBatchResponseSchema = z.object({
  stateVersion: z.number().int().min(0),
  planQueueRevision: z.number().int().min(0),
  batchId: BatchIdSchema,
  queueOrder: z.number().int().min(0),
  planRevision: z.number().int().min(1),
  status: BatchStatusSchema,
});
export type AmendCommandBatchResponse = z.infer<typeof AmendCommandBatchResponseSchema>;

export const CancelBatchAmendmentItemSchema = z.object({
  batchId: BatchIdSchema,
  expectedPlanRevision: z.number().int().min(1),
  batch: CommandBatchSchema,
  label: z.string().trim().min(1).max(160).nullable().optional(),
});
export type CancelBatchAmendmentItem = z.infer<typeof CancelBatchAmendmentItemSchema>;

export const CancelCommandBatchRequestSchema = z.object({
  expectedWorldVersion: z.number().int().min(0),
  expectedQueueRevision: z.number().int().min(0),
  expectedPlanRevision: z.number().int().min(1),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
  alsoCancelBatchIds: z.array(BatchIdSchema).max(64).optional(),
  amendBatches: z.array(CancelBatchAmendmentItemSchema).max(64).optional(),
});
export type CancelCommandBatchRequest = z.infer<typeof CancelCommandBatchRequestSchema>;

export const CancelCommandBatchResponseSchema = z.object({
  stateVersion: z.number().int().min(0),
  planQueueRevision: z.number().int().min(0),
  cancelledBatchIds: z.array(BatchIdSchema),
  amendedBatchIds: z.array(BatchIdSchema),
});
export type CancelCommandBatchResponse = z.infer<typeof CancelCommandBatchResponseSchema>;

export const PendingPlanSummaryViewSchema = z.object({
  batchId: BatchIdSchema,
  queueOrder: z.number().int().min(0),
  planRevision: z.number().int().min(1),
  expectedVersion: z.number().int().min(0),
  label: z.string().nullable(),
  batch: CommandBatchSchema,
  estimatedOutflowCents: DecimalBigIntStringSchema,
  createdAircraftRefs: z.array(z.string().min(1).max(64)),
  touchedAirportIds: z.array(AirportIdSchema),
});
export type PendingPlanSummaryView = z.infer<typeof PendingPlanSummaryViewSchema>;

export const PlannedAircraftViewSchema = z.object({
  planId: BatchIdSchema,
  batchRef: z.string().min(1).max(64),
  planningKey: z.string().min(1),
  typeId: AircraftTypeIdSchema,
  plannedBaseId: AirportIdSchema,
  cabinConfig: AircraftCabinConfigSchema.optional(),
  configuredSeats: z.number().int().min(1),
  purchasePriceCents: DecimalBigIntStringSchema,
  cabinRefitCostCents: DecimalBigIntStringSchema,
  plannedScheduleRevision: ScheduleRevisionSchema.nullable(),
  effectiveFromMinute: z.number().int().min(0),
  plannedOccurrences: z.array(PublicScheduledLegViewSchema),
});
export type PlannedAircraftView = z.infer<typeof PlannedAircraftViewSchema>;

export const PlannedRoutePairSummarySchema = z.object({
  airportAId: AirportIdSchema,
  airportBId: AirportIdSchema,
  batchIds: z.array(BatchIdSchema),
  weeklyFlights: z.number().int().min(0),
});
export type PlannedRoutePairSummary = z.infer<typeof PlannedRoutePairSummarySchema>;

export const PlanProjectionResponseSchema = z.object({
  stateVersion: z.number().int().min(0),
  planQueueRevision: z.number().int().min(0),
  airlineId: AirlineIdSchema,
  nextBoundaryMinute: z.number().int().min(0),
  pendingPlans: z.array(PendingPlanSummaryViewSchema),
  plannedFleet: z.array(PlannedAircraftViewSchema),
  plannedOperatingBaseIds: z.array(AirportIdSchema),
  plannedServices: z.array(RouteServiceViewSchema),
  plannedFlightLines: z.array(FlightLineViewSchema).optional(),
  queuedOutflowCents: DecimalBigIntStringSchema,
  projectedRemainingCashCents: DecimalBigIntStringSchema,
  queuedOwnRoutePairs: z.array(PlannedRoutePairSummarySchema),
});
export type PlanProjectionResponse = z.infer<typeof PlanProjectionResponseSchema>;

// ---------------------------------------------------------------------------
// POST /api/v1/worlds/:id/advance & GET /api/v1/worlds/:id/jobs/:jobId
// ---------------------------------------------------------------------------

export const AdvanceWorldRequestSchema = z.object({
  expectedVersion: z.number().int().min(0),
  idempotencyKey: z.string().trim().min(1).max(128),
  targetMinute: z.number().int().min(0).optional(),
});
export type AdvanceWorldRequest = z.infer<typeof AdvanceWorldRequestSchema>;

export const AdvanceWorldResponseSchema = z.object({
  jobId: JobIdSchema,
  worldId: WorldIdSchema,
  status: JobStatusSchema,
  stage: z.string().min(1),
  inputVersion: z.number().int().min(0),
  committedVersion: z.number().int().min(0).nullable(),
  deduplicated: z.boolean(),
});
export type AdvanceWorldResponse = z.infer<typeof AdvanceWorldResponseSchema>;

export const GetJobResponseSchema = z.object({
  jobId: JobIdSchema,
  worldId: WorldIdSchema,
  status: JobStatusSchema,
  stage: z.string().min(1),
  inputVersion: z.number().int().min(0),
  committedVersion: z.number().int().min(0).nullable(),
  error: z.unknown().nullable(),
});
export type GetJobResponse = z.infer<typeof GetJobResponseSchema>;

// ---------------------------------------------------------------------------
// GET /api/v1/worlds/:id/reports
// ---------------------------------------------------------------------------

export const ReportsQuerySchema = z.object({
  fromWeek: z.coerce.number().int().min(0).optional(),
  toWeek: z.coerce.number().int().min(0).optional(),
});
export type ReportsQuery = z.infer<typeof ReportsQuerySchema>;

export const OwnLedgerBalancesViewSchema = z.object({
  cash: DecimalBigIntStringSchema,
  aircraft_assets: DecimalBigIntStringSchema,
  accumulated_depreciation: DecimalBigIntStringSchema,
  debt: DecimalBigIntStringSchema,
  equity: DecimalBigIntStringSchema,
  ticket_revenue: DecimalBigIntStringSchema,
  ancillary_revenue: DecimalBigIntStringSchema.optional(),
  operating_expenses: DecimalBigIntStringSchema,
  depreciation_expense: DecimalBigIntStringSchema,
  interest_expense: DecimalBigIntStringSchema,
});
export type OwnLedgerBalancesView = z.infer<typeof OwnLedgerBalancesViewSchema>;

export const OwnLedgerEntryViewSchema = z.object({
  entryId: z.string().min(1),
  version: z.number().int().min(0),
  account: z.string().min(1),
  debitCents: DecimalBigIntStringSchema,
  creditCents: DecimalBigIntStringSchema,
  transactionId: z.string().min(1),
  settlementId: z.string().min(1),
});
export type OwnLedgerEntryView = z.infer<typeof OwnLedgerEntryViewSchema>;

export const CompletedWeekReplayFlightSchema = z.object({
  occurrenceId: OccurrenceIdSchema,
  serviceId: ServiceIdSchema,
  operatingAirlineId: AirlineIdSchema,
  originId: AirportIdSchema,
  destinationId: AirportIdSchema,
  departureMinute: z.number().int().min(0),
  arrivalMinute: z.number().int().min(0),
  aircraftTypeId: AircraftTypeIdSchema,
  /** Redacted for non-own airlines on read projection. */
  aircraftId: AircraftIdSchema.optional(),
  capacity: z.number().int().min(0),
  /** Public completed-flight DOT T-100 traffic when market-intel policy permits. */
  boardedPassengers: z.number().int().min(0).optional(),
  loadFactorBps: z.number().int().min(0).max(10_000).nullable().optional(),
});
export type CompletedWeekReplayFlight = z.infer<typeof CompletedWeekReplayFlightSchema>;

export const CompletedWeekReplaySnapshotSchema = z.object({
  weekIndex: z.number().int().min(0),
  weekStartMinute: z.number().int().min(0),
  weekEndMinute: z.number().int().min(0),
  flights: z.array(CompletedWeekReplayFlightSchema),
});
export type CompletedWeekReplaySnapshot = z.infer<typeof CompletedWeekReplaySnapshotSchema>;

export const CompletedWeekReplayFlightViewSchema = CompletedWeekReplayFlightSchema.extend({
  airlineName: z.string().min(1),
  relationship: RoutePairRelationshipSchema,
});
export type CompletedWeekReplayFlightView = z.infer<typeof CompletedWeekReplayFlightViewSchema>;

export const GetLastWeekReplayResponseSchema = z.object({
  stateVersion: z.number().int().min(0),
  available: z.boolean(),
  weekIndex: z.number().int().min(0).nullable(),
  weekStartMinute: z.number().int().min(0).nullable(),
  weekEndMinute: z.number().int().min(0).nullable(),
  flights: z.array(CompletedWeekReplayFlightViewSchema),
});
export type GetLastWeekReplayResponse = z.infer<typeof GetLastWeekReplayResponseSchema>;

/**
 * Public-only rival weekly metrics: strictly excludes cash, equity, revenue, costs, profit, and unit CASK/RASK/yield.
 */
export const PublicRivalWeeklySummarySchema = z.object({
  weekIndex: z.number().int().min(0),
  airlineId: AirlineIdSchema,
  airlineName: z.string().min(1),
  status: AirlineStatusSchema,
  completedOdTrips: DecimalBigIntStringSchema,
  marketShareBps: z.number().int().min(0).max(10_000).nullable(),
  marketShareByOdBps: z.record(z.string(), z.number().int().min(0).max(10_000)),
  flightsCompleted: z.number().int().min(0),
  activeAircraftCount: z.number().int().min(0),
  serviceTraffic: z.array(PublicServiceWeeklyTrafficSchema).optional(),
});
export type PublicRivalWeeklySummary = z.infer<typeof PublicRivalWeeklySummarySchema>;

export const PublicRivalRolling7dSummarySchema = z.object({
  airlineId: AirlineIdSchema,
  airlineName: z.string().min(1),
  status: AirlineStatusSchema,
  departures: z.number().int().min(0),
  offeredSeats: DecimalBigIntStringSchema.nullable(),
  boardedPassengers: DecimalBigIntStringSchema.nullable(),
  loadFactorBps: z.number().int().min(0).max(10_000).nullable(),
  marketShareBps: z.number().int().min(0).max(10_000).nullable(),
  serviceTraffic: z.array(PublicServiceWeeklyTrafficSchema).optional(),
});
export type PublicRivalRolling7dSummary = z.infer<typeof PublicRivalRolling7dSummarySchema>;

export const GetReportsResponseSchema = z.object({
  stateVersion: z.number().int().min(0),
  airlineId: AirlineIdSchema,
  currentLedger: OwnLedgerBalancesViewSchema,
  ledgerEntries: z.array(OwnLedgerEntryViewSchema),
  rolling7d: Rolling7dAirlineFinancialsViewSchema.optional(),
  rolling7dServiceTraffic: z.array(OwnServiceWeeklyTrafficSchema).optional(),
  rivalRolling7d: z.array(PublicRivalRolling7dSummarySchema).optional(),
  weeklyReports: z.array(
    z.object({
      week: z.number().int().min(0),
      airlineId: AirlineIdSchema,
      localPassengers: DecimalBigIntStringSchema,
      throughPassengers: DecimalBigIntStringSchema,
      transferPassengers: DecimalBigIntStringSchema,
      localPassengerShareBps: z.number().int().min(0).max(10_000).nullable(),
      throughPassengerShareBps: z.number().int().min(0).max(10_000).nullable(),
      transferPassengerShareBps: z.number().int().min(0).max(10_000).nullable(),
      serviceTraffic: z.array(OwnServiceWeeklyTrafficSchema).optional(),
      metrics: z.record(z.string(), z.unknown()),
    }),
  ),
  rivalPublicReports: z.array(PublicRivalWeeklySummarySchema),
});
export type GetReportsResponse = z.infer<typeof GetReportsResponseSchema>;

export const GetWorldOverviewResponseSchema = z.object({
  worldId: WorldIdSchema,
  stateVersion: z.number().int().min(0),
  simMinute: z.number().int().min(0),
  clockMode: WorldClockModeSchema,
  clock: ClockStateSchema.optional(),
  player: PlayerAirlineSummarySchema,
  rolling7d: Rolling7dAirlineFinancialsViewSchema,
  rolling7dServiceTraffic: z.array(OwnServiceWeeklyTrafficSchema),
  rivals: z.array(PublicRivalSummarySchema),
  rivalRolling7d: z.array(PublicRivalRolling7dSummarySchema),
  pendingTransitions: z.array(StagedTailTransitionReceiptSchema),
});
export type GetWorldOverviewResponse = z.infer<typeof GetWorldOverviewResponseSchema>;

export const GetWorldFinanceResponseSchema = GetReportsResponseSchema.extend({
  simMinute: z.number().int().min(0),
  clockMode: WorldClockModeSchema,
});
export type GetWorldFinanceResponse = z.infer<typeof GetWorldFinanceResponseSchema>;

// ---------------------------------------------------------------------------
// POST /api/v1/worlds/import
// ---------------------------------------------------------------------------

export const ImportWorldRequestSchema = z.union([
  z.object({
    bundle: z.unknown(),
    name: z.string().trim().min(1).max(120).optional(),
  }),
  z.record(z.string(), z.unknown()),
]);
export type ImportWorldRequest = z.infer<typeof ImportWorldRequestSchema>;

// ---------------------------------------------------------------------------
// GET /api/v1/catalog/default (public read-only setup catalog)
// ---------------------------------------------------------------------------

export const DefaultCatalogResponseSchema = z.object({
  catalogId: CatalogIdSchema,
  version: z.string().min(1),
  airports: z.array(PublicAirportViewSchema),
  aircraftTypes: z.array(AircraftTypeFixtureSchema),
});
export type DefaultCatalogResponse = z.infer<typeof DefaultCatalogResponseSchema>;

// ---------------------------------------------------------------------------
// Save Slots & World Operational Preferences (Post-M5 Pass 2)
// ---------------------------------------------------------------------------

export const ListSavesResponseSchema = z.object({
  saves: z.array(WorldSaveSlotSchema),
});
export type ListSavesResponse = z.infer<typeof ListSavesResponseSchema>;

export const CreateWorldSaveRequestSchema = z.object({
  name: z.string().trim().min(1).max(120),
  overwriteSaveId: SaveIdSchema.optional(),
});
export type CreateWorldSaveRequest = z.infer<typeof CreateWorldSaveRequestSchema>;

export const CreateWorldSaveResponseSchema = z.object({
  save: WorldSaveSlotSchema,
  lastManualSaveVersion: z.number().int().min(0).nullable(),
});
export type CreateWorldSaveResponse = z.infer<typeof CreateWorldSaveResponseSchema>;

export const DeleteWorldSaveResponseSchema = z.object({
  saveId: SaveIdSchema,
  deleted: z.literal(true),
});
export type DeleteWorldSaveResponse = z.infer<typeof DeleteWorldSaveResponseSchema>;

export const UpdateWorldSettingsRequestSchema = z.object({
  autosaveEnabled: z.boolean(),
});
export type UpdateWorldSettingsRequest = z.infer<typeof UpdateWorldSettingsRequestSchema>;

export const UpdateWorldSettingsResponseSchema = z.object({
  worldId: WorldIdSchema,
  autosaveEnabled: z.boolean(),
});
export type UpdateWorldSettingsResponse = z.infer<typeof UpdateWorldSettingsResponseSchema>;

// ---------------------------------------------------------------------------
// System Runtime & Loopback Exit (Post-M5 Pass 2)
// ---------------------------------------------------------------------------

export const DeploymentModeSchema = z.enum(['local_singleplayer', 'online']);
export type DeploymentMode = z.infer<typeof DeploymentModeSchema>;

export const RecoveryNoticeSchema = z.object({
  recoveredWorlds: z.number().int().min(0),
  recoveredSaves: z.number().int().min(0),
  quarantinedDir: z.string().min(1),
});
export type RecoveryNoticeContract = z.infer<typeof RecoveryNoticeSchema>;

export const SystemRuntimeResponseSchema = z.object({
  deploymentMode: DeploymentModeSchema,
  recoveryNotice: RecoveryNoticeSchema.nullable(),
});
export type SystemRuntimeResponse = z.infer<typeof SystemRuntimeResponseSchema>;

export const SystemExitResponseSchema = z.object({
  status: z.literal('exiting'),
});
export type SystemExitResponse = z.infer<typeof SystemExitResponseSchema>;

// ---------------------------------------------------------------------------
// Geographic Route-Pair Read Projections & Airport Summary (UI_DESIGN_v0.2.2 P0-4, ADR 0012 §2.4)
// ---------------------------------------------------------------------------

/**
 * Canonical unordered geographic pair ordering by UTF-16 codepoint (`airportAId < airportBId`).
 * Distinct co-terminal airports remain strictly distinct pairs.
 */
export function normalizeGeographicPair(
  a: AirportId,
  b: AirportId,
): readonly [AirportId, AirportId] {
  return compareCodepoint(a, b) <= 0 ? [a, b] : [b, a];
}

/**
 * Unambiguous canonical pair key for an unordered geographic pair `{A, B}`.
 * `|` is forbidden in `AirportId` (`[A-Za-z0-9._:-]`), guaranteeing collision-free keys.
 */
export function buildGeographicPairKey(a: AirportId, b: AirportId): string {
  const [normA, normB] = normalizeGeographicPair(a, b);
  return `${normA}|${normB}`;
}

export const RoutePairIndexItemSchema = z.object({
  pairKey: z.string().min(3),
  airportAId: AirportIdSchema,
  airportBId: AirportIdSchema,
  hasOwnCommitted: z.boolean(),
  hasOwnQueued: z.boolean(),
  hasOwnUnassigned: z.boolean().optional(),
  hasOwnQueuedUnassigned: z.boolean().optional(),
  partnerAirlineIds: z.array(AirlineIdSchema),
  rivalAirlineIds: z.array(AirlineIdSchema),
});
export type RoutePairIndexItem = z.infer<typeof RoutePairIndexItemSchema>;

export const ListRoutePairsResponseSchema = z.object({
  stateVersion: z.number().int().min(0),
  planQueueRevision: z.number().int().min(0),
  pairs: z.array(RoutePairIndexItemSchema),
});
export type ListRoutePairsResponse = z.infer<typeof ListRoutePairsResponseSchema>;

export const RoutePairDirectionShareSchema = z.object({
  airlineId: AirlineIdSchema,
  airlineName: z.string().min(1),
  relationship: RoutePairRelationshipSchema,
  marketShareBps: z.number().int().min(0).max(10_000),
});
export type RoutePairDirectionShare = z.infer<typeof RoutePairDirectionShareSchema>;

export const RoutePairAirlineCorridorSummarySchema = z.object({
  airlineId: AirlineIdSchema,
  airlineName: z.string().min(1),
  relationship: RoutePairRelationshipSchema,
  weeklyFlights: z.number().int().min(0),
  weeklySeatCapacity: z.number().int().min(0),
  capacityShareBps: z.number().int().min(0).max(10_000).nullable(),
  lastWeekOfferedSeats: DecimalBigIntStringSchema.nullable(),
  lastWeekBoardedPassengers: DecimalBigIntStringSchema.nullable(),
  lastWeekLoadFactorBps: z.number().int().min(0).max(10_000).nullable(),
  odMarketShareBps: z.number().int().min(0).max(10_000).nullable(),
});
export type RoutePairAirlineCorridorSummary = z.infer<
  typeof RoutePairAirlineCorridorSummarySchema
>;

export const RoutePairOwnCorridorSummarySchema = z.object({
  weeklyFlights: z.number().int().min(0),
  weeklyCommittedFlights: z.number().int().min(0),
  weeklyQueuedFlights: z.number().int().min(0),
  weeklySeatCapacity: z.number().int().min(0),
  capacityShareBps: z.number().int().min(0).max(10_000).nullable(),
  odMarketShareBps: z.number().int().min(0).max(10_000).nullable(),
  lastWeekOfferedSeats: DecimalBigIntStringSchema.nullable(),
  lastWeekBoardedPassengers: DecimalBigIntStringSchema.nullable(),
  lastWeekLoadFactorBps: z.number().int().min(0).max(10_000).nullable(),
  lastWeekRevenueCents: DecimalBigIntStringSchema.nullable(),
  lastWeekOperatingCostCents: DecimalBigIntStringSchema.nullable(),
  lastWeekContributionCents: DecimalBigIntStringSchema.nullable(),
  lastWeekProfitMarginBps: z.number().int().nullable(),
});
export type RoutePairOwnCorridorSummary = z.infer<typeof RoutePairOwnCorridorSummarySchema>;

export const RoutePairDirectionCorridorSummarySchema = z.object({
  activeAirlines: z.number().int().min(0),
  weeklyFlights: z.number().int().min(0),
  weeklyCommittedFlights: z.number().int().min(0),
  weeklyQueuedFlights: z.number().int().min(0),
  weeklySeatCapacity: z.number().int().min(0),
  weeklyOdDemand: z.number().int().min(0),
  lastWeekOfferedSeats: DecimalBigIntStringSchema.nullable(),
  lastWeekBoardedPassengers: DecimalBigIntStringSchema.nullable(),
  lastWeekLoadFactorBps: z.number().int().min(0).max(10_000).nullable(),
  byAirline: z.array(RoutePairAirlineCorridorSummarySchema),
  ownSummary: RoutePairOwnCorridorSummarySchema,
});
export type RoutePairDirectionCorridorSummary = z.infer<
  typeof RoutePairDirectionCorridorSummarySchema
>;

export const RoutePairPlannedAircraftRefSchema = z.object({
  planId: BatchIdSchema,
  batchRef: z.string().min(1).max(64),
});
export type RoutePairPlannedAircraftRef = z.infer<typeof RoutePairPlannedAircraftRefSchema>;

export const RoutePairPendingRevisionRefSchema = z.object({
  revisionId: RevisionIdSchema,
  effectiveFromMinute: z.number().int().min(0),
});
export type RoutePairPendingRevisionRef = z.infer<typeof RoutePairPendingRevisionRefSchema>;

export const RoutePairQueuedServiceChangeSchema = z.object({
  batchId: BatchIdSchema,
  kind: z.enum(['upsert', 'cancel', 'schedule']),
  fareCents: DecimalBigIntStringSchema.optional(),
  effectiveFromMinute: z.number().int().min(0).optional(),
});
export type RoutePairQueuedServiceChange = z.infer<typeof RoutePairQueuedServiceChangeSchema>;

export const RoutePairOccurrenceItemSchema = z.object({
  id: OccurrenceIdSchema,
  departureMinute: z.number().int().min(0),
  arrivalMinute: z.number().int().min(0),
  capacity: z.number().int().min(0),
  aircraftTypeId: AircraftTypeIdSchema,
  source: z.enum(['committed', 'queued']),
  /** Strictly own-only; omitted for partners and rivals. */
  aircraftId: AircraftIdSchema.optional(),
  plannedAircraft: RoutePairPlannedAircraftRefSchema.optional(),
  reservedSeats: z.number().int().min(0).optional(),
  frozen: z.boolean().optional(),
});
export type RoutePairOccurrenceItem = z.infer<typeof RoutePairOccurrenceItemSchema>;

export const RoutePairFlightPatternSchema = z.object({
  patternKey: z.string().min(1),
  airlineId: AirlineIdSchema,
  airlineName: z.string().min(1),
  relationship: RoutePairRelationshipSchema,
  direction: RoutePairDirectionSchema,
  originId: AirportIdSchema,
  destinationId: AirportIdSchema,
  serviceId: ServiceIdSchema,
  throughServiceIds: z.array(ThroughServiceIdSchema),
  aircraftTypeId: AircraftTypeIdSchema,
  operatingDays: z.array(z.number().int().min(0).max(6)),
  localDepartureMinuteOfDay: z.number().int().min(0).max(1439),
  localArrivalMinuteOfDay: z.number().int().min(0).max(1439),
  localArrivalDayOffset: z.number().int().min(-2).max(4),
  weeklyFrequency: z.number().int().min(1),
  capacity: z.number().int().min(1),
  fareCents: DecimalBigIntStringSchema,
  cabinFaresCents: CabinFaresCentsStringSchema.optional(),
  maxBoardedPassengers: z.number().int().min(1).nullable(),
  effectiveFromMinute: z.number().int().min(0).nullable(),
  lastWeekTraffic: PublicServiceWeeklyTrafficSchema.nullable(),
  source: z.enum(['committed', 'queued']),
  /** Strictly own-only; always null/empty for partners and rivals. */
  aircraftId: AircraftIdSchema.nullable(),
  plannedAircraft: RoutePairPlannedAircraftRefSchema.nullable(),
  pendingRevisions: z.array(RoutePairPendingRevisionRefSchema),
  discontinueEffectiveMinute: z.number().int().min(0).nullable(),
  ownLastWeekFinancials: RoutePairOwnFinancialsSchema.nullable(),
  occurrences: z.array(RoutePairOccurrenceItemSchema),
});
export type RoutePairFlightPattern = z.infer<typeof RoutePairFlightPatternSchema>;

export const RoutePairServiceSummarySchema = z.object({
  serviceId: ServiceIdSchema,
  airlineId: AirlineIdSchema,
  airlineName: z.string().min(1),
  relationship: RoutePairRelationshipSchema,
  direction: RoutePairDirectionSchema,
  originId: AirportIdSchema,
  destinationId: AirportIdSchema,
  throughServiceIds: z.array(ThroughServiceIdSchema),
  fareCents: DecimalBigIntStringSchema,
  cabinFaresCents: CabinFaresCentsStringSchema.optional(),
  maxBoardedPassengers: z.number().int().min(1).nullable(),
  lifecycle: ServiceLifecycleSchema,
  weeklyFrequency: z.number().int().min(0),
  weeklySeatCapacity: z.number().int().min(0).optional(),
  scheduledWeeklySeatsByCabin: CabinClass4CountsSchema.optional(),
  aircraftTypeIds: z.array(AircraftTypeIdSchema),
  effectiveFromMinute: z.number().int().min(0).nullable(),
  lastWeekTraffic: PublicServiceWeeklyTrafficSchema.nullable(),
  /** Strictly own-only (or already active public discontinuation). */
  discontinueEffectiveMinute: z.number().int().min(0).nullable(),
  isQueuedOnly: z.boolean(),
  queuedChanges: z.array(RoutePairQueuedServiceChangeSchema),
  ownLastWeekFinancials: RoutePairOwnFinancialsSchema.nullable(),
});
export type RoutePairServiceSummary = z.infer<typeof RoutePairServiceSummarySchema>;

export const RoutePairDetailResponseSchema = z.object({
  stateVersion: z.number().int().min(0),
  planQueueRevision: z.number().int().min(0),
  simMinute: z.number().int().min(0),
  nextBoundaryMinute: z.number().int().min(0),
  pairKey: z.string().min(3),
  airportAId: AirportIdSchema,
  airportBId: AirportIdSchema,
  distanceMeters: z.number().int().min(0),
  airportA: PublicAirportViewSchema,
  airportB: PublicAirportViewSchema,
  demandAtoB: OdDemandCurve24hSchema,
  demandBtoA: OdDemandCurve24hSchema,
  marketShare: z.object({
    latestWeekIndex: z.number().int().min(0).nullable(),
    aToB: z.array(RoutePairDirectionShareSchema),
    bToA: z.array(RoutePairDirectionShareSchema),
  }),
  totals: z.object({
    airlineCount: z.number().int().min(0),
    ownAirlineActive: z.boolean(),
    partnerAirlineCount: z.number().int().min(0),
    rivalAirlineCount: z.number().int().min(0),
    weeklyCommittedFlights: z.number().int().min(0),
    weeklyQueuedOwnFlights: z.number().int().min(0),
  }),
  corridorSummary: z
    .object({
      both: RoutePairDirectionCorridorSummarySchema,
      aToB: RoutePairDirectionCorridorSummarySchema,
      bToA: RoutePairDirectionCorridorSummarySchema,
    })
    .optional(),
  services: z.array(RoutePairServiceSummarySchema),
  patterns: z.array(RoutePairFlightPatternSchema),
});
export type RoutePairDetailResponse = z.infer<typeof RoutePairDetailResponseSchema>;

export const AirportSummaryResponseSchema = z.object({
  stateVersion: z.number().int().min(0),
  planQueueRevision: z.number().int().min(0),
  simMinute: z.number().int().min(0),
  airport: PublicAirportViewSchema,
  slotCurve: AirportSlotCurve24hSchema,
  outboundDemandCurve: z.object({
    utcOffsetMinutes: z.number().int().min(-720).max(840),
    weeklyPotentialDemand: DecimalBigIntStringSchema,
    hourly: z.array(LocalHourDemandPointSchema).length(24),
  }),
  peak60MinMovements: z.number().int().min(0),
  peak15MinMovements: z.number().int().min(0),
  totalWeeklyMovements: z.number().int().min(0),
});
export type AirportSummaryResponse = z.infer<typeof AirportSummaryResponseSchema>;

// ---------------------------------------------------------------------------
// GET /api/v1/worlds/:id/stream — Real-Time Actor-Isolated SSE (ADR 0015 §2.2)
// ---------------------------------------------------------------------------

export const RealtimePlayerHudMetricsSchema = z.object({
  cashCents: DecimalBigIntStringSchema,
  equityCents: DecimalBigIntStringSchema,
  rolling7dProfitCents: DecimalBigIntStringSchema,
  fleetCount: z.number().int().min(0),
  activeServiceCount: z.number().int().min(0),
  operatingBaseIds: z.array(AirportIdSchema),
  pendingTransitionCount: z.number().int().min(0),
  pausedForBankruptcy: z.boolean(),
});
export type RealtimePlayerHudMetrics = z.infer<typeof RealtimePlayerHudMetricsSchema>;

export const RealtimeTailStateViewSchema = z.object({
  aircraftId: AircraftIdSchema,
  typeId: AircraftTypeIdSchema,
  operationalState: TailOperationalStateSchema,
  currentAirportId: AirportIdSchema,
  maintenanceBaseId: AirportIdSchema,
  groundOccupancyUntilMinute: z.number().int().min(0),
  inFlightOccurrenceId: OccurrenceIdSchema.nullable(),
  pendingTransition: PendingTailTransitionSchema.nullable(),
});
export type RealtimeTailStateView = z.infer<typeof RealtimeTailStateViewSchema>;

export const RealtimeFlightStatusSchema = z.enum(['airborne', 'ground_turnaround', 'landed']);
export type RealtimeFlightStatus = z.infer<typeof RealtimeFlightStatusSchema>;

export const RealtimeFlightOccurrenceViewSchema = z.object({
  occurrenceId: OccurrenceIdSchema,
  airlineId: AirlineIdSchema,
  airlineName: z.string().min(1),
  relationship: RoutePairRelationshipSchema,
  serviceId: ServiceIdSchema,
  flightNumber: z.string().min(1).optional(),
  originId: AirportIdSchema,
  destinationId: AirportIdSchema,
  aircraftTypeId: AircraftTypeIdSchema,
  departureMinute: z.number().int().min(0),
  arrivalMinute: z.number().int().min(0),
  capacity: z.number().int().min(0),
  status: RealtimeFlightStatusSchema.optional(),
  /** Strictly own-only; always omitted for partner and rival flights. */
  aircraftId: AircraftIdSchema.optional(),
  /** Strictly own-only; non-own positioning ferry flights are redacted completely. */
  isFerry: z.boolean().optional(),
  /**
   * Own flights expose boardedPassengers/loadFactorBps immediately;
   * non-own airborne/unsettled flights strictly omit forward loads (DOT T-100 rule),
   * and non-own completed flights gate boardedPassengers/loadFactorBps via resolveMarketIntelAccess.
   */
  boardedPassengers: z.number().int().min(0).optional(),
  loadFactorBps: z.number().int().min(0).max(10_000).nullable().optional(),
});
export type RealtimeFlightOccurrenceView = z.infer<typeof RealtimeFlightOccurrenceViewSchema>;

export const RealtimeInvalidatedScopeSchema = z.enum([
  'world',
  'fleet',
  'routes',
  'routePairs',
  'finance',
  'rivals',
]);
export type RealtimeInvalidatedScope = z.infer<typeof RealtimeInvalidatedScopeSchema>;

export const RealtimeStreamAlertSchema = z.object({
  kind: z.enum([
    'bankruptcy_paused',
    'week_closed',
    'transition_applied',
    'transition_skipped',
  ]),
  simMinute: z.number().int().min(0),
  message: z.string().min(1),
  aircraftId: AircraftIdSchema.optional(),
});
export type RealtimeStreamAlert = z.infer<typeof RealtimeStreamAlertSchema>;

export const RealtimeStreamSnapshotEventSchema = z.object({
  kind: z.literal('snapshot'),
  worldId: WorldIdSchema,
  stateVersion: z.number().int().min(0),
  simMinute: z.number().int().min(0),
  paused: z.boolean(),
  speed: RealtimeSpeedMultiplierSchema,
  playerHud: RealtimePlayerHudMetricsSchema,
  tailStates: z.array(RealtimeTailStateViewSchema),
  activeFlights: z.array(RealtimeFlightOccurrenceViewSchema),
});
export type RealtimeStreamSnapshotEvent = z.infer<typeof RealtimeStreamSnapshotEventSchema>;

export const RealtimeStreamTickEventSchema = z.object({
  kind: z.literal('tick'),
  worldId: WorldIdSchema,
  stateVersion: z.number().int().min(0),
  simMinute: z.number().int().min(0),
  paused: z.boolean(),
  speed: RealtimeSpeedMultiplierSchema,
  ticksAdvanced: z.number().int().min(1),
  playerHud: RealtimePlayerHudMetricsSchema,
  /** Omitted on delta-encoded 10 Hz `tick` frames (`ADR 0017 §2.3.3`); full baseline sent on `snapshot`/`mutation`. */
  tailStates: z.array(RealtimeTailStateViewSchema).optional(),
  tailStatesChanged: z.array(RealtimeTailStateViewSchema),
  removedTailIds: z.array(AircraftIdSchema).optional(),
  /** Omitted on delta-encoded 10 Hz `tick` frames (`ADR 0017 §2.3.3`); full baseline sent on `snapshot`/`mutation`. */
  activeFlights: z.array(RealtimeFlightOccurrenceViewSchema).optional(),
  departedFlights: z.array(RealtimeFlightOccurrenceViewSchema),
  landedOccurrenceIds: z.array(OccurrenceIdSchema),
  landedFlights: z.array(RealtimeFlightOccurrenceViewSchema),
  invalidatedScopes: z.array(RealtimeInvalidatedScopeSchema),
  alerts: z.array(RealtimeStreamAlertSchema),
});
export type RealtimeStreamTickEvent = z.infer<typeof RealtimeStreamTickEventSchema>;

export const RealtimeStreamClockEventSchema = z.object({
  kind: z.literal('clock'),
  worldId: WorldIdSchema,
  stateVersion: z.number().int().min(0),
  simMinute: z.number().int().min(0),
  paused: z.boolean(),
  speed: RealtimeSpeedMultiplierSchema,
  playerHud: RealtimePlayerHudMetricsSchema,
});
export type RealtimeStreamClockEvent = z.infer<typeof RealtimeStreamClockEventSchema>;

export const RealtimeStreamMutationEventSchema = z.object({
  kind: z.literal('mutation'),
  worldId: WorldIdSchema,
  stateVersion: z.number().int().min(0),
  simMinute: z.number().int().min(0),
  paused: z.boolean(),
  speed: RealtimeSpeedMultiplierSchema,
  batchId: BatchIdSchema,
  playerHud: RealtimePlayerHudMetricsSchema,
  tailStates: z.array(RealtimeTailStateViewSchema),
  activeFlights: z.array(RealtimeFlightOccurrenceViewSchema),
  stagedTransitions: z.array(StagedTailTransitionReceiptSchema),
  invalidatedScopes: z.array(RealtimeInvalidatedScopeSchema),
});
export type RealtimeStreamMutationEvent = z.infer<typeof RealtimeStreamMutationEventSchema>;

export const RealtimeStreamEventSchema = z.discriminatedUnion('kind', [
  RealtimeStreamSnapshotEventSchema,
  RealtimeStreamTickEventSchema,
  RealtimeStreamClockEventSchema,
  RealtimeStreamMutationEventSchema,
]);
export type RealtimeStreamEvent = z.infer<typeof RealtimeStreamEventSchema>;
