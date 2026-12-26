import {
  AIRLINE_POLICY_COOLDOWN_MINUTES,
  CABIN_CLASS4_ORDER,
  SALARY_TIER_SUMMARY_SPECS,
  SEAT_CLASS_ORDER,
  SEAT_CLASS_SPECS,
  canAircraftSupportSeatClass,
  compareCodepoint,
  computeAllowedFlightEnvelope,
  computeCabinReferenceFares,
  computeCabinRefitCostCents,
  computeConfiguredCabinStats,
  computeEffectiveTargetProficiencyBps,
  computeMaxRepeatsPerDay,
  computeMaxSeatsAbreastForClass,
  divRoundHalfAwayFromZero,
  evaluateMarginalAircraftCommonalityImpact,
  getDefaultAircraftCabinConfig,
  hasRealAircraftPhysics,
  isAircraftHighPlateauUncertifiedForAirport,
  isHighPlateauAirport,
  resolveAircraftCabinConfig,
  resolveAircraftCommonality,
  resolveCabinClass4ComfortBps,
  resolveCabinClass4SeatCounts,
  resolvePrimaryFareFromCabinFares,
  shouldEmitCabinReconfiguration,
  type AircraftCabinConfig,
  type AircraftTypeFixture,
  type AirlineId,
  type AirlinePolicyState,
  type AirportFixture,
  type AirportId,
  type CabinClass4,
  type CabinFaresCents,
  type CabinLayoutSection,
  type RealPhysicsAircraftType,
  type SeatClassId,
  type ServiceId,
  type SimMinute,
} from '@airline-tycoon/shared';
import {
  DEFAULT_ECONOMIC_CONFIG,
  MAX_THROUGH_DETOUR_DENOMINATOR,
  MAX_THROUGH_DETOUR_NUMERATOR,
  SEGMENT_COEFFICIENTS,
  computeAirlineFleetCommonality,
  computeCabinUtilityCostAdjustment,
  computeDeliveryDilutedProficiencyBps,
  computeLegBlockMinutes,
  computeLegBrandEquivalentFareDeltaCents,
  computeLegHardwareAndSoftProductScoreBps,
  computeLegOperatingCost,
  computePerPaxHandlingAndCateringCents,
  computePerPaxNetAncillaryCents,
  computeReferenceFareCents,
  computeWeeklyDepreciationCents,
  getEffectiveAirlinePolicy,
  getEffectivePremiumnessReputationBps,
  getEffectiveSatisfactionReputationBps,
  getEffectiveStaffProficiencyBps,
  getOrderedAircraftRevisions,
  getStaticCatalogOdDemandTable,
  validateAirportAircraftCompatibility,
  validatePhysicalLegFeasibility,
  type AircraftState,
  type CatalogIndex,
  type WorldState,
} from '@airline-tycoon/simulation';
import { getAiCandidateAircraftShortlist } from './generator.js';

export interface RankedCorridorDestination {
  readonly airportId: AirportId;
  readonly distanceMeters: number;
  readonly biDirectionalPotentialDemand: bigint;
  readonly underservedDemand: bigint;
  readonly destinationIncomeBps: number;
  readonly destinationTourismBps: number;
  readonly isHighPlateau: boolean;
  readonly haulBucket: 'short' | 'medium' | 'long';
}

export interface RankedThreeStopCorridor {
  readonly midAirportId: AirportId;
  readonly endAirportId: AirportId;
  readonly distBaseMidMeters: number;
  readonly distMidEndMeters: number;
  readonly distBaseEndDirectMeters: number;
  readonly combinedUnderservedDemand: bigint;
  readonly directEndUnderservedDemand: bigint;
  readonly isHighPlateau: boolean;
}

export interface BaseMarketProfile {
  readonly baseId: AirportId;
  readonly isHighPlateauBase: boolean;
  readonly baseLongestRunwayMeters: number;
  readonly baseIncomeBps: number;
  readonly baseTourismBps: number;
  readonly weightedAvgDistanceMeters: number;
  readonly weightedDestIncomeBps: number;
  readonly weightedDestTourismBps: number;
  readonly shortHaulDemandShareBps: number;
  readonly mediumHaulDemandShareBps: number;
  readonly longHaulDemandShareBps: number;
  readonly rankedDestinations: readonly RankedCorridorDestination[];
  readonly rankedThreeStopCorridors: readonly RankedThreeStopCorridor[];
}

export type CabinPresetKind =
  | 'factory_default'
  | 'high_density_slimline'
  | 'all_standard_economy'
  | 'regional_two_class'
  | 'trunk_three_class_lie_flat'
  | 'flagship_four_class';

export interface CandidateCabinPreset {
  readonly kind: CabinPresetKind;
  readonly cabinConfig: AircraftCabinConfig;
  readonly totalSeats: number;
}

export interface ExistingFleetCostBase {
  readonly activeAircraftTypes: readonly AircraftTypeFixture[];
  readonly activeFamilies: ReadonlySet<string>;
  readonly activeCockpitGroups: ReadonlySet<string>;
  readonly weeklyBaseMaintCents: bigint;
  readonly weeklyBaseCrewCents: bigint;
  readonly weeklyBlockMinutes: number;
  readonly shortBlockMinutes: number;
  readonly mediumBlockMinutes: number;
  readonly longBlockMinutes: number;
  readonly totalSeats: number;
  readonly slimlineSeats: number;
  readonly premiumCabinSeats: number;
}

function ceilToFive(minutes: number): number {
  const m = Math.max(5, Math.trunc(minutes));
  const rem = m % 5;
  return rem === 0 ? m : m + (5 - rem);
}

/**
 * Computes an airline's active fleet `(M, F, C)` sets, weekly base maintenance/crew block-hour
 * exposure (at `1.00x` before commonality & salary multipliers), and scheduled haul/cabin mix
 * strictly from `sandboxState` (`own` private/public schedules).
 */
export function computeExistingFleetCostBase(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
  readonly catalog: CatalogIndex;
}): ExistingFleetCostBase {
  const { state, airlineId, catalog } = params;
  const activeAircraftTypes: AircraftTypeFixture[] = [];
  const activeFamilies = new Set<string>();
  const activeCockpitGroups = new Set<string>();

  let weeklyBaseMaintCents = 0n;
  let weeklyBaseCrewCents = 0n;
  let weeklyBlockMinutes = 0;
  let shortBlockMinutes = 0;
  let mediumBlockMinutes = 0;
  let longBlockMinutes = 0;
  let totalSeats = 0;
  let slimlineSeats = 0;
  let premiumCabinSeats = 0;

  for (const acId of Object.keys(state.fleet).sort(compareCodepoint)) {
    const ac = state.fleet[acId];
    if (!ac || ac.ownerAirlineId !== airlineId || ac.lifecycle === 'sold') {
      continue;
    }
    const acType = catalog.aircraftTypes.get(ac.typeId);
    if (!acType) continue;

    activeAircraftTypes.push(acType);
    const comm = resolveAircraftCommonality(acType);
    activeFamilies.add(comm.maintenanceFamily);
    activeCockpitGroups.add(comm.cockpitGroup);

    const effectiveCabin =
      ac.pendingTransition?.action.kind === 'reconfigure_cabin'
        ? ac.pendingTransition.action.cabinConfig
        : ac.cabinConfig;
    if (hasRealAircraftPhysics(acType)) {
      const resolved = resolveAircraftCabinConfig(acType, effectiveCabin);
      for (const sec of resolved.sections) {
        totalSeats += sec.seats;
        if (sec.seatClassId === 'slimline_economy') {
          slimlineSeats += sec.seats;
        } else if (sec.seatClassId !== 'standard_economy') {
          premiumCabinSeats += sec.seats;
        }
      }
    } else {
      totalSeats += acType.economySeats;
    }

    const revs = getOrderedAircraftRevisions(state.schedules[ac.id]);
    const finalRev =
      ac.pendingTransition?.action.kind === 'set_schedule'
        ? { rotations: ac.pendingTransition.action.rotations }
        : revs[revs.length - 1];
    if (!finalRev) continue;

    for (const rot of finalRev.rotations) {
      for (const leg of rot.legs) {
        const svc = state.services[leg.serviceId];
        if (!svc || svc.lifecycle === 'discontinued') continue;
        const dist = catalog.getPairDistanceMeters(svc.originId, svc.destinationId);
        const minBlock = computeLegBlockMinutes(dist, acType.cruiseKmh);
        const block = minBlock + (leg.extraFlightMinutes ?? 0);
        weeklyBlockMinutes += block;
        if (block <= 120) shortBlockMinutes += block;
        else if (block <= 300) mediumBlockMinutes += block;
        else longBlockMinutes += block;

        weeklyBaseMaintCents += divRoundHalfAwayFromZero(
          BigInt(acType.maintenanceCentsPerBlockHour) * BigInt(block),
          60n,
        );
        weeklyBaseCrewCents += divRoundHalfAwayFromZero(
          BigInt(acType.crewCentsPerBlockHour) * BigInt(block),
          60n,
        );
      }
    }
  }

  return {
    activeAircraftTypes,
    activeFamilies,
    activeCockpitGroups,
    weeklyBaseMaintCents,
    weeklyBaseCrewCents,
    weeklyBlockMinutes,
    shortBlockMinutes,
    mediumBlockMinutes,
    longBlockMinutes,
    totalSeats,
    slimlineSeats,
    premiumCabinSeats,
  };
}

/**
 * Fast `O(A)` flat `Int32Array` row scan building the local OD market structure for `baseId`:
 * - Zero string allocations across zero-demand pairs (reads `weeklyDemandMatrix` directly).
 * - Quantifies short/medium/long-haul demand shares, destination income/tourism profile,
 *   and top underserved `2`-stop and `3`-stop symmetric corridors.
 */
interface PrecomputedBaseNeighbor {
  readonly airportId: AirportId;
  readonly dIdx: number;
  readonly distanceMeters: number;
  readonly outPot: bigint;
  readonly backPot: bigint;
  readonly biPot: bigint;
  readonly refFareCents: bigint;
  readonly destinationIncomeBps: number;
  readonly destinationTourismBps: number;
  readonly isHighPlateau: boolean;
  readonly haulBucket: 'short' | 'medium' | 'long';
}

interface PrecomputedBaseStaticRow {
  readonly totalBiPotential: bigint;
  readonly shortDemand: bigint;
  readonly mediumDemand: bigint;
  readonly longDemand: bigint;
  readonly weightedDistNum: bigint;
  readonly weightedIncomeNum: bigint;
  readonly weightedTourismNum: bigint;
  readonly shortlistedNeighbors: readonly PrecomputedBaseNeighbor[];
}

const MAX_CACHED_CATALOG_BASE_ROW_KEYS = 8;
const baseStaticRowCacheByKey = new Map<string, Map<number, PrecomputedBaseStaticRow>>();

