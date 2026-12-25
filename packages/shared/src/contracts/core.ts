import { z } from 'zod';
import { AircraftTypeIdSchema, AirportIdSchema, CatalogIdSchema } from '../ids/index.js';
import { MAX_UTC_OFFSET_MINUTES, MIN_UTC_OFFSET_MINUTES } from '../units/index.js';

export const ErrorCodeSchema = z.enum([
  'INVALID_INPUT',
  'FORBIDDEN',
  'NOT_FOUND',
  'STALE_VERSION',
  'INSUFFICIENT_CASH',
  'RANGE_EXCEEDED',
  'SLOT_LIMIT',
  'AIRCRAFT_BUSY',
  'WORLD_BUSY',
  'MAINTENANCE_WINDOW',
  'SCHEDULE_TRANSITION',
  'PARTNER_LIMIT',
  'INTERNAL_ERROR',
]);

export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export const BaseErrorReasonSchema = z.enum([
  'BASE_ALREADY_EXISTS',
  'BASE_NOT_OWNED',
  'BASE_HAS_AIRCRAFT',
  'CANNOT_CLOSE_LAST_BASE',
  'SAME_OPERATING_BASE',
  'AIRCRAFT_HAS_ACTIVE_SCHEDULE',
]);

export type BaseErrorReason = z.infer<typeof BaseErrorReasonSchema>;

export const ApiErrorEnvelopeSchema = z.object({
  error: z.object({
    code: ErrorCodeSchema,
    message: z.string(),
    details: z.unknown().optional(),
    params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  }),
  requestId: z.string().min(1),
});

export type ApiErrorEnvelope = z.infer<typeof ApiErrorEnvelopeSchema>;

export const WorldStatusSchema = z.enum(['READY', 'RUNNING', 'FAILED']);
export type WorldStatus = z.infer<typeof WorldStatusSchema>;

export const WORLD_CLOCK_MODES = ['realtime', 'weekly'] as const;
export const WorldClockModeSchema = z.enum(WORLD_CLOCK_MODES);
export type WorldClockMode = z.infer<typeof WorldClockModeSchema>;

export const REALTIME_SPEED_MULTIPLIERS = [1, 4, 16, 32] as const;
export const RealtimeSpeedMultiplierSchema = z.union([
  z.literal(1),
  z.literal(4),
  z.literal(16),
  z.literal(32),
]);
export type RealtimeSpeedMultiplier = z.infer<typeof RealtimeSpeedMultiplierSchema>;

export const TAIL_OPERATIONAL_STATES = [
  'idle_at_base',
  'turnaround_at_base',
  'turnaround_outstation',
  'in_flight',
] as const;
export const TailOperationalStateSchema = z.enum(TAIL_OPERATIONAL_STATES);
export type TailOperationalState = z.infer<typeof TailOperationalStateSchema>;

export const PENDING_TAIL_TRANSITION_TRIGGERS = [
  'next_touchdown',
  'base_touchdown',
  'ferry_after_touchdown',
] as const;
export const PendingTailTransitionTriggerSchema = z.enum(PENDING_TAIL_TRANSITION_TRIGGERS);
export type PendingTailTransitionTrigger = z.infer<typeof PendingTailTransitionTriggerSchema>;

/**
 * Resolves the authoritative clock mode for a world or settings record (`ADR 0015 §1.2`).
 * Legacy worlds, historical saves, and headless fixtures omitting `clockMode` default to `'weekly'`,
 * while newly created live gameplay worlds set `clockMode: 'realtime'`.
 */
export function resolveWorldClockMode(
  input?:
    | WorldClockMode
    | { readonly clockMode?: WorldClockMode | undefined }
    | { readonly settings?: { readonly clockMode?: WorldClockMode | undefined } | undefined }
    | null,
): WorldClockMode {
  if (typeof input === 'string') {
    return input === 'realtime' ? 'realtime' : 'weekly';
  }
  if (input && typeof input === 'object') {
    if ('settings' in input && input.settings !== undefined) {
      return input.settings.clockMode === 'realtime' ? 'realtime' : 'weekly';
    }
    if ('clockMode' in input) {
      return input.clockMode === 'realtime' ? 'realtime' : 'weekly';
    }
  }
  return 'weekly';
}

/**
 * Returns `true` when the legacy `>= 420m` contiguous weekly base maintenance dwell window
 * applies (`clockMode === 'weekly'`), and `false` under Continuous Line Maintenance
 * (`clockMode === 'realtime'`, `ADR 0015 §3`).
 */
