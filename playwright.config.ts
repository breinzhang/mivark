import { randomUUID } from 'node:crypto';
import { release } from 'node:os';
import { resolve } from 'node:path';
import { defineConfig } from '@playwright/test';

const runDir =
  (process.env.MIVARK_PLAYWRIGHT_RUN_DIR ??= `artifacts/playwright/${Date.now()}-${randomUUID().slice(0, 8)}`);

export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 30_000,
  retries: 0,
  workers: process.env.CI ? 2 : undefined,
  metadata: {
    node: process.version,
    platform: `${process.platform} ${release()} (${process.arch})`,
  },
  outputDir: resolve(runDir, 'test-results'),
  reporter: [
    ['list'],
    ['html', { outputFolder: resolve(runDir, 'html'), open: 'never' }],
    ['json', { outputFile: resolve(runDir, 'results.json') }],
  ],
  projects: [
    { name: 'chromium', testIgnore: '**/benchmark.spec.ts', use: { browserName: 'chromium' } },
    {
      name: 'webkit',
      testMatch: [
        '**/explorer.spec.ts',
        '**/markdown-outline.spec.ts',
        '**/milkdown-roundtrip.spec.ts',
        '**/pdf.spec.ts',
        '**/quick-open.spec.ts',
        '**/relative-image-import.spec.ts',
        '**/smoke.spec.ts',
        '**/theme.spec.ts',
        '**/typora-wysiwyg.spec.ts',
      ],
      use: { browserName: 'webkit' },
    },
  ],
  use: {
    baseURL: 'http://localhost:1420',
    headless: true,
    viewport: { width: 1280, height: 800 },
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'npm run dev',
    url: 'http://localhost:1420',
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
  },
});
