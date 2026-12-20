import type { Brand } from '../ids/index.js';

export const MINUTES_PER_HOUR = 60;
export const HOURS_PER_DAY = 24;
export const MINUTES_PER_DAY = 1440;
export const DAYS_PER_WEEK = 7;
export const MINUTES_PER_WEEK = 10_080;

export const MIN_UTC_OFFSET_MINUTES = -720;
export const MAX_UTC_OFFSET_MINUTES = 840;

/** Fixed-point scale for costs, fares, and utility values: 10^6. */
export const COST_SCALE = 1_000_000;
export const COST_SCALE_BIGINT = 1_000_000n;

/** Fixed-point scale for exponential weights and intermediate probabilities: 10^12. */
export const WEIGHT_SCALE = 1_000_000_000_000;
export const WEIGHT_SCALE_BIGINT = 1_000_000_000_000n;

/** Ratio between WEIGHT_SCALE (10^12) and COST_SCALE (10^6). */
export const WEIGHT_TO_COST_RATIO = 1_000_000n;

export type MoneyCents = Brand<number, 'MoneyCents'>;
export type BigIntMoneyCents = Brand<bigint, 'BigIntMoneyCents'>;
export type DistanceMeters = Brand<number, 'DistanceMeters'>;
export type DurationMinutes = Brand<number, 'DurationMinutes'>;
export type SimMinute = Brand<number, 'SimMinute'>;
export type MinuteOfWeek = Brand<number, 'MinuteOfWeek'>;
export type UtcOffsetMinutes = Brand<number, 'UtcOffsetMinutes'>;
export type Bps = Brand<number, 'Bps'>;
export type FuelKgFixed = Brand<bigint, 'FuelKgFixed'>;
export type CostFixed = Brand<bigint, 'CostFixed'>;
export type WeightFixed = Brand<bigint, 'WeightFixed'>;

export function assertSafeInteger(value: number, label = 'value'): number {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`${label} must be a safe integer, received ${String(value)}`);
  }
  return value;
}

export function asMoneyCents(value: number): MoneyCents {
  return assertSafeInteger(value, 'MoneyCents') as MoneyCents;
}

export function asBigIntMoneyCents(value: bigint): BigIntMoneyCents {
  return value as BigIntMoneyCents;
}

export function asDistanceMeters(value: number): DistanceMeters {
  assertSafeInteger(value, 'DistanceMeters');
  if (value < 0) {
    throw new RangeError(`DistanceMeters must be nonnegative, received ${String(value)}`);
  }
  return value as DistanceMeters;
}

export function asDurationMinutes(value: number): DurationMinutes {
  assertSafeInteger(value, 'DurationMinutes');
  if (value < 0) {
    throw new RangeError(`DurationMinutes must be nonnegative, received ${String(value)}`);
  }
  return value as DurationMinutes;
}

export function asSimMinute(value: number): SimMinute {
  assertSafeInteger(value, 'SimMinute');
  if (value < 0) {
    throw new RangeError(`SimMinute must be nonnegative, received ${String(value)}`);
  }
  return value as SimMinute;
}

export function asMinuteOfWeek(value: number): MinuteOfWeek {
  assertSafeInteger(value, 'MinuteOfWeek');
  if (value < 0 || value >= MINUTES_PER_WEEK) {
    throw new RangeError(`MinuteOfWeek must be in [0, ${String(MINUTES_PER_WEEK - 1)}], received ${String(value)}`);
  }
  return value as MinuteOfWeek;
}

export function asUtcOffsetMinutes(value: number): UtcOffsetMinutes {
  assertSafeInteger(value, 'UtcOffsetMinutes');
  if (value < MIN_UTC_OFFSET_MINUTES || value > MAX_UTC_OFFSET_MINUTES) {
    throw new RangeError(
      `UtcOffsetMinutes must be in [${String(MIN_UTC_OFFSET_MINUTES)}, ${String(MAX_UTC_OFFSET_MINUTES)}], received ${String(value)}`,
    );
  }
  return value as UtcOffsetMinutes;
}

