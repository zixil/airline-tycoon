import {
  COST_SCALE_BIGINT,
  asCostFixed,
  compareCodepoint,
  divRoundHalfAwayFromZero,
  mulCostFixed,
  mulDivRoundHalfAwayFromZero,
  resolveCarrierPositioningMode,
  serializeBigIntDecimal,
  type BatchId,
  type CommandBatch,
  type CostFixed,
  type Difficulty,
  type ErrorCode,
} from '@airline-tycoon/shared';
import type { AiCandidateKind, AiCandidatePlan } from '../candidates/generator.js';
import type { AiCandidateForecastSuccess } from '../forecast/evaluator.js';
import type { AiPolicyRejectionCode } from '../policy/cooldowns.js';
import {
  MIN_AI_ACCEPT_SCORE_COST,
  type AiPersonalityId,
  type AiPersonalityProfile,
} from '../policy/personalities.js';

/**
 * Clamps a raw fixed-point feature value at COST_SCALE (10^6) strictly to `[-1_000_000n, +1_000_000n]`.
 */
export function clampNormalizedCostFeature(raw: bigint): CostFixed {
  if (raw > COST_SCALE_BIGINT) {
    return asCostFixed(COST_SCALE_BIGINT);
  }
  if (raw < -COST_SCALE_BIGINT) {
    return asCostFixed(-COST_SCALE_BIGINT);
  }
  return asCostFixed(raw);
}

export interface AiFeatureScoreBreakdown {
  /** Clamped to `[-COST_SCALE, +COST_SCALE]`: expectedWeeklyProfitDelta / max(currentWeeklyOperatingCost, 1). */
  readonly normProfitDelta: CostFixed;
  /** Clamped to `[-COST_SCALE, +COST_SCALE]`: incremental passenger & unserved market capture. */
  readonly normDemandOpportunity: CostFixed;
  /** Clamped to `[-COST_SCALE, +COST_SCALE]`: home-hub spokes, through-OD connectivity, and fleet category alignment. */
  readonly normNetworkBenefit: CostFixed;
  /** Clamped to `[-COST_SCALE, +COST_SCALE]`: capital purchase / operating exposure (negative when releasing capital). */
  readonly normCapitalExposure: CostFixed;
  readonly weightedProfitTerm: CostFixed;
  readonly weightedGrowthTerm: CostFixed;
  readonly weightedConnectivityTerm: CostFixed;
  readonly weightedRiskPenaltyTerm: CostFixed;
  /**
   * `w_profit * normProfitDelta + w_growth * normDemandOpportunity + w_connectivity * normNetworkBenefit - w_risk * normCapitalExposure`
   * at `COST_SCALE = 10^6`.
   */
  readonly totalScoreCost: CostFixed;
  readonly meetsThreshold: boolean;
}

/**
 * Scores a validated candidate forecast strictly in checked integer/fixed-point arithmetic (`COST_SCALE = 10^6`),
 * enforcing `GAME_DESIGN.md` §8 feature clamping and `score > 0.05` (`50_000n`) threshold.
 */
