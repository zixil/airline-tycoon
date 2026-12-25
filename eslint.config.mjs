import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import boundaries from 'eslint-plugin-boundaries';
import importX from 'eslint-plugin-import-x';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const DETERMINISTIC_FORBIDDEN_IMPORTS = [
  {
    group: ['node:*', 'fs', 'fs/*', 'path', 'http', 'https', 'net', 'dgram', 'child_process', 'worker_threads', 'os', 'crypto', 'process'],
    message: 'Simulation and AI packages must not import filesystem, network, process, or Node I/O modules.',
  },
  {
    group: ['react', 'react-*', 'i18next', 'react-i18next', 'vite', '@vitejs/*'],
    message: 'Simulation and AI packages must not import UI or localization frameworks.',
  },
  {
    group: ['fastify', '@fastify/*'],
    message: 'Simulation and AI packages must not import HTTP server frameworks.',
  },
  {
    group: ['drizzle-orm', 'drizzle-orm/*', 'drizzle-kit', 'pg', '@electric-sql/pglite', '@electric-sql/pglite/*'],
    message: 'Simulation and AI packages must not import ORM or database drivers.',
  },
  {
    group: ['@airline-tycoon/database', '@airline-tycoon/server', '@airline-tycoon/web'],
    message: 'Simulation and AI packages may only depend on allowed workspace layers.',
  },
];

const DETERMINISTIC_FORBIDDEN_PROPERTIES = [
  { object: 'Date', property: 'now', message: 'Wall clock Date.now() is forbidden in simulation and AI.' },
  { object: 'Math', property: 'random', message: 'Unseeded Math.random() is forbidden in simulation and AI.' },
  { object: 'Math', property: 'exp', message: 'Platform Math.exp() is forbidden in authoritative logic; use versioned LUTs.' },
  { object: 'Math', property: 'expm1', message: 'Platform Math.expm1() is forbidden in authoritative logic; use versioned LUTs.' },
  { object: 'Math', property: 'log', message: 'Platform Math.log() is forbidden in authoritative logic; use versioned LUTs.' },
  { object: 'Math', property: 'log1p', message: 'Platform Math.log1p() is forbidden in authoritative logic; use versioned LUTs.' },
  { object: 'Math', property: 'log2', message: 'Platform Math.log2() is forbidden in authoritative logic; use versioned LUTs.' },
  { object: 'Math', property: 'log10', message: 'Platform Math.log10() is forbidden in authoritative logic; use versioned LUTs.' },
  { object: 'Math', property: 'pow', message: 'Platform Math.pow() is forbidden in authoritative logic; use checked integer/LUT math.' },
  { object: 'Math', property: 'sqrt', message: 'Platform Math.sqrt() is forbidden in authoritative logic; use exact BigInt isqrt.' },
  { object: 'Math', property: 'cbrt', message: 'Platform Math.cbrt() is forbidden in authoritative logic; use checked integer/LUT math.' },
  { object: 'performance', property: 'now', message: 'Wall clock performance.now() is forbidden in simulation and AI.' },
  { object: 'crypto', property: 'randomUUID', message: 'Non-deterministic crypto.randomUUID() is forbidden in simulation and AI.' },
  { object: 'crypto', property: 'getRandomValues', message: 'Non-deterministic crypto.getRandomValues() is forbidden in simulation and AI.' },
];

