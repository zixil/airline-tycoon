import {
  MINUTES_PER_WEEK,
  asSimMinute,
  compareCodepoint,
  createSeededRng,
  floorDiv,
  type AirlineId,
  type ScheduleRevision,
} from '@airline-tycoon/shared';
import { EVENT_PRIORITY, WORLD_EPOCH_MINUTE } from '../clock/index.js';
import {
  activateDueScheduleRevisions,
  materializeAircraftOccurrences,
} from '../fleet/index.js';
import { createEmptyLedgerBalances } from '../ledger/index.js';
import type { CatalogIndex } from '../network/catalog.js';
import { activateDueServiceDiscontinuations } from '../network/services.js';
import type { WeekReport } from '../step/economics.js';
import type {
  AircraftScheduleState,
  AircraftState,
  AirlineState,
  BookingManifestState,
  CommercialServiceState,
  PartnershipOfferState,
  QueuedSimulationEvent,
  ScheduledLegState,
  ThroughServiceState,
  WorldState,
} from './index.js';

/**
 * Computes the next UTC week-boundary minute at or after `simMinute`
 * where queued command batches take effect.
 */
export function resolveNextCommandBoundaryMinute(simMinute: number): number {
  if (!Number.isSafeInteger(simMinute) || simMinute < 0) {
    throw new RangeError(`simMinute must be a nonnegative safe integer, received ${String(simMinute)}`);
  }
  if (simMinute % MINUTES_PER_WEEK === 0) {
    return simMinute;
  }
  return (floorDiv(simMinute, MINUTES_PER_WEEK) + 1) * MINUTES_PER_WEEK;
}

/**
 * Extracts public-only completed OD market trip totals across all carriers.
 * Completed OD counts reflect only already-arrived journeys and never expose
 * carrier private cash, costs, or future bookings.
 */
export function extractPublicCompletedOdTotals(
  state: WorldState,
  recentReports?: readonly WeekReport[],
): Readonly<Record<string, bigint>> {
  const totals = new Map<string, bigint>();

  if (recentReports && recentReports.length > 0) {
    const latest = recentReports[recentReports.length - 1];
    if (latest) {
      for (const airlineId of Object.keys(latest.airlines).sort(compareCodepoint)) {
        const rep = latest.airlines[airlineId];
        if (!rep) continue;
        // If marketShareByOdBps is present, exact market counts can also be accumulated from weekAccumulator or report.
        for (const odKey of Object.keys(rep.marketShareByOdBps)) {
          if (!totals.has(odKey)) {
            totals.set(odKey, 0n);
          }
        }
      }
    }
  }

  if (state.weekAccumulator) {
    for (const airlineId of Object.keys(state.weekAccumulator.byAirline).sort(compareCodepoint)) {
      const bucket = state.weekAccumulator.byAirline[airlineId];
      if (!bucket) continue;
      for (const [odKey, count] of Object.entries(bucket.completedOdTripsByMarket)) {
        if (count > 0n) {
          totals.set(odKey, (totals.get(odKey) ?? 0n) + count);
        }
      }
    }
  }

  // Also count completed booking manifests currently retained in state if accumulator was just reset at close.
  if ([...totals.values()].every((v) => v === 0n)) {
    for (const bookingId of Object.keys(state.bookings).sort(compareCodepoint)) {
      const manifest = state.bookings[bookingId];
      if (!manifest || manifest.status !== 'completed') continue;
      const firstOccId = manifest.itinerary.legOccurrenceIds[0];
      const lastOccId =
        manifest.itinerary.legOccurrenceIds[manifest.itinerary.legOccurrenceIds.length - 1];
      const firstOcc = firstOccId ? state.occurrences[firstOccId] : undefined;
      const lastOcc = lastOccId ? state.occurrences[lastOccId] : undefined;
      if (firstOcc && lastOcc) {
        const odKey = `${firstOcc.originId}:${lastOcc.destinationId}`;
        totals.set(odKey, (totals.get(odKey) ?? 0n) + BigInt(manifest.passengerCount));
      }
    }
  }

  const record: Record<string, bigint> = {};
  for (const odKey of [...totals.keys()].sort(compareCodepoint)) {
    const count = totals.get(odKey) ?? 0n;
    if (count > 0n) {
      record[odKey] = count;
    }
  }
  return record;
}