function getOrBuildPrecomputedBaseStaticRow(
  catalog: CatalogIndex,
  rulesVersion: string,
  baseIdx: number,
): PrecomputedBaseStaticRow {
  const combinedKey = `${catalog.cacheKey}::${rulesVersion}`;
  let byBase = baseStaticRowCacheByKey.get(combinedKey);
  const hit = byBase?.get(baseIdx);
  if (hit) {
    return hit;
  }

  const staticDemand = getStaticCatalogOdDemandTable(catalog, rulesVersion);
  const weeklyMatrix = staticDemand.weeklyDemandMatrix;
  const distMatrix = catalog.distanceMatrix;
  const A = catalog.airportCount;
  const sortedAirports = catalog.sortedAirports;
  const rowBase = baseIdx * A;

  let totalBiPotential = 0n;
  let shortDemand = 0n;
  let mediumDemand = 0n;
  let longDemand = 0n;
  let weightedDistNum = 0n;
  let weightedIncomeNum = 0n;
  let weightedTourismNum = 0n;

  const makeNeighbor = (
    apt: AirportFixture,
    dIdx: number,
    distMeters: number,
    outPot: bigint,
    backPot: bigint,
    biPot: bigint,
    refFareCents: bigint,
    haulBucket: 'short' | 'medium' | 'long',
  ): PrecomputedBaseNeighbor => ({
    airportId: apt.id,
    dIdx,
    distanceMeters: distMeters,
    outPot,
    backPot,
    biPot,
    refFareCents,
    destinationIncomeBps: apt.incomeIndexBps,
    destinationTourismBps: apt.tourismIndexBps,
    isHighPlateau: isHighPlateauAirport(apt),
    haulBucket,
  });

  let shortlistedNeighbors: readonly PrecomputedBaseNeighbor[];

  if (A <= 250) {
    // Keep 100% of operational neighbors on MVP-100 / M0 so small-catalog behavior stays bit-identical.
    const allNeighbors: PrecomputedBaseNeighbor[] = [];
    for (let dIdx = 0; dIdx < A; dIdx += 1) {
      if (dIdx === baseIdx) continue;
      const apt = sortedAirports[dIdx];
      if (
        !apt ||
        apt.runwayCount <= 0 ||
        apt.movementsPerHour <= 0 ||
        apt.movementsPer15Minutes <= 0
      ) {
        continue;
      }
      const rawOut = weeklyMatrix[rowBase + dIdx] ?? 0;
      const rawBack = weeklyMatrix[dIdx * A + baseIdx] ?? 0;
      if (rawOut === 0 && rawBack === 0) continue;
      const outPot =
        rawOut >= 0 ? BigInt(rawOut) : staticDemand.getPairDemandByIndex(baseIdx, dIdx);
      const backPot =
        rawBack >= 0 ? BigInt(rawBack) : staticDemand.getPairDemandByIndex(dIdx, baseIdx);
      const biPot = outPot + backPot;
      if (biPot <= 0n) continue;

      const cachedDist = distMatrix[rowBase + dIdx] ?? -1;
      const distMeters =
        cachedDist >= 0 ? cachedDist : Number(catalog.getPairDistanceByIndex(baseIdx, dIdx));
      const haulBucket: 'short' | 'medium' | 'long' =
        distMeters <= 1_600_000 ? 'short' : distMeters <= 4_200_000 ? 'medium' : 'long';

      totalBiPotential += biPot;
      if (haulBucket === 'short') shortDemand += biPot;
      else if (haulBucket === 'medium') mediumDemand += biPot;
      else longDemand += biPot;

      weightedDistNum += biPot * BigInt(distMeters);
      weightedIncomeNum += biPot * BigInt(apt.incomeIndexBps);
      weightedTourismNum += biPot * BigInt(apt.tourismIndexBps);

      allNeighbors.push(
        makeNeighbor(
          apt,
          dIdx,
          distMeters,
          outPot,
          backPot,
          biPot,
          computeReferenceFareCents(distMeters as never),
          haulBucket,
        ),
      );
    }
    shortlistedNeighbors = allNeighbors;
  } else {
    // Large catalog (3,436 real IATA airports): scan flat typed buffers using exact safe-integer arithmetic
    // without BigInt/object heap churn on 3,435 non-shortlisted pairs, then materialize `PrecomputedBaseNeighbor`
    // objects only for the top 128 by demand + top 128 by revenue potential.
    const candDIdx = new Int32Array(A);
    const candDist = new Int32Array(A);
    const candRefFareNum = new Int32Array(A);
    const candBiNum = new Float64Array(A);
    const candRevNum = new Float64Array(A);
    let M = 0;

    let totalBiSafe = 0;
    let shortSafe = 0;
    let mediumSafe = 0;
    let longSafe = 0;
    let incomeSafe = 0;
    let tourismSafe = 0;

    for (let dIdx = 0; dIdx < A; dIdx += 1) {
      if (dIdx === baseIdx) continue;
      const apt = sortedAirports[dIdx];
      if (
        !apt ||
        apt.runwayCount <= 0 ||
        apt.movementsPerHour <= 0 ||
        apt.movementsPer15Minutes <= 0
      ) {
        continue;
      }
      const rawOut = weeklyMatrix[rowBase + dIdx] ?? 0;
      const rawBack = weeklyMatrix[dIdx * A + baseIdx] ?? 0;
      if (rawOut === 0 && rawBack === 0) continue;

      const outNum =
        rawOut >= 0 ? rawOut : Number(staticDemand.getPairDemandByIndex(baseIdx, dIdx));
      const backNum =
        rawBack >= 0 ? rawBack : Number(staticDemand.getPairDemandByIndex(dIdx, baseIdx));
      const biNum = outNum + backNum;
      if (biNum <= 0) continue;

      const cachedDist = distMatrix[rowBase + dIdx] ?? -1;
      const distMeters =
        cachedDist >= 0 ? cachedDist : Number(catalog.getPairDistanceByIndex(baseIdx, dIdx));
      const haulBucket: 'short' | 'medium' | 'long' =
        distMeters <= 1_600_000 ? 'short' : distMeters <= 4_200_000 ? 'medium' : 'long';

      totalBiSafe += biNum;
      if (haulBucket === 'short') shortSafe += biNum;
      else if (haulBucket === 'medium') mediumSafe += biNum;
      else longSafe += biNum;

      weightedDistNum += BigInt(biNum) * BigInt(distMeters);
      incomeSafe += biNum * apt.incomeIndexBps;
      tourismSafe += biNum * apt.tourismIndexBps;

      // Exact integer match to `computeReferenceFareCents`: 5000 + divRoundHalfAwayFromZero(12 * distMeters, 1000)
      const refFare = 5_000 + Math.floor((12 * distMeters + 500) / 1_000);
      candDIdx[M] = dIdx;
      candDist[M] = distMeters;
      candRefFareNum[M] = refFare;
      candBiNum[M] = biNum;
      candRevNum[M] = biNum * refFare;
      M += 1;
    }

    totalBiPotential = BigInt(totalBiSafe);
    shortDemand = BigInt(shortSafe);
    mediumDemand = BigInt(mediumSafe);
    longDemand = BigInt(longSafe);
    weightedIncomeNum = BigInt(incomeSafe);
    weightedTourismNum = BigInt(tourismSafe);

    const selectedIndices: number[] = [];
    if (M <= 240) {
      for (let i = 0; i < M; i += 1) {
        selectedIndices.push(i);
      }
    } else {
      const idxByDemand = Array.from({ length: M }, (_, i) => i);
      idxByDemand.sort((ia, ib) => {
        const diff = (candBiNum[ib] ?? 0) - (candBiNum[ia] ?? 0);
        if (diff !== 0) return diff > 0 ? 1 : -1;
        const aptA = sortedAirports[candDIdx[ia] ?? 0];
        const aptB = sortedAirports[candDIdx[ib] ?? 0];
        return compareCodepoint(aptA?.id ?? '', aptB?.id ?? '');
      });
      const idxByRev = Array.from({ length: M }, (_, i) => i);
      idxByRev.sort((ia, ib) => {
        const diff = (candRevNum[ib] ?? 0) - (candRevNum[ia] ?? 0);
        if (diff !== 0) return diff > 0 ? 1 : -1;
        const aptA = sortedAirports[candDIdx[ia] ?? 0];
        const aptB = sortedAirports[candDIdx[ib] ?? 0];
        return compareCodepoint(aptA?.id ?? '', aptB?.id ?? '');
      });

      const chosen = new Uint8Array(M);
      for (let i = 0; i < Math.min(128, M); i += 1) {
        const k = idxByDemand[i] ?? 0;
        if (chosen[k] === 0) {
          chosen[k] = 1;
          selectedIndices.push(k);
        }
      }
      for (let i = 0; i < Math.min(128, M); i += 1) {
        const k = idxByRev[i] ?? 0;
        if (chosen[k] === 0) {
          chosen[k] = 1;
          selectedIndices.push(k);
        }
      }
    }

    const materialized: PrecomputedBaseNeighbor[] = [];
    for (const k of selectedIndices) {
      const dIdx = candDIdx[k] ?? 0;
      const apt = sortedAirports[dIdx];
      if (!apt) continue;
      const distMeters = candDist[k] ?? 0;
      const rawOut = weeklyMatrix[rowBase + dIdx] ?? 0;
      const rawBack = weeklyMatrix[dIdx * A + baseIdx] ?? 0;
      const outPot =
        rawOut >= 0 ? BigInt(rawOut) : staticDemand.getPairDemandByIndex(baseIdx, dIdx);
      const backPot =
        rawBack >= 0 ? BigInt(rawBack) : staticDemand.getPairDemandByIndex(dIdx, baseIdx);
      const haulBucket: 'short' | 'medium' | 'long' =
        distMeters <= 1_600_000 ? 'short' : distMeters <= 4_200_000 ? 'medium' : 'long';
      materialized.push(
        makeNeighbor(
          apt,
          dIdx,
          distMeters,
          outPot,
          backPot,
          outPot + backPot,
          BigInt(candRefFareNum[k] ?? 5_000),
          haulBucket,
        ),
      );
    }
    shortlistedNeighbors = materialized;
  }

  const built: PrecomputedBaseStaticRow = {
    totalBiPotential,
    shortDemand,
    mediumDemand,
    longDemand,
    weightedDistNum,
    weightedIncomeNum,
    weightedTourismNum,
    shortlistedNeighbors,
  };
  if (!byBase) {
    if (baseStaticRowCacheByKey.size >= MAX_CACHED_CATALOG_BASE_ROW_KEYS) {
      const oldest = baseStaticRowCacheByKey.keys().next().value;
      if (oldest !== undefined) {
        baseStaticRowCacheByKey.delete(oldest);
      }
    }
    byBase = new Map<number, PrecomputedBaseStaticRow>();
    baseStaticRowCacheByKey.set(combinedKey, byBase);
  }
  byBase.set(baseIdx, built);
  return built;
}

