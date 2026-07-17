/**
 * Phase 0 exit gate: launch the built Electron binary, assert it opens a
 * window with the expected title and that the preload's `window.oc.ping`
 * roundtrip works end-to-end (renderer → preload → main IPC → back).
 *
 * Requires `npm run build` to have produced `out/main/index.js`.
 */
import { test, expect, _electron as electron } from '@playwright/test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const MAIN_ENTRY = join(process.cwd(), 'out', 'main', 'index.js');

test.skip(({ }) => !existsSync(MAIN_ENTRY), 'out/main/index.js missing — run `npm run build` first');

test('window opens with title Open Context and oc.ping roundtrips', async () => {
  const app = await electron.launch({ args: [MAIN_ENTRY] });

  try {
    const window = await app.firstWindow();
    await expect(window).toHaveTitle('Open Context');

    // Preload bridge exists and roundtrips through main IPC.
    const pong = await window.evaluate(() => (window as unknown as { oc: { ping: () => Promise<string> } }).oc.ping());
    expect(pong).toContain('open-context-desktop');
    expect(pong).toMatch(/electron \d+/);
  } finally {
    await app.close();
  }
});
