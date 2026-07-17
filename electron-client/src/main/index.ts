/**
 * Electron main process entry. Owns:
 *   - BrowserWindow lifecycle
 *   - JWT storage (safeStorage → macOS Keychain / Win Credential Manager)
 *   - HTTP to python-server (undici + SSE)
 *   - Agent loop driver + tool dispatch
 *   - Transcript scanning + parsing + metrics + report assembly
 *
 * Renderer talks to main exclusively through `window.oc` exposed by preload.
 * No `ipcRenderer` strings leak into renderer — all typed.
 */

import { app, shell, BrowserWindow, ipcMain, Menu } from 'electron';
import { electronApp, optimizer, is } from '@electron-toolkit/utils';
import { join } from 'node:path';
import { Gateway } from './net/client';
import { registerAuthIpc, bootstrapStoredCredentials } from './ipc/auth';
import { registerAgentIpc } from './ipc/agent';
import { buildAppMenu } from './menu';

// Phase 0 IPC: version ping so renderer can prove main is alive.
ipcMain.handle('app:ping', () => {
  return `open-context-desktop v${app.getVersion()} (electron ${process.versions.electron})`;
});

// ─── Gateway to python-server ────────────────────────────────────────────
//
// Base URL is configurable via OPEN_CONTEXT_API env (dev override); default
// is localhost:8000 where the dockerized python-server lands.
const baseUrl = process.env['OPEN_CONTEXT_API'] ?? 'http://localhost:8000';
const gateway = new Gateway({ baseUrl });

function createWindow(): BrowserWindow {
  const mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    show: false,
    title: 'Open Context',
    titleBarStyle: 'hiddenInset', // mac-native traffic lights
    webPreferences: {
      preload: join(__dirname, '../preload/index.mjs'),
      sandbox: false, // preload needs Node for IPC + safeStorage
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.on('ready-to-show', () => {
    mainWindow.show();
  });

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url);
    return { action: 'deny' };
  });

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL']);
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'));
  }

  return mainWindow;
}

app.whenReady().then(async () => {
  electronApp.setAppUserModelId('dev.opencontext.desktop');

  // Populate the standard About panel (macOS app menu → About; Win/Linux
  // Help → About). Without this the panel falls back to package.json's
  // `name` ("open-context-desktop") which is a technical identifier, not
  // the product name. Version stays in sync with package.json via
  // app.getVersion(); copyright mirrors electron-builder.yml.
  app.setAboutPanelOptions({
    applicationName: 'Open Context',
    applicationVersion: app.getVersion(),
    copyright: 'Copyright © 2026 open-context',
  });

  // Wire the gateway's persistence callback + pre-seed from the keychain.
  // Encryption-unavailable is non-fatal — we just don't persist; renderer
  // will see `tokens:false` and prompt for login.
  const bootState = await bootstrapStoredCredentials(gateway).catch((e) => {
    console.error('[main] bootstrap credentials failed:', e);
    return { email: null, tokens: false };
  });

  let mainWin: BrowserWindow | null = null;

  // Rebuild the application menu whenever auth state flips. The menu holds
  // the 账户 entry (email label + 登出), so it must reflect the current user.
  // Set once now with the boot email; registerAuthIpc's onAuthChange callback
  // rebuilds it on every subsequent login/register/logout.
  const refreshMenu = (email: string | null): void => {
    Menu.setApplicationMenu(
      buildAppMenu({
        email,
        onLogout: () => {
          // Hand the click to the renderer so it goes through the same
          // useAuth.logout() path as a button click — single source of
          // truth for auth state.
          mainWin?.webContents.send('menu:logout');
        },
      }),
    );
  };
  refreshMenu(bootState.email);
  registerAuthIpc(gateway, refreshMenu);

  // Test-only override: explicit transcript roots so e2e can point at a
  // fixture dir (macOS Electron ignores HOME env in favor of NSHomeDirectory).
  const roots = process.env['OC_TRANSCRIPTS_ROOT']
    ? {
        claude_code: join(process.env['OC_TRANSCRIPTS_ROOT'], 'cc'),
        codex: join(process.env['OC_TRANSCRIPTS_ROOT'], 'codex'),
      }
    : undefined;
  registerAgentIpc(gateway, () => mainWin, roots);

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window);
  });

  // mac: re-create window when dock icon clicked and none are open.
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });

  mainWin = createWindow();
  // Surface initial auth state to the renderer on first load (it can also
  // call auth:getStoredEmail on demand, but this avoids a round-trip).
  mainWin.webContents.on('did-finish-load', () => {
    mainWin?.webContents.send('auth:initial', {
      email: bootState.email,
      tokens: bootState.tokens,
    });
  });
  void bootState; // referenced for clarity even when unused downstream
});

// mac: stay alive until explicit quit (Cmd+Q).
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
