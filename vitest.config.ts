import os from 'node:os';
import path from 'node:path';
import { configDefaults, defineConfig } from 'vitest/config';

const availableParallelism = Math.max(1, os.availableParallelism());
const isLowCoreOrCi =
  availableParallelism <= 4 ||
  process.env.CI === 'true' ||
  process.env.AIRLINE_TYCOON_VITEST_LOW_CORE === '1';

const STRESS_SLO_SUITES = [
  'apps/server/src/m3AiHeadless.test.ts',
  'apps/server/src/m5bWorkerAndApiLoad.test.ts',
];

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
          exclude: [...configDefaults.exclude, ...STRESS_SLO_SUITES],
          ...(isLowCoreOrCi
            ? { fileParallelism: false }
            : {
                fileParallelism: true,
                maxWorkers: Math.min(4, Math.max(1, Math.floor(availableParallelism / 4))),
              }),
          sequence: { groupOrder: 1 },
        },
      },
      {
        extends: true,
        test: {
          name: 'stress-slo',
          include: STRESS_SLO_SUITES,
          fileParallelism: false,
          sequence: { groupOrder: 2 },
        },
      },
    ],
  },
});