export default defineConfig(
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      '**/coverage/**',
      '**/.pglite/**',
      '**/.cache/**',
      '**/test-results/**',
      '**/playwright-report/**',
      'data/**',
      'docs/**',
      'packages/database/src/migrations/**',
      'scripts/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: [
            'eslint.config.mjs',
            'vitest.config.ts',
            'playwright.config.ts',
            'apps/web/vite.config.ts',
            'packages/database/drizzle.config.ts',
          ],
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: {
      boundaries,
      'import-x': importX,
    },
    settings: {
      'boundaries/elements': [
        { type: 'shared', pattern: 'packages/shared/*' },
        { type: 'simulation', pattern: 'packages/simulation/*' },
        { type: 'ai', pattern: 'packages/ai/*' },
        { type: 'database', pattern: 'packages/database/*' },
        { type: 'server', pattern: 'apps/server/*' },
        { type: 'web', pattern: 'apps/web/*' },
        { type: 'benchmarks', pattern: 'benchmarks/*' },
      ],
      'boundaries/dependency-nodes': ['import', 'require', 'dynamic-import'],
      'import-x/resolver': {
        typescript: true,
        node: true,
      },
    },
    rules: {
      'boundaries/dependencies': [
        'error',
        {
          default: 'disallow',
          policies: [
            { from: { element: { type: 'shared' } }, allow: [{ to: { element: { type: 'shared' } } }] },
            {
              from: { element: { type: 'simulation' } },
              allow: [{ to: { element: { type: 'simulation' } } }, { to: { element: { type: 'shared' } } }],
            },
            {
              from: { element: { type: 'ai' } },
              allow: [
                { to: { element: { type: 'ai' } } },
                { to: { element: { type: 'simulation' } } },
                { to: { element: { type: 'shared' } } },
              ],
            },
            {
              from: { element: { type: 'database' } },
              allow: [{ to: { element: { type: 'database' } } }, { to: { element: { type: 'shared' } } }],
            },
            {
              from: { element: { type: 'server' } },
              allow: [
                { to: { element: { type: 'server' } } },
                { to: { element: { type: 'simulation' } } },
                { to: { element: { type: 'ai' } } },
                { to: { element: { type: 'database' } } },
                { to: { element: { type: 'shared' } } },
              ],
            },
            {
              from: { element: { type: 'web' } },
              allow: [{ to: { element: { type: 'web' } } }, { to: { element: { type: 'shared' } } }],
            },
            {
              from: { element: { type: 'benchmarks' } },
              allow: [
                { to: { element: { type: 'benchmarks' } } },
                { to: { element: { type: 'simulation' } } },
                { to: { element: { type: 'ai' } } },
                { to: { element: { type: 'database' } } },
                { to: { element: { type: 'server' } } },
                { to: { element: { type: 'web' } } },
                { to: { element: { type: 'shared' } } },
              ],
            },
          ],
        },
      ],
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/packages/*/src/**', '**/apps/*/src/**'],
              message: 'Cross-package imports must use workspace package entrypoints (@airline-tycoon/*).',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['packages/shared/src/**/*.ts'],
    languageOptions: {
      globals: { ...globals.es2024 },
    },
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: DETERMINISTIC_FORBIDDEN_IMPORTS,
        },
      ],
      'no-restricted-properties': ['error', ...DETERMINISTIC_FORBIDDEN_PROPERTIES],
    },
  },
  {
    files: ['packages/simulation/src/**/*.ts', 'packages/ai/src/**/*.ts'],
    ignores: ['**/*.test.ts'],
    languageOptions: {
      globals: { ...globals.es2024 },
    },
    rules: {
      'no-restricted-globals': [
        'error',
        { name: 'Date', message: 'Wall clock Date is forbidden in simulation and AI.' },
        { name: 'fetch', message: 'Network fetch is forbidden in simulation and AI.' },
        { name: 'setTimeout', message: 'Timers are forbidden in simulation and AI.' },
        { name: 'setInterval', message: 'Timers are forbidden in simulation and AI.' },
        { name: 'process', message: 'Host process access is forbidden in simulation and AI.' },
      ],
      'no-restricted-imports': [
        'error',
        {
          patterns: DETERMINISTIC_FORBIDDEN_IMPORTS,
        },
      ],
      'no-restricted-properties': ['error', ...DETERMINISTIC_FORBIDDEN_PROPERTIES],
    },
  },
  {
    files: ['packages/database/src/**/*.ts'],
    languageOptions: {
      globals: { ...globals.node },
    },
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@airline-tycoon/simulation', '@airline-tycoon/ai', '@airline-tycoon/server', '@airline-tycoon/web', 'fastify', 'react', 'react-*'],
              message: 'Database package may only depend on @airline-tycoon/shared and database drivers.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['apps/server/src/**/*.ts'],
    languageOptions: {
      globals: { ...globals.node },
    },
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['drizzle-orm', 'drizzle-orm/*', 'drizzle-kit', 'pg', '@electric-sql/pglite', '@electric-sql/pglite/*', '@airline-tycoon/web', 'react', 'react-*'],
              message: 'Server must use @airline-tycoon/database repository contracts instead of direct ORM/driver imports.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['apps/web/src/**/*.{ts,tsx}'],
    languageOptions: {
      globals: { ...globals.browser },
    },
    plugins: {
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      'react-refresh/only-export-components': ['warn', { allowConstantExport: true }],
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '@airline-tycoon/simulation',
                '@airline-tycoon/ai',
                '@airline-tycoon/database',
                '@airline-tycoon/server',
                'fastify',
                'drizzle-orm',
                'drizzle-orm/*',
                'pg',
                '@electric-sql/pglite',
                'node:*',
              ],
              message: 'Frontend may only depend on @airline-tycoon/shared and browser UI libraries.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['benchmarks/**/*.ts'],
    languageOptions: {
      globals: { ...globals.node },
    },
  },
  {
    files: ['**/*.config.{ts,mjs,js}', '**/*.test.{ts,tsx}', '**/*.spec.{ts,tsx}', 'apps/web/e2e/**/*.ts'],
    languageOptions: {
      globals: { ...globals.node, ...globals.browser },
    },
    rules: {
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
    },
  },
);
