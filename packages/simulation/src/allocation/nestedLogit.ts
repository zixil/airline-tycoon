import {
  COST_SCALE_BIGINT,
  WEIGHT_SCALE_BIGINT,
  WEIGHT_TO_COST_RATIO,
  asCostFixed,
  asWeightFixed,
  compareCodepoint,
  divRoundHalfAwayFromZero,
  mulDivRoundHalfAwayFromZero,
  type AirlineId,
  type CostFixed,
  type WeightFixed,
} from '@airline-tycoon/shared';
import { expNegWeight, lnScaled12, sigmoidWeight } from '../lut/index.js';

export interface NestedLogitParams {
  readonly lambdaCost: CostFixed;
  readonly outsideCostG0: CostFixed;
  readonly muFlyCost: CostFixed;
  readonly muAirlineCost: CostFixed;
}

/** Provisional gameplay default (GAME_DESIGN.md §4: lambda=2, G0=2.5, muFly=0.50, muAirline=0.20). */
export const DEFAULT_NESTED_LOGIT_PARAMS: NestedLogitParams = {
  lambdaCost: asCostFixed(2_000_000n),
  outsideCostG0: asCostFixed(2_500_000n),
  muFlyCost: asCostFixed(500_000n),
  muAirlineCost: asCostFixed(200_000n),
} as const;

/** Research-informed calibration scenario (GAME_DESIGN.md §4 & §10: muAirline=0.45, relative 0.90). */
export const CALIBRATION_MU_AIRLINE_45_PARAMS: NestedLogitParams = {
  ...DEFAULT_NESTED_LOGIT_PARAMS,
  muAirlineCost: asCostFixed(450_000n),
} as const;

/** Flat Multinomial Logit limiting case (muAirline = muFly = 1.0). */
export const FLAT_MNL_NESTED_LOGIT_PARAMS: NestedLogitParams = {
  ...DEFAULT_NESTED_LOGIT_PARAMS,
  muFlyCost: asCostFixed(1_000_000n),
  muAirlineCost: asCostFixed(1_000_000n),
} as const;

export function assertValidNestedLogitParams(params: NestedLogitParams): void {
  if (params.lambdaCost <= 0n) {
    throw new RangeError(`lambdaCost must be positive, received ${params.lambdaCost.toString()}`);
  }
  if (
    params.muAirlineCost <= 0n ||
    params.muAirlineCost > params.muFlyCost ||
    params.muFlyCost > COST_SCALE_BIGINT
  ) {
    throw new RangeError(
      `Nested logit scales must satisfy 0 < muAirline <= muFly <= 1 (received muAirline=${params.muAirlineCost.toString()}, muFly=${params.muFlyCost.toString()})`,
    );
  }
}

export interface NestedLogitAlternative {
  readonly id: string;
  readonly nestOwnerAirlineId: AirlineId;
  readonly generalizedCost: CostFixed;
}

export interface EqualCostTieGroup<T extends NestedLogitAlternative = NestedLogitAlternative> {
  readonly id: string;
  readonly nestOwnerAirlineId: AirlineId;
  readonly generalizedCost: CostFixed;
  readonly members: readonly T[];
  /** High-precision conditional weight given fly (scaled by 10^18) for largest-remainder allocation. */
  readonly conditionalFlyWeight18: bigint;
}

export interface AirlineNestEvaluation<T extends NestedLogitAlternative = NestedLogitAlternative> {
  readonly nestOwnerAirlineId: AirlineId;
  readonly minCost: CostFixed;
  readonly inclusiveCostCa: CostFixed;
  readonly sumWithinNestWeights: bigint;
  readonly flyNestWeightVa: WeightFixed;
  readonly tieGroups: readonly EqualCostTieGroup<T>[];
}

export interface NestedLogitResult<T extends NestedLogitAlternative = NestedLogitAlternative> {
  readonly flyProbability: WeightFixed;
  readonly outsideProbability: WeightFixed;
  readonly inclusiveFlyCostC: CostFixed | null;
  readonly nests: readonly AirlineNestEvaluation<T>[];
  readonly tieGroups: readonly EqualCostTieGroup<T>[];
}

