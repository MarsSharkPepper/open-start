/**
 * Ported from analysis/coder_profile/sources/codex.py.
 *
 * Reads Codex CLI JSONL transcripts under ~/.codex/sessions, matching every
 * rollout-*.jsonl file recursively.
 *
 * Key differences vs Claude Code adapter:
 *   - No slash-command heuristic — only the command-name tag is extracted.
 *   - arguments is a JSON STRING needing a second parse (function_call records)
 *   - call_id to tool_name forward-ref map (not tool_use_id)
 *   - session_meta top-level record emits one SYSTEM(is_meta=true) event
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import { stat } from 'node:fs/promises';
import glob from 'fast-glob';

import {
  ASSISTANT_TEXT,
  COMMAND,
  SYSTEM,
  THINKING,
  TOOL_CALL,
  TOOL_RESULT,
  USER_PROMPT,
  type EventKind,
  type ParsedEvent,
  type SessionRef,
  type TranscriptSource,
  iterJsonl,
  makeEvent,
  normalizeProject,
  parseTs,
  type CommonFields,
} from './base';

const COMMAND_RE = /<command-name>([^<]+)<\/command>/; // codex.py:43
const VALUE_CAP = 2000; // codex.py:45
const TRUNC_SUFFIX = '\u2026<truncated>';
const RESULT_CAP = 500; // codex.py:224

// ─── _cap (codex.py:48-55) ───────────────────────────────────────────────
//
// Simpler than CC's _cap_input: strings only (no list/object JSON-stringify).
function capArgs(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (typeof v === 'string') {
      out[k] = v.length <= VALUE_CAP ? v : v.slice(0, VALUE_CAP) + TRUNC_SUFFIX;
    } else {
      out[k] = v;
    }
  }
  return out;
}

// ─── _extract_command (codex.py:58-62) ───────────────────────────────────
function extractCommand(text: string | null | undefined): string | null {
  if (!text) return null;
  const m = COMMAND_RE.exec(text);
  return m && m[1] !== undefined ? m[1].trim() : null;
}

// ─── _concat_text (codex.py:202-214) ─────────────────────────────────────
//
// content:
//   - null → null
//   - string → returned as-is
//   - array → for each dict block with `text: string`, join with "\n"
//   - anything else → str() fallback (Python coerces to string)
function concatText(content: unknown): string | null {
  if (content === null || content === undefined) return null;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (block && typeof block === 'object') {
        const b = block as { text?: unknown };
        if (typeof b.text === 'string') parts.push(b.text);
      }
    }
    return parts.length > 0 ? parts.join('\n') : null;
  }
  return String(content);
}

// ─── _truncate (codex.py:216-224) ────────────────────────────────────────
//
// output: if dict, prefer output["text"]; else JSON-stringify. Caps to 500.
function truncateOutput(output: unknown): string | null {
  if (output === null || output === undefined) return null;
  if (typeof output === 'string') {
    return output.length <= RESULT_CAP ? output : output.slice(0, RESULT_CAP);
  }
  if (typeof output === 'object') {
    const o = output as { text?: unknown };
    const text = typeof o.text === 'string' ? o.text : JSON.stringify(output);
    return text.length <= RESULT_CAP ? text : text.slice(0, RESULT_CAP);
  }
  return null;
}

interface CodexPayload {
  type?: string;
  role?: string;
  content?: unknown;
  name?: string;
  call_id?: string;
  arguments?: unknown;
  error?: unknown;
  output?: unknown;
  cwd?: string | null;
  id?: string | null;
  originator?: string | null;
  cli_version?: string | null;
  model_provider?: string | null;
  source?: string | null;
}

interface CodexRecord {
  timestamp?: unknown;
  type?: string | null; // rtype: session_meta | response_item | event_msg
  payload?: CodexPayload | null;
}

function asRecord(r: Record<string, unknown>): CodexRecord {
  return {
    timestamp: r.timestamp,
    type: typeof r.type === 'string' ? r.type : null,
    payload:
      r.payload && typeof r.payload === 'object'
        ? (r.payload as CodexPayload)
        : null,
  };
}

// ─── CodexSource (codex.py:66-224) ───────────────────────────────────────
export class CodexSource implements TranscriptSource {
  readonly source_id = 'codex';
  readonly default_root: string;

  constructor(rootOverride?: string) {
    this.default_root = rootOverride ?? join(homedir(), '.codex', 'sessions');
  }

  async discover(root: string = this.default_root, since: Date | null = null): Promise<SessionRef[]> {
    let paths: string[];
    try {
      paths = await glob('**/rollout-*.jsonl', { cwd: root, absolute: true });
    } catch {
      return [];
    }
    paths.sort();

    const refs: SessionRef[] = [];
    for (const path of paths) {
      const ref = await this.inspect(path);
      if (ref && (since === null || ref.last_ts === null || ref.last_ts >= since)) {
        refs.push(ref);
      }
    }
    return refs;
  }

  // _inspect (codex.py:83-106)
  private async inspect(path: string): Promise<SessionRef | null> {
    let size = 0;
    try {
      size = (await stat(path)).size;
    } catch {
      return null;
    }

    let firstTs: Date | null = null;
    let lastTs: Date | null = null;
    let cwd: string | null = null;
    let sessionId = pathBasename(path);

    for await (const raw of iterJsonl(path)) {
      const rec = asRecord(raw);
      if (rec.type === 'session_meta' && rec.payload) {
        if (cwd === null && rec.payload.cwd) cwd = rec.payload.cwd;
        if (rec.payload.id) sessionId = rec.payload.id;
      }
      const ts = parseTs(rec.timestamp);
      if (ts) {
        if (firstTs === null) firstTs = ts;
        lastTs = ts;
      }
    }

    return {
      source: this.source_id,
      project: normalizeProject(cwd),
      session_id: sessionId,
      path,
      first_ts: firstTs,
      last_ts: lastTs,
      size_bytes: size,
      cwd,
    };
  }

  async *loadSession(ref: SessionRef): AsyncIterable<ParsedEvent> {
    // call_id → tool_name forward-ref map (codex.py:108-111)
    const callToTool = new Map<string, string>();
    for await (const raw of iterJsonl(ref.path)) {
      const rec = asRecord(raw);
      yield* this.recordToEvents(rec, ref, callToTool);
    }
  }

  // _record_to_events (codex.py:113-200)
  private *recordToEvents(
    rec: CodexRecord,
    ref: SessionRef,
    callToTool: Map<string, string>,
  ): Iterable<ParsedEvent> {
    const ts = parseTs(rec.timestamp);
    const rtype = rec.type ?? '';

    if (rtype === 'session_meta') {
      const p = rec.payload ?? {};
      const extra: Record<string, unknown> = {};
      for (const [k, v] of Object.entries({
        originator: p.originator,
        cli_version: p.cli_version,
        model_provider: p.model_provider,
        source: p.source,
      })) {
        if (v !== null && v !== undefined) extra[k] = v;
      }
      const project = p.cwd ? normalizeProject(p.cwd) : ref.project;
      const common: CommonFields = {
        source: this.source_id,
        session_id: ref.session_id,
        project,
        ts,
        is_meta: true,
        is_sidechain: false,
      };
      yield makeEvent(common, extra, SYSTEM, {});
      return;
    }

    if (rtype !== 'response_item') {
      // event_msg: telemetry only, skipped (codex.py:198)
      return;
    }

    const p = rec.payload ?? {};
    const common: CommonFields = {
      source: this.source_id,
      session_id: ref.session_id,
      project: ref.project,
      ts,
      is_meta: false,
      is_sidechain: false,
    };
    const mk = (kind: EventKind, overrides: Partial<ParsedEvent> = {}) =>
      makeEvent(common, {}, kind, overrides);

    const pt = p.type ?? '';

    if (pt === 'message') {
      const text = concatText(p.content);
      if (text === null) return;
      const role = p.role ?? '';
      if (role === 'assistant') {
        yield mk(ASSISTANT_TEXT, { text });
      } else {
        const cmd = extractCommand(text);
        if (cmd) yield mk(COMMAND, { text: cmd });
        else yield mk(USER_PROMPT, { text });
      }
      return;
    }

    if (pt === 'reasoning') {
      const text = concatText(p.content);
      if (text !== null) yield mk(THINKING, { text });
      return;
    }

    if (pt === 'function_call') {
      const name = p.name || 'unknown';
      if (p.call_id) callToTool.set(p.call_id, name);
      // arguments is a JSON STRING — second parse needed (codex.py:168-176)
      let parsed: Record<string, unknown> = {};
      const args = p.arguments;
      if (typeof args === 'string') {
        try {
          const decoded = JSON.parse(args);
          if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) {
            parsed = decoded as Record<string, unknown>;
          }
        } catch {
          parsed = {};
        }
      } else if (args && typeof args === 'object' && !Array.isArray(args)) {
        parsed = args as Record<string, unknown>;
      }
      yield mk(TOOL_CALL, {
        tool_name: name,
        tool_input_keys: Object.keys(parsed),
        tool_input: capArgs(parsed),
      });
      return;
    }

    if (pt === 'function_call_output') {
      const callId = p.call_id ?? '';
      const lookedUp = callId ? callToTool.get(callId) ?? '' : '';
      yield mk(TOOL_RESULT, {
        tool_name: lookedUp || null,
        is_error: Boolean(p.error),
        text: truncateOutput(p.output),
      });
      return;
    }
  }
}

function pathBasename(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] || p;
}
