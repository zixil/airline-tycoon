import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import type {
  HostToWorkerMessage,
  HostToWorkerRequest,
  WorkerToHostMessage,
} from './protocol.js';
import { absoluteTimeMs, roundMs } from '../telemetry/perf.js';

export class WorkerCommunicationError extends Error {
  public readonly code: 'WORKER_CRASHED' | 'WORKER_TIMEOUT' | 'WORKER_PROTOCOL';

  public constructor(
    code: 'WORKER_CRASHED' | 'WORKER_TIMEOUT' | 'WORKER_PROTOCOL',
    message: string,
  ) {
    super(message);
    this.name = 'WorkerCommunicationError';
    this.code = code;
  }
}

interface PendingRequest {
  readonly resolve: (msg: WorkerToHostMessage) => void;
  readonly reject: (err: Error) => void;
  readonly timer: NodeJS.Timeout;
}

export const DEFAULT_CONTROL_RPC_TIMEOUT_MS = 30_000;
export const DEFAULT_COMPUTE_RPC_TIMEOUT_MS = 300_000;
export const DEFAULT_HYDRATE_RPC_TIMEOUT_MS = 300_000;

export interface WorldWorkerClientOptions {
  /** Timeout for lightweight control RPCs (`InspectSlot`, `CommitAccepted`, `EvictWorld`, etc.). Default `30_000 ms`. */
  readonly defaultTimeoutMs?: number;
  /** Timeout for `ComputeChunk` RPCs. Default `Math.max(300_000, defaultTimeoutMs)`. */
  readonly computeTimeoutMs?: number;
  /** Timeout for `HydrateWorld` RPCs. Default `Math.max(300_000, defaultTimeoutMs)`. */
  readonly hydrateTimeoutMs?: number;
  readonly computePoolSize?: number;
}

/**
 * Host-side client for a single Node `worker_threads` world compute worker.
 * Automatically respawns a clean cold worker thread after crashes or explicit termination.
 */
export class WorldWorkerClient {
  private worker: Worker | null = null;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly defaultTimeoutMs: number;
  private readonly computeTimeoutMs: number;
  private readonly hydrateTimeoutMs: number;
  private readonly computePoolSize: number;
  private closed = false;

  public constructor(options?: WorldWorkerClientOptions) {
    this.defaultTimeoutMs = options?.defaultTimeoutMs ?? DEFAULT_CONTROL_RPC_TIMEOUT_MS;
    this.computeTimeoutMs =
      options?.computeTimeoutMs ?? Math.max(DEFAULT_COMPUTE_RPC_TIMEOUT_MS, this.defaultTimeoutMs);
    this.hydrateTimeoutMs =
      options?.hydrateTimeoutMs ?? Math.max(DEFAULT_HYDRATE_RPC_TIMEOUT_MS, this.defaultTimeoutMs);
    this.computePoolSize = Math.max(1, Math.trunc(options?.computePoolSize ?? 1));
  }

  public resolveTimeoutMs(kind: HostToWorkerRequest['kind'], explicitTimeoutMs?: number): number {
    if (explicitTimeoutMs !== undefined) {
      return explicitTimeoutMs;
    }
    if (
      kind === 'ComputeChunk' ||
      kind === 'AdvanceRealtimeTicks' ||
      kind === 'ApplyRealtimeCommands' ||
      kind === 'FlushRealtimeCheckpoint'
    ) {
      return this.computeTimeoutMs;
    }
    if (kind === 'HydrateWorld') {
      return this.hydrateTimeoutMs;
    }
    return this.defaultTimeoutMs;
  }

