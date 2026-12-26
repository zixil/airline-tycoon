import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import {
  normalizeGeographicPair,
  type AdvanceWorldRequest,
  type AirportId,
  type AmendCommandBatchRequest,
  type BatchId,
  type CancelCommandBatchRequest,
  type CommandBatch,
  type CreateWorldRequest,
  type CreateWorldSaveRequest,
  type ForecastBatchAmendmentItem,
  type JobId,
  type RealtimeInvalidatedScope,
  type SaveId,
  type SetWorldClockRequest,
  type SubmitCommandBatchRequest,
  type UpdateWorldSettingsRequest,
  type WorldId,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import {
  advanceWorld,
  amendCommandBatch,
  cancelCommandBatch,
  createWorld,
  createWorldSave,
  deleteWorldSave,
  fetchDefaultCatalog,
  forecastBatch,
  getAirportSummary,
  getFleet,
  getJob,
  getLastWeekReplay,
  getPlanProjection,
  getReports,
  getRoutePairDetail,
  getSystemRuntime,
  getWorldFinance,
  getWorldOverview,
  getWorldSummary,
  importWorldSave,
  listAirports,
  listAllSaves,
  listRoutePairs,
  listRoutes,
  listWorldSaves,
  listWorlds,
  loadWorldSave,
  setWorldClock,
  submitCommandBatch,
  updateWorldSettings,
} from './client.js';

export const queryKeys = {
  systemRuntime: ['system', 'runtime'] as const,
  defaultCatalog: ['catalog', 'default'] as const,
  worlds: ['worlds'] as const,
  allSaves: ['saves', 'all'] as const,
  worldSaves: (worldId: WorldId) => ['saves', 'world', worldId] as const,
  worldSummary: (worldId: WorldId) => ['world', worldId, 'summary'] as const,
  worldOverview: (worldId: WorldId) => ['world', worldId, 'overview'] as const,
  worldFinance: (worldId: WorldId) => ['world', worldId, 'finance'] as const,
  airports: (worldId: WorldId) => ['world', worldId, 'airports'] as const,
  airportSummary: (
    worldId: WorldId,
    version: number,
    queueRevision: number,
    airportId: AirportId,
  ) => ['world', worldId, version, 'airportSummary', queueRevision, airportId] as const,
  routes: (worldId: WorldId, version: number, scope: 'public' | 'own' | 'all') =>
    ['world', worldId, version, 'routes', scope] as const,
  routePairs: (worldId: WorldId, version: number, queueRevision: number) =>
    ['world', worldId, version, 'routePairs', queueRevision] as const,
  routePairDetail: (
    worldId: WorldId,
    version: number,
    queueRevision: number,
    airportAId: AirportId,
    airportBId: AirportId,
  ) => {
    const [normA, normB] = normalizeGeographicPair(airportAId, airportBId);
    return ['world', worldId, version, 'routePairDetail', queueRevision, normA, normB] as const;
  },
  fleet: (worldId: WorldId, version: number) => ['world', worldId, version, 'fleet'] as const,
  planProjection: (worldId: WorldId, version: number, queueRevision: number) =>
    ['world', worldId, version, 'planProjection', queueRevision] as const,
  reports: (worldId: WorldId, version: number) => ['world', worldId, version, 'reports'] as const,
  lastWeekReplay: (worldId: WorldId, version: number) =>
    ['world', worldId, version, 'lastWeekReplay'] as const,
  job: (worldId: WorldId, jobId: JobId) => ['world', worldId, 'job', jobId] as const,
};

interface TrackedQueueRevisionEntry {
  readonly stateVersion: number;
  readonly queueRevision: number;
}

class QueryClientQueueRevisionStore {
  private readonly entries = new Map<string, TrackedQueueRevisionEntry>();
  private readonly listeners = new Set<() => void>();
  private readonly inFlightCommandMutations = new Map<string, number>();

  public subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  public record(
    worldId: WorldId,
    stateVersion: number,
    queueRevision: number,
    options?: { readonly forceReset?: boolean },
  ): void {
    const key = String(worldId);
    const prev = this.entries.get(key);
    const nextQueueRevision =
      !options?.forceReset && prev && prev.stateVersion === stateVersion
        ? Math.max(prev.queueRevision, queueRevision)
        : queueRevision;
    if (
      prev &&
      prev.stateVersion === stateVersion &&
      prev.queueRevision === nextQueueRevision
    ) {
      return;
    }
    this.entries.set(key, { stateVersion, queueRevision: nextQueueRevision });
    this.emit();
  }

  public get(worldId: WorldId | null, stateVersion: number | undefined, fallback: number): number {
    if (!worldId || stateVersion === undefined) {
      return fallback;
    }
    const entry = this.entries.get(String(worldId));
    if (!entry || entry.stateVersion !== stateVersion) {
      return fallback;
    }
    return Math.max(entry.queueRevision, fallback);
  }

  public beginMutation(worldId: WorldId): void {
    const key = String(worldId);
    this.inFlightCommandMutations.set(key, (this.inFlightCommandMutations.get(key) ?? 0) + 1);
    this.emit();
  }

  public endMutation(worldId: WorldId): void {
    const key = String(worldId);
    const next = Math.max(0, (this.inFlightCommandMutations.get(key) ?? 0) - 1);
    if (next === 0) {
      this.inFlightCommandMutations.delete(key);
    } else {
      this.inFlightCommandMutations.set(key, next);
    }
    this.emit();
  }

  public hasInFlightMutation(worldId: WorldId | null): boolean {
    if (!worldId) return false;
    return (this.inFlightCommandMutations.get(String(worldId)) ?? 0) > 0;
  }
}

const queueRevisionStoreByClient = new WeakMap<QueryClient, QueryClientQueueRevisionStore>();

function getQueueRevisionStore(qc: QueryClient): QueryClientQueueRevisionStore {
  let store = queueRevisionStoreByClient.get(qc);
  if (!store) {
    store = new QueryClientQueueRevisionStore();
    queueRevisionStoreByClient.set(qc, store);
  }
  return store;
}

export function recordTrackedPlanQueueRevision(
  qc: QueryClient,
  worldId: WorldId,
  stateVersion: number,
  queueRevision: number,
  options?: { readonly forceReset?: boolean },
): void {
  getQueueRevisionStore(qc).record(worldId, stateVersion, queueRevision, options);
}

export function getTrackedPlanQueueRevision(
  qc: QueryClient,
  worldId: WorldId | null,
  stateVersion: number | undefined,
  fallback = 0,
): number {
  return getQueueRevisionStore(qc).get(worldId, stateVersion, fallback);
}

export function useTrackedPlanQueueRevision(
  worldId: WorldId | null,
  stateVersion: number | undefined,
  fallback = 0,
): number {
  const qc = useQueryClient();
  const store = getQueueRevisionStore(qc);
  return useSyncExternalStore(
    store.subscribe,
    () => store.get(worldId, stateVersion, fallback),
    () => fallback,
  );
}

export function useHasInFlightWorldCommandMutation(worldId: WorldId | null): boolean {
  const qc = useQueryClient();
  const store = getQueueRevisionStore(qc);
  return useSyncExternalStore(
    store.subscribe,
    () => store.hasInFlightMutation(worldId),
    () => false,
  );
}

export async function invalidateWorldQueries(qc: QueryClient, worldId: WorldId): Promise<void> {
  await qc.invalidateQueries({ queryKey: ['world', worldId] });
  void qc.invalidateQueries({ queryKey: queryKeys.worlds });
}

/**
 * Selectively invalidates active TanStack Query caches matching `RealtimeInvalidatedScope[]`
 * emitted by the real-time SSE stream (`ADR 0015 §3.2`) without invalidating immutable airport
 * catalog data or forcing redundant refetches of unaffected workspaces.
 */
export function invalidateRealtimeWorldScopes(
  qc: QueryClient,
  worldId: WorldId,
  scopes: readonly RealtimeInvalidatedScope[],
): void {
  if (scopes.length === 0) return;
  const scopeSet = new Set<RealtimeInvalidatedScope>(scopes);

  void qc.invalidateQueries({
    queryKey: ['world', worldId],
    predicate: (query) => {
      const k2 = query.queryKey[2];
      const k3 = query.queryKey[3];
      if (k2 === 'airports') return false;
      if (k2 === 'summary') {
        return scopeSet.has('world') || scopeSet.has('rivals');
      }
      if (k2 === 'overview') {
        return (
          scopeSet.has('world') ||
          scopeSet.has('fleet') ||
          scopeSet.has('routes') ||
          scopeSet.has('finance') ||
          scopeSet.has('rivals')
        );
      }
      if (k2 === 'finance' || k3 === 'reports') {
        return scopeSet.has('finance') || scopeSet.has('rivals') || scopeSet.has('world');
      }
      if (k3 === 'fleet') {
        return scopeSet.has('fleet');
      }
      if (k3 === 'routes' || k3 === 'airportSummary') {
        return scopeSet.has('routes') || scopeSet.has('rivals');
      }
      if (k3 === 'routePairs') {
        return scopeSet.has('routePairs') || scopeSet.has('world');
      }
      if (k3 === 'routePairDetail') {
        return scopeSet.has('routePairs') || scopeSet.has('routes') || scopeSet.has('rivals');
      }
      if (k3 === 'lastWeekReplay') {
        return scopeSet.has('world');
      }
      return false;
    },
  });
}

export function useSystemRuntimeQuery(enabled = true) {
  return useQuery({
    queryKey: queryKeys.systemRuntime,
    queryFn: getSystemRuntime,
    enabled,
    staleTime: Infinity,
  });
}

export function useAllSavesQuery(enabled = true) {
  return useQuery({
    queryKey: queryKeys.allSaves,
    queryFn: listAllSaves,
    enabled,
  });
}

export function useWorldSavesQuery(worldId: WorldId | null, enabled = true) {
  return useQuery({
    queryKey: worldId ? queryKeys.worldSaves(worldId) : ['saves', 'world', 'none'],
    queryFn: () => {
      if (!worldId) throw new Error('No world selected');
      return listWorldSaves(worldId);
    },
    enabled: enabled && worldId !== null,
  });
}

const VERSIONED_READ_STALE_TIME_MS = 5 * 60_000;

export function useDefaultCatalogQuery() {
  return useQuery({
    queryKey: queryKeys.defaultCatalog,
    queryFn: fetchDefaultCatalog,
    staleTime: Infinity,
  });
}

export function useWorldsListQuery() {
  return useQuery({
    queryKey: queryKeys.worlds,
    queryFn: listWorlds,
  });
}

export function useWorldSummaryQuery(worldId: WorldId | null) {
  const qc = useQueryClient();
  return useQuery({
    queryKey: worldId ? queryKeys.worldSummary(worldId) : ['world', 'none', 'summary'],
    queryFn: async () => {
      if (!worldId) {
        throw new Error('No world selected');
      }
      const data = await getWorldSummary(worldId);
      recordTrackedPlanQueueRevision(qc, worldId, data.stateVersion, data.planQueueRevision ?? 0);
      return data;
    },
    enabled: worldId !== null,
    staleTime: 5 * 60_000,
    placeholderData: keepPreviousData,
  });
}

const AIRPORTS_FETCH_PAGE_SIZE = 5_000;

export function useAirportsQuery(worldId: WorldId | null, version: number | undefined) {
  return useQuery({
    queryKey: worldId ? queryKeys.airports(worldId) : ['world', 'none', 'airports'],
    queryFn: async () => {
      if (!worldId) throw new Error('No world selected');
      const firstPage = await listAirports(worldId, {
        page: 1,
        pageSize: AIRPORTS_FETCH_PAGE_SIZE,
      });
      if (firstPage.airports.length >= firstPage.total) {
        return firstPage;
      }
      const allAirports = [...firstPage.airports];
      let page = 2;
      while (allAirports.length < firstPage.total) {
        const nextPage = await listAirports(worldId, {
          page,
          pageSize: AIRPORTS_FETCH_PAGE_SIZE,
        });
        if (nextPage.airports.length === 0) break;
        allAirports.push(...nextPage.airports);
        page += 1;
      }
      return {
        ...firstPage,
        page: 1,
        pageSize: Math.max(1, allAirports.length),
        airports: allAirports,
      };
    },
    enabled: worldId !== null && version !== undefined,
    staleTime: VERSIONED_READ_STALE_TIME_MS,
    placeholderData: keepPreviousData,
  });
}

export function useRoutesQuery(
  worldId: WorldId | null,
  version: number | undefined,
  scope: 'public' | 'own' | 'all' = 'public',
  enabled = true,
) {
  const safeVersion = version ?? 0;
  return useQuery({
    queryKey: worldId
      ? queryKeys.routes(worldId, safeVersion, scope)
      : ['world', 'none', 0, 'routes', scope],
    queryFn: async () => {
      if (!worldId) throw new Error('No world selected');
      const firstPage = await listRoutes(worldId, { scope, page: 1, pageSize: 200 });
      if (
        (scope !== 'own' && scope !== 'all') ||
        firstPage.services.length >= firstPage.total
      ) {
        return firstPage;
      }
      const allServices = [...firstPage.services];
      const allOccurrences = [...firstPage.occurrences];
      const occSeen = new Set(allOccurrences.map((o) => o.id));
      const maxPages = scope === 'own' ? 50 : 10;
      let page = 2;
      while (allServices.length < firstPage.total && page <= maxPages) {
        const nextPage = await listRoutes(worldId, { scope, page, pageSize: 200 });
        if (nextPage.services.length === 0) break;
        allServices.push(...nextPage.services);
        for (const occ of nextPage.occurrences) {
          if (!occSeen.has(occ.id)) {
            occSeen.add(occ.id);
            allOccurrences.push(occ);
          }
        }
        page += 1;
      }
      return {
        ...firstPage,
        page: 1,
        pageSize: Math.max(1, allServices.length),
        services: allServices,
        occurrences: allOccurrences,
      };
    },
    enabled: enabled && worldId !== null && version !== undefined,
    staleTime: VERSIONED_READ_STALE_TIME_MS,
    placeholderData: keepPreviousData,
  });
}

export function useFleetQuery(worldId: WorldId | null, version: number | undefined) {
  const safeVersion = version ?? 0;
  return useQuery({
    queryKey: worldId ? queryKeys.fleet(worldId, safeVersion) : ['world', 'none', 0, 'fleet'],
    queryFn: () => {
      if (!worldId) throw new Error('No world selected');
      return getFleet(worldId);
    },
    enabled: worldId !== null && version !== undefined,
    staleTime: VERSIONED_READ_STALE_TIME_MS,
    placeholderData: keepPreviousData,
  });
}

export function usePlanProjectionQuery(
  worldId: WorldId | null,
  version: number | undefined,
  queueRevision = 0,
) {
  const qc = useQueryClient();
  const safeVersion = version ?? 0;
  return useQuery({
    queryKey: worldId
      ? queryKeys.planProjection(worldId, safeVersion, queueRevision)
      : ['world', 'none', 0, 'planProjection', 0],
    queryFn: async () => {
      if (!worldId) throw new Error('No world selected');
      const data = await getPlanProjection(worldId);
      recordTrackedPlanQueueRevision(qc, worldId, data.stateVersion, data.planQueueRevision);
      if (data.planQueueRevision !== queueRevision || data.stateVersion !== safeVersion) {
        qc.setQueryData(
          queryKeys.planProjection(worldId, data.stateVersion, data.planQueueRevision),
          data,
        );
      }
      return data;
    },
    enabled: worldId !== null && version !== undefined,
    staleTime: VERSIONED_READ_STALE_TIME_MS,
    placeholderData: keepPreviousData,
  });
}

export function useRoutePairsQuery(
  worldId: WorldId | null,
  version: number | undefined,
  queueRevision = 0,
) {
  const safeVersion = version ?? 0;
  return useQuery({
    queryKey: worldId
      ? queryKeys.routePairs(worldId, safeVersion, queueRevision)
      : ['world', 'none', 0, 'routePairs', 0],
    queryFn: () => {
      if (!worldId) throw new Error('No world selected');
      return listRoutePairs(worldId);
    },
    enabled: worldId !== null && version !== undefined,
    staleTime: VERSIONED_READ_STALE_TIME_MS,
    placeholderData: keepPreviousData,
  });
}

export function useRoutePairDetailQuery(
  worldId: WorldId | null,
  version: number | undefined,
  queueRevision: number,
  airportAId: AirportId | null,
  airportBId: AirportId | null,
  enabled: boolean,
) {
  const safeVersion = version ?? 0;
  const pair =
    airportAId && airportBId && airportAId !== airportBId
      ? normalizeGeographicPair(airportAId, airportBId)
      : null;
  return useQuery({
    queryKey:
      worldId && pair
        ? queryKeys.routePairDetail(worldId, safeVersion, queueRevision, pair[0], pair[1])
        : ['world', 'none', 0, 'routePairDetail', 0, 'none', 'none'],
    queryFn: () => {
      if (!worldId || !pair) throw new Error('No route pair selected');
      return getRoutePairDetail(worldId, pair[0], pair[1]);
    },
    enabled: enabled && worldId !== null && version !== undefined && pair !== null,
    staleTime: VERSIONED_READ_STALE_TIME_MS,
  });
}

export function useAirportSummaryQuery(
  worldId: WorldId | null,
  version: number | undefined,
  queueRevision: number,
  airportId: AirportId | null,
  enabled: boolean,
) {
  const safeVersion = version ?? 0;
  return useQuery({
    queryKey:
      worldId && airportId
        ? queryKeys.airportSummary(worldId, safeVersion, queueRevision, airportId)
        : ['world', 'none', 0, 'airportSummary', 0, 'none'],
    queryFn: () => {
      if (!worldId || !airportId) throw new Error('No airport selected');
      return getAirportSummary(worldId, airportId);
    },
    enabled: enabled && worldId !== null && version !== undefined && airportId !== null,
    staleTime: VERSIONED_READ_STALE_TIME_MS,
  });
}

export function useReportsQuery(worldId: WorldId | null, version: number | undefined) {
  const safeVersion = version ?? 0;
  return useQuery({
    queryKey: worldId ? queryKeys.reports(worldId, safeVersion) : ['world', 'none', 0, 'reports'],
    queryFn: () => {
      if (!worldId) throw new Error('No world selected');
      return getReports(worldId);
    },
    enabled: worldId !== null && version !== undefined,
    staleTime: VERSIONED_READ_STALE_TIME_MS,
  });
}

export function useWorldOverviewQuery(worldId: WorldId | null, enabled = true) {
  return useQuery({
    queryKey: worldId ? queryKeys.worldOverview(worldId) : ['world', 'none', 'overview'],
    queryFn: () => {
      if (!worldId) throw new Error('No world selected');
      return getWorldOverview(worldId);
    },
    enabled: enabled && worldId !== null,
    staleTime: 10_000,
    placeholderData: keepPreviousData,
  });
}

export function useWorldFinanceQuery(worldId: WorldId | null, enabled = true) {
  return useQuery({
    queryKey: worldId ? queryKeys.worldFinance(worldId) : ['world', 'none', 'finance'],
    queryFn: () => {
      if (!worldId) throw new Error('No world selected');
      return getWorldFinance(worldId);
    },
    enabled: enabled && worldId !== null,
    staleTime: 10_000,
    placeholderData: keepPreviousData,
  });
}

export function useSetWorldClockMutation(worldId: WorldId | null) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: SetWorldClockRequest) => {
      if (!worldId) throw new Error('No world selected');
      return setWorldClock(worldId, payload);
    },
    onSuccess: (res) => {
      if (worldId && res.paused) {
        qc.setQueryData<WorldSummaryResponse>(queryKeys.worldSummary(worldId), (prev) =>
          prev
            ? {
                ...prev,
                simMinute: res.simMinute,
                stateVersion: Math.max(prev.stateVersion, res.stateVersion),
                clock: {
                  paused: res.paused,
                  speed: res.speed,
                  simMinute: res.simMinute,
                  stateVersion: Math.max(prev.stateVersion, res.stateVersion),
                },
              }
            : prev,
        );
      }
    },
  });
}

