import {
  MINUTES_PER_WEEK,
  compareCodepoint,
  divRoundHalfAwayFromZero,
  floorMod,
  mulDivRoundHalfAwayFromZero,
  resolveEffectiveLegSeatCapacity,
  type AirlineId,
  type AirportId,
  type SimMinute,
} from '@airline-tycoon/shared';
import {
  DEFAULT_ECONOMIC_CONFIG,
  MAX_THROUGH_DETOUR_DENOMINATOR,
  MAX_THROUGH_DETOUR_NUMERATOR,
  MAX_THROUGH_ELAPSED_MINUTES,
  computeLegBlockMinutes,
  getOrderedAircraftRevisions,
  getStaticCatalogOdDemandTable,
  resolveAirportTransferWindows,
  type CatalogIndex,
  type WorldState,
} from '@airline-tycoon/simulation';

interface PublicWeeklyLeg {
  readonly airlineId: AirlineId;
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly depModWeek: number;
  readonly arrModWeek: number;
  readonly blockMinutes: number;
  readonly fareCents: bigint;
  readonly capacity: number;
  readonly distanceMeters: number;
}

export interface BilateralPartnershipSynergyReport {
  readonly actorAirlineId: AirlineId;
  readonly partnerAirlineId: AirlineId;
  readonly sharedJunctionCount: number;
  readonly complementaryOdPairCount: number;
  readonly newlyUnlockedOdCount: number;
  readonly upgradedSelfTransferOdCount: number;
  readonly overlappingNonstopOdCount: number;
  /** Estimated incremental weekly connecting passengers gained by actorAirlineId. */
  readonly actorIncrementalWeeklyPax: bigint;
  /** Estimated incremental weekly connecting revenue (prorated) gained by actorAirlineId in cents. */
  readonly actorIncrementalWeeklyRevenueCents: bigint;
  /** Estimated incremental weekly net profit delta (after pax service & overlap cannibalization) for actorAirlineId. */
  readonly actorNetWeeklyProfitDeltaCents: bigint;
  /** Estimated incremental weekly connecting passengers gained by partnerAirlineId. */
  readonly partnerIncrementalWeeklyPax: bigint;
  /** Estimated incremental weekly connecting revenue (prorated) gained by partnerAirlineId in cents. */
  readonly partnerIncrementalWeeklyRevenueCents: bigint;
  /** Estimated incremental weekly net profit delta for partnerAirlineId (public-schedule symmetric estimate). */
  readonly partnerNetWeeklyProfitDeltaCents: bigint;
  /** True strictly when BOTH airlines gain positive net weekly profit and meaningful connecting feed. */
  readonly mutuallyBeneficial: boolean;
}

/** Minimum incremental weekly connecting passengers per carrier to consider a bilateral partnership mutually worthwhile. */
export const MIN_PARTNER_MUTUAL_WEEKLY_PAX = 12n;

interface CarrierPublicWeeklyLegsData {
  readonly legs: readonly PublicWeeklyLeg[];
  readonly nonstopOds: ReadonlySet<string>;
}

const EMPTY_CARRIER_PUBLIC_LEGS: CarrierPublicWeeklyLegsData = {
  legs: [],
  nonstopOds: new Set<string>(),
};

const carrierPublicWeeklyLegsCache = new WeakMap<
  WorldState,
  Map<string, ReadonlyMap<AirlineId, CarrierPublicWeeklyLegsData>>
>();

