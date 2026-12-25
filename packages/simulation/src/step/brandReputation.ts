import {
  CABIN_CLASS4_ORDER,
  DEFAULT_AIRLINE_POLICY,
  MINUTES_PER_WEEK,
  SEAT_CLASS_ORDER,
  allocateLargestRemainder,
  asSimMinute,
  canAircraftSupportSeatClass,
  compareCodepoint,
  computeCabinReferenceFareBigInt,
  computeFleetCommonalityMetrics,
  computeMaxSeatsAbreastForClass,
  divRoundHalfAwayFromZero,
  hasRealAircraftPhysics,
  resolveAircraftCabinConfig,
  resolveAircraftCommonality,
  resolveCabinClass4SeatCounts,
  resolveCarrierPositioningMode,
  type AircraftCabinConfig,
  type AircraftTypeFixture,
  type AirlineId,
  type AirlinePolicyState,
  type CabinClass4,
  type FleetCommonalityMetrics,
  type SalaryTier,
  type SeatClassId,
  type SimMinute,
} from '@airline-tycoon/shared';
import { computeReferenceFareCents } from '../demand/cost.js';
import type { CatalogIndex } from '../network/catalog.js';
import {
  getEffectiveAirlinePolicy,
  getEffectivePremiumnessReputationBps,
  getEffectiveSatisfactionReputationBps,
  getEffectiveStaffProficiencyBps,
  type AirlineDisruptionRecord,
  type AirlineState,
  type RollingSettledLegRecord,
  type WorldState,
} from '../world/index.js';

export type HaulDurationBucket = 'short' | 'medium' | 'long';

export interface SalaryTierPhysicsSpec {
  readonly salaryTierMultiplierBps: number;
  readonly targetProficiencyBps: number;
  readonly upwardStepPerWaveBps: number;
  readonly downwardDecayPerWaveBps: number;
  readonly hireProficiencyBps: number;
  readonly proficiencyCapBps: number;
}

/**
 * Authoritative company-wide salary tier table (`ADR 0016 §2.3.1`).
 */
export const SALARY_TIER_PHYSICS: Readonly<Record<SalaryTier, SalaryTierPhysicsSpec>> =
  Object.freeze({
    lean: Object.freeze({
      salaryTierMultiplierBps: 8_800,
      targetProficiencyBps: 5_200,
      upwardStepPerWaveBps: 15,
      downwardDecayPerWaveBps: 25,
      hireProficiencyBps: 4_200,
      proficiencyCapBps: 6_200,
    }),
    standard: Object.freeze({
      salaryTierMultiplierBps: 10_000,
      targetProficiencyBps: 7_000,
      upwardStepPerWaveBps: 18,
      downwardDecayPerWaveBps: 25,
      hireProficiencyBps: 5_200,
      proficiencyCapBps: 8_200,
    }),
    competitive: Object.freeze({
      salaryTierMultiplierBps: 11_400,
      targetProficiencyBps: 8_500,
      upwardStepPerWaveBps: 20,
      downwardDecayPerWaveBps: 25,
      hireProficiencyBps: 6_000,
      proficiencyCapBps: 9_400,
    }),
    premier: Object.freeze({
      salaryTierMultiplierBps: 13_000,
      targetProficiencyBps: 9_700,
      upwardStepPerWaveBps: 22,
      downwardDecayPerWaveBps: 25,
      hireProficiencyBps: 6_600,
      proficiencyCapBps: 10_000,
    }),
  });

/** Pre-trained startup crew reserve weight (~2 mainline narrowbody crews, `ADR 0016 §2.3.3`). */
export const STARTUP_CREW_RESERVE_WEIGHT = 300_000n;

export function resolveHaulDurationBucket(blockMinutes: number): HaulDurationBucket {
  if (blockMinutes <= 120) {
    return 'short';
  }
  if (blockMinutes <= 300) {
    return 'medium';
  }
  return 'long';
}

function divRoundInt(numerator: number, denominator: number): number {
  return Number(divRoundHalfAwayFromZero(BigInt(Math.trunc(numerator)), BigInt(Math.trunc(denominator))));
}