export function asBps(value: number): Bps {
  assertSafeInteger(value, 'Bps');
  if (value < 0 || value > 10_000) {
    throw new RangeError(`Bps must be in [0, 10000], received ${String(value)}`);
  }
  return value as Bps;
}

export function asCostFixed(value: bigint): CostFixed {
  return value as CostFixed;
}

export function asWeightFixed(value: bigint): WeightFixed {
  if (value < 0n) {
    throw new RangeError(`WeightFixed must be nonnegative, received ${value.toString()}`);
  }
  return value as WeightFixed;
}

export function asFuelKgFixed(value: bigint): FuelKgFixed {
  if (value < 0n) {
    throw new RangeError(`FuelKgFixed must be nonnegative, received ${value.toString()}`);
  }
  return value as FuelKgFixed;
}

export function checkedAdd(a: number, b: number, label = 'checkedAdd'): number {
  assertSafeInteger(a, `${label}.a`);
  assertSafeInteger(b, `${label}.b`);
  const result = BigInt(a) + BigInt(b);
  if (result < BigInt(Number.MIN_SAFE_INTEGER) || result > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`${label} overflow: ${String(a)} + ${String(b)}`);
  }
  return Number(result);
}

export function checkedSub(a: number, b: number, label = 'checkedSub'): number {
  assertSafeInteger(a, `${label}.a`);
  assertSafeInteger(b, `${label}.b`);
  const result = BigInt(a) - BigInt(b);
  if (result < BigInt(Number.MIN_SAFE_INTEGER) || result > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`${label} overflow: ${String(a)} - ${String(b)}`);
  }
  return Number(result);
}

export function checkedMul(a: number, b: number, label = 'checkedMul'): number {
  assertSafeInteger(a, `${label}.a`);
  assertSafeInteger(b, `${label}.b`);
  const result = BigInt(a) * BigInt(b);
  if (result < BigInt(Number.MIN_SAFE_INTEGER) || result > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`${label} overflow: ${String(a)} * ${String(b)}`);
  }
  return Number(result);
}

/**
 * Exact Euclidean floor division (b > 0).
 */
export function floorDiv(a: number, b: number): number {
  assertSafeInteger(a, 'floorDiv.a');
  assertSafeInteger(b, 'floorDiv.b');
  if (b <= 0) {
    throw new RangeError(`floorDiv divisor must be positive, received ${String(b)}`);
  }
  const rem = ((a % b) + b) % b;
  return (a - rem) / b;
}

/**
 * Exact Euclidean modulo returning [0, b - 1] for b > 0.
 */
export function floorMod(a: number, b: number): number {
  assertSafeInteger(a, 'floorMod.a');
  assertSafeInteger(b, 'floorMod.b');
  if (b <= 0) {
    throw new RangeError(`floorMod divisor must be positive, received ${String(b)}`);
  }
  return ((a % b) + b) % b;
}

/**
 * Integer division rounded to nearest integer with ties away from zero.
 */
export function divRoundHalfAwayFromZero(numerator: bigint, denominator: bigint): bigint {
  if (denominator === 0n) {
    throw new RangeError('Division by zero in divRoundHalfAwayFromZero');
  }
  if (numerator === 0n) {
    return 0n;
  }
  const negative = (numerator < 0n) !== (denominator < 0n);
  const absNum = numerator < 0n ? -numerator : numerator;
  const absDen = denominator < 0n ? -denominator : denominator;
  const quotient = absNum / absDen;
  const remainder = absNum % absDen;
  const roundedAbs = remainder * 2n >= absDen ? quotient + 1n : quotient;
  return negative ? -roundedAbs : roundedAbs;
}

/**
 * Computes (a * b) / denominator using bigint intermediate and nearest-ties-away-from-zero rounding.
 */
export function mulDivRoundHalfAwayFromZero(a: bigint, b: bigint, denominator: bigint): bigint {
  return divRoundHalfAwayFromZero(a * b, denominator);
}

/**
 * Safe-integer wrapper around mulDivRoundHalfAwayFromZero.
 */