export function analyzeBaseMarketProfile(params: {
  readonly baseId: AirportId;
  readonly catalog: CatalogIndex;
  readonly rulesVersion: string;
  readonly publicSeatsByOd: ReadonlyMap<string, bigint>;
  readonly excludedAirportIds?: ReadonlySet<AirportId>;
  readonly maxDestinations: number;
  readonly maxThreeStopCorridors: number;
}): BaseMarketProfile | null {
  const { baseId, catalog, rulesVersion, publicSeatsByOd, excludedAirportIds } = params;
  const baseAirport = catalog.airports.get(baseId);
  const baseIdx = catalog.airportIndexById.get(baseId);
  if (!baseAirport || baseIdx === undefined) {
    return null;
  }

  const preRow = getOrBuildPrecomputedBaseStaticRow(catalog, rulesVersion, baseIdx);
  let totalBiPotential = preRow.totalBiPotential;
  let shortDemand = preRow.shortDemand;
  let mediumDemand = preRow.mediumDemand;
  let longDemand = preRow.longDemand;
  let weightedDistNum = preRow.weightedDistNum;
  let weightedIncomeNum = preRow.weightedIncomeNum;
  let weightedTourismNum = preRow.weightedTourismNum;

  if (excludedAirportIds && excludedAirportIds.size > 0) {
    const staticDemand = getStaticCatalogOdDemandTable(catalog, rulesVersion);
    for (const exId of excludedAirportIds) {
      if (exId === baseId) continue;
      const exApt = catalog.airports.get(exId);
      const exIdx = catalog.airportIndexById.get(exId);
      if (
        !exApt ||
        exIdx === undefined ||
        exApt.runwayCount <= 0 ||
        exApt.movementsPerHour <= 0 ||
        exApt.movementsPer15Minutes <= 0
      ) {
        continue;
      }
      const biEx =
        staticDemand.getPairDemandByIndex(baseIdx, exIdx) +
        staticDemand.getPairDemandByIndex(exIdx, baseIdx);
      if (biEx <= 0n) continue;
      const dEx = Number(catalog.getPairDistanceByIndex(baseIdx, exIdx));
      totalBiPotential -= biEx;
      if (dEx <= 1_600_000) shortDemand -= biEx;
      else if (dEx <= 4_200_000) mediumDemand -= biEx;
      else longDemand -= biEx;
      weightedDistNum -= biEx * BigInt(dEx);
      weightedIncomeNum -= biEx * BigInt(exApt.incomeIndexBps);
      weightedTourismNum -= biEx * BigInt(exApt.tourismIndexBps);
    }
  }

  interface ScoredNeighbor extends RankedCorridorDestination {
    readonly revenueScore: bigint;
  }
  const candidates: ScoredNeighbor[] = [];
  const hasPublicSeats = publicSeatsByOd.size > 0;

  for (let i = 0; i < preRow.shortlistedNeighbors.length; i += 1) {
    const nb = preRow.shortlistedNeighbors[i];
    if (!nb || excludedAirportIds?.has(nb.airportId)) {
      continue;
    }
    const underserved = hasPublicSeats
      ? (() => {
          const outSeats = publicSeatsByOd.get(`${baseId}:${nb.airportId}`) ?? 0n;
          const backSeats = publicSeatsByOd.get(`${nb.airportId}:${baseId}`) ?? 0n;
          const uOut = nb.outPot > outSeats ? nb.outPot - outSeats : 0n;
          const uBack = nb.backPot > backSeats ? nb.backPot - backSeats : 0n;
          return uOut + uBack;
        })()
      : nb.biPot;

    candidates.push({
      airportId: nb.airportId,
      distanceMeters: nb.distanceMeters,
      biDirectionalPotentialDemand: nb.biPot,
      underservedDemand: underserved,
      destinationIncomeBps: nb.destinationIncomeBps,
      destinationTourismBps: nb.destinationTourismBps,
      isHighPlateau: nb.isHighPlateau,
      haulBucket: nb.haulBucket,
      revenueScore: underserved * nb.refFareCents,
    });
  }

  // Sort purely by underserved market opportunity (with potential demand & codepoint tie-breakers) — zero category bias!
  candidates.sort((a, b) => {
    if (a.underservedDemand !== b.underservedDemand) {
      return a.underservedDemand > b.underservedDemand ? -1 : 1;
    }
    if (a.biDirectionalPotentialDemand !== b.biDirectionalPotentialDemand) {
      return a.biDirectionalPotentialDemand > b.biDirectionalPotentialDemand ? -1 : 1;
    }
    return compareCodepoint(a.airportId, b.airportId);
  });

  // Preserve natural top underserved markets while ensuring top reachable long-haul/medium-haul opportunities
  // are not truncated if 8 nearby short-haul cities slightly edge them out in raw headcount (since 1 long-haul
  // passenger yields 4-10x the fare of 1 short-haul passenger!).
  const revenueWeightedPool = [...candidates]
    .sort((a, b) => {
      if (a.revenueScore !== b.revenueScore) return a.revenueScore > b.revenueScore ? -1 : 1;
      return compareCodepoint(a.airportId, b.airportId);
    })
    .slice(0, params.maxDestinations);

  const selectedMap = new Map<AirportId, ScoredNeighbor>();
  const half = Math.max(2, Math.ceil(params.maxDestinations / 2));
  for (const item of revenueWeightedPool.slice(0, half)) {
    selectedMap.set(item.airportId, item);
  }
  for (const item of candidates) {
    if (selectedMap.size >= params.maxDestinations) break;
    if (!selectedMap.has(item.airportId)) {
      selectedMap.set(item.airportId, item);
    }
  }
  for (const item of revenueWeightedPool) {
    if (selectedMap.size >= params.maxDestinations) break;
    if (!selectedMap.has(item.airportId)) {
      selectedMap.set(item.airportId, item);
    }
  }

  const rankedDestinations: RankedCorridorDestination[] = [...selectedMap.values()]
    .sort((a, b) => {
      if (a.revenueScore !== b.revenueScore) return a.revenueScore > b.revenueScore ? -1 : 1;
      return compareCodepoint(a.airportId, b.airportId);
    })
    .map((item) => ({
      airportId: item.airportId,
      distanceMeters: item.distanceMeters,
      biDirectionalPotentialDemand: item.biDirectionalPotentialDemand,
      underservedDemand: item.underservedDemand,
      destinationIncomeBps: item.destinationIncomeBps,
      destinationTourismBps: item.destinationTourismBps,
      isHighPlateau: item.isHighPlateau,
      haulBucket: item.haulBucket,
    }));

  // Build selective 3-stop symmetric through-line candidates `[Base, Mid, End]` (`Base -> Mid -> End -> Mid -> Base`)
  const threeStops: RankedThreeStopCorridor[] = [];
  if (params.maxThreeStopCorridors > 0) {
    const staticDemand = getStaticCatalogOdDemandTable(catalog, rulesVersion);
    const threeStopPool = candidates.slice(
      0,
      Math.min(candidates.length, Math.max(10, params.maxDestinations * 2)),
    );

    for (let i = 0; i < threeStopPool.length; i += 1) {
      const mid = threeStopPool[i];
      if (!mid) continue;
      for (let j = 0; j < threeStopPool.length; j += 1) {
        if (i === j) continue;
        const end = threeStopPool[j];
        if (!end) continue;
        // Mid should lie closer to Base than End so Base -> Mid -> End progresses outward geographically.
        if (mid.distanceMeters >= end.distanceMeters) continue;

        const dBaseMid = mid.distanceMeters;
        const dMidEnd = Number(catalog.getPairDistanceMeters(mid.airportId, end.airportId));
        const dBaseEnd = end.distanceMeters;
        if (dBaseEnd <= 0 || dMidEnd <= 0) continue;

        // Enforce <= 1.45x practical detour (well within authoritative <= 2.5x MAX_THROUGH_DETOUR) so intermediate stops don't waste fuel.
        if (
          BigInt(dBaseMid + dMidEnd) * 100n > BigInt(dBaseEnd) * 145n ||
          BigInt(dBaseMid + dMidEnd) * MAX_THROUGH_DETOUR_DENOMINATOR >
            BigInt(dBaseEnd) * MAX_THROUGH_DETOUR_NUMERATOR
        ) {
          continue;
        }

        const midIdx = catalog.airportIndexById.get(mid.airportId);
        const endIdx = catalog.airportIndexById.get(end.airportId);
        if (midIdx === undefined || endIdx === undefined) continue;

        const midEndPot =
          staticDemand.getPairDemandByIndex(midIdx, endIdx) +
          staticDemand.getPairDemandByIndex(endIdx, midIdx);
        if (midEndPot <= 0n) continue;
        const midEndSeats =
          (publicSeatsByOd.get(`${mid.airportId}:${end.airportId}`) ?? 0n) +
          (publicSeatsByOd.get(`${end.airportId}:${mid.airportId}`) ?? 0n);
        const midEndUnderserved = midEndPot > midEndSeats ? midEndPot - midEndSeats : 0n;

        const combinedUnderserved =
          mid.underservedDemand +
          midEndUnderserved +
          divRoundHalfAwayFromZero(end.underservedDemand * 3n, 4n);

        threeStops.push({
          midAirportId: mid.airportId,
          endAirportId: end.airportId,
          distBaseMidMeters: dBaseMid,
          distMidEndMeters: dMidEnd,
          distBaseEndDirectMeters: dBaseEnd,
          combinedUnderservedDemand: combinedUnderserved,
          directEndUnderservedDemand: end.underservedDemand,
          isHighPlateau:
            isHighPlateauAirport(baseAirport) || mid.isHighPlateau || end.isHighPlateau,
        });
      }
    }

    threeStops.sort((a, b) => {
      const scoreA =
        a.combinedUnderservedDemand *
        computeReferenceFareCents(a.distBaseEndDirectMeters as never);
      const scoreB =
        b.combinedUnderservedDemand *
        computeReferenceFareCents(b.distBaseEndDirectMeters as never);
      if (scoreA !== scoreB) return scoreA > scoreB ? -1 : 1;
      const cmpMid = compareCodepoint(a.midAirportId, b.midAirportId);
      return cmpMid !== 0 ? cmpMid : compareCodepoint(a.endAirportId, b.endAirportId);
    });
  }

  const denom = totalBiPotential > 0n ? totalBiPotential : 1n;

  return {
    baseId,
    isHighPlateauBase: isHighPlateauAirport(baseAirport),
    baseLongestRunwayMeters: baseAirport.longestRunwayMeters,
    baseIncomeBps: baseAirport.incomeIndexBps,
    baseTourismBps: baseAirport.tourismIndexBps,
    weightedAvgDistanceMeters:
      totalBiPotential > 0n ? Number(divRoundHalfAwayFromZero(weightedDistNum, denom)) : 1_200_000,
    weightedDestIncomeBps:
      totalBiPotential > 0n
        ? Number(divRoundHalfAwayFromZero(weightedIncomeNum, denom))
        : baseAirport.incomeIndexBps,
    weightedDestTourismBps:
      totalBiPotential > 0n
        ? Number(divRoundHalfAwayFromZero(weightedTourismNum, denom))
        : baseAirport.tourismIndexBps,
    shortHaulDemandShareBps:
      totalBiPotential > 0n ? Number(divRoundHalfAwayFromZero(shortDemand * 10_000n, denom)) : 3_400,
    mediumHaulDemandShareBps:
      totalBiPotential > 0n
        ? Number(divRoundHalfAwayFromZero(mediumDemand * 10_000n, denom))
        : 3_300,
    longHaulDemandShareBps:
      totalBiPotential > 0n ? Number(divRoundHalfAwayFromZero(longDemand * 10_000n, denom)) : 3_300,
    rankedDestinations,
    rankedThreeStopCorridors: threeStops.slice(0, params.maxThreeStopCorridors),
  };
}

/**
 * Unions the catalog Pareto shortlist with:
 * 1. All `inProduction !== false` (and currently owned) variants inside the airline's active
 *    `maintenanceFamily` or `cockpitGroup` sets (`Same Type Rating` & `CCQ` expansion), and
 * 2. In-production `highPlateauCertified === true` models whenever `requiresHighPlateau` is true.
 */
export function getCommonalityAwareCandidateAircraftTypes(params: {
  readonly catalog: CatalogIndex;
  readonly fleetCostBase: ExistingFleetCostBase;
  readonly requiresHighPlateau: boolean;
  readonly maxModels?: number;
}): readonly AircraftTypeFixture[] {
  const { catalog, fleetCostBase, requiresHighPlateau } = params;
  const maxModels = params.maxModels ?? 14;
  const baseShortlist = getAiCandidateAircraftShortlist(catalog);
  const prioritized: AircraftTypeFixture[] = [];
  const seen = new Set<string>();

  const tryAdd = (ac: AircraftTypeFixture): void => {
    if (seen.has(ac.id) || prioritized.length >= maxModels) return;
    if (requiresHighPlateau && hasRealAircraftPhysics(ac) && ac.highPlateauCertified !== true) {
      return;
    }
    seen.add(ac.id);
    prioritized.push(ac);
  };

  // 1. Currently owned types (0 variant step, 0 crew step)
  for (const owned of fleetCostBase.activeAircraftTypes) {
    tryAdd(owned);
  }

  // 2. Active maintenanceFamily in-production variants (+0.02 maint, +0.00 crew Same Type Rating)
  if (fleetCostBase.activeFamilies.size > 0) {
    const famVariants = [...catalog.aircraftTypes.values()]
      .filter(
        (ac) =>
          ac.inProduction !== false &&
          fleetCostBase.activeFamilies.has(resolveAircraftCommonality(ac).maintenanceFamily),
      )
      .sort((a, b) => (b.introYear ?? 2000) - (a.introYear ?? 2000) || compareCodepoint(a.id, b.id));
    for (const ac of famVariants) {
      tryAdd(ac);
    }
  }

  // 3. Active cockpitGroup in-production models (+0.02 crew CCQ expansion)
  if (fleetCostBase.activeCockpitGroups.size > 0) {
    const ccqVariants = [...catalog.aircraftTypes.values()]
      .filter(
        (ac) =>
          ac.inProduction !== false &&
          fleetCostBase.activeCockpitGroups.has(resolveAircraftCommonality(ac).cockpitGroup),
      )
      .sort((a, b) => (b.introYear ?? 2000) - (a.introYear ?? 2000) || compareCodepoint(a.id, b.id));
    for (const ac of ccqVariants) {
      tryAdd(ac);
    }
  }

  // 4. Catalog Pareto shortlist
  for (const ac of baseShortlist) {
    tryAdd(ac);
  }

  // 5. High-Plateau certified fallback models when operating >= 2,438m airfields
  if (requiresHighPlateau && prioritized.length < maxModels) {
    const hpModels = [...catalog.aircraftTypes.values()]
      .filter(
        (ac) =>
          ac.inProduction !== false &&
          (!hasRealAircraftPhysics(ac) || ac.highPlateauCertified === true),
      )
      .sort((a, b) => (b.introYear ?? 2000) - (a.introYear ?? 2000) || compareCodepoint(a.id, b.id));
    for (const ac of hpModels) {
      tryAdd(ac);
    }
  }

  return prioritized.sort((a, b) => compareCodepoint(a.id, b.id));
}

const cabinPresetCache = new WeakMap<AircraftTypeFixture, readonly CandidateCabinPreset[]>();

function buildValidSectionLayout(
  acType: RealPhysicsAircraftType,
  rawTargets: readonly { readonly seatClassId: SeatClassId; readonly floorShareBps: number }[],
  economyClassId: 'slimline_economy' | 'standard_economy',
): AircraftCabinConfig | null {
  const totalLenCm = acType.cabinLengthCm;
  let usedLenCm = 0;
  const counts = new Map<SeatClassId, { seats: number; abreast: number }>();

  for (const target of rawTargets) {
    if (target.seatClassId === economyClassId) continue;
    if (!canAircraftSupportSeatClass(acType, target.seatClassId)) continue;
    const rawAbreast = computeMaxSeatsAbreastForClass(acType, target.seatClassId);
    // Single-aisle narrowbodies operate 2-2 (<= 4-abreast) Regional Business recliners rather than 3-2 middle-seat Business
    const abreast =
      acType.aisleCount === 1 && target.seatClassId === 'regional_business'
        ? Math.min(4, rawAbreast)
        : rawAbreast;
    if (abreast < 1) continue;
    const pitch = SEAT_CLASS_SPECS[target.seatClassId].pitchCm;
    const budgetCm = Math.floor((totalLenCm * target.floorShareBps) / 10_000);
    const maxRows = Math.floor(Math.min(budgetCm, totalLenCm - usedLenCm - SEAT_CLASS_SPECS[economyClassId].pitchCm) / pitch);
    const rows = Math.max(target.floorShareBps >= 800 ? 1 : 0, maxRows);
    if (rows <= 0 || usedLenCm + rows * pitch > totalLenCm) continue;
    usedLenCm += rows * pitch;
    counts.set(target.seatClassId, { seats: rows * abreast, abreast });
  }

  if (canAircraftSupportSeatClass(acType, economyClassId)) {
    const econAbreast = computeMaxSeatsAbreastForClass(acType, economyClassId);
    const econPitch = SEAT_CLASS_SPECS[economyClassId].pitchCm;
    const remRows = Math.max(0, Math.floor((totalLenCm - usedLenCm) / econPitch));
    if (remRows > 0 && econAbreast >= 1) {
      counts.set(economyClassId, { seats: remRows * econAbreast, abreast: econAbreast });
    }
  }

  const toSections = (): CabinLayoutSection[] => {
    const list: CabinLayoutSection[] = [];
    for (const cls of SEAT_CLASS_ORDER) {
      const entry = counts.get(cls);
      if (entry && entry.seats > 0) {
        list.push({ seatClassId: cls, seats: entry.seats, abreast: entry.abreast });
      }
    }
    return list;
  };

  // Trim seats from lowest cabin upward until both maxExitSeats and MZFW pass cleanly.
  const trimOrder: readonly SeatClassId[] = [
    'slimline_economy',
    'standard_economy',
    'premium_economy',
    'regional_business',
    'lie_flat_business',
    'first_suite',
  ];

  for (let guard = 0; guard < 1_000; guard += 1) {
    const sections = toSections();
    if (sections.length === 0) return null;
    const stats = computeConfiguredCabinStats(acType, sections);
    if (stats.valid) {
      return resolveAircraftCabinConfig(acType, { sections });
    }
    if (!stats.validExitLimit || !stats.validMzfw || !stats.validFloorLength) {
      let trimmed = false;
      for (const trimCls of trimOrder) {
        const cur = counts.get(trimCls);
        if (cur && cur.seats > 0) {
          const step =
            !stats.validFloorLength
              ? cur.abreast
              : Math.max(1, Math.min(cur.seats, stats.totalSeats > acType.maxExitSeats ? stats.totalSeats - acType.maxExitSeats : 1));
          cur.seats = Math.max(0, cur.seats - step);
          trimmed = true;
          break;
        }
      }
      if (!trimmed) return null;
    } else {
      return null;
    }
  }
  return null;
}

