import { randomUUID } from 'node:crypto';
import { release } from 'node:os';
import { resolve } from 'node:path';
import { defineConfig } from '@playwright/test';

const runDir =
  (process.env.MIVARK_PLAYWRIGHT_RUN_DIR ??= `artifacts/playwright/${Date.now()}-${randomUUID().slice(0, 8)}`);

const host = '127.0.0.1';
const port = Number(process.env.MIVARK_PLAYWRIGHT_PORT ?? 1420);
const baseURL = `http://${host}:${port}`;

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
        '**/folder-search-and-file-links.spec.ts',
        '**/markdown-outline.spec.ts',
        '**/markdown-print.spec.ts',
        '**/markdown-search.spec.ts',
        '**/milkdown-roundtrip.spec.ts',
        '**/pdf.spec.ts',
        '**/quick-open.spec.ts',
        '**/relative-image-import.spec.ts',
        '**/smoke.spec.ts',
        '**/source-shortcuts.spec.ts',
        '**/text-editor.spec.ts',
        '**/theme.spec.ts',
        '**/typora-wysiwyg.spec.ts',
        '**/wysiwyg-rows.spec.ts',
        '**/updater.spec.ts',
      ],
      use: { browserName: 'webkit' },
    },
  ],
  use: {
    baseURL,
    headless: true,
    viewport: { width: 1280, height: 800 },
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  webServer: {
    command: `npm run dev -- --host ${host} --port ${port}`,
    url: baseURL,
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
  },
});
