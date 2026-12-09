import { compareCodepoint, serializeBigIntDecimal } from '@airline-tycoon/shared';

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr32(x: number, n: number): number {
  return ((x >>> n) | (x << (32 - n))) >>> 0;
}

/**
 * Pure UTF-8 encoder (handles BMP and surrogate pairs cleanly without host globals).
 * Uses a 2-pass exact-length Uint8Array allocation so arbitrarily large inputs never hit
 * V8's JS Array element cap or incur 8x JS-number-array memory overhead.
 */
export function encodeUtf8Bytes(input: string): Uint8Array {
  let byteLen = 0;
  for (let i = 0; i < input.length; i += 1) {
    let codePoint = input.charCodeAt(i);
    if (codePoint >= 0xd800 && codePoint <= 0xdbff && i + 1 < input.length) {
      const low = input.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        codePoint = 0x10000 + ((codePoint - 0xd800) << 10) + (low - 0xdc00);
        i += 1;
      }
    }
    if (codePoint <= 0x7f) {
      byteLen += 1;
    } else if (codePoint <= 0x7ff) {
      byteLen += 2;
    } else if (codePoint <= 0xffff) {
      byteLen += 3;
    } else {
      byteLen += 4;
    }
  }

  const out = new Uint8Array(byteLen);
  let pos = 0;
  for (let i = 0; i < input.length; i += 1) {
    let codePoint = input.charCodeAt(i);
    if (codePoint >= 0xd800 && codePoint <= 0xdbff && i + 1 < input.length) {
      const low = input.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        codePoint = 0x10000 + ((codePoint - 0xd800) << 10) + (low - 0xdc00);
        i += 1;
      }
    }
    if (codePoint <= 0x7f) {
      out[pos] = codePoint;
      pos += 1;
    } else if (codePoint <= 0x7ff) {
      out[pos] = 0xc0 | (codePoint >> 6);
      out[pos + 1] = 0x80 | (codePoint & 0x3f);
      pos += 2;
    } else if (codePoint <= 0xffff) {
      out[pos] = 0xe0 | (codePoint >> 12);
      out[pos + 1] = 0x80 | ((codePoint >> 6) & 0x3f);
      out[pos + 2] = 0x80 | (codePoint & 0x3f);
      pos += 3;
    } else {
      out[pos] = 0xf0 | (codePoint >> 18);
      out[pos + 1] = 0x80 | ((codePoint >> 12) & 0x3f);
      out[pos + 2] = 0x80 | ((codePoint >> 6) & 0x3f);
      out[pos + 3] = 0x80 | (codePoint & 0x3f);
      pos += 4;
    }
  }
  return out;
}

/**
 * Pure deterministic streaming FIPS 180-4 SHA-256 hasher.
 * Uses only a fixed 64-byte block buffer and 32-bit unsigned arithmetic with zero Node/WebCrypto imports,
 * allowing multi-hundred-megabyte canonical states to hash in O(1) memory.
 */
class StreamingSha256 {
  private h0 = 0x6a09e667;
  private h1 = 0xbb67ae85;
  private h2 = 0x3c6ef372;
  private h3 = 0xa54ff53a;
  private h4 = 0x510e527f;
  private h5 = 0x9b05688c;
  private h6 = 0x1f83d9ab;
  private h7 = 0x5be0cd19;

  private readonly block = new Uint8Array(64);
  private readonly blockView = new DataView(this.block.buffer);
  private readonly w = new Uint32Array(64);
  private blockLen = 0;
  private totalBytes = 0;

