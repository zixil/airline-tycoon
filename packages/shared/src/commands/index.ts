import { z } from 'zod';
import { AircraftCabinConfigSchema } from '../contracts/core.js';
import {
  AircraftIdSchema,
  AircraftTypeIdSchema,
  AirlineIdSchema,
  AirportIdSchema,
  BatchIdSchema,
  CommandIdSchema,
  OfferIdSchema,
  RevisionIdSchema,
  RotationIdSchema,
  ServiceIdSchema,
  ThroughServiceIdSchema,
  WorldIdSchema,
} from '../ids/index.js';
import { MINUTES_PER_WEEK } from '../units/index.js';

export const AircraftRefSchema = z.union([
  z.object({ aircraftId: AircraftIdSchema }),
  z.object({ batchRef: z.string().trim().min(1).max(64) }),
]);

export type AircraftRef = z.infer<typeof AircraftRefSchema>;

export const RotationLegTemplateSchema = z.object({
  legId: z.string().trim().min(1).max(64),
  serviceId: ServiceIdSchema,
  dwellAfterArrivalMinutes: z.number().int().min(0).max(MINUTES_PER_WEEK),
});

export type RotationLegTemplate = z.infer<typeof RotationLegTemplateSchema>;

export const RotationTemplateSchema = z.object({
  rotationId: RotationIdSchema,
  aircraft: AircraftRefSchema,
  departureMinuteOfWeek: z.number().int().min(0).max(MINUTES_PER_WEEK - 1),
  legs: z.array(RotationLegTemplateSchema).min(1),
});

export type RotationTemplate = z.infer<typeof RotationTemplateSchema>;

export const ScheduleRevisionSchema = z.object({
  revisionId: RevisionIdSchema,
  effectiveFromMinute: z.number().int().min(0),
  rotations: z.array(RotationTemplateSchema),
});

export type ScheduleRevision = z.infer<typeof ScheduleRevisionSchema>;

export const CommandSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('BuyAircraft'),
    ref: z.string().trim().min(1).max(64),
    typeId: AircraftTypeIdSchema,
    baseId: AirportIdSchema,
  }),
  z.object({
    kind: z.literal('SellAircraft'),
    aircraftId: AircraftIdSchema,
  }),
  z.object({
    kind: z.literal('RetireAircraft'),
    aircraftId: AircraftIdSchema,
    effectiveFromMinute: z.number().int().min(0),
  }),
  z.object({
    kind: z.literal('ReconfigureAircraftCabin'),
    aircraft: AircraftRefSchema,
    cabinConfig: AircraftCabinConfigSchema,
  }),
  z.object({
    kind: z.literal('UpsertService'),
    serviceId: ServiceIdSchema,
    originId: AirportIdSchema,
    destinationId: AirportIdSchema,
    fareCents: z.number().int().min(0),
    maxBoardedPassengers: z.number().int().min(1).nullable().optional(),
  }),
  z.object({
    kind: z.literal('UpsertThroughService'),
    throughServiceId: ThroughServiceIdSchema,
    legServiceIds: z.array(ServiceIdSchema).min(2),
    fareCents: z.number().int().min(0),
  }),
  z.object({
    kind: z.literal('SetAircraftSchedule'),
    aircraft: AircraftRefSchema,
    revision: ScheduleRevisionSchema,
  }),
  z.object({
    kind: z.literal('CancelService'),
    serviceId: ServiceIdSchema,
    effectiveFromMinute: z.number().int().min(0),
  }),
  z.object({
    kind: z.literal('CancelThroughService'),
    throughServiceId: ThroughServiceIdSchema,
    effectiveFromMinute: z.number().int().min(0),
  }),
  z.object({
    kind: z.literal('OfferPartnership'),
    partnerAirlineId: AirlineIdSchema,
  }),
  z.object({
    kind: z.literal('AcceptPartnership'),
    offerId: OfferIdSchema,
  }),
  z.object({
    kind: z.literal('EndPartnership'),
    partnerAirlineId: AirlineIdSchema,
  }),
  z.object({
    kind: z.literal('SetPartnerLimit'),
    maxPartnersPerAirline: z.number().int().min(0),
  }),
  z.object({
    kind: z.literal('EstablishBase'),
    airportId: AirportIdSchema,
  }),
  z.object({
    kind: z.literal('CloseBase'),
    airportId: AirportIdSchema,
  }),
  z.object({
    kind: z.literal('RebaseAircraft'),
    aircraftId: AircraftIdSchema,
    newBaseId: AirportIdSchema,
  }),
]);

export type Command = z.infer<typeof CommandSchema>;

export const CommandEnvelopeSchema = z.object({
  id: CommandIdSchema,
  worldId: WorldIdSchema,
  airlineId: AirlineIdSchema,
  expectedVersion: z.number().int().min(0),
  command: CommandSchema,
});

export type CommandEnvelope = z.infer<typeof CommandEnvelopeSchema>;

export const CommandBatchSchema = z.object({
  id: BatchIdSchema,
  commands: z.array(CommandEnvelopeSchema).min(1),
});

export type CommandBatch = z.infer<typeof CommandBatchSchema>;