export function useLastWeekReplayQuery(
  worldId: WorldId | null,
  version: number | undefined,
  enabled = true,
) {
  const safeVersion = version ?? 0;
  return useQuery({
    queryKey: worldId
      ? queryKeys.lastWeekReplay(worldId, safeVersion)
      : ['world', 'none', 0, 'lastWeekReplay'],
    queryFn: () => {
      if (!worldId) throw new Error('No world selected');
      return getLastWeekReplay(worldId);
    },
    enabled: enabled && worldId !== null && version !== undefined,
    staleTime: VERSIONED_READ_STALE_TIME_MS,
  });
}

export function useJobPollingQuery(worldId: WorldId | null, jobId: JobId | null) {
  return useQuery({
    queryKey: worldId && jobId ? queryKeys.job(worldId, jobId) : ['world', 'none', 'job', 'none'],
    queryFn: () => {
      if (!worldId || !jobId) throw new Error('No active job');
      return getJob(worldId, jobId);
    },
    enabled: worldId !== null && jobId !== null,
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      if (status === 'SUCCEEDED' || status === 'FAILED') {
        return false;
      }
      return 250;
    },
  });
}

export function useCreateWorldMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: CreateWorldRequest) => createWorld(payload),
    onSuccess: (created) => {
      recordTrackedPlanQueueRevision(
        qc,
        created.worldId,
        created.stateVersion,
        created.planQueueRevision ?? 0,
        { forceReset: true },
      );
      qc.setQueryData(queryKeys.worldSummary(created.worldId), created);
      void qc.invalidateQueries({ queryKey: queryKeys.worlds });
    },
  });
}

