import { z } from 'zod';
import {
  AircraftCabinConfigSchema,
  AirlinePolicyStateSchema,
  CabinFaresCentsSchema,
  PendingTailTransitionTriggerSchema,
} from '../contracts/core.js';
import {
  AircraftIdSchema,
  AircraftTypeIdSchema,
  AirlineIdSchema,
  AirportIdSchema,
  BatchIdSchema,
  CommandIdSchema,
  FlightLineIdSchema,
  OfferIdSchema,
  RevisionIdSchema,
  RotationIdSchema,
  ServiceIdSchema,
  ThroughServiceIdSchema,
  WorldIdSchema,
} from '../ids/index.js';
import {
  MAX_EXTRA_FLIGHT_MINUTES_CAP,
  MINUTES_PER_DAY,
  MINUTES_PER_WEEK,
} from '../units/index.js';

export const AircraftRefSchema = z.union([
  z.object({ aircraftId: AircraftIdSchema }),
  z.object({ batchRef: z.string().trim().min(1).max(64) }),
]);

export type AircraftRef = z.infer<typeof AircraftRefSchema>;

export const RotationLegTemplateSchema = z.object({
  legId: z.string().trim().min(1).max(64),
  serviceId: ServiceIdSchema,
  dwellAfterArrivalMinutes: z.number().int().min(0).max(MINUTES_PER_WEEK),
  extraFlightMinutes: z.number().int().min(0).max(MAX_EXTRA_FLIGHT_MINUTES_CAP).optional(),
});

export type RotationLegTemplate = z.infer<typeof RotationLegTemplateSchema>;

export const RotationTemplateSchema = z.object({
  rotationId: RotationIdSchema,
  aircraft: AircraftRefSchema,
  departureMinuteOfWeek: z.number().int().min(0).max(MINUTES_PER_WEEK - 1),
  legs: z.array(RotationLegTemplateSchema).min(1),
});

export type RotationTemplate = z.infer<typeof RotationTemplateSchema>;
export const CircularRotationInputSchema = RotationTemplateSchema;
export type CircularRotationInput = RotationTemplate;

export const PendingTailTransitionFollowupSchema = z.object({
  cabinConfig: AircraftCabinConfigSchema.optional(),
  rebaseToAirportId: AirportIdSchema.optional(),
  sellAircraft: z.boolean().optional(),
});
export type PendingTailTransitionFollowup = z.infer<typeof PendingTailTransitionFollowupSchema>;

export const PendingTailTransitionActionSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('set_schedule'),
    flightLineId: FlightLineIdSchema.optional(),
    rotations: z.array(CircularRotationInputSchema),
  }),
  z.object({
    kind: z.literal('reconfigure_cabin'),
    cabinConfig: AircraftCabinConfigSchema,
  }),
  z.object({
    kind: z.literal('unassign_and_followup'),
    cabinConfig: AircraftCabinConfigSchema.optional(),
    rebaseToAirportId: AirportIdSchema.optional(),
    sellAircraft: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('ferry_recall_to_base'),
    ferryHopAirportIds: z.array(AirportIdSchema).optional(),
    followup: PendingTailTransitionFollowupSchema.optional(),
  }),
]);
export type PendingTailTransitionAction = z.infer<typeof PendingTailTransitionActionSchema>;

export const PendingTailTransitionSchema = z.object({
  trigger: PendingTailTransitionTriggerSchema,
  queuedAtMinute: z.number().int().min(0),
  action: PendingTailTransitionActionSchema,
});
export type PendingTailTransition = z.infer<typeof PendingTailTransitionSchema>;

export const ScheduleRevisionSchema = z.object({
  revisionId: RevisionIdSchema,
  effectiveFromMinute: z.number().int().min(0),
  rotations: z.array(RotationTemplateSchema),
});

export type ScheduleRevision = z.infer<typeof ScheduleRevisionSchema>;

export const FlightLineTimeReferenceSchema = z.enum(['base_local', 'utc']);
export type FlightLineTimeReference = z.infer<typeof FlightLineTimeReferenceSchema>;

export const FlightLineThroughDraftFareSchema = z.object({
  chainKey: z.string().trim().min(1).max(160),
  throughServiceId: ThroughServiceIdSchema,
  legServiceIds: z.array(ServiceIdSchema).min(2),
  fareCents: z.number().int().min(0),
  cabinFaresCents: CabinFaresCentsSchema.optional(),
  enabled: z.boolean(),
});
export type FlightLineThroughDraftFare = z.infer<typeof FlightLineThroughDraftFareSchema>;