export function requiresWeeklyBaseMaintenanceWindow(
  input?:
    | WorldClockMode
    | { readonly clockMode?: WorldClockMode | undefined }
    | { readonly settings?: { readonly clockMode?: WorldClockMode | undefined } | undefined }
    | null,
): boolean {
  return resolveWorldClockMode(input) !== 'realtime';
}

export const CARRIER_POSITIONING_MODES = ['legacy', 'v1'] as const;
export const CarrierPositioningModeSchema = z.enum(CARRIER_POSITIONING_MODES);
export type CarrierPositioningMode = z.infer<typeof CarrierPositioningModeSchema>;

/**
 * Resolves the authoritative carrier-positioning physics mode (`ADR 0016 §2.1`).
 * Historical saves, M1/52-week replays, and `createInitialWorldState` calls omitting
 * `carrierPositioningMode` default to `'legacy'`, while new live `'realtime'` worlds default to `'v1'`.
 */
export function resolveCarrierPositioningMode(
  input?:
    | CarrierPositioningMode
    | { readonly carrierPositioningMode?: CarrierPositioningMode | undefined }
    | {
        readonly settings?:
          | { readonly carrierPositioningMode?: CarrierPositioningMode | undefined }
          | undefined;
      }
    | null,
): CarrierPositioningMode {
  if (typeof input === 'string') {
    return input === 'v1' ? 'v1' : 'legacy';
  }
  if (input && typeof input === 'object') {
    if ('settings' in input && input.settings !== undefined) {
      return input.settings.carrierPositioningMode === 'v1' ? 'v1' : 'legacy';
    }
    if ('carrierPositioningMode' in input) {
      return input.carrierPositioningMode === 'v1' ? 'v1' : 'legacy';
    }
  }
  return 'legacy';
}

export const SALARY_TIERS = ['lean', 'standard', 'competitive', 'premier'] as const;
export const SalaryTierSchema = z.enum(SALARY_TIERS);
export type SalaryTier = z.infer<typeof SalaryTierSchema>;

export const ECONOMY_LUGGAGE_POLICIES = [
  'unbundled_bag_fees',
  'carry_on_included',
  'checked_bag_included',
] as const;
export const EconomyLuggagePolicySchema = z.enum(ECONOMY_LUGGAGE_POLICIES);
export type EconomyLuggagePolicy = z.infer<typeof EconomyLuggagePolicySchema>;

export const ECONOMY_MEAL_POLICIES = [
  'buy_on_board',
  'snacks_and_drinks',
  'hot_meals_haul_scaled',
] as const;
export const EconomyMealPolicySchema = z.enum(ECONOMY_MEAL_POLICIES);
export type EconomyMealPolicy = z.infer<typeof EconomyMealPolicySchema>;

export const PREMIUM_CABIN_SERVICE_STANDARDS = ['standard', 'signature'] as const;
export const PremiumCabinServiceStandardSchema = z.enum(PREMIUM_CABIN_SERVICE_STANDARDS);
export type PremiumCabinServiceStandard = z.infer<typeof PremiumCabinServiceStandardSchema>;

export const PublicAirlinePolicyViewSchema = z.object({
  economyLuggagePolicy: EconomyLuggagePolicySchema,
  economyMealPolicy: EconomyMealPolicySchema,
  premiumCabinServiceStandard: PremiumCabinServiceStandardSchema,
});
export type PublicAirlinePolicyView = z.infer<typeof PublicAirlinePolicyViewSchema>;

export const AirlinePolicyStateSchema = PublicAirlinePolicyViewSchema.extend({
  salaryTier: SalaryTierSchema,
});
export type AirlinePolicyState = z.infer<typeof AirlinePolicyStateSchema>;

export const DEFAULT_AIRLINE_POLICY: AirlinePolicyState = Object.freeze({
  salaryTier: 'standard',
  economyLuggagePolicy: 'checked_bag_included',
  economyMealPolicy: 'snacks_and_drinks',
  premiumCabinServiceStandard: 'standard',
});

export const DEFAULT_STAFF_PROFICIENCY_BPS = 7_000;
export const DEFAULT_PREMIUMNESS_REPUTATION_BPS = 5_000;
export const DEFAULT_SATISFACTION_REPUTATION_BPS = 7_000;
export const AIRLINE_POLICY_COOLDOWN_MINUTES = 10_080;