export function useImportWorldMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (bundle: unknown) => importWorldSave(bundle),
    onSuccess: (imported) => {
      recordTrackedPlanQueueRevision(
        qc,
        imported.worldId,
        imported.stateVersion,
        imported.planQueueRevision ?? 0,
        { forceReset: true },
      );
      qc.setQueryData(queryKeys.worldSummary(imported.worldId), imported);
      void qc.invalidateQueries({ queryKey: queryKeys.worlds });
    },
  });
}

export interface CommandMutationOptions {
  readonly invalidateOnSuccess?: boolean;
}

export type SubmitCommandBatchMutationInput =
  | CommandBatch
  | (SubmitCommandBatchRequest & { readonly invalidateOnSuccess?: boolean });

export function useSubmitCommandBatchMutation(
  worldId: WorldId | null,
  options?: CommandMutationOptions,
) {
  const qc = useQueryClient();
  const store = getQueueRevisionStore(qc);
  const defaultInvalidate = options?.invalidateOnSuccess ?? true;
  return useMutation({
    onMutate: () => {
      if (worldId) {
        store.beginMutation(worldId);
      }
      return { trackedWorldId: worldId };
    },
    mutationFn: (input: SubmitCommandBatchMutationInput) => {
      if (!worldId) throw new Error('No world selected');
      const payload: CommandBatch | SubmitCommandBatchRequest =
        'batch' in input
          ? {
              batch: input.batch,
              ...(input.expectedQueueRevision !== undefined
                ? { expectedQueueRevision: input.expectedQueueRevision }
                : {}),
              ...(input.label !== undefined ? { label: input.label } : {}),
            }
          : input;
      return submitCommandBatch(worldId, payload);
    },
    onSuccess: async (receipt, input) => {
      if (!worldId) return;
      if (receipt.planQueueRevision !== undefined) {
        store.record(worldId, receipt.stateVersion, receipt.planQueueRevision);
      }
      const shouldInvalidate =
        'batch' in input && input.invalidateOnSuccess !== undefined
          ? input.invalidateOnSuccess
          : defaultInvalidate;
      if (shouldInvalidate) {
        await invalidateWorldQueries(qc, worldId);
      }
    },
    onSettled: (_data, _error, _variables, context) => {
      if (context?.trackedWorldId) {
        store.endMutation(context.trackedWorldId);
      }
    },
  });
}

