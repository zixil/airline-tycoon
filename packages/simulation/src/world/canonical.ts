import {
  CABIN_CLASS4_ORDER,
  compareCodepoint,
  normalizeCabinFaresBigInt,
  normalizeCabinFaresNumber,
  resolveCarrierPositioningMode,
  type AircraftCabinConfig,
  type CabinClass4,
  type PendingTailTransition,
  type RotationTemplate,
  type ScheduleRevision,
} from '@airline-tycoon/shared';
import { canonicalJsonStringify, sha256Hex } from '../hash/index.js';
import type { AirlineLedgerBalances } from '../ledger/index.js';
import {
  getAirlineOperatingBaseIds,
  getEffectiveAirlinePolicy,
  getEffectivePremiumnessReputationBps,
  getEffectiveSatisfactionReputationBps,
  getEffectiveStaffProficiencyBps,
  type AircraftScheduleState,
  type AircraftState,
  type AirlineState,
  type BookingManifestState,
  type CommercialServiceState,
  type FlightLineState,
  type QueuedSimulationEvent,
  type RollingSettledLegRecord,
  type ScheduledLegState,
  type ThroughServiceState,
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

function canonicalizeRotations(rotations: readonly RotationTemplate[]): RotationTemplate[] {
  return [...rotations]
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
}

function canonicalizeRevision(revision: ScheduleRevision): ScheduleRevision {
  return {
    revisionId: revision.revisionId,
    effectiveFromMinute: revision.effectiveFromMinute,
    rotations: canonicalizeRotations(revision.rotations),
  };
}

function canonicalizePendingTransition(pt: PendingTailTransition): Record<string, unknown> {
  let action: Record<string, unknown>;
  if (pt.action.kind === 'set_schedule') {
    action = {
      kind: 'set_schedule',
      ...(pt.action.flightLineId !== undefined ? { flightLineId: pt.action.flightLineId } : {}),
      rotations: canonicalizeRotations(pt.action.rotations),
    };
  } else if (pt.action.kind === 'reconfigure_cabin') {
    action = {
      kind: 'reconfigure_cabin',
      cabinConfig: pt.action.cabinConfig,
    };
  } else if (pt.action.kind === 'unassign_and_followup') {
    action = {
      kind: 'unassign_and_followup',
      ...(pt.action.cabinConfig !== undefined ? { cabinConfig: pt.action.cabinConfig } : {}),
      ...(pt.action.rebaseToAirportId !== undefined
        ? { rebaseToAirportId: pt.action.rebaseToAirportId }
        : {}),
      ...(pt.action.sellAircraft === true ? { sellAircraft: true } : {}),
    };
  } else {
    const f = pt.action.followup;
    const activeFollowup =
      f !== undefined &&
      (f.cabinConfig !== undefined || f.rebaseToAirportId !== undefined || f.sellAircraft === true)
        ? f
        : undefined;
    action = {
      kind: 'ferry_recall_to_base',
      ...(pt.action.ferryHopAirportIds !== undefined && pt.action.ferryHopAirportIds.length > 0
        ? { ferryHopAirportIds: [...pt.action.ferryHopAirportIds] }
        : {}),
      ...(activeFollowup !== undefined
        ? {
            followup: {
              ...(activeFollowup.cabinConfig !== undefined
                ? { cabinConfig: activeFollowup.cabinConfig }
                : {}),
              ...(activeFollowup.rebaseToAirportId !== undefined
                ? { rebaseToAirportId: activeFollowup.rebaseToAirportId }
                : {}),
              ...(activeFollowup.sellAircraft === true ? { sellAircraft: true } : {}),
            },
          }
        : {}),
    };
  }
  return {
    trigger: pt.trigger,
    queuedAtMinute: pt.queuedAtMinute,
    action,
  };
}

function canonicalizeAircraft(ac: AircraftState): unknown {
  if (ac.pendingTransition === undefined) {
    return ac;
  }
  return {
    ...ac,
    pendingTransition: canonicalizePendingTransition(ac.pendingTransition),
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
  const itin = booking.itinerary;
  return {
    ...booking,
    itinerary: {
      id: itin.id,
      nestOwnerAirlineId: itin.nestOwnerAirlineId,
      legOccurrenceIds: [...itin.legOccurrenceIds],
      connectionKinds: [...itin.connectionKinds],
      totalFareCents: itin.totalFareCents,
      departureMinute: itin.departureMinute,
      arrivalMinute: itin.arrivalMinute,
      ...(itin.cabinClass !== undefined ? { cabinClass: itin.cabinClass } : {}),
    },
    settledLegOccurrenceIds: [...booking.settledLegOccurrenceIds].sort(compareCodepoint),
  };
}

function canonicalizeService(service: CommercialServiceState): Record<string, unknown> {
  const cabinFares = normalizeCabinFaresBigInt(service.cabinFaresCents);
  return {
    id: service.id,
    airlineId: service.airlineId,
    originId: service.originId,
    destinationId: service.destinationId,
    fareCents: service.fareCents,
    ...(cabinFares !== undefined ? { cabinFaresCents: cabinFares } : {}),
    ...(service.maxBoardedPassengers !== undefined
      ? { maxBoardedPassengers: service.maxBoardedPassengers }
      : {}),
    fareHistory: service.fareHistory,
    lifecycle: service.lifecycle,
    discontinueEffectiveMinute: service.discontinueEffectiveMinute,
  };
}

function canonicalizeThroughService(ts: ThroughServiceState): Record<string, unknown> {
  const cabinFares = normalizeCabinFaresBigInt(ts.cabinFaresCents);
  return {
    id: ts.id,
    airlineId: ts.airlineId,
    legServiceIds: [...ts.legServiceIds],
    fareCents: ts.fareCents,
    ...(cabinFares !== undefined ? { cabinFaresCents: cabinFares } : {}),
    ...(ts.maxBoardedPassengers !== undefined
      ? { maxBoardedPassengers: ts.maxBoardedPassengers }
      : {}),
    fareHistory: ts.fareHistory,
    lifecycle: ts.lifecycle,
    discontinueEffectiveMinute: ts.discontinueEffectiveMinute,
  };
}

function canonicalizeOccurrence(occ: ScheduledLegState): Record<string, unknown> {
  let normalizedByCabin: Partial<Record<CabinClass4, number>> | undefined;
  if (occ.reservedSeatsByCabin) {
    const out: Partial<Record<CabinClass4, number>> = {};
    let hasAny = false;
    for (const cls of CABIN_CLASS4_ORDER) {
      const cnt = occ.reservedSeatsByCabin[cls];
      if (cnt !== undefined && cnt > 0) {
        out[cls] = cnt;
        hasAny = true;
      }
    }
    if (hasAny) {
      normalizedByCabin = out;
    }
  }
  return {
    id: occ.id,
    rotationId: occ.rotationId,
    revisionId: occ.revisionId,
    legId: occ.legId,
    absoluteRotationStartWeek: occ.absoluteRotationStartWeek,
    serviceId: occ.serviceId,
    aircraftId: occ.aircraftId,
    operatingAirlineId: occ.operatingAirlineId,
    originId: occ.originId,
    destinationId: occ.destinationId,
    departureMinute: occ.departureMinute,
    arrivalMinute: occ.arrivalMinute,
    reservedDwellAfterArrivalMinutes: occ.reservedDwellAfterArrivalMinutes,
    capacity: occ.capacity,
    reservedSeats: occ.reservedSeats,
    ...(normalizedByCabin !== undefined ? { reservedSeatsByCabin: normalizedByCabin } : {}),
    frozen: occ.frozen,
    ...(occ.isFerry === true ? { isFerry: true } : {}),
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

function canonicalizeWeeklyBucket(
  bucket: WeeklyAirlineMetricsBucket,
  isV1: boolean,
): Record<string, unknown> {
  const ancillaryRevenueCents = bucket.ancillaryRevenueCents ?? 0n;
  return {
    offeredSeats: bucket.offeredSeats,
    boardedSeats: bucket.boardedSeats,
    rpkMeters: bucket.rpkMeters,
    askMeters: bucket.askMeters,
    legRevenueCents: bucket.legRevenueCents,
    ...(isV1 || ancillaryRevenueCents !== 0n ? { ancillaryRevenueCents } : {}),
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
  isV1: boolean,
): Record<string, unknown> {
  return {
    weekIndex: accumulator.weekIndex,
    byAirline: sortRecordByKey(accumulator.byAirline, (b) => canonicalizeWeeklyBucket(b, isV1)),
  };
}

function canonicalizeFlightLine(fl: FlightLineState): Record<string, unknown> {
  const sortedWeekdays = [...fl.activeWeekdays].sort((a, b) => a - b);
  const sortedThrough = [...fl.throughDraftFares]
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
    });
  const legExtra = fl.legExtraFlightMinutes;
  const hasNonZeroExtra = legExtra !== undefined && legExtra.some((m) => m > 0);
  const repeatsPerDay = fl.repeatsPerDay !== undefined && fl.repeatsPerDay > 1 ? fl.repeatsPerDay : undefined;
  const flCabinFares = normalizeCabinFaresNumber(fl.cabinFaresCents);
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
    ...(repeatsPerDay !== undefined ? { repeatsPerDay } : {}),
    activeWeekdays: sortedWeekdays,
    legServiceIds: [...fl.legServiceIds],
    ...(flCabinFares !== undefined ? { cabinFaresCents: flCabinFares } : {}),
    throughDraftFares: sortedThrough,
  };
}

function canonicalizeLedgerBalances(
  ledger: AirlineLedgerBalances,
  isV1: boolean,
): Record<string, unknown> {
  return {
    cash: ledger.cash,
    aircraft_assets: ledger.aircraft_assets,
    accumulated_depreciation: ledger.accumulated_depreciation,
    debt: ledger.debt,
    equity: ledger.equity,
    ticket_revenue: ledger.ticket_revenue,
    ...(isV1 || ledger.ancillary_revenue !== 0n
      ? { ancillary_revenue: ledger.ancillary_revenue }
      : {}),
    operating_expenses: ledger.operating_expenses,
    depreciation_expense: ledger.depreciation_expense,
    interest_expense: ledger.interest_expense,
  };
}

function canonicalizeAirline(airline: AirlineState, isV1: boolean): Record<string, unknown> {
  const bases = getAirlineOperatingBaseIds(airline);
  const isDefaultSingleBase = bases.length === 1 && bases[0] === airline.homeAirportId;
  const flightLinesRecord = airline.flightLines;
  const hasFlightLines =
    flightLinesRecord !== undefined && Object.keys(flightLinesRecord).length > 0;
  const disruptions =
    isV1 && airline.recentDisruptions && airline.recentDisruptions.length > 0
      ? [...airline.recentDisruptions].sort((a, b) =>
          a.atMinute !== b.atMinute
            ? a.atMinute - b.atMinute
            : a.voidedPassengers - b.voidedPassengers,
        )
      : undefined;
  return {
    id: airline.id,
    name: airline.name,
    ...(isV1 && airline.code !== undefined ? { code: airline.code } : {}),
    ...(isV1 && airline.brandColorHex !== undefined
      ? { brandColorHex: airline.brandColorHex.toUpperCase() }
      : {}),
    isHuman: airline.isHuman,
    homeAirportId: airline.homeAirportId,
    ...(isDefaultSingleBase ? {} : { operatingBaseIds: [...bases].sort(compareCodepoint) }),
    status: airline.status,
    ledger: canonicalizeLedgerBalances(airline.ledger, isV1),
    ...(hasFlightLines
      ? { flightLines: sortRecordByKey(flightLinesRecord, canonicalizeFlightLine) }
      : {}),
    ...(isV1
      ? {
          policy: getEffectiveAirlinePolicy(airline),
          ...(airline.lastPolicyChangeMinute !== undefined
            ? { lastPolicyChangeMinute: airline.lastPolicyChangeMinute }
            : {}),
          staffProficiencyBps: getEffectiveStaffProficiencyBps(airline),
          premiumnessReputationBps: getEffectivePremiumnessReputationBps(airline),
          satisfactionReputationBps: getEffectiveSatisfactionReputationBps(airline),
          ...(disruptions !== undefined ? { recentDisruptions: disruptions } : {}),
        }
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
    ...(settings.aiCount !== undefined ? { aiCount: settings.aiCount } : {}),
    ...(settings.clockMode === 'realtime' ? { clockMode: 'realtime' } : {}),
    ...(settings.carrierPositioningMode === 'v1' ? { carrierPositioningMode: 'v1' } : {}),
  };
}

function canonicalizePositiveCabinNumbers(
  rec: Partial<Readonly<Record<CabinClass4, number>>> | undefined,
): Partial<Record<CabinClass4, number>> | undefined {
  if (!rec) return undefined;
  const out: Partial<Record<CabinClass4, number>> = {};
  let hasAny = false;
  for (const cls of CABIN_CLASS4_ORDER) {
    const val = rec[cls];
    if (val !== undefined && val > 0) {
      out[cls] = val;
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

function canonicalizePositiveCabinBigInts(
  rec: Partial<Readonly<Record<CabinClass4, bigint>>> | undefined,
): Partial<Record<CabinClass4, bigint>> | undefined {
  if (!rec) return undefined;
  const out: Partial<Record<CabinClass4, bigint>> = {};
  let hasAny = false;
  for (const cls of CABIN_CLASS4_ORDER) {
    const val = rec[cls];
    if (val !== undefined && val > 0n) {
      out[cls] = val;
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

function canonicalizeRollingSettledLeg(
  rec: RollingSettledLegRecord,
  isV1: boolean,
): Record<string, unknown> {
  const offeredByCabin = canonicalizePositiveCabinNumbers(rec.offeredSeatsByCabin);
  const boardedByCabin = canonicalizePositiveCabinNumbers(rec.boardedPassengersByCabin);
  const revenueByCabin = canonicalizePositiveCabinBigInts(rec.legRevenueCentsByCabin);
  return {
    occurrenceId: rec.occurrenceId,
    serviceId: rec.serviceId,
    airlineId: rec.airlineId,
    originId: rec.originId,
    destinationId: rec.destinationId,
    departureMinute: rec.departureMinute,
    arrivalMinute: rec.arrivalMinute,
    offeredSeats: rec.offeredSeats,
    boardedPassengers: rec.boardedPassengers,
    legRevenueCents: rec.legRevenueCents,
    ...(rec.ancillaryRevenueCents !== undefined && rec.ancillaryRevenueCents > 0n
      ? { ancillaryRevenueCents: rec.ancillaryRevenueCents }
      : {}),
    legOperatingCostCents: rec.legOperatingCostCents,
    ...(offeredByCabin !== undefined ? { offeredSeatsByCabin: offeredByCabin } : {}),
    ...(boardedByCabin !== undefined ? { boardedPassengersByCabin: boardedByCabin } : {}),
    ...(revenueByCabin !== undefined ? { legRevenueCentsByCabin: revenueByCabin } : {}),
    ...(isV1 && rec.aircraftTypeId !== undefined ? { aircraftTypeId: rec.aircraftTypeId } : {}),
    ...(isV1 && rec.cabinConfig !== undefined ? { cabinConfig: rec.cabinConfig } : {}),
    ...(isV1 && rec.turnaroundSlackMinutes !== undefined
      ? { turnaroundSlackMinutes: rec.turnaroundSlackMinutes }
      : {}),
    ...(rec.isFerry === true ? { isFerry: true } : {}),
  };
}

function compareRollingSettledLegs(a: RollingSettledLegRecord, b: RollingSettledLegRecord): number {
  if (a.arrivalMinute !== b.arrivalMinute) {
    return a.arrivalMinute - b.arrivalMinute;
  }
  if (a.departureMinute !== b.departureMinute) {
    return a.departureMinute - b.departureMinute;
  }
  return compareCodepoint(a.occurrenceId, b.occurrenceId);
}

/**
 * Encodes `rollingSettledLegs` for `'realtime'` `'v1'` checkpoints as a string-table- and
 * cabinConfig-table-indexed columnar tuple payload (`ADR 0017 §2.3.2`), shrinking `50,000`
 * settled legs by ~5–7x while remaining 100% lossless and deterministic.
 */
function encodeCompactRollingSettledLegs(
  legs: readonly RollingSettledLegRecord[],
): Record<string, unknown> {
  const sorted = [...legs].sort(compareRollingSettledLegs);
  const strings: string[] = [];
  const stringIdxByVal = new Map<string, number>();
  const internString = (val: string): number => {
    const existing = stringIdxByVal.get(val);
    if (existing !== undefined) {
      return existing;
    }
    const idx = strings.length;
    strings.push(val);
    stringIdxByVal.set(val, idx);
    return idx;
  };

  const cabinConfigs: AircraftCabinConfig[] = [];
  const cabinIdxByJson = new Map<string, number>();
  const internCabinConfig = (cfg: AircraftCabinConfig | undefined): number => {
    if (cfg === undefined) return -1;
    const key = canonicalJsonStringify(cfg);
    const existing = cabinIdxByJson.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const idx = cabinConfigs.length;
    cabinConfigs.push(cfg);
    cabinIdxByJson.set(key, idx);
    return idx;
  };

  const encodeCabinNumbersTuple = (
    rec: Partial<Readonly<Record<CabinClass4, number>>> | undefined,
  ): readonly [number, number, number, number] | 0 => {
    if (!rec) return 0;
    const e = rec.economy !== undefined && rec.economy > 0 ? rec.economy : 0;
    const pe = rec.premiumEconomy !== undefined && rec.premiumEconomy > 0 ? rec.premiumEconomy : 0;
    const b = rec.business !== undefined && rec.business > 0 ? rec.business : 0;
    const f = rec.first !== undefined && rec.first > 0 ? rec.first : 0;
    return e > 0 || pe > 0 || b > 0 || f > 0 ? [e, pe, b, f] : 0;
  };

  const encodeCabinBigIntsTuple = (
    rec: Partial<Readonly<Record<CabinClass4, bigint>>> | undefined,
  ): readonly [bigint, bigint, bigint, bigint] | 0 => {
    if (!rec) return 0;
    const e = rec.economy !== undefined && rec.economy > 0n ? rec.economy : 0n;
    const pe =
      rec.premiumEconomy !== undefined && rec.premiumEconomy > 0n ? rec.premiumEconomy : 0n;
    const b = rec.business !== undefined && rec.business > 0n ? rec.business : 0n;
    const f = rec.first !== undefined && rec.first > 0n ? rec.first : 0n;
    return e > 0n || pe > 0n || b > 0n || f > 0n ? [e, pe, b, f] : 0;
  };

  const rows: unknown[] = new Array<unknown>(sorted.length);
  for (let i = 0; i < sorted.length; i += 1) {
    const rec = sorted[i];
    if (!rec) continue;
    const svcIdx = internString(rec.serviceId);
    const airIdx = internString(rec.airlineId);
    const origIdx = internString(rec.originId);
    const destIdx = internString(rec.destinationId);
    const acTypeIdx = rec.aircraftTypeId !== undefined ? internString(rec.aircraftTypeId) : -1;
    const acIdIdx = rec.aircraftId !== undefined ? internString(rec.aircraftId) : -1;
    const cabinCfgIdx = internCabinConfig(rec.cabinConfig);
    const anc =
      rec.ancillaryRevenueCents !== undefined && rec.ancillaryRevenueCents > 0n
        ? rec.ancillaryRevenueCents
        : 0n;
    const slack = rec.turnaroundSlackMinutes !== undefined ? rec.turnaroundSlackMinutes : -1;
    const ferryFlag = rec.isFerry === true ? 1 : 0;

    rows[i] = [
      rec.occurrenceId,
      svcIdx,
      airIdx,
      origIdx,
      destIdx,
      rec.departureMinute,
      rec.arrivalMinute,
      rec.offeredSeats,
      rec.boardedPassengers,
      rec.legRevenueCents,
      anc,
      rec.legOperatingCostCents,
      ferryFlag,
      acTypeIdx,
      cabinCfgIdx,
      slack,
      encodeCabinNumbersTuple(rec.offeredSeatsByCabin),
      encodeCabinNumbersTuple(rec.boardedPassengersByCabin),
      encodeCabinBigIntsTuple(rec.legRevenueCentsByCabin),
      acIdIdx,
    ];
  }

  return {
    v: 1,
    strings,
    ...(cabinConfigs.length > 0 ? { cabinConfigs } : {}),
    rows,
  };
}

/**
 * Strips non-authoritative operational metadata and normalizes all maps and entity arrays
 * into canonical deterministic ordering for hashing and checkpoint serialization.
 */
export function canonicalizeWorldState(state: WorldState): Record<string, unknown> {
  const isV1 = resolveCarrierPositioningMode(state.settings) === 'v1';
  const useCompactRolling = state.settings.clockMode === 'realtime' && isV1;
  const rollingLegs =
    state.rollingSettledLegs !== undefined && state.rollingSettledLegs.length > 0
      ? state.rollingSettledLegs
      : undefined;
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
    airlines: sortRecordByKey(state.airlines, (a) => canonicalizeAirline(a, isV1)),
    fleet: sortRecordByKey(state.fleet, canonicalizeAircraft),
    services: sortRecordByKey(state.services, canonicalizeService),
    throughServices: sortRecordByKey(state.throughServices, canonicalizeThroughService),
    schedules: sortRecordByKey(state.schedules, canonicalizeScheduleState),
    occurrences: sortRecordByKey(state.occurrences, canonicalizeOccurrence),
    bookings: sortRecordByKey(state.bookings, canonicalizeBooking),
    partnershipOffers: sortRecordByKey(state.partnershipOffers),
    partnerships: sortRecordByKey(state.partnerships),
    eventQueue: [...state.eventQueue].sort(compareQueuedEvents),
    settledIds: [...state.settledIds].sort(compareCodepoint),
    ...(state.eventSequenceCounter !== undefined
      ? { eventSequenceCounter: state.eventSequenceCounter }
      : {}),
    ...(state.weekAccumulator !== undefined
      ? { weekAccumulator: canonicalizeWeekAccumulator(state.weekAccumulator, isV1) }
      : {}),
    ...(rollingLegs !== undefined
      ? useCompactRolling
        ? { compactRollingSettledLegs: encodeCompactRollingSettledLegs(rollingLegs) }
        : {
            rollingSettledLegs: [...rollingLegs]
              .sort(compareRollingSettledLegs)
              .map((leg) => canonicalizeRollingSettledLeg(leg, isV1)),
          }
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