/**
 * Generates up to 6 deterministic, geometry- and `MZFW`-valid `AircraftCabinConfig` presets
 * for a real-physics aircraft type (memoized per `AircraftTypeFixture`).
 */
export function generateCandidateCabinPresets(
  acType: AircraftTypeFixture,
): readonly CandidateCabinPreset[] {
  if (!hasRealAircraftPhysics(acType)) {
    return [];
  }
  const cached = cabinPresetCache.get(acType);
  if (cached) {
    return cached;
  }

  const out: CandidateCabinPreset[] = [];
  const seenKeys = new Set<string>();
  const pushIfValid = (kind: CabinPresetKind, config: AircraftCabinConfig | null): void => {
    if (!config || config.sections.length === 0) return;
    const stats = computeConfiguredCabinStats(acType, config.sections);
    if (!stats.valid) return;
    const sig = config.sections
      .map((s) => `${s.seatClassId}:${String(s.seats)}:${String(s.abreast ?? 0)}`)
      .join('|');
    if (seenKeys.has(sig)) return;
    seenKeys.add(sig);
    out.push({ kind, cabinConfig: config, totalSeats: stats.totalSeats });
  };

  const factory = getDefaultAircraftCabinConfig(acType);
  pushIfValid('factory_default', factory);

  pushIfValid(
    'high_density_slimline',
    buildValidSectionLayout(acType, [], 'slimline_economy'),
  );

  pushIfValid(
    'all_standard_economy',
    buildValidSectionLayout(acType, [], 'standard_economy'),
  );

  if (
    canAircraftSupportSeatClass(acType, 'regional_business') &&
    computeMaxSeatsAbreastForClass(acType, 'regional_business') >= 2 &&
    acType.cabinLengthCm >= 900
  ) {
    pushIfValid(
      'regional_two_class',
      buildValidSectionLayout(
        acType,
        [{ seatClassId: 'regional_business', floorShareBps: 1_500 }],
        'standard_economy',
      ),
    );
  }

  const canPracticalLieFlat =
    canAircraftSupportSeatClass(acType, 'lie_flat_business') &&
    computeMaxSeatsAbreastForClass(acType, 'lie_flat_business') >= 3;
  if (canPracticalLieFlat && acType.cabinLengthCm >= 1_800) {
    pushIfValid(
      'trunk_three_class_lie_flat',
      buildValidSectionLayout(
        acType,
        [
          { seatClassId: 'lie_flat_business', floorShareBps: 3_200 },
          { seatClassId: 'premium_economy', floorShareBps: 1_600 },
        ],
        'standard_economy',
      ),
    );
  }

  const canPracticalFirst =
    canAircraftSupportSeatClass(acType, 'first_suite') &&
    computeMaxSeatsAbreastForClass(acType, 'first_suite') >= 3;
  if (canPracticalFirst && canPracticalLieFlat && acType.cabinLengthCm >= 2_800) {
    pushIfValid(
      'flagship_four_class',
      buildValidSectionLayout(
        acType,
        [
          { seatClassId: 'first_suite', floorShareBps: 1_200 },
          { seatClassId: 'lie_flat_business', floorShareBps: 3_200 },
          { seatClassId: 'premium_economy', floorShareBps: 1_500 },
        ],
        'standard_economy',
      ),
    );
  }

  cabinPresetCache.set(acType, out);
  return out;
}

/**
 * Checks whether a candidate `cabinConfig` satisfies `computeAllowedFlightEnvelope` across
 * every directed leg `(originId, destinationId)` of a proposed corridor.
 */
