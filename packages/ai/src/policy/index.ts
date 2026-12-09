import type { CommandBatch } from '@airline-tycoon/shared';
import { RULES_VERSION, type WorldStateHeader } from '@airline-tycoon/simulation';

export const AI_POLICY_VERSION = RULES_VERSION;

export const DEFAULT_AI_WEIGHTS = {
  profitWeightBps: 10_000,
  growthWeightBps: 3_000,
  connectivityWeightBps: 2_000,
  riskWeightBps: 5_000,
  minScoreThresholdBps: 500,
  maxAcceptedActionsPerWeek: 3,
  routeReversalCooldownWeeks: 4,
} as const;

export interface AiPlanContext {
  readonly worldHeader: WorldStateHeader;
  readonly emptyPlan: readonly CommandBatch[];
}

export function createEmptyAiContext(worldHeader: WorldStateHeader): AiPlanContext {
  return {
    worldHeader,
    emptyPlan: [],
  };
}

export * from './personalities.js';
export * from './cooldowns.js';
export * from './snapshot.js';
export * from './planner.js';
export * from './worldRunner.js';
