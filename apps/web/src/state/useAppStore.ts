import {
  buildGeographicPairKey,
  normalizeGeographicPair,
  type AircraftCabinConfig,
  type AircraftId,
  type AircraftTypeId,
  type AirlineId,
  type AirportId,
  type ApiErrorEnvelope,
  type Difficulty,
  type FlightLineId,
  type JobId,
  type WorldId,
} from '@airline-tycoon/shared';
import { create } from 'zustand';
import type { TimeDisplayFormat } from '../i18n/format.js';
import {
  DEFAULT_MAP_LAYER_PREFERENCES,
  clampRivalOpacity,
  type MapRouteLayerPreferences,
} from '../map/routePairs.js';
import type {
  FeasibilityPayloadMode,
  MapLabelMode,
  MapProjectionMode,
} from '../map/types.js';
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
const TIME_FORMAT_STORAGE_KEY = 'airline-tycoon.timeFormat';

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

function isValidTimeDisplayFormat(value: unknown): value is TimeDisplayFormat {
  return value === '24h' || value === '12h';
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
      showOwnUnassigned: typeof rec.showOwnUnassigned === 'boolean' ? rec.showOwnUnassigned : true,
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

function readPersistedTimeFormat(): TimeDisplayFormat {
  const raw = safeReadStorage(TIME_FORMAT_STORAGE_KEY);
  return isValidTimeDisplayFormat(raw) ? raw : '24h';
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
export type WaveReferenceTimezone = 'origin_local' | 'utc';
export type WeekdayFlags = readonly [
  boolean,
  boolean,
  boolean,
  boolean,
  boolean,
  boolean,
  boolean,
];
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

export interface RotationWaveDraft {
  readonly waveId: string;
  readonly structureMode: RouteStructureMode;
  readonly loopPattern: RouteLoopPattern;
  readonly stopAirportIds: readonly string[];
  readonly customLegs: readonly CustomDraftLeg[];
  /** Per-leg post-arrival dwell minutes aligned with expanded physical legs (`0..M-1`). */
  readonly legDwells: readonly number[];
  readonly lockMode: TimeLockMode;
  readonly referenceTimezone: WaveReferenceTimezone;
  readonly lockedLocalHour: number;
  readonly lockedLocalMinute: number;
  /** Arbitrary 7-day weekday selection in `referenceTimezone` (0=Mon..6=Sun). */
  readonly operatingDays: WeekdayFlags;
  /** When true, editing Stop i dwell shifts downstream legs i+1..M; when false, absorbs slack at Stop i+1. */
  readonly cascadeDwellChanges: boolean;
}

export type ScheduleHandoffSource =
  | 'single_pair'
  | 'routes_row'
  | 'routes_header'
  | 'aircraft_chip'
  | 'create_service'
  | 'airport_market'
  | 'fleet_aircraft'
  | 'fleet_planned'
  | 'queued_plan';

export interface ScheduleHandoffPair {
  readonly airportAId: string;
  readonly airportBId: string;
  readonly directionFilter?: 'both' | 'A_TO_B' | 'B_TO_A';
}

export interface ScheduleHandoffIntent {
  readonly handoffNonce: number;
  readonly source: ScheduleHandoffSource;
  readonly assignmentMode?: 'existing' | 'buy_and_schedule';
  readonly aircraftId?: string;
  readonly buyTypeId?: string;
  readonly plannedBaseOverrideId?: string | null;
  readonly serviceId?: string;
  readonly preferredServiceIds?: readonly string[];
  readonly pair?: ScheduleHandoffPair;
  readonly stopAirportIds?: readonly string[];
  readonly preferredBaseId?: string;
  readonly loopPattern?: RouteLoopPattern;
  readonly serviceOverrides?: Readonly<Record<string, ServiceDraftOverride>>;
  readonly throughOverrides?: Readonly<Record<string, ThroughDraftOverride>>;
}

export interface SavedCorridorDraft {
  readonly corridorId: string;
  readonly stopAirportIds: readonly AirportId[];
  readonly loopPattern: RouteLoopPattern;
  readonly serviceOverrides: Readonly<Record<string, ServiceDraftOverride>>;
  readonly throughOverrides: Readonly<Record<string, ThroughDraftOverride>>;
}

export interface MultiAircraftModalTarget {
  readonly stopAirportIds: readonly AirportId[];
  readonly loopPattern: RouteLoopPattern;
  readonly serviceOverrides?: Readonly<Record<string, ServiceDraftOverride>>;
  readonly throughOverrides?: Readonly<Record<string, ThroughDraftOverride>>;
  readonly initialTargetDays?: WeekdayFlags;
  readonly initialLocalHour?: number;
  readonly initialLocalMinute?: number;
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
  /** Multi-rotation waves configured on the currently edited aircraft. */
  readonly waves: readonly RotationWaveDraft[];
  readonly activeWaveId: string;
  /** Key of the aircraft whose existing schedule was last decompiled into `waves`. */
  readonly hydratedAircraftKey: string;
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
  readonly customDays: WeekdayFlags;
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

export type RoutePairModalTabId = 'overview' | 'own' | 'partners' | 'competition';

export interface RoutePairModalTarget {
  readonly pairKey: string;
  readonly airportAId: AirportId;
  readonly airportBId: AirportId;
  readonly initialTab?: RoutePairModalTabId;
}

export type FlightLineEditorStep = 1 | 2 | 3 | 4;

export interface FlightLineEditorTarget {
  readonly flightLineId: FlightLineId | null;
  readonly initialStep?: FlightLineEditorStep;
  readonly initialBaseId?: AirportId | null;
  readonly initialDestinationId?: AirportId | null;
  readonly initialStopAirportIds?: readonly AirportId[];
  readonly initialServiceId?: string | null;
}

export interface MapFeasibilityOverlayState {
  readonly enabled: boolean;
  readonly referenceBaseId: AirportId | null;
  readonly aircraftTypeId: AircraftTypeId | null;
  readonly payloadMode: FeasibilityPayloadMode;
  readonly cabinConfig: AircraftCabinConfig | null;
  readonly focusNonce: number;
}

export interface OpenMapFeasibilityOverlayInput {
  readonly referenceBaseId: AirportId;
  readonly aircraftTypeId: AircraftTypeId;
  readonly payloadMode?: FeasibilityPayloadMode;
  readonly cabinConfig?: AircraftCabinConfig | null;
  readonly focusMap?: boolean;
}

export interface AppUiState {
  readonly mainMenuView: MainMenuSubView;
  readonly activeScreen: AppScreenId;
  readonly activeWorldId: WorldId | null;
  readonly isSwitchingWorld: boolean;
  readonly selectedAirportId: AirportId | null;
  readonly selectedAircraftId: AircraftId | null;
  readonly selectedScheduleTailKey: string | null;
  readonly mapProjection: MapProjectionMode;
  readonly mapLabelMode: MapLabelMode;
  readonly mapRouteFilter: MapRouteFilter;
  readonly mapLayerPrefs: MapRouteLayerPreferences;
  readonly mapFeasibilityOverlay: MapFeasibilityOverlayState;
  readonly airportModalAirportId: AirportId | null;
  readonly routePairModalTarget: RoutePairModalTarget | null;
  readonly flightLineEditorTarget: FlightLineEditorTarget | null;
  readonly flightLineEditorOpenNonce: number;
  readonly flightLineEditorDirty: boolean;
  readonly pendingScheduleHandoff: ScheduleHandoffIntent | null;
  readonly corridorDraftsByWorldId: Readonly<Record<string, readonly SavedCorridorDraft[]>>;
  readonly hoveredRoutePairKey: string | null;
  readonly theme: UiThemeId;
  readonly accentPreset: AccentPresetId;
  readonly customAccentHex: string;
  readonly density: UiDensityMode;
  readonly timeFormat: TimeDisplayFormat;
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
  setSelectedScheduleTailKey: (tailKey: string | null) => void;
  openTailSchedule: (tailKey?: string | null) => void;
  setMapProjection: (projection: MapProjectionMode) => void;
  setMapLabelMode: (mode: MapLabelMode) => void;
  setMapRouteFilter: (filter: MapRouteFilter) => void;
  setMapLayerPrefs: (patch: Partial<MapRouteLayerPreferences>) => void;
  toggleHighlightedRival: (airlineId: AirlineId) => void;
  resetMapLayerPrefs: () => void;
  openMapFeasibilityOverlay: (input: OpenMapFeasibilityOverlayInput) => void;
  patchMapFeasibilityOverlay: (patch: Partial<Omit<MapFeasibilityOverlayState, 'focusNonce'>>) => void;
  closeMapFeasibilityOverlay: () => void;
  openAirportModal: (airportId: AirportId) => void;
  closeAirportModal: () => void;
  openRoutePairModal: (
    airportAId: AirportId,
    airportBId: AirportId,
    options?: { readonly initialTab?: RoutePairModalTabId },
  ) => void;
  closeRoutePairModal: () => void;
  openFlightLineEditor: (target?: Partial<FlightLineEditorTarget>) => void;
  closeFlightLineEditor: () => void;
  setFlightLineEditorDirty: (dirty: boolean) => void;
  openScheduleWithIntent: (input: Omit<ScheduleHandoffIntent, 'handoffNonce'>) => void;
  consumeScheduleHandoff: (handoffNonce: number) => void;
  upsertWorldCorridorDraft: (worldId: WorldId, draft: SavedCorridorDraft) => void;
  setHoveredRoutePairKey: (pairKey: string | null) => void;
  setTheme: (theme: UiThemeId) => void;
  setAccentPreset: (preset: AccentPresetId) => void;
  setCustomAccentHex: (hex: string) => void;
  setDensity: (density: UiDensityMode) => void;
  setTimeFormat: (timeFormat: TimeDisplayFormat) => void;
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

export const ALL_WEEKDAYS_ACTIVE: WeekdayFlags = [
  true,
  true,
  true,
  true,
  true,
  true,
  true,
];

export function createDefaultWaveDraft(
  waveId = 'wave-1',
  stopAirportIds: readonly string[] = [],
  defaultDwellMinutes = 45,
): RotationWaveDraft {
  return {
    waveId,
    structureMode: 'chain',
    loopPattern: 'out_and_back',
    stopAirportIds: [...stopAirportIds],
    customLegs: [],
    legDwells: [defaultDwellMinutes, defaultDwellMinutes],
    lockMode: 'departure',
    referenceTimezone: 'origin_local',
    lockedLocalHour: 8,
    lockedLocalMinute: 0,
    operatingDays: ALL_WEEKDAYS_ACTIVE,
    cascadeDwellChanges: true,
  };
}

const DEFAULT_ROUTE_DRAFT: RouteEditorDraftState = {
  assignmentMode: 'existing',
  aircraftId: '',
  buyTypeId: '',
  buyBatchRef: 'new-ac-1',
  buyCabinConfig: null,
  bundleEstablishBase: false,
  plannedBaseOverrideId: null,
  waves: [createDefaultWaveDraft('wave-1')],
  activeWaveId: 'wave-1',
  hydratedAircraftKey: '',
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
  customDays: ALL_WEEKDAYS_ACTIVE,
  dwellMinutes: 45,
  effectiveFromMinute: '',
};

const DEFAULT_MAP_FEASIBILITY_OVERLAY: MapFeasibilityOverlayState = {
  enabled: false,
  referenceBaseId: null,
  aircraftTypeId: null,
  payloadMode: 'full_cabin',
  cabinConfig: null,
  focusNonce: 0,
};

const DEFAULT_AIRPORT_MARKET_FILTERS: AirportMarketFilterState = {
  search: '',
  regionFilter: 'ALL',
  sortBy: 'catchment',
  sortDir: 'desc',
  referenceBaseId: '',
};

let mapPickSessionSeq = 1;
let scheduleHandoffNonceSeq = 1;
const MAX_RECENT_AIRPORTS = 10;

function derivePatternFromOperatingDays(days: WeekdayFlags): DayPatternKind {
  if (days.every(Boolean)) return 'daily';
  if (
    days[0] &&
    days[1] &&
    days[2] &&
    days[3] &&
    days[4] &&
    !days[5] &&
    !days[6]
  ) {
    return 'weekday';
  }
  return 'custom';
}

function resolveOperatingDaysFromLegacyPatch(
  prevWave: RotationWaveDraft,
  patch: Partial<RouteEditorDraftState>,
): WeekdayFlags {
  if (patch.customDays !== undefined) {
    return patch.customDays;
  }
  if (patch.dayPattern === 'daily') {
    return ALL_WEEKDAYS_ACTIVE;
  }
  if (patch.dayPattern === 'weekday') {
    return [true, true, true, true, true, false, false];
  }
  return prevWave.operatingDays;
}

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
  selectedScheduleTailKey: null,
  mapProjection: readPersistedMapProjection(),
  mapLabelMode: readPersistedMapLabelMode(),
  mapRouteFilter: 'all',
  mapLayerPrefs: readPersistedMapLayerPrefs(),
  mapFeasibilityOverlay: DEFAULT_MAP_FEASIBILITY_OVERLAY,
  airportModalAirportId: null,
  routePairModalTarget: null,
  flightLineEditorTarget: null,
  flightLineEditorOpenNonce: 0,
  flightLineEditorDirty: false,
  pendingScheduleHandoff: null,
  corridorDraftsByWorldId: {},
  hoveredRoutePairKey: null,
  theme: readPersistedTheme(),
  accentPreset: readPersistedAccentPreset(),
  customAccentHex: readPersistedCustomAccentHex(),
  density: readPersistedDensity(),
  timeFormat: readPersistedTimeFormat(),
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
      flightLineEditorTarget: null,
      flightLineEditorDirty: false,
      selectedScheduleTailKey: null,
      pendingScheduleHandoff: null,
      hoveredRoutePairKey: null,
      mapFeasibilityOverlay: DEFAULT_MAP_FEASIBILITY_OVERLAY,
      lastError: null,
      staleNoticeVersion: null,
      routeEditorDirty: false,
      routeEditorDraft: DEFAULT_ROUTE_DRAFT,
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
      flightLineEditorTarget: null,
      flightLineEditorDirty: false,
      selectedScheduleTailKey: null,
      pendingScheduleHandoff: null,
      corridorDraftsByWorldId: {},
      hoveredRoutePairKey: null,
      mapFeasibilityOverlay: DEFAULT_MAP_FEASIBILITY_OVERLAY,
      lastError: null,
      staleNoticeVersion: null,
      routeEditorDirty: false,
      routeEditorDraft: DEFAULT_ROUTE_DRAFT,
    });
  },
  setSelectedAirportId: (selectedAirportId) => {
    set({ selectedAirportId });
  },
  setSelectedAircraftId: (selectedAircraftId) => {
    set({ selectedAircraftId });
  },
  setSelectedScheduleTailKey: (selectedScheduleTailKey) => {
    set({ selectedScheduleTailKey });
  },
  openTailSchedule: (tailKey) => {
    set({
      activeScreen: 'schedule',
      airportModalAirportId: null,
      routePairModalTarget: null,
      flightLineEditorTarget: null,
      flightLineEditorDirty: false,
      ...(tailKey !== undefined ? { selectedScheduleTailKey: tailKey } : {}),
    });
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
  openMapFeasibilityOverlay: (input) => {
    set((state) => ({
      activeScreen: 'map',
      airportModalAirportId: null,
      routePairModalTarget: null,
      flightLineEditorTarget: null,
      flightLineEditorDirty: false,
      mapFeasibilityOverlay: {
        enabled: true,
        referenceBaseId: input.referenceBaseId,
        aircraftTypeId: input.aircraftTypeId,
        payloadMode: input.payloadMode ?? state.mapFeasibilityOverlay.payloadMode,
        cabinConfig: input.cabinConfig ?? null,
        focusNonce:
          input.focusMap === false
            ? state.mapFeasibilityOverlay.focusNonce
            : state.mapFeasibilityOverlay.focusNonce + 1,
      },
    }));
  },
  patchMapFeasibilityOverlay: (patch) => {
    set((state) => ({
      mapFeasibilityOverlay: {
        ...state.mapFeasibilityOverlay,
        ...patch,
      },
    }));
  },
  closeMapFeasibilityOverlay: () => {
    set((state) => ({
      mapFeasibilityOverlay: {
        ...state.mapFeasibilityOverlay,
        enabled: false,
      },
    }));
  },
  openAirportModal: (airportId) => {
    set({
      selectedAirportId: airportId,
      airportModalAirportId: airportId,
      routePairModalTarget: null,
      flightLineEditorTarget: null,
      flightLineEditorDirty: false,
    });
  },
  closeAirportModal: () => {
    set({ airportModalAirportId: null });
  },
  openRoutePairModal: (airportAId, airportBId, options) => {
    if (airportAId === airportBId) return;
    const [normA, normB] = normalizeGeographicPair(airportAId, airportBId);
    set({
      airportModalAirportId: null,
      flightLineEditorTarget: null,
      flightLineEditorDirty: false,
      hoveredRoutePairKey: null,
      routePairModalTarget: {
        pairKey: buildGeographicPairKey(normA, normB),
        airportAId: normA,
        airportBId: normB,
        ...(options?.initialTab ? { initialTab: options.initialTab } : {}),
      },
    });
  },
  closeRoutePairModal: () => {
    set({ routePairModalTarget: null });
  },
  openFlightLineEditor: (target) => {
    set((state) => ({
      airportModalAirportId: null,
      routePairModalTarget: null,
      flightLineEditorDirty: false,
      flightLineEditorOpenNonce: state.flightLineEditorOpenNonce + 1,
      flightLineEditorTarget: {
        flightLineId: target?.flightLineId ?? null,
        ...(target?.initialStep !== undefined ? { initialStep: target.initialStep } : {}),
        ...(target?.initialBaseId !== undefined ? { initialBaseId: target.initialBaseId } : {}),
        ...(target?.initialDestinationId !== undefined
          ? { initialDestinationId: target.initialDestinationId }
          : {}),
        ...(target?.initialStopAirportIds !== undefined
          ? { initialStopAirportIds: target.initialStopAirportIds }
          : {}),
        ...(target?.initialServiceId !== undefined
          ? { initialServiceId: target.initialServiceId }
          : {}),
      },
    }));
  },
  closeFlightLineEditor: () => {
    set({ flightLineEditorTarget: null, flightLineEditorDirty: false });
  },
  setFlightLineEditorDirty: (flightLineEditorDirty) => {
    set({ flightLineEditorDirty });
  },
  openScheduleWithIntent: (input) => {
    const nonce = scheduleHandoffNonceSeq++;
    set((state) => ({
      activeScreen: 'schedule',
      airportModalAirportId: null,
      routePairModalTarget: null,
      flightLineEditorTarget: null,
      flightLineEditorDirty: false,
      ...(input.aircraftId ? { selectedScheduleTailKey: input.aircraftId } : {}),
      pendingScheduleHandoff: {
        ...input,
        handoffNonce: nonce,
      },
      routeEditorDraft: {
        ...state.routeEditorDraft,
        ...(input.serviceOverrides !== undefined
          ? {
              serviceOverrides: {
                ...state.routeEditorDraft.serviceOverrides,
                ...input.serviceOverrides,
              },
            }
          : {}),
        ...(input.throughOverrides !== undefined
          ? {
              throughOverrides: {
                ...state.routeEditorDraft.throughOverrides,
                ...input.throughOverrides,
              },
            }
          : {}),
      },
    }));
  },
  consumeScheduleHandoff: (handoffNonce) => {
    set((state) =>
      state.pendingScheduleHandoff?.handoffNonce === handoffNonce
        ? { pendingScheduleHandoff: null }
        : state,
    );
  },
  upsertWorldCorridorDraft: (worldId, draft) => {
    set((state) => {
      const prev = state.corridorDraftsByWorldId[worldId] ?? [];
      const filtered = prev.filter((item) => item.corridorId !== draft.corridorId);
      return {
        corridorDraftsByWorldId: {
          ...state.corridorDraftsByWorldId,
          [worldId]: [...filtered, draft],
        },
      };
    });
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
  setTimeFormat: (timeFormat) => {
    safeWriteStorage(TIME_FORMAT_STORAGE_KEY, timeFormat);
    set({ timeFormat });
  },
  resetAppearancePreferences: () => {
    safeWriteStorage(THEME_STORAGE_KEY, DEFAULT_THEME_ID);
    safeWriteStorage(ACCENT_PRESET_STORAGE_KEY, DEFAULT_ACCENT_PRESET);
    safeWriteStorage(CUSTOM_ACCENT_STORAGE_KEY, DEFAULT_CUSTOM_ACCENT_HEX);
    safeWriteStorage(DENSITY_STORAGE_KEY, DEFAULT_DENSITY_MODE);
    safeWriteStorage(TIME_FORMAT_STORAGE_KEY, '24h');
    set({
      theme: DEFAULT_THEME_ID,
      accentPreset: DEFAULT_ACCENT_PRESET,
      customAccentHex: DEFAULT_CUSTOM_ACCENT_HEX,
      density: DEFAULT_DENSITY_MODE,
      timeFormat: '24h',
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
    set((state) => {
      const prev = state.routeEditorDraft;
      let nextWaves = patch.waves ?? prev.waves;
      const nextActiveWaveId =
        patch.activeWaveId ??
        (nextWaves.some((w) => w.waveId === prev.activeWaveId)
          ? prev.activeWaveId
          : (nextWaves[0]?.waveId ?? 'wave-1'));

      if (patch.waves === undefined) {
        const hasLegacyWaveField =
          patch.structureMode !== undefined ||
          patch.loopPattern !== undefined ||
          patch.stopAirportIds !== undefined ||
          patch.customLegs !== undefined ||
          patch.lockMode !== undefined ||
          patch.lockedLocalHour !== undefined ||
          patch.lockedLocalMinute !== undefined ||
          patch.dayPattern !== undefined ||
          patch.customDays !== undefined ||
          patch.dwellMinutes !== undefined;

        if (hasLegacyWaveField) {
          const baseList =
            nextWaves.length > 0 ? [...nextWaves] : [createDefaultWaveDraft(nextActiveWaveId)];
          nextWaves = baseList.map((w) => {
            if (w.waveId !== nextActiveWaveId) return w;
            const operatingDays = resolveOperatingDaysFromLegacyPatch(w, patch);
            const requestedDwell = patch.dwellMinutes;
            const nextLegDwells =
              requestedDwell !== undefined
                ? w.legDwells.map(() => requestedDwell)
                : w.legDwells;
            return {
              ...w,
              ...(patch.structureMode !== undefined ? { structureMode: patch.structureMode } : {}),
              ...(patch.loopPattern !== undefined ? { loopPattern: patch.loopPattern } : {}),
              ...(patch.stopAirportIds !== undefined
                ? { stopAirportIds: patch.stopAirportIds }
                : {}),
              ...(patch.customLegs !== undefined ? { customLegs: patch.customLegs } : {}),
              ...(patch.lockMode !== undefined ? { lockMode: patch.lockMode } : {}),
              ...(patch.lockedLocalHour !== undefined
                ? { lockedLocalHour: patch.lockedLocalHour }
                : {}),
              ...(patch.lockedLocalMinute !== undefined
                ? { lockedLocalMinute: patch.lockedLocalMinute }
                : {}),
              operatingDays,
              legDwells: nextLegDwells,
            };
          });
        }
      }

      const activeWave =
        nextWaves.find((w) => w.waveId === nextActiveWaveId) ?? nextWaves[0];
      const mirroredLegacy: Partial<RouteEditorDraftState> = activeWave
        ? {
            structureMode: activeWave.structureMode,
            loopPattern: activeWave.loopPattern,
            stopAirportIds: activeWave.stopAirportIds,
            customLegs: activeWave.customLegs,
            lockMode: activeWave.lockMode,
            lockedLocalHour: activeWave.lockedLocalHour,
            lockedLocalMinute: activeWave.lockedLocalMinute,
            dayPattern: derivePatternFromOperatingDays(activeWave.operatingDays),
            customDays: activeWave.operatingDays,
            dwellMinutes: activeWave.legDwells[0] ?? prev.dwellMinutes,
          }
        : {};

      return {
        routeEditorDraft: {
          ...prev,
          ...patch,
          ...mirroredLegacy,
          waves: nextWaves,
          activeWaveId: nextActiveWaveId,
        },
        routeEditorDirty: true,
      };
    });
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
    const initialWave = createDefaultWaveDraft('wave-1', [homeAirportId]);
    set((state) => {
      const nextCorridors: Record<string, readonly SavedCorridorDraft[]> = {};
      for (const [k, v] of Object.entries(state.corridorDraftsByWorldId)) {
        if (k !== worldId) {
          nextCorridors[k] = v;
        }
      }
      return {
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
        flightLineEditorTarget: null,
        flightLineEditorDirty: false,
        selectedScheduleTailKey: null,
        pendingScheduleHandoff: null,
        corridorDraftsByWorldId: nextCorridors,
        hoveredRoutePairKey: null,
        recentAirportIds: appendRecentAirports(state.recentAirportIds, [homeAirportId]),
        mapFeasibilityOverlay: DEFAULT_MAP_FEASIBILITY_OVERLAY,
        lastError: null,
        staleNoticeVersion: null,
        routeEditorDirty: false,
        airportMarketFilters: {
          ...DEFAULT_AIRPORT_MARKET_FILTERS,
          referenceBaseId: homeAirportId,
        },
        routeEditorDraft: {
          ...DEFAULT_ROUTE_DRAFT,
          waves: [initialWave],
          activeWaveId: initialWave.waveId,
          hydratedAircraftKey: '',
          stopAirportIds: [homeAirportId],
        },
      };
    });
  },
  resetForLoadedWorld: (worldId, homeAirportId) => {
    const initialWave = createDefaultWaveDraft('wave-1', [homeAirportId]);
    set((state) => {
      const nextCorridors: Record<string, readonly SavedCorridorDraft[]> = {};
      for (const [k, v] of Object.entries(state.corridorDraftsByWorldId)) {
        if (k !== worldId) {
          nextCorridors[k] = v;
        }
      }
      return {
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
        flightLineEditorTarget: null,
        flightLineEditorDirty: false,
        selectedScheduleTailKey: null,
        pendingScheduleHandoff: null,
        corridorDraftsByWorldId: nextCorridors,
        hoveredRoutePairKey: null,
        recentAirportIds: appendRecentAirports(state.recentAirportIds, [homeAirportId]),
        mapFeasibilityOverlay: DEFAULT_MAP_FEASIBILITY_OVERLAY,
        lastError: null,
        staleNoticeVersion: null,
        routeEditorDirty: false,
        airportMarketFilters: {
          ...DEFAULT_AIRPORT_MARKET_FILTERS,
          referenceBaseId: homeAirportId,
        },
        routeEditorDraft: {
          ...DEFAULT_ROUTE_DRAFT,
          waves: [initialWave],
          activeWaveId: initialWave.waveId,
          hydratedAircraftKey: '',
          stopAirportIds: [homeAirportId],
        },
      };
    });
  },
}));
