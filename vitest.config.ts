import os from 'node:os';
import path from 'node:path';
import { configDefaults, defineConfig } from 'vitest/config';

const availableParallelism = Math.max(1, os.availableParallelism());
const isLowCoreOrCi =
  availableParallelism <= 4 ||
  process.env.CI === 'true' ||
  process.env.AIRLINE_TYCOON_VITEST_LOW_CORE === '1';
const hasPostgresUrl = Boolean(process.env.DATABASE_URL?.trim());

// Suites that connect to the shared PostgreSQL DATABASE_URL service (run serially when
// DATABASE_URL is configured to avoid cross-file migration/schema contention; locally without
// DATABASE_URL they use isolated PGlite directories and run in parallel inside `integration`).
const POSTGRES_PARITY_SUITES = [
  'packages/database/src/database.test.ts',
  'apps/server/src/api.test.ts',
  'apps/server/src/m2aPersistenceWorker.test.ts',
];

// Suites with strict wall-clock HTTP p95 latency SLOs that require quiet, uncontested CPU.
const STRESS_SLO_SUITES = ['apps/server/src/m5bWorkerAndApiLoad.test.ts'];

const integrationMaxWorkers = isLowCoreOrCi
  ? Math.min(3, Math.max(2, availableParallelism - 1))
  : Math.min(4, Math.max(2, Math.floor(availableParallelism / 2)));

const integrationExclude = hasPostgresUrl
  ? [...configDefaults.exclude, ...POSTGRES_PARITY_SUITES, ...STRESS_SLO_SUITES]
  : [...configDefaults.exclude, ...STRESS_SLO_SUITES];

export default defineConfig({
  resolve: {
    alias: {
      '@airline-tycoon/shared': path.resolve(import.meta.dirname, 'packages/shared/src/index.ts'),
      '@airline-tycoon/simulation': path.resolve(
        import.meta.dirname,
        'packages/simulation/src/index.ts',
      ),
      '@airline-tycoon/ai': path.resolve(import.meta.dirname, 'packages/ai/src/index.ts'),
      '@airline-tycoon/database/schema': path.resolve(
        import.meta.dirname,
        'packages/database/src/schema/index.ts',
      ),
      '@airline-tycoon/database': path.resolve(
        import.meta.dirname,
        'packages/database/src/index.ts',
      ),
      '@airline-tycoon/server': path.resolve(import.meta.dirname, 'apps/server/src/index.ts'),
    },
  },
  test: {
    environment: 'node',
    testTimeout: 30000,
    hookTimeout: 30000,
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: [
            'packages/shared/src/**/*.test.ts',
            'packages/simulation/src/**/*.test.ts',
            'packages/ai/src/**/*.test.ts',
            'apps/web/src/**/*.test.{ts,tsx}',
          ],
          fileParallelism: true,
          sequence: { groupOrder: 0 },
        },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          include: ['packages/database/src/**/*.test.ts', 'apps/server/src/**/*.test.ts'],
          exclude: integrationExclude,
          fileParallelism: true,
          maxWorkers: integrationMaxWorkers,
          sequence: { groupOrder: 1 },
        },
      },
      ...(hasPostgresUrl
        ? [
            {
              extends: true as const,
              test: {
                name: 'integration-postgres',
                include: POSTGRES_PARITY_SUITES,
                fileParallelism: false,
                maxWorkers: 1,
                sequence: { groupOrder: 2 },
              },
            },
          ]
        : []),
      {
        extends: true,
        test: {
          name: 'stress-slo',
          include: STRESS_SLO_SUITES,
          fileParallelism: false,
          maxWorkers: 1,
          sequence: { groupOrder: hasPostgresUrl ? 3 : 2 },
        },
      },
    ],
  },
});
