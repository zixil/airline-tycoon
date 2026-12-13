import type {
  AircraftId,
  AirportId,
  ApiErrorEnvelope,
  Difficulty,
  JobId,
  WorldId,
} from '@airline-tycoon/shared';
import { create } from 'zustand';
import type { MapLabelMode, MapProjectionMode } from '../map/types.js';
import {
  ACCENT_PRESETS,
  DEFAULT_ACCENT_PRESET,
  DEFAULT_CUSTOM_ACCENT_HEX,
  DEFAULT_DENSITY_MODE,
  DEFAULT_THEME_ID,
  normalizeHexColor,
  type AccentPresetId,
  type UiDensityMode,
  type UiThemeId,
} from '../theme/tokens.js';

const MAP_PROJECTION_STORAGE_KEY = 'airline-tycoon.mapProjection';
const MAP_LABEL_MODE_STORAGE_KEY = 'airline-tycoon.mapLabelMode';
const THEME_STORAGE_KEY = 'airline-tycoon.theme';
const ACCENT_PRESET_STORAGE_KEY = 'airline-tycoon.accentPreset';
const CUSTOM_ACCENT_STORAGE_KEY = 'airline-tycoon.customAccentHex';
const DENSITY_STORAGE_KEY = 'airline-tycoon.density';

function isValidMapProjection(value: unknown): value is MapProjectionMode {
  return value === 'mercator' || value === 'globe';
}

function isValidMapLabelMode(value: unknown): value is MapLabelMode {
  return value === 'city' || value === 'iata' || value === 'icao' || value === 'none';
}

function isValidAccentPreset(value: unknown): value is AccentPresetId {
  return (
    value === 'custom' ||
    ACCENT_PRESETS.some((preset) => preset.id === value)
  );
}

function isValidDensityMode(value: unknown): value is UiDensityMode {
  return value === 'comfortable' || value === 'compact';
}

function safeReadStorage(key: string): string | null {
  if (typeof window === 'undefined') {
    return null;
  }
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeWriteStorage(key: string, value: string): void {
  if (typeof window === 'undefined') {
    return;
  }
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota or private-mode restrictions
  }
}

function readPersistedMapProjection(): MapProjectionMode {
  const raw = safeReadStorage(MAP_PROJECTION_STORAGE_KEY);
  return isValidMapProjection(raw) ? raw : 'mercator';
}

function readPersistedMapLabelMode(): MapLabelMode {
  const raw = safeReadStorage(MAP_LABEL_MODE_STORAGE_KEY);
  return isValidMapLabelMode(raw) ? raw : 'city';
}

function readPersistedTheme(): UiThemeId {
  const raw = safeReadStorage(THEME_STORAGE_KEY);
  return raw === 'graphite-dark' ? raw : DEFAULT_THEME_ID;
}

function readPersistedAccentPreset(): AccentPresetId {
  const raw = safeReadStorage(ACCENT_PRESET_STORAGE_KEY);
  return isValidAccentPreset(raw) ? raw : DEFAULT_ACCENT_PRESET;
}

function readPersistedCustomAccentHex(): string {
  const raw = safeReadStorage(CUSTOM_ACCENT_STORAGE_KEY);
  return raw ? normalizeHexColor(raw) : DEFAULT_CUSTOM_ACCENT_HEX;
}

function readPersistedDensity(): UiDensityMode {
  const raw = safeReadStorage(DENSITY_STORAGE_KEY);
  return isValidDensityMode(raw) ? raw : DEFAULT_DENSITY_MODE;
}

export type AppScreenId =
  | 'map'
  | 'overview'
  | 'airports'
  | 'fleet'
  | 'aircraft'
  | 'routes'
  | 'schedule'
  | 'reports'
  | 'rivals'
  | 'settings';

export type MainMenuSubView = 'home' | 'new_game' | 'load_game' | 'settings';

export type MapRouteFilter = 'all' | 'own' | 'rivals';

