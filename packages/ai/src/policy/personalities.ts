import {
  asCostFixed,
  compareCodepoint,
  createSeededRng,
  type AircraftTypeFixture,
  type AirlineId,
  type CostFixed,
  type Difficulty,
} from '@airline-tycoon/shared';
import type { WorldState } from '@airline-tycoon/simulation';

export type AircraftSizeCategory = 'regional' | 'narrowbody' | 'widebody';

/**
 * Classifies a catalog aircraft type into a deterministic fleet category by economy seat capacity.
 */
export function classifyAircraftCategory(aircraftType: AircraftTypeFixture): AircraftSizeCategory {
  if (aircraftType.economySeats <= 110) {
    return 'regional';
  }
  if (aircraftType.economySeats <= 240) {
    return 'narrowbody';
  }
  return 'widebody';
}

export interface AiCostWeights {
  /** Fixed-point weight at COST_SCALE (10^6). Default baseline: 1.0 = 1_000_000n. */
  readonly profitWeightCost: CostFixed;
  /** Fixed-point weight at COST_SCALE (10^6). Default baseline: 0.3 = 300_000n. */
  readonly growthWeightCost: CostFixed;
  /** Fixed-point weight at COST_SCALE (10^6). Default baseline: 0.2 = 200_000n. */
  readonly connectivityWeightCost: CostFixed;
  /** Fixed-point weight at COST_SCALE (10^6). Default baseline: 0.5 = 500_000n. */
  readonly riskWeightCost: CostFixed;
}

/** Default GAME_DESIGN.md §8 baseline weights (1.0, 0.3, 0.2, 0.5) at COST_SCALE = 10^6. */
export const DEFAULT_AI_COST_WEIGHTS: AiCostWeights = {
  profitWeightCost: asCostFixed(1_000_000n),
  growthWeightCost: asCostFixed(300_000n),
  connectivityWeightCost: asCostFixed(200_000n),
  riskWeightCost: asCostFixed(500_000n),
} as const;

/** Minimum utility score threshold > 0.05 (50,000 at COST_SCALE = 10^6, GAME_DESIGN.md §8). */
export const MIN_AI_ACCEPT_SCORE_COST: CostFixed = asCostFixed(50_000n);

/** Maximum accepted actions/plans per AI airline per week (GAME_DESIGN.md §8). */
export const MAX_ACCEPTED_ACTIONS_PER_WEEK = 3;

/** Minimum weeks before reversing a route entry or exit unless distressed (GAME_DESIGN.md §8). */
export const ROUTE_REVERSAL_COOLDOWN_WEEKS = 4;

/** Minimum post-purchase cash reserve in weeks of estimated recurring operating costs (GAME_DESIGN.md §8). */
export const DISCRETIONARY_CASH_RESERVE_WEEKS = 4n;

/** Default maximum operating bases an AI rival may hold simultaneously (ADR 0010 §5). */
export const DEFAULT_MAX_AI_OPERATING_BASES = 3;

/** Amortization horizon in weeks (3 years) for one-off base establishment fees during AI scoring. */
export const BASE_ESTABLISHMENT_AMORTIZATION_WEEKS = 156n;

export type AiPersonalityId =
  | 'balanced'
  | 'conservative_yield'
  | 'growth_expander'
  | 'hub_connector'
  | 'regional_specialist'
  | 'long_haul_flagship';

export const AI_PERSONALITY_IDS: readonly AiPersonalityId[] = [
  'balanced',
  'conservative_yield',
  'growth_expander',
  'hub_connector',
  'regional_specialist',
  'long_haul_flagship',
] as const;

export interface AiPersonalityProfile {
  readonly id: AiPersonalityId;
  readonly weights: AiCostWeights;
  readonly preferredCategories: readonly [
    AircraftSizeCategory,
    AircraftSizeCategory,
    AircraftSizeCategory,
  ];
  readonly prefersTriangles: boolean;
  /** Initial fare positioning relative to reference fare in basis points (10,000 = 1.00x). */
  readonly initialFareMultiplierBps: number;
  /** Maximum operating bases this AI personality will hold simultaneously when `allowAiBaseExpansion` is enabled. */
  readonly maxOperatingBases: number;
  /** Minimum weeks between autonomous secondary-base establishments for this AI personality. */
  readonly baseExpansionCooldownWeeks: number;
}

