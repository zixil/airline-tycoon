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
  type CatalogBundle,
  type ErrorCode,
} from '@airline-tycoon/shared';
import { RULES_VERSION } from '@airline-tycoon/simulation';
import {
  CheckpointCorruptionError,
  type RecoveryNotice,
  type ShadowVault,
} from './persistence/index.js';
import { registerWorldRoutes } from './routes/worlds.js';
import { ApiHttpError, WorldService } from './services/worldService.js';
import type { FencedWorldAdvanceCoordinator } from './workers/index.js';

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
    ...(options.localActorId !== undefined ? { localActorId: options.localActorId } : {}),
    ...(options.defaultCatalog !== undefined ? { defaultCatalog: options.defaultCatalog } : {}),
    ...(options.coordinator !== undefined ? { coordinator: options.coordinator } : {}),
    ...(options.shadowVault !== undefined ? { shadowVault: options.shadowVault } : {}),
    ...(options.recoveryNotice !== undefined ? { recoveryNotice: options.recoveryNotice } : {}),
  });
  APP_WORLD_SERVICES.set(app, worldService);

  app.addHook('onClose', async () => {
    await worldService.close();
  });

  app.setNotFoundHandler((request, reply) => {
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

  app.get('/api/v1/recovery-status', (_request, reply) => {
    return reply.status(200).send({
      recoveryNotice: worldService.getRecoveryNotice(),
    });
  });

  registerWorldRoutes(app, worldService);

  return app;
}
