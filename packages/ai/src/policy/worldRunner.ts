import {
  asSimMinute,
  compareCodepoint,
  type AirlineId,
  type AirportId,
  type BatchId,
  type CommandBatch,
  type CostFixed,
  type Difficulty,
} from '@airline-tycoon/shared';
import {
  activateDueScheduleRevisions,
  applyCommandBatch,
  applyRealtimeCommandBatch,
  resolveCarrierPositioningMode,
  resolveWorldClockMode,
  type AiPlanningHook,
  type AiPlanningHookOutput,
  type CatalogIndex,
  type SimulationEconomicConfig,
  type SimulationLedgerEntry,
  type WorldState,
} from '@airline-tycoon/simulation';
import type { AiPlanningDecisionLog } from '../score/scorer.js';
import {
  DIFFICULTY_BUDGETS,
  resolveWorldAiPersonality,
  type AiDifficultyBudget,
  type AiPersonalityId,
} from './personalities.js';
import { planRivalAirlineWeek } from './planner.js';
import { seedInitialRivalNetworksV1Analytical } from './day0AnalyticalSeeder.js';
import { buildAiPlanningSnapshot } from './snapshot.js';

export interface AiRivalPlanSummary {
  readonly airlineId: AirlineId;
  readonly candidateCount: number;
  readonly acceptedBatchCount: number;
}

/**
 * Pure dependency-inverted rival planning profiler hook (`packages/ai` never calls wall-clock APIs).
 */
export interface AiPlanningProfiler {
  startRival?(airlineId: AirlineId): (summary: AiRivalPlanSummary) => void;
}

export interface CreateWorldAiPlanningHookOptions {
  /** Override world difficulty (defaults to `state.settings.difficulty ?? 'normal'`). */
  readonly difficulty?: Difficulty;
  readonly customBudget?: AiDifficultyBudget;
  readonly minScoreThresholdCost?: CostFixed;
  readonly economicConfig?: Partial<SimulationEconomicConfig>;
  readonly personalityOverrides?: Readonly<Record<string, AiPersonalityId>>;
  /** Optional wall-clock-free passive profiler for per-rival timing & candidate counts. */
  readonly profiler?: AiPlanningProfiler;
}

/**
 * Creates the deterministic priority-30 multi-rival `AiPlanningHook` wired by `apps/server`
 * into `advanceTo` / `advanceWeek` (keeping `packages/simulation` 100% free of `@airline-tycoon/ai` imports):
 *
 * - Runs after weekly accounting close at `(W * 10080, priority 30)` against the **same committed
 *   post-close WorldState snapshot** for every active non-bankrupt AI rival in canonical `compareCodepoint` order
 *   so Rival B never observes Rival A's or the player's unexecuted priority-40 batches.
 * - Uses canonical `expectedVersion: 0` on enqueued AI batches so queued `command_batch` events inside
 *   `WorldState.eventQueue` are 100% chunk-size (`maxEvents`) and checkpoint (`exportWorld -> importWorld`) invariant.
 * - Returns `{ commandBatches, decisionLogs }` so decision traces attach to non-canonical
 *   `operationalMeta.lastAiDecisionLogs` without affecting canonical hashes or leaking to players.
 */