export const LEDGER_ACCOUNT_CODES = [
  'cash',
  'aircraft_assets',
  'accumulated_depreciation',
  'debt',
  'equity',
  'ticket_revenue',
  'ancillary_revenue',
  'operating_expenses',
  'depreciation_expense',
  'interest_expense',
] as const;
export const LedgerAccountCodeSchema = z.enum(LEDGER_ACCOUNT_CODES);
export type LedgerAccountCode = z.infer<typeof LedgerAccountCodeSchema>;
export type LedgerEntryCategory = LedgerAccountCode;

export const JobStatusSchema = z.enum(['PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED']);
export type JobStatus = z.infer<typeof JobStatusSchema>;

export const BatchStatusSchema = z.enum(['PENDING', 'APPLIED', 'REJECTED']);
export type BatchStatus = z.infer<typeof BatchStatusSchema>;

export const CommandStatusSchema = z.enum(['PENDING', 'APPLIED', 'REJECTED']);
export type CommandStatus = z.infer<typeof CommandStatusSchema>;

export const CapacityProvenanceSchema = z.enum(['published', 'estimated']);
export type CapacityProvenance = z.infer<typeof CapacityProvenanceSchema>;

export const PlateauCategorySchema = z.enum(['standard', 'plateau', 'high_plateau']);
export type PlateauCategory = z.infer<typeof PlateauCategorySchema>;

export const AircraftCategorySchema = z.enum([
  'light',
  'regional',
  'narrowbody',
  'widebody',
  'jumbo',
  'supersonic',
]);
export type AircraftCategory = z.infer<typeof AircraftCategorySchema>;

export const PropulsionTypeSchema = z.enum(['turboprop', 'turbofan', 'supersonic']);
export type PropulsionType = z.infer<typeof PropulsionTypeSchema>;

export const SeatClassIdSchema = z.enum([
  'slimline_economy',
  'standard_economy',
  'premium_economy',
  'regional_business',
  'lie_flat_business',
  'first_suite',
]);
export type SeatClassId = z.infer<typeof SeatClassIdSchema>;

export const CABIN_CLASS4_ORDER = [
  'economy',
  'premiumEconomy',
  'business',
  'first',
] as const;

export const CabinClass4Schema = z.enum(CABIN_CLASS4_ORDER);
export type CabinClass4 = z.infer<typeof CabinClass4Schema>;

export const CabinFaresCentsSchema = z.object({
  economy: z.number().int().min(0).optional(),
  premiumEconomy: z.number().int().min(0).optional(),
  business: z.number().int().min(0).optional(),
  first: z.number().int().min(0).optional(),
});
export type CabinFaresCents = z.infer<typeof CabinFaresCentsSchema>;

export const CabinFaresCentsStringSchema = z.object({
  economy: z.string().regex(/^-?[0-9]+$/).optional(),
  premiumEconomy: z.string().regex(/^-?[0-9]+$/).optional(),
  business: z.string().regex(/^-?[0-9]+$/).optional(),
  first: z.string().regex(/^-?[0-9]+$/).optional(),
});
export type CabinFaresCentsString = z.infer<typeof CabinFaresCentsStringSchema>;

export type CabinFaresBigIntCents = Partial<Readonly<Record<CabinClass4, bigint>>>;

export const CabinClass4CountsSchema = z.object({
  economy: z.number().int().min(0).optional(),
  premiumEconomy: z.number().int().min(0).optional(),
  business: z.number().int().min(0).optional(),
  first: z.number().int().min(0).optional(),
});
export type CabinClass4Counts = z.infer<typeof CabinClass4CountsSchema>;

export const CabinClass4BigIntStringSchema = z.object({
  economy: z.string().regex(/^-?[0-9]+$/).optional(),
  premiumEconomy: z.string().regex(/^-?[0-9]+$/).optional(),
  business: z.string().regex(/^-?[0-9]+$/).optional(),
  first: z.string().regex(/^-?[0-9]+$/).optional(),
});
export type CabinClass4BigIntString = z.infer<typeof CabinClass4BigIntStringSchema>;

export const CabinClass4LoadFactorBpsSchema = z.object({
  economy: z.number().int().min(0).max(10_000).nullable().optional(),
  premiumEconomy: z.number().int().min(0).max(10_000).nullable().optional(),
  business: z.number().int().min(0).max(10_000).nullable().optional(),
  first: z.number().int().min(0).max(10_000).nullable().optional(),
});
export type CabinClass4LoadFactorBps = z.infer<typeof CabinClass4LoadFactorBpsSchema>;

