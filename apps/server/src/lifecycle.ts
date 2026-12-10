import os from 'node:os';
import type { FastifyInstance } from 'fastify';
import { DeploymentModeSchema, type DeploymentMode } from '@airline-tycoon/shared';
import type { Persistence } from '@airline-tycoon/database';

export type ServerShutdownSignal = 'SIGINT' | 'SIGTERM' | 'SIGHUP' | 'SIGBREAK';

export function resolveDeploymentModeFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): DeploymentMode {
  const raw = env.DEPLOYMENT_MODE?.trim();
  if (!raw) {
    return 'local_singleplayer';
  }
  return DeploymentModeSchema.parse(raw);
}

export function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) {
    return false;
  }
  const normalized = remoteAddress.trim().toLowerCase();
  return (
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '::ffff:127.0.0.1' ||
    normalized === 'localhost'
  );
}

export function getSupportedShutdownSignals(
  platform: NodeJS.Platform = process.platform,
): readonly ServerShutdownSignal[] {
  if (platform === 'win32' || 'SIGBREAK' in os.constants.signals) {
    return ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'];
  }
  return ['SIGINT', 'SIGTERM', 'SIGHUP'];
}

export interface ClosableResource {
  close(): Promise<void>;
}

export interface IdempotentServerShutdownOptions {
  readonly app: FastifyInstance;
  readonly persistence: Persistence;
  readonly worldService?: ClosableResource | null;
  readonly workerClient?: ClosableResource | null;
  readonly computePool?: ClosableResource | null;
  readonly log?: (message: string) => void;
  readonly exit?: (code: number) => void;
}

/**
 * Creates an idempotent `shutdownOnce(signal)` teardown coordinator across
 * `SIGINT`, `SIGTERM`, `SIGHUP`, and Windows `SIGBREAK`:
 * 1. Waits for active advance coordination & vault writes to quiesce
 * 2. Closes `WorldWorkerClient` and `ComputePool` threads
 * 3. Closes Fastify HTTP server
 * 4. Awaits `persistence.close()` (`CHECKPOINT;` + client close + `.lock` release)
 * 5. Exits `0`.
 */
export function createIdempotentServerShutdown(
  options: IdempotentServerShutdownOptions,
): (signal: string) => Promise<void> {
  const log =
    options.log ??
    ((msg: string) => {
      console.info(msg);
    });
  const exit =
    options.exit ??
    ((code: number) => {
      process.exit(code);
    });
  let shutdownPromise: Promise<void> | null = null;

  return (signal: string): Promise<void> => {
    if (shutdownPromise !== null) {
      return shutdownPromise;
    }

    shutdownPromise = (async () => {
      log(`[airline-tycoon-server] Shutting down on ${signal}`);
      try {
        if (options.worldService) {
          await options.worldService.close();
        }
        if (options.workerClient) {
          await options.workerClient.close();
        }
        if (options.computePool) {
          await options.computePool.close();
        }
        await options.app.close();
      } finally {
        await options.persistence.close();
      }
      exit(0);
    })();

    return shutdownPromise;
  };
}

export function registerServerShutdownSignals(
  shutdownOnce: (signal: string) => Promise<void>,
  target: Pick<NodeJS.Process, 'on'> = process,
  platform: NodeJS.Platform = process.platform,
): readonly ServerShutdownSignal[] {
  const signals = getSupportedShutdownSignals(platform);
  for (const sig of signals) {
    target.on(sig, () => {
      void shutdownOnce(sig);
    });
  }
  return signals;
}
