export const GLOBE_SPACE_BACKGROUND_HEX = '#080808';
export const MERCATOR_OCEAN_BACKGROUND_HEX = '#0D0E10';

export interface StaticGlobeStar {
  readonly id: number;
  readonly cx: number;
  readonly cy: number;
  readonly r: number;
  readonly opacity: number;
  readonly fill: string;
}

const NEUTRAL_STAR_FILLS = ['#E8E8E8', '#D4D4D4', '#C0C4CC'] as const;

/**
 * Deterministic seeded PRNG (Mulberry32) for static offline globe starfield coordinates.
 * Pure presentation helper — never used in authoritative simulation.
 */
function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Generates a sparse, subtle, neutral-palette static starfield on a 1000×1000 normalized plane
 * for the `#080808` deep-charcoal 3D Globe backdrop (zero nebulae, flares, or animation).
 */
export function generateStaticGlobeStars(
  count = 190,
  seed = 0x20261221,
): readonly StaticGlobeStar[] {
  const safeCount = Math.max(0, Math.min(600, Math.trunc(count)));
  const rng = createMulberry32(seed);
  const stars: StaticGlobeStar[] = [];

  for (let i = 0; i < safeCount; i += 1) {
    const cx = Math.round(rng() * 9980 + 10) / 10;
    const cy = Math.round(rng() * 9980 + 10) / 10;
    const sizeRoll = rng();
    const r =
      sizeRoll < 0.72
        ? Math.round((0.45 + rng() * 0.3) * 100) / 100
        : sizeRoll < 0.94
          ? Math.round((0.75 + rng() * 0.25) * 100) / 100
          : Math.round((1.0 + rng() * 0.22) * 100) / 100;
    const opacity = Math.round((0.15 + rng() * 0.36) * 100) / 100;
    const fill = NEUTRAL_STAR_FILLS[Math.floor(rng() * NEUTRAL_STAR_FILLS.length)] ?? '#D4D4D4';
    stars.push({ id: i, cx, cy, r, opacity, fill });
  }

  return stars;
}

export const DEFAULT_STATIC_GLOBE_STARS: readonly StaticGlobeStar[] = Object.freeze(
  generateStaticGlobeStars(190, 0x20261221),
);
