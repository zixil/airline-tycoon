import {
  compareCodepoint,
  type AirlineId,
  type AirportId,
  type CostFixed,
  type DistanceMeters,
  type OccurrenceId,
  type ServiceId,
  type SimMinute,
} from '@airline-tycoon/shared';
import {
  computeItineraryGeneralizedCost,
  type DemandCohort,
} from '../demand/index.js';
import { compareOccurrences } from '../fleet/schedule.js';
import type { CatalogIndex } from '../network/catalog.js';
import {
  MAX_THROUGH_DWELL_MINUTES,
  MAX_THROUGH_ELAPSED_MINUTES,
  isOccurrenceBookableForAircraft,
  isServiceOccurrenceBookable,
  isThroughOccurrenceBookable,
} from '../network/services.js';
import type {
  ConnectionKind,
  PassengerItineraryState,
  ScheduledLegState,
  WorldState,
} from '../world/index.js';

export const MAX_CANDIDATES_PER_COHORT = 20;

export interface CandidateItineraryOffer {
  readonly id: string;
  readonly nestOwnerAirlineId: AirlineId;
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly legOccurrenceIds: readonly OccurrenceId[];
  readonly legServiceIds: readonly ServiceId[];
  readonly connectionKinds: readonly ConnectionKind[];
  readonly totalFareCents: bigint;
  readonly departureMinute: SimMinute;
  readonly arrivalMinute: SimMinute;
  readonly elapsedMinutes: number;
  readonly stops: number;
}

export interface ScoredCandidateItinerary {
  readonly offer: CandidateItineraryOffer;
  readonly generalizedCost: CostFixed;
}

export interface EpochItineraryPool {
  readonly bookingEpochMinute: SimMinute;
  readonly byOdKey: ReadonlyMap<string, readonly CandidateItineraryOffer[]>;
  readonly reachableOdPairKeys: ReadonlySet<string>;
}

function makePhysicalDedupeKey(offer: {
  readonly nestOwnerAirlineId: AirlineId;
  readonly legOccurrenceIds: readonly OccurrenceId[];
  readonly connectionKinds: readonly ConnectionKind[];
}): string {
  return `${offer.nestOwnerAirlineId}|${offer.legOccurrenceIds.join('>')}|${offer.connectionKinds.join(',')}`;
}

/**
 * Indexes all schedule- and cutoff-eligible nonstop and marketed contiguous same-aircraft
 * ThroughService itinerary offers (with initial remaining capacity > 0) for a booking epoch.
 * Deduplicates identical physical leg sequences with equivalent connection classification.
 */