export function isCabinConfigFeasibleForLegs(params: {
  readonly catalog: CatalogIndex;
  readonly aircraftType: AircraftTypeFixture;
  readonly cabinConfig: AircraftCabinConfig | undefined;
  readonly legPairs: readonly (readonly [AirportId, AirportId])[];
}): boolean {
  const { catalog, aircraftType, cabinConfig, legPairs } = params;
  for (const [origId, destId] of legPairs) {
    const feas = validatePhysicalLegFeasibility({
      catalog,
      originId: origId,
      destinationId: destId,
      aircraftType,
      cabinConfig,
    });
    if (!feas.ok) {
      return false;
    }
    if (hasRealAircraftPhysics(aircraftType)) {
      const orig = catalog.airports.get(origId);
      const dest = catalog.airports.get(destId);
      if (!orig || !dest) return false;
      const resolved = resolveAircraftCabinConfig(aircraftType, cabinConfig);
      const stats = computeConfiguredCabinStats(aircraftType, resolved.sections);
      if (!stats.valid) return false;
      const env = computeAllowedFlightEnvelope(aircraftType, stats.zeroFuelWeightKg, orig, dest);
      const dist = Number(catalog.getPairDistanceMeters(origId, destId));
      if (!env.allowed || dist > env.maxAllowedDistanceMeters) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Computes complete 4-class `CabinFaresCents` (`economy`, `premiumEconomy`, `business`, `first`)
 * anchored to `computeCabinReferenceFares`, adjusted for ancillary unbundling offset, carrier
 * brand positioning, corridor income/tourism mix, and observable public competitor `cabinFaresCents`.
 */
export function computeInitialCabinFaresCents(params: {
  readonly catalog: CatalogIndex;
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly policy: AirlinePolicyState;
  readonly premiumnessReputationBps: number;
  readonly satisfactionReputationBps: number;
  readonly publicCompetitorMinCabinFares?:
    | Partial<Readonly<Record<CabinClass4, bigint>>>
    | undefined;
  readonly fareTiltBps?: number;
}): CabinFaresCents {
  const { catalog, originId, destinationId, policy } = params;
  const distMeters = catalog.getPairDistanceMeters(originId, destinationId);
  const econRefBig = computeReferenceFareCents(distMeters);
  const refFares = computeCabinReferenceFares(Number(econRefBig));
  const blockMin = Math.max(45, Math.round((Number(distMeters) / 1_000 / 820) * 60) + 25);

  const orig = catalog.airports.get(originId);
  const dest = catalog.airports.get(destinationId);
  const avgIncomeBps =
    orig && dest ? Math.round((orig.incomeIndexBps + dest.incomeIndexBps) / 2) : 10_000;
  const avgTourismBps =
    orig && dest ? Math.round((orig.tourismIndexBps + dest.tourismIndexBps) / 2) : 10_000;

  // Expected net ancillary per economy passenger allows unbundled carriers to price base Economy lower
  // while earning higher total yield (ticket + ancillary) and boosting Satisfaction value alignment.
  const econAncillaryCents = Number(computePerPaxNetAncillaryCents(policy, blockMin, 'economy'));
  const peAncillaryCents = Number(
    computePerPaxNetAncillaryCents(policy, blockMin, 'premiumEconomy'),
  );

  // Satisfaction value-alignment ceiling: expectedRatioBps = 7,500 + 0.45 * Premiumness
  const expectedFairEconBps =
    7_500 + Math.round((45 * Math.max(2_500, params.premiumnessReputationBps)) / 100);
  const tiltBps = Math.max(-400, Math.min(400, Math.trunc(params.fareTiltBps ?? 0)));

  // High-tourism leisure corridors reward sharper coach pricing; high-income corridors sustain premium yields.
  const coachMarketShiftBps =
    avgTourismBps >= 12_200 && avgIncomeBps <= 11_500
      ? -350
      : avgIncomeBps >= 13_000
        ? 200
        : 0;
  const premMarketShiftBps =
    avgIncomeBps >= 13_000 ? 450 : avgIncomeBps <= 9_500 ? -400 : 0;

  const rawEconMultBps = Math.min(
    11_200,
    Math.max(8_200, expectedFairEconBps + coachMarketShiftBps + tiltBps),
  );
  const ancDiscountCents = Math.round(econAncillaryCents * 0.52);
  let econFare = Math.max(
    Math.round(refFares.economy * 0.65),
    Math.round((refFares.economy * rawEconMultBps) / 10_000) - ancDiscountCents,
  );

  const brandPremAdjustBps = Math.round((params.premiumnessReputationBps - 5_000) * 0.22);
  let peFare =
    Math.round(
      (refFares.premiumEconomy * (10_000 + Math.round(brandPremAdjustBps * 0.6) + tiltBps)) /
        10_000,
    ) - Math.round(peAncillaryCents * 0.4);
  let bizFare = Math.round(
    (refFares.business * (10_000 + brandPremAdjustBps + premMarketShiftBps + tiltBps)) / 10_000,
  );
  let firstFare = Math.round(
    (refFares.first *
      (10_000 +
        brandPremAdjustBps +
        premMarketShiftBps +
        (policy.premiumCabinServiceStandard === 'signature' ? 350 : 0) +
        tiltBps)) /
      10_000,
  );

  const blendCompetitor = (
    ownVal: number,
    refVal: number,
    cabin: CabinClass4,
    floorMultBps: number,
    ceilMultBps: number,
  ): number => {
    let val = ownVal;
    const compBig = params.publicCompetitorMinCabinFares?.[cabin];
    if (compBig !== undefined && compBig > 0n) {
      const compNum = Number(compBig);
      // Anchor smoothly toward public market without suicidal below-cost price wars
      val = Math.round((val * 6 + Math.round(compNum * 0.98) * 4) / 10);
    }
    const floorVal = Math.max(500, Math.round((refVal * floorMultBps) / 10_000));
    const ceilVal = Math.max(floorVal + 500, Math.round((refVal * ceilMultBps) / 10_000));
    return Math.max(floorVal, Math.min(ceilVal, val));
  };

  econFare = blendCompetitor(econFare, refFares.economy, 'economy', 6_400, 13_000);
  peFare = blendCompetitor(peFare, refFares.premiumEconomy, 'premiumEconomy', 7_600, 14_200);
  bizFare = blendCompetitor(bizFare, refFares.business, 'business', 7_800, 15_500);
  firstFare = blendCompetitor(firstFare, refFares.first, 'first', 8_000, 16_500);

  // Strict ascending cabin fare monotonicity
  if (peFare < econFare + 1_000) peFare = econFare + 1_000;
  if (bizFare < peFare + 2_500) bizFare = peFare + 2_500;
  if (firstFare < bizFare + 4_000) firstFare = bizFare + 4_000;

  return {
    economy: econFare,
    premiumEconomy: peFare,
    business: bizFare,
    first: firstFare,
  };
}

/**
 * Analytically estimates weekly operating profit for a `(aircraftType, cabinConfig, repeatsPerDay, activeDays)`
 * configuration on `legPairs` using the exact shared ADR 0014/0016 Generalized-Cost, ancillary, catering,
 * Breguet fuel, commonality, and salary physics.
 */
export function estimateCorridorCabinWeeklySurplusCents(params: {
  readonly catalog: CatalogIndex;
  readonly aircraftType: AircraftTypeFixture;
  readonly cabinConfig: AircraftCabinConfig | undefined;
  readonly legPairs: readonly (readonly [AirportId, AirportId])[];
  readonly weeklyFrequenciesPerLeg: number;
  readonly underservedBiDemand: bigint;
  readonly policy: AirlinePolicyState;
  readonly premiumnessReputationBps: number;
  readonly satisfactionReputationBps: number;
  readonly maintMultiplierBps: number;
  readonly crewMultiplierBps: number;
  readonly cabinFaresByLeg: readonly CabinFaresCents[];
}): bigint {
  const {
    catalog,
    aircraftType,
    cabinConfig,
    legPairs,
    weeklyFrequenciesPerLeg,
    underservedBiDemand,
    policy,
    premiumnessReputationBps,
    satisfactionReputationBps,
    maintMultiplierBps,
    crewMultiplierBps,
    cabinFaresByLeg,
  } = params;

  if (legPairs.length === 0 || weeklyFrequenciesPerLeg <= 0) {
    return -1_000_000_000n;
  }

  const seatsByCabin = resolveCabinClass4SeatCounts(aircraftType, cabinConfig);
  const comfortByCabin = resolveCabinClass4ComfortBps(aircraftType, cabinConfig);
  const dirDemandPerWeek = Number(divRoundHalfAwayFromZero(underservedBiDemand, 2n));
  // Segment pool per direction per flight occurrence (70% leisure, 25% business, 5% premium)
  const demandPerFlight = Math.max(1, Math.round(dirDemandPerWeek / Math.max(1, weeklyFrequenciesPerLeg)));
  const segPool = {
    leisure: Math.round(demandPerFlight * 0.7),
    business: Math.round(demandPerFlight * 0.25),
    premium: Math.max(0, demandPerFlight - Math.round(demandPerFlight * 0.7) - Math.round(demandPerFlight * 0.25)),
  };

  let weeklyProfitCents = 0n;

  for (let lIdx = 0; lIdx < legPairs.length; lIdx += 1) {
    const pair = legPairs[lIdx];
    if (!pair) continue;
    const [origId, destId] = pair;
    const orig = catalog.airports.get(origId);
    const dest = catalog.airports.get(destId);
    if (!orig || !dest) continue;

    const distMeters = catalog.getPairDistanceMeters(origId, destId);
    const blockMinutes = computeLegBlockMinutes(distMeters, aircraftType.cruiseKmh);
    const refFareCents = Number(computeReferenceFareCents(distMeters));
    const fares =
      cabinFaresByLeg[lIdx] ??
      computeInitialCabinFaresCents({
        catalog,
        originId: origId,
        destinationId: destId,
        policy,
        premiumnessReputationBps,
        satisfactionReputationBps,
      });

    // Evaluate attractive capture per segment across open cabins using rational Nested Logit G_p terms
    // calibrated to DEFAULT_NESTED_LOGIT_PARAMS (lambda = 2.0, G0 = 2.50, muAirline = 0.20) with zero transcendentals.
    const openCabins = CABIN_CLASS4_ORDER.filter((c) => seatsByCabin[c] > 0);
    const boardedByCabin: Record<CabinClass4, number> = {
      economy: 0,
      premiumEconomy: 0,
      business: 0,
      first: 0,
    };
    const remSeats: Record<CabinClass4, number> = { ...seatsByCabin };

    // Allocate premium -> business -> leisure cohorts across their preferred generalized-cost cabins
    for (const seg of ['premium', 'business', 'leisure'] as const) {
      const remSegPax = segPool[seg];
      if (remSegPax <= 0 || openCabins.length === 0) continue;

      const alphaNum = Number(SEGMENT_COEFFICIENTS[seg].alphaCost); // 1e6 scale
      const baseTimeAndDispMicro = seg === 'leisure' ? 320_000 : 760_000;
      const scoredCabins: { cabin: CabinClass4; gMicro: number }[] = [];

      for (const cabin of openCabins) {
        if (remSeats[cabin] <= 0) continue;
        const fareVal = fares[cabin] ?? refFareCents;
        const brandDelta = computeLegBrandEquivalentFareDeltaCents({
          policy,
          premiumnessReputationBps,
          satisfactionReputationBps,
          blockMinutes,
          cabinClass: cabin,
        });
        const segIdx = seg === 'leisure' ? 0 : seg === 'business' ? 1 : 2;
        const effFare = Math.max(100, fareVal + Number(brandDelta[segIdx]));
        const fareCostMicro = Math.round((alphaNum * effFare) / Math.max(100, refFareCents));
        const cabinBenefitMicro = Number(
          computeCabinUtilityCostAdjustment(seg, cabin, comfortByCabin[cabin]),
        );
        const gMicro = fareCostMicro + baseTimeAndDispMicro - cabinBenefitMicro;
        scoredCabins.push({ cabin, gMicro });
      }

      scoredCabins.sort((a, b) => a.gMicro - b.gMicro);
      const best = scoredCabins[0];
      if (!best) continue;
      // Rational approximation of sigmoid(2.0 * (2.50 - minG)): ~83% at G=1.25, 50% at G=2.50, ~18% at G=3.75
      const uMilli = Math.round(((2_500_000 - best.gMicro) * 2) / 1_000);
      const flyBps = Math.max(
        900,
        Math.min(9_200, 5_000 + Math.round((4_600 * uMilli) / (1_000 + Math.abs(uMilli)))),
      );
      const willingPax = Math.round((remSegPax * flyBps) / 10_000);
      if (willingPax <= 0) continue;

      // Within-nest choice weights (~exp(-(G - minG) / 0.20))
      const weights: number[] = [];
      let weightSum = 0;
      for (const opt of scoredCabins) {
        const deltaMicro = Math.max(0, opt.gMicro - best.gMicro);
        if (deltaMicro >= 950_000) {
          weights.push(0);
          continue;
        }
        const denom =
          1_000 + Math.round((deltaMicro * deltaMicro) / 22_000) + Math.round((deltaMicro * 5) / 1_000);
        const w = Math.max(1, Math.round(10_000_000 / denom));
        weights.push(w);
        weightSum += w;
      }

      let unplaced = 0;
      let allocatedInitial = 0;
      for (let k = 0; k < scoredCabins.length; k += 1) {
        const opt = scoredCabins[k];
        const w = weights[k] ?? 0;
        if (!opt || w <= 0 || weightSum <= 0) continue;
        const rawShare =
          k === scoredCabins.length - 1
            ? Math.max(0, willingPax - allocatedInitial)
            : Math.round((willingPax * w) / weightSum);
        allocatedInitial += rawShare;
        const take = Math.min(remSeats[opt.cabin], rawShare);
        boardedByCabin[opt.cabin] += take;
        remSeats[opt.cabin] -= take;
        unplaced += rawShare - take;
      }

      // Recapture spill into remaining open cabins only when G <= 2.65
      if (unplaced > 0) {
        for (const opt of scoredCabins) {
          if (unplaced <= 0) break;
          if (remSeats[opt.cabin] <= 0 || opt.gMicro > 2_650_000) continue;
          const spillFlyBps = opt.gMicro <= 2_100_000 ? 8_500 : 4_800;
          const recaptured = Math.round((unplaced * spillFlyBps) / 10_000);
          const take = Math.min(remSeats[opt.cabin], recaptured);
          boardedByCabin[opt.cabin] += take;
          remSeats[opt.cabin] -= take;
          unplaced = Math.max(0, unplaced - Math.max(1, take));
        }
      }
    }

    const totalBoarded =
      boardedByCabin.economy +
      boardedByCabin.premiumEconomy +
      boardedByCabin.business +
      boardedByCabin.first;

    let legTicketPlusAncRev = 0n;
    for (const cabin of CABIN_CLASS4_ORDER) {
      const pax = boardedByCabin[cabin];
      if (pax <= 0) continue;
      const fareCents = BigInt(fares[cabin] ?? refFareCents);
      const ancCents = computePerPaxNetAncillaryCents(policy, blockMinutes, cabin);
      legTicketPlusAncRev += BigInt(pax) * (fareCents + ancCents);
    }

    const legCost = computeLegOperatingCost({
      aircraftType,
      origin: orig,
      destination: dest,
      distanceMeters: distMeters,
      blockMinutes,
      boardedPassengers: totalBoarded,
      cabinConfig,
      fuelPriceCentsPerKg: DEFAULT_ECONOMIC_CONFIG.fuelPriceCentsPerKg,
      passengerServiceCents: DEFAULT_ECONOMIC_CONFIG.passengerServiceCents,
      carrierPositioningMode: 'v1',
      maintCommonalityMultiplierBps: maintMultiplierBps,
      crewCommonalityMultiplierBps: crewMultiplierBps,
      policy,
      boardedPassengersByCabin: boardedByCabin,
    });

    // Value coherent brand/hardware fit so long-haul high-Premiumness carriers avoid downward asymmetric dilution
    const prodEval = computeLegHardwareAndSoftProductScoreBps({
      aircraftType,
      cabinConfig,
      blockMinutes,
      policy,
    });
    let brandFitTermCents = 0n;
    if (
      prodEval.isAsymmetricDownwardDilutionTrigger &&
      prodEval.combinedProductScoreBps + 800 < premiumnessReputationBps &&
      blockMinutes > 180
    ) {
      brandFitTermCents = -BigInt(
        Math.round(((premiumnessReputationBps - prodEval.combinedProductScoreBps) * blockMinutes) / 10),
      );
    } else if (
      blockMinutes > 210 &&
      prodEval.combinedProductScoreBps > premiumnessReputationBps + 600
    ) {
      brandFitTermCents = BigInt(
        Math.round(((prodEval.combinedProductScoreBps - premiumnessReputationBps) * blockMinutes) / 18),
      );
    }

    weeklyProfitCents +=
      BigInt(weeklyFrequenciesPerLeg) *
      (legTicketPlusAncRev - legCost.totalOperatingCostCents + brandFitTermCents);
  }

  const weeklyDepr = computeWeeklyDepreciationCents(BigInt(aircraftType.purchasePriceCents), 0n);
  return weeklyProfitCents - weeklyDepr;
}

/**
 * Selects the highest-surplus feasible `AircraftCabinConfig` for `(aircraftType, legPairs)`
 * given the corridor's demand, stage length, and the airline's policy/reputation trajectory.
 */
export function solveOptimalCabinConfigForCorridor(params: {
  readonly catalog: CatalogIndex;
  readonly aircraftType: AircraftTypeFixture;
  readonly legPairs: readonly (readonly [AirportId, AirportId])[];
  readonly weeklyFrequenciesPerLeg: number;
  readonly underservedBiDemand: bigint;
  readonly policy: AirlinePolicyState;
  readonly premiumnessReputationBps: number;
  readonly satisfactionReputationBps: number;
  readonly maintMultiplierBps: number;
  readonly crewMultiplierBps: number;
  readonly cabinFaresByLeg: readonly CabinFaresCents[];
}): AircraftCabinConfig | undefined {
  const { aircraftType, catalog, legPairs, policy } = params;
  if (!hasRealAircraftPhysics(aircraftType)) {
    return undefined;
  }

  let maxLegBlockMinutes = 0;
  for (const [origId, destId] of legPairs) {
    const dist = catalog.getPairDistanceMeters(origId, destId);
    const block = computeLegBlockMinutes(dist, aircraftType.cruiseKmh);
    if (block > maxLegBlockMinutes) {
      maxLegBlockMinutes = block;
    }
  }

  const isUnbundledPolicy =
    policy.economyLuggagePolicy === 'unbundled_bag_fees' &&
    policy.economyMealPolicy === 'buy_on_board';

  const allPresets = generateCandidateCabinPresets(aircraftType);
  const coherentPresets = allPresets.filter((preset) => {
    // Lie-flat and First suites belong on medium/long-haul stages (>= 165m block), never sub-2.5h hops
    if (
      maxLegBlockMinutes < 165 &&
      (preset.kind === 'trunk_three_class_lie_flat' || preset.kind === 'flagship_four_class')
    ) {
      return false;
    }
    // Unbundled buy-on-board policy pairs coherently with single-class Economy cabins
    if (
      isUnbundledPolicy &&
      preset.kind !== 'high_density_slimline' &&
      preset.kind !== 'all_standard_economy'
    ) {
      return false;
    }
    return true;
  });

  const candidatePools =
    coherentPresets.length > 0 ? [coherentPresets, allPresets] : [allPresets];

  for (const pool of candidatePools) {
    let bestConfig: AircraftCabinConfig | undefined;
    let bestScore: bigint | null = null;

    for (const preset of pool) {
      if (
        !isCabinConfigFeasibleForLegs({
          catalog: params.catalog,
          aircraftType,
          cabinConfig: preset.cabinConfig,
          legPairs: params.legPairs,
        })
      ) {
        continue;
      }
      const surplus = estimateCorridorCabinWeeklySurplusCents({
        ...params,
        cabinConfig: preset.cabinConfig,
      });
      if (bestScore === null || surplus > bestScore) {
        bestScore = surplus;
        bestConfig = preset.cabinConfig;
      }
    }

    if (bestConfig !== undefined) {
      return bestConfig;
    }
  }

  return undefined;
}

export interface ScoredAircraftForCorridor {
  readonly aircraftType: AircraftTypeFixture;
  readonly optimalCabinConfig: AircraftCabinConfig | undefined;
  readonly recommendedRepeatsPerDay: number;
  readonly recommendedWeekdays: readonly number[];
  readonly singleRunCycleMinutes: number;
  readonly legDwellMinutesPerRun: readonly number[];
  readonly netWeeklySurplusAfterSpilloverCents: bigint;
  readonly fleetSpilloverPenaltyCents: bigint;
}

/**
 * Ranks candidate aircraft acquisitions for a target symmetric stop chain `[S_1, ..., S_K]`,
 * incorporating:
 * 1. `@airline-tycoon/shared` `evaluateMarginalAircraftCommonalityImpact` + exact fleet-wide
 *    `(F, M, C)` maintenance & crew cost spillover across existing delivered block hours,
 * 2. `BuyAircraft` `staffProficiencyBps` headcount dilution & cockpit-complexity drag,
 * 3. Optimal 4-cabin `AircraftCabinConfig` and multi-run `repeatsPerDay` (`1..6` within `<= 1,440m`).
 */
export function rankCommonalityAwareAircraftForCorridor(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
  readonly catalog: CatalogIndex;
  readonly baseId: AirportId;
  readonly stopAirportIds: readonly AirportId[];
  readonly underservedBiDemand: bigint;
  readonly fleetCostBase: ExistingFleetCostBase;
  readonly maxPurchasePriceCents: bigint;
  readonly policyOverride?: AirlinePolicyState;
}): readonly ScoredAircraftForCorridor[] {
  const {
    state,
    airlineId,
    catalog,
    baseId,
    stopAirportIds,
    underservedBiDemand,
    fleetCostBase,
    maxPurchasePriceCents,
  } = params;

  const baseAirport = catalog.airports.get(baseId);
  if (!baseAirport || stopAirportIds.length < 2) return [];

  const airline = state.airlines[airlineId];
  const policy = params.policyOverride ?? getEffectiveAirlinePolicy(airline);
  const rawPremBps = getEffectivePremiumnessReputationBps(airline);
  const premBps =
    fleetCostBase.activeAircraftTypes.length === 0
      ? policy.economyLuggagePolicy === 'unbundled_bag_fees' &&
        policy.economyMealPolicy === 'buy_on_board'
        ? Math.min(rawPremBps, 3_200)
        : policy.economyLuggagePolicy === 'checked_bag_included' &&
            policy.economyMealPolicy === 'hot_meals_haul_scaled'
          ? Math.max(rawPremBps, 7_400)
          : rawPremBps
      : rawPremBps;
  const satBps = getEffectiveSatisfactionReputationBps(airline);
  const currProfBps = getEffectiveStaffProficiencyBps(airline);
  const salaryMultBps = BigInt(SALARY_TIER_SUMMARY_SPECS[policy.salaryTier].salaryTierMultiplierBps);

  let requiresHighPlateau = false;
  for (const sId of stopAirportIds) {
    const apt = catalog.airports.get(sId);
    if (apt && isHighPlateauAirport(apt)) {
      requiresHighPlateau = true;
      break;
    }
  }

  // Expand symmetric directed leg pairs for 1 run: S_1 -> ... -> S_K -> ... -> S_1
  const legPairs: [AirportId, AirportId][] = [];
  for (let i = 0; i + 1 < stopAirportIds.length; i += 1) {
    const a = stopAirportIds[i];
    const b = stopAirportIds[i + 1];
    if (a && b) legPairs.push([a, b]);
  }
  for (let i = stopAirportIds.length - 1; i > 0; i -= 1) {
    const a = stopAirportIds[i];
    const b = stopAirportIds[i - 1];
    if (a && b) legPairs.push([a, b]);
  }

  let maxLegDistanceMeters = 0;
  for (const [origId, destId] of legPairs) {
    const d = Number(catalog.getPairDistanceMeters(origId, destId));
    if (d > maxLegDistanceMeters) {
      maxLegDistanceMeters = d;
    }
  }

  const stopAirports: AirportFixture[] = [];
  for (const sId of stopAirportIds) {
    const sApt = catalog.airports.get(sId);
    if (!sApt) return [];
    stopAirports.push(sApt);
  }

  const cabinFaresByLeg = legPairs.map(([o, d]) =>
    computeInitialCabinFaresCents({
      catalog,
      originId: o,
      destinationId: d,
      policy,
      premiumnessReputationBps: premBps,
      satisfactionReputationBps: satBps,
    }),
  );

  const candidateTypes = getCommonalityAwareCandidateAircraftTypes({
    catalog,
    fleetCostBase,
    requiresHighPlateau,
  });

  const isUnbundledPolicy =
    policy.economyLuggagePolicy === 'unbundled_bag_fees' &&
    policy.economyMealPolicy === 'buy_on_board';

  const scored: ScoredAircraftForCorridor[] = [];

  for (const acType of candidateTypes) {
    const price = BigInt(acType.purchasePriceCents);
    if (price > maxPurchasePriceCents) continue;

    // Fast integer max-range guard before Breguet/WAT/commonality checks
    const maxNominalOrFuelRange: number = acType.maxFuelRangeMeters ?? acType.rangeMeters;
    if (maxNominalOrFuelRange < maxLegDistanceMeters) continue;

    // Hard High-Plateau & airfield compatibility guard across all stops
    let stopIncompatible = validateAirportAircraftCompatibility(baseAirport, acType) !== null;
    if (!stopIncompatible) {
      for (const sApt of stopAirports) {
        if (
          validateAirportAircraftCompatibility(sApt, acType) !== null ||
          isAircraftHighPlateauUncertifiedForAirport(sApt, acType)
        ) {
          stopIncompatible = true;
          break;
        }
      }
    }
    if (stopIncompatible) continue;

    // Compute 5m-quantized turnaround with +15m operational reliability slack (capped <= 180m for 3-stop intermediate through-eligibility)
    const targetSlack = acType.turnaroundMinutes <= 45 ? 15 : 20;
    const baseDwell = ceilToFive(acType.turnaroundMinutes + targetSlack);
    const interDwell =
      stopAirportIds.length >= 3
        ? Math.min(180, Math.max(ceilToFive(acType.turnaroundMinutes + 10), baseDwell))
        : baseDwell;
    if (stopAirportIds.length >= 3 && interDwell > 180) {
      continue;
    }

    let singleRunBlockSum = 0;
    let maxLegBlockMinutes = 0;
    const legDwellMinutesPerRun: number[] = [];
    for (let i = 0; i < legPairs.length; i += 1) {
      const pair = legPairs[i];
      if (!pair) continue;
      const dist = catalog.getPairDistanceMeters(pair[0], pair[1]);
      const legBlock = computeLegBlockMinutes(dist, acType.cruiseKmh);
      singleRunBlockSum += legBlock;
      if (legBlock > maxLegBlockMinutes) {
        maxLegBlockMinutes = legBlock;
      }
      const isReturnToBase = i === legPairs.length - 1;
      legDwellMinutesPerRun.push(isReturnToBase ? baseDwell : interDwell);
    }
    const singleRunCycleMinutes =
      singleRunBlockSum + legDwellMinutesPerRun.reduce((acc, v) => acc + v, 0);

    // Determine activeWeekdays & repeatsPerDay (R <= 6 for 2-stop shuttles; R = 1 for 3-stop through-lines)
    const needWeeklyMaintGap = state.settings.clockMode !== 'realtime';
    let activeWeekdays: readonly number[] = [0, 1, 2, 3, 4, 5, 6];
    let maxPracticalRuns = 1;
    if (singleRunCycleMinutes > 1_440) {
      if (singleRunCycleMinutes <= 2_880) {
        activeWeekdays = [0, 2, 4]; // 48h spacing for >24h intercontinental rotations
      } else {
        continue;
      }
    } else if (needWeeklyMaintGap && singleRunCycleMinutes > 1_020) {
      // In weekly clockMode, leave Sunday open so base maintenance >= 420m is satisfied
      activeWeekdays = [0, 1, 2, 3, 4, 5];
    } else if (stopAirportIds.length === 2) {
      const hardMax = computeMaxRepeatsPerDay(singleRunCycleMinutes);
      const dailyCapMinutes = needWeeklyMaintGap ? 1_020 : 1_260;
      const practicalCap = Math.max(1, Math.floor(dailyCapMinutes / singleRunCycleMinutes));
      maxPracticalRuns = Math.min(6, hardMax, practicalCap);
    }

    // Pre-validate physical leg feasibility ONCE per `(acType, legPairs)` outside `runCandidates`!
    const realPhysics = hasRealAircraftPhysics(acType);
    let prevalidatedPools: readonly (readonly CandidateCabinPreset[])[] | null = null;
    if (realPhysics) {
      const feasiblePresets = generateCandidateCabinPresets(acType).filter((preset) =>
        isCabinConfigFeasibleForLegs({
          catalog,
          aircraftType: acType,
          cabinConfig: preset.cabinConfig,
          legPairs,
        }),
      );
      if (feasiblePresets.length === 0) {
        continue;
      }
      const coherentFeasible = feasiblePresets.filter((preset) => {
        if (
          maxLegBlockMinutes < 165 &&
          (preset.kind === 'trunk_three_class_lie_flat' || preset.kind === 'flagship_four_class')
        ) {
          return false;
        }
        if (
          isUnbundledPolicy &&
          preset.kind !== 'high_density_slimline' &&
          preset.kind !== 'all_standard_economy'
        ) {
          return false;
        }
        return true;
      });
      prevalidatedPools =
        coherentFeasible.length > 0 ? [coherentFeasible] : [feasiblePresets];
    } else if (
      !isCabinConfigFeasibleForLegs({
        catalog,
        aircraftType: acType,
        cabinConfig: undefined,
        legPairs,
      })
    ) {
      continue;
    }

    const impact = evaluateMarginalAircraftCommonalityImpact(
      fleetCostBase.activeAircraftTypes,
      acType,
    );

    const dirWeeklyDemand = Number(divRoundHalfAwayFromZero(underservedBiDemand, 2n));
    const approxSeats = Math.max(12, acType.economySeats);
    const desiredRuns =
      stopAirportIds.length === 2 && maxPracticalRuns > 1
        ? Math.max(
            1,
            Math.min(
              maxPracticalRuns,
              Math.round(dirWeeklyDemand / Math.max(1, activeWeekdays.length * approxSeats * 0.85)),
            ),
          )
        : 1;

    // Test desiredRuns and adjacent run counts so both load factor and daily utilization optimize jointly
    const runCandidateSet = new Set<number>([desiredRuns]);
    if (stopAirportIds.length === 2 && maxPracticalRuns >= 2) {
      if (desiredRuns > 1) runCandidateSet.add(desiredRuns - 1);
      if (desiredRuns < maxPracticalRuns) runCandidateSet.add(desiredRuns + 1);
    }
    const runCandidates = [...runCandidateSet].sort((a, b) => a - b);

    let bestRuns = 1;
    let bestCabin: AircraftCabinConfig | undefined;
    let bestRouteSurplus: bigint | null = null;

    for (const rCand of runCandidates) {
      const weeklyFreq = activeWeekdays.length * rCand;
      let optCabin: AircraftCabinConfig | undefined;
      let routeSurplus: bigint | null = null;

      if (realPhysics && prevalidatedPools !== null) {
        for (const pool of prevalidatedPools) {
          for (const preset of pool) {
            const s = estimateCorridorCabinWeeklySurplusCents({
              catalog,
              aircraftType: acType,
              cabinConfig: preset.cabinConfig,
              legPairs,
              weeklyFrequenciesPerLeg: weeklyFreq,
              underservedBiDemand,
              policy,
              premiumnessReputationBps: premBps,
              satisfactionReputationBps: satBps,
              maintMultiplierBps: impact.after.maintCommonalityMultiplierBps,
              crewMultiplierBps: impact.after.crewCommonalityMultiplierBps,
              cabinFaresByLeg,
            });
            if (routeSurplus === null || s > routeSurplus) {
              routeSurplus = s;
              optCabin = preset.cabinConfig;
            }
          }
          if (optCabin !== undefined) break;
        }
        if (optCabin === undefined || routeSurplus === null) {
          continue;
        }
      } else {
        optCabin = undefined;
        routeSurplus = estimateCorridorCabinWeeklySurplusCents({
          catalog,
          aircraftType: acType,
          cabinConfig: undefined,
          legPairs,
          weeklyFrequenciesPerLeg: weeklyFreq,
          underservedBiDemand,
          policy,
          premiumnessReputationBps: premBps,
          satisfactionReputationBps: satBps,
          maintMultiplierBps: impact.after.maintCommonalityMultiplierBps,
          crewMultiplierBps: impact.after.crewCommonalityMultiplierBps,
          cabinFaresByLeg,
        });
      }

      const refitAmortizedCents =
        optCabin && realPhysics && shouldEmitCabinReconfiguration(acType, optCabin, undefined)
          ? divRoundHalfAwayFromZero(
              computeCabinRefitCostCents(getDefaultAircraftCabinConfig(acType), optCabin, acType),
              52n,
            )
          : 0n;

      const netForRuns = routeSurplus - refitAmortizedCents;
      if (bestRouteSurplus === null || netForRuns > bestRouteSurplus) {
        bestRouteSurplus = netForRuns;
        bestRuns = rCand;
        bestCabin = optCabin ?? undefined;
      }
    }

    if (bestRouteSurplus === null) {
      continue;
    }

    // Fleet-wide (F, M, C) maintenance & crew spillover across ALL existing scheduled block hours!
    const maintSpilloverCents = divRoundHalfAwayFromZero(
      BigInt(impact.maintDeltaBps) * fleetCostBase.weeklyBaseMaintCents,
      10_000n,
    );
    const crewSpilloverCents = divRoundHalfAwayFromZero(
      BigInt(impact.crewDeltaBps) * fleetCostBase.weeklyBaseCrewCents * salaryMultBps,
      100_000_000n,
    );

    // Headcount proficiency dilution & cockpit-complexity drag valuation
    const postDeliveryProfBps = computeDeliveryDilutedProficiencyBps({
      state,
      airlineId,
      newAircraftType: acType,
      catalog,
    });
    const beforeTargetProfBps = computeEffectiveTargetProficiencyBps(
      policy.salaryTier,
      impact.before.activeMaintenanceFamilyCount,
      impact.before.activeCockpitGroupCount,
    );
    const afterTargetProfBps = computeEffectiveTargetProficiencyBps(
      policy.salaryTier,
      impact.after.activeMaintenanceFamilyCount,
      impact.after.activeCockpitGroupCount,
    );
    const profDropBps = Math.max(0, currProfBps - postDeliveryProfBps);
    const steadyProfDragBps =
      impact.before.activeAircraftCount > 0
        ? Math.max(0, beforeTargetProfBps - afterTargetProfBps)
        : 0;
    const dilutionPenaltyCents = divRoundHalfAwayFromZero(
      BigInt(profDropBps + steadyProfDragBps * 2) *
        (fleetCostBase.weeklyBaseCrewCents + BigInt(acType.crewCentsPerBlockHour) * 10n),
      25_000n,
    );

    const fleetSpilloverPenaltyCents =
      maintSpilloverCents + crewSpilloverCents + dilutionPenaltyCents;
    const netWeeklySurplusAfterSpilloverCents = bestRouteSurplus - fleetSpilloverPenaltyCents;

    scored.push({
      aircraftType: acType,
      optimalCabinConfig: bestCabin,
      recommendedRepeatsPerDay: bestRuns,
      recommendedWeekdays: activeWeekdays,
      singleRunCycleMinutes,
      legDwellMinutesPerRun,
      netWeeklySurplusAfterSpilloverCents,
      fleetSpilloverPenaltyCents,
    });
  }

  scored.sort((a, b) => {
    if (a.netWeeklySurplusAfterSpilloverCents !== b.netWeeklySurplusAfterSpilloverCents) {
      return a.netWeeklySurplusAfterSpilloverCents > b.netWeeklySurplusAfterSpilloverCents
        ? -1
        : 1;
    }
    return compareCodepoint(a.aircraftType.id, b.aircraftType.id);
  });

  return scored;
}

const CANDIDATE_POLICY_POSTURES: readonly AirlinePolicyState[] = [
  {
    salaryTier: 'lean',
    economyLuggagePolicy: 'unbundled_bag_fees',
    economyMealPolicy: 'buy_on_board',
    premiumCabinServiceStandard: 'standard',
  },
  {
    salaryTier: 'standard',
    economyLuggagePolicy: 'unbundled_bag_fees',
    economyMealPolicy: 'buy_on_board',
    premiumCabinServiceStandard: 'standard',
  },
  {
    salaryTier: 'standard',
    economyLuggagePolicy: 'carry_on_included',
    economyMealPolicy: 'snacks_and_drinks',
    premiumCabinServiceStandard: 'standard',
  },
  {
    salaryTier: 'standard',
    economyLuggagePolicy: 'checked_bag_included',
    economyMealPolicy: 'snacks_and_drinks',
    premiumCabinServiceStandard: 'standard',
  },
  {
    salaryTier: 'competitive',
    economyLuggagePolicy: 'checked_bag_included',
    economyMealPolicy: 'snacks_and_drinks',
    premiumCabinServiceStandard: 'standard',
  },
  {
    salaryTier: 'competitive',
    economyLuggagePolicy: 'checked_bag_included',
    economyMealPolicy: 'hot_meals_haul_scaled',
    premiumCabinServiceStandard: 'standard',
  },
  {
    salaryTier: 'competitive',
    economyLuggagePolicy: 'checked_bag_included',
    economyMealPolicy: 'hot_meals_haul_scaled',
    premiumCabinServiceStandard: 'signature',
  },
  {
    salaryTier: 'premier',
    economyLuggagePolicy: 'checked_bag_included',
    economyMealPolicy: 'hot_meals_haul_scaled',
    premiumCabinServiceStandard: 'signature',
  },
] as const;

export function areAirlinePoliciesEqual(a: AirlinePolicyState, b: AirlinePolicyState): boolean {
  return (
    a.salaryTier === b.salaryTier &&
    a.economyLuggagePolicy === b.economyLuggagePolicy &&
    a.economyMealPolicy === b.economyMealPolicy &&
    a.premiumCabinServiceStandard === b.premiumCabinServiceStandard
  );
}

export function isAirlinePolicyCooldownReady(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
  readonly effectiveMinute: SimMinute;
}): boolean {
  const airline = params.state.airlines[params.airlineId];
  if (!airline) return false;
  if (airline.lastPolicyChangeMinute === undefined) {
    return true;
  }
  return (
    Number(params.effectiveMinute) - Number(airline.lastPolicyChangeMinute) >=
    AIRLINE_POLICY_COOLDOWN_MINUTES
  );
}

/**
 * Scores candidate `(salaryTier, economyLuggagePolicy, economyMealPolicy, premiumCabinServiceStandard)`
 * postures against either:
 * - the airline's live fleet cabin hardware, stage-length mix, crew cost base, ancillary yield, and catering burn, OR
 * - during initial world seeding (`0` aircraft yet), the home-base reachable OD stage-length & income/tourism profile.
 */
export function selectTopCandidateAirlinePolicies(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
  readonly catalog: CatalogIndex;
  readonly fleetCostBase: ExistingFleetCostBase;
  readonly baseProfile: BaseMarketProfile | null;
  readonly maxCandidates?: number;
}): readonly AirlinePolicyState[] {
  const { state, airlineId, catalog, fleetCostBase, baseProfile } = params;
  const airline = state.airlines[airlineId];
  const currentPolicy = getEffectiveAirlinePolicy(airline);
  const maxOut = params.maxCandidates ?? 2;

  const commonality = computeAirlineFleetCommonality(state, airlineId, catalog);
  const crewCommonalityBps = BigInt(commonality.crewCommonalityMultiplierBps);

  // Derive representative stage & cabin shares from active fleet, or from home-base market structure at seeding
  let repBlockMinutes: number;
  let slimlineShareBps: number;
  let premCabinShareBps: number;
  let weeklyCrewBaseCents: bigint;
  let estWeeklyPax: number;
  let repDistMeters: number;

  if (fleetCostBase.weeklyBlockMinutes > 0 && fleetCostBase.totalSeats > 0) {
    const totBlock = Math.max(1, fleetCostBase.weeklyBlockMinutes);
    repBlockMinutes = Math.round(
      (fleetCostBase.shortBlockMinutes * 85 +
        fleetCostBase.mediumBlockMinutes * 200 +
        fleetCostBase.longBlockMinutes * 440) /
        totBlock,
    );
    repDistMeters = Math.max(350_000, Math.round(((repBlockMinutes - 25) * 820_000) / 60));
    slimlineShareBps = Math.round((fleetCostBase.slimlineSeats * 10_000) / fleetCostBase.totalSeats);
    premCabinShareBps = Math.round(
      (fleetCostBase.premiumCabinSeats * 10_000) / fleetCostBase.totalSeats,
    );
    weeklyCrewBaseCents = fleetCostBase.weeklyBaseCrewCents;
    estWeeklyPax = Math.max(400, Math.round(fleetCostBase.totalSeats * 10));
  } else {
    // Initial seeding (`0` fleet): derive directly from home-base reachable OD market structure!
    const shortShare = baseProfile?.shortHaulDemandShareBps ?? 3_400;
    const medShare = baseProfile?.mediumHaulDemandShareBps ?? 3_300;
    const longShare = baseProfile?.longHaulDemandShareBps ?? 3_300;
    const avgDist = baseProfile?.weightedAvgDistanceMeters ?? 1_500_000;
    const avgInc = baseProfile?.weightedDestIncomeBps ?? 11_000;
    const avgTour = baseProfile?.weightedDestTourismBps ?? 11_000;
    const rwy = baseProfile?.baseLongestRunwayMeters ?? 3_000;

    repDistMeters = Math.max(350_000, avgDist);
    repBlockMinutes = Math.max(55, Math.round((repDistMeters / 1_000 / 810) * 60) + 25);

    const isShortLeisureMarket =
      (shortShare >= 5_200 && longShare <= 1_800 && avgInc < 12_800) ||
      (avgTour >= avgInc + 1_200 && longShare <= 2_200);
    const isLongTrunkHub =
      rwy >= 2_900 && (longShare >= 2_800 || (avgDist >= 2_600_000 && avgInc >= 12_200));

    slimlineShareBps = isShortLeisureMarket ? 9_000 : 0;
    premCabinShareBps = isLongTrunkHub ? 2_400 : medShare >= 4_500 && avgInc >= 12_000 ? 1_200 : 0;
    weeklyCrewBaseCents = isLongTrunkHub ? 8_200_000n : 4_800_000n;
    estWeeklyPax = isShortLeisureMarket ? 3_200 : isLongTrunkHub ? 1_800 : 2_200;
  }

  const econShareBps = Math.max(1_000, 10_000 - premCabinShareBps);
  const peShareBps = Math.round(premCabinShareBps * 0.4);
  const bizShareBps = Math.round(premCabinShareBps * 0.48);
  const econRefFareCents = Number(computeReferenceFareCents(repDistMeters as never));

  const scored: { readonly policy: AirlinePolicyState; readonly weeklySurplusCents: bigint }[] = [];

  for (const cand of CANDIDATE_POLICY_POSTURES) {
    const salSpec = SALARY_TIER_SUMMARY_SPECS[cand.salaryTier];
    const targetProfBps = computeEffectiveTargetProficiencyBps(
      cand.salaryTier,
      Math.max(1, commonality.activeMaintenanceFamilyCount),
      Math.max(1, commonality.activeCockpitGroupCount),
    );

    // Estimate converged steady-state Premiumness & Satisfaction for this policy + hardware mix
    const hwBase =
      slimlineShareBps >= 5_000
        ? 2_800
        : premCabinShareBps >= 2_000
          ? 9_100
          : premCabinShareBps >= 900
            ? 8_000
            : repBlockMinutes <= 140
              ? 7_200
              : 5_200;
    const lugScore =
      cand.economyLuggagePolicy === 'checked_bag_included'
        ? 8_600
        : cand.economyLuggagePolicy === 'carry_on_included'
          ? 5_800
          : 2_000;
    const mealScore =
      cand.economyMealPolicy === 'hot_meals_haul_scaled'
        ? 9_000
        : cand.economyMealPolicy === 'snacks_and_drinks'
          ? repBlockMinutes <= 120
            ? 7_800
            : repBlockMinutes <= 300
              ? 6_200
              : 4_000
          : repBlockMinutes <= 120
            ? 4_200
            : repBlockMinutes <= 300
              ? 2_200
              : 1_000;
    const sigBonus =
      cand.premiumCabinServiceStandard === 'signature' && premCabinShareBps >= 800 ? 800 : 0;
    const softScore = Math.min(10_000, Math.round((lugScore + mealScore) / 2) + sigBonus);
    const rawPrem = Math.round((55 * hwBase + 45 * softScore) / 100);
    const interpCap = 3_500 + Math.round((65 * targetProfBps) / 100);
    const steadyPremBps = Math.max(1_500, Math.min(rawPrem, interpCap, salSpec.proficiencyCapBps));
    const steadySatBps = Math.max(
      4_000,
      Math.min(9_600, Math.round((40 * targetProfBps + 35 * 8_240 + 25 * 8_500) / 100)),
    );

    const econPax = Math.round((estWeeklyPax * econShareBps) / 10_000);
    const pePax = Math.round((estWeeklyPax * peShareBps) / 10_000);
    const bizPax = Math.round((estWeeklyPax * bizShareBps) / 10_000);
    const firstPax = Math.max(0, estWeeklyPax - econPax - pePax - bizPax);

    const crewCostCents = divRoundHalfAwayFromZero(
      weeklyCrewBaseCents * crewCommonalityBps * BigInt(salSpec.salaryTierMultiplierBps),
      100_000_000n,
    );

    const handlingAndCateringCents =
      BigInt(econPax) * computePerPaxHandlingAndCateringCents(cand, repBlockMinutes, 'economy') +
      BigInt(pePax) *
        computePerPaxHandlingAndCateringCents(cand, repBlockMinutes, 'premiumEconomy') +
      BigInt(bizPax) * computePerPaxHandlingAndCateringCents(cand, repBlockMinutes, 'business') +
      BigInt(firstPax) * computePerPaxHandlingAndCateringCents(cand, repBlockMinutes, 'first');

    const ancillaryRevCents =
      BigInt(econPax) * computePerPaxNetAncillaryCents(cand, repBlockMinutes, 'economy') +
      BigInt(pePax) * computePerPaxNetAncillaryCents(cand, repBlockMinutes, 'premiumEconomy');

    // Generalized-cost willingness-to-pay shift across Economy (78% leisure, 20% biz, 2% prem) & Premium cabins (15% leisure, 65% biz, 20% prem)
    const econBrandDelta = computeLegBrandEquivalentFareDeltaCents({
      policy: cand,
      premiumnessReputationBps: steadyPremBps,
      satisfactionReputationBps: steadySatBps,
      blockMinutes: repBlockMinutes,
      cabinClass: 'economy',
    });
    const bizBrandDelta = computeLegBrandEquivalentFareDeltaCents({
      policy: cand,
      premiumnessReputationBps: steadyPremBps,
      satisfactionReputationBps: steadySatBps,
      blockMinutes: repBlockMinutes,
      cabinClass: 'business',
    });

    const econWtpDeltaPerPax = divRoundHalfAwayFromZero(
      -(78n * econBrandDelta[0] + 20n * econBrandDelta[1] + 2n * econBrandDelta[2]),
      100n,
    );
    const premWtpDeltaPerPax = divRoundHalfAwayFromZero(
      -(15n * bizBrandDelta[0] + 65n * bizBrandDelta[1] + 20n * bizBrandDelta[2]),
      100n,
    );

    // Elastic demand/yield capture impact bounded sensibly relative to reference fare
    const wtpValueCents =
      BigInt(econPax) *
        divRoundHalfAwayFromZero(econWtpDeltaPerPax * 65n, 100n) +
      BigInt(pePax + bizPax + firstPax) *
        divRoundHalfAwayFromZero(
          premWtpDeltaPerPax * BigInt(Math.min(140, Math.max(85, Math.round(econRefFareCents / 450)))),
          100n,
        );

    // Penalize incoherent luxury catering when flying 0 premium seats or unbundled fees when flying Lie-Flat/First
    const coherencePenaltyCents =
      (cand.premiumCabinServiceStandard === 'signature' && premCabinShareBps < 600
        ? 600_000n
        : 0n) +
      (cand.economyLuggagePolicy === 'unbundled_bag_fees' && premCabinShareBps >= 1_200
        ? 1_200_000n
        : 0n);

    const weeklySurplusCents =
      ancillaryRevCents +
      wtpValueCents -
      crewCostCents -
      handlingAndCateringCents -
      coherencePenaltyCents;

    scored.push({ policy: cand, weeklySurplusCents });
  }

  scored.sort((a, b) => {
    if (a.weeklySurplusCents !== b.weeklySurplusCents) {
      return a.weeklySurplusCents > b.weeklySurplusCents ? -1 : 1;
    }
    return compareCodepoint(
      `${a.policy.salaryTier}:${a.policy.economyLuggagePolicy}:${a.policy.economyMealPolicy}:${a.policy.premiumCabinServiceStandard}`,
      `${b.policy.salaryTier}:${b.policy.economyLuggagePolicy}:${b.policy.economyMealPolicy}:${b.policy.premiumCabinServiceStandard}`,
    );
  });

  const result: AirlinePolicyState[] = [];
  for (const item of scored) {
    if (areAirlinePoliciesEqual(item.policy, currentPolicy)) {
      // If current policy is already #1 optimal, stop early if result is empty so we don't churn policy!
      if (result.length === 0) {
        break;
      }
      continue;
    }
    result.push(item.policy);
    if (result.length >= maxOut) break;
  }

  return result;
}

