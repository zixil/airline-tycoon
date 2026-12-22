import type {
  AircraftId,
  RealtimeFlightOccurrenceView,
  RealtimePlayerHudMetrics,
  RealtimeSpeedMultiplier,
  RealtimeStreamAlert,
  RealtimeStreamClockEvent,
  RealtimeStreamMutationEvent,
  RealtimeStreamSnapshotEvent,
  RealtimeStreamTickEvent,
  RealtimeTailStateView,
  SetWorldClockResponse,
  WorldId,
} from '@airline-tycoon/shared';
import { create } from 'zustand';

/** Maximum client-side extrapolation window ahead of the latest 100 ms SSE anchor (`250 ms`). */
export const MAX_REALTIME_EXTRAPOLATION_SECONDS = 0.25;
/** `1×` real-time speed advances `15` simulation minutes per wall-clock second (`ADR 0015 §2.1`). */
export const SIM_MINUTES_PER_REAL_SECOND_AT_1X = 15;

export interface RealtimeAnchorSnapshot {
  readonly anchorSimMinute: number;
  readonly anchorPerfMs: number;
  readonly paused: boolean;
  readonly speed: RealtimeSpeedMultiplier;
}

/**
 * Pure monotonic `displaySimMinute` evaluator (`ADR 0015 §2.3` / `UI_DESIGN_v0.2.2 §2.6`):
 * - While `paused`, returns the exact integer `anchorSimMinute`.
 * - While `!paused`, extrapolates linearly from `(anchorSimMinute, anchorPerfMs)` at
 *   `speed * 15` sim-min/s, clamped to a `250 ms` ceiling so network jitter never overshoots
 *   authoritative landings, and monotonically clamped against `previousDisplaySimMinute`
 *   (unless an explicit save/load rewind jumped backward by `> 15` sim-minutes).
 */
export function computeInterpolatedSimMinute(
  anchor: RealtimeAnchorSnapshot,
  nowPerfMs: number,
  previousDisplaySimMinute?: number,
): number {
  if (anchor.paused) {
    return anchor.anchorSimMinute;
  }
  const elapsedSec = Math.max(
    0,
    Math.min(MAX_REALTIME_EXTRAPOLATION_SECONDS, (nowPerfMs - anchor.anchorPerfMs) / 1000),
  );
  const candidate =
    anchor.anchorSimMinute + elapsedSec * anchor.speed * SIM_MINUTES_PER_REAL_SECOND_AT_1X;

  if (previousDisplaySimMinute === undefined || !Number.isFinite(previousDisplaySimMinute)) {
    return candidate;
  }

  // Allow explicit backward jumps on save-load rewind (`anchor` substantially behind `previous`).
  const maxExpectedLead =
    anchor.speed * SIM_MINUTES_PER_REAL_SECOND_AT_1X * MAX_REALTIME_EXTRAPOLATION_SECONDS + 5;
  if (anchor.anchorSimMinute + maxExpectedLead < previousDisplaySimMinute) {
    return candidate;
  }

  return Math.max(previousDisplaySimMinute, candidate);
}

export interface RealtimeStoreState {
  readonly worldId: WorldId | null;
  readonly connected: boolean;
  readonly stateVersion: number;
  readonly anchorSimMinute: number;
  readonly anchorPerfMs: number;
  readonly paused: boolean;
  readonly speed: RealtimeSpeedMultiplier;
  readonly lastActiveSpeed: RealtimeSpeedMultiplier;
  readonly playerHud: RealtimePlayerHudMetrics | null;
  readonly tailStates: readonly RealtimeTailStateView[];
  readonly tailStateById: ReadonlyMap<AircraftId, RealtimeTailStateView>;
  readonly pendingTransitions: readonly RealtimeTailStateView[];
  readonly activeFlights: readonly RealtimeFlightOccurrenceView[];
  readonly ownInFlightByTailId: ReadonlyMap<AircraftId, RealtimeFlightOccurrenceView>;
  readonly alerts: readonly RealtimeStreamAlert[];

