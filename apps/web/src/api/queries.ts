import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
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
  type SaveId,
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
  getPlanProjection,
  getReports,
  getRoutePairDetail,
  getSystemRuntime,
  getWorldSummary,
  importWorldSave,
  listAirports,
  listAllSaves,
  listRoutePairs,
  listRoutes,
  listWorldSaves,
  listWorlds,
  loadWorldSave,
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
  airports: (worldId: WorldId, version: number) => ['world', worldId, version, 'airports'] as const,
  airportSummary: (
    worldId: WorldId,
    version: number,
    queueRevision: number,
    airportId: AirportId,
  ) => ['world', worldId, version, 'airportSummary', queueRevision, airportId] as const,
  routes: (worldId: WorldId, version: number, scope: 'public' | 'own') =>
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
  job: (worldId: WorldId, jobId: JobId) => ['world', worldId, 'job', jobId] as const,
};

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
  return useQuery({
    queryKey: worldId ? queryKeys.worldSummary(worldId) : ['world', 'none', 'summary'],
    queryFn: () => {
      if (!worldId) {
        throw new Error('No world selected');
      }
      return getWorldSummary(worldId);
    },
    enabled: worldId !== null,
    staleTime: 5 * 60_000,
    placeholderData: keepPreviousData,
  });
}

const AIRPORTS_FETCH_PAGE_SIZE = 5_000;

export function useAirportsQuery(worldId: WorldId | null, version: number | undefined) {
  const safeVersion = version ?? 0;
  return useQuery({
    queryKey: worldId ? queryKeys.airports(worldId, safeVersion) : ['world', 'none', 0, 'airports'],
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
  scope: 'public' | 'own' = 'public',
) {
  const safeVersion = version ?? 0;
  return useQuery({
    queryKey: worldId
      ? queryKeys.routes(worldId, safeVersion, scope)
      : ['world', 'none', 0, 'routes', scope],
    queryFn: async () => {
      if (!worldId) throw new Error('No world selected');
      const firstPage = await listRoutes(worldId, { scope, page: 1, pageSize: 200 });
      if (scope !== 'own' || firstPage.services.length >= firstPage.total) {
        return firstPage;
      }
      const allServices = [...firstPage.services];
      const allOccurrences = [...firstPage.occurrences];
      const occSeen = new Set(allOccurrences.map((o) => o.id));
      let page = 2;
      while (allServices.length < firstPage.total) {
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
    enabled: worldId !== null && version !== undefined,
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
  const safeVersion = version ?? 0;
  return useQuery({
    queryKey: worldId
      ? queryKeys.planProjection(worldId, safeVersion, queueRevision)
      : ['world', 'none', 0, 'planProjection', 0],
    queryFn: () => {
      if (!worldId) throw new Error('No world selected');
      return getPlanProjection(worldId);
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
      qc.setQueryData(queryKeys.worldSummary(imported.worldId), imported);
      void qc.invalidateQueries({ queryKey: queryKeys.worlds });
    },
  });
}

export function useSubmitCommandBatchMutation(worldId: WorldId | null) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: CommandBatch | SubmitCommandBatchRequest) => {
      if (!worldId) throw new Error('No world selected');
      return submitCommandBatch(worldId, payload);
    },
    onSuccess: () => {
      if (worldId) {
        void qc.invalidateQueries({ queryKey: ['world', worldId] });
        void qc.invalidateQueries({ queryKey: queryKeys.worlds });
      }
    },
  });
}

export function useAmendCommandBatchMutation(worldId: WorldId | null) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      readonly batchId: BatchId;
      readonly payload: AmendCommandBatchRequest;
    }) => {
      if (!worldId) throw new Error('No world selected');
      return amendCommandBatch(worldId, input.batchId, input.payload);
    },
    onSuccess: () => {
      if (worldId) {
        void qc.invalidateQueries({ queryKey: ['world', worldId] });
        void qc.invalidateQueries({ queryKey: queryKeys.worlds });
      }
    },
  });
}

export function useCancelCommandBatchMutation(worldId: WorldId | null) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      readonly batchId: BatchId;
      readonly payload: CancelCommandBatchRequest;
    }) => {
      if (!worldId) throw new Error('No world selected');
      return cancelCommandBatch(worldId, input.batchId, input.payload);
    },
    onSuccess: () => {
      if (worldId) {
        void qc.invalidateQueries({ queryKey: ['world', worldId] });
        void qc.invalidateQueries({ queryKey: queryKeys.worlds });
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