export type TimeLockMode = 'departure' | 'arrival';
export type DayPatternKind = 'daily' | 'weekday' | 'custom';
export type RouteStructureMode = 'chain' | 'custom';
export type RouteLoopPattern = 'out_and_back' | 'circular';

export interface SetupDraftState {
  readonly seed: string;
  readonly name: string;
  readonly airlineName: string;
  readonly homeAirportId: string;
  readonly difficulty: Difficulty;
  readonly maxPartnersPerAirline: number;
}

export interface CustomDraftLeg {
  readonly id: string;
  readonly originId: string;
  readonly destinationId: string;
  readonly dwellMinutes: number;
}

export interface ServiceDraftOverride {
  readonly serviceId?: string;
  readonly fareDollars?: string;
  /** `undefined` = inherit existing service cap (or uncapped); `null` = explicitly uncapped; `number` = cap. */
  readonly maxBoardedPassengers?: number | null;
}

export interface ThroughDraftOverride {
  readonly enabled?: boolean;
  readonly throughServiceId?: string;
  readonly fareDollars?: string;
}

export interface RouteEditorDraftState {
  readonly assignmentMode: 'existing' | 'buy_and_schedule';
  readonly aircraftId: string;
  readonly buyTypeId: string;
  readonly buyBatchRef: string;
  readonly bundleEstablishBase: boolean;
  readonly structureMode: RouteStructureMode;
  readonly loopPattern: RouteLoopPattern;
  /** Ordered sequence of 2..5 stops starting from the aircraft base (in chain mode). */
  readonly stopAirportIds: readonly string[];
  /** Custom ordered leg list (in custom mode; allows non-base origins & W-patterns). */
  readonly customLegs: readonly CustomDraftLeg[];
  /** Per-leg-pair overrides keyed by `${originId}->${destinationId}`. */
  readonly serviceOverrides: Readonly<Record<string, ServiceDraftOverride>>;
  /** Per-through-chain overrides keyed by `${originId}->...->${destinationId}`. */
  readonly throughOverrides: Readonly<Record<string, ThroughDraftOverride>>;
  readonly lockMode: TimeLockMode;
  readonly lockedLocalHour: number;
  readonly lockedLocalMinute: number;
  readonly dayPattern: DayPatternKind;
  readonly customDays: readonly [boolean, boolean, boolean, boolean, boolean, boolean, boolean];
  readonly dwellMinutes: number;
  readonly effectiveFromMinute: string;
}

export interface AppUiState {
  readonly mainMenuView: MainMenuSubView;
  readonly activeScreen: AppScreenId;
  readonly activeWorldId: WorldId | null;
  readonly selectedAirportId: AirportId | null;
  readonly selectedAircraftId: AircraftId | null;
  readonly mapProjection: MapProjectionMode;
  readonly mapLabelMode: MapLabelMode;
  readonly mapRouteFilter: MapRouteFilter;
  readonly theme: UiThemeId;
  readonly accentPreset: AccentPresetId;
  readonly customAccentHex: string;
  readonly density: UiDensityMode;
  readonly activeJobId: JobId | null;
  readonly suspendedForMapPick: boolean;
  readonly lastError: ApiErrorEnvelope['error'] | null;
  readonly staleNoticeVersion: number | null;
  readonly setupDraft: SetupDraftState;
  readonly routeEditorDraft: RouteEditorDraftState;
  readonly routeEditorDirty: boolean;

