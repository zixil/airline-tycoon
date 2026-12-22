import { describe, expect, it } from 'vitest';
import {
  AdvanceWorldResponseSchema,
  GetJobResponseSchema,
  GetLastWeekReplayResponseSchema,
  SubmitCommandBatchResponseSchema,
  WorldSummaryResponseSchema,
  asBatchId,
  asCommandId,
  asFlightLineId,
  asRevisionId,
  asRotationId,
  asServiceId,
  type CommandBatch,
  type WorldId,
} from '@airline-tycoon/shared';
import {
  createPersistence,
  loadCatalogFixture,
  resolveMvp100CatalogFixturePath,
} from '@airline-tycoon/database';
import { computeLegBlockMinutes, createCatalogIndex } from '@airline-tycoon/simulation';
import { PLAYER_AIRLINE_ID, buildServerApp } from './index.js';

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

describe('GET /api/v1/worlds/:id/replay/last-week (P1-2)', () => {
  it('returns empty pre-Week-1, returns expanded repeated runs with stretched arrivals post-Week-1, and enforces actor isolation + market-intel gating', async () => {
    const loaded = loadCatalogFixture(resolveMvp100CatalogFixturePath());
    const catalog = createCatalogIndex(loaded.bundle);
    const hub = catalog.sortedAirports.find(
      (a) => a.runwayCount > 0 && a.movementsPerHour >= 24 && a.longestRunwayMeters >= 2_500,
    );
    expect(hub).toBeDefined();
    if (!hub) return;

    const acType = [...catalog.aircraftTypes.values()].find(
      (ac) => ac.turnaroundMinutes <= 60 && ac.minRunwayLengthMeters <= hub.longestRunwayMeters,
    );
    expect(acType).toBeDefined();
    if (!acType) return;

    // Pick a short-haul destination so 2x daily repeats fit comfortably inside 1,440 min
    const dest = catalog.sortedAirports.find((ap) => {
      if (ap.id === hub.id) return false;
      if (ap.runwayCount <= 0 || ap.movementsPerHour < 12) return false;
      if (ap.longestRunwayMeters < acType.minRunwayLengthMeters) return false;
      const distBrand = catalog.getPairDistanceMeters(hub.id, ap.id);
      const dist = Number(distBrand);
      if (dist > acType.rangeMeters || dist < 100_000) return false;
      const block = Number(computeLegBlockMinutes(distBrand, acType.cruiseKmh));
      return block <= 180;
    });
    expect(dest).toBeDefined();
    if (!dest) return;

    const distBrand = catalog.getPairDistanceMeters(hub.id, dest.id);
    const minBlockMinutes = Number(computeLegBlockMinutes(distBrand, acType.cruiseKmh));
    const extraMinutes = 15;
    const dwellMinutes = Math.max(acType.turnaroundMinutes, 45);
    const runDuration = 2 * (minBlockMinutes + extraMinutes + dwellMinutes);
    expect(runDuration * 2).toBeLessThanOrEqual(1_440);

    const persistence = await createPersistence({ driver: 'pglite', pgliteDataDir: 'memory://' });
    await persistence.migrate();
    const app = buildServerApp({
      persistence,
      defaultCatalog: loaded,
    });

    try {
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/worlds',
        payload: {
          seed: 'p12-replay-test-seed',
          name: 'P1-2 Replay Test World',
          airlineName: 'Replay Test Air',
          homeAirportId: hub.id,
          difficulty: 'normal',
          clockMode: 'weekly',
        },
      });
      expect(createRes.statusCode).toBe(201);
      const created = WorldSummaryResponseSchema.parse(createRes.json());

      // 1. Pre-Week-1: replay endpoint returns available=false and empty flights
      const preRes = await app.inject({
        method: 'GET',
        url: `/api/v1/worlds/${created.worldId}/replay/last-week`,
      });
      expect(preRes.statusCode).toBe(200);
      const preReplay = GetLastWeekReplayResponseSchema.parse(preRes.json());
      expect(preReplay.available).toBe(false);
      expect(preReplay.weekIndex).toBeNull();
      expect(preReplay.weekStartMinute).toBeNull();
      expect(preReplay.weekEndMinute).toBeNull();
      expect(preReplay.flights).toEqual([]);

      // 2. Queue BuyAircraft + 2x daily repeat Flight Line with extraFlightMinutes=15 + SetAircraftSchedule
      const flId = asFlightLineId('FL_REPLAY_1');
      const svcR1Out = asServiceId('SVC_FL_REPLAY_1_R1_OUT');
      const svcR1Ret = asServiceId('SVC_FL_REPLAY_1_R1_RET');
      const svcR2Out = asServiceId('SVC_FL_REPLAY_1_R2_OUT');
      const svcR2Ret = asServiceId('SVC_FL_REPLAY_1_R2_RET');

      const batch: CommandBatch = {
        id: asBatchId('batch-p12-replay-1'),
        commands: [
          {
            id: asCommandId('cmd-buy-1'),
            worldId: created.worldId,
            airlineId: PLAYER_AIRLINE_ID,
            expectedVersion: created.stateVersion,
            command: {
              kind: 'BuyAircraft',
              ref: 'ac-replay-1',
              typeId: acType.id,
              baseId: hub.id,
            },
          },
          {
            id: asCommandId('cmd-svc-r1-out'),
            worldId: created.worldId,
            airlineId: PLAYER_AIRLINE_ID,
            expectedVersion: created.stateVersion,
            command: {
              kind: 'UpsertService',
              serviceId: svcR1Out,
              originId: hub.id,
              destinationId: dest.id,
              fareCents: 18_000,
            },
          },
          {
            id: asCommandId('cmd-svc-r1-ret'),
            worldId: created.worldId,
            airlineId: PLAYER_AIRLINE_ID,
            expectedVersion: created.stateVersion,
            command: {
              kind: 'UpsertService',
              serviceId: svcR1Ret,
              originId: dest.id,
              destinationId: hub.id,
              fareCents: 18_000,
            },
          },
          {
            id: asCommandId('cmd-svc-r2-out'),
            worldId: created.worldId,
            airlineId: PLAYER_AIRLINE_ID,
            expectedVersion: created.stateVersion,
            command: {
              kind: 'UpsertService',
              serviceId: svcR2Out,
              originId: hub.id,
              destinationId: dest.id,
              fareCents: 19_500,
            },
          },
          {
            id: asCommandId('cmd-svc-r2-ret'),
            worldId: created.worldId,
            airlineId: PLAYER_AIRLINE_ID,
            expectedVersion: created.stateVersion,
            command: {
              kind: 'UpsertService',
              serviceId: svcR2Ret,
              originId: dest.id,
              destinationId: hub.id,
              fareCents: 19_500,
            },
          },
          {
            id: asCommandId('cmd-fl-1'),
            worldId: created.worldId,
            airlineId: PLAYER_AIRLINE_ID,
            expectedVersion: created.stateVersion,
            command: {
              kind: 'UpsertFlightLine',
              flightLine: {
                id: flId,
                flightNumberPrefix: 'RT',
                legFlightNumbers: ['RT101', 'RT102', 'RT103', 'RT104'],
                baseId: hub.id,
                stopAirportIds: [hub.id, dest.id],
                aircraftTypeId: acType.id,
                timeReference: 'utc',
                departureMinute: 360,
                legDwellMinutes: [dwellMinutes, dwellMinutes, dwellMinutes, dwellMinutes],
                legExtraFlightMinutes: [extraMinutes, extraMinutes, extraMinutes, extraMinutes],
                repeatsPerDay: 2,
                activeWeekdays: [0, 1, 2],
                legServiceIds: [svcR1Out, svcR1Ret, svcR2Out, svcR2Ret],
                throughDraftFares: [],
              },
            },
          },
          {
            id: asCommandId('cmd-sched-1'),
            worldId: created.worldId,
            airlineId: PLAYER_AIRLINE_ID,
            expectedVersion: created.stateVersion,
            command: {
              kind: 'SetAircraftSchedule',
              aircraft: { batchRef: 'ac-replay-1' },
              revision: {
                revisionId: asRevisionId('REV_REPLAY_1'),
                effectiveFromMinute: 0,
                rotations: [0, 1, 2].flatMap((day) => [
                  {
                    rotationId: asRotationId(`ROT_${flId}_D${String(day + 1)}`),
                    aircraft: { batchRef: 'ac-replay-1' },
                    departureMinuteOfWeek: day * 1440 + 360,
                    legs: [
                      {
                        legId: 'L1',
                        serviceId: svcR1Out,
                        dwellAfterArrivalMinutes: dwellMinutes,
                        extraFlightMinutes: extraMinutes,
                      },
                      {
                        legId: 'L2',
                        serviceId: svcR1Ret,
                        dwellAfterArrivalMinutes: dwellMinutes,
                        extraFlightMinutes: extraMinutes,
                      },
                    ],
                  },
                  {
                    rotationId: asRotationId(`ROT_${flId}_D${String(day + 1)}_R2`),
                    aircraft: { batchRef: 'ac-replay-1' },
                    departureMinuteOfWeek: day * 1440 + 360 + runDuration,
                    legs: [
                      {
                        legId: 'L1',
                        serviceId: svcR2Out,
                        dwellAfterArrivalMinutes: dwellMinutes,
                        extraFlightMinutes: extraMinutes,
                      },
                      {
                        legId: 'L2',
                        serviceId: svcR2Ret,
                        dwellAfterArrivalMinutes: dwellMinutes,
                        extraFlightMinutes: extraMinutes,
                      },
                    ],
                  },
                ]),
              },
            },
          },
        ],
      };

      const submitRes = await app.inject({
        method: 'POST',
        url: `/api/v1/worlds/${created.worldId}/commands`,
        payload: batch,
      });
      expect(submitRes.statusCode).toBe(202);
      SubmitCommandBatchResponseSchema.parse(submitRes.json());

      // Advance Week 1
      const advRes = await app.inject({
        method: 'POST',
        url: `/api/v1/worlds/${created.worldId}/advance`,
        payload: {
          expectedVersion: created.stateVersion,
          idempotencyKey: 'adv-p12-w1',
        },
      });
      expect(advRes.statusCode).toBe(202);
      const advJob = AdvanceWorldResponseSchema.parse(advRes.json());
      const done = await pollJobUntilDone(app, created.worldId, advJob.jobId);
      expect(done.status).toBe('SUCCEEDED');

      // 3. Post-Week-1: verify replay snapshot, expanded runs, stretched duration & strict rival redaction
      const postRes = await app.inject({
        method: 'GET',
        url: `/api/v1/worlds/${created.worldId}/replay/last-week`,
      });
      expect(postRes.statusCode).toBe(200);
      const rawJson = postRes.json<Record<string, unknown>>();
      const replay = GetLastWeekReplayResponseSchema.parse(rawJson);
      expect(replay.available).toBe(true);
      expect(replay.weekIndex).toBe(0);
      expect(replay.weekStartMinute).toBe(0);
      expect(replay.weekEndMinute).toBe(10_080);

      const ownFlights = replay.flights.filter((f) => f.relationship === 'own');
      const nonOwnFlights = replay.flights.filter((f) => f.relationship !== 'own');
      // 3 active weekdays * 2 repeats/day * 2 legs/run = 12 own completed flights
      expect(ownFlights.length).toBe(12);
      expect(nonOwnFlights.length).toBeGreaterThan(0);

      // Verify Run 1 and Run 2 services both appear and stretched arrival duration is preserved
      expect(ownFlights.some((f) => f.serviceId === svcR1Out)).toBe(true);
      expect(ownFlights.some((f) => f.serviceId === svcR2Out)).toBe(true);
      for (const flt of ownFlights) {
        expect(flt.arrivalMinute - flt.departureMinute).toBe(minBlockMinutes + extraMinutes);
        expect(flt.aircraftId).toBeDefined();
        expect(flt.airlineName).toBe('Replay Test Air');
        expect(flt.boardedPassengers).toBeDefined();
      }

      // Verify non-own redaction: strictly NO aircraftId, financials, or forward reservedSeats
      const rawFlights = rawJson.flights as Record<string, unknown>[];
      for (const rawFlt of rawFlights) {
        expect('legRevenueCents' in rawFlt).toBe(false);
        expect('legOperatingCostCents' in rawFlt).toBe(false);
        expect('legContributionCents' in rawFlt).toBe(false);
        expect('reservedSeats' in rawFlt).toBe(false);
        if (rawFlt.relationship !== 'own') {
          expect('aircraftId' in rawFlt).toBe(false);
          // Default marketIntelPolicy allows DOT T-100 completed-flight loads
          expect(typeof rawFlt.boardedPassengers).toBe('number');
        }
      }

      // 4. Verify `resolveMarketIntelAccess` gating when rivalHistoricalRouteTraffic is disabled
      const gatedApp = buildServerApp({
        persistence,
        defaultCatalog: loaded,
        marketIntelPolicy: () => ({ rivalHistoricalRouteTraffic: false }),
      });
      try {
        const gatedRes = await gatedApp.inject({
          method: 'GET',
          url: `/api/v1/worlds/${created.worldId}/replay/last-week`,
        });
        expect(gatedRes.statusCode).toBe(200);
        const gatedReplay = GetLastWeekReplayResponseSchema.parse(gatedRes.json());
        expect(gatedReplay.available).toBe(true);
        const gatedOwn = gatedReplay.flights.filter((f) => f.relationship === 'own');
        const gatedRivals = gatedReplay.flights.filter((f) => f.relationship !== 'own');
        expect(gatedOwn.length).toBe(12);
        expect(gatedRivals.length).toBeGreaterThan(0);

        for (const flt of gatedOwn) {
          expect(flt.boardedPassengers).toBeDefined();
          expect(flt.loadFactorBps).toBeDefined();
        }
        for (const flt of gatedRivals) {
          expect(flt.aircraftId).toBeUndefined();
          expect(flt.boardedPassengers).toBeUndefined();
          expect(flt.loadFactorBps).toBeUndefined();
        }
      } finally {
        await gatedApp.close();
      }
    } finally {
      await app.close();
      await persistence.close();
    }
  });
});
