import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildServerApp, getServerWorldService } from './app.js';
import {
  createIdempotentServerShutdown,
  registerServerShutdownSignals,
} from './lifecycle.js';
import { bootServerPersistence } from './persistence/index.js';

export async function startServerMain(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const booted = await bootServerPersistence({ env });

  if (booted.recoveryNotice) {
    console.warn(
      `[airline-tycoon-server] Recovered ${String(booted.recoveryNotice.recoveredWorlds)} world(s) and ${String(booted.recoveryNotice.recoveredSaves)} save(s) from shadow vault after quarantining corrupt DB at "${booted.recoveryNotice.quarantinedDir}"`,
    );
  }
  if (booted.interruptedJobIds.length > 0 || booted.resetWorldIds.length > 0) {
    console.warn(
      `[airline-tycoon-server] Startup recovery reset ${String(booted.resetWorldIds.length)} interrupted world(s) and ${String(booted.interruptedJobIds.length)} active advance job(s) to last durable READY checkpoint`,
    );
  }

  const app = buildServerApp({
    persistence: booted.persistence,
    shadowVault: booted.shadowVault,
    recoveryNotice: booted.recoveryNotice,
    logger: true,
  });

  const shutdownOnce = createIdempotentServerShutdown({
    app,
    persistence: booted.persistence,
    worldService: getServerWorldService(app),
  });
  registerServerShutdownSignals(shutdownOnce);

  const host = env.HOST ?? '127.0.0.1';
  const port = Number(env.PORT ?? '3001');
  await app.listen({ host, port });
}

const isDirectEntry =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  startServerMain().catch((err: unknown) => {
    console.error('Fatal server startup error:', err);
    process.exit(1);
  });
}