export function mulDivRoundSafeInt(a: number, b: number, denominator: number, label = 'mulDivRoundSafeInt'): number {
  assertSafeInteger(a, `${label}.a`);
  assertSafeInteger(b, `${label}.b`);
  assertSafeInteger(denominator, `${label}.denominator`);
  const result = mulDivRoundHalfAwayFromZero(BigInt(a), BigInt(b), BigInt(denominator));
  if (result < BigInt(Number.MIN_SAFE_INTEGER) || result > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`${label} overflow: ${result.toString()}`);
  }
  return Number(result);
}

export function costFixedFromRatio(numerator: bigint, denominator: bigint): CostFixed {
  return asCostFixed(mulDivRoundHalfAwayFromZero(numerator, COST_SCALE_BIGINT, denominator));
}

export function weightFixedFromRatio(numerator: bigint, denominator: bigint): WeightFixed {
  const value = mulDivRoundHalfAwayFromZero(numerator, WEIGHT_SCALE_BIGINT, denominator);
  return asWeightFixed(value);
}

export function mulCostFixed(a: CostFixed, b: CostFixed): CostFixed {
  return asCostFixed(mulDivRoundHalfAwayFromZero(a, b, COST_SCALE_BIGINT));
}

export function mulWeightFixed(a: WeightFixed, b: WeightFixed): WeightFixed {
  return asWeightFixed(mulDivRoundHalfAwayFromZero(a, b, WEIGHT_SCALE_BIGINT));
}

export function scaleCostToWeight(cost: CostFixed): WeightFixed {
  return asWeightFixed(cost * WEIGHT_TO_COST_RATIO);
}

export function scaleWeightToCost(weight: WeightFixed): CostFixed {
  return asCostFixed(divRoundHalfAwayFromZero(weight, WEIGHT_TO_COST_RATIO));
}

export interface LargestRemainderItem {
  readonly id: string;
  readonly weight: bigint;
}

export interface LargestRemainderAllocation {
  readonly id: string;
  readonly allocated: bigint;
}

/**
 * Deterministic Hamilton / largest-remainder integer allocation.
 * Ties in remainder are broken by ascending UTF-16 code-unit order of item id (locale-independent).
 */
export function allocateLargestRemainder(
  total: bigint,
  items: readonly LargestRemainderItem[],
): LargestRemainderAllocation[] {
  if (total < 0n) {
    throw new RangeError(`allocateLargestRemainder total must be nonnegative, received ${total.toString()}`);
  }
  if (items.length === 0) {
    if (total > 0n) {
      throw new RangeError('allocateLargestRemainder requires at least one item when total > 0');
    }
    return [];
  }

  let totalWeight = 0n;
  const seenIds = new Set<string>();
  for (const item of items) {
    if (item.weight < 0n) {
      throw new RangeError(`Negative weight for item "${item.id}": ${item.weight.toString()}`);
    }
    if (seenIds.has(item.id)) {
      throw new RangeError(`Duplicate item id in allocateLargestRemainder: "${item.id}"`);
    }
    seenIds.add(item.id);
    totalWeight += item.weight;
  }

  if (total === 0n) {
    return items.map((item) => ({ id: item.id, allocated: 0n }));
  }

  if (totalWeight === 0n) {
    throw new RangeError('allocateLargestRemainder totalWeight must be positive when total > 0');
  }

  const interim = items.map((item, index) => {
    const product = total * item.weight;
    const base = product / totalWeight;
    const remainder = product % totalWeight;
    return { index, id: item.id, base, remainder };
  });

  let allocatedSum = 0n;
  for (const entry of interim) {
    allocatedSum += entry.base;
  }

  const leftover = total - allocatedSum;
  const byPriority = [...interim].sort((a, b) => {
    if (a.remainder !== b.remainder) {
      return a.remainder > b.remainder ? -1 : 1;
    }
    if (a.id !== b.id) {
      return a.id < b.id ? -1 : 1;
    }
    return a.index - b.index;
  });

  const extra = new Array<bigint>(items.length).fill(0n);
  const leftoverCount = Number(leftover);
  if (!Number.isSafeInteger(leftoverCount) || leftoverCount > items.length) {
    throw new RangeError(`Unexpected leftover count in allocateLargestRemainder: ${leftover.toString()}`);
  }
  for (let i = 0; i < leftoverCount; i += 1) {
    const target = byPriority[i];
    if (target !== undefined) {
      extra[target.index] = 1n;
    }
  }

  return interim.map((entry, idx) => ({
    id: entry.id,
    allocated: entry.base + (extra[idx] ?? 0n),
  }));
}

