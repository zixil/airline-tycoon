import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@airline-tycoon/shared': path.resolve(import.meta.dirname, 'packages/shared/src/index.ts'),
      '@airline-tycoon/simulation': path.resolve(import.meta.dirname, 'packages/simulation/src/index.ts'),
      '@airline-tycoon/ai': path.resolve(import.meta.dirname, 'packages/ai/src/index.ts'),
      '@airline-tycoon/database/schema': path.resolve(import.meta.dirname, 'packages/database/src/schema/index.ts'),
      '@airline-tycoon/database': path.resolve(import.meta.dirname, 'packages/database/src/index.ts'),
      '@airline-tycoon/server': path.resolve(import.meta.dirname, 'apps/server/src/index.ts'),
    },
  },
  test: {
    include: ['packages/**/*.test.ts', 'apps/**/*.test.{ts,tsx}'],
    environment: 'node',
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
