import {
  COST_SCALE_BIGINT,
  WEIGHT_SCALE_BIGINT,
  WEIGHT_TO_COST_RATIO,
  asCostFixed,
  asWeightFixed,
  divRoundHalfAwayFromZero,
  mulDivRoundHalfAwayFromZero,
  type CostFixed,
  type DistanceMeters,
  type WeightFixed,
} from '@airline-tycoon/shared';
import { canonicalJsonStringify, encodeUtf8Bytes, sha256Bytes } from '../hash/index.js';

export const LUT_VERSION = 1 as const;
export const LUT_STEP_COST = 1_000n; // 0.001 at COST_SCALE = 10^6
export const EXP_NEG_MAX_INT = 32;
export const EXP_NEG_MAX_COST = BigInt(EXP_NEG_MAX_INT) * COST_SCALE_BIGINT;
export const EXP_NEG_TABLE_LEN = EXP_NEG_MAX_INT * 1000 + 1; // 32,001 entries (0..32 step 0.001)

export const LN_MANTISSA_STEPS = 1000;
export const LN_TABLE_LEN = LN_MANTISSA_STEPS + 1; // 1,001 entries (1..2 step 0.001)

export const SIGMOID_MAX_INT = 32;
export const SIGMOID_MAX_COST = BigInt(SIGMOID_MAX_INT) * COST_SCALE_BIGINT;
export const SIGMOID_MIN_COST = -SIGMOID_MAX_COST;
export const SIGMOID_POS_TABLE_LEN = SIGMOID_MAX_INT * 1000 + 1; // 32,001 entries (0..32 mirrored to -32..32)

/** Default gravity distance decay exponent alpha = 1.2 at COST_SCALE = 10^6 (GAME_DESIGN.md §4). */
export const DEFAULT_GRAVITY_ALPHA_COST: CostFixed = asCostFixed(1_200_000n);

const BUILD_SCALE = 10n ** 36n;

export const LUT_SPEC = {
  version: LUT_VERSION,
  costScale: COST_SCALE_BIGINT.toString(10),
  weightScale: WEIGHT_SCALE_BIGINT.toString(10),
  expNeg: { min: 0, max: EXP_NEG_MAX_INT, step: '0.001', entries: EXP_NEG_TABLE_LEN },
  ln: { mantissaMin: 1, mantissaMax: 2, step: '0.001', entries: LN_TABLE_LEN },
  sigmoid: { min: -SIGMOID_MAX_INT, max: SIGMOID_MAX_INT, step: '0.001', symmetricEntries: SIGMOID_POS_TABLE_LEN },
} as const;

/**
 * Computes exp(-num / den) at BUILD_SCALE (10^36) using exact alternating BigInt Taylor series.
 * Requires 0 <= num <= den.
 */
function computeExpNegRatioHi(num: bigint, den: bigint, terms: number): bigint {
  let sum = BUILD_SCALE;
  let term = BUILD_SCALE;
  for (let n = 1; n <= terms; n += 1) {
    term = (term * num) / (den * BigInt(n));
    if (term === 0n) {
      break;
    }
    if ((n & 1) === 1) {
      sum -= term;
    } else {
      sum += term;
    }
  }
  return sum;
}

/**
 * Computes ln((1000 + k) / 1000) at BUILD_SCALE (10^36) via
 * ln(m) = 2 * sum_{j=0}^{N} (t^(2j+1) / (2j+1)), where t = k / (2000 + k) <= 1/3.
 */
function computeLnMantissaHi(k: number): bigint {
  if (k === 0) {
    return 0n;
  }
  const num = BigInt(k);
  const den = BigInt(2000 + k);
  const numSq = num * num;
  const denSq = den * den;

  let power = (BUILD_SCALE * num) / den; // t^1 * BUILD_SCALE
  let sum = power;
  for (let j = 1; j <= 40; j += 1) {
    power = (power * numSq) / denSq;
    if (power === 0n) {
      break;
    }
    sum += power / BigInt(2 * j + 1);
  }
  return sum * 2n;
}

interface BuiltTables {
  readonly expNegTable: BigInt64Array;
  readonly expNegTableNum: Float64Array;
  readonly lnTable: BigInt64Array;
  readonly lnTableNum: Float64Array;
  readonly ln2Weight: bigint;
  readonly ln2WeightNum: number;
  readonly sigmoidPosTable: BigInt64Array;
  readonly sigmoidPosTableNum: Float64Array;
  readonly hash: string;
}

