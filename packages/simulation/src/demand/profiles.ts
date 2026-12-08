import {
  asCostFixed,
  type CostFixed,
} from '@airline-tycoon/shared';
import { canonicalJsonStringify, sha256Hex } from '../hash/index.js';
import type { PassengerSegment } from '../world/index.js';

export const DEMAND_TABLES_VERSION = 1 as const;

export const PASSENGER_SEGMENTS: readonly PassengerSegment[] = [
  'leisure',
  'business',
  'premium',
] as const;

/** Segment share weights summing to 100 (GAME_DESIGN.md §4: leisure 70%, business 25%, premium 5%). */
export const SEGMENT_SHARE_WEIGHTS: Readonly<Record<PassengerSegment, bigint>> = {
  leisure: 70n,
  business: 25n,
  premium: 5n,
} as const;

/** Versioned reference jet cruise speed (km/h) for OD-specific directMinutes(origin, dest). */
export const REFERENCE_JET_CRUISE_KMH = 840;

export const WINDOWS_PER_DAY = 6;
export const WINDOW_DURATION_MINUTES = 240; // 4-hour local windows
export const WINDOWS_PER_WEEK = 42; // 7 days x 6 windows
export const WINDOW_ANCHOR_OFFSETS_MINUTES = [60, 180] as const; // +1h and +3h from window start
export const WINDOW_ANCHOR_WEIGHTS = [1n, 1n] as const;

export interface SegmentCostCoefficients {
  readonly alphaCost: CostFixed;
  readonly betaCost: CostFixed;
  readonly gammaCost: CostFixed;
  readonly deltaCost: CostFixed;
  readonly etaCost: CostFixed;
  readonly maxDisplacementMinutes: number;
}

/**
 * Provisional generalized-cost coefficients at COST_SCALE = 10^6 (GAME_DESIGN.md §4).
 */
export const SEGMENT_COEFFICIENTS: Readonly<Record<PassengerSegment, SegmentCostCoefficients>> = {
  leisure: {
    alphaCost: asCostFixed(1_000_000n), // 1.00
    betaCost: asCostFixed(250_000n), // 0.25
    gammaCost: asCostFixed(200_000n), // 0.20
    deltaCost: asCostFixed(350_000n), // 0.35
    etaCost: asCostFixed(400_000n), // 0.40
    maxDisplacementMinutes: 1440,
  },
  business: {
    alphaCost: asCostFixed(450_000n), // 0.45
    betaCost: asCostFixed(625_000n), // 0.625
    gammaCost: asCostFixed(600_000n), // 0.60
    deltaCost: asCostFixed(700_000n), // 0.70
    etaCost: asCostFixed(1_200_000n), // 1.20
    maxDisplacementMinutes: 360,
  },
  premium: {
    alphaCost: asCostFixed(250_000n), // 0.25
    betaCost: asCostFixed(500_000n), // 0.50
    gammaCost: asCostFixed(350_000n), // 0.35
    deltaCost: asCostFixed(600_000n), // 0.60
    etaCost: asCostFixed(1_500_000n), // 1.50
    maxDisplacementMinutes: 720,
  },
} as const;

function build42WindowProfile(
  weekday6: readonly [bigint, bigint, bigint, bigint, bigint, bigint],
  friday6: readonly [bigint, bigint, bigint, bigint, bigint, bigint],
  saturday6: readonly [bigint, bigint, bigint, bigint, bigint, bigint],
  sunday6: readonly [bigint, bigint, bigint, bigint, bigint, bigint],
): readonly bigint[] {
  // Days 0..3 = Mon..Thu, 4 = Fri, 5 = Sat, 6 = Sun
  return [
    ...weekday6,
    ...weekday6,
    ...weekday6,
    ...weekday6,
    ...friday6,
    ...saturday6,
    ...sunday6,
  ];
}

/**
 * Versioned integer 42-window (7 local days x 6 four-hour windows) desired-departure weights:
 * Windows per day: [00-04, 04-08, 08-12, 12-16, 16-20, 20-24].
 * - Business peaks weekday mornings (04-12) and late afternoons/evenings (16-20).
 * - Leisure spans broad daytime hours with Friday evening and weekend uplift.
 * - Premium blends business weekday peaks with strong weekend daytime demand.
 */
