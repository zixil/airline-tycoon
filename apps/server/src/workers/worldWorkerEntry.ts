import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parentPort, workerData } from 'node:worker_threads';
import type { HostToWorkerMessage } from './protocol.js';

// When spawned directly from TypeScript source (Vitest / unbuilt CI checkout), install a minimal
// synchronous module resolution hook for pure-compute workspace packages ONLY (@airline-tycoon/shared,
// @airline-tycoon/simulation, @airline-tycoon/ai — explicitly excluding @airline-tycoon/database so
// workers can never open database handles). In compiled production (`dist/*.js`), no hook is installed.
if (import.meta.url.endsWith('.ts')) {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(thisDir, '../../../..');
  const allowedWorkspaceMap: Readonly<Record<string, string>> = {
    '@airline-tycoon/shared': path.join(repoRoot, 'packages/shared/src/index.ts'),
    '@airline-tycoon/simulation': path.join(repoRoot, 'packages/simulation/src/index.ts'),
    '@airline-tycoon/ai': path.join(repoRoot, 'packages/ai/src/index.ts'),
  };

  registerHooks({
    resolve(specifier, context, nextResolve) {
      const mapped = allowedWorkspaceMap[specifier];
      if (mapped) {
        return {
          url: pathToFileURL(mapped).href,
          shortCircuit: true,
        };
      }
      if (
        specifier.startsWith('.') &&
        specifier.endsWith('.js') &&
        context.parentURL?.startsWith('file:')
      ) {
        const parentDir = path.dirname(fileURLToPath(context.parentURL));
        const tsCandidate = path.resolve(parentDir, `${specifier.slice(0, -3)}.ts`);
        if (fs.existsSync(tsCandidate)) {
          return {
            url: pathToFileURL(tsCandidate).href,
            shortCircuit: true,
          };
        }
      }
      return nextResolve(specifier, context);
    },
  });
}

const port = parentPort;
if (!port) {
  throw new Error('worldWorkerEntry must be executed inside a worker_threads Worker');
}

const { WorldComputeWorkerEngine } = await import('./worldWorkerCore.js');
const { absoluteTimeMs, roundMs } = await import('../telemetry/perf.js');
const rawWorkerData = workerData as { readonly computePoolSize?: number } | null | undefined;
const engine = new WorldComputeWorkerEngine({
  ...(typeof rawWorkerData?.computePoolSize === 'number'
    ? { computePoolSize: rawWorkerData.computePoolSize }
    : {}),
});

port.on('message', (msg: HostToWorkerMessage) => {
  const receivedAtAbsMs = absoluteTimeMs();
  const ipcToWorkerMs =
    typeof msg.sentAtAbsMs === 'number' ? roundMs(receivedAtAbsMs - msg.sentAtAbsMs) : 0;

  let response = engine.handleMessage(msg);
  if (response.kind === 'WorldHydrated' && response.hydratePerf) {
    response = {
      ...response,
      hydratePerf: {
        ...response.hydratePerf,
        ipcToWorkerMs,
      },
    };
  } else if (response.kind === 'ChunkComputed' && response.chunkPerf) {
    response = {
      ...response,
      chunkPerf: {
        ...response.chunkPerf,
        ipcToWorkerMs,
      },
    };
  }

  if (msg.kind === 'Shutdown') {
    void engine.close().finally(() => {
      port.postMessage({ ...response, workerSentAtAbsMs: absoluteTimeMs() });
    });
    return;
  }
  const transferList: ArrayBuffer[] = [];
  if (
    (response.kind === 'WorldHydrated' || response.kind === 'ChunkComputed') &&
    response.canonicalStateBytes &&
    response.canonicalStateBytes.buffer instanceof ArrayBuffer &&
    response.canonicalStateBytes.byteOffset === 0 &&
    response.canonicalStateBytes.byteLength === response.canonicalStateBytes.buffer.byteLength
  ) {
    transferList.push(response.canonicalStateBytes.buffer);
  }
  port.postMessage({ ...response, workerSentAtAbsMs: absoluteTimeMs() }, transferList);
});
