import { z } from 'zod';
import { WEIGHT_SCALE_BIGINT, asWeightFixed, type WeightFixed } from '../units/index.js';

export const RNG_ALGORITHM = 'xoshiro128pp' as const;
export const RNG_VERSION = 1 as const;

export const RngStateSnapshotSchema = z.object({
  algorithm: z.literal(RNG_ALGORITHM),
  version: z.literal(RNG_VERSION),
  state: z.tuple([
    z.number().int().min(0).max(0xffff_ffff),
    z.number().int().min(0).max(0xffff_ffff),
    z.number().int().min(0).max(0xffff_ffff),
    z.number().int().min(0).max(0xffff_ffff),
  ]),
});

export type RngStateSnapshot = z.infer<typeof RngStateSnapshotSchema>;

function rotl32(x: number, k: number): number {
  return ((x << k) | (x >>> (32 - k))) >>> 0;
}

function splitMix32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x9e37_79b9) >>> 0;
    let z = state;
    z = Math.imul(z ^ (z >>> 16), 0x85eb_ca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2_ae35) >>> 0;
    return (z ^ (z >>> 16)) >>> 0;
  };
}

function hashSeedString(seed: string): number {
  let hash = 0x811c_9dc5;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 0x0100_0193) >>> 0;
  }
  return hash >>> 0;
}

export interface SeededRng {
  nextUint32(): number;
  nextInt(minInclusive: number, maxExclusive: number): number;
  nextWeightFixed(): WeightFixed;
  shuffle<T>(items: readonly T[]): T[];
  snapshot(): RngStateSnapshot;
}

class Xoshiro128PlusPlus implements SeededRng {
  private s0: number;
  private s1: number;
  private s2: number;
  private s3: number;

  public constructor(state: readonly [number, number, number, number]) {
    if (state[0] === 0 && state[1] === 0 && state[2] === 0 && state[3] === 0) {
      throw new RangeError('xoshiro128++ state cannot be all zeroes');
    }
    this.s0 = state[0] >>> 0;
    this.s1 = state[1] >>> 0;
    this.s2 = state[2] >>> 0;
    this.s3 = state[3] >>> 0;
  }

  public nextUint32(): number {
    const result = (rotl32((this.s0 + this.s3) >>> 0, 7) + this.s0) >>> 0;
    const t = (this.s1 << 9) >>> 0;

    this.s2 = (this.s2 ^ this.s0) >>> 0;
    this.s3 = (this.s3 ^ this.s1) >>> 0;
    this.s1 = (this.s1 ^ this.s2) >>> 0;
    this.s0 = (this.s0 ^ this.s3) >>> 0;

    this.s2 = (this.s2 ^ t) >>> 0;
    this.s3 = rotl32(this.s3, 11);

    return result;
  }

  public nextInt(minInclusive: number, maxExclusive: number): number {
    if (!Number.isSafeInteger(minInclusive) || !Number.isSafeInteger(maxExclusive)) {
      throw new RangeError('nextInt bounds must be safe integers');
    }
    if (maxExclusive <= minInclusive) {
      throw new RangeError(
        `nextInt maxExclusive (${String(maxExclusive)}) must be > minInclusive (${String(minInclusive)})`,
      );
    }
    const span = BigInt(maxExclusive) - BigInt(minInclusive);
    if (span > 0x1_0000_0000n) {
      throw new RangeError(`nextInt span exceeds 2^32: ${span.toString()}`);
    }
    const range = Number(span);
    const limit = Math.floor(0x1_0000_0000 / range) * range;
    let draw = this.nextUint32();
    while (draw >= limit) {
      draw = this.nextUint32();
    }
    return minInclusive + (draw % range);
  }

  public nextWeightFixed(): WeightFixed {
    const hi = BigInt(this.nextUint32());
    const lo = BigInt(this.nextUint32());
    const combined64 = (hi << 32n) | lo;
    const value = (combined64 * WEIGHT_SCALE_BIGINT) >> 64n;
    return asWeightFixed(value);
  }

  public shuffle<T>(items: readonly T[]): T[] {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i -= 1) {
      const j = this.nextInt(0, i + 1);
      const current = copy[i];
      const swap = copy[j];
      if (current !== undefined && swap !== undefined) {
        copy[i] = swap;
        copy[j] = current;
      }
    }
    return copy;
  }

  public snapshot(): RngStateSnapshot {
    return {
      algorithm: RNG_ALGORITHM,
      version: RNG_VERSION,
      state: [this.s0, this.s1, this.s2, this.s3],
    };
  }
}

export function createSeededRng(seed: string | number): SeededRng {
  const numericSeed = typeof seed === 'number' ? seed >>> 0 : hashSeedString(seed);
  const mixer = splitMix32(numericSeed);
  let s0 = mixer();
  let s1 = mixer();
  let s2 = mixer();
  let s3 = mixer();
  if ((s0 | s1 | s2 | s3) === 0) {
    s0 = 0x9e37_79b9;
    s1 = 0x85eb_ca6b;
    s2 = 0xc2b2_ae35;
    s3 = 0x27d4_eb2f;
  }
  return new Xoshiro128PlusPlus([s0, s1, s2, s3]);
}

export function restoreSeededRng(snapshot: RngStateSnapshot): SeededRng {
  const parsed = RngStateSnapshotSchema.parse(snapshot);
  return new Xoshiro128PlusPlus(parsed.state);
}
