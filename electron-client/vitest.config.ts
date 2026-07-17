/**
 * Vitest config. Node-only — runs against the TS sources directly via Vite's
 * esbuild transform. `#` alias mirrors electron.vite.config.ts (main) so the
 * same `#/sources/...` imports resolve in tests.
 */
import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

export default defineConfig({
  resolve: {
    alias: {
      '#': resolve(__dirname, 'src/main'),
      '@': resolve(__dirname, 'src/renderer/src'),
    },
  },
  test: {
    include: ['tests/unit/**/*.test.ts', 'tests/golden/**/*.test.ts'],
    environment: 'node',
    globals: false,
    reporters: ['default'],
  },
});