const EXP_NEG_MAX_COST_NUM = EXP_NEG_MAX_INT * 1_000_000;
const SIGMOID_MAX_COST_NUM = SIGMOID_MAX_INT * 1_000_000;
const SIGMOID_MIN_COST_NUM = -SIGMOID_MAX_COST_NUM;
const WEIGHT_SCALE_NUM = 1_000_000_000_000;
const SAFE_ISQRT_TOP_ROOT = 94_906_265;
const SAFE_ISQRT_TOP_SQUARE = SAFE_ISQRT_TOP_ROOT * SAFE_ISQRT_TOP_ROOT; // 9_007_199_129_934_225 <= MAX_SAFE_INTEGER
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

function buildVersionedTables(): BuiltTables {
  const expNegUnitHi = computeExpNegRatioHi(1n, 1n, 38);
  const expNegStepHi = computeExpNegRatioHi(1n, 1000n, 16);

  const expNegTable = new BigInt64Array(EXP_NEG_TABLE_LEN);
  const expNegTableNum = new Float64Array(EXP_NEG_TABLE_LEN);
  const sigmoidPosTable = new BigInt64Array(SIGMOID_POS_TABLE_LEN);
  const sigmoidPosTableNum = new Float64Array(SIGMOID_POS_TABLE_LEN);

  // Build exp(-x) and sigmoid(x) = 1 / (1 + exp(-x)) from exact integer anchors exp(-m).
  let anchorHi = BUILD_SCALE;
  for (let m = 0; m < EXP_NEG_MAX_INT; m += 1) {
    let curHi = anchorHi;
    const baseIdx = m * 1000;
    for (let r = 0; r < 1000; r += 1) {
      const idx = baseIdx + r;
      const expVal = divRoundHalfAwayFromZero(curHi * WEIGHT_SCALE_BIGINT, BUILD_SCALE);
      const sigVal = divRoundHalfAwayFromZero(BUILD_SCALE * WEIGHT_SCALE_BIGINT, BUILD_SCALE + curHi);
      expNegTable[idx] = expVal;
      expNegTableNum[idx] = Number(expVal);
      sigmoidPosTable[idx] = sigVal;
      sigmoidPosTableNum[idx] = Number(sigVal);
      curHi = divRoundHalfAwayFromZero(curHi * expNegStepHi, BUILD_SCALE);
    }
    anchorHi = divRoundHalfAwayFromZero(anchorHi * expNegUnitHi, BUILD_SCALE);
  }
  // Endpoint x = 32.000
  const lastExpVal = divRoundHalfAwayFromZero(anchorHi * WEIGHT_SCALE_BIGINT, BUILD_SCALE);
  const lastSigVal = divRoundHalfAwayFromZero(
    BUILD_SCALE * WEIGHT_SCALE_BIGINT,
    BUILD_SCALE + anchorHi,
  );
  expNegTable[EXP_NEG_TABLE_LEN - 1] = lastExpVal;
  expNegTableNum[EXP_NEG_TABLE_LEN - 1] = Number(lastExpVal);
  sigmoidPosTable[SIGMOID_POS_TABLE_LEN - 1] = lastSigVal;
  sigmoidPosTableNum[SIGMOID_POS_TABLE_LEN - 1] = Number(lastSigVal);

  // Build ln(1 + k/1000) at WEIGHT_SCALE = 10^12
  const lnTable = new BigInt64Array(LN_TABLE_LEN);
  const lnTableNum = new Float64Array(LN_TABLE_LEN);
  for (let k = 0; k <= LN_MANTISSA_STEPS; k += 1) {
    const hi = computeLnMantissaHi(k);
    const val = divRoundHalfAwayFromZero(hi * WEIGHT_SCALE_BIGINT, BUILD_SCALE);
    lnTable[k] = val;
    lnTableNum[k] = Number(val);
  }
  const ln2Weight = lnTable[LN_MANTISSA_STEPS] ?? 0n;
  const ln2WeightNum = Number(ln2Weight);

  // Hash spec header + all table entries deterministically (big-endian int64).
  const specBytes = encodeUtf8Bytes(canonicalJsonStringify(LUT_SPEC));
  const totalEntries = expNegTable.length + lnTable.length + sigmoidPosTable.length;
  const hashBuffer = new Uint8Array(specBytes.length + totalEntries * 8);
  hashBuffer.set(specBytes, 0);
  const view = new DataView(hashBuffer.buffer);
  let offset = specBytes.length;

  for (let i = 0; i < expNegTable.length; i += 1) {
    view.setBigInt64(offset, expNegTable[i] ?? 0n, false);
    offset += 8;
  }
  for (let i = 0; i < lnTable.length; i += 1) {
    view.setBigInt64(offset, lnTable[i] ?? 0n, false);
    offset += 8;
  }
  for (let i = 0; i < sigmoidPosTable.length; i += 1) {
    view.setBigInt64(offset, sigmoidPosTable[i] ?? 0n, false);
    offset += 8;
  }

  const hash = sha256Bytes(hashBuffer);
  return {
    expNegTable,
    expNegTableNum,
    lnTable,
    lnTableNum,
    ln2Weight,
    ln2WeightNum,
    sigmoidPosTable,
    sigmoidPosTableNum,
    hash,
  };
}