export const AI_PERSONALITIES: Readonly<Record<AiPersonalityId, AiPersonalityProfile>> = {
  balanced: {
    id: 'balanced',
    weights: DEFAULT_AI_COST_WEIGHTS,
    preferredCategories: ['narrowbody', 'regional', 'widebody'],
    prefersTriangles: true,
    initialFareMultiplierBps: 10_000,
    maxOperatingBases: DEFAULT_MAX_AI_OPERATING_BASES,
    baseExpansionCooldownWeeks: 12,
  },
  conservative_yield: {
    id: 'conservative_yield',
    weights: {
      profitWeightCost: asCostFixed(1_150_000n),
      growthWeightCost: asCostFixed(200_000n),
      connectivityWeightCost: asCostFixed(150_000n),
      riskWeightCost: asCostFixed(700_000n),
    },
    preferredCategories: ['narrowbody', 'regional', 'widebody'],
    prefersTriangles: false,
    initialFareMultiplierBps: 10_500,
    maxOperatingBases: 2,
    baseExpansionCooldownWeeks: 16,
  },
  growth_expander: {
    id: 'growth_expander',
    weights: {
      profitWeightCost: asCostFixed(900_000n),
      growthWeightCost: asCostFixed(500_000n),
      connectivityWeightCost: asCostFixed(200_000n),
      riskWeightCost: asCostFixed(350_000n),
    },
    preferredCategories: ['narrowbody', 'widebody', 'regional'],
    prefersTriangles: true,
    initialFareMultiplierBps: 9_500,
    maxOperatingBases: DEFAULT_MAX_AI_OPERATING_BASES,
    baseExpansionCooldownWeeks: 8,
  },
  hub_connector: {
    id: 'hub_connector',
    weights: {
      profitWeightCost: asCostFixed(950_000n),
      growthWeightCost: asCostFixed(300_000n),
      connectivityWeightCost: asCostFixed(420_000n),
      riskWeightCost: asCostFixed(450_000n),
    },
    preferredCategories: ['narrowbody', 'regional', 'widebody'],
    prefersTriangles: true,
    initialFareMultiplierBps: 9_800,
    maxOperatingBases: DEFAULT_MAX_AI_OPERATING_BASES,
    baseExpansionCooldownWeeks: 8,
  },
  regional_specialist: {
    id: 'regional_specialist',
    weights: {
      profitWeightCost: asCostFixed(1_050_000n),
      growthWeightCost: asCostFixed(300_000n),
      connectivityWeightCost: asCostFixed(250_000n),
      riskWeightCost: asCostFixed(550_000n),
    },
    preferredCategories: ['regional', 'narrowbody', 'widebody'],
    prefersTriangles: true,
    initialFareMultiplierBps: 10_000,
    maxOperatingBases: 2,
    baseExpansionCooldownWeeks: 16,
  },
  long_haul_flagship: {
    id: 'long_haul_flagship',
    weights: {
      profitWeightCost: asCostFixed(950_000n),
      growthWeightCost: asCostFixed(350_000n),
      connectivityWeightCost: asCostFixed(350_000n),
      riskWeightCost: asCostFixed(250_000n),
    },
    preferredCategories: ['widebody', 'narrowbody', 'regional'],
    prefersTriangles: false,
    initialFareMultiplierBps: 10_200,
    maxOperatingBases: DEFAULT_MAX_AI_OPERATING_BASES,
    baseExpansionCooldownWeeks: 12,
  },
} as const;

/**
 * Deterministically assigns an AI personality from `(worldSeed, airlineId)` unless explicitly overridden.
 */
export function resolveAiPersonality(
  airlineId: AirlineId,
  worldSeed: string,
  explicitId?: AiPersonalityId,
): AiPersonalityProfile {
  if (explicitId) {
    return AI_PERSONALITIES[explicitId];
  }
  const rng = createSeededRng(`${worldSeed}:ai-personality:${airlineId}`);
  const index = rng.nextInt(0, AI_PERSONALITY_IDS.length);
  const chosenId = AI_PERSONALITY_IDS[index] ?? 'balanced';
  return AI_PERSONALITIES[chosenId];
}

