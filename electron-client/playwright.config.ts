/**
 * Playwright config for Electron e2e.
 *
 * Phase 0 smoke test only — we don't drive a browser, we drive the built
 * Electron binary via `playwright._electron`. `webServer` is unused because
 * the packaged main process loads the renderer from disk (`out/renderer/`).
 */
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 120_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  // Electron launches can be sluggish on first boot after a build; allow one
  // retry so a one-off slow start doesn't fail CI.
  retries: process.env.CI ? 2 : 1,
  reporter: [['list']],
  use: {
    trace: 'retain-on-failure',
    actionTimeout: 30_000,
  },
});
