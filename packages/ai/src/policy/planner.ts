import {
  createSeededRng,
  resolveCarrierPositioningMode,
  resolveWorldClockMode,
  type AircraftId,
  type AirportId,
  type CommandBatch,
  type CostFixed,
  type Difficulty,
} from '@airline-tycoon/shared';
import {
  refreshMaterializedOccurrences,
  type CatalogIndex,
  type SimulationEconomicConfig,
} from '@airline-tycoon/simulation';
import {
  generateAiCandidatePlans,
  type AiCandidatePlan,
} from '../candidates/generator.js';
import {
  createAiRoundBaselineCache,
  evaluateAiCandidateForecast,
} from '../forecast/evaluator.js';
import {
  compareScoredAiCandidates,
  scoreAiCandidateForecast,
  type AiCandidateEvaluationLogEntry,
  type AiPlanningDecisionLog,
  type RankedScoredCandidate,
} from '../score/scorer.js';
import {
  checkBaseExpansionPolicy,
  checkDiscretionaryPurchaseCashReserve,
  checkPartnershipCooldown,
  checkRouteReversalCooldown,
  isAirlineFinanciallyDistressed,
  recordAcceptedBatchInCooldownMemory,
  recordAcceptedBatchInPartnershipCooldownMemory,
  type AiPartnershipCooldownMemory,
  type AiRouteCooldownMemory,
} from './cooldowns.js';
import {
  DIFFICULTY_BUDGETS,
  MIN_AI_ACCEPT_SCORE_COST,
  resolveAiPersonality,
  type AiDifficultyBudget,
  type AiPersonalityId,
  type AiPersonalityProfile,
} from './personalities.js';
import type { AiPlanningSnapshot } from './snapshot.js';

export interface PlanRivalAirlineWeekParams {
  /** Strict public-barrier snapshot produced by `buildAiPlanningSnapshot`. */
  readonly snapshot: AiPlanningSnapshot;
  readonly catalog: CatalogIndex;
  readonly difficulty?: Difficulty;
  readonly personalityId?: AiPersonalityId;
  readonly customPersonality?: AiPersonalityProfile;
  readonly customBudget?: AiDifficultyBudget;
  readonly minScoreThresholdCost?: CostFixed;
  readonly economicConfig?: Partial<SimulationEconomicConfig>;
  /**
   * Optional explicit candidate plans injected alongside (or replacing) generated candidates
   * for deterministic policy/validator regression testing.
   */
  readonly injectedCandidates?: readonly AiCandidatePlan[];
  readonly includeGeneratedCandidates?: boolean;
  /** Optional fixed expectedVersion stamped onto accepted batch envelopes (e.g. `0` for chunk-size-invariant phase-30 queue events). */
  readonly batchExpectedVersion?: number;
  /** Optional airports excluded from destination selection (used only during initial world creation seeding). */
  readonly excludedAirportIds?: ReadonlySet<AirportId>;
}

export interface AiWeeklyPlanningResult {
  readonly acceptedBatches: readonly CommandBatch[];
  readonly updatedCooldownMemory: AiRouteCooldownMemory;
  readonly updatedPartnershipCooldownMemory: AiPartnershipCooldownMemory;
  readonly decisionLog: AiPlanningDecisionLog;
}

/**
 * Pure, deterministic weekly AI decision engine (`GAME_DESIGN.md` §8 & M3-A):
 * - Consumes ONLY `AiPlanningSnapshot` (public market data + own private state) and static `CatalogIndex`.
 * - Zero LLMs, zero `Math.random`, zero wall clock, zero mutation of caller `WorldState` or `WorldState.rng`.
 * - Executes up to `3` sequential action rounds on an isolated working copy, recomputing remaining cash,
 *   estimated weekly operating-cost reserve, fleet timelines, cooldown memory, and global rolling airport slots
 *   after each accepted action so actions `1..3` compose validly.
 */
