import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AdvanceWorldResponseSchema,
  ApiErrorEnvelopeSchema,
  ForecastResponseSchema,
  GetFleetResponseSchema,
  GetJobResponseSchema,
  GetReportsResponseSchema,
  ListAirportsResponseSchema,
  ListRoutesResponseSchema,
  ListWorldsResponseSchema,
  MINUTES_PER_WEEK,
  SubmitCommandBatchResponseSchema,
  WorldSummaryResponseSchema,
  asAircraftId,
  asAircraftTypeId,
  asAirlineId,
  asAirportId,
  asBatchId,
  asCommandId,
  asOfferId,
  asPartnershipId,
  asRevisionId,
  asRotationId,
  asServiceId,
  asSimMinute,
  asThroughServiceId,
  type CommandBatch,
  type WorldId,
} from '@airline-tycoon/shared';
import {
  createPersistence,
  loadCatalogFixture,
  resolveMvp100CatalogFixturePath,
  type Persistence,
} from '@airline-tycoon/database';
import {
  applyCommandBatch,
  computeWorldStateHash,
  deserializeWorldStateFromJson,
  serializeWorldStateToJson,
  type WorldState,
} from '@airline-tycoon/simulation';
import {
  PLAYER_AIRLINE_ID,
  buildServerApp,
  recoverAuthoritativeWorldState,
  type WorldSaveBundle,
} from './index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

async function pollJobUntilDone(
  app: ReturnType<typeof buildServerApp>,
  worldId: WorldId,
  jobId: string,
): Promise<ReturnType<typeof GetJobResponseSchema.parse>> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/worlds/${worldId}/jobs/${jobId}`,
    });
    expect(res.statusCode).toBe(200);
    const parsed = GetJobResponseSchema.parse(res.json());
    if (parsed.status === 'SUCCEEDED' || parsed.status === 'FAILED') {
      return parsed;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out polling job ${jobId}`);
}

function buildPlayerSetupBatch(worldId: WorldId, batchId: string, expectedVersion: number): CommandBatch {
  return {
    id: asBatchId(batchId),
    commands: [
      {
        id: asCommandId(`${batchId}-buy`),
        worldId,
        airlineId: PLAYER_AIRLINE_ID,
        expectedVersion,
        command: {
          kind: 'BuyAircraft',
          ref: 'jet1',
          typeId: asAircraftTypeId('AC_NB_180'),
          baseId: asAirportId('APT_WST'),
        },
      },
      {
        id: asCommandId(`${batchId}-svc1`),
        worldId,
        airlineId: PLAYER_AIRLINE_ID,
        expectedVersion,
        command: {
          kind: 'UpsertService',
          serviceId: asServiceId('SVC_WST_MNT'),
          originId: asAirportId('APT_WST'),
          destinationId: asAirportId('APT_MNT'),
          fareCents: 18_500,
        },
      },
      {
        id: asCommandId(`${batchId}-svc2`),
        worldId,
        airlineId: PLAYER_AIRLINE_ID,
        expectedVersion,
        command: {
          kind: 'UpsertService',
          serviceId: asServiceId('SVC_MNT_EST'),
          originId: asAirportId('APT_MNT'),
          destinationId: asAirportId('APT_EST'),
          fareCents: 24_000,
        },
      },
      {
        id: asCommandId(`${batchId}-svc3`),
        worldId,
        airlineId: PLAYER_AIRLINE_ID,
        expectedVersion,
        command: {
          kind: 'UpsertService',
          serviceId: asServiceId('SVC_EST_WST'),
          originId: asAirportId('APT_EST'),
          destinationId: asAirportId('APT_WST'),
          fareCents: 37_000,
        },
      },
      {
        id: asCommandId(`${batchId}-ts`),
        worldId,
        airlineId: PLAYER_AIRLINE_ID,
        expectedVersion,
        command: {
          kind: 'UpsertThroughService',
          throughServiceId: asThroughServiceId('TS_WST_MNT_EST'),
          legServiceIds: [asServiceId('SVC_WST_MNT'), asServiceId('SVC_MNT_EST')],
          fareCents: 36_500,
        },
      },
      {
        id: asCommandId(`${batchId}-sched`),
        worldId,
        airlineId: PLAYER_AIRLINE_ID,
        expectedVersion,
        command: {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: 'jet1' },
          revision: {
            revisionId: asRevisionId('REV_PLAYER_W0'),
            effectiveFromMinute: 0,
            rotations: [
              {
                rotationId: asRotationId('ROT_TUE'),
                aircraft: { batchRef: 'jet1' },
                departureMinuteOfWeek: 1_800,
                legs: [
                  { legId: 'L1', serviceId: asServiceId('SVC_WST_MNT'), dwellAfterArrivalMinutes: 60 },
                  { legId: 'L2', serviceId: asServiceId('SVC_MNT_EST'), dwellAfterArrivalMinutes: 60 },
                  { legId: 'L3', serviceId: asServiceId('SVC_EST_WST'), dwellAfterArrivalMinutes: 50 },
                ],
              },
            ],
          },
        },
      },
    ],
  };
}