export function scoreAiCandidateForecast(params: {
  readonly forecast: AiCandidateForecastSuccess;
  readonly currentWeeklyOperatingCostCents: bigint;
  readonly availableCashCents: bigint;
  readonly personality: AiPersonalityProfile;
  readonly minScoreThresholdCost?: CostFixed;
}): AiFeatureScoreBreakdown {
  const { forecast, availableCashCents, personality } = params;
  const minThreshold = params.minScoreThresholdCost ?? MIN_AI_ACCEPT_SCORE_COST;

  const isV1Positioning =
    resolveCarrierPositioningMode(forecast.postBatchState.settings) === 'v1';

  // 1. Normalized expected weekly profit delta:
  // In 'legacy' mode, divide strictly by max(currentWeeklyOperatingCostCents, 1) for golden hash parity.
  // In 'v1' mode, include post-plan recurring operating scale + annualized capital denominator so
  // initial/growth aircraft acquisitions do not saturate normProfitDelta at +1.0 against a $2.5k empty-fleet overhead.
  const amortizedBaseWeeklyCost = forecast.amortizedBaseEstablishmentWeeklyCostCents ?? 0n;
  const effectiveWeeklyProfitDeltaCents =
    forecast.expectedWeeklyProfitDeltaCents - amortizedBaseWeeklyCost;
  const v1ScaleFloor =
    forecast.postPlanRecurringWeeklyOperatingCostCents +
    divRoundHalfAwayFromZero(forecast.totalPurchasePriceCents, 104n);
  const rawProfitDenom =
    isV1Positioning && v1ScaleFloor > params.currentWeeklyOperatingCostCents
      ? v1ScaleFloor
      : params.currentWeeklyOperatingCostCents;
  const profitDenom = rawProfitDenom > 1n ? rawProfitDenom : 1n;
  const normProfitDelta = clampNormalizedCostFeature(
    mulDivRoundHalfAwayFromZero(effectiveWeeklyProfitDeltaCents, COST_SCALE_BIGINT, profitDenom),
  );

  // 2. Normalized demand opportunity: passenger growth + underserved OD capture on profitable expansions.
  const paxDenom =
    forecast.baselineWeeklyPassengers > 1_000n ? forecast.baselineWeeklyPassengers : 1_000n;
  const paxRatio = mulDivRoundHalfAwayFromZero(
    forecast.expectedWeeklyPassengersDelta,
    COST_SCALE_BIGINT,
    paxDenom,
  );

  let rawDemandOpportunity = paxRatio;
  if (
    forecast.expectedWeeklyPassengersDelta > 0n &&
    effectiveWeeklyProfitDeltaCents >= 0n &&
    forecast.touchedMarketPotentialDemand > 0n
  ) {
    const unservedShare = mulDivRoundHalfAwayFromZero(
      forecast.touchedMarketUnservedDemandBefore,
      COST_SCALE_BIGINT,
      forecast.touchedMarketPotentialDemand,
    );
    rawDemandOpportunity = divRoundHalfAwayFromZero(paxRatio * 2n + unservedShare, 3n);
  }
  const normDemandOpportunity = clampNormalizedCostFeature(rawDemandOpportunity);

  // 3. Normalized network benefit: hub spoke expansion, triangle/through connectivity, and fleet preference fit.
  const spokeContribution = BigInt(forecast.homeSpokeDelta) * 250_000n;
  const throughOdContribution = BigInt(forecast.activeThroughOdDelta) * 350_000n;
  const rawThroughPaxTerm = mulDivRoundHalfAwayFromZero(
    forecast.expectedWeeklyThroughPassengersDelta,
    200_000n,
    500n,
  );
  const clampedThroughPaxTerm =
    rawThroughPaxTerm > 200_000n
      ? 200_000n
      : rawThroughPaxTerm < -200_000n
        ? -200_000n
        : rawThroughPaxTerm;

  let categoryContribution = 0n;
  if (!isV1Positioning) {
    for (const cat of forecast.purchasedAircraftCategories) {
      if (cat === personality.preferredCategories[0]) {
        categoryContribution += 350_000n;
      } else if (cat === personality.preferredCategories[1]) {
        categoryContribution -= 150_000n;
      } else {
        categoryContribution -= 350_000n;
      }
    }
  }

  const normNetworkBenefit = clampNormalizedCostFeature(
    spokeContribution + throughOdContribution + clampedThroughPaxTerm + categoryContribution,
  );

  // 4. Normalized capital exposure: purchase outlay & incremental burn vs available liquidity (negative when freeing capital).
  const cashDenom = availableCashCents > 1n ? availableCashCents : 1n;
  const fourWeekCostFloor = 4n * profitDenom;
  const releaseDenom =
    availableCashCents > fourWeekCostFloor
      ? availableCashCents
      : fourWeekCostFloor > 1n
        ? fourWeekCostFloor
        : 1n;

  let rawCapitalExposure = 0n;
  if (forecast.totalPurchasePriceCents > 0n) {
    const addedBurn4w =
      forecast.expectedWeeklyOperatingCostDeltaCents > 0n
        ? 4n * forecast.expectedWeeklyOperatingCostDeltaCents
        : 0n;
    rawCapitalExposure =
      availableCashCents <= 0n
        ? COST_SCALE_BIGINT
        : mulDivRoundHalfAwayFromZero(
            forecast.totalPurchasePriceCents + addedBurn4w,
            COST_SCALE_BIGINT,
            cashDenom,
          );
  } else if (
    forecast.horizonWeightedSaleProceedsCents > 0n ||
    forecast.expectedWeeklyOperatingCostDeltaCents < 0n
  ) {
    const savedBurn4w =
      forecast.expectedWeeklyOperatingCostDeltaCents < 0n
        ? 4n * -forecast.expectedWeeklyOperatingCostDeltaCents
        : 0n;
    rawCapitalExposure = -mulDivRoundHalfAwayFromZero(
      forecast.horizonWeightedSaleProceedsCents + savedBurn4w,
      COST_SCALE_BIGINT,
      releaseDenom,
    );
  } else if (forecast.expectedWeeklyOperatingCostDeltaCents > 0n) {
    rawCapitalExposure =
      availableCashCents <= 0n
        ? COST_SCALE_BIGINT
        : mulDivRoundHalfAwayFromZero(
            4n * forecast.expectedWeeklyOperatingCostDeltaCents,
            COST_SCALE_BIGINT,
            cashDenom,
          );
  }

  const normCapitalExposure = clampNormalizedCostFeature(rawCapitalExposure);

  const { weights } = personality;
  const weightedProfitTerm = mulCostFixed(weights.profitWeightCost, normProfitDelta);
  const weightedGrowthTerm = mulCostFixed(weights.growthWeightCost, normDemandOpportunity);
  const weightedConnectivityTerm = mulCostFixed(
    weights.connectivityWeightCost,
    normNetworkBenefit,
  );
  const weightedRiskPenaltyTerm = mulCostFixed(weights.riskWeightCost, normCapitalExposure);

  const totalScoreCost = asCostFixed(
    weightedProfitTerm + weightedGrowthTerm + weightedConnectivityTerm - weightedRiskPenaltyTerm,
  );

  const baseExpansionProfitable =
    amortizedBaseWeeklyCost === 0n || effectiveWeeklyProfitDeltaCents > 0n;

  return {
    normProfitDelta,
    normDemandOpportunity,
    normNetworkBenefit,
    normCapitalExposure,
    weightedProfitTerm,
    weightedGrowthTerm,
    weightedConnectivityTerm,
    weightedRiskPenaltyTerm,
    totalScoreCost,
    meetsThreshold: baseExpansionProfitable && totalScoreCost > minThreshold,
  };
}

