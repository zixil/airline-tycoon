import Fastify, { type FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import type { Persistence } from '@airline-tycoon/database';
import { ApiErrorEnvelopeSchema, HealthResponseSchema } from '@airline-tycoon/shared';
import { RULES_VERSION } from '@airline-tycoon/simulation';

export interface ServerAppOptions {
  readonly persistence: Persistence;
  readonly logger?: boolean;
}

export function buildServerApp(options: ServerAppOptions): FastifyInstance {
  const app = Fastify({
    logger: options.logger ?? false,
    genReqId: () => randomUUID(),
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

  app.setErrorHandler((err, request, reply) => {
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

  return app;
}