export interface SettledCabinTrafficForService {
  readonly departures: number;
  readonly offeredSeats: number;
  readonly boardedPassengers: number;
  readonly netContributionCents: bigint;
  readonly offeredByCabin: Readonly<Record<CabinClass4, number>>;
  readonly boardedByCabin: Readonly<Record<CabinClass4, number>>;
}

/**
 * Aggregates own rolling 7-day (`[simMinute - 10_080, simMinute)`) settled commercial leg metrics
 * per `ServiceId` strictly from the actor-isolated `sandboxState.rollingSettledLegs`.
 */
export function aggregateOwnSettledServiceMetrics(
  sandboxState: WorldState,
  airlineId: AirlineId,
): ReadonlyMap<ServiceId, SettledCabinTrafficForService> {
  const simMinNum = Number(sandboxState.clock.simMinute);
  const cutoff = simMinNum - 10_080;
  const map = new Map<
    ServiceId,
    {
      departures: number;
      offeredSeats: number;
      boardedPassengers: number;
      netContributionCents: bigint;
      offeredByCabin: Record<CabinClass4, number>;
      boardedByCabin: Record<CabinClass4, number>;
    }
  >();

  for (const rec of sandboxState.rollingSettledLegs ?? []) {
    if (rec.airlineId !== airlineId || rec.isFerry === true) continue;
    if (Number(rec.arrivalMinute) < cutoff || Number(rec.arrivalMinute) > simMinNum) continue;

    let entry = map.get(rec.serviceId);
    if (!entry) {
      entry = {
        departures: 0,
        offeredSeats: 0,
        boardedPassengers: 0,
        netContributionCents: 0n,
        offeredByCabin: { economy: 0, premiumEconomy: 0, business: 0, first: 0 },
        boardedByCabin: { economy: 0, premiumEconomy: 0, business: 0, first: 0 },
      };
      map.set(rec.serviceId, entry);
    }

    entry.departures += 1;
    entry.offeredSeats += rec.offeredSeats;
    entry.boardedPassengers += rec.boardedPassengers;
    entry.netContributionCents += rec.legRevenueCents - rec.legOperatingCostCents;

    if (rec.offeredSeatsByCabin) {
      for (const cls of CABIN_CLASS4_ORDER) {
        entry.offeredByCabin[cls] += rec.offeredSeatsByCabin[cls] ?? 0;
      }
    } else {
      entry.offeredByCabin.economy += rec.offeredSeats;
    }

    if (rec.boardedPassengersByCabin) {
      for (const cls of CABIN_CLASS4_ORDER) {
        entry.boardedByCabin[cls] += rec.boardedPassengersByCabin[cls] ?? 0;
      }
    } else {
      entry.boardedByCabin.economy += rec.boardedPassengers;
    }
  }

  return map;
}