export interface RankedScoredCandidate {
  readonly candidate: AiCandidatePlan;
  readonly forecast: AiCandidateForecastSuccess;
  readonly score: AiFeatureScoreBreakdown;
}

/**
 * Deterministic comparator for scored AI candidates:
 * 1. Descending fixed-point `totalScoreCost`
 * 2. Descending seeded `tieBreakDraw`
 * 3. Ascending locale-independent UTF-16 codepoint order of `candidateId`.
 */
export function compareScoredAiCandidates(
  a: RankedScoredCandidate,
  b: RankedScoredCandidate,
): number {
  if (a.score.totalScoreCost !== b.score.totalScoreCost) {
    return a.score.totalScoreCost > b.score.totalScoreCost ? -1 : 1;
  }
  if (
    resolveCarrierPositioningMode(a.forecast.postBatchState.settings) === 'v1' &&
    a.forecast.expectedWeeklyProfitDeltaCents !== b.forecast.expectedWeeklyProfitDeltaCents
  ) {
    return a.forecast.expectedWeeklyProfitDeltaCents > b.forecast.expectedWeeklyProfitDeltaCents
      ? -1
      : 1;
  }
  if (a.candidate.tieBreakDraw !== b.candidate.tieBreakDraw) {
    return b.candidate.tieBreakDraw - a.candidate.tieBreakDraw;
  }
  return compareCodepoint(a.candidate.candidateId, b.candidate.candidateId);
}

export type AiEvaluationOutcome = 'accepted' | 'rejected' | 'superseded_in_round';
export type AiRejectionSource = 'validator' | 'policy';
export type AiRejectionCode = ErrorCode | AiPolicyRejectionCode;

export interface AiCandidateEvaluationLogEntry {
  readonly roundIndex: number;
  readonly candidateId: string;
  readonly kind: AiCandidateKind;
  readonly batchId: BatchId;
  readonly description: string;
  readonly effectiveFromMinute: number;
  readonly outcome: AiEvaluationOutcome;
  readonly rejectionSource?: AiRejectionSource;
  readonly rejectionCode?: AiRejectionCode;
  readonly rejectionMessage?: string;
  readonly validatorReason?: string;
  readonly horizonWeeks?: number;
  readonly expectedWeeklyProfitDeltaCents?: bigint;
  readonly expectedWeeklyRevenueDeltaCents?: bigint;
  readonly expectedWeeklyOperatingCostDeltaCents?: bigint;
  readonly expectedWeeklyDepreciationDeltaCents?: bigint;
  readonly score?: AiFeatureScoreBreakdown;
}