export function buildEpochItineraryPool(params: {
  readonly state: WorldState;
  readonly catalog: CatalogIndex;
  readonly bookingEpochMinute: SimMinute;
  readonly maxDepartureSearchMinute: number;
}): EpochItineraryPool {
  const { state, catalog, bookingEpochMinute, maxDepartureSearchMinute } = params;

  const dedupedByOd = new Map<string, Map<string, CandidateItineraryOffer>>();

  const addOffer = (offer: CandidateItineraryOffer) => {
    const odKey = `${offer.originId}:${offer.destinationId}`;
    let odMap = dedupedByOd.get(odKey);
    if (!odMap) {
      odMap = new Map<string, CandidateItineraryOffer>();
      dedupedByOd.set(odKey, odMap);
    }
    const dedupeKey = makePhysicalDedupeKey(offer);
    const existing = odMap.get(dedupeKey);
    if (!existing) {
      odMap.set(dedupeKey, offer);
      return;
    }
    if (
      offer.totalFareCents < existing.totalFareCents ||
      (offer.totalFareCents === existing.totalFareCents &&
        compareCodepoint(offer.id, existing.id) < 0)
    ) {
      odMap.set(dedupeKey, offer);
    }
  };

  const allFutureOccurrences = Object.values(state.occurrences)
    .filter((occ) => occ.departureMinute >= bookingEpochMinute)
    .sort(compareOccurrences);

  const occurrencesByAircraft = new Map<string, ScheduledLegState[]>();
  for (const occ of allFutureOccurrences) {
    const list = occurrencesByAircraft.get(occ.aircraftId) ?? [];
    list.push(occ);
    occurrencesByAircraft.set(occ.aircraftId, list);
  }

  // 1. Nonstop occurrences (including local submarkets on multi-leg rotations).
  for (const occ of allFutureOccurrences) {
    if (occ.departureMinute > maxDepartureSearchMinute) {
      continue;
    }
    if (occ.capacity - occ.reservedSeats <= 0) {
      continue;
    }
    const service = state.services[occ.serviceId];
    const aircraft = state.fleet[occ.aircraftId];
    if (!service || !aircraft) {
      continue;
    }
    if (!isServiceOccurrenceBookable(service, occ.departureMinute, bookingEpochMinute)) {
      continue;
    }
    if (!isOccurrenceBookableForAircraft(aircraft, occ.departureMinute)) {
      continue;
    }

    addOffer({
      id: `itin:ns:${occ.id}`,
      nestOwnerAirlineId: occ.operatingAirlineId,
      originId: occ.originId,
      destinationId: occ.destinationId,
      legOccurrenceIds: [occ.id],
      legServiceIds: [occ.serviceId],
      connectionKinds: [],
      totalFareCents: service.fareCents,
      departureMinute: occ.departureMinute,
      arrivalMinute: occ.arrivalMinute,
      elapsedMinutes: occ.arrivalMinute - occ.departureMinute,
      stops: 0,
    });
  }

  // 2. Marketed contiguous same-aircraft ThroughService sequences.
  const throughServiceIds = Object.keys(state.throughServices).sort(compareCodepoint);
  for (const tsKey of throughServiceIds) {
    const ts = state.throughServices[tsKey];
    if (!ts || ts.legServiceIds.length < 2) {
      continue;
    }
    const legCount = ts.legServiceIds.length;

    for (const [aircraftIdStr, acLegs] of occurrencesByAircraft.entries()) {
      const aircraft = state.fleet[aircraftIdStr];
      if (!aircraft || aircraft.ownerAirlineId !== ts.airlineId || aircraft.lifecycle === 'sold') {
        continue;
      }
      const aircraftType = catalog.aircraftTypes.get(aircraft.typeId);
      if (!aircraftType) {
        continue;
      }

      for (let i = 0; i + legCount <= acLegs.length; i += 1) {
        const first = acLegs[i];
        if (!first || first.departureMinute > maxDepartureSearchMinute) {
          continue;
        }

        const chain: ScheduledLegState[] = [];
        let valid = true;

        for (let offset = 0; offset < legCount; offset += 1) {
          const occ = acLegs[i + offset];
          const expectedSvcId = ts.legServiceIds[offset];
          if (!occ || !expectedSvcId || occ.serviceId !== expectedSvcId) {
            valid = false;
            break;
          }
          if (occ.capacity - occ.reservedSeats <= 0) {
            valid = false;
            break;
          }
          if (offset > 0) {
            const prev = chain[offset - 1];
            if (!prev) {
              valid = false;
              break;
            }
            const dwell = occ.departureMinute - prev.arrivalMinute;
            if (dwell < aircraftType.turnaroundMinutes || dwell > MAX_THROUGH_DWELL_MINUTES) {
              valid = false;
              break;
            }
          }
          chain.push(occ);
        }

        if (!valid) {
          continue;
        }

        const last = chain[chain.length - 1];
        if (!last) continue;

        const elapsedMinutes = last.arrivalMinute - first.departureMinute;
        if (elapsedMinutes <= 0 || elapsedMinutes > MAX_THROUGH_ELAPSED_MINUTES) {
          continue;
        }

        if (
          !isThroughOccurrenceBookable({
            throughService: ts,
            services: state.services,
            legOccurrences: chain,
            aircraft,
            bookingEpochMinute,
          })
        ) {
          continue;
        }

        addOffer({
          id: `itin:ts:${ts.id}:${first.id}`,
          nestOwnerAirlineId: ts.airlineId,
          originId: first.originId,
          destinationId: last.destinationId,
          legOccurrenceIds: chain.map((l) => l.id),
          legServiceIds: chain.map((l) => l.serviceId),
          connectionKinds: new Array<ConnectionKind>(legCount - 1).fill('through'),
          totalFareCents: ts.fareCents,
          departureMinute: first.departureMinute,
          arrivalMinute: last.arrivalMinute,
          elapsedMinutes,
          stops: legCount - 1,
        });
      }
    }
  }

  const byOdKey = new Map<string, readonly CandidateItineraryOffer[]>();
  const reachableOdPairKeys = new Set<string>();

  for (const [odKey, offerMap] of dedupedByOd.entries()) {
    const offers = [...offerMap.values()].sort((a, b) =>
      a.departureMinute !== b.departureMinute
        ? a.departureMinute - b.departureMinute
        : compareCodepoint(a.id, b.id),
    );
    if (offers.length > 0) {
      byOdKey.set(odKey, offers);
      reachableOdPairKeys.add(odKey);
    }
  }

  return {
    bookingEpochMinute,
    byOdKey,
    reachableOdPairKeys,
  };
}