export interface AmendCommandBatchMutationInput {
  readonly batchId: BatchId;
  readonly payload: AmendCommandBatchRequest;
  readonly invalidateOnSuccess?: boolean;
}

export function useAmendCommandBatchMutation(
  worldId: WorldId | null,
  options?: CommandMutationOptions,
) {
  const qc = useQueryClient();
  const store = getQueueRevisionStore(qc);
  const defaultInvalidate = options?.invalidateOnSuccess ?? true;
  return useMutation({
    onMutate: () => {
      if (worldId) {
        store.beginMutation(worldId);
      }
      return { trackedWorldId: worldId };
    },
    mutationFn: (input: AmendCommandBatchMutationInput) => {
      if (!worldId) throw new Error('No world selected');
      return amendCommandBatch(worldId, input.batchId, input.payload);
    },
    onSuccess: async (receipt, input) => {
      if (!worldId) return;
      store.record(worldId, receipt.stateVersion, receipt.planQueueRevision);
      const shouldInvalidate = input.invalidateOnSuccess ?? defaultInvalidate;
      if (shouldInvalidate) {
        await invalidateWorldQueries(qc, worldId);
      }
    },
    onSettled: (_data, _error, _variables, context) => {
      if (context?.trackedWorldId) {
        store.endMutation(context.trackedWorldId);
      }
    },
  });
}