  private compressBlock(): void {
    const w = this.w;
    const view = this.blockView;
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15] ?? 0;
      const w2 = w[i - 2] ?? 0;
      const s0 = (rotr32(w15, 7) ^ rotr32(w15, 18) ^ (w15 >>> 3)) >>> 0;
      const s1 = (rotr32(w2, 17) ^ rotr32(w2, 19) ^ (w2 >>> 10)) >>> 0;
      w[i] = ((w[i - 16] ?? 0) + s0 + (w[i - 7] ?? 0) + s1) >>> 0;
    }

    let a = this.h0;
    let b = this.h1;
    let c = this.h2;
    let d = this.h3;
    let e = this.h4;
    let f = this.h5;
    let g = this.h6;
    let h = this.h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = (rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (h + S1 + ch + (SHA256_K[i] ?? 0) + (w[i] ?? 0)) >>> 0;
      const S0 = (rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    this.h0 = (this.h0 + a) >>> 0;
    this.h1 = (this.h1 + b) >>> 0;
    this.h2 = (this.h2 + c) >>> 0;
    this.h3 = (this.h3 + d) >>> 0;
    this.h4 = (this.h4 + e) >>> 0;
    this.h5 = (this.h5 + f) >>> 0;
    this.h6 = (this.h6 + g) >>> 0;
    this.h7 = (this.h7 + h) >>> 0;
  }

  public pushByte(byte: number): void {
    this.block[this.blockLen] = byte;
    this.blockLen += 1;
    this.totalBytes += 1;
    if (this.blockLen === 64) {
      this.compressBlock();
      this.blockLen = 0;
    }
  }

  public updateBytes(data: Uint8Array): void {
    let offset = 0;
    const len = data.length;
    this.totalBytes += len;

    if (this.blockLen > 0) {
      const take = Math.min(64 - this.blockLen, len);
      this.block.set(data.subarray(0, take), this.blockLen);
      this.blockLen += take;
      offset += take;
      if (this.blockLen === 64) {
        this.compressBlock();
        this.blockLen = 0;
      }
    }

    while (offset + 64 <= len) {
      this.block.set(data.subarray(offset, offset + 64), 0);
      this.compressBlock();
      offset += 64;
    }

    if (offset < len) {
      const rem = len - offset;
      this.block.set(data.subarray(offset), 0);
      this.blockLen = rem;
    }
  }

  public updateUtf8String(input: string): void {
    const len = input.length;
    for (let i = 0; i < len; i += 1) {
      let codePoint = input.charCodeAt(i);
      if (codePoint <= 0x7f) {
        this.pushByte(codePoint);
        continue;
      }
      if (codePoint >= 0xd800 && codePoint <= 0xdbff && i + 1 < len) {
        const low = input.charCodeAt(i + 1);
        if (low >= 0xdc00 && low <= 0xdfff) {
          codePoint = 0x10000 + ((codePoint - 0xd800) << 10) + (low - 0xdc00);
          i += 1;
        }
      }
      if (codePoint <= 0x7ff) {
        this.pushByte(0xc0 | (codePoint >> 6));
        this.pushByte(0x80 | (codePoint & 0x3f));
      } else if (codePoint <= 0xffff) {
        this.pushByte(0xe0 | (codePoint >> 12));
        this.pushByte(0x80 | ((codePoint >> 6) & 0x3f));
        this.pushByte(0x80 | (codePoint & 0x3f));
      } else {
        this.pushByte(0xf0 | (codePoint >> 18));
        this.pushByte(0x80 | ((codePoint >> 12) & 0x3f));
        this.pushByte(0x80 | ((codePoint >> 6) & 0x3f));
        this.pushByte(0x80 | (codePoint & 0x3f));
      }
    }
  }

  public digestHex(): string {
    const bitLenHi = Math.floor(this.totalBytes / 0x2000_0000) >>> 0;
    const bitLenLo = (this.totalBytes << 3) >>> 0;

    this.block[this.blockLen] = 0x80;
    this.blockLen += 1;

    if (this.blockLen > 56) {
      this.block.fill(0, this.blockLen, 64);
      this.compressBlock();
      this.blockLen = 0;
    }

    this.block.fill(0, this.blockLen, 56);
    this.blockView.setUint32(56, bitLenHi, false);
    this.blockView.setUint32(60, bitLenLo, false);
    this.compressBlock();

    return [
      this.h0,
      this.h1,
      this.h2,
      this.h3,
      this.h4,
      this.h5,
      this.h6,
      this.h7,
    ]
      .map((word) => word.toString(16).padStart(8, '0'))
      .join('');
  }
}

/**
 * Pure deterministic FIPS 180-4 SHA-256 over arbitrary bytes.
 * Uses only 32-bit unsigned integer arithmetic with zero Node/WebCrypto imports.
 */
export function sha256Bytes(data: Uint8Array): string {
  const hasher = new StreamingSha256();
  hasher.updateBytes(data);
  return hasher.digestHex();
}

export function sha256Hex(text: string): string {
  const hasher = new StreamingSha256();
  hasher.updateUtf8String(text);
  return hasher.digestHex();
}

/**
 * Canonical deterministic JSON serialization:
 * - Object keys sorted by UTF-16 codepoint order (locale-independent)
 * - BigInts serialized as explicit base-10 decimal strings
 * - Rejects non-finite numbers (NaN, Infinity, -Infinity)
 * - Normalizes -0 to 0
 */
export function canonicalJsonStringify(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number': {
      if (!Number.isFinite(value)) {
        throw new RangeError(`Non-finite number cannot be canonically serialized: ${String(value)}`);
      }
      return Object.is(value, -0) ? '0' : JSON.stringify(value);
    }
    case 'bigint':
      return JSON.stringify(serializeBigIntDecimal(value));
    case 'string':
      return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) {
        const parts = value.map((item) => {
          if (item === undefined) {
            throw new TypeError('Array elements cannot be undefined in canonical JSON');
          }
          return canonicalJsonStringify(item);
        });
        return `[${parts.join(',')}]`;
      }
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record).sort(compareCodepoint);
      const entries: string[] = [];
      for (const key of keys) {
        const fieldValue = record[key];
        if (fieldValue !== undefined) {
          entries.push(`${JSON.stringify(key)}:${canonicalJsonStringify(fieldValue)}`);
        }
      }
      return `{${entries.join(',')}}`;
    }
    default:
      throw new TypeError(`Unsupported value type in canonical JSON: ${typeof value}`);
  }
}
