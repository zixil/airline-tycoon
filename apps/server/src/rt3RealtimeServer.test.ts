import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AdvanceWorldResponseSchema,
  ClockStateSchema,
  GetFleetResponseSchema,
  GetJobResponseSchema,
  GetReportsResponseSchema,
  GetWorldFinanceResponseSchema,
  GetWorldOverviewResponseSchema,
  ListRoutePairsResponseSchema,
  ListRoutesResponseSchema,
  ListSavesResponseSchema,
  MINUTES_PER_WEEK,
  PlanProjectionResponseSchema,
  RealtimeStreamEventSchema,
  RealtimeStreamSnapshotEventSchema,
  RoutePairDetailResponseSchema,
  SetWorldClockResponseSchema,
  SubmitCommandBatchResponseSchema,
  WorldSummaryResponseSchema,
  asAircraftTypeId,
  asBatchId,
  asCommandId,
  asFlightLineId,
  asRevisionId,
  asRotationId,
  asServiceId,
  asSimMinute,
  buildGeographicPairKey,
  type AircraftId,
  type AirportId,
  type CommandBatch,
  type RealtimeStreamEvent,
  type WorldId,
} from '@airline-tycoon/shared';
import {
  createPersistence,
  loadCatalogFixture,
  resolveMvp100CatalogFixturePath,
} from '@airline-tycoon/database';
import { buildServerApp, getServerWorldService } from './app.js';
import { bootServerPersistence, recoverAuthoritativeWorldState } from './persistence/index.js';
import { PLAYER_AIRLINE_ID } from './services/worldService.js';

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

async function waitForCondition(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 15_000,
  pollMs = 40,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  throw new Error(`Timed out waiting for condition after ${String(timeoutMs)}ms`);
}

function buildDailyShuttleBatch(params: {
  readonly worldId: WorldId;
  readonly batchId: string;
  readonly expectedVersion: number;
  readonly baseId: AirportId;
  readonly destId: AirportId;
  readonly aircraftTypeId: string;
  readonly batchRef: string;
  readonly flId: string;
  readonly svcOutId: string;
  readonly svcInId: string;
  readonly departureMinuteOfDay?: number;
  readonly fareCents?: number;
}): CommandBatch {
  const depMin = params.departureMinuteOfDay ?? 360;
  const fare = params.fareCents ?? 22_000;
  const svcOut = asServiceId(params.svcOutId);
  const svcIn = asServiceId(params.svcInId);
  const flId = asFlightLineId(params.flId);
  const rotations = [0, 1, 2, 3, 4, 5, 6].map((dayIdx) => ({
    rotationId: asRotationId(`ROT_${params.flId}_D${String(dayIdx)}`),
    aircraft: { batchRef: params.batchRef },
    departureMinuteOfWeek: dayIdx * 1_440 + depMin,
    legs: [
      {
        legId: `L_${params.flId}_${String(dayIdx)}_OUT`,
        serviceId: svcOut,
        dwellAfterArrivalMinutes: 45,
      },
      {
        legId: `L_${params.flId}_${String(dayIdx)}_IN`,
        serviceId: svcIn,
        dwellAfterArrivalMinutes: 45,
      },
    ],
  }));

  return {
    id: asBatchId(params.batchId),
    commands: [
      {
        id: asCommandId(`cmd-buy-${params.batchId}`),
        worldId: params.worldId,
        airlineId: PLAYER_AIRLINE_ID,
        expectedVersion: params.expectedVersion,
        command: {
          kind: 'BuyAircraft',
          ref: params.batchRef,
          typeId: asAircraftTypeId(params.aircraftTypeId),
          baseId: params.baseId,
        },
      },
      {
        id: asCommandId(`cmd-svcout-${params.batchId}`),
        worldId: params.worldId,
        airlineId: PLAYER_AIRLINE_ID,
        expectedVersion: params.expectedVersion,
        command: {
          kind: 'UpsertService',
          serviceId: svcOut,
          originId: params.baseId,
          destinationId: params.destId,
          fareCents: fare,
        },
      },
      {
        id: asCommandId(`cmd-svcin-${params.batchId}`),
        worldId: params.worldId,
        airlineId: PLAYER_AIRLINE_ID,
        expectedVersion: params.expectedVersion,
        command: {
          kind: 'UpsertService',
          serviceId: svcIn,
          originId: params.destId,
          destinationId: params.baseId,
          fareCents: fare,
        },
      },
      {
        id: asCommandId(`cmd-fl-${params.batchId}`),
        worldId: params.worldId,
        airlineId: PLAYER_AIRLINE_ID,
        expectedVersion: params.expectedVersion,
        command: {
          kind: 'UpsertFlightLine',
          flightLine: {
            id: flId,
            flightNumberPrefix: 'RT',
            legFlightNumbers: ['RT101', 'RT102'],
            baseId: params.baseId,
            stopAirportIds: [params.baseId, params.destId],
            aircraftTypeId: asAircraftTypeId(params.aircraftTypeId),
            timeReference: 'utc',
            departureMinute: depMin,
            legDwellMinutes: [45, 45],
            activeWeekdays: [0, 1, 2, 3, 4, 5, 6],
            legServiceIds: [svcOut, svcIn],
            throughDraftFares: [],
          },
        },
      },
      {
        id: asCommandId(`cmd-sched-${params.batchId}`),
        worldId: params.worldId,
        airlineId: PLAYER_AIRLINE_ID,
        expectedVersion: params.expectedVersion,
        command: {
          kind: 'SetAircraftSchedule',
          aircraft: { batchRef: params.batchRef },
          revision: {
            revisionId: asRevisionId(`REV_${params.flId}_1`),
            effectiveFromMinute: asSimMinute(0),
            rotations,
          },
        },
      },
    ],
  };
}