/**
 * Tunes each of the 4 cabin fares (`economy`, `premiumEconomy`, `business`, `first`) independently
 * from settled per-cabin load factors (`offeredByCabin` / `boardedByCabin`), allowing an AI carrier
 * to raise Business/First fares when premium cabins fill (`> 82%`) while discounting Economy if
 * coach lags (`< 58%`) — or vice versa — within safe floor/ceiling bounds.
 */
export function tuneCabinFaresFromSettledTraffic(params: {
  readonly catalog: CatalogIndex;
  readonly originId: AirportId;
  readonly destinationId: AirportId;
  readonly currentCabinFares: CabinFaresCents;
  readonly settled: SettledCabinTrafficForService;
  readonly publicCompetitorMinCabinFares?:
    | Partial<Readonly<Record<CabinClass4, bigint>>>
    | undefined;
}): CabinFaresCents | null {
  const { catalog, originId, destinationId, currentCabinFares, settled } = params;
  // Ramp-up observation guard: require at least 3 settled departures before adjusting fares
  if (settled.departures < 3 || settled.offeredSeats <= 0) {
    return null;
  }

  const distMeters = catalog.getPairDistanceMeters(originId, destinationId);
  const refFares = computeCabinReferenceFares(Number(computeReferenceFareCents(distMeters)));

  const boundsByCabin: Readonly<Record<CabinClass4, readonly [number, number]>> = {
    economy: [6_000, 14_000],
    premiumEconomy: [7_200, 15_500],
    business: [7_500, 17_500],
    first: [7_800, 19_000],
  };

  const next: Record<CabinClass4, number> = {
    economy: currentCabinFares.economy ?? refFares.economy,
    premiumEconomy: currentCabinFares.premiumEconomy ?? refFares.premiumEconomy,
    business: currentCabinFares.business ?? refFares.business,
    first: currentCabinFares.first ?? refFares.first,
  };

  let anyMeaningfulChange = false;

  for (const cabin of CABIN_CLASS4_ORDER) {
    const offered = settled.offeredByCabin[cabin];
    const boarded = settled.boardedByCabin[cabin];
    if (offered <= 0) {
      continue;
    }

    const lfBps = Math.round((boarded * 10_000) / offered);
    let factorBps: number;
    if (lfBps >= 9_200) {
      factorBps = 11_100; // +11% when >= 92% full
    } else if (lfBps >= 8_200) {
      factorBps = 10_700; // +7% when 82-92% full
    } else if (lfBps < 3_800) {
      factorBps = 8_900; // -11% when < 38% load
    } else if (lfBps < 5_800) {
      factorBps = 9_300; // -7% when < 58% load
    } else {
      continue;
    }

    const curVal = next[cabin];
    let candidate = Math.round((curVal * factorBps) / 10_000);

    // If discounting and public rival fare is lower, gently step closer to competitor
    const compMin = params.publicCompetitorMinCabinFares?.[cabin];
    if (factorBps < 10_000 && compMin !== undefined && compMin > 0n && Number(compMin) < candidate) {
      candidate = Math.round((candidate * 2 + Number(compMin)) / 3);
    }

    const [floorBps, ceilBps] = boundsByCabin[cabin];
    const refVal = refFares[cabin];
    const floorVal = Math.max(500, Math.round((refVal * floorBps) / 10_000));
    const ceilVal = Math.max(floorVal + 500, Math.round((refVal * ceilBps) / 10_000));
    const clamped = Math.max(floorVal, Math.min(ceilVal, candidate));

    if (Math.abs(clamped - curVal) >= Math.max(150, Math.round(curVal * 0.03))) {
      next[cabin] = clamped;
      anyMeaningfulChange = true;
    }
  }

  if (!anyMeaningfulChange) {
    return null;
  }

  // Enforce ascending monotonicity across the 4 commercial classes
  if (next.premiumEconomy < next.economy + 800) next.premiumEconomy = next.economy + 800;
  if (next.business < next.premiumEconomy + 2_000) next.business = next.premiumEconomy + 2_000;
  if (next.first < next.business + 3_500) next.first = next.business + 3_500;

  return next;
}