const CONDITIONAL_WEIGHT_18_SCALE = WEIGHT_SCALE_BIGINT * COST_SCALE_BIGINT; // 10^18

/**
 * Evaluates deterministic Two-Level Nested Logit (GAME_DESIGN.md §4 & ARCHITECTURE.md §2):
 * - Groups open alternatives by nestOwnerAirlineId (capacity is never a utility weight)
 * - Within nest a: m_a = min G_p; u_p = expNeg(lambda * (G_p - m_a) / muAirline);
 *   C_a = m_a - (muAirline / lambda) * ln(sum(u_p) / WEIGHT_SCALE)
 * - Across nests: m = min C_a; v_a = expNeg(lambda * (C_a - m) / muFly);
 *   C = m - (muFly / lambda) * ln(sum(v_a) / WEIGHT_SCALE)
 * - Top level: F = sigmoid(-lambda * (C - G0)) = sigmoid(lambda * (G0 - C))
 * - Groups exact equal-cost alternatives within each airline nest into EqualCostTieGroups
 *   so capacity-stage tie-splitting can act without polluting utility weights.
 */
export function evaluateNestedLogit<T extends NestedLogitAlternative>(
  alternatives: readonly T[],
  params: NestedLogitParams = DEFAULT_NESTED_LOGIT_PARAMS,
): NestedLogitResult<T> {
  assertValidNestedLogitParams(params);

  if (alternatives.length === 0) {
    return {
      flyProbability: asWeightFixed(0n),
      outsideProbability: asWeightFixed(WEIGHT_SCALE_BIGINT),
      inclusiveFlyCostC: null,
      nests: [],
      tieGroups: [],
    };
  }

  const byAirline = new Map<AirlineId, T[]>();
  for (const alt of alternatives) {
    const bucket = byAirline.get(alt.nestOwnerAirlineId) ?? [];
    bucket.push(alt);
    byAirline.set(alt.nestOwnerAirlineId, bucket);
  }

  const sortedAirlineIds = [...byAirline.keys()].sort(compareCodepoint);

  interface InterimGroup {
    readonly id: string;
    readonly nestOwnerAirlineId: AirlineId;
    readonly generalizedCost: CostFixed;
    readonly members: readonly T[];
    readonly groupWeightU: bigint;
  }

  interface InterimNest {
    readonly airlineId: AirlineId;
    readonly minCost: CostFixed;
    readonly inclusiveCostCa: CostFixed;
    readonly sumU: bigint;
    readonly groups: readonly InterimGroup[];
  }

  const interimNests: InterimNest[] = [];

  for (const airlineId of sortedAirlineIds) {
    const members = [...(byAirline.get(airlineId) ?? [])].sort((a, b) => {
      if (a.generalizedCost !== b.generalizedCost) {
        return a.generalizedCost < b.generalizedCost ? -1 : 1;
      }
      return compareCodepoint(a.id, b.id);
    });
    const first = members[0];
    if (!first) continue;

    const minCost = first.generalizedCost;
    let sumU = 0n;

    // Group members within this airline nest by exact equal generalizedCost.
    const groups: InterimGroup[] = [];
    let idx = 0;
    while (idx < members.length) {
      const head = members[idx];
      if (!head) break;
      const cost = head.generalizedCost;
      const tiedMembers: T[] = [head];
      idx += 1;
      while (idx < members.length && members[idx]?.generalizedCost === cost) {
        const m = members[idx];
        if (m) tiedMembers.push(m);
        idx += 1;
      }

      const deltaCost = cost - minCost;
      const argCost = asCostFixed(
        mulDivRoundHalfAwayFromZero(params.lambdaCost, deltaCost, params.muAirlineCost),
      );
      const singleWeightU = expNegWeight(argCost);
      const groupWeightU = singleWeightU * BigInt(tiedMembers.length);
      sumU += groupWeightU;

      groups.push({
        id: `tg:${airlineId}:${head.id}`,
        nestOwnerAirlineId: airlineId,
        generalizedCost: cost,
        members: tiedMembers,
        groupWeightU,
      });
    }

    // sumU >= WEIGHT_SCALE_BIGINT because the minimum-cost head always evaluates expNeg(0) = 10^12.
    const lnSumU12 = lnScaled12(sumU, WEIGHT_SCALE_BIGINT);
    const caAdjustCost = mulDivRoundHalfAwayFromZero(
      params.muAirlineCost * lnSumU12,
      1n,
      params.lambdaCost * WEIGHT_TO_COST_RATIO,
    );
    const inclusiveCostCa = asCostFixed(minCost - caAdjustCost);

    interimNests.push({
      airlineId,
      minCost,
      inclusiveCostCa,
      sumU,
      groups,
    });
  }

  let minCa = interimNests[0]?.inclusiveCostCa ?? asCostFixed(0n);
  for (const nest of interimNests) {
    if (nest.inclusiveCostCa < minCa) {
      minCa = nest.inclusiveCostCa;
    }
  }

  let sumV = 0n;
  const nestWeightsV: WeightFixed[] = [];
  for (const nest of interimNests) {
    const deltaNestCost = nest.inclusiveCostCa - minCa;
    const argNestCost = asCostFixed(
      mulDivRoundHalfAwayFromZero(params.lambdaCost, deltaNestCost, params.muFlyCost),
    );
    const va = expNegWeight(argNestCost);
    nestWeightsV.push(va);
    sumV += va;
  }

  const lnSumV12 = lnScaled12(sumV, WEIGHT_SCALE_BIGINT);
  const flyAdjustCost = mulDivRoundHalfAwayFromZero(
    params.muFlyCost * lnSumV12,
    1n,
    params.lambdaCost * WEIGHT_TO_COST_RATIO,
  );
  const inclusiveFlyCostC = asCostFixed(minCa - flyAdjustCost);

  // F = 1 / (1 + exp(lambda * (C - G0))) = sigmoid(lambda * (G0 - C)).
  const g0MinusC = params.outsideCostG0 - inclusiveFlyCostC;
  const logitArgCost = asCostFixed(
    mulDivRoundHalfAwayFromZero(params.lambdaCost, g0MinusC, COST_SCALE_BIGINT),
  );
  const flyProbability = sigmoidWeight(logitArgCost);
  const outsideProbability = asWeightFixed(WEIGHT_SCALE_BIGINT - flyProbability);

  const nests: AirlineNestEvaluation<T>[] = [];
  const allTieGroups: EqualCostTieGroup<T>[] = [];

  for (let i = 0; i < interimNests.length; i += 1) {
    const interim = interimNests[i];
    const va = nestWeightsV[i] ?? asWeightFixed(0n);
    if (!interim) continue;

    const evaluatedGroups: EqualCostTieGroup<T>[] = interim.groups.map((grp) => {
      const condWeight18 = divRoundHalfAwayFromZero(
        va * grp.groupWeightU * CONDITIONAL_WEIGHT_18_SCALE,
        sumV * interim.sumU,
      );
      return {
        id: grp.id,
        nestOwnerAirlineId: grp.nestOwnerAirlineId,
        generalizedCost: grp.generalizedCost,
        members: grp.members,
        conditionalFlyWeight18: condWeight18,
      };
    });

    nests.push({
      nestOwnerAirlineId: interim.airlineId,
      minCost: interim.minCost,
      inclusiveCostCa: interim.inclusiveCostCa,
      sumWithinNestWeights: interim.sumU,
      flyNestWeightVa: va,
      tieGroups: evaluatedGroups,
    });
    allTieGroups.push(...evaluatedGroups);
  }

  return {
    flyProbability,
    outsideProbability,
    inclusiveFlyCostC,
    nests,
    tieGroups: allTieGroups,
  };
}
