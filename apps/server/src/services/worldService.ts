import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import {
  CABIN_CLASS4_ORDER,
  CompletedWeekReplaySnapshotSchema,
  DEFAULT_API_AI_RIVAL_COUNT,
  MINUTES_PER_WEEK,
  asAirlineId,
  asAirportId,
  asSaveId,
  asServiceId,
  asSimMinute,
  asWorldId,
  cabinFaresBigIntToStringRecord,
  compareCodepoint,
  computeFleetCommonalityMetrics,
  computeGoldenAngleBrandHex,
  computeSeedHueOffsetMicrodeg,
  createSeededRng,
  deriveTwoCharAirlineCodeFromName,
  getAircraftConfiguredSeats,
  hasRealAircraftPhysics,
  resolveAircraftCabinConfig,
  resolveCarrierPositioningMode,
  resolveEffectiveCabinClass4Capacities,
  resolveEffectiveLegSeatCapacity,
  resolveWorldClockMode,
  type AdvanceWorldRequest,
  type AdvanceWorldResponse,
  type AircraftTypeId,
  type AirlineId,
  type AirportId,
  type AirportSummaryResponse,
  type AmendCommandBatchRequest,
  type AmendCommandBatchResponse,
  type BatchId,
  type CabinClass4,
  type CabinClass4BigIntString,
  type CabinClass4Counts,
  type CabinClass4LoadFactorBps,
  type CancelCommandBatchRequest,
  type CancelCommandBatchResponse,
  type CatalogBundle,
  type CatalogId,
  type CommandBatch,
  type CompletedWeekReplayFlightView,
  type CompletedWeekReplaySnapshot,
  type CreateWorldRequest,
  type CreateWorldSaveRequest,
  type CreateWorldSaveResponse,
  type DefaultCatalogResponse,
  type DeleteWorldSaveResponse,
  type ErrorCode,
  type FleetQuery,
  type FlightLineView,
  type ForecastBatchAmendmentItem,
  type ForecastResponse,
  type GetFleetResponse,
  type GetJobResponse,
  type GetLastWeekReplayResponse,
  type GetReportsResponse,
  type GetWorldFinanceResponse,
  type GetWorldOverviewResponse,
  type JobId,
  type ListAirportsQuery,
  type ListAirportsResponse,
  type ListRoutePairsResponse,
  type ListRoutesQuery,
  type ListRoutesResponse,
  type ListSavesResponse,
  type ListWorldsResponse,
  type OwnPartnershipOfferView,
  type OwnServiceWeeklyTraffic,
  type PendingBaseChangeView,
  type PlanProjectionResponse,
  type PublicPartnershipView,
  type PublicRivalSummary,
  type PublicRivalWeeklySummary,
  type PublicScheduledLegView,
  type PublicServiceWeeklyTraffic,
  type ReportsQuery,
  type RoutePairDetailResponse,
  type RouteServiceView,
  type RouteThroughServiceView,
  type SaveId,
  type SetWorldClockRequest,
  type SetWorldClockResponse,
  type StagedTailTransitionReceipt,
  type SubmitCommandBatchRequest,
  type SubmitCommandBatchResponse,
  type UpdateWorldSettingsRequest,
  type UpdateWorldSettingsResponse,
  type WorldId,
  type WorldSaveSlot,
  type WorldSummaryResponse,
} from '@airline-tycoon/shared';
import { seedInitialRivalNetworks } from '@airline-tycoon/ai';
import {
  ACTIVE_GAME_CATALOG_FIXTURE_PATH,
  PersistenceConflictError,
  PersistenceNotFoundError,
  loadCatalogFixture,
  type PersistedPendingPlanRecord,
  type PersistedWorldSaveRecord,
  type Persistence,
} from '@airline-tycoon/database';
import {
  DEFAULT_BASE_ESTABLISHMENT_COST_CENTS,
  DEFAULT_EXTRA_BASE_WEEKLY_OVERHEAD_CENTS,
  DEFAULT_STARTING_CASH_CENTS,
  RULES_VERSION,
  computeAirlineFleetCommonality,
  computeEarliestUnfrozenTransitionMinute,
  computeEffectivePartnerCap,
  computeTotalEquityCents,
  countActivePartnershipsForAirline,
  forecastCommandBatch,
  formatEventCursor,
  generateProceduralRivalIdentities,
  getAirlineOperatingBaseIds,
  getEffectiveAirlinePolicy,
  getEffectivePremiumnessReputationBps,
  getEffectiveSatisfactionReputationBps,
  getEffectiveStaffProficiencyBps,
  isPartnershipActiveAt,
  materializeAircraftOccurrences,
  resolveTailOperationalState,
  selectGlobalRivalHubsAndCapital,
  serializeCanonicalWorldState,
  sha256Bytes,
  validateWorldStateInvariants,
  type AirlineState,
  type CatalogIndex,
  type InitialAirlineSeed,
  type WorldState,
} from '@airline-tycoon/simulation';
import {
  SaveImportValidationError,
  createPersistedWorld,
  createShadowVaultForPersistence,
  exportWorld,
  importWorld,
  recoverAuthoritativeWorldState,
  type RecoveryNotice,
  type SaveEnvelopePendingPlan,
  type SaveEnvelopeWeeklyReport,
  type ShadowVault,
  type WorldSaveBundle,
} from '../persistence/index.js';
import {
  PlanProjectionCache,
  PlanQueueValidationError,
  PlanQueueValidator,
  type PlanProjectionCacheStats,
} from './planQueueValidator.js';
import {
  buildAirportSummaryProjection,
  buildRolling7dTrafficByService,
  buildRoutePairDetail,
  buildRoutePairsIndex,
  parseLatestTrafficByService,
} from './routePairProjection.js';
import {
  RealtimeClockController,
  buildRolling7dReportViews,
  formatRolling7dFinancialsView,
  type SseStreamCallbacks,
} from '../realtime/index.js';
import {
  FencedWorldAdvanceCoordinator,
  WorldWorkerClient,
  prepareSharedCatalogMatrices,
  resolveDefaultComputePoolSize,
  type SharedCatalogMatricesPayload,
  type TurnCommittedHookContext,
} from '../workers/index.js';
import { emitPerfLog, nowMs, roundMs } from '../telemetry/perf.js';

export const DEFAULT_LOCAL_ACTOR_ID = 'local-player';
export const PLAYER_AIRLINE_ID: AirlineId = asAirlineId('AIRLINE_PLAYER');
export const MAX_ROLLING_AUTOSAVE_SLOTS = 3;

const SERVICE_UTF8_ENCODER = new TextEncoder();