const TABLES: BuiltTables = buildVersionedTables();

export const LUT_HASH: string = TABLES.hash;
export const LN_2_WEIGHT_SCALED: bigint = TABLES.ln2Weight;

/**
 * Evaluates exp(-x) where x is CostFixed (scale 10^6), returning WeightFixed (scale 10^12).
 * Rejects x < 0. Saturates to 0 beyond x >= 32.
 */
export function expNegWeight(xCost: CostFixed): WeightFixed {
  if (xCost < 0n) {
    throw new RangeError(`expNegWeight requires x >= 0, received ${xCost.toString()}`);
  }
  if (xCost >= EXP_NEG_MAX_COST) {
    return asWeightFixed(0n);
  }
  const idx = Number(xCost / LUT_STEP_COST);
  const rem = xCost % LUT_STEP_COST;
  const y0 = TABLES.expNegTable[idx] ?? 0n;
  if (rem === 0n) {
    return asWeightFixed(y0);
  }
  const y1 = TABLES.expNegTable[idx + 1] ?? 0n;
  const interp = y0 + divRoundHalfAwayFromZero((y1 - y0) * rem, LUT_STEP_COST);
  return asWeightFixed(interp < 0n ? 0n : interp);
}

/**
 * Zero-BigInt safe-integer `expNegWeight` (`0`-ULP identical to `expNegWeight` for safe-integer `xCostNum >= 0`).
 * Every LUT entry is in `[0, 10^12]` (`<< Number.MAX_SAFE_INTEGER = 9 * 10^15`).
 */
export function expNegWeightNum(xCostNum: number): number {
  if (xCostNum < 0) {
    throw new RangeError(`expNegWeightNum requires x >= 0, received ${String(xCostNum)}`);
  }
  if (xCostNum >= EXP_NEG_MAX_COST_NUM) {
    return 0;
  }
  const idx = Math.floor(xCostNum / 1000);
  const rem = xCostNum - idx * 1000;
  const y0 = TABLES.expNegTableNum[idx] ?? 0;
  if (rem === 0) {
    return y0;
  }
  const y1 = TABLES.expNegTableNum[idx + 1] ?? 0;
  const diff = y0 - y1; // >= 0 since exp(-x) is monotonically non-increasing
  if (diff >= 0) {
    const prod = diff * rem;
    const q = Math.floor(prod / 1000);
    const r = prod - q * 1000;
    const sub = r >= 500 ? q + 1 : q;
    const res = y0 - sub;
    return res < 0 ? 0 : res;
  }
  const prod = -diff * rem;
  const q = Math.floor(prod / 1000);
  const r = prod - q * 1000;
  return y0 + (r >= 500 ? q + 1 : q);
}

/**
 * Exact bit length of a positive bigint (`floor(log2(n)) + 1`), identical to `n.toString(2).length`
 * with zero string allocations on hot simulation paths.
 */