function clampBps(value: number, min = 0, max = 10_000): number {
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

/**
 * Computes active-fleet `(M, F, C)` commonality counts and decoupled basis-point multipliers
 * for `airlineId` on `state` (`ADR 0016 §2.2.3`).
 */
export function computeAirlineFleetCommonality(
  state: Pick<WorldState, 'fleet'>,
  airlineId: AirlineId,
  catalog: Pick<CatalogIndex, 'aircraftTypes'>,
): FleetCommonalityMetrics {
  const activeTypes: (Pick<AircraftTypeFixture, 'id'> & {
    readonly maintenanceFamily?: string | undefined;
    readonly cockpitGroup?: string | undefined;
  })[] = [];

  for (const acId of Object.keys(state.fleet).sort(compareCodepoint)) {
    const ac = state.fleet[acId];
    if (!ac || ac.ownerAirlineId !== airlineId || ac.lifecycle === 'sold') {
      continue;
    }
    const acType = catalog.aircraftTypes.get(ac.typeId);
    activeTypes.push(acType ?? { id: ac.typeId });
  }

  return computeFleetCommonalityMetrics(activeTypes);
}

/**
 * Computes post-delivery `staffProficiencyBps` when `airlineId` takes delivery of `newAircraftType`
 * (`ADR 0016 §2.3.3`):
 * - First aircraft (`W_existing === 0`): zero dilution (`P_new = P_curr`).
 * - Same `maintenanceFamily` (Same Type Rating): `P_new = round((75*P_curr + 25*hireBase)/100)`.
 * - Shared `cockpitGroup` (CCQ / transition training): `P_new = round((55*P_curr + 45*hireBase)/100)`.
 * - Brand-new `cockpitGroup`: `P_new = hireBase`.
 */
export function computeDeliveryDilutedProficiencyBps(params: {
  readonly state: Pick<WorldState, 'airlines' | 'fleet'>;
  readonly airlineId: AirlineId;
  readonly newAircraftType: AircraftTypeFixture;
  readonly catalog: Pick<CatalogIndex, 'aircraftTypes'>;
}): number {
  const { state, airlineId, newAircraftType, catalog } = params;
  const airline = state.airlines[airlineId];
  const pCurr = BigInt(getEffectiveStaffProficiencyBps(airline));
  const policy = getEffectiveAirlinePolicy(airline);
  const hireBase = BigInt(SALARY_TIER_PHYSICS[policy.salaryTier].hireProficiencyBps);

  let wExisting = 0n;
  const priorFamilies = new Set<string>();
  const priorCockpits = new Set<string>();

  for (const acId of Object.keys(state.fleet).sort(compareCodepoint)) {
    const ac = state.fleet[acId];
    if (!ac || ac.ownerAirlineId !== airlineId || ac.lifecycle === 'sold') {
      continue;
    }
    const acType = catalog.aircraftTypes.get(ac.typeId);
    if (acType) {
      wExisting += BigInt(Math.max(0, acType.crewCentsPerBlockHour));
      const comm = resolveAircraftCommonality(acType);
      priorFamilies.add(comm.maintenanceFamily);
      priorCockpits.add(comm.cockpitGroup);
    } else {
      const comm = resolveAircraftCommonality({ id: ac.typeId });
      priorFamilies.add(comm.maintenanceFamily);
      priorCockpits.add(comm.cockpitGroup);
    }
  }

  if (wExisting <= 0n) {
    return clampBps(Number(pCurr));
  }

  const wNew = BigInt(Math.max(0, newAircraftType.crewCentsPerBlockHour));
  if (wNew <= 0n) {
    return clampBps(Number(pCurr));
  }

  const newComm = resolveAircraftCommonality(newAircraftType);
  let pNew: bigint;
  if (priorFamilies.has(newComm.maintenanceFamily)) {
    pNew = divRoundHalfAwayFromZero(75n * pCurr + 25n * hireBase, 100n);
  } else if (priorCockpits.has(newComm.cockpitGroup)) {
    pNew = divRoundHalfAwayFromZero(55n * pCurr + 45n * hireBase, 100n);
  } else {
    pNew = hireBase;
  }

  const existingPlusReserve = wExisting + STARTUP_CREW_RESERVE_WEIGHT;
  const denom = existingPlusReserve + wNew;
  const nextRaw = Number(
    divRoundHalfAwayFromZero(existingPlusReserve * pCurr + wNew * pNew, denom),
  );
  return clampBps(nextRaw, 2_000, 10_000);
}

/**
 * Steps `staffProficiencyBps` across `waveCount` `360m` waves toward `effectiveTargetBps`
 * accounting for multi-cockpit simulator/training fragmentation (`ADR 0016 §2.3.2`).
 */
export function stepStaffProficiencyWave(params: {
  readonly currentProficiencyBps: number;
  readonly salaryTier: SalaryTier;
  readonly activeMaintenanceFamilyCount: number;
  readonly activeCockpitGroupCount: number;
  readonly waveCount?: number;
}): number {
  const spec = SALARY_TIER_PHYSICS[params.salaryTier];
  const f = Math.max(0, Math.trunc(params.activeMaintenanceFamilyCount));
  const c = Math.max(0, Math.min(f, Math.trunc(params.activeCockpitGroupCount)));
  const cockpitDrag = 150 * Math.max(0, c - 1) + 40 * Math.max(0, f - c);
  const effectiveTargetBps = Math.max(2_500, spec.targetProficiencyBps - cockpitDrag);

  const waves = Math.max(1, Math.trunc(params.waveCount ?? 1));
  let cur = clampBps(params.currentProficiencyBps);
  for (let i = 0; i < waves; i += 1) {
    if (cur < effectiveTargetBps) {
      cur = Math.min(effectiveTargetBps, cur + spec.upwardStepPerWaveBps);
    } else if (cur > effectiveTargetBps) {
      cur = Math.max(effectiveTargetBps, cur - spec.downwardDecayPerWaveBps);
    } else {
      break;
    }
  }
  return clampBps(cur);
}

/**
 * Resolves per-cabin boarded passenger counts summing to `boardedPassengers`.
 * Uses explicit `boardedPassengersByCabin` when provided (assigning any residual seats to `economy`),
 * and otherwise distributes `boardedPassengers` proportionally across configured cabin capacities.
 */
export function resolveBoardedPassengersByCabin(params: {
  readonly boardedPassengers: number;
  readonly boardedPassengersByCabin?: Partial<Readonly<Record<CabinClass4, number>>> | undefined;
  readonly aircraftType: AircraftTypeFixture;
  readonly cabinConfig?: AircraftCabinConfig | undefined;
}): Readonly<Record<CabinClass4, number>> {
  const totalBoarded = Math.max(0, Math.trunc(params.boardedPassengers));
  if (totalBoarded === 0) {
    return { economy: 0, premiumEconomy: 0, business: 0, first: 0 };
  }

  if (params.boardedPassengersByCabin !== undefined) {
    const out: Record<CabinClass4, number> = {
      economy: 0,
      premiumEconomy: 0,
      business: 0,
      first: 0,
    };
    let sum = 0;
    for (const cls of CABIN_CLASS4_ORDER) {
      const val = Math.max(0, Math.trunc(params.boardedPassengersByCabin[cls] ?? 0));
      out[cls] = val;
      sum += val;
    }
    if (sum < totalBoarded) {
      out.economy += totalBoarded - sum;
    } else if (sum > totalBoarded) {
      let excess = sum - totalBoarded;
      for (const cls of CABIN_CLASS4_ORDER) {
        if (excess <= 0) break;
        const trim = Math.min(out[cls], excess);
        out[cls] -= trim;
        excess -= trim;
      }
    }
    return out;
  }

  const seatsByCabin = resolveCabinClass4SeatCounts(params.aircraftType, params.cabinConfig);
  const items = CABIN_CLASS4_ORDER.filter((cls) => seatsByCabin[cls] > 0).map((cls) => ({
    id: cls,
    weight: BigInt(seatsByCabin[cls]),
  }));
  if (items.length <= 1) {
    const onlyCabin = items[0]?.id ?? 'economy';
    return {
      economy: onlyCabin === 'economy' ? totalBoarded : 0,
      premiumEconomy: onlyCabin === 'premiumEconomy' ? totalBoarded : 0,
      business: onlyCabin === 'business' ? totalBoarded : 0,
      first: onlyCabin === 'first' ? totalBoarded : 0,
    };
  }

  const allocated = allocateLargestRemainder(BigInt(totalBoarded), items);
  const out: Record<CabinClass4, number> = {
    economy: 0,
    premiumEconomy: 0,
    business: 0,
    first: 0,
  };
  for (const entry of allocated) {
    out[entry.id as CabinClass4] = Number(entry.allocated);
  }
  return out;
}

/**
 * Duration- and cabin-scaled per-boarded-passenger ground handling & catering cost (`ADR 0016 §2.4.2`).
 */
export function computePerPaxHandlingAndCateringCents(
  policy: AirlinePolicyState,
  blockMinutes: number,
  cabinClass: CabinClass4,
): bigint {
  const bucket = resolveHaulDurationBucket(blockMinutes);

  const baseHandling =
    cabinClass === 'economy'
      ? 1_100n
      : cabinClass === 'premiumEconomy'
        ? 1_300n
        : cabinClass === 'business'
          ? 1_800n
          : 2_600n;

  const luggageHandling =
    cabinClass === 'economy' || cabinClass === 'premiumEconomy'
      ? policy.economyLuggagePolicy === 'checked_bag_included'
        ? 400n
        : policy.economyLuggagePolicy === 'carry_on_included'
          ? 150n
          : 0n
      : 0n;

  let catering: bigint;
  if (cabinClass === 'economy') {
    if (policy.economyMealPolicy === 'buy_on_board') {
      catering = bucket === 'short' ? 50n : bucket === 'medium' ? 80n : 120n;
    } else if (policy.economyMealPolicy === 'snacks_and_drinks') {
      catering = bucket === 'short' ? 220n : bucket === 'medium' ? 380n : 550n;
    } else {
      catering = bucket === 'short' ? 280n : bucket === 'medium' ? 950n : 1_850n;
    }
  } else if (cabinClass === 'premiumEconomy') {
    if (policy.economyMealPolicy === 'buy_on_board') {
      catering = bucket === 'short' ? 250n : bucket === 'medium' ? 500n : 950n;
    } else if (policy.economyMealPolicy === 'snacks_and_drinks') {
      catering = bucket === 'short' ? 320n : bucket === 'medium' ? 680n : 1_200n;
    } else {
      catering = bucket === 'short' ? 400n : bucket === 'medium' ? 1_250n : 2_350n;
    }
  } else if (cabinClass === 'business') {
    if (policy.premiumCabinServiceStandard === 'signature') {
      catering = bucket === 'short' ? 1_250n : bucket === 'medium' ? 3_300n : 6_400n;
    } else {
      catering = bucket === 'short' ? 900n : bucket === 'medium' ? 2_400n : 4_600n;
    }
  } else {
    if (policy.premiumCabinServiceStandard === 'signature') {
      catering = bucket === 'short' ? 2_500n : bucket === 'medium' ? 6_200n : 11_800n;
    } else {
      catering = bucket === 'short' ? 1_800n : bucket === 'medium' ? 4_500n : 8_500n;
    }
  }

  return baseHandling + luggageHandling + catering;
}

export function computeLegHandlingAndCateringCostCents(params: {
  readonly policy: AirlinePolicyState;
  readonly blockMinutes: number;
  readonly boardedPassengers: number;
  readonly boardedPassengersByCabin?: Partial<Readonly<Record<CabinClass4, number>>> | undefined;
  readonly aircraftType: AircraftTypeFixture;
  readonly cabinConfig?: AircraftCabinConfig | undefined;
}): bigint {
  if (params.boardedPassengers <= 0) {
    return 0n;
  }
  const byCabin = resolveBoardedPassengersByCabin(params);
  let total = 0n;
  for (const cls of CABIN_CLASS4_ORDER) {
    const count = byCabin[cls];
    if (count > 0) {
      total +=
        BigInt(count) * computePerPaxHandlingAndCateringCents(params.policy, params.blockMinutes, cls);
    }
  }
  return total;
}

/**
 * Per-boarded-passenger net ancillary revenue (checked bags, seat selection, buy-on-board)
 * settled upon leg arrival (`ADR 0016 §2.4.3`).
 */
export function computePerPaxNetAncillaryCents(
  policy: AirlinePolicyState,
  blockMinutes: number,
  cabinClass: CabinClass4,
): bigint {
  if (cabinClass === 'business' || cabinClass === 'first') {
    return 0n;
  }
  const bucket = resolveHaulDurationBucket(blockMinutes);

  let bagBase = 0n;
  if (policy.economyLuggagePolicy === 'unbundled_bag_fees') {
    bagBase = bucket === 'short' ? 1_800n : bucket === 'medium' ? 2_500n : 3_400n;
  } else if (policy.economyLuggagePolicy === 'carry_on_included') {
    bagBase = bucket === 'short' ? 750n : bucket === 'medium' ? 1_200n : 1_800n;
  }

  let fnbBase = 0n;
  if (policy.economyMealPolicy === 'buy_on_board') {
    fnbBase = bucket === 'short' ? 350n : bucket === 'medium' ? 700n : 1_100n;
  } else if (policy.economyMealPolicy === 'snacks_and_drinks') {
    fnbBase = bucket === 'short' ? 0n : bucket === 'medium' ? 300n : 550n;
  }

  if (cabinClass === 'economy') {
    return bagBase + fnbBase;
  }
  // `premiumEconomy`: 50% bag/seat ancillary + 40% buy-on-board ancillary.
  const peBag = divRoundHalfAwayFromZero(bagBase * 50n, 100n);
  const peFnb = divRoundHalfAwayFromZero(fnbBase * 40n, 100n);
  return peBag + peFnb;
}

export function computeLegAncillaryRevenueCents(params: {
  readonly policy: AirlinePolicyState;
  readonly blockMinutes: number;
  readonly boardedPassengers: number;
  readonly boardedPassengersByCabin?: Partial<Readonly<Record<CabinClass4, number>>> | undefined;
  readonly aircraftType: AircraftTypeFixture;
  readonly cabinConfig?: AircraftCabinConfig | undefined;
}): bigint {
  if (params.boardedPassengers <= 0) {
    return 0n;
  }
  const byCabin = resolveBoardedPassengersByCabin(params);
  let total = 0n;
  for (const cls of CABIN_CLASS4_ORDER) {
    const count = byCabin[cls];
    if (count > 0) {
      total += BigInt(count) * computePerPaxNetAncillaryCents(params.policy, params.blockMinutes, cls);
    }
  }
  return total;
}

/**
 * Computes per-leg cohort-specific (`[leisure, business, premium]`) generalized-cost adjustments
 * in fare-equivalent integer cents (`ADR 0016 §2.4.4 & §2.5.3`):
 * 1. Perceived ancillary fee friction (`+45% / +115% / +145%` of expected ancillary fee)
 * 2. Meal & soft-product generalized-cost delta
 * 3. Haul-scaled `Premiumness` (`-8 / -65 / -125 c/pt`) and `Satisfaction` (`-42 / -80 / -110 c/pt`, `1.35x` below `7,000 bps`).
 */
export function computeLegBrandEquivalentFareDeltaCents(params: {
  readonly policy: AirlinePolicyState;
  readonly premiumnessReputationBps: number;
  readonly satisfactionReputationBps: number;
  readonly blockMinutes: number;
  readonly cabinClass: CabinClass4;
}): readonly [bigint, bigint, bigint] {
  const { policy, blockMinutes, cabinClass } = params;
  const bucket = resolveHaulDurationBucket(blockMinutes);

  // 1. Ancillary fee friction
  const expectedAnc = computePerPaxNetAncillaryCents(policy, blockMinutes, cabinClass);
  const ancLeisure = divRoundHalfAwayFromZero(expectedAnc * 45n, 100n);
  const ancBusiness = divRoundHalfAwayFromZero(expectedAnc * 115n, 100n);
  const ancPremium = divRoundHalfAwayFromZero(expectedAnc * 145n, 100n);

  // 2. Meal & soft-product delta
  let mealLeisure = 0n;
  let mealBusiness = 0n;
  let mealPremium = 0n;

  if (cabinClass === 'economy' || cabinClass === 'premiumEconomy') {
    let rawL: bigint;
    let rawB: bigint;
    let rawP: bigint;
    if (policy.economyMealPolicy === 'buy_on_board') {
      if (bucket === 'short') {
        rawL = 0n;
        rawB = 400n;
        rawP = 700n;
      } else if (bucket === 'medium') {
        rawL = 350n;
        rawB = 1_400n;
        rawP = 2_200n;
      } else {
        rawL = 1_400n;
        rawB = 3_600n;
        rawP = 5_200n;
      }
    } else if (policy.economyMealPolicy === 'snacks_and_drinks') {
      if (bucket === 'short') {
        rawL = -100n;
        rawB = -150n;
        rawP = -200n;
      } else if (bucket === 'medium') {
        rawL = 0n;
        rawB = 350n;
        rawP = 650n;
      } else {
        rawL = 500n;
        rawB = 1_500n;
        rawP = 2_400n;
      }
    } else {
      // 'hot_meals_haul_scaled'
      if (bucket === 'short') {
        rawL = -150n;
        rawB = -350n;
        rawP = -500n;
      } else if (bucket === 'medium') {
        rawL = -300n;
        rawB = -700n;
        rawP = -1_000n;
      } else {
        rawL = -450n;
        rawB = -1_000n;
        rawP = -1_500n;
      }
    }
    if (cabinClass === 'premiumEconomy') {
      mealLeisure = divRoundHalfAwayFromZero(rawL, 2n);
      mealBusiness = divRoundHalfAwayFromZero(rawB, 2n);
      mealPremium = divRoundHalfAwayFromZero(rawP, 2n);
    } else {
      mealLeisure = rawL;
      mealBusiness = rawB;
      mealPremium = rawP;
    }
  } else if (policy.premiumCabinServiceStandard === 'signature') {
    if (bucket === 'short') {
      mealLeisure = -200n;
      mealBusiness = -800n;
      mealPremium = -1_600n;
    } else {
      mealLeisure = -400n;
      mealBusiness = -1_600n;
      mealPremium = -3_200n;
    }
  }

  // 3. Reputation terms scaled by haul h_l in [500, 4_000] milli-units (120m = 1_000)
  const rawHaulMilli = Number(
    divRoundHalfAwayFromZero(BigInt(Math.max(1, Math.trunc(blockMinutes))) * 1_000n, 120n),
  );
  const haulMilli = BigInt(Math.max(500, Math.min(4_000, rawHaulMilli)));

  const premBps = clampBps(params.premiumnessReputationBps);
  const satBps = clampBps(params.satisfactionReputationBps);
  const deltaPBps = BigInt(premBps - 5_000);
  const deltaSBps = BigInt(satBps - 7_000);

  const premTerm = (slopeCentsPerPt: bigint): bigint =>
    divRoundHalfAwayFromZero(slopeCentsPerPt * deltaPBps * haulMilli, 100_000n);

  const satTerm = (slopeCentsPerPt: bigint): bigint =>
    deltaSBps < 0n
      ? divRoundHalfAwayFromZero(slopeCentsPerPt * deltaSBps * 135n * haulMilli, 10_000_000n)
      : divRoundHalfAwayFromZero(slopeCentsPerPt * deltaSBps * haulMilli, 100_000n);

  const leisureTotal = ancLeisure + mealLeisure + premTerm(-8n) + satTerm(-42n);
  const businessTotal = ancBusiness + mealBusiness + premTerm(-65n) + satTerm(-80n);
  const premiumTotal = ancPremium + mealPremium + premTerm(-125n) + satTerm(-110n);

  return [leisureTotal, businessTotal, premiumTotal];
}

export interface LegProductScoreEvaluation {
  readonly hardwareScoreBps: number;
  readonly softProductScoreBps: number;
  readonly combinedProductScoreBps: number;
  readonly isNonDilutiveFeeder: boolean;
  readonly isAsymmetricDownwardDilutionTrigger: boolean;
}

interface PracticalEnvelopeFlags {
  readonly canPracticalRegBiz: boolean;
  readonly canPracticalLieFlat: boolean;
  readonly canPracticalFirstSuite: boolean;
}

/**
 * Evaluates physical fuselage envelope capabilities strictly from `canAircraftSupportSeatClass`
 * and `computeMaxSeatsAbreastForClass >= 3` (`ADR 0016 §2.5.1`), with zero `category` checks.
 */
function resolvePracticalEnvelopeFlags(aircraftType: AircraftTypeFixture): PracticalEnvelopeFlags {
  if (hasRealAircraftPhysics(aircraftType)) {
    return {
      canPracticalRegBiz:
        canAircraftSupportSeatClass(aircraftType, 'regional_business') &&
        computeMaxSeatsAbreastForClass(aircraftType, 'regional_business') >= 3,
      canPracticalLieFlat:
        canAircraftSupportSeatClass(aircraftType, 'lie_flat_business') &&
        computeMaxSeatsAbreastForClass(aircraftType, 'lie_flat_business') >= 3,
      canPracticalFirstSuite:
        canAircraftSupportSeatClass(aircraftType, 'first_suite') &&
        computeMaxSeatsAbreastForClass(aircraftType, 'first_suite') >= 3,
    };
  }
  // Legacy synthetic test fixtures lacking `cabinWidthCm`/`cabinLengthCm`: derive purely from seat count (zero `category` checks).
  return {
    canPracticalRegBiz: aircraftType.economySeats >= 40,
    canPracticalLieFlat: aircraftType.economySeats >= 110,
    canPracticalFirstSuite: aircraftType.economySeats >= 150,
  };
}

function resolveSeatSharesBps(
  aircraftType: AircraftTypeFixture,
  cabinConfig?: AircraftCabinConfig,
): Readonly<Record<SeatClassId, number>> {
  const sections = hasRealAircraftPhysics(aircraftType)
    ? resolveAircraftCabinConfig(aircraftType, cabinConfig).sections
    : cabinConfig && cabinConfig.sections.length > 0
      ? cabinConfig.sections
      : [{ seatClassId: 'standard_economy' as const, seats: aircraftType.economySeats }];

  const counts: Record<SeatClassId, number> = {
    slimline_economy: 0,
    standard_economy: 0,
    premium_economy: 0,
    regional_business: 0,
    lie_flat_business: 0,
    first_suite: 0,
  };
  let total = 0;
  for (const sec of sections) {
    if (sec.seats > 0) {
      counts[sec.seatClassId] += sec.seats;
      total += sec.seats;
    }
  }
  if (total <= 0) {
    return {
      slimline_economy: 0,
      standard_economy: 10_000,
      premium_economy: 0,
      regional_business: 0,
      lie_flat_business: 0,
      first_suite: 0,
    };
  }
  const shares: Record<SeatClassId, number> = {
    slimline_economy: 0,
    standard_economy: 0,
    premium_economy: 0,
    regional_business: 0,
    lie_flat_business: 0,
    first_suite: 0,
  };
  for (const cls of SEAT_CLASS_ORDER) {
    shares[cls] = divRoundInt(counts[cls] * 10_000, total);
  }
  return shares;
}

/**
 * Evaluates per-leg duration- and fuselage-envelope-aware hardware score (`H_i`), soft-product
 * score (`S_i`), combined leg product score (`L_i`), and non-dilutive / asymmetric-dilution flags
 * (`ADR 0016 §2.5.1`).
 */
export function computeLegHardwareAndSoftProductScoreBps(params: {
  readonly aircraftType: AircraftTypeFixture;
  readonly cabinConfig?: AircraftCabinConfig | undefined;
  readonly blockMinutes: number;
  readonly policy: AirlinePolicyState;
}): LegProductScoreEvaluation {
  const { aircraftType, cabinConfig, policy } = params;
  const d = Math.max(1, Math.trunc(params.blockMinutes));
  const env = resolvePracticalEnvelopeFlags(aircraftType);
  const shares = resolveSeatSharesBps(aircraftType, cabinConfig);

  const slimBps = shares.slimline_economy;
  const peBps = shares.premium_economy;
  const rbBps = shares.regional_business;
  const lfBps = shares.lie_flat_business;
  const fcBps = shares.first_suite;
  const bizPlusBps = rbBps + lfBps + fcBps;
  const lieFlatPlusBps = lfBps + fcBps;
  const allPremBps = peBps + bizPlusBps;

  let hardwareScoreBps: number;
  if (d <= 120 || (!env.canPracticalLieFlat && d <= 210)) {
    // Short-Haul or Narrow-Envelope regime (`7_200` Standard baseline, `2_800` at 100% Slimline)
    const base = 7_200 - divRoundInt(4_400 * slimBps, 10_000);
    const peLift = Math.min(600, divRoundInt(peBps * 600, 1_000));
    let bizLift = 0;
    if ((env.canPracticalRegBiz && d > 75) || lieFlatPlusBps > 0) {
      if (bizPlusBps <= 800) {
        bizLift = divRoundInt(bizPlusBps * 1_600, 800);
      } else {
        bizLift = 1_600 + Math.min(800, divRoundInt((bizPlusBps - 800) * 800, 1_200));
      }
    } else if (bizPlusBps > 0) {
      bizLift = Math.min(600, divRoundInt(bizPlusBps * 600, 800));
    }
    hardwareScoreBps = clampBps(base + Math.max(peLift, bizLift) + Math.min(peLift, bizLift > 0 ? 200 : 0));
  } else if (d <= 270) {
    // Medium-Haul regime (`5_400` all-Standard, `2_400` all-Slimline, `7_800..8_600` RegBiz+PE, `9_000..10_000` Lie-Flat/First)
    const base = 5_400 - divRoundInt(3_000 * slimBps, 10_000);
    const peLift = Math.min(800, divRoundInt(peBps * 800, 1_000));
    const regBizLift = Math.min(2_400, divRoundInt(rbBps * 2_400, 1_000));
    let lieFlatLift = 0;
    if (lieFlatPlusBps > 0) {
      if (lieFlatPlusBps <= 1_000) {
        lieFlatLift = divRoundInt(lieFlatPlusBps * 3_600, 1_000);
      } else {
        lieFlatLift =
          3_600 + Math.min(1_000, divRoundInt((lieFlatPlusBps - 1_000) * 1_000, 1_000));
      }
    }
    const firstBonus = env.canPracticalFirstSuite ? Math.min(400, divRoundInt(fcBps * 400, 400)) : 0;
    const bizLift = Math.max(regBizLift, lieFlatLift);
    hardwareScoreBps = clampBps(base + bizLift + peLift + firstBonus);
  } else {
    // Long-Haul Trunk regime (`1_800` all-Slimline, `3_800` all-Standard, `6_200` RegBiz-only, `8_800` >=12% LF + >=10% PE, `9_600..10_000` + >=4% First)
    const base = 3_800 - divRoundInt(2_000 * slimBps, 10_000);
    const peLift = Math.min(1_000, divRoundInt(peBps * 1_000, 1_000));
    const regBizLift = Math.min(2_400, divRoundInt(rbBps * 2_400, 1_000));
    let lieFlatLift = 0;
    if (lieFlatPlusBps > 0) {
      if (lieFlatPlusBps <= 1_200) {
        lieFlatLift = divRoundInt(lieFlatPlusBps * 4_000, 1_200);
      } else {
        lieFlatLift =
          4_000 + Math.min(400, divRoundInt((lieFlatPlusBps - 1_200) * 400, 800));
      }
    }
    let firstLift = 0;
    if (env.canPracticalFirstSuite && fcBps > 0) {
      if (fcBps <= 400) {
        firstLift = divRoundInt(fcBps * 800, 400);
      } else {
        firstLift = 800 + Math.min(400, divRoundInt((fcBps - 400) * 400, 400));
      }
    }
    const bizLift = Math.max(regBizLift, lieFlatLift);
    hardwareScoreBps = clampBps(base + bizLift + peLift + firstLift);
  }

  const bucket = resolveHaulDurationBucket(d);
  const luggageScore =
    policy.economyLuggagePolicy === 'checked_bag_included'
      ? 8_600
      : policy.economyLuggagePolicy === 'carry_on_included'
        ? 5_800
        : 2_000;
  let mealScore: number;
  if (policy.economyMealPolicy === 'buy_on_board') {
    mealScore = bucket === 'short' ? 4_200 : bucket === 'medium' ? 2_200 : 1_000;
  } else if (policy.economyMealPolicy === 'snacks_and_drinks') {
    mealScore = bucket === 'short' ? 7_800 : bucket === 'medium' ? 6_200 : 4_000;
  } else {
    mealScore = bucket === 'short' ? 8_800 : bucket === 'medium' ? 9_000 : 9_200;
  }
  const signatureBonus =
    policy.premiumCabinServiceStandard === 'signature' && allPremBps >= 800 ? 800 : 0;
  const softProductScoreBps = clampBps(divRoundInt(luggageScore + mealScore, 2) + signatureBonus);

  const combinedProductScoreBps = clampBps(
    divRoundInt(55 * hardwareScoreBps + 45 * softProductScoreBps, 100),
  );

  const isNonDilutiveFeeder =
    (d <= 120 || (!env.canPracticalLieFlat && d <= 180)) &&
    slimBps === 0 &&
    policy.economyLuggagePolicy === 'checked_bag_included' &&
    policy.economyMealPolicy !== 'buy_on_board';

  const isAsymmetricDownwardDilutionTrigger =
    slimBps > 0 ||
    policy.economyLuggagePolicy === 'unbundled_bag_fees' ||
    (d > 120 && policy.economyMealPolicy === 'buy_on_board') ||
    (d > 300 && policy.economyMealPolicy !== 'hot_meals_haul_scaled') ||
    (d > 270 && env.canPracticalLieFlat && bizPlusBps === 0);

  return {
    hardwareScoreBps,
    softProductScoreBps,
    combinedProductScoreBps,
    isNonDilutiveFeeder,
    isAsymmetricDownwardDilutionTrigger,
  };
}

export function stepReputationEmaSingleWave(
  currentBps: number,
  targetBps: number,
  hasActiveSignal: boolean,
): number {
  const cur = clampBps(currentBps);
  const tgt = clampBps(targetBps);
  const delta = tgt - cur;
  if (delta === 0) {
    return cur;
  }
  const denom = hasActiveSignal ? 14n : 56n;
  let step = Number(divRoundHalfAwayFromZero(BigInt(delta), denom));
  if (step === 0) {
    step = delta > 0 ? 1 : -1;
  }
  const clampedStep = Math.max(-250, Math.min(250, step));
  return clampBps(cur + clampedStep);
}

function computeStaticPremiumnessBaselineBps(params: {
  readonly state: Pick<WorldState, 'fleet'>;
  readonly airlineId: AirlineId;
  readonly policy: AirlinePolicyState;
  readonly staffProficiencyBps: number;
  readonly catalog: Pick<CatalogIndex, 'aircraftTypes'>;
}): number {
  const { state, airlineId, policy, staffProficiencyBps, catalog } = params;
  let weightedSum = 0n;
  let weightTotal = 0n;

  for (const acId of Object.keys(state.fleet).sort(compareCodepoint)) {
    const ac = state.fleet[acId];
    if (!ac || ac.ownerAirlineId !== airlineId || ac.lifecycle === 'sold') continue;
    const acType = catalog.aircraftTypes.get(ac.typeId);
    if (!acType) continue;
    const score = computeLegHardwareAndSoftProductScoreBps({
      aircraftType: acType,
      cabinConfig: ac.cabinConfig,
      blockMinutes: 150,
      policy,
    });
    const w = BigInt(Math.max(1, acType.economySeats));
    weightedSum += w * BigInt(score.combinedProductScoreBps);
    weightTotal += w;
  }

  let rawTarget: number;
  if (weightTotal > 0n) {
    rawTarget = Number(divRoundHalfAwayFromZero(weightedSum, weightTotal));
  } else {
    const luggageScore =
      policy.economyLuggagePolicy === 'checked_bag_included'
        ? 8_600
        : policy.economyLuggagePolicy === 'carry_on_included'
          ? 5_800
          : 2_000;
    const mealScore =
      policy.economyMealPolicy === 'buy_on_board'
        ? 2_200
        : policy.economyMealPolicy === 'snacks_and_drinks'
          ? 6_200
          : 9_000;
    const soft = divRoundInt(luggageScore + mealScore, 2);
    rawTarget = divRoundInt(55 * 6_000 + 45 * soft, 100);
  }

  const interpCap = 3_500 + divRoundInt(65 * staffProficiencyBps, 100);
  const tierCap = SALARY_TIER_PHYSICS[policy.salaryTier].proficiencyCapBps;
  return clampBps(Math.min(rawTarget, interpCap, tierCap));
}

/**
 * Updates an airline's `staffProficiencyBps`, `premiumnessReputationBps`, `satisfactionReputationBps`,
 * and rolling 7-day `recentDisruptions` across `waveCount` `360m` waves (`ADR 0016 §2.3 & §2.5`).
 */
export function stepAirlineBrandAndProficiencyForWave(params: {
  readonly state: WorldState;
  readonly airline: AirlineState;
  readonly catalog: CatalogIndex;
  readonly asOfMinute: SimMinute | number;
  readonly settledCommercialLegs: readonly RollingSettledLegRecord[];
  readonly waveCount?: number;
}): AirlineState {
  const { state, airline, catalog, settledCommercialLegs } = params;
  const asOfNum = Math.max(0, Math.trunc(Number(params.asOfMinute)));
  const windowStartNum = asOfNum - MINUTES_PER_WEEK;
  const waves = Math.max(1, Math.trunc(params.waveCount ?? 1));

  const policy = getEffectiveAirlinePolicy(airline);
  const commonality = computeAirlineFleetCommonality(state, airline.id, catalog);

  // 1. Prune disruptions older than 7 days and sum rolling voided booked passengers.
  const retainedDisruptions: AirlineDisruptionRecord[] = [];
  let voidedBookedPassengersRolling7d = 0;
  for (const dis of airline.recentDisruptions ?? []) {
    const minNum = Number(dis.atMinute);
    if (minNum >= windowStartNum && minNum <= asOfNum && dis.voidedPassengers > 0) {
      retainedDisruptions.push(dis);
      voidedBookedPassengersRolling7d += dis.voidedPassengers;
    }
  }

  // 2. Step staffProficiencyBps
  const nextProficiencyBps = stepStaffProficiencyWave({
    currentProficiencyBps: getEffectiveStaffProficiencyBps(airline),
    salaryTier: policy.salaryTier,
    activeMaintenanceFamilyCount: commonality.activeMaintenanceFamilyCount,
    activeCockpitGroupCount: commonality.activeCockpitGroupCount,
    waveCount: waves,
  });

  // 3. Step premiumnessReputationBps & satisfactionReputationBps
  let curPremiumnessBps = getEffectivePremiumnessReputationBps(airline);
  let curSatisfactionBps = getEffectiveSatisfactionReputationBps(airline);
  const hasSettledRevenueLegs = settledCommercialLegs.length > 0;

  // Precompute leg-invariant quantities for Satisfaction Pillars 2 & 3 across the window
  let avgSlackScoreBps = 7_560; // +10m default baseline when 0 legs settled
  let weightedActualRatioNumerator = 0n;
  let totalBoardedPaxForValue = 0n;
  let fallbackServiceRatioSum = 0n;
  let fallbackServiceRatioCount = 0n;

  if (hasSettledRevenueLegs) {
    let slackScoreSum = 0n;
    for (const leg of settledCommercialLegs) {
      const slackMinutes = Math.max(0, leg.turnaroundSlackMinutes ?? 10);
      const legSlackScore = 6_200 + Math.min(3_400, slackMinutes * 136);
      slackScoreSum += BigInt(legSlackScore);

      if (catalog.airports.has(leg.originId) && catalog.airports.has(leg.destinationId)) {
        const distMeters = catalog.getPairDistanceMeters(leg.originId, leg.destinationId);
        if (distMeters > 0) {
          const econRefCents = computeReferenceFareCents(distMeters);
          const ticketTotal =
            leg.legRevenueCents > (leg.ancillaryRevenueCents ?? 0n)
              ? leg.legRevenueCents - (leg.ancillaryRevenueCents ?? 0n)
              : 0n;

          if (leg.boardedPassengers > 0) {
            if (leg.boardedPassengersByCabin && leg.legRevenueCentsByCabin) {
              for (const cls of CABIN_CLASS4_ORDER) {
                const paxC = leg.boardedPassengersByCabin[cls] ?? 0;
                const revC = leg.legRevenueCentsByCabin[cls] ?? 0n;
                if (paxC > 0) {
                  const refCabin = computeCabinReferenceFareBigInt(econRefCents, cls);
                  if (refCabin > 0n) {
                    weightedActualRatioNumerator += divRoundHalfAwayFromZero(
                      revC * 10_000n,
                      refCabin,
                    );
                    totalBoardedPaxForValue += BigInt(paxC);
                  }
                }
              }
            } else if (econRefCents > 0n) {
              weightedActualRatioNumerator += divRoundHalfAwayFromZero(
                ticketTotal * 10_000n,
                econRefCents,
              );
              totalBoardedPaxForValue += BigInt(leg.boardedPassengers);
            }
          } else {
            const svc = state.services[leg.serviceId];
            const pubEconFare = svc?.cabinFaresCents?.economy ?? svc?.fareCents;
            if (pubEconFare !== undefined && econRefCents > 0n) {
              fallbackServiceRatioSum += divRoundHalfAwayFromZero(
                pubEconFare * 10_000n,
                econRefCents,
              );
              fallbackServiceRatioCount += 1n;
            }
          }
        }
      }
    }
    avgSlackScoreBps = Number(
      divRoundHalfAwayFromZero(slackScoreSum, BigInt(settledCommercialLegs.length)),
    );
  }

  const disruptionPenaltyBps = Math.min(3_500, 120 * voidedBookedPassengersRolling7d);
  const pillarReliabilityBps = clampBps(avgSlackScoreBps - disruptionPenaltyBps);

  const staticPremBaseline = !hasSettledRevenueLegs
    ? computeStaticPremiumnessBaselineBps({
        state,
        airlineId: airline.id,
        policy,
        staffProficiencyBps: nextProficiencyBps,
        catalog,
      })
    : 0;

  const interpCap = 3_500 + divRoundInt(65 * nextProficiencyBps, 100);
  const tierCap = SALARY_TIER_PHYSICS[policy.salaryTier].proficiencyCapBps;

  // Pre-evaluate leg product scores once outside the wave loop (only non-dilutive / 1.5x threshold depends on curPremiumnessBps).
  const evaluatedLegs = settledCommercialLegs.map((leg) => {
    const blockMinutes = Math.max(1, Number(leg.arrivalMinute) - Number(leg.departureMinute));
    const acType =
      (leg.aircraftTypeId ? catalog.aircraftTypes.get(leg.aircraftTypeId) : undefined) ??
      (() => {
        const occ = state.occurrences[leg.occurrenceId];
        const ac = occ ? state.fleet[occ.aircraftId] : undefined;
        return ac ? catalog.aircraftTypes.get(ac.typeId) : undefined;
      })();
    const cabinConfig =
      leg.cabinConfig ??
      (() => {
        const occ = state.occurrences[leg.occurrenceId];
        const ac = occ ? state.fleet[occ.aircraftId] : undefined;
        return ac?.cabinConfig;
      })();
    const baseWeight = BigInt(Math.max(1, leg.boardedPassengers)) * BigInt(blockMinutes);
    if (!acType) {
      return {
        baseWeight,
        combinedProductScoreBps: curPremiumnessBps,
        isNonDilutiveFeeder: false,
        isAsymmetricDownwardDilutionTrigger: false,
      };
    }
    const evalScore = computeLegHardwareAndSoftProductScoreBps({
      aircraftType: acType,
      cabinConfig,
      blockMinutes,
      policy,
    });
    return {
      baseWeight,
      combinedProductScoreBps: evalScore.combinedProductScoreBps,
      isNonDilutiveFeeder: evalScore.isNonDilutiveFeeder,
      isAsymmetricDownwardDilutionTrigger: evalScore.isAsymmetricDownwardDilutionTrigger,
    };
  });

  for (let w = 0; w < waves; w += 1) {
    let targetPremiumnessBps: number;
    if (hasSettledRevenueLegs) {
      let weightedProdSum = 0n;
      let totalWeight = 0n;
      for (const item of evaluatedLegs) {
        const effectiveLi = item.isNonDilutiveFeeder
          ? Math.max(item.combinedProductScoreBps, curPremiumnessBps)
          : item.combinedProductScoreBps;
        const weight =
          effectiveLi < curPremiumnessBps && item.isAsymmetricDownwardDilutionTrigger
            ? divRoundHalfAwayFromZero(3n * item.baseWeight, 2n)
            : item.baseWeight;
        weightedProdSum += weight * BigInt(effectiveLi);
        totalWeight += weight;
      }
      const avgL =
        totalWeight > 0n
          ? Number(divRoundHalfAwayFromZero(weightedProdSum, totalWeight))
          : curPremiumnessBps;
      targetPremiumnessBps = clampBps(Math.min(avgL, interpCap, tierCap));
    } else {
      targetPremiumnessBps = staticPremBaseline;
    }

    const nextPrem = stepReputationEmaSingleWave(
      curPremiumnessBps,
      targetPremiumnessBps,
      hasSettledRevenueLegs,
    );

    // Satisfaction Pillar 3: Value & Expectation Alignment against current Premiumness
    let pillarValueBps = 8_400;
    if (hasSettledRevenueLegs) {
      const expectedRatioBps = 7_500 + divRoundInt(45 * nextPrem, 100);
      let actualRatioBps: number | null = null;
      if (totalBoardedPaxForValue > 0n) {
        actualRatioBps = Number(
          divRoundHalfAwayFromZero(weightedActualRatioNumerator, totalBoardedPaxForValue),
        );
      } else if (fallbackServiceRatioCount > 0n) {
        actualRatioBps = Number(
          divRoundHalfAwayFromZero(fallbackServiceRatioSum, fallbackServiceRatioCount),
        );
      }
      if (actualRatioBps !== null) {
        const overpriceBps = actualRatioBps - expectedRatioBps;
        if (overpriceBps <= 0) {
          pillarValueBps = Math.min(
            9_800,
            8_400 + divRoundInt(Math.min(3_500, -overpriceBps) * 40, 100),
          );
        } else {
          pillarValueBps = Math.max(2_000, 8_400 - divRoundInt(overpriceBps * 110, 100));
        }
      }
    }

    const targetSatisfactionBps = clampBps(
      divRoundInt(
        40 * nextProficiencyBps + 35 * pillarReliabilityBps + 25 * pillarValueBps,
        100,
      ),
    );
    const hasSatisfactionSignal = hasSettledRevenueLegs || voidedBookedPassengersRolling7d > 0;
    const nextSat = stepReputationEmaSingleWave(
      curSatisfactionBps,
      targetSatisfactionBps,
      hasSatisfactionSignal,
    );

    curPremiumnessBps = nextPrem;
    curSatisfactionBps = nextSat;
  }

  const restAirline = { ...airline };
  Reflect.deleteProperty(restAirline, 'recentDisruptions');
  return {
    ...restAirline,
    policy: { ...policy },
    staffProficiencyBps: nextProficiencyBps,
    premiumnessReputationBps: curPremiumnessBps,
    satisfactionReputationBps: curSatisfactionBps,
    ...(retainedDisruptions.length > 0 ? { recentDisruptions: retainedDisruptions } : {}),
  };
}

/**
 * Steps `staffProficiencyBps`, `premiumnessReputationBps`, and `satisfactionReputationBps` across
 * all non-bankrupt airlines when `resolveCarrierPositioningMode(state.settings) === 'v1'`.
 * Strictly a no-op returning `state` unchanged when `carrierPositioningMode === 'legacy'`.
 */
export function stepAllAirlinesBrandAndProficiency(params: {
  readonly state: WorldState;
  readonly catalog: CatalogIndex;
  readonly asOfMinute: SimMinute | number;
  readonly waveCount?: number;
}): WorldState {
  const { state, catalog, asOfMinute, waveCount } = params;
  if (resolveCarrierPositioningMode(state.settings) !== 'v1') {
    return state;
  }

  const asOfNum = Math.max(0, Math.trunc(Number(asOfMinute)));
  const windowStartNum = asOfNum - MINUTES_PER_WEEK;

  const legsByAirline = new Map<string, RollingSettledLegRecord[]>();
  for (const rec of state.rollingSettledLegs ?? []) {
    if (rec.isFerry === true) continue;
    const arr = Number(rec.arrivalMinute);
    if (arr < windowStartNum || arr >= asOfNum) continue;
    let list = legsByAirline.get(rec.airlineId);
    if (!list) {
      list = [];
      legsByAirline.set(rec.airlineId, list);
    }
    list.push(rec);
  }

  const nextAirlines: Record<string, AirlineState> = { ...state.airlines };
  for (const airlineId of Object.keys(state.airlines).sort(compareCodepoint)) {
    const airline = state.airlines[airlineId];
    if (!airline || airline.status === 'bankrupt') continue;
    nextAirlines[airlineId] = stepAirlineBrandAndProficiencyForWave({
      state,
      airline,
      catalog,
      asOfMinute: asOfNum,
      settledCommercialLegs: legsByAirline.get(airlineId) ?? [],
      ...(waveCount !== undefined ? { waveCount } : {}),
    });
  }

  return {
    ...state,
    airlines: nextAirlines,
  };
}

/**
 * Records voided booked passenger counts in `airline.recentDisruptions` (`Satisfaction` Pillar 2)
 * when abrupt mid-week cancellations or cabin shrinkages drop booked passengers in `'v1'` worlds.
 */
export function recordAirlineDisruptionPassengers(params: {
  readonly state: WorldState;
  readonly airlineId: AirlineId;
  readonly atMinute: SimMinute | number;
  readonly voidedPassengers: number;
}): WorldState {
  const { state, airlineId } = params;
  const count = Math.trunc(params.voidedPassengers);
  if (count <= 0 || resolveCarrierPositioningMode(state.settings) !== 'v1') {
    return state;
  }
  const airline = state.airlines[airlineId];
  if (!airline) {
    return state;
  }
  const simMinNum = Number(state.clock.simMinute);
  const clampedAt = asSimMinute(Math.max(0, Math.min(simMinNum, Math.trunc(Number(params.atMinute)))));
  const cutoff = simMinNum - MINUTES_PER_WEEK;
  const retained = (airline.recentDisruptions ?? []).filter((d) => Number(d.atMinute) >= cutoff);

  return {
    ...state,
    airlines: {
      ...state.airlines,
      [airlineId]: {
        ...airline,
        policy: airline.policy ?? { ...DEFAULT_AIRLINE_POLICY },
        recentDisruptions: [
          ...retained,
          {
            atMinute: clampedAt,
            voidedPassengers: count,
          },
        ],
      },
    },
  };
}
