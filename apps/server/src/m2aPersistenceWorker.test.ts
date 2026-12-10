import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MINUTES_PER_WEEK,
  asAircraftTypeId,
  asAirlineId,
  asAirportId,
  asBatchId,
  asCommandId,
  asEventId,
  asJobId,
  asRevisionId,
  asRotationId,
  asServiceId,
  asSimMinute,
  asThroughServiceId,
  asWorldId,
  type CommandBatch,
  type CommandEnvelope,
  type WorldId,
} from '@airline-tycoon/shared';
import { createWorldAiPlanningHook } from '@airline-tycoon/ai';
import {
  PersistenceConflictError,
  createPersistence,
  loadCatalogFixture,
  type Persistence,
} from '@airline-tycoon/database';
import {
  EVENT_PRIORITY,
  advanceWeek,
  canonicalJsonStringify,
  computeWorldStateHash,
  createCatalogIndex,
  createInitialWorldState,
  deserializeWorldStateFromJson,
  serializeWorldStateToJson,
  type WorldState,
} from '@airline-tycoon/simulation';
import {
  CheckpointCorruptionError,
  FencedWorldAdvanceCoordinator,
  SaveImportValidationError,
  WorldWorkerClient,
  createPersistedWorld,
  exportWorld,
  importWorld,
  recoverAuthoritativeWorldState,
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

const AIRLINE_A = asAirlineId('AIRLINE_A');
const AIRLINE_B = asAirlineId('AIRLINE_B');

function makeBatch(
  worldId: WorldId,
  id: string,
  airlineId: ReturnType<typeof asAirlineId>,
  expectedVersion: number,
  commands: CommandEnvelope['command'][],
): CommandBatch {
  return {
    id: asBatchId(id),
    commands: commands.map((command, idx) => ({
      id: asCommandId(`${id}-c${String(idx)}`),
      worldId,
      airlineId,
      expectedVersion,
      command,
    })),
  };
}

function buildWeek0SetupBatches(worldId: WorldId, expectedVersion = 0): readonly CommandBatch[] {
  // WST <-> EST (4,150 km) and EST <-> LON (5,540 km): every leg <= 5,800 km range of AC_NB_180 ($52M < $100M cash),
  // and through-service WST -> EST -> LON has detour ratio (4150 + 5540) / 8615 = 1.12 <= 2.5!
  const batchA = makeBatch(worldId, `b-w0-a-${worldId}`, AIRLINE_A, expectedVersion, [
    {
      kind: 'BuyAircraft',
      ref: 'ac1',
      typeId: asAircraftTypeId('AC_NB_180'),
      baseId: asAirportId('APT_WST'),
    },
    {
      kind: 'UpsertService',
      serviceId: asServiceId('SVC_WE'),
      originId: asAirportId('APT_WST'),
      destinationId: asAirportId('APT_EST'),
      fareCents: 38_000,
    },
    {
      kind: 'UpsertService',
      serviceId: asServiceId('SVC_EL'),
      originId: asAirportId('APT_EST'),
      destinationId: asAirportId('APT_LON'),
      fareCents: 52_000,
    },
    {
      kind: 'UpsertService',
      serviceId: asServiceId('SVC_LE'),
      originId: asAirportId('APT_LON'),
      destinationId: asAirportId('APT_EST'),
      fareCents: 52_000,
    },
    {
      kind: 'UpsertService',
      serviceId: asServiceId('SVC_EW'),
      originId: asAirportId('APT_EST'),
      destinationId: asAirportId('APT_WST'),
      fareCents: 38_000,
    },
    {
      kind: 'UpsertThroughService',
      throughServiceId: asThroughServiceId('TS_WEL'),
      legServiceIds: [asServiceId('SVC_WE'), asServiceId('SVC_EL')],
      fareCents: 79_000,
    },
    {
      kind: 'SetAircraftSchedule',
      aircraft: { batchRef: 'ac1' },
      revision: {
        revisionId: asRevisionId('REV_W0_A1'),
        effectiveFromMinute: 0,
        rotations: [
          {
            rotationId: asRotationId('ROT_TUE'),
            aircraft: { batchRef: 'ac1' },
            departureMinuteOfWeek: 1_800,
            legs: [
              { legId: 'L1', serviceId: asServiceId('SVC_WE'), dwellAfterArrivalMinutes: 75 },
              { legId: 'L2', serviceId: asServiceId('SVC_EL'), dwellAfterArrivalMinutes: 90 },
              { legId: 'L3', serviceId: asServiceId('SVC_LE'), dwellAfterArrivalMinutes: 75 },
              { legId: 'L4', serviceId: asServiceId('SVC_EW'), dwellAfterArrivalMinutes: 60 },
            ],
          },
        ],
      },
    },
  ]);

  // Also include a second batch from AIRLINE_B that fails validation (atomic rollback inside batch outcome tracking)
  const batchBInvalid = makeBatch(worldId, `b-w0-b-bad-${worldId}`, AIRLINE_B, expectedVersion, [
    {
      kind: 'BuyAircraft',
      ref: 'too-many',
      typeId: asAircraftTypeId('AC_WB_340'), // $145M > $100M default cash => INSUFFICIENT_CASH
      baseId: asAirportId('APT_EST'),
    },
  ]);

  return [batchA, batchBInvalid];
}

/**
 * Recomputes stateHash and header metadata on a deliberately mutated WorldState so that
 * `importWorld` passes outer hash verification and exercises deep domain invariant checks directly.
 */
function repackTamperedBundle(
  baseBundle: Awaited<ReturnType<typeof exportWorld>>['bundle'],
  mutator: (state: WorldState) => WorldState,
): string {
  const original = deserializeWorldStateFromJson(baseBundle.state);
  const mutated = mutator(original);
  const mutatedJson = serializeWorldStateToJson(mutated);
  const mutatedHash = computeWorldStateHash(mutated);
  return canonicalJsonStringify({
    ...baseBundle,
    stateHash: mutatedHash,
    state: mutatedJson,
  });
}

function runM2aDriverSuite(
  suiteLabel: string,
  openPersistence: () => Promise<{
    readonly persistence: Persistence;
    readonly reopen?: () => Promise<Persistence>;
  }>,
): void {
  describe(`M2-A worker protocol, checkpoint/replay & portability (${suiteLabel})`, () => {
    const { bundle: catalogBundle, contentHash: catalogHash } = loadCatalogFixture();
    const catalogIndex = createCatalogIndex(catalogBundle);

    it('advances multi-week worlds in fenced worker_threads chunks matching pure simulation and enforces duplicate advance idempotency', async () => {
      const { persistence } = await openPersistence();
      const coordinator = new FencedWorldAdvanceCoordinator({
        repo: persistence.worlds,
        catalogBundles: [catalogBundle],
      });

      try {
        await persistence.migrate();
        await persistence.worlds.upsertCatalog(catalogBundle, catalogHash);

        const worldId = asWorldId('w-m2a-normal');
        const created = await createPersistedWorld({
          repo: persistence.worlds,
          input: {
            worldId,
            ownerId: 'player-1',
            name: 'M2-A Fenced World',
            seed: 'm2a-fenced-seed-01',
            catalogId: catalogBundle.catalogId,
            catalogVersion: catalogBundle.version,
            airlines: [
              { id: AIRLINE_A, name: 'Pacific Wings', isHuman: true, homeAirportId: asAirportId('APT_WST') },
              { id: AIRLINE_B, name: 'Atlantic Rival', isHuman: false, homeAirportId: asAirportId('APT_EST') },
            ],
          },
        });
        expect(created.world.eventCursor).toBe('0:30:0');

        const w0Batches = buildWeek0SetupBatches(worldId, 0);
        for (const b of w0Batches) {
          await persistence.worlds.enqueueCommandBatch(b);
        }

        // Submit Week 0 advance job + verify duplicate idempotency key returns exact same job
        const sub1 = await coordinator.submitAdvanceJob({
          worldId,
          expectedVersion: 0,
          requestIdempotencyKey: 'idem-w0',
          jobId: asJobId('job-w0'),
        });
        expect(sub1.deduplicated).toBe(false);

        const sub1Dup = await coordinator.submitAdvanceJob({
          worldId,
          expectedVersion: 999, // even with mismatched expectedVersion, idempotency key deduplicates cleanly
          requestIdempotencyKey: 'idem-w0',
        });
        expect(sub1Dup.deduplicated).toBe(true);
        expect(sub1Dup.job.id).toBe(sub1.job.id);

        // Execute Week 0 in small 3-event chunks (only week boundary writes a snapshot!)
        const exec0 = await coordinator.executeAdvanceJob({
          worldId,
          jobId: sub1.job.id,
          maxEventsPerChunk: 3,
          checkpointPolicy: 'week_boundaries',
        });
        expect(exec0.job.status).toBe('SUCCEEDED');
        expect(exec0.chunksCommitted).toBeGreaterThan(2);
        expect(exec0.world.simMinute).toBe(MINUTES_PER_WEEK);
        expect(exec0.latestProjection?.simMinute).toBe(MINUTES_PER_WEEK);

        // Re-executing an already SUCCEEDED job is an idempotent no-op
        const ledgerBeforeDupExec = await persistence.worlds.listLedgerEntries(worldId);
        const exec0Again = await coordinator.executeAdvanceJob({
          worldId,
          jobId: sub1.job.id,
        });
        expect(exec0Again.deduplicatedCompletedJob).toBe(true);
        expect(exec0Again.chunksCommitted).toBe(0);
        const ledgerAfterDupExec = await persistence.worlds.listLedgerEntries(worldId);
        expect(ledgerAfterDupExec).toHaveLength(ledgerBeforeDupExec.length);

        // Verify batch outcomes persisted accurately (batchA APPLIED, batchBInvalid REJECTED)
        const batch0 = w0Batches[0];
        const batch1 = w0Batches[1];
        if (!batch0 || !batch1) {
          throw new Error('Expected two Week 0 test batches');
        }
        const persistedA = await persistence.worlds.getCommandBatch(worldId, batch0.id);
        const persistedB = await persistence.worlds.getCommandBatch(worldId, batch1.id);
        expect(persistedA?.status).toBe('APPLIED');
        expect(persistedB?.status).toBe('REJECTED');

        // Advance Week 1 as well
        const sub2 = await coordinator.submitAdvanceJob({
          worldId,
          expectedVersion: exec0.world.currentVersion,
          requestIdempotencyKey: 'idem-w1',
          jobId: asJobId('job-w1'),
        });
        const exec1 = await coordinator.executeAdvanceJob({
          worldId,
          jobId: sub2.job.id,
          maxEventsPerChunk: 4,
          checkpointPolicy: 'week_boundaries',
        });
        expect(exec1.world.simMinute).toBe(2 * MINUTES_PER_WEEK);

        // Compare against pure in-memory reference simulation!
        const refInit = createInitialWorldState({
          worldId,
          ownerId: 'player-1',
          name: 'M2-A Fenced World',
          seed: 'm2a-fenced-seed-01',
          catalogId: catalogBundle.catalogId,
          catalogVersion: catalogBundle.version,
          airlines: [
            { id: AIRLINE_A, name: 'Pacific Wings', isHuman: true, homeAirportId: asAirportId('APT_WST') },
            { id: AIRLINE_B, name: 'Atlantic Rival', isHuman: false, homeAirportId: asAirportId('APT_EST') },
          ],
        });
        const aiHook = createWorldAiPlanningHook();
        const refW0 = advanceWeek({
          state: refInit.state,
          catalog: catalogIndex,
          commandBatches: w0Batches,
          aiPlanningHook: aiHook,
        });
        const refW1 = advanceWeek({
          state: refW0.state,
          catalog: catalogIndex,
          aiPlanningHook: aiHook,
        });

        const recovered = await recoverAuthoritativeWorldState({
          repo: persistence.worlds,
          worldId,
          catalog: catalogIndex,
        });
        const expectedRefState: WorldState = {
          ...refW1.state,
          currentVersion: exec1.world.currentVersion,
        };
        expect(recovered.stateHash).toBe(computeWorldStateHash(expectedRefState));

        const persistedReports = await persistence.worlds.listWeeklyReports(worldId);
        expect(persistedReports).toHaveLength(4); // 2 airlines x 2 weeks
      } finally {
        await coordinator.close();
        await persistence.close();
      }
    });

    it('recovers exact event_cursor and stateHash across mid-week worker crash, database restart, and expired lease fencing reclaim without duplicate ledger entries', async () => {
      const opened = await openPersistence();
      let persistence = opened.persistence;
      let coordinator = new FencedWorldAdvanceCoordinator({
        repo: persistence.worlds,
        catalogBundles: [catalogBundle],
        defaultLeaseDurationMs: 20,
      });

      try {
        await persistence.migrate();
        await persistence.worlds.upsertCatalog(catalogBundle, catalogHash);

        const worldId = asWorldId('w-m2a-crash');
        await createPersistedWorld({
          repo: persistence.worlds,
          input: {
            worldId,
            ownerId: 'player-1',
            name: 'Crash Recovery World',
            seed: 'm2a-crash-seed',
            catalogId: catalogBundle.catalogId,
            catalogVersion: catalogBundle.version,
            airlines: [
              { id: AIRLINE_A, name: 'Pacific Wings', isHuman: true, homeAirportId: asAirportId('APT_WST') },
              { id: AIRLINE_B, name: 'Atlantic Rival', isHuman: false, homeAirportId: asAirportId('APT_EST') },
            ],
          },
        });

        const w0Batches = buildWeek0SetupBatches(worldId, 0);
        for (const b of w0Batches) {
          await persistence.worlds.enqueueCommandBatch(b);
        }

        const startTime = new Date();
        const sub = await coordinator.submitAdvanceJob({
          worldId,
          expectedVersion: 0,
          requestIdempotencyKey: 'idem-crash-w0',
          jobId: asJobId('job-crash-w0'),
          leaseDurationMs: 50,
          now: startTime,
        });
        const staleFencingToken = sub.job.fencingToken;

        // Crash worker right before Chunk 2 commits (after Chunks 0 and 1 have already committed to DB WITHOUT a snapshot!)
        await expect(
          coordinator.executeAdvanceJob({
            worldId,
            jobId: sub.job.id,
            maxEventsPerChunk: 2,
            checkpointPolicy: 'week_boundaries',
            faultHooks: {
              onBeforeHostCommit: async ({ chunkIndex }) => {
                if (chunkIndex === 2) {
                  await coordinator.getWorkerClient().simulateCrashForTesting();
                  throw new Error('SIMULATED_HOST_CRASH_MID_JOB');
                }
              },
            },
          }),
        ).rejects.toThrow('SIMULATED_HOST_CRASH_MID_JOB');

        await coordinator.close();

        // Optional disk PGlite close + reopen to verify full process/storage restart recovery!
        if (opened.reopen) {
          persistence = await opened.reopen();
        }

        // Verify world is currently mid-week (version === 2, status === RUNNING, latest snapshot still at version === 0!)
        const midWorld = await persistence.worlds.getWorld(worldId);
        const midCp = await persistence.worlds.loadCheckpoint(worldId);
        expect(midWorld?.currentVersion).toBe(2);
        expect(midWorld?.status).toBe('RUNNING');
        expect(midCp.version).toBe(0);

        coordinator = new FencedWorldAdvanceCoordinator({
          repo: persistence.worlds,
          catalogBundles: [catalogBundle],
        });

        // Reclaim expired lease (bumps fencing_token) and verify stale worker commit with old fencingToken is rejected!
        const afterExpiry = new Date(Date.now() + 60_000);
        const resumed = await coordinator.reclaimAndResumeExpiredJob({
          worldId,
          jobId: sub.job.id,
          now: afterExpiry,
          maxEventsPerChunk: 2,
          checkpointPolicy: 'week_boundaries',
        });
        expect(resumed.job.status).toBe('SUCCEEDED');
        expect(resumed.job.fencingToken !== staleFencingToken).toBe(true);
        expect(resumed.world.simMinute).toBe(MINUTES_PER_WEEK);
        expect(resumed.world.status).toBe('READY');

        // Stale fencing token commit attempt must fail cleanly at repository fencing check!
        await expect(
          persistence.worlds.commitChunk({
            worldId,
            claimToken: staleFencingToken,
            expectedVersion: resumed.world.currentVersion,
            newVersion: resumed.world.currentVersion + 1,
            simMinute: asSimMinute(MINUTES_PER_WEEK),
            eventCursor: resumed.world.eventCursor,
          }),
        ).rejects.toThrow(PersistenceConflictError);

        // Verify exact stateHash AND exact ledger entry count against uninterrupted pure simulation!
        const refInit = createInitialWorldState({
          worldId,
          ownerId: 'player-1',
          name: 'Crash Recovery World',
          seed: 'm2a-crash-seed',
          catalogId: catalogBundle.catalogId,
          catalogVersion: catalogBundle.version,
          airlines: [
            { id: AIRLINE_A, name: 'Pacific Wings', isHuman: true, homeAirportId: asAirportId('APT_WST') },
            { id: AIRLINE_B, name: 'Atlantic Rival', isHuman: false, homeAirportId: asAirportId('APT_EST') },
          ],
        });
        const refW0 = advanceWeek({
          state: refInit.state,
          catalog: catalogIndex,
          commandBatches: w0Batches,
          aiPlanningHook: createWorldAiPlanningHook(),
        });

        const recovered = await recoverAuthoritativeWorldState({
          repo: persistence.worlds,
          worldId,
          catalog: catalogIndex,
        });
        expect(recovered.stateHash).toBe(
          computeWorldStateHash({
            ...refW0.state,
            currentVersion: resumed.world.currentVersion,
          }),
        );

        const allDbLedger = await persistence.worlds.listLedgerEntries(worldId);
        expect(allDbLedger).toHaveLength(
          refInit.ledgerEntries.length + refW0.ledgerEntries.length,
        );
      } finally {
        await coordinator.close();
        await persistence.close();
      }
    });

    it('enforces unacknowledged-candidate worker guard and recovers cleanly from CommitRejected and lost CommitAccepted acknowledgements', async () => {
      const { persistence } = await openPersistence();
      const workerClient = new WorldWorkerClient();
      const coordinator = new FencedWorldAdvanceCoordinator({
        repo: persistence.worlds,
        workerClient,
        catalogBundles: [catalogBundle],
      });

      try {
        await persistence.migrate();
        await persistence.worlds.upsertCatalog(catalogBundle, catalogHash);

        const worldId = asWorldId('w-m2a-ack');
        const created = await createPersistedWorld({
          repo: persistence.worlds,
          input: {
            worldId,
            ownerId: 'player-1',
            name: 'Ack Protocol World',
            seed: 'm2a-ack-seed',
            catalogId: catalogBundle.catalogId,
            catalogVersion: catalogBundle.version,
            airlines: [
              { id: AIRLINE_A, name: 'Pacific Wings', isHuman: true, homeAirportId: asAirportId('APT_WST') },
              { id: AIRLINE_B, name: 'Atlantic Rival', isHuman: false, homeAirportId: asAirportId('APT_EST') },
            ],
          },
        });

        // 1. Direct worker protocol test: advancing while candidate is unacknowledged MUST fail & wipe slot!
        const hydrateRes = await workerClient.request({
          kind: 'HydrateWorld',
          worldId,
          catalog: catalogBundle,
          stateJson: serializeWorldStateToJson(created.state),
          stateHash: created.stateHash,
          version: 0,
          fencingToken: 'direct-fence-1',
        });
        expect(hydrateRes.kind).toBe('WorldHydrated');

        const c1 = await workerClient.request({
          kind: 'ComputeChunk',
          worldId,
          chunkId: 'chunk-unacked',
          inputVersion: 0,
          fencingToken: 'direct-fence-1',
          targetMinute: asSimMinute(MINUTES_PER_WEEK),
          targetPhase: EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING,
          maxEvents: 1,
          emitSnapshot: false,
        });
        expect(c1.kind).toBe('ChunkComputed');

        // Attempting a second ComputeChunk without CommitAccepted must return UNACKNOWLEDGED_CANDIDATE and evict slot!
        const c2Illegal = await workerClient.request({
          kind: 'ComputeChunk',
          worldId,
          chunkId: 'chunk-illegal',
          inputVersion: 1,
          fencingToken: 'direct-fence-1',
          targetMinute: asSimMinute(MINUTES_PER_WEEK),
          targetPhase: EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING,
          maxEvents: 1,
          emitSnapshot: false,
        });
        expect(c2Illegal.kind).toBe('WorkerError');
        if (c2Illegal.kind === 'WorkerError') {
          expect(c2Illegal.code).toBe('UNACKNOWLEDGED_CANDIDATE');
        }
        const slotAfterIllegal = await workerClient.request({ kind: 'InspectSlot', worldId });
        expect(slotAfterIllegal.kind === 'SlotInspected' && slotAfterIllegal.mode).toBe('absent');

        // 2. Simulated CommitRejected (DB commit fails on Chunk 1 -> worker discards candidate state; reclaim & retry succeeds):
        const w0Batches = buildWeek0SetupBatches(worldId, 0);
        for (const b of w0Batches) {
          await persistence.worlds.enqueueCommandBatch(b);
        }

        const startRejectTime = new Date();
        const subReject = await coordinator.submitAdvanceJob({
          worldId,
          expectedVersion: 0,
          requestIdempotencyKey: 'idem-commit-rejected',
          jobId: asJobId('job-commit-rejected'),
          leaseDurationMs: 25,
          now: startRejectTime,
        });

        // Force commitChunk to fail on Chunk 1 by revoking claimToken right before host DB commit,
        // triggering CommitRejected -> worker candidate state discarded!
        await expect(
          coordinator.executeAdvanceJob({
            worldId,
            jobId: subReject.job.id,
            maxEventsPerChunk: 2,
            checkpointPolicy: 'week_boundaries',
            leaseDurationMs: 25,
            faultHooks: {
              onBeforeHostCommit: async ({ chunkIndex }) => {
                if (chunkIndex === 1) {
                  const expiredNow = new Date(Date.now() + 60_000);
                  await persistence.worlds.reclaimExpiredAdvanceJob({
                    worldId,
                    jobId: subReject.job.id,
                    now: expiredNow,
                    newFencingToken: 'fence-preempted-commit-reject',
                    newLeaseUntil: new Date(expiredNow.getTime() + 20),
                  });
                }
              },
            },
          }),
        ).rejects.toThrow(PersistenceConflictError);

        // Worker must have discarded its unacknowledged candidate state on CommitRejected!
        const slotAfterCommitReject = await workerClient.request({ kind: 'InspectSlot', worldId });
        expect(
          slotAfterCommitReject.kind === 'SlotInspected' && slotAfterCommitReject.mode,
        ).toBe('absent');

        // 3. Reclaim expired job and also inject a lost CommitAccepted acknowledgement after durable DB commit:
        let droppedOnce = false;
        const secondReclaimNow = new Date(Date.now() + 120_000);
        const reclaimedAfterReject = await persistence.worlds.reclaimExpiredAdvanceJob({
          worldId,
          jobId: subReject.job.id,
          now: secondReclaimNow,
          newFencingToken: 'fence-after-commit-reject-and-lost-ack',
          newLeaseUntil: new Date(secondReclaimNow.getTime() + 30_000),
        });
        const exec = await coordinator.executeAdvanceJob({
          worldId,
          jobId: subReject.job.id,
          maxEventsPerChunk: 2,
          checkpointPolicy: 'week_boundaries',
          alreadyReclaimedFencingToken: reclaimedAfterReject.job.fencingToken,
          faultHooks: {
            onBeforeCommitAck: ({ chunkIndex }) => {
              if (chunkIndex === 0 && !droppedOnce) {
                droppedOnce = true;
                return 'drop_ack';
              }
              return 'deliver';
            },
          },
        });
        expect(droppedOnce).toBe(true);
        expect(exec.job.status).toBe('SUCCEEDED');
        expect(exec.world.simMinute).toBe(MINUTES_PER_WEEK);

        // Verify zero duplicate ledger entries and exact stateHash match!
        const refInit = createInitialWorldState({
          worldId,
          ownerId: 'player-1',
          name: 'Ack Protocol World',
          seed: 'm2a-ack-seed',
          catalogId: catalogBundle.catalogId,
          catalogVersion: catalogBundle.version,
          airlines: [
            { id: AIRLINE_A, name: 'Pacific Wings', isHuman: true, homeAirportId: asAirportId('APT_WST') },
            { id: AIRLINE_B, name: 'Atlantic Rival', isHuman: false, homeAirportId: asAirportId('APT_EST') },
          ],
        });
        const refW0 = advanceWeek({
          state: refInit.state,
          catalog: catalogIndex,
          commandBatches: w0Batches,
          aiPlanningHook: createWorldAiPlanningHook(),
        });
        const recovered = await recoverAuthoritativeWorldState({
          repo: persistence.worlds,
          worldId,
          catalog: catalogIndex,
        });
        expect(recovered.stateHash).toBe(
          computeWorldStateHash({
            ...refW0.state,
            currentVersion: exec.world.currentVersion,
          }),
        );
      } finally {
        await coordinator.close();
        await persistence.close();
      }
    });

    it('rejects corrupted checkpoint hashes and tampered save imports (seats, ledger, location continuity, queue, lifecycle), while preserving round-trip portability', async () => {
      const { persistence } = await openPersistence();
      const coordinator = new FencedWorldAdvanceCoordinator({
        repo: persistence.worlds,
        catalogBundles: [catalogBundle],
      });

      try {
        await persistence.migrate();
        await persistence.worlds.upsertCatalog(catalogBundle, catalogHash);

        const worldId = asWorldId('w-m2a-export');
        await createPersistedWorld({
          repo: persistence.worlds,
          input: {
            worldId,
            ownerId: 'player-1',
            name: 'Portable World',
            seed: 'm2a-portable-seed',
            catalogId: catalogBundle.catalogId,
            catalogVersion: catalogBundle.version,
            airlines: [
              { id: AIRLINE_A, name: 'Pacific Wings', isHuman: true, homeAirportId: asAirportId('APT_WST') },
              { id: AIRLINE_B, name: 'Atlantic Rival', isHuman: false, homeAirportId: asAirportId('APT_EST') },
            ],
          },
        });

        for (const b of buildWeek0SetupBatches(worldId, 0)) {
          await persistence.worlds.enqueueCommandBatch(b);
        }

        // Advance mid-week to minute 2,500 WITHOUT writing a week-boundary snapshot so exportWorld
        // also exercises checkpoint materialization at a post-snapshot cursor!
        const subMid = await coordinator.submitAdvanceJob({
          worldId,
          expectedVersion: 0,
          requestIdempotencyKey: 'idem-mid-export',
          jobId: asJobId('job-mid-export'),
        });
        await coordinator.executeAdvanceJob({
          worldId,
          jobId: subMid.job.id,
          targetMinute: asSimMinute(2_500),
          targetPhase: EVENT_PRIORITY.DEPARTURES,
          maxEventsPerChunk: 3,
          checkpointPolicy: 'week_boundaries',
        });

        const exported = await exportWorld({
          repo: persistence.worlds,
          worldId,
          catalog: catalogIndex,
        });
        expect(exported.bundle.stateHash).toMatch(/^[a-f0-9]{64}$/);
        // Confirm decimal-string serialization for bigint monetary values in JSON save bundle
        const airlinesJson = exported.bundle.state.airlines as Record<
          string,
          { ledger: { cash: unknown } }
        >;
        expect(typeof airlinesJson[AIRLINE_A]?.ledger.cash).toBe('string');

        // Materialized checkpoint now matches currentVersion
        const cpAfterExport = await persistence.worlds.loadCheckpoint(worldId);
        expect(cpAfterExport.version).toBe(exported.bundle.exportedVersion);

        // 1. Oversized save bundle rejected
        await expect(
          importWorld({
            repo: persistence.worlds,
            bundleInput: exported.json,
            catalog: catalogIndex,
            newWorldId: asWorldId('w-import-oversized'),
            maxBytes: 128,
          }),
        ).rejects.toMatchObject({
          name: 'SaveImportValidationError',
          reason: 'BUNDLE_SIZE',
        });

        // 2. Tampered state without updating stateHash => HASH_MISMATCH
        const badHashBundle = {
          ...exported.bundle,
          stateHash: '0'.repeat(64),
        };
        await expect(
          importWorld({
            repo: persistence.worlds,
            bundleInput: badHashBundle,
            catalog: catalogIndex,
            newWorldId: asWorldId('w-import-badhash'),
          }),
        ).rejects.toMatchObject({
          name: 'SaveImportValidationError',
          reason: 'HASH_MISMATCH',
        });

        // 3. Tampered overbooked / mismatched reservedSeats (WITH recomputed stateHash!) => SEAT_AND_MANIFEST_CONSERVATION
        const overbookedJson = repackTamperedBundle(exported.bundle, (s) => {
          const firstOcc = Object.values(s.occurrences)[0];
          if (!firstOcc) throw new Error('Expected materialized occurrence');
          return {
            ...s,
            occurrences: {
              ...s.occurrences,
              [firstOcc.id]: {
                ...firstOcc,
                reservedSeats: firstOcc.capacity + 5,
              },
            },
          };
        });
        await expect(
          importWorld({
            repo: persistence.worlds,
            bundleInput: overbookedJson,
            catalog: catalogIndex,
            newWorldId: asWorldId('w-import-overbooked'),
          }),
        ).rejects.toMatchObject({
          name: 'SaveImportValidationError',
          reason: 'SEAT_AND_MANIFEST_CONSERVATION',
        });

        // 4. Tampered unbalanced double-entry ledger (WITH recomputed stateHash!) => LEDGER_BALANCE
        const brokenLedgerJson = repackTamperedBundle(exported.bundle, (s) => {
          const a = s.airlines[AIRLINE_A];
          if (!a) throw new Error('Expected airline A');
          return {
            ...s,
            airlines: {
              ...s.airlines,
              [AIRLINE_A]: {
                ...a,
                ledger: {
                  ...a.ledger,
                  cash: a.ledger.cash + 1_000_000n,
                },
              },
            },
          };
        });
        await expect(
          importWorld({
            repo: persistence.worlds,
            bundleInput: brokenLedgerJson,
            catalog: catalogIndex,
            newWorldId: asWorldId('w-import-badledger'),
          }),
        ).rejects.toMatchObject({
          name: 'SaveImportValidationError',
          reason: 'LEDGER_BALANCE',
        });

        // 5. Tampered aircraft location discontinuity (WITH recomputed stateHash!) => FLEET_AND_LOCATION_CONTINUITY
        const brokenLocationJson = repackTamperedBundle(exported.bundle, (s) => {
          const ac = Object.values(s.fleet)[0];
          if (!ac) throw new Error('Expected aircraft');
          return {
            ...s,
            fleet: {
              ...s.fleet,
              [ac.id]: {
                ...ac,
                currentAirportId: asAirportId('APT_SHN'),
              },
            },
          };
        });
        await expect(
          importWorld({
            repo: persistence.worlds,
            bundleInput: brokenLocationJson,
            catalog: catalogIndex,
            newWorldId: asWorldId('w-import-badloc'),
          }),
        ).rejects.toMatchObject({
          name: 'SaveImportValidationError',
          reason: 'FLEET_AND_LOCATION_CONTINUITY',
        });

        // 6. Tampered backward eventQueue behind clock cursor (WITH recomputed stateHash!) => EVENT_QUEUE_MONOTONICITY
        const brokenQueueJson = repackTamperedBundle(exported.bundle, (s) => ({
          ...s,
          eventQueue: [
            ...s.eventQueue,
            {
              id: asEventId('ev-behind-cursor'),
              kind: 'departure',
              simMinute: asSimMinute(0),
              priority: EVENT_PRIORITY.ARRIVALS_AND_GROUND_OCCUPANCY,
              sequence: 999_999,
              payload: {},
            },
          ],
        }));
        await expect(
          importWorld({
            repo: persistence.worlds,
            bundleInput: brokenQueueJson,
            catalog: catalogIndex,
            newWorldId: asWorldId('w-import-badqueue'),
          }),
        ).rejects.toMatchObject({
          name: 'SaveImportValidationError',
          reason: 'EVENT_QUEUE_MONOTONICITY',
        });

        // 7. Valid import into a separate persistence instance & continued replay parity!
        const targetPersistence = await createPersistence({
          driver: 'pglite',
          pgliteDataDir: 'memory://',
        });
        const targetCoordinator = new FencedWorldAdvanceCoordinator({
          repo: targetPersistence.worlds,
          catalogBundles: [catalogBundle],
        });
        try {
          await targetPersistence.migrate();
          await targetPersistence.worlds.upsertCatalog(catalogBundle, catalogHash);

          const imported = await importWorld({
            repo: targetPersistence.worlds,
            bundleInput: exported.json,
            catalog: catalogIndex,
            newWorldId: worldId, // preserve same worldId in isolated target DB so hashes match 1:1
          });
          expect(imported.stateHash).toBe(exported.bundle.stateHash);

          // Advance BOTH original world and imported world to end of Week 0 (10,080, 30) and compare hashes!
          const subOrigRest = await coordinator.submitAdvanceJob({
            worldId,
            expectedVersion: exported.bundle.exportedVersion,
            requestIdempotencyKey: 'idem-finish-orig',
          });
          const finOrig = await coordinator.executeAdvanceJob({
            worldId,
            jobId: subOrigRest.job.id,
            targetMinute: asSimMinute(MINUTES_PER_WEEK),
            targetPhase: EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING,
          });

          const subImpRest = await targetCoordinator.submitAdvanceJob({
            worldId,
            expectedVersion: imported.world.currentVersion,
            requestIdempotencyKey: 'idem-finish-imp',
          });
          const finImp = await targetCoordinator.executeAdvanceJob({
            worldId,
            jobId: subImpRest.job.id,
            targetMinute: asSimMinute(MINUTES_PER_WEEK),
            targetPhase: EVENT_PRIORITY.ACCOUNTING_CLOSE_AND_AI_PLANNING,
          });

          const recOrig = await recoverAuthoritativeWorldState({
            repo: persistence.worlds,
            worldId,
            catalog: catalogIndex,
          });
          const recImp = await recoverAuthoritativeWorldState({
            repo: targetPersistence.worlds,
            worldId,
            catalog: catalogIndex,
          });
          expect(finImp.world.eventCursor).toBe(finOrig.world.eventCursor);
          expect(recImp.stateHash).toBe(recOrig.stateHash);
        } finally {
          await targetCoordinator.close();
          await targetPersistence.close();
        }

        // 8. Corrupted checkpoint hash in persistence is rejected on recovery!
        const badWorldId = asWorldId('w-corrupted-cp');
        await persistence.worlds.createWorld({
          id: badWorldId,
          ownerId: 'player-1',
          name: 'Corrupted Snapshot World',
          seed: 'corrupt-seed',
          rulesVersion: exported.bundle.rulesVersion,
          catalogId: catalogBundle.catalogId,
          catalogVersion: catalogBundle.version,
          schemaVersion: exported.bundle.schemaVersion,
          initialStateJson: exported.bundle.state,
          initialStateHash: 'f'.repeat(64), // Deliberate hash mismatch against stateJson!
          initialVersion: exported.bundle.exportedVersion,
          simMinute: asSimMinute(exported.bundle.world.simMinute),
          eventCursor: exported.bundle.world.eventCursor,
        });
        await expect(
          recoverAuthoritativeWorldState({
            repo: persistence.worlds,
            worldId: badWorldId,
            catalog: catalogIndex,
          }),
        ).rejects.toThrow(CheckpointCorruptionError);
        expect(SaveImportValidationError).toBeDefined();
      } finally {
        await coordinator.close();
        await persistence.close();
      }
    });
  });
}

runM2aDriverSuite('pglite-memory', async () => ({
  persistence: await createPersistence({
    driver: 'pglite',
    pgliteDataDir: 'memory://',
  }),
}));

runM2aDriverSuite('pglite-disk', async () => {
  const dir = path.join(makeTempDir('airline-tycoon-m2a-pglite-'), 'pgdata');
  const first = await createPersistence({
    driver: 'pglite',
    pgliteDataDir: dir,
  });
  let active = first;
  return {
    persistence: first,
    reopen: async () => {
      await active.close();
      active = await createPersistence({
        driver: 'pglite',
        pgliteDataDir: dir,
      });
      return active;
    },
  };
});

const postgresUrl = process.env.DATABASE_URL;
if ((process.env.CI === 'true' || process.env.DB_DRIVER === 'postgres') && !postgresUrl) {
  throw new Error(
    'DATABASE_URL is required when CI=true or DB_DRIVER=postgres so PostgreSQL M2-A parity tests cannot be skipped',
  );
}

describe.skipIf(!postgresUrl)('PostgreSQL M2-A worker & save portability parity (requires DATABASE_URL)', () => {
  runM2aDriverSuite('postgres', async () => {
    const p = await createPersistence({
      driver: 'postgres',
      databaseUrl: postgresUrl ?? '',
    });
    return { persistence: p };
  });
});