  private ensureWorker(): Worker {
    if (this.closed) {
      throw new WorkerCommunicationError('WORKER_CRASHED', 'WorldWorkerClient has been closed');
    }
    if (this.worker) {
      return this.worker;
    }

    const entryExt = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
    const entryUrl = new URL(`./worldWorkerEntry${entryExt}`, import.meta.url);
    const w = new Worker(entryUrl, {
      workerData: { computePoolSize: this.computePoolSize },
    });

    w.on('message', (msg: WorkerToHostMessage) => {
      const hostReceivedAtAbsMs = absoluteTimeMs();
      const req = this.pending.get(msg.requestId);
      if (!req) {
        return;
      }
      clearTimeout(req.timer);
      this.pending.delete(msg.requestId);

      const ipcFromWorkerMs =
        typeof msg.workerSentAtAbsMs === 'number'
          ? roundMs(hostReceivedAtAbsMs - msg.workerSentAtAbsMs)
          : 0;
      let enrichedMsg: WorkerToHostMessage = msg;
      if (msg.kind === 'WorldHydrated' && msg.hydratePerf) {
        enrichedMsg = {
          ...msg,
          hydratePerf: {
            ...msg.hydratePerf,
            ipcFromWorkerMs,
          },
        };
      } else if (
        (msg.kind === 'ChunkComputed' || msg.kind === 'RealtimeTicksAdvanced') &&
        msg.chunkPerf
      ) {
        enrichedMsg = {
          ...msg,
          chunkPerf: {
            ...msg.chunkPerf,
            ipcFromWorkerMs,
          },
        };
      }

      req.resolve(enrichedMsg);
    });

    const failAllPending = (reason: string) => {
      for (const [reqId, req] of this.pending.entries()) {
        clearTimeout(req.timer);
        this.pending.delete(reqId);
        req.reject(new WorkerCommunicationError('WORKER_CRASHED', reason));
      }
    };

    w.on('error', (err: unknown) => {
      if (this.worker === w) {
        this.worker = null;
      }
      const msg = err instanceof Error ? err.message : String(err);
      failAllPending(`Worker thread error: ${msg}`);
    });

    w.on('exit', (code) => {
      if (this.worker === w) {
        this.worker = null;
      }
      if (code !== 0 && !this.closed) {
        failAllPending(`Worker thread exited unexpectedly with code ${String(code)}`);
      }
    });

    this.worker = w;
    return w;
  }

  public request(
    payload: HostToWorkerRequest,
    timeoutMs?: number,
  ): Promise<WorkerToHostMessage> {
    const w = this.ensureWorker();
    const requestId = randomUUID();
    const effectiveTimeoutMs = this.resolveTimeoutMs(payload.kind, timeoutMs);
    const message = {
      ...payload,
      requestId,
      sentAtAbsMs: absoluteTimeMs(),
    } as HostToWorkerMessage;

    return new Promise<WorkerToHostMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(
          new WorkerCommunicationError(
            'WORKER_TIMEOUT',
            `Timed out waiting for worker response to ${payload.kind} after ${String(effectiveTimeoutMs)}ms (${requestId})`,
          ),
        );
      }, effectiveTimeoutMs);

      this.pending.set(requestId, { resolve, reject, timer });
      w.postMessage(message);
    });
  }

  /**
   * Abruptly kills the underlying OS worker thread to simulate a mid-computation or pre-ack crash.
   * The next request automatically spawns a fresh cold worker thread.
   */
  public async simulateCrashForTesting(): Promise<void> {
    const current = this.worker;
    this.worker = null;
    for (const [reqId, req] of this.pending.entries()) {
      clearTimeout(req.timer);
      this.pending.delete(reqId);
      req.reject(new WorkerCommunicationError('WORKER_CRASHED', 'Simulated worker crash'));
    }
    if (current) {
      await current.terminate();
    }
  }

  public async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    const current = this.worker;
    if (current) {
      try {
        await this.request({ kind: 'Shutdown' }, 2_000);
      } catch {
        // Ignore shutdown errors during teardown.
      }
    }
    this.closed = true;
    this.worker = null;
    for (const [reqId, req] of this.pending.entries()) {
      clearTimeout(req.timer);
      this.pending.delete(reqId);
    }
    if (current) {
      await current.terminate();
    }
  }
}