/**
 * Pure read-only simulation projection enforcing the AI public information barrier:
 * - Preserves ONLY `actorAirlineId`'s private ledger/cash, fleet book values, pending revisions,
 *   retirement cutoffs, service discontinuations, own bookings, and own per-occurrence `reservedSeats`.
 * - Strips all other airlines' private cash/ledgers, sold aircraft, fleet book values,
 *   unactivated future `ScheduleRevision`s (`effectiveFromMinute > clock.simMinute`),
 *   unactivated future `RetireAircraft` cutoffs (`retirementEffectiveMinute > clock.simMinute`),
 *   unactivated future `CancelService`/`CancelThroughService` cutoffs (`> clock.simMinute`),
 *   private `fareHistory`, bookings, per-occurrence `reservedSeats`, queued events, and RNG state.
 */
export function projectWorldStateForActor(params: {
  readonly state: WorldState;
  readonly actorAirlineId: AirlineId;
  readonly catalog?: CatalogIndex;
}): WorldState {
  const { state, actorAirlineId, catalog } = params;
  if (!state.airlines[actorAirlineId]) {
    throw new RangeError(`Unknown actorAirlineId "${actorAirlineId}" in projectWorldStateForActor`);
  }

  const simMinute = state.clock.simMinute;
  const simMinuteNum = Number(simMinute);
  const nextBoundaryNum = resolveNextCommandBoundaryMinute(simMinuteNum);

  // Promote any already-due revisions/discontinuations (<= simMinute) on a read-only working view
  // before stripping unactivated (> simMinute) future plans of other carriers.
  const duePromoted = activateDueServiceDiscontinuations(
    activateDueScheduleRevisions(state, simMinute),
    simMinute,
  );

  // 1. Redact airlines: zero out all private ledgers except actorAirlineId.
  const nextAirlines: Record<string, AirlineState> = {};
  for (const airlineId of Object.keys(duePromoted.airlines).sort(compareCodepoint)) {
    const airline = duePromoted.airlines[airlineId];
    if (!airline) continue;
    if (airline.id === actorAirlineId) {
      nextAirlines[airlineId] = airline;
    } else {
      nextAirlines[airlineId] = {
        id: airline.id,
        name: airline.name,
        isHuman: airline.isHuman,
        homeAirportId: airline.homeAirportId,
        status: airline.status,
        ledger: createEmptyLedgerBalances(),
      };
    }
  }

  // 2. Redact fleet & schedules: strip other carriers' sold tails, book values, unactivated pending revisions,
  //    and unactivated future retirement cutoffs.
  const nextFleet: Record<string, AircraftState> = {};
  const nextSchedules: Record<string, AircraftScheduleState> = {};
  const ownAircraftIds = new Set<string>();
  const strippedOtherRevisionIds = new Set<string>();

  // Identify any in-progress carry-in occurrences (< simMinute) of other carriers so we retain their archived revision if needed.
  const carryInRevisionIdsByAircraft = new Map<string, Set<string>>();
  for (const occ of Object.values(duePromoted.occurrences)) {
    if (
      occ.operatingAirlineId !== actorAirlineId &&
      Number(occ.departureMinute) < simMinuteNum &&
      Number(occ.arrivalMinute) + occ.reservedDwellAfterArrivalMinutes >= Math.max(0, simMinuteNum - 60)
    ) {
      const set = carryInRevisionIdsByAircraft.get(occ.aircraftId) ?? new Set<string>();
      set.add(occ.revisionId);
      carryInRevisionIdsByAircraft.set(occ.aircraftId, set);
    }
  }

  for (const acId of Object.keys(duePromoted.fleet).sort(compareCodepoint)) {
    const ac = duePromoted.fleet[acId];
    if (!ac) continue;

    if (ac.ownerAirlineId === actorAirlineId) {
      ownAircraftIds.add(ac.id);
      nextFleet[acId] = ac;
      const ownSched = duePromoted.schedules[acId];
      if (ownSched) {
        nextSchedules[acId] = ownSched;
      }
      continue;
    }

    // Other carrier: omit historical sold aircraft so past disposals do not leak fleet IDs/counts.
    if (ac.lifecycle === 'sold') {
      continue;
    }

    // Unactivated future RetireAircraft cutoff (> simMinute) is private to that carrier.
    const hasPublicRetirement =
      ac.retirementEffectiveMinute !== null && Number(ac.retirementEffectiveMinute) <= simMinuteNum;

    nextFleet[acId] = {
      id: ac.id,
      ownerAirlineId: ac.ownerAirlineId,
      typeId: ac.typeId,
      maintenanceBaseId: ac.maintenanceBaseId,
      currentAirportId: ac.currentAirportId,
      lifecycle: hasPublicRetirement ? 'retiring' : 'active',
      purchasePriceCents: 1n,
      accumulatedDepreciationCents: 0n,
      purchasedAtMinute: WORLD_EPOCH_MINUTE,
      groundOccupancyUntilMinute: ac.groundOccupancyUntilMinute,
      retirementEffectiveMinute: hasPublicRetirement ? ac.retirementEffectiveMinute : null,
      saleSettlementId: null,
      ...(ac.inFlightOccurrenceId !== undefined
        ? { inFlightOccurrenceId: ac.inFlightOccurrenceId }
        : {}),
    };

    const sched = duePromoted.schedules[acId];
    if (sched) {
      for (const pending of sched.pendingRevisions) {
        if (pending.effectiveFromMinute > simMinuteNum) {
          strippedOtherRevisionIds.add(pending.revisionId);
        }
      }
      const carryInRevs = carryInRevisionIdsByAircraft.get(acId);
      const retainedArchived: ScheduleRevision[] = (sched.archivedRevisions ?? []).filter((rev) =>
        Boolean(carryInRevs?.has(rev.revisionId)),
      );
      for (const arch of sched.archivedRevisions ?? []) {
        if (!carryInRevs?.has(arch.revisionId)) {
          strippedOtherRevisionIds.add(arch.revisionId);
        }
      }

      nextSchedules[acId] = {
        aircraftId: ac.id,
        activeRevision: sched.activeRevision,
        pendingRevisions: [],
        ...(retainedArchived.length > 0 ? { archivedRevisions: retainedArchived } : {}),
      };
    }
  }

  // 3. Redact services & through-services: strip private fareHistory and unactivated (> simMinute) discontinuations.
  const nextServices: Record<string, CommercialServiceState> = {};
  const ownServiceIds = new Set<string>();
  for (const svcId of Object.keys(duePromoted.services).sort(compareCodepoint)) {
    const svc = duePromoted.services[svcId];
    if (!svc) continue;
    if (svc.airlineId === actorAirlineId) {
      ownServiceIds.add(svc.id);
      nextServices[svcId] = svc;
      continue;
    }
    if (svc.lifecycle === 'discontinued') {
      continue;
    }
    const publicDiscontinuing =
      svc.discontinueEffectiveMinute !== null && Number(svc.discontinueEffectiveMinute) <= simMinuteNum;
    nextServices[svcId] = {
      id: svc.id,
      airlineId: svc.airlineId,
      originId: svc.originId,
      destinationId: svc.destinationId,
      fareCents: svc.fareCents,
      fareHistory: [],
      lifecycle: publicDiscontinuing ? svc.lifecycle : 'active',
      discontinueEffectiveMinute: publicDiscontinuing ? svc.discontinueEffectiveMinute : null,
    };
  }

  const nextThroughServices: Record<string, ThroughServiceState> = {};
  const ownThroughServiceIds = new Set<string>();
  for (const tsId of Object.keys(duePromoted.throughServices).sort(compareCodepoint)) {
    const ts = duePromoted.throughServices[tsId];
    if (!ts) continue;
    if (ts.airlineId === actorAirlineId) {
      ownThroughServiceIds.add(ts.id);
      nextThroughServices[tsId] = ts;
      continue;
    }
    if (ts.lifecycle === 'discontinued') {
      continue;
    }
    if (!ts.legServiceIds.every((legSvcId) => nextServices[legSvcId] !== undefined)) {
      continue;
    }
    const publicDiscontinuing =
      ts.discontinueEffectiveMinute !== null && Number(ts.discontinueEffectiveMinute) <= simMinuteNum;
    nextThroughServices[tsId] = {
      id: ts.id,
      airlineId: ts.airlineId,
      legServiceIds: ts.legServiceIds,
      fareCents: ts.fareCents,
      fareHistory: [],
      lifecycle: publicDiscontinuing ? ts.lifecycle : 'active',
      discontinueEffectiveMinute: publicDiscontinuing ? ts.discontinueEffectiveMinute : null,
    };
  }

  // 4. Redact occurrences & bookings: keep actor's own occurrences/bookings; strip all other carriers'
  //    bookings and per-occurrence reservedSeats, and re-materialize other carriers' future occurrences
  //    strictly from their public activeRevision.
  const nextOccurrences: Record<string, ScheduledLegState> = {};
  const ownOccurrenceIds = new Set<string>();

  for (const occId of Object.keys(duePromoted.occurrences).sort(compareCodepoint)) {
    const occ = duePromoted.occurrences[occId];
    if (!occ) continue;

    if (occ.operatingAirlineId === actorAirlineId) {
      ownOccurrenceIds.add(occ.id);
      nextOccurrences[occId] = occ;
      continue;
    }

    if (!nextFleet[occ.aircraftId] || !nextServices[occ.serviceId]) {
      continue;
    }

    if (Number(occ.departureMinute) < simMinuteNum) {
      const relevantCarryIn =
        Number(occ.arrivalMinute) + occ.reservedDwellAfterArrivalMinutes >=
          Math.max(0, simMinuteNum - 60) ||
        nextFleet[occ.aircraftId]?.inFlightOccurrenceId === occ.id;
      if (relevantCarryIn) {
        nextOccurrences[occId] = {
          ...occ,
          reservedSeats: 0,
          frozen: true,
        };
      }
      continue;
    }

    // Future occurrence of another carrier: when catalog is omitted, keep only non-stripped active-revision legs with zeroed seats.
    if (!catalog && !strippedOtherRevisionIds.has(occ.revisionId)) {
      nextOccurrences[occId] = {
        ...occ,
        reservedSeats: 0,
        frozen: false,
      };
    }
  }

  const nextBookings: Record<string, BookingManifestState> = {};
  for (const bookingId of Object.keys(duePromoted.bookings).sort(compareCodepoint)) {
    const manifest = duePromoted.bookings[bookingId];
    if (!manifest) continue;
    const touchesActor =
      manifest.itinerary.nestOwnerAirlineId === actorAirlineId ||
      manifest.itinerary.legOccurrenceIds.every((occId) => ownOccurrenceIds.has(occId));
    if (touchesActor && manifest.itinerary.legOccurrenceIds.every((occId) => nextOccurrences[occId] !== undefined)) {
      nextBookings[bookingId] = manifest;
    }
  }

  // 5. Redact partnership offers & relationships:
  //    - keep only offers involving actorAirlineId;
  //    - keep actor's own partnerships verbatim; for third-party pairs, expose only public active
  //      partnerships (effectiveFromMinute <= simMinute and not yet ended at simMinute), hiding
  //      unactivated future third-party cutoffs (> simMinute).
  const nextOffers: Record<string, PartnershipOfferState> = {};
  for (const offerId of Object.keys(duePromoted.partnershipOffers).sort(compareCodepoint)) {
    const offer = duePromoted.partnershipOffers[offerId];
    if (!offer) continue;
    if (offer.fromAirlineId === actorAirlineId || offer.toAirlineId === actorAirlineId) {
      nextOffers[offerId] = offer;
    }
  }

  const nextPartnerships: Record<string, (typeof duePromoted.partnerships)[string]> = {};
  for (const pId of Object.keys(duePromoted.partnerships).sort(compareCodepoint)) {
    const p = duePromoted.partnerships[pId];
    if (!p) continue;
    if (p.airlineAId === actorAirlineId || p.airlineBId === actorAirlineId) {
      nextPartnerships[pId] = p;
      continue;
    }
    if (Number(p.effectiveFromMinute) > simMinuteNum) {
      continue;
    }
    if (p.effectiveUntilMinute !== null && Number(p.effectiveUntilMinute) <= simMinuteNum) {
      continue;
    }
    nextPartnerships[pId] =
      p.effectiveUntilMinute !== null && Number(p.effectiveUntilMinute) > simMinuteNum
        ? { ...p, effectiveUntilMinute: null }
        : p;
  }

  // 6. Redact eventQueue, sequence counters, settledIds, and RNG so other carriers' hidden actions cannot leak via counters.
  const retainedActorEvents: QueuedSimulationEvent[] = [];
  for (const ev of duePromoted.eventQueue) {
    let belongsToActor = false;
    if (ev.kind === 'revision_activation' || ev.kind === 'aircraft_retirement') {
      const acId = typeof ev.payload.aircraftId === 'string' ? ev.payload.aircraftId : '';
      belongsToActor = ownAircraftIds.has(acId);
    } else if (ev.kind === 'service_discontinuation') {
      const svcId = typeof ev.payload.serviceId === 'string' ? ev.payload.serviceId : '';
      const tsId = typeof ev.payload.throughServiceId === 'string' ? ev.payload.throughServiceId : '';
      belongsToActor = ownServiceIds.has(svcId) || ownThroughServiceIds.has(tsId);
    } else if (ev.kind === 'command_batch') {
      const batch = ev.payload.batch as { readonly commands?: readonly { readonly airlineId?: string }[] } | undefined;
      belongsToActor = Boolean(
        batch?.commands &&
          batch.commands.length > 0 &&
          batch.commands.every((c) => c.airlineId === actorAirlineId),
      );
    }
    if (belongsToActor) {
      retainedActorEvents.push(ev);
    }
  }

  retainedActorEvents.sort((a, b) => {
    if (a.simMinute !== b.simMinute) return a.simMinute - b.simMinute;
    if (a.priority !== b.priority) return a.priority - b.priority;
    return compareCodepoint(a.id, b.id);
  });

  const normalizedQueue: QueuedSimulationEvent[] = retainedActorEvents.map((ev, idx) => ({
    ...ev,
    sequence: idx + 1,
  }));

  const nextSettledIds: string[] = [];
  for (const id of duePromoted.settledIds) {
    if (
      id === `init:${actorAirlineId}` ||
      id.startsWith(`overhead:${actorAirlineId}:`)
    ) {
      nextSettledIds.push(id);
      continue;
    }
    if (id.startsWith('buy:') || id.startsWith('sell:') || id.startsWith('retire-sale:')) {
      const parts = id.split(':');
      const acId = parts[1] ?? '';
      if (ownAircraftIds.has(acId)) {
        nextSettledIds.push(id);
      }
      continue;
    }
    if (id.startsWith('depr:')) {
      const parts = id.split(':');
      const acId = parts[1] ?? '';
      if (ownAircraftIds.has(acId)) {
        nextSettledIds.push(id);
      }
      continue;
    }
    if (id.startsWith('leg-settle:')) {
      const occId = id.slice('leg-settle:'.length);
      if (ownOccurrenceIds.has(occId)) {
        nextSettledIds.push(id);
      }
    }
  }
  nextSettledIds.sort(compareCodepoint);

  const isolatedRng = createSeededRng(
    `${duePromoted.seed}:public-projection:${actorAirlineId}:${String(simMinuteNum)}`,
  ).snapshot();

  const preliminaryState: WorldState = {
    worldId: duePromoted.worldId,
    ownerId: duePromoted.ownerId,
    name: duePromoted.name,
    seed: duePromoted.seed,
    rulesVersion: duePromoted.rulesVersion,
    schemaVersion: duePromoted.schemaVersion,
    catalogId: duePromoted.catalogId,
    catalogVersion: duePromoted.catalogVersion,
    currentVersion: duePromoted.currentVersion,
    status: duePromoted.status,
    clock: {
      simMinute,
      phase:
        simMinuteNum === nextBoundaryNum
          ? EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING
          : duePromoted.clock.phase,
      sequence: 0,
    },
    rng: isolatedRng,
    settings: duePromoted.settings,
    cohortGenerationWatermarkMinute: asSimMinute(
      Math.min(Number(duePromoted.cohortGenerationWatermarkMinute), nextBoundaryNum),
    ),
    airlines: nextAirlines,
    fleet: nextFleet,
    services: nextServices,
    throughServices: nextThroughServices,
    schedules: nextSchedules,
    occurrences: nextOccurrences,
    bookings: nextBookings,
    partnershipOffers: nextOffers,
    partnerships: nextPartnerships,
    eventQueue: normalizedQueue,
    settledIds: nextSettledIds,
    eventSequenceCounter: normalizedQueue.length,
  };

  if (!catalog) {
    return preliminaryState;
  }

  // Materialize public steady-state occurrences for all other carriers across [simMinute, nextBoundary + 2 weeks)
  // with reservedSeats = 0 and frozen = false.
  let maxOwnEffective = nextBoundaryNum;
  for (const acId of ownAircraftIds) {
    const sched = nextSchedules[acId];
    if (!sched) continue;
    for (const rev of sched.pendingRevisions) {
      if (rev.effectiveFromMinute > maxOwnEffective) {
        maxOwnEffective = rev.effectiveFromMinute;
      }
    }
  }
  const horizonEnd = Math.max(nextBoundaryNum + 2 * MINUTES_PER_WEEK, maxOwnEffective + MINUTES_PER_WEEK);
  const materializedOccurrences: Record<string, ScheduledLegState> = { ...nextOccurrences };

  for (const acId of Object.keys(nextFleet).sort(compareCodepoint)) {
    const ac = nextFleet[acId];
    if (!ac || ac.ownerAirlineId === actorAirlineId) continue;

    const legs = materializeAircraftOccurrences({
      state: preliminaryState,
      aircraftId: ac.id,
      catalog,
      fromMinute: simMinuteNum,
      toMinute: horizonEnd,
      includeCarryIn: false,
      committedBeforeMinute: simMinuteNum,
    });
    for (const leg of legs) {
      if (materializedOccurrences[leg.id] === undefined) {
        materializedOccurrences[leg.id] = {
          ...leg,
          reservedSeats: 0,
          frozen: false,
        };
      }
    }
  }

  return {
    ...preliminaryState,
    occurrences: materializedOccurrences,
  };
}
