import {
  LUT_SPEC,
  getSharedLutTables,
} from '@airline-tycoon/shared';
import { canonicalJsonStringify, encodeUtf8Bytes, sha256Bytes } from '../hash/index.js';

export {
  DEFAULT_GRAVITY_ALPHA_COST,
  EXP_NEG_MAX_COST,
  EXP_NEG_MAX_INT,
  EXP_NEG_TABLE_LEN,
  LN_MANTISSA_STEPS,
  LN_TABLE_LEN,
  LUT_SPEC,
  LUT_STEP_COST,
  LUT_VERSION,
  SIGMOID_MAX_COST,
  SIGMOID_MAX_INT,
  SIGMOID_MIN_COST,
  SIGMOID_POS_TABLE_LEN,
  bitLengthBigInt,
  expNegWeight,
  expNegWeightNum,
  gravityDistanceDecay,
  gravityDistanceDenominator,
  gravityDistanceDenominatorNum,
  isqrtBigInt,
  isqrtSafeInt,
  lnCostFixed,
  lnFromWeightSum,
  lnScaled12,
  precomputeDistanceDecayTable,
  sigmoidWeight,
  sigmoidWeightNum,
  sqrtCostFixed,
  sqrtRoundHalfAwayFromZero,
  sqrtWeightFixed,
} from '@airline-tycoon/shared';

function computeVersionedLutHash(): string {
  const tables = getSharedLutTables();
  // Hash spec header + all table entries deterministically (big-endian int64).
  const specBytes = encodeUtf8Bytes(canonicalJsonStringify(LUT_SPEC));
  const totalEntries =
    tables.expNegTable.length + tables.lnTable.length + tables.sigmoidPosTable.length;
  const hashBuffer = new Uint8Array(specBytes.length + totalEntries * 8);
  hashBuffer.set(specBytes, 0);
  const view = new DataView(hashBuffer.buffer);
  let offset = specBytes.length;

  for (let i = 0; i < tables.expNegTable.length; i += 1) {
    view.setBigInt64(offset, tables.expNegTable[i] ?? 0n, false);
    offset += 8;
  }
  for (let i = 0; i < tables.lnTable.length; i += 1) {
    view.setBigInt64(offset, tables.lnTable[i] ?? 0n, false);
    offset += 8;
  }
  for (let i = 0; i < tables.sigmoidPosTable.length; i += 1) {
    view.setBigInt64(offset, tables.sigmoidPosTable[i] ?? 0n, false);
    offset += 8;
  }

  return sha256Bytes(hashBuffer);
}

export const LUT_HASH: string = computeVersionedLutHash();
export const LN_2_WEIGHT_SCALED: bigint = getSharedLutTables().ln2Weight;
