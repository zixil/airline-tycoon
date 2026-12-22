import { afterEach, describe, expect, it } from 'vitest';
import {
  AdvanceWorldResponseSchema,
  AirportSummaryResponseSchema,
  CancelCommandBatchResponseSchema,
  GetJobResponseSchema,
  ListRoutePairsResponseSchema,
  ListRoutesResponseSchema,
  RoutePairDetailResponseSchema,
  SubmitCommandBatchResponseSchema,
  WorldSummaryResponseSchema,
  asAirlineId,
  asAirportId,
  asBatchId,
  asCommandId,
  asFlightLineId,
  asPartnershipId,
  asRevisionId,
  asRotationId,
  asServiceId,
  asSimMinute,
  buildGeographicPairKey,
  normalizeGeographicPair,
  type WorldId,
} from '@airline-tycoon/shared';
import {
  createPersistence,
  loadCatalogFixture,
  resolveMvp100CatalogFixturePath,
} from '@airline-tycoon/database';
import {
  createCatalogIndex,
  createInitialWorldState,
  type WorldState,
} from '@airline-tycoon/simulation';
import { seedInitialRivalNetworks } from '@airline-tycoon/ai';
import {
  PLAYER_AIRLINE_ID,
  buildServerApp,
  getServerWorldService,
} from './index.js';
import {
  buildRoutePairDetail,
  buildRoutePairsIndex,
} from './services/routePairProjection.js';
import type { MarketIntelAccessPolicy } from './services/worldService.js';

const openApps: {
  readonly app: ReturnType<typeof buildServerApp>;
  readonly persistence: Awaited<ReturnType<typeof createPersistence>>;
}[] = [];

afterEach(async () => {
  while (openApps.length > 0) {
    const entry = openApps.pop();
    if (entry) {
      await entry.app.close();
      await entry.persistence.close();
    }
  }
});

async function pollJobUntilDone(
  app: ReturnType<typeof buildServerApp>,
  worldId: WorldId,
  jobId: string,
): Promise<ReturnType<typeof GetJobResponseSchema.parse>> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/worlds/${worldId}/jobs/${jobId}`,
    });
    expect(res.statusCode).toBe(200);
    const parsed = GetJobResponseSchema.parse(res.json());
    if (parsed.status === 'SUCCEEDED' || parsed.status === 'FAILED') {
      return parsed;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out polling job ${jobId}`);
}

async function createTestApp(
  marketIntelPolicy?: (world: unknown, actorAirlineId: string) => MarketIntelAccessPolicy,
) {
  const persistence = await createPersistence({ driver: 'pglite', pgliteDataDir: 'memory://' });
  await persistence.migrate();
  const loaded = loadCatalogFixture(resolveMvp100CatalogFixturePath());
  const app = buildServerApp({
    persistence,
    defaultCatalog: loaded,
    ...(marketIntelPolicy ? { marketIntelPolicy } : {}),
  });
  openApps.push({ app, persistence });
  return { app, loaded };
}

