import {
  RealtimeStreamClockEventSchema,
  RealtimeStreamMutationEventSchema,
  RealtimeStreamSnapshotEventSchema,
  RealtimeStreamTickEventSchema,
  resolveWorldClockMode,
  type RealtimeInvalidatedScope,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { getWorldStreamUrl } from '../api/client.js';
import { invalidateRealtimeWorldScopes, queryKeys } from '../api/queries.js';
import { useRealtimeStore } from '../state/useRealtimeStore.js';

/** Minimum interval (`ms`) between own/topology TanStack Query invalidation flushes while unpaused. */
const UNPAUSED_SCOPE_INVALIDATION_THROTTLE_MS = 1_000;
/**
 * `ADR 0017 §2.3.3 #3`: Background market-wide rival/route invalidation coalescing interval (`>= 2,500 ms`)
 * so `200`-AI `32×` worlds never storm `/routes` or `/worlds/:id` (`rivals`) while unpaused.
 */
export const UNPAUSED_RIVAL_SCOPE_INVALIDATION_THROTTLE_MS = 2_500;

export interface UseRealtimeWorldStreamOptions {
  readonly world: WorldSummaryResponse | null;
  readonly enabled?: boolean;
}

/**
 * Connects an `EventSource` stream (`GET /api/v1/worlds/:id/stream`) for active `'realtime'`
 * worlds (`ADR 0015 §3.2`), feeding `useRealtimeStore` for 60 FPS map interpolation and live
 * `GameHUD` updates while coalescing scoped TanStack Query invalidations so open modals and
 * full-screen workspaces never thrash at `16×`/`32×`.
 */
export function useRealtimeWorldStream({
  world,
  enabled = true,
}: UseRealtimeWorldStreamOptions): void {
  const qc = useQueryClient();
  const worldId = world?.worldId ?? null;
  const clockMode = world ? resolveWorldClockMode(world.settings) : 'weekly';
  const isRealtimeActive = Boolean(enabled && world && worldId && clockMode === 'realtime');

  const initialWorldMetaRef = useRef<{
    readonly stateVersion: number;
    readonly simMinute: number;
    readonly paused: boolean;
    readonly speed: 1 | 4 | 16 | 32;
  } | null>(null);

  const worldStateVersion = world?.stateVersion ?? 1;
  const worldSimMinute = world?.simMinute ?? 0;
  const worldPaused = world?.clock?.paused ?? true;
  const worldSpeed = world?.clock?.speed ?? 1;

  useEffect(() => {
    if (!world) {
      initialWorldMetaRef.current = null;
      return;
    }
    initialWorldMetaRef.current = {
      stateVersion: worldStateVersion,
      simMinute: worldSimMinute,
      paused: worldPaused,
      speed: worldSpeed,
    };
  }, [world, worldPaused, worldSimMinute, worldSpeed, worldStateVersion]);

  useEffect(() => {
    if (!isRealtimeActive || !worldId || typeof EventSource === 'undefined') {
      if (!isRealtimeActive) {
        useRealtimeStore.getState().clearWorld();
      }
      return;
    }

    const meta = initialWorldMetaRef.current;
    useRealtimeStore.getState().initializeWorld({
      worldId,
      stateVersion: meta?.stateVersion ?? 1,
      simMinute: meta?.simMinute ?? 0,
      paused: meta?.paused ?? true,
      speed: meta?.speed ?? 1,
    });

    const pendingFastScopes = new Set<RealtimeInvalidatedScope>();
    const pendingBackgroundScopes = new Set<RealtimeInvalidatedScope>();
    let fastThrottleTimer: ReturnType<typeof setTimeout> | null = null;
    let backgroundThrottleTimer: ReturnType<typeof setTimeout> | null = null;
    let lastFastFlushPerfMs = 0;
    let lastBackgroundFlushPerfMs = 0;
    let hasReceivedFirstSnapshot = false;
    let disposed = false;

    const readNow = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

    const flushFastScopes = () => {
      if (fastThrottleTimer !== null) {
        clearTimeout(fastThrottleTimer);
        fastThrottleTimer = null;
      }
      if (disposed || pendingFastScopes.size === 0) {
        pendingFastScopes.clear();
        return;
      }
      const scopes = [...pendingFastScopes];
      pendingFastScopes.clear();
      lastFastFlushPerfMs = readNow();
      invalidateRealtimeWorldScopes(qc, worldId, scopes);
    };

    const flushBackgroundScopes = () => {
      if (backgroundThrottleTimer !== null) {
        clearTimeout(backgroundThrottleTimer);
        backgroundThrottleTimer = null;
      }
      if (disposed || pendingBackgroundScopes.size === 0) {
        pendingBackgroundScopes.clear();
        return;
      }
      const scopes = [...pendingBackgroundScopes];
      pendingBackgroundScopes.clear();
      lastBackgroundFlushPerfMs = readNow();
      invalidateRealtimeWorldScopes(qc, worldId, scopes);
    };

    const flushPendingScopes = () => {
      if (fastThrottleTimer !== null) {
        clearTimeout(fastThrottleTimer);
        fastThrottleTimer = null;
      }
      if (backgroundThrottleTimer !== null) {
        clearTimeout(backgroundThrottleTimer);
        backgroundThrottleTimer = null;
      }
      if (disposed) {
        pendingFastScopes.clear();
        pendingBackgroundScopes.clear();
        return;
      }
      const combined = new Set<RealtimeInvalidatedScope>([
        ...pendingFastScopes,
        ...pendingBackgroundScopes,
      ]);
      pendingFastScopes.clear();
      pendingBackgroundScopes.clear();
      if (combined.size === 0) return;
      const now = readNow();
      lastFastFlushPerfMs = now;
      lastBackgroundFlushPerfMs = now;
      invalidateRealtimeWorldScopes(qc, worldId, [...combined]);
    };

    const scheduleScopeInvalidations = (
      scopes: readonly RealtimeInvalidatedScope[],
      immediate: boolean,
    ) => {
      for (const s of scopes) {
        if (s === 'routes' || s === 'rivals') {
          pendingBackgroundScopes.add(s);
        } else {
          pendingFastScopes.add(s);
        }
      }
      if (pendingFastScopes.size === 0 && pendingBackgroundScopes.size === 0) return;

      if (immediate) {
        flushPendingScopes();
        return;
      }

      const now = readNow();
      if (pendingFastScopes.size > 0) {
        const elapsedFast = now - lastFastFlushPerfMs;
        if (elapsedFast >= UNPAUSED_SCOPE_INVALIDATION_THROTTLE_MS && fastThrottleTimer === null) {
          flushFastScopes();
        } else if (fastThrottleTimer === null) {
          const waitMs = Math.max(
            50,
            UNPAUSED_SCOPE_INVALIDATION_THROTTLE_MS - Math.max(0, elapsedFast),
          );
          fastThrottleTimer = setTimeout(() => {
            fastThrottleTimer = null;
            flushFastScopes();
          }, waitMs);
        }
      }

      if (pendingBackgroundScopes.size > 0) {
        const elapsedBg = now - lastBackgroundFlushPerfMs;
        if (
          elapsedBg >= UNPAUSED_RIVAL_SCOPE_INVALIDATION_THROTTLE_MS &&
          backgroundThrottleTimer === null
        ) {
          flushBackgroundScopes();
        } else if (backgroundThrottleTimer === null) {
          const waitMs = Math.max(
            100,
            UNPAUSED_RIVAL_SCOPE_INVALIDATION_THROTTLE_MS - Math.max(0, elapsedBg),
          );
          backgroundThrottleTimer = setTimeout(() => {
            backgroundThrottleTimer = null;
            flushBackgroundScopes();
          }, waitMs);
        }
      }
    };

    const es = new EventSource(getWorldStreamUrl(worldId));

    const onOpen = () => {
      if (disposed) return;
      useRealtimeStore.getState().setConnected(true);
    };

    const onError = () => {
      if (disposed) return;
      useRealtimeStore.getState().setConnected(false);
    };

    const onSnapshot = (evt: MessageEvent<string>) => {
      if (disposed) return;
      try {
        const parsed = RealtimeStreamSnapshotEventSchema.safeParse(JSON.parse(evt.data));
        if (!parsed.success || parsed.data.worldId !== worldId) return;
        const data = parsed.data;
        const isReconnect = hasReceivedFirstSnapshot;
        hasReceivedFirstSnapshot = true;
        useRealtimeStore.getState().applySnapshotEvent(data);

        if (isReconnect) {
          scheduleScopeInvalidations(
            ['world', 'fleet', 'routes', 'routePairs', 'finance', 'rivals'],
            true,
          );
        }
      } catch {
        // Ignore malformed frame.
      }
    };

    const onTick = (evt: MessageEvent<string>) => {
      if (disposed) return;
      try {
        const parsed = RealtimeStreamTickEventSchema.safeParse(JSON.parse(evt.data));
        if (!parsed.success || parsed.data.worldId !== worldId) return;
        const data = parsed.data;
        useRealtimeStore.getState().applyTickEvent(data);

        const hasBankruptcyAlert = data.alerts.some((a) => a.kind === 'bankruptcy_paused');
        if (hasBankruptcyAlert) {
          qc.setQueryData<WorldSummaryResponse>(queryKeys.worldSummary(worldId), (prev) =>
            prev
              ? {
                  ...prev,
                  pausedForBankruptcy: true,
                  simMinute: data.simMinute,
                  stateVersion: Math.max(prev.stateVersion, data.stateVersion),
                  clock: {
                    paused: true,
                    speed: data.speed,
                    simMinute: data.simMinute,
                    stateVersion: Math.max(prev.stateVersion, data.stateVersion),
                  },
                }
              : prev,
          );
        }

        if (data.invalidatedScopes.length > 0) {
          scheduleScopeInvalidations(
            data.invalidatedScopes,
            data.paused || hasBankruptcyAlert,
          );
        }
      } catch {
        // Ignore malformed frame.
      }
    };

    const onClock = (evt: MessageEvent<string>) => {
      if (disposed) return;
      try {
        const parsed = RealtimeStreamClockEventSchema.safeParse(JSON.parse(evt.data));
        if (!parsed.success || parsed.data.worldId !== worldId) return;
        const data = parsed.data;
        useRealtimeStore.getState().applyClockEvent(data);

        if (data.paused) {
          qc.setQueryData<WorldSummaryResponse>(queryKeys.worldSummary(worldId), (prev) =>
            prev
              ? {
                  ...prev,
                  simMinute: data.simMinute,
                  stateVersion: Math.max(prev.stateVersion, data.stateVersion),
                  clock: {
                    paused: true,
                    speed: data.speed,
                    simMinute: data.simMinute,
                    stateVersion: Math.max(prev.stateVersion, data.stateVersion),
                  },
                  player: {
                    ...prev.player,
                    cashCents: data.playerHud.cashCents,
                  },
                }
              : prev,
          );
          flushPendingScopes();
        }
      } catch {
        // Ignore malformed frame.
      }
    };

    const onMutation = (evt: MessageEvent<string>) => {
      if (disposed) return;
      try {
        const parsed = RealtimeStreamMutationEventSchema.safeParse(JSON.parse(evt.data));
        if (!parsed.success || parsed.data.worldId !== worldId) return;
        const data = parsed.data;
        useRealtimeStore.getState().applyMutationEvent(data);
        scheduleScopeInvalidations(data.invalidatedScopes, true);
      } catch {
        // Ignore malformed frame.
      }
    };

    es.addEventListener('open', onOpen);
    es.addEventListener('error', onError);
    es.addEventListener('snapshot', onSnapshot as EventListener);
    es.addEventListener('tick', onTick as EventListener);
    es.addEventListener('clock', onClock as EventListener);
    es.addEventListener('mutation', onMutation as EventListener);

    return () => {
      disposed = true;
      if (fastThrottleTimer !== null) {
        clearTimeout(fastThrottleTimer);
        fastThrottleTimer = null;
      }
      if (backgroundThrottleTimer !== null) {
        clearTimeout(backgroundThrottleTimer);
        backgroundThrottleTimer = null;
      }
      pendingFastScopes.clear();
      pendingBackgroundScopes.clear();
      es.removeEventListener('open', onOpen);
      es.removeEventListener('error', onError);
      es.removeEventListener('snapshot', onSnapshot as EventListener);
      es.removeEventListener('tick', onTick as EventListener);
      es.removeEventListener('clock', onClock as EventListener);
      es.removeEventListener('mutation', onMutation as EventListener);
      es.close();
      useRealtimeStore.getState().setConnected(false);
    };
  }, [isRealtimeActive, qc, worldId]);
}
