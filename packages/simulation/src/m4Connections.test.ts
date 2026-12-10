import { describe, expect, it } from 'vitest';
import {
  CatalogBundleSchema,
  MINUTES_PER_WEEK,
  asAircraftTypeId,
  asAirlineId,
  asAirportId,
  asBatchId,
  asCatalogId,
  asCohortId,
  asCommandId,
  asDistanceMeters,
  asOccurrenceId,
  asOfferId,
  asPartnershipId,
  asRevisionId,
  asRotationId,
  asServiceId,
  asSimMinute,
  asThroughServiceId,
  asWorldId,
  compareCodepoint,
  type AirlineId,
  type AirportId,
  type CatalogBundle,
  type CommandBatch,
  type CommandEnvelope,
  type OccurrenceId,
  type SimMinute,
} from '@airline-tycoon/shared';
import {
  EVENT_PRIORITY,
  MAX_CANDIDATES_PER_COHORT,
  MAX_THROUGH_DETOUR_DENOMINATOR,
  MAX_THROUGH_DETOUR_NUMERATOR,
  MAX_THROUGH_DWELL_MINUTES,
  MAX_THROUGH_ELAPSED_MINUTES,
  advanceTo,
  advanceWeek,
  allocateBookingEpoch,
  applyCommandBatch,
  areAirlinesPartnersAt,
  buildEpochItineraryPool,
  computeItineraryGeneralizedCost,
  computeLockedItineraryLegRevenuesCents,
  computeWorldStateHash,
  createCatalogIndex,
  createInitialWorldState,
  enumerateCohortCandidates,
  getConnectionTierRank,
  isOccurrenceBookableForAircraft,
  isServiceOccurrenceBookable,
  isThroughOccurrenceBookable,
  projectWorldStateForActor,
  resolveAirportTransferWindows,
  validateWorldStateInvariants,
  verifyAccountingEquation,
  type CandidateItineraryOffer,
  type CatalogIndex,
  type ConnectionKind,
  type DemandCohort,
  type PassengerSegment,
  type ScheduledLegState,
  type ScoredCandidateItinerary,
  type WorldState,
} from './index.js';

const WORLD_ID = asWorldId('world-m4a-connections');
const CATALOG_ID = asCatalogId('cat-m4a-connections');
const AIRLINE_A = asAirlineId('AIRLINE_A');
const AIRLINE_B = asAirlineId('AIRLINE_B');
const AIRLINE_C = asAirlineId('AIRLINE_C');
const AIRLINE_D = asAirlineId('AIRLINE_D');

function makeBatch(
  batchId: string,
  airlineId: AirlineId,
  commands: CommandEnvelope['command'][],
  expectedVersion = 0,
): CommandBatch {
  return {
    id: asBatchId(batchId),
    commands: commands.map((command, idx) => ({
      id: asCommandId(`${batchId}-c${String(idx + 1)}`),
      worldId: WORLD_ID,
      airlineId,
      expectedVersion,
      command,
    })),
  };
}

/**
 * Builds an 8-airport synthetic catalog tailored for M4-A tiny-graph oracle & detour/override testing:
 * - Linear corridor: ORG (-120°) -> HB1 (-110°) -> HB2 (-100°, custom transfer windows!) -> mid DST (-90°) -> FAR (-80°)
 * - Side spokes: NTH (-110°, +15°N), STH (-110°, -15°S), DET (-119.5°, +28°N — creates > 2.5x detour for ORG -> DET -> HB1!)
 */
function buildM4TinyGraphCatalog(): CatalogBundle {
  return CatalogBundleSchema.parse({
    catalogId: CATALOG_ID,
    version: '1.0.0-m4a-oracle',
    provenance: 'synthetic-m4a-oracle-fixture',
    licenseId: 'PROJECT-SYNTHETIC-M4A',
    airports: [
      {
        id: 'APT_ORG',
        iataCode: 'ORG',
        icaoCode: 'KORG',
        name: 'Origin West',
        city: 'Origin City',
        country: 'Pacifica',
        region: 'NA',
        latitudeMicrodeg: 35_000_000,
        longitudeMicrodeg: -120_000_000,
        elevationMeters: 20,
        populationCatchment: 6_000_000,
        incomeIndexBps: 12_000,
        tourismIndexBps: 11_000,
        runwayCount: 3,
        longestRunwayMeters: 3_600,
        runwayEfficiencyBps: 8_500,
        capacityProvenance: 'published',
        capacitySourceVersion: 'm4a-v1',
        movementsPerHour: 120,
        movementsPer15Minutes: 40,
        departureFeeCents: 50_000,
        arrivalFeeCents: 50_000,
        utcOffsetMinutes: -480,
      },
      {
        id: 'APT_HB1',
        iataCode: 'HB1',
        icaoCode: 'KHB1',
        name: 'Central Hub One',
        city: 'Hub One',
        country: 'Pacifica',
        region: 'NA',
        latitudeMicrodeg: 35_000_000,
        longitudeMicrodeg: -110_000_000,
        elevationMeters: 300,
        populationCatchment: 4_500_000,
        incomeIndexBps: 11_500,
        tourismIndexBps: 10_500,
        runwayCount: 3,
        longestRunwayMeters: 3_600,
        runwayEfficiencyBps: 8_500,
        capacityProvenance: 'published',
        capacitySourceVersion: 'm4a-v1',
        movementsPerHour: 120,
        movementsPer15Minutes: 40,
        departureFeeCents: 50_000,
        arrivalFeeCents: 50_000,
        utcOffsetMinutes: -420,
      },
      {
        id: 'APT_HB2',
        iataCode: 'HB2',
        icaoCode: 'KHB2',
        name: 'Custom Override Hub Two',
        city: 'Hub Two',
        country: 'Pacifica',
        region: 'NA',
        latitudeMicrodeg: 35_000_000,
        longitudeMicrodeg: -100_000_000,
        elevationMeters: 250,
        populationCatchment: 4_000_000,
        incomeIndexBps: 11_000,
        tourismIndexBps: 10_000,
        runwayCount: 3,
        longestRunwayMeters: 3_600,
        runwayEfficiencyBps: 8_500,
        capacityProvenance: 'published',
        capacitySourceVersion: 'm4a-v1',
        movementsPerHour: 120,
        movementsPer15Minutes: 40,
        departureFeeCents: 50_000,
        arrivalFeeCents: 50_000,
        utcOffsetMinutes: -360,
        // Explicit catalog transfer-window overrides (30..240m protected, 90..300m self-transfer)
        minProtectedTransferMinutes: 30,
        maxProtectedTransferMinutes: 240,
        minSelfTransferMinutes: 90,
        maxSelfTransferMinutes: 300,
      },
      {
        id: 'APT_DST',
        iataCode: 'DST',
        icaoCode: 'KDST',
        name: 'East Destination',
        city: 'Destination City',
        country: 'Pacifica',
        region: 'NA',
        latitudeMicrodeg: 35_000_000,
        longitudeMicrodeg: -90_000_000,
        elevationMeters: 80,
        populationCatchment: 5_500_000,
        incomeIndexBps: 12_000,
        tourismIndexBps: 11_000,
        runwayCount: 3,
        longestRunwayMeters: 3_600,
        runwayEfficiencyBps: 8_500,
        capacityProvenance: 'published',
        capacitySourceVersion: 'm4a-v1',
        movementsPerHour: 120,
        movementsPer15Minutes: 40,
        departureFeeCents: 50_000,
        arrivalFeeCents: 50_000,
        utcOffsetMinutes: -360,
      },
      {
        id: 'APT_FAR',
        iataCode: 'FAR',
        icaoCode: 'KFAR',
        name: 'Atlantic Far Terminal',
        city: 'Far Harbour',
        country: 'Pacifica',
        region: 'NA',
        latitudeMicrodeg: 35_000_000,
        longitudeMicrodeg: -80_000_000,
        elevationMeters: 15,
        populationCatchment: 5_000_000,
        incomeIndexBps: 11_800,
        tourismIndexBps: 11_200,
        runwayCount: 3,
        longestRunwayMeters: 3_600,
        runwayEfficiencyBps: 8_500,
        capacityProvenance: 'published',
        capacitySourceVersion: 'm4a-v1',
        movementsPerHour: 120,
        movementsPer15Minutes: 40,
        departureFeeCents: 50_000,
        arrivalFeeCents: 50_000,
        utcOffsetMinutes: -300,
      },
      {
        id: 'APT_NTH',
        iataCode: 'NTH',
        icaoCode: 'KNTH',
        name: 'Northern Spoke',
        city: 'Northville',
        country: 'Pacifica',
        region: 'NA',
        latitudeMicrodeg: 43_000_000,
        longitudeMicrodeg: -105_000_000,
        elevationMeters: 400,
        populationCatchment: 2_800_000,
        incomeIndexBps: 11_000,
        tourismIndexBps: 10_200,
        runwayCount: 2,
        longestRunwayMeters: 3_200,
        runwayEfficiencyBps: 8_500,
        capacityProvenance: 'published',
        capacitySourceVersion: 'm4a-v1',
        movementsPerHour: 80,
        movementsPer15Minutes: 27,
        departureFeeCents: 40_000,
        arrivalFeeCents: 40_000,
        utcOffsetMinutes: -420,
      },
      {
        id: 'APT_STH',
        iataCode: 'STH',
        icaoCode: 'KSTH',
        name: 'Southern Spoke',
        city: 'Southport',
        country: 'Pacifica',
        region: 'NA',
        latitudeMicrodeg: 27_000_000,
        longitudeMicrodeg: -105_000_000,
        elevationMeters: 30,
        populationCatchment: 2_900_000,
        incomeIndexBps: 10_800,
        tourismIndexBps: 11_500,
        runwayCount: 2,
        longestRunwayMeters: 3_200,
        runwayEfficiencyBps: 8_500,
        capacityProvenance: 'published',
        capacitySourceVersion: 'm4a-v1',
        movementsPerHour: 80,
        movementsPer15Minutes: 27,
        departureFeeCents: 40_000,
        arrivalFeeCents: 40_000,
        utcOffsetMinutes: -420,
      },
      {
        id: 'APT_DET',
        iataCode: 'DET',
        icaoCode: 'KDET',
        name: 'Extreme Arctic Detour',
        city: 'Detour Bay',
        country: 'Pacifica',
        region: 'NA',
        latitudeMicrodeg: 62_000_000,
        longitudeMicrodeg: -119_000_000,
        elevationMeters: 50,
        populationCatchment: 500_000,
        incomeIndexBps: 10_000,
        tourismIndexBps: 10_000,
        runwayCount: 2,
        longestRunwayMeters: 3_200,
        runwayEfficiencyBps: 8_500,
        capacityProvenance: 'published',
        capacitySourceVersion: 'm4a-v1',
        movementsPerHour: 60,
        movementsPer15Minutes: 20,
        departureFeeCents: 35_000,
        arrivalFeeCents: 35_000,
        utcOffsetMinutes: -480,
      },
    ],
    aircraftTypes: [
      {
        id: 'AC_NB_150',
        modelCode: 'SYN-N150',
        manufacturer: 'Synthetica',
        name: 'Synthetica N150',
        economySeats: 150,
        rangeMeters: 6_500_000,
        cruiseKmh: 820,
        turnaroundMinutes: 30,
        fuelBurnKgPerKmMilli: 2_800,
        fixedFuelKgMilli: 750_000,
        maintenanceCentsPerBlockHour: 70_000,
        crewCentsPerBlockHour: 85_000,
        purchasePriceCents: '4200000000',
        minRunwayLengthMeters: 2_000,
      },
      {
        id: 'AC_RJ_50',
        modelCode: 'SYN-R50',
        manufacturer: 'Synthetica',
        name: 'Synthetica R50',
        economySeats: 50,
        rangeMeters: 3_500_000,
        cruiseKmh: 760,
        turnaroundMinutes: 25,
        fuelBurnKgPerKmMilli: 1_600,
        fixedFuelKgMilli: 350_000,
        maintenanceCentsPerBlockHour: 35_000,
        crewCentsPerBlockHour: 45_000,
        purchasePriceCents: '1800000000',
        minRunwayLengthMeters: 1_500,
      },
    ],
  });
}

