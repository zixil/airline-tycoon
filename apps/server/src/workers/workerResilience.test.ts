import { describe, expect, it } from 'vitest';
import { asAirlineId, asJobId, asWorldId } from '@airline-tycoon/shared';
import {
  createPersistence,
  loadCatalogFixture,
  resolveDefaultCatalogFixturePath,
} from '@airline-tycoon/database';
import { createPersistedWorld } from '../persistence/index.js';
import {
  DEFAULT_COMPUTE_RPC_TIMEOUT_MS,
  DEFAULT_CONTROL_RPC_TIMEOUT_MS,
  DEFAULT_HYDRATE_RPC_TIMEOUT_MS,
  FencedWorldAdvanceCoordinator,
  SharedMemoryComputePool,
  WorldWorkerClient,
  resolveDefaultComputePoolSize,
} from './index.js';
import type { HostToWorkerRequest, WorkerToHostMessage } from './protocol.js';

describe('Worker pool sizing, RPC timeouts & active job lease heartbeat', () => {
  it('sizes default SharedMemoryComputePool conservatively on <= 4 vCPUs and caps at 4 per ADR 0007', async () => {
    expect(resolveDefaultComputePoolSize(1)).toBe(1);
    expect(resolveDefaultComputePoolSize(2)).toBe(1);
    expect(resolveDefaultComputePoolSize(3)).toBe(2);
    expect(resolveDefaultComputePoolSize(4)).toBe(2);
    expect(resolveDefaultComputePoolSize(6)).toBe(3);
    expect(resolveDefaultComputePoolSize(7)).toBe(3);
    expect(resolveDefaultComputePoolSize(8)).toBe(4);
    expect(resolveDefaultComputePoolSize(16)).toBe(4);
    expect(resolveDefaultComputePoolSize(64)).toBe(4);

    const defaultPool = new SharedMemoryComputePool();
    try {
      expect(defaultPool.workerCount).toBe(resolveDefaultComputePoolSize());
    } finally {
      await defaultPool.close();
    }
  });

  it('gives ComputeChunk and HydrateWorld >= 300s default RPC timeout while keeping control RPCs fast', () => {
    const defaultClient = new WorldWorkerClient();
    expect(defaultClient.resolveTimeoutMs('InspectSlot')).toBe(DEFAULT_CONTROL_RPC_TIMEOUT_MS);
    expect(defaultClient.resolveTimeoutMs('CommitAccepted')).toBe(DEFAULT_CONTROL_RPC_TIMEOUT_MS);
    expect(defaultClient.resolveTimeoutMs('EvictWorld')).toBe(DEFAULT_CONTROL_RPC_TIMEOUT_MS);
    expect(defaultClient.resolveTimeoutMs('ComputeChunk')).toBe(DEFAULT_COMPUTE_RPC_TIMEOUT_MS);
    expect(defaultClient.resolveTimeoutMs('HydrateWorld')).toBe(DEFAULT_HYDRATE_RPC_TIMEOUT_MS);
    expect(defaultClient.resolveTimeoutMs('ComputeChunk')).toBeGreaterThanOrEqual(300_000);
    expect(defaultClient.resolveTimeoutMs('HydrateWorld')).toBeGreaterThanOrEqual(300_000);
    expect(defaultClient.resolveTimeoutMs('ComputeChunk', 5_000)).toBe(5_000);

    const customClient = new WorldWorkerClient({
      defaultTimeoutMs: 10_000,
      computeTimeoutMs: 420_000,
      hydrateTimeoutMs: 180_000,
    });
    expect(customClient.resolveTimeoutMs('InspectSlot')).toBe(10_000);
    expect(customClient.resolveTimeoutMs('ComputeChunk')).toBe(420_000);
    expect(customClient.resolveTimeoutMs('HydrateWorld')).toBe(180_000);
  });

  it('renews fenced advance job leases while awaiting a long ComputeChunk RPC and rejects stale fencing tokens', async () => {
    const m0 = loadCatalogFixture(resolveDefaultCatalogFixturePath());
    const persistence = await createPersistence({ driver: 'pglite', pgliteDataDir: 'memory://' });
    const workerClient = new WorldWorkerClient({ computePoolSize: 1 });
    const coordinator = new FencedWorldAdvanceCoordinator({
      repo: persistence.worlds,
      workerClient,
      catalogBundles: [m0.bundle],
    });

    try {
      await persistence.migrate();
      await persistence.worlds.upsertCatalog(m0.bundle, m0.contentHash);

      const worldId = asWorldId('w-lease-heartbeat');
      const homeAirport = m0.bundle.airports[0];
      if (!homeAirport) throw new Error('Expected at least 1 airport in M0 fixture');

      await createPersistedWorld({
        repo: persistence.worlds,
        input: {
          worldId,
          ownerId: 'player-1',
          name: 'Lease Heartbeat World',
          seed: 'lease-heartbeat-seed',
          catalogId: m0.bundle.catalogId,
          catalogVersion: m0.bundle.version,
          airlines: [
            {
              id: asAirlineId('AIRLINE_PLAYER'),
              name: 'Heartbeat Air',
              isHuman: true,
              homeAirportId: homeAirport.id,
            },
          ],
        },
      });

      const sub = await coordinator.submitAdvanceJob({
        worldId,
        expectedVersion: 0,
        requestIdempotencyKey: 'idem-lease-heartbeat',
        jobId: asJobId('job-lease-heartbeat'),
        leaseDurationMs: 250,
      });
      const initialLeaseMs = sub.job.leaseUntil?.getTime() ?? 0;
      expect(initialLeaseMs).toBeGreaterThan(0);

      // Stale fencing token must be rejected without extending leaseUntil.
      const staleRenewed = await persistence.worlds.renewAdvanceJobLease({
        worldId,
        jobId: sub.job.id,
        fencingToken: 'stale-token-must-fail',
        newLeaseUntil: new Date(initialLeaseMs + 60_000),
      });
      expect(staleRenewed).toBe(false);

      // Wrap ComputeChunk to stay in flight ~220ms and inspect leaseUntil mid-RPC.
      const origRequest = workerClient.request.bind(workerClient);
      let midChunkLeaseMs = 0;
      let delayedOnce = false;
      workerClient.request = async (
        payload: HostToWorkerRequest,
        timeoutMs?: number,
      ): Promise<WorkerToHostMessage> => {
        if (payload.kind === 'ComputeChunk' && !delayedOnce) {
          delayedOnce = true;
          await new Promise<void>((resolve) => setTimeout(resolve, 220));
          const jobDuringChunk = await persistence.worlds.getJob(worldId, sub.job.id);
          midChunkLeaseMs = jobDuringChunk?.leaseUntil?.getTime() ?? 0;
        }
        return origRequest(payload, timeoutMs);
      };

      const result = await coordinator.executeAdvanceJob({
        worldId,
        jobId: sub.job.id,
        leaseDurationMs: 250,
        leaseRenewalIntervalMs: 40,
      });

      expect(result.job.status).toBe('SUCCEEDED');
      expect(midChunkLeaseMs).toBeGreaterThan(initialLeaseMs);

      // Terminal job can no longer be renewed.
      const afterCompleteRenewed = await persistence.worlds.renewAdvanceJobLease({
        worldId,
        jobId: sub.job.id,
        fencingToken: sub.job.fencingToken,
        newLeaseUntil: new Date(Date.now() + 60_000),
      });
      expect(afterCompleteRenewed).toBe(false);
    } finally {
      await coordinator.close();
      await persistence.close();
    }
  });
});