export function bitLengthBigInt(n: bigint): number {
  if (n <= 0n) {
    return 0;
  }
  let tmp = n;
  let bits = 0;
  while (tmp >= 0x1_0000_0000_0000_0000n) {
    tmp >>= 64n;
    bits += 64;
  }
  if (tmp >= 0x1_0000_0000n) {
    tmp >>= 32n;
    bits += 32;
  }
  return bits + (32 - Math.clz32(Number(tmp)));
}

/**
 * Evaluates ln(value / inputScale) using integer power-of-two reduction and normalized
 * mantissa [1, 2] linear interpolation. Returns signed bigint at 10^12 scale.
 * Rejects value <= 0 or inputScale <= 0.
 */
export function lnScaled12(value: bigint, inputScale: bigint = COST_SCALE_BIGINT): bigint {
  if (value <= 0n) {
    throw new RangeError(`ln requires positive input, received ${value.toString()}`);
  }
  if (inputScale <= 0n) {
    throw new RangeError(`ln inputScale must be positive, received ${inputScale.toString()}`);
  }

  // O(1) power-of-two reduction via binary bit length: value / inputScale = (num / den) * 2^k, 1 <= num/den < 2.
  const shift = BigInt(bitLengthBigInt(value) - bitLengthBigInt(inputScale));
  let num = shift < 0n ? value << -shift : value;
  let den = shift > 0n ? inputScale << shift : inputScale;
  let k = shift;

  if (num >= den << 1n) {
    den <<= 1n;
    k += 1n;
  } else if (num < den) {
    num <<= 1n;
    k -= 1n;
  }

  // Map (num/den - 1) in [0, 1) to [0, 10^12] (step 10^9 = 0.001) to avoid pre-interpolation quantization error.
  const lnStepWeight = WEIGHT_SCALE_BIGINT / BigInt(LN_MANTISSA_STEPS); // 10^9
  const mWeight = divRoundHalfAwayFromZero((num - den) * WEIGHT_SCALE_BIGINT, den);
  const idx = Number(mWeight / lnStepWeight);
  const rem = mWeight % lnStepWeight;

  let mantissaLn: bigint;
  if (idx >= LN_MANTISSA_STEPS) {
    mantissaLn = TABLES.ln2Weight;
  } else if (rem === 0n) {
    mantissaLn = TABLES.lnTable[idx] ?? 0n;
  } else {
    const y0 = TABLES.lnTable[idx] ?? 0n;
    const y1 = TABLES.lnTable[idx + 1] ?? 0n;
    mantissaLn = y0 + divRoundHalfAwayFromZero((y1 - y0) * rem, lnStepWeight);
  }

  return k * TABLES.ln2Weight + mantissaLn;
}

/**
 * Evaluates ln(value / inputScale) rounded to CostFixed (scale 10^6).
 */
export function lnCostFixed(value: bigint, inputScale: bigint = COST_SCALE_BIGINT): CostFixed {
  return asCostFixed(divRoundHalfAwayFromZero(lnScaled12(value, inputScale), WEIGHT_TO_COST_RATIO));
}

/**
 * Convenience wrapper for nested logit ln(sum u_p) where sumWeights is at WEIGHT_SCALE (10^12).
 */
export function lnFromWeightSum(sumWeights: bigint): CostFixed {
  return lnCostFixed(sumWeights, WEIGHT_SCALE_BIGINT);
}

function sigmoidPosLookup(absXCost: bigint): bigint {
  if (absXCost >= SIGMOID_MAX_COST) {
    return WEIGHT_SCALE_BIGINT;
  }
  const idx = Number(absXCost / LUT_STEP_COST);
  const rem = absXCost % LUT_STEP_COST;
  const y0 = TABLES.sigmoidPosTable[idx] ?? WEIGHT_SCALE_BIGINT;
  if (rem === 0n) {
    return y0;
  }
  const y1 = TABLES.sigmoidPosTable[idx + 1] ?? WEIGHT_SCALE_BIGINT;
  return y0 + divRoundHalfAwayFromZero((y1 - y0) * rem, LUT_STEP_COST);
}

/**
 * Evaluates sigmoid(x) = 1 / (1 + exp(-x)) where x is CostFixed (scale 10^6),
 * returning WeightFixed (scale 10^12). Saturates to 0 below -32 and 10^12 above +32.
 */