export function createWorldAiPlanningHook(
  options: CreateWorldAiPlanningHookOptions = {},
): AiPlanningHook {
  return ({ state, catalog, weekReport, targetAirlineIds }): AiPlanningHookOutput => {
    const targetSet =
      targetAirlineIds && targetAirlineIds.length > 0 ? new Set<AirlineId>(targetAirlineIds) : null;
    const aiAirlines = Object.values(state.airlines)
      .filter((a) => !a.isHuman && a.status !== 'bankrupt' && (!targetSet || targetSet.has(a.id)))
      .sort((a, b) => compareCodepoint(a.id, b.id));

    if (aiAirlines.length === 0) {
      return { commandBatches: [], decisionLogs: [] };
    }

    const difficulty: Difficulty = options.difficulty ?? state.settings.difficulty ?? 'normal';
    const commandBatches: CommandBatch[] = [];
    const decisionLogs: AiPlanningDecisionLog[] = [];

    // Prune already-completed historical bookings & finished prior-week occurrences ONCE across
    // all rivals on the committed post-close snapshot so per-rival public projection stays O(1)
    // across 52+ week campaigns (never mutating authoritative `state`).
    const simMinuteNum = Number(state.clock.simMinute);
    const activeOccurrences: Record<string, (typeof state.occurrences)[string]> = {};
    for (const [occId, occ] of Object.entries(state.occurrences)) {
      if (Number(occ.arrivalMinute) + occ.reservedDwellAfterArrivalMinutes > simMinuteNum) {
        activeOccurrences[occId] = occ;
      }
    }
    const activeBookings: Record<string, (typeof state.bookings)[string]> = {};
    for (const [bId, b] of Object.entries(state.bookings)) {
      if (b.status !== 'completed') {
        activeBookings[bId] = b;
      }
    }
    const planningBaseState: WorldState = {
      ...state,
      occurrences: activeOccurrences,
      bookings: activeBookings,
    };

    for (const rival of aiAirlines) {
      const stopRival = options.profiler?.startRival?.(rival.id);
      try {
        const snapshot = buildAiPlanningSnapshot(planningBaseState, rival.id, {
          catalog,
          recentWeekReports: [weekReport],
          ...(options.economicConfig ? { economicConfig: options.economicConfig } : {}),
        });
        const personality = resolveWorldAiPersonality(
          state,
          rival.id,
          options.personalityOverrides?.[rival.id],
        );
        const plan = planRivalAirlineWeek({
          snapshot,
          catalog,
          difficulty,
          customPersonality: personality,
          ...(options.customBudget ? { customBudget: options.customBudget } : {}),
          ...(options.minScoreThresholdCost !== undefined
            ? { minScoreThresholdCost: options.minScoreThresholdCost }
            : {}),
          ...(options.economicConfig ? { economicConfig: options.economicConfig } : {}),
          batchExpectedVersion: 0,
        });
        commandBatches.push(...plan.acceptedBatches);
        decisionLogs.push(plan.decisionLog);
        stopRival?.({
          airlineId: rival.id,
          candidateCount: plan.decisionLog.evaluations.length,
          acceptedBatchCount: plan.acceptedBatches.length,
        });
      } catch (err) {
        stopRival?.({
          airlineId: rival.id,
          candidateCount: 0,
          acceptedBatchCount: 0,
        });
        throw err;
      }
    }

    return {
      commandBatches,
      decisionLogs,
    };
  };
}

export interface SeedInitialRivalNetworksParams {
  readonly state: WorldState;
  readonly catalog: CatalogIndex;
  /** Optional player home airport ID excluded from initial starter routes so player hub slots stay open at Week 1. */
  readonly playerHomeAirportId?: AirportId;
  readonly difficulty?: Difficulty;
  /** Starter atomic plans per AI rival (default: 1 aircraft + route plan paid strictly from own starting cash). */
  readonly maxStarterBatchesPerRival?: number;
  readonly economicConfig?: Partial<SimulationEconomicConfig>;
  readonly personalityOverrides?: Readonly<Record<string, AiPersonalityId>>;
}

export interface SeedInitialRivalNetworksResult {
  readonly state: WorldState;
  readonly ledgerEntries: readonly SimulationLedgerEntry[];
  readonly seededBatchIds: readonly BatchId[];
  readonly decisionLogs: readonly AiPlanningDecisionLog[];
}

/**
 * Seeds initial starter networks for all non-human active AI rivals at world creation (minute 0)
 * using validated atomic `CommandBatch`es paid strictly from each rival's own starting equity/cash:
 * - Zero free aircraft, zero hidden cash, zero slot or runway bypasses.
 * - Activates `effectiveFromMinute: 0` starter revisions immediately so rivals operate live public routes
 *   visible on the World Map and Rivals screen from Week 1.
 * - Preserves `clock: (0, 30, 0)`, `currentVersion: 0`, and full `validateWorldStateInvariants` compliance.
 */
