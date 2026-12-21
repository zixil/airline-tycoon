const DEFAULT_MAP_ACCENT_HEX = '#C9A66B';

/**
 * Parses a 6-digit hex color string (e.g. `#C9A66B`) into an `[r, g, b]` tuple,
 * falling back cleanly to Champagne `#C9A66B`. Zero DOM/Vite dependencies so shared
 * map geometry and benchmark scripts can import it directly under Node/tsx.
 */
export function parseMapHexToRgb(hex: string | undefined): readonly [number, number, number] {
  const clean = (hex ?? DEFAULT_MAP_ACCENT_HEX).trim();
  if (/^#[0-9A-Fa-f]{6}$/.test(clean)) {
    return [
      Number.parseInt(clean.slice(1, 3), 16),
      Number.parseInt(clean.slice(3, 5), 16),
      Number.parseInt(clean.slice(5, 7), 16),
    ];
  }
  return [201, 166, 107];
}
