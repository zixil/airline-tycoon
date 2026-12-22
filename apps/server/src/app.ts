import Fastify, { type FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { ZodError } from 'zod';
import {
  PersistenceConflictError,
  PersistenceNotFoundError,
  type Persistence,
} from '@airline-tycoon/database';
import {
  ApiErrorEnvelopeSchema,
  HealthResponseSchema,
  SystemExitResponseSchema,
  SystemRuntimeResponseSchema,
  type CatalogBundle,
  type DeploymentMode,
  type ErrorCode,
} from '@airline-tycoon/shared';
import { RULES_VERSION } from '@airline-tycoon/simulation';
import {
  createIdempotentServerShutdown,
  isLoopbackAddress,
} from './lifecycle.js';
import {
  CheckpointCorruptionError,
  type RecoveryNotice,
  type ShadowVault,
} from './persistence/index.js';
import { registerWorldRoutes } from './routes/worlds.js';
import {
  ApiHttpError,
  WorldService,
  type MarketIntelAccessPolicy,
} from './services/worldService.js';
import { resolveStaticWebDistDir, tryServeStaticWebRequest } from './staticWeb.js';
import type { FencedWorldAdvanceCoordinator } from './workers/index.js';
import { emitPerfLog, isPerfLoggingEnabled, roundMs } from './telemetry/perf.js';

/** Default JSON body size limit for standard API routes (1 MiB); /worlds/import has its own bounded limit. */
export const DEFAULT_API_BODY_LIMIT_BYTES = 1_048_576;

export interface ServerAppOptions {
  readonly persistence: Persistence;
  readonly logger?: boolean;
  readonly localActorId?: string;
  readonly bodyLimit?: number;
  readonly defaultCatalog?: { readonly bundle: CatalogBundle; readonly contentHash: string };
  readonly coordinator?: FencedWorldAdvanceCoordinator;
  readonly shadowVault?: ShadowVault;
  readonly recoveryNotice?: RecoveryNotice | null;
  readonly deploymentMode?: DeploymentMode;
  readonly onRequestExit?: () => Promise<void> | void;
  readonly exitBusyWaitMs?: number;
  readonly staticWebDistDir?: string | null;
  readonly serveStaticWeb?: boolean;
  readonly marketIntelPolicy?: (
    world: Parameters<NonNullable<ConstructorParameters<typeof WorldService>[0]['marketIntelPolicy']>>[0],
    actorAirlineId: Parameters<NonNullable<ConstructorParameters<typeof WorldService>[0]['marketIntelPolicy']>>[1],
  ) => MarketIntelAccessPolicy;
  readonly realtimeBatchIntervalMs?: number;
  readonly realtimeCheckpointIntervalMs?: number;
  readonly realtimeSseHeartbeatIntervalMs?: number;
}

const APP_WORLD_SERVICES = new WeakMap<FastifyInstance, WorldService>();

export function getServerWorldService(app: FastifyInstance): WorldService | null {
  return APP_WORLD_SERVICES.get(app) ?? null;
}

export function buildServerApp(options: ServerAppOptions): FastifyInstance {
  const app = Fastify({
    logger: options.logger ?? false,
    genReqId: () => randomUUID(),
    bodyLimit: options.bodyLimit ?? DEFAULT_API_BODY_LIMIT_BYTES,
  });

  const worldService = new WorldService({
    persistence: options.persistence,
    logger: app.log,
    ...(options.localActorId !== undefined ? { localActorId: options.localActorId } : {}),
    ...(options.defaultCatalog !== undefined ? { defaultCatalog: options.defaultCatalog } : {}),
    ...(options.coordinator !== undefined ? { coordinator: options.coordinator } : {}),
    ...(options.shadowVault !== undefined ? { shadowVault: options.shadowVault } : {}),
    ...(options.recoveryNotice !== undefined ? { recoveryNotice: options.recoveryNotice } : {}),
    ...(options.marketIntelPolicy !== undefined
      ? { marketIntelPolicy: options.marketIntelPolicy }
      : {}),
    ...(options.realtimeBatchIntervalMs !== undefined
      ? { realtimeBatchIntervalMs: options.realtimeBatchIntervalMs }
      : {}),
    ...(options.realtimeCheckpointIntervalMs !== undefined
      ? { realtimeCheckpointIntervalMs: options.realtimeCheckpointIntervalMs }
      : {}),
    ...(options.realtimeSseHeartbeatIntervalMs !== undefined
      ? { realtimeSseHeartbeatIntervalMs: options.realtimeSseHeartbeatIntervalMs }
      : {}),
  });
  APP_WORLD_SERVICES.set(app, worldService);

  app.addHook('onResponse', (request, reply, done) => {
    const elapsedMs = roundMs(reply.elapsedTime);
    const url = request.url;
    if (url.includes('/stream')) {
      done();
      return;
    }
    const isLifecycleRoute =
      (url.includes('/worlds') && !url.includes('/jobs/')) || url.includes('/advance');
    if (elapsedMs >= 100 || (isLifecycleRoute && isPerfLoggingEnabled())) {
      const rawContentLength = reply.getHeader('content-length');
      const parsedLength =
        typeof rawContentLength === 'number'
          ? rawContentLength
          : typeof rawContentLength === 'string' && rawContentLength.length > 0
            ? Number.parseInt(rawContentLength, 10)
            : null;
      const contentLength =
        typeof parsedLength === 'number' && Number.isFinite(parsedLength) ? parsedLength : null;
      emitPerfLog({
        logger: app.log,
        perfOp: 'http.slow',
        totalMs: elapsedMs,
        stagesMs: { responseMs: elapsedMs },
        meta: {
          method: request.method,
          url,
          statusCode: reply.statusCode,
          elapsedMs,
          contentLength,
        },
      });
    }
    done();
  });

  app.addHook('onClose', async () => {
    await worldService.close();
  });

  const staticWebDistDir = resolveStaticWebDistDir({
    ...(options.staticWebDistDir !== undefined ? { staticWebDistDir: options.staticWebDistDir } : {}),
    ...(options.serveStaticWeb !== undefined ? { serveStaticWeb: options.serveStaticWeb } : {}),
  });

  app.setNotFoundHandler(async (request, reply) => {
    if (staticWebDistDir !== null) {
      const outcome = await tryServeStaticWebRequest(request, reply, staticWebDistDir);
      if (outcome.handled) {
        if (outcome.statusCode === 200) {
          return reply;
        }
        const errorCode: ErrorCode =
          outcome.reason === 'FORBIDDEN'
            ? 'FORBIDDEN'
            : outcome.reason === 'INVALID_PATH'
              ? 'INVALID_INPUT'
              : 'NOT_FOUND';
        const message =
          outcome.reason === 'FORBIDDEN'
            ? 'Access to requested path is forbidden'
            : outcome.reason === 'INVALID_PATH'
              ? 'Malformed request path'
              : `Asset ${request.method} ${request.url} not found`;
        const body = ApiErrorEnvelopeSchema.parse({
          error: {
            code: errorCode,
            message,
          },
          requestId: request.id,
        });
        return reply.status(outcome.statusCode).send(body);
      }
    }

    const body = ApiErrorEnvelopeSchema.parse({
      error: {
        code: 'NOT_FOUND',
        message: `Route ${request.method} ${request.url} not found`,
      },
      requestId: request.id,
    });
    return reply.status(404).send(body);
  });

  app.setErrorHandler((err: unknown, request, reply) => {
    if (err instanceof ApiHttpError) {
      const body = ApiErrorEnvelopeSchema.parse({
        error: {
          code: err.code,
          message: err.message,
          ...(err.details !== undefined ? { details: err.details } : {}),
          ...(err.params !== undefined ? { params: err.params } : {}),
        },
        requestId: request.id,
      });
      return reply.status(err.statusCode).send(body);
    }

    if (err instanceof ZodError) {
      const body = ApiErrorEnvelopeSchema.parse({
        error: {
          code: 'INVALID_INPUT',
          message: err.issues[0]?.message ?? 'Request validation failed',
          details: {
            reason: 'SCHEMA_VALIDATION',
            issues: err.issues.map((issue) => ({
              path: issue.path.join('.'),
              message: issue.message,
            })),
          },
        },
        requestId: request.id,
      });
      return reply.status(400).send(body);
    }

    if (err instanceof PersistenceNotFoundError) {
      const body = ApiErrorEnvelopeSchema.parse({
        error: {
          code: 'NOT_FOUND',
          message: err.message,
        },
        requestId: request.id,
      });
      return reply.status(404).send(body);
    }

    if (err instanceof PersistenceConflictError) {
      const status = err.code === 'INVARIANT_VIOLATION' ? 422 : 409;
      const code: ErrorCode =
        err.code === 'STALE_VERSION'
          ? 'STALE_VERSION'
          : err.code === 'WORLD_BUSY'
            ? 'WORLD_BUSY'
            : 'INVALID_INPUT';
      const body = ApiErrorEnvelopeSchema.parse({
        error: {
          code,
          message: err.message,
          details: { reason: err.code },
        },
        requestId: request.id,
      });
      return reply.status(status).send(body);
    }

    if (err instanceof CheckpointCorruptionError) {
      const body = ApiErrorEnvelopeSchema.parse({
        error: {
          code: 'INTERNAL_ERROR',
          message: 'World checkpoint integrity verification failed',
          details: { reason: 'CHECKPOINT_CORRUPTION', worldId: err.worldId },
        },
        requestId: request.id,
      });
      return reply.status(500).send(body);
    }

    // Fastify built-in parser / body-size errors (e.g., FST_ERR_CTP_BODY_TOO_LARGE, invalid JSON)
    if (typeof err === 'object' && err !== null) {
      const fastifyErr = err as { statusCode?: unknown; code?: unknown; message?: unknown };
      if (fastifyErr.code === 'FST_ERR_CTP_BODY_TOO_LARGE' || fastifyErr.statusCode === 413) {
        const body = ApiErrorEnvelopeSchema.parse({
          error: {
            code: 'INVALID_INPUT',
            message: 'Request body exceeds allowed size limit',
            details: { reason: 'BODY_TOO_LARGE' },
          },
          requestId: request.id,
        });
        return reply.status(413).send(body);
      }
      if (fastifyErr.statusCode === 400) {
        const body = ApiErrorEnvelopeSchema.parse({
          error: {
            code: 'INVALID_INPUT',
            message:
              typeof fastifyErr.message === 'string'
                ? fastifyErr.message
                : 'Malformed request body',
            details: { reason: 'MALFORMED_BODY' },
          },
          requestId: request.id,
        });
        return reply.status(400).send(body);
      }
    }

    const message = err instanceof Error ? err.message : 'Internal server error';
    const body = ApiErrorEnvelopeSchema.parse({
      error: {
        code: 'INTERNAL_ERROR',
        message,
      },
      requestId: request.id,
    });
    return reply.status(500).send(body);
  });

  app.get('/api/v1/health', async (_request, reply) => {
    await options.persistence.healthCheck();
    const payload = HealthResponseSchema.parse({
      status: 'ok',
      service: 'airline-tycoon-server',
      dbDriver: options.persistence.driver,
      rulesVersion: RULES_VERSION,
    });
    return reply.status(200).send(payload);
  });

  const deploymentMode: DeploymentMode = options.deploymentMode ?? 'local_singleplayer';
  const exitBusyWaitMs = options.exitBusyWaitMs ?? 150;
  const fallbackSafeExit = createIdempotentServerShutdown({
    app,
    persistence: options.persistence,
    worldService,
    log: () => {
      // Quiet default in embedded/Vitest server instances.
    },
    exit: () => {
      // Never kill the host/Vitest process unless main.ts injects process.exit(0).
    },
  });

  app.get('/api/v1/recovery-status', (_request, reply) => {
    return reply.status(200).send({
      recoveryNotice: worldService.getRecoveryNotice(),
    });
  });

  app.get('/api/v1/system/runtime', (_request, reply) => {
    const payload = SystemRuntimeResponseSchema.parse({
      deploymentMode,
      recoveryNotice: worldService.getRecoveryNotice(),
    });
    return reply.status(200).send(payload);
  });

  app.post('/api/v1/system/exit', async (request, reply) => {
    if (deploymentMode !== 'local_singleplayer') {
      throw new ApiHttpError({
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Server exit endpoint is disabled in online deployment mode',
        details: { reason: 'EXIT_FORBIDDEN_IN_ONLINE_MODE', deploymentMode },
      });
    }

    const remoteAddr = request.socket.remoteAddress;
    const isLoopback =
      isLoopbackAddress(request.ip) &&
      (remoteAddr === undefined || remoteAddr === '' || isLoopbackAddress(remoteAddr));
    if (!isLoopback) {
      throw new ApiHttpError({
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Server exit endpoint only accepts loopback requests',
        details: { reason: 'NON_LOOPBACK_REQUEST', ip: request.ip },
      });
    }

    const idle = await worldService.waitForIdleAdvanceJobs(exitBusyWaitMs);
    if (!idle) {
      throw new ApiHttpError({
        statusCode: 409,
        code: 'WORLD_BUSY',
        message: 'Cannot exit while an advance job is actively running',
        details: { reason: 'ADVANCE_IN_PROGRESS' },
      });
    }
    await worldService.pauseAndFlushAllRealtimeWorlds();

    const triggerExit = () => {
      if (options.onRequestExit) {
        void Promise.resolve(options.onRequestExit());
      } else {
        void fallbackSafeExit('API_EXIT');
      }
    };

    reply.raw.once('finish', () => {
      setImmediate(triggerExit);
    });

    return reply.status(200).send(SystemExitResponseSchema.parse({ status: 'exiting' }));
  });

  registerWorldRoutes(app, worldService);

  return app;
}