export interface AiPlanningDecisionLog {
  readonly airlineId: string;
  readonly weekIndex: number;
  readonly simMinute: number;
  readonly nextBoundaryMinute: number;
  readonly personalityId: AiPersonalityId;
  readonly difficulty: Difficulty;
  readonly isDistressedAtStart: boolean;
  readonly startingCashCents: bigint;
  readonly endingProjectedCashCents: bigint;
  readonly startingEstimatedWeeklyOperatingCostCents: bigint;
  readonly endingEstimatedWeeklyOperatingCostCents: bigint;
  readonly acceptedBatchIds: readonly BatchId[];
  readonly evaluations: readonly AiCandidateEvaluationLogEntry[];
}

/**
 * Serializes an `AiPlanningDecisionLog` into a pure JSON-compatible record with explicit
 * decimal strings for `bigint` fields, suitable for storing on `WorldState.operationalMeta`
 * without affecting canonical state hashes.
 */
export function serializeAiDecisionLogToOperationalMeta(
  log: AiPlanningDecisionLog,
): Record<string, unknown> {
  return {
    airlineId: log.airlineId,
    weekIndex: log.weekIndex,
    simMinute: log.simMinute,
    nextBoundaryMinute: log.nextBoundaryMinute,
    personalityId: log.personalityId,
    difficulty: log.difficulty,
    isDistressedAtStart: log.isDistressedAtStart,
    startingCashCents: serializeBigIntDecimal(log.startingCashCents),
    endingProjectedCashCents: serializeBigIntDecimal(log.endingProjectedCashCents),
    startingEstimatedWeeklyOperatingCostCents: serializeBigIntDecimal(
      log.startingEstimatedWeeklyOperatingCostCents,
    ),
    endingEstimatedWeeklyOperatingCostCents: serializeBigIntDecimal(
      log.endingEstimatedWeeklyOperatingCostCents,
    ),
    acceptedBatchIds: [...log.acceptedBatchIds],
    evaluations: log.evaluations.map((ev) => ({
      roundIndex: ev.roundIndex,
      candidateId: ev.candidateId,
      kind: ev.kind,
      batchId: ev.batchId,
      description: ev.description,
      effectiveFromMinute: ev.effectiveFromMinute,
      outcome: ev.outcome,
      ...(ev.rejectionSource ? { rejectionSource: ev.rejectionSource } : {}),
      ...(ev.rejectionCode ? { rejectionCode: ev.rejectionCode } : {}),
      ...(ev.rejectionMessage ? { rejectionMessage: ev.rejectionMessage } : {}),
      ...(ev.validatorReason ? { validatorReason: ev.validatorReason } : {}),
      ...(ev.horizonWeeks !== undefined ? { horizonWeeks: ev.horizonWeeks } : {}),
      ...(ev.expectedWeeklyProfitDeltaCents !== undefined
        ? {
            expectedWeeklyProfitDeltaCents: serializeBigIntDecimal(
              ev.expectedWeeklyProfitDeltaCents,
            ),
          }
        : {}),
      ...(ev.expectedWeeklyRevenueDeltaCents !== undefined
        ? {
            expectedWeeklyRevenueDeltaCents: serializeBigIntDecimal(
              ev.expectedWeeklyRevenueDeltaCents,
            ),
          }
        : {}),
      ...(ev.expectedWeeklyOperatingCostDeltaCents !== undefined
        ? {
            expectedWeeklyOperatingCostDeltaCents: serializeBigIntDecimal(
              ev.expectedWeeklyOperatingCostDeltaCents,
            ),
          }
        : {}),
      ...(ev.expectedWeeklyDepreciationDeltaCents !== undefined
        ? {
            expectedWeeklyDepreciationDeltaCents: serializeBigIntDecimal(
              ev.expectedWeeklyDepreciationDeltaCents,
            ),
          }
        : {}),
      ...(ev.score
        ? {
            score: {
              normProfitDelta: serializeBigIntDecimal(ev.score.normProfitDelta),
              normDemandOpportunity: serializeBigIntDecimal(ev.score.normDemandOpportunity),
              normNetworkBenefit: serializeBigIntDecimal(ev.score.normNetworkBenefit),
              normCapitalExposure: serializeBigIntDecimal(ev.score.normCapitalExposure),
              totalScoreCost: serializeBigIntDecimal(ev.score.totalScoreCost),
              meetsThreshold: ev.score.meetsThreshold,
            },
          }
        : {}),
    })),
  };
}

export interface EvaluateSingleAiBatchResult {
  readonly accepted: boolean;
  readonly logEntry: AiCandidateEvaluationLogEntry;
  readonly postBatchState?: AiCandidateForecastSuccess['postBatchState'];
  readonly batch: CommandBatch;
}
