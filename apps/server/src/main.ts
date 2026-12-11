import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadCatalogFixture,
  resolveMvp100CatalogFixturePath,
} from '@airline-tycoon/database';
import { buildServerApp, getServerWorldService } from './app.js';
import {
  createIdempotentServerShutdown,
  registerServerShutdownSignals,
  resolveDeploymentModeFromEnv,
} from './lifecycle.js';
import { bootServerPersistence } from './persistence/index.js';

export async function startServerMain(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const deploymentMode = resolveDeploymentModeFromEnv(env);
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

  let shutdownOnceRef: ((signal: string) => Promise<void>) | null = null;

  const defaultCatalog =
    env.AIRLINE_TYCOON_USE_MVP100_TEST_CATALOG === '1'
      ? loadCatalogFixture(resolveMvp100CatalogFixturePath())
      : undefined;

  const app = buildServerApp({
    persistence: booted.persistence,
    shadowVault: booted.shadowVault,
    recoveryNotice: booted.recoveryNotice,
    deploymentMode,
    ...(defaultCatalog !== undefined ? { defaultCatalog } : {}),
    onRequestExit: () => shutdownOnceRef?.('API_EXIT'),
    logger: true,
  });

  const shutdownOnce = createIdempotentServerShutdown({
    app,
    persistence: booted.persistence,
    worldService: getServerWorldService(app),
  });
  shutdownOnceRef = shutdownOnce;
  registerServerShutdownSignals(shutdownOnce);

  const host = env.HOST ?? '127.0.0.1';
  const port = Number(env.PORT ?? '3001');
  await app.listen({ host, port });

  // Asynchronously pre-warm the active catalog's SharedArrayBuffer matrices (disk cache hit or compute)
  // so the first POST /worlds or GET /worlds/:id request hits warm in-memory SharedArrayBuffers.
  getServerWorldService(app)?.startBackgroundCatalogPrewarm();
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