export type CabinClass4BigIntRecord = Partial<Readonly<Record<CabinClass4, bigint>>>;
export type CabinClass4NumberRecord = Partial<Readonly<Record<CabinClass4, number>>>;

export const DefaultCabinLayoutSchema = z.object({
  slimline_economy: z.number().int().min(0),
  standard_economy: z.number().int().min(0),
  premium_economy: z.number().int().min(0),
  regional_business: z.number().int().min(0),
  lie_flat_business: z.number().int().min(0),
  first_suite: z.number().int().min(0),
});
export type DefaultCabinLayout = z.infer<typeof DefaultCabinLayoutSchema>;

export const CabinLayoutSectionSchema = z.object({
  seatClassId: SeatClassIdSchema,
  seats: z.number().int().min(1),
  abreast: z.number().int().min(1).optional(),
});
export type CabinLayoutSection = z.infer<typeof CabinLayoutSectionSchema>;

export const AircraftCabinConfigSchema = z
  .object({
    sections: z.array(CabinLayoutSectionSchema).min(1),
  })
  .superRefine((config, ctx) => {
    const seen = new Set<SeatClassId>();
    for (let i = 0; i < config.sections.length; i += 1) {
      const sec = config.sections[i];
      if (!sec) continue;
      if (seen.has(sec.seatClassId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['sections', i, 'seatClassId'],
          message: `Duplicate seatClassId "${sec.seatClassId}" in cabinConfig`,
        });
      }
      seen.add(sec.seatClassId);
    }
  });
export type AircraftCabinConfig = z.infer<typeof AircraftCabinConfigSchema>;

export const AirportFixtureObjectSchema = z.object({
  id: AirportIdSchema,
  iataCode: z.string().regex(/^[A-Z0-9]{3}$/),
  icaoCode: z.string().regex(/^[A-Z0-9]{4}$/),
  name: z.string().min(1),
  city: z.string().min(1),
  country: z.string().min(1),
  region: z.string().min(1),
  latitudeMicrodeg: z.number().int().min(-90_000_000).max(90_000_000),
  longitudeMicrodeg: z.number().int().min(-180_000_000).max(180_000_000),
  elevationMeters: z.number().int().min(-500).max(6000),
  plateauCategory: PlateauCategorySchema.optional(),
  populationCatchment: z.number().int().min(0),
  incomeIndexBps: z.number().int().min(0),
  tourismIndexBps: z.number().int().min(0),
  runwayCount: z.number().int().min(0),
  longestRunwayMeters: z.number().int().min(0),
  runwayEfficiencyBps: z.number().int().min(0).max(10_000),
  capacityProvenance: CapacityProvenanceSchema,
  capacitySourceVersion: z.string().min(1),
  movementsPerHour: z.number().int().min(0),
  movementsPer15Minutes: z.number().int().min(0),
  departureFeeCents: z.number().int().min(0),
  arrivalFeeCents: z.number().int().min(0),
  utcOffsetMinutes: z.number().int().min(MIN_UTC_OFFSET_MINUTES).max(MAX_UTC_OFFSET_MINUTES),
  minProtectedTransferMinutes: z.number().int().min(1).max(1_440).optional(),
  maxProtectedTransferMinutes: z.number().int().min(1).max(1_440).optional(),
  minSelfTransferMinutes: z.number().int().min(1).max(1_440).optional(),
  maxSelfTransferMinutes: z.number().int().min(1).max(1_440).optional(),
});

export const AirportFixtureSchema = AirportFixtureObjectSchema.superRefine((airport, ctx) => {
  if (airport.movementsPer15Minutes > airport.movementsPerHour) {
    ctx.addIssue({
      code: 'custom',
      path: ['movementsPer15Minutes'],
      message: 'movementsPer15Minutes cannot exceed movementsPerHour',
    });
  }
  if (airport.runwayCount === 0 && (airport.movementsPerHour !== 0 || airport.movementsPer15Minutes !== 0)) {
    ctx.addIssue({
      code: 'custom',
      path: ['movementsPerHour'],
      message: 'zero operational runways must have zero movementsPerHour and movementsPer15Minutes',
    });
  }
  const minProt = airport.minProtectedTransferMinutes ?? 45;
  const maxProt = airport.maxProtectedTransferMinutes ?? 360;
  if (minProt > maxProt) {
    ctx.addIssue({
      code: 'custom',
      path: ['minProtectedTransferMinutes'],
      message: 'minProtectedTransferMinutes cannot exceed maxProtectedTransferMinutes',
    });
  }
  const minSelf = airport.minSelfTransferMinutes ?? 120;
  const maxSelf = airport.maxSelfTransferMinutes ?? 360;
  if (minSelf > maxSelf) {
    ctx.addIssue({
      code: 'custom',
      path: ['minSelfTransferMinutes'],
      message: 'minSelfTransferMinutes cannot exceed maxSelfTransferMinutes',
    });
  }
});

