/**
 * Ported from analysis/coder_profile/sources/claude_code.py.
 *
 * Reads Claude Code JSONL transcripts from ~/.claude/projects/<project>/*.jsonl.
 * Key behaviors preserved verbatim:
 *   - content multi-type: array of blocks OR string (with command-name/slash heuristic)
 *   - _VALUE_CAP = 2000 for tool_input value truncation
 *   - 500-char cap on tool_result text
 *   - tool_use_id → tool_name forward-ref map for tool_result attribution
 *   - the truncation suffix is the Unicode ellipsis (U+2026) + "<truncated>"
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import { readdir, stat } from 'node:fs/promises';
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

// _COMMAND_RE (claude_code.py:38) — captures <command-name>...</command-name>
const COMMAND_RE = /<command-name>([^<]+)<\/command-name>/;
// _SLASH_RE (claude_code.py:39) — leading slash + word/dash word, anchored.
const SLASH_RE = /^\s*(\/[\w][\w-]*)/;
const VALUE_CAP = 2000; // claude_code.py:43
const TRUNC_SUFFIX = '\u2026<truncated>'; // U+2026 horizontal ellipsis + literal
const RESULT_CAP = 500; // claude_code.py:239

// ─── _cap_input (claude_code.py:46-56) ───────────────────────────────────
//
// Per-value truncation. Strings sliced; arrays/objects JSON-stringified then
// sliced. Returns a new object — input is not mutated.
function capInput(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (typeof v === 'string') {
      out[k] = v.length <= VALUE_CAP ? v : v.slice(0, VALUE_CAP) + TRUNC_SUFFIX;
    } else if (Array.isArray(v) || (typeof v === 'object' && v !== null)) {
      const s = JSON.stringify(v);
      out[k] = s.length <= VALUE_CAP ? s : s.slice(0, VALUE_CAP) + TRUNC_SUFFIX;
    } else {
      out[k] = v;
    }
  }
  return out;
}

// ─── _extract_command (claude_code.py:59-69) ─────────────────────────────
function extractCommand(text: string | null | undefined): string | null {
  if (!text) return null;
  const m1 = COMMAND_RE.exec(text);
  if (m1 && m1[1] !== undefined) return m1[1].trim();
  const m2 = SLASH_RE.exec(text);
  if (m2 && m2[1] !== undefined) return m2[1];
  return null;
}

// ─── _truncate_result (claude_code.py:222-239) ───────────────────────────
//
// content may be: null | string | array of {type:"text", text:string}.
// Joins array text blocks with "\n". Caps to 500 chars.
function truncateResult(content: unknown): string | null {
  if (content === null || content === undefined) return null;
  if (typeof content === 'string') {
    return content.length <= RESULT_CAP ? content : content.slice(0, RESULT_CAP);
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (block && typeof block === 'object') {
        const b = block as { type?: string; text?: unknown };
        if (b.type === 'text' && typeof b.text === 'string') {
          parts.push(b.text);
        }
      }
    }
    const joined = parts.join('\n');
    return joined.length <= RESULT_CAP ? joined : joined.slice(0, RESULT_CAP);
  }
  return null;
}

interface CCRecord {
  timestamp?: unknown;
  cwd?: string | null;
  sessionId?: string | null;
  type?: string | null; // Python: rtype
  subtype?: string | null;
  content?: unknown;
  message?: {
    role?: string | null;
    content?: unknown;
  } | null;
  version?: unknown;
  gitBranch?: unknown;
  userType?: unknown;
  isMeta?: boolean | null;
  isSidechain?: boolean | null;
}

function isCCRecord(r: Record<string, unknown>): r is Record<string, unknown> & CCRecord {
  return typeof r === 'object' && r !== null;
}

// ─── ClaudeCodeSource (claude_code.py:71-239) ────────────────────────────
export class ClaudeCodeSource implements TranscriptSource {
  readonly source_id = 'claude_code';
  readonly default_root: string;

  constructor(rootOverride?: string) {
    this.default_root = rootOverride ?? join(homedir(), '.claude', 'projects');
  }

  async discover(root: string = this.default_root, since: Date | null = null): Promise<SessionRef[]> {
    let projectDirs: string[];
    try {
      const entries = await readdir(root, { withFileTypes: true });
      projectDirs = entries
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort();
    } catch {
      return [];
    }

    const refs: SessionRef[] = [];
    for (const dirName of projectDirs) {
      const projectDir = join(root, dirName);
      let files: string[];
      try {
        const entries = await readdir(projectDir, { withFileTypes: true });
        files = entries
          .filter((e) => e.isFile() && e.name.endsWith('.jsonl'))
          .map((e) => e.name)
          .sort();
      } catch {
        continue;
      }
      for (const fname of files) {
        const path = join(projectDir, fname);
        const ref = await this.inspect(path);
        if (ref && (since === null || ref.last_ts === null || ref.last_ts >= since)) {
          refs.push(ref);
        }
      }
    }
    return refs;
  }

  // _inspect (claude_code.py:91-116)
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

    for await (const rec of iterJsonl(path)) {
      if (!isCCRecord(rec)) continue;
      if (cwd === null && rec.cwd) cwd = rec.cwd;
      if (rec.sessionId) sessionId = rec.sessionId;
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
    // tool_use_id → tool_name map for tool_result attribution
    // (claude_code.py:118-122)
    const toolNames = new Map<string, string>();
    for await (const rec of iterJsonl(ref.path)) {
      if (!isCCRecord(rec)) continue;
      yield* this.recordToEvents(rec, ref, toolNames);
    }
  }

  // _record_to_events (claude_code.py:124-221)
  private *recordToEvents(
    rec: CCRecord,
    ref: SessionRef,
    toolNames: Map<string, string>,
  ): Iterable<ParsedEvent> {
    const ts = parseTs(rec.timestamp);
    const common: CommonFields = {
      source: this.source_id,
      session_id: ref.session_id,
      project: ref.project,
      ts,
      is_meta: Boolean(rec.isMeta),
      is_sidechain: Boolean(rec.isSidechain),
    };
    const extra: Record<string, unknown> = {};
    for (const k of ['version', 'gitBranch', 'userType'] as const) {
      const v = rec[k];
      if (v !== undefined && v !== null) extra[k] = v;
    }

    const mk = (kind: EventKind, overrides: Partial<ParsedEvent> = {}) =>
      makeEvent(common, extra, kind, overrides);

    const rtype = rec.type ?? '';
    const realProject = ref.project;

    if (rtype === 'assistant') {
      const content = rec.message?.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== 'object') continue;
          const b = block as {
            type?: string;
            text?: unknown;
            thinking?: unknown;
            id?: unknown;
            name?: unknown;
            input?: Record<string, unknown>;
          };
          if (b.type === 'text' && typeof b.text === 'string') {
            yield mk(ASSISTANT_TEXT, { text: b.text });
          } else if (b.type === 'thinking' && typeof b.thinking === 'string') {
            yield mk(THINKING, { text: b.thinking });
          } else if (b.type === 'tool_use') {
            const name = typeof b.name === 'string' && b.name ? b.name : 'unknown';
            const id = typeof b.id === 'string' ? b.id : '';
            if (id) toolNames.set(id, name);
            const input = (b.input && typeof b.input === 'object' ? b.input : {}) as Record<string, unknown>;
            yield mk(TOOL_CALL, {
              tool_name: name,
              tool_input_keys: Object.keys(input),
              tool_input: capInput(input),
              project: realProject,
            });
          }
        }
      }
      return;
    }

    if (rtype === 'user') {
      const content = rec.message?.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== 'object') continue;
          const b = block as {
            type?: string;
            tool_use_id?: unknown;
            is_error?: unknown;
            content?: unknown;
          };
          if (b.type !== 'tool_result') continue;
          const toolUseId = typeof b.tool_use_id === 'string' ? b.tool_use_id : '';
          const lookedUp = toolUseId ? toolNames.get(toolUseId) ?? '' : '';
          yield mk(TOOL_RESULT, {
            tool_name: lookedUp || null,
            is_error: Boolean(b.is_error),
            text: truncateResult(b.content),
            project: realProject,
          });
        }
        return;
      }
      if (typeof content === 'string') {
        const cmd = extractCommand(content);
        if (cmd) {
          yield mk(COMMAND, { text: cmd, project: realProject });
          return;
        }
        if (common.is_meta) {
          yield mk(SYSTEM, { text: content, project: realProject });
          return;
        }
        yield mk(USER_PROMPT, { text: content, project: realProject });
      }
      return;
    }

    if (rtype === 'system') {
      const sub = rec.subtype ?? null;
      const content = typeof rec.content === 'string' ? rec.content : null;
      if (sub === 'local_command' || sub === 'slash_command') {
        const cmd = extractCommand(content);
        if (cmd) yield mk(COMMAND, { text: cmd, project: realProject });
        else if (content !== null) yield mk(SYSTEM, { text: content, project: realProject });
      } else {
        if (content !== null) yield mk(SYSTEM, { text: content, project: realProject });
      }
      return;
    }

    if (rtype === 'attachment') {
      yield mk(SYSTEM, { is_meta: true, project: realProject });
      return;
    }

    // file-history-snapshot and anything else: silently ignored (claude_code.py:220).
  }
}

function pathBasename(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] || p;
}