export const SEGMENT_42_WINDOW_WEIGHTS: Readonly<Record<PassengerSegment, readonly bigint[]>> = {
  leisure: build42WindowProfile(
    [2n, 10n, 24n, 24n, 22n, 10n], // Mon-Thu
    [2n, 12n, 26n, 28n, 34n, 18n], // Fri uplift
    [3n, 16n, 36n, 34n, 28n, 14n], // Sat uplift
    [3n, 12n, 30n, 34n, 32n, 16n], // Sun return uplift
  ),
  business: build42WindowProfile(
    [1n, 32n, 36n, 16n, 34n, 10n], // Mon-Thu morning & evening peaks
    [1n, 28n, 30n, 18n, 30n, 8n], // Fri
    [1n, 6n, 10n, 8n, 6n, 3n], // Sat low
    [1n, 5n, 10n, 12n, 18n, 8n], // Sun evening positioning
  ),
  premium: build42WindowProfile(
    [1n, 22n, 30n, 20n, 28n, 12n], // Mon-Thu
    [1n, 22n, 30n, 24n, 32n, 15n], // Fri
    [2n, 12n, 24n, 22n, 18n, 10n], // Sat
    [2n, 10n, 22n, 24n, 24n, 12n], // Sun
  ),
} as const;

function costArr(valuesMicro: readonly number[]): readonly CostFixed[] {
  if (valuesMicro.length !== 24) {
    throw new RangeError(`24-hour penalty table must have 24 entries, received ${String(valuesMicro.length)}`);
  }
  return valuesMicro.map((v) => asCostFixed(BigInt(v)));
}

/**
 * Versioned 24-hour local departure penalties Pdep(segment, localHour 0..23) at COST_SCALE = 10^6.
 * Penalizes inconvenient local night hours (00:00..05:59, 23:00), not overnight flying itself.
 */
export const LOCAL_DEPARTURE_PENALTY_COST: Readonly<Record<PassengerSegment, readonly CostFixed[]>> = {
  leisure: costArr([
    300_000, 350_000, 400_000, 400_000, 300_000, 150_000, // 00..05
    50_000, 0, 0, 0, 0, 0, // 06..11
    0, 0, 0, 0, 0, 0, // 12..17
    0, 0, 0, 0, 50_000, 150_000, // 18..23
  ]),
  business: costArr([
    550_000, 600_000, 650_000, 650_000, 500_000, 250_000, // 00..05
    50_000, 0, 0, 0, 0, 0, // 06..11
    0, 0, 0, 0, 0, 0, // 12..17
    0, 0, 0, 50_000, 150_000, 350_000, // 18..23
  ]),
  premium: costArr([
    500_000, 550_000, 600_000, 600_000, 450_000, 220_000, // 00..05
    40_000, 0, 0, 0, 0, 0, // 06..11
    0, 0, 0, 0, 0, 0, // 12..17
    0, 0, 0, 40_000, 120_000, 300_000, // 18..23
  ]),
} as const;

/**
 * Versioned 24-hour local arrival penalties Parr(segment, localHour 0..23) at COST_SCALE = 10^6.
 * Early-morning red-eye arrivals at 06:00..07:00 incur low/zero penalty; 01:00..04:59 arrivals are penalized.
 */
export const LOCAL_ARRIVAL_PENALTY_COST: Readonly<Record<PassengerSegment, readonly CostFixed[]>> = {
  leisure: costArr([
    200_000, 350_000, 400_000, 400_000, 350_000, 150_000, // 00..05
    0, 0, 0, 0, 0, 0, // 06..11
    0, 0, 0, 0, 0, 0, // 12..17
    0, 0, 0, 0, 0, 100_000, // 18..23
  ]),
  business: costArr([
    400_000, 600_000, 650_000, 650_000, 550_000, 250_000, // 00..05
    50_000, 0, 0, 0, 0, 0, // 06..11
    0, 0, 0, 0, 0, 0, // 12..17
    0, 0, 0, 0, 100_000, 250_000, // 18..23
  ]),
  premium: costArr([
    350_000, 550_000, 600_000, 600_000, 500_000, 220_000, // 00..05
    30_000, 0, 0, 0, 0, 0, // 06..11
    0, 0, 0, 0, 0, 0, // 12..17
    0, 0, 0, 0, 80_000, 200_000, // 18..23
  ]),
} as const;

export const DEMAND_RULES_SPEC = {
  version: DEMAND_TABLES_VERSION,
  referenceJetCruiseKmh: REFERENCE_JET_CRUISE_KMH,
  segmentShareWeights: SEGMENT_SHARE_WEIGHTS,
  segmentCoefficients: SEGMENT_COEFFICIENTS,
  windowAnchorOffsetsMinutes: WINDOW_ANCHOR_OFFSETS_MINUTES,
  windowAnchorWeights: WINDOW_ANCHOR_WEIGHTS,
  windowWeights42: SEGMENT_42_WINDOW_WEIGHTS,
  localDeparturePenaltyCost: LOCAL_DEPARTURE_PENALTY_COST,
  localArrivalPenaltyCost: LOCAL_ARRIVAL_PENALTY_COST,
} as const;

export const DEMAND_TABLES_HASH: string = sha256Hex(canonicalJsonStringify(DEMAND_RULES_SPEC));