function runApiSuite(suiteLabel: string, openPersistence: () => Promise<Persistence>): void {
  describe(`M2-B Fastify /api/v1 vertical API & redaction (${suiteLabel})`, () => {
    it('executes full create -> forecast -> commands -> advance -> reports -> export/import flow with strict error envelopes and rival redaction', async () => {
      const persistence = await openPersistence();
      await persistence.migrate();
      const mvpCatalog = loadCatalogFixture(resolveMvp100CatalogFixturePath());
      const app = buildServerApp({ persistence, defaultCatalog: mvpCatalog });

      try {
        // 1. POST /api/v1/worlds (defaults to 100-airport MVP catalog, seeds player + 5 AI rivals with $100m)
        const createRes = await app.inject({
          method: 'POST',
          url: '/api/v1/worlds',
          payload: {
            seed: 'm2b-api-seed-001',
            name: 'Pacifica Sandbox',
            airlineName: 'Pacifica Flagship',
            homeAirportId: 'APT_WST',
            difficulty: 'normal',
            maxPartnersPerAirline: 3,
            clockMode: 'weekly',
          },
        });
        expect(createRes.statusCode).toBe(201);
        const worldSummary = WorldSummaryResponseSchema.parse(createRes.json());
        const worldId = worldSummary.worldId;
        expect(worldSummary.catalogId).toBe('cat-mvp-100-synthetic-v1');
        expect(worldSummary.stateVersion).toBe(0);
        expect(worldSummary.simMinute).toBe(0);
        expect(worldSummary.player.id).toBe(PLAYER_AIRLINE_ID);
        expect(worldSummary.player.cashCents).toBe('10000000000');
        expect(worldSummary.rivals).toHaveLength(5);

        // Verify rivals on GET /worlds/:id expose ONLY public fields (no cash/equity/ledger)
        for (const rival of worldSummary.rivals) {
          expect('cashCents' in rival).toBe(false);
          expect('equityCents' in rival).toBe(false);
          expect('ledger' in rival).toBe(false);
        }

        // 2. GET /api/v1/worlds lists saved worlds for local actor
        const listRes = await app.inject({ method: 'GET', url: '/api/v1/worlds' });
        expect(listRes.statusCode).toBe(200);
        const listed = ListWorldsResponseSchema.parse(listRes.json());
        expect(listed.worlds.some((w) => w.worldId === worldId)).toBe(true);

        // 3. GET /api/v1/worlds/:id/airports pagination & region/search filtering
        const aptRes = await app.inject({
          method: 'GET',
          url: `/api/v1/worlds/${worldId}/airports?region=NA&page=1&pageSize=10`,
        });
        expect(aptRes.statusCode).toBe(200);
        const aptParsed = ListAirportsResponseSchema.parse(aptRes.json());
        expect(aptParsed.stateVersion).toBe(0);
        expect(aptParsed.total).toBe(22);
        expect(aptParsed.airports).toHaveLength(10);
        expect(aptParsed.airports.every((a) => a.region === 'NA')).toBe(true);

        // 4. POST /api/v1/worlds/:id/forecast (non-mutating preview + 24h demand & slot curves + invalid conflict test)
        const preForecastRec = await recoverAuthoritativeWorldState({
          repo: persistence.worlds,
          worldId,
        });
        const setupBatch = buildPlayerSetupBatch(worldId, 'batch-w0-player', 0);

        const forecastRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/forecast`,
          payload: { batch: setupBatch },
        });
        expect(forecastRes.statusCode).toBe(200);
        const forecast = ForecastResponseSchema.parse(forecastRes.json());
        expect(forecast.isEstimate).toBe(true);
        expect(forecast.valid).toBe(true);
        expect(forecast.stateVersion).toBe(0);
        expect(forecast.conflicts).toHaveLength(0);
        expect(forecast.occurrences).toHaveLength(3);
        expect(forecast.totals.estimatedPassengers).toBeGreaterThan(0);
        expect(BigInt(forecast.totals.estimatedRevenueCents) > 0n).toBe(true);
        expect(BigInt(forecast.totals.estimatedOperatingCostCents) > 0n).toBe(true);
        expect(forecast.local24hDemandCurves.length).toBeGreaterThanOrEqual(3);
        expect(forecast.local24hDemandCurves[0]?.hourly).toHaveLength(24);
        expect(forecast.airportSlotCurves.length).toBeGreaterThanOrEqual(3);
        expect(forecast.airportSlotCurves[0]?.hourly).toHaveLength(24);

        // Verify ZERO state mutation after forecast! (Player has 0 fleet; seeded AI rivals already own paid starter aircraft.)
        const postForecastRec = await recoverAuthoritativeWorldState({
          repo: persistence.worlds,
          worldId,
        });
        expect(postForecastRec.stateHash).toBe(preForecastRec.stateHash);
        expect(Object.keys(postForecastRec.state.fleet)).toHaveLength(
          Object.keys(preForecastRec.state.fleet).length,
        );
        const playerFleetAtV0 = Object.values(postForecastRec.state.fleet).filter(
          (ac) => ac.ownerAirlineId === PLAYER_AIRLINE_ID,
        );
        const rivalFleetAtV0 = Object.values(postForecastRec.state.fleet).filter(
          (ac) => ac.ownerAirlineId !== PLAYER_AIRLINE_ID,
        );
        expect(playerFleetAtV0).toHaveLength(0);
        expect(rivalFleetAtV0.length).toBeGreaterThanOrEqual(5);

        // Forecast on an invalid batch (insufficient cash) returns valid=false + structured requiredCents/availableCents details
        const tooExpensiveBatch: CommandBatch = {
          id: asBatchId('batch-forecast-bad'),
          commands: [
            {
              id: asCommandId('c-too-expensive'),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: 0,
              command: {
                kind: 'BuyAircraft',
                ref: 'big1',
                typeId: asAircraftTypeId('AC_VL_460'), // $210M > $100M cash
                baseId: asAirportId('APT_WST'),
              },
            },
          ],
        };
        const badForecastRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/forecast`,
          payload: { batch: tooExpensiveBatch },
        });
        expect(badForecastRes.statusCode).toBe(200);
        const badForecast = ForecastResponseSchema.parse(badForecastRes.json());
        expect(badForecast.valid).toBe(false);
        expect(badForecast.conflicts[0]?.code).toBe('INSUFFICIENT_CASH');
        expect(badForecast.conflicts[0]?.details?.requiredCents).toBe('21000000000');
        expect(badForecast.conflicts[0]?.details?.availableCents).toBe('10000000000');

        // 5. Security & validation error code gates on /commands and /fleet and /routes:
        // 403 FORBIDDEN when targeting rival airline on /fleet, /routes?scope=own, or /commands
        const rivalFleetRes = await app.inject({
          method: 'GET',
          url: `/api/v1/worlds/${worldId}/fleet?airlineId=AIRLINE_AI_1`,
        });
        expect(rivalFleetRes.statusCode).toBe(403);
        expect(ApiErrorEnvelopeSchema.parse(rivalFleetRes.json()).error.code).toBe('FORBIDDEN');

        const rivalOwnRoutesRes = await app.inject({
          method: 'GET',
          url: `/api/v1/worlds/${worldId}/routes?scope=own&airlineId=AIRLINE_AI_1`,
        });
        expect(rivalOwnRoutesRes.statusCode).toBe(403);
        expect(ApiErrorEnvelopeSchema.parse(rivalOwnRoutesRes.json()).error.code).toBe('FORBIDDEN');

        const rivalCmdRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/commands`,
          payload: {
            id: 'batch-impersonate',
            commands: [
              {
                id: 'cmd-imp-1',
                worldId,
                airlineId: 'AIRLINE_AI_1',
                expectedVersion: 0,
                command: {
                  kind: 'BuyAircraft',
                  ref: 'r1',
                  typeId: 'AC_NB_180',
                  baseId: 'APT_WST',
                },
              },
            ],
          },
        });
        expect(rivalCmdRes.statusCode).toBe(403);
        expect(ApiErrorEnvelopeSchema.parse(rivalCmdRes.json()).error.code).toBe('FORBIDDEN');

        // 409 STALE_VERSION on /commands
        const staleCmdRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/commands`,
          payload: buildPlayerSetupBatch(worldId, 'batch-stale', 9),
        });
        expect(staleCmdRes.statusCode).toBe(409);
        const staleErr = ApiErrorEnvelopeSchema.parse(staleCmdRes.json());
        expect(staleErr.error.code).toBe('STALE_VERSION');

        // 422 domain invalid (INSUFFICIENT_CASH) on /commands with structured details
        const infeasibleCmdRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/commands`,
          payload: tooExpensiveBatch,
        });
        expect(infeasibleCmdRes.statusCode).toBe(422);
        const infeasibleErr = ApiErrorEnvelopeSchema.parse(infeasibleCmdRes.json());
        expect(infeasibleErr.error.code).toBe('INSUFFICIENT_CASH');
        expect(
          (infeasibleErr.error.details as Record<string, unknown> | undefined)?.requiredCents,
        ).toBe('21000000000');

        // 6. POST /api/v1/worlds/:id/commands valid submission + duplicate idempotency
        const submitRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/commands`,
          payload: setupBatch,
        });
        expect(submitRes.statusCode).toBe(202);
        const receipt = SubmitCommandBatchResponseSchema.parse(submitRes.json());
        expect(receipt.status).toBe('PENDING');
        expect(receipt.deduplicated).toBe(false);

        const submitDupRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/commands`,
          payload: setupBatch,
        });
        expect(submitDupRes.statusCode).toBe(202);
        expect(SubmitCommandBatchResponseSchema.parse(submitDupRes.json()).deduplicated).toBe(true);

        // World summary shows PENDING batch before advance
        const preAdvSummary = WorldSummaryResponseSchema.parse(
          (await app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}` })).json(),
        );
        expect(preAdvSummary.recentBatches[0]?.status).toBe('PENDING');

        // 7. POST /api/v1/worlds/:id/advance (409 on stale version, 202 on valid, deduplicated on same key)
        const staleAdvRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/advance`,
          payload: { expectedVersion: 5, idempotencyKey: 'adv-stale' },
        });
        expect(staleAdvRes.statusCode).toBe(409);
        expect(ApiErrorEnvelopeSchema.parse(staleAdvRes.json()).error.code).toBe('STALE_VERSION');

        const advRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/advance`,
          payload: { expectedVersion: 0, idempotencyKey: 'adv-week-0' },
        });
        expect(advRes.statusCode).toBe(202);
        const advAccepted = AdvanceWorldResponseSchema.parse(advRes.json());
        expect(advAccepted.deduplicated).toBe(false);

        const advDupRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/advance`,
          payload: { expectedVersion: 0, idempotencyKey: 'adv-week-0' },
        });
        expect(advDupRes.statusCode).toBe(202);
        const advDup = AdvanceWorldResponseSchema.parse(advDupRes.json());
        expect(advDup.deduplicated).toBe(true);
        expect(advDup.jobId).toBe(advAccepted.jobId);

        // 8. Poll GET /api/v1/worlds/:id/jobs/:jobId until SUCCEEDED
        const completedJob = await pollJobUntilDone(app, worldId, advAccepted.jobId);
        expect(completedJob.status).toBe('SUCCEEDED');
        expect(completedJob.committedVersion).toBe(1);

        // 9. Verify updated world, fleet, routes, and reports after Week 0
        const postSummary = WorldSummaryResponseSchema.parse(
          (await app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}` })).json(),
        );
        expect(postSummary.simMinute).toBe(MINUTES_PER_WEEK);
        expect(postSummary.player.fleetCount).toBe(1);
        expect(postSummary.player.activeServiceCount).toBe(3);
        expect(postSummary.player.activeThroughServiceCount).toBe(1);
        expect(postSummary.recentBatches[0]?.status).toBe('APPLIED');

        const fleetRes = await app.inject({
          method: 'GET',
          url: `/api/v1/worlds/${worldId}/fleet`,
        });
        expect(fleetRes.statusCode).toBe(200);
        const fleetData = GetFleetResponseSchema.parse(fleetRes.json());
        expect(fleetData.aircraftTypes).toHaveLength(10);
        expect(fleetData.fleet).toHaveLength(1);
        expect(fleetData.fleet[0]?.earliestUnfrozenTransitionMinute).toBeGreaterThanOrEqual(
          MINUTES_PER_WEEK,
        );

        const ownRoutesRes = await app.inject({
          method: 'GET',
          url: `/api/v1/worlds/${worldId}/routes?scope=own`,
        });
        expect(ownRoutesRes.statusCode).toBe(200);
        const ownRoutes = ListRoutesResponseSchema.parse(ownRoutesRes.json());
        expect(ownRoutes.services).toHaveLength(3);
        expect(ownRoutes.throughServices).toHaveLength(1);
        expect(ownRoutes.services[0]?.fareHistory?.length).toBeGreaterThanOrEqual(1);

        const reportsRes = await app.inject({
          method: 'GET',
          url: `/api/v1/worlds/${worldId}/reports?fromWeek=0&toWeek=0`,
        });
        expect(reportsRes.statusCode).toBe(200);
        const reports = GetReportsResponseSchema.parse(reportsRes.json());
        expect(reports.airlineId).toBe(PLAYER_AIRLINE_ID);
        expect(reports.weeklyReports).toHaveLength(1);
        expect(reports.ledgerEntries.length).toBeGreaterThan(2);
        // Every ledger entry belongs to player airline (never rival!)
        expect(
          reports.ledgerEntries.every((e) => !e.settlementId.includes('AIRLINE_AI_')),
        ).toBe(true);
        // Rival public reports exist for all 5 rivals and strictly exclude private financial fields!
        expect(reports.rivalPublicReports).toHaveLength(5);
        for (const rivalRep of reports.rivalPublicReports) {
          const rawObj = rivalRep as Record<string, unknown>;
          expect(rawObj.endingCashCents).toBeUndefined();
          expect(rawObj.endingEquityCents).toBeUndefined();
          expect(rawObj.ticketRevenueCents).toBeUndefined();
          expect(rawObj.legOperatingCostCents).toBeUndefined();
          expect(rawObj.cask).toBeUndefined();
          expect(rawObj.rask).toBeUndefined();
          expect(rawObj.yield).toBeUndefined();
          expect(rawObj.netProfitCents).toBeUndefined();
        }

        // 10. Inject a rival active service + unactivated future revision into DB snapshot to prove
        //     GET /routes redacts rival reservedSeats, fareHistory, aircraftId, and unactivated future pending revisions!
        const recForRival = await recoverAuthoritativeWorldState({
          repo: persistence.worlds,
          worldId,
        });
        const rivalId = asAirlineId('AIRLINE_AI_1');
        const rivalHome = recForRival.state.airlines[rivalId]?.homeAirportId;
        const rivalDest = recForRival.catalog.sortedAirports.find(
          (a) =>
            a.id !== rivalHome &&
            a.runwayCount > 0 &&
            a.longestRunwayMeters >= 2_500 &&
            rivalHome !== undefined &&
            recForRival.catalog.getPairDistanceMeters(rivalHome, a.id) <= 4_000_000,
        );
        expect(rivalHome && rivalDest).toBeTruthy();
        if (rivalHome && rivalDest) {
          const rivalSetup = applyCommandBatch({
            state: recForRival.state,
            catalog: recForRival.catalog,
            nextBoundaryMinute: asSimMinute(MINUTES_PER_WEEK),
            batch: {
              id: asBatchId('rival-seed-batch'),
              commands: [
                {
                  id: asCommandId('r-buy'),
                  worldId,
                  airlineId: rivalId,
                  expectedVersion: recForRival.state.currentVersion,
                  command: {
                    kind: 'BuyAircraft',
                    ref: 'rjet',
                    typeId: asAircraftTypeId('AC_NB_180'),
                    baseId: rivalHome,
                  },
                },
                {
                  id: asCommandId('r-s1'),
                  worldId,
                  airlineId: rivalId,
                  expectedVersion: recForRival.state.currentVersion,
                  command: {
                    kind: 'UpsertService',
                    serviceId: asServiceId('SVC_RIVAL_1'),
                    originId: rivalHome,
                    destinationId: rivalDest.id,
                    fareCents: 21_000,
                  },
                },
                {
                  id: asCommandId('r-s2'),
                  worldId,
                  airlineId: rivalId,
                  expectedVersion: recForRival.state.currentVersion,
                  command: {
                    kind: 'UpsertService',
                    serviceId: asServiceId('SVC_RIVAL_2'),
                    originId: rivalDest.id,
                    destinationId: rivalHome,
                    fareCents: 21_000,
                  },
                },
                {
                  id: asCommandId('r-sch-active'),
                  worldId,
                  airlineId: rivalId,
                  expectedVersion: recForRival.state.currentVersion,
                  command: {
                    kind: 'SetAircraftSchedule',
                    aircraft: { batchRef: 'rjet' },
                    revision: {
                      revisionId: asRevisionId('REV_RIVAL_ACTIVE'),
                      effectiveFromMinute: MINUTES_PER_WEEK,
                      rotations: [
                        {
                          rotationId: asRotationId('ROT_RIVAL_ACT'),
                          aircraft: { batchRef: 'rjet' },
                          departureMinuteOfWeek: 1_200,
                          legs: [
                            { legId: 'L1', serviceId: asServiceId('SVC_RIVAL_1'), dwellAfterArrivalMinutes: 50 },
                            { legId: 'L2', serviceId: asServiceId('SVC_RIVAL_2'), dwellAfterArrivalMinutes: 50 },
                          ],
                        },
                      ],
                    },
                  },
                },
              ],
            },
          });
          expect(rivalSetup.ok).toBe(true);
          if (rivalSetup.ok) {
            const rivalAcId = Object.keys(rivalSetup.state.fleet).find(
              (id) => rivalSetup.state.fleet[id]?.ownerAirlineId === rivalId,
            );
            expect(rivalAcId).toBeDefined();
            if (rivalAcId) {
              // Stage an unactivated future revision for Week 2 (effectiveFromMinute = 20,160 > simMinute 10,080!)
              const rivalFuture = applyCommandBatch({
                state: rivalSetup.state,
                catalog: recForRival.catalog,
                nextBoundaryMinute: asSimMinute(MINUTES_PER_WEEK),
                batch: {
                  id: asBatchId('rival-future-batch'),
                  commands: [
                    {
                      id: asCommandId('r-sch-future'),
                      worldId,
                      airlineId: rivalId,
                      expectedVersion: rivalSetup.state.currentVersion,
                      command: {
                        kind: 'SetAircraftSchedule',
                        aircraft: { aircraftId: asAircraftId(rivalAcId) },
                        revision: {
                          revisionId: asRevisionId('REV_RIVAL_HIDDEN_FUTURE'),
                          effectiveFromMinute: 2 * MINUTES_PER_WEEK,
                          rotations: [
                            {
                              rotationId: asRotationId('ROT_RIVAL_HIDDEN'),
                              aircraft: { aircraftId: asAircraftId(rivalAcId) },
                              departureMinuteOfWeek: 5_000,
                              legs: [
                                { legId: 'L1', serviceId: asServiceId('SVC_RIVAL_1'), dwellAfterArrivalMinutes: 50 },
                                { legId: 'L2', serviceId: asServiceId('SVC_RIVAL_2'), dwellAfterArrivalMinutes: 50 },
                              ],
                            },
                          ],
                        },
                      },
                    },
                  ],
                },
              });
              expect(rivalFuture.ok).toBe(true);
              if (rivalFuture.ok) {
                const nextVer = recForRival.world.currentVersion + 1;
                const stateWithRival: WorldState = {
                  ...rivalFuture.state,
                  currentVersion: nextVer,
                };
                await persistence.worlds.claimWorld({
                  worldId,
                  expectedVersion: recForRival.world.currentVersion,
                  claimToken: 'test-rival-seed',
                });
                await persistence.worlds.commitChunk({
                  worldId,
                  claimToken: 'test-rival-seed',
                  expectedVersion: recForRival.world.currentVersion,
                  newVersion: nextVer,
                  simMinute: recForRival.world.simMinute,
                  eventCursor: recForRival.world.eventCursor,
                  snapshot: {
                    schemaVersion: stateWithRival.schemaVersion,
                    stateJson: serializeWorldStateToJson(stateWithRival),
                    stateHash: computeWorldStateHash(stateWithRival),
                  },
                });

                const pubRoutesRes = await app.inject({
                  method: 'GET',
                  url: `/api/v1/worlds/${worldId}/routes?scope=public&airlineId=${rivalId}`,
                });
                expect(pubRoutesRes.statusCode).toBe(200);
                const pubRoutes = ListRoutesResponseSchema.parse(pubRoutesRes.json());
                expect(pubRoutes.services.length).toBeGreaterThanOrEqual(2);
                expect(pubRoutes.services.some((s) => s.id === 'SVC_RIVAL_1')).toBe(true);
                expect(pubRoutes.services.some((s) => s.id === 'SVC_RIVAL_2')).toBe(true);
                // Rival private fields strictly redacted!
                for (const svc of pubRoutes.services) {
                  expect(svc.fareHistory).toBeUndefined();
                }
                for (const occ of pubRoutes.occurrences) {
                  expect(occ.reservedSeats).toBeUndefined();
                  expect(occ.aircraftId).toBeUndefined();
                  expect(occ.frozen).toBeUndefined();
                  // Hidden future rotation ROT_RIVAL_HIDDEN must NOT appear!
                  expect(occ.rotationId !== 'ROT_RIVAL_HIDDEN').toBe(true);
                }
              }
            }
          }
        }

        // 10b. M4-B Bilateral partnerships API contracts, third-party offer redaction,
        //      SetPartnerLimit active-degree PARTNER_LIMIT rejection & transfer passenger reports
        {
          const recForPartners = await recoverAuthoritativeWorldState({
            repo: persistence.worlds,
            worldId,
          });
          const ai1 = asAirlineId('AIRLINE_AI_1');
          const ai2 = asAirlineId('AIRLINE_AI_2');
          const ai3 = asAirlineId('AIRLINE_AI_3');
          const ai4 = asAirlineId('AIRLINE_AI_4');
          const ai5 = asAirlineId('AIRLINE_AI_5');
          const curSim = asSimMinute(recForPartners.world.simMinute);
          const futureSim = asSimMinute(recForPartners.world.simMinute + MINUTES_PER_WEEK);
          const nextVer = recForPartners.world.currentVersion + 1;

          const stateWithPartners: WorldState = {
            ...recForPartners.state,
            currentVersion: nextVer,
            partnerships: {
              ...recForPartners.state.partnerships,
              [asPartnershipId('p-pub-ai2-ai3')]: {
                id: asPartnershipId('p-pub-ai2-ai3'),
                airlineAId: ai2,
                airlineBId: ai3,
                effectiveFromMinute: asSimMinute(0),
                effectiveUntilMinute: futureSim, // Third-party future cutoff must be redacted to null!
              },
              [asPartnershipId('p-hidden-ai4-ai5')]: {
                id: asPartnershipId('p-hidden-ai4-ai5'),
                airlineAId: ai4,
                airlineBId: ai5,
                effectiveFromMinute: futureSim, // Unactivated future third-party partnership must be hidden!
                effectiveUntilMinute: null,
              },
            },
            partnershipOffers: {
              ...recForPartners.state.partnershipOffers,
              [asOfferId('offer-ai1-to-player')]: {
                id: asOfferId('offer-ai1-to-player'),
                fromAirlineId: ai1,
                toAirlineId: PLAYER_AIRLINE_ID,
                proposedAtMinute: curSim,
                status: 'pending',
              },
              [asOfferId('offer-hidden-ai1-to-ai2')]: {
                id: asOfferId('offer-hidden-ai1-to-ai2'),
                fromAirlineId: ai1,
                toAirlineId: ai2,
                proposedAtMinute: curSim,
                status: 'pending',
              },
            },
          };

          await persistence.worlds.claimWorld({
            worldId,
            expectedVersion: recForPartners.world.currentVersion,
            claimToken: 'test-partner-seed',
          });
          await persistence.worlds.commitChunk({
            worldId,
            claimToken: 'test-partner-seed',
            expectedVersion: recForPartners.world.currentVersion,
            newVersion: nextVer,
            simMinute: recForPartners.world.simMinute,
            eventCursor: recForPartners.world.eventCursor,
            snapshot: {
              schemaVersion: stateWithPartners.schemaVersion,
              stateJson: serializeWorldStateToJson(stateWithPartners),
              stateHash: computeWorldStateHash(stateWithPartners),
            },
          });

          const sumWithPartnersRes = await app.inject({
            method: 'GET',
            url: `/api/v1/worlds/${worldId}`,
          });
          expect(sumWithPartnersRes.statusCode).toBe(200);
          const sumWithPartners = WorldSummaryResponseSchema.parse(sumWithPartnersRes.json());
          expect(sumWithPartners.settings.effectivePartnerCap).toBe(3);

          // Third-party private offer `offer-hidden-ai1-to-ai2` MUST be redacted; player sees ONLY `offer-ai1-to-player`!
          expect(
            sumWithPartners.ownPartnershipOffers.some((o) => o.id === 'offer-hidden-ai1-to-ai2'),
          ).toBe(false);
          const ownIncoming = sumWithPartners.ownPartnershipOffers.find(
            (o) => o.id === 'offer-ai1-to-player',
          );
          expect(ownIncoming).toBeDefined();
          expect(ownIncoming?.direction).toBe('incoming');

          // Public active third-party partnership is visible with future termination cutoff redacted; unactivated future hidden!
          const pubP = sumWithPartners.partnerships.find((p) => p.id === 'p-pub-ai2-ai3');
          expect(pubP).toBeDefined();
          expect(pubP?.activeNow).toBe(true);
          expect(pubP?.effectiveUntilMinute).toBeNull();
          expect(
            sumWithPartners.partnerships.some((p) => p.id === 'p-hidden-ai4-ai5'),
          ).toBe(false);

          // SetPartnerLimit below active partnership degree (0 < 1) -> 422 PARTNER_LIMIT with structured details!
          const badLimitRes = await app.inject({
            method: 'POST',
            url: `/api/v1/worlds/${worldId}/commands`,
            payload: {
              id: 'BATCH_BAD_PARTNER_LIMIT',
              commands: [
                {
                  id: 'CMD_BAD_PARTNER_LIMIT',
                  worldId,
                  airlineId: PLAYER_AIRLINE_ID,
                  expectedVersion: nextVer,
                  command: {
                    kind: 'SetPartnerLimit',
                    maxPartnersPerAirline: 0,
                  },
                },
              ],
            },
          });
          expect(badLimitRes.statusCode).toBe(422);
          const badLimitErr = ApiErrorEnvelopeSchema.parse(badLimitRes.json());
          expect(badLimitErr.error.code).toBe('PARTNER_LIMIT');
          expect(
            (badLimitErr.error.details as Record<string, unknown> | undefined)?.reason,
          ).toBe('BELOW_ACTIVE_PARTNER_DEGREE');

          // Forecast and submit AcceptPartnership + OfferPartnership cleanly!
          const acceptBatchPayload = {
            id: 'BATCH_ACCEPT_AI1',
            commands: [
              {
                id: 'CMD_ACCEPT_AI1',
                worldId,
                airlineId: PLAYER_AIRLINE_ID,
                expectedVersion: nextVer,
                command: {
                  kind: 'AcceptPartnership',
                  offerId: 'offer-ai1-to-player',
                },
              },
              {
                id: 'CMD_OFFER_AI3',
                worldId,
                airlineId: PLAYER_AIRLINE_ID,
                expectedVersion: nextVer,
                command: {
                  kind: 'OfferPartnership',
                  partnerAirlineId: ai3,
                },
              },
            ],
          };
          const forecastPartnerRes = await app.inject({
            method: 'POST',
            url: `/api/v1/worlds/${worldId}/forecast`,
            payload: { batch: acceptBatchPayload },
          });
          expect(forecastPartnerRes.statusCode).toBe(200);
          expect(ForecastResponseSchema.parse(forecastPartnerRes.json()).valid).toBe(true);

          const submitPartnerRes = await app.inject({
            method: 'POST',
            url: `/api/v1/worlds/${worldId}/commands`,
            payload: acceptBatchPayload,
          });
          expect(submitPartnerRes.statusCode).toBe(202);

          // Verify GET /reports includes explicit typed local/through/transfer passenger mix fields.
          const repTransferRes = await app.inject({
            method: 'GET',
            url: `/api/v1/worlds/${worldId}/reports`,
          });
          expect(repTransferRes.statusCode).toBe(200);
          const repTransfer = GetReportsResponseSchema.parse(repTransferRes.json());
          expect(repTransfer.weeklyReports.length).toBeGreaterThanOrEqual(1);
          const firstWk = repTransfer.weeklyReports[0];
          expect(firstWk?.localPassengers).toMatch(/^[0-9]+$/);
          expect(firstWk?.throughPassengers).toMatch(/^[0-9]+$/);
          expect(firstWk?.transferPassengers).toMatch(/^[0-9]+$/);
        }

        // 11. GET /api/v1/worlds/:id/export & POST /api/v1/worlds/import (valid + 400 malformed + 422 tampered)
        const exportRes = await app.inject({
          method: 'GET',
          url: `/api/v1/worlds/${worldId}/export`,
        });
        expect(exportRes.statusCode).toBe(200);
        const exportedBundle = exportRes.json<WorldSaveBundle>();
        expect(exportedBundle.format).toBe('airline-tycoon-save');
        expect(exportedBundle.stateHash).toMatch(/^[a-f0-9]{64}$/);

        // Malformed import -> 400
        const badShapeImport = await app.inject({
          method: 'POST',
          url: '/api/v1/worlds/import',
          payload: { format: 'wrong-format' },
        });
        expect(badShapeImport.statusCode).toBe(400);
        expect(ApiErrorEnvelopeSchema.parse(badShapeImport.json()).error.code).toBe('INVALID_INPUT');

        // Tampered ledger (with recomputed stateHash) -> 422
        const decodedState = deserializeWorldStateFromJson(exportedBundle.state);
        const playerAir = decodedState.airlines[PLAYER_AIRLINE_ID];
        if (!playerAir) throw new Error('Expected player airline');
        const tamperedState: WorldState = {
          ...decodedState,
          airlines: {
            ...decodedState.airlines,
            [PLAYER_AIRLINE_ID]: {
              ...playerAir,
              ledger: {
                ...playerAir.ledger,
                cash: playerAir.ledger.cash + 999_999n,
              },
            },
          },
        };
        const tamperedImport = await app.inject({
          method: 'POST',
          url: '/api/v1/worlds/import',
          payload: {
            ...exportedBundle,
            state: serializeWorldStateToJson(tamperedState),
            stateHash: computeWorldStateHash(tamperedState),
          },
        });
        expect(tamperedImport.statusCode).toBe(422);
        const tamperedErr = ApiErrorEnvelopeSchema.parse(tamperedImport.json());
        expect(tamperedErr.error.code).toBe('INVALID_INPUT');
        expect(
          (tamperedErr.error.details as Record<string, unknown> | undefined)?.reason,
        ).toBe('LEDGER_BALANCE');

        // Valid import creates a new playable world at the exact exported cursor!
        const importRes = await app.inject({
          method: 'POST',
          url: '/api/v1/worlds/import',
          payload: exportedBundle,
        });
        expect(importRes.statusCode).toBe(201);
        const importedSummary = WorldSummaryResponseSchema.parse(importRes.json());
        expect(importedSummary.worldId !== worldId).toBe(true);
        expect(importedSummary.simMinute).toBe(MINUTES_PER_WEEK);
        expect(importedSummary.player.fleetCount).toBe(1);
        expect(importedSummary.rivals).toHaveLength(5);
      } finally {
        await app.close();
        await persistence.close();
      }
    }, 120_000);

    it('supports multi-base operatingBaseIds, shared rival-hub establishment, Base #2 fleet/schedule, and 422 close guards', async () => {
      const persistence = await openPersistence();
      await persistence.migrate();
      const mvpCatalog = loadCatalogFixture(resolveMvp100CatalogFixturePath());
      const app = buildServerApp({ persistence, defaultCatalog: mvpCatalog });
      try {
        // 1. Create world and verify initial operatingBaseIds + authoritative base cost settings
        const createRes = await app.inject({
          method: 'POST',
          url: '/api/v1/worlds',
          payload: {
            seed: `multi-base-${suiteLabel}-01`,
            name: 'Multi-Base Sandbox',
            airlineName: 'Pacific Multi-Base Air',
            homeAirportId: 'APT_WST',
            difficulty: 'normal',
            startingCashCents: '30000000000',
            clockMode: 'weekly',
          },
        });
        expect(createRes.statusCode).toBe(201);
        const created = WorldSummaryResponseSchema.parse(createRes.json());
        const worldId = created.worldId;
        expect(created.player.operatingBaseIds).toEqual(['APT_WST']);
        expect(created.settings.baseEstablishmentCostCents).toBe('1500000000');
        expect(created.settings.extraBaseWeeklyOverheadCents).toBe('250000');
        expect(created.pendingBaseChanges).toEqual([]);
        expect(created.rivals.length).toBeGreaterThanOrEqual(1);
        for (const rival of created.rivals) {
          expect(rival.operatingBaseIds).toContain(rival.homeAirportId);
        }

        // 2. Closing the last base -> 422 CANNOT_CLOSE_LAST_BASE with airportCode
        const closeLastRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/commands`,
          payload: {
            id: 'batch-close-last',
            commands: [
              {
                id: 'cmd-close-last',
                worldId,
                airlineId: PLAYER_AIRLINE_ID,
                expectedVersion: created.stateVersion,
                command: {
                  kind: 'CloseBase',
                  airportId: 'APT_WST',
                },
              },
            ],
          },
        });
        expect(closeLastRes.statusCode).toBe(422);
        const closeLastErr = ApiErrorEnvelopeSchema.parse(closeLastRes.json());
        expect(closeLastErr.error.code).toBe('INVALID_INPUT');
        expect(
          (closeLastErr.error.details as Record<string, unknown> | undefined)?.reason,
        ).toBe('CANNOT_CLOSE_LAST_BASE');
        expect(
          (closeLastErr.error.details as Record<string, unknown> | undefined)?.airportCode,
        ).toBe('WST');

        // 3. Pick a rival's operating base (shared/contested hub!) distinct from APT_WST
        const sharedRival = created.rivals.find(
          (r) => r.operatingBaseIds.some((b) => b !== 'APT_WST'),
        );
        const sharedHubId = sharedRival?.operatingBaseIds.find((b) => b !== 'APT_WST');
        if (!sharedRival || !sharedHubId) {
          throw new Error('Expected at least one rival operating base distinct from APT_WST');
        }

        // Forecast + submit EstablishBase at the rival's hub
        const establishBatch = {
          id: 'batch-establish-shared',
          commands: [
            {
              id: 'cmd-establish-shared',
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: created.stateVersion,
              command: {
                kind: 'EstablishBase',
                airportId: sharedHubId,
              },
            },
          ],
        };
        const fcEst = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/forecast`,
          payload: { batch: establishBatch },
        });
        expect(fcEst.statusCode).toBe(200);
        expect(ForecastResponseSchema.parse(fcEst.json()).valid).toBe(true);

        const subEst = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/commands`,
          payload: establishBatch,
        });
        expect(subEst.statusCode).toBe(202);

        // Verify GET /worlds/:id exposes pendingBaseChanges strictly for player before advance
        const pendingSummary = WorldSummaryResponseSchema.parse(
          (await app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}` })).json(),
        );
        expect(pendingSummary.pendingBaseChanges).toEqual([
          {
            kind: 'EstablishBase',
            airportId: sharedHubId,
            batchId: 'batch-establish-shared',
          },
        ]);

        // Duplicate EstablishBase while queued -> 422 BASE_ALREADY_EXISTS
        const dupEst = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/commands`,
          payload: {
            id: 'batch-establish-dup',
            commands: [
              {
                id: 'cmd-establish-dup',
                worldId,
                airlineId: PLAYER_AIRLINE_ID,
                expectedVersion: created.stateVersion,
                command: {
                  kind: 'EstablishBase',
                  airportId: sharedHubId,
                },
              },
            ],
          },
        });
        expect(dupEst.statusCode).toBe(422);
        expect(
          (ApiErrorEnvelopeSchema.parse(dupEst.json()).error.details as Record<string, unknown> | undefined)
            ?.reason,
        ).toBe('BASE_ALREADY_EXISTS');

        // 4. Advance Week 1 -> verify player + rival BOTH list sharedHubId in operatingBaseIds
        const adv1 = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/advance`,
          payload: { expectedVersion: created.stateVersion, idempotencyKey: 'mb-adv-1' },
        });
        expect(adv1.statusCode).toBe(202);
        const adv1Job = AdvanceWorldResponseSchema.parse(adv1.json());
        const adv1Done = await pollJobUntilDone(app, worldId, adv1Job.jobId);
        expect(adv1Done.status).toBe('SUCCEEDED');

        const afterEst = WorldSummaryResponseSchema.parse(
          (await app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}` })).json(),
        );
        expect(afterEst.player.operatingBaseIds).toContain('APT_WST');
        expect(afterEst.player.operatingBaseIds).toContain(sharedHubId);
        expect(afterEst.pendingBaseChanges).toEqual([]);
        const rivalAfterEst = afterEst.rivals.find((r) => r.id === sharedRival.id);
        expect(rivalAfterEst?.operatingBaseIds).toContain(sharedHubId);

        // 5. Buy & schedule aircraft at Base #2 (sharedHubId -> closest compatible destination -> sharedHubId)
        const sharedHubApt = mvpCatalog.bundle.airports.find((a) => a.id === sharedHubId);
        if (!sharedHubApt) {
          throw new Error(`Expected sharedHubId ${sharedHubId} in catalog`);
        }
        const b2DestApt = mvpCatalog.bundle.airports
          .filter(
            (a) =>
              a.id !== sharedHubId &&
              a.runwayCount > 0 &&
              a.movementsPerHour >= 20 &&
              a.movementsPer15Minutes >= 5 &&
              a.longestRunwayMeters >= 2400,
          )
          .sort((a, b) => {
            const da =
              Math.abs(a.latitudeMicrodeg - sharedHubApt.latitudeMicrodeg) +
              Math.abs(a.longitudeMicrodeg - sharedHubApt.longitudeMicrodeg);
            const db =
              Math.abs(b.latitudeMicrodeg - sharedHubApt.latitudeMicrodeg) +
              Math.abs(b.longitudeMicrodeg - sharedHubApt.longitudeMicrodeg);
            return da - db;
          })[0];
        if (!b2DestApt) {
          throw new Error(`Expected compatible destination airport near ${sharedHubId}`);
        }

        const buyAtBase2 = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/commands`,
          payload: {
            id: 'batch-buy-sched-b2',
            commands: [
              {
                id: 'cmd-buy-b2',
                worldId,
                airlineId: PLAYER_AIRLINE_ID,
                expectedVersion: afterEst.stateVersion,
                command: {
                  kind: 'BuyAircraft',
                  ref: 'b2-ac-1',
                  typeId: 'AC_NB_180',
                  baseId: sharedHubId,
                },
              },
              {
                id: 'cmd-svc-b2-out',
                worldId,
                airlineId: PLAYER_AIRLINE_ID,
                expectedVersion: afterEst.stateVersion,
                command: {
                  kind: 'UpsertService',
                  serviceId: 'SVC_B2_OUT',
                  originId: sharedHubId,
                  destinationId: b2DestApt.id,
                  fareCents: 18_500,
                },
              },
              {
                id: 'cmd-svc-b2-ret',
                worldId,
                airlineId: PLAYER_AIRLINE_ID,
                expectedVersion: afterEst.stateVersion,
                command: {
                  kind: 'UpsertService',
                  serviceId: 'SVC_B2_RET',
                  originId: b2DestApt.id,
                  destinationId: sharedHubId,
                  fareCents: 18_500,
                },
              },
              {
                id: 'cmd-sched-b2',
                worldId,
                airlineId: PLAYER_AIRLINE_ID,
                expectedVersion: afterEst.stateVersion,
                command: {
                  kind: 'SetAircraftSchedule',
                  aircraft: { batchRef: 'b2-ac-1' },
                  revision: {
                    revisionId: 'REV_B2_1',
                    effectiveFromMinute: afterEst.simMinute,
                    rotations: [
                      {
                        rotationId: 'ROT_B2_WED',
                        aircraft: { batchRef: 'b2-ac-1' },
                        departureMinuteOfWeek: 2 * 1_440 + 480,
                        legs: [
                          {
                            legId: 'L1',
                            serviceId: 'SVC_B2_OUT',
                            dwellAfterArrivalMinutes: 45,
                          },
                          {
                            legId: 'L2',
                            serviceId: 'SVC_B2_RET',
                            dwellAfterArrivalMinutes: 45,
                          },
                        ],
                      },
                    ],
                  },
                },
              },
            ],
          },
        });
        expect(buyAtBase2.statusCode).toBe(202);

        const adv2 = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/advance`,
          payload: { expectedVersion: afterEst.stateVersion, idempotencyKey: 'mb-adv-2' },
        });
        expect(adv2.statusCode).toBe(202);
        const adv2Done = await pollJobUntilDone(
          app,
          worldId,
          AdvanceWorldResponseSchema.parse(adv2.json()).jobId,
        );
        expect(adv2Done.status).toBe('SUCCEEDED');

        const afterBuy = WorldSummaryResponseSchema.parse(
          (await app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}` })).json(),
        );
        const fleetAfterBuy = GetFleetResponseSchema.parse(
          (await app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}/fleet` })).json(),
        );
        const base2Ac = fleetAfterBuy.fleet.find((ac) => ac.maintenanceBaseId === sharedHubId);
        expect(base2Ac).toBeDefined();

        // 6. CloseBase on sharedHubId while aircraft is stationed there -> 422 BASE_HAS_AIRCRAFT
        const closeBusyRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/commands`,
          payload: {
            id: 'batch-close-busy',
            commands: [
              {
                id: 'cmd-close-busy',
                worldId,
                airlineId: PLAYER_AIRLINE_ID,
                expectedVersion: afterBuy.stateVersion,
                command: {
                  kind: 'CloseBase',
                  airportId: sharedHubId,
                },
              },
            ],
          },
        });
        expect(closeBusyRes.statusCode).toBe(422);
        const closeBusyErr = ApiErrorEnvelopeSchema.parse(closeBusyRes.json());
        expect(closeBusyErr.error.code).toBe('AIRCRAFT_BUSY');
        const closeBusyDetails = closeBusyErr.error.details as Record<string, unknown> | undefined;
        expect(closeBusyDetails?.reason).toBe('BASE_HAS_AIRCRAFT');
        expect(closeBusyDetails?.aircraftId).toBe(base2Ac?.id);
        expect(typeof closeBusyDetails?.airportCode).toBe('string');

        // 7. Verify Increment C compact playable world defaults on POST /worlds
        expect(afterBuy.settings.pruneCompletedBookings).toBe(true);
        expect(afterBuy.settings.coalesceEpochManifests).toBe(true);
        expect(afterBuy.settings.allowAiBaseExpansion).toBe(true);

        // 8. RebaseAircraft rejected when targeting same base (SAME_OPERATING_BASE) or while scheduled (AIRCRAFT_HAS_ACTIVE_SCHEDULE)
        if (!base2Ac) throw new Error('Expected base2Ac');
        const sameBaseRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/commands`,
          payload: {
            id: 'batch-rebase-same',
            commands: [
              {
                id: 'cmd-rebase-same',
                worldId,
                airlineId: PLAYER_AIRLINE_ID,
                expectedVersion: afterBuy.stateVersion,
                command: {
                  kind: 'RebaseAircraft',
                  aircraftId: base2Ac.id,
                  newBaseId: sharedHubId,
                },
              },
            ],
          },
        });
        expect(sameBaseRes.statusCode).toBe(422);
        const sameBaseErr = ApiErrorEnvelopeSchema.parse(sameBaseRes.json());
        expect(sameBaseErr.error.code).toBe('INVALID_INPUT');
        expect((sameBaseErr.error.details as Record<string, unknown> | undefined)?.reason).toBe(
          'SAME_OPERATING_BASE',
        );

        const busyRebaseRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/commands`,
          payload: {
            id: 'batch-rebase-busy',
            commands: [
              {
                id: 'cmd-rebase-busy',
                worldId,
                airlineId: PLAYER_AIRLINE_ID,
                expectedVersion: afterBuy.stateVersion,
                command: {
                  kind: 'RebaseAircraft',
                  aircraftId: base2Ac.id,
                  newBaseId: 'APT_WST',
                },
              },
            ],
          },
        });
        expect(busyRebaseRes.statusCode).toBe(422);
        const busyRebaseErr = ApiErrorEnvelopeSchema.parse(busyRebaseRes.json());
        expect(busyRebaseErr.error.code).toBe('AIRCRAFT_BUSY');
        expect((busyRebaseErr.error.details as Record<string, unknown> | undefined)?.reason).toBe(
          'AIRCRAFT_HAS_ACTIVE_SCHEDULE',
        );

        // 9. Queue atomic Clear Schedule + RebaseAircraft to APT_WST, verify pendingRebase on GET /fleet, then advance and CloseBase(sharedHubId)!
        const clearRebaseRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/commands`,
          payload: {
            id: 'batch-clear-rebase-wst',
            commands: [
              {
                id: 'cmd-clear-sched-b2',
                worldId,
                airlineId: PLAYER_AIRLINE_ID,
                expectedVersion: afterBuy.stateVersion,
                command: {
                  kind: 'SetAircraftSchedule',
                  aircraft: { aircraftId: base2Ac.id },
                  revision: {
                    revisionId: 'REV_B2_CLEAR',
                    effectiveFromMinute: afterBuy.simMinute,
                    rotations: [],
                  },
                },
              },
              {
                id: 'cmd-rebase-to-wst',
                worldId,
                airlineId: PLAYER_AIRLINE_ID,
                expectedVersion: afterBuy.stateVersion,
                command: {
                  kind: 'RebaseAircraft',
                  aircraftId: base2Ac.id,
                  newBaseId: 'APT_WST',
                },
              },
            ],
          },
        });
        expect(clearRebaseRes.statusCode).toBe(202);

        const fleetWithPending = GetFleetResponseSchema.parse(
          (await app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}/fleet` })).json(),
        );
        const acPending = fleetWithPending.fleet.find((ac) => ac.id === base2Ac.id);
        expect(acPending?.pendingRebase).toEqual({
          newBaseId: 'APT_WST',
          batchId: 'batch-clear-rebase-wst',
        });

        const adv3 = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/advance`,
          payload: { expectedVersion: afterBuy.stateVersion, idempotencyKey: 'mb-adv-3' },
        });
        expect(adv3.statusCode).toBe(202);
        const adv3Done = await pollJobUntilDone(
          app,
          worldId,
          AdvanceWorldResponseSchema.parse(adv3.json()).jobId,
        );
        expect(adv3Done.status).toBe('SUCCEEDED');

        const afterRebaseSummary = WorldSummaryResponseSchema.parse(
          (await app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}` })).json(),
        );
        const fleetAfterRebase = GetFleetResponseSchema.parse(
          (await app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}/fleet` })).json(),
        );
        const acRebased = fleetAfterRebase.fleet.find((ac) => ac.id === base2Ac.id);
        expect(acRebased?.maintenanceBaseId).toBe('APT_WST');
        expect(acRebased?.currentAirportId).toBe('APT_WST');
        expect(acRebased?.pendingRebase).toBeNull();

        // Now CloseBase(sharedHubId) succeeds cleanly!
        const closeEmptiedRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/commands`,
          payload: {
            id: 'batch-close-emptied',
            commands: [
              {
                id: 'cmd-close-emptied',
                worldId,
                airlineId: PLAYER_AIRLINE_ID,
                expectedVersion: afterRebaseSummary.stateVersion,
                command: {
                  kind: 'CloseBase',
                  airportId: sharedHubId,
                },
              },
            ],
          },
        });
        expect(closeEmptiedRes.statusCode).toBe(202);

        const adv4 = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/advance`,
          payload: {
            expectedVersion: afterRebaseSummary.stateVersion,
            idempotencyKey: 'mb-adv-4',
          },
        });
        expect(adv4.statusCode).toBe(202);
        const adv4Done = await pollJobUntilDone(
          app,
          worldId,
          AdvanceWorldResponseSchema.parse(adv4.json()).jobId,
        );
        expect(adv4Done.status).toBe('SUCCEEDED');

        const finalSummary = WorldSummaryResponseSchema.parse(
          (await app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}` })).json(),
        );
        expect(finalSummary.player.operatingBaseIds).toEqual(['APT_WST']);
      } finally {
        await app.close();
        await persistence.close();
      }
    }, 120_000);
  });
}

runApiSuite('pglite-memory', async () =>
  createPersistence({
    driver: 'pglite',
    pgliteDataDir: 'memory://',
  }),
);

runApiSuite('pglite-disk', async () => {
  const dir = path.join(makeTempDir('airline-tycoon-m2b-api-'), 'pgdata');
  return createPersistence({
    driver: 'pglite',
    pgliteDataDir: dir,
  });
});

const postgresUrl = process.env.DATABASE_URL;
if ((process.env.CI === 'true' || process.env.DB_DRIVER === 'postgres') && !postgresUrl) {
  throw new Error(
    'DATABASE_URL is required when CI=true or DB_DRIVER=postgres so PostgreSQL M2-B API parity tests cannot be skipped',
  );
}

describe.skipIf(!postgresUrl)('PostgreSQL M2-B API parity (requires DATABASE_URL)', () => {
  runApiSuite('postgres', async () =>
    createPersistence({
      driver: 'postgres',
      databaseUrl: postgresUrl ?? '',
    }),
  );
});