export function sigmoidWeight(xCost: CostFixed): WeightFixed {
  if (xCost >= SIGMOID_MAX_COST) {
    return asWeightFixed(WEIGHT_SCALE_BIGINT);
  }
  if (xCost <= SIGMOID_MIN_COST) {
    return asWeightFixed(0n);
  }
  if (xCost < 0n) {
    return asWeightFixed(WEIGHT_SCALE_BIGINT - sigmoidPosLookup(0n - xCost));
  }
  return asWeightFixed(sigmoidPosLookup(xCost));
}

function sigmoidPosLookupNum(absXCostNum: number): number {
  if (absXCostNum >= SIGMOID_MAX_COST_NUM) {
    return WEIGHT_SCALE_NUM;
  }
  const idx = Math.floor(absXCostNum / 1000);
  const rem = absXCostNum - idx * 1000;
  const y0 = TABLES.sigmoidPosTableNum[idx] ?? WEIGHT_SCALE_NUM;
  if (rem === 0) {
    return y0;
  }
  const y1 = TABLES.sigmoidPosTableNum[idx + 1] ?? WEIGHT_SCALE_NUM;
  const diff = y1 - y0; // >= 0 since sigmoid(x) is monotonically non-decreasing
  if (diff >= 0) {
    const prod = diff * rem;
    const q = Math.floor(prod / 1000);
    const r = prod - q * 1000;
    return y0 + (r >= 500 ? q + 1 : q);
  }
  const prod = -diff * rem;
  const q = Math.floor(prod / 1000);
  const r = prod - q * 1000;
  return y0 - (r >= 500 ? q + 1 : q);
}

/**
 * Zero-BigInt safe-integer `sigmoidWeight` (`0`-ULP identical to `sigmoidWeight` for safe-integer `xCostNum`).
 */
export function sigmoidWeightNum(xCostNum: number): number {
  if (xCostNum >= SIGMOID_MAX_COST_NUM) {
    return WEIGHT_SCALE_NUM;
  }
  if (xCostNum <= SIGMOID_MIN_COST_NUM) {
    return 0;
  }
  if (xCostNum < 0) {
    return WEIGHT_SCALE_NUM - sigmoidPosLookupNum(-xCostNum);
  }
  return sigmoidPosLookupNum(xCostNum);
}

/**
 * Pure integer `floor(sqrt(num))` for `0 <= num <= Number.MAX_SAFE_INTEGER` (zero `Math.sqrt`,
 * zero `BigInt`, verified exact to `0` ULP via `r * r <= num && (r + 1) * (r + 1) > num`).
 */
export function isqrtSafeInt(num: number): number {
  if (!Number.isSafeInteger(num) || num < 0) {
    throw new RangeError(`isqrtSafeInt requires nonnegative safe integer, received ${String(num)}`);
  }
  if (num < 2) {
    return num;
  }
  if (num >= SAFE_ISQRT_TOP_SQUARE) {
    // 94_906_265^2 = 9_007_199_129_934_225 <= num <= MAX_SAFE_INTEGER < 94_906_266^2.
    return SAFE_ISQRT_TOP_ROOT;
  }
  const bitLen =
    num <= 0xffff_ffff
      ? 32 - Math.clz32(num)
      : 32 + (32 - Math.clz32(Math.floor(num / 0x1_0000_0000)));
  let x = 1 << ((bitLen + 1) >>> 1);
  let next = Math.floor((x + Math.floor(num / x)) / 2);
  while (next < x) {
    x = next;
    next = Math.floor((x + Math.floor(num / x)) / 2);
  }
  if (x * x > num || (x + 1) * (x + 1) <= num) {
    throw new Error(`isqrtSafeInt 0-ULP invariant failure for ${String(num)} -> ${String(x)}`);
  }
  return x;
}

/**
 * Exact integer floor square root for arbitrary nonnegative bigint (Newton-Raphson):
 * - Uses 0-ULP verified safe-integer fast path when `n <= Number.MAX_SAFE_INTEGER` (zero BigInt divisions).
 * - Uses top-52-bit safe-integer seed `((isqrtSafeInt(n >> 2s) + 1) << s)` for large BigInts so
 *   120..160-bit gravity/Haversine radicands converge in 1-2 Newton divisions instead of 8-9.
 */