export function planRivalAirlineWeek(
  params: PlanRivalAirlineWeekParams,
): AiWeeklyPlanningResult {
  const { snapshot, catalog } = params;
  const difficulty: Difficulty = params.difficulty ?? 'normal';
  const budget = params.customBudget ?? DIFFICULTY_BUDGETS[difficulty];
  const personality =
    params.customPersonality ??
    resolveAiPersonality(snapshot.self.airlineId, snapshot.seed, params.personalityId);
  const minScoreThresholdCost = params.minScoreThresholdCost ?? MIN_AI_ACCEPT_SCORE_COST;
  const includeGenerated = params.includeGeneratedCandidates ?? true;

  const airlineId = snapshot.self.airlineId;
  const isV1Realtime =
    resolveCarrierPositioningMode(snapshot.settings) === 'v1' &&
    resolveWorldClockMode(snapshot.settings) === 'realtime';
  // Seed strictly from (seed, airlineId, weekIndex/simMinute) so AI planning is 100% invariant to
  // chunk-size (`currentVersion`) and `importWorld` worldId reassignment, while keeping 'legacy' hashes bit-identical.
  const rng = createSeededRng(
    isV1Realtime
      ? `${snapshot.seed}:ai-plan-v2:${airlineId}:m${String(Number(snapshot.simMinute))}`
      : `${snapshot.seed}:ai-plan:${airlineId}:w${String(snapshot.weekIndex)}`,
  );

  let workingState = snapshot.sandboxState;
  let workingCooldownMemory = snapshot.self.cooldownMemory;
  let workingPartnershipCooldownMemory = snapshot.self.partnershipCooldownMemory;
  let workingEstimatedOperatingCostCents = snapshot.self.estimatedWeeklyOperatingCostCents;
  const preExistingOwnAircraftIds = new Set<AircraftId>(
    snapshot.self.fleet.map((ac) => ac.id),
  );

  const startingCashCents = snapshot.self.cashCents;
  const isDistressedAtStart = isAirlineFinanciallyDistressed({
    status: snapshot.self.status,
    cashCents: startingCashCents,
    estimatedWeeklyOperatingCostCents: workingEstimatedOperatingCostCents,
    latestOperationalProfitCents: snapshot.self.latestOperationalProfitCents,
  });

  const acceptedBatches: CommandBatch[] = [];
  const evaluations: AiCandidateEvaluationLogEntry[] = [];

  if (snapshot.self.status === 'bankrupt') {
    for (const inj of params.injectedCandidates ?? []) {
      evaluations.push({
        roundIndex: 1,
        candidateId: inj.candidateId,
        kind: inj.kind,
        batchId: inj.batch.id,
        description: inj.description,
        effectiveFromMinute: inj.effectiveFromMinute,
        outcome: 'rejected',
        rejectionSource: 'policy',
        rejectionCode: 'AIRLINE_BANKRUPT',
        rejectionMessage: `Airline "${airlineId}" is bankrupt and cannot issue new operational batches`,
      });
    }

    return {
      acceptedBatches: [],
      updatedCooldownMemory: workingCooldownMemory,
      updatedPartnershipCooldownMemory: workingPartnershipCooldownMemory,
      decisionLog: {
        airlineId,
        weekIndex: snapshot.weekIndex,
        simMinute: Number(snapshot.simMinute),
        nextBoundaryMinute: Number(snapshot.nextBoundaryMinute),
        personalityId: personality.id,
        difficulty,
        isDistressedAtStart,
        startingCashCents,
        endingProjectedCashCents: startingCashCents,
        startingEstimatedWeeklyOperatingCostCents:
          snapshot.self.estimatedWeeklyOperatingCostCents,
        endingEstimatedWeeklyOperatingCostCents: workingEstimatedOperatingCostCents,
        acceptedBatchIds: [],
        evaluations,
      },
    };
  }

  // In 'v1' + 'realtime' staggered waves (ADR 0015/0016 §2.7.3), execute 1 high-conviction atomic
  // action batch per staggered wave unless caller explicitly supplied a customBudget (e.g. initial world seeding).
  const maxActions =
    isV1Realtime && params.customBudget === undefined
      ? Math.min(1, Math.max(0, budget.maxAcceptedActionsPerWeek))
      : Math.min(3, Math.max(0, budget.maxAcceptedActionsPerWeek));
  let baseExpandedThisWeek = false;

  for (let roundIndex = 1; roundIndex <= maxActions; roundIndex += 1) {
    const workingAirline = workingState.airlines[airlineId];
    if (!workingAirline || workingAirline.status === 'bankrupt') {
      break;
    }

    const roundIsDistressed = isAirlineFinanciallyDistressed({
      status: workingAirline.status,
      cashCents: workingAirline.ledger.cash,
      estimatedWeeklyOperatingCostCents: workingEstimatedOperatingCostCents,
      latestOperationalProfitCents: snapshot.self.latestOperationalProfitCents,
    });

    const baseline = createAiRoundBaselineCache({
      state: workingState,
      airlineId,
      nextBoundaryMinute: snapshot.nextBoundaryMinute,
      catalog,
      currentWeeklyOperatingCostCents: workingEstimatedOperatingCostCents,
      ...(params.economicConfig ? { economicConfig: params.economicConfig } : {}),
    });
    workingEstimatedOperatingCostCents = baseline.currentWeeklyOperatingCostCents;

    const generated = includeGenerated
      ? generateAiCandidatePlans({
          snapshot,
          workingState,
          catalog,
          personality,
          budget,
          rng,
          roundIndex,
          preExistingOwnAircraftIds,
          isDistressed: roundIsDistressed,
          baseExpandedThisWeek,
          currentWeeklyOperatingCostCents: baseline.currentWeeklyOperatingCostCents,
          ...(params.excludedAirportIds ? { excludedAirportIds: params.excludedAirportIds } : {}),
        })
      : [];

    const roundCandidates: AiCandidatePlan[] =
      roundIndex === 1 && params.injectedCandidates && params.injectedCandidates.length > 0
        ? [...params.injectedCandidates, ...generated]
        : [...generated];

    if (roundCandidates.length === 0) {
      break;
    }

    const eligibleRanked: RankedScoredCandidate[] = [];
    const pendingRoundEntries = new Map<string, AiCandidateEvaluationLogEntry>();

    for (const candidate of roundCandidates) {
      // 1. Shared authoritative command validator & multi-week horizon forecast.
      const forecast = evaluateAiCandidateForecast({
        candidate,
        baseline,
      });

      if (!forecast.valid) {
        const validatorReason =
          typeof forecast.validatorError.details?.reason === 'string'
            ? forecast.validatorError.details.reason
            : undefined;
        evaluations.push({
          roundIndex,
          candidateId: candidate.candidateId,
          kind: candidate.kind,
          batchId: candidate.batch.id,
          description: candidate.description,
          effectiveFromMinute: candidate.effectiveFromMinute,
          outcome: 'rejected',
          rejectionSource: 'validator',
          rejectionCode: forecast.validatorError.code,
          rejectionMessage: forecast.validatorError.message,
          ...(validatorReason ? { validatorReason } : {}),
        });
        continue;
      }

      // 2. Discretionary 4-week operating-cost cash reserve check (excluding disposal gain/loss).
      const reserveCheck = checkDiscretionaryPurchaseCashReserve({
        batch: candidate.batch,
        catalog,
        availableCashCents: workingAirline.ledger.cash,
        estimatedWeeklyOperatingCostCents: baseline.currentWeeklyOperatingCostCents,
        state: workingState,
        ...(workingState.settings.baseEstablishmentCostCents !== undefined
          ? { baseEstablishmentCostCents: workingState.settings.baseEstablishmentCostCents }
          : {}),
      });

      if (!reserveCheck.allowed) {
        evaluations.push({
          roundIndex,
          candidateId: candidate.candidateId,
          kind: candidate.kind,
          batchId: candidate.batch.id,
          description: candidate.description,
          effectiveFromMinute: forecast.actualEffectiveMinute,
          outcome: 'rejected',
          rejectionSource: 'policy',
          rejectionCode: 'INSUFFICIENT_CASH_RESERVE',
          ...(reserveCheck.reason ? { rejectionMessage: reserveCheck.reason } : {}),
          horizonWeeks: forecast.horizonWeeks,
          expectedWeeklyProfitDeltaCents: forecast.expectedWeeklyProfitDeltaCents,
          expectedWeeklyRevenueDeltaCents: forecast.expectedWeeklyRevenueDeltaCents,
          expectedWeeklyOperatingCostDeltaCents: forecast.expectedWeeklyOperatingCostDeltaCents,
          expectedWeeklyDepreciationDeltaCents: forecast.expectedWeeklyDepreciationDeltaCents,
        });
        continue;
      }

      // 3. 4-week route entry/exit reversal cooldown check (overridden under financial distress).
      const cooldownCheck = checkRouteReversalCooldown({
        beforeState: workingState,
        afterState: forecast.postBatchState,
        batch: candidate.batch,
        airlineId,
        currentWeekIndex: snapshot.weekIndex,
        cooldownMemory: workingCooldownMemory,
        isDistressed: roundIsDistressed,
      });

      if (!cooldownCheck.allowed) {
        evaluations.push({
          roundIndex,
          candidateId: candidate.candidateId,
          kind: candidate.kind,
          batchId: candidate.batch.id,
          description: candidate.description,
          effectiveFromMinute: forecast.actualEffectiveMinute,
          outcome: 'rejected',
          rejectionSource: 'policy',
          rejectionCode: 'COOLDOWN_ROUTE_REVERSAL',
          ...(cooldownCheck.reason ? { rejectionMessage: cooldownCheck.reason } : {}),
          horizonWeeks: forecast.horizonWeeks,
          expectedWeeklyProfitDeltaCents: forecast.expectedWeeklyProfitDeltaCents,
          expectedWeeklyRevenueDeltaCents: forecast.expectedWeeklyRevenueDeltaCents,
          expectedWeeklyOperatingCostDeltaCents: forecast.expectedWeeklyOperatingCostDeltaCents,
          expectedWeeklyDepreciationDeltaCents: forecast.expectedWeeklyDepreciationDeltaCents,
        });
        continue;
      }

      // 3b. 4-week bilateral partnership reversal cooldown check (prevents offer/end oscillation).
      const partnershipCooldownCheck = checkPartnershipCooldown({
        beforeState: workingState,
        batch: candidate.batch,
        airlineId,
        currentWeekIndex: snapshot.weekIndex,
        partnershipCooldownMemory: workingPartnershipCooldownMemory,
      });

      if (!partnershipCooldownCheck.allowed) {
        evaluations.push({
          roundIndex,
          candidateId: candidate.candidateId,
          kind: candidate.kind,
          batchId: candidate.batch.id,
          description: candidate.description,
          effectiveFromMinute: forecast.actualEffectiveMinute,
          outcome: 'rejected',
          rejectionSource: 'policy',
          rejectionCode: 'COOLDOWN_PARTNERSHIP_REVERSAL',
          ...(partnershipCooldownCheck.reason
            ? { rejectionMessage: partnershipCooldownCheck.reason }
            : {}),
          horizonWeeks: forecast.horizonWeeks,
          expectedWeeklyProfitDeltaCents: forecast.expectedWeeklyProfitDeltaCents,
          expectedWeeklyRevenueDeltaCents: forecast.expectedWeeklyRevenueDeltaCents,
          expectedWeeklyOperatingCostDeltaCents: forecast.expectedWeeklyOperatingCostDeltaCents,
          expectedWeeklyDepreciationDeltaCents: forecast.expectedWeeklyDepreciationDeltaCents,
        });
        continue;
      }

      // 3c. Require mutual benefit before offering or accepting a bilateral partnership.
      const isPartnershipOfferOrAccept = candidate.batch.commands.some(
        (env) =>
          env.command.kind === 'OfferPartnership' || env.command.kind === 'AcceptPartnership',
      );
      if (isPartnershipOfferOrAccept && !forecast.partnershipSynergy?.mutuallyBeneficial) {
        evaluations.push({
          roundIndex,
          candidateId: candidate.candidateId,
          kind: candidate.kind,
          batchId: candidate.batch.id,
          description: candidate.description,
          effectiveFromMinute: forecast.actualEffectiveMinute,
          outcome: 'rejected',
          rejectionSource: 'policy',
          rejectionCode: 'PARTNERSHIP_NO_MUTUAL_SYNERGY',
          rejectionMessage:
            'Bilateral partnership offer/acceptance rejected: insufficient mutual connecting synergy for both airlines',
          horizonWeeks: forecast.horizonWeeks,
          expectedWeeklyProfitDeltaCents: forecast.expectedWeeklyProfitDeltaCents,
          expectedWeeklyRevenueDeltaCents: forecast.expectedWeeklyRevenueDeltaCents,
          expectedWeeklyOperatingCostDeltaCents: forecast.expectedWeeklyOperatingCostDeltaCents,
          expectedWeeklyDepreciationDeltaCents: forecast.expectedWeeklyDepreciationDeltaCents,
        });
        continue;
      }

      // 3d. Enforce autonomous base-expansion cap, multi-week cooldown, and intra-week limit (<= 1/week).
      const baseExpansionCheck = checkBaseExpansionPolicy({
        state: workingState,
        airlineId,
        batch: candidate.batch,
        currentWeekIndex: snapshot.weekIndex,
        maxOperatingBases: personality.maxOperatingBases,
        cooldownWeeks: personality.baseExpansionCooldownWeeks,
        baseExpandedThisWeek,
      });

      if (!baseExpansionCheck.allowed && baseExpansionCheck.rejectionCode) {
        evaluations.push({
          roundIndex,
          candidateId: candidate.candidateId,
          kind: candidate.kind,
          batchId: candidate.batch.id,
          description: candidate.description,
          effectiveFromMinute: forecast.actualEffectiveMinute,
          outcome: 'rejected',
          rejectionSource: 'policy',
          rejectionCode: baseExpansionCheck.rejectionCode,
          ...(baseExpansionCheck.reason ? { rejectionMessage: baseExpansionCheck.reason } : {}),
          horizonWeeks: forecast.horizonWeeks,
          expectedWeeklyProfitDeltaCents: forecast.expectedWeeklyProfitDeltaCents,
          expectedWeeklyRevenueDeltaCents: forecast.expectedWeeklyRevenueDeltaCents,
          expectedWeeklyOperatingCostDeltaCents: forecast.expectedWeeklyOperatingCostDeltaCents,
          expectedWeeklyDepreciationDeltaCents: forecast.expectedWeeklyDepreciationDeltaCents,
        });
        continue;
      }

      // 4. Fixed-point utility scoring & > 0.05 (50,000) threshold filter.
      const score = scoreAiCandidateForecast({
        forecast,
        currentWeeklyOperatingCostCents: baseline.currentWeeklyOperatingCostCents,
        availableCashCents: workingAirline.ledger.cash,
        personality,
        minScoreThresholdCost,
      });

      if (!score.meetsThreshold) {
        evaluations.push({
          roundIndex,
          candidateId: candidate.candidateId,
          kind: candidate.kind,
          batchId: candidate.batch.id,
          description: candidate.description,
          effectiveFromMinute: forecast.actualEffectiveMinute,
          outcome: 'rejected',
          rejectionSource: 'policy',
          rejectionCode: 'SCORE_BELOW_THRESHOLD',
          rejectionMessage: `Utility score ${score.totalScoreCost.toString()} <= threshold ${minScoreThresholdCost.toString()}`,
          horizonWeeks: forecast.horizonWeeks,
          expectedWeeklyProfitDeltaCents: forecast.expectedWeeklyProfitDeltaCents,
          expectedWeeklyRevenueDeltaCents: forecast.expectedWeeklyRevenueDeltaCents,
          expectedWeeklyOperatingCostDeltaCents: forecast.expectedWeeklyOperatingCostDeltaCents,
          expectedWeeklyDepreciationDeltaCents: forecast.expectedWeeklyDepreciationDeltaCents,
          score,
        });
        continue;
      }

      eligibleRanked.push({ candidate, forecast, score });
      pendingRoundEntries.set(candidate.candidateId, {
        roundIndex,
        candidateId: candidate.candidateId,
        kind: candidate.kind,
        batchId: candidate.batch.id,
        description: candidate.description,
        effectiveFromMinute: forecast.actualEffectiveMinute,
        outcome: 'superseded_in_round',
        horizonWeeks: forecast.horizonWeeks,
        expectedWeeklyProfitDeltaCents: forecast.expectedWeeklyProfitDeltaCents,
        expectedWeeklyRevenueDeltaCents: forecast.expectedWeeklyRevenueDeltaCents,
        expectedWeeklyOperatingCostDeltaCents: forecast.expectedWeeklyOperatingCostDeltaCents,
        expectedWeeklyDepreciationDeltaCents: forecast.expectedWeeklyDepreciationDeltaCents,
        score,
      });
    }

    if (eligibleRanked.length === 0) {
      break;
    }

    eligibleRanked.sort(compareScoredAiCandidates);
    const winner = eligibleRanked[0];
    if (!winner) {
      break;
    }

    // Record outcomes for all threshold-passing candidates in canonical round order.
    for (const candidate of roundCandidates) {
      const entry = pendingRoundEntries.get(candidate.candidateId);
      if (!entry) continue;
      if (candidate.candidateId === winner.candidate.candidateId) {
        evaluations.push({
          ...entry,
          outcome: 'accepted',
        });
      } else {
        evaluations.push(entry);
      }
    }

    // Commit winner onto isolated working state so subsequent rounds 2..3 compose validly!
    workingCooldownMemory = recordAcceptedBatchInCooldownMemory({
      beforeState: workingState,
      afterState: winner.forecast.postBatchState,
      batch: winner.candidate.batch,
      airlineId,
      currentWeekIndex: snapshot.weekIndex,
      cooldownMemory: workingCooldownMemory,
    });
    workingPartnershipCooldownMemory = recordAcceptedBatchInPartnershipCooldownMemory({
      beforeState: workingState,
      batch: winner.candidate.batch,
      airlineId,
      currentWeekIndex: snapshot.weekIndex,
      partnershipCooldownMemory: workingPartnershipCooldownMemory,
    });
    if (winner.candidate.batch.commands.some((env) => env.command.kind === 'EstablishBase')) {
      baseExpandedThisWeek = true;
    }

    workingState =
      roundIndex < maxActions
        ? refreshMaterializedOccurrences({
            state: winner.forecast.postBatchState,
            catalog,
            nextBoundaryMinute: snapshot.nextBoundaryMinute,
          })
        : winner.forecast.postBatchState;
    workingEstimatedOperatingCostCents = winner.forecast.postPlanRecurringWeeklyOperatingCostCents;

    const stampedExpectedVersion = params.batchExpectedVersion ?? snapshot.currentVersion;
    const committedBatch: CommandBatch = {
      id: winner.candidate.batch.id,
      commands: winner.candidate.batch.commands.map((env) => ({
        ...env,
        expectedVersion: stampedExpectedVersion,
      })),
    };
    acceptedBatches.push(committedBatch);
  }

  const endingCashCents = workingState.airlines[airlineId]?.ledger.cash ?? startingCashCents;

  return {
    acceptedBatches,
    updatedCooldownMemory: workingCooldownMemory,
    updatedPartnershipCooldownMemory: workingPartnershipCooldownMemory,
    decisionLog: {
      airlineId,
      weekIndex: snapshot.weekIndex,
      simMinute: Number(snapshot.simMinute),
      nextBoundaryMinute: Number(snapshot.nextBoundaryMinute),
      personalityId: personality.id,
      difficulty,
      isDistressedAtStart,
      startingCashCents,
      endingProjectedCashCents: endingCashCents,
      startingEstimatedWeeklyOperatingCostCents: snapshot.self.estimatedWeeklyOperatingCostCents,
      endingEstimatedWeeklyOperatingCostCents: workingEstimatedOperatingCostCents,
      acceptedBatchIds: acceptedBatches.map((b) => b.id),
      evaluations,
    },
  };
}