export interface CancelCommandBatchMutationInput {
  readonly batchId: BatchId;
  readonly payload: CancelCommandBatchRequest;
  readonly invalidateOnSuccess?: boolean;
}

export function useCancelCommandBatchMutation(
  worldId: WorldId | null,
  options?: CommandMutationOptions,
) {
  const qc = useQueryClient();
  const store = getQueueRevisionStore(qc);
  const defaultInvalidate = options?.invalidateOnSuccess ?? true;
  return useMutation({
    onMutate: () => {
      if (worldId) {
        store.beginMutation(worldId);
      }
      return { trackedWorldId: worldId };
    },
    mutationFn: (input: CancelCommandBatchMutationInput) => {
      if (!worldId) throw new Error('No world selected');
      return cancelCommandBatch(worldId, input.batchId, input.payload);
    },
    onSuccess: async (receipt, input) => {
      if (!worldId) return;
      store.record(worldId, receipt.stateVersion, receipt.planQueueRevision);
      const shouldInvalidate = input.invalidateOnSuccess ?? defaultInvalidate;
      if (shouldInvalidate) {
        await invalidateWorldQueries(qc, worldId);
      }
    },
    onSettled: (_data, _error, _variables, context) => {
      if (context?.trackedWorldId) {
        store.endMutation(context.trackedWorldId);
      }
    },
  });
}

