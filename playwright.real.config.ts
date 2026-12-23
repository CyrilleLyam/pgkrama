import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: 'e2e-real',
  timeout: 120_000,
  expect: { timeout: 10_000 },
  workers: 1,
  fullyParallel: false,
  reporter: [['list']],
  outputDir: 'test-results-real',
  use: { baseURL: 'http://localhost:1420', viewport: { width: 1440, height: 900 }, trace: 'retain-on-failure' },
  projects: [
    { name: 'webkit', use: { ...devices['Desktop Safari'], viewport: { width: 1440, height: 900 } } },
    { name: 'chromium', use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } } },
  ],
  webServer: [
    { command: 'cargo run -p pgkrama --example bridge -- --port 4310', url: 'http://127.0.0.1:4310/health', reuseExistingServer: true, timeout: 600_000 },
    { command: 'pnpm dev', url: 'http://localhost:1420', reuseExistingServer: true, timeout: 60_000 },
  ],
});