export type AirportFixture = z.infer<typeof AirportFixtureSchema>;

export const AircraftTypeFixtureSchema = z.object({
  id: AircraftTypeIdSchema,
  modelCode: z.string().min(1),
  icaoTypeCode: z.string().min(1).optional(),
  manufacturer: z.string().min(1),
  family: z.string().min(1).optional(),
  maintenanceFamily: z.string().min(1).optional(),
  cockpitGroup: z.string().min(1).optional(),
  name: z.string().min(1),
  category: AircraftCategorySchema.optional(),
  introYear: z.number().int().min(1900).max(2100).optional(),
  inProduction: z.boolean().optional(),
  engineCount: z.number().int().min(1).max(8).optional(),
  propulsionType: PropulsionTypeSchema.optional(),
  economySeats: z.number().int().min(1),
  maxExitSeats: z.number().int().min(1).optional(),
  rangeMeters: z.number().int().min(1),
  maxFuelRangeMeters: z.number().int().min(1).optional(),
  cruiseKmh: z.number().int().min(1),
  turnaroundMinutes: z.number().int().min(1),
  fuelBurnKgPerKmMilli: z.number().int().min(0),
  fixedFuelKgMilli: z.number().int().min(0),
  maintenanceCentsPerBlockHour: z.number().int().min(0),
  crewCentsPerBlockHour: z.number().int().min(0),
  purchasePriceCents: z.string().regex(/^[0-9]+$/),
  minRunwayLengthMeters: z.number().int().min(0),
  takeoffRunwayMtowSlMeters: z.number().int().min(1).optional(),
  landingRunwayMlwSlMeters: z.number().int().min(1).optional(),
  bareEmptyWeightKg: z.number().int().min(1).optional(),
  operatingEmptyWeightKg: z.number().int().min(1).optional(),
  maxZeroFuelWeightKg: z.number().int().min(1).optional(),
  maxLandingWeightKg: z.number().int().min(1).optional(),
  maxTakeoffWeightKg: z.number().int().min(1).optional(),
  maxFuelCapacityKg: z.number().int().min(1).optional(),
  cabinLengthCm: z.number().int().min(1).optional(),
  cabinWidthCm: z.number().int().min(1).optional(),
  aisleCount: z.number().int().min(1).max(2).optional(),
  standardEconomyAbreast: z.number().int().min(1).optional(),
  maxEconomyAbreast: z.number().int().min(1).optional(),
  defaultCabinLayout: DefaultCabinLayoutSchema.optional(),
  breguetRangeKm: z.number().int().min(1).optional(),
  taxiFuelKg: z.number().int().min(0).optional(),
  climbFuelFractionPpm: z.number().int().min(0).max(999_999).optional(),
  landingFuelFractionPpm: z.number().int().min(0).max(999_999).optional(),
  reserveFuelFractionPpm: z.number().int().min(0).max(999_999).optional(),
  watFlatRatedAltitudeMeters: z.number().int().min(0).optional(),
  watClimbWeightLossPpmPerMeter: z.number().int().min(0).optional(),
  serviceCeilingMeters: z.number().int().min(1).optional(),
  highPlateauCertified: z.boolean().optional(),
});

export type AircraftTypeFixture = z.infer<typeof AircraftTypeFixtureSchema>;

export const CatalogBundleSchema = z.object({
  catalogId: CatalogIdSchema,
  version: z.string().min(1),
  provenance: z.string().min(1),
  licenseId: z.string().min(1),
  airports: z.array(AirportFixtureSchema).min(1),
  aircraftTypes: z.array(AircraftTypeFixtureSchema).min(1),
});

export type CatalogBundle = z.infer<typeof CatalogBundleSchema>;

export const HealthResponseSchema = z.object({
  status: z.literal('ok'),
  service: z.literal('airline-tycoon-server'),
  dbDriver: z.enum(['pglite', 'postgres']),
  rulesVersion: z.string().min(1),
});

export type HealthResponse = z.infer<typeof HealthResponseSchema>;