/**
 * Helper checking if a Flight Line's existing assigned aircraft has severely mismatched per-cabin
 * load factors or policy mismatch, warranting a schedule-preserving `ReconfigureAircraftCabin`.
 */
export function selectSchedulePreservingCabinRefitForAircraft(params: {
  readonly catalog: CatalogIndex;
  readonly aircraft: AircraftState;
  readonly legPairs: readonly (readonly [AirportId, AirportId])[];
  readonly weeklyFrequenciesPerLeg: number;
  readonly underservedBiDemand: bigint;
  readonly settledAgg: SettledCabinTrafficForService | null;
  readonly policy: AirlinePolicyState;
  readonly premiumnessReputationBps: number;
  readonly satisfactionReputationBps: number;
  readonly maintMultiplierBps: number;
  readonly crewMultiplierBps: number;
  readonly cabinFaresByLeg: readonly CabinFaresCents[];
  readonly availableCashCents: bigint;
}): AircraftCabinConfig | null {
  const { catalog, aircraft, settledAgg } = params;
  const acType = catalog.aircraftTypes.get(aircraft.typeId);
  if (!acType || !hasRealAircraftPhysics(acType)) {
    return null;
  }
  // Require settled observation data (`>= 6` departures) before refitting an operating tail
  if (!settledAgg || settledAgg.departures < 6) {
    return null;
  }

  const currentCabin = resolveAircraftCabinConfig(acType, aircraft.cabinConfig);
  const currentSeats = resolveCabinClass4SeatCounts(acType, currentCabin);

  const econOff = settledAgg.offeredByCabin.economy;
  const econBrd = settledAgg.boardedByCabin.economy;
  const bizOff = settledAgg.offeredByCabin.business + settledAgg.offeredByCabin.first;
  const bizBrd = settledAgg.boardedByCabin.business + settledAgg.boardedByCabin.first;
  const econLfBps = econOff > 0 ? Math.round((econBrd * 10_000) / econOff) : 0;
  const bizLfBps = bizOff > 0 ? Math.round((bizBrd * 10_000) / bizOff) : 0;

  const hasSevereMismatch =
    // Case A: Premium cabins flying mostly empty (< 32% LF) while Economy is spilling (>= 85% LF)
    (bizOff > 0 && bizLfBps < 3_200 && econLfBps >= 8_500) ||
    // Case B: All-coach layout spilling (>= 86% LF) on medium/long-haul where policy supports full-service premium cabins
    (currentSeats.business === 0 &&
      econLfBps >= 8_600 &&
      params.policy.economyLuggagePolicy === 'checked_bag_included') ||
    // Case C: Unbundled low-cost policy operating non-slimline seats on short/medium-haul
    (params.policy.economyLuggagePolicy === 'unbundled_bag_fees' &&
      params.policy.economyMealPolicy === 'buy_on_board' &&
      !currentCabin.sections.some((s) => s.seatClassId === 'slimline_economy'));

  if (!hasSevereMismatch) {
    return null;
  }

  const targetCabin = solveOptimalCabinConfigForCorridor({
    catalog,
    aircraftType: acType,
    legPairs: params.legPairs,
    weeklyFrequenciesPerLeg: params.weeklyFrequenciesPerLeg,
    underservedBiDemand: params.underservedBiDemand,
    policy: params.policy,
    premiumnessReputationBps: params.premiumnessReputationBps,
    satisfactionReputationBps: params.satisfactionReputationBps,
    maintMultiplierBps: params.maintMultiplierBps,
    crewMultiplierBps: params.crewMultiplierBps,
    cabinFaresByLeg: params.cabinFaresByLeg,
  });

  if (!targetCabin || !shouldEmitCabinReconfiguration(acType, targetCabin, currentCabin)) {
    return null;
  }

  const refitCost = computeCabinRefitCostCents(currentCabin, targetCabin, acType);
  if (refitCost * 3n > params.availableCashCents) {
    return null;
  }

  const curSurplus = estimateCorridorCabinWeeklySurplusCents({
    catalog,
    aircraftType: acType,
    cabinConfig: currentCabin,
    legPairs: params.legPairs,
    weeklyFrequenciesPerLeg: params.weeklyFrequenciesPerLeg,
    underservedBiDemand: params.underservedBiDemand,
    policy: params.policy,
    premiumnessReputationBps: params.premiumnessReputationBps,
    satisfactionReputationBps: params.satisfactionReputationBps,
    maintMultiplierBps: params.maintMultiplierBps,
    crewMultiplierBps: params.crewMultiplierBps,
    cabinFaresByLeg: params.cabinFaresByLeg,
  });
  const nextSurplus = estimateCorridorCabinWeeklySurplusCents({
    catalog,
    aircraftType: acType,
    cabinConfig: targetCabin,
    legPairs: params.legPairs,
    weeklyFrequenciesPerLeg: params.weeklyFrequenciesPerLeg,
    underservedBiDemand: params.underservedBiDemand,
    policy: params.policy,
    premiumnessReputationBps: params.premiumnessReputationBps,
    satisfactionReputationBps: params.satisfactionReputationBps,
    maintMultiplierBps: params.maintMultiplierBps,
    crewMultiplierBps: params.crewMultiplierBps,
    cabinFaresByLeg: params.cabinFaresByLeg,
  });

  // Require positive weekly gain with <= 12-week payback so the AI never thrashes cabin layouts
  const gain = nextSurplus - curSurplus;
  if (gain <= 50_000n || (refitCost > 0n && gain * 12n < refitCost)) {
    return null;
  }

  return resolveprimaryOrConfig(targetCabin);
}

function resolveprimaryOrConfig(config: AircraftCabinConfig): AircraftCabinConfig {
  return config;
}

export { resolvePrimaryFareFromCabinFares };