function extractCarrierPublicWeeklyLegs(
  state: WorldState,
  airlineId: AirlineId,
  catalog: CatalogIndex,
): CarrierPublicWeeklyLegsData {
  let byCatalog = carrierPublicWeeklyLegsCache.get(state);
  let byAirline = byCatalog?.get(catalog.cacheKey);

  if (!byAirline) {
    const legsMap = new Map<AirlineId, PublicWeeklyLeg[]>();
    const odsMap = new Map<AirlineId, Set<string>>();

    for (const acId of Object.keys(state.fleet).sort(compareCodepoint)) {
      const ac = state.fleet[acId];
      if (!ac || ac.lifecycle === 'sold') {
        continue;
      }
      const acType = catalog.aircraftTypes.get(ac.typeId);
      if (!acType) continue;

      const orderedRevs = getOrderedAircraftRevisions(state.schedules[acId]);
      const rev = orderedRevs[orderedRevs.length - 1];
      if (!rev || rev.rotations.length === 0) continue;

      let carrierLegs = legsMap.get(ac.ownerAirlineId);
      let carrierOds = odsMap.get(ac.ownerAirlineId);
      if (!carrierLegs || !carrierOds) {
        carrierLegs = [];
        carrierOds = new Set<string>();
        legsMap.set(ac.ownerAirlineId, carrierLegs);
        odsMap.set(ac.ownerAirlineId, carrierOds);
      }

      for (const rot of rev.rotations) {
        let cursor = rot.departureMinuteOfWeek;
        for (const leg of rot.legs) {
          const svc = state.services[leg.serviceId];
          if (!svc || svc.lifecycle === 'discontinued') {
            cursor += leg.dwellAfterArrivalMinutes;
            continue;
          }
          const dist = catalog.getPairDistanceMeters(svc.originId, svc.destinationId);
          const block = computeLegBlockMinutes(dist, acType.cruiseKmh);
          const depMod = floorMod(cursor, MINUTES_PER_WEEK);
          const arrMod = floorMod(cursor + block, MINUTES_PER_WEEK);
          carrierLegs.push({
            airlineId: ac.ownerAirlineId,
            originId: svc.originId,
            destinationId: svc.destinationId,
            depModWeek: depMod,
            arrModWeek: arrMod,
            blockMinutes: block,
            fareCents: svc.fareCents,
            capacity: resolveEffectiveLegSeatCapacity(
              acType,
              ac.cabinConfig,
              svc.maxBoardedPassengers,
            ),
            distanceMeters: Number(dist),
          });
          carrierOds.add(`${svc.originId}:${svc.destinationId}`);
          cursor += block + leg.dwellAfterArrivalMinutes;
        }
      }
    }

    const built = new Map<AirlineId, CarrierPublicWeeklyLegsData>();
    for (const [aid, legs] of legsMap.entries()) {
      built.set(aid, {
        legs,
        nonstopOds: odsMap.get(aid) ?? EMPTY_CARRIER_PUBLIC_LEGS.nonstopOds,
      });
    }
    if (!byCatalog) {
      byCatalog = new Map<string, ReadonlyMap<AirlineId, CarrierPublicWeeklyLegsData>>();
      carrierPublicWeeklyLegsCache.set(state, byCatalog);
    }
    byCatalog.set(catalog.cacheKey, built);
    byAirline = built;
  }

  return byAirline.get(airlineId) ?? EMPTY_CARRIER_PUBLIC_LEGS;
}

function circularForwardGap(arrModWeek: number, depModWeek: number): number {
  const diff = depModWeek - arrModWeek;
  return diff >= 0 ? diff : diff + MINUTES_PER_WEEK;
}

/**
 * Pure, deterministic, fixed-point estimator of **mutual bilateral partnership synergy** between
 * `actorAirlineId` and `partnerAirlineId` using ONLY public-barrier-safe schedules and the static
 * catalog OD demand table:
 *
 * - Strictly bilateral & nontransitive (never walks transitive A-B-C partner chains).
 * - Evaluates BOTH directions (`actor -> partner` and `partner -> actor`) across shared junction airports.
 * - Counts both newly unlocked `[minProtected, minSelf)` layovers (impossible as self-transfer) and
 *   upgraded `[minSelf, maxProtected]` layovers (eliminating `+eta_s` self-transfer penalty).
 * - Applies a conservative overlap/cannibalization penalty when both carriers already compete nonstop
 *   on identical OD markets so AI refuses one-sided cannibalization and avoids zero-synergy spam.
 */
