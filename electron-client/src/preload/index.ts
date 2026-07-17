/**
 * Preload: exposes a strictly-typed `window.oc` surface to the renderer via
 * contextBridge. The renderer NEVER sees ipcRenderer strings — only the
 * methods on this object.
 *
 * Phase 0: version ping. Phase 3: auth + quota. Phase 5: agent streaming.
 */

import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';

interface QuotaToday {
  used: number;
  daily_token_limit: number;
  max_tokens_per_request: number;
  window: string;
}

interface AuthInitial {
  email: string | null;
  tokens: boolean;
}

// Mirror of AgentEvent in main/agent/sse.ts. Kept inline (not imported) so
// the preload bundle has no cross-process source dependency.
export type DoneReason =
  | 'end_turn'
  | 'max_iterations'
  | 'aggregate_submitted'
  | { error: string };

export type AgentEvent =
  | { type: 'turn_start'; iteration: number }
  | { type: 'stream_open'; messageId: string }
  | { type: 'thinking_delta'; text: string }
  | { type: 'text_delta'; text: string }
  | { type: 'tool_use_start'; id: string; name: string }
  | { type: 'tool_use_input_delta'; id: string; partial: string }
  | { type: 'tool_result'; id: string; name: string; result: Record<string, unknown> }
  | { type: 'turn_end'; stop_reason: string | null }
  | { type: 'nudge_injected' }
  | { type: 'done'; reason: DoneReason };

interface StartAgentOptions {
  model?: string;
  noSamples?: boolean;
  fullContext?: boolean;
  /** Restrict to one source (e.g. "claude_code"). Omit for all. */
  source?: string;
  /** Restrict analysis to a subset of (source, project) pairs. Empty/omit
   *  means no project-level filter (analyzes everything in scope). */
  projects?: Array<{ source: string; project: string }>;
}

interface DiscoveredProject {
  name: string;
  sessions: number;
}

interface DiscoveredSource {
  source: string;
  sessions: number;
  projects: DiscoveredProject[];
}

const api = {
  /** Renderer → main: ask for build info. Main → renderer: returns string. */
  ping(): Promise<string> {
    return ipcRenderer.invoke('app:ping');
  },

  /** Process platform ('darwin' | 'win32' | 'linux'). Sync — preload has Node
   *  access (sandbox:false). Used by renderer to apply per-platform chrome
   *  (e.g. macOS traffic-light clearance with titleBarStyle:'hiddenInset'). */
  platform: process.platform,

  // ─── auth (Phase 3) ──────────────────────────────────────────────────
  login(email: string, password: string): Promise<{ ok: true; email: string } | { ok: false; error: string }> {
    return ipcRenderer.invoke('auth:login', { email, password });
  },
  register(email: string, password: string): Promise<{ ok: true; email: string } | { ok: false; error: string }> {
    return ipcRenderer.invoke('auth:register', { email, password });
  },
  logout(): Promise<{ ok: true }> {
    return ipcRenderer.invoke('auth:logout');
  },
  getStoredEmail(): Promise<string | null> {
    return ipcRenderer.invoke('auth:getStoredEmail');
  },
  /** Fired once on first webContents load. Returns an unsubscribe. */
  onAuthInitial(cb: (state: AuthInitial) => void): () => void {
    const handler = (_e: IpcRendererEvent, state: AuthInitial) => cb(state);
    ipcRenderer.on('auth:initial', handler);
    return () => ipcRenderer.removeListener('auth:initial', handler);
  },
  /** Fired when the user clicks 登出 in the native 账户 menu. */
  onMenuLogout(cb: () => void): () => void {
    const handler = () => cb();
    ipcRenderer.on('menu:logout', handler);
    return () => ipcRenderer.removeListener('menu:logout', handler);
  },

  // ─── quota (Phase 3) ────────────────────────────────────────────────
  fetchQuota(): Promise<{ ok: true; quota: QuotaToday } | { ok: false; error: string }> {
    return ipcRenderer.invoke('quota:today');
  },

  // ─── agent (Phase 5) ────────────────────────────────────────────────
  startAgent(opts: StartAgentOptions = {}): Promise<{
    ok: true;
    summary: { reason: DoneReason; iterations: number; narratives: number; aggregateSubmitted: boolean };
  } | { ok: false; error: string }> {
    return ipcRenderer.invoke('agent:start', opts);
  },
  cancelAgent(): Promise<{ ok: true }> {
    return ipcRenderer.invoke('agent:cancel');
  },
  /** Subscribe to agent events. Returns an unsubscribe. */
  onAgentEvent(cb: (e: AgentEvent) => void): () => void {
    const handler = (_e: IpcRendererEvent, ev: AgentEvent) => cb(ev);
    ipcRenderer.on('agent:event', handler);
    return () => ipcRenderer.removeListener('agent:event', handler);
  },

  // ─── transcript discovery (Phase 5 sidebar) ─────────────────────────
  discoverTranscripts(): Promise<{ ok: true; sources: DiscoveredSource[] } | { ok: false; error: string }> {
    return ipcRenderer.invoke('transcripts:discover');
  },
} as const;

export type OcApi = typeof api;

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('oc', api);
  } catch (error) {
    console.error('preload: failed to expose oc api:', error);
  }
} else {
  // contextIsolation off — only happens in tests; safe to cast.
  (window as unknown as { oc: typeof api }).oc = api;
}
