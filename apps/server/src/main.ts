import { createPersistenceFromEnv } from '@airline-tycoon/database';
import { buildServerApp } from './app.js';

async function main(): Promise<void> {
  const persistence = await createPersistenceFromEnv(process.env);
  await persistence.migrate();

  const app = buildServerApp({ persistence, logger: true });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.info(`[airline-tycoon-server] Shutting down on ${signal}`);
    try {
      await app.close();
    } finally {
      await persistence.close();
    }
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  const host = process.env.HOST ?? '127.0.0.1';
  const port = Number(process.env.PORT ?? '3001');
  await app.listen({ host, port });
}

main().catch((err: unknown) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