export type ForecastMutationInput =
  | CommandBatch
  | {
      readonly batch?: CommandBatch;
      readonly replaceBatchId?: BatchId;
      readonly amendBatches?: readonly ForecastBatchAmendmentItem[];
      readonly expectedQueueRevision?: number;
      readonly signal?: AbortSignal;
    };

export function useForecastBatchMutation(worldId: WorldId | null) {
  return useMutation({
    mutationFn: (input: ForecastMutationInput) => {
      if (!worldId) throw new Error('No world selected');
      if ('commands' in input) {
        return forecastBatch(worldId, input);
      }
      return forecastBatch(worldId, input.batch, {
        ...(input.replaceBatchId !== undefined ? { replaceBatchId: input.replaceBatchId } : {}),
        ...(input.amendBatches !== undefined ? { amendBatches: input.amendBatches } : {}),
        ...(input.expectedQueueRevision !== undefined
          ? { expectedQueueRevision: input.expectedQueueRevision }
          : {}),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      });
    },
  });
}

export function useAdvanceWorldMutation(worldId: WorldId | null) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: AdvanceWorldRequest) => {
      if (!worldId) throw new Error('No world selected');
      return advanceWorld(worldId, payload);
    },
    onSuccess: () => {
      if (worldId) {
        void qc.invalidateQueries({ queryKey: queryKeys.worldSummary(worldId) });
      }
    },
  });
}

