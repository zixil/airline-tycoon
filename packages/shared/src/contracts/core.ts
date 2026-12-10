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

export const JobStatusSchema = z.enum(['PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED']);
export type JobStatus = z.infer<typeof JobStatusSchema>;

export const BatchStatusSchema = z.enum(['PENDING', 'APPLIED', 'REJECTED']);
export type BatchStatus = z.infer<typeof BatchStatusSchema>;

export const CommandStatusSchema = z.enum(['PENDING', 'APPLIED', 'REJECTED']);
export type CommandStatus = z.infer<typeof CommandStatusSchema>;

export const CapacityProvenanceSchema = z.enum(['published', 'estimated']);
export type CapacityProvenance = z.infer<typeof CapacityProvenanceSchema>;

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
  manufacturer: z.string().min(1),
  name: z.string().min(1),
  economySeats: z.number().int().min(1),
  rangeMeters: z.number().int().min(1),
  cruiseKmh: z.number().int().min(1),
  turnaroundMinutes: z.number().int().min(1),
  fuelBurnKgPerKmMilli: z.number().int().min(0),
  fixedFuelKgMilli: z.number().int().min(0),
  maintenanceCentsPerBlockHour: z.number().int().min(0),
  crewCentsPerBlockHour: z.number().int().min(0),
  purchasePriceCents: z.string().regex(/^[0-9]+$/),
  minRunwayLengthMeters: z.number().int().min(0),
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
