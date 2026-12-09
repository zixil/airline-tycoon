import type { FastifyInstance } from 'fastify';
import {
  AdvanceWorldRequestSchema,
  AdvanceWorldResponseSchema,
  CommandBatchSchema,
  CreateWorldRequestSchema,
  DefaultCatalogResponseSchema,
  FleetQuerySchema,
  ForecastRequestSchema,
  ForecastResponseSchema,
  GetFleetResponseSchema,
  GetJobResponseSchema,
  GetReportsResponseSchema,
  JobIdSchema,
  ListAirportsQuerySchema,
  ListAirportsResponseSchema,
  ListRoutesQuerySchema,
  ListRoutesResponseSchema,
  ListWorldsResponseSchema,
  ReportsQuerySchema,
  SubmitCommandBatchResponseSchema,
  WorldIdSchema,
  WorldSummaryResponseSchema,
} from '@airline-tycoon/shared';
import { DEFAULT_MAX_SAVE_BUNDLE_BYTES } from '../persistence/index.js';
import type { WorldService } from '../services/worldService.js';

export function registerWorldRoutes(app: FastifyInstance, worldService: WorldService): void {
  // GET /api/v1/catalog/default
  app.get('/api/v1/catalog/default', (_request, reply) => {
    const catalog = worldService.getDefaultCatalogSummary();
    return reply.status(200).send(DefaultCatalogResponseSchema.parse(catalog));
  });

  // POST /api/v1/worlds
  app.post('/api/v1/worlds', async (request, reply) => {
    const body = CreateWorldRequestSchema.parse(request.body);
    const created = await worldService.createWorld(body);
    return reply.status(201).send(WorldSummaryResponseSchema.parse(created));
  });

  // GET /api/v1/worlds
  app.get('/api/v1/worlds', async (_request, reply) => {
    const listed = await worldService.listWorlds();
    return reply.status(200).send(ListWorldsResponseSchema.parse(listed));
  });

  // POST /api/v1/worlds/import (registered before /:id routes, with dedicated save-bundle bodyLimit)
  app.post(
    '/api/v1/worlds/import',
    { bodyLimit: DEFAULT_MAX_SAVE_BUNDLE_BYTES },
    async (request, reply) => {
      const imported = await worldService.importSaveBundle(request.body);
      return reply.status(201).send(WorldSummaryResponseSchema.parse(imported));
    },
  );

  // GET /api/v1/worlds/:id
  app.get('/api/v1/worlds/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const worldId = WorldIdSchema.parse(id);
    const summary = await worldService.getWorldSummary(worldId);
    return reply.status(200).send(WorldSummaryResponseSchema.parse(summary));
  });

  // GET /api/v1/worlds/:id/airports
  app.get('/api/v1/worlds/:id/airports', async (request, reply) => {
    const { id } = request.params as { id: string };
    const worldId = WorldIdSchema.parse(id);
    const query = ListAirportsQuerySchema.parse(request.query);
    const result = await worldService.listAirports(worldId, query);
    return reply.status(200).send(ListAirportsResponseSchema.parse(result));
  });

  // GET /api/v1/worlds/:id/routes
  app.get('/api/v1/worlds/:id/routes', async (request, reply) => {
    const { id } = request.params as { id: string };
    const worldId = WorldIdSchema.parse(id);
    const query = ListRoutesQuerySchema.parse(request.query);
    const result = await worldService.listRoutes(worldId, query);
    return reply.status(200).send(ListRoutesResponseSchema.parse(result));
  });

  // GET /api/v1/worlds/:id/fleet
  app.get('/api/v1/worlds/:id/fleet', async (request, reply) => {
    const { id } = request.params as { id: string };
    const worldId = WorldIdSchema.parse(id);
    const query = FleetQuerySchema.parse(request.query);
    const result = await worldService.getFleet(worldId, query);
    return reply.status(200).send(GetFleetResponseSchema.parse(result));
  });

  // POST /api/v1/worlds/:id/forecast
  app.post('/api/v1/worlds/:id/forecast', async (request, reply) => {
    const { id } = request.params as { id: string };
    const worldId = WorldIdSchema.parse(id);
    const body = ForecastRequestSchema.parse(request.body);
    const result = await worldService.forecastBatch(worldId, body.batch);
    return reply.status(200).send(ForecastResponseSchema.parse(result));
  });

  // POST /api/v1/worlds/:id/commands
  app.post('/api/v1/worlds/:id/commands', async (request, reply) => {
    const { id } = request.params as { id: string };
    const worldId = WorldIdSchema.parse(id);
    const batch = CommandBatchSchema.parse(request.body);
    const receipt = await worldService.submitCommandBatch(worldId, batch);
    return reply.status(202).send(SubmitCommandBatchResponseSchema.parse(receipt));
  });

  // POST /api/v1/worlds/:id/advance
  app.post('/api/v1/worlds/:id/advance', async (request, reply) => {
    const { id } = request.params as { id: string };
    const worldId = WorldIdSchema.parse(id);
    const body = AdvanceWorldRequestSchema.parse(request.body);
    const accepted = await worldService.advanceWorld(worldId, body);
    return reply.status(202).send(AdvanceWorldResponseSchema.parse(accepted));
  });

  // GET /api/v1/worlds/:id/jobs/:jobId
  app.get('/api/v1/worlds/:id/jobs/:jobId', async (request, reply) => {
    const { id, jobId } = request.params as { id: string; jobId: string };
    const worldId = WorldIdSchema.parse(id);
    const parsedJobId = JobIdSchema.parse(jobId);
    const job = await worldService.getJob(worldId, parsedJobId);
    return reply.status(200).send(GetJobResponseSchema.parse(job));
  });

  // GET /api/v1/worlds/:id/reports
  app.get('/api/v1/worlds/:id/reports', async (request, reply) => {
    const { id } = request.params as { id: string };
    const worldId = WorldIdSchema.parse(id);
    const query = ReportsQuerySchema.parse(request.query);
    const reports = await worldService.getReports(worldId, query);
    return reply.status(200).send(GetReportsResponseSchema.parse(reports));
  });

  // GET /api/v1/worlds/:id/export
  app.get('/api/v1/worlds/:id/export', async (request, reply) => {
    const { id } = request.params as { id: string };
    const worldId = WorldIdSchema.parse(id);
    const bundle = await worldService.exportSaveBundle(worldId);
    return reply.status(200).send(bundle);
  });
}