/**
 * Enumerates open M1 candidate itineraries for one cohort against a round-start remaining-capacity
 * snapshot, scores generalized cost G_p, and returns top K = 20 candidates ordered by (G_p, id).
 */
export function enumerateCohortCandidates(params: {
  readonly cohort: DemandCohort;
  readonly pool: EpochItineraryPool;
  readonly remainingSeatsAtRoundStart: ReadonlyMap<OccurrenceId, number>;
  readonly catalog: CatalogIndex;
  readonly maxCandidates?: number;
}): ScoredCandidateItinerary[] {
  const { cohort, pool, remainingSeatsAtRoundStart, catalog } = params;
  const maxK = params.maxCandidates ?? MAX_CANDIDATES_PER_COHORT;

  const odKey = `${cohort.originId}:${cohort.destinationId}`;
  const offers = pool.byOdKey.get(odKey);
  if (!offers || offers.length === 0) {
    return [];
  }

  const origin = catalog.airports.get(cohort.originId);
  const destination = catalog.airports.get(cohort.destinationId);
  if (!origin || !destination) {
    return [];
  }

  const directDistanceMeters: DistanceMeters = catalog.getPairDistanceMeters(
    cohort.originId,
    cohort.destinationId,
  );

  const scored: ScoredCandidateItinerary[] = [];

  for (const offer of offers) {
    if (
      offer.departureMinute < cohort.minEligibleDepartureMinute ||
      offer.departureMinute > cohort.maxEligibleDepartureMinute
    ) {
      continue;
    }

    let hasOpenCapacity = true;
    for (const occId of offer.legOccurrenceIds) {
      if ((remainingSeatsAtRoundStart.get(occId) ?? 0) <= 0) {
        hasOpenCapacity = false;
        break;
      }
    }
    if (!hasOpenCapacity) {
      continue;
    }

    const generalizedCost = computeItineraryGeneralizedCost({
      segment: cohort.segment,
      fareCents: offer.totalFareCents,
      directDistanceMeters,
      elapsedMinutes: offer.elapsedMinutes,
      departureMinute: offer.departureMinute,
      arrivalMinute: offer.arrivalMinute,
      utcAnchorMinute: cohort.utcAnchorMinute,
      originUtcOffsetMinutes: origin.utcOffsetMinutes,
      destinationUtcOffsetMinutes: destination.utcOffsetMinutes,
      stops: offer.stops,
      selfTransfers: 0,
    });

    scored.push({ offer, generalizedCost });
  }

  scored.sort((a, b) => {
    if (a.generalizedCost !== b.generalizedCost) {
      return a.generalizedCost < b.generalizedCost ? -1 : 1;
    }
    return compareCodepoint(a.offer.id, b.offer.id);
  });

  return scored.slice(0, maxK);
}

export function toPassengerItineraryState(
  offer: CandidateItineraryOffer,
): PassengerItineraryState {
  return {
    id: offer.id,
    nestOwnerAirlineId: offer.nestOwnerAirlineId,
    legOccurrenceIds: [...offer.legOccurrenceIds],
    connectionKinds: [...offer.connectionKinds],
    totalFareCents: offer.totalFareCents,
    departureMinute: offer.departureMinute,
    arrivalMinute: offer.arrivalMinute,
  };
}