export function useCreateWorldSaveMutation(worldId: WorldId | null) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: CreateWorldSaveRequest) => {
      if (!worldId) throw new Error('No world selected');
      return createWorldSave(worldId, payload);
    },
    onSuccess: () => {
      if (worldId) {
        void qc.invalidateQueries({ queryKey: queryKeys.worldSummary(worldId) });
        void qc.invalidateQueries({ queryKey: queryKeys.worldSaves(worldId) });
      }
      void qc.invalidateQueries({ queryKey: queryKeys.allSaves });
    },
  });
}

export function useLoadWorldSaveMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (saveId: SaveId) => loadWorldSave(saveId),
    onSuccess: (restored) => {
      recordTrackedPlanQueueRevision(
        qc,
        restored.worldId,
        restored.stateVersion,
        restored.planQueueRevision ?? 0,
        { forceReset: true },
      );
      // Drop any cached routes/fleet/reports/airports/jobs for this world so rewinding
      // to an earlier stateVersion never surfaces stale future reports or routes.
      qc.removeQueries({
        queryKey: ['world', restored.worldId],
        predicate: (query) => query.queryKey[2] !== 'summary',
      });
      qc.setQueryData(queryKeys.worldSummary(restored.worldId), restored);
      void qc.invalidateQueries({ queryKey: queryKeys.worlds });
      void qc.invalidateQueries({ queryKey: queryKeys.allSaves });
      void qc.invalidateQueries({ queryKey: queryKeys.worldSaves(restored.worldId) });
    },
  });
}

export function useDeleteWorldSaveMutation(worldId: WorldId | null = null) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (saveId: SaveId) => deleteWorldSave(saveId),
    onSuccess: () => {
      if (worldId) {
        void qc.invalidateQueries({ queryKey: queryKeys.worldSummary(worldId) });
        void qc.invalidateQueries({ queryKey: queryKeys.worldSaves(worldId) });
      }
      void qc.invalidateQueries({ queryKey: queryKeys.allSaves });
    },
  });
}

export function useUpdateWorldSettingsMutation(worldId: WorldId | null) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: UpdateWorldSettingsRequest) => {
      if (!worldId) throw new Error('No world selected');
      return updateWorldSettings(worldId, payload);
    },
    onSuccess: (updated) => {
      if (worldId) {
        qc.setQueryData<WorldSummaryResponse>(queryKeys.worldSummary(worldId), (prev) =>
          prev ? { ...prev, autosaveEnabled: updated.autosaveEnabled } : prev,
        );
        void qc.invalidateQueries({ queryKey: queryKeys.worldSummary(worldId) });
      }
    },
  });
}
