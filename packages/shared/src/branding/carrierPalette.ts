import { divRoundHalfAwayFromZero } from '../units/index.js';

/**
 * Golden angle (`360 * (2 - phi) ~= 137.50776405 deg`) expressed in integer micro-degrees (`137,507,764`)
 * so deterministic perceptual hue stepping across `0..200+` carriers uses zero platform-dependent floats
 * or transcendental functions (`ADR 0017 §2.1.2`).
 */
export const GOLDEN_ANGLE_MICRODEG = 137_507_764;
const FULL_CIRCLE_MICRODEG = 360_000_000;
const SECTOR_MICRODEG = 60_000_000;

/**
 * Three Graphite-Dark-accessible `(saturationBps, lightnessBps)` bands (`#141414` background,
 * `#1C1C1C` surfaces) cycled deterministically across consecutive golden-angle steps so adjacent
 * indices and nearby hues remain visually distinct (`ADR 0017 §2.1.2`).
 */
const GRAPHITE_ACCESSIBLE_SL_BANDS_BPS: readonly (readonly [number, number])[] = [
  [6_800, 6_400], // S = 68%, L = 64%
  [5_800, 7_200], // S = 58%, L = 72%
  [7_600, 5_800], // S = 76%, L = 58%
] as const;

const HEX_COLOR_REGEX = /^#?([0-9A-Fa-f]{6})$/;
export const AIRLINE_DESIGNATOR_CODE_REGEX = /^[A-Z0-9]{2}$/;

/**
 * Deterministic 32-bit FNV-1a string hash mapped into `[0, 360_000_000)` micro-degrees.
 */
export function computeSeedHueOffsetMicrodeg(seed: string): number {
  let h = 0x811c_9dc5;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x0100_0193) >>> 0;
  }
  return Number((BigInt(h) * 2654435761n) % BigInt(FULL_CIRCLE_MICRODEG));
}

/**
 * Pure integer fixed-point HSL -> sRGB (`0..255`) converter (`0` floats, `0` `Math.sin`/`Math.cos`).
 * - `hueMicrodeg`: `[0, 360_000_000)`
 * - `saturationBps`: `[0, 10_000]`
 * - `lightnessBps`: `[0, 10_000]`
 */
export function hslFixedToRgb(
  hueMicrodeg: number,
  saturationBps: number,
  lightnessBps: number,
): readonly [number, number, number] {
  const h = ((Math.trunc(hueMicrodeg) % FULL_CIRCLE_MICRODEG) + FULL_CIRCLE_MICRODEG) % FULL_CIRCLE_MICRODEG;
  const s = BigInt(Math.max(0, Math.min(10_000, Math.trunc(saturationBps))));
  const l = BigInt(Math.max(0, Math.min(10_000, Math.trunc(lightnessBps))));

  // Chroma C in bps (0..10_000): C = (1 - |2L - 1|) * S
  const absTwoLMinusOne = l >= 5_000n ? 2n * l - 10_000n : 10_000n - 2n * l;
  const cBps = ((10_000n - absTwoLMinusOne) * s) / 10_000n;

  // Sector index 0..5 and intra-sector remainder in [0, 60_000_000)
  const sector = Math.floor(h / SECTOR_MICRODEG);
  const remTwoSectors = BigInt(h % (2 * SECTOR_MICRODEG)); // [0, 120_000_000)
  const absMod2Minus1 =
    remTwoSectors >= BigInt(SECTOR_MICRODEG)
      ? remTwoSectors - BigInt(SECTOR_MICRODEG)
      : BigInt(SECTOR_MICRODEG) - remTwoSectors;
  // X = C * (1 - |(H / 60) mod 2 - 1|)
  const xBps = (cBps * (BigInt(SECTOR_MICRODEG) - absMod2Minus1)) / BigInt(SECTOR_MICRODEG);
  const mBps = l - cBps / 2n;

  let rPrime: bigint;
  let gPrime: bigint;
  let bPrime: bigint;
  switch (sector) {
    case 0:
      rPrime = cBps;
      gPrime = xBps;
      bPrime = 0n;
      break;
    case 1:
      rPrime = xBps;
      gPrime = cBps;
      bPrime = 0n;
      break;
    case 2:
      rPrime = 0n;
      gPrime = cBps;
      bPrime = xBps;
      break;
    case 3:
      rPrime = 0n;
      gPrime = xBps;
      bPrime = cBps;
      break;
    case 4:
      rPrime = xBps;
      gPrime = 0n;
      bPrime = cBps;
      break;
    default:
      rPrime = cBps;
      gPrime = 0n;
      bPrime = xBps;
      break;
  }

  const toByte = (vBps: bigint): number => {
    const raw = Number(divRoundHalfAwayFromZero((vBps + mBps) * 255n, 10_000n));
    return Math.max(0, Math.min(255, raw));
  };

  return [toByte(rPrime), toByte(gPrime), toByte(bPrime)];
}

