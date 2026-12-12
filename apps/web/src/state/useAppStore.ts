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

const MAP_LABEL_MODE_STORAGE_KEY = 'airline-tycoon.mapLabelMode';

function isValidMapLabelMode(value: unknown): value is MapLabelMode {
  return value === 'city' || value === 'iata' || value === 'icao' || value === 'none';
}

function readPersistedMapLabelMode(): MapLabelMode {
  if (typeof window === 'undefined') {
    return 'city';
  }
  try {
    const raw = window.localStorage.getItem(MAP_LABEL_MODE_STORAGE_KEY);
    return isValidMapLabelMode(raw) ? raw : 'city';
  } catch {
    return 'city';
  }
}

function writePersistedMapLabelMode(mode: MapLabelMode): void {
  if (typeof window === 'undefined') {
    return;
  }
  try {
    window.localStorage.setItem(MAP_LABEL_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore storage quota or private-mode restrictions
  }
}

export type AppScreenId =
  | 'setup'
  | 'overview'
  | 'map'
  | 'airports'
  | 'fleet'
  | 'routes'
  | 'reports'
  | 'rivals'
  | 'settings';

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
  readonly activeScreen: AppScreenId;
  readonly activeWorldId: WorldId | null;
  readonly selectedAirportId: AirportId | null;
  readonly selectedAircraftId: AircraftId | null;
  readonly mapProjection: MapProjectionMode;
  readonly mapLabelMode: MapLabelMode;
  readonly mapRouteFilter: MapRouteFilter;
  readonly activeJobId: JobId | null;
  readonly lastError: ApiErrorEnvelope['error'] | null;
  readonly staleNoticeVersion: number | null;
  readonly setupDraft: SetupDraftState;
  readonly routeEditorDraft: RouteEditorDraftState;
  readonly routeEditorDirty: boolean;

  setActiveScreen: (screen: AppScreenId) => void;
  setActiveWorldId: (worldId: WorldId | null) => void;
  setSelectedAirportId: (airportId: AirportId | null) => void;
  setSelectedAircraftId: (aircraftId: AircraftId | null) => void;
  setMapProjection: (projection: MapProjectionMode) => void;
  setMapLabelMode: (mode: MapLabelMode) => void;
  setMapRouteFilter: (filter: MapRouteFilter) => void;
  setActiveJobId: (jobId: JobId | null) => void;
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
  stopAirportIds: ['APT_WST', 'APT_PAC'],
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
  activeScreen: 'setup',
  activeWorldId: null,
  selectedAirportId: null,
  selectedAircraftId: null,
  mapProjection: 'globe',
  mapLabelMode: readPersistedMapLabelMode(),
  mapRouteFilter: 'all',
  activeJobId: null,
  lastError: null,
  staleNoticeVersion: null,
  setupDraft: DEFAULT_SETUP_DRAFT,
  routeEditorDraft: DEFAULT_ROUTE_DRAFT,
  routeEditorDirty: false,

  setActiveScreen: (activeScreen) => {
    set({ activeScreen });
  },
  setActiveWorldId: (activeWorldId) => {
    set({
      activeWorldId,
      activeJobId: null,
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
    set({ mapProjection });
  },
  setMapLabelMode: (mapLabelMode) => {
    writePersistedMapLabelMode(mapLabelMode);
    set({ mapLabelMode });
  },
  setMapRouteFilter: (mapRouteFilter) => {
    set({ mapRouteFilter });
  },
  setActiveJobId: (activeJobId) => {
    set({ activeJobId });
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
    set((state) => {
      const nextStops = [...state.routeEditorDraft.stopAirportIds];
      if (nextStops.length < 2) {
        nextStops.splice(0, nextStops.length, homeAirportId, homeAirportId === 'APT_PAC' ? 'APT_WST' : 'APT_PAC');
      } else {
        nextStops[0] = homeAirportId;
        if (nextStops[1] === homeAirportId) {
          nextStops[1] = homeAirportId === 'APT_PAC' ? 'APT_WST' : 'APT_PAC';
        }
      }
      return {
        activeWorldId: worldId,
        activeScreen: 'overview',
        selectedAirportId: homeAirportId,
        selectedAircraftId: null,
        activeJobId: null,
        lastError: null,
        staleNoticeVersion: null,
        routeEditorDirty: false,
        routeEditorDraft: {
          ...state.routeEditorDraft,
          aircraftId: '',
          bundleEstablishBase: false,
          stopAirportIds: nextStops,
          customLegs: [],
          serviceOverrides: {},
          throughOverrides: {},
          effectiveFromMinute: '',
        },
      };
    });
  },
  resetForLoadedWorld: (worldId, homeAirportId) => {
    const secondaryAirport = homeAirportId === 'APT_PAC' ? 'APT_WST' : 'APT_PAC';
    set({
      activeWorldId: worldId,
      activeScreen: 'overview',
      selectedAirportId: homeAirportId,
      selectedAircraftId: null,
      activeJobId: null,
      lastError: null,
      staleNoticeVersion: null,
      routeEditorDirty: false,
      routeEditorDraft: {
        ...DEFAULT_ROUTE_DRAFT,
        stopAirportIds: [homeAirportId, secondaryAirport],
      },
    });
  },
}));
