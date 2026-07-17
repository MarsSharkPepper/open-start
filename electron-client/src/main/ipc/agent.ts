/**
 * IPC handlers for the analysis agent. Three channels:
 *
 *   agent:start    — kicks off runAgentLoop on a background promise; events
 *                    are pushed back via `agent:event` to the sender's
 *                    webContents. Resolves with the loop's terminal summary
 *                    when done.
 *   agent:cancel   — aborts the in-flight loop via AbortController.
 *   transcripts:discover — returns a per-source/project session census so
 *                    the sidebar can show what's about to be analyzed.
 *
 * Source discovery is lazy — the first `agent:start` (or `transcripts:discover`)
 * scans ~/.claude/projects and ~/.codex/sessions. The resulting SessionRefs
 * are cached on the AgentRunner instance for the lifetime of the window.
 */

import { ipcMain, type BrowserWindow, type WebContents } from 'electron';
import { Gateway } from '../net/client';
import { runAgentLoop, DEFAULT_MAX_TOKENS } from '../agent/loop';
import { ToolContext } from '../agent/tools';
import { ClaudeCodeSource } from '../sources/claude_code';
import { CodexSource } from '../sources/codex';
import type { SessionRef, TranscriptSource } from '../sources/base';
import type { AgentEvent } from '../agent/sse';

export interface StartAgentOptions {
  model?: string;
  noSamples?: boolean;
  fullContext?: boolean;
  /** Restrict to one source (e.g. "claude_code"). Omit for all. */
  source?: string;
  /** Restrict analysis to a subset of (source, project) pairs. Empty/omit
   *  means no project-level filter (analyzes everything in scope). */
  projects?: Array<{ source: string; project: string }>;
}

interface DiscoveredSource {
  source: string;
  sessions: number;
  projects: Array<{ name: string; sessions: number }>;
}

export class AgentRunner {
  private refsBySource = new Map<string, SessionRef[]>();
  private sourcesRegistry = new Map<string, TranscriptSource>();
  private discovered = false;
  private abortController: AbortController | null = null;
  private running = false;

  constructor(
    private readonly gateway: Gateway,
    private readonly getWebContents: () => WebContents | null,
    // Test override: explicit roots bypass os.homedir() so e2e can point at
    // a fixture directory. Production leaves these undefined.
    roots: { claude_code?: string; codex?: string } = {},
  ) {
    this.sourcesRegistry.set('claude_code', new ClaudeCodeSource(roots.claude_code));
    this.sourcesRegistry.set('codex', new CodexSource(roots.codex));
  }

  async discover(): Promise<DiscoveredSource[]> {
    if (!this.discovered) {
      for (const [id, adapter] of this.sourcesRegistry) {
        try {
          const refs = await adapter.discover();
          if (refs.length > 0) this.refsBySource.set(id, refs);
        } catch {
          // Source unavailable (no directory, permissions, etc.) — skip.
        }
      }
      this.discovered = true;
    }

    const out: DiscoveredSource[] = [];
    for (const [id, refs] of this.refsBySource) {
      const byProject = new Map<string, number>();
      for (const r of refs) {
        byProject.set(r.project, (byProject.get(r.project) ?? 0) + 1);
      }
      out.push({
        source: id,
        sessions: refs.length,
        projects: Array.from(byProject.entries())
          .map(([name, sessions]) => ({ name, sessions }))
          .sort((a, b) => b.sessions - a.sessions),
      });
    }
    return out;
  }

  isRunning(): boolean {
    return this.running;
  }

  async start(opts: StartAgentOptions): Promise<{
    reason: unknown;
    iterations: number;
    narratives: number;
    aggregateSubmitted: boolean;
  }> {
    if (this.running) {
      throw new Error('agent already running');
    }
    await this.discover();

    if (this.refsBySource.size === 0) {
      throw new Error('no transcripts discovered');
    }

    // Apply scope filters. `source` is a coarse filter (keep only one source);
    // `projects` is a fine filter (keep only listed (source, project) pairs).
    // Both compose by intersection. If the result is empty, fail loudly so the
    // renderer can surface the error (stale selection, renamed project, etc.).
    let contextRefs = this.refsBySource;
    const projectSet = new Set(
      (opts.projects ?? []).map((p) => `${p.source}|${p.project}`),
    );
    if (opts.source || projectSet.size > 0) {
      const filtered = new Map<string, SessionRef[]>();
      const sources = opts.source ? [opts.source] : Array.from(this.refsBySource.keys());
      for (const s of sources) {
        const subset = (this.refsBySource.get(s) ?? []).filter((r) => {
          if (projectSet.size === 0) return true; // only source filter active
          return projectSet.has(`${s}|${r.project}`);
        });
        if (subset.length > 0) filtered.set(s, subset);
      }
      if (filtered.size === 0) {
        throw new Error('no transcripts for selected scope');
      }
      contextRefs = filtered;
    }

    const context = new ToolContext(contextRefs, this.sourcesRegistry, {
      noSamples: opts.noSamples ?? false,
      fullContext: opts.fullContext ?? false,
    });

    const wc = this.getWebContents();
    const emit = (e: AgentEvent): void => {
      // Renderer subscribes via window.oc.onAgentEvent.
      wc?.send('agent:event', e);
    };

    // Pull the server-side per-request token cap so we don't ask for more
    // than the server allows (it 400s on oversize max_tokens). Failure here
    // is non-fatal — fall through with `undefined` and let the loop use its
    // built-in default; if that exceeds the cap the request will surface the
    // server's error in the 'done' event.
    let maxTokens: number | undefined;
    try {
      const quota = await this.gateway.fetchQuota();
      if (quota.max_tokens_per_request > 0 && quota.max_tokens_per_request < DEFAULT_MAX_TOKENS) {
        maxTokens = quota.max_tokens_per_request;
      }
    } catch {
      // Quota endpoint unavailable — proceed with default.
    }

    this.abortController = new AbortController();
    this.running = true;
    try {
      return await runAgentLoop({
        gateway: this.gateway,
        context,
        emit,
        model: opts.model,
        noSamples: opts.noSamples,
        fullContext: opts.fullContext,
        maxTokens,
        signal: this.abortController.signal,
      });
    } finally {
      this.running = false;
      this.abortController = null;
    }
  }

  cancel(): void {
    this.abortController?.abort();
  }

  /** Build the final report from the last run's context. */
  buildReport(context: ToolContext): {
    narratives: Array<{ source: string; project: string; tier: string; markdown: string }>;
    aggregate: string | null;
  } {
    // Reports are computed in the renderer from tool_result payloads; this
    // is a no-op stub retained for symmetry with the Python runner.
    void context;
    return { narratives: [], aggregate: null };
  }
}

export function registerAgentIpc(
  gateway: Gateway,
  getWindow: () => BrowserWindow | null,
  roots?: { claude_code?: string; codex?: string },
): AgentRunner {
  const runner = new AgentRunner(gateway, () => getWindow()?.webContents ?? null, roots);

  const START = 'agent:start';
  ipcMain.handle(START, async (_evt, opts: StartAgentOptions = {}) => {
    try {
      const summary = await runner.start(opts);
      return { ok: true, summary };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  const CANCEL = 'agent:cancel';
  ipcMain.handle(CANCEL, async () => {
    runner.cancel();
    return { ok: true };
  });

  const DISCOVER = 'transcripts:discover';
  ipcMain.handle(DISCOVER, async () => {
    try {
      const sources = await runner.discover();
      return { ok: true, sources };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  return runner;
}
