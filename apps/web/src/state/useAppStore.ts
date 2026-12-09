import type {
  AircraftId,
  AirportId,
  ApiErrorEnvelope,
  Difficulty,
  JobId,
  WorldId,
} from '@airline-tycoon/shared';
import { create } from 'zustand';
import type { MapProjectionMode } from '../map/types.js';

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

export interface SetupDraftState {
  readonly seed: string;
  readonly name: string;
  readonly airlineName: string;
  readonly homeAirportId: string;
  readonly difficulty: Difficulty;
  readonly maxPartnersPerAirline: number;
}

export interface RouteEditorDraftState {
  readonly assignmentMode: 'existing' | 'buy_and_schedule';
  readonly aircraftId: string;
  readonly buyTypeId: string;
  readonly buyBatchRef: string;
  readonly outboundServiceId: string;
  readonly returnServiceId: string;
  readonly originId: string;
  readonly destinationId: string;
  readonly fareDollars: string;
  readonly lockMode: TimeLockMode;
  readonly lockedLocalHour: number;
  readonly lockedLocalMinute: number;
  readonly dayPattern: DayPatternKind;
  readonly customDays: readonly [boolean, boolean, boolean, boolean, boolean, boolean, boolean];
  readonly dwellMinutes: number;
  readonly effectiveFromMinute: string;
  readonly throughServiceId: string;
  readonly throughLeg1Id: string;
  readonly throughLeg2Id: string;
  readonly throughFareDollars: string;
}

export interface AppUiState {
  readonly activeScreen: AppScreenId;
  readonly activeWorldId: WorldId | null;
  readonly selectedAirportId: AirportId | null;
  readonly selectedAircraftId: AircraftId | null;
  readonly mapProjection: MapProjectionMode;
  readonly mapRouteFilter: MapRouteFilter;
  readonly activeJobId: JobId | null;
  readonly lastError: ApiErrorEnvelope['error'] | null;
  readonly staleNoticeVersion: number | null;
  readonly setupDraft: SetupDraftState;
  readonly routeEditorDraft: RouteEditorDraftState;

  setActiveScreen: (screen: AppScreenId) => void;
  setActiveWorldId: (worldId: WorldId | null) => void;
  setSelectedAirportId: (airportId: AirportId | null) => void;
  setSelectedAircraftId: (aircraftId: AircraftId | null) => void;
  setMapProjection: (projection: MapProjectionMode) => void;
  setMapRouteFilter: (filter: MapRouteFilter) => void;
  setActiveJobId: (jobId: JobId | null) => void;
  setLastError: (error: ApiErrorEnvelope['error'] | null) => void;
  setStaleNoticeVersion: (version: number | null) => void;
  patchSetupDraft: (patch: Partial<SetupDraftState>) => void;
  patchRouteEditorDraft: (patch: Partial<RouteEditorDraftState>) => void;
  resetForNewWorld: (worldId: WorldId, homeAirportId: AirportId) => void;
}

const DEFAULT_SETUP_DRAFT: SetupDraftState = {
  seed: 'skyline-2026',
  name: 'Global Aviation Sandbox',
  airlineName: 'Pacific Horizon Air',
  homeAirportId: 'APT_WST',
  difficulty: 'normal',
  maxPartnersPerAirline: 3,
};

const DEFAULT_ROUTE_DRAFT: RouteEditorDraftState = {
  assignmentMode: 'existing',
  aircraftId: '',
  buyTypeId: 'AC_NB_180',
  buyBatchRef: 'new-ac-1',
  outboundServiceId: 'SVC_OUT_1',
  returnServiceId: 'SVC_RET_1',
  originId: 'APT_WST',
  destinationId: 'APT_PAC',
  fareDollars: '145',
  lockMode: 'departure',
  lockedLocalHour: 8,
  lockedLocalMinute: 0,
  dayPattern: 'daily',
  customDays: [true, true, true, true, true, true, true],
  dwellMinutes: 50,
  effectiveFromMinute: '',
  throughServiceId: 'THRU_1',
  throughLeg1Id: '',
  throughLeg2Id: '',
  throughFareDollars: '260',
};

export const useAppStore = create<AppUiState>((set) => ({
  activeScreen: 'setup',
  activeWorldId: null,
  selectedAirportId: null,
  selectedAircraftId: null,
  mapProjection: 'globe',
  mapRouteFilter: 'all',
  activeJobId: null,
  lastError: null,
  staleNoticeVersion: null,
  setupDraft: DEFAULT_SETUP_DRAFT,
  routeEditorDraft: DEFAULT_ROUTE_DRAFT,

  setActiveScreen: (activeScreen) => {
    set({ activeScreen });
  },
  setActiveWorldId: (activeWorldId) => {
    set({ activeWorldId, activeJobId: null, lastError: null, staleNoticeVersion: null });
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
    set((state) => ({ routeEditorDraft: { ...state.routeEditorDraft, ...patch } }));
  },
  resetForNewWorld: (worldId, homeAirportId) => {
    set((state) => ({
      activeWorldId: worldId,
      activeScreen: 'overview',
      selectedAirportId: homeAirportId,
      selectedAircraftId: null,
      activeJobId: null,
      lastError: null,
      staleNoticeVersion: null,
      routeEditorDraft: {
        ...state.routeEditorDraft,
        aircraftId: '',
        originId: homeAirportId,
      },
    }));
  },
}));
