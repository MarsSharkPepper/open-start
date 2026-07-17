/**
 * IPC handlers for auth + quota. Renderer never sees access/refresh tokens
 * directly — only login success/failure, the stored email (for the login
 * form's "remembered email" hint), and quota numbers.
 *
 * Channel naming: `<domain>:<action>` (e.g. `auth:login`). Preload maps
 * these to typed methods on window.oc.
 *
 * Token persistence: every successful login/register/refresh triggers
 * `saveCredentials` via the gateway's `onTokens` callback. On startup,
 * `bootstrapStoredCredentials` (called from main/index.ts) pre-seeds the
 * gateway from disk so the user doesn't re-login every launch.
 */

import { ipcMain } from 'electron';
import { Gateway, GatewayError, type QuotaToday } from '../net/client';
import {
  loadCredentials,
  saveCredentials,
  clearCredentials,
} from '../store/keychain';

export function registerAuthIpc(
  gateway: Gateway,
  onAuthChange?: (email: string | null) => void,
): string[] {
  const channels: string[] = [];

  const LOGIN = 'auth:login';
  ipcMain.handle(LOGIN, async (_evt, args: { email: string; password: string }) => {
    try {
      await gateway.login(args.email, args.password);
      onAuthChange?.(args.email);
      return { ok: true, email: args.email };
    } catch (e) {
      return { ok: false, error: errMessage(e) };
    }
  });
  channels.push(LOGIN);

  const REGISTER = 'auth:register';
  ipcMain.handle(REGISTER, async (_evt, args: { email: string; password: string }) => {
    try {
      await gateway.register(args.email, args.password);
      onAuthChange?.(args.email);
      return { ok: true, email: args.email };
    } catch (e) {
      return { ok: false, error: errMessage(e) };
    }
  });
  channels.push(REGISTER);

  const LOGOUT = 'auth:logout';
  ipcMain.handle(LOGOUT, async () => {
    gateway.logout();
    try { await clearCredentials(); } catch { /* best-effort */ }
    onAuthChange?.(null);
    return { ok: true };
  });
  channels.push(LOGOUT);

  const GET_EMAIL = 'auth:getStoredEmail';
  ipcMain.handle(GET_EMAIL, async () => {
    const stored = await loadCredentials().catch(() => null);
    return stored?.email ?? null;
  });
  channels.push(GET_EMAIL);

  const QUOTA = 'quota:today';
  ipcMain.handle(QUOTA, async (): Promise<{ ok: true; quota: QuotaToday } | { ok: false; error: string }> => {
    try {
      const quota = await gateway.fetchQuota();
      return { ok: true, quota };
    } catch (e) {
      return { ok: false, error: errMessage(e) };
    }
  });
  channels.push(QUOTA);

  return channels;
}

/**
 * Wire the gateway's `onTokens` to the keychain and pre-seed from disk.
 * Returns the email if credentials were loaded (so the renderer can show
 * the right initial state — logged in vs. logged out).
 */
export async function bootstrapStoredCredentials(
  gateway: Gateway,
): Promise<{ email: string | null; tokens: boolean }> {
  gateway.onTokens = (t) => {
    void saveCredentials({ email: gateway.lastEmail, tokens: t }).catch(() => {
      // Encryption unavailable is non-fatal — keep tokens in memory only.
    });
  };

  const stored = await loadCredentials().catch(() => null);
  if (stored === null) return { email: null, tokens: false };
  gateway.setTokens(stored.tokens);
  gateway.lastEmail = stored.email;
  return { email: stored.email, tokens: true };
}

function errMessage(e: unknown): string {
  if (e instanceof GatewayError) {
    // Surface the server's kind so the renderer can branch on
    // invalid_credentials vs email_taken vs invalid_token.
    return `${e.kind}: ${e.message}`;
  }
  return e instanceof Error ? e.message : String(e);
}