  readonly initializeWorld: (params: {
    readonly worldId: WorldId;
    readonly stateVersion: number;
    readonly simMinute: number;
    readonly paused?: boolean;
    readonly speed?: RealtimeSpeedMultiplier;
    readonly nowPerfMs?: number;
  }) => void;
  readonly clearWorld: () => void;
  readonly setConnected: (connected: boolean) => void;
  readonly applySnapshotEvent: (
    event: RealtimeStreamSnapshotEvent,
    nowPerfMs?: number,
  ) => void;
  readonly applyTickEvent: (event: RealtimeStreamTickEvent, nowPerfMs?: number) => void;
  readonly applyClockEvent: (event: RealtimeStreamClockEvent, nowPerfMs?: number) => void;
  readonly applyMutationEvent: (
    event: RealtimeStreamMutationEvent,
    nowPerfMs?: number,
  ) => void;
  readonly applyClockResponse: (res: SetWorldClockResponse, nowPerfMs?: number) => void;
}

const EMPTY_TAIL_MAP: ReadonlyMap<AircraftId, RealtimeTailStateView> = new Map();
const EMPTY_OWN_FLIGHT_MAP: ReadonlyMap<AircraftId, RealtimeFlightOccurrenceView> = new Map();
const EMPTY_TAILS: readonly RealtimeTailStateView[] = [];
const EMPTY_FLIGHTS: readonly RealtimeFlightOccurrenceView[] = [];
const EMPTY_ALERTS: readonly RealtimeStreamAlert[] = [];

function arePlayerHudEqual(
  a: RealtimePlayerHudMetrics | null,
  b: RealtimePlayerHudMetrics | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.cashCents === b.cashCents &&
    a.equityCents === b.equityCents &&
    a.rolling7dProfitCents === b.rolling7dProfitCents &&
    a.fleetCount === b.fleetCount &&
    a.activeServiceCount === b.activeServiceCount &&
    a.pendingTransitionCount === b.pendingTransitionCount &&
    a.pausedForBankruptcy === b.pausedForBankruptcy
  );
}

function areTailStatesEqual(
  prev: readonly RealtimeTailStateView[],
  next: readonly RealtimeTailStateView[],
): boolean {
  if (prev === next) return true;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i];
    const b = next[i];
    if (!a || !b) return false;
    if (
      a.aircraftId !== b.aircraftId ||
      a.typeId !== b.typeId ||
      a.maintenanceBaseId !== b.maintenanceBaseId ||
      a.currentAirportId !== b.currentAirportId ||
      a.groundOccupancyUntilMinute !== b.groundOccupancyUntilMinute ||
      a.operationalState !== b.operationalState ||
      a.inFlightOccurrenceId !== b.inFlightOccurrenceId
    ) {
      return false;
    }
    const apt = a.pendingTransition ?? null;
    const bpt = b.pendingTransition ?? null;
    if (apt !== bpt) {
      if (!apt || !bpt) return false;
      if (JSON.stringify(apt) !== JSON.stringify(bpt)) {
        return false;
      }
    }
  }
  return true;
}

function indexOwnInFlightByTailId(
  activeFlights: readonly RealtimeFlightOccurrenceView[],
  prevMap: ReadonlyMap<AircraftId, RealtimeFlightOccurrenceView>,
): ReadonlyMap<AircraftId, RealtimeFlightOccurrenceView> {
  const nextMap = new Map<AircraftId, RealtimeFlightOccurrenceView>();
  for (const fl of activeFlights) {
    if (fl.aircraftId && (fl.status === undefined || fl.status === 'airborne')) {
      nextMap.set(fl.aircraftId, fl);
    }
  }
  if (nextMap.size === prevMap.size) {
    let identical = true;
    for (const [id, fl] of nextMap) {
      const prev = prevMap.get(id);
      if (
        !prev ||
        prev.occurrenceId !== fl.occurrenceId ||
        prev.departureMinute !== fl.departureMinute ||
        prev.arrivalMinute !== fl.arrivalMinute ||
        (prev.isFerry ?? false) !== (fl.isFerry ?? false)
      ) {
        identical = false;
        break;
      }
    }
    if (identical) return prevMap;
  }
  return nextMap;
}