export function evaluateBilateralPartnershipSynergy(params: {
  readonly state: WorldState;
  readonly catalog: CatalogIndex;
  readonly actorAirlineId: AirlineId;
  readonly partnerAirlineId: AirlineId;
  readonly atMinute: SimMinute;
  readonly passengerServiceCents?: bigint;
}): BilateralPartnershipSynergyReport {
  const { state, catalog, actorAirlineId, partnerAirlineId } = params;
  const paxServiceCents =
    params.passengerServiceCents ?? DEFAULT_ECONOMIC_CONFIG.passengerServiceCents;

  if (actorAirlineId === partnerAirlineId) {
    return {
      actorAirlineId,
      partnerAirlineId,
      sharedJunctionCount: 0,
      complementaryOdPairCount: 0,
      newlyUnlockedOdCount: 0,
      upgradedSelfTransferOdCount: 0,
      overlappingNonstopOdCount: 0,
      actorIncrementalWeeklyPax: 0n,
      actorIncrementalWeeklyRevenueCents: 0n,
      actorNetWeeklyProfitDeltaCents: 0n,
      partnerIncrementalWeeklyPax: 0n,
      partnerIncrementalWeeklyRevenueCents: 0n,
      partnerNetWeeklyProfitDeltaCents: 0n,
      mutuallyBeneficial: false,
    };
  }

  const actorData = extractCarrierPublicWeeklyLegs(state, actorAirlineId, catalog);
  const partnerData = extractCarrierPublicWeeklyLegs(state, partnerAirlineId, catalog);

  if (actorData.legs.length === 0 || partnerData.legs.length === 0) {
    return {
      actorAirlineId,
      partnerAirlineId,
      sharedJunctionCount: 0,
      complementaryOdPairCount: 0,
      newlyUnlockedOdCount: 0,
      upgradedSelfTransferOdCount: 0,
      overlappingNonstopOdCount: 0,
      actorIncrementalWeeklyPax: 0n,
      actorIncrementalWeeklyRevenueCents: 0n,
      actorNetWeeklyProfitDeltaCents: 0n,
      partnerIncrementalWeeklyPax: 0n,
      partnerIncrementalWeeklyRevenueCents: 0n,
      partnerNetWeeklyProfitDeltaCents: 0n,
      mutuallyBeneficial: false,
    };
  }

  const staticDemand = getStaticCatalogOdDemandTable(catalog, state.rulesVersion);

  // Index legs by airport for O(hubs * inbound * outbound) matching.
  const indexByDest = (legs: readonly PublicWeeklyLeg[]): Map<AirportId, PublicWeeklyLeg[]> => {
    const map = new Map<AirportId, PublicWeeklyLeg[]>();
    for (const l of legs) {
      const list = map.get(l.destinationId) ?? [];
      list.push(l);
      map.set(l.destinationId, list);
    }
    return map;
  };
  const indexByOrig = (legs: readonly PublicWeeklyLeg[]): Map<AirportId, PublicWeeklyLeg[]> => {
    const map = new Map<AirportId, PublicWeeklyLeg[]>();
    for (const l of legs) {
      const list = map.get(l.originId) ?? [];
      list.push(l);
      map.set(l.originId, list);
    }
    return map;
  };

  const actorIn = indexByDest(actorData.legs);
  const actorOut = indexByOrig(actorData.legs);
  const partnerIn = indexByDest(partnerData.legs);
  const partnerOut = indexByOrig(partnerData.legs);

  const sharedJunctions = new Set<AirportId>();
  const unlockedOds = new Set<string>();
  const upgradedOds = new Set<string>();
  const complementaryOds = new Set<string>();

  // Track best connecting opportunity per directed OD pair & direction to avoid double-counting weekly OD demand.
  interface OdConnectionAcc {
    unlockedConnCount: number;
    upgradedConnCount: number;
    totalBottleneckSeats: number;
    actorShareRevPerPaxSum: bigint;
    partnerShareRevPerPaxSum: bigint;
    sampleCount: number;
  }
  const odMap = new Map<string, OdConnectionAcc>();

  const scanDirection = (
    inboundMap: Map<AirportId, PublicWeeklyLeg[]>,
    outboundMap: Map<AirportId, PublicWeeklyLeg[]>,
    firstIsActor: boolean,
  ): void => {
    for (const [hubId, inLegs] of inboundMap.entries()) {
      const outLegs = outboundMap.get(hubId);
      const hubAirport = catalog.airports.get(hubId);
      if (!outLegs || outLegs.length === 0 || !hubAirport) continue;

      const windows = resolveAirportTransferWindows(hubAirport);

      for (const l1 of inLegs) {
        for (const l2 of outLegs) {
          if (l1.originId === l2.destinationId) continue;

          const layover = circularForwardGap(l1.arrModWeek, l2.depModWeek);
          if (layover < windows.minProtectedMinutes || layover > windows.maxProtectedMinutes) {
            continue;
          }

          const elapsed = l1.blockMinutes + layover + l2.blockMinutes;
          if (elapsed > MAX_THROUGH_ELAPSED_MINUTES) continue;

          const directDist = Number(catalog.getPairDistanceMeters(l1.originId, l2.destinationId));
          if (directDist <= 0) continue;
          const flownDist = l1.distanceMeters + l2.distanceMeters;
          if (
            BigInt(flownDist) * MAX_THROUGH_DETOUR_DENOMINATOR >
            BigInt(directDist) * MAX_THROUGH_DETOUR_NUMERATOR
          ) {
            continue;
          }

          sharedJunctions.add(hubId);
          const odKey = `${l1.originId}:${l2.destinationId}`;
          complementaryOds.add(odKey);

          const isNewlyUnlocked = layover < windows.minSelfMinutes;
          if (isNewlyUnlocked) {
            unlockedOds.add(odKey);
          } else {
            upgradedOds.add(odKey);
          }

          const bottleneck = Math.min(l1.capacity, l2.capacity);
          const actorFare = firstIsActor ? l1.fareCents : l2.fareCents;
          const partnerFare = firstIsActor ? l2.fareCents : l1.fareCents;

          let acc = odMap.get(odKey);
          if (!acc) {
            acc = {
              unlockedConnCount: 0,
              upgradedConnCount: 0,
              totalBottleneckSeats: 0,
              actorShareRevPerPaxSum: 0n,
              partnerShareRevPerPaxSum: 0n,
              sampleCount: 0,
            };
            odMap.set(odKey, acc);
          }
          if (isNewlyUnlocked) {
            acc.unlockedConnCount += 1;
          } else {
            acc.upgradedConnCount += 1;
          }
          acc.totalBottleneckSeats += bottleneck;
          acc.actorShareRevPerPaxSum += actorFare;
          acc.partnerShareRevPerPaxSum += partnerFare;
          acc.sampleCount += 1;
        }
      }
    }
  };

  scanDirection(actorIn, partnerOut, true);
  scanDirection(partnerIn, actorOut, false);

  let overlappingNonstopOdCount = 0;
  for (const odKey of actorData.nonstopOds) {
    if (partnerData.nonstopOds.has(odKey)) {
      overlappingNonstopOdCount += 1;
    }
  }

  let actorIncrementalWeeklyPax = 0n;
  let actorIncrementalWeeklyRevenueCents = 0n;
  let actorCannibalizationPenaltyCents = 0n;

  let partnerIncrementalWeeklyPax = 0n;
  let partnerIncrementalWeeklyRevenueCents = 0n;
  let partnerCannibalizationPenaltyCents = 0n;

  for (const odKey of [...odMap.keys()].sort(compareCodepoint)) {
    const acc = odMap.get(odKey);
    if (!acc || acc.sampleCount === 0) continue;
    const [orig, dest] = odKey.split(':');
    if (!orig || !dest) continue;

    const baseDemand = staticDemand.getPairBaseDemand(orig as AirportId, dest as AirportId);
    const weeklyPot = baseDemand?.weeklyPotentialDemand ?? 0n;
    if (weeklyPot <= 0n) continue;

    // Conservative incremental connecting capture:
    // - Newly unlocked [45, 120) connections capture ~18% of weekly potential OD demand (scaled by frequency).
    // - Upgraded [120, 360] connections add ~10% incremental share over self-transfer (removing +eta_s).
    const freqFactorBps = BigInt(Math.min(10_000, (acc.unlockedConnCount + acc.upgradedConnCount) * 1_500));
    const baseCaptureBps = acc.unlockedConnCount > 0 ? 1_800n : 1_000n;
    const effectiveCaptureBps = divRoundHalfAwayFromZero(baseCaptureBps * freqFactorBps, 10_000n);
    const rawEstPax = mulDivRoundHalfAwayFromZero(weeklyPot, effectiveCaptureBps, 10_000n);
    // Cap estimated connecting load at 35% of available weekly bottleneck capacity (preserving local seat room).
    const capLimit = BigInt(Math.max(1, Math.floor(acc.totalBottleneckSeats * 0.35)));
    const estPax = rawEstPax < capLimit ? rawEstPax : capLimit;
    if (estPax <= 0n) continue;

    const avgActorFare = divRoundHalfAwayFromZero(
      acc.actorShareRevPerPaxSum,
      BigInt(acc.sampleCount),
    );
    const avgPartnerFare = divRoundHalfAwayFromZero(
      acc.partnerShareRevPerPaxSum,
      BigInt(acc.sampleCount),
    );

    const actorServesDirect = actorData.nonstopOds.has(odKey);
    const partnerServesDirect = partnerData.nonstopOds.has(odKey);

    if (actorServesDirect) {
      // If actor already flies O->D nonstop, partnering on O->X->D partially cannibalizes own direct yield.
      actorCannibalizationPenaltyCents += mulDivRoundHalfAwayFromZero(
        estPax * avgActorFare,
        3_500n,
        10_000n,
      );
    } else {
      actorIncrementalWeeklyPax += estPax;
      actorIncrementalWeeklyRevenueCents += estPax * avgActorFare;
    }

    if (partnerServesDirect) {
      partnerCannibalizationPenaltyCents += mulDivRoundHalfAwayFromZero(
        estPax * avgPartnerFare,
        3_500n,
        10_000n,
      );
    } else {
      partnerIncrementalWeeklyPax += estPax;
      partnerIncrementalWeeklyRevenueCents += estPax * avgPartnerFare;
    }
  }

  // Direct nonstop network overlap penalty: carriers flying the exact same routes are direct rivals, not feed partners.
  const overlapPenaltyPerRouteCents = 1_500_000n;
  const overlapPenalty = BigInt(overlappingNonstopOdCount) * overlapPenaltyPerRouteCents;

  const actorNetWeeklyProfitDeltaCents =
    actorIncrementalWeeklyRevenueCents -
    actorIncrementalWeeklyPax * paxServiceCents -
    actorCannibalizationPenaltyCents -
    overlapPenalty;

  const partnerNetWeeklyProfitDeltaCents =
    partnerIncrementalWeeklyRevenueCents -
    partnerIncrementalWeeklyPax * paxServiceCents -
    partnerCannibalizationPenaltyCents -
    overlapPenalty;

  const mutuallyBeneficial =
    actorNetWeeklyProfitDeltaCents > 0n &&
    partnerNetWeeklyProfitDeltaCents > 0n &&
    actorIncrementalWeeklyPax >= MIN_PARTNER_MUTUAL_WEEKLY_PAX &&
    partnerIncrementalWeeklyPax >= MIN_PARTNER_MUTUAL_WEEKLY_PAX;

  return {
    actorAirlineId,
    partnerAirlineId,
    sharedJunctionCount: sharedJunctions.size,
    complementaryOdPairCount: complementaryOds.size,
    newlyUnlockedOdCount: unlockedOds.size,
    upgradedSelfTransferOdCount: upgradedOds.size,
    overlappingNonstopOdCount,
    actorIncrementalWeeklyPax,
    actorIncrementalWeeklyRevenueCents,
    actorNetWeeklyProfitDeltaCents,
    partnerIncrementalWeeklyPax,
    partnerIncrementalWeeklyRevenueCents,
    partnerNetWeeklyProfitDeltaCents,
    mutuallyBeneficial,
  };
}
