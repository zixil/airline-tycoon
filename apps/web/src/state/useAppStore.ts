import {
  buildGeographicPairKey,
  normalizeGeographicPair,
  type AircraftCabinConfig,
  type AircraftId,
  type AirlineId,
  type AirportId,
  type ApiErrorEnvelope,
  type Difficulty,
  type JobId,
  type WorldId,
} from '@airline-tycoon/shared';
import { create } from 'zustand';
import {
  DEFAULT_MAP_LAYER_PREFERENCES,
  clampRivalOpacity,
  type MapRouteLayerPreferences,
} from '../map/routePairs.js';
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
import {
  applyAirportPickToSession,
  removeAirportPickAtIndex,
  reorderAirportPickItem,
  undoAirportPickInSession,
  type MapPickSession,
} from './mapPickController.js';

const MAP_PROJECTION_STORAGE_KEY = 'airline-tycoon.mapProjection';
const MAP_LABEL_MODE_STORAGE_KEY = 'airline-tycoon.mapLabelMode';
const MAP_LAYER_PREFS_STORAGE_KEY = 'airline-tycoon.mapLayerPrefs';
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

function readPersistedMapLayerPrefs(): MapRouteLayerPreferences {
  const raw = safeReadStorage(MAP_LAYER_PREFS_STORAGE_KEY);
  if (!raw) return DEFAULT_MAP_LAYER_PREFERENCES;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return DEFAULT_MAP_LAYER_PREFERENCES;
    }
    const rec = parsed as Record<string, unknown>;
    return {
      showOwn: typeof rec.showOwn === 'boolean' ? rec.showOwn : true,
      showPartner: typeof rec.showPartner === 'boolean' ? rec.showPartner : true,
      showRival: typeof rec.showRival === 'boolean' ? rec.showRival : true,
      highlightedRivalIds: Array.isArray(rec.highlightedRivalIds)
        ? rec.highlightedRivalIds.filter((v): v is AirlineId => typeof v === 'string' && v.length > 0)
        : [],
      rivalOpacity:
        typeof rec.rivalOpacity === 'number'
          ? clampRivalOpacity(rec.rivalOpacity)
          : DEFAULT_MAP_LAYER_PREFERENCES.rivalOpacity,
    };
  } catch {
    return DEFAULT_MAP_LAYER_PREFERENCES;
  }
}

