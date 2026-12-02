import { defineConfig } from '@playwright/test';
import config from './playwright.config';

export default defineConfig({
  ...config,
  workers: 1,
  projects: [
    {
      name: 'chromium-benchmark',
      testMatch: '**/benchmark.spec.ts',
      use: { browserName: 'chromium', trace: 'off' },
    },
  ],
});
