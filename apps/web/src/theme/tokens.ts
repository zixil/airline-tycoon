export type UiThemeId = 'graphite-dark';

export type AccentPresetId =
  | 'champagne'
  | 'crimson'
  | 'jade'
  | 'orchid'
  | 'tangerine'
  | 'silver'
  | 'sky'
  | 'custom';

export type UiDensityMode = 'comfortable' | 'compact';

export interface AccentPresetDefinition {
  readonly id: Exclude<AccentPresetId, 'custom'>;
  readonly hex: string;
  readonly hoverHex: string;
  readonly onAccentHex: '#141414' | '#F5F5F5';
}

export const GRAPHITE_DARK_TOKENS = {
  bgWorkspace: '#141414',
  bgSurface: '#1C1C1C',
  bgSurfaceElevated: '#262626',
  bgSurfaceHover: '#2D2D2D',
  borderSubtle: '#353535',
  textPrimary: '#E8E8E8',
  textSecondary: '#A1A1A1',
  statusPositive: '#65B88A',
  statusWarning: '#D6AD60',
  statusNegative: '#DF7474',
} as const;

export const ACCENT_PRESETS: readonly AccentPresetDefinition[] = [
  {
    id: 'champagne',
    hex: '#C9A66B',
    hoverHex: '#D7B780',
    onAccentHex: '#141414',
  },
  {
    id: 'crimson',
    hex: '#D65A60',
    hoverHex: '#E07176',
    onAccentHex: '#141414',
  },
  {
    id: 'jade',
    hex: '#60B6A0',
    hoverHex: '#76C4B0',
    onAccentHex: '#141414',
  },
  {
    id: 'orchid',
    hex: '#AC8ACD',
    hoverHex: '#BC9EDA',
    onAccentHex: '#141414',
  },
  {
    id: 'tangerine',
    hex: '#E49A55',
    hoverHex: '#ECAB6E',
    onAccentHex: '#141414',
  },
  {
    id: 'silver',
    hex: '#D4D4D4',
    hoverHex: '#E2E2E2',
    onAccentHex: '#141414',
  },
  {
    id: 'sky',
    hex: '#80B5E0',
    hoverHex: '#96C4E8',
    onAccentHex: '#141414',
  },
] as const;

export const DEFAULT_THEME_ID: UiThemeId = 'graphite-dark';
export const DEFAULT_ACCENT_PRESET: AccentPresetId = 'champagne';
export const DEFAULT_CUSTOM_ACCENT_HEX = '#C9A66B';
export const DEFAULT_DENSITY_MODE: UiDensityMode = 'comfortable';

const HEX_COLOR_REGEX = /^#[0-9A-Fa-f]{6}$/;

export function normalizeHexColor(raw: string, fallback = DEFAULT_CUSTOM_ACCENT_HEX): string {
  const trimmed = raw.trim();
  if (HEX_COLOR_REGEX.test(trimmed)) {
    return trimmed.toUpperCase();
  }
  return fallback;
}

function parseHexRgb(hex: string): readonly [number, number, number] {
  const clean = normalizeHexColor(hex);
  const r = Number.parseInt(clean.slice(1, 3), 16);
  const g = Number.parseInt(clean.slice(3, 5), 16);
  const b = Number.parseInt(clean.slice(5, 7), 16);
  return [r, g, b];
}

function srgbChannelToLinear(channel255: number): number {
  const c = channel255 / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function computeRelativeLuminance(hex: string): number {
  const [r, g, b] = parseHexRgb(hex);
  return (
    0.2126 * srgbChannelToLinear(r) +
    0.7152 * srgbChannelToLinear(g) +
    0.0722 * srgbChannelToLinear(b)
  );
}

function lightenHex(hex: string, amount = 0.14): string {
  const [r, g, b] = parseHexRgb(hex);
  const lift = (v: number) => Math.min(255, Math.round(v + (255 - v) * amount));
  const toHex = (v: number) => v.toString(16).padStart(2, '0').toUpperCase();
  return `#${toHex(lift(r))}${toHex(lift(g))}${toHex(lift(b))}`;
}

export interface ResolvedAccentTokens {
  readonly hex: string;
  readonly hoverHex: string;
  readonly onAccentHex: '#141414' | '#F5F5F5';
  readonly softRgba: string;
  readonly borderRgba: string;
  readonly focusRgba: string;
}

export function resolveAccentTokens(
  preset: AccentPresetId,
  customHex: string,
): ResolvedAccentTokens {
  const found =
    preset === 'custom' ? undefined : ACCENT_PRESETS.find((item) => item.id === preset);
  const baseHex = found ? found.hex : normalizeHexColor(customHex);
  const hoverHex = found ? found.hoverHex : lightenHex(baseHex, 0.14);
  const lum = computeRelativeLuminance(baseHex);
  // Contrast against #141414 (L ~= 0.007) vs #F5F5F5 (L ~= 0.913)
  const contrastDark = (lum + 0.05) / (0.007 + 0.05);
  const contrastLight = (0.913 + 0.05) / (lum + 0.05);
  const onAccentHex: '#141414' | '#F5F5F5' =
    found?.onAccentHex ?? (contrastDark >= contrastLight ? '#141414' : '#F5F5F5');

  const [r, g, b] = parseHexRgb(baseHex);
  return {
    hex: baseHex,
    hoverHex,
    onAccentHex,
    softRgba: `rgba(${String(r)}, ${String(g)}, ${String(b)}, 0.14)`,
    borderRgba: `rgba(${String(r)}, ${String(g)}, ${String(b)}, 0.45)`,
    focusRgba: `rgba(${String(r)}, ${String(g)}, ${String(b)}, 0.55)`,
  };
}

export function applyAppearanceTokensToDocument(params: {
  readonly theme: UiThemeId;
  readonly accentPreset: AccentPresetId;
  readonly customAccentHex: string;
  readonly density: UiDensityMode;
}): void {
  if (typeof document === 'undefined') {
    return;
  }
  const root = document.documentElement;
  const accent = resolveAccentTokens(params.accentPreset, params.customAccentHex);

  root.dataset.theme = params.theme;
  root.dataset.accent = params.accentPreset;
  root.dataset.density = params.density;

  root.style.setProperty('--bg-workspace', GRAPHITE_DARK_TOKENS.bgWorkspace);
  root.style.setProperty('--bg-surface', GRAPHITE_DARK_TOKENS.bgSurface);
  root.style.setProperty('--bg-surface-elevated', GRAPHITE_DARK_TOKENS.bgSurfaceElevated);
  root.style.setProperty('--bg-surface-hover', GRAPHITE_DARK_TOKENS.bgSurfaceHover);
  root.style.setProperty('--border-subtle', GRAPHITE_DARK_TOKENS.borderSubtle);
  root.style.setProperty('--text-primary', GRAPHITE_DARK_TOKENS.textPrimary);
  root.style.setProperty('--text-secondary', GRAPHITE_DARK_TOKENS.textSecondary);
  root.style.setProperty('--status-positive', GRAPHITE_DARK_TOKENS.statusPositive);
  root.style.setProperty('--status-warning', GRAPHITE_DARK_TOKENS.statusWarning);
  root.style.setProperty('--status-negative', GRAPHITE_DARK_TOKENS.statusNegative);

  root.style.setProperty('--accent', accent.hex);
  root.style.setProperty('--accent-hover', accent.hoverHex);
  root.style.setProperty('--on-accent', accent.onAccentHex);
  root.style.setProperty('--accent-soft', accent.softRgba);
  root.style.setProperty('--accent-border', accent.borderRgba);
  root.style.setProperty('--accent-focus', accent.focusRgba);
}
