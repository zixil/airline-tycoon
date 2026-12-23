import type { FastifyInstance } from 'fastify';
import {
  AdvanceWorldRequestSchema,
  AdvanceWorldResponseSchema,
  AirportIdSchema,
  AirportSummaryResponseSchema,
  AmendCommandBatchRequestSchema,
  AmendCommandBatchResponseSchema,
  BatchIdSchema,
  CancelCommandBatchRequestSchema,
  CancelCommandBatchResponseSchema,
  CreateWorldRequestSchema,
  CreateWorldSaveRequestSchema,
  CreateWorldSaveResponseSchema,
  DefaultCatalogResponseSchema,
  DeleteWorldSaveResponseSchema,
  FleetQuerySchema,
  ForecastRequestSchema,
  ForecastResponseSchema,
  GetFleetResponseSchema,
  GetJobResponseSchema,
  GetLastWeekReplayResponseSchema,
  GetReportsResponseSchema,
  GetWorldFinanceResponseSchema,
  GetWorldOverviewResponseSchema,
  JobIdSchema,
  ListAirportsQuerySchema,
  ListAirportsResponseSchema,
  ListRoutePairsResponseSchema,
  ListRoutesQuerySchema,
  ListRoutesResponseSchema,
  ListSavesResponseSchema,
  ListWorldsResponseSchema,
  PlanProjectionResponseSchema,
  ReportsQuerySchema,
  RoutePairDetailResponseSchema,
  SaveIdSchema,
  SetWorldClockRequestSchema,
  SetWorldClockResponseSchema,
  SubmitCommandBatchRequestSchema,
  SubmitCommandBatchResponseSchema,
  UpdateWorldSettingsRequestSchema,
  UpdateWorldSettingsResponseSchema,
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

  // POST /api/v1/worlds/:id/clock
  app.post('/api/v1/worlds/:id/clock', async (request, reply) => {
    const { id } = request.params as { id: string };
    const worldId = WorldIdSchema.parse(id);
    const body = SetWorldClockRequestSchema.parse(request.body);
    const updated = await worldService.setWorldClock(worldId, body);
    return reply.status(200).send(SetWorldClockResponseSchema.parse(updated));
  });

  // GET /api/v1/worlds/:id/stream
  app.get('/api/v1/worlds/:id/stream', async (request, reply) => {
    const { id } = request.params as { id: string };
    const worldId = WorldIdSchema.parse(id);
    await worldService.assertRealtimeStreamAccessible(worldId);

    reply.hijack();
    const rawRes = reply.raw;
    request.raw.socket.setNoDelay(true);
    rawRes.socket?.setNoDelay(true);
    rawRes.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'Content-Encoding': 'identity',
      'X-Accel-Buffering': 'no',
    });
    rawRes.flushHeaders();

    const streamState: {
      cleanedUp: boolean;
      subscription: { readonly unsubscribe: () => void } | null;
    } = {
      cleanedUp: false,
      subscription: null,
    };
    const handleClose = () => {
      if (streamState.cleanedUp) {
        return;
      }
      streamState.cleanedUp = true;
      request.raw.off('close', handleClose);
      rawRes.off('close', handleClose);
      streamState.subscription?.unsubscribe();
    };

    request.raw.on('close', handleClose);
    rawRes.on('close', handleClose);

    try {
      const sub = await worldService.subscribeWorldStream(worldId, {
        writeFrame: (eventName, dataJson) => {
          if (!streamState.cleanedUp && !rawRes.writableEnded && !rawRes.destroyed) {
            rawRes.write(`event: ${eventName}\ndata: ${dataJson}\n\n`);
          }
        },
        writeComment: (comment) => {
          if (!streamState.cleanedUp && !rawRes.writableEnded && !rawRes.destroyed) {
            rawRes.write(`: ${comment}\n\n`);
          }
        },
        closeStream: () => {
          handleClose();
          if (!rawRes.writableEnded && !rawRes.destroyed) {
            rawRes.end();
          }
        },
      });
      streamState.subscription = sub;
      if (streamState.cleanedUp) {
        sub.unsubscribe();
      }
    } catch {
      handleClose();
      if (!rawRes.writableEnded && !rawRes.destroyed) {
        rawRes.end();
      }
    }
  });

  // GET /api/v1/worlds/:id/airports
  app.get('/api/v1/worlds/:id/airports', async (request, reply) => {
    const { id } = request.params as { id: string };
    const worldId = WorldIdSchema.parse(id);
    const query = ListAirportsQuerySchema.parse(request.query);
    const result = await worldService.listAirports(worldId, query);
    return reply.status(200).send(ListAirportsResponseSchema.parse(result));
  });

  // GET /api/v1/worlds/:id/airports/:airportId/summary
  app.get('/api/v1/worlds/:id/airports/:airportId/summary', async (request, reply) => {
    const { id, airportId } = request.params as { id: string; airportId: string };
    const worldId = WorldIdSchema.parse(id);
    const parsedAirportId = AirportIdSchema.parse(airportId);
    const result = await worldService.getAirportSummary(worldId, parsedAirportId);
    return reply.status(200).send(AirportSummaryResponseSchema.parse(result));
  });

  // GET /api/v1/worlds/:id/routes
  app.get('/api/v1/worlds/:id/routes', async (request, reply) => {
    const { id } = request.params as { id: string };
    const worldId = WorldIdSchema.parse(id);
    const query = ListRoutesQuerySchema.parse(request.query);
    const result = await worldService.listRoutes(worldId, query);
    return reply.status(200).send(ListRoutesResponseSchema.parse(result));
  });

  // GET /api/v1/worlds/:id/route-pairs
  app.get('/api/v1/worlds/:id/route-pairs', async (request, reply) => {
    const { id } = request.params as { id: string };
    const worldId = WorldIdSchema.parse(id);
    const result = await worldService.listRoutePairs(worldId);
    return reply.status(200).send(ListRoutePairsResponseSchema.parse(result));
  });

  // GET /api/v1/worlds/:id/route-pairs/:airportAId/:airportBId
  app.get('/api/v1/worlds/:id/route-pairs/:airportAId/:airportBId', async (request, reply) => {
    const { id, airportAId, airportBId } = request.params as {
      id: string;
      airportAId: string;
      airportBId: string;
    };
    const worldId = WorldIdSchema.parse(id);
    const parsedA = AirportIdSchema.parse(airportAId);
    const parsedB = AirportIdSchema.parse(airportBId);
    const result = await worldService.getRoutePairDetail(worldId, parsedA, parsedB);
    return reply.status(200).send(RoutePairDetailResponseSchema.parse(result));
  });

  // GET /api/v1/worlds/:id/fleet
  app.get('/api/v1/worlds/:id/fleet', async (request, reply) => {
    const { id } = request.params as { id: string };
    const worldId = WorldIdSchema.parse(id);
    const query = FleetQuerySchema.parse(request.query);
    const result = await worldService.getFleet(worldId, query);
    return reply.status(200).send(GetFleetResponseSchema.parse(result));
  });

  // GET /api/v1/worlds/:id/plan-projection
  app.get('/api/v1/worlds/:id/plan-projection', async (request, reply) => {
    const { id } = request.params as { id: string };
    const worldId = WorldIdSchema.parse(id);
    const projection = await worldService.getPlanProjection(worldId);
    return reply.status(200).send(PlanProjectionResponseSchema.parse(projection));
  });

  // POST /api/v1/worlds/:id/forecast
  app.post('/api/v1/worlds/:id/forecast', async (request, reply) => {
    const { id } = request.params as { id: string };
    const worldId = WorldIdSchema.parse(id);
    const body = ForecastRequestSchema.parse(request.body);
    const result = await worldService.forecastBatch(worldId, body.batch, {
      ...(body.replaceBatchId !== undefined ? { replaceBatchId: body.replaceBatchId } : {}),
      ...(body.amendBatches !== undefined ? { amendBatches: body.amendBatches } : {}),
      ...(body.expectedQueueRevision !== undefined
        ? { expectedQueueRevision: body.expectedQueueRevision }
        : {}),
    });
    return reply.status(200).send(ForecastResponseSchema.parse(result));
  });

  // POST /api/v1/worlds/:id/commands
  app.post('/api/v1/worlds/:id/commands', async (request, reply) => {
    const { id } = request.params as { id: string };
    const worldId = WorldIdSchema.parse(id);
    const body = SubmitCommandBatchRequestSchema.parse(request.body);
    const receipt = await worldService.submitCommandBatch(worldId, body);
    return reply.status(202).send(SubmitCommandBatchResponseSchema.parse(receipt));
  });

  // PUT /api/v1/worlds/:id/commands/:batchId
  app.put('/api/v1/worlds/:id/commands/:batchId', async (request, reply) => {
    const { id, batchId } = request.params as { id: string; batchId: string };
    const worldId = WorldIdSchema.parse(id);
    const parsedBatchId = BatchIdSchema.parse(batchId);
    const body = AmendCommandBatchRequestSchema.parse(request.body);
    const receipt = await worldService.amendCommandBatch(worldId, parsedBatchId, body);
    return reply.status(200).send(AmendCommandBatchResponseSchema.parse(receipt));
  });

  // DELETE /api/v1/worlds/:id/commands/:batchId
  app.delete('/api/v1/worlds/:id/commands/:batchId', async (request, reply) => {
    const { id, batchId } = request.params as { id: string; batchId: string };
    const worldId = WorldIdSchema.parse(id);
    const parsedBatchId = BatchIdSchema.parse(batchId);
    const body = CancelCommandBatchRequestSchema.parse(request.body);
    const receipt = await worldService.cancelCommandBatch(worldId, parsedBatchId, body);
    return reply.status(200).send(CancelCommandBatchResponseSchema.parse(receipt));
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

  // GET /api/v1/worlds/:id/overview
  app.get('/api/v1/worlds/:id/overview', async (request, reply) => {
    const { id } = request.params as { id: string };
    const worldId = WorldIdSchema.parse(id);
    const overview = await worldService.getWorldOverview(worldId);
    return reply.status(200).send(GetWorldOverviewResponseSchema.parse(overview));
  });

  // GET /api/v1/worlds/:id/finance
  app.get('/api/v1/worlds/:id/finance', async (request, reply) => {
    const { id } = request.params as { id: string };
    const worldId = WorldIdSchema.parse(id);
    const query = ReportsQuerySchema.parse(request.query);
    const finance = await worldService.getWorldFinance(worldId, query);
    return reply.status(200).send(GetWorldFinanceResponseSchema.parse(finance));
  });

  // GET /api/v1/worlds/:id/replay/last-week
  app.get('/api/v1/worlds/:id/replay/last-week', async (request, reply) => {
    const { id } = request.params as { id: string };
    const worldId = WorldIdSchema.parse(id);
    const replay = await worldService.getLastWeekReplay(worldId);
    return reply.status(200).send(GetLastWeekReplayResponseSchema.parse(replay));
  });

  // GET /api/v1/worlds/:id/export
  app.get('/api/v1/worlds/:id/export', async (request, reply) => {
    const { id } = request.params as { id: string };
    const worldId = WorldIdSchema.parse(id);
    const bundle = await worldService.exportSaveBundle(worldId);
    return reply.status(200).send(bundle);
  });

  // GET /api/v1/saves (all save slots across worlds ordered updatedAt desc)
  app.get('/api/v1/saves', async (_request, reply) => {
    const listed = await worldService.listAllSaves();
    return reply.status(200).send(ListSavesResponseSchema.parse(listed));
  });

  // GET /api/v1/worlds/:id/saves (save slots for one world)
  app.get('/api/v1/worlds/:id/saves', async (request, reply) => {
    const { id } = request.params as { id: string };
    const worldId = WorldIdSchema.parse(id);
    const listed = await worldService.listWorldSaves(worldId);
    return reply.status(200).send(ListSavesResponseSchema.parse(listed));
  });

  // POST /api/v1/worlds/:id/saves (create named manual save or overwrite manual slot)
  app.post('/api/v1/worlds/:id/saves', async (request, reply) => {
    const { id } = request.params as { id: string };
    const worldId = WorldIdSchema.parse(id);
    const body = CreateWorldSaveRequestSchema.parse(request.body);
    const created = await worldService.createWorldSave(worldId, body);
    return reply.status(201).send(CreateWorldSaveResponseSchema.parse(created));
  });

  // POST /api/v1/saves/:saveId/load (ACID rewind + worker rehydration + vault sync)
  app.post('/api/v1/saves/:saveId/load', async (request, reply) => {
    const { saveId } = request.params as { saveId: string };
    const parsedSaveId = SaveIdSchema.parse(saveId);
    const restored = await worldService.loadSaveSlot(parsedSaveId);
    return reply.status(200).send(WorldSummaryResponseSchema.parse(restored));
  });

  // DELETE /api/v1/saves/:saveId (delete SQL row + compressed vault blob)
  app.delete('/api/v1/saves/:saveId', async (request, reply) => {
    const { saveId } = request.params as { saveId: string };
    const parsedSaveId = SaveIdSchema.parse(saveId);
    const deleted = await worldService.deleteSaveSlot(parsedSaveId);
    return reply.status(200).send(DeleteWorldSaveResponseSchema.parse(deleted));
  });

  // PATCH /api/v1/worlds/:id/settings (toggle operational preferences such as autosaveEnabled)
  app.patch('/api/v1/worlds/:id/settings', async (request, reply) => {
    const { id } = request.params as { id: string };
    const worldId = WorldIdSchema.parse(id);
    const body = UpdateWorldSettingsRequestSchema.parse(request.body);
    const updated = await worldService.updateWorldSettings(worldId, body);
    return reply.status(200).send(UpdateWorldSettingsResponseSchema.parse(updated));
  });
}
