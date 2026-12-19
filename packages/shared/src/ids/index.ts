import { z } from 'zod';

declare const BRAND: unique symbol;

export type Brand<T, Name extends string> = T & { readonly [BRAND]: Name };

export type WorldId = Brand<string, 'WorldId'>;
export type AirlineId = Brand<string, 'AirlineId'>;
export type AirportId = Brand<string, 'AirportId'>;
export type AircraftId = Brand<string, 'AircraftId'>;
export type AircraftTypeId = Brand<string, 'AircraftTypeId'>;
export type ServiceId = Brand<string, 'ServiceId'>;
export type ThroughServiceId = Brand<string, 'ThroughServiceId'>;
export type FlightLineId = Brand<string, 'FlightLineId'>;
export type RotationId = Brand<string, 'RotationId'>;
export type RevisionId = Brand<string, 'RevisionId'>;
export type OccurrenceId = Brand<string, 'OccurrenceId'>;
export type BookingId = Brand<string, 'BookingId'>;
export type CohortId = Brand<string, 'CohortId'>;
export type CommandId = Brand<string, 'CommandId'>;
export type BatchId = Brand<string, 'BatchId'>;
export type JobId = Brand<string, 'JobId'>;
export type EventId = Brand<string, 'EventId'>;
export type LedgerEntryId = Brand<string, 'LedgerEntryId'>;
export type CatalogId = Brand<string, 'CatalogId'>;
export type OfferId = Brand<string, 'OfferId'>;
export type PartnershipId = Brand<string, 'PartnershipId'>;
export type SettlementId = Brand<string, 'SettlementId'>;
export type TransactionId = Brand<string, 'TransactionId'>;
export type ActorId = Brand<string, 'ActorId'>;
export type SaveId = Brand<string, 'SaveId'>;

const STABLE_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SAFE_SAVE_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isValidStableId(value: string): boolean {
  return STABLE_ID_REGEX.test(value);
}

export function createStableIdSchema<Name extends string>(label: Name) {
  return z
    .string()
    .trim()
    .regex(STABLE_ID_REGEX, `${label} must be 1..128 characters of [A-Za-z0-9._:-] starting with alphanumeric`)
    .transform((value) => value as Brand<string, Name>);
}

export function parseBrandedId<Name extends string>(value: string, label: Name): Brand<string, Name> {
  if (!isValidStableId(value)) {
    throw new RangeError(`Invalid ${label}: "${value}"`);
  }
  return value as Brand<string, Name>;
}

export const WorldIdSchema = createStableIdSchema('WorldId');
export const AirlineIdSchema = createStableIdSchema('AirlineId');
export const AirportIdSchema = createStableIdSchema('AirportId');
export const AircraftIdSchema = createStableIdSchema('AircraftId');
export const AircraftTypeIdSchema = createStableIdSchema('AircraftTypeId');
export const ServiceIdSchema = createStableIdSchema('ServiceId');
export const ThroughServiceIdSchema = createStableIdSchema('ThroughServiceId');
export const FlightLineIdSchema = createStableIdSchema('FlightLineId');
export const RotationIdSchema = createStableIdSchema('RotationId');
export const RevisionIdSchema = createStableIdSchema('RevisionId');
export const OccurrenceIdSchema = createStableIdSchema('OccurrenceId');
export const BookingIdSchema = createStableIdSchema('BookingId');
export const CohortIdSchema = createStableIdSchema('CohortId');
export const CommandIdSchema = createStableIdSchema('CommandId');
export const BatchIdSchema = createStableIdSchema('BatchId');
export const JobIdSchema = createStableIdSchema('JobId');
export const EventIdSchema = createStableIdSchema('EventId');
export const LedgerEntryIdSchema = createStableIdSchema('LedgerEntryId');
export const CatalogIdSchema = createStableIdSchema('CatalogId');
export const OfferIdSchema = createStableIdSchema('OfferId');
export const PartnershipIdSchema = createStableIdSchema('PartnershipId');
export const SettlementIdSchema = createStableIdSchema('SettlementId');
export const TransactionIdSchema = createStableIdSchema('TransactionId');
export const ActorIdSchema = createStableIdSchema('ActorId');
export const SaveIdSchema = z
  .string()
  .trim()
  .regex(
    SAFE_SAVE_ID_REGEX,
    'SaveId must be 1..128 characters of [A-Za-z0-9._-] starting with alphanumeric (Windows-safe)',
  )
  .transform((value) => value as SaveId);

export const asWorldId = (v: string): WorldId => parseBrandedId(v, 'WorldId');
export const asAirlineId = (v: string): AirlineId => parseBrandedId(v, 'AirlineId');
export const asAirportId = (v: string): AirportId => parseBrandedId(v, 'AirportId');
export const asAircraftId = (v: string): AircraftId => parseBrandedId(v, 'AircraftId');
export const asAircraftTypeId = (v: string): AircraftTypeId => parseBrandedId(v, 'AircraftTypeId');
export const asServiceId = (v: string): ServiceId => parseBrandedId(v, 'ServiceId');
export const asThroughServiceId = (v: string): ThroughServiceId => parseBrandedId(v, 'ThroughServiceId');
export const asFlightLineId = (v: string): FlightLineId => parseBrandedId(v, 'FlightLineId');
export const asRotationId = (v: string): RotationId => parseBrandedId(v, 'RotationId');
export const asRevisionId = (v: string): RevisionId => parseBrandedId(v, 'RevisionId');
export const asOccurrenceId = (v: string): OccurrenceId => parseBrandedId(v, 'OccurrenceId');
export const asBookingId = (v: string): BookingId => parseBrandedId(v, 'BookingId');
export const asCohortId = (v: string): CohortId => parseBrandedId(v, 'CohortId');
export const asCommandId = (v: string): CommandId => parseBrandedId(v, 'CommandId');
export const asBatchId = (v: string): BatchId => parseBrandedId(v, 'BatchId');
export const asJobId = (v: string): JobId => parseBrandedId(v, 'JobId');
export const asEventId = (v: string): EventId => parseBrandedId(v, 'EventId');
export const asLedgerEntryId = (v: string): LedgerEntryId => parseBrandedId(v, 'LedgerEntryId');
export const asCatalogId = (v: string): CatalogId => parseBrandedId(v, 'CatalogId');
export const asOfferId = (v: string): OfferId => parseBrandedId(v, 'OfferId');
export const asPartnershipId = (v: string): PartnershipId => parseBrandedId(v, 'PartnershipId');
export const asSettlementId = (v: string): SettlementId => parseBrandedId(v, 'SettlementId');
export const asTransactionId = (v: string): TransactionId => parseBrandedId(v, 'TransactionId');
export const asActorId = (v: string): ActorId => parseBrandedId(v, 'ActorId');
export const asSaveId = (v: string): SaveId => {
  if (!SAFE_SAVE_ID_REGEX.test(v)) {
    throw new RangeError(`Invalid SaveId: "${v}"`);
  }
  return v as SaveId;
};