export interface LocalTimeParts {
  readonly localTotalMinutes: number;
  readonly localDayNumber: number;
  readonly utcDayNumber: number;
  readonly dayRollover: number;
  readonly localDayOfWeek: number;
  readonly localMinuteOfWeek: MinuteOfWeek;
  readonly localHour: number;
  readonly localMinuteOfHour: number;
}

/**
 * Converts authoritative UTC simulation minutes + fixed catalog UTC offset to airport-local time parts.
 * Independent of host OS timezone or DST.
 */
export function simMinuteToLocalParts(
  simMinute: SimMinute,
  utcOffsetMinutes: UtcOffsetMinutes,
): LocalTimeParts {
  const localTotalMinutes = checkedAdd(simMinute, utcOffsetMinutes, 'simMinuteToLocalParts');
  const utcDayNumber = floorDiv(simMinute, MINUTES_PER_DAY);
  const localDayNumber = floorDiv(localTotalMinutes, MINUTES_PER_DAY);
  const dayRollover = localDayNumber - utcDayNumber;
  const minuteOfDay = floorMod(localTotalMinutes, MINUTES_PER_DAY);
  const localHour = floorDiv(minuteOfDay, MINUTES_PER_HOUR);
  const localMinuteOfHour = floorMod(minuteOfDay, MINUTES_PER_HOUR);
  const localDayOfWeek = floorMod(localDayNumber, DAYS_PER_WEEK);
  const localMinuteOfWeek = asMinuteOfWeek(floorMod(localTotalMinutes, MINUTES_PER_WEEK));

  return {
    localTotalMinutes,
    localDayNumber,
    utcDayNumber,
    dayRollover,
    localDayOfWeek,
    localMinuteOfWeek,
    localHour,
    localMinuteOfHour,
  };
}

const DECIMAL_BIGINT_REGEX = /^-?[0-9]+$/;

export function serializeBigIntDecimal(value: bigint): string {
  return value.toString(10);
}

export function parseBigIntDecimal(value: string, label = 'bigint'): bigint {
  if (!DECIMAL_BIGINT_REGEX.test(value)) {
    throw new RangeError(`Invalid decimal bigint string for ${label}: "${value}"`);
  }
  return BigInt(value);
}

export function compareCodepoint(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

export function ceilToFiveMinutes(minutes: number): number {
  if (!Number.isFinite(minutes)) return 0;
  return Math.ceil(minutes / 5) * 5;
}

export const MAX_EXTRA_FLIGHT_MINUTES_CAP = 124;

/**
 * Deterministic maximum stretched arrival padding (`extraFlightMinutes`) permitted for a leg
 * with minimum cruise block time `minBlockMinutes`:
 * `ceilToFiveMinutes(minBlockMinutes + min(120, max(25, round(0.18 * minBlockMinutes) + 15))) - minBlockMinutes`
 * using exact integer half-up arithmetic so every 5-minute grid step up to max stretch validates cleanly.
 */
export function computeMaxExtraFlightMinutes(minBlockMinutes: number): number {
  const safeMin = Math.max(1, Math.trunc(minBlockMinutes));
  const scaled = Number(divRoundHalfAwayFromZero(BigInt(safeMin) * 18n, 100n)) + 15;
  const baseMaxExtra = Math.min(120, Math.max(25, scaled));
  return ceilToFiveMinutes(safeMin + baseMaxExtra) - safeMin;
}
