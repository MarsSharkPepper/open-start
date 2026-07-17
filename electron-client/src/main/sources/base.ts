/**
 * Ported from analysis/coder_profile/sources/base.py.
 *
 * Owns the event model shared by Claude Code and Codex adapters, the
 * `parse_ts` heuristic (1e12 ms/s threshold — see comment below), and the
 * streaming JSONL reader. Faithful to the Python original; do not "fix"
 * anything without checking against analysis/tests/selftest.py first.
 */

import { createInterface } from 'node:readline';
import { createReadStream } from 'node:fs';
import { basename } from 'node:path';

// ─── event-kind constants (base.py:19-25) ────────────────────────────────
export const USER_PROMPT = 'user_prompt' as const;
export const ASSISTANT_TEXT = 'assistant_text' as const;
export const THINKING = 'thinking' as const;
export const TOOL_CALL = 'tool_call' as const;
export const TOOL_RESULT = 'tool_result' as const;
export const COMMAND = 'command' as const;
export const SYSTEM = 'system' as const;

export type EventKind =
  | typeof USER_PROMPT
  | typeof ASSISTANT_TEXT
  | typeof THINKING
  | typeof TOOL_CALL
  | typeof TOOL_RESULT
  | typeof COMMAND
  | typeof SYSTEM;

// ─── Event (base.py:28-50) ───────────────────────────────────────────────
//
// `extra` is model-safe metadata (version, gitBranch, userType). `tool_input`
// is LOCAL-ONLY and must never be serialized into a prompt.
export interface ParsedEvent {
  source: string;
  session_id: string;
  project: string;
  ts: Date | null;
  kind: EventKind;
  text: string | null;
  tool_name: string | null;
  tool_input_keys: string[];
  tool_input: Record<string, unknown>;
  is_error: boolean | null;
  is_meta: boolean;
  is_sidechain: boolean;
  extra: Record<string, unknown>;
}

// ─── SessionRef (base.py:53-65) ──────────────────────────────────────────
export interface SessionRef {
  source: string;
  project: string;
  session_id: string;
  path: string;
  first_ts: Date | null;
  last_ts: Date | null;
  size_bytes: number;
  cwd: string | null;
}

// ─── TranscriptSource ABC (base.py:67-77) ────────────────────────────────
export interface TranscriptSource {
  readonly source_id: string;
  readonly default_root: string;
  discover(root?: string, since?: Date | null): Promise<SessionRef[]>;
  loadSession(ref: SessionRef): AsyncIterable<ParsedEvent>;
}

// ─── parse_ts (base.py:84-110) ───────────────────────────────────────────
//
// 1e12 ≈ Sep 2001 in epoch milliseconds. Anything above that is treated as
// epoch ms (divide by 1000); below is epoch seconds. Strings go through
// ISO-8601 parsing with a trailing-Z rewrite.
//
// Returns null on anything not parseable — mirrors the Python contract.
const MS_THRESHOLD = 1e12;

export function parseTs(value: unknown): Date | null {
  if (value === null || value === undefined) return null;

  if (typeof value === 'number' && Number.isFinite(value)) {
    const seconds = Math.abs(value) > MS_THRESHOLD ? value / 1000 : value;
    const ms = seconds * 1000;
    if (!Number.isFinite(ms) || ms < 0) return null;
    return new Date(ms);
  }

  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;

  // Python: `s[:-1] + "+00:00"` when ending with "Z". JS's Date supports "Z"
  // natively, but we still rewrite for parity with Python's fromisoformat
  // (which does NOT accept "Z" before Python 3.11). Keeping the rewrite makes
  // behavior identical regardless of the underlying parser.
  const iso = trimmed.endsWith('Z') ? trimmed.slice(0, -1) + '+00:00' : trimmed;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed;
}

// ─── normalize_project (base.py:113-124) ─────────────────────────────────
//
// Takes the final path segment of the cwd. Returns "unknown" for empty/falsy.
// Python uses `Path(cwd).name`; on POSIX this is the basename.
export function normalizeProject(cwd: string | null | undefined): string {
  if (!cwd) return 'unknown';
  const name = basename(cwd);
  return name || 'unknown';
}

// ─── iter_jsonl (base.py:127-144) ────────────────────────────────────────
//
// Streams a .jsonl file, skipping blanks and JSON parse failures. Python's
// `errors="replace"` on the file handle is approximated by Node's default
// UTF-8 decoder with replace-on-bad-byte semantics.
export async function* iterJsonl(path: string): AsyncIterable<Record<string, unknown>> {
  const stream = createReadStream(path, { encoding: 'utf8' });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      yield JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      // Match Python: silently skip unparseable lines.
    }
  }
}

// Helper used by both adapters to build a common event skeleton.
export interface CommonFields {
  source: string;
  session_id: string;
  project: string;
  ts: Date | null;
  is_meta: boolean;
  is_sidechain: boolean;
}

export function makeEvent(
  common: CommonFields,
  defaultExtra: Record<string, unknown>,
  kind: EventKind,
  overrides: Partial<ParsedEvent> = {},
): ParsedEvent {
  // Mirrors Python `mk`: `extra` is popped from overrides before apply so
  // the default-extra fallback survives a `...overrides` spread.
  const { extra: overrideExtra, ...rest } = overrides;
  return {
    source: common.source,
    session_id: common.session_id,
    project: common.project,
    ts: common.ts,
    is_meta: common.is_meta,
    is_sidechain: common.is_sidechain,
    kind,
    text: null,
    tool_name: null,
    tool_input_keys: [],
    tool_input: {},
    is_error: null,
    extra: overrideExtra ?? defaultExtra,
    ...rest,
  };
}