/**
 * Exhaustive, first-principles Brute-Force Reference Oracle for M4-A Tiny-Graph verification:
 * - Independently discovers all bookable nonstop & marketed ThroughService units by direct scan
 *   without time-indexing or binary search.
 * - Exhaustively tests every single unit (`0` transfers) AND every ordered pair `(u1, u2)` (`1` transfer)
 *   against airport continuity, repeated-airport prohibition, `<= 2.5x` integer detour bound,
 *   `<= 72h` (`4,320m`) elapsed bound, intermediate airport protected/self-transfer layover windows,
 *   same-aircraft `> 180m` rule, bilateral nontransitive partner check, and open leg capacity.
 * - Computes segment `G_p`, deduplicates identical physical leg sequences by `(G_p, tierRank, id)`,
 *   and returns top `K` ordered by `(G_p, id)`.
 */
function bruteForceEnumerateCohortOracle(params: {
  readonly state: WorldState;
  readonly catalog: CatalogIndex;
  readonly bookingEpochMinute: SimMinute;
  readonly cohort: DemandCohort;
  readonly remainingSeats: ReadonlyMap<OccurrenceId, number>;
  readonly maxK?: number;
}): ScoredCandidateItinerary[] {
  const { state, catalog, bookingEpochMinute, cohort, remainingSeats } = params;
  const maxK = params.maxK ?? MAX_CANDIDATES_PER_COHORT;

  interface OracleUnit {
    readonly key: string;
    readonly offerId: string;
    readonly airlineId: AirlineId;
    readonly aircraftId: string;
    readonly legs: readonly ScheduledLegState[];
    readonly connectionKinds: readonly ConnectionKind[];
    readonly fareCents: bigint;
  }

  const allOccs = Object.values(state.occurrences)
    .filter((o) => o.departureMinute >= bookingEpochMinute)
    .sort((a, b) =>
      a.departureMinute !== b.departureMinute
        ? Number(a.departureMinute) - Number(b.departureMinute)
        : compareCodepoint(a.id, b.id),
    );

  const units: OracleUnit[] = [];

  // 1. Brute-force nonstop units
  for (const occ of allOccs) {
    if (occ.originId === occ.destinationId) continue;
    if (occ.capacity - occ.reservedSeats <= 0) continue;
    const svc = state.services[occ.serviceId];
    const ac = state.fleet[occ.aircraftId];
    if (!svc || !ac) continue;
    if (!isServiceOccurrenceBookable(svc, occ.departureMinute, bookingEpochMinute)) continue;
    if (!isOccurrenceBookableForAircraft(ac, occ.departureMinute)) continue;
    units.push({
      key: occ.id,
      offerId: `itin:ns:${occ.id}`,
      airlineId: occ.operatingAirlineId,
      aircraftId: occ.aircraftId,
      legs: [occ],
      connectionKinds: [],
      fareCents: svc.fareCents,
    });
  }

  // 2. Brute-force marketed same-aircraft ThroughService units (length >= 2)
  for (const ts of Object.values(state.throughServices)) {
    const m = ts.legServiceIds.length;
    if (m < 2) continue;
    for (const ac of Object.values(state.fleet)) {
      if (ac.ownerAirlineId !== ts.airlineId || ac.lifecycle === 'sold') continue;
      const acType = catalog.aircraftTypes.get(ac.typeId);
      if (!acType) continue;
      const acLegs = allOccs.filter((o) => o.aircraftId === ac.id);
      for (let i = 0; i + m <= acLegs.length; i += 1) {
        const chain = acLegs.slice(i, i + m);
        const first = chain[0];
        const last = chain[chain.length - 1];
        if (!first || !last) continue;
        let ok = true;
        const visited = new Set<string>([first.originId]);
        let flown = 0;
        for (let k = 0; k < m; k += 1) {
          const leg = chain[k];
          if (!leg || leg.serviceId !== ts.legServiceIds[k] || leg.capacity - leg.reservedSeats <= 0) {
            ok = false;
            break;
          }
          if (k > 0) {
            const prev = chain[k - 1];
            if (!prev || prev.destinationId !== leg.originId) {
              ok = false;
              break;
            }
            const dwell = Number(leg.departureMinute) - Number(prev.arrivalMinute);
            if (dwell < acType.turnaroundMinutes || dwell > MAX_THROUGH_DWELL_MINUTES) {
              ok = false;
              break;
            }
          }
          if (visited.has(leg.destinationId)) {
            ok = false;
            break;
          }
          visited.add(leg.destinationId);
          flown += catalog.getPairDistanceMeters(leg.originId, leg.destinationId);
        }
        if (!ok) continue;
        const elapsed = Number(last.arrivalMinute) - Number(first.departureMinute);
        if (elapsed <= 0 || elapsed > MAX_THROUGH_ELAPSED_MINUTES) continue;
        const direct = catalog.getPairDistanceMeters(first.originId, last.destinationId);
        if (
          BigInt(flown) * MAX_THROUGH_DETOUR_DENOMINATOR >
          BigInt(direct) * MAX_THROUGH_DETOUR_NUMERATOR
        ) {
          continue;
        }
        if (
          !isThroughOccurrenceBookable({
            throughService: ts,
            services: state.services,
            legOccurrences: chain,
            aircraft: ac,
            bookingEpochMinute,
          })
        ) {
          continue;
        }
        units.push({
          key: `ts:${ts.id}:${first.id}`,
          offerId: `itin:ts:${ts.id}:${first.id}`,
          airlineId: ts.airlineId,
          aircraftId: ac.id,
          legs: chain,
          connectionKinds: new Array<ConnectionKind>(m - 1).fill('through'),
          fareCents: ts.fareCents,
        });
      }
    }
  }

  const rawOffers: CandidateItineraryOffer[] = [];

  // Single-unit offers matching cohort OD
  for (const u of units) {
    const first = u.legs[0];
    const last = u.legs[u.legs.length - 1];
    if (!first || !last) continue;
    if (first.originId !== cohort.originId || last.destinationId !== cohort.destinationId) continue;
    rawOffers.push({
      id: u.offerId,
      nestOwnerAirlineId: u.airlineId,
      originId: first.originId,
      destinationId: last.destinationId,
      legOccurrenceIds: u.legs.map((l) => l.id),
      legServiceIds: u.legs.map((l) => l.serviceId),
      connectionKinds: u.connectionKinds,
      totalFareCents: u.fareCents,
      departureMinute: first.departureMinute,
      arrivalMinute: last.arrivalMinute,
      elapsedMinutes: Number(last.arrivalMinute) - Number(first.departureMinute),
      stops: u.legs.length - 1,
      selfTransfers: 0,
      ticketUnits: [{ legCount: u.legs.length, unitFareCents: u.fareCents }],
    });
  }

  // All-pairs (u1, u2) brute-force 1-transfer join
  for (const u1 of units) {
    const u1First = u1.legs[0];
    const u1Last = u1.legs[u1.legs.length - 1];
    if (!u1First || !u1Last || u1First.originId !== cohort.originId) continue;

    for (const u2 of units) {
      const u2First = u2.legs[0];
      const u2Last = u2.legs[u2.legs.length - 1];
      if (!u2First || !u2Last || u2Last.destinationId !== cohort.destinationId) continue;
      if (u1Last.destinationId !== u2First.originId) continue;

      const hub = catalog.airports.get(u1Last.destinationId);
      if (!hub) continue;
      const win = resolveAirportTransferWindows(hub);

      const layover = Number(u2First.departureMinute) - Number(u1Last.arrivalMinute);
      const elapsed = Number(u2Last.arrivalMinute) - Number(u1First.departureMinute);
      if (elapsed <= 0 || elapsed > MAX_THROUGH_ELAPSED_MINUTES) continue;

      const combinedLegs = [...u1.legs, ...u2.legs];
      const visited = new Set<string>([u1First.originId]);
      let loopFound = false;
      let totalFlown = 0;
      for (const leg of combinedLegs) {
        if (visited.has(leg.destinationId)) {
          loopFound = true;
          break;
        }
        visited.add(leg.destinationId);
        totalFlown += catalog.getPairDistanceMeters(leg.originId, leg.destinationId);
      }
      if (loopFound) continue;

      const direct = catalog.getPairDistanceMeters(cohort.originId, cohort.destinationId);
      if (
        BigInt(totalFlown) * MAX_THROUGH_DETOUR_DENOMINATOR >
        BigInt(direct) * MAX_THROUGH_DETOUR_NUMERATOR
      ) {
        continue;
      }

      const sameAircraft = u1.aircraftId === u2.aircraftId;
      const combinedFare = u1.fareCents + u2.fareCents;

      // Protected check
      if (layover >= win.minProtectedMinutes && layover <= win.maxProtectedMinutes) {
        let pKind: 'same-airline' | 'partner' | null = null;
        if (sameAircraft) {
          if (layover > MAX_THROUGH_DWELL_MINUTES && u1.airlineId === u2.airlineId) {
            pKind = 'same-airline';
          }
        } else if (u1.airlineId === u2.airlineId) {
          pKind = 'same-airline';
        } else if (areAirlinesPartnersAt(state, u1.airlineId, u2.airlineId, bookingEpochMinute)) {
          pKind = 'partner';
        }

        if (pKind !== null) {
          const prefix = pKind === 'same-airline' ? 'sa' : 'pt';
          rawOffers.push({
            id: `itin:${prefix}:${u1.key}>${u2.key}`,
            nestOwnerAirlineId: u1.airlineId,
            originId: cohort.originId,
            destinationId: cohort.destinationId,
            legOccurrenceIds: combinedLegs.map((l) => l.id),
            legServiceIds: combinedLegs.map((l) => l.serviceId),
            connectionKinds: [...u1.connectionKinds, pKind, ...u2.connectionKinds],
            totalFareCents: combinedFare,
            departureMinute: u1First.departureMinute,
            arrivalMinute: u2Last.arrivalMinute,
            elapsedMinutes: elapsed,
            stops: combinedLegs.length - 1,
            selfTransfers: 0,
            ticketUnits: [{ legCount: combinedLegs.length, unitFareCents: combinedFare }],
          });
        }
      }

      // Independent self-transfer check (always evaluated independently in the brute-force oracle!)
      if (layover >= win.minSelfMinutes && layover <= win.maxSelfMinutes) {
        rawOffers.push({
          id: `itin:st:${u1.key}>${u2.key}`,
          nestOwnerAirlineId: u1.airlineId,
          originId: cohort.originId,
          destinationId: cohort.destinationId,
          legOccurrenceIds: combinedLegs.map((l) => l.id),
          legServiceIds: combinedLegs.map((l) => l.serviceId),
          connectionKinds: [...u1.connectionKinds, 'self-transfer', ...u2.connectionKinds],
          totalFareCents: combinedFare,
          departureMinute: u1First.departureMinute,
          arrivalMinute: u2Last.arrivalMinute,
          elapsedMinutes: elapsed,
          stops: combinedLegs.length - 1,
          selfTransfers: 1,
          ticketUnits: [
            { legCount: u1.legs.length, unitFareCents: u1.fareCents },
            { legCount: u2.legs.length, unitFareCents: u2.fareCents },
          ],
        });
      }
    }
  }

  const originApt = catalog.airports.get(cohort.originId);
  const destApt = catalog.airports.get(cohort.destinationId);
  if (!originApt || !destApt) return [];
  const directDist = catalog.getPairDistanceMeters(cohort.originId, cohort.destinationId);

  const bestByPhys = new Map<string, ScoredCandidateItinerary>();
  for (const offer of rawOffers) {
    if (
      offer.departureMinute < cohort.minEligibleDepartureMinute ||
      offer.departureMinute > cohort.maxEligibleDepartureMinute
    ) {
      continue;
    }
    if (offer.legOccurrenceIds.some((occId) => (remainingSeats.get(occId) ?? 0) <= 0)) {
      continue;
    }
    const generalizedCost = computeItineraryGeneralizedCost({
      segment: cohort.segment,
      fareCents: offer.totalFareCents,
      directDistanceMeters: directDist,
      elapsedMinutes: offer.elapsedMinutes,
      departureMinute: offer.departureMinute,
      arrivalMinute: offer.arrivalMinute,
      utcAnchorMinute: cohort.utcAnchorMinute,
      originUtcOffsetMinutes: originApt.utcOffsetMinutes,
      destinationUtcOffsetMinutes: destApt.utcOffsetMinutes,
      stops: offer.stops,
      selfTransfers: offer.selfTransfers,
    });

    const physKey = offer.legOccurrenceIds.join('>');
    const prev = bestByPhys.get(physKey);
    const cand: ScoredCandidateItinerary = { offer, generalizedCost };
    if (!prev) {
      bestByPhys.set(physKey, cand);
      continue;
    }
    const rankCand = getConnectionTierRank(offer.connectionKinds);
    const rankPrev = getConnectionTierRank(prev.offer.connectionKinds);
    const better =
      generalizedCost !== prev.generalizedCost
        ? generalizedCost < prev.generalizedCost
        : rankCand !== rankPrev
          ? rankCand < rankPrev
          : compareCodepoint(offer.id, prev.offer.id) < 0;
    if (better) {
      bestByPhys.set(physKey, cand);
    }
  }

  return [...bestByPhys.values()]
    .sort((a, b) =>
      a.generalizedCost !== b.generalizedCost
        ? a.generalizedCost < b.generalizedCost
          ? -1
          : 1
        : compareCodepoint(a.offer.id, b.offer.id),
    )
    .slice(0, maxK);
}