/**
 * Deterministically assigns diverse personalities across all non-human AI airlines in a world
 * from `(state.seed, sortedAiAirlineIds)` so up to 6 rivals each receive a distinct personality
 * without storing extra mutable state (100% checkpoint- and import-invariant).
 */
export function resolveWorldAiPersonality(
  state: Pick<WorldState, 'seed' | 'airlines'>,
  airlineId: AirlineId,
  explicitId?: AiPersonalityId,
): AiPersonalityProfile {
  if (explicitId) {
    return AI_PERSONALITIES[explicitId];
  }
  const sortedAiIds = Object.values(state.airlines)
    .filter((a) => !a.isHuman)
    .map((a) => a.id)
    .sort(compareCodepoint);
  const rank = sortedAiIds.indexOf(airlineId);
  if (rank < 0) {
    return resolveAiPersonality(airlineId, state.seed);
  }
  const rng = createSeededRng(`${state.seed}:ai-world-personalities`);
  const shuffled = rng.shuffle(AI_PERSONALITY_IDS);
  const chosenId = shuffled[rank % shuffled.length] ?? 'balanced';
  return AI_PERSONALITIES[chosenId];
}

export interface AiDifficultyBudget {
  readonly difficulty: Difficulty;
  /** Maximum distinct destination markets explored per planning round. */
  readonly maxMarketDestinations: number;
  /** Maximum triangle `(Base -> A -> B -> Base)` combinations explored per planning round. */
  readonly maxTrianglePairs: number;
  /** Maximum local departure anchors tested per pattern (from 07:00, 09:30, 13:30, 17:30, 21:00). */
  readonly maxAnchorsPerPattern: number;
  /** Maximum day patterns tested per route (`daily`, `weekday`, `three-day`). */
  readonly maxPatternsPerRoute: number;
  /** Maximum signed minute shift explored when finding a non-destructive nearest airport slot. */
  readonly maxSlotShiftMinutes: number;
  /** Maximum total candidates evaluated through full demand allocation per action round. */
  readonly maxEvaluatedCandidatesPerRound: number;
  /** Maximum accepted actions/plans per airline per week (capped at 3 per GAME_DESIGN.md §8). */
  readonly maxAcceptedActionsPerWeek: number;
}

/**
 * Difficulty configurations adjust ONLY candidate search breadth and evaluation budgets—never
 * granting hidden cash, cost discounts, or airport slot/capacity advantages (GAME_DESIGN.md §8).
 */
export const DIFFICULTY_BUDGETS: Readonly<Record<Difficulty, AiDifficultyBudget>> = {
  easy: {
    difficulty: 'easy',
    maxMarketDestinations: 5,
    maxTrianglePairs: 2,
    maxAnchorsPerPattern: 2,
    maxPatternsPerRoute: 2,
    maxSlotShiftMinutes: 45,
    maxEvaluatedCandidatesPerRound: 10,
    maxAcceptedActionsPerWeek: MAX_ACCEPTED_ACTIONS_PER_WEEK,
  },
  normal: {
    difficulty: 'normal',
    maxMarketDestinations: 8,
    maxTrianglePairs: 3,
    maxAnchorsPerPattern: 2,
    maxPatternsPerRoute: 2,
    maxSlotShiftMinutes: 90,
    maxEvaluatedCandidatesPerRound: 14,
    maxAcceptedActionsPerWeek: MAX_ACCEPTED_ACTIONS_PER_WEEK,
  },
  hard: {
    difficulty: 'hard',
    maxMarketDestinations: 14,
    maxTrianglePairs: 6,
    maxAnchorsPerPattern: 4,
    maxPatternsPerRoute: 3,
    maxSlotShiftMinutes: 120,
    maxEvaluatedCandidatesPerRound: 24,
    maxAcceptedActionsPerWeek: MAX_ACCEPTED_ACTIONS_PER_WEEK,
  },
} as const;
