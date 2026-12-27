import { defineConfig } from '@playwright/test';

const baseURL = 'http://127.0.0.1:4311';

export default defineConfig({
  testDir: './browser',
  workers: 1,
  timeout: 60000,
  expect: { timeout: 12000 },
  use: { baseURL, reducedMotion: 'reduce', viewport: { width: 390, height: 844 } },
  webServer: {
    command: 'npm run preview -- --host 127.0.0.1 --port 4311 --strictPort',
    url: baseURL,
  },
});