function makeSyntheticOcc(params: {
  readonly id: string;
  readonly serviceId: string;
  readonly aircraftId: string;
  readonly airlineId: AirlineId;
  readonly originId: string;
  readonly destinationId: string;
  readonly departureMinute: number;
  readonly arrivalMinute: number;
  readonly capacity?: number;
  readonly reservedSeats?: number;
}): ScheduledLegState {
  return {
    id: asOccurrenceId(params.id),
    rotationId: asRotationId(`rot:${params.id}`),
    revisionId: asRevisionId(`rev:${params.aircraftId}`),
    legId: 'L1',
    absoluteRotationStartWeek: 0,
    serviceId: asServiceId(params.serviceId),
    aircraftId: asAircraftTypeId(params.aircraftId) as unknown as ScheduledLegState['aircraftId'],
    operatingAirlineId: params.airlineId,
    originId: asAirportId(params.originId),
    destinationId: asAirportId(params.destinationId),
    departureMinute: asSimMinute(params.departureMinute),
    arrivalMinute: asSimMinute(params.arrivalMinute),
    reservedDwellAfterArrivalMinutes: 30,
    capacity: params.capacity ?? 150,
    reservedSeats: params.reservedSeats ?? 0,
    frozen: false,
  };
}

describe('Milestone 4, Increment A — Bilateral Partnerships, Time-Indexed 1-Transfer Search, Revenue Splits & Tiny-Graph Oracle', () => {
  it('matches the exhaustive Tiny-Graph Brute-Force Oracle across 44/45/119/120/180/181/360/361m layover boundaries, airport overrides, 3-leg through units, loops, >2.5x detours, >72h elapsed, segment deduplication, and top K=20 pruning', () => {
    const bundle = buildM4TinyGraphCatalog();
    const catalog = createCatalogIndex(bundle);

    const base = createInitialWorldState({
      worldId: WORLD_ID,
      ownerId: 'player-1',
      name: 'M4-A Oracle World',
      seed: 'm4a-oracle-seed',
      catalogId: bundle.catalogId,
      catalogVersion: bundle.version,
      airlines: [
        { id: AIRLINE_A, name: 'Alpha Air', isHuman: true, homeAirportId: asAirportId('APT_ORG') },
        { id: AIRLINE_B, name: 'Bravo Partner', isHuman: false, homeAirportId: asAirportId('APT_HB1') },
        { id: AIRLINE_C, name: 'Charlie Independent', isHuman: false, homeAirportId: asAirportId('APT_DST') },
      ],
    }).state;

    // Active bilateral partnership between AIRLINE_A and AIRLINE_B only (AIRLINE_C is independent)
    const services: Record<string, WorldState['services'][string]> = {};
    const addSvc = (id: string, airlineId: AirlineId, orig: string, dest: string, fareCents: bigint) => {
      services[id] = {
        id: asServiceId(id),
        airlineId,
        originId: asAirportId(orig),
        destinationId: asAirportId(dest),
        fareCents,
        fareHistory: [{ fareCents, effectiveAtMinute: asSimMinute(0) }],
        lifecycle: 'active',
        discontinueEffectiveMinute: null,
      };
    };

    addSvc('SVC_A_ORG_DST', AIRLINE_A, 'APT_ORG', 'APT_DST', 42_000n);
    addSvc('SVC_A_ORG_HB1', AIRLINE_A, 'APT_ORG', 'APT_HB1', 16_000n);
    addSvc('SVC_A_HB1_DST', AIRLINE_A, 'APT_HB1', 'APT_DST', 18_000n);
    addSvc('SVC_A_HB1_HB2', AIRLINE_A, 'APT_HB1', 'APT_HB2', 12_000n);
    addSvc('SVC_A_HB2_DST', AIRLINE_A, 'APT_HB2', 'APT_DST', 12_000n);
    addSvc('SVC_A_DST_FAR', AIRLINE_A, 'APT_DST', 'APT_FAR', 13_000n);
    addSvc('SVC_A_HB1_ORG', AIRLINE_A, 'APT_HB1', 'APT_ORG', 16_000n);
    addSvc('SVC_A_ORG_DET', AIRLINE_A, 'APT_ORG', 'APT_DET', 25_000n);
    addSvc('SVC_A_DET_HB1', AIRLINE_A, 'APT_DET', 'APT_HB1', 25_000n);
    addSvc('SVC_A_ORG_HB2', AIRLINE_A, 'APT_ORG', 'APT_HB2', 20_000n);
    addSvc('SVC_A3_ORG_HB1', AIRLINE_A, 'APT_ORG', 'APT_HB1', 16_000n);
    addSvc('SVC_A3_HB1_DST', AIRLINE_A, 'APT_HB1', 'APT_DST', 18_000n);

    addSvc('SVC_B_HB1_DST', AIRLINE_B, 'APT_HB1', 'APT_DST', 17_500n);
    addSvc('SVC_B_HB2_DST', AIRLINE_B, 'APT_HB2', 'APT_DST', 14_000n);
    addSvc('SVC_B_DST_FAR', AIRLINE_B, 'APT_DST', 'APT_FAR', 13_500n);

    addSvc('SVC_C_HB1_DST', AIRLINE_C, 'APT_HB1', 'APT_DST', 14_500n);
    addSvc('SVC_C_HB2_DST', AIRLINE_C, 'APT_HB2', 'APT_DST', 13_500n);

    const fleet: Record<string, WorldState['fleet'][string]> = {};
    for (const [acId, owner] of [
      ['AC_A1', AIRLINE_A],
      ['AC_A2', AIRLINE_A],
      ['AC_A3', AIRLINE_A],
      ['AC_B1', AIRLINE_B],
      ['AC_C1', AIRLINE_C],
    ] as const) {
      fleet[acId] = {
        id: acId as unknown as WorldState['fleet'][string]['id'],
        ownerAirlineId: owner,
        typeId: asAircraftTypeId('AC_NB_150'),
        maintenanceBaseId: asAirportId('APT_ORG'),
        currentAirportId: asAirportId('APT_ORG'),
        lifecycle: 'active',
        purchasePriceCents: 4_200_000_000n,
        accumulatedDepreciationCents: 0n,
        purchasedAtMinute: asSimMinute(0),
        groundOccupancyUntilMinute: asSimMinute(0),
        retirementEffectiveMinute: null,
        saleSettlementId: null,
      };
    }

    const throughServices: Record<string, WorldState['throughServices'][string]> = {
      // Standard 2-leg through service on AC_A1 (priced at $310 vs $160+$180=$340 standalone)
      TS_A_ORG_HB1_DST: {
        id: asThroughServiceId('TS_A_ORG_HB1_DST'),
        airlineId: AIRLINE_A,
        legServiceIds: [asServiceId('SVC_A_ORG_HB1'), asServiceId('SVC_A_HB1_DST')],
        fareCents: 31_000n,
        fareHistory: [{ fareCents: 31_000n, effectiveAtMinute: asSimMinute(0) }],
        lifecycle: 'active',
        discontinueEffectiveMinute: null,
      },
      // Overpriced 2-leg through service on AC_A3 with 150m dwell ($780 through vs $160+$180=$340 standalone!)
      // Exercises segment-dependent physical-leg deduplication: leisure prefers self-transfer ($340 + eta_s=0.40),
      // while premium prefers protected through ($780 vs $340 + eta_s=1.50)!
      TS_A_OVERPRICED_150M: {
        id: asThroughServiceId('TS_A_OVERPRICED_150M'),
        airlineId: AIRLINE_A,
        legServiceIds: [asServiceId('SVC_A3_ORG_HB1'), asServiceId('SVC_A3_HB1_DST')],
        fareCents: 78_000n,
        fareHistory: [{ fareCents: 78_000n, effectiveAtMinute: asSimMinute(0) }],
        lifecycle: 'active',
        discontinueEffectiveMinute: null,
      },
      // Longer 3-leg marketed same-aircraft ThroughService: ORG -> HB1 -> HB2 -> DST
      TS_A_3LEG_ORG_DST: {
        id: asThroughServiceId('TS_A_3LEG_ORG_DST'),
        airlineId: AIRLINE_A,
        legServiceIds: [
          asServiceId('SVC_A_ORG_HB1'),
          asServiceId('SVC_A_HB1_HB2'),
          asServiceId('SVC_A_HB2_DST'),
        ],
        fareCents: 33_500n,
        fareHistory: [{ fareCents: 33_500n, effectiveAtMinute: asSimMinute(0) }],
        lifecycle: 'active',
        discontinueEffectiveMinute: null,
      },
      // Partner B 2-leg ThroughService HB1 -> DST -> FAR (for Through + Through / Nonstop + Through 1-transfer join)
      TS_B_HB1_DST_FAR: {
        id: asThroughServiceId('TS_B_HB1_DST_FAR'),
        airlineId: AIRLINE_B,
        legServiceIds: [asServiceId('SVC_B_HB1_DST'), asServiceId('SVC_B_DST_FAR')],
        fareCents: 27_000n,
        fareHistory: [{ fareCents: 27_000n, effectiveAtMinute: asSimMinute(0) }],
        lifecycle: 'active',
        discontinueEffectiveMinute: null,
      },
    };

    const occList: ScheduledLegState[] = [
      // Nonstop ORG -> DST
      makeSyntheticOcc({
        id: 'occ:ns:org-dst',
        serviceId: 'SVC_A_ORG_DST',
        aircraftId: 'AC_A2',
        airlineId: AIRLINE_A,
        originId: 'APT_ORG',
        destinationId: 'APT_DST',
        departureMinute: 500,
        arrivalMinute: 720,
      }),
      // Feeder ORG -> HB1 arriving at minute 600 on AC_A1
      makeSyntheticOcc({
        id: 'occ:feed:a1-600',
        serviceId: 'SVC_A_ORG_HB1',
        aircraftId: 'AC_A1',
        airlineId: AIRLINE_A,
        originId: 'APT_ORG',
        destinationId: 'APT_HB1',
        departureMinute: 480,
        arrivalMinute: 600,
      }),
      // Same-aircraft AC_A1 continuation at 660 (60m dwell -> ThroughService TS_A_ORG_HB1_DST)
      makeSyntheticOcc({
        id: 'occ:a1:660-through',
        serviceId: 'SVC_A_HB1_DST',
        aircraftId: 'AC_A1',
        airlineId: AIRLINE_A,
        originId: 'APT_HB1',
        destinationId: 'APT_DST',
        departureMinute: 660,
        arrivalMinute: 800,
      }),
      // Boundary probes at HB1 (default 45..360m protected, 120..360m self-transfer) relative to arr=600:
      // 44m (dep 644 -> REJECTED for both protected & self)
      makeSyntheticOcc({
        id: 'occ:b1:dep644-44m',
        serviceId: 'SVC_B_HB1_DST',
        aircraftId: 'AC_B1',
        airlineId: AIRLINE_B,
        originId: 'APT_HB1',
        destinationId: 'APT_DST',
        departureMinute: 644,
        arrivalMinute: 784,
      }),
      // 45m (dep 645 -> ACCEPTED for partner B & same-airline A2, REJECTED for independent C!)
      makeSyntheticOcc({
        id: 'occ:b1:dep645-45m',
        serviceId: 'SVC_B_HB1_DST',
        aircraftId: 'AC_B1',
        airlineId: AIRLINE_B,
        originId: 'APT_HB1',
        destinationId: 'APT_DST',
        departureMinute: 645,
        arrivalMinute: 785,
      }),
      makeSyntheticOcc({
        id: 'occ:c1:dep645-45m-reject',
        serviceId: 'SVC_C_HB1_DST',
        aircraftId: 'AC_C1',
        airlineId: AIRLINE_C,
        originId: 'APT_HB1',
        destinationId: 'APT_DST',
        departureMinute: 645,
        arrivalMinute: 785,
      }),
      // 119m (dep 719 -> ACCEPTED for partner B, REJECTED for independent C)
      makeSyntheticOcc({
        id: 'occ:c1:dep719-119m-reject',
        serviceId: 'SVC_C_HB1_DST',
        aircraftId: 'AC_C1',
        airlineId: AIRLINE_C,
        originId: 'APT_HB1',
        destinationId: 'APT_DST',
        departureMinute: 719,
        arrivalMinute: 859,
      }),
      // 120m (dep 720 -> ACCEPTED for independent C as self-transfer!)
      makeSyntheticOcc({
        id: 'occ:c1:dep720-120m-ok',
        serviceId: 'SVC_C_HB1_DST',
        aircraftId: 'AC_C1',
        airlineId: AIRLINE_C,
        originId: 'APT_HB1',
        destinationId: 'APT_DST',
        departureMinute: 720,
        arrivalMinute: 860,
      }),
      // 360m (dep 960 -> ACCEPTED max boundary for both partner B and independent C)
      makeSyntheticOcc({
        id: 'occ:b1:dep960-360m-ok',
        serviceId: 'SVC_B_HB1_DST',
        aircraftId: 'AC_B1',
        airlineId: AIRLINE_B,
        originId: 'APT_HB1',
        destinationId: 'APT_DST',
        departureMinute: 960,
        arrivalMinute: 1_100,
      }),
      makeSyntheticOcc({
        id: 'occ:c1:dep960-360m-ok',
        serviceId: 'SVC_C_HB1_DST',
        aircraftId: 'AC_C1',
        airlineId: AIRLINE_C,
        originId: 'APT_HB1',
        destinationId: 'APT_DST',
        departureMinute: 960,
        arrivalMinute: 1_100,
      }),
      // 361m (dep 961 -> REJECTED > 360m max)
      makeSyntheticOcc({
        id: 'occ:b1:dep961-361m-reject',
        serviceId: 'SVC_B_HB1_DST',
        aircraftId: 'AC_B1',
        airlineId: AIRLINE_B,
        originId: 'APT_HB1',
        destinationId: 'APT_DST',
        departureMinute: 961,
        arrivalMinute: 1_101,
      }),
      // Same-aircraft AC_A2 181m dwell (> maxThroughDwellMinutes 180 up to 360 -> qualifies as ordinary `same-airline` protected!)
      makeSyntheticOcc({
        id: 'occ:a2:feed-arr1500',
        serviceId: 'SVC_A_ORG_HB1',
        aircraftId: 'AC_A2',
        airlineId: AIRLINE_A,
        originId: 'APT_ORG',
        destinationId: 'APT_HB1',
        departureMinute: 1_380,
        arrivalMinute: 1_500,
      }),
      makeSyntheticOcc({
        id: 'occ:a2:cont-dep1681-181m',
        serviceId: 'SVC_A_HB1_DST',
        aircraftId: 'AC_A2',
        airlineId: AIRLINE_A,
        originId: 'APT_HB1',
        destinationId: 'APT_DST',
        departureMinute: 1_681,
        arrivalMinute: 1_821,
      }),
      // Overpriced ThroughService vs Self-Transfer on AC_A3 with 150m dwell (arr 2100 -> dep 2250)
      makeSyntheticOcc({
        id: 'occ:a3:feed-arr2100',
        serviceId: 'SVC_A3_ORG_HB1',
        aircraftId: 'AC_A3',
        airlineId: AIRLINE_A,
        originId: 'APT_ORG',
        destinationId: 'APT_HB1',
        departureMinute: 1_980,
        arrivalMinute: 2_100,
      }),
      makeSyntheticOcc({
        id: 'occ:a3:cont-dep2250-150m',
        serviceId: 'SVC_A3_HB1_DST',
        aircraftId: 'AC_A3',
        airlineId: AIRLINE_A,
        originId: 'APT_HB1',
        destinationId: 'APT_DST',
        departureMinute: 2_250,
        arrivalMinute: 2_390,
      }),
      // 3-leg ThroughService on AC_A1: ORG -> HB1 -> HB2 -> DST
      makeSyntheticOcc({
        id: 'occ:3leg:1',
        serviceId: 'SVC_A_ORG_HB1',
        aircraftId: 'AC_A1',
        airlineId: AIRLINE_A,
        originId: 'APT_ORG',
        destinationId: 'APT_HB1',
        departureMinute: 3_000,
        arrivalMinute: 3_110,
      }),
      makeSyntheticOcc({
        id: 'occ:3leg:2',
        serviceId: 'SVC_A_HB1_HB2',
        aircraftId: 'AC_A1',
        airlineId: AIRLINE_A,
        originId: 'APT_HB1',
        destinationId: 'APT_HB2',
        departureMinute: 3_160,
        arrivalMinute: 3_270,
      }),
      makeSyntheticOcc({
        id: 'occ:3leg:3',
        serviceId: 'SVC_A_HB2_DST',
        aircraftId: 'AC_A1',
        airlineId: AIRLINE_A,
        originId: 'APT_HB2',
        destinationId: 'APT_DST',
        departureMinute: 3_320,
        arrivalMinute: 3_430,
      }),
      // Partner continuation DST -> FAR after 3-leg ThroughService (3-leg Through + 1-transfer Partner -> 4 physical legs, 1 aircraft change!)
      makeSyntheticOcc({
        id: 'occ:b1:dst-far-after3leg',
        serviceId: 'SVC_B_DST_FAR',
        aircraftId: 'AC_B1',
        airlineId: AIRLINE_B,
        originId: 'APT_DST',
        destinationId: 'APT_FAR',
        departureMinute: 3_490,
        arrivalMinute: 3_610,
      }),
      // Loop rejection probe: ORG -> HB1 -> ORG (must NEVER appear)
      makeSyntheticOcc({
        id: 'occ:b1:loop-hb1-org',
        serviceId: 'SVC_A_HB1_ORG',
        aircraftId: 'AC_A2',
        airlineId: AIRLINE_A,
        originId: 'APT_HB1',
        destinationId: 'APT_ORG',
        departureMinute: 660,
        arrivalMinute: 780,
      }),
      // > 2.5x Detour rejection probe: ORG -> DET -> HB1 (arctic detour >> 2.5x direct ORG -> HB1)
      makeSyntheticOcc({
        id: 'occ:det:1',
        serviceId: 'SVC_A_ORG_DET',
        aircraftId: 'AC_A2',
        airlineId: AIRLINE_A,
        originId: 'APT_ORG',
        destinationId: 'APT_DET',
        departureMinute: 4_000,
        arrivalMinute: 4_250,
      }),
      makeSyntheticOcc({
        id: 'occ:det:2',
        serviceId: 'SVC_A_DET_HB1',
        aircraftId: 'AC_A3',
        airlineId: AIRLINE_A,
        originId: 'APT_DET',
        destinationId: 'APT_HB1',
        departureMinute: 4_310,
        arrivalMinute: 4_560,
      }),
      // > 72h (4,320m) elapsed duration probe: dep 5,000 -> arr 9,100 -> layover 100m -> arr 9,321 (elapsed = 4,321m > 4,320m -> REJECTED!)
      makeSyntheticOcc({
        id: 'occ:72h:1',
        serviceId: 'SVC_A_ORG_HB1',
        aircraftId: 'AC_A2',
        airlineId: AIRLINE_A,
        originId: 'APT_ORG',
        destinationId: 'APT_HB1',
        departureMinute: 5_000,
        arrivalMinute: 9_000,
      }),
      makeSyntheticOcc({
        id: 'occ:72h:2-4320-ok',
        serviceId: 'SVC_B_HB1_DST',
        aircraftId: 'AC_B1',
        airlineId: AIRLINE_B,
        originId: 'APT_HB1',
        destinationId: 'APT_DST',
        departureMinute: 9_100,
        arrivalMinute: 9_320, // exact 4,320m -> ACCEPTED
      }),
      makeSyntheticOcc({
        id: 'occ:72h:3-4321-reject',
        serviceId: 'SVC_B_HB1_DST',
        aircraftId: 'AC_B1',
        airlineId: AIRLINE_B,
        originId: 'APT_HB1',
        destinationId: 'APT_DST',
        departureMinute: 9_101,
        arrivalMinute: 9_321, // 4,321m -> REJECTED
      }),
      // Custom airport transfer-window override probes at APT_HB2 (30..240m protected, 90..300m self-transfer):
      makeSyntheticOcc({
        id: 'occ:hb2:feed-arr6000',
        serviceId: 'SVC_A_ORG_HB2',
        aircraftId: 'AC_A2',
        airlineId: AIRLINE_A,
        originId: 'APT_ORG',
        destinationId: 'APT_HB2',
        departureMinute: 5_800,
        arrivalMinute: 6_000,
      }),
      makeSyntheticOcc({
        id: 'occ:hb2:b-dep6030-30m-ok', // 30m < default 45m, but APT_HB2 override allows 30m protected!
        serviceId: 'SVC_B_HB2_DST',
        aircraftId: 'AC_B1',
        airlineId: AIRLINE_B,
        originId: 'APT_HB2',
        destinationId: 'APT_DST',
        departureMinute: 6_030,
        arrivalMinute: 6_150,
      }),
      makeSyntheticOcc({
        id: 'occ:hb2:b-dep6250-250m-reject-prot', // 250m > APT_HB2 maxProtected (240m), but inside self-transfer (90..300m)!
        serviceId: 'SVC_B_HB2_DST',
        aircraftId: 'AC_B1',
        airlineId: AIRLINE_B,
        originId: 'APT_HB2',
        destinationId: 'APT_DST',
        departureMinute: 6_250,
        arrivalMinute: 6_370,
      }),
      makeSyntheticOcc({
        id: 'occ:hb2:c-dep6090-90m-self-ok', // 90m < default 120m, but APT_HB2 override allows 90m self-transfer!
        serviceId: 'SVC_C_HB2_DST',
        aircraftId: 'AC_C1',
        airlineId: AIRLINE_C,
        originId: 'APT_HB2',
        destinationId: 'APT_DST',
        departureMinute: 6_090,
        arrivalMinute: 6_210,
      }),
    ];

    // Add 15 extra partner flights from HB1 -> DST (arr=600 + 50..190m) so total ORG -> DST candidates > 25,
    // exercising exact top K = 20 selection against the brute-force oracle!
    for (let extra = 0; extra < 15; extra += 1) {
      const dep = 650 + extra * 10;
      occList.push(
        makeSyntheticOcc({
          id: `occ:b1:extra-${String(extra).padStart(2, '0')}`,
          serviceId: 'SVC_B_HB1_DST',
          aircraftId: 'AC_B1',
          airlineId: AIRLINE_B,
          originId: 'APT_HB1',
          destinationId: 'APT_DST',
          departureMinute: dep,
          arrivalMinute: dep + 140,
        }),
      );
    }

    const occurrences: Record<string, ScheduledLegState> = {};
    const remSeats = new Map<OccurrenceId, number>();
    for (const o of occList) {
      occurrences[o.id] = o;
      remSeats.set(o.id, o.capacity - o.reservedSeats);
    }

    const state: WorldState = {
      ...base,
      fleet,
      services,
      throughServices,
      occurrences,
      partnerships: {
        PARTNER_AB: {
          id: asPartnershipId('PARTNER_AB'),
          airlineAId: AIRLINE_A,
          airlineBId: AIRLINE_B,
          effectiveFromMinute: asSimMinute(0),
          effectiveUntilMinute: null,
        },
      },
    };

    // Confirm arctic detour actually exceeds 2.5x direct distance
    const detourFlown =
      catalog.getPairDistanceMeters(asAirportId('APT_ORG'), asAirportId('APT_DET')) +
      catalog.getPairDistanceMeters(asAirportId('APT_DET'), asAirportId('APT_HB1'));
    const directOrgHb1 = catalog.getPairDistanceMeters(
      asAirportId('APT_ORG'),
      asAirportId('APT_HB1'),
    );
    expect(BigInt(detourFlown) * 10n > BigInt(directOrgHb1) * 25n).toBe(true);

    const pool = buildEpochItineraryPool({
      state,
      catalog,
      bookingEpochMinute: asSimMinute(0),
      maxDepartureSearchMinute: 12_000,
    });

    // Verify zero loops & zero >2.5x detours & zero >72h elapsed in the entire pool
    expect(pool.byOdKey.has('APT_ORG:APT_ORG')).toBe(false);
    const orgHb1Offers = pool.byOdKey.get('APT_ORG:APT_HB1') ?? [];
    expect(orgHb1Offers.some((o) => o.legOccurrenceIds.includes(asOccurrenceId('occ:det:1')))).toBe(
      false,
    );

    const orgDstOffers = pool.byOdKey.get('APT_ORG:APT_DST') ?? [];
    // Verify boundary assertions directly on pool:
    const hasLeg = (legId: string) =>
      orgDstOffers.some((o) => o.legOccurrenceIds.includes(asOccurrenceId(legId)));
    expect(hasLeg('occ:b1:dep644-44m')).toBe(false); // 44m rejected
    expect(hasLeg('occ:b1:dep645-45m')).toBe(true); // 45m partner accepted
    expect(hasLeg('occ:c1:dep645-45m-reject')).toBe(false); // 45m non-partner rejected
    expect(hasLeg('occ:c1:dep719-119m-reject')).toBe(false); // 119m self-transfer rejected
    expect(hasLeg('occ:c1:dep720-120m-ok')).toBe(true); // 120m self-transfer accepted
    expect(hasLeg('occ:b1:dep960-360m-ok')).toBe(true); // 360m partner accepted
    expect(hasLeg('occ:c1:dep960-360m-ok')).toBe(true); // 360m self-transfer accepted
    expect(hasLeg('occ:b1:dep961-361m-reject')).toBe(false); // 361m rejected
    expect(hasLeg('occ:a2:cont-dep1681-181m')).toBe(true); // 181m same-aircraft -> same-airline protected!
    expect(hasLeg('occ:72h:2-4320-ok')).toBe(true); // 72h exact accepted
    expect(hasLeg('occ:72h:3-4321-reject')).toBe(false); // 72h + 1m rejected
    expect(hasLeg('occ:hb2:b-dep6030-30m-ok')).toBe(true); // APT_HB2 30m protected override accepted
    expect(hasLeg('occ:hb2:c-dep6090-90m-self-ok')).toBe(true); // APT_HB2 90m self-transfer override accepted

    // 250m at APT_HB2 exceeded maxProtected (240m) so Partner B downgraded cleanly to self-transfer (90..300m)!
    const hb2Downgraded = orgDstOffers.find((o) =>
      o.legOccurrenceIds.includes(asOccurrenceId('occ:hb2:b-dep6250-250m-reject-prot')),
    );
    expect(hb2Downgraded?.connectionKinds).toEqual(['self-transfer']);
    expect(hb2Downgraded?.selfTransfers).toBe(1);

    // 181m same-aircraft stop classified as `same-airline` with selfTransfers = 0
    const sameAc181 = orgDstOffers.find((o) =>
      o.legOccurrenceIds.includes(asOccurrenceId('occ:a2:cont-dep1681-181m')),
    );
    expect(sameAc181?.connectionKinds).toEqual(['same-airline']);
    expect(sameAc181?.selfTransfers).toBe(0);

    // 3-leg ThroughService + 1-transfer Partner B -> 4 physical legs (`['through', 'through', 'partner']`)
    const orgFarOffers = pool.byOdKey.get('APT_ORG:APT_FAR') ?? [];
    const fourLegJoin = orgFarOffers.find((o) => o.legOccurrenceIds.length === 4);
    expect(fourLegJoin?.connectionKinds).toEqual(['through', 'through', 'partner']);
    expect(fourLegJoin?.nestOwnerAirlineId).toBe(AIRLINE_A);

    // Compare production time-indexed enumerator vs Brute-Force Oracle across ALL segments, anchors, and ODs
    // (both unbounded K = 100 and default top K = 20)!
    const testOds: readonly [AirportId, AirportId][] = [
      [asAirportId('APT_ORG'), asAirportId('APT_DST')],
      [asAirportId('APT_ORG'), asAirportId('APT_FAR')],
      [asAirportId('APT_ORG'), asAirportId('APT_HB1')],
    ];
    const segments: readonly PassengerSegment[] = ['leisure', 'business', 'premium'];
    const anchors = [600, 2_100, 3_200, 5_900];

    for (const [origId, destId] of testOds) {
      for (const segment of segments) {
        for (const anchor of anchors) {
          const cohort: DemandCohort = {
            id: asCohortId(`coh:${origId}:${destId}:${segment}:${String(anchor)}`),
            originId: origId,
            destinationId: destId,
            segment,
            localWeekIndex: 0,
            windowIndex: 0,
            anchorIndex: 0,
            utcAnchorMinute: asSimMinute(anchor),
            bookingEpochMinute: asSimMinute(0),
            minEligibleDepartureMinute: asSimMinute(0),
            maxEligibleDepartureMinute: asSimMinute(10_000),
            potentialTravelers: 200n,
          };

          for (const kCap of [MAX_CANDIDATES_PER_COHORT, 100]) {
            const actual = enumerateCohortCandidates({
              cohort,
              pool,
              remainingSeatsAtRoundStart: remSeats,
              catalog,
              maxCandidates: kCap,
            });
            const oracle = bruteForceEnumerateCohortOracle({
              state,
              catalog,
              bookingEpochMinute: asSimMinute(0),
              cohort,
              remainingSeats: remSeats,
              maxK: kCap,
            });

            expect(actual.map((x) => ({ id: x.offer.id, g: x.generalizedCost }))).toEqual(
              oracle.map((x) => ({ id: x.offer.id, g: x.generalizedCost })),
            );

            // Guarantee no physical leg sequence appears twice in any cohort's choice set!
            const physKeys = actual.map((x) => x.offer.legOccurrenceIds.join('>'));
            expect(new Set(physKeys).size).toBe(physKeys.length);
          }
        }
      }
    }

    // Explicitly verify segment-dependent physical-leg deduplication on AC_A3 (arr 2100 -> dep 2250, 150m dwell):
    // Overpriced ThroughService ($780, selfTransfers=0) vs Self-Transfer ($340, selfTransfers=1)
    const makeAc3Cohort = (segment: PassengerSegment): DemandCohort => ({
      id: asCohortId(`coh:ac3:${segment}`),
      originId: asAirportId('APT_ORG'),
      destinationId: asAirportId('APT_DST'),
      segment,
      localWeekIndex: 0,
      windowIndex: 0,
      anchorIndex: 0,
      utcAnchorMinute: asSimMinute(1_980),
      bookingEpochMinute: asSimMinute(0),
      minEligibleDepartureMinute: asSimMinute(1_950),
      maxEligibleDepartureMinute: asSimMinute(2_010),
      potentialTravelers: 100n,
    });

    const leisureAc3 = enumerateCohortCandidates({
      cohort: makeAc3Cohort('leisure'),
      pool,
      remainingSeatsAtRoundStart: remSeats,
      catalog,
    });
    const premiumAc3 = enumerateCohortCandidates({
      cohort: makeAc3Cohort('premium'),
      pool,
      remainingSeatsAtRoundStart: remSeats,
      catalog,
    });
    expect(leisureAc3).toHaveLength(1);
    expect(leisureAc3[0]?.offer.connectionKinds).toEqual(['self-transfer']);
    expect(premiumAc3).toHaveLength(1);
    expect(premiumAc3[0]?.offer.connectionKinds).toEqual(['through']);
  });

  it('enforces partnership mutual consent, configurable cap, SetPartnerLimit active-degree guard, simultaneous acceptance cap, strict nontransitivity (A-B + B-C != A-C), offer redaction, and unilateral EndPartnership grandfathering', () => {
    const bundle = buildM4TinyGraphCatalog();
    const catalog = createCatalogIndex(bundle);

    const init = createInitialWorldState({
      worldId: WORLD_ID,
      ownerId: 'owner-1',
      name: 'M4-A Partnerships World',
      seed: 'm4a-partner-lifecycle-seed',
      catalogId: bundle.catalogId,
      catalogVersion: bundle.version,
      maxPartnersPerAirline: 2,
      airlines: [
        { id: AIRLINE_A, name: 'Alpha', isHuman: true, homeAirportId: asAirportId('APT_ORG') },
        { id: AIRLINE_B, name: 'Bravo', isHuman: false, homeAirportId: asAirportId('APT_HB1') },
        {
          id: AIRLINE_C,
          name: 'Charlie',
          isHuman: false,
          homeAirportId: asAirportId('APT_DST'),
          operatingBaseIds: [asAirportId('APT_DST'), asAirportId('APT_HB1')],
        },
        { id: AIRLINE_D, name: 'Delta', isHuman: false, homeAirportId: asAirportId('APT_FAR') },
      ],
    }).state;

    // 1. Cap = 0 rejects new offers with PARTNER_LIMIT; non-human SetPartnerLimit rejected with FORBIDDEN
    const nonOwnerSetCap = applyCommandBatch({
      state: init,
      batch: makeBatch('b-nonowner-cap', AIRLINE_B, [
        { kind: 'SetPartnerLimit', maxPartnersPerAirline: 1 },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(nonOwnerSetCap.ok).toBe(false);
    if (!nonOwnerSetCap.ok) {
      expect(nonOwnerSetCap.error.code).toBe('FORBIDDEN');
    }

    const zeroCapRes = applyCommandBatch({
      state: init,
      batch: makeBatch('b-zero-cap', AIRLINE_A, [
        { kind: 'SetPartnerLimit', maxPartnersPerAirline: 0 },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(zeroCapRes.ok).toBe(true);
    if (!zeroCapRes.ok) throw new Error('Expected zero cap');

    const offerAtZeroCap = applyCommandBatch({
      state: zeroCapRes.state,
      batch: makeBatch('b-offer-zero', AIRLINE_A, [
        { kind: 'OfferPartnership', partnerAirlineId: AIRLINE_B },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(offerAtZeroCap.ok).toBe(false);
    if (!offerAtZeroCap.ok) {
      expect(offerAtZeroCap.error.code).toBe('PARTNER_LIMIT');
    }

    // 2. Pending offers do NOT consume active cap slots: with cap = 2, AIRLINE_A sends 3 offers (B, C, D)
    const threeOffers = applyCommandBatch({
      state: init,
      batch: makeBatch('b-3-offers', AIRLINE_A, [
        { kind: 'OfferPartnership', partnerAirlineId: AIRLINE_B },
        { kind: 'OfferPartnership', partnerAirlineId: AIRLINE_C },
        { kind: 'OfferPartnership', partnerAirlineId: AIRLINE_D },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(threeOffers.ok).toBe(true);
    if (!threeOffers.ok) throw new Error('Expected 3 offers to succeed');
    let st = threeOffers.state;

    // Self-offer & duplicate pending offer rejected
    expect(
      applyCommandBatch({
        state: st,
        batch: makeBatch('b-self', AIRLINE_A, [
          { kind: 'OfferPartnership', partnerAirlineId: AIRLINE_A },
        ]),
        catalog,
        nextBoundaryMinute: asSimMinute(0),
      }).ok,
    ).toBe(false);
    expect(
      applyCommandBatch({
        state: st,
        batch: makeBatch('b-dup', AIRLINE_B, [
          { kind: 'OfferPartnership', partnerAirlineId: AIRLINE_A },
        ]),
        catalog,
        nextBoundaryMinute: asSimMinute(0),
      }).ok,
    ).toBe(false);

    // 3. Public projection redacts private third-party pending offers!
    const projectedForC = projectWorldStateForActor({
      state: st,
      actorAirlineId: AIRLINE_C,
      catalog,
    });
    // C sees A->C offer (OFFER_0002), but NEVER A->B (OFFER_0001) or A->D (OFFER_0003)!
    expect(Object.keys(projectedForC.partnershipOffers)).toEqual(['OFFER_0002']);

    // 4. Mutual consent: initiator A and third-party C CANNOT accept OFFER_0001 (A -> B)
    const selfAccept = applyCommandBatch({
      state: st,
      batch: makeBatch('b-self-acc', AIRLINE_A, [
        { kind: 'AcceptPartnership', offerId: asOfferId('OFFER_0001') },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(selfAccept.ok).toBe(false);
    if (!selfAccept.ok) expect(selfAccept.error.code).toBe('FORBIDDEN');

    const thirdPartyAccept = applyCommandBatch({
      state: st,
      batch: makeBatch('b-3p-acc', AIRLINE_C, [
        { kind: 'AcceptPartnership', offerId: asOfferId('OFFER_0001') },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(thirdPartyAccept.ok).toBe(false);
    if (!thirdPartyAccept.ok) expect(thirdPartyAccept.error.code).toBe('FORBIDDEN');

    // B accepts OFFER_0001 -> A-B active (1/2)
    const accB = applyCommandBatch({
      state: st,
      batch: makeBatch('b-acc-b', AIRLINE_B, [
        { kind: 'AcceptPartnership', offerId: asOfferId('OFFER_0001') },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(accB.ok).toBe(true);
    if (!accB.ok) throw new Error('Expected B accept');
    st = accB.state;

    // C accepts OFFER_0002 -> A-C active (2/2 for A!)
    const accC = applyCommandBatch({
      state: st,
      batch: makeBatch('b-acc-c', AIRLINE_C, [
        { kind: 'AcceptPartnership', offerId: asOfferId('OFFER_0002') },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(accC.ok).toBe(true);
    if (!accC.ok) throw new Error('Expected C accept');
    st = accC.state;

    // D's simultaneous acceptance of OFFER_0003 hits A's cap (2/2) -> PARTNER_LIMIT!
    const accD = applyCommandBatch({
      state: st,
      batch: makeBatch('b-acc-d', AIRLINE_D, [
        { kind: 'AcceptPartnership', offerId: asOfferId('OFFER_0003') },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(accD.ok).toBe(false);
    if (!accD.ok) {
      expect(accD.error.code).toBe('PARTNER_LIMIT');
    }

    // Lowering partner limit to 1 while A has 2 active partners MUST reject with PARTNER_LIMIT (no silent removal!)
    const lowerBelowActive = applyCommandBatch({
      state: st,
      batch: makeBatch('b-lower-fail', AIRLINE_A, [
        { kind: 'SetPartnerLimit', maxPartnersPerAirline: 1 },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(lowerBelowActive.ok).toBe(false);
    if (!lowerBelowActive.ok) {
      expect(lowerBelowActive.error.code).toBe('PARTNER_LIMIT');
    }

    // 5. Strict Nontransitivity (`A-B` active and `B-C` active => `A-C` is NOT a partner!)
    // End A-C first, then form B-C so active pairs are {A-B, B-C}.
    const endAC = applyCommandBatch({
      state: st,
      batch: makeBatch('b-end-ac', AIRLINE_A, [
        { kind: 'EndPartnership', partnerAirlineId: AIRLINE_C },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(endAC.ok).toBe(true);
    if (!endAC.ok) throw new Error('Expected EndPartnership A-C');
    st = endAC.state;

    // Now A has only 1 active partner (B), so lowering limit to 1 SUCCEEDS!
    // Raise back to 2 so B can also partner with C.
    const lowerOk = applyCommandBatch({
      state: st,
      batch: makeBatch('b-lower-ok', AIRLINE_A, [
        { kind: 'SetPartnerLimit', maxPartnersPerAirline: 1 },
        { kind: 'SetPartnerLimit', maxPartnersPerAirline: 2 },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(lowerOk.ok).toBe(true);
    if (!lowerOk.ok) throw new Error('Expected cap update');
    st = lowerOk.state;

    const offerBC = applyCommandBatch({
      state: st,
      batch: makeBatch('b-offer-bc', AIRLINE_B, [
        { kind: 'OfferPartnership', partnerAirlineId: AIRLINE_C },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(offerBC.ok).toBe(true);
    if (!offerBC.ok) throw new Error('Expected B->C offer');
    const accBC = applyCommandBatch({
      state: offerBC.state,
      batch: makeBatch('b-acc-bc', AIRLINE_C, [
        { kind: 'AcceptPartnership', offerId: asOfferId('OFFER_0004') },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
    });
    expect(accBC.ok).toBe(true);
    if (!accBC.ok) throw new Error('Expected C accept B->C');
    st = accBC.state;

    expect(areAirlinesPartnersAt(st, AIRLINE_A, AIRLINE_B, asSimMinute(0))).toBe(true);
    expect(areAirlinesPartnersAt(st, AIRLINE_B, AIRLINE_C, asSimMinute(0))).toBe(true);
    expect(areAirlinesPartnersAt(st, AIRLINE_A, AIRLINE_C, asSimMinute(0))).toBe(false); // STRICTLY NONTRANSITIVE!

    // Schedule A (ORG <-> HB1), B (HB1 <-> DST at +60m layover), and C (HB1 <-> FAR at +60m AND +150m layovers)
    const schedA = applyCommandBatch({
      state: st,
      batch: makeBatch('b-net-a', AIRLINE_A, [
        { kind: 'BuyAircraft', ref: 'a1', typeId: asAircraftTypeId('AC_NB_150'), baseId: asAirportId('APT_ORG') },
        { kind: 'UpsertService', serviceId: asServiceId('SVC_A_OH'), originId: asAirportId('APT_ORG'), destinationId: asAirportId('APT_HB1'), fareCents: 15_000 },
        { kind: 'UpsertService', serviceId: asServiceId('SVC_A_HO'), originId: asAirportId('APT_HB1'), destinationId: asAirportId('APT_ORG'), fareCents: 15_000 },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'a1' },
          revision: {
            revisionId: asRevisionId('REV_A_W0'),
            effectiveFromMinute: 0,
            rotations: [
              {
                rotationId: asRotationId('ROT_A_SUN'),
                aircraft: { batchRef: 'a1' },
                // Late Sunday cross-week departure (9,900) so partner connecting leg departs early Monday in Week 1,
                // testing unilateral EndPartnership grandfathering across the Week-1 boundary!
                departureMinuteOfWeek: 9_900,
                legs: [
                  { legId: 'L1', serviceId: asServiceId('SVC_A_OH'), dwellAfterArrivalMinutes: 60 },
                  { legId: 'L2', serviceId: asServiceId('SVC_A_HO'), dwellAfterArrivalMinutes: 60 },
                ],
              },
            ],
          },
        },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
      materializeOccurrences: true,
    });
    expect(schedA.ok).toBe(true);
    if (!schedA.ok) throw new Error(schedA.error.message);
    st = schedA.state;

    // Find exact arrival minute of A's ROT_A_SUN L1 at APT_HB1
    const aOutOcc = Object.values(st.occurrences).find(
      (o) => o.serviceId === 'SVC_A_OH' && o.absoluteRotationStartWeek === 0,
    );
    if (!aOutOcc) throw new Error('Expected A outbound occurrence');
    const aArrModWeek = Number(aOutOcc.arrivalMinute) % MINUTES_PER_WEEK;
    const partnerDep60 = (aArrModWeek + 60) % MINUTES_PER_WEEK;
    const indepDep150 = (aArrModWeek + 150) % MINUTES_PER_WEEK;

    const schedB = applyCommandBatch({
      state: st,
      batch: makeBatch('b-net-b', AIRLINE_B, [
        { kind: 'BuyAircraft', ref: 'b1', typeId: asAircraftTypeId('AC_NB_150'), baseId: asAirportId('APT_HB1') },
        { kind: 'UpsertService', serviceId: asServiceId('SVC_B_HD'), originId: asAirportId('APT_HB1'), destinationId: asAirportId('APT_DST'), fareCents: 18_000 },
        { kind: 'UpsertService', serviceId: asServiceId('SVC_B_DH'), originId: asAirportId('APT_DST'), destinationId: asAirportId('APT_HB1'), fareCents: 18_000 },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'b1' },
          revision: {
            revisionId: asRevisionId('REV_B_W0'),
            effectiveFromMinute: 0,
            rotations: [
              {
                rotationId: asRotationId('ROT_B_CONN'),
                aircraft: { batchRef: 'b1' },
                departureMinuteOfWeek: partnerDep60, // 60m layover: valid ONLY for active partner!
                legs: [
                  { legId: 'L1', serviceId: asServiceId('SVC_B_HD'), dwellAfterArrivalMinutes: 60 },
                  { legId: 'L2', serviceId: asServiceId('SVC_B_DH'), dwellAfterArrivalMinutes: 60 },
                ],
              },
            ],
          },
        },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
      materializeOccurrences: true,
    });
    expect(schedB.ok).toBe(true);
    if (!schedB.ok) throw new Error(schedB.error.message);
    st = schedB.state;

    const schedC = applyCommandBatch({
      state: st,
      batch: makeBatch('b-net-c', AIRLINE_C, [
        { kind: 'BuyAircraft', ref: 'c1', typeId: asAircraftTypeId('AC_NB_150'), baseId: asAirportId('APT_HB1') },
        { kind: 'BuyAircraft', ref: 'c2', typeId: asAircraftTypeId('AC_NB_150'), baseId: asAirportId('APT_HB1') },
        { kind: 'UpsertService', serviceId: asServiceId('SVC_C_HF'), originId: asAirportId('APT_HB1'), destinationId: asAirportId('APT_FAR'), fareCents: 22_000 },
        { kind: 'UpsertService', serviceId: asServiceId('SVC_C_FH'), originId: asAirportId('APT_FAR'), destinationId: asAirportId('APT_HB1'), fareCents: 22_000 },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'c1' },
          revision: {
            revisionId: asRevisionId('REV_C1_W0'),
            effectiveFromMinute: 0,
            rotations: [
              {
                rotationId: asRotationId('ROT_C_60M'),
                aircraft: { batchRef: 'c1' },
                departureMinuteOfWeek: partnerDep60, // 60m layover: A-C is NOT a partner despite A-B & B-C!
                legs: [
                  { legId: 'L1', serviceId: asServiceId('SVC_C_HF'), dwellAfterArrivalMinutes: 60 },
                  { legId: 'L2', serviceId: asServiceId('SVC_C_FH'), dwellAfterArrivalMinutes: 60 },
                ],
              },
            ],
          },
        },
        {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'c2' },
          revision: {
            revisionId: asRevisionId('REV_C2_W0'),
            effectiveFromMinute: 0,
            rotations: [
              {
                rotationId: asRotationId('ROT_C_150M'),
                aircraft: { batchRef: 'c2' },
                departureMinuteOfWeek: indepDep150, // 150m layover: A-C connects ONLY as self-transfer!
                legs: [
                  { legId: 'L1', serviceId: asServiceId('SVC_C_HF'), dwellAfterArrivalMinutes: 60 },
                  { legId: 'L2', serviceId: asServiceId('SVC_C_FH'), dwellAfterArrivalMinutes: 60 },
                ],
              },
            ],
          },
        },
      ]),
      catalog,
      nextBoundaryMinute: asSimMinute(0),
      materializeOccurrences: true,
    });
    expect(schedC.ok).toBe(true);
    if (!schedC.ok) throw new Error(schedC.error.message);
    st = schedC.state;

    // Advance Week 0: books A->B partner itineraries (crossing into early Monday Week 1!) and A->C 150m self-transfers
    const w0 = advanceWeek({ state: st, catalog });
    expect(validateWorldStateInvariants({ state: w0.state, catalog }).ok).toBe(true);

    // Verify nontransitivity on Week 0 bookings:
    // - A -> DST bookings via B have connectionKinds === ['partner']
    // - A -> FAR bookings via C NEVER use the 60m flight and have connectionKinds === ['self-transfer']!
    const w0Bookings = Object.values(w0.state.bookings);
    const partnerBookings = w0Bookings.filter((b) =>
      b.itinerary.connectionKinds.includes('partner'),
    );
    expect(partnerBookings.length).toBeGreaterThan(0);

    const acBookings = w0Bookings.filter((b) =>
      b.itinerary.legOccurrenceIds.some(
        (occId) => w0.state.occurrences[occId]?.operatingAirlineId === AIRLINE_C,
      ) &&
      b.itinerary.legOccurrenceIds.some(
        (occId) => w0.state.occurrences[occId]?.operatingAirlineId === AIRLINE_A,
      ),
    );
    expect(acBookings.length).toBeGreaterThan(0);
    for (const acBkg of acBookings) {
      expect(acBkg.itinerary.connectionKinds).toEqual(['self-transfer']);
      for (const occId of acBkg.itinerary.legOccurrenceIds) {
        expect(w0.state.occurrences[occId]?.rotationId).not.toBe('ROT_C_60M');
      }
    }

    // Confirm at least one grandfathered A->B partner booking is still inTransit/booked across the Week-1 boundary!
    const grandfatheredPartnerBookings = partnerBookings.filter((b) => b.status !== 'completed');
    expect(grandfatheredPartnerBookings.length).toBeGreaterThan(0);
    const lockedRevBeforeEnd = new Map(
      grandfatheredPartnerBookings.map((b) => [b.id, [...b.legRevenueCents]]),
    );

    // 6. Unilateral EndPartnership by B at Week 1 boundary (10,080):
    //    - Grandfathered Week-0 partner bookings finish flying in Week 1 and settle their exact locked revenue splits!
    //    - New Week-1 bookings on the 60m A->B layover are NO LONGER eligible!
    const w1 = advanceWeek({
      state: w0.state,
      catalog,
      commandBatches: [
        makeBatch(
          'b-unilateral-end-ab',
          AIRLINE_B,
          [{ kind: 'EndPartnership', partnerAirlineId: AIRLINE_A }],
          w0.state.currentVersion,
        ),
      ],
    });
    expect(w1.batchOutcomes[0]?.ok).toBe(true);
    expect(validateWorldStateInvariants({ state: w1.state, catalog }).ok).toBe(true);

    // Every grandfathered partner booking completed in Week 1 with unchanged locked legRevenueCents!
    for (const gf of grandfatheredPartnerBookings) {
      const settledManifest = w1.state.bookings[gf.id];
      expect(settledManifest?.status).toBe('completed');
      expect(settledManifest?.legRevenueCents).toEqual(lockedRevBeforeEnd.get(gf.id));
    }

    // Zero new partner bookings were created in Week 1 booking epoch (10,080) after EndPartnership!
    const newW1PartnerBookings = Object.values(w1.state.bookings).filter(
      (b) =>
        b.id.startsWith(`bkg:e${String(MINUTES_PER_WEEK)}:`) &&
        b.itinerary.connectionKinds.includes('partner'),
    );
    expect(newW1PartnerBookings).toHaveLength(0);
  });

  it('conserves shared feeder-leg seats (zero oversell), settles exact cross-airline revenue splits down to 1 cent (including 0-fare distance fallback and self-transfer unit isolation), populates WeekReport transfer shares, and respects segment fare/transfer sensitivity & chunk-size replay determinism', () => {
    const bundle = buildM4TinyGraphCatalog();
    const catalog = createCatalogIndex(bundle);

    // 1. Direct revenue-proration edge cases:
    //    a) Odd-cent protected partner split + all-zero standalone fare distance fallback
    const zeroFareSplits = computeLockedItineraryLegRevenuesCents({
      totalFareCents: 10_001n,
      passengerCount: 3, // 30,003 cents total
      legs: [
        {
          occurrenceId: asOccurrenceId('occ:leg1'),
          standaloneFareCents: 0n,
          distanceMeters: asDistanceMeters(1_000_000),
        },
        {
          occurrenceId: asOccurrenceId('occ:leg2'),
          standaloneFareCents: 0n,
          distanceMeters: asDistanceMeters(2_000_000),
        },
      ],
      ticketUnits: [{ legCount: 2, unitFareCents: 10_001n }],
    });
    expect(zeroFareSplits).toEqual([10_001n, 20_002n]);
    expect((zeroFareSplits[0] ?? 0n) + (zeroFareSplits[1] ?? 0n)).toBe(30_003n);

    //    b) Discounted ThroughService ($300 on $200+$200 legs) + independent Self-Transfer onto Carrier C ($250):
    //       Carrier C MUST receive exact $250 * passengerCount without subsidizing Carrier A's through discount!
    const selfTransferUnitSplits = computeLockedItineraryLegRevenuesCents({
      totalFareCents: 55_000n,
      passengerCount: 7,
      legs: [
        {
          occurrenceId: asOccurrenceId('occ:a-leg1'),
          standaloneFareCents: 20_000n,
          distanceMeters: asDistanceMeters(900_000),
        },
        {
          occurrenceId: asOccurrenceId('occ:a-leg2'),
          standaloneFareCents: 20_000n,
          distanceMeters: asDistanceMeters(900_000),
        },
        {
          occurrenceId: asOccurrenceId('occ:c-indep'),
          standaloneFareCents: 25_000n,
          distanceMeters: asDistanceMeters(1_100_000),
        },
      ],
      ticketUnits: [
        { legCount: 2, unitFareCents: 30_000n },
        { legCount: 1, unitFareCents: 25_000n },
      ],
    });
    expect(selfTransferUnitSplits).toEqual([105_000n, 105_000n, 175_000n]); // 175,000 === 25,000 * 7!

    // 2. Shared 50-seat feeder bottleneck across local + through + partner + self-transfer cohorts
    const init = createInitialWorldState({
      worldId: WORLD_ID,
      ownerId: 'owner-1',
      name: 'M4-A Bottleneck & Settlement World',
      seed: 'm4a-bottleneck-settlement-seed',
      catalogId: bundle.catalogId,
      catalogVersion: bundle.version,
      airlines: [
        { id: AIRLINE_A, name: 'Feeder Alpha', isHuman: true, homeAirportId: asAirportId('APT_ORG') },
        { id: AIRLINE_B, name: 'Partner Bravo', isHuman: false, homeAirportId: asAirportId('APT_HB1') },
        { id: AIRLINE_C, name: 'Independent Charlie', isHuman: false, homeAirportId: asAirportId('APT_HB1') },
      ],
    }).state;

    // Form A-B bilateral partnership + build 50-seat regional feeder ORG <-> HB1->NTH (through)
    // feeding Partner B (HB1 <-> DST, 75m layover) and Independent C (HB1 <-> STH, 140m layover).
    const setupA1 = makeBatch('m4-bottleneck-offer', AIRLINE_A, [
      { kind: 'OfferPartnership', partnerAirlineId: AIRLINE_B },
      { kind: 'BuyAircraft', ref: 'rj1', typeId: asAircraftTypeId('AC_RJ_50'), baseId: asAirportId('APT_ORG') },
      { kind: 'UpsertService', serviceId: asServiceId('SVC_A_ORG_HB1'), originId: asAirportId('APT_ORG'), destinationId: asAirportId('APT_HB1'), fareCents: 13_333 },
      { kind: 'UpsertService', serviceId: asServiceId('SVC_A_HB1_NTH'), originId: asAirportId('APT_HB1'), destinationId: asAirportId('APT_NTH'), fareCents: 11_111 },
      { kind: 'UpsertService', serviceId: asServiceId('SVC_A_NTH_ORG'), originId: asAirportId('APT_NTH'), destinationId: asAirportId('APT_ORG'), fareCents: 14_000 },
      {
        kind: 'UpsertThroughService',
        throughServiceId: asThroughServiceId('TS_A_ORG_NTH'),
        legServiceIds: [asServiceId('SVC_A_ORG_HB1'), asServiceId('SVC_A_HB1_NTH')],
        fareCents: 21_777, // odd-cent through fare testing exact largest-remainder conservation
      },
      {
        kind: 'SetAircraftSchedule',
        aircraft: { batchRef: 'rj1' },
        revision: {
          revisionId: asRevisionId('REV_A_RJ1'),
          effectiveFromMinute: 0,
          rotations: [
            {
              rotationId: asRotationId('ROT_A_TUE'),
              aircraft: { batchRef: 'rj1' },
              departureMinuteOfWeek: 2_100,
              legs: [
                { legId: 'L1', serviceId: asServiceId('SVC_A_ORG_HB1'), dwellAfterArrivalMinutes: 60 },
                { legId: 'L2', serviceId: asServiceId('SVC_A_HB1_NTH'), dwellAfterArrivalMinutes: 60 },
                { legId: 'L3', serviceId: asServiceId('SVC_A_NTH_ORG'), dwellAfterArrivalMinutes: 60 },
              ],
            },
          ],
        },
      },
    ]);

    const preA = applyCommandBatch({
      state: init,
      batch: setupA1,
      catalog,
      nextBoundaryMinute: asSimMinute(0),
      materializeOccurrences: true,
    });
    expect(preA.ok).toBe(true);
    if (!preA.ok) throw new Error(preA.error.message);
    const feederOcc = Object.values(preA.state.occurrences).find(
      (o) => o.serviceId === 'SVC_A_ORG_HB1' && o.absoluteRotationStartWeek === 0,
    );
    if (!feederOcc) throw new Error('Expected feeder occurrence');
    const feederArr = Number(feederOcc.arrivalMinute);

    const setupB = makeBatch('m4-bottleneck-b', AIRLINE_B, [
      { kind: 'AcceptPartnership', offerId: asOfferId('OFFER_0001') },
      { kind: 'BuyAircraft', ref: 'nbB', typeId: asAircraftTypeId('AC_NB_150'), baseId: asAirportId('APT_HB1') },
      { kind: 'UpsertService', serviceId: asServiceId('SVC_B_HB1_DST'), originId: asAirportId('APT_HB1'), destinationId: asAirportId('APT_DST'), fareCents: 16_667 },
      { kind: 'UpsertService', serviceId: asServiceId('SVC_B_DST_HB1'), originId: asAirportId('APT_DST'), destinationId: asAirportId('APT_HB1'), fareCents: 16_667 },
      {
        kind: 'SetAircraftSchedule',
        aircraft: { batchRef: 'nbB' },
        revision: {
          revisionId: asRevisionId('REV_B_NB'),
          effectiveFromMinute: 0,
          rotations: [
            {
              rotationId: asRotationId('ROT_B_TUE'),
              aircraft: { batchRef: 'nbB' },
              departureMinuteOfWeek: feederArr + 75, // 75m protected partner layover
              legs: [
                { legId: 'L1', serviceId: asServiceId('SVC_B_HB1_DST'), dwellAfterArrivalMinutes: 60 },
                { legId: 'L2', serviceId: asServiceId('SVC_B_DST_HB1'), dwellAfterArrivalMinutes: 60 },
              ],
            },
          ],
        },
      },
    ]);

    const setupC = makeBatch('m4-bottleneck-c', AIRLINE_C, [
      { kind: 'BuyAircraft', ref: 'nbC', typeId: asAircraftTypeId('AC_NB_150'), baseId: asAirportId('APT_HB1') },
      { kind: 'UpsertService', serviceId: asServiceId('SVC_C_HB1_STH'), originId: asAirportId('APT_HB1'), destinationId: asAirportId('APT_STH'), fareCents: 12_500 },
      { kind: 'UpsertService', serviceId: asServiceId('SVC_C_STH_HB1'), originId: asAirportId('APT_STH'), destinationId: asAirportId('APT_HB1'), fareCents: 12_500 },
      {
        kind: 'SetAircraftSchedule',
        aircraft: { batchRef: 'nbC' },
        revision: {
          revisionId: asRevisionId('REV_C_NB'),
          effectiveFromMinute: 0,
          rotations: [
            {
              rotationId: asRotationId('ROT_C_TUE'),
              aircraft: { batchRef: 'nbC' },
              departureMinuteOfWeek: feederArr + 140, // 140m independent self-transfer layover
              legs: [
                { legId: 'L1', serviceId: asServiceId('SVC_C_HB1_STH'), dwellAfterArrivalMinutes: 60 },
                { legId: 'L2', serviceId: asServiceId('SVC_C_STH_HB1'), dwellAfterArrivalMinutes: 60 },
              ],
            },
          ],
        },
      },
    ]);

    const fullWeek = advanceWeek({
      state: init,
      catalog,
      commandBatches: [setupA1, setupB, setupC],
    });
    expect(fullWeek.batchOutcomes.every((o) => o.ok)).toBe(true);
    expect(validateWorldStateInvariants({ state: fullWeek.state, catalog }).ok).toBe(true);

    // Feeder 50-seat bottleneck saturated to exact 50 seats with ZERO oversell!
    const settledFeeder = fullWeek.state.occurrences[feederOcc.id];
    expect(settledFeeder?.capacity).toBe(50);
    expect(settledFeeder?.reservedSeats).toBe(50);

    // Verify exact revenue conservation across every carrier's ledger down to 1 cent!
    const expectedLedgerRevByCarrier = new Map<AirlineId, bigint>([
      [AIRLINE_A, 0n],
      [AIRLINE_B, 0n],
      [AIRLINE_C, 0n],
    ]);
    for (const bkg of Object.values(fullWeek.state.bookings)) {
      if (bkg.status !== 'completed') continue;
      let sumLegs = 0n;
      for (let i = 0; i < bkg.itinerary.legOccurrenceIds.length; i += 1) {
        const occId = bkg.itinerary.legOccurrenceIds[i];
        const share = bkg.legRevenueCents[i] ?? 0n;
        sumLegs += share;
        const occ = occId ? fullWeek.state.occurrences[occId] : undefined;
        if (occ) {
          expectedLedgerRevByCarrier.set(
            occ.operatingAirlineId,
            (expectedLedgerRevByCarrier.get(occ.operatingAirlineId) ?? 0n) + share,
          );
        }
      }
      expect(sumLegs).toBe(bkg.itinerary.totalFareCents * BigInt(bkg.passengerCount));
    }

    for (const aid of [AIRLINE_A, AIRLINE_B, AIRLINE_C]) {
      const air = fullWeek.state.airlines[aid];
      expect(air).toBeDefined();
      if (!air) continue;
      expect(verifyAccountingEquation(air.ledger)).toBe(true);
      expect(air.ledger.ticket_revenue).toBe(expectedLedgerRevByCarrier.get(aid));
    }

    // Verify WeekReport local + through + transfer passenger shares on marketing/nest owner AIRLINE_A
    const repA = fullWeek.weekReport?.airlines[AIRLINE_A];
    expect(repA).toBeDefined();
    if (!repA) throw new Error('Expected WeekReport for AIRLINE_A');
    expect(repA.transferPassengers).toBeGreaterThan(0n);
    expect(repA.transferPassengerShareBps).not.toBeNull();
    expect((repA.transferPassengerShareBps ?? 0) > 0).toBe(true);
    expect(repA.localPassengers + repA.throughPassengers + repA.transferPassengers).toBe(
      repA.completedOdTrips,
    );

    // Verify allowTransfers: false (M1 nonstop/through-only mode) vs default M4 1-transfer mode delta
    // and pin deterministic M4 connecting + partnership replay hash!
    const preAllSetup = applyCommandBatch({
      state: preA.state,
      batch: setupB,
      catalog,
      nextBoundaryMinute: asSimMinute(0),
      materializeOccurrences: true,
    });
    expect(preAllSetup.ok).toBe(true);
    if (!preAllSetup.ok) throw new Error(preAllSetup.error.message);
    const preAllSetupC = applyCommandBatch({
      state: preAllSetup.state,
      batch: setupC,
      catalog,
      nextBoundaryMinute: asSimMinute(0),
      materializeOccurrences: true,
    });
    expect(preAllSetupC.ok).toBe(true);
    if (!preAllSetupC.ok) throw new Error(preAllSetupC.error.message);

    const m1ModeEpoch = allocateBookingEpoch({
      state: preAllSetupC.state,
      catalog,
      bookingEpochMinute: asSimMinute(0),
      allowTransfers: false,
    });
    const m4ModeEpoch = allocateBookingEpoch({
      state: preAllSetupC.state,
      catalog,
      bookingEpochMinute: asSimMinute(0),
      allowTransfers: true,
    });
    const connectingPaxM1 = m1ModeEpoch.newBookings
      .filter((b) =>
        b.itinerary.connectionKinds.some(
          (ck) => ck === 'same-airline' || ck === 'partner' || ck === 'self-transfer',
        ),
      )
      .reduce((acc, b) => acc + b.passengerCount, 0);
    const connectingPaxM4 = m4ModeEpoch.newBookings
      .filter((b) =>
        b.itinerary.connectionKinds.some(
          (ck) => ck === 'same-airline' || ck === 'partner' || ck === 'self-transfer',
        ),
      )
      .reduce((acc, b) => acc + b.passengerCount, 0);
    expect(connectingPaxM1).toBe(0);
    expect(connectingPaxM4).toBeGreaterThan(0);
    expect(
      m4ModeEpoch.newBookings.some((b) =>
        b.itinerary.connectionKinds.includes('partner'),
      ),
    ).toBe(true);
    expect(m4ModeEpoch.summary.totals.unreachable < m1ModeEpoch.summary.totals.unreachable).toBe(
      true,
    );
    for (const epochSummary of [m1ModeEpoch.summary.totals, m4ModeEpoch.summary.totals]) {
      expect(
        epochSummary.initialOutside +
          epochSummary.unreachable +
          epochSummary.recaptureAbandonment +
          epochSummary.capacityUnserved +
          epochSummary.booked,
      ).toBe(epochSummary.potentialDemand);
    }

    // 3. Chunk-size (`maxEvents: 3`) replay determinism on the M4 connecting + partnership world!
    let chunked = init;
    let firstChunk = true;
    let guard = 0;
    while (guard < 500) {
      guard += 1;
      const step = advanceTo({
        state: chunked,
        catalog,
        targetMinute: asSimMinute(MINUTES_PER_WEEK),
        targetPhase: EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING,
        maxEvents: 3,
        ...(firstChunk ? { commandBatches: [setupA1, setupB, setupC] } : {}),
      });
      firstChunk = false;
      chunked = step.state;
      if (step.reachedTarget) break;
    }
    expect(computeWorldStateHash(chunked)).toBe(computeWorldStateHash(fullWeek.state));

    // 4. Segment fare & transfer sensitivity (Leisure vs Business vs Premium on Nonstop vs Protected Partner vs Self-Transfer)
    const directDist = catalog.getPairDistanceMeters(
      asAirportId('APT_ORG'),
      asAirportId('APT_DST'),
    );
    const gPartnerBiz = computeItineraryGeneralizedCost({
      segment: 'business',
      fareCents: 42_000n,
      directDistanceMeters: directDist,
      elapsedMinutes: 300,
      departureMinute: asSimMinute(600),
      arrivalMinute: asSimMinute(900),
      utcAnchorMinute: asSimMinute(600),
      originUtcOffsetMinutes: -480,
      destinationUtcOffsetMinutes: -360,
      stops: 1,
      selfTransfers: 0,
    });
    const gSelfBiz = computeItineraryGeneralizedCost({
      segment: 'business',
      fareCents: 22_000n, // $200 cheaper, but self-transfer (+eta_business = 1.20) outweighs 0.45 * $200 / $374!
      directDistanceMeters: directDist,
      elapsedMinutes: 300,
      departureMinute: asSimMinute(600),
      arrivalMinute: asSimMinute(900),
      utcAnchorMinute: asSimMinute(600),
      originUtcOffsetMinutes: -480,
      destinationUtcOffsetMinutes: -360,
      stops: 1,
      selfTransfers: 1,
    });
    const gPartnerLeisure = computeItineraryGeneralizedCost({
      segment: 'leisure',
      fareCents: 42_000n,
      directDistanceMeters: directDist,
      elapsedMinutes: 300,
      departureMinute: asSimMinute(600),
      arrivalMinute: asSimMinute(900),
      utcAnchorMinute: asSimMinute(600),
      originUtcOffsetMinutes: -480,
      destinationUtcOffsetMinutes: -360,
      stops: 1,
      selfTransfers: 0,
    });
    const gSelfLeisure = computeItineraryGeneralizedCost({
      segment: 'leisure',
      fareCents: 22_000n, // $200 cheaper (> 0.40 * $374 = $149.60) -> leisure prefers cheap self-transfer!
      directDistanceMeters: directDist,
      elapsedMinutes: 300,
      departureMinute: asSimMinute(600),
      arrivalMinute: asSimMinute(900),
      utcAnchorMinute: asSimMinute(600),
      originUtcOffsetMinutes: -480,
      destinationUtcOffsetMinutes: -360,
      stops: 1,
      selfTransfers: 1,
    });
    const gSelfPremium = computeItineraryGeneralizedCost({
      segment: 'premium',
      fareCents: 22_000n,
      directDistanceMeters: directDist,
      elapsedMinutes: 300,
      departureMinute: asSimMinute(600),
      arrivalMinute: asSimMinute(900),
      utcAnchorMinute: asSimMinute(600),
      originUtcOffsetMinutes: -480,
      destinationUtcOffsetMinutes: -360,
      stops: 1,
      selfTransfers: 1,
    });
    const gPartnerPremium = computeItineraryGeneralizedCost({
      segment: 'premium',
      fareCents: 42_000n,
      directDistanceMeters: directDist,
      elapsedMinutes: 300,
      departureMinute: asSimMinute(600),
      arrivalMinute: asSimMinute(900),
      utcAnchorMinute: asSimMinute(600),
      originUtcOffsetMinutes: -480,
      destinationUtcOffsetMinutes: -360,
      stops: 1,
      selfTransfers: 0,
    });

    // Business & Premium strongly prefer Protected Partner over cheap Self-Transfer, whereas Leisure prefers cheap Self-Transfer!
    expect(gPartnerBiz < gSelfBiz).toBe(true);
    expect(gPartnerPremium < gSelfPremium).toBe(true);
    expect(gSelfLeisure < gPartnerLeisure).toBe(true);

    // Monotonic fare sensitivity: raising fare strictly increases generalized cost across all segments
    const gHigherFare = computeItineraryGeneralizedCost({
      segment: 'leisure',
      fareCents: 48_000n,
      directDistanceMeters: directDist,
      elapsedMinutes: 300,
      departureMinute: asSimMinute(600),
      arrivalMinute: asSimMinute(900),
      utcAnchorMinute: asSimMinute(600),
      originUtcOffsetMinutes: -480,
      destinationUtcOffsetMinutes: -360,
      stops: 1,
      selfTransfers: 0,
    });
    expect(gHigherFare > gPartnerLeisure).toBe(true);
  });
});