export function formatRgbToHex(rgb: readonly [number, number, number]): string {
  const [r, g, b] = rgb;
  return `#${r.toString(16).padStart(2, '0').toUpperCase()}${g.toString(16).padStart(2, '0').toUpperCase()}${b.toString(16).padStart(2, '0').toUpperCase()}`;
}

export function parseBrandHexToRgb(
  hex: string | undefined | null,
): readonly [number, number, number] | null {
  if (!hex) return null;
  const match = HEX_COLOR_REGEX.exec(hex.trim());
  const digits = match?.[1];
  if (!digits) return null;
  const r = Number.parseInt(digits.slice(0, 2), 16);
  const g = Number.parseInt(digits.slice(2, 4), 16);
  const b = Number.parseInt(digits.slice(4, 6), 16);
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
    return null;
  }
  return [r, g, b];
}

/**
 * Generates an accessible golden-angle perceptual RGB color `[r, g, b]` for carrier ordinal `k >= 0`
 * (`ADR 0017 §2.1.2`).
 */
export function computeGoldenAngleBrandRgb(
  ordinal: number,
  seedHueOffsetMicrodeg = 14_000_000,
): readonly [number, number, number] {
  const safeOrdinal = Math.max(0, Math.trunc(ordinal));
  const baseOffset =
    ((Math.trunc(seedHueOffsetMicrodeg) % FULL_CIRCLE_MICRODEG) + FULL_CIRCLE_MICRODEG) %
    FULL_CIRCLE_MICRODEG;
  const hueMicrodeg = Number(
    (BigInt(baseOffset) + BigInt(safeOrdinal) * BigInt(GOLDEN_ANGLE_MICRODEG)) %
      BigInt(FULL_CIRCLE_MICRODEG),
  );
  const band =
    GRAPHITE_ACCESSIBLE_SL_BANDS_BPS[safeOrdinal % GRAPHITE_ACCESSIBLE_SL_BANDS_BPS.length] ?? [
      6_800, 6_400,
    ];
  return hslFixedToRgb(hueMicrodeg, band[0], band[1]);
}

export function computeGoldenAngleBrandHex(
  ordinal: number,
  seedHueOffsetMicrodeg = 14_000_000,
): string {
  return formatRgbToHex(computeGoldenAngleBrandRgb(ordinal, seedHueOffsetMicrodeg));
}

/**
 * Derives a clean 2-character `[A-Z0-9]{2}` airline flight-number designator from a display name
 * or explicit 2-character code, preserving alphanumeric IATA designators (`U2`, `9W`, `6E`, `B6`).
 */
export function deriveTwoCharAirlineCodeFromName(
  airlineName: string,
  explicitCode?: string | null,
): string {
  if (explicitCode) {
    const cleanExplicit = explicitCode.trim().toUpperCase();
    if (AIRLINE_DESIGNATOR_CODE_REGEX.test(cleanExplicit)) {
      return cleanExplicit;
    }
  }

  const trimmed = airlineName.trim();
  const words = trimmed
    .split(/[\s\-_/]+/)
    .map((w) => w.replace(/[^A-Za-z0-9]/g, '').toUpperCase())
    .filter((w) => w.length > 0);

  const firstWord = words[0];
  // If the first token is already an explicit 2-char alphanumeric IATA code (e.g. "U2", "9W", "6E", "B6", "BA"), preserve it!
  if (firstWord && firstWord.length === 2 && AIRLINE_DESIGNATOR_CODE_REGEX.test(firstWord)) {
    return firstWord;
  }

  // Multi-word airline name (e.g. "Pacific Horizon" -> "PH" or first two letters of primary word?
  // Note: preserve legacy `deriveAirlineFlightPrefix("Pacific Horizon") === "PA"` behavior when first word >= 2 letters,
  // unless first word has only 1 letter/digit!).
  if (firstWord && /^[A-Z]{2,}/.test(firstWord)) {
    return firstWord.slice(0, 2);
  }

  const letters = trimmed.replace(/[^A-Za-z]/g, '').toUpperCase();
  if (letters.length >= 2) {
    return letters.slice(0, 2);
  }
  const alnum = trimmed.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  if (alnum.length >= 2) {
    return alnum.slice(0, 2);
  }
  if (letters.length === 1) {
    return `${letters}A`;
  }
  if (alnum.length === 1) {
    return `${alnum}A`;
  }
  return 'AT';
}