  setMainMenuView: (view: MainMenuSubView) => void;
  setActiveScreen: (screen: AppScreenId) => void;
  setActiveWorldId: (worldId: WorldId | null) => void;
  leaveWorldToMainMenu: () => void;
  setSelectedAirportId: (airportId: AirportId | null) => void;
  setSelectedAircraftId: (aircraftId: AircraftId | null) => void;
  setMapProjection: (projection: MapProjectionMode) => void;
  setMapLabelMode: (mode: MapLabelMode) => void;
  setMapRouteFilter: (filter: MapRouteFilter) => void;
  setTheme: (theme: UiThemeId) => void;
  setAccentPreset: (preset: AccentPresetId) => void;
  setCustomAccentHex: (hex: string) => void;
  setDensity: (density: UiDensityMode) => void;
  resetAppearancePreferences: () => void;
  setActiveJobId: (jobId: JobId | null) => void;
  setSuspendedForMapPick: (suspended: boolean) => void;
  setLastError: (error: ApiErrorEnvelope['error'] | null) => void;
  setStaleNoticeVersion: (version: number | null) => void;
  patchSetupDraft: (patch: Partial<SetupDraftState>) => void;
  patchRouteEditorDraft: (patch: Partial<RouteEditorDraftState>) => void;
  markRouteEditorSubmitted: () => void;
  resetForNewWorld: (worldId: WorldId, homeAirportId: AirportId) => void;
  resetForLoadedWorld: (worldId: WorldId, homeAirportId: AirportId) => void;
}

const DEFAULT_SETUP_DRAFT: SetupDraftState = {
  seed: 'skyline-2026',
  name: 'Global Aviation Sandbox',
  airlineName: 'Pacific Horizon Air',
  homeAirportId: '',
  difficulty: 'normal',
  maxPartnersPerAirline: 3,
};

const DEFAULT_ROUTE_DRAFT: RouteEditorDraftState = {
  assignmentMode: 'existing',
  aircraftId: '',
  buyTypeId: '',
  buyBatchRef: 'new-ac-1',
  bundleEstablishBase: false,
  structureMode: 'chain',
  loopPattern: 'out_and_back',
  stopAirportIds: [],
  customLegs: [],
  serviceOverrides: {},
  throughOverrides: {},
  lockMode: 'departure',
  lockedLocalHour: 8,
  lockedLocalMinute: 0,
  dayPattern: 'daily',
  customDays: [true, true, true, true, true, true, true],
  dwellMinutes: 45,
  effectiveFromMinute: '',
};