describe('RT-3 Authoritative Real-Time Server Clock, Actor-Isolated SSE & Coalesced Persistence (ADR 0015)', () => {
  it(
    'supports POST /clock (Pause, 1x, 4x, 16x, 32x), 100 ms accumulator batching, and all 5 durable SQL + ShadowVault checkpoint triggers across PGlite reboot',
    async () => {
      const mvpCatalog = loadCatalogFixture(resolveMvp100CatalogFixturePath());
      const sandbox = makeTempDir('airline-tycoon-rt3-clock-');
      const dataDir = path.join(sandbox, 'pgdata');

      const boot1 = await bootServerPersistence({
        config: { driver: 'pglite', pgliteDataDir: dataDir },
      });
      const app1 = buildServerApp({
        persistence: boot1.persistence,
        shadowVault: boot1.shadowVault,
        defaultCatalog: mvpCatalog,
        // Use a long periodic timer first so we can prove in-memory ticks are NOT thrashing SQL until Pause!
        realtimeCheckpointIntervalMs: 60_000,
      });

      const homeAirport =
        mvpCatalog.bundle.airports.find((a) => a.id === 'APT_WST') ?? mvpCatalog.bundle.airports[0];
      const destAirport =
        mvpCatalog.bundle.airports.find((a) => a.id === 'APT_PAC') ?? mvpCatalog.bundle.airports[1];
      if (!homeAirport || !destAirport) {
        throw new Error('Missing test airports in MVP-100 fixture');
      }

      let worldId!: WorldId;
      let simMinuteAtShutdown = 0;
      let versionAtShutdown = 0;

      try {
        // 1. Default POST /worlds creates a realtime world starting paused at 1x
        const createRes = await app1.inject({
          method: 'POST',
          url: '/api/v1/worlds',
          payload: {
            seed: 'rt3-clock-persistence-01',
            name: 'RT-3 Clock Carrier',
            airlineName: 'Chrono Air',
            homeAirportId: homeAirport.id,
            difficulty: 'easy',
            startingCashCents: '40000000000',
            autosaveEnabled: true,
          },
        });
        expect(createRes.statusCode).toBe(201);
        const created = WorldSummaryResponseSchema.parse(createRes.json());
        worldId = created.worldId;
        expect(created.settings.clockMode).toBe('realtime');
        expect(ClockStateSchema.parse(created.clock)).toEqual({
          paused: true,
          speed: 1,
          simMinute: 0,
          stateVersion: 0,
        });

        // Weekly POST /advance must reject cleanly on realtime worlds
        const badAdvance = await app1.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/advance`,
          payload: { expectedVersion: 0, idempotencyKey: 'rt3-disallow-weekly-adv' },
        });
        expect(badAdvance.statusCode).toBe(422);

        // 2. Trigger #2 (Player Command Mutation): executes immediately & flushes durable SQL + ShadowVault
        const shuttleBatch = buildDailyShuttleBatch({
          worldId,
          batchId: 'rt3-init-shuttle',
          expectedVersion: 0,
          baseId: homeAirport.id,
          destId: destAirport.id,
          aircraftTypeId: 'AC_TP_78',
          batchRef: 'shuttle-1',
          flId: 'FL_RT3_01',
          svcOutId: 'SVC_RT3_OUT',
          svcInId: 'SVC_RT3_IN',
        });
        const cmdRes = await app1.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/commands`,
          payload: {
            batch: shuttleBatch,
            idempotencyKey: 'idem-rt3-init-shuttle',
          },
        });
        expect(cmdRes.statusCode).toBe(202);
        const cmdReceipt = SubmitCommandBatchResponseSchema.parse(cmdRes.json());
        expect(cmdReceipt.status).toBe('APPLIED');
        expect(cmdReceipt.appliedImmediately).toBe(true);
        expect(cmdReceipt.stateVersion).toBe(1);
        expect(cmdReceipt.stagedTransitions).toEqual([]);
        const deliveredAcId = cmdReceipt.resolvedAircraftRefs?.['shuttle-1'];
        expect(deliveredAcId).toBeTruthy();

        // Duplicate idempotencyKey returns deduplicated receipt without re-charging cash
        const dupRes = await app1.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/commands`,
          payload: {
            batch: shuttleBatch,
            idempotencyKey: 'idem-rt3-init-shuttle',
          },
        });
        expect(dupRes.statusCode).toBe(202);
        expect(SubmitCommandBatchResponseSchema.parse(dupRes.json()).deduplicated).toBe(true);

        const sqlAfterMutation = await boot1.persistence.worlds.getWorld(worldId);
        expect(sqlAfterMutation?.currentVersion).toBe(1);
        const vaultAfterMutation = await boot1.shadowVault.readVerifiedWorldSnapshot(worldId);
        expect(vaultAfterMutation?.version).toBe(1);

        // Realtime plan-projection exposes committed own services & Flight Lines with immediate simMinute horizon
        const projRes = await app1.inject({
          method: 'GET',
          url: `/api/v1/worlds/${worldId}/plan-projection`,
        });
        expect(projRes.statusCode).toBe(200);
        const proj = PlanProjectionResponseSchema.parse(projRes.json());
        expect(proj.nextBoundaryMinute).toBe(0);
        expect(proj.pendingPlans).toEqual([]);
        expect((proj.plannedFlightLines ?? []).map((fl) => fl.id)).toEqual(['FL_RT3_01']);
        expect(proj.plannedServices.map((s) => s.id)).toEqual(['SVC_RT3_IN', 'SVC_RT3_OUT']);

        // 3. Step through 1x -> 4x -> 16x -> 32x while paused, then unpause at 32x
        for (const speed of [1, 4, 16, 32] as const) {
          const speedRes = await app1.inject({
            method: 'POST',
            url: `/api/v1/worlds/${worldId}/clock`,
            payload: { speed },
          });
          expect(speedRes.statusCode).toBe(200);
          const parsed = SetWorldClockResponseSchema.parse(speedRes.json());
          expect(parsed.paused).toBe(true);
          expect(parsed.speed).toBe(speed);
          expect(parsed.simMinute).toBe(0);
        }

        // Unpause at 32x (480 sim-min/s -> 9..10 5m ticks per 100 ms batch)
        const unpauseRes = await app1.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/clock`,
          payload: { paused: false, speed: 32 },
        });
        expect(unpauseRes.statusCode).toBe(200);
        expect(SetWorldClockResponseSchema.parse(unpauseRes.json()).paused).toBe(false);

        // Wait until in-memory state advances by >= 2 batches (< 10,080m so week close hasn't flushed yet)
        await waitForCondition(async () => {
          const live = WorldSummaryResponseSchema.parse(
            (await app1.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}` })).json(),
          );
          return live.stateVersion >= 3 && live.simMinute >= 90 && live.simMinute < 9_000;
        });

        // Verify coalescing: live GET /worlds/:id is ahead of durable SQL before Pause!
        const liveMidRun = WorldSummaryResponseSchema.parse(
          (await app1.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}` })).json(),
        );
        const sqlMidRun = await boot1.persistence.worlds.getWorld(worldId);
        expect(liveMidRun.stateVersion).toBeGreaterThan(sqlMidRun?.currentVersion ?? 0);
        // Verify batching efficiency: each version bump at 32x advances multiple 5m ticks (not 1 tick per version!)
        const avgSimMinPerBatch = liveMidRun.simMinute / Math.max(1, liveMidRun.stateVersion - 1);
        expect(avgSimMinPerBatch).toBeGreaterThanOrEqual(20);

        // 4. Trigger #1 (Transition to Paused): immediately flushes dirty state to SQL + ShadowVault!
        const pauseRes = await app1.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/clock`,
          payload: { paused: true },
        });
        expect(pauseRes.statusCode).toBe(200);
        const pausedClock = SetWorldClockResponseSchema.parse(pauseRes.json());
        expect(pausedClock.paused).toBe(true);
        expect(pausedClock.checkpointFlushed).toBe(true);

        const sqlOnPause = await boot1.persistence.worlds.getWorld(worldId);
        const vaultOnPause = await boot1.shadowVault.readVerifiedWorldSnapshot(worldId);
        expect(sqlOnPause?.currentVersion).toBe(pausedClock.stateVersion);
        expect(Number(sqlOnPause?.simMinute)).toBe(pausedClock.simMinute);
        expect(vaultOnPause?.version).toBe(pausedClock.stateVersion);

        // 5. Trigger #3 (Crossing 10,080m weekly accounting close): flushes SQL + ShadowVault + autosave slot
        await app1.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/clock`,
          payload: { paused: false, speed: 32 },
        });
        await waitForCondition(async () => {
          const s = await boot1.persistence.worlds.getWorld(worldId);
          if (Number(s?.simMinute ?? 0) < MINUTES_PER_WEEK) {
            return false;
          }
          const saves = ListSavesResponseSchema.parse(
            (await app1.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}/saves` })).json(),
          );
          return saves.saves.some((slot) => slot.slotKind === 'autosave');
        }, 25_000);

        // Let it tick a couple more 100ms batches past Week 1 so liveVersion > durableVersion again,
        // then test Trigger #5 (Manual Save & app.close() Shutdown flush)!
        await waitForCondition(async () => {
          const live = WorldSummaryResponseSchema.parse(
            (await app1.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}` })).json(),
          );
          const sql = await boot1.persistence.worlds.getWorld(worldId);
          return live.stateVersion > (sql?.currentVersion ?? 0);
        });

        const manualSaveRes = await app1.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/saves`,
          payload: { name: 'RT3 Mid-Stream Manual Save' },
        });
        expect(manualSaveRes.statusCode).toBe(201);

        // Wait for one more dirty tick batch, then call app1.close() WHILE STILL UNPAUSED
        // to prove Trigger #5 (Server Shutdown) pauses timers and flushes dirty state durably!
        await waitForCondition(async () => {
          const live = WorldSummaryResponseSchema.parse(
            (await app1.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}` })).json(),
          );
          const sql = await boot1.persistence.worlds.getWorld(worldId);
          simMinuteAtShutdown = live.simMinute;
          versionAtShutdown = live.stateVersion;
          return live.stateVersion > (sql?.currentVersion ?? 0);
        });
      } finally {
        await app1.close();
        await boot1.persistence.close();
      }

      // 6. Reboot PGlite from disk + verify Trigger #4 (periodic timer) & Load Save reset to paused: true
      const boot2 = await bootServerPersistence({
        config: { driver: 'pglite', pgliteDataDir: dataDir },
      });
      const app2 = buildServerApp({
        persistence: boot2.persistence,
        shadowVault: boot2.shadowVault,
        defaultCatalog: mvpCatalog,
        realtimeCheckpointIntervalMs: 180,
      });

      try {
        expect(boot2.recoveryNotice).toBeNull();
        const recoveredAfterShutdown = await recoverAuthoritativeWorldState({
          repo: boot2.persistence.worlds,
          worldId,
        });
        expect(recoveredAfterShutdown.world.currentVersion).toBeGreaterThanOrEqual(versionAtShutdown);
        expect(Number(recoveredAfterShutdown.world.simMinute)).toBeGreaterThanOrEqual(
          simMinuteAtShutdown,
        );

        // Newly loaded world after reboot starts paused: true, speed: 1
        const bootSummary = WorldSummaryResponseSchema.parse(
          (await app2.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}` })).json(),
        );
        expect(bootSummary.clock?.paused).toBe(true);
        expect(bootSummary.clock?.speed).toBe(1);

        // Trigger #4: Periodic active-playback flush (`realtimeCheckpointIntervalMs: 180`) flushes SQL while unpaused
        const prePeriodicSqlVer = bootSummary.stateVersion;
        await app2.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/clock`,
          payload: { paused: false, speed: 16 },
        });
        await waitForCondition(async () => {
          const sql = await boot2.persistence.worlds.getWorld(worldId);
          return (sql?.currentVersion ?? 0) > prePeriodicSqlVer;
        }, 10_000);

        // Load manual save while unpaused -> restores save state AND resets clock to paused: true, speed: 1!
        const listedSaves = ListSavesResponseSchema.parse(
          (await app2.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}/saves` })).json(),
        );
        const manualSlot = listedSaves.saves.find((s) => s.slotKind === 'manual');
        expect(manualSlot).toBeDefined();
        if (!manualSlot) {
          throw new Error('Expected manual save slot');
        }
        const loadRes = await app2.inject({
          method: 'POST',
          url: `/api/v1/saves/${manualSlot.saveId}/load`,
        });
        expect(loadRes.statusCode).toBe(200);
        const loadedSummary = WorldSummaryResponseSchema.parse(loadRes.json());
        expect(loadedSummary.stateVersion).toBe(manualSlot.stateVersion);
        expect(loadedSummary.clock).toEqual({
          paused: true,
          speed: 1,
          simMinute: manualSlot.simMinute,
          stateVersion: manualSlot.stateVersion,
        });
      } finally {
        await app2.close();
        await boot2.persistence.close();
      }
    },
    90_000,
  );

  it(
    'serializes concurrent player mutations against an unpaused 32x clock without losing ticks and stages PendingTailTransition cleanly when in_flight',
    async () => {
      const mvpCatalog = loadCatalogFixture(resolveMvp100CatalogFixturePath());
      const persistence = await createPersistence({
        driver: 'pglite',
        pgliteDataDir: 'memory://',
      });
      await persistence.migrate();
      const app = buildServerApp({
        persistence,
        defaultCatalog: mvpCatalog,
        realtimeCheckpointIntervalMs: 30_000,
      });

      const homeAirport =
        mvpCatalog.bundle.airports.find((a) => a.id === 'APT_WST') ?? mvpCatalog.bundle.airports[0];
      const destB =
        mvpCatalog.bundle.airports.find((a) => a.id === 'APT_PAC') ?? mvpCatalog.bundle.airports[1];
      const destC =
        mvpCatalog.bundle.airports.find(
          (a) =>
            a.id !== homeAirport?.id &&
            a.id !== destB?.id &&
            a.runwayCount > 0 &&
            a.longestRunwayMeters >= 2_500,
        ) ?? mvpCatalog.bundle.airports[2];
      if (!homeAirport || !destB || !destC) {
        throw new Error('Missing airports in MVP-100 fixture');
      }

      try {
        const createRes = await app.inject({
          method: 'POST',
          url: '/api/v1/worlds',
          payload: {
            seed: 'rt3-concurrent-mutation-02',
            name: 'RT-3 Concurrent Airline',
            homeAirportId: homeAirport.id,
            difficulty: 'easy',
            startingCashCents: '60000000000',
            autosaveEnabled: false,
          },
        });
        const world = WorldSummaryResponseSchema.parse(createRes.json());
        const worldId = world.worldId;

        // Start 32x ticking BEFORE submitting commands!
        await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/clock`,
          payload: { paused: false, speed: 32 },
        });

        await waitForCondition(async () => {
          const s = WorldSummaryResponseSchema.parse(
            (await app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}` })).json(),
          );
          return s.simMinute >= 45;
        });

        // Submit BuyAircraft + daily shuttle WHILE 32x is actively ticking (using stale expectedVersion: 0
        // from initial world load to verify non-blocking editor rebasing & strict FIFO serialization!)
        const preMutationSummary = WorldSummaryResponseSchema.parse(
          (await app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}` })).json(),
        );
        const shuttleBatch = buildDailyShuttleBatch({
          worldId,
          batchId: 'rt3-live-buy-and-fly',
          expectedVersion: 0,
          baseId: homeAirport.id,
          destId: destB.id,
          aircraftTypeId: 'AC_NB_180',
          batchRef: 'live-jet-1',
          flId: 'FL_LIVE_1',
          svcOutId: 'SVC_LIVE_1_OUT',
          svcInId: 'SVC_LIVE_1_IN',
          departureMinuteOfDay: 120,
        });
        const liveCmdRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/commands`,
          payload: { batch: shuttleBatch },
        });
        expect(liveCmdRes.statusCode, liveCmdRes.body).toBe(202);
        const liveReceipt = SubmitCommandBatchResponseSchema.parse(liveCmdRes.json());
        expect(liveReceipt.status).toBe('APPLIED');
        expect(liveReceipt.appliedImmediately).toBe(true);
        expect(liveReceipt.simMinute).toBeGreaterThanOrEqual(preMutationSummary.simMinute);
        expect(liveReceipt.stateVersion).toBeGreaterThan(preMutationSummary.stateVersion);
        const tailId = liveReceipt.resolvedAircraftRefs?.['live-jet-1'] as AircraftId;
        expect(tailId).toBeTruthy();

        // Wait until the new tail actually departs and becomes `in_flight` while 32x keeps ticking!
        let airborneSimMinute = 0;
        let airborneVersion = 0;
        await waitForCondition(async () => {
          const fleet = GetFleetResponseSchema.parse(
            (await app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}/fleet` })).json(),
          );
          const ac = fleet.fleet.find((a) => a.id === tailId);
          if (ac?.operationalState === 'in_flight') {
            airborneSimMinute = fleet.nextBoundaryMinute;
            airborneVersion = fleet.stateVersion;
            return true;
          }
          return false;
        }, 20_000);

        // Submit a reassignment to a new corridor (homeAirport <-> destC) while the tail is `in_flight`!
        const svc2Out = asServiceId('SVC_LIVE_2_OUT');
        const svc2In = asServiceId('SVC_LIVE_2_IN');
        const fl2Id = asFlightLineId('FL_LIVE_2');
        const reassignBatch: CommandBatch = {
          id: asBatchId('rt3-in-flight-reassign'),
          commands: [
            {
              id: asCommandId('cmd-rt3-svc2-out'),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: airborneVersion,
              command: {
                kind: 'UpsertService',
                serviceId: svc2Out,
                originId: homeAirport.id,
                destinationId: destC.id,
                fareCents: 25_000,
              },
            },
            {
              id: asCommandId('cmd-rt3-svc2-in'),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: airborneVersion,
              command: {
                kind: 'UpsertService',
                serviceId: svc2In,
                originId: destC.id,
                destinationId: homeAirport.id,
                fareCents: 25_000,
              },
            },
            {
              id: asCommandId('cmd-rt3-fl2'),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: airborneVersion,
              command: {
                kind: 'UpsertFlightLine',
                flightLine: {
                  id: fl2Id,
                  flightNumberPrefix: 'RT',
                  legFlightNumbers: ['RT201', 'RT202'],
                  baseId: homeAirport.id,
                  stopAirportIds: [homeAirport.id, destC.id],
                  aircraftTypeId: asAircraftTypeId('AC_NB_180'),
                  timeReference: 'utc',
                  departureMinute: 480,
                  legDwellMinutes: [50, 50],
                  activeWeekdays: [0, 1, 2, 3, 4, 5, 6],
                  legServiceIds: [svc2Out, svc2In],
                  throughDraftFares: [],
                },
              },
            },
            {
              id: asCommandId('cmd-rt3-sched-airborne'),
              worldId,
              airlineId: PLAYER_AIRLINE_ID,
              expectedVersion: airborneVersion,
              command: {
                kind: 'SetAircraftSchedule',
                aircraft: { aircraftId: tailId },
                revision: {
                  revisionId: asRevisionId('REV_LIVE_2'),
                  effectiveFromMinute: asSimMinute(airborneSimMinute),
                  rotations: [0, 1, 2, 3, 4, 5, 6].map((d) => ({
                    rotationId: asRotationId(`ROT_LIVE2_D${String(d)}`),
                    aircraft: { aircraftId: tailId },
                    departureMinuteOfWeek: d * 1_440 + 480,
                    legs: [
                      {
                        legId: `L2_${String(d)}_OUT`,
                        serviceId: svc2Out,
                        dwellAfterArrivalMinutes: 50,
                      },
                      {
                        legId: `L2_${String(d)}_IN`,
                        serviceId: svc2In,
                        dwellAfterArrivalMinutes: 50,
                      },
                    ],
                  })),
                },
              },
            },
          ],
        };

        const reassignRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/commands`,
          payload: { batch: reassignBatch },
        });
        expect(reassignRes.statusCode, reassignRes.body).toBe(202);
        const reassignReceipt = SubmitCommandBatchResponseSchema.parse(reassignRes.json());
        expect(reassignReceipt.status).toBe('APPLIED');
        expect(reassignReceipt.simMinute).toBeGreaterThanOrEqual(airborneSimMinute);

        // If the tail was still non-idle at execution instant, it staged `base_touchdown` transition;
        // verify either staged transition is armed and then completes upon base return, or already landed & applied!
        if ((reassignReceipt.stagedTransitions?.length ?? 0) > 0) {
          expect(reassignReceipt.stagedTransitionCommandIds).toContain('cmd-rt3-sched-airborne');
          expect(reassignReceipt.immediatelyAppliedCommandIds).toContain('cmd-rt3-svc2-out');
          expect(reassignReceipt.stagedTransitions?.[0]?.aircraftId).toBe(tailId);
          expect(reassignReceipt.stagedTransitions?.[0]?.transition.trigger).toBe('base_touchdown');

          // Route pair for the pending transition corridor should project `hasOwnQueued: true` while awaiting touchdown
          const pairsWhilePending = ListRoutePairsResponseSchema.parse(
            (await app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}/route-pairs` })).json(),
          );
          const pendingPairKey = buildGeographicPairKey(homeAirport.id, destC.id);
          const pendingPair = pairsWhilePending.pairs.find((p) => p.pairKey === pendingPairKey);
          expect(pendingPair?.hasOwnQueued).toBe(true);
        }

        // Wait until the tail returns to base, executes the transition, and activates REV_LIVE_2!
        await waitForCondition(async () => {
          const fleet = GetFleetResponseSchema.parse(
            (await app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}/fleet` })).json(),
          );
          const ac = fleet.fleet.find((a) => a.id === tailId);
          return (
            ac?.pendingTransition === null &&
            ac.activeRevision?.rotations.some((r) =>
              r.legs.some((l) => l.serviceId === svc2Out),
            ) === true
          );
        }, 20_000);

        await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/clock`,
          payload: { paused: true },
        });
      } finally {
        await app.close();
        await persistence.close();
      }
    },
    60_000,
  );

  it(
    'streams actor-isolated SSE snapshots/ticks/mutations on GET /worlds/:id/stream, enforces marketIntelPolicy, and cleans up subscribers on disconnect',
    async () => {
      const mvpCatalog = loadCatalogFixture(resolveMvp100CatalogFixturePath());
      let allowRivalTraffic = true;
      const persistence = await createPersistence({
        driver: 'pglite',
        pgliteDataDir: 'memory://',
      });
      await persistence.migrate();
      const app = buildServerApp({
        persistence,
        defaultCatalog: mvpCatalog,
        marketIntelPolicy: () => ({ rivalHistoricalRouteTraffic: allowRivalTraffic }),
      });
      const worldService = getServerWorldService(app);
      if (!worldService) {
        throw new Error('Expected WorldService on server app');
      }

      const homeAirport =
        mvpCatalog.bundle.airports.find((a) => a.id === 'APT_WST') ?? mvpCatalog.bundle.airports[0];
      const destAirport =
        mvpCatalog.bundle.airports.find((a) => a.id === 'APT_PAC') ?? mvpCatalog.bundle.airports[1];
      if (!homeAirport || !destAirport) {
        throw new Error('Missing airports in MVP-100 fixture');
      }

      const baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });

      try {
        const createRes = await app.inject({
          method: 'POST',
          url: '/api/v1/worlds',
          payload: {
            seed: 'rt3-sse-isolation-03',
            name: 'RT-3 SSE World',
            homeAirportId: homeAirport.id,
            difficulty: 'normal',
            startingCashCents: '50000000000',
            autosaveEnabled: false,
          },
        });
        const world = WorldSummaryResponseSchema.parse(createRes.json());
        const worldId = world.worldId;

        // Open real HTTP SSE stream
        const abortController = new AbortController();
        const receivedEvents: RealtimeStreamEvent[] = [];
        let sseBuffer = '';

        const sseResp = await fetch(`${baseUrl}/api/v1/worlds/${worldId}/stream`, {
          signal: abortController.signal,
          headers: { Accept: 'text/event-stream' },
        });
        expect(sseResp.status).toBe(200);
        expect(sseResp.headers.get('content-type')).toContain('text/event-stream');
        if (!sseResp.body) {
          throw new Error('Expected ReadableStream body on SSE response');
        }

        const reader = sseResp.body.getReader();
        const decoder = new TextDecoder();
        const pumpPromise = (async () => {
          try {
            for (;;) {
              const { value, done } = await reader.read();
              if (done) break;
              sseBuffer += decoder.decode(value, { stream: true });
              let boundaryIdx = sseBuffer.indexOf('\n\n');
              while (boundaryIdx >= 0) {
                const rawBlock = sseBuffer.slice(0, boundaryIdx);
                sseBuffer = sseBuffer.slice(boundaryIdx + 2);
                const lines = rawBlock.split('\n');
                let dataLine = '';
                for (const line of lines) {
                  if (line.startsWith('data: ')) {
                    dataLine += line.slice(6);
                  }
                }
                if (dataLine.length > 0) {
                  const parsed = RealtimeStreamEventSchema.parse(JSON.parse(dataLine));
                  receivedEvents.push(parsed);
                }
                boundaryIdx = sseBuffer.indexOf('\n\n');
              }
            }
          } catch {
            // Expected AbortError on client disconnect
          }
        })();

        // 1. Wait for initial `snapshot` frame
        await waitForCondition(() => receivedEvents.some((e) => e.kind === 'snapshot'));
        expect(worldService.getActiveStreamSubscriberCount(worldId)).toBe(1);
        const initialSnap = RealtimeStreamSnapshotEventSchema.parse(
          receivedEvents.find((e) => e.kind === 'snapshot'),
        );
        expect(initialSnap.worldId).toBe(worldId);
        expect(initialSnap.paused).toBe(true);
        expect(initialSnap.speed).toBe(1);

        // 2. Submit player flight line -> emits `mutation` frame
        const shuttleBatch = buildDailyShuttleBatch({
          worldId,
          batchId: 'rt3-sse-shuttle',
          expectedVersion: 0,
          baseId: homeAirport.id,
          destId: destAirport.id,
          aircraftTypeId: 'AC_TP_78',
          batchRef: 'sse-jet',
          flId: 'FL_SSE_1',
          svcOutId: 'SVC_SSE_OUT',
          svcInId: 'SVC_SSE_IN',
          departureMinuteOfDay: 180,
        });
        const shuttleCmdRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/commands`,
          payload: { batch: shuttleBatch },
        });
        expect(shuttleCmdRes.statusCode, shuttleCmdRes.body).toBe(202);
        await waitForCondition(() => receivedEvents.some((e) => e.kind === 'mutation'));

        // 3. Unpause at 32x so both player and AI rival flights depart & land across SSE `tick` frames!
        await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/clock`,
          payload: { paused: false, speed: 32 },
        });

        await waitForCondition(() => {
          const tickEvents = receivedEvents.filter(
            (e): e is Extract<RealtimeStreamEvent, { kind: 'tick' }> => e.kind === 'tick',
          );
          const sawOwnAirborne = tickEvents.some((t) =>
            (t.activeFlights ?? t.departedFlights).some((f) => f.relationship === 'own'),
          );
          const sawRivalAirborne = tickEvents.some((t) =>
            (t.activeFlights ?? t.departedFlights).some((f) => f.relationship === 'rival'),
          );
          const sawRivalLandedWithTraffic = tickEvents.some((t) =>
            t.landedFlights.some(
              (f) => f.relationship === 'rival' && typeof f.boardedPassengers === 'number',
            ),
          );
          return sawOwnAirborne && sawRivalAirborne && sawRivalLandedWithTraffic;
        }, 25_000);

        // Flip marketIntelPolicy to false while streaming and wait for a subsequent rival landing -> boardedPassengers must be omitted!
        allowRivalTraffic = false;
        const countBeforeFlip = receivedEvents.length;
        await waitForCondition(() => {
          const postFlipTicks = receivedEvents
            .slice(countBeforeFlip)
            .filter(
              (e): e is Extract<RealtimeStreamEvent, { kind: 'tick' }> => e.kind === 'tick',
            );
          return postFlipTicks.some((t) =>
            t.landedFlights.some((f) => f.relationship === 'rival'),
          );
        }, 20_000);

        await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/clock`,
          payload: { paused: true },
        });

        // Verify strict actor isolation across EVERY received SSE frame (both full snapshot/mutation & delta tick frames)!
        for (const ev of receivedEvents) {
          const tailsToCheck = [
            ...('tailStates' in ev && ev.tailStates ? ev.tailStates : []),
            ...('tailStatesChanged' in ev ? ev.tailStatesChanged : []),
          ];
          if (tailsToCheck.length > 0) {
            for (const ts of tailsToCheck) {
              // Player only bought 1 tail; rival tails & rival pendingTransitions are never exposed
              expect(ts.aircraftId).not.toEqual('');
            }
            expect(tailsToCheck.length).toBeLessThanOrEqual(1);
          }
          const flightsToCheck = [
            ...('activeFlights' in ev && ev.activeFlights ? ev.activeFlights : []),
            ...('departedFlights' in ev ? ev.departedFlights : []),
          ];
          for (const flt of flightsToCheck) {
            const raw = flt as unknown as Record<string, unknown>;
            expect('reservedSeats' in raw).toBe(false);
            expect('legRevenueCents' in raw).toBe(false);
            expect('legOperatingCostCents' in raw).toBe(false);
            if (flt.relationship === 'own') {
              expect(flt.aircraftId).toBeTruthy();
              expect(typeof flt.isFerry).toBe('boolean');
              expect(typeof flt.boardedPassengers).toBe('number');
            } else {
              expect(flt.aircraftId).toBeUndefined();
              expect(flt.isFerry).toBeUndefined();
              // Forward/in-flight non-own loads must ALWAYS be redacted (DOT T-100 rule)
              expect(flt.boardedPassengers).toBeUndefined();
              expect(flt.loadFactorBps).toBeUndefined();
            }
          }
        }

        const postFlipTicks = receivedEvents
          .slice(countBeforeFlip)
          .filter(
            (e): e is Extract<RealtimeStreamEvent, { kind: 'tick' }> => e.kind === 'tick',
          );
        for (const tick of postFlipTicks) {
          for (const landed of tick.landedFlights) {
            if (landed.relationship !== 'own') {
              expect(landed.aircraftId).toBeUndefined();
              expect(landed.isFerry).toBeUndefined();
              expect(landed.boardedPassengers).toBeUndefined();
              expect(landed.loadFactorBps).toBeUndefined();
            }
          }
        }

        // 4. Disconnect SSE client -> verify listener teardown drops subscriber count to 0
        abortController.abort();
        await pumpPromise;
        await waitForCondition(() => worldService.getActiveStreamSubscriberCount(worldId) === 0);
      } finally {
        await app.close();
        await persistence.close();
      }
    },
    60_000,
  );

  it(
    'serves rolling 7-day traffic, market share, and actor-isolated own financials at mid-week simMinutes across /worlds/:id, /routes, /route-pairs/:a/:b, /reports, /overview, and /finance',
    async () => {
      const mvpCatalog = loadCatalogFixture(resolveMvp100CatalogFixturePath());
      let allowRivalTraffic = true;
      const persistence = await createPersistence({
        driver: 'pglite',
        pgliteDataDir: 'memory://',
      });
      await persistence.migrate();
      const app = buildServerApp({
        persistence,
        defaultCatalog: mvpCatalog,
        marketIntelPolicy: () => ({ rivalHistoricalRouteTraffic: allowRivalTraffic }),
      });

      const homeAirport =
        mvpCatalog.bundle.airports.find((a) => a.id === 'APT_WST') ?? mvpCatalog.bundle.airports[0];
      const destAirport =
        mvpCatalog.bundle.airports.find((a) => a.id === 'APT_PAC') ?? mvpCatalog.bundle.airports[1];
      if (!homeAirport || !destAirport) {
        throw new Error('Missing airports in MVP-100 fixture');
      }

      try {
        const createRes = await app.inject({
          method: 'POST',
          url: '/api/v1/worlds',
          payload: {
            seed: 'rt3-rolling-7d-midweek-04',
            name: 'RT-3 Rolling 7d World',
            homeAirportId: homeAirport.id,
            difficulty: 'normal',
            startingCashCents: '50000000000',
            autosaveEnabled: false,
          },
        });
        const world = WorldSummaryResponseSchema.parse(createRes.json());
        const worldId = world.worldId;

        const shuttleBatch = buildDailyShuttleBatch({
          worldId,
          batchId: 'rt3-7d-shuttle',
          expectedVersion: 0,
          baseId: homeAirport.id,
          destId: destAirport.id,
          aircraftTypeId: 'AC_TP_78',
          batchRef: '7d-jet',
          flId: 'FL_7D_1',
          svcOutId: 'SVC_7D_OUT',
          svcInId: 'SVC_7D_IN',
          departureMinuteOfDay: 420,
          fareCents: 18_500,
        });
        const shuttleCmdRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/commands`,
          payload: { batch: shuttleBatch },
        });
        expect(shuttleCmdRes.statusCode, shuttleCmdRes.body).toBe(202);

        // Advance to mid-Week 0 (~simMinute 3,000..6,000, strictly < 10,080 so zero weekly_reports exist yet!)
        await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/clock`,
          payload: { paused: false, speed: 32 },
        });
        await waitForCondition(async () => {
          const s = WorldSummaryResponseSchema.parse(
            (await app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}` })).json(),
          );
          return s.simMinute >= 3_600 && (s.rolling7d?.commercialDepartures ?? 0) >= 2;
        }, 20_000);

        const pausedClock = SetWorldClockResponseSchema.parse(
          (
            await app.inject({
              method: 'POST',
              url: `/api/v1/worlds/${worldId}/clock`,
              payload: { paused: true },
            })
          ).json(),
        );
        expect(pausedClock.simMinute).toBeLessThan(MINUTES_PER_WEEK);

        // 1. GET /worlds/:id exposes live rolling7d figures mid-Week 0
        const summary = WorldSummaryResponseSchema.parse(
          (await app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}` })).json(),
        );
        expect(summary.rolling7d).toBeDefined();
        if (!summary.rolling7d) {
          throw new Error('Expected rolling7d on realtime WorldSummaryResponse');
        }
        expect(summary.rolling7d.commercialDepartures).toBeGreaterThanOrEqual(2);
        expect(BigInt(summary.rolling7d.offeredSeats)).toBeGreaterThan(0n);
        expect(BigInt(summary.rolling7d.legOperatingCostCents)).toBeGreaterThan(0n);

        // 2. GET /routes?scope=all exposes own rolling 7d traffic + own financials, and redacts rival financials
        const routesAll = ListRoutesResponseSchema.parse(
          (
            await app.inject({
              method: 'GET',
              url: `/api/v1/worlds/${worldId}/routes?scope=all&page=1&pageSize=200`,
            })
          ).json(),
        );
        const ownSvc = routesAll.services.find((s) => s.id === 'SVC_7D_OUT');
        expect(ownSvc?.lastWeekTraffic?.departures).toBeGreaterThanOrEqual(1);
        expect(ownSvc?.ownLastWeekFinancials).not.toBeNull();
        const rivalServicesWithTraffic = routesAll.services.filter(
          (s) => s.relationship === 'rival' && s.lastWeekTraffic !== null,
        );
        expect(rivalServicesWithTraffic.length).toBeGreaterThan(0);
        for (const rs of routesAll.services.filter((s) => s.relationship !== 'own')) {
          expect(rs.ownLastWeekFinancials).toBeNull();
        }

        // 3. GET /route-pairs/:a/:b exposes rolling 7d corridor metrics & OD market share mid-Week 0
        const pairDetail = RoutePairDetailResponseSchema.parse(
          (
            await app.inject({
              method: 'GET',
              url: `/api/v1/worlds/${worldId}/route-pairs/${homeAirport.id}/${destAirport.id}`,
            })
          ).json(),
        );
        expect(pairDetail.marketShare.latestWeekIndex).toBe(0);
        expect(pairDetail.corridorSummary?.both.ownSummary.lastWeekOfferedSeats).not.toBeNull();
        expect(pairDetail.corridorSummary?.both.ownSummary.lastWeekOperatingCostCents).not.toBeNull();

        // 4. GET /reports, GET /overview, and GET /finance all match rolling 7d figures with rival redaction
        const reports = GetReportsResponseSchema.parse(
          (await app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}/reports` })).json(),
        );
        const overview = GetWorldOverviewResponseSchema.parse(
          (await app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}/overview` })).json(),
        );
        const finance = GetWorldFinanceResponseSchema.parse(
          (await app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}/finance` })).json(),
        );
        expect(reports.weeklyReports).toHaveLength(0); // Week 1 hasn't closed yet!
        expect(overview.rolling7d).toEqual(summary.rolling7d);
        expect(finance.rolling7d).toEqual(summary.rolling7d);
        expect(overview.rolling7dServiceTraffic.length).toBeGreaterThanOrEqual(2);
        expect(overview.rivalRolling7d.some((r) => r.departures > 0)).toBe(true);

        // Disable rival historical traffic via marketIntelPolicy -> rival rolling7d traffic is gated!
        allowRivalTraffic = false;
        const gatedOverview = GetWorldOverviewResponseSchema.parse(
          (await app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}/overview` })).json(),
        );
        for (const r of gatedOverview.rivalRolling7d) {
          expect(r.departures).toBe(0);
          expect(r.offeredSeats).toBeNull();
          expect(r.boardedPassengers).toBeNull();
          expect(r.serviceTraffic).toBeUndefined();
        }
      } finally {
        await app.close();
        await persistence.close();
      }
    },
    60_000,
  );

  it(
    'preserves 100% legacy clockMode: weekly pending_plans queue, POST /advance, and clock/stream 422 guards alongside realtime worlds',
    async () => {
      const mvpCatalog = loadCatalogFixture(resolveMvp100CatalogFixturePath());
      const persistence = await createPersistence({
        driver: 'pglite',
        pgliteDataDir: 'memory://',
      });
      await persistence.migrate();
      const app = buildServerApp({
        persistence,
        defaultCatalog: mvpCatalog,
      });

      const homeAirport =
        mvpCatalog.bundle.airports.find((a) => a.id === 'APT_WST') ?? mvpCatalog.bundle.airports[0];
      const destAirport =
        mvpCatalog.bundle.airports.find((a) => a.id === 'APT_PAC') ?? mvpCatalog.bundle.airports[1];
      if (!homeAirport || !destAirport) {
        throw new Error('Missing airports in MVP-100 fixture');
      }

      try {
        const weeklyCreateRes = await app.inject({
          method: 'POST',
          url: '/api/v1/worlds',
          payload: {
            seed: 'rt3-legacy-weekly-parity-05',
            name: 'Legacy Weekly World',
            homeAirportId: homeAirport.id,
            difficulty: 'easy',
            startingCashCents: '40000000000',
            autosaveEnabled: false,
            clockMode: 'weekly',
          },
        });
        expect(weeklyCreateRes.statusCode).toBe(201);
        const weeklyWorld = WorldSummaryResponseSchema.parse(weeklyCreateRes.json());
        expect(weeklyWorld.settings.clockMode).toBe('weekly');
        expect(weeklyWorld.clock).toBeUndefined();

        // Realtime clock and stream endpoints reject cleanly on weekly worlds
        const badClock = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${weeklyWorld.worldId}/clock`,
          payload: { paused: false, speed: 4 },
        });
        expect(badClock.statusCode).toBe(422);

        const badStream = await app.inject({
          method: 'GET',
          url: `/api/v1/worlds/${weeklyWorld.worldId}/stream`,
        });
        expect(badStream.statusCode).toBe(422);

        // POST /commands enqueues PENDING plan (does not mutate stateVersion immediately)
        const pendingBatch = buildDailyShuttleBatch({
          worldId: weeklyWorld.worldId,
          batchId: 'weekly-pending-shuttle',
          expectedVersion: 0,
          baseId: homeAirport.id,
          destId: destAirport.id,
          aircraftTypeId: 'AC_TP_78',
          batchRef: 'weekly-jet',
          flId: 'FL_WK_1',
          svcOutId: 'SVC_WK_OUT',
          svcInId: 'SVC_WK_IN',
        });
        const subRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${weeklyWorld.worldId}/commands`,
          payload: { batch: pendingBatch, expectedQueueRevision: 0 },
        });
        expect(subRes.statusCode).toBe(202);
        const subReceipt = SubmitCommandBatchResponseSchema.parse(subRes.json());
        expect(subReceipt.status).toBe('PENDING');
        expect(subReceipt.stateVersion).toBe(0);

        const planProj = PlanProjectionResponseSchema.parse(
          (
            await app.inject({
              method: 'GET',
              url: `/api/v1/worlds/${weeklyWorld.worldId}/plan-projection`,
            })
          ).json(),
        );
        expect(planProj.pendingPlans).toHaveLength(1);
        expect(planProj.plannedFleet).toHaveLength(1);

        // POST /advance commits Week 1 (version 0 -> 1, simMinute 10,080)
        const advRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${weeklyWorld.worldId}/advance`,
          payload: { expectedVersion: 0, idempotencyKey: 'rt3-weekly-adv-1' },
        });
        expect(advRes.statusCode).toBe(202);
        const advJob = AdvanceWorldResponseSchema.parse(advRes.json());
        await waitForCondition(async () => {
          const job = GetJobResponseSchema.parse(
            (
              await app.inject({
                method: 'GET',
                url: `/api/v1/worlds/${weeklyWorld.worldId}/jobs/${advJob.jobId}`,
              })
            ).json(),
          );
          return job.status === 'SUCCEEDED';
        }, 20_000);

        const afterAdv = WorldSummaryResponseSchema.parse(
          (await app.inject({ method: 'GET', url: `/api/v1/worlds/${weeklyWorld.worldId}` })).json(),
        );
        expect(afterAdv.stateVersion).toBe(1);
        expect(afterAdv.simMinute).toBe(MINUTES_PER_WEEK);
        expect(afterAdv.player.fleetCount).toBe(1);
      } finally {
        await app.close();
        await persistence.close();
      }
    },
    45_000,
  );

  it(
    'RT-4b: exposes scheduledWeeklySeatsByCabin, settled per-cabin traffic, and own-only ownRevenueCentsByCabin across GET /routes and GET /route-pairs/:a/:b',
    async () => {
      const mvpCatalog = loadCatalogFixture(resolveMvp100CatalogFixturePath());
      const boot = await bootServerPersistence({
        config: {
          driver: 'pglite',
          pgliteDataDir: makeTempDir('airline-tycoon-rt4b-projections-'),
        },
      });
      const app = buildServerApp({
        persistence: boot.persistence,
        shadowVault: boot.shadowVault,
        defaultCatalog: mvpCatalog,
      });
      try {
        const homeAirport =
          mvpCatalog.bundle.airports.find((a) => a.id === 'APT_WST') ?? mvpCatalog.bundle.airports[0];
        const destAirport =
          mvpCatalog.bundle.airports.find((a) => a.id === 'APT_PAC') ?? mvpCatalog.bundle.airports[1];
        if (!homeAirport || !destAirport) {
          throw new Error('Missing test airports in MVP-100 fixture');
        }

        const createRes = await app.inject({
          method: 'POST',
          url: '/api/v1/worlds',
          payload: {
            seed: 'rt4b-cabin-projections-seed',
            name: 'RT-4b Cabin Projections World',
            airlineName: 'Cabin Ops Air',
            homeAirportId: homeAirport.id,
            difficulty: 'easy',
            startingCashCents: '50000000000',
            clockMode: 'realtime',
          },
        });
        expect(createRes.statusCode, createRes.body).toBe(201);
        const created = WorldSummaryResponseSchema.parse(createRes.json());
        const worldId = created.worldId;

        // Buy an aircraft and set up a daily shuttle with full 4-cabin fares
        const batch = buildDailyShuttleBatch({
          worldId,
          batchId: 'rt4b-shuttle-batch',
          expectedVersion: 0,
          baseId: homeAirport.id,
          destId: destAirport.id,
          aircraftTypeId: 'AC_TP_78',
          batchRef: 'rt4b-tp',
          flId: 'FL_RT4B_1',
          svcOutId: 'SVC_RT4B_OUT',
          svcInId: 'SVC_RT4B_IN',
          departureMinuteOfDay: 120,
        });
        const cmdRes = await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/commands`,
          payload: { batch },
        });
        expect(cmdRes.statusCode, cmdRes.body).toBe(202);

        // Verify scheduledWeeklySeatsByCabin is already populated even before first flight lands
        const routesBefore = ListRoutesResponseSchema.parse(
          (await app.inject({ method: 'GET', url: `/api/v1/worlds/${worldId}/routes?scope=own` })).json(),
        );
        const ownOutBefore = routesBefore.services.find((s) => s.id === 'SVC_RT4B_OUT');
        expect(ownOutBefore?.weeklySeatCapacity).toBeGreaterThan(0);
        expect(ownOutBefore?.scheduledWeeklySeatsByCabin?.economy).toBe(
          ownOutBefore?.weeklySeatCapacity,
        );

        // Run at 32x until both player and at least one rival settle commercial flights
        await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/clock`,
          payload: { paused: false, speed: 32 },
        });
        await waitForCondition(async () => {
          const allRoutes = ListRoutesResponseSchema.parse(
            (
              await app.inject({
                method: 'GET',
                url: `/api/v1/worlds/${worldId}/routes?scope=all&pageSize=200`,
              })
            ).json(),
          );
          const ownSettled = allRoutes.services.some(
            (s) => s.id === 'SVC_RT4B_OUT' && s.lastWeekTraffic !== null && s.lastWeekTraffic !== undefined,
          );
          const rivalSettled = allRoutes.services.some(
            (s) =>
              s.relationship === 'rival' &&
              s.lastWeekTraffic !== null &&
              s.lastWeekTraffic !== undefined,
          );
          return ownSettled && rivalSettled;
        }, 25_000);

        await app.inject({
          method: 'POST',
          url: `/api/v1/worlds/${worldId}/clock`,
          payload: { paused: true },
        });

        // 1. Check GET /routes?scope=all: own service has per-cabin offered/boarded + ownRevenueCentsByCabin;
        //    rival service has public per-cabin seats/traffic, while ownLastWeekFinancials is strictly null!
        const allRoutesAfter = ListRoutesResponseSchema.parse(
          (
            await app.inject({
              method: 'GET',
              url: `/api/v1/worlds/${worldId}/routes?scope=all&pageSize=200`,
            })
          ).json(),
        );
        const ownOutAfter = allRoutesAfter.services.find((s) => s.id === 'SVC_RT4B_OUT');
        expect(ownOutAfter?.lastWeekTraffic?.offeredSeatsByCabin?.economy).toBeDefined();
        expect(
          BigInt(ownOutAfter?.lastWeekTraffic?.offeredSeatsByCabin?.economy ?? '0'),
        ).toBeGreaterThan(0n);
        expect(ownOutAfter?.ownLastWeekFinancials?.ownRevenueCentsByCabin?.economy).toBeDefined();
        expect(
          BigInt(ownOutAfter?.ownLastWeekFinancials?.ownRevenueCentsByCabin?.economy ?? '0'),
        ).toBeGreaterThan(0n);

        const settledRival = allRoutesAfter.services.find(
          (s) => s.relationship === 'rival' && s.lastWeekTraffic != null,
        );
        expect(settledRival).toBeDefined();
        expect(settledRival?.lastWeekTraffic?.offeredSeatsByCabin?.economy).toBeDefined();
        expect(settledRival?.ownLastWeekFinancials).toBeNull();

        // 2. Check GET /route-pairs/:a/:b exposes scheduledWeeklySeatsByCabin + per-cabin traffic + ownRevenueCentsByCabin
        const pairRes = await app.inject({
          method: 'GET',
          url: `/api/v1/worlds/${worldId}/route-pairs/${homeAirport.id}/${destAirport.id}`,
        });
        expect(pairRes.statusCode, pairRes.body).toBe(200);
        const pairJson = RoutePairDetailResponseSchema.parse(pairRes.json());
        const pairOwnOut = pairJson.services.find((s) => s.serviceId === 'SVC_RT4B_OUT');
        expect(pairOwnOut?.scheduledWeeklySeatsByCabin?.economy).toBeGreaterThan(0);
        expect(BigInt(pairOwnOut?.lastWeekTraffic?.offeredSeatsByCabin?.economy ?? '0')).toBeGreaterThan(0n);
        expect(BigInt(pairOwnOut?.ownLastWeekFinancials?.ownRevenueCentsByCabin?.economy ?? '0')).toBeGreaterThan(0n);
        for (const rivalSvc of pairJson.services.filter((s) => s.relationship !== 'own')) {
          expect(rivalSvc.ownLastWeekFinancials).toBeNull();
        }
      } finally {
        await app.close();
        await boot.persistence.close();
      }
    },
    45_000,
  );
});
