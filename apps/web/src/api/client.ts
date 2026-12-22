import {
  AdvanceWorldResponseSchema,
  AirportSummaryResponseSchema,
  AmendCommandBatchResponseSchema,
  ApiErrorEnvelopeSchema,
  CancelCommandBatchResponseSchema,
  CreateWorldSaveResponseSchema,
  DefaultCatalogResponseSchema,
  DeleteWorldSaveResponseSchema,
  ForecastResponseSchema,
  GetFleetResponseSchema,
  GetJobResponseSchema,
  GetLastWeekReplayResponseSchema,
  GetReportsResponseSchema,
  GetWorldFinanceResponseSchema,
  GetWorldOverviewResponseSchema,
  ListAirportsResponseSchema,
  ListRoutePairsResponseSchema,
  ListRoutesResponseSchema,
  ListSavesResponseSchema,
  ListWorldsResponseSchema,
  PlanProjectionResponseSchema,
  RoutePairDetailResponseSchema,
  SetWorldClockResponseSchema,
  SubmitCommandBatchResponseSchema,
  SystemExitResponseSchema,
  SystemRuntimeResponseSchema,
  UpdateWorldSettingsResponseSchema,
  WorldSummaryResponseSchema,
  normalizeGeographicPair,
  type AdvanceWorldRequest,
  type AdvanceWorldResponse,
  type AirportId,
  type AirportSummaryResponse,
  type AmendCommandBatchRequest,
  type AmendCommandBatchResponse,
  type ApiErrorEnvelope,
  type BatchId,
  type CancelCommandBatchRequest,
  type CancelCommandBatchResponse,
  type CommandBatch,
  type CreateWorldRequest,
  type CreateWorldSaveRequest,
  type CreateWorldSaveResponse,
  type DefaultCatalogResponse,
  type DeleteWorldSaveResponse,
  type ErrorCode,
  type ForecastBatchAmendmentItem,
  type ForecastResponse,
  type GetFleetResponse,
  type GetJobResponse,
  type GetLastWeekReplayResponse,
  type GetReportsResponse,
  type GetWorldFinanceResponse,
  type GetWorldOverviewResponse,
  type JobId,
  type ListAirportsResponse,
  type ListRoutePairsResponse,
  type ListRoutesResponse,
  type ListSavesResponse,
  type ListWorldsResponse,
  type PlanProjectionResponse,
  type RoutePairDetailResponse,
  type SaveId,
  type SetWorldClockRequest,
  type SetWorldClockResponse,
  type SubmitCommandBatchRequest,
  type SubmitCommandBatchResponse,
  type SystemExitResponse,
  type SystemRuntimeResponse,
  type UpdateWorldSettingsRequest,
  type UpdateWorldSettingsResponse,
  type WorldId,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';

export class ApiClientError extends Error {
  public readonly statusCode: number;
  public readonly code: ErrorCode;
  public readonly details: unknown;
  public readonly params: Readonly<Record<string, string | number | boolean>> | undefined;
  public readonly requestId: string;

  constructor(params: {
    readonly statusCode: number;
    readonly error: ApiErrorEnvelope['error'];
    readonly requestId: string;
  }) {
    super(params.error.message);
    this.name = 'ApiClientError';
    this.statusCode = params.statusCode;
    this.code = params.error.code;
    this.details = params.error.details;
    this.params = params.error.params;
    this.requestId = params.requestId;
  }

  public toEnvelopeError(): ApiErrorEnvelope['error'] {
    return {
      code: this.code,
      message: this.message,
      ...(this.details !== undefined ? { details: this.details } : {}),
      ...(this.params !== undefined ? { params: { ...this.params } } : {}),
    };
  }
}

function getApiBaseUrl(): string {
  const configured = (import.meta.env as { readonly VITE_API_BASE_URL?: string }).VITE_API_BASE_URL;
  return configured ? configured.replace(/\/+$/, '') : '';
}

async function requestJson<T>(
  path: string,
  parser: { parse: (input: unknown) => T },
  init?: RequestInit,
): Promise<T> {
  const url = `${getApiBaseUrl()}${path}`;
  const headers = new Headers(init?.headers);
  if (init?.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const response = await fetch(url, {
    ...init,
    headers,
  });

  const text = await response.text();
  let parsedBody: unknown = null;
  if (text.length > 0) {
    try {
      parsedBody = JSON.parse(text) as unknown;
    } catch {
      parsedBody = null;
    }
  }

  if (!response.ok) {
    const envCheck = ApiErrorEnvelopeSchema.safeParse(parsedBody);
    if (envCheck.success) {
      throw new ApiClientError({
        statusCode: response.status,
        error: envCheck.data.error,
        requestId: envCheck.data.requestId,
      });
    }
    throw new ApiClientError({
      statusCode: response.status,
      error: {
        code: response.status === 404 ? 'NOT_FOUND' : response.status === 403 ? 'FORBIDDEN' : 'INTERNAL_ERROR',
        message: text || `HTTP ${String(response.status)}`,
      },
      requestId: 'client-fallback',
    });
  }

  return parser.parse(parsedBody);
}

export async function fetchDefaultCatalog(): Promise<DefaultCatalogResponse> {
  return requestJson('/api/v1/catalog/default', DefaultCatalogResponseSchema);
}

export async function listWorlds(): Promise<ListWorldsResponse> {
  return requestJson('/api/v1/worlds', ListWorldsResponseSchema);
}

export async function createWorld(payload: CreateWorldRequest): Promise<WorldSummaryResponse> {
  return requestJson('/api/v1/worlds', WorldSummaryResponseSchema, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function getWorldSummary(worldId: WorldId): Promise<WorldSummaryResponse> {
  return requestJson(`/api/v1/worlds/${encodeURIComponent(worldId)}`, WorldSummaryResponseSchema);
}

export async function listAirports(
  worldId: WorldId,
  query?: { readonly page?: number; readonly pageSize?: number; readonly region?: string; readonly search?: string },
): Promise<ListAirportsResponse> {
  const params = new URLSearchParams();
  params.set('page', String(query?.page ?? 1));
  params.set('pageSize', String(query?.pageSize ?? 200));
  if (query?.region) params.set('region', query.region);
  if (query?.search) params.set('search', query.search);
  return requestJson(
    `/api/v1/worlds/${encodeURIComponent(worldId)}/airports?${params.toString()}`,
    ListAirportsResponseSchema,
  );
}

export async function listRoutes(
  worldId: WorldId,
  query?: {
    readonly scope?: 'public' | 'own' | 'all';
    readonly page?: number;
    readonly pageSize?: number;
  },
): Promise<ListRoutesResponse> {
  const params = new URLSearchParams();
  params.set('scope', query?.scope ?? 'public');
  params.set('page', String(query?.page ?? 1));
  params.set('pageSize', String(query?.pageSize ?? 200));
  return requestJson(
    `/api/v1/worlds/${encodeURIComponent(worldId)}/routes?${params.toString()}`,
    ListRoutesResponseSchema,
  );
}

export async function listRoutePairs(worldId: WorldId): Promise<ListRoutePairsResponse> {
  return requestJson(
    `/api/v1/worlds/${encodeURIComponent(worldId)}/route-pairs`,
    ListRoutePairsResponseSchema,
  );
}

export async function getRoutePairDetail(
  worldId: WorldId,
  airportAId: AirportId,
  airportBId: AirportId,
): Promise<RoutePairDetailResponse> {
  const [normA, normB] = normalizeGeographicPair(airportAId, airportBId);
  return requestJson(
    `/api/v1/worlds/${encodeURIComponent(worldId)}/route-pairs/${encodeURIComponent(normA)}/${encodeURIComponent(normB)}`,
    RoutePairDetailResponseSchema,
  );
}

export async function getAirportSummary(
  worldId: WorldId,
  airportId: AirportId,
): Promise<AirportSummaryResponse> {
  return requestJson(
    `/api/v1/worlds/${encodeURIComponent(worldId)}/airports/${encodeURIComponent(airportId)}/summary`,
    AirportSummaryResponseSchema,
  );
}

export async function getFleet(worldId: WorldId): Promise<GetFleetResponse> {
  return requestJson(`/api/v1/worlds/${encodeURIComponent(worldId)}/fleet`, GetFleetResponseSchema);
}

export async function getPlanProjection(worldId: WorldId): Promise<PlanProjectionResponse> {
  return requestJson(
    `/api/v1/worlds/${encodeURIComponent(worldId)}/plan-projection`,
    PlanProjectionResponseSchema,
  );
}

export async function forecastBatch(
  worldId: WorldId,
  batch: CommandBatch | undefined,
  options?: {
    readonly replaceBatchId?: BatchId;
    readonly amendBatches?: readonly ForecastBatchAmendmentItem[];
    readonly expectedQueueRevision?: number;
    readonly signal?: AbortSignal;
  },
): Promise<ForecastResponse> {
  return requestJson(`/api/v1/worlds/${encodeURIComponent(worldId)}/forecast`, ForecastResponseSchema, {
    method: 'POST',
    ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    body: JSON.stringify({
      ...(batch !== undefined ? { batch } : {}),
      ...(options?.replaceBatchId !== undefined ? { replaceBatchId: options.replaceBatchId } : {}),
      ...(options?.amendBatches !== undefined ? { amendBatches: options.amendBatches } : {}),
      ...(options?.expectedQueueRevision !== undefined
        ? { expectedQueueRevision: options.expectedQueueRevision }
        : {}),
    }),
  });
}

export async function submitCommandBatch(
  worldId: WorldId,
  payload: CommandBatch | SubmitCommandBatchRequest,
): Promise<SubmitCommandBatchResponse> {
  return requestJson(`/api/v1/worlds/${encodeURIComponent(worldId)}/commands`, SubmitCommandBatchResponseSchema, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function amendCommandBatch(
  worldId: WorldId,
  batchId: BatchId,
  payload: AmendCommandBatchRequest,
): Promise<AmendCommandBatchResponse> {
  return requestJson(
    `/api/v1/worlds/${encodeURIComponent(worldId)}/commands/${encodeURIComponent(batchId)}`,
    AmendCommandBatchResponseSchema,
    {
      method: 'PUT',
      body: JSON.stringify(payload),
    },
  );
}

export async function cancelCommandBatch(
  worldId: WorldId,
  batchId: BatchId,
  payload: CancelCommandBatchRequest,
): Promise<CancelCommandBatchResponse> {
  return requestJson(
    `/api/v1/worlds/${encodeURIComponent(worldId)}/commands/${encodeURIComponent(batchId)}`,
    CancelCommandBatchResponseSchema,
    {
      method: 'DELETE',
      body: JSON.stringify(payload),
    },
  );
}

export async function advanceWorld(
  worldId: WorldId,
  payload: AdvanceWorldRequest,
): Promise<AdvanceWorldResponse> {
  return requestJson(`/api/v1/worlds/${encodeURIComponent(worldId)}/advance`, AdvanceWorldResponseSchema, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function getJob(worldId: WorldId, jobId: JobId): Promise<GetJobResponse> {
  return requestJson(
    `/api/v1/worlds/${encodeURIComponent(worldId)}/jobs/${encodeURIComponent(jobId)}`,
    GetJobResponseSchema,
  );
}

export async function getReports(
  worldId: WorldId,
  query?: { readonly fromWeek?: number; readonly toWeek?: number },
): Promise<GetReportsResponse> {
  const params = new URLSearchParams();
  if (query?.fromWeek !== undefined) params.set('fromWeek', String(query.fromWeek));
  if (query?.toWeek !== undefined) params.set('toWeek', String(query.toWeek));
  const suffix = params.toString() ? `?${params.toString()}` : '';
  return requestJson(
    `/api/v1/worlds/${encodeURIComponent(worldId)}/reports${suffix}`,
    GetReportsResponseSchema,
  );
}

export function getWorldStreamUrl(worldId: WorldId): string {
  return `${getApiBaseUrl()}/api/v1/worlds/${encodeURIComponent(worldId)}/stream`;
}

export async function setWorldClock(
  worldId: WorldId,
  payload: SetWorldClockRequest,
): Promise<SetWorldClockResponse> {
  return requestJson(
    `/api/v1/worlds/${encodeURIComponent(worldId)}/clock`,
    SetWorldClockResponseSchema,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
  );
}

export async function getWorldOverview(worldId: WorldId): Promise<GetWorldOverviewResponse> {
  return requestJson(
    `/api/v1/worlds/${encodeURIComponent(worldId)}/overview`,
    GetWorldOverviewResponseSchema,
  );
}

export async function getWorldFinance(
  worldId: WorldId,
  query?: { readonly fromWeek?: number; readonly toWeek?: number; readonly airlineId?: string },
): Promise<GetWorldFinanceResponse> {
  const params = new URLSearchParams();
  if (query?.fromWeek !== undefined) params.set('fromWeek', String(query.fromWeek));
  if (query?.toWeek !== undefined) params.set('toWeek', String(query.toWeek));
  if (query?.airlineId !== undefined) params.set('airlineId', query.airlineId);
  const suffix = params.toString() ? `?${params.toString()}` : '';
  return requestJson(
    `/api/v1/worlds/${encodeURIComponent(worldId)}/finance${suffix}`,
    GetWorldFinanceResponseSchema,
  );
}

export async function getLastWeekReplay(worldId: WorldId): Promise<GetLastWeekReplayResponse> {
  return requestJson(
    `/api/v1/worlds/${encodeURIComponent(worldId)}/replay/last-week`,
    GetLastWeekReplayResponseSchema,
  );
}

export async function exportWorldSave(worldId: WorldId): Promise<Record<string, unknown>> {
  return requestJson(
    `/api/v1/worlds/${encodeURIComponent(worldId)}/export`,
    {
      parse: (input: unknown) => {
        if (typeof input !== 'object' || input === null || Array.isArray(input)) {
          throw new Error('Invalid save bundle response');
        }
        return input as Record<string, unknown>;
      },
    },
  );
}

export async function importWorldSave(bundle: unknown): Promise<WorldSummaryResponse> {
  return requestJson('/api/v1/worlds/import', WorldSummaryResponseSchema, {
    method: 'POST',
    body: JSON.stringify(bundle),
  });
}

export async function getSystemRuntime(): Promise<SystemRuntimeResponse> {
  return requestJson('/api/v1/system/runtime', SystemRuntimeResponseSchema);
}

export async function listAllSaves(): Promise<ListSavesResponse> {
  return requestJson('/api/v1/saves', ListSavesResponseSchema);
}

export async function listWorldSaves(worldId: WorldId): Promise<ListSavesResponse> {
  return requestJson(
    `/api/v1/worlds/${encodeURIComponent(worldId)}/saves`,
    ListSavesResponseSchema,
  );
}

export async function createWorldSave(
  worldId: WorldId,
  payload: CreateWorldSaveRequest,
): Promise<CreateWorldSaveResponse> {
  return requestJson(
    `/api/v1/worlds/${encodeURIComponent(worldId)}/saves`,
    CreateWorldSaveResponseSchema,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
  );
}

export async function loadWorldSave(saveId: SaveId): Promise<WorldSummaryResponse> {
  return requestJson(
    `/api/v1/saves/${encodeURIComponent(saveId)}/load`,
    WorldSummaryResponseSchema,
    {
      method: 'POST',
    },
  );
}

export async function deleteWorldSave(saveId: SaveId): Promise<DeleteWorldSaveResponse> {
  return requestJson(
    `/api/v1/saves/${encodeURIComponent(saveId)}`,
    DeleteWorldSaveResponseSchema,
    {
      method: 'DELETE',
    },
  );
}

export async function updateWorldSettings(
  worldId: WorldId,
  payload: UpdateWorldSettingsRequest,
): Promise<UpdateWorldSettingsResponse> {
  return requestJson(
    `/api/v1/worlds/${encodeURIComponent(worldId)}/settings`,
    UpdateWorldSettingsResponseSchema,
    {
      method: 'PATCH',
      body: JSON.stringify(payload),
    },
  );
}

export async function requestSystemExit(): Promise<SystemExitResponse> {
  try {
    return await requestJson('/api/v1/system/exit', SystemExitResponseSchema, {
      method: 'POST',
    });
  } catch (err) {
    // Re-throw explicit HTTP errors (403 FORBIDDEN, 409 WORLD_BUSY, etc.).
    if (err instanceof ApiClientError) {
      throw err;
    }
    // An early socket reset right after the local process flushes shutdown is expected and safe.
    return { status: 'exiting' };
  }
}