export const useAppStore = create<AppUiState>((set) => ({
  mainMenuView: 'home',
  activeScreen: 'map',
  activeWorldId: null,
  selectedAirportId: null,
  selectedAircraftId: null,
  mapProjection: readPersistedMapProjection(),
  mapLabelMode: readPersistedMapLabelMode(),
  mapRouteFilter: 'all',
  theme: readPersistedTheme(),
  accentPreset: readPersistedAccentPreset(),
  customAccentHex: readPersistedCustomAccentHex(),
  density: readPersistedDensity(),
  activeJobId: null,
  suspendedForMapPick: false,
  lastError: null,
  staleNoticeVersion: null,
  setupDraft: DEFAULT_SETUP_DRAFT,
  routeEditorDraft: DEFAULT_ROUTE_DRAFT,
  routeEditorDirty: false,

  setMainMenuView: (mainMenuView) => {
    set({ mainMenuView });
  },
  setActiveScreen: (activeScreen) => {
    set({ activeScreen });
  },
  setActiveWorldId: (activeWorldId) => {
    set({
      activeWorldId,
      ...(activeWorldId === null ? { mainMenuView: 'home' as const } : {}),
      activeJobId: null,
      suspendedForMapPick: false,
      lastError: null,
      staleNoticeVersion: null,
      routeEditorDirty: false,
    });
  },
  leaveWorldToMainMenu: () => {
    set({
      activeWorldId: null,
      mainMenuView: 'home',
      activeScreen: 'map',
      activeJobId: null,
      suspendedForMapPick: false,
      lastError: null,
      staleNoticeVersion: null,
      routeEditorDirty: false,
    });
  },
  setSelectedAirportId: (selectedAirportId) => {
    set({ selectedAirportId });
  },
  setSelectedAircraftId: (selectedAircraftId) => {
    set({ selectedAircraftId });
  },
  setMapProjection: (mapProjection) => {
    safeWriteStorage(MAP_PROJECTION_STORAGE_KEY, mapProjection);
    set({ mapProjection });
  },
  setMapLabelMode: (mapLabelMode) => {
    safeWriteStorage(MAP_LABEL_MODE_STORAGE_KEY, mapLabelMode);
    set({ mapLabelMode });
  },
  setMapRouteFilter: (mapRouteFilter) => {
    set({ mapRouteFilter });
  },
  setTheme: (theme) => {
    safeWriteStorage(THEME_STORAGE_KEY, theme);
    set({ theme });
  },
  setAccentPreset: (accentPreset) => {
    safeWriteStorage(ACCENT_PRESET_STORAGE_KEY, accentPreset);
    set({ accentPreset });
  },
  setCustomAccentHex: (rawHex) => {
    const customAccentHex = normalizeHexColor(rawHex);
    safeWriteStorage(CUSTOM_ACCENT_STORAGE_KEY, customAccentHex);
    safeWriteStorage(ACCENT_PRESET_STORAGE_KEY, 'custom');
    set({ customAccentHex, accentPreset: 'custom' });
  },
  setDensity: (density) => {
    safeWriteStorage(DENSITY_STORAGE_KEY, density);
    set({ density });
  },
  resetAppearancePreferences: () => {
    safeWriteStorage(THEME_STORAGE_KEY, DEFAULT_THEME_ID);
    safeWriteStorage(ACCENT_PRESET_STORAGE_KEY, DEFAULT_ACCENT_PRESET);
    safeWriteStorage(CUSTOM_ACCENT_STORAGE_KEY, DEFAULT_CUSTOM_ACCENT_HEX);
    safeWriteStorage(DENSITY_STORAGE_KEY, DEFAULT_DENSITY_MODE);
    set({
      theme: DEFAULT_THEME_ID,
      accentPreset: DEFAULT_ACCENT_PRESET,
      customAccentHex: DEFAULT_CUSTOM_ACCENT_HEX,
      density: DEFAULT_DENSITY_MODE,
    });
  },
  setActiveJobId: (activeJobId) => {
    set({ activeJobId });
  },
  setSuspendedForMapPick: (suspendedForMapPick) => {
    set({ suspendedForMapPick });
  },
  setLastError: (lastError) => {
    set({ lastError });
  },
  setStaleNoticeVersion: (staleNoticeVersion) => {
    set({ staleNoticeVersion });
  },
  patchSetupDraft: (patch) => {
    set((state) => ({ setupDraft: { ...state.setupDraft, ...patch } }));
  },
  patchRouteEditorDraft: (patch) => {
    set((state) => ({
      routeEditorDraft: { ...state.routeEditorDraft, ...patch },
      routeEditorDirty: true,
    }));
  },
  markRouteEditorSubmitted: () => {
    set({ routeEditorDirty: false });
  },
  resetForNewWorld: (worldId, homeAirportId) => {
    set((state) => ({
      activeWorldId: worldId,
      mainMenuView: 'home',
      activeScreen: 'map',
      selectedAirportId: homeAirportId,
      selectedAircraftId: null,
      activeJobId: null,
      suspendedForMapPick: false,
      lastError: null,
      staleNoticeVersion: null,
      routeEditorDirty: false,
      routeEditorDraft: {
        ...state.routeEditorDraft,
        aircraftId: '',
        bundleEstablishBase: false,
        stopAirportIds: [homeAirportId],
        customLegs: [],
        serviceOverrides: {},
        throughOverrides: {},
        effectiveFromMinute: '',
      },
    }));
  },
  resetForLoadedWorld: (worldId, homeAirportId) => {
    set({
      activeWorldId: worldId,
      mainMenuView: 'home',
      activeScreen: 'map',
      selectedAirportId: homeAirportId,
      selectedAircraftId: null,
      activeJobId: null,
      suspendedForMapPick: false,
      lastError: null,
      staleNoticeVersion: null,
      routeEditorDirty: false,
      routeEditorDraft: {
        ...DEFAULT_ROUTE_DRAFT,
        stopAirportIds: [homeAirportId],
      },
    });
  },
}));