export function isqrtBigInt(n: bigint): bigint {
  if (n < 0n) {
    throw new RangeError(`isqrtBigInt requires n >= 0, received ${n.toString()}`);
  }
  if (n <= MAX_SAFE_BIGINT) {
    return BigInt(isqrtSafeInt(Number(n)));
  }
  const bitLen = bitLengthBigInt(n);
  const s = (bitLen - 51) >>> 1;
  const shiftBig = BigInt(s);
  const topWord = Number(n >> BigInt(2 * s));
  let x = (BigInt(isqrtSafeInt(topWord)) + 1n) << shiftBig;
  let next = (x + n / x) >> 1n;
  while (next < x) {
    x = next;
    next = (x + n / x) >> 1n;
  }
  return x;
}

/**
 * Rounds sqrt(n) to nearest integer with ties away from zero.
 */
export function sqrtRoundHalfAwayFromZero(n: bigint): bigint {
  if (n < 0n) {
    throw new RangeError(`sqrtRoundHalfAwayFromZero requires n >= 0, received ${n.toString()}`);
  }
  return (isqrtBigInt(n << 2n) + 1n) >> 1n;
}

/**
 * Evaluates sqrt(x) for CostFixed x >= 0 (scale 10^6), returning CostFixed (scale 10^6).
 */
export function sqrtCostFixed(xCost: CostFixed): CostFixed {
  if (xCost < 0n) {
    throw new RangeError(`sqrtCostFixed requires x >= 0, received ${xCost.toString()}`);
  }
  return asCostFixed(sqrtRoundHalfAwayFromZero(xCost * COST_SCALE_BIGINT));
}

/**
 * Evaluates sqrt(x) for WeightFixed x >= 0 (scale 10^12), returning WeightFixed (scale 10^12).
 */
export function sqrtWeightFixed(xWeight: WeightFixed): WeightFixed {
  return asWeightFixed(sqrtRoundHalfAwayFromZero(xWeight * WEIGHT_SCALE_BIGINT));
}

/**
 * Evaluates gravity distance decay factor 1 / (1 + d_km / 1000)^alpha at WEIGHT_SCALE (10^12),
 * where d_km = distanceMeters / 1000 so (1 + d_km / 1000) = 1 + distanceMeters / 1_000_000 exactly.
 */
export function gravityDistanceDecay(
  distanceMeters: DistanceMeters,
  alphaCostFixed: CostFixed = DEFAULT_GRAVITY_ALPHA_COST,
): WeightFixed {
  if (distanceMeters < 0) {
    throw new RangeError(`distanceMeters must be nonnegative, received ${String(distanceMeters)}`);
  }
  if (alphaCostFixed < 0n) {
    throw new RangeError(`alphaCostFixed must be nonnegative, received ${alphaCostFixed.toString()}`);
  }
  if (distanceMeters === 0 || alphaCostFixed === 0n) {
    return asWeightFixed(WEIGHT_SCALE_BIGINT);
  }
  const uCost = COST_SCALE_BIGINT + BigInt(distanceMeters);
  const lnU12 = lnScaled12(uCost, COST_SCALE_BIGINT);
  const exponentCost = asCostFixed(mulDivRoundHalfAwayFromZero(alphaCostFixed, lnU12, WEIGHT_SCALE_BIGINT));
  return expNegWeight(exponentCost);
}

/**
 * Zero-BigInt safe-integer `gravityDistanceDenominator(distanceMeters, DEFAULT_GRAVITY_ALPHA_COST)`
 * (`0`-ULP identical to the BigInt reference for all Earth distances `0 <= distanceMeters <= 25_000_000`).
 */