function mapPersistedSaveSlot(record: PersistedWorldSaveRecord): WorldSaveSlot {
  return {
    saveId: record.saveId,
    worldId: record.worldId,
    slotKind: record.slotKind,
    name: record.name,
    airlineName: record.airlineName,
    ...(record.operatingBaseIds !== undefined
      ? { operatingBaseIds: [...record.operatingBaseIds] }
      : {}),
    simMinute: Number(record.simMinute),
    weekNumber: record.weekNumber,
    cashCents: record.cashCents.toString(10),
    fleetCount: record.fleetCount,
    routeCount: record.routeCount,
    pendingPlanCount: record.pendingPlanCount,
    stateVersion: record.stateVersion,
    stateHash: record.stateHash,
    compressedByteLength: record.compressedByteLength,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

export interface MarketIntelAccessPolicy {
  readonly rivalHistoricalRouteTraffic: boolean;
}

/**
 * Policy seam for historical market intelligence (`ADR 0012 §2.4`, DOT T-100 rule):
 * Completed historical per-service route traffic (`departures`, `offeredSeats`, `boardedPassengers`,
 * `loadFactorBps`) and completed-flight loads in `CompletedWeekReplaySnapshot` are public across
 * own, partner, and rival airlines by default, while route financials (`legRevenueCents`,
 * `legOperatingCostCents`, `legContributionCents`), forward bookings, carrier cash/ledgers,
 * rival `aircraftId` tail numbers, and unactivated future plans remain strictly redacted.
 */
export function resolveMarketIntelAccess(
  world: WorldState,
  actorAirlineId: AirlineId,
): MarketIntelAccessPolicy {
  return {
    rivalHistoricalRouteTraffic: world.worldId.length > 0 && actorAirlineId.length > 0,
  };
}

function parseOptionalCabinStrings(raw: unknown): CabinClass4BigIntString | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: Partial<Record<CabinClass4, string>> = {};
  let hasAny = false;
  for (const cls of CABIN_CLASS4_ORDER) {
    const val = obj[cls];
    if (typeof val === 'string' && /^-?[0-9]+$/.test(val)) {
      out[cls] = val;
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

function parseOptionalCabinLoadBps(raw: unknown): CabinClass4LoadFactorBps | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: Partial<Record<CabinClass4, number | null>> = {};
  let hasAny = false;
  for (const cls of CABIN_CLASS4_ORDER) {
    const val = obj[cls];
    if (val === null) {
      out[cls] = null;
      hasAny = true;
    } else if (typeof val === 'number' && Number.isFinite(val)) {
      out[cls] = Math.max(0, Math.min(10_000, Math.round(val)));
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

function parsePublicServiceTrafficList(raw: unknown): PublicServiceWeeklyTraffic[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const items: PublicServiceWeeklyTraffic[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    if (
      typeof rec.serviceId !== 'string' ||
      typeof rec.airlineId !== 'string' ||
      typeof rec.originId !== 'string' ||
      typeof rec.destinationId !== 'string' ||
      typeof rec.departures !== 'number' ||
      typeof rec.offeredSeats !== 'string' ||
      typeof rec.boardedPassengers !== 'string'
    ) {
      continue;
    }
    const offeredSeatsByCabin = parseOptionalCabinStrings(rec.offeredSeatsByCabin);
    const boardedPassengersByCabin = parseOptionalCabinStrings(rec.boardedPassengersByCabin);
    const loadFactorBpsByCabin = parseOptionalCabinLoadBps(rec.loadFactorBpsByCabin);
    items.push({
      serviceId: asServiceId(rec.serviceId),
      airlineId: asAirlineId(rec.airlineId),
      originId: asAirportId(rec.originId),
      destinationId: asAirportId(rec.destinationId),
      departures: rec.departures,
      offeredSeats: rec.offeredSeats,
      boardedPassengers: rec.boardedPassengers,
      loadFactorBps: typeof rec.loadFactorBps === 'number' ? rec.loadFactorBps : null,
      ...(offeredSeatsByCabin !== undefined ? { offeredSeatsByCabin } : {}),
      ...(boardedPassengersByCabin !== undefined ? { boardedPassengersByCabin } : {}),
      ...(loadFactorBpsByCabin !== undefined ? { loadFactorBpsByCabin } : {}),
    });
  }
  return items;
}

function parseOwnServiceTrafficList(raw: unknown): OwnServiceWeeklyTraffic[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const items: OwnServiceWeeklyTraffic[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    if (
      typeof rec.serviceId !== 'string' ||
      typeof rec.airlineId !== 'string' ||
      typeof rec.originId !== 'string' ||
      typeof rec.destinationId !== 'string' ||
      typeof rec.departures !== 'number' ||
      typeof rec.offeredSeats !== 'string' ||
      typeof rec.boardedPassengers !== 'string'
    ) {
      continue;
    }
    const revStr = typeof rec.legRevenueCents === 'string' ? rec.legRevenueCents : '0';
    const ticketRevStr =
      typeof rec.ticketRevenueCents === 'string' ? rec.ticketRevenueCents : undefined;
    const ancillaryRevStr =
      typeof rec.ancillaryRevenueCents === 'string' ? rec.ancillaryRevenueCents : undefined;
    const costStr = typeof rec.legOperatingCostCents === 'string' ? rec.legOperatingCostCents : '0';
    const contribStr = (BigInt(revStr) - BigInt(costStr)).toString(10);
    const offeredSeatsByCabin = parseOptionalCabinStrings(rec.offeredSeatsByCabin);
    const boardedPassengersByCabin = parseOptionalCabinStrings(rec.boardedPassengersByCabin);
    const loadFactorBpsByCabin = parseOptionalCabinLoadBps(rec.loadFactorBpsByCabin);
    const ownRevenueCentsByCabin = parseOptionalCabinStrings(
      rec.ownRevenueCentsByCabin ?? rec.legRevenueCentsByCabin,
    );
    items.push({
      serviceId: asServiceId(rec.serviceId),
      airlineId: asAirlineId(rec.airlineId),
      originId: asAirportId(rec.originId),
      destinationId: asAirportId(rec.destinationId),
      departures: rec.departures,
      offeredSeats: rec.offeredSeats,
      boardedPassengers: rec.boardedPassengers,
      loadFactorBps: typeof rec.loadFactorBps === 'number' ? rec.loadFactorBps : null,
      ...(offeredSeatsByCabin !== undefined ? { offeredSeatsByCabin } : {}),
      ...(boardedPassengersByCabin !== undefined ? { boardedPassengersByCabin } : {}),
      ...(loadFactorBpsByCabin !== undefined ? { loadFactorBpsByCabin } : {}),
      legRevenueCents: revStr,
      ...(ticketRevStr !== undefined ? { ticketRevenueCents: ticketRevStr } : {}),
      ...(ancillaryRevStr !== undefined ? { ancillaryRevenueCents: ancillaryRevStr } : {}),
      legOperatingCostCents: costStr,
      legContributionCents: contribStr,
      ...(ownRevenueCentsByCabin !== undefined ? { ownRevenueCentsByCabin } : {}),
    });
  }
  return items;
}

function extractLightweightWorldPlayerPreview(stateJson: unknown): {
  readonly airlineName: string;
  readonly operatingBaseIds: AirportId[];
  readonly cashCents: string;
  readonly fleetCount: number;
  readonly routeCount: number;
} | null {
  if (typeof stateJson !== 'object' || stateJson === null || Array.isArray(stateJson)) {
    return null;
  }
  const root = stateJson as Record<string, unknown>;
  const airlinesObj = root.airlines;
  if (typeof airlinesObj !== 'object' || airlinesObj === null || Array.isArray(airlinesObj)) {
    return null;
  }
  let playerAirlineId = '';
  let airlineName = '';
  let operatingBaseIds: AirportId[] = [];
  let cashCents = '0';

  for (const [id, rawAirline] of Object.entries(airlinesObj as Record<string, unknown>)) {
    if (typeof rawAirline !== 'object' || rawAirline === null || Array.isArray(rawAirline)) {
      continue;
    }
    const rec = rawAirline as Record<string, unknown>;
    if (rec.isHuman === true) {
      playerAirlineId = id;
      airlineName = typeof rec.name === 'string' ? rec.name : id;
      if (Array.isArray(rec.operatingBaseIds) && rec.operatingBaseIds.length > 0) {
        operatingBaseIds = rec.operatingBaseIds
          .filter((b): b is string => typeof b === 'string' && b.length > 0)
          .map((b) => asAirportId(b));
      } else if (typeof rec.homeAirportId === 'string' && rec.homeAirportId.length > 0) {
        operatingBaseIds = [asAirportId(rec.homeAirportId)];
      }
      if (typeof rec.ledger === 'object' && rec.ledger !== null && !Array.isArray(rec.ledger)) {
        const rawCash = (rec.ledger as Record<string, unknown>).cash;
        if (typeof rawCash === 'string' && /^-?[0-9]+$/.test(rawCash)) {
          cashCents = rawCash;
        } else if (typeof rawCash === 'number' && Number.isFinite(rawCash)) {
          cashCents = String(Math.trunc(rawCash));
        }
      }
      break;
    }
  }
  if (!playerAirlineId) {
    return null;
  }

  let fleetCount = 0;
  if (typeof root.fleet === 'object' && root.fleet !== null && !Array.isArray(root.fleet)) {
    for (const rawAc of Object.values(root.fleet as Record<string, unknown>)) {
      if (typeof rawAc === 'object' && rawAc !== null && !Array.isArray(rawAc)) {
        const ac = rawAc as Record<string, unknown>;
        if (ac.ownerAirlineId === playerAirlineId && ac.lifecycle !== 'sold') {
          fleetCount += 1;
        }
      }
    }
  }

  let routeCount = 0;
  if (
    typeof root.services === 'object' &&
    root.services !== null &&
    !Array.isArray(root.services)
  ) {
    for (const rawSvc of Object.values(root.services as Record<string, unknown>)) {
      if (typeof rawSvc === 'object' && rawSvc !== null && !Array.isArray(rawSvc)) {
        const svc = rawSvc as Record<string, unknown>;
        if (svc.airlineId === playerAirlineId && svc.lifecycle !== 'discontinued') {
          routeCount += 1;
        }
      }
    }
  }

  return {
    airlineName,
    operatingBaseIds,
    cashCents,
    fleetCount,
    routeCount,
  };
}

export const RIVAL_AI_SEEDS: readonly { readonly id: AirlineId; readonly name: string }[] = [
  { id: asAirlineId('AIRLINE_AI_1'), name: 'Meridian Aero' },
  { id: asAirlineId('AIRLINE_AI_2'), name: 'Solaris Jet' },
  { id: asAirlineId('AIRLINE_AI_3'), name: 'Borealis Air' },
  { id: asAirlineId('AIRLINE_AI_4'), name: 'Pacifica Express' },
  { id: asAirlineId('AIRLINE_AI_5'), name: 'Continental Sky' },
] as const;

export class ApiHttpError extends Error {
  public readonly statusCode: number;
  public readonly code: ErrorCode;
  public readonly details?: Record<string, unknown>;
  public readonly params?: Record<string, string | number | boolean>;

  public constructor(params: {
    readonly statusCode: number;
    readonly code: ErrorCode;
    readonly message: string;
    readonly details?: Record<string, unknown>;
    readonly params?: Record<string, string | number | boolean>;
  }) {
    super(params.message);
    this.name = 'ApiHttpError';
    this.statusCode = params.statusCode;
    this.code = params.code;
    if (params.details !== undefined) {
      this.details = params.details;
    }
    if (params.params !== undefined) {
      this.params = params.params;
    }
  }
}

export interface WorldServiceOptions {
  readonly persistence: Persistence;
  readonly localActorId?: string;
  readonly defaultCatalog?: { readonly bundle: CatalogBundle; readonly contentHash: string };
  readonly coordinator?: FencedWorldAdvanceCoordinator;
  readonly shadowVault?: ShadowVault;
  readonly recoveryNotice?: RecoveryNotice | null;
  readonly logger?: FastifyBaseLogger;
  readonly marketIntelPolicy?: (world: WorldState, actorAirlineId: AirlineId) => MarketIntelAccessPolicy;
  readonly realtimeBatchIntervalMs?: number;
  readonly realtimeCheckpointIntervalMs?: number;
  readonly realtimeSseHeartbeatIntervalMs?: number;
}

interface CatalogResolvePerf {
  readonly catalogLoadAndZodMs: number;
  readonly catalogIndexBuildMs: number;
  readonly odPoolSpawnMs: number;
  readonly odMatrixComputeMs: number;
  readonly dbReadAndParseMs: number;
  readonly dbPersistMs: number;
  readonly cacheHit: boolean;
  readonly diskCacheHit?: boolean;
}

interface PreparedCatalogCacheEntry {
  readonly catalogIndex: CatalogIndex;
  readonly sharedMatrices: SharedCatalogMatricesPayload | undefined;
}

interface VerifiedWorldReadCacheEntry {
  readonly version: number;
  readonly eventCursor: string;
  readonly state: WorldState;
  readonly catalog: CatalogIndex;
}

interface CachedCanonicalStateBuffer {
  readonly version: number;
  readonly eventCursor: string;
  readonly stateHash: string;
  readonly bytes: Uint8Array;
}

const MAX_VERIFIED_WORLD_READ_CACHE = 16;

export class WorldService {
  private readonly persistence: Persistence;
  private readonly localActorId: string;
  private readonly shadowVault: ShadowVault;
  private readonly recoveryNotice: RecoveryNotice | null;
  private readonly logger: FastifyBaseLogger | undefined;
  private readonly coordinator: FencedWorldAdvanceCoordinator;
  private readonly inFlightJobs = new Set<Promise<void>>();
  private readonly inFlightJobsById = new Map<JobId, Promise<void>>();
  private readonly catalogIndexCache = new Map<string, PreparedCatalogCacheEntry>();
  private readonly catalogSha256ByKey = new Map<string, string>();
  private readonly catalogPrepareInFlight = new Map<string, Promise<PreparedCatalogCacheEntry>>();
  private readonly persistedCatalogById = new Map<
    CatalogId,
    { readonly bundle: CatalogBundle; readonly contentHash: string }
  >();
  private prewarmTimer: ReturnType<typeof setImmediate> | null = null;
  private prewarmPromise: Promise<void> | null = null;
  private readonly verifiedReadCache = new Map<WorldId, VerifiedWorldReadCacheEntry>();
  private readonly latestCanonicalBuffers = new Map<WorldId, CachedCanonicalStateBuffer>();
  private readonly planProjectionCache = new PlanProjectionCache(32);
  private readonly worldMutationLocks = new Map<WorldId, Promise<unknown>>();
  private readonly realtimeController: RealtimeClockController;
  private readonly marketIntelPolicy: (
    world: WorldState,
    actorAirlineId: AirlineId,
  ) => MarketIntelAccessPolicy;
  private defaultCatalogCache: { readonly bundle: CatalogBundle; readonly contentHash: string } | null;
  private closing = false;
  private closePromise: Promise<void> | null = null;

  public constructor(options: WorldServiceOptions) {
    this.persistence = options.persistence;
    this.localActorId = options.localActorId ?? DEFAULT_LOCAL_ACTOR_ID;
    this.defaultCatalogCache = options.defaultCatalog ?? null;
    this.shadowVault = options.shadowVault ?? createShadowVaultForPersistence(options.persistence);
    this.recoveryNotice = options.recoveryNotice ?? null;
    this.logger = options.logger;
    this.marketIntelPolicy = options.marketIntelPolicy ?? resolveMarketIntelAccess;
    const computePoolSize = resolveDefaultComputePoolSize();
    this.coordinator =
      options.coordinator ??
      new FencedWorldAdvanceCoordinator({
        repo: options.persistence.worlds,
        workerClient: new WorldWorkerClient({
          computePoolSize,
        }),
        shadowVault: this.shadowVault,
        onTurnCommitted: (ctx) => this.handleTurnCommitted(ctx),
        ...(options.logger ? { logger: options.logger } : {}),
        ...(options.defaultCatalog ? { catalogBundles: [options.defaultCatalog.bundle] } : {}),
      });
    if (options.coordinator) {
      options.coordinator.setOnTurnCommitted((ctx) => this.handleTurnCommitted(ctx));
    }
    this.coordinator.setSharedCatalogMatricesResolver(async (bundle) => {
      const key = `${bundle.catalogId}@${bundle.version}`;
      const sha256 =
        this.catalogSha256ByKey.get(key) ??
        (this.defaultCatalogCache &&
        this.defaultCatalogCache.bundle.catalogId === bundle.catalogId &&
        this.defaultCatalogCache.bundle.version === bundle.version
          ? this.defaultCatalogCache.contentHash
          : undefined);
      const prepared = await this.getOrCreateCatalogIndexWithPerf(bundle, sha256);
      return prepared.sharedMatrices;
    });
    this.realtimeController = new RealtimeClockController({
      persistence: this.persistence,
      shadowVault: this.shadowVault,
      coordinator: this.coordinator,
      marketIntelPolicy: this.marketIntelPolicy,
      createHttpError: (shape) => new ApiHttpError(shape),
      onLiveStateUpdated: ({
        worldId,
        liveVersion,
        eventCursor,
        state,
        catalog,
        canonicalCheckpoint,
      }) => {
        this.rememberVerifiedWorldState(worldId, liveVersion, eventCursor, state, catalog);
        if (canonicalCheckpoint) {
          this.rememberCanonicalBuffer(worldId, {
            version: liveVersion,
            eventCursor,
            stateHash: canonicalCheckpoint.stateHash,
            bytes: canonicalCheckpoint.bytes,
          });
        }
      },
      onWeekClosedCommitted: (ctx) => this.handleTurnCommitted(ctx),
      ...(options.logger ? { logger: options.logger } : {}),
      ...(options.realtimeBatchIntervalMs !== undefined
        ? { batchIntervalMs: options.realtimeBatchIntervalMs }
        : {}),
      ...(options.realtimeCheckpointIntervalMs !== undefined
        ? { checkpointIntervalMs: options.realtimeCheckpointIntervalMs }
        : {}),
      ...(options.realtimeSseHeartbeatIntervalMs !== undefined
        ? { sseHeartbeatIntervalMs: options.realtimeSseHeartbeatIntervalMs }
        : {}),
    });
  }

  private rememberCanonicalBuffer(
    worldId: WorldId,
    entry: CachedCanonicalStateBuffer,
  ): void {
    this.latestCanonicalBuffers.delete(worldId);
    if (this.latestCanonicalBuffers.size >= MAX_VERIFIED_WORLD_READ_CACHE) {
      const oldest = this.latestCanonicalBuffers.keys().next().value;
      if (oldest !== undefined) {
        this.latestCanonicalBuffers.delete(oldest);
      }
    }
    this.latestCanonicalBuffers.set(worldId, entry);
  }

  private async snapshotWeeklyReportsForSave(
    worldId: WorldId,
  ): Promise<readonly SaveEnvelopeWeeklyReport[]> {
    const persistedReports = await this.persistence.worlds.listWeeklyReports(worldId);
    return persistedReports.map((r) => ({
      week: r.week,
      airlineId: r.airlineId,
      metricsJson:
        typeof r.metricsJson === 'object' &&
        r.metricsJson !== null &&
        !Array.isArray(r.metricsJson)
          ? (r.metricsJson as Record<string, unknown>)
          : {},
    }));
  }

  private withWorldMutationLock<T>(worldId: WorldId, fn: () => Promise<T>): Promise<T> {
    const prev = this.worldMutationLocks.get(worldId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    this.worldMutationLocks.set(worldId, settled);
    void settled.finally(() => {
      if (this.worldMutationLocks.get(worldId) === settled) {
        this.worldMutationLocks.delete(worldId);
      }
    });
    return next;
  }

  public getPlanProjectionCacheStats(): PlanProjectionCacheStats {
    return this.planProjectionCache.stats();
  }

  public invalidatePlanProjectionCache(worldId: WorldId): void {
    this.planProjectionCache.invalidateWorld(worldId);
  }

  private getOrEncodeCanonicalBuffer(
    worldId: WorldId,
    version: number,
    eventCursor: string,
    state: WorldState,
  ): { readonly canonicalStateBytes: Uint8Array; readonly stateHash: string } {
    const cachedBuffer = this.latestCanonicalBuffers.get(worldId);
    if (
      cachedBuffer &&
      cachedBuffer.version === version &&
      cachedBuffer.eventCursor === eventCursor
    ) {
      return {
        canonicalStateBytes: cachedBuffer.bytes,
        stateHash: cachedBuffer.stateHash,
      };
    }
    const canonicalJson = serializeCanonicalWorldState(state);
    const canonicalStateBytes = SERVICE_UTF8_ENCODER.encode(canonicalJson);
    const stateHash = sha256Bytes(canonicalStateBytes);
    this.rememberCanonicalBuffer(worldId, {
      version,
      eventCursor,
      stateHash,
      bytes: canonicalStateBytes,
    });
    return { canonicalStateBytes, stateHash };
  }

  private async readVerifiedLastWeekReplay(
    worldId: WorldId,
  ): Promise<CompletedWeekReplaySnapshot | null> {
    const row = await this.persistence.worlds.getLastWeekReplay(worldId);
    if (!row) {
      return null;
    }
    const parsed = CompletedWeekReplaySnapshotSchema.safeParse(row.payloadJson);
    return parsed.success ? parsed.data : null;
  }

  private async syncMidTurnWorldVaultSnapshot(params: {
    readonly worldId: WorldId;
    readonly version: number;
    readonly eventCursor: string;
    readonly planQueueRevision: number;
    readonly state: WorldState;
  }): Promise<void> {
    const { canonicalStateBytes, stateHash } = this.getOrEncodeCanonicalBuffer(
      params.worldId,
      params.version,
      params.eventCursor,
      params.state,
    );
    const pendingRows = await this.persistence.worlds.listPendingPlans(
      params.worldId,
      params.version,
    );
    const pendingPlans: SaveEnvelopePendingPlan[] = pendingRows.map((p) => ({
      batch: p.batch,
      queueOrder: p.queueOrder,
      planRevision: p.planRevision,
      idempotencyKey: p.idempotencyKey,
      label: p.label,
    }));
    const lastWeekReplay = await this.readVerifiedLastWeekReplay(params.worldId);
    await this.shadowVault.writeWorldSnapshot({
      worldId: params.worldId,
      version: params.version,
      planQueueRevision: params.planQueueRevision,
      pendingPlans,
      lastWeekReplay,
      stateHash,
      canonicalStateBytes,
    });
  }

  private async handleTurnCommitted(ctx: TurnCommittedHookContext): Promise<void> {
    const { world, stateHash, canonicalStateBytes, playerSaveSummary } = ctx;
    this.planProjectionCache.invalidateWorld(world.id);
    this.rememberCanonicalBuffer(world.id, {
      version: world.currentVersion,
      eventCursor: world.eventCursor,
      stateHash,
      bytes: canonicalStateBytes,
    });

    if (!world.autosaveEnabled) {
      return;
    }

    let summary = playerSaveSummary;
    if (!summary) {
      const recovered = await recoverAuthoritativeWorldState({
        repo: this.persistence.worlds,
        worldId: world.id,
      });
      const player = this.findPlayerAirline(recovered.state);
      let fleetCount = 0;
      for (const ac of Object.values(recovered.state.fleet)) {
        if (ac.ownerAirlineId === player.id && ac.lifecycle !== 'sold') {
          fleetCount += 1;
        }
      }
      let routeCount = 0;
      for (const svc of Object.values(recovered.state.services)) {
        if (svc.airlineId === player.id && svc.lifecycle !== 'discontinued') {
          routeCount += 1;
        }
      }
      summary = {
        airlineName: player.name,
        operatingBaseIds: [...getAirlineOperatingBaseIds(player)],
        cashCents: player.ledger.cash.toString(10),
        fleetCount,
        routeCount,
      };
    }

    const weekNumber = Math.floor(Number(world.simMinute) / MINUTES_PER_WEEK);
    const saveId = asSaveId(
      `auto-${world.id}-v${String(world.currentVersion)}-${randomUUID().slice(0, 8)}`,
    );
    const now = new Date();
    const nowIso = now.toISOString();
    const weeklyReports = await this.snapshotWeeklyReportsForSave(world.id);
    const lastWeekReplay = await this.readVerifiedLastWeekReplay(world.id);

    const receipt = await this.shadowVault.writeWorldSaveEnvelope({
      saveId,
      worldId: world.id,
      slotKind: 'autosave',
      name: `Week ${String(weekNumber)}`,
      airlineName: summary.airlineName,
      ...(summary.operatingBaseIds !== undefined
        ? { operatingBaseIds: summary.operatingBaseIds }
        : {}),
      simMinute: world.simMinute,
      weekNumber,
      cashCents: BigInt(summary.cashCents),
      fleetCount: summary.fleetCount,
      routeCount: summary.routeCount,
      stateVersion: world.currentVersion,
      planQueueRevision: 0,
      stateHash,
      createdAtIso: nowIso,
      updatedAtIso: nowIso,
      canonicalStateBytes,
      weeklyReports,
      pendingPlans: [],
      lastWeekReplay,
    });

    await this.persistence.worlds.upsertWorldSave({
      saveId,
      worldId: world.id,
      slotKind: 'autosave',
      name: `Week ${String(weekNumber)}`,
      airlineName: summary.airlineName,
      ...(summary.operatingBaseIds !== undefined
        ? { operatingBaseIds: summary.operatingBaseIds }
        : {}),
      simMinute: world.simMinute,
      weekNumber,
      cashCents: BigInt(summary.cashCents),
      fleetCount: summary.fleetCount,
      routeCount: summary.routeCount,
      pendingPlanCount: 0,
      stateVersion: world.currentVersion,
      stateHash,
      compressedByteLength: receipt.compressedBytes,
      createdAt: now,
      updatedAt: now,
      updateLastManualSaveVersion: false,
    });

    const prunedIds = await this.persistence.worlds.pruneAutosaveSlots(
      world.id,
      MAX_ROLLING_AUTOSAVE_SLOTS,
    );
    for (const prunedId of prunedIds) {
      await this.shadowVault.deleteSaveBlob(prunedId);
    }

    await this.persistence.checkpoint();
  }

  public getShadowVault(): ShadowVault {
    return this.shadowVault;
  }

  public getRecoveryNotice(): RecoveryNotice | null {
    return this.recoveryNotice;
  }

  private getDefaultCatalogWithPerf(): {
    readonly bundle: CatalogBundle;
    readonly contentHash: string;
    readonly catalogLoadAndZodMs: number;
  } {
    if (!this.defaultCatalogCache) {
      const tLoad = nowMs();
      this.defaultCatalogCache = loadCatalogFixture(ACTIVE_GAME_CATALOG_FIXTURE_PATH);
      const catalogLoadAndZodMs = roundMs(nowMs() - tLoad);
      this.coordinator.registerCatalogBundle(this.defaultCatalogCache.bundle);
      return { ...this.defaultCatalogCache, catalogLoadAndZodMs };
    }
    return { ...this.defaultCatalogCache, catalogLoadAndZodMs: 0 };
  }

  private getDefaultCatalog(): { readonly bundle: CatalogBundle; readonly contentHash: string } {
    const res = this.getDefaultCatalogWithPerf();
    return { bundle: res.bundle, contentHash: res.contentHash };
  }

  public getDefaultCatalogSummary(): DefaultCatalogResponse {
    const { bundle } = this.getDefaultCatalog();
    return {
      catalogId: bundle.catalogId,
      version: bundle.version,
      airports: bundle.airports,
      aircraftTypes: bundle.aircraftTypes,
    };
  }

  /**
   * Triggers a non-blocking asynchronous pre-warm of the active default catalog on live server
   * startup so the first `POST /worlds` or `GET /worlds/:id` hits warm in-memory SharedArrayBuffers.
   * Deduplicated via `catalogPrepareInFlight` so concurrent requests share the same warm-up work.
   */
  public startBackgroundCatalogPrewarm(): void {
    if (this.closing || this.prewarmPromise !== null || this.prewarmTimer !== null) {
      return;
    }
    this.prewarmTimer = setImmediate(() => {
      this.prewarmTimer = null;
      if (this.closing) {
        return;
      }
      this.prewarmPromise = (async () => {
        try {
          const def = this.getDefaultCatalogWithPerf();
          await this.getOrCreateCatalogIndexWithPerf(def.bundle, def.contentHash);
        } catch (err) {
          this.logger?.warn(
            { err: err instanceof Error ? err.message : String(err) },
            'Background catalog matrix pre-warm failed (will compute on first request)',
          );
        }
      })();
    });
  }

  private async getOrCreateCatalogIndexWithPerf(
    bundle: CatalogBundle,
    catalogSha256?: string,
  ): Promise<{
    readonly catalogIndex: CatalogIndex;
    readonly sharedMatrices: SharedCatalogMatricesPayload | undefined;
    readonly catalogIndexBuildMs: number;
    readonly odPoolSpawnMs: number;
    readonly odMatrixComputeMs: number;
    readonly cacheHit: boolean;
    readonly diskCacheHit: boolean;
  }> {
    const key = `${bundle.catalogId}@${bundle.version}`;
    if (catalogSha256) {
      this.catalogSha256ByKey.set(key, catalogSha256);
    }
    const existing = this.catalogIndexCache.get(key);
    if (existing) {
      if (existing.sharedMatrices) {
        this.coordinator.registerSharedCatalogMatrices(
          bundle.catalogId,
          bundle.version,
          existing.sharedMatrices,
        );
      }
      return {
        catalogIndex: existing.catalogIndex,
        sharedMatrices: existing.sharedMatrices,
        catalogIndexBuildMs: 0,
        odPoolSpawnMs: 0,
        odMatrixComputeMs: 0,
        cacheHit: true,
        diskCacheHit: false,
      };
    }

    const inFlight = this.catalogPrepareInFlight.get(key);
    if (inFlight) {
      const tWait = nowMs();
      const entry = await inFlight;
      return {
        catalogIndex: entry.catalogIndex,
        sharedMatrices: entry.sharedMatrices,
        catalogIndexBuildMs: 0,
        odPoolSpawnMs: 0,
        odMatrixComputeMs: roundMs(nowMs() - tWait),
        cacheHit: true,
        diskCacheHit: false,
      };
    }

    let perfOut = {
      catalogIndexBuildMs: 0,
      odPoolSpawnMs: 0,
      odMatrixComputeMs: 0,
      cacheHit: false,
      diskCacheHit: false,
    };

    const effectiveSha = catalogSha256 ?? this.catalogSha256ByKey.get(key);
    const preparePromise = Promise.resolve().then((): PreparedCatalogCacheEntry => {
      const prepared = prepareSharedCatalogMatrices(bundle, RULES_VERSION, {
        ...(effectiveSha ? { catalogSha256: effectiveSha } : {}),
        ...(this.logger ? { logger: this.logger } : {}),
      });
      perfOut = {
        catalogIndexBuildMs: prepared.perf.catalogIndexBuildMs,
        odPoolSpawnMs: prepared.perf.odPoolSpawnMs,
        odMatrixComputeMs: prepared.perf.odMatrixComputeMs,
        cacheHit: prepared.perf.cacheHit,
        diskCacheHit: Boolean(prepared.perf.diskCacheHit),
      };
      const entry: PreparedCatalogCacheEntry = {
        catalogIndex: prepared.catalog,
        sharedMatrices: prepared.sharedMatrices,
      };
      this.catalogIndexCache.set(key, entry);
      if (prepared.sharedMatrices) {
        this.coordinator.registerSharedCatalogMatrices(
          bundle.catalogId,
          bundle.version,
          prepared.sharedMatrices,
        );
      }
      return entry;
    });

    this.catalogPrepareInFlight.set(key, preparePromise);
    try {
      const entry = await preparePromise;
      return {
        catalogIndex: entry.catalogIndex,
        sharedMatrices: entry.sharedMatrices,
        catalogIndexBuildMs: roundMs(perfOut.catalogIndexBuildMs),
        odPoolSpawnMs: roundMs(perfOut.odPoolSpawnMs),
        odMatrixComputeMs: roundMs(perfOut.odMatrixComputeMs),
        cacheHit: perfOut.cacheHit,
        diskCacheHit: perfOut.diskCacheHit,
      };
    } finally {
      this.catalogPrepareInFlight.delete(key);
    }
  }

  private rememberVerifiedWorldState(
    worldId: WorldId,
    version: number,
    eventCursor: string,
    state: WorldState,
    catalog: CatalogIndex,
  ): void {
    this.verifiedReadCache.delete(worldId);
    if (this.verifiedReadCache.size >= MAX_VERIFIED_WORLD_READ_CACHE) {
      const oldest = this.verifiedReadCache.keys().next().value;
      if (oldest !== undefined) {
        this.verifiedReadCache.delete(oldest);
      }
    }
    this.verifiedReadCache.set(worldId, { version, eventCursor, state, catalog });
  }

  private async ensureCatalogAvailableWithPerf(
    requestedCatalogId?: CatalogId,
  ): Promise<{
    readonly bundle: CatalogBundle;
    readonly catalogIndex: CatalogIndex;
    readonly perf: CatalogResolvePerf;
  }> {
    let catalogLoadAndZodMs = 0;
    let dbReadAndParseMs = 0;
    let dbPersistMs = 0;

    if (requestedCatalogId) {
      const memoized = this.persistedCatalogById.get(requestedCatalogId);
      if (memoized) {
        this.coordinator.registerCatalogBundle(memoized.bundle);
        const idx = await this.getOrCreateCatalogIndexWithPerf(
          memoized.bundle,
          memoized.contentHash,
        );
        return {
          bundle: memoized.bundle,
          catalogIndex: idx.catalogIndex,
          perf: {
            catalogLoadAndZodMs,
            catalogIndexBuildMs: idx.catalogIndexBuildMs,
            odPoolSpawnMs: idx.odPoolSpawnMs,
            odMatrixComputeMs: idx.odMatrixComputeMs,
            dbReadAndParseMs: 0,
            dbPersistMs: 0,
            cacheHit: idx.cacheHit,
            diskCacheHit: idx.diskCacheHit,
          },
        };
      }
      const tRead = nowMs();
      const existing = await this.persistence.worlds.getCatalogBundle(requestedCatalogId);
      dbReadAndParseMs += nowMs() - tRead;
      if (existing) {
        this.persistedCatalogById.set(requestedCatalogId, existing);
        this.coordinator.registerCatalogBundle(existing.bundle);
        const idx = await this.getOrCreateCatalogIndexWithPerf(
          existing.bundle,
          existing.contentHash,
        );
        return {
          bundle: existing.bundle,
          catalogIndex: idx.catalogIndex,
          perf: {
            catalogLoadAndZodMs,
            catalogIndexBuildMs: idx.catalogIndexBuildMs,
            odPoolSpawnMs: idx.odPoolSpawnMs,
            odMatrixComputeMs: idx.odMatrixComputeMs,
            dbReadAndParseMs: roundMs(dbReadAndParseMs),
            dbPersistMs: roundMs(dbPersistMs),
            cacheHit: idx.cacheHit,
            diskCacheHit: idx.diskCacheHit,
          },
        };
      }
      const def = this.getDefaultCatalogWithPerf();
      catalogLoadAndZodMs += def.catalogLoadAndZodMs;
      if (def.bundle.catalogId === requestedCatalogId) {
        const tUpsert = nowMs();
        await this.persistence.worlds.upsertCatalog(def.bundle, def.contentHash);
        dbPersistMs += nowMs() - tUpsert;
        this.persistedCatalogById.set(def.bundle.catalogId, def);
        const idx = await this.getOrCreateCatalogIndexWithPerf(def.bundle, def.contentHash);
        return {
          bundle: def.bundle,
          catalogIndex: idx.catalogIndex,
          perf: {
            catalogLoadAndZodMs: roundMs(catalogLoadAndZodMs),
            catalogIndexBuildMs: idx.catalogIndexBuildMs,
            odPoolSpawnMs: idx.odPoolSpawnMs,
            odMatrixComputeMs: idx.odMatrixComputeMs,
            dbReadAndParseMs: roundMs(dbReadAndParseMs),
            dbPersistMs: roundMs(dbPersistMs),
            cacheHit: idx.cacheHit,
            diskCacheHit: idx.diskCacheHit,
          },
        };
      }
      throw new ApiHttpError({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: `Catalog "${requestedCatalogId}" not found`,
        details: { catalogId: requestedCatalogId },
      });
    }

    const def = this.getDefaultCatalogWithPerf();
    catalogLoadAndZodMs += def.catalogLoadAndZodMs;
    if (!this.persistedCatalogById.has(def.bundle.catalogId)) {
      const tRead = nowMs();
      const existing = await this.persistence.worlds.getCatalogBundle(def.bundle.catalogId);
      dbReadAndParseMs += nowMs() - tRead;
      if (!existing) {
        const tUpsert = nowMs();
        await this.persistence.worlds.upsertCatalog(def.bundle, def.contentHash);
        dbPersistMs += nowMs() - tUpsert;
      }
      this.persistedCatalogById.set(def.bundle.catalogId, existing ?? def);
    }
    this.coordinator.registerCatalogBundle(def.bundle);
    const idx = await this.getOrCreateCatalogIndexWithPerf(def.bundle, def.contentHash);
    return {
      bundle: def.bundle,
      catalogIndex: idx.catalogIndex,
      perf: {
        catalogLoadAndZodMs: roundMs(catalogLoadAndZodMs),
        catalogIndexBuildMs: idx.catalogIndexBuildMs,
        odPoolSpawnMs: idx.odPoolSpawnMs,
        odMatrixComputeMs: idx.odMatrixComputeMs,
        dbReadAndParseMs: roundMs(dbReadAndParseMs),
        dbPersistMs: roundMs(dbPersistMs),
        cacheHit: idx.cacheHit,
        diskCacheHit: idx.diskCacheHit,
      },
    };
  }

  private async ensureCatalogAvailable(
    requestedCatalogId?: CatalogId,
  ): Promise<{ readonly bundle: CatalogBundle; readonly catalogIndex: CatalogIndex }> {
    const res = await this.ensureCatalogAvailableWithPerf(requestedCatalogId);
    return { bundle: res.bundle, catalogIndex: res.catalogIndex };
  }

  private findPlayerAirline(state: WorldState): AirlineState {
    const human = Object.values(state.airlines).find((a) => a.isHuman);
    if (!human) {
      throw new ApiHttpError({
        statusCode: 500,
        code: 'INTERNAL_ERROR',
        message: `World "${state.worldId}" has no human player airline`,
      });
    }
    return human;
  }

  private async assertOwnedWorldRecord(worldId: WorldId) {
    const world = await this.persistence.worlds.getWorld(worldId);
    if (!world) {
      throw new ApiHttpError({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: `World "${worldId}" not found`,
        details: { worldId },
      });
    }
    if (world.ownerId !== this.localActorId) {
      throw new ApiHttpError({
        statusCode: 403,
        code: 'FORBIDDEN',
        message: `Actor "${this.localActorId}" does not own world "${worldId}"`,
        details: { worldId },
      });
    }
    return world;
  }

  private async resolveCatalogForWorldRecordWithPerf(catalogId: CatalogId): Promise<{
    readonly catalog: CatalogIndex;
    readonly dbReadAndParseMs: number;
    readonly catalogIndexBuildMs: number;
    readonly odPoolSpawnMs: number;
    readonly odMatrixComputeMs: number;
    readonly cacheHit: boolean;
    readonly diskCacheHit: boolean;
  }> {
    const def = this.defaultCatalogCache;
    if (def && def.bundle.catalogId === catalogId) {
      const idx = await this.getOrCreateCatalogIndexWithPerf(def.bundle, def.contentHash);
      return {
        catalog: idx.catalogIndex,
        dbReadAndParseMs: 0,
        catalogIndexBuildMs: idx.catalogIndexBuildMs,
        odPoolSpawnMs: idx.odPoolSpawnMs,
        odMatrixComputeMs: idx.odMatrixComputeMs,
        cacheHit: idx.cacheHit,
        diskCacheHit: idx.diskCacheHit,
      };
    }
    const tRead = nowMs();
    const persisted = await this.persistence.worlds.getCatalogBundle(catalogId);
    const dbReadAndParseMs = roundMs(nowMs() - tRead);
    if (!persisted) {
      throw new ApiHttpError({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: `Catalog "${catalogId}" not found`,
        details: { catalogId },
      });
    }
    this.coordinator.registerCatalogBundle(persisted.bundle);
    const idx = await this.getOrCreateCatalogIndexWithPerf(
      persisted.bundle,
      persisted.contentHash,
    );
    return {
      catalog: idx.catalogIndex,
      dbReadAndParseMs,
      catalogIndexBuildMs: idx.catalogIndexBuildMs,
      odPoolSpawnMs: idx.odPoolSpawnMs,
      odMatrixComputeMs: idx.odMatrixComputeMs,
      cacheHit: idx.cacheHit,
      diskCacheHit: idx.diskCacheHit,
    };
  }

  private async resolveCatalogForWorldRecord(catalogId: CatalogId): Promise<CatalogIndex> {
    const res = await this.resolveCatalogForWorldRecordWithPerf(catalogId);
    return res.catalog;
  }

  private async loadOwnedWorld(worldId: WorldId) {
    const totalStart = nowMs();
    const tWorld = nowMs();
    const world = await this.assertOwnedWorldRecord(worldId);
    const worldRowMs = nowMs() - tWorld;

    const resident = this.realtimeController.getResidentView(worldId);
    if (resident) {
      const playerAirline = this.findPlayerAirline(resident.state);
      return {
        world: resident.world,
        state: resident.state,
        catalog: resident.catalog,
        playerAirline,
      };
    }

    const cached = this.verifiedReadCache.get(worldId);
    if (
      cached &&
      cached.version === world.currentVersion &&
      cached.eventCursor === world.eventCursor
    ) {
      const playerAirline = this.findPlayerAirline(cached.state);
      return {
        world,
        state: cached.state,
        catalog: cached.catalog,
        playerAirline,
      };
    }

    const catRes = await this.resolveCatalogForWorldRecordWithPerf(world.catalogId);
    const recovered = await recoverAuthoritativeWorldState({
      repo: this.persistence.worlds,
      worldId,
      catalog: catRes.catalog,
    });
    this.rememberVerifiedWorldState(
      worldId,
      recovered.world.currentVersion,
      recovered.world.eventCursor,
      recovered.state,
      recovered.catalog,
    );

    emitPerfLog({
      logger: this.logger,
      perfOp: 'world.load',
      totalMs: nowMs() - totalStart,
      stagesMs: {
        catalogLoadAndZodMs: 0,
        catalogIndexBuildMs: catRes.catalogIndexBuildMs + recovered.perf.catalogIndexBuildMs,
        odPoolSpawnMs: catRes.odPoolSpawnMs,
        odMatrixComputeMs: catRes.odMatrixComputeMs,
        initialWorldSeedMs: 0,
        dbReadAndParseMs: worldRowMs + catRes.dbReadAndParseMs + recovered.perf.dbReadAndParseMs,
        workerHydrateMs: 0,
        stateHashMs: recovered.perf.stateHashMs,
        dbPersistMs: 0,
      },
      meta: {
        worldId,
        source: 'read_cache_miss',
        cacheHit: catRes.cacheHit,
        diskCacheHit: catRes.diskCacheHit,
        replayedChunks: recovered.replayedChunks,
      },
    });

    const playerAirline = this.findPlayerAirline(recovered.state);
    return {
      world: recovered.world,
      state: recovered.state,
      catalog: recovered.catalog,
      playerAirline,
    };
  }

  private async buildWorldSummaryResponse(
    worldId: WorldId,
    state: WorldState,
    worldRecord: {
      readonly currentVersion: number;
      readonly planQueueRevision?: number;
      readonly simMinute: number;
      readonly eventCursor: string;
      readonly status: WorldState['status'];
      readonly autosaveEnabled: boolean;
      readonly lastManualSaveVersion: number | null;
    },
    options?: { readonly freshCreatedWorld?: boolean },
  ): Promise<WorldSummaryResponse> {
    const playerAirline = this.findPlayerAirline(state);

    const fleetCountByAirline = new Map<string, number>();
    for (const ac of Object.values(state.fleet)) {
      if (ac.lifecycle === 'sold') continue;
      fleetCountByAirline.set(
        ac.ownerAirlineId,
        (fleetCountByAirline.get(ac.ownerAirlineId) ?? 0) + 1,
      );
    }

    const activeServiceCountByAirline = new Map<string, number>();
    for (const svc of Object.values(state.services)) {
      if (svc.lifecycle === 'discontinued') continue;
      activeServiceCountByAirline.set(
        svc.airlineId,
        (activeServiceCountByAirline.get(svc.airlineId) ?? 0) + 1,
      );
    }

    const activeThroughCountByAirline = new Map<string, number>();
    for (const ts of Object.values(state.throughServices)) {
      if (ts.lifecycle === 'discontinued') continue;
      activeThroughCountByAirline.set(
        ts.airlineId,
        (activeThroughCountByAirline.get(ts.airlineId) ?? 0) + 1,
      );
    }

    const simMin = asSimMinute(worldRecord.simMinute);
    const effectivePartnerCap = computeEffectivePartnerCap(state);
    const carrierPositioningMode = resolveCarrierPositioningMode(state.settings);
    const isV1Positioning = carrierPositioningMode === 'v1';
    const summaryCatalog = isV1Positioning
      ? (this.verifiedReadCache.get(worldId)?.catalog ??
          (await this.resolveCatalogForWorldRecord(state.catalogId)))
      : null;

    // Single O(|fleet|) pass grouping active aircraft types by owner airline so `GET /worlds/:id`
    // and `POST /worlds` build 200+ rival commonality summaries without 200x full-fleet scans!
    const activeTypesByAirline =
      isV1Positioning && summaryCatalog
        ? (() => {
            const map = new Map<
              string,
              {
                readonly id: AircraftTypeId;
                readonly maintenanceFamily?: string | undefined;
                readonly cockpitGroup?: string | undefined;
              }[]
            >();
            for (const acId of Object.keys(state.fleet).sort(compareCodepoint)) {
              const ac = state.fleet[acId];
              if (!ac || ac.lifecycle === 'sold') continue;
              let list = map.get(ac.ownerAirlineId);
              if (!list) {
                list = [];
                map.set(ac.ownerAirlineId, list);
              }
              list.push(summaryCatalog.aircraftTypes.get(ac.typeId) ?? { id: ac.typeId });
            }
            return map;
          })()
        : null;

    const rivals: PublicRivalSummary[] = Object.values(state.airlines)
      .filter((a) => !a.isHuman)
      .sort((a, b) => compareCodepoint(a.id, b.id))
      .map((r) => {
        const rivalPolicy = isV1Positioning ? getEffectiveAirlinePolicy(r) : undefined;
        const rivalCommonality =
          activeTypesByAirline !== null
            ? computeFleetCommonalityMetrics(activeTypesByAirline.get(r.id) ?? [])
            : undefined;
        return {
          id: r.id,
          name: r.name,
          ...(r.code !== undefined ? { code: r.code } : {}),
          ...(r.brandColorHex !== undefined ? { brandColorHex: r.brandColorHex } : {}),
          homeAirportId: r.homeAirportId,
          operatingBaseIds: [...getAirlineOperatingBaseIds(r)],
          status: r.status,
          fleetCount: fleetCountByAirline.get(r.id) ?? 0,
          activeServiceCount: activeServiceCountByAirline.get(r.id) ?? 0,
          activePartnerCount: countActivePartnershipsForAirline(state, r.id, simMin),
          ...(rivalPolicy !== undefined
            ? {
                economyLuggagePolicy: rivalPolicy.economyLuggagePolicy,
                economyMealPolicy: rivalPolicy.economyMealPolicy,
                premiumCabinServiceStandard: rivalPolicy.premiumCabinServiceStandard,
                premiumnessReputationBps: getEffectivePremiumnessReputationBps(r),
                satisfactionReputationBps: getEffectiveSatisfactionReputationBps(r),
              }
            : {}),
          ...(rivalCommonality !== undefined
            ? {
                activeModelCount: rivalCommonality.activeModelCount,
                activeMaintenanceFamilyCount: rivalCommonality.activeMaintenanceFamilyCount,
                activeCockpitGroupCount: rivalCommonality.activeCockpitGroupCount,
                fleetCommonality: { ...rivalCommonality },
              }
            : {}),
        };
      });

    // Public active partnerships + own partnerships (redacting third-party unactivated future partnerships/cutoffs).
    const partnerships: PublicPartnershipView[] = [];
    for (const pId of Object.keys(state.partnerships).sort(compareCodepoint)) {
      const p = state.partnerships[pId];
      if (!p) continue;
      const involvesPlayer =
        p.airlineAId === playerAirline.id || p.airlineBId === playerAirline.id;
      const activeNow = isPartnershipActiveAt(p, simMin);
      if (involvesPlayer) {
        if (
          p.effectiveUntilMinute !== null &&
          Number(p.effectiveUntilMinute) <= worldRecord.simMinute
        ) {
          continue;
        }
        partnerships.push({
          id: p.id,
          airlineAId: p.airlineAId,
          airlineBId: p.airlineBId,
          effectiveFromMinute: Number(p.effectiveFromMinute),
          effectiveUntilMinute:
            p.effectiveUntilMinute !== null ? Number(p.effectiveUntilMinute) : null,
          activeNow,
        });
      } else if (activeNow) {
        // Strictly hide unactivated future third-party termination cutoffs.
        partnerships.push({
          id: p.id,
          airlineAId: p.airlineAId,
          airlineBId: p.airlineBId,
          effectiveFromMinute: Number(p.effectiveFromMinute),
          effectiveUntilMinute: null,
          activeNow: true,
        });
      }
    }

    // Strictly expose ONLY pending offers involving the requesting player airline (redact all third-party rival offers).
    const ownPartnershipOffers: OwnPartnershipOfferView[] = [];
    for (const oId of Object.keys(state.partnershipOffers).sort(compareCodepoint)) {
      const offer = state.partnershipOffers[oId];
      if (!offer || offer.status !== 'pending') continue;
      if (offer.fromAirlineId !== playerAirline.id && offer.toAirlineId !== playerAirline.id) {
        continue;
      }
      ownPartnershipOffers.push({
        id: offer.id,
        fromAirlineId: offer.fromAirlineId,
        toAirlineId: offer.toAirlineId,
        proposedAtMinute: Number(offer.proposedAtMinute),
        status: offer.status,
        direction: offer.toAirlineId === playerAirline.id ? 'incoming' : 'outgoing',
      });
    }

    const isFreshCreated = options?.freshCreatedWorld === true;
    const persistedBatches = isFreshCreated
      ? []
      : await this.persistence.worlds.listCommandBatches(worldId, 25);
    const pendingBatches = isFreshCreated
      ? []
      : await this.persistence.worlds.listPendingCommandBatches(
          worldId,
          worldRecord.currentVersion,
        );
    const pendingBaseChanges: PendingBaseChangeView[] = [];
    for (const batch of pendingBatches) {
      for (const env of batch.commands) {
        if (env.airlineId !== playerAirline.id) continue;
        if (env.command.kind === 'EstablishBase' || env.command.kind === 'CloseBase') {
          pendingBaseChanges.push({
            kind: env.command.kind,
            airportId: env.command.airportId,
            batchId: batch.id,
          });
        }
      }
    }
    const persistedSaves = isFreshCreated
      ? []
      : await this.persistence.worlds.listWorldSavesByWorld(worldId);
    const latestSaveRecord = persistedSaves[0] ?? null;

    const baseEstablishmentCostCents =
      state.settings.baseEstablishmentCostCents ?? DEFAULT_BASE_ESTABLISHMENT_COST_CENTS;
    const extraBaseWeeklyOverheadCents =
      state.settings.extraBaseWeeklyOverheadCents ?? DEFAULT_EXTRA_BASE_WEEKLY_OVERHEAD_CENTS;
    const clockMode = resolveWorldClockMode(state.settings);
    let pendingTransitionCount = 0;
    if (clockMode === 'realtime') {
      for (const ac of Object.values(state.fleet)) {
        if (
          ac.ownerAirlineId === playerAirline.id &&
          ac.lifecycle !== 'sold' &&
          ac.pendingTransition !== undefined
        ) {
          pendingTransitionCount += 1;
        }
      }
    }

    return {
      worldId: state.worldId,
      ownerId: state.ownerId,
      name: state.name,
      seed: state.seed,
      catalogId: state.catalogId,
      catalogVersion: state.catalogVersion,
      rulesVersion: state.rulesVersion,
      stateVersion: worldRecord.currentVersion,
      planQueueRevision: worldRecord.planQueueRevision ?? 0,
      simMinute: worldRecord.simMinute,
      eventCursor: worldRecord.eventCursor,
      status: worldRecord.status,
      pausedForBankruptcy: Boolean(state.pausedForBankruptcy),
      autosaveEnabled: worldRecord.autosaveEnabled,
      lastManualSaveVersion: worldRecord.lastManualSaveVersion,
      latestSave: latestSaveRecord ? mapPersistedSaveSlot(latestSaveRecord) : null,
      settings: {
        maxPartnersPerAirline: state.settings.maxPartnersPerAirline,
        effectivePartnerCap,
        baseEstablishmentCostCents: baseEstablishmentCostCents.toString(10),
        extraBaseWeeklyOverheadCents: extraBaseWeeklyOverheadCents.toString(10),
        ...(state.settings.pruneCompletedBookings !== undefined
          ? { pruneCompletedBookings: state.settings.pruneCompletedBookings }
          : {}),
        ...(state.settings.coalesceEpochManifests !== undefined
          ? { coalesceEpochManifests: state.settings.coalesceEpochManifests }
          : {}),
        ...(state.settings.allowAiBaseExpansion !== undefined
          ? { allowAiBaseExpansion: state.settings.allowAiBaseExpansion }
          : {}),
        ...(state.settings.aiCount !== undefined ? { aiCount: state.settings.aiCount } : {}),
        clockMode,
        carrierPositioningMode,
      },
      playerAirlineId: playerAirline.id,
      player: {
        id: playerAirline.id,
        name: playerAirline.name,
        ...(playerAirline.code !== undefined ? { code: playerAirline.code } : {}),
        ...(playerAirline.brandColorHex !== undefined
          ? { brandColorHex: playerAirline.brandColorHex }
          : {}),
        homeAirportId: playerAirline.homeAirportId,
        operatingBaseIds: [...getAirlineOperatingBaseIds(playerAirline)],
        status: playerAirline.status,
        cashCents: playerAirline.ledger.cash.toString(10),
        equityCents: computeTotalEquityCents(playerAirline.ledger).toString(10),
        fleetCount: fleetCountByAirline.get(playerAirline.id) ?? 0,
        activeServiceCount: activeServiceCountByAirline.get(playerAirline.id) ?? 0,
        activeThroughServiceCount: activeThroughCountByAirline.get(playerAirline.id) ?? 0,
        activePartnerCount: countActivePartnershipsForAirline(state, playerAirline.id, simMin),
        ...(isV1Positioning
          ? (() => {
              const ownCommonality =
                activeTypesByAirline !== null
                  ? computeFleetCommonalityMetrics(activeTypesByAirline.get(playerAirline.id) ?? [])
                  : summaryCatalog
                    ? computeAirlineFleetCommonality(state, playerAirline.id, summaryCatalog)
                    : undefined;
              return {
                policy: getEffectiveAirlinePolicy(playerAirline),
                lastPolicyChangeMinute:
                  playerAirline.lastPolicyChangeMinute !== undefined
                    ? Number(playerAirline.lastPolicyChangeMinute)
                    : null,
                staffProficiencyBps: getEffectiveStaffProficiencyBps(playerAirline),
                premiumnessReputationBps: getEffectivePremiumnessReputationBps(playerAirline),
                satisfactionReputationBps: getEffectiveSatisfactionReputationBps(playerAirline),
                ...(ownCommonality !== undefined
                  ? {
                      fleetCommonality: { ...ownCommonality },
                    }
                  : {}),
              };
            })()
          : {}),
      },
      ...(clockMode === 'realtime'
        ? {
            clock: this.realtimeController.getClockState(
              worldId,
              worldRecord.simMinute,
              worldRecord.currentVersion,
            ),
            rolling7d: formatRolling7dFinancialsView(state, playerAirline.id),
            pendingTransitionCount,
          }
        : {}),
      rivals,
      partnerships,
      ownPartnershipOffers,
      pendingBaseChanges,
      recentBatches: persistedBatches
        .filter((b) => b.airlineId === playerAirline.id)
        .map((b) => ({
          batchId: b.batchId,
          airlineId: asAirlineId(b.airlineId),
          expectedVersion: b.expectedVersion,
          queueOrder: b.queueOrder,
          planRevision: b.planRevision,
          label: b.label,
          status: b.status,
          appliedVersion: b.appliedVersion,
          outcome: b.outcomeJson,
        })),
    };
  }

  public async createWorld(request: CreateWorldRequest): Promise<WorldSummaryResponse> {
    const totalStart = nowMs();
    const { bundle, catalogIndex, perf: catPerf } = await this.ensureCatalogAvailableWithPerf(
      request.catalogId,
    );
    const homeAirport = catalogIndex.airports.get(request.homeAirportId);
    if (!homeAirport) {
      throw new ApiHttpError({
        statusCode: 422,
        code: 'INVALID_INPUT',
        message: `Unknown homeAirportId "${request.homeAirportId}" in catalog "${bundle.catalogId}"`,
        details: { reason: 'UNKNOWN_AIRPORT', airportId: request.homeAirportId },
      });
    }
    if (homeAirport.runwayCount <= 0 || homeAirport.movementsPerHour <= 0) {
      throw new ApiHttpError({
        statusCode: 422,
        code: 'SLOT_LIMIT',
        message: `Home airport "${homeAirport.iataCode}" has zero operational runway capacity`,
        details: {
          reason: 'ZERO_AIRPORT_CAPACITY',
          airportId: homeAirport.id,
          airportCode: homeAirport.iataCode,
        },
        params: { airportCode: homeAirport.iataCode },
      });
    }

    const startingCashCents =
      request.startingCashCents !== undefined
        ? BigInt(request.startingCashCents)
        : DEFAULT_STARTING_CASH_CENTS;
    if (startingCashCents <= 0n) {
      throw new ApiHttpError({
        statusCode: 422,
        code: 'INVALID_INPUT',
        message: 'startingCashCents must be positive',
        details: { reason: 'INVALID_STARTING_CASH', startingCashCents: startingCashCents.toString(10) },
      });
    }

    const resolvedClockMode = request.clockMode ?? 'realtime';
    const resolvedCarrierPositioningMode =
      request.carrierPositioningMode ?? (resolvedClockMode === 'realtime' ? 'v1' : 'legacy');
    const resolvedAiCount = request.aiCount ?? DEFAULT_API_AI_RIVAL_COUNT;
    const playerAirlineName = request.airlineName ?? `${request.name} Airways`;
    const worldId = asWorldId(`w-${randomUUID().slice(0, 12)}`);

    let airlines: InitialAirlineSeed[];

    if (resolvedCarrierPositioningMode === 'v1') {
      const playerCode = deriveTwoCharAirlineCodeFromName(playerAirlineName);
      const playerBrandColorHex = computeGoldenAngleBrandHex(
        0,
        computeSeedHueOffsetMicrodeg(request.seed),
      );
      const placements = selectGlobalRivalHubsAndCapital({
        seed: request.seed,
        aiCount: resolvedAiCount,
        playerHomeAirportId: homeAirport.id,
        baseStartingCashCents: startingCashCents,
        catalog: catalogIndex,
        rulesVersion: RULES_VERSION,
      });
      if (placements.length < resolvedAiCount) {
        throw new ApiHttpError({
          statusCode: 422,
          code: 'INVALID_INPUT',
          message: `Catalog "${bundle.catalogId}" lacks feasible operational airports to place ${String(resolvedAiCount)} AI rivals`,
          details: { catalogId: bundle.catalogId, requestedAiCount: resolvedAiCount },
        });
      }
      const rivalIdentities = generateProceduralRivalIdentities({
        seed: request.seed,
        placements,
        playerAirlineName,
        playerAirlineCode: playerCode,
      });
      airlines = [
        {
          id: PLAYER_AIRLINE_ID,
          name: playerAirlineName,
          code: playerCode,
          brandColorHex: playerBrandColorHex,
          isHuman: true,
          homeAirportId: homeAirport.id,
          startingCashCents,
        },
        ...rivalIdentities.map((rival) => ({
          id: rival.id,
          name: rival.name,
          code: rival.code,
          brandColorHex: rival.brandColorHex,
          isHuman: false,
          homeAirportId: rival.homeAirportId,
          startingCashCents: rival.startingCashCents,
        })),
      ];
    } else if (request.aiCount === undefined) {
      // Exact untouched legacy 5-rival (`RIVAL_AI_SEEDS`) uniform `>= 2,800 m` shuffle branch
      const baseHubCandidates = catalogIndex.sortedAirports.filter(
        (a) =>
          a.id !== homeAirport.id &&
          a.runwayCount > 0 &&
          a.movementsPerHour > 0 &&
          a.longestRunwayMeters >= 2_800 &&
          a.populationCatchment > 0,
      );
      const fallbackCandidates = catalogIndex.sortedAirports.filter(
        (a) => a.id !== homeAirport.id && a.runwayCount > 0 && a.movementsPerHour > 0,
      );
      const pool =
        baseHubCandidates.length >= RIVAL_AI_SEEDS.length ? baseHubCandidates : fallbackCandidates;
      if (pool.length < RIVAL_AI_SEEDS.length) {
        throw new ApiHttpError({
          statusCode: 422,
          code: 'INVALID_INPUT',
          message: `Catalog "${bundle.catalogId}" has fewer than ${String(RIVAL_AI_SEEDS.length + 1)} operational airports`,
          details: { catalogId: bundle.catalogId },
        });
      }
      const rng = createSeededRng(`${request.seed}:rival-homes`);
      const shuffledHomes = rng.shuffle(pool);
      airlines = [
        {
          id: PLAYER_AIRLINE_ID,
          name: playerAirlineName,
          isHuman: true,
          homeAirportId: homeAirport.id,
          startingCashCents,
        },
        ...RIVAL_AI_SEEDS.map((rival, idx) => ({
          id: rival.id,
          name: rival.name,
          isHuman: false,
          homeAirportId: (shuffledHomes[idx] ?? homeAirport).id,
          startingCashCents,
        })),
      ];
    } else {
      // Explicit `aiCount` (`0..200`) requested under `'legacy'` positioning mode
      const placements = selectGlobalRivalHubsAndCapital({
        seed: request.seed,
        aiCount: resolvedAiCount,
        playerHomeAirportId: homeAirport.id,
        baseStartingCashCents: startingCashCents,
        catalog: catalogIndex,
        rulesVersion: RULES_VERSION,
      });
      if (placements.length < resolvedAiCount) {
        throw new ApiHttpError({
          statusCode: 422,
          code: 'INVALID_INPUT',
          message: `Catalog "${bundle.catalogId}" lacks feasible operational airports to place ${String(resolvedAiCount)} AI rivals`,
          details: { catalogId: bundle.catalogId, requestedAiCount: resolvedAiCount },
        });
      }
      const rivalIdentities = generateProceduralRivalIdentities({
        seed: request.seed,
        placements,
        playerAirlineName,
      });
      airlines = [
        {
          id: PLAYER_AIRLINE_ID,
          name: playerAirlineName,
          isHuman: true,
          homeAirportId: homeAirport.id,
          startingCashCents,
        },
        ...rivalIdentities.map((rival, idx) => ({
          id: rival.id,
          name: idx < RIVAL_AI_SEEDS.length ? (RIVAL_AI_SEEDS[idx]?.name ?? rival.name) : rival.name,
          isHuman: false,
          homeAirportId: rival.homeAirportId,
          startingCashCents,
        })),
      ];
    }

    const created = await createPersistedWorld({
      repo: this.persistence.worlds,
      shadowVault: this.shadowVault,
      autosaveEnabled: request.autosaveEnabled ?? true,
      input: {
        worldId,
        ownerId: this.localActorId,
        name: request.name,
        seed: request.seed,
        catalogId: bundle.catalogId,
        catalogVersion: bundle.version,
        maxPartnersPerAirline: request.maxPartnersPerAirline,
        difficulty: request.difficulty,
        pruneCompletedBookings: request.pruneCompletedBookings ?? true,
        coalesceEpochManifests: request.coalesceEpochManifests ?? true,
        allowAiBaseExpansion: request.allowAiBaseExpansion ?? true,
        ...(request.aiCount !== undefined ? { aiCount: resolvedAiCount } : {}),
        clockMode: resolvedClockMode,
        carrierPositioningMode: resolvedCarrierPositioningMode,
        airlines,
      },
      transformInitialState: (initial) => {
        const seeded = seedInitialRivalNetworks({
          state: initial.state,
          catalog: catalogIndex,
          playerHomeAirportId: homeAirport.id,
          difficulty: request.difficulty,
        });
        return {
          state: seeded.state,
          ledgerEntries: [...initial.ledgerEntries, ...seeded.ledgerEntries],
        };
      },
    });

    this.rememberVerifiedWorldState(
      worldId,
      created.world.currentVersion,
      created.world.eventCursor,
      created.state,
      catalogIndex,
    );
    this.rememberCanonicalBuffer(worldId, {
      version: created.world.currentVersion,
      eventCursor: created.world.eventCursor,
      stateHash: created.stateHash,
      bytes: created.canonicalStateBytes,
    });
    await this.realtimeController.pauseAndFlushOtherWorlds(worldId);

    const summary = await this.buildWorldSummaryResponse(worldId, created.state, created.world, {
      freshCreatedWorld: true,
    });

    emitPerfLog({
      logger: this.logger,
      perfOp: 'world.create',
      totalMs: nowMs() - totalStart,
      stagesMs: {
        catalogLoadAndZodMs: catPerf.catalogLoadAndZodMs,
        catalogIndexBuildMs: catPerf.catalogIndexBuildMs,
        odPoolSpawnMs: catPerf.odPoolSpawnMs,
        odMatrixComputeMs: catPerf.odMatrixComputeMs,
        initialWorldSeedMs: created.perf.initialWorldSeedMs,
        dbReadAndParseMs: catPerf.dbReadAndParseMs,
        workerHydrateMs: 0,
        stateHashMs: created.perf.stateHashMs,
        dbPersistMs: catPerf.dbPersistMs + created.perf.dbPersistMs,
      },
      meta: {
        worldId,
        catalogId: bundle.catalogId,
        airportCount: bundle.airports.length,
        aiCount: resolvedAiCount,
        cacheHit: catPerf.cacheHit,
        ...(catPerf.diskCacheHit !== undefined ? { diskCacheHit: catPerf.diskCacheHit } : {}),
      },
    });

    return summary;
  }

  public async listWorlds(): Promise<ListWorldsResponse> {
    const records = await this.persistence.worlds.listWorlds(this.localActorId);
    const saves = await this.persistence.worlds.listWorldSaves(this.localActorId);
    const latestSaveByWorld = new Map<WorldId, PersistedWorldSaveRecord>();
    for (const s of saves) {
      if (!latestSaveByWorld.has(s.worldId)) {
        latestSaveByWorld.set(s.worldId, s);
      }
    }

    const worlds = await Promise.all(
      records.map(async (w) => {
        const resident = this.realtimeController.getResidentView(w.id);
        const effectiveWorld = resident ? resident.world : w;
        const latestSave = latestSaveByWorld.get(w.id) ?? null;
        const pendingPlans = resident
          ? []
          : await this.persistence.worlds.listPendingPlans(w.id, w.currentVersion);

        let preview: {
          readonly airlineName: string;
          readonly operatingBaseIds: AirportId[];
          readonly cashCents: string;
          readonly fleetCount: number;
          readonly routeCount: number;
        } | null = null;

        const cached = resident
          ? {
              version: resident.world.currentVersion,
              eventCursor: resident.world.eventCursor,
              state: resident.state,
            }
          : this.verifiedReadCache.get(w.id);
        if (
          cached &&
          cached.version === effectiveWorld.currentVersion &&
          cached.eventCursor === effectiveWorld.eventCursor
        ) {
          const player = Object.values(cached.state.airlines).find((a) => a.isHuman);
          if (player) {
            let fleetCount = 0;
            for (const ac of Object.values(cached.state.fleet)) {
              if (ac.ownerAirlineId === player.id && ac.lifecycle !== 'sold') fleetCount += 1;
            }
            let routeCount = 0;
            for (const svc of Object.values(cached.state.services)) {
              if (svc.airlineId === player.id && svc.lifecycle !== 'discontinued') routeCount += 1;
            }
            preview = {
              airlineName: player.name,
              operatingBaseIds: [...getAirlineOperatingBaseIds(player)],
              cashCents: player.ledger.cash.toString(10),
              fleetCount,
              routeCount,
            };
          }
        } else {
          try {
            const cp = await this.persistence.worlds.loadCheckpoint(w.id);
            preview = extractLightweightWorldPlayerPreview(cp.stateJson);
          } catch {
            preview = null;
          }
        }

        return {
          worldId: effectiveWorld.id,
          name: effectiveWorld.name,
          seed: effectiveWorld.seed,
          catalogId: effectiveWorld.catalogId,
          catalogVersion: effectiveWorld.catalogVersion,
          rulesVersion: effectiveWorld.rulesVersion,
          stateVersion: effectiveWorld.currentVersion,
          planQueueRevision: effectiveWorld.planQueueRevision,
          simMinute: Number(effectiveWorld.simMinute),
          eventCursor: effectiveWorld.eventCursor,
          status: effectiveWorld.status,
          ...(preview
            ? {
                airlineName: preview.airlineName,
                operatingBaseIds: preview.operatingBaseIds,
                cashCents: preview.cashCents,
                fleetCount: preview.fleetCount,
                routeCount: preview.routeCount,
              }
            : {}),
          pendingPlanCount: pendingPlans.length,
          ...(w.updatedAt ? { updatedAt: w.updatedAt.toISOString() } : {}),
          latestSave: latestSave ? mapPersistedSaveSlot(latestSave) : null,
        };
      }),
    );

    return { worlds };
  }

  public async getWorldSummary(worldId: WorldId): Promise<WorldSummaryResponse> {
    const { world, state } = await this.loadOwnedWorld(worldId);
    return this.buildWorldSummaryResponse(worldId, state, world);
  }

  public async listAirports(
    worldId: WorldId,
    query: ListAirportsQuery,
  ): Promise<ListAirportsResponse> {
    const world = await this.assertOwnedWorldRecord(worldId);
    const resident = this.realtimeController.getResidentView(worldId);
    const catalog = resident
      ? resident.catalog
      : await this.resolveCatalogForWorldRecord(world.catalogId);
    let filtered = [...catalog.sortedAirports];

    if (query.region) {
      const regionUpper = query.region.toUpperCase();
      filtered = filtered.filter((a) => a.region.toUpperCase() === regionUpper);
    }

    if (query.search) {
      const q = query.search.toLowerCase();
      filtered = filtered.filter(
        (a) =>
          a.iataCode.toLowerCase().includes(q) ||
          a.icaoCode.toLowerCase().includes(q) ||
          a.name.toLowerCase().includes(q) ||
          a.city.toLowerCase().includes(q) ||
          a.country.toLowerCase().includes(q),
      );
    }

    const total = filtered.length;
    const start = (query.page - 1) * query.pageSize;
    const paged = filtered.slice(start, start + query.pageSize);

    return {
      stateVersion: resident ? resident.world.currentVersion : world.currentVersion,
      catalogId: catalog.catalogId,
      catalogVersion: catalog.version,
      total,
      page: query.page,
      pageSize: query.pageSize,
      airports: paged,
    };
  }

  public async listRoutes(worldId: WorldId, query: ListRoutesQuery): Promise<ListRoutesResponse> {
    const { world, state, catalog, playerAirline } = await this.loadOwnedWorld(worldId);

    if (query.scope === 'own' && query.airlineId && query.airlineId !== playerAirline.id) {
      throw new ApiHttpError({
        statusCode: 403,
        code: 'FORBIDDEN',
        message: `Cannot query private route details for rival airline "${query.airlineId}"`,
        details: { airlineId: query.airlineId },
      });
    }

    const targetAirlineId = query.scope === 'own' ? playerAirline.id : query.airlineId;

    const allServices = Object.values(state.services)
      .filter((svc) => {
        if (targetAirlineId && svc.airlineId !== targetAirlineId) return false;
        if (query.originId && svc.originId !== query.originId) return false;
        if (query.destinationId && svc.destinationId !== query.destinationId) return false;
        // Hide discontinued rival services in public view unless still discontinuing/active.
        if (svc.airlineId !== playerAirline.id && svc.lifecycle === 'discontinued') return false;
        return true;
      })
      .sort((a, b) => compareCodepoint(a.id, b.id));

    const total = allServices.length;
    const start = (query.page - 1) * query.pageSize;
    const pagedServices = allServices.slice(start, start + query.pageSize);
    const pagedServiceIds = new Set(pagedServices.map((s) => s.id));
    const pagedOdKeys = new Set(pagedServices.map((s) => `${s.originId}:${s.destinationId}`));

    const activePartnerIds = new Set<AirlineId>();
    for (const p of Object.values(state.partnerships)) {
      if (!isPartnershipActiveAt(p, state.clock.simMinute)) continue;
      if (p.airlineAId === playerAirline.id) activePartnerIds.add(p.airlineBId);
      else if (p.airlineBId === playerAirline.id) activePartnerIds.add(p.airlineAId);
    }

    const isRealtimeWorld = resolveWorldClockMode(state.settings) === 'realtime';
    const marketIntel = this.marketIntelPolicy(state, playerAirline.id);
    const { publicTrafficByServiceId, ownFinancialsByServiceId, marketShareByOdAndAirline } =
      isRealtimeWorld
        ? buildRolling7dTrafficByService({
            state,
            actorAirlineId: playerAirline.id,
            allowRivalTraffic: marketIntel.rivalHistoricalRouteTraffic,
          })
        : parseLatestTrafficByService({
            weeklyReports: await this.persistence.worlds.listWeeklyReports(worldId),
            actorAirlineId: playerAirline.id,
            allowRivalTraffic: marketIntel.rivalHistoricalRouteTraffic,
          });

    const throughServicesView: RouteThroughServiceView[] = Object.values(state.throughServices)
      .filter((ts) => {
        if (targetAirlineId && ts.airlineId !== targetAirlineId) return false;
        if (ts.airlineId !== playerAirline.id && ts.lifecycle === 'discontinued') return false;
        return ts.legServiceIds.some((legId) => pagedServiceIds.has(legId));
      })
      .sort((a, b) => compareCodepoint(a.id, b.id))
      .map((ts) => {
        const isOwn = ts.airlineId === playerAirline.id;
        const hideFutureDiscontinue =
          !isOwn &&
          ts.lifecycle === 'discontinuing' &&
          ts.discontinueEffectiveMinute !== null &&
          ts.discontinueEffectiveMinute > state.clock.simMinute;
        const tsCabinFaresStr = cabinFaresBigIntToStringRecord(ts.cabinFaresCents);
        return {
          id: ts.id,
          airlineId: ts.airlineId,
          legServiceIds: [...ts.legServiceIds],
          fareCents: ts.fareCents.toString(10),
          ...(tsCabinFaresStr !== undefined ? { cabinFaresCents: tsCabinFaresStr } : {}),
          lifecycle: hideFutureDiscontinue ? 'active' : ts.lifecycle,
          discontinueEffectiveMinute: hideFutureDiscontinue
            ? null
            : ts.discontinueEffectiveMinute !== null
              ? Number(ts.discontinueEffectiveMinute)
              : null,
        };
      });

    // Materialize public/own occurrences for the upcoming week; strictly redact rival unactivated future revisions and rival private loads!
    const fromMin = Number(state.clock.simMinute);
    const toMin = fromMin + MINUTES_PER_WEEK;
    const occurrencesView: PublicScheduledLegView[] = [];
    const freqByServiceId = new Map<string, number>();
    const seatsByServiceId = new Map<string, number>();
    const cabinSeatsByServiceId = new Map<string, Record<CabinClass4, number>>();
    const corridorSeatsByOd = new Map<string, number>();

    // Compute total scheduled weekly seat capacity across ALL carriers for each directed OD in `pagedOdKeys`
    // so `capacityShareBps` stays accurate regardless of `scope` or pagination.
    if (pagedOdKeys.size > 0) {
      for (const ac of Object.values(state.fleet)) {
        if (ac.lifecycle === 'sold') continue;
        const sched = state.schedules[ac.id];
        const activeRev = sched?.activeRevision;
        if (!activeRev) continue;
        const acType = catalog.aircraftTypes.get(ac.typeId);
        if (!acType) continue;
        const effectiveCabin = hasRealAircraftPhysics(acType)
          ? resolveAircraftCabinConfig(acType, ac.cabinConfig)
          : ac.cabinConfig;
        for (const rot of activeRev.rotations) {
          for (const leg of rot.legs) {
            const svc = state.services[leg.serviceId];
            if (!svc || svc.lifecycle === 'discontinued') continue;
            const odKey = `${svc.originId}:${svc.destinationId}`;
            if (!pagedOdKeys.has(odKey)) continue;
            const cap = resolveEffectiveLegSeatCapacity(
              acType,
              effectiveCabin,
              svc.maxBoardedPassengers,
            );
            corridorSeatsByOd.set(odKey, (corridorSeatsByOd.get(odKey) ?? 0) + cap);
          }
        }
      }
    }

    // Pre-index aircraft IDs that already have frozen/materialized occurrences touching `pagedServiceIds`
    // so we skip `materializeAircraftOccurrences` on unrelated aircraft (vital on 1,772..9,380-aircraft Tier M/L worlds!).
    const aircraftWithPagedExistingOcc = new Set<string>();
    if (pagedServiceIds.size > 0) {
      for (const occ of Object.values(state.occurrences)) {
        if (
          occ.departureMinute >= fromMin &&
          occ.departureMinute < toMin &&
          pagedServiceIds.has(occ.serviceId)
        ) {
          aircraftWithPagedExistingOcc.add(occ.aircraftId);
        }
      }
    }

    for (const ac of Object.values(state.fleet)) {
      if (ac.lifecycle === 'sold') continue;
      if (targetAirlineId && ac.ownerAirlineId !== targetAirlineId) continue;
      if (pagedServiceIds.size === 0) break;

      const isOwn = ac.ownerAirlineId === playerAirline.id;
      const sched = state.schedules[ac.id];
      if (!sched) continue;

      const visiblePending = isOwn
        ? sched.pendingRevisions
        : sched.pendingRevisions.filter((r) => r.effectiveFromMinute <= state.clock.simMinute);

      let referencesPagedService = aircraftWithPagedExistingOcc.has(ac.id);
      if (!referencesPagedService) {
        const checkRev = (rev: typeof sched.activeRevision) => {
          if (!rev) return false;
          for (const rot of rev.rotations) {
            for (const leg of rot.legs) {
              if (pagedServiceIds.has(leg.serviceId)) {
                return true;
              }
            }
          }
          return false;
        };
        if (checkRev(sched.activeRevision)) {
          referencesPagedService = true;
        } else {
          for (const rev of visiblePending) {
            if (checkRev(rev)) {
              referencesPagedService = true;
              break;
            }
          }
        }
      }
      if (!referencesPagedService) {
        continue;
      }

      // For rival aircraft, strip unactivated pending revisions (effectiveFromMinute > clock.simMinute)
      // so rival future plans are never leaked!
      const stateForMat: WorldState =
        isOwn || visiblePending.length === sched.pendingRevisions.length
          ? state
          : {
              ...state,
              schedules: {
                ...state.schedules,
                [ac.id]: {
                  ...sched,
                  pendingRevisions: visiblePending,
                },
              },
            };

      const legs = materializeAircraftOccurrences({
        state: stateForMat,
        aircraftId: ac.id,
        catalog,
        fromMinute: fromMin,
        toMinute: toMin,
        includeCarryIn: false,
        committedBeforeMinute: fromMin,
      });

      const acType = catalog.aircraftTypes.get(ac.typeId);
      const effectiveCabin =
        acType && hasRealAircraftPhysics(acType)
          ? resolveAircraftCabinConfig(acType, ac.cabinConfig)
          : ac.cabinConfig;

      for (const leg of legs) {
        if (!isOwn && leg.isFerry === true) continue;
        if (!pagedServiceIds.has(leg.serviceId)) continue;
        if (leg.isFerry !== true) {
          freqByServiceId.set(leg.serviceId, (freqByServiceId.get(leg.serviceId) ?? 0) + 1);
          seatsByServiceId.set(
            leg.serviceId,
            (seatsByServiceId.get(leg.serviceId) ?? 0) + leg.capacity,
          );
          if (acType) {
            const legCaps = resolveEffectiveCabinClass4Capacities(
              acType,
              effectiveCabin,
              leg.capacity,
            );
            let cabinAcc = cabinSeatsByServiceId.get(leg.serviceId);
            if (!cabinAcc) {
              cabinAcc = { economy: 0, premiumEconomy: 0, business: 0, first: 0 };
              cabinSeatsByServiceId.set(leg.serviceId, cabinAcc);
            }
            for (const cls of CABIN_CLASS4_ORDER) {
              cabinAcc[cls] += legCaps[cls];
            }
          }
        }
        occurrencesView.push({
          id: leg.id,
          rotationId: leg.rotationId,
          serviceId: leg.serviceId,
          operatingAirlineId: leg.operatingAirlineId,
          originId: leg.originId,
          destinationId: leg.destinationId,
          departureMinute: Number(leg.departureMinute),
          arrivalMinute: Number(leg.arrivalMinute),
          capacity: leg.capacity,
          aircraftTypeId: ac.typeId,
          ...(isOwn
            ? {
                reservedSeats: leg.reservedSeats,
                aircraftId: leg.aircraftId,
                ...(leg.isFerry === true ? { isFerry: true } : {}),
                frozen: leg.frozen,
              }
            : {}),
        });
      }
    }

    occurrencesView.sort((a, b) =>
      a.departureMinute !== b.departureMinute
        ? a.departureMinute - b.departureMinute
        : compareCodepoint(a.id, b.id),
    );

    const servicesView: RouteServiceView[] = pagedServices.map((svc) => {
      const isOwn = svc.airlineId === playerAirline.id;
      const relationship = isOwn
        ? 'own'
        : activePartnerIds.has(svc.airlineId)
          ? 'partner'
          : 'rival';
      const odKey = `${svc.originId}:${svc.destinationId}`;
      const weeklyFrequency = freqByServiceId.get(svc.id) ?? 0;
      const weeklySeatCapacity = seatsByServiceId.get(svc.id) ?? 0;
      const totalCorridorSeats = corridorSeatsByOd.get(odKey) ?? 0;
      const capacityShareBps =
        totalCorridorSeats > 0
          ? Math.min(10_000, Math.round((weeklySeatCapacity * 10_000) / totalCorridorSeats))
          : null;
      const odShareMap = marketShareByOdAndAirline.get(odKey);
      const odMarketShareBps = odShareMap ? (odShareMap.get(svc.airlineId) ?? 0) : null;

      const svcCabinFaresStr = cabinFaresBigIntToStringRecord(svc.cabinFaresCents);
      const cabinSeatsAcc = cabinSeatsByServiceId.get(svc.id);
      const scheduledWeeklySeatsByCabin: CabinClass4Counts | undefined = cabinSeatsAcc
        ? {
            economy: cabinSeatsAcc.economy,
            premiumEconomy: cabinSeatsAcc.premiumEconomy,
            business: cabinSeatsAcc.business,
            first: cabinSeatsAcc.first,
          }
        : undefined;

      return {
        id: svc.id,
        airlineId: svc.airlineId,
        airlineName: state.airlines[svc.airlineId]?.name ?? svc.airlineId,
        relationship,
        originId: svc.originId,
        destinationId: svc.destinationId,
        fareCents: svc.fareCents.toString(10),
        ...(svcCabinFaresStr !== undefined ? { cabinFaresCents: svcCabinFaresStr } : {}),
        ...(svc.maxBoardedPassengers !== undefined
          ? { maxBoardedPassengers: svc.maxBoardedPassengers }
          : {}),
        lifecycle:
          !isOwn &&
          svc.lifecycle === 'discontinuing' &&
          svc.discontinueEffectiveMinute !== null &&
          svc.discontinueEffectiveMinute > state.clock.simMinute
            ? 'active'
            : svc.lifecycle,
        discontinueEffectiveMinute:
          !isOwn &&
          svc.lifecycle === 'discontinuing' &&
          svc.discontinueEffectiveMinute !== null &&
          svc.discontinueEffectiveMinute > state.clock.simMinute
            ? null
            : svc.discontinueEffectiveMinute !== null
              ? Number(svc.discontinueEffectiveMinute)
              : null,
        weeklyFrequency,
        weeklySeatCapacity,
        ...(scheduledWeeklySeatsByCabin !== undefined ? { scheduledWeeklySeatsByCabin } : {}),
        lastWeekTraffic: publicTrafficByServiceId.get(svc.id) ?? null,
        odMarketShareBps,
        capacityShareBps,
        ownLastWeekFinancials: isOwn ? (ownFinancialsByServiceId.get(svc.id) ?? null) : null,
        ...(isOwn
          ? {
              fareHistory: svc.fareHistory.map((snap) => ({
                fareCents: snap.fareCents.toString(10),
                effectiveAtMinute: Number(snap.effectiveAtMinute),
              })),
            }
          : {}),
      };
    });

    const flightLinesView: FlightLineView[] =
      query.scope === 'own' && playerAirline.flightLines
        ? Object.values(playerAirline.flightLines)
            .sort((a, b) => compareCodepoint(a.id, b.id))
            .map((fl) => ({
              id: fl.id,
              airlineId: playerAirline.id,
              flightNumberPrefix: fl.flightNumberPrefix,
              legFlightNumbers: [...fl.legFlightNumbers],
              baseId: fl.baseId,
              stopAirportIds: [...fl.stopAirportIds],
              aircraftTypeId: fl.aircraftTypeId,
              timeReference: fl.timeReference,
              departureMinute: fl.departureMinute,
              legDwellMinutes: [...fl.legDwellMinutes],
              ...(fl.legExtraFlightMinutes && fl.legExtraFlightMinutes.some((m) => m > 0)
                ? { legExtraFlightMinutes: [...fl.legExtraFlightMinutes] }
                : {}),
              ...(fl.repeatsPerDay !== undefined && fl.repeatsPerDay > 1
                ? { repeatsPerDay: fl.repeatsPerDay }
                : {}),
              activeWeekdays: [...fl.activeWeekdays],
              legServiceIds: [...fl.legServiceIds],
              ...(fl.cabinFaresCents !== undefined
                ? { cabinFaresCents: { ...fl.cabinFaresCents } }
                : {}),
              throughDraftFares: fl.throughDraftFares.map((draft) => ({
                chainKey: draft.chainKey,
                throughServiceId: draft.throughServiceId,
                legServiceIds: [...draft.legServiceIds],
                fareCents: draft.fareCents,
                ...(draft.cabinFaresCents !== undefined
                  ? { cabinFaresCents: { ...draft.cabinFaresCents } }
                  : {}),
                enabled: draft.enabled,
              })),
            }))
        : [];

    return {
      stateVersion: world.currentVersion,
      scope: query.scope,
      total,
      page: query.page,
      pageSize: query.pageSize,
      services: servicesView,
      throughServices: throughServicesView,
      occurrences: occurrencesView,
      ...(query.scope === 'own' ? { flightLines: flightLinesView } : {}),
    };
  }

  public async listRoutePairs(worldId: WorldId): Promise<ListRoutePairsResponse> {
    const { world, state, catalog, playerAirline } = await this.loadOwnedWorld(worldId);
    const planProjection = await this.getPlanProjection(worldId);
    return buildRoutePairsIndex({
      state,
      catalog,
      actorAirlineId: playerAirline.id,
      stateVersion: world.currentVersion,
      planQueueRevision: world.planQueueRevision,
      planProjection,
    });
  }

  public async getRoutePairDetail(
    worldId: WorldId,
    rawAirportAId: AirportId,
    rawAirportBId: AirportId,
  ): Promise<RoutePairDetailResponse> {
    if (rawAirportAId === rawAirportBId) {
      throw new ApiHttpError({
        statusCode: 422,
        code: 'INVALID_INPUT',
        message: `Geographic route pair endpoints must be distinct ("${rawAirportAId}")`,
        details: { reason: 'IDENTICAL_AIRPORT_PAIR', airportId: rawAirportAId },
      });
    }
    const { world, state, catalog, playerAirline } = await this.loadOwnedWorld(worldId);
    if (!catalog.airports.has(rawAirportAId)) {
      throw new ApiHttpError({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: `Airport "${rawAirportAId}" not found in catalog "${catalog.catalogId}"`,
        details: { reason: 'UNKNOWN_AIRPORT', airportId: rawAirportAId },
      });
    }
    if (!catalog.airports.has(rawAirportBId)) {
      throw new ApiHttpError({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: `Airport "${rawAirportBId}" not found in catalog "${catalog.catalogId}"`,
        details: { reason: 'UNKNOWN_AIRPORT', airportId: rawAirportBId },
      });
    }

    const planProjection = await this.getPlanProjection(worldId);
    const isRealtimeWorld = resolveWorldClockMode(state.settings) === 'realtime';
    const ownPendingPlans =
      !isRealtimeWorld && planProjection.pendingPlans.length > 0
        ? (
            await this.persistence.worlds.listPendingPlans(worldId, world.currentVersion)
          ).filter((p) => p.airlineId === playerAirline.id)
        : [];
    const weeklyReports = isRealtimeWorld
      ? []
      : await this.persistence.worlds.listWeeklyReports(worldId);
    const marketIntel = this.marketIntelPolicy(state, playerAirline.id);

    return buildRoutePairDetail({
      state,
      catalog,
      actorAirlineId: playerAirline.id,
      rawAirportAId,
      rawAirportBId,
      stateVersion: world.currentVersion,
      planQueueRevision: world.planQueueRevision,
      planProjection,
      ownPendingPlans,
      weeklyReports,
      marketIntel,
    });
  }

  public async getAirportSummary(
    worldId: WorldId,
    airportId: AirportId,
  ): Promise<AirportSummaryResponse> {
    const { world, state, catalog, playerAirline } = await this.loadOwnedWorld(worldId);
    if (!catalog.airports.has(airportId)) {
      throw new ApiHttpError({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: `Airport "${airportId}" not found in catalog "${catalog.catalogId}"`,
        details: { reason: 'UNKNOWN_AIRPORT', airportId },
      });
    }
    return buildAirportSummaryProjection({
      state,
      catalog,
      actorAirlineId: playerAirline.id,
      airportId,
      stateVersion: world.currentVersion,
      planQueueRevision: world.planQueueRevision,
    });
  }

  public async getLastWeekReplay(worldId: WorldId): Promise<GetLastWeekReplayResponse> {
    const { world, state, playerAirline } = await this.loadOwnedWorld(worldId);
    const resident = this.realtimeController.getResidentView(worldId);
    const snapshot =
      resident?.latestInMemoryWeekReplay ?? (await this.readVerifiedLastWeekReplay(worldId));
    if (!snapshot || Number(state.clock.simMinute) < MINUTES_PER_WEEK) {
      return {
        stateVersion: world.currentVersion,
        available: false,
        weekIndex: null,
        weekStartMinute: null,
        weekEndMinute: null,
        flights: [],
      };
    }

    const activePartnerIds = new Set<AirlineId>();
    for (const p of Object.values(state.partnerships)) {
      if (!isPartnershipActiveAt(p, state.clock.simMinute)) continue;
      if (p.airlineAId === playerAirline.id) {
        activePartnerIds.add(p.airlineBId);
      } else if (p.airlineBId === playerAirline.id) {
        activePartnerIds.add(p.airlineAId);
      }
    }

    const marketIntel = this.marketIntelPolicy(state, playerAirline.id);
    const flights: CompletedWeekReplayFlightView[] = [];

    for (const flt of snapshot.flights) {
      const isOwn = flt.operatingAirlineId === playerAirline.id;
      const relationship = isOwn
        ? 'own'
        : activePartnerIds.has(flt.operatingAirlineId)
          ? 'partner'
          : 'rival';
      const airlineName =
        state.airlines[flt.operatingAirlineId]?.name ?? flt.operatingAirlineId;
      const includeTraffic = isOwn || marketIntel.rivalHistoricalRouteTraffic;

      flights.push({
        occurrenceId: flt.occurrenceId,
        serviceId: flt.serviceId,
        operatingAirlineId: flt.operatingAirlineId,
        airlineName,
        relationship,
        originId: flt.originId,
        destinationId: flt.destinationId,
        departureMinute: flt.departureMinute,
        arrivalMinute: flt.arrivalMinute,
        aircraftTypeId: flt.aircraftTypeId,
        // Strictly redact tail numbers (`aircraftId`) for all non-own carriers (partners & rivals).
        ...(isOwn && flt.aircraftId !== undefined ? { aircraftId: flt.aircraftId } : {}),
        capacity: flt.capacity,
        ...(includeTraffic && flt.boardedPassengers !== undefined
          ? { boardedPassengers: flt.boardedPassengers }
          : {}),
        ...(includeTraffic && flt.loadFactorBps !== undefined
          ? { loadFactorBps: flt.loadFactorBps }
          : {}),
      });
    }

    return {
      stateVersion: world.currentVersion,
      available: true,
      weekIndex: snapshot.weekIndex,
      weekStartMinute: snapshot.weekStartMinute,
      weekEndMinute: snapshot.weekEndMinute,
      flights,
    };
  }

  public async getFleet(worldId: WorldId, query: FleetQuery): Promise<GetFleetResponse> {
    const { world, state, catalog, playerAirline } = await this.loadOwnedWorld(worldId);

    if (query.airlineId && query.airlineId !== playerAirline.id) {
      throw new ApiHttpError({
        statusCode: 403,
        code: 'FORBIDDEN',
        message: `Cannot inspect private fleet details for rival airline "${query.airlineId}"`,
        details: { airlineId: query.airlineId },
      });
    }

    const isRealtimeWorld = resolveWorldClockMode(state.settings) === 'realtime';
    const nextBoundaryMinute = isRealtimeWorld
      ? state.clock.simMinute
      : asSimMinute(Math.ceil(Number(state.clock.simMinute) / MINUTES_PER_WEEK) * MINUTES_PER_WEEK);

    const pendingBatches = isRealtimeWorld
      ? []
      : await this.persistence.worlds.listPendingCommandBatches(worldId, world.currentVersion);
    const pendingRebaseByAircraftId = new Map<
      string,
      { readonly newBaseId: AirportId; readonly batchId: BatchId }
    >();
    for (const batch of pendingBatches) {
      for (const env of batch.commands) {
        if (env.airlineId !== playerAirline.id) continue;
        if (env.command.kind === 'RebaseAircraft') {
          pendingRebaseByAircraftId.set(env.command.aircraftId, {
            newBaseId: env.command.newBaseId,
            batchId: batch.id,
          });
        }
      }
    }

    const ownAircraft = Object.values(state.fleet)
      .filter((ac) => ac.ownerAirlineId === playerAirline.id)
      .sort((a, b) => compareCodepoint(a.id, b.id));

    const fromMin = Number(state.clock.simMinute);
    const toMin = fromMin + MINUTES_PER_WEEK;

    const fleetViews = ownAircraft.map((ac) => {
      const sched = state.schedules[ac.id];
      const acType = catalog.aircraftTypes.get(ac.typeId);
      const earliest =
        ac.lifecycle === 'sold'
          ? null
          : Number(
              computeEarliestUnfrozenTransitionMinute({
                state,
                aircraftId: ac.id,
                nextBoundaryMinute,
                catalog,
              }).earliestEffectiveMinute,
            );

      const minTurn = acType?.turnaroundMinutes ?? 0;
      const nextLegs =
        ac.lifecycle === 'sold'
          ? []
          : materializeAircraftOccurrences({
              state,
              aircraftId: ac.id,
              catalog,
              fromMinute: fromMin,
              toMinute: toMin,
              includeCarryIn: false,
              committedBeforeMinute: fromMin,
            }).map((leg) => ({
              id: leg.id,
              rotationId: leg.rotationId,
              serviceId: leg.serviceId,
              operatingAirlineId: leg.operatingAirlineId,
              originId: leg.originId,
              destinationId: leg.destinationId,
              departureMinute: Number(leg.departureMinute),
              arrivalMinute: Number(leg.arrivalMinute),
              capacity: leg.capacity,
              aircraftTypeId: ac.typeId,
              reservedSeats: leg.reservedSeats,
              aircraftId: leg.aircraftId,
              ...(leg.isFerry === true ? { isFerry: true } : {}),
              frozen: leg.frozen,
              dwellAfterArrivalMinutes: Math.max(minTurn, leg.reservedDwellAfterArrivalMinutes),
            }));

      const airborneRaw =
        ac.lifecycle === 'sold'
          ? null
          : ac.inFlightOccurrenceId
            ? (state.occurrences[ac.inFlightOccurrenceId] ?? null)
            : (Object.values(state.occurrences).find(
                (occ) =>
                  occ.aircraftId === ac.id &&
                  Number(occ.departureMinute) < fromMin &&
                  Number(occ.arrivalMinute) > fromMin,
              ) ?? null);
      const inFlightOccurrence =
        airborneRaw && Number(airborneRaw.arrivalMinute) > fromMin
          ? {
              id: airborneRaw.id,
              rotationId: airborneRaw.rotationId,
              serviceId: airborneRaw.serviceId,
              operatingAirlineId: airborneRaw.operatingAirlineId,
              originId: airborneRaw.originId,
              destinationId: airborneRaw.destinationId,
              departureMinute: Number(airborneRaw.departureMinute),
              arrivalMinute: Number(airborneRaw.arrivalMinute),
              capacity: airborneRaw.capacity,
              aircraftTypeId: ac.typeId,
              reservedSeats: airborneRaw.reservedSeats,
              aircraftId: airborneRaw.aircraftId,
              ...(airborneRaw.isFerry === true ? { isFerry: true } : {}),
              frozen: true,
              dwellAfterArrivalMinutes: Math.max(
                minTurn,
                airborneRaw.reservedDwellAfterArrivalMinutes,
              ),
            }
          : null;

      return {
        id: ac.id,
        ownerAirlineId: ac.ownerAirlineId,
        typeId: ac.typeId,
        maintenanceBaseId: ac.maintenanceBaseId,
        currentAirportId: ac.currentAirportId,
        lifecycle: ac.lifecycle,
        purchasePriceCents: ac.purchasePriceCents.toString(10),
        accumulatedDepreciationCents: ac.accumulatedDepreciationCents.toString(10),
        purchasedAtMinute: Number(ac.purchasedAtMinute),
        groundOccupancyUntilMinute: Number(ac.groundOccupancyUntilMinute),
        retirementEffectiveMinute:
          ac.retirementEffectiveMinute !== null ? Number(ac.retirementEffectiveMinute) : null,
        ageWeeks: ac.ageWeeks ?? 0,
        inFlightOccurrenceId: ac.inFlightOccurrenceId ?? null,
        inFlightOccurrence,
        ...(ac.lifecycle !== 'sold'
          ? { operationalState: resolveTailOperationalState(ac, state.clock.simMinute) }
          : {}),
        pendingTransition: ac.pendingTransition ?? null,
        ...(ac.cabinConfig !== undefined ? { cabinConfig: ac.cabinConfig } : {}),
        ...(acType !== undefined
          ? { configuredSeats: getAircraftConfiguredSeats(acType, ac.cabinConfig) }
          : {}),
        activeRevision: sched?.activeRevision ?? null,
        pendingRevisions: sched ? [...sched.pendingRevisions] : [],
        earliestUnfrozenTransitionMinute: earliest,
        nextOccurrences: nextLegs,
        pendingRebase: pendingRebaseByAircraftId.get(ac.id) ?? null,
      };
    });

    const aircraftTypes = [...catalog.aircraftTypes.values()].sort((a, b) =>
      compareCodepoint(a.id, b.id),
    );

    return {
      stateVersion: world.currentVersion,
      airlineId: playerAirline.id,
      nextBoundaryMinute: Number(nextBoundaryMinute),
      aircraftTypes,
      fleet: fleetViews,
    };
  }

  private assertBatchBelongsToActor(
    batch: CommandBatch,
    worldId: WorldId,
    playerAirlineId: AirlineId,
  ): void {
    for (const env of batch.commands) {
      if (env.worldId !== worldId) {
        throw new ApiHttpError({
          statusCode: 400,
          code: 'INVALID_INPUT',
          message: `Command "${env.id}" targets world "${env.worldId}", expected "${worldId}"`,
          details: { commandId: env.id, expectedWorldId: worldId, actualWorldId: env.worldId },
        });
      }
      if (env.airlineId !== playerAirlineId) {
        throw new ApiHttpError({
          statusCode: 403,
          code: 'FORBIDDEN',
          message: `Command "${env.id}" cannot act as rival airline "${env.airlineId}"`,
          details: { commandId: env.id, airlineId: env.airlineId },
        });
      }
    }
  }

  private mapPersistenceErrorToApiError(
    err: unknown,
    worldId: WorldId,
    fallbackCurrentVersion?: number,
  ): never {
    if (err instanceof ApiHttpError) {
      throw err;
    }
    if (err instanceof PlanQueueValidationError) {
      throw new ApiHttpError({
        statusCode: 422,
        code: err.code,
        message: err.message,
        details: err.details,
        ...(err.params !== undefined ? { params: err.params } : {}),
      });
    }
    if (err instanceof PersistenceNotFoundError) {
      throw new ApiHttpError({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: err.message,
        details: { worldId },
      });
    }
    if (err instanceof PersistenceConflictError) {
      if (err.code === 'WORLD_BUSY') {
        throw new ApiHttpError({
          statusCode: 409,
          code: 'WORLD_BUSY',
          message: err.message,
          details: { worldId },
          params: { worldId },
        });
      }
      if (err.code === 'STALE_VERSION') {
        throw new ApiHttpError({
          statusCode: 409,
          code: 'STALE_VERSION',
          message: err.message,
          details: {
            worldId,
            ...(fallbackCurrentVersion !== undefined
              ? { currentVersion: fallbackCurrentVersion }
              : {}),
          },
        });
      }
      if (err.code === 'DUPLICATE_ID') {
        throw new ApiHttpError({
          statusCode: 409,
          code: 'INVALID_INPUT',
          message: err.message,
          details: { worldId, reason: 'DUPLICATE_ID' },
        });
      }
      throw new ApiHttpError({
        statusCode: 422,
        code: 'INVALID_INPUT',
        message: err.message,
        details: { worldId, reason: err.code },
      });
    }
    throw err;
  }

  public async getPlanProjection(worldId: WorldId): Promise<PlanProjectionResponse> {
    const { world, state, catalog, playerAirline } = await this.loadOwnedWorld(worldId);
    if (resolveWorldClockMode(state.settings) === 'realtime') {
      const { projection } = PlanQueueValidator.validateAndProjectQueue({
        committedState: state,
        catalog,
        actorAirlineId: playerAirline.id,
        planQueueRevision: 0,
        pendingPlans: [],
      });
      return {
        ...projection,
        nextBoundaryMinute: Number(state.clock.simMinute),
      };
    }
    const cached = this.planProjectionCache.get(
      worldId,
      world.currentVersion,
      world.planQueueRevision,
    );
    if (cached) {
      return cached;
    }

    const pendingPlans = (
      await this.persistence.worlds.listPendingPlans(worldId, world.currentVersion)
    ).filter((p) => p.airlineId === playerAirline.id);

    const { projection } = PlanQueueValidator.validateAndProjectQueue({
      committedState: state,
      catalog,
      actorAirlineId: playerAirline.id,
      planQueueRevision: world.planQueueRevision,
      pendingPlans,
    });
    this.planProjectionCache.set(
      worldId,
      world.currentVersion,
      world.planQueueRevision,
      projection,
    );
    return projection;
  }

  public async forecastBatch(
    worldId: WorldId,
    batch: CommandBatch | undefined,
    options?: {
      readonly replaceBatchId?: BatchId;
      readonly amendBatches?: readonly ForecastBatchAmendmentItem[];
      readonly expectedQueueRevision?: number;
    },
  ): Promise<ForecastResponse> {
    const { world, state, catalog, playerAirline } = await this.loadOwnedWorld(worldId);
    const amendBatches = options?.amendBatches;
    const hasBatch = batch !== undefined;
    const hasAmend = amendBatches !== undefined && amendBatches.length > 0;

    if (!hasBatch && !hasAmend) {
      throw new ApiHttpError({
        statusCode: 400,
        code: 'INVALID_INPUT',
        message: 'ForecastRequest requires batch and/or non-empty amendBatches',
        details: { worldId, reason: 'EMPTY_FORECAST_REQUEST' },
      });
    }
    if (options?.replaceBatchId !== undefined && !hasBatch) {
      throw new ApiHttpError({
        statusCode: 400,
        code: 'INVALID_INPUT',
        message: 'replaceBatchId requires batch to be provided',
        details: { worldId, reason: 'MISSING_REPLACEMENT_BATCH', batchId: options.replaceBatchId },
      });
    }

    const seenTargetBatchIds = new Set<string>();
    if (options?.replaceBatchId !== undefined) {
      seenTargetBatchIds.add(options.replaceBatchId);
    }
    for (const item of amendBatches ?? []) {
      if (item.batch.id !== item.batchId) {
        throw new ApiHttpError({
          statusCode: 400,
          code: 'INVALID_INPUT',
          message: `Forecast amendBatches entry "${item.batchId}" disagrees with batch.id "${item.batch.id}"`,
          details: { worldId, batchId: item.batchId, payloadBatchId: item.batch.id },
        });
      }
      if (seenTargetBatchIds.has(item.batchId)) {
        throw new ApiHttpError({
          statusCode: 400,
          code: 'INVALID_INPUT',
          message: `Duplicate batchId "${item.batchId}" across replaceBatchId and amendBatches`,
          details: { worldId, reason: 'DUPLICATE_BATCH_ID', batchId: item.batchId },
        });
      }
      seenTargetBatchIds.add(item.batchId);
      this.assertBatchBelongsToActor(item.batch, worldId, playerAirline.id);
    }
    if (batch !== undefined) {
      this.assertBatchBelongsToActor(batch, worldId, playerAirline.id);
    }

    if (
      options?.expectedQueueRevision !== undefined &&
      world.planQueueRevision !== options.expectedQueueRevision
    ) {
      throw new ApiHttpError({
        statusCode: 409,
        code: 'STALE_VERSION',
        message: `Forecast expected planQueueRevision ${String(options.expectedQueueRevision)}, current is ${String(world.planQueueRevision)}`,
        details: {
          worldId,
          expectedQueueRevision: options.expectedQueueRevision,
          currentQueueRevision: world.planQueueRevision,
        },
      });
    }

    const isRealtimeWorld = resolveWorldClockMode(state.settings) === 'realtime';
    if (isRealtimeWorld) {
      if (seenTargetBatchIds.size > 0) {
        const firstTargetId = [...seenTargetBatchIds][0] ?? '';
        throw new ApiHttpError({
          statusCode: 404,
          code: 'NOT_FOUND',
          message: `Pending plan "${firstTargetId}" not found on realtime world "${worldId}"`,
          details: { worldId, batchId: firstTargetId },
        });
      }
      const normalizedRealtimeBatch =
        batch !== undefined
          ? {
              ...batch,
              commands: batch.commands.map((env) =>
                env.expectedVersion >= 0 && env.expectedVersion <= state.currentVersion
                  ? { ...env, expectedVersion: state.currentVersion }
                  : env,
              ),
            }
          : undefined;
      const result = forecastCommandBatch({
        state,
        catalog,
        airlineId: playerAirline.id,
        ...(normalizedRealtimeBatch !== undefined ? { batch: normalizedRealtimeBatch } : {}),
        nextBoundaryMinute: state.clock.simMinute,
        ownPendingBatches: [],
      });
      return {
        ...result,
        planQueueRevision: 0,
      };
    }

    const nextBoundaryMinute = asSimMinute(
      Math.ceil(Number(state.clock.simMinute) / MINUTES_PER_WEEK) * MINUTES_PER_WEEK,
    );

    const pendingAtCurrentVersion = await this.persistence.worlds.listPendingPlans(
      worldId,
      world.currentVersion,
    );
    const ownPendingPlans = pendingAtCurrentVersion.filter(
      (p) => p.airlineId === playerAirline.id,
    );
    const ownPendingIds = new Set<string>(ownPendingPlans.map((p) => p.batchId));
    const ownPending = ownPendingPlans.map((p) => p.batch);

    for (const targetId of seenTargetBatchIds) {
      if (!ownPendingIds.has(targetId)) {
        throw new ApiHttpError({
          statusCode: 404,
          code: 'NOT_FOUND',
          message: `Pending plan "${targetId}" not found on world "${worldId}"`,
          details: { worldId, batchId: targetId },
        });
      }
    }

    const result = forecastCommandBatch({
      state,
      catalog,
      airlineId: playerAirline.id,
      ...(batch !== undefined ? { batch } : {}),
      nextBoundaryMinute,
      ownPendingBatches: ownPending,
      ...(options?.replaceBatchId !== undefined ? { replaceBatchId: options.replaceBatchId } : {}),
      ...(amendBatches !== undefined ? { amendBatches } : {}),
    });

    return {
      ...result,
      planQueueRevision: world.planQueueRevision,
    };
  }

  public async submitCommandBatch(
    worldId: WorldId,
    requestOrBatch: CommandBatch | SubmitCommandBatchRequest,
  ): Promise<SubmitCommandBatchResponse> {
    const normalized: {
      readonly batch: CommandBatch;
      readonly expectedQueueRevision?: number;
      readonly idempotencyKey?: string;
      readonly label?: string | null;
    } =
      'batch' in requestOrBatch
        ? {
            batch: requestOrBatch.batch,
            ...(requestOrBatch.expectedQueueRevision !== undefined
              ? { expectedQueueRevision: requestOrBatch.expectedQueueRevision }
              : {}),
            ...(requestOrBatch.idempotencyKey !== undefined
              ? { idempotencyKey: requestOrBatch.idempotencyKey }
              : {}),
            ...(requestOrBatch.label !== undefined ? { label: requestOrBatch.label } : {}),
          }
        : {
            batch: requestOrBatch,
            ...('expectedQueueRevision' in requestOrBatch &&
            requestOrBatch.expectedQueueRevision !== undefined
              ? { expectedQueueRevision: requestOrBatch.expectedQueueRevision }
              : {}),
            ...('idempotencyKey' in requestOrBatch && requestOrBatch.idempotencyKey !== undefined
              ? { idempotencyKey: requestOrBatch.idempotencyKey }
              : {}),
            ...('label' in requestOrBatch && requestOrBatch.label !== undefined
              ? { label: requestOrBatch.label }
              : {}),
          };

    const { batch, expectedQueueRevision, idempotencyKey, label } = normalized;

    const initialLoaded = await this.loadOwnedWorld(worldId);
    if (resolveWorldClockMode(initialLoaded.state.settings) === 'realtime') {
      this.assertBatchBelongsToActor(batch, worldId, initialLoaded.playerAirline.id);
      return this.realtimeController.submitCommandBatch({
        worldId,
        catalog: initialLoaded.catalog,
        seedState: initialLoaded.state,
        batch,
        ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
        ...(label !== undefined ? { label } : {}),
      });
    }

    return this.withWorldMutationLock(worldId, async () => {
      const { world, state, catalog, playerAirline } = await this.loadOwnedWorld(worldId);
      this.assertBatchBelongsToActor(batch, worldId, playerAirline.id);

      const first = batch.commands[0];
      if (!first) {
        throw new ApiHttpError({
          statusCode: 400,
          code: 'INVALID_INPUT',
          message: 'CommandBatch must contain at least one command',
        });
      }

      let computedProjection = undefined as PlanProjectionResponse | undefined;
      let lockedVersion = world.currentVersion;

      try {
        const persisted = await this.persistence.worlds.enqueueCommandBatch(batch, {
          ...(expectedQueueRevision !== undefined ? { expectedQueueRevision } : {}),
          ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
          ...(label !== undefined ? { label } : {}),
          validateBeforeWrite: ({ world: lockedWorld, existingPendingPlans }) => {
            lockedVersion = lockedWorld.currentVersion;
            const nextQueueOrder =
              existingPendingPlans.reduce((max, p) => Math.max(max, p.queueOrder), -1) + 1;
            const candidatePlan: PersistedPendingPlanRecord = {
              worldId,
              batchId: batch.id,
              airlineId: playerAirline.id,
              expectedVersion: first.expectedVersion,
              queueOrder: nextQueueOrder,
              planRevision: 1,
              idempotencyKey: idempotencyKey ?? null,
              label: label ?? null,
              batch,
            };
            const validated = PlanQueueValidator.validateAndProjectQueue({
              committedState: state,
              catalog,
              actorAirlineId: playerAirline.id,
              planQueueRevision: lockedWorld.planQueueRevision + 1,
              pendingPlans: [...existingPendingPlans, candidatePlan],
            });
            computedProjection = validated.projection;
          },
        });

        if (!persisted.deduplicated) {
          if (computedProjection !== undefined) {
            this.planProjectionCache.set(
              worldId,
              lockedVersion,
              persisted.planQueueRevision,
              computedProjection,
            );
          } else {
            this.planProjectionCache.invalidateWorld(worldId);
          }
          await this.syncMidTurnWorldVaultSnapshot({
            worldId,
            version: lockedVersion,
            eventCursor: world.eventCursor,
            planQueueRevision: persisted.planQueueRevision,
            state,
          });
        }

        return {
          stateVersion: lockedVersion,
          planQueueRevision: persisted.planQueueRevision,
          batchId: persisted.batchId,
          queueOrder: persisted.queueOrder,
          planRevision: persisted.planRevision,
          status: persisted.status,
          expectedVersion: persisted.expectedVersion,
          deduplicated: persisted.deduplicated,
        };
      } catch (err) {
        this.mapPersistenceErrorToApiError(err, worldId, lockedVersion);
      }
    });
  }

  public async amendCommandBatch(
    worldId: WorldId,
    batchId: BatchId,
    request: AmendCommandBatchRequest,
  ): Promise<AmendCommandBatchResponse> {
    if (request.batch.id !== batchId) {
      throw new ApiHttpError({
        statusCode: 400,
        code: 'INVALID_INPUT',
        message: `Replacement batch.id "${request.batch.id}" must match URL batchId "${batchId}"`,
        details: { batchId, payloadBatchId: request.batch.id },
      });
    }

    return this.withWorldMutationLock(worldId, async () => {
      const { world, state, catalog, playerAirline } = await this.loadOwnedWorld(worldId);
      this.assertBatchBelongsToActor(request.batch, worldId, playerAirline.id);

      let computedProjection = undefined as PlanProjectionResponse | undefined;
      let lockedVersion = world.currentVersion;

      try {
        const result = await this.persistence.worlds.amendPendingCommandBatch({
          worldId,
          batchId,
          expectedWorldVersion: request.expectedWorldVersion,
          expectedQueueRevision: request.expectedQueueRevision,
          expectedPlanRevision: request.expectedPlanRevision,
          batch: request.batch,
          ...(request.idempotencyKey !== undefined
            ? { idempotencyKey: request.idempotencyKey }
            : {}),
          ...(request.label !== undefined ? { label: request.label } : {}),
          validateBeforeWrite: ({ world: lockedWorld, existingPendingPlans, targetPlan }) => {
            lockedVersion = lockedWorld.currentVersion;
            const candidatePlans = existingPendingPlans.map((plan) =>
              plan.batchId === batchId
                ? {
                    ...plan,
                    queueOrder: targetPlan.queueOrder,
                    planRevision: targetPlan.planRevision + 1,
                    label: request.label !== undefined ? request.label : plan.label,
                    batch: request.batch,
                  }
                : plan,
            );
            const validated = PlanQueueValidator.validateAndProjectQueue({
              committedState: state,
              catalog,
              actorAirlineId: playerAirline.id,
              planQueueRevision: lockedWorld.planQueueRevision + 1,
              pendingPlans: candidatePlans,
            });
            computedProjection = validated.projection;
          },
        });

        if (!result.deduplicated) {
          if (computedProjection !== undefined) {
            this.planProjectionCache.set(
              worldId,
              lockedVersion,
              result.planQueueRevision,
              computedProjection,
            );
          } else {
            this.planProjectionCache.invalidateWorld(worldId);
          }
          await this.syncMidTurnWorldVaultSnapshot({
            worldId,
            version: lockedVersion,
            eventCursor: world.eventCursor,
            planQueueRevision: result.planQueueRevision,
            state,
          });
        }

        return {
          stateVersion: lockedVersion,
          planQueueRevision: result.planQueueRevision,
          batchId: result.batch.batchId,
          queueOrder: result.batch.queueOrder,
          planRevision: result.batch.planRevision,
          status: result.batch.status,
        };
      } catch (err) {
        this.mapPersistenceErrorToApiError(err, worldId, lockedVersion);
      }
    });
  }

  public async cancelCommandBatch(
    worldId: WorldId,
    batchId: BatchId,
    request: CancelCommandBatchRequest,
  ): Promise<CancelCommandBatchResponse> {
    return this.withWorldMutationLock(worldId, async () => {
      const { world, state, catalog, playerAirline } = await this.loadOwnedWorld(worldId);
      for (const amend of request.amendBatches ?? []) {
        if (amend.batch.id !== amend.batchId) {
          throw new ApiHttpError({
            statusCode: 400,
            code: 'INVALID_INPUT',
            message: `Companion amendBatches entry "${amend.batchId}" disagrees with batch.id "${amend.batch.id}"`,
            details: { batchId: amend.batchId, payloadBatchId: amend.batch.id },
          });
        }
        this.assertBatchBelongsToActor(amend.batch, worldId, playerAirline.id);
      }

      let computedProjection = undefined as PlanProjectionResponse | undefined;
      let lockedVersion = world.currentVersion;

      try {
        const result = await this.persistence.worlds.cancelPendingCommandBatches({
          worldId,
          targetBatchId: batchId,
          expectedWorldVersion: request.expectedWorldVersion,
          expectedQueueRevision: request.expectedQueueRevision,
          expectedPlanRevision: request.expectedPlanRevision,
          ...(request.alsoCancelBatchIds ? { alsoCancelBatchIds: request.alsoCancelBatchIds } : {}),
          ...(request.amendBatches
            ? {
                amendBatches: request.amendBatches.map((item) => ({
                  batchId: item.batchId,
                  expectedPlanRevision: item.expectedPlanRevision,
                  batch: item.batch,
                  ...(item.label !== undefined ? { label: item.label } : {}),
                })),
              }
            : {}),
          validateBeforeWrite: ({ world: lockedWorld, remainingPlans }) => {
            lockedVersion = lockedWorld.currentVersion;
            const validated = PlanQueueValidator.validateAndProjectQueue({
              committedState: state,
              catalog,
              actorAirlineId: playerAirline.id,
              planQueueRevision: lockedWorld.planQueueRevision + 1,
              pendingPlans: remainingPlans,
            });
            computedProjection = validated.projection;
          },
        });

        if (computedProjection !== undefined) {
          this.planProjectionCache.set(
            worldId,
            lockedVersion,
            result.planQueueRevision,
            computedProjection,
          );
        } else {
          this.planProjectionCache.invalidateWorld(worldId);
        }

        await this.syncMidTurnWorldVaultSnapshot({
          worldId,
          version: lockedVersion,
          eventCursor: world.eventCursor,
          planQueueRevision: result.planQueueRevision,
          state,
        });

        return {
          stateVersion: lockedVersion,
          planQueueRevision: result.planQueueRevision,
          cancelledBatchIds: [...result.cancelledBatchIds],
          amendedBatchIds: [...result.amendedBatchIds],
        };
      } catch (err) {
        this.mapPersistenceErrorToApiError(err, worldId, lockedVersion);
      }
    });
  }

  public async advanceWorld(
    worldId: WorldId,
    request: AdvanceWorldRequest,
  ): Promise<AdvanceWorldResponse> {
    if (this.closing) {
      throw new ApiHttpError({
        statusCode: 409,
        code: 'WORLD_BUSY',
        message: 'Server is shutting down and cannot start new advance jobs',
        details: { worldId, reason: 'SERVER_SHUTTING_DOWN' },
        params: { worldId },
      });
    }
    return this.withWorldMutationLock(worldId, async () => {
      const { world, state } = await this.loadOwnedWorld(worldId);

      if (resolveWorldClockMode(state.settings) === 'realtime') {
        throw new ApiHttpError({
          statusCode: 422,
          code: 'INVALID_INPUT',
          message: `World "${worldId}" uses realtime clock mode; control playback via POST /api/v1/worlds/${worldId}/clock`,
          details: { reason: 'ADVANCE_REQUIRES_WEEKLY_WORLD', worldId },
        });
      }

    if (state.pausedForBankruptcy) {
      throw new ApiHttpError({
        statusCode: 422,
        code: 'INVALID_INPUT',
        message: `World "${worldId}" is paused due to airline bankruptcy; restart or load a save`,
        details: { reason: 'BANKRUPTCY_PAUSED', worldId },
      });
    }

    let submitted: Awaited<ReturnType<FencedWorldAdvanceCoordinator['submitAdvanceJob']>>;
    try {
      submitted = await this.coordinator.submitAdvanceJob({
        worldId,
        expectedVersion: request.expectedVersion,
        requestIdempotencyKey: request.idempotencyKey,
      });
    } catch (err) {
      if (err instanceof PersistenceConflictError) {
        if (err.code === 'STALE_VERSION') {
          throw new ApiHttpError({
            statusCode: 409,
            code: 'STALE_VERSION',
            message: err.message,
            details: {
              expectedVersion: request.expectedVersion,
              currentVersion: world.currentVersion,
            },
            params: {
              expectedVersion: request.expectedVersion,
              currentVersion: world.currentVersion,
            },
          });
        }
        if (err.code === 'WORLD_BUSY') {
          throw new ApiHttpError({
            statusCode: 409,
            code: 'WORLD_BUSY',
            message: err.message,
            details: { worldId },
            params: { worldId },
          });
        }
      }
      throw err;
    }

    if (!submitted.deduplicated) {
      const enqueuedAtMs = nowMs();
      const targetMinute =
        request.targetMinute !== undefined ? asSimMinute(request.targetMinute) : undefined;
      const runPromise = this.coordinator
        .executeAdvanceJob({
          worldId,
          jobId: submitted.job.id,
          enqueuedAtMs,
          ...(targetMinute !== undefined ? { targetMinute } : {}),
        })
        .then(() => undefined)
        .catch(async (err: unknown) => {
          try {
            const currentJob = await this.persistence.worlds.getJob(worldId, submitted.job.id);
            if (currentJob && (currentJob.status === 'PENDING' || currentJob.status === 'RUNNING')) {
              await this.persistence.worlds.failAdvanceJob({
                worldId,
                jobId: submitted.job.id,
                claimToken: currentJob.fencingToken,
                error: {
                  code: 'INTERNAL_ERROR',
                  message: err instanceof Error ? err.message : String(err),
                },
                markWorldFailed: false,
              });
            }
          } catch {
            // Ignore secondary error if lease was already reclaimed or closed.
          }
        })
        .finally(() => {
          this.inFlightJobs.delete(runPromise);
          this.inFlightJobsById.delete(submitted.job.id);
        });

      this.inFlightJobs.add(runPromise);
      this.inFlightJobsById.set(submitted.job.id, runPromise);
    }

      return {
        jobId: submitted.job.id,
        worldId: submitted.job.worldId,
        status: submitted.job.status,
        stage: submitted.job.stage,
        inputVersion: submitted.job.inputVersion,
        committedVersion: submitted.job.committedVersion,
        deduplicated: submitted.deduplicated,
      };
    });
  }

  public async getJob(worldId: WorldId, jobId: JobId): Promise<GetJobResponse> {
    await this.assertOwnedWorldRecord(worldId);
    const job = await this.persistence.worlds.getJob(worldId, jobId);
    if (!job) {
      throw new ApiHttpError({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: `Job "${jobId}" not found on world "${worldId}"`,
        details: { worldId, jobId },
      });
    }
    if (job.status === 'SUCCEEDED' || job.status === 'FAILED') {
      const pendingTail = this.inFlightJobsById.get(jobId);
      if (pendingTail) {
        await pendingTail;
      }
    }
    return {
      jobId: job.id,
      worldId: job.worldId,
      status: job.status,
      stage: job.stage,
      inputVersion: job.inputVersion,
      committedVersion: job.committedVersion,
      error: job.error,
    };
  }

  public async setWorldClock(
    worldId: WorldId,
    request: SetWorldClockRequest,
  ): Promise<SetWorldClockResponse> {
    const { state, catalog } = await this.loadOwnedWorld(worldId);
    if (resolveWorldClockMode(state.settings) !== 'realtime') {
      throw new ApiHttpError({
        statusCode: 422,
        code: 'INVALID_INPUT',
        message: `Clock controls require a realtime world ("${worldId}" is weekly)`,
        details: { worldId, reason: 'CLOCK_CONTROL_REQUIRES_REALTIME_WORLD' },
      });
    }
    if (request.paused === false) {
      await this.realtimeController.pauseAndFlushOtherWorlds(worldId);
    }
    return this.realtimeController.setClock({
      worldId,
      catalog,
      seedState: state,
      ...(request.paused !== undefined ? { paused: request.paused } : {}),
      ...(request.speed !== undefined ? { speed: request.speed } : {}),
    });
  }

  public async assertRealtimeStreamAccessible(worldId: WorldId): Promise<void> {
    const { state } = await this.loadOwnedWorld(worldId);
    if (resolveWorldClockMode(state.settings) !== 'realtime') {
      throw new ApiHttpError({
        statusCode: 422,
        code: 'INVALID_INPUT',
        message: `Realtime SSE stream requires a realtime world ("${worldId}" is weekly)`,
        details: { worldId, reason: 'STREAM_REQUIRES_REALTIME_WORLD' },
      });
    }
  }

  public async subscribeWorldStream(
    worldId: WorldId,
    callbacks: SseStreamCallbacks,
  ): Promise<{ readonly unsubscribe: () => void }> {
    const { state, catalog } = await this.loadOwnedWorld(worldId);
    if (resolveWorldClockMode(state.settings) !== 'realtime') {
      throw new ApiHttpError({
        statusCode: 422,
        code: 'INVALID_INPUT',
        message: `Realtime SSE stream requires a realtime world ("${worldId}" is weekly)`,
        details: { worldId, reason: 'STREAM_REQUIRES_REALTIME_WORLD' },
      });
    }
    return this.realtimeController.subscribeStream({
      worldId,
      catalog,
      seedState: state,
      callbacks,
    });
  }

  public getActiveStreamSubscriberCount(worldId: WorldId): number {
    return this.realtimeController.getSubscriberCount(worldId);
  }

  public async pauseAndFlushAllRealtimeWorlds(): Promise<void> {
    await this.realtimeController.pauseAndFlushAllWorlds();
  }

  public async getReports(
    worldId: WorldId,
    query: ReportsQuery,
  ): Promise<GetReportsResponse> {
    const { world, state, playerAirline } = await this.loadOwnedWorld(worldId);
    const resident = this.realtimeController.getResidentView(worldId);

    const persistedLedgerEntries = await this.persistence.worlds.listLedgerEntries(
      worldId,
      playerAirline.id,
    );
    const seenLedgerIds = new Set<string>(persistedLedgerEntries.map((e) => e.entryId));
    const ownLedgerEntries = [...persistedLedgerEntries];
    for (const extra of resident?.unflushedLedgerEntries ?? []) {
      if (extra.airlineId === playerAirline.id && !seenLedgerIds.has(extra.entryId)) {
        seenLedgerIds.add(extra.entryId);
        ownLedgerEntries.push(extra);
      }
    }

    const persistedWeeklyReports = await this.persistence.worlds.listWeeklyReports(worldId);
    const weeklyReportMap = new Map<string, (typeof persistedWeeklyReports)[number]>();
    for (const r of persistedWeeklyReports) {
      weeklyReportMap.set(`${String(r.week)}:${r.airlineId}`, r);
    }
    for (const extraReport of resident?.unflushedWeeklyReports ?? []) {
      weeklyReportMap.set(`${String(extraReport.week)}:${extraReport.airlineId}`, extraReport);
    }
    const allWeeklyReports = [...weeklyReportMap.values()].sort((a, b) =>
      a.week !== b.week ? a.week - b.week : compareCodepoint(a.airlineId, b.airlineId),
    );

    const inWeekRange = (week: number) =>
      (query.fromWeek === undefined || week >= query.fromWeek) &&
      (query.toWeek === undefined || week <= query.toWeek);

    const marketIntel = this.marketIntelPolicy(state, playerAirline.id);

    const ownReports = allWeeklyReports
      .filter((r) => r.airlineId === playerAirline.id && inWeekRange(r.week))
      .map((r) => {
        const metrics =
          typeof r.metricsJson === 'object' && r.metricsJson !== null && !Array.isArray(r.metricsJson)
            ? (r.metricsJson as Record<string, unknown>)
            : {};
        const ownServiceTraffic = parseOwnServiceTrafficList(metrics.serviceTraffic);
        return {
          week: r.week,
          airlineId: asAirlineId(r.airlineId),
          localPassengers: typeof metrics.localPassengers === 'string' ? metrics.localPassengers : '0',
          throughPassengers:
            typeof metrics.throughPassengers === 'string' ? metrics.throughPassengers : '0',
          transferPassengers:
            typeof metrics.transferPassengers === 'string' ? metrics.transferPassengers : '0',
          localPassengerShareBps:
            typeof metrics.localPassengerShareBps === 'number'
              ? metrics.localPassengerShareBps
              : null,
          throughPassengerShareBps:
            typeof metrics.throughPassengerShareBps === 'number'
              ? metrics.throughPassengerShareBps
              : null,
          transferPassengerShareBps:
            typeof metrics.transferPassengerShareBps === 'number'
              ? metrics.transferPassengerShareBps
              : null,
          ...(ownServiceTraffic !== undefined ? { serviceTraffic: ownServiceTraffic } : {}),
          metrics,
        };
      });

    // Strict rival private-finance redaction: expose ONLY public market share / completed trips / fleet & flight counts,
    // plus public DOT T-100 historical per-service traffic (departures, offeredSeats, boardedPassengers, loadFactorBps —
    // zero revenue/cost/profit fields) when permitted by `resolveMarketIntelAccess`.
    const rivalPublicReports: PublicRivalWeeklySummary[] = [];
    for (const r of allWeeklyReports) {
      if (r.airlineId === playerAirline.id || !inWeekRange(r.week)) continue;
      const rivalAirline = state.airlines[r.airlineId];
      if (!rivalAirline) continue;
      const m =
        typeof r.metricsJson === 'object' && r.metricsJson !== null && !Array.isArray(r.metricsJson)
          ? (r.metricsJson as Record<string, unknown>)
          : {};

      const marketShareByOdRaw =
        typeof m.marketShareByOdBps === 'object' &&
        m.marketShareByOdBps !== null &&
        !Array.isArray(m.marketShareByOdBps)
          ? (m.marketShareByOdBps as Record<string, number>)
          : {};

      const publicServiceTraffic = marketIntel.rivalHistoricalRouteTraffic
        ? parsePublicServiceTrafficList(m.serviceTraffic)
        : undefined;

      rivalPublicReports.push({
        weekIndex: r.week,
        airlineId: rivalAirline.id,
        airlineName: rivalAirline.name,
        status: rivalAirline.status,
        completedOdTrips: typeof m.completedOdTrips === 'string' ? m.completedOdTrips : '0',
        marketShareBps: typeof m.marketShareBps === 'number' ? m.marketShareBps : null,
        marketShareByOdBps: marketShareByOdRaw,
        flightsCompleted: typeof m.flightsCompleted === 'number' ? m.flightsCompleted : 0,
        activeAircraftCount: typeof m.activeAircraftCount === 'number' ? m.activeAircraftCount : 0,
        ...(publicServiceTraffic !== undefined ? { serviceTraffic: publicServiceTraffic } : {}),
      });
    }

    const isRealtimeWorld = resolveWorldClockMode(state.settings) === 'realtime';
    const rollingViews = isRealtimeWorld
      ? buildRolling7dReportViews({
          state,
          playerAirlineId: playerAirline.id,
          allowRivalHistoricalTraffic: marketIntel.rivalHistoricalRouteTraffic,
        })
      : undefined;

    const l = playerAirline.ledger;
    return {
      stateVersion: world.currentVersion,
      airlineId: playerAirline.id,
      currentLedger: {
        cash: l.cash.toString(10),
        aircraft_assets: l.aircraft_assets.toString(10),
        accumulated_depreciation: l.accumulated_depreciation.toString(10),
        debt: l.debt.toString(10),
        equity: l.equity.toString(10),
        ticket_revenue: l.ticket_revenue.toString(10),
        ancillary_revenue: l.ancillary_revenue.toString(10),
        operating_expenses: l.operating_expenses.toString(10),
        depreciation_expense: l.depreciation_expense.toString(10),
        interest_expense: l.interest_expense.toString(10),
      },
      ledgerEntries: ownLedgerEntries.map((e) => ({
        entryId: e.entryId,
        version: e.version,
        account: e.account,
        debitCents: e.debitCents.toString(10),
        creditCents: e.creditCents.toString(10),
        transactionId: e.transactionId,
        settlementId: e.settlementId,
      })),
      ...(rollingViews
        ? {
            rolling7d: rollingViews.rolling7d,
            rolling7dServiceTraffic: rollingViews.rolling7dServiceTraffic,
            rivalRolling7d: rollingViews.rivalRolling7d,
          }
        : {}),
      weeklyReports: ownReports,
      rivalPublicReports,
    };
  }

  public async getWorldOverview(worldId: WorldId): Promise<GetWorldOverviewResponse> {
    const { world, state, playerAirline } = await this.loadOwnedWorld(worldId);
    const summary = await this.buildWorldSummaryResponse(worldId, state, world);
    const marketIntel = this.marketIntelPolicy(state, playerAirline.id);
    const rollingViews = buildRolling7dReportViews({
      state,
      playerAirlineId: playerAirline.id,
      allowRivalHistoricalTraffic: marketIntel.rivalHistoricalRouteTraffic,
    });
    const pendingTransitions: StagedTailTransitionReceipt[] = [];
    for (const ac of Object.values(state.fleet)
      .filter((a) => a.ownerAirlineId === playerAirline.id && a.lifecycle !== 'sold')
      .sort((a, b) => compareCodepoint(a.id, b.id))) {
      if (ac.pendingTransition !== undefined) {
        pendingTransitions.push({
          aircraftId: ac.id,
          operationalState: resolveTailOperationalState(ac, state.clock.simMinute),
          transition: ac.pendingTransition,
        });
      }
    }

    return {
      worldId,
      stateVersion: world.currentVersion,
      simMinute: Number(world.simMinute),
      clockMode: resolveWorldClockMode(state.settings),
      ...(summary.clock ? { clock: summary.clock } : {}),
      player: summary.player,
      rolling7d: rollingViews.rolling7d,
      rolling7dServiceTraffic: rollingViews.rolling7dServiceTraffic,
      rivals: summary.rivals,
      rivalRolling7d: rollingViews.rivalRolling7d,
      pendingTransitions,
    };
  }

  public async getWorldFinance(
    worldId: WorldId,
    query: ReportsQuery,
  ): Promise<GetWorldFinanceResponse> {
    const { world, state, playerAirline } = await this.loadOwnedWorld(worldId);
    const reports = await this.getReports(worldId, query);
    const clockMode = resolveWorldClockMode(state.settings);
    const marketIntel = this.marketIntelPolicy(state, playerAirline.id);
    const rollingViews =
      reports.rolling7d !== undefined &&
      reports.rolling7dServiceTraffic !== undefined &&
      reports.rivalRolling7d !== undefined
        ? {
            rolling7d: reports.rolling7d,
            rolling7dServiceTraffic: reports.rolling7dServiceTraffic,
            rivalRolling7d: reports.rivalRolling7d,
          }
        : buildRolling7dReportViews({
            state,
            playerAirlineId: playerAirline.id,
            allowRivalHistoricalTraffic: marketIntel.rivalHistoricalRouteTraffic,
          });
    return {
      ...reports,
      simMinute: Number(world.simMinute),
      clockMode,
      rolling7d: rollingViews.rolling7d,
      rolling7dServiceTraffic: rollingViews.rolling7dServiceTraffic,
      rivalRolling7d: rollingViews.rivalRolling7d,
    };
  }

  public async exportSaveBundle(worldId: WorldId): Promise<WorldSaveBundle> {
    await this.assertOwnedWorldRecord(worldId);
    await this.realtimeController.flushWorldIfDirty(worldId);
    await this.loadOwnedWorld(worldId);
    const exported = await exportWorld({
      repo: this.persistence.worlds,
      worldId,
      includeCommandHistory: true,
    });
    return exported.bundle;
  }

  public async importSaveBundle(rawBody: unknown): Promise<WorldSummaryResponse> {
    // Support both `{ bundle: <WorldSaveBundle> }` wrapper and direct `WorldSaveBundle` body.
    const candidateBundle =
      typeof rawBody === 'object' &&
      rawBody !== null &&
      !Array.isArray(rawBody) &&
      'bundle' in rawBody &&
      !('format' in rawBody)
        ? rawBody.bundle
        : rawBody;

    // Ensure the catalog referenced by the bundle is available if it's the default MVP catalog.
    if (
      typeof candidateBundle === 'object' &&
      candidateBundle !== null &&
      typeof (candidateBundle as { catalogId?: unknown }).catalogId === 'string'
    ) {
      const catId = (candidateBundle as { catalogId: string }).catalogId as CatalogId;
      const existingCat = await this.persistence.worlds.getCatalogBundle(catId);
      if (!existingCat) {
        const def = this.getDefaultCatalog();
        if (def.bundle.catalogId === catId) {
          await this.persistence.worlds.upsertCatalog(def.bundle, def.contentHash);
        }
      }
    }

    const newWorldId = asWorldId(`w-imp-${randomUUID().slice(0, 12)}`);

    try {
      const imported = await importWorld({
        repo: this.persistence.worlds,
        shadowVault: this.shadowVault,
        bundleInput: candidateBundle,
        newWorldId,
        ownerId: this.localActorId,
      });
      const importedCatalog = await this.resolveCatalogForWorldRecord(imported.world.catalogId);
      this.rememberVerifiedWorldState(
        imported.world.id,
        imported.world.currentVersion,
        imported.world.eventCursor,
        imported.state,
        importedCatalog,
      );
      this.rememberCanonicalBuffer(imported.world.id, {
        version: imported.world.currentVersion,
        eventCursor: imported.world.eventCursor,
        stateHash: imported.stateHash,
        bytes: imported.canonicalStateBytes,
      });
      await this.realtimeController.pauseAndFlushOtherWorlds(imported.world.id);
      return await this.buildWorldSummaryResponse(imported.world.id, imported.state, imported.world);
    } catch (err) {
      if (err instanceof SaveImportValidationError) {
        const isSchemaOrSize =
          err.reason === 'BUNDLE_SIZE' || err.reason === 'BUNDLE_SCHEMA';
        throw new ApiHttpError({
          statusCode: isSchemaOrSize ? 400 : 422,
          code: err.code,
          message: err.message,
          details: { reason: err.reason },
        });
      }
      if (err instanceof PersistenceNotFoundError) {
        throw new ApiHttpError({
          statusCode: 404,
          code: 'NOT_FOUND',
          message: err.message,
        });
      }
      throw err;
    }
  }

  public async listAllSaves(): Promise<ListSavesResponse> {
    const rows = await this.persistence.worlds.listWorldSaves(this.localActorId);
    return {
      saves: rows.map(mapPersistedSaveSlot),
    };
  }

  public async listWorldSaves(worldId: WorldId): Promise<ListSavesResponse> {
    await this.assertOwnedWorldRecord(worldId);
    const rows = await this.persistence.worlds.listWorldSavesByWorld(worldId);
    return {
      saves: rows.map(mapPersistedSaveSlot),
    };
  }

  public async createWorldSave(
    worldId: WorldId,
    request: CreateWorldSaveRequest,
  ): Promise<CreateWorldSaveResponse> {
    await this.assertOwnedWorldRecord(worldId);
    await this.realtimeController.flushWorldIfDirty(worldId);
    return this.withWorldMutationLock(worldId, async () => {
      const { world, state, playerAirline } = await this.loadOwnedWorld(worldId);

      if (world.status !== 'READY') {
        throw new ApiHttpError({
          statusCode: 409,
          code: 'WORLD_BUSY',
          message: `World "${worldId}" is currently ${world.status} and cannot be saved while advancing`,
          details: { worldId, status: world.status },
          params: { worldId },
        });
      }

      let targetSaveId: SaveId;
      let createdAt = new Date();
      const updatedAt = new Date();

      if (request.overwriteSaveId !== undefined) {
        const existing = await this.persistence.worlds.getWorldSave(request.overwriteSaveId);
        if (!existing) {
          throw new ApiHttpError({
            statusCode: 404,
            code: 'NOT_FOUND',
            message: `Save slot "${request.overwriteSaveId}" not found`,
            details: { saveId: request.overwriteSaveId },
          });
        }
        if (existing.worldId !== worldId) {
          throw new ApiHttpError({
            statusCode: 422,
            code: 'INVALID_INPUT',
            message: `Save slot "${request.overwriteSaveId}" belongs to world "${existing.worldId}", not "${worldId}"`,
            details: {
              reason: 'SAVE_WORLD_MISMATCH',
              saveId: request.overwriteSaveId,
              targetWorldId: worldId,
              actualWorldId: existing.worldId,
            },
          });
        }
        if (existing.slotKind !== 'manual') {
          throw new ApiHttpError({
            statusCode: 422,
            code: 'INVALID_INPUT',
            message: `Cannot overwrite non-manual (${existing.slotKind}) save slot "${request.overwriteSaveId}"`,
            details: {
              reason: 'CANNOT_OVERWRITE_AUTOSAVE',
              saveId: request.overwriteSaveId,
              slotKind: existing.slotKind,
            },
          });
        }
        targetSaveId = existing.saveId;
        createdAt = existing.createdAt;
      } else {
        targetSaveId = asSaveId(`save-${randomUUID().slice(0, 12)}`);
      }

      const { canonicalStateBytes, stateHash } = this.getOrEncodeCanonicalBuffer(
        worldId,
        world.currentVersion,
        world.eventCursor,
        state,
      );

      let fleetCount = 0;
      for (const ac of Object.values(state.fleet)) {
        if (ac.ownerAirlineId === playerAirline.id && ac.lifecycle !== 'sold') {
          fleetCount += 1;
        }
      }
      let routeCount = 0;
      for (const svc of Object.values(state.services)) {
        if (svc.airlineId === playerAirline.id && svc.lifecycle !== 'discontinued') {
          routeCount += 1;
        }
      }

      const operatingBaseIds = [...getAirlineOperatingBaseIds(playerAirline)];
      const weekNumber = Math.floor(Number(world.simMinute) / MINUTES_PER_WEEK);
      const weeklyReports = await this.snapshotWeeklyReportsForSave(worldId);
      const pendingRows = await this.persistence.worlds.listPendingPlans(
        worldId,
        world.currentVersion,
      );
      const pendingPlans: SaveEnvelopePendingPlan[] = pendingRows.map((p) => ({
        batch: p.batch,
        queueOrder: p.queueOrder,
        planRevision: p.planRevision,
        idempotencyKey: p.idempotencyKey,
        label: p.label,
      }));
      const lastWeekReplay = await this.readVerifiedLastWeekReplay(worldId);

      const receipt = await this.shadowVault.writeWorldSaveEnvelope({
        saveId: targetSaveId,
        worldId,
        slotKind: 'manual',
        name: request.name,
        airlineName: playerAirline.name,
        operatingBaseIds,
        simMinute: world.simMinute,
        weekNumber,
        cashCents: playerAirline.ledger.cash,
        fleetCount,
        routeCount,
        stateVersion: world.currentVersion,
        planQueueRevision: world.planQueueRevision,
        stateHash,
        createdAtIso: createdAt.toISOString(),
        updatedAtIso: updatedAt.toISOString(),
        canonicalStateBytes,
        weeklyReports,
        pendingPlans,
        lastWeekReplay,
      });

      const persisted = await this.persistence.worlds.upsertWorldSave({
        saveId: targetSaveId,
        worldId,
        slotKind: 'manual',
        name: request.name,
        airlineName: playerAirline.name,
        operatingBaseIds,
        simMinute: world.simMinute,
        weekNumber,
        cashCents: playerAirline.ledger.cash,
        fleetCount,
        routeCount,
        pendingPlanCount: pendingPlans.length,
        stateVersion: world.currentVersion,
        stateHash,
        compressedByteLength: receipt.compressedBytes,
        createdAt,
        updatedAt,
        updateLastManualSaveVersion: true,
      });

      await this.persistence.checkpoint();

      return {
        save: mapPersistedSaveSlot(persisted),
        lastManualSaveVersion: world.currentVersion,
      };
    });
  }

  public async loadSaveSlot(saveId: SaveId): Promise<WorldSummaryResponse> {
    const totalStart = nowMs();
    const tRead1 = nowMs();
    const meta = await this.persistence.worlds.getWorldSave(saveId);
    if (!meta) {
      throw new ApiHttpError({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: `Save slot "${saveId}" not found`,
        details: { saveId },
      });
    }

    return this.withWorldMutationLock(meta.worldId, async () => {
      await this.realtimeController.pauseAndFlushOtherWorlds(meta.worldId);
      const existingWorld = await this.persistence.worlds.getWorld(meta.worldId);
    if (existingWorld && existingWorld.ownerId !== this.localActorId) {
      throw new ApiHttpError({
        statusCode: 403,
        code: 'FORBIDDEN',
        message: `Actor "${this.localActorId}" does not own world "${meta.worldId}"`,
        details: { worldId: meta.worldId, saveId },
      });
    }
    if (existingWorld && existingWorld.status === 'RUNNING') {
      throw new ApiHttpError({
        statusCode: 409,
        code: 'WORLD_BUSY',
        message: `World "${meta.worldId}" is currently RUNNING and cannot load a save slot`,
        details: { worldId: meta.worldId, saveId },
        params: { worldId: meta.worldId },
      });
    }

    const envelope = await this.shadowVault.readVerifiedWorldSaveEnvelope(saveId);
    const readSaveMs = nowMs() - tRead1;
    if (!envelope) {
      throw new ApiHttpError({
        statusCode: 422,
        code: 'INVALID_INPUT',
        message: `Save slot "${saveId}" payload is missing or failed integrity verification`,
        details: { reason: 'SAVE_BLOB_CORRUPT_OR_MISSING', saveId },
      });
    }
    if (envelope.worldId !== meta.worldId || envelope.stateHash !== meta.stateHash) {
      throw new ApiHttpError({
        statusCode: 422,
        code: 'INVALID_INPUT',
        message: `Save slot "${saveId}" metadata disagrees with compressed save envelope`,
        details: { reason: 'SAVE_METADATA_MISMATCH', saveId },
      });
    }
    if (envelope.state.ownerId !== this.localActorId) {
      throw new ApiHttpError({
        statusCode: 403,
        code: 'FORBIDDEN',
        message: `Actor "${this.localActorId}" does not own save "${saveId}"`,
        details: { saveId },
      });
    }

    const { bundle: catalogBundle, catalogIndex, perf: catPerf } =
      await this.ensureCatalogAvailableWithPerf(envelope.state.catalogId);
    if (catalogBundle.version !== envelope.state.catalogVersion) {
      throw new ApiHttpError({
        statusCode: 422,
        code: 'INVALID_INPUT',
        message: `Save "${saveId}" requires catalog ${envelope.state.catalogId}@${envelope.state.catalogVersion}, host holds ${catalogBundle.version}`,
        details: { reason: 'CATALOG_VERSION_MISMATCH', saveId },
      });
    }

    const invariantCheck = validateWorldStateInvariants({
      state: envelope.state,
      catalog: catalogIndex,
    });
    if (!invariantCheck.ok) {
      throw new ApiHttpError({
        statusCode: 422,
        code: 'INVALID_INPUT',
        message: `Save "${saveId}" failed invariant (${invariantCheck.violation.category}): ${invariantCheck.violation.message}`,
        details: { reason: invariantCheck.violation.category, saveId },
      });
    }

      const playerAirline = this.findPlayerAirline(envelope.state);
      if (envelope.pendingPlans.length > 0) {
        try {
          PlanQueueValidator.validateQueueOnly({
            committedState: envelope.state,
            catalog: catalogIndex,
            actorAirlineId: playerAirline.id,
            pendingPlans: envelope.pendingPlans.map((p) => ({
              batchId: p.batch.id,
              batch: p.batch,
            })),
          });
        } catch (err) {
          this.mapPersistenceErrorToApiError(err, envelope.worldId, envelope.state.currentVersion);
        }
      }

      const tPersist = nowMs();
      const restoredWorld = await this.persistence.worlds.restoreWorldFromSave({
        worldId: envelope.worldId,
        ownerId: envelope.state.ownerId,
        name: envelope.state.name,
        seed: envelope.state.seed,
        rulesVersion: envelope.state.rulesVersion,
        catalogId: envelope.state.catalogId,
        catalogVersion: envelope.state.catalogVersion,
        schemaVersion: envelope.state.schemaVersion,
        stateVersion: envelope.state.currentVersion,
        planQueueRevision: envelope.planQueueRevision,
        simMinute: asSimMinute(Number(envelope.state.clock.simMinute)),
        eventCursor: formatEventCursor(envelope.state.clock),
        stateJson: envelope.stateJson,
        stateHash: envelope.stateHash,
        // Always align lastManualSaveVersion to the loaded slot's stateVersion so loading a save never looks dirty.
        lastManualSaveVersion: envelope.stateVersion,
        weeklyReports: envelope.weeklyReports,
        ...(envelope.pendingPlans.length > 0 ? { pendingPlans: envelope.pendingPlans } : {}),
        ...(envelope.lastWeekReplay !== null
          ? {
              lastWeekReplay: {
                weekIndex: envelope.lastWeekReplay.weekIndex,
                stateVersion: envelope.state.currentVersion,
                payloadJson: envelope.lastWeekReplay,
              },
            }
          : {}),
      });
      const dbPersistMs = nowMs() - tPersist;

      // Evict and re-hydrate WorldWorker + refresh read/plan caches and shadow vault world snapshot.
      this.verifiedReadCache.delete(envelope.worldId);
      this.latestCanonicalBuffers.delete(envelope.worldId);
      this.planProjectionCache.invalidateWorld(envelope.worldId);
      const tHydrate = nowMs();
      if (resolveWorldClockMode(envelope.state.settings) === 'realtime') {
        await this.realtimeController.resetWorldAfterRestore({
          worldId: envelope.worldId,
          restoredWorld,
          restoredState: envelope.state,
          catalog: catalogIndex,
        });
      } else {
        await this.coordinator.rehydrateWorldAfterRestore({
          worldId: envelope.worldId,
          catalogBundle,
          stateJson: envelope.stateJson,
          stateHash: envelope.stateHash,
          version: envelope.state.currentVersion,
        });
      }
      const workerHydrateMs = nowMs() - tHydrate;

      emitPerfLog({
        logger: this.logger,
        perfOp: 'world.load',
        totalMs: nowMs() - totalStart,
        stagesMs: {
          catalogLoadAndZodMs: catPerf.catalogLoadAndZodMs,
          catalogIndexBuildMs: catPerf.catalogIndexBuildMs,
          odPoolSpawnMs: catPerf.odPoolSpawnMs,
          odMatrixComputeMs: catPerf.odMatrixComputeMs,
          initialWorldSeedMs: 0,
          dbReadAndParseMs: readSaveMs + catPerf.dbReadAndParseMs,
          workerHydrateMs,
          stateHashMs: 0,
          dbPersistMs: catPerf.dbPersistMs + dbPersistMs,
        },
        meta: {
          worldId: envelope.worldId,
          saveId,
          source: 'save_slot',
          cacheHit: catPerf.cacheHit,
        },
      });

      this.rememberVerifiedWorldState(
        envelope.worldId,
        restoredWorld.currentVersion,
        restoredWorld.eventCursor,
        envelope.state,
        catalogIndex,
      );
      this.rememberCanonicalBuffer(envelope.worldId, {
        version: restoredWorld.currentVersion,
        eventCursor: restoredWorld.eventCursor,
        stateHash: envelope.stateHash,
        bytes: envelope.canonicalStateBytes,
      });

      await this.shadowVault.writeWorldSnapshot({
        worldId: envelope.worldId,
        version: restoredWorld.currentVersion,
        planQueueRevision: restoredWorld.planQueueRevision,
        pendingPlans: envelope.pendingPlans,
        lastWeekReplay: envelope.lastWeekReplay,
        stateHash: envelope.stateHash,
        canonicalStateBytes: envelope.canonicalStateBytes,
      });
      await this.persistence.checkpoint();

      return this.buildWorldSummaryResponse(envelope.worldId, envelope.state, restoredWorld);
    });
  }

  public async deleteSaveSlot(saveId: SaveId): Promise<DeleteWorldSaveResponse> {
    const existing = await this.persistence.worlds.getWorldSave(saveId);
    if (!existing) {
      throw new ApiHttpError({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: `Save slot "${saveId}" not found`,
        details: { saveId },
      });
    }
    await this.assertOwnedWorldRecord(existing.worldId);
    await this.persistence.worlds.deleteWorldSave(saveId);
    await this.shadowVault.deleteSaveBlob(saveId);
    await this.persistence.checkpoint();
    return {
      saveId,
      deleted: true,
    };
  }

  public async updateWorldSettings(
    worldId: WorldId,
    request: UpdateWorldSettingsRequest,
  ): Promise<UpdateWorldSettingsResponse> {
    await this.assertOwnedWorldRecord(worldId);
    const updated = await this.persistence.worlds.updateWorldAutosaveEnabled(
      worldId,
      request.autosaveEnabled,
    );
    this.realtimeController.updateResidentAutosaveEnabled(worldId, updated.autosaveEnabled);
    return {
      worldId: updated.id,
      autosaveEnabled: updated.autosaveEnabled,
    };
  }

  public async hasActiveAdvanceJobs(): Promise<boolean> {
    if (this.inFlightJobs.size > 0) {
      return true;
    }
    return this.persistence.worlds.hasRunningAdvanceActivity();
  }

  public async waitForIdleAdvanceJobs(timeoutMs = 150): Promise<boolean> {
    if (this.inFlightJobs.size > 0 && timeoutMs > 0) {
      await Promise.race([
        Promise.allSettled([...this.inFlightJobs]),
        new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
      ]);
    }
    return !(await this.hasActiveAdvanceJobs());
  }

  public async close(): Promise<void> {
    if (this.closePromise !== null) {
      return this.closePromise;
    }
    this.closing = true;
    if (this.prewarmTimer !== null) {
      clearImmediate(this.prewarmTimer);
      this.prewarmTimer = null;
    }
    this.closePromise = (async () => {
      if (this.prewarmPromise !== null) {
        await Promise.allSettled([this.prewarmPromise]);
      }
      if (this.inFlightJobs.size > 0) {
        await Promise.allSettled([...this.inFlightJobs]);
      }
      await this.realtimeController.close();
      await this.coordinator.close();
      this.planProjectionCache.clear();
      await this.shadowVault.flush();
    })();
    return this.closePromise;
  }
}
