import {
  DEFAULT_AIRLINE_POLICY,
  MINUTES_PER_WEEK,
  asSimMinute,
  compareCodepoint,
  createSeededRng,
  floorDiv,
  resolveCarrierPositioningMode,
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
import {
  getAirlineOperatingBaseIds,
  getEffectiveAirlinePolicy,
  getEffectivePremiumnessReputationBps,
  getEffectiveSatisfactionReputationBps,
  type AircraftScheduleState,
  type AircraftState,
  type AirlineState,
  type BookingManifestState,
  type CommercialServiceState,
  type PartnershipOfferState,
  type QueuedSimulationEvent,
  type ScheduledLegState,
  type ThroughServiceState,
  type WorldState,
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

interface CachedPublicBaseProjection {
  readonly duePromoted: WorldState;
  readonly baseHorizonEnd: number;
  readonly basePublicAirlines: Readonly<Record<string, AirlineState>>;
  readonly pubFleet: Readonly<Record<string, AircraftState>>;
  readonly pubSchedules: Readonly<Record<string, AircraftScheduleState>>;
  readonly pubServices: Readonly<Record<string, CommercialServiceState>>;
  readonly pubThroughServices: Readonly<Record<string, ThroughServiceState>>;
  readonly pubPartnerships: Readonly<Record<string, WorldState['partnerships'][string]>>;
  readonly basePublicMaterializedOccurrences: Readonly<Record<string, ScheduledLegState>>;
  readonly publicOccIdsByAircraftId: ReadonlyMap<string, readonly string[]>;
  readonly publicLegsByAircraftId: ReadonlyMap<string, readonly ScheduledLegState[]>;
  readonly aircraftIdsByOwner: ReadonlyMap<string, readonly string[]>;
  readonly serviceIdsByAirline: ReadonlyMap<string, readonly string[]>;
  readonly throughServiceIdsByAirline: ReadonlyMap<string, readonly string[]>;
  readonly occurrencesByAirline: ReadonlyMap<string, readonly ScheduledLegState[]>;
  readonly bookingsTouchingAirline: ReadonlyMap<string, readonly BookingManifestState[]>;
  readonly settledIdsByAirline: ReadonlyMap<string, readonly string[]>;
  readonly hasCatalog: boolean;
}

const publicProjectionBaseCache = new WeakMap<WorldState, Map<string, CachedPublicBaseProjection>>();

function getOrBuildPublicProjectionBase(
  state: WorldState,
  catalog?: CatalogIndex,
): CachedPublicBaseProjection {
  const simMinute = state.clock.simMinute;
  const simMinuteNum = Number(simMinute);
  const nextBoundaryNum = resolveNextCommandBoundaryMinute(simMinuteNum);
  const baseHorizonEnd = nextBoundaryNum + 2 * MINUTES_PER_WEEK;
  const cacheKey = `${String(simMinuteNum)}|${catalog ? catalog.cacheKey : 'nocat'}`;

  let byKey = publicProjectionBaseCache.get(state);
  const hit = byKey?.get(cacheKey);
  if (hit) {
    return hit;
  }

  const duePromoted = activateDueServiceDiscontinuations(
    activateDueScheduleRevisions(state, simMinute),
    simMinute,
  );

  const isV1 = resolveCarrierPositioningMode(duePromoted.settings) === 'v1';
  const basePublicAirlines: Record<string, AirlineState> = {};
  for (const airlineId of Object.keys(duePromoted.airlines).sort(compareCodepoint)) {
    const airline = duePromoted.airlines[airlineId];
    if (!airline) continue;
    const effPolicy = getEffectiveAirlinePolicy(airline);
    basePublicAirlines[airlineId] = {
      id: airline.id,
      name: airline.name,
      ...(isV1 && airline.code !== undefined ? { code: airline.code } : {}),
      ...(isV1 && airline.brandColorHex !== undefined
        ? { brandColorHex: airline.brandColorHex }
        : {}),
      isHuman: airline.isHuman,
      homeAirportId: airline.homeAirportId,
      operatingBaseIds: [...getAirlineOperatingBaseIds(airline)],
      status: airline.status,
      ledger: createEmptyLedgerBalances(),
      ...(isV1
        ? {
            // Expose observable customer-facing service/luggage standards while neutralizing private HR salaryTier.
            policy: {
              salaryTier: DEFAULT_AIRLINE_POLICY.salaryTier,
              economyLuggagePolicy: effPolicy.economyLuggagePolicy,
              economyMealPolicy: effPolicy.economyMealPolicy,
              premiumCabinServiceStandard: effPolicy.premiumCabinServiceStandard,
            },
            premiumnessReputationBps: getEffectivePremiumnessReputationBps(airline),
            satisfactionReputationBps: getEffectiveSatisfactionReputationBps(airline),
          }
        : {}),
    };
  }

  const carryInRevsByAc = new Map<string, Set<string>>();
  const occurrencesByAirline = new Map<string, ScheduledLegState[]>();
  const airlineByOccId = new Map<string, string>();
  for (const occId of Object.keys(duePromoted.occurrences).sort(compareCodepoint)) {
    const occ = duePromoted.occurrences[occId];
    if (!occ) continue;
    airlineByOccId.set(occ.id, occ.operatingAirlineId);
    let ownList = occurrencesByAirline.get(occ.operatingAirlineId);
    if (!ownList) {
      ownList = [];
      occurrencesByAirline.set(occ.operatingAirlineId, ownList);
    }
    ownList.push(occ);

    if (
      Number(occ.departureMinute) < simMinuteNum &&
      Number(occ.arrivalMinute) + occ.reservedDwellAfterArrivalMinutes >=
        Math.max(0, simMinuteNum - 60)
    ) {
      const set = carryInRevsByAc.get(occ.aircraftId) ?? new Set<string>();
      set.add(occ.revisionId);
      carryInRevsByAc.set(occ.aircraftId, set);
    }
  }

  const pubFleet: Record<string, AircraftState> = {};
  const pubSchedules: Record<string, AircraftScheduleState> = {};
  const aircraftIdsByOwner = new Map<string, string[]>();
  const ownerByAircraftId = new Map<string, string>();
  const strippedRevisionIds = new Set<string>();

  for (const acId of Object.keys(duePromoted.fleet).sort(compareCodepoint)) {
    const ac = duePromoted.fleet[acId];
    if (!ac) continue;
    ownerByAircraftId.set(ac.id, ac.ownerAirlineId);
    let ownerList = aircraftIdsByOwner.get(ac.ownerAirlineId);
    if (!ownerList) {
      ownerList = [];
      aircraftIdsByOwner.set(ac.ownerAirlineId, ownerList);
    }
    ownerList.push(ac.id);

    if (ac.lifecycle === 'sold') continue;
    const hasPublicRetirement =
      ac.retirementEffectiveMinute !== null &&
      Number(ac.retirementEffectiveMinute) <= simMinuteNum;
    pubFleet[acId] = {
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
      ...(ac.cabinConfig !== undefined ? { cabinConfig: ac.cabinConfig } : {}),
    };
    const sched = duePromoted.schedules[acId];
    if (sched) {
      for (const pending of sched.pendingRevisions) {
        if (pending.effectiveFromMinute > simMinuteNum) {
          strippedRevisionIds.add(pending.revisionId);
        }
      }
      const carryInRevs = carryInRevsByAc.get(acId);
      const retainedArchived: ScheduleRevision[] = (sched.archivedRevisions ?? []).filter((rev) =>
        Boolean(carryInRevs?.has(rev.revisionId)),
      );
      for (const arch of sched.archivedRevisions ?? []) {
        if (!carryInRevs?.has(arch.revisionId)) {
          strippedRevisionIds.add(arch.revisionId);
        }
      }
      pubSchedules[acId] = {
        aircraftId: ac.id,
        activeRevision: sched.activeRevision,
        pendingRevisions: [],
        ...(retainedArchived.length > 0 ? { archivedRevisions: retainedArchived } : {}),
      };
    }
  }

  const pubServices: Record<string, CommercialServiceState> = {};
  const serviceIdsByAirline = new Map<string, string[]>();
  for (const svcId of Object.keys(duePromoted.services).sort(compareCodepoint)) {
    const svc = duePromoted.services[svcId];
    if (!svc) continue;
    let svcList = serviceIdsByAirline.get(svc.airlineId);
    if (!svcList) {
      svcList = [];
      serviceIdsByAirline.set(svc.airlineId, svcList);
    }
    svcList.push(svc.id);

    if (svc.lifecycle === 'discontinued') continue;
    const publicDiscontinuing =
      svc.discontinueEffectiveMinute !== null &&
      Number(svc.discontinueEffectiveMinute) <= simMinuteNum;
    pubServices[svcId] = {
      id: svc.id,
      airlineId: svc.airlineId,
      originId: svc.originId,
      destinationId: svc.destinationId,
      fareCents: svc.fareCents,
      ...(svc.cabinFaresCents !== undefined ? { cabinFaresCents: svc.cabinFaresCents } : {}),
      ...(svc.maxBoardedPassengers !== undefined
        ? { maxBoardedPassengers: svc.maxBoardedPassengers }
        : {}),
      fareHistory: [],
      lifecycle: publicDiscontinuing ? svc.lifecycle : 'active',
      discontinueEffectiveMinute: publicDiscontinuing ? svc.discontinueEffectiveMinute : null,
    };
  }

  const pubThroughServices: Record<string, ThroughServiceState> = {};
  const throughServiceIdsByAirline = new Map<string, string[]>();
  for (const tsId of Object.keys(duePromoted.throughServices).sort(compareCodepoint)) {
    const ts = duePromoted.throughServices[tsId];
    if (!ts) continue;
    let tsList = throughServiceIdsByAirline.get(ts.airlineId);
    if (!tsList) {
      tsList = [];
      throughServiceIdsByAirline.set(ts.airlineId, tsList);
    }
    tsList.push(ts.id);

    if (ts.lifecycle === 'discontinued') continue;
    if (!ts.legServiceIds.every((legSvcId) => pubServices[legSvcId] !== undefined)) {
      continue;
    }
    const publicDiscontinuing =
      ts.discontinueEffectiveMinute !== null &&
      Number(ts.discontinueEffectiveMinute) <= simMinuteNum;
    pubThroughServices[tsId] = {
      id: ts.id,
      airlineId: ts.airlineId,
      legServiceIds: ts.legServiceIds,
      fareCents: ts.fareCents,
      ...(ts.cabinFaresCents !== undefined ? { cabinFaresCents: ts.cabinFaresCents } : {}),
      fareHistory: [],
      lifecycle: publicDiscontinuing ? ts.lifecycle : 'active',
      discontinueEffectiveMinute: publicDiscontinuing ? ts.discontinueEffectiveMinute : null,
    };
  }

  const pubPartnerships: Record<string, WorldState['partnerships'][string]> = {};
  for (const pId of Object.keys(duePromoted.partnerships).sort(compareCodepoint)) {
    const p = duePromoted.partnerships[pId];
    if (!p) continue;
    if (Number(p.effectiveFromMinute) > simMinuteNum) continue;
    if (p.effectiveUntilMinute !== null && Number(p.effectiveUntilMinute) <= simMinuteNum) continue;
    pubPartnerships[pId] =
      p.effectiveUntilMinute !== null && Number(p.effectiveUntilMinute) > simMinuteNum
        ? { ...p, effectiveUntilMinute: null }
        : p;
  }

  const publicCarryOccurrences: Record<string, ScheduledLegState> = {};
  const publicOccIdsByAircraftSet = new Map<string, string[]>();
  const recordPubOcc = (acId: string, occId: string): void => {
    let list = publicOccIdsByAircraftSet.get(acId);
    if (!list) {
      list = [];
      publicOccIdsByAircraftSet.set(acId, list);
    }
    list.push(occId);
  };

  for (const occId of Object.keys(duePromoted.occurrences).sort(compareCodepoint)) {
    const occ = duePromoted.occurrences[occId];
    if (!occ || !pubFleet[occ.aircraftId] || (!occ.isFerry && !pubServices[occ.serviceId])) continue;
    const occWithoutCabin = { ...occ };
    Reflect.deleteProperty(occWithoutCabin, 'reservedSeatsByCabin');
    if (Number(occ.departureMinute) < simMinuteNum) {
      const relevantCarryIn =
        Number(occ.arrivalMinute) + occ.reservedDwellAfterArrivalMinutes >=
          Math.max(0, simMinuteNum - 60) ||
        pubFleet[occ.aircraftId]?.inFlightOccurrenceId === occ.id;
      if (relevantCarryIn) {
        publicCarryOccurrences[occId] = { ...occWithoutCabin, reservedSeats: 0, frozen: true };
        recordPubOcc(occ.aircraftId, occId);
      }
    } else if (!catalog && !strippedRevisionIds.has(occ.revisionId)) {
      publicCarryOccurrences[occId] = { ...occWithoutCabin, reservedSeats: 0, frozen: false };
      recordPubOcc(occ.aircraftId, occId);
    }
  }

  const publicLegsByAircraftId = new Map<string, readonly ScheduledLegState[]>();
  const basePublicMaterializedOccurrences: Record<string, ScheduledLegState> = {
    ...publicCarryOccurrences,
  };

  if (catalog) {
    const pubState: WorldState = {
      ...duePromoted,
      fleet: pubFleet,
      schedules: pubSchedules,
      services: pubServices,
      occurrences: publicCarryOccurrences,
    };

    for (const acId of Object.keys(pubFleet).sort(compareCodepoint)) {
      const pubAc = pubFleet[acId];
      if (!pubAc) continue;
      const legs = materializeAircraftOccurrences({
        state: pubState,
        aircraftId: pubAc.id,
        catalog,
        fromMinute: simMinuteNum,
        toMinute: baseHorizonEnd,
        includeCarryIn: false,
        committedBeforeMinute: simMinuteNum,
      }).map((leg) => ({
        ...leg,
        reservedSeats: 0,
        frozen: false,
      }));
      publicLegsByAircraftId.set(acId, legs);
      for (const leg of legs) {
        if (basePublicMaterializedOccurrences[leg.id] === undefined) {
          basePublicMaterializedOccurrences[leg.id] = leg;
          recordPubOcc(acId, leg.id);
        }
      }
    }
  }

  const bookingsTouchingAirline = new Map<string, BookingManifestState[]>();
  for (const bookingId of Object.keys(duePromoted.bookings).sort(compareCodepoint)) {
    const manifest = duePromoted.bookings[bookingId];
    if (!manifest) continue;
    const nestOwner = manifest.itinerary.nestOwnerAirlineId;
    let list = bookingsTouchingAirline.get(nestOwner);
    if (!list) {
      list = [];
      bookingsTouchingAirline.set(nestOwner, list);
    }
    list.push(manifest);

    // Also index if all legs belong to another single operating carrier != nestOwner.
    const firstLegOcc = manifest.itinerary.legOccurrenceIds[0];
    const firstOp = firstLegOcc ? airlineByOccId.get(firstLegOcc) : undefined;
    if (
      firstOp &&
      firstOp !== nestOwner &&
      manifest.itinerary.legOccurrenceIds.every((id) => airlineByOccId.get(id) === firstOp)
    ) {
      let opList = bookingsTouchingAirline.get(firstOp);
      if (!opList) {
        opList = [];
        bookingsTouchingAirline.set(firstOp, opList);
      }
      opList.push(manifest);
    }
  }

  const settledIdsByAirline = new Map<string, string[]>();
  const pushSettled = (aid: string, sid: string): void => {
    let list = settledIdsByAirline.get(aid);
    if (!list) {
      list = [];
      settledIdsByAirline.set(aid, list);
    }
    list.push(sid);
  };
  for (const id of duePromoted.settledIds) {
    if (id.startsWith('init:')) {
      pushSettled(id.slice('init:'.length), id);
    } else if (id.startsWith('overhead:')) {
      const rest = id.slice('overhead:'.length);
      const sep = rest.indexOf(':');
      if (sep > 0) pushSettled(rest.slice(0, sep), id);
    } else if (id.startsWith('base-establish:')) {
      const rest = id.slice('base-establish:'.length);
      const sep = rest.indexOf(':');
      if (sep > 0) pushSettled(rest.slice(0, sep), id);
    } else if (
      id.startsWith('buy:') ||
      id.startsWith('sell:') ||
      id.startsWith('retire-sale:') ||
      id.startsWith('depr:') ||
      id.startsWith('cabin-refit:')
    ) {
      const sep1 = id.indexOf(':');
      if (sep1 > 0) {
        const rest = id.slice(sep1 + 1);
        const sep2 = rest.indexOf(':');
        const acId = sep2 >= 0 ? rest.slice(0, sep2) : rest;
        const owner = ownerByAircraftId.get(acId);
        if (owner) pushSettled(owner, id);
      }
    } else if (id.startsWith('leg-settle:')) {
      const occId = id.slice('leg-settle:'.length);
      const op = airlineByOccId.get(occId);
      if (op) pushSettled(op, id);
    } else if (id.startsWith('leg-ancillary:')) {
      const occId = id.slice('leg-ancillary:'.length);
      const op = airlineByOccId.get(occId);
      if (op) pushSettled(op, id);
    }
  }
  for (const list of settledIdsByAirline.values()) {
    list.sort(compareCodepoint);
  }

  const built: CachedPublicBaseProjection = {
    duePromoted,
    baseHorizonEnd,
    basePublicAirlines,
    pubFleet,
    pubSchedules,
    pubServices,
    pubThroughServices,
    pubPartnerships,
    basePublicMaterializedOccurrences,
    publicOccIdsByAircraftId: publicOccIdsByAircraftSet,
    publicLegsByAircraftId,
    aircraftIdsByOwner,
    serviceIdsByAirline,
    throughServiceIdsByAirline,
    occurrencesByAirline,
    bookingsTouchingAirline,
    settledIdsByAirline,
    hasCatalog: Boolean(catalog),
  };
  if (!byKey) {
    byKey = new Map<string, CachedPublicBaseProjection>();
    publicProjectionBaseCache.set(state, byKey);
  }
  byKey.set(cacheKey, built);
  return built;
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
  const cachedBase = getOrBuildPublicProjectionBase(state, catalog);
  const duePromoted = cachedBase.duePromoted;
  const actorAirline = duePromoted.airlines[actorAirlineId];
  if (!actorAirline) {
    throw new RangeError(`Unknown actorAirlineId "${actorAirlineId}" in projectWorldStateForActor`);
  }

  // 1. Redact airlines: zero out all private ledgers except actorAirlineId.
  const nextAirlines: Record<string, AirlineState> = {
    ...cachedBase.basePublicAirlines,
    [actorAirlineId]: actorAirline,
  };

  // 2. Overlay actor's own fleet & schedules onto shared public fleet/schedules.
  const nextFleet: Record<string, AircraftState> = { ...cachedBase.pubFleet };
  const nextSchedules: Record<string, AircraftScheduleState> = { ...cachedBase.pubSchedules };
  const ownAcIdList = cachedBase.aircraftIdsByOwner.get(actorAirlineId) ?? [];
  const ownAircraftIds = new Set<string>(ownAcIdList);

  for (const acId of ownAcIdList) {
    const ac = duePromoted.fleet[acId];
    if (ac) {
      nextFleet[acId] = ac;
    }
    const ownSched = duePromoted.schedules[acId];
    if (ownSched) {
      nextSchedules[acId] = ownSched;
    }
  }

  // 3. Overlay actor's own services & through-services onto shared public services/through-services.
  const nextServices: Record<string, CommercialServiceState> = { ...cachedBase.pubServices };
  const ownSvcIdList = cachedBase.serviceIdsByAirline.get(actorAirlineId) ?? [];
  const ownServiceIds = new Set<string>(ownSvcIdList);
  for (const svcId of ownSvcIdList) {
    const svc = duePromoted.services[svcId];
    if (svc) {
      nextServices[svcId] = svc;
    }
  }

  const nextThroughServices: Record<string, ThroughServiceState> = {
    ...cachedBase.pubThroughServices,
  };
  const ownTsIdList = cachedBase.throughServiceIdsByAirline.get(actorAirlineId) ?? [];
  const ownThroughServiceIds = new Set<string>(ownTsIdList);
  for (const tsId of ownTsIdList) {
    const ts = duePromoted.throughServices[tsId];
    if (ts) {
      nextThroughServices[tsId] = ts;
    }
  }

  // 4. Overlay actor's own occurrences & bookings onto shared public occurrences.
  let maxOwnEffective = nextBoundaryNum;
  for (const acId of ownAcIdList) {
    const sched = nextSchedules[acId];
    if (!sched) continue;
    for (const rev of sched.pendingRevisions) {
      if (rev.effectiveFromMinute > maxOwnEffective) {
        maxOwnEffective = rev.effectiveFromMinute;
      }
    }
  }
  const horizonEnd = Math.max(
    nextBoundaryNum + 2 * MINUTES_PER_WEEK,
    maxOwnEffective + MINUTES_PER_WEEK,
  );

  const ownOccList = cachedBase.occurrencesByAirline.get(actorAirlineId) ?? [];
  const nextOccurrences: Record<string, ScheduledLegState> = {
    ...cachedBase.basePublicMaterializedOccurrences,
  };
  // Replace actor's zeroed public legs with actor's exact private occurrences.
  for (const acId of ownAcIdList) {
    const pubIds = cachedBase.publicOccIdsByAircraftId.get(acId);
    if (pubIds) {
      for (const pubOccId of pubIds) {
        Reflect.deleteProperty(nextOccurrences, pubOccId);
      }
    }
  }
  for (const occ of ownOccList) {
    nextOccurrences[occ.id] = occ;
  }

  const nextBookings: Record<string, BookingManifestState> = {};
  const candidateBookings = cachedBase.bookingsTouchingAirline.get(actorAirlineId) ?? [];
  for (const manifest of candidateBookings) {
    if (manifest.itinerary.legOccurrenceIds.every((occId) => nextOccurrences[occId] !== undefined)) {
      nextBookings[manifest.id] = manifest;
    }
  }

  // 5. Redact partnership offers & relationships.
  const nextOffers: Record<string, PartnershipOfferState> = {};
  for (const offerId of Object.keys(duePromoted.partnershipOffers).sort(compareCodepoint)) {
    const offer = duePromoted.partnershipOffers[offerId];
    if (!offer) continue;
    if (offer.fromAirlineId === actorAirlineId || offer.toAirlineId === actorAirlineId) {
      nextOffers[offerId] = offer;
    }
  }

  const nextPartnerships: Record<string, (typeof duePromoted.partnerships)[string]> = {
    ...cachedBase.pubPartnerships,
  };
  for (const pId of Object.keys(duePromoted.partnerships).sort(compareCodepoint)) {
    const p = duePromoted.partnerships[pId];
    if (!p) continue;
    if (p.airlineAId === actorAirlineId || p.airlineBId === actorAirlineId) {
      nextPartnerships[pId] = p;
    }
  }

  // 6. Redact eventQueue, sequence counters, settledIds, and RNG so other carriers' hidden actions cannot leak via counters.
  const retainedActorEvents: QueuedSimulationEvent[] = [];
  for (const ev of duePromoted.eventQueue) {
    let belongsToActor = false;
    if (
      ev.kind === 'revision_activation' ||
      ev.kind === 'aircraft_retirement' ||
      ev.kind === 'tail_transition'
    ) {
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

  const nextSettledIds: string[] = [...(cachedBase.settledIdsByAirline.get(actorAirlineId) ?? [])];

  const isolatedRng = createSeededRng(
    `${duePromoted.seed}:public-projection:${actorAirlineId}:${String(simMinuteNum)}`,
  ).snapshot();

  const nextRollingSettledLegs =
    duePromoted.rollingSettledLegs !== undefined && duePromoted.rollingSettledLegs.length > 0
      ? duePromoted.rollingSettledLegs.map((rec) => {
          if (rec.airlineId === actorAirlineId) {
            return rec;
          }
          const redacted = {
            ...rec,
            legRevenueCents: 0n,
            legOperatingCostCents: 0n,
          };
          Reflect.deleteProperty(redacted, 'ancillaryRevenueCents');
          Reflect.deleteProperty(redacted, 'legRevenueCentsByCabin');
          Reflect.deleteProperty(redacted, 'aircraftId');
          return redacted;
        })
      : undefined;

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
    ...(nextRollingSettledLegs !== undefined ? { rollingSettledLegs: nextRollingSettledLegs } : {}),
  };

  if (!catalog || horizonEnd <= cachedBase.baseHorizonEnd) {
    return preliminaryState;
  }

  // Only when actor has a distant-future pending revision (> nextBoundary + 1 week), extend other carriers' public horizon to match.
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
        materializedOccurrences[leg.id] =
          leg.reservedSeats === 0 && !leg.frozen
            ? leg
            : {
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