export function gravityDistanceDenominatorNum(distanceMeters: number): number {
  if (distanceMeters < 0) {
    throw new RangeError(`distanceMeters must be nonnegative, received ${String(distanceMeters)}`);
  }
  if (distanceMeters === 0) {
    return 1_000_000;
  }
  if (distanceMeters > 25_000_000) {
    return Number(
      gravityDistanceDenominator(distanceMeters as DistanceMeters, DEFAULT_GRAVITY_ALPHA_COST),
    );
  }

  // Exact lnScaled12(1_000_000 + distanceMeters, 1_000_000) using pure safe integers.
  const uCost = 1_000_000 + distanceMeters;
  const shift = 32 - Math.clz32(uCost) - 20; // bitLength(1_000_000) === 20
  let num = uCost;
  let den = 1_000_000 * (1 << shift);
  let k = shift;
  if (num >= den * 2) {
    den *= 2;
    k += 1;
  } else if (num < den) {
    num *= 2;
    k -= 1;
  }

  // Two-stage exact half-away-from-zero division: ((num - den) * 10^12) / den
  const diff = num - den;
  const stageA = diff * 1_000_000;
  const q1 = Math.floor(stageA / den);
  const r1 = stageA - q1 * den;
  const stageB = r1 * 1_000_000;
  const q2 = Math.floor(stageB / den);
  const r2 = stageB - q2 * den;
  const mWeight = q1 * 1_000_000 + q2 + (r2 * 2 >= den ? 1 : 0);

  const idx = Math.floor(mWeight / 1_000_000_000);
  const rem = mWeight - idx * 1_000_000_000;

  let mantissaLn: number;
  if (idx >= LN_MANTISSA_STEPS) {
    mantissaLn = TABLES.ln2WeightNum;
  } else if (rem === 0) {
    mantissaLn = TABLES.lnTableNum[idx] ?? 0;
  } else {
    const y0 = TABLES.lnTableNum[idx] ?? 0;
    const y1 = TABLES.lnTableNum[idx + 1] ?? 0;
    const delta = y1 - y0; // >= 0 and <= 10^9
    const remHi = Math.floor(rem / 1_000_000);
    const remLo = rem - remHi * 1_000_000;
    const pHi = delta * remHi;
    const pLo = delta * remLo;
    const qHi = Math.floor(pHi / 1_000);
    const rHi = pHi - qHi * 1_000;
    const combinedLo = rHi * 1_000_000 + pLo;
    const qLo = Math.floor(combinedLo / 1_000_000_000);
    const rLo = combinedLo - qLo * 1_000_000_000;
    mantissaLn = y0 + qHi + qLo + (rLo >= 500_000_000 ? 1 : 0);
  }

  const lnU12 = k * TABLES.ln2WeightNum + mantissaLn;
  // mulDivRoundHalfAwayFromZero(1_200_000, lnU12, 10^12) === round_half_away(12 * lnU12 / 10^7)
  const exponentCost = Math.floor((12 * lnU12 + 5_000_000) / 10_000_000);
  const decay = expNegWeightNum(exponentCost);
  if (decay <= 0) {
    throw new RangeError(`gravityDistanceDenominator overflow for distanceMeters=${String(distanceMeters)}`);
  }

  // Exact divRoundHalfAwayFromZero(10^18, decay) via 10^18 = 10^15 * 1000
  const dq1 = Math.floor(1_000_000_000_000_000 / decay);
  const dr1 = 1_000_000_000_000_000 - dq1 * decay;
  const db = dr1 * 1_000;
  const dq2 = Math.floor(db / decay);
  const dr2 = db - dq2 * decay;
  return dq1 * 1_000 + dq2 + (dr2 * 2 >= decay ? 1 : 0);
}

/**
 * Evaluates gravity distance denominator (1 + d_km / 1000)^alpha at COST_SCALE (10^6).
 */
export function gravityDistanceDenominator(
  distanceMeters: DistanceMeters,
  alphaCostFixed: CostFixed = DEFAULT_GRAVITY_ALPHA_COST,
): CostFixed {
  const decay = gravityDistanceDecay(distanceMeters, alphaCostFixed);
  if (decay === 0n) {
    throw new RangeError(`gravityDistanceDenominator overflow for distanceMeters=${String(distanceMeters)}`);
  }
  return asCostFixed(divRoundHalfAwayFromZero(WEIGHT_SCALE_BIGINT * COST_SCALE_BIGINT, decay));
}

export function precomputeDistanceDecayTable(
  pairs: readonly { readonly id: string; readonly distanceMeters: DistanceMeters }[],
  alphaCostFixed: CostFixed = DEFAULT_GRAVITY_ALPHA_COST,
): ReadonlyMap<string, WeightFixed> {
  const map = new Map<string, WeightFixed>();
  for (const pair of pairs) {
    map.set(pair.id, gravityDistanceDecay(pair.distanceMeters, alphaCostFixed));
  }
  return map;
}