export function seedInitialRivalNetworks(
  params: SeedInitialRivalNetworksParams,
): SeedInitialRivalNetworksResult {
  if (resolveCarrierPositioningMode(params.state.settings) === 'v1') {
    return seedInitialRivalNetworksV1Analytical(params);
  }
  const { state, catalog } = params;
  const difficulty: Difficulty = params.difficulty ?? state.settings.difficulty ?? 'normal';
  const maxStarter = Math.max(0, Math.min(3, params.maxStarterBatchesPerRival ?? 1));
  const excludedAirportIds = params.playerHomeAirportId
    ? new Set<AirportId>([params.playerHomeAirportId])
    : undefined;

  const baseBudget = DIFFICULTY_BUDGETS[difficulty];
  const starterBudget: AiDifficultyBudget = {
    ...baseBudget,
    maxAcceptedActionsPerWeek: maxStarter,
    // Keep world creation snappy while exploring diverse starter destinations and triangles.
    maxMarketDestinations: Math.min(baseBudget.maxMarketDestinations, 6),
    maxTrianglePairs: Math.min(baseBudget.maxTrianglePairs, 2),
    maxAnchorsPerPattern: Math.min(baseBudget.maxAnchorsPerPattern, 2),
    maxPatternsPerRoute: Math.min(baseBudget.maxPatternsPerRoute, 2),
    maxEvaluatedCandidatesPerRound: Math.min(baseBudget.maxEvaluatedCandidatesPerRound, 14),
  };

  const aiAirlines = Object.values(state.airlines)
    .filter((a) => !a.isHuman && a.status !== 'bankrupt')
    .sort((a, b) => compareCodepoint(a.id, b.id));

  let workingState = state;
  const ledgerEntries: SimulationLedgerEntry[] = [];
  const seededBatchIds: BatchId[] = [];
  const decisionLogs: AiPlanningDecisionLog[] = [];

  if (maxStarter === 0 || aiAirlines.length === 0) {
    return {
      state: workingState,
      ledgerEntries,
      seededBatchIds,
      decisionLogs,
    };
  }

  for (const rival of aiAirlines) {
    const snapshot = buildAiPlanningSnapshot(workingState, rival.id, {
      catalog,
      ...(params.economicConfig ? { economicConfig: params.economicConfig } : {}),
    });
    const personality = resolveWorldAiPersonality(
      workingState,
      rival.id,
      params.personalityOverrides?.[rival.id],
    );
    const plan = planRivalAirlineWeek({
      snapshot,
      catalog,
      difficulty,
      customPersonality: personality,
      customBudget: starterBudget,
      ...(params.economicConfig ? { economicConfig: params.economicConfig } : {}),
      batchExpectedVersion: workingState.currentVersion,
      ...(excludedAirportIds ? { excludedAirportIds } : {}),
    });
    decisionLogs.push(plan.decisionLog);

    const isRealtimeWorld = resolveWorldClockMode(workingState.settings) === 'realtime';
    for (const batch of plan.acceptedBatches) {
      const versionStampedBatch: CommandBatch =
        batch.commands[0]?.expectedVersion === workingState.currentVersion
          ? batch
          : {
              id: batch.id,
              commands: batch.commands.map((env) => ({
                ...env,
                expectedVersion: workingState.currentVersion,
              })),
            };
      const applied = isRealtimeWorld
        ? applyRealtimeCommandBatch({
            state: workingState,
            batch: versionStampedBatch,
            catalog,
          })
        : applyCommandBatch({
            state: workingState,
            batch: versionStampedBatch,
            catalog,
            nextBoundaryMinute: asSimMinute(0),
            materializeOccurrences: true,
          });
      if (!applied.ok) {
        continue;
      }
      workingState = applied.state;
      ledgerEntries.push(...applied.ledgerEntries);
      seededBatchIds.push(batch.id);
    }
  }

  // Activate effectiveFromMinute === 0 starter schedule revisions immediately and prune their already-fulfilled
  // minute-0 revision_activation events so initial WorldState starts cleanly at (0, 30, 0).
  const activated = activateDueScheduleRevisions(workingState, asSimMinute(0));
  const cleanedQueue = activated.eventQueue.filter(
    (ev) => !(ev.kind === 'revision_activation' && Number(ev.simMinute) === 0),
  );

  const finalState: WorldState = {
    ...activated,
    eventQueue: cleanedQueue,
    clock: state.clock,
    currentVersion: state.currentVersion,
  };

  return {
    state: finalState,
    ledgerEntries,
    seededBatchIds,
    decisionLogs,
  };
}