describe('P0-4 Actor-Isolated Geographic Route Pairs & Airport Summary Endpoints', () => {
  it('deduplicates unordered pairs, enforces 2b queued-own only for flight assignments, normalizes A/B === B/A, and strictly redacts rival & partner private fields', async () => {
    const { app, loaded } = await createTestApp();
    const hubA = loaded.bundle.airports.find((a) => a.iataCode === 'WST') ?? loaded.bundle.airports[0];
    const hubB = loaded.bundle.airports.find((a) => a.iataCode === 'PAC') ?? loaded.bundle.airports[1];
    const acType = loaded.bundle.aircraftTypes[0];
    if (!hubA || !hubB || !acType) throw new Error('Missing catalog test fixtures');

    // 1. Create world
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/worlds',
      payload: {
        seed: 'p04-pair-isolation-seed-01',
        name: 'P04 Pair Isolation World',
        airlineName: 'Player Horizon',
        homeAirportId: hubA.id,
        difficulty: 'normal',
        maxPartnersPerAirline: 3,
        clockMode: 'weekly',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const world = WorldSummaryResponseSchema.parse(createRes.json());

    // 2. Initial GET /route-pairs exposes rival seeded pairs with zero own committed/queued pairs
    const initPairsRes = await app.inject({
      method: 'GET',
      url: `/api/v1/worlds/${world.worldId}/route-pairs`,
    });
    expect(initPairsRes.statusCode).toBe(200);
    const initPairs = ListRoutePairsResponseSchema.parse(initPairsRes.json());
    expect(initPairs.pairs.length).toBeGreaterThan(0);
    const seenKeys = new Set<string>();
    for (const pair of initPairs.pairs) {
      expect(seenKeys.has(pair.pairKey)).toBe(false);
      seenKeys.add(pair.pairKey);
      const [normA, normB] = normalizeGeographicPair(pair.airportAId, pair.airportBId);
      expect(pair.airportAId).toBe(normA);
      expect(pair.airportBId).toBe(normB);
      expect(pair.pairKey).toBe(buildGeographicPairKey(normA, normB));
      expect(pair.hasOwnCommitted).toBe(false);
      expect(pair.hasOwnQueued).toBe(false);
    }

    // Verify GET /routes populates aircraftTypeId on PublicScheduledLegView
    const publicRoutesRes = await app.inject({
      method: 'GET',
      url: `/api/v1/worlds/${world.worldId}/routes?scope=public&page=1&pageSize=100`,
    });
    expect(publicRoutesRes.statusCode).toBe(200);
    const publicRoutes = ListRoutesResponseSchema.parse(publicRoutesRes.json());
    expect(publicRoutes.occurrences.length).toBeGreaterThan(0);
    for (const occ of publicRoutes.occurrences) {
      expect(occ.aircraftTypeId).toBeTruthy();
      expect(occ.aircraftId).toBeUndefined();
      expect(occ.reservedSeats).toBeUndefined();
      expect(occ.frozen).toBeUndefined();
    }

    // 3. BuyAircraft ALONE must NOT create a queued-own route pair (UI_DESIGN_v0.2.2 §4.5)
    const buyOnlyBatchId = asBatchId('batch-p04-buy-only');
    const buyOnlyRes = await app.inject({
      method: 'POST',
      url: `/api/v1/worlds/${world.worldId}/commands`,
      payload: {
        batch: {
          id: buyOnlyBatchId,
          commands: [
            {
              id: asCommandId('cmd-p04-buy-only'),
              worldId: world.worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: world.stateVersion,
              command: {
                kind: 'BuyAircraft',
                ref: 'buy-only-ref',
                typeId: acType.id,
                baseId: hubA.id,
              },
            },
          ],
        },
      },
    });
    expect(buyOnlyRes.statusCode).toBe(202);
    const buyOnlyReceipt = SubmitCommandBatchResponseSchema.parse(buyOnlyRes.json());

    const pairsAfterBuyOnly = ListRoutePairsResponseSchema.parse(
      (await app.inject({ method: 'GET', url: `/api/v1/worlds/${world.worldId}/route-pairs` })).json(),
    );
    expect(pairsAfterBuyOnly.pairs.some((p) => p.hasOwnQueued)).toBe(false);

    // 4. Queue a full dependent flight assignment plan -> Priority 2b `hasOwnQueued: true`
    const flightBatchId = asBatchId('batch-p04-flight-plan');
    const svcOut = asServiceId('SVC_P04_AB');
    const svcRet = asServiceId('SVC_P04_BA');
    const flightPlanRes = await app.inject({
      method: 'POST',
      url: `/api/v1/worlds/${world.worldId}/commands`,
      payload: {
        batch: {
          id: flightBatchId,
          commands: [
            {
              id: asCommandId('cmd-p04-buy'),
              worldId: world.worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: world.stateVersion,
              command: {
                kind: 'BuyAircraft',
                ref: 'p04-ac-1',
                typeId: acType.id,
                baseId: hubA.id,
              },
            },
            {
              id: asCommandId('cmd-p04-svc-ab'),
              worldId: world.worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: world.stateVersion,
              command: {
                kind: 'UpsertService',
                serviceId: svcOut,
                originId: hubA.id,
                destinationId: hubB.id,
                fareCents: 22_000,
              },
            },
            {
              id: asCommandId('cmd-p04-svc-ba'),
              worldId: world.worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: world.stateVersion,
              command: {
                kind: 'UpsertService',
                serviceId: svcRet,
                originId: hubB.id,
                destinationId: hubA.id,
                fareCents: 22_000,
              },
            },
            {
              id: asCommandId('cmd-p04-sched'),
              worldId: world.worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: world.stateVersion,
              command: {
                kind: 'SetAircraftSchedule',
                aircraft: { batchRef: 'p04-ac-1' },
                revision: {
                  revisionId: asRevisionId('REV_P04_1'),
                  effectiveFromMinute: 0,
                  rotations: [
                    {
                      rotationId: asRotationId('ROT_P04_1'),
                      aircraft: { batchRef: 'p04-ac-1' },
                      departureMinuteOfWeek: 480,
                      legs: [
                        { legId: 'leg-1', serviceId: svcOut, dwellAfterArrivalMinutes: 45 },
                        { legId: 'leg-2', serviceId: svcRet, dwellAfterArrivalMinutes: 45 },
                      ],
                    },
                  ],
                },
              },
            },
          ],
        },
        expectedQueueRevision: buyOnlyReceipt.planQueueRevision,
      },
    });
    expect(flightPlanRes.statusCode).toBe(202);
    const flightReceipt = SubmitCommandBatchResponseSchema.parse(flightPlanRes.json());

    const expectedPairKey = buildGeographicPairKey(hubA.id, hubB.id);
    const pairsWithQueued = ListRoutePairsResponseSchema.parse(
      (await app.inject({ method: 'GET', url: `/api/v1/worlds/${world.worldId}/route-pairs` })).json(),
    );
    const queuedPair = pairsWithQueued.pairs.find((p) => p.pairKey === expectedPairKey);
    expect(queuedPair).toBeDefined();
    expect(queuedPair?.hasOwnCommitted).toBe(false);
    expect(queuedPair?.hasOwnQueued).toBe(true);

    // Inspect pair detail while queued (both A/B and B/A orderings normalize identically)
    const detailABRes = await app.inject({
      method: 'GET',
      url: `/api/v1/worlds/${world.worldId}/route-pairs/${hubA.id}/${hubB.id}`,
    });
    const detailBARes = await app.inject({
      method: 'GET',
      url: `/api/v1/worlds/${world.worldId}/route-pairs/${hubB.id}/${hubA.id}`,
    });
    expect(detailABRes.statusCode).toBe(200);
    expect(detailBARes.statusCode).toBe(200);
    const detailAB = RoutePairDetailResponseSchema.parse(detailABRes.json());
    const detailBA = RoutePairDetailResponseSchema.parse(detailBARes.json());
    expect(detailBA).toEqual(detailAB);
    expect(detailAB.pairKey).toBe(expectedPairKey);
    expect(detailAB.distanceMeters).toBeGreaterThan(0);
    expect(detailAB.totals.weeklyQueuedOwnFlights).toBe(2);
    expect(detailAB.patterns.some((p) => p.source === 'queued' && p.plannedAircraft?.batchRef === 'p04-ac-1')).toBe(
      true,
    );

    // 5. Cancel the queued flight plan -> hasOwnQueued reverts cleanly
    const cancelRes = await app.inject({
      method: 'DELETE',
      url: `/api/v1/worlds/${world.worldId}/commands/${flightBatchId}`,
      payload: {
        expectedWorldVersion: world.stateVersion,
        expectedQueueRevision: flightReceipt.planQueueRevision,
        expectedPlanRevision: flightReceipt.planRevision,
      },
    });
    expect(cancelRes.statusCode).toBe(200);
    const cancelReceipt = CancelCommandBatchResponseSchema.parse(cancelRes.json());

    const pairsAfterCancel = ListRoutePairsResponseSchema.parse(
      (await app.inject({ method: 'GET', url: `/api/v1/worlds/${world.worldId}/route-pairs` })).json(),
    );
    const afterCancelPair = pairsAfterCancel.pairs.find((p) => p.pairKey === expectedPairKey);
    expect(afterCancelPair?.hasOwnQueued ?? false).toBe(false);

    // 6. Re-submit the flight plan + advance 1 week so committed flights + Week 1 historical DOT T-100 traffic exist
    const resubmitRes = await app.inject({
      method: 'POST',
      url: `/api/v1/worlds/${world.worldId}/commands`,
      payload: {
        batch: {
          id: asBatchId('batch-p04-flight-plan-2'),
          commands: [
            {
              id: asCommandId('cmd-p04-buy-2'),
              worldId: world.worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: world.stateVersion,
              command: {
                kind: 'BuyAircraft',
                ref: 'p04-ac-2',
                typeId: acType.id,
                baseId: hubA.id,
              },
            },
            {
              id: asCommandId('cmd-p04-svc-ab-2'),
              worldId: world.worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: world.stateVersion,
              command: {
                kind: 'UpsertService',
                serviceId: svcOut,
                originId: hubA.id,
                destinationId: hubB.id,
                fareCents: 22_000,
              },
            },
            {
              id: asCommandId('cmd-p04-svc-ba-2'),
              worldId: world.worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: world.stateVersion,
              command: {
                kind: 'UpsertService',
                serviceId: svcRet,
                originId: hubB.id,
                destinationId: hubA.id,
                fareCents: 22_000,
              },
            },
            {
              id: asCommandId('cmd-p04-sched-2'),
              worldId: world.worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: world.stateVersion,
              command: {
                kind: 'SetAircraftSchedule',
                aircraft: { batchRef: 'p04-ac-2' },
                revision: {
                  revisionId: asRevisionId('REV_P04_2'),
                  effectiveFromMinute: 0,
                  rotations: [
                    {
                      rotationId: asRotationId('ROT_P04_2'),
                      aircraft: { batchRef: 'p04-ac-2' },
                      departureMinuteOfWeek: 480,
                      legs: [
                        { legId: 'leg-1', serviceId: svcOut, dwellAfterArrivalMinutes: 45 },
                        { legId: 'leg-2', serviceId: svcRet, dwellAfterArrivalMinutes: 45 },
                      ],
                    },
                  ],
                },
              },
            },
          ],
        },
        expectedQueueRevision: cancelReceipt.planQueueRevision,
      },
    });
    expect(resubmitRes.statusCode).toBe(202);

    const advRes = await app.inject({
      method: 'POST',
      url: `/api/v1/worlds/${world.worldId}/advance`,
      payload: {
        expectedVersion: world.stateVersion,
        idempotencyKey: 'p04-adv-w1',
      },
    });
    expect(advRes.statusCode).toBe(202);
    const advJob = AdvanceWorldResponseSchema.parse(advRes.json());
    const finished = await pollJobUntilDone(app, world.worldId, advJob.jobId);
    expect(finished.status).toBe('SUCCEEDED');

    // 7. After advance: pair transitions to hasOwnCommitted: true, hasOwnQueued: false
    const pairsW1 = ListRoutePairsResponseSchema.parse(
      (await app.inject({ method: 'GET', url: `/api/v1/worlds/${world.worldId}/route-pairs` })).json(),
    );
    const committedOwnPair = pairsW1.pairs.find((p) => p.pairKey === expectedPairKey);
    expect(committedOwnPair?.hasOwnCommitted).toBe(true);
    expect(committedOwnPair?.hasOwnQueued).toBe(false);

    // Verify own pair detail exposes own aircraftId, forward reservedSeats, lastWeekTraffic, and ownLastWeekFinancials
    const ownDetailW1 = RoutePairDetailResponseSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/worlds/${world.worldId}/route-pairs/${hubA.id}/${hubB.id}`,
        })
      ).json(),
    );
    const ownPat = ownDetailW1.patterns.find((p) => p.relationship === 'own');
    expect(ownPat).toBeDefined();
    expect(ownPat?.aircraftId).toBeTruthy();
    expect(ownPat?.lastWeekTraffic).not.toBeNull();
    expect(ownPat?.ownLastWeekFinancials).not.toBeNull();
    expect(ownPat?.occurrences.length).toBeGreaterThan(0);
    expect(ownPat?.occurrences[0]?.reservedSeats).toBeTypeOf('number');
    expect(ownPat?.occurrences[0]?.aircraftId).toBeTruthy();

    // 8. Pick a rival pair & verify strict redaction of rival private fields + public DOT T-100 traffic
    const rivalPair = pairsW1.pairs.find((p) => p.rivalAirlineIds.length > 0 && !p.hasOwnCommitted);
    expect(rivalPair).toBeDefined();
    if (!rivalPair) throw new Error('Expected rival pair');
    const rivalDetail = RoutePairDetailResponseSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/worlds/${world.worldId}/route-pairs/${rivalPair.airportAId}/${rivalPair.airportBId}`,
        })
      ).json(),
    );
    const rivalPats = rivalDetail.patterns.filter((p) => p.relationship === 'rival');
    expect(rivalPats.length).toBeGreaterThan(0);
    for (const rp of rivalPats) {
      expect(rp.aircraftTypeId).toBeTruthy();
      expect(rp.aircraftId).toBeNull();
      expect(rp.plannedAircraft).toBeNull();
      expect(rp.pendingRevisions).toEqual([]);
      expect(rp.discontinueEffectiveMinute).toBeNull();
      expect(rp.ownLastWeekFinancials).toBeNull();
      expect(rp.lastWeekTraffic).not.toBeNull();
      for (const occ of rp.occurrences) {
        expect(occ.aircraftTypeId).toBeTruthy();
        expect(occ.aircraftId).toBeUndefined();
        expect(occ.plannedAircraft).toBeUndefined();
        expect(occ.reservedSeats).toBeUndefined();
        expect(occ.frozen).toBeUndefined();
      }
    }

    // 9. Verify Airport Summary endpoint returns 24h rolling slot curve + outbound demand curve
    const airportSummaryRes = await app.inject({
      method: 'GET',
      url: `/api/v1/worlds/${world.worldId}/airports/${hubA.id}/summary`,
    });
    expect(airportSummaryRes.statusCode).toBe(200);
    const airportSummary = AirportSummaryResponseSchema.parse(airportSummaryRes.json());
    expect(airportSummary.slotCurve.hourly).toHaveLength(24);
    expect(airportSummary.outboundDemandCurve.hourly).toHaveLength(24);
    expect(airportSummary.totalWeeklyMovements).toBeGreaterThan(0);

    // Unknown airport & identical pair validation
    const unknownRes = await app.inject({
      method: 'GET',
      url: `/api/v1/worlds/${world.worldId}/airports/${asAirportId('APT_DOES_NOT_EXIST')}/summary`,
    });
    expect(unknownRes.statusCode).toBe(404);
    const identicalRes = await app.inject({
      method: 'GET',
      url: `/api/v1/worlds/${world.worldId}/route-pairs/${hubA.id}/${hubA.id}`,
    });
    expect(identicalRes.statusCode).toBe(422);
  });

  it('gates rival historical traffic through resolveMarketIntelAccess policy and redacts partner private fields identically to rivals', async () => {
    const { app, loaded } = await createTestApp(() => ({ rivalHistoricalRouteTraffic: false }));
    const hubA = loaded.bundle.airports.find((a) => a.iataCode === 'WST') ?? loaded.bundle.airports[0];
    if (!hubA) throw new Error('Missing hubA');

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/worlds',
      payload: {
        seed: 'p04-intel-gate-seed-02',
        name: 'P04 Intel Gate World',
        airlineName: 'Player Horizon',
        homeAirportId: hubA.id,
        difficulty: 'normal',
        maxPartnersPerAirline: 3,
        clockMode: 'weekly',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const world = WorldSummaryResponseSchema.parse(createRes.json());

    // Advance 1 week so rivals have completed Week 1 flights
    const advRes = await app.inject({
      method: 'POST',
      url: `/api/v1/worlds/${world.worldId}/advance`,
      payload: {
        expectedVersion: world.stateVersion,
        idempotencyKey: 'p04-intel-adv-w1',
      },
    });
    const advJob = AdvanceWorldResponseSchema.parse(advRes.json());
    const finished = await pollJobUntilDone(app, world.worldId, advJob.jobId);
    expect(finished.status).toBe('SUCCEEDED');

    const pairs = ListRoutePairsResponseSchema.parse(
      (await app.inject({ method: 'GET', url: `/api/v1/worlds/${world.worldId}/route-pairs` })).json(),
    );
    const rivalPair = pairs.pairs.find((p) => p.rivalAirlineIds.length > 0);
    expect(rivalPair).toBeDefined();
    if (!rivalPair) throw new Error('Expected rival pair');

    // Because marketIntelPolicy returned rivalHistoricalRouteTraffic: false, rival lastWeekTraffic MUST be null
    const detail = RoutePairDetailResponseSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/worlds/${world.worldId}/route-pairs/${rivalPair.airportAId}/${rivalPair.airportBId}`,
        })
      ).json(),
    );
    expect(detail.patterns.length).toBeGreaterThan(0);
    for (const pat of detail.patterns) {
      expect(pat.lastWeekTraffic).toBeNull();
      expect(pat.aircraftId).toBeNull();
      expect(pat.ownLastWeekFinancials).toBeNull();
    }

    // Confirm service handle works without leaks
    expect(getServerWorldService(app)).toBeDefined();
    expect(asAirlineId('AIRLINE_AI_1')).toBeTruthy();
  });

  it('classifies active bilateral partner pairs as partner while strictly redacting partner aircraftId, reservedSeats, financials, and unactivated revisions', () => {
    const loaded = loadCatalogFixture(resolveMvp100CatalogFixturePath());
    const catalog = createCatalogIndex(loaded.bundle);
    const hubA = loaded.bundle.airports.find((a) => a.iataCode === 'WST') ?? loaded.bundle.airports[0];
    const hubB = loaded.bundle.airports.find((a) => a.iataCode === 'PAC') ?? loaded.bundle.airports[1];
    if (!hubA || !hubB) throw new Error('Missing catalog airports');

    const partnerId = asAirlineId('AIRLINE_AI_1');
    const initial = createInitialWorldState({
      worldId: 'w-p04-partner-test' as WorldId,
      ownerId: 'local-player',
      name: 'Partner Privacy Test',
      seed: 'p04-partner-privacy-01',
      catalogId: loaded.bundle.catalogId,
      catalogVersion: loaded.bundle.version,
      maxPartnersPerAirline: 3,
      difficulty: 'normal',
      airlines: [
        {
          id: PLAYER_AIRLINE_ID,
          name: 'Player Air',
          isHuman: true,
          homeAirportId: hubA.id,
          startingCashCents: 10_000_000_000n,
        },
        {
          id: partnerId,
          name: 'Partner Air',
          isHuman: false,
          homeAirportId: hubB.id,
          startingCashCents: 10_000_000_000n,
        },
      ],
    });
    const seeded = seedInitialRivalNetworks({
      state: initial.state,
      catalog,
      playerHomeAirportId: hubA.id,
      difficulty: 'normal',
    });

    // Establish an active bilateral partnership + inject an unactivated future partner revision & future discontinuation
    const partnerSvc = Object.values(seeded.state.services).find((s) => s.airlineId === partnerId);
    const partnerAc = Object.values(seeded.state.fleet).find((ac) => ac.ownerAirlineId === partnerId);
    if (!partnerSvc || !partnerAc) throw new Error('Expected seeded partner service and aircraft');

    const existingSched = seeded.state.schedules[partnerAc.id];
    const mutatedState: WorldState = {
      ...seeded.state,
      partnerships: {
        ...seeded.state.partnerships,
        [asPartnershipId('PART_P04_1')]: {
          id: asPartnershipId('PART_P04_1'),
          airlineAId: partnerId,
          airlineBId: PLAYER_AIRLINE_ID,
          effectiveFromMinute: asSimMinute(0),
          effectiveUntilMinute: null,
        },
      },
      services: {
        ...seeded.state.services,
        [partnerSvc.id]: {
          ...partnerSvc,
          lifecycle: 'discontinuing',
          discontinueEffectiveMinute: asSimMinute(20_160), // unactivated future cutoff (> simMinute=0)
        },
      },
      schedules: existingSched
        ? {
            ...seeded.state.schedules,
            [partnerAc.id]: {
              ...existingSched,
              pendingRevisions: [
                ...existingSched.pendingRevisions,
                {
                  revisionId: asRevisionId('REV_PARTNER_SECRET_FUTURE'),
                  effectiveFromMinute: 20_160,
                  rotations: [],
                },
              ],
            },
          }
        : seeded.state.schedules,
    };

    const emptyPlanProjection = {
      stateVersion: 0,
      planQueueRevision: 0,
      airlineId: PLAYER_AIRLINE_ID,
      nextBoundaryMinute: 0,
      pendingPlans: [],
      plannedFleet: [],
      plannedOperatingBaseIds: [hubA.id],
      plannedServices: [],
      queuedOutflowCents: '0',
      projectedRemainingCashCents: '10000000000',
      queuedOwnRoutePairs: [],
    };

    const pairsIdx = buildRoutePairsIndex({
      state: mutatedState,
      catalog,
      actorAirlineId: PLAYER_AIRLINE_ID,
      stateVersion: 0,
      planQueueRevision: 0,
      planProjection: emptyPlanProjection,
    });
    const partnerPairKey = buildGeographicPairKey(partnerSvc.originId, partnerSvc.destinationId);
    const pairEntry = pairsIdx.pairs.find((p) => p.pairKey === partnerPairKey);
    expect(pairEntry?.partnerAirlineIds).toContain(partnerId);
    expect(pairEntry?.rivalAirlineIds).not.toContain(partnerId);

    const detail = buildRoutePairDetail({
      state: mutatedState,
      catalog,
      actorAirlineId: PLAYER_AIRLINE_ID,
      rawAirportAId: partnerSvc.originId,
      rawAirportBId: partnerSvc.destinationId,
      stateVersion: 0,
      planQueueRevision: 0,
      planProjection: emptyPlanProjection,
      ownPendingPlans: [],
      weeklyReports: [],
      marketIntel: { rivalHistoricalRouteTraffic: true },
    });

    const partnerPatterns = detail.patterns.filter((p) => p.relationship === 'partner');
    expect(partnerPatterns.length).toBeGreaterThan(0);
    for (const pat of partnerPatterns) {
      expect(pat.aircraftTypeId).toBe(partnerAc.typeId);
      expect(pat.aircraftId).toBeNull();
      expect(pat.plannedAircraft).toBeNull();
      expect(pat.pendingRevisions).toEqual([]);
      expect(pat.discontinueEffectiveMinute).toBeNull();
      expect(pat.ownLastWeekFinancials).toBeNull();
      for (const occ of pat.occurrences) {
        expect(occ.aircraftId).toBeUndefined();
        expect(occ.reservedSeats).toBeUndefined();
        expect(occ.frozen).toBeUndefined();
      }
    }

    const partnerSvcSummary = detail.services.find((s) => s.serviceId === partnerSvc.id);
    expect(partnerSvcSummary?.relationship).toBe('partner');
    // Unactivated future discontinuation must be hidden as 'active' with null cutoff
    expect(partnerSvcSummary?.lifecycle).toBe('active');
    expect(partnerSvcSummary?.discontinueEffectiveMinute).toBeNull();
    expect(partnerSvcSummary?.ownLastWeekFinancials).toBeNull();
  });

  it('P1-1.6e: projects queued 0/wk Flight Line as hasOwnQueuedUnassigned (dashed grey), committed 0/wk Flight Line as hasOwnUnassigned (solid grey), and enriches route-pair corridorSummary & GET /routes?scope=all with rival financial redaction', async () => {
    const { app, loaded } = await createTestApp();
    const hubA = loaded.bundle.airports.find((a) => a.iataCode === 'WST') ?? loaded.bundle.airports[0];
    const hubB = loaded.bundle.airports.find((a) => a.iataCode === 'PAC') ?? loaded.bundle.airports[1];
    const acType = loaded.bundle.aircraftTypes[0];
    if (!hubA || !hubB || !acType) throw new Error('Missing catalog test fixtures');

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/worlds',
      payload: {
        seed: 'p1-16a-fl-map-arcs',
        name: 'P1-1.6a Flight Line Arcs',
        airlineName: 'Skyline Unassigned',
        homeAirportId: hubA.id,
        difficulty: 'normal',
        maxPartnersPerAirline: 3,
        clockMode: 'weekly',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const world = WorldSummaryResponseSchema.parse(createRes.json());
    const pairKey = buildGeographicPairKey(hubA.id, hubB.id);

    // 1. Queue a 0/wk Flight Line (UpsertService x2 + UpsertFlightLine, zero aircraft assigned)
    const svcOut = asServiceId('SVC_FL01_AB');
    const svcIn = asServiceId('SVC_FL01_BA');
    const flId = asFlightLineId('FL_01');
    const queueRes = await app.inject({
      method: 'POST',
      url: `/api/v1/worlds/${world.worldId}/commands`,
      payload: {
        batch: {
          id: asBatchId('batch-fl01-unassigned'),
          commands: [
            {
              id: asCommandId('cmd-fl01-svc-out'),
              worldId: world.worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: world.stateVersion,
              command: {
                kind: 'UpsertService',
                serviceId: svcOut,
                originId: hubA.id,
                destinationId: hubB.id,
                fareCents: 21_000,
              },
            },
            {
              id: asCommandId('cmd-fl01-svc-in'),
              worldId: world.worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: world.stateVersion,
              command: {
                kind: 'UpsertService',
                serviceId: svcIn,
                originId: hubB.id,
                destinationId: hubA.id,
                fareCents: 21_000,
              },
            },
            {
              id: asCommandId('cmd-fl01-template'),
              worldId: world.worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: world.stateVersion,
              command: {
                kind: 'UpsertFlightLine',
                flightLine: {
                  id: flId,
                  flightNumberPrefix: 'SK100',
                  legFlightNumbers: ['SK101', 'SK102'],
                  baseId: hubA.id,
                  stopAirportIds: [hubA.id, hubB.id],
                  aircraftTypeId: acType.id,
                  timeReference: 'base_local',
                  departureMinute: 480,
                  legDwellMinutes: [acType.turnaroundMinutes, acType.turnaroundMinutes],
                  activeWeekdays: [0, 2, 4],
                  legServiceIds: [svcOut, svcIn],
                  throughDraftFares: [],
                },
              },
            },
          ],
        },
      },
    });
    expect(queueRes.statusCode).toBe(202);

    // Before advancing: newly queued 0-plane Flight Line shows as hasOwnQueuedUnassigned (dashed grey), NOT hasOwnQueued (dashed green)!
    const pairsQueued = ListRoutePairsResponseSchema.parse(
      (await app.inject({ method: 'GET', url: `/api/v1/worlds/${world.worldId}/route-pairs` })).json(),
    );
    const queuedEntry = pairsQueued.pairs.find((p) => p.pairKey === pairKey);
    expect(queuedEntry?.hasOwnCommitted).toBe(false);
    expect(queuedEntry?.hasOwnQueued).toBe(false);
    expect(queuedEntry?.hasOwnUnassigned).toBe(false);
    expect(queuedEntry?.hasOwnQueuedUnassigned).toBe(true);

    // 2. Advance 1 week with 0 planes assigned -> committed 0/wk Flight Line shows as hasOwnUnassigned (solid grey)!
    const advRes = await app.inject({
      method: 'POST',
      url: `/api/v1/worlds/${world.worldId}/advance`,
      payload: { expectedVersion: world.stateVersion, idempotencyKey: 'adv-p116a-1' },
    });
    expect(advRes.statusCode).toBe(202);
    const advJob = AdvanceWorldResponseSchema.parse(advRes.json());
    const done1 = await pollJobUntilDone(app, world.worldId, advJob.jobId);
    expect(done1.status).toBe('SUCCEEDED');

    const pairsUnassigned = ListRoutePairsResponseSchema.parse(
      (await app.inject({ method: 'GET', url: `/api/v1/worlds/${world.worldId}/route-pairs` })).json(),
    );
    const unassignedEntry = pairsUnassigned.pairs.find((p) => p.pairKey === pairKey);
    expect(unassignedEntry?.hasOwnCommitted).toBe(false);
    expect(unassignedEntry?.hasOwnQueued).toBe(false);
    expect(unassignedEntry?.hasOwnUnassigned).toBe(true);
    expect(unassignedEntry?.hasOwnQueuedUnassigned).toBe(false);

    // GET /route-pairs/:A/:B exposes own 0/wk services + corridorSummary (both/aToB/bToA)
    const detailUnassigned = RoutePairDetailResponseSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/worlds/${world.worldId}/route-pairs/${hubA.id}/${hubB.id}`,
        })
      ).json(),
    );
    expect(detailUnassigned.totals.ownAirlineActive).toBe(true);
    expect(detailUnassigned.services.filter((s) => s.relationship === 'own')).toHaveLength(2);
    expect(detailUnassigned.corridorSummary).toBeDefined();
    expect(detailUnassigned.corridorSummary?.both.weeklyOdDemand).toBe(
      Number(detailUnassigned.demandAtoB.weeklyPotentialDemand) +
        Number(detailUnassigned.demandBtoA.weeklyPotentialDemand),
    );
    expect(detailUnassigned.corridorSummary?.both.ownSummary.lastWeekProfitMarginBps).toBeNull();

    // GET /routes?scope=all returns own + rival services with capacity/traffic metrics and strict rival financial redaction
    const allRoutesRes = ListRoutesResponseSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/worlds/${world.worldId}/routes?scope=all&pageSize=200`,
        })
      ).json(),
    );
    expect(allRoutesRes.scope).toBe('all');
    const rivalSvcs = allRoutesRes.services.filter((s) => s.airlineId !== PLAYER_AIRLINE_ID);
    expect(rivalSvcs.length).toBeGreaterThan(0);
    for (const rSvc of rivalSvcs) {
      expect(rSvc.relationship).not.toBe('own');
      expect(rSvc.ownLastWeekFinancials).toBeNull();
      expect(rSvc.airlineName).toBeTruthy();
      expect(typeof rSvc.weeklySeatCapacity).toBe('number');
    }
  });
});