function indexTailStates(tailStates: readonly RealtimeTailStateView[]): {
  readonly tailStateById: ReadonlyMap<AircraftId, RealtimeTailStateView>;
  readonly pendingTransitions: readonly RealtimeTailStateView[];
} {
  const byId = new Map<AircraftId, RealtimeTailStateView>();
  const pending: RealtimeTailStateView[] = [];
  for (const t of tailStates) {
    byId.set(t.aircraftId, t);
    if (t.pendingTransition != null) {
      pending.push(t);
    }
  }
  return { tailStateById: byId, pendingTransitions: pending };
}

function readNowPerfMs(explicit?: number): number {
  if (explicit !== undefined) return explicit;
  return typeof performance !== 'undefined' ? performance.now() : 0;
}

export const useRealtimeStore = create<RealtimeStoreState>((set) => ({
  worldId: null,
  connected: false,
  stateVersion: 0,
  anchorSimMinute: 0,
  anchorPerfMs: 0,
  paused: true,
  speed: 1,
  lastActiveSpeed: 1,
  playerHud: null,
  tailStates: EMPTY_TAILS,
  tailStateById: EMPTY_TAIL_MAP,
  pendingTransitions: EMPTY_TAILS,
  activeFlights: EMPTY_FLIGHTS,
  ownInFlightByTailId: EMPTY_OWN_FLIGHT_MAP,
  alerts: EMPTY_ALERTS,

  initializeWorld: ({ worldId, stateVersion, simMinute, paused, speed, nowPerfMs }) => {
    set((prev) => {
      if (prev.worldId === worldId) {
        return prev;
      }
      const resolvedSpeed = speed ?? 1;
      return {
        worldId,
        connected: false,
        stateVersion,
        anchorSimMinute: simMinute,
        anchorPerfMs: readNowPerfMs(nowPerfMs),
        paused: paused ?? true,
        speed: resolvedSpeed,
        lastActiveSpeed: resolvedSpeed,
        playerHud: null,
        tailStates: EMPTY_TAILS,
        tailStateById: EMPTY_TAIL_MAP,
        pendingTransitions: EMPTY_TAILS,
        activeFlights: EMPTY_FLIGHTS,
        ownInFlightByTailId: EMPTY_OWN_FLIGHT_MAP,
        alerts: EMPTY_ALERTS,
      };
    });
  },

  clearWorld: () => {
    set({
      worldId: null,
      connected: false,
      stateVersion: 0,
      anchorSimMinute: 0,
      anchorPerfMs: 0,
      paused: true,
      speed: 1,
      lastActiveSpeed: 1,
      playerHud: null,
      tailStates: EMPTY_TAILS,
      tailStateById: EMPTY_TAIL_MAP,
      pendingTransitions: EMPTY_TAILS,
      activeFlights: EMPTY_FLIGHTS,
      ownInFlightByTailId: EMPTY_OWN_FLIGHT_MAP,
      alerts: EMPTY_ALERTS,
    });
  },

  setConnected: (connected) => {
    set((prev) => (prev.connected === connected ? prev : { connected }));
  },

  applySnapshotEvent: (event, nowPerfMs) => {
    const indexed = indexTailStates(event.tailStates);
    set((prev) => ({
      worldId: event.worldId,
      connected: true,
      stateVersion: event.stateVersion,
      anchorSimMinute: event.simMinute,
      anchorPerfMs: readNowPerfMs(nowPerfMs),
      paused: event.paused,
      speed: event.speed,
      lastActiveSpeed: !event.paused
        ? event.speed
        : prev.worldId === event.worldId
          ? prev.lastActiveSpeed
          : event.speed,
      playerHud: event.playerHud,
      tailStates: event.tailStates,
      tailStateById: indexed.tailStateById,
      pendingTransitions: indexed.pendingTransitions,
      activeFlights: event.activeFlights,
      ownInFlightByTailId: indexOwnInFlightByTailId(event.activeFlights, prev.ownInFlightByTailId),
      alerts: EMPTY_ALERTS,
    }));
  },

  applyTickEvent: (event, nowPerfMs) => {
    set((prev) => {
      if (prev.worldId !== null && prev.worldId !== event.worldId) {
        return prev;
      }
      if (prev.worldId === event.worldId && event.stateVersion < prev.stateVersion) {
        return prev;
      }
      const sameTails = areTailStatesEqual(prev.tailStates, event.tailStates);
      const indexed = sameTails ? null : indexTailStates(event.tailStates);
      const nextHud = arePlayerHudEqual(prev.playerHud, event.playerHud)
        ? prev.playerHud
        : event.playerHud;
      return {
        worldId: event.worldId,
        connected: true,
        stateVersion: event.stateVersion,
        anchorSimMinute: event.simMinute,
        anchorPerfMs: readNowPerfMs(nowPerfMs),
        paused: event.paused,
        speed: event.speed,
        lastActiveSpeed: !event.paused ? event.speed : prev.lastActiveSpeed,
        playerHud: nextHud,
        tailStates: sameTails ? prev.tailStates : event.tailStates,
        tailStateById: indexed ? indexed.tailStateById : prev.tailStateById,
        pendingTransitions: indexed ? indexed.pendingTransitions : prev.pendingTransitions,
        activeFlights: event.activeFlights,
        ownInFlightByTailId: indexOwnInFlightByTailId(event.activeFlights, prev.ownInFlightByTailId),
        alerts: event.alerts.length > 0 ? event.alerts : prev.alerts,
      };
    });
  },

  applyClockEvent: (event, nowPerfMs) => {
    set((prev) => {
      if (prev.worldId !== null && prev.worldId !== event.worldId) {
        return prev;
      }
      return {
        worldId: event.worldId,
        connected: true,
        stateVersion: Math.max(prev.stateVersion, event.stateVersion),
        anchorSimMinute: event.simMinute,
        anchorPerfMs: readNowPerfMs(nowPerfMs),
        paused: event.paused,
        speed: event.speed,
        lastActiveSpeed: event.speed,
        playerHud: event.playerHud,
      };
    });
  },

  applyMutationEvent: (event, nowPerfMs) => {
    set((prev) => {
      if (prev.worldId !== null && prev.worldId !== event.worldId) {
        return prev;
      }
      const indexed = indexTailStates(event.tailStates);
      return {
        worldId: event.worldId,
        connected: true,
        stateVersion: Math.max(prev.stateVersion, event.stateVersion),
        anchorSimMinute: event.simMinute,
        anchorPerfMs: readNowPerfMs(nowPerfMs),
        paused: event.paused,
        speed: event.speed,
        lastActiveSpeed: !event.paused ? event.speed : prev.lastActiveSpeed,
        playerHud: event.playerHud,
        tailStates: event.tailStates,
        tailStateById: indexed.tailStateById,
        pendingTransitions: indexed.pendingTransitions,
        activeFlights: event.activeFlights,
        ownInFlightByTailId: indexOwnInFlightByTailId(event.activeFlights, prev.ownInFlightByTailId),
      };
    });
  },

  applyClockResponse: (res, nowPerfMs) => {
    set((prev) => {
      if (prev.worldId !== null && prev.worldId !== res.worldId) {
        return prev;
      }
      return {
        worldId: res.worldId,
        stateVersion: Math.max(prev.stateVersion, res.stateVersion),
        anchorSimMinute: res.simMinute,
        anchorPerfMs: readNowPerfMs(nowPerfMs),
        paused: res.paused,
        speed: res.speed,
        lastActiveSpeed: res.speed,
      };
    });
  },
}));