export const FlightLineTemplateObjectSchema = z.object({
  id: FlightLineIdSchema,
  flightNumberPrefix: z.string().trim().min(1).max(12),
  legFlightNumbers: z.array(z.string().trim().min(1).max(16)).min(2).max(192),
  baseId: AirportIdSchema,
  stopAirportIds: z.array(AirportIdSchema).min(2).max(5),
  aircraftTypeId: AircraftTypeIdSchema,
  timeReference: FlightLineTimeReferenceSchema,
  departureMinute: z.number().int().min(0).max(MINUTES_PER_DAY - 1),
  legDwellMinutes: z.array(z.number().int().min(1).max(MINUTES_PER_WEEK)).min(2).max(192),
  legExtraFlightMinutes: z
    .array(z.number().int().min(0).max(MAX_EXTRA_FLIGHT_MINUTES_CAP))
    .min(2)
    .max(192)
    .optional(),
  repeatsPerDay: z.number().int().min(1).max(24).optional(),
  activeWeekdays: z.array(z.number().int().min(0).max(6)).min(1).max(7),
  legServiceIds: z.array(ServiceIdSchema).min(2).max(192),
  cabinFaresCents: CabinFaresCentsSchema.optional(),
  throughDraftFares: z.array(FlightLineThroughDraftFareSchema).max(192).optional(),
});

export const FlightLineTemplateSchema = FlightLineTemplateObjectSchema.superRefine((fl, ctx) => {
  const legsPerRun = 2 * (fl.stopAirportIds.length - 1);
  const repeats = fl.repeatsPerDay ?? 1;
  const expandedLegs = legsPerRun * repeats;
  const isValidLegCount = (len: number): boolean => len === expandedLegs || len === legsPerRun;
  if (fl.stopAirportIds[0] !== fl.baseId) {
    ctx.addIssue({
      code: 'custom',
      path: ['stopAirportIds', 0],
      message: `FlightLine "${fl.id}" stopAirportIds[0] must equal baseId "${fl.baseId}"`,
    });
  }
  const seenStops = new Set<string>();
  for (let i = 0; i < fl.stopAirportIds.length; i += 1) {
    const s = fl.stopAirportIds[i];
    if (!s) continue;
    if (seenStops.has(s)) {
      ctx.addIssue({
        code: 'custom',
        path: ['stopAirportIds', i],
        message: `FlightLine "${fl.id}" contains duplicate stop airport "${s}"`,
      });
    }
    seenStops.add(s);
  }
  const targetLen = isValidLegCount(fl.legServiceIds.length)
    ? fl.legServiceIds.length
    : expandedLegs;
  if (!isValidLegCount(fl.legServiceIds.length)) {
    ctx.addIssue({
      code: 'custom',
      path: ['legServiceIds'],
      message: `FlightLine "${fl.id}" legServiceIds length (${String(fl.legServiceIds.length)}) must equal ${String(expandedLegs)} (or ${String(legsPerRun)})`,
    });
  }
  if (fl.legDwellMinutes.length !== targetLen) {
    ctx.addIssue({
      code: 'custom',
      path: ['legDwellMinutes'],
      message: `FlightLine "${fl.id}" legDwellMinutes length (${String(fl.legDwellMinutes.length)}) must equal ${String(targetLen)}`,
    });
  }
  if (fl.legExtraFlightMinutes !== undefined && fl.legExtraFlightMinutes.length !== targetLen) {
    ctx.addIssue({
      code: 'custom',
      path: ['legExtraFlightMinutes'],
      message: `FlightLine "${fl.id}" legExtraFlightMinutes length (${String(fl.legExtraFlightMinutes.length)}) must equal ${String(targetLen)}`,
    });
  }
  if (fl.legFlightNumbers.length !== targetLen) {
    ctx.addIssue({
      code: 'custom',
      path: ['legFlightNumbers'],
      message: `FlightLine "${fl.id}" legFlightNumbers length (${String(fl.legFlightNumbers.length)}) must equal ${String(targetLen)}`,
    });
  }
  const seenDays = new Set<number>();
  for (let i = 0; i < fl.activeWeekdays.length; i += 1) {
    const d = fl.activeWeekdays[i];
    if (d === undefined) continue;
    if (seenDays.has(d)) {
      ctx.addIssue({
        code: 'custom',
        path: ['activeWeekdays', i],
        message: `FlightLine "${fl.id}" activeWeekdays contains duplicate day ${String(d)}`,
      });
    }
    seenDays.add(d);
  }
});

export type FlightLineTemplate = z.infer<typeof FlightLineTemplateSchema>;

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
    cabinFaresCents: CabinFaresCentsSchema.optional(),
    maxBoardedPassengers: z.number().int().min(1).nullable().optional(),
  }),
  z.object({
    kind: z.literal('UpsertThroughService'),
    throughServiceId: ThroughServiceIdSchema,
    legServiceIds: z.array(ServiceIdSchema).min(2),
    fareCents: z.number().int().min(0),
    cabinFaresCents: CabinFaresCentsSchema.optional(),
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
  z.object({
    kind: z.literal('UpsertFlightLine'),
    flightLine: FlightLineTemplateSchema,
  }),
  z.object({
    kind: z.literal('DeleteFlightLine'),
    flightLineId: FlightLineIdSchema,
  }),
  z.object({
    kind: z.literal('CancelPendingTailTransition'),
    aircraftId: AircraftIdSchema,
  }),
  z.object({
    kind: z.literal('RecallAircraftToBase'),
    aircraftId: AircraftIdSchema,
    followup: PendingTailTransitionFollowupSchema.optional(),
  }),
  z.object({
    kind: z.literal('SetAirlinePolicy'),
    policy: AirlinePolicyStateSchema,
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
