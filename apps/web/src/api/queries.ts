import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  AdvanceWorldRequest,
  CommandBatch,
  CreateWorldRequest,
  JobId,
  WorldId,
} from '@airline-tycoon/shared';
import {
  advanceWorld,
  createWorld,
  fetchDefaultCatalog,
  forecastBatch,
  getFleet,
  getJob,
  getReports,
  getWorldSummary,
  importWorldSave,
  listAirports,
  listRoutes,
  listWorlds,
  submitCommandBatch,
} from './client.js';

export const queryKeys = {
  defaultCatalog: ['catalog', 'default'] as const,
  worlds: ['worlds'] as const,
  worldSummary: (worldId: WorldId) => ['world', worldId, 'summary'] as const,
  airports: (worldId: WorldId, version: number) => ['world', worldId, version, 'airports'] as const,
  routes: (worldId: WorldId, version: number, scope: 'public' | 'own') =>
    ['world', worldId, version, 'routes', scope] as const,
  fleet: (worldId: WorldId, version: number) => ['world', worldId, version, 'fleet'] as const,
  reports: (worldId: WorldId, version: number) => ['world', worldId, version, 'reports'] as const,
  job: (worldId: WorldId, jobId: JobId) => ['world', worldId, 'job', jobId] as const,
};

export function useDefaultCatalogQuery() {
  return useQuery({
    queryKey: queryKeys.defaultCatalog,
    queryFn: fetchDefaultCatalog,
    staleTime: 5 * 60_000,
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
    staleTime: 30_000,
  });
}

export function useAirportsQuery(worldId: WorldId | null, version: number | undefined) {
  const safeVersion = version ?? 0;
  return useQuery({
    queryKey: worldId ? queryKeys.airports(worldId, safeVersion) : ['world', 'none', 0, 'airports'],
    queryFn: () => {
      if (!worldId) throw new Error('No world selected');
      return listAirports(worldId, { page: 1, pageSize: 200 });
    },
    enabled: worldId !== null && version !== undefined,
    staleTime: 60_000,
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
    queryFn: () => {
      if (!worldId) throw new Error('No world selected');
      return listRoutes(worldId, { scope, page: 1, pageSize: 200 });
    },
    enabled: worldId !== null && version !== undefined,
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
    mutationFn: (batch: CommandBatch) => {
      if (!worldId) throw new Error('No world selected');
      return submitCommandBatch(worldId, batch);
    },
    onSuccess: () => {
      if (worldId) {
        void qc.invalidateQueries({ queryKey: ['world', worldId] });
      }
    },
  });
}

export function useForecastBatchMutation(worldId: WorldId | null) {
  return useMutation({
    mutationFn: (batch: CommandBatch) => {
      if (!worldId) throw new Error('No world selected');
      return forecastBatch(worldId, batch);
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
