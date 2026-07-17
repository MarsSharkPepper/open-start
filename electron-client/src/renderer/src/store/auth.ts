/**
 * Auth store. Tracks login state + email. Listens to the `auth:initial`
 * one-shot from main on first paint, then drives login/register/logout
 * through `window.oc`.
 */

import { create } from 'zustand';
import type { AuthState } from '../types';

interface AuthStore {
  state: AuthState;
  init(): Promise<void>;
  login(email: string, password: string): Promise<{ ok: true } | { ok: false; error: string }>;
  register(email: string, password: string): Promise<{ ok: true } | { ok: false; error: string }>;
  logout(): Promise<void>;
}

export const useAuth = create<AuthStore>((set) => ({
  state: { status: 'loading' },

  async init() {
    // Prefer the one-shot push if it lands before this call; otherwise
    // fall back to the explicit pull.
    const initial = await new Promise<{ email: string | null; tokens: boolean }>((resolve) => {
      let resolved = false;
      const unsub = window.oc.onAuthInitial((s) => {
        if (resolved) return;
        resolved = true;
        unsub();
        resolve(s);
      });
      // Race fallback in case did-finish-load already fired before init ran.
      window.oc.getStoredEmail().then((email) => {
        if (resolved) return;
        resolved = true;
        unsub();
        resolve({ email, tokens: email !== null });
      });
    });
    if (initial.tokens && initial.email) {
      set({ state: { status: 'authenticated', email: initial.email } });
    } else {
      set({ state: { status: 'anonymous' } });
    }
  },

  async login(email, password) {
    const r = await window.oc.login(email, password);
    if (r.ok) {
      set({ state: { status: 'authenticated', email: r.email } });
      return { ok: true };
    }
    return { ok: false, error: r.error };
  },

  async register(email, password) {
    const r = await window.oc.register(email, password);
    if (r.ok) {
      set({ state: { status: 'authenticated', email: r.email } });
      return { ok: true };
    }
    return { ok: false, error: r.error };
  },

  async logout() {
    await window.oc.logout();
    set({ state: { status: 'anonymous' } });
  },
}));