function persistMapLayerPrefs(prefs: MapRouteLayerPreferences): void {
  safeWriteStorage(MAP_LAYER_PREFS_STORAGE_KEY, JSON.stringify(prefs));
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
export type TimetableTimezoneMode = 'utc' | 'base_local';
export type TimetableAxisMode = 'days' | 'continuous';
export type AirportMarketSortKey =
  | 'iata'
  | 'name'
  | 'distance'
  | 'catchment'
  | 'competition'
  | 'runway'
  | 'slots'
  | 'offset';
export type SortDirection = 'asc' | 'desc';

export interface AirportMarketFilterState {
  readonly search: string;
  readonly regionFilter: string;
  readonly sortBy: AirportMarketSortKey;
  readonly sortDir: SortDirection;
  readonly referenceBaseId: string;
}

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
  readonly buyCabinConfig: AircraftCabinConfig | null;
  readonly bundleEstablishBase: boolean;
  /** Optional pending-aircraft base override when editing a planned fleet member in Schedule. */
  readonly plannedBaseOverrideId: string | null;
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

export interface MapPickFeedback {
  readonly code: 'ineligible' | 'duplicate_adjacent' | 'max_stops';
  readonly reason?: string;
}

export interface StartMapPickInput {
  readonly mode: MapPickSession['mode'];
  readonly title: string;
  readonly instruction: string;
  readonly initialSelectedIds?: readonly AirportId[];
  readonly minCount?: number;
  readonly maxCount?: number;
  readonly lockFirstStop?: boolean;
  readonly loopPattern?: RouteLoopPattern;
  readonly eligibleAirportIds?: ReadonlySet<string>;
  readonly ineligibleReasonByAirportId?: ReadonlyMap<string, string>;
  readonly defaultIneligibleReason?: string;
  readonly onConfirm: (airportIds: readonly AirportId[]) => void;
  readonly returnFocusElement?: HTMLElement | null;
}

export interface RoutePairModalTarget {
  readonly pairKey: string;
  readonly airportAId: AirportId;
  readonly airportBId: AirportId;
}

export interface CreateServiceModalTarget {
  readonly originId: AirportId | null;
  readonly destinationId: AirportId | null;
}

export interface AppUiState {
  readonly mainMenuView: MainMenuSubView;
  readonly activeScreen: AppScreenId;
  readonly activeWorldId: WorldId | null;
  readonly isSwitchingWorld: boolean;
  readonly selectedAirportId: AirportId | null;
  readonly selectedAircraftId: AircraftId | null;
  readonly mapProjection: MapProjectionMode;
  readonly mapLabelMode: MapLabelMode;
  readonly mapRouteFilter: MapRouteFilter;
  readonly mapLayerPrefs: MapRouteLayerPreferences;
  readonly airportModalAirportId: AirportId | null;
  readonly routePairModalTarget: RoutePairModalTarget | null;
  readonly createServiceModalTarget: CreateServiceModalTarget | null;
  readonly hoveredRoutePairKey: string | null;
  readonly theme: UiThemeId;
  readonly accentPreset: AccentPresetId;
  readonly customAccentHex: string;
  readonly density: UiDensityMode;
  readonly activeJobId: JobId | null;
  readonly suspendedForMapPick: boolean;
  readonly mapPickSession: MapPickSession | null;
  readonly mapPickFeedback: MapPickFeedback | null;
  readonly recentAirportIds: readonly AirportId[];
  readonly lastError: ApiErrorEnvelope['error'] | null;
  readonly staleNoticeVersion: number | null;
  readonly setupDraft: SetupDraftState;
  readonly routeEditorDraft: RouteEditorDraftState;
  readonly routeEditorDirty: boolean;
  readonly airportMarketFilters: AirportMarketFilterState;
  readonly timetableTimezoneMode: TimetableTimezoneMode;
  readonly timetableAxisMode: TimetableAxisMode;

  setMainMenuView: (view: MainMenuSubView) => void;
  setActiveScreen: (screen: AppScreenId) => void;
  setActiveWorldId: (worldId: WorldId | null) => void;
  setSwitchingWorld: (switching: boolean) => void;
  leaveWorldToMainMenu: () => void;
  setSelectedAirportId: (airportId: AirportId | null) => void;
  setSelectedAircraftId: (aircraftId: AircraftId | null) => void;
  setMapProjection: (projection: MapProjectionMode) => void;
  setMapLabelMode: (mode: MapLabelMode) => void;
  setMapRouteFilter: (filter: MapRouteFilter) => void;
  setMapLayerPrefs: (patch: Partial<MapRouteLayerPreferences>) => void;
  toggleHighlightedRival: (airlineId: AirlineId) => void;
  resetMapLayerPrefs: () => void;
  openAirportModal: (airportId: AirportId) => void;
  closeAirportModal: () => void;
  openRoutePairModal: (airportAId: AirportId, airportBId: AirportId) => void;
  closeRoutePairModal: () => void;
  openCreateServiceModal: (target?: Partial<CreateServiceModalTarget>) => void;
  closeCreateServiceModal: () => void;
  setHoveredRoutePairKey: (pairKey: string | null) => void;
  setTheme: (theme: UiThemeId) => void;
  setAccentPreset: (preset: AccentPresetId) => void;
  setCustomAccentHex: (hex: string) => void;
  setDensity: (density: UiDensityMode) => void;
  resetAppearancePreferences: () => void;
  setActiveJobId: (jobId: JobId | null) => void;
  setSuspendedForMapPick: (suspended: boolean) => void;
  recordRecentAirport: (airportId: AirportId) => void;
  startMapPick: (input: StartMapPickInput) => void;
  pickAirportInMapSession: (airportId: AirportId) => boolean;
  focusAirportInMapSession: (airportId: AirportId | null) => void;
  undoMapPick: () => void;
  removeMapPickAt: (index: number) => void;
  reorderMapPickItem: (index: number, direction: -1 | 1) => void;
  confirmMapPick: () => void;
  cancelMapPick: () => void;
  clearMapPickFeedback: () => void;
  setLastError: (error: ApiErrorEnvelope['error'] | null) => void;
  setStaleNoticeVersion: (version: number | null) => void;
  patchSetupDraft: (patch: Partial<SetupDraftState>) => void;
  patchRouteEditorDraft: (patch: Partial<RouteEditorDraftState>) => void;
  markRouteEditorSubmitted: () => void;
  patchAirportMarketFilters: (patch: Partial<AirportMarketFilterState>) => void;
  setTimetableTimezoneMode: (mode: TimetableTimezoneMode) => void;
  setTimetableAxisMode: (mode: TimetableAxisMode) => void;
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
  buyCabinConfig: null,
  bundleEstablishBase: false,
  plannedBaseOverrideId: null,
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

const DEFAULT_AIRPORT_MARKET_FILTERS: AirportMarketFilterState = {
  search: '',
  regionFilter: 'ALL',
  sortBy: 'catchment',
  sortDir: 'desc',
  referenceBaseId: '',
};

let mapPickSessionSeq = 1;
const MAX_RECENT_AIRPORTS = 10;

function appendRecentAirports(
  existing: readonly AirportId[],
  added: readonly AirportId[],
): readonly AirportId[] {
  const next: AirportId[] = [];
  const seen = new Set<string>();
  for (let i = added.length - 1; i >= 0; i -= 1) {
    const id = added[i];
    if (id && !seen.has(id)) {
      seen.add(id);
      next.push(id);
    }
  }
  for (const id of existing) {
    if (!seen.has(id)) {
      seen.add(id);
      next.push(id);
    }
    if (next.length >= MAX_RECENT_AIRPORTS) break;
  }
  return next.slice(0, MAX_RECENT_AIRPORTS);
}

function restoreReturnFocus(el: HTMLElement | null | undefined): void {
  if (!el || typeof window === 'undefined') return;
  window.requestAnimationFrame(() => {
    if (el.isConnected && !el.closest('[inert]')) {
      el.focus();
    }
  });
}

export const useAppStore = create<AppUiState>((set, get) => ({
  mainMenuView: 'home',
  activeScreen: 'map',
  activeWorldId: null,
  isSwitchingWorld: false,
  selectedAirportId: null,
  selectedAircraftId: null,
  mapProjection: readPersistedMapProjection(),
  mapLabelMode: readPersistedMapLabelMode(),
  mapRouteFilter: 'all',
  mapLayerPrefs: readPersistedMapLayerPrefs(),
  airportModalAirportId: null,
  routePairModalTarget: null,
  createServiceModalTarget: null,
  hoveredRoutePairKey: null,
  theme: readPersistedTheme(),
  accentPreset: readPersistedAccentPreset(),
  customAccentHex: readPersistedCustomAccentHex(),
  density: readPersistedDensity(),
  activeJobId: null,
  suspendedForMapPick: false,
  mapPickSession: null,
  mapPickFeedback: null,
  recentAirportIds: [],
  lastError: null,
  staleNoticeVersion: null,
  setupDraft: DEFAULT_SETUP_DRAFT,
  routeEditorDraft: DEFAULT_ROUTE_DRAFT,
  routeEditorDirty: false,
  airportMarketFilters: DEFAULT_AIRPORT_MARKET_FILTERS,
  timetableTimezoneMode: 'utc',
  timetableAxisMode: 'days',

  setMainMenuView: (mainMenuView) => {
    set({ mainMenuView });
  },
  setActiveScreen: (activeScreen) => {
    set({ activeScreen });
  },
  setActiveWorldId: (activeWorldId) => {
    set({
      activeWorldId,
      isSwitchingWorld: false,
      ...(activeWorldId === null ? { mainMenuView: 'home' as const } : {}),
      activeJobId: null,
      suspendedForMapPick: false,
      mapPickSession: null,
      mapPickFeedback: null,
      airportModalAirportId: null,
      routePairModalTarget: null,
      createServiceModalTarget: null,
      hoveredRoutePairKey: null,
      lastError: null,
      staleNoticeVersion: null,
      routeEditorDirty: false,
    });
  },
  setSwitchingWorld: (isSwitchingWorld) => {
    set({ isSwitchingWorld });
  },
  leaveWorldToMainMenu: () => {
    set({
      activeWorldId: null,
      isSwitchingWorld: false,
      mainMenuView: 'home',
      activeScreen: 'map',
      activeJobId: null,
      suspendedForMapPick: false,
      mapPickSession: null,
      mapPickFeedback: null,
      airportModalAirportId: null,
      routePairModalTarget: null,
      createServiceModalTarget: null,
      hoveredRoutePairKey: null,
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
  setMapLayerPrefs: (patch) => {
    set((state) => {
      const next: MapRouteLayerPreferences = {
        ...state.mapLayerPrefs,
        ...patch,
        ...(patch.rivalOpacity !== undefined
          ? { rivalOpacity: clampRivalOpacity(patch.rivalOpacity) }
          : {}),
      };
      persistMapLayerPrefs(next);
      return { mapLayerPrefs: next };
    });
  },
  toggleHighlightedRival: (airlineId) => {
    set((state) => {
      const exists = state.mapLayerPrefs.highlightedRivalIds.includes(airlineId);
      const nextHighlighted = exists
        ? state.mapLayerPrefs.highlightedRivalIds.filter((id) => id !== airlineId)
        : [...state.mapLayerPrefs.highlightedRivalIds, airlineId];
      const next: MapRouteLayerPreferences = {
        ...state.mapLayerPrefs,
        highlightedRivalIds: nextHighlighted,
      };
      persistMapLayerPrefs(next);
      return { mapLayerPrefs: next };
    });
  },
  resetMapLayerPrefs: () => {
    persistMapLayerPrefs(DEFAULT_MAP_LAYER_PREFERENCES);
    set({ mapLayerPrefs: DEFAULT_MAP_LAYER_PREFERENCES });
  },
  openAirportModal: (airportId) => {
    set({
      selectedAirportId: airportId,
      airportModalAirportId: airportId,
      routePairModalTarget: null,
      createServiceModalTarget: null,
    });
  },
  closeAirportModal: () => {
    set({ airportModalAirportId: null });
  },
  openRoutePairModal: (airportAId, airportBId) => {
    if (airportAId === airportBId) return;
    const [normA, normB] = normalizeGeographicPair(airportAId, airportBId);
    set({
      airportModalAirportId: null,
      createServiceModalTarget: null,
      hoveredRoutePairKey: null,
      routePairModalTarget: {
        pairKey: buildGeographicPairKey(normA, normB),
        airportAId: normA,
        airportBId: normB,
      },
    });
  },
  closeRoutePairModal: () => {
    set({ routePairModalTarget: null });
  },
  openCreateServiceModal: (target) => {
    set({
      airportModalAirportId: null,
      routePairModalTarget: null,
      createServiceModalTarget: {
        originId: target?.originId ?? null,
        destinationId: target?.destinationId ?? null,
      },
    });
  },
  closeCreateServiceModal: () => {
    set({ createServiceModalTarget: null });
  },
  setHoveredRoutePairKey: (hoveredRoutePairKey) => {
    set({ hoveredRoutePairKey });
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
    set((state) => ({
      suspendedForMapPick,
      ...(suspendedForMapPick
        ? {}
        : { mapPickSession: null, mapPickFeedback: null }),
      ...(suspendedForMapPick ? { mapPickSession: state.mapPickSession } : {}),
    }));
  },
  recordRecentAirport: (airportId) => {
    set((state) => ({
      recentAirportIds: appendRecentAirports(state.recentAirportIds, [airportId]),
    }));
  },
  startMapPick: (input) => {
    const initialIds = [...(input.initialSelectedIds ?? [])];
    const minCount =
      input.minCount ?? (input.mode === 'single' ? 1 : 2);
    const maxCount =
      input.maxCount ?? (input.mode === 'single' ? 1 : input.mode === 'origin_destination' ? 2 : 5);
    const activeEl =
      input.returnFocusElement !== undefined
        ? input.returnFocusElement
        : typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
    const session: MapPickSession = {
      id: `mappick-${String(mapPickSessionSeq++)}`,
      mode: input.mode,
      title: input.title,
      instruction: input.instruction,
      selectedIds: initialIds.slice(0, maxCount),
      focusedAirportId: initialIds[initialIds.length - 1] ?? null,
      minCount,
      maxCount,
      lockFirstStop: input.lockFirstStop ?? false,
      ...(input.loopPattern !== undefined ? { loopPattern: input.loopPattern } : {}),
      ...(input.eligibleAirportIds !== undefined
        ? { eligibleAirportIds: input.eligibleAirportIds }
        : {}),
      ...(input.ineligibleReasonByAirportId !== undefined
        ? { ineligibleReasonByAirportId: input.ineligibleReasonByAirportId }
        : {}),
      ...(input.defaultIneligibleReason !== undefined
        ? { defaultIneligibleReason: input.defaultIneligibleReason }
        : {}),
      onConfirm: input.onConfirm,
      returnFocusElement: activeEl,
    };
    set({
      mapPickSession: session,
      suspendedForMapPick: true,
      mapPickFeedback: null,
    });
  },
  pickAirportInMapSession: (airportId) => {
    const current = get().mapPickSession;
    if (!current) return false;
    const outcome = applyAirportPickToSession(current, airportId);
    set({
      mapPickSession: outcome.session,
      mapPickFeedback: outcome.accepted
        ? null
        : outcome.feedbackCode
          ? {
              code: outcome.feedbackCode,
              ...(outcome.feedbackReason !== undefined
                ? { reason: outcome.feedbackReason }
                : {}),
            }
          : null,
    });
    return outcome.accepted;
  },
  focusAirportInMapSession: (airportId) => {
    set((state) =>
      state.mapPickSession
        ? {
            mapPickSession: {
              ...state.mapPickSession,
              focusedAirportId: airportId,
            },
          }
        : state,
    );
  },
  undoMapPick: () => {
    set((state) =>
      state.mapPickSession
        ? {
            mapPickSession: undoAirportPickInSession(state.mapPickSession),
            mapPickFeedback: null,
          }
        : state,
    );
  },
  removeMapPickAt: (index) => {
    set((state) =>
      state.mapPickSession
        ? {
            mapPickSession: removeAirportPickAtIndex(state.mapPickSession, index),
            mapPickFeedback: null,
          }
        : state,
    );
  },
  reorderMapPickItem: (index, direction) => {
    set((state) =>
      state.mapPickSession
        ? {
            mapPickSession: reorderAirportPickItem(state.mapPickSession, index, direction),
            mapPickFeedback: null,
          }
        : state,
    );
  },
  confirmMapPick: () => {
    const session = get().mapPickSession;
    if (!session || session.selectedIds.length < session.minCount) {
      return;
    }
    const chosen = [...session.selectedIds];
    const returnEl = session.returnFocusElement;
    set((state) => ({
      mapPickSession: null,
      suspendedForMapPick: false,
      mapPickFeedback: null,
      recentAirportIds: appendRecentAirports(state.recentAirportIds, chosen),
    }));
    session.onConfirm(chosen);
    restoreReturnFocus(returnEl);
  },
  cancelMapPick: () => {
    const session = get().mapPickSession;
    if (!session) {
      set({ suspendedForMapPick: false, mapPickFeedback: null });
      return;
    }
    const returnEl = session.returnFocusElement;
    set({
      mapPickSession: null,
      suspendedForMapPick: false,
      mapPickFeedback: null,
    });
    restoreReturnFocus(returnEl);
  },
  clearMapPickFeedback: () => {
    set({ mapPickFeedback: null });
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
  patchAirportMarketFilters: (patch) => {
    set((state) => ({
      airportMarketFilters: { ...state.airportMarketFilters, ...patch },
    }));
  },
  setTimetableTimezoneMode: (timetableTimezoneMode) => {
    set({ timetableTimezoneMode });
  },
  setTimetableAxisMode: (timetableAxisMode) => {
    set({ timetableAxisMode });
  },
  resetForNewWorld: (worldId, homeAirportId) => {
    set((state) => ({
      activeWorldId: worldId,
      isSwitchingWorld: false,
      mainMenuView: 'home',
      activeScreen: 'map',
      selectedAirportId: homeAirportId,
      selectedAircraftId: null,
      activeJobId: null,
      suspendedForMapPick: false,
      mapPickSession: null,
      mapPickFeedback: null,
      airportModalAirportId: null,
      routePairModalTarget: null,
      createServiceModalTarget: null,
      hoveredRoutePairKey: null,
      recentAirportIds: appendRecentAirports(state.recentAirportIds, [homeAirportId]),
      lastError: null,
      staleNoticeVersion: null,
      routeEditorDirty: false,
      airportMarketFilters: {
        ...DEFAULT_AIRPORT_MARKET_FILTERS,
        referenceBaseId: homeAirportId,
      },
      routeEditorDraft: {
        ...state.routeEditorDraft,
        aircraftId: '',
        buyCabinConfig: null,
        bundleEstablishBase: false,
        plannedBaseOverrideId: null,
        stopAirportIds: [homeAirportId],
        customLegs: [],
        serviceOverrides: {},
        throughOverrides: {},
        effectiveFromMinute: '',
      },
    }));
  },
  resetForLoadedWorld: (worldId, homeAirportId) => {
    set((state) => ({
      activeWorldId: worldId,
      isSwitchingWorld: false,
      mainMenuView: 'home',
      activeScreen: 'map',
      selectedAirportId: homeAirportId,
      selectedAircraftId: null,
      activeJobId: null,
      suspendedForMapPick: false,
      mapPickSession: null,
      mapPickFeedback: null,
      airportModalAirportId: null,
      routePairModalTarget: null,
      createServiceModalTarget: null,
      hoveredRoutePairKey: null,
      recentAirportIds: appendRecentAirports(state.recentAirportIds, [homeAirportId]),
      lastError: null,
      staleNoticeVersion: null,
      routeEditorDirty: false,
      airportMarketFilters: {
        ...DEFAULT_AIRPORT_MARKET_FILTERS,
        referenceBaseId: homeAirportId,
      },
      routeEditorDraft: {
        ...DEFAULT_ROUTE_DRAFT,
        stopAirportIds: [homeAirportId],
      },
    }));
  },
}));
