import { defineConfig } from '@playwright/test';

const isCi = process.env.CI === 'true';
const useSwiftShader = isCi || process.env.AIRLINE_TYCOON_SWIFTSHADER === '1';

const launchArgs = useSwiftShader
  ? [
      '--ignore-gpu-blocklist',
      '--enable-webgl',
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
    ]
  : [
      '--ignore-gpu-blocklist',
      '--enable-webgl',
      '--enable-unsafe-swiftshader',
    ];

export default defineConfig({
  testDir: './apps/web/e2e',
  timeout: 120_000,
  expect: {
    timeout: 20_000,
  },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    browserName: 'chromium',
    ...(isCi ? {} : { channel: 'chromium' }),
    headless: true,
    viewport: { width: 1280, height: 840 },
    acceptDownloads: true,
    launchOptions: {
      args: launchArgs,
    },
  },
});
